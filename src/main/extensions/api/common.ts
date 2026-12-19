// Shared plumbing for swyr's extension API handlers, which run on the electron-chrome-extensions router of each
// profile session (the same crx-msg channel the library uses). Replies that are errors travel as
// { [API_ERROR_KEY]: message }; the swyr extension preloads turn them into chrome.runtime.lastError or a rejected
// promise, like Chrome. Every handler checks that the caller really is a page or the service worker of the extension
// it names (the extension id in a crx-msg is the caller's own claim).
import type { BaseWindow, Session, WebContents } from 'electron'
import { isHostPermission, matchesPattern, originPatternCovered } from './patterns'

export const API_ERROR_KEY = '__swyrApiError'

export type ApiError = { [API_ERROR_KEY]: string }
export const apiError = (message: string): ApiError => ({ [API_ERROR_KEY]: message })

/** the caller as the router hands it over: a frame's webContents, or a service worker */
export interface ApiSender {
  send(channel: string, ...args: unknown[]): void
  isDestroyed?: () => boolean
  getURL?: () => string
  scope?: string
  session?: Session
  id?: number
}

export interface ApiEvent {
  type: 'frame' | 'service-worker'
  sender: ApiSender
  extension: Electron.Extension
}

export interface Router {
  handle(name: string, cb: (event: ApiEvent, ...args: unknown[]) => unknown, opts?: { permission?: string; extensionContext?: boolean; allowRemote?: boolean }): void
  sendEvent(extensionId: string | undefined, eventName: string, ...args: unknown[]): void
  broadcastEvent(eventName: string, ...args: unknown[]): void
}

/** the parts of the library's tab store the handlers use */
export interface Store {
  tabs: Set<WebContents>
  windows: Set<BaseWindow>
  lastFocusedWindowId?: number
  tabToWindow: WeakMap<WebContents, BaseWindow>
  tabDetailsCache: Map<number, Record<string, unknown>>
  getTabById(id: number): WebContents | undefined
  getWindowById(id: number): BaseWindow | undefined
  getLastFocusedWindow(): BaseWindow | null | undefined
  getActiveTabFromWindow(win: BaseWindow): WebContents | undefined
  getActiveTabOfCurrentWindow(): WebContents | undefined
}

export interface LibraryContext {
  router: Router
  session: Session
  store: Store
}

/** the library's tabs API, for tab details */
export interface TabsInternals {
  getTabDetails(tab: WebContents): Record<string, unknown>
  createTabDetails(tab: WebContents): Record<string, unknown>
  onUpdated(tabId: number): void
}

export function callerUrl(sender: ApiSender): string {
  try {
    if (typeof sender.scope === 'string') return sender.scope
    return sender.getURL?.() ?? ''
  } catch {
    return ''
  }
}

/** whether the caller is the extension it claims to be: its service worker, or a page of that extension */
export function callerIs(event: ApiEvent): boolean {
  const id = event.extension?.id
  if (!id) return false
  return callerUrl(event.sender).startsWith(`chrome-extension://${id}/`)
}

/** the callbacks apiHandler registered: swyr's own handlers, as opposed to the extensions library's (libraryGates.ts) */
export const swyrCallbacks = new WeakSet<(...a: never[]) => unknown>()

/**
 * registers a handler that verifies the caller and turns a thrown error into an error reply; permission: the
 * permission the API needs (Chrome hides the API from extensions without it), from the manifest or granted later
 * through permissions.request
 */
export function apiHandler(router: Router, name: string, fn: (event: ApiEvent, ...args: unknown[]) => unknown, permission?: string): void {
  const cb = async (event: ApiEvent, ...args: unknown[]): Promise<unknown> => {
    if (!callerIs(event)) return apiError(`${name} was called from outside its extension.`)
    if (permission && !hasPermission(event.extension, permission)) return apiError(`${name} requires an extension with ${permission} permissions`)
    try {
      return await fn(event, ...args)
    } catch (err) {
      return apiError(err instanceof Error ? err.message : String(err))
    }
  }
  swyrCallbacks.add(cb)
  router.handle(name, cb)
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** permissions granted at run time through permissions.request (api/permissions.ts), per extension in a session */
export interface GrantedPermissions {
  permissions: string[]
  origins: string[]
}

/** the extension objects of each session, so a gate that only has the extension knows whose grants apply */
const sessionOfExtension = new WeakMap<object, Session>()
let grantsOf: ((ses: Session, extensionId: string) => GrantedPermissions | undefined) | null = null

/** where the gates read run-time grants from (set once by the permissions API) */
export function useGrantedPermissions(fn: (ses: Session, extensionId: string) => GrantedPermissions | undefined): void {
  grantsOf = fn
}

/**
 * every extension object the session hands out (the router's event.extension, getExtension in the gates) is marked
 * with its session, so its run-time grants are found; an unmarked object counts with its manifest only
 */
export function markExtensionSession(ses: Session): void {
  const exts = ses.extensions as Electron.Extensions & { __swyrMarked?: boolean }
  if (exts.__swyrMarked) return
  exts.__swyrMarked = true
  const get = exts.getExtension.bind(exts)
  const all = exts.getAllExtensions.bind(exts)
  exts.getExtension = (id: string): Electron.Extension | null => {
    const ext = get(id)
    if (ext) sessionOfExtension.set(ext, ses)
    return ext
  }
  exts.getAllExtensions = (): Electron.Extension[] => {
    const list = all()
    for (const ext of list) sessionOfExtension.set(ext, ses)
    return list
  }
}

/** the extension's run-time grants, still declared as optional in its manifest (an update can drop them) */
export function grantedPermissions(ext: Electron.Extension): GrantedPermissions {
  const ses = sessionOfExtension.get(ext)
  const g = ses && grantsOf ? grantsOf(ses, ext.id) : undefined
  if (!g) return { permissions: [], origins: [] }
  const m = ext.manifest as { optional_permissions?: unknown; optional_host_permissions?: unknown }
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const optional = new Set([...strings(m.optional_permissions), ...strings(m.optional_host_permissions)])
  // a granted site counts while an optional pattern still covers it (a narrower site under a wider pattern included)
  const optionalSites = [...optional].filter((p) => isHostPermission(p))
  return { permissions: g.permissions.filter((p) => optional.has(p)), origins: g.origins.filter((o) => originPatternCovered(o, optionalSites)) }
}

/** whether the extension holds an API permission: in its manifest, or granted through permissions.request */
export function hasPermission(ext: Electron.Extension, permission: string): boolean {
  const m = ext.manifest as { permissions?: unknown; host_permissions?: unknown }
  if (Array.isArray(m.permissions) && m.permissions.includes(permission)) return true
  return grantedPermissions(ext).permissions.includes(permission)
}

/**
 * the host permissions swyr honours for an extension: <all_urls> and patterns for web, ftp and file URLs only (a
 * pattern naming swyr://, chrome-extension:// or any other scheme grants nothing), from the manifest and granted
 * through permissions.request
 */
export function hostPermissions(ext: Electron.Extension): string[] {
  const m = ext.manifest as { permissions?: unknown; host_permissions?: unknown; manifest_version?: number }
  const list = Array.isArray(m.host_permissions) ? m.host_permissions : []
  // MV2 lists hosts among the permissions
  const legacy = m.manifest_version === 2 && Array.isArray(m.permissions) ? m.permissions.filter((p) => typeof p === 'string' && (p.includes('://') || p === '<all_urls>')) : []
  return [...list, ...legacy, ...grantedPermissions(ext).origins].filter(isHostPermission)
}

/** whether one of the extension's host permissions matches `url` */
export function hostPermissionFor(ext: Electron.Extension, url: string): boolean {
  return hostPermissions(ext).some((p) => matchesPattern(p, url))
}
