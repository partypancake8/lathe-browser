// What Settings > Network and the saved settings may name for Secure DNS (applied in Network.ts). No electron import
// here: the state file is checked with it as swyr starts (state/savedSettings.ts).
import type { SecureDnsChoice } from '@shared/types'

const SECURE_DNS_CHOICES: readonly SecureDnsChoice[] = ['off', 'automatic', 'cloudflare', 'google', 'quad9', 'custom']

export const isSecureDnsChoice = (v: unknown): v is SecureDnsChoice => typeof v === 'string' && (SECURE_DNS_CHOICES as readonly string[]).includes(v)

/**
 * why a custom DNS-over-HTTPS template is refused, or null when it is good: an https URL (RFC 8484) with a host, no
 * user name or password and no # part, whose only variable is {?dns} at its end (with no ? part of its own). An
 * address on this machine or the local network is allowed (a resolver run locally). The Settings page shows the
 * same reasons next to the field (settings/main.tsx dohProblem).
 */
function dohTemplateProblem(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : ''
  if (!t) return 'Enter an https address, like https://dns.example/dns-query.'
  if (t.length > 2048) return 'This address is too long.'
  if (/\s/.test(t)) return 'An address has no spaces.'
  const dns = t.endsWith('{?dns}')
  const base = dns ? t.slice(0, -'{?dns}'.length) : t
  if (/[{}]/.test(base)) return 'The only variable allowed is {?dns}, at the end.'
  let u: URL
  try {
    u = new URL(base)
  } catch {
    return 'This is not a web address. Use one like https://dns.example/dns-query.'
  }
  if (u.protocol !== 'https:') return 'Use an https address: DNS over HTTPS needs https.'
  if (!u.hostname) return 'The address needs a server name.'
  if (u.username || u.password) return 'Leave out the user name and password.'
  if (u.hash || base.includes('#')) return 'Leave out the # part.'
  if (dns && (u.search || base.includes('?'))) return 'With {?dns}, leave out the ? part.'
  return null
}

/** a custom DNS-over-HTTPS template as dohTemplateProblem allows it (trimmed); null when refused */
export function cleanDohTemplate(v: unknown): string | null {
  return dohTemplateProblem(v) === null ? (v as string).trim() : null
}
