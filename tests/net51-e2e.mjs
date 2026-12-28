// The content blocker's network side and the network checks (BUGS rows 1750 and up), in hidden launches with temporary
// profiles. Local servers on 127.0.0.1 only (the example names below are mapped to it); the filter lists are a few lines
// of text written here.
//   N1  a $csp rule of the lists adds its policy beside the site's own Content-Security-Policy headers, in a profile
//       window and in a private one
//   N4  turning blocking back on at a subdomain takes the entry off the allow list that covers it
//   N5  the allow list covers the service worker of an allowed site while only allowed pages show that site
//   L6  a refresh in which a filter list or the scriptlet file is answered with an error status keeps the previous copy
//       of that file and is due again; with no lists in hand but the built-in one, the lists that came are used and are due again
//   L7  the full lists load without a restart once there is a network, and are fetched again while the browser runs
//   L8  a fetch ends when the server of a list does not answer: with no lists in hand they come later; with
//       lists in hand that list keeps its previous copy and the lists are not marked as fresh, also when the answer stops
//       part way, and a later refresh works
//   L9  lists that came in part are fetched again also when their cache could not be written or its date not be set
//   N8  what was blocked on a tab is forgotten when the tab closes, N8b also for a favorite, which closing only unloads
//   N8c a pinned tab loaded in two windows: Site Settings of each window counts and lists what was blocked on its own page,
//       whatever the other window's page does, and after that window closed
//   N8d a link that becomes a download, one answered without a page, a load that is stopped and a move inside the page
//       leave the count and the list; a new page, an error page and a reload start them again, without what the page before
//       asked for in the meantime
//   N8e blocks that come from two pages of a pinned tab in turn add no listeners to them
//   N8f what a page asks for in its first lines is counted, on every one of many loads, in a profile window and a private one,
//       also when the blocker hears of it before it hears that the page is there
//   W9  the network sign-in row is checked again after a check that got no answer
//   W10 after a wake, tabs on a network error page are loaded again a second time, some seconds later
//   N11 offline, or with a name that does not resolve, an upgraded address shows the network error page, which loads
//       the address again when the network is back
//   N12 media counts as a site's own by registrable domain, not by the last two labels of its host
//   W22 an error answer of the check page brings no sign-in row, and the row goes when the Mac goes offline
//   W23 a tab restored at launch is watched for failures a network sign-in page causes
//   U1  a local file behind too many view-source: is refused wherever a local file is, and gives a page nothing
//   T1  a packaged app takes neither the test names nor the test certificate from its environment
//   E1  a scriptlet that failed before the page's scripts ran gets its later run, and one that worked does not run twice
// NET51_ONLY=N1,N3 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { isFile, refusedInput, webContentMayNavigate, webImageKind } from '../src/main/security/urlPolicy.ts'

watchdog('net51', 10)
const only = (process.env.NET51_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const wanted = (...ids) => !only.length || ids.some((id) => only.includes(id))
const failed = []
async function part(id, label, fn) {
  if (!wanted(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}
async function until(fn, ok, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await Promise.resolve(fn()).catch((err) => 'error: ' + err.message)
    if (ok(last)) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}; last: ${JSON.stringify(last)}`)
}

// ----- the servers: one answer for both schemes; `routes` holds what a part adds, by path
const dir = tmpDir('swyr-net51-')
const NAMES = ['example.com', 'example.org', 'example.net', 'shop.co.uk', 'other.co.uk']
const key = path.join(dir, 'site.key')
const crt = path.join(dir, 'site.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=example.com', '-addext', `subjectAltName=${NAMES.flatMap((n) => [`DNS:${n}`, `DNS:*.${n}`]).join(',')},DNS:localhost`], { stdio: 'ignore' })
const cert = fs.readFileSync(crt, 'utf8')
/** every request the servers got: "host path" */
const seen = []
const routes = new Map()
const answer = (req, res) => {
  const p = req.url.split('?')[0]
  seen.push(`${String(req.headers.host).replace(/:\d+$/, '')} ${req.url}`)
  const fn = routes.get(p)
  if (fn) return fn(req, res)
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${p.slice(1)}</title><p>A plain local test page.</p>`)
}
/** what the network check page answers: a status, or 'cut' for no answer; 200 says Success */
let probeAnswer = 200
let probes = 0
routes.set('/probe', (_req, res) => {
  probes++
  if (probeAnswer === 'cut') return res.destroy()
  res.writeHead(probeAnswer, probeAnswer === 302 ? { location: '/login' } : { 'content-type': 'text/html' })
  res.end(probeAnswer === 200 ? 'Success' : 'something else')
})
const plain = http.createServer(answer)
const secure = https.createServer({ key: fs.readFileSync(key, 'utf8'), cert }, answer)
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const HP = plain.address().port
const SP = secure.address().port
const PROBE = `http://127.0.0.1:${HP}/probe`
const site = (host, p = '/') => `https://${host}:${SP}${p}`
process.env.SWYR_TEST_HOST_RULES = NAMES.flatMap((n) => [n, `*.${n}`]).map((n) => `MAP ${n} 127.0.0.1`).join(',')
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')
process.env.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')
fs.writeFileSync(
  process.env.SWYR_ADBLOCK_FILTERS,
  [
    // N1: the list's policy allows inline scripts, which the pages' own policies do not
    "/n1-$csp=script-src 'self' 'unsafe-inline'; img-src 'none'",
    // N4, N5, N8 to N8f: an ad address
    '/n-ad.js',
    // N12: media
    '/n12-',
    // E1: two scriptlets
    'early.example.com##+js(n-works)',
    'early.example.com##+js(n-fails-first)',
  ].join('\n') + '\n'
)
process.env.SWYR_ADBLOCK_RESOURCES = path.join(dir, 'resources.json')
fs.writeFileSync(
  process.env.SWYR_ADBLOCK_RESOURCES,
  JSON.stringify({
    redirects: [],
    scriptlets: [
      { name: 'n-works.js', aliases: [], dependencies: [], body: 'function nWorks() { window.works = (window.works || 0) + 1 }' },
      { name: 'n-fails-first.js', aliases: [], dependencies: [], body: "function nFailsFirst() { window.tries = (window.tries || 0) + 1; if (window.tries === 1) throw new Error('too early') }" }
    ]
  })
)

let t
const inPage = (url, js) =>
  t.app.evaluate(({ webContents }, [u, code]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    return wc ? wc.executeJavaScript(code, false) : 'no page'
  }, [url, js])
/** how a page's own request for an address on its server ends */
const asked = (url, p) => inPage(url, `fetch(${JSON.stringify(p)}).then(() => 'reached', () => 'blocked')`)
const loaded = (url) => until(() => inPage(url, 'document.readyState'), (v) => v === 'complete', 'the page ' + url, 20000)
async function start(opts) {
  await t?.close()
  t = await launch(opts)
  await t.waitFor((s) => s.windows?.length === 1, 'window')
}
async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await loaded(url)
  return id
}
const signInRow = async () => (await t.dispatch('platform.state')).captivePortal
/** a profile window and a private one, by id */
async function bothWindows() {
  if (!(await t.state()).windows.some((w) => w.incognito)) await t.dispatch('window.newIncognito')
  const s = await t.waitFor((s) => s.windows.some((w) => w.incognito === true), 'private window')
  return { profile: s.windows.find((w) => !w.incognito).id, private: s.windows.find((w) => w.incognito).id }
}
async function openIn(windowId, url) {
  await t.app.evaluate((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
  await loaded(url)
}

try {
  await start()

  await part('N1', "a $csp rule never replaces the site's own policy", async () => {
    const body = (p) => `<!doctype html><title>start</title><script nonce="own">document.title += ' own'</script><script>document.title += ' injected'</script><img src="/pixel${p}">`
    const own = {
      '/n1-one': [['Content-Security-Policy', "script-src 'nonce-own'"]],
      // the stricter of the site's two policies comes second
      '/n1-two': [['Content-Security-Policy', "script-src 'self' 'unsafe-inline'"], ['content-security-policy', "script-src 'nonce-own'"]],
      // a byte that is not text in another directive of the same header
      '/n1-byte': [['Content-Security-Policy', "script-src 'nonce-own'; report-uri /\xff"]]
    }
    for (const [p, headers] of Object.entries(own))
      routes.set(p, (_req, res) => {
        res.writeHead(200, ['content-type', 'text/html', 'cache-control', 'no-store', ...headers.flat()])
        res.end(body(p))
      })
    const windows = await bothWindows()
    const got = {}
    for (const [kind, id] of Object.entries(windows))
      for (const p of Object.keys(own)) {
        const url = site('example.com', `${p}?${kind}`)
        await openIn(id, url)
        got[`${kind} ${p}`] = await inPage(url, 'document.title')
      }
    console.log('N1 measured', JSON.stringify(got))
    for (const [k, title] of Object.entries(got)) assert.equal(title, 'start own', `${k}: a script the site's own policy forbids ran, or its own script did not`)
    assert.deepEqual(seen.filter((r) => r.includes('/pixel/n1-')), [], "the list's own policy no longer applies: an image it forbids was asked for")
  })

  await part('N4', 'turning blocking back on at a subdomain of an allowed site blocks there again', async () => {
    const url = site('sub.example.com', '/n4')
    await t.dispatch('settings.set', { adblockAllow: ['example.com', 'example.org'] })
    await open(url)
    assert.equal(await asked(url, '/n-ad.js?n4-allowed'), 'reached')
    assert.equal(await t.dispatch('adblock.allowSite', { host: 'sub.example.com' }), false)
    assert.equal(await asked(url, '/n-ad.js?n4'), 'blocked', 'the site is still allowed')
    assert.deepEqual((await t.state()).settings.adblockAllow, ['example.org'], 'another entry stays')
    await t.dispatch('settings.set', { adblockAllow: [] })
  })

  await part('N5', "an allowed site's service worker is not blocked, unless a page that is not allowed frames the site", async () => {
    routes.set('/n5-sw.js', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(`self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('message', (e) => fetch('/n-ad.js?' + e.data).then(() => 'reached', () => 'blocked').then((v) => e.ports[0].postMessage(v)))`)
    })
    // http on this machine: a worker needs a secure address, and the test certificate is not enough for one
    const own = `http://127.0.0.1:${HP}/n5`
    const outer = `http://localhost:${HP}/n5-outer`
    routes.set('/n5-outer', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(`<!doctype html><title>outer</title><iframe src="${own}"></iframe>`)
    })
    const viaWorker = (tag) => `navigator.serviceWorker.register('/n5-sw.js').then(() => navigator.serviceWorker.ready).then((r) => new Promise((done) => { const c = new MessageChannel(); c.port1.onmessage = (e) => done(e.data); r.active.postMessage(${JSON.stringify(tag)}, [c.port2]) }))`
    const inFrame = (tag) =>
      t.app.evaluate(({ webContents }, [u, f, code]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).mainFrame.framesInSubtree.find((x) => x.url === f).executeJavaScript(code), [outer, own, viaWorker(tag)])
    const windows = await bothWindows()
    const got = {}
    await openIn(windows.private, own + '?private')
    const id = await t.dispatch('tab.new', { url: own })
    await loaded(own)
    for (const [kind, url] of [['profile', own], ['private', own + '?private']]) {
      await t.dispatch('settings.set', { adblockAllow: [] })
      got[kind + ' not allowed'] = await inPage(url, viaWorker(kind + '-1'))
      await t.dispatch('settings.set', { adblockAllow: ['127.0.0.1'] })
      got[kind + ' allowed'] = await inPage(url, viaWorker(kind + '-2'))
    }
    const outerId = await open(outer)
    got.framed = await inFrame('framed')
    got['own tab while framed'] = await inPage(own, viaWorker('both'))
    await t.dispatch('tab.close', { id })
    await until(() => inPage(own, '1'), (v) => v === 'no page', 'the tab closed')
    got['framed alone'] = await inFrame('framed-alone')
    // many requests in a row look through the tabs few times: count the looks this class makes
    await t.dispatch('tab.new', { url: own })
    await loaded(own)
    await t.dispatch('tab.close', { id: outerId })
    await until(() => inPage(outer, '1'), (v) => v === 'no page', 'the framing tab closed')
    await until(() => inPage(own, viaWorker('again')), (v) => v === 'reached', 'the worker let through again')
    await t.app.evaluate(({ webContents }) => {
      const all = webContents.getAllWebContents.bind(webContents)
      globalThis.__looks = 0
      webContents.getAllWebContents = () => {
        if (/workerPage/.test(new Error().stack ?? '')) globalThis.__looks++
        return all()
      }
    })
    await sleep(1100)
    const t0 = Date.now()
    for (let i = 0; i < 40; i++) assert.equal(await inPage(own, viaWorker('many-' + i)), 'reached')
    const looks = await t.app.evaluate(() => globalThis.__looks)
    const most = Math.ceil((Date.now() - t0) / 1000) + 1
    console.log('N5 looks for 40 requests', looks, 'in', Date.now() - t0, 'ms')
    assert.ok(looks >= 1 && looks <= most, `${looks} looks through the tabs, at most ${most} expected`)
    // a page load ends the kept answer: with the clock of the app stopped, its age cannot
    const looksNow = () => t.app.evaluate(() => globalThis.__looks)
    await t.app.evaluate(() => {
      const at = Date.now()
      globalThis.__clock = Date.now
      Date.now = () => at
    })
    try {
      await inPage(own, viaWorker('kept'))
      const before = await looksNow()
      await inPage(own, viaWorker('kept-2'))
      assert.equal(await looksNow(), before, 'the answer was not kept')
      await open(outer)
      got['framed again'] = await inFrame('framed-again')
      assert.ok((await looksNow()) > before, 'no new look after a page load')
    } finally {
      await t.app.evaluate(() => void (Date.now = globalThis.__clock))
    }
    await t.dispatch('settings.set', { adblockAllow: [] })
    console.log('N5 measured', JSON.stringify(got))
    assert.deepEqual(got, {
      'profile not allowed': 'blocked',
      'profile allowed': 'reached',
      'private not allowed': 'blocked',
      'private allowed': 'reached',
      framed: 'blocked',
      'own tab while framed': 'blocked',
      'framed alone': 'blocked',
      'framed again': 'blocked'
    })
  })

  await part('N8', 'the blocked count and addresses of a closed tab are dropped', async () => {
    const windows = await bothWindows()
    for (const [kind, windowId] of Object.entries(windows)) {
      const url = site('example.net', `/n8?${kind}`)
      await openIn(windowId, url)
      const id = (await t.state()).items.find((i) => i.url === url).id
      assert.equal(await asked(url, `/n-ad.js?n8-${kind}`), 'blocked')
      await t.waitFor((s) => s.adblockStats?.perTab?.[id] === 1, 'the count of the tab')
      await t.app.evaluate((_e, [w, i]) => globalThis.__swyr.dispatchIn(w, 'tab.close', { id: i }), [windowId, id])
      await t.waitFor((s) => !s.items.some((i) => i.id === id), 'the tab closed')
      await t.waitFor((s) => !(id in (s.adblockStats?.perTab ?? {})), `the record of a closed tab in a ${kind} window to go`, 5000)
    }
  })

  await part('N8b', 'the record of a favorite goes when closing unloads it', async () => {
    const url = site('example.net', '/n8-favorite')
    const id = await open(url)
    await t.dispatch('tab.favorite', { id })
    assert.equal(await asked(url, '/n-ad.js?n8-favorite'), 'blocked')
    await t.waitFor((s) => s.adblockStats?.perTab?.[id] === 1, 'the count of the favorite')
    await t.dispatch('tab.close', { id })
    await until(() => inPage(url, '1'), (v) => v === 'no page', 'the favorite unloaded')
    const s = await t.waitFor((s) => !(id in (s.adblockStats?.perTab ?? {})), 'the record of the unloaded favorite to go', 5000)
    assert.ok(s.items.some((i) => i.id === id && i.section === 'favorites'), 'the favorite stays in the grid')
  })

  /** a page that asks for n ad addresses as it loads: /n8c-<name>-<n> */
  const adPage = (name, n) => {
    const p = `/n8c-${name}-${n}`
    routes.set(p, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      res.end(`<!doctype html><title>${name}</title>${Array.from({ length: n }, (_, i) => `<script src="/n-ad.js?${name}${i}"></script>`).join('')}<p>${name}</p>`)
    })
    return site('example.net', p)
  }
  const adsOf = (name, n) => Array.from({ length: n }, (_, i) => site('example.net', `/n-ad.js?${name}${i}`))
  const run = (w, command, payload = {}) => t.app.evaluate((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
  /** what Site Settings of a window says was blocked: the number, then the addresses */
  const blockedIn = async (w) => {
    const info = await run(w, 'siteSettings.info')
    return [info.blockedCount, ...info.blocked.flatMap((b) => b.urls)]
  }
  /** the numbers settle a moment after a load: wait for the ones expected, then compare, so that a failure names both */
  const shows = async (w, want, why) => {
    const expected = JSON.stringify([want.length, ...want])
    await until(() => blockedIn(w), (v) => JSON.stringify(v) === expected, why, 4000).catch(() => undefined)
    assert.deepEqual(await blockedIn(w), [want.length, ...want], why)
  }
  const follow = (wc, js) => t.app.evaluate(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c, false), [wc, js])
  const go = (wc, url) => follow(wc, `setTimeout(() => (location.href = ${JSON.stringify(url)}), 0); 1`)
  const settled = (wc, url) =>
    until(() => t.app.evaluate(({ webContents }, i) => (webContents.fromId(i).isLoading() ? 'loading' : webContents.fromId(i).getURL()), wc), (v) => v === url, 'the page ' + url)
  /** a pinned tab at this address in window A and in a new window B, each with a page of its own, by webContents id */
  async function pinnedInTwo(first) {
    const A = (await t.state()).windows.find((w) => !w.incognito).id
    const known = (await t.state()).windows.map((w) => w.id)
    const id = await run(A, 'tab.new', { url: first, section: 'pinned' })
    const pages = (url) => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).map((w) => w.id), url)
    const [a] = await until(() => pages(first), (v) => v.length === 1, 'the page of window A')
    await settled(a, first)
    await run(A, 'window.new')
    const fresh = (s) => s.windows.find((w) => !known.includes(w.id))
    const B = fresh(await t.waitFor(fresh, 'window B')).id
    await run(B, 'tab.activate', { id })
    const b = (await until(() => pages(first), (v) => v.length === 2, 'the page of window B')).find((x) => x !== a)
    await settled(b, first)
    const closeB = async () => {
      if (!(await t.state()).windows.some((w) => w.id === B)) return
      await run(B, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === B), 'window B to close')
    }
    const end = async () => {
      await closeB()
      await run(A, 'tab.close', { id })
    }
    return { A, B, a, b, id, closeB, end }
  }

  await part('N8c', 'each window counts what was blocked on its own page of a pinned tab', async () => {
    const one = adPage('one', 2)
    const two = adPage('two', 5)
    const p = await pinnedInTwo(one)
    try {
      await shows(p.A, adsOf('one', 2), 'window A once window B has the tab too')
      await shows(p.B, adsOf('one', 2), 'window B at the same address')
      await go(p.b, two)
      await settled(p.b, two)
      await shows(p.B, adsOf('two', 5), 'window B on another page')
      await shows(p.A, adsOf('one', 2), 'window A after window B went to another page')
      await run(p.B, 'tab.reload', { id: p.id })
      await sleep(300)
      await settled(p.b, two)
      await shows(p.B, adsOf('two', 5), 'window B after its reload')
      await shows(p.A, adsOf('one', 2), 'window A after the reload in window B')
      // the state a window is sent has its own page's number
      assert.equal((await run(p.A, 'platform.state')).adblockStats.perTab[p.id], 2)
      assert.equal((await run(p.B, 'platform.state')).adblockStats.perTab[p.id], 5)
      await p.closeB()
      await sleep(300)
      await shows(p.A, adsOf('one', 2), 'window A after window B closed')
    } finally {
      await p.end()
    }
  })

  await part('N8d', 'the count stays as long as the page does', async () => {
    const url = adPage('stay', 3)
    const next = adPage('next', 1)
    let asks = 0
    routes.set('/n8d-file', (_req, res) => {
      asks++
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="n8d.bin"' })
      res.end('a small file')
    })
    routes.set('/n8d-none', (_req, res) => {
      asks++
      res.writeHead(204).end()
    })
    // no answer until the load is stopped
    routes.set('/n8d-slow', () => void asks++)
    const A = (await t.state()).windows.find((w) => !w.incognito).id
    const id = await run(A, 'tab.new', { url })
    await loaded(url)
    const wc = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).id, url)
    await shows(A, adsOf('stay', 3), 'at the start')
    const wrong = []
    for (const [what, p] of [['a download', '/n8d-file'], ['an answer without a page', '/n8d-none'], ['a stopped load', '/n8d-slow']]) {
      const n = asks
      await go(wc, site('example.net', p))
      await until(() => asks, (v) => v > n, what + ' to be asked for')
      if (p === '/n8d-file') await t.waitFor((s) => s.downloads.some((d) => d.url === site('example.net', p) && d.state === 'completed'), 'the download')
      if (p === '/n8d-slow') await run(A, 'tab.stop')
      await settled(wc, url)
      await sleep(300)
      const now = await blockedIn(A)
      if (JSON.stringify(now) !== JSON.stringify([3, ...adsOf('stay', 3)])) wrong.push(`${what}: ${JSON.stringify(now)}`)
      // the next step starts from a page with its count
      await run(A, 'tab.reload', { id })
      await sleep(300)
      await settled(wc, url)
      await shows(A, adsOf('stay', 3), 'after a reload')
    }
    assert.deepEqual(wrong, [], 'the page stayed, its count or list did not')
    await follow(wc, "history.pushState({}, '', '#part'); 1")
    await settled(wc, url + '#part')
    await shows(A, adsOf('stay', 3), 'after a move inside the page')
    await go(wc, next)
    await settled(wc, next)
    await shows(A, adsOf('next', 1), 'on the next page')
    // what the page asks for while the next one is on its way is not the next one's
    let release
    const late = adPage('late', 2)
    const lateAnswer = routes.get('/n8c-late-2')
    routes.set('/n8c-late-2', (req, res) => void (release = () => lateAnswer(req, res)))
    await go(wc, late)
    await until(() => Boolean(release), Boolean, 'the late page to be asked for')
    // (asked in the frame: webContents.executeJavaScript would wait for the load to end)
    const meanwhile = t.app.evaluate(({ webContents }, i) => webContents.fromId(i).mainFrame.executeJavaScript("fetch('/n-ad.js?meanwhile').then(() => 'reached', () => 'blocked')"), wc)
    assert.equal(await Promise.race([meanwhile, sleep(10000).then(() => 'no answer')]), 'blocked')
    await shows(A, [...adsOf('next', 1), site('example.net', '/n-ad.js?meanwhile')], 'while the next page is on its way')
    release()
    await settled(wc, late)
    await shows(A, adsOf('late', 2), 'on the page that came late')
    // a port nothing listens on: the error page takes the place of the page
    await go(wc, 'http://127.0.0.1:9/')
    await until(() => t.app.evaluate(({ webContents }, i) => webContents.fromId(i).getURL(), wc), (v) => v.startsWith('swyr://error'), 'the error page')
    await shows(A, [], 'on an error page')
    await run(A, 'tab.close', { id })
  })

  await part('N8e', 'blocks from two pages in turn add no listeners', async () => {
    const url = adPage('turn', 1)
    const p = await pinnedInTwo(url)
    try {
      await shows(p.B, adsOf('turn', 1), 'window B')
      await t.app.evaluate(() => {
        globalThis.__n8warnings = []
        globalThis.__n8listen = (w) => void globalThis.__n8warnings.push(String(w))
        process.on('warning', globalThis.__n8listen)
      })
      const listeners = () => t.app.evaluate(({ webContents }, ids) => ids.map((i) => webContents.fromId(i).listenerCount('destroyed')), [p.a, p.b])
      const ask = async (from, to) => {
        for (let i = from; i < to; i++) assert.equal(await follow(i % 2 ? p.b : p.a, `fetch('/n-ad.js?turn-${i}').then(() => 'reached', () => 'blocked')`), 'blocked')
      }
      const before = await listeners()
      await ask(0, 12)
      const after = await listeners()
      // far past the limit of 40 listeners each page has
      await ask(12, 100)
      await sleep(200)
      const warnings = await t.app.evaluate(() => {
        process.off('warning', globalThis.__n8listen)
        return globalThis.__n8warnings.filter((w) => /MaxListeners/.test(w))
      })
      console.log('N8e measured', JSON.stringify({ before, after, warnings }))
      assert.deepEqual({ after, warnings }, { after: before, warnings: [] })
      assert.equal((await blockedIn(p.A))[0], 51)
      assert.equal((await blockedIn(p.B))[0], 51)
    } finally {
      await p.end()
    }
  })

  await part('N8f', 'what a page asks for in its first lines is counted on every load', async () => {
    const windows = await bothWindows()
    for (const [kind, w] of Object.entries(windows)) {
      const url = adPage(kind, 8)
      const id = await run(w, 'tab.new', { url })
      await loaded(url)
      const wc = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL() === u).id, url)
      for (let i = 0; i < 25; i++) {
        await shows(w, adsOf(kind, 8), `load ${i} in the ${kind} window`)
        // now and then the first requests come before the commit is told: here it is told late from load 10 on
        if (i === 10)
          await t.app.evaluate(({ webContents }, id) => {
            const c = webContents.fromId(id)
            const emit = c.emit
            c.emit = function (name, ...a) {
              if (name !== 'did-frame-navigate') return emit.call(this, name, ...a)
              setTimeout(() => !c.isDestroyed() && emit.call(c, name, ...a), 150)
              return true
            }
          }, wc)
        const loadedAt = await follow(wc, 'performance.timeOrigin')
        await run(w, 'tab.reload', { id })
        await until(() => follow(wc, "document.readyState === 'complete' ? performance.timeOrigin : 0"), (v) => v > loadedAt, 'the reload')
      }
      await run(w, 'tab.close', { id })
    }
  })

  await part('N12', "media of another site under the same public suffix is blocked, a site's own is not", async () => {
    const url = site('www.shop.co.uk', '/n12')
    await open(url)
    const media = (src) => inPage(url, `new Promise((done) => { const a = new Audio(); a.onerror = () => done('ended'); a.src = ${JSON.stringify(src)}; a.load() })`)
    await media(site('media.shop.co.uk', '/n12-own.mp3'))
    await media(site('ads.other.co.uk', '/n12-other.mp3'))
    const hosts = seen.filter((r) => r.includes('/n12-')).map((r) => r.split(' ')[0])
    assert.ok(hosts.includes('media.shop.co.uk'), "the site's own media was blocked")
    assert.ok(!hosts.includes('ads.other.co.uk'), "another site's media was let through as the site's own")
  })

  await part('E1', 'only a scriptlet that failed early is run again later', async () => {
    const url = site('early.example.com', '/e1')
    await open(url)
    await sleep(1500)
    assert.deepEqual(await inPage(url, '({ works: window.works, tries: window.tries })'), { works: 1, tries: 2 })
  })

  await part('U1', 'a local file behind view-source: gets nowhere it did not before', async () => {
    const FILE = 'file:///tmp/u1.txt'
    const behind = (n, url) => 'view-source:'.repeat(n) + url
    for (let n = 0; n <= 4; n++) {
      assert.equal(isFile(behind(n, FILE)), true, `${n} in front`)
      assert.equal(isFile(behind(n, 'https://example.com/')), false, `${n} in front`)
      assert.ok(refusedInput(behind(n, FILE), true))
      assert.equal(webContentMayNavigate(FILE, behind(n, FILE)), true)
    }
    assert.equal(isFile(' View-Source:\tview-source:FILE:///tmp/u1.txt'), true)
    const items = async () => (await t.state()).items.length
    const n0 = await items()
    // past the limit, up to one that no recursion would get through
    for (const n of [5, 6, 50, 200000]) {
      const deep = behind(n, FILE)
      assert.ok(refusedInput(deep, true), `${n} from a page of swyr`)
      assert.ok(refusedInput(deep, false), `${n} from main`)
      assert.equal(webContentMayNavigate(deep, FILE), false, `${n} as the target`)
      assert.equal(webContentMayNavigate(FILE, deep), false, `${n} as the page`)
      assert.equal(webImageKind('file:///tmp/u1.png', deep), null, `${n} as the page of an image`)
      assert.ok(!(await t.dispatch('history.visit', { url: deep })), `${n} from the history page`)
    }
    assert.ok(!(await t.dispatch('history.visit', { url: behind(2, FILE) })), 'a file that is not in history')
    await sleep(300)
    assert.equal(await items(), n0, 'a tab was opened')
  })

  // (more parts in the first launch go above)
  /** a launch without the test filter file, whose list downloads are answered by a stand-in for net.fetch */
  async function startLists(mode, { check, userData, limit = 60000, fail = '' }) {
    const stand = path.join(dir, 'lists.cjs')
    fs.writeFileSync(
      stand,
      `const { net } = require('electron')
const RESOURCES = JSON.stringify({ redirects: [], scriptlets: [{ name: 'l-mark.js', aliases: [], dependencies: [], body: 'function lMark() { window.marked = true }' }] })
const g = (globalThis.__lists = { mode: process.env.NET51_LISTS, rounds: 0, fail: process.env.NET51_FAIL, failed: 0 })
// L9: setting the date of the lists' cache, or putting it in place, fails while told to
const files = require('node:fs').promises
for (const [name, at] of [['utimes', 0], ['rename', 1]]) {
  const own = files[name]
  files[name] = async (...a) => {
    if (g.fail !== name || !String(a[at]).endsWith('engine-ads-tracking.bin')) return own(...a)
    g.failed++
    throw Object.assign(new Error('read-only (test)'), { code: 'EROFS' })
  }
}
const ask = net.fetch.bind(net)
net.fetch = async (url, init) => {
  const name = String(url).split('/').pop()
  if (name === 'easylist.txt') g.rounds++
  // these two go over the network, to a server of this test: no answer at all, or one that stops part way
  if ((g.mode === 'stuck' || g.mode === 'cut') && name === 'easylist.txt') return ask('http://127.0.0.1:' + process.env.NET51_PORT + '/l8-' + g.mode, init)
  if (g.mode === 'offline') throw new Error('offline')
  if (name === 'easylist.txt' && typeof g.mode === 'number') return new Response('||example.net^', { status: g.mode })
  if (g.mode === 'all-404' && !name.endsWith('.json')) return new Response('404: Not Found', { status: 404 })
  if (g.mode === 'all-429' && !name.endsWith('.json')) return new Response('no', { status: 429 })
  // the error answer for the scriptlet file is a file that could be read as one, without any scriptlet
  if (name.endsWith('.json')) return g.mode === 'resources-404' ? new Response(JSON.stringify({ redirects: [], scriptlets: [] }), { status: 404 }) : new Response(RESOURCES)
  return new Response('/n-list-' + name.replace('.txt', '.js') + (name === 'serverlist.txt' ? '\\nexample.org##+js(l-mark)' : ''))
}
`
    )
    const { SWYR_ADBLOCK_FILTERS, SWYR_ADBLOCK_RESOURCES } = process.env
    delete process.env.SWYR_ADBLOCK_FILTERS
    delete process.env.SWYR_ADBLOCK_RESOURCES
    Object.assign(process.env, { NET51_LISTS: mode, SWYR_ADBLOCK_REFRESH_MS: '100', SWYR_ADBLOCK_CHECK_MS: String(check), SWYR_ADBLOCK_RETRY_MS: '100', SWYR_ADBLOCK_FILE_MS: String(limit), NET51_PORT: String(HP), NET51_FAIL: fail })
    if (/^\d+$/.test(mode)) fs.appendFileSync(stand, 'g.mode = Number(g.mode)\n')
    try {
      await start({ userData, require: [stand] })
    } finally {
      Object.assign(process.env, { SWYR_ADBLOCK_FILTERS, SWYR_ADBLOCK_RESOURCES })
      for (const k of ['NET51_LISTS', 'SWYR_ADBLOCK_REFRESH_MS', 'SWYR_ADBLOCK_CHECK_MS', 'SWYR_ADBLOCK_RETRY_MS', 'SWYR_ADBLOCK_FILE_MS', 'NET51_PORT', 'NET51_FAIL']) delete process.env[k]
    }
  }
  const setLists = (mode) => t.app.evaluate((_e, m) => void (globalThis.__lists.mode = m), mode)
  const rounds = () => t.app.evaluate(() => globalThis.__lists.rounds)
  const LISTED = site('example.org', '/lists')
  /** whether the rule of one list blocks */
  const has = async (list) => (await asked(LISTED, `/n-list-${list}.js`)) === 'blocked'
  const DAY = 24 * 3600 * 1000

  await part('L6', 'a list answered with an error does not take the place of a good one', async () => {
    const userData = tmpDir('swyr-net51-lists-')
    const cache = path.join(userData, 'adblock', 'engine-ads-tracking.bin')
    const age = () => (Date.now() - fs.statSync(cache).mtimeMs) / DAY
    const setAge = (days) => fs.utimesSync(cache, new Date(), new Date(Date.now() - days * DAY))
    /** the stand-in answers in another way from here on, once whole lists are in hand, so that no fetch is under way */
    const between = async (mode) => {
      await setLists('ok')
      setAge(40)
      await until(age, (v) => v < 1, 'a whole set of lists')
      await setLists(mode)
    }
    await startLists('429', { check: 100, userData })
    await open(LISTED)
    // nothing good in hand: the lists that came are used, and are due again at once
    await until(() => has('serverlist'), (v) => v === true, 'the lists that came')
    assert.equal(await has('easylist'), false)
    assert.ok(age() > 1000, 'a partial set of lists is kept as a fresh one')
    await setLists('ok')
    await until(() => has('easylist'), (v) => v === true, 'the missing list')
    assert.ok(age() < 1)
    // a week later: an error answer keeps the good lists
    for (const status of [429, 500, 404]) {
      await setLists(status)
      const n = await rounds()
      setAge(8)
      await until(rounds, (v) => v > n, 'a fetch of the lists')
      await sleep(1000)
      assert.equal(await has('easylist'), true, `the list was lost to an answer with ${status}`)
      assert.ok(age() > 7, `an answer with ${status} counted as a refresh`)
    }
    // the same with lists in hand that are over a month old, and when all lists are gone while the scriptlets come
    for (const mode of [500, 404, 'all-404']) {
      await setLists(mode)
      const n = await rounds()
      setAge(40)
      await until(rounds, (v) => v > n, 'a fetch of the lists')
      await sleep(1000)
      for (const list of ['easylist', 'serverlist']) assert.equal(await has(list), true, `${list} was lost to ${mode}`)
      assert.ok(age() > 39, `${mode} counted as a refresh`)
    }
    // the lists come but the scriptlets do not: the scriptlets are still there, and the lists stay due
    const marked = async (tag) => {
      const url = `${LISTED}?${tag}`
      await open(url)
      return inPage(url, 'window.marked === true')
    }
    assert.equal(await marked('before'), true, 'the scriptlet of the lists in hand')
    await between('resources-404')
    setAge(40)
    const k = await rounds()
    await until(rounds, (v) => v > k, 'a fetch of the lists')
    await sleep(1000)
    assert.equal(await marked('after'), true, 'the scriptlets were lost')
    assert.ok(age() > 39, 'lists without scriptlets counted as a refresh')
    // every list answered with an error, the scriptlet file not: the lists' rules are still there, and the lists stay due
    await between('all-429')
    setAge(40)
    const m = await rounds()
    await until(rounds, (v) => v > m, 'a fetch of the lists')
    await sleep(1000)
    assert.equal(await has('serverlist'), true)
    assert.ok(age() > 39)
    // nothing in hand and every list answered with an error: the built-in list is not kept as a set of lists, and the
    // next look tries again
    const fresh = tmpDir('swyr-net51-lists-')
    const made = path.join(fresh, 'adblock', 'engine-ads-tracking.bin')
    await startLists('all-404', { check: 1000, userData: fresh })
    await open(LISTED)
    await until(rounds, (v) => v >= 3, 'the first tries')
    assert.equal(fs.existsSync(made), false, 'the built-in list was kept as if the lists had come')
    assert.equal(await has('serverlist'), false)
    await setLists('ok')
    await until(() => has('serverlist'), (v) => v === true, 'the lists once they are there')
    assert.ok(Date.now() - fs.statSync(made).mtimeMs < DAY)
  })

  await part('L7', 'the full lists come without a restart', async () => {
    // the network coming back
    await startLists('offline', { check: 3600000, userData: tmpDir('swyr-net51-lists-') })
    await open(LISTED)
    await until(rounds, (v) => v >= 4, 'the tries at launch')
    await sleep(500)
    assert.equal(await has('easylist'), false)
    await setLists('ok')
    await sleep(1500)
    assert.equal(await has('easylist'), false, 'the lists came before the network was back')
    await t.dispatch('network.captiveCheck', { networkChanged: true })
    await until(() => has('easylist'), (v) => v === true, 'the lists after the network came back')
    // no such event: the regular look at the lists
    await startLists('offline', { check: 500, userData: tmpDir('swyr-net51-lists-') })
    await open(LISTED)
    await until(rounds, (v) => v >= 4, 'the tries at launch')
    await setLists('ok')
    await until(() => has('easylist'), (v) => v === true, 'the lists from the regular look')
  })

  await part('L8', 'a list that never comes whole does not hold up the next fetch', async () => {
    const userData = tmpDir('swyr-net51-lists-')
    const cache = path.join(userData, 'adblock', 'engine-ads-tracking.bin')
    const age = () => (Date.now() - fs.statSync(cache).mtimeMs) / DAY
    const gone = { stuck: 0, cut: 0 }
    routes.set('/l8-stuck', (_req, res) => void res.on('close', () => gone.stuck++))
    routes.set('/l8-cut', (_req, res) => {
      res.on('close', () => gone.cut++)
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('/n-list-part.js\n')
    })
    // nothing in hand: the first fetch ends too, and a later look gets the lists
    await startLists('stuck', { check: 100, userData, limit: 1500 })
    await open(LISTED)
    await until(() => gone.stuck, (v) => v >= 1, 'the end of the first request')
    assert.equal(fs.existsSync(cache), false)
    await setLists('ok')
    await until(() => has('easylist'), (v) => v === true, 'the lists after a first fetch without an answer')
    // lists in hand: the list that does not come whole is still there, they are not marked fresh, and are fetched again
    for (const mode of ['stuck', 'cut']) {
      await setLists(mode)
      const [n, ended] = [await rounds(), gone[mode]]
      fs.utimesSync(cache, new Date(), new Date(Date.now() - 40 * DAY))
      await until(rounds, (v) => v > n, 'a fetch of the lists')
      await until(() => gone[mode], (v) => v > ended, 'the end of the request: ' + mode)
      await sleep(1000)
      assert.equal(await has('easylist'), true, 'the list was lost: ' + mode)
      assert.equal(await has('part'), false, 'part of a list was used')
      assert.ok(age() > 39, mode + ' counted as a refresh')
      await setLists('ok')
      await until(age, (v) => v < 1, 'a refresh after ' + mode)
    }
  })

  await part('L9', 'a first fetch without one list is due again also when its cache cannot say so', async () => {
    for (const fail of ['utimes', 'rename']) {
      const userData = tmpDir('swyr-net51-lists-')
      const cache = path.join(userData, 'adblock', 'engine-ads-tracking.bin')
      await startLists('404', { check: 100, userData, fail })
      await open(LISTED)
      await until(() => has('serverlist'), (v) => v === true, 'the lists that came')
      assert.equal(await has('easylist'), false)
      assert.ok((await t.app.evaluate(() => globalThis.__lists.failed)) > 0, 'precondition: the write failed: ' + fail)
      if (fail === 'utimes') assert.ok(Date.now() - fs.statSync(cache).mtimeMs < DAY, 'precondition: the cache is dated as fresh')
      else assert.equal(fs.existsSync(cache), false, 'precondition: no cache')
      await t.app.evaluate(() => void (globalThis.__lists.fail = ''))
      await setLists('ok')
      await until(() => has('easylist'), (v) => v === true, 'the missing list after ' + fail, 15000)
      // whole now: nothing more is fetched
      await sleep(1000)
      const n = await rounds()
      await sleep(3500)
      assert.equal(await rounds(), n, 'the whole lists were fetched again')
      assert.ok(Date.now() - fs.statSync(cache).mtimeMs < DAY)
    }
  })

  // W9 and W22 wait for the app's own times: a look every 15 s at whether the Mac is online, and one every 20 s for a
  // sign-in page. The limits are close above these, so longer times fail
  assert.equal(process.env.SWYR_TEST_NETWORK_LOOKS_MS, undefined)
  if (wanted('W9', 'W22')) {
    await start()
    // when the app asked whether the Mac is online, noted from here to the end of W22, and what it is told
    await t.app.evaluate(({ net }) => {
      const real = net.isOnline
      const g = (globalThis.__online = { at: [], off: false })
      net.isOnline = () => (g.at.push(Date.now()), g.off ? false : real.call(net))
    })
  }

  await part('W9', 'the sign-in row goes once signed in, also after a check without an answer', async () => {
    probeAnswer = 302
    assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: PROBE }), 'portal')
    probeAnswer = 'cut'
    const n = probes
    const found = Date.now()
    await until(() => probes, (v) => v > n, 'the first check again (20 s)', 25000)
    assert.ok(Date.now() - found > 18000, `the first check again came after ${Date.now() - found} ms, not after 20 s`)
    probeAnswer = 200
    await until(signInRow, (v) => v === null, 'the row to go (20 s more)', 25000)
  })

  await part('W22', 'no sign-in row for an error answer or without a network', async () => {
    // no row of W9 is left, should that have failed
    probeAnswer = 200
    assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: PROBE }), 'open')
    for (const [status, says] of [[503, 'unknown'], [404, 'unknown'], [204, 'unknown'], [511, 'portal'], [200, 'open'], [302, 'portal']]) {
      probeAnswer = status
      assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: PROBE }), says, `an answer with ${status}`)
      if (says === 'open') assert.equal(await signInRow(), null)
      if (status === 503) assert.equal(await signInRow(), null, 'a row for an error answer')
    }
    assert.ok(await signInRow())
    probeAnswer = 'cut'
    await t.app.evaluate(() => void (globalThis.__online.off = true))
    try {
      await until(signInRow, (v) => v === null, 'the row to go offline (15 s)', 20000)
    } finally {
      await t.app.evaluate(() => void (globalThis.__online.off = false))
      probeAnswer = 200
    }
    // the look that found the Mac offline may have come soon by chance: the time between looks, over W9 and this part
    const looks = await t.app.evaluate(() => globalThis.__online.at)
    const gaps = looks.slice(1).map((at, i) => at - looks[i])
    console.log('W22 measured: between looks', gaps.join(', '), 'ms')
    if (wanted('W9')) assert.ok(gaps.length >= 2, `${looks.length} looks since the start of W9`)
    for (const ms of gaps) assert.ok(ms > 13000 && ms < 20000, `${ms} ms between two looks, not 15 s`)
  })

  // W10 is about the second try, not about when the app looks: a look every 2 s
  if (wanted('W10')) {
    process.env.SWYR_TEST_NETWORK_LOOKS_MS = '2000'
    try {
      await start()
    } finally {
      delete process.env.SWYR_TEST_NETWORK_LOOKS_MS
    }
  }

  await part('W10', 'a page that still failed right after a wake loads once the network works', async () => {
    const later = http.createServer(answer)
    await new Promise((r) => later.listen(0, '127.0.0.1', r))
    const { port } = later.address()
    await new Promise((r) => later.close(r))
    const url = `http://127.0.0.1:${port}/w10`
    await t.dispatch('tab.new', { url })
    const failures = () => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => w.getURL().startsWith('swyr://error') && new URL(w.getURL()).searchParams.get('url') === u).length, url)
    await until(failures, (n) => n === 1, 'the error page')
    await t.app.evaluate(({ powerMonitor }) => powerMonitor.emit('resume'))
    await sleep(1500)
    assert.equal(await failures(), 1, 'the load at the wake failed')
    await new Promise((r) => later.listen(port, '127.0.0.1', r))
    try {
      await until(() => inPage(url, 'document.title'), (v) => v === 'w10', 'the page', 25000)
    } finally {
      later.close()
      later.closeAllConnections()
    }
  })

  await part('N11', 'no network is a network error, not a missing secure connection', async () => {
    // a name that does not resolve: the app's own rules for test names map to this machine only
    const names = path.join(dir, 'names.cjs')
    fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', ${JSON.stringify('MAP missing.example.com ~NOTFOUND,' + process.env.SWYR_TEST_HOST_RULES)})\n`)
    const rules = process.env.SWYR_TEST_HOST_RULES
    delete process.env.SWYR_TEST_HOST_RULES
    try {
      await start({ require: [names] })
    } finally {
      process.env.SWYR_TEST_HOST_RULES = rules
    }
    const errorFor = async (httpUrl) => {
      const url = await until(
        () => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().map((w) => w.getURL()).find((x) => x.startsWith('swyr://error') && new URL(x).searchParams.get('url') === u) ?? '', httpUrl),
        Boolean,
        'an error page for ' + httpUrl
      )
      const q = new URL(url).searchParams
      return { code: Number(q.get('code')), notice: q.get('https') }
    }
    const missing = `http://missing.example.com:${HP}/n11`
    await t.dispatch('tab.new', { url: missing })
    assert.deepEqual(await errorFor(missing), { code: -105, notice: null })
    const id = await open(site('www.example.org', '/n11-first'))
    const tab = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, site('www.example.org', '/n11-first'))
    const offline = (on) =>
      t.app.evaluate(async ({ webContents }, [i, v]) => {
        const d = webContents.fromId(i).debugger
        if (!d.isAttached()) d.attach('1.3')
        await d.sendCommand('Network.enable')
        await d.sendCommand('Network.emulateNetworkConditions', { offline: v, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
        if (!v) d.detach()
      }, [tab, on])
    const there = `http://www.example.com:${HP}/n11`
    await offline(true)
    await t.dispatch('tab.navigate', { itemId: id, url: there })
    assert.deepEqual(await errorFor(there), { code: -106, notice: null })
    await offline(false)
    assert.deepEqual(seen.filter((r) => r.startsWith('www.example.com')), [])
    await t.dispatch('network.captiveCheck', { networkChanged: true })
    await loaded(site('www.example.com', '/n11'))
    assert.ok(!(await t.dispatch('httpsFirst.testLog')).some((e) => e.event === 'http'), 'an http page was loaded')
  })

  await part('W23', 'the failed load of a tab restored at launch runs the network check', async () => {
    const userData = tmpDir('swyr-net51-restore-')
    const url = `http://127.0.0.1:${HP}/w23`
    await start({ userData })
    await open(url)
    await sleep(1500)
    probeAnswer = 200
    let failedLoads = 0
    // well after the check every launch makes, the connection is reset
    routes.set('/w23', (req) => void setTimeout(() => (failedLoads++, req.socket.resetAndDestroy()), 2000))
    process.env.SWYR_CAPTIVE_PROBE_URL = PROBE
    const n = probes
    try {
      await start({ userData })
    } finally {
      delete process.env.SWYR_CAPTIVE_PROBE_URL
    }
    await until(() => failedLoads, (v) => v > 0, 'the restored tab to load', 20000)
    await until(() => probes - n, (v) => v >= 2, 'a check after the failed load')
  })

  await part('T1', 'the test names and the test certificate do nothing in a packaged app', async () => {
    // localhost is this machine without any rule for names, so only the certificate decides here
    const url = site('localhost', '/t1')
    const rules = () => t.app.evaluate(({ app }) => app.commandLine.getSwitchValue('host-resolver-rules'))
    await start()
    await open(url)
    assert.equal(await rules(), process.env.SWYR_TEST_HOST_RULES)
    const packaged = path.join(dir, 'packaged.cjs')
    fs.writeFileSync(packaged, "Object.defineProperty(require('electron').app, 'isPackaged', { value: true })\n")
    await start({ require: [packaged] })
    assert.equal(await t.app.evaluate(({ app }) => app.isPackaged), true)
    assert.equal(await rules(), '')
    const n = seen.length
    await t.dispatch('tab.new', { url })
    const code = await until(
      () => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().map((w) => w.getURL()).filter((x) => x.startsWith('swyr://error')).map((x) => new URL(x).searchParams).find((q) => q.get('url') === u)?.get('code') ?? '', url),
      Boolean,
      'the certificate error page'
    )
    assert.equal(code, '-202')
    assert.deepEqual(seen.slice(n).filter((r) => r.includes('/t1')), [], 'the page was asked for')
  })

  // (parts with a launch of their own go above)
} finally {
  await t?.close().catch((err) => failed.push('close: ' + err.message))
  plain.close()
  secure.close()
  plain.closeAllConnections()
  secure.closeAllConnections()
}

if (failed.length) {
  console.log(`net51: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('net51: all passed')
