// The https site's own question for a user name and password counts as an answer to HTTPS-first, also when an extension is
// asked about it before the person. Hidden, against local servers only, set up as in https183-e2e.mjs: *.example.com
// points at 127.0.0.1 inside the test app, a local http and https server stand in for ports 80 and 443, and the https
// server's certificate is trusted by its fingerprint in the test app alone.
//   N1  with an extension that listens for such questions, the connection breaks after the sign-in: the ordinary error page
//       for the https address, as without the extension, when the person answers (a) and when the extension does (b)
//   N2  the same without the extension
//   N3  the extension is still asked: main_frame for the page, sub_frame for a frame in it, and the question it leaves
//       alone still comes to the person, but not the frame's
//   N4  a proxy asks: its question stays past the 3 s, without (a) and with (b) the extension
//   N5  the request blocker failed to start: the site's question stays past the 3 s, without (a) and with (b) the extension
// AUTHNOTE_ONLY=N1a,N3 runs those steps alone.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('authnote205', 6)
/** longer than HTTPS-first waits for an answer (3 s) */
const PAST_LIMIT_MS = 4500
const only = (process.env.AUTHNOTE_ONLY || '').split(',').filter(Boolean)
const wanted = (name) => !only.length || only.includes(name)

const dir = tmpDir('swyr-authnote205-')
const keyFile = path.join(dir, 'site.key')
const crtFile = path.join(dir, 'site.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '2', '-subj', '/CN=example.com', '-addext', 'subjectAltName=DNS:*.example.com'], { stdio: 'ignore' })
const cert = fs.readFileSync(crtFile, 'utf8')

/** the hosts asked for over http, and what the extension was told of each question */
const overHttp = []
const asked = []
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
const html = (res, status, title, body = '', headers = {}) => res.writeHead(status, { 'content-type': 'text/html', 'cache-control': 'no-store', ...headers }).end(`<!doctype html><title>${title}</title>${body}`)
const plain = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/asked') {
    asked.push(JSON.parse(u.searchParams.get('d')))
    return res.writeHead(200).end()
  }
  overHttp.push(hostOnly(req.headers.host))
  html(res, 200, 'plain')
})
const secure = https.createServer({ key: fs.readFileSync(keyFile), cert }, (req, res) => {
  const host = hostOnly(req.headers.host)
  if (host.startsWith('proxied')) return html(res, 200, `secure ${host}`)
  if (!req.headers.authorization) return html(res, 401, 'refused', '', { 'www-authenticate': `Basic realm="${host}"` })
  if (host.startsWith('break')) return req.socket.destroy()
  html(res, 200, `secure ${host}`, host.startsWith('outer') ? `<iframe src="https://inner.example.com:${SP}/"></iframe>` : '')
})
secure.on('tlsClientError', () => undefined)
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)))
const HP = await listen(plain)
const SP = await listen(secure)
const proxies = []
/** a proxy that asks for a user name and password, then passes everything on to the https server */
async function proxy() {
  const s = http.createServer()
  s.on('connect', (req, socket) => {
    socket.on('error', () => undefined)
    if (!req.headers['proxy-authorization']) {
      return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    }
    const to = net.connect(SP, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n')
      to.pipe(socket).pipe(to)
    })
    to.on('error', () => socket.destroy())
  })
  proxies.push(s)
  return listen(s)
}
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')

// signs in the hosts with "given" in their name, and leaves every other question alone
const provider = path.join(dir, 'provider')
fs.mkdirSync(provider)
fs.writeFileSync(path.join(provider, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'authnote205', version: '1.0', background: { service_worker: 'sw.js' }, permissions: ['webRequest', 'webRequestAuthProvider'], host_permissions: ['<all_urls>'] }))
fs.writeFileSync(path.join(provider, 'sw.js'), `chrome.webRequest.onAuthRequired.addListener((d, answer) => {
  const host = new URL(d.url).hostname
  const told = { host, type: d.type, frameId: d.frameId, parentFrameId: d.parentFrameId, isProxy: d.isProxy }
  fetch('http://127.0.0.1:${HP}/asked?d=' + encodeURIComponent(JSON.stringify(told))).catch(() => undefined)
  answer(host.includes('given') ? { authCredentials: { username: 'u', password: 'p' } } : {})
}, { urls: ['<all_urls>'] }, ['asyncBlocking'])`)

let t
const ev = (fn, arg) => t.app.evaluate(fn, arg)
async function until(get, ok, label, ms = 15000) {
  let v
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    v = await get()
    if (ok(v)) return v
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
const pages = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ url: w.getURL(), title: w.getTitle() })))
/** the error page about an address of this host: 'notice' (no secure connection), 'error' (the ordinary one) or none */
async function errorAbout(host) {
  for (const { url } of await pages()) {
    const u = URL.canParse(url) ? new URL(url) : null
    if (u?.protocol !== 'swyr:' || u.host !== 'error' || !u.searchParams.get('url')?.includes(`//${host}:`)) continue
    return { kind: u.searchParams.get('https') === '1' ? 'notice' : 'error', about: u.searchParams.get('url') }
  }
  return null
}
const sheet = async () => {
  const o = (await t.state()).windows[0].overlay
  return o?.dialog === 'httpAuth' ? o : null
}
const open = (host) => t.dispatch('tab.new', { url: `http://${host}:${HP}/` })
const answer = async (promptId) => assert.equal(await t.dispatch('auth.respond', { promptId, username: 'ann', password: 'secret' }), true)
const question = () => until(sheet, Boolean, 'the question')
async function opened(host) {
  await until(pages, (v) => v.some((p) => p.url === `https://${host}:${SP}/` && p.title === `secure ${host}`), `${host} over https`)
  assert.ok(!overHttp.includes(host), `${host}: nothing went out over http`)
}
/** the question is still there past the limit, and its answer opens the page over https */
async function staysAndOpens(host) {
  await open(host)
  const { promptId } = await question()
  await sleep(PAST_LIMIT_MS)
  assert.equal(await errorAbout(host), null, `${host}: another page came while the question was up`)
  assert.equal((await sheet())?.promptId, promptId, `${host}: the question is gone`)
  await answer(promptId)
  await opened(host)
}
async function ordinaryError(host) {
  const e = await until(() => errorAbout(host), Boolean, `the error page for ${host}`)
  assert.deepEqual(e, { kind: 'error', about: `https://${host}:${SP}/` }, host)
  assert.ok(!overHttp.includes(host), `${host}: nothing went out over http`)
}
/** the person answers the site's question, and the connection breaks */
async function breaks(host) {
  await open(host)
  await answer((await question()).promptId)
  await ordinaryError(host)
}
const told = (host) => until(() => asked.filter((a) => a.host === host).map(({ host: _, ...a }) => a), (v) => v.length > 0, `the extension is asked for ${host}`)
const PAGE = { type: 'main_frame', frameId: 0, parentFrameId: -1, isProxy: false }
async function start() {
  t = await launch()
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // a first tab makes the profile session the extension loads into
  await t.dispatch('tab.new', { url: 'about:blank' })
}
async function loadProvider() {
  const ext = await t.dispatch('extensions.loadUnpacked', { path: provider })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/)
  await sleep(1000)
}
const partition = async () => {
  const p = (await t.state()).profiles.find((x) => !x.incognito)
  return p.partition || `persist:profile-${p.id}`
}
/** https goes through a proxy of its own, which has not been signed in to */
async function throughProxy(host) {
  const p = await partition()
  const use = (rules) => ev(({ session }, a) => session.fromPartition(a.p).setProxy(a.rules), { p, rules })
  await use({ proxyRules: `https=127.0.0.1:${await proxy()}` })
  try {
    await staysAndOpens(host)
  } finally {
    await use({ mode: 'direct' })
  }
}

const failed = []
let ran = 0
async function part(name, fn) {
  if (!wanted(name.split(' ')[0])) return
  ran++
  try {
    await fn()
    console.log('authnote205: PASS', name)
  } catch (err) {
    console.log('authnote205: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failed.push(name)
    // (a question left behind would be taken for the next step's)
    const left = await sheet()
    if (left) await t.dispatch('auth.respond', { promptId: left.promptId, cancel: true })
  }
}

try {
  await start()
  await part('N2 without the extension, a connection that breaks after the sign-in shows the ordinary error page', () => breaks('break-none.example.com'))
  await part('N4a without the extension, the question of a proxy stays', () => throughProxy('proxied-none.example.com'))
  await loadProvider()
  await part('N1a with the extension, the person answers and the connection breaks: the ordinary error page', async () => {
    const host = 'break-left.example.com'
    await breaks(host)
    assert.deepEqual(await told(host), [PAGE])
  })
  await part('N1b the extension answers and the connection breaks: the ordinary error page', async () => {
    const host = 'break-given.example.com'
    await open(host)
    await ordinaryError(host)
    assert.deepEqual(await told(host), [PAGE])
  })
  await part('N3 the extension is told of the page and of a frame in it, and the person is asked for the page alone', async () => {
    const host = 'outer.example.com'
    await open(host)
    await answer((await question()).promptId)
    await opened(host)
    assert.deepEqual(await told(host), [PAGE])
    const [frame] = await told('inner.example.com')
    assert.deepEqual([frame.type, frame.parentFrameId, frame.frameId > 0], ['sub_frame', 0, true])
    await sleep(500)
    assert.equal(await sheet(), null, 'no question for the frame')
  })
  await part('N4b with the extension, the question of a proxy stays', async () => {
    const host = 'proxied-left.example.com'
    await throughProxy(host)
    assert.deepEqual((await told(host)).map((a) => a.isProxy), [true])
  })
  if (wanted('N5a') || wanted('N5b')) {
    await t.close()
    process.env.SWYR_TEST_REQUESTS_FAIL = '1'
    try {
      await start()
    } finally {
      delete process.env.SWYR_TEST_REQUESTS_FAIL
    }
    const p = await partition()
    await until(() => ev(({ session }, x) => globalThis.__swyrRequestState?.(session.fromPartition(x)), p), (v) => v === 'failed', 'the blocker failed to start', 20000)
    await part('N5a with the request blocker failed to start and no extension, the question stays', () => staysAndOpens('bare-none.example.com'))
    await loadProvider()
    await part('N5b the same with the extension', async () => {
      await staysAndOpens('bare-left.example.com')
      assert.deepEqual(await told('bare-left.example.com'), [PAGE])
    })
  }
} finally {
  await t?.close()
  for (const s of [plain, secure, ...proxies]) {
    s.close()
    s.closeAllConnections?.()
  }
}
if (!ran) throw new Error('no step is named so: ' + only.join(','))
if (failed.length) {
  console.log(`authnote205: FAILED ${failed.length}:\n  ${failed.join('\n  ')}`)
  process.exit(1)
}
console.log('authnote205: passed')
