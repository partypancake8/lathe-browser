// Client certificates (TLS client authentication): intranets, school and government sites, smart cards.
//
// When a site asks for a certificate, Chromium lists the identities the macOS keychain offers for it (smart card and
// token certificates included, through the keychain) and Electron emits select-client-certificate. Left alone,
// Electron sends the first one without asking. swyr asks instead, as Chrome does: a native sheet on the tab's window
// names the host that asks and the site the tab shows, lists each certificate (who it is for, who issued it, when it
// expires) and has Cancel, which sends none; Cancel is also what Enter, Space and Escape answer. The answer is kept
// for that host for the rest of the session (per profile session, so a private window asks again); a Cancel is not
// kept, so the next visit asks again. Only requests of a web page's tab are answered, and only in two cases
// (groundsFor): the server is of the site of the page the tab shows, or it is the exact host and port that a main-frame
// navigation of the tab is waiting on. Who in the tab makes the request (the navigation, the page shown, a frame) is not
// told, so it does not count. Any other request that comes here gets no certificate, also where an answer is remembered.
// A background tab's request waits until the person goes to that tab; the sheet never appears over another tab.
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
  /** asked (the person chose or cancelled), remembered (this host's earlier answer), refused (see `why`) */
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
/** the main-frame navigation under way in each tab, from its start until it commits or ends in any other way */
const underWay = new WeakMap<WebContents, { url: string }>()
/** the sessions whose downloads end the navigation they came from */
const downloadSessions = new WeakSet<Session>()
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

/** a deleted profile (an import can bring its session back) or a closed private window: the certificates chosen there are forgotten */
export function forgetClientCertificates(ses: Session): void {
  remembered.delete(ses)
}

/**
 * the address of the server that asks. The engine names it host:port, without a scheme: that is https on that host and
 * port. A text with a scheme stays as it is; anything else is no address ('') and gets no certificate
 */
function askingAddress(at: string): string {
  if (at.includes('://')) return at
  return /^(\[[\da-f:.]+\]|[a-z\d._-]+):\d{1,5}$/i.test(at) ? `https://${at}` : ''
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

/** the address of the page a tab shows (not of one it is on its way to), or '' */
function shownAddress(wc: WebContents): string {
  try {
    return wc.mainFrame.url
  } catch {
    return ''
  }
}

/** the host (with its port, unless it is the usual one) of an https address, or '' */
function secureHost(url: string): string {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' ? u.host : ''
  } catch {
    return ''
  }
}

/** why a server may ask a tab for a certificate */
interface Grounds {
  /** the page the tab shows then; its host is what the sheet names as the tab's */
  shown: string
  /** the navigation that waits on the server's host and port, when the page shown is not of the server's site */
  coming?: { url: string }
}

/**
 * whether a server may ask this tab now, or null. Either the page the tab shows is of the server's site (another host or
 * port of that site counts, and so does a page that came over http), or a navigation of the tab is under way to exactly
 * this host and port. The page still shown may be the one that asks then; for other hosts of that site it gets nothing
 */
function groundsFor(wc: WebContents, server: string): Grounds | null {
  const shown = shownAddress(wc)
  const site = siteOf(server)
  if (site && siteOf(shown) === site) return { shown }
  // (asked of the engine too: while the page shown still loads a frame, a navigation answered without a page ends with no
  // event at all)
  if (!wc.isWaitingForResponse()) underWay.delete(wc)
  const coming = underWay.get(wc)
  const host = secureHost(server.replace(/^wss:/i, 'https:'))
  return coming && host && secureHost(coming.url) === host ? { shown, coming } : null
}

/** the same grounds hold still: the same navigation is under way, or a page of the same origin is shown */
function stillHolds(wc: WebContents, server: string, then: Grounds): boolean {
  const now = groundsFor(wc, server)
  return Boolean(now) && now!.coming === then.coming && (Boolean(then.coming) || pageOrigin(now!.shown) === pageOrigin(then.shown))
}

/**
 * the sheet for a host: Cancel is the default answer and the Escape answer. shown: the host of the web page the tab
 * shows ('' when it shows none); coming: a page from the host is loading in the tab. Whether the request is for that page
 * or comes from the one still shown is not known, so the sheet does not say
 */
export function certificateSheet(host: string, shown: string, labels: string[], coming: boolean): ClientCertSheet {
  const from = coming ? ` while a page from it is loading in the tab.${shown ? ` The tab still shows ${shown}.` : ''}` : `, from the tab showing ${shown}.`
  return {
    buttons: [...labels, 'Cancel'],
    defaultId: labels.length,
    cancelId: labels.length,
    message: 'Choose a certificate',
    detail: `${host} asks for a certificate to identify you${from} Cancel sends none.`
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
  const over = (): void => void underWay.delete(wc)
  wc.on('did-start-navigation', (d) => {
    if (d.isMainFrame && !d.isSameDocument) underWay.set(wc, { url: d.url })
  })
  wc.on('did-redirect-navigation', (d) => {
    const n = underWay.get(wc)
    if (d.isMainFrame && n) n.url = d.url
  })
  // a commit, a failure, a stop, its own download and mostly an answer without a page end it here; groundsFor covers the rest
  wc.on('did-navigate', over)
  const failed = (_e: unknown, _code: number, _desc: string, url: string, isMainFrame: boolean): void => {
    // (one that another navigation took the place of fails after that one began)
    if (isMainFrame && underWay.get(wc)?.url === url) over()
  }
  wc.on('did-fail-load', failed)
  wc.on('did-fail-provisional-load', failed)
  wc.on('did-stop-loading', over)
  wc.once('destroyed', over)
  if (!downloadSessions.has(wc.session)) watchDownloads(wc.session)
}

/** an address as a request names it: without its #part */
const sansHash = (url: string): string => url.split('#')[0]

/**
 * a navigation that turns into a download is over (one listener per session, made where no page is in scope). The
 * addresses of such a download, redirects included, have the one the navigation is at; a download without it is taken to
 * be another one (from a frame, a link or a menu, say), and the load under way goes on
 */
function watchDownloads(ses: Session): void {
  downloadSessions.add(ses)
  ses.on('will-download', (_e, item, source) => {
    const n = source && underWay.get(source)
    if (n && item.getURLChain().some((u) => sansHash(u) === sansHash(n.url))) underWay.delete(source)
  })
}

/** answer select-client-certificate for every session (once, at start) */
export function installClientCertificates(): void {
  if (installed) return
  installed = true
  app.on('web-contents-created', (_e, wc) => watchNavigation(wc))
  app.on('select-client-certificate', (event, contents: WebContents | null, at: string, list: Certificate[], callback: (c?: Certificate) => void) => {
    // never Electron's default (the first certificate, silently)
    event.preventDefault()
    const certs = Array.isArray(list) ? list.filter((c) => c && typeof c.fingerprint === 'string') : []
    const url = askingAddress(String(at ?? ''))
    const origin = originOf(url)
    const host = origin ? new URL(origin).host : clean(at, 120)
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
      const grounds = w && origin ? groundsFor(contents!, url) : null
      const why = !w ? 'not a tab' : !origin ? 'origin' : !certs.length ? 'no certificates' : !grounds ? 'another site' : ''
      if (why || !grounds) {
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
      const shownHost = /^https?:/i.test(grounds.shown) ? new URL(grounds.shown).host : ''
      const sheet = certificateSheet(host, shownHost, labels, Boolean(grounds.coming))
      const go = (waited: boolean): void => {
        if (answered) return
        if (contents!.isDestroyed() || w!.closed || w!.win.isDestroyed()) {
          record({ how: 'refused', picked: false, why: 'not a tab' })
          return answer()
        }
        // looked at again as the sheet appears: a tab that went elsewhere while the request waited would be named on it
        // as the site that asks
        if (waited && !stillHolds(contents!, url, grounds)) {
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
