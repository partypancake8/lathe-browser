// Six follow-ups to the store staging, downloads and icon reader work (BUGS.md rows 920 to 925). Hidden launches on
// temporary profiles; local servers on 127.0.0.1 only (the .test names below are mapped to it, or answered by a
// scripted lookup); the store is a local stand-in, nothing reaches the internet.
//   N1  downloads.download GET: every redirect obeys the rule of the first address (a host on this machine needs a
//       host permission naming it); a redirect the check did not see when the download starts cancels it unsaved
//   N2  a store install from a private window writes nothing to disk and is refused; the private profile leaves no
//       extension folders behind
//   N3  a POST download refused as too large ends its request at once (no answer is left open)
//   N4  the store tab's window closed during the package download: no second question, the install is refused and
//       its staged package is gone at once
//   N5  an icon read tries the next checked address when the first cannot be reached (at most three), never one
//       that fails the check
//   N6q Save Page As: a normal quit leaves no hidden stage folder (already true before row 925: a guard)
//   N6  Save Page As: after a crash the next launch removes a recorded stage folder and nothing else (the record is
//       untrusted, a damaged one does not stop the launch); a private window's save is never recorded
// NEW19_ONLY=N1,N6 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

const require = createRequire(path.join(repo, 'package.json'))
const AdmZip = require('adm-zip')

watchdog('new19', 10)
const only = (process.env.NEW19_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('new19:', id, label)
  try {
    await fn()
    console.log('new19: PASS', id, label)
  } catch (err) {
    console.log('new19: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(id)
  }
}
const wants = (...ids) => !only.length || ids.some((id) => only.includes(id))
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

const work = tmpDir('swyr-new19-')
const downloadsDir = path.join(work, 'downloads')
fs.mkdirSync(downloadsDir)

// ----- a one-colour 16 x 16 PNG (as in tests/net14-e2e.mjs)
function png(r, g, b) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(16, 0)
  ihdr.writeUInt32BE(16, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = Buffer.concat(Array.from({ length: 16 }, () => Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: 16 }, () => [r, g, b]).flat())])))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const GREEN = png(20, 200, 20)

// ----- signed CRX3 packages, as the store serves them (as in tests/net14-e2e.mjs)
const newKey = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const spki = (k) => k.publicKey.export({ type: 'spki', format: 'der' })
const idOf = (der) => [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
const varint = (n) => {
  const out = []
  while (n > 127) {
    out.push((n & 127) | 128)
    n >>>= 7
  }
  out.push(n)
  return Buffer.from(out)
}
const field = (num, bytes) => Buffer.concat([varint((num << 3) | 2), varint(bytes.length), bytes])
function crx3(key, files) {
  const zip = new AdmZip()
  for (const [name, text] of Object.entries(files)) zip.addFile(name, Buffer.from(text))
  const archive = zip.toBuffer()
  const der = spki(key)
  const crxId = crypto.createHash('sha256').update(der).digest().subarray(0, 16)
  const signedData = field(1, crxId)
  const len = Buffer.alloc(4)
  len.writeUInt32LE(signedData.length)
  const signature = crypto.sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00'), len, signedData, archive]), key.privateKey)
  const header = Buffer.concat([field(2, Buffer.concat([field(1, der), field(2, signature)])), field(10000, signedData)])
  const head = Buffer.alloc(12)
  head.write('Cr24', 0)
  head.writeUInt32LE(3, 4)
  head.writeUInt32LE(header.length, 8)
  return Buffer.concat([head, header, archive])
}
/** one store extension: what the store page shows, and the package it serves (more than shown: a second question) */
function storeExt(tag) {
  const key = newKey()
  const id = idOf(spki(key))
  const SHOWN = { manifest_version: 3, version: '2.0.0', name: `new19 ${tag}`, permissions: ['storage'], host_permissions: ['https://*.example.com/*'], background: { service_worker: 'sw.js' } }
  const REAL = { ...SHOWN, permissions: ['storage', 'cookies'] }
  return { id, SHOWN, crx: crx3(key, { 'manifest.json': JSON.stringify(REAL), 'sw.js': '// worker\n' }) }
}
const STORE = { n2: storeExt('private'), n4: storeExt('closed') }
const crxById = new Map(Object.values(STORE).map((x) => [x.id, x.crx]))
const storeLib = fs.readFileSync(path.join(repo, 'node_modules/electron-chrome-web-store/dist/cjs/browser/index.js'), 'utf8')
const STORE_ORIGIN = /WEBSTORE_URL = "(https:\/\/[^"]+)"/.exec(storeLib)?.[1]
const DOWNLOAD_HOST = new URL(/new URL\("(https:\/\/[^"]+\/service\/update2\/crx)"\)/.exec(storeLib)?.[1] ?? 'https://unknown.invalid/').hostname

// ----- test extensions: the ext-gates2 driver (driver.html, sw.js) with their own manifests
const GATES = path.join(repo, 'tests/fixtures/ext-gates2/dl')
function extension(key, manifest) {
  const dir = path.join(work, 'ext-' + key)
  fs.mkdirSync(dir)
  fs.copyFileSync(path.join(GATES, 'driver.html'), path.join(dir, 'driver.html'))
  fs.copyFileSync(path.join(GATES, 'sw.js'), path.join(dir, 'sw.js'))
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'new19 ' + key, version: '1.0', background: { service_worker: 'sw.js' }, ...manifest }))
  return dir
}
const EXT = {
  fav: extension('fav', { permissions: ['favicon'] }),
  dlnone: extension('dlnone', { permissions: ['downloads'] }),
  dlown: extension('dlown', { permissions: ['downloads'], host_permissions: ['http://127.0.0.1/*'] })
}

// ----- the local server
const hits = []
const seen = (p) => hits.filter((h) => h.path.startsWith(p)).map((h) => `${h.method} ${h.host}`)
let flipAsked = 0
let holdCrx = false
const heldCrx = []
const crxAsked = []
const bigClosed = { closed: false, at: 0 }
const heldImages = new Set()
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const storePage = () => `<!doctype html><meta charset="utf-8"><title>Store: new19</title><style>body{margin:0}</style>
<button id="add" style="position:fixed;left:20px;top:80px;width:200px;height:60px">Add to Chrome</button>
<script>
window.__results = []
window.__next = null
document.getElementById('add').onclick = () => {
  if (!window.chrome || !chrome.webstorePrivate) { window.__results.push('no store api'); return }
  const n = window.__next
  chrome.webstorePrivate.beginInstallWithManifest3({ id: n.id, manifest: n.manifest, iconUrl: 'https://' + location.host + '/icon.png', localizedName: n.name }, (r) => window.__results.push(r))
}
</script>`
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  if (p === '/ping') return res.end('pong')
  if (p === '/store/icon.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(PIXEL)
  }
  if (p === '/store/crx') {
    const id = new URLSearchParams(u.searchParams.get('x') ?? '').get('id') ?? ''
    crxAsked.push(id)
    const send = () => {
      const crx = crxById.get(id)
      if (!crx) {
        res.writeHead(404)
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'application/x-chrome-extension' })
      res.end(crx)
    }
    if (holdCrx) return heldCrx.push(send)
    return send()
  }
  if (p.startsWith('/store/')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(storePage())
  }
  hits.push({ method: req.method, host: (req.headers.host || '').split(':')[0], path: req.url })
  if (p === '/n1-redir') {
    res.writeHead(302, { location: u.searchParams.get('to') })
    return res.end()
  }
  // answers the first request with the file, every later one with a redirect to this machine
  if (p === '/n1-flip') {
    flipAsked++
    if (flipAsked > 1) {
      res.writeHead(302, { location: u.searchParams.get('to') })
      return res.end()
    }
  }
  if (p.startsWith('/n1-')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="n1.bin"', 'cache-control': 'no-store' })
    return res.end('file ' + p)
  }
  // N3: declares ten megabytes, sends one kilobyte, then holds the answer open
  if (p === '/n3-big') {
    req.resume()
    res.on('close', () => {
      bigClosed.closed = true
      bigClosed.at = Date.now()
    })
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(10 * 1024 * 1024) })
    return res.write(Buffer.alloc(1024))
  }
  if (p.endsWith('.png') && p.startsWith('/n5-')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.end(GREEN)
  }
  // N6: an image that never arrives holds a Save Page As open
  if (p.startsWith('/never.png')) {
    heldImages.add(res)
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.write(PIXEL.subarray(0, 8))
  }
  if (p.startsWith('/slow-save')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(`<!doctype html><title>Slow save</title><p>slow save page</p><img src="/never.png?${encodeURIComponent(req.url)}">`)
  }
  const icon = u.searchParams.get('icon') || ''
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${p.replace(/[^a-z0-9-]/gi, '')}</title>${icon ? `<link rel="icon" href="${icon}">` : ''}<p>page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const at = (p, host = '127.0.0.1') => `http://${host}:${port}${p}`

// pub.test and the N5 names are this machine for Chromium; the profile's lookups (patched below) say pub.test is public
// and answer the N5 names with several documentation addresses each (never connected to in test runs, except
// 192.0.2.50, which stands in for a server that answers and is reached on 127.0.0.1)
// (and the store's name: its page's icon is not answered by the stand-in below, and must not come from the live store)
process.env.SWYR_TEST_HOST_RULES = 'MAP pub.test 127.0.0.1,MAP multi.test 127.0.0.1,MAP many.test 127.0.0.1,MAP mixed.test 127.0.0.1,MAP chromewebstore.google.com 127.0.0.1'
const LOOKUPS = {
  'pub.test': ['192.0.2.20'],
  'multi.test': ['192.0.2.31', '192.0.2.50'],
  'many.test': ['192.0.2.41', '192.0.2.42', '192.0.2.43', '192.0.2.44'],
  'mixed.test': ['192.0.2.61', '10.0.0.1']
}
process.env.SWYR_TEST_FAVICON_REACH = '192.0.2.50'
process.env.SWYR_TEST_ICON_TIMEOUT_MS = '4000'
process.env.SWYR_FAVICON_RETRY_MS = '500'
process.env.SWYR_TEST_EXT_POST_BYTES = '65536'
process.env.SWYR_TEST_SAVE_LIMIT_MS = '120000'

const userData = path.join(work, 'profile')
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const openIn = async (w, url) => {
  const id = await dispatchIn(w, 'tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.url?.startsWith(url), 'loaded ' + url)
  return id
}
const fsExists = (p) => fs.existsSync(p)

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1 && s.profiles?.length >= 1, 'started')
  const W = s0.windows[0].id
  const profile = s0.profiles.find((p) => !p.incognito)
  await openIn(W, at('/start'))
  const partition = await ev(() => globalThis.__swyr.activePartition())
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })
  // the profile's lookups of the .test names above
  await ev(({ session }, [p, lookups]) => {
    const ses = session.fromPartition(p)
    const original = ses.resolveHost.bind(ses)
    ses.resolveHost = (host, opts) => (lookups[host] ? Promise.resolve({ endpoints: lookups[host].map((address) => ({ address, family: 'ipv4' })) }) : original(host, opts))
  }, [partition, LOOKUPS])

  // the test extensions, each with a hidden driver page (chrome.* calls run in its worker)
  const run = (key, step, args) =>
    Promise.race([
      ev((_e, [g, n, a]) => globalThis[g]?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [`__n19${key}`, step, args ?? {}]),
      sleep(40000).then(() => ({ error: 'no answer' }))
    ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const call = (key, ns, fn, ...args) => run(key, 'call', { ns, fn, args })
  if (wants('N1', 'N3', 'N5')) {
    for (const key of Object.keys(EXT)) {
      const ext = await t.dispatch('extensions.loadUnpacked', { path: EXT[key] })
      assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${key} loaded: ${JSON.stringify(ext)}`)
      await ev(
        async ({ session, BrowserWindow }, [part, i, g]) => {
          const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
          await w.loadURL(`chrome-extension://${i}/driver.html`)
          globalThis[g] = w
        },
        [partition, ext.id, `__n19${key}`]
      )
      await until(() => run(key, 'hello'), (v) => v === true, `${key} worker`, 15000)
    }
  }

  // ----- N1: downloads.download GET and its redirects
  await part('N1', 'every redirect of a GET download obeys the rule of its first address', async () => {
    // pub.test resolves to a public address for the profile's checks (Chromium itself reaches the local server)
    const dl = (key, opts) => call(key, 'downloads', 'download', opts)
    const r = {}
    // a public address that redirects to this machine, for an extension with no host permission
    r.toLocal = await dl('dlnone', { url: at('/n1-redir?to=' + encodeURIComponent(at('/n1-local-secret')), 'pub.test'), filename: 'n1/to-local.bin' })
    // a public address that redirects to another public one: no host permission needed, as for the first address
    r.toPublic = await dl('dlnone', { url: at('/n1-redir?to=' + encodeURIComponent(at('/n1-public-file', 'pub.test')), 'pub.test'), filename: 'n1/to-public.bin' })
    // the same redirect to this machine for an extension whose host permission names it
    r.toLocalNamed = await dl('dlown', { url: at('/n1-redir?to=' + encodeURIComponent(at('/n1-local-named')), '127.0.0.1'), filename: 'n1/to-local-named.bin' })
    // a server that answers the check with the file and the download itself with a redirect to this machine
    r.flip = await dl('dlnone', { url: at('/n1-flip?to=' + encodeURIComponent(at('/n1-flip-target')), 'pub.test'), filename: 'n1/flip.bin' })
    await sleep(2000)
    const file = (n) => fsExists(path.join(downloadsDir, 'n1', n))
    const searched = await call('dlnone', 'downloads', 'search', {})
    const urls = (searched?.ok ?? []).map((d) => ({ url: d.url, finalUrl: d.finalUrl, state: d.state }))
    const measured = {
      results: Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v?.err ? 'refused: ' + v.err.slice(0, 90) : v?.ok !== undefined ? 'ok' : JSON.stringify(v)])),
      reached: { secret: seen('/n1-local-secret'), publicFile: seen('/n1-public-file'), named: seen('/n1-local-named'), flip: seen('/n1-flip?'), flipTarget: seen('/n1-flip-target') },
      files: { toLocal: file('to-local.bin'), toPublic: file('to-public.bin'), toLocalNamed: file('to-local-named.bin'), flip: file('flip.bin') },
      urls
    }
    console.log('new19: N1 measured', JSON.stringify(measured))
    assert.ok(r.toLocal?.err, 'a redirect to this machine was downloaded without a host permission naming it: ' + JSON.stringify(r.toLocal))
    assert.deepEqual(measured.reached.secret, [], 'the address on this machine was requested')
    assert.equal(measured.files.toLocal, false, 'the file on this machine was saved')
    assert.ok(r.toPublic?.ok !== undefined, 'a redirect between public addresses was refused: ' + JSON.stringify(r.toPublic))
    assert.equal(measured.files.toPublic, true, 'the public redirect saved no file')
    assert.ok(urls.some((d) => d.url.includes('/n1-redir') && d.finalUrl.includes('/n1-public-file')), 'the record does not show the address asked for and where it ended: ' + JSON.stringify(urls))
    assert.ok(r.toLocalNamed?.ok !== undefined && measured.files.toLocalNamed, 'a redirect to a host the extension names was refused: ' + JSON.stringify(r.toLocalNamed))
    assert.ok(r.flip?.err, 'a download redirected after its check to this machine was accepted: ' + JSON.stringify(r.flip))
    assert.equal(measured.files.flip, false, 'a download redirected after its check to this machine was saved')
    assert.deepEqual(fs.readdirSync(path.join(downloadsDir, 'n1')).filter((n) => !['to-public.bin', 'to-local-named.bin'].includes(n)), [], 'other files in the downloads folder')
  })

  // ----- N3: a POST download refused as too large
  await part('N3', 'a POST download refused as too large ends its request at once', async () => {
    bigClosed.closed = false
    const t0 = Date.now()
    const r = await call('dlown', 'downloads', 'download', { url: at('/n3-big'), method: 'POST', body: 'x=1', filename: 'n3/big.bin' })
    const refusedAt = Date.now()
    await until(() => bigClosed.closed, (v) => v === true, 'the server saw its answer closed', 4000).catch(() => undefined)
    console.log('new19: N3 measured', JSON.stringify({ r, closed: bigClosed.closed, closedMs: bigClosed.closed ? bigClosed.at - refusedAt : null, ms: refusedAt - t0 }))
    assert.match(String(r?.err ?? ''), /too large/, JSON.stringify(r))
    assert.equal(bigClosed.closed, true, 'the refused answer was left open')
    assert.equal(fsExists(path.join(downloadsDir, 'n3', 'big.bin')), false)
  })

  // ----- N5: an icon read with several checked addresses
  await part('N5', 'an icon read tries the next checked address when one cannot be reached, at most three', async () => {
    const extFavicon = (pageUrl) =>
      ev(
        (_e, [g, code]) => globalThis[g].webContents.executeJavaScript(code, true),
        [
          '__n19fav',
          `(async () => {
            const u = chrome.runtime.getURL('_favicon/?pageUrl=' + encodeURIComponent(${JSON.stringify(pageUrl)}) + '&size=16')
            let r
            try { r = await Promise.race([fetch(u), new Promise((res) => setTimeout(() => res({ ok: false, status: 'no answer' }), 4000))]) } catch (e) { return { error: String(e.message || e) } }
            if (!r.ok) return { status: r.status }
            const bm = await createImageBitmap(await r.blob())
            const c = new OffscreenCanvas(bm.width, bm.height)
            const x = c.getContext('2d')
            x.drawImage(bm, 0, 0)
            const d = x.getImageData(8, 8, 1, 1).data
            return { rgb: [d[0], d[1], d[2]] }
          })()`
        ]
      )
    const isGreen = (v) => Array.isArray(v?.rgb) && v.rgb[1] > 150 && v.rgb[0] < 80
    const dns = () => ev(() => globalThis.__swyrFaviconDns ?? { connects: [] })
    const page = (host) => at(`/n5-page-${host.split('.')[0]}?icon=${encodeURIComponent(at(`/n5-${host.split('.')[0]}-icon.png`, host))}`, host)
    for (const host of ['multi.test', 'many.test', 'mixed.test']) await openIn(W, page(host))
    const multi = await until(() => extFavicon(page('multi.test')), (v) => isGreen(v), 'the icon from the second address', 10000).catch(() => null)
    const many = await extFavicon(page('many.test'))
    const mixed = await extFavicon(page('mixed.test'))
    await sleep(500)
    const log = await dns()
    const iconHits = { multi: seen('/n5-multi-icon.png'), many: seen('/n5-many-icon.png'), mixed: seen('/n5-mixed-icon.png') }
    console.log('new19: N5 measured', JSON.stringify({ multi, many, mixed, connects: log.connects, iconHits }))
    assert.ok(isGreen(multi), 'no icon when the first address cannot be reached: ' + JSON.stringify(multi))
    assert.ok(log.connects.includes('192.0.2.31') && log.connects.includes('192.0.2.50'), 'both addresses were not tried: ' + JSON.stringify(log.connects))
    assert.ok(['192.0.2.41', '192.0.2.42', '192.0.2.43'].every((a) => log.connects.includes(a)), 'the first three addresses were not tried: ' + JSON.stringify(log.connects))
    assert.ok(!log.connects.includes('192.0.2.44'), 'more than three addresses were tried')
    assert.ok(!log.connects.includes('192.0.2.61') && !log.connects.includes('10.0.0.1'), 'a host with an address on the local network was asked')
    assert.ok(!isGreen(many) && !isGreen(mixed), JSON.stringify({ many, mixed }))
    assert.deepEqual(iconHits.mixed.filter((h) => !h.startsWith('GET ')), [])
  })

  // ----- the store stand-in, on the profile's session and (for N2) a private window's
  const storeHost = STORE_ORIGIN ? new URL(STORE_ORIGIN).hostname : ''
  const standIn = (part) =>
    ev(
      async ({ session, net }, [part, base, storeHost]) => {
        session.fromPartition(part).protocol.handle('https', (req) => {
          const u = new URL(req.url)
          if (u.hostname === storeHost) return net.fetch(`${base}/store${u.pathname === '/icon.png' ? '/icon.png' : u.pathname}`)
          return net.fetch(req, { bypassCustomProtocolHandlers: true })
        })
      },
      [part, at(''), storeHost]
    )
  if (wants('N2', 'N4')) {
    assert.ok(STORE_ORIGIN, 'the store origin from the store library')
    await standIn(partition)
    // the package downloads (the main process's own fetch) go to the local server
    await ev(
      async (_x, [base, storeHost, downloadHost]) => {
        const key = Symbol.for('undici.globalDispatcher.1')
        await (await globalThis.fetch(base + '/ping')).text()
        const inner = globalThis[key]
        if (!inner || typeof inner.dispatch !== 'function') throw new Error('no global fetch dispatcher')
        const local = new URL(base)
        const toLocal = (origin, p) => {
          const u = new URL(p, origin)
          if (u.hostname === downloadHost) return `/store/crx?${u.searchParams.toString()}`
          if (u.hostname === storeHost) return `/store${u.pathname}`
          return null
        }
        globalThis[key] = new Proxy(inner, {
          get(target, prop) {
            if (prop === 'dispatch') {
              return (opts, handler) => {
                const mapped = toLocal(String(opts.origin), opts.path)
                if (mapped) opts = { ...opts, origin: local.origin, path: mapped, headers: Array.isArray(opts.headers) ? opts.headers.map((h, i) => (i % 2 === 1 && String(opts.headers[i - 1]).toLowerCase() === 'host' ? local.host : h)) : opts.headers }
                return target.dispatch(opts, handler)
              }
            }
            const v = target[prop]
            return typeof v === 'function' ? v.bind(target) : v
          }
        })
      },
      [at(''), storeHost, DOWNLOAD_HOST]
    )
  }
  /** the store page of one session (its partition) */
  const inStore = (part, js) =>
    ev(
      ({ webContents, session }, [p, part, c]) => {
        const ses = session.fromPartition(part)
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.session === ses && w.getURL().startsWith(p))
        return wc ? wc.executeJavaScript(c, true) : null
      },
      [STORE_ORIGIN, part, js]
    )
  const press = async (part, x, wait = true) => {
    await inStore(part, `window.__next = ${JSON.stringify({ id: x.id, manifest: JSON.stringify(x.SHOWN), name: x.SHOWN.name })}; true`)
    const before = await inStore(part, 'window.__results.length')
    await ev(
      async ({ webContents, session }, [p, part]) => {
        const ses = session.fromPartition(part)
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.session === ses && w.getURL().startsWith(p))
        wc.debugger.attach('1.3')
        try {
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 120, y: 110, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
            await new Promise((r) => setTimeout(r, 80))
          }
        } finally {
          wc.debugger.detach()
        }
      },
      [STORE_ORIGIN, part]
    )
    if (!wait) return null
    return until(() => inStore(part, 'window.__results'), (r) => Array.isArray(r) && r.length > before, 'the store answered', 20000).then((r) => r.at(-1))
  }
  const answers = (a) => ev((_e, a) => globalThis.__swyr.storeInstallAnswers(a), a)
  const askLog = () => ev(() => globalThis.__swyr.storeInstallLog?.() ?? [])
  const packages = () => ev(() => globalThis.__swyr.storePackagesDownloaded?.() ?? [])

  // ----- N2: a store install from a private window
  await part('N2', 'a store install from a private window writes nothing to disk and is refused', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    const sP = await t.waitFor((s) => s.windows.some((w) => w.id === P) && s.profiles.some((p) => p.incognito), 'the private window')
    const priv = sP.profiles.find((p) => p.incognito)
    const privPart = priv.partition
    await sleep(800)
    await standIn(privPart)
    const extDir = path.join(userData, 'extensions', priv.id)
    const stageDir = path.join(userData, 'extension-staging', priv.id)
    const before = { ext: fsExists(extDir), stage: fsExists(stageDir) }
    await dispatchIn(P, 'tab.new', { url: `${STORE_ORIGIN}/detail/${STORE.n2.id}` })
    await until(() => inStore(privPart, 'document.title'), (v) => v === 'Store: new19', 'the private store page', 15000)
    await sleep(300)
    await answers(['add', 'add'])
    const logBefore = (await askLog()).length
    const crxBefore = crxAsked.length
    const result = await press(privPart, STORE.n2)
    await sleep(800)
    const log = (await askLog()).slice(logBefore)
    const during = { ext: fsExists(extDir), stage: fsExists(stageDir) }
    const crx = crxAsked.slice(crxBefore)
    await answers([])
    // the private window closes: nothing of its extension folders is left
    await dispatchIn(P, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.id === P), 'the private window closed', 10000)
    await sleep(800)
    const after = { ext: fsExists(extDir), stage: fsExists(stageDir) }
    console.log('new19: N2 measured', JSON.stringify({ result, log, before, during, after, crx }))
    assert.equal(result, 'user_cancelled', 'the store page was not told the install failed in the normal way')
    assert.deepEqual(crx, [], 'the package was downloaded for a private window')
    assert.ok(log.length === 1 && log[0].how === 'refused' && log[0].why === 'private window', 'not refused before the question: ' + JSON.stringify(log))
    assert.deepEqual({ before, during, after }, { before: { ext: false, stage: false }, during: { ext: false, stage: false }, after: { ext: false, stage: false } }, 'the private profile wrote extension folders')
  })

  // ----- N4: the store tab's window closed during the package download
  await part('N4', 'the window closed during the package download: no second question, the staged package goes at once', async () => {
    const W2 = await t.dispatch('window.new', { url: `${STORE_ORIGIN}/detail/${STORE.n4.id}` })
    await until(() => inStore(partition, 'document.title'), (v) => v === 'Store: new19', 'the store page', 15000)
    await sleep(300)
    await answers(['add', 'add'])
    const logBefore = (await askLog()).length
    const pkBefore = (await packages()).length
    holdCrx = true
    await press(partition, STORE.n4, false)
    await until(() => heldCrx.length, (n) => n === 1, 'the package download is held', 15000)
    await dispatchIn(W2, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.id === W2), 'the store window closed', 10000)
    holdCrx = false
    for (const send of heldCrx.splice(0)) send()
    const log = await until(async () => (await askLog()).slice(logBefore), (l) => l.length >= 2, 'the install settled', 15000).catch(async () => (await askLog()).slice(logBefore))
    const staged = (await packages()).slice(pkBefore)
    const left = staged.map((d) => fsExists(d))
    const stagingRoot = path.join(userData, 'extension-staging', profile.id)
    const record = fsExists(path.join(stagingRoot, 'pending.json')) ? JSON.parse(fs.readFileSync(path.join(stagingRoot, 'pending.json'), 'utf8')) : []
    const installed = await ev(({ session }, [part, id]) => Boolean(session.fromPartition(part).extensions.getExtension(id)), [partition, STORE.n4.id])
    const queued = await ev(() => globalThis.__swyr.storeInstallHeld())
    await answers([])
    console.log('new19: N4 measured', JSON.stringify({ log, staged, left, record, installed, queued }))
    assert.equal(installed, false)
    assert.ok(staged.length === 1, 'no package was downloaded: ' + JSON.stringify(staged))
    assert.ok(!log.some((q) => q.how === 'asked again'), 'a second question was asked for a closed window: ' + JSON.stringify(log))
    assert.ok(log.some((q) => q.how === 'refused' && /window closed/.test(q.why ?? '')), 'not refused as a closed window: ' + JSON.stringify(log))
    assert.deepEqual(left, [false], 'the staged package stayed')
    assert.deepEqual(record, [], 'the staging record still names a folder')
  })

  // ----- N6 (first launch): Save Page As held open, then a normal quit
  if (wants('N6', 'N6q')) {
    const saves = path.join(work, 'saves')
    fs.mkdirSync(path.join(saves, 'quit'), { recursive: true })
    fs.mkdirSync(path.join(saves, 'private'), { recursive: true })
    const stages = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.swyr-saving-'))
    const recordFile = path.join(userData, 'save-page-stages.json')
    const saveIn = (w, target) =>
      ev((_e, [w, target]) => {
        void globalThis.__swyr.dispatchIn(w, 'page.saveAs', { path: target }).catch(() => undefined)
        return true
      }, [w, target])
    await openIn(W, at('/slow-save-quit'))
    await sleep(1200)
    await saveIn(W, path.join(saves, 'quit', 'slow.html'))
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => s.windows.some((w) => w.id === P), 'the private window')
    await openIn(P, at('/slow-save-private'))
    await sleep(1200)
    await saveIn(P, path.join(saves, 'private', 'slow.html'))
    const held = await until(() => [stages(path.join(saves, 'quit')), stages(path.join(saves, 'private'))], ([a, b]) => a.length === 1 && b.length === 1, 'both saves held', 10000).catch(() => [stages(path.join(saves, 'quit')), stages(path.join(saves, 'private'))])
    const record = fsExists(recordFile) ? fs.readFileSync(recordFile, 'utf8') : null
    globalThis.__n6 = { held, record }
  }
} finally {
  await t.close({ keepProfile: true }).catch(() => undefined)
}

if (wants('N6', 'N6q')) {
  const saves = path.join(work, 'saves')
  const stages = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.swyr-saving-'))
  const recordFile = path.join(userData, 'save-page-stages.json')
  const { held, record } = globalThis.__n6 ?? { held: [[], []], record: null }
  // (main already removed both at this quit, through the save's own failure as its page closed: this part guards it)
  await part('N6q', 'Save Page As stage folders are gone after a normal quit', async () => {
    const afterQuit = { quit: stages(path.join(saves, 'quit')), private: stages(path.join(saves, 'private')), record: fsExists(recordFile) }
    console.log('new19: N6q measured', JSON.stringify({ held, record, afterQuit }))
    assert.equal(held[0].length, 1, 'the regular save made no stage folder')
    assert.equal(held[1].length, 1, 'the private save made no stage folder')
    assert.deepEqual(afterQuit, { quit: [], private: [], record: false }, 'a quit left stage folders or the record')
  })
  await part('N6', 'a stage folder a crash left goes at the next launch (recorded ones only, the record untrusted); private saves are never recorded', async () => {
    // a crash during a save: killed by its own process id, then the same profile again
    fs.mkdirSync(path.join(saves, 'crash'), { recursive: true })
    const B = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
    let crashStage
    let crashed = false
    try {
      const sB = await B.waitFor((s) => s.windows?.length >= 1, 'started again')
      const WB = sB.windows[0].id
      const idB = await B.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(a.w, 'tab.new', { url: a.url }), { w: WB, url: at('/slow-save-crash') })
      await B.waitFor((s) => s.items.find((i) => i.id === idB)?.url?.includes('/slow-save-crash'), 'the page')
      await sleep(1200)
      await B.app.evaluate((_e, [w, target]) => {
        void globalThis.__swyr.dispatchIn(w, 'page.saveAs', { path: target }).catch(() => undefined)
        return true
      }, [WB, path.join(saves, 'crash', 'slow.html')])
      const found = await until(() => stages(path.join(saves, 'crash')), (s) => s.length === 1, 'the crash save held', 10000)
      crashStage = path.join(saves, 'crash', found[0])
      // untrusted record entries beside the real one: none of these may be removed
      const decoys = path.join(work, 'decoys')
      fs.mkdirSync(path.join(decoys, 'keepme'), { recursive: true })
      fs.writeFileSync(path.join(decoys, 'keepme', 'f.txt'), 'keep')
      fs.mkdirSync(path.join(decoys, 'target'), { recursive: true })
      fs.writeFileSync(path.join(decoys, 'target', 'f.txt'), 'keep')
      fs.symlinkSync(path.join(decoys, 'target'), path.join(decoys, '.swyr-saving-LINK01'))
      fs.writeFileSync(path.join(decoys, '.swyr-saving-FILE01'), 'keep')
      fs.mkdirSync(path.join(decoys, '.swyr-saving-DOTS01'))
      fs.mkdirSync(path.join(decoys, '.swyr-saving-NOTREC'))
      fs.mkdirSync(path.join(decoys, '.swyr-saving-TOOLONG1'))
      const recordedNow = fsExists(recordFile) ? fs.readFileSync(recordFile, 'utf8') : '[]'
      globalThis.__n6c = recordedNow
      const rec = JSON.parse(recordedNow)
      rec.push(path.join(decoys, 'keepme'), path.join(decoys, '.swyr-saving-LINK01'), path.join(decoys, '.swyr-saving-FILE01'), path.join(decoys, 'x') + '/../.swyr-saving-DOTS01', '.swyr-saving-REL001', path.join(decoys, '.swyr-saving-TOOLONG1'), 42, null, { p: decoys })
      fs.writeFileSync(recordFile, JSON.stringify(rec))
      const pid = B.app.process().pid
      const exited = new Promise((r) => B.app.process().once('exit', r))
      process.kill(pid, 'SIGKILL')
      await Promise.race([exited, sleep(5000)])
      crashed = true
    } finally {
      if (!crashed) await B.close({ keepProfile: true }).catch(() => undefined)
    }
    const afterCrash = fsExists(crashStage)
    const C = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
    let afterRelaunch
    try {
      await C.waitFor((s) => s.windows?.length >= 1, 'started after the crash')
      const decoys = path.join(work, 'decoys')
      afterRelaunch = {
        stage: fsExists(crashStage),
        record: fsExists(recordFile),
        keepme: fsExists(path.join(decoys, 'keepme', 'f.txt')),
        link: fs.lstatSync(path.join(decoys, '.swyr-saving-LINK01'), { throwIfNoEntry: false })?.isSymbolicLink() === true,
        target: fsExists(path.join(decoys, 'target', 'f.txt')),
        file: fsExists(path.join(decoys, '.swyr-saving-FILE01')),
        dots: fsExists(path.join(decoys, '.swyr-saving-DOTS01')),
        notRecorded: fsExists(path.join(decoys, '.swyr-saving-NOTREC')),
        tooLong: fsExists(path.join(decoys, '.swyr-saving-TOOLONG1'))
      }
    } finally {
      await C.close({ keepProfile: true }).catch(() => undefined)
    }
    // a record that is not JSON: the launch goes on, and the record goes
    fs.writeFileSync(recordFile, '{ not json [')
    const D = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
    let corrupt
    try {
      const sD = await D.waitFor((s) => s.windows?.length >= 1, 'started with a damaged record')
      corrupt = { windows: sD.windows.length, record: fsExists(recordFile) }
    } finally {
      await D.close({ keepProfile: true }).catch(() => undefined)
    }
    console.log('new19: N6 crash measured', JSON.stringify({ crashStage, recordedDuringSave: globalThis.__n6c, afterCrash, afterRelaunch, corrupt }))
    assert.equal(afterCrash, true, 'the crash removed the stage folder itself (nothing to sweep)')
    assert.equal(afterRelaunch.stage, false, 'the stage folder a crash left was not removed at the next launch')
    assert.deepEqual(JSON.parse(globalThis.__n6c), [crashStage], 'the record during the save does not name exactly its stage folder')
    // the private save of the first launch was never written to the record
    assert.ok(!String(record ?? '').includes(path.join(saves, 'private')), 'the private save location was recorded: ' + record)
    assert.ok(String(record ?? '').includes(path.join(saves, 'quit', held[0][0])), 'the regular stage folder was not recorded: ' + record)
    assert.equal(afterRelaunch.record, false, 'the record was not cleared')
    assert.deepEqual(
      { keepme: afterRelaunch.keepme, link: afterRelaunch.link, target: afterRelaunch.target, file: afterRelaunch.file, dots: afterRelaunch.dots, notRecorded: afterRelaunch.notRecorded, tooLong: afterRelaunch.tooLong },
      { keepme: true, link: true, target: true, file: true, dots: true, notRecorded: true, tooLong: true },
      'something not both recorded and a stage folder was removed'
    )
    assert.deepEqual(corrupt, { windows: 1, record: false }, 'a damaged record broke the launch or stayed')
  })
}

for (const res of heldImages) res.destroy()
server.closeAllConnections?.()
server.close()
fs.rmSync(work, { recursive: true, force: true })
if (failures.length) {
  console.log(`new19: ${failures.length} failed: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('new19: all passed')
process.exit(0)
