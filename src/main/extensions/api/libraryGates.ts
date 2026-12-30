// Permission gates on electron-chrome-extensions handlers that check nothing themselves. Each library handler is
// registered again through apiHandler (the caller must be the extension it names, and the permission is checked) and
// calls the library's own code only once swyr's rule allows it; the library's events go out per extension, only to
// those allowed to hear them.
//  - cookies: the "cookies" permission and a host permission for the cookie's URL (Chrome's rule: the path of a host
//    permission is ignored): get, set and remove are refused for other URLs, a cookie's Domain must be the URL's host
//    or a parent of it, getAll returns only cookies of the extension's hosts, and cookies.onChanged reaches an
//    extension only for cookies of its hosts
//  - webNavigation: the "webNavigation" permission (no host permission, as in Chrome); nothing about swyr's own pages,
//    other browser pages or another extension's pages, neither as events nor from getFrame / getAllFrames
//  - tabs.insertCSS: a host permission for the tab's page or a live activeTab grant on the tab, never on a page no
//    extension may reach
//  - tabs.create, tabs.update, windows.create: never to swyr's own pages (the new tab page aside), data: or
//    javascript: URLs, local files without file access, or another extension's pages
//  - tabs.create, windows.create: with no recent user action, a tab in an open window the person is not in opens in
//    the background, and a new window opens without the focus (platform.ts)
//  - windows.update: a state change needs a recent user action swyr recorded (userActions.ts), and only the window in
//    use is changed
//  - contextMenus.create, remove, removeAll: the "contextMenus" permission
//  - browserAction.getState, activate: an extension reads and presses only its own toolbar button; swyr's own UI
//    pages keep the whole list
//  - permissions: only optional permissions may be requested, after a user action, with the person asked; grants
//    are kept with the extension's settings and count in every gate (common.ts), and fire onAdded / onRemoved
// Every library handler a gate expects must exist and end up wrapped. One that is missing (a library update renamed
// it) is blocked under its name and written to the error log, and in a namespace swyr gates as a whole (cookies,
// webNavigation, contextMenus, permissions) any library handler the gates do not know is blocked too: an API never
// runs ungated.
import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { isKnownPermission } from '@shared/extensionAsks'
import { classify } from '../../security/IpcGuard'
import { hasGesture } from '../../security/UserGesture'
import { recordError } from '../../util/errorLog'
import type { ActiveTabGrants } from './activeTab'
import {
  apiError,
  apiHandler,
  callerUrl,
  grantedPermissions,
  hasPermission,
  hostPermissions,
  isRecord,
  markExtensionSession,
  swyrCallbacks,
  useGrantedPermissions,
  type ApiEvent,
  type GrantedPermissions,
  type LibraryContext,
  type Router
} from './common'
import type { ExtensionApiHost } from './host'
import { cookieDomainMatches, cookieUrl, extensionMayReachPage, extensionNavigationRefusal, hostPatternMatches, isHostPermission, isNewTabUrl, matchesPattern, originPatternCovered } from './patterns'
import { personIn, quietly } from './personIn'
import { USER_ACTION_MS, type UserActions } from './userActions'

type Callback = (e: ApiEvent, ...a: unknown[]) => unknown
type RouterInternals = Router & { handlers?: Map<string, { callback: Callback }>; listeners?: Map<string, Array<{ extensionId: string }>> }

const COOKIE_METHODS = ['get', 'getAll', 'set', 'remove', 'getAllCookieStores']

/** every library handler a gate below replaces */
export const GATED_HANDLERS = [
  ...COOKIE_METHODS.map((m) => `cookies.${m}`),
  'webNavigation.getFrame',
  'webNavigation.getAllFrames',
  'tabs.insertCSS',
  'tabs.create',
  'tabs.update',
  'windows.create',
  'windows.update',
  'contextMenus.create',
  'contextMenus.remove',
  'contextMenus.removeAll',
  'browserAction.getState',
  'browserAction.activate',
  'permissions.contains',
  'permissions.getAll',
  'permissions.remove',
  'permissions.request'
]
/** the permission an API namespace needs (Chrome hides the namespace from an extension without it) */
const NAMESPACE_PERMISSION: Record<string, string> = {
  alarms: 'alarms',
  bookmarks: 'bookmarks',
  browsingData: 'browsingData',
  contentSettings: 'contentSettings',
  cookies: 'cookies',
  debugger: 'debugger',
  declarativeNetRequest: 'declarativeNetRequest',
  downloads: 'downloads',
  fontSettings: 'fontSettings',
  history: 'history',
  identity: 'identity',
  idle: 'idle',
  management: 'management',
  nativeMessaging: 'nativeMessaging',
  notifications: 'notifications',
  pageCapture: 'pageCapture',
  privacy: 'privacy',
  proxy: 'proxy',
  scripting: 'scripting',
  search: 'search',
  sessions: 'sessions',
  sidePanel: 'sidePanel',
  storage: 'storage',
  tabCapture: 'tabCapture',
  tabGroups: 'tabGroups',
  topSites: 'topSites',
  tts: 'tts',
  webNavigation: 'webNavigation',
  webRequest: 'webRequest'
}
/** namespaces whose every library handler must be gated: one the gates do not know is blocked as well */
const WHOLLY_GATED = ['cookies.', 'webNavigation.', 'contextMenus.', 'permissions.']

const WINDOW_ID_CURRENT = -2

export interface GateDeps {
  activeTab: ActiveTabGrants
  userActions: UserActions
  host: ExtensionApiHost
  /** the window a call counts as its own (windows.WINDOW_ID_CURRENT) */
  currentWindowId(e: ApiEvent): number | undefined
  /** the engine loaded the extension without file access */
  loadedWithoutFileAccess(extensionId: string): boolean
}

/** opens a private window, on an address when one is given (set once by Extensions.ts) */
let openPrivate: ((url: string | undefined, ses: Electron.Session) => Promise<void>) | null = null

export function usePrivateWindows(open: (url: string | undefined, ses: Electron.Session) => Promise<void>): void {
  openPrivate = open
}

/**
 * the address a private window opens for an extension's windows.create, undefined for none: `urls` passed
 * checkNavigation. One address at most, and one that loads without the extension, which private windows do not have
 */
function privateAddress(e: ApiEvent, urls: unknown[]): string | undefined {
  if (urls.length > 1) throw new Error('A private window opens with one URL at most.')
  if (!urls.length || isNewTabUrl(String(urls[0]))) return undefined
  const u = new URL(String(urls[0]), `chrome-extension://${e.extension.id}/`)
  if (!['http:', 'https:', 'file:'].includes(u.protocol) && u.href !== 'about:blank') throw new Error(`Cannot open URL "${String(urls[0])}" in a private window.`)
  return u.href
}

function urlOf(v: unknown): string {
  const raw = isRecord(v) && typeof v.url === 'string' ? v.url : ''
  try {
    return new URL(raw).href
  } catch {
    throw new Error(`Invalid url: "${raw}".`)
  }
}

/** a host permission for a cookie URL: Chrome ignores the path of host permissions */
const cookieHostFor = (ext: Electron.Extension, url: string): boolean => hostPermissions(ext).some((p) => hostPatternMatches(p, url))

/** an extension's cookie access to a URL: the "cookies" permission is checked by apiHandler, the host here */
function requireCookieHost(ext: Electron.Extension, url: string): void {
  if (!cookieHostFor(ext, url)) throw new Error(`No host permissions for cookies at url: "${url}".`)
}

const cookieAllowed = (ext: Electron.Extension, cookie: unknown): boolean => isRecord(cookie) && cookieHostFor(ext, cookieUrl(cookie))

/** where a path really is, links followed and letters as the disk has them; the path itself when it cannot be read */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/**
 * whether an extension may ask to open a file: address (checkNavigation, the only use of this): not when the engine is
 * known to have loaded it without file access, nor when its folder lies in the extensions folder of swyr's data, where
 * store installs are kept, by the path it was loaded with or with links followed; any other may. What it can read of
 * local files itself is not decided here but by how the engine loaded it (Extensions.ts)
 */
function hasFileAccess(ext: Electron.Extension, deps: GateDeps): boolean {
  if (deps.loadedWithoutFileAccess(ext.id)) return false
  const storeRoot = path.join(app.getPath('userData'), 'extensions')
  const inside = (dir: string, root: string): boolean => dir === root || dir.startsWith(root + path.sep)
  return !inside(path.resolve(ext.path), storeRoot) && !inside(realPath(ext.path), realPath(storeRoot))
}

/** the URL an extension asks to open, checked by Chrome's rules; a refusal throws (the caller's lastError) */
function checkNavigation(e: ApiEvent, url: unknown, deps: GateDeps): void {
  if (typeof url !== 'string') throw new Error('Invalid url.')
  const refusal = extensionNavigationRefusal(url, e.extension.id, hasFileAccess(e.extension, deps))
  if (refusal) throw new Error(refusal)
}

/** whether UserActions.takeFor would succeed for the call, without using the action up */
function recentAction(e: ApiEvent, ses: Electron.Session, actions: UserActions): boolean {
  const at = actions['at'].get(ses)?.get(e.extension.id)
  if (at !== undefined && Date.now() - at <= USER_ACTION_MS) return true
  if (e.type !== 'frame') return false
  const wc = e.sender as unknown as WebContents
  return typeof wc.isDestroyed === 'function' && !wc.isDestroyed() && hasGesture(wc, callerUrl(e.sender))
}

/** the extension a call really comes from, by the caller's own URL (never the id it names) */
function callerExtensionId(e: ApiEvent): string | null {
  const m = /^chrome-extension:\/\/([a-p]{32})\//.exec(callerUrl(e.sender))
  return m ? m[1] : null
}

/** a call from swyr's own UI (its shell, overlay or a swyr:// page) */
function fromSwyrUi(e: ApiEvent): boolean {
  if (e.type !== 'frame') return false
  const wc = e.sender as unknown as WebContents
  if (typeof wc.getType !== 'function' || wc.isDestroyed()) return false
  const role = classify(wc)?.role
  return role === 'shell' || role === 'overlay' || role === 'internalPage'
}

export function installLibraryGates(ctx: LibraryContext, deps: GateDeps): void {
  const { activeTab, host } = deps
  const router = ctx.router as RouterInternals
  const ses = ctx.session
  markExtensionSession(ses)
  useGrantedPermissions((s, id) => host.grantedPermissions(s, id))
  const original = (name: string): Callback | undefined => router.handlers?.get(name)?.callback
  /** a gate for a library handler that exists, or nothing (verified below) */
  const gate = (name: string, make: (orig: Callback) => void): void => {
    const orig = original(name)
    if (orig) make(orig)
  }
  /** a handler registered without apiHandler (it keeps the library's options) that still counts as swyr's */
  const handleOwn = (name: string, cb: Callback, opts: { allowRemote?: boolean; extensionContext?: boolean }): void => {
    swyrCallbacks.add(cb)
    router.handle(name, cb, opts)
  }

  // ----- cookies
  gate('cookies.get', (get) =>
    apiHandler(router, 'cookies.get', (e, details) => {
      requireCookieHost(e.extension, urlOf(details))
      return get(e, details)
    }, 'cookies')
  )
  gate('cookies.getAll', (getAll) =>
    apiHandler(router, 'cookies.getAll', async (e, details) => {
      const list = await getAll(e, isRecord(details) ? details : {})
      return Array.isArray(list) ? list.filter((c) => cookieAllowed(e.extension, c)) : []
    }, 'cookies')
  )
  gate('cookies.set', (set) =>
    apiHandler(router, 'cookies.set', (e, details) => {
      const url = urlOf(details)
      requireCookieHost(e.extension, url)
      const d = details as Record<string, unknown>
      // a Domain attribute must be the URL's host or a parent of it (the cookie store's own rule)
      if (typeof d.domain === 'string' && d.domain && !cookieDomainMatches(new URL(url).hostname, d.domain)) throw new Error(`Failed to parse or set cookie named "${String(d.name ?? '')}".`)
      return set(e, details)
    }, 'cookies')
  )
  gate('cookies.remove', (remove) =>
    apiHandler(router, 'cookies.remove', (e, details) => {
      requireCookieHost(e.extension, urlOf(details))
      return remove(e, details)
    }, 'cookies')
  )
  gate('cookies.getAllCookieStores', (stores) => apiHandler(router, 'cookies.getAllCookieStores', (e) => stores(e), 'cookies'))

  // ----- webNavigation
  const reachable = (ext: Electron.Extension, url: unknown): boolean => typeof url !== 'string' || extensionMayReachPage(url, ext.id)
  const tabReachable = (ext: Electron.Extension, wc: WebContents | undefined): boolean => !!wc && !wc.isDestroyed() && extensionMayReachPage(wc.getURL(), ext.id)
  const tabOf = (details: unknown): WebContents | undefined => (isRecord(details) && typeof details.tabId === 'number' ? ctx.store.getTabById(details.tabId) : undefined)
  gate('webNavigation.getFrame', (getFrame) =>
    apiHandler(router, 'webNavigation.getFrame', async (e, details) => {
      if (!tabReachable(e.extension, tabOf(details))) return null
      const f = await getFrame(e, details)
      return isRecord(f) && reachable(e.extension, f.url) ? f : null
    }, 'webNavigation')
  )
  gate('webNavigation.getAllFrames', (getAllFrames) =>
    apiHandler(router, 'webNavigation.getAllFrames', async (e, details) => {
      if (!tabReachable(e.extension, tabOf(details))) return []
      const list = await getAllFrames(e, details)
      return Array.isArray(list) ? list.filter((f) => isRecord(f) && reachable(e.extension, f.url)) : []
    }, 'webNavigation')
  )

  // ----- tabs.insertCSS
  gate('tabs.insertCSS', (insertCSS) =>
    apiHandler(router, 'tabs.insertCSS', (e, a, b) => {
      const tabId = typeof a === 'number' ? a : undefined
      const details = typeof a === 'number' ? b : a
      const wc = tabId !== undefined ? ctx.store.getTabById(tabId) : ctx.store.getActiveTabOfCurrentWindow()
      if (!wc || wc.isDestroyed()) throw new Error(tabId !== undefined ? `No tab with id: ${tabId}.` : 'No active tab.')
      const url = wc.getURL()
      const allowed = extensionMayReachPage(url, e.extension.id) && (hostPermissions(e.extension).some((p) => matchesPattern(p, url)) || activeTab.has(wc, e.extension.id))
      if (!allowed) throw new Error(`Cannot access contents of url "${url}". Extension manifest must request permission to access this host.`)
      return insertCSS(e, wc.id, details)
    })
  )

  // ----- tabs.create, tabs.update, windows.create: where an extension may send a tab
  gate('tabs.create', (create) =>
    apiHandler(router, 'tabs.create', async (e, details) => {
      const d = isRecord(details) ? { ...details } : {}
      if (d.url !== undefined) {
        checkNavigation(e, d.url, deps)
        // the new tab page: swyr's own, as a new tab without an address opens it
        if (isNewTabUrl(String(d.url))) delete d.url
      }
      // the window the call names (Extensions.ts opens the tab there); without one, the window in front
      delete d.swyrWindowId
      if (d.windowId !== undefined && d.windowId !== null) {
        const id = d.windowId === WINDOW_ID_CURRENT ? deps.currentWindowId(e) : d.windowId
        const w = typeof id === 'number' ? host.windowById(id) : undefined
        if (w && !w.closed && !w.incognito && host.windowShowsProfileOf(w, ses)) d.swyrWindowId = w.id
        // a window that holds tabs of this profile but shows another profile's space now: the tab opens as one without
        // a window. Any other window (a private one, another profile's) is reported exactly like one that is not there
        else if (d.windowId !== WINDOW_ID_CURRENT && ![...ctx.store.tabs].some((x) => !x.isDestroyed() && host.windowOfTab(x)?.id === id)) throw new Error(`No window with id: ${String(d.windowId)}.`)
        delete d.windowId
      }
      if (recentAction(e, ses, deps.userActions)) return create(e, d)
      // (the library selects a tab made with active: true once more, whatever became of it)
      if (d.active !== false) delete d.active
      const made = await quietly(() => create(e, d))
      const wc = isRecord(made) && typeof made.id === 'number' ? ctx.store.getTabById(made.id) : undefined
      if (isRecord(made) && wc) made.active = host.windowOfTab(wc)?.activeContents() === wc
      return made
    })
  )
  gate('tabs.update', (update) =>
    apiHandler(router, 'tabs.update', (e, a, b) => {
      const props = typeof a === 'number' ? b : a
      if (!isRecord(props) || props.url === undefined) return update(e, a, b)
      checkNavigation(e, props.url, deps)
      const next = isNewTabUrl(String(props.url)) ? { ...props, url: 'swyr://newtab' } : props
      return typeof a === 'number' ? update(e, a, next) : update(e, next)
    })
  )
  gate('windows.create', (create) =>
    apiHandler(router, 'windows.create', (e, details) => {
      const d = isRecord(details) ? { ...details } : {}
      const urls = d.url === undefined ? [] : Array.isArray(d.url) ? d.url : [d.url]
      for (const u of urls) checkNavigation(e, u, deps)
      if (d.incognito !== undefined && d.incognito !== null && typeof d.incognito !== 'boolean') throw new Error("Error in invocation of windows.create: 'createData.incognito' must be a boolean.")
      if (d.incognito === true) {
        const url = privateAddress(e, urls)
        const open = openPrivate
        if (!open) throw new Error('No private window can be opened.')
        // not through the library, which would list the window: the extension gets null for it, as Chrome answers one
        // without access to private windows
        return (recentAction(e, ses, deps.userActions) ? open(url, ses) : quietly(() => open(url, ses))).then(() => null)
      }
      if (d.url !== undefined) {
        const pages = urls.filter((u) => !isNewTabUrl(String(u)))
        if (pages.length) d.url = Array.isArray(d.url) ? pages : pages[0]
        else delete d.url
      }
      return recentAction(e, ses, deps.userActions) ? create(e, d) : quietly(() => create(e, d))
    })
  )

  // ----- windows.update: the library acts on these three states and on nothing else in the call (it ignores focused)
  gate('windows.update', (update) =>
    apiHandler(router, 'windows.update', (e, windowId, props) => {
      const d = isRecord(props) ? { ...props } : {}
      const win = windowId === WINDOW_ID_CURRENT ? ctx.store.getLastFocusedWindow() : typeof windowId === 'number' ? ctx.store.getWindowById(windowId) : undefined
      if (win && !win.isDestroyed() && (d.state === 'minimized' || d.state === 'maximized' || d.state === 'normal')) {
        const now = win.isMinimized() ? 'minimized' : win.isMaximized() ? 'maximized' : 'normal'
        if (d.state === now) delete d.state
        // (the user action is used up only when the window is the right one)
        else if (!personIn(win, host.test) || !deps.userActions.takeFor(e, ses)) throw new Error('The state of a window can only be changed in response to a user action, in the window in use.')
      }
      return update(e, windowId, d)
    })
  )

  // ----- contextMenus
  for (const m of ['create', 'remove', 'removeAll']) gate(`contextMenus.${m}`, (fn) => apiHandler(router, `contextMenus.${m}`, (e, ...a) => fn(e, ...a), 'contextMenus'))

  // ----- browserAction state: swyr's UI sees every extension's, an extension only its own
  gate('browserAction.getState', (getState) =>
    handleOwn(
      'browserAction.getState',
      async (e, ...a) => {
        const own = callerExtensionId(e)
        if (!own) return fromSwyrUi(e) ? getState(e, ...a) : apiError('browserAction.getState is not available here.')
        const r = await getState(e, ...a)
        if (!isRecord(r) || !Array.isArray(r.actions)) return r
        return { ...r, actions: r.actions.filter((x) => isRecord(x) && x.id === own) }
      },
      { allowRemote: true, extensionContext: false }
    )
  )
  gate('browserAction.activate', (activate) =>
    handleOwn(
      'browserAction.activate',
      (e, details, ...a) => {
        const own = callerExtensionId(e)
        if (!own && !fromSwyrUi(e)) return apiError('browserAction.activate is not available here.')
        if (own && (!isRecord(details) || details.extensionId !== own)) return apiError("Cannot activate another extension's action.")
        return activate(e, details, ...a)
      },
      { allowRemote: true, extensionContext: false }
    )
  )

  // ----- permissions
  installPermissions(ctx, router, deps, original('contextMenus.removeAll'))

  // ----- every expected handler exists and is swyr's now: anything else is blocked, and said so
  verifyGates(router)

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

/** names already written to the error log (one line per missing handler, however many profiles start) */
const logged = new Set<string>()

/**
 * fail closed: every handler in GATED_HANDLERS must exist and be swyr's own now, and every handler of a wholly gated
 * namespace must be swyr's. A missing or unwrapped one is replaced by a handler that refuses, and logged once.
 */
function verifyGates(router: RouterInternals): void {
  const handlers = router.handlers
  if (!handlers) return
  const isOwn = (name: string): boolean => {
    const cb = handlers.get(name)?.callback
    return !!cb && swyrCallbacks.has(cb as never)
  }
  const note = (name: string, what: string): void => {
    if (logged.has(name)) return
    logged.add(name)
    const err = new Error(`extension API gate: ${name} ${what}`)
    err.name = 'ExtensionGate'
    console.error(`[swyr] ${err.message}`)
    recordError('extension-gate', err)
  }
  const block = (name: string, why: string): void => {
    apiHandler(router, name, () => {
      throw new Error(`${name} is not available.`)
    })
    note(name, `${why}; it is blocked`)
  }
  /** the names there were when the gates ran: a later one under a new name is noted */
  const known = new Set(handlers.keys())
  for (const name of GATED_HANDLERS) if (!isOwn(name)) block(name, handlers.has(name) ? 'was not wrapped by its gate' : 'has no library handler')
  for (const name of [...handlers.keys()]) {
    if (WHOLLY_GATED.some((p) => name.startsWith(p)) && !isOwn(name)) block(name, 'is a library handler no gate knows')
  }
  // from now on too: a later registration under a gated name (or in a wholly gated namespace) that is not swyr's
  // own is blocked in its place, so nothing registered after the gates runs ungated
  const handle = router.handle.bind(router)
  router.handle = (name, cb, opts) => {
    const own = swyrCallbacks.has(cb as never)
    const gated = GATED_HANDLERS.includes(name) || WHOLLY_GATED.some((p) => name.startsWith(p))
    if (gated && !own) return block(name, 'was registered again after the gates')
    if (own) return handle(name, cb, opts)
    if (known.has(name)) {
      note(name, 'was registered again after the gates')
      return handle(name, cb, opts)
    }
    // a new name after the gates, not swyr's: noted, and held to its namespace's permission if it has one (its own
    // options, such as who may call it, stay as registered)
    note(name, 'was registered after the gates')
    const permission = NAMESPACE_PERMISSION[name.split('.')[0]]
    if (!permission) return handle(name, cb, opts)
    const held = (e: ApiEvent, ...a: unknown[]): unknown =>
      e.extension && hasPermission(e.extension, permission) ? cb(e, ...a) : apiError(`${name} requires an extension with ${permission} permissions`)
    handle(name, held, opts)
  }
}

/** an extension's permissions as Chrome's permissions API lists them: manifest ones plus grants */
function activePermissions(ext: Electron.Extension): GrantedPermissions {
  const m = ext.manifest as { permissions?: unknown; host_permissions?: unknown; manifest_version?: number }
  const declared = Array.isArray(m.permissions) ? m.permissions.filter((p): p is string => typeof p === 'string') : []
  const granted = grantedPermissions(ext)
  const apiPerms = declared.filter((p) => !isHostPermission(p))
  const origins = [...(Array.isArray(m.host_permissions) ? m.host_permissions.filter((p): p is string => typeof p === 'string') : []), ...declared.filter((p) => isHostPermission(p))]
  return { permissions: [...new Set([...apiPerms, ...granted.permissions])], origins: [...new Set([...origins, ...granted.origins])] }
}

/** the request's permissions and origins as lists of strings; Chrome's error for anything else */
function permissionsArg(v: unknown): GrantedPermissions {
  const r = isRecord(v) ? v : {}
  const list = (x: unknown): string[] => {
    if (x === undefined) return []
    if (!Array.isArray(x) || x.some((p) => typeof p !== 'string')) throw new Error('Invalid permissions argument.')
    return [...new Set(x as string[])]
  }
  return { permissions: list(r.permissions), origins: list(r.origins) }
}

function installPermissions(ctx: LibraryContext, router: RouterInternals, deps: GateDeps, removeAllMenus: Callback | undefined): void {
  const { host, userActions } = deps
  const ses = ctx.session
  /** extensions with a request on screen: one question at a time each */
  const asking = new Set<string>()
  const optionalOf = (ext: Electron.Extension): { permissions: Set<string>; origins: string[] } => {
    const m = ext.manifest as { optional_permissions?: unknown; optional_host_permissions?: unknown; manifest_version?: number }
    const opt = Array.isArray(m.optional_permissions) ? m.optional_permissions.filter((p): p is string => typeof p === 'string') : []
    const hosts = Array.isArray(m.optional_host_permissions) ? m.optional_host_permissions.filter((p): p is string => typeof p === 'string') : []
    // MV2 lists optional hosts among the optional permissions
    return { permissions: new Set(opt.filter((p) => !isHostPermission(p))), origins: [...hosts, ...opt.filter((p) => isHostPermission(p))] }
  }
  const contains = (ext: Electron.Extension, want: GrantedPermissions): boolean => {
    const have = activePermissions(ext)
    return want.permissions.every((p) => have.permissions.includes(p)) && want.origins.every((o) => originPatternCovered(o, have.origins))
  }
  const save = (ext: Electron.Extension, next: GrantedPermissions): void => {
    host.setGrantedPermissions(ses, ext.id, next.permissions.length || next.origins.length ? next : undefined)
  }

  apiHandler(router, 'permissions.getAll', (e) => activePermissions(e.extension))
  apiHandler(router, 'permissions.contains', (e, want) => contains(e.extension, permissionsArg(want)))
  apiHandler(router, 'permissions.request', async (e, arg) => {
    const want = permissionsArg(arg)
    // a name that is no permission at all is refused before anything else, as in Chrome
    const unknown = want.permissions.find((p) => !isKnownPermission(p))
    if (unknown !== undefined) throw new Error(`Invalid value for permissions: Unknown permission '${unknown.slice(0, 64)}'.`)
    // a site pattern names a host only: one with a name or password (an @ before the path) is not a site
    const credentialed = want.origins.find((o) => /^[^:/]*:\/\/[^/]*@/.test(o))
    if (credentialed !== undefined) throw new Error(`Invalid value for origin pattern ${credentialed}: a site pattern may not contain a user name.`)
    const opt = optionalOf(e.extension)
    if (!want.permissions.every((p) => opt.permissions.has(p) || activePermissions(e.extension).permissions.includes(p))) throw new Error('Only permissions specified in the manifest may be requested.')
    if (!want.origins.every((o) => isHostPermission(o) && (originPatternCovered(o, opt.origins) || originPatternCovered(o, activePermissions(e.extension).origins)))) throw new Error('Only permissions specified in the manifest may be requested.')
    // a user action first, as in Chrome (even for what it already holds)
    if (!userActions.takeFor(e, ses)) throw new Error('This function must be called during a user gesture')
    if (contains(e.extension, want)) return true
    if (asking.has(e.extension.id)) throw new Error('A permission request is already pending.')
    const current = grantedPermissions(e.extension)
    const added = {
      permissions: want.permissions.filter((p) => !current.permissions.includes(p) && opt.permissions.has(p)),
      origins: want.origins.filter((o) => !current.origins.includes(o) && originPatternCovered(o, opt.origins))
    }
    asking.add(e.extension.id)
    let allow: boolean
    try {
      const label = host.extensionLabel(ses, e.extension.id)
      // the extension's own page or popup that asked (a worker has none): the prompt goes to its window
      const from = e.type === 'frame' ? (e.sender as unknown as Electron.WebContents) : undefined
      allow = await host.askOptionalPermissions(ses, { id: e.extension.id, name: label.name, iconDataUrl: label.iconDataUrl }, [...added.permissions, ...added.origins], from)
    } finally {
      asking.delete(e.extension.id)
    }
    // the extension may have been turned off or removed while the question was up
    const ext = ses.extensions.getExtension(e.extension.id)
    if (!allow || !ext) return false
    const now = grantedPermissions(ext)
    save(ext, { permissions: [...new Set([...now.permissions, ...added.permissions])], origins: [...new Set([...now.origins, ...added.origins])] })
    router.sendEvent(ext.id, 'permissions.onAdded', added)
    return true
  })
  apiHandler(router, 'permissions.remove', (e, arg) => {
    const want = permissionsArg(arg)
    const m = e.extension.manifest as { permissions?: unknown; host_permissions?: unknown }
    const required = [...(Array.isArray(m.permissions) ? m.permissions : []), ...(Array.isArray(m.host_permissions) ? m.host_permissions : [])]
    if (want.permissions.some((p) => required.includes(p)) || want.origins.some((o) => required.includes(o))) throw new Error('You cannot remove required permissions.')
    const now = grantedPermissions(e.extension)
    const removed = { permissions: want.permissions.filter((p) => now.permissions.includes(p)), origins: want.origins.filter((o) => now.origins.includes(o)) }
    if (!removed.permissions.length && !removed.origins.length) return false
    save(e.extension, { permissions: now.permissions.filter((p) => !removed.permissions.includes(p)), origins: now.origins.filter((o) => !removed.origins.includes(o)) })
    // its menu items go with the permission that made them
    if (removed.permissions.includes('contextMenus') && !hasPermission(e.extension, 'contextMenus')) void removeAllMenus?.(e)
    router.sendEvent(e.extension.id, 'permissions.onRemoved', removed)
    return true
  })
}
