// The wait before a question can be answered yes, on a window the person comes back to. One hidden launch with two
// windows, pages on 127.0.0.1. Hidden windows never become key, so the test says which window reads as focused and
// whether they read as visible (it replaces isFocused and isVisible on the window objects), emits the window's focus
// event itself and notes which contents swyr asks to focus.
//   H1 outside test runs Allow is refused before the window got the focus, also when the window does not read as visible
//   H2 Allow is refused from the moment the window gets the focus
//   H3 Close Page of "Page not responding" is refused for a moment after the window got the focus, Wait is taken at once
//   H4 each time the window gets the focus again, Allow, OK, Sign In and Close Page are refused for a moment, and the
//      question stays as it is (what was typed in it too)
//   H5 Share in the screen sharing picker is refused until the window got the focus and for a moment after
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('focus62-e2e', 4)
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
    res.writeHead(401, { 'www-authenticate': 'Basic realm="focus62"', 'content-type': 'text/html' })
    return res.end('<title>refused</title>')
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>site</title><body style="height:600px">site<script>window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }
window.share = () => { r = 'pending'; navigator.mediaDevices.getDisplayMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }
addEventListener('click', () => { if (location.pathname === '/share') share() })</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (w, command, payload) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload ?? {}])
const overlayIn = (s, w) => s.windows.find((x) => x.id === w)?.overlay
const overlayNow = async (w) => overlayIn(await t.state(), w)
const overlayJs = (w, js) => ev((_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [w, js])
const pageJs = (url, js) =>
  ev(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).executeJavaScript(c, true), [url, js])
/** the window that reads as focused from here on; it hears of it as from the system */
const setFront = (id) =>
  ev(({ BaseWindow }, i) => {
    globalThis.__front = i
    BaseWindow.fromId(i).emit('focus')
  }, id)
const setVisible = (v) => ev((_e, x) => void (globalThis.__visible = x), v)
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
/** the question on screen in the window, once one of this kind is */
async function up(w, is, what) {
  const s = await t.waitFor((x) => is(overlayIn(x, w)), what)
  await sleep(300)
  return overlayIn(s, w)
}
const gone = async (w) => {
  await t.waitFor((s) => !overlayIn(s, w), 'the question gone')
  await sleep(300)
}
const isDialog = (kind) => (o) => o?.kind === 'dialog' && o.dialog === kind
async function ask(w, path) {
  await pageJs(at(path), 'cam(); 1')
  return up(w, (o) => o?.kind === 'permission', 'a question')
}
/** a question that came up on window B while the person was in A, handed over and past its first wait */
async function handedOver(A, B, put) {
  await setFront(A)
  const p = await put()
  await setFront(B)
  await sleep(800)
  await setFront(A)
  await sleep(100)
  await focused()
  return p
}
/** B gets the focus again: a yes is refused, the question is not opened anew, and a yes is taken after the wait */
async function waitsAgain(B, yes) {
  const before = await overlayNow(B)
  await setFront(B)
  assert.equal(await yes(), false, 'refused as the window gets the focus again')
  await sleep(100)
  const after = await overlayNow(B)
  assert.deepEqual([after?.promptId, after?.seq], [before.promptId, before.seq], 'the question stays as it is')
  assert.deepEqual(await focused(), [], 'nothing was asked to focus')
}
/** an answer is remembered for the site: the later checks ask anew */
const forget = () => t.dispatch('siteSettings.setPermission', { origin: new URL(at('/')).origin, permission: 'camera', value: null })

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  const A = (await t.state()).windows[0].id
  const B = await t.dispatch('window.new', {})
  await t.waitFor((s) => s.windows.length === 2, 'a second window')
  await open(A, '/a')
  await open(B, '/b')
  await ev(async ({ BaseWindow, webContents }, i) => {
    globalThis.__front = 0
    globalThis.__visible = true
    globalThis.__focused = []
    for (const w of BaseWindow.getAllWindows()) {
      w.isFocused = () => globalThis.__front === w.id
      w.isVisible = () => globalThis.__visible
    }
    const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0])
    const focus = proto.focus
    proto.focus = function () {
      const w = BaseWindow.getAllWindows().find((x) => x.contentView.children.some((v) => v.webContents === this))
      globalThis.__focused.push(`${w?.id ?? '?'} ${this.getURL().includes('/overlay') ? 'overlay' : 'page'}`)
      return focus.call(this)
    }
    // swyr's own object with the test flag, taken from its list of windows as a command looks one up
    const find = Array.prototype.find
    Array.prototype.find = function (...args) {
      if (this[0]?.core?.commands && this[0].win) globalThis.__core = this[0].core
      return find.apply(this, args)
    }
    try {
      await globalThis.__swyr.dispatchIn(i, 'permission.respond', { allow: false })
    } finally {
      Array.prototype.find = find
    }
  }, A)
  assert.equal(await ev(() => globalThis.__core?.test), true, 'the test flag is within reach')

  await check('H1 outside test runs Allow waits for the focus also on a window that does not read as visible', async () => {
    await setFront(A)
    const p = await ask(B, '/b')
    await setVisible(false)
    const allow = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, remember: false })
    try {
      await ev(() => void (globalThis.__core.test = false))
      assert.equal(await allow(), false, 'refused')
    } finally {
      await ev(() => void (globalThis.__core.test = true))
    }
    assert.equal(await allow(), true, 'a test run with hidden windows takes it')
    await setVisible(true)
    await gone(B)
  })
  await setVisible(true)
  await forget()

  await check('H2 Allow is refused from the moment the window gets the focus', async () => {
    await setFront(A)
    const p = await ask(B, '/b')
    await setVisible(false)
    try {
      const taken = await ev(async ({ BaseWindow }, [i, payload]) => {
        const core = globalThis.__core
        const w = core.windows.find((x) => x.id === i)
        globalThis.__front = i
        BaseWindow.fromId(i).emit('focus')
        return core.commands.run('permission.respond', payload, w)
      }, [B, { allow: true, promptId: p.promptId, remember: false }])
      assert.equal(taken, false)
    } finally {
      await setVisible(true)
    }
    await dispatchIn(B, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
    await gone(B)
  })
  await forget()

  await check('H4a Allow waits anew each time', async () => {
    const p = await handedOver(A, B, () => ask(B, '/b'))
    const allow = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, remember: false })
    await waitsAgain(B, allow)
    await sleep(600)
    await setFront(A)
    await waitsAgain(B, allow)
    await sleep(600)
    assert.equal(await allow(), true, 'taken after the wait')
    await gone(B)
  })
  await forget()

  await check('H4b so does Allow on a question that came up with the focus', async () => {
    await setFront(B)
    const p = await ask(B, '/b')
    await setFront(A)
    await focused()
    const allow = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, remember: false })
    await waitsAgain(B, allow)
    await sleep(600)
    assert.equal(await allow(), true, 'taken after the wait')
    await gone(B)
  })
  await forget()

  await check('H4c so does OK, and the text typed for a prompt stays', async () => {
    const p = await handedOver(A, B, async () => {
      await pageJs(at('/b'), "r = 'pending'; setTimeout(() => { r = String(prompt('name')) }, 50); 1")
      return up(B, isDialog('jsDialog'), 'a prompt')
    })
    await overlayJs(B, "document.querySelector('input[aria-label=\"Answer\"]').select(); document.execCommand('insertText', false, 'typed')")
    const ok = () => dispatchIn(B, 'page.dialogRespond', { promptId: p.promptId, ok: true, text: 'typed' })
    await waitsAgain(B, ok)
    assert.equal(await overlayJs(B, "document.querySelector('input[aria-label=\"Answer\"]').value"), 'typed')
    await sleep(600)
    assert.equal(await ok(), true, 'taken after the wait')
    await gone(B)
  })

  await check('H5 Share waits for the window to get the focus, and a moment after', async () => {
    await open(B, '/share')
    await setFront(A)
    await ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'page', [
      { type: 'mouseMove', x: 200, y: 200 },
      { type: 'mouseDown', x: 200, y: 200, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 200, y: 200, button: 'left', clickCount: 1 }
    ]), B)
    const p = await up(B, (o) => o?.kind === 'permission' && Array.isArray(o.sources), 'a picker')
    await sleep(600)
    const share = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, sourceId: p.sources[0].id })
    assert.equal(await share(), false, 'refused before')
    await setFront(B)
    await sleep(100)
    assert.equal(await share(), false, 'refused right after')
    const again = await overlayNow(B)
    assert.ok(again?.promptId === p.promptId && again.seq > p.seq, 'opened anew')
    await sleep(600)
    await setFront(A)
    await focused()
    await waitsAgain(B, share)
    await sleep(600)
    assert.equal(await share(), true, 'taken after the wait')
    await gone(B)
  })

  await check('H4e so does Sign In', async () => {
    const p = await handedOver(A, B, async () => {
      await dispatchIn(B, 'tab.new', { url: at('/private') })
      return up(B, isDialog('httpAuth'), 'a sign-in')
    })
    const signIn = () => dispatchIn(B, 'auth.respond', { promptId: p.promptId, username: 'u', password: 'p' })
    await waitsAgain(B, signIn)
    await sleep(600)
    assert.equal(await signIn(), true, 'taken after the wait')
    await gone(B)
  })

  const hang = (path) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).emit('unresponsive'), at(path))
  const hung = async (path) => {
    await hang(path)
    return up(B, isDialog('pageHung'), 'not responding')
  }
  const answerHung = (p, close) => dispatchIn(B, 'page.hungRespond', { promptId: p.promptId, close })

  await check('H3 Close Page is refused for a moment after the window got the focus, Wait is taken at once', async () => {
    await open(B, '/h3')
    await setFront(A)
    const p = await hung('/h3')
    await setFront(B)
    await sleep(100)
    assert.equal(await answerHung(p, true), false, 'refused right after')
    assert.equal(await answerHung(p, false), true, 'Wait')
    await gone(B)
  })

  await check('H4d so does Close Page', async () => {
    await open(B, '/h4')
    const p = await handedOver(A, B, () => hung('/h4'))
    await waitsAgain(B, () => answerHung(p, true))
    assert.equal(await answerHung(p, false), true, 'Wait is taken at once')
    await gone(B)
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('focus62-e2e: all passed')
