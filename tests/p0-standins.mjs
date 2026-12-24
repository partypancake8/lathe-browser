// P0 rows once marked "needs the real thing", proven hidden against faithful local stand-ins (one launch, local
// servers and test extensions only; nothing reaches a real store, provider or vault):
//   EXT-01  the Chrome Web Store's Add button: a local copy of the store page served at the store's own origin
//           (https://chromewebstore.google.com through a test-only protocol handler), the store library's real install
//           path (a signed CRX3 from a local stand-in for the download address), swyr's confirmation naming the
//           extension and its sites (Cancel installs nothing, Add installs and lists it as a store extension), and a
//           lookalike host (chromewebstore.google.com.<other>) refused without a question
//   EXT-06  an MV3 service worker stopped as Chrome stops an idle one wakes for a content script message, a tab update,
//           a finished navigation and an alarm
//   SIGN-10 a password manager stand-in: content script, an inline menu frame from the extension inside the site, a
//           desktop app reached through native messaging (a long-lived port to a local host), one click fills the
//           login with the input events sites listen for, and the site accepts it
//   SIGN-05 "Sign in with" in a pop-up: window.open from a click opens a tab (no small window), the provider's page
//           posts the code back to its opener across sites and closes itself, and the site is signed in
//   NET-04  waking from sleep probes for a captive portal and offers Sign in to network
// P0_ONLY=<row id>[,<row id>] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

const require = createRequire(path.join(repo, 'package.json'))
const AdmZip = require('adm-zip')

watchdog('p0-standins', 8)
const step = (name) => console.log('p0-standins:', name)
const only = (process.env.P0_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  step(name)
  try {
    await fn()
    console.log('p0-standins: PASS', name)
  } catch (err) {
    console.log('p0-standins: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

const work = tmpDir('swyr-p0-standins-')

// ----- keys and extension ids (Chrome: the first 16 bytes of the SHA-256 of the public key, as letters a to p)
const newKey = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const spki = (k) => k.publicKey.export({ type: 'spki', format: 'der' })
const idOf = (der) => [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')

// ----- a signed CRX3, as the store serves it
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
// the channels the store library registers (src/main/extensions/Extensions.ts STORE_CHANNELS must match)
const STORE_CHANNELS = [
  'chromeWebstore.beginInstall', 'chromeWebstore.completeInstall', 'chromeWebstore.enableAppLauncher', 'chromeWebstore.getBrowserLogin',
  'chromeWebstore.getExtensionStatus', 'chromeWebstore.getFullChromeVersion', 'chromeWebstore.getIsLauncherEnabled', 'chromeWebstore.getMV2DeprecationStatus',
  'chromeWebstore.getReferrerChain', 'chromeWebstore.getStoreLogin', 'chromeWebstore.getWebGLStatus', 'chromeWebstore.install',
  'chromeWebstore.isInIncognitoMode', 'chromeWebstore.isPendingCustodianApproval', 'chromeWebstore.setStoreLogin',
  'chrome.runtime.getManifest', 'chrome.management.getAll', 'chrome.management.setEnabled', 'chrome.management.uninstall'
]
const storeKey = newKey()
const STORE_ID = idOf(spki(storeKey))
const STORE_NAME = 'swyr store test'
const STORE_MANIFEST = {
  manifest_version: 3,
  name: STORE_NAME,
  version: '1.2.3',
  description: 'Installed from the local store stand-in.',
  host_permissions: ['https://*.example.com/*'],
  background: { service_worker: 'sw.js' }
}
const STORE_CRX = crx3(storeKey, { 'manifest.json': JSON.stringify(STORE_MANIFEST), 'sw.js': 'chrome.runtime.onInstalled.addListener(() => {})\n' })
const ICON = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

// ----- the service worker wake test extension
const wakeDir = path.join(work, 'ext-wake')
fs.mkdirSync(wakeDir)
fs.writeFileSync(
  path.join(wakeDir, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'swyr wake test',
    version: '1.0',
    permissions: ['tabs', 'alarms', 'storage', 'webNavigation'],
    host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['http://127.0.0.1/wake-page*'], js: ['content.js'], run_at: 'document_idle' }]
  })
)
fs.writeFileSync(
  path.join(wakeDir, 'sw.js'),
  `const boot = Math.random().toString(36).slice(2)
const hit = async (ev, extra = '') => {
  const { base } = await chrome.storage.local.get('base')
  if (base) await fetch(base + '/hit?ev=' + ev + '&boot=' + boot + extra).catch(() => {})
}
chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m.type === 'setup') { chrome.storage.local.set({ base: m.base }).then(() => reply({ boot })); return true }
  if (m.type === 'ping') { hit('message').then(() => reply({ boot })); return true }
  if (m.type === 'alarm') { chrome.alarms.create('wake', { when: Date.now() + m.ms }).then(() => reply({ boot })); return true }
})
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.status === 'complete' && /wake-target/.test(tab.url || '')) hit('tabs.onUpdated') })
chrome.webNavigation.onCompleted.addListener((d) => { if (d.frameId === 0 && /wake-nav/.test(d.url)) hit('webNavigation') })
chrome.alarms.onAlarm.addListener((a) => hit('alarm', '&name=' + a.name))
`
)
// the page asks through a DOM event (page scripts cannot reach the extension); the answer lands in a data attribute
fs.writeFileSync(
  path.join(wakeDir, 'content.js'),
  `document.addEventListener('swyr-wake', (e) => {
  const { key, msg } = JSON.parse(e.detail)
  chrome.runtime.sendMessage(msg).then((r) => { document.documentElement.dataset[key] = JSON.stringify(r) }, (err) => { document.documentElement.dataset[key] = JSON.stringify({ error: String(err) }) })
})
document.documentElement.dataset.wakeReady = '1'
`
)

// ----- the password manager stand-in and its desktop app (a native messaging host)
const vaultKey = newKey()
const VAULT_ID = idOf(spki(vaultKey))
const vaultDir = path.join(work, 'ext-vault')
fs.mkdirSync(vaultDir)
fs.writeFileSync(
  path.join(vaultDir, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'swyr vault test',
    version: '1.0',
    key: spki(vaultKey).toString('base64'),
    permissions: ['nativeMessaging', 'storage'],
    background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['fill.js'], run_at: 'document_idle' }],
    web_accessible_resources: [{ resources: ['menu.html', 'menu.js'], matches: ['http://127.0.0.1/*'] }]
  })
)
// the worker keeps one port to the desktop app, as password managers do, and answers by request id
fs.writeFileSync(
  path.join(vaultDir, 'sw.js'),
  `let port = null
let next = 1
const waiting = new Map()
function app() {
  if (port) return port
  port = chrome.runtime.connectNative('org.swyr.test_vault')
  port.onMessage.addListener((m) => { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m) } })
  port.onDisconnect.addListener(() => { port = null; for (const w of waiting.values()) w({ error: chrome.runtime.lastError?.message || 'disconnected' }); waiting.clear() })
  return port
}
const ask = (msg) => new Promise((r) => { const id = next++; waiting.set(id, r); app().postMessage({ ...msg, id }) })
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.type === 'logins') { ask({ action: 'logins', origin: m.origin }).then(reply); return true }
  if (m.type === 'fill') {
    if (!sender.tab) { reply({ error: 'no tab' }); return false }
    ask({ action: 'secret', origin: m.origin, username: m.username }).then((r) => {
      if (r.error) return reply(r)
      chrome.tabs.sendMessage(sender.tab.id, { type: 'fill', username: m.username, password: r.password }, { frameId: 0 }).then(reply, (e) => reply({ error: String(e) }))
    })
    return true
  }
})
`
)
fs.writeFileSync(
  path.join(vaultDir, 'fill.js'),
  `const pw = document.querySelector('input[type=password]')
if (pw) {
  const menu = document.createElement('iframe')
  menu.src = chrome.runtime.getURL('menu.html') + '?origin=' + encodeURIComponent(location.origin)
  menu.id = 'swyr-vault-menu'
  menu.style.cssText = 'position:fixed;left:0;top:200px;width:300px;height:60px;border:0;z-index:2147483647'
  document.body.appendChild(menu)
}
const set = (el, v) => {
  el.focus()
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.type !== 'fill') return
  const user = document.querySelector('input[autocomplete=username], input[type=email], input[name=username]')
  if (user) set(user, m.username)
  if (pw) set(pw, m.password)
  document.getElementById('swyr-vault-menu')?.remove()
  reply({ filled: Boolean(user && pw) })
})
`
)
fs.writeFileSync(path.join(vaultDir, 'menu.html'), '<!doctype html><meta charset="utf-8"><style>body{margin:0}button{width:300px;height:60px}</style><div id="list">…</div><script src="menu.js"></script>')
fs.writeFileSync(
  path.join(vaultDir, 'menu.js'),
  `const origin = new URLSearchParams(location.search).get('origin')
chrome.runtime.sendMessage({ type: 'logins', origin }).then((r) => {
  const list = document.getElementById('list')
  list.textContent = ''
  if (r.error) { list.textContent = 'error: ' + r.error; return }
  for (const l of r.logins) {
    const b = document.createElement('button')
    b.textContent = l.username
    b.onclick = () => chrome.runtime.sendMessage({ type: 'fill', origin, username: l.username }).then((x) => { document.title = 'filled ' + JSON.stringify(x) })
    list.appendChild(b)
  }
  document.title = 'logins ' + r.logins.length
})
`
)
const hostDir = path.join(work, 'hosts')
fs.mkdirSync(hostDir)
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
const hostLog = path.join(work, 'vault-host.log')
const hostScript = path.join(work, 'vault-host.mjs')
fs.writeFileSync(
  hostScript,
  `#!${process.execPath}
import fs from 'node:fs'
const log = (s) => fs.appendFileSync(${JSON.stringify(hostLog)}, s + '\\n')
log('start ' + process.argv.slice(2).join(' '))
const vault = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(work, 'vault.json'))}, 'utf8'))
let buf = Buffer.alloc(0)
const send = (m) => { const b = Buffer.from(JSON.stringify(m)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length); process.stdout.write(Buffer.concat([h, b])) }
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const m = JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString())
    buf = buf.subarray(4 + buf.readUInt32LE(0))
    log(m.action + ' ' + m.origin)
    const entries = vault[m.origin] || []
    if (m.action === 'logins') send({ id: m.id, logins: entries.map((e) => ({ username: e.username })) })
    else if (m.action === 'secret') { const e = entries.find((x) => x.username === m.username); send(e ? { id: m.id, password: e.password } : { id: m.id, error: 'no such login' }) }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
  { mode: 0o755 }
)
fs.writeFileSync(
  path.join(hostDir, 'org.swyr.test_vault.json'),
  JSON.stringify({ name: 'org.swyr.test_vault', description: 'swyr test vault', path: hostScript, type: 'stdio', allowed_origins: [`chrome-extension://${VAULT_ID}/`] })
)

// ----- local servers: the site and store stand-in (127.0.0.1), the sign-in provider (localhost: another site)
let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const IDP = (p) => `http://localhost:${port}${p}`
const hits = []
const crxRequests = []
const logins = []
let portalMode = 'open'
const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
const readBody = (req) =>
  new Promise((r) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => r(new URLSearchParams(b)))
  })
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')))
const storePage = (host) => `<!doctype html><meta charset="utf-8"><title>Store: ${STORE_NAME}</title><style>body{margin:0}</style>
<h1>${STORE_NAME} on ${host}</h1>
<button id="add" style="position:fixed;left:20px;top:80px;width:200px;height:60px">Add to Chrome</button>
<script>
window.__results = []
window.__installed = []
// what the install call rejected with: on a lookalike host the guarded channel gives no answer, so no callback runs
window.__refused = []
if (window.chrome && chrome.management && chrome.management.onInstalled) chrome.management.onInstalled.addListener((_e, info) => window.__installed.push(info && info.id))
document.getElementById('add').onclick = () => {
  if (!window.chrome || !chrome.webstorePrivate) { window.__results.push('no store api'); return }
  chrome.webstorePrivate.beginInstallWithManifest3({ id: ${JSON.stringify(STORE_ID)}, manifest: ${JSON.stringify(JSON.stringify(STORE_MANIFEST))}, iconUrl: 'https://' + location.host + '/icon.png', localizedName: ${JSON.stringify(STORE_NAME)} }, (r) => window.__results.push(r))?.catch((e) => window.__refused.push(String((e && e.message) || e)))
}
</script>`
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const host = (req.headers.host || '').split(':')[0]
  const p = u.pathname
  // --- the store stand-in (reached through the test protocol handler and the download stand-in)
  if (p === '/store/icon.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(ICON)
  }
  if (p === '/store/crx') {
    crxRequests.push(u.searchParams.get('x') || '')
    res.writeHead(200, { 'content-type': 'application/x-chrome-extension' })
    return res.end(STORE_CRX)
  }
  if (p.startsWith('/store/')) return html(res, storePage(u.searchParams.get('host') || ''))
  // --- the wake test
  if (p === '/hit') {
    hits.push({ ev: u.searchParams.get('ev'), boot: u.searchParams.get('boot'), name: u.searchParams.get('name') })
    res.writeHead(204)
    return res.end()
  }
  if (p.startsWith('/wake-')) return html(res, `<!doctype html><title>${p}</title><h1>${p}</h1>`)
  // --- a site with a login form
  if (p === '/login' && req.method === 'GET') {
    return html(res, `<!doctype html><meta charset="utf-8"><title>Log in</title><style>body{margin:0}</style>
<form id="f" method="POST" action="/login" style="margin:20px"><input name="username" autocomplete="username" id="u"><input name="password" type="password" id="p"><button>Log in</button></form>
<script>window.__inputs = []; for (const el of document.querySelectorAll('input')) el.addEventListener('input', () => window.__inputs.push(el.id))</script>`)
  }
  if (p === '/login' && req.method === 'POST') {
    const form = await readBody(req)
    logins.push({ username: form.get('username'), ok: form.get('password') === 'correct horse' })
    return html(res, `<!doctype html><title>${form.get('password') === 'correct horse' ? 'Welcome ' + form.get('username') : 'Wrong password'}</title>`)
  }
  // --- "Sign in with" a provider on another site, in a pop-up
  if (host === '127.0.0.1' && p === '/oauth-app') {
    return html(res, `<!doctype html><meta charset="utf-8"><title>App</title><style>body{margin:0}</style>
<button id="signin" style="position:fixed;left:20px;top:20px;width:240px;height:60px">Sign in with Local</button>
<script>
window.__messages = []
document.getElementById('signin').onclick = () => {
  window.__popup = window.open(${JSON.stringify(IDP('/authorize'))} + '?client_id=app&state=s1&redirect_origin=' + encodeURIComponent(location.origin), 'signin', 'popup,width=480,height=640')
  window.__opened = Boolean(window.__popup)
}
addEventListener('message', async (e) => {
  window.__messages.push({ origin: e.origin, data: e.data })
  if (e.origin !== ${JSON.stringify(IDP('').replace(/\/$/, ''))} || !e.data || e.data.state !== 's1') return
  const r = await fetch('/oauth-session?code=' + encodeURIComponent(e.data.code))
  document.title = await r.text()
})
</script>`)
  }
  if (host === '127.0.0.1' && p === '/oauth-session') {
    const ok = u.searchParams.get('code') === 'code-for-alice'
    res.writeHead(200, { 'content-type': 'text/plain', ...(ok ? { 'set-cookie': 'app_session=alice; Path=/; HttpOnly; SameSite=Lax' } : {}) })
    return res.end(ok ? 'Signed in as alice' : 'bad code')
  }
  if (host === 'localhost' && p === '/authorize' && req.method === 'GET') {
    return html(res, `<!doctype html><meta charset="utf-8"><title>Provider sign in</title>
<form method="POST" action="/authorize?${u.searchParams.toString()}"><input name="login" id="login"><input name="passwd" id="passwd" type="password"><button id="go">Continue</button></form>
<script>document.title = 'Provider sign in:' + (window.opener ? 'opener' : 'none')</script>`)
  }
  if (host === 'localhost' && p === '/authorize' && req.method === 'POST') {
    const form = await readBody(req)
    if (form.get('passwd') !== 'correct horse') return html(res, '<!doctype html><title>Wrong password</title>')
    res.writeHead(302, { location: `/done?${u.searchParams.toString()}`, 'set-cookie': `idp_session=${form.get('login')}; Path=/; HttpOnly; SameSite=Lax` })
    return res.end()
  }
  if (host === 'localhost' && p === '/done') {
    const user = cookies(req).idp_session
    const target = u.searchParams.get('redirect_origin') || ''
    return html(res, `<!doctype html><title>Done</title><script>
if (window.opener) window.opener.postMessage({ code: 'code-for-' + ${JSON.stringify(user || '')}, state: ${JSON.stringify(u.searchParams.get('state') || '')} }, ${JSON.stringify(target)})
setTimeout(() => window.close(), 50)
</script>`)
  }
  // --- the captive portal check page
  if (p === '/hotspot-detect.html') {
    if (portalMode === 'redirect') {
      res.writeHead(302, { location: A('/portal/login?from=probe') })
      return res.end()
    }
    return html(res, '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>')
  }
  if (p === '/portal/login') return html(res, '<!doctype html><title>Portal sign in</title>')
  // --- another site that frames the store's page
  if (p === '/frames-store') return html(res, `<!doctype html><title>Frames the store</title><iframe id="fr" src="https://chromewebstore.google.com/detail/${STORE_ID}" style="width:600px;height:300px;border:0"></iframe>`)
  html(res, `<!doctype html><title>${p}</title><h1>${p}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
fs.writeFileSync(path.join(work, 'vault.json'), JSON.stringify({ [A('').replace(/\/$/, '')]: [{ username: 'alice@example.test', password: 'correct horse' }] }))

process.env.SWYR_WARM_TABS ??= '2'
process.env.SWYR_CAPTIVE_PROBE_URL = A('/hotspot-detect.html')
// what the protocol handler below does not answer (the page's icon) goes to this machine, not to the live store
process.env.SWYR_TEST_HOST_RULES = 'MAP chromewebstore.google.com 127.0.0.1'
let t = await launch({ userData: path.join(work, 'profile'), log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
/**
 * The id of the one page of the profile in front at `address`: an origin (any page of exactly that origin) or a page's
 * address (its query and hash aside); null when none is open. Not by the start of the address: the lookalike store
 * host starts with the store's own origin, and which of the two getAllWebContents() lists first varies between runs.
 */
const pageAt = (address) =>
  ev(({ session, webContents }, a) => {
    const ses = session.fromPartition(globalThis.__swyr.activePartition())
    const ids = webContents.getAllWebContents().filter((w) => {
      if (w.isDestroyed() || w.session !== ses || !URL.canParse(w.getURL())) return false
      const u = new URL(w.getURL())
      return u.origin === a || u.origin + u.pathname === a
    }).map((w) => w.id)
    if (ids.length > 1) throw new Error(`${ids.length} pages are open at ${a}`)
    return ids[0] ?? null
  }, address)
/** run JavaScript in the page at an origin or address, see pageAt (main world, with a user gesture) */
const inPage = async (address, js) =>
  ev(({ webContents }, [id, c]) => {
    const wc = id === null ? null : webContents.fromId(id)
    return wc && !wc.isDestroyed() ? wc.executeJavaScript(c, true) : null
  }, [await pageAt(address), js])
/** a real click at a point of the page at an origin or address, through its DevTools input channel (the browser routes it into frames) */
const clickAt = async (address, x, y) =>
  ev(async ({ webContents }, [id, p, x, y]) => {
    const wc = id === null ? null : webContents.fromId(id)
    if (!wc || wc.isDestroyed()) throw new Error('no page to click at ' + p)
    const attached = wc.debugger.isAttached()
    if (!attached) wc.debugger.attach('1.3')
    try {
      // a click sent before the page has drawn anything can be lost: wait for its first paint
      const painted = () => wc.mainFrame.executeJavaScript(`performance.getEntriesByType('paint').length > 0`)
      for (const end = Date.now() + 10_000; !(await painted()); ) {
        if (Date.now() > end) throw new Error('the page at ' + p + ' did not draw within 10 s')
        await new Promise((r) => setTimeout(r, 20))
      }
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
      await new Promise((r) => setTimeout(r, 80))
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
    } finally {
      if (!attached) wc.debugger.detach()
    }
  }, [await pageAt(address), address, x, y])
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
async function open(url, title) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && (title ? it.title === title : it.url)
  }, 'loaded ' + url)
  await sleep(200)
  return itemId
}

/** the store's origin and its download address come from local stand-ins (test only: the real store is never reached) */
async function standInStore(partition) {
  await ev(async ({ session, net }, [part, base]) => {
    const ses = session.fromPartition(part)
    ses.protocol.handle('https', (req) => {
      const u = new URL(req.url)
      if (u.hostname === 'chromewebstore.google.com' || u.hostname.startsWith('chromewebstore.google.com.')) {
        return net.fetch(`${base}/store${u.pathname === '/icon.png' ? '/icon.png' : u.pathname}?host=${encodeURIComponent(u.hostname)}`)
      }
      return net.fetch(req, { bypassCustomProtocolHandlers: true })
    })
    // the store library downloads with the main process fetch (captured when it loads): its connections go through
    // the global dispatcher, which sends the store's download and icon addresses to the local stand-in instead
    const key = Symbol.for('undici.globalDispatcher.1')
    await (await globalThis.fetch(base + '/ping')).text() // the first fetch sets up the global dispatcher
    const inner = globalThis[key]
    if (!inner || typeof inner.dispatch !== 'function') throw new Error('no global fetch dispatcher')
    const local = new URL(base)
    const toLocal = (origin, p) => {
      const u = new URL(p, origin)
      if (u.hostname === 'clients2.google.com') return `/store/crx?${u.searchParams.toString()}`
      if (u.hostname === 'chromewebstore.google.com' || u.hostname.startsWith('chromewebstore.google.com.')) return `/store${u.pathname}`
      return null
    }
    globalThis.__storeDispatcher = { key, inner }
    globalThis[key] = new Proxy(inner, {
      get(target, prop) {
        if (prop === 'dispatch') {
          return (opts, handler) => {
            const mapped = toLocal(String(opts.origin), opts.path)
            if (mapped) {
              opts = { ...opts, origin: local.origin, path: mapped, headers: Array.isArray(opts.headers) ? opts.headers.map((h, i) => (i % 2 === 1 && String(opts.headers[i - 1]).toLowerCase() === 'host' ? local.host : h)) : opts.headers }
            }
            return target.dispatch(opts, handler)
          }
        }
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      }
    })
  }, [partition, A('').replace(/\/$/, '')])
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await t.waitIdle()
  // the profile's session is the one a web page tab uses
  await open(A('/start'), '/start')
  const partition = await ev(() => globalThis.__swyr.activePartition())
  assert.ok(await ev(({ session, webContents }, [part, url]) => webContents.getAllWebContents().some((w) => w.getURL() === url && w.session === session.fromPartition(part)), [partition, A('/start')]), 'the partition of the tabs: ' + partition)

  // ===================================================================== EXT-01
  await part('EXT-01 the store page Add button asks first, Cancel installs nothing, Add installs a store extension, a lookalike host is refused', async () => {
    // every store channel answers only the store's exact origin, and store installs are available
    const guard = await ev(() => globalThis.__swyr.storeGuard())
    assert.equal(guard.available, true, 'store installs available: ' + JSON.stringify(guard))
    assert.deepEqual(guard.wrapped, [...STORE_CHANNELS].sort(), 'each store channel is registered limited to the store origin')
    // the channels the library registers are exactly these (a new one would be outside the wrap: fail the run)
    const libSource = fs.readFileSync(path.join(repo, 'node_modules/electron-chrome-web-store/dist/cjs/browser/index.js'), 'utf8')
    const libChannels = [...new Set([...libSource.matchAll(/\bhandle\(\s*"((?:chromeWebstore|chrome)\.[\w.]+)"/g)].map((m) => m[1]))].sort()
    assert.deepEqual(libChannels, [...STORE_CHANNELS].sort(), 'the store library registers other channels than the guard knows')
    await standInStore(partition)
    const answers = (a) => ev((_e, a) => globalThis.__swyr.storeInstallAnswers?.(a), a)
    const askLog = () => ev(() => globalThis.__swyr.storeInstallLog?.() ?? [])
    const installed = () => ev(({ session }, [part, id]) => Boolean(session.fromPartition(part).extensions.getExtension(id)), [partition, STORE_ID])
    const press = async (origin) => {
      const before = await inPage(origin, 'window.__results.length')
      await clickAt(origin, 120, 110)
      return until(() => inPage(origin, 'window.__results'), (r) => Array.isArray(r) && r.length > before, 'the store answered', 20000).then((r) => r.at(-1))
    }
    const lookalike = 'https://chromewebstore.google.com.store-mirror.test'
    const store = 'https://chromewebstore.google.com'

    // a lookalike host gets the library's store API (it matches the address by prefix) but no channel answers it: the
    // call fails inside the library on the missing answer; no question, nothing installed
    await answers(['add'])
    await open(`${lookalike}/detail/${STORE_ID}`, `Store: ${STORE_NAME}`)
    await clickAt(lookalike, 120, 110)
    const fake = await until(() => inPage(lookalike, '({ results: window.__results, refused: window.__refused })'), (v) => v && v.results.length + v.refused.length > 0, 'the lookalike page pressed Add and heard back', 20000)
    assert.deepEqual(fake.results, [], 'a lookalike host got an answer from the store: ' + JSON.stringify(fake))
    assert.equal(fake.refused.length, 1, JSON.stringify(fake))
    assert.match(fake.refused[0], /Cannot destructure property 'result'/, 'the channel gave no answer')
    assert.equal(await installed(), false, 'nothing installed from a lookalike host')
    assert.equal((await askLog()).filter((q) => q.how === 'asked').length, 0, 'no question for a lookalike host')
    // and straight at the registered handler, with the lookalike page's main frame as the sender: it answers nothing,
    // whatever the library and the engine make of a missing answer
    const lookalikeAnswer = await ev(async ({ ipcMain, webContents }, [pageId, id]) => {
      const wc = webContents.fromId(pageId)
      // ipcMain._invokeHandlers is a private Electron field: if a new Electron drops or renames it, say so plainly
      const handlers = ipcMain._invokeHandlers
      if (!(handlers instanceof Map)) throw new Error(`ipcMain._invokeHandlers (private Electron field) is missing or not a Map (${Object.prototype.toString.call(handlers)}): this check reads registered handlers through it and needs updating for this Electron`)
      const fn = handlers.get('chromeWebstore.beginInstall')
      if (typeof fn !== 'function') throw new Error('ipcMain._invokeHandlers has no handler for chromeWebstore.beginInstall')
      const frame = wc.mainFrame
      const answer = await fn({ senderFrame: frame, sender: wc, frameId: frame.routingId, processId: frame.processId }, { id, manifest: '{}', iconUrl: frame.origin + '/icon.png', localizedName: 'x' })
      return { origin: frame.origin, answer: answer ?? null }
    }, [await pageAt(lookalike), STORE_ID])
    assert.deepEqual(lookalikeAnswer, { origin: lookalike, answer: null }, 'the begin-install channel answers nothing to a lookalike host')

    // the store: Cancel installs nothing
    await answers(['cancel'])
    await open(`${store}/detail/${STORE_ID}`, `Store: ${STORE_NAME}`)
    // the lookalike's tab is still open: the store's address finds the store's own page whichever is listed first
    for (const first of [lookalike, store]) {
      await ev(({ webContents }, origin) => {
        const all = webContents.getAllWebContents
        globalThis.__allWebContents = all
        webContents.getAllWebContents = () => all.call(webContents).sort((a, b) => Number(b.getURL().startsWith(origin + '/')) - Number(a.getURL().startsWith(origin + '/')))
      }, first)
      try {
        assert.equal(await inPage(store, 'location.origin'), store, `the store's own page is found with ${first} listed first`)
      } finally {
        await ev(({ webContents }) => void (webContents.getAllWebContents = globalThis.__allWebContents))
      }
    }
    assert.equal(await inPage(store, 'typeof chrome.webstorePrivate.beginInstallWithManifest3'), 'function', 'the store page has the store API')
    assert.equal(await press(store), 'user_cancelled')
    assert.equal(await installed(), false, 'Cancel installed nothing')
    let log = await askLog()
    assert.equal(log.at(-1).how, 'asked')
    assert.equal(log.at(-1).added, false)
    assert.equal(log.at(-1).name, STORE_NAME, 'the question names the extension')
    assert.deepEqual(log.at(-1).sites, ['https://*.example.com/*'], 'the question names the sites it can read')

    // Add given only after the tab left the store page: the install does not go on (the asker is checked again)
    await answers(['add-held'])
    await clickAt(store, 120, 110)
    await until(() => ev(() => globalThis.__swyr.storeInstallHeld?.() ?? -1), (n) => n === 1, 'the question is open', 15000)
    await t.dispatch('tab.navigate', { url: A('/start') })
    await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.getURL() === u), A('/start')), (v) => v === true, 'the tab left the store')
    assert.equal(await ev(() => globalThis.__swyr.storeInstallRelease()), 1)
    log = await until(askLog, (l) => l.length > 0 && l.at(-1).why !== undefined, 'the late Add recorded')
    assert.equal(log.at(-1).added, false, 'a late Add from a page that left the store installs nothing')
    assert.match(log.at(-1).why, /store page changed/)
    await sleep(1000)
    assert.equal(await installed(), false, 'nothing installed after the page left the store')
    await open(`${store}/detail/${STORE_ID}`, `Store: ${STORE_NAME}`)

    // Add installs it from the store's download address and lists it as a store extension
    await answers(['add'])
    assert.equal(await press(store), 'success')
    log = await askLog()
    assert.equal(log.at(-1).how, 'asked')
    assert.equal(log.at(-1).added, true)
    assert.ok(crxRequests.some((x) => x.includes(`id=${STORE_ID}`)), 'the CRX came from the download address: ' + JSON.stringify(crxRequests))
    const s = await t.waitFor((s) => (s.extensions || []).some((e) => e.id === STORE_ID && e.enabled), 'the store extension in the extensions list')
    const ext = s.extensions.find((e) => e.id === STORE_ID)
    assert.equal(ext.name, STORE_NAME)
    assert.equal(ext.version, '1.2.3')
    assert.equal(ext.source, 'store')
    await until(() => inPage(store, 'window.__installed'), (v) => Array.isArray(v) && v.includes(STORE_ID), 'the store page heard it was installed')
    // a second press says it is already there; no second question
    const asked = (await askLog()).length
    assert.notEqual(await press(store), 'success')
    assert.equal((await askLog()).length, asked, 'no question for an extension already installed')
    // a frame at the store's origin inside another site's page gets no answer to list, remove or install
    await open(A('/frames-store'), 'Frames the store')
    const frameInfo = () =>
      ev(({ webContents }, url) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
        const f = wc?.mainFrame.frames.find((x) => x.origin === 'https://chromewebstore.google.com')
        return f ? f.executeJavaScript('document.readyState === "complete" && typeof window.__results') : null
      }, A('/frames-store'))
    await until(frameInfo, (v) => v === 'object', 'the store page loaded in the frame')
    // through the page (the store script runs in the frame only if the library's preload reaches sub-frames)
    const inFrame = (js) =>
      ev(({ webContents }, [url, code]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
        return wc.mainFrame.frames.find((x) => x.origin === 'https://chromewebstore.google.com').executeJavaScript(code, true)
      }, [A('/frames-store'), js])
    const quiet = (call) => `Promise.race([new Promise((r) => { if (!window.electronManagement) return r('no api'); ${call} }), new Promise((r) => setTimeout(() => r('no answer'), 3000))])`
    for (const call of [`window.electronManagement.getAll((l) => r({ list: l ?? null }))`, `window.electronManagement.uninstall(${JSON.stringify(STORE_ID)}, {}, () => r('removed'))`, `window.electronWebstore.beginInstallWithManifest3({ id: ${JSON.stringify(STORE_ID)}, manifest: '{}', iconUrl: location.origin + '/icon.png', localizedName: 'x' }, (x) => r(x))`]) {
      const v = await inFrame(quiet(call))
      assert.ok(v === 'no answer' || v === 'no api', 'the framed store page got an answer: ' + JSON.stringify(v))
    }
    // and straight at the registered handlers, with the frame as the sender (as if the library's script ran there)
    const direct = await ev(async ({ ipcMain, webContents }, [url, id]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
      const sub = wc.mainFrame.frames.find((x) => x.origin === 'https://chromewebstore.google.com')
      const top = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('https://chromewebstore.google.com/'))
      // ipcMain._invokeHandlers is a private Electron field: if a new Electron drops or renames it, say so plainly
      const handlers = ipcMain._invokeHandlers
      if (!(handlers instanceof Map)) throw new Error(`ipcMain._invokeHandlers (private Electron field) is missing or not a Map (${Object.prototype.toString.call(handlers)}): this check reads registered handlers through it and needs updating for this Electron`)
      const call = (channel, frame, sender, ...args) => {
        const fn = handlers.get(channel)
        if (typeof fn !== 'function') throw new Error(`ipcMain._invokeHandlers has no handler for ${channel}`)
        return fn({ senderFrame: frame, sender, frameId: frame.routingId, processId: frame.processId }, ...args)
      }
      return {
        subList: (await call('chrome.management.getAll', sub, wc)) ?? null,
        subRemove: (await call('chrome.management.uninstall', sub, wc, id, {})) ?? null,
        subInstall: (await call('chromeWebstore.beginInstall', sub, wc, { id, manifest: '{}', iconUrl: 'https://chromewebstore.google.com/icon.png', localizedName: 'x' })) ?? null,
        topList: Array.isArray(await call('chrome.management.getAll', top.mainFrame, top))
      }
    }, [A('/frames-store'), STORE_ID])
    assert.deepEqual(direct, { subList: null, subRemove: null, subInstall: null, topList: true }, 'the store channels answer only the store page in a tab')
    assert.equal(await installed(), true, 'the framed store page removed the extension')
    // the lookalike host can neither list the installed extensions nor remove one
    await open(`${lookalike}/other`, `Store: ${STORE_NAME}`)
    const fromLookalike = await inPage(
      `${lookalike}/other`,
      `new Promise((resolve) => { const m = window.electronManagement; const out = {}; m.getAll((list) => { out.list = list ?? null; m.uninstall(${JSON.stringify(STORE_ID)}, {}, () => resolve(out)) }) })`
    )
    assert.equal(fromLookalike.list, null, 'the lookalike host read the extension list: ' + JSON.stringify(fromLookalike))
    await sleep(500)
    assert.equal(await installed(), true, 'the lookalike host removed the extension')
  })
  await ev(({ session }, part) => {
    session.fromPartition(part).protocol.unhandle('https')
    if (globalThis.__storeDispatcher) globalThis[globalThis.__storeDispatcher.key] = globalThis.__storeDispatcher.inner
  }, partition).catch(() => undefined)

  // ===================================================================== EXT-06
  await part('EXT-06 a stopped MV3 service worker wakes for a message, a tab update, a navigation and an alarm', async () => {
    await t.dispatch('extensions.loadUnpacked', { path: wakeDir })
    const s = await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr wake test' && e.enabled), 'wake test extension loaded')
    const id = s.extensions.find((e) => e.name === 'swyr wake test').id
    const running = () =>
      ev(({ session }, [part, id]) => Object.values(session.fromPartition(part).serviceWorkers.getAllRunning()).some((w) => String(w.scope).startsWith(`chrome-extension://${id}/`)), [partition, id])
    // stop every service worker of the profile, as Chrome does to an idle one (DevTools ServiceWorker.stopAllWorkers)
    const stop = async () => {
      await ev(async ({ webContents }, prefix) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(prefix))
        wc.debugger.attach('1.3')
        try {
          await wc.debugger.sendCommand('ServiceWorker.enable')
          await wc.debugger.sendCommand('ServiceWorker.stopAllWorkers')
        } finally {
          wc.debugger.detach()
        }
      }, A('/wake-page'))
      await until(running, (v) => v === false, 'the service worker stopped')
    }
    let n = 0
    const send = async (msg) => {
      const key = 'r' + ++n
      await inPage(A('/wake-page'), `document.dispatchEvent(new CustomEvent('swyr-wake', { detail: ${JSON.stringify(JSON.stringify({ key, msg }))} })); 1`)
      return until(() => inPage(A('/wake-page'), `document.documentElement.dataset.${key} ?? null`), (v) => v !== null, 'the worker answered ' + msg.type, 15000).then((v) => JSON.parse(v))
    }
    await open(A('/wake-page'), '/wake-page')
    await until(() => inPage(A('/wake-page'), 'document.documentElement.dataset.wakeReady ?? null'), (v) => v === '1', 'the content script ran')
    const first = await send({ type: 'setup', base: A('').replace(/\/$/, '') })
    assert.ok(first.boot, JSON.stringify(first))
    const boots = new Set([first.boot])
    const fresh = (h) => h && !boots.has(h.boot)
    // 1. a content script message
    await stop()
    const pinged = await send({ type: 'ping' })
    assert.ok(!boots.has(pinged.boot), 'the message started the worker again')
    boots.add(pinged.boot)
    assert.ok(hits.some((h) => h.ev === 'message' && h.boot === pinged.boot))
    // 2. a tab update (tabs.onUpdated)
    await stop()
    let h = await (async () => {
      await open(A('/wake-target'), '/wake-target')
      return until(() => hits.find((x) => x.ev === 'tabs.onUpdated'), Boolean, 'tabs.onUpdated woke the worker', 15000)
    })()
    assert.ok(fresh(h), 'tabs.onUpdated ran in a restarted worker: ' + JSON.stringify(h))
    boots.add(h.boot)
    // 3. a finished navigation (webNavigation.onCompleted)
    await stop()
    await open(A('/wake-nav'), '/wake-nav')
    h = await until(() => hits.find((x) => x.ev === 'webNavigation'), Boolean, 'webNavigation.onCompleted woke the worker', 15000)
    assert.ok(fresh(h), 'webNavigation ran in a restarted worker: ' + JSON.stringify(h))
    boots.add(h.boot)
    // 4. an alarm that fires while the worker is stopped
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === A('/wake-page')).id })
    const set = await send({ type: 'alarm', ms: 2500 })
    boots.add(set.boot)
    await stop()
    h = await until(() => hits.find((x) => x.ev === 'alarm'), Boolean, 'the alarm woke the worker', 20000)
    assert.equal(h.name, 'wake')
    assert.ok(fresh(h), 'the alarm ran in a restarted worker: ' + JSON.stringify(h))
  })

  // ===================================================================== SIGN-10
  await part('SIGN-10 a password manager extension reaches its desktop app and one click in its menu fills the login', async () => {
    await t.dispatch('extensions.loadUnpacked', { path: vaultDir })
    const s = await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr vault test' && e.enabled), 'vault extension loaded')
    assert.equal(s.extensions.find((e) => e.name === 'swyr vault test').id, VAULT_ID)
    await open(A('/login'), 'Log in')
    // the inline menu, a frame from the extension inside the site, lists the login the desktop app has for this site
    const menuTitle = () =>
      ev(({ webContents }, [id, url]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
        const f = wc?.mainFrame.frames.find((x) => x.url.startsWith(`chrome-extension://${id}/menu.html`))
        return f ? f.executeJavaScript('document.title') : null
      }, [VAULT_ID, A('/login')])
    await until(menuTitle, (v) => v === 'logins 1', 'the menu lists one login from the desktop app', 15000)
    assert.match(fs.readFileSync(hostLog, 'utf8'), new RegExp(`start chrome-extension://${VAULT_ID}/`), 'Chrome calls the host with the extension origin')
    // one real click on the login in the menu
    await clickAt(A('/login'), 100, 230)
    const filled = await until(menuTitle, (v) => v === null || /^filled/.test(v), 'filled')
    await until(() => inPage(A('/login'), `[document.getElementById('u').value, document.getElementById('p').value]`), (v) => v?.[0] === 'alice@example.test' && v?.[1] === 'correct horse', 'the form is filled: ' + filled)
    assert.deepEqual(await inPage(A('/login'), 'window.__inputs'), ['u', 'p'], 'the site saw input events')
    await inPage(A('/login'), `document.getElementById('f').requestSubmit(); 1`)
    await t.waitFor((s) => s.items.some((i) => i.title === 'Welcome alice@example.test'), 'the site accepted the login')
    assert.deepEqual(logins.at(-1), { username: 'alice@example.test', ok: true })
  })

  // ===================================================================== SIGN-05
  await part('SIGN-05 a "Sign in with" pop-up opens as a tab, posts back to its opener across sites and closes itself', async () => {
    const appId = await open(A('/oauth-app'), 'App')
    const windowsBefore = await ev(({ BaseWindow }) => BaseWindow.getAllWindows().length)
    await clickAt(A('/oauth-app'), 140, 50)
    let s = await t.waitFor((s) => s.items.some((i) => (i.url || '').startsWith(IDP('/authorize'))), 'the provider pop-up', 10000)
    const popup = s.items.find((i) => (i.url || '').startsWith(IDP('/authorize')))
    assert.equal(popup.kind, 'tab', 'the pop-up is an ordinary tab')
    assert.equal(await ev(({ BaseWindow }) => BaseWindow.getAllWindows().length), windowsBefore, 'no small pop-up window')
    s = await t.waitFor((s) => s.items.find((i) => i.id === popup.id)?.title === 'Provider sign in:opener', 'the pop-up has window.opener')
    assert.equal(win(s).activeItemId, popup.id, 'the pop-up tab is in front')
    await t.waitIdle()
    await tabEval(`document.getElementById('login').value = 'alice'; document.getElementById('passwd').value = 'correct horse'; document.getElementById('go').click(); 1`)
    await t.waitFor((s) => !s.items.some((i) => i.id === popup.id), 'the pop-up closed itself', 15000)
    s = await t.waitFor((s) => s.items.find((i) => i.id === appId)?.title === 'Signed in as alice', 'the opener got the code and signed in', 10000)
    assert.equal(win(s).activeItemId, appId, 'back on the site that asked')
    const msgs = await inPage(A('/oauth-app'), 'window.__messages')
    assert.deepEqual(msgs, [{ origin: IDP('').replace(/\/$/, ''), data: { code: 'code-for-alice', state: 's1' } }])
  })

  // ===================================================================== NET-04
  await part('NET-04 waking from sleep probes for a captive portal and offers Sign in to network', async () => {
    portalMode = 'open'
    assert.equal(await t.dispatch('network.captiveCheck'), 'open')
    portalMode = 'redirect'
    await ev(({ powerMonitor }) => powerMonitor.emit('resume'))
    const p = await until(() => t.dispatch('platform.state'), (v) => v?.captivePortal, 'the portal found after wake')
    assert.equal(p.captivePortal.url, A('/portal/login?from=probe'))
    const W = (await t.state()).windows[0].id
    const row = await until(() => ev((_e, id) => globalThis.__swyr.shellEvalIn(id, `document.querySelector('[data-captive-portal]')?.innerText ?? null`), W), (v) => /Sign in to network/.test(v || ''), 'the sidebar row')
    assert.match(row, /Sign in to network/)
    portalMode = 'open'
    assert.equal(await t.dispatch('network.captiveCheck', { networkChanged: true }), 'open')
    assert.equal((await t.dispatch('platform.state')).captivePortal, null)
  })
} finally {
  await t.close()
}

// ===================================================================== EXT-01, fail closed
// a launch in which the store channels cannot be wrapped (test-only switch, on the profile that already holds the
// store extension): the store library is never set up, so no store channel is registered at any moment (watched from
// launch on, through a second profile's setup), no page, the store's own or a lookalike, gets an answer to list,
// remove or install, the installed store extension still loads, and the store is reported unavailable
if (!only.length || only.includes('EXT-01')) {
  process.env.SWYR_TEST_STORE_GUARD_FAIL = '1'
  t = await launch({ userData: path.join(work, 'profile'), log: process.env.SWYR_TEST_LOG === '1' })
  delete process.env.SWYR_TEST_STORE_GUARD_FAIL
  try {
    await part('EXT-01 fail closed: when the store channels cannot be limited to the store, the store is never set up and no page gets an answer', async () => {
      // from the earliest moment a test can look: record any store channel that has a handler (test only: Electron's
      // handler table is read to see registrations)
      await ev(({ ipcMain }, names) => {
        const seen = (globalThis.__storeChannelsSeen = new Set())
        const look = () => {
          const map = ipcMain._invokeHandlers
          if (!(map instanceof Map)) return void (globalThis.__storeChannelTableMissing = Object.prototype.toString.call(map))
          for (const n of names) if (map.has(n)) seen.add(n)
        }
        look()
        globalThis.__storeChannelWatch = setInterval(look, 10)
      }, STORE_CHANNELS)
      const seenChannels = async () => {
        const missing = await ev(() => globalThis.__storeChannelTableMissing ?? null)
        if (missing) throw new Error(`ipcMain._invokeHandlers (private Electron field) is missing or not a Map (${missing}): this check watches store channel registrations through it and needs updating for this Electron`)
        return ev(() => [...globalThis.__storeChannelsSeen])
      }
      await t.waitFor((s) => s.windows?.length === 1, 'started')
      await t.waitIdle()
      await open(A('/start'), '/start')
      const partition = await ev(() => globalThis.__swyr.activePartition())
      await standInStore(partition)
      assert.deepEqual(await ev(() => globalThis.__swyr.storeGuard()), { wrapped: [], expected: STORE_CHANNELS.length, available: false })
      const loaded = (part, id) => ev(({ session }, [p, id]) => Boolean(session.fromPartition(p).extensions.getExtension(id)), [part, id])
      await until(() => loaded(partition, STORE_ID), (v) => v === true, 'the installed store extension still loads')
      await t.dispatch('extensions.loadUnpacked', { path: wakeDir })
      const s = await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr wake test' && e.enabled), 'an extension to protect')
      const victim = s.extensions.find((e) => e.name === 'swyr wake test').id
      const noAnswer = (call) => `Promise.race([new Promise((r) => { if (!window.electronManagement) return r('no api'); ${call} }), new Promise((r) => setTimeout(() => r('no answer'), 3000))])`
      const silent = (v) => v === 'no answer' || v === 'no api'
      const tryOrigins = async (part) => {
        for (const origin of ['https://chromewebstore.google.com.store-mirror.test', 'https://chromewebstore.google.com']) {
          await open(`${origin}/detail/${STORE_ID}`, `Store: ${STORE_NAME}`)
          let v = await inPage(origin, noAnswer(`window.electronManagement.getAll((list) => r({ list: list ?? null }))`))
          assert.ok(silent(v), origin + ' got the extension list: ' + JSON.stringify(v))
          v = await inPage(origin, noAnswer(`window.electronManagement.uninstall(${JSON.stringify(victim)}, {}, () => r('removed'))`))
          assert.ok(silent(v), origin + ' got an answer to remove: ' + JSON.stringify(v))
          await clickAt(origin, 120, 110)
          await sleep(1500)
          assert.deepEqual(await inPage(origin, 'window.__results'), ['no store api'], origin + ' got an install API')
          if (part === partition) assert.equal(await loaded(partition, victim), true, origin + ' removed an extension')
        }
      }
      await tryOrigins(partition)
      // a second profile set up after the failed wrap: still no store channel, still unavailable
      const second = await t.dispatch('profile.new', { name: 'Second' })
      await t.dispatch('profile.switch', { id: second })
      await open(A('/second'), '/second')
      const partition2 = await ev(() => globalThis.__swyr.activePartition())
      assert.notEqual(partition2, partition, 'the second profile has its own session')
      await standInStore(partition2)
      await tryOrigins(partition2)
      assert.equal((await ev(() => globalThis.__swyr.storeGuard())).available, false)
      assert.equal((await ev(() => globalThis.__swyr.storeInstallLog())).length, 0, 'no question was asked')
      assert.deepEqual(await seenChannels(), [], 'a store channel had a handler at some point')
      await ev(() => clearInterval(globalThis.__storeChannelWatch))
    })
  } finally {
    await t.close()
  }
}
// ===================================================================== EXT-01, availability per setup
// the first profile's store setup throws before the store library registers anything (test-only switch): store
// installs are unavailable then, and a second profile whose setup succeeds with every store channel limited makes
// them available again; no channel answered unguarded at any moment
if (!only.length || only.includes('EXT-01')) {
  process.env.SWYR_TEST_STORE_SETUP_FAIL = 'once'
  t = await launch({ userData: path.join(work, 'profile-setup-fail'), log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  delete process.env.SWYR_TEST_STORE_SETUP_FAIL
  try {
    await part('EXT-01 a store setup that failed once does not keep store installs unavailable after a later profile sets up with every channel limited', async () => {
      await t.waitFor((s) => s.windows?.length === 1, 'started')
      await t.waitIdle()
      await open(A('/start'), '/start')
      const first = await until(() => ev(() => globalThis.__swyr.storeGuard()), (g) => g && g.available === false, 'the first setup failed')
      assert.deepEqual(first.wrapped, [], 'nothing registered by the failed setup')
      const second = await t.dispatch('profile.new', { name: 'Second' })
      await t.dispatch('profile.switch', { id: second })
      await open(A('/second'), '/second')
      const g = await until(() => ev(() => globalThis.__swyr.storeGuard()), (g) => g && g.available === true, 'store installs available after the second profile set up', 20000)
      assert.deepEqual(g.wrapped, [...STORE_CHANNELS].sort(), 'every store channel limited to the store page')
    })
  } finally {
    await t.close()
  }
}
server.close()
if (failures.length) {
  console.log('p0-standins: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('p0-standins: all passed')
