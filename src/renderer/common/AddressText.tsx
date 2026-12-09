// A web address on one line that never hides its site: when space runs out the path goes first (cut at its end),
// then the subdomains are cut from their left; the site (registrable domain, see shared/address) shows whole. Only
// when the site alone is wider than the space is its name cut in the middle, keeping its end, the public suffix and
// the port (siteEnds), as elideAddress does in characters. The toolbar and the sidebar host line both use this.
// The order comes from flex-shrink weights a million apart, so each part only gives way once the one before is gone.
import type { CSSProperties, ReactNode } from 'react'
import { addressParts, siteEnds } from '@shared/address'
import { displayUrl } from '@shared/url'

const LRM = '‎'

export function AddressText({
  url,
  path = true,
  query = false,
  strongHost = false,
  className = '',
  style
}: {
  url: string
  /** show the path after the host */
  path?: boolean
  /** show the query and fragment after the path */
  query?: boolean
  /** the host in bold, the path in the normal weight */
  strongHost?: boolean
  className?: string
  style?: CSSProperties
}): ReactNode {
  const p = addressParts(url)
  if (!p) return <span className={`min-w-0 truncate ${className}`} style={style}>{displayUrl(url)}</span>
  const rest = (path ? p.path : '') + (path && query ? p.query : '')
  const host = strongHost ? 'font-bold' : ''
  const ends = siteEnds(p.site)
  const dot = p.sub ? '.' : ''
  return (
    <span data-address className={`flex min-w-0 items-baseline whitespace-nowrap ${className}`} style={style}>
      {p.sub && (
        // right to left only so the cut falls on the left; the marks keep the name itself left to right
        <span data-address-sub className={`min-w-0 overflow-hidden text-ellipsis ${host}`} style={{ direction: 'rtl', flexShrink: 1e6 }}>
          {LRM + p.sub + LRM}
        </span>
      )}
      <span data-address-site className={`flex min-w-0 overflow-hidden ${host}`} style={{ flexShrink: 1 }}>
        {ends.head && <span className="min-w-0 overflow-hidden text-ellipsis">{dot + ends.head}</span>}
        <span className="shrink-0">{(ends.head ? '' : dot) + ends.tail}</span>
      </span>
      {rest && (
        <span data-address-path className="min-w-0 overflow-hidden text-ellipsis" style={{ flexShrink: 1e12 }}>
          {rest}
        </span>
      )}
    </span>
  )
}
