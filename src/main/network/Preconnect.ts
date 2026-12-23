// A connection opened ahead of the page: the lookup, TCP and TLS steps for the site of the row Enter would open in the
// command bar are started before Enter, so the page's own request need not wait for all of them. The rules below have to
// allow it, and they are not the whole story: the bar (CommandBar.tsx) asks only for a row chosen by typing or with
// the arrow keys, never for a tab's row or the address it opened with, and waits 50 ms before it asks. The
// connection is made whether or not Enter is then pressed, and the row need not be an address being typed. A connection
// and nothing else: no request, no cookie and no path, and of what was typed at most the site's name, leave with it.
// Only the command bar asks for one, never anything in a page (a link pointed at, focused or pressed included): a page
// chooses its links, and a connection made only to places in the person's history or favorites would show whoever
// watches the network, or the site linked to, that the person has been there.
// These rules are checked here in main, whoever asks: never in a private window, https only and only to a public name on
// the default port (never an IP address or a name of the local network), only an origin in this profile's own history
// or favorites (a favorite counts even if never visited; a typed name in neither is not looked up), not a site whose
// root swyr's content blocker, while it is on, would stop (BUGS row 1205 says what that leaves out), and no second
// connection to an origin in the same session within REWARM_MS while it is among the RECENT_MAX remembered there (refused
// asks have no limit here). The bar keeps two limits of its own, per opening and on accepted asks only: each site once,
// and a few sites at most.
import type { Session } from 'electron'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import type { Commands } from '../commands/Commands'
import { profileOf } from '../profiles/Profiles'
import { historyService } from '../commands/pages'
import { mayUpgradeHost } from './HttpsFirst'

/** how long after a connection to an origin another one is refused in the same session */
export const REWARM_MS = 2_000
/** the origins remembered per session (the oldest goes first) */
const RECENT_MAX = 200

const recent = new WeakMap<Session, Map<string, number>>()
/**
 * test runs: every connection asked of the engine, and every ask a rule (judge) refused, with why; asks refused by the
 * REWARM_MS limit are not listed
 */
export const preconnectLog: Array<{ origin: string; refused?: string }> = []

/** an IP address as URL gives it: IPv6 in brackets, IPv4 in any notation as four numbers */
const IP = /^\[|^\d+\.\d+\.\d+\.\d+\.?$/

type Blocked = (url: string) => boolean
let blocked: Blocked = () => true

/** how to ask the content blocker about a site (commands/platform.ts); until it is set every site counts as blocked */
export function setPreconnectBlocker(fn: Blocked): void {
  blocked = fn
}

/**
 * the https origin of an address on the default port of a public name, or null: for any other scheme or port, an IP
 * address in any notation, a name of this Mac or the local network (localhost, single labels, .local and the like), an
 * address with a sign-in in it, or no address. By the name alone: a public name that resolves to a local address passes
 */
export function warmableOrigin(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 8192) return null
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null
    return !IP.test(u.hostname) && mayUpgradeHost(u.hostname) ? u.origin : null
  } catch {
    return null
  }
}

/** the first rule that refuses an address, or its origin */
function judge(core: Core, w: SwyrWindow, ses: Session, url: unknown): { origin: string } | { refused: string } {
  const profile = profileOf(ses)
  if (w.incognito || !profile || profile.incognito || !ses.isPersistent()) return { refused: 'private' }
  const origin = warmableOrigin(url)
  if (!origin) return { refused: 'address' }
  const favorite = core.store.state.items.some((i) => i.section === 'favorites' && i.profileId === profile.id && (warmableOrigin(i.url) === origin || warmableOrigin(i.pinnedUrl) === origin))
  if (!favorite && !historyService()?.hasOrigin(origin, profile.id)) return { refused: 'unknown' }
  if (blocked(origin + '/')) return { refused: 'blocked' }
  return { origin }
}

function preconnect(core: Core, w: SwyrWindow, ses: Session, url: unknown): boolean {
  const j = judge(core, w, ses, url)
  const note = (origin: string, refused?: string): void => {
    if (process.env.SWYR_TEST === '1') preconnectLog.push({ origin, ...(refused ? { refused } : {}) })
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

export function registerPreconnectCommands(c: Commands, sessionOf: (core: Core, w: SwyrWindow) => Session): void {
  // the site of the command bar's row that Enter would open, as the person types (only swyr's own views may run this)
  c.register('address.preconnect', ({ core, w }, p) => {
    if (!w || w.gone()) return false
    return preconnect(core, w, sessionOf(core, w), p.url)
  })
}
