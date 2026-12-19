// Security review findings (bugs 240 to 246), pure checks then hidden launches against local servers only:
//   E1 swyr:// and chrome-extension:// pages have an origin of their own (scheme and host): an internal page and an
//      extension get what the permission policy gives them, swyr's own UI session gets clipboard writes
//   E2 an extension page may open only its own extension's pages, never another extension's
//   E3 a client certificate sheet: Cancel is the default answer, it names the asking host and the tab's site, a
//      background tab's request waits for that tab, a request from a frame of another site is refused, and a
//      remembered choice is kept per host
//   E4 a permission given to a local file is never remembered for every local file, and old file:// grants are dropped
//   E5 a permission prompt shows only while the tab that asked is in front
//   E6 a prompt takes no click or key press in its first moments, and Enter never answers Allow
//   E7 document.requestStorageAccess in a frame of another site: what a grant gives while third-party cookies are on
//   E8 a captive portal check answer does not take a site out of HTTPS-first: only the tab the person opened from the
//      Sign in row skips the notice, and only while the portal is there
// Public-looking names (*.example.com) point at 127.0.0.1 inside the test app only (SWYR_TEST_HOST_RULES); a local
// http and https server stand in for ports 80 and 443. Every part runs even when an earlier one failed.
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
import { webContentMayOpen } from '../src/main/security/urlPolicy.ts'
import * as policy from '../src/main/security/urlPolicy.ts'
import { originOf, requestPolicy } from '../src/main/sitesettings/SiteSettings.ts'

watchdog('security-hunt', 8)
const failures = []
const only = (process.env.HUNT_ONLY || '').split(',').filter(Boolean)
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('security-hunt:', name)
  try {
    await fn()
    console.log('security-hunt: PASS', name)
  } catch (err) {
    console.log('security-hunt: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

const EXT_A = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
const EXT_B = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba'

// ----- pure checks
await part('E1 internal and extension pages: their origin and the policy for it', async () => {
  assert.equal(originOf('swyr://note/'), 'swyr://note')
  assert.equal(originOf(`${EXT_A}/popup.html?x=1`), EXT_A)
  // the policy the comments in SiteSettings.ts describe, reached with an origin read from a URL
  assert.equal(requestPolicy('media', originOf('swyr://note/'), ['audio']), 'allow', 'the note page asks for the microphone')
  assert.equal(requestPolicy('geolocation', originOf('swyr://settings/')), 'deny')
  assert.equal(requestPolicy('notifications', originOf(`${EXT_A}/bg.html`)), 'allow', 'an extension asks for notifications')
  assert.equal(requestPolicy('clipboard-read', originOf(`${EXT_A}/bg.html`)), 'allow', 'an extension asks to read the clipboard')
  assert.equal(requestPolicy('media', originOf(`${EXT_A}/bg.html`), ['video']), 'deny')
  // web pages gain nothing: their origin is the URL's, and pages without one get nothing
  assert.equal(originOf('https://a.test:8443/x?y'), 'https://a.test:8443')
  assert.equal(requestPolicy('notifications', originOf('https://a.test/')), 'ask')
  for (const u of ['data:text/html,x', 'about:blank', 'javascript:1', 'not a url', 'swyr:nohost']) assert.equal(originOf(u), '', u)
  assert.equal(requestPolicy('notifications', originOf('data:text/html,x')), 'deny')
  // one rule: the URL policy reads origins the same way
  assert.equal(typeof policy.originOf, 'function', 'urlPolicy.ts has the same origin helper')
  for (const u of ['swyr://note/', `${EXT_A}/a.html`, 'https://a.test:8443/x', 'http://127.0.0.1:9/', 'file:///tmp/a.html', 'data:text/html,x', 'about:blank', 'swyr:nohost', '']) {
    assert.equal(policy.originOf(u), originOf(u), u)
  }
})

await part('E2 an extension page opens only its own pages', async () => {
  assert.equal(webContentMayOpen(`${EXT_A}/options.html`, `${EXT_A}/popup.html`), true, 'its own page')
  assert.equal(webContentMayOpen(`${EXT_B}/options.html`, `${EXT_A}/popup.html`), false, "another extension's page")
  assert.equal(webContentMayOpen(`${EXT_A}/options.html`, 'https://evil.test/'), false)
})

// ----- local servers
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-security-hunt-'))
function makeCert(name, names) {
  const key = path.join(dir, `${name}.key`)
  const crt = path.join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
  const pem = fs.readFileSync(crt, 'utf8')
  return { key: fs.readFileSync(key, 'utf8'), cert: pem, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64') }
}
const good = makeCert('good', ['bank.example.com', 'shop.example.com'])
// portal.example.com gets a certificate nobody trusts: its https fails, as a portal's usually does
const bad = makeCert('bad', ['portal.example.com'])

const seen = []
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`
const probe = { to: '', open: false }
let HP = 0
const plain = http.createServer((req, res) => {
  const host = hostOnly(req.headers.host)
  const p = new URL(req.url, 'http://x').pathname
  seen.push(['http', host, p])
  if (p === '/probe') {
    if (probe.open) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>')
    }
    res.writeHead(302, { location: probe.to })
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  if (p === '/sa-top') return res.end(page('sa top', `<iframe id="f" src="http://localhost:${HP}/sa-frame" style="width:400px;height:300px"></iframe>`))
  if (p === '/sa-frame')
    return res.end(
      page(
        'sa frame',
        `<script>
window.__r = {}
document.hasStorageAccess().then((v) => (window.__r.before = v))
</script>`
      )
    )
  res.end(page(`plain ${host}`))
})
const secure = https.createServer(
  {
    key: good.key,
    cert: good.cert,
    SNICallback: (name, cb) => cb(null, tls.createSecureContext(name === 'portal.example.com' ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert }))
  },
  (req, res) => {
  const host = hostOnly(req.headers.host)
  seen.push(['https', host, new URL(req.url, 'https://x').pathname])
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(page(`secure ${host}`))
  }
)
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
HP = plain.address().port
const SP = secure.address().port
const A = (p) => `http://127.0.0.1:${HP}${p}`
const B = (p) => `http://localhost:${HP}${p}`

process.env.SWYR_TEST_HOST_RULES = ['*.example.com'].map((h) => `MAP ${h} 127.0.0.1`).join(',')
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = good.fingerprint
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_WARM_TABS ??= '4'

// file pages for E4 (a temporary folder, never the person's files)
const files = path.join(dir, 'files')
fs.mkdirSync(files)
for (const n of ['one', 'two']) fs.writeFileSync(path.join(files, `${n}.html`), page(`file ${n}`, `<p>${n}</p>`))
const FILE_ONE = 'file://' + path.join(files, 'one.html')
const FILE_TWO = 'file://' + path.join(files, 'two.html')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-security-hunt-profile-'))
let t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const urls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL(), title: w.getTitle() })))
async function waitPage(pred, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const hit = (await urls()).find(pred)
    if (hit) return hit
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify((await urls()).map((u) => u.url))}`)
}
const interstitialFor = (httpUrl) => (p) => p.url.startsWith('swyr://error') && new URL(p.url).searchParams.get('https') === '1' && new URL(p.url).searchParams.get('url') === httpUrl
const seenFor = (scheme, host, p) => seen.filter(([s, h, x]) => s === scheme && h === host && (!p || x === p))
const tabJs = (prefix, js) =>
  ev(({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : '(no tab)'
  }, [prefix, js])
const permOverlay = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading
  }, 'loaded ' + url)
  await sleep(300)
  return itemId
}
async function noPrompt(ms, label) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const o = permOverlay(await t.state())
    assert.equal(o, null, `${label}: ${JSON.stringify(o)}`)
    await sleep(150)
  }
}
const waitPrompt = (label, ms = 8000) => t.waitFor((s) => permOverlay(s), label, ms).then(permOverlay)
/** answer the prompt on screen once it has been there past the arm delay */
async function answer(p, allow) {
  await sleep(700)
  return t.dispatch('permission.respond', { allow, promptId: p.promptId })
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const W = (await t.state()).windows[0].id

  await part('E1 the note page gets the microphone; the shell may write to the clipboard', async () => {
    await open('swyr://note')
    const mic = await tabJs('swyr://note', `navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); return 'ok' }, (e) => 'refused ' + e.name)`)
    assert.equal(mic, 'ok', 'the note page asks for the microphone (its policy: allowed without a prompt)')
    // asked through the permission check only: nothing is written to the clipboard
    const shell = await ev((_e, id) => globalThis.__swyr.shellEvalIn(id, `navigator.permissions.query({ name: 'clipboard-write' }).then((s) => s.state, (e) => 'error ' + e.name)`), W)
    assert.equal(shell, 'granted', "swyr's own sidebar may write to the clipboard")
  })

  await part('E3 client certificates: Cancel by default, both sites named, background tabs wait, other sites refused', async () => {
    const emit = (a) =>
      ev(({ app, webContents }, a) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(a.prefix))
        const cert = (n) => ({
          subjectName: `Test User ${n}`,
          issuerName: 'Test Issuing CA',
          serialNumber: String(1000 + n),
          validStart: 1700000000,
          validExpiry: 2000000000,
          fingerprint: `sha256/hunt${n}`,
          data: '',
          subject: { commonName: `Test User ${n}`, organizations: [], organizationUnits: [], locality: '', state: '', country: '' },
          issuer: { commonName: 'Test Issuing CA', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
        })
        const list = Array.from({ length: a.count }, (_x, i) => cert(i + 1))
        globalThis.__huntCerts ??= {}
        const slot = (globalThis.__huntCerts[a.key] = { called: false, picked: null })
        app.emit('select-client-certificate', { preventDefault() {} }, wc, a.url, list, (c) => {
          slot.called = true
          slot.picked = c ? c.fingerprint : null
        })
        return Boolean(wc)
      }, a)
    const result = (key) => ev((_e, k) => globalThis.__huntCerts[k], key)
    const until = async (key, ms = 5000) => {
      for (let i = 0; i < ms / 100; i++) {
        const r = await result(key)
        if (r.called) return r
        await sleep(100)
      }
      return result(key)
    }
    const answers = (list) => ev((_e, l) => globalThis.__swyr.clientCertAnswers(l), list)
    const log = () => ev(() => globalThis.__swyr.clientCertLog())

    // a tab on shop.example.com (loaded over https) asks for a certificate for a host of the same site
    await open(`http://shop.example.com:${HP}/cert`)
    const SHOP = `https://shop.example.com:${SP}/cert`
    await waitPage((p) => p.url === SHOP, 'the shop page')
    await answers([1])
    assert.ok(await emit({ key: 'a', prefix: SHOP, url: 'https://pay.shop.example.com/login', count: 3 }))
    let r = await until('a')
    assert.deepEqual(r, { called: true, picked: 'sha256/hunt2' })
    let l = (await log()).at(-1)
    assert.equal(l.how, 'asked')
    const sheet = l.sheet
    assert.ok(sheet, 'the sheet the person would see is recorded: ' + JSON.stringify(l))
    assert.equal(sheet.buttons[sheet.cancelId], 'Cancel')
    assert.equal(sheet.defaultId, sheet.cancelId, 'Enter and Space answer Cancel, never the first certificate')
    assert.match(sheet.detail, /pay\.shop\.example\.com/, 'names the asking host')
    assert.match(sheet.detail, /shop\.example\.com.*tab|tab.*shop\.example\.com/, 'names the site of the tab: ' + sheet.detail)

    // the same host again: remembered; another host of the same site: asked again
    await emit({ key: 'b', prefix: SHOP, url: 'https://pay.shop.example.com/again', count: 3 })
    assert.deepEqual(await until('b'), { called: true, picked: 'sha256/hunt2' })
    assert.equal((await log()).at(-1).how, 'remembered')
    await answers([null])
    await emit({ key: 'c', prefix: SHOP, url: 'https://www.shop.example.com/', count: 3 })
    assert.deepEqual(await until('c'), { called: true, picked: null })
    assert.equal((await log()).at(-1).how, 'asked', 'a remembered choice is not used for another host')

    // a request for another site while the tab shows this one (a frame or a sub-resource): refused, never asked
    await answers([0])
    const before = (await log()).length
    await emit({ key: 'd', prefix: SHOP, url: 'https://other-site.test/', count: 2 })
    r = await until('d')
    assert.deepEqual(r, { called: true, picked: null }, 'another site gets no certificate: ' + JSON.stringify(r))
    l = (await log()).slice(before)
    assert.ok(l.length === 1 && l[0].how === 'refused', 'refused without a sheet: ' + JSON.stringify(l))
    await answers([])

    // a background tab asks: nothing until the person goes to that tab, then its own sheet
    const bgId = await open(B('/cert-bg'))
    await open(A('/front'))
    await answers([0])
    const n0 = (await log()).length
    await emit({ key: 'e', prefix: B('/cert-bg'), url: `https://localhost:${SP}/`, count: 2 })
    await sleep(1500)
    r = await result('e')
    assert.equal(r.called, false, 'a background tab is not asked over the tab in front: ' + JSON.stringify(await log()))
    assert.equal((await log()).length, n0)
    await t.dispatch('tab.activate', { id: bgId })
    r = await until('e')
    assert.deepEqual(r, { called: true, picked: 'sha256/hunt1' }, 'asked once its tab is in front')
    await answers([])
  })

  await part('E4 a permission for a local file is not remembered for every local file', async () => {
    await open(FILE_ONE)
    const ask = `window.__p = null; Notification.requestPermission().then((p) => (window.__p = p)); 1`
    await tabJs(FILE_ONE, ask)
    let p = await waitPrompt('the prompt for the first file')
    assert.equal(await answer(p, true), true)
    for (let i = 0; i < 30 && !(await tabJs(FILE_ONE, 'window.__p')); i++) await sleep(100)
    assert.equal(await tabJs(FILE_ONE, 'window.__p'), 'granted', 'the file that asked is given it')
    await sleep(300)
    assert.deepEqual((await t.state()).settings.sitePermissions?.['file://'], undefined, 'nothing stored for every local file')
    // another file asks: a prompt of its own, not the first file's answer
    await open(FILE_TWO)
    await tabJs(FILE_TWO, ask)
    await sleep(800)
    assert.notEqual(await tabJs(FILE_TWO, 'window.__p'), 'granted', 'another local file was given the first one\'s answer')
    p = await waitPrompt('the prompt for the second file')
    assert.equal(await answer(p, false), true)
    // the first file loaded again (a new document) asks again
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === FILE_ONE)?.id })
    await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.reload(), FILE_ONE)
    await sleep(1500)
    await tabJs(FILE_ONE, ask)
    p = await waitPrompt('the reloaded file asks again')
    assert.equal(await answer(p, false), true)
  })

  await part('E5 a prompt shows only while its tab is in front', async () => {
    const asker = await open(A('/ask5'))
    const front = await open(B('/front5'))
    await tabJs(A('/ask5'), `window.__p = null; Notification.requestPermission().then((p) => (window.__p = p)); 1`)
    await noPrompt(1500, 'a background tab\'s prompt over the tab in front')
    await t.dispatch('tab.activate', { id: asker })
    let p = await waitPrompt('the prompt once its tab is in front')
    assert.equal(p.host, `127.0.0.1:${HP}`)
    // the person goes back to the other tab: the question waits, unanswered
    await t.dispatch('tab.activate', { id: front })
    await t.waitFor((s) => !permOverlay(s), 'the prompt leaves with its tab')
    assert.equal(await tabJs(A('/ask5'), 'window.__p'), null, 'not answered by switching tabs')
    await t.dispatch('tab.activate', { id: asker })
    p = await waitPrompt('back with its tab')
    assert.equal(await answer(p, false), true)
    for (let i = 0; i < 30 && !(await tabJs(A('/ask5'), 'window.__p')); i++) await sleep(100)
    assert.equal(await tabJs(A('/ask5'), 'window.__p'), 'denied')
  })

  await part('E6 a prompt ignores a click or key press in its first moments; Enter never allows', async () => {
    await open(B('/ask6'))
    // the page asks; the moment the prompt is drawn, a click lands on Allow (as a click meant for the page would)
    const clicked = await ev(async ({ webContents }, prefix) => {
      const tab = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(prefix))
      const overlay = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
      void tab.executeJavaScript(`window.__p = null; Notification.requestPermission().then((p) => (window.__p = p)); 1`, true)
      const find = `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Allow'); if (!b) return null; const r = b.getBoundingClientRect(); return r.width ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null })()`
      const t0 = Date.now()
      while (Date.now() - t0 < 8000) {
        const at = await overlay.executeJavaScript(find)
        if (at) {
          overlay.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y })
          overlay.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
          overlay.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
          return at
        }
        await new Promise((r) => setTimeout(r, 15))
      }
      return null
    }, B('/ask6'))
    assert.ok(clicked, 'the prompt was drawn')
    await sleep(800)
    assert.equal(await tabJs(B('/ask6'), 'window.__p'), null, 'a click as the prompt appeared answered it')
    assert.ok(permOverlay(await t.state()), 'the prompt is still up')
    // Enter on the focused Allow button, well after the prompt appeared: still no answer
    await ev(({ webContents }) => {
      const overlay = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
      return overlay.executeJavaScript(`[...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Allow').focus(); 1`)
    })
    await ev(({ webContents }) => {
      const overlay = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
      overlay.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' })
      overlay.sendInputEvent({ type: 'char', keyCode: '\r' })
      overlay.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' })
    })
    await sleep(800)
    assert.equal(await tabJs(B('/ask6'), 'window.__p'), null, 'Enter answered Allow')
    assert.ok(permOverlay(await t.state()), 'the prompt is still up after Enter')
    // a click once the prompt has been on screen a moment answers it
    const late = await ev(async ({ webContents }) => {
      const overlay = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
      const at = await overlay.executeJavaScript(`(() => { const r = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Block').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
      overlay.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y })
      overlay.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
      overlay.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
      return at
    })
    assert.ok(late)
    for (let i = 0; i < 30 && !(await tabJs(B('/ask6'), 'window.__p')); i++) await sleep(100)
    assert.equal(await tabJs(B('/ask6'), 'window.__p'), 'denied', 'a click after the first moments answers')
  })

  await part('E7 storage access in a frame of another site (not reproducible: the frame already has its cookies)', async () => {
    // the frame's site sets a cookie as a top-level page first
    await open(B('/cookie-home'))
    await tabJs(B('/cookie-home'), `document.cookie = 'hunt_tp=1; Path=/; SameSite=None; Secure'; document.cookie`)
    await open(A('/sa-top'))
    const frameJs = (js) =>
      ev(({ webContents }, [prefix, code]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(prefix))
        const f = wc?.mainFrame.framesInSubtree.find((x) => x.url.includes('/sa-frame'))
        return f ? f.executeJavaScript(code, true) : '(no frame)'
      }, [A('/sa-top'), js])
    let r = null
    for (let i = 0; i < 30 && !(r && 'before' in r); i++) {
      r = await frameJs('window.__r')
      await sleep(100)
    }
    // before asking anything, the embedded site already reads its unpartitioned cookie (third-party cookies are on,
    // as in Chrome by default): a grant cannot give it more cookie access than it has
    assert.equal(r.before, true, 'hasStorageAccess before asking: ' + JSON.stringify(r))
    assert.match(await frameJs('document.cookie'), /hunt_tp=1/, 'the frame reads its own site\'s cookie before asking')
    // asked with a click in the frame: it resolves without a prompt, as Chrome does while third-party cookies are on
    const sa = await frameJs(`document.requestStorageAccess().then(() => 'resolved', (e) => 'rejected ' + e.name)`)
    assert.equal(sa, 'resolved')
    assert.equal(permOverlay(await t.state()), null)
    assert.ok(requestPolicy('storage-access', 'https://a.test') === 'allow' || requestPolicy('storage-access', 'https://a.test') === 'ask')
    console.log('security-hunt: E7 not reproducible: the frame had hasStorageAccess() true and read its unpartitioned cookie before asking')
  })

  await part('E8 a captive portal answer does not take a site out of HTTPS-first', async () => {
    // the check page names a public site with working https as its "sign-in page"
    probe.to = `http://bank.example.com:${HP}/`
    probe.open = false
    assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: A('/probe') }), 'portal')
    await t.dispatch('tab.new', { url: `http://bank.example.com:${HP}/visit` })
    await waitPage((p) => p.url === `https://bank.example.com:${SP}/visit`, 'the site is still tried over https')
    assert.equal(seenFor('http', 'bank.example.com', '/visit').length, 0, 'no plain http request for it')
    // even from the Sign in row, a site whose https works opens over https
    await t.dispatch('network.captiveSignIn')
    await waitPage((p) => p.url === `https://bank.example.com:${SP}/`, 'the sign-in tab over https')
    assert.equal(seenFor('http', 'bank.example.com', '/').length, 0)

    // a real portal: plain http, no working https
    probe.to = `http://portal.example.com:${HP}/login`
    assert.equal(await t.dispatch('network.captiveCheck'), 'portal')
    // another tab going there is not exempt: the usual notice
    await t.dispatch('tab.new', { url: `http://portal.example.com:${HP}/elsewhere` })
    await waitPage(interstitialFor(`http://portal.example.com:${HP}/elsewhere`), 'the notice outside the sign-in tab')
    assert.equal(seenFor('http', 'portal.example.com', '/elsewhere').length, 0)
    // the tab the person opens from the Sign in row shows the portal's page, without a notice
    await t.dispatch('network.captiveSignIn')
    const signIn = await waitPage((p) => p.url === `http://portal.example.com:${HP}/login` && p.title === 'plain portal.example.com', 'the portal page in the sign-in tab')
    // signed in: the check page answers Success, and the exemption ends with the portal
    probe.open = true
    assert.equal(await t.dispatch('network.captiveCheck'), 'open')
    await ev(({ webContents }, [id, u]) => webContents.fromId(id).loadURL(u).catch(() => undefined), [signIn.id, `http://portal.example.com:${HP}/after`])
    await waitPage(interstitialFor(`http://portal.example.com:${HP}/after`), 'the notice once the portal is gone')
    assert.equal(seenFor('http', 'portal.example.com', '/after').length, 0)
  })
} finally {
  await t.close()
}

// E4, second launch: a grant stored for every local file by an earlier version is dropped when swyr starts
await part('E4 stored file:// grants are dropped at start', async () => {
  const file = path.join(userData, 'state.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  st.settings.sitePermissions = { ...(st.settings.sitePermissions ?? {}), 'file://': { camera: 'allow', notifications: 'allow' }, 'https://kept.test': { camera: 'allow' } }
  fs.writeFileSync(file, JSON.stringify(st))
  t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  try {
    const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
    assert.equal(s.settings.sitePermissions?.['file://'], undefined, 'the grant for every local file is gone: ' + JSON.stringify(s.settings.sitePermissions))
    assert.deepEqual(s.settings.sitePermissions?.['https://kept.test'], { camera: 'allow' }, 'a site\'s own grant stays')
  } finally {
    await t.close()
  }
})

plain.close()
secure.close()
plain.closeAllConnections?.()
secure.closeAllConnections?.()
if (failures.length) {
  console.log('security-hunt: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('security-hunt: all passed')
