// Hunt 6 checks (BUGS rows 620 to 627), headless against local servers and fixture files only.
// H2: the media bar's close and play/pause answer at once while the tab's page is hung (row 621).
// H4: Back, Forward, Reload and Inspect of a page menu do nothing, without an error, once the page went (row 623).
// H5: Reader pressed and the page navigating meanwhile leaves the next page out of Reader, its styles on (row 624).
// H7: history imported from a private window goes to a regular profile, no private history file is written, and
//     one left by an older version is removed at start and never listed (row 626).
// H8: without working encryption a changed token cannot come back from the old file, and a token an older version
//     kept in settings stays in state.json until it can be stored, never in the state renderers see (row 627).
// H1: a style whose site pattern has many stars does not stall the app when a page with a long host opens (row 620).
// H6: a download that stalls is given up, and the next check starts afresh (row 625).
// HUNT6_ONLY=H1,H7 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const only = (process.env.HUNT6_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const wanted = (id) => !only.length || only.includes(id)
const failed = []
async function part(id, label, fn) {
  if (!wanted(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer within ${ms} ms: ${label}`)), ms))])

// ----- local pages
const ARTICLE = `<!doctype html><title>Hunt article</title><nav>NAV NOISE</nav><article><h1>Hunt article</h1>
<p>First paragraph of the article body. It has enough words to count as content for a readability parser, so the parser keeps it.</p>
<p>Second paragraph of the article body. It also has plenty of words, with sentences that continue for a while so the scoring prefers it.</p>
<p>Third paragraph of the article body with more sentences to pad the length and make sure the article element wins.</p></article>`
const server = http.createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0]
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  if (url === '/article') return res.end(ARTICLE)
  const name = url.slice(1) || 'home'
  res.end(`<!doctype html><title>${name}</title><h1>${name}</h1><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const A = (p) => `http://127.0.0.1:${PORT}${p}`
const H = (host, p) => `http://${host}:${PORT}${p}`
process.env.SWYR_TEST_HOST_RULES = 'MAP *.swyr.test 127.0.0.1'
process.env.SWYR_TEST_READER_WAIT_MS = '1500'

// ----- a Chromium history database to import
const fixtures = tmpDir('swyr-hunt6-fx-')
const historyDb = path.join(fixtures, 'History')
{
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(historyDb)
  const chromeUs = (ms) => (BigInt(ms) + 11644473600000n) * 1000n
  d.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
    INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${A('/hunt6-imported-one')}', 'Hunt imported one', 1, ${chromeUs(Date.now() - 3600000)});
    INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${A('/hunt6-imported-two')}', 'Hunt imported two', 1, ${chromeUs(Date.now() - 7200000)});`)
  d.close()
}

// ================================================================ launch 1
const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const hook = (method, ...args) => ev((_e, [m, a]) => globalThis.__swyr[m](...a), [method, args])
const win = (s) => s.windows.find((w) => !w.incognito) ?? s.windows[0]
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === id)
    return it && it.title && !win(s).tabs[id]?.loading
  }, 'loaded ' + url)
  return id
}
/** the id of the web contents showing a URL */
const wcIdOf = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.id ?? null, url)
const historyFiles = () => {
  try {
    return fs.readdirSync(path.join(t.userData, 'history'))
  } catch {
    return []
  }
}

try {
  await t.waitFor((s) => s.windows?.length >= 1 && s.spaces.length >= 1, 'a window')
  await t.waitIdle()

  await part('H2', 'the media bar answers at once while the page is hung', async () => {
    const url = A('/media-page')
    const id = await open(url)
    const wcId = await wcIdOf(url)
    const play = () => ev(({ webContents }, i) => void webContents.fromId(i).emit('media-started-playing'), wcId)
    await play()
    await t.waitFor((s) => win(s).media?.itemId === id && win(s).media.playing === true, 'the bar shows the tab playing')
    // the page's main thread is busy for 8 s: no script of swyr's runs there meanwhile
    assert.equal(await tabEval('setTimeout(() => { const t = Date.now(); while (Date.now() - t < 8000) {} }, 50); 1'), 1)
    await sleep(400)
    const t0 = Date.now()
    assert.equal(await t.dispatch('media.close', { itemId: id }), true)
    const closeMs = Date.now() - t0
    assert.ok(closeMs < 1500, `media.close waited ${closeMs} ms on the hung page`)
    let s = await t.state()
    assert.ok(!win(s).media || win(s).media.itemId !== id, 'the bar is gone: ' + JSON.stringify(win(s).media))
    await play()
    await t.waitFor((s) => win(s).media?.itemId === id, 'playing again')
    const t1 = Date.now()
    const r = await t.dispatch('media.toggle', { itemId: id })
    const toggleMs = Date.now() - t1
    assert.ok(toggleMs < 4000, `media.toggle waited ${toggleMs} ms on the hung page`)
    assert.equal(r, 'none', 'nothing is sent to a page that does not answer')
    // the page wakes up again before the tab goes
    for (let i = 0; i < 40 && (await tabEval('1')) !== 1; i++) await sleep(250)
    await t.dispatch('media.close', { itemId: id })
    await t.dispatch('tab.close', { id })
  })

  await part('H4', 'the page menu entries do nothing once the page went', async () => {
    const url = A('/menu-page')
    const id = await open(url)
    const wcId = await wcIdOf(url)
    await ev(({ webContents }, i) => {
      webContents.fromId(i).emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
    }, wcId)
    const labels = await t.dispatch('contextMenu.last')
    for (const l of ['Back', 'Forward', 'Reload', 'Inspect']) assert.ok(labels.includes(l), l + ' in ' + labels.join('|'))
    await t.dispatch('tab.close', { id })
    // the page goes (a closed tab's page may be kept a moment for Undo; it is closed here if it is)
    for (let i = 0; i < 20; i++) {
      const gone = await ev(({ webContents }, i) => {
        const wc = webContents.fromId(i)
        return !wc || wc.isDestroyed()
      }, wcId)
      if (gone) break
      if (i === 10) await ev(({ webContents }, i) => webContents.fromId(i)?.close(), wcId)
      await sleep(250)
    }
    assert.equal(await ev(({ webContents }, i) => !webContents.fromId(i) || webContents.fromId(i).isDestroyed(), wcId), true, 'the page went')
    for (const l of ['Back', 'Forward', 'Reload', 'Inspect']) assert.equal(await t.dispatch('contextMenu.click', { label: l }), true, l + ' ran without an error')
    // the app still answers
    assert.ok(await t.state())
  })

  await part('H5', 'Reader and a navigation at once: the next page is not in Reader and keeps its styles', async () => {
    const host = 'reader.swyr.test'
    const style = await t.dispatch('style.save', { hostPattern: host, css: 'body { outline: 7px solid rgb(1, 2, 3) !important; }' })
    assert.ok(style?.id, 'style saved')
    const outline = async () => {
      for (let i = 0; i < 20; i++) {
        const w = await tabEval('getComputedStyle(document.body).outlineWidth')
        if (w === '7px') return w
        await sleep(250)
      }
      return tabEval('getComputedStyle(document.body).outlineWidth')
    }
    const id = await open(H(host, '/article'))
    assert.equal(await outline(), '7px', 'the style applies on the article')
    // Reader is pressed; the page navigates while Reader is being made (the test run holds Reader's answer 1.5 s)
    const pressed = t.dispatch('page.readerMode')
    await sleep(300)
    const wcId = await wcIdOf(H(host, '/article'))
    await ev(({ webContents }, [i, u]) => void webContents.fromId(i).loadURL(u).catch(() => undefined), [wcId, H(host, '/next-page')])
    await pressed
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'next-page' && !win(s).tabs[id]?.loading, 'the next page')
    await sleep(500)
    const s = await t.state()
    assert.notEqual(win(s).tabs[id]?.reader, true, 'the next page is not marked as in Reader')
    assert.equal(await outline(), '7px', "the next page's style is on")
    await t.dispatch('style.delete', { id: style.id })
    await t.dispatch('tab.close', { id })
  })

  await part('H7', 'history imported from a private window goes to a regular profile; no private history file', async () => {
    let s = await t.state()
    const regular = s.profiles.filter((p) => !p.incognito).map((p) => p.id)
    await t.dispatch('window.newIncognito')
    s = await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')
    const P = s.windows.find((w) => w.incognito).id
    const privateId = s.spaces.find((x) => x.incognito)?.profileId
    assert.ok(privateId, 'the private profile')
    const r = await ev((_e, [w, p]) => globalThis.__swyr.dispatchIn(w, 'import.history', p), [P, { browser: 'chrome', path: historyDb }])
    assert.equal(r?.added, 2, JSON.stringify(r))
    assert.ok(regular.includes(r.profileId), `imported into ${r.profileId}, not a regular profile (${regular.join(', ')})`)
    // naming the private profile outright changes nothing either
    const r2 = await ev((_e, [w, p]) => globalThis.__swyr.dispatchIn(w, 'import.history', p), [P, { browser: 'chrome', path: historyDb, profileId: privateId }])
    assert.ok(regular.includes(r2?.profileId), JSON.stringify(r2))
    await sleep(1200)
    assert.deepEqual(historyFiles().filter((f) => f.startsWith('private_')), [], 'a private history file was written: ' + historyFiles().join(', '))
    await ev((_e, w) => globalThis.__swyr.dispatchIn(w, 'window.close'), P)
    await t.waitFor((s) => !s.windows.some((w) => w.incognito), 'private window closed')
    await sleep(800)
    assert.deepEqual(historyFiles().filter((f) => f.startsWith('private_')), [], 'a private history file is left: ' + historyFiles().join(', '))
    const rows = await t.dispatch('history.query', { query: 'hunt6-imported' })
    assert.equal(rows.length, 2, 'the imported visits are in the regular history: ' + JSON.stringify(rows))
    assert.ok(rows.every((x) => regular.includes(x.profileId)), JSON.stringify(rows))
  })

  await part('H8', 'without encryption a changed token cannot come back from the old file', async () => {
    const file = path.join(t.userData, 'secrets.bin')
    assert.equal(await t.dispatch('liveFolder.setToken', { token: 'hunt6-first-token' }), true)
    assert.ok(fs.existsSync(file), 'the first token is stored')
    await hook('secretsEncryptionOff', true)
    try {
      assert.equal(await t.dispatch('liveFolder.setToken', { token: 'hunt6-second-token' }), true, 'kept for this run')
      assert.equal(fs.existsSync(file), false, 'the file with the first token is still on disk')
      const fresh = await hook('secretsReadFresh', t.userData, 'githubToken', 'hunt6-first-token')
      assert.deepEqual(fresh, { has: false, same: false }, 'the next launch would read the first token again')
      // clearing it with no encryption: nothing comes back either
      assert.equal(await t.dispatch('liveFolder.setToken', { token: '' }), false)
      assert.equal(fs.existsSync(file), false)
    } finally {
      await hook('secretsEncryptionOff', false)
    }
    const raw = fs.existsSync(path.join(t.userData, 'state.json')) ? fs.readFileSync(path.join(t.userData, 'state.json'), 'utf8') : ''
    assert.ok(!raw.includes('hunt6-'), 'a token reached state.json')
  })

  await part('H1', 'a style pattern with many stars does not stall the app', async () => {
    const hostile = '*a*a*a*a*a*a*a*a*a*a*a*a*b'
    assert.ok(await t.dispatch('style.save', { hostPattern: hostile, css: 'body { color: rgb(9, 9, 9); }' }), 'style saved')
    const host = Array.from({ length: 10 }, () => 'aaaaaaaaa').join('.') + '.swyr.test'
    const url = H(host, '/long-host')
    const id = await within(t.dispatch('tab.new', { url }), 8000, 'tab.new')
    await within(
      t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'long-host', 'the long host page', 8000),
      10000,
      'the long host page'
    )
    // the app answers quickly after the page and its style matching
    const t0 = Date.now()
    await within(ev(() => 1), 3000, 'a main process round trip')
    assert.ok(Date.now() - t0 < 1000, `the main process took ${Date.now() - t0} ms to answer`)
    await within(t.dispatch('tab.close', { id }), 5000, 'tab.close')
  })
} finally {
  await t.close()
}

// ================================================================ launch 2: a profile an older version left
let legacyRan = null
await part('H7b', 'a private history file left from before is removed at start and never listed', async () => {
  await legacyProfile('H7b')
})
await part('H8b', 'a token kept in settings stays in state.json until it can be stored', async () => {
  await legacyProfile('H8b')
})
async function legacyProfile(id) {
  // both parts share one relaunch; each reports its own checks
  if (!legacyRan) legacyRan = runLegacy()
  const r = await legacyRan
  if (r.error) throw r.error
  if (r[id]) throw r[id]
}
async function runLegacy() {
  const dir = tmpDir('swyr-hunt6-old-')
  const first = await launch({ userData: dir })
  try {
    await first.waitFor((s) => s.windows?.length >= 1, 'a window')
    await first.waitIdle()
  } finally {
    await first.close()
  }
  // what an older version left: a private window's history file, and the token in settings
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true })
  const leftover = path.join(dir, 'history', 'private_0123456789ab.json')
  fs.writeFileSync(leftover, JSON.stringify([{ url: A('/hunt6-leftover'), title: 'left over', visitedAt: Date.now() - 1000 }]))
  const stateFile = path.join(dir, 'state.json')
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  st.settings.githubToken = 'hunt6-legacy-token'
  fs.writeFileSync(stateFile, JSON.stringify(st))
  process.env.SWYR_TEST_SECRETS_OFF = '1'
  const t2 = await launch({ userData: dir })
  delete process.env.SWYR_TEST_SECRETS_OFF
  const out = {}
  try {
    await t2.waitFor((s) => s.windows?.length >= 1, 'a window')
    await t2.waitIdle()
    /** a settings change, then state.json once it carries it */
    const written = async (httpsFirst) => {
      await t2.dispatch('settings.set', { httpsFirst })
      for (let i = 0; i < 40; i++) {
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        if (saved.settings.httpsFirst === httpsFirst) return saved
        await sleep(150)
      }
      throw new Error('state.json was not written')
    }
    if (wanted('H7b')) await (async () => {
      const rows = await t2.dispatch('history.query', { query: 'hunt6-leftover' })
      assert.deepEqual(rows, [], 'the private history file is listed: ' + JSON.stringify(rows))
      assert.equal(fs.existsSync(leftover), false, 'the private history file is still there')
    })().catch((err) => (out.H7b = err))
    if (wanted('H8b')) await (async () => {
      const s = await t2.state()
      assert.equal(s.settings.githubToken, undefined, 'the token is in the state renderers see')
      assert.equal(await t2.dispatch('liveFolder.hasToken'), true, 'the token is in use for this run')
      let saved = await written(false)
      assert.equal(saved.settings.githubToken, 'hunt6-legacy-token', 'the token that could not be stored was dropped from state.json')
      assert.equal(fs.existsSync(path.join(dir, 'secrets.bin')), false, 'no secrets file without encryption')
      // a token changed meanwhile: the old one is not kept in state.json any more
      await t2.dispatch('liveFolder.setToken', { token: '' })
      saved = await written(true)
      assert.equal(saved.settings.githubToken, undefined, 'a cleared token came back in state.json')
    })().catch((err) => (out.H8b = err))
  } catch (err) {
    out.error = err
  } finally {
    await t2.close()
  }
  return out
}

// ================================================================ launch 3: a stalled update download
await part('H6', 'a stalled update download is given up and the next check starts afresh', async () => {
  const zipSize = 4 * 1024 * 1024
  const sha512 = crypto.createHash('sha512').update(Buffer.alloc(zipSize)).digest('base64')
  const yml = ['version: 9.9.9', 'files:', '  - url: swyr-9.9.9-arm64.zip', `    sha512: ${sha512}`, `    size: ${zipSize}`, 'path: swyr-9.9.9-arm64.zip', `sha512: ${sha512}`, `releaseDate: '${new Date().toISOString()}'`, ''].join('\n')
  const seen = []
  const feed = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0]
    seen.push(url)
    if (url.endsWith('/latest-mac.yml')) {
      res.writeHead(200, { 'content-type': 'text/yaml' })
      return res.end(yml)
    }
    if (url.endsWith('.zip')) {
      // a little of the file, then nothing more and the connection stays open
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': zipSize })
      return res.write(Buffer.alloc(1024))
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => feed.listen(0, '127.0.0.1', r))
  // the updater keeps its download cache under the home folder: a temp one here
  const home = tmpDir('swyr-hunt6-home-')
  const feedUrl = `http://127.0.0.1:${feed.address().port}/`
  const config = path.join(home, 'app-update.yml')
  fs.writeFileSync(config, `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: swyr-hunt6-updater\n`)
  const saved = { HOME: process.env.HOME }
  Object.assign(process.env, { SWYR_UPDATE_FEED: feedUrl, SWYR_UPDATE_CONFIG: config, SWYR_UPDATE_DOWNLOAD_STALL_MS: '2500', HOME: home })
  let t3
  try {
    t3 = await launch()
  } finally {
    process.env.HOME = saved.HOME
    delete process.env.SWYR_UPDATE_FEED
    delete process.env.SWYR_UPDATE_CONFIG
    delete process.env.SWYR_UPDATE_DOWNLOAD_STALL_MS
  }
  try {
    await t3.waitFor((s) => s.windows?.length >= 1, 'a window')
    const first = await t3.dispatch('update.check')
    assert.equal(first?.status, 'downloading', JSON.stringify(first))
    await t3.waitFor(() => seen.some((u) => u.endsWith('.zip')), 'the download started', 15000)
    const s = await t3.waitFor((s) => s.update?.status !== 'downloading', 'the stalled download given up', 15000)
    assert.equal(s.update.status, 'available', JSON.stringify(s.update))
    assert.equal(s.update.version, '9.9.9')
    assert.match(s.update.error ?? '', /stalled/i)
    const checks = seen.filter((u) => u.endsWith('/latest-mac.yml')).length
    const zips = seen.filter((u) => u.endsWith('.zip')).length
    await t3.dispatch('update.check')
    await t3.waitFor(() => seen.filter((u) => u.endsWith('/latest-mac.yml')).length > checks, 'a new check reached the feed', 10000)
    await t3.waitFor(() => seen.filter((u) => u.endsWith('.zip')).length > zips, 'a fresh download started', 10000)
    await t3.waitFor((s) => s.update?.status === 'available' && /stalled/i.test(s.update.error ?? ''), 'given up again', 15000)
  } finally {
    await t3.close()
    feed.closeAllConnections?.()
    feed.close()
  }
})

server.closeAllConnections?.()
server.close()
if (failed.length) {
  console.log(`hunt6: ${failed.length} failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('hunt6: passed')
