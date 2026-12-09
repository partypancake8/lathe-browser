// An address split for display so the real site always stays in view: a long host is shortened from its left (the
// subdomains), never from its right end, and the path is what gives way first. The site is the registrable domain
// (eTLD+1, from the public suffix list in tldts, which the ad blocker already ships), so for
// login.account.example.co.uk it is example.co.uk. Names under private suffixes count as their own site
// (someone.github.io), as in the address bars that use the full list.
//
// What is never shown: the user name and password of a URL (user:pass@host). The host is the ASCII form the URL
// parser gives, so a name that mixes scripts (a Cyrillic letter among Latin ones) shows as its xn-- form.
import { getDomain } from 'tldts-experimental'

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
 * the address in at most max characters with the site whole: the path is cut first (ending in …), then the
 * subdomains lose characters from their left (starting with …); the site itself is never cut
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
  return p.site
}
