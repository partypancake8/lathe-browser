// The popup blocker with frames from another site: a click or key press inside a frame of another site (its own
// process, so the input never reaches the top document's widget) counts for that frame and the pages above it, the
// way Chromium's user activation works, while a page nobody acted in still opens nothing. Also blocked pop-ups: they
// show in the toolbar of their own tab (never over the page, never for a tab in the background), queue instead of
// replacing each other, and the menu under the toolbar names each one, waits a moment before it takes a click,
// opens one once, or always allows pop-ups on the tab's site. And the URL field keeps the site of a long host in view.
// One hidden launch; the top page comes from 127.0.0.1 and its frame from localhost (another site). Clicks and keys go
// in through the page's DevTools input channel, which the browser routes into the frame like real input; the pages
// are local, nothing here touches the network.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('popup-frames', 8)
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
<input id="key" style="display:block;width:600px;height:50px">
<script>window.__downs = 0; addEventListener('mousedown', () => window.__downs++, true)</script>`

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
  // the frame from the other site has loaded, runs in its own process and has its buttons (a click before that lands
  // on an empty frame and opens nothing)
  for (let i = 0; i < 80; i++) {
    const info = await wcEval(A(path), async (wc) => {
      const f = wc.mainFrame.frames[0]
      const ready = f ? await f.executeJavaScript("document.readyState === 'complete' && !!document.getElementById('open')").catch(() => false) : false
      return { frames: wc.mainFrame.frames.map((x) => x.url), own: f ? f.processId !== wc.mainFrame.processId : false, ready }
    })
    if (info.frames[0]?.includes('/frame') && info.own && info.ready) return id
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
    // the first click into a frame that has only just appeared can reach the top page instead (the browser routes it
    // by where the frame was last drawn): click until the frame itself got the mouse-down, then judge the pop-up
    const downs = () => wcEval(A('/top'), (wc) => wc.mainFrame.frames[0]?.executeJavaScript('window.__downs').catch(() => 0))
    for (let i = 0; i < 5; i++) {
      await click('/top', x, y)
      if ((await downs()) > 0) break
      await sleep(300)
    }
    const s = await t.waitFor((s) => popups(s, 'FromFrame').length === 1, 'the pop-up from the frame', 8000).catch(async (err) => {
      // what happened instead: the frame's button never ran (the click missed it), or its pop-up was blocked
      const st = await t.state()
      const top = st.items.find((i) => (i.url || '') === A('/top'))
      const ran = await wcEval(A('/top'), (wc) => wc.mainFrame.frames[0]?.executeJavaScript('Boolean(window.__w)').catch(() => 'no answer'))
      throw new Error(`${err.message}; mouse-downs in the frame: ${await downs()}; the button ran: ${ran}; blocked: ${JSON.stringify(st.windows[0].tabs[top?.id]?.blockedPopups ?? [])}`)
    })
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

  // ----- blocked pop-ups: a toolbar indicator for the tab in front and a menu under it, never anything over the page
  const autoId = () => t.state().then((s) => s.items.find((i) => (i.url || '') === A('/auto'))?.id)
  const rtOf = (s, id) => s.windows[0].tabs[id] ?? {}
  const shell = async (js) => ev((_e, [id, js]) => globalThis.__swyr.shellEvalIn(id, js), [(await t.state()).windows[0].id, js])
  const indicator = () => shell("(() => { const b = document.querySelector('[data-testid=popup-indicator]'); return b ? b.textContent : null })()")
  /** run JavaScript in the overlay view (the menu) */
  const overlayJs = (js) =>
    ev(async ({ webContents }, js) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && /^swyr:\/\/overlay\/|\/overlay\//.test(w.getURL()))
      return wc ? wc.executeJavaScript(js, true) : null
    }, js)
  const menuRows = () => overlayJs("[...document.querySelectorAll('[data-testid=popup-open]')].map((b) => ({ url: b.dataset.url, text: b.textContent, disabled: b.disabled }))")
  const autoOpen = (url, name) => wcEval(url, (wc, n) => wc.executeJavaScript(`window.__auto(${JSON.stringify(n)})`, false), name)
  const N = (i) => 'NoInput' + i
  let firstId = null

  await check('a page nobody acted in opens nothing and puts nothing over the page: the toolbar shows it, and a click where the old toast was does nothing', async () => {
    const id = await openTop('/auto')
    await quiet()
    await autoOpen(A('/auto'), N(0))
    let s = await t.waitFor((s) => rtOf(s, id).blockedPopups?.length === 1, 'the blocked pop-up listed for its tab', 5000)
    firstId = rtOf(s, id).blockedPopups[0].id
    assert.equal(rtOf(s, id).blockedPopups[0].url, A('/p/' + N(0)))
    assert.equal(rtOf(s, id).popupSite, `127.0.0.1:${pA}`)
    // the page keeps calling window.open with nobody clicking
    for (let i = 1; i < 8; i++) {
      await autoOpen(A('/auto'), N(i))
      await sleep(40)
    }
    await sleep(500)
    s = await t.state()
    const list = rtOf(s, id).blockedPopups
    assert.equal(list.length, 5, 'a few at most are listed')
    assert.deepEqual(list.map((b) => b.url), [0, 1, 2, 3, 4].map((i) => A('/p/' + N(i))), 'queued, newest last, the first one kept')
    assert.equal(list[0].id, firstId, 'the first one keeps its id and its target')
    assert.equal(s.windows[0].overlay, null, 'nothing over the page: ' + JSON.stringify(s.windows[0].overlay))
    assert.equal(await indicator(), '5 pop-ups blocked')
    // a click where the old toast's Open and Always allow buttons used to be (bottom centre of the page)
    const size = await ev(({ BaseWindow }) => BaseWindow.getAllWindows()[0].getContentSize())
    const rects = await ev(({ BaseWindow }, u) => {
      const win = BaseWindow.getAllWindows()[0]
      const v = win.contentView.children.find((c) => c.webContents && !c.webContents.isDestroyed() && c.webContents.getURL() === u)
      return v ? v.getBounds() : null
    }, A('/auto'))
    assert.ok(rects, 'the page view')
    const H = size[1]
    const content = { x: rects.x, w: rects.width }
    const toastW = Math.min(560, content.w)
    const left = content.x + Math.round((content.w - toastW) / 2)
    const y = H - 80 + 30
    for (const x of [left + 120, left + toastW / 2, left + toastW - 120]) {
      // into the page, as the browser routes a real click there
      await click('/auto', x - rects.x, y - rects.y)
      // and into swyr's own views at the same window point
      for (const which of ['shell', 'overlay']) {
        await ev((_e, [which, x, y]) => globalThis.__swyr.sendInput(which, [
          { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
          { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
        ]), [which, Math.round(x), Math.round(y)])
      }
    }
    // nor can anything be opened or allowed without the menu open in front
    assert.equal(await t.dispatch('popup.openBlocked', { id: firstId }), false, 'no Open without the menu')
    assert.equal(await t.dispatch('popup.allowSite', {}), false, 'no Always allow without the menu')
    await sleep(1500)
    s = await t.state()
    for (let i = 0; i < 8; i++) assert.equal(popups(s, N(i)).length, 0, 'no pop-up ' + N(i))
    assert.equal(s.settings.sitePermissions?.[`http://127.0.0.1:${pA}`]?.popups, undefined, 'no setting stored')
    assert.notEqual(s.windows[0].overlay?.kind, 'popupMenu', 'the menu did not open')
    assert.equal(rtOf(s, id).blockedPopups.length, 5, 'still listed')
    assert.equal(s.windows[0].activeItemId, id)
    // those clicks were real clicks in the page: let their activation run out
    await quiet()
  })

  await check('the menu names each blocked pop-up, takes no click for a moment after it opens or changes, and opens one once', async () => {
    const id = await autoId()
    assert.ok(firstId)
    // too soon after it opened: nothing. Both are asked in one call to the main process, so a slow test tool cannot
    // use up that moment (MENU_ARM_MS in src/main/commands/popups.ts) between them
    const early = await ev(async (_e, id) => {
      const opened = await globalThis.__swyr.dispatch('popup.menu')
      return { opened, took: await globalThis.__swyr.dispatch('popup.openBlocked', { id }) }
    }, firstId)
    assert.equal(early.opened, true)
    assert.equal((await overlay())?.kind, 'popupMenu')
    assert.equal(early.took, false, 'the first moment takes no click')
    let rows = await menuRows()
    for (let i = 0; i < 10 && !rows?.length; i++) {
      await sleep(100)
      rows = await menuRows()
    }
    assert.equal(rows.length, 5)
    assert.equal(rows[0].url, A('/p/' + N(0)), 'the first row is still the first one blocked')
    assert.ok(rows[0].text.startsWith('Open pop-up to'), rows[0].text)
    assert.ok(rows[0].text.includes(`127.0.0.1:${pA}`), 'names the host: ' + rows[0].text)
    assert.ok(rows[0].text.includes('/p/' + N(0)), 'shows the address: ' + rows[0].text)
    const allowText = await overlayJs("document.querySelector('[data-testid=popup-allow]')?.textContent")
    assert.equal(allowText, `Always allow pop-ups on 127.0.0.1:${pA}`)
    // the menu marks itself 650 ms after its list last changed (ARM_MS in PopupMenu.tsx); the rest of the 3 s is margin
    // for a loaded machine
    const armed = () => overlayJs("document.querySelector('[data-testid=popup-menu]')?.dataset.armed")
    for (const end = Date.now() + 3000; (await armed()) !== 'yes' && Date.now() < end; ) await sleep(50)
    assert.equal(await armed(), 'yes')
    assert.ok(await t.dispatch('popup.openBlocked', { id: firstId }), 'opened')
    await t.waitFor((s) => popups(s, N(0)).length === 1, 'the blocked pop-up opened', 8000)
    // the tab that opened comes to the front: the menu belongs to the other tab and acts no more
    assert.equal(await t.dispatch('popup.openBlocked', { id: firstId }), false, 'a second Open does nothing')
    await t.dispatch('tab.activate', { id })
    assert.equal(await t.dispatch('popup.menu'), true)
    await sleep(750)
    const s = await t.state()
    const second = rtOf(s, id).blockedPopups[0]
    assert.equal(second.url, A('/p/' + N(1)))
    assert.equal(rtOf(s, id).blockedPopups.length, 4)
    // a new blocked pop-up while the menu is open: added at the end, the first row keeps its target, and the menu
    // waits again before it takes a click
    // (blocked, listed and clicked in one call to the main process, for the same reason as above)
    const late = await ev(async ({ webContents }, [url, id, blocked]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
      await wc.executeJavaScript("window.__auto('Late')", false)
      const listed = () => globalThis.__swyr.getState().windows[0].tabs[id]?.blockedPopups?.length === 5
      for (const end = Date.now() + 5000; !listed() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 5))
      return { listed: listed(), took: await globalThis.__swyr.dispatch('popup.openBlocked', { id: blocked }) }
    }, [A('/auto'), id, second.id])
    assert.equal(late.listed, true, 'the new one queued')
    const after = rtOf(await t.state(), id).blockedPopups
    assert.equal(after[0].id, second.id)
    assert.equal(after[0].url, second.url)
    assert.equal(after[4].url, A('/p/Late'))
    assert.equal(late.took, false, 'the menu changed a moment ago')
    await sleep(750)
    assert.ok(await t.dispatch('popup.openBlocked', { id: second.id }))
    await t.waitFor((s) => popups(s, N(1)).length === 1, 'the second one opened', 8000)
    assert.equal(popups(await t.state(), N(0)).length, 1, 'the first one opened once')
  })

  await check('a blocked pop-up of a tab in the background shows nothing until that tab is in front, and goes when the tab moves to another site', async () => {
    const front = (await t.state()).items.find((i) => (i.url || '') === A('/top')).id
    const bg = await t.dispatch('tab.new', { url: B('/auto') })
    await t.waitFor((s) => s.items.find((i) => i.id === bg)?.title === 'Top', 'the other site', 10000)
    await t.dispatch('tab.activate', { id: front })
    await t.waitFor((s) => s.windows[0].activeItemId === front, 'front tab')
    await quiet()
    await wcEval(B('/auto'), (wc) => wc.executeJavaScript("window.__auto('Background')", false))
    let s = await t.waitFor((s) => rtOf(s, bg).blockedPopups?.length === 1, 'kept for the background tab', 5000)
    assert.equal(s.windows[0].overlay, null, 'nothing on screen')
    await sleep(300)
    assert.equal(await indicator(), null, 'no indicator for the tab in front')
    assert.equal(await t.dispatch('popup.menu'), false, 'no menu for the tab in front')
    assert.equal(popups(s, 'Background').length, 0)
    await t.dispatch('tab.activate', { id: bg })
    await t.waitFor((s) => s.windows[0].activeItemId === bg, 'background tab in front')
    let shown = null
    for (let i = 0; i < 20 && !shown; i++) {
      await sleep(100)
      shown = await indicator()
    }
    assert.equal(shown, 'Pop-up blocked')
    assert.equal(rtOf(await t.state(), bg).popupSite, `localhost:${pB}`)
    // to another site: forgotten
    await t.dispatch('tab.navigate', { itemId: bg, url: A('/p/Elsewhere') })
    await t.waitFor((s) => !rtOf(s, bg).blockedPopups, 'cleared on navigation to another site', 8000)
    await sleep(300)
    assert.equal(await indicator(), null)
  })

  await check('a refused address is never listed: the URL policy stops it before the pop-up blocker, and a blank window is not offered', async () => {
    const id = (await autoId()) ?? (await openTop('/auto'))
    await t.dispatch('tab.activate', { id })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Top' && rtOf(s, id).loading === false, 'the page in front', 10000)
    await sleep(300)
    const before = rtOf(await t.state(), id).blockedPopups?.length ?? 0
    await wcEval(A('/auto'), (wc) => wc.executeJavaScript("window.open('file:///etc/hosts'); window.open('swyr://settings'); window.open('javascript:alert(1)')", false))
    await sleep(800)
    const list = rtOf(await t.state(), id).blockedPopups ?? []
    assert.equal(list.length, before, JSON.stringify(list))
    assert.ok(list.every((b) => /^http:/.test(b.url)), JSON.stringify(list))
  })

  await check("Always allow from the menu stores Pop-ups: Allow for the tab's site and lets it open pop-ups with no click, and no other site", async () => {
    const id = await autoId()
    await t.dispatch('tab.activate', { id })
    await quiet()
    if (!rtOf(await t.state(), id).blockedPopups?.length) await autoOpen(A('/auto'), 'Again')
    await t.waitFor((s) => rtOf(s, id).blockedPopups?.length > 0, 'something blocked', 5000)
    assert.equal(await t.dispatch('popup.menu', { show: true }), true)
    assert.equal(await t.dispatch('popup.allowSite', {}), false, 'not in the first moment')
    await sleep(750)
    assert.ok(await t.dispatch('popup.allowSite', {}), 'allowed')
    let s = await t.state()
    assert.equal(s.settings.sitePermissions?.[`http://127.0.0.1:${pA}`]?.popups, 'allow', 'stored in Site Settings')
    assert.equal(rtOf(s, id).popupSiteAllowed, true)
    await t.dispatch('overlay.close')
    // the same site now opens pop-ups with nobody clicking
    await quiet()
    await autoOpen(A('/auto'), 'Allowed')
    await t.waitFor((s) => popups(s, 'Allowed').length === 1, 'a pop-up with no click on the allowed site', 8000)
    // another site still cannot
    const other = await t.dispatch('tab.new', { url: B('/auto') })
    await t.waitFor((s) => s.items.find((i) => i.id === other)?.title === 'Top', 'the other site', 10000)
    await quiet()
    await wcEval(B('/auto'), (wc) => wc.executeJavaScript("window.__auto('OtherSite')", false))
    await sleep(1500)
    s = await t.state()
    assert.equal(popups(s, 'OtherSite').length, 0, 'another site is still blocked')
    // Site Settings reset takes it back
    await t.dispatch('siteSettings.setPermission', { origin: `http://127.0.0.1:${pA}`, permission: 'popups', value: null })
    assert.equal((await t.state()).settings.sitePermissions?.[`http://127.0.0.1:${pA}`]?.popups, undefined)
  })

  await check('the URL field keeps the site in view when the host is longer than the field', async () => {
    const sub = ['login', 'account-security-check', 'verify-your-identity-now', 'service-update-required', 'session-renewal-portal', 'x'.repeat(40)].join('.')
    const url = `http://${sub}.real-site.localhost:${pA}/p/LongHost`
    const id = await t.dispatch('tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title?.startsWith('LongHost'), 'the long host page', 10000)
    await sleep(300)
    const m = await shell(`(() => {
      const field = document.querySelector('[data-testid=url-field]').getBoundingClientRect()
      const site = document.querySelector('[data-testid=url-display] [data-address-site]')
      const subEl = document.querySelector('[data-testid=url-display] [data-address-sub]')
      const r = site.getBoundingClientRect()
      return { site: site.textContent, inside: r.left >= field.left && r.right <= field.right, whole: site.scrollWidth <= site.clientWidth + 1, subCut: subEl.scrollWidth > subEl.clientWidth, path: document.querySelector('[data-testid=url-display] [data-address-path]')?.getBoundingClientRect().width ?? 0 }
    })()`)
    assert.equal(m.site, `.real-site.localhost:${pA}`)
    assert.ok(m.inside && m.whole, 'the site shows whole: ' + JSON.stringify(m))
    assert.ok(m.subCut, 'the subdomains are cut instead: ' + JSON.stringify(m))
    assert.ok(m.path < 1, 'the path went first: ' + JSON.stringify(m))
    await t.dispatch('tab.close', { id })
  })

  await check('the sidebar host line keeps the real site in view at narrow, normal and wide sidebar widths', async () => {
    // a page titled like a web app on a host that starts with another site's name: the row shows the short name
    // and the host under it, and the host is cut from its left, never at the site
    const url = `http://mail.google.com.signin.verify-account.session-renewal.attacker.localhost:${pA}/p/${encodeURIComponent('Inbox (3) - Gmail')}`
    const id = await t.dispatch('tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title?.startsWith('Inbox (3)'), 'the look-alike page', 10000)
    try {
      for (const width of [200, 260, 400]) {
        await t.dispatch('sidebar.setWidth', { width })
        await sleep(350)
        const m = await shell(`(() => {
          const row = document.querySelector('[data-item-id=${JSON.stringify(id)}]')
          const label = row.querySelector('[data-row-label]').getBoundingClientRect()
          const line = row.querySelector('[data-row-label] [data-address]')
          const site = line.querySelector('[data-address-site]')
          const sub = line.querySelector('[data-address-sub]')
          const r = site.getBoundingClientRect()
          const lr = line.getBoundingClientRect()
          return { site: site.textContent, inside: r.left >= label.left - 0.5 && r.right <= label.right + 0.5, whole: site.scrollWidth <= site.clientWidth + 1, subCut: sub.scrollWidth > sub.clientWidth, h: lr.height, lineH: parseFloat(getComputedStyle(line).lineHeight) }
        })()`)
        assert.equal(m.site, `.attacker.localhost:${pA}`, 'at ' + width)
        assert.ok(m.inside && m.whole, `the site shows whole at ${width}: ` + JSON.stringify(m))
        if (width < 400) assert.ok(m.subCut, `the subdomains are cut at ${width}: ` + JSON.stringify(m))
        assert.ok(m.h >= m.lineH - 0.5, `nothing clipped vertically at ${width}: ` + JSON.stringify(m))
      }
    } finally {
      await t.dispatch('sidebar.setWidth', { width: 260 })
      await t.dispatch('tab.close', { id })
    }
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
