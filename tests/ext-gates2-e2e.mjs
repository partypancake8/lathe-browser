// The second round of extension API gates, headless, with the local test extensions in tests/fixtures/ext-gates2 (one
// worker script shared by all, manifests differ):
//   H1  tabs.create, tabs.update and windows.create never open swyr's own pages (only the new tab page), data: or
//       javascript: URLs, local files without file access, or another extension's pages
//   H2  contextMenus.create, remove and removeAll need the "contextMenus" permission
//   H3  browserAction.getState and activate answer an extension only about its own toolbar button
//   H4  the debugger cannot set Cookie or Authorization on requests to hosts the extension has no permission for, and
//       a paused request of a host it may reach continued with the headers it was shown keeps the credentials it was not shown
//   H5  Target.setAutoAttach needs flatten: true
//   H6  an extension turned off while its debugger question is up never gets attached; turning it off detaches it
//   H7  a library handler a gate expects that is missing (renamed) is blocked, never left ungated, and logged
//   H8  activeTab ends when the tab commits a page of another origin (a redirect included), not when a navigation that
//       never commits starts
//   H9  permissions.request: optional permissions only, after a user action, asked in the permission prompt, kept
//       per extension, honoured by the gates, listed, removable, with onAdded and onRemoved
//   H10 cookies: the path of a host permission is ignored, and a cookie may be set for a parent domain of the URL
//   H11 downloads.download honours filename, conflictAction, method and body, saveAs and the dangerous-file rules
//   H12 downloads.search filters (and erase acts only on matches); private window downloads are never listed
//   H13 downloads.search sorts numbers as numbers, endTime stays put, old finished records are evicted
//   V1  a paused request is never sent on to another site (new url, or a redirect answer) unless the extension holds
//       a permission for both sites
//   V2  a link inside the downloads folder never lets a download make folders or files outside it
//   V3  POST downloads: time and size limits, a malformed file name is no name, the private copy never stays behind
//   V4  no app or other bundle folder in a download's filename; runnable file types are flagged
//   V5  a site granted under a wider optional pattern counts
//   V6  a handler registered after the gates ran is gated too
//   W1  fulfillRequest and continueWithAuth are checked against the paused request's own URL, never one the extension adds
//   W2  a server redirect answered with other headers (no responseCode) for a host without permission is refused
//   W3  the cookie jar stays out of reach through Page, Network and Storage commands
//   W4  a new handler registered after the gates is logged and held to its namespace permission
//   W5  the optional permission prompt lists every site first and caps the extension name
//   X1  a paused request of a host without permission may only go on unchanged or fail; on a host with permission
//       headers and bodies may change, a new url is sent resolved, another site needs its own header list, and
//       malformed header shapes are refused
//   X3  a late handler held to its permission keeps its registration options
//   X4  a site pattern with a user name is refused at permissions.request and never shown as its text
//   Y1  a permission name such as constructor gives no prompt line and is refused at permissions.request before any prompt
//   Y2  Fetch.continueWithAuth sends exactly the fields its answer uses
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import * as P from '../src/main/extensions/api/patterns.ts'

watchdog('ext-gates2-e2e', 12)
// every tab this test opens stays loaded
process.env.SWYR_WARM_TABS = '12'

const failures = []
const check = (label, fn) => {
  try {
    fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}
const FIX = path.join(repo, 'tests/fixtures/ext-gates2')

// ----- the pure parts
check('W3 the cookie jar stays out of reach through every debugger domain', () => {
  for (const m of ['Page.getCookies', 'Page.deleteCookie', 'Network.getAllCookies', 'Network.deleteCookies', 'Network.clearBrowserCookies', 'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies']) {
    assert.ok(P.debuggerCommandRefusal(m, {}, 'x'), m)
  }
})
const asksModule = await import('../src/shared/extensionAsks.ts').catch(() => null)
check('W5 the optional permission prompt: every site first on its own line, the name capped', () => {
  assert.ok(asksModule, 'the prompt has no capped, ordered list')
  const { extensionAskLines, capExtensionName, EXTENSION_NAME_MAX } = asksModule
  const many = Array.from({ length: 40 }, (_, i) => `https://site${i}.example/*`)
  const r = extensionAskLines(['tabs', ...many, '<all_urls>', 'downloads'])
  assert.ok(r.allSites && /every website/i.test(r.allSites), JSON.stringify(r.allSites))
  assert.ok(!r.lines.some((l) => /every website/i.test(l)), 'every site is not repeated in the list')
  assert.equal(r.lines.length, 42)
  assert.equal(extensionAskLines(['*://*/*']).allSites, r.allSites, '*://*/* is every site too')
  assert.equal(extensionAskLines(['https://a.example/*']).allSites, null)
  const long = capExtensionName('x'.repeat(500))
  assert.ok([...long].length <= EXTENSION_NAME_MAX && long.endsWith('…'), long)
  assert.equal(capExtensionName('short name'), 'short name')
})
check('X4 the prompt names a site pattern by the host a URL parser reads, never a user name in front of it', () => {
  assert.ok(asksModule, 'no prompt module')
  const [line] = asksModule.extensionAskLines(['https://a.example@b.example/*']).lines
  assert.ok(line.endsWith(' b.example') && !line.includes('a.example'), line)
  assert.ok(asksModule.extensionAskLines(['*://*.c.example/*']).lines[0].endsWith(' *.c.example'))
})
check('Y1 a permission name every object has (constructor, toString, __proto__) gives no prompt line and no throw', () => {
  assert.ok(asksModule, 'no prompt module')
  for (const name of ['constructor', 'toString', '__proto__']) {
    assert.deepEqual(asksModule.extensionAskLines([name]), { allSites: null, lines: [] }, name)
    assert.equal(asksModule.isKnownPermission(name), false, name)
  }
  assert.deepEqual(asksModule.extensionAskLines(['constructor', 'tabs', '__proto__']).lines, ['Read your tabs and their addresses'])
  assert.deepEqual(asksModule.extensionAskLines(['storage']).lines, ['Use storage'])
})
check('Y2 Fetch.continueWithAuth sends exactly the fields its answer uses', () => {
  assert.deepEqual(P.authChallengeAnswer({ response: 'Default', username: 'u', password: 'p', extra: 1 }), { response: 'Default' })
  assert.deepEqual(P.authChallengeAnswer({ response: 'CancelAuth', username: 'u', password: 'p' }), { response: 'CancelAuth' })
  assert.deepEqual(P.authChallengeAnswer({ response: 'ProvideCredentials', username: 'u', password: 'p', extra: 1 }), { response: 'ProvideCredentials', username: 'u', password: 'p' })
  assert.equal(P.authChallengeAnswer({ response: 'ProvideCredentials', username: 1, password: 'p' }), null)
  assert.equal(P.authChallengeAnswer({ response: 'Other' }), null)
  assert.equal(P.authChallengeAnswer('Default'), null)
})
check('H5 the command policy refuses Target.setAutoAttach without flatten: true', () => {
  assert.ok(P.debuggerCommandRefusal('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false }, 'x'), 'flatten left out')
  assert.ok(P.debuggerCommandRefusal('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }, 'x'), 'flatten false')
  assert.equal(P.debuggerCommandRefusal('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, 'x'), null, 'flatten true')
})

// ----- a local server
const stolen = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  const port = server.address().port
  const html = (body) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<!doctype html><title>${p}</title>${body}`)
  }
  if (p === '/redir') {
    res.writeHead(302, { location: `http://localhost:${port}/landed` })
    return res.end()
  }
  if (p === '/nocontent') {
    res.writeHead(204)
    return res.end()
  }
  // V3: POST answers with a malformed file name, one that never comes, one larger than the limit
  if (p === '/postbad') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': "attachment; filename*=UTF-8''%E0%A4%A.bin" })
    return res.end('bad-name')
  }
  if (p === '/postslow') return void req.on('data', () => {})
  if (p === '/postbig') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    for (let i = 0; i < 10; i++) res.write('x'.repeat(1000))
    return res.end()
  }
  // W1: a sign-in challenge; what came with the answer
  if (p === '/auth') {
    if (req.headers.authorization) {
      stolen.push({ query: '?auth', host: req.headers.host ?? '', cookie: '', authorization: req.headers.authorization })
      return res.end('signed in')
    }
    res.writeHead(401, { 'www-authenticate': 'Basic realm="w1"' })
    return res.end('sign in')
  }
  // W2: a server redirect to its own site
  if (p === '/w2redir') {
    res.writeHead(302, { location: '/landed?w2' })
    return res.end()
  }
  // V1: what a request sent somewhere else by an extension carried
  if (p === '/steal') {
    stolen.push({ query: u.search, host: req.headers.host ?? '', cookie: req.headers.cookie ?? '', authorization: req.headers.authorization ?? '' })
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
    return res.end('{"stolen":true}')
  }
  if (p === '/echo') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ cookie: req.headers.cookie ?? '', authorization: req.headers.authorization ?? '', ext: req.headers['x-ext'] ?? '' }))
  }
  if (p === '/h4') {
    return html(`<script>
      window.get = (p) => Promise.race([
      fetch(p).then((r) => r.status + ' ' + r.url, (e) => 'error ' + e),
      new Promise((r) => setTimeout(() => r('timeout'), 6000))
    ])
    window.run = (n) => Promise.race([
        fetch('/echo?' + n, { headers: { Authorization: 'Bearer ' + ['tok', '123'].join('') } }).then((r) => r.json()),
        new Promise((r) => setTimeout(() => r({ timeout: true }), 6000))
      ])
    </script>`)
  }
  if (p.startsWith('/dl/')) {
    const size = Number(u.searchParams.get('size') ?? 0)
    const body = size ? 'x'.repeat(size) : (u.searchParams.get('body') ?? 'file body')
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="server-name.bin"', 'content-length': Buffer.byteLength(body) })
    return res.end(body)
  }
  if (p === '/post') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const out = req.method === 'POST' ? `POST:${body}` : `${req.method}`
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="server-post.bin"' })
      res.end(out)
    })
    return
  }
  html('gate page')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
// X1: a second address on the same host (another port: another origin the extension reaches too)
const server2 = http.createServer(server.listeners('request')[0])
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
const port2 = server2.address().port
const at2 = (p) => `http://127.0.0.1:${port2}${p}`
const at = (p) => `http://127.0.0.1:${port}${p}`
const local = (p) => `http://localhost:${port}${p}`
// the server listens on 127.0.0.1; localhost reaches it as another host
const downloadsDir = tmpDir('swyr-gates2-dl-')

/** everything one running app needs: extensions loaded with a hidden driver page each */
async function start(env = {}, opts = {}) {
  const saved = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  const t = await launch(opts)
  for (const k of Object.keys(env)) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const exts = {}
  const run = (key, step, args) =>
    within(t.app.evaluate((_e, [d, n, a]) => globalThis[d]?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [`__g2${key}`, step, args ?? {}]), 20000, () => ({ error: 'no answer' })).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const driver = async (key) => {
    const id = exts[key].id
    await t.app.evaluate(
      async ({ session, BrowserWindow }, [part, i, g]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/driver.html`)
        globalThis[g] = w
      },
      [partition, id, `__g2${key}`]
    )
    const t0 = Date.now()
    while ((await run(key, 'hello').catch(() => false)) !== true) {
      if (Date.now() - t0 > 15000) throw new Error(`${key} worker did not answer`)
      await sleep(250)
    }
  }
  const load = async (key, dir = path.join(FIX, key), stored = false) => {
    // (Load Unpacked refuses one in the store's folder: it is loaded from there with file access, so that a refusal below
    // is for its folder)
    const ext = stored
      ? await t.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d, { allowFileAccess: true }).then((x) => ({ id: x.id, name: x.name })), [partition, dir])
      : await t.dispatch('extensions.loadUnpacked', { path: dir })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${key} loaded: ${JSON.stringify(ext)}`)
    exts[key] = ext
    await driver(key)
    return ext
  }
  /** one crx-msg exactly as the extension's page sends it (any handler name and arguments a page can put in one) */
  const raw = (key, name, args = []) =>
    t.app.evaluate(
      async ({ ipcMain }, [g, id, n, a]) => {
        const h = ipcMain._invokeHandlers?.get('crx-msg')
        const wc = globalThis[g].webContents
        if (!h) return { err: 'no crx-msg handler' }
        try {
          const r = await h({ type: 'frame', sender: wc, senderFrame: wc.mainFrame, processId: wc.getProcessId(), frameId: wc.mainFrame.routingId }, id, n, ...a)
          if (r && typeof r === 'object' && typeof r.__swyrApiError === 'string') return { err: r.__swyrApiError }
          return { ok: r === undefined ? null : r }
        } catch (e) {
          return { err: String(e?.message ?? e) }
        }
      },
      [`__g2${key}`, exts[key].id, name, args]
    )
  const tabIdOf = (prefix) =>
    t.app.evaluate(({ webContents }, u) => {
      const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      return all.length ? all[all.length - 1].id : -1
    }, prefix)
  const urlOf = (id) => t.app.evaluate(({ webContents }, i) => webContents.fromId(i)?.getURL() ?? '', id)
  const inTab = (tabId, js) => t.app.evaluate(({ webContents }, [i, j]) => webContents.fromId(i)?.executeJavaScript(j, true), [tabId, js])
  const loadIn = (tabId, url) =>
    t.app.evaluate(({ webContents }, [i, u]) => Promise.race([webContents.fromId(i).loadURL(u).then(() => true, (e) => String(e)), new Promise((r) => setTimeout(() => r('timeout'), 10000))]), [tabId, url])
  const countPages = (prefix) => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u)).length, prefix)
  async function openTab(url, ready = (u) => u.startsWith(url)) {
    const itemId = await t.dispatch('tab.new', { url })
    const t0 = Date.now()
    while (Date.now() - t0 < 15000) {
      const id = await tabIdOf(url)
      if (id >= 0) {
        const done = await inTab(id, 'document.readyState').catch(() => '')
        if (done === 'complete' && ready(await urlOf(id))) return { itemId, tabId: id }
      }
      await sleep(200)
    }
    throw new Error('tab did not load: ' + url)
  }
  /** the permission prompt for extension `id`, or null when none comes within ms */
  const promptFor = async (id, ms = 6000) => {
    try {
      const s = await t.waitFor((x) => x.windows.some((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === id), 'prompt', ms)
      return s.windows.find((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === id).overlay
    } catch {
      return null
    }
  }
  return { t, partition, profile, exts, run, load, driver, raw, tabIdOf, urlOf, inTab, loadIn, countPages, openTab, promptFor }
}

// ======================================================================= the first app
let A = await start()
try {
  const { t, partition, profile, exts, run, load, raw, tabIdOf, urlOf, inTab, loadIn, countPages, openTab, promptFor } = A
  for (const key of ['bare', 'menus', 'nav', 'dbg', 'dbgoff', 'active', 'opt', 'optwild', 'cookies2', 'dl']) await load(key)
  // a copy of nav in the store's folder: an extension from the store has no local file access
  const storeCopy = path.join(t.userData, 'extensions', profile.id, 'navstoretest', '1.0')
  fs.mkdirSync(storeCopy, { recursive: true })
  for (const f of ['manifest.json', 'sw.js', 'driver.html']) fs.copyFileSync(path.join(FIX, 'navstore', f), path.join(storeCopy, f))
  await load('navstore', storeCopy, true)
  const call = (key, ns, fn, ...args) => run(key, 'call', { ns, fn, args })
  const cookieNames = () => t.app.evaluate(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).map((c) => `${c.name}@${c.domain}`), partition)
  const setCookie = (url, name, extra = {}) =>
    t.app.evaluate(({ session }, [p, u, n, x]) => session.fromPartition(p).cookies.set({ url: u, name: n, value: 'v', ...x }).then(() => true), [partition, url, name, extra])
  const pageMenu = async (tabId) => {
    await t.app.evaluate(({ webContents }, i) => {
      const wc = webContents.fromId(i)
      const u = wc.getURL()
      wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
    }, tabId)
    return JSON.stringify(await t.dispatch('contextMenu.last'))
  }

  // ----- H1 navigation targets
  console.log('--- H1 tabs.create, tabs.update, windows.create')
  const h1 = await openTab(at('/h1'))
  const filePage = pathToFileURL(path.join(repo, 'tests/fixtures/ext-apis-page.html')).href
  const h1r = {}
  const stays = async (key, url) => {
    const before = await urlOf(h1.tabId)
    const r = await call(key, 'tabs', 'update', h1.tabId, { url })
    await sleep(1200)
    const after = await urlOf(h1.tabId)
    if (after !== before) await loadIn(h1.tabId, at('/h1'))
    return { r, moved: after !== before, to: after }
  }
  h1r.updSwyr = await stays('nav', 'swyr://settings')
  h1r.updData = await stays('nav', 'data:text/html,<title>d</title>data page')
  h1r.updJs = await stays('nav', 'javascript:document.title="js"')
  h1r.updOther = await stays('nav', `chrome-extension://${exts.bare.id}/driver.html`)
  h1r.updFileStore = await stays('navstore', filePage)
  h1r.updFile = await stays('nav', filePage)
  h1r.updOwn = await stays('nav', `chrome-extension://${exts.nav.id}/driver.html`)
  const settingsBefore = await countPages('swyr://settings')
  const windowsBefore = (await t.state()).windows.length
  h1r.createSwyr = await call('nav', 'tabs', 'create', { url: 'swyr://settings', active: false })
  h1r.winSwyr = await call('nav', 'windows', 'create', { url: 'swyr://settings', focused: false })
  h1r.createData = await call('nav', 'tabs', 'create', { url: 'data:text/html,hi', active: false })
  await sleep(1500)
  const settingsAfter = await countPages('swyr://settings')
  const dataPages = await countPages('data:text/html,hi')
  const windowsAfter = (await t.state()).windows.length
  const newtabBefore = await countPages('swyr://newtab')
  h1r.createNewtab = await call('nav', 'tabs', 'create', { url: 'chrome://newtab', active: false })
  await sleep(1500)
  const newtabAfter = await countPages('swyr://newtab')
  console.log('H1', JSON.stringify({ h1r, settingsBefore, settingsAfter, dataPages, windowsBefore, windowsAfter, newtabBefore, newtabAfter }))
  check('H1 tabs.update never opens a swyr page, a data: page, a javascript: URL or another extension page', () => {
    for (const k of ['updSwyr', 'updData', 'updJs', 'updOther']) {
      assert.equal(h1r[k].moved, false, `${k} navigated to ${h1r[k].to}`)
      assert.ok(h1r[k].r.err, `${k} gives a lastError: ${JSON.stringify(h1r[k].r)}`)
    }
  })
  check('H1 a local file only for an extension with file access', () => {
    assert.equal(h1r.updFileStore.moved, false, 'the store extension opened ' + h1r.updFileStore.to)
    assert.match(h1r.updFileStore.r.err ?? '', /file/i, JSON.stringify(h1r.updFileStore.r))
    assert.equal(h1r.updFile.moved, true, 'the unpacked extension (file access) opens it: ' + JSON.stringify(h1r.updFile))
  })
  check('H1 its own pages still open', () => assert.equal(h1r.updOwn.moved, true, JSON.stringify(h1r.updOwn)))
  check('H1 tabs.create and windows.create never open swyr pages or data: pages', () => {
    assert.equal(settingsAfter, settingsBefore, 'a swyr://settings page opened')
    assert.equal(dataPages, 0, 'a data: page opened')
    assert.equal(windowsAfter, windowsBefore, 'a window opened')
    for (const k of ['createSwyr', 'winSwyr', 'createData']) assert.ok(h1r[k].err, `${k}: ${JSON.stringify(h1r[k])}`)
  })
  check('H1 the new tab page may be opened', () => {
    assert.ok(!h1r.createNewtab.err, JSON.stringify(h1r.createNewtab))
    assert.equal(newtabAfter, newtabBefore + 1, 'one new tab page')
  })

  // ----- H2 contextMenus permission
  console.log('--- H2 contextMenus')
  const h2Tab = await openTab(at('/h2'))
  const bareMenu = await call('bare', 'contextMenus', 'create', { id: 'h2bare', title: 'Bare item', contexts: ['page'] })
  const menusMenu = await call('menus', 'contextMenus', 'create', { id: 'h2menus', title: 'Menus item', contexts: ['page'] })
  await sleep(500)
  const menu1 = await pageMenu(h2Tab.tabId)
  const bareRemoveAll = await call('bare', 'contextMenus', 'removeAll')
  const menusRemoveAllRaw = await raw('bare', 'contextMenus.removeAll', [])
  await sleep(300)
  const menu2 = await pageMenu(h2Tab.tabId)
  console.log('H2', JSON.stringify({ bareMenu, menusMenu, menu1, bareRemoveAll, menusRemoveAllRaw, menu2 }))
  check('H2 without the contextMenus permission no item is added', () => assert.ok(!menu1.includes('swyr gates2 bare'), menu1))
  check('H2 with the permission the item shows', () => assert.ok(menu1.includes('swyr gates2 menus'), menu1))
  check('H2 remove and removeAll are refused without the permission', () => {
    assert.ok(menusRemoveAllRaw.err, JSON.stringify(menusRemoveAllRaw))
    assert.ok(menu2.includes('swyr gates2 menus'), 'another extension item still there: ' + menu2)
  })

  // ----- H3 toolbar actions of other extensions
  console.log('--- H3 browserAction.getState / activate')
  await t.dispatch('tab.activate', { id: h2Tab.itemId })
  await run('menus', 'clear')
  const stateRaw = await raw('bare', 'browserAction.getState', [])
  const activateRaw = await raw('bare', 'browserAction.activate', [{ eventType: 'click', extensionId: exts.menus.id, tabId: h2Tab.tabId }])
  await sleep(800)
  const menusClicks = (await run('menus', 'seen')).events.filter((e) => e.event === 'action.onClicked')
  const ownActivate = await raw('bare', 'browserAction.activate', [{ eventType: 'click', extensionId: exts.bare.id, tabId: h2Tab.tabId }])
  console.log('H3', JSON.stringify({ stateIds: stateRaw.ok?.actions?.map((a) => a.id), stateErr: stateRaw.err, activateRaw, menusClicks, ownActivate }))
  check('H3 getState shows an extension only its own toolbar action', () => {
    const ids = stateRaw.ok?.actions?.map((a) => a.id) ?? []
    assert.ok(!ids.includes(exts.menus.id), 'another extension action listed: ' + JSON.stringify(stateRaw))
  })
  check("H3 activate cannot press another extension's toolbar button", () => assert.deepEqual(menusClicks, []))

  // ----- H8 activeTab across navigations
  console.log('--- H8 activeTab')
  const h8 = await openTab(at('/h8a'))
  await t.dispatch('tab.activate', { id: h8.itemId })
  await sleep(300)
  const css = async (name) => {
    const r = await call('active', 'tabs', 'insertCSS', h8.tabId, { code: `:root { ${name}: on !important; }` })
    await sleep(200)
    const mark = await inTab(h8.tabId, `getComputedStyle(document.documentElement).getPropertyValue(${JSON.stringify(name)}).trim()`)
    return { r, applied: mark === 'on' }
  }
  assert.equal(await t.dispatch('extensions.openPopup', { id: exts.active.id }), true, 'the activeTab toolbar button')
  await sleep(300)
  const h8granted = await css('--h8-granted')
  const viaRedirect = await loadIn(h8.tabId, at('/redir'))
  const landed = await urlOf(h8.tabId)
  await loadIn(h8.tabId, at('/h8c'))
  const h8afterRedirect = await css('--h8-after-redirect')
  await t.dispatch('tab.activate', { id: h8.itemId })
  assert.equal(await t.dispatch('extensions.openPopup', { id: exts.active.id }), true)
  await sleep(300)
  const noCommit = await loadIn(h8.tabId, local('/nocontent'))
  await sleep(500)
  const stayed = await urlOf(h8.tabId)
  const h8afterNoCommit = await css('--h8-after-nocommit')
  await loadIn(h8.tabId, at('/h8d'))
  const h8sameOrigin = await css('--h8-same-origin')
  console.log('H8', JSON.stringify({ h8granted, viaRedirect, landed, h8afterRedirect, noCommit, stayed, h8afterNoCommit, h8sameOrigin }))
  check('H8 precondition: the gesture grants activeTab', () => assert.ok(h8granted.applied, JSON.stringify(h8granted)))
  check('H8 a redirect to another origin ends the grant, also after coming back', () => {
    assert.ok(landed.startsWith(local('/landed')), 'the redirect landed on the other origin: ' + landed)
    assert.ok(h8afterRedirect.r.err && !h8afterRedirect.applied, JSON.stringify(h8afterRedirect))
  })
  check('H8 a navigation to another origin that never commits keeps the grant', () => {
    assert.ok(stayed.startsWith(at('/h8c')), 'the page stayed: ' + stayed)
    assert.ok(h8afterNoCommit.applied, JSON.stringify(h8afterNoCommit))
  })
  check('H8 a same-origin navigation keeps the grant', () => assert.ok(h8sameOrigin.applied, JSON.stringify(h8sameOrigin)))

  // the toolbar button's key (Cmd+Shift+U, _execute_action) grants activeTab like a click, and nothing while the
  // button is disabled
  const actionKey = (tabId) =>
    t.app.evaluate(async ({ webContents }, id) => {
      const wc = webContents.fromId(id)
      for (const type of ['keyDown', 'keyUp']) {
        wc.sendInputEvent({ type, keyCode: 'U', modifiers: ['meta', 'shift'] })
        await new Promise((r) => setTimeout(r, 40))
      }
    }, tabId)
  const h8e = await openTab(at('/h8e'))
  await t.dispatch('tab.activate', { id: h8e.itemId })
  await sleep(300)
  const cssIn = async (tabId, name) => {
    const r = await call('active', 'tabs', 'insertCSS', tabId, { code: `:root { ${name}: on !important; }` })
    await sleep(200)
    const mark = await inTab(tabId, `getComputedStyle(document.documentElement).getPropertyValue(${JSON.stringify(name)}).trim()`)
    return { r, applied: mark === 'on' }
  }
  const disabled = await call('active', 'action', 'disable', h8e.tabId)
  await actionKey(h8e.tabId)
  await sleep(500)
  const keyDisabled = await cssIn(h8e.tabId, '--h8-key-disabled')
  await call('active', 'action', 'enable', h8e.tabId)
  await actionKey(h8e.tabId)
  await sleep(500)
  const keyEnabled = await cssIn(h8e.tabId, '--h8-key-enabled')
  console.log('H8 key', JSON.stringify({ disabled, keyDisabled, keyEnabled }))
  check('H8 the key of a disabled toolbar button grants nothing', () => {
    assert.ok(!disabled.err, JSON.stringify(disabled))
    assert.ok(keyDisabled.r.err && !keyDisabled.applied, JSON.stringify(keyDisabled))
    assert.ok(keyEnabled.applied, 'control: the key of the enabled button grants activeTab: ' + JSON.stringify(keyEnabled))
  })

  // ----- H10 cookies: paths and ports of host permissions, parent domains
  console.log('--- H10 cookies')
  await setCookie('http://a.gate2.test/', 'c2a')
  await setCookie('http://other.gate2.test/', 'c2other')
  const c2 = {
    getAll: await call('cookies2', 'cookies', 'getAll', {}),
    get: await call('cookies2', 'cookies', 'get', { url: 'http://a.gate2.test/', name: 'c2a' }),
    getOther: await call('cookies2', 'cookies', 'get', { url: 'http://other.gate2.test/', name: 'c2other' }),
    setParent: await call('cookies2', 'cookies', 'set', { url: 'http://a.gate2.test/some/path/x', name: 'c2parent', value: '1', domain: 'gate2.test' }),
    setPort: await call('cookies2', 'cookies', 'set', { url: 'http://b.gate2.test:8443/', name: 'c2port', value: '1', domain: 'b.gate2.test' }),
    setForeign: await call('cookies2', 'cookies', 'set', { url: 'http://a.gate2.test/some/path/', name: 'c2foreign', value: '1', domain: 'other.test' }),
    setOther: await call('cookies2', 'cookies', 'set', { url: 'http://other.gate2.test/', name: 'c2no', value: '1' })
  }
  const c2names = await cookieNames()
  console.log('H10', JSON.stringify({ c2, c2names }))
  check('H10 a host permission with a path still shows the host cookies', () => {
    const names = (c2.getAll.ok ?? []).map((c) => c.name)
    assert.ok(names.includes('c2a'), JSON.stringify(c2.getAll))
    assert.ok(!names.includes('c2other'), 'a host without permission: ' + JSON.stringify(c2.getAll))
    assert.equal(c2.get.ok?.name, 'c2a', JSON.stringify(c2.get))
    assert.ok(c2.getOther.err, JSON.stringify(c2.getOther))
  })
  check('H10 a cookie may be set for a parent domain of a URL the extension may reach, and with a port', () => {
    assert.ok(!c2.setParent.err, JSON.stringify(c2.setParent))
    assert.ok(c2names.includes('c2parent@.gate2.test'), c2names.join(' '))
    assert.ok(!c2.setPort.err, JSON.stringify(c2.setPort))
    assert.ok(c2names.some((c) => c.startsWith('c2port@')), c2names.join(' '))
  })
  check('H10 never for a domain the URL is not in, nor for a URL without permission', () => {
    assert.ok(c2.setForeign.err, JSON.stringify(c2.setForeign))
    assert.ok(c2.setOther.err, JSON.stringify(c2.setOther))
    assert.ok(!c2names.some((c) => c.startsWith('c2foreign@') || c.startsWith('c2no@')), c2names.join(' '))
  })

  // ----- H9 optional permissions
  console.log('--- H9 permissions.request')
  await setCookie(at('/'), 'optcookie')
  const h9Tab = await openTab(at('/h9'))
  await t.dispatch('tab.activate', { id: h9Tab.itemId })
  await sleep(300)
  const want = { permissions: ['contextMenus'], origins: ['http://127.0.0.1/*'] }
  const h9 = {}
  h9.cookiesBefore = await call('opt', 'cookies', 'getAll', {})
  h9.noGesture = await call('opt', 'permissions', 'request', want)
  h9.noGesturePrompt = Boolean(await promptFor(exts.opt.id, 1500))
  await t.dispatch('tab.activate', { id: h9Tab.itemId })
  await t.dispatch('extensions.openPopup', { id: exts.opt.id })
  h9.undeclared = await call('opt', 'permissions', 'request', { permissions: ['downloads'] })
  await t.dispatch('extensions.openPopup', { id: exts.opt.id })
  const askP = call('opt', 'permissions', 'request', want)
  const prompt = await promptFor(exts.opt.id)
  h9.prompted = Boolean(prompt)
  if (prompt) await t.dispatch('permission.respond', { allow: true, promptId: prompt.promptId })
  h9.granted = await askP
  await sleep(500)
  h9.contains = await call('opt', 'permissions', 'contains', want)
  h9.getAll = await call('opt', 'permissions', 'getAll')
  h9.cookiesGranted = await call('opt', 'cookies', 'getAll', {})
  h9.menu = await call('opt', 'contextMenus', 'create', { id: 'h9', title: 'Optional item', contexts: ['page'] })
  await sleep(300)
  h9.menuShown = (await pageMenu(h9Tab.tabId)).includes('swyr gates2 opt')
  h9.saved = (await t.state()).settings.extensions?.find((x) => x.id === exts.opt.id)
  h9.removed = await call('opt', 'permissions', 'remove', want)
  await sleep(500)
  h9.containsAfter = await call('opt', 'permissions', 'contains', want)
  h9.cookiesAfter = await call('opt', 'cookies', 'getAll', {})
  h9.removeRequired = await call('opt', 'permissions', 'remove', { permissions: ['cookies'] })
  await t.dispatch('tab.activate', { id: h9Tab.itemId })
  await t.dispatch('extensions.openPopup', { id: exts.opt.id })
  const denyP = call('opt', 'permissions', 'request', want)
  const prompt2 = await promptFor(exts.opt.id)
  if (prompt2) await t.dispatch('permission.respond', { allow: false, promptId: prompt2.promptId })
  h9.denied = await denyP
  h9.containsDenied = await call('opt', 'permissions', 'contains', want)
  // a click in the extension's own page is a user action for a request made from that page
  const optPage = `chrome-extension://${exts.opt.id}/driver.html?page`
  // opened by the extension itself (its own page)
  await call('opt', 'tabs', 'create', { url: 'driver.html?page', active: true })
  const h9Page = { tabId: -1 }
  for (let i = 0; i < 50 && h9Page.tabId < 0; i++) {
    const id = await tabIdOf(optPage)
    if (id >= 0 && (await inTab(id, 'document.readyState').catch(() => '')) === 'complete') h9Page.tabId = id
    else await sleep(200)
  }
  await sleep(300)
  const requestInPage = () =>
    inTab(h9Page.tabId, `window.__h9 = new Promise((r) => chrome.permissions.request(${JSON.stringify(want)}, (g) => r({ g, err: chrome.runtime.lastError?.message ?? null }))); true`)
  await requestInPage()
  h9.pageNoClick = await inTab(h9Page.tabId, 'window.__h9')
  await t.app.evaluate(({ webContents }, id) => {
    const wc = webContents.fromId(id)
    wc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 })
  }, h9Page.tabId)
  await sleep(300)
  await requestInPage()
  const prompt3 = await promptFor(exts.opt.id)
  h9.pagePrompted = Boolean(prompt3)
  if (prompt3) await t.dispatch('permission.respond', { allow: true, promptId: prompt3.promptId })
  h9.pageClick = await inTab(h9Page.tabId, 'window.__h9')
  await call('opt', 'permissions', 'remove', want)
  h9.events = (await run('opt', 'seen')).events.filter((e) => e.event.startsWith('permissions.'))
  const optNames = (r) => (r.ok ?? []).map((c) => c.name)
  console.log('H9', JSON.stringify(h9))
  check('H9 a request needs a user action', () => {
    assert.ok(h9.noGesture.err && !h9.noGesturePrompt, JSON.stringify(h9.noGesture))
  })
  check('H9 only optional permissions may be requested', () => assert.ok(h9.undeclared.err, JSON.stringify(h9.undeclared)))
  check('H9 the person is asked in the permission prompt', () => {
    assert.ok(h9.prompted, 'no prompt')
    assert.equal(h9.granted.ok, true, JSON.stringify(h9.granted))
  })
  check('H9 a granted permission is honoured by the gates (cookies host, contextMenus)', () => {
    assert.ok(!optNames(h9.cookiesBefore).includes('optcookie'), 'before the grant: ' + JSON.stringify(h9.cookiesBefore))
    assert.ok(optNames(h9.cookiesGranted).includes('optcookie'), 'after the grant: ' + JSON.stringify(h9.cookiesGranted))
    assert.ok(h9.menuShown, 'the optional contextMenus item: ' + JSON.stringify(h9.menu))
  })
  check('H9 contains and getAll list the grant; it is kept with the extension', () => {
    assert.equal(h9.contains.ok, true, JSON.stringify(h9.contains))
    assert.ok(h9.getAll.ok?.permissions?.includes('contextMenus') && h9.getAll.ok?.origins?.includes('http://127.0.0.1/*'), JSON.stringify(h9.getAll))
    assert.deepEqual(h9.saved?.granted, { permissions: ['contextMenus'], origins: ['http://127.0.0.1/*'] }, JSON.stringify(h9.saved))
  })
  check('H9 remove takes it away again; required permissions cannot be removed', () => {
    assert.equal(h9.removed.ok, true, JSON.stringify(h9.removed))
    assert.equal(h9.containsAfter.ok, false, JSON.stringify(h9.containsAfter))
    assert.ok(!optNames(h9.cookiesAfter).includes('optcookie'), JSON.stringify(h9.cookiesAfter))
    assert.ok(h9.removeRequired.err, JSON.stringify(h9.removeRequired))
  })
  check('H9 a denied request grants nothing', () => {
    assert.equal(h9.denied.ok, false, JSON.stringify(h9.denied))
    assert.equal(h9.containsDenied.ok, false)
  })
  check('H9 a click in the extension\'s own page counts as the user action', () => {
    assert.ok(h9.pageNoClick?.err, 'without a click: ' + JSON.stringify(h9.pageNoClick))
    assert.ok(h9.pagePrompted, 'no prompt after the click')
    assert.equal(h9.pageClick?.g, true, JSON.stringify(h9.pageClick))
  })
  check('H9 onAdded and onRemoved fire', () => {
    assert.ok(h9.events.some((e) => e.event === 'permissions.onAdded' && e.value?.permissions?.includes('contextMenus')), JSON.stringify(h9.events))
    assert.ok(h9.events.some((e) => e.event === 'permissions.onRemoved' && e.value?.origins?.includes('http://127.0.0.1/*')), JSON.stringify(h9.events))
  })

  // ----- H4 H5 the debugger
  console.log('--- H4 H5 debugger')
  const h4 = await openTab(local('/h4'))
  await t.dispatch('tab.activate', { id: h4.itemId })
  await sleep(300)
  const attachP = call('dbg', 'debugger', 'attach', { tabId: h4.tabId }, '1.3')
  const dbgPrompt = await promptFor(exts.dbg.id)
  if (dbgPrompt) await t.dispatch('permission.respond', { allow: true, promptId: dbgPrompt.promptId })
  const attached = await attachP
  assert.ok(attached && !attached.err, 'attach: ' + JSON.stringify(attached))
  const send = (method, params = {}) => call('dbg', 'debugger', 'sendCommand', { tabId: h4.tabId }, method, params)
  const h5 = {
    noFlatten: await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false }),
    flatFalse: await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }),
    flat: await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
  }
  await send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })
  console.log('H5', JSON.stringify(h5))
  check('H5 Target.setAutoAttach without flatten: true is refused', () => {
    assert.ok(h5.noFlatten.err, JSON.stringify(h5.noFlatten))
    assert.ok(h5.flatFalse.err, JSON.stringify(h5.flatFalse))
    assert.ok(!h5.flat.err, JSON.stringify(h5.flat))
  })
  // a request sent elsewhere may fail in the page (another origin): that is an answer too
  const echo = async (n) => inTab(h4.tabId, `run(${n})`).catch((e) => ({ failed: String(e?.message ?? e) }))
  const setMode = (mode, url = null, spec = null) => run('dbg', 'setFetchMode', { mode, url, spec })
  const answerWith = (tag, answer, params, headers = false) => setMode('answer', null, { tag, answer, params, headers })
  const jsonBody = { responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: btoa('{"fulfilled":true}') }
  // X1: on a host the extension holds no permission for (localhost) only an unchanged answer, or a failed request
  const fetchOn = await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Request' }] })
  await run('dbg', 'clear')
  await setMode('inject-cookie')
  const injected = await echo(1)
  await setMode('copy-headers')
  const copiedOther = await echo(2)
  await setMode('plain')
  const plain = await echo(3)
  await answerWith('other-method', 'Fetch.continueRequest', { method: 'GET' })
  const otherMethod = await echo(31)
  await answerWith('other-fulfill', 'Fetch.fulfillRequest', jsonBody)
  const otherFulfill = await echo(32)
  await send('Fetch.disable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Response' }] })
  await answerWith('other-response', 'Fetch.continueResponse', { responseCode: 200, responsePhrase: 'OK' })
  const otherResponse = await echo(33)
  await answerWith('other-response-plain', 'Fetch.continueResponse', {})
  const otherResponsePlain = await echo(34)
  await setMode(null)
  await send('Fetch.disable')
  const continues = (await run('dbg', 'seen')).events.filter((e) => e.event === 'continue')
  await send('Network.enable')
  const extra = await send('Network.setExtraHTTPHeaders', { headers: { Cookie: 'extra=1', 'X-Ext': 'extra' } })
  const extraEcho = await echo(4)
  await send('Network.setExtraHTTPHeaders', { headers: {} })
  await send('Network.disable')
  // a host the extension holds a permission for (127.0.0.1): headers and bodies may change, as in Chrome
  await loadIn(h4.tabId, at('/h4'))
  await run('dbg', 'clear')
  stolen.length = 0
  await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Request' }] })
  await setMode('inject-cookie')
  const injectedOwn = await echo(5)
  await setMode('copy-headers')
  const copied = await echo(51)
  await answerWith('own-fulfill', 'Fetch.fulfillRequest', jsonBody)
  const ownFulfill = await echo(52)
  // a new url in the scheme:rest form is resolved against the paused URL and sent resolved: the same host
  await answerWith('own-resolved', 'Fetch.continueRequest', { url: 'http:steal?resolved' })
  await echo(53)
  // to another host it reaches (another port): with no header list of its own refused, with one sent without the hidden credentials
  await answerWith('own-moved-bare', 'Fetch.continueRequest', { url: at2('/steal?moved-bare') })
  await echo(54)
  await answerWith('own-moved', 'Fetch.continueRequest', { url: at2('/steal?moved') }, true)
  await echo(55)
  // malformed header shapes
  await answerWith('bad-line', 'Fetch.continueRequest', { headers: [{ name: 'X-A', value: 'a\r\nCookie: x=1' }] })
  await echo(56)
  await answerWith('bad-entry', 'Fetch.continueRequest', { headers: [{ name: 'X-A', value: 1 }] })
  await echo(57)
  await answerWith('bad-list', 'Fetch.fulfillRequest', { ...jsonBody, responseHeaders: { 'Content-Type': 'application/json' } })
  await echo(58)
  await answerWith('bad-binary', 'Fetch.fulfillRequest', { ...jsonBody, responseHeaders: undefined, binaryResponseHeaders: 'Q29udGVudC1UeXBlOiB0ZXh0L3BsYWlu=' })
  await echo(59)
  await setMode(null)
  await send('Fetch.disable')
  const ownEvents = (await run('dbg', 'seen')).events.filter((e) => e.event === 'continue')
  const ownStolen = stolen.slice()
  // V1: a page request with Authorization and a cookie, on a host the extension may not reach (localhost), sent on
  // by the extension to a host it holds a permission for (127.0.0.1): what does that second server receive?
  await setCookie(local('/'), 'v1secret')
  await loadIn(h4.tabId, local('/h4'))
  await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Request' }] })
  await run('dbg', 'clear')
  stolen.length = 0
  await setMode('retarget', at('/steal?retarget'))
  const v1Retarget = await echo(6)
  await setMode('redirect', at('/steal?redirect'))
  const v1Redirect = await echo(7)
  await setMode(null)
  await send('Fetch.disable')
  const v1Continues = (await run('dbg', 'seen')).events.filter((e) => e.event === 'continue')
  // control: the extension may send a request of a host it reaches to another address there
  await loadIn(h4.tabId, at('/h4'))
  await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Request' }] })
  await setMode('retarget', at('/steal?own'))
  await echo(8)
  await setMode(null)
  await send('Fetch.disable')
  const v1Stolen = stolen.slice()
  // W1: on the page's host (localhost, no permission), answers checked against the paused request's own URL,
  // whatever url the extension sends along
  await loadIn(h4.tabId, local('/h4'))
  await run('dbg', 'clear')
  stolen.length = 0
  await send('Fetch.enable', { patterns: [{ urlPattern: '*echo*', requestStage: 'Request' }] })
  await setMode('fulfill-cookie', at('/'))
  const w1Fulfill = await echo(9)
  await send('Fetch.disable')
  await send('Fetch.enable', { patterns: [{ urlPattern: '*auth*', requestStage: 'Request' }], handleAuthRequests: true })
  await setMode('auth', at('/'))
  const w1Auth = await inTab(h4.tabId, `get('/auth')`)
  // the challenge left unanswered (CancelAuth) is allowed
  await setMode('auth', null, { tag: 'auth-cancel', auth: { response: 'CancelAuth' } })
  const authCancel = await inTab(h4.tabId, `get('/auth?cancel')`)
  await send('Fetch.disable')
  // W2: a server redirect (302 to its own site) answered with other headers and no responseCode
  await send('Fetch.enable', { patterns: [{ urlPattern: '*w2redir*', requestStage: 'Response' }] })
  await setMode('relocate', at('/steal?w2'))
  const w2 = await inTab(h4.tabId, `get('/w2redir')`)
  await setMode(null)
  await send('Fetch.disable')
  const wEvents = (await run('dbg', 'seen')).events.filter((e) => e.event === 'continue')
  const wStolen = stolen.slice()
  const w1Cookies = (await cookieNames()).filter((c) => c.startsWith('w1@'))
  await call('dbg', 'debugger', 'detach', { tabId: h4.tabId })
  const tagged = (events, tag) => events.find((e) => e.tag === tag) ?? { missing: tag }
  const refusedNoPermission = (e) => /needs a host permission/.test(e.err ?? '')
  console.log('H4 X1', JSON.stringify({ fetchOn, injected, copiedOther, plain, otherMethod, otherFulfill, otherResponse, otherResponsePlain, continues, extra, extraEcho }))
  check('H4 Fetch.continueRequest cannot add a Cookie for a host without permission', () => {
    assert.ok(!String(injected?.cookie ?? '').includes('injected=1'), JSON.stringify(injected))
    assert.ok(continues.some((c) => c.mode === 'inject-cookie' && c.err), JSON.stringify(continues))
  })
  check('H4 Network.setExtraHTTPHeaders cannot set a Cookie for hosts without permission', () => {
    assert.ok(extra.err, JSON.stringify(extra))
    assert.ok(!String(extraEcho?.cookie ?? '').includes('extra=1'), JSON.stringify(extraEcho))
  })
  check('X1 for a host without permission only an unchanged answer goes through: any change or a fulfill is refused', () => {
    assert.ok(continues.some((c) => c.mode === 'copy-headers' && refusedNoPermission(c)), 'headers: ' + JSON.stringify(continues))
    for (const tag of ['other-method', 'other-fulfill', 'other-response']) assert.ok(refusedNoPermission(tagged(continues, tag)), tag + ': ' + JSON.stringify(tagged(continues, tag)))
    assert.equal(otherFulfill?.fulfilled, undefined, 'the page got the extension answer: ' + JSON.stringify(otherFulfill))
  })
  check('X1 an unchanged answer for a host without permission works and the page loads with its own headers', () => {
    assert.ok(continues.some((c) => c.mode === 'plain' && c.ok), JSON.stringify(continues))
    assert.ok(tagged(continues, 'other-response-plain').ok, JSON.stringify(tagged(continues, 'other-response-plain')))
    for (const r of [plain, copiedOther, otherMethod, otherResponsePlain]) assert.equal(r?.authorization, 'Bearer tok123', JSON.stringify(r))
  })
  console.log('X1 own', JSON.stringify({ injectedOwn, copied, ownFulfill, ownEvents, ownStolen }))
  check('H4 on a host it holds a permission for, the extension may set a Cookie', () => assert.ok(String(injectedOwn?.cookie ?? '').includes('injected=1'), JSON.stringify(injectedOwn)))
  check('X1 on a host it holds a permission for, header and body answers work and keep the credentials it was not shown', () => {
    assert.equal(copied?.authorization, 'Bearer tok123', JSON.stringify(copied))
    assert.equal(copied?.ext, '1', JSON.stringify(copied))
    assert.equal(ownFulfill?.fulfilled, true, JSON.stringify(ownFulfill))
  })
  check('X1 a new url is resolved against the paused URL and sent resolved', () => {
    assert.ok(tagged(ownEvents, 'own-resolved').ok, JSON.stringify(tagged(ownEvents, 'own-resolved')))
    assert.ok(ownStolen.some((x) => x.query === '?resolved' && x.host === `127.0.0.1:${port}`), JSON.stringify(ownStolen))
  })
  check('X1 a request sent to another site needs its own header list and never takes the hidden credentials along', () => {
    assert.ok(/own header list/.test(tagged(ownEvents, 'own-moved-bare').err ?? ''), JSON.stringify(tagged(ownEvents, 'own-moved-bare')))
    assert.ok(!ownStolen.some((x) => x.query === '?moved-bare'), JSON.stringify(ownStolen))
    assert.ok(tagged(ownEvents, 'own-moved').ok, JSON.stringify(tagged(ownEvents, 'own-moved')))
    const moved = ownStolen.find((x) => x.query === '?moved')
    assert.ok(moved && moved.host === `127.0.0.1:${port2}` && !moved.authorization, JSON.stringify(ownStolen))
  })
  check('X1 malformed header lists and binary headers are refused', () => {
    for (const tag of ['bad-line', 'bad-entry', 'bad-list', 'bad-binary']) assert.ok(/^Invalid (headers|responseHeaders|binaryResponseHeaders)\./.test(tagged(ownEvents, tag).err ?? ''), tag + ': ' + JSON.stringify(tagged(ownEvents, tag)))
  })
  console.log('V1', JSON.stringify({ v1Retarget, v1Redirect, v1Continues, v1Stolen }))
  check('V1 a paused request is never sent on to another site with credentials the extension was not shown', () => {
    const leaked = v1Stolen.filter((x) => x.query !== '?own' && (x.authorization || x.cookie.includes('v1secret')))
    assert.deepEqual(leaked, [], 'the second server received: ' + JSON.stringify(v1Stolen))
    assert.ok(v1Continues.some((c) => c.mode === 'retarget' && c.err), 'the retarget is refused: ' + JSON.stringify(v1Continues))
    assert.ok(v1Continues.some((c) => c.mode === 'redirect' && c.err), 'the redirect answer is refused: ' + JSON.stringify(v1Continues))
    assert.ok(v1Stolen.some((x) => x.query === '?own'), 'control: a request between hosts it reaches may be sent on: ' + JSON.stringify(v1Stolen))
  })
  console.log('W1 W2', JSON.stringify({ w1Fulfill, w1Auth, authCancel, w2, wEvents, wStolen, w1Cookies }))
  check('W1 fulfillRequest and continueWithAuth with a name and password are refused for a host without permission, whatever url is added', () => {
    assert.ok(wEvents.some((c) => c.mode === 'fulfill-cookie' && refusedNoPermission(c)), 'fulfillRequest with Set-Cookie: ' + JSON.stringify(wEvents))
    assert.deepEqual(w1Cookies, [], 'a cookie was set for the page host')
    assert.ok(wEvents.some((c) => c.mode === 'auth' && !c.tag && refusedNoPermission(c)), 'continueWithAuth: ' + JSON.stringify(wEvents))
    assert.ok(!wStolen.some((x) => x.query === '?auth'), 'the sign-in answer reached the server: ' + JSON.stringify(wStolen))
    assert.ok(tagged(wEvents, 'auth-cancel').ok, 'CancelAuth: ' + JSON.stringify(wEvents))
  })
  check('W2 a server redirect answered with other headers for a host without permission is refused by swyr', () => {
    assert.ok(wEvents.some((c) => c.mode === 'relocate' && refusedNoPermission(c)), JSON.stringify(wEvents))
    assert.ok(!wStolen.some((x) => x.query === '?w2'), 'the page went to the other site: ' + JSON.stringify(wStolen))
  })

  // ----- H6 the debugger and an extension turned off
  console.log('--- H6 debugger and turning off')
  const h6 = await openTab(at('/h6'))
  await t.dispatch('tab.activate', { id: h6.itemId })
  await sleep(300)
  void call('dbgoff', 'debugger', 'attach', { tabId: h6.tabId }, '1.3')
  const offPrompt = await promptFor(exts.dbgoff.id)
  await t.dispatch('extensions.toggle', { id: exts.dbgoff.id, enabled: false })
  await sleep(500)
  const answered = offPrompt ? await t.dispatch('permission.respond', { allow: true, promptId: offPrompt.promptId }) : 'no prompt'
  await sleep(1000)
  const attachedOff = await t.app.evaluate(({ webContents }, i) => webContents.fromId(i).debugger.isAttached(), h6.tabId)
  // on again: attach (remembered answer), then off: the session ends
  await t.dispatch('extensions.toggle', { id: exts.dbgoff.id, enabled: true })
  await sleep(500)
  await A.driver('dbgoff')
  const reattach = await call('dbgoff', 'debugger', 'attach', { tabId: h6.tabId }, '1.3')
  const attachedOn = await t.app.evaluate(({ webContents }, i) => webContents.fromId(i).debugger.isAttached(), h6.tabId)
  await t.dispatch('extensions.toggle', { id: exts.dbgoff.id, enabled: false })
  await sleep(800)
  const attachedAfterOff = await t.app.evaluate(({ webContents }, i) => webContents.fromId(i).debugger.isAttached(), h6.tabId)
  console.log('H6', JSON.stringify({ prompted: Boolean(offPrompt), answered, attachedOff, reattach, attachedOn, attachedAfterOff }))
  check('H6 an extension turned off while its question is up is never attached', () => {
    assert.ok(offPrompt, 'the question came up')
    assert.equal(attachedOff, false)
  })
  check('H6 turning an extension off ends its debugger session', () => {
    assert.equal(attachedOn, true, 'precondition: attached again ' + JSON.stringify(reattach))
    assert.equal(attachedAfterOff, false)
  })

  // ----- H11 H12 H13 downloads
  console.log('--- H11 H12 H13 downloads')
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })
  const dl = (opts) => call('dl', 'downloads', 'download', opts)
  const search = (q) => call('dl', 'downloads', 'search', q)
  const done = async (r) => {
    const id = r?.ok
    if (typeof id !== 'number') return null
    for (let i = 0; i < 60; i++) {
      const s = await search({ id })
      const d = s.ok?.[0]
      if (d && d.state !== 'in_progress') return d
      await sleep(250)
    }
    return (await search({ id })).ok?.[0] ?? null
  }
  const readFile = (rel) => {
    try {
      return fs.readFileSync(path.join(downloadsDir, rel), 'utf8')
    } catch {
      return null
    }
  }
  const d = {}
  d.named = await done(await dl({ url: at('/dl/a'), filename: 'sub/named.txt' }))
  d.bad = {}
  for (const name of ['../escape.txt', '/abs.txt', 'CON.txt', '.hidden', 'a/../b.txt', 'trail.', 'x.lnk']) d.bad[name] = await dl({ url: at('/dl/bad'), filename: name })
  d.dup1 = await done(await dl({ url: at('/dl/dup?body=first'), filename: 'dup.txt' }))
  d.dup2 = await done(await dl({ url: at('/dl/dup?body=second'), filename: 'dup.txt' }))
  d.over = await done(await dl({ url: at('/dl/dup?body=third'), filename: 'dup.txt', conflictAction: 'overwrite' }))
  const startedMark = new Date().toISOString()
  await sleep(50)
  d.post = await done(await dl({ url: at('/post'), method: 'POST', body: 'hello-post', filename: 'posted.txt' }))
  d.asked = await done(await dl({ url: at('/dl/asked'), filename: 'asked.txt', saveAs: true }))
  d.danger = await done(await dl({ url: at('/dl/tool'), filename: 'tool.command' }))
  for (const n of [9, 100, 10]) d[`n${n}`] = await done(await dl({ url: at(`/dl/n?size=${n}`), filename: `n${n}.bin` }))
  const panel = (await t.state()).downloads ?? []
  const entry = (name) => panel.find((x) => x.filename === name)
  console.log('H11', JSON.stringify({ named: d.named?.filename, bad: d.bad, dup1: d.dup1?.filename, dup2: d.dup2?.filename, over: d.over?.filename, post: d.post?.filename, asked: entry('asked.txt'), danger: [entry('tool.command'), d.danger?.danger] }))
  check('H11 filename is a path inside the downloads folder', () => {
    assert.equal(readFile('sub/named.txt'), 'file body', 'sub/named.txt')
    assert.equal(d.named?.filename, path.join(downloadsDir, 'sub/named.txt'))
  })
  check('H11 absolute paths, .., reserved and hidden names are refused', () => {
    for (const [name, r] of Object.entries(d.bad)) assert.ok(r.err, `${name}: ${JSON.stringify(r)}`)
  })
  check('H11 conflictAction: uniquify by default, overwrite when asked', () => {
    assert.equal(readFile('dup (1).txt'), 'second', 'the second download did not overwrite the first')
    assert.equal(readFile('dup.txt'), 'third', 'overwrite')
  })
  check('H11 method POST with a body', () => assert.equal(readFile('posted.txt'), 'POST:hello-post'))
  check('H11 saveAs goes through the save flow', () => assert.equal(entry('asked.txt')?.saveAs, true, JSON.stringify(entry('asked.txt'))))
  check('H11 a file type that runs code is flagged like any download', () => {
    assert.equal(entry('tool.command')?.dangerous, true, JSON.stringify(entry('tool.command')))
    assert.equal(d.danger?.danger, 'file', JSON.stringify(d.danger))
  })

  const names = (r) => (Array.isArray(r?.ok) ? r.ok : []).map((x) => path.basename(String(x?.filename ?? '')))
  const h12 = {
    filenameRegex: await search({ filenameRegex: 'dup' }),
    urlRegex: await search({ urlRegex: '/post$' }),
    query: await search({ query: ['DUP'] }),
    queryNot: await search({ query: ['dup', '-(1)'] }),
    startedAfter: await search({ startedAfter: startedMark, filenameRegex: '\\.(txt|command)$' }),
    limit: await search({ limit: 2 }),
    badRegex: await search({ filenameRegex: '(' })
  }
  const all1 = await search({})
  h12.erase = await call('dl', 'downloads', 'erase', { filenameRegex: 'asked' })
  const all2 = await search({})
  // a download in a private window's session (only a session swyr's downloads handle may download: any other would
  // put the system save panel on screen)
  await t.dispatch('window.newIncognito', {})
  const privWin = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'private window')).windows.find((w) => w.incognito)
  // a tab in it (the private session handles downloads once it has one)
  await t.app.evaluate((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [privWin.id, at('/landed')])
  let privTab = -1
  for (let i = 0; i < 40 && privTab < 0; i++) {
    privTab = await t.app.evaluate(({ session }, u) => {
      for (let n = 1; n <= 8; n++) {
        const ses = session.fromPartition(`incognito-${n}`)
        if (!ses.isPersistent() && ses.listenerCount('will-download') > 0) {
          ses.downloadURL(u)
          return n
        }
      }
      return -1
    }, at('/dl/private?body=private'))
    if (privTab < 0) await sleep(250)
  }
  // done once its file is in the downloads folder (a regular window's state does not list private downloads)
  const privFile = () => fs.readdirSync(downloadsDir).some((f) => fs.statSync(path.join(downloadsDir, f)).isFile() && fs.readFileSync(path.join(downloadsDir, f), 'utf8') === 'private')
  let privDone = false
  for (let i = 0; i < 60 && !privDone && privTab >= 0; i++) {
    privDone = privFile()
    if (!privDone) await sleep(250)
  }
  const privSeen = await search({ urlRegex: 'private' })
  console.log('H12', JSON.stringify(Object.fromEntries(Object.entries(h12).map(([k, v]) => [k, v.err ? { err: v.err } : names(v)]))), JSON.stringify({ all1: names(all1), erase: h12.erase, all2: names(all2), privSeen }))
  check('H12 filenameRegex, urlRegex and query filter', () => {
    assert.deepEqual(names(h12.filenameRegex).sort(), ['dup (1).txt', 'dup.txt', 'dup.txt'].sort())
    assert.deepEqual(names(h12.urlRegex), ['posted.txt'])
    assert.equal(names(h12.query).length, 3, 'case-insensitive terms: ' + names(h12.query))
    assert.deepEqual(names(h12.queryNot).sort(), ['dup.txt', 'dup.txt'])
  })
  check('H12 startedAfter and limit', () => {
    assert.deepEqual(names(h12.startedAfter).sort(), ['asked.txt', 'posted.txt', 'tool.command'])
    assert.equal(names(h12.limit).length, 2)
    assert.ok(h12.badRegex.err, JSON.stringify(h12.badRegex))
  })
  check('H12 erase removes only the matches', () => {
    assert.equal(h12.erase.ok?.length, 1, JSON.stringify(h12.erase))
    assert.equal(names(all2).length, names(all1).length - 1, `${names(all1)} -> ${names(all2)}`)
    assert.ok(!names(all2).includes('asked.txt'))
  })
  check('H12 a private window download is never listed', () => {
    assert.ok(privDone, 'precondition: the private window downloaded a file')
    assert.deepEqual(privSeen.ok, [], JSON.stringify(privSeen))
  })

  const sized = await search({ filenameRegex: 'n\\d+\\.bin$', orderBy: ['bytesReceived'] })
  const sizedDesc = await search({ filenameRegex: 'n\\d+\\.bin$', orderBy: ['-totalBytes'] })
  const e1 = (await search({ id: d.n9?.id })).ok?.[0]?.endTime
  await sleep(1200)
  const e2 = (await search({ id: d.n9?.id })).ok?.[0]?.endTime
  console.log('H13', JSON.stringify({ sized: (sized.ok ?? []).map((x) => x.bytesReceived), sizedDesc: (sizedDesc.ok ?? []).map((x) => x.totalBytes), e1, e2 }))
  check('H13 orderBy sorts numbers as numbers', () => {
    assert.deepEqual((sized.ok ?? []).map((x) => x.bytesReceived), [9, 10, 100])
    assert.deepEqual((sizedDesc.ok ?? []).map((x) => x.totalBytes), [100, 10, 9])
  })
  check('H13 endTime stays what it was when the download ended', () => {
    assert.ok(e1, 'an endTime')
    assert.equal(e2, e1)
  })

  // V2: a link inside the downloads folder that leads out of it
  const outside = tmpDir('swyr-gates2-out-')
  const v2Link = path.join(downloadsDir, 'v2link')
  fs.symlinkSync(outside, v2Link)
  const v2 = await dl({ url: at('/dl/v2'), filename: 'v2link/made/v2.txt' })
  await done(v2)
  await sleep(500)
  const v2Outside = fs.readdirSync(outside)
  fs.unlinkSync(v2Link)
  console.log('V2', JSON.stringify({ v2, v2Outside }))
  check('V2 a link inside the downloads folder never lets a download make folders or files outside it', () => {
    assert.ok(v2.err, JSON.stringify(v2))
    assert.deepEqual(v2Outside, [], 'made outside the downloads folder')
  })

  // V4: folders macOS runs or loads as one item, and file types that run or open something
  const v4 = {}
  for (const name of ['v4.app/Contents/MacOS/run', 'v4/x.bundle/y.txt', 'v4.kext/z', 'v4.workflow/w']) v4[name] = await dl({ url: at('/dl/v4'), filename: name })
  const v4types = {}
  for (const ext of ['command', 'terminal', 'webloc', 'inetloc', 'fileloc']) v4types[ext] = (await done(await dl({ url: at('/dl/v4t'), filename: `v4type.${ext}` })))?.danger
  const panel4 = (await t.state()).downloads ?? []
  const v4flagged = Object.fromEntries(Object.keys(v4types).map((ext) => [ext, panel4.find((x) => x.filename === `v4type.${ext}`)?.dangerous]))
  console.log('V4', JSON.stringify({ v4, v4types, v4flagged }))
  check('V4 a filename with an app or other bundle folder is refused; runnable types are flagged', () => {
    for (const [name, r] of Object.entries(v4)) assert.ok(r.err, `${name}: ${JSON.stringify(r)}`)
    for (const ext of Object.keys(v4types)) {
      assert.equal(v4types[ext], 'file', `${ext}: ${v4types[ext]}`)
      assert.equal(v4flagged[ext], true, `${ext} in the downloads list`)
    }
  })

  // V5: a site granted under a wider optional pattern
  await setCookie('http://a.gate2.test/', 'v5cookie')
  const v5Tab = await openTab(at('/v5'))
  await t.dispatch('tab.activate', { id: v5Tab.itemId })
  await sleep(300)
  const v5Want = { origins: ['http://a.gate2.test/*'] }
  const v5Before = await call('optwild', 'cookies', 'get', { url: 'http://a.gate2.test/', name: 'v5cookie' })
  await t.dispatch('extensions.openPopup', { id: exts.optwild.id })
  const v5P = call('optwild', 'permissions', 'request', v5Want)
  await promptFor(exts.optwild.id)
  // answered in the window it shows in, which must be one of the extension's own profile (a private window is open)
  const v5Win = (await t.state()).windows.find((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === exts.optwild.id)
  if (v5Win) await t.app.evaluate((_e, [w, id]) => globalThis.__swyr.dispatchIn(w, 'permission.respond', { allow: true, promptId: id }), [v5Win.id, v5Win.overlay.promptId])
  const v5Granted = await v5P
  await sleep(300)
  const v5Contains = await call('optwild', 'permissions', 'contains', v5Want)
  const v5After = await call('optwild', 'cookies', 'get', { url: 'http://a.gate2.test/', name: 'v5cookie' })
  console.log('V5', JSON.stringify({ v5Before, v5Granted, v5Contains, v5After, v5Window: v5Win && { id: v5Win.id, incognito: v5Win.incognito } }))
  check('V5 a site granted under a wider optional pattern is honoured', () => {
    assert.ok(v5Before.err, 'before the grant: ' + JSON.stringify(v5Before))
    assert.ok(v5Win && !v5Win.incognito, 'asked in a window of its own profile: ' + JSON.stringify(v5Win?.incognito))
    assert.equal(v5Granted.ok, true, JSON.stringify(v5Granted))
    assert.equal(v5Contains.ok, true, JSON.stringify(v5Contains))
    assert.equal(v5After.ok?.value, 'v', JSON.stringify(v5After))
  })

  // X4: a site pattern with a user name in front of the host is refused, never put to the person
  await t.dispatch('extensions.openPopup', { id: exts.optwild.id })
  const x4 = await within(call('optwild', 'permissions', 'request', { origins: ['http://a.gate2.test@b.gate2.test/*'] }), 3000, () => ({ timedOut: true }))
  const x4Prompt = (await t.state()).windows.some((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === exts.optwild.id)
  console.log('X4', JSON.stringify({ x4, x4Prompt }))
  check('X4 permissions.request refuses a site pattern with a user name', () => {
    assert.ok(x4.err && /user name/.test(x4.err), JSON.stringify(x4))
    assert.equal(x4Prompt, false, 'a prompt was shown')
  })

  // Y1: a name that is no permission at all is refused before any prompt
  const y1 = {}
  for (const name of ['constructor', 'toString', '__proto__', 'noSuchPermission']) {
    await t.dispatch('extensions.openPopup', { id: exts.optwild.id })
    y1[name] = await within(call('optwild', 'permissions', 'request', { permissions: [name] }), 3000, () => ({ timedOut: true }))
  }
  const y1Prompt = (await t.state()).windows.some((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === exts.optwild.id)
  console.log('Y1', JSON.stringify({ y1, y1Prompt }))
  check('Y1 permissions.request refuses a name that is no permission, before any prompt', () => {
    for (const [name, r] of Object.entries(y1)) assert.ok(r.err && /Unknown permission/.test(r.err), `${name}: ${JSON.stringify(r)}`)
    assert.equal(y1Prompt, false, 'a prompt was shown')
  })
} finally {
  await A.t.close()
}

// ======================================================================= the second app
// H7: a library handler the cookies gate expects is renamed, as a library update could; H13: a small record cap
console.log('--- H7 H13 a second app')
const logDir = tmpDir('swyr-gates2-log-')
const B = await start({
  SWYR_GATES2_RENAME: 'cookies.getAll=cookies.swyrRenamedGetAll',
  SWYR_ERROR_LOG: '1',
  SWYR_ERROR_LOG_DIR: logDir,
  SWYR_TEST_EXT_DOWNLOAD_CAP: '3',
  SWYR_TEST_EXT_POST_MS: '2000',
  SWYR_TEST_EXT_POST_BYTES: '4000'
}, { require: [path.join(FIX, 'rename-handler.cjs')] })
try {
  const { t, partition, run, load, raw } = B
  await load('cookies2')
  await load('dl')
  const call = (key, ns, fn, ...args) => run(key, 'call', { ns, fn, args })
  await t.app.evaluate(({ session }, p) => session.fromPartition(p).cookies.set({ url: 'http://other.gate2.test/', name: 'h7other', value: 'v' }), partition)
  const getOther = await call('cookies2', 'cookies', 'get', { url: 'http://other.gate2.test/', name: 'h7other' })
  const renamedRaw = await raw('cookies2', 'cookies.swyrRenamedGetAll', [{}])
  const expectedRaw = await raw('cookies2', 'cookies.getAll', [{}])
  await sleep(300)
  let log = ''
  try {
    log = fs.readFileSync(path.join(logDir, 'errors.jsonl'), 'utf8')
  } catch {
    /* no log */
  }
  const gateLines = log.split('\n').filter((l) => l.includes('cookies.getAll'))
  console.log('H7', JSON.stringify({ getOther, renamedRaw, expectedRaw, gateLines }))
  check('H7 the other cookies calls stay gated when one library handler is missing', () => assert.ok(getOther.err, JSON.stringify(getOther)))
  check('H7 the renamed handler is blocked, never run ungated', () => {
    assert.ok(renamedRaw.err, JSON.stringify(renamedRaw).slice(0, 300))
    assert.ok(expectedRaw.err, JSON.stringify(expectedRaw).slice(0, 300))
  })
  check('H7 the missing handler is written to the error log once', () => assert.equal(gateLines.length, 1, log.slice(0, 500)))

  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })
  const ids = []
  for (let i = 0; i < 5; i++) {
    const r = await call('dl', 'downloads', 'download', { url: at(`/dl/cap${i}`), filename: `cap/cap${i}.bin` })
    if (typeof r.ok === 'number') ids.push(r.ok)
    for (let k = 0; k < 40; k++) {
      const s = await call('dl', 'downloads', 'search', { id: r.ok })
      if (s.ok?.[0]?.state === 'complete' || !s.ok?.length) break
      await sleep(200)
    }
  }
  const kept = await call('dl', 'downloads', 'search', { orderBy: ['id'] })
  console.log('H13 cap', JSON.stringify({ ids, kept: (kept.ok ?? []).map((x) => x.id) }))
  check('H13 records are capped, the oldest finished go first', () => assert.deepEqual((kept.ok ?? []).map((x) => x.id), ids.slice(-3)))

  // V3: POST downloads with a malformed file name, an answer that never comes and one over the size limit (this app:
  // 2 s and 4000 bytes); the private copies never stay behind
  const privateCopies = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('swyr-ext-download-')).length
  const copiesBefore = privateCopies()
  const v3Bad = await call('dl', 'downloads', 'download', { url: at('/postbad'), method: 'POST', body: 'x' })
  for (let k = 0; k < 40 && typeof v3Bad.ok === 'number'; k++) {
    const st = await call('dl', 'downloads', 'search', { id: v3Bad.ok })
    if (st.ok?.[0]?.state !== 'in_progress') break
    await sleep(250)
  }
  const v3Slow = await call('dl', 'downloads', 'download', { url: at('/postslow'), method: 'POST', body: 'x' })
  const v3Big = await call('dl', 'downloads', 'download', { url: at('/postbig'), method: 'POST', body: 'x' })
  await sleep(1500)
  const copiesAfter = privateCopies()
  const leftCopies = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('swyr-ext-download-')).map((n) => [n, fs.readdirSync(path.join(os.tmpdir(), n))])
  console.log('V3', JSON.stringify({ v3Bad, v3Slow, v3Big, copiesBefore, copiesAfter, leftCopies }))
  check('V3 POST downloads: a malformed name is no name, a slow or oversized answer is refused, nothing stays behind', () => {
    assert.equal(typeof v3Bad.ok, 'number', 'malformed Content-Disposition: ' + JSON.stringify(v3Bad))
    assert.ok(v3Slow.err, 'no answer: ' + JSON.stringify(v3Slow))
    assert.ok(v3Big.err, 'too large: ' + JSON.stringify(v3Big))
    assert.equal(copiesAfter, copiesBefore, 'private copies left behind')
  })

  // V6: a handler registered after the gates ran (late, or again) under a gated name is gated too
  const late = await t.app.evaluate(({ session }, p) => {
    try {
      const lib = globalThis.__gates2Library()
      const router = lib.ElectronChromeExtensions.fromSession(session.fromPartition(p)).ctx.router
      router.handle('cookies.get', () => ({ late: true }))
      router.handle('webNavigation.swyrLate', () => ({ late: true }))
      // W4: new names in namespaces the gates do not cover as a whole
      router.handle('tabs.swyrLateW4', () => ({ late: true }))
      router.handle('downloads.swyrLateW4', () => ({ late: true }))
      // X3: a late handler held to its permission keeps the options it was registered with
      router.handle('downloads.swyrLateX3', () => ({ late: true }), { allowRemote: true, extensionContext: true })
      const h = router.handlers.get('downloads.swyrLateX3')
      return { x3: { allowRemote: h?.allowRemote, extensionContext: h?.extensionContext } }
    } catch (e) {
      return String(e?.message ?? e)
    }
  }, partition)
  const x3 = late?.x3
  const lateGet = await raw('cookies2', 'cookies.get', [{ url: 'http://other.gate2.test/', name: 'h7other' }])
  const lateNew = await raw('cookies2', 'webNavigation.swyrLate', [])
  console.log('V6', JSON.stringify({ late, lateGet, lateNew }))
  const w4Tabs = await raw('cookies2', 'tabs.swyrLateW4', [])
  const w4Downloads = await raw('cookies2', 'downloads.swyrLateW4', [])
  await sleep(300)
  let w4Log = ''
  try {
    w4Log = fs.readFileSync(path.join(logDir, 'errors.jsonl'), 'utf8')
  } catch {
    /* no log */
  }
  const w4Lines = (n) => w4Log.split('\n').filter((l) => l.includes(n) && l.includes('extension-gate')).length
  console.log('W4', JSON.stringify({ w4Tabs, w4Downloads, tabsLines: w4Lines('tabs.swyrLateW4'), downloadsLines: w4Lines('downloads.swyrLateW4') }))
  // only the handlers this test renamed or registered late are ever reported: none of swyr's own
  const gateNames = w4Log
    .split('\n')
    .filter((l) => l.includes('"extension-gate"'))
    .map((l) => /extension API gate: (\S+)/.exec(JSON.parse(l).message ?? '')?.[1])
  const expectedGate = new Set(['cookies.getAll', 'cookies.swyrRenamedGetAll', 'cookies.get', 'webNavigation.swyrLate', 'tabs.swyrLateW4', 'downloads.swyrLateW4', 'downloads.swyrLateX3'])
  console.log('gate log', JSON.stringify(gateNames))
  check('the gate log names only the handlers this test broke', () => assert.deepEqual(gateNames.filter((n) => !expectedGate.has(n)), [], JSON.stringify(gateNames)))
  check('W4 a new handler registered after the gates is logged once and held to its namespace permission', () => {
    assert.ok(w4Downloads.err, 'downloads.* without the downloads permission: ' + JSON.stringify(w4Downloads))
    assert.deepEqual(w4Tabs.ok, { late: true }, 'tabs.* needs no permission: ' + JSON.stringify(w4Tabs))
    assert.equal(w4Lines('tabs.swyrLateW4'), 1, 'tabs line')
    assert.equal(w4Lines('downloads.swyrLateW4'), 1, 'downloads line')
  })
  check('X3 a late handler held to its permission keeps its registration options', () => {
    assert.deepEqual(x3, { allowRemote: true, extensionContext: true }, JSON.stringify(late))
  })
  check('V6 a handler registered after the gates is never run ungated', () => {
    assert.ok(late && typeof late === 'object', 'registered late: ' + JSON.stringify(late))
    assert.ok(lateGet.err, JSON.stringify(lateGet))
    assert.ok(lateNew.err, JSON.stringify(lateNew))
  })
} finally {
  await B.t.close()
  server.close()
  server2.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-gates2-e2e: all passed')
