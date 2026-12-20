// A same-site frame that a redirect sends to another site (BUGS row 1120), in one hidden launch with a temporary
// profile and local pages only.
//   F1  swyr loads the frame (the server sees it land on the other local site), the page's own resource timing shows
//       it with status 0 and no sizes (the response of a frame that ends on another site is hidden from the page),
//       and the site finder's stability rule, given that swyr load and stock loads that saw the 302 on the network
//       and the same hidden timing entry in the page, reports no failed first-party request
// FRAME29_ONLY=F1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { stability } from '../qa/find/compare.mjs'

watchdog('frame29', 4)
const only = (process.env.FRAME29_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}

// ----- local pages: /framed on 127.0.0.1 holds a frame at /hop, which redirects to localhost (another site)
const seen = []
const text = '<p>' + 'A plain local test page with enough words to count as a drawn page. '.repeat(6) + '</p>'
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  seen.push(url)
  if (url.startsWith('/framed')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>framed</title><h1>framed</h1>${text}<iframe src="/hop?silent=1" width="300" height="80"></iframe>`)
  } else if (url.startsWith('/hop')) {
    res.writeHead(302, { location: `http://localhost:${server.address().port}/landed`, 'cache-control': 'no-store' })
    res.end()
  } else if (url.startsWith('/landed')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end('<!doctype html><p>landed</p>')
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

// the finder's rule for a failed request as the page sees it (qa/find/compare.mjs, its page probe): an entry on the
// page's own origin with status 0 and no sizes, or any status of 400 and up
const TIMING = `(() => performance.getEntriesByType('resource').filter((e) => {
  let same = false
  try { same = new URL(e.name).origin === location.origin } catch (err) { /* not a URL */ }
  const status = e.responseStatus || 0
  const noBody = e.encodedBodySize === 0 && e.transferSize === 0 && e.decodedBodySize === 0
  return status >= 400 || (same && status === 0 && noBody && e.initiatorType !== 'beacon')
}).map((e) => ({ url: e.name, status: e.responseStatus || 0, type: e.initiatorType })))()`

const t = await launch()
try {
  await t.waitIdle()
  await part('F1', 'a redirected same-site frame that loads is no failed request in the finder', async () => {
    const url = `${base}/framed`
    await t.dispatch('tab.new', { url })
    const t0 = Date.now()
    while (!seen.includes('/landed') && Date.now() - t0 < 20000) await sleep(200)
    assert.ok(seen.includes('/landed'), `the frame never reached the other site: ${seen.join(' ')}`)
    let failedResources = []
    const t1 = Date.now()
    while (Date.now() - t1 < 15000) {
      failedResources = (await t.app.evaluate(
        async ({ webContents }, [u, js]) => (await webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.executeJavaScript(js, true)) ?? null,
        [url, TIMING]
      )) ?? []
      if (failedResources.some((r) => r.url.includes('/hop'))) break
      await sleep(250)
    }
    const hop = failedResources.find((r) => r.url.includes('/hop'))
    assert.ok(hop && hop.status === 0 && hop.type === 'iframe', `the page's timing did not hide the frame's response: ${JSON.stringify(failedResources)}`)

    const site = { key: 's0', url, host: '127.0.0.1', idx: 0 }
    const swyrLoad = (adblock) => ({
      s: { key: 's0', load: 'ok', httpStatus: 200, textLength: 500, elements: 20, media: 0, snippet: 'framed', uncaught: 0, firstUncaught: '', blockedHosts: [] },
      sx: { href: url, visibility: 'visible', raf: true, loadMs: 300, failedResources, failedImages: [] },
      adblock
    })
    // the stock engine's network log has the 302; its page's timing has the same hidden entry
    const stockLoad = () => ({
      key: 's0', load: 'ok', httpStatus: 200, crashed: '', pageErrors: [], requestsFailed: [], responses: { [`${base}/hop`]: 302 },
      sample: { text: 500, media: 0, elements: 20, url, snippet: 'framed' }, extra: { loadMs: 300, failedResources: [{ ...hop }], failedImages: [] }
    })
    const k = stability(site, { swyr: [swyrLoad(true), swyrLoad(true), swyrLoad(false)], stock: [stockLoad(), stockLoad(), stockLoad()] }).find((x) => x.kind === 'first-party-requests')
    assert.ok(!k, `the finder called the frame a failed request: ${k && `${k.verdict}, swyr ${k.swyr.join('/')}, stock ${k.stock.join('/')}`}`)
  })
} finally {
  await t.close()
  server.close()
}

if (failed.length) {
  console.log(`frame29: ${failed.length} part(s) failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('frame29: all parts passed')
