// Downloads (BUGS.md rows 1163 to 1172): two that ask for the same name at once, the quarantine mark, what Clear and Retry
// do with a failed one, and file names macOS cannot take. Hidden launches with a temporary profile and folder and a local
// server only; a save panel is never shown (its answer comes through the test hook).
//   P1  two downloads of one name that ask where to save: the second panel suggests another name, both files stay
//   P2  a download that does not ask, started while a panel suggests its name, takes another name
//   P3  a panel answered with the path another download is being saved to: the one that ends first has it, the other a free name
//   Q1  every finished download carries the macOS quarantine mark: a plain one, one answered through a save panel, an
//       extension's own (C1: the part of a failed one too)
//   C1  Clear on a failed download that could still go on removes its partial file and frees its name
//   C2  closing a private window does the same for its failed downloads
//   R1  Retry of a download the person was asked about asks again
//   R2  Retry never saves another answer (a sign-in or form page) in place of the file; the row stays Failed
//   R3  a failed download that cannot start again (a data: address) shows no Retry button, one from the web does
//   N1  Report.pdf and report.pdf at the same time: two files
//   N2  a server name longer than macOS allows is shortened, its type kept, and downloads
//   N3  name.ext to name (999).ext all there: none of them is replaced
//   K1  a file saved to another disk (which copies it, and a copy loses the mark) carries the mark in its place
//   K2  a file whose mark could not be written warns on its row and asks before it opens; a disk without marks is no
//       failure; while the mark is being written the file does not open and the app is not held up
//   K3  swyr quits while a finished, answered download is being marked: it is in its place, marked
//   K4  a server-chosen file name never turns a failed mark into "this disk has none"; a time out counts as failed
//   K5  the question before an unmarked file opens gives the real reason
//   K6  Show in Finder waits for the mark, as opening does
//   R7  the same after Retry goes on with a download whose size was never told: a longer page
//   R8  the same when the first answer was not sent as an attachment, also for a page sent under the file's own type
//   R9  a file the server goes on with (206) and no longer calls an attachment is the file: kept
//   R10 a Retry that got no answer is forgotten in the end: a later download of that address is saved
//   R11 Clear drops waiting Retries: no row comes back
//   X1  a refused download removes only its own file: another browser's partial file beside it stays, and so does an
//       older file the person chose to replace
//   X2  to extensions a refused download is interrupted, never complete, and removeFile cannot reach a file at its
//       path; a refused Retry does not stop them from listing their downloads
//   S1  what counts as a web page by its first bytes
//   R4  a Retry whose answer comes after its time saves nothing, asks nothing, and its row is back
//   R6  a cut download the engine starts over by itself, and gets a sign-in page: not saved, the row says Failed
//   R5  a Retry refused because too many save panels wait keeps its row
//   O1  an extension's overwrite of a name that had to be shortened never replaces the file with the short name
//   L1  Library > Downloads shows no Retry button either on one that cannot start again
//   D1  .vncloc and .afploc (they open a remote connection) are marked as dangerous
// DL42_ONLY=P1,Q1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { isDangerousDownload } from '../src/main/security/urlPolicy.ts'
import { quarantineFile } from '../src/main/downloads/quarantine.ts'
import { startsAsPage } from '../src/main/downloads/content.ts'
import { openWarning } from '../src/main/downloads/openWarning.ts'

watchdog('dl42', 8)
const only = (process.env.DL42_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let dir = ''
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    if (t) {
      dir = tmpDir('swyr-dl42-dl-')
      await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    }
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  } finally {
    letGo()
    if (t) {
      // nothing of one part reaches the next: held panels are cancelled, downloads stopped, the list emptied
      for (let i = 0; i < 6 && (await panels(false)).open.length; i++) {
        await answer(null)
        await sleep(100)
      }
      for (const d of (await t.state()).downloads) if (d.state === 'progressing') await t.dispatch('downloads.cancel', { id: d.id })
      // a finished file is still progressing until it is marked: a cancel does nothing then, and a clear leaves its row
      await until(list, (l) => l.every((d) => d.state !== 'progressing'), 'nothing under way').catch((err) => {
        failed.push(id)
        console.log('FAIL', id, 'clean-up', err.message)
      })
      await t.dispatch('downloads.clear')
    }
  }
}

// ----- the local server: /as/NAME sends "NAME #n" (n counts the hits), /slow/NAME sends half and the rest when
// letGo() is called, /cut/NAME always cuts after 64 KB but can be continued, /export is a form post's file (cut),
// and a page with the form for a GET
const hits = []
let count = 0
let lateNow = false
let held = null
const slow = []
const letGo = () => slow.splice(0).forEach((f) => f())
const FULL = 300 * 1024
const HALF = 'x'.repeat(4096)
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const [, kind, raw = ''] = u.pathname.split('/')
  const name = decodeURIComponent(raw)
  hits.push({ method: req.method, path: u.pathname, range: req.headers.range ?? '' })
  const head = (extra = {}) =>
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'cache-control': 'no-store', ...extra })
  if (kind === 'as') {
    head()
    return void res.end(`${name.slice(0, 40)} #${++count}`)
  }
  if (kind === 'slow') {
    head()
    // past the engine's type check of the first bytes, so the download starts now
    res.write(HALF)
    slow.push(() => res.end(HALF))
    return
  }
  if (kind === 'cut') {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    res.writeHead(from ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"`,
      'accept-ranges': 'bytes',
      etag: '"dl42"',
      'content-length': FULL - from,
      ...(from ? { 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` } : {})
    })
    res.write(Buffer.alloc(from ? 16 : 64 * 1024, 7))
    return void setTimeout(() => req.socket.destroy(), 50)
  }
  if (kind === 'swap') {
    // /swap/NAME?first=&then=: 64 KB of the file, cut; then a page longer than that (sent in two halves) or the rest
    const q = u.searchParams
    if (hits.filter((h) => h.path === u.pathname).length === 1) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        ...(q.has('attached') ? { 'content-disposition': `attachment; filename="${name}"` } : {}),
        ...(q.has('sized') ? { 'content-length': FULL } : {}),
        ...(q.has('rest') ? { etag: '"r"', 'accept-ranges': 'bytes' } : {})
      })
      res.write(Buffer.alloc(64 * 1024, 7))
      return void setTimeout(() => req.socket.destroy(), 1200)
    }
    if (q.has('rest')) {
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
      res.writeHead(206, { 'content-type': 'application/octet-stream', etag: '"r"', 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` })
      return void res.end(Buffer.alloc(FULL - from, 7))
    }
    res.writeHead(200, { 'content-type': q.has('disguised') ? 'application/octet-stream' : 'text/html' })
    res.write('<!doctype html><title>Sign in</title>' + ' '.repeat(40 * 1024))
    return void setTimeout(() => res.end(' '.repeat(200 * 1024)), 1200)
  }
  if (kind === 'expire') {
    // the file cut once, then (the engine asks again by itself) a page for signing in, not sent as a file
    if (hits.filter((h) => h.path === u.pathname).length > 1) return void (res.writeHead(200, { 'content-type': 'text/html' }), res.end('<p>Sign in'))
    head({ 'content-length': FULL })
    res.write(Buffer.alloc(64 * 1024, 7))
    return void setTimeout(() => req.socket.destroy(), 1200)
  }
  if (kind === 'late') {
    // the start of the file; once lateNow is set, another answer later than the Retry waits
    if (!lateNow) return head(), void res.write(HALF)
    // gone.bin: the first one is never answered, later ones at once
    if (name === 'gone.bin') return held ? (head(), void res.end('late file')) : void (held = res)
    return void setTimeout(() => {
      if (name === 'file.bin') return head(), res.end('late file')
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end('late sign-in')
    }, 1500)
  }
  if (kind === 'export' || kind === 'export-tag') {
    if (req.method !== 'POST') return void (res.writeHead(200, { 'content-type': 'text/html' }), res.end('<!doctype html><title>Sign in</title><p>sign in first</p>'))
    res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"', 'content-length': FULL, ...(kind === 'export-tag' ? { 'accept-ranges': 'bytes', etag: '"tag"' } : { 'cache-control': 'no-store' }) })
    res.write(Buffer.alloc(64 * 1024, 55))
    return void setTimeout(() => req.socket.destroy(), 50)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><title>dl42</title><form method="post" action="/export"><button>go</button></form>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, pred, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 600))
}
const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : null)
const files = () => fs.readdirSync(dir).sort()
const mark = (file) => {
  try {
    return execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

let t = null
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const answer = (a) => ev((_e, x) => globalThis.__swyr.answerSavePanel(x), a)
const list = async () => (await t.state()).downloads
const page = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.id ?? null, url)
/** a page's own download of an address (what a link starts) */
const pageDownload = async (url, from = A('/page')) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [await page(from), url])
const shellJs = (js) => ev(({ webContents }, code) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell/'))?.executeJavaScript(code, true) ?? null, js)

await part('D1', 'remote connection files are marked as dangerous', async () => {
  for (const f of ['server.vncloc', 'server.afploc', 'SERVER.VNCLOC', 'server.afploc. ']) assert.equal(isDangerousDownload(f), true, f)
  for (const f of ['server.vnclocx', 'afploc.txt']) assert.equal(isDangerousDownload(f), false, f)
})

await part('K4', 'the file name never decides whether the disk has marks', async () => {
  const base = tmpDir('swyr-dl42-names-')
  const sub = path.join(base, 'xattr: [Errno 45] folder')
  fs.mkdirSync(sub)
  const names = ['update [Errno 45].dmg', 'xattr: [Errno 45] x.dmg', '\nxattr: [Errno 102] y.dmg', `quote'"\`$(x).dmg`, '-w', '--', '-rc.dmg', 'plain.dmg']
  for (const d of [base, sub]) {
    for (const n of names) {
      const f = path.join(d, n)
      fs.writeFileSync(f, 'x')
      assert.equal(await quarantineFile(f), 'marked', JSON.stringify(n))
      assert.match(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', '--', f], { encoding: 'utf8' }), /;lathe;/)
      // a real refusal: a locked file
      execFileSync('/usr/bin/chflags', ['uchg', f])
      try {
        assert.equal(await quarantineFile(f), 'failed', JSON.stringify(n) + ' locked')
      } finally {
        execFileSync('/usr/bin/chflags', ['nouchg', f])
      }
    }
    assert.deepEqual(fs.readdirSync(d).filter((f) => f.startsWith('.')), [], 'a probe file was left')
  }
  process.env.SWYR_TEST = '1'
  try {
    process.env.SWYR_TEST_QUARANTINE = 'stuck'
    assert.equal(await quarantineFile(path.join(base, names[0])), 'failed', 'a time out')
    process.env.SWYR_TEST_QUARANTINE = 'unsupported'
    assert.equal(await quarantineFile(path.join(base, 'plain.dmg')), 'unsupported')
  } finally {
    delete process.env.SWYR_TEST
    delete process.env.SWYR_TEST_QUARANTINE
  }
})

await part('K5', 'the question before an unmarked file opens gives the real reason', async () => {
  const pdf = openWarning({ filename: 'a.pdf', url: 'https://x.test/a.pdf', unmarked: true }, false)
  assert.doesNotMatch(pdf.message + pdf.detail, /run code/)
  assert.match(pdf.detail, /could not record that this file came from the internet/)
  assert.match(openWarning({ filename: 'a.dmg', url: 'https://x.test/a.dmg' }, true).message, /can run code/)
  assert.match(openWarning({ filename: 'a.dmg', url: 'https://x.test/a.dmg', unmarked: true }, true).detail, /could not record/)
})

await part('S1', 'what counts as a web page by its first bytes', async () => {
  for (const s of ['<!DOCTYPE html>', '  \n<html lang=en>', '\ufeff<!doctype html>', '<!-- x --><head>', '<?xml version="1.0"?>\n<!DOCTYPE html PUBLIC>', '<!--' + 'x'.repeat(2000), '<script>1', '<p>Sign in']) assert.equal(startsAsPage(Buffer.from(s)), true, s.slice(0, 30))
  assert.equal(startsAsPage(Buffer.from('\ufeff<html>', 'utf16le')), true, 'utf-16')
  for (const s of ['', '%PDF-1.7 <html>', 'PK\x03\x04', '{"error":"<html>"}', '<?xml version="1.0"?><svg>', '<plist>', 'a,b\n<p>']) assert.equal(startsAsPage(Buffer.from(s)), false, s.slice(0, 30))
})

try {
  t = await launch({ log: process.env.DL42_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl42' && !s.windows[0].tabs[tab]?.loading, 'the page')
  const partition = await ev(() => {
    const p = globalThis.__swyr.getState().profiles.find((x) => !x.incognito)
    return p.partition || `persist:profile-${p.id}`
  })

  await part('P1', 'two downloads of one name that both ask: two names suggested, two files kept', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    const n = (await panels(true)).log.length
    await pageDownload(A('/as/report.pdf'))
    await pageDownload(A('/as/report.pdf'))
    const p = await until(() => panels(), (p) => p.log.length === n + 2, 'both panels asked for')
    assert.deepEqual(p.log.slice(n).map((x) => path.basename(x.suggested)), ['report.pdf', 'report (1).pdf'], 'the names suggested')
    await answer('save')
    await until(() => panels(), (p) => p.open.length === 1, 'the second panel')
    await answer('save')
    await until(files, (f) => f.length === 2 && f.every((x) => !x.startsWith('.')), 'two files')
    assert.deepEqual(files(), ['report (1).pdf', 'report.pdf'])
    assert.notEqual(read('report.pdf'), read('report (1).pdf'))
  })

  await part('P2', 'a download that does not ask never takes the name a panel suggests; a cancelled panel frees it', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await pageDownload(A('/as/plain.pdf'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await pageDownload(A('/as/plain.pdf'))
    await until(list, (l) => l[0].state === 'completed', 'the download that does not ask')
    assert.equal((await list())[0].filename, 'plain (1).pdf')
    await answer(null)
    await until(list, (l) => l.some((d) => d.state === 'cancelled'), 'cancelled')
    await pageDownload(A('/as/plain.pdf'))
    await until(files, (f) => f.includes('plain.pdf'), 'the freed name taken')
    assert.deepEqual(files(), ['plain (1).pdf', 'plain.pdf'])
  })

  await part('P3', 'a panel answered with a path another download is being saved to: the one that ends first has it, both are there', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await pageDownload(A('/slow/one.txt'))
    await until(() => panels(), (p) => p.open.length === 1, 'the first panel')
    await answer('save')
    await pageDownload(A('/as/two.txt'))
    await until(() => panels(), (p) => p.open.length === 1, 'the second panel')
    await answer(path.join(dir, 'ONE.txt'))
    await until(list, (l) => l[0].state === 'completed', 'the second download')
    letGo()
    await until(list, (l) => l.every((d) => d.state === 'completed'), 'both downloads')
    assert.deepEqual(files().sort(), ['ONE.txt', 'one (1).txt'], 'one replaced the other')
    assert.equal(read('one (1).txt'), HALF + HALF)
    assert.deepEqual((await list()).map((d) => d.taken ?? ''), ['', 'one.txt'])
  })

  await part('Q1', 'finished downloads carry the quarantine mark', async () => {
    await pageDownload(A('/as/tool.dmg'))
    await until(list, (l) => l[0]?.filename === 'tool.dmg' && l[0].state === 'completed', 'the plain download')
    const plain = mark(path.join(dir, 'tool.dmg'))
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await pageDownload(A('/as/asked.dmg'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await answer('save')
    await until(list, (l) => l[0].filename === 'asked.dmg' && l[0].state === 'completed', 'the asked download')
    const asked = mark(path.join(dir, 'asked.dmg'))
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await ev(
      ({ session }, [p, url]) => {
        globalThis.__swyr.requestDownload({ url, filename: 'sub/ext.dmg', partition: p })
        session.fromPartition(p).downloadURL(url)
      },
      [partition, A('/as/ext.dmg')]
    )
    await until(list, (l) => l[0].filename === 'ext.dmg' && l[0].state === 'completed', 'the extension download')
    const ext = mark(path.join(dir, 'sub/ext.dmg'))
    console.log('Q1 marks', JSON.stringify({ plain, asked, ext }))
    for (const [k, m] of Object.entries({ plain, asked, ext })) assert.match(m ?? 'no mark', /^[0-9a-f]{4};[0-9a-f]{8};lathe;/, k)
    // the first field's lowest bit: a file that came from the internet, not yet approved by the person (0x40)
    for (const m of [plain, asked, ext]) assert.equal(parseInt(m, 16) & 0x41, 1, m)
    assert.match(read('tool.dmg'), /^tool\.dmg #/, 'the file itself')
  })

  await part('C1', 'Clear on a failed download removes its partial file and frees its name', async () => {
    await pageDownload(A('/cut/part.bin'))
    await until(list, (l) => l[0]?.state === 'interrupted', 'the download failed', 30000)
    await sleep(500)
    assert.ok(files().length === 1, 'no partial file to begin with: ' + files())
    assert.match(mark(path.join(dir, files()[0])) ?? 'no mark', /;lathe;/, 'the part is not marked as downloaded')
    await t.dispatch('downloads.clear')
    assert.equal((await list()).length, 0)
    await until(files, (f) => f.length === 0, 'the partial file gone', 4000)
    await pageDownload(A('/as/part.bin'))
    await until(list, (l) => l[0]?.state === 'completed', 'the next download')
    assert.deepEqual(files(), ['part.bin'], 'the name was not freed')
  })

  await part('C2', 'closing a private window removes the partial files of its failed downloads', async () => {
    const priv = await t.dispatch('window.newIncognito', {})
    const w = await until(async () => (await t.state()).windows.find((x) => x.incognito || x.id === priv?.id || x.id === priv), Boolean, 'the private window')
    await ev((_e, [id, url]) => void globalThis.__swyr.dispatchIn(id, 'tab.new', { url }), [w.id, A('/private')])
    await until(() => page(A('/private')), Boolean, 'the private page')
    await sleep(500)
    await pageDownload(A('/cut/secret.bin'), A('/private'))
    await until(list, (l) => l[0]?.state === 'interrupted' && l[0].incognito === true, 'the private download failed', 30000)
    await sleep(500)
    assert.ok(files().length === 1, 'no partial file to begin with: ' + files())
    await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), w.id)
    await until(list, (l) => !l.some((d) => d.incognito), 'the private downloads forgotten')
    await until(files, (f) => f.length === 0, 'the partial file gone', 4000)
  })

  await part('R1', 'Retry of a download the person was asked about asks again', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    const other = tmpDir('swyr-dl42-other-')
    await pageDownload(A('/slow/chosen.txt'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await answer(path.join(other, 'mine.txt'))
    await t.dispatch('settings.set', { askDownloadLocation: false })
    const d = (await list())[0]
    await t.dispatch('downloads.cancel', { id: d.id })
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    await until(async () => ({ open: (await panels()).open, hits: hits.filter((h) => h.path === '/slow/chosen.txt').length }), (x) => x.hits === 2, 'asked the server again')
    await sleep(300)
    letGo()
    await until(async () => ({ open: (await panels()).open.length, files: files().filter((f) => !f.startsWith('.')) }), (x) => x.open === 1, 'the panel again (the file went into the downloads folder)', 5000)
    await answer(path.join(other, 'mine.txt'))
    await until(() => fs.readdirSync(other), (f) => f.length === 1, 'the file in the chosen folder')
    assert.deepEqual(files(), [])
  })

  await part('R2', 'Retry never saves another answer in place of the file (a form post retried as a plain request)', async () => {
    for (const action of ['/export', '/export-tag']) {
      hits.length = 0
      await ev(({ webContents }, [id, a]) => webContents.fromId(id).executeJavaScript(`(() => { const f = document.forms[0]; f.action = ${JSON.stringify(a)}; f.submit() })()`, true), [await page(A('/page')), action])
      await until(list, (l) => l[0]?.filename === 'export.csv' && l[0].state === 'interrupted', 'the export failed', 30000)
      await sleep(500)
      const d = (await list())[0]
      const how = await t.dispatch('downloads.retry', { id: d.id })
      await sleep(1500)
      const l = await list()
      console.log('R2', JSON.stringify({ action, how, hits, l: l.map((x) => ({ f: x.filename, s: x.state, noRetry: x.noRetry })), files: files() }))
      for (const f of files()) assert.doesNotMatch(read(f), /Sign in/, 'the sign-in page was saved as ' + f)
      assert.equal(l.length, 1, 'one row')
      assert.equal(l[0].state, 'interrupted', 'the row is not shown as failed')
      assert.equal(l[0].filename, 'export.csv')
      await t.dispatch('downloads.clear')
      await until(files, (f) => f.length === 0, 'no partial file left', 4000)
    }
  })

  await part('R3', 'no Retry button on a failed download that cannot start again', async () => {
    const locked = tmpDir('swyr-dl42-locked-')
    fs.chmodSync(locked, 0o555)
    try {
      await t.dispatch('settings.set', { downloadDirectory: locked })
      await t.dispatch('downloads.open', { show: true })
      await pageDownload('data:application/octet-stream;base64,ZGw0Mg==')
      await until(list, (l) => l[0]?.state === 'interrupted', 'the data: download failed')
      const data = (await list())[0]
      await pageDownload(A('/as/web.txt'))
      await until(list, (l) => l.length === 2 && l[0].state === 'interrupted', 'the web download failed')
      const web = (await list())[0]
      const button = (id) => shellJs(`(() => { const r = document.querySelector('[data-download="${id}"]'); return r ? Boolean(r.querySelector('[data-download-retry]')) : null })()`)
      await until(() => button(web.id), (b) => b === true, 'Retry on the web download')
      assert.equal(await button(data.id), false, 'a Retry button that does nothing')
      assert.equal(await t.dispatch('downloads.retry', { id: data.id }), false)
    } finally {
      fs.chmodSync(locked, 0o755)
      await t.dispatch('downloads.open', { show: false })
    }
  })

  const env = (k, v) => ev((_e, [k, v]) => void (v === null ? delete process.env[k] : (process.env[k] = v)), [k, v])

  await part('K1', 'a file saved to another disk carries the mark in its place', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await env('SWYR_TEST_OTHER_DISK', '1')
    try {
      const other = tmpDir('swyr-dl42-disk-')
      // answered after the file finished, and while it still runs
      await pageDownload(A('/as/image.dmg'))
      await until(() => panels(), (p) => p.open.length === 1, 'the panel')
      await until(files, (f) => f.length === 1, 'the hidden file')
      await sleep(500)
      await answer(path.join(other, 'image.dmg'))
      await until(list, (l) => l[0].state === 'completed', 'saved')
      await pageDownload(A('/slow/two.dmg'))
      await until(() => panels(), (p) => p.open.length === 1, 'the second panel')
      await answer(path.join(other, 'two.dmg'))
      letGo()
      await until(list, (l) => l.length === 2 && l[0].state === 'completed', 'the second saved')
      assert.deepEqual(fs.readdirSync(other).sort(), ['image.dmg', 'two.dmg'])
      assert.deepEqual(files(), [], 'a hidden file was left')
      for (const f of ['image.dmg', 'two.dmg']) assert.match(mark(path.join(other, f)) ?? 'no mark', /;lathe;/, f)
      assert.match(fs.readFileSync(path.join(other, 'image.dmg'), 'utf8'), /^image\.dmg #/)
    } finally {
      await env('SWYR_TEST_OTHER_DISK', null)
    }
  })

  await part('K2', 'a mark that could not be written shows; a disk without marks is no failure; nothing opens before the mark', async () => {
    try {
      await t.dispatch('downloads.open', { show: true })
      await env('SWYR_TEST_QUARANTINE', 'fail')
      await pageDownload(A('/as/plain.pdf'))
      const bad = (await until(list, (l) => l[0]?.state === 'completed', 'the unmarked download'))[0]
      assert.equal(bad.unmarked, true, 'nothing says the mark is missing')
      await until(() => shellJs(`document.querySelector('[data-download="${bad.id}"]')?.textContent ?? ''`), (x) => /Not checked by macOS/.test(x), 'the warning on the row')
      await t.dispatch('tab.new', { url: 'swyr://library/#downloads' })
      await until(
        () => ev(async ({ webContents }, i) => {
          for (const w of webContents.getAllWebContents().filter((x) => x.getURL().startsWith('swyr://library'))) {
            const text = await w.executeJavaScript(`document.querySelector('[data-library="downloads"] [data-download="${i}"]')?.textContent ?? ''`)
            if (text) return text
          }
          return ''
        }, bad.id),
        (x) => /Not checked by macOS/.test(x),
        'the warning in the Library'
      )
      assert.equal(await t.dispatch('downloads.openFile', { id: bad.id }), 'asks first')
      await env('SWYR_TEST_QUARANTINE', 'unsupported')
      await pageDownload(A('/as/other.pdf'))
      const none = (await until(list, (l) => l.length === 2 && l[0].state === 'completed', 'the download on a disk without marks'))[0]
      assert.equal(none.unmarked, undefined)
      assert.equal(none.dangerous, false)
      await env('SWYR_TEST_QUARANTINE', 'slow')
      await pageDownload(A('/as/slowly.pdf'))
      const running = await until(list, (l) => l.length === 3 && fs.existsSync(path.join(dir, 'slowly.pdf')), 'the file on disk', 5000)
      assert.equal(running[0].state, 'progressing', 'finished before it was marked')
      assert.equal(await t.dispatch('downloads.openFile', { id: running[0].id }), false, 'it opened before it was marked')
      const t0 = Date.now()
      await t.state()
      assert.ok(Date.now() - t0 < 1000, 'the app was held up')
      await until(list, (l) => l[0].state === 'completed', 'finished')
      assert.match(mark(path.join(dir, 'slowly.pdf')) ?? 'no mark', /;lathe;/)
    } finally {
      await env('SWYR_TEST_QUARANTINE', null)
      await t.dispatch('downloads.open', { show: false })
    }
  })

  await part('R4', 'a Retry whose answer comes after its time saves nothing and its row is back', async () => {
    await env('SWYR_TEST_RETRY_WAIT_MS', '1000')
    try {
      for (const name of ['signin.bin', 'file.bin']) {
        await t.dispatch('settings.set', { askDownloadLocation: true })
        const log = (await panels(true)).log.length
        await pageDownload(A('/late/' + name))
        await until(() => panels(), (p) => p.open.length === 1, 'the panel')
        await answer('save')
        await t.dispatch('settings.set', { askDownloadLocation: false })
        const d = (await list())[0]
        await t.dispatch('downloads.cancel', { id: d.id })
        await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
        lateNow = true
        assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
        await until(list, (l) => l.length === 1 && l[0].id === d.id, 'the failed row back in time', 1450)
        // the late answer
        await sleep(3000)
        const l = await list()
        assert.deepEqual(l.map((x) => [x.id, x.state]), [[d.id, 'cancelled']], 'the late answer was listed')
        assert.deepEqual(files(), [], 'the late answer was saved')
        assert.equal((await panels()).log.length, log + 1, 'the late answer asked where to save')
        await t.dispatch('downloads.clear')
        lateNow = false
      }
    } finally {
      lateNow = false
      await env('SWYR_TEST_RETRY_WAIT_MS', null)
    }
  })

  await part('R6', 'a cut download started over by the engine never becomes a sign-in page under the file\'s name', async () => {
    await pageDownload(A('/expire/data.bin'))
    await until(() => hits.filter((h) => h.path === '/expire/data.bin').length, (n) => n > 1, 'the engine asked again', 20000)
    await sleep(1500)
    const l = await list()
    assert.deepEqual(files(), [], 'saved: ' + (files()[0] && read(files()[0]).slice(0, 40)))
    assert.equal(l[0].state, 'interrupted')
  })

  const swapped = async (url, again) => {
    await pageDownload(A(url))
    if (again) {
      const d = (await until(list, (l) => l[0]?.state === 'interrupted' && url.includes('/' + l[0].filename), 'the download failed', 20000))[0]
      await sleep(300)
      assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'resumed')
    }
    const p = url.split('?')[0]
    await until(() => hits.filter((h) => h.path === p).length, (n) => n > 1, 'the server asked again', 20000)
    const l = await until(list, (l) => l[0].state !== 'progressing' && l[0].receivedBytes !== 0, 'the end', 15000)
    await sleep(300)
    return (await list())[0] ?? l[0]
  }

  await part('R7', 'a longer page after Retry, for a file whose size was never told, is not saved', async () => {
    const d = await swapped('/swap/nosize.bin?attached', true)
    assert.deepEqual(files(), [], 'saved')
    assert.equal(d.state, 'interrupted')
    assert.equal(d.noRetry, undefined, 'Retry stays available')
  })

  await part('R8', 'a longer page in place of a file that was no attachment is not saved, whether the engine or Retry started over', async () => {
    const engine = await swapped('/swap/plain.bin?sized', false)
    assert.deepEqual(files(), [], 'saved')
    assert.equal(engine.state, 'interrupted')
    assert.equal(engine.noRetry, undefined, 'Retry stays available')
    const disguised = await swapped('/swap/plain3.bin?sized&disguised', false)
    assert.deepEqual(files(), [], 'a page sent as a file was saved')
    assert.equal(disguised.state, 'interrupted')
    const retried = await swapped('/swap/plain2.bin?none', true)
    assert.deepEqual(files(), [], 'saved')
    assert.equal(retried.state, 'interrupted')
  })

  await part('R9', 'the rest of a file sent without its disposition is the file', async () => {
    const d = await swapped('/swap/rest.bin?attached&sized&rest', false)
    assert.ok(hits.some((h) => h.path === '/swap/rest.bin' && h.range), 'the server was not asked for the rest')
    assert.equal(d.state, 'completed')
    assert.equal(fs.statSync(path.join(dir, d.filename)).size, FULL)
  })

  await part('X1', 'a refused download removes its own file and nothing beside it', async () => {
    const partial = path.join(dir, 'beside.bin.crdownload')
    fs.writeFileSync(partial, 'another browser')
    const d = await swapped('/swap/beside.bin?attached&sized', false)
    assert.equal(d.state, 'interrupted')
    assert.deepEqual(files(), ['beside.bin.crdownload'], 'its own file stays, or the other one is gone')
    assert.equal(fs.readFileSync(partial, 'utf8'), 'another browser')
    // through a save panel, over an older file the person chose to replace: the older file stays
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    const old = path.join(dir, 'older.bin')
    fs.writeFileSync(old, 'older')
    await pageDownload(A('/swap/replace.bin?attached&sized'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await answer(old)
    await until(list, (l) => l[0].state === 'interrupted', 'refused', 20000)
    await sleep(300)
    assert.deepEqual(files(), ['beside.bin.crdownload', 'older.bin'])
    assert.equal(read('older.bin'), 'older')
  })

  await part('X2', 'to extensions a refused download is interrupted and has no file', async () => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/dl25') })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the test extension loaded')
    await ev(
      async ({ session, BrowserWindow }, [p, i]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/driver.html`)
        globalThis.__dl42Driver = w
      },
      [partition, ext.id]
    )
    const run = (step, args) => ev((_e, m) => globalThis.__dl42Driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), { type: 'run', step, args: args ?? {} })
    const call = (fn, ...args) => run('call', { ns: 'downloads', fn, args })
    await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker')
    try {
      // a Retry refused as it starts leaves no item behind: the extension can still list its downloads
      await ev(({ webContents }, id) => webContents.fromId(id).executeJavaScript(`(() => { const f = document.forms[0]; f.action = '/export'; f.submit() })()`, true), await page(A('/page')))
      const failedPost = (await until(list, (l) => l[0]?.filename === 'export.csv' && l[0].state === 'interrupted', 'the export failed', 30000))[0]
      await sleep(500)
      assert.equal(await t.dispatch('downloads.retry', { id: failedPost.id }), 'restarted')
      await until(list, (l) => l[0]?.id === failedPost.id, 'the Retry refused')
      await swapped('/swap/seen.bin?attached&sized', false)
      const found = await call('search', {})
      assert.ok(Array.isArray(found.ok), 'search: ' + JSON.stringify(found))
      const rec = found.ok.find((x) => x.url.includes('/swap/seen.bin'))
      const events = (await run('events')).filter((e) => e.id === rec.id)
      console.log('X2', JSON.stringify({ rec, states: events.map((e) => e.state) }))
      assert.equal(rec.state, 'interrupted')
      assert.equal(rec.filename, '')
      assert.equal(rec.exists, false)
      assert.ok(rec.error)
      assert.ok(!events.some((e) => e.state?.current === 'complete'), 'it was complete for a moment')
      assert.ok(events.some((e) => e.state?.current === 'interrupted'))
      // the person's own file at that path
      fs.writeFileSync(path.join(dir, 'seen.bin'), 'mine')
      const gone = await call('removeFile', rec.id)
      assert.ok(gone.err, 'removeFile took a refused download')
      assert.equal(read('seen.bin'), 'mine')
      // a good one is still complete, and can be removed
      await pageDownload(A('/as/good.bin'))
      await until(list, (l) => l[0].filename === 'good.bin' && l[0].state === 'completed', 'the good one')
      const good = (await call('search', {})).ok.find((x) => x.url.includes('/as/good.bin'))
      assert.equal(good.state, 'complete')
      assert.equal(good.filename, path.join(dir, 'good.bin'))
      assert.equal((await call('removeFile', good.id)).err, undefined)
      assert.equal(read('good.bin'), null)
    } finally {
      await ev(() => globalThis.__dl42Driver?.destroy())
    }
  })

  const sessionDownload = (url) =>
    ev(({ session }, [p, u]) => session.fromPartition(p).downloadURL(u), [partition, url])
  /** a cancelled download whose Retry gets no answer yet */
  const waitingRetry = async (name) => {
    lateNow = false
    await pageDownload(A('/late/' + name))
    await until(list, (l) => l[0]?.state === 'progressing' && l[0].filename === name, 'running')
    const d = (await list())[0]
    await t.dispatch('downloads.cancel', { id: d.id })
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    lateNow = true
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    return d
  }

  await part('R10', 'a Retry that got no answer is forgotten in the end', async () => {
    await env('SWYR_TEST_RETRY_WAIT_MS', '300')
    try {
      await waitingRetry('gone.bin')
      await sleep(900)
      // both times are over: this one is a new download
      await sessionDownload(A('/late/gone.bin'))
      await until(files, (f) => f.some((x) => read(x) === 'late file'), 'the later download saved', 5000)
    } finally {
      held?.destroy()
      lateNow = false
      await env('SWYR_TEST_RETRY_WAIT_MS', null)
    }
  })

  await part('R11', 'Clear drops waiting Retries', async () => {
    await env('SWYR_TEST_RETRY_WAIT_MS', '2000')
    try {
      await waitingRetry('signin.bin')
      await t.dispatch('downloads.clear')
      await sleep(2500)
      assert.deepEqual(await list(), [], 'a row came back')
      assert.deepEqual(files(), [], 'its answer was saved')
      // Clear Browsing Data
      await waitingRetry('signin.bin')
      await t.dispatch('browsingData.clear', { range: 'all', what: ['downloads'], history: false, cookies: false, cache: false, downloads: true })
      await sleep(2500)
      assert.deepEqual(await list(), [], 'a row came back after Clear Browsing Data')
    } finally {
      lateNow = false
      await env('SWYR_TEST_RETRY_WAIT_MS', null)
    }
  })

  await part('K6', 'Show in Finder waits for the mark', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    try {
      await pageDownload(A('/as/reveal.pdf'))
      const l = await until(list, (l) => l[0] && fs.existsSync(path.join(dir, 'reveal.pdf')), 'the file on disk', 5000)
      assert.equal(l[0].state, 'progressing')
      assert.equal(await t.dispatch('downloads.reveal', { id: l[0].id }), false)
      await until(list, (l) => l[0].state === 'completed', 'finished')
      assert.equal(await t.dispatch('downloads.reveal', { id: l[0].id }), true)
    } finally {
      await env('SWYR_TEST_QUARANTINE', null)
    }
  })

  await part('R5', 'a Retry refused because too many save panels wait keeps its row', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    const session = (url) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).session.downloadURL(u), [tabWc, url])
    const tabWc = await page(A('/page'))
    await session(A('/slow/kept.txt'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await answer('save')
    const d = (await list())[0]
    await t.dispatch('downloads.cancel', { id: d.id })
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    // Retry asks in no window, as these do: one on screen and three waiting
    for (let i = 0; i < 4; i++) await session(A('/as/wait' + i))
    await until(list, (l) => l.length === 5, 'the panels waiting')
    const refused = (await panels()).log.length
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    await until(() => panels(), (p) => p.log.length === refused + 1 && p.log.at(-1).refused, 'the Retry refused')
    letGo()
    const row = (await list()).find((x) => x.id === d.id)
    assert.equal(row?.state, 'cancelled', 'the row is gone')
    assert.equal(row.noRetry, undefined)
  })

  await part('O1', 'an overwrite of a shortened name never replaces another file', async () => {
    const long = 'z'.repeat(240)
    const start = (name) =>
      ev(
        ({ session }, [p, url, filename]) => {
          globalThis.__swyr.requestDownload({ url, filename, conflict: 'overwrite', partition: p })
          session.fromPartition(p).downloadURL(url)
        },
        [partition, A('/as/over'), name]
      )
    await start(long + 'A.txt')
    const first = (await until(list, (l) => l[0]?.state === 'completed', 'the first'))[0]
    const before = read(first.filename)
    await start(long + 'B.txt')
    await until(list, (l) => l.length === 2 && l[0].state === 'completed', 'the second')
    assert.equal(files().length, 2, 'the first was replaced')
    assert.equal(read(first.filename), before)
    // a name that was not shortened still overwrites
    await start('same.txt')
    await until(list, (l) => l.length === 3 && l[0].state === 'completed', 'same.txt')
    await start('same.txt')
    await until(list, (l) => l.length === 4 && l[0].state === 'completed', 'same.txt again')
    assert.equal(files().length, 3)
  })

  await part('L1', 'Library > Downloads shows no Retry on a download that cannot start again', async () => {
    const locked = tmpDir('swyr-dl42-locked-')
    fs.chmodSync(locked, 0o555)
    try {
      await t.dispatch('settings.set', { downloadDirectory: locked })
      await pageDownload('data:application/octet-stream;base64,ZGw0Mg==')
      await until(list, (l) => l[0]?.state === 'interrupted', 'the data: download failed')
      const data = (await list())[0]
      await pageDownload(A('/as/web.txt'))
      const web = (await until(list, (l) => l.length === 2 && l[0].state === 'interrupted', 'the web download failed'))[0]
      await t.dispatch('tab.new', { url: 'swyr://library/#downloads' })
      const button = (id) =>
        ev(async ({ webContents }, i) => {
          for (const w of webContents.getAllWebContents().filter((x) => x.getURL().startsWith('swyr://library'))) {
            const r = await w.executeJavaScript(`(() => { const r = document.querySelector('[data-library="downloads"] [data-download="${i}"]'); return r ? Boolean(r.querySelector('[title="Retry"]')) : null })()`)
            if (r !== null) return r
          }
          return null
        }, id)
      await until(() => button(web.id), (b) => b === true, 'Retry on the web download')
      assert.equal(await button(data.id), false, 'a Retry button that does nothing')
    } finally {
      fs.chmodSync(locked, 0o755)
    }
  })

  await part('N1', 'names that differ only in case, or in how an accent is written, at the same time: a file each', async () => {
    const names = ['Report.pdf', 'report.pdf', 'Caf\u00e9.pdf', 'Cafe\u0301.pdf']
    for (const n of names) await pageDownload(A('/slow/' + encodeURIComponent(n)))
    await until(list, (l) => l.length === names.length && slow.length === names.length, 'the downloads run')
    letGo()
    await until(list, (l) => l.every((d) => d.state === 'completed'), 'all finished')
    assert.equal(files().length, names.length, 'one replaced another: ' + JSON.stringify(files()))
  })

  await part('N2', 'a name longer than macOS allows is shortened, its type kept', async () => {
    const names = ['a'.repeat(300) + '.pdf', '\u6587'.repeat(120) + '.pdf', '\u{1f600}'.repeat(80) + '.dmg', 'b.' + 'c'.repeat(300)]
    for (const n of names) {
      await pageDownload(A('/as/' + encodeURIComponent(n)))
      const l = await until(list, (l) => l.length === names.indexOf(n) + 1 && l[0].state !== 'progressing', 'the long name')
      assert.equal(l[0].state, 'completed', n.slice(0, 10) + ' failed: ' + JSON.stringify(l[0].filename.length))
      assert.ok(Buffer.byteLength(l[0].filename) <= 255)
      assert.ok(!l[0].filename.includes('\ufffd'), 'cut inside a character')
      if (names.indexOf(n) < 3) assert.equal(path.extname(l[0].filename), path.extname(n))
      assert.equal(l[0].dangerous, n.endsWith('.dmg'))
    }
    // the same long name again: still a file of its own
    await pageDownload(A('/as/' + encodeURIComponent(names[0])))
    await until(list, (l) => l.length === 5 && l[0].state === 'completed', 'the long name again')
    assert.equal(files().length, 5)
  })

  await part('N3', 'name.ext to name (999).ext all there: none is replaced', async () => {
    fs.writeFileSync(path.join(dir, 'full.txt'), 'old')
    for (let i = 1; i < 1000; i++) fs.writeFileSync(path.join(dir, `full (${i}).txt`), 'old')
    await pageDownload(A('/as/full.txt'))
    await until(list, (l) => l[0]?.state === 'completed', 'the download')
    assert.equal(read('full (999).txt'), 'old', 'an existing file was replaced')
    assert.equal(files().length, 1001)
    assert.match((await list())[0].filename, /^full \(.+\)\.txt$/)
  })

  // last: it ends with the quit
  await part('K3', 'swyr quits while a finished, answered download is being marked: it is in its place, marked', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await pageDownload(A('/slow/last.dmg'))
    await until(() => panels(), (p) => p.open.length === 1, 'the panel')
    await answer('save')
    letGo()
    await until(files, (f) => f.some((x) => fs.statSync(path.join(dir, x)).size === 2 * HALF.length), 'the finished hidden file')
    await sleep(200)
    assert.equal((await list())[0].state, 'progressing')
    await t.close()
    t = null
    assert.deepEqual(files(), ['last.dmg'])
    assert.match(mark(path.join(dir, 'last.dmg')) ?? 'no mark', /;lathe;/)
  })
} finally {
  letGo()
  if (t) await t.close()
  server.close()
}
if (failed.length) {
  console.log(`\ndl42 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl42-e2e: all passed')
