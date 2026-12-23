// Finished downloads (BUGS.md rows 2351 and 2430). Hidden launch with a temporary profile and folder, the test
// extension and a local server; a save panel is answered through the test hook.
//   C1  Cancel in the list while a finished download without a save panel is being marked: search and onChanged say
//       interrupted by the person, for a page's download and for the extension's own
//   C2  the same Cancel for a file that has replaced an older one, by a save panel and by an extension's overwrite: the
//       downloaded file is removed and the older one is not brought back
// DL92_ONLY=C1 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl92', 5)
const only = (process.env.DL92_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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
  } finally {
    await env('SWYR_TEST_QUARANTINE', null)
    while ((await panels(false)).open.length) await answer(null)
    await t.dispatch('settings.set', { askDownloadLocation: false })
  }
}

// /as/NAME sends the file
const server = http.createServer((req, res) => {
  const [, kind, name = ''] = new URL(req.url, 'http://x').pathname.split('/')
  if (kind === 'as') return void (res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }), res.end('new ' + name))
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>dl92</title>')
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
const dir = tmpDir('swyr-dl92-dl-')
const at = (name) => path.join(dir, name)
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
let t = null
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const env = (k, v) => ev((_e, [k, v]) => void (v === null ? delete process.env[k] : (process.env[k] = v)), [k, v])
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const answer = (a) => ev((_e, x) => globalThis.__swyr.answerSavePanel(x), a)
const list = async () => (await t.state()).downloads

try {
  t = await launch({ log: process.env.DL92_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl92' && !s.windows[0].tabs[tab]?.loading, 'the page')
  const wc = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, A('/page'))
  const get = (p) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, A(p)])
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
      globalThis.__dl92Driver = w
    },
    [partition, ext.id]
  )
  const run = (step, args) => ev((_e, m) => globalThis.__dl92Driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), { type: 'run', step, args: args ?? {} })
  await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker')
  const call = (fn, ...args) => run('call', { ns: 'downloads', fn, args })
  const events = async (id) => (await run('events')).filter((e) => e.type === 'changed' && e.id === id)
  const record = async (p) => (await call('search', {})).ok.filter((d) => d.url.endsWith(p)).sort((a, b) => b.id - a.id)[0]

  /** the newest download's file is in its place and is still being marked */
  const inPlace = async (name, file) => {
    await until(() => read(file), (x) => x === 'new ' + name, 'the file in its place')
    // the engine's own end of it is told
    await sleep(300)
    const [d] = await list()
    assert.equal(d.url, A('/as/' + name))
    assert.equal(d.state, 'progressing', 'the test came too late')
    return d
  }

  await part('C1', 'extensions are told of a Cancel while a finished download is being marked', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    for (const own of [false, true]) {
      const name = own ? 'own.bin' : 'plain.bin'
      if (own) assert.equal((await call('download', { url: A('/as/' + name) })).err, undefined)
      else await get('/as/' + name)
      const d = await inPlace(name, at(name))
      const { id } = await record('/as/' + name)
      assert.equal(await t.dispatch('downloads.cancel', { id: d.id }), true)
      assert.equal(read(at(name)), null)
      const now = await record('/as/' + name)
      assert.deepEqual([now.state, now.error, now.filename, now.exists], ['interrupted', 'USER_CANCELED', '', false], name)
      const told = await until(() => events(id), (l) => l.some((e) => e.state?.current === 'interrupted'), name + ': the extension told', 3000)
      const last = told.findLast((e) => e.state)
      assert.equal(last.state.current, 'interrupted')
      assert.equal(last.error?.current, 'USER_CANCELED')
      assert.match((await call('removeFile', id)).err ?? '', /Download must be complete/)
      // the marking ends after the cancel
      await sleep(2000)
      assert.equal((await list())[0].state, 'cancelled')
      assert.equal((await record('/as/' + name)).state, 'interrupted')
      assert.equal((await events(id)).findLast((e) => e.state).state.current, 'interrupted')
    }
  })

  await part('C2', 'the same Cancel for a file that has replaced an older one', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    for (const panel of [true, false]) {
      const name = panel ? 'asked.bin' : 'over.bin'
      const file = at('older-' + name)
      fs.writeFileSync(file, 'older')
      if (panel) {
        await t.dispatch('settings.set', { askDownloadLocation: true })
        await panels(true)
        await get('/as/' + name)
        await until(() => panels(), (x) => x.open.length === 1, 'the panel')
        await answer(file)
      } else {
        await t.dispatch('settings.set', { askDownloadLocation: false })
        await panels(false)
        assert.equal((await call('download', { url: A('/as/' + name), filename: path.basename(file), conflictAction: 'overwrite' })).err, undefined)
      }
      const d = await inPlace(name, file)
      assert.equal(await t.dispatch('downloads.cancel', { id: d.id }), true)
      assert.equal(read(file), null)
      assert.equal((await list())[0].state, 'cancelled')
    }
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl92 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl92-e2e: all passed')
process.exit(0)
