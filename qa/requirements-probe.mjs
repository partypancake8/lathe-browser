// Requirements probe: one hidden launch that observes the capabilities tests/requirements.json cannot settle from the
// code (PDF in a tab, uploads, file drops, codecs, DRM, passkeys, screen capture, the context menu per target, window
// restore). It records what it saw; it proves nothing as done. Rows proven for good live in tests/parity.mjs.
// Local synthetic pages only, throwaway profiles, nothing on screen.
// Usage: node qa/requirements-probe.mjs [out.json]   (after npm run build)
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from '../tests/harness.mjs'
import { startFocusGuard } from './focus-guard.mjs'

// nothing the probe starts may take focus or put a window on screen (qa/out/focus-guard-requirements-probe.json)
startFocusGuard('requirements-probe')

const outFile = process.argv[2] || path.join(os.tmpdir(), 'swyr-requirements-probe.json')
const pdf = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj ' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
)
const pages = {
  '/blank': '<!doctype html><title>Blank</title><h1>blank</h1>',
  '/upload': `<!doctype html><title>Upload</title><input id="f" type="file"><pre id="out"></pre>
<script>document.getElementById('f').addEventListener('change', async (e) => { const f = e.target.files[0]; document.getElementById('out').textContent = f.name + ':' + (await f.text()) })</script>`,
  '/drop': `<!doctype html><title>Drop</title><div id="zone" style="position:fixed;inset:0">drop here</div><pre id="out"></pre>
<script>const z = document.getElementById('zone'); z.addEventListener('dragover', (e) => e.preventDefault());
z.addEventListener('drop', async (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; document.getElementById('out').textContent = f ? f.name + ':' + (await f.text()) : 'no file' })</script>`
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/doc.pdf') {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    return res.end(pdf)
  }
  const body = pages[u.pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' })
  res.end(body ?? 'no')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const result = {}
const note = (k, v) => {
  result[k] = v
  console.log('PROBE', k, JSON.stringify(v).slice(0, 400))
}

process.env.SWYR_WARM_TABS ??= '2'
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-probe-'))
let t = await launch({ userData })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const tabEval = (code) => ev((_e, c) => globalThis.__swyr.evalInActiveTab(c), code)
const active = (s) => s.items.find((i) => i.id === s.windows[0].activeItemId)
async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title && !s.windows[0].tabs[id]?.loading, 'loaded ' + url, 15000).catch(() => null)
  await sleep(600)
  return id
}
/** CDP on the active page through webContents.debugger (Electron's own API, no extra process) */
const cdp = (url, steps) =>
  ev(async ({ webContents }, [u, st]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    if (!wc) return { error: 'no contents' }
    const d = wc.debugger
    if (!d.isAttached()) d.attach('1.3')
    const out = []
    try {
      for (const [method, params] of st) {
        if (method === 'querySelector') {
          const doc = await d.sendCommand('DOM.getDocument', {})
          out.push(await d.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: params.selector }))
        } else if (method === 'DOM.setFileInputFiles') {
          out.push(await d.sendCommand(method, { ...params, nodeId: out[out.length - 1].nodeId }))
        } else out.push(await d.sendCommand(method, params))
      }
    } catch (err) {
      out.push({ error: String(err?.message ?? err) })
    } finally {
      d.detach()
    }
    return out
  }, [url, steps])

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  note('engine', await ev(() => ({ electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node })))

  // ----- web platform features seen from a page
  await open(A('/blank'))
  note(
    'page-apis',
    await tabEval(`(async () => {
      const v = document.createElement('video'), a = document.createElement('audio')
      const ks = async (key) => { try { await navigator.requestMediaKeySystemAccess(key, [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]); return 'available' } catch (e) { return 'refused: ' + e.name } }
      let display = 'not called'
      try { await navigator.mediaDevices.getDisplayMedia({ video: true }); display = 'granted' } catch (e) { display = 'refused: ' + e.name + ' ' + e.message }
      let uvpa = 'n/a'
      try { uvpa = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable() } catch (e) { uvpa = 'error ' + e.name }
      let rph = 'n/a'
      try { navigator.registerProtocolHandler('web+swyrprobe', location.origin + '/blank?u=%s'); rph = 'accepted' } catch (e) { rph = 'refused: ' + e.name }
      return {
        h264: v.canPlayType('video/mp4; codecs="avc1.42E01E"'), hevc: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'),
        vp9: v.canPlayType('video/webm; codecs="vp9"'), av1: v.canPlayType('video/mp4; codecs="av01.0.05M.08"'),
        aac: a.canPlayType('audio/mp4; codecs="mp4a.40.2"'), opus: a.canPlayType('audio/ogg; codecs="opus"'), mp3: a.canPlayType('audio/mpeg'),
        mseH264: window.MediaSource ? MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"') : false,
        widevine: await ks('com.widevine.alpha'), clearkey: await ks('org.w3.clearkey'),
        autoplay: navigator.getAutoplayPolicy ? navigator.getAutoplayPolicy('mediaelement') : 'n/a',
        pip: document.pictureInPictureEnabled, mediaSession: 'mediaSession' in navigator, share: typeof navigator.share,
        webauthn: typeof PublicKeyCredential, uvpa, display, rph,
        usb: typeof navigator.usb, hid: typeof navigator.hid, serial: typeof navigator.serial, bluetooth: typeof navigator.bluetooth,
        notification: typeof Notification, geolocation: 'geolocation' in navigator, clipboard: typeof navigator.clipboard?.readText,
        spellcheckAttr: document.createElement('textarea').spellcheck
      }
    })()`)
  )
  note(
    'session',
    await ev(({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().includes('/blank'))
      const ses = wc.session
      return { spellcheck: ses.isSpellCheckerEnabled(), languages: ses.getSpellCheckerLanguages(), muted: wc.isAudioMuted(), ua: wc.getUserAgent() }
    })
  )

  // ----- PDF in a tab
  await open(A('/doc.pdf'))
  await sleep(2500)
  const s0 = await t.state()
  note('pdf', {
    tabUrl: active(s0)?.url,
    downloads: (s0.downloads || []).map((d) => d.filename + ':' + d.state),
    contents: await ev(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL()).filter((u) => /pdf|mhjfbmdgcfjbbpaeojofohoefgiehjai/.test(u))),
    body: await tabEval(`document.contentType + ' | ' + document.body?.innerHTML.slice(0, 200)`).catch((e) => 'eval error ' + e.message)
  })
  note(
    'pdf-frames',
    await ev(({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith('/doc.pdf'))
      return wc ? wc.mainFrame.framesInSubtree.map((f) => f.url) : []
    })
  )
  note('pdf-capture', await t.capture(path.join(path.dirname(outFile), 'probe-pdf.png')).catch((e) => 'capture error ' + e.message))

  // ----- a file input filled the way a picker fills it, and a file dropped on a page
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-probe-files-'))
  const file = path.join(dir, 'probe-upload.txt')
  fs.writeFileSync(file, 'probe bytes')
  await open(A('/upload'))
  note('upload-cdp', await cdp(A('/upload'), [['querySelector', { selector: '#f' }], ['DOM.setFileInputFiles', { files: [file] }]]))
  await sleep(500)
  note('upload-page', await tabEval(`document.getElementById('out').textContent`))
  await open(A('/drop'))
  const drag = (type) => ['Input.dispatchDragEvent', { type, x: 100, y: 100, data: { items: [], files: [file], dragOperationsMask: 1 } }]
  note('drop-cdp', await cdp(A('/drop'), [drag('dragEnter'), drag('dragOver'), drag('drop')]))
  await sleep(600)
  const s1 = await t.state()
  note('drop-page', { text: await tabEval(`document.getElementById('out')?.textContent ?? 'navigated'`).catch((e) => 'eval error ' + e.message), activeUrl: active(s1)?.url })

  // ----- trackpad: a synthesized pinch on a page (visual zoom), and what a two-finger horizontal scroll does to history
  await open(A('/blank'))
  await open(A('/upload'))
  note('pinch-cdp', await cdp(A('/upload'), [['Input.synthesizePinchGesture', { x: 200, y: 200, scaleFactor: 2, gestureSourceType: 'touch' }]]))
  await sleep(400)
  note('pinch-scale', await tabEval('visualViewport.scale'))
  const before = (await t.state()).items.length
  await ev(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
    for (let i = 0; i < 30; i++) wc.sendInputEvent({ type: 'mouseWheel', x: 200, y: 200, deltaX: 40, deltaY: 0, hasPreciseScrollingDeltas: true, canScroll: true, phase: i === 0 ? 'began' : 'changed' })
  }, A('/upload'))
  await sleep(1200)
  const sw = await t.state()
  note('two-finger-swipe', { activeUrl: active(sw)?.url, items: sw.items.length, before })

  // ----- the page context menu for each target
  await open(A('/blank'))
  const menuFor = async (params) => {
    await ev(({ webContents }, [u, p]) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
      wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, ...p })
    }, [A('/blank'), params])
    return t.dispatch('contextMenu.last')
  }
  note('menu-page', await menuFor({}))
  note('menu-link', await menuFor({ linkURL: A('/p/x'), linkText: 'x' }))
  note('menu-image', await menuFor({ mediaType: 'image', srcURL: A('/img.png'), hasImageContents: true }))
  note('menu-video', await menuFor({ mediaType: 'video', srcURL: A('/v.mp4') }))
  note('menu-selection', await menuFor({ selectionText: 'hello world' }))
  note('menu-editable-misspelled', await menuFor({ isEditable: true, misspelledWord: 'helo', dictionarySuggestions: ['hello', 'help'], editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } }))

  // ----- where internal pages open (design: Settings, Library and History as Today rows or not)
  for (const cmd of ['settings.open', 'library.open', 'history.open']) {
    await t.dispatch(cmd)
    await sleep(500)
    const s = await t.state()
    const it = active(s)
    note('surface-' + cmd, { url: it?.url, section: it?.section, kind: it?.kind })
  }

  // ----- importing the same sidebar file twice
  const sample = path.join(path.dirname(new URL(import.meta.url).pathname), '../tests/fixtures/sidebar-sample.json')
  const count = (s) => ({ spaces: s.spaces.length, items: s.items.length })
  const c0 = count(await t.state())
  const r1 = await t.dispatch('import.arc', { path: sample })
  const c1 = count(await t.state())
  const r2 = await t.dispatch('import.arc', { path: sample })
  const c2 = count(await t.state())
  note('arc-import-twice', { c0, r1, c1, r2, c2 })

  // ----- the menus
  note('app-menu', await ev(({ Menu }) => Menu.getApplicationMenu().items.map((m) => [m.label, m.submenu?.items.filter((x) => x.type !== 'separator').map((x) => x.label || x.role) ?? []])))

  // ----- windows across a restart
  await t.dispatch('window.new')
  await t.waitFor((s) => s.windows.filter((w) => w.kind !== 'mini').length === 2, 'two windows')
  note('before-restart', { windows: (await t.state()).windows.length })
  await t.close()
  t = await launch({ userData })
  await sleep(2500)
  const s2 = await t.state()
  note('after-restart', { windows: s2.windows.length, items: s2.items.length })
} catch (err) {
  note('error', String(err?.stack ?? err))
} finally {
  await t.close()
  server.close()
}
fs.writeFileSync(outFile, JSON.stringify(result, null, 1))
console.log('probe written to', outFile)
