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
        const base = host.slice(2)
        if (actual !== base && !actual.endsWith('.' + base)) return false
      } else if (host !== actual) return false
    }
  }
  return globMatch(ppath, u.pathname + u.search)
}

/** a glob where * matches any run of characters */
export function globMatch(glob: string, text: string): boolean {
  const re = new RegExp('^' + glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return re.test(text)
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

/** debugger commands an extension may never send: they reach past the tab (other targets, the browser, local files) */
const BLOCKED_COMMANDS = new Set([
  'Browser.close',
  'Browser.crash',
  'Browser.crashGpuProcess',
  'Browser.setDownloadBehavior',
  'Browser.grantPermissions',
  'Browser.resetPermissions',
  'Browser.setPermission',
  'Browser.executeBrowserCommand',
  'Browser.getBrowserCommandLine',
  'Browser.setWindowBounds',
  'Browser.getWindowForTarget',
  'Page.setDownloadBehavior',
  'Page.crash',
  'Page.close',
  'DOM.setFileInputFiles',
  'Network.getAllCookies',
  'Storage.getCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Target.attachToBrowserTarget',
  'Target.createTarget',
  'Target.closeTarget',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'Target.exposeDevToolsProtocol',
  'Target.getTargets',
  'Target.setDiscoverTargets',
  'Target.setRemoteLocations',
  'Target.attachToTarget',
  'Target.activateTarget'
])
const BLOCKED_DOMAINS = new Set(['SystemInfo', 'Tethering', 'Tracing', 'Cast', 'DeviceAccess', 'Extensions', 'PWA', 'BluetoothEmulation'])

/** null when the command may be sent, else the error the extension gets */
export function debuggerCommandRefusal(method: unknown, params: unknown, extensionId: string): string | null {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) return 'Invalid method.'
  const domain = method.split('.')[0]
  if (BLOCKED_COMMANDS.has(method) || BLOCKED_DOMAINS.has(domain)) return `'${method}' is not allowed.`
  if (method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry') {
    const url = params && typeof params === 'object' ? (params as { url?: unknown }).url : undefined
    if (method === 'Page.navigate' && (typeof url !== 'string' || !mayDebugUrl(url, extensionId))) return 'Navigating to that URL is not allowed.'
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
