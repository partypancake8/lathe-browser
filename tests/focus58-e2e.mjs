// A question on a window the person is not in cannot be answered yes there before that window got the focus. One hidden
// launch with two windows, pages on 127.0.0.1. Hidden windows never become key, so the test says which window reads as
// focused and that all of them read as visible (it replaces isFocused and isVisible on the window objects), and notes
// which contents swyr asks to focus.
//   G1 a permission question: Allow is refused until its window got the focus
//   G2 Block is taken at once, and Allow on a question that came up with the focus is
//   G3 a page's confirm: it comes up and goes away there without focus; OK is refused until the window got the focus and for
//      a moment after, Cancel is taken at once
//   G4 a sign-in question likewise
//   G5 Close Page of "Page not responding" is refused until the window got the focus and for a
//      moment after (focus62-e2e.mjs), Wait is taken at once
//   G6 a page's alert in the focused window gets the focus as it comes up and gives it back
//   G7 an alert that waited behind a permission question there comes up without focus too, and gets it with the window
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('focus58-e2e', 4)
process.env.SWYR_FAKE_MEDIA = '1'

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/private' && !req.headers.authorization) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="focus58"', 'content-type': 'text/html' })
    return res.end('<title>refused</title>')
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>site</title><body style="height:600px">site<script>window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (w, command, payload) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload ?? {}])
const promptIn = (s, w) => {
  const o = s.windows.find((x) => x.id === w)?.overlay
  return o?.kind === 'permission' ? o : null
}
const dialogIn = (s, w) => {
  const o = s.windows.find((x) => x.id === w)?.overlay
  return o?.kind === 'dialog' ? o : null
}
const pageJs = (url, js) =>
  ev(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).executeJavaScript(c, true), [url, js])
/** the window (or none: 0) that reads as focused from here on; it hears of it as from the system */
const setFront = (id) =>
  ev(({ BaseWindow }, i) => {
    globalThis.__front = i
    BaseWindow.fromId(i)?.emit('focus')
  }, id)
/** what swyr asked to focus since the last call, in order: the window it is in and whether it is its overlay or its page */
const focused = () => ev(() => globalThis.__focused.splice(0))
async function open(w, path) {
  const id = await dispatchIn(w, 'tab.new', { url: at(path) })
  await t.waitFor((s) => {
    const x = s.windows.find((v) => v.id === w)
    return s.items.find((i) => i.id === id)?.title === 'site' && x.activeItemId === id && !x.tabs[id]?.loading
  }, 'loaded ' + path)
  await sleep(300)
  return id
}
async function ask(w, path) {
  await focused()
  await pageJs(at(path), 'cam(); 1')
  const s = await t.waitFor((x) => promptIn(x, w), 'a question')
  await sleep(300)
  return promptIn(s, w)
}
/** a click on a button of the question on screen in this window */
async function press(w, name) {
  const spot = await ev(async ({ BaseWindow }, [i, n]) => {
    const wc = BaseWindow.fromId(i).contentView.children.find((v) => v.webContents?.getURL().includes('/overlay')).webContents
    return wc.executeJavaScript(`(() => { const r = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '${n}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
  }, [w, name])
  await ev((_e, [i, p]) => globalThis.__swyr.sendInputIn(i, 'overlay', [
    { type: 'mouseMove', ...p },
    { type: 'mouseDown', ...p, button: 'left', clickCount: 1 },
    { type: 'mouseUp', ...p, button: 'left', clickCount: 1 }
  ]), [w, spot])
  await sleep(100)
}
/** a dialog of this kind on screen in the window */
async function dialogUp(w, kind) {
  const s = await t.waitFor((x) => dialogIn(x, w)?.dialog === kind, kind)
  await sleep(300)
  return dialogIn(s, w)
}
/** the page calls alert or confirm (a moment later: the call blocks the page) and keeps the answer */
async function say(w, path, call) {
  await focused()
  await pageJs(at(path), `r = 'pending'; setTimeout(() => { r = String(${call}) }, 50); 1`)
  return dialogUp(w, 'jsDialog')
}
const dialogGone = async (w) => {
  await t.waitFor((s) => !dialogIn(s, w), 'the dialog gone')
  await sleep(300)
}
/** an answer is remembered for the site: the later checks ask anew */
const forget = () => t.dispatch('siteSettings.setPermission', { origin: new URL(at('/')).origin, permission: 'camera', value: null })
const gone = async (w) => {
  await t.waitFor((s) => !promptIn(s, w), 'the question gone')
  await sleep(300)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  const A = (await t.state()).windows[0].id
  const B = await t.dispatch('window.new', {})
  await t.waitFor((s) => s.windows.length === 2, 'a second window')
  await open(A, '/a')
  const tabB = await open(B, '/b')
  await ev(({ BaseWindow, webContents }) => {
    globalThis.__front = 0
    globalThis.__focused = []
    globalThis.__readFront = (w) => {
      w.isFocused = () => globalThis.__front === w.id
      w.isVisible = () => true
    }
    BaseWindow.getAllWindows().forEach(globalThis.__readFront)
    const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0])
    const focus = proto.focus
    proto.focus = function () {
      const w = BaseWindow.getAllWindows().find((x) => x.contentView.children.some((v) => v.webContents === this))
      globalThis.__focused.push(`${w?.id ?? '?'} ${this.getURL().includes('/overlay') ? 'overlay' : 'page'}`)
      return focus.call(this)
    }
  })

  await check('G1 Allow is refused until the window of a question that came up without focus gets it', async () => {
    await setFront(A)
    const p = await ask(B, '/b')
    await sleep(900)
    const allow = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, remember: false })
    assert.equal(await allow(), false, 'refused by main')
    await press(B, 'Allow')
    assert.equal(promptIn(await t.state(), B)?.seq, p.seq, 'the question stays as it is')
    assert.equal(await pageJs(at('/b'), 'r'), 'pending')
    await setFront(B)
    await sleep(800)
    await press(B, 'Allow')
    await gone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'ok', 'Allow works after the window got the focus')
  })
  await forget()

  await check('G2 Block is taken at once there, and Allow is on a question that came up with the focus', async () => {
    await setFront(A)
    const p = await ask(B, '/b')
    assert.equal(await dispatchIn(B, 'permission.respond', { allow: false, promptId: p.promptId, remember: false }), true)
    await gone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'NotAllowedError')
    const q = await ask(A, '/a')
    assert.equal(await dispatchIn(A, 'permission.respond', { allow: true, promptId: q.promptId, remember: false }), true)
    await gone(A)
    assert.equal(await pageJs(at('/a'), 'r'), 'ok')
  })
  await forget()

  await check('G3 a confirm on the window behind takes no focus, and OK waits for the window to get it', async () => {
    await setFront(A)
    const p = await say(B, '/b', "confirm('one')")
    assert.deepEqual(await focused(), [], 'nothing was asked to focus')
    await sleep(700)
    const ok = () => dispatchIn(B, 'page.dialogRespond', { promptId: p.promptId, ok: true })
    assert.equal(await ok(), false, 'refused by main')
    await press(B, 'OK')
    assert.equal(dialogIn(await t.state(), B)?.seq, p.seq, 'the dialog stays as it is')
    await setFront(B)
    assert.equal(await ok(), false, 'refused right after the window got the focus')
    await press(B, 'OK')
    const again = dialogIn(await t.state(), B)
    assert.equal(again?.promptId, p.promptId, 'the dialog is still there')
    assert.ok(again.seq > p.seq, 'opened anew')
    assert.deepEqual(await focused(), [`${B} overlay`], 'the dialog got the keyboard')
    await sleep(700)
    await press(B, 'OK')
    await dialogGone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'true', 'OK works after the wait')
    await setFront(A)
    await say(B, '/b', "confirm('two')")
    await press(B, 'Cancel')
    await dialogGone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'false', 'Cancel is taken at once')
    assert.deepEqual(await focused(), [], 'none as it goes away')
  })

  await check('G4 a sign-in question on the window behind takes no focus, and Sign In waits for the window to get it', async () => {
    await setFront(A)
    await focused()
    const tab = await dispatchIn(B, 'tab.new', { url: at('/private') })
    const p = await dialogUp(B, 'httpAuth')
    await focused()
    await dispatchIn(B, 'auth.respond', { promptId: p.promptId, cancel: true })
    await dialogGone(B)
    assert.deepEqual(await focused(), [], 'none as it goes away')
    await dispatchIn(B, 'tab.reload', {})
    const q = await dialogUp(B, 'httpAuth')
    assert.deepEqual(await focused(), [], 'nothing was asked to focus')
    const signIn = () => dispatchIn(B, 'auth.respond', { promptId: q.promptId, username: 'u', password: 'p' })
    assert.equal(await signIn(), false, 'refused by main')
    await setFront(B)
    assert.equal(await signIn(), false, 'refused right after the window got the focus')
    const again = await dialogUp(B, 'httpAuth')
    assert.ok(again.promptId === q.promptId && again.seq > q.seq, 'opened anew')
    assert.deepEqual(await focused(), [`${B} overlay`])
    await sleep(500)
    assert.equal(await signIn(), true)
    await dialogGone(B)
    await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'site', 'signed in')
  })

  await check('G5 Close Page on the window behind waits for the window to get the focus', async () => {
    await setFront(A)
    await focused()
    const hang = () => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).emit('unresponsive'), at('/private'))
    const answer = (p, close) => dispatchIn(B, 'page.hungRespond', { promptId: p.promptId, close })
    await hang()
    const p = await dialogUp(B, 'pageHung')
    assert.deepEqual(await focused(), [], 'nothing was asked to focus')
    assert.equal(await answer(p, true), false, 'refused by main')
    assert.equal(await answer(p, false), true, 'Wait is taken')
    await dialogGone(B)
    await hang()
    const q = await dialogUp(B, 'pageHung')
    await setFront(B)
    await sleep(300)
    assert.ok(dialogIn(await t.state(), B)?.seq > q.seq, 'opened anew')
    assert.deepEqual(await focused(), [`${B} overlay`])
    await sleep(400)
    assert.equal(await answer(q, true), true)
    await dialogGone(B)
  })

  await check('G6 an alert on the focused window gets the focus and gives it back', async () => {
    await setFront(A)
    await sleep(300)
    const p = await say(A, '/a', "alert('three')")
    assert.deepEqual(await focused(), [`${A} overlay`])
    assert.equal(await dispatchIn(A, 'page.dialogRespond', { promptId: p.promptId, ok: true }), true)
    await dialogGone(A)
    assert.deepEqual(await focused(), [`${A} page`])
  })

  await check('G7 an alert that waited behind a permission question on the window behind takes no focus as it comes up', async () => {
    await setFront(A)
    await dispatchIn(B, 'tab.activate', { id: tabB })
    const p = await ask(B, '/b')
    await pageJs(at('/b'), "setTimeout(() => alert('four'), 50); 1")
    await sleep(500)
    assert.equal(promptIn(await t.state(), B)?.promptId, p.promptId, 'the permission question is on screen, the alert waits')
    assert.deepEqual(await focused(), [], 'none for the question')
    await dispatchIn(B, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
    const d = await dialogUp(B, 'jsDialog')
    assert.deepEqual(await focused(), [], 'none as the one goes and the other comes')
    await setFront(B)
    await sleep(300)
    const again = dialogIn(await t.state(), B)
    assert.ok(again?.promptId === d.promptId && again.seq > d.seq, 'opened anew')
    assert.deepEqual(await focused(), [`${B} overlay`], 'the alert got the keyboard')
    await sleep(700)
    await press(B, 'OK')
    await dialogGone(B)
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('focus58-e2e: all passed')
