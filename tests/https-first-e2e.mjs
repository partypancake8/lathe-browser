// HTTPS-first (SEC-06) and a portal's plain http sign-in page with it on (NET-05), headless against local servers.
// Public-looking names (*.example.com) point at 127.0.0.1 inside the test app only (SWYR_TEST_HOST_RULES), a local
// http and https server stand in for ports 80 and 443 (SWYR_TEST_HTTPS_FIRST_PORTS), and the https server's test
// certificate is trusted by its fingerprint (SWYR_TEST_TRUST_CERT); a second certificate it serves for
// certbad.example.com, lookalike.example.com and the portal's portal.example.com is not, so those sites have a
// certificate error.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'
import { launch, sleep, tmpDir } from './harness.mjs'

const dir = tmpDir('swyr-https-first-')
function makeCert(name, names) {
  const key = path.join(dir, `${name}.key`)
  const crt = path.join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
  const pem = fs.readFileSync(crt, 'utf8')
  return { key: fs.readFileSync(key, 'utf8'), cert: pem, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64') }
}
const good = makeCert('good', ['ok.example.com', 'loop.example.com', 'slow.example.com', 'private.example.com'])
const bad = makeCert('bad', ['certbad.example.com'])

/** every request either server saw: [scheme, host, path] */
const seen = []
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`

const plain = http.createServer((req, res) => {
  const host = hostOnly(req.headers.host)
  seen.push(['http', host, req.url])
  if (req.url === '/probe') {
    // the network sign-in check: a portal answers with a redirect to its plain http sign-in page
    res.writeHead(302, { location: `http://portal.example.com:${HP}/login` })
    return res.end()
  }
  if (req.url === '/pixel') {
    res.writeHead(200, { 'content-type': 'image/gif' })
    return res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'))
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  if (req.url === '/sub') return res.end(page('plain sub', `<img src="http://ok.example.com:${HP}/pixel">`))
  res.end(page(`plain ${host}`))
})
const held = []
const secure = https.createServer(
  {
    key: good.key,
    cert: good.cert,
    SNICallback: (name, cb) => cb(null, tls.createSecureContext(['certbad.example.com', 'lookalike.example.com', 'portal.example.com'].includes(name) ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert }))
  },
  (req, res) => {
    const host = hostOnly(req.headers.host)
    seen.push(['https', host, req.url])
    if (host === 'loop.example.com') {
      res.writeHead(302, { location: `http://loop.example.com:${HP}/back` })
      return res.end()
    }
    // never answers: the attempt times out
    if (host === 'slow.example.com') return void held.push(res)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(page(`secure ${host}`))
  }
)
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const HP = plain.address().port
const SP = secure.address().port

process.env.SWYR_TEST_HOST_RULES = ['*.example.com', 'intranet', 'printer.local'].map((h) => `MAP ${h} 127.0.0.1`).join(',')
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = good.fingerprint

const t = await launch()
const urls = () => t.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL(), title: w.getTitle() })))
async function waitPage(pred, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const hit = (await urls()).find(pred)
    if (hit) return hit
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify((await urls()).map((u) => u.url))}`)
}
// the notice is swyr://error exactly: a page such as swyr://errorx with the same query is not it
const interstitialFor = (httpUrl) => (p) => {
  if (!URL.canParse(p.url)) return false
  const u = new URL(p.url)
  return u.protocol === 'swyr:' && u.host === 'error' && u.searchParams.get('https') === '1' && u.searchParams.get('url') === httpUrl
}
const inPage = (id, js) => t.app.evaluate(({ webContents }, [i, code]) => webContents.fromId(i).executeJavaScript(code, true), [id, js])
const seenFor = (scheme, host) => seen.filter(([s, h]) => s === scheme && h === host)
const step = (s) => console.log('--', s)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')

  step('a public http:// address opens over https when the site has it')
  await t.dispatch('tab.new', { url: `http://ok.example.com:${HP}/` })
  const ok = await waitPage((p) => p.url === `https://ok.example.com:${SP}/` && p.title === 'secure ok.example.com', 'the https page')
  assert.equal(seenFor('http', 'ok.example.com').length, 0, 'no plain http request left for an upgraded address')
  // a link the page follows is upgraded too
  await inPage(ok.id, `location.href = 'http://ok.example.com:${HP}/next'`)
  await waitPage((p) => p.url === `https://ok.example.com:${SP}/next`, 'a link to http:// on an https page')
  assert.equal(seenFor('http', 'ok.example.com').length, 0)
  console.log('ok upgraded to https, typed and followed links alike')

  step('a certificate error falls back to the "no secure connection" page, then Continue loads http and is remembered')
  const badHttp = `http://certbad.example.com:${HP}/`
  await t.dispatch('tab.new', { url: badHttp })
  let gate = await waitPage(interstitialFor(badHttp), 'the no secure connection page for a certificate error')
  assert.match(new URL(gate.url).searchParams.get('name'), /CERT/)
  assert.equal(seenFor('http', 'certbad.example.com').length, 0, 'nothing loads over http before the person decides')
  await waitPage((p) => p.id === gate.id && /connection is not secure/.test(p.title), 'the page rendered')
  await inPage(gate.id, `document.querySelector('[data-testid=https-first-continue]').click()`)
  await waitPage((p) => p.id === gate.id && p.url === badHttp && p.title === 'plain certbad.example.com', 'the http page after Continue')
  const httpsTries = seenFor('https', 'certbad.example.com').length
  await t.dispatch('tab.new', { url: `http://certbad.example.com:${HP}/again` })
  await waitPage((p) => p.url === `http://certbad.example.com:${HP}/again` && p.title === 'plain certbad.example.com', 'the remembered site opens over http at once')
  assert.equal(seenFor('https', 'certbad.example.com').length, httpsTries, 'a remembered site is not tried over https again this session')
  console.log('ok certificate error: notice first, Continue loads http, the site is remembered')

  step('an https site that redirects back to http: no loop, the notice instead')
  const loopHttp = `http://loop.example.com:${HP}/`
  await t.dispatch('tab.new', { url: loopHttp })
  gate = await waitPage(interstitialFor(`http://loop.example.com:${HP}/back`), 'the notice for a redirect to http')
  assert.equal(new URL(gate.url).searchParams.get('name'), 'ERR_REDIRECTED_TO_HTTP')
  await sleep(500)
  assert.equal(seenFor('https', 'loop.example.com').length, 1, 'the https site was asked once: ' + JSON.stringify(seenFor('https', 'loop.example.com')))
  assert.equal(seenFor('http', 'loop.example.com').length, 0)
  assert.ok((await urls()).some((p) => p.id === gate.id && interstitialFor(`http://loop.example.com:${HP}/back`)(p)), 'the notice stays (the cancelled request shows no error page)')
  console.log('ok redirect to http: no loop, notice shown')

  step('no answer over https within about 3 seconds falls back')
  const t0 = Date.now()
  await t.dispatch('tab.new', { url: `http://slow.example.com:${HP}/` })
  gate = await waitPage(interstitialFor(`http://slow.example.com:${HP}/`), 'the notice after a timeout', 12000)
  const waited = Date.now() - t0
  assert.equal(new URL(gate.url).searchParams.get('name'), 'ERR_TIMED_OUT')
  assert.ok(waited >= 2500 && waited < 9000, 'fell back after about 3 s: ' + waited)
  console.log('ok timeout fallback after', waited, 'ms')

  step('Continue counts only from the notice page itself, and only swyr://error is the notice')
  const slowHttp = `http://slow.example.com:${HP}/`
  const invokeFrom = (prefix, url) =>
    t.app.evaluate(({ webContents }, [p, u]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      return wc ? wc.executeJavaScript(`window.swyr.invoke('httpsFirst.continue', { url: ${JSON.stringify(u)} }).then((r) => r, (e) => 'refused: ' + e.message)`, true) : 'no page'
    }, [prefix, url])
  // another internal page shown beside the notice (a split pane in the same window) may not continue for it
  assert.notEqual(await t.dispatch('split.add', { url: 'swyr://newtab' }), false)
  await waitPage((p) => p.url.startsWith('swyr://newtab'), 'the new tab page beside the notice')
  assert.ok((await urls()).some(interstitialFor(slowHttp)), 'the notice is still shown')
  assert.equal(await invokeFrom('swyr://newtab', slowHttp), false, 'another internal page continued for the notice')
  // a page at swyr://errorx is not the error page, whatever its query says
  const lookalike = `http://lookalike.example.com:${HP}/`
  await t.dispatch('tab.new', { url: `swyr://errorx?code=0&name=x&https=1&url=${encodeURIComponent(lookalike)}` })
  await waitPage((p) => p.url.startsWith('swyr://errorx'), 'the lookalike page')
  assert.equal(await invokeFrom('swyr://errorx', lookalike), false, 'swyr://errorx continued as if it were the notice')
  await t.dispatch('tab.new', { url: lookalike })
  await waitPage(interstitialFor(lookalike), 'the lookalike host still gets the notice (not remembered)')
  assert.equal(seenFor('http', 'lookalike.example.com').length, 0, 'nothing loads over http for a host nobody continued for')
  // the notice itself still continues
  const slowGate = (await urls()).find(interstitialFor(slowHttp))
  assert.equal(await t.app.evaluate(({ webContents }, [id, u]) => webContents.fromId(id).executeJavaScript(`window.swyr.invoke('httpsFirst.continue', { url: ${JSON.stringify(u)} })`, true), [slowGate.id, slowHttp]), true, 'the notice page continues')
  console.log('ok Continue only from the notice page for its own address')

  step('an address typed with no scheme is tried over https and falls back to http')
  await t.dispatch('tab.new', { url: `typed.example.com:${HP}/x` })
  gate = await waitPage(interstitialFor(`http://typed.example.com:${HP}/x`), 'the notice for a typed address whose https fails')
  assert.equal(seenFor('http', 'typed.example.com').length, 0)
  console.log('ok typed address falls back with the notice')

  step('this machine, private addresses, single-label and .local names stay on http; sub-resources are untouched')
  for (const u of [`http://127.0.0.1:${HP}/sub`, `http://intranet:${HP}/`, `http://printer.local:${HP}/`]) {
    await t.dispatch('tab.new', { url: u })
    await waitPage((p) => p.url === u && /^plain/.test(p.title), 'plain load of ' + u)
  }
  const deadline = Date.now() + 5000
  while (!seenFor('http', 'ok.example.com').some(([, , p]) => p === '/pixel') && Date.now() < deadline) await sleep(100)
  assert.ok(seenFor('http', 'ok.example.com').some(([, , p]) => p === '/pixel'), 'an http image on an http page is not upgraded')
  assert.equal(seenFor('https', 'intranet').length + seenFor('https', 'printer.local').length, 0)
  const log = await t.dispatch('httpsFirst.testLog')
  assert.ok(!log.some((e) => /127\.0\.0\.1|intranet|printer\.local/.test(e.url)), JSON.stringify(log))
  console.log('ok internal hosts and sub-resources untouched')

  step('NET-05: a network sign-in page on plain http (no working https) opens from the Sign in row without a notice')
  assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: `http://127.0.0.1:${HP}/probe` }), 'portal')
  await t.dispatch('network.captiveSignIn')
  await waitPage((p) => p.url === `http://portal.example.com:${HP}/login` && p.title === 'plain portal.example.com', 'the portal page over http')
  assert.equal(seenFor('https', 'portal.example.com').length, 0, 'the portal host is not tried over https')
  console.log('ok portal sign-in page opens over http')

  step('a private window behaves the same')
  await t.dispatch('window.newIncognito')
  let s = await t.waitFor((s) => s.windows.some((w) => w.incognito === true), 'private window')
  const P = s.windows.find((w) => w.incognito).id
  const dispatchIn = (command, payload) => t.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(a.P, a.command, a.payload), { P, command, payload })
  await dispatchIn('tab.new', { url: `http://private.example.com:${HP}/` })
  await waitPage((p) => p.url === `https://private.example.com:${SP}/`, 'private window upgraded')
  // the regular profile's remembered site is not remembered in the private window's session
  await dispatchIn('tab.new', { url: `http://certbad.example.com:${HP}/private` })
  await waitPage(interstitialFor(`http://certbad.example.com:${HP}/private`), 'private window notice')
  await dispatchIn('window.close')
  await t.waitFor((s) => !s.windows.some((w) => w.incognito), 'private window closed')
  console.log('ok private windows upgrade and keep their own remembered sites')

  step('the setting turns it off')
  s = await t.dispatch('settings.set', { httpsFirst: false })
  assert.equal(s.httpsFirst, false)
  await t.dispatch('tab.new', { url: `http://ok.example.com:${HP}/off` })
  await waitPage((p) => p.url === `http://ok.example.com:${HP}/off` && p.title === 'plain ok.example.com', 'plain http with the setting off')
  await t.dispatch('settings.set', { httpsFirst: true })
  console.log('ok setting off loads http as typed')
  console.log('https-first: passed')
} finally {
  for (const r of held) r.destroy()
  await t.close()
  plain.close()
  secure.close()
  plain.closeAllConnections?.()
  secure.closeAllConnections?.()
}
