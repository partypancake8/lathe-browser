// HTTPS-first: a top-level http:// address on a public host, and an address typed with no scheme, is tried over
// HTTPS first, as Chrome does by default. When the HTTPS attempt fails (a connection or certificate error, no answer
// within FALLBACK_TIMEOUT_MS, or the site sends the tab back to http://), the tab shows swyr's "no secure
// connection" page in place (swyr://error with https=1) before anything loads over http; Continue loads the http
// address and remembers its host and port for the rest of the session (per profile session, so a private window's sites
// stay in that window's session). An attempt that failed because the Mac is offline or the name did not resolve shows the
// ordinary error page instead, with no Continue.
//
// How: the upgrade is made on the request path every top-level request already passes (the ad blocker's built-in
// request extension in profile sessions, the session hooks in private ones; see adblock/requestExtension.ts), so no
// plain-http request for an upgraded address leaves the machine. While a session's request path is not in place
// (still starting at launch, or its built-in blocker failed), the upgrade is made before the navigation instead:
// a page's own navigation to http is stopped in will-navigate and the https address loaded in its place (the first
// load of a tab a page opened, window.open or target=_blank, is one of those: it comes after the popup became a
// tab), a server redirect to http (any host) is stopped in will-redirect before its request, and the addresses swyr
// loads itself (typed, opened, restored from the tab's history or the last session) are loaded as https
// (httpsFirstLoadUrl and httpsFirstRestore), so no http request leaves for those either (will-navigate and
// will-redirect run before the request is made). A session whose request path is not known to be in place (before
// the blocker is attached at launch, or a session it never attached to) counts as failed, so the backup covers it
// from its first navigation. Only a navigation none of these see (Back, Forward or Reload to an http entry) is
// replaced once it has started, so its http request may already have gone out; the http page never loads before the
// attempt. The tab's own navigation events decide success
// (a commit), failure (did-fail-load) and the timeout. The timeout is over once the https site has answered: with
// response headers (as the request path sees them; also of an answer with no page), a download, a redirect, or a
// question for a sign-in or a certificate, which the person may take any time over. A question from the site also
// means it has https, so a load that fails after one shows the ordinary error page; a certificate error keeps the
// notice. Sub-resources and sub-frames are never touched. Never upgraded:
// this machine, private, link-local and other internal addresses (isInternalHost), single-label and reserved names
// (printer.local, intranet, site.test), addresses with a port other than 80 or a user name in them (but for a redirect to
// one, by a server, in a load that began over https or was tried over it: https is tried at that host and port), and the
// network sign-in check's own host; a portal's sign-in page is tried too, and in the tab opened from the Sign in row
// only, a failed attempt loads the http page without the notice (Network.ts). Data a page itself sends to an http address (a form by POST) is left
// alone on the request path, as Continue after a failed attempt would load the address without it; a redirect after
// that first request is handled like any other request, and the backup above, which is not told the method, still
// upgrades such a form. Settings > Network turns it all off (settings.httpsFirst, on when unset).
import { app, session, webContents, type Session, type WebContents } from 'electron'
import { isNavigationLogin } from '../extensions/api/authProvider'
import { isInternalHost } from '../extensions/api/patterns'
import { startLoad } from '../dialogs/PageDialogs'
import { classify } from '../security/IpcGuard'
import { ERROR_PAGE, errorPageUrl, isErrorPageUrl } from '../errorpage/ErrorPage'
import { captiveExempt, captiveFallBack } from './Network'
import type { Commands } from '../commands/Commands'
import type { Core } from '../windows/WindowManager'

/** how long the HTTPS attempt may go without an answer before the tab falls back */
export const FALLBACK_TIMEOUT_MS = 3000
/** as many redirects as the engine follows in one navigation, and its error past that */
const MAX_REDIRECTS = 20
const TOO_MANY_REDIRECTS = -310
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

/**
 * the https:// address an http:// top-level address is tried at first, or null when it is not tried over HTTPS;
 * redirected: a server sent a load there that came over https, so every address on a public host is tried: one with a
 * port other than 80 at that port, and one with a user name in it too
 */
export function httpsUpgradeOf(url: string, redirected = false): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || !mayUpgradeHost(u.hostname)) return null
  if ((u.username || u.password) && !redirected) return null
  // as in Chrome, only the default port, but for a redirect: a site on another port has no known HTTPS port, so there the
  // same port is tried
  const testPort = Boolean(TEST_PORTS && u.port === TEST_PORTS.http)
  if (u.port && !testPort && !redirected) return null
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

/** the host and port of an address (no port for 443 over https and 80 over http) */
const hostPort = (url: string): string => (URL.canParse(url) ? new URL(url).host.toLowerCase() : '')

/** an address without the user name and password in it: a tab keeps the tried address, and saves it */
function sansSignIn(url: string): string {
  const u = new URL(url)
  if (!u.username && !u.password) return url
  u.username = u.password = ''
  return u.toString()
}

/** an address as a request names it: without its #part */
const sansHash = (url: string): string => url.split('#')[0]

/** swyr's "no secure connection" page for an http address (the error page with https=1); tried: the https address that failed */
export function interstitialUrl(httpUrl: string, code: number, name: string, tried: string): string {
  const q = new URLSearchParams({ code: String(code), name, url: httpUrl, https: '1', tried })
  return `${ERROR_PAGE}?${q.toString()}`
}

/** net error codes that say nothing about the site's https: this Mac is offline, or the name did not resolve */
const NO_NETWORK = new Set([
  -105, // NAME_NOT_RESOLVED
  -106, // INTERNET_DISCONNECTED
  -137 // NAME_RESOLUTION_FAILED
])

/** the http address a "no secure connection" page is about, or null when the URL is not one */
export function interstitialTarget(url: string): string | null {
  if (!isErrorPageUrl(url)) return null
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
  /** the https site has answered, though nothing has committed yet: no timeout any more */
  answered: boolean
  /** how many redirects to http before this try were stopped and loaded over https instead (see will-redirect) */
  hops: number
  /** the https site asked for a sign-in or a certificate: a failure from here on is not a lack of https */
  asked: boolean
}

const attempts = new Map<WebContents, Attempt>()
/** the cancelled request of a tab that an https site sent back to http: its failure is not an error page */
const swallow = new Map<WebContents, string>()
/** the http address a page itself sends its tab to, until the first request of that navigation is made */
const pageSent = new WeakMap<WebContents, string>()
/** the tabs whose top-level navigation under way began over https */
const beganSecure = new WeakSet<WebContents>()
/** the hosts, each with its port, the person chose to open over http, per session (a private window's session goes with it) */
const allowed = new WeakMap<Session, Set<string>>()
/** https addresses made from text typed with no scheme, and when */
const typed = new Map<string, number>()
const watched = new WeakSet<WebContents>()
let enabled: () => boolean = () => false
/**
 * whether a session's top-level requests reach httpsFirstRequest: 'ready'; 'starting' (at launch, or started again
 * after a failure, not in place yet); 'failed' (its built-in blocker did not start)
 */
export type RequestPathState = 'ready' | 'starting' | 'failed'
// until the platform says how to tell (it attaches the blocker at launch), no session's request path is known to be
// in place: the backup upgrade covers navigations that start that early
let requestPath: (ses: Session) => RequestPathState = () => 'failed'
/** resolves once a session's request path is in place or has failed */
let requestPathSettled: (ses: Session) => Promise<unknown> = () => Promise.resolve()

/** platform: how to tell whether a session's request path runs, and wait for it (adblock/Adblock.ts) */
export function setRequestPathCheck(fn: (ses: Session) => RequestPathState, settled?: (ses: Session) => Promise<unknown>): void {
  requestPath = fn
  if (settled) requestPathSettled = settled
}
/** test runs: what the upgrade did, in order */
export const httpsFirstLog: Array<{ event: string; url: string; detail?: string }> = []

function log(event: string, url: string, detail?: string): void {
  if (!TEST) return
  httpsFirstLog.push({ event, url, ...(detail ? { detail } : {}) })
  if (httpsFirstLog.length > 200) httpsFirstLog.shift()
}

/** whether the person continued to the host and port of this http address */
function isAllowed(ses: Session, httpUrl: string): boolean {
  return allowed.get(ses)?.has(hostPort(httpUrl)) ?? false
}

function allowHttp(ses: Session, httpUrl: string): void {
  let set = allowed.get(ses)
  if (!set) allowed.set(ses, (set = new Set()))
  set.add(hostPort(httpUrl))
}

/** a deleted profile (an import can bring its session back) or a closed private window: the hosts opened over http there are forgotten */
export function forgetAllowedHttp(ses: Session): void {
  allowed.delete(ses)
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

/** the https site has answered: no timeout from here */
function answered(a: Attempt): void {
  a.answered = true
  if (a.timer) clearTimeout(a.timer)
  a.timer = null
}

/** the request path got the headers of a top-level answer (adblock/Adblock.ts) */
export function httpsFirstAnswered(webContentsId: number | undefined, url: string): void {
  if (webContentsId === undefined || webContentsId < 0 || !/^https:/i.test(url)) return
  const wc = webContents.fromId(webContentsId)
  const a = wc ? attempts.get(wc) : undefined
  if (a && hostOf(url) === a.host) answered(a)
}

const answersWatched = new WeakSet<Session>()
/** a download is an answer too, also where the request path is not in place to see its headers */
function watchAnswers(ses: Session): void {
  if (answersWatched.has(ses)) return
  answersWatched.add(ses)
  // the page stays, and nothing commits (a download the page on screen started meanwhile, from another address, is
  // not the attempt's)
  ses.on('will-download', (_e, item, wc) => {
    const a = wc ? attempts.get(wc) : undefined
    if (a && item.getURLChain().some((u) => sansHash(u) === sansHash(a.httpsUrl))) clear(wc)
  })
}

function begin(wc: WebContents, ses: Session, httpUrl: string, httpsUrl: string, hops = 0): void {
  clear(wc)
  watchAnswers(ses)
  const a: Attempt = { httpUrl, httpsUrl, host: hostOf(httpUrl), ses, timer: null, answered: false, hops, asked: false }
  const arm = (): void => {
    if (attempts.get(wc) !== a || a.answered || wc.isDestroyed()) return
    a.timer = setTimeout(() => {
      if (attempts.get(wc) !== a || wc.isDestroyed()) return
      log('timeout', httpsUrl)
      fallBack(wc, a, a.httpUrl, 0, 'ERR_TIMED_OUT')
    }, FALLBACK_TIMEOUT_MS)
    a.timer.unref?.()
  }
  attempts.set(wc, a)
  // a session whose request path is still starting holds its first navigations until it is in place (they load
  // again then): the time without an answer counts from there, not from a navigation that was waiting
  if (requestPath(ses) === 'starting') void requestPathSettled(ses).then(arm, arm)
  else arm()
}

/** whether the navigation under way in a tab began over https, or was tried over it */
const cameOverHttps = (wc: WebContents): boolean => attempts.has(wc) || beganSecure.has(wc)

/** whether an http address a server sends the tab to is the one that is being tried over https: the same host and port */
const sentBack = (a: Attempt, url: string): boolean => hostPort(url) === hostPort(a.httpUrl)

/**
 * the https address to load instead of a top-level http one in a tab whose session's request path is not in place
 * (still starting, or failed): null when the request path takes care of it, or the address is not upgraded;
 * redirected: a server sent the navigation under way there
 */
function backupUpgrade(wc: WebContents, url: string, redirected = false): string | null {
  if (!/^http:/i.test(url) || !enabled() || wc.isDestroyed() || requestPath(wc.session) === 'ready' || !isTab(wc)) return null
  const httpsUrl = httpsUpgradeOf(url, redirected && cameOverHttps(wc))
  if (!httpsUrl || isAllowed(wc.session, url) || captiveExempt(wc, hostOf(url))) return null
  return httpsUrl
}

/**
 * the address to load for a URL swyr loads into a tab itself (typed, opened, restored): the https address while the
 * tab's request path is not in place to upgrade it, so the http request is never made; else the URL as given
 */
export function httpsFirstLoadUrl(wc: WebContents, url: string): string {
  const httpsUrl = backupUpgrade(wc, url)
  if (!httpsUrl) return url
  watchTab(wc)
  log('upgrade', url, 'load')
  begin(wc, wc.session, url, httpsUrl)
  return httpsUrl
}

/**
 * a tab's history restored (an unloaded tab coming back, Duplicate) whose current entry is an http address the
 * request path is not in place to upgrade: the history to restore instead, with that entry at its https address (its
 * saved page state is for the http page and is left out), so the http request is never made. The history as given
 * otherwise.
 */
export function httpsFirstRestore<E extends { url: string; pageState?: string }>(wc: WebContents, entries: E[], index: number): E[] {
  const cur = entries[index]
  const httpsUrl = cur ? backupUpgrade(wc, cur.url) : null
  if (!cur || !httpsUrl) return entries
  watchTab(wc)
  log('upgrade', cur.url, 'restore')
  begin(wc, wc.session, cur.url, httpsUrl)
  const next = entries.slice()
  const { pageState: _dropped, ...rest } = cur
  void _dropped
  next[index] = { ...rest, url: httpsUrl } as E
  return next
}

/**
 * the HTTPS attempt failed: the "no secure connection" page, or the http page for a site already allowed. When it
 * failed because the Mac is offline or the name did not resolve, it is the ordinary error page instead, for the http
 * address: Retry there, and the load made when the network is back, try https again (ErrorPage.ts retryCutOff, or the
 * upgrade of that http address), unless http no longer waits for the person (httpWaits).
 */
function fallBack(wc: WebContents, a: Attempt, httpUrl: string, code: number, name: string): void {
  clear(wc)
  const direct = isAllowed(a.ses, httpUrl) || captiveFallBack(wc, hostOf(httpUrl))
  const noNetwork = NO_NETWORK.has(code)
  const tried = sansSignIn(a.httpsUrl)
  const target = direct ? httpUrl : noNetwork ? errorPageUrl(code, name, httpUrl, tried) : interstitialUrl(httpUrl, code, name, tried)
  log(direct ? 'http' : noNetwork ? 'network-error' : 'interstitial', httpUrl, name)
  setImmediate(() => {
    if (wc.isDestroyed()) return
    startLoad(wc, target, false)
  })
}

/**
 * whether an http address waits for the person in this tab: HTTPS-first is on, and the host is a public one they have not
 * continued to at that port
 */
export function httpWaits(wc: WebContents, url: string): boolean {
  const host = hostOf(url)
  return enabled() && !wc.isDestroyed() && mayUpgradeHost(host) && !isAllowed(wc.session, url) && !captiveExempt(wc, host)
}

function watchTab(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  // a page's own navigation to an http address while the session's request path is not in place: it is stopped
  // before its request is made (will-navigate comes before the request) and the https address loads instead
  wc.on('will-navigate', (e) => {
    if (!e.isMainFrame || e.isSameDocument) return
    const httpsUrl = backupUpgrade(wc, e.url)
    if (!httpsUrl) return
    e.preventDefault()
    log('upgrade', e.url, 'before-request')
    begin(wc, wc.session, e.url, httpsUrl)
    setImmediate(() => {
      if (!wc.isDestroyed()) startLoad(wc, httpsUrl, false)
    })
  })
  wc.on('did-start-navigation', (d) => {
    if (!d.isMainFrame || d.isSameDocument) return
    // a navigation to an app link never replaces the page: an attempt under way is not affected by it
    if (!/^(https?|file|about|data|blob|swyr|chrome-extension|view-source|chrome|devtools):/i.test(d.url)) return
    if (d.initiator && /^http:/i.test(d.url)) pageSent.set(wc, sansHash(d.url))
    else pageSent.delete(wc)
    if (/^https:/i.test(d.url)) beganSecure.add(wc)
    else beganSecure.delete(wc)
    // a new navigation in the tab: an attempt still waiting is over (an upgraded request comes after this event)
    if (attempts.get(wc)?.httpsUrl !== d.url) clear(wc)
    // the last resort, for navigations swyr starts that httpsFirstLoadUrl does not see (Back, Forward, Reload to an
    // http entry) while the request path is not in place: the https navigation replaces the http one, which has
    // already started by now (its request may have gone out). A page's own navigations (they name the frame that
    // started them) are stopped in will-navigate, which comes after this event and before their request.
    const httpsUrl = d.initiator ? null : backupUpgrade(wc, d.url)
    if (httpsUrl) {
      log('upgrade', d.url, 'started')
      begin(wc, wc.session, d.url, httpsUrl)
      setImmediate(() => {
        if (!wc.isDestroyed()) startLoad(wc, httpsUrl, false)
      })
      return
    }
    const at = typed.get(d.url)
    if (at === undefined) return
    typed.delete(d.url)
    if (Date.now() - at > TYPED_MS || !enabled() || !isTab(wc)) return
    const httpUrl = httpFallbackOf(d.url)
    if (!httpUrl || !mayUpgradeHost(hostOf(d.url)) || captiveExempt(wc, hostOf(d.url))) return
    log('typed', d.url)
    begin(wc, wc.session, httpUrl, d.url)
  })
  // the https address of a try sending the tab back to http at the same host and port: the notice instead of a loop (the
  // request path also catches this; here it is caught for sessions without one)
  wc.on('will-redirect', (e) => {
    if (!e.isMainFrame || !/^http:/i.test(e.url)) return
    const a = attempts.get(wc)
    // (with the setting turned off during the try, no other port of the host is tried any more: the notice there too)
    if (a && (sentBack(a, e.url) || (!enabled() && hostOf(e.url) === a.host))) {
      if (isAllowed(a.ses, e.url)) return
      e.preventDefault()
      log('redirected', e.url)
      fallBack(wc, a, e.url, 0, 'ERR_REDIRECTED_TO_HTTP')
      return
    }
    // a server sending the tab to http on another host or port while the request path is not in place: stopped before
    // that request is made, and the https address is tried instead (the request path upgrades redirects itself)
    const httpsUrl = backupUpgrade(wc, e.url, true)
    if (!httpsUrl) return
    e.preventDefault()
    const hops = (a?.hops ?? 0) + 1
    // each of these is a navigation of its own, so the engine's own limit does not end a circle of them
    if (a && hops > MAX_REDIRECTS) return fallBack(wc, a, a.httpUrl, 0, 'ERR_REDIRECTED_TO_HTTP')
    log('upgrade', e.url, 'redirect')
    begin(wc, wc.session, e.url, httpsUrl, hops)
    setImmediate(() => {
      if (!wc.isDestroyed()) startLoad(wc, httpsUrl, false)
    })
  })
  wc.on('did-redirect-navigation', (d) => {
    if (d.isMainFrame) pageSent.delete(wc)
    const a = attempts.get(wc)
    // a redirect is an answer from the https site: no timeout from here (a failure later still falls back)
    if (a && d.isMainFrame && d.url !== a.httpsUrl) answered(a)
  })
  // the site, or a proxy on the way to it, asks for a user name and password (an extension may be asked first; when none
  // answers, PageDialogs.ts shows the question)
  wc.on('login', (_e, details, authInfo) => {
    const a = attempts.get(wc)
    if (!a || !isNavigationLogin(details) || (details as { isMainFrame?: boolean }).isMainFrame === false) return
    answered(a)
    // (a proxy's question says nothing about the site)
    if (!authInfo.isProxy) a.asked = true
  })
  // an answer that shows no page (204, a download) ends the attempt without a commit or a failure
  wc.on('did-stop-loading', () => {
    if (attempts.get(wc)?.answered) clear(wc)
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
export function httpsFirstRequest(ses: Session, webContentsId: number | undefined, url: string, sendsData: boolean): { redirectUrl: string } | { cancel: true } | null {
  const wc = webContentsId === undefined || webContentsId < 0 ? undefined : webContents.fromId(webContentsId)
  if (!wc) return null
  // data a page sends to an http address itself (a form by POST) is left as it is: it would be lost when the attempt
  // fails, as Continue on the notice loads the address without it. The first request of the navigation alone counts: a
  // redirect after it (an https site that hands the data on to http, say) is handled like any other request
  const own = pageSent.get(wc) === sansHash(url)
  pageSent.delete(wc)
  if (own && sendsData) return null
  if (!/^http:/i.test(url) || !enabled() || wc.isDestroyed() || !isTab(wc)) return null
  // (an http request in a navigation that came over https: a server sent it there)
  const httpsUrl = httpsUpgradeOf(url, cameOverHttps(wc))
  if (!httpsUrl) return null
  const host = hostOf(url)
  if (isAllowed(ses, url) || captiveExempt(wc, host)) return null
  watchTab(wc)
  const a = attempts.get(wc)
  if (a && sentBack(a, url)) {
    // the https address of a try answered with a redirect to http at the same host and port: no second upgrade, no loop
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
  if (!/^https:/i.test(url)) {
    // https sites that keep sending the tab to http, until the engine follows no more: that is no way to http either
    if (code !== TOO_MANY_REDIRECTS) return false
    log('redirected', url)
    fallBack(wc, a, a.httpUrl, 0, 'ERR_REDIRECTED_TO_HTTP')
    return true
  }
  // the site has https (it asked the person something over it), so there is nothing to offer http for; a certificate
  // error (-200 to -299) has the notice in any case
  if (a.asked && !(code <= -200 && code > -300)) {
    clear(wc)
    return false
  }
  log('failed', url, name)
  fallBack(wc, a, a.httpUrl, code, name || `ERR_${Math.abs(code)}`)
  return true
}

/**
 * an https address whose try had failed is loaded again (the tab comes back, or Reload): a failure brings the notice
 * again. offered: the http address the error page of that try is about; the https one alone does not tell http at port 443
 */
export function httpsFirstAgain(wc: WebContents, httpsUrl: string, offered?: string | null): void {
  const httpUrl = offered && httpsUpgradeOf(offered, true) === httpsUrl ? offered : httpFallbackOf(httpsUrl)
  const host = hostOf(httpsUrl)
  if (!httpUrl || !enabled() || wc.isDestroyed() || !mayUpgradeHost(host) || captiveExempt(wc, host)) return
  watchTab(wc)
  log('again', httpsUrl)
  begin(wc, wc.session, httpUrl, httpsUrl)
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
  // tabs are watched from their first navigation, so a typed address is seen as it starts; contents made before
  // this point (early at launch) are watched too
  app.on('web-contents-created', (_e, wc) => watchTab(wc))
  for (const wc of webContents.getAllWebContents()) if (!wc.isDestroyed()) watchTab(wc)
  // the https site asks for a certificate (security/ClientCerts.ts asks the person); the engine names it host:port
  app.on('select-client-certificate', (_e, wc, at) => {
    const a = wc ? attempts.get(wc) : undefined
    if (!a || hostPort(at.includes('://') ? at : `https://${at}`) !== hostPort(a.httpsUrl)) return
    answered(a)
    a.asked = true
  })
}

/**
 * Continue on the "no secure connection" page (the httpsFirst.continue command, ipc.ts): the site opens over http, at the
 * port of that address, for the rest of the session, and the page then loads the address itself. Only from the very page
 * showing the notice for that address (the sender, checked in main; no other page of the window counts).
 */
export function httpsFirstContinue(sender: WebContents, url: string): boolean {
  const host = /^http:\/\//i.test(url) ? hostOf(url) : ''
  if (!host || sender.isDestroyed() || !isTab(sender)) return false
  let shown: string
  try {
    shown = sender.mainFrame.url || sender.getURL()
  } catch {
    return false
  }
  if (interstitialTarget(shown) !== url) return false
  allowHttp(sender.session, url)
  log('continue', url)
  return true
}

export function registerHttpsFirstCommands(c: Commands): void {
  // httpsFirst.continue is not a command anyone may dispatch: only the notice page itself, through ipc.ts
  /** test runs: what HTTPS-first did */
  if (TEST) c.register('httpsFirst.testLog', () => httpsFirstLog.slice())
  /** test runs: whether a session's request path counts as in place ('ready'), starting or failed */
  if (TEST)
    c.register('httpsFirst.testPathState', (_ctx, p) => (typeof p.partition === 'string' && p.partition ? requestPath(session.fromPartition(p.partition)) : null))
}
