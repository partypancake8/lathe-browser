// node qa/find/compare-selftest.mjs [--e2e] [--browsers <dir>]
//
// Checks the site comparison finder's rule for stable differences (compare.mjs) without loading any public site.
// Part 1 runs the rule over made-up loads: a difference the stock engine also shows on some loads, one the content
// blocker explains, one that only one swyr load shows, and a real one; a page neither browser finishes loading, files
// that fail at random in both browsers, and an error a refused stock load threw too. Part 2 (--e2e) runs the whole finder over three
// local pages on 127.0.0.1: one throws an uncaught error after it loads, only for a browser that sends the privacy signal header (swyr
// does, the stock engine does not, whatever identity it shows), one never throws, and one holds a frame whose address
// redirects to another local site (its response is hidden from the page in both browsers). The planted difference must
// land in compare.tsv with "swyr 3/3, stock 0/3", the plain and framed pages nowhere, and the stock engine must have shown the
// local server swyr's user agent and client hints. Part 2 needs a built app (npm run build) and takes several minutes.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stability } from './compare.mjs'
import { tmpDir } from '../tmp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failed++
}

// ---------- part 1: the rule over made-up loads

const site = { key: 's0', url: 'https://site.test/', host: 'site.test', idx: 0 }
const swyrLoad = (error, adblock = true) => ({
  s: { key: 's0', load: 'ok', httpStatus: 200, textLength: 800, elements: 300, media: 2, snippet: 'a page of text', uncaught: error ? 1 : 0, firstUncaught: error ? `Uncaught Error: ${error} @ https://site.test/app.js:1` : '', blockedHosts: adblock ? ['ads.test'] : [] },
  sx: { href: 'https://site.test/', visibility: 'visible', raf: true, loadMs: 900, failedResources: [], failedImages: [] },
  adblock
})
const stockLoad = (error) => ({
  key: 's0', load: 'ok', httpStatus: 200, crashed: '', pageErrors: error ? [error] : [], requestsFailed: [], responses: {},
  sample: { text: 800, media: 2, elements: 300, url: 'https://site.test/', snippet: 'a page of text' }, extra: { loadMs: 800 }
})
const verdict = (loads) => stability(site, loads).find((k) => k.kind === 'page-error')

{
  const k = verdict({ swyr: [swyrLoad('flaky thing'), swyrLoad('flaky thing'), swyrLoad('flaky thing', false)], stock: [stockLoad(''), stockLoad('flaky thing'), stockLoad('flaky thing')] })
  check('an error the stock engine shows on 2 of 3 loads is unstable', k?.verdict === 'unstable' && k.stock[0] === 2, k && `${k.verdict}, stock ${k.stock.join('/')}`)
}
{
  const k = verdict({ swyr: [swyrLoad('exporter rejected'), swyrLoad('exporter rejected'), swyrLoad('', false)], stock: [stockLoad(''), stockLoad(''), stockLoad('')] })
  check('an error gone with the content blocker off is the blocker\'s', k?.verdict === 'blocker' && k.blockerOff === 'gone' && k.blockedHosts.includes('ads.test'), k && `${k.verdict}, off ${k.blockerOff}`)
}
{
  const k = verdict({ swyr: [swyrLoad('once'), swyrLoad(''), swyrLoad('', false)], stock: [stockLoad(''), stockLoad(''), stockLoad('')] })
  check('an error in 1 of 3 swyr loads is unstable', k?.verdict === 'unstable' && k.swyr[0] === 1, k && `${k.verdict}, swyr ${k.swyr.join('/')}`)
}
{
  const k = verdict({ swyr: [swyrLoad('real fault'), swyrLoad('real fault'), swyrLoad('real fault', false)], stock: [stockLoad(''), stockLoad(''), stockLoad('')] })
  check('an error in every swyr load, blocker off too, and no stock load stands', k?.verdict === 'main' && k.swyr[0] === 3 && k.stock[0] === 0, k && `${k.verdict}, swyr ${k.swyr.join('/')}, stock ${k.stock.join('/')}`)
}
{
  // swyr's console line names the error's type, a plain Error included; the stock engine's page error does not
  const kinds = ['Error', 'TypeError'].map((n) => {
    const l = swyrLoad('x')
    Object.assign(l.s, { uncaught: 2, firstUncaught: `Uncaught ${n}: same fault @ https://site.test/app.js:1` })
    return verdict({ swyr: [l], stock: [stockLoad('same fault')] })
  })
  check('an error both browsers show is no difference, whatever type swyr names before it', kinds.every((k) => k === undefined), kinds.map((k) => k?.verdict ?? 'no difference').join(', '))
}
{
  const k = verdict({ swyr: [swyrLoad('real fault')], stock: [stockLoad('')] })
  check('with one load of each (--no-recheck) the first comparison stands', k?.verdict === 'main', k?.verdict)
}

{
  // a frame on the site's own address that a redirect sends to another site: the page's timing hides its response
  // (status 0, no sizes) in both browsers, while the stock engine's network list has the 302 (bug 1120)
  const hop = 'https://site.test/auth/frame?silent=1'
  const withFrame = (adblock = true) => {
    const l = swyrLoad('', adblock)
    l.sx.failedResources = [{ url: hop, status: 0, type: 'iframe' }]
    return l
  }
  const stockFrame = (hidden) => {
    const c = stockLoad('')
    c.responses = { 'https://site.test/auth/frame': 302 }
    c.extra.failedResources = hidden ? [{ url: hop, status: 0, type: 'iframe' }] : []
    return c
  }
  const req = (loads) => stability(site, loads).find((k) => k.kind === 'first-party-requests')
  const k = req({ swyr: [withFrame(), withFrame(), withFrame(false)], stock: [stockFrame(true), stockFrame(true), stockFrame(true)] })
  check('a redirected frame whose timing the stock page hides too is no finding', !k, k && `${k.verdict}, swyr ${k.swyr.join('/')}, stock ${k.stock.join('/')}`)
  const real = req({ swyr: [withFrame(), withFrame(), withFrame(false)], stock: [stockFrame(false), stockFrame(false), stockFrame(false)] })
  check('a frame only swyr\'s page saw fail still stands', real?.verdict === 'main' && real.swyr[0] === 3 && real.stock[0] === 0, real && `${real.verdict}, swyr ${real.swyr.join('/')}`)
}

{
  // a page that never fires load in either browser (a request that never ends holds both): no swyr finding (bug 1160)
  const stuck = (adblock = true) => {
    const l = swyrLoad('', adblock)
    l.s.load = 'still loading after 25 s'
    l.sx.loadMs = 0
    return l
  }
  const stockStuck = () => {
    const c = stockLoad('')
    c.load = 'still loading after 25 s'
    c.extra.loadMs = 0
    return c
  }
  const nf = (loads) => stability(site, loads).find((k) => k.kind === 'load-never-finished')
  const k = nf({ swyr: [stuck(), stuck(), stuck(false)], stock: [stockStuck(), stockStuck(), stockStuck()] })
  check('a load event neither browser fired is no finding', !k, k && `${k.verdict}, stock ${k.stock.join('/')}`)
  const real = nf({ swyr: [stuck(), stuck(), stuck(false)], stock: [stockLoad(''), stockLoad(''), stockLoad('')] })
  check('a load event only the stock page fired still stands', real?.verdict === 'main', real?.verdict)
}
{
  // a site's own file that fails on some loads in both browsers, or a different file on each load (bug 1161)
  const file = (name) => ({ url: `https://site.test/${name}`, status: 0, type: 'img' })
  const failing = (files, adblock = true) => {
    const l = swyrLoad('', adblock)
    l.sx.failedResources = files.map(file)
    return l
  }
  const stockFiles = (files = []) => {
    const c = stockLoad('')
    c.responses = { 'https://site.test/logo.svg': 200, 'https://site.test/a.css': 200, 'https://site.test/b.js': 200, 'https://site.test/menu.png': 200 }
    c.extra.failedResources = files.map(file)
    return c
  }
  const req = (loads) => stability(site, loads).find((k) => k.kind === 'first-party-requests')
  const a = req({ swyr: [failing(['logo.svg', 'menu.png']), failing(['logo.svg', 'menu.png']), failing(['logo.svg'], false)], stock: [stockFiles(), stockFiles(['logo.svg']), stockFiles(['logo.svg'])] })
  check('a file the stock page failed on other loads is not swyr\'s; one only the blocker\'s loads missed is the blocker\'s', a?.verdict === 'blocker', a && `${a.verdict}, swyr ${a.swyr.join('/')}`)
  const b = req({ swyr: [failing(['a.css']), failing(['b.js']), failing(['logo.svg'], false)], stock: [stockFiles(), stockFiles(), stockFiles()] })
  check('a different file on each swyr load is no stable failure', b?.verdict !== 'main', b && `${b.verdict}, swyr ${b.swyr.join('/')}`)
  const c = req({ swyr: [failing(['logo.svg']), failing(['logo.svg']), failing(['logo.svg'], false)], stock: [stockFiles(), stockFiles(), stockFiles()] })
  check('a file only swyr failed, every load, still stands', c?.verdict === 'main' && c.swyr[0] === 3, c && `${c.verdict}, swyr ${c.swyr.join('/')}`)
}
{
  // a page that refuses both browsers (HTTP 403) throws the same error in the stock loads it refused (bug 1162)
  const refusedSwyr = (adblock = true) => {
    const l = swyrLoad('Failed to fetch', adblock)
    l.s.firstUncaught = 'Uncaught (in promise) TypeError: Failed to fetch @ https://site.test/app.js:1'
    l.s.load = 'http 403'
    l.s.httpStatus = 403
    return l
  }
  const refusedStock = (error) => {
    const c = stockLoad(error)
    c.load = 'http 403'
    c.httpStatus = 403
    return c
  }
  const k = verdict({ swyr: [refusedSwyr(), refusedSwyr(), refusedSwyr(false)], stock: [stockLoad(''), refusedStock('Failed to fetch'), refusedStock('Failed to fetch')] })
  check('an error refused stock loads threw too is unstable', k?.verdict === 'unstable' && k.stock[0] === 2, k && `${k.verdict}, stock ${k.stock.join('/')}`)
  const real = verdict({ swyr: [refusedSwyr(), refusedSwyr(), refusedSwyr(false)], stock: [stockLoad(''), refusedStock(''), stockLoad('')] })
  check('an error no stock load threw still stands', real?.verdict === 'main', real && `${real.verdict}, stock ${real.stock.join('/')}`)
}

// ---------- part 2: the whole finder over two local pages

if (process.argv.includes('--e2e')) {
  const work = tmpDir('compare-selftest-')
  const seen = []
  const text = '<p>' + 'A plain local test page with enough words to count as a drawn page in both browsers. '.repeat(6) + '</p>'
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, ua: req.headers['user-agent'] ?? '', hints: req.headers['sec-ch-ua'] ?? '', gpc: req.headers['sec-gpc'] ?? '' })
    if (req.url?.startsWith('/framed')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`<!doctype html><title>local test page</title><h1>local test page</h1>${text}<iframe src="/hop?silent=1" width="300" height="80"></iframe>`)
    } else if (req.url?.startsWith('/hop')) {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/landed`, 'cache-control': 'no-store' })
      res.end()
    } else if (req.url?.startsWith('/landed')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end('<!doctype html><p>landed</p>')
    } else if (req.url?.startsWith('/planted') || req.url?.startsWith('/plain')) {
      const planted = req.url.startsWith('/planted') && req.headers['sec-gpc'] === '1'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`<!doctype html><title>local test page</title><h1>local test page</h1>${text}${planted ? '<script>setTimeout(() => { throw new Error("planted difference") }, 1500)</script>' : ''}`)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const sites = path.join(work, 'sites.txt')
  fs.writeFileSync(sites, `${base}/planted\n${base}/plain\n${base}/framed\n`)
  const out = path.join(work, 'out')
  const args = [path.join(here, 'compare.mjs'), '--sites', sites, '--out', out, '--work', path.join(work, 'work')]
  const bi = process.argv.indexOf('--browsers')
  if (bi > 0) args.push('--browsers', process.argv[bi + 1])
  const t0 = Date.now()
  const code = await new Promise((resolve) => {
    const child = execFile(process.execPath, args, { maxBuffer: 64 * 1024 * 1024 }, (err) => resolve(err ? (err.code ?? 1) : 0))
    child.stdout.on('data', (d) => process.stdout.write(d))
    child.stderr.on('data', (d) => process.stderr.write(d))
  })
  server.close()
  console.log(`finder exit ${code} after ${Math.round((Date.now() - t0) / 1000)} s; output in ${out}`)
  const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8') : '')
  const main = read('compare.tsv')
  const row = main.split('\n').find((l) => l.startsWith('cmp-127.0.0.1-page-error\t'))
  check('the planted difference is in compare.tsv with swyr 3/3, stock 0/3', Boolean(row && row.includes('swyr 3/3, stock 0/3')), row ?? 'no row')
  const all = main + read('compare-unstable.tsv') + read('compare-blocker.tsv')
  check('the plain page is in none of the files', !all.includes('cmp-127.0.0.1-2-'))
  check('the page with the redirected frame is in none of the files (bug 1120)', !all.includes('cmp-127.0.0.1-3-'), all.split('\n').find((l) => l.startsWith('cmp-127.0.0.1-3-')))
  const summary = JSON.parse(read('compare/summary.json') || '{}')
  const id = summary.identity
  check('the run recorded a matched identity', Boolean(id?.stock?.matched && id?.swyr?.userAgent === id.stock.userAgent), id?.stock?.userAgent)
  // the stock engine never sends the privacy signal header; swyr does. Its page loads must carry swyr's identity
  const pages = seen.filter((r) => /^\/(planted|plain|framed|landed)/.test(r.url))
  const swyrReq = pages.filter((r) => r.gpc === '1')
  const stockReq = pages.filter((r) => r.gpc !== '1')
  const n = (list, p) => list.filter((r) => r.url.startsWith(p)).length
  check(
    'the planted page loaded 3 times in each browser, the plain and framed ones once',
    n(swyrReq, '/planted') === 3 && n(stockReq, '/planted') === 3 && n(swyrReq, '/plain') === 1 && n(stockReq, '/plain') === 1 && n(swyrReq, '/framed') === 1 && n(stockReq, '/framed') === 1,
    `swyr ${n(swyrReq, '/planted')} + ${n(swyrReq, '/plain')} + ${n(swyrReq, '/framed')}, stock ${n(stockReq, '/planted')} + ${n(stockReq, '/plain')} + ${n(stockReq, '/framed')}`
  )
  check('the redirected frame reached the other site in both browsers', n(swyrReq, '/landed') >= 1 && n(stockReq, '/landed') >= 1, `swyr ${n(swyrReq, '/landed')}, stock ${n(stockReq, '/landed')}`)
  check(
    'the stock engine sent swyr\'s user agent and client hint brands',
    stockReq.length > 0 && swyrReq.length > 0 && stockReq.every((r) => r.ua === swyrReq[0].ua && r.hints === swyrReq[0].hints),
    stockReq[0] && `${stockReq[0].ua} | ${stockReq[0].hints}`
  )
  fs.writeFileSync(path.join(work, 'requests.json'), JSON.stringify(seen, null, 2))
  console.log(`requests seen: ${path.join(work, 'requests.json')}`)
}

console.log(failed ? `${failed} check(s) failed` : 'all checks passed')
process.exit(failed ? 1 : 0)
