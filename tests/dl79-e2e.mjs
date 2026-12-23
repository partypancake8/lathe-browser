// Downloads (BUGS.md rows 1174, 1175, 1181 and 1185). Hidden launches with a temporary profile and folders and a local
// server; a save panel is answered through the test hook.
//   N1  a name too long for macOS with a type of 41 bytes keeps that type; with a type too long to keep it has none, and
//       in both an earlier ".dmg" neither becomes the type nor brings the warning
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
