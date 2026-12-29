// A site on a port of its own and the notice of a site without https. Hidden launches with a
// temporary profile; servers on this machine only, with made-up names (*.example.com) mapped to it.
//   A1  the network was away during the try: Retry on the error page tries https again; the notice comes when it fails
//   A2  the same with https that works by then: the page comes over https
//   A3  the load lathe makes when the network is back tries https again too: the notice, or the page over https
//   A4  A1 and A3 in a private window
//   A5  with the setting turned off meanwhile, Retry and that load ask for the http address; A6 the same after Continue
//       on a notice of that site in another tab
//   B1  a server sends a load that began over https to http on another host, or on another port of its host: https is
//       tried there; the page comes over https, or the notice, which names what was tried
//   B2  the same on the usual port
//   B3  a site that sends each try back to http: the notice; Reload tries again; after Continue it opens over http
//   B4  Duplicate Tab of such a notice; B5 the notice after its page crashed; B6 Back to the notice after a restart
//   B7  Continue for one port of a host is not for its usual port; B8 nor the other way round
//   B9  B1 and B3 in a private window; B10 B1, B3 and a circle of redirects while the request filter has failed to start
//   B11 a circle of redirects ends in the notice; B12 a download reached by such a redirect comes over https
//   B13 the names of this machine, and everything with the setting off, load over http with no try (as before)
//   B14 the http address has a user name in it: https is tried there too, and the notice comes when it fails
//   B15 a form such a redirect hands on: its data goes to the https address; while the request filter has failed to
//       start that address is asked for without the data; nothing goes over http
//   B16 Reload on the notice of http at port 443 keeps that port
//   B17 the notice shows the address without the user name and password in it
// HTTPGAP_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('httpgap187', 8)
const only = (process.env.HTTPGAP_ONLY || '').split(',').filter(Boolean)
const failed = []
const dir = tmpDir('swyr-httpgap-')

function makeCert(name) {
  const key = path.join(dir, `${name}.key`)
  const crt = path.join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=example.com', '-addext', 'subjectAltName=DNS:*.example.com'], { stdio: 'ignore' })
  const cert = fs.readFileSync(crt, 'utf8')
  const spki = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  return { key: fs.readFileSync(key, 'utf8'), cert, spki, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64') }
}
const good = makeCert('good')
/** the app does not accept this one: the hosts named shut* have it, and those named half* at the port of their own */
const bad = makeCert('bad')

/** every request as [scheme, host, address, port], and every TLS hello, which names a host, as ['tls', host, '', port] */
const seen = []
const title = (res, text) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
  res.end(`<!doctype html><title>${text}</title><h1>${text}</h1>`)
}
const nameOf = (req) => String(req.headers.host).replace(/:\d+$/, '')
const portOf = (req) => Number(String(req.headers.host).split(':')[1])
let HP = 0
const held = []
/** what came to /send: how it was asked for, and with what data */
const sent = []
const noteSent = (req, scheme) => {
  if (!req.url.startsWith('/send')) return
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => sent.push({ scheme, host: nameOf(req), method: req.method, body }))
}
const overHttps = (req, res) => {
  noteSent(req, 'https')
  const u = new URL(req.url, 'https://x')
  seen.push(['https', nameOf(req), req.url, portOf(req)])
  // /away, and any address of a host named bounce*: to http at the same host (the port that stands in for 80, or the
  // site's own); loop*: to http at the other one of the two; /over?to=: to that address
  const own = portOf(req) === OP
  const to = (port) => `http://${nameOf(req)}:${port}/plain`
  const go = (location) => void res.writeHead(302, { location, connection: 'close' }).end()
  if (u.pathname === '/away' || /^bounce/.test(nameOf(req))) return go(to(own ? OP : HP))
  if (/^loop/.test(nameOf(req))) return go(to(own ? HP : OP))
  // a form is handed on with its data
  if (u.pathname === '/hand') return void res.writeHead(307, { location: u.searchParams.get('to'), connection: 'close' }).end()
  if (u.pathname === '/over') return go(u.searchParams.get('to'))
  if (/^silent/.test(nameOf(req))) return void held.push(res)
  if (/^file/.test(nameOf(req))) return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="httpgap187.bin"', connection: 'close' }).end('file')
  title(res, 'secure ' + req.url.slice(1))
}
const overHttp = (req, res) => {
  noteSent(req, 'http')
  seen.push(['http', nameOf(req), req.url, portOf(req)])
  title(res, 'plain ' + req.url.slice(1))
}
const certFor = (port) => (name, cb) => (seen.push(['tls', name, '', port()]), cb(null, tls.createSecureContext(/^shut/.test(name) || (/^half/.test(name) && port() === OP) ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert })))
const make = (port) => ({ secure: https.createServer({ key: good.key, cert: good.cert, SNICallback: certFor(port) }, overHttps), plain: http.createServer(overHttp) })
// the servers that stand in for ports 80 and 443
const usual = make(() => SP)
// a site on a port of its own: one port that takes both, and counts the connections that speak https
const inner = make(() => OP)
let tries = 0
const front = net.createServer((socket) => {
  socket.on('error', () => undefined)
  socket.once('data', (first) => {
    // a TLS connection begins with byte 22
    if (first[0] === 22) tries++
    const on = net.connect((first[0] === 22 ? inner.secure : inner.plain).address().port, '127.0.0.1')
    on.on('error', () => socket.destroy())
    on.on('close', () => socket.destroy())
    socket.on('close', () => on.destroy())
    on.write(first)
    socket.pipe(on).pipe(socket)
  })
})
const servers = [usual.secure, usual.plain, inner.secure, inner.plain, front]
for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r))
const OP = front.address().port
HP = usual.plain.address().port
const SP = usual.secure.address().port
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = good.fingerprint
// the certificate is good for the engine itself, by its key: the app's answer to a certificate question (the variable
// above) counts once in a navigation, and these navigations go to two servers
const trust = path.join(dir, 'trust.cjs')
fs.writeFileSync(trust, `require('electron').app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', ${JSON.stringify(good.spki)})\n`)
const home = (name) => `http://127.0.0.1:${HP}/${name}`
const httpTo = (host, port) => seen.filter(([s, h, , p]) => s === 'http' && h === host && (!port || p === port)).map(([, , at]) => at)
/** whether a connection for https was made to this host and port */
const tlsTo = (host, port) => seen.some(([s, h, , p]) => s === 'tls' && h === host && p === port)

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}
/** what an error page is about: kind 'notice' (it offers http) or 'error', and the addresses in it */
const errorIn = (url) => {
  if (!/^swyr:\/\/error\/?\?/.test(url)) return null
  const q = new URL(url).searchParams
  return { kind: q.get('https') === '1' ? 'notice' : 'error', about: q.get('url'), tried: q.get('tried') }
}

async function start(options) {
  const t = await launch({ require: [trust], log: process.env.SWYR_TEST_LOG === '1', ...options })
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const W = (await t.state()).windows[0].id
  const h = {
    t,
    ev,
    W,
    inWin: (w, command, payload = {}) => ev((_e, a) => globalThis.__swyr.dispatchIn(...a), [w, command, payload]),
    /** the page of the tab in front: its id, address, title, history addresses and whether it loads */
    front: (w = W) =>
      ev(({ BaseWindow }, i) => {
        const wc = BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((x) => x && !x.isDestroyed() && /^(https?:|swyr:..(newtab|error|onboarding))/.test(x.getURL()))
        return wc ? { id: wc.id, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), entries: wc.navigationHistory.getAllEntries().map((e) => e.url) } : { id: 0, url: '', title: '', loading: true, entries: [] }
      }, w),
    async settled(pred, label, w = W, ms = 12000) {
      return until(async () => {
        const f = await h.front(w)
        return !f.loading && f.title && pred(f) ? f : null
      }, label, ms).catch(async (e) => {
        throw new Error(`${e.message}; the page is ${JSON.stringify(await h.front(w))}`)
      })
    },
    at: (url, w = W) => h.settled((f) => f.url === url, url, w),
    async open(url, w = W) {
      const id = await h.inWin(w, 'tab.new', { url })
      await h.at(url, w)
      return id
    },
    run: (id, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c, true), [id, code]),
    saved: async (w = W) => {
      const s = await t.state()
      return s.items.find((i) => i.id === s.windows.find((x) => x.id === w).activeItemId).url
    },
    /** the page in front has no network, or has it again */
    away: (id, on) =>
      ev(async ({ webContents }, [i, v]) => {
        const d = webContents.fromId(i).debugger
        if (!d.isAttached()) d.attach('1.3')
        await d.sendCommand('Network.enable')
        await d.sendCommand('Network.emulateNetworkConditions', { offline: v, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
        if (!v) d.detach()
      }, [id, on]),
    /** a click on Retry of the error page in front, which is told from the page after it */
    async retry(w = W) {
      const { id } = await h.settled((f) => errorIn(f.url), 'the error page', w)
      await until(() => h.run(id, `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Retry'); if (b) { window.__old = true; setTimeout(() => b.click(), 0) } return Boolean(b) })()`), 'the Retry button')
      await until(() => h.run(id, 'window.__old !== true').catch(() => false), 'the page after Retry')
    },
    async inPrivate(fn) {
      await h.inWin(W, 'window.newIncognito')
      const P = (await t.waitFor((s) => s.windows.some((x) => x.incognito), 'the private window')).windows.find((x) => x.incognito).id
      await fn(P)
    }
  }
  return h
}
async function part(id, label, fn, options) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  let h
  try {
    h = await start(options?.())
    await fn(h)
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 24).join('\n    '))
  } finally {
    try {
      await h?.t.close()
    } catch (err) {
      failed.push(id)
      console.log('FAIL', id, 'close:', String(err))
    }
  }
}
/** the tab in front is at the notice that offers `about`, with `tried` as its address, and `host` had no request over http */
async function onNotice(h, host, about, tried, label, w = h.W) {
  const f = await h.settled((x) => errorIn(x.url)?.kind === 'notice' || httpTo(host).length, `${label}: the notice`, w)
  assert.deepEqual(httpTo(host), [], `${label}: asked for over http`)
  assert.deepEqual(errorIn(f.url), { kind: 'notice', about, tried }, label)
  assert.equal(await h.saved(w), tried, `${label}: the address of the tab`)
  // what the notice says was tried, and why it failed: a connection for https was made to that very host and port
  const said = await until(() => h.run(f.id, `document.querySelector('[data-https-first] p')?.textContent ?? ''`), `${label}: the sentence`)
  const [, place, why] = /^lathe tried (\S+) over a secure connection \(HTTPS\) first, and (.*?)\. If you/.exec(said) ?? []
  assert.equal(place, new URL(about).host, `${label}: ${said}`)
  // (the port that stands in for 80 is tried at the one that stands in for 443)
  const port = Number(new URL(about).port)
  assert.ok(tlsTo(host, port === HP ? SP : port), `${label}: ${place} was not tried over https`)
  f.why = why
  return f
}
/** a tab that was sent to host:port/x with no scheme while the network was away: the ordinary error page is in it */
async function sentWhileAway(h, host, w = h.W) {
  await h.open(home('before-' + host.split('.')[0]), w)
  const { id } = await h.front(w)
  await h.away(id, true)
  await h.inWin(w, 'tab.navigate', { url: `${host}:${OP}/x` })
  const f = await h.settled((x) => errorIn(x.url), 'the error page', w)
  assert.deepEqual(errorIn(f.url), { kind: 'error', about: `http://${host}:${OP}/x`, tried: `https://${host}:${OP}/x` })
  return id
}
const x = (scheme, host) => `${scheme}://${host}:${OP}/x`
const networkBack = (h) => h.t.dispatch('network.captiveCheck', { networkChanged: true })

await part('A1', 'Retry after the network was away tries https again, and the notice comes when it fails', async (h) => {
  const host = 'shut1.example.com'
  const id = await sentWhileAway(h, host)
  await h.away(id, false)
  const before = tries
  await h.retry()
  const f = await onNotice(h, host, x('http', host), x('https', host), 'after Retry')
  assert.ok(tries > before, 'https was tried again')
  assert.equal(f.entries.filter((e) => e.startsWith('swyr://error')).length, 1, 'one error page in the history: ' + f.entries.join(' '))
  // Continue is the way to http, as on any notice
  await h.run(f.id, `document.querySelector('[data-testid=https-first-continue]').click()`)
  await h.settled((p) => p.url === x('http', host) && p.title === 'plain x', 'the page after Continue')
})

await part('A2', 'Retry after the network was away opens the page over https when that works', async (h) => {
  const host = 'open2.example.com'
  const id = await sentWhileAway(h, host)
  await h.retry()
  const still = errorIn((await h.settled((f) => errorIn(f.url), 'the error page while the network is still away')).url)
  await h.away(id, false)
  await h.retry()
  const f = await h.settled((p) => !errorIn(p.url), 'the page')
  assert.deepEqual([f.url, f.title, httpTo(host)], [x('https', host), 'secure x', []])
  assert.deepEqual(still, { kind: 'error', about: x('http', host), tried: x('https', host) }, 'Retry while the network was still away')
  assert.ok(!f.entries.some((e) => e.startsWith('swyr://error')), 'the error page left the history: ' + f.entries.join(' '))
})

await part('A3', 'the load made when the network is back tries https again', async (h) => {
  const wrong = []
  for (const host of ['shut3.example.com', 'open3.example.com']) {
    const id = await sentWhileAway(h, host)
    await h.away(id, false)
    await networkBack(h)
    if (/^shut/.test(host)) await onNotice(h, host, x('http', host), x('https', host), 'the network is back').catch((e) => wrong.push(e.message))
    else {
      const f = await h.settled((p) => !errorIn(p.url), 'the page')
      if (f.url !== x('https', host) || httpTo(host).length) wrong.push(`the page is ${f.url}`)
    }
  }
  assert.deepEqual(wrong, [])
})

await part('A4', 'the same in a private window, by Retry and by the network that is back', async (h) => {
  await h.inPrivate(async (P) => {
    const wrong = []
    for (const [host, again] of [['shut4.example.com', () => h.retry(P)], ['shut5.example.com', () => networkBack(h)]]) {
      const id = await sentWhileAway(h, host, P)
      await h.away(id, false)
      await again()
      await onNotice(h, host, x('http', host), x('https', host), host, P).catch((e) => wrong.push(e.message))
    }
    assert.deepEqual(wrong, [])
  })
})

/** Retry, or the load made when the network is back, opens the site over http, with no try, in a tab that is on its cut-off error page */
async function opensPlain(h, host, again, label) {
  const before = tries
  await again()
  const f = await h.settled((p) => !p.url.startsWith('swyr://error') || !errorIn(p.url)?.tried, `${label}: the page`)
  assert.deepEqual([f.url, f.title], [x('http', host), 'plain x'], label)
  assert.equal(tries, before, `${label}: tried over https`)
}

await part('A5', 'with the setting turned off meanwhile, Retry and the load made when the network is back ask for http', async (h) => {
  const wrong = []
  for (const [host, name, again] of [['shut6.example.com', 'Retry', () => h.retry()], ['shut7.example.com', 'the network is back', () => networkBack(h)]]) {
    await h.t.dispatch('settings.set', { httpsFirst: true })
    const id = await sentWhileAway(h, host)
    await h.t.dispatch('settings.set', { httpsFirst: false })
    await h.away(id, false)
    await opensPlain(h, host, again, name).catch((e) => wrong.push(e.message))
  }
  assert.deepEqual(wrong, [])
})

await part('A6', 'after Continue on a notice of the site in another tab they ask for http too', async (h) => {
  const wrong = []
  for (const [host, name, again] of [['shut8.example.com', 'Retry', () => h.retry()], ['shut9.example.com', 'the network is back', () => networkBack(h)]]) {
    const id = await sentWhileAway(h, host)
    const tab = (await h.t.state()).windows[0].activeItemId
    await h.inWin(h.W, 'tab.new', { url: `${host}:${OP}/x` })
    const f = await onNotice(h, host, x('http', host), x('https', host), 'the other tab')
    await h.run(f.id, `document.querySelector('[data-testid=https-first-continue]').click()`)
    await h.settled((p) => p.url === x('http', host) && p.title === 'plain x', 'the page after Continue')
    await h.inWin(h.W, 'tab.activate', { id: tab })
    await until(async () => (await h.front()).id === id, 'the first tab')
    await h.away(id, false)
    await opensPlain(h, host, again, name).catch((e) => wrong.push(e.message))
  }
  assert.deepEqual(wrong, [])
})

const FROM = 'from.example.com'
/** an address whose server, asked over https at the port, sends the tab to `to` */
const over = (to, port = OP) => `https://${FROM}:${port}/over?to=${encodeURIComponent(to)}`
const plainAt = (host, port = OP) => `http://${host}:${port}/plain`
const secureAt = (host, port = OP) => `https://${host}:${port}/plain`
const goTo = (h, url, w = h.W) => h.inWin(w, 'tab.navigate', { url })
/** the page in front came over https, and nothing went to its host over http */
async function cameSecure(h, host, url, label, w = h.W) {
  const f = await h.settled((p) => p.url === url || errorIn(p.url) || httpTo(host).length, `${label}: the page`, w)
  assert.deepEqual([f.url, f.title, httpTo(host)], [url, 'secure plain', []], label)
  assert.equal(await h.saved(w), url, `${label}: the address of the tab`)
}
/** Continue on the notice in front */
async function goOn(h, f, url) {
  await h.run(f.id, `document.querySelector('[data-testid=https-first-continue]').click()`)
  await h.settled((p) => p.url === url && p.title === 'plain plain', 'the page after Continue')
}
/** a script in the page in front is not there any more after `run`: another page is, or the same one was loaded again */
async function replaced(h, run, label) {
  const { id } = await h.front()
  await h.run(id, 'window.__old = true')
  await run(id)
  await until(async () => h.run((await h.front()).id, 'window.__old !== true').catch(() => false), `${label}: the next page`)
}

await part('B1', 'https sends the tab to http on a port of its own: https is tried there', async (h) => {
  const wrong = []
  const see = (p) => p.catch((e) => wrong.push(e.message))
  await h.open(home('b1'))
  const { id } = await h.front()
  await h.run(id, `setTimeout(() => (location.href = ${JSON.stringify(over(plainAt('to1.example.com')))}), 0)`)
  await see(cameSecure(h, 'to1.example.com', secureAt('to1.example.com'), 'a link, and https works at the other host'))
  await goTo(h, over(plainAt('shut1b.example.com')))
  await see(onNotice(h, 'shut1b.example.com', plainAt('shut1b.example.com'), secureAt('shut1b.example.com'), 'https fails at the other host').then((f) => assert.equal(f.why, 'its security certificate could not be verified')))
  await goTo(h, over(plainAt('silent1.example.com')))
  await see(onNotice(h, 'silent1.example.com', plainAt('silent1.example.com'), secureAt('silent1.example.com'), 'no answer there').then((f) => assert.equal(f.why, 'it did not answer in time')))
  // from the usual port of a host to a port of its own, for an address typed with https and for one typed without a scheme
  await goTo(h, `https://${FROM}:${SP}/over?to=${encodeURIComponent(plainAt(FROM))}`)
  await see(cameSecure(h, FROM, secureAt(FROM), 'another port of the same host'))
  await goTo(h, `${FROM}:${SP}/over?to=${encodeURIComponent(plainAt(FROM))}`)
  await see(cameSecure(h, FROM, secureAt(FROM), 'the same after a try over https'))
  assert.deepEqual(wrong, [])
})

await part('B2', 'the usual port: https is tried at the host a server sends the tab to', async (h) => {
  await h.open(home('b2'))
  await goTo(h, over(plainAt('to2.example.com', HP), SP))
  await cameSecure(h, 'to2.example.com', secureAt('to2.example.com', SP), 'https works there')
  await goTo(h, over(plainAt('shut2b.example.com', HP), SP))
  await onNotice(h, 'shut2b.example.com', plainAt('shut2b.example.com', HP), secureAt('shut2b.example.com', SP), 'https fails there')
  const host = 'bounce2.example.com'
  await goTo(h, `https://${host}:${SP}/x`)
  await onNotice(h, host, plainAt(host, HP), secureAt(host, SP), 'https sends the tab back')
})

await part('B3', 'a site on a port of its own that sends each try back to http: the notice', async (h) => {
  const host = 'bounce3.example.com'
  await h.open(home('b3'))
  await goTo(h, `https://${host}:${OP}/x`)
  const first = await onNotice(h, host, plainAt(host), secureAt(host), 'typed with https')
  assert.equal(first.why, 'the site sent lathe back to its insecure address')
  const n = seen.length
  await replaced(h, () => h.inWin(h.W, 'tab.reload'), 'Reload')
  const f = await onNotice(h, host, plainAt(host), secureAt(host), 'after Reload')
  assert.ok(seen.slice(n).some(([s, at]) => s === 'https' && at === host), 'Reload asked over https')
  await goOn(h, f, plainAt(host))
  await h.inWin(h.W, 'tab.new', { url: `https://${host}:${OP}/again` })
  await h.settled((p) => p.url === plainAt(host) && p.title === 'plain plain', 'the site the person continued to')
})

await part('B4', 'Duplicate Tab of a notice', async (h) => {
  const wrong = []
  await h.open(home('b4'))
  for (const [host, asked] of [['bounce4.example.com', 'x'], ['shut4b.example.com', 'plain']]) {
    await goTo(h, `${host}:${OP}/${asked}`)
    const first = await onNotice(h, host, plainAt(host), `https://${host}:${OP}/${asked}`, 'the notice')
    await h.inWin(h.W, 'tab.duplicate')
    await until(async () => (await h.front()).id !== first.id, 'the copy')
    if (/^bounce/.test(host)) await onNotice(h, host, plainAt(host), secureAt(host), 'in the copy').catch((e) => wrong.push(e.message))
    else {
      // where https fails, the copy is on the error page of the https address, which offers no http
      const f = await h.settled((p) => errorIn(p.url), 'the error page in the copy')
      assert.deepEqual([errorIn(f.url), httpTo(host)], [{ kind: 'error', about: secureAt(host), tried: null }, []])
    }
  }
  assert.deepEqual(wrong, [])
})

await part('B5', 'a notice whose page crashed', async (h) => {
  const host = 'bounce5.example.com'
  await h.open(home('b5'))
  await goTo(h, `${host}:${OP}/x`)
  await onNotice(h, host, plainAt(host), `https://${host}:${OP}/x`, 'the notice')
  const n = seen.length
  await replaced(h, (id) => h.ev(({ webContents }, i) => webContents.fromId(i).forcefullyCrashRenderer(), id), 'the crash')
  await onNotice(h, host, plainAt(host), secureAt(host), 'after the crash')
  assert.ok(seen.slice(n).some(([s, at]) => s === 'https' && at === host), 'asked over https after the crash')
})

await part('B6', 'Back to a notice after a restart', async (h) => {
  const host = 'bounce6.example.com'
  await h.open(home('b6'))
  await goTo(h, `${host}:${OP}/x`)
  await onNotice(h, host, plainAt(host), `https://${host}:${OP}/x`, 'the notice')
  await goTo(h, home('b6-next'))
  await h.at(home('b6-next'))
  await sleep(1200)
  const { userData } = h.t
  await h.t.close({ keepProfile: true })
  const again = await start({ userData })
  h.t = again.t
  await again.at(home('b6-next'))
  await again.inWin(again.W, 'tab.back')
  await again.settled((p) => p.url !== home('b6-next'), 'the page Back leads to')
  await onNotice(again, host, plainAt(host), secureAt(host), 'after Back')
}, () => ({ userData: tmpDir('swyr-httpgap-profile-') }))

await part('B7', 'after Continue for a port of its own, the usual port of the host is still tried over https', async (h) => {
  const host = 'shut7b.example.com'
  await h.open(home('b7'))
  await goTo(h, over(plainAt(host)))
  await h.settled((p) => errorIn(p.url)?.about === plainAt(host), 'the notice for the port of its own')
  await goOn(h, await h.front(), plainAt(host))
  await goTo(h, `http://${host}:${HP}/usual`)
  const f = await h.settled((p) => errorIn(p.url) || p.url.startsWith(`http://${host}:${HP}/`), 'the usual port')
  assert.deepEqual([errorIn(f.url), httpTo(host, HP)], [{ kind: 'notice', about: `http://${host}:${HP}/usual`, tried: `https://${host}:${SP}/usual` }, []])
  assert.ok(tlsTo(host, SP), 'https was tried at the usual port')
  // the port the person continued to opens at once
  await goTo(h, over(plainAt(host)))
  await h.settled((p) => p.url === plainAt(host) && p.title === 'plain plain', 'the port of its own again')
})

await part('B8', 'after Continue for the usual port, a port of its own is still tried over https', async (h) => {
  const host = 'shut8b.example.com'
  await h.open(home('b8'))
  await goTo(h, plainAt(host, HP))
  await goOn(h, await onNotice(h, host, plainAt(host, HP), secureAt(host, SP), 'the usual port'), plainAt(host, HP))
  await goTo(h, over(plainAt(host)))
  const f = await h.settled((p) => errorIn(p.url) || p.url === plainAt(host), 'the port of its own')
  assert.deepEqual([errorIn(f.url), httpTo(host, OP)], [{ kind: 'notice', about: plainAt(host), tried: secureAt(host) }, []])
  // so is an address typed without a scheme
  await goTo(h, `${host}:${OP}/typed`)
  await h.settled((p) => errorIn(p.url)?.about === `http://${host}:${OP}/typed`, 'the notice for the typed address')
  assert.deepEqual(httpTo(host, OP), [])
  await goTo(h, `http://${host}:${HP}/again`)
  await h.settled((p) => p.url === `http://${host}:${HP}/again` && p.title === 'plain again', 'the usual port again')
})

/** B1 and B3 in window w */
async function bothEnds(h, n, w = h.W) {
  const wrong = []
  const see = (p) => p.catch((e) => wrong.push(e.message))
  const [to, shut, bounce] = ['to', 'shut', 'bounce'].map((name) => `${name}${n}c.example.com`)
  await h.open(home('b' + n), w)
  await goTo(h, over(plainAt(to)), w)
  await see(cameSecure(h, to, secureAt(to), 'https works', w))
  await goTo(h, over(plainAt(shut)), w)
  await see(onNotice(h, shut, plainAt(shut), secureAt(shut), 'https fails', w))
  await goTo(h, `https://${bounce}:${OP}/x`, w)
  await see(onNotice(h, bounce, plainAt(bounce), secureAt(bounce), 'https sends the tab back', w))
  return wrong
}
/** a site whose two ports send the tab to one another over http */
async function circle(h, host) {
  await goTo(h, `https://${host}:${OP}/x`)
  const f = await h.settled((p) => errorIn(p.url) || httpTo(host).length, 'the end of the circle', h.W, 20000)
  assert.deepEqual(httpTo(host), [], 'the circle: asked for over http')
  assert.equal(errorIn(f.url).kind, 'notice', f.url)
  assert.equal(new URL(f.url).searchParams.get('name'), 'ERR_REDIRECTED_TO_HTTP')
}

const noFilter = () => {
  process.env.SWYR_TEST_REQUESTS_FAIL = '1'
  return {}
}
async function filterFailed(h) {
  delete process.env.SWYR_TEST_REQUESTS_FAIL
  await h.open(home('no-filter'))
  const profile = (await h.t.state()).profiles.find((p) => !p.incognito)
  await until(() => h.ev(({ session }, p) => globalThis.__swyrRequestState?.(session.fromPartition(p)), profile.partition || `persist:profile-${profile.id}`).then((v) => v === 'failed'), 'the filter failed', 20000)
}

await part('B9', 'the same in a private window', (h) => h.inPrivate(async (P) => assert.deepEqual(await bothEnds(h, 9, P), [])))

await part('B10', 'the same while the request filter has failed to start', async (h) => {
  await filterFailed(h)
  assert.deepEqual(await bothEnds(h, 10), [])
  await circle(h, 'loop10.example.com')
}, noFilter)

await part('B11', 'a circle of redirects between two ports of a host ends in the notice', async (h) => {
  await h.open(home('b11'))
  await circle(h, 'loop11.example.com')
})

await part('B12', 'a download reached by such a redirect comes over https and leaves the page', async (h) => {
  const host = 'file12.example.com'
  await h.open(home('b12'))
  await goTo(h, over(plainAt(host)))
  await until(async () => (await h.t.state()).downloads.find((d) => JSON.stringify(d).includes('httpgap187'))?.state === 'completed', 'the download')
  assert.deepEqual(httpTo(host), [], 'asked for over http')
  assert.equal((await h.front()).url, home('b12'))
  assert.equal(await h.saved(), home('b12'), 'the address of the tab')
})

await part('B13', 'names of this machine, and all of them with the setting off, load over http with no try', async (h) => {
  await h.open(home('b13'))
  for (const host of ['localhost', '127.0.0.1']) {
    await goTo(h, over(plainAt(host)))
    await h.settled((p) => p.url === plainAt(host) && p.title === 'plain plain', host)
    assert.ok(!tlsTo(host, OP), host + ' was tried over https')
  }
  const log = await h.t.dispatch('httpsFirst.testLog')
  assert.ok(!log.some((e) => /localhost|127\.0\.0\.1/.test(e.url)), JSON.stringify(log))
  await h.t.dispatch('settings.set', { httpsFirst: false })
  await goTo(h, over(plainAt('off13.example.com')))
  await h.settled((p) => p.url === plainAt('off13.example.com') && p.title === 'plain plain', 'with the setting off')
  assert.ok(!tlsTo('off13.example.com', OP))
})

/** a host asked at its usual port sends the tab to an address with a user name on a port of its own */
async function withUser(h, n) {
  const wrong = []
  const see = (p) => p.catch((e) => wrong.push(e.message))
  const user = (host, port = OP) => `http://ann@${host}:${port}/plain`
  const [half, open, shut, usual] = ['half', 'open', 'shut', 'usual'].map((name) => `${name}${n}u.example.com`)
  const cameOver = async (host, label) => {
    const f = await h.settled((p) => p.title === 'secure plain' || errorIn(p.url) || httpTo(host).length, `${label}: the page`)
    assert.deepEqual([f.title, new URL(f.url).protocol, httpTo(host)], ['secure plain', 'https:', []], label)
  }
  await h.open(home('user' + n))
  // the host is being tried over https already: typed without a scheme
  await goTo(h, `${half}:${SP}/over?to=${encodeURIComponent(user(half))}`)
  await see(onNotice(h, half, user(half), secureAt(half), 'the same host, and https fails'))
  await goTo(h, `${open}:${SP}/over?to=${encodeURIComponent(user(open))}`)
  await see(cameOver(open, 'the same host, and https works'))
  await goTo(h, over(user(shut)))
  await see(onNotice(h, shut, user(shut), secureAt(shut), 'another host, and https fails'))
  await goTo(h, over(user(usual, HP), SP))
  await see(cameOver(usual, 'another host, at the usual port'))
  return wrong
}
/** a form sent by POST to https, which hands it on to http at a port of its own */
async function handsOn(h, n, want) {
  const wrong = []
  for (const [label, user] of [['plain', ''], ['with a user name', 'ann@']]) {
    const host = `send${n}${user ? 'u' : ''}.example.com`
    const page = `https://${FROM}:${OP}/form`
    await goTo(h, page)
    const { id } = await h.at(page)
    const action = `https://${FROM}:${OP}/hand?to=${encodeURIComponent(`http://${user}${host}:${OP}/send`)}`
    await h.run(id, `setTimeout(() => { const f = document.createElement('form'); f.method = 'post'; f.action = ${JSON.stringify(action)}; f.innerHTML = '<input name="word" value="kept">'; document.body.append(f); f.submit() }, 0)`)
    await until(() => sent.some((s) => s.host === host), 'the request after the form')
    await h.settled((p) => /^(secure|plain) send$/.test(p.title), 'the answer to the form')
    const got = sent.filter((s) => s.host === host)
    if (JSON.stringify(got) !== JSON.stringify([{ scheme: 'https', host, ...want }])) wrong.push(`${label}: ${JSON.stringify(got)}`)
  }
  return wrong
}
await part('B14', 'an address with a user name is tried over https too', async (h) => assert.deepEqual(await withUser(h, 14), []))

await part('B14f', 'the same while the request filter has failed to start', async (h) => {
  await filterFailed(h)
  assert.deepEqual(await withUser(h, '14f'), [])
}, noFilter)

await part('B15', 'the data of a form such a redirect hands on goes to the https address', async (h) => {
  await h.open(home('b15'))
  assert.deepEqual(await handsOn(h, 15, { method: 'POST', body: 'word=kept' }), [])
})

await part('B15f', 'while the request filter has failed to start that address is asked for without the data', async (h) => {
  await filterFailed(h)
  assert.deepEqual(await handsOn(h, '15f', { method: 'GET', body: '' }), [])
}, noFilter)

await part('B16', 'Reload on the notice of http at port 443 keeps that port', async (h) => {
  // (nothing answers at port 443 of this machine)
  const about = 'http://port16.example.com:443/plain'
  await h.open(home('b16'))
  await goTo(h, over(about))
  await h.settled((p) => errorIn(p.url)?.kind === 'notice', 'the notice')
  assert.equal(errorIn((await h.front()).url).about, about)
  await replaced(h, () => h.inWin(h.W, 'tab.reload'), 'Reload')
  const f = await h.settled((p) => errorIn(p.url), 'the notice after Reload')
  assert.deepEqual(errorIn(f.url), { kind: 'notice', about, tried: 'https://port16.example.com/plain' })
})

await part('B17', 'the notice does not show a user name or password of the address', async (h) => {
  const wrong = []
  const user = (host) => `http://ann17:word17@${host}:${OP}/plain`
  await h.open(home('b17'))
  // one host that is being tried over https at the time, and one that is not
  for (const [host, from] of [['half17.example.com', (to) => `half17.example.com:${SP}/over?to=${encodeURIComponent(to)}`], ['shut17.example.com', over]]) {
    await goTo(h, from(user(host)))
    const f = await onNotice(h, host, user(host), secureAt(host), host)
    const text = await h.run(f.id, `document.title + ' ' + document.body.innerText`)
    if (/ann17|word17/.test(text) || !text.includes(plainAt(host))) wrong.push(`${host}: ${text}`)
  }
  assert.deepEqual(wrong, [])
})

for (const s of servers) {
  s.close()
  s.closeAllConnections?.()
}
for (const res of held) res.destroy()
console.log(failed.length ? `httpgap187: failed ${failed.join(', ')}` : 'httpgap187: passed')
process.exitCode = failed.length ? 1 : 0
