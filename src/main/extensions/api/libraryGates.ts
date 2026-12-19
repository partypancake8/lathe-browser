// Permission gates on electron-chrome-extensions handlers that check nothing themselves. Each library handler is
// registered again through apiHandler (the caller must be the extension it names, and the manifest permission is
// checked) and calls the library's own code only once swyr's rule allows it; the library's events go out per
// extension, only to those allowed to hear them.
//  - cookies: the "cookies" permission and a host permission for the cookie's URL (Chrome's rule): get, set and
//    remove are refused for other URLs, getAll returns only cookies of the extension's hosts, and cookies.onChanged
//    reaches an extension only for cookies of its hosts
//  - webNavigation: the "webNavigation" permission (no host permission, as in Chrome); nothing about swyr's own pages,
//    other browser pages or another extension's pages, neither as events nor from getFrame / getAllFrames
//  - tabs.insertCSS: a host permission for the tab's page or a live activeTab grant on the tab, never on a page no
//    extension may reach
import type { WebContents } from 'electron'
import type { ActiveTabGrants } from './activeTab'
import { apiHandler, hasPermission, hostPermissionFor, isRecord, type ApiEvent, type LibraryContext, type Router } from './common'
import { cookieUrl, extensionMayReachPage } from './patterns'

type Callback = (e: ApiEvent, ...a: unknown[]) => unknown
type RouterInternals = Router & { handlers?: Map<string, { callback: Callback }>; listeners?: Map<string, Array<{ extensionId: string }>> }

const COOKIE_METHODS = ['get', 'getAll', 'set', 'remove', 'getAllCookieStores']

function urlOf(v: unknown): string {
  const raw = isRecord(v) && typeof v.url === 'string' ? v.url : ''
  try {
    return new URL(raw).href
  } catch {
    throw new Error(`Invalid url: "${raw}".`)
  }
}

/** an extension's cookie access to a URL: the "cookies" permission is checked by the router, the host here */
function requireCookieHost(ext: Electron.Extension, url: string): void {
  if (!hostPermissionFor(ext, url)) throw new Error(`No host permissions for cookies at url: "${url}".`)
}

const cookieAllowed = (ext: Electron.Extension, cookie: unknown): boolean => isRecord(cookie) && hostPermissionFor(ext, cookieUrl(cookie))

export function installLibraryGates(ctx: LibraryContext, activeTab: ActiveTabGrants): void {
  const router = ctx.router as RouterInternals
  const ses = ctx.session
  const original = (name: string): Callback | undefined => router.handlers?.get(name)?.callback

  // ----- cookies
  const cookie = Object.fromEntries(COOKIE_METHODS.map((m) => [m, original(`cookies.${m}`)]))
  if (COOKIE_METHODS.every((m) => cookie[m])) {
    const P = 'cookies'
    apiHandler(router, 'cookies.get', (e, details) => {
      requireCookieHost(e.extension, urlOf(details))
      return cookie.get!(e, details)
    }, P)
    apiHandler(router, 'cookies.getAll', async (e, details) => {
      const list = await cookie.getAll!(e, isRecord(details) ? details : {})
      return Array.isArray(list) ? list.filter((c) => cookieAllowed(e.extension, c)) : []
    }, P)
    apiHandler(router, 'cookies.set', (e, details) => {
      const url = urlOf(details)
      requireCookieHost(e.extension, url)
      const d = details as Record<string, unknown>
      // a Domain attribute names the hosts the cookie goes to: those need the permission too
      if (typeof d.domain === 'string' && d.domain) requireCookieHost(e.extension, cookieUrl({ domain: d.domain, secure: new URL(url).protocol === 'https:' }))
      return cookie.set!(e, details)
    }, P)
    apiHandler(router, 'cookies.remove', (e, details) => {
      requireCookieHost(e.extension, urlOf(details))
      return cookie.remove!(e, details)
    }, P)
    apiHandler(router, 'cookies.getAllCookieStores', (e) => cookie.getAllCookieStores!(e), P)
  }

  // ----- webNavigation
  const reachable = (ext: Electron.Extension, url: unknown): boolean => typeof url !== 'string' || extensionMayReachPage(url, ext.id)
  const tabReachable = (ext: Electron.Extension, wc: WebContents | undefined): boolean => !!wc && !wc.isDestroyed() && extensionMayReachPage(wc.getURL(), ext.id)
  const frames = { getFrame: original('webNavigation.getFrame'), getAllFrames: original('webNavigation.getAllFrames') }
  if (frames.getFrame && frames.getAllFrames) {
    const P = 'webNavigation'
    const tabOf = (details: unknown): WebContents | undefined => (isRecord(details) && typeof details.tabId === 'number' ? ctx.store.getTabById(details.tabId) : undefined)
    apiHandler(router, 'webNavigation.getFrame', async (e, details) => {
      if (!tabReachable(e.extension, tabOf(details))) return null
      const f = await frames.getFrame!(e, details)
      return isRecord(f) && reachable(e.extension, f.url) ? f : null
    }, P)
    apiHandler(router, 'webNavigation.getAllFrames', async (e, details) => {
      if (!tabReachable(e.extension, tabOf(details))) return []
      const list = await frames.getAllFrames!(e, details)
      return Array.isArray(list) ? list.filter((f) => isRecord(f) && reachable(e.extension, f.url)) : []
    }, P)
  }

  // ----- tabs.insertCSS
  const insertCSS = original('tabs.insertCSS')
  if (insertCSS) {
    apiHandler(router, 'tabs.insertCSS', (e, a, b) => {
      const tabId = typeof a === 'number' ? a : undefined
      const details = typeof a === 'number' ? b : a
      const wc = tabId !== undefined ? ctx.store.getTabById(tabId) : ctx.store.getActiveTabOfCurrentWindow()
      if (!wc || wc.isDestroyed()) throw new Error(tabId !== undefined ? `No tab with id: ${tabId}.` : 'No active tab.')
      const url = wc.getURL()
      const allowed = extensionMayReachPage(url, e.extension.id) && (hostPermissionFor(e.extension, url) || activeTab.has(wc, e.extension.id))
      if (!allowed) throw new Error(`Cannot access contents of url "${url}". Extension manifest must request permission to access this host.`)
      return insertCSS(e, wc.id, details)
    })
  }

  // ----- events, per extension
  const send = router.sendEvent.bind(router)
  router.sendEvent = (target: string | undefined, eventName: string, ...args: unknown[]): void => {
    const isCookie = eventName === 'cookies.onChanged'
    const isNav = eventName.startsWith('webNavigation.')
    if (!isCookie && !isNav) return send(target, eventName, ...args)
    const ids = target ? [target] : [...new Set((router.listeners?.get(eventName) ?? []).map((l) => l.extensionId))]
    const details = isRecord(args[0]) ? args[0] : {}
    for (const id of ids) {
      const ext = ses.extensions.getExtension(id)
      if (!ext) continue
      if (isCookie) {
        if (!hasPermission(ext, 'cookies') || !cookieAllowed(ext, details.cookie)) continue
      } else {
        if (!hasPermission(ext, 'webNavigation') || !reachable(ext, details.url)) continue
        // a frame inside a page the extension may not reach is as hidden as the page
        const tab = typeof details.tabId === 'number' ? ctx.store.getTabById(details.tabId) : undefined
        if (tab && details.frameId !== 0 && !tabReachable(ext, tab)) continue
      }
      send(id, eventName, ...args)
    }
  }
}
