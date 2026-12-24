// An extension's download that overwrites a file (BUGS.md rows 2401 and 2422), and partial files at a quit (row 2590). Hidden launch with a temporary profile and
// folder, the test extension and a local server that cuts each download once after its first part.
//   K1  the rest comes without a disposition and the older file began with other bytes: the new file is kept, with the
//       older file's permissions; while it runs the older file is there and extensions read its path
//   R1  started over, a sign-in page comes: refused, and the older file is as it was
//   R2  the same when the older file is a web page and the page is sent under the file's type and disposition
//   Q1  a quit while such a download runs leaves the older file and no hidden one
//   Q2  the same quit removes the partial file of a failed download whose name an empty file held for a moment (stood in for)
// DL109_ONLY=K1 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl109', 5)
const only = (process.env.DL109_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 12).join('\n    '))
  }
}

// an extension's download asks twice: once to check where the address leads (that answer's body is not read), then for the
// file. Both get a first part, and the second is cut when cut() is called; asked again after that:
// /cut/NAME is cut each time, and can be gone on with
// /rest/NAME sends the rest without a disposition; /page/NAME a page; /typed/NAME a page under the file's type and disposition
const HALF = 64 * 1024
const FULL = 300 * 1024
const PAGE = '<!doctype html><title>Sign in</title>'
const NEW = Buffer.alloc(FULL, 7)
const hits = []
const asked = (p) => hits.filter((h) => h === p).length
let cut = () => undefined
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const [, kind, name = ''] = pathname.split('/')
  const type = { 'content-type': 'application/octet-stream' }
  const attached = { ...type, 'content-disposition': `attachment; filename="${name}"` }
  const page = { 'content-type': 'text/html; charset=utf-8' }
  if (!name) return void (res.writeHead(200, page), res.end('<!doctype html><title>dl109</title>'))
  const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
  const keeps = kind === 'rest' || kind === 'cut' ? { 'accept-ranges': 'bytes', etag: '"dl109"' } : {}
  hits.push(pathname)
  if (kind === 'cut') {
    res.writeHead(from ? 206 : 200, { ...attached, ...keeps, 'content-length': FULL - from, ...(from ? { 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` } : {}) })
    res.write(NEW.subarray(from, from + (from ? 16 : HALF)))
    return void setTimeout(() => req.socket.destroy(), 200)
  }
  if (asked(pathname) <= 2) {
    res.writeHead(200, { ...attached, ...keeps, 'content-length': FULL })
    res.write(NEW.subarray(0, HALF))
    cut = () => req.socket.destroy()
    return
  }
  if (kind === 'page') return void (res.writeHead(200, page), res.end(PAGE))
  if (kind === 'typed') return void (res.writeHead(200, attached), res.end(PAGE))
  res.writeHead(from ? 206 : 200, { ...type, ...keeps, 'content-length': FULL - from, ...(from ? { 'content-range': `bytes ${from}-${FULL - 1}/${FULL}` } : {}) })
  res.end(NEW.subarray(from))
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
const dir = tmpDir('swyr-dl109-dl-')
const at = (name) => path.join(dir, name)
const files = () => fs.readdirSync(dir).sort()
let t = null
/** the files after the quit of Q1 */
let left = null
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const list = async () => (await t.state()).downloads

try {
  t = await launch({ log: process.env.DL109_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl109' && !s.windows[0].tabs[tab]?.loading, 'the page')
  const partition = await ev(() => {
    const p = globalThis.__swyr.getState().profiles.find((x) => !x.incognito)
    return p.partition || `persist:profile-${p.id}`
  })
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/dl25') })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the test extension loaded')
  await ev(
    async ({ session, BrowserWindow }, [p, i]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/driver.html`)
      globalThis.__dl109Driver = w
    },
    [partition, ext.id]
  )
  const run = (step, args) => ev((_e, m) => globalThis.__dl109Driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), { type: 'run', step, args: args ?? {} })
  await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker')
  const call = (fn, ...args) => run('call', { ns: 'downloads', fn, args })
  const record = async (p) => (await call('search', {})).ok.find((d) => d.url === A(p))

  /** an older file, and the extension's download that is to replace it, cut and gone on with, up to its end */
  const overwrite = async (p, text) => {
    const file = at(path.basename(p))
    for (const f of files()) fs.unlinkSync(at(f))
    fs.writeFileSync(file, text)
    fs.chmodSync(file, 0o640)
    assert.equal((await call('download', { url: A(p), filename: path.basename(p), conflictAction: 'overwrite' })).err, undefined)
    await until(list, (l) => l[0]?.url === A(p) && l[0].receivedBytes === HALF, 'the first part')
    assert.equal(asked(p), 2, 'the first part is not from the request that is cut')
    assert.equal(fs.readFileSync(file, 'utf8'), text)
    assert.equal(await record(p).then((r) => r.filename), file)
    cut()
    await until(list, (l) => l[0].state === 'completed' || (l[0].state === 'interrupted' && asked(p) > 2), 'its end')
    // read again after this: it is also interrupted right before it goes on, and what is removed is gone by then
    await sleep(1500)
    return { file, state: (await list())[0].state, told: await record(p) }
  }
  const refused = async (p, text) => {
    const { file, state, told } = await overwrite(p, text)
    assert.equal(state, 'interrupted')
    assert.deepEqual([told.state, told.error, told.filename], ['interrupted', 'SERVER_BAD_CONTENT', ''])
    assert.deepEqual(files(), [path.basename(file)])
    assert.equal(fs.readFileSync(file, 'utf8'), text)
  }

  await part('K1', 'the file asked for is kept when the older file began with other bytes', async () => {
    const { file, state, told } = await overwrite('/rest/kept.bin', 'older')
    assert.equal(asked('/rest/kept.bin'), 3, 'the server was not asked for the rest')
    assert.equal(state, 'completed')
    assert.deepEqual([told.state, told.filename, told.exists], ['complete', file, true])
    assert.deepEqual(files(), ['kept.bin'])
    assert.ok(fs.readFileSync(file).equals(NEW))
    assert.equal(fs.statSync(file).mode & 0o777, 0o640)
  })

  await part('R1', 'a page in place of the file is refused and the older file is as it was', () => refused('/page/older.bin', 'older'))

  await part('R2', 'a page under the type of the file is refused when the older file is a page too', () => refused('/typed/page.bin', '<!doctype html><title>older</title>'))
  await part('Q1', 'a quit leaves the older file of a running download and no hidden file', async () => {
    for (const f of files()) fs.unlinkSync(at(f))
    // the failed download of Q2, which is looked at after the same quit
    const failing = at('failing.bin')
    const empty = path.join(tmpDir('swyr-dl109-empty-'), 'empty')
    fs.writeFileSync(empty, '')
    // the first look at the partial file's path finds another, empty file there, as when the engine moves its file there
    await ev((_e, [file, empty]) => {
      const fs = process.getBuiltinModule('node:fs')
      const real = fs.lstatSync
      let looks = 0
      globalThis.__dl109Looks = () => looks
      fs.lstatSync = (p, ...rest) => {
        const st = real(p, ...rest)
        if (p !== file || looks > 1) return st
        if (!looks++) setImmediate(() => (looks = 2))
        else looks = 1
        return real(empty, ...rest)
      }
    }, [failing, empty])
    await ev(({ webContents }, [from, u]) => void webContents.getAllWebContents().find((w) => w.getURL() === from).downloadURL(u), [A('/page'), A('/cut/failing.bin')])
    await until(list, (l) => l[0]?.url === A('/cut/failing.bin') && l[0].state === 'interrupted', 'the failed download', 30000)
    assert.equal(await ev(() => globalThis.__dl109Looks()), 2, 'the empty file was not seen')
    fs.writeFileSync(at('running.bin'), 'older')
    assert.equal((await call('download', { url: A('/rest/running.bin'), filename: 'running.bin', conflictAction: 'overwrite' })).err, undefined)
    await until(list, (l) => l[0]?.url === A('/rest/running.bin') && l[0].receivedBytes === HALF, 'the first part')
    const [hidden, ...others] = files()
    assert.match(hidden, /^\.swyr-saving-/)
    assert.deepEqual(others, ['failing.bin', 'running.bin'])
    await t.close()
    t = null
    left = files()
    assert.deepEqual(left.filter((f) => f !== 'failing.bin'), ['running.bin'])
    assert.equal(fs.readFileSync(at('running.bin'), 'utf8'), 'older')
  })

  await part('Q2', 'the quit removed the partial file whose name an empty file held first', async () => {
    assert.ok(left, 'Q1 did not come to its quit')
    assert.ok(!left.includes('failing.bin'))
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl109 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl109-e2e: all passed')
process.exit(0)
