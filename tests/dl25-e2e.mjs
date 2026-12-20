// Extension downloads whose server answers with an error status (BUGS.md rows 1040 to 1041), in one hidden launch with
// a temporary profile and a local server only.
//   E1  target: a plain GET (the engine's own download) answered 404, 403 and 500 resolves with an id, and the item
//       ends "interrupted" with an error, no file is kept and swyr's downloads list shows it as interrupted
//   H1  a POST answered 404 (swyr's hop-by-hop path) does the same, and its error page is never saved
//   H2  a POST answered 500
//   H3  a GET with the extension's own header answered 403
//   H4  redirect chains that end in 404: a POST through two 307s, and a GET with a header through a 302
//   H5  a POST answered 304 (a 3xx with nothing to follow) is a failed download too, as the engine's own one is
//   C1  controls: a POST answered 200 and a GET with a header answered 200 still complete with the right bytes
// In every part no private copy is left in the temp folder the hop path uses (the app's TMPDIR).
// DL25_ONLY=H1,H2 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl25', 6)
const only = (process.env.DL25_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}

// ----- the local server: /errNNN answers status NNN with an error page (none for 304), /r307 and /r302 redirect
// (/r307a -> /r307b -> /err404, /r302 -> /err404), /ok answers a file
const hits = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  hits.push({ method: req.method, path: u.pathname, header: req.headers['x-dl25'] ?? null })
  const m = /^\/(?:plain|err)(\d{3})/.exec(u.pathname)
  if (m) {
    res.writeHead(Number(m[1]), { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="error-page.html"' })
    return void res.end(m[1] === '304' ? undefined : `<!doctype html><title>error ${m[1]}</title><p>error page ${m[1]}</p>`)
  }
  if (u.pathname === '/r307a') return void (res.writeHead(307, { location: '/r307b' }), res.end())
  if (u.pathname === '/r307b') return void (res.writeHead(307, { location: '/err404' }), res.end())
  if (u.pathname === '/r302') return void (res.writeHead(302, { location: '/err404' }), res.end())
  if (u.pathname === '/ok') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="ok.bin"' })
    return void res.end(`ok25 ${req.method} ${req.headers['x-dl25'] ?? '-'}\n`)
  }
  res.writeHead(404)
  res.end()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = `http://127.0.0.1:${server.address().port}`
const header = [{ name: 'x-dl25', value: 'h25' }]

const userData = tmpDir('swyr-dl25-')
const downloads = tmpDir('swyr-dl25-dl-')
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)).map((x) => e.name + '/' + x) : [e.name])) : [])
let t
try {
  t = await launch({ userData, log: process.env.DL25_LOG === '1' })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  async function until(fn, pred, label, ms = 15000) {
    const t0 = Date.now()
    let last
    while (Date.now() - t0 < ms) {
      last = await fn()
      if (pred(last)) return last
      await sleep(150)
    }
    throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
  }
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { downloadDirectory: downloads })
  const profile = (await t.state()).profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/dl25') })
  const extId = ext?.id ?? ''
  // the folder the hop path makes its private copies in (the main process's temp folder)
  const appTemp = (await ev(() => process.env.TMPDIR || null)) ?? os.tmpdir()
  const copies = () => fs.readdirSync(appTemp).filter((x) => x.startsWith('swyr-ext-download-'))
  const copiesBefore = new Set(copies())
  const newCopies = () => copies().filter((x) => !copiesBefore.has(x))
  const run = (step, args) =>
    Promise.race([
      ev((_e, [n, a]) => globalThis.__dl25Driver?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [step, args ?? {}]),
      sleep(25000).then(() => ({ error: 'no answer' }))
    ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const call = (ns, fn, ...args) => run('call', { ns, fn, args })
  if (/^[a-p]{32}$/.test(extId)) {
    await ev(
      async ({ session, BrowserWindow }, [p, i]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/driver.html`)
        globalThis.__dl25Driver = w
      },
      [partition, extId]
    )
    await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker', 15000)
  }

  /** downloads.download, then its record once it has ended, the events the extension saw for it and the list entry */
  const download = async (opts) => {
    const r = await call('downloads', 'download', opts)
    if (typeof r?.ok !== 'number') return { started: r }
    const rec = await until(async () => (await call('downloads', 'search', { id: r.ok })).ok?.[0], (d) => d && d.state !== 'in_progress', 'download ' + opts.url, 15000).catch(() => null)
    const events = ((await run('events')) ?? []).filter?.((e) => e.id === r.ok) ?? []
    const listed = await until(async () => (await t.state()).downloads?.find((d) => d.url === opts.url && d.filename === path.basename(opts.filename)), (d) => d && d.state !== 'progressing', 'the list entry', 5000).catch(() => null)
    return { started: r, rec, events, listed }
  }

  /** a download that must fail as the engine's own one does: an id, interrupted, no file, listed as interrupted */
  const expectFailed = async (label, opts, folder) => {
    const got = await download(opts)
    // the private copy is removed once the download ends (asynchronously)
    const left = await until(async () => newCopies(), (x) => x.length === 0, 'no private copy', 4000).catch(() => newCopies())
    const files = walk(path.join(downloads, folder))
    console.log(label, JSON.stringify({ started: got.started, state: got.rec?.state, error: got.rec?.error, exists: got.rec?.exists, events: got.events, listed: got.listed && { state: got.listed.state }, files, left }))
    assert.equal(typeof got.started?.ok, 'number', 'downloads.download did not resolve with an id: ' + JSON.stringify(got.started))
    assert.equal(got.rec?.state, 'interrupted', 'the download was not reported as failed: ' + JSON.stringify(got.rec))
    assert.ok(got.rec?.error, 'no error for the failed download')
    assert.equal(got.rec?.exists, false, 'the download says its file exists')
    assert.ok(got.events.some((e) => e.type === 'changed' && e.state?.current === 'interrupted'), 'onChanged never said interrupted: ' + JSON.stringify(got.events))
    assert.deepEqual(files, [], 'a file was written to the downloads folder (the error page)')
    assert.deepEqual(left, [], 'a private copy was left in the temp folder')
    assert.equal(got.listed?.state, 'interrupted', 'swyr\'s downloads list does not show it as failed: ' + JSON.stringify(got.listed))
    return got
  }

  await part('E1', 'target: a plain GET answered 404, 403 or 500 (the engine\'s own download) ends interrupted, no file, listed as failed', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded: ' + JSON.stringify(ext))
    for (const s of [404, 403, 500]) await expectFailed('E1 ' + s, { url: `${A}/plain${s}`, filename: `e1/plain${s}.bin` }, 'e1')
  })

  await part('H1', 'a POST answered 404 is a failed download, its error page never saved', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    hits.length = 0
    await expectFailed('H1', { url: `${A}/err404`, method: 'POST', body: 'a=1', filename: 'h1/post404.bin' }, 'h1')
    assert.ok(hits.some((h) => h.method === 'POST' && h.path === '/err404'), 'the POST did not reach the server')
  })

  await part('H2', 'a POST answered 500 is a failed download', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    await expectFailed('H2', { url: `${A}/err500`, method: 'POST', body: 'a=1', filename: 'h2/post500.bin' }, 'h2')
  })

  await part('H3', 'a GET with the extension\'s own header answered 403 is a failed download', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    hits.length = 0
    await expectFailed('H3', { url: `${A}/err403`, headers: header, filename: 'h3/get403.bin' }, 'h3')
    assert.ok(hits.some((h) => h.method === 'GET' && h.path === '/err403' && h.header === 'h25'), 'the GET with the header did not reach the server')
  })

  await part('H4', 'redirect chains ending in 404 (a POST through two 307s, a GET with a header through a 302) are failed downloads', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    hits.length = 0
    await expectFailed('H4 post', { url: `${A}/r307a`, method: 'POST', body: 'a=1', filename: 'h4/post.bin' }, 'h4')
    await expectFailed('H4 get', { url: `${A}/r302`, headers: header, filename: 'h4/get.bin' }, 'h4')
    assert.ok(hits.some((h) => h.method === 'POST' && h.path === '/err404'), 'the POST chain did not reach its end: ' + JSON.stringify(hits))
    assert.ok(hits.some((h) => h.method === 'GET' && h.path === '/err404'), 'the GET chain did not reach its end: ' + JSON.stringify(hits))
  })

  await part('H5', 'a POST answered 304 (a 3xx with nothing to follow) is a failed download', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    await expectFailed('H5', { url: `${A}/err304`, method: 'POST', body: 'a=1', filename: 'h5/post304.bin' }, 'h5')
  })

  await part('C1', 'controls: a POST answered 200 and a GET with a header answered 200 complete with the right bytes', async () => {
    assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
    const post = await download({ url: `${A}/ok`, method: 'POST', body: 'a=1', filename: 'c1/post.bin' })
    const get = await download({ url: `${A}/ok`, headers: header, filename: 'c1/get.bin' })
    const left = await until(async () => newCopies(), (x) => x.length === 0, 'no private copy', 4000).catch(() => newCopies())
    const read = (rec) => (rec?.filename && fs.existsSync(rec.filename) ? fs.readFileSync(rec.filename, 'utf8') : null)
    console.log('C1', JSON.stringify({ post: post.rec?.state, get: get.rec?.state, files: walk(path.join(downloads, 'c1')), left }))
    assert.equal(post.rec?.state, 'complete', 'the POST did not complete: ' + JSON.stringify(post))
    assert.equal(read(post.rec), 'ok25 POST -\n', 'the POST saved the wrong bytes')
    assert.equal(get.rec?.state, 'complete', 'the GET with a header did not complete: ' + JSON.stringify(get))
    assert.equal(read(get.rec), 'ok25 GET h25\n', 'the GET with a header saved the wrong bytes')
    assert.equal(post.listed?.state, 'completed', 'the list does not show the POST as completed')
    assert.deepEqual(left, [], 'a private copy was left in the temp folder')
  })
} finally {
  if (t) await t.close({ keepProfile: true }).catch(() => undefined)
  server.close()
  fs.rmSync(userData, { recursive: true, force: true })
  fs.rmSync(downloads, { recursive: true, force: true })
}
if (failed.length) {
  console.log(`\ndl25 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl25-e2e: all passed')
