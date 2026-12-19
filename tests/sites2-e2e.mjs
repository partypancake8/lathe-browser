// Pages that broke only in swyr when compared with stock Chromium (BUGS.md rows from 460), each reproduced with a local
// page only, in a hidden launch with a temporary profile.
//   S1  the ad blocker's scriptlets for a page run before the page's first script, once: a scriptlet that turns off a
//       site's ad blocker wall (it rewrites what the page's first inline script reads) ran only after that script,
//       so the wall stayed up where the same lists take it down in Chrome. The hiding styles still apply (bug 460)
//   S2  with the ad blocker off, or the site on the allow list, no scriptlet runs in the page (bug 460)
//   S3  a page that embeds a frame of its own address runs the scriptlet once in each frame: the record that a
//       document already ran its scriptlets belongs to that frame alone (bug 460)
// SITES2_ONLY=S1[,S2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('sites2', 10)
const only = (process.env.SITES2_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('sites2:', name)
  try {
    await fn()
    console.log('sites2: PASS', name)
  } catch (err) {
    console.log('sites2: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

// the page reads, in its very first script, the value a scriptlet sets: what an inline script that decides on a wall sees
const PAGE = `<!doctype html><html><head><title>early</title><script>window.__atStart = String(window.__swyrMark)</script></head>
<body><div class="sponsor-box">sponsored</div><p>page text</p>
<script>if (window === top && location.pathname === '/s3') { const f = document.createElement('iframe'); f.src = location.href; document.body.appendChild(f) }</script></body></html>`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const listDir = tmpDir('swyr-sites2-')
process.env.SWYR_ADBLOCK_FILTERS = path.join(listDir, 'filters.txt')
fs.writeFileSync(process.env.SWYR_ADBLOCK_FILTERS, ['127.0.0.1##+js(swyr-test-mark, __swyrMark)', '127.0.0.1##.sponsor-box'].join('\n') + '\n')
process.env.SWYR_ADBLOCK_RESOURCES = path.join(listDir, 'resources.json')
fs.writeFileSync(
  process.env.SWYR_ADBLOCK_RESOURCES,
  JSON.stringify({
    redirects: [],
    scriptlets: [
      {
        name: 'swyr-test-mark.js',
        aliases: [],
        dependencies: [],
        body: "function swyrTestMark(name) { window[name] = 'set'; window[name + 'Runs'] = (window[name + 'Runs'] || 0) + 1 }"
      }
    ]
  })
)

const t = await launch()
const pageEval = (u, js) =>
  t.app.evaluate(({ webContents }, [u, code]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.executeJavaScript(code), [u, js])
const report = (u) => pageEval(u, `({ atStart: window.__atStart, runs: window.__swyrMarkRuns ?? 0, hidden: getComputedStyle(document.querySelector('.sponsor-box')).display })`)
async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn().catch(() => null)
    if (v) return v
    await sleep(200)
  }
  throw new Error('timeout waiting for ' + label)
}
/** open a page in a new tab and read what it saw once the late cosmetic answer has had time to come */
async function visit(u) {
  await t.dispatch('tab.new', { url: u })
  await until(() => pageEval(u, `document.readyState === 'complete'`), 'page ' + u)
  await sleep(1500)
  return report(u)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // the profile's request path is ready once a blocked style rule can apply; the first visit waits for it
  await until(async () => (await t.dispatch('platform.state'))?.requestBlocking !== undefined, 'platform state')

  await part('S1 scriptlets run before the page first script, once, and hiding styles still apply', async () => {
    const r = await visit(at('/s1'))
    assert.ok(r, 'the page did not answer')
    assert.equal(r.atStart, 'set', `the page's first script ran before the scriptlet: ${JSON.stringify(r)}`)
    assert.equal(r.runs, 1, `the scriptlet ran ${r.runs} times: ${JSON.stringify(r)}`)
    assert.equal(r.hidden, 'none', `the hiding rule no longer applies: ${JSON.stringify(r)}`)
    // a second document in the same tab gets its own early run
    const u2 = at('/s1b')
    await t.app.evaluate(({ webContents }, [from, to]) => webContents.getAllWebContents().find((w) => w.getURL() === from)?.loadURL(to), [at('/s1'), u2])
    await until(() => pageEval(u2, `document.readyState === 'complete'`), 'second page')
    await sleep(1500)
    const r2 = await report(u2)
    assert.equal(r2.atStart, 'set', `second document: ${JSON.stringify(r2)}`)
    assert.equal(r2.runs, 1, `second document: ${JSON.stringify(r2)}`)
  })

  await part('S2 no scriptlet runs with the ad blocker off or the site allowed', async () => {
    await t.dispatch('adblock.toggle', { enabled: false })
    const off = await visit(at('/s2-off'))
    assert.equal(off.atStart, 'undefined', `blocker off: ${JSON.stringify(off)}`)
    assert.equal(off.runs, 0, `blocker off: ${JSON.stringify(off)}`)
    assert.equal(off.hidden, 'block', `blocker off: ${JSON.stringify(off)}`)
    await t.dispatch('adblock.toggle', { enabled: true })
    await t.dispatch('adblock.allowSite', { host: '127.0.0.1', allow: true })
    const allowed = await visit(at('/s2-allowed'))
    assert.equal(allowed.atStart, 'undefined', `site allowed: ${JSON.stringify(allowed)}`)
    assert.equal(allowed.runs, 0, `site allowed: ${JSON.stringify(allowed)}`)
    await t.dispatch('adblock.allowSite', { host: '127.0.0.1', allow: false })
    const on = await visit(at('/s2-on'))
    assert.equal(on.atStart, 'set', `blocker back on: ${JSON.stringify(on)}`)
    assert.equal(on.runs, 1, `blocker back on: ${JSON.stringify(on)}`)
  })
  await part('S3 a frame of the page own address runs the scriptlet once, and so does the page', async () => {
    const u = at('/s3')
    const r = await visit(u)
    assert.equal(r.atStart, 'set', `top: ${JSON.stringify(r)}`)
    assert.equal(r.runs, 1, `top ran it ${r.runs} times`)
    const inner = await until(() => pageEval(u, `(() => { const w = document.querySelector('iframe')?.contentWindow; return w && w.document.readyState === 'complete' && w.location.href === location.href ? { runs: w.__swyrMarkRuns ?? 0 } : null })()`), 'the inner frame')
    await sleep(1500)
    const again = await pageEval(u, `({ top: window.__swyrMarkRuns ?? 0, inner: document.querySelector('iframe').contentWindow.__swyrMarkRuns ?? 0 })`)
    assert.ok(inner, 'no inner frame')
    assert.deepEqual(again, { top: 1, inner: 1 }, `scriptlet runs per frame: ${JSON.stringify(again)}`)
  })
} finally {
  await t.close()
  server.close()
  fs.rmSync(listDir, { recursive: true, force: true })
}

if (failures.length) {
  console.log('sites2: FAILED', failures.join('; '))
  process.exit(1)
}
console.log('sites2: all parts passed')
process.exit(0)
