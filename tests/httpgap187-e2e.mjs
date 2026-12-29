// A site on a port of its own and the notice of a site without https. Hidden launches with a
// temporary profile; servers on this machine only, with made-up names (*.example.com) mapped to it.
//   A1  the network was away during the try: Retry on the error page tries https again; the notice comes when it fails
//   A2  the same with https that works by then: the page comes over https
//   A3  the load lathe makes when the network is back tries https again too: the notice, or the page over https
//   A4  A1 and A3 in a private window
//   A5  with the setting turned off meanwhile, Retry and that load ask for the http address; A6 the same after Continue
//       on a notice of that site in another tab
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
  return { key: fs.readFileSync(key, 'utf8'), cert, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64') }
}
const good = makeCert('good')
/** the app does not accept this one: the hosts named shut* have it */
const bad = makeCert('bad')

/** every request, and every connection that began with a TLS hello, as [scheme, host or '', address] */
const seen = []
const title = (res, text) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
  res.end(`<!doctype html><title>${text}</title><h1>${text}</h1>`)
}
const nameOf = (req) => String(req.headers.host).replace(/:\d+$/, '')
let HP = 0
const overHttps = (req, res) => {
  const u = new URL(req.url, 'https://x')
  seen.push(['https', nameOf(req), req.url])
  // /away, and any address of a host named bounce*: to http at the same host (the port that stands in for 80, or the
  // site's own); /over?to=: to that address
  const own = Number(new URL(`https://${req.headers.host}`).port) === OP
  if (u.pathname === '/away' || /^bounce/.test(nameOf(req))) return void res.writeHead(302, { location: `http://${nameOf(req)}:${own ? OP : HP}/plain`, ...(own ? { connection: 'close' } : {}) }).end()
  if (u.pathname === '/over') return void res.writeHead(302, { location: u.searchParams.get('to'), connection: 'close' }).end()
  title(res, 'secure ' + req.url.slice(1))
}
const overHttp = (req, res) => {
  seen.push(['http', nameOf(req), req.url])
  title(res, 'plain ' + req.url.slice(1))
}
const certFor = (name, cb) => cb(null, tls.createSecureContext(/^shut/.test(name) ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert }))
const make = () => ({ secure: https.createServer({ key: good.key, cert: good.cert, SNICallback: certFor }, overHttps), plain: http.createServer(overHttp) })
// the servers that stand in for ports 80 and 443
const usual = make()
// a site on a port of its own: one port that takes both, and counts the connections that speak https
const inner = make()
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
const home = (name) => `http://127.0.0.1:${HP}/${name}`
const httpTo = (host) => seen.filter(([s, h]) => s === 'http' && h === host).map(([, , at]) => at)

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
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1', ...options })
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

for (const s of servers) {
  s.close()
  s.closeAllConnections?.()
}
console.log(failed.length ? `httpgap187: failed ${failed.join(', ')}` : 'httpgap187: passed')
process.exitCode = failed.length ? 1 : 0
