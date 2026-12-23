// Downloads (hidden launches with a temporary profile and folders and a local server; a save panel is answered through
// the test hook).
//  W1  while an extension's download that overwrites a file runs, the older file is not marked; the new one is marked once
//      it is in its place (BUGS.md row 2320)
//  W2  such a download is not judged by the older file's first bytes (row 2400)
//  W3  such a download, cut and gone on with by an answer that does not call it an attachment, is kept when it begins as
//      the older file does (row 2400)
//  V1  a private window closed right after its save panel was answered leaves the finished file at the place answered
//  P1  an old mark probe left by a crash is removed when its folder is probed; other files stay (row 1186)
//  Q1  a quit removes the partial file of a failed download that was started over, and leaves a file of the person's
//      that the engine went on with (row 2321)
//  Q2  a quit during a long copy to another disk gives the copy up and keeps the file (row 2310)
// DL89_ONLY=W1 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { quarantineFile } from '../src/main/downloads/quarantine.ts'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl89', 6)
const only = (process.env.DL89_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let t = null
let dir = ''
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    if (!t) await start()
    dir = tmpDir('swyr-dl89-dl-')
    await env({ SWYR_TEST_QUARANTINE: null, SWYR_TEST_OTHER_DISK: null })
    await panels(false)
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    await t.dispatch('downloads.clear')
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 12).join('\n    '))
  } finally {
    letGo()
  }
}

// /as/NAME sends the file; /slow/NAME sends a first part, the rest when letGo() is called; /text/NAME is /slow/NAME with text that
// starts as a page does
// /late/NAME is cut and cannot be continued the first time; the second answer and those after it are cut too, but can be
// /rest/NAME is cut; asked for the rest, it sends that without a disposition
const HALF = Buffer.alloc(64 * 1024, 7)
const FULL = 300 * 1024
const hits = []
/** called with the path and number of each /late request, before it is answered */
let onRequest = () => undefined
const slow = []
const letGo = () => slow.splice(0).forEach((f) => f())
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const [, kind, name = ''] = pathname.split('/')
  const attached = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }
  if (kind === 'as') return void (res.writeHead(200, attached), res.end('new file'))
  if (kind === 'slow' || kind === 'text') {
    res.writeHead(200, attached)
    res.write(kind === 'text' ? '<!doctype html><p>' + 'x'.repeat(HALF.length) : HALF)
    return void slow.push(() => res.end('end'))
  }
  if (kind === 'rest') {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    const keeps = { 'accept-ranges': 'bytes', etag: '"rest"', 'content-length': FULL - from }
    if (from) {
      hits.push(pathname)
      res.writeHead(206, { 'content-type': 'application/octet-stream', ...keeps, 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` })
      return void res.end(Buffer.alloc(FULL - from, 7))
    }
    res.writeHead(200, { ...attached, ...keeps })
    res.write(HALF)
    return void setTimeout(() => req.socket.destroy(), 1200)
  }
  if (kind === 'late') {
    hits.push(pathname)
    const n = hits.filter((h) => h === pathname).length
    onRequest(pathname, n)
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    const keeps = n > 1 ? { 'accept-ranges': 'bytes', etag: '"dl89"' } : {}
    res.writeHead(from ? 206 : 200, { ...attached, ...keeps, 'content-length': FULL - from, ...(from ? { 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` } : {}) })
    res.write(Buffer.alloc(from ? 16 : HALF.length, 7))
    return void setTimeout(() => req.socket.destroy(), n > 2 ? 50 : 700)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>dl89</title>')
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
const env = (vars) =>
  ev((_e, vars) => {
    for (const [k, v] of Object.entries(vars)) {
      if (v === null) delete process.env[k]
      else process.env[k] = v
    }
  }, vars)
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const list = async () => (await t.state()).downloads
let wc = 0
const get = (p) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, A(p)])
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
const done = (p) => until(list, (l) => l[0]?.url === A(p) && l[0].state !== 'progressing', p + ' ended').then(([d]) => assert.equal(d.state, 'completed'))
const answer = (target) => ev((_e, x) => globalThis.__swyr.answerSavePanel(x), target)
/** a finished download whose save panel is on the screen; returns the hidden file's path */
const waiting = async (p) => {
  await t.dispatch('settings.set', { askDownloadLocation: true })
  await panels(true)
  await get(p)
  await until(() => panels(), (x) => x.open.length === 1, 'the panel')
  const [name] = await until(files, (f) => f.length === 1 && f[0].startsWith('.swyr-saving-') && fs.statSync(path.join(dir, f[0])).size === 8, 'the finished hidden file')
  const file = path.join(dir, name)
  await until(() => mark(file), Boolean, 'its mark')
  return file
}
const quit = async () => {
  await t.close()
  t = null
}

async function start() {
  t = await launch({ log: process.env.DL89_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl89' && !s.windows[0].tabs[tab]?.loading, 'the page')
  wc = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, A('/page'))
}

try {
  await part('W1', 'an older file is not marked while a download that overwrites it runs', async () => {
    const older = path.join(dir, 'older.bin')
    fs.writeFileSync(older, 'older')
    await overwrite('/slow/new.bin', 'older.bin')
    await until(list, (l) => l[0]?.state === 'progressing' && l[0].receivedBytes === HALF.length, 'half of it')
    await sleep(1000)
    assert.equal(read(older), 'older', 'the test came too late')
    assert.equal(mark(older), '')
    letGo()
    await done('/slow/new.bin')
    assert.equal(fs.statSync(older).size, HALF.length + 3)
    assert.match(mark(older), /;lathe;/)
  })

  await part('W2', "a download that overwrites a file is not judged by that file's first bytes", async () => {
    const older = path.join(dir, 'notes.txt')
    fs.writeFileSync(older, 'older')
    await overwrite('/text/new.txt', 'notes.txt')
    await until(list, (l) => l[0]?.state === 'progressing' && l[0].receivedBytes > HALF.length, 'half of it')
    await sleep(1000)
    letGo()
    await done('/text/new.txt')
    assert.match(read(older), /^<!doctype html><p>x/)
  })

  await part('W3', 'a cut download that overwrites a file is kept when the rest comes without a disposition', async () => {
    const older = path.join(dir, 'grown.bin')
    fs.writeFileSync(older, Buffer.alloc(2000, 7))
    await overwrite('/rest/grown.bin', 'grown.bin')
    await done('/rest/grown.bin')
    assert.ok(hits.includes('/rest/grown.bin'), 'the server was not asked for the rest')
    assert.deepEqual(files(), ['grown.bin'])
    assert.ok(fs.readFileSync(older).equals(Buffer.alloc(FULL, 7)))
  })

  await part('V1', 'a private window closed right after a save panel was answered leaves the file at the place answered', async () => {
    const priv = await t.dispatch('window.newIncognito', {})
    const w = await until(async () => (await t.state()).windows.find((x) => x.incognito || x.id === priv?.id || x.id === priv), Boolean, 'the private window')
    await ev((_e, [id, url]) => void globalThis.__swyr.dispatchIn(id, 'tab.new', { url }), [w.id, A('/private')])
    const main = wc
    wc = await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((x) => x.getURL() === u)?.id, A('/private')), Boolean, 'the private page')
    try {
      await waiting('/as/secret.bin')
    } finally {
      wc = main
    }
    assert.equal((await list())[0].incognito, true)
    const target = path.join(tmpDir('swyr-dl89-other-'), 'chosen.bin')
    // a slow disk, for code that asks with fs.promises.access
    await ev((_e, target) => {
      const { promises } = process.getBuiltinModule('node:fs')
      const real = promises.access
      promises.access = async (p, ...rest) => {
        if (p === target) await new Promise((r) => setTimeout(r, 3000))
        return real(p, ...rest)
      }
    }, target)
    await answer(target)
    await ev((_e, id) => void globalThis.__swyr.dispatchIn(id, 'window.close', {}), w.id)
    await until(list, (l) => !l.some((d) => d.incognito), 'the private downloads forgotten')
    await until(() => fs.existsSync(target), Boolean, 'the file at the place answered', 8000)
    assert.equal(read(target), 'new file')
    assert.deepEqual(files(), [])
  })

  await part('P1', 'a mark probe left by a crash is removed', async () => {
    const name = (c) => '.swyr-mark-probe-' + c.repeat(12)
    const old = new Date(Date.now() - 3600_000)
    const put = (n, text = '') => (fs.writeFileSync(path.join(dir, n), text), fs.utimesSync(path.join(dir, n), old, old))
    put('plain.bin', 'x')
    put(name('a'))
    put(name('b'), 'text')
    put(name('c') + '.txt')
    fs.symlinkSync('nowhere', path.join(dir, name('d')))
    fs.lutimesSync(path.join(dir, name('d')), old, old)
    fs.mkdirSync(path.join(dir, name('e')))
    fs.utimesSync(path.join(dir, name('e')), old, old)
    // another probe that is under way
    fs.writeFileSync(path.join(dir, name('f')), '')
    const before = files()
    Object.assign(process.env, { SWYR_TEST: '1', SWYR_TEST_QUARANTINE: 'unsupported' })
    try {
      assert.equal(await quarantineFile(path.join(dir, 'plain.bin')), 'unsupported')
    } finally {
      delete process.env.SWYR_TEST
      delete process.env.SWYR_TEST_QUARANTINE
    }
    assert.deepEqual(files(), before.filter((f) => f !== name('a')))
  })

  // these end with the quit
  await part('Q1', 'a quit removes the new partial file of a download that was started over', async () => {
    const failed = (p) => until(list, (l) => l[0]?.url === A(p) && l[0].state === 'interrupted', p + ' failed', 30000)
    const again = path.join(dir, 'again.bin')
    const inodes = new Set()
    await get('/late/again.bin')
    await until(() => (fs.existsSync(again) && inodes.add(fs.statSync(again).ino), inodes.size), (n) => n === 2, 'a second partial file')
    await failed('/late/again.bin')
    const theirs = path.join(dir, 'theirs.bin')
    let ino = 0
    // the person puts a file in place of the second partial file as the engine is about to go on with that
    onRequest = (p, n) => {
      if (p !== '/late/theirs.bin' || n !== 3) return
      fs.writeFileSync(theirs + '.new', 'P'.repeat(200 * 1024))
      fs.renameSync(theirs + '.new', theirs)
      ino = fs.statSync(theirs).ino
    }
    await get('/late/theirs.bin')
    await failed('/late/theirs.bin')
    assert.deepEqual(files(), ['again.bin', 'theirs.bin'])
    assert.equal(fs.statSync(theirs).ino, ino)
    await sleep(500)
    await quit()
    assert.deepEqual(files(), ['theirs.bin'])
    assert.equal(fs.statSync(theirs).ino, ino)
  })

  await part('Q2', 'a quit during a long copy to another disk gives the copy up', async () => {
    // long, and without taking room itself
    const LONG = 6 * 2 ** 30
    fs.truncateSync(await waiting('/as/asked.bin'), LONG)
    await env({ SWYR_TEST_OTHER_DISK: '1' })
    const other = tmpDir('swyr-dl89-disk-')
    await answer(path.join(other, 'chosen.bin'))
    const [copy] = await until(() => files(other), (f) => f.length === 1, 'the copy')
    // still readable here once it was removed: how far it came
    const fd = fs.openSync(path.join(other, copy), 'r')
    try {
      await quit()
      assert.ok(fs.fstatSync(fd).size < LONG, 'the quit waited for the whole copy')
    } finally {
      fs.closeSync(fd)
    }
    assert.deepEqual(files(other), [])
    assert.deepEqual(files(), ['chosen.bin'])
    assert.equal(fs.statSync(path.join(dir, 'chosen.bin')).size, LONG)
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl89 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl89-e2e: all passed')
process.exit(0)
