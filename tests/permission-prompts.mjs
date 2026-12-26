// Permission prompts and the screen sharing picker, the cases that let a page get more than the person gave, one
// hidden launch, pages from 127.0.0.1 and localhost only:
//   1. a click in the top page does not let a frame from another site share the screen (the click counts for the
//      frame it landed in, not the whole tab)
//   2. a Share that ends with nothing shared (the chosen tab closed meanwhile) records nothing for the site; a share
//      that goes through lists the site as allowed
//   3. one click (a double click's second click) cannot answer the next picker as it appears: Share counts only once
//      a picker has been on screen for a moment, and only for the picker it names
//   4. a prompt nobody answers times out, and the site cannot put the same question straight back up
// The prompt time limit is shortened for the run (SWYR_PROMPT_TIMEOUT_MS, honoured in test runs only). No screen is
// recorded: test runs never use the macOS picker or desktopCapturer.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('permission-prompts', 4)

const step = (name) => console.log('permission-prompts:', name)
const TIMEOUT_MS = 4000
process.env.SWYR_PROMPT_TIMEOUT_MS = String(TIMEOUT_MS)
process.env.SWYR_WARM_TABS ??= '4'

let port = 0
const ASK = `window.__shares = []
window.ask = () => {
  const i = window.__shares.push('pending') - 1
  navigator.mediaDevices.getDisplayMedia({ video: true }).then((s) => {
    window.__streams = [...(window.__streams || []), s]
    window.__shares[i] = { ok: true, video: s.getVideoTracks().map((t) => t.readyState) }
  }, (e) => { window.__shares[i] = { ok: false, name: e.name } })
}`
const pages = {
  '/share': () => `<!doctype html><title>Share</title><button id="go" style="position:fixed;inset:0;width:100%;height:100%" onclick="ask()">share</button><script>${ASK}</script>`,
  '/other': () => `<!doctype html><title>Other tab</title><h1>other tab</h1>`,
  // a frame from another site (localhost vs 127.0.0.1) that may ask for the screen (allow="display-capture")
  '/framed': () =>
    `<!doctype html><title>Framed</title><div style="height:300px">top page</div><iframe id="f" allow="display-capture" src="http://localhost:${port}/inner" style="position:fixed;right:0;bottom:0;width:120px;height:80px"></iframe>`,
  '/inner': () => `<!doctype html><title>inner</title><p>inner</p><script>${ASK}</script>`,
  '/notify': () => `<!doctype html><title>Notify</title><p>notify</p>`
}
const server = http.createServer((req, res) => {
  const body = pages[new URL(req.url, 'http://x').pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(body ? body() : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`
const ORIGIN = A('')

const userData = tmpDir('swyr-permission-prompts-')
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const picker = (s) => (win(s).overlay?.kind === 'permission' && Array.isArray(win(s).overlay.sources) ? win(s).overlay : null)
const tabJs = (prefix, js) =>
  ev(({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : null
  }, [prefix, js])
const frameJs = (prefix, frameUrl, js) =>
  ev(({ webContents }, [p, f, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    const fr = wc?.mainFrame.framesInSubtree.find((x) => x.url.startsWith(f))
    return fr ? fr.executeJavaScript(c, true) : null
  }, [prefix, frameUrl, js])
const clickIn = (W, x, y) =>
  ev((_e, [i, evs]) => globalThis.__swyr.sendInputIn(i, 'page', evs), [
    W,
    [
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
    ]
  ])
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && it.title && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading
  }, 'loaded ' + url)
  await sleep(250)
  return itemId
}
async function settled(get, n) {
  for (let i = 0; i < 80; i++) {
    const r = await get()
    if (Array.isArray(r) && r.length >= n && r.slice(0, n).every((x) => x !== 'pending')) return r
    await sleep(100)
  }
  return get()
}
const shares = () => tabJs(A('/share'), 'window.__shares')
const screenDecision = async () => (await t.state()).settings.sitePermissions?.[ORIGIN]?.screen

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s.windows[0].id

  step('1 a click in the top page does not let a frame from another site share the screen')
  await open(A('/framed'))
  for (let i = 0; i < 50 && !(await frameJs(A('/framed'), `http://localhost:${port}/inner`, 'typeof window.ask')); i++) await sleep(100)
  assert.equal(await clickIn(W, 40, 40), true, 'clicked the top page')
  // the frame asks with an activation of its own that no person gave it
  await frameJs(A('/framed'), `http://localhost:${port}/inner`, 'window.ask(); 1')
  const framed = await settled(() => frameJs(A('/framed'), `http://localhost:${port}/inner`, 'window.__shares'), 1)
  const pickerForFrame = picker(await t.state())
  if (pickerForFrame) await t.dispatch('permission.respond', { allow: false, promptId: pickerForFrame.promptId })
  assert.equal(pickerForFrame, null, 'no picker for a frame the person did not click in')
  assert.equal(framed[0]?.ok, false, 'the frame is refused: ' + JSON.stringify(framed))

  step('2 a Share that shares nothing records nothing; one that goes through lists the site')
  const otherId = await open(A('/other'))
  await open(A('/share'))
  await clickIn(W, 200, 200)
  s = await t.waitFor((s) => picker(s), 'picker', 8000)
  let p = picker(s)
  const otherSource = p.sources.find((x) => x.name === 'Other tab')
  assert.ok(otherSource, 'the other tab is on offer')
  // the tab the person picks closes before the Share lands
  await t.dispatch('tab.close', { id: otherId })
  await t.waitFor((s) => !s.items.some((i) => i.id === otherId && win(s).tabs[i.id]), 'other tab closed').catch(() => undefined)
  await sleep(600)
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: p.promptId, sourceId: otherSource.id }), true)
  let r = await settled(shares, 1)
  assert.equal(r[0].ok, false, 'nothing shared: ' + JSON.stringify(r))
  assert.equal(await screenDecision(), undefined, 'a share that did not happen records nothing for the site')

  step('3 Share answers only the picker on screen, once it has been there a moment')
  const other2 = await open(A('/other'))
  await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url?.startsWith(A('/share')))?.id })
  await sleep(300)
  // two requests, each from its own click: two pickers, one queued behind the other
  await clickIn(W, 200, 200)
  s = await t.waitFor((s) => picker(s), 'first picker', 8000)
  const first = picker(s)
  await clickIn(W, 210, 210)
  await sleep(700)
  const src = (pk) => pk.sources.find((x) => x.name === 'Other tab').id
  // the second click of a double click lands on the next picker as it appears: it answers nothing. The Share that takes
  // the first picker and the early one to the second are sent in one call to the app, the early one as the second picker
  // is drawn, so a slow test call cannot make it late (PICKER_ARM_MS in src/main/sitesettings/PermissionPrompts.ts). A
  // stall of the main process could still delay it and fail this step: a false failure, not a false pass
  const early = await ev(async ({ webContents }, [promptId, sourceId]) => {
    const g = globalThis.__swyr
    const overlay = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
    // each picker is drawn as a new element
    await overlay.executeJavaScript(`(() => {
      const sheet = () => document.querySelector('[data-testid="screen-sources"]')
      const before = sheet()
      const end = performance.now() + 8000
      window.__nextPicker = new Promise((resolve) => {
        const tick = () => (sheet() && sheet() !== before ? resolve(true) : performance.now() > end ? resolve(false) : setTimeout(tick, 5))
        tick()
      })
      return before !== null
    })()`)
    const drawn = overlay.executeJavaScript('window.__nextPicker')
    const t0 = Date.now()
    const first = await g.dispatch('permission.respond', { allow: true, promptId, sourceId })
    if (!(await drawn)) return { first, drawn: false }
    const second = g.getState().windows[0].overlay
    const after = Date.now() - t0
    const took = await g.dispatch('permission.respond', { allow: true, promptId: second.promptId, sourceId: second.sources.find((x) => x.name === 'Other tab').id })
    return { first, drawn: true, second, took, after }
  }, [first.promptId, src(first)])
  assert.equal(early.first, true, 'the first picker, on screen for a while, takes Share')
  assert.equal(early.drawn, true, 'the second picker was drawn')
  const second = early.second
  assert.notEqual(second.promptId, first.promptId, 'the second picker is another one')
  assert.equal(early.took, false, `a Share right as the picker appears is not taken (sent ${early.after} ms after the first Share)`)
  assert.equal(picker(await t.state())?.promptId, second.promptId, 'the second picker stays')
  // nor does a Share that does not name the picker
  await sleep(600)
  assert.equal(await t.dispatch('permission.respond', { allow: true, sourceId: src(second) }), false, 'Share must name its picker')
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: second.promptId, sourceId: src(second) }), true, 'taken once it has been on screen')
  r = await settled(shares, 3)
  assert.equal(r[1].ok, true, 'first share: ' + JSON.stringify(r))
  assert.equal(r[2].ok, true, 'second share: ' + JSON.stringify(r))
  assert.equal(await screenDecision(), 'allow', 'a share that went through lists the site')
  await tabJs(A('/share'), '(window.__streams || []).forEach((s) => s.getTracks().forEach((t) => t.stop())); 1')
  void other2

  step('4 a prompt that times out keeps the site from asking again straight away')
  await open(A('/notify'))
  const ask = `Notification.requestPermission().then((p) => { window.__perm = p; return p })`
  await tabJs(A('/notify'), `window.__perm = null; ${ask}; 1`)
  await t.waitFor((s) => win(s).overlay?.kind === 'permission' && win(s).overlay.permission === 'notifications', 'notification prompt', 8000)
  // nobody answers
  await t.waitFor((s) => win(s).overlay?.kind !== 'permission', 'prompt timed out', TIMEOUT_MS + 6000)
  assert.equal(await tabJs(A('/notify'), 'window.__perm'), 'denied', 'the timed-out request is denied')
  // straight away again: denied at once, with no prompt
  await tabJs(A('/notify'), `window.__perm = null; ${ask}; 1`)
  await sleep(800)
  assert.notEqual(win(await t.state()).overlay?.kind, 'permission', 'no second prompt')
  assert.equal(await tabJs(A('/notify'), 'window.__perm'), 'denied', 'asked again at once: denied')
  assert.equal((await t.state()).settings.sitePermissions?.[ORIGIN]?.notifications, undefined, 'nothing remembered for the site')
  console.log('PERMISSION PROMPTS OK')
} finally {
  await t.close()
  server.close()
}
