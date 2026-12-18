// Extension API support, headless, with a local test extension (tests/fixtures/ext-apis) that asks for the same
// permissions as a full-featured side panel extension. Each step runs in the extension's service worker:
//   1. the namespaces and tabs additions exist; tabs.query by URL pattern, windows
//   2. side panel API: setOptions per tab, open (a docked view beside the page, never a window), the page renders,
//      runtime.getContexts reports it, window.close() and sidePanel.close() and the header's close button close it,
//      the handle resizes it
//   3. debugger API: the first attach asks once (answered through permission.respond), the tab shows the indicator,
//      Page/Runtime/Input commands and a screenshot work, Browser.* is refused, the indicator's button detaches,
//      a closed tab detaches, swyr:// pages are refused, a revoked answer asks again
//   4. tab groups: tabs.group/ungroup, tabGroups.update/query/get, the sidebar shows the group colour
//   5. scripting in the main and isolated worlds, files, CSS, tabs.sendMessage to a content script
//   6. native messaging to a local echo host (the real host folders are never searched)
//   7. alarms, storage (sync kept locally, managed empty and read-only), offscreen documents
//   8. notifications (recorded, never shown in tests), context menus (in the page's right-click menu), captureVisibleTab, idle, management,
//      action, declarativeNetRequest, webNavigation
//   9. identity.launchWebAuthFlow without interaction: the redirect to the extension's chromiumapp.org URL comes back
//  10. externally_connectable: a matching web page messages the extension
//  11. activeTab (tests/fixtures/ext-activetab, no host permissions): captureVisibleTab is refused until the toolbar
//      button or the extension's menu item grants it for that tab; another origin or closing the tab ends it
//  12. keyboard commands (manifest "commands"): a declared key fires commands.onCommand with the tab, a key swyr uses
//      stays swyr's, an Edit-menu key (Copy) stays the app's, _execute_side_panel opens the panel, commands.getAll reports the keys swyr gives
//  13. _favicon URLs: an extension with the "favicon" permission gets a page's favicon (fetch and <img>), one
//      without it gets nothing
// A second extension (tests/fixtures/ext-other: tabGroups only, no tabs or host permissions) checks that tabs calls
// and events leave out url and title, that it cannot see or change the first extension's tab groups, and serves the
// web-accessible page a debugged tab is redirected to (the debugger must let go of it). sidePanel.open needs a user
// action (step 2), and extension menu items never show or run on swyr:// pages (step 8).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { launch, repo, sleep } from './harness.mjs'

process.env.SWYR_WARM_TABS ??= '2'
const step = (s) => console.log('step', s)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-ext-apis-'))
const hostDir = path.join(work, 'hosts')
fs.mkdirSync(hostDir)
// native hosts come only from this folder in the test run
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
const HOST = 'org.swyr.test_echo'
const hostScript = path.join(work, 'echo-host.mjs')
fs.writeFileSync(
  hostScript,
  `#!${process.execPath}
let buf = Buffer.alloc(0)
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const len = buf.readUInt32LE(0)
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString())
    buf = buf.subarray(4 + len)
    const out = Buffer.from(JSON.stringify({ echo: msg }))
    const head = Buffer.alloc(4)
    head.writeUInt32LE(out.length, 0)
    process.stdout.write(Buffer.concat([head, out]))
  }
})
process.stdin.on('end', () => process.exit(0))
`,
  { mode: 0o755 }
)

const page = fs.readFileSync(path.join(repo, 'tests/fixtures/ext-apis-page.html'))
// a 4 x 4 red PNG, the favicon of /favpage
function png(w, h, rgb) {
  const crc = (buf) => {
    let c = ~0
    for (const b of buf) {
      c ^= b
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    }
    return ~c >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = []
  for (let y = 0; y < h; y++) rows.push(Buffer.from([0, ...Array.from({ length: w }, () => rgb).flat()]))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}
const FAV = png(4, 4, [220, 30, 40])
let favHits = 0
let extId = ''
let otherId = ''
const server = http.createServer((req, res) => {
  // a sign-in page that hands straight back to the extension's redirect URL
  if (req.url.startsWith('/auth')) {
    res.writeHead(302, { location: `https://${extId}.chromiumapp.org/cb?code=abc` })
    return res.end()
  }
  // a web page that redirects to the second extension's web-accessible page
  if (req.url.startsWith('/to-war')) {
    res.writeHead(302, { location: `chrome-extension://${otherId}/war.html` })
    return res.end()
  }
  if (req.url.startsWith('/fav.png')) {
    favHits++
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600' })
    return res.end(FAV)
  }
  if (req.url.startsWith('/favpage')) {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>favicon page</title><link rel="icon" href="/fav.png"><p>a page with a red favicon</p>')
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(page)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
const win = (s) => s.windows[0]
const inPage = (url, js) =>
  t.app.evaluate(
    async ({ webContents }, [u, j]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      if (!wc) return { error: 'no contents for ' + u }
      return wc.executeJavaScript(j, true)
    },
    [url, js]
  )
async function openPage(url) {
  const id = await t.dispatch('tab.new', { url })
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    if ((await inPage(url, 'document.readyState === "complete" && document.documentElement.dataset.swyrContentScript === "1"').catch(() => false)) === true) return id
    await sleep(200)
  }
  throw new Error('page did not load: ' + url)
}
/** one step in the extension's service worker, through its driver page */
const run = (name, args) =>
  t.app.evaluate(
    (_e, [n, a]) => globalThis.__extDriver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true),
    [name, args ?? {}]
  )
const ok = (r, label) => {
  assert.ok(r && !r.error, `${label}: ${JSON.stringify(r)}`)
  return r
}
const panelEval = (js) => t.app.evaluate((_e, j) => globalThis.__swyr.sidePanelEval(j), js)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-apis') })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'extension loaded: ' + JSON.stringify(ext))
  extId = ext.id
  fs.writeFileSync(path.join(hostDir, `${HOST}.json`), JSON.stringify({ name: HOST, description: 'test echo host', path: hostScript, type: 'stdio', allowed_origins: [`chrome-extension://${ext.id}/`] }))
  // the driver: a hidden extension page that messages the service worker
  await t.app.evaluate(
    async ({ session, BrowserWindow }, [part, id]) => {
      const win = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await win.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__extDriver = win
    },
    [partition, ext.id]
  )
  // the second extension, and its driver page
  const other = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-other') })
  assert.match(other?.id ?? '', /^[a-p]{32}$/, 'second extension loaded: ' + JSON.stringify(other))
  otherId = other.id
  await t.app.evaluate(
    async ({ session, BrowserWindow }, [part, id]) => {
      const win = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await win.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__extDriver3 = win
    },
    [partition, other.id]
  )
  const runOther = (name, args) =>
    t.app.evaluate(
      (_e, [n, a]) => globalThis.__extDriver3.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true),
      [name, args ?? {}]
    )
  const url = at('/page')
  const itemId = await openPage(url)

  step('1 namespaces, tabs and windows')
  const basics = ok(await run('basics'), 'basics')
  assert.deepEqual(basics.namespaces, ['sidePanel', 'debugger', 'tabGroups', 'identity', 'offscreen', 'alarms', 'scripting'])
  assert.deepEqual(basics.tabsExtras, ['group', 'ungroup', 'captureVisibleTab', 'discard'])
  assert.equal(basics.tabIdNone, -1)
  assert.equal(basics.groupColor, 'blue')
  assert.equal(basics.redirect, `https://${ext.id}.chromiumapp.org/cb`)
  assert.equal(basics.tab.url, url)
  assert.equal(basics.tab.groupId, -1)
  assert.equal(basics.windowType, 'normal')
  assert.deepEqual(basics.byPattern, [basics.tab.id], 'a URL pattern without a port matches any port')
  const tabId = basics.tab.id

  step('1b a second extension without tabs or host permissions sees tabs without url and title')
  const seenByOther = ok(await runOther('tabs', { tabId }), 'second extension tabs')
  assert.ok(seenByOther.count >= 1, 'it sees the tabs: ' + JSON.stringify(seenByOther))
  assert.deepEqual(seenByOther.leaked, [], 'tabs.query leaves out url, title and favicon')
  assert.equal(seenByOther.byUrl, 0, 'a url query matches no tab it may not read')
  assert.equal(seenByOther.byTitle, 0, 'a title query matches no tab it may not read')
  assert.deepEqual(seenByOther.get, [], 'tabs.get leaves them out too')
  assert.equal(seenByOther.getId, tabId)

  step('2 side panel API')
  const panelUrl = `chrome-extension://${ext.id}/panel.html?tabId=${tabId}`
  // sidePanel.open only answers a user action: a click on the extension's toolbar button here
  const gesture = () => t.dispatch('extensions.openPopup', { id: ext.id })
  const bare = await run('sidePanelBare', { tabId })
  assert.match(bare.refused ?? '', /user gesture/, 'sidePanel.open without a user action is refused: ' + JSON.stringify(bare))
  assert.ok(!win(await t.state()).sidePanel, 'no panel opened')
  assert.equal(await gesture(), true)
  const sp = ok(await run('sidePanel', { tabId }), 'sidePanel.open')
  assert.equal(sp.ready.url, panelUrl)
  assert.equal(sp.ready.hasTabs, true)
  assert.equal(sp.options.path, `panel.html?tabId=${tabId}`)
  assert.equal(sp.opened.tabId, tabId)
  assert.deepEqual(sp.contexts, [{ type: 'SIDE_PANEL', url: panelUrl, windowId: sp.opened.windowId }])
  let s = await t.waitFor((x) => win(x).sidePanel, 'side panel in the window state')
  assert.equal(win(s).sidePanel.extensionId, ext.id)
  assert.equal(win(s).sidePanel.title, 'swyr api test')
  assert.equal(await panelEval('document.getElementById("title").textContent'), 'Panel ready')
  // the side panel reaches its service worker as an extension view, not a tab: Chrome gives sender.tab only for
  // tabs, and extensions refuse a side panel message or port that has one. The same for a web page framed in the
  // panel (an external message), before and after the worker has been stopped; a tab's own messages keep their tab.
  const whoPanel = `Promise.all([chrome.runtime.sendMessage({ type: 'whoami' }), new Promise((r) => { const p = chrome.runtime.connect({ name: 'whoami' }); p.onMessage.addListener((m) => { r(m); p.disconnect() }) })])`
  const whoExternal = `new Promise((r) => chrome.runtime.sendMessage(${JSON.stringify(ext.id)}, { whoami: 1 }, (x) => r(x ?? { err: chrome.runtime.lastError?.message })))`
  const framed = at('/page?framed')
  await panelEval(`(() => { const f = document.createElement('iframe'); f.src = ${JSON.stringify(framed)}; document.body.appendChild(f); return true })()`)
  const inPanelFrame = (js) =>
    t.app.evaluate(
      async ({ webContents }, [u, f, j]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
        for (let i = 0; i < 100; i++) {
          const fr = wc?.mainFrame.framesInSubtree.find((x) => x.url === f)
          if (fr) return fr.executeJavaScript(j, true)
          await new Promise((r) => setTimeout(r, 100))
        }
        return { error: 'no framed page' }
      },
      [panelUrl, framed, js]
    )
  const senders = async () => ({ panel: await panelEval(whoPanel), framed: await inPanelFrame(whoExternal), tab: await inPage(url, whoExternal) })
  const expected = { panel: [{ tabId: null, url: panelUrl }, { tabId: null, url: panelUrl }], framed: { tabId: null, url: framed }, tab: { tabId, url } }
  assert.deepEqual(await senders(), expected, 'senders as the service worker sees them')
  const workerRunning = () =>
    t.app.evaluate(({ session }, [part, id]) => Object.values(session.fromPartition(part).serviceWorkers.getAllRunning()).some((w) => String(w.scope).startsWith(`chrome-extension://${id}/`)), [partition, ext.id])
  // stop the service worker (as Chrome does after it idles); the next message from the panel starts it again
  await t.app.evaluate(async () => {
    // an extension page outside a tab already has swyr's own protocol client (its Chrome identity); use that one
    const d = globalThis.__extDriver.webContents.debugger
    const own = !d.isAttached()
    if (own) d.attach('1.3')
    try {
      await d.sendCommand('ServiceWorker.enable')
      await d.sendCommand('ServiceWorker.stopAllWorkers')
    } finally {
      if (own) d.detach()
    }
  })
  for (let i = 0; i < 50 && (await workerRunning()); i++) await sleep(100)
  assert.equal(await workerRunning(), false, 'service worker stopped')
  assert.deepEqual(await senders(), expected, 'senders after the worker restarted')
  assert.equal(await workerRunning(), true, 'the panel woke the worker')
  // docked: a view in the main window beside the page, not a window of its own
  const views = await t.app.evaluate(({ BrowserWindow, webContents }, u) => {
    const panel = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    return { windows: BrowserWindow.getAllWindows().filter((b) => !b.isDestroyed() && b.webContents && b.webContents.getURL() === u).length, found: Boolean(panel) }
  }, panelUrl)
  assert.equal(views.windows, 0, 'no window of its own')
  assert.ok(views.found)
  const frame = win(s).sidePanel.frame
  assert.ok(frame.width >= 260 && frame.x > 300, 'panel at the right: ' + JSON.stringify(frame))
  assert.ok(win(s).paneRects.every((r) => r.x + r.width <= frame.x), 'the page is beside the panel')
  assert.ok(await t.app.evaluate((_e, f) => globalThis.__swyr.sidePanelCapture(f), path.join(work, 'panel.png')))
  // resize through the handle's command
  assert.equal(await t.dispatch('sidePanel.resize', { width: 420 }), 420)
  s = await t.waitFor((x) => win(x).sidePanel?.frame.width === 420, 'resized panel')
  assert.equal(s.settings.sidePanelWidth, 420)
  // the panel page closes itself (window.close)
  const c1 = ok(await run('closePanel', { url: panelUrl }), 'window.close')
  assert.equal(c1.closed.tabId, tabId)
  assert.equal(c1.contexts, 0)
  await t.waitFor((x) => !win(x).sidePanel, 'panel gone')
  // the header's close button
  await gesture()
  ok(await run('sidePanel', { tabId }), 'reopen')
  await t.waitFor((x) => win(x).sidePanel, 'panel back')
  assert.equal(await t.dispatch('sidePanel.close'), true)
  await t.waitFor((x) => !win(x).sidePanel, 'closed by the header button')
  // sidePanel.close()
  await gesture()
  ok(await run('sidePanel', { tabId }), 'reopen 2')
  const c3 = ok(await run('closePanelApi', { tabId }), 'sidePanel.close')
  assert.equal(c3.closed.tabId, tabId)
  await t.waitFor((x) => !win(x).sidePanel, 'closed by the API')

  step('3 debugger API')
  assert.equal(ok(await run('targets'), 'getTargets before allowing').count, 0, 'no targets before the person allows debugging')
  const attachP = run('attach', { tabId })
  s = await t.waitFor((x) => win(x).overlay?.kind === 'permission', 'debugger prompt')
  assert.equal(win(s).overlay.permission, 'debugger')
  assert.equal(win(s).overlay.extension.id, ext.id)
  assert.equal(win(s).overlay.host, 'swyr api test')
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: win(s).overlay.promptId }), true)
  assert.deepEqual(ok(await attachP, 'attach'), { attached: true })
  assert.equal(ok(await run('targets'), 'getTargets after Allow').count >= 1, true)
  s = await t.waitFor((x) => win(x).tabs[itemId]?.debuggedBy?.length, 'indicator')
  assert.deepEqual(win(s).tabs[itemId].debuggedBy, ['swyr api test'])
  const cdp = ok(await run('cdp', { tabId }), 'cdp')
  assert.equal(cdp.sum, 42)
  assert.deepEqual(cdp.page, { clicked: 'yes', value: 'typed by cdpa' })
  assert.ok(cdp.screenshotPng && cdp.screenshotBytes > 1000, 'CDP screenshot: ' + cdp.screenshotBytes)
  assert.equal(cdp.frameUrl, url)
  assert.ok(cdp.events > 0, 'debugger.onEvent fired')
  for (const [m, err] of Object.entries(cdp.refused)) assert.match(err, /not allowed/, `${m} refused: ${err}`)
  assert.equal(Object.keys(cdp.refused).length, 9)
  const d1 = ok(await run('detach', { tabId }), 'detach')
  assert.match(d1.again, /not attached/)
  await t.waitFor((x) => !win(x).tabs[itemId]?.debuggedBy, 'indicator gone')
  // the answer is remembered and shown in Extensions
  assert.equal((await t.state()).extensions.find((e) => e.id === ext.id)?.debugger, 'allow')
  assert.deepEqual(ok(await run('attachTo', { tabId }), 'attach again'), { attached: true })
  assert.equal(win(await t.state()).overlay?.kind === 'permission', false, 'no second prompt')
  // the indicator's stop button
  await t.waitFor((x) => win(x).tabs[itemId]?.debuggedBy?.length, 'indicator again')
  assert.equal(await t.dispatch('extensions.debuggerDetach', { itemId }), true)
  await t.waitFor((x) => !win(x).tabs[itemId]?.debuggedBy, 'stopped from the toolbar')
  assert.deepEqual((await run('detachEvents')).detach.at(-1), { tabId, reason: 'canceled_by_user' })
  // swyr pages are refused
  await t.dispatch('tab.new', { url: 'swyr://settings' })
  await sleep(500)
  const swyrTab = (await run('basics')).tab
  assert.equal(swyrTab.url, 'swyr://settings/')
  assert.match((await run('attachTo', { tabId: swyrTab.id })).error ?? '', /Cannot access contents of url "swyr:/)
  await t.dispatch('tab.activate', { id: itemId })
  const url2 = at('/second')
  const item2 = await openPage(url2)
  const tab2 = (await run('basics')).tab.id
  // a debugged page that redirects to a page the extension may not debug (here the second extension's
  // web-accessible page) ends the session at the redirect, whether or not the load then commits; no command is sent
  // after it (swyr:// and file: redirects never get that far: the tab refuses them first)
  assert.deepEqual(ok(await run('attachTo', { tabId: tab2 }), 'attach to the second tab'), { attached: true })
  const red = await run('debugRedirect', { tabId: tab2, url: at('/to-war') })
  assert.deepEqual(red.detach, [{ tabId: tab2, reason: 'target_closed' }], 'detached at the redirect: ' + JSON.stringify(red))
  assert.match(red.reached, /^error: .*not attached/, 'no command reached the page: ' + JSON.stringify(red))
  await t.waitFor((x) => !win(x).tabs[item2]?.debuggedBy, 'no indicator after the redirect')
  await t.dispatch('tab.close', { id: item2 })
  await t.dispatch('tab.activate', { id: itemId })
  await sleep(300)
  // a closed tab detaches
  const url2b = at('/second?again')
  const item2b = await openPage(url2b)
  const tab2b = (await run('basics')).tab.id
  assert.deepEqual(ok(await run('attachTo', { tabId: tab2b }), 'attach to another tab'), { attached: true })
  await t.dispatch('tab.close', { id: item2b })
  const t0 = Date.now()
  let ev
  while (Date.now() - t0 < 8000) {
    ev = (await run('detachEvents')).detach.at(-1)
    if (ev?.tabId === tab2b) break
    await sleep(200)
  }
  assert.deepEqual(ev, { tabId: tab2b, reason: 'target_closed' })
  await t.dispatch('tab.activate', { id: itemId })
  // revoking asks again; Block refuses
  assert.equal(await t.dispatch('extensions.revokeDebugger', { id: ext.id }), true)
  const again = run('attachTo', { tabId })
  s = await t.waitFor((x) => win(x).overlay?.kind === 'permission', 'prompt after revoke')
  await t.dispatch('permission.respond', { allow: false, promptId: win(s).overlay.promptId })
  assert.match((await again).error ?? '', /not allowed/)
  assert.equal(ok(await run('targets'), 'getTargets after Block').count, 0, 'no targets after Block')

  step('4 tab groups')
  const g = ok(await run('groups', { tabId }), 'groups')
  assert.ok(g.groupId > 0)
  assert.equal(g.updated.title, 'Research')
  assert.equal(g.updated.color, 'blue')
  assert.equal(g.tabGroupId, g.groupId)
  assert.equal(g.query, 1)
  assert.equal(g.after, 0, 'an empty group is removed')
  assert.equal(g.tabAfter, -1)
  assert.match(g.missing, /No group with id/)
  assert.ok(g.created >= 1 && g.removed >= 1)
  const kept = ok(await run('groupKeep', { tabId }), 'group kept')
  s = await t.waitFor((x) => win(x).tabs[itemId]?.group, 'group in the sidebar')
  assert.deepEqual(win(s).tabs[itemId].group, { id: kept.groupId, title: 'Kept', color: 'green' })
  // another extension neither sees nor changes it, and its own group on the same tab leaves it alone
  const og = ok(await runOther('groups', { tabId, groupId: kept.groupId }), 'second extension groups')
  assert.equal(og.query, 0, 'no group of the other extension listed')
  assert.equal(og.tabGroupId, -1, 'the tab is in no group it made')
  for (const k of ['get', 'update', 'join']) assert.match(og[k], /No group with id/, `tabGroups ${k} of another extension's group: ${og[k]}`)
  assert.ok(og.ownGroup > 0 && og.ownGroup !== kept.groupId, 'it has groups of its own')
  s = await t.waitFor((x) => win(x).tabs[itemId]?.group?.title === 'Kept', 'the first extension group is back in the sidebar')
  assert.deepEqual(win(s).tabs[itemId].group, { id: kept.groupId, title: 'Kept', color: 'green' })
  const mine = ok(await run('basics'), 'basics after the other extension')
  assert.equal(mine.tab.groupId, kept.groupId, 'the first extension still sees its group')
  assert.equal(ok(await run('ungroup', { tabId }), 'ungroup').groupId, -1)
  await t.waitFor((x) => !win(x).tabs[itemId]?.group, 'group gone from the sidebar')

  step('5 scripting')
  const sc = ok(await run('scripting', { tabId }), 'scripting')
  assert.equal(sc.main, 'string:main-world')
  assert.equal(sc.isolated, 'undefined:1:arg')
  assert.equal(sc.file, 'file')
  assert.equal(sc.css, 'rgb(1, 2, 3)')
  assert.deepEqual(sc.content, { pong: true, title: 'api test page' })

  step('6 native messaging')
  const nm = ok(await run('native'), 'native')
  assert.deepEqual(nm.once, { echo: { once: 1 } })
  assert.deepEqual(nm.replies, [{ echo: { n: 1 } }, { echo: { n: 2 } }])
  assert.match(nm.missing, /not found/i)

  step('7 alarms, storage, offscreen')
  const al = ok(await run('alarms'), 'alarms')
  assert.deepEqual(al.all, ['later', 'soon'])
  assert.ok(al.fired.includes('soon'))
  assert.equal(al.cleared, true)
  assert.equal(al.left, 0)
  const st = ok(await run('storage'), 'storage')
  assert.deepEqual([st.local, st.sync, st.session, st.managed], [{ a: 1 }, { b: 2 }, { c: 3 }, {}])
  assert.match(st.managedSet, /read-only/)
  const off = ok(await run('offscreen'), 'offscreen')
  assert.deepEqual(off, { reply: { pong: 'offscreen' }, contexts: 1 })

  step('8 notifications, menus, capture and the rest')
  const m = ok(await run('misc', { tabId }), 'misc')
  assert.equal(m.id, 'note1')
  assert.deepEqual(m.all, ['note1'])
  assert.equal(m.cleared, true)
  assert.equal(m.shotPng, true)
  assert.equal(m.self, true)
  assert.equal(m.rules, 1)
  assert.equal(m.perms, true)
  assert.ok(m.navigations >= 1, 'webNavigation.onCompleted')
  assert.equal(m.tabStatus, 'complete')
  // the item shows (renamed) in the page's right-click menu, and choosing it tells the extension
  await t.app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
  }, url)
  // in its own section under the extension's name, never among swyr's items
  const menu = await t.dispatch('contextMenu.last')
  assert.ok(menu.includes('swyr api test') && !menu.includes('Renamed'), 'extension section in the page menu: ' + JSON.stringify(menu))
  assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr api test > Renamed' }), true)
  let clicks = []
  for (let i = 0; i < 40 && !clicks.includes('m1'); i++) {
    clicks = (await run('menuClicks')).clicks
    await sleep(100)
  }
  assert.deepEqual(clicks, ['m1'], 'contextMenus.onClicked')
  // never on swyr's own pages: no extension section in the menu of a swyr:// page
  await t.dispatch('tab.new', { url: 'swyr://settings' })
  await sleep(600)
  await t.app.evaluate(({ webContents }) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://settings'))
    wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: wc.getURL(), frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
  })
  const swyrMenu = await t.dispatch('contextMenu.last')
  assert.ok(!swyrMenu.some((l) => /swyr api test|Renamed/.test(l)), 'no extension items on a swyr:// page: ' + JSON.stringify(swyrMenu))
  assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr api test > Renamed' }), false)
  // a menu shown on a web page whose tab then went to a swyr:// page: the click does not reach the extension
  await t.dispatch('tab.activate', { id: itemId })
  await sleep(300)
  await t.app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
    return wc.loadURL('swyr://settings')
  }, url)
  await sleep(400)
  assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr api test > Renamed' }), true, 'the item was in the menu')
  await sleep(400)
  assert.deepEqual((await run('menuClicks')).clicks, ['m1'], 'the click after the tab went to swyr:// did not reach the extension')
  await t.app.evaluate(({ webContents }, [id, u]) => webContents.fromId(id).loadURL(u), [tabId, url])
  for (let i = 0; i < 75 && (await inPage(url, 'document.readyState === "complete" && document.documentElement.dataset.swyrContentScript === "1"').catch(() => false)) !== true; i++) await sleep(200)
  await t.dispatch('tab.activate', { id: itemId })
  await sleep(300)
  const notes = await t.app.evaluate(() => globalThis.__swyr.extensionNotifications())
  assert.deepEqual(
    notes.map((n) => [n.extensionId, n.id, n.title]),
    [[ext.id, 'note1', 'Hello']]
  )
  step('9 identity.launchWebAuthFlow')
  const idr = ok(await run('identity', { url: at('/auth') }), 'identity')
  assert.equal(idr.redirected, `https://${ext.id}.chromiumapp.org/cb?code=abc`)
  assert.match(idr.refused, /User interaction required/)

  step('10 externally_connectable')
  const extReply = await inPage(
    url,
    `new Promise((r) => { try { if (!globalThis.chrome?.runtime?.sendMessage) return r({ missing: typeof globalThis.chrome + ':' + typeof globalThis.chrome?.runtime }); chrome.runtime.sendMessage(${JSON.stringify(ext.id)}, { hi: 1 }, (x) => r(x ?? { err: chrome.runtime.lastError?.message })) } catch (e) { r({ threw: String(e) }) } })`
  )
  assert.deepEqual(extReply, { external: true, got: { hi: 1 }, origin: new URL(url).origin })
  step('11 activeTab: granted by a gesture on the extension, for one tab, until it leaves the origin or closes')
  const ext2 = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-activetab') })
  assert.match(ext2?.id ?? '', /^[a-p]{32}$/)
  await t.app.evaluate(
    async ({ session, BrowserWindow }, [part, id]) => {
      const win = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await win.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__extDriver2 = win
    },
    [partition, ext2.id]
  )
  const capture = () => t.app.evaluate(() => globalThis.__extDriver2.webContents.executeJavaScript(`chrome.runtime.sendMessage({ type: 'capture' })`, true))
  const go = async (to) => {
    await t.app.evaluate(({ webContents }, [u]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && /^http:\/\/(127\.0\.0\.1|localhost):/.test(w.getURL()) && w.getURL().includes('/page'))
      return wc.loadURL(u)
    }, [to])
    await sleep(300)
  }
  const refusedCapture = /Cannot access contents/
  await t.dispatch('tab.activate', { id: itemId })
  await sleep(300)
  assert.match((await capture()).error ?? '', refusedCapture, 'no capture before a gesture')
  // the toolbar button
  assert.equal(await t.dispatch('extensions.openPopup', { id: ext2.id }), true)
  assert.deepEqual(await capture(), { ok: true }, 'capture after the toolbar button')
  // same origin keeps it; another origin ends it, and coming back does not restore it
  await go(at('/page?same'))
  assert.deepEqual(await capture(), { ok: true }, 'same-origin navigation keeps the grant')
  const otherOrigin = at('/page?other').replace('127.0.0.1', 'localhost')
  await go(otherOrigin)
  assert.match((await capture()).error ?? '', refusedCapture, 'another origin ends the grant')
  await go(url)
  assert.match((await capture()).error ?? '', refusedCapture, 'coming back does not restore it')
  // its item in the page menu
  await t.app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
  }, url)
  const menu2 = await t.dispatch('contextMenu.last')
  assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr activeTab test > Grab' }), true, 'menu: ' + JSON.stringify(menu2))
  assert.deepEqual(await capture(), { ok: true }, 'capture after its menu item')
  // the grant belongs to that tab: a new tab on the same page has none, and closing the tab ends it
  const item3 = await openPage(at('/page?third'))
  assert.match((await capture()).error ?? '', refusedCapture, 'another tab has no grant')
  assert.equal(await t.dispatch('extensions.openPopup', { id: ext2.id }), true)
  assert.deepEqual(await capture(), { ok: true })
  await t.dispatch('tab.close', { id: item3 })
  await sleep(300)
  await openPage(at('/page?third'))
  assert.match((await capture()).error ?? '', refusedCapture, 'closing the tab ended the grant')
  // the full-permission fixture still captures through its host permission
  assert.equal(ok(await run('misc', { tabId: (await run('basics')).tab.id }), 'host permission capture').shotPng, true)

  step('12 keyboard commands')
  await t.dispatch('tab.activate', { id: itemId })
  for (let i = 0; i < 75 && (await inPage(url, 'document.readyState === "complete"').catch(() => false)) !== true; i++) await sleep(200)
  const mainTab = (await run('basics')).tab
  assert.equal(mainTab.url, url)
  const keys = (keyCode, modifiers) =>
    t.app.evaluate(async ({ webContents }, [id, k, m]) => {
      const wc = webContents.fromId(id)
      for (const type of ['keyDown', 'keyUp']) {
        wc.sendInputEvent({ type, keyCode: k, modifiers: m })
        await new Promise((r) => setTimeout(r, 40))
      }
    }, [mainTab.id, keyCode, modifiers])
  // Cmd+Shift+Y: no swyr binding uses it, so the extension's "run-test" command gets it, with the tab
  await keys('Y', ['meta', 'shift'])
  let cmds = { seen: [] }
  for (let i = 0; i < 40 && !cmds.seen.length; i++) {
    cmds = ok(await run('commands'), 'commands')
    if (!cmds.seen.length) await sleep(100)
  }
  assert.deepEqual(cmds.seen, [{ name: 'run-test', tabId: mainTab.id, url: mainTab.url }], 'commands.onCommand')
  // Cmd+J is swyr's (Jump to Selection): the extension asked for it too, and does not get it
  await keys('J', ['meta'])
  await sleep(500)
  assert.deepEqual(ok(await run('commands'), 'commands').seen.map((c) => c.name), ['run-test'], 'a key swyr uses stays with swyr')
  // Cmd+C is the Edit menu's Copy (a menu role, in no swyr binding): the extension asked for it, and does not get it
  await keys('C', ['meta'])
  await sleep(500)
  assert.deepEqual(ok(await run('commands'), 'commands').seen.map((c) => c.name), ['run-test'], 'an Edit-menu key stays with the app')
  assert.deepEqual(
    cmds.all.map((c) => [c.name, c.shortcut]).sort(),
    [
      ['_execute_side_panel', '⌃⇧P'],
      ['copy-key', ''],
      ['run-test', '⇧⌘Y'],
      ['swyr-taken', '']
    ],
    'commands.getAll reports the keys swyr gives'
  )
  // Ctrl+Shift+P: _execute_side_panel opens the extension's panel for the tab
  assert.ok(!win(await t.state()).sidePanel)
  ok(await run('panelOptions', { tabId: mainTab.id }), 'panel options')
  await keys('P', ['control', 'shift'])
  s = await t.waitFor((x) => win(x).sidePanel?.extensionId === ext.id, 'side panel from its keyboard command', 8000)
  assert.equal(await t.dispatch('sidePanel.close'), true)
  await t.waitFor((x) => !win(x).sidePanel, 'panel closed')

  step('13 _favicon URLs')
  const favUrl = at('/favpage')
  const favItem = await t.dispatch('tab.new', { url: favUrl })
  const favicon = (driver, pageUrl) =>
    t.app.evaluate(
      (_e, [d, js]) => globalThis[d].webContents.executeJavaScript(js, true),
      [
        driver,
        `(async () => {
          const u = chrome.runtime.getURL('_favicon/?pageUrl=' + encodeURIComponent(${JSON.stringify(pageUrl)}) + '&size=32')
          let r
          // a load Chromium never answers counts as refused
          try { r = await Promise.race([fetch(u), new Promise((res) => setTimeout(() => res({ ok: false, status: 'no answer' }), 4000))]) } catch (e) { return { error: String(e.message || e) } }
          if (!r.ok) return { status: r.status }
          const bm = await createImageBitmap(await r.blob())
          const c = new OffscreenCanvas(bm.width, bm.height)
          const x = c.getContext('2d')
          x.drawImage(bm, 0, 0)
          const d = x.getImageData(16, 16, 1, 1).data
          const img = new Image()
          const loaded = await new Promise((res) => { img.onload = () => res(img.naturalWidth); img.onerror = () => res(-1); img.src = u })
          return { status: r.status, width: bm.width, height: bm.height, rgb: [d[0], d[1], d[2]], img: loaded }
        })()`
      ]
    )
  // the tab's own favicon is read when the tab shows it; after that, nothing an extension asks for reaches the network
  for (let i = 0; i < 30 && favHits < 1; i++) await sleep(100)
  await sleep(500)
  const hitsBefore = favHits
  let fav = null
  for (let i = 0; i < 40; i++) {
    fav = await favicon('__extDriver', favUrl)
    if (fav?.rgb && fav.rgb[0] > 150 && fav.rgb[1] < 100) break
    await sleep(200)
  }
  assert.equal(fav?.status, 200, 'favicon served: ' + JSON.stringify(fav))
  assert.deepEqual([fav.width, fav.height, fav.img], [32, 32, 32], 'at the size asked for, also as an <img>')
  assert.ok(fav.rgb[0] > 150 && fav.rgb[1] < 100 && fav.rgb[2] < 100, 'the page favicon (red): ' + JSON.stringify(fav.rgb))

  // another page of the same site: the site's icon, from memory
  const sameSite = await favicon('__extDriver', at('/never-opened?x'))
  assert.ok(sameSite?.rgb?.[0] > 150 && sameSite.rgb[1] < 100, 'same site, same icon: ' + JSON.stringify(sameSite))
  assert.equal(favHits, hitsBefore, 'no network request for any _favicon answer')
  // a page swyr has no icon for: the default icon
  const none = await favicon('__extDriver', 'https://unknown.invalid/')
  assert.equal(none?.status, 200, 'default icon: ' + JSON.stringify(none))
  assert.equal(none.width, 32)
  // an extension without the permission gets nothing
  const refused = await favicon('__extDriver3', favUrl)
  assert.notEqual(refused?.status, 200, 'no favicon without the permission: ' + JSON.stringify(refused))
  await t.dispatch('tab.close', { id: favItem })

  step('14 the second extension heard tab updates without url or title')
  const upd = ok(await runOther('updates'), 'updates').updated
  assert.ok(upd.length > 0, 'it heard tabs.onUpdated')
  assert.ok(upd.every((u) => !u.change.some((k) => ['url', 'title', 'favIconUrl'].includes(k)) && !u.tab.length), 'no url or title in its events: ' + JSON.stringify(upd.slice(0, 5)))

  console.log('EXT APIS E2E OK')
} finally {
  await t.app.evaluate(() => {
    globalThis.__extDriver?.destroy()
    globalThis.__extDriver2?.destroy()
    globalThis.__extDriver3?.destroy()
  }).catch(() => undefined)
  await t.close()
  server.close()
}
