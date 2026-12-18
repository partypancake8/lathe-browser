// Session-only cookies come back after a quit and relaunch, as the tabs do (single sign-on providers often keep a
// sign-in in cookies without an expiry), headless, against local sites (*.localhost and 127.0.0.1 are different sites):
//   1. a plain one, a Secure HttpOnly host-only one, a domain one and a SameSite=None one set in a cross-site frame
//      are sent again after the relaunch, with their attributes (host-only or domain, Secure, HttpOnly, SameSite)
//   2. a cookie the site removed right before the quit stays removed
//   3. a private window's cookies never reach the saved copy; the copy is encrypted and only readable by its owner
//   4. clearing the site's data empties the copy
//   5. with HTTPS-first, a restored tab's http:// address opens over https and its Secure session cookie is sent
//      (a public-looking name points at 127.0.0.1 inside the test app only, local servers stand in for 80 and 443)
// Test runs encrypt the copy with SWYR_TEST_COOKIE_KEY instead of the Keychain, so the test can read it.
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import https from 'node:https'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('session-cookies-e2e', 4)

const failures = []
const check = (label, fn) => {
  try {
    fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

const key = crypto.randomBytes(32)
process.env.SWYR_TEST_COOKIE_KEY = key.toString('hex')

/** the Cookie header each path got last */
const got = new Map()
let A
let B
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const host = (req.headers.host ?? '').split(':')[0]
  got.set(`${host}${u.pathname}`, req.headers.cookie ?? '')
  const html = (body, cookies = []) => {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': cookies })
    res.end(`<!doctype html><title>${u.pathname}</title>${body}`)
  }
  if (u.pathname === '/set')
    return html(`<iframe src="${B}/frame-set"></iframe>`, [
      's_plain=1; Path=/',
      's_host=1; Path=/; Secure; HttpOnly; SameSite=Lax',
      's_dom=1; Path=/; Domain=app.localhost',
      's_gone=1; Path=/',
      'p_keep=1; Path=/; Max-Age=3600'
    ])
  if (u.pathname === '/frame-set') return html('frame', ['s_third=1; Path=/; Secure; HttpOnly; SameSite=None', 's_part=1; Path=/; Secure; SameSite=None; Partitioned'])
  if (u.pathname === '/remove') return html('removed', ['s_gone=; Path=/; Max-Age=0'])
  if (u.pathname === '/private-set') return html('private', ['s_private=1; Path=/'])
  if (u.pathname === '/check') return html(`<iframe src="${B}/frame-check"></iframe>`)
  html('ok')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

// ----- HTTPS-first: a public-looking site over a trusted test certificate
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-session-cookies-cert-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem'), '-days', '2', '-subj', '/CN=sso.example.com', '-addext', 'subjectAltName=DNS:sso.example.com'], { stdio: 'ignore' })
const pem = fs.readFileSync(path.join(certDir, 'c.pem'), 'utf8')
const secureGot = []
const secure = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: pem }, (req, res) => {
  secureGot.push({ path: req.url.split('?')[0], cookie: req.headers.cookie ?? '' })
  const set = req.url.startsWith('/sso-set') ? { 'set-cookie': ['s_sso=1; Path=/; Secure; HttpOnly; SameSite=Lax'] } : {}
  res.writeHead(200, { 'content-type': 'text/html', ...set })
  res.end('<!doctype html><title>sso</title>')
})
const plainGot = []
const plain = http.createServer((req, res) => {
  plainGot.push(req.url)
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>plain</title>')
})
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
const SP = secure.address().port
const HP = plain.address().port
process.env.SWYR_TEST_HOST_RULES = 'MAP sso.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64')
A = `http://app.localhost:${port}`
B = `http://127.0.0.1:${port}`

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-session-cookies-'))
const names = (header) => (header ?? '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')[0]).sort()

async function open(t, url, windowId) {
  if (windowId === undefined) await t.dispatch('tab.new', { url })
  else await t.app.evaluate((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const done = await t.app
      .evaluate(({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
        return wc ? !wc.isLoading() : false
      }, url)
      .catch(() => false)
    if (done) return
    await sleep(150)
  }
  throw new Error('page did not load: ' + url)
}

/** the saved copy, decrypted with the test key (null: no file) */
function readCopy() {
  const parts = fs.readdirSync(path.join(userData, 'Partitions'))
  for (const p of parts) {
    const file = path.join(userData, 'Partitions', p, 'swyr-session-cookies.bin')
    if (!fs.existsSync(file)) continue
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const buf = Buffer.from(raw.data, 'base64')
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
    d.setAuthTag(buf.subarray(12, 28))
    const list = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'))
    return { file, mode: fs.statSync(file).mode & 0o777, raw: fs.readFileSync(file, 'utf8'), names: list.map((c) => c.name).sort(), list }
  }
  return null
}

/** write the copy back, encrypted with the test key, as the app writes it */
function writeCopy(file, list) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(JSON.stringify(list), 'utf8'), c.final()])
  fs.writeFileSync(file, JSON.stringify({ v: 1, mode: 'test', data: Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') }), { mode: 0o600 })
}

try {
  // ----- the first run: the site signs in with session-only cookies
  let t = await launch({ userData })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await open(t, A + '/set')
    await open(t, `https://sso.example.com:${SP}/sso-set`)
    await sleep(500)
    await t.dispatch('window.newIncognito')
    const s = await t.waitFor((st) => st.windows.some((w) => w.incognito === true), 'private window')
    await open(t, A + '/private-set', s.windows.find((w) => w.incognito).id)
    await sleep(1500)
    // removed right before the quit: the quit writes the copy once more
    await open(t, A + '/remove')
  } finally {
    await t.close()
  }
  const copy = readCopy()
  check('3 the copy is written, readable by its owner only, and holds no cookie in the clear', () => {
    assert.ok(copy, 'no saved copy in the profile folder')
    assert.equal(copy.mode, 0o600, 'file mode ' + copy.mode.toString(8))
    assert.ok(!copy.raw.includes('s_plain') && !copy.raw.includes('s_host'), 'cookie names in the clear')
  })
  check('3 a private window\'s cookies and persistent cookies are not in the copy; a removed one is not either', () => {
    assert.deepEqual(copy?.names.filter((n) => n !== 's_part'), ['s_dom', 's_host', 's_plain', 's_sso', 's_third'])
  })
  check('3 a partitioned cookie is kept with its partition', () => {
    const part = copy?.list.find((c) => c.name === 's_part')
    assert.ok(part?.partitionKey?.topLevelSite, JSON.stringify(part ? { ...part, value: undefined } : null))
  })

  // a stale entry for a cookie the store already holds (same name, domain and path): never set over it
  if (copy) writeCopy(copy.file, [...copy.list, { name: 'p_keep', value: 'stale', domain: 'app.localhost', path: '/', secure: false, httpOnly: false, sameSite: 'Lax' }])

  // ----- the relaunch: the cookies are back before the tab loads
  got.clear()
  t = await launch({ userData })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window after relaunch')
    // the window comes back with its tab, which loads at launch: its first request already carries the cookies
    for (let i = 0; i < 60 && !got.has('app.localhost/remove'); i++) await sleep(150)
    const restored = got.get('app.localhost/remove')
    check('1 the tab restored at launch sends the session-only cookies on its first request', () => {
      assert.ok(restored !== undefined, 'the restored tab made no request')
      for (const c of ['s_plain', 's_host', 's_dom']) assert.ok(names(restored).includes(c), `${c} missing: ${JSON.stringify(names(restored))}`)
    })
    got.clear()
    await open(t, A + '/check')
    await sleep(800)
    const top = names(got.get('app.localhost/check'))
    const frame = names(got.get('127.0.0.1/frame-check'))
    console.log('after relaunch', JSON.stringify({ top, frame }))
    check('1 session-only cookies are sent again after a quit and relaunch', () => {
      for (const c of ['s_plain', 's_host', 's_dom', 'p_keep']) assert.ok(top.includes(c), `${c} missing: ${JSON.stringify(top)}`)
    })
    check('1 a SameSite=None session cookie of a cross-site frame is sent again in the frame', () => assert.ok(frame.includes('s_third'), JSON.stringify(frame)))
    check('2 a cookie removed before the quit stays removed', () => assert.ok(!top.includes('s_gone'), JSON.stringify(top)))
    secureGot.length = 0
    await t.dispatch('tab.new', { url: `http://sso.example.com:${HP}/sso-check` })
    for (let i = 0; i < 60 && !secureGot.some((g) => g.path === '/sso-check'); i++) await sleep(150)
    const sso = secureGot.find((g) => g.path === '/sso-check')
    check('5 with HTTPS-first, the http:// address opens over https and the restored Secure session cookie is sent', () => {
      assert.ok(sso, 'no https request for the upgraded address')
      assert.ok(names(sso.cookie).includes('s_sso'), JSON.stringify(names(sso?.cookie)))
      assert.ok(!plainGot.includes('/sso-check'), 'a plain http request left for the upgraded address')
    })
    await open(t, B + '/top-check')
    const bTop = names(got.get('127.0.0.1/top-check'))
    check('1 a partitioned cookie is never set back unpartitioned', () => assert.ok(!bTop.includes('s_part'), JSON.stringify(bTop)))
    const s = await t.state()
    const profile = s.profiles.find((p) => !p.incognito)
    const partition = profile.partition || `persist:profile-${profile.id}`
    const attrs = await t.app.evaluate(async ({ session }, part) => {
      const list = await session.fromPartition(part).cookies.get({})
      // the values of the test's own cookies: only p_keep's is looked at
      return Object.fromEntries(list.map((c) => [c.name, { hostOnly: c.hostOnly, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, session: c.session, domain: c.domain, ...(c.name === 'p_keep' ? { value: c.value } : {}) }]))
    }, partition)
    console.log('attributes', JSON.stringify(attrs))
    check('1 attributes come back: host-only or domain, Secure, HttpOnly, SameSite, still session-only', () => {
      assert.equal(attrs.s_host?.hostOnly, true)
      assert.equal(attrs.s_host?.secure, true)
      assert.equal(attrs.s_host?.httpOnly, true)
      assert.equal(attrs.s_host?.sameSite, 'lax')
      assert.equal(attrs.s_host?.session, true)
      assert.equal(attrs.s_dom?.hostOnly, false)
      assert.equal(attrs.s_dom?.domain, '.app.localhost')
      assert.equal(attrs.s_third?.sameSite, 'no_restriction')
      assert.equal(attrs.s_third?.secure, true)
      assert.equal(attrs.s_plain?.session, true)
    })
    check('6 a saved cookie never replaces one the store already holds with the same name, domain and path', () => {
      assert.equal(attrs.p_keep?.value, '1')
      assert.equal(attrs.p_keep?.session, false)
    })
    // ----- clearing the site's data empties the copy
    await t.app.evaluate(async ({ session }, part) => session.fromPartition(part).clearStorageData({ storages: ['cookies'] }), partition)
    await sleep(2500)
    const after = readCopy()
    check('4 clearing site data empties the copy', () => assert.ok(after === null || after.names.length === 0, JSON.stringify(after?.names)))
  } finally {
    await t.close()
  }
} finally {
  server.close()
  secure.close()
  plain.close()
  fs.rmSync(userData, { recursive: true, force: true })
  fs.rmSync(certDir, { recursive: true, force: true })
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('session-cookies-e2e: all passed')
