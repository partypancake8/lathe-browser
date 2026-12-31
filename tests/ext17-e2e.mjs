// Extension installs and extension questions (BUGS.md rows 880 to 885, and 748). Two hidden launches on one temporary
// profile; local servers on 127.0.0.1 only; the store is a local stand-in, nothing reaches the internet.
//   E1  a store package waiting on its second question is never loaded at the next launch: quit during the question,
//       relaunch, and the extension is not installed and its unpacked folder is gone
//   E2  the package check compares every site pattern: a 21st pattern the store page did not show asks again
//   E3  an extension id from the store page that is not 32 letters a to p is refused before any question or download
//   E4  a copy of the extension left on disk that is not installed is never compared in place of a fresh download,
//       and is left where it is; the approved package is the one that loads
//   E5  permissions.request asks in the window of the page that asked, or the window the person is in; with no such
//       window of the extension's profile it is refused at once; unanswered, it is refused when its time is up even
//       if it never came on screen
//   E6  identity.launchWebAuthFlow: with a window of the profile the sign-in opens there; without one it is refused
//       at once and nothing opens; without interaction nothing ever shows (not even a page's alert) and it settles
//       with "User interaction required."
//   E7  a store package placed slowly is still placed whole: its waiting folder goes only after it moved out
//   E8  what the person added in the store loads again at the next launch, from the folder it was added to
//   E9  an installed extension that is off is on again after Add in the store
// EXT17_ONLY=E2,E5 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

const require = createRequire(path.join(repo, 'package.json'))
const AdmZip = require('adm-zip')

watchdog('ext17', 10)
const only = (process.env.EXT17_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('ext17:', id, label)
  try {
    await fn()
    console.log('ext17: PASS', id, label)
  } catch (err) {
    console.log(
      'ext17: FAIL',
      id,
      label,
      '\n  ',
      String(err?.stack || err)
        .split('\n')
        .slice(0, 8)
        .join('\n   ')
    )
    failures.push(id)
  }
}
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

const work = tmpDir('swyr-ext17-')
const userData = path.join(work, 'profile')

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
/** one store extension: what the store page shows, and the package it serves */
function storeExt(tag, shown, real) {
  const key = newKey()
  const id = idOf(spki(key))
  const base = {
    manifest_version: 3,
    version: '2.0.0',
    background: { service_worker: 'sw.js' }
  }
  const SHOWN = { ...base, name: `ext17 ${tag}`, ...shown }
  const REAL = { ...SHOWN, ...real }
  return {
    tag,
    key,
    id,
    SHOWN,
    REAL,
    crx: crx3(key, {
      'manifest.json': JSON.stringify(REAL),
      'sw.js': '// worker\n'
    }),
    keyB64: spki(key).toString('base64')
  }
}
const sites20 = Array.from({ length: 20 }, (_, i) => `https://s${i}.example.com/*`)
const STORE = {
  // E1: the package asks for more than was shown, so a second question comes
  e1: storeExt('one', { permissions: ['storage'], host_permissions: ['https://*.example.com/*'] }, { permissions: ['storage', 'cookies'] }),
  // E2: twenty sites shown, the package has a twenty-first
  e2: storeExt('two', { permissions: ['storage'], host_permissions: sites20 }, { host_permissions: [...sites20, 'https://s20.example.com/*'] }),
  // E4: the copy left on disk is what was shown; the package itself asks for more
  e4: storeExt('four', { permissions: ['storage'], host_permissions: ['https://*.example.com/*'] }, { permissions: ['storage', 'cookies'] }),
  // E7: the package is what was shown, so one question approves it
  e7: storeExt('seven', { permissions: ['storage'] }, {})
}
const crxById = new Map(Object.values(STORE).map((x) => [x.id, x.crx]))
const crxAsked = []
const storeLib = fs.readFileSync(path.join(repo, 'node_modules/electron-chrome-web-store/dist/cjs/browser/index.js'), 'utf8')
const STORE_ORIGIN = /WEBSTORE_URL = "(https:\/\/[^"]+)"/.exec(storeLib)?.[1]
const DOWNLOAD_HOST = new URL(/new URL\("(https:\/\/[^"]+\/service\/update2\/crx)"\)/.exec(storeLib)?.[1] ?? 'https://unknown.invalid/').hostname

// ----- a test extension (E5, E6): the ext-gates2 driver with its own manifest
const GATES = path.join(repo, 'tests/fixtures/ext-gates2/opt')
const extDir = path.join(work, 'ext-ask')
fs.mkdirSync(extDir)
fs.copyFileSync(path.join(GATES, 'driver.html'), path.join(extDir, 'driver.html'))
fs.copyFileSync(path.join(GATES, 'sw.js'), path.join(extDir, 'sw.js'))
fs.writeFileSync(
  path.join(extDir, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'ext17 ask',
    version: '1.0',
    permissions: ['identity'],
    optional_permissions: ['contextMenus'],
    optional_host_permissions: ['http://127.0.0.1/*'],
    action: {},
    background: { service_worker: 'sw.js' }
  })
)

// ----- the local server: the store stand-in, sign-in pages, a page that asks for the location
const hits = []
const storePage = () => `<!doctype html><meta charset="utf-8"><title>Store: ext17</title><style>body{margin:0}</style>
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
    return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'))
  }
  if (p === '/store/crx') {
    const id = new URLSearchParams(u.searchParams.get('x') ?? '').get('id') ?? ''
    crxAsked.push(id)
    const crx = crxById.get(id)
    if (!crx) {
      res.writeHead(404)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'application/x-chrome-extension' })
    return res.end(crx)
  }
  if (p.startsWith('/store/')) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    })
    return res.end(storePage())
  }
  hits.push(p)
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  })
  if (p === '/auth-alert') return res.end('<!doctype html><title>sign in</title><script>alert("sign in please"); confirm("really?")</script>')
  if (p === '/auth-redirect') return res.end(`<!doctype html><title>sign in</title><script>location.href = 'https://' + ${JSON.stringify(u.searchParams.get('id') ?? '')} + '.chromiumapp.org/cb?ok=1'</script>`)
  if (p === '/geo') return res.end('<!doctype html><title>geo</title><p>geo')
  res.end(`<!doctype html><title>${p.replace(/[^a-z0-9-]/gi, '')}</title><p>page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const at = (p) => `http://127.0.0.1:${port}${p}`

/** one launch on the shared profile folder */
async function start(env = {}) {
  const saved = {}
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  for (const k of Object.keys(env)) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const dispatchIn = (id, command, payload) =>
    ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), {
      id,
      command,
      payload
    })
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  return { t, ev, dispatchIn, s0, profile, partition }
}

// ======================================================================= the first launch: the store
// what the stand-in for the store does not answer (its page's icon) goes to this machine, not to the live store
const STORE_HERE = [new URL(STORE_ORIGIN).hostname, DOWNLOAD_HOST].map((h) => `MAP ${h} 127.0.0.1`).join(',')
let A = await start({ SWYR_TEST_HOST_RULES: STORE_HERE })
let held = { staged: [], extDir: '' }
try {
  const { t, ev, s0, profile, partition } = A
  const extensionsDir = path.join(userData, 'extensions', profile.id)
  assert.ok(STORE_ORIGIN, 'the store origin from the store library')
  const storeHost = new URL(STORE_ORIGIN).hostname
  // the store's origin and its package download address come from the local server (test only), as in net14
  await ev(
    async ({ session, net }, [part, base, storeHost, downloadHost]) => {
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
              if (mapped)
                opts = {
                  ...opts,
                  origin: local.origin,
                  path: mapped,
                  headers: Array.isArray(opts.headers) ? opts.headers.map((h, i) => (i % 2 === 1 && String(opts.headers[i - 1]).toLowerCase() === 'host' ? local.host : h)) : opts.headers
                }
              return target.dispatch(opts, handler)
            }
          }
          const v = target[prop]
          return typeof v === 'function' ? v.bind(target) : v
        }
      })
    },
    [partition, at(''), storeHost, DOWNLOAD_HOST]
  )
  const inPage = (js) =>
    ev(
      ({ webContents }, [p, c]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        return wc ? wc.executeJavaScript(c, true) : null
      },
      [STORE_ORIGIN, js]
    )
  /** press Add to Chrome for { id, manifest, name }; resolves with the store's answer (null: wait: false) */
  const press = async (next, wait = true) => {
    await inPage(`window.__next = ${JSON.stringify(next)}; true`)
    const before = await inPage('window.__results.length')
    await ev(async ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      wc.debugger.attach('1.3')
      try {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
            type,
            x: 120,
            y: 110,
            button: 'left',
            clickCount: type === 'mouseMoved' ? 0 : 1
          })
          await new Promise((r) => setTimeout(r, 80))
        }
      } finally {
        wc.debugger.detach()
      }
    }, STORE_ORIGIN)
    if (!wait) return null
    return until(
      () => inPage('window.__results'),
      (r) => Array.isArray(r) && r.length > before,
      'the store answered',
      20000
    ).then((r) => r.at(-1))
  }
  const ofExt = (x) => ({
    id: x.id,
    manifest: JSON.stringify(x.SHOWN),
    name: x.SHOWN.name
  })
  const answers = (a) => ev((_e, a) => globalThis.__swyr.storeInstallAnswers(a), a)
  const askLog = () => ev(() => globalThis.__swyr.storeInstallLog?.() ?? [])
  const installed = (id) => ev(({ session }, [part, id]) => Boolean(session.fromPartition(part).extensions.getExtension(id)), [partition, id])
  const loadedPath = (id) => ev(({ session }, [part, id]) => session.fromPartition(part).extensions.getExtension(id)?.path ?? null, [partition, id])
  const packages = () => ev(() => globalThis.__swyr.storePackagesDownloaded?.() ?? [])

  const W = s0.windows[0].id
  const itemId = await t.dispatch('tab.new', {
    url: `${STORE_ORIGIN}/detail/ext17`
  })
  await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.title === 'Store: ext17', 'the store page')
  await sleep(300)
  void W

  await part('E3', 'an id that is not 32 letters a to p is refused before any question, folder or download', async () => {
    const bad = ['../x', 'a'.repeat(31), 'a'.repeat(31) + 'z']
    const results = []
    for (const id of bad) {
      await answers(['add', 'add'])
      const before = (await askLog()).length
      const crxBefore = crxAsked.length
      const r = await press({
        id,
        manifest: JSON.stringify(STORE.e1.SHOWN),
        name: 'ext17 bad id'
      })
      await sleep(300)
      const log = (await askLog()).slice(before)
      results.push({ id, r, log, crx: crxAsked.slice(crxBefore) })
      await answers([])
    }
    const escaped = fs.existsSync(path.join(extensionsDir, '..', 'x'))
    console.log('ext17: E3 measured', JSON.stringify({ results, escaped }))
    for (const x of results) {
      assert.equal(x.log.length, 1, `one record for ${x.id}: ${JSON.stringify(x.log)}`)
      assert.equal(x.log[0].how, 'refused', `${x.id} was ${x.log[0].how}, not refused`)
      assert.equal(x.log[0].why, 'not an extension id')
      assert.deepEqual(x.crx, [], `a package was requested for ${x.id}`)
    }
    assert.equal(escaped, false)
  })

  await part('E2', 'a package with a 21st site the store page did not show is asked about again', async () => {
    await answers(['add', 'cancel'])
    const before = (await askLog()).length
    const r = await press(ofExt(STORE.e2))
    await sleep(500)
    const log = (await askLog()).slice(before)
    const inst = await installed(STORE.e2.id)
    await answers([])
    console.log('ext17: E2 measured', JSON.stringify({ r, log, inst }))
    const again = log.find((q) => q.how === 'asked again')
    assert.ok(again, 'no second question for a package with a site the store page did not show')
    assert.ok(
      again.differs.some((d) => d.includes('s20.example.com')),
      JSON.stringify(again.differs)
    )
    assert.equal(inst, false, 'installed after one question')
    assert.equal(r, 'user_cancelled')
  })

  await part('E4', 'a copy left on disk that is not installed is not trusted; the fresh package is compared and loaded', async () => {
    const x = STORE.e4
    // a copy of exactly what the store page shows (with the package key), left in the extensions folder while swyr
    // runs: not installed (not loaded, not in the settings)
    const leftover = path.join(extensionsDir, x.id, '2.0.0_0')
    fs.mkdirSync(leftover, { recursive: true })
    fs.writeFileSync(path.join(leftover, 'manifest.json'), JSON.stringify({ ...x.SHOWN, key: x.keyB64 }))
    fs.writeFileSync(path.join(leftover, 'sw.js'), '// leftover\n')
    await answers(['add', 'cancel'])
    const before = (await askLog()).length
    const r1 = await press(ofExt(x))
    await sleep(500)
    const log1 = (await askLog()).slice(before)
    const inst1 = await installed(x.id)
    const kept1 = fs.existsSync(path.join(leftover, 'manifest.json'))
    await answers([])
    console.log('ext17: E4 measured cancel', JSON.stringify({ r1, log1, inst1, kept1 }))
    assert.equal(inst1, false, 'the leftover copy was compared and installed with one question')
    assert.ok(
      log1.some((q) => q.how === 'asked again'),
      'the fresh package was not compared: ' + JSON.stringify(log1)
    )
    assert.ok(kept1, 'the leftover copy (not made by swyr for this install) was removed')
    // Add on both: the approved package is the one that loads; the leftover stays as it was
    await answers(['add', 'add'])
    const r2 = await press(ofExt(x))
    const inst2 = await until(
      () => installed(x.id),
      (v) => v === true,
      'installed',
      10000
    ).catch(() => false)
    const p2 = await loadedPath(x.id)
    const loadedManifest = p2 ? JSON.parse(fs.readFileSync(path.join(p2, 'manifest.json'), 'utf8')) : null
    await answers([])
    console.log('ext17: E4 measured add', JSON.stringify({ r2, inst2, p2, perms: loadedManifest?.permissions }))
    assert.equal(r2, 'success')
    assert.equal(inst2, true)
    assert.notEqual(path.resolve(p2), path.resolve(leftover), 'the leftover copy was loaded')
    assert.ok(loadedManifest?.permissions?.includes('cookies'), 'the loaded package is not the approved one')
    assert.ok(fs.existsSync(path.join(leftover, 'manifest.json')), 'the leftover copy was removed')
  })

  await part('E7', 'an approved package is moved out before its waiting folder is removed', async () => {
    // the extensions folder answers slowly while the package is placed
    await ev((_e, id) => {
      const fsp = process.getBuiltinModule('node:fs').promises
      const mkdir = fsp.mkdir
      globalThis.__e17undo = () => (fsp.mkdir = mkdir)
      fsp.mkdir = async (p, ...a) => {
        const r = await mkdir.call(fsp, p, ...a)
        if (String(p).endsWith(id) && !String(p).includes('extension-staging')) await new Promise((r) => setTimeout(r, 600))
        return r
      }
    }, STORE.e7.id)
    await answers(['add'])
    const before = (await askLog()).length
    const r = await press(ofExt(STORE.e7))
    const inst = await installed(STORE.e7.id)
    const log = (await askLog()).slice(before)
    await ev(() => globalThis.__e17undo())
    await answers([])
    const waiting = path.join(userData, 'extension-staging', profile.id)
    const left = fs.existsSync(waiting) ? fs.readdirSync(waiting).filter((x) => x !== 'pending.json') : []
    console.log('ext17: E7 measured', JSON.stringify({ r, inst, log, left }))
    assert.equal(inst, true, 'the approved package did not install: ' + JSON.stringify(log))
    assert.equal(r, 'success')
    assert.deepEqual(left, [], 'the waiting folder is still there')
  })

  await part('E9', 'an installed extension that is off is on again after Add in the store', async () => {
    const id = STORE.e7.id
    assert.equal(await t.dispatch('extensions.toggle', { id, profileId: profile.id, enabled: false }), true)
    assert.equal(await installed(id), false)
    await answers(['add'])
    const r = await press(ofExt(STORE.e7))
    await answers([])
    assert.equal(r, 'success')
    assert.equal(await installed(id), true)
    assert.equal((await t.state()).settings.extensions.find((x) => x.id === id)?.enabled, true)
  })

  // E1, first half: Add, then the second question is held open while swyr quits
  if (!only.length || only.includes('E1')) {
    await answers(['add', 'add-held'])
    await press(ofExt(STORE.e1), false)
    await until(
      () => ev(() => globalThis.__swyr.storeInstallHeld()),
      (n) => n === 1,
      'the second question is open',
      20000
    ).catch(() => undefined)
    held = {
      staged: await packages(),
      extDir: path.join(extensionsDir, STORE.e1.id),
      heldNow: await ev(() => globalThis.__swyr.storeInstallHeld())
    }
    console.log('ext17: E1 held', JSON.stringify(held))
  }
} finally {
  await A.t.close({ keepProfile: true }).catch(() => undefined)
}

// ======================================================================= the second launch
// The store page's tab comes back at this launch, before the stand-in for the store is in place. The test tool's launch
// waits until every page it finds there has its first document, so a server that answers slowly or never ran it into its
// time limit: here the store's names point at this machine, whose refusal ends that load at once.
const B = await start({
  SWYR_PROMPT_TIMEOUT_MS: '2500',
  SWYR_TEST_HOST_RULES: STORE_HERE
})
try {
  const { t, ev, dispatchIn, s0, partition } = B
  const e1Staged = held.staged.filter((d) => d.includes(STORE.e1.id))

  await part('E1', 'a package waiting on its question when swyr quit is not loaded at the next launch, and its folder is gone', async () => {
    assert.equal(held.heldNow, 1, 'precondition: the second question was open at quit')
    const inst = await ev(({ session }, [part, id]) => Boolean(session.fromPartition(part).extensions.getExtension(id)), [partition, STORE.e1.id])
    const saved = (await t.state()).settings.extensions?.some((x) => x.id === STORE.e1.id) ?? false
    const left = e1Staged.map((d) => fs.existsSync(d))
    const inExtensions = fs.existsSync(held.extDir) ? fs.readdirSync(held.extDir) : []
    console.log('ext17: E1 measured', JSON.stringify({ inst, saved, staged: e1Staged, left, inExtensions }))
    assert.equal(inst, false, 'the unapproved package was loaded at launch')
    assert.equal(saved, false, 'the unapproved package was saved as installed')
    assert.ok(e1Staged.length === 1, 'precondition: one package was downloaded: ' + JSON.stringify(held.staged))
    assert.deepEqual(left, [false], 'the unpacked folder is still there')
    assert.deepEqual(inExtensions, [], 'something of the package is in the extensions folder')
  })

  await part('E8', 'the extensions the person added load at the next launch, from the folders they were added to', async () => {
    const at = await Promise.all([STORE.e4, STORE.e7].map((x) => ev(({ session }, [part, id]) => session.fromPartition(part).extensions.getExtension(id)?.path ?? null, [partition, x.id])))
    const saved = (await t.state()).settings.extensions
    for (const [i, x] of [STORE.e4, STORE.e7].entries()) {
      const rec = saved.find((e) => e.id === x.id)
      assert.deepEqual([rec?.enabled, rec?.source, rec?.needsApproval, rec?.path], [true, 'store', undefined, at[i]], x.tag)
      assert.ok(at[i], x.tag + ' is not loaded')
    }
  })

  // ----- the extension for E5 and E6, with a hidden driver page (chrome.* calls run in its worker)
  const ext = await t.dispatch('extensions.loadUnpacked', { path: extDir })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'loaded: ' + JSON.stringify(ext))
  await ev(
    async ({ session, BrowserWindow }, [part, i]) => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: {
          session: session.fromPartition(part),
          sandbox: true,
          contextIsolation: true
        }
      })
      await w.loadURL(`chrome-extension://${i}/driver.html`)
      globalThis.__e17 = w
    },
    [partition, ext.id]
  )
  const run = (step, args, ms = 20000) =>
    within(ev((_e, [n, a]) => globalThis.__e17.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [step, args ?? {}]), ms, () => ({ pending: true })).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  await until(
    () => run('hello', {}, 2000),
    (v) => v === true,
    'the worker answers',
    15000
  )
  const call = (ns, fn, args, ms) => run('call', { ns, fn, args }, ms)
  const W1 = s0.windows.find((w) => !w.incognito).id
  const focus = (id) => ev(({ BaseWindow }, i) => BaseWindow.fromId(i)?.emit('focus'), id)
  const prompts = async () => (await t.state()).windows.filter((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === ext.id).map((w) => ({ w: w.id, promptId: w.overlay.promptId }))
  const want = {
    permissions: ['contextMenus'],
    origins: ['http://127.0.0.1/*']
  }
  const openIn = async (w, url) => {
    const id = await dispatchIn(w, 'tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.url?.startsWith(url), 'loaded ' + url)
    return id
  }
  await openIn(W1, at('/w1'))
  // a user action for the extension: its toolbar button (no popup: action.onClicked)
  const gesture = async (w) => {
    await dispatchIn(w, 'extensions.openPopup', { id: ext.id })
    await sleep(150)
  }

  await part('E5', 'permissions.request asks in the right window, is refused without one, and is refused when its time is up', async () => {
    const r = {}
    // a: the window the person is in is a private window, a window of the profile is behind it: the question goes to
    // the window of the profile (never the private one), unseen there it is refused when its time is up
    const P = await t.dispatch('window.newIncognito', {})
    await sleep(800)
    await gesture(W1)
    await focus(P)
    await sleep(200)
    const tA = Date.now()
    let doneA = 0
    const askA = call('permissions', 'request', [want], 8000).then((v) => ((doneA = Date.now()), v))
    const shownA = await until(prompts, (p) => p.length > 0, 'a prompt', 2500).catch(() => [])
    for (const p of shownA)
      await dispatchIn(p.w, 'permission.respond', {
        allow: false,
        promptId: p.promptId
      })
    r.a = { result: await askA, ms: doneA - tA, shown: shownA }
    await dispatchIn(P, 'window.close', {}).catch(() => undefined)
    await sleep(500)

    // b: an extension page in a tab of a second window asks while the first window is the one in front
    const W3 = await t.dispatch('window.new', {})
    await sleep(800)
    const pageUrl = `chrome-extension://${ext.id}/driver.html?page`
    // opened by the extension itself in the second window (its own page)
    r.b0 = await call('tabs', 'create', [{ url: 'driver.html?page', windowId: W3, active: true }])
    const pageWc = await until(
      () =>
        ev(({ webContents }, u) => {
          const wc = webContents
            .getAllWebContents()
            .filter((w) => !w.isDestroyed() && w.getURL() === u)
            .at(-1)
          return wc && !wc.isLoading() ? wc.id : -1
        }, pageUrl),
      (v) => v >= 0,
      'the extension page',
      10000
    )
    await focus(W1)
    await sleep(200)
    await ev(({ webContents }, id) => {
      const wc = webContents.fromId(id)
      wc.sendInputEvent({
        type: 'mouseDown',
        x: 20,
        y: 20,
        button: 'left',
        clickCount: 1
      })
      wc.sendInputEvent({
        type: 'mouseUp',
        x: 20,
        y: 20,
        button: 'left',
        clickCount: 1
      })
    }, pageWc)
    await sleep(300)
    await ev(
      ({ webContents }, [id, w]) =>
        webContents.fromId(id).executeJavaScript(`window.__e5 = new Promise((r) => chrome.permissions.request(${JSON.stringify(w)}, (g) => r({ g, err: chrome.runtime.lastError?.message ?? null }))); true`, true),
      [pageWc, want]
    )
    const shownB = await until(prompts, (p) => p.length > 0, 'a prompt', 6000).catch(() => [])
    for (const p of shownB)
      await dispatchIn(p.w, 'permission.respond', {
        allow: false,
        promptId: p.promptId
      })
    r.b = {
      W1,
      W3,
      shown: shownB,
      result: await ev(({ webContents }, id) => webContents.fromId(id).executeJavaScript('window.__e5', true), pageWc)
    }
    await dispatchIn(W3, 'window.close', {}).catch(() => undefined)
    await sleep(500)

    // c: a page's question is on screen in the tab in front; the extension's question waits behind it; the tab goes to
    // the background before either is answered
    await focus(W1)
    const geoItem = await openIn(W1, at('/geo'))
    await dispatchIn(W1, 'tab.activate', { id: geoItem })
    await sleep(300)
    const geoWc = await ev(
      ({ webContents }, u) =>
        webContents
          .getAllWebContents()
          .filter((w) => !w.isDestroyed() && w.getURL() === u)
          .at(-1)?.id ?? -1,
      at('/geo')
    )
    await ev(({ webContents }, id) => webContents.fromId(id).executeJavaScript('navigator.geolocation.getCurrentPosition(() => {}, () => {}); true', true), geoWc)
    const sitePrompt = await t.waitFor((s) => s.windows.some((w) => w.id === W1 && w.overlay?.kind === 'permission' && !w.overlay.extension), 'the page prompt', 5000).catch(() => null)
    await gesture(W1)
    const tC = Date.now()
    const askC = call('permissions', 'request', [want], 9000)
    await sleep(300)
    const other = await openIn(W1, at('/other'))
    await dispatchIn(W1, 'tab.activate', { id: other })
    const resultC = await askC
    r.c = {
      sitePrompt: Boolean(sitePrompt),
      result: resultC,
      ms: Date.now() - tC,
      left: await prompts()
    }
    console.log('ext17: E5 measured', JSON.stringify(r))
    assert.deepEqual(
      r.a.shown.map((p) => p.w),
      [W1],
      'the question did not go to the window of the profile: ' + JSON.stringify(r.a)
    )
    assert.equal(r.a.result.ok, false, JSON.stringify(r.a.result))
    assert.deepEqual(
      r.b.shown.map((p) => p.w),
      [W3],
      "the prompt did not show in the asking page's window"
    )
    assert.equal(r.b.result?.g, false, JSON.stringify(r.b.result))
    assert.ok(r.c.sitePrompt, 'precondition: the page prompt was on screen')
    assert.ok(!r.c.result.pending, 'an unanswered prompt that never showed kept the request waiting')
    assert.equal(r.c.result.ok, false, JSON.stringify(r.c.result))
    assert.deepEqual(r.c.left, [], 'the refused prompt is still queued')
  })

  await part('E6', 'launchWebAuthFlow: opens in a window of the profile; without one it is refused at once; without interaction nothing shows', async () => {
    const r = {}
    // the dialogs a page could bring up are counted, never shown
    await ev(({ dialog }) => {
      globalThis.__e17dialogs = []
      for (const name of ['showMessageBox', 'showMessageBoxSync', 'showErrorBox']) {
        dialog[name] = () => {
          globalThis.__e17dialogs.push(name)
          return name === 'showMessageBox' ? Promise.resolve({ response: 0, checkboxChecked: false }) : 0
        }
      }
    })
    const flow = (url, interactive, ms = 15000) => call('identity', 'launchWebAuthFlow', [{ url, interactive }], ms)
    const tabsNow = async () => (await t.state()).items.filter((i) => i.kind === 'tab').length
    // with a window of the profile: the sign-in page opens there and the redirect comes back
    await focus(W1)
    const t0 = Date.now()
    r.withWindow = await flow(at(`/auth-redirect?id=${ext.id}`), true)
    r.withWindowMs = Date.now() - t0
    // without interaction: a page that never redirects, and one that brings up dialogs
    // the sign-in tab closes once its redirect came back
    await sleep(800)
    const tabs0 = await tabsNow()
    let t1 = Date.now()
    r.never = await flow(at('/auth-never'), false)
    r.neverMs = Date.now() - t1
    t1 = Date.now()
    r.alert = await flow(at('/auth-alert'), false)
    r.alertMs = Date.now() - t1
    r.alertHit = hits.includes('/auth-alert')
    r.tabsAdded = (await tabsNow()) - tabs0
    r.dialogs = await ev(() => globalThis.__e17dialogs)
    // no window of the profile: only a private window is open
    const P = await t.dispatch('window.newIncognito', {})
    await sleep(800)
    for (const w of (await t.state()).windows.filter((x) => !x.incognito)) await dispatchIn(w.id, 'window.close', {}).catch(() => undefined)
    await t.waitFor((s) => s.windows.every((w) => w.incognito), 'only the private window', 8000)
    await focus(P)
    const hitsBefore = hits.length
    const tabsP = await tabsNow()
    t1 = Date.now()
    r.noWindow = await flow(at('/auth-none'), true, 8000)
    r.noWindowMs = Date.now() - t1
    await sleep(500)
    r.noWindowHits = hits.slice(hitsBefore)
    r.noWindowTabs = (await tabsNow()) - tabsP
    console.log('ext17: E6 measured', JSON.stringify(r))
    assert.ok(String(r.withWindow.ok ?? '').startsWith(`https://${ext.id}.chromiumapp.org/cb?ok=1`), 'the sign-in in a window of the profile: ' + JSON.stringify(r.withWindow))
    assert.equal(r.never.err, 'User interaction required.', JSON.stringify(r.never))
    assert.ok(r.neverMs < 5000, 'took ' + r.neverMs)
    assert.ok(r.alertHit, 'precondition: the page with dialogs loaded')
    assert.equal(r.alert.err, 'User interaction required.', JSON.stringify(r.alert))
    assert.deepEqual(r.dialogs, [], 'a dialog was brought up for a sign-in without interaction')
    assert.equal(r.tabsAdded, 0, 'a tab opened for a sign-in without interaction')
    assert.equal(r.noWindow.err, 'Authorization page could not be loaded.', JSON.stringify(r.noWindow))
    assert.ok(r.noWindowMs < 3000, 'the refusal took ' + r.noWindowMs)
    assert.deepEqual(r.noWindowHits, [], 'the sign-in page loaded somewhere')
    assert.equal(r.noWindowTabs, 0, 'a tab opened in another window')
  })

  await part('E5', 'permissions.request with no window of the profile open is refused at once with the API error', async () => {
    // only a private window is open (E6 closed the others; done again here when E6 did not run)
    if (!(await t.state()).windows.some((w) => w.incognito)) {
      await t.dispatch('window.newIncognito', {})
      await sleep(800)
    }
    for (const w of (await t.state()).windows.filter((x) => !x.incognito)) await dispatchIn(w.id, 'window.close', {}).catch(() => undefined)
    await t.waitFor((s) => s.windows.every((w) => w.incognito), 'only the private window', 8000)
    // a click in the extension's own (hidden) page is the user action; the request is made from that page
    const driverWc = await ev(() => globalThis.__e17.webContents.id)
    await ev(({ webContents }, id) => {
      const wc = webContents.fromId(id)
      wc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 })
    }, driverWc)
    await sleep(300)
    const t0 = Date.now()
    const result = await within(ev(
        ({ webContents }, [id, w]) =>
          webContents.fromId(id).executeJavaScript(`new Promise((r) => chrome.permissions.request(${JSON.stringify(w)}, (g) => r({ g, err: chrome.runtime.lastError?.message ?? null })))`, true),
        [driverWc, want]
      ), 8000, () => ({ pending: true }))
    const ms = Date.now() - t0
    const shown = await prompts()
    console.log('ext17: E5 measured no window', JSON.stringify({ result, ms, shown }))
    assert.equal(result.err, 'Could not find an active window.', JSON.stringify(result))
    assert.ok(ms < 3000, 'the refusal took ' + ms + ' ms')
    assert.deepEqual(shown, [], 'a question showed')
  })
} finally {
  await B.t.close({ keepProfile: true }).catch(() => undefined)
  server.close()
}

if (failures.length) {
  console.log(`ext17: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext17: all passed')
