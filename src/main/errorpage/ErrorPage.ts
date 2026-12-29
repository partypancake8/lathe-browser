// Friendly error page: a tab whose main-frame load fails shows swyr://error?code=&name=&url= in place.
import type { WebContents } from 'electron'
import { startLoad } from '../dialogs/PageDialogs'
import { httpWaits, httpsFirstAgain, httpsFirstLoadUrl, httpsUpgradeOf } from '../network/HttpsFirst'

export const ERROR_PAGE = 'swyr://error'

/** net error codes that are not failures worth a page (aborted by a new navigation, or by the user) */
const IGNORED = new Set([-3])

/** not a net error: the person closed a page that stopped responding (TabViews, the "not responding" sheet) */
export const PAGE_UNRESPONSIVE = 1

/** tried: the https address that was loaded first, when it is not `url` itself (HTTPS-first, network/HttpsFirst.ts) */
export function errorPageUrl(code: number, name: string, url: string, tried?: string): string {
  const q = new URLSearchParams({ code: String(code), name, url, ...(tried ? { tried } : {}) })
  return `${ERROR_PAGE}?${q.toString()}`
}

/** whether a URL is swyr's error page: the swyr: scheme and exactly the host "error" (swyr://errorx is not it) */
export function isErrorPageUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    return u.protocol === 'swyr:' && u.host === 'error'
  } catch {
    return false
  }
}

/** the URL that failed, when `url` is an error page */
export function failedUrlOf(url: string): string | null {
  if (!isErrorPageUrl(url)) return null
  try {
    return new URL(url).searchParams.get('url')
  } catch {
    return null
  }
}

/** the https address HTTPS-first tried before it came to this error page, when it did */
export function triedAddressOf(url: string): string | null {
  if (!isErrorPageUrl(url)) return null
  const tried = new URL(url).searchParams.get('tried')
  return tried && /^https:\/\//i.test(tried) ? tried : null
}

/**
 * the address a tab has while an error page is in it: the one that was loaded. After an HTTPS-first try that is the https
 * address, not the http one the notice offers, which is loaded by its Continue
 */
export const errorAddressOf = (url: string): string | null => triedAddressOf(url) ?? failedUrlOf(url)

/** the failed addresses that get an error page whoever started the load. From that page a file address goes nowhere (see errorPageNavigation) */
const WEB_OR_FILE = /^(https?|ftp|file):/i
/** swyr's pages and extension pages: from an error page only main loads one (errorPageNavigation) */
const OWN_PAGE = /^(swyr|chrome-extension):/i
const isOwnPageUrl = (url: string): boolean => OWN_PAGE.test(url)

/** two addresses name the same thing once parsed ("swyr://newtab" and "swyr://newtab/"); an address that does not parse equals none */
export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  try {
    const [x, y] = [new URL(a), new URL(b)]
    const form = (u: URL): string => `${u.protocol}//${u.username}:${u.password}@${u.host}${u.pathname || '/'}${u.search}${u.hash}`
    return form(x) === form(y)
  } catch {
    return false
  }
}

/** the one swyr or extension address main last showed an error page for in a page, while that error page is there */
const reloadable = new WeakMap<WebContents, string>()

/** the swyr, extension and file addresses main showed an error page for in a page: that error page can come again, with Back */
const ownFailed = new WeakMap<WebContents, Set<string>>()

/**
 * the address a tab has while the error page at `url` is in it: the one that failed. null for a swyr or extension
 * address main never showed an error page for here (an error page address made by hand)
 */
export function failedAddress(wc: WebContents, url: string): string | null {
  const failed = errorAddressOf(url)
  return failed && (WEB_OR_FILE.test(failed) || ownFailed.get(wc)?.has(failed)) ? failed : null
}

/**
 * called when a tab's page failed to load or its renderer ended: replaces the page with the error page.
 * The failed entry is dropped from history so Back from the error page leaves the site instead of failing again.
 * own: main itself started the load of this very address, or it is the address the tab keeps for a page of its own that
 * ended. Without it a swyr or extension address gets no error page: its button loads the address from main, past the
 * engine's own check of which page may open it. The error page itself gets none, so one that fails does not load another.
 */
export function showErrorPage(wc: WebContents, code: number, name: string, url: string, isMainFrame: boolean, own = false): boolean {
  if (!isMainFrame || IGNORED.has(code) || wc.isDestroyed()) return false
  const ownPage = own && isOwnPageUrl(url) && !isErrorPageUrl(url)
  if (!ownPage && !WEB_OR_FILE.test(url)) return false
  if (ownPage) reloadable.set(wc, url)
  else reloadable.delete(wc)
  if (ownPage || /^file:/i.test(url)) ownFailed.set(wc, (ownFailed.get(wc) ?? new Set()).add(url))
  dropFailedEntries(wc, url, (at) => failedUrlOf(at) === url)
  startLoad(wc, errorPageUrl(code, name || `ERR_${Math.abs(code)}`, url), false)
  return true
}

/** a page committed in the tab: the address its error page's button may load is forgotten unless that error page is what came */
export function committedInTab(wc: WebContents, url: string): void {
  if (failedUrlOf(url) !== reloadable.get(wc)) reloadable.delete(wc)
}

/** per page: takes back the history cleanup that waits for a load to commit */
const waitingDrop = new WeakMap<WebContents, () => void>()

/**
 * once the page this waits for (`expected`) is there, the failed entry right behind it leaves the history; for a swyr or
 * extension page, every entry right behind it that is that address or its error page. Any other navigation, or the
 * failure of the one it waits for, ends the wait and nothing is dropped. page: an error page that goes too.
 */
function dropFailedEntries(wc: WebContents, url: string, expected: (at: string) => boolean, page?: string): void {
  waitingDrop.get(wc)?.()
  const off = (): void => {
    waitingDrop.delete(wc)
    if (wc.isDestroyed()) return
    wc.off('did-navigate', onCommit)
    wc.off('did-start-navigation', onStart)
    wc.off('did-fail-load', onFail)
  }
  const onCommit = (_e: unknown, at: string): void => {
    off()
    if (!expected(at)) return
    try {
      const h = wc.navigationHistory
      for (let idx = h.getActiveIndex(); idx > 0; idx--) {
        const behind = h.getEntryAtIndex(idx - 1).url
        if (isOwnPageUrl(url) ? !sameAddress(behind, url) && failedUrlOf(behind) !== url && behind !== page : behind !== url) break
        h.removeEntryAtIndex(idx - 1)
        if (!isOwnPageUrl(url)) break
      }
    } catch {
      /* history cleanup is best effort */
    }
  }
  const onStart = (d: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (d.isMainFrame && !d.isSameDocument && !expected(d.url)) off()
  }
  const onFail = (_e: unknown, _code: number, _desc: string, at: string, isMainFrame: boolean): void => {
    if (isMainFrame && expected(at)) off()
  }
  waitingDrop.set(wc, off)
  wc.on('did-navigate', onCommit)
  wc.on('did-start-navigation', onStart)
  wc.on('did-fail-load', onFail)
}

/** where the button of an error page about a swyr or extension page asks to go (renderer/pages/error/main.tsx): it names no page */
const RELOAD_REQUEST = `${ERROR_PAGE}/reload`
const NEWTAB = 'swyr://newtab'

/**
 * a navigation away from the error page that a page asked for (will-navigate); answers whether the engine may go on with
 * it. Web addresses may, with one exception: Retry on the error page of a try over https that the network cut off names
 * the http address, and main tries https again instead (cutOffTry; an address HTTPS-first upgrades by itself goes on, and
 * is upgraded). File addresses are not stopped here, but security/Hardening.ts stops them, as the page on screen is no
 * file: Retry for a file that failed to load does nothing. Nothing else may, whatever it names and however it is
 * spelled: main itself loads one of two addresses of its own instead, and only when the error page's own frame asked:
 * - RELOAD_REQUEST: the address main recorded when it showed this error page here. A page made by hand has no such record,
 *   unless it is about that very address while the record stands.
 * - the new tab page, for Go back on the HTTPS-first notice.
 */
export function errorPageNavigation(wc: WebContents, target: string, byItself: boolean): boolean {
  const page = wc.getURL()
  if (byItself && !httpsUpgradeOf(target) && sameAddress(target, cutOffTry(wc, page))) {
    setImmediate(() => !wc.isDestroyed() && wc.getURL() === page && retryCutOff(wc, true))
    return false
  }
  if (WEB_OR_FILE.test(target)) return true
  if (!byItself) return false
  if (sameAddress(target, RELOAD_REQUEST)) {
    const url = failedUrlOf(page)
    if (url && reloadable.get(wc) === url) loadInstead(wc, page, url)
  } else if (sameAddress(target, NEWTAB) && new URL(page).searchParams.get('https') === '1') loadInstead(wc, page, NEWTAB)
  return false
}

/** main loads `url` in place of the error page `page`, if that is still there once the page's own navigation is stopped */
function loadInstead(wc: WebContents, page: string, url: string): void {
  setImmediate(() => {
    if (wc.isDestroyed() || wc.getURL() !== page) return
    dropFailedEntries(wc, url, (at) => sameAddress(at, url), page)
    startLoad(wc, url)
  })
}

/**
 * Reload on an error page: the address that failed is loaded (a certificate that is not accepted fails again). After an
 * HTTPS-first try that is the https address it tried, which gets the same page again when it fails again. false: the page is no error page, or one about a
 * swyr, extension or file address main did not show it for: it is reloaded as any page.
 */
export function retryFailed(wc: WebContents, hard: boolean, byPerson: boolean | 'button'): boolean {
  const page = wc.getURL()
  const url = errorAddressOf(page)
  if (!url) return false
  if (isOwnPageUrl(url)) {
    if (reloadable.get(wc) !== url) return false
    loadInstead(wc, page, url)
    return true
  }
  if (!WEB_OR_FILE.test(url) || (/^file:/i.test(url) && !ownFailed.get(wc)?.has(url))) return false
  const load = httpsFirstLoadUrl(wc, url)
  if (triedAddressOf(page)) httpsFirstAgain(wc, url, failedUrlOf(page))
  dropRetried(wc, page, url)
  // hard: past the cache, with the headers the engine's own hard reload sends
  startLoad(wc, load, byPerson, hard ? { extraHeaders: 'pragma: no-cache\ncache-control: no-cache\n' } : undefined)
  return true
}

/**
 * the http address an ordinary error page names after a try over https the network cut off (HttpsFirst.ts). null for any
 * other page, and where http no longer waits for the person (HTTPS-first is off now, or they continued to the site)
 */
function cutOffTry(wc: WebContents, page: string): string | null {
  if (!triedAddressOf(page) || new URL(page).searchParams.get('https') === '1') return null
  const url = failedUrlOf(page)
  return url && httpWaits(wc, url) ? url : null
}

/** on such an error page: https is tried again, as Reload does there. false: nothing was loaded */
export function retryCutOff(wc: WebContents, byPerson: boolean): boolean {
  return cutOffTry(wc, wc.getURL()) !== null && retryFailed(wc, false, byPerson)
}

/** the host and path of an address: the same for its http and its https form */
const placeOf = (url: string): string => {
  try {
    const u = new URL(url)
    return `${u.hostname}${u.pathname}${u.search}`
  } catch {
    return url
  }
}

/** per page: takes back the history cleanup that waits for a retry */
const waitingRetry = new WeakMap<WebContents, () => void>()

/**
 * a retry puts a page in the history after the error page `page`, as every load does: once the site or the next error
 * page is there, the old error page leaves the history, with what the retry left between the two. A load of another
 * address ends the wait and nothing is dropped.
 */
function dropRetried(wc: WebContents, page: string, url: string): void {
  waitingRetry.get(wc)?.()
  const h = wc.navigationHistory
  const at = h.getActiveIndex()
  if (h.getEntryAtIndex(at)?.url !== page) return
  const off = (): void => {
    waitingRetry.delete(wc)
    if (wc.isDestroyed()) return
    wc.off('did-navigate', onCommit)
    wc.off('did-start-navigation', onStart)
  }
  const onCommit = (): void => {
    off()
    try {
      if (h.getEntryAtIndex(at)?.url !== page) return
      for (let i = h.getActiveIndex() - 1; i >= at; i--) h.removeEntryAtIndex(i)
    } catch {
      /* history cleanup is best effort */
    }
  }
  const onStart = (d: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (!d.isMainFrame || d.isSameDocument) return
    if (!isErrorPageUrl(d.url) && placeOf(d.url) !== placeOf(url)) return off()
    // after the cleanup of showErrorPage, which looks at the entry right behind the new error page
    wc.off('did-navigate', onCommit)
    wc.on('did-navigate', onCommit)
  }
  waitingRetry.set(wc, off)
  wc.on('did-navigate', onCommit)
  wc.on('did-start-navigation', onStart)
}
