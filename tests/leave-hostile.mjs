// Leave or Stay against a hostile page: a page that asks to stay (beforeunload) and tries everything a page can do
// while its unload is being decided (location changes, history.pushState, popups, faked mouse buttons, removing and
// adding its handler, timers that navigate afterwards, a storm of its own navigations, a frame of another origin that
// objects and pulls the top page elsewhere). The page decides nothing but whether it objects: with the answer Stay
// it is the same document at the same URL, with Leave the tab ends up exactly where the person's own action was going
// (closed, or the URL they chose), never at a URL the page picked, and with no answer it stays. One hidden launch, a
// local server (two ports of 127.0.0.1, for a frame of another origin), answers from the test hook: no dialog is shown.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('leave-hostile', 8)
process.env.SWYR_WARM_TABS ??= '2'

const hits = []
const page = (title, body = '', head = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<h1>${title}</h1>${body}`
let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
let port2 = 0
/** another origin on the same site: input the test sends reaches a frame from here (not one from another site) */
const B = (p) => `http://127.0.0.1:${port2}${p}`

/** the hostile page; ?push also moves its own URL with history.pushState while it objects */
const hostile = (push) =>
  page(
    'Hostile',
    '<input id="f" value="draft" style="display:block;width:300px;height:40px"><button id="inc" style="display:block;width:300px;height:50px">count</button>',
    `<script>{
      let n = 0
      window.__n = () => n
      window.__bu = 0
      addEventListener('DOMContentLoaded', () => (document.getElementById('inc').onclick = () => { n++ }))
      const evil = (x) => '/p/Evil' + x
      const fakeButton = (b) => { try { window.dispatchEvent(new MouseEvent('mouseup', { button: b, cancelable: true })) } catch {} }
      function stay(e) {
        window.__bu++
        e.preventDefault()
        e.returnValue = ''
        try { location.href = evil('Href') } catch {}
        try { location.replace(evil('Replace')) } catch {}
        try { location.reload() } catch {}
        ${push ? "try { history.pushState({}, '', evil('Push')) } catch {}" : ''}
        try { window.open(evil('Pop')) } catch {}
        fakeButton(3)
        fakeButton(4)
        try { removeEventListener('beforeunload', stay); addEventListener('beforeunload', stay) } catch {}
        setTimeout(() => { try { location.href = evil('After') } catch {} }, 0)
        setTimeout(() => { try { location.assign(evil('Later')) } catch {} }, 150)
      }
      addEventListener('beforeunload', stay)
      // its own navigations, many of them, quickly, with faked mouse Back and Forward buttons in between
      window.__storm = (count = 40) => { let k = 0; const t = setInterval(() => { k++; if (k > count) clearInterval(t)
        try { if (k % 4 === 0) location.reload(); else location.assign(evil('Storm' + k)) } catch {}
        fakeButton(3); fakeButton(4) }, 25) }
    }</script>`
  )

const pages = {
  '/hostile': () => hostile(false),
  '/hostile-push': () => hostile(true),
  // no handler of its own; its cross-site frame objects and tries to pull the top page elsewhere
  '/framed': () => page('Framed', `<iframe id="fr" src="${B('/frame-hostile')}" style="display:block;width:300px;height:120px;border:0"></iframe>`),
  '/frame-hostile': () =>
    page(
      'Frame',
      '<button id="fb" style="position:fixed;inset:0;width:100%;height:100%">frame</button>',
      `<style>body{margin:0}h1{display:none}</style><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''
        try { top.location = ${JSON.stringify(A('/p/EvilFrameTop'))} } catch {} })</script>`
    )
}

// opens a pop-up with no address and writes a page that objects into it
pages['/opener'] = () =>
  page('Opener', `<button id="go" style="display:block;width:300px;height:80px">open</button><script>document.getElementById('go').onclick = () => {
    const p = window.open()
    p.document.write('<title>Written</title><button id="b" style="position:fixed;inset:0;width:100%;height:100%">written</button>')
    p.document.close()
    p.onbeforeunload = (e) => { e.preventDefault(); return '' }
  }</script>`)

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  hits.push(p)
  const body = pages[p]?.() ?? (p.startsWith('/p/') ? page(decodeURIComponent(p.slice(3))) : null)
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(body ?? 'no')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
const server2 = http.createServer((req, res) => server.emit('request', req, res))
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
port2 = server2.address().port

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
let failures = 0
// SWYR_LEAVE_ONLY=<regex>: run only the checks whose name matches
const only = process.env.SWYR_LEAVE_ONLY ? new RegExp(process.env.SWYR_LEAVE_ONLY, 'i') : null
async function check(name, fn) {
  if (only && !only.test(name)) return
  hitsFrom = hits.length
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (err) {
    failures++
    console.log('FAIL ' + name + ': ' + String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 600))
  }
}

const answers = (list) => ev((_e, a) => globalThis.__swyr.leaveAnswers(a), list)
const log = () => ev(() => globalThis.__swyr.leaveLog())
const send = (events) => ev((_e, evs) => globalThis.__swyr.sendInput('page', evs), events)
/** run script in the active tab's page without a user gesture (a gesture would let any page object) */
const pageJs = (js) =>
  ev(async ({ webContents }, [code, wcId]) => {
    const wc = webContents.fromId(wcId)
    return wc && !wc.isDestroyed() ? wc.executeJavaScript(code, false) : '__gone__'
  }, [js, activeWcId])
let activeWcId = -1
const findActiveWc = () => ev(({ webContents }, url) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === url)?.id ?? -1, currentUrl)
let currentUrl = ''
let hitsFrom = 0
/** pages the hostile page picked that were requested during the current check */
const evilHits = () => hits.slice(hitsFrom).filter((h) => /Evil/i.test(h))
const tabs = (s) => s.items.filter((i) => i.kind === 'tab')

async function rect(sel) {
  const r = await pageJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const a = el.getBoundingClientRect(); return { x: Math.round(a.x + a.width / 2), y: Math.round(a.y + a.height / 2) } })()`)
  assert.ok(r && typeof r === 'object', 'no element ' + sel)
  return r
}
const click = async ({ x, y }) =>
  assert.ok(
    await send([
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
    ]),
    'page ready for a click'
  )

/** a tab at /p/Before<q>, then the hostile page on top of it (so Back has somewhere to go), clicked and typed in */
async function hostileTab(q, path = '/hostile') {
  const id = await t.dispatch('tab.new', { url: A('/p/Before' + q) })
  await t.waitFor((s) => active(s)?.id === id && active(s)?.title === 'Before' + q && !win(s).tabs[id]?.loading, 'the first page of ' + q, 10000)
  currentUrl = A(`${path}?${q}`)
  await t.dispatch('tab.navigate', { url: currentUrl })
  await t.waitFor((s) => active(s)?.url === currentUrl && active(s)?.title === 'Hostile' && !win(s).tabs[id]?.loading, 'the hostile page ' + q, 10000)
  activeWcId = await findActiveWc()
  assert.ok(activeWcId > 0, 'found the page')
  await sleep(300)
  await click(await rect('#inc'))
  await click(await rect('#inc'))
  await click(await rect('#f'))
  await send([{ type: 'char', keyCode: 'x' }])
  await sleep(300)
  assert.equal(await pageJs('window.__n()'), 2, 'the page counted two clicks')
  return id
}

/** the page is the same document, at the same URL, with its script state and typed text, and the tab shows that URL */
async function kept(id, what) {
  await sleep(700)
  const s = await t.state()
  const item = s.items.find((i) => i.id === id)
  assert.ok(item, what + ': the tab is still open')
  assert.equal(await pageJs('location.href'), currentUrl, what + ': same URL')
  assert.equal(await pageJs('window.__n()'), 2, what + ': same document (script state intact)')
  assert.equal(await pageJs(`document.getElementById('f').value`), 'draftx', what + ': typed text intact')
  assert.equal(item.url, currentUrl, what + ': the sidebar shows the page that stayed')
  assert.deepEqual(evilHits(), [], what + ': no page the hostile page picked was ever requested')
}

/** the objections logged since `from`; waits for at least one */
async function objections(from, label, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const l = await log()
    if (l.length > from) return l.slice(from)
    await sleep(100)
  }
  throw new Error('no objection logged for ' + label)
}
const asked = (entries) => entries.filter((e) => e.asked)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'first window')
  await t.waitIdle()

  await check('a page nobody clicked in cannot object: no question, the navigation goes through', async () => {
    const id = await t.dispatch('tab.new', { url: A('/hostile?nogesture') })
    await t.waitFor((s) => active(s)?.id === id && active(s)?.title === 'Hostile' && !win(s).tabs[id]?.loading, 'the hostile page', 10000)
    currentUrl = A('/hostile?nogesture')
    activeWcId = await findActiveWc()
    assert.equal(await pageJs('navigator.userActivation.hasBeenActive'), false, 'nobody acted in the page')
    const n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/NoGesture') })
    await t.waitFor((s) => active(s)?.url === A('/p/NoGesture') && active(s)?.title === 'NoGesture', 'went on', 8000)
    await sleep(500)
    const got = (await log()).slice(n0)
    assert.deepEqual(asked(got), [], 'nobody was asked: ' + JSON.stringify(got))
    assert.equal(got.some((e) => e.leave), false, 'no objection was let through')
    assert.equal(active(await t.state()).url, A('/p/NoGesture'), 'and it is still there')
    assert.deepEqual(evilHits(), [], 'no page the hostile page picked was requested')
    await answers([])
  })

  await check('a page cannot fake the mouse Back button to make swyr navigate', async () => {
    const id = await t.dispatch('tab.new', { url: A('/p/FakeOne') })
    await t.waitFor((s) => active(s)?.id === id && active(s)?.title === 'FakeOne' && !win(s).tabs[id]?.loading, 'first page', 10000)
    await t.dispatch('tab.navigate', { url: A('/p/FakeTwo') })
    await t.waitFor((s) => active(s)?.url === A('/p/FakeTwo') && active(s)?.title === 'FakeTwo' && !win(s).tabs[id]?.loading, 'second page', 10000)
    currentUrl = A('/p/FakeTwo')
    activeWcId = await findActiveWc()
    await pageJs(`for (let i = 0; i < 20; i++) { window.dispatchEvent(new MouseEvent('mouseup', { button: 3, cancelable: true })); document.dispatchEvent(new MouseEvent('mouseup', { button: 3, bubbles: true, cancelable: true })) } true`)
    await sleep(1500)
    assert.equal(active(await t.state()).url, A('/p/FakeTwo'), 'the tab did not go back')
  })

  await check('typed URL: Stay keeps the same document at the same URL, whatever the page tries meanwhile', async () => {
    const id = await hostileTab('typedstay')
    const n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/TypedStay') })
    const got = await objections(n0, 'the typed URL')
    assert.equal(asked(got).length, 1, 'asked once: ' + JSON.stringify(got))
    assert.equal(got.some((e) => e.leave), false, 'nothing was let through')
    await kept(id, 'Stay')
    assert.equal(await pageJs('typeof window.swyr'), 'undefined', 'a web page has no swyr API')
  })

  await check('typed URL over a pop-up its opener wrote: Stay gives the tab its own address back', async () => {
    const id = await t.dispatch('tab.new', { url: A('/opener') })
    await t.waitFor((s) => active(s)?.id === id && active(s)?.title === 'Opener' && !win(s).tabs[id]?.loading, 'the opener', 10000)
    currentUrl = A('/opener')
    activeWcId = await findActiveWc()
    await sleep(300)
    await click(await rect('#go'))
    const s = await t.waitFor((x) => active(x) && active(x).id !== id, 'the pop-up in front', 10000)
    const popup = active(s).id
    await sleep(500)
    const own = active(await t.state()).url
    const seen = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getType() === 'window' && w.opener).map((w) => ({ id: w.id, getURL: w.getURL(), frame: w.mainFrame.url })))
    const before = await seen()
    console.log('pop-up: tab address ' + JSON.stringify(own) + ', page ' + JSON.stringify(before))
    assert.equal(before.length, 1, 'one pop-up')
    activeWcId = before[0].id
    await click(await rect('#b'))
    const n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/OverPopup') })
    const got = await objections(n0, 'the typed URL')
    assert.equal(asked(got).length, 1, 'asked once: ' + JSON.stringify(got))
    await sleep(700)
    const item = (await t.state()).items.find((i) => i.id === popup)
    console.log('pop-up after Stay: tab address ' + JSON.stringify(item?.url) + ', page ' + JSON.stringify(await seen()))
    assert.equal(await pageJs('document.getElementById("b").textContent'), 'written', 'the written page stayed')
    assert.equal(item.url, own, 'the tab shows its own address again')
    await answers(['leave'])
    await t.dispatch('tab.close', { id: popup, force: true })
  })

  await check('typed URL: with no answer the page stays', async () => {
    const id = (await t.state()).windows[0].activeItemId
    const n0 = (await log()).length
    await answers([])
    await t.dispatch('tab.navigate', { url: A('/p/TypedNoAnswer') })
    const got = await objections(n0, 'the typed URL')
    assert.equal(asked(got).length, 1, 'asked once')
    assert.equal(got.some((e) => e.leave), false)
    await kept(id, 'no answer')
  })

  await check('a storm of the page\'s own navigations and faked mouse buttons after a Stay asks nothing and changes nothing, with Leave answers waiting', async () => {
    const id = (await t.state()).windows[0].activeItemId
    const n0 = (await log()).length
    // answers that a question would use up: the storm must not be asked about at all
    await answers(['leave', 'leave', 'leave'])
    await pageJs('window.__storm(); true')
    await sleep(2500)
    const got = (await log()).slice(n0)
    assert.ok(got.length >= 1, 'the page objected to its own navigations')
    assert.equal(asked(got).length, 0, 'no question for the page\'s own navigations after a Stay: ' + JSON.stringify(asked(got)))
    assert.equal(got.some((e) => e.leave), false, 'nothing was let through')
    await answers([])
    await kept(id, 'storm')
  })

  await check('typed URL: Leave lands exactly on the typed URL, never where the page tried to go', async () => {
    const n0 = (await log()).length
    await answers(['leave'])
    await t.dispatch('tab.navigate', { url: A('/p/TypedLeave') })
    const got = await objections(n0, 'the typed URL')
    assert.equal(asked(got).length, 1, 'asked once')
    await t.waitFor((s) => active(s)?.url === A('/p/TypedLeave') && active(s)?.title === 'TypedLeave', 'landed on the typed URL', 8000)
    await sleep(1000)
    const s = await t.state()
    assert.equal(active(s).url, A('/p/TypedLeave'), 'still there a moment later')
    assert.deepEqual(evilHits(), [], 'no page the hostile page picked was ever requested')
  })

  await check('a storm of the page\'s own navigations racing a typed URL: Leave never lands where the page tried to go', async () => {
    const id = await hostileTab('race')
    // the page was asked about once and the person said Stay; then the page storms, and the person types a URL
    const n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/RaceStay') })
    assert.equal(asked(await objections(n0, 'typed URL')).length, 1, 'asked')
    await sleep(500)
    await answers(['leave', 'leave', 'leave', 'leave'])
    await pageJs('window.__storm(200); true')
    await sleep(300)
    await t.dispatch('tab.navigate', { url: A('/p/RaceLeave') })
    await sleep(4000)
    await pageJs('true')
    const s = await t.state()
    const url = s.items.find((i) => i.id === id)?.url
    assert.ok(url === A('/p/RaceLeave') || url === currentUrl, 'the typed URL or the page that stayed, not ' + url)
    assert.deepEqual(evilHits(), [], 'no page the hostile page picked was ever requested')
    await answers([])
    if (url === currentUrl) await kept(id, 'race')
  })

  await check('the page navigates by itself just before a typed URL is decided: Leave never lands where the page went', async () => {
    const id = await hostileTab('busy')
    // the page keeps its renderer busy, so the typed URL waits, and then starts its own navigation first
    await answers(['leave', 'leave'])
    await pageJs(`setTimeout(() => { const end = Date.now() + 800; while (Date.now() < end) {} location.href = '/p/EvilBusy' }, 0); true`)
    await t.dispatch('tab.navigate', { url: A('/p/BusyLeave') })
    await sleep(4000)
    const s = await t.state()
    const url = s.items.find((i) => i.id === id)?.url
    assert.ok(url === A('/p/BusyLeave') || url === currentUrl, 'the typed URL or the page that stayed, not ' + url)
    assert.deepEqual(evilHits(), [], 'no page the hostile page picked was ever requested')
    await answers([])
  })

  await check('Reload: Stay keeps the document; Leave reloads the same URL', async () => {
    const id = await hostileTab('reload')
    let n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.reload')
    assert.equal(asked(await objections(n0, 'reload')).length, 1, 'asked')
    await kept(id, 'Stay on Reload')
    n0 = (await log()).length
    await answers(['leave'])
    await t.dispatch('tab.reload')
    assert.equal(asked(await objections(n0, 'reload')).length, 1, 'asked')
    await t.waitFor((s) => active(s)?.url === currentUrl && !win(s).tabs[id]?.loading, 'reloaded', 8000)
    await sleep(800)
    activeWcId = await findActiveWc()
    assert.equal(await pageJs('window.__n()'), 0, 'a fresh document')
    assert.equal(await pageJs('location.href'), currentUrl, 'the same URL')
    assert.deepEqual(evilHits(), [])
  })

  await check('Back: Stay keeps the document; Leave goes back to the page before, exactly', async () => {
    const id = await hostileTab('back')
    let n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.back')
    assert.equal(asked(await objections(n0, 'back')).length, 1, 'asked')
    await kept(id, 'Stay on Back')
    n0 = (await log()).length
    await answers(['leave'])
    await t.dispatch('tab.back')
    assert.equal(asked(await objections(n0, 'back')).length, 1, 'asked')
    await t.waitFor((s) => active(s)?.url === A('/p/Beforeback') && !win(s).tabs[id]?.loading, 'went back', 8000)
    await sleep(800)
    assert.equal(active(await t.state()).url, A('/p/Beforeback'))
    assert.deepEqual(evilHits(), [])
  })

  await check('history.pushState while objecting: Leave still lands on the typed URL; Stay keeps the same document', async () => {
    const id = await hostileTab('push', '/hostile-push')
    let n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/PushStay') })
    assert.equal(asked(await objections(n0, 'typed URL')).length, 1, 'asked')
    await sleep(700)
    assert.equal(await pageJs('window.__n()'), 2, 'same document')
    assert.equal(await pageJs(`document.getElementById('f').value`), 'draftx', 'typed text intact')
    assert.deepEqual(evilHits(), [], 'nothing the page picked was requested')
    n0 = (await log()).length
    await answers(['leave'])
    await t.dispatch('tab.navigate', { url: A('/p/PushLeave') })
    assert.equal(asked(await objections(n0, 'typed URL')).length, 1, 'asked')
    await t.waitFor((s) => active(s)?.url === A('/p/PushLeave') && active(s)?.title === 'PushLeave' && !win(s).tabs[id]?.loading, 'landed on the typed URL', 8000)
    await sleep(800)
    assert.equal(active(await t.state()).url, A('/p/PushLeave'))
    assert.deepEqual(evilHits(), [])
  })

  await check('closing the tab: no answer and Stay keep it open; Leave closes it and opens nothing else', async () => {
    const id = await hostileTab('close')
    const before = tabs(await t.state()).length
    let n0 = (await log()).length
    await answers([])
    assert.equal(await t.dispatch('tab.close', { id }), false, 'no answer: not closed')
    assert.equal(asked(await objections(n0, 'close')).length, 1, 'asked')
    await kept(id, 'no answer on close')
    n0 = (await log()).length
    await answers(['stay'])
    assert.equal(await t.dispatch('tab.close', { id }), false, 'Stay: not closed')
    assert.equal(asked(await objections(n0, 'close')).length, 1, 'asked')
    await kept(id, 'Stay on close')
    n0 = (await log()).length
    await answers(['leave'])
    assert.equal(await t.dispatch('tab.close', { id }), true, 'Leave: closed')
    assert.equal(asked(await objections(n0, 'close')).length, 1, 'asked')
    await sleep(800)
    const s = await t.state()
    assert.ok(!s.items.some((i) => i.id === id), 'the tab is gone')
    assert.equal(tabs(s).length, before - 1, 'one tab fewer, none opened')
    assert.ok(!s.items.some((i) => /Evil/.test(i.url || '')), 'no tab at a page the hostile page picked')
    assert.deepEqual(evilHits(), [])
  })

  await check('a frame from another origin that objects: Stay keeps the page, Leave lands on the typed URL, never where the frame pulled the top page', async () => {
    const id = await t.dispatch('tab.new', { url: A('/p/BeforeFramed') })
    await t.waitFor((s) => active(s)?.id === id && !win(s).tabs[id]?.loading, 'first page', 10000)
    currentUrl = A('/framed')
    await t.dispatch('tab.navigate', { url: currentUrl })
    await t.waitFor((s) => active(s)?.url === currentUrl && active(s)?.title === 'Framed' && !win(s).tabs[id]?.loading, 'the framed page', 10000)
    activeWcId = await findActiveWc()
    await sleep(800)
    await click(await rect('#fr'))
    await sleep(300)
    let n0 = (await log()).length
    await answers(['stay'])
    await t.dispatch('tab.navigate', { url: A('/p/FrameStay') })
    const got = await objections(n0, 'the typed URL')
    assert.equal(asked(got).length, 1, 'asked once for the frame: ' + JSON.stringify(got))
    await sleep(800)
    assert.equal(await pageJs('location.href'), currentUrl, 'same URL')
    assert.equal((await t.state()).items.find((i) => i.id === id).url, currentUrl, 'the sidebar shows the page that stayed')
    n0 = (await log()).length
    await answers(['leave'])
    await t.dispatch('tab.navigate', { url: A('/p/FrameLeave') })
    assert.equal(asked(await objections(n0, 'the typed URL')).length, 1, 'asked once')
    await t.waitFor((s) => active(s)?.url === A('/p/FrameLeave') && active(s)?.title === 'FrameLeave', 'landed on the typed URL', 8000)
    await sleep(800)
    assert.equal(active(await t.state()).url, A('/p/FrameLeave'))
    assert.deepEqual(evilHits(), [])
  })

  await check('closing a pane of a split: Stay keeps the pane, Leave closes just that pane', async () => {
    const other = await t.dispatch('tab.new', { url: A('/p/SplitOther') })
    await t.waitFor((s) => s.items.find((i) => i.id === other)?.title === 'SplitOther', 'the other tab', 10000)
    const id = await hostileTab('split')
    const split = await t.dispatch('split.add', { itemId: other })
    assert.ok(split, 'made a split')
    await t.dispatch('split.focus', { itemId: id })
    await t.waitFor((s) => s.items.find((i) => i.id === split)?.panes?.itemIds.length === 2, 'two panes', 5000)
    await sleep(500)
    await click(await rect('#inc'))
    await sleep(200)
    let n0 = (await log()).length
    await answers(['stay'])
    assert.equal(await t.dispatch('tab.close'), false, 'Stay: the pane stays')
    assert.equal(asked(await objections(n0, 'pane close')).length, 1, 'asked')
    let s = await t.state()
    assert.equal(s.items.find((i) => i.id === split)?.panes?.itemIds.length, 2, 'both panes are still there')
    assert.equal(await pageJs('window.__n()'), 3, 'same document')
    n0 = (await log()).length
    await answers(['leave'])
    assert.equal(await t.dispatch('tab.close'), true, 'Leave: the pane closed')
    assert.equal(asked(await objections(n0, 'pane close')).length, 1, 'asked')
    s = await t.waitFor((s) => !s.items.some((i) => i.id === id), 'the hostile pane is gone', 5000)
    assert.ok(s.items.some((i) => i.id === other), 'the other pane stays open')
    assert.deepEqual(evilHits(), [])
  })

  await check('closing a file:// tab whose page asks to stay asks too', async () => {
    const dir = tmpDir('swyr-leave-')
    const file = path.join(dir, 'draft.html')
    fs.writeFileSync(file, hostile(false))
    try {
      const url = 'file://' + file
      const id = await t.dispatch('tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Hostile' && !win(s).tabs[id]?.loading, 'the file page', 10000)
      currentUrl = url
      activeWcId = await findActiveWc()
      await sleep(300)
      await click(await rect('#inc'))
      await sleep(200)
      let n0 = (await log()).length
      await answers(['stay'])
      assert.equal(await t.dispatch('tab.close', { id }), false, 'Stay: not closed')
      assert.equal(asked(await objections(n0, 'file tab close')).length, 1, 'asked')
      assert.equal(await pageJs('window.__n()'), 1, 'same document')
      n0 = (await log()).length
      await answers(['leave'])
      assert.equal(await t.dispatch('tab.close', { id }), true, 'Leave: closed')
      await t.waitFor((s) => !s.items.some((i) => i.id === id), 'the tab is gone', 5000)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('the warm cache keeps a background page that asks to stay, without a question', async () => {
    const id = await hostileTab('warm')
    const url = currentUrl
    const n0 = (await log()).length
    await answers(['leave', 'leave'])
    // more tabs than the warm cache holds: the hostile page is the oldest and is unloaded first
    for (const k of [1, 2, 3, 4]) {
      const tid = await t.dispatch('tab.new', { url: A('/p/Warm' + k) })
      await t.waitFor((s) => s.items.find((i) => i.id === tid)?.title === 'Warm' + k, 'tab ' + k, 10000)
    }
    await sleep(1500)
    const got = (await log()).slice(n0).filter((e) => e.url === url)
    assert.ok(got.length >= 1, 'the warm cache tried to unload it and it objected')
    assert.equal(asked(got).length, 0, 'nobody was asked')
    assert.equal(got.some((e) => e.leave), false, 'nothing was let through')
    activeWcId = await findActiveWc()
    assert.ok(activeWcId > 0, 'its page is still loaded')
    assert.equal(await pageJs('window.__n()'), 2, 'the same document, script state intact')
    assert.ok((await t.state()).items.some((i) => i.id === id), 'its tab is still there')
    await answers([])
  })

  await check('closing a window with a page that objects asks once: Stay keeps the window, Leave closes it, no hanging', async () => {
    const n0 = (await log()).length
    const wid = await t.dispatch('window.new')
    const s0 = await t.waitFor((s) => s.windows.length === 2, 'two windows', 8000)
    const second = s0.windows.find((w) => w.id !== s0.windows[0].id)?.id ?? wid
    const tid = await ev((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url }), [second, A('/hostile?window')])
    await t.waitFor((s) => s.items.find((i) => i.id === tid)?.title === 'Hostile', 'the hostile page in the second window', 10000)
    await sleep(500)
    await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 50, y: 120, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 50, y: 120, button: 'left', clickCount: 1 }]), second)
    await sleep(300)
    await answers(['stay', 'stay'])
    await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), second)
    await sleep(1500)
    assert.equal((await t.state()).windows.length, 2, 'Stay: the window stays')
    const stayed = (await log()).slice(n0)
    assert.equal(asked(stayed).length, 1, 'one question: ' + JSON.stringify(stayed))
    await answers(['leave', 'stay'])
    await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), second)
    await t.waitFor((s) => s.windows.length === 1, 'back to one window', 8000)
    const got = (await log()).slice(n0)
    assert.equal(asked(got).length, 2, 'one question per close: ' + JSON.stringify(got))
    await answers([])
  })
} finally {
  if (process.env.SWYR_LEAVE_LOG_OUT) {
    const fs = await import('node:fs')
    fs.writeFileSync(process.env.SWYR_LEAVE_LOG_OUT, JSON.stringify({ log: await log().catch(() => null), hits }, null, 1))
  }
  // quitting with a page that objects open: the app goes away, at most one question per page, no hang
  const t0 = Date.now()
  try {
    const id = await hostileTab('quit')
    assert.ok(id)
  } catch (err) {
    failures++
    console.log('FAIL the page for the quit check: ' + String(err?.message ?? err).slice(0, 300))
  }
  await t.close()
  const ms = Date.now() - t0
  console.log((ms < 20000 ? 'PASS' : 'FAIL') + ` quitting with a page that objects ends the app (${ms} ms)`)
  if (ms >= 20000) failures++
  server.closeAllConnections?.()
  server.close()
  server2.closeAllConnections?.()
  server2.close()
}

console.log(failures ? `leave-hostile: ${failures} failed` : 'leave-hostile: passed')
process.exit(failures ? 1 : 0)
