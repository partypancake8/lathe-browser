// Link Rules: route URLs that arrive from outside swyr to a chosen space (and its profile).
// A pattern is a hostname ("github.com", also matching its subdomains) or a glob ("*.github.com",
// "github.com/org/*"). What comes before the first slash is matched against the address's host alone, the rest against its
// path alone: a * never goes from one into the other. "localhost:3000" is that port alone, no port is any port.
// A path without a * ("github.com/org") covers that path and everything below it, not longer names
// ("github.com/organisation"). Capitals never matter, nor does the dot a host name may end with.
// Round 5: a rule may also (or only) name the app the link came from (sourceApp, matched against the frontmost app
// when the link arrived; see SourceApp.ts).
import type { LinkRule } from '@shared/types'

/** the app a link came from (see SourceApp.ts for how swyr detects it) */
export interface SourceApp {
  name: string
  bundleId: string
}

/**
 * a pattern where * is any run of characters, none included. No regular expression: many stars there try the same part of
 * a long address again and again. Here each piece between two stars is looked for once, from where the one before it ends
 */
function globMatch(glob: string, text: string): boolean {
  const pieces = glob.split(/\*+/)
  const first = pieces[0]
  const last = pieces[pieces.length - 1]
  if (pieces.length === 1) return text === glob
  if (!text.startsWith(first)) return false
  let at = first.length
  for (const piece of pieces.slice(1, -1)) {
    const found = text.indexOf(piece, at)
    if (found < 0) return false
    at = found + piece.length
  }
  return text.length - last.length >= at && text.endsWith(last)
}

export function normalizePattern(pattern: string): string {
  let p = pattern.trim().toLowerCase()
  p = p.replace(/^[a-z]+:\/\//, '')
  if (!p.includes('*')) p = p.replace(/\/+$/, '')
  return p
}

/** the host, port and path of a normalized pattern; path: from its first slash on, '' with none */
function parts(p: string): { host: string; port: string; path: string } {
  const slash = p.indexOf('/')
  const site = slash < 0 ? p : p.slice(0, slash)
  const path = slash < 0 ? '' : p.slice(slash)
  // an IPv6 address has colons of its own: a port after one needs the brackets
  const bare = !site.startsWith('[') && site.split(':').length > 2
  const m = bare ? null : /^(.*):(\d+)$/.exec(site)
  let host = m ? m[1] : site
  const ip = bare ? `[${host}]` : host
  if (/^\[[0-9a-f:.]+\]$/.test(ip)) {
    // written as the engine writes it (2001:db8:0:0::1 is 2001:db8::1 there)
    try {
      host = new URL(`http://${ip}`).hostname
    } catch {
      /* no address: it matches nothing */
    }
  }
  // (anything else stays as it is written: with a ?, #, @ or : in it, it is no host, and matches nothing)
  return { host: host.replace(/\.$/, ''), port: m ? String(Number(m[2])) : '', path }
}

export function ruleMatches(pattern: string, url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (!/^https?:$/.test(u.protocol)) return false
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  const p = normalizePattern(pattern)
  const want = parts(p)
  if (!want.host) return false
  if (want.port && want.port !== (u.port || (u.protocol === 'https:' ? '443' : '80'))) return false
  if (want.path) {
    if (!globMatch(want.host, host) && !globMatch(want.host, host.replace(/^www\./, ''))) return false
    if (p.includes('*')) return globMatch(want.path, u.pathname.toLowerCase())
    // the pattern is lowercase, a URL's path keeps its capitals
    const path = u.pathname.toLowerCase()
    return path === want.path || path.startsWith(want.path + '/')
  }
  // "*.github.com" also covers the bare domain
  if (want.host.includes('*')) return globMatch(want.host, host) || (want.host.startsWith('*.') && host === want.host.slice(2))
  return host === want.host || host.endsWith('.' + want.host)
}

/** the rules left once one is removed: the one with this id, or with no id given those without one that have this pattern */
export function withoutRule(rules: LinkRule[], id: string | undefined, pattern: string | undefined): LinkRule[] {
  return rules.filter((r) => (id ? r.id !== id : Boolean(r.id) || r.pattern !== pattern))
}

/** how specific a rule is: a source app outranks any domain, then the longer pattern wins */
function specificity(r: LinkRule): number {
  return (r.sourceApp?.trim() ? 10000 : 0) + normalizePattern(r.pattern).replace(/\*/g, '').length
}

/** one rule against a link: its pattern (when it has one) and its source app (when it names one) must both match */
export function ruleApplies(r: LinkRule, url: string, source?: SourceApp | string | null): boolean {
  const hasPattern = Boolean(normalizePattern(r.pattern ?? ''))
  const hasSource = Boolean(r.sourceApp?.trim())
  if (!hasPattern && !hasSource) return false
  if (hasPattern && !ruleMatches(r.pattern, url)) return false
  if (hasSource) {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) return false
    } catch {
      return false
    }
    return sourceAppMatches(r.sourceApp, source)
  }
  return true
}

/** the first rule matching url (and the app it came from), most specific first */
export function matchRule(rules: LinkRule[], url: string, source?: SourceApp | string | null): LinkRule | undefined {
  const ranked = [...rules].sort((a, b) => specificity(b) - specificity(a))
  return ranked.find((r) => ruleApplies(r, url, source))
}

/** the source app a link.openExternal payload carries (sourceApp is a name, sourceBundleId a bundle id) */
export function sourceFromPayload(p: Record<string, unknown>): SourceApp | null {
  const name = typeof p.sourceApp === 'string' ? p.sourceApp.trim() : ''
  const bundleId = typeof p.sourceBundleId === 'string' ? p.sourceBundleId.trim() : ''
  return name || bundleId ? { name, bundleId } : null
}

/** a rule's source app ("Slack", "com.tinyspeck") matches the app by name or bundle id, case-insensitively */
export function sourceAppMatches(want: string | undefined, app: SourceApp | string | null | undefined): boolean {
  const w = (want ?? '').trim().toLowerCase()
  if (!w) return true
  if (!app) return false
  const names = typeof app === 'string' ? [app] : [app.name, app.bundleId]
  return names.some((n) => n && n.toLowerCase().includes(w))
}
