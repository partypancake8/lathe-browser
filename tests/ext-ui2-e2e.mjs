// Extension popup, side panel and messaging faults found by installing store extensions, headless, with local fixture
// extensions only (tests/fixtures/ext-ui2: worker, which sets itself up in runtime.onInstalled and draws its popup in
// a closed shadow root; panel, whose side panel opens on its toolbar button and closes itself) and a local server:
//   U1 runtime.onInstalled fires once after an install with reason "install", reaches every listener, and fires again
//      only for another version (reason "update" with the previous version), never for off and on (bug 440)
//   U2 windows.getCurrent / getLastFocused / getAll / get with populate list the window's tabs as they are now, so
//      the worker learns the tab in front and its popup gets an answer about it (bug 441)
//   U3 runtime.lastError reaches callbacks of the engine's messaging calls in workers and pages ("The message port
//      closed before a response was received.", "Could not establish connection. Receiving end does not exist."),
//      and the engine logs no "Unchecked runtime.lastError" for a callback that read it (bug 442)
//   U4 the extension finder sees a popup drawn inside a closed shadow root as drawn, not empty (bug 443)
//   U5 a side panel that opens on the toolbar button and closes itself at once is opened by swyr, and the finder
//      reports it as opened and closed by itself, not as a panel that never opened (bug 444)
//   U6 tabs.get, update, reload, remove, goBack and goForward with an id that is no tab fail as in Chrome ("No tab with
//      id: N." as runtime.lastError or a rejected promise), never { id: -1 }; a private window's tab is reported exactly
//      like an unknown id (bug 445)
//   U7 windows getters with populate give the same tabs, with the same details, as tabs.query({ windowId }) (bug 446)
//   U8 runtime.onStartup fires once per extension per browser start, never on install, turning on or an update in the
//      run; a relaunch fires no onInstalled, and a relaunch with another version fires "update" with the version
//      before (bugs 447, 448)
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext-ui2-e2e', 8)

const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

// the finder's helpers (qa/find/extensions-lib.mjs); missing ones fail their checks
const lib = await import('../qa/find/extensions-lib.mjs').catch(() => ({}))

// ----- the local server: a web page, and the reports of the fixture extension
const reports = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/report') {
    let v
    try {
      v = JSON.parse(u.searchParams.get('v') ?? 'null')
    } catch {
      v = u.searchParams.get('v')
    }
    reports.push({ k: u.searchParams.get('k'), v, at: Date.now() })
    res.writeHead(204, { 'access-control-allow-origin': '*' })
    res.end()
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>ext-ui2 page</title><p>a web page</p>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${server.address().port}`
const got = (k) => reports.filter((r) => r.k === k)
const waitReport = async (k, n = 1, ms = 10000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (got(k).length >= n) return got(k)
    await sleep(100)
  }
  return got(k)
}

// ----- the fixtures, copied with the server's address
const work = tmpDir('swyr-ext-ui2-')
const copy = (name, version) => {
  const from = path.join(repo, 'tests/fixtures/ext-ui2', name)
  const to = path.join(work, name)
  fs.mkdirSync(to, { recursive: true })
  for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(to, f))
  fs.writeFileSync(path.join(to, 'config.js'), `self.REPORT = ${JSON.stringify(BASE)}\n`)
  if (version) {
    const m = JSON.parse(fs.readFileSync(path.join(to, 'manifest.json'), 'utf8'))
    fs.writeFileSync(path.join(to, 'manifest.json'), JSON.stringify({ ...m, version }, null, 2))
  }
  return to
}
const workerDir = copy('worker')
const panelDir = copy('panel')

const t = await launch()
try {
  await t.waitFor((s) => s.windows?.length > 0, 'a window')
  // every console line of every page and worker, from now on
  await t.app.evaluate(({ app, webContents, session }) => {
    const p = (globalThis.__ui2 = { console: [], loads: [], destroyed: [] })
    const watch = (wc) => {
      const id = wc.id
      wc.on('console-message', (ev) => p.console.push({ where: wc.isDestroyed() ? '' : wc.getURL(), message: String(ev.message) }))
      wc.on('did-finish-load', () => p.loads.push({ wc: id, url: wc.isDestroyed() ? '' : wc.getURL(), ok: true, at: Date.now() }))
      wc.once('destroyed', () => p.destroyed.push({ wc: id, at: Date.now() }))
    }
    for (const wc of webContents.getAllWebContents()) watch(wc)
    app.on('web-contents-created', (_e, wc) => watch(wc))
    const seen = new WeakSet()
    globalThis.__ui2Session = (ses) => {
      if (seen.has(ses)) return
      seen.add(ses)
      ses.serviceWorkers.on('console-message', (_e, d) => p.console.push({ where: 'worker ' + (d.sourceUrl ?? ''), message: String(d.message) }))
    }
    globalThis.__ui2Session(session.defaultSession)
    for (const wc of webContents.getAllWebContents()) globalThis.__ui2Session(wc.session)
  })
  const consoleLines = () => t.app.evaluate(() => globalThis.__ui2.console.slice())
  const probe = () => t.app.evaluate(() => JSON.parse(JSON.stringify(globalThis.__ui2)))

  // the web tab in front
  const webItem = await t.dispatch('tab.new', { url: `${BASE}/page` })
  await t.waitFor((s) => s.items.some((i) => i.id === webItem && i.url?.startsWith(BASE)), 'the web page')
  await sleep(500)

  const W = await t.dispatch('extensions.loadUnpacked', { path: workerDir })
  const wid = W.id
  await t.app.evaluate(({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) globalThis.__ui2Session(wc.session)
  })

  await check('U1 runtime.onInstalled fires once after an install, to every listener, with reason "install"', async () => {
    const r = await waitReport('installed')
    assert.equal(r.length, 1, JSON.stringify(reports))
    assert.deepEqual(r[0].v, { reason: 'install' })
    assert.equal((await waitReport('installed-second-listener')).length, 1, 'the second listener heard it too')
  })

  const webTabIds = () => t.app.evaluate(({ webContents }, base) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(base)).map((w) => w.id), BASE)
  await check('U1 U2 the worker set itself up on install and learned the tab in front', async () => {
    const r = await waitReport('selected')
    assert.equal(r.length, 1, JSON.stringify(reports))
    assert.equal(typeof r[0].v, 'number', 'the tab in front: ' + JSON.stringify(r[0].v))
    const ids = await webTabIds()
    assert.ok(ids.includes(r[0].v), `the web tab (${ids}) is the one in front: ${r[0].v}`)
  })

  let popupWc = null
  await check('U1 U2 the popup gets an answer about the tab in front', async () => {
    assert.equal(await t.dispatch('extensions.openPopup', { id: wid }), true)
    const r = await waitReport('popup-selected')
    popupWc = await t.app.evaluate(({ webContents }, id) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/popup.html`)?.id ?? null, wid)
    assert.ok(popupWc, 'the popup is open')
    assert.equal(r.length, 1, JSON.stringify(reports))
    assert.equal(typeof r[0].v?.tabId, 'number', JSON.stringify(r[0].v))
  })

  await check('U2 windows getters with populate list the tabs the window has now', async () => {
    assert.ok(popupWc, 'no popup')
    const r = await t.app.evaluate(
      ({ webContents }, id) =>
        webContents.fromId(id).executeJavaScript(
          `(async () => {
            const tabsOf = (w) => (w && Array.isArray(w.tabs) ? w.tabs.map((x) => [x.id, x.active]) : null)
            const cur = await chrome.windows.getCurrent({ populate: true })
            return {
              current: tabsOf(cur),
              lastFocused: tabsOf(await chrome.windows.getLastFocused({ populate: true })),
              byId: tabsOf(await chrome.windows.get(cur.id, { populate: true })),
              all: (await chrome.windows.getAll({ populate: true })).map(tabsOf)
            }
          })()`,
          true
        ),
      popupWc
    )
    const ids = await webTabIds()
    for (const k of ['current', 'lastFocused', 'byId']) assert.ok(r[k]?.some(([id, active]) => ids.includes(id) && active), `${k}: ${JSON.stringify(r[k])} (web tab ${ids})`)
    assert.ok(r.all.some((tabs) => tabs?.some(([id]) => ids.includes(id))), 'getAll: ' + JSON.stringify(r.all))
  })

  await check('U3 runtime.lastError reaches the callbacks of messages nobody answers', async () => {
    const closed = await waitReport('worker-port-closed')
    assert.equal(closed[0]?.v, 'The message port closed before a response was received.', JSON.stringify(closed))
    const none = await waitReport('worker-no-receiver')
    assert.equal(none[0]?.v, 'Could not establish connection. Receiving end does not exist.', JSON.stringify(none))
    await sleep(500)
    // the engine logs a worker's unchecked errors without a source: every worker line counts
    const unchecked = (await consoleLines()).filter((l) => /Unchecked runtime\.lastError/.test(l.message) && (l.where.includes(wid) || l.where.startsWith('worker')))
    assert.deepEqual(unchecked, [], 'logged as unchecked although the callback read it')
  })

  await check('U3 runtime.lastError reaches a callback in an extension page', async () => {
    assert.ok(popupWc, 'no popup')
    const r = await t.app.evaluate(
      ({ webContents }, id) =>
        webContents
          .fromId(id)
          .executeJavaScript(
            `new Promise((res) => chrome.runtime.sendMessage({ q: 'unknown' }, () => res(chrome.runtime.lastError ? chrome.runtime.lastError.message : null)))`,
            true
          ),
      popupWc
    )
    assert.equal(r, 'The message port closed before a response was received.')
  })

  await check('U4 the finder sees a popup drawn in a closed shadow root', async () => {
    assert.equal(typeof lib.pageMetricsJs, 'function', 'the finder has no page metric that sees closed shadow roots')
    const m = await t.app.evaluate(({ webContents }, [id, js]) => webContents.fromId(id).executeJavaScript(js, true), [popupWc, lib.pageMetricsJs()])
    assert.ok(m.shadowRoots >= 1, JSON.stringify(m))
    assert.ok(m.text >= 'tab 1'.length, JSON.stringify(m))
  })

  // ----- U6 U7 from an extension page in a tab (it keeps working while another window has focus)
  const inPage = (wcId, js) => t.app.evaluate(({ webContents }, [id, code]) => webContents.fromId(id).executeJavaScript(code, true), [wcId, js])
  // opened by the extension itself (tabs.create from its popup); turning the extension off closes it
  const openExtPage = async (popup) => {
    if (!popup) return null
    await t.app.evaluate(({ webContents }, id) => webContents.fromId(id).executeJavaScript(`chrome.tabs.create({ url: 'popup.html', active: false }).then(() => true)`, true), popup).catch(() => undefined)
    for (let i = 0; i < 50; i++) {
      await sleep(200)
      const found = await t.app.evaluate(({ webContents }, [id, p]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.id !== p && w.getURL() === `chrome-extension://${id}/popup.html`)?.id ?? null, [wid, popup])
      if (found) return found
    }
    return null
  }
  let pageWc = await openExtPage(popupWc)
  const unknownCalls = (id) => `(async () => {
    const id = ${JSON.stringify(id)}
    const failed = async (f) => { try { const r = await f(); return { result: r === undefined ? 'undefined' : r } } catch (e) { return { error: e.message } } }
    const viaCallback = await new Promise((res) => chrome.tabs.get(id, (tab) => res({ tab: tab === undefined ? 'undefined' : tab, error: chrome.runtime.lastError ? chrome.runtime.lastError.message : null })))
    return {
      viaCallback,
      get: await failed(() => chrome.tabs.get(id)),
      update: await failed(() => chrome.tabs.update(id, { muted: true })),
      reload: await failed(() => chrome.tabs.reload(id)),
      remove: await failed(() => chrome.tabs.remove(id)),
      removeList: await failed(() => chrome.tabs.remove([id])),
      goBack: await failed(() => chrome.tabs.goBack(id)),
      goForward: await failed(() => chrome.tabs.goForward(id))
    }
  })()`
  const expectNoTab = (r, id) => {
    const msg = `No tab with id: ${id}.`
    assert.deepEqual(r.viaCallback, { tab: 'undefined', error: msg }, 'callback: ' + JSON.stringify(r.viaCallback))
    for (const k of ['get', 'update', 'reload', 'remove', 'removeList', 'goBack', 'goForward']) assert.deepEqual(r[k], { error: msg }, `${k}: ${JSON.stringify(r[k])}`)
  }
  await check('U6 tab calls with an id that is no tab fail with "No tab with id"', async () => {
    assert.ok(pageWc, 'the extension page tab')
    expectNoTab(await inPage(pageWc, unknownCalls(987654)), 987654)
  })
  await check('U6 a tab that exists still answers', async () => {
    const ids = await webTabIds()
    const r = await inPage(pageWc, `chrome.tabs.get(${ids[0]}).then((x) => x.id)`)
    assert.equal(r, ids[0])
  })
  await check('U7 windows getters with populate give the tabs tabs.query gives for the window', async () => {
    const r = await inPage(
      pageWc,
      `(async () => {
        const w = await chrome.windows.getCurrent({ populate: true })
        const q = await chrome.tabs.query({ windowId: w.id })
        const byId = await chrome.windows.get(w.id, { populate: true })
        return { populated: w.tabs, byId: byId.tabs, query: q }
      })()`
    )
    assert.ok(r.query.length >= 2, JSON.stringify(r.query))
    assert.deepEqual(r.populated, r.query)
    assert.deepEqual(r.byId, r.query)
  })

  await check('U1 turning the extension off and on fires nothing; another version fires "update"', async () => {
    if (popupWc) await t.app.evaluate(({ webContents, BrowserWindow }, id) => BrowserWindow.fromWebContents(webContents.fromId(id))?.close(), popupWc).catch(() => undefined)
    assert.equal(await t.dispatch('extensions.toggle', { id: wid, enabled: false }), true)
    assert.equal(await t.dispatch('extensions.toggle', { id: wid, enabled: true }), true)
    await sleep(2500)
    assert.equal(got('installed').length, 1, 'off and on: ' + JSON.stringify(got('installed')))
    // the same folder with a new version, loaded again
    const m = JSON.parse(fs.readFileSync(path.join(workerDir, 'manifest.json'), 'utf8'))
    fs.writeFileSync(path.join(workerDir, 'manifest.json'), JSON.stringify({ ...m, version: '1.1' }, null, 2))
    assert.equal(await t.dispatch('extensions.toggle', { id: wid, enabled: false }), true)
    assert.equal(await t.dispatch('extensions.toggle', { id: wid, enabled: true }), true)
    const r = await waitReport('installed', 2)
    assert.equal(r.length, 2, JSON.stringify(r))
    assert.deepEqual(r[1].v, { reason: 'update', previousVersion: '1.0' })
  })

  // ----- the side panel that closes itself
  const P = await t.dispatch('extensions.loadUnpacked', { path: panelDir })
  const pid = P.id
  await sleep(2000)
  await t.dispatch('tab.activate', { id: webItem }).catch(() => undefined)
  await check('U5 the toolbar button opens the side panel, which closes itself and opens its tab', async () => {
    const clickedAt = Date.now()
    assert.equal(await t.dispatch('extensions.openPopup', { id: pid }), true)
    const panelUrl = `chrome-extension://${pid}/panel.html`
    const welcome = `chrome-extension://${pid}/welcome.html`
    const t0 = Date.now()
    let p = await probe()
    while (Date.now() - t0 < 8000 && !p.loads.some((l) => l.url === welcome)) {
      await sleep(200)
      p = await probe()
    }
    const load = p.loads.find((l) => l.url === panelUrl && l.at >= clickedAt)
    assert.ok(load, 'the panel page loaded')
    assert.ok(p.destroyed.some((d) => d.wc === load.wc && d.at >= load.at), 'the panel closed itself')
    assert.ok(p.loads.some((l) => l.url === welcome), 'its tab opened')
    await sleep(500)
    assert.equal((await t.state()).windows[0]?.sidePanel ?? null, null, 'no panel left open')
    assert.equal(typeof lib.closedItself, 'function', 'the finder cannot tell a panel that closed itself from one that never opened')
    const seen = lib.closedItself(p, panelUrl, clickedAt)
    assert.ok(seen && seen.url === panelUrl, JSON.stringify(seen))
    // a page that loaded before the click does not count
    assert.equal(lib.closedItself(p, panelUrl, Date.now() + 1000), null)
  })
  // last in this run: the private window leaves the window commands act on in doubt
  await check('U6 a private window\'s tab is reported exactly like an unknown id', async () => {
    await t.dispatch('tab.activate', { id: webItem }).catch(() => undefined)
    assert.equal(await t.dispatch('extensions.openPopup', { id: wid }), true)
    let popup = null
    for (let i = 0; i < 50 && !popup; i++) {
      await sleep(200)
      popup = await t.app.evaluate(({ webContents, BrowserWindow }, id) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/popup.html` && BrowserWindow.fromWebContents(w)?.webContents === w)?.id ?? null, wid)
    }
    pageWc = await openExtPage(popup)
    assert.ok(pageWc, 'the extension page tab')
    const privWin = await t.dispatch('window.newIncognito', {})
    await sleep(500)
    await t.app.evaluate((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url }), [privWin, `${BASE}/private`])
    let privTab = null
    for (let i = 0; i < 50 && !privTab; i++) {
      await sleep(200)
      privTab = await t.app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)?.id ?? null, `${BASE}/private`)
    }
    try {
      assert.ok(privTab, 'a tab in the private window')
      expectNoTab(await inPage(pageWc, unknownCalls(privTab)), privTab)
    } finally {
      await t.app.evaluate((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close', {}), privWin).catch(() => undefined)
      await sleep(500)
    }
  })
  if (pageWc) await inPage(pageWc, 'chrome.tabs.getCurrent().then((x) => chrome.tabs.remove(x.id))').catch(() => undefined)
  await check('U8 no runtime.onStartup in the run that installed, turned on and updated the extension', async () => {
    assert.equal(got('startup-missing').length, 0, 'the worker has no runtime.onStartup')
    assert.equal(got('startup').length, 0, JSON.stringify(got('startup')))
  })
} catch (err) {
  failures.push(`setup: ${err.message.split('\n')[0]}`)
  console.log('FAIL setup -', err.message.split('\n')[0])
}

// ----- U8 relaunches on the same profile
const relaunch = async (label, fn) => {
  const t2 = await launch({ userData: t.userData })
  try {
    await t2.waitFor((s) => s.windows?.length > 0, 'a window')
    await fn(t2)
  } catch (err) {
    failures.push(`${label} setup: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, 'setup -', err.message.split('\n')[0])
  } finally {
    await t2.close({ keepProfile: true })
  }
}
try {
  await t.close({ keepProfile: true })
  const installedBefore = got('installed').length
  await relaunch('U8 relaunch', async () => {
    await check('U8 a relaunch fires runtime.onStartup once and no runtime.onInstalled', async () => {
      const r = await waitReport('startup', 1, 15000)
      await sleep(3000)
      assert.equal(got('startup').length, 1, JSON.stringify(got('startup')))
      assert.equal(r[0].v, 0, 'onStartup listeners get no arguments')
      assert.equal(got('installed').length, installedBefore, 'onInstalled: ' + JSON.stringify(got('installed').slice(installedBefore)))
    })
  })
  // another version while swyr was closed
  const m = JSON.parse(fs.readFileSync(path.join(workerDir, 'manifest.json'), 'utf8'))
  fs.writeFileSync(path.join(workerDir, 'manifest.json'), JSON.stringify({ ...m, version: '1.2' }, null, 2))
  await relaunch('U8 relaunch with another version', async () => {
    await check('U8 another version found at a relaunch fires "update" with the version before', async () => {
      const r = await waitReport('installed', installedBefore + 1, 15000)
      await sleep(2000)
      assert.equal(r.length, installedBefore + 1, JSON.stringify(r))
      assert.deepEqual(r.at(-1).v, { reason: 'update', previousVersion: '1.1' })
    })
  })
} finally {
  // removes the profile the first launch made
  await t.close()
  server.close()
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-ui2-e2e: all passed')
