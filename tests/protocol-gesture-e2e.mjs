// swyr:// pages, navigation into them, user activation, certificate host names and IPC handler errors, headless:
//   F1 swyr:// pages and assets answer only swyr itself and swyr's own pages: a web page that hides its referrer gets
//      the same refusal for an internal bundle that exists and for a path that does not
//   F2 notes and canvases load no images from other servers (markdown images, inline style url()); favicons of web
//      pages still show in swyr's own UI
//   F3 a swyr:// host named like a built-in object property gets the normal not-found answer
//   F4 a server redirect, or a navigation another web page starts, never lands a tab on swyr:// or a local file,
//      whatever the tab showed before
//   F5 a click on one page does not let the next page open a window on its own
//   F6 a click's activation belongs to the document that was clicked, not to one that replaced it a moment later
//   F7 a certificate error on a host name with "_" (and on IPv6 and punycode hosts) offers Proceed, bound to that host
//   F8 an IPC message handler that throws is caught and logged; main keeps running
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('protocol-gesture-e2e', 6)

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

const work = tmpDir('swyr-protocol-gesture-')

// ----- local web servers
const hits = new Map()
const held = new Map()
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
let P = 0
let P2 = 0
const handler = (req, res) => {
  const p = req.url.split('?')[0]
  hits.set(p, (hits.get(p) ?? 0) + 1)
  const html = (body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  if (p.endsWith('.png')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.end(PNG)
  }
  // F1: a page that hides its referrer and probes swyr:// for internal bundles and pages
  if (p === '/f1') return html(`<!doctype html><meta name="referrer" content="no-referrer"><title>f1</title>`)
  // F2: a page with a favicon
  if (p === '/f2-site') return html(`<!doctype html><title>favicon site</title><link rel="icon" href="/f2-favicon.png">`)
  // F4: a redirect into swyr's own pages
  if (p === '/f4-redirect') {
    res.writeHead(302, { location: 'swyr://error/?forged=redirect&url=https%3A%2F%2Fbank.example%2F' })
    return res.end()
  }
  if (p === '/f4-file-redirect') {
    res.writeHead(302, { location: 'file:///etc/hosts' })
    return res.end()
  }
  if (p === '/f4-opener') return html(`<!doctype html><meta name="referrer" content="no-referrer"><title>opener</title>`)
  if (p === '/f4-child') return html(`<!doctype html><title>child</title>`)
  // F5: a link to the next page on the same site, which opens a window as soon as it loads
  if (p === '/f5-a') return html(`<!doctype html><title>f5 a</title><a href="/f5-b" style="display:block;position:fixed;inset:0">next</a>`)
  if (p === '/f5-b') return html(`<!doctype html><title>f5 b</title><script>window.opened = Boolean(window.open('/f5-popup'))</script>`)
  // F5 control: a link within the same page keeps the click's activation
  if (p === '/f5-same')
    return html(`<!doctype html><title>f5 same</title><a href="#next" style="display:block;position:fixed;inset:0">here</a>
<script>addEventListener('hashchange', () => { window.opened = Boolean(window.open('/f5-same-popup')) })</script>`)
  // F6: a page with a frame of another site that fills it
  if (p === '/f6-top') return html(`<!doctype html><title>f6 top</title><style>body{margin:0}iframe{border:0;position:fixed;inset:0;width:100vw;height:100vh}</style><iframe src="http://localhost:${P2}/f6-frame"></iframe>`)
  if (p === '/f6-frame') return html(`<!doctype html><title>f6 frame</title><body style="margin:0;height:100vh">frame</body>`)
  // F6: the document that replaces the clicked frame; its answer waits until the test lets it go
  if (p === '/f6-next') {
    held.set('/f6-next', () => html(`<!doctype html><title>f6 next</title><script>window.opened = Boolean(window.open('http://localhost:${P}/f6-popup'))</script>`))
    return
  }
  html(`<!doctype html><title>${p}</title>`)
}
const server = http.createServer(handler)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
P = server.address().port
const server2 = http.createServer(handler)
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
P2 = server2.address().port
// localhost:<port> is a different origin from 127.0.0.1:<port>; both reach the same servers
const lh = http.createServer(handler)
await new Promise((r) => lh.listen(P2, '::1', r)).catch(() => undefined)
const lh1 = http.createServer(handler)
await new Promise((r) => lh1.listen(P, '::1', r)).catch(() => undefined)

// F7: self-signed certificate (trusted by nothing in the test app) for host names with "_", "-" and punycode
const TLS_NAMES = ['under_score.swyr.test', 'under-score.swyr.test', 'xn--bcher-kva.swyr.test', 'localhost']
const keyFile = path.join(work, 'tls.key')
const crtFile = path.join(work, 'tls.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '2', '-subj', `/CN=${TLS_NAMES[0]}`, '-addext', `subjectAltName=${TLS_NAMES.map((n) => `DNS:${n}`).join(',')},IP:::1`], { stdio: 'ignore' })
const tlsOptions = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(crtFile), secureOptions: crypto.constants.SSL_OP_NO_TICKET }
const tlsHandler = (req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>behind ${req.headers.host}</title><p>the page behind the certificate</p>`)
}
const secure = https.createServer(tlsOptions, tlsHandler)
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const SP = secure.address().port
const secure6 = https.createServer(tlsOptions, tlsHandler)
await new Promise((r) => secure6.listen(SP, '::1', r))

process.env.SWYR_TEST_HOST_RULES = 'MAP *.swyr.test 127.0.0.1'
delete process.env.SWYR_TEST_TRUST_CERT
// F8 reads the local error log
const logDir = path.join(work, 'logs')
process.env.SWYR_ERROR_LOG = '1'
process.env.SWYR_ERROR_LOG_DIR = logDir

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
/** how long one call into the app through ev may take */
const CALL_LIMIT_MS = 30000
class NoAnswer extends Error {}
/** for a catch that lets other errors go: a call that got no answer is never let go */
const unlessNoAnswer = (err) => {
  if (err instanceof NoAnswer) throw err
}
/**
 * a call into the app; label names it (without one, its line in this file does). One that gets no answer in time is
 * put on the file's list of failures the moment its limit is up, so the file fails whatever the caller does with the
 * error
 */
const ev = (fn, arg, label = 'the call at ' + /[\w.-]+:\d+(?=:\d+\)?$)/.exec(new Error().stack.split('\n')[2])?.[0]) => {
  let timer
  const limit = new Promise((_, rej) => {
    timer = setTimeout(() => {
      const err = new NoAnswer(`no answer within ${CALL_LIMIT_MS / 1000} s: ${label}`)
      failures.push(err.message)
      console.log('FAIL', err.message)
      rej(err)
    }, CALL_LIMIT_MS)
  })
  return Promise.race([t.app.evaluate(fn, arg), limit]).finally(() => clearTimeout(timer))
}
/** run script in the first contents whose address starts with prefix, without a user gesture */
const pageJs = (prefix, js) =>
  ev(({ webContents }, [p, code]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(code, false) : '__gone__'
  }, [prefix, js], 'a script in the page ' + prefix)
const allUrls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => w.getURL()), undefined, 'the addresses of the pages')
const activeUrl = () => ev(() => globalThis.__swyr.evalInActiveTab('location.href'), undefined, 'the address of the active tab').catch((err) => unlessNoAnswer(err) ?? '')
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch(unlessNoAnswer)
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
/** open a tab and wait until its page answers script */
async function open(url, ready = 'document.readyState === "complete"') {
  await t.dispatch('tab.new', { url })
  await until(() => pageJs(url, ready), (v) => v === true, 'loaded ' + url, 15000)
}
/** a real click (mouse down and up, as the browser receives it) at a point of the first contents at prefix */
const click = (prefix, x, y) =>
  ev(({ webContents }, [p, x, y]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc) return false
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    return true
  }, [prefix, x, y], 'a click in ' + prefix)
/** one half of a real click through the page's DevTools input channel, which the browser routes into whichever frame is there */
const mouse = (prefix, type, x, y) =>
  ev(async ({ webContents }, [p, type, x, y]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc) return false
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    if (type === 'mousePressed') await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    return true
  }, [prefix, type, x, y], `${type} in ${prefix}`)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { httpsFirst: false })
  const partition = await ev(() => globalThis.__swyr.activePartition())
  const sesFetch = (url) =>
    ev(({ session }, [part, u]) => session.fromPartition(part).fetch(u).then((r) => r.status, (e) => 'error ' + e.message), [partition, url])

  // ===================================================================== F1
  const assets = fs.readdirSync(path.join(repo, 'out/renderer/assets'))
  const bundle = assets.find((f) => /^newtab-.*\.js$/.test(f))
  const sheet = assets.find((f) => /^page-.*\.css$/.test(f))
  assert.ok(bundle && sheet, 'built assets')
  const f1 = `http://127.0.0.1:${P}/f1`
  await open(f1)
  const probe = await pageJs(
    f1,
    `(async () => {
      const script = (u) => new Promise((r) => { const s = document.createElement('script'); s.src = u; s.onload = () => r('load'); s.onerror = () => r('error'); document.head.append(s) })
      const style = (u) => new Promise((r) => { const s = document.createElement('link'); s.rel = 'stylesheet'; s.href = u; s.onload = () => r('load'); s.onerror = () => r('error'); document.head.append(s) })
      const noCors = (u) => fetch(u, { mode: 'no-cors' }).then((r) => 'answer', () => 'refused')
      const cors = (u) => fetch(u).then((r) => 'status ' + r.status, () => 'refused')
      const r = {}
      r.scriptReal = await script('swyr://newtab/assets/${bundle}')
      r.scriptMissing = await script('swyr://newtab/assets/no-such-bundle-1234.js')
      r.styleReal = await style('swyr://newtab/assets/${sheet}')
      r.styleMissing = await style('swyr://newtab/assets/no-such-sheet-1234.css')
      r.noCorsReal = await noCors('swyr://shell/index.html')
      r.noCorsMissing = await noCors('swyr://shell/no-such-page-1234.html')
      r.corsPage = await cors('swyr://settings/')
      r.corsMissing = await cors('swyr://nosuchpage/')
      r.ran = typeof window.__vite_plugin_react_preamble_installed__ + ' ' + document.querySelectorAll('#root').length
      return r
    })()`
  )
  console.log('F1 web page probes', JSON.stringify(probe))
  await check('F1 a web page that hides its referrer cannot load an internal bundle or stylesheet', () => {
    assert.notEqual(probe?.scriptReal, 'load', 'internal script loaded')
    assert.notEqual(probe?.styleReal, 'load', 'internal stylesheet loaded')
  })
  await check('F1 the refusal is the same whether or not the internal path exists', () => {
    assert.equal(probe?.scriptReal, probe?.scriptMissing)
    assert.equal(probe?.styleReal, probe?.styleMissing)
    assert.equal(probe?.noCorsReal, probe?.noCorsMissing)
    assert.equal(probe?.corsPage, probe?.corsMissing)
  })
  await check('F1 a web page cannot read an internal page', () => assert.ok(!/status 200/.test(probe?.corsPage ?? ''), String(probe?.corsPage)))
  // swyr's own pages still load and still reach their own assets
  await open('swyr://settings/', 'document.querySelector("#root")?.children.length > 0')
  const own = await pageJs('swyr://settings', `fetch('swyr://settings/').then((r) => r.status, (e) => 'error ' + e.message)`)
  await check('F1 swyr pages still load and read their own origin', () => assert.equal(own, 200))
  await check('F1 swyr itself still gets internal pages', async () => assert.equal(await sesFetch('swyr://settings/'), 200))

  // ===================================================================== F3
  await check('F3 a host named like a built-in property is simply not found', async () => {
    for (const host of ['constructor', '__proto__', 'hasownproperty', 'valueof']) assert.equal(await sesFetch(`swyr://${host}/`), 404, host)
    assert.equal(await sesFetch('swyr://nosuchpage/'), 404)
  })

  // ===================================================================== F2
  const noteItem = await t.dispatch('note.new', {})
  let s = await t.waitFor((st) => st.items.some((i) => i.id === noteItem), 'a note')
  const noteUrl = s.items.find((i) => i.id === noteItem).url
  const docId = noteUrl.split('/').pop()
  await t.dispatch('note.setContent', { docId, markdown: `# Pasted\n\n![tracker](http://127.0.0.1:${P}/f2-markdown.png)\n\nafter the image` })
  await t.dispatch('tab.new', { url: noteUrl })
  await until(() => pageJs(noteUrl, `document.body.innerText.includes('after the image')`), (v) => v === true, 'the note shows its text')
  // pasted HTML with inline styles that point elsewhere (the editor keeps what it is given in the page)
  await pageJs(
    noteUrl,
    `(() => { const d = document.createElement('div'); d.innerHTML = '<div style="width:20px;height:20px;background:url(http://127.0.0.1:${P}/f2-style.png)"></div><img src="http://127.0.0.1:${P}/f2-img.png">'; document.querySelector('.note-prose').append(d); return true })()`
  )
  const canvasItem = await t.dispatch('canvas.new', {})
  s = await t.waitFor((st) => st.items.some((i) => i.id === canvasItem), 'a canvas')
  const canvasUrl = s.items.find((i) => i.id === canvasItem).url
  await t.dispatch('tab.new', { url: canvasUrl })
  await until(() => pageJs(canvasUrl, 'document.readyState === "complete"'), (v) => v === true, 'the canvas page')
  await pageJs(canvasUrl, `(() => { const i = new Image(); i.src = 'http://127.0.0.1:${P}/f2-canvas.png'; document.body.append(i); return true })()`)
  await sleep(1500)
  const remote = ['/f2-markdown.png', '/f2-style.png', '/f2-img.png', '/f2-canvas.png'].map((p) => `${p}:${hits.get(p) ?? 0}`)
  console.log('F2 remote loads', remote.join(' '))
  await check('F2 a note or canvas contacts no other server for images or style url()', () => assert.deepEqual(remote, ['/f2-markdown.png:0', '/f2-style.png:0', '/f2-img.png:0', '/f2-canvas.png:0']))
  const noteKept = await pageJs(noteUrl, `[...document.querySelectorAll('.note-prose img')].map((i) => i.getAttribute('src')).join(' ')`)
  await check('F2 the remote image stays in the note (nothing is lost, it just does not load)', () => assert.match(noteKept ?? '', /f2-markdown\.png/))
  // favicons of web pages still show in the sidebar and on the new tab page
  const site = `http://127.0.0.1:${P}/f2-site`
  await open(site)
  const winId = (await t.state()).windows[0].id
  const favicon = await until(
    () => ev((_e, [id]) => globalThis.__swyr.shellEvalIn(id, `(() => { const imgs = [...document.querySelectorAll('img[data-favicon-kind="site"]')].filter((i) => i.src.includes('f2-favicon')); return imgs.length ? imgs.map((i) => i.complete && i.naturalWidth > 0) : null })()`), [winId]),
    (v) => Array.isArray(v) && v.some(Boolean),
    'the favicon in the sidebar',
    8000
  ).catch((e) => e.message)
  await check('F2 favicons of web pages still show in the sidebar', () => assert.ok(Array.isArray(favicon) && favicon.some(Boolean), JSON.stringify(favicon)))

  // ===================================================================== F4
  await open('swyr://newtab/')
  await t.dispatch('tab.navigate', { url: `http://127.0.0.1:${P}/f4-redirect` })
  await sleep(2500)
  const afterRedirect = await allUrls()
  console.log('F4 after the redirect', JSON.stringify(afterRedirect.filter((u) => /forged|f4-/.test(u))))
  await check('F4 a server redirect never lands a tab that showed a swyr page on a swyr page', () => assert.ok(!afterRedirect.some((u) => u.includes('forged=redirect')), JSON.stringify(afterRedirect)))
  await open('swyr://newtab/?again')
  await t.dispatch('tab.navigate', { url: `http://127.0.0.1:${P}/f4-file-redirect` })
  await sleep(2000)
  const afterFile = await allUrls()
  await check('F4 a server redirect never lands a tab on a local file', () => assert.ok(!afterFile.some((u) => u.startsWith('file:')), JSON.stringify(afterFile)))
  // a web page keeps a handle to a window it opened; the person then shows a swyr page in that window
  const opener = `http://127.0.0.1:${P}/f4-opener`
  await open(opener)
  await t.dispatch('siteSettings.setPermission', { origin: `http://127.0.0.1:${P}`, permission: 'popups', value: 'allow' })
  await pageJs(opener, `window.child = window.open('http://127.0.0.1:${P}/f4-child'); Boolean(window.child)`)
  await until(allUrls, (u) => u?.some((x) => x.endsWith('/f4-child')), 'the child window')
  await sleep(500)
  // the child is the active tab now: the person goes to the new tab page in it
  await t.dispatch('tab.navigate', { url: 'swyr://newtab/?child' })
  await until(allUrls, (u) => u?.includes('swyr://newtab/?child'), 'the child on the new tab page')
  await sleep(500)
  await ev(({ webContents }) => {
    globalThis.__f4Starts = []
    const child = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'swyr://newtab/?child')
    child?.on('did-start-navigation', (d) => globalThis.__f4Starts.push(d.url))
  })
  const handle = await pageJs(opener, `(() => { try { window.child.location.href = 'swyr://settings/?from=web'; return 'sent' } catch (e) { return 'threw ' + e.message } })()`)
  await sleep(2000)
  const afterOpener = await allUrls()
  console.log('F4 opener navigation', handle, 'navigations started in the child:', JSON.stringify(await ev(() => globalThis.__f4Starts)), JSON.stringify(afterOpener.filter((u) => /child|from=web/.test(u))))
  await check('F4 a web page cannot navigate a window that shows a swyr page to another swyr page', () => assert.ok(!afterOpener.some((u) => u.includes('from=web')), JSON.stringify(afterOpener)))
  await t.dispatch('siteSettings.setPermission', { origin: `http://127.0.0.1:${P}`, permission: 'popups', value: null })
  // swyr's own pages still move between one another
  await open('swyr://newtab/?links')
  await pageJs('swyr://newtab/?links', `location.href = 'swyr://history/'; true`)
  await check('F4 a swyr page still navigates to another swyr page', async () => {
    await until(allUrls, (u) => u?.some((x) => x.startsWith('swyr://history')), 'swyr://history', 6000)
  })

  // ===================================================================== F5
  const B = `http://127.0.0.1:${P2}`
  const popups = async (name) => (await allUrls()).filter((u) => u.endsWith(name)).length
  await open(B + '/f5-same')
  await sleep(300)
  await click(B + '/f5-same', 200, 200)
  await until(() => pageJs(B + '/f5-same', 'window.opened'), (v) => v !== undefined && v !== '__gone__', 'the same page answered', 6000).catch(unlessNoAnswer)
  await sleep(600)
  const samePopups = await popups('/f5-same-popup')
  await check('F5 a click keeps its activation across a link within the same page', () => assert.equal(samePopups, 1))
  await sleep(5200) // that click's activation runs out
  await open(B + '/f5-a')
  await sleep(300)
  await click(B + '/f5-a', 200, 200)
  const nextRan = await until(() => pageJs(B + '/f5-b', 'window.opened'), (v) => typeof v === 'boolean', 'the next page loaded', 8000).catch(unlessNoAnswer)
  await sleep(800)
  const nextPopups = await popups('/f5-popup')
  console.log('F5 pop-ups from the next page', nextPopups)
  await check('F5 the next page cannot open a window on the click made on the page before it', () => {
    assert.equal(typeof nextRan, 'boolean', 'the next page ran its script')
    assert.equal(nextPopups, 0)
  })
  await sleep(5200)

  // ===================================================================== F6
  const top = B + '/f6-top'
  await open(top)
  const frameUrl = `http://localhost:${P2}/f6-frame`
  await until(() => ev(({ webContents }, [p, f]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return Boolean(wc?.mainFrame.framesInSubtree.some((x) => x.url === f))
  }, [top, frameUrl]), (v) => v === true, 'the frame of another site')
  // control: a click in the frame lets that frame open one window
  await mouse(top, 'mousePressed', 200, 200)
  await mouse(top, 'mouseReleased', 200, 200)
  await sleep(200)
  const control = await ev(({ webContents }, [p, f, u]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    const fr = wc?.mainFrame.framesInSubtree.find((x) => x.url === f)
    return fr ? fr.executeJavaScript(`Boolean(window.open('${u}'))`, false) : 'no frame'
  }, [top, frameUrl, `http://localhost:${P2}/f6-control-popup`], 'F6 the clicked frame opens a window')
  await sleep(600)
  const controlPopups = await popups('/f6-control-popup')
  await check('F6 control: a click in a frame lets that frame open a window', () => assert.equal(controlPopups, 1, String(control)))
  await sleep(5200)
  await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === top)?.id }).catch(() => undefined)
  await sleep(300)
  // the frame starts going to another site; its answer is held, so the click below lands on the old document
  await ev(({ webContents }, [p, f, u]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    const fr = wc?.mainFrame.framesInSubtree.find((x) => x.url === f)
    return fr ? fr.executeJavaScript(`location.href = '${u}'; true`, false) : false
  }, [top, frameUrl, `http://localhost:${P}/f6-next`], 'F6 the clicked frame starts going to the next document')
  await until(async () => held.has('/f6-next'), (v) => v === true, 'the next document was asked for')
  await mouse(top, 'mousePressed', 200, 200)
  // the new document arrives right after the click
  held.get('/f6-next')()
  held.delete('/f6-next')
  await mouse(top, 'mouseReleased', 200, 200)
  await sleep(1500)
  const replacedPopups = await popups('/f6-popup')
  console.log('F6 pop-ups from the replacing document', replacedPopups)
  await check('F6 a document that replaced the clicked one right after the click cannot open a window on that click', () => assert.equal(replacedPopups, 0))

  // ===================================================================== F7
  const errorPageFor = (url) => (href) => typeof href === 'string' && href.startsWith('swyr://error') && new URL(href).searchParams.get('url') === url
  const certCase = async (url) => {
    await t.dispatch('tab.new', { url })
    await until(activeUrl, errorPageFor(url), 'the certificate error page for ' + url, 15000)
    await sleep(300)
    return ev((_e, u) => globalThis.__swyr.evalInActiveTab(`window.swyr.invoke('cert.info', { url: ${JSON.stringify(u)} })`), url)
  }
  const underscore = `https://under_score.swyr.test:${SP}/x`
  const info = await certCase(underscore).catch((e) => ({ error: e.message }))
  console.log('F7 underscore host', JSON.stringify({ overridable: info?.overridable, reason: info?.reason, error: info?.error }))
  await check('F7 a certificate error on a host name with "_" offers Proceed', () => assert.equal(info?.overridable, true, JSON.stringify({ reason: info?.reason, error: info?.error })))
  if (info?.overridable) {
    const went = await ev((_e, [u, fp]) => globalThis.__swyr.evalInActiveTab(`window.swyr.invoke('cert.proceed', { url: ${JSON.stringify(u)}, fingerprint: ${JSON.stringify(fp)} })`), [underscore, info.fingerprint])
    await check('F7 Proceed on the "_" host is accepted', () => assert.equal(went, true))
  }
  // the exception is for that host only: the same certificate on a similar name still asks
  const dashed = `https://under-score.swyr.test:${SP}/x`
  const dashInfo = await certCase(dashed).catch((e) => ({ error: e.message }))
  await check('F7 a different host with the same certificate still shows the error page', () => assert.equal(typeof dashInfo?.overridable, 'boolean', JSON.stringify(dashInfo)))
  for (const url of [`https://xn--bcher-kva.swyr.test:${SP}/x`, `https://[::1]:${SP}/x`]) {
    const i = await certCase(url).catch((e) => ({ error: e.message }))
    await check(`F7 ${new URL(url).hostname} offers Proceed`, () => assert.equal(i?.overridable, true, JSON.stringify({ reason: i?.reason, error: i?.error })))
  }

  // ===================================================================== F8
  await open('swyr://settings/?f8', 'document.readyState === "complete"')
  const thrown = await ev(({ ipcMain, webContents }, p) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc) return 'no page'
    const bad = {}
    Object.defineProperty(bad, 'k', { get: () => { throw new Error('malformed payload for the swipe handler') }, enumerable: true })
    try {
      // the guarded listener itself, as an IPC message from that page reaches it
      ipcMain.emit('swyr:swipe', { sender: wc, senderFrame: wc.mainFrame }, bad)
      return 'caught'
    } catch (e) {
      return 'escaped: ' + e.message
    }
  }, 'swyr://settings/?f8')
  await sleep(300)
  const logged = (() => {
    try {
      return fs.readFileSync(path.join(logDir, 'errors.jsonl'), 'utf8').split('\n').filter((l) => l.includes('malformed payload'))
    } catch {
      return []
    }
  })()
  console.log('F8', thrown, logged.length)
  await check('F8 a handler that throws is caught inside the IPC guard', () => assert.equal(thrown, 'caught'))
  await check('F8 the error goes to the error log', () => assert.equal(logged.length, 1))
  await check('F8 main still answers after it', async () => assert.ok((await t.state())?.windows?.length >= 1))
} finally {
  await t.close()
  for (const sv of [server, server2, lh, lh1, secure, secure6]) sv.close()
}

if (failures.length) {
  console.log(`\nprotocol-gesture-e2e: ${failures.length} failed`)
  for (const f of failures) console.log(' -', f)
  process.exit(1)
}
console.log('protocol-gesture-e2e ok')
