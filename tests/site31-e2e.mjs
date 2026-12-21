// Three site finder measuring mistakes (BUGS rows 1160 to 1162), in one hidden launch with a temporary profile and
// local pages only. Each part loads a local page in swyr to show the page-side behaviour, then gives the finder's
// stability rule (qa/find/compare.mjs) swyr loads built from what that page showed and stock loads that saw the same.
//   L1  a page whose last image never finishes draws its text and never fires load in swyr; when the stock page drew
//       it and never fired load either, the finder reports no "load never finished" (it still does when the stock
//       page fired load) (1160)
//   R1  a page whose own file fails on some loads (the server drops the connection) shows that file with status 0
//       and as an image that did not decode; a failure the stock page's own record showed on another of its loads,
//       or a different file on each swyr load, is no stable failed request (a file that fails in every swyr load and
//       no stock load still stands) (1161)
//   E1  a page the server refuses with 403 whose script's request fails throws "Failed to fetch"; stock loads that
//       were refused the same way and threw the same error make it unstable, not swyr's own (1162)
// SITE31_ONLY=L1,R1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { stability } from '../qa/find/compare.mjs'

watchdog('site31', 4)
const only = (process.env.SITE31_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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

// ----- local pages
const text = '<p>' + 'A plain local test page with enough words to count as a drawn page. '.repeat(6) + '</p>'
const held = []
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const page = (status, body) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>local test page</title><h1>local test page</h1>${text}${body}`)
  }
  if (url.startsWith('/never')) page(200, '<img src="/slow.png" width="10" height="10">')
  // answers nothing, ever: the page's load event waits on it
  else if (url.startsWith('/slow.png')) held.push(res)
  else if (url.startsWith('/flaky')) page(200, '<img src="/logo.png" width="10" height="10"><img src="/ok.png" width="10" height="10">')
  // the server drops the connection for this file: the page sees no response
  else if (url.startsWith('/logo.png')) req.socket.destroy()
  else if (url.startsWith('/ok.png')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    res.end(PNG)
  } else if (url.startsWith('/refused')) page(403, '<script>fetch("/gone").then((r) => r.ok || Promise.reject(new TypeError("Failed to fetch")))</script>')
  else if (url.startsWith('/gone')) req.socket.destroy()
  else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

// the finder's page probe for failed files (qa/find/compare.mjs EXTRA): images that did not decode, and entries on the
// page's own origin with status 0 and no sizes
const PROBE = `(() => {
  const failedImages = []
  for (const img of document.images) {
    const src = img.currentSrc || img.src
    if (src && img.complete && img.naturalWidth === 0) failedImages.push(src)
  }
  const failedResources = performance.getEntriesByType('resource').filter((e) => {
    let same = false
    try { same = new URL(e.name).origin === location.origin } catch (err) { /* not a URL */ }
    const status = e.responseStatus || 0
    const noBody = e.encodedBodySize === 0 && e.transferSize === 0 && e.decodedBodySize === 0
    return status >= 400 || (same && status === 0 && noBody && e.initiatorType !== 'beacon')
  }).map((e) => ({ url: e.name, status: e.responseStatus || 0, type: e.initiatorType }))
  const nav = performance.getEntriesByType('navigation')[0]
  return { href: location.href, ready: document.readyState, text: (document.body?.innerText || '').length, failedImages, failedResources, loadMs: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : 0 }
})()`

const t = await launch()
// through the main frame: a webContents' own executeJavaScript waits for a load that never ends
const inPage = (url, js) =>
  t.app.evaluate(async ({ webContents }, [u, code]) => (await webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.mainFrame.executeJavaScript(code, true)) ?? null, [url, js])
const open = async (url, until, ms = 15000) => {
  await t.dispatch('tab.new', { url })
  let r = null
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    r = await inPage(url, PROBE).catch(() => null)
    if (r && until(r)) return r
    await sleep(250)
  }
  return r
}

const site = (url) => ({ key: 's0', url, host: '127.0.0.1', idx: 0 })
const swyrLoad = (url, { adblock = true, load = 'ok', textLength = 500, uncaught = '', failedImages = [], failedResources = [], loadMs = 300 } = {}) => ({
  s: { key: 's0', load, httpStatus: 200, textLength, elements: 20, media: 0, snippet: 'local test page', uncaught: uncaught ? 1 : 0, firstUncaught: uncaught, blockedHosts: [], finalUrl: url },
  sx: { href: url, visibility: 'visible', raf: true, loadMs, failedResources, failedImages },
  adblock
})
const stockLoad = (url, { load = 'ok', httpStatus = 200, text = 500, pageErrors = [], responses = {}, failedImages = [], failedResources = [], loadMs = 300 } = {}) => ({
  key: 's0', load, httpStatus, crashed: '', pageErrors, requestsFailed: [], responses,
  sample: { text, media: 0, elements: 20, url, snippet: 'local test page' }, extra: { loadMs, failedResources, failedImages }
})
const kindOf = (url, loads, kind) => stability(site(url), loads).find((k) => k.kind === kind)
const say = (k) => (k ? `${k.verdict}, swyr ${k.swyr.join('/')}, stock ${k.stock.join('/')}` : 'none')

try {
  await t.waitIdle()

  await part('L1', 'a page that never fires load in either browser is no swyr finding', async () => {
    const url = `${base}/never`
    const r = await open(url, (x) => x.text > 200, 15000)
    assert.ok(r && r.text > 200, `the page did not draw: ${JSON.stringify(r)}`)
    await sleep(2500)
    const again = await inPage(url, PROBE)
    assert.ok(again && again.ready !== 'complete' && again.loadMs === 0, `the page fired load: ${JSON.stringify(again)}`)
    const sw = (adblock = true) => swyrLoad(url, { adblock, load: 'still loading after 25 s', textLength: again.text, loadMs: 0 })
    const stuck = () => stockLoad(url, { load: 'still loading after 25 s', text: again.text, loadMs: 0 })
    const k = kindOf(url, { swyr: [sw(), sw(), sw(false)], stock: [stuck(), stuck(), stuck()] }, 'load-never-finished')
    assert.ok(!k, `the finder blamed swyr for a load event neither browser fired: ${say(k)}`)
    const one = kindOf(url, { swyr: [sw()], stock: [stuck()] }, 'load-never-finished')
    assert.ok(!one, `with one load of each too: ${say(one)}`)
    const fired = kindOf(url, { swyr: [sw(), sw(), sw(false)], stock: [stockLoad(url, { text: again.text }), stockLoad(url, { text: again.text }), stockLoad(url, { text: again.text })] }, 'load-never-finished')
    assert.ok(fired?.verdict === 'main', `a load event only the stock page fired must still stand: ${say(fired)}`)
  })

  await part('R1', 'a file that fails at random in both browsers is no stable swyr failure', async () => {
    const url = `${base}/flaky`
    const r = await open(url, (x) => x.failedImages.some((u) => u.includes('/logo.png')) && x.failedResources.some((e) => e.url.includes('/logo.png')))
    assert.ok(r, 'the page did not answer')
    const logo = `${base}/logo.png`
    assert.ok(r.failedImages.includes(logo), `the dropped file is no failed image in the page: ${JSON.stringify(r)}`)
    const entry = r.failedResources.find((e) => e.url === logo)
    assert.ok(entry && entry.status === 0, `the dropped file is no status 0 entry in the page's timing: ${JSON.stringify(r.failedResources)}`)
    const blocked = { url: `${base}/menu.png?v=1`, status: 0, type: 'img' }
    const other = (name) => ({ url: `${base}/${name}`, status: 0, type: 'img' })
    // the stock engine's network list has every file answered
    const responses = { [logo]: 200, [`${base}/menu.png`]: 200, [`${base}/a.css`]: 200, [`${base}/b.js`]: 200, [`${base}/c.svg`]: 200 }
    const st = (fails) => stockLoad(url, { responses, failedImages: fails ? [logo] : [], failedResources: fails ? [{ ...entry }] : [] })
    // swyr: the file fails in every load; the loads with the content blocker on also miss a file the blocker stops;
    // the stock page's own record shows the same file failing on 2 of its 3 loads
    const a = kindOf(url, { swyr: [swyrLoad(url, { failedImages: [logo], failedResources: [{ ...entry }, blocked] }), swyrLoad(url, { failedImages: [logo], failedResources: [{ ...entry }, blocked] }), swyrLoad(url, { adblock: false, failedImages: [logo], failedResources: [{ ...entry }] })], stock: [st(false), st(true), st(true)] }, 'first-party-requests')
    assert.ok(a?.verdict !== 'main', `a file the stock page failed too went in as swyr's: ${say(a)}`)
    // a different file on each swyr load, none on the stock loads
    const b = kindOf(url, { swyr: [swyrLoad(url, { failedResources: [other('a.css')] }), swyrLoad(url, { failedResources: [other('b.js')] }), swyrLoad(url, { adblock: false, failedResources: [other('c.svg')] })], stock: [st(false), st(false), st(false)] }, 'first-party-requests')
    assert.ok(b?.verdict !== 'main', `a different file on each load went in as one stable failure: ${say(b)}`)
    // the same file in every swyr load and in no stock load still stands
    const c = kindOf(url, { swyr: [swyrLoad(url, { failedImages: [logo], failedResources: [{ ...entry }] }), swyrLoad(url, { failedImages: [logo], failedResources: [{ ...entry }] }), swyrLoad(url, { adblock: false, failedImages: [logo], failedResources: [{ ...entry }] })], stock: [st(false), st(false), st(false)] }, 'first-party-requests')
    assert.ok(c?.verdict === 'main' && c.swyr[0] === 3, `a file only swyr failed must still stand: ${say(c)}`)
  })

  await part('E1', 'an error a refused stock load threw too is not swyr\'s own', async () => {
    const url = `${base}/refused`
    await t.dispatch('tab.new', { url })
    let msg = null
    const t0 = Date.now()
    while (!msg && Date.now() - t0 < 15000) {
      msg = await inPage(url, 'fetch("/gone").then(() => "answered", (e) => `${e.name}: ${e.message}`)').catch(() => null)
      if (!msg) await sleep(250)
    }
    assert.equal(msg, 'TypeError: Failed to fetch', 'the refused page\'s request did not fail as a fetch error')
    const uncaught = `Uncaught (in promise) ${msg} @ ${url}:1`
    const sw = (adblock = true) => {
      const l = swyrLoad(url, { adblock, uncaught, textLength: 0 })
      l.s.httpStatus = 403
      l.s.load = 'http 403'
      return l
    }
    // one stock load got the page; two were refused like swyr and threw the same error
    const refused = () => stockLoad(url, { load: 'http 403', httpStatus: 403, text: 0, pageErrors: ['Failed to fetch'] })
    const k = kindOf(url, { swyr: [sw(), sw(), sw(false)], stock: [stockLoad(url), refused(), refused()] }, 'page-error')
    assert.ok(k && k.verdict === 'unstable' && k.stock[0] === 2, `the refused page's own error went in as swyr's: ${say(k)}`)
    const plain = kindOf(url, { swyr: [sw(), sw(), sw(false)], stock: [stockLoad(url), stockLoad(url, { load: 'http 403', httpStatus: 403, text: 0 }), stockLoad(url)] }, 'page-error')
    assert.ok(plain?.verdict === 'main', `an error no stock load threw must still stand: ${say(plain)}`)
  })
} finally {
  for (const res of held) res.destroy()
  await t.close()
  server.close()
}

if (failed.length) {
  console.log(`site31: ${failed.length} part(s) failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('site31: all parts passed')
