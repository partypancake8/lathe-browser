// An address split for display so the real site always stays in view: a long host is shortened from its left (the
// subdomains), never from its right end, and the path is what gives way first. The site is the registrable domain
// (eTLD+1, from the public suffix list in tldts, which the ad blocker already ships), so for
// login.account.example.co.uk it is example.co.uk. Names under private suffixes count as their own site
// (someone.github.io), as in the address bars that use the full list.
//
// What is never shown: the user name and password of a URL (user:pass@host). The host is the ASCII form the URL
// parser gives, so a name that mixes scripts (a Cyrillic letter among Latin ones) shows as its xn-- form.
import { getDomain, getPublicSuffix } from 'tldts-experimental'

export interface AddressParts {
  /** the subdomains in front of the site, without the dot that joins them to it ('' when there are none) */
  sub: string
  /** the registrable domain with the port, or the whole host for an IP address, localhost or a single name */
  site: string
  /** the path ('' for the root); query and fragment are left out of it, as in the URL field before */
  path: string
  /** the query and fragment, for places that show the whole address (the blocked pop-ups menu) */
  query: string
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/

/** the parts of a web address (http, https), or null for any other address (swyr://, file://, data:, text) */
export function addressParts(url: string): AddressParts | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const hostname = u.hostname
  const port = u.port ? `:${u.port}` : ''
  const path = u.pathname === '/' ? '' : u.pathname
  const query = u.search + u.hash
  if (!hostname || hostname.startsWith('[') || IPV4.test(hostname) || !hostname.includes('.')) return { sub: '', site: u.host, path, query }
  const domain = getDomain(hostname, { allowPrivateDomains: true })
  if (!domain || domain === hostname || !hostname.endsWith('.' + domain)) return { sub: '', site: u.host, path, query }
  return { sub: hostname.slice(0, -domain.length - 1), site: domain + port, path, query }
}

/**
 * the address in at most max characters with the site in view: the path is cut first (ending in …), then the
 * subdomains lose characters from their left (starting with …); only when the site alone is longer than max is its
 * name cut in the middle, keeping the public suffix (see siteEnds). AddressText lays out the same order in CSS.
 */
export function elideAddress(url: string, max: number): string {
  const p = addressParts(url)
  if (!p) return url
  const host = (p.sub ? p.sub + '.' : '') + p.site
  if (host.length + p.path.length <= max) return host + p.path
  if (p.path && host.length + 2 <= max) return host + p.path.slice(0, max - host.length - 1) + '…'
  if (host.length <= max) return host
  const keep = max - p.site.length - 2
  if (p.sub && keep > 0) return '…' + p.sub.slice(-keep) + '.' + p.site
  if (p.site.length <= max) return p.site
  // not even the site fits: its name gives way in the middle, the end of the name, the public suffix and the port stay
  const { head, tail } = siteEnds(p.site)
  return head ? head.slice(0, Math.max(0, max - tail.length - 1)) + '…' + tail : p.site
}

/**
 * the site in two pieces for when not even the site fits: head is the start of the registrable name and may be cut
 * at its end; tail is the name's last three characters with the public suffix and the port, and always shows
 * (example.co.uk is 'exam' + 'ple.co.uk'; shop.example.com:8443 has the site example.com:8443, 'exam' + 'ple.com:8443')
 */
export function siteEnds(site: string): { head: string; tail: string } {
  const port = /:\d+$/.exec(site)?.[0] ?? ''
  const host = site.slice(0, site.length - port.length)
  // an IP address, localhost or a single name has no registrable name to cut into: it stays whole
  if (!host || host.startsWith('[') || IPV4.test(host) || !host.includes('.')) return { head: '', tail: site }
  const suffix = getPublicSuffix(host, { allowPrivateDomains: true }) ?? ''
  if (!suffix || !host.endsWith('.' + suffix)) return { head: '', tail: site }
  const name = host.slice(0, -suffix.length - 1)
  const head = name.length > 4 ? name.slice(0, -3) : ''
  return { head, tail: host.slice(head.length) + port }
}
