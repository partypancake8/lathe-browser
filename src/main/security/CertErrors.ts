// Certificate errors, as Chrome handles them: a page whose certificate is not valid shows swyr://error, and behind
// Advanced the person may go on anyway. Only a short list of errors can be passed (an unknown or new error never can),
// never on a host that is HTTPS-only (HSTS, preloaded or learned), and only from the error page itself, for the very
// certificate that page is about. The exception lasts until swyr quits and holds for that profile (a private window has
// its own), for that host and port, and for that certificate (a different bad certificate asks again).
import crypto from 'node:crypto'
import { app, net, type Certificate, type Session, type WebContents } from 'electron'
import type { Commands } from '../commands/Commands'
import { failedUrlOf } from '../errorpage/ErrorPage'

/** the certificate errors a person may pass, as in Chrome; every other error (and any future one) never */
export const PASSABLE_CERT_ERRORS: ReadonlySet<string> = new Set([
  'net::ERR_CERT_AUTHORITY_INVALID',
  'net::ERR_CERT_COMMON_NAME_INVALID',
  'net::ERR_CERT_DATE_INVALID',
  'net::ERR_CERT_WEAK_KEY',
  'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM',
  'net::ERR_CERT_NON_UNIQUE_NAME',
  'net::ERR_CERT_NO_REVOCATION_MECHANISM',
  'net::ERR_CERT_UNABLE_TO_CHECK_REVOCATION'
])

/** what the error page of one tab is about: the main-frame load that failed, and the certificate it was shown */
export interface CertFailure {
  url: string
  /** host:port */
  site: string
  error: string
  fingerprint: string
  subject: string
  issuer: string
  validStart: number
  validExpiry: number
}

/** per tab: the last main-frame certificate failure (subresource errors never land here) */
const failures = new WeakMap<WebContents, CertFailure>()
/** the certificates the person chose to accept, per host:port, per session (memory only: gone when swyr quits, a private window's when it closes) */
const accepted = new WeakMap<Session, Map<string, Set<string>>>()

/** host:port of an https (or wss) address, the port always written out; '' for anything else */
export function siteOf(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return ''
    return `${u.hostname.toLowerCase()}:${u.port || '443'}`
  } catch {
    return ''
  }
}

/** SHA-256 of the certificate's DER bytes, as colon-separated hex (what Chrome's certificate viewer shows) */
export function sha256Of(cert: Certificate): string {
  const b64 = cert.data.replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '')
  const hex = crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex').toUpperCase()
  return hex.match(/../g)!.join(':')
}

function acceptedOf(ses: Session): Map<string, Set<string>> {
  let x = accepted.get(ses)
  if (!x) accepted.set(ses, (x = new Map()))
  return x
}

/** a deleted profile (an import can bring its session back) or a closed private window: the certificates accepted there are forgotten */
export function forgetCertExceptions(ses: Session): void {
  accepted.delete(ses)
}

/** whether the person let this session load the address's host and port despite a certificate error */
export function certificateExceptionFor(ses: Session | undefined | null, url: string): boolean {
  const site = siteOf(url)
  return Boolean(ses && site && accepted.get(ses)?.get(site)?.size)
}

/**
 * whether Chromium treats a host as HTTPS-only (HSTS, from its preload list or learned from the site). The probe asks
 * for http://host:1/: Chromium upgrades an HTTPS-only host to https:// with an internal redirect before anything else,
 * and refuses port 1 for every other host (ERR_UNSAFE_PORT) before connecting, so nothing ever leaves the machine.
 * Only that refusal means "not HTTPS-only"; anything else (another error, a timeout, an answer) counts as HTTPS-only.
 */
export function isHttpsOnlyHost(ses: Session, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    let req: Electron.ClientRequest | null = null
    const finish = (httpsOnly: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        req?.abort()
      } catch {
        /* already over */
      }
      resolve(httpsOnly)
    }
    const timer = setTimeout(() => finish(true), 4000)
    try {
      // DNS names (letters, digits, "-", "_", punycode "xn--" labels) and bracketed IPv6 literals; anything else counts
      // as HTTPS-only
      if (!/^[a-z0-9._-]+$|^\[[0-9a-f:.]+\]$/i.test(host)) return finish(true)
      req = net.request({ url: `http://${host}:1/`, session: ses, redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store' })
      // the upgrade to https:// (no other redirect can come: port 1 is never connected to)
      req.on('redirect', () => finish(true))
      req.on('response', () => finish(true))
      req.on('error', (err) => finish(!/ERR_UNSAFE_PORT/.test(err.message)))
      req.on('abort', () => finish(true))
      req.end()
    } catch {
      finish(true)
    }
  })
}

export type CertVerdict = { overridable: true } | { overridable: false; reason: 'error' | 'httpsOnly' | 'unknown' }

async function verdictFor(ses: Session, f: CertFailure): Promise<CertVerdict> {
  if (!PASSABLE_CERT_ERRORS.has(f.error)) return { overridable: false, reason: 'error' }
  const host = f.site.replace(/:\d+$/, '')
  if (await isHttpsOnlyHost(ses, host)) return { overridable: false, reason: 'httpsOnly' }
  return { overridable: true }
}

/** the failure an error page shows: only when the page is the error page of that tab, for exactly that address */
function failureShownBy(page: WebContents, url: string): CertFailure | null {
  if (page.isDestroyed() || !url || failedUrlOf(page.getURL()) !== url) return null
  const f = failures.get(page)
  return f && f.url === url ? f : null
}

let installed = false

/** start watching certificate errors (once, at launch) */
export function installCertErrors(): void {
  if (installed) return
  installed = true
  app.on('certificate-error', (event, wc, url, error, certificate, callback, isMainFrame) => {
    const site = siteOf(url)
    if (!site || !wc || wc.isDestroyed()) return
    const fingerprint = sha256Of(certificate)
    if (isMainFrame) {
      failures.set(wc, {
        url,
        site,
        error,
        fingerprint,
        subject: certificate.subjectName,
        issuer: certificate.issuerName,
        validStart: certificate.validStart,
        validExpiry: certificate.validExpiry
      })
    }
    if (!PASSABLE_CERT_ERRORS.has(error)) return
    if (!accepted.get(wc.session)?.get(site)?.has(fingerprint)) return
    event.preventDefault()
    callback(true)
  })
}

/** test support: what a tab's error page is about */
export function certFailureOf(wc: WebContents): CertFailure | undefined {
  return failures.get(wc)
}

/**
 * the error page asks what it may show for the address it is about: the certificate (subject, issuer, SHA-256) and
 * whether Proceed is offered. Only the error page itself, for its own address, gets an answer.
 */
export async function certInfoForPage(page: WebContents, url: string): Promise<(CertVerdict & Partial<Pick<CertFailure, 'subject' | 'issuer' | 'fingerprint' | 'validStart' | 'validExpiry'>>) | { overridable: false; reason: 'unknown' }> {
  const f = failureShownBy(page, url)
  if (!f) return { overridable: false, reason: 'unknown' }
  const v = await verdictFor(page.session, f)
  return { ...v, subject: f.subject, issuer: f.issuer, fingerprint: f.fingerprint, validStart: f.validStart, validExpiry: f.validExpiry }
}

/**
 * "Proceed to <host> (unsafe)" on the error page: only the error page itself, only for the address it is about, only
 * for the certificate it showed (its fingerprint), only for an error that may be passed on a host that is not
 * HTTPS-only. The page then loads the address itself.
 */
export async function certProceedFromPage(page: WebContents, url: string, fingerprint: unknown): Promise<boolean> {
  const f = failureShownBy(page, url)
  if (!f || typeof fingerprint !== 'string' || fingerprint !== f.fingerprint) return false
  const v = await verdictFor(page.session, f)
  if (!v.overridable || failureShownBy(page, url) !== f) return false
  const list = acceptedOf(page.session)
  list.set(f.site, new Set([...(list.get(f.site) ?? []), f.fingerprint]))
  return true
}

export function registerCertCommands(c: Commands): void {
  // the error page's own requests are answered in ipc.ts (they need the page that asks); from anywhere else, nothing
  c.register('cert.info', () => ({ overridable: false, reason: 'unknown' }))
  c.register('cert.proceed', () => false)
  /** Site Settings and the "Not secure" mark: warnings on again for the active site (open pages keep their connection) */
  c.register('cert.revoke', ({ core, w }, p) => {
    const wc = w?.activeContents()
    const url = typeof p.url === 'string' ? p.url : (wc?.getURL() ?? '')
    const site = siteOf(url)
    if (!wc || !site) return false
    const had = accepted.get(wc.session)?.delete(site) ?? false
    if (had) void wc.session.closeAllConnections().catch(() => undefined)
    for (const win of core.windows) win.tabs.refreshCertMarks()
    core.scheduleBroadcast()
    return had
  })
}
