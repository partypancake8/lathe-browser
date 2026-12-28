// Downloads (BUGS.md rows 1176, 1183, 1184 and 2243). Hidden launches with a temporary profile and folders and a local
// server; a save panel is answered through the test hook.
//   O1  Open and Show on a finished row are refused once an extension's new download has overwritten its file, and while
//       one is on its way to its path after the file was removed; the new row opens
//   O2  Open and Show still work on a file the person changed
//   O3  O1 for a file replaced by way of a save panel
//   M1  a cut download that is started over: its new partial file carries the quarantine mark while it runs
//   F1  Cancel in the list while a finished file in its place is being marked does nothing and leaves it, with and without a save panel
//   F2  F1 when another file is at the path by then: that file stays
//   Q1  a quit removes the partial files of a failed, a running and a private window's failed download, also of one
//       that was to overwrite a file; that older file and a finished one stay
//   Q2  the failure of a download, and a quit after it, leave a file that someone else put at its path
//   Q3  a quit leaves an older file that the person changed while a download that was to overwrite it ran, and a file
//       put at the path of a running download before that failed
// DL80_ONLY=M1 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl80', 6)
const only = (process.env.DL80_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let t = null
let dir = ''
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    if (!t) await start()
    dir = tmpDir('swyr-dl80-dl-')
    await env('SWYR_TEST_QUARANTINE', null)
    await panels(false)
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    await t.dispatch('downloads.clear')
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  } finally {
    letGo()
  }
}

// /as/NAME sends the file; /slow/NAME sends half, the rest when letGo() is called; /cut/NAME is cut each time but can be
// continued; /held/NAME is /cut/NAME, but its request number `tries` is cut when letGo() is called; /over/NAME is cut once and then starts from the beginning, as /slow/NAME does
const FULL = 300 * 1024
const HALF = Buffer.alloc(64 * 1024, 7)
const hits = []
/** how many requests the engine makes for a /cut/ download before it gives up (counted in Q3) */
let tries = 0
const slow = []
const letGo = () => slow.splice(0).forEach((f) => f())
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const [, kind, name = ''] = pathname.split('/')
  hits.push(pathname)
  const attached = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }
  const cut = (ms) => void setTimeout(() => req.socket.destroy(), ms)
  if (kind === 'as') return void (res.writeHead(200, attached), res.end('new ' + name))
  if (kind === 'slow' || (kind === 'over' && hits.filter((h) => h === pathname).length > 1)) {
    res.writeHead(200, attached)
    res.write(HALF)
    return void slow.push(() => res.end(HALF))
  }
  if (kind === 'over') {
    res.writeHead(200, { ...attached, 'content-length': FULL })
    res.write(HALF)
    return cut(1200)
  }
  if (kind === 'cut' || kind === 'held') {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    res.writeHead(from ? 206 : 200, { ...attached, 'accept-ranges': 'bytes', etag: '"dl80"', 'content-length': FULL - from, ...(from ? { 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` } : {}) })
    res.write(Buffer.alloc(from ? 16 : HALF.length, 7))
    if (kind === 'held' && hits.filter((h) => h === pathname).length === tries) return void slow.push(() => req.socket.destroy())
    return cut(50)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>dl80</title>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, pred, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(50)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 600))
}
const files = (d = dir) => fs.readdirSync(d).sort()
const read = (f) => fs.readFileSync(f, 'utf8')
const mark = (file) => {
  try {
    return execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const env = (k, v) => ev((_e, [k, v]) => void (v === null ? delete process.env[k] : (process.env[k] = v)), [k, v])
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const list = async () => (await t.state()).downloads
const page = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.id ?? null, url)
const get = async (p, from = '/page') => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [await page(A(from)), A(p)])
/** an extension's download that overwrites a file of the downloads folder */
const overwrite = (p, filename) =>
  ev(
    ({ session }, [url, filename]) => {
      const x = globalThis.__swyr.getState().profiles.find((y) => !y.incognito)
      const partition = x.partition || `persist:profile-${x.id}`
      globalThis.__swyr.requestDownload({ url, filename, conflict: 'overwrite', partition })
      session.fromPartition(partition).downloadURL(url)
    },
    [A(p), filename]
  )
/** a download answered with a path in its save panel */
const saveTo = async (p, target) => {
  await t.dispatch('settings.set', { askDownloadLocation: true })
  await panels(true)
  await get(p)
  await until(() => panels(), (x) => x.open.length === 1, 'the panel')
  await ev((_e, x) => globalThis.__swyr.answerSavePanel(x), target)
}
const done = (p) => until(list, (l) => l[0]?.url === A(p) && l[0].state === 'completed', p + ' finished').then((l) => l[0])
const opens = async (d) => [await t.dispatch('downloads.openFile', { id: d.id }), await t.dispatch('downloads.reveal', { id: d.id })]
const quit = async () => {
  await t.close()
  t = null
}

async function start() {
  t = await launch({ log: process.env.DL80_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl80' && !s.windows[0].tabs[tab]?.loading, 'the page')
}

try {
  await part('O1', 'an old row does not open the file of a download that overwrites its own', async () => {
    await get('/as/same.bin')
    const old = await done('/as/same.bin')
    assert.deepEqual(await opens(old), [true, true])
    await overwrite('/as/next.bin', 'same.bin')
    const now = await done('/as/next.bin')
    assert.equal(now.path, old.path, 'not the same path')
    assert.deepEqual(await opens(old), [false, false])
    assert.deepEqual(await opens(now), [true, true])
    // no file at the path: the new one comes there at its end
    const file = path.join(dir, 'same.bin')
    fs.unlinkSync(file)
    await overwrite('/slow/last.bin', 'same.bin')
    await until(list, (l) => l[0]?.url === A('/slow/last.bin') && l[0].receivedBytes === HALF.length, 'the new download writing')
    assert.deepEqual(await opens(now), [false, false], 'no file yet')
    letGo()
    await done('/slow/last.bin')
    assert.deepEqual(await opens(now), [false, false])
  })

  await part('O2', 'a row still opens its file after the person changed it', async () => {
    await get('/as/edited.bin')
    const d = await done('/as/edited.bin')
    const file = path.join(dir, 'edited.bin')
    // in place, then as editors save: another file under the same name
    fs.appendFileSync(file, ' edited')
    assert.deepEqual(await opens(d), [true, true])
    fs.writeFileSync(file + '.new', 'edited again')
    fs.renameSync(file + '.new', file)
    assert.deepEqual(await opens(d), [true, true])
  })

  await part('O3', 'an old row does not open the file a save panel put in place of its own', async () => {
    await get('/as/same.bin')
    const old = await done('/as/same.bin')
    await saveTo('/as/other.bin', path.join(dir, 'same.bin'))
    const now = await done('/as/other.bin')
    assert.equal(now.path, old.path)
    assert.deepEqual(await opens(old), [false, false])
    assert.deepEqual(await opens(now), [true, true])
  })

  await part('M1', 'the new partial file of a download started over is marked', async () => {
    await get('/over/again.bin')
    const [part] = await until(files, (f) => f.length === 1 && f[0].startsWith('.swyr-saving-'), 'the first partial file')
    const file = path.join(dir, part)
    await until(() => mark(file), (m) => m.includes(';lathe;'), 'the first partial file marked')
    const first = fs.statSync(file).ino
    await until(() => slow.length, (n) => n === 1, 'the second answer', 30000)
    await until(() => fs.existsSync(file) && fs.statSync(file).ino !== first && fs.statSync(file).size, (n) => n === HALF.length, 'the new partial file')
    await until(() => mark(file), (m) => m.includes(';lathe;'), 'its mark', 4000)
    assert.equal((await list())[0].state, 'progressing', 'the test came too late')
    letGo()
    await done('/over/again.bin')
  })

  await part('F1', 'Cancel while a finished file in its place is being marked leaves it', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await get('/as/plain.bin')
    await until(files, (f) => f.join() === 'plain.bin' && fs.statSync(path.join(dir, 'plain.bin')).size === 13, 'the file in its place')
    await sleep(300)
    let [d] = await list()
    assert.equal(d.state, 'progressing', 'the test came too late')
    assert.equal(await t.dispatch('downloads.cancel', { id: d.id }), false)
    assert.deepEqual(files(), ['plain.bin'])
    assert.equal((await list())[0].state, 'progressing')
    await saveTo('/as/asked.bin', path.join(dir, 'chosen.bin'))
    await until(files, (f) => f.join() === 'chosen.bin,plain.bin', 'the file at the path answered')
    await sleep(300)
    ;[d] = await list()
    assert.equal(d.state, 'progressing', 'the test came too late')
    assert.equal(await t.dispatch('downloads.cancel', { id: d.id }), false)
    // the marking ends after the cancel
    await until(list, (l) => l.length === 2 && l.every((x) => x.state === 'completed'), 'both finished')
    assert.deepEqual(files(), ['chosen.bin', 'plain.bin'])
  })

  await part('F2', 'Cancel while a finished file is being marked leaves another file at its path', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await get('/as/plain.bin')
    const file = path.join(dir, 'plain.bin')
    await until(files, (f) => f.join() === 'plain.bin' && fs.statSync(file).size === 13, 'the file in its place')
    await sleep(300)
    fs.writeFileSync(file + '.new', 'not swyr')
    fs.renameSync(file + '.new', file)
    const [d] = await list()
    assert.equal(d.state, 'progressing', 'the test came too late')
    assert.equal(await t.dispatch('downloads.cancel', { id: d.id }), false)
    assert.equal(read(file), 'not swyr')
    await done('/as/plain.bin')
  })

  // these end with the quit
  await part('Q1', 'a quit removes the partial files of downloads that did not finish', async () => {
    await get('/as/whole.bin')
    await done('/as/whole.bin')
    await get('/cut/failed.bin')
    await until(list, (l) => l[0]?.state === 'interrupted', 'the failed download', 30000)
    fs.writeFileSync(path.join(dir, 'older.bin'), 'older')
    await overwrite('/cut/part.bin', 'older.bin')
    await until(list, (l) => l[0]?.url === A('/cut/part.bin') && l[0].state === 'interrupted', 'the failed overwrite', 30000)
    await get('/slow/running.bin')
    const priv = await t.dispatch('window.newIncognito', {})
    const w = await until(async () => (await t.state()).windows.find((x) => x.incognito || x.id === priv?.id || x.id === priv), Boolean, 'the private window')
    await ev((_e, [id, url]) => void globalThis.__swyr.dispatchIn(id, 'tab.new', { url }), [w.id, A('/private')])
    await until(() => page(A('/private')), Boolean, 'the private page')
    await sleep(500)
    await get('/cut/secret.bin', '/private')
    await until(list, (l) => l.some((d) => d.incognito && d.state === 'interrupted'), 'the private download failed', 30000)
    await until(files, (f) => f.length === 6, 'the six files')
    await quit()
    assert.deepEqual(files(), ['older.bin', 'whole.bin'])
    assert.equal(read(path.join(dir, 'older.bin')), 'older')
  })

  await part('Q2', "a quit leaves someone else's file", async () => {
    const file = path.join(dir, 'failed.bin')
    await get('/cut/failed.bin')
    await until(files, (f) => f.length === 1 && f[0].startsWith('.swyr-saving-'), 'the partial file')
    fs.writeFileSync(file, 'theirs, while it ran', { flag: 'wx' })
    await until(list, (l) => l[0]?.state === 'interrupted', 'the failed download', 30000)
    assert.equal(read(file), 'theirs, while it ran', 'the other file after the failure')
    assert.equal(files().length, 2, 'it and the partial file')
    fs.writeFileSync(file + '.new', 'not swyr')
    fs.renameSync(file + '.new', file)
    await quit()
    assert.deepEqual(files(), ['failed.bin'])
    assert.equal(read(file), 'not swyr')
  })

  await part('Q3', 'a quit leaves files the person changed while the download ran', async () => {
    const failed = (p) => until(list, (l) => l[0]?.url === A(p) && l[0].state === 'interrupted', p + ' failed', 30000)
    await get('/cut/count.bin')
    await failed('/cut/count.bin')
    await sleep(1000)
    tries = hits.filter((h) => h === '/cut/count.bin').length
    const held = (p) => until(() => slow.length, (n) => n === 1, p + ' at its last request', 30000).then(() => sleep(700))
    const older = path.join(dir, 'older.bin')
    fs.writeFileSync(older, 'older')
    await overwrite('/held/part.bin', 'older.bin')
    await held('/held/part.bin')
    assert.equal(read(older), 'older')
    fs.appendFileSync(older, ' edited')
    letGo()
    await failed('/held/part.bin')
    const fresh = path.join(dir, 'fresh.bin')
    await get('/held/fresh.bin')
    await held('/held/fresh.bin')
    assert.equal((await list())[0].state, 'progressing')
    fs.writeFileSync(fresh + '.new', 'not swyr')
    fs.renameSync(fresh + '.new', fresh)
    letGo()
    await failed('/held/fresh.bin')
    assert.equal(files().length, 5, 'three partial files and the two files of the person')
    await quit()
    assert.deepEqual(files(), ['fresh.bin', 'older.bin'])
    assert.equal(read(older), 'older edited')
    assert.equal(read(fresh), 'not swyr')
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl80 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl80-e2e: all passed')
process.exit(0)
