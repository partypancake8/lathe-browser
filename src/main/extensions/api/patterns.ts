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
  // a line that starts with a space or a tab goes on with the header above it, and goes with it
  let dropped = false
  return text
    .split(/(?<=\n)/)
    .filter((line) => {
      if (dropped && /^[ \t]/.test(line)) return false
      const m = /^([^:\r\n]+):/.exec(line)
      dropped = !!m && CREDENTIAL_HEADERS.has(m[1].trim().toLowerCase())
      return !dropped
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

/**
 * a host permission as Chrome holds it: the path of a host pattern is ignored (Chrome stores every host permission
 * with the path /*), so a pattern with a path grants its whole host. Scheme, host and port still count.
 */
export function hostPatternMatches(pattern: string, url: string): boolean {
  if (typeof pattern !== 'string') return false
  const m = /^((?:\*|[a-z][a-z0-9+.-]*):\/\/[^/]*)(\/.*)?$/i.exec(pattern)
  return matchesPattern(m && !/^file:/i.test(pattern) ? `${m[1]}/*` : pattern, url)
}

/** whether a cookie Domain attribute may be set from a page on `host` (RFC 6265 domain-match: the host or a parent) */
export function cookieDomainMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  const d = domain.toLowerCase().replace(/^\./, '').replace(/\.$/, '')
  if (!d || !h) return false
  if (h === d) return true
  // an IP address only matches itself
  if (/^[\d.]+$/.test(h) || h.includes(':')) return false
  return h.endsWith('.' + d) && d.includes('.')
}

/** the new tab page, the one browser page an extension may open (chrome://newtab in Chrome, swyr://newtab here) */
export function isNewTabUrl(url: string): boolean {
  return /^(chrome|swyr):\/\/newtab\/?$/i.test(url.trim())
}

/**
 * Chrome's rules for the URL of tabs.create, tabs.update and windows.create (ExtensionTabUtil::PrepareURLForNavigation
 * and the tabs API): null when the extension may navigate there, else the error it gets. Relative URLs resolve
 * inside the extension. javascript: and data: are refused always; file: only for an extension with file access;
 * browser pages (swyr://, chrome://, devtools: and the like) never, except the new tab page; extension pages only
 * the extension's own.
 */
export function extensionNavigationRefusal(raw: string, extensionId: string, fileAccess: boolean): string | null {
  let u: URL
  try {
    u = new URL(raw, `chrome-extension://${extensionId}/`)
  } catch {
    return `Invalid url: "${raw}".`
  }
  const scheme = u.protocol.slice(0, -1).toLowerCase()
  if (scheme === 'javascript') return 'JavaScript URLs are not allowed in extension navigations.'
  if (scheme === 'data') return 'Data URLs are not allowed in extension navigations.'
  if (scheme === 'file') return fileAccess ? null : 'Cannot navigate to a file URL without local file access.'
  if (isNewTabUrl(u.href)) return null
  if (INTERNAL_SCHEMES.has(scheme) || scheme === 'chrome-search') return `Cannot navigate to a ${scheme}:// page.`
  if (scheme === 'about') return u.href === 'about:blank' ? null : `Cannot navigate to ${u.href}.`
  if (scheme === 'chrome-extension') return u.host === extensionId ? null : "Cannot navigate to another extension's page."
  if (scheme === 'blob' || scheme === 'filesystem') {
    const inner = u.pathname
    return inner.toLowerCase().startsWith(`chrome-extension://${extensionId}/`) || /^https?:/i.test(inner) ? null : `Cannot navigate to a ${scheme}: URL of that origin.`
  }
  return null
}

/** device names Windows reserves (Chrome refuses them on every platform), and names the shell treats specially */
const RESERVED_NAMES = ['con', 'prn', 'aux', 'nul', 'clock$', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`com${n}`, `lpt${n}`])]
const SHELL_EXTENSIONS = new Set(['lnk', 'local', 'scf', 'url'])
/** folder names macOS treats as one runnable or loadable item (an app, a plug-in...): never made by a download */
const BUNDLE_FOLDERS = new Set(['app', 'bundle', 'framework', 'plugin', 'kext', 'prefpane', 'saver', 'service', 'workflow', 'action'])

/**
 * downloads.download filename: Chrome's IsSafePortableRelativePath. A relative path of plain names: never absolute,
 * never `..` or `.` or an empty part, no characters a file system refuses, no name starting with a dot or ending in
 * a dot or a space, no reserved device name and no shell shortcut type. null when it is fine, else the error.
 */
export function downloadFilenameRefusal(name: unknown): string | null {
  if (typeof name !== 'string' || !name || name.length > 1024) return 'Invalid filename'
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-z]:/i.test(name)) return 'Invalid filename'
  const parts = name.split('/')
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || part.length > 255) return 'Invalid filename'
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f"*:<>?\\|]/.test(part)) return 'Invalid filename'
    if (part.startsWith('.') || /[. ]$/.test(part) || /^\s/.test(part)) return 'Invalid filename'
    const lower = part.toLowerCase()
    if (RESERVED_NAMES.some((d) => lower === d || lower.startsWith(d + '.')) || lower === 'desktop.ini' || lower === 'thumbs.db') return 'Invalid filename'
    const dot = lower.lastIndexOf('.')
    if (dot > 0 && SHELL_EXTENSIONS.has(lower.slice(dot + 1))) return 'Invalid filename'
    if (i < parts.length - 1 && dot > 0 && BUNDLE_FOLDERS.has(lower.slice(dot + 1))) return 'Invalid filename'
  }
  return null
}

interface SitePattern {
  scheme: string
  /** '*' for every host, else a host as the URL parser writes it; sub: its subdomains too (*.host) */
  host: string
  sub: boolean
  /** null: every port */
  port: string | null
  path: string
}

/** the parts of a site pattern, or null for one that is not <scheme>://<host><path> with a star only where one may be */
function sitePattern(pattern: string): SitePattern | null {
  const m = /^(\*|[a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(pattern)
  if (!m || /[@?#\\\s]/.test(m[2])) return null
  const scheme = m[1].toLowerCase()
  const path = m[3] ?? '/'
  // a file pattern has no host that counts (matchesPattern)
  if (scheme === 'file') return { scheme, host: '', sub: false, port: null, path }
  const hp = /^(.*?)(?::(\d+|\*))?$/.exec(m[2])
  const port = !hp?.[2] || hp[2] === '*' ? null : hp[2]
  const name = hp?.[1] ?? ''
  if (name === '*') return { scheme, host: '*', sub: false, port, path }
  const sub = name.startsWith('*.')
  const host = patternHost((sub ? name.slice(2) : name).toLowerCase())
  if (!host || host.includes('*')) return null
  return { scheme, host, sub, port, path }
}

/** whether every path that matches glob `want` matches `have`: equal, or have is a fixed start and one star at the end */
function pathCovered(want: string, have: string): boolean {
  if (want === have) return true
  const start = have.slice(0, -1)
  return have.endsWith('*') && !start.includes('*') && want.startsWith(start)
}

/**
 * whether everything pattern `want` matches is matched by one of `have` (Chrome's URLPattern::Contains): its scheme,
 * host and port each the same or narrower, never wider. The path of a pattern for one host does not count, as Chrome
 * holds host permissions (hostPatternMatches); for a wildcard scheme or host and for files it must be covered too.
 */
export function originPatternCovered(want: string, have: string[]): boolean {
  if (have.includes(want) || have.includes('<all_urls>')) return true
  const w = sitePattern(want)
  if (!w) return false
  const wildcard = w.scheme === '*' || w.host === '*' || w.sub
  return have.some((pattern) => {
    const h = sitePattern(pattern)
    if (!h) return false
    if (h.scheme !== w.scheme && !(h.scheme === '*' && (w.scheme === 'http' || w.scheme === 'https'))) return false
    if (h.port !== null && h.port !== w.port) return false
    if (h.host !== '*') {
      if (w.host === '*') return false
      const inside = h.sub ? w.host === h.host || w.host.endsWith('.' + h.host) : w.host === h.host && !w.sub
      if (!inside) return false
    }
    return (!wildcard && w.scheme !== 'file') || pathCovered(w.path, h.path)
  })
}

/** the DownloadItem fields downloads.search may filter on by value and sort by */
export const DOWNLOAD_FIELDS = ['id', 'url', 'finalUrl', 'filename', 'danger', 'mime', 'startTime', 'endTime', 'state', 'paused', 'error', 'bytesReceived', 'totalBytes', 'fileSize', 'exists', 'incognito', 'canResume', 'referrer'] as const

/** a downloads.search value comparison: numbers as numbers, strings as strings, a missing value after any other */
export function compareDownloadValues(a: unknown, b: unknown): number {
  const missing = (v: unknown): boolean => v === undefined || v === null
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  const x = String(a)
  const y = String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * downloads.search orderBy: each key a DownloadItem field, '-' first for descending; ties keep the next key's order.
 * Returns the sorted copy, or throws Chrome's error for an unknown field.
 */
export function sortDownloads<T extends Record<string, unknown>>(items: T[], orderBy: unknown): T[] {
  const keys = Array.isArray(orderBy) ? orderBy : orderBy === undefined ? ['-startTime'] : null
  if (!keys || keys.some((k) => typeof k !== 'string' || !(DOWNLOAD_FIELDS as readonly string[]).includes(k.replace(/^-/, '')))) throw new Error('Invalid orderBy field')
  const order = (keys as string[]).map((k) => ({ field: k.replace(/^-/, ''), desc: k.startsWith('-') }))
  return [...items].sort((a, b) => {
    for (const { field, desc } of order) {
      const c = compareDownloadValues(a[field], b[field])
      if (c) return desc ? -c : c
    }
    return 0
  })
}

/**
 * downloads.search's plain filters (everything but the regular expressions, which the caller runs with a time limit):
 * equal fields, query terms in the filename or URL (a '-' term must not be there; case-insensitive), times before or
 * after, sizes greater or less. Throws Chrome's error for a malformed filter.
 */
export function downloadMatchesQuery(item: Record<string, unknown>, q: Record<string, unknown>): boolean {
  for (const k of DOWNLOAD_FIELDS) if (q[k] !== undefined && item[k] !== q[k]) return false
  if (q.query !== undefined) {
    if (!Array.isArray(q.query) || q.query.some((t) => typeof t !== 'string')) throw new Error('Invalid query filter')
    const hay = `${String(item.filename ?? '')}\n${String(item.url ?? '')}\n${String(item.finalUrl ?? '')}`.toLowerCase()
    for (const term of q.query as string[]) {
      const neg = term.startsWith('-')
      const t = (neg ? term.slice(1) : term).toLowerCase()
      if (!t) continue
      if (hay.includes(t) === neg) return false
    }
  }
  const time = (v: unknown, name: string): number => {
    const n = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN
    if (!Number.isFinite(n)) throw new Error(`Invalid ${name}`)
    return n
  }
  const at = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN)
  if (q.startedBefore !== undefined && !(at(item.startTime) < time(q.startedBefore, 'startedBefore'))) return false
  if (q.startedAfter !== undefined && !(at(item.startTime) > time(q.startedAfter, 'startedAfter'))) return false
  if (q.endedBefore !== undefined && !(at(item.endTime) < time(q.endedBefore, 'endedBefore'))) return false
  if (q.endedAfter !== undefined && !(at(item.endTime) > time(q.endedAfter, 'endedAfter'))) return false
  if (typeof q.totalBytesGreater === 'number' && !(Number(item.totalBytes) > q.totalBytesGreater)) return false
  if (typeof q.totalBytesLess === 'number' && !(Number(item.totalBytes) < q.totalBytesLess)) return false
  return true
}

/** the credential request headers a debugger command may set only for hosts the extension holds a permission for */
const CREDENTIAL_REQUEST_HEADERS = new Set(['cookie', 'cookie2', 'authorization', 'proxy-authorization'])

/** the names in a CDP header list ([{ name, value }]) or header object ({ name: value }), lower case */
export function headerNames(h: unknown): string[] {
  if (Array.isArray(h)) return h.map((x) => String((x as { name?: unknown } | null)?.name ?? '').trim().toLowerCase())
  if (h && typeof h === 'object') return Object.keys(h).map((k) => k.trim().toLowerCase())
  return []
}
export const setsCredentialHeader = (h: unknown): boolean => headerNames(h).some((n) => CREDENTIAL_REQUEST_HEADERS.has(n))

/** the credential headers of a CDP request's header object, as a CDP header list (kept from the event the extension saw without them) */
export function credentialHeaderEntries(headers: unknown): Array<{ name: string; value: string }> {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return []
  return Object.entries(headers as Record<string, unknown>)
    .filter(([k]) => CREDENTIAL_REQUEST_HEADERS.has(k.trim().toLowerCase()))
    .map(([name, value]) => ({ name, value: String(value) }))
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
/** methods of the allowed domains that are refused all the same */
const REFUSED_IN_ALLOWED = new Set([
  // the cookie jar, through the Page domain's older commands (whether or not the engine still has them)
  'Page.getCookies',
  'Page.deleteCookie',
  'Page.setDownloadBehavior',
  // the window a page is in is the person's to bring to the front
  'Page.bringToFront',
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
    // only the tab's own subtargets: flat sessions (without flatten, child messages would travel inside events that
    // no session map sees), and no other target's info
    if (method === 'Target.setAutoAttach' && p.flatten !== true) return 'Target.setAutoAttach needs flatten: true.'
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

function internalV4([a, b, c]: number[]): boolean {
  return (
    a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    // protocol assignments (192.0.0.0/24), multicast (224.0.0.0/4), reserved and broadcast (240.0.0.0/4)
    (a === 192 && b === 0 && c === 0) || a >= 224
  )
}

/**
 * whether an IP address is on this machine or the local network: loopback, private, link-local, carrier-grade NAT,
 * unspecified, protocol-assignment, multicast, reserved and broadcast IPv4 addresses; the IPv6 loopback, unspecified,
 * unique-local, link-local and multicast ranges, and IPv6 forms that carry an IPv4 address (mapped, compatible,
 * NAT64, 6to4) judged by that address. The documentation and benchmarking ranges are not counted: they are never
 * routed on the internet, the benchmarking range is what proxies that answer every name with a stand-in address hand
 * out for public sites, and test runs use the documentation range as their public stand-in. Not an address: false.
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
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00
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

/**
 * Fetch.continueWithAuth's authChallengeResponse as swyr sends it: exactly { response } for Default and CancelAuth (no
 * name or password rides along), exactly { response, username, password } (strings) for ProvideCredentials; null for
 * anything else
 */
export function authChallengeAnswer(v: unknown): { response: 'Default' | 'CancelAuth' } | { response: 'ProvideCredentials'; username: string; password: string } | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  if (r.response === 'Default' || r.response === 'CancelAuth') return { response: r.response }
  if (r.response !== 'ProvideCredentials') return null
  const { username = '', password = '' } = r
  if (typeof username !== 'string' || typeof password !== 'string') return null
  return { response: 'ProvideCredentials', username, password }
}
