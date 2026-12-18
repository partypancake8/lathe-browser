// Friendly error page: a tab whose main-frame load fails shows swyr://error?code=&name=&url= in place.
import type { WebContents } from 'electron'
import { startNavigation } from '../dialogs/PageDialogs'

export const ERROR_PAGE = 'swyr://error'

/** net error codes that are not failures worth a page (aborted by a new navigation, or by the user) */
const IGNORED = new Set([-3])

/** not a net error: the person closed a page that stopped responding (TabViews, the "not responding" sheet) */
export const PAGE_UNRESPONSIVE = 1

export function errorPageUrl(code: number, name: string, url: string): string {
  const q = new URLSearchParams({ code: String(code), name, url })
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

/**
 * called from a tab's did-fail-load: replaces the failed page with the error page.
 * The failed entry is dropped from history so Back from the error page leaves the site instead of failing again.
 */
export function showErrorPage(wc: WebContents, code: number, name: string, url: string, isMainFrame: boolean): boolean {
  if (!isMainFrame || IGNORED.has(code) || wc.isDestroyed()) return false
  if (!/^(https?|ftp|file):/i.test(url)) return false
  const target = errorPageUrl(code, name || `ERR_${Math.abs(code)}`, url)
  wc.once('did-navigate', () => {
    try {
      const h = wc.navigationHistory
      const idx = h.getActiveIndex()
      const prev = idx > 0 ? h.getEntryAtIndex(idx - 1) : null
      if (prev && prev.url === url) h.removeEntryAtIndex(idx - 1)
    } catch {
      /* history cleanup is best effort */
    }
  })
  startNavigation(wc, () => void wc.loadURL(target).catch(() => undefined), false)
  return true
}
