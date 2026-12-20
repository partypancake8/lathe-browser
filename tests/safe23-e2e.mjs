// Safety notes (BUGS.md rows 1000 to 1005), in one hidden launch with a temporary profile and local servers only.
//   S1  an extension download's own request headers never follow a redirect to another origin (the probe requests
//       and the download itself); a redirect on the same origin keeps them
//   S2  a GET download with the extension's own headers whose file address works only once (200, then 410)
//       downloads: it is fetched once, each redirect checked before it is asked (a GET without headers still asks
//       the file address twice: the check, then the download)
//   S1x a server that answers HEAD with the file but GET with a redirect to another origin: the redirect is checked
//       before it is asked and asked without the extension's header
//   S2x the same with the GET redirected to a host on this machine the extension's host permission does not name:
//       nothing reaches it, with or without headers
//   S3  a session-cookie copy whose live cookies cannot be read is removed when a session cookie was removed since
//       (a sign-out), so the sign-out is not undone at the next launch (otherwise the last good copy stays: core2 C24)
//   S4  a file name ending in invisible characters (no-break and zero-width spaces, direction marks, controls) is
//       judged by the type before them (S4u), and an extension's file name is saved without them (S4)
//   S5  the internal-address check covers protocol-assignment, multicast, reserved and broadcast IPv4 and IPv6
//       multicast addresses, mapped forms judged by their IPv4 address; public addresses stay public
//   S6  identity.launchWebAuthFlow refuses a plain http start address (nothing opens), except on this machine
// SAFE23_ONLY=S1,S2 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { isDangerousDownload } from '../src/main/security/urlPolicy.ts'
import { isInternalAddress, isInternalHost } from '../src/main/extensions/api/patterns.ts'

watchdog('safe23', 8)
const only = (process.env.SAFE23_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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

// ----- unit parts (no launch)
await part('S4u', 'a dangerous type followed by invisible characters is still dangerous', async () => {
  const tails = ['\u00a0', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2060', '\ufeff', '\u00ad', '\u202e', '\u2066', '\u3000', '\u2007', '\u0007', '\u001f', '\u0085', '\u200b.\u00a0', ' .\u200b']
  const wrong = []
  for (const tail of tails) for (const base of ['setup.pkg', 'run.command', 'Install.app']) if (!isDangerousDownload(base + tail)) wrong.push(JSON.stringify(base + tail))
  assert.deepEqual(wrong, [], 'judged safe')
  for (const f of ['report.pdf\u200b', 'photo.png\u00a0', 'notes.txt.\u200b', 'pkg\u200b']) assert.equal(isDangerousDownload(f), false, JSON.stringify(f))
})

await part('S5', 'internal addresses: the missing reserved ranges are internal, public addresses stay public', async () => {
  const internal = [
    '0.0.0.0', '0.1.2.3', '100.64.0.1', '100.127.255.254', '192.0.0.1', '192.0.0.170', '224.0.0.1', '239.255.255.250', '240.0.0.1', '250.1.2.3', '255.255.255.255',
    '127.0.0.1', '10.1.1.1', '::', '::1', 'fc00::1', 'fdff::2', 'fe80::1', 'febf::1', 'ff02::1', 'ff05::1:3', 'ff0e::1',
    '64:ff9b::a00:1', '64:ff9b::192.168.1.1', '::ffff:10.0.0.1', '::ffff:224.0.0.1', '::ffff:255.255.255.255', '::ffff:c000:1', '64:ff9b::e000:1'
  ]
  const external = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '192.0.1.1', '192.1.0.1', '223.255.255.255', '100.128.0.1']
  const wrongIn = internal.filter((a) => !isInternalAddress(a))
  const wrongOut = external.filter((a) => isInternalAddress(a))
  assert.deepEqual({ wrongIn, wrongOut }, { wrongIn: [], wrongOut: [] })
  for (const h of ['224.0.0.1', '[ff02::1]', '255.255.255.255']) assert.equal(isInternalHost(h), true, h)
})

// ----- local servers: A and B are two origins (two ports)
const hits = []
const handler = (name) => (req, res) => {
  const u = new URL(req.url, 'http://x')
  hits.push({ server: name, method: req.method, path: u.pathname, token: req.headers['x-swyr-token'] ?? null })
  const file = (body, filename) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' })
    res.end(body)
  }
  if (u.pathname === '/s1-cross') return void (res.writeHead(302, { location: `${B}/s1-file` }), res.end())
  if (u.pathname === '/s1-same') return void (res.writeHead(302, { location: `${A}/s1-samefile` }), res.end())
  if (u.pathname === '/s1-file') return file('s1 cross\n', 's1-cross.bin')
  if (u.pathname === '/s1-samefile') return file('s1 same\n', 's1-same.bin')
  // S1x, S2x: HEAD answers with the file, GET redirects (to another origin, to a host on this machine)
  if (u.pathname === '/s1x' || u.pathname === '/s2x') {
    if (req.method === 'HEAD') return void (res.writeHead(200, { 'content-type': 'application/octet-stream' }), res.end())
    const to = u.pathname === '/s1x' ? `${B}/s1x-file` : `http://localhost:${serverC.address().port}/s2x-inside`
    return void (res.writeHead(302, { location: to }), res.end())
  }
  if (u.pathname === '/s1x-file') return file('s1x\n', 's1x.bin')
  if (u.pathname === '/s2-start') return void (res.writeHead(302, { location: `${A}/s2-once` }), res.end())
  if (u.pathname === '/s2-once' || u.pathname === '/s2-direct') {
    // a link that works once: the first GET gets the file, every later one 410 (HEAD answers what GET would, uncounted)
    if (req.method === 'HEAD') return void (res.writeHead(used.has(u.pathname) ? 410 : 200, { 'content-type': 'application/octet-stream' }), res.end())
    if (req.method === 'GET' && !used.has(u.pathname)) {
      used.add(u.pathname)
      return file('once23\n', u.pathname.slice(1) + '.bin')
    }
    return void (res.writeHead(410, { 'content-type': 'text/plain' }), res.end('gone'))
  }
  if (u.pathname === '/s4-file') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename*=UTF-8''s4-setup.pkg%E2%80%8B`, 'cache-control': 'no-store' })
    return res.end('s4\n')
  }
  if (u.pathname === '/s6-auth') return void (res.writeHead(302, { location: `https://${extId}.chromiumapp.org/cb?code=s6` }), res.end())
  if (u.pathname === '/s3-set') return void (res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['s3_signin=1; Path=/'] }), res.end('<!doctype html><title>s3set</title>'))
  if (u.pathname === '/s3-signout') return void (res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['s3_signin=; Path=/; Max-Age=0'] }), res.end('<!doctype html><title>s3signout</title>'))
  const t = u.pathname.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${t}</title><p>${t}</p>`)
}
const used = new Set()
const serverA = http.createServer(handler('A'))
const serverB = http.createServer(handler('B'))
// S2x: a host on this machine (reached as localhost: the extension's host permission names 127.0.0.1 only)
const serverC = http.createServer((req, res) => {
  hits.push({ server: 'C', method: req.method, path: new URL(req.url, 'http://x').pathname, token: req.headers['x-swyr-token'] ?? null })
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="inside.bin"' })
  res.end('inside\n')
})
await new Promise((r) => serverC.listen(0, '127.0.0.1', r))
await new Promise((r) => serverA.listen(0, '127.0.0.1', r))
await new Promise((r) => serverB.listen(0, '127.0.0.1', r))
const A = `http://127.0.0.1:${serverA.address().port}`
const B = `http://127.0.0.1:${serverB.address().port}`
let extId = ''

const needsLaunch = !only.length || only.some((x) => ['S1', 'S1x', 'S2', 'S2x', 'S3', 'S4', 'S6'].includes(x))
const userData = tmpDir('swyr-safe23-')
const downloads = tmpDir('swyr-safe23-dl-')
const cookieKey = crypto.randomBytes(32)
process.env.SWYR_TEST_COOKIE_KEY = cookieKey.toString('hex')
process.env.SWYR_TEST_HOST_RULES = 'MAP auth23.test 127.0.0.1'
let t
try {
  if (needsLaunch) {
    t = await launch({ userData, log: process.env.SAFE23_LOG === '1' })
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
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/safe23') })
    extId = ext?.id ?? ''
    const run = (step, args) =>
      Promise.race([
        ev((_e, [n, a]) => globalThis.__safe23Driver?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [step, args ?? {}]),
        sleep(25000).then(() => ({ error: 'no answer' }))
      ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
    const call = (ns, fn, ...args) => run('call', { ns, fn, args })
    if (/^[a-p]{32}$/.test(extId)) {
      await ev(
        async ({ session, BrowserWindow }, [part, i]) => {
          const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
          await w.loadURL(`chrome-extension://${i}/driver.html`)
          globalThis.__safe23Driver = w
        },
        [partition, extId]
      )
      await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker', 15000)
    }
    /** downloads.download, then its record once it has ended */
    const download = async (opts) => {
      const r = await call('downloads', 'download', opts)
      if (typeof r?.ok !== 'number') return { started: r }
      const rec = await until(async () => (await call('downloads', 'search', { id: r.ok })).ok?.[0], (d) => d && d.state !== 'in_progress', 'download ' + opts.url, 15000).catch(() => null)
      return { started: r, rec }
    }
    const content = (rec) => (rec?.filename && fs.existsSync(rec.filename) ? fs.readFileSync(rec.filename, 'utf8') : null)

    await part('S1', 'an extension download\'s own headers never follow a redirect to another origin; the same origin keeps them', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded: ' + JSON.stringify(ext))
      const headers = [{ name: 'x-swyr-token', value: 'token23' }]
      hits.length = 0
      const cross = await download({ url: `${A}/s1-cross`, filename: 's1/cross.bin', headers })
      const same = await download({ url: `${A}/s1-same`, filename: 's1/same.bin', headers })
      const seen = hits.filter((h) => h.path.startsWith('/s1-'))
      console.log('S1 requests', JSON.stringify(seen))
      assert.equal(content(cross.rec), 's1 cross\n', 'the cross-origin download did not complete: ' + JSON.stringify(cross))
      assert.equal(content(same.rec), 's1 same\n', 'the same-origin download did not complete: ' + JSON.stringify(same))
      assert.ok(seen.some((h) => h.server === 'A' && h.path === '/s1-cross' && h.token === 'token23'), 'the first address did not get the header')
      assert.deepEqual(seen.filter((h) => h.server === 'B' && h.token !== null), [], 'the other origin got the extension\'s header')
      const sameFile = seen.filter((h) => h.path === '/s1-samefile')
      assert.ok(sameFile.length > 0 && sameFile.every((h) => h.token === 'token23'), 'a same-origin redirect lost the header: ' + JSON.stringify(sameFile))
    })

    await part('S2', 'a file address that works only once downloads when the extension sends its own headers, after a redirect and without one', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
      hits.length = 0
      const headers = [{ name: 'x-swyr-token', value: 'token23' }]
      const viaRedirect = await download({ url: `${A}/s2-start`, filename: 's2/redirected.bin', headers })
      const direct = await download({ url: `${A}/s2-direct`, filename: 's2/direct.bin', headers })
      const seen = hits.filter((h) => h.path.startsWith('/s2-')).map((h) => `${h.method} ${h.path}`)
      console.log('S2 requests', JSON.stringify(seen), JSON.stringify({ viaRedirect: viaRedirect.rec?.state ?? viaRedirect.started, direct: direct.rec?.state ?? direct.started }))
      assert.equal(content(viaRedirect.rec), 'once23\n', 'the redirected one-time link did not download: ' + JSON.stringify(viaRedirect))
      assert.equal(content(direct.rec), 'once23\n', 'the one-time link did not download: ' + JSON.stringify(direct))
      assert.equal(seen.filter((x) => x === 'GET /s2-once').length, 1, 'the file address was fetched more than once')
      assert.equal(seen.filter((x) => x === 'GET /s2-direct').length, 1, 'the file address was fetched more than once')
    })

    await part('S1x', 'a GET redirected to another origin only when the download asks (HEAD answered with the file): the other origin never gets the header', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
      hits.length = 0
      const got = await download({ url: `${A}/s1x`, filename: 's1x/x.bin', headers: [{ name: 'x-swyr-token', value: 'token23' }] })
      const seen = hits.filter((h) => h.path.startsWith('/s1x'))
      console.log('S1x', JSON.stringify({ seen, got: got.started, state: got.rec?.state }))
      // the redirect is checked before it is asked (127.0.0.1 is allowed for this extension), and asked without the header
      assert.ok(seen.some((h) => h.server === 'A' && h.method === 'GET' && h.token === 'token23'), 'the first address did not get the header')
      assert.ok(seen.some((h) => h.server === 'B'), 'the checked redirect was not followed')
      assert.deepEqual(seen.filter((h) => h.server === 'B' && h.token !== null), [], 'the other origin got the extension\'s header')
      assert.equal(content(got.rec), 's1x\n', 'the download did not complete: ' + JSON.stringify(got))
    })

    await part('S2x', 'a GET redirected to a host on this machine only when the download asks: nothing reaches it, with or without headers', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
      hits.length = 0
      const withHeader = await download({ url: `${A}/s2x`, filename: 's2x/x.bin', headers: [{ name: 'x-swyr-token', value: 'token23' }] })
      const plain = await download({ url: `${A}/s2x`, filename: 's2x/y.bin' })
      await sleep(500)
      const inside = hits.filter((h) => h.server === 'C')
      console.log('S2x', JSON.stringify({ inside, withHeader: withHeader.started, plain: plain.started }))
      assert.deepEqual(inside, [], 'the host on this machine got a request')
      assert.ok(withHeader.started?.err, 'the download with a header was not refused: ' + JSON.stringify(withHeader))
      assert.ok(plain.started?.err, 'the download without headers was not refused: ' + JSON.stringify(plain))
    })

    await part('S4', 'an extension download named with a zero-width space after its type is saved without it and marked dangerous', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
      const got = await download({ url: `${A}/s4-file`, filename: 's4/setup.pkg\u200b' })
      const entry = (await t.state()).downloads?.find((d) => String(d.filename).startsWith('setup.pkg'))
      const base = path.basename(got.rec?.filename ?? '')
      console.log('S4', JSON.stringify({ base, codes: [...base].map((c) => c.codePointAt(0).toString(16)).slice(-2), danger: got.rec?.danger, state: got.rec?.state, entry: entry && { filename: entry.filename, dangerous: entry.dangerous } }))
      assert.equal(got.rec?.state, 'complete', 'the download did not complete: ' + JSON.stringify(got))
      assert.equal(base, 'setup.pkg', 'the saved name keeps the invisible character')
      assert.equal(got.rec?.danger, 'file', 'the extension is not told the file is dangerous')
      assert.equal(entry?.dangerous, true, 'the downloads list does not mark it dangerous')
    })

    await part('S6', 'launchWebAuthFlow refuses a plain http start address and opens nothing; this machine over http still works', async () => {
      assert.match(extId, /^[a-p]{32}$/, 'the test extension loaded')
      hits.length = 0
      const plainQuiet = await call('identity', 'launchWebAuthFlow', { url: `http://auth23.test:${serverA.address().port}/s6-auth`, interactive: false })
      const plainAsk = await call('identity', 'launchWebAuthFlow', { url: `http://auth23.test:${serverA.address().port}/s6-auth`, interactive: true })
      await sleep(800)
      const reached = hits.filter((h) => h.path === '/s6-auth').length
      const loop = await call('identity', 'launchWebAuthFlow', { url: `${A}/s6-auth`, interactive: false })
      const local = await call('identity', 'launchWebAuthFlow', { url: `http://localhost:${serverA.address().port}/s6-auth`, interactive: false })
      console.log('S6', JSON.stringify({ plainQuiet, plainAsk, reached, loop, local }))
      assert.match(plainQuiet?.err ?? '', /https/, 'a plain http start address was not refused (no interaction)')
      assert.match(plainAsk?.err ?? '', /https/, 'a plain http start address was not refused (interactive)')
      assert.equal(reached, 0, 'the plain http sign-in page was requested (a page or tab was opened for it)')
      assert.equal(loop?.ok, `https://${extId}.chromiumapp.org/cb?code=s6`, 'http on 127.0.0.1 was refused: ' + JSON.stringify(loop))
      assert.equal(local?.ok, `https://${extId}.chromiumapp.org/cb?code=s6`, 'http on localhost was refused: ' + JSON.stringify(local))
    })

    // last: it ends with the quit
    await part('S3', 'a session-cookie copy that cannot be updated after a sign-out is removed, so the sign-out is not undone', async () => {
      const copyFile = () => {
        for (const p of fs.readdirSync(path.join(userData, 'Partitions'))) {
          const f = path.join(userData, 'Partitions', p, 'swyr-session-cookies.bin')
          if (fs.existsSync(f)) return f
        }
        return null
      }
      const names = () => {
        const f = copyFile()
        if (!f) return null
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'))
        const buf = Buffer.from(raw.data, 'base64')
        const d = crypto.createDecipheriv('aes-256-gcm', cookieKey, buf.subarray(0, 12))
        d.setAuthTag(buf.subarray(12, 28))
        return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')).map((c) => c.name)
      }
      const id = await t.dispatch('tab.new', { url: `${A}/s3-set` })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 's3set', 'the sign-in page')
      await until(async () => names(), (n) => Array.isArray(n) && n.includes('s3_signin'), 'the copy with the sign-in cookie', 15000)
      // the copy's reads fail from now on: the page-less view that reads the live cookies answers every protocol
      // command with an error
      const patched = await ev(({ session, webContents }, part) => {
        const dir = session.fromPartition(part).getStoragePath()
        let n = 0
        for (const wc of webContents.getAllWebContents()) {
          if (wc.isDestroyed() || wc.getURL() || wc.session.getStoragePath() !== dir) continue
          const fail = () => Promise.reject(new Error('read refused (test)'))
          wc.debugger.sendCommand = fail
          if (wc.debugger.sendCommand === fail) n++
        }
        return n
      }, partition)
      assert.ok(patched >= 1, 'no page-less cookie reader to make fail')
      // the person signs out; the copy cannot be brought up to date
      await t.dispatch('tab.navigate', { itemId: id, url: `${A}/s3-signout` })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 's3signout', 'the sign-out page')
      await sleep(3000)
      await t.close({ keepProfile: true })
      t = null
      const after = names()
      console.log('S3 copy after the quit', JSON.stringify(after))
      assert.ok(after === null || !after.includes('s3_signin'), 'the copy still holds the signed-out cookie: ' + JSON.stringify(after))
    })
  }
} finally {
  if (t) await t.close({ keepProfile: true }).catch(() => undefined)
  serverA.close()
  serverB.close()
  serverC.close()
  fs.rmSync(userData, { recursive: true, force: true })
  fs.rmSync(downloads, { recursive: true, force: true })
}
if (failed.length) {
  console.log(`\nsafe23 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('safe23-e2e: all passed')
