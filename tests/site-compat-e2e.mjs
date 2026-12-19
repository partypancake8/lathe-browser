// Site compatibility faults a comparison against stock Chromium found (BUGS.md rows from 230), each reproduced with
// local pages only, in hidden launches with temporary profiles.
//   C1  the in-process site runner can give pages the screen: with SWYR_TEST_VISIBLE_PAGES=1 a page reports
//       visibilityState visible, gets animation frames and sees an IntersectionObserver fire, while no window is
//       shown; a page that finishes loading at once is still reported as loaded (bug 233)
//   C2  opening and closing tabs in one window adds no listeners to it, and no emitter goes over its listener limit;
//       C2b a whole run, ad blocker on, prints no listener-limit warning (bug 232)
//   C3  the client hints object serializes (JSON.stringify(navigator.userAgentData)) with Chrome's brand list instead
//       of running out of stack (bug 231)
//   C4  a page whose load event never comes is still sampled: the runner reports it still loading with its text,
//       not as a site that timed out with nothing (bug 233)
//   C5  every built-in function swyr replaces in a page reads as native: no prototype, no own properties beyond
//       length and name, not a constructor, native source text, and Function.prototype.toString throws for a
//       non-function without a frame of its own (bug 230)
// SITE_ONLY=C1[,C2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, repo, sleep, testElectron } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('site-compat', 20)
const only = (process.env.SITE_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('site-compat:', name)
  try {
    await fn()
    console.log('site-compat: PASS', name)
  } catch (err) {
    console.log('site-compat: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const fixtures = path.join(repo, 'tests/fixtures/site-compat')
/** extra routes a part adds: path -> (req, res) => void */
const routes = new Map()
const seen = [] // every request: { path, headers }
const hanging = new Set()
const server = http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0]
  seen.push({ path: req.url, headers: req.rawHeaders })
  // never answered: the page that asked for it never fires its load event
  if (p === '/never-answers.png') return void hanging.add(res)
  const route = routes.get(p)
  if (route) return route(req, res)
  const file = path.join(fixtures, path.normalize(p).replace(/^(\.\.[/\\])+/, ''))
  if (file.startsWith(fixtures + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const type = file.endsWith('.js') || file.endsWith('.mjs') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8'
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    return res.end(fs.readFileSync(file))
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`

/**
 * run the in-process site runner (src/main/test/SiteCheck.ts) over local pages in a hidden app with a throwaway
 * profile; resolves with its rows
 */
async function sweep(urls, { env = {}, adblock = false, filters } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-site-compat-'))
  const cfg = path.join(dir, 'sites.json')
  const out = path.join(dir, 'rows.json')
  fs.writeFileSync(cfg, JSON.stringify({ sites: urls.map((url, i) => ({ key: `p${i}`, kind: 'local', url })), adblock, slots: 1 }))
  const extra = {}
  if (filters) {
    extra.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')
    fs.writeFileSync(extra.SWYR_ADBLOCK_FILTERS, filters)
  }
  const child = spawn(testElectron(), [path.join(repo, 'out/main/index.js')], {
    env: { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: path.join(dir, 'profile'), SWYR_SITECHECK: out, SWYR_SITESWEEP: cfg, ...extra, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000 + urls.length * 60_000)
  await new Promise((r) => child.once('exit', r))
  clearTimeout(timer)
  const data = JSON.parse(fs.readFileSync(out, 'utf8'))
  fs.rmSync(dir, { recursive: true, force: true })
  return { rows: data.rows, meta: data.meta, log }
}

const probeOf = (row) => {
  const m = /visibility (\{.*?\})/.exec(row?.snippet ?? '')
  return m ? JSON.parse(m[1]) : null
}

await part('C1 the site runner gives pages the screen without a window', async () => {
  const { rows, meta } = await sweep([A('/visibility.html')], { env: { SWYR_TEST_VISIBLE_PAGES: '1' } })
  assert.equal(meta.visiblePages, true)
  const row = rows[0]
  // the page's own record, taken 2.3 s after it started: what a site that waits for the screen sees
  const probe = probeOf(row)
  assert.ok(probe, `the page did not report: ${JSON.stringify(row)}`)
  assert.equal(probe.visibility, 'visible', JSON.stringify(probe))
  assert.ok(probe.raf >= 30, `only ${probe.raf} animation frames in 2 s`)
  assert.equal(probe.intersected, true, 'IntersectionObserver never fired')
  // the runner's own sample of the same thing
  assert.equal(row.visibility, 'visible')
  assert.ok(row.frames >= 15, `runner saw ${row.frames} frames in 1 s`)
  // a local page loads before the runner can watch it; it is still a page that loaded
  assert.equal(row.load, 'ok', `load "${row.load}"`)
  assert.equal(row.httpStatus, 200)
  // without the option the runner keeps the hidden behaviour and says so in its row
  const hidden = (await sweep([A('/visibility.html')])).rows[0]
  assert.equal(hidden.load, 'ok', `hidden load "${hidden.load}"`)
  assert.equal(hidden.visibility, 'hidden')
  assert.equal(hidden.frames, 0)
})

await part('C2 tabs opened and closed in a window add no listeners to it', async () => {
  const t = await launch()
  try {
    await t.waitIdle()
    const count = () => t.app.evaluate(({ app, BaseWindow, webContents }) => {
      const w = BaseWindow.getAllWindows().find((x) => !x.isDestroyed())
      const tab = webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && /\/visibility\.html$/.test(wc.getURL()))
      const exts = tab?.session.extensions
      return w
        ? {
            resized: w.listenerCount('resized'),
            focus: w.listenerCount('focus'),
            closed: w.listenerCount('closed'),
            contentsCreated: app.listenerCount('web-contents-created'),
            extensionUnloaded: exts ? exts.listenerCount('extension-unloaded') : 0,
            // what Node warns about: any of these over its emitter's limit
            over: [
              ['window', w],
              ['app', app],
              ['extensions', exts],
              ['tab', tab]
            ].flatMap(([name, e]) => (e ? e.eventNames().filter((n) => e.listenerCount(n) > e.getMaxListeners()).map((n) => `${name} ${String(n)} ${e.listenerCount(n)}`) : []))
          }
        : null
    })
    const open = async () => {
      const id = await t.dispatch('tab.new', { url: A('/visibility.html') })
      await sleep(400)
      return id
    }
    const cycle = async () => {
      const id = await t.dispatch('tab.new', { url: A('/visibility.html') })
      await sleep(400)
      await t.dispatch('tab.close', { id, force: true })
      await sleep(200)
    }
    await cycle()
    const before = await count()
    for (let i = 0; i < 12; i++) await cycle()
    const after = await count()
    assert.ok(before && after, 'no window')
    for (const k of ['resized', 'focus', 'closed', 'contentsCreated']) assert.ok(after[k] <= before[k], `${k} listeners ${before[k]} -> ${after[k]} after 12 tabs`)
    // with a tab open, no emitter has more listeners for one event than its limit (Node's MaxListenersExceeded warning)
    const id = await open()
    const now = await count()
    await t.dispatch('tab.close', { id, force: true })
    assert.ok(now.extensionUnloaded > 0, 'the tab session has no extension listeners to count')
    assert.deepEqual(now.over, [], `over the listener limit: ${now.over.join('; ')}`)
  } finally {
    await t.close()
  }
})

await part('C2b a run of the site runner with the ad blocker on warns about no listener limit', async () => {
  const { rows, log } = await sweep([A('/visibility.html'), A('/visibility.html?2')], { adblock: true })
  assert.equal(rows.length, 2)
  const warned = log.split('\n').filter((l) => /MaxListenersExceeded/.test(l))
  assert.deepEqual(warned, [], warned.join('\n'))
})

await part('C3 the client hints object serializes with the Chrome brand list', async () => {
  const row = (await sweep([A('/ua-data.html')])).rows[0]
  const m = /uadata (\{.*?\})/.exec(row?.snippet ?? '')
  assert.ok(m, `the page did not report: ${JSON.stringify(row)}`)
  const r = JSON.parse(m[1])
  assert.equal(r.error, undefined, `JSON.stringify threw: ${r.error}`)
  assert.match(r.brands, /Google Chrome/)
  assert.match(r.brands, /Chromium/)
  assert.equal(r.mobile, false)
  assert.equal(row.uncaught, 0, row.firstUncaught)
})

await part('C4 a page that never finishes loading is still sampled', async () => {
  const row = (await sweep([A('/never-loads.html')])).rows[0]
  assert.match(row.load, /still loading/, `load "${row.load}"`)
  assert.ok(row.textLength > 100, `text ${row.textLength}, note "${row.note}"`)
  assert.equal(row.blank, false)
  assert.equal(row.title, 'never finishes loading')
})

await part('C5 the functions swyr puts on a page read as native', async () => {
  const row = (await sweep([A('/natives.html')])).rows[0]
  const m = /natives (\d+) /.exec(row?.snippet ?? '')
  assert.ok(m, `the page did not report: ${JSON.stringify(row)}`)
  assert.equal(Number(m[1]), 0, `functions that do not read as native: ${row.snippet}`)
  assert.equal(row.uncaught, 0, row.firstUncaught)
})

for (const res of hanging) res.destroy()
server.close()
if (failures.length) {
  console.log(`site-compat: ${failures.length} failed: ${failures.join('; ')}`)
  process.exit(1)
}
console.log('site-compat: all passed')
