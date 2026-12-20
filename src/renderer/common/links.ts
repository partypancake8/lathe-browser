// Addresses typed or read on swyr's own pages: a link typed into a note, and the id at the end of a page's path.
import { typedAddress } from '@shared/url'

/**
 * the address a link typed into a note points to: http, https and mailto addresses as typed, a typed host with the
 * scheme it opens over (localhost:3000 is http://localhost:3000, example.com is https://example.com); null for any
 * other scheme (script, data, file, app links) and for text with spaces, which a note link never holds
 */
export function noteLinkAddress(input: string): string | null {
  const v = input.trim()
  if (!v || /\s/.test(v)) return null
  if (/^https?:\/\//i.test(v)) {
    try {
      return new URL(v).host ? v : null
    } catch {
      return null
    }
  }
  if (/^mailto:[^/]/i.test(v)) return v
  const typed = typedAddress(v)
  if (typed) return typed
  // anything else that starts like a scheme (javascript:, data:, host:word) is no link
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null
  return `https://${v}`
}

/** the id a swyr:// page reads from its path (swyr://styles/<id>): '' for none, null for a path that cannot be read */
export function pathId(pathname: string): string | null {
  const raw = pathname.replace(/^\/+|\/+$/g, '')
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}
