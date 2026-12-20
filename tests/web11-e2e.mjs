// The site finder's comparison with stock Chromium (qa/find/compare.mjs) blamed swyr for what the sites or the
// finder's own Chromium side did (BUGS.md rows 760 to 762). Local pages and evidence files only; nothing loads a
// public site.
//   W1  a site that resets connections fails both browsers: a main document swyr lost to a reset is not a finding
//       when Chromium's own requests to that site were reset the same way, or its second load failed as swyr's did;
//       a failure Chromium never saw still is (760)
//   W2  both sides render under the same display settings: the finder's stock Chromium is told the reduced motion,
//       appearance and contrast swyr's pages take from the system, so a page that renders differently under them
//       (markup made for full motion and a light theme, thrown away by its script) shows no error in swyr alone (761)
//   W3  a page whose cookie notice the ad blocker hid is not called blank; a page that drew nothing still is (762)
// WEB_ONLY=W1[,W2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { repo, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('web11', 10)
const only = (process.env.WEB_ONLY ?? '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((o) => name.startsWith(o + ' '))) return
  console.log('web11:', name)
  try {
    await fn()
    console.log('web11: PASS', name)
  } catch (err) {
    console.log('web11: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const FINDER = path.join(repo, 'qa/find/compare.mjs')

// ---------- evidence a finder run leaves, for --recompare (loads nothing)

const swyrRow = (key, url, extra = {}) => ({
  key, kind: 'compare', url, adblock: true, load: 'ok', httpStatus: 200, finalUrl: url, title: 'A page', snippet: 'Words of the page go on here',
  textLength: 3000, elements: 400, media: 2, blank: false, spinner: false, consoleErrors: 0, firstError: '', firstErrorSource: '', uncaught: 0,
  firstUncaught: '', crashed: '', dragElements: 0, dragRules: 0, blocked: 0, webdriver: false, ms: 9000, note: '', ...extra
})
const chromeRow = (key, url, extra = {}) => ({
  key, url, load: 'ok', httpStatus: 200, crashed: '', pageErrors: [], consoleErrors: 0, requestsFailed: [], responses: { [url]: 200 },
  sample: { text: 3000, snippet: 'Words of the page go on here', elements: 400, media: 2, busy: false, title: 'A page', url, wd: true, ready: 'complete' },
  extra: { href: url, visibility: 'visible', raf: true, failedResources: [], failedImages: [], loadMs: 900 }, ms: 9000, ...extra
})
const reset = (url) => ({ load: 'fail -101 ERR_CONNECTION_RESET', httpStatus: 200, finalUrl: `swyr://error/?code=-101&name=ERR_CONNECTION_RESET&url=${encodeURIComponent(url)}`, title: 'not available', snippet: 'The connection was reset', textLength: 140, elements: 40, media: 0 })
const chromeReset = (url) => ({ load: `fail net::ERR_CONNECTION_RESET at ${url}`, httpStatus: 0, requestsFailed: [{ url, error: 'net::ERR_CONNECTION_RESET', type: 'document' }], responses: {}, sample: { text: 0, snippet: '', elements: 1, media: 0, busy: false, title: '', url: 'chrome-error://chromewebdata/', wd: true, ready: 'complete' }, extra: null })

function recompare(sites) {
  const out = tmpDir('swyr-web11-find-')
  const ev = path.join(out, 'compare')
  fs.mkdirSync(ev, { recursive: true })
  fs.writeFileSync(path.join(ev, 'summary.json'), JSON.stringify({ ranAt: new Date().toISOString(), chromium: '0', swyrApps: [] }))
  fs.writeFileSync(path.join(ev, 'probe.json'), JSON.stringify({ swyr: null, chromium: null }))
  sites.forEach((s, i) => {
    const key = `s${i}`
    const host = new URL(s.url).hostname
    const row = swyrRow(key, s.url, s.swyr)
    const c = chromeRow(key, s.url, s.chromium)
    const second = s.second ? { s: swyrRow(key, s.url, s.second.swyr), sx: null, c: s.second.chromium === null ? null : chromeRow(key, s.url, s.second.chromium) } : null
    fs.writeFileSync(path.join(ev, `${host}.json`), JSON.stringify({ site: s.url, host, key, findings: [], swyr: { row, page: s.page ?? null }, chromium: c, second }))
  })
  const r = spawnSync(process.execPath, [FINDER, '--recompare', '--out', out, '--work', path.join(out, 'work')], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.status, 0, `the finder failed: ${r.stdout}\n${r.stderr}`)
  return fs.readFileSync(path.join(out, 'compare.tsv'), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t')[0])
}

await part('W1 a site that resets both browsers is not a failed load in swyr', async () => {
  const ids = recompare([
    // Chromium's first load got the page, but the site reset Chromium's requests for its files the same way
    {
      url: 'https://resets-files.test/',
      swyr: reset('https://resets-files.test/'),
      chromium: { requestsFailed: [{ url: 'https://resets-files.test/style.css', error: 'net::ERR_CONNECTION_RESET', type: 'stylesheet' }] },
      second: { swyr: reset('https://resets-files.test/'), chromium: chromeReset('https://resets-files.test/') }
    },
    // Chromium's first load was clean; its second load was reset just as swyr's was
    {
      url: 'https://resets-later.test/',
      swyr: reset('https://resets-later.test/'),
      second: { swyr: reset('https://resets-later.test/'), chromium: chromeReset('https://resets-later.test/') }
    },
    // control: Chromium loaded cleanly both times, swyr was reset both times
    { url: 'https://resets-swyr.test/', swyr: reset('https://resets-swyr.test/'), second: { swyr: reset('https://resets-swyr.test/'), chromium: {} } }
  ])
  assert.ok(!ids.includes('cmp-resets-files.test-load-failed'), `a reset Chromium saw too was blamed on swyr: ${ids}`)
  assert.ok(!ids.includes('cmp-resets-later.test-load-failed'), `a second load reset in both was blamed on swyr: ${ids}`)
  assert.ok(ids.includes('cmp-resets-swyr.test-load-failed'), `a reset only swyr got went unreported: ${ids}`)
  // the error page of a load the site refused is not a blank page either
  assert.ok(!ids.some((id) => /^cmp-resets-(files|later)\.test-/.test(id)), `a site that reset both browsers still made a row: ${ids}`)
})

await part('W3 a page with a hidden cookie notice is not blank; an empty page is', async () => {
  const text = 'Search Images Video Maps Translate'
  const banner = ' This site uses cookies to keep its services working and to measure how they are used; read more about them and choose what to allow in the settings at any time. Accept all Reject all Settings'
  const notice = { textLength: text.length, snippet: text, elements: 240, media: 0, blocked: 6, spinner: true }
  const chromeNotice = { sample: { text: (text + banner).length, snippet: (text + banner).slice(0, 160), elements: 262, media: 0, busy: true, title: 'Search', url: 'https://notice.test/', wd: true, ready: 'complete' } }
  const empty = { textLength: 12, snippet: 'Search Image', elements: 30, media: 0, blocked: 6, blank: false }
  const ids = recompare([
    { url: 'https://notice.test/', swyr: notice, chromium: chromeNotice, second: { swyr: notice, chromium: chromeNotice } },
    { url: 'https://empty.test/', swyr: empty, second: { swyr: empty, chromium: {} } }
  ])
  assert.ok(!ids.includes('cmp-notice.test-blank'), `a page whose notice the blocker hid was called blank: ${ids}`)
  assert.ok(ids.includes('cmp-empty.test-blank'), `a page that drew nothing went unreported: ${ids}`)
})

// ---------- both sides on one local page

// markup made for full motion and a light theme; under reduced motion or a dark theme the page's script throws it
// away, as a server-rendered page does when its hydration does not match
const PAGE = `<!doctype html><html><head><title>Display settings</title></head><body>
<div id="app" data-motion="full" data-theme="light"><h1>Display settings</h1><p>${'The page draws its markup for full motion and a light theme. '.repeat(8)}</p></div>
<script>
  const want = { motion: 'full', theme: 'light' }
  const got = { motion: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduce' : 'full', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' }
  // later, as a hydration runs once its scripts have loaded
  if (got.motion !== want.motion || got.theme !== want.theme) setTimeout(() => { throw new Error('markup did not match: ' + JSON.stringify(got)) }, 1500)
</script></body></html>`

await part('W2 the finder runs stock Chromium under the display settings swyr pages see', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(PAGE)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/display`
  const work = tmpDir('swyr-web11-sides-')
  // the finder's own two sides, in a child that imports the finder's parts
  const code = `
    const f = await import(${JSON.stringify(FINDER)})
    const sites = [{ key: 's0', url: ${JSON.stringify(url)}, host: '127.0.0.1' }]
    const deadline = Date.now() + 150_000
    const [sw, ch] = await Promise.all([f.runSwyr('t', sites, null, deadline, { adblock: false }), f.runChromium(sites, null, deadline, f.sweepSample())])
    const s = sw.rows[0] ?? null
    const sx = sw.extra.get('s0') ?? null
    const c = ch.rows.get('s0') ?? null
    const unit = [f.chromiumMedia(() => ''), f.chromiumMedia((d, k) => ({ reduceMotion: '1', AppleInterfaceStyle: 'Dark', increaseContrast: '1' })[k] ?? '')]
    console.log('RESULT ' + JSON.stringify({ s, sx, c, findings: f.compareSite(sites[0], s, sx, c), unit }))
    process.exit(0)
  `
  // run asynchronously: the page's server lives in this process
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, '--', '--work', work, '--out', path.join(work, 'out')], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  const timer = setTimeout(() => child.kill('SIGKILL'), 240_000)
  const status = await new Promise((resolve) => child.once('exit', resolve))
  clearTimeout(timer)
  server.close()
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '))
  assert.ok(line, `the finder's parts did not run: status ${status}\n${stdout.slice(-1500)}\n${stderr.slice(-1500)}`)
  const { s, sx, c, findings, unit } = JSON.parse(line.slice(7))
  assert.deepEqual(unit[0], { reducedMotion: 'no-preference', colorScheme: 'light', contrast: 'no-preference' }, 'unset system settings')
  assert.deepEqual(unit[1], { reducedMotion: 'reduce', colorScheme: 'dark', contrast: 'more' }, 'reduced motion, dark appearance, more contrast')
  assert.equal(s?.load, 'ok', `swyr did not load the page: ${JSON.stringify(s)}`)
  assert.ok(c?.sample, `Chromium did not load the page: ${JSON.stringify(c)}`)
  assert.ok(sx?.media && c.extra?.media, `a side did not report its display settings: swyr ${JSON.stringify(sx?.media)}, chromium ${JSON.stringify(c.extra?.media)}`)
  assert.deepEqual(c.extra.media, sx.media, 'stock Chromium saw other display settings than swyr')
  // the page threw in both or in neither; either way nothing is swyr's alone
  assert.equal(Boolean(c.pageErrors.length), s.uncaught > 0, `errors: swyr ${s.uncaught}, chromium ${JSON.stringify(c.pageErrors)}`)
  assert.deepEqual(findings.findings.map((x) => x.kind), [], `findings on a page both drew alike: ${JSON.stringify(findings)}`)
})

if (failures.length) {
  console.log(`web11: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('web11: all passed')
