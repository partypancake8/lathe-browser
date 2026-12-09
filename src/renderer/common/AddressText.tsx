// A web address on one line that never hides its site: when space runs out the path goes first (cut at its end),
// then the subdomains are cut from their left; the site (registrable domain, see shared/address) always shows whole.
import type { ReactNode } from 'react'
import { addressParts } from '@shared/address'
import { displayUrl } from '@shared/url'

const LRM = '‎'

export function AddressText({
  url,
  path = true,
  query = false,
  strongHost = false,
  className = ''
}: {
  url: string
  /** show the path after the host */
  path?: boolean
  /** show the query and fragment after the path */
  query?: boolean
  /** the host in bold, the path in the normal weight */
  strongHost?: boolean
  className?: string
}): ReactNode {
  const p = addressParts(url)
  if (!p) return <span className={`min-w-0 truncate ${className}`}>{displayUrl(url)}</span>
  const rest = (path ? p.path : '') + (path && query ? p.query : '')
  const host = strongHost ? 'font-bold' : ''
  return (
    <span data-address className={`flex min-w-0 items-baseline whitespace-nowrap ${className}`}>
      {p.sub && (
        // right to left only so the cut falls on the left; the marks keep the name itself left to right
        <span data-address-sub className={`min-w-0 overflow-hidden text-ellipsis ${host}`} style={{ direction: 'rtl', flexShrink: 1 }}>
          {LRM + p.sub + LRM}
        </span>
      )}
      <span data-address-site className={`shrink-0 ${host}`}>
        {(p.sub ? '.' : '') + p.site}
      </span>
      {rest && (
        <span data-address-path className="min-w-0 overflow-hidden text-ellipsis" style={{ flexShrink: 100000 }}>
          {rest}
        </span>
      )}
    </span>
  )
}
