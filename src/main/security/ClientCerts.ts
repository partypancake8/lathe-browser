// Client certificates (TLS client authentication): intranets, school and government sites, smart cards.
//
// When a site asks for a certificate, Chromium lists the identities the macOS keychain offers for it (smart card and
// token certificates included, through the keychain) and Electron emits select-client-certificate. Left alone,
// Electron sends the first one without asking. swyr asks instead, as Chrome does: a native sheet on the tab's window
// names the host that asks and the site the tab shows, lists each certificate (who it is for, who issued it, when it
// expires) and has Cancel, which sends none; Cancel is also what Enter, Space and Escape answer. The answer is kept
// for that host for the rest of the session (per profile session, so a private window asks again); a Cancel is not
// kept, so the next visit asks again. Only a web page in a tab is answered, and only for the site the tab shows or is
// navigating to: a request for another site (a frame or a sub-resource of another site) gets no certificate. A
// background tab's request waits until the person goes to that tab; the sheet never appears over another tab.
import { app, dialog, type BaseWindow, type Certificate, type Session, type WebContents } from 'electron'
import { addressParts } from '@shared/address'
import { classify } from './IpcGuard'
import { originOf as pageOrigin } from '../sitesettings/SiteSettings'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { whilePanel } from '../windows/NativePanels'

/** the native sheet's options (test runs record them instead of showing the sheet) */
export interface ClientCertSheet {
  buttons: string[]
  defaultId: number
  cancelId: number
  message: string
  detail: string
}

export interface ClientCertChoice {
  host: string
  certificates: number
  /** asked (the person chose or cancelled), remembered (this host's earlier answer), refused (not a tab, another site, no list) */
  how: 'asked' | 'remembered' | 'refused'
  picked: boolean
  labels: string[]
  why?: string
  /** the sheet that asked */
  sheet?: ClientCertSheet
}

/** test runs (SWYR_TEST=1) never show the sheet: each question takes the next answer (an index, or null for Cancel) */
export const clientCertTest = {
  answers: [] as Array<number | null>,
  log: [] as ClientCertChoice[]
}

const TEST = process.env.SWYR_TEST === '1'
/** per profile session: host (with port) to the fingerprint chosen for it */
const remembered = new WeakMap<Session, Map<string, string>>()
/** the main-frame address each tab is navigating to, until it commits */
const navigating = new WeakMap<WebContents, string>()
/** requests from background tabs, waiting for their tab to come to the front */
const waiting: Array<{ wc: WebContents; w: SwyrWindow; go: () => void; drop: () => void }> = []
const watchedStores = new WeakSet<object>()
let installed = false

const hidden = (c: number): boolean => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
const clean = (s: unknown, max = 80): string => {
  const t = [...String(s ?? '')]
    .filter((ch) => !hidden(ch.codePointAt(0) ?? 0))
    .join('')
    .trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

/** how a certificate is named on the sheet: who it is for, who issued it, when it expires */
export function certificateLabel(c: Pick<Certificate, 'subjectName' | 'issuerName' | 'validExpiry'> & { subject?: { commonName?: string }; issuer?: { commonName?: string } }): string {
  const who = clean(c.subject?.commonName) || clean(c.subjectName) || 'Unnamed certificate'
  const by = clean(c.issuer?.commonName) || clean(c.issuerName)
  const until = typeof c.validExpiry === 'number' && c.validExpiry > 0 ? new Date(c.validExpiry * 1000).toISOString().slice(0, 10) : ''
  return [who, by && `issued by ${by}`, until && `expires ${until}`].filter(Boolean).join(', ')
}

/** a deleted profile: the certificates chosen there are forgotten (an import can bring its session back) */
export function forgetClientCertificates(ses: Session): void {
  remembered.delete(ses)
}

/** an https or wss origin, the only ones a certificate is sent to */
function originOf(url: string): string | null {
  const o = pageOrigin(url)
  return /^(https|wss):\/\//.test(o) ? o : null
}

/** the registrable site of an address (no scheme, no port), or '' */
function siteOf(url: string): string {
  const parts = addressParts(url.replace(/^wss:/i, 'https:'))
  return parts ? parts.site.replace(/:\d+$/, '').toLowerCase() : ''
}

/** the tab is in front in its window: the selected tab, or a pane of the split on screen */
function inFront(w: SwyrWindow, wc: WebContents): boolean {
  if (w.closed || wc.isDestroyed()) return false
  const id = w.tabs.idOf(wc)
  return Boolean(id) && (w.focusedItemId() === id || w.activeItemId === id || w.tabs.visible().includes(id as string))
}

/**
 * a request that waited for its tab, at the moment its sheet would appear: the address the tab showed (or was on its
 * way to) when the request came, and the addresses the tab has now (the document it shows, the address it lists, the
 * navigation under way). A tab none of whose addresses is on that origin any more has gone to another site meanwhile:
 * the request is answered with no certificate and no sheet.
 */
export function tabMovedSinceRequest(thenUrl: string, nowUrls: string[]): boolean {
  const then = pageOrigin(thenUrl)
  return !then || !nowUrls.some((u) => u && pageOrigin(u) === then)
}

/** the addresses a tab has now: the document it shows, the address it lists, the main-frame navigation under way */
function tabAddresses(wc: WebContents): string[] {
  if (wc.isDestroyed()) return []
  const committed = ((): string => {
    try {
      return wc.mainFrame.url
    } catch {
      return ''
    }
  })()
  return [committed, wc.getURL(), navigating.get(wc) ?? '']
}

/** the sheet for a host: Cancel is the default answer and the Escape answer */
export function certificateSheet(host: string, tabSite: string, labels: string[]): ClientCertSheet {
  return {
    buttons: [...labels, 'Cancel'],
    defaultId: labels.length,
    cancelId: labels.length,
    message: 'Choose a certificate',
    detail: `${host} asks for a certificate to identify you, from the tab showing ${tabSite}. Cancel sends none.`
  }
}

async function ask(win: BaseWindow, sheet: ClientCertSheet, count: number): Promise<number | null> {
  if (TEST) {
    const a = clientCertTest.answers.shift()
    return typeof a === 'number' && a >= 0 && a < count ? a : null
  }
  const { response } = await whilePanel(win, dialog.showMessageBox(win as Electron.BrowserWindow, { type: 'question', noLink: true, ...sheet }))
  return response >= 0 && response < count ? response : null
}

/** the tabs changed: requests whose tab came to the front are asked now */
function runWaiting(): void {
  for (const item of [...waiting]) {
    if (item.wc.isDestroyed() || item.w.closed) {
      waiting.splice(waiting.indexOf(item), 1)
      item.drop()
    } else if (inFront(item.w, item.wc)) {
      waiting.splice(waiting.indexOf(item), 1)
      item.go()
    }
  }
}

/** hold a background tab's request until that tab is in front (or answer none once it closes) */
function waitForTab(w: SwyrWindow, wc: WebContents, go: () => void, drop: () => void): void {
  waiting.push({ wc, w, go, drop })
  const store = w.core.store
  if (!watchedStores.has(store)) {
    watchedStores.add(store)
    store.onChange(() => runWaiting())
  }
  wc.once('destroyed', () => runWaiting())
}

function watchNavigation(wc: WebContents): void {
  wc.on('did-start-navigation', (d) => {
    if (d.isMainFrame && !d.isSameDocument) navigating.set(wc, d.url)
  })
  wc.on('did-redirect-navigation', (d) => {
    if (d.isMainFrame) navigating.set(wc, d.url)
  })
  wc.on('did-navigate', () => navigating.delete(wc))
  wc.on('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame) navigating.delete(wc)
  })
}

/** answer select-client-certificate for every session (once, at start) */
export function installClientCertificates(): void {
  if (installed) return
  installed = true
  app.on('web-contents-created', (_e, wc) => watchNavigation(wc))
  app.on('select-client-certificate', (event, contents: WebContents | null, url: string, list: Certificate[], callback: (c?: Certificate) => void) => {
    // never Electron's default (the first certificate, silently)
    event.preventDefault()
    const certs = Array.isArray(list) ? list.filter((c) => c && typeof c.fingerprint === 'string') : []
    const origin = originOf(url)
    const host = origin ? new URL(origin).host : clean(url, 120)
    const labels = certs.map(certificateLabel)
    const record = (c: Omit<ClientCertChoice, 'host' | 'certificates' | 'labels'>): void => {
      if (TEST) clientCertTest.log.push({ host, certificates: certs.length, labels, ...c })
    }
    let answered = false
    const answer = (c?: Certificate): void => {
      if (answered) return
      answered = true
      callback(c)
    }
    try {
      const s = contents && !contents.isDestroyed() ? classify(contents) : null
      const w = s && s.role === 'webPage' && s.w && !s.w.closed && !s.w.win.isDestroyed() ? s.w : null
      // the site the tab shows, or the one its main frame is on its way to (the request of that navigation comes
      // before it commits)
      const shown = contents && !contents.isDestroyed() ? contents.getURL() : ''
      const going = contents ? (navigating.get(contents) ?? '') : ''
      const site = siteOf(url)
      const tabSite = siteOf(going) === site && site ? site : siteOf(shown)
      const why = !w ? 'not a tab' : !origin ? 'origin' : !certs.length ? 'no certificates' : !site || site !== tabSite ? 'another site' : ''
      if (why) {
        record({ how: 'refused', picked: false, why })
        return answer()
      }
      const ses = contents!.session
      let mine = remembered.get(ses)
      if (!mine) remembered.set(ses, (mine = new Map()))
      const kept = mine.get(host)
      const keptCert = kept ? certs.find((c) => c.fingerprint === kept) : undefined
      if (keptCert) {
        record({ how: 'remembered', picked: true })
        return answer(keptCert)
      }
      const tabUrl = going && siteOf(going) === site ? going : shown
      const tabHost = (() => {
        try {
          return new URL(tabUrl).host || tabSite
        } catch {
          return tabSite
        }
      })()
      const sheet = certificateSheet(host, tabHost, labels)
      const go = (waited: boolean): void => {
        if (answered) return
        if (contents!.isDestroyed() || w!.closed || w!.win.isDestroyed()) {
          record({ how: 'refused', picked: false, why: 'not a tab' })
          return answer()
        }
        // read again as the sheet appears: a tab that went to another origin while the request waited would be named
        // on the sheet as the site that asks
        if (waited && tabMovedSinceRequest(tabUrl, tabAddresses(contents!))) {
          record({ how: 'refused', picked: false, why: 'tab moved to another site' })
          return answer()
        }
        void ask(w!.win, sheet, labels.length).then(
          (i) => {
            const chosen = i === null ? undefined : certs[i]
            if (chosen) mine!.set(host, chosen.fingerprint)
            record({ how: 'asked', picked: Boolean(chosen), sheet })
            answer(chosen)
          },
          () => {
            record({ how: 'asked', picked: false, why: 'sheet failed', sheet })
            answer()
          }
        )
      }
      if (inFront(w!, contents!)) return go(false)
      waitForTab(w!, contents!, () => go(true), () => {
        record({ how: 'refused', picked: false, why: 'tab closed' })
        answer()
      })
    } catch {
      record({ how: 'refused', picked: false, why: 'error' })
      answer()
    }
  })
}
