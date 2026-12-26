// node qa/find/compare.mjs --sites <file> [--limit N] [--offset N] [--out <dir>] [--sites <file>] [--max-minutes M]
// node qa/find/compare.mjs --recompare [--recheck] [--out <dir>]: compare again from the evidence a run left, loading
// nothing; with --recheck the sites that differ and have only their first loads are loaded again first. A normal run
// does those loads itself (skip them with --no-recheck).
//
// A difference stands only when it is stable and swyr's own: every site that differs on the first comparison is loaded
// up to 2 more times in each browser (never more than 3 loads of a site per browser per run, one at a time, a pause
// before each round), and a difference goes in compare.tsv only if at least 2 of the swyr loads show it and none of
// the stock loads do, with the counts in its row ("swyr 3/3, stock 0/3"). The last swyr load runs with the content
// blocker off: an error or failed request that every load with the blocker shows and the load without it does not is
// the blocker's doing (any blocker with the same filter list does the same) and goes in compare-blocker.tsv at
// severity 4 with the hosts the blocker stopped. Everything else goes in compare-unstable.tsv. The stock engine shows
// sites the user agent and client hints swyr's probe page saw, so a site serves both browsers the same scripts.
//
// A bug finder: loads the same public sites in swyr and in a hidden stock Chromium and lists where swyr does worse.
// It changes nothing in swyr.
//
// swyr side: two copies of the built app start hidden (SWYR_TEST=1) on throwaway profiles, each running the in-process
// site sweep (src/main/test/SiteCheck.ts, SWYR_SITESWEEP) over half the sites, one tab at a time, ad blocker on as a
// person runs it. Nothing attaches to the app: no remote debugging, no automation switches. While a site settles the
// script reads a few more numbers from the page through the test hook on the app's own stdin (SWYR_TEST_STDIO=1,
// evalInActiveTab): visible elements, images that failed, failed requests seen by the page, load timing and any
// bot-wall or unsupported-browser text. Pages render off screen (SWYR_TEST_VISIBLE_PAGES=1), so sites see a visible
// page that gets animation frames, as in a shown window; no window is shown.
// Chromium side: Playwright's bundled Chromium, headless, a fresh context per site, two sites at a time, the same
// sample scripts after the same load wait and settle. Headless Chromium does not read the system's display settings,
// so its pages are told the ones swyr's pages see from the system (reduced motion, dark appearance, more contrast):
// a site that renders differently under them (a hydration mismatch with reduced motion on) does so in both.
// Both sides also load a local feature probe page (qa/find/compare-probe.html) and every value where swyr does
// worse is a finding.
//
// Output: <out>/compare.tsv (id, severity, surface, summary, evidence), <out>/compare-unstable.tsv and
// <out>/compare-blocker.tsv (the same columns and one more: why, or the blocked hosts), raw evidence per site in
// <out>/compare/, counts and the identity used in <out>/compare/summary.json. Severity: 1 crash or data loss, 2 broken site or feature, 3 degraded, 4 polish.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')


// ---------- options

function arg(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback
}
if (arg('--browsers', '')) process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(arg('--browsers', ''))
const OUT = path.resolve(arg('--out', path.join(repo, 'qa/out/find')))
const SITES_ARG = arg('--sites', '')
const SITES_FILE = SITES_ARG ? path.resolve(SITES_ARG) : ''
const OFFSET = Number(arg('--offset', '0')) || 0
const LIMIT = Number(arg('--limit', '0')) || Infinity
const MAX_MINUTES = Number(arg('--max-minutes', '0')) || 0
const WORK = path.resolve(arg('--work', path.join(repo, 'qa/out/find/compare-work')))
const EVIDENCE = path.join(OUT, 'compare')

// the same waits the in-app sweep uses (SiteCheck.ts): up to 25 s for the load event, then 7 s to settle
const LOAD_MS = 25_000
const SETTLE_MS = 7_000
const SITE_LIMIT_MS = 45_000
const SLOW_FACTOR = 3
const SLOW_MIN_MS = 5_000

// ---------- page scripts (run as plain expressions in both browsers)

/** the sweep's own sample, read from the source so both browsers run the exact same script */
function sweepSample() {
  const src = fs.readFileSync(path.join(repo, 'src/main/test/SiteCheck.ts'), 'utf8')
  const m = src.match(/export const SWEEP_SAMPLE = `([\s\S]*?)`\n/)
  if (!m) throw new Error('SWEEP_SAMPLE not found in src/main/test/SiteCheck.ts')
  return m[1].replace(/\\\\/g, '\\')
}

const BOT_RE = String.raw`unusual traffic|are you a robot|not a robot|verify (that )?you are (a )?human|verifying you are human|checking (if the site connection is secure|your browser)|just a moment\.\.\.|attention required|access denied|request blocked|pardon our interruption|press (&|and) hold|blocked by network security|bot detection|security check to access|enable javascript and cookies to continue|why have i been blocked`
const UNSUPPORTED_RE = String.raw`browser (is )?not supported|unsupported browser|browser (is )?(out of date|outdated)|update your browser|upgrade your browser|isn.t supported (on|by) (this|your) browser|switch to a supported browser|use a supported browser|browser you.re using (is not|isn.t) supported`

const ADWALL_RE = String.raw`adblockwall|adblock-wall|ad ?blocker (is )?(detected|enabled|active)|(turn off|disable|deactivate|pause) (your )?ad ?block|you.re using an ad ?block|werbeblocker|whitelist (us|this site)|allowlist (us|this site)`

/** what this finder reads from a page beyond the sweep sample; the same expression in both browsers */
const EXTRA = `(async () => {
  // whether the page gets animation frames: a hidden window's pages may not, and lazy content waits on them
  const raf = await new Promise((resolve) => {
    let done = false
    requestAnimationFrame(() => { done = true; resolve(true) })
    setTimeout(() => { if (!done) resolve(false) }, 400)
  })
  const body = document.body
  const text = body ? (body.innerText || '') : ''
  let visible = 0
  if (body) {
    const all = body.querySelectorAll('*')
    const n = Math.min(all.length, 30000)
    for (let i = 0; i < n; i++) {
      const el = all[i]
      if (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0) visible++
    }
  }
  const failedImages = []
  for (const img of document.images) {
    const src = img.currentSrc || img.src
    if (src && !src.startsWith('data:') && img.complete && img.naturalWidth === 0) failedImages.push(src.slice(0, 240))
    if (failedImages.length >= 60) break
  }
  const failedResources = []
  for (const e of performance.getEntriesByType('resource')) {
    let sameOrigin = false
    try { sameOrigin = new URL(e.name).origin === location.origin } catch (err) { /* not a URL */ }
    const status = e.responseStatus || 0
    const noBody = e.encodedBodySize === 0 && e.transferSize === 0 && e.decodedBodySize === 0
    if (status >= 400 || (sameOrigin && status === 0 && noBody && e.initiatorType !== 'beacon')) failedResources.push({ url: e.name.slice(0, 240), status, type: e.initiatorType })
    if (failedResources.length >= 80) break
  }
  const nav = performance.getEntriesByType('navigation')[0]
  // the display settings the page renders by; both sides should agree (see chromiumMedia)
  const media = {
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    dark: matchMedia('(prefers-color-scheme: dark)').matches,
    moreContrast: matchMedia('(prefers-contrast: more)').matches
  }
  const head = (document.title + '\\n' + text.slice(0, 3000))
  const bot = head.match(new RegExp(${JSON.stringify(BOT_RE)}, 'i'))
  const unsupported = head.match(new RegExp(${JSON.stringify(UNSUPPORTED_RE)}, 'i'))
  const adwall = (location.href + '\\n' + head).match(new RegExp(${JSON.stringify(ADWALL_RE)}, 'i'))
  return {
    href: location.href.slice(0, 300),
    origin: location.origin,
    ready: document.readyState,
    visibility: document.visibilityState,
    raf,
    visible,
    failedImages,
    failedResources,
    resources: performance.getEntriesByType('resource').length,
    navStatus: nav ? (nav.responseStatus || 0) : 0,
    loadMs: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : 0,
    dclMs: nav && nav.domContentLoadedEventEnd > 0 ? Math.round(nav.domContentLoadedEventEnd) : 0,
    bot: bot ? bot[0] : '',
    unsupported: unsupported ? unsupported[0] : '',
    adwall: adwall ? adwall[0] : '',
    media
  }
})()`

const PROBE_READ = `(() => window.__probeResult ? JSON.parse(JSON.stringify(window.__probeResult)) : null)()`
const IDENTITY_READ = `(() => window.__probeIdentity && typeof window.__probeIdentity === 'object' ? JSON.parse(JSON.stringify(window.__probeIdentity)) : null)()`

// ---------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// the apps this run started, stopped by their own PIDs if the script ends early
const started = new Set()
process.on('exit', () => {
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
})
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130))
// Playwright can throw from its own event handlers when a page is closed mid-navigation; one site's mess must not end the run
process.on('uncaughtException', (e) => logLine(`ignored error: ${clip(e?.stack ?? e, 300)}`))
process.on('unhandledRejection', (e) => logLine(`ignored rejection: ${clip(e?.stack ?? e, 300)}`))

function readSites(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim())
  // public sites over https; a local page on this machine (the self-test's planted difference) over plain http
  const urls = lines.filter((l) => l && !l.startsWith('#') && (/^https:\/\//.test(l) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(l)))
  return urls.slice(OFFSET, OFFSET + LIMIT)
}

/** a short host label for ids and file names: example.com from https://www.example.com/ */
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return 'invalid'
  }
}

const TWO_PART_TLDS = /\.(co|com|org|net|gov|edu|ac|ne|or|go)\.[a-z]{2}$/
/** the registrable domain, close enough for first party versus third party */
function siteOf(hostname) {
  const h = String(hostname).toLowerCase().replace(/^www\./, '')
  const parts = h.split('.')
  if (parts.length <= 2) return h
  return TWO_PART_TLDS.test(h) ? parts.slice(-3).join('.') : parts.slice(-2).join('.')
}

/** requests a content blocker is meant to stop or that only feed ads and analytics; failures here are never findings */
const AD_RE =
  /doubleclick|googlesyndication|googletagmanager|googletagservices|google-analytics|googleadservices|adservice|adsystem|adnxs|adsrvr|criteo|taboola|outbrain|scorecardresearch|quantserve|quantcount|facebook\.net|connect\.facebook|hotjar|segment\.(io|com)|optimizely|newrelic|nr-data|bat\.bing|clarity\.ms|chartbeat|tiqcdn|tealium|demdex|omtrdc|2o7\.net|branch\.io|sentry|datadoghq|browser-intake|cookielaw|onetrust|cookiebot|trustarc|consent|prebid|pubmatic|rubiconproject|openx|moatads|doubleverify|adsafeprotected|amazon-adsystem|yieldmo|sharethrough|teads|smartadserver|casalemedia|bidswitch|everesttech|rlcdn|krxd|bluekai|mathtag|yandex\.ru\/(metrika|clck|ads)|mc\.yandex|top-fwz1\.mail\.ru|tns-counter|gemius|cxense|piano\.io|tinypass|permutive|liadm|id5-sync|crwdcntrl|zemanta|mgid|adform|appnexus|\/ads?[/?_.-]|[/_.-]ads?[/_.-]|\/ad[sx]\b|advert|banner|pixel|beacon|analytics|tracking|tracker|telemetry|metrics|\/collect\b|\/log(ging)?\b|\/event(s)?\b|\/stats?\b|\/ping\b|\/rum\b|\/impression|gtag|\/tag\.js|\/tags?\/|\/ajax\/bz\b|\/ajax\/webstorage|logging|\/tr\/?$|\/generate_204/i

const isAd = (url) => AD_RE.test(String(url))

/** origin plus path, without query or hash, so two loads of the same file compare equal */
function urlKey(u) {
  try {
    const x = new URL(u)
    return x.origin + x.pathname
  } catch {
    return String(u)
  }
}

function clip(v, n) {
  const s = String(v ?? '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > n ? s.slice(0, n - 3) + '...' : s
}

/** the kind of an error message: its first words with numbers, quoted names and addresses taken out */
function messageKind(msg) {
  return clip(
    String(msg)
      .replace(/^Uncaught (\(in promise\) )?/, '')
      // swyr's console line names the error type ("TypeError: ..."); Chromium's page error message does not
      .replace(/^(?:[A-Z][A-Za-z]*)?Error: /, '')
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/(["'`]).*?\1/g, '<str>')
      .replace(/\d+/g, 'N'),
    90
  )
}

function logLine(s) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`
  console.log(line)
  try {
    fs.appendFileSync(path.join(WORK, 'compare-run.log'), line + '\n')
  } catch {
    /* no log file */
  }
}

// ---------- the local probe page

function serveProbe() {
  const html = fs.readFileSync(path.join(here, 'compare-probe.html'))
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url?.startsWith('/probe')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/probe` })))
}

// ---------- swyr side

function testApp() {
  // the same Dock-less copy of Electron the test suite makes, and its downloads guard (tests/harness.mjs), on first use
  return import(path.join(repo, 'tests/harness.mjs')).then((m) => ({ electron: m.testElectron(), guardArgs: m.guardArgs }))
}

/**
 * one hidden swyr running the in-process sweep over its share of the sites. Resolves with the sweep rows plus what
 * the test hook read from each page while it settled.
 */
async function runSwyr(tag, sites, probeUrl, deadline, { adblock = true, onIdentity } = {}) {
  const { electron, guardArgs } = await testApp()
  const profile = path.join(WORK, `profile-${tag}-${Date.now()}`)
  fs.mkdirSync(profile, { recursive: true })
  const cfg = path.join(WORK, `sweep-${tag}-sites.json`)
  const file = path.join(WORK, `sweep-${tag}-rows.json`)
  const list = sites.map((s) => ({ key: s.key, kind: 'compare', url: s.url }))
  if (probeUrl) list.unshift({ key: '__probe', kind: 'probe', url: probeUrl })
  fs.writeFileSync(cfg, JSON.stringify({ sites: list, adblock, slots: 1 }))
  fs.writeFileSync(file, '')
  const env = {
    ...process.env,
    SWYR_TEST: '1',
    SWYR_TEST_STDIO: '1',
    // pages render off screen and count as visible (animation frames run), as in a shown window; nothing is shown
    SWYR_TEST_VISIBLE_PAGES: '1',
    SWYR_SKIP_ONBOARDING: '1',
    SWYR_USER_DATA: profile,
    SWYR_SITECHECK: file,
    SWYR_SITESWEEP: cfg,
    SWYR_EVAL_WAIT_MS: '4000',
    SWYR_WARM_TABS: '2',
    SWYR_RENDERER_LIMIT: '4',
    // logs each request the content blocker stops, so a difference it explains can name the hosts it blocked
    SWYR_DEBUG: '1'
  }
  delete env.SWYR_AUDIO // pages stay muted
  const child = spawn(electron, [...guardArgs, path.join(repo, 'out/main/index.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  started.add(child.pid)
  logLine(`swyr ${tag}: pid ${child.pid}, ${list.length} pages, profile ${profile}`)
  const logFile = fs.createWriteStream(path.join(WORK, `swyr-${tag}.log`))
  const extra = new Map() // key -> last page sample from the hook
  const blockedHosts = new Map() // key -> hosts of requests the content blocker stopped on that site
  const replies = new Map()
  let nextId = 1
  let current = ''
  let exited = false
  let buf = ''
  const onLine = (line) => {
    if (line.startsWith('SWYR-TEST-REPLY ')) {
      try {
        const msg = JSON.parse(line.slice(16))
        replies.get(msg.id)?.(msg)
        replies.delete(msg.id)
      } catch {
        /* a broken reply line */
      }
      return
    }
    logFile.write(line + '\n')
    const b = /^\[swyr:adblock\] blocked \S+ (\S+)/.exec(line)
    if (b && current && current !== '__probe') {
      const set = blockedHosts.get(current) ?? new Set()
      if (set.size < 40) set.add(hostOf(b[1]))
      blockedHosts.set(current, set)
    }
    const m = line.match(/^\[sitecheck\] (\S+): slot \d+ adblock/)
    if (m) {
      current = m[1]
      logLine(`swyr ${tag}: ${current}`)
    }
  }
  child.stdout.on('data', (d) => {
    buf += String(d)
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      onLine(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
    }
  })
  child.stderr.on('data', (d) => logFile.write(String(d)))
  child.stdin.on('error', () => undefined)
  const call = (method, args) =>
    new Promise((resolve) => {
      if (exited) return resolve(null)
      const id = nextId++
      const timer = setTimeout(() => {
        replies.delete(id)
        resolve(null)
      }, 8000)
      replies.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg.error ? null : msg.value)
      })
      try {
        child.stdin.write(JSON.stringify({ id, method, args }) + '\n')
      } catch {
        clearTimeout(timer)
        resolve(null)
      }
    })
  const done = new Promise((resolve) =>
    child.once('exit', (code, sig) => {
      started.delete(child.pid)
      resolve(code ?? sig)
    })
  )
  void done.then(() => (exited = true))

  // poll the active page while the sweep works; the last sample for a key is the one taken just before its tab closed
  const poll = (async () => {
    while (!exited) {
      const key = current
      if (key) {
        const site = key === '__probe' ? { url: probeUrl } : sites.find((s) => s.key === key)
        const r = await call('evalInActiveTab', [key === '__probe' ? PROBE_READ : EXTRA])
        // only samples from the site's own page count (not the start page or a tab still on about:blank)
        if (r && key === current && site) {
          if (key === '__probe') {
            extra.set(key, r)
            if (!extra.has('__identity')) {
              const id = await call('evalInActiveTab', [IDENTITY_READ])
              if (id?.userAgent) {
                extra.set('__identity', id)
                onIdentity?.(id)
              }
            }
          }
          else if (/^https?:/.test(r.href ?? '')) extra.set(key, { ...r, at: Date.now() })
        }
      }
      await sleep(1500)
    }
  })()

  const stop = () => {
    if (exited) return
    logLine(`swyr ${tag}: stopping pid ${child.pid}`)
    try {
      process.kill(child.pid, 'SIGTERM')
    } catch {
      /* gone */
    }
    setTimeout(() => {
      if (!exited) {
        try {
          process.kill(child.pid, 'SIGKILL')
        } catch {
          /* gone */
        }
      }
    }, 5000).unref()
  }
  // the app ends its own run; this stops it by PID if that fails or the time budget runs out
  const limitMs = 150_000 + list.length * 60_000
  const hard = setTimeout(stop, Math.min(limitMs, Math.max(10_000, deadline - Date.now() + 20_000)))
  const budget = setInterval(() => {
    if (Date.now() > deadline) stop()
  }, 5000)
  const code = await done
  clearTimeout(hard)
  clearInterval(budget)
  await poll
  logFile.end()
  let data = { meta: {}, rows: [] }
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    /* no rows written */
  }
  logLine(`swyr ${tag}: exit ${code}, ${data.rows?.length ?? 0} rows`)
  const rows = (data.rows ?? []).map((r) => ({ ...r, blockedHosts: [...(blockedHosts.get(r.key) ?? [])].sort() }))
  onIdentity?.(null) // no probe answer: whoever waits stops waiting
  return { meta: data.meta ?? {}, rows, extra, code }
}

// ---------- Chromium side

/**
 * the display settings swyr's pages see, as Playwright context options. swyr (like Chrome) takes reduced motion,
 * dark appearance and more contrast from the system; headless Chromium does not, and pages there always saw full
 * motion and a light theme. A site whose server markup assumes full motion and whose scripts read the setting then
 * failed to hydrate in swyr alone (bug 761). macOS keeps them in its defaults; elsewhere Chromium's defaults stay.
 */
export function chromiumMedia(read = readDefault) {
  if (process.platform !== 'darwin' && read === readDefault) return {}
  return {
    reducedMotion: read('com.apple.universalaccess', 'reduceMotion') === '1' ? 'reduce' : 'no-preference',
    colorScheme: /dark/i.test(read('-g', 'AppleInterfaceStyle')) ? 'dark' : 'light',
    contrast: read('com.apple.universalaccess', 'increaseContrast') === '1' ? 'more' : 'no-preference'
  }
}

function readDefault(domain, key) {
  try {
    return execFileSync('defaults', ['read', domain, key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
  } catch {
    return '' // not set: the system's default
  }
}

/**
 * the identity swyr showed its probe page, as the stock engine's user agent override: the user agent string and the
 * client hints (brands, full version list, platform, platform version, architecture, model, mobile). The stock build
 * is often a newer engine than swyr's, and a site that serves each engine version its own scripts then showed errors
 * in one browser alone (bug 1100). null when swyr's probe gave nothing usable.
 */
export function identityOverride(id) {
  const h = id?.hints
  if (!id?.userAgent || !h || !Array.isArray(h.brands)) return null
  const list = (v) => (Array.isArray(v) ? v.map((b) => ({ brand: String(b.brand), version: String(b.version) })) : [])
  return {
    userAgent: String(id.userAgent),
    acceptLanguage: 'en-US',
    platform: String(id.platform ?? ''),
    userAgentMetadata: {
      brands: list(h.brands),
      fullVersionList: list(h.fullVersionList),
      platform: String(h.platform ?? ''),
      platformVersion: String(h.platformVersion ?? ''),
      architecture: String(h.architecture ?? ''),
      model: String(h.model ?? ''),
      mobile: Boolean(h.mobile),
      bitness: String(h.bitness ?? ''),
      wow64: Boolean(h.wow64),
      ...(Array.isArray(h.formFactors) ? { formFactors: h.formFactors.map(String) } : {})
    }
  }
}

/** how long the stock side waits for swyr's probe to report its identity before it loads sites without it */
const IDENTITY_WAIT_MS = 180_000

async function runChromium(sites, probeUrl, deadline, sample, identity = null) {
  const { chromium } = await import('playwright')
  // the feature probe runs in full Chromium (what a person installs); the site loads run in Chromium's headless shell,
  // because full Chromium in headless mode crashes its renderer on heavy news sites on the development machine
  let probe = null
  const media = chromiumMedia()
  if (probeUrl) {
    const full = await chromium.launch({ headless: true, channel: 'chromium', args: ['--mute-audio'] })
    try {
      const ctx = await full.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', ...media })
      const page = await ctx.newPage()
      await page.goto(probeUrl, { waitUntil: 'load', timeout: 20_000 })
      await page.waitForFunction('Boolean(window.__probeResult)', null, { timeout: 15_000 })
      probe = { ...(await page.evaluate(PROBE_READ)), browserVersion: full.version() }
    } catch (e) {
      probe = { error: String(e).slice(0, 200) }
    }
    await full.close()
  }
  const browser = await chromium.launch({ headless: true, args: ['--mute-audio'] })
  const version = browser.version()
  const base = await browser.newContext()
  const p0 = await base.newPage()
  // a plain Chrome user agent: the headless one names itself HeadlessChrome and gets bot walls a person never sees
  const plainUa = (await p0.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome')
  await base.close()
  // swyr's own identity when its probe reported one (it may still be on its way: swyr reads its probe page first)
  let shown = identity
  if (shown && typeof shown.then === 'function') {
    logLine('stock: waiting for the identity swyr shows sites')
    shown = await Promise.race([shown, sleep(IDENTITY_WAIT_MS).then(() => null)])
  }
  const override = identityOverride(shown)
  logLine(override ? `stock: identity of swyr: ${override.userAgent}` : 'stock: no identity from swyr, plain user agent')
  const ua = override?.userAgent ?? plainUa
  const newContext = () => browser.newContext({ userAgent: ua, viewport: { width: 1280, height: 800 }, locale: 'en-US', ...media })

  const rows = new Map()
  let next = 0
  const one = async (site) => {
    const t0 = Date.now()
    const row = { key: site.key, url: site.url, load: 'pending', httpStatus: 0, crashed: '', pageErrors: [], consoleErrors: 0, requestsFailed: [], responses: {}, sample: null, extra: null, ms: 0 }
    const ctx = await newContext()
    const page = await ctx.newPage()
    if (override) {
      // the client hints too, in headers and in the page's own view of them, before the first request
      const cdp = await ctx.newCDPSession(page)
      await cdp.send('Network.setUserAgentOverride', override)
    }
    page.on('pageerror', (e) => row.pageErrors.length < 30 && row.pageErrors.push(clip(e.message, 220)))
    page.on('console', (m) => m.type() === 'error' && row.consoleErrors++)
    page.on('crash', () => (row.crashed = 'crashed'))
    page.on('requestfailed', (r) => row.requestsFailed.length < 200 && row.requestsFailed.push({ url: r.url().slice(0, 240), error: r.failure()?.errorText ?? '', type: r.resourceType() }))
    page.on('response', (r) => {
      const k = urlKey(r.url())
      const prev = row.responses[k]
      // an error answer stays, even when a later answer for the same file succeeds: a page that is refused first and
      // then retries (an anti-forgery token handshake answers 403 before the real reply) shows that refusal in swyr too
      if (prev === undefined ? Object.keys(row.responses).length < 3000 : prev < 400) row.responses[k] = r.status()
    })
    const work = (async () => {
      try {
        const resp = await page.goto(site.url, { waitUntil: 'load', timeout: LOAD_MS })
        row.httpStatus = resp ? resp.status() : 0
        row.load = row.httpStatus >= 400 ? `http ${row.httpStatus}` : 'ok'
      } catch (e) {
        const msg = String(e.message ?? e)
        if (/Timeout/i.test(msg)) row.load = 'still loading after 25 s'
        else row.load = 'fail ' + clip(msg.split('\n')[0].replace(/^page\.goto: /, ''), 120)
        // the main document may still have answered
        const navResp = await page
          .evaluate(() => performance.getEntriesByType('navigation')[0]?.responseStatus ?? 0)
          .catch(() => 0)
        if (navResp) row.httpStatus = navResp
      }
      await sleep(SETTLE_MS)
      row.sample = await page.evaluate(sample).catch(() => null)
      if (row.sample && row.sample.text < 30 && row.sample.media === 0) {
        await sleep(5000)
        row.sample = (await page.evaluate(sample).catch(() => null)) ?? row.sample
      }
      row.extra = await page.evaluate(EXTRA).catch(() => null)
    })()
    let timer
    await Promise.race([work, new Promise((r) => (timer = setTimeout(() => r((row.load = row.load === 'pending' || row.load === 'ok' ? 'site limit 45 s' : row.load)), SITE_LIMIT_MS)))])
    clearTimeout(timer)
    row.ms = Date.now() - t0
    await ctx.close().catch(() => undefined)
    return row
  }
  await Promise.all(
    [0, 1].map(async (slot) => {
      while (next < sites.length && Date.now() < deadline) {
        const site = sites[next++]
        logLine(`chromium ${slot}: ${site.key} ${site.url}`)
        try {
          let row = await one(site)
          // a headless renderer that crashed or never answered gets one more try, so its failure does not hide swyr's
          if ((row.crashed || !row.sample) && Date.now() < deadline) {
            logLine(`chromium ${slot}: ${site.key} again (${row.crashed || row.load})`)
            const again = await one(site)
            if (again.sample && !again.crashed) row = { ...again, firstTry: row.crashed || row.load }
          }
          rows.set(site.key, row)
        } catch (e) {
          rows.set(site.key, { key: site.key, url: site.url, load: 'threw ' + clip(String(e), 120), error: true })
        }
      }
    })
  )
  await browser.close()
  return { version, probe, rows, identity: override ? { matched: true, ...override } : { matched: false, userAgent: ua } }
}

// ---------- comparison

const statusClass = (s) => (s ? Math.floor(s / 100) : 0)
/** the network error a load or request failed with: "fail -101 ERR_CONNECTION_RESET" gives ERR_CONNECTION_RESET */
const netError = (text) => (/\bERR_[A-Z0-9_]+/.exec(String(text ?? '')) ?? [''])[0]
const loadOk = (load) => load === 'ok' || /^http [23]/.test(load ?? '')

/** how well a probe value serves a page: 0 missing or refused, 1 partly, 2 there */
function featureScore(v) {
  if (v === false || v === null || v === undefined || v === '' || v === 0) return 0
  if (typeof v === 'string') {
    if (/^(missing|no|denied|error|no adapter)\b/i.test(v)) return 0
    if (v === 'maybe') return 1
  }
  return 2
}
// features whose absence breaks whole kinds of sites (video, sign-in, sharing, payments, file pickers)
const KEY_FEATURES = new Set([
  'emeWidevine', 'mseH264', 'mseAac', 'videoMp4H264', 'audioAac', 'audioMp3', 'publicKeyCredential', 'platformAuthenticator', 'conditionalMediation',
  'credentials', 'share', 'clipboardApi', 'clipboardWrite', 'paymentRequest', 'serviceWorker', 'indexedDB', 'getUserMedia', 'getDisplayMedia',
  'webgl', 'notificationPermission', 'permNotifications', 'uaBrands', 'windowChrome', 'pdfViewerEnabled', 'showOpenFilePicker', 'cookieEnabled'
])

function compareProbe(swyr, chrome, chromiumVersion, electronChrome) {
  const out = []
  const diffs = []
  if (!swyr || !chrome || chrome.error) return { findings: out, diffs, note: !swyr ? 'swyr probe did not answer' : 'chromium probe failed' }
  for (const k of Object.keys(chrome)) {
    if (k === 'browserVersion') continue
    const a = swyr[k]
    const b = chrome[k]
    if (JSON.stringify(a) === JSON.stringify(b)) continue
    diffs.push({ feature: k, swyr: a, chromium: b })
    const sa = featureScore(a)
    const sb = featureScore(b)
    // the window.chrome shape: report keys Chromium has that swyr lacks
    if (k === 'windowChrome' && typeof a === 'string' && typeof b === 'string') {
      const missing = b.split(',').filter((x) => x && !a.split(',').includes(x))
      if (missing.length) out.push({ kind: `feature-${k}`, severity: 3, surface: 'web platform', summary: `window.chrome lacks ${missing.join(', ')} that stock Chromium has (swyr: ${a || 'empty'})`, detail: { swyr: a, chromium: b } })
      continue
    }
    if (k === 'uaBrands' && typeof a === 'string' && typeof b === 'string') {
      if (a === 'missing' || !/Chromium|Chrome/.test(a)) out.push({ kind: `feature-${k}`, severity: 2, surface: 'web platform', summary: `client hint brands are "${a}" where stock Chromium says "${b}"`, detail: { swyr: a, chromium: b } })
      continue
    }
    if (sa >= sb) continue
    out.push({
      kind: `feature-${k}`,
      severity: KEY_FEATURES.has(k) ? 2 : 3,
      surface: 'web platform',
      summary: `${k} is ${JSON.stringify(a)} in swyr but ${JSON.stringify(b)} in stock Chromium ${chromiumVersion}${electronChrome ? ` (swyr runs Chromium ${electronChrome})` : ''}`,
      detail: { swyr: a, chromium: b }
    })
  }
  return { findings: out, diffs }
}

/**
 * what makes one site worse in swyr; empty when the two loads agree or Chromium failed too. others: the site's other
 * stock loads, whose pages' own records also count against a failed request (bug 1161)
 */
function compareSite(site, s, sx, c, others = []) {
  const out = []
  const add = (kind, severity, surface, summary) => out.push({ kind, severity, surface, summary })
  // a failed-request finding names its files, so loads that each failed some other file are not one difference
  const tag = (_, list) => (out[out.length - 1].files = [...new Set(list.map((f) => urlKey(f.url)))])
  const host = site.host
  if (!c || c.error) return { findings: out, skipped: 'chromium did not run this site' }
  if (!s) return { findings: out, skipped: 'swyr did not reach this site' }

  // a crash is swyr's own whatever Chromium did
  if (s.crashed) add('crash', 1, 'page', `${host}: the page's renderer crashed in swyr (${s.crashed}); stock Chromium loaded it`)

  const cText = c.sample?.text ?? 0
  // Chromium counts as good when it loaded, or kept loading but drew a full page by the time it was sampled
  const cOk = (loadOk(c.load) || (/still loading/.test(c.load ?? '') && cText >= 200)) && !c.crashed && c.sample && cText >= 30 && !c.extra?.bot && statusClass(c.httpStatus) <= 3
  if (!cOk) return { findings: out, skipped: `chromium itself failed: ${c.load}, status ${c.httpStatus}, text ${cText}${c.extra?.bot ? `, bot wall "${c.extra.bot}"` : ''}` }

  const sText = s.textLength ?? 0
  const sLoad = s.load ?? ''
  // swyr's test windows are hidden, and their pages report visibilityState hidden and get no animation frames, so lazy
  // content and the load event can wait in swyr where an on-screen tab would not. Findings that this alone could cause
  // say so and rank lower; the same blank page with an error of its own stands at full weight.
  const hidden = sx ? sx.visibility !== 'visible' || sx.raf === false : true
  const HIDDEN_NOTE = ' [swyr page was in a hidden test window with no animation frames; confirm on screen]'
  const ownError = /application error|client-side exception|something went wrong|an error occurred|failed to load/i.test(s.snippet ?? '') || ((s.uncaught ?? 0) > 0 && !(c.pageErrors ?? []).length)
  const hung = /still loading|timed out/.test(sLoad) || s.note === 'page did not answer the sample script'
  let siteRefused = ''
  // the stock page's own load event came (in the 25 s, or later while it settled)
  const cFired = loadOk(c.load) || (c.extra?.loadMs ?? 0) > 0
  if (!s.crashed && hung && !sx?.loadMs) {
    // the page drawn but its load event never came is a lesser fault than a tab that shows nothing; when the stock
    // page drew it and never fired load either (a request that never ends holds both), the two loads agree (bug 1160)
    if (sText >= Math.min(200, cText * 0.7)) {
      if (cFired) add('load-never-finished', hidden ? 4 : 3, 'page', `${host}: the page shows (${sText} characters) but swyr never reports it loaded (${sLoad || s.note}); stock Chromium fired load at ${(c.extra?.loadMs ?? c.ms) / 1000} s${hidden ? HIDDEN_NOTE : ''}`)
    } else add('hang', 2, 'page', `${host}: swyr never finished loading the page (${sLoad || s.note}) and shows ${sText} characters; stock Chromium loaded it in ${(c.extra?.loadMs ?? c.ms) / 1000} s${hidden ? HIDDEN_NOTE : ''}`)
  }
  else if (/^fail /.test(sLoad)) {
    // a site that cut Chromium's own requests to it with the same error in that load (a server resetting or refusing
    // connections under load) failed swyr for the same reason, not for anything swyr sent (bug 760)
    const err = netError(sLoad)
    const siteHost = siteOf(hostOf(site.url))
    const sameInChromium =
      err && !/^ERR_(ABORTED|BLOCKED_BY_CLIENT)$/.test(err) && (c.requestsFailed ?? []).some((r) => netError(r.error) === err && siteOf(hostOf(r.url)) === siteHost)
    if (sameInChromium) siteRefused = err
    else add('load-failed', 2, 'page', `${host}: swyr's main document failed (${sLoad}) where stock Chromium got HTTP ${c.httpStatus}`)
  }

  const sStatus = s.httpStatus || sx?.navStatus || 0
  if (!/^fail /.test(sLoad) && sStatus && statusClass(sStatus) !== statusClass(c.httpStatus) && statusClass(sStatus) >= 4)
    add('status', 2, 'page', `${host}: main document answered HTTP ${sStatus} in swyr but ${c.httpStatus} in stock Chromium`)

  // a block page or unsupported-browser page shown only to swyr
  if (sx?.bot && !c.extra?.bot) add('botwall', 2, 'page', `${host}: swyr gets a bot check ("${sx.bot}") that stock Chromium does not`)
  if (sx?.unsupported && !c.extra?.unsupported) add('unsupported', 2, 'page', `${host}: the page tells swyr "${sx.unsupported}"; stock Chromium gets the normal page`)

  // blank or nearly empty where Chromium has content (not counted again when a status, bot or failure finding explains it)
  // a page that turns swyr away for its ad blocker: the blocker working as built, but the person still gets no page
  const wallText = new RegExp(ADWALL_RE, 'i')
  const swyrWall = sx?.adwall || (wallText.exec(`${s.finalUrl ?? ''}\n${s.snippet ?? ''}`) ?? [''])[0]
  const chromeWall = c.extra?.adwall || (wallText.exec(`${c.sample?.url ?? ''}\n${c.sample?.snippet ?? ''}`) ?? [''])[0]
  if (swyrWall && !chromeWall) add('adblock-wall', 3, 'page', `${host}: the site shows swyr an ad blocker wall ("${swyrWall}", ${clip(s.finalUrl, 60)}) instead of the page`)
  // (a load the site refused both browsers is explained too: its error page is not a blank page)
  const explained = Boolean(siteRefused) || out.some((f) => ['crash', 'hang', 'load-never-finished', 'load-failed', 'status', 'botwall', 'unsupported', 'adblock-wall'].includes(f.kind))
  const cMedia = c.sample?.media ?? 0
  // the same page with a notice the ad blocker hid (a cookie banner): swyr's text is the start of Chromium's, nearly as
  // many elements drew, and the blocker acted on the page; less text, but not a blank page (bug 762)
  const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim()
  const sSnip = flat(s.snippet)
  const cSnip = flat(c.sample?.snippet)
  const noticeHidden = (s.blocked ?? 0) > 0 && (s.elements ?? 0) >= (c.sample?.elements ?? 0) * 0.8 && sSnip.length >= 20 && cSnip.startsWith(sSnip.slice(0, cSnip.length))
  if (!explained && !noticeHidden && cText >= 200 && sText < cText * 0.3 && (s.media ?? 0) <= cMedia)
    add('blank', hidden && !ownError ? 3 : 2, 'page', `${host}: swyr shows ${sText} characters of text where stock Chromium shows ${cText} (${s.blank ? 'blank' : s.spinner ? 'stuck on a spinner' : 'mostly empty'}; "${clip(s.snippet, 70)}")${hidden && !ownError ? HIDDEN_NOTE : ''}`)

  // uncaught errors only swyr hit, by message kind; error kinds Chromium also hit are dropped
  const cKinds = new Set((c.pageErrors ?? []).map(messageKind))
  if ((s.uncaught ?? 0) > 0 && s.firstUncaught) {
    const [msg, where = ''] = s.firstUncaught.split(' @ ')
    const kind = messageKind(msg)
    // noise: errors browsers print for themselves, and media a hidden test window pauses (a person's tab is on screen)
    const benign = /ResizeObserver loop|Script error\.?$|^null$|Extension context|background media was paused|play\(\) request was interrupted/.test(kind)
    // the fallout of a script or call the ad blocker stopped: a tracker's own error, or a failed fetch or script load
    const trackerFallout = isAd(msg) || isAd(where) || /adobedtm|_satellite|marketo|munchkin|dmat|could not track/i.test(msg + ' ' + where)
    const blockedLoad = /Failed to fetch|Failed to load script|NetworkError|Network Error|Load failed|error on loading|ERR_BLOCKED_BY_CLIENT/i.test(msg)
    if (!benign && !trackerFallout && !cKinds.has(kind) && (c.pageErrors?.length ?? 0) < s.uncaught)
      add(
        'page-error',
        blockedLoad ? 4 : 3,
        'page',
        `${host}: ${s.uncaught} uncaught error${s.uncaught > 1 ? 's' : ''} only in swyr, first "${clip(kind, 100)}" at ${clip(where, 90)}${blockedLoad ? ' (a load that failed, likely one the ad blocker stopped)' : ''}`
      )
  }

  // first-party requests that failed in swyr but loaded in Chromium (ads and trackers never count)
  if (sx) {
    const siteHost = siteOf(new URL(sx.href || site.url).hostname)
    const failed = [
      ...(sx.failedResources ?? []).map((r) => ({ url: r.url, why: r.status ? `HTTP ${r.status}` : 'no response', type: r.type, status: r.status || 0 })),
      ...(sx.failedImages ?? []).map((u) => ({ url: u, why: 'image did not decode', type: 'img', status: -1 }))
    ]
    const seen = new Set()
    // evidence written without Chromium's response list: the failures found when it was written stand
    const swyrOnly = !c.responses && Array.isArray(s.swyrOnlyFailures) ? s.swyrOnlyFailures.filter((f) => !isAd(f.url)) : []
    for (const f of c.responses ? failed : []) {
      let h
      try {
        h = new URL(f.url).hostname
      } catch {
        continue
      }
      const k = urlKey(f.url)
      if (seen.has(k) || isAd(f.url) || siteOf(h) !== siteHost) continue
      seen.add(k)
      const cs = c.responses?.[k]
      // it must have loaded fine in Chromium: a real response under 400, and not in Chromium's own failures
      if (cs === undefined || cs >= 400) continue
      // in no stock load (this one or the site's others) did the same file fail: a site whose own file fails on some
      // loads in both browsers is no swyr failure because the stock load paired with this one happened to get it (bug 1161)
      const stockFailed = (x) =>
        (x.requestsFailed ?? []).some((r) => urlKey(r.url) === k) ||
        (x.extra?.failedImages ?? []).some((u) => urlKey(u) === k) ||
        // the stock page's own timing shows it failed the same way: a frame or request that was redirected to another
        // site has its response hidden from the page (status 0, no sizes) in both browsers, so the network's 2xx/3xx in
        // the stock engine is no evidence that swyr fared worse (bug 1120)
        (x.extra?.failedResources ?? []).some((r) => urlKey(r.url) === k && (r.status || 0) === f.status)
      if ([c, ...others].some((x) => x && !x.error && stockFailed(x))) continue
      swyrOnly.push(f)
    }
    // an HTTP error is the server refusing swyr; a request with no response at all is most often one the ad blocker
    // stopped, which is polish unless it is a real file the page needs
    const httpErr = swyrOnly.filter((f) => /^HTTP/.test(f.why))
    const noResp = swyrOnly.filter((f) => !/^HTTP/.test(f.why))
    if (httpErr.length)
      tag(add('first-party-http', httpErr.length >= 3 ? 2 : 3, 'network', `${host}: ${httpErr.length} first-party request${httpErr.length > 1 ? 's' : ''} got an HTTP error only in swyr, e.g. ${clip(httpErr[0].url, 110)} (${httpErr[0].why})`), httpErr)
    if (noResp.length)
      tag(add('first-party-requests', noResp.some((f) => /^(script|link|css|img|fetch|xmlhttprequest)$/.test(f.type)) && noResp.length >= 3 ? 3 : 4, 'network', `${host}: ${noResp.length} first-party request${noResp.length > 1 ? 's' : ''} that loaded in stock Chromium got no response in swyr (ad blocker or network), e.g. ${clip(noResp[0].url, 110)} (${noResp[0].type || noResp[0].why})`), noResp)
    s.swyrOnlyFailures = swyrOnly
  }

  // much slower to the load event
  const sMs = sx?.loadMs || 0
  const cMs = c.extra?.loadMs || 0
  if (sMs && cMs && sMs > cMs * SLOW_FACTOR && sMs > SLOW_MIN_MS) add('slow', hidden ? 4 : 3, 'performance', `${host}: load event after ${(sMs / 1000).toFixed(1)} s in swyr vs ${(cMs / 1000).toFixed(1)} s in stock Chromium${hidden ? HIDDEN_NOTE : ''}`)

  return { findings: out, skipped: '' }
}

// ---------- stable differences

/** kinds a content blocker can explain: an error or a failed request that follows from a request it stopped */
const BLOCKER_KINDS = new Set(['page-error', 'first-party-http', 'first-party-requests'])
/** kinds a stock load that failed outright shows too: it could not load the page either */
const PAGE_KINDS = new Set(['load-failed', 'hang', 'load-never-finished', 'blank', 'status', 'botwall', 'unsupported'])
/** at most this many loads of one site per browser per run (the first comparison included) */
const MAX_LOADS = 3
/** the pause before a site is loaded again */
const PAUSE_MS = 10_000

const stockSkipped = (r) => /^chromium (itself failed|did not run)/.test(r?.skipped ?? '')

/**
 * which differences of one site are stable. loads: { swyr: [{ s, sx, adblock }], stock: [c] }, the first comparison's
 * loads first. Every swyr load is compared with every stock load. A swyr load shows a kind when it differs that way
 * from at least one usable stock load; a stock load shows it too when no swyr load that shows it differs from that
 * stock load in that way (the stock engine had the same error or failure). A stock load that failed outright counts
 * as showing a page-level problem, or an uncaught error it threw as well, and is left out for the others.
 *
 * verdict per kind: 'main' when swyr shows it in at least 2 loads and no stock load does (or, with only one load of
 * each, as before: the first comparison stands); 'blocker' when it is an error or failed request that every swyr load
 * with the content blocker on shows and the load with the blocker off does not; otherwise 'unstable' (bug 1101, 1102).
 */
export function stability(site, loads) {
  const sw = loads.swyr ?? []
  const st = loads.stock ?? []
  const cell = sw.map((l) => st.map((c) => (l?.s ? compareSite(site, structuredClone(l.s), l.sx ?? null, c, st) : { findings: [], skipped: 'swyr did not reach this site' })))
  const colSkipped = st.map((_, j) => cell.some((row) => stockSkipped(row[j])))
  const first = new Map()
  for (const row of cell) for (const r of row) for (const f of r.findings) if (!first.has(f.kind)) first.set(f.kind, f)
  const more = sw.length > 1 || st.length > 1
  const out = []
  for (const [kind, finding] of first) {
    // a failed-request kind counts only for files that failed in at least 2 swyr loads: a site whose own files fail
    // at random (a different one on each load, in both browsers) is not one stable difference (bug 1161)
    const filesOf = (i) => new Set(st.flatMap((_, j) => (colSkipped[j] ? [] : cell[i][j].findings.filter((f) => f.kind === kind).flatMap((f) => f.files ?? []))))
    const fileLoads = new Map()
    if (sw.length > 1) for (const i of sw.keys()) for (const k of filesOf(i)) fileLoads.set(k, (fileLoads.get(k) ?? 0) + 1)
    const stable = (f) => !f.files || sw.length < 2 || f.files.some((k) => fileLoads.get(k) >= 2)
    const has = (i, j) => cell[i][j].findings.some((f) => f.kind === kind && stable(f))
    const shownBy = new Set(sw.map((_, i) => i).filter((i) => st.some((_, j) => !colSkipped[j] && has(i, j))))
    let stockShown = 0
    let stockN = 0
    st.forEach((_, j) => {
      if (colSkipped[j]) {
        // a stock load that failed outright (a bot wall's HTTP 403) but threw the same error as swyr's loads did shows
        // that error too: it is the refused page's own, not swyr's (bug 1162)
        const sameError = kind === 'page-error' && [...shownBy].some((i) => (st[j]?.pageErrors ?? []).map(messageKind).includes(messageKind(String(sw[i]?.s?.firstUncaught ?? '').split(' @ ')[0])))
        if (PAGE_KINDS.has(kind) || sameError) {
          stockN++
          stockShown++
        }
        return
      }
      stockN++
      if (shownBy.size && [...shownBy].every((i) => !has(i, j))) stockShown++
    })
    const on = sw.map((l, i) => i).filter((i) => sw[i]?.adblock !== false)
    const off = sw.findIndex((l) => l?.adblock === false)
    let verdict = 'main'
    if (more) {
      if (stockShown > 0) verdict = 'unstable'
      else if (BLOCKER_KINDS.has(kind) && off >= 0 && sw[off]?.s && !shownBy.has(off) && on.length >= 2 && on.every((i) => shownBy.has(i))) verdict = 'blocker'
      else if (shownBy.size >= 2) verdict = 'main'
      else verdict = 'unstable'
    }
    // the finding as the first comparison wrote it when that one showed it; an error or failed request that stays with
    // the content blocker off is told as that load saw it, so its example is not one the blocker alone explains
    let own = cell[0]?.[0]?.findings.find((f) => f.kind === kind) ?? finding
    if (verdict === 'main' && more && BLOCKER_KINDS.has(kind) && shownBy.has(off)) {
      const j = st.findIndex((_, j) => !colSkipped[j] && has(off, j))
      const f = cell[off][j].findings.find((x) => x.kind === kind)
      if (f) own = { ...f, summary: `${f.summary} [with the content blocker off]` }
    }
    out.push({
      kind,
      verdict,
      finding: own,
      swyr: [shownBy.size, sw.length],
      stock: [stockShown, stockN],
      blockerOff: off >= 0 ? (sw[off]?.s ? (shownBy.has(off) ? 'shown' : 'gone') : 'no load') : 'not loaded',
      blockedHosts: [...new Set(on.flatMap((i) => sw[i]?.s?.blockedHosts ?? []))].sort()
    })
  }
  return out
}

const countText = (k) => `swyr ${k.swyr[0]}/${k.swyr[1]}, stock ${k.stock[0]}/${k.stock[1]}`

// ---------- main

async function main() {
  const startedAt = Date.now()
  fs.mkdirSync(WORK, { recursive: true })
  fs.mkdirSync(EVIDENCE, { recursive: true })
  if (!fs.existsSync(path.join(repo, 'out/main/index.js'))) throw new Error('build swyr first: npm run build')
  const urls = readSites(SITES_FILE)
  const used = new Map()
  const sites = urls.map((url, i) => {
    let host = hostOf(url)
    const n = (used.get(host) ?? 0) + 1
    used.set(host, n)
    if (n > 1) host = `${host}-${n}`
    return { idx: OFFSET + i, key: `s${OFFSET + i}`, url, host }
  })
  // a run with no budget still has a limit: each swyr copy works through half the list at about a minute a page at worst
  const deadline = MAX_MINUTES ? startedAt + MAX_MINUTES * 60_000 : startedAt + (5 + sites.length) * 60_000
  logLine(`compare: ${sites.length} sites from ${SITES_FILE}, out ${OUT}${MAX_MINUTES ? `, budget ${MAX_MINUTES} min` : ''}`)

  const { server, url: probeUrl } = await serveProbe()
  const sample = sweepSample()
  const halfA = sites.filter((_, i) => i % 2 === 0)
  const halfB = sites.filter((_, i) => i % 2 === 1)
  // swyr's first copy reads its probe page first and hands the identity it showed to the stock side
  let gotIdentity = () => undefined
  const identity = new Promise((resolve) => (gotIdentity = resolve))
  const [swA, swB, chrome] = await Promise.all([
    runSwyr('a', halfA, probeUrl, deadline, { onIdentity: gotIdentity }),
    runSwyr('b', halfB, null, deadline),
    runChromium(sites, probeUrl, deadline, sample, identity)
  ])
  server.close()
  const swRows = new Map([...swA.rows, ...swB.rows].map((r) => [r.key, r]))
  const swExtra = new Map([...swA.extra, ...swB.extra])
  const loads = new Map(sites.map((site) => [site.key, { swyr: [{ s: swRows.get(site.key) ?? null, sx: swExtra.get(site.key) ?? null, adblock: true }], stock: [chrome.rows.get(site.key) ?? null] }]))
  if (!process.argv.includes('--no-recheck')) await extraRounds(sites, loads, sample, swExtra.get('__identity') ?? null)
  report({
    startedAt,
    sites,
    swRows,
    swExtra,
    loads,
    chrome,
    swyrApps: [
      { tag: 'a', exit: swA.code, rows: swA.rows.length, adblockLists: swA.meta.lists ?? null, timedOut: Boolean(swA.meta.timedOut) },
      { tag: 'b', exit: swB.code, rows: swB.rows.length, adblockLists: swB.meta.lists ?? null, timedOut: Boolean(swB.meta.timedOut) }
    ]
  })
}

const chromiumBad = (c) => !c || c.error || Boolean(c.crashed) || !c.sample
/** the sites worth more loads: any difference at all, or a stock load that crashed or never answered */
function needsMore(site, l) {
  const { s, sx } = l.swyr[0] ?? {}
  const c = l.stock[0]
  if (chromiumBad(c)) return true
  return compareSite(site, structuredClone(s ?? null) ?? undefined, sx ?? null, c).findings.length > 0
}

/**
 * load the sites that differ again, up to MAX_LOADS loads per browser in all: a second round with the content blocker
 * on, then, for sites where some difference can still stand, a third with swyr's content blocker off (the sweep's own
 * switch). One site is never loaded twice at once, and a pause comes before each round.
 */
async function extraRounds(sites, loads, sample, identity) {
  const round = async (n, list, adblock) => {
    await sleep(PAUSE_MS)
    const deadline = Date.now() + (10 + list.length) * 60_000
    logLine(`round ${n}: ${list.length} site(s) loaded again in both browsers, content blocker ${adblock ? 'on' : 'off'} in swyr`)
    const none = { rows: [], extra: new Map() }
    const halfA = list.filter((_, i) => i % 2 === 0)
    const halfB = list.filter((_, i) => i % 2 === 1)
    const [a, b, c] = await Promise.all([
      halfA.length ? runSwyr(`round${n}-a`, halfA, null, deadline, { adblock }) : none,
      halfB.length ? runSwyr(`round${n}-b`, halfB, null, deadline, { adblock }) : none,
      runChromium(list, null, deadline, sample, identity)
    ])
    const rows = new Map([...a.rows, ...b.rows].map((r) => [r.key, r]))
    const extra = new Map([...a.extra, ...b.extra])
    for (const site of list) {
      const l = loads.get(site.key)
      l.swyr.push({ s: rows.get(site.key) ?? null, sx: extra.get(site.key) ?? null, adblock })
      l.stock.push(c.rows.get(site.key) ?? null)
    }
  }
  const room = (site) => loads.get(site.key).swyr.length < MAX_LOADS && loads.get(site.key).stock.length < MAX_LOADS
  let list = sites.filter((site) => loads.get(site.key).swyr.length === 1 && room(site) && needsMore(site, loads.get(site.key)))
  if (!list.length) return
  await round(2, list, true)
  // a third load only where a difference can still stand: none of the stock loads so far showed it too
  list = list.filter((site) => room(site) && stability(site, loads.get(site.key)).some((k) => k.stock[0] === 0))
  if (!list.length) return
  await round(3, list, false)
}

/** compare what both browsers recorded and write compare.tsv, compare-unstable.tsv, compare-blocker.tsv, the evidence files and summary.json */
function report({ startedAt, sites, swRows, swExtra, loads, chrome, swyrApps, ranAt }) {
  const electronChrome = (() => {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules/electron/package.json'), 'utf8')).version
      return `(Electron ${v})`
    } catch {
      return ''
    }
  })()

  const findings = []
  const unstable = []
  const blocker = []
  const counts = { sitesListed: sites.length, sitesTried: 0, sitesOkBoth: 0, chromiumFailed: 0, swyrMissing: 0, findingsByKind: {}, findingsBySeverity: { 1: 0, 2: 0, 3: 0, 4: 0 }, sitesLoadedAgain: 0, unstable: 0, blockerExplained: 0 }
  const push = (host, f, evidence) => {
    findings.push({ id: `cmp-${host}-${f.kind}`, severity: f.severity, surface: f.surface, summary: f.summary, evidence })
    counts.findingsByKind[f.kind] = (counts.findingsByKind[f.kind] ?? 0) + 1
    counts.findingsBySeverity[f.severity]++
  }

  // feature probe
  const probeSwyr = swExtra.get('__probe') ?? null
  const identity = { swyr: swExtra.get('__identity') ?? null, stock: chrome.identity ?? null }
  const probe = compareProbe(probeSwyr, chrome.probe, chrome.version, electronChrome)
  const probeFile = path.join(EVIDENCE, 'probe.json')
  fs.writeFileSync(probeFile, JSON.stringify({ swyr: probeSwyr, chromium: chrome.probe, chromiumVersion: chrome.version, differences: probe.diffs, note: probe.note ?? '', identity }, null, 2) + '\n')
  for (const f of probe.findings) push('probe', f, probeFile)

  for (const site of sites) {
    const l = loads.get(site.key) ?? { swyr: [{ s: swRows.get(site.key) ?? null, sx: swExtra.get(site.key) ?? null, adblock: true }], stock: [chrome.rows.get(site.key) ?? null] }
    const s = l.swyr[0]?.s ?? null
    const sx = l.swyr[0]?.sx ?? null
    const c = l.stock[0] ?? null
    if (!s && !c) continue
    counts.sitesTried++
    // the first comparison, kept in the evidence as it was (it also notes swyr's own failures on the row)
    const r = compareSite(site, s ?? undefined, sx, c, l.stock)
    const more = l.swyr.length > 1 || l.stock.length > 1
    if (more) counts.sitesLoadedAgain++
    const kinds = stability(site, l)
    if (!s) counts.swyrMissing++
    if (/^chromium itself failed/.test(r.skipped)) counts.chromiumFailed++
    const file = path.join(EVIDENCE, `${site.host}.json`)
    const kept = kinds.filter((k) => k.verdict === 'main')
    const bothOk = s && c && !r.skipped && loadOk(s.load) && !s.crashed && !s.blank && loadOk(c.load)
    if (bothOk && kept.length === 0) counts.sitesOkBoth++
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          site: site.url,
          host: site.host,
          key: site.key,
          findings: kept.map((k) => ({ ...k.finding, counts: countText(k) })),
          skipped: r.skipped,
          stability: kinds.map(({ finding, ...k }) => ({ ...k, severity: finding.severity, counts: countText(k) })),
          swyr: { row: s, page: sx },
          chromium: c,
          extraLoads: more ? { swyr: l.swyr.slice(1), stock: l.stock.slice(1) } : null
        },
        null,
        2
      ) + '\n'
    )
    for (const k of kinds) {
      const f = { ...k.finding, summary: `${k.finding.summary} (${countText(k)})` }
      if (k.verdict === 'main') push(site.host, f, file)
      else if (k.verdict === 'blocker') {
        counts.blockerExplained++
        blocker.push({ id: `cmp-${site.host}-${k.kind}`, severity: 4, surface: f.surface, summary: `${f.summary}; gone with the content blocker off`, evidence: file, why: k.blockedHosts.join(' ') || 'hosts not seen' })
      } else {
        counts.unstable++
        unstable.push({ id: `cmp-${site.host}-${k.kind}`, severity: f.severity, surface: f.surface, summary: f.summary, evidence: file, why: k.stock[0] > 0 ? 'the stock engine showed it too' : 'not in 2 of the swyr loads' })
      }
    }
  }

  const byRank = (a, b) => a.severity - b.severity || a.id.localeCompare(b.id)
  findings.sort(byRank)
  unstable.sort(byRank)
  blocker.sort(byRank)
  const tsv = ['id\tseverity\tsurface\tsummary\tevidence', ...findings.map((f) => [f.id, f.severity, f.surface, clip(f.summary, 300), f.evidence].join('\t'))]
  fs.writeFileSync(path.join(OUT, 'compare.tsv'), tsv.join('\n') + '\n')
  const side = (rows, last) => [`id\tseverity\tsurface\tsummary\tevidence\t${last}`, ...rows.map((f) => [f.id, f.severity, f.surface, clip(f.summary, 300), f.evidence, clip(f.why, 300)].join('\t'))].join('\n') + '\n'
  fs.writeFileSync(path.join(OUT, 'compare-unstable.tsv'), side(unstable, 'why'))
  fs.writeFileSync(path.join(OUT, 'compare-blocker.tsv'), side(blocker, 'blocked hosts'))
  const summary = {
    ranAt: ranAt ?? new Date(startedAt).toISOString(),
    durationS: ranAt ? undefined : Math.round((Date.now() - startedAt) / 1000),
    recomparedAt: ranAt ? new Date().toISOString() : undefined,
    sitesFile: SITES_FILE,
    offset: OFFSET,
    chromium: chrome.version,
    swyrEngine: electronChrome,
    identity,
    swyrApps,
    chromiumRows: chrome.rows.size,
    ...counts,
    probeDifferences: probe.diffs.length,
    notMeasured: [
      'swyr console errors are counted by the in-app sweep and include network messages Chromium does not report as console errors, so only uncaught errors are compared',
      'failed requests in swyr are what the page itself sees (resource timing and images): cross-origin failures without CORS and requests the ad blocker cancels are invisible to it',
      'the swyr per-site limit is the in-app sweep\'s own (25 s load, 7 s settle, about 57 s hard), not 45 s',
      'the stock engine shows sites swyr\'s user agent and client hints (identity), but its own engine version runs the pages'
    ]
  }
  fs.writeFileSync(path.join(EVIDENCE, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  logLine(`compare: ${counts.sitesTried} sites tried, ${counts.sitesOkBoth} ok in both, ${findings.length} findings (sev1 ${counts.findingsBySeverity[1]}, sev2 ${counts.findingsBySeverity[2]}, sev3 ${counts.findingsBySeverity[3]}, sev4 ${counts.findingsBySeverity[4]}), ${unstable.length} unstable, ${blocker.length} explained by the content blocker -> ${path.join(OUT, 'compare.tsv')}`)
}

/** --recompare: run the comparison again over the evidence a finished run left in <out>/compare/, loading nothing */
async function recompare() {
  const old = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'summary.json'), 'utf8'))
  const probe = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'probe.json'), 'utf8'))
  const sites = []
  const swRows = new Map()
  const swExtra = new Map([['__probe', probe.swyr]])
  if (old.identity?.swyr) swExtra.set('__identity', old.identity.swyr)
  const rows = new Map()
  const loads = new Map()
  for (const name of fs.readdirSync(EVIDENCE).sort()) {
    if (!name.endsWith('.json') || name === 'summary.json' || name === 'probe.json') continue
    const e = JSON.parse(fs.readFileSync(path.join(EVIDENCE, name), 'utf8'))
    const key = e.key ?? e.swyr?.row?.key ?? e.chromium?.key ?? e.host
    sites.push({ key, url: e.site, host: e.host, idx: Number(String(key).slice(1)) || 0 })
    if (e.swyr?.row) swRows.set(key, e.swyr.row)
    if (e.swyr?.page) swExtra.set(key, e.swyr.page)
    // the first stock load stays the first; one an older run replaced is kept beside it
    const c = e.chromium ? (e.chromium.replacedFirst && e.second ? { load: e.chromium.replacedFirst, crashed: 'replaced', sample: null } : e.chromium) : null
    if (c) rows.set(key, c)
    const l = { swyr: [{ s: e.swyr?.row ?? null, sx: e.swyr?.page ?? null, adblock: true }], stock: [c] }
    if (e.extraLoads) {
      l.swyr.push(...e.extraLoads.swyr)
      l.stock.push(...e.extraLoads.stock)
    } else if (e.second) {
      // evidence from before the third load: its one second load of each
      l.swyr.push({ s: e.second.s ?? null, sx: e.second.sx ?? null, adblock: true })
      l.stock.push(e.second.c ?? null)
    }
    loads.set(key, l)
  }
  sites.sort((a, b) => a.idx - b.idx)
  if (process.argv.includes('--recheck')) {
    fs.mkdirSync(WORK, { recursive: true })
    await extraRounds(sites, loads, sweepSample(), swExtra.get('__identity') ?? null)
  }
  report({ startedAt: Date.now(), ranAt: old.ranAt, sites, swRows, swExtra, loads, chrome: { version: old.chromium, probe: probe.chromium, rows, identity: old.identity?.stock ?? null }, swyrApps: old.swyrApps })
}

export { compareSite, runChromium, runSwyr, sweepSample }

// run as a script; imported (by a test) it only lends its parts
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!SITES_ARG && !process.argv.includes('--recompare')) {
    console.error('usage: node qa/find/compare.mjs --sites <file> [--limit N] [--offset N] [--out <dir>] [--work <dir>] [--browsers <dir>] [--max-minutes M]')
    process.exit(2)
  }
  if (process.argv.includes('--recompare')) await recompare()
  else await main()
  process.exit(0)
}
