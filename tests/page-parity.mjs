// Page parity checks, one hidden launch (plus a restart), local servers only:
//   DEV-03  getDisplayMedia: refused without a click, the picker on a click (answered here through permission.respond),
//           Cancel refuses, a tab share gives a live video track (and tab audio), Block in Site Settings stops it,
//           private windows get the picker too and see only their own tabs, swyr:// pages never may
//   PAGE-03 the image context menu: Open Image in New Tab, Save Image (downloads, dangerous-file rule), Copy Image,
//           Copy Image Address; data:, javascript: and file: images
//   NET-03  Secure DNS: the Settings row and its search entry, the host resolver config, a DNS-over-HTTPS lookup
//           reaching the configured server, refused templates, the choice kept across a restart
//   NET-04  captive portal: a local fake check page; a failed load and a network change probe it, the sidebar row
//           opens the sign-in page in an ordinary tab (no new window), an open network clears it
// No screen is recorded: test runs never use the macOS picker or desktopCapturer (ScreenShare.ts).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import { launch, sleep, tmpDir } from './harness.mjs'
import { requestPolicy, permissionsFor } from '../src/main/sitesettings/SiteSettings.ts'

const step = (name) => console.log('page-parity:', name)
const out = process.env.SWYR_TEST_OUT || tmpDir('swyr-page-parity-out-')
fs.mkdirSync(out, { recursive: true })

// ----- pure checks
step('permission mapping: display-capture is the screen permission; swyr:// pages and extensions never get it')
assert.deepEqual(permissionsFor('display-capture'), ['screen'])
assert.equal(requestPolicy('display-capture', 'swyr://settings'), 'deny')
assert.equal(requestPolicy('display-capture', 'swyr://newtab'), 'deny')
assert.equal(requestPolicy('display-capture', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'), 'deny')
assert.equal(requestPolicy('display-capture', ''), 'deny')
assert.equal(requestPolicy('display-capture', 'https://meet.example'), 'ask')

// ----- a 4 x 3 PNG
function png(w, h, rgb) {
  const crc = (buf) => {
    let c = ~0
    for (const b of buf) {
      c ^= b
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    }
    return ~c >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = []
  for (let y = 0; y < h; y++) rows.push(Buffer.from([0, ...Array.from({ length: w }, () => rgb).flat()]))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}
const PIC = png(4, 3, [220, 30, 40])
const DATA_PIC = 'data:image/png;base64,' + PIC.toString('base64')

// ----- the site
const SHARE_PAGE = `<!doctype html><title>Share</title><button id="go" style="position:fixed;inset:0;width:100%;height:100%">share</button>
<script>
window.__share = null
document.getElementById('go').addEventListener('click', () => {
  window.__share = 'pending'
  navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then((s) => {
    window.__stream = s
    window.__share = { ok: true, video: s.getVideoTracks().map((t) => t.readyState), audio: s.getAudioTracks().length, label: s.getVideoTracks()[0]?.label ?? '' }
  }, (e) => { window.__share = { ok: false, name: e.name, message: e.message } })
})
</script>`
const pages = {
  '/share': SHARE_PAGE,
  '/other': `<!doctype html><title>Other tab</title><h1 style="font-size:80px">other tab</h1>`,
  '/img': `<!doctype html><title>Images</title><body style="margin:0"><img id="pic" src="/pic.png" style="position:absolute;left:0;top:0;width:40px;height:30px">
<img id="trick" src="/trick.png" style="position:absolute;left:100px;top:0;width:40px;height:30px"></body>`
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/pic.png') {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(PIC)
  }
  if (u.pathname === '/trick.png') {
    // an image whose download name runs code when opened: the downloads panel must flag it
    res.writeHead(200, { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="trick.command"' })
    return res.end(PIC)
  }
  const body = pages[u.pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' })
  res.end(body ?? '<!doctype html><title>404</title>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

// the fake network check page: open ("Success"), a portal that redirects, or a portal that answers itself
let portalMode = 'open'
const probes = []
const portal = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/hotspot-detect.html') {
    probes.push(portalMode)
    if (portalMode === 'redirect') {
      res.writeHead(302, { location: '/portal/login?from=probe' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(portalMode === 'open' ? '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>' : '<!doctype html><title>Hotel Wi-Fi</title>Please sign in')
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>Portal sign in</title><form><input name="room"></form>')
})
await new Promise((r) => portal.listen(0, '127.0.0.1', r))
const PROBE = `http://127.0.0.1:${portal.address().port}/hotspot-detect.html`

// a stand-in DNS-over-HTTPS server: only counts the connections the resolver opens to it
let dohConnections = 0
const doh = net.createServer((sock) => {
  dohConnections++
  sock.destroy()
})
await new Promise((r) => doh.listen(0, '127.0.0.1', r))
const DOH = `https://127.0.0.1:${doh.address().port}/dns-query`

process.env.SWYR_WARM_TABS ??= '2'
process.env.SWYR_CAPTIVE_PROBE_URL = PROBE
const userData = tmpDir('swyr-page-parity-')
const downloadsDir = tmpDir('swyr-page-parity-dl-')
// the engine tries a DNS server as soon as it is chosen: the three real ones are checked by their settings, and those
// tries go to this machine
process.env.SWYR_TEST_HOST_RULES = ['dns.quad9.net', 'chrome.cloudflare-dns.com', 'dns.google'].map((h) => `MAP ${h} 127.0.0.1`).join(',')
let t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const sendIn = (id, target, events) => ev((_e, [i, tg, evs]) => globalThis.__swyr.sendInputIn(i, tg, evs), [id, target, events])
const clickIn = (id, x = 200, y = 200) =>
  sendIn(id, 'page', [
    { type: 'mouseMove', x, y },
    { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
    { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
  ])
const win = (s, id) => (id ? s.windows.find((w) => w.id === id) : s.windows[0])
async function open(url, id) {
  const itemId = id ? await dispatchIn(id, 'tab.new', { url }) : await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    const w = win(s, id)
    return it && it.title && w.activeItemId === itemId && !w.tabs[itemId]?.loading
  }, 'loaded ' + url)
  await sleep(250)
  return itemId
}
async function shareResult(get) {
  for (let i = 0; i < 60; i++) {
    const r = await get()
    if (r && r !== 'pending') return r
    await sleep(150)
  }
  return 'pending'
}
// the person's clipboard comes back at the end
// (Electron 45's clipboard is the async W3C shape: read() gives ClipboardItems with MIME types)
const clipPng = async (clipboard) => {
  for (const item of await clipboard.read()) if (item.types.includes('image/png')) return Buffer.from(await (await item.getType('image/png')).arrayBuffer()).toString('base64')
  return null
}
const savedClip = await ev(async ({ clipboard }, src) => {
  const clipPngFn = eval(src)
  return { text: await clipboard.readText().catch(() => ''), image: await clipPngFn(clipboard).catch(() => null) }
}, clipPng.toString())
const portalTimeline = []

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s.windows[0].id
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })

  // ================= DEV-03 screen sharing
  step('DEV-03 a page gets no screen without a click in it')
  const otherId = await open(A('/other'))
  const shareId = await open(A('/share'))
  await tabEval(`document.getElementById('go').click(); 1`)
  let r = await shareResult(() => tabEval('window.__share'))
  assert.equal(r.ok, false, 'refused without a click: ' + JSON.stringify(r))
  assert.equal(r.name, 'NotAllowedError')
  assert.notEqual(win(await t.state()).overlay?.kind, 'permission', 'no picker without a click')

  step('DEV-03 a click shows the picker; Cancel refuses the page')
  await tabEval('window.__share = null; 1')
  assert.equal(await clickIn(W), true)
  s = await t.waitFor((s) => win(s).overlay?.kind === 'permission' && Array.isArray(win(s).overlay.sources), 'screen picker', 8000)
  let picker = win(s).overlay
  assert.equal(picker.permission, 'screen')
  assert.equal(picker.audio, true, 'the page asked for audio')
  const tabSources = picker.sources.filter((x) => x.kind === 'tab')
  assert.ok(tabSources.length >= 2, 'both tabs on offer: ' + JSON.stringify(picker.sources.map((x) => x.name)))
  assert.ok(picker.sources.every((x) => x.kind === 'tab'), 'test runs never list screens or windows (no desktopCapturer)')
  assert.ok(!picker.sources.some((x) => /swyr:/.test(x.name)), 'no swyr:// page on offer')
  const otherSource = tabSources.find((x) => x.name === 'Other tab')
  assert.ok(otherSource, 'the other tab is on offer')
  assert.ok(otherSource.thumbnail?.startsWith('data:image/png'), 'the tab has a thumbnail')
  await sleep(400)
  await t.capture(path.join(out, 'dev-03-screen-picker.png'))
  // a choice that was not offered is refused and the picker stays
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: picker.promptId, sourceId: 'screen:1:0' }), false)
  assert.equal(win(await t.state()).overlay?.kind, 'permission')
  assert.equal(await t.dispatch('permission.respond', { allow: false, promptId: picker.promptId }), true)
  r = await shareResult(() => tabEval('window.__share'))
  assert.equal(r.ok, false, 'Cancel refuses: ' + JSON.stringify(r))
  // Electron's display media callback refuses with AbortError (Chrome says NotAllowedError); both end the request
  assert.ok(['NotAllowedError', 'AbortError'].includes(r.name), 'refused: ' + r.name + ' ' + r.message)
  s = await t.state()
  assert.equal(s.settings.sitePermissions?.[A('')]?.screen, undefined, 'Cancel remembers nothing')

  step('DEV-03 Share gives the page a live video track of the chosen tab, with its sound')
  await tabEval('window.__share = null; 1')
  await clickIn(W)
  s = await t.waitFor((s) => win(s).overlay?.kind === 'permission' && Array.isArray(win(s).overlay.sources), 'screen picker again', 8000)
  picker = win(s).overlay
  // Share counts only once the picker has been on screen for a moment (PICKER_ARM_MS)
  await sleep(600)
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: picker.promptId, sourceId: picker.sources.find((x) => x.name === 'Other tab').id }), true)
  r = await shareResult(() => tabEval('window.__share'))
  assert.equal(r.ok, true, 'shared: ' + JSON.stringify(r))
  assert.deepEqual(r.video, ['live'], 'one live video track')
  assert.equal(r.audio, 1, 'the tab sound comes along')
  s = await t.state()
  assert.equal(s.settings.sitePermissions?.[A('')]?.screen, 'allow', 'the site is listed in Site Settings')
  assert.equal(win(s).overlay, null, 'the picker closed')
  await tabEval(`window.__stream.getTracks().forEach((t) => t.stop()); 1`)

  step('DEV-03 the picker asks again every time (never granted by itself)')
  await tabEval('window.__share = null; 1')
  await clickIn(W)
  s = await t.waitFor((s) => win(s).overlay?.kind === 'permission' && Array.isArray(win(s).overlay.sources), 'picker on the third request', 8000)
  await t.dispatch('permission.respond', { allow: false, promptId: win(s).overlay.promptId })
  r = await shareResult(() => tabEval('window.__share'))
  assert.equal(r.ok, false)

  step('DEV-03 Block in Site Settings stops the site asking')
  assert.ok(await t.dispatch('siteSettings.setPermission', { origin: A(''), permission: 'screen', value: 'deny' }))
  await tabEval('window.__share = null; 1')
  await clickIn(W)
  r = await shareResult(() => tabEval('window.__share'))
  assert.equal(r.ok, false, 'blocked: ' + JSON.stringify(r))
  assert.notEqual(win(await t.state()).overlay?.kind, 'permission', 'no picker for a blocked site')
  const info = await t.dispatch('siteSettings.info')
  assert.equal(info?.permissions?.screen, 'deny', 'Site Settings shows Screen sharing: Blocked')
  await t.dispatch('siteSettings.setPermission', { origin: A(''), permission: 'screen', value: null })

  step('DEV-03 a private window gets the picker too, with only its own tabs')
  await t.dispatch('window.newIncognito')
  s = await t.waitFor((s) => s.windows.some((w) => w.incognito === true), 'private window')
  const P = s.windows.find((w) => w.incognito).id
  await open(A('/share'), P)
  await clickIn(P)
  s = await t.waitFor((s) => win(s, P).overlay?.kind === 'permission' && Array.isArray(win(s, P).overlay.sources), 'private picker', 8000)
  picker = win(s, P).overlay
  assert.equal(picker.incognito, true)
  assert.ok(!picker.sources.some((x) => x.name === 'Other tab'), 'tabs of the regular profile are not on offer')
  await sleep(600)
  assert.equal(await dispatchIn(P, 'permission.respond', { allow: true, promptId: picker.promptId, sourceId: picker.sources[0].id }), true)
  r = await shareResult(() => dispatchIn(P, 'page.runJs', { js: 'window.__share' }))
  assert.equal(r.ok, true, 'private share: ' + JSON.stringify(r))
  assert.deepEqual(r.video, ['live'])
  assert.equal((await t.state()).settings.sitePermissions?.[A('')]?.screen, undefined, 'a private answer is never written to settings')
  await dispatchIn(P, 'window.close')
  await t.waitFor((s) => !s.windows.some((w) => w.incognito), 'private window closed')
  void shareId
  void otherId

  // ================= PAGE-03 image context menu
  step('PAGE-03 the image menu offers Open Image in New Tab, Save Image, Copy Image and Copy Image Address')
  const imgId = await open(A('/img'))
  const menuFor = async (params) => {
    await ev(({ webContents }, [u, p]) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
      wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, ...p })
    }, [A('/img'), params])
    return t.dispatch('contextMenu.last')
  }
  let labels = await menuFor({ mediaType: 'image', srcURL: A('/pic.png'), x: 10, y: 10 })
  for (const l of ['Open Image in New Tab', 'Save Image', 'Copy Image', 'Copy Image Address']) assert.ok(labels.includes(l), 'image menu has ' + l + ': ' + labels.join('|'))
  assert.ok(labels.includes('Back') && labels.includes('Inspect'), 'the page items stay')

  step('PAGE-03 Copy Image Address')
  assert.equal(await t.dispatch('contextMenu.click', { label: 'Copy Image Address' }), true)
  let copied = ''
  for (let i = 0; i < 20 && copied !== A('/pic.png'); i++) {
    await sleep(50)
    copied = await ev(({ clipboard }) => clipboard.readText())
  }
  assert.equal(copied, A('/pic.png'))
  const pngOnClip = () => ev(async ({ clipboard, nativeImage }, src) => {
    const b64 = await eval(src)(clipboard)
    if (!b64) return null
    const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'))
    return { size: img.getSize(), px: [...img.toBitmap().subarray(0, 4)] }
  }, clipPng.toString())

  step('PAGE-03 Copy Image puts the picture on the clipboard')
  await ev(({ clipboard }) => clipboard.clear())
  await menuFor({ mediaType: 'image', srcURL: A('/pic.png'), x: 10, y: 10 })
  assert.equal(await t.dispatch('contextMenu.click', { label: 'Copy Image' }), true)
  let got = null
  for (let i = 0; i < 40 && !got; i++) {
    await sleep(100)
    got = await pngOnClip()
  }
  assert.deepEqual(got?.size, { width: 4, height: 3 }, 'the copied image is the 4 x 3 picture')
  const px = got.px
  assert.ok(px[2] > 180 && px[1] < 80 && px[0] < 90, 'red pixels (BGRA): ' + px)

  step('PAGE-03 Save Image goes through downloads')
  await menuFor({ mediaType: 'image', srcURL: A('/pic.png'), x: 10, y: 10 })
  assert.equal(await t.dispatch('contextMenu.click', { label: 'Save Image' }), true)
  let dl = null
  for (let i = 0; i < 60 && !dl; i++) {
    await sleep(150)
    dl = ((await t.dispatch('platform.state')).downloads || []).find((d) => d.filename === 'pic.png' && d.state === 'completed')
  }
  assert.ok(dl, 'pic.png downloaded')
  assert.equal(fs.realpathSync(path.dirname(dl.path)), fs.realpathSync(downloadsDir), 'saved into the downloads folder')
  assert.deepEqual(fs.readFileSync(dl.path), PIC, 'the saved bytes are the image')
  assert.equal(dl.dangerous, false)

  step('PAGE-03 Save Image keeps the dangerous-file rule')
  await menuFor({ mediaType: 'image', srcURL: A('/trick.png'), x: 110, y: 10 })
  await t.dispatch('contextMenu.click', { label: 'Save Image' })
  dl = null
  for (let i = 0; i < 60 && !dl; i++) {
    await sleep(150)
    dl = ((await t.dispatch('platform.state')).downloads || []).find((d) => d.filename.startsWith('trick') && d.state === 'completed')
  }
  assert.ok(dl, 'the trick image downloaded')
  assert.equal(dl.filename, 'trick.command')
  assert.equal(dl.dangerous, true, 'a file that runs code is flagged')

  step('PAGE-03 Open Image in New Tab opens a background tab')
  const before = (await t.state()).items.length
  await menuFor({ mediaType: 'image', srcURL: A('/pic.png'), x: 10, y: 10 })
  assert.equal(await t.dispatch('contextMenu.click', { label: 'Open Image in New Tab' }), true)
  s = await t.waitFor((s) => s.items.some((i) => i.url === A('/pic.png')), 'image tab')
  assert.equal(s.items.length, before + 1)
  assert.equal(win(s).activeItemId, imgId, 'opened in the background')

  step('PAGE-03 data:, javascript: and file: images')
  labels = await menuFor({ mediaType: 'image', srcURL: DATA_PIC, x: 10, y: 10 })
  assert.ok(labels.includes('Save Image') && labels.includes('Copy Image') && labels.includes('Copy Image Address'), labels.join('|'))
  assert.ok(!labels.includes('Open Image in New Tab'), 'a data: image never opens as a page')
  labels = await menuFor({ mediaType: 'image', srcURL: 'data:text/html;base64,PHNjcmlwdD4xPC9zY3JpcHQ+', x: 10, y: 10 })
  assert.ok(!labels.includes('Save Image') && !labels.includes('Open Image in New Tab'), 'a data: page is no image: ' + labels.join('|'))
  labels = await menuFor({ mediaType: 'image', srcURL: 'javascript:alert(1)', x: 10, y: 10 })
  assert.ok(!labels.some((l) => /Image/.test(l)), 'no image items for a script URL')
  labels = await menuFor({ mediaType: 'image', srcURL: 'file:///etc/hosts', x: 10, y: 10 })
  assert.ok(!labels.some((l) => /Image/.test(l)), 'no image items for a local file on a web page')
  labels = await menuFor({ mediaType: 'image', srcURL: 'swyr://settings', x: 10, y: 10 })
  assert.ok(!labels.some((l) => /Image/.test(l)), 'no image items for a swyr:// address on a web page')

  // ================= NET-03 secure DNS
  step('NET-03 Secure DNS is a Settings row, found by the Settings search')
  await open('swyr://settings')
  const setInput = (sel, value) => `(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`
  for (const q of ['secure dns', 'doh', 'dns over https', 'quad9']) {
    assert.equal(await tabEval(setInput('[data-settings-search]', q)), true)
    let found = false
    for (let i = 0; i < 20 && !found; i++) {
      await sleep(100)
      found = await tabEval(`Boolean(document.querySelector('[data-settings-result="secureDns"]'))`)
    }
    assert.ok(found, 'search "' + q + '" finds Secure DNS')
  }
  await tabEval(`document.querySelector('[data-settings-result="secureDns"]').click(); 1`)
  await sleep(300)
  const options = await tabEval(`[...document.querySelectorAll('[data-setting="secureDns"] select option')].map((o) => o.value)`)
  assert.deepEqual(options, ['automatic', 'cloudflare', 'google', 'quad9', 'custom', 'off'])
  assert.deepEqual(await t.dispatch('network.dnsState'), { choice: 'automatic', applied: null }, 'untouched: Chromium default')

  step('NET-03 picking a provider in Settings changes the host resolver')
  const pick = (v) => tabEval(`(() => { const s = document.querySelector('[data-setting="secureDns"] select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(v)}); s.dispatchEvent(new Event('change', { bubbles: true })); return s.value })()`)
  await pick('quad9')
  s = await t.waitFor((s) => s.settings.secureDns === 'quad9', 'quad9 chosen')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'secure', secureDnsServers: ['https://dns.quad9.net/dns-query'] })
  await pick('cloudflare')
  await t.waitFor((s) => s.settings.secureDns === 'cloudflare', 'cloudflare chosen')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'secure', secureDnsServers: ['https://chrome.cloudflare-dns.com/dns-query'] })
  await pick('google')
  await t.waitFor((s) => s.settings.secureDns === 'google', 'google chosen')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'secure', secureDnsServers: ['https://dns.google/dns-query{?dns}'] })
  await pick('off')
  await t.waitFor((s) => s.settings.secureDns === 'off', 'off chosen')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'off' })

  step('NET-03 a custom template: only https, and lookups go to that server')
  await pick('custom')
  await t.waitFor((s) => s.settings.secureDns === 'custom', 'custom chosen')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'automatic' }, 'custom without a server: automatic')
  await t.dispatch('settings.set', { secureDnsTemplate: 'http://127.0.0.1/dns-query' })
  await t.dispatch('settings.set', { secureDnsTemplate: 'javascript:alert(1)' })
  assert.equal((await t.state()).settings.secureDnsTemplate, undefined, 'plain-http and script templates are refused')
  await sleep(200)
  assert.equal(await tabEval(setInput('input[aria-label="Custom DNS server"]', DOH)), true, 'the custom server field shows for Custom')
  await tabEval(`document.querySelector('input[aria-label="Custom DNS server"]').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); 1`)
  await t.waitFor((s) => s.settings.secureDnsTemplate === DOH, 'custom template saved')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'secure', secureDnsServers: [DOH] })
  const before0 = dohConnections
  const lookup = await ev(({ session }) =>
    Promise.race([
      session.defaultSession.resolveHost('swyr-doh-check.example', { cacheUsage: 'disallowed' }).then(() => 'resolved', (e) => 'failed: ' + e.message),
      new Promise((r) => setTimeout(() => r('timeout'), 8000))
    ])
  )
  assert.ok(dohConnections > before0, `the lookup went to the configured DNS-over-HTTPS server (${lookup})`)
  assert.notEqual(lookup, 'resolved', 'secure mode does not fall back to plain DNS')
  await t.dispatch('settings.set', { secureDns: 'nonsense' })
  assert.equal((await t.state()).settings.secureDns, 'custom', 'an unknown choice is refused')

  step('NET-03 the choice is kept across a restart and applied at start')
  await t.close()
  t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  s = await t.waitFor((s) => s.windows?.length === 1, 'restarted')
  assert.equal(s.settings.secureDns, 'custom')
  assert.deepEqual(await t.dispatch('network.dnsState'), { choice: 'custom', applied: { secureDnsMode: 'secure', secureDnsServers: [DOH] } })
  await t.dispatch('settings.reset')
  assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'automatic' }, 'Reset settings goes back to automatic')
  const W2 = (await t.state()).windows[0].id

  // ================= NET-04 captive portal
  step('NET-04 an open network shows nothing')
  assert.equal(await t.dispatch('network.captiveCheck'), 'open')
  assert.equal((await t.dispatch('platform.state')).captivePortal, null)

  step('NET-04 a failed page load finds the redirecting portal; the sidebar offers to sign in')
  portalMode = 'redirect'
  const probesBefore = probes.length
  // a port nothing listens on (port 1 is one Chromium refuses outright, which is no network failure)
  const dead = await new Promise((r) => {
    const x = net.createServer().listen(0, '127.0.0.1', () => {
      const port = x.address().port
      x.close(() => r(port))
    })
  })
  await t.dispatch('tab.new', { url: `http://127.0.0.1:${dead}/` })
  let p = null
  for (let i = 0; i < 60 && !p?.captivePortal; i++) {
    await sleep(150)
    p = await t.dispatch('platform.state')
  }
  assert.ok(probes.length > probesBefore, 'the failed load probed the check page')
  assert.equal(p.captivePortal?.url, `http://127.0.0.1:${portal.address().port}/portal/login?from=probe`, 'the portal is where the check page redirected')
  portalTimeline.push('detected after a failed load')
  let row = false
  for (let i = 0; i < 30 && !row; i++) {
    await sleep(100)
    row = await ev((_e, id) => globalThis.__swyr.shellEvalIn(id, `Boolean(document.querySelector('[data-captive-portal]')) && document.querySelector('[data-captive-portal]').innerText`), W2)
  }
  assert.match(String(row), /Sign in to network/, 'the sidebar row')
  await t.capture(path.join(out, 'net-04-sidebar-row.png'))

  step('NET-04 the row opens the sign-in page in an ordinary tab, never a new window')
  const windowsBefore = await ev(({ BaseWindow }) => BaseWindow.getAllWindows().length)
  const itemsBefore = (await t.state()).items.length
  await ev((_e, id) => globalThis.__swyr.shellEvalIn(id, `document.querySelector('[data-captive-portal] button').click(); 1`), W2)
  s = await t.waitFor((s) => s.items.some((i) => i.url.includes('/portal/login')), 'sign-in tab')
  const signIn = s.items.find((i) => i.url.includes('/portal/login'))
  assert.equal(signIn.kind, 'tab')
  assert.equal(s.items.length, itemsBefore + 1)
  assert.equal(win(s).activeItemId, signIn.id, 'the sign-in tab is in front')
  assert.equal(await ev(({ BaseWindow }) => BaseWindow.getAllWindows().length), windowsBefore, 'no pop-up or mini window')
  await t.waitFor((s) => s.items.find((i) => i.id === signIn.id)?.title === 'Portal sign in', 'the portal page loaded in the tab')

  step('NET-04 a portal that answers the check page itself; then the network opens up')
  portalMode = 'page'
  assert.equal(await t.dispatch('network.captiveCheck', { networkChanged: true }), 'portal')
  assert.equal((await t.dispatch('platform.state')).captivePortal?.url, PROBE, 'the check page itself is the sign-in page')
  portalMode = 'open'
  assert.equal(await t.dispatch('network.captiveCheck', { networkChanged: true }), 'open')
  assert.equal((await t.dispatch('platform.state')).captivePortal, null, 'signed in: the row goes away')
  await sleep(300)
  assert.equal(await ev((_e, id) => globalThis.__swyr.shellEvalIn(id, `Boolean(document.querySelector('[data-captive-portal]'))`), W2), false)

  step('NET-04 Hide keeps the row away for that portal')
  portalMode = 'redirect'
  assert.equal(await t.dispatch('network.captiveCheck'), 'portal')
  assert.equal(await t.dispatch('network.captiveDismiss'), true)
  assert.equal((await t.dispatch('platform.state')).captivePortal, null)
} finally {
  await ev(async ({ clipboard, ClipboardItem }, c) => {
    const parts = {}
    if (c.text) parts['text/plain'] = c.text
    if (c.image) parts['image/png'] = new Blob([Buffer.from(c.image, 'base64')], { type: 'image/png' })
    if (Object.keys(parts).length) await clipboard.write([new ClipboardItem(parts)])
    else clipboard.clear()
  }, savedClip).catch(() => undefined)
  await t.close()
  server.close()
  portal.close()
  doh.close()
}
console.log('page-parity: all passed')
