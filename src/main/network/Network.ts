// Network: Secure DNS (DNS over HTTPS) from Settings, and the captive portal check.
//
// Secure DNS: settings.secureDns picks Off, Automatic (Chromium's default: DNS over HTTPS when the system's DNS
// provider offers it), one provider only (Cloudflare, Google, Quad9) or a custom https template only. It is applied
// with app.configureHostResolver at start and whenever the setting changes (reset included); it covers every profile.
//
// Captive portal: on a network change (the Mac comes back online, wakes from sleep) or when a page fails to load in
// a way a sign-in page causes, swyr fetches a plain-http check page. The expected "Success" means the network is
// open; a redirect, another page or status 511 means a sign-in page stands in the way. The sidebar then shows a quiet
// "Sign in to network" row that opens the sign-in page in an ordinary tab. swyr never opens a pop-up or a small
// window for it. Test runs probe only a local server they name, never the internet.
// HTTPS-first: the check page's own host stays on http. The sign-in page the check was sent to is not exempt by
// itself (any answer can name any site): only in the tab opened from the Sign in row, and only while the portal is
// there and the network is the same, may its failed https attempt load the http page without the notice; a site
// whose https works is loaded over https even there. The http exemption that follows such a fallback lasts only for
// the sign-in: it ends when the host loads over https in that tab, when the tab goes to another site, or when the
// check finds the network open.
//
// Coming back: when the Mac wakes (and once more some seconds later) or comes back online, tabs left on swyr's error page by a network failure load the
// failed address again (as their Retry button does), and the listeners added with onNetworkBack run (interrupted
// downloads resume). Certificate errors and other failures stay on their error page.
import { app, net, powerMonitor, webContents, type ConfigureHostResolverOptions, type WebContents } from 'electron'
import { classify } from '../security/IpcGuard'
import { isErrorPageUrl, retryCutOff } from '../errorpage/ErrorPage'
import type { CaptivePortalRuntime, SecureDnsChoice, Settings } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { Commands } from '../commands/Commands'
import { openTabAt } from '../commands/builtins'
import { runAsGesture } from '../security/UserGesture'

// ----- Secure DNS

export const SECURE_DNS_CHOICES: readonly SecureDnsChoice[] = ['off', 'automatic', 'cloudflare', 'google', 'quad9', 'custom']

/** the DNS-over-HTTPS templates of the providers on offer (as in Chrome's list) */
export const DOH_PROVIDERS: Record<'cloudflare' | 'google' | 'quad9', { name: string; template: string }> = {
  cloudflare: { name: 'Cloudflare (1.1.1.1)', template: 'https://chrome.cloudflare-dns.com/dns-query' },
  google: { name: 'Google (Public DNS)', template: 'https://dns.google/dns-query{?dns}' },
  quad9: { name: 'Quad9 (9.9.9.9)', template: 'https://dns.quad9.net/dns-query' }
}

export const isSecureDnsChoice = (v: unknown): v is SecureDnsChoice => typeof v === 'string' && (SECURE_DNS_CHOICES as readonly string[]).includes(v)

/**
 * why a custom DNS-over-HTTPS template is refused, or null when it is good: an https URL (RFC 8484) with a host, no
 * user name or password and no # part, whose only variable is {?dns} at its end (with no ? part of its own). An
 * address on this machine or the local network is allowed (a resolver run locally). The Settings page shows the
 * same reasons next to the field (settings/main.tsx dohProblem).
 */
export function dohTemplateProblem(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : ''
  if (!t) return 'Enter an https address, like https://dns.example/dns-query.'
  if (t.length > 2048) return 'This address is too long.'
  if (/\s/.test(t)) return 'An address has no spaces.'
  const dns = t.endsWith('{?dns}')
  const base = dns ? t.slice(0, -'{?dns}'.length) : t
  if (/[{}]/.test(base)) return 'The only variable allowed is {?dns}, at the end.'
  let u: URL
  try {
    u = new URL(base)
  } catch {
    return 'This is not a web address. Use one like https://dns.example/dns-query.'
  }
  if (u.protocol !== 'https:') return 'Use an https address: DNS over HTTPS needs https.'
  if (!u.hostname) return 'The address needs a server name.'
  if (u.username || u.password) return 'Leave out the user name and password.'
  if (u.hash || base.includes('#')) return 'Leave out the # part.'
  if (dns && (u.search || base.includes('?'))) return 'With {?dns}, leave out the ? part.'
  return null
}

/** a custom DNS-over-HTTPS template as dohTemplateProblem allows it (trimmed); null when refused */
export function cleanDohTemplate(v: unknown): string | null {
  return dohTemplateProblem(v) === null ? (v as string).trim() : null
}

/** what app.configureHostResolver gets for the settings; null leaves Chromium's default alone (never set) */
export function dnsConfigFor(s: Pick<Settings, 'secureDns' | 'secureDnsTemplate'>): ConfigureHostResolverOptions | null {
  const choice = s.secureDns
  if (!choice) return null
  if (choice === 'off') return { secureDnsMode: 'off' }
  if (choice === 'custom') {
    const template = cleanDohTemplate(s.secureDnsTemplate)
    return template ? { secureDnsMode: 'secure', secureDnsServers: [template] } : { secureDnsMode: 'automatic' }
  }
  if (choice === 'automatic') return { secureDnsMode: 'automatic' }
  return { secureDnsMode: 'secure', secureDnsServers: [DOH_PROVIDERS[choice].template] }
}

// ----- Captive portal

/** Apple's check page: a plain-http page whose body says Success when nothing stands in the way */
export const CAPTIVE_PROBE_URL = 'http://captive.apple.com/hotspot-detect.html'
const PROBE_TIMEOUT_MS = 6000
/** a failed page load probes at most this often */
const FAIL_PROBE_GAP_MS = 60_000
/** while a sign-in page stands in the way, look again this often (it goes away once signed in) */
const RECHECK_MS = testLooks() || 20_000
/** how often it is asked whether the Mac is online */
const ONLINE_POLL_MS = testLooks() || 15_000
/** test runs only: how often to look in place of both; 0, for the times above, unless the switch is a number over 0 */
function testLooks(): number {
  return process.env.SWYR_TEST === '1' && Number(process.env.SWYR_TEST_NETWORK_LOOKS_MS) > 0 ? Number(process.env.SWYR_TEST_NETWORK_LOOKS_MS) : 0
}
/**
 * the second try after a wake comes with the first look at the network at least this long after it that finds the Mac
 * online; a look that finds it online again after one that found it offline brings it sooner
 */
const WAKE_AGAIN_MS = 5000

/** net error codes a network sign-in page causes: DNS answers that go nowhere, cut connections, bad certificates */
const PORTAL_ERRORS = new Set([
  -7, // TIMED_OUT
  -21, // NETWORK_CHANGED
  -100, // CONNECTION_CLOSED
  -101, // CONNECTION_RESET
  -102, // CONNECTION_REFUSED
  -105, // NAME_NOT_RESOLVED
  -106, // INTERNET_DISCONNECTED
  -109, // ADDRESS_UNREACHABLE
  -118, // CONNECTION_TIMED_OUT
  -137, // NAME_RESOLUTION_FAILED
  -200, // CERT_COMMON_NAME_INVALID
  -201, // CERT_DATE_INVALID
  -202 // CERT_AUTHORITY_INVALID
])
export const isPortalError = (code: number): boolean => PORTAL_ERRORS.has(code)

/** net error codes that a working network fixes: the error page loads its address again when the network is back */
const NETWORK_ERRORS = new Set([
  -7, // TIMED_OUT
  -15, // SOCKET_NOT_CONNECTED
  -21, // NETWORK_CHANGED
  -100, // CONNECTION_CLOSED
  -101, // CONNECTION_RESET
  -102, // CONNECTION_REFUSED
  -103, // CONNECTION_ABORTED
  -104, // CONNECTION_FAILED
  -105, // NAME_NOT_RESOLVED
  -106, // INTERNET_DISCONNECTED
  -109, // ADDRESS_UNREACHABLE
  -118, // CONNECTION_TIMED_OUT
  -137, // NAME_RESOLUTION_FAILED
  -324 // EMPTY_RESPONSE
])
export const isNetworkError = (code: number): boolean => NETWORK_ERRORS.has(code)

/** the address a network error page should load again, or null (not an error page, another kind of failure) */
export function retryTarget(errorPageUrl: string): string | null {
  if (!isErrorPageUrl(errorPageUrl)) return null
  try {
    const q = new URL(errorPageUrl).searchParams
    const failed = q.get('url') ?? ''
    // HTTPS-first's "no secure connection" page waits for the person, network or not
    if (q.get('https') === '1') return null
    return isNetworkError(Number(q.get('code'))) && /^https?:\/\//i.test(failed) ? failed : null
  } catch {
    return null
  }
}

const backListeners: Array<(reason: string) => void> = []
/** run fn whenever the Mac wakes (and once more some seconds later) or comes back online */
export function onNetworkBack(fn: (reason: string) => void): void {
  backListeners.push(fn)
}

/** tabs on a network error page load their address again; returns how many */
function reloadErrorTabs(): number {
  let n = 0
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue
    const target = retryTarget(wc.getURL())
    // only swyr's error page in a tab (the internal page there), never anything else
    if (!target || classify(wc)?.role !== 'internalPage') continue
    n++
    // a try over https that the network cut off is made again over https
    if (retryCutOff(wc, false)) continue
    // as the page's own Retry: the error page's entry is replaced, not added to
    void runAsGesture(wc, `location.replace(${JSON.stringify(target)})`).catch(() => undefined)
  }
  return n
}

export type ProbeAnswer = { status: number; location?: string; body?: string } | null

/**
 * what one answer of the check page means: 'open', a sign-in page (its address) or 'unknown' (no answer, or one that is
 * neither: an error of the check page's own server says nothing about the network)
 */
export function readProbe(probeUrl: string, a: ProbeAnswer): 'open' | 'unknown' | { url: string } {
  if (!a) return 'unknown'
  if (a.status >= 300 && a.status < 400) {
    let url = probeUrl
    try {
      const to = new URL(a.location ?? '', probeUrl)
      if (to.protocol === 'http:' || to.protocol === 'https:') url = to.toString()
    } catch {
      /* a broken Location: open the check page itself, the portal answers it */
    }
    return { url }
  }
  // 511 is the status for "this network wants you to sign in"
  if (a.status !== 200 && a.status !== 511) return 'unknown'
  if (a.status === 200 && /\bSuccess\b/.test(a.body ?? '')) return 'open'
  return { url: probeUrl }
}

function fetchProbe(url: string): Promise<ProbeAnswer> {
  return new Promise((resolve) => {
    let done = false
    const finish = (a: ProbeAnswer): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(a)
    }
    let req: Electron.ClientRequest
    try {
      req = net.request({ url, method: 'GET', redirect: 'manual', useSessionCookies: false, cache: 'no-store' })
    } catch {
      return resolve(null)
    }
    const timer = setTimeout(() => {
      req.abort()
      finish(null)
    }, PROBE_TIMEOUT_MS)
    req.setHeader('Cache-Control', 'no-cache')
    req.on('redirect', (status, _method, redirectUrl) => {
      req.abort()
      finish({ status, location: redirectUrl })
    })
    req.on('response', (res) => {
      let body = ''
      res.on('data', (chunk) => {
        if (body.length < 65536) body += chunk.toString('utf8')
      })
      res.on('end', () => finish({ status: res.statusCode, body }))
      res.on('error', () => finish(null))
    })
    req.on('error', () => finish(null))
    req.end()
  })
}

interface NetworkState {
  core: Core
  notify: () => void
  portal: CaptivePortalRuntime | null
  /** the portal the person dismissed: not shown again until the network changes */
  dismissed: string | null
  /** the check page swyr asks (tests name a local one) */
  probeUrl: string | null
  /** when a failed page load last probed (those are spaced out; network changes always probe) */
  lastFailProbe: number
  running: Promise<string> | null
  recheck: NodeJS.Timeout | null
  appliedDns: ConfigureHostResolverOptions | null
  dnsKey: string
  /** the tab the person opened from the Sign in row, and the sign-in page's host */
  signIn: { wc: WebContents; host: string; fellBack: boolean } | null
}

let N: NetworkState | null = null

const hostnameOf = (url: string | null | undefined): string => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : ''
  } catch {
    return ''
  }
}

/** the sign-in tab, while the portal it was opened for is still there */
function signInFor(wc: WebContents | null | undefined, host: string): NonNullable<NetworkState['signIn']> | null {
  const s = N?.signIn
  if (!s || !wc || s.wc !== wc || wc.isDestroyed() || !N?.portal || hostOfPortal() !== s.host) return null
  return host.toLowerCase() === s.host ? s : null
}

const hostOfPortal = (): string => hostnameOf(N?.portal?.url)

/**
 * whether HTTPS-first leaves an http address of this host alone in this tab: the network sign-in check's own host,
 * and the sign-in page in the tab opened from the Sign in row once its https attempt failed there (NET-05)
 */
export function captiveExempt(wc: WebContents | null | undefined, host: string): boolean {
  const h = host.toLowerCase()
  if (h && h === hostnameOf(N?.probeUrl ?? CAPTIVE_PROBE_URL)) return true
  return Boolean(signInFor(wc, h)?.fellBack)
}

/**
 * an https attempt failed: true when it is the sign-in page in the tab opened from the Sign in row, which then loads
 * the http page without the notice (a portal's sign-in page is often plain http with no certificate)
 */
export function captiveFallBack(wc: WebContents | null | undefined, host: string): boolean {
  const s = signInFor(wc, host)
  if (!s) return false
  s.fellBack = true
  return true
}

export function captiveRuntime(): CaptivePortalRuntime | null {
  return N && N.portal && N.portal.url !== N.dismissed ? { ...N.portal } : null
}

/** while a sign-in page stands in the way, the check runs again after RECHECK_MS */
function armRecheck(): void {
  if (!N) return
  if (N.recheck) clearTimeout(N.recheck)
  N.recheck = null
  if (!N.portal) return
  N.recheck = setTimeout(() => void probe('recheck'), RECHECK_MS)
  N.recheck.unref?.()
}

function setPortal(found: CaptivePortalRuntime | null): void {
  if (!N) return
  const before = JSON.stringify(captiveRuntime())
  N.portal = found
  if (!found) {
    N.dismissed = null
    N.signIn = null
  }
  armRecheck()
  if (JSON.stringify(captiveRuntime()) !== before) N.notify()
}

/** run the check now: 'open', 'portal', 'unknown' (see readProbe) or 'off' (no check page, as in tests that name none) */
export function probe(_reason: string): Promise<string> {
  if (!N || !N.probeUrl) return Promise.resolve('off')
  if (N.running) return N.running
  const url = N.probeUrl
  N.running = fetchProbe(url)
    .then((a) => {
      const r = readProbe(url, a)
      if (r === 'unknown') {
        armRecheck()
        return 'unknown'
      }
      if (r === 'open') {
        setPortal(null)
        return 'open'
      }
      setPortal({ url: r.url, detectedAt: Date.now() })
      return 'portal'
    })
    .finally(() => {
      if (N) N.running = null
    })
  return N.running
}

function networkChanged(reason: string): void {
  if (!N) return
  N.dismissed = null
  N.signIn = null
  networkBack(reason)
}

function networkBack(reason: string): void {
  void probe(reason)
  reloadErrorTabs()
  for (const fn of backListeners) {
    try {
      fn(reason)
    } catch (err) {
      console.error('[swyr] network back', err)
    }
  }
}

function watchLoads(wc: WebContents): void {
  wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    if (!N || !isMainFrame || !isPortalError(code) || !/^https?:/i.test(url)) return
    if (Date.now() - N.lastFailProbe < FAIL_PROBE_GAP_MS) return
    N.lastFailProbe = Date.now()
    void probe('load-failed')
  })
}

function applyDns(): void {
  if (!N) return
  const s = N.core.store.state.settings
  const key = JSON.stringify([s.secureDns ?? null, s.secureDns === 'custom' ? (s.secureDnsTemplate ?? null) : null])
  if (key === N.dnsKey) return
  N.dnsKey = key
  // never set: Chromium's default stays; once set, going back to unset (a reset) is Automatic, the default
  const config = dnsConfigFor(s) ?? (N.appliedDns ? { secureDnsMode: 'automatic' as const } : null)
  if (!config) return
  try {
    app.configureHostResolver(config)
    N.appliedDns = config
  } catch (err) {
    console.error('[swyr] secure DNS', err)
  }
}

/** start Secure DNS and the captive portal check (once, after app ready); notify: the platform state changed */
export function startNetwork(core: Core, notify: () => void): void {
  if (N) return
  const testProbe = process.env.SWYR_TEST === '1' ? process.env.SWYR_CAPTIVE_PROBE_URL || null : null
  N = {
    core,
    notify,
    portal: null,
    dismissed: null,
    probeUrl: core.test ? testProbe : CAPTIVE_PROBE_URL,
    lastFailProbe: 0,
    running: null,
    recheck: null,
    appliedDns: null,
    dnsKey: '',
    signIn: null
  }
  applyDns()
  core.store.onChange(() => applyDns())
  app.on('web-contents-created', (_e, wc) => watchLoads(wc))
  // a wake comes before Wi-Fi is back, and Wi-Fi can be back before the next look below: what the wake started is then
  // tried once more, without ending a sign-in begun since
  let woke = 0
  powerMonitor.on('resume', () => {
    networkChanged('resume')
    woke = Date.now()
  })
  let online = net.isOnline()
  const poll = setInterval(() => {
    const now = net.isOnline()
    if (now && !online) {
      woke = 0
      networkChanged('online')
    } else if (now && woke && Date.now() - woke >= WAKE_AGAIN_MS) {
      woke = 0
      networkBack('woke')
    }
    // no network, so no sign-in page of one
    if (!now && N?.portal) setPortal(null)
    online = now
  }, ONLINE_POLL_MS)
  poll.unref?.()
  // the network swyr starts on
  if (N.probeUrl) setTimeout(() => void probe('start'), core.test ? 0 : 4000).unref?.()
}

export function registerNetworkCommands(c: Commands): void {
  /** run the captive portal check now; tests may name the check page (a local server) */
  c.register('network.captiveCheck', ({ core }, p) => {
    if (!N) return 'off'
    if (core.test && typeof p.probeUrl === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(p.probeUrl)) N.probeUrl = p.probeUrl
    if (p.networkChanged === true) {
      networkChanged('changed')
      return N.running ?? 'off'
    }
    return probe('command')
  })
  /** open the network sign-in page in an ordinary tab of this window */
  c.register('network.captiveSignIn', ({ core, w }) => {
    const portal = N?.portal
    if (!portal || !w) return null
    // the tab is noted below, before anything can have answered its load: only that tab may skip the notice for the page
    const id = openTabAt(core, w, portal.url)
    const wc = w.tabs.get(id)?.webContents
    if (!N || !wc || wc.isDestroyed()) return id
    N.signIn = { wc, host: hostnameOf(portal.url), fellBack: false }
    wc.once('destroyed', () => {
      if (N?.signIn?.wc === wc) N.signIn = null
    })
    // the http exemption lasts for the sign-in only: a page of the sign-in host loaded over https in this tab (its
    // https works now) or a page of another site ends it; the portal check finding the network open ends the whole
    // sign-in (setPortal). Error pages commit no navigation here, so a failed attempt changes nothing.
    wc.on('did-navigate', (_e, url) => {
      const s = N?.signIn
      if (!s || s.wc !== wc || !s.fellBack) return
      let u: URL
      try {
        u = new URL(url)
      } catch {
        return
      }
      if (u.hostname.toLowerCase() !== s.host || u.protocol === 'https:') s.fellBack = false
    })
    N.dismissed = portal.url
    N.notify()
    return id
  })
  c.register('network.captiveDismiss', () => {
    if (!N?.portal) return false
    N.dismissed = N.portal.url
    N.notify()
    return true
  })
  /** what Secure DNS is set to and what the host resolver was last given (null: Chromium's default, never changed) */
  c.register('network.dnsState', ({ core }) => ({ choice: core.store.state.settings.secureDns ?? 'automatic', applied: N?.appliedDns ?? null }))
}
