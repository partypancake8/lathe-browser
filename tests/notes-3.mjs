// Review notes, third pass: hidden launches, local servers on 127.0.0.1 only (public-looking names point there inside
// the test app), Chromium's fake capture devices (never the real camera, microphone or screen), no real sites.
//   1  HTTPS-first while the request blocker failed to start: a server redirect to http on another host, the first
//      load of a tab a page opened, a tab restored from its history, a session the blocker never attached to
//   2  app links: a dismissed prompt stays down until a new click or key press, and after two dismissals until the
//      page navigates; a remembered Allow used again within a second asks instead of doing nothing
//   3  "Don't let this page show more dialogs" survives the page reloading itself and same-site navigations
//   4  the windows remembered for the next launch follow window closes again after a cancelled quit
//   5  the capture mark: a prompt answered after the page navigated grants nothing and marks nothing; a page outside
//      any tab gets no camera; isMainFrame counts only when exactly true
//   6  (PAGE-18) a page's leave question when its tab closes, its window closes and swyr quits, in swyr's own sheet
// NOTES3_ONLY=<n or part>[,...] (1, 2b) runs only those items or parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('notes-3', 9)
const only = (process.env.NOTES3_ONLY || '').split(',').filter(Boolean)
/** an item (1) or one part of it (1a) */
const wants = (n) => !only.length || only.some((o) => o === String(n) || o.match(/^\d+/)?.[0] === String(n))
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (only.length && !only.some((o) => o === id || o === id.match(/^\d+/)?.[0])) return
  console.log('notes-3:', name)
  try {
    await fn()
    console.log('notes-3: PASS', name)
  } catch (err) {
    console.log('notes-3: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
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
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')

// ===================================================================================== 1 HTTPS-first backup
if (wants(1)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-notes3-tls-'))
  const makeCert = (name, names) => {
    const key = path.join(dir, `${name}.key`)
    const crt = path.join(dir, `${name}.crt`)
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
    const pem = fs.readFileSync(crt, 'utf8')
    return { key: fs.readFileSync(key, 'utf8'), cert: pem, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64') }
  }
  const goodNames = ['hop.example.com', 'dest.example.com', 'pop.example.com', 'link.example.com', 'noopen.example.com', 'dup.example.com']
  const good = makeCert('good', goodNames)
  const bad = makeCert('bad', ['certbad.example.com'])
  /** plain http requests: [host, path] */
  const plainSeen = []
  let HP = 0
  let SP = 0
  const plain = http.createServer((req, res) => {
    plainSeen.push([hostOnly(req.headers.host), req.url])
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    if (req.url.startsWith('/opener'))
      return res.end(page('opener', `<button id="b" style="position:fixed;left:0;top:0;width:100vw;height:150px" onclick="window.popped = window.open('http://pop.example.com:${HP}/page', '_blank'); window.gotHandle = Boolean(window.popped)">open</button>
<a href="http://link.example.com:${HP}/page" target="_blank" style="position:fixed;left:0;top:200px;width:100vw;height:100px;display:block">link</a>
<button style="position:fixed;left:0;top:350px;width:100vw;height:100px" onclick="window.open('http://noopen.example.com:${HP}/page', '_blank', 'noopener')">noopener</button>`))
    res.end(page(`plain ${hostOnly(req.headers.host)}`))
  })
  const secure = https.createServer(
    { key: good.key, cert: good.cert, SNICallback: (name, cb) => cb(null, tls.createSecureContext(name === 'certbad.example.com' ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert })) },
    (req, res) => {
      const host = hostOnly(req.headers.host)
      if (req.url.startsWith('/to-plain')) {
        const to = new URL(req.url, 'https://x').searchParams.get('to')
        res.writeHead(302, { location: `http://${to}:${HP}/page` })
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      res.end(page(`secure ${host}`))
    }
  )
  await new Promise((r) => plain.listen(0, '127.0.0.1', r))
  await new Promise((r) => secure.listen(0, '127.0.0.1', r))
  HP = plain.address().port
  SP = secure.address().port
  const saved = { ...process.env }
  process.env.SWYR_TEST_REQUESTS_FAIL = '1'
  process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
  process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
  process.env.SWYR_TEST_TRUST_CERT = good.fingerprint
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const plainFor = (host) => plainSeen.filter(([h]) => h === host)
  const urls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ url: w.getURL(), title: w.getTitle() })))
  const noticeFor = (u) => urls().then((l) => l.some((w) => w.url.startsWith('swyr://error') && w.url.includes('https=1') && w.url.includes(encodeURIComponent(u))))
  const log = () => t.dispatch('httpsFirst.testLog')
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // every top-level navigation that started (an http navigation stopped before its request never shows here)
    await ev(({ app, webContents }) => {
      const started = (globalThis.__notes3Started = [])
      const watch = (wc) => wc.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && started.push(d.url))
      for (const wc of webContents.getAllWebContents()) watch(wc)
      app.on('web-contents-created', (_e, wc) => watch(wc))
    })
    const startedHttp = (host) => ev((_e, h) => globalThis.__notes3Started.filter((u) => u.startsWith(`http://${h}:`)), host)
    const profile = (await t.state()).profiles.find((p) => !p.incognito)
    const partition = profile.partition || `persist:profile-${profile.id}`
    await until(() => ev(({ session }, part) => globalThis.__swyrRequestState?.(session.fromPartition(part)), partition), (v) => v === 'failed', 'the blocker failed to start', 20000)

    await part('1a a server redirect from an https page to http on another host is upgraded before any http request', async () => {
      await t.dispatch('tab.new', { url: `https://hop.example.com:${SP}/to-plain?to=dest.example.com` })
      await until(urls, (l) => l.some((w) => w.url === `https://dest.example.com:${SP}/page` && w.title === 'secure dest.example.com'), 'the redirect target over https', 15000)
      assert.deepEqual(plainFor('dest.example.com'), [], 'no plain http request for the redirect target')
      assert.deepEqual(await startedHttp('dest.example.com'), [], 'no http navigation started')
      // a target without a working https: the notice, still with no http request
      await t.dispatch('tab.new', { url: `https://hop.example.com:${SP}/to-plain?to=certbad.example.com` })
      await until(() => noticeFor(`http://certbad.example.com:${HP}/page`), (v) => v, 'the notice for a redirect target without https', 15000)
      assert.deepEqual(plainFor('certbad.example.com'), [], 'no plain http request before the notice')
    })

    await part('1b the first load of a tab a page opened (window.open) to an http address is tried over https first', async () => {
      const opener = `http://127.0.0.1:${HP}/opener`
      await t.dispatch('tab.new', { url: opener })
      await until(urls, (l) => l.some((w) => w.url === opener && w.title === 'opener'), 'the opener page')
      await sleep(1200)
      const sent = await ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: 100, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 100, button: 'left', clickCount: 1 }]))
      assert.equal(sent, true, 'the click reached the page')
      await until(urls, (l) => l.some((w) => w.url === `https://pop.example.com:${SP}/page` && w.title === 'secure pop.example.com'), 'the opened tab over https', 15000).catch(async (err) => {
        const handle = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript('window.gotHandle', true), opener)
        const s = await t.state()
        const act = s.items.find((i) => i.id === s.windows[0].activeItemId)
        throw new Error(`${err.message}; opener got a handle: ${handle}; plain requests: ${JSON.stringify(plainFor('pop.example.com'))}; active ${act?.url}; started ${JSON.stringify(await startedHttp('pop.example.com'))}`)
      })
      assert.deepEqual(plainFor('pop.example.com'), [], 'no plain http request for the opened tab')
      assert.equal(await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript('window.gotHandle', true), opener), true, 'window.open still returns the popup to its opener')
      // a link with target=_blank, and window.open with noopener
      for (const [host, y] of [['link.example.com', 250], ['noopen.example.com', 400]]) {
        await t.dispatch('tab.new', { url: opener + '?' + host })
        await until(urls, (l) => l.some((w) => w.url === opener + '?' + host && w.title === 'opener'), 'the opener page')
        await sleep(1200)
        await ev((_e, yy) => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: yy, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: yy, button: 'left', clickCount: 1 }]), y)
        await until(urls, (l) => l.some((w) => w.url === `https://${host}:${SP}/page` && w.title === `secure ${host}`), `the tab ${host} opened over https`, 15000)
        assert.deepEqual(plainFor(host), [], `no plain http request for ${host}`)
      }
    })

    await part('1c a tab restored from its history (Duplicate) to an http entry is loaded as https, not replaced after it started', async () => {
      const u = `http://dup.example.com:${HP}/page`
      await t.dispatch('settings.set', { httpsFirst: false })
      const id = await t.dispatch('tab.new', { url: u })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'plain dup.example.com', 'the http page with HTTPS-first off')
      await t.dispatch('settings.set', { httpsFirst: true })
      const before = plainFor('dup.example.com').length
      const startedBefore = (await startedHttp('dup.example.com')).length
      await t.dispatch('tab.duplicate', { id })
      await until(urls, (l) => l.filter((w) => w.url === `https://dup.example.com:${SP}/page`).length >= 1, 'the duplicate over https', 15000)
      const entries = (await log()).filter((e) => e.url === u && e.event === 'upgrade')
      assert.ok(entries.length >= 1, 'an upgrade was logged: ' + JSON.stringify(entries))
      assert.ok(!entries.some((e) => e.detail === 'started'), 'the restore was not replaced after it started: ' + JSON.stringify(entries))
      assert.equal((await startedHttp('dup.example.com')).length, startedBefore, 'no http navigation started for the restored entry')
      assert.equal(plainFor('dup.example.com').length, before, 'no plain http request for the restored entry')
    })

    await part('1d a session the blocker never attached to counts as having no request path (the backup covers it)', async () => {
      const st = await t.dispatch('httpsFirst.testPathState', { partition: 'persist:notes3-never-attached' })
      assert.equal(st, 'failed')
    })
  } finally {
    await t.close()
    plain.close()
    secure.close()
    for (const k of ['SWYR_TEST_REQUESTS_FAIL', 'SWYR_TEST_HOST_RULES', 'SWYR_TEST_HTTPS_FIRST_PORTS', 'SWYR_TEST_TRUST_CERT']) {
      if (k in saved) process.env[k] = saved[k]
      else delete process.env[k]
    }
  }
}

// ===================================================================================== 2, 3, 5 one launch
if (wants(2) || wants(3) || wants(5)) {
  let port = 0
  let port2 = 0
  const html = (res, body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  const CALL = `<script>
window.__s = {}
window.grab = (name, constraints) => {
  window.__s[name] = 'pending'
  navigator.mediaDevices.getUserMedia(constraints).then((s) => { window.__s[name] = s }, (e) => { window.__s[name] = { error: e.name } })
}
window.live = () => Object.fromEntries(Object.entries(window.__s).map(([k, s]) => [k, s && s.getTracks ? s.getTracks().map((t) => t.kind + ':' + t.readyState) : s]))
</script>`
  const handler = (req, res) => {
    const p = new URL(req.url, 'http://x').pathname
    if (p === '/applink')
      return html(res, page('app link', `<a id="l" href="x-swyr-test-app:launch?from=click" style="display:block;width:100vw;height:100vh">open the app</a><script>window.state = 'kept'</script>`))
    if (p === '/call') return html(res, page('call', `<h1>call</h1>${CALL}`))
    if (p === '/slow') return void setTimeout(() => html(res, page('slow', '<h1>slow</h1>')), 2500)
    html(res, page(p.split('/').pop() || 'root', `<h1>${p}</h1>`))
  }
  const server = http.createServer(handler)
  const server2 = http.createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  await new Promise((r) => server2.listen(0, '127.0.0.1', r))
  port = server.address().port
  port2 = server2.address().port
  const A = (p) => `http://127.0.0.1:${port}${p}`
  const B = (p) => `http://localhost:${port}${p}`
  const C = (p) => `http://127.0.0.1:${port2}${p}`
  const savedFake = process.env.SWYR_FAKE_MEDIA
  process.env.SWYR_FAKE_MEDIA = '1'
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const win = (s) => s.windows[0]
  const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
  const pageJs = (url, js) =>
    ev(({ webContents }, [u, code]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      return wc ? wc.executeJavaScript(code, false) : '__gone__'
    }, [url, js])
  const prompt = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
  const jsDialog = (s) => (win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === 'jsDialog' ? win(s).overlay : null)
  const appLinks = () => ev(() => globalThis.__swyr.appLinks())
  const click = (y = 100) => ev((_e, yy) => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: yy, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: yy, button: 'left', clickCount: 1 }]), y)
  async function open(url) {
    const itemId = await t.dispatch('tab.new', { url })
    await t.waitFor((s) => {
      const it = s.items.find((i) => i.id === itemId)
      return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && it.url
    }, 'loaded ' + url)
    await sleep(300)
    return itemId
  }
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')

    await part('2a a dismissed app link prompt stays down until a new click, and after two dismissals until the page navigates', async () => {
      const u = B('/applink')
      await open(u)
      await sleep(900)
      await pageJs(u, `location.href = 'x-swyr-test-app:launch?from=script1'`)
      const p1 = prompt(await t.waitFor((s) => prompt(s), 'the first prompt', 6000))
      assert.equal(p1.app, 'swyr Test App')
      await t.dispatch('overlay.close')
      await t.waitFor((s) => !prompt(s), 'dismissed', 4000)
      // the same page asks again at once, without a click: no prompt
      await pageJs(u, `location.href = 'x-swyr-test-app:launch?from=script2'`)
      await sleep(1000)
      assert.equal(prompt(await t.state()), null, 'the dismissed prompt came straight back without a click')
      // a click in the page (the link) may ask again
      assert.equal(await click(), true)
      await t.waitFor((s) => prompt(s), 'the prompt after a new click', 6000)
      await t.dispatch('overlay.close')
      await t.waitFor((s) => !prompt(s), 'dismissed twice', 4000)
      // two dismissals in this visit: not even a click brings it back
      await sleep(300)
      await click()
      await sleep(1200)
      assert.equal(prompt(await t.state()), null, 'a third prompt in the same visit after two dismissals')
      assert.deepEqual(await appLinks(), [], 'nothing was handed off')
      // a new page visit asks again
      await t.dispatch('tab.reload')
      await until(() => pageJs(u, 'window.state'), (v) => v === 'kept', 'reloaded')
      await sleep(300)
      await pageJs(u, `location.href = 'x-swyr-test-app:launch?from=script3'`)
      await t.waitFor((s) => prompt(s), 'the prompt in the next visit', 6000)
      await t.dispatch('overlay.close')
      await t.waitFor((s) => !prompt(s), 'closed', 4000)
    })

    await part('2b a remembered Allow used again within a second asks instead of doing nothing', async () => {
      const u = A('/applink')
      await open(u)
      await sleep(900)
      // remember Allow for this site and scheme
      await pageJs(u, `location.href = 'x-swyr-test-app:launch?from=first'`)
      const p1 = prompt(await t.waitFor((s) => prompt(s), 'the prompt', 6000))
      await t.dispatch('permission.respond', { allow: true, promptId: p1.promptId })
      await until(appLinks, (l) => l.includes('x-swyr-test-app:launch?from=first'), 'the first hand-off')
      await sleep(1200)
      // a click hands off straight away (remembered), and a second click within a second asks
      const n0 = (await appLinks()).length
      await click()
      await until(appLinks, (l) => l.length === n0 + 1, 'the clicked link handed off without a prompt', 5000)
      assert.equal(prompt(await t.state()), null)
      await sleep(150)
      await click()
      const again = await t.waitFor((s) => prompt(s), 'a prompt for the second click within a second', 4000).catch(() => null)
      assert.ok(again && prompt(again), 'the second click was dropped without a prompt')
      // Allow there hands it off at once (the person said so)
      await t.dispatch('permission.respond', { allow: true, promptId: prompt(again).promptId })
      await until(appLinks, (l) => l.length === n0 + 2, 'the second hand-off after Allow', 5000)
    })

    await part('3 "Don\'t let this page show more dialogs" survives the page reloading itself and same-site navigations', async () => {
      const ask = async (msg) => {
        await tabEval(`setTimeout(() => { window.__r = confirm(${JSON.stringify(msg)}) }, 0); 1`)
        return t.waitFor((s) => jsDialog(s)?.message === msg, 'the dialog ' + msg, 8000)
      }
      const silent = async (msg, label) => {
        await tabEval(`window.__r = 'unset'; setTimeout(() => { window.__r = confirm(${JSON.stringify(msg)}) }, 0); 1`)
        await sleep(900)
        assert.equal(jsDialog(await t.state()), null, `no sheet ${label}`)
        assert.equal(await tabEval('window.__r'), false, `answered at once ${label}`)
      }
      const fresh = () => until(() => tabEval('window.__mark === undefined').catch(() => null), (v) => v === true, 'a new document')
      await open(A('/d3'))
      let s = await ask('One')
      await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true })
      s = await ask('Two')
      assert.equal(jsDialog(s).offerSuppress, true)
      await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true, suppress: true })
      await t.waitFor((s) => !jsDialog(s), 'closed', 4000)
      await silent('Three', 'once stopped')
      // the page reloads itself
      await tabEval(`window.__mark = 1; location.reload(); 1`)
      await fresh()
      await sleep(300)
      await silent('After reload', 'after the page reloaded itself')
      // the page goes elsewhere on its own site
      await tabEval(`window.__mark = 1; location.href = ${JSON.stringify(A('/d3-other'))}; 1`)
      await fresh()
      await until(() => tabEval('location.pathname'), (v) => v === '/d3-other', 'same-site page')
      await sleep(300)
      await silent('Same site', 'after a same-site navigation')
      // swyr's own Reload lets the page ask again
      await tabEval(`window.__mark = 1; 1`)
      await t.dispatch('tab.reload')
      await fresh()
      await sleep(300)
      s = await ask('After swyr Reload')
      await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true })
      // stopped again, then the page itself goes to another site: that site may ask
      s = await ask('Again two')
      assert.equal(jsDialog(s).offerSuppress, true)
      await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true, suppress: true })
      await t.waitFor((s) => !jsDialog(s), 'closed', 4000)
      await silent('Stopped again', 'once stopped again')
      await tabEval(`window.__mark = 1; location.href = ${JSON.stringify(B('/d3-elsewhere'))}; 1`)
      await fresh()
      await until(() => tabEval('location.host'), (v) => v === `localhost:${port}`, 'the other site')
      await sleep(300)
      s = await ask('Other site')
      await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true })
    })

    await part('5b a camera prompt the old page asked while it navigated away is gone once the new page is in, and marks nothing', async () => {
      const id = await open(A('/call'))
      await tabEval(`location.href = ${JSON.stringify(A('/slow'))}; setTimeout(() => grab('cam', { video: true }), 300); 1`)
      const p = prompt(await t.waitFor((s) => prompt(s), 'the camera prompt from the page on its way out', 6000))
      assert.deepEqual(p.permissions, ['camera'])
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'slow', 'the new page', 10000)
      await sleep(300)
      const left = prompt(await t.state())
      // whether or not the prompt is still up, answering it must not mark or grant anything to the new page
      if (left) await t.dispatch('permission.respond', { allow: true, promptId: left.promptId, remember: false })
      await sleep(800)
      const s = await t.state()
      assert.equal(win(s).tabs[id]?.capturing ?? null, null, 'the new page was marked as capturing: ' + JSON.stringify(win(s).tabs[id]?.capturing))
      assert.equal(left, null, 'the old page\'s prompt was still on screen over the new page')
    })

    await part('5d a page in no tab (a popup that was never adopted) gets no camera, even on a site allowed to use it', async () => {
      const u = C('/call')
      const id = await open(u)
      await tabEval(`grab('cam', { video: true }); 1`)
      const p = prompt(await t.waitFor((s) => prompt(s), 'the camera prompt', 6000))
      await t.dispatch('permission.respond', { allow: true, promptId: p.promptId })
      await until(() => tabEval(`JSON.stringify(live())`), (v) => /video:live/.test(v), 'the tab has the camera')
      const s = await t.state()
      const profile = s.profiles.find((x) => x.id === s.items.find((i) => i.id === id).profileId) ?? s.profiles.find((x) => !x.incognito)
      const partition = profile.partition || `persist:profile-${profile.id}`
      const r = await ev(async ({ WebContentsView, session }, [part, url]) => {
        const view = new WebContentsView({ webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        const wc = view.webContents
        try {
          await wc.loadURL(url)
          await wc.executeJavaScript(`grab('cam', { video: true }); 1`)
          for (let i = 0; i < 40; i++) {
            const v = await wc.executeJavaScript('JSON.stringify(live())')
            if (!/pending/.test(v)) return v
            await new Promise((res) => setTimeout(res, 150))
          }
          return 'still pending'
        } finally {
          wc.close()
        }
      }, [partition, u])
      assert.match(r, /NotAllowedError/, 'a page in no tab got the camera: ' + r)
    })

    await part('5a a permission request counts as the main frame only when isMainFrame is exactly true', async () => {
      const m = await import('../src/main/media/CaptureGrants.ts')
      assert.equal(typeof m.requestFrame, 'function', 'no requestFrame')
      assert.equal(m.requestFrame({ requestingUrl: 'https://a.test/', isMainFrame: true }).isMainFrame, true)
      assert.equal(m.requestFrame({ requestingUrl: 'https://a.test/' }).isMainFrame, false, 'a missing isMainFrame counted as the main frame')
      assert.equal(m.requestFrame({ requestingUrl: 'https://a.test/', isMainFrame: 1 }).isMainFrame, false)
      assert.equal(m.requestFrame({ requestingUrl: 'https://a.test/', isMainFrame: 'true' }).isMainFrame, false)
    })
  } finally {
    await t.close()
    server.close()
    server2.close()
    if (savedFake === undefined) delete process.env.SWYR_FAKE_MEDIA
    else process.env.SWYR_FAKE_MEDIA = savedFake
  }
}

// ===================================================================================== 4 and 6: quit, Stay, windows remembered
await part('4 unit: the quit guard asks first; a called-off quit commits nothing and a later one goes ahead', async () => {
  const { installQuitGuard, appQuitting } = await import('../src/main/util/QuitGuard.ts')
  const handlers = {}
  const timers = []
  const calls = { exit: 0, quit: 0, committed: 0, cancelled: 0 }
  const app = { on: (ev, fn) => (handlers[ev] ??= []).push(fn), exit: () => calls.exit++, quit: () => calls.quit++ }
  const emit = (ev) => {
    const e = { prevented: false, preventDefault() { this.prevented = true } }
    for (const fn of handlers[ev] ?? []) fn(e)
    return e
  }
  let answer = false
  // a quit asked for again within 10 s of a Stay goes ahead unasked (signin-2 checks that); this one comes later
  let clock = 1000000
  const g = installQuitGuard(app, { teardown: () => 0, setTimer: (fn, ms) => timers.push({ fn, ms }), ask: async () => answer, committed: () => calls.committed++, cancelled: () => calls.cancelled++, now: () => clock })
  assert.equal(emit('before-quit').prevented, true, 'the first request waits for the pages')
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.cancelled, 1)
  assert.equal(g.quitting, false)
  assert.equal(appQuitting(), false, 'a called-off quit leaves swyr not quitting')
  assert.equal(calls.committed, 0, 'nothing written for a called-off quit')
  assert.equal(timers.length, 0, 'no watchdog for a called-off quit')
  answer = true
  clock += 60000
  emit('before-quit')
  await new Promise((r) => setImmediate(r))
  assert.equal(calls.quit, 1, 'asked again, then the quit is made again')
  emit('before-quit')
  assert.equal(g.quitting, true)
  assert.equal(calls.committed, 1)
})

if (wants(4) || wants(6)) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    if (req.url.startsWith('/hostile'))
      return res.end(page('Hostile', `<input id="f" value="draft" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`))
    res.end(page('plain'))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-notes3-quit-'))
  let t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const exited = (ms) =>
    new Promise((resolve) => {
      const p = t.app.process()
      if (p.exitCode !== null || p.signalCode !== null) return resolve(true)
      const timer = setTimeout(() => resolve(false), ms)
      p.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  /** a hostile page (it asks to stay) in a window, clicked in so it may object */
  async function hostileIn(windowId, tag) {
    const tid = await ev((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url }), [windowId, A('/hostile?' + tag)])
    await t.waitFor((s) => s.items.find((i) => i.id === tid)?.title === 'Hostile', 'the hostile page ' + tag, 10000)
    await sleep(600)
    await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 50, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 50, y: 30, button: 'left', clickCount: 1 }]), windowId)
    await sleep(300)
    return tid
  }
  let gone = false
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await part('4 a quit called off by Stay leaves the windows tracked as usual: a window closed afterwards is not brought back', async () => {
      const first = (await t.state()).windows[0].id
      await t.dispatch('window.new')
      const s0 = await t.waitFor((s) => s.windows.length === 2, 'two windows', 8000)
      const second = s0.windows.find((w) => w.id !== first).id
      await hostileIn(second, 'quit-stay')
      const n0 = (await ev(() => globalThis.__swyr.leaveLog())).length
      await ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await ev(({ app }) => void setTimeout(() => app.quit(), 0))
      // the page is asked, Stay: the quit is called off and swyr goes on
      const asked = await until(() => ev(() => globalThis.__swyr.leaveLog()).catch(() => null), (l) => l === null || l.slice(n0).some((x) => x.asked), 'the leave question during the quit', 8000)
      assert.ok(asked !== null, 'swyr quit although the page asked to stay')
      await sleep(2500)
      assert.equal(await exited(10), false, 'the app went away after Stay')
      const after = asked.slice(n0).filter((x) => x.asked)
      assert.equal(after.length, 1, 'asked once: ' + JSON.stringify(after))
      assert.equal(after[0].leave, false)
      assert.equal((await t.state()).windows.length, 2, 'both windows are still open')
      // the windows are tracked as before the quit: closing one is remembered at once (closing the window asks its
      // page again, as closing its tab would: Leave)
      await ev(() => globalThis.__swyr.leaveAnswers(['leave']))
      await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), second)
      await t.waitFor((s) => s.windows.length === 1, 'the second window closed', 8000)
      await until(() => t.state(), (st) => (st.settings.windows ?? []).length === 1, 'one window remembered', 5000)
      // a quit with Leave goes ahead and the next launch brings back the one window left
      await hostileIn(first, 'quit-leave')
      await ev(() => globalThis.__swyr.leaveAnswers(['leave']))
      await ev(({ app }) => void setTimeout(() => app.quit(), 0))
      assert.equal(await exited(15000), true, 'the quit with Leave did not end the app')
      gone = true
      t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
      gone = false
      await t.waitFor((s) => s.windows?.length >= 1, 'relaunched', 20000)
      await sleep(800)
      assert.equal((await t.state()).windows.length, 1, 'the window closed after the called-off quit came back')
    })
  } finally {
    if (!gone) await t.close()
    server.close()
  }
}

if (failures.length) {
  console.log(`notes-3: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('notes-3: passed')
