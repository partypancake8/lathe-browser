// The popup blocker with frames from another site: a click or key press inside a frame of another site (its own
// process, so the input never reaches the top document's widget) counts for that frame and the pages above it, the
// way Chromium's user activation works, while a page nobody acted in still opens nothing. Also the Pop-up blocked
// toast: its Open button opens the blocked pop-up once, and Always allow lets that one site open pop-ups.
// One hidden launch; the top page comes from 127.0.0.1 and its frame from localhost (another site). Clicks and keys go
// in through the page's DevTools input channel, which the browser routes into the frame like real input; the pages
// are local, nothing here touches the network.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('popup-frames', 6)
process.env.SWYR_WARM_TABS ??= '2'

let pA = 0
let pB = 0
const A = (p) => `http://127.0.0.1:${pA}${p}`
const B = (p) => `http://localhost:${pB}${p}`
const named = (name) => `<!doctype html><title>${name}</title><h1>${name}</h1><script>document.title = ${JSON.stringify(name)} + ':' + (window.opener ? 'opener' : 'none')</script>`

/** the frame, from the other site: each button opens something its own way */
const framePage = () => `<!doctype html><meta charset="utf-8"><style>body{margin:0}button,a{display:block;box-sizing:border-box;width:600px;height:50px;margin:0}</style>
<button id="open" onclick="window.__w = window.open('${A('/p/FromFrame')}')">open</button>
<button id="msg" onclick="parent.postMessage('open', '*')">msg</button>
<a id="link" target="_blank" href="${A('/p/FrameLink')}">link</a>
<button id="two" onclick="window.open('${A('/p/TwoA')}'); window.open('${A('/p/TwoB')}')">two</button>
<input id="key" style="display:block;width:600px;height:50px">`

/** the top page: the frame from the other site, a popup when the frame asks for one, a popup on demand from script */
const topPage = (leave) => `<!doctype html><meta charset="utf-8"><title>Top</title><style>body{margin:0}h1{margin:0;height:40px}</style><h1>Top</h1>
<iframe id="fr" src="${B('/frame')}" style="display:block;width:600px;height:250px;border:0"></iframe>
<script>
addEventListener('message', (e) => { if (e.data === 'open') window.open('/p/FromTop') })
window.__auto = (name) => { window.open('/p/' + name); return true }
${leave ? "addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })" : ''}
</script>`

const serve = (route) => {
  const s = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    res.end(route(u.pathname))
  })
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)))
}
const serverA = await serve((p) => (p === '/top' ? topPage(false) : p === '/leave' ? topPage(true) : p === '/auto' ? topPage(false) : named(decodeURIComponent(p.slice(3)) || 'x')))
pA = serverA.address().port
const serverB = await serve((p) => (p === '/frame' ? framePage() : p === '/auto' ? topPage(false) : named(decodeURIComponent(p.slice(3)) || 'x')))
pB = serverB.address().port

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
let failures = 0
const only = process.env.SWYR_POPUP_ONLY
const check = async (name, fn) => {
  if (only && !name.includes(only)) return
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (err) {
    failures++
    console.log('FAIL ' + name + ': ' + String(err?.message ?? err).slice(0, 400))
  }
}
const popups = (s, name) => s.items.filter((i) => i.kind === 'tab' && (i.url || '').includes('/p/' + name))
const overlay = async () => (await t.state()).windows[0].overlay

/** the tab's web contents, by its URL, with the DevTools input channel attached once */
const wcEval = (url, fn, arg) =>
  ev(
    async ({ webContents }, [u, src, a]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === u)
      if (!wc) throw new Error('no page at ' + u)
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
    },
    [url, fn.toString(), arg]
  )

async function openTop(path) {
  const id = await t.dispatch('tab.new', { url: A(path) })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Top', 'the top page', 10000)
  // the frame from the other site has loaded and runs in its own process
  for (let i = 0; i < 40; i++) {
    const info = await wcEval(A(path), (wc) => ({ frames: wc.mainFrame.frames.map((f) => f.url), own: wc.mainFrame.frames[0] ? wc.mainFrame.frames[0].processId !== wc.mainFrame.processId : false }))
    if (info.frames[0]?.includes('/frame') && info.own) return id
    await sleep(250)
  }
  throw new Error('the frame from another site did not load in its own process')
}

/** a real click at a point of the page, routed by the browser into whichever frame is there */
const click = (path, x, y) =>
  wcEval(
    A(path),
    async (wc, [x, y]) => {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await new Promise((r) => setTimeout(r, 120))
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
      return true
    },
    [x, y]
  )
/** the centre of element #id inside the frame, in page coordinates (the frame sits at y = 40) */
const inFrame = (row) => ({ x: 100, y: 40 + row * 50 + 25 })
const ROW = { open: 0, msg: 1, link: 2, two: 3, key: 4 }
/** the activation of one action lasts 5 s: wait it out so the next check starts with none */
const quiet = () => sleep(5300)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.waitIdle()
  await openTop('/top')

  await check('a click in a frame from another site lets that frame open a pop-up, and the pop-up keeps its opener', async () => {
    const { x, y } = inFrame(ROW.open)
    await click('/top', x, y)
    const s = await t.waitFor((s) => popups(s, 'FromFrame').length === 1, 'the pop-up from the frame', 8000)
    await t.waitFor((s) => popups(s, 'FromFrame')[0]?.title === 'FromFrame:opener', 'the pop-up has window.opener', 8000)
    assert.equal(popups(s, 'FromFrame').length, 1)
  })

  await check('a click in a frame from another site lets the top page open the pop-up the frame asks for (postMessage)', async () => {
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => (i.url || '') === A('/top')).id })
    await quiet()
    const { x, y } = inFrame(ROW.msg)
    await click('/top', x, y)
    await t.waitFor((s) => popups(s, 'FromTop').length === 1, 'the pop-up from the top page', 8000)
  })

  await check('a target=_blank link in a frame from another site opens a tab', async () => {
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => (i.url || '') === A('/top')).id })
    await quiet()
    const { x, y } = inFrame(ROW.link)
    await click('/top', x, y)
    await t.waitFor((s) => popups(s, 'FrameLink').length === 1, 'the link tab', 8000)
  })

  await check('one click in the frame opens one pop-up: the second window.open of the same click is blocked', async () => {
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => (i.url || '') === A('/top')).id })
    await quiet()
    const { x, y } = inFrame(ROW.two)
    await click('/top', x, y)
    await t.waitFor((s) => popups(s, 'TwoA').length === 1, 'the first pop-up', 8000)
    await sleep(1200)
    const s = await t.state()
    assert.equal(popups(s, 'TwoB').length, 0, 'the second pop-up of the same click')
  })

  let blockedId = null
  await check('a page nobody clicked in opens nothing, and the Pop-up blocked toast appears', async () => {
    const id = await openTop('/auto')
    await quiet()
    await wcEval(A('/auto'), (wc) => wc.executeJavaScript("window.__auto('NoInput')", false))
    const o = await (async () => {
      for (let i = 0; i < 20; i++) {
        const o = await overlay()
        if (o?.kind === 'toast' && o.popup) return o
        await sleep(100)
      }
      return overlay()
    })()
    assert.equal(o?.kind, 'toast', 'a toast: ' + JSON.stringify(o))
    assert.equal(o.message, 'Pop-up blocked')
    assert.ok(o.popup?.id, 'the toast can open the pop-up')
    assert.equal(o.popup.host, `127.0.0.1:${pA}`)
    blockedId = o.popup.id
    await sleep(800)
    const s = await t.state()
    assert.equal(popups(s, 'NoInput').length, 0, 'no pop-up')
    assert.equal(s.windows[0].activeItemId, id)
  })

  await check("the toast's Open opens the blocked pop-up, once", async () => {
    assert.ok(blockedId)
    const r = await t.dispatch('popup.openBlocked', { id: blockedId })
    assert.ok(r, 'opened')
    await t.waitFor((s) => popups(s, 'NoInput').length === 1, 'the blocked pop-up opened', 8000)
    assert.equal(await t.dispatch('popup.openBlocked', { id: blockedId }), false, 'a second Open does nothing')
    await sleep(500)
    assert.equal(popups(await t.state(), 'NoInput').length, 1)
  })

  await check('Always allow lets that site open pop-ups with no click, and no other site', async () => {
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => (i.url || '') === A('/auto')).id })
    await quiet()
    await wcEval(A('/auto'), (wc) => wc.executeJavaScript("window.__auto('Again')", false))
    let o = null
    for (let i = 0; i < 20 && !(o?.popup); i++) {
      o = await overlay()
      await sleep(100)
    }
    assert.ok(o?.popup?.id, 'blocked again before it is allowed')
    assert.ok(await t.dispatch('popup.allowSite', { id: o.popup.id }), 'allowed')
    let s = await t.waitFor((s) => popups(s, 'Again').length === 1, 'the blocked pop-up opened on Always allow', 8000)
    assert.equal(s.settings.sitePermissions?.[`http://127.0.0.1:${pA}`]?.popups, 'allow', 'stored in Site Settings')
    // the same site now opens pop-ups with nobody clicking
    await t.dispatch('tab.activate', { id: s.items.find((i) => (i.url || '') === A('/auto')).id })
    await quiet()
    await wcEval(A('/auto'), (wc) => wc.executeJavaScript("window.__auto('Allowed')", false))
    await t.waitFor((s) => popups(s, 'Allowed').length === 1, 'a pop-up with no click on the allowed site', 8000)
    // another site still cannot
    const other = await t.dispatch('tab.new', { url: B('/auto') })
    await t.waitFor((s) => s.items.find((i) => i.id === other)?.title === 'Top', 'the other site', 10000)
    await quiet()
    await ev(async ({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === u).executeJavaScript("window.__auto('OtherSite')", false), B('/auto'))
    await sleep(1500)
    s = await t.state()
    assert.equal(popups(s, 'OtherSite').length, 0, 'another site is still blocked')
    // Site Settings reset takes it back
    await t.dispatch('siteSettings.setPermission', { origin: `http://127.0.0.1:${pA}`, permission: 'popups', value: null })
    assert.equal((await t.state()).settings.sitePermissions?.[`http://127.0.0.1:${pA}`]?.popups, undefined)
  })

  await check('Leave or Stay: a page whose only click was inside a frame from another site counts as touched and is asked', async () => {
    await openTop('/leave')
    await quiet()
    // a click inside the frame that opens nothing (the text field)
    await click('/leave', inFrame(ROW.key).x, inFrame(ROW.key).y)
    await sleep(400)
    const n0 = (await ev(() => globalThis.__swyr.leaveLog())).length
    await ev((_e, a) => globalThis.__swyr.leaveAnswers(a), ['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/AfterLeave') })
    let got = []
    for (let i = 0; i < 30 && !got.length; i++) {
      await sleep(200)
      got = (await ev(() => globalThis.__swyr.leaveLog())).slice(n0)
    }
    assert.ok(got.some((e) => e.asked), 'asked: ' + JSON.stringify(got))
    const s = await t.state()
    assert.equal(s.items.find((i) => i.id === s.windows[0].activeItemId)?.url, A('/leave'), 'Stay kept the page')
    await ev((_e, a) => globalThis.__swyr.leaveAnswers(a), [])
  })
} finally {
  await t.close()
  serverA.closeAllConnections?.()
  serverA.close()
  serverB.closeAllConnections?.()
  serverB.close()
}
console.log(failures ? `popup-frames: ${failures} failed` : 'popup-frames: passed')
process.exit(failures ? 1 : 0)
