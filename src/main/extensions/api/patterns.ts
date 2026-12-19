// Pure helpers for the extension API layer (no Electron imports, so tests/unit.mjs loads this file directly):
// Chrome match patterns, which URLs an extension may debug or capture, the debugger command policy, and side panel
// paths.

/**
 * Chrome's match pattern test: <all_urls>, or <scheme>://<host><path> where scheme * is http or https, host * or
 * *.<domain> or an exact host (a port in the pattern must match; none matches any port), and path a glob
 */
export function matchesPattern(pattern: string, url: string): boolean {
  if (typeof pattern !== 'string' || typeof url !== 'string') return false
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  const scheme = u.protocol.slice(0, -1)
  if (pattern === '<all_urls>') return ['http', 'https', 'ws', 'wss', 'ftp', 'file', 'data', 'urn'].includes(scheme)
  const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(pattern)
  if (!m) return false
  const [, ps, phost, ppath = '/'] = m
  if (ps === '*') {
    if (scheme !== 'http' && scheme !== 'https') return false
  } else if (ps.toLowerCase() !== scheme) return false
  if (scheme !== 'file') {
    let host = phost.toLowerCase()
    let port: string | null = null
    const pm = /^(.*?)(?::(\d+|\*))?$/.exec(host)
    if (pm) {
      host = pm[1]
      port = pm[2] ?? null
    }
    if (port && port !== '*' && port !== (u.port || (scheme === 'https' ? '443' : scheme === 'http' ? '80' : ''))) return false
    const actual = u.hostname.toLowerCase()
    if (host !== '*') {
      if (host.startsWith('*.')) {
        const base = patternHost(host.slice(2))
        if (actual !== base && !actual.endsWith('.' + base)) return false
      } else if (patternHost(host) !== actual) return false
    }
  }
  return globMatch(ppath, u.pathname + u.search)
}

/** a pattern's host as the URL parser writes it (an internationalised name in punycode, lower case) */
function patternHost(host: string): string {
  if (!host) return host
  try {
    return new URL(`http://${host}/`).hostname
  } catch {
    return host
  }
}

/** the schemes a host permission may name; <all_urls> and * stand for these too (never swyr://, extension or devtools pages) */
const HOST_PERMISSION_SCHEMES = new Set(['*', 'http', 'https', 'ws', 'wss', 'ftp', 'file'])

/**
 * whether a manifest entry is a host permission swyr honours: <all_urls>, or a pattern whose scheme is http, https,
 * ws, wss, ftp, file or * (swyr loads every extension with file access). A pattern naming any other scheme grants
 * nothing.
 */
export function isHostPermission(p: unknown): p is string {
  if (typeof p !== 'string') return false
  if (p === '<all_urls>') return true
  const m = /^([a-z*][a-z0-9+.-]*):\/\//i.exec(p)
  return !!m && HOST_PERMISSION_SCHEMES.has(m[1].toLowerCase())
}

/**
 * the origin an activeTab grant is bound to: scheme and host (and port) for every scheme, so two pages of one
 * non-web scheme on different hosts never share a grant; a URL without a host keeps its whole path
 */
export function activeTabOrigin(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.origin !== 'null') return u.origin
  if (u.host) return `${u.protocol}//${u.host}`
  return `${u.protocol}${u.pathname}`
}

/** header names whose values are credentials: no debugger event or result hands them to an extension */
const CREDENTIAL_HEADERS = new Set(['cookie', 'cookie2', 'set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization'])
/** fields of Network and Fetch events that list cookies */
const COOKIE_FIELDS = new Set(['associatedCookies', 'blockedCookies', 'exemptedCookies', 'cookies'])
const HEADER_FIELDS = new Set(['headers', 'requestHeaders', 'responseHeaders'])
const HEADER_TEXT_FIELDS = new Set(['headersText', 'requestHeadersText'])

function headersWithoutCredentials(h: unknown): unknown {
  if (Array.isArray(h)) return h.filter((x) => !(x && typeof x === 'object' && CREDENTIAL_HEADERS.has(String((x as { name?: unknown }).name ?? '').trim().toLowerCase())))
  if (!h || typeof h !== 'object') return h
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(h)) if (!CREDENTIAL_HEADERS.has(k.trim().toLowerCase())) out[k] = v
  return out
}

function headerTextWithoutCredentials(text: unknown): unknown {
  if (typeof text !== 'string') return text
  return text
    .split(/(?<=\n)/)
    .filter((line) => {
      const m = /^([^:\r\n]+):/.exec(line)
      return !m || !CREDENTIAL_HEADERS.has(m[1].trim().toLowerCase())
    })
    .join('')
}

/**
 * a debugger event's params or a command's result with every credential taken out: Cookie, Set-Cookie,
 * Authorization and Proxy-Authorization headers (in header objects, name/value lists and raw header text, any case)
 * and the cookie lists of Network events. Only Network and Fetch messages carry these; others pass unchanged.
 */
export function debuggerPayloadWithoutCredentials(method: string, payload: unknown): unknown {
  if (typeof method !== 'string' || !/^(Network|Fetch)\./.test(method)) return payload
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 8 || !v || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) {
      if (COOKIE_FIELDS.has(k)) continue
      if (HEADER_FIELDS.has(k)) out[k] = headersWithoutCredentials(x)
      else if (HEADER_TEXT_FIELDS.has(k)) out[k] = headerTextWithoutCredentials(x)
      else out[k] = walk(x, depth + 1)
    }
    return out
  }
  return walk(payload, 0)
}

/** the URL the cookies API checks host permissions against for a cookie (Chrome's rule: scheme by Secure, host of the domain) */
export function cookieUrl(cookie: { domain?: unknown; secure?: unknown }): string {
  const domain = String(cookie.domain ?? '').replace(/^\./, '')
  return `${cookie.secure ? 'https' : 'http'}://${domain}/`
}

/** what the `.` of a JavaScript regular expression does not match */
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029'])

/**
 * a glob where * matches any run of characters. Matched without a regular expression: a pattern with many stars
 * (an extension's tabs.query title, a match pattern path) turned into `.*` runs backtracks in polynomial time, so a
 * hostile pattern could stall the main process. This greedy two-pointer match takes at most
 * O(pattern length x text length) steps and returns the same answers: a star, like the `.` of the old regex, matches
 * any character but a line terminator.
 */
export function globMatch(glob: string, text: string): boolean {
  if (typeof glob !== 'string' || typeof text !== 'string') return false
  let g = 0
  let t = 0
  let star = -1
  let mark = 0
  while (t < text.length) {
    if (g < glob.length && glob[g] === '*') {
      star = g++
      mark = t
    } else if (g < glob.length && glob[g] === text[t]) {
      g++
      t++
    } else if (star >= 0 && !LINE_TERMINATORS.has(text[mark])) {
      // the star takes one more character; like the old regex's `.`, never a line terminator (no star can reach past
      // one, so there is nothing left to try)
      g = star + 1
      t = ++mark
    } else return false
  }
  while (g < glob.length && glob[g] === '*') g++
  return g === glob.length
}

/** the page title test of tabs.query: a glob, case-sensitive like Chrome */
export const titleMatches = (pattern: string, title: string): boolean => globMatch(pattern, title)

/** schemes of pages an extension may never debug, script or capture: swyr's own pages and browser internals */
const INTERNAL_SCHEMES = new Set(['swyr', 'chrome', 'devtools', 'chrome-untrusted', 'view-source', 'chrome-error'])

const schemeOf = (url: string): string => {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url.trim())
  return m ? m[1].toLowerCase() : ''
}

/**
 * whether an extension may act on a page at `url` through the browser (its items in the page's right-click menu):
 * never swyr's own pages or other browser pages, and on extension pages only on its own
 */
export function extensionMayReachPage(url: string, extensionId: string): boolean {
  const scheme = schemeOf(url)
  if (INTERNAL_SCHEMES.has(scheme)) return false
  if (scheme === 'chrome-extension') return url.toLowerCase().startsWith(`chrome-extension://${extensionId}/`)
  return true
}

/**
 * whether an extension may attach the debugger to (or capture) a page at `url`: web pages, about:blank and data:
 * pages, never swyr:// or other browser pages, never local files, never another extension's pages
 */
export function mayDebugUrl(url: string, extensionId: string): boolean {
  const scheme = schemeOf(url)
  if (!url || url === 'about:blank') return true
  if (INTERNAL_SCHEMES.has(scheme) || scheme === 'file') return false
  if (scheme === 'chrome-extension') return url.toLowerCase().startsWith(`chrome-extension://${extensionId}/`)
  return scheme === 'http' || scheme === 'https' || scheme === 'data' || scheme === 'blob' || scheme === 'about'
}

/**
 * The debugger API's command allow-list. An extension's debugger session reaches one tab, so only commands that act on
 * that tab pass: the per-tab domains below, Network without any cookie or browser-wide method, and the one Target
 * method that reaches the tab's own frames and workers (auto-attach). Everything else (Browser, Storage, IO, Target
 * discovery and creation, SystemInfo, ...) is refused, as is anything that reads or writes local files.
 */
const ALLOWED_DOMAINS = new Set(['Page', 'Runtime', 'DOM', 'DOMSnapshot', 'CSS', 'Accessibility', 'Input', 'Emulation', 'Log', 'Console', 'Overlay', 'Performance', 'Fetch'])
/** methods of the allowed domains that still reach past the tab or into local files */
const REFUSED_IN_ALLOWED = new Set([
  'Page.setDownloadBehavior',
  'Page.close',
  'Page.crash',
  'Page.setSPCTransactionMode',
  'Page.setRPHRegistrationMode',
  'DOM.setFileInputFiles',
  'DOM.getFileInfo',
  'Fetch.takeResponseBodyAsStream'
])
/** Network: an explicit list, so no cookie method (getCookies, setCookie, ...) and nothing browser-wide gets through */
const NETWORK_ALLOWED = new Set([
  'Network.enable',
  'Network.disable',
  'Network.setBypassServiceWorker',
  'Network.setCacheDisabled',
  'Network.setExtraHTTPHeaders',
  'Network.setUserAgentOverride',
  'Network.emulateNetworkConditions',
  'Network.overrideNetworkState',
  'Network.setBlockedURLs',
  'Network.getResponseBody',
  'Network.getRequestPostData',
  'Network.searchInResponseBody',
  'Network.replayXHR',
  'Network.setAttachDebugStack',
  'Network.getSecurityIsolationStatus',
  'Network.enableReportingApi',
  'Network.setAcceptedEncodings',
  'Network.clearAcceptedEncodingsOverride'
])
/** Target: auto-attach reaches only the attached tab's own child frames and workers (debugger.ts hands over only those it may debug) */
const TARGET_ALLOWED = new Set(['Target.setAutoAttach', 'Target.getTargetInfo'])

/** the allow-list, for the record and the tests: allowed domains, Network methods and Target methods */
export const DEBUGGER_ALLOW_LIST = { domains: [...ALLOWED_DOMAINS], network: [...NETWORK_ALLOWED], target: [...TARGET_ALLOWED], refusedInDomains: [...REFUSED_IN_ALLOWED] }

/** null when the command may be sent, else the error the extension gets */
export function debuggerCommandRefusal(method: unknown, params: unknown, extensionId: string): string | null {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) return 'Invalid method.'
  const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
  const refused = `'${method}' is not allowed for extensions in swyr.`
  const domain = method.split('.')[0]
  if (domain === 'Network') return NETWORK_ALLOWED.has(method) ? null : refused
  if (domain === 'Target') {
    if (!TARGET_ALLOWED.has(method)) return refused
    // only the tab's own subtargets: flat sessions, and no other target's info
    if (method === 'Target.setAutoAttach' && p.flatten === false) return 'Target.setAutoAttach needs flatten: true.'
    if (method === 'Target.getTargetInfo' && p.targetId !== undefined) return refused
    return null
  }
  if (!ALLOWED_DOMAINS.has(domain) || REFUSED_IN_ALLOWED.has(method)) return refused
  if (method === 'Page.navigate') {
    const url = p.url
    if (typeof url !== 'string' || !mayDebugUrl(url, extensionId)) return 'Navigating to that URL is not allowed.'
  }
  // results handed back as a stream need IO, which is refused
  if (method === 'Page.printToPDF' && p.transferMode === 'ReturnAsStream') return 'Streams are not allowed for extensions in swyr.'
  // a drag that carries local files would hand them to the page
  if (method === 'Input.dispatchDragEvent') {
    const data = p.data && typeof p.data === 'object' ? (p.data as Record<string, unknown>) : null
    if (data && data.files !== undefined && !(Array.isArray(data.files) && data.files.length === 0)) return 'Dragging files is not allowed for extensions in swyr.'
  }
  return null
}

/**
 * the extension URL of a side panel path from setOptions: a path inside the extension (query and hash kept), or
 * a full chrome-extension:// URL of the same extension; null for anything else
 */
export function sidePanelUrl(extensionId: string, path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim() || path.length > 2048) return null
  const base = `chrome-extension://${extensionId}/`
  let u: URL
  try {
    u = new URL(path.trim(), base)
  } catch {
    return null
  }
  if (u.protocol !== 'chrome-extension:' || u.host !== extensionId) return null
  return u.href
}

/** the Chrome tab group colours, in the order Chrome hands them to new groups */
export const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const
export type GroupColor = (typeof GROUP_COLORS)[number]
export const isGroupColor = (c: unknown): c is GroupColor => typeof c === 'string' && (GROUP_COLORS as readonly string[]).includes(c)

/** request headers an extension's download may not set: the fetch spec's forbidden headers, plus credentials */
const FORBIDDEN_HEADERS = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'authorization', 'connection',
  'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'set-cookie', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'via'
])

/** downloads.download headers without forbidden or credential headers (Cookie, Authorization, Host, Origin, Referer...) */
export function safeDownloadHeaders(headers: unknown): Record<string, string> | undefined {
  if (!Array.isArray(headers)) return undefined
  const out: Record<string, string> = {}
  for (const h of headers) {
    if (!h || typeof h !== 'object') continue
    const name = String((h as { name?: unknown }).name ?? '').trim()
    const value = String((h as { value?: unknown }).value ?? '')
    const lower = name.toLowerCase()
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value)) continue
    if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) continue
    out[name] = value
  }
  return Object.keys(out).length ? out : undefined
}

/** names only ever found on this machine or the local network */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.home', '.corp', '.intranet', '.private', '.localdomain']

/** an IPv4 address in any notation the URL parser and inet_aton accept (127.1, 0x7f.1, 0177.0.0.1, 2130706433) */
function ipv4Bytes(h: string): number[] | null {
  const parts = h.split('.')
  if (parts.length > 4 || parts.some((x) => !/^(0x[0-9a-f]*|0[0-7]*|[1-9]\d*)$/.test(x))) return null
  const nums = parts.map((x) => (x.startsWith('0x') ? parseInt(x.slice(2) || '0', 16) : x.length > 1 && x.startsWith('0') ? parseInt(x, 8) : Number(x)))
  const last = nums.pop() as number
  if (nums.some((n) => n > 255) || last >= 256 ** (4 - nums.length)) return null
  const v = nums.reduce((acc, n, i) => acc + n * 256 ** (3 - i), last)
  return [Math.floor(v / 2 ** 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
}

/** the eight 16-bit groups of an IPv6 address (an embedded IPv4 tail and a zone are allowed), or null */
function ipv6Groups(h: string): number[] | null {
  let a = h.replace(/%.*$/, '')
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a)
  if (tail) {
    const b = ipv4Bytes(tail[2])
    if (!b || tail[2].split('.').length !== 4) return null
    a = `${tail[1]}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`
  }
  const halves = a.split('::')
  if (halves.length > 2) return null
  const side = (x: string): string[] => (x ? x.split(':') : [])
  const head = side(halves[0])
  const rest = halves.length === 2 ? side(halves[1]) : []
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  if ((halves.length === 2 && fill < 1) || (halves.length === 1 && head.length !== 8)) return null
  const all = [...head, ...Array<string>(fill).fill('0'), ...rest]
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return all.map((g) => parseInt(g, 16))
}

function internalV4([a, b]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

/**
 * whether an IP address is on this machine or the local network: loopback, private, link-local, carrier-grade NAT and
 * unspecified IPv4 addresses; the IPv6 loopback, unspecified, unique-local and link-local ranges, and IPv6 forms that
 * carry an IPv4 address (mapped, compatible, NAT64, 6to4) judged by that address. Not an address: false.
 */
export function isInternalAddress(address: string): boolean {
  const h = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (!h.includes(':')) {
    const b = ipv4Bytes(h)
    return b ? internalV4(b) : false
  }
  const g = ipv6Groups(h)
  if (!g) return false
  const v4 = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255]
  if (g.slice(0, 7).every((x) => x === 0) && g[7] <= 1) return true
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) return internalV4(v4(g[6], g[7]))
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return internalV4(v4(g[6], g[7]))
  if (g[0] === 0x2002) return internalV4(v4(g[1], g[2]))
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0
}

/**
 * whether a host name is on this machine or the local network by its name alone: localhost, single-label names and
 * names under the local suffixes, and internal IP addresses in any notation (isInternalAddress). A name may still
 * resolve to such an address: callers that connect check the resolved addresses too.
 */
export function isInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!h) return true
  if (h.includes(':') || ipv4Bytes(h)) return isInternalAddress(h)
  return h === 'localhost' || !h.includes('.') || LOCAL_SUFFIXES.some((x) => h.endsWith(x))
}

/** the host the favicon reader may ask for `url` (brackets of an IPv6 address removed): http(s) without credentials only */
export function iconRequestHost(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null
  return u.hostname.replace(/^\[|\]$/g, '') || null
}
