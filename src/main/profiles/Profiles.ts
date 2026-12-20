// One session per profile, with Chrome's user agent and client hints (ChromeIdentity) and the swyr:// protocol.
// Persistent profiles use persist:profile-<id>; private windows use an in-memory incognito-<n> partition.
import { app, nativeImage, net, session, type ClientRequest, type Session } from 'electron'
import type { PersistedState, Profile } from '@shared/types'
import { handleProtocol } from '../protocol/Protocol'
import { newId } from '../util/id'
import { applyChromeIdentity, chromeLikeUserAgent } from './ChromeIdentity'
import { attachUiPermissions } from '../sitesettings/PermissionPrompts'
import { discardSessionCookies, trackSessionCookies } from './SessionCookies'
import { iconRequestHost, isInternalAddress, isInternalHost } from '../extensions/api/patterns'
import { isIP } from 'node:net'

export { chromeLikeUserAgent } from './ChromeIdentity'

const sessions = new Map<string, Session>()
const profilesById = new Map<string, Profile>()
const partitions = new WeakMap<Session, string>()
type SessionHook = (ses: Session, profile: Profile) => void
const hooks: SessionHook[] = []

/** extension point: extensions, ad blocking and downloads attach per session here */
export function onProfileSession(hook: SessionHook): void {
  hooks.push(hook)
  for (const [id, ses] of sessions) hook(ses, profilesById.get(id)!)
}

export function partitionFor(profile: Profile): string {
  return profile.partition || `persist:profile-${profile.id}`
}

export function profileSession(profile: Profile): Session {
  const existing = sessions.get(profile.id)
  if (existing) return existing
  const partition = partitionFor(profile)
  const ses = session.fromPartition(partition)
  partitions.set(ses, partition)
  applyChromeIdentity(ses)
  handleProtocol(ses)
  // nothing is granted until the prompting handlers (sitesettings/PermissionPrompts.ts) attach through the hooks below
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  sessions.set(profile.id, ses)
  profilesById.set(profile.id, profile)
  // session-only cookies come back after a relaunch (never for a private window)
  if (!profile.incognito) trackSessionCookies(ses)
  for (const hook of hooks) {
    try {
      hook(ses, profile)
    } catch (err) {
      console.error('[swyr] session hook failed', err)
    }
  }
  return ses
}

/** the sessions created so far, by profile id */
export function liveSessions(): Map<string, Session> {
  return sessions
}

export function profileOf(ses: Session): Profile | undefined {
  for (const [id, s] of sessions) if (s === ses) return profilesById.get(id)
  return undefined
}

/** the partition string a session was created from ('' for the default session) */
export function partitionOf(ses: Session | undefined): string {
  if (!ses) return ''
  return partitions.get(ses) ?? (ses === session.defaultSession ? '' : 'unknown')
}

/**
 * drop a profile's session from the cache, clearing its data when asked (profile delete, private window close). A
 * persistent profile whose session was not opened in this run is opened just to clear what it kept on disk (partition:
 * the profile's), then left alone.
 */
export async function forgetProfileSession(profileId: string, clear: boolean, partition?: string): Promise<void> {
  let ses = sessions.get(profileId)
  sessions.delete(profileId)
  profilesById.delete(profileId)
  if (!ses && clear && partition?.startsWith('persist:')) {
    try {
      ses = session.fromPartition(partition)
    } catch {
      ses = undefined
    }
  }
  if (ses && clear) {
    try {
      await discardSessionCookies(ses)
      await ses.clearStorageData()
      await ses.clearCache()
    } catch {
      /* ignore */
    }
  }
}

export function makeProfile(name: string): Profile {
  const id = newId('profile')
  return { id, name, partition: `persist:profile-${id}`, createdAt: Date.now() }
}

let incognitoCounter = 0
export function makeIncognitoProfile(): Profile {
  incognitoCounter += 1
  return { id: newId('private'), name: 'Private', partition: `incognito-${incognitoCounter}`, createdAt: Date.now(), incognito: true }
}

/** profiles a user can pick for a space (private window profiles excluded) */
export function regularProfiles(s: PersistedState): Profile[] {
  return s.profiles.filter((p) => !p.incognito)
}

export function setupDefaultSession(): void {
  app.userAgentFallback = chromeLikeUserAgent(app.userAgentFallback)
  applyChromeIdentity(session.defaultSession)
  handleProtocol(session.defaultSession)
  // the default session only shows swyr's own UI (shell, overlay)
  attachUiPermissions(session.defaultSession)
}

/**
 * a private tab's icon reader. Limits: an icon of at most PRIVATE_ICON_BYTES (read as a stream and cut off the moment
 * it passes, whatever its content-length says), PRIVATE_ICON_READS reads at once per private session (a tab waits
 * with its newest icon only; a newer icon of the same tab aborts the older read), PRIVATE_ICON_REDIRECTS redirects,
 * each hop checked, and PRIVATE_ICON_CACHE inline icons kept per session: at most 64 x 200,000 characters, about
 * 12.8 MB, in the worst case
 */
const PRIVATE_ICON_BYTES = 256 * 1024
const PRIVATE_ICON_DATA = 200_000
const PRIVATE_ICON_TIMEOUT_MS = 15_000
const PRIVATE_ICON_READS = 2
const PRIVATE_ICON_REDIRECTS = 3
const PRIVATE_ICON_CACHE = 64

/** an image's type by its first bytes (PNG, GIF, JPEG, ICO, BMP, WebP, SVG); null for anything else */
function iconType(b: Buffer): string | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'image/png'
  if (b.length >= 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b.readUInt32LE(0) === 0x00010000) return 'image/x-icon'
  if (b.length >= 2 && b.toString('latin1', 0, 2) === 'BM') return 'image/bmp'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(b.toString('utf8', 0, Math.min(b.length, 1024)))) return 'image/svg+xml'
  return null
}

/**
 * whether the reader may ask for `url`: the extension icon reader's rule (extensions/api/favicon.ts). Nothing on this
 * machine or the local network, by its name and by every address it resolves to, except the host of the tab's own page
 */
async function iconHostAllowed(ses: Session, url: string, pageHost: string): Promise<boolean> {
  const host = iconRequestHost(url)
  if (!host) return false
  if (host === pageHost) return true
  if (isInternalHost(host)) return false
  if (isIP(host)) return true
  try {
    const addresses = (await ses.resolveHost(host)).endpoints.map((e) => e.address)
    return addresses.length > 0 && !addresses.some((a) => isInternalAddress(a))
  } catch {
    return false
  }
}

/**
 * one request for `url` through the tab's own in-memory session, without cookies or credentials either way and without
 * a cache, never following a redirect itself: the body (read as it arrives and cut off the moment it passes
 * PRIVATE_ICON_BYTES, whatever its content-length says) or the redirect target
 */
function requestIconOnce(ses: Session, url: string, signal: AbortSignal): Promise<{ body: Buffer } | { redirect: string } | null> {
  return new Promise((resolve) => {
    let req: ClientRequest
    let settled = false
    const finish = (v: { body: Buffer } | { redirect: string } | null): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', stop)
      if (!v || !('body' in v)) {
        try {
          req.abort()
        } catch {
          /* already over */
        }
      }
      resolve(v)
    }
    const stop = (): void => finish(null)
    if (signal.aborted) return resolve(null)
    try {
      req = net.request({ url, session: ses, credentials: 'omit', useSessionCookies: false, redirect: 'manual', cache: 'no-store' })
    } catch {
      return resolve(null)
    }
    signal.addEventListener('abort', stop)
    req.on('redirect', (_status, _method, next) => finish({ redirect: next }))
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) return finish(null)
      const declared = Number([res.headers['content-length']].flat()[0])
      if (declared > PRIVATE_ICON_BYTES) return finish(null)
      const parts: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > PRIVATE_ICON_BYTES) return finish(null)
        parts.push(chunk)
      })
      res.on('end', () => finish({ body: Buffer.concat(parts) }))
      res.on('error', () => finish(null))
      res.on('aborted', () => finish(null))
    })
    req.on('error', () => finish(null))
    req.on('abort', () => finish(null))
    req.end()
  })
}

/** the icon's bytes, every redirect (at most PRIVATE_ICON_REDIRECTS) followed here with each hop checked; null when it may not or cannot be read */
async function fetchPrivateIcon(ses: Session, url: string, pageHost: string, signal: AbortSignal): Promise<Buffer | null> {
  let at = url
  for (let hop = 0; hop <= PRIVATE_ICON_REDIRECTS; hop++) {
    if (!(await iconHostAllowed(ses, at, pageHost)) || signal.aborted) return null
    const r = await requestIconOnce(ses, at, signal)
    if (!r) return null
    if ('body' in r) return r.body
    try {
      at = new URL(r.redirect, at).href
    } catch {
      return null
    }
  }
  return null
}

async function readPrivateIcon(ses: Session, url: string, pageHost: string, ctl: AbortController): Promise<string | null> {
  const timer = setTimeout(() => ctl.abort(), PRIVATE_ICON_TIMEOUT_MS)
  try {
    const buf = await fetchPrivateIcon(ses, url, pageHost, ctl.signal)
    if (!buf?.length) return null
    const type = iconType(buf)
    if (!type) return null
    const inline = `data:${type};base64,${buf.toString('base64')}`
    if (inline.length <= PRIVATE_ICON_DATA) return inline
    // too big to keep inline: a small copy, when it decodes
    const img = nativeImage.createFromBuffer(buf)
    if (img.isEmpty()) return null
    const small = img.resize({ width: 32, height: 32, quality: 'best' }).toDataURL()
    return small.length <= PRIVATE_ICON_DATA ? small : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface IconJob {
  tab: number
  url: string
  pageHost: string
  ctl: AbortController
  done: (v: string | null) => void
}

/** one private session's icon reads: a few at once, the newest icon of each tab waiting, the icons read kept */
class IconLane {
  private readonly cache = new Map<string, string>()
  private readonly running = new Set<IconJob>()
  private readonly waiting = new Map<number, IconJob>()
  constructor(private readonly ses: Session) {}

  ask(tab: number, url: string, pageHost: string): Promise<string | null> {
    // a tab's newer icon replaces its older one, read or waiting
    for (const j of this.running) if (j.tab === tab) j.ctl.abort()
    this.waiting.get(tab)?.done(null)
    this.waiting.delete(tab)
    const key = `${pageHost} ${url}`
    const hit = this.cache.get(key)
    if (hit !== undefined) {
      this.cache.delete(key)
      this.cache.set(key, hit)
      return Promise.resolve(hit)
    }
    return new Promise((done) => {
      this.waiting.set(tab, { tab, url, pageHost, ctl: new AbortController(), done })
      this.pump()
    })
  }

  private pump(): void {
    while (this.running.size < PRIVATE_ICON_READS && this.waiting.size) {
      const [tab, job] = this.waiting.entries().next().value as [number, IconJob]
      this.waiting.delete(tab)
      this.running.add(job)
      void readPrivateIcon(this.ses, job.url, job.pageHost, job.ctl).then((v) => {
        this.running.delete(job)
        const value = job.ctl.signal.aborted ? null : v
        if (value !== null) {
          const key = `${job.pageHost} ${job.url}`
          this.cache.set(key, value)
          if (this.cache.size > PRIVATE_ICON_CACHE) this.cache.delete(this.cache.keys().next().value as string)
        }
        job.done(value)
        this.pump()
      })
    }
  }
}

const iconLanes = new WeakMap<Session, IconLane>()

/**
 * a private tab's icon as an inline (data:) address, read in the main process through the tab's own in-memory
 * session: swyr's sidebar, toolbar and command bar run in the shared default session, kept on disk, so a private
 * page's icon address is never handed to them (they would fetch it there, with that session's cookies, and keep it
 * in its cache and cookie jar after the private window is gone). `tab` names the asking tab (its newest icon wins),
 * `pageUrl` its page (whose own host may be local).
 */
export function privateIcon(ses: Session, url: string, pageUrl: string, tab: number): Promise<string | null> {
  let lane = iconLanes.get(ses)
  if (!lane) iconLanes.set(ses, (lane = new IconLane(ses)))
  return lane.ask(tab, url, iconRequestHost(pageUrl) ?? '')
}
