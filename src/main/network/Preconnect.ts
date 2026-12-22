// A connection opened ahead of the page: the lookup, TCP and TLS steps of a site the person is about to open are done
// while they still type its address or press its link, so the page's own request goes out at once. A connection and
// nothing else: no request, no cookie, no typed text and no path ever leave with it.
// Every rule is checked here in main, whoever asks: never in a private window, https only, only an origin already in
// this profile's own history or favorites (so nothing typed is looked up or sent anywhere new), never a site the
// content blocker would stop, and at most one connection per origin in REWARM_MS.
import type { Session, WebContents } from 'electron'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import type { Commands } from '../commands/Commands'
import { profileOf } from '../profiles/Profiles'
import { historyService } from '../commands/pages'

/** the engine opens nothing while it still has an unused connection to the site; this only bounds how often it is asked */
export const REWARM_MS = 2_000
/** the origins remembered per session (the oldest goes first) */
const RECENT_MAX = 200

const recent = new WeakMap<Session, Map<string, number>>()
/** test runs: every connection asked of the engine, and every ask refused, with why */
export const preconnectLog: Array<{ origin: string; from: 'address' | 'link'; refused?: string }> = []

type Blocked = (url: string, pageUrl: string) => boolean
let blocked: Blocked = () => true

/** how to ask the content blocker about a site (commands/platform.ts); until it is set every site counts as blocked */
export function setPreconnectBlocker(fn: Blocked): void {
  blocked = fn
}

/** the https origin of an address, or null for any other scheme, an address with a sign-in in it, or no address */
export function warmableOrigin(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 8192) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u.origin : null
  } catch {
    return null
  }
}

/** the first rule that refuses an address, or its origin */
function judge(core: Core, w: SwyrWindow, ses: Session, url: unknown, pageUrl: string): { origin: string } | { refused: string } {
  const profile = profileOf(ses)
  if (w.incognito || !profile || profile.incognito || !ses.isPersistent()) return { refused: 'private' }
  const origin = warmableOrigin(url)
  if (!origin) return { refused: 'scheme' }
  const favorite = core.store.state.items.some((i) => i.section === 'favorites' && i.profileId === profile.id && (warmableOrigin(i.url) === origin || warmableOrigin(i.pinnedUrl) === origin))
  if (!favorite && !historyService()?.hasOrigin(origin, profile.id)) return { refused: 'unknown' }
  if (blocked(origin + '/', pageUrl)) return { refused: 'blocked' }
  return { origin }
}

function preconnect(core: Core, w: SwyrWindow, ses: Session, url: unknown, from: 'address' | 'link', pageUrl = ''): boolean {
  const j = judge(core, w, ses, url, pageUrl)
  const note = (origin: string, refused?: string): void => {
    if (process.env.SWYR_TEST === '1') preconnectLog.push({ origin, from, ...(refused ? { refused } : {}) })
  }
  if ('refused' in j) {
    note(String(url), j.refused)
    return false
  }
  let seen = recent.get(ses)
  if (!seen) recent.set(ses, (seen = new Map()))
  const now = Date.now()
  if (now - (seen.get(j.origin) ?? -Infinity) < REWARM_MS) return false
  seen.delete(j.origin)
  seen.set(j.origin, now)
  if (seen.size > RECENT_MAX) seen.delete(seen.keys().next().value as string)
  note(j.origin)
  ses.preconnect({ url: j.origin + '/', numSockets: 1 })
  return true
}

/**
 * a link's site, as the main mouse button goes down on it: `target` is the link under the pointer as the engine last
 * reported it. Only a real press reaches this (scripts cannot make one), and that press could open the site anyway.
 * Pointing at a link opens nothing: a page can put a link under the pointer, and a connection that only happens for
 * places the person has been would tell that site so without a click.
 */
export function preconnectLink(core: Core, w: SwyrWindow, wc: WebContents, target: string): void {
  if (!target || w.gone() || wc.isDestroyed()) return
  const page = wc.getURL()
  if (/^https?:/i.test(page)) preconnect(core, w, wc.session, target, 'link', page)
}

export function registerPreconnectCommands(c: Commands, sessionOf: (core: Core, w: SwyrWindow) => Session): void {
  // the command bar's row that Enter would open, as the person types (only swyr's own views may run this)
  c.register('address.preconnect', ({ core, w }, p) => {
    if (!w || w.gone()) return false
    return preconnect(core, w, sessionOf(core, w), p.url, 'address')
  })
}
