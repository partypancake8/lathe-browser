// swyr's own network reads and the store install check (BUGS.md rows 820 to 823). One hidden launch with a temporary
// profile; local servers on 127.0.0.1 only (the .test names below are mapped to it, or answered by a scripted lookup);
// nothing reaches the internet or a real store.
//   N1  the extension favicon reader goes through the profile's session (its proxy), and the page's own host is no
//       exception for a public-looking name that resolves to this machine
//   N2  the private tab icon reader: a stalled lookup frees its slot when its time is up, the icons it keeps go with
//       the private window, and a direct read goes to the address that was checked
//   N3  downloads.download: a request with a body needs a host permission for its host; a host on this machine needs
//       a host permission naming it (also after a redirect); an ordinary GET of a public file needs none
//   N4  a store install whose downloaded package differs from what the store page showed asks again with the
//       package's own name and sites; Cancel then installs nothing and leaves no files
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

watchdog('net14', 8)
const only = (process.env.NET14_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('net14:', name)
  try {
    await fn()
    console.log('net14: PASS', name)
  } catch (err) {
    console.log('net14: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const work = tmpDir('swyr-net14-')
const downloadsDir = path.join(work, 'downloads')
fs.mkdirSync(downloadsDir)

// ----- a one-colour 16 x 16 PNG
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
const RED = png(220, 20, 20)
const GREEN = png(20, 200, 20)

// ----- a signed CRX3, as the store serves it (as in tests/p0-standins.mjs)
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
const storeKey = newKey()
const STORE_ID = idOf(spki(storeKey))
// what the store page sends with the Add press, and what the package really holds
const SHOWN = { manifest_version: 3, name: 'net14 shown name', version: '2.0.0', permissions: ['storage'], host_permissions: ['https://*.example.com/*'], background: { service_worker: 'sw.js' } }
const REAL = { ...SHOWN, name: 'net14 real name', permissions: ['storage', 'cookies'], host_permissions: ['<all_urls>'] }
const STORE_CRX = crx3(storeKey, { 'manifest.json': JSON.stringify(REAL), 'sw.js': '// worker\n' })
let crxRequests = 0
// the store's origin and its package download host, as the store library has them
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
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'net14 ' + key, version: '1.0', background: { service_worker: 'sw.js' }, ...manifest }))
  return dir
}
const EXT = {
  fav: extension('fav', { permissions: ['favicon'] }),
  dlnone: extension('dlnone', { permissions: ['downloads'] }),
  dlall: extension('dlall', { permissions: ['downloads'], host_permissions: ['<all_urls>'] }),
  dlown: extension('dlown', { permissions: ['downloads'], host_permissions: ['http://127.0.0.1/*'] })
}

// ----- the local server: pages, icons, downloads and the store stand-in
const hits = []
const hit = (req) =>
  hits.push({ method: req.method, host: (req.headers.host || '').split(':')[0], path: req.url, cookie: req.headers.cookie ?? '', dest: req.headers['sec-fetch-dest'] ?? '', accept: req.headers.accept ?? '' })
const hitsOf = (p) => hits.filter((h) => h.path.startsWith(p))
/** reads swyr made itself in the main process (not the sidebar drawing a tab's icon in its own session: an image request) */
const ownReadsOf = (p) => hitsOf(p).filter((h) => h.dest !== 'image' && !h.accept.startsWith('image/'))
const storePage = () => `<!doctype html><meta charset="utf-8"><title>Store: net14</title><style>body{margin:0}</style>
<button id="add" style="position:fixed;left:20px;top:80px;width:200px;height:60px">Add to Chrome</button>
<script>
window.__results = []
document.getElementById('add').onclick = () => {
  if (!window.chrome || !chrome.webstorePrivate) { window.__results.push('no store api'); return }
  chrome.webstorePrivate.beginInstallWithManifest3({ id: ${JSON.stringify(STORE_ID)}, manifest: ${JSON.stringify(JSON.stringify(SHOWN))}, iconUrl: 'https://' + location.host + '/icon.png', localizedName: ${JSON.stringify(SHOWN.name)} }, (r) => window.__results.push(r))
}
</script>`
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  if (p === '/ping') return res.end('pong')
  if (p === '/store/icon.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(RED)
  }
  if (p === '/store/crx') {
    crxRequests++
    res.writeHead(200, { 'content-type': 'application/x-chrome-extension' })
    return res.end(STORE_CRX)
  }
  if (p.startsWith('/store/')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(storePage())
  }
  hit(req)
  if (p.endsWith('.png')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.end(p.includes('green') ? GREEN : RED)
  }
  if (p === '/n3-redir') {
    res.writeHead(307, { location: u.searchParams.get('to') })
    return res.end()
  }
  if (p.startsWith('/n3-')) {
    req.resume()
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="n3.bin"' })
    return res.end('file ' + req.method)
  }
  // a page with the icon it is asked for
  const icon = u.searchParams.get('icon') || ''
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${p.replace(/[^a-z0-9-]/gi, '')}</title>${icon ? `<link rel="icon" href="${icon}">` : ''}<p>page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const at = (p, host = '127.0.0.1') => `http://${host}:${port}${p}`

// ----- a forward proxy for N1 (absolute-form requests): serves the proxied site itself and records what came through
const proxied = []
const proxy = http.createServer((req, res) => {
  proxied.push({ url: req.url, cookie: req.headers.cookie ?? '' })
  const u = new URL(req.url, 'http://proxy.invalid')
  if (u.pathname.endsWith('.png')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.end(GREEN)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${u.pathname.replace(/[^a-z0-9-]/gi, '')}</title><link rel="icon" href="/n1a-icon.png"><p>through the proxy`)
})
await new Promise((r) => proxy.listen(0, '127.0.0.1', r))
const proxyPort = proxy.address().port

// own.test, rebind.test and pub.test are this machine for Chromium; the icon readers' scripted lookup gives own.test
// this machine too
// (and the store's name: its page's icon is not answered by the stand-in below, and must not come from the live store)
process.env.SWYR_TEST_HOST_RULES = 'MAP own.test 127.0.0.1,MAP rebind.test 127.0.0.1,MAP pub.test 127.0.0.1,MAP chromewebstore.google.com 127.0.0.1'
process.env.SWYR_TEST_FAVICON_DNS = JSON.stringify({ 'own.test': ['127.0.0.1'] })
process.env.SWYR_TEST_ICON_TIMEOUT_MS = '2000'
process.env.SWYR_FAVICON_RETRY_MS = '500'
const t = await launch({ userData: path.join(work, 'profile'), log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const winOf = (s, id) => s.windows.find((w) => w.id === id)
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
const openIn = async (w, url) => {
  const id = await dispatchIn(w, 'tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.url?.startsWith(url), 'loaded ' + url)
  return id
}

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s0.windows[0].id
  await openIn(W, at('/start'))
  const partition = await ev(() => globalThis.__swyr.activePartition())
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })

  // the test extensions, each with a hidden driver page (chrome.* calls run in its worker)
  const exts = {}
  const run = (key, step, args) =>
    Promise.race([
      ev((_e, [g, n, a]) => globalThis[g]?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [`__n14${key}`, step, args ?? {}]),
      sleep(20000).then(() => ({ error: 'no answer' }))
    ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const call = (key, ns, fn, ...args) => run(key, 'call', { ns, fn, args })
  for (const key of Object.keys(EXT)) {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: EXT[key] })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${key} loaded: ${JSON.stringify(ext)}`)
    exts[key] = ext
    await ev(
      async ({ session, BrowserWindow }, [part, i, g]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/driver.html`)
        globalThis[g] = w
      },
      [partition, ext.id, `__n14${key}`]
    )
    await until(() => run(key, 'hello'), (v) => v === true, `${key} worker`, 15000)
  }
  /** the favicon the "fav" extension gets for a page: the colour of its middle, or its status */
  const extFavicon = (pageUrl) =>
    ev(
      (_e, [g, code]) => globalThis[g].webContents.executeJavaScript(code, true),
      [
        '__n14fav',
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
  const isRed = (v) => Array.isArray(v?.rgb) && v.rgb[0] > 150 && v.rgb[1] < 80

  await part('N1a the extension favicon reader goes through the profile session and its proxy', async () => {
    await ev(({ session }, [p, pp]) => session.fromPartition(p).setProxy({ proxyRules: `http=127.0.0.1:${pp}` }), [partition, proxyPort])
    try {
      const page = 'http://icon.test/n1a-page'
      const route = await ev(({ session }, [p, u]) => session.fromPartition(p).resolveProxy(u), [partition, page])
      await openIn(W, page)
      const icon = await until(() => extFavicon(page), (v) => isGreen(v), 'the proxied icon for the extension', 8000).catch(() => null)
      const iconReads = proxied.filter((r) => r.url.includes('/n1a-icon.png'))
      console.log('net14: N1a measured', JSON.stringify({ route, icon, proxied: proxied.map((r) => r.url), iconReads }))
      assert.ok(iconReads.length >= 1, 'the icon read did not go through the profile\'s proxy')
      assert.deepEqual(iconReads.filter((r) => r.cookie), [], 'the icon read carried cookies')
      assert.ok(isGreen(icon), 'the extension did not get the icon read through the proxy: ' + JSON.stringify(icon))
    } finally {
      await ev(({ session }, p) => session.fromPartition(p).setProxy({ mode: 'direct' }), partition)
    }
  })

  await part('N1b a public-looking page host that resolves to this machine is no exception for its own icon', async () => {
    // own.test: the page and its icon on the same public-looking name, which resolves to this machine
    const page = at('/n1b-page?icon=' + encodeURIComponent(at('/n1b-own-red.png', 'own.test')), 'own.test')
    await openIn(W, page)
    // a page on this machine by its address keeps its own icon (control)
    const local = at('/n1b-local?icon=' + encodeURIComponent(at('/n1b-local-green.png')))
    await openIn(W, local)
    const localIcon = await until(() => extFavicon(local), (v) => isGreen(v), 'the local page\'s own icon', 8000).catch(() => null)
    await sleep(1500)
    const ownIcon = await extFavicon(page)
    console.log('net14: N1b measured', JSON.stringify({ ownReads: ownReadsOf('/n1b-own'), allOwn: hitsOf('/n1b-own').length, ownIcon, localReads: ownReadsOf('/n1b-local-green').length, localIcon }))
    assert.ok(isGreen(localIcon), 'the icon of a page on 127.0.0.1 is no longer read: ' + JSON.stringify(localIcon))
    assert.deepEqual(ownReadsOf('/n1b-own'), [], 'swyr read an icon on this machine for a public-looking page host')
    assert.ok(!isRed(ownIcon), 'the extension got the icon from this machine')
  })

  // ----- N2: private windows
  /** a private window with a first page loaded; its session's resolveHost answers as `answer` says (null: as before) */
  const privateWindow = async (answers) => {
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => winOf(s, P)?.activeSpaceId, 'the private window')
    await openIn(P, at('/n2-first'))
    await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((c) => !c.isDestroyed() && c.getURL().startsWith(u)), at('/n2-first')), Boolean, 'the first private page')
    await ev(({ webContents }, [u, a]) => {
      const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(u))
      const ses = wc.session
      const original = ses.resolveHost.bind(ses)
      ses.resolveHost = (host, opts) => {
        const v = a[host]
        if (v === 'stall') return new Promise(() => {})
        if (v) return Promise.resolve({ endpoints: [{ address: v, family: 'ipv4' }] })
        return original(host, opts)
      }
    }, [at('/n2-first'), answers])
    return P
  }
  const closePrivate = async (P) => {
    await dispatchIn(P, 'window.close', {})
    await t.waitFor((s) => !winOf(s, P), 'the private window closed')
  }

  await part('N2a a stalled lookup frees its slot when its time is up, and the kept icons go with the private window', async () => {
    const P = await privateWindow({ 'stall-a.test': 'stall', 'stall-b.test': 'stall' })
    let kept = null
    try {
      // two icons whose lookups never answer take both slots
      await openIn(P, at('/n2-stall-a?icon=' + encodeURIComponent('http://stall-a.test/a.png')))
      await openIn(P, at('/n2-stall-b?icon=' + encodeURIComponent('http://stall-b.test/b.png')))
      await sleep(300)
      // a third tab's own icon waits for a slot
      const id = await openIn(P, at('/n2-third?icon=' + encodeURIComponent('/n2-third-green.png')))
      const t0 = Date.now()
      const fav = await t
        .waitFor((s) => s.items.find((i) => i.id === id)?.favicon, 'the third icon', 9000)
        .then((s) => s.items.find((i) => i.id === id).favicon)
        .catch(() => null)
      const waited = Date.now() - t0
      const keptBefore = await ev(() => globalThis.__swyr.privateIconsKept?.() ?? null)
      await closePrivate(P)
      await sleep(500)
      kept = await ev(() => globalThis.__swyr.privateIconsKept?.() ?? null)
      console.log('net14: N2a measured', JSON.stringify({ fav: fav?.slice(0, 22) ?? null, waited, thirdReads: hitsOf('/n2-third-green').length, keptBefore, kept }))
      assert.ok(fav?.startsWith('data:image/'), 'the third icon never got a slot: the stalled lookups held both past their time')
      assert.ok(Array.isArray(keptBefore) && keptBefore.some((n) => n > 0), 'the private reader kept no icon to free: ' + JSON.stringify(keptBefore))
      assert.ok(Array.isArray(kept) && kept.every((n) => n === 0), 'a closed private window\'s icons are still kept: ' + JSON.stringify(kept))
    } finally {
      if (kept === null) await closePrivate(P).catch(() => undefined)
    }
  })

  await part('N2b a private icon read goes to the address that was checked, not to a later answer', async () => {
    // the session's lookup says a public address; Chromium's own lookup of the same name gives this machine
    const P = await privateWindow({ 'rebind.test': '192.0.2.10' })
    try {
      const id = await openIn(P, at('/n2b-page?icon=' + encodeURIComponent(at('/n2b-rebind-red.png', 'rebind.test'))))
      await sleep(2500)
      const fav = (await t.state()).items.find((i) => i.id === id)?.favicon ?? null
      const dns = await ev(() => globalThis.__swyrFaviconDns ?? null)
      console.log('net14: N2b measured', JSON.stringify({ reads: ownReadsOf('/n2b-rebind'), all: hitsOf('/n2b-rebind').length, fav: fav?.slice(0, 22) ?? null, connects: dns?.connects ?? null }))
      assert.deepEqual(ownReadsOf('/n2b-rebind'), [], 'the icon read went to this machine after the check saw a public address')
      assert.equal(fav, null)
      assert.ok(dns?.connects?.includes('192.0.2.10'), 'the read did not go to the checked address')
    } finally {
      await closePrivate(P)
    }
  })

  // ----- N3: downloads.download
  await part('N3 downloads with a body need a host permission; hosts on this machine need one naming them', async () => {
    // pub.test resolves to a public address for the profile's checks (Chromium itself reaches the local server)
    await ev(({ session }, p) => {
      const ses = session.fromPartition(p)
      const original = ses.resolveHost.bind(ses)
      ses.resolveHost = (host, opts) => (host === 'pub.test' ? Promise.resolve({ endpoints: [{ address: '192.0.2.20', family: 'ipv4' }] }) : original(host, opts))
    }, partition)
    await ev(({ session }, [p, u]) => session.fromPartition(p).cookies.set({ url: u, name: 'n3c', value: 'secret' }), [partition, at('/', 'pub.test')])
    const dl = (key, opts) => call(key, 'downloads', 'download', opts)
    const r = {}
    // an ordinary GET of a public file: no host permission needed (as in Chrome)
    r.publicGet = await dl('dlnone', { url: at('/n3-public-get', 'pub.test'), filename: 'n3/public-get.bin' })
    // a body to a public host the extension has no permission for
    r.publicPost = await dl('dlnone', { url: at('/n3-public-post', 'pub.test'), method: 'POST', body: 'x=1', filename: 'n3/public-post.bin' })
    // ... and with a permission for it (<all_urls>)
    r.publicPostAll = await dl('dlall', { url: at('/n3-public-post-all', 'pub.test'), method: 'POST', body: 'x=2', filename: 'n3/public-post-all.bin' })
    // this machine: no permission, <all_urls>, and a permission naming 127.0.0.1
    r.localNone = await dl('dlnone', { url: at('/n3-local-none'), filename: 'n3/local-none.bin' })
    r.localAll = await dl('dlall', { url: at('/n3-local-all'), filename: 'n3/local-all.bin' })
    r.localOwnGet = await dl('dlown', { url: at('/n3-local-own-get'), filename: 'n3/local-own-get.bin' })
    r.localOwnPost = await dl('dlown', { url: at('/n3-local-own-post'), method: 'POST', body: 'x=3', filename: 'n3/local-own-post.bin' })
    // a POST redirected (307, body kept) from the named host to another host on this machine
    r.redirected = await dl('dlown', { url: at('/n3-redir?to=' + encodeURIComponent(at('/n3-redir-target', 'localhost'))), method: 'POST', body: 'x=4', filename: 'n3/redir.bin' })
    await sleep(1500)
    const seen = (p) => hitsOf(p).map((h) => `${h.method} ${h.host}${h.cookie ? ' cookie' : ''}`)
    const measured = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v?.err ? 'refused: ' + v.err.slice(0, 70) : v?.ok !== undefined ? 'ok' : JSON.stringify(v)]))
    const reached = Object.fromEntries(['/n3-public-get', '/n3-public-post?', '/n3-public-post-all', '/n3-local-none', '/n3-local-all', '/n3-local-own-get', '/n3-local-own-post', '/n3-redir-target'].map((p) => [p, seen(p)]))
    reached['/n3-public-post'] = hits.filter((h) => h.path === '/n3-public-post').map((h) => `${h.method} ${h.host}`)
    console.log('net14: N3 measured', JSON.stringify({ measured, reached }))
    assert.ok(r.publicGet?.ok !== undefined, 'an ordinary GET of a public file was refused: ' + JSON.stringify(r.publicGet))
    assert.ok(r.publicPost?.err, 'a POST to a host without a host permission was accepted')
    assert.deepEqual(reached['/n3-public-post'], [], 'a POST to a host without a host permission was sent')
    assert.ok(r.publicPostAll?.ok !== undefined, 'a POST with a host permission was refused: ' + JSON.stringify(r.publicPostAll))
    assert.ok(r.localNone?.err, 'a download from this machine without a host permission was accepted')
    assert.ok(r.localAll?.err, 'a download from this machine with only <all_urls> was accepted')
    assert.deepEqual([...reached['/n3-local-none'], ...reached['/n3-local-all']], [], 'a download from this machine was requested without a host permission naming it')
    assert.ok(r.localOwnGet?.ok !== undefined && r.localOwnPost?.ok !== undefined, 'a download from a host the extension names was refused: ' + JSON.stringify([r.localOwnGet, r.localOwnPost]))
    assert.ok(r.redirected?.err, 'a POST redirected to another host on this machine was accepted')
    assert.deepEqual(reached['/n3-redir-target'], [], 'a POST was redirected to another host on this machine')
  })

  // ----- N4: the store install check
  await part('N4 a store package that differs from what the store page showed is asked again, and Cancel leaves nothing', async () => {
    // the store's origin and its download address come from the local server (test only), as in tests/p0-standins.mjs
    assert.ok(STORE_ORIGIN, 'the store origin from the store library')
    const storeHost = new URL(STORE_ORIGIN).hostname
    await ev(async ({ session, net }, [part, base, storeHost, downloadHost]) => {
      const ses = session.fromPartition(part)
      ses.protocol.handle('https', (req) => {
        const u = new URL(req.url)
        if (u.hostname === storeHost) return net.fetch(`${base}/store${u.pathname === '/icon.png' ? '/icon.png' : u.pathname}`)
        return net.fetch(req, { bypassCustomProtocolHandlers: true })
      })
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
    }, [partition, at(''), storeHost, DOWNLOAD_HOST])
    const store = STORE_ORIGIN
    const inPage = (js) =>
      ev(({ webContents }, [p, c]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        return wc ? wc.executeJavaScript(c, true) : null
      }, [store, js])
    const press = async () => {
      const before = await inPage('window.__results.length')
      await ev(async ({ webContents }, p) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        wc.debugger.attach('1.3')
        try {
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 120, y: 110, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
            await new Promise((r) => setTimeout(r, 80))
          }
        } finally {
          wc.debugger.detach()
        }
      }, store)
      return until(() => inPage('window.__results'), (r) => Array.isArray(r) && r.length > before, 'the store answered', 20000).then((r) => r.at(-1))
    }
    const answers = (a) => ev((_e, a) => globalThis.__swyr.storeInstallAnswers(a), a)
    const askLog = () => ev(() => globalThis.__swyr.storeInstallLog?.() ?? [])
    const installed = () => ev(({ session }, [part, id]) => Boolean(session.fromPartition(part).extensions.getExtension(id)), [partition, STORE_ID])
    const packages = () => ev(() => globalThis.__swyr.storePackagesDownloaded?.() ?? null)
    const exists = (dirs) => ev((_e, d) => (d ?? []).map((x) => process.getBuiltinModule('node:fs').existsSync(x)), dirs)

    const itemId = await t.dispatch('tab.new', { url: `${store}/detail/${STORE_ID}` })
    await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.title === 'Store: net14', 'the store page')
    await sleep(300)
    // Add, then Cancel on the second question
    await answers(['add', 'cancel'])
    const first = await press()
    await sleep(800)
    const log1 = await askLog()
    const pk1 = await packages()
    const left1 = await exists(pk1)
    const inst1 = await installed()
    console.log('net14: N4 measured cancel', JSON.stringify({ result: first, log: log1, packages: pk1, left: left1, installed: inst1, crxRequests }))
    assert.equal(inst1, false, 'a package that differs from what was shown was installed after one question')
    assert.equal(first, 'user_cancelled')
    const again = log1.find((q) => q.how === 'asked again')
    assert.ok(again, 'no second question for a package that differs from what was shown')
    assert.equal(again.name, REAL.name, 'the second question names the package\'s own name')
    assert.deepEqual(again.sites, ['all sites'], 'the second question names the package\'s own sites')
    assert.ok(again.differs.some((d) => d.includes('cookies')), 'the added permission is named: ' + JSON.stringify(again.differs))
    assert.equal(again.added, false)
    assert.ok(Array.isArray(pk1) && pk1.length === 1 && left1.every((x) => x === false), 'the declined package\'s files stayed: ' + JSON.stringify({ pk1, left1 }))
    // Add on both questions installs the package
    await answers(['add', 'add'])
    const second = await press()
    const inst2 = await until(installed, (v) => v === true, 'installed after two Adds', 10000).catch(() => false)
    const log2 = await askLog()
    console.log('net14: N4 measured add', JSON.stringify({ result: second, last: log2.at(-1), installed: inst2 }))
    assert.equal(second, 'success')
    assert.equal(inst2, true)
    assert.equal(log2.at(-1).how, 'asked again')
    assert.equal(log2.at(-1).added, true)
  })
} finally {
  await t.close().catch(() => undefined)
  server.close()
  proxy.close()
}

if (failures.length) {
  console.log(`net14: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('net14: all passed')
