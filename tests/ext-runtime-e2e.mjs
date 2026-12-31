// Extension runtime faults found by installing popular store extensions, headless, with local fixture extensions only:
//   C1 an offscreen document that asks for media devices, and an extension that asks about its views
//      (runtime.getContexts, extension.getViews, runtime.getBackgroundPage) from its worker, popup, options page,
//      side panel and a tab of its own while every kind of extension surface is open: swyr's main process survives
//      and the answers are sane; and quitting with a Manifest V3 extension on ends swyr without a crash (bug 220)
//   C2 exactly one service worker runs after an install that lands while the launch load is still registering, after
//      two loads back to back, after off and on, after an update and after a relaunch (bug 221)
//   C3 the worker's own API calls keep working ("No SW" in an untracked second worker), pages reach the worker after a
//      fresh install, and a message wakes a stopped worker (bug 222)
//   C4 the popup's requests to the worker get answers right after an install (bug 222)
//   C5 turning an extension off or removing it closes its own pages (tabs, popup, options); a web tab stays (bug 223)
//   C6 turning an extension off stops its worker promptly, also with a port open to it (bug 224)
//   C7 settings writes re-read the current list (a concurrent change is never dropped), and a store extension never
//      gets file access by being turned off and on (bug 225)
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext-runtime-e2e', 6)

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

const FIXTURE = path.join(repo, 'tests/fixtures/ext-runtime')
const work = tmpDir('swyr-ext-runtime-')
const copyTo = (from, to, patch = {}) => {
  fs.mkdirSync(to, { recursive: true })
  for (const f of fs.readdirSync(from, { withFileTypes: true })) if (f.isFile()) fs.copyFileSync(path.join(from, f.name), path.join(to, f.name))
  const m = JSON.parse(fs.readFileSync(path.join(from, 'manifest.json'), 'utf8'))
  fs.writeFileSync(path.join(to, 'manifest.json'), JSON.stringify({ ...m, ...patch }, null, 2))
  return to
}
const newKey = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' })
const idOf = (der) => [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')

// ----- main-process helpers (run through the test hook's app.evaluate)
const partitionOf = (s) => {
  const profile = s.profiles.find((p) => !p.incognito)
  return { profile, part: profile.partition || `persist:profile-${profile.id}` }
}
const running = (t, part, id) =>
  t.app.evaluate(({ session }, [p, e]) => {
    const all = session.fromPartition(p).serviceWorkers.getAllRunning()
    return Object.keys(all).filter((v) => String(all[v].scope).startsWith(`chrome-extension://${e}/`)).map(Number).sort((a, b) => a - b)
  }, [part, id])
const settled = async (t, part, id, want, ms = 6000) => {
  const t0 = Date.now()
  let last = []
  while (Date.now() - t0 < ms) {
    last = await running(t, part, id)
    if (last.length === want) {
      // still the same a moment later
      await sleep(1200)
      last = await running(t, part, id)
      if (last.length === want) return last
    }
    await sleep(250)
  }
  return last
}
const load = (t, part, dir) => t.app.evaluate(async ({ session }, [p, d]) => (await session.fromPartition(p).extensions.loadExtension(d)).id, [part, dir])
/** every worker console line the fixture prints about its own API calls, from now on */
const watchWorkerLines = (t, part) =>
  t.app.evaluate(({ session }, p) => {
    globalThis.__workerLines = []
    session.fromPartition(p).serviceWorkers.on('console-message', (_e, d) => {
      if (/swyr-runtime-worker/.test(d.message)) globalThis.__workerLines.push({ version: d.versionId, url: d.sourceUrl ?? '', message: d.message })
    })
  }, part)
const workerLines = (t) => t.app.evaluate(() => globalThis.__workerLines)
/** a hidden extension page to message the worker from (as a person's open extension page would) */
const driver = async (t, part, id) => {
  await t.app.evaluate(async ({ session, BrowserWindow }, [p, e]) => {
    const win = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
    await win.loadURL(`chrome-extension://${e}/page.html`)
    globalThis.__drivers = { ...(globalThis.__drivers ?? {}), [e]: win }
  }, [part, id])
  return (js) => t.app.evaluate((_e, [e, j]) => globalThis.__drivers[e].webContents.executeJavaScript(j, true), [id, js])
}
const ask = (type) => `new Promise((r) => chrome.runtime.sendMessage({ type: ${JSON.stringify(type)} }, (x) => r(chrome.runtime.lastError ? 'error: ' + chrome.runtime.lastError.message : x)))`
/** the extension pages open now (by address), with the kind of contents each is in */
const pagesOf = (t, id) =>
  t.app.evaluate(({ webContents }, e) =>
    webContents
      .getAllWebContents()
      .filter((w) => !w.isDestroyed() && w.getURL().startsWith(`chrome-extension://${e}/`) && !w.getURL().endsWith('/manifest.json') && w.getType() !== 'remote' && w.getType() !== 'backgroundPage')
      .map((w) => w.getURL().replace(`chrome-extension://${e}/`, '')), id)
const inPage = (t, url, js) =>
  t.app.evaluate(async ({ webContents }, [u, j]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading())
    return wc ? wc.executeJavaScript(j, true) : null
  }, [url, js])
const waitPage = async (t, url, ms = 10000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const ok = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading()), url)
    if (ok) return true
    await sleep(200)
  }
  return false
}
/** stops an extension's worker the way the engine does when it goes idle */
const stopWorker = (t, part, id) =>
  t.app.evaluate(async ({ session, WebContentsView }, [p, e]) => {
    const ses = session.fromPartition(p)
    const v = new WebContentsView({ webPreferences: { session: ses, sandbox: true, javascript: false } })
    const d = v.webContents.debugger
    d.attach('1.3')
    try {
      await d.sendCommand('ServiceWorker.enable')
      const all = ses.serviceWorkers.getAllRunning()
      for (const k of Object.keys(all)) if (String(all[k].scope).startsWith(`chrome-extension://${e}/`)) await d.sendCommand('ServiceWorker.stopWorker', { versionId: String(k) })
    } finally {
      d.detach()
      v.webContents.close()
    }
  }, [part, id])

// ----- the profile: a store extension S (this fixture, signed with a key) and a store file page extension F, both
// unpacked where the store library keeps its installs before swyr starts, as an install the store finished
const userData = tmpDir('swyr-ext-runtime-ud-')
let t = await launch({ userData })
const profileId = partitionOf(await t.waitFor((s) => s.windows?.length === 1, 'first window')).profile.id
await t.close()
const sKey = newKey()
const S = idOf(sKey)
const fKey = newKey()
const F = idOf(fKey)
const storeDir = path.join(userData, 'extensions', profileId)
const sDir = copyTo(FIXTURE, path.join(storeDir, S, '1.0_0'), { key: sKey.toString('base64') })
const fDir = copyTo(path.join(FIXTURE, 'file-reader'), path.join(storeDir, F, '1.0_0'), { key: fKey.toString('base64') })
// their records, as an install saves them: without one a start does not load them
const stateFile = path.join(userData, 'state.json')
const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
saved.settings.extensions = [[S, sDir], [F, fDir]].map(([id, dir]) => ({ id, path: dir, enabled: true, profileId, source: 'store', version: '1.0' }))
fs.writeFileSync(stateFile, JSON.stringify(saved))
const filePage = path.join(work, 'local.html')
fs.writeFileSync(filePage, '<!doctype html><title>local</title><p>a local file</p>')
const fileUrl = 'file://' + filePage

// unpacked extensions: U (this fixture, from a folder of its own) and O (a second one with no worker)
const uDir = copyTo(FIXTURE, path.join(work, 'unpacked'))
const oDir = copyTo(path.join(FIXTURE, 'other'), path.join(work, 'other'))

t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
let U = ''
try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const { part } = partitionOf(s0)
  await watchWorkerLines(t, part)
  // the finder's install: the package was there at launch and is loaded again right away (the launch load is still
  // registering its worker)
  const again = await load(t, part, sDir)
  assert.equal(again, S)

  await check('C2 one worker after an install that lands while the launch load registers its worker', async () => {
    const v = await settled(t, part, S, 1)
    assert.equal(v.length, 1, 'running versions: ' + JSON.stringify(v))
  })

  const drv = await driver(t, part, S)
  await check('C3 a page reaches the worker right after the install', async () => {
    const r = await drv(ask('ping'))
    assert.equal(r?.pong, true, JSON.stringify(r))
  })
  await check('C3 every worker that ran kept its own API calls working (no "No SW")', async () => {
    await sleep(3800)
    const lines = (await workerLines(t)).filter((l) => l.url.startsWith(`chrome-extension://${S}/`))
    assert.ok(lines.length >= 1, 'no worker reported: ' + JSON.stringify(lines))
    const bad = lines.filter((l) => !/ ok$/.test(l.message))
    assert.deepEqual(bad, [], 'workers whose calls failed')
  })
  await check('C3 a message wakes a stopped worker', async () => {
    const first = await drv(ask('ping'))
    await stopWorker(t, part, S)
    assert.deepEqual(await settled(t, part, S, 0, 4000), [], 'the worker stopped')
    const r = await drv(ask('ping'))
    assert.equal(r?.pong, true, JSON.stringify(r))
    assert.notEqual(r.started, first?.started, 'a new worker answered')
    assert.equal((await settled(t, part, S, 1)).length, 1)
  })

  // a web tab for the popup to belong to (and that must outlive the extension's own pages)
  const webTab = await t.dispatch('tab.new', { url: 'about:blank' })
  await sleep(500)
  await check('C4 the popup gets answers from the worker right after an install', async () => {
    assert.equal(await t.dispatch('extensions.openPopup', { id: S }), true)
    const url = `chrome-extension://${S}/popup.html`
    assert.ok(await waitPage(t, url), 'the popup loaded')
    const r = await inPage(t, url, `Promise.all([ping('ping'), ping('ping-later'), portPing()])`)
    assert.equal(r?.[0]?.pong, true, JSON.stringify(r))
    assert.equal(r?.[1]?.later, true, JSON.stringify(r))
    assert.equal(r?.[2]?.pong, true, JSON.stringify(r))
  })

  await check('C2 two loads back to back leave one worker', async () => {
    const ids = await t.app.evaluate(async ({ session }, [p, d]) => {
      const x = session.fromPartition(p).extensions
      const a = await x.loadExtension(d)
      const b = await x.loadExtension(d)
      return [a.id, b.id]
    }, [part, uDir])
    U = ids[0]
    assert.equal(ids[1], U)
    const v = await settled(t, part, U, 1)
    assert.equal(v.length, 1, 'running versions: ' + JSON.stringify(v))
  })

  await check('C7 a store extension turned off and on gets no file access (as at launch)', async () => {
    const injected = async () => {
      const id = await t.dispatch('tab.new', { url: fileUrl })
      assert.ok(await waitPage(t, fileUrl), 'the local page loaded')
      await sleep(400)
      const v = await inPage(t, fileUrl, `document.documentElement.dataset.swyrFileReader ?? 'no'`)
      await t.dispatch('tab.close', { id })
      await sleep(300)
      return v
    }
    assert.equal(await injected(), 'no', 'at launch')
    assert.equal(await t.dispatch('extensions.toggle', { id: F, enabled: false }), true)
    assert.equal(await t.dispatch('extensions.toggle', { id: F, enabled: true }), true)
    assert.equal(await injected(), 'no', 'after off and on')
  })

  await check('C7 a settings change made while another extension loads is kept', async () => {
    const O = await t.dispatch('extensions.loadUnpacked', { path: oDir })
    assert.match(O?.id ?? '', /^[a-p]{32}$/)
    assert.equal(await t.dispatch('extensions.toggle', { id: O.id, enabled: false }), true)
    // O turned on (it awaits the load) while F is turned off
    await t.app.evaluate((_e, [o, f]) => Promise.all([globalThis.__swyr.dispatch('extensions.toggle', { id: o, enabled: true }), globalThis.__swyr.dispatch('extensions.toggle', { id: f, enabled: false })]), [O.id, F])
    let s = await t.state()
    const rec = (id) => (s.settings.extensions ?? []).find((x) => x.id === id)
    assert.equal(rec(F)?.enabled, false, 'F stays off: ' + JSON.stringify(rec(F)))
    assert.equal(rec(O.id)?.enabled, true, 'O is on: ' + JSON.stringify(rec(O.id)))
    // O removed (it awaits the uninstall) while F is turned on again
    await t.app.evaluate((_e, [o, f]) => Promise.all([globalThis.__swyr.dispatch('extensions.remove', { id: o }), globalThis.__swyr.dispatch('extensions.toggle', { id: f, enabled: true })]), [O.id, F])
    s = await t.state()
    assert.equal(rec(O.id), undefined, 'O stays removed: ' + JSON.stringify(rec(O.id)))
    assert.equal(rec(F)?.enabled, true, 'F is on: ' + JSON.stringify(rec(F)))
  })

  await check('C2 one worker after off and on', async () => {
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: false }), true)
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: true }), true)
    const w = await driver(t, part, S)
    assert.equal((await w(ask('ping')))?.pong, true)
    const v = await settled(t, part, S, 1)
    assert.equal(v.length, 1, 'running versions: ' + JSON.stringify(v))
  })

  await check('C2 one worker after an update', async () => {
    const next = copyTo(FIXTURE, path.join(storeDir, S, '1.1_0'), { key: sKey.toString('base64'), version: '1.1' })
    assert.equal(await load(t, part, next), S)
    const v = await settled(t, part, S, 1)
    assert.equal(v.length, 1, 'running versions: ' + JSON.stringify(v))
    const s = await t.state()
    assert.equal(s.extensions.find((e) => e.id === S)?.version, '1.1')
  })

  await check('C6 turning an extension off stops its worker within 2 s, also with a port open to it', async () => {
    const w = await driver(t, part, S)
    assert.equal(await w('holdPort()'), true)
    assert.equal((await w(ask('ping')))?.pong, true)
    assert.equal((await running(t, part, S)).length, 1)
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: false }), true)
    const t0 = Date.now()
    let v = await running(t, part, S)
    while (v.length && Date.now() - t0 < 2000) {
      await sleep(100)
      v = await running(t, part, S)
    }
    assert.deepEqual(v, [], 'running versions 2 s after off')
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: true }), true)
  })

  await check('C5 turning an extension off closes its own pages (tabs, options, popup); a web tab stays', async () => {
    const w = await driver(t, part, S)
    assert.equal((await w(ask('open-tab')))?.id > 0, true, 'the extension opened a tab of its own')
    const opt = await t.dispatch('extensions.openOptions', { id: S })
    assert.ok(typeof opt === 'string', 'options tab: ' + JSON.stringify(opt))
    assert.ok(await waitPage(t, `chrome-extension://${S}/options.html`), 'the options page loaded')
    await t.dispatch('tab.activate', { id: webTab })
    assert.equal(await t.dispatch('extensions.openPopup', { id: S }), true)
    await waitPage(t, `chrome-extension://${S}/popup.html`, 3000)
    const open = await pagesOf(t, S)
    assert.ok(open.includes('options.html') && open.filter((x) => x === 'page.html').length >= 2, 'open: ' + JSON.stringify(open))
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: false }), true)
    await sleep(800)
    assert.deepEqual(await pagesOf(t, S), [], 'its pages closed (were ' + JSON.stringify(open) + ')')
    const s = await t.state()
    assert.ok(s.items.some((i) => i.id === webTab), 'the web tab is still there')
  })

  await check('C5 removing an extension closes its own pages', async () => {
    assert.equal(await t.dispatch('extensions.toggle', { id: S, enabled: true }), true)
    const w = await driver(t, part, S)
    assert.equal((await w(ask('open-tab')))?.id > 0, true)
    await sleep(800)
    assert.ok((await pagesOf(t, S)).length >= 1)
    assert.equal(await t.dispatch('extensions.remove', { id: S }), true)
    await sleep(800)
    assert.deepEqual(await pagesOf(t, S), [], 'its pages closed')
    assert.deepEqual(await running(t, part, S), [], 'no worker left')
  })
} finally {
  await t.close()
}

// ----- relaunch: the unpacked extension U loads from settings with one worker
t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
try {
  const { part } = partitionOf(await t.waitFor((s) => s.windows?.length === 1, 'window'))
  await check('C2 one worker after a relaunch', async () => {
    assert.ok(U, 'U was loaded')
    await t.waitFor((s) => (s.extensions ?? []).some((e) => e.id === U && e.enabled), 'U loaded at launch', 15000)
    assert.ok((await running(t, part, U)).length <= 1)
    const w = await driver(t, part, U)
    assert.equal((await w(ask('ping')))?.pong, true)
    const v = await settled(t, part, U, 1)
    assert.equal(v.length, 1, 'running versions: ' + JSON.stringify(v))
  })
  await check('C1 quitting with an extension on ends swyr cleanly (no crash on the way out)', async () => {
    const ended = new Promise((resolve) => t.app.process().once('exit', (code, signal) => resolve({ code, signal })))
    await t.app.evaluate(({ app }) => void setTimeout(() => app.quit(), 50)).catch(() => undefined)
    const r = await within(ended, 15000, () => 'still running 15 s after the quit')
    assert.deepEqual(r, { code: 0, signal: null }, 'swyr ended with ' + JSON.stringify(r))
  })
} finally {
  // t.exit, not t.app.process(): the test tool can have dropped its record of an app that ended, and then throws
  if (!t.exit) await t.close()
}

// ----- C1 last (before the fix it ended the main process): every kind of extension surface open, the extension asks
// about its views from each, and its offscreen document asks for media devices
t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const exit = { v: null }
t.app.process().on('exit', (code, signal) => (exit.v = { code, signal }))
try {
  const { part } = partitionOf(await t.waitFor((s) => s.windows?.length === 1, 'window'))
  const ext = await t.dispatch('extensions.loadUnpacked', { path: FIXTURE })
  const E = ext?.id
  assert.match(E ?? '', /^[a-p]{32}$/, 'loaded: ' + JSON.stringify(ext))
  const drv = await driver(t, part, E)
  const probes = {}
  await check('C1 every kind of extension surface opens', async () => {
    await t.dispatch('tab.new', { url: 'about:blank' })
    await sleep(500)
    assert.equal(await t.dispatch('extensions.openPopup', { id: E }), true)
    assert.ok(await waitPage(t, `chrome-extension://${E}/popup.html`), 'popup')
    assert.deepEqual(await drv(ask('open-panel')), { ok: true }, 'side panel')
    assert.ok(await waitPage(t, `chrome-extension://${E}/panel.html`), 'side panel page')
    assert.ok(typeof (await t.dispatch('extensions.openOptions', { id: E })) === 'string', 'options tab')
    assert.ok(await waitPage(t, `chrome-extension://${E}/options.html`), 'options page')
    assert.deepEqual(await drv(ask('open-offscreen')), { ok: true }, 'offscreen document')
    assert.ok((await drv(ask('open-tab')))?.id > 0, 'a tab of its own')
    await sleep(1500)
  })
  await check('C1 the extension asks about its views from its worker and every page, and swyr survives', async () => {
    probes.worker = await drv(ask('probe'))
    for (const p of ['popup', 'panel', 'options']) {
      probes[p] = await inPage(t, `chrome-extension://${E}/${p}.html`, 'Promise.all([window.firstProbe, probe()])')
    }
    probes.tab = await drv('probe()')
    assert.equal(exit.v, null, 'main process alive: ' + JSON.stringify(exit.v))
    assert.ok(await t.state(), 'swyr answers')
  })
  await check('C1 the answers are sane', async () => {
    const known = new Set(['BACKGROUND', 'TAB', 'POPUP', 'SIDE_PANEL', 'OFFSCREEN_DOCUMENT', 'DEVELOPER_TOOLS'])
    const all = [probes.worker, ...['popup', 'panel', 'options'].flatMap((p) => probes[p] ?? [null, null]), probes.tab]
    for (const r of all) {
      assert.ok(r && typeof r === 'object', 'a probe answered: ' + JSON.stringify(probes))
      assert.ok(Array.isArray(r.contexts), `${r.where} getContexts: ${JSON.stringify(r.contexts)}`)
      assert.ok(r.contexts.every((c) => known.has(c)), `${r.where} context types: ${JSON.stringify(r.contexts)}`)
      assert.equal(r.contexts.filter((c) => c === 'BACKGROUND').length, 1, `${r.where} one worker context: ${JSON.stringify(r.contexts)}`)
      if (r.where !== 'worker') {
        for (const n of Object.values(r.views)) assert.ok(typeof n === 'number' && n >= 0, `${r.where} getViews: ${JSON.stringify(r.views)}`)
        assert.ok(!/^threw/.test(r.background), `${r.where} getBackgroundPage: ${r.background}`)
        assert.notEqual(r.background, 'page', `${r.where}: a Manifest V3 extension has no background page`)
        assert.equal(r.worker?.pong, true, `${r.where} reached the worker: ${JSON.stringify(r.worker)}`)
      }
    }
    // the open side panel and offscreen document are listed once everything is open
    const last = probes.tab.contexts
    assert.ok(last.includes('SIDE_PANEL') && last.includes('OFFSCREEN_DOCUMENT'), JSON.stringify(last))
  })
  await check('C1 an offscreen document asking for media devices does not end swyr', async () => {
    const r = await drv(ask('media')).catch((err) => ({ error: err.message.split('\n')[0] }))
    await sleep(1000)
    assert.equal(exit.v, null, 'main process alive: ' + JSON.stringify(exit.v))
    assert.ok(r && !r.error, JSON.stringify(r))
    assert.ok(typeof r.devices === 'number' || /^error/.test(r.devices), JSON.stringify(r))
    assert.match(String(r.stream), /^(granted|error: \w+)$/, JSON.stringify(r))
    assert.ok(await t.state(), 'swyr answers')
    // and asking about views again after that still works
    const again = await drv('probe()')
    assert.equal(again?.worker?.pong, true, JSON.stringify(again))
  })
} catch (err) {
  failures.push(`C1 setup: ${err.message.split('\n')[0]}`)
  console.log('FAIL C1 setup -', err.message.split('\n')[0])
} finally {
  if (exit.v) console.log('main process ended:', JSON.stringify(exit.v))
  else await t.close()
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-runtime-e2e: all passed')
