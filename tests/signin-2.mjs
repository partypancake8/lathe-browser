// Sign-ins that last, second pass: hidden launches, local https servers on 127.0.0.1 with a certificate made at run
// time (public-looking names point there inside the test app only), temporary profiles, no real sites.
//   1  a session-only partitioned cookie (CHIPS) a third-party frame set comes back in its partition after a relaunch;
//      it is never sent outside that partition, and a private window's cookies are never kept
//   2  an extension's background service worker presents the same browser as its pages: the same Sec-CH-UA brand
//      list, platform and mobile hints, full version list and user agent on its requests, and navigator.userAgentData;
//      the client hint headers only on https (none on plain http)
//   3  what else could end a sign-in: (a) cookies set by responses to a service worker's requests (a site's own and an
//      extension's) and to a credentialed fetch in a third-party frame; (b) SameSite=None cookies across a redirect
//      chain over three sites with a form POST back to the app; (c) document.requestStorageAccess in an embedded frame;
//      (d) third-party cookies in regular and private windows. These record what swyr does (the run log) and check it
//   4  a dismissed app link prompt stays down through the page's own reloads and same-site navigations; the person's
//      Reload or another site lets it ask again
//   5  quitting: a quit asked for again within 10 s of a Stay goes ahead; a system log out or restart is not held up by
//      a page's question (not asked at all, or one already on screen is cut short); an unanswered question at an
//      ordinary quit waits for an answer with no time limit; an update restart's urgent mark does not outlive it
// SIGNIN2_ONLY=<n>[,...] runs only those items; every part runs even when an earlier one failed, and the run fails at
// the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('signin-2', 9)
const only = (process.env.SIGNIN2_ONLY || '').split(',').filter(Boolean)
const wants = (n) => !only.length || only.includes(String(n))
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0].match(/^\d+/)?.[0]
  if (only.length && !only.includes(id)) return
  console.log('signin-2:', name)
  try {
    await fn()
    console.log('signin-2: PASS', name)
  } catch (err) {
    console.log('signin-2: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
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
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`
const names = (header) => (header ?? '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')[0]).sort()
/** what the run found, for the record (item 3) */
const findings = {}

// ===================================================================================== 1, 2, 3: one profile, relaunched
if (wants(1) || wants(2) || wants(3)) {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-signin2-cert-'))
  const hosts = ['app.example.com', 'api.example.com', 'idp.example.org', 'broker.example.net']
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem'), '-days', '2', '-subj', `/CN=${hosts[0]}`, '-addext', `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(',')}`], { stdio: 'ignore' })
  const pem = fs.readFileSync(path.join(certDir, 'c.pem'), 'utf8')
  let SP = 0
  const U = (host, p) => `https://${host}:${SP}${p}`
  /** the last request per host and path: method, Cookie header, the identity headers */
  const seen = new Map()
  const cookieKey = crypto.randomBytes(32)
  const handler = (req, res) => {
    const u = new URL(req.url, 'https://x')
    const host = (req.headers.host ?? '').split(':')[0]
    const p = u.pathname
    const h = req.headers
    seen.set(`${host}${p}`, {
      method: req.method,
      cookie: h.cookie ?? '',
      ua: h['user-agent'] ?? '',
      ch: h['sec-ch-ua'] ?? null,
      full: h['sec-ch-ua-full-version-list'] ?? null,
      mobile: h['sec-ch-ua-mobile'] ?? null,
      platform: h['sec-ch-ua-platform'] ?? null
    })
    const send = (status, headers, body = '') => {
      res.writeHead(status, { 'cache-control': 'no-store', ...headers })
      res.end(body)
    }
    const html = (body, cookies = []) => send(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookies }, body)
    const cors = h.origin ? { 'access-control-allow-origin': h.origin, 'access-control-allow-credentials': 'true' } : { 'access-control-allow-origin': '*' }
    const frame = (src) => `<iframe id="f" src="${src}" style="position:fixed;left:0;top:0;width:400px;height:300px;border:0"></iframe>`
    // --- the app
    if (p === '/embed') return html(page('embed', frame(U('idp.example.org', u.searchParams.get('f') || '/frame-check'))))
    if (p === '/sw-page')
      return html(
        page(
          'sw page',
          `<script>
navigator.serviceWorker.register('/sw.js')
window.runSw = async (url) => {
  const reg = await navigator.serviceWorker.ready
  return new Promise((resolve) => {
    navigator.serviceWorker.addEventListener('message', (e) => resolve(e.data), { once: true })
    reg.active.postMessage(url)
  })
}
</script>`
        )
      )
    if (p === '/sw.js')
      return send(
        200,
        { 'content-type': 'text/javascript' },
        `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('message', (e) => e.waitUntil(fetch(e.data, { credentials: 'include', mode: 'cors' }).then((r) => r.text()).then((t) => e.source.postMessage(t), (err) => e.source.postMessage('error ' + err))))`
      )
    if (p === '/login')
      return send(302, { location: U('idp.example.org', '/authorize'), 'set-cookie': ['app_state=1; Path=/; Secure; HttpOnly; SameSite=None', 'app_lax=1; Path=/; Secure; SameSite=Lax'] })
    if (p === '/callback') return send(303, { location: '/home', 'set-cookie': ['app_sess=1; Path=/; Secure; HttpOnly; SameSite=Lax'] })
    if (p === '/sa') return html(page('storage access', frame(U('idp.example.org', '/sa-frame')) + `<script>window.__sa = {}; addEventListener('message', (e) => Object.assign(window.__sa, e.data))</script>`))
    // --- the sign-in provider
    if (p === '/frame-set') {
      const priv = u.searchParams.get('p') === '1'
      return html(
        page('frame set', `<script>fetch('/api-set?n=${priv ? 'fetchc_priv' : 'fetchc'}', { credentials: 'include' }).then(() => { document.title = 'frame done' })</script>`),
        priv
          ? ['chips_priv=1; Path=/; Secure; SameSite=None; Partitioned', 'tp_priv=1; Path=/; Secure; SameSite=None']
          : ['chips=1; Path=/; Secure; SameSite=None; Partitioned', 'tp_frame=1; Path=/; Secure; SameSite=None']
      )
    }
    if (p === '/api-set') return send(200, { 'content-type': 'text/plain', ...cors, 'set-cookie': [`${u.searchParams.get('n')}=1; Path=/; Secure; SameSite=None`] }, 'set')
    if (p === '/authorize') return send(302, { location: U('broker.example.net', '/hop') })
    if (p === '/consent')
      return html(
        page('consent', `<form id="f" method="post" action="${U('app.example.com', '/callback')}"><input name="code" value="abc"></form><script>document.getElementById('f').submit()</script>`),
        ['idp_sess=1; Path=/; Secure; HttpOnly; SameSite=None']
      )
    if (p === '/sa-frame')
      return html(
        page(
          'sa frame',
          `<div style="width:100vw;height:100vh" id="d">frame</div><script>
const post = (o) => parent.postMessage(o, '*')
document.hasStorageAccess().then((v) => post({ before: v }), (e) => post({ before: 'error ' + e.name }))
post({ cookieBefore: document.cookie.split(/;\\s*/).map((c) => c.split('=')[0]).sort().join(',') })
document.requestStorageAccess().then(() => post({ noGesture: 'resolved' }), (e) => post({ noGesture: 'rejected ' + e.name }))
document.getElementById('d').addEventListener('click', () => {
  document.requestStorageAccess().then(() => post({ gesture: 'resolved' }), (e) => post({ gesture: 'rejected ' + e.name })).then(() => document.hasStorageAccess()).then((v) => post({ after: v, cookie: document.cookie.split(/;\\s*/).map((c) => c.split('=')[0]).sort().join(',') }))
})
</script>`
        )
      )
    // --- the hop in the middle
    if (p === '/hop') return send(302, { location: U('idp.example.org', '/consent'), 'set-cookie': ['broker_s=1; Path=/; Secure; SameSite=None'] })
    if (p.startsWith('/id')) return send(200, { 'content-type': 'text/plain', ...cors, 'accept-ch': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version' }, 'ok')
    html(page(p))
  }
  const server = https.createServer({ key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: pem }, handler)
  // a site's own service worker registers only over a certificate the engine trusts by itself: that page is served
  // from http://localhost (a secure context)
  const plain = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  await new Promise((r) => plain.listen(0, '127.0.0.1', r))
  SP = server.address().port
  const SW_PAGE = `http://localhost:${plain.address().port}/sw-page`
  const saved = { ...process.env }
  process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1,MAP *.example.org 127.0.0.1,MAP *.example.net 127.0.0.1'
  process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64')
  process.env.SWYR_TEST_COOKIE_KEY = cookieKey.toString('hex')
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-signin2-'))
  const log = process.env.SWYR_TEST_LOG === '1'

  /** the saved copy of session-only cookies, decrypted with the test key */
  const readCopy = () => {
    for (const p of fs.readdirSync(path.join(userData, 'Partitions'))) {
      const file = path.join(userData, 'Partitions', p, 'swyr-session-cookies.bin')
      if (!fs.existsSync(file)) continue
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      const buf = Buffer.from(raw.data, 'base64')
      const d = crypto.createDecipheriv('aes-256-gcm', cookieKey, buf.subarray(0, 12))
      d.setAuthTag(buf.subarray(12, 28))
      return { mode: fs.statSync(file).mode & 0o777, list: JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')) }
    }
    return null
  }

  let t = await launch({ userData, log })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const pageJs = (url, js, ms = 10000) =>
    Promise.race([
      ev(({ webContents }, [u, code]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
        return wc ? wc.executeJavaScript(code, true) : '__gone__'
      }, [url, js]),
      sleep(ms).then(() => '__timeout__')
    ])
  const loaded = (url) =>
    until(
      () => ev(({ webContents }, u) => webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.getURL().startsWith(u) && !w.isLoading()), url).catch(() => false),
      (v) => v,
      'loaded ' + url,
      15000
    )
  async function open(url, windowId) {
    if (windowId === undefined) await t.dispatch('tab.new', { url })
    else await ev((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
    await loaded(url)
    await sleep(300)
  }
  const got = (host, p) => seen.get(`${host}${p}`)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const profile = s0.profiles.find((p) => !p.incognito)
    const partition = profile.partition || `persist:profile-${profile.id}`

    // ----- the stand-in extension: its page (outside a tab, as a side panel or popup is) and its service worker
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/signin-ext') })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'extension loaded: ' + JSON.stringify(ext))
    await ev(
      async ({ session, WebContentsView }, [part, id]) => {
        const v = new WebContentsView({ webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await v.webContents.loadURL(`chrome-extension://${id}/page.html`)
        globalThis.__signinExtPage = v
      },
      [partition, ext.id]
    )
    const inExt = (js) => Promise.race([ev((_e, j) => globalThis.__signinExtPage.webContents.executeJavaScript(j, true), js), sleep(10000).then(() => '__timeout__')])
    const viaWorker = (url) => inExt(`chrome.runtime.sendMessage({ kind: 'fetch', url: ${JSON.stringify(url)} })`)
    await sleep(800)

    await part('2 an extension\'s service worker sends the same browser identity as its pages', async () => {
      await inExt(`fetch(${JSON.stringify(U('api.example.com', '/id-page'))}).then((r) => r.text())`)
      const w = await viaWorker(U('api.example.com', '/id-worker'))
      await inExt(`fetch(${JSON.stringify(U('api.example.com', '/id-page2'))}).then((r) => r.text())`)
      const w2 = await viaWorker(U('api.example.com', '/id-worker2'))
      const pageBrands = await inExt(`(navigator.userAgentData?.brands ?? []).map((b) => b.brand)`)
      const fromPage = got('api.example.com', '/id-page')
      const fromWorker = got('api.example.com', '/id-worker')
      findings.identity = { fromPage, fromWorker, page2: got('api.example.com', '/id-page2'), worker2: got('api.example.com', '/id-worker2'), workerBrands: w?.brands, pageBrands }
      console.log('identity', JSON.stringify(findings.identity))
      assert.ok(w?.ok && w2?.ok, 'the worker fetch failed: ' + JSON.stringify(w))
      assert.match(fromPage?.ch ?? '', /"Google Chrome";v="\d+"/, 'the page names Google Chrome')
      assert.equal(fromWorker?.ch, fromPage?.ch, 'Sec-CH-UA from the worker differs from the page')
      assert.equal(got('api.example.com', '/id-worker2')?.ch, got('api.example.com', '/id-page2')?.ch, 'Sec-CH-UA differs on the second request')
      assert.equal(fromWorker?.platform, fromPage?.platform, 'Sec-CH-UA-Platform differs')
      assert.equal(fromWorker?.mobile, fromPage?.mobile, 'Sec-CH-UA-Mobile differs')
      assert.equal(got('api.example.com', '/id-worker2')?.full, got('api.example.com', '/id-page2')?.full, 'Sec-CH-UA-Full-Version-List differs')
      assert.equal(fromWorker?.ua, fromPage?.ua, 'the user agent differs')
      assert.deepEqual([...(w.brands ?? [])].sort(), [...pageBrands].sort(), 'navigator.userAgentData in the worker differs from the page')
    })

    await part('2 an extension\'s service worker sends client hints on https only, as its pages do', async () => {
      const plainUrl = SW_PAGE.replace('/sw-page', '/id-worker-plain')
      const r = await viaWorker(plainUrl)
      const r2 = await viaWorker(U('api.example.com', '/id-worker-secure'))
      assert.ok(r?.ok && r2?.ok, 'the worker fetches failed: ' + JSON.stringify({ r, r2 }))
      const plainSeen = got('localhost', '/id-worker-plain')
      const secureSeen = got('api.example.com', '/id-worker-secure')
      console.log('worker hints', JSON.stringify({ plain: plainSeen, secure: secureSeen }))
      assert.equal(plainSeen?.ch, null, 'the worker sent sec-ch-ua on plain http: ' + plainSeen?.ch)
      assert.equal(plainSeen?.platform, null, 'the worker sent sec-ch-ua-platform on plain http')
      assert.equal(plainSeen?.mobile, null, 'the worker sent sec-ch-ua-mobile on plain http')
      assert.equal(plainSeen?.ua, secureSeen?.ua, 'the user agent override is not on plain http requests')
      assert.match(secureSeen?.ch ?? '', /"Google Chrome";v="\d+"/, 'the worker sent no Chrome brand list on https')
      assert.ok(secureSeen?.platform && secureSeen?.mobile, 'the worker sent no platform or mobile hint on https')
    })

    // ----- sign-in cookies: a partitioned and an unpartitioned one in a third-party frame, a credentialed fetch there
    // and from the page, a site's own service worker, the extension's service worker
    await open(U('app.example.com', '/embed?f=' + encodeURIComponent('/frame-set?p=0')))
    await until(() => Promise.resolve(got('idp.example.org', '/api-set')), (v) => v, 'the frame fetch')
    await pageJs(U('app.example.com', '/embed'), `fetch(${JSON.stringify(U('idp.example.org', '/api-set?n=corsc'))}, { credentials: 'include', mode: 'cors' }).then((r) => r.text())`)
    await open(SW_PAGE)
    const swr = await pageJs(SW_PAGE, `runSw(${JSON.stringify(U('idp.example.org', '/api-set?n=websw'))})`)
    const swr2 = await pageJs(SW_PAGE, `runSw(${JSON.stringify(SW_PAGE.replace('/sw-page', '/api-set?n=websw_own'))})`)
    const extr = await viaWorker(U('idp.example.org', '/api-set?n=extsw'))
    console.log('service workers', JSON.stringify({ swr, swr2, ext: extr?.ok }))
    // the redirect chain over three sites, ending in a form POST back to the app
    await t.dispatch('tab.new', { url: U('app.example.com', '/login') })
    await until(() => Promise.resolve(got('app.example.com', '/home')), (v) => v, 'the sign-in chain reached /home', 15000)
    // the provider's own page, top level, in this run
    await open(U('idp.example.org', '/top-first'))
    // a private window: its cookies are never kept
    await t.dispatch('window.newIncognito')
    const sp = await t.waitFor((st) => st.windows.some((w) => w.incognito === true), 'private window')
    const privId = sp.windows.find((w) => w.incognito).id
    await open(U('app.example.com', '/embed?f=' + encodeURIComponent('/frame-set?p=1')), privId)
    await sleep(1500)
    await open(U('idp.example.org', '/top-private'), privId)
    // the storage access path in an embedded frame
    await open(U('app.example.com', '/sa'))
    await sleep(1200)
    const prompted0 = (await t.state()).windows.find((w) => !w.incognito)?.overlay?.kind ?? null
    await ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: 100, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 100, button: 'left', clickCount: 1 }]))
    await sleep(1500)
    const sa = await pageJs(U('app.example.com', '/sa'), 'window.__sa')
    const prompted = (await t.state()).windows.find((w) => !w.incognito)?.overlay?.kind ?? null
    findings.storageAccess = { ...sa, overlayBeforeClick: prompted0, overlayAfterClick: prompted }
    console.log('storage access', JSON.stringify(findings.storageAccess))
    await sleep(1500)

    findings.firstRun = {
      topLevelProvider: names(got('idp.example.org', '/top-first')?.cookie),
      privateTopLevelProvider: names(got('idp.example.org', '/top-private')?.cookie),
      callback: { method: got('app.example.com', '/callback')?.method, cookies: names(got('app.example.com', '/callback')?.cookie) },
      consent: names(got('idp.example.org', '/consent')?.cookie),
      home: names(got('app.example.com', '/home')?.cookie)
    }
    console.log('first run', JSON.stringify(findings.firstRun))

    await part('3a cookies set by responses to service worker requests and credentialed third-party fetches are kept and sent', async () => {
      const top = findings.firstRun.topLevelProvider
      for (const c of ['tp_frame', 'fetchc', 'corsc', 'websw', 'extsw', 'idp_sess']) assert.ok(top.includes(c), `${c} missing on the provider's own page: ${JSON.stringify(top)}`)
      assert.ok(!top.includes('chips'), 'the partitioned cookie was sent outside its partition')
      assert.equal(swr, 'set', 'the site\'s service worker fetch: ' + swr)
      assert.equal(swr2, 'set')
    })
    await part('3b SameSite=None cookies survive a redirect chain over three sites and are sent on the form POST back to the app', async () => {
      const cb = findings.firstRun.callback
      assert.equal(cb.method, 'POST')
      assert.ok(cb.cookies.includes('app_state'), 'the app\'s SameSite=None cookie was not sent on the cross-site POST: ' + JSON.stringify(cb))
      assert.ok(!cb.cookies.includes('app_lax'), 'a SameSite=Lax cookie went with a cross-site POST (Chrome does not send it)')
      assert.ok(findings.firstRun.consent.includes('broker_s') === false, 'the broker cookie leaked to the provider')
      assert.ok(findings.firstRun.home.includes('app_sess') && findings.firstRun.home.includes('app_lax'), 'the app\'s sign-in cookie after the POST: ' + JSON.stringify(findings.firstRun.home))
    })
    await part('3c document.requestStorageAccess in an embedded frame resolves without a prompt (third-party cookies are on)', async () => {
      const r = findings.storageAccess
      assert.equal(r.before, true, 'hasStorageAccess before asking: ' + JSON.stringify(r))
      assert.ok(r.noGesture === 'resolved' || r.gesture === 'resolved', JSON.stringify(r))
      assert.ok(r.gesture === undefined || r.gesture === 'resolved', JSON.stringify(r))
      assert.notEqual(r.overlayBeforeClick, 'permission', 'a permission prompt was shown')
      assert.notEqual(r.overlayAfterClick, 'permission', 'a permission prompt was shown')
      assert.ok(String(r.cookieBefore).includes('tp_frame'), 'the frame does not see its unpartitioned cookie: ' + JSON.stringify(r))
    })
    await part('3d third-party cookies are allowed in regular windows (as in Chrome by default) and kept within a private window', async () => {
      assert.ok(findings.firstRun.topLevelProvider.includes('tp_frame'))
      // inside the private window, its own third-party cookies work while it is open
      assert.ok(findings.firstRun.privateTopLevelProvider.includes('tp_priv'), JSON.stringify(findings.firstRun.privateTopLevelProvider))
      assert.ok(!findings.firstRun.privateTopLevelProvider.includes('tp_frame'), 'a regular window\'s cookie reached the private window')
    })
  } finally {
    await t.close()
  }

  const copy = readCopy()
  await part('1 the saved copy keeps the partitioned cookie with its partition, and nothing from the private window', async () => {
    assert.ok(copy, 'no saved copy')
    assert.equal(copy.mode, 0o600)
    const chips = copy.list.find((c) => c.name === 'chips')
    assert.ok(chips?.partitionKey?.topLevelSite, 'chips without a partition: ' + JSON.stringify(chips ? { ...chips, value: undefined } : null))
    const all = copy.list.map((c) => c.name)
    for (const n of ['chips_priv', 'tp_priv', 'fetchc_priv']) assert.ok(!all.includes(n), `${n} from the private window was saved`)
  })

  // a partitioned cookie whose partition is a plain http site (a copy written by an older build, or edited): never set
  // back. Added to the saved copy beside the real one, encrypted with the test key the way swyr writes it
  if (copy) {
    const chips = copy.list.find((c) => c.name === 'chips')
    if (chips?.partitionKey?.topLevelSite) {
      const list = [...copy.list, { ...chips, name: 'chips_http', partitionKey: { ...chips.partitionKey, topLevelSite: chips.partitionKey.topLevelSite.replace(/^https:/, 'http:') } }]
      for (const p of fs.readdirSync(path.join(userData, 'Partitions'))) {
        const file = path.join(userData, 'Partitions', p, 'swyr-session-cookies.bin')
        if (!fs.existsSync(file)) continue
        const iv = crypto.randomBytes(12)
        const c = crypto.createCipheriv('aes-256-gcm', cookieKey, iv)
        const body = Buffer.concat([c.update(JSON.stringify(list), 'utf8'), c.final()])
        fs.writeFileSync(file, JSON.stringify({ v: 1, mode: 'test', data: Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') }), { mode: 0o600 })
      }
    }
  }

  // ----- the relaunch with the same profile folder
  seen.clear()
  t = await launch({ userData, log })
  let closed = false
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window after relaunch')
    await sleep(500)
    await open(U('app.example.com', '/embed?f=' + encodeURIComponent('/frame-check')))
    await until(() => Promise.resolve(got('idp.example.org', '/frame-check')), (v) => v, 'the frame check')
    const inApp = names(got('idp.example.org', '/frame-check')?.cookie)
    seen.delete('idp.example.org/frame-check')
    await open(U('broker.example.net', '/embed?f=' + encodeURIComponent('/frame-check')))
    await until(() => Promise.resolve(got('idp.example.org', '/frame-check')), (v) => v, 'the frame check on another site')
    const inOther = names(got('idp.example.org', '/frame-check')?.cookie)
    await open(U('idp.example.org', '/top-after'))
    const top = names(got('idp.example.org', '/top-after')?.cookie)
    findings.relaunch = { inApp, inOther, top }
    console.log('after relaunch', JSON.stringify(findings.relaunch))
    await part('1 after a relaunch the third-party frame gets its session-only partitioned cookie back, in its partition only', async () => {
      assert.ok(inApp.includes('chips'), 'the partitioned cookie was not sent to the frame after the relaunch: ' + JSON.stringify(inApp))
      assert.ok(!inOther.includes('chips'), 'the partitioned cookie reached the same frame under another site: ' + JSON.stringify(inOther))
      assert.ok(!top.includes('chips'), 'the partitioned cookie was sent top level: ' + JSON.stringify(top))
      assert.ok(!inApp.includes('chips_priv') && !top.includes('tp_priv'), 'a private window\'s cookie came back')
    })
    await part('1 a saved partitioned cookie whose partition site is plain http is dropped on restore', async () => {
      const s1 = await t.state()
      const prof = s1.profiles.find((p) => !p.incognito)
      const live = await ev(
        async ({ session, WebContentsView }, part) => {
          const v = new WebContentsView({ webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true, javascript: false } })
          try {
            v.webContents.debugger.attach('1.3')
            const r = await v.webContents.debugger.sendCommand('Network.getAllCookies')
            return r.cookies.filter((c) => c.name === 'chips' || c.name === 'chips_http').map((c) => ({ name: c.name, partitionKey: c.partitionKey ?? null }))
          } finally {
            v.webContents.close()
          }
        },
        prof.partition || `persist:profile-${prof.id}`
      )
      console.log('partitioned cookies after relaunch', JSON.stringify(live))
      assert.ok(live.some((c) => c.name === 'chips'), 'the https-partitioned cookie did not come back (the check cannot tell)')
      assert.ok(!live.some((c) => c.name === 'chips_http'), 'a cookie partitioned under a plain http site was set back: ' + JSON.stringify(live))
    })
    await part('3a cookies from service worker requests and credentialed frame fetches come back after a relaunch', async () => {
      for (const c of ['tp_frame', 'fetchc', 'corsc', 'websw', 'extsw', 'idp_sess']) assert.ok(top.includes(c), `${c} missing after the relaunch: ${JSON.stringify(top)}`)
    })
  } finally {
    if (!closed) await t.close()
    server.close()
    plain.close()
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(certDir, { recursive: true, force: true })
    for (const k of ['SWYR_TEST_HOST_RULES', 'SWYR_TEST_TRUST_CERT', 'SWYR_TEST_COOKIE_KEY']) {
      if (k in saved) process.env[k] = saved[k]
      else delete process.env[k]
    }
  }
}

// ===================================================================================== 4 app link prompts
if (wants(4)) {
  const handler = (req, res) => {
    const p = new URL(req.url, 'http://x').pathname
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    if (p.startsWith('/applink')) return res.end(page('app link', `<a id="l" href="x-swyr-test-app:launch?from=click" style="display:block;width:100vw;height:100vh">open the app</a>`))
    res.end(page(p))
  }
  const server = http.createServer(handler)
  const server2 = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  await new Promise((r) => server2.listen(0, '127.0.0.1', r))
  const A = (p) => `http://localhost:${server.address().port}${p}`
  const C = (p) => `http://127.0.0.1:${server2.address().port}${p}`
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const win = (s) => s.windows[0]
  const prompt = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
  const tabJs = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
  const click = () => ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: 100, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 100, button: 'left', clickCount: 1 }]))
  const fresh = (path) => until(() => tabJs(`window.__mark === undefined && location.pathname + location.search`).catch(() => null), (v) => v === path, 'the new document ' + path)
  const asks = async (label) => {
    await tabJs(`location.href = 'x-swyr-test-app:launch?from=${label}'; 1`)
    const s = await t.waitFor((st) => prompt(st), 'prompt ' + label, 2500).catch(() => null)
    return Boolean(s && prompt(s))
  }
  const dismiss = async () => {
    await t.dispatch('overlay.close')
    await t.waitFor((s) => !prompt(s), 'dismissed', 4000)
  }
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await part('4 a dismissed app link prompt stays down through the page\'s own reloads and same-site navigations', async () => {
      const id = await t.dispatch('tab.new', { url: A('/applink') })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'app link', 'the page')
      await sleep(900)
      assert.ok(await asks('one'), 'the first prompt')
      await dismiss()
      // once dismissed: the page reloads itself and asks again without a click
      await tabJs(`window.__mark = 1; location.reload(); 1`)
      await fresh('/applink')
      await sleep(400)
      assert.equal(await asks('after-self-reload'), false, 'the page reloading itself brought the dismissed prompt back without a click')
      // a click may ask again; dismissed a second time
      await click()
      await t.waitFor((s) => prompt(s), 'the prompt after a click', 5000)
      await dismiss()
      // the page goes elsewhere on its own site and the person clicks: still down (two dismissals)
      await tabJs(`window.__mark = 1; location.href = '/applink?again'; 1`)
      await fresh('/applink?again')
      await sleep(400)
      await click()
      await sleep(1500)
      assert.equal(prompt(await t.state()), null, 'a same-site navigation by the page cleared two dismissals')
      // swyr's own Reload (the person) lets it ask again
      await t.dispatch('tab.reload')
      await fresh('/applink?again')
      await sleep(400)
      assert.ok(await asks('after-person-reload'), 'no prompt after the person reloaded the tab')
      await dismiss()
      // dismissed again, then the page goes to another site: that site may ask
      await click()
      await t.waitFor((s) => prompt(s), 'the prompt after a click', 5000)
      await dismiss()
      await tabJs(`window.__mark = 1; location.href = ${JSON.stringify(C('/applink'))}; 1`)
      await fresh('/applink')
      await sleep(400)
      assert.ok(await asks('other-site'), 'no prompt on another site after the page left the dismissed one')
      await dismiss()
      assert.deepEqual(await ev(() => globalThis.__swyr.appLinks()), [], 'nothing was handed off')
    })
  } finally {
    await t.close()
    server.close()
    server2.close()
  }
}

// ===================================================================================== 5 quitting
if (wants(5)) {
  await part('5 unit: a quit again within 10 s of a Stay goes ahead; an urgent quit is not asked or cuts a question short', async () => {
    const Q = await import('../src/main/util/QuitGuard.ts')
    assert.equal(typeof Q.quitUrgently, 'function', 'no way to mark a quit urgent (system log out, update restart)')
    let clock = 1_000_000
    const make = (ask) => {
      const handlers = {}
      const timers = []
      const calls = { quit: 0, cancelled: 0, aborted: 0, asked: 0 }
      const app = { on: (ev, fn) => (handlers[ev] ??= []).push(fn), exit: () => undefined, quit: () => calls.quit++ }
      const g = Q.installQuitGuard(app, {
        teardown: () => 0,
        setTimer: (fn, ms) => timers.push({ fn, ms }),
        now: () => clock,
        ask: () => (calls.asked++, ask()),
        cancelled: () => calls.cancelled++,
        abortAsk: () => calls.aborted++
      })
      const emit = () => {
        const e = { prevented: false, preventDefault() { this.prevented = true } }
        for (const fn of handlers['before-quit'] ?? []) fn(e)
        return e
      }
      return { g, timers, calls, emit }
    }
    const tick = () => new Promise((r) => setImmediate(r))
    // Stay, then a quit again within 10 s: no second question
    {
      const f = make(async () => false)
      f.emit()
      await tick()
      assert.equal(f.calls.cancelled, 1)
      clock += 4000
      const e = f.emit()
      assert.equal(f.calls.asked, 1, 'asked again within 10 s of a Stay')
      assert.equal(f.g.quitting, true, 'the second quit did not go ahead')
      assert.equal(e.prevented, false)
    }
    // Stay, then a quit again after 10 s: asked again
    {
      const f = make(async () => false)
      f.emit()
      await tick()
      clock += 11000
      f.emit()
      assert.equal(f.calls.asked, 2, 'not asked again after 10 s')
    }
    // a quit marked urgent: no question at all
    {
      const f = make(async () => false)
      Q.quitUrgently('shutdown', clock)
      f.emit()
      assert.equal(f.calls.asked, 0, 'an urgent quit asked the pages')
      assert.equal(f.g.quitting, true)
      clock += 120000 // the mark is gone
    }
    // a question on screen when the quit becomes urgent: cut short after URGENT_ASK_MS, the quit goes on
    {
      const f = make(() => new Promise(() => {}))
      f.emit()
      assert.equal(f.calls.asked, 1)
      Q.quitUrgently('shutdown', clock)
      const cut = f.timers.find((x) => x.ms === Q.URGENT_ASK_MS)
      assert.ok(cut && Q.URGENT_ASK_MS <= 10000, 'no short time limit for the question on screen')
      cut.fn()
      assert.equal(f.calls.aborted, 1, 'the question was not taken down')
      assert.equal(f.calls.quit, 1, 'the quit was not made again')
      f.emit()
      assert.equal(f.g.quitting, true)
      clock += 120000
    }
    // an urgent mark while a Stay answer is coming: the quit still goes on
    {
      let answer
      const f = make(() => new Promise((r) => (answer = r)))
      f.emit()
      Q.quitUrgently('update', clock)
      answer(false)
      await tick()
      assert.equal(f.calls.cancelled, 0, 'a Stay called off an update restart')
      assert.equal(f.calls.quit, 1)
      clock += 120000
    }
    // an update restart mark with no quit after it (the install did not go ahead) is gone a few seconds later:
    // the person's own quit then asks the pages again
    {
      const f = make(async () => false)
      Q.quitUrgently('update', clock)
      clock += 15000
      f.emit()
      assert.equal(f.calls.asked, 1, 'an update mark with no quit after it still skipped the question 15 s later')
      clock += 120000
    }
    // the mark is cleared when the update install does not quit
    {
      const f = make(async () => false)
      Q.quitUrgently('update', clock)
      assert.equal(typeof Q.clearUrgentQuit, 'function', 'no way to clear the urgent mark when the install does not quit')
      Q.clearUrgentQuit()
      f.emit()
      assert.equal(f.calls.asked, 1, 'a cleared update mark still skipped the question')
      clock += 120000
    }
  })

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    res.end(page('Hostile', `<input id="f" value="draft" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
  /** a launch with a page that asks to stay, clicked in so it may object */
  async function hostile(env = {}) {
    const savedEnv = { ...process.env }
    Object.assign(process.env, env)
    const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
    process.env = savedEnv
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const id = await t.dispatch('tab.new', { url: A('/hostile') })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Hostile', 'the hostile page', 10000)
    await sleep(600)
    await t.app.evaluate(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 50, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 50, y: 30, button: 'left', clickCount: 1 }]))
    await sleep(300)
    const proc = t.app.process()
    let gone = false
    proc.once('exit', () => (gone = true))
    const exited = async (ms) => {
      const t0 = Date.now()
      while (!gone && proc.exitCode === null && proc.signalCode === null && Date.now() - t0 < ms) await sleep(100)
      return gone || proc.exitCode !== null || proc.signalCode !== null
    }
    const askedLog = () => t.app.evaluate(() => globalThis.__swyr.leaveLog().filter((x) => x.asked)).catch(() => null)
    const quit = () => t.app.evaluate(({ app }) => void setTimeout(() => app.quit(), 0))
    return { t, exited, askedLog, quit }
  }
  try {
    await part('5 a quit asked for again within 10 s of a Stay goes ahead without asking', async () => {
      const h = await hostile()
      let gone = false
      try {
        await h.t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['stay', 'stay']))
        await h.quit()
        await until(h.askedLog, (l) => l && l.length === 1, 'the first question')
        await sleep(1500)
        assert.equal(await h.exited(10), false, 'Stay did not call the quit off')
        await h.quit()
        gone = await h.exited(12000)
        assert.equal(gone, true, 'the second quit within 10 s of Stay did not end the app')
      } finally {
        if (!gone) await h.t.close()
      }
    })
    await part('5 a system log out or restart is not held up by a page asking to stay', async () => {
      const h = await hostile()
      let gone = false
      try {
        await h.t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['stay']))
        await h.t.app.evaluate(({ powerMonitor }) => powerMonitor.emit('shutdown'))
        await h.quit()
        gone = await h.exited(12000)
        assert.equal(gone, true, 'the quit after the system said it is shutting down did not end the app')
      } finally {
        if (!gone) await h.t.close()
      }
    })
    await part('5 a question on screen when the system logs out holds the quit only a few seconds', async () => {
      const h = await hostile()
      let gone = false
      try {
        await h.t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['none']))
        await h.quit()
        await sleep(1500)
        assert.equal(await h.exited(10), false, 'quit before the question was answered')
        const t0 = Date.now()
        await h.t.app.evaluate(({ powerMonitor }) => powerMonitor.emit('shutdown'))
        gone = await h.exited(14000)
        assert.equal(gone, true, 'the question on screen held the quit after the system said it is shutting down')
        console.log('urgent quit took', Date.now() - t0, 'ms')
      } finally {
        if (!gone) await h.t.close()
      }
    })
    await part('5 an unanswered question during an ordinary quit waits for an answer; an urgent quit still goes through', async () => {
      // the question must still be open well after the old 30 s limit would have been reached in a short run (3 s)
      const h = await hostile()
      let gone = false
      try {
        await h.t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['none']))
        await h.quit()
        await sleep(7000)
        assert.equal(await h.exited(10), false, 'the quit went ahead without an answer to the question (unsaved work lost)')
        assert.deepEqual(await h.askedLog(), [], 'the question was closed without an answer')
        const t0 = Date.now()
        await h.t.app.evaluate(({ powerMonitor }) => powerMonitor.emit('shutdown'))
        gone = await h.exited(14000)
        console.log('urgent quit after a long unanswered question took', Date.now() - t0, 'ms')
        assert.equal(gone, true, 'the unanswered question held an urgent quit')
      } finally {
        if (!gone) await h.t.close()
      }
    })
  } finally {
    server.close()
  }
}

if (Object.keys(findings).length) console.log('signin-2 findings', JSON.stringify(findings))
if (failures.length) {
  console.log(`signin-2: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('signin-2: passed')
