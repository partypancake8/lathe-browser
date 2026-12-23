// A permission question on a window the person is not in takes no focus. One hidden launch with two windows, pages on
// 127.0.0.1. Hidden windows never become key, so the test says which window reads as focused (it replaces isFocused on
// the window objects) and notes which contents swyr asks to focus.
//   F1 a question of a page in the window behind comes up there and asks for no focus
//   F2 it asks for none as it goes away by itself either
//   F3 when that window gets the focus, the question on screen in it gets the keyboard; after one that went away the page does
//   F4 a question in the focused window gets the focus as it comes up, and its page gets it back
//   F6 Allow is refused for a moment after that window got the focus, however long the question was up before
//   F5 the same while a window that hangs on it (an extension's popup) is the focused one
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('focus57-e2e', 4)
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

const server = http.createServer((_req, res) => {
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
const pageJs = (url, js) =>
  ev(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).executeJavaScript(c, true), [url, js])
/** the window (or none: 0) that reads as focused from here on; it hears of it as from the system */
const setFront = (id) =>
  ev(({ BaseWindow }, i) => {
    globalThis.__front = i
    BaseWindow.fromId(i)?.emit('focus')
  }, id)
const front = () => ev(({ BaseWindow }) => BaseWindow.getAllWindows().filter((w) => w.isFocused()).map((w) => w.id))
/** what swyr asked to focus since the last call, in order: the window it is in and whether it is its overlay or its page */
const focused = () => ev(() => globalThis.__focused.splice(0))
const overlayFocused = (w) =>
  ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children.find((v) => v.webContents?.getURL().includes('/overlay'))?.webContents.isFocused() ?? null, w)
async function open(w, path) {
  const id = await dispatchIn(w, 'tab.new', { url: at(path) })
  await t.waitFor((s) => {
    const x = s.windows.find((v) => v.id === w)
    return s.items.find((i) => i.id === id)?.title === 'site' && x.activeItemId === id && !x.tabs[id]?.loading
  }, 'loaded ' + path)
  await sleep(300)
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
  await open(B, '/b')
  await ev(({ BaseWindow, webContents }) => {
    globalThis.__front = 0
    globalThis.__focused = []
    globalThis.__readFront = (w) => {
      w.isFocused = () => globalThis.__front === w.id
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

  await check('F1 a question on the window behind comes up there without focus and can be answered', async () => {
    await setFront(A)
    await ask(B, '/b')
    assert.deepEqual(await focused(), [], 'nothing was asked to focus')
    assert.equal(await overlayFocused(B), false, 'its overlay has no focus')
    assert.deepEqual(await front(), [A], 'the focused window is the same')
    await press(B, 'Block')
    await gone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'NotAllowedError', 'the click on Block answered it')
  })
  await forget()

  await check('F2 a question on the window behind that goes away by itself asks for no focus', async () => {
    await setFront(A)
    await ask(B, '/b')
    await focused()
    await pageJs(at('/b'), 'location.reload(); 1')
    await gone(B)
    assert.deepEqual(await focused(), [])
  })

  await check('F3 the window gets the focus: the question on screen gets the keyboard, or the page once it is gone', async () => {
    await focused()
    await setFront(B)
    await sleep(300)
    assert.deepEqual(await focused(), [`${B} page`], 'after the question that went away')
    await setFront(0)
    const p = await ask(B, '/b')
    assert.deepEqual(await focused(), [], 'none while no window of swyr is focused')
    await ev(({ BaseWindow }, i) => {
      globalThis.__front = 0
      BaseWindow.fromId(i).emit('focus')
    }, B)
    await sleep(300)
    assert.deepEqual(await focused(), [], 'none when the focus has moved on by then')
    await setFront(B)
    await sleep(300)
    assert.deepEqual(await focused(), [`${B} overlay`], 'the question')
    await setFront(A)
    await setFront(B)
    await sleep(300)
    assert.deepEqual(await focused(), [], 'once')
    await dispatchIn(B, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
    await gone(B)
  })

  await check('F6 Allow waits anew once the window of a question that came up without focus gets it', async () => {
    await setFront(A)
    const p = await ask(B, '/b')
    await sleep(900)
    const allow = () => dispatchIn(B, 'permission.respond', { allow: true, promptId: p.promptId, remember: false })
    await setFront(B)
    await allow()
    await sleep(100)
    await press(B, 'Allow')
    const again = promptIn(await t.state(), B)
    assert.equal(again?.promptId, p.promptId, 'the question is still there')
    assert.ok(again.seq > p.seq, 'opened anew: the guard in the overlay starts over')
    assert.equal(await pageJs(at('/b'), 'r'), 'pending', 'and unanswered')
    await sleep(700)
    await press(B, 'Allow')
    await gone(B)
    assert.equal(await pageJs(at('/b'), 'r'), 'ok', 'Allow works after the wait')
  })
  await forget()

  await check('F4 a question on the focused window gets the focus and gives it back', async () => {
    await setFront(A)
    await sleep(300)
    const p = await ask(A, '/a')
    assert.deepEqual(await focused(), [`${A} overlay`])
    await dispatchIn(A, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
    await gone(A)
    assert.deepEqual(await focused(), [`${A} page`])
  })

  await check('F5 so does one on a window whose popup is focused', async () => {
    const popup = await ev(({ BaseWindow, BrowserWindow }, i) => {
      const w = new BrowserWindow({ show: false, parent: BaseWindow.fromId(i) })
      globalThis.__readFront(w)
      return w.id
    }, A)
    try {
      await setFront(popup)
      const p = await ask(A, '/a')
      assert.deepEqual(await focused(), [`${A} overlay`])
      await dispatchIn(A, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
      await gone(A)
    } finally {
      await ev(({ BaseWindow }, i) => BaseWindow.fromId(i)?.destroy(), popup)
    }
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('focus57-e2e: all passed')
