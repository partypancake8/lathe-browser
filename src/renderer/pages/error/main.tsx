// swyr://error?code=&name=&url=: what went wrong in plain words, with Retry and Copy URL. With https=1 it is
// HTTPS-first's "no secure connection" page for an http:// address (main/network/HttpsFirst.ts): Continue to site
// (remembered for the session) or Go back. A certificate error has Advanced, which explains the risk and, where
// Chrome would allow it, offers Proceed to the host (unsafe) until swyr quits (main/security/CertErrors.ts).
import { createRoot } from 'react-dom/client'
import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Copy, RotateCw, ShieldAlert, Unplug } from 'lucide-react'
import '../../common/base.css'
import '../page.css'
import { invoke, startViewSync, useView } from '../../common/store'
import { activeSpace, useSpaceTheme } from '../../common/theme'
import { errorCopy, httpsFirstReason } from './messages'

const params = new URLSearchParams(location.search)
const failedUrl = params.get('url') ?? ''
/** the address as this page shows it: without a user name and password in it (also when it does not parse) */
const shownUrl = failedUrl.replace(/^((?:https?|ftp):[/\\]*)[^/\\?#]*@/i, '$1')
/** the error page of a swyr or extension page */
const ownPage = /^(swyr|chrome-extension):/i.test(failedUrl)
/**
 * the address Retry, Continue and Proceed ask for: an http, https or file address, and nothing else the query may hold (a
 * script address, a swyr or extension page). Main stops the file ones (security/Hardening.ts), so Retry for a file does nothing
 */
const loadable = ((): string | null => {
  try {
    return ['http:', 'https:', 'file:'].includes(new URL(failedUrl).protocol) ? failedUrl : null
  } catch {
    return null
  }
})()
const code = Number(params.get('code') ?? '0')
const name = params.get('name') || `Error ${code}`
const httpsFirst = params.get('https') === '1' && /^http:\/\//i.test(failedUrl)

function hostOf(url: string): string {
  try {
    const u = new URL(url)
    return u.host || u.href
  } catch {
    return url
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname || url
  } catch {
    return url
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const el = document.createElement('textarea')
    el.value = text
    document.body.appendChild(el)
    el.select()
    const ok = document.execCommand('copy')
    el.remove()
    return ok
  }
}

/** HTTPS-first: the site has no working secure connection; the person decides whether to load it over http */
function NotSecurePage(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  useSpaceTheme(space, vs?.systemDark ?? window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [busy, setBusy] = useState(false)
  const host = hostOf(shownUrl)
  useEffect(() => {
    document.title = `${host}: connection is not secure`
  }, [host])
  const go = async (): Promise<void> => {
    setBusy(true)
    await invoke('httpsFirst.continue', { url: failedUrl }).catch(() => undefined)
    if (loadable) location.replace(loadable)
  }
  const back = (): void => {
    if (history.length > 1) history.back()
    else location.replace('swyr://newtab')
  }
  return (
    <div className="flex min-h-full items-center justify-center px-6 py-12" data-https-first>
      <div className="w-full max-w-[520px]">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--select)]">
          <ShieldAlert size={24} strokeWidth={2} />
        </div>
        <h1 className="mb-2 text-[26px] font-bold leading-tight tracking-tight">This site doesn&apos;t offer a secure connection</h1>
        <p className="mb-5 text-[15px] leading-relaxed">
          lathe tried {host} over a secure connection (HTTPS) first, and {httpsFirstReason(code, name)}. If you continue, the page loads
          over plain HTTP: people on your network could see or change what you send and receive there.
        </p>
        <div className="mb-6 rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3">
          <div className="break-all text-[13.5px] font-semibold">{shownUrl}</div>
          <div className="mt-1 font-mono text-[12.5px]">{name}</div>
        </div>
        <div className="flex gap-2">
          <button
            autoFocus
            data-testid="https-first-back"
            className="flex items-center gap-2 rounded-lg bg-[var(--accent)] px-4 py-2 text-[14px] font-semibold text-[var(--content)] hover:brightness-110"
            onClick={back}
          >
            <ArrowLeft size={15} strokeWidth={2.2} /> Go back
          </button>
          <button
            data-testid="https-first-continue"
            disabled={busy}
            className="flex items-center gap-2 rounded-lg bg-[var(--select)] px-4 py-2 text-[14px] font-semibold hover:brightness-95"
            onClick={() => void go()}
          >
            Continue to site
          </button>
        </div>
      </div>
    </div>
  )
}

const isCertError = code <= -200 && code > -300

/** Advanced, on a certificate error: what the risk is, and Proceed where it is allowed */
interface CertInfo {
  overridable: boolean
  reason?: string
  subject?: string
  issuer?: string
  fingerprint?: string
}

function CertAdvanced({ host }: { host: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const [info, setInfo] = useState<CertInfo | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open || info) return
    void invoke('cert.info', { url: failedUrl })
      .then((r) => setInfo(r && typeof r === 'object' ? (r as CertInfo) : { overridable: false }))
      .catch(() => setInfo({ overridable: false }))
  }, [open, info])
  const proceed = async (): Promise<void> => {
    setBusy(true)
    // the certificate this page showed: main accepts Proceed for that one only
    const ok = await invoke('cert.proceed', { url: failedUrl, fingerprint: info?.fingerprint }).catch(() => false)
    if (ok === true && loadable) location.replace(loadable)
    else setBusy(false)
  }
  if (!open) {
    return (
      <button data-testid="cert-advanced" className="mt-4 text-[13px] font-semibold underline" onClick={() => setOpen(true)}>
        Advanced
      </button>
    )
  }
  return (
    <div className="mt-5 rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3 text-[13.5px] leading-relaxed" data-testid="cert-details">
      <p className="mb-2">
        This server could not prove that it is {host}: its security certificate is not trusted by this Mac. This may be caused by a misconfiguration, or by someone
        intercepting your connection to steal passwords, messages or card details.
      </p>
      {info?.fingerprint && (
        <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12.5px]" data-testid="cert-identity">
          <dt className="font-semibold">Issued to</dt>
          <dd className="break-all" data-testid="cert-subject">{info.subject || 'unknown'}</dd>
          <dt className="font-semibold">Issued by</dt>
          <dd className="break-all" data-testid="cert-issuer">{info.issuer || 'unknown'}</dd>
          <dt className="font-semibold">SHA-256</dt>
          <dd className="break-all font-mono" data-testid="cert-fingerprint">{info.fingerprint}</dd>
        </dl>
      )}
      {info === null ? (
        <p>Checking…</p>
      ) : info.overridable ? (
        <button data-testid="cert-proceed" disabled={busy} className="font-semibold text-[var(--danger)] underline" onClick={() => void proceed()}>
          Proceed to {host} (unsafe)
        </button>
      ) : (
        <p data-testid="cert-no-proceed">
          {info.reason === 'httpsOnly'
            ? `You cannot visit ${host} right now because it only accepts secure connections (HSTS). Network errors and attacks are usually temporary, so this page will probably work later.`
            : `You cannot visit ${host} right now because its certificate cannot be accepted at all.`}
        </p>
      )}
    </div>
  )
}

function ErrorPage(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  useSpaceTheme(space, vs?.systemDark ?? window.matchMedia('(prefers-color-scheme: dark)').matches)
  const [copied, setCopied] = useState(false)
  // a swyr or extension page has no site to name
  const host = ownPage ? '' : hostOf(shownUrl)
  const copy = errorCopy(code, /^chrome-extension:/i.test(failedUrl))
  useEffect(() => {
    document.title = host ? `${host} is not available` : 'Page not available'
  }, [host])
  const retry = (): void => {
    // for a swyr or extension page the button names no address: main stops this and loads the one it showed this page for,
    // if it did (main/errorpage/ErrorPage.ts errorPageNavigation)
    if (ownPage) location.replace('swyr://error/reload')
    else if (loadable) location.replace(loadable)
  }
  return (
    <div className="flex min-h-full items-center justify-center px-6 py-12">
      <div className="w-full max-w-[520px]">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--select)]">
          <Unplug size={24} strokeWidth={2} />
        </div>
        <h1 className="mb-2 text-[26px] font-bold leading-tight tracking-tight">{copy.title}</h1>
        <p className="mb-5 text-[15px] leading-relaxed">{copy.detail(host)}</p>
        <div className="mb-6 rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3">
          <div className="break-all text-[13.5px] font-semibold">{shownUrl}</div>
          <div className="mt-1 font-mono text-[12.5px]">{name}</div>
        </div>
        <div className="flex gap-2">
          <button
            autoFocus
            className="flex items-center gap-2 rounded-lg bg-[var(--accent)] px-4 py-2 text-[14px] font-semibold text-[var(--content)] hover:brightness-110"
            onClick={retry}
          >
            <RotateCw size={15} strokeWidth={2.2} /> {code > 0 ? 'Reload' : 'Retry'}
          </button>
          <button
            className="flex items-center gap-2 rounded-lg bg-[var(--select)] px-4 py-2 text-[14px] font-semibold hover:brightness-95"
            onClick={() =>
              void copyText(failedUrl).then((ok) => {
                setCopied(ok)
                if (ok) setTimeout(() => setCopied(false), 1500)
              })
            }
          >
            {copied ? <Check size={15} strokeWidth={2.2} /> : <Copy size={15} strokeWidth={2.2} />} {copied ? 'Copied' : 'Copy URL'}
          </button>
        </div>
        {isCertError && /^https:/i.test(failedUrl) && <CertAdvanced host={hostnameOf(shownUrl)} />}
      </div>
    </div>
  )
}

startViewSync()
createRoot(document.getElementById('root')!).render(httpsFirst ? <NotSecurePage /> : <ErrorPage />)
