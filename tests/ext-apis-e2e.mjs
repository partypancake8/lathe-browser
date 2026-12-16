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
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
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
let extId = ''
const server = http.createServer((req, res) => {
  // a sign-in page that hands straight back to the extension's redirect URL
  if (req.url.startsWith('/auth')) {
    res.writeHead(302, { location: `https://${extId}.chromiumapp.org/cb?code=abc` })
    return res.end()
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

  step('2 side panel API')
  const panelUrl = `chrome-extension://${ext.id}/panel.html?tabId=${tabId}`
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
    const d = globalThis.__extDriver.webContents.debugger
    d.attach('1.3')
    try {
      await d.sendCommand('ServiceWorker.enable')
      await d.sendCommand('ServiceWorker.stopAllWorkers')
    } finally {
      d.detach()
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
  ok(await run('sidePanel', { tabId }), 'reopen')
  await t.waitFor((x) => win(x).sidePanel, 'panel back')
  assert.equal(await t.dispatch('sidePanel.close'), true)
  await t.waitFor((x) => !win(x).sidePanel, 'closed by the header button')
  // sidePanel.close()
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
  // a closed tab detaches
  const url2 = at('/second')
  const item2 = await openPage(url2)
  const tab2 = (await run('basics')).tab.id
  assert.deepEqual(ok(await run('attachTo', { tabId: tab2 }), 'attach to the second tab'), { attached: true })
  await t.dispatch('tab.close', { id: item2 })
  const t0 = Date.now()
  let ev
  while (Date.now() - t0 < 8000) {
    ev = (await run('detachEvents')).detach.at(-1)
    if (ev?.tabId === tab2) break
    await sleep(200)
  }
  assert.deepEqual(ev, { tabId: tab2, reason: 'target_closed' })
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
  const other = at('/page?other').replace('127.0.0.1', 'localhost')
  await go(other)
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

  console.log('EXT APIS E2E OK')
} finally {
  await t.app.evaluate(() => {
    globalThis.__extDriver?.destroy()
    globalThis.__extDriver2?.destroy()
  }).catch(() => undefined)
  await t.close()
  server.close()
}
