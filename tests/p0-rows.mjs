// Checks for P0 rows of tests/requirements.json that a hidden run can prove, one hidden launch, local servers only:
//   SRCH-02 a custom search engine typed into Settings (an address with %s) is kept and used by the command bar
//   SRCH-03 live suggestions in the command bar and the address field, fetched by main from a local stand-in for the
//           engine's suggest address; a custom engine's own suggestions address from Settings; Kagi's mapping
//   FILE-06 a finished download opens with one click in the downloads panel, and Show in Finder reveals it
//           (test runs record what would open instead of putting another app on screen)
//   NET-06  after the Mac wakes (powerMonitor resume) or comes back online, tabs left on a network error page load
//           again and an interrupted download resumes where it stopped
//   DEV-01  after Allow, a call site gets the camera (Chromium's fake capture device, never the real camera)
//   DEV-02  after Allow, a call site gets the microphone (the fake device's audio)
//   SIGN-04 a SAML-style single sign-on: multi-hop redirects to an identity provider on another site, its sign-in
//           form, an auto-submitted cross-site POST back to the service, and a second sign-in that skips the form
//   CERT-01 a site that asks for a client certificate: swyr asks which one (never the first one silently), remembers
//           the answer for the site, Cancel sends none, and nothing but a web page in a tab is answered
// P0_ONLY=<row id>[,<row id>] runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { suggestEndpoint } from '../src/shared/commandbarRank.ts'
// (looked up, not imported by name, so a missing helper fails its part instead of the whole run)
const urlHelpers = await import('../src/shared/url.ts')
const missing = (name) => () => {
  throw new Error(`src/shared/url.ts has no ${name}`)
}
const cleanSearchTemplate = urlHelpers.cleanSearchTemplate ?? missing('cleanSearchTemplate')
const cleanSuggestTemplate = urlHelpers.cleanSuggestTemplate ?? missing('cleanSuggestTemplate')

watchdog('p0-rows', 8)
const step = (name) => console.log('p0-rows:', name)
const only = (process.env.P0_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  step(name)
  try {
    await fn()
    console.log('p0-rows: PASS', name)
  } catch (err) {
    console.log('p0-rows: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

// ----- the site (127.0.0.1) and the identity provider (localhost: another site)
const BIG = Buffer.alloc(400 * 1024)
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + 7) & 0xff
let bigMode = 'cut'
const bigRequests = []
const suggestHits = []
const ssoLog = []
let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const IDP = (p) => `http://localhost:${port}${p}`
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')))
const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
const readBody = (req) => new Promise((r) => {
  let b = ''
  req.on('data', (d) => (b += d))
  req.on('end', () => r(new URLSearchParams(b)))
})
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const host = (req.headers.host || '').split(':')[0]
  const p = u.pathname
  // --- suggestions stand-ins (OpenSearch JSON)
  if (p === '/ac' || p === '/custom-ac') {
    const q = u.searchParams.get('q') || ''
    suggestHits.push({ path: p, q, cookie: req.headers.cookie || '' })
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify([q, p === '/ac' ? [`${q} one`, `${q} two`] : [`${q} custom`]]))
  }
  if (p === '/find') return html(res, `<!doctype html><title>found ${u.searchParams.get('q')}</title><h1>results</h1>`)
  // --- downloads
  if (p === '/report.txt') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' })
    return res.end('quarterly report\n')
  }
  if (p === '/big.bin') {
    const range = /bytes=(\d+)-/.exec(req.headers.range || '')
    const start = range ? Number(range[1]) : 0
    bigRequests.push({ mode: bigMode, start })
    const headers = { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="big.bin"', etag: '"big-v1"', 'accept-ranges': 'bytes', 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }
    if (range) {
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${BIG.length - 1}/${BIG.length}`, 'content-length': BIG.length - start })
    } else res.writeHead(200, { ...headers, 'content-length': BIG.length })
    if (bigMode === 'ok') return res.end(BIG.subarray(start))
    // the network drops: the first answer stops at 100 KB, later ones before any byte
    res.write(start === 0 ? BIG.subarray(0, 100 * 1024) : Buffer.alloc(0))
    return setTimeout(() => req.socket.destroy(), 50)
  }
  // --- calls
  if (p === '/call') return html(res, `<!doctype html><title>Call</title><h1>call</h1><script>
window.__media = {}
window.grab = (name, constraints) => {
  window.__media[name] = 'pending'
  navigator.mediaDevices.getUserMedia(constraints).then((s) => {
    window.__media[name] = { ok: true, video: s.getVideoTracks().map((t) => ({ state: t.readyState, label: t.label })), audio: s.getAudioTracks().map((t) => ({ state: t.readyState, label: t.label })) }
    s.getTracks().forEach((t) => t.stop())
  }, (e) => { window.__media[name] = { ok: false, name: e.name, message: e.message } })
}
</script>`)
  // --- single sign-on: the service (127.0.0.1)
  if (host === '127.0.0.1' && p === '/app') {
    const who = cookies(req).sp_session
    if (!who) {
      ssoLog.push('sp:app-anonymous')
      res.writeHead(302, { location: '/saml/login?return=%2Fapp' })
      return res.end()
    }
    return html(res, `<!doctype html><title>App for ${who}</title><h1 id="who">${who}</h1>`)
  }
  if (host === '127.0.0.1' && p === '/saml/login') {
    ssoLog.push('sp:login')
    const reqId = 'req' + Date.now()
    res.writeHead(302, { location: IDP(`/saml2?SAMLRequest=${reqId}&RelayState=${encodeURIComponent(u.searchParams.get('return') || '/app')}`) })
    return res.end()
  }
  if (host === '127.0.0.1' && p === '/saml/acs' && req.method === 'POST') {
    const form = await readBody(req)
    ssoLog.push('sp:acs ' + (req.headers.origin || 'no-origin'))
    const assertion = form.get('SAMLResponse') || ''
    const m = /^signed:(\w+):(req\d+)$/.exec(Buffer.from(assertion, 'base64').toString())
    if (!m) {
      res.writeHead(400, { 'content-type': 'text/plain' })
      return res.end('bad assertion')
    }
    res.writeHead(303, { location: form.get('RelayState') || '/app', 'set-cookie': `sp_session=${m[1]}; Path=/; HttpOnly; SameSite=Lax` })
    return res.end()
  }
  if (host === '127.0.0.1' && p === '/logout') {
    res.writeHead(302, { location: '/', 'set-cookie': 'sp_session=; Path=/; Max-Age=0' })
    return res.end()
  }
  // --- single sign-on: the identity provider (localhost)
  if (host === 'localhost' && p === '/saml2') {
    const user = cookies(req).idp_session
    const back = `SAMLRequest=${u.searchParams.get('SAMLRequest')}&RelayState=${encodeURIComponent(u.searchParams.get('RelayState') || '')}`
    if (!user) {
      ssoLog.push('idp:saml2-anonymous')
      // two more hops before the form, as Microsoft's login does (a context hop, then a trailing-slash move)
      res.writeHead(302, { location: `/common/login?ctx=${encodeURIComponent(back)}` })
      return res.end()
    }
    ssoLog.push('idp:saml2-known ' + user)
    const assertion = Buffer.from(`signed:${user}:${u.searchParams.get('SAMLRequest')}`).toString('base64')
    return html(res, `<!doctype html><title>Working...</title><body onload="document.forms[0].submit()">
<form method="POST" action="${A('/saml/acs')}"><input type="hidden" name="SAMLResponse" value="${assertion}"><input type="hidden" name="RelayState" value="${u.searchParams.get('RelayState') || ''}"><noscript><button>Continue</button></noscript></form></body>`)
  }
  if (host === 'localhost' && p === '/common/login') {
    res.writeHead(301, { location: `/common/login/?${u.searchParams.toString()}` })
    return res.end()
  }
  if (host === 'localhost' && p === '/common/login/' && req.method === 'GET') {
    ssoLog.push('idp:form')
    return html(res, `<!doctype html><title>Sign in to your account</title><form id="f" method="POST" action="/common/login/?${u.searchParams.toString()}">
<input name="login" id="login"><input name="passwd" id="passwd" type="password"><button id="next">Sign in</button></form>`)
  }
  if (host === 'localhost' && p === '/common/login/' && req.method === 'POST') {
    const form = await readBody(req)
    ssoLog.push('idp:post ' + form.get('login'))
    if (form.get('passwd') !== 'correct horse') return html(res, '<!doctype html><title>Wrong password</title>')
    // "Stay signed in?": one more POST, then back to the SAML endpoint
    return html(res, `<!doctype html><title>Stay signed in?</title><form method="POST" action="/kmsi?${u.searchParams.toString()}"><input type="hidden" name="user" value="${form.get('login')}"><button id="yes">Yes</button></form>`, {
      'set-cookie': `idp_pending=${form.get('login')}; Path=/; HttpOnly; SameSite=Lax`
    })
  }
  if (host === 'localhost' && p === '/kmsi' && req.method === 'POST') {
    const form = await readBody(req)
    ssoLog.push('idp:kmsi')
    const user = form.get('user')
    res.writeHead(302, { location: `/saml2?${u.searchParams.get('ctx') || ''}`, 'set-cookie': `idp_session=${user}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax` })
    return res.end()
  }
  html(res, `<!doctype html><title>${p}</title><h1>${p}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

// a server that is down at first (connection refused), started on its port later
const flakyPort = await new Promise((r) => {
  const s = http.createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => r(p))
  })
})
const flaky = http.createServer((_req, res) => html(res, '<!doctype html><title>Back online</title><h1>back</h1>'))

process.env.SWYR_WARM_TABS ??= '3'
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_SUGGEST_URL = A('/ac?q={query}')
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-p0-rows-'))
const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-p0-rows-dl-'))
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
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
const typeIn = (prefix, events) =>
  ev(async ({ webContents }, [p, evs]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc) return false
    for (const e of evs) {
      if (e.text) wc.insertText(e.text)
      else wc.sendInputEvent(e)
      await new Promise((r) => setTimeout(r, 30))
    }
    return true
  }, [prefix, events])
const key = (keyCode, modifiers = []) => [
  { type: 'keyDown', keyCode, modifiers },
  { type: 'keyUp', keyCode, modifiers }
]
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
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && it.url
  }, 'loaded ' + url)
  await sleep(200)
  return itemId
}
const setInput = (sel, value) => `(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true }))
  i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })()`
const setSelect = (sel, value) => `(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('change', { bubbles: true })); return i.value === ${JSON.stringify(value)} })()`
const suggestionRows = () => overlayJs(`[...document.querySelectorAll('[data-kind="suggestion"]')].map((r) => r.innerText.trim())`)
const closeBar = async () => {
  await t.dispatch('overlay.close', {})
  await t.waitFor((s) => win(s).overlay?.kind !== 'commandbar', 'bar closed', 5000)
}

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s.windows[0].id
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })

  // ===================================================================== SRCH-02
  await part('SRCH-02 a custom search engine typed into Settings is kept and the command bar searches with it', async () => {
    assert.equal(cleanSearchTemplate('https://search.example/?q=%s'), 'https://search.example/?q=%s')
    assert.equal(cleanSearchTemplate('http://intranet.example/find?q=%s&x=1'), 'http://intranet.example/find?q=%s&x=1')
    assert.equal(cleanSearchTemplate('https://search.example/?q='), null, 'no %s')
    assert.equal(cleanSearchTemplate('javascript:alert(%s)'), null, 'script address')
    assert.equal(cleanSearchTemplate('file:///etc/%s'), null, 'file address')
    assert.equal(cleanSearchTemplate('https://user:pw@search.example/?q=%s'), null, 'credentials')
    await open('swyr://settings')
    const engineSel = '[data-setting="searchEngine"] select'
    assert.equal(await tabEval(`[...document.querySelectorAll(${JSON.stringify(engineSel + ' option')})].some((o) => /custom/i.test(o.textContent))`), true, 'the menu offers a custom engine')
    assert.equal(await tabEval(setSelect(engineSel, 'custom')), true, 'Custom… chosen')
    const field = '[aria-label="Custom search address"]'
    await until(() => tabEval(`Boolean(document.querySelector(${JSON.stringify(field)}))`), (v) => v === true, 'the custom address field appears')
    const before = (await t.state()).settings.searchEngine
    assert.equal(await tabEval(setInput(field, 'https://search.example/?q=')), true)
    await sleep(400)
    assert.equal((await t.state()).settings.searchEngine, before, 'an address without %s is not saved')
    assert.match(await tabEval(`document.querySelector('[data-setting="searchEngineCustom"]').innerText`), /Use an address with %s/, 'the row says the address needs %s')
    const template = A('/find?q=%s')
    assert.equal(await tabEval(setInput(field, template)), true)
    await t.waitFor((s) => s.settings.searchEngine === template, 'custom engine saved')
    assert.equal(await tabEval(`document.querySelector(${JSON.stringify(engineSel)}).selectedOptions[0].textContent`), 'Custom')
    // a bad address straight through settings.set is refused too
    await t.dispatch('settings.set', { searchEngine: 'javascript:alert(%s)' })
    await t.dispatch('settings.set', { searchEngine: 'https://nothing.example/' })
    assert.equal((await t.state()).settings.searchEngine, template, 'settings.set refuses an address without %s or a script address')
    // the command bar searches with it
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'quarterly numbers' }]))
    await sleep(300)
    assert.ok(await typeIn('swyr://overlay', key('Enter')))
    s = await t.waitFor((s) => (active(s)?.url || '').startsWith(A('/find?q=quarterly')), 'searched with the custom engine')
    assert.equal(active(s).url, A('/find?q=quarterly%20numbers'))
  })

  // ===================================================================== SRCH-03
  await part('SRCH-03 suggestions appear as you type, in the command bar and the address field, from the engine and from a custom engine', async () => {
    assert.equal(suggestEndpoint('https://kagi.com/search?q=%s'), 'https://kagisuggest.com/api/autosuggest?q={query}', 'Kagi is mapped')
    assert.equal(cleanSuggestTemplate('https://s.example/ac?q=%s'), 'https://s.example/ac?q={query}')
    assert.equal(cleanSuggestTemplate('https://s.example/ac'), null)
    assert.equal(cleanSuggestTemplate('javascript:%s'), null)
    await t.dispatch('settings.set', { searchEngine: 'https://duckduckgo.com/?q=%s' })
    // the command bar
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'alpaca' }]))
    let rows = await until(suggestionRows, (r) => Array.isArray(r) && r.includes('alpaca one'), 'engine suggestions in the command bar')
    assert.ok(rows.includes('alpaca two'), JSON.stringify(rows))
    assert.ok(suggestHits.some((h) => h.path === '/ac' && h.q === 'alpaca' && h.cookie === ''), 'main asked the suggest address, without cookies: ' + JSON.stringify(suggestHits))
    await closeBar()
    // the address field (Cmd+L on a page: the bar in "current" mode, the URL selected)
    await open(A('/page-for-address'))
    await t.dispatch('commandbar.open', { mode: 'current' })
    s = await t.waitFor((s) => win(s).overlay?.kind === 'commandbar' && win(s).overlay.mode === 'current', 'address field open')
    await until(() => overlayJs(`(() => { const el = document.querySelector('[cmdk-input]'); return document.activeElement === el && el.selectionEnd - el.selectionStart === el.value.length && el.value.length > 0 })()`), (v) => v === true, 'URL selected')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'badger' }]))
    await until(suggestionRows, (r) => Array.isArray(r) && r.includes('badger one'), 'engine suggestions in the address field')
    await closeBar()
    // a custom engine with its own suggestions address, typed into Settings
    await t.dispatch('settings.set', { searchEngine: A('/find?q=%s') })
    await open('swyr://settings')
    const sugField = '[aria-label="Suggestions address"]'
    await until(() => tabEval(`Boolean(document.querySelector(${JSON.stringify(sugField)}))`), (v) => v === true, 'the suggestions address field shows for a custom engine')
    assert.equal(await tabEval(setInput(sugField, A('/custom-ac?q=%s'))), true)
    await t.waitFor((s) => s.settings.searchSuggest === A('/custom-ac?q=%s'), 'suggestions address saved')
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'cobalt' }]))
    rows = await until(suggestionRows, (r) => Array.isArray(r) && r.includes('cobalt custom'), 'the custom engine suggestions')
    assert.ok(!rows.includes('cobalt one'), 'not the stand-in for the built-in engines: ' + JSON.stringify(rows))
    await closeBar()
  })

  // ===================================================================== FILE-06
  await part('FILE-06 one click on a finished download opens it, and Show in Finder reveals it', async () => {
    await t.dispatch('tab.new', { url: A('/report.txt') })
    s = await t.waitFor((s) => (s.downloads || []).some((d) => d.filename === 'report.txt' && d.state === 'completed'), 'report.txt downloaded')
    const d = s.downloads.find((x) => x.filename === 'report.txt')
    assert.equal(fs.readFileSync(d.path, 'utf8'), 'quarterly report\n')
    await t.dispatch('downloads.open', { show: true })
    const rect = (sel) =>
      ev((_e, [w, q]) => globalThis.__swyr.shellEvalIn(w, `(() => { const el = document.querySelector(${JSON.stringify(q)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, disabled: el.disabled } })()`), [W, sel])
    const click = (p) =>
      ev((_e, [w, x, y]) => globalThis.__swyr.sendInputIn(w, 'shell', [
        { type: 'mouseMove', x, y },
        { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
        { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
      ]), [W, Math.round(p.x), Math.round(p.y)])
    const openBtn = await until(() => rect(`[data-download="${d.id}"] [data-download-open]`), (r) => r && !r.disabled, 'the row in the downloads panel')
    assert.equal(await click(openBtn), true)
    let log = await until(() => ev(() => globalThis.__swyr.shellLog()), (l) => l.length >= 1, 'one click opened it')
    assert.deepEqual(log, [{ action: 'open', path: d.path }])
    const reveal = await rect(`[data-download="${d.id}"] [title="Show in Finder"]`)
    assert.ok(reveal, 'Show in Finder button')
    assert.equal(await click(reveal), true)
    log = await until(() => ev(() => globalThis.__swyr.shellLog()), (l) => l.length >= 2, 'Show in Finder')
    assert.deepEqual(log[1], { action: 'reveal', path: d.path })
    await t.dispatch('downloads.open', { show: false })
  })

  // ===================================================================== NET-06
  await part('NET-06 after wake or reconnect, tabs on a network error page load again and an interrupted download resumes', async () => {
    const flakyUrl = `http://127.0.0.1:${flakyPort}/`
    await t.dispatch('tab.new', { url: flakyUrl })
    s = await t.waitFor((s) => active(s)?.url === flakyUrl, 'the tab for the server that is down')
    const errTab = win(s).activeItemId
    // the tab keeps the failed address; its contents show swyr's error page
    await until(() => tabEval('location.href'), (v) => typeof v === 'string' && v.startsWith('swyr://error'), 'the error page while the server is down')
    // a download the network cuts
    bigMode = 'cut'
    await t.dispatch('tab.new', { url: A('/big.bin') })
    s = await t.waitFor((s) => (s.downloads || []).some((d) => d.filename.startsWith('big') && d.state === 'interrupted'), 'the download is interrupted', 20000)
    await sleep(1500)
    s = await t.state()
    let big = s.downloads.find((d) => d.filename.startsWith('big'))
    assert.equal(big.state, 'interrupted', 'still interrupted: ' + JSON.stringify(big))
    assert.ok(big.receivedBytes >= 100 * 1024 && big.receivedBytes < BIG.length, 'part of it arrived: ' + big.receivedBytes)
    // the network comes back, then the Mac wakes
    await new Promise((r) => flaky.listen(flakyPort, '127.0.0.1', r))
    bigMode = 'ok'
    const requestsBefore = bigRequests.length
    await ev(({ powerMonitor }) => powerMonitor.emit('resume'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === errTab)?.url === flakyUrl && s.items.find((i) => i.id === errTab)?.title === 'Back online', 'the error tab loaded again', 15000)
    s = await t.waitFor((s) => s.downloads.find((d) => d.id === big.id)?.state === 'completed', 'the download resumed and finished', 20000)
    big = s.downloads.find((d) => d.id === big.id)
    const resumed = bigRequests.slice(requestsBefore)
    assert.ok(resumed.length >= 1 && resumed[0].start > 0, 'resumed with a range request, not from zero: ' + JSON.stringify(resumed))
    assert.ok(Buffer.compare(fs.readFileSync(big.path), BIG) === 0, 'the file is whole and correct')
  })

  // ===================================================================== DEV-01 / DEV-02
  const media = (name) => tabEval(`window.__media[${JSON.stringify(name)}] ?? null`)
  const prompt = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
  const fake = await ev(({ app }) => app.commandLine.hasSwitch('use-fake-device-for-media-stream'))
  await part('DEV-01 after Allow, a call site gets a live camera track', async () => {
    assert.equal(fake, true, 'test runs use the fake capture device (never the real camera)')
    await open(A('/call'))
    await tabEval(`grab('cam', { video: true }); 1`)
    s = await t.waitFor((s) => prompt(s)?.permission === 'camera', 'camera prompt', 8000)
    assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: prompt(s).promptId }), true)
    const r = await until(() => media('cam'), (v) => v && v !== 'pending', 'getUserMedia video')
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.video.length, 1)
    assert.equal(r.video[0].state, 'live')
  })
  await part('DEV-02 after Allow, a call site gets a live microphone track, and both answers stick', async () => {
    assert.equal(fake, true, 'test runs use the fake capture device (never the real microphone)')
    if (!(await tabEval(`location.pathname === '/call'`))) await open(A('/call'))
    await tabEval(`grab('mic', { audio: true }); 1`)
    s = await t.waitFor((s) => prompt(s)?.permission === 'microphone', 'microphone prompt', 8000)
    assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: prompt(s).promptId }), true)
    let r = await until(() => media('mic'), (v) => v && v !== 'pending', 'getUserMedia audio')
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.audio.length, 1)
    assert.equal(r.audio[0].state, 'live')
    // a call asks for both: no prompt again, both tracks
    await tabEval(`grab('both', { video: true, audio: true }); 1`)
    r = await until(() => media('both'), (v) => v && v !== 'pending', 'getUserMedia both')
    assert.equal(r.ok, true, JSON.stringify(r))
    assert.equal(r.video.length + r.audio.length, 2)
    assert.equal(prompt(await t.state()), null, 'no second prompt')
  })

  // ===================================================================== SIGN-04
  await part('SIGN-04 a SAML sign-in through redirects, the provider form and a cross-site POST back completes and stays signed in', async () => {
    const id = await t.dispatch('tab.new', { url: A('/app') })
    s = await t.waitFor((s) => (s.items.find((i) => i.id === id)?.url || '').startsWith(IDP('/common/login/')) && s.items.find((i) => i.id === id)?.title === 'Sign in to your account', 'the identity provider form')
    await t.waitIdle()
    await tabEval(`document.getElementById('login').value = 'alice'; document.getElementById('passwd').value = 'correct horse'; document.getElementById('next').click(); 1`)
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Stay signed in?', 'stay signed in')
    await t.waitIdle()
    await tabEval(`document.getElementById('yes').click(); 1`)
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'App for alice', 'back at the service, signed in', 15000)
    assert.equal(s.items.find((i) => i.id === id).url, A('/app'), 'the tab shows the service address')
    assert.ok(ssoLog.some((l) => l.startsWith('sp:acs ') && l.includes('localhost')), 'the cross-site POST reached the service: ' + ssoLog.join(', '))
    // signed out of the service only: the provider's session signs in again without its form
    const formsBefore = ssoLog.filter((l) => l === 'idp:form').length
    await open(A('/logout'))
    const id2 = await t.dispatch('tab.new', { url: A('/app') })
    s = await t.waitFor((s) => s.items.find((i) => i.id === id2)?.title === 'App for alice', 'signed in again through the provider session', 15000)
    assert.equal(ssoLog.filter((l) => l === 'idp:form').length, formsBefore, 'no second form')
    assert.ok(ssoLog.includes('idp:saml2-known alice'))
  })

  // ===================================================================== CERT-01
  await part('CERT-01 a client certificate request asks which certificate, remembers it per site, and Cancel sends none', async () => {
    await open(A('/needs-cert'))
    const ask = (a) =>
      ev(({ app, webContents }, a) => {
        const wc = a.shell
          ? webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://shell'))
          : webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(a.prefix))
        const cert = (n) => ({
          subjectName: `Test User ${n}`,
          issuerName: 'Test Issuing CA',
          serialNumber: String(1000 + n),
          validStart: 1700000000,
          validExpiry: 2000000000,
          fingerprint: `sha256/cert${n}`,
          data: '',
          subject: { commonName: `Test User ${n}`, organizations: ['Example U'], organizationUnits: [], locality: '', state: '', country: '' },
          issuer: { commonName: 'Test Issuing CA', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
        })
        const list = Array.from({ length: a.count }, (_x, i) => cert(i + 1))
        return new Promise((resolve) => {
          const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
          const timer = setTimeout(() => resolve({ prevented: event.defaultPrevented, called: false }), 5000)
          app.emit('select-client-certificate', event, wc, a.url, list, (c) => {
            clearTimeout(timer)
            resolve({ prevented: event.defaultPrevented, called: true, picked: c ? c.fingerprint : null })
          })
        })
      }, a)
    const answers = (list) => ev((_e, l) => globalThis.__swyr.clientCertAnswers(l), list)
    const log = () => ev(() => globalThis.__swyr.clientCertLog())
    // several certificates: the person picks the second (the request is for the site the tab shows: a request for
    // another site, a frame or a sub-resource of it, is refused without asking)
    await answers([1])
    let r = await ask({ prefix: A('/needs-cert'), url: 'https://127.0.0.1:9443/', count: 3 })
    assert.deepEqual(r, { prevented: true, called: true, picked: 'sha256/cert2' })
    let l = await log()
    assert.equal(l.at(-1).how, 'asked')
    assert.equal(l.at(-1).certificates, 3)
    assert.match(l.at(-1).labels.join('|'), /Test User 1.*Test Issuing CA/)
    // the same site again: the remembered answer, no question
    r = await ask({ prefix: A('/needs-cert'), url: 'https://127.0.0.1:9443/other', count: 3 })
    assert.deepEqual(r, { prevented: true, called: true, picked: 'sha256/cert2' })
    assert.equal((await log()).at(-1).how, 'remembered')
    // one certificate is not sent silently either: the person is asked; Cancel sends none
    await answers([null])
    const B = (p) => A(p).replace('127.0.0.1', 'localhost')
    await open(B('/needs-cert'))
    r = await ask({ prefix: B('/needs-cert'), url: 'https://localhost:9443/', count: 1 })
    assert.deepEqual(r, { prevented: true, called: true, picked: null })
    l = await log()
    assert.equal(l.at(-1).how, 'asked')
    assert.equal(l.at(-1).picked, false)
    // nothing but a web page in a tab: swyr's own sidebar is refused without asking
    await answers([0])
    r = await ask({ shell: true, url: 'https://127.0.0.1:9443/', count: 2 })
    assert.deepEqual(r, { prevented: true, called: true, picked: null })
    assert.equal((await log()).at(-1).how, 'refused')
    await answers([])
  })
} finally {
  await t.close()
  server.close()
  flaky.close()
}
if (failures.length) {
  console.log('p0-rows: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('p0-rows: all passed')
