// HTTPS-first: a top-level http:// address on a public host, and an address typed with no scheme, is tried over
// HTTPS first, as Chrome does by default. When the HTTPS attempt fails (a connection or certificate error, no answer
// within FALLBACK_TIMEOUT_MS, or the site sends the tab back to http://), the tab shows swyr's "no secure
// connection" page in place (swyr://error with https=1) before anything loads over http; Continue loads the http
// address and remembers the site for the rest of the session (per profile session, so a private window's sites stay
// in that window's session).
//
// How: the upgrade is made on the request path every top-level request already passes (the ad blocker's built-in
// request extension in profile sessions, the session hooks in private ones; see adblock/requestExtension.ts), so no
// plain-http request for an upgraded address leaves the machine. The tab's own navigation events decide success
// (a commit), failure (did-fail-load) and the timeout. Sub-resources and sub-frames are never touched. Never upgraded:
// this machine, private, link-local and other internal addresses (isInternalHost), single-label and reserved names
// (printer.local, intranet, site.test), addresses with a port other than 80, and the network sign-in (captive
// portal) hosts. Settings > Network turns it off (settings.httpsFirst, on when unset).
import { app, webContents, type Session, type WebContents } from 'electron'
import { isInternalHost } from '../extensions/api/patterns'
import { startNavigation } from '../dialogs/PageDialogs'
import { classify } from '../security/IpcGuard'
import { ERROR_PAGE } from '../errorpage/ErrorPage'
import { captiveHosts } from './Network'
import type { Commands } from '../commands/Commands'
import type { Core } from '../windows/WindowManager'

/** how long the HTTPS attempt may go without an answer before the tab falls back */
export const FALLBACK_TIMEOUT_MS = 3000
/** a typed address counts as typed for this long, until its navigation starts */
const TYPED_MS = 30_000

const TEST = process.env.SWYR_TEST === '1'
/** test runs only: "<http port>:<https port>" stand in for 80 and 443 (local servers cannot use those) */
const TEST_PORTS = ((): { http: string; https: string } | null => {
  const m = TEST ? /^(\d{2,5}):(\d{2,5})$/.exec(process.env.SWYR_TEST_HTTPS_FIRST_PORTS ?? '') : null
  return m ? { http: m[1], https: m[2] } : null
})()

/** top-level names that never get a public certificate */
const RESERVED_TLDS = new Set(['test', 'invalid', 'example', 'local', 'localhost', 'internal', 'lan', 'home', 'corp', 'intranet', 'arpa', 'localdomain'])

/** whether a host may be tried over HTTPS first: a public name or a public IP address */
export function mayUpgradeHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  if (!h || isInternalHost(h)) return false
  // an IP address left after isInternalHost is a public one
  if (h.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true
  const labels = h.split('.')
  if (labels.length < 2) return false
  return !RESERVED_TLDS.has(labels[labels.length - 1])
}

/** the https:// address an http:// top-level address is tried at first, or null when it is not tried over HTTPS */
export function httpsUpgradeOf(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || u.username || u.password || !mayUpgradeHost(u.hostname)) return null
  // as in Chrome, only the default port: a site on another port has no known HTTPS port
  const testPort = Boolean(TEST_PORTS && u.port === TEST_PORTS.http)
  if (u.port && !testPort) return null
  u.protocol = 'https:'
  if (testPort && TEST_PORTS) u.port = TEST_PORTS.https
  return u.toString()
}

/** the http:// address a failed HTTPS attempt falls back to */
export function httpFallbackOf(httpsUrl: string): string | null {
  let u: URL
  try {
    u = new URL(httpsUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'https:') return null
  const testPort = Boolean(TEST_PORTS && u.port === TEST_PORTS.https)
  u.protocol = 'http:'
  if (testPort && TEST_PORTS) u.port = TEST_PORTS.http
  return u.toString()
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** swyr's "no secure connection" page for an http address (the error page with https=1) */
export function interstitialUrl(httpUrl: string, code: number, name: string): string {
  const q = new URLSearchParams({ code: String(code), name, url: httpUrl, https: '1' })
  return `${ERROR_PAGE}?${q.toString()}`
}

/** the http address a "no secure connection" page is about, or null when the URL is not one */
export function interstitialTarget(url: string): string | null {
  if (!url.startsWith(ERROR_PAGE)) return null
  try {
    const q = new URL(url).searchParams
    const target = q.get('url') ?? ''
    return q.get('https') === '1' && /^http:\/\//i.test(target) ? target : null
  } catch {
    return null
  }
}

interface Attempt {
  /** where the tab falls back to */
  httpUrl: string
  httpsUrl: string
  host: string
  ses: Session
  timer: NodeJS.Timeout | null
}

const attempts = new Map<WebContents, Attempt>()
/** the cancelled request of a tab that an https site sent back to http: its failure is not an error page */
const swallow = new Map<WebContents, string>()
/** hosts the person chose to open over http, per session (a private window's session goes with it) */
const allowed = new WeakMap<Session, Set<string>>()
/** https addresses made from text typed with no scheme, and when */
const typed = new Map<string, number>()
const watched = new WeakSet<WebContents>()
let enabled: () => boolean = () => false
/** whether a session's top-level requests reach httpsFirstRequest (false while its blocker failed to start) */
let requestPath: (ses: Session) => boolean = () => true

/** platform: how to tell whether a session's request path runs (adblock/Adblock.ts requestStatus) */
export function setRequestPathCheck(fn: (ses: Session) => boolean): void {
  requestPath = fn
}
/** test runs: what the upgrade did, in order */
export const httpsFirstLog: Array<{ event: string; url: string; detail?: string }> = []

function log(event: string, url: string, detail?: string): void {
  if (!TEST) return
  httpsFirstLog.push({ event, url, ...(detail ? { detail } : {}) })
  if (httpsFirstLog.length > 200) httpsFirstLog.shift()
}

function isAllowed(ses: Session, host: string): boolean {
  return allowed.get(ses)?.has(host) ?? false
}

export function allowHttp(ses: Session, host: string): void {
  let set = allowed.get(ses)
  if (!set) allowed.set(ses, (set = new Set()))
  set.add(host.toLowerCase())
}

/** a tab, or a pane of a split (never swyr's own views or extension pages) */
function isTab(wc: WebContents): boolean {
  const role = classify(wc)?.role
  return role === 'webPage' || role === 'internalPage'
}

function clear(wc: WebContents): void {
  const a = attempts.get(wc)
  if (!a) return
  if (a.timer) clearTimeout(a.timer)
  attempts.delete(wc)
}

function begin(wc: WebContents, ses: Session, httpUrl: string, httpsUrl: string): void {
  clear(wc)
  const a: Attempt = { httpUrl, httpsUrl, host: hostOf(httpUrl), ses, timer: null }
  a.timer = setTimeout(() => {
    if (attempts.get(wc) !== a || wc.isDestroyed()) return
    log('timeout', httpsUrl)
    fallBack(wc, a, a.httpUrl, 0, 'ERR_TIMED_OUT')
  }, FALLBACK_TIMEOUT_MS)
  a.timer.unref?.()
  attempts.set(wc, a)
}

/** the HTTPS attempt failed: the "no secure connection" page (or the http page, for a site already allowed) */
function fallBack(wc: WebContents, a: Attempt, httpUrl: string, code: number, name: string): void {
  clear(wc)
  const direct = isAllowed(a.ses, hostOf(httpUrl))
  const target = direct ? httpUrl : interstitialUrl(httpUrl, code, name)
  log(direct ? 'http' : 'interstitial', httpUrl, name)
  setImmediate(() => {
    if (wc.isDestroyed()) return
    startNavigation(wc, () => void wc.loadURL(target).catch(() => undefined), false)
  })
}

function watchTab(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.on('did-start-navigation', (d) => {
    if (!d.isMainFrame || d.isSameDocument) return
    // a new navigation in the tab: an attempt still waiting is over (an upgraded request comes after this event)
    if (attempts.get(wc)?.httpsUrl !== d.url) clear(wc)
    // a session whose request path did not start (its built-in blocker failed): the upgrade is made here instead, by
    // starting the https navigation in place of the http one
    if (/^http:/i.test(d.url) && enabled() && !requestPath(wc.session) && isTab(wc)) {
      const httpsUrl = httpsUpgradeOf(d.url)
      const host = hostOf(d.url)
      if (httpsUrl && !isAllowed(wc.session, host) && !captiveHosts().includes(host)) {
        log('upgrade', d.url, 'navigation')
        begin(wc, wc.session, d.url, httpsUrl)
        setImmediate(() => {
          if (!wc.isDestroyed()) startNavigation(wc, () => void wc.loadURL(httpsUrl).catch(() => undefined), false)
        })
        return
      }
    }
    const at = typed.get(d.url)
    if (at === undefined) return
    typed.delete(d.url)
    if (Date.now() - at > TYPED_MS || !enabled() || !isTab(wc)) return
    const httpUrl = httpFallbackOf(d.url)
    if (!httpUrl || !mayUpgradeHost(hostOf(d.url)) || captiveHosts().includes(hostOf(d.url))) return
    log('typed', d.url)
    begin(wc, wc.session, httpUrl, d.url)
  })
  // https://host sending the tab back to http://host: the notice instead of a loop (the request path also catches
  // this; here it is caught for sessions without one)
  wc.on('will-redirect', (e) => {
    const a = attempts.get(wc)
    if (!a || !e.isMainFrame || !/^http:/i.test(e.url) || hostOf(e.url) !== a.host || isAllowed(a.ses, a.host)) return
    e.preventDefault()
    log('redirected', e.url)
    fallBack(wc, a, e.url, 0, 'ERR_REDIRECTED_TO_HTTP')
  })
  wc.on('did-redirect-navigation', (d) => {
    const a = attempts.get(wc)
    // a redirect is an answer from the https site: no timeout from here (a failure later still falls back)
    if (a && d.isMainFrame && d.url !== a.httpsUrl && a.timer) {
      clearTimeout(a.timer)
      a.timer = null
    }
  })
  wc.on('did-navigate', () => {
    const a = attempts.get(wc)
    if (a) log('secure', a.httpsUrl)
    clear(wc)
    swallow.delete(wc)
  })
  wc.once('destroyed', () => {
    clear(wc)
    swallow.delete(wc)
  })
}

/**
 * the request path's question for a top-level request: the https address to send it to, a cancel (the https site
 * sent the tab back to http; the tab falls back instead of looping), or null (leave it alone)
 */
export function httpsFirstRequest(ses: Session, webContentsId: number | undefined, url: string): { redirectUrl: string } | { cancel: true } | null {
  if (!/^http:/i.test(url) || !enabled() || webContentsId === undefined || webContentsId < 0) return null
  const wc = webContents.fromId(webContentsId)
  if (!wc || wc.isDestroyed() || !isTab(wc)) return null
  const httpsUrl = httpsUpgradeOf(url)
  if (!httpsUrl) return null
  const host = hostOf(url)
  if (isAllowed(ses, host) || captiveHosts().includes(host)) return null
  watchTab(wc)
  const a = attempts.get(wc)
  if (a && a.host === host) {
    // https://host answered with a redirect to http://host: no second upgrade, no loop
    log('redirected', url)
    swallow.set(wc, host)
    fallBack(wc, a, url, 0, 'ERR_REDIRECTED_TO_HTTP')
    return { cancel: true }
  }
  log('upgrade', url)
  begin(wc, ses, url, httpsUrl)
  return { redirectUrl: httpsUrl }
}

/**
 * a tab's top-level load failed: true when HTTPS-first takes it from here (the HTTPS attempt failed and the tab falls
 * back, or the failure is the cancelled request of a site that sent the tab back to http); false for swyr's error page
 */
export function httpsFirstFailed(wc: WebContents, code: number, name: string, url: string, isMainFrame: boolean): boolean {
  if (!isMainFrame) return false
  const s = swallow.get(wc)
  if (s && hostOf(url) === s) {
    swallow.delete(wc)
    return true
  }
  const a = attempts.get(wc)
  if (!a) return false
  // stopped, or another navigation took its place
  if (code === -3) {
    // (the http navigation an upgrade made here took the place of fails with -3 too: that one is not the attempt)
    if (url === a.httpsUrl) clear(wc)
    return false
  }
  if (!/^https:/i.test(url)) return false
  log('failed', url, name)
  fallBack(wc, a, a.httpUrl, code, name || `ERR_${Math.abs(code)}`)
  return true
}

/** text typed with no scheme that became an https:// address: its navigation falls back to http when HTTPS fails */
export function noteTyped(text: string | undefined, url: string): void {
  if (!text || !/^https:\/\//i.test(url) || `https://${text.trim()}` !== url) return
  const now = Date.now()
  for (const [u, at] of typed) if (now - at > TYPED_MS) typed.delete(u)
  if (typed.size > 64) typed.clear()
  typed.set(url, now)
}

/** start HTTPS-first (once, after app ready) */
export function startHttpsFirst(core: Core): void {
  enabled = () => core.store.state.settings.httpsFirst !== false
  // tabs are watched from their first navigation, so a typed address is seen as it starts
  app.on('web-contents-created', (_e, wc) => watchTab(wc))
}

export function registerHttpsFirstCommands(c: Commands): void {
  /**
   * Continue on the "no secure connection" page: the site opens over http for the rest of the session. The page then
   * loads the address itself. Only for an address a page in this window is showing that page for.
   */
  c.register('httpsFirst.continue', ({ w }, p) => {
    const url = typeof p.url === 'string' ? p.url : ''
    const host = /^http:\/\//i.test(url) ? hostOf(url) : ''
    if (!host || !w) return false
    for (const id of w.tabs.visible()) {
      const wc = w.tabs.get(id)?.webContents
      if (!wc || wc.isDestroyed() || interstitialTarget(wc.getURL()) !== url) continue
      allowHttp(wc.session, host)
      log('continue', url)
      return true
    }
    return false
  })
  /** test runs: what HTTPS-first did */
  if (TEST) c.register('httpsFirst.testLog', () => httpsFirstLog.slice())
}
