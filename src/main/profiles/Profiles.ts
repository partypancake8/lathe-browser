// One session per profile, with Chrome's user agent and client hints (ChromeIdentity) and the swyr:// protocol.
// Persistent profiles use persist:profile-<id>; private windows use an in-memory incognito-<n> partition.
import { app, nativeImage, session, type Session } from 'electron'
import type { PersistedState, Profile } from '@shared/types'
import { handleProtocol } from '../protocol/Protocol'
import { newId } from '../util/id'
import { runStep } from '../util/errorLog'
import { applyChromeIdentity, chromeLikeUserAgent } from './ChromeIdentity'
import { attachUiPermissions } from '../sitesettings/PermissionPrompts'
import { discardSessionCookies, trackSessionCookies } from './SessionCookies'
import { iconRequestHost } from '../extensions/api/patterns'
import { readIconBytes } from '../network/IconRead'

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
 * the profile's), then left alone. An error in one step is reported and the next one still runs. The clearing starts
 * once `before` has settled (what could still write to the session is being stopped). Idle connections are closed too:
 * one made past a certificate warning would be used again by a profile that an import brings back.
 */
export async function forgetProfileSession(profileId: string, clear: boolean, partition?: string, before?: Promise<void>): Promise<void> {
  let ses = sessions.get(profileId)
  sessions.delete(profileId)
  profilesById.delete(profileId)
  runStep(() => {
    if (ses) disposePrivateIcons(ses)
  })
  if (!ses && clear && partition?.startsWith('persist:')) {
    try {
      ses = session.fromPartition(partition)
    } catch {
      ses = undefined
    }
  }
  if (ses && clear) {
    const opened = ses
    for (const step of [() => before, () => opened.closeAllConnections(), () => opened.clearAuthCache(), () => discardSessionCookies(opened), () => opened.clearStorageData(), () => opened.clearCache()]) {
      try {
        await step()
      } catch (err) {
        console.error('[swyr] clearing the session of a closed profile failed', err)
      }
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

/** the icon's bytes through the tab's own session, by the rules every icon read of swyr's follows (network/IconRead.ts) */
async function readPrivateIcon(ses: Session, url: string, pageHost: string, signal: AbortSignal): Promise<string | null> {
  try {
    const buf = await readIconBytes(ses, url, pageHost, { maxBytes: PRIVATE_ICON_BYTES, maxRedirects: PRIVATE_ICON_REDIRECTS, signal })
    if (!buf?.length || signal.aborted) return null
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
  }
}

/** how long one private icon read may hold its slot (test runs may shorten it: SWYR_TEST_ICON_TIMEOUT_MS) */
function privateIconTimeoutMs(): number {
  const n = process.env.SWYR_TEST === '1' ? Number(process.env.SWYR_TEST_ICON_TIMEOUT_MS) : NaN
  return Number.isFinite(n) && n > 0 ? n : PRIVATE_ICON_TIMEOUT_MS
}

interface IconJob {
  tab: number
  url: string
  pageHost: string
  ctl: AbortController
  done: (v: string | null) => void
}

/**
 * one private session's icon reads: a few at once, the newest icon of each tab waiting, the icons read kept until the
 * session is let go (disposePrivateIcons). A read holds its slot until it ends, is replaced by a newer icon of its tab
 * or its time is up, whichever comes first: the slot is freed then, whatever the lookup or connection is still doing.
 */
class IconLane {
  private readonly cache = new Map<string, string>()
  private readonly running = new Set<IconJob>()
  private readonly waiting = new Map<number, IconJob>()
  private disposed = false
  constructor(private readonly ses: Session) {}

  ask(tab: number, url: string, pageHost: string): Promise<string | null> {
    if (this.disposed) return Promise.resolve(null)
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

  /** the session is gone: every read stops, nothing waits, nothing is kept */
  dispose(): void {
    this.disposed = true
    for (const j of this.running) j.ctl.abort()
    for (const j of this.waiting.values()) j.done(null)
    this.waiting.clear()
    this.cache.clear()
  }

  /** icons kept (test runs read it) */
  get kept(): number {
    return this.cache.size
  }

  private pump(): void {
    while (!this.disposed && this.running.size < PRIVATE_ICON_READS && this.waiting.size) {
      const [tab, job] = this.waiting.entries().next().value as [number, IconJob]
      this.waiting.delete(tab)
      this.running.add(job)
      const timer = setTimeout(() => job.ctl.abort(), privateIconTimeoutMs())
      // the slot is freed the moment the job is aborted (time up, a newer icon, the session gone), not when the read
      // under it gives up
      const aborted = new Promise<null>((resolve) => {
        if (job.ctl.signal.aborted) resolve(null)
        else job.ctl.signal.addEventListener('abort', () => resolve(null), { once: true })
      })
      void Promise.race([readPrivateIcon(this.ses, job.url, job.pageHost, job.ctl.signal), aborted]).then((v) => {
        clearTimeout(timer)
        if (!this.running.delete(job)) return
        const value = job.ctl.signal.aborted ? null : v
        if (value !== null && !this.disposed) {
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
/** test runs: every lane made, to read how many icons each keeps after its session is let go */
const testLanes: Array<WeakRef<IconLane>> = []

/** the icons a private session's reader keeps go with the session (a private window closed) */
function disposePrivateIcons(ses: Session): void {
  iconLanes.get(ses)?.dispose()
  iconLanes.delete(ses)
}

/** test runs: how many icons each private icon reader made so far still keeps */
export function privateIconsKept(): number[] {
  return testLanes.map((r) => r.deref()?.kept ?? 0)
}

/**
 * a private tab's icon as an inline (data:) address, read in the main process through the tab's own in-memory
 * session: swyr's sidebar, toolbar and command bar run in the shared default session, kept on disk, so a private
 * page's icon address is never handed to them (they would fetch it there, with that session's cookies, and keep it
 * in its cache and cookie jar after the private window is gone). `tab` names the asking tab (its newest icon wins),
 * `pageUrl` its page (whose own host may be local).
 */
export function privateIcon(ses: Session, url: string, pageUrl: string, tab: number): Promise<string | null> {
  let lane = iconLanes.get(ses)
  if (!lane) {
    iconLanes.set(ses, (lane = new IconLane(ses)))
    if (process.env.SWYR_TEST === '1') testLanes.push(new WeakRef(lane))
  }
  return lane.ask(tab, url, iconRequestHost(pageUrl) ?? '')
}
