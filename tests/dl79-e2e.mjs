// Downloads (BUGS.md rows 1174, 1181 and 1185). Hidden launches with a temporary profile and folders and a local
// server; a save panel is answered through the test hook.
//   N1  a name too long for macOS with a type of 41 bytes keeps that type; with a type too long to keep it has none, and
//       in both an earlier ".dmg" neither becomes the type nor brings the warning
//   Q1  swyr quits while a finished file is being copied as to another disk: it has its chosen name in the downloads
//       folder, beside a file of that name that was there, and the older file at the path answered stays
//   Q2  swyr quits when the copy has its name and the hidden file is not removed yet: one file, in its place
//   Q3  as Q2, but the other disk's folder is gone at the quit: the file is kept in the downloads folder, under its
//       chosen name
// DL79_ONLY=N1 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl79', 5)
const only = (process.env.DL79_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let t = null
let dir = ''
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    if (!t) await start()
    dir = tmpDir('swyr-dl79-dl-')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    await t.dispatch('downloads.clear')
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}

// /as/NAME sends the file
const server = http.createServer((req, res) => {
  const [, kind, raw = ''] = new URL(req.url, 'http://x').pathname.split('/')
  const name = decodeURIComponent(raw)
  const attached = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }
  if (kind === 'as') return void (res.writeHead(200, attached), res.end('new file'))
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>dl79</title>')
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
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const list = async () => (await t.state()).downloads
let wc = 0
const get = (p) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, A(p)])

/** a finished download answered with a path "on another disk", its file being marked for a while */
const toOtherDisk = async (name, target) => {
  await ev(() => void Object.assign(process.env, { SWYR_TEST_QUARANTINE: 'slow', SWYR_TEST_OTHER_DISK: '1' }))
  await t.dispatch('settings.set', { askDownloadLocation: true })
  await ev(() => globalThis.__swyr.savePanels(true))
  await get('/as/' + name)
  await until(() => ev(() => globalThis.__swyr.savePanels().open.length), (n) => n === 1, 'the panel')
  await until(files, (f) => f.some((x) => x.startsWith('.swyr-saving-') && fs.statSync(path.join(dir, x)).size === 8), 'the finished hidden file')
  await ev((_e, p) => globalThis.__swyr.answerSavePanel(p), target)
}
/** the hidden file's removal does not come before the quit */
const holdRemoval = () =>
  ev(() => {
    const { promises } = process.getBuiltinModule('node:fs')
    const real = promises.unlink
    promises.unlink = (p, ...rest) => (String(p).includes('.swyr-saving-') ? new Promise(() => undefined) : real(p, ...rest))
  })
const quit = async () => {
  await t.close()
  t = null
}

async function start() {
  t = await launch({ log: process.env.DL79_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl79' && !s.windows[0].tabs[tab]?.loading, 'the page')
  wc = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, A('/page'))
}

try {
  await part('N1', 'a long name keeps its whole type or has none', async () => {
    for (const type of ['.' + 'x'.repeat(40), '.' + 'x'.repeat(300)]) {
      const name = 'a'.repeat(225) + '.dmg' + type
      await get('/as/' + name)
      const [d] = await until(list, (l) => l[0]?.url.endsWith(name) && l[0].state !== 'progressing', 'the download')
      assert.equal(d.state, 'completed')
      assert.equal(path.extname(d.filename), type.length < 100 ? type : '', d.filename)
      assert.equal(d.dangerous, false, 'a warning for a type the server did not send')
      assert.ok(files().includes(d.filename))
    }
    // the type that counts is the last one
    await get('/as/' + 'b'.repeat(225) + '.' + 'x'.repeat(40) + '.dmg')
    const [d] = await until(list, (l) => l.length === 3 && l[0].state === 'completed', 'the third download')
    assert.equal(path.extname(d.filename), '.dmg')
    assert.equal(d.dangerous, true)
  })

  // these end with the quit
  await part('Q1', 'a quit during the copy to another disk leaves the file under its chosen name', async () => {
    const other = tmpDir('swyr-dl79-disk-')
    fs.writeFileSync(path.join(other, 'chosen.bin'), 'older')
    fs.writeFileSync(path.join(dir, 'chosen.bin'), 'not swyr')
    await toOtherDisk('sent.bin', path.join(other, 'chosen.bin'))
    await until(() => files(other), (f) => f.length === 2, 'the copy')
    assert.equal((await list())[0].state, 'progressing', 'the test came too late')
    await quit()
    assert.deepEqual(files(), ['chosen (1).bin', 'chosen.bin'])
    assert.equal(fs.readFileSync(path.join(dir, 'chosen (1).bin'), 'utf8'), 'new file')
    assert.equal(fs.readFileSync(path.join(dir, 'chosen.bin'), 'utf8'), 'not swyr')
    assert.deepEqual(files(other), ['chosen.bin'])
    assert.equal(fs.readFileSync(path.join(other, 'chosen.bin'), 'utf8'), 'older')
  })

  await part('Q2', 'a quit right after the copy has its name leaves one file', async () => {
    const other = tmpDir('swyr-dl79-disk-')
    await holdRemoval()
    await toOtherDisk('sent.bin', path.join(other, 'chosen.bin'))
    await until(() => files(other), (f) => f.join() === 'chosen.bin', 'the copy in its place')
    assert.equal(files().length, 1, 'the test came too late')
    await quit()
    assert.deepEqual(files(), [])
    assert.equal(fs.readFileSync(path.join(other, 'chosen.bin'), 'utf8'), 'new file')
  })

  await part('Q3', 'a quit when the other disk has gone keeps the file', async () => {
    const other = tmpDir('swyr-dl79-disk-')
    await holdRemoval()
    await toOtherDisk('sent.bin', path.join(other, 'chosen.bin'))
    await until(() => files(other), (f) => f.join() === 'chosen.bin', 'the copy in its place')
    assert.equal(files().length, 1, 'the test came too late')
    const away = path.join(tmpDir('swyr-dl79-away-'), 'disk')
    fs.renameSync(other, away)
    await quit()
    assert.deepEqual(files(), ['chosen.bin'])
    assert.equal(fs.readFileSync(path.join(dir, 'chosen.bin'), 'utf8'), 'new file')
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl79 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl79-e2e: all passed')
process.exit(0)
