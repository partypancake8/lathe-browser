// Permission questions that wait for a favorite in a blank window. One hidden launch, pages on 127.0.0.1, fake camera.
//   B1 a favorite open in a blank window asks from the background: its question waits, the favorite is listed in that
//      window's command bar, and picking it there shows the question
//   B2 a question on screen in a blank window waits when the person leaves the favorite, and closing the favorite says no
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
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
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${pathname.slice(1)}</title><body>page<script>${CAM}</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`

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
  await t.waitFor((s) => s.windows?.length === 1, 'started')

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
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm81-e2e: all passed')
