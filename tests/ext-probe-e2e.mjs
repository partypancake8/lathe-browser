// Optional probe with a real, full-featured side panel extension: an unpacked copy in the folder SWYR_EXT_PROBE_DIR
// (nothing else names it). Skipped when the variable is unset or the folder is missing. In a fresh test profile,
// signed out and with no native hosts reachable (SWYR_NATIVE_HOST_DIRS is an empty folder), it checks:
//   1. the extension's service worker starts and is still running after its startup work
//   2. no console message of the service worker, side panel or other extension pages reports a missing extension API
//      ("is not a function", "undefined", "not supported", "not yet implemented")
//   3. the toolbar button opens the extension's side panel docked in the window, and its first screen renders
// A screenshot of the window with the panel goes to SWYR_EXT_PROBE_OUT/sidepanel.png (or a temporary folder), with
// the captured console beside it.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'

const dir = process.env.SWYR_EXT_PROBE_DIR
if (!dir || !fs.existsSync(path.join(dir, 'manifest.json'))) {
  console.log('EXT PROBE skipped (SWYR_EXT_PROBE_DIR not set)')
  process.exit(0)
}
process.env.SWYR_WARM_TABS ??= '2'
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-ext-probe-'))
const out = process.env.SWYR_EXT_PROBE_OUT || work
fs.mkdirSync(out, { recursive: true })
const hostDir = path.join(work, 'no-hosts')
fs.mkdirSync(hostDir)
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
const step = (s) => console.log('step', s)

const page = fs.readFileSync(path.join(repo, 'tests/fixtures/ext-apis-page.html'))
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(page)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/page`

const MISSING_API = /is not a function|undefined|not supported|not yet implemented|not implemented|is not available/i
const t = await launch()
const win = (s) => s.windows[0]
const consoleLog = () => t.app.evaluate(() => globalThis.__probeConsole ?? [])
try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  // every console message of extension contexts, from before the extension loads
  await t.app.evaluate(({ app, session }, part) => {
    const ses = session.fromPartition(part)
    const log = (globalThis.__probeConsole = [])
    const levels = ['verbose', 'info', 'warning', 'error']
    ses.serviceWorkers.on('console-message', (_e, d) =>
      log.push({ from: 'worker', level: typeof d.level === 'number' ? levels[d.level] : (d.level ?? levels[d.messageLevel] ?? 'info'), message: String(d.message), source: String(d.sourceUrl ?? '') })
    )
    app.on('web-contents-created', (_e, wc) => {
      wc.on('console-message', (ev, lvl, msg, _line, src) => {
        const url = wc.isDestroyed() ? '' : wc.getURL()
        if (!url.startsWith('chrome-extension://')) return
        const level = ev?.level ?? (typeof lvl === 'number' ? levels[lvl] : 'info')
        log.push({ from: url.split('?')[0], level, message: String(ev?.message ?? msg), source: String(ev?.sourceId ?? src ?? '') })
      })
    })
  }, partition)

  step('1 load and service worker')
  const ext = await t.dispatch('extensions.loadUnpacked', { path: dir })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'extension loaded: ' + JSON.stringify(ext))
  const running = () =>
    t.app.evaluate(({ session }, [part, id]) => {
      const all = session.fromPartition(part).serviceWorkers.getAllRunning()
      return Object.values(all).some((w) => String(w.scope).startsWith(`chrome-extension://${id}/`))
    }, [partition, ext.id])
  let t0 = Date.now()
  while (!(await running()) && Date.now() - t0 < 20000) await sleep(250)
  assert.equal(await running(), true, 'service worker started')

  step('2 side panel from the toolbar button')
  await t.dispatch('tab.new', { url })
  await t.waitFor((s) => win(s).tabs[win(s).activeItemId]?.loading === false || !win(s).tabs[win(s).activeItemId]?.loading, 'page')
  await sleep(1500)
  assert.equal(await t.dispatch('extensions.openPopup', { id: ext.id }), true)
  const s = await t.waitFor((x) => win(x).sidePanel?.extensionId === ext.id, 'side panel open', 20000)
  const panelEval = (js) => t.app.evaluate((_e, j) => globalThis.__swyr.sidePanelEval(j), js)
  // the first screen: the page has rendered visible text and controls
  let screen = null
  t0 = Date.now()
  while (Date.now() - t0 < 30000) {
    screen = await panelEval(
      `(() => { const text = (document.body?.innerText ?? '').trim(); return { url: location.pathname, text: text.slice(0, 400), length: text.length, controls: document.querySelectorAll('button, a, input, textarea').length, ready: document.readyState } })()`
    ).catch(() => null)
    if (screen && screen.ready === 'complete' && screen.length > 0 && screen.controls > 0) break
    await sleep(500)
  }
  assert.ok(screen && screen.length > 0 && screen.controls > 0, 'side panel rendered: ' + JSON.stringify(screen))
  assert.doesNotMatch(screen.text, /not supported/i, 'the extension did not report an unsupported browser')
  await sleep(2000)
  assert.ok(await t.capture(path.join(out, 'sidepanel.png')), 'screenshot')
  const frame = win(s).sidePanel.frame
  assert.ok(win(s).paneRects.every((r) => r.x + r.width <= frame.x), 'docked beside the page')

  step('3 still running, console clean')
  await sleep(3000)
  assert.equal(await running(), true, 'service worker still running')
  const log = await consoleLog()
  fs.writeFileSync(path.join(out, 'probe-console.json'), JSON.stringify({ screen, log }, null, 1))
  const missing = log.filter((m) => (m.level === 'error' || m.level === 'warning') && MISSING_API.test(m.message))
  assert.deepEqual(missing, [], 'missing-API messages')
  const errors = log.filter((m) => m.level === 'error')
  console.log(`EXT PROBE OK: worker running, panel ${screen.url} rendered (${screen.length} chars, ${screen.controls} controls), ${log.length} console messages, ${errors.length} errors, none about missing APIs`)
} finally {
  await t.close()
  server.close()
}
