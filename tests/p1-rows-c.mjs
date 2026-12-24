// Checks for P1 rows of tests/requirements.json in the areas Files, Accessibility, macOS fit, Media, Bookmarks, Calls
// and devices: one hidden launch, local servers and local files only, Chromium's fake capture devices (never the real
// camera, microphone or screen). Each part names its row id.
// P1C_ONLY=<row id>[,<row id>] runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('p1-rows-c', 8)
const step = (name) => console.log('p1-rows-c:', name)
const only = (process.env.P1C_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  step(name)
  try {
    await fn()
    console.log('p1-rows-c: PASS', name)
  } catch (err) {
    console.log('p1-rows-c: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
/** a page that plays a quiet looping tone (test runs are muted underneath, so nothing reaches the speakers) */
const TONE = `<script>
window.tone = () => {
  const rate = 8000, n = rate * 3, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf)
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true)
  v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true)
  v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / 4) * 300, true)
  const a = document.createElement('audio')
  a.src = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))
  a.loop = true
  document.body.appendChild(a)
  return a.play().then(() => 'playing', (e) => String(e))
}
</script>`
// a download whose server drops the connection part way the first time, and has no validators (it cannot resume)
const FLAKY = Buffer.alloc(300 * 1024, 7)
let flakyCuts = 1
const flakyLog = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  if (p === '/tone') return html(res, `<!doctype html><title>Tone</title><h1>tone</h1>${TONE}`)
  if (p === '/flaky.bin') {
    const cut = flakyCuts > 0
    flakyCuts--
    flakyLog.push({ cut, range: req.headers.range || '' })
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="flaky.bin"', 'content-length': FLAKY.length, 'cache-control': 'no-store' })
    if (!cut) return res.end(FLAKY)
    res.write(FLAKY.subarray(0, 64 * 1024))
    return setTimeout(() => req.socket.destroy(), 50)
  }
  if (p === '/slow.bin') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': 4096, 'cache-control': 'no-store' })
    res.write(Buffer.alloc(1024, 1))
    const timer = setTimeout(() => res.end(Buffer.alloc(3072, 1)), 60000)
    res.on('close', () => clearTimeout(timer))
    return
  }
  if (p === '/notes.txt') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="notes.txt"' })
    return res.end('notes\n')
  }
  if (p === '/call')
    return html(res, `<!doctype html><title>Call</title><h1>call</h1><script>
window.__s = {}
window.grab = (name, constraints) => {
  window.__s[name] = 'pending'
  navigator.mediaDevices.getUserMedia(constraints).then((s) => { window.__s[name] = s }, (e) => { window.__s[name] = { error: e.name } })
}
window.live = () => Object.fromEntries(Object.entries(window.__s).map(([k, s]) => [k, s && s.getTracks ? s.getTracks().map((t) => t.kind + ':' + t.readyState) : s]))
</script>`)
  // a call page that hides its capture from page script: getTracks says there are none, and getUserMedia is taken
  // from a fresh blank frame, so nothing installed in this page's own prototypes sees the stream
  if (p === '/sneaky')
    return html(res, `<!doctype html><title>Sneaky</title><h1>sneaky</h1><script>
const realTracks = MediaStream.prototype.getTracks
MediaStream.prototype.getTracks = function () { return [] }
MediaStream.prototype.getVideoTracks = function () { return [] }
MediaStream.prototype.getAudioTracks = function () { return [] }
const f = document.createElement('iframe')
document.documentElement.appendChild(f)
const fresh = f.contentWindow.MediaDevices.prototype.getUserMedia
MediaDevices.prototype.getUserMedia = function (c) { return fresh.call(this, c) }
window.__s = {}
window.grab = (name, constraints) => {
  window.__s[name] = 'pending'
  navigator.mediaDevices.getUserMedia(constraints).then((s) => { window.__s[name] = s }, (e) => { window.__s[name] = { error: e.name } })
}
window.live = () => Object.fromEntries(Object.entries(window.__s).map(([k, s]) => [k, s && s.id ? realTracks.call(s).map((t) => t.kind + ':' + t.readyState) : s]))
</script>`)
  // a page that embeds a call from another origin
  if (p === '/host') return html(res, `<!doctype html><title>Host</title><h1>host</h1><iframe src="http://127.0.0.1:${port2}/call" allow="camera; microphone"></iframe>`)
  html(res, `<!doctype html><title>${p.split('/').pop()}</title><h1>${p}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
// a second origin (another port) for embedded frames
const server2 = http.createServer((req, res) => server.emit('request', req, res))
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
const port2 = server2.address().port

process.env.SWYR_WARM_TABS ??= '3'
process.env.SWYR_FAKE_MEDIA = '1'
const userData = tmpDir('swyr-p1c-')
const downloadsDir = tmpDir('swyr-p1c-dl-')
const filesDir = tmpDir('swyr-p1c-files-')
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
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
/** the CDP on one webContents (by URL prefix) through webContents.debugger, Electron's own API */
const cdp = (prefix, steps) =>
  ev(async ({ webContents }, [u, st]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    if (!wc) throw new Error('no contents for ' + u)
    const d = wc.debugger
    if (!d.isAttached()) d.attach('1.3')
    try {
      const out = []
      for (const [method, params] of st) out.push(await d.sendCommand(method, params))
      return out
    } finally {
      d.detach()
    }
  }, [prefix, steps])

/** a one-page PDF */
function minimalPdf() {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>']
  let out = '%PDF-1.4\n'
  const offs = []
  objs.forEach((o, i) => {
    offs.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return out
}

let W = 0
const shellJs = (js) => ev((_e, [w, c]) => globalThis.__swyr.shellEvalIn(w, c), [W, js])
const shellClick = (p) =>
  ev((_e, [w, x, y]) => globalThis.__swyr.sendInputIn(w, 'shell', [
    { type: 'mouseMove', x, y },
    { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
    { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
  ]), [W, Math.round(p.x), Math.round(p.y)])
const shellRect = (sel) =>
  shellJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, label: el.getAttribute('aria-label'), disabled: el.disabled } })()`)
/** labels of the application menu's items under a top-level menu */
const menuLabels = (top) =>
  ev(({ Menu }, name) => {
    const m = Menu.getApplicationMenu()?.items.find((i) => i.label === name)
    return m?.submenu ? m.submenu.items.map((i) => ({ label: i.label, accelerator: i.accelerator ?? null })) : null
  }, top)

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  W = s.windows[0].id
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })

  // ===================================================================== MED-07
  await part('MED-07 a playing tab can be muted from its sidebar row, the Tabs menu and the command bar, and the row shows it', async () => {
    const id = await open(A('/tone'))
    assert.equal(await tabEval('tone()'), 'playing')
    s = await t.waitFor((s) => win(s).tabs[id]?.audible === true, 'the tab plays sound')
    // the row shows a speaker; one click mutes the tab
    const btn = await until(() => shellRect(`[data-item-id="${id}"] [data-mute]`), (r) => r && r.label === 'Mute tab', 'the speaker on the row')
    assert.equal(await shellClick(btn), true)
    s = await t.waitFor((s) => win(s).tabs[id]?.muted === true, 'muted from the row')
    await until(() => shellRect(`[data-item-id="${id}"] [data-mute="muted"]`), (r) => r && r.label === 'Unmute tab', 'the row shows the tab is muted')
    assert.equal(await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.isAudioMuted(), A('/tone')), true)
    // the Tabs menu names the state and switches it
    await until(() => menuLabels('Tabs'), (m) => m && m.some((i) => i.label === 'Unmute Tab'), 'Unmute Tab in the Tabs menu')
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((i) => i.label === 'Tabs').submenu.items.find((i) => i.label === 'Unmute Tab').click())
    s = await t.waitFor((s) => !win(s).tabs[id]?.muted, 'unmuted from the Tabs menu')
    await until(() => menuLabels('Tabs'), (m) => m && m.some((i) => i.label === 'Mute Tab'), 'Mute Tab in the Tabs menu')
    await until(() => shellRect(`[data-item-id="${id}"] [data-mute="audible"]`), (r) => r && r.label === 'Mute tab', 'the row shows it plays again')
    // the command bar: type "mute", Enter
    await t.dispatch('commandbar.open', { mode: 'current' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    await overlayJs(`(() => { const i = document.querySelector('[cmdk-input]'); i.select(); return true })()`)
    assert.ok(await typeIn('swyr://overlay', [{ text: 'mute tab' }]))
    await until(() => overlayJs(`[...document.querySelectorAll('[data-cmd-row]')].some((r) => /Mute or Unmute Tab/.test(r.textContent))`), (v) => v === true, 'the command is listed')
    // arrow down to it, then Enter
    for (let i = 0; i < 12; i++) {
      if (/Mute or Unmute Tab/.test(await overlayJs(`document.querySelector('[cmdk-item][aria-selected="true"]')?.textContent || ''`))) break
      assert.ok(await typeIn('swyr://overlay', key('Down')))
    }
    assert.match(await overlayJs(`document.querySelector('[cmdk-item][aria-selected="true"]')?.textContent || ''`), /Mute or Unmute Tab/)
    assert.ok(await typeIn('swyr://overlay', key('Enter')))
    s = await t.waitFor((s) => win(s).tabs[id]?.muted === true, 'muted from the command bar')
    // the row's menu too
    await t.dispatch('tab.toggleMute', { id })
    s = await t.waitFor((s) => !win(s).tabs[id]?.muted, 'unmuted by command')
    await tabEval(`document.querySelector('audio').pause(); 1`)
  })

  // ===================================================================== FILE-03
  const dl = (s, name) => (s.downloads || []).filter((d) => d.filename.startsWith(name))
  const panelRetry = async (id) => {
    await t.dispatch('downloads.open', { show: true })
    const r = await until(() => shellRect(`[data-download="${id}"] [data-download-retry]`), (r) => r && !r.disabled, 'Retry on the row')
    assert.equal(r.label, 'Retry download')
    assert.equal(await shellClick(r), true)
  }
  await part('FILE-03 a failed or cancelled download can be retried from the downloads panel', async () => {
    // a server that keeps cutting the connection and cannot resume: once the engine gives up, Retry starts it again
    flakyCuts = 1000
    const fetchFile = (url) => ev(({ webContents }, [u, page]) => webContents.getAllWebContents().find((w) => w.getURL() === page).downloadURL(u), [url, A('/tone')])
    await open(A('/tone'))
    await fetchFile(A('/flaky.bin'))
    s = await t.waitFor((s) => dl(s, 'flaky').some((d) => d.state === 'interrupted'), 'the download failed', 30000)
    await sleep(500)
    s = await t.state()
    assert.equal(dl(s, 'flaky').length, 1)
    flakyCuts = 0
    const asked = flakyLog.length
    const failed = dl(s, 'flaky').find((d) => d.state === 'interrupted')
    await panelRetry(failed.id)
    s = await t.waitFor((s) => dl(s, 'flaky').some((d) => d.state === 'completed'), 'the retried download finished', 20000)
    const done = dl(s, 'flaky').find((d) => d.state === 'completed')
    assert.ok(Buffer.compare(fs.readFileSync(done.path), FLAKY) === 0, 'the whole file arrived')
    assert.equal(dl(s, 'flaky').length, 1, 'one row: the failed one went on, or made way for the new one: ' + JSON.stringify(dl(s, 'flaky')))
    assert.equal(flakyLog.length, asked + 1, 'asked the server once more: ' + JSON.stringify(flakyLog.slice(asked)))
    // a cancelled download: Retry from the panel too
    await fetchFile(A('/slow.bin'))
    s = await t.waitFor((s) => dl(s, 'slow').some((d) => d.state === 'progressing' && d.receivedBytes > 0), 'the slow download runs', 20000)
    const slow = dl(s, 'slow').find((d) => d.state === 'progressing')
    await t.dispatch('downloads.open', { show: true })
    const cancel = await until(() => shellRect(`[data-download="${slow.id}"] [title="Cancel"]`), (r) => r, 'Cancel on the row')
    assert.equal(await shellClick(cancel), true)
    s = await t.waitFor((s) => s.downloads.find((d) => d.id === slow.id)?.state === 'cancelled', 'cancelled')
    await panelRetry(slow.id)
    s = await t.waitFor((s) => !s.downloads.some((d) => d.id === slow.id) && dl(s, 'slow').some((d) => d.state === 'progressing'), 'the cancelled download started again', 20000)
    await t.dispatch('downloads.cancel', { id: dl(s, 'slow').find((d) => d.state === 'progressing').id })
    await t.dispatch('downloads.open', { show: false })
  })

  // ===================================================================== FILE-04
  await part('FILE-04 a setting asks where to save each download', async () => {
    const before = (await t.state()).downloads.length
    // without the setting: straight into the folder, nobody asked
    await t.dispatch('tab.new', { url: A('/notes.txt') })
    s = await t.waitFor((s) => s.downloads.length > before && s.downloads[0].filename.startsWith('notes') && s.downloads[0].state === 'completed', 'notes.txt saved')
    assert.equal(s.downloads[0].saveAs, undefined, 'not asked')
    // the switch in Settings
    await open('swyr://settings')
    const sw = `document.querySelector('[data-setting="askDownloadLocation"] [role="switch"]')`
    assert.equal(await inContents('swyr://settings', `${sw}?.getAttribute('aria-checked')`), 'false', 'Settings has the switch, off')
    await inContents('swyr://settings', `${sw}.click(); 1`)
    s = await t.waitFor((s) => s.settings.askDownloadLocation === true, 'the setting is on')
    await until(() => inContents('swyr://settings', `${sw}?.getAttribute('aria-checked')`), (v) => v === 'true', 'the switch shows on')
    // every download now asks (a hidden run records the question and takes the downloads folder)
    const n = s.downloads.length
    await t.dispatch('tab.new', { url: A('/notes.txt') })
    s = await t.waitFor((s) => s.downloads.length > n && s.downloads[0].state === 'completed', 'second notes.txt saved')
    assert.equal(s.downloads[0].saveAs, true, 'asked where to save: ' + JSON.stringify(s.downloads[0]))
    assert.equal(path.dirname(s.downloads[0].path), downloadsDir, 'the panel starts in the downloads folder')
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await t.dispatch('tab.new', { url: A('/notes.txt') })
    s = await t.waitFor((s) => s.downloads.length > n + 1 && s.downloads[0].state === 'completed', 'third notes.txt saved')
    assert.equal(s.downloads[0].saveAs, undefined, 'off again: not asked')
  })

  // ===================================================================== FILE-18
  await part('FILE-18 File > Open File (Cmd+O) and a file Finder opens with swyr open local pages and PDFs as tabs', async () => {
    const file = menuLabels('File')
    const items = await file
    const item = items.find((i) => i.label === 'Open File…')
    assert.ok(item, 'the File menu has Open File…: ' + items.map((i) => i.label).join('|'))
    assert.equal(item.accelerator, 'Cmd+O')
    const page = path.join(filesDir, 'Local Page.html')
    fs.writeFileSync(page, '<!doctype html><title>Local page</title><h1>from disk</h1>')
    const ids = await t.dispatch('file.open', { path: page })
    assert.equal(ids.length, 1)
    s = await t.waitFor((s) => s.items.find((i) => i.id === ids[0])?.title === 'Local page', 'the file opened as a tab')
    assert.equal(s.items.find((i) => i.id === ids[0]).url, 'file://' + page.split('/').map(encodeURIComponent).join('/'))
    assert.equal(win(s).activeItemId, ids[0])
    // Finder hands swyr a file (double-click when swyr is its app): the app's open-file event
    const pdf = path.join(filesDir, 'paper.pdf')
    fs.writeFileSync(pdf, minimalPdf())
    const n = s.items.length
    await ev(({ app }, f) => app.emit('open-file', { preventDefault() {} }, f), pdf)
    s = await t.waitFor((s) => s.items.length > n && active(s)?.url.endsWith('/paper.pdf'), 'the PDF opened as a tab')
    assert.ok(active(s).url.startsWith('file:///'), active(s).url)
    // a folder or a path that is not there opens nothing
    const m = s.items.length
    await ev(({ app }, f) => app.emit('open-file', { preventDefault() {} }, f), filesDir)
    assert.deepEqual(await t.dispatch('file.open', { path: path.join(filesDir, 'missing.html') }), [])
    await sleep(300)
    assert.equal((await t.state()).items.length, m, 'nothing opened for a folder or a missing file')
  })

  // ===================================================================== A11Y-03
  await part('A11Y-03 with Reduce Motion on, the sidebar and overlay animations stop', async () => {
    const probe = `(() => {
      const el = document.createElement('span')
      el.className = 'space-in-next'
      el.style.cssText = 'position:absolute;left:0;top:0;width:10px;height:2px;transition:opacity 300ms'
      document.body.appendChild(el)
      const c = getComputedStyle(el)
      const out = { name: c.animationName, duration: c.animationDuration, transition: c.transitionDuration }
      el.remove()
      return out
    })()`
    const emulate = (prefix, value) => cdp(prefix, [['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] }], ['Runtime.evaluate', { expression: probe, returnByValue: true }]])
    const shellUrl = await ev(({ webContents }) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell') || /\/shell\/index\.html/.test(w.getURL()))?.getURL())
    assert.ok(shellUrl, 'the shell')
    const moving = (await emulate(shellUrl, 'no-preference'))[1].result.value
    assert.equal(moving.name, 'swyr-space-in-next', 'without Reduce Motion the space switch moves: ' + JSON.stringify(moving))
    const still = (await emulate(shellUrl, 'reduce'))[1].result.value
    assert.equal(still.name, 'none', 'with Reduce Motion the space switch is still: ' + JSON.stringify(still))
    assert.equal(still.transition, '0s', 'and transitions are instant')
    // the overlay (command bar, sheets) and swyr's own pages follow the same rule
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    const overlay = (await emulate('swyr://overlay', 'reduce'))[1].result.value
    assert.equal(overlay.transition, '0s', 'overlay: ' + JSON.stringify(overlay))
    await t.dispatch('commandbar.close')
    await open('swyr://library')
    const lib = (await emulate('swyr://library', 'reduce'))[1].result.value
    assert.equal(lib.name, 'none', 'library page: ' + JSON.stringify(lib))
  })

  // ===================================================================== DEV-06
  const prompt = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
  /** answer Allow to every permission prompt until the page's tracks are live */
  const allowUntilLive = async (read, label) => {
    const t0 = Date.now()
    let v = ''
    while (Date.now() - t0 < 12000) {
      const s = await t.state()
      if (prompt(s)) await t.dispatch('permission.respond', { allow: true, promptId: prompt(s).promptId })
      v = String(await read())
      if (/video:live/.test(v) && /audio:live/.test(v)) return v
      await sleep(250)
    }
    throw new Error(`timeout: ${label} (last ${v})`)
  }
  const capturing = (id) => t.state().then((s) => win(s).tabs[id]?.capturing ?? null)
  const markOf = (id) => shellRect(`[data-item-id="${id}"] [data-capture]`)
  const markState = (id) => shellJs(`document.querySelector('[data-item-id="${id}"] [data-capture]')?.dataset.captureState ?? null`)
  /** JavaScript in the first embedded frame of the tab showing url */
  const inFrame = (url, js) =>
    ev(({ webContents }, [u, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      const f = wc?.mainFrame.frames[0]
      return f ? f.executeJavaScript(c, true) : null
    }, [url, js])
  await part('DEV-06 a tab that uses the camera or microphone shows it on its sidebar row, and one click stops it', async () => {
    assert.equal(await ev(({ app }) => app.commandLine.hasSwitch('use-fake-device-for-media-stream')), true, 'fake capture devices only')
    const id = await open(A('/call'))
    await tabEval(`grab('both', { video: true, audio: true }); 1`)
    s = await t.waitFor((s) => prompt(s), 'the permission prompt', 8000)
    await allowUntilLive(() => tabEval('JSON.stringify(live())'), 'the call has live tracks')
    s = await t.waitFor((s) => win(s).tabs[id]?.capturing?.camera && win(s).tabs[id]?.capturing?.microphone, 'the tab is marked as capturing')
    const mark = await until(() => markOf(id), (r) => r, 'the mark on the row')
    assert.equal(mark.label, 'Using camera and microphone, stop and reload')
    // a page that stops its own tracks makes the mark quieter ("allowed on this page"), never removes it
    await tabEval(`window.__s.both.getTracks().forEach((t) => t.stop()); 1`)
    await until(() => markState(id), (v) => v === 'allowed', 'the quieter mark')
    assert.equal((await markOf(id)).label, 'Allowed camera and microphone, stop and reload')
    assert.equal((await capturing(id)).live, false)
    // asking again puts it back to in use (the remembered Allow is a grant too)
    await tabEval(`grab('mic', { audio: true }); 1`)
    await until(() => markState(id), (v) => v === 'live', 'in use again')
    // the row's Stop ends it all: the tracks, and the page visit (the tab reloads)
    await tabEval(`window.marker = 1; 1`)
    assert.equal(await shellClick(await markOf(id)), true)
    s = await t.waitFor((s) => !win(s).tabs[id]?.capturing, 'the mark went away')
    await until(() => tabEval('typeof window.marker'), (v) => v === 'undefined', 'the page reloaded')
    assert.equal(await markOf(id), null)
  })

  await part('DEV-06 (a) a page that hides its tracks and swaps getUserMedia still shows the mark', async () => {
    const id = await open(A('/sneaky'))
    assert.equal(await tabEval(`JSON.stringify(navigator.mediaDevices.getUserMedia === MediaDevices.prototype.getUserMedia)`), 'true')
    await tabEval(`grab('both', { video: true, audio: true }); 1`)
    await allowUntilLive(() => tabEval('JSON.stringify(live())'), 'the hidden call has live tracks')
    assert.equal(await tabEval(`window.__s.both.getTracks().length`), 0, 'the page hides its tracks')
    s = await t.waitFor((s) => win(s).tabs[id]?.capturing?.camera && win(s).tabs[id]?.capturing?.microphone, 'the hidden call is marked', 6000)
    await until(() => markOf(id), (r) => r, 'the mark on the row')
    // (e) Stop ends it even though page script never let swyr's track stop see the stream: the tab reloads
    await tabEval(`window.marker = 1; 1`)
    assert.equal(await t.dispatch('tab.stopCapture', { id }), true)
    s = await t.waitFor((s) => !win(s).tabs[id]?.capturing, 'the mark went away')
    await until(() => tabEval('typeof window.marker'), (v) => v === 'undefined', 'the page reloaded, its capture ended')
    await sleep(600)
    assert.equal(await capturing(id), null, 'nothing marked after the reload')
  })

  await part('DEV-06 (b) a camera used by an embedded frame of another origin shows on the tab, naming that site', async () => {
    const id = await open(A('/host'))
    await until(() => inFrame(A('/host'), `typeof grab`), (v) => v === 'function', 'the frame loaded')
    await inFrame(A('/host'), `grab('both', { video: true, audio: true }); 1`)
    await allowUntilLive(() => inFrame(A('/host'), 'JSON.stringify(live())'), 'the frame has live tracks')
    const c = await until(() => capturing(id), (c) => c && c.camera && c.microphone, 'the tab is marked', 6000)
    assert.deepEqual(c.frames, [`127.0.0.1:${port2}`])
    const mark = await until(() => markOf(id), (r) => r, 'the mark on the row')
    assert.match(mark.label, new RegExp(`from 127\\.0\\.0\\.1:${port2}`))
    // the frame stops its tracks: the page's own report cannot quiet a frame's grant
    await inFrame(A('/host'), `window.__s.both.getTracks().forEach((t) => t.stop()); 1`)
    await sleep(800)
    assert.equal((await capturing(id))?.live, true)
    // (d) the main frame going elsewhere clears it
    await t.dispatch('tab.navigate', { itemId: id, url: A('/elsewhere') }).catch(() => tabEval(`location.href = ${JSON.stringify(A('/elsewhere'))}; 1`))
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url === A('/elsewhere') && !win(s).tabs[id]?.capturing, 'navigation cleared the mark')
    assert.equal(await markOf(id), null)
  })

  await part('DEV-06 (c) a page that reports no tracks while still capturing keeps the mark', async () => {
    const id = await open(A('/call'))
    await tabEval(`grab('both', { video: true, audio: true }); 1`)
    await allowUntilLive(() => tabEval('JSON.stringify(live())'), 'live tracks')
    await until(() => markOf(id), (r) => r, 'the mark on the row')
    // every track now claims to have ended, and says so: what the page reports drops to zero
    await tabEval(`(() => {
      const rs = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'readyState').get
      window.realState = (t) => rs.call(t)
      Object.defineProperty(MediaStreamTrack.prototype, 'readyState', { get() { return 'ended' } })
      for (const t of window.__s.both.getTracks()) t.dispatchEvent(new Event('ended'))
      return 1
    })()`)
    assert.equal(await tabEval(`window.__s.both.getTracks().map(realState).join()`), 'live,live', 'still capturing')
    await sleep(800)
    const c = await capturing(id)
    assert.ok(c && c.camera && c.microphone, 'the mark stays: ' + JSON.stringify(c))
    assert.ok(await markOf(id), 'the mark is on the row')
    // (d) a reload is a new page visit: cleared
    await t.dispatch('tab.reload', { itemId: id }).catch(() => tabEval('location.reload(); 1'))
    s = await t.waitFor((s) => !win(s).tabs[id]?.capturing, 'the reload cleared the mark')
  })

  // ===================================================================== A11Y-01
  /** every control in a renderer's accessibility tree (what VoiceOver reads) that has no name */
  const CONTROL_ROLES = new Set(['button', 'link', 'menuitem', 'option', 'textbox', 'searchbox', 'combobox', 'switch', 'checkbox', 'radio', 'tab', 'slider', 'listbox', 'menuitemcheckbox', 'menuitemradio', 'spinbutton', 'PopUpButton', 'toggleButton', 'treeitem', 'row', 'gridcell'])
  const axControls = async (prefix) => {
    const [, tree] = await cdp(prefix, [['Accessibility.enable', {}], ['Accessibility.getFullAXTree', {}]])
    return tree.nodes
      .filter((n) => !n.ignored && CONTROL_ROLES.has(n.role?.value))
      .map((n) => ({ role: n.role.value, name: (n.name?.value || '').trim(), id: n.backendDOMNodeId }))
  }
  /** names VoiceOver can say and tell apart: none empty, each with a word in it, no two buttons alike in one view */
  const checkNames = (where, controls, { unique = true } = {}) => {
    assert.deepEqual(controls.filter((c) => !c.name), [], `${where}: unnamed controls`)
    assert.deepEqual(controls.filter((c) => !/\p{L}/u.test(c.name)).map((c) => c.name), [], `${where}: names with no word, only symbols`)
    if (!unique) return
    const seen = new Map()
    for (const c of controls.filter((c) => c.role === 'button')) seen.set(c.name, (seen.get(c.name) || 0) + 1)
    assert.deepEqual([...seen].filter(([, n]) => n > 1).map(([name]) => name), [], `${where}: buttons that sound the same`)
  }
  await part('A11Y-01 VoiceOver gets a name for every sidebar row, toolbar button and command bar entry', async () => {
    // a sidebar with every kind of row: a favorite, a folder with a pinned tab, a Today tab, a playing tab, downloads
    const fav = await t.dispatch('tab.new', { url: A('/fav') })
    await t.dispatch('tab.favorite', { itemId: fav })
    const pin = await t.dispatch('tab.new', { url: A('/pinned') })
    await t.dispatch('tab.pin', { itemId: pin })
    await t.dispatch('folder.new', { name: 'Reading', itemIds: [pin] })
    const tone = await open(A('/tone'))
    assert.equal(await tabEval('tone()'), 'playing')
    await t.waitFor((s) => win(s).tabs[tone]?.audible, 'a playing tab')
    await open(A('/today'))
    await t.dispatch('downloads.open', { show: true })
    await sleep(500)
    const shellUrl = await ev(({ webContents }) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell'))?.getURL())
    const shell = await axControls(shellUrl)
    checkNames('sidebar', shell, { unique: false })
    const names = shell.map((c) => c.name)
    for (const want of ['fav', 'Reading', 'today', 'Mute tab', 'Archive all Today tabs', 'New Tab', 'Downloads', 'Back', 'Forward', 'Reload', 'Site Settings', 'Personal', 'New space', 'Close downloads'])
      assert.ok(names.some((n) => n.startsWith(want)), `a control named ${want}: ${names.join(' | ')}`)
    await t.dispatch('downloads.open', { show: false })
    await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(`document.querySelector('audio').pause(); 1`), A('/tone'))
    // the command bar with results of several kinds
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'to' }]))
    await until(() => overlayJs(`document.querySelectorAll('[data-cmd-row]').length`), (n) => n >= 3, 'rows')
    const bar = await axControls('swyr://overlay')
    assert.ok(bar.filter((c) => c.role === 'option').length >= 3, 'command bar entries are options: ' + JSON.stringify(bar))
    checkNames('command bar', bar, { unique: false })
    await t.dispatch('commandbar.close')
    // the toolbar's popovers and the space editor
    for (const [cmd, kind] of [['find.open', 'find'], ['siteSettings.open', 'siteSettings'], ['style.panel', 'stylePanel'], ['space.edit', 'spaceEdit']]) {
      await t.dispatch(cmd, {})
      await t.waitFor((s) => win(s).overlay?.kind === kind, kind)
      await sleep(400)
      checkNames(kind, await axControls('swyr://overlay'))
      await t.dispatch('overlay.close')
      await t.waitFor((s) => !win(s).overlay, kind + ' closed')
    }
  })

  // ===================================================================== A11Y-02
  await part('A11Y-02 every sidebar row and toolbar control can be reached and used from the keyboard alone', async () => {
    const fav = await t.dispatch('tab.new', { url: A('/kfav') })
    await t.dispatch('tab.favorite', { itemId: fav })
    const pin = await t.dispatch('tab.new', { url: A('/kpinned') })
    await t.dispatch('tab.pin', { itemId: pin })
    const folder = await t.dispatch('folder.new', { name: 'Keys', itemIds: [pin] })
    const other = await open(A('/kother'))
    const here = await open(A('/khere'))
    // one step of history, so Back is a live button
    await tabEval(`location.href = '/khere2'; 1`)
    await t.waitFor((s) => s.items.find((i) => i.id === here)?.url === A('/khere2') && !win(s).tabs[here]?.loading, 'second page')
    const shellKeys = (evs) => ev((_e, [w, e]) => globalThis.__swyr.sendInputIn(w, 'shell', e), [W, evs])
    const focused = () => ev(() => globalThis.__swyr.focusedTarget())
    const current = () => shellJs(`(() => { const e = document.activeElement; if (!e || e === document.body) return null; return e.dataset.itemId || e.getAttribute('aria-label') || e.getAttribute('title') || e.textContent.trim().slice(0, 40) })()`)
    await t.dispatch('sidebar.focus', { to: 'page' })
    await until(focused, (v) => v === 'page', 'the page has focus')
    // F6 in the page: the sidebar, on the active row
    assert.equal(await ev((_e, e) => globalThis.__swyr.sendInput('page', e), key('F6')), true)
    await until(focused, (v) => v === 'shell', 'F6 moved focus to the sidebar')
    await until(current, (v) => v === here, 'the active row has focus')
    // Tab reaches every row and every toolbar button: after each Tab the focus is read once it has moved (the key and
    // the read travel separately, so reading at once could see the element before, and the next Tab skip one)
    const seen = []
    const reached = (name) => seen.some((x) => x === name || String(x).startsWith(name))
    const wants = [fav, folder, pin, other, here, 'Back', 'Reload', 'Site Settings', 'New Tab', 'Archive', 'Downloads', 'Personal', 'New space', 'Hide sidebar']
    let prev = await current()
    for (let i = 0; i < 120 && !wants.every(reached); i++) {
      assert.equal(await shellKeys(key('Tab')), true, 'the sidebar took the Tab key')
      const c = await until(current, (v) => v !== prev, 'Tab moved the focus', 5000)
      if (c) seen.push(c)
      prev = c
    }
    for (const want of wants) assert.ok(reached(want), `Tab reaches ${want}: ${[...new Set(seen)].join(' | ')}`)
    // Shift+Tab goes back
    await shellJs(`document.querySelector('[data-item-id="${other}"]').focus(); 1`)
    await until(current, (v) => v === other, 'the row has focus')
    await shellKeys(key('Tab', ['shift']))
    await until(current, (v) => v !== other, 'Shift+Tab moved')
    // Return on a row opens that tab
    await shellJs(`document.querySelector('[data-item-id="${other}"]').focus(); 1`)
    await shellKeys(key('Enter'))
    s = await t.waitFor((s) => win(s).activeItemId === other, 'Return opened the row')
    // Space on a folder row collapses it, again opens it
    await shellJs(`document.querySelector('[data-item-id="${folder}"]').focus(); 1`)
    await shellKeys(key('Space'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === folder)?.collapsed === true, 'Space collapsed the folder')
    await shellKeys(key('Space'))
    s = await t.waitFor((s) => !s.items.find((i) => i.id === folder)?.collapsed, 'and opened it')
    // Shift+F10 on a row: its menu, the same one a right-click shows
    await shellJs(`document.querySelector('[data-item-id="${other}"]').focus(); 1`)
    const menus = (await ev(() => globalThis.__swyr.menuLog())).length
    await shellKeys(key('F10', ['shift']))
    const log = await until(() => ev(() => globalThis.__swyr.menuLog()), (l) => l.length > menus, 'the row menu')
    const labels = log[log.length - 1]
    for (const l of ['Rename…', 'Pin', 'Duplicate', 'Copy URL', 'Archive Tab']) assert.ok(labels.includes(l), `the menu has ${l}: ${labels.join('|')}`)
    // a toolbar button works with Return: Reload
    await shellJs(`[...document.querySelectorAll('button')].find((b) => (b.title || '').startsWith('Reload')).focus(); 1`)
    await tabEval(`window.__mark = 1; 1`)
    // a real Return also types a character, which is what presses a focused button
    await shellKeys([{ type: 'keyDown', keyCode: 'Enter' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Enter' }])
    await until(() => tabEval(`window.__mark === undefined`), (v) => v === true, 'Return on Reload reloaded the page')
    // Escape on a row, or F6 again: back to the page
    await shellJs(`document.querySelector('[data-item-id="${other}"]').focus(); 1`)
    await shellKeys(key('Escape'))
    await until(focused, (v) => v === 'page', 'Escape went back to the page')
    await ev((_e, e) => globalThis.__swyr.sendInput('page', e), key('F6'))
    await until(focused, (v) => v === 'shell', 'F6 again: the sidebar')
    await shellKeys(key('F6'))
    await until(focused, (v) => v === 'page', 'F6 from the sidebar: the page')
  })

  // ===================================================================== BKM-01
  await part('BKM-01 a page can be saved as a bookmark without keeping its tab, filed in a folder, and found by title or address', async () => {
    const id = await open(A('/recipes/lasagna'))
    await tabEval(`document.title = 'Grandma Lasagna'; 1`)
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Grandma Lasagna', 'title')
    // from the menu bar: Archive > Bookmark This Page
    const archive = await menuLabels('Archive')
    for (const l of ['Bookmark This Page', 'Bookmarks', 'Export Bookmarks…']) assert.ok(archive.some((i) => i.label === l), 'Archive menu has ' + l)
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((i) => i.label === 'Archive').submenu.items.find((i) => i.label === 'Bookmark This Page').click())
    s = await t.waitFor((s) => (s.bookmarks || []).some((b) => b.url === A('/recipes/lasagna')), 'bookmarked')
    const b = s.bookmarks.find((b) => b.url === A('/recipes/lasagna'))
    assert.equal(b.title, 'Grandma Lasagna')
    // filed in a folder, then the tab goes away: the bookmark stays
    assert.equal(await t.dispatch('bookmark.update', { id: b.id, folder: 'Cooking' }), true)
    await t.dispatch('tab.close', { id })
    s = await t.waitFor((s) => !s.items.some((i) => i.id === id), 'the tab is gone')
    assert.equal(s.bookmarks.find((x) => x.id === b.id).folder, 'Cooking')
    assert.ok(!s.items.some((i) => i.url === A('/recipes/lasagna')), 'no tab or sidebar row for it')
    // a second one, saved from the command bar's command into a folder
    await open(A('/docs/setup'))
    const second = await t.dispatch('bookmark.add', { folder: 'Work' })
    assert.equal(typeof second, 'string')
    // the command bar finds it by title, then by address
    for (const q of ['lasagna', 'recipes/lasa']) {
      await t.dispatch('commandbar.open', { mode: 'new' })
      await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
      await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
      assert.ok(await typeIn('swyr://overlay', [{ text: q }]))
      const row = await until(() => overlayJs(`(() => { const r = document.querySelector('[data-cmd-row][data-kind="bookmark"]'); return r ? r.textContent : null })()`), (v) => v, 'a bookmark row for ' + q)
      assert.match(row, /Grandma Lasagna/)
      await t.dispatch('commandbar.close')
      await t.waitFor((s) => !win(s).overlay, 'bar closed')
    }
    // Enter on the row opens it again
    await t.dispatch('commandbar.open', { mode: 'new' })
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: 'grandma lasagna' }]))
    await until(() => overlayJs(`Boolean(document.querySelector('[data-cmd-row][data-kind="bookmark"]'))`), (v) => v === true, 'the row')
    for (let i = 0; i < 12; i++) {
      if (/Grandma Lasagna/.test(await overlayJs(`document.querySelector('[cmdk-item][aria-selected="true"]')?.textContent || ''`))) break
      assert.ok(await typeIn('swyr://overlay', key('Down')))
    }
    assert.ok(await typeIn('swyr://overlay', key('Enter')))
    s = await t.waitFor((s) => active(s)?.url === A('/recipes/lasagna'), 'the bookmark opened in a tab')
    // Library > Bookmarks lists them by folder, and filters by title or address
    await t.dispatch('library.open', { section: 'bookmarks' })
    await until(() => inContents('swyr://library', `document.querySelectorAll('[data-bookmark]').length`), (n) => n === 2, 'two bookmarks in the Library')
    assert.deepEqual(await inContents('swyr://library', `[...document.querySelectorAll('[data-bookmark-folder]')].map((e) => e.dataset.bookmarkFolder)`), ['Cooking', 'Work'])
    // removing one from the Library
    await inContents('swyr://library', `document.querySelector('[data-bookmark="${second}"] [aria-label^="Remove"]').click(); 1`)
    s = await t.waitFor((s) => s.bookmarks.length === 1, 'removed')
  })

  // ===================================================================== BKM-02
  await part('BKM-02 favorites, pinned tabs, folders and bookmarks export as a standard bookmarks HTML file', async () => {
    const f = await t.dispatch('tab.new', { url: A('/export/fav?a=1&b=2') })
    await t.dispatch('tab.favorite', { itemId: f })
    const p1 = await t.dispatch('tab.new', { url: A('/export/pinned') })
    await tabEval(`document.title = 'Pinned <one> & "two"'; 1`)
    await t.waitFor((s) => s.items.find((i) => i.id === p1)?.title.startsWith('Pinned <one>'), 'title')
    await t.dispatch('tab.pin', { itemId: p1 })
    await t.dispatch('folder.new', { name: 'Export Folder', itemIds: [p1] })
    await t.dispatch('bookmark.add', { url: A('/export/saved'), title: 'Saved page', folder: 'Shelf' })
    const file = path.join(filesDir, 'bookmarks.html')
    assert.equal(await t.dispatch('bookmarks.exportHtml', { path: file }), file)
    const out = fs.readFileSync(file, 'utf8')
    assert.match(out, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/)
    assert.match(out, /<META HTTP-EQUIV="Content-Type" CONTENT="text\/html; charset=UTF-8">/)
    assert.match(out, /<DT><H3 [^>]*PERSONAL_TOOLBAR_FOLDER="true">Favorites<\/H3>/, 'Favorites become the bookmarks bar')
    assert.ok(out.includes(`<A HREF="${A('/export/fav?a=1&amp;b=2')}"`), 'addresses escaped')
    assert.match(out, /<H3 [^>]*>Personal<\/H3>[\s\S]*<H3 [^>]*>Export Folder<\/H3>\s*\n\s*<DL><p>\s*\n\s*<DT><A HREF="[^"]*\/export\/pinned" ADD_DATE="\d+">Pinned &lt;one&gt; &amp; &quot;two&quot;<\/A>/, 'the space, its folder and the pinned tab inside it')
    assert.match(out, /<H3 [^>]*>Saved Bookmarks<\/H3>[\s\S]*<H3 [^>]*>Shelf<\/H3>[\s\S]*Saved page<\/A>/)
    assert.ok(!/swyr:\/\//.test(out), 'no internal pages')
    // well formed: every folder list closes, and Chromium's own HTML parser reads it back as the same tree
    assert.equal((out.match(/<DL><p>/g) || []).length, (out.match(/<\/DL><p>/g) || []).length)
    await open('file://' + file)
    const tree = await tabEval(`(() => {
      const walk = (dl) => [...dl.children].filter((c) => c.tagName === 'DT').map((dt) => {
        const h = dt.querySelector(':scope > h3'), a = dt.querySelector(':scope > a')
        if (a) return a.textContent
        const sub = dt.querySelector(':scope > dl') || (dt.nextElementSibling && dt.nextElementSibling.tagName === 'DL' ? dt.nextElementSibling : null)
        return { [h.textContent]: sub ? walk(sub) : [] }
      })
      return walk(document.querySelector('dl'))
    })()`)
    const flat = JSON.stringify(tree)
    assert.ok(flat.includes('"Favorites"') && flat.includes('"Export Folder":["Pinned <one> & \\"two\\""]') && flat.includes('"Shelf":["Saved page"]'), flat)
  })

  // ===================================================================== LOGIN-01
  await part('LOGIN-01 swyr can start at login from a Settings switch', async () => {
    await open('swyr://settings')
    const sw = `document.querySelector('[data-setting="openAtLogin"] [role="switch"]')`
    await until(() => inContents('swyr://settings', `${sw}?.getAttribute('aria-checked') ?? null`), (v) => v === 'false', 'the switch, off')
    await inContents('swyr://settings', `${sw}.click(); 1`)
    await until(() => inContents('swyr://settings', `${sw}.getAttribute('aria-checked')`), (v) => v === 'true', 'on')
    assert.equal(await t.dispatch('platform.state').then((p) => p.openAtLogin), true, 'the login item was registered (a hidden run records it)')
    await inContents('swyr://settings', `${sw}.click(); 1`)
    await until(() => inContents('swyr://settings', `${sw}.getAttribute('aria-checked')`), (v) => v === 'false', 'off again')
    assert.equal((await t.dispatch('platform.state')).openAtLogin, false)
  })

  // ===================================================================== LOGIN-02
  await part('LOGIN-02 after another app takes the default browser setting, swyr offers it back in the sidebar and Settings', async () => {
    const setDefault = (v) => ev((_e, x) => globalThis.__swyr.setDefaultBrowser(x), v)
    const becomeActive = () => ev(({ app }) => app.emit('did-become-active'))
    await setDefault(true)
    await becomeActive()
    s = await t.waitFor((s) => s.settings.wasDefaultBrowser === true, 'swyr is the default and remembers it')
    assert.equal(await shellRect('[data-default-browser-lost]'), null, 'no reminder while swyr is the default')
    // another browser takes it; coming back to swyr shows the reminder
    await setDefault(false)
    await becomeActive()
    await until(() => shellRect('[data-default-browser-lost] button'), (r) => r, 'the sidebar offers it back')
    await open('swyr://settings')
    await until(() => inContents('swyr://settings', `document.querySelector('[data-setting="defaultBrowser"]')?.innerText || ''`), (v) => /not your default browser/.test(v) && /Make lathe the default browser/.test(v), 'Settings offers the button')
    // one click: macOS is asked (a hidden run records the hand-over) and the reminder goes
    const btn = await shellRect('[data-default-browser-lost] button')
    assert.equal(await shellClick(btn), true)
    await until(() => shellRect('[data-default-browser-lost]'), (r) => r === null, 'the reminder went away')
    assert.equal((await t.dispatch('platform.state')).defaultBrowser, true)
    // lost again, then "not now": hidden until swyr is the default again
    await setDefault(false)
    await becomeActive()
    await until(() => shellRect('[data-default-browser-lost] [aria-label="Not now"]'), (r) => r, 'the reminder again')
    assert.equal(await shellClick(await shellRect('[data-default-browser-lost] [aria-label="Not now"]')), true)
    await until(() => shellRect('[data-default-browser-lost]'), (r) => r === null, 'dismissed')
    await becomeActive()
    await sleep(300)
    assert.equal(await shellRect('[data-default-browser-lost]'), null, 'stays dismissed')
  })
} finally {
  await t.close()
  server.close()
  server2.close()
}

if (failures.length) {
  console.log('p1-rows-c: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('p1-rows-c: all passed')
