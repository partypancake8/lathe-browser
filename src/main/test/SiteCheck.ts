// In-process site check (SWYR_TEST=1 and SWYR_SITECHECK=<output file> only): the main process opens real sites in
// normal tabs, samples them with executeJavaScript, writes the rows as JSON and quits. Nothing drives the app from
// outside, so the pages see the browser as a person would: no remote debugging, no automation switches.
// The output path comes from the environment, which web content cannot set.
import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { platformRuntime } from '../commands/platform'
import { visibleTestPages } from './Offscreen'

type Status = 'pass' | 'fail' | 'skipped-automation'
interface Row {
  name: string
  status: Status
  pass: boolean
  driver: 'in-process'
  webdriver: unknown
  detail: string
  data?: unknown
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** the whole run, and each site, has a time limit: a navigation that never finishes or a page script that never
 * resolves ends that site as fail, and the run always writes its rows and quits */
const RUN_LIMIT_MS = 220_000
const SITE_LIMIT_MS: Record<string, number> = { youtube: 130_000 }
const DEFAULT_SITE_LIMIT_MS = 30_000
const SCRIPT_LIMIT_MS = 5_000

class Timeout extends Error {}
function limit<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const t = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Timeout(label)), ms)))
  p.catch(() => undefined)
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

/** the step each site is on, printed so a stuck run shows where it stopped */
let current = ''
function step(site: string, what: string): void {
  current = `${site}: ${what}`
  process.stdout.write(`[sitecheck] ${current}\n`)
}

async function js(wc: WebContents, code: string): Promise<unknown> {
  for (let i = 0; i < 6; i++) {
    try {
      if (wc.isDestroyed()) return null
      // the main frame's own call: webContents.executeJavaScript waits for the page's load event, so a page that
      // never finishes loading (one request that never answers) answered nothing and its site ran out of time (bug 233)
      return await limit(wc.mainFrame.executeJavaScript(code, true), SCRIPT_LIMIT_MS, 'page script')
    } catch {
      await sleep(500)
    }
  }
  return null
}

async function until<T extends { ok?: boolean }>(wc: WebContents, code: string, ms: number): Promise<T | null> {
  const t0 = Date.now()
  let last: T | null = null
  while (Date.now() - t0 < ms) {
    last = (await js(wc, code)) as T | null
    if (last?.ok) return last
    await sleep(500)
  }
  return last
}

/** open a URL in a new tab of the first window and return its contents */
async function open(core: Core, url: string): Promise<{ wc: WebContents; console: string[] }> {
  const w = core.first()
  if (!w) throw new Error('no window')
  await limit(Promise.resolve(core.commands.run('tab.new', { url }, w)), 15_000, 'open tab')
  await sleep(500)
  const wc = w.activeContents()
  if (!wc) throw new Error('no tab contents')
  const log: string[] = []
  wc.on('console-message', (e) => {
    const level = String((e as unknown as { level?: unknown }).level ?? '')
    if (level === 'error' || level === 'warning') log.push(`${level}: ${String((e as unknown as { message?: unknown }).message ?? '').slice(0, 200)}`)
  })
  return { wc, console: log }
}

async function youtube(core: Core): Promise<Row> {
  const name = 'youtube video plays for 60 s'
  // Big Buck Bunny on the Blender channel: ten minutes long, so 75 s of sampling never reaches the end
  step('youtube', 'open the watch page')
  const { wc, console: log } = await open(core, 'https://www.youtube.com/watch?v=aqz-KE-bpKQ')
  step('youtube', 'wait for the document')
  const webdriver = await until<{ ok: boolean; wd: unknown }>(wc, `({ ok: document.readyState !== 'loading', wd: navigator.webdriver })`, 20000).then((r) => r?.wd)
  step('youtube', 'wait for playback to start')
  const start = await until<{ ok: boolean; t: number }>(
    wc,
    `(() => { const v = document.querySelector('video'); if (!v) return { ok: false, why: 'no video' }; v.muted = true; if (v.paused) v.play().catch(() => {}); return { ok: !v.paused && v.currentTime > 0, t: v.currentTime } })()`,
    30000
  )
  if (!start?.ok) return { name, status: 'fail', pass: false, driver: 'in-process', webdriver, detail: 'playback did not start: ' + JSON.stringify(start) }
  const samples: number[] = [start.t]
  const errors = new Set<string>()
  let ads = 0
  let errorAt: number | null = null
  step('youtube', 'sample playback for 75 s')
  for (let i = 0; i < 15; i++) {
    await sleep(5000)
    const s = (await js(
      wc,
      `(() => { const v = document.querySelector('video'); const e = document.querySelector('.ytp-error'); return { t: v ? v.currentTime : -1, ad: Boolean(document.querySelector('.ad-showing')), error: e && e.offsetParent !== null ? e.innerText.split('\\n')[0] : '' } })()`
    )) as { t: number; ad: boolean; error: string } | null
    if (s?.ad) ads++
    if (s?.error) {
      errors.add(s.error)
      if (errorAt === null) errorAt = Math.max(...samples)
    }
    samples.push(s?.t ?? -1)
  }
  // seconds of playback before the first reset or error, not counting ad time
  let played = 0
  for (let i = 1; i < samples.length && samples[i] > samples[i - 1]; i++) played = samples[i] - samples[0]
  const ok = played >= 60 && errors.size === 0
  const status: Status = ok ? 'pass' : webdriver === true ? 'skipped-automation' : 'fail'
  const detail =
    `played ${played.toFixed(1)} s; currentTime ${samples.map((x) => x.toFixed(1)).join(' > ')}; ` +
    `player error: ${[...errors].join(' / ') || 'none'}${errorAt !== null ? ` (after ${errorAt.toFixed(0)} s)` : ''}; ads seen ${ads}; ` +
    `navigator.webdriver ${String(webdriver)}; console: ${log.slice(-6).join(' | ') || 'none'}`
  return { name, status, pass: ok, driver: 'in-process', webdriver, detail, data: { samples, played } }
}

async function google(core: Core): Promise<Row> {
  const name = 'google search results load'
  step('google', 'open the search page')
  const { wc } = await open(core, 'https://www.google.com/search?q=open+source+web+browser&hl=en')
  step('google', 'wait for results')
  const r = await until<{ ok: boolean; results: number; url: string; sorry: boolean; wd: unknown }>(
    wc,
    `(() => { const n = document.querySelectorAll('#search a h3, #rso a h3').length; return { ok: n >= 3, results: n, url: location.href.slice(0, 100), sorry: location.pathname.startsWith('/sorry'), wd: navigator.webdriver } })()`,
    20000
  )
  const webdriver = r?.wd
  const status: Status = r?.ok ? 'pass' : webdriver === true ? 'skipped-automation' : 'fail'
  return {
    name,
    status,
    pass: Boolean(r?.ok),
    driver: 'in-process',
    webdriver,
    detail: `page returned: ${r?.sorry ? 'unusual traffic (/sorry)' : (r?.url ?? 'nothing')}; ${r?.results ?? 0} results; navigator.webdriver ${String(webdriver)}`
  }
}

/** a page check: one script that returns { ok, wd, ... } once the page is in the state the row wants */
function pageRow(name: string, url: string, code: string, describe: (r: Record<string, unknown> | null) => string) {
  const fn = async (core: Core): Promise<Row> => {
    step(name, 'open the page')
    const { wc } = await open(core, url)
    step(name, 'wait for the page')
    const r = await until<{ ok: boolean; wd: unknown }>(wc, code, 20000)
    const webdriver = r?.wd
    const status: Status = r?.ok ? 'pass' : webdriver === true ? 'skipped-automation' : 'fail'
    return { name, status, pass: Boolean(r?.ok), driver: 'in-process', webdriver, detail: `${describe(r as Record<string, unknown> | null)}; navigator.webdriver ${String(webdriver)}` }
  }
  Object.defineProperty(fn, 'name', { value: name })
  return fn
}

const reddit = pageRow(
  'reddit loads',
  'https://www.reddit.com/r/AskReddit/',
  `(() => { const body = document.body ? document.body.innerText : ''; const blocked = /blocked by network security|whoa there, pardner/i.test(body); const posts = document.querySelectorAll('shreddit-post, article, [data-testid="post-container"]').length; return { ok: !blocked && posts >= 3, posts, blocked, title: document.title.slice(0, 60), wd: navigator.webdriver } })()`,
  (r) => `${r?.posts ?? 0} posts; blocked ${String(r?.blocked)}; title "${String(r?.title ?? '')}"`
)

const docs = pageRow(
  'google docs reaches the editor or the sign-in page',
  'https://docs.google.com/document/u/0/',
  `(() => { const body = document.body ? document.body.innerText : ''; const insecure = /browser or app may not be secure|couldn.t sign you in/i.test(body); const signin = location.hostname === 'accounts.google.com' && Boolean(document.querySelector('input[type=email], #identifierId')); const editor = location.hostname === 'docs.google.com' && Boolean(document.querySelector('.docs-homescreen, .kix-appview-editor, #docs-editor')); return { ok: !insecure && (signin || editor), insecure, signin, editor, host: location.hostname, wd: navigator.webdriver } })()`,
  (r) => `host ${String(r?.host)}; sign-in page ${String(r?.signin)}; editor ${String(r?.editor)}; insecure-browser block ${String(r?.insecure)}`
)

// the login page stalled at a spinner when two ad-blocker scriptlets clobbered each other (BUGS.md 46)
const chatgpt = pageRow(
  'chatgpt login page loads',
  'https://chatgpt.com/auth/login',
  `(() => { const form = Boolean(document.querySelector('input[type=email], input[name=email]')) || /log in or sign up/i.test(document.body ? document.body.innerText : ''); return { ok: form, form, host: location.hostname, wd: navigator.webdriver } })()`,
  (r) => `host ${String(r?.host)}; login form ${String(r?.form)}`
)

const SITES: Array<[string, (core: Core) => Promise<Row>, string]> = [
  ['youtube', youtube, 'youtube video plays for 60 s'],
  ['google', google, 'google search results load'],
  ['reddit', reddit, 'reddit loads'],
  ['docs', docs, 'google docs reaches the editor or the sign-in page'],
  ['chatgpt', chatgpt, 'chatgpt login page loads']
]

// ----- the site sweep (SWYR_SITESWEEP=<sites json> as well as SWYR_SITECHECK=<output file>): many public pages,
// signed out, each opened in a tab, left to settle and measured; nothing is clicked or typed. qa/sitecheck.mjs
// --sweep runs it twice, ad blocker on and off, and compares the two.

export interface SweepSite {
  key: string
  url: string
  kind: string
}

export interface SweepRow {
  key: string
  kind: string
  url: string
  adblock: boolean
  /** main frame: 'ok', 'http <code>' or 'fail <code> <description>' */
  load: string
  httpStatus: number
  finalUrl: string
  title: string
  /** the start of the page's text, to tell a sign-in form from an error or a challenge page */
  snippet: string
  textLength: number
  elements: number
  /** big visible media or canvas, so a page with little text still counts as drawn */
  media: number
  blank: boolean
  spinner: boolean
  consoleErrors: number
  firstError: string
  firstErrorSource: string
  uncaught: number
  firstUncaught: string
  crashed: string
  /** elements whose computed -webkit-app-region is drag, and style rules that ask for it */
  dragElements: number
  dragRules: number
  blocked: number
  webdriver: unknown
  ms: number
  note: string
  /** what the page saw of the screen: document.visibilityState, animation frames in one second, document.hasFocus() */
  visibility?: string
  frames?: number
  focus?: boolean
  /** the first console errors, each with its source, so a run can tell a blocked file from a page fault */
  errors?: string[]
  /** each main-frame navigation the tab made, with its HTTP status (challenge pages show as a 2xx then a reload) */
  navigations?: string[]
  /** the documents in the page's frames when it was sampled */
  subframes?: string[]
  /** requests the page made that got an HTTP error, as the page saw them: status, kind and address */
  refused?: string[]
}

/** what the sweep samples in each page after it settles; kept as one expression for executeJavaScript */
export const SWEEP_SAMPLE = `(() => {
  const body = document.body
  const text = body ? (body.innerText || '').trim() : ''
  const all = document.querySelectorAll('*')
  let media = 0
  for (const el of document.querySelectorAll('img, video, canvas, svg, iframe')) {
    const r = el.getBoundingClientRect()
    if (r.width >= 100 && r.height >= 60) media++
  }
  let drag = 0
  for (const el of all) {
    const cs = getComputedStyle(el)
    const v = cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region')
    if (v === 'drag') drag++
  }
  let dragRules = 0
  const walk = (rules) => {
    for (const r of rules) {
      if (r.cssRules) walk(r.cssRules)
      if (r.style && /app-region:\\s*drag/i.test(r.style.cssText)) dragRules++
    }
  }
  for (const sh of document.styleSheets) {
    try { walk(sh.cssRules) } catch (e) { /* cross-origin sheet */ }
  }
  const busy = Boolean(document.querySelector('[aria-busy="true"], [role="progressbar"], [class*="spinner" i], [class*="loading" i], [class*="loader" i]'))
  return { text: text.length, snippet: text.slice(0, 160).replace(/\\s+/g, ' '), elements: all.length, media, drag, dragRules, busy, title: document.title.slice(0, 80), url: location.href.slice(0, 160), wd: navigator.webdriver, ready: document.readyState }
})()`

/** web platform features a site may test for before it shows its page; Chrome has every one of them */
export const SWEEP_APIS = `(async () => {
  const has = (v) => typeof v !== 'undefined' && v !== null
  const perm = async (name) => { try { return (await navigator.permissions.query({ name })).state } catch (e) { return 'error: ' + String(e).slice(0, 60) } }
  // the client hints object (the Navigator property ending in Data that carries brands)
  const uad = Object.getOwnPropertyNames(Navigator.prototype).filter((k) => /Data$/.test(k)).map((k) => navigator[k]).find((v) => v && Array.isArray(v.brands))
  return {
    // protected video and music (Netflix, Spotify, Disney+, news players) need a Widevine key system
    widevine: await (async () => { try { await navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]); return 'available' } catch (e) { return 'missing: ' + String(e).slice(0, 80) } })(),
    clearKey: await (async () => { try { await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]); return 'available' } catch (e) { return 'missing' } })(),
    brands: uad ? uad.brands.map((b) => b.brand).join(', ') : 'missing',
    windowChrome: has(window.chrome) ? Object.keys(window.chrome).join(',') : 'missing',
    webdriver: navigator.webdriver,
    notification: has(window.Notification) ? Notification.permission : 'missing',
    permNotifications: await perm('notifications'),
    permGeolocation: await perm('geolocation'),
    permCamera: await perm('camera'),
    permClipboardRead: await perm('clipboard-read'),
    serviceWorker: has(navigator.serviceWorker),
    credentials: has(navigator.credentials),
    publicKeyCredential: has(window.PublicKeyCredential),
    paymentRequest: has(window.PaymentRequest),
    share: has(navigator.share),
    clipboard: has(navigator.clipboard),
    storagePersist: has(navigator.storage && navigator.storage.persist),
    storageAccess: has(document.requestStorageAccess),
    pictureInPicture: has(document.pictureInPictureEnabled) ? document.pictureInPictureEnabled : 'missing',
    documentPictureInPicture: has(window.documentPictureInPicture),
    mediaDevices: has(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    speechRecognition: has(window.webkitSpeechRecognition) || has(window.SpeechRecognition),
    speechVoices: has(window.speechSynthesis) ? speechSynthesis.getVoices().length : 'missing',
    webgl: (() => { try { return Boolean(document.createElement('canvas').getContext('webgl2')) } catch (e) { return false } })(),
    webgpu: has(navigator.gpu),
    usb: has(navigator.usb),
    hid: has(navigator.hid),
    serial: has(navigator.serial),
    bluetooth: has(navigator.bluetooth),
    filePicker: has(window.showOpenFilePicker),
    eyeDropper: has(window.EyeDropper),
    barcodeDetector: has(window.BarcodeDetector),
    keyboardLayout: has(navigator.keyboard && navigator.keyboard.getLayoutMap),
    idleDetector: has(window.IdleDetector),
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    plugins: navigator.plugins.length,
    languages: navigator.languages.join(','),
    cookieEnabled: navigator.cookieEnabled,
    thirdPartyCookies: has(document.hasStorageAccess)
  }
})()`

/** whether the page counts itself as on screen: a hidden test window's pages report hidden and get no frames */
export const SWEEP_FRAMES = `(async () => {
  let frames = 0
  const t0 = performance.now()
  await new Promise((resolve) => {
    const tick = () => { frames++; if (performance.now() - t0 < 1000) requestAnimationFrame(tick); else resolve() }
    requestAnimationFrame(tick)
    setTimeout(resolve, 1300)
  })
  const nav = performance.getEntriesByType('navigation')[0]
  // requests the page made that a server refused (HTTP 400 and up), as the page itself saw them
  const refused = performance.getEntriesByType('resource').filter((e) => e.responseStatus >= 400).slice(0, 20).map((e) => e.responseStatus + ' ' + e.initiatorType + ' ' + e.name.slice(0, 160))
  return { visibility: document.visibilityState, frames, focus: document.hasFocus(), status: nav ? nav.responseStatus || 0 : 0, refused }
})()`

/** blank: almost no text and nothing drawn; spinner: a busy indicator and still little text */
export function judgeSample(s: { text: number; media: number; busy: boolean; elements: number }): { blank: boolean; spinner: boolean } {
  const blank = s.text < 30 && s.media === 0
  const spinner = s.busy && s.text < 200 && s.media === 0
  return { blank, spinner }
}

const SWEEP_LOAD_MS = 25_000
const SWEEP_SETTLE_MS = 7_000

async function sweepOne(core: Core, w: SwyrWindow, site: SweepSite, adblock: boolean): Promise<SweepRow> {
  const t0 = Date.now()
  const row: SweepRow = {
    key: site.key, kind: site.kind, url: site.url, adblock, load: 'pending', httpStatus: 0, finalUrl: '', title: '', snippet: '', textLength: 0, elements: 0, media: 0,
    blank: false, spinner: false, consoleErrors: 0, firstError: '', firstErrorSource: '', uncaught: 0, firstUncaught: '', crashed: '', dragElements: 0,
    dragRules: 0, blocked: 0, webdriver: null, ms: 0, note: ''
  }
  const id = (await limit(Promise.resolve(core.commands.run('tab.new', { url: site.url }, w)), 15_000, 'open tab')) as string | undefined
  await sleep(300)
  const wc = w.activeContents()
  if (!wc) {
    row.load = 'fail no tab contents'
    return row
  }
  let finished = false
  let failed = ''
  wc.on('did-navigate', (_e, url, code) => {
    row.httpStatus = code
    if ((row.navigations ??= []).length < 20) row.navigations.push(`${code} ${url.slice(0, 160)}`)
  })
  wc.on('did-fail-load', (_e, code, desc, _url, isMain) => {
    // -3 is a navigation replaced by another (redirects, client-side routing), not a failure
    if (isMain && code !== -3) failed = `fail ${code} ${desc}`
  })
  wc.on('did-finish-load', () => (finished = true))
  wc.on('render-process-gone', (_e, d) => (row.crashed = d.reason))
  // a fast page can finish before these listeners are on; its load event already came (bug 233)
  if (!wc.isLoading() && wc.getURL() && wc.getURL() !== 'about:blank') finished = true
  wc.on('console-message', (e) => {
    const ev = e as unknown as { level?: unknown; message?: unknown; sourceId?: unknown; lineNumber?: unknown }
    if (String(ev.level ?? '') !== 'error') return
    const msg = String(ev.message ?? '').split('\n')[0].slice(0, 220)
    row.consoleErrors++
    if ((row.errors ??= []).length < 40) row.errors.push(`${msg} @ ${String(ev.sourceId ?? '').slice(0, 160)}:${String(ev.lineNumber ?? '')}`)
    if (!row.firstError) {
      row.firstError = msg
      row.firstErrorSource = `${String(ev.sourceId ?? '').slice(0, 120)}:${String(ev.lineNumber ?? '')}`
    }
    if (/^Uncaught\b/.test(msg)) {
      row.uncaught++
      if (!row.firstUncaught) row.firstUncaught = `${msg} @ ${String(ev.sourceId ?? '').slice(0, 120)}:${String(ev.lineNumber ?? '')}`
    }
  })
  const until0 = Date.now()
  while (!finished && !failed && !row.crashed && Date.now() - until0 < SWEEP_LOAD_MS) await sleep(250)
  row.load = row.crashed ? 'crashed' : failed || (finished ? (row.httpStatus >= 400 ? `http ${row.httpStatus}` : 'ok') : 'still loading after 25 s')
  await sleep(SWEEP_SETTLE_MS)
  const seen = (await js(wc, SWEEP_FRAMES)) as { visibility: string; frames: number; focus: boolean; status: number; refused: string[] } | null
  if (seen) {
    Object.assign(row, { visibility: seen.visibility, frames: seen.frames, focus: seen.focus, refused: seen.refused })
    // a load whose navigation event came before the listeners still has its status in the page's timing
    if (!row.httpStatus && seen.status) {
      row.httpStatus = seen.status
      if (row.load === 'ok' && seen.status >= 400) row.load = `http ${seen.status}`
    }
  }
  type Sample = { text: number; snippet: string; elements: number; media: number; drag: number; dragRules: number; busy: boolean; title: string; url: string; wd: unknown }
  let s = (await js(wc, SWEEP_SAMPLE)) as Sample | null
  // a page that still looks empty gets a little longer before it is called blank
  if (s && judgeSample(s).blank) {
    await sleep(5000)
    s = ((await js(wc, SWEEP_SAMPLE)) as Sample | null) ?? s
  }
  if (s) {
    const j = judgeSample(s)
    Object.assign(row, { snippet: s.snippet, textLength: s.text, elements: s.elements, media: s.media, dragElements: s.drag, dragRules: s.dragRules, title: s.title, finalUrl: s.url, webdriver: s.wd, blank: j.blank, spinner: j.spinner })
  } else if (!row.crashed) {
    row.note = 'page did not answer the sample script'
    row.blank = true
  }
  try {
    row.subframes = wc.mainFrame.framesInSubtree.filter((f) => f !== wc.mainFrame).map((f) => f.url.slice(0, 200)).slice(0, 40)
  } catch {
    /* the page went away */
  }
  if (id) row.blocked = platformRuntime(w).adblockStats.perTab[id] ?? 0
  row.ms = Date.now() - t0
  if (id) await limit(Promise.resolve(core.commands.run('tab.close', { id, force: true }, w)), 10_000, 'close tab').catch(() => undefined)
  return row
}

async function runSweep(ready: Promise<Core>, out: string, sitesFile: string): Promise<void> {
  const cfg = JSON.parse(fs.readFileSync(sitesFile, 'utf8')) as { sites: SweepSite[]; adblock: boolean; slots?: number }
  const sites = cfg.sites
  const slots = Math.max(1, Math.min(2, cfg.slots ?? 2))
  const rows: SweepRow[] = []
  const meta: Record<string, unknown> = { adblock: cfg.adblock, slots, visiblePages: visibleTestPages() }
  const write = (): void => {
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, JSON.stringify({ meta, rows }, null, 2) + '\n')
    } catch (err) {
      console.error('[sitecheck] could not write results', err)
    }
  }
  const runLimit = 90_000 + Math.ceil(sites.length / slots) * 50_000
  const guard = setTimeout(() => {
    process.stdout.write(`[sitecheck] sweep run limit reached\n`)
    meta.timedOut = true
    write()
    app.exit(0)
  }, runLimit)
  try {
    const core = await limit(ready, 30_000, 'app ready')
    await limit(core.waitIdle(), 15_000, 'idle').catch(() => undefined)
    if (cfg.adblock) {
      // the full lists are what a person's copy runs with; the bundled list is only a stand-in until they load
      const t0 = Date.now()
      while (platformRuntime().adblockLists !== 'full' && Date.now() - t0 < 60_000) await sleep(500)
    } else {
      await core.commands.run('adblock.toggle', { enabled: false }, core.first())
    }
    meta.lists = platformRuntime().adblockLists
    meta.adblockSetting = core.store.state.settings.adblock !== false
    const first = core.first()
    if (!first) throw new Error('no window')
    // the web features a page sees, once per run, on a plain public page
    try {
      const id = (await limit(Promise.resolve(core.commands.run('tab.new', { url: 'https://example.com/' }, first)), 15_000, 'open tab')) as string | undefined
      await sleep(3000)
      const wc = first.activeContents()
      if (wc) meta.webApis = await js(wc, SWEEP_APIS)
      if (id) await limit(Promise.resolve(core.commands.run('tab.close', { id, force: true }, first)), 10_000, 'close tab').catch(() => undefined)
    } catch (err) {
      meta.webApis = 'probe failed: ' + String(err)
    }
    const windows: SwyrWindow[] = [first]
    while (windows.length < slots) windows.push(core.createWindow({ spaceId: first.activeSpaceId }))
    let next = 0
    await Promise.all(
      windows.map(async (w, slot) => {
        while (next < sites.length) {
          const site = sites[next++]
          step(site.key, `slot ${slot} adblock ${cfg.adblock ? 'on' : 'off'}`)
          try {
            rows.push(await limit(sweepOne(core, w, site, cfg.adblock), SWEEP_LOAD_MS + SWEEP_SETTLE_MS + 25_000, site.key))
          } catch (err) {
            rows.push({
              key: site.key, kind: site.kind, url: site.url, adblock: cfg.adblock, load: err instanceof Timeout ? 'sweep timed out' : 'threw: ' + String(err).slice(0, 120), httpStatus: 0,
              finalUrl: '', title: '', snippet: '', textLength: 0, elements: 0, media: 0, blank: true, spinner: false, consoleErrors: 0, firstError: '', firstErrorSource: '', uncaught: 0,
              firstUncaught: '', crashed: '', dragElements: 0, dragRules: 0, blocked: 0, webdriver: null, ms: 0, note: ''
            })
            // a stuck tab is closed so the slot can go on
            const id = w.activeItemId
            if (id) await limit(Promise.resolve(core.commands.run('tab.close', { id, force: true }, w)), 10_000, 'close tab').catch(() => undefined)
          }
          write()
        }
      })
    )
  } catch (err) {
    meta.error = String(err)
    process.stdout.write(`[sitecheck] sweep failed: ${String(err)}\n`)
  } finally {
    clearTimeout(guard)
    write()
    app.quit()
    setTimeout(() => app.exit(0), 5000).unref()
  }
}

export async function runSiteCheck(ready: Promise<Core>, out: string): Promise<void> {
  if (process.env.SWYR_SITESWEEP) return runSweep(ready, out, path.resolve(process.env.SWYR_SITESWEEP))
  const rows: Row[] = []
  const write = (): void => {
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, JSON.stringify({ rows }, null, 2) + '\n')
    } catch (err) {
      console.error('[sitecheck] could not write results', err)
    }
  }
  let finished = false
  const finish = (): void => {
    if (finished) return
    finished = true
    for (const [, , name] of SITES) {
      if (!rows.some((r) => r.name === name)) rows.push({ name, status: 'fail', pass: false, driver: 'in-process', webdriver: null, detail: `runner timed out (stuck at ${current || 'start'})` })
    }
    write()
    app.quit()
    // a quit that hangs still ends the run
    setTimeout(() => app.exit(0), 5000).unref()
  }
  const guard = setTimeout(() => {
    process.stdout.write(`[sitecheck] run limit reached at ${current}\n`)
    finish()
  }, RUN_LIMIT_MS)
  try {
    step('app', 'wait for the first window')
    const core = await limit(ready, 30_000, 'app ready')
    await limit(core.waitIdle(), 15_000, 'idle').catch(() => undefined)
    for (const [key, fn, name] of SITES) {
      if (finished) return
      const ms = SITE_LIMIT_MS[key] ?? DEFAULT_SITE_LIMIT_MS
      try {
        rows.push(await limit(fn(core), ms, key))
      } catch (err) {
        const why = err instanceof Timeout ? `site timed out after ${ms / 1000} s at ${current}` : 'threw: ' + String(err)
        rows.push({ name, status: 'fail', pass: false, driver: 'in-process', webdriver: null, detail: why })
      }
      write()
    }
  } catch (err) {
    process.stdout.write(`[sitecheck] runner failed at ${current}: ${String(err)}\n`)
  } finally {
    clearTimeout(guard)
    finish()
  }
}
