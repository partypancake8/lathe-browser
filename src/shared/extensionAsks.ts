// What an extension's permissions.request prompt lists (PermissionPrompt.tsx), as plain words: access to every site
// first and on its own line, then each other permission or site once. The extension's name is capped so a long one
// cannot push the list out of view.

/** the longest extension name the prompt shows (longer ones end in an ellipsis) */
export const EXTENSION_NAME_MAX = 60

/**
 * what an extension's optional permission lets it do, in the words of the prompt. A Map, so a name such as
 * "constructor" or "__proto__" is never read from Object.prototype.
 */
const ASKS = new Map<string, string>([
  ['tabs', 'read your tabs and their addresses'],
  ['history', 'read and change your browsing history'],
  ['bookmarks', 'read and change your bookmarks'],
  ['downloads', 'manage your downloads'],
  ['cookies', 'read and change cookies of the sites it may reach'],
  ['contextMenus', 'add items to the right-click menu'],
  ['notifications', 'show notifications'],
  ['clipboardRead', 'read what you copy'],
  ['clipboardWrite', 'change what you copy'],
  ['webNavigation', 'see where your tabs go'],
  ['debugger', 'control and read tabs with the debugger'],
  ['management', 'manage your other extensions']
])

/** every API permission name Chrome knows (permissions.request refuses any other name before asking) */
const KNOWN_PERMISSIONS = new Set<string>([
  'activeTab', 'alarms', 'background', 'bookmarks', 'browsingData', 'certificateProvider', 'clipboardRead', 'clipboardWrite',
  'contentSettings', 'contextMenus', 'cookies', 'debugger', 'declarativeContent', 'declarativeNetRequest',
  'declarativeNetRequestFeedback', 'declarativeNetRequestWithHostAccess', 'desktopCapture', 'dns', 'documentScan', 'downloads',
  'downloads.open', 'downloads.ui', 'favicon', 'fileBrowserHandler', 'fileSystemProvider', 'fontSettings', 'gcm', 'geolocation',
  'history', 'identity', 'identity.email', 'idle', 'loginState', 'management', 'nativeMessaging', 'notifications', 'offscreen',
  'pageCapture', 'platformKeys', 'power', 'printerProvider', 'printing', 'printingMetrics', 'privacy', 'processes', 'proxy',
  'readingList', 'runtime', 'scripting', 'search', 'sessions', 'sidePanel', 'storage', 'system.cpu', 'system.display',
  'system.memory', 'system.storage', 'tabCapture', 'tabGroups', 'tabs', 'topSites', 'tts', 'ttsEngine', 'unlimitedStorage',
  'userScripts', 'vpnProvider', 'wallpaper', 'webAuthenticationProxy', 'webNavigation', 'webRequest', 'webRequestAuthProvider',
  'webRequestBlocking'
])

/** whether `name` is an API permission Chrome knows (never a property every object has, such as "constructor") */
export function isKnownPermission(name: string): boolean {
  return KNOWN_PERMISSIONS.has(name)
}

/** the line that says the extension may reach every website */
export const ALL_SITES_LINE = 'Read and change everything on every website'

/**
 * a name a page, a file or an extension chose, as a prompt shows it: one line, without control characters and the
 * invisible ones that turn text around (a file name could read backwards)
 */
export function plainName(name: string): string {
  return name.replace(/[\p{C}\s]+/gu, ' ').trim()
}

/** an extension name as the prompt shows it: plain, at most EXTENSION_NAME_MAX characters */
export function capExtensionName(name: string): string {
  const clean = plainName(name)
  const chars = [...clean]
  return chars.length > EXTENSION_NAME_MAX ? chars.slice(0, EXTENSION_NAME_MAX - 1).join('').trimEnd() + '…' : clean
}

/** whether a requested site pattern covers every website */
function isAllSites(x: string): boolean {
  if (x === '<all_urls>') return true
  const m = /^(\*|https?|wss?|ftp):\/\/([^/]*)/i.exec(x)
  return !!m && m[2] === '*'
}

/**
 * the host a site pattern names, as a URL parser reads it (never the pattern's raw text, so a name or password in
 * front of an @ is never shown as the site); a leading "*." stays
 */
function patternHost(authority: string): string {
  const wild = authority.startsWith('*.') ? '*.' : ''
  const rest = wild ? authority.slice(2) : authority
  try {
    const host = new URL(`https://${rest}/`).hostname
    return host ? wild + host : ''
  } catch {
    return ''
  }
}

/** one other optional permission or site, as a line; null for a name that is no permission at all */
function askLine(x: string): string | null {
  const site = /^[a-z*]+:\/\/([^/]*)/i.exec(x)
  if (site) return `Read and change your data on ${patternHost(site[1]).slice(0, 253) || 'a site it does not name'}`
  if (!isKnownPermission(x)) return null
  const words = ASKS.get(x) ?? `use ${x}`
  return words[0].toUpperCase() + words.slice(1)
}

/** the prompt's lines: allSites (shown first, on its own) when any ask reaches every site, then the others once each */
export function extensionAskLines(asks: string[]): { allSites: string | null; lines: string[] } {
  const allSites = asks.some(isAllSites) ? ALL_SITES_LINE : null
  const lines = [...new Set(asks.filter((x) => !isAllSites(x)).map(askLine))].filter((l): l is string => l !== null)
  return { allSites, lines }
}
