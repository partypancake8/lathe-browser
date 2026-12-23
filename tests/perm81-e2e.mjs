// Permission questions that wait for a favorite in a blank window, and those of web frames in an extension's page. One
// hidden launch, pages on 127.0.0.1 and localhost (two sites), a small extension made here, fake camera.
//   B1 a favorite open in a blank window asks from the background: its question waits, the favorite is listed in that
//      window's command bar, and picking it there shows the question
//   B2 a question on screen in a blank window waits when the person leaves the favorite, and closing the favorite says no
//   X1 a web frame in an extension's page that is in no tab is refused without a question
//   X2 in a tab, it puts a question up that names the frame's site and the extension; closed, it is a no and nothing is kept
//   X3 its Allow holds for that site in that page: the extension's page is still refused, and the site asks on its own page
//   X6 (after X3) its Allow does not hold where the extension's page is in no tab
//   X4 its Block is kept for the frame, without a second question
//   X5 a swyr page loads no web frame
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm81-e2e', 4)
process.env.SWYR_WARM_TABS ??= '6'
process.env.SWYR_FAKE_MEDIA = '1'

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

const CAM = `window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }`
/** the paths the server was asked for */
const seen = new Set()
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  seen.add(pathname)
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${pathname.slice(1)}</title><body>page<script>${CAM}</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`
const HOST_B = `localhost:${port}`
const B = (p) => `http://${HOST_B}${p}`

const extDir = fs.realpathSync(tmpDir('swyr-perm81-'))
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0', name: 'perm81 frames' }))
fs.writeFileSync(path.join(extDir, 'page.js'), CAM)
fs.writeFileSync(path.join(extDir, 'page.html'), `<!doctype html><title>frames</title><script src="page.js"></script><iframe allow="camera" src="${B('/framed')}"></iframe>`)

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
/** run in the page at this address, or in its frame at the other one */
const js = (url, code, frame) =>
  ev(({ webContents }, [u, c, f]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    const at = f ? wc?.mainFrame.framesInSubtree.find((x) => x.url === f) : wc?.mainFrame
    return at ? at.executeJavaScript(c, true) : '__gone__'
  }, [url, code, frame])
async function until(get, ok, label, ms = 8000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch((e) => String(e))
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
const windowOf = (s, id) => s.windows.find((w) => w.id === id)
const promptIn = (s, id) => (windowOf(s, id)?.overlay?.kind === 'permission' ? windowOf(s, id).overlay : null)
const getPrompt = (id) => t.waitFor((s) => promptIn(s, id), 'a question', 5000).then((s) => promptIn(s, id))
const runIn = (id, cmd, p = {}) => ev((_e, [i, c, a]) => globalThis.__swyr.dispatchIn(i, c, a), [id, cmd, p])
const settled = (url, frame) => until(() => js(url, 'r', frame), (x) => !['pending', 'none', '__gone__'].includes(x), 'an answer')
const ready = (url, frame) => until(() => js(url, 'typeof cam', frame), (x) => x === 'function', 'loaded ' + (frame ?? url))

try {
  const main = (await t.waitFor((s) => s.windows?.length === 1, 'started')).windows[0].id

  // ----- a favorite in a blank window
  const favorite = await t.dispatch('tab.new', { url: A('/fav') })
  await ready(A('/fav'))
  await t.dispatch('tab.move', { itemId: favorite, section: 'favorites' })
  await t.dispatch('tab.close', { id: favorite })
  await until(() => js(A('/fav'), '1'), (x) => x === '__gone__', 'loaded nowhere')
  const blank = await t.dispatch('window.newBlank', {})
  await t.waitFor((s) => windowOf(s, blank), 'the blank window')
  const own = await runIn(blank, 'tab.new', { url: A('/own') })
  await ready(A('/own'))

  await check('B1 the question of a favorite in the background of a blank window waits, and comes up when it is picked in the command bar', async () => {
    await runIn(blank, 'tab.activate', { id: favorite })
    await ready(A('/fav'))
    await runIn(blank, 'tab.activate', { id: own })
    await js(A('/fav'), 'cam(); 1')
    await sleep(1000)
    const s = await t.state()
    assert.deepEqual([await js(A('/fav'), 'r'), promptIn(s, blank), windowOf(s, blank).activeItemId], ['pending', null, own], 'it waits, and the tab on screen is left alone')
    await runIn(blank, 'commandbar.open', { mode: 'new' })
    const pick = () =>
      ev(async ({ webContents }) => {
        for (const w of webContents.getAllWebContents()) {
          if (w.isDestroyed() || !w.getURL().startsWith('swyr://overlay')) continue
          const hit = await w.executeJavaScript(`(() => { const row = [...document.querySelectorAll('[data-cmd-row]')].find((r) => r.textContent.startsWith('favFavorite')); row?.click(); return Boolean(row) })()`)
          if (hit) return true
        }
        return false
      })
    await until(pick, (x) => x === true, 'the favorite in the command bar')
    const p = await getPrompt(blank)
    assert.deepEqual([p.permission, p.origin, windowOf(await t.state(), blank).activeItemId], ['camera', A(''), favorite])
    await runIn(blank, 'permission.respond', { allow: false, promptId: p.promptId, remember: false })
    assert.equal(await settled(A('/fav')), 'NotAllowedError')
  })

  await check('B2 a question on screen waits when the person leaves the favorite, and closing the favorite says no', async () => {
    await runIn(blank, 'overlay.close', {})
    await runIn(blank, 'tab.activate', { id: favorite })
    await js(A('/fav'), 'cam(); 1')
    const p = await getPrompt(blank)
    await runIn(blank, 'tab.activate', { id: own })
    await t.waitFor((s) => !promptIn(s, blank), 'off the screen', 5000)
    await sleep(500)
    assert.equal(await js(A('/fav'), 'r'), 'pending')
    await runIn(blank, 'tab.activate', { id: favorite })
    assert.equal((await getPrompt(blank)).promptId, p.promptId, 'the same question')
    await runIn(blank, 'tab.activate', { id: own })
    await runIn(blank, 'tab.close', { id: favorite })
    await until(() => js(A('/fav'), '1'), (x) => x === '__gone__', 'closed')
    await sleep(300)
    assert.equal(promptIn(await t.state(), blank), null)
    assert.equal((await t.state()).settings.sitePermissions?.[A('')]?.camera, undefined, 'nothing kept')
  })
  await runIn(blank, 'window.close')
  await t.waitFor((s) => !windowOf(s, blank), 'closed')

  // ----- a web frame in an extension's page
  const ext = await t.dispatch('extensions.loadUnpacked', { path: extDir })
  const page = `chrome-extension://${ext.id}/page.html`
  const framed = B('/framed')
  // the page in a hidden window of its own first, which then opens it in a tab as an extension does
  const profile = (await t.state()).profiles.find((x) => !x.incognito)
  const openHidden = (address) =>
    ev(async ({ session, BrowserWindow }, [part, url]) => {
      globalThis.__p81 = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await globalThis.__p81.loadURL(url)
    }, [profile.partition || `persist:profile-${profile.id}`, address])
  await openHidden(page)
  await ready(page, framed)
  await check('X1 a web frame of an extension\'s page that is in no tab is refused without a question', async () => {
    await js(page, 'cam(); 1', framed)
    assert.equal(await settled(page, framed), 'NotAllowedError')
    assert.equal(promptIn(await t.state(), main), null)
  })
  await js(page, `void chrome.tabs.create({ url: 'page.html' }).catch(() => undefined); 1`)
  const tab = (await t.waitFor((s) => s.items.some((i) => i.url === page), 'the page in a tab')).items.find((i) => i.url === page).id
  await ev(() => globalThis.__p81.destroy())
  await t.dispatch('tab.activate', { id: tab })
  await ready(page, framed)
  const kept = async () => {
    const all = (await t.state()).settings.sitePermissions ?? {}
    return [B(''), `chrome-extension://${ext.id}`].map((o) => all[o]?.camera)
  }

  await check('X2 a web frame in an extension\'s page puts a question up that names its own site and the extension', async () => {
    await js(page, 'cam(); 1', framed)
    const p = await getPrompt(main)
    assert.deepEqual([p.permission, p.origin, p.host, p.embeddedIn, p.lasts], ['camera', B(''), HOST_B, 'the extension "perm81 frames"', 'session'])
    assert.equal(await js(page, 'r', framed), 'pending', 'nothing before the answer')
    await t.dispatch('overlay.close', {})
    assert.equal(await settled(page, framed), 'NotAllowedError')
    assert.deepEqual(await kept(), [undefined, undefined])
  })

  await check('X3 its Allow is for that site in that page, not for the extension nor for the site on its own page', async () => {
    await js(page, 'cam(); 1', framed)
    await t.dispatch('permission.respond', { allow: true, promptId: (await getPrompt(main)).promptId })
    assert.equal(await settled(page, framed), 'ok')
    await js(page, 'cam(); 1')
    assert.equal(await settled(page), 'NotAllowedError', 'the extension\'s page')
    assert.equal(promptIn(await t.state(), main), null)
    assert.deepEqual(await kept(), [undefined, undefined])
    await t.dispatch('tab.new', { url: B('/alone') })
    await ready(B('/alone'))
    await js(B('/alone'), 'cam(); 1')
    const p = await getPrompt(main)
    assert.deepEqual([p.origin, p.embeddedIn], [B(''), undefined], 'the site on its own page asks')
    await t.dispatch('overlay.close', {})
    assert.equal(await settled(B('/alone')), 'NotAllowedError')
  })

  await check('X6 its Allow does not hold where the extension\'s page is in no tab', async () => {
    const outside = page + '?outside'
    const state = `navigator.permissions.query({ name: 'camera' }).then((p) => p.state)`
    await openHidden(outside)
    await ready(outside, framed)
    await js(outside, 'cam(); 1', framed)
    const got = { asked: await settled(outside, framed), state: await js(outside, state, framed), inTab: await js(page, state, framed) }
    assert.deepEqual(got, { asked: 'NotAllowedError', state: 'denied', inTab: 'granted' })
    assert.equal(promptIn(await t.state(), main), null)
    await ev(() => globalThis.__p81.destroy())
    await js(page, 'cam(); 1', framed)
    assert.equal(await settled(page, framed), 'ok', 'the tab keeps it')
  })

  await check('X4 its Block is kept for the frame', async () => {
    await t.dispatch('siteSettings.resetPermissions', { origin: B('') })
    await t.dispatch('tab.activate', { id: tab })
    await js(page, 'cam(); 1', framed)
    await t.dispatch('permission.respond', { allow: false, promptId: (await getPrompt(main)).promptId })
    assert.equal(await settled(page, framed), 'NotAllowedError')
    await js(page, 'cam(); 1', framed)
    assert.equal(await settled(page, framed), 'NotAllowedError')
    assert.equal(promptIn(await t.state(), main), null, 'no second question')
    await t.dispatch('siteSettings.resetPermissions', { origin: B('') })
  })

  await check('X5 a swyr page loads no web frame', async () => {
    await t.dispatch('tab.new', { url: 'swyr://settings' })
    const inPage = (code) => ev(({ webContents }, c) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://settings')).executeJavaScript(c), code)
    await until(() => inPage('document.readyState'), (x) => x === 'complete', 'the page')
    const loaded = `new Promise((done) => { document.addEventListener('securitypolicyviolation', (e) => done(e.effectiveDirective)); const f = document.createElement('iframe'); f.src = '${B('/inswyr')}'; document.body.append(f); setTimeout(() => done('none'), 3000) })`
    assert.equal(await inPage(loaded), 'frame-src')
    assert.deepEqual([seen.has('/framed'), seen.has('/inswyr')], [true, false], 'asked of the server')
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm81-e2e: all passed')
