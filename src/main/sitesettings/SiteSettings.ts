// Site permissions: what each Electron permission request means for swyr, and the decisions remembered per origin.
// Regular profiles keep decisions in settings.sitePermissions (Site Settings lists, changes and resets them);
// private windows keep them in memory for the life of the window. The prompt itself is in PermissionPrompts.ts.
// Type imports only, so tests/unit-3a.mjs and tests/security.mjs can load this file directly.
import type { Session } from 'electron'
import type { PermissionDecision, SitePermission } from '@shared/types'
import type { Core } from '../windows/WindowManager'

export const SITE_PERMISSIONS: SitePermission[] = [
  'camera',
  'microphone',
  'notifications',
  'location',
  'clipboard',
  'midi',
  'pointerLock',
  'keyboardLock',
  'idleDetection',
  'windowManagement',
  'localFonts',
  'localNetwork',
  'popups',
  'screen'
]

/** permissions Chrome grants without asking: allowed for every site */
export const AUTO_ALLOW = new Set([
  'clipboard-sanitized-write',
  'fullscreen',
  'mediaKeySystem',
  'persistent-storage',
  'screen-wake-lock',
  'background-sync',
  'background-fetch',
  'periodic-background-sync',
  'sensors',
  'speaker-selection',
  'storage-access',
  'top-level-storage-access',
  // the File System Access API asks through the file picker itself
  'fileSystem'
])

/** the swyr permission names an Electron permission request stands for ([] when it never prompts) */
export function permissionsFor(permission: string, mediaTypes?: string[]): SitePermission[] {
  switch (permission) {
    case 'media': {
      const out: SitePermission[] = []
      const types = mediaTypes && mediaTypes.length ? mediaTypes : ['audio', 'video']
      if (types.includes('video')) out.push('camera')
      if (types.includes('audio')) out.push('microphone')
      return out
    }
    case 'notifications':
      return ['notifications']
    case 'geolocation':
    case 'geolocation-approximate':
      return ['location']
    case 'clipboard-read':
    case 'deprecated-sync-clipboard-read':
      return ['clipboard']
    case 'midi':
    case 'midiSysex':
      return ['midi']
    case 'pointerLock':
      return ['pointerLock']
    case 'keyboardLock':
      return ['keyboardLock']
    case 'idle-detection':
      return ['idleDetection']
    case 'window-management':
      return ['windowManagement']
    case 'local-fonts':
      return ['localFonts']
    case 'display-capture':
      return ['screen']
    case 'local-network':
    case 'local-network-access':
    case 'loopback-network':
      return ['localNetwork']
    default:
      return []
  }
}

/** what to do with a request before looking at remembered decisions */
export function requestPolicy(permission: string, origin: string, mediaTypes?: string[]): 'allow' | 'deny' | 'ask' {
  if (!origin) return 'deny'
  if (permission === 'openExternal') return 'deny'
  if (AUTO_ALLOW.has(permission)) return 'allow'
  const perms = permissionsFor(permission, mediaTypes)
  if (!perms.length) return 'deny'
  // swyr's own pages: media and notifications without a prompt; nothing else
  if (origin.startsWith('swyr://')) return perms.every((p) => p === 'camera' || p === 'microphone' || p === 'notifications' || p === 'clipboard') ? 'allow' : 'deny'
  // extensions declare what they use in their manifest, as in Chrome
  if (origin.startsWith('chrome-extension://')) return perms.every((p) => p === 'notifications' || p === 'clipboard') ? 'allow' : 'deny'
  return 'ask'
}

/**
 * the origin a permission is decided for: scheme://host for swyr's own pages and extension pages (the URL standard
 * gives every URL of those schemes the same opaque origin "null"), 'file://' for local files, the URL's origin for
 * web pages, and '' for anything without one (data:, about:, an opaque origin). The same rule as originOf in
 * security/urlPolicy.ts (both files load without imports in the unit tests; tests/security-hunt-e2e.mjs holds them
 * to the same answers).
 */
export function originOf(url: string | undefined): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    if (u.protocol === 'file:') return 'file://'
    if (u.protocol === 'swyr:' || u.protocol === 'chrome-extension:') return u.host ? `${u.protocol}//${u.host.toLowerCase()}` : ''
    return u.origin === 'null' ? '' : u.origin
  } catch {
    return ''
  }
}

type Decisions = Partial<Record<SitePermission, PermissionDecision>>

/** private window decisions: per session, in memory only */
const privateDecisions = new WeakMap<Session, Map<string, Decisions>>()
const privateSessions = new WeakSet<Session>()

export function markPrivateSession(ses: Session): void {
  privateSessions.add(ses)
}

export const isPrivateSession = (ses: Session | undefined | null): boolean => Boolean(ses && privateSessions.has(ses))

/**
 * every local file shares the origin 'file://': a decision kept for it would hold for every local or downloaded
 * file, so none is kept (PermissionPrompts.ts keeps a file's answer for that one document instead)
 */
const FILE_ORIGIN = 'file://'

export function decisions(core: Core, origin: string, ses?: Session | null): Decisions {
  if (origin === FILE_ORIGIN) return {}
  if (ses && privateSessions.has(ses)) return privateDecisions.get(ses)?.get(origin) ?? {}
  return core.store.state.settings.sitePermissions?.[origin] ?? {}
}

/** told after a decision changed (PermissionPrompts.ts passes the new state to the site's open pages) */
let decisionListener: ((origin: string, ses: Session | null | undefined) => void) | null = null

export function onDecisionChange(fn: (origin: string, ses: Session | null | undefined) => void): void {
  decisionListener = fn
}

export function setDecision(core: Core, origin: string, perm: SitePermission, value: PermissionDecision | null, ses?: Session | null): void {
  storeDecision(core, origin, perm, value, ses)
  decisionListener?.(origin, ses)
}

function storeDecision(core: Core, origin: string, perm: SitePermission, value: PermissionDecision | null, ses?: Session | null): void {
  if (origin === FILE_ORIGIN) return
  if (ses && privateSessions.has(ses)) {
    let map = privateDecisions.get(ses)
    if (!map) privateDecisions.set(ses, (map = new Map()))
    const site = { ...(map.get(origin) ?? {}) }
    if (value) site[perm] = value
    else delete site[perm]
    if (Object.keys(site).length) map.set(origin, site)
    else map.delete(origin)
    core.store.notify()
    return
  }
  core.store.update((s) => {
    const all = { ...(s.settings.sitePermissions ?? {}) }
    const site = { ...(all[origin] ?? {}) }
    if (value) site[perm] = value
    else delete site[perm]
    if (Object.keys(site).length) all[origin] = site
    else delete all[origin]
    s.settings.sitePermissions = all
  })
}

/** decisions stored for every local file at once (by earlier versions) are dropped */
export function dropFileDecisions(core: Core): void {
  if (!core.store.state.settings.sitePermissions?.[FILE_ORIGIN]) return
  core.store.update((s) => {
    const all = { ...(s.settings.sitePermissions ?? {}) }
    delete all[FILE_ORIGIN]
    s.settings.sitePermissions = all
  })
}

// ----- app links: a remembered answer is per site and per link scheme ("always allow this site to open links of
// this type"), never for every app at once. Regular profiles keep them in settings.appLinks, private windows in memory.

export type AppLinkDecisions = Record<string, PermissionDecision>
const privateAppLinks = new WeakMap<Session, Map<string, AppLinkDecisions>>()
const SCHEME = /^[a-z][a-z0-9+.-]{0,63}$/

/** the schemes never handed off (urlPolicy.ts, passed in by PermissionPrompts.ts so this file keeps no imports) */
let neverAppScheme: (scheme: string) => boolean = () => true

export function setNeverAppSchemes(fn: (scheme: string) => boolean): void {
  neverAppScheme = fn
}

/** an http or https origin written exactly as the URL standard writes it (scheme, host, port; no path) */
export function isWebOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string' || origin.length > 2048) return false
  try {
    const u = new URL(origin)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === origin
  } catch {
    return false
  }
}

export function appLinkDecisions(core: Core, origin: string, ses?: Session | null): AppLinkDecisions {
  if (ses && privateSessions.has(ses)) return privateAppLinks.get(ses)?.get(origin) ?? {}
  return core.store.state.settings.appLinks?.[origin] ?? {}
}

export function appLinkDecision(core: Core, origin: string, scheme: string, ses?: Session | null): PermissionDecision | undefined {
  const d = appLinkDecisions(core, origin, ses)
  return Object.prototype.hasOwnProperty.call(d, scheme) ? d[scheme] : undefined
}

/** remember (or forget, value null) the answer for one site and one link scheme */
export function setAppLinkDecision(core: Core, origin: string, scheme: string, value: PermissionDecision | null, ses?: Session | null): boolean {
  if (!isWebOrigin(origin) || !SCHEME.test(scheme)) return false
  // a scheme that is never handed off is never stored as allowed (Block and forgetting are fine)
  if (value === 'allow' && neverAppScheme(scheme)) return false
  const next = (cur: AppLinkDecisions | undefined): AppLinkDecisions => {
    const site = { ...(cur ?? {}) }
    if (value) site[scheme] = value
    else delete site[scheme]
    return site
  }
  if (ses && privateSessions.has(ses)) {
    let map = privateAppLinks.get(ses)
    if (!map) privateAppLinks.set(ses, (map = new Map()))
    const site = next(map.get(origin))
    if (Object.keys(site).length) map.set(origin, site)
    else map.delete(origin)
    core.store.notify()
    return true
  }
  core.store.update((s) => {
    const all = { ...(s.settings.appLinks ?? {}) }
    const site = next(all[origin])
    if (Object.keys(site).length) all[origin] = site
    else delete all[origin]
    s.settings.appLinks = all
  })
  return true
}

/** the remembered answer for a request: allow when every permission it needs is allowed, deny when any is blocked */
export function remembered(site: Decisions, perms: SitePermission[]): boolean | null {
  if (perms.some((p) => site[p] === 'deny')) return false
  if (perms.length && perms.every((p) => site[p] === 'allow')) return true
  return null
}

/** the synchronous permission check (navigator.permissions, Notification.permission): granted only once allowed */
export function checkPolicy(core: Core, permission: string, origin: string, mediaType: string | undefined, ses?: Session | null): boolean {
  const policy = requestPolicy(permission, origin, mediaType && mediaType !== 'unknown' ? [mediaType] : undefined)
  if (policy !== 'ask') return policy === 'allow'
  const perms = permissionsFor(permission, mediaType && mediaType !== 'unknown' ? [mediaType] : undefined)
  return remembered(decisions(core, origin, ses), perms) === true
}
