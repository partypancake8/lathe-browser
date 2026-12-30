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

/**
 * permissions a page hands to a frame of another site itself (allow="camera" on the frame; the engine refuses the
 * frame's request without it): the answer the person gave the page holds for that frame too, as in Chrome. Anything
 * else a frame of another site asks for (pointer lock, notifications...) never rests on the page's own answer.
 */
const DELEGATED = new Set([
  'media',
  'geolocation',
  'geolocation-approximate',
  'clipboard-read',
  'midi',
  'midiSysex',
  'idle-detection',
  'window-management',
  'local-fonts',
  'local-network',
  'local-network-access',
  'loopback-network'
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
  // Block or Reset in Site Settings also ends what was answered for frames the site is in, or has in it
  if (value !== 'allow') forgetFrameDecisions(origin, perm, ses)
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

// ----- frames of another site: an answer given to a site as a page of its own never holds for the same site inside a
// frame on another page (that page could hide the frame and use what the person allowed the site). A frame is answered
// for by the page around it, where that page hands the permission on (DELEGATED), or by an answer given for exactly
// this site in a frame on exactly that page. Those answers are kept in memory until swyr quits, for the profile (or
// private window) they were given in. Block and Reset end them in every regular profile, as they do a stored answer.

/** who asks: the asking frame's origin, and the origin of the page it is in ('' when that page has none) */
export interface Place {
  origin: string
  top: string
  /** a frame of another site than the page's */
  framed: boolean
  /** whether the page itself, and no third site, holds the frames of this origin (not set: not looked at) */
  ofPage?: () => boolean
}

/** one profile's (or private window's) answers for frames, and the app links allowed from them */
interface FrameAnswers {
  sites: Map<string, Decisions>
  links: Set<string>
}
const profileFrames = new Map<Session, FrameAnswers>()
const privateFrames = new WeakMap<Session, FrameAnswers>()

/** what an answer is kept (and a question told apart) under: the site, or a site in a frame on a page; never an origin */
export const scopeOf = (at: Place): string => (at.framed ? `${at.top} ${at.origin}` : at.origin)

/** whether answers for frames on this page are kept beyond the page: not for local files or pages without an origin */
export const keepsFrameAnswers = (top: string): boolean => Boolean(top) && top !== FILE_ORIGIN

/** the answers of the profile a session belongs to; without a session there are none, and none are kept */
function frameAnswers(ses: Session | null | undefined): FrameAnswers {
  if (!ses) return { sites: new Map(), links: new Set() }
  const all = privateSessions.has(ses) ? privateFrames : profileFrames
  let a = all.get(ses)
  if (!a) all.set(ses, (a = { sites: new Map(), links: new Set() }))
  return a
}

/** where Block and Reset reach: a private window's own answers, else every regular profile's (they share the stored ones) */
const reachOf = (ses: Session | null | undefined): FrameAnswers[] => (ses && privateSessions.has(ses) ? [frameAnswers(ses)] : [...profileFrames.values()])

/** whether an answer kept under this scope concerns a site, as the page around the frame or as the frame */
const concerns = (scope: string, origin: string): boolean => scope.split(' ').includes(origin)

/** Reset permissions of a site: everything answered for it in a frame, or for frames on its pages, is forgotten */
export function forgetFrameAnswers(origin: string, ses?: Session | null): void {
  for (const { sites, links } of reachOf(ses)) {
    for (const scope of [...sites.keys()]) if (concerns(scope, origin)) sites.delete(scope)
    for (const key of [...links]) if (concerns(key, origin)) links.delete(key)
  }
}

/** a deleted profile: its answers for frames are forgotten (an import can bring its session back) */
export function forgetProfileFrames(ses: Session): void {
  profileFrames.delete(ses)
}

export function setFrameDecision(at: Place, perm: SitePermission, value: PermissionDecision, ses?: Session | null): void {
  if (!at.framed || !at.origin || !keepsFrameAnswers(at.top)) return
  const map = frameAnswers(ses).sites
  map.set(scopeOf(at), { ...(map.get(scopeOf(at)) ?? {}), [perm]: value })
  decisionListener?.(at.origin, ses)
}

/** one answer given for a site in a frame on a page: a permission, or a kind of app link it may open */
export interface FrameAnswer {
  /** the frame's site */
  site: string
  /** the site of the page around it */
  page: string
  permission?: SitePermission
  scheme?: string
  decision: PermissionDecision
}

/** the answers in this profile (or private window) that concern a site, as the frame or as the page around it */
export function frameAnswersOf(origin: string, ses?: Session | null): FrameAnswer[] {
  const { sites, links } = frameAnswers(ses)
  const out: FrameAnswer[] = []
  for (const [scope, site] of sites) {
    if (!concerns(scope, origin)) continue
    const [page, frame] = scope.split(' ')
    for (const permission of SITE_PERMISSIONS) if (site[permission]) out.push({ site: frame, page, permission, decision: site[permission] })
  }
  for (const key of links) {
    if (!concerns(key, origin)) continue
    const [page, frame, scheme] = key.split(' ')
    out.push({ site: frame, page, scheme, decision: 'allow' })
  }
  return out
}

/** forget one of those answers: the frame asks again there */
export function forgetFrameAnswer(one: Pick<FrameAnswer, 'site' | 'page' | 'permission' | 'scheme'>, ses?: Session | null): boolean {
  const { sites, links } = frameAnswers(ses)
  const scope = `${one.page} ${one.site}`
  if (one.scheme !== undefined) return links.delete(`${scope} ${one.scheme}`)
  const site = sites.get(scope)
  if (!site || !one.permission || !site[one.permission]) return false
  delete site[one.permission]
  return true
}

function forgetFrameDecisions(origin: string, perm: SitePermission, ses?: Session | null): void {
  for (const { sites } of reachOf(ses)) for (const [scope, site] of sites) if (concerns(scope, origin)) delete site[perm]
}

/**
 * the decisions that hold for a request: the site's own on its own page and in frames of its own; for a frame of
 * another site, a Block of any of the two sites or the pair, else an Allow of the pair or of the page that hands the
 * permission on. The page's Allow does not hold where a third site is between the two (ofPage): that site could hand it
 * on to one that no prompt names
 */
export function decisionsAt(core: Core, at: Place, permission: string, ses?: Session | null): Decisions {
  const own = decisions(core, at.origin, ses)
  if (!at.framed) return own
  const top = at.top ? decisions(core, at.top, ses) : {}
  const pair = keepsFrameAnswers(at.top) ? (frameAnswers(ses).sites.get(scopeOf(at)) ?? {}) : {}
  const out: Decisions = {}
  for (const p of SITE_PERMISSIONS) {
    if (own[p] === 'deny' || top[p] === 'deny' || pair[p] === 'deny') out[p] = 'deny'
    else if (pair[p] === 'allow' || (DELEGATED.has(permission) && top[p] === 'allow' && at.ofPage?.() !== false)) out[p] = 'allow'
  }
  return out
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
  // Block or Forget also ends what was allowed for frames the site is in, or has in it
  if (value !== 'allow') for (const { links } of reachOf(ses)) for (const key of [...links]) if (key.endsWith(` ${scheme}`) && concerns(key, origin)) links.delete(key)
  if (ses && privateSessions.has(ses)) {
    let map = privateAppLinks.get(ses)
    if (!map) privateAppLinks.set(ses, (map = new Map()))
    const site = next(map.get(origin))
    if (Object.keys(site).length) map.set(origin, site)
    else map.delete(origin)
    core.store.notify()
    decisionListener?.(origin, ses)
    return true
  }
  core.store.update((s) => {
    const all = { ...(s.settings.appLinks ?? {}) }
    const site = next(all[origin])
    if (Object.keys(site).length) all[origin] = site
    else delete all[origin]
    s.settings.appLinks = all
  })
  decisionListener?.(origin, ses)
  return true
}

/**
 * a closed private window: its answers for sites, for frames and for app links are forgotten. The session stays marked
 * as private, so that an answer that came late would still not be saved
 */
export function forgetPrivateAnswers(ses: Session): void {
  privateDecisions.delete(ses)
  privateFrames.delete(ses)
  privateAppLinks.delete(ses)
}

// a remembered Allow of a site's app links holds in a frame on another page only when it was given there (in memory,
// like the answers for frames above, per profile); Block holds for the site everywhere

export function allowFrameAppLink(at: Place, scheme: string, ses?: Session | null): void {
  if (at.framed && isWebOrigin(at.origin) && keepsFrameAnswers(at.top) && SCHEME.test(scheme) && !neverAppScheme(scheme)) frameAnswers(ses).links.add(`${scopeOf(at)} ${scheme}`)
}

/** the remembered answer for one link scheme where it is asked */
export function appLinkDecisionAt(core: Core, at: Place, scheme: string, ses?: Session | null): PermissionDecision | undefined {
  const own = appLinkDecision(core, at.origin, scheme, ses)
  if (!at.framed || own === 'deny') return own
  return keepsFrameAnswers(at.top) && frameAnswers(ses).links.has(`${scopeOf(at)} ${scheme}`) ? 'allow' : undefined
}

/** the remembered answer for a request: allow when every permission it needs is allowed, deny when any is blocked */
export function remembered(site: Decisions, perms: SitePermission[]): boolean | null {
  if (perms.some((p) => site[p] === 'deny')) return false
  if (perms.length && perms.every((p) => site[p] === 'allow')) return true
  return null
}

/** the synchronous permission check (navigator.permissions, Notification.permission): granted only once allowed */
export function checkPolicy(core: Core, permission: string, origin: string, mediaType: string | undefined, ses?: Session | null, at: Place = { origin, top: origin, framed: false }): boolean {
  const policy = requestPolicy(permission, origin, mediaType && mediaType !== 'unknown' ? [mediaType] : undefined)
  if (policy !== 'ask') return policy === 'allow'
  const perms = permissionsFor(permission, mediaType && mediaType !== 'unknown' ? [mediaType] : undefined)
  return remembered(decisionsAt(core, at, permission, ses), perms) === true
}
