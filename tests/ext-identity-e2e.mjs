// An installed extension's own pages present the same browser as web pages, headless, against a local server:
//   1. a request from an extension page outside a tab (a side panel, popup or options page) carries the Sec-CH-UA brand
//      list with "Google Chrome", as the page's tab requests do
//   2. navigator.userAgentData in that page, and in a worker it starts, names "Google Chrome"
//   3. the user agent string stays Chrome's
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext-identity-e2e', 3)

const failures = []
const check = (label, fn) => {
  try {
    fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

const got = new Map()
const server = http.createServer((req, res) => {
  got.set(req.url.split('?')[0], { hint: req.headers['sec-ch-ua'] ?? null, ua: req.headers['user-agent'] ?? '' })
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' })
  res.end('ok')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://localhost:${server.address().port}`

const t = await launch()
try {
  const s = await t.waitFor((st) => st.windows?.length === 1, 'window')
  const profile = s.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-identity') })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'extension loaded: ' + JSON.stringify(ext))
  // the page outside a tab, as a side panel or popup is
  await t.app.evaluate(
    async ({ session, WebContentsView }, [part, id]) => {
      const v = new WebContentsView({ webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await v.webContents.loadURL(`chrome-extension://${id}/page.html`)
      globalThis.__extPage = v
    },
    [partition, ext.id]
  )
  const inExt = (js) => t.app.evaluate((_e, j) => globalThis.__extPage.webContents.executeJavaScript(j, true), js)
  await inExt(`fetch(${JSON.stringify(base + '/from-extension-page')}).then((r) => r.status)`)
  const page = await inExt(`(async () => {
    const w = new Worker('worker.js')
    const worker = await new Promise((r) => { w.onmessage = (e) => r(e.data); w.postMessage(1) })
    return { brands: (navigator.userAgentData?.brands ?? []).map((b) => b.brand), worker, ua: navigator.userAgent }
  })()`)
  // the same request from a web page in a tab, for comparison
  await t.dispatch('tab.new', { url: base + '/tab-page' })
  await sleep(1500)
  const fromExt = got.get('/from-extension-page')
  const fromTab = got.get('/tab-page')
  console.log(JSON.stringify({ fromExt, fromTab, page }))
  check('1 an extension page request names Google Chrome in Sec-CH-UA, as a tab request does', () => {
    assert.match(fromExt?.hint ?? '', /"Google Chrome";v="\d+"/, JSON.stringify(fromExt))
    assert.equal(fromExt?.hint, fromTab?.hint)
  })
  check('2 navigator.userAgentData in the extension page names Google Chrome', () => assert.ok(page.brands.includes('Google Chrome'), JSON.stringify(page.brands)))
  check('2 navigator.userAgentData in a worker of the extension page names Google Chrome', () => assert.ok(page.worker.includes('Google Chrome'), JSON.stringify(page.worker)))
  check('3 the user agent stays Chrome\'s', () => {
    assert.match(page.ua, /Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/)
    assert.doesNotMatch(page.ua, /Electron|swyr/)
    assert.equal(fromExt?.ua, fromTab?.ua)
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-identity-e2e: all passed')
