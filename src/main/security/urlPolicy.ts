// URL policy for navigation, window.open, the command layer and external opens. No Electron imports, so
// tests/security.mjs can load this file directly.

/** app schemes a link clicked in a web page may hand to macOS */
export const PAGE_APP_SCHEMES: readonly string[] = ['mailto', 'tel', 'sms', 'facetime', 'zoommtg', 'slack', 'spotify']
/** schemes that open an editor on a local path or a pane of System Settings: links from other apps and swyr's own commands only */
const TRUSTED_ONLY_APP_SCHEMES: readonly string[] = ['vscode', 'x-apple.systempreferences'] // not page: a web page never reaches these
/** schemes link.openExternal hands to macOS besides http and https */
export const EXTERNAL_APP_SCHEMES: readonly string[] = [...PAGE_APP_SCHEMES, ...TRUSTED_ONLY_APP_SCHEMES]

/** data: URLs that only ever render as an image (svg can carry script, so it is not here) */
const SAFE_DATA = /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)[;,]/

/** the URL as a browser parses it: leading and trailing control characters and spaces dropped, tabs and newlines removed */
export function cleanUrl(url: string): string {
  let start = 0
  let end = url.length
  while (start < end && url.charCodeAt(start) <= 0x20) start++
  while (end > start && url.charCodeAt(end - 1) <= 0x20) end--
  return url.slice(start, end).replace(/[\t\n\r]/g, '')
}

/** the lowercased scheme without the colon, or '' when the string has none */
export function schemeOf(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(cleanUrl(url))
  return m ? m[1].toLowerCase() : ''
}

/**
 * how many view-source: in a row are looked behind. An address with more counts as code (isCodeUrl), as a script
 * (isScriptUrl), as one a page may not go to (webContentMayNavigate), and not as a local file (isFile)
 */
const VIEW_SOURCE_DEPTH = 4

/** javascript: and vbscript: URLs (also behind view-source:): refused everywhere, whoever asks */
export function isCodeUrl(url: string, depth = 0): boolean {
  const scheme = schemeOf(url)
  if (scheme === 'javascript' || scheme === 'vbscript') return true
  return scheme === 'view-source' && (depth >= VIEW_SOURCE_DEPTH || isCodeUrl(cleanUrl(url).slice('view-source:'.length), depth + 1))
}

/** URLs that run code in whatever page loads them: javascript:, vbscript: and data: other than plain images */
export function isScriptUrl(url: string, depth = 0): boolean {
  const scheme = schemeOf(url)
  if (scheme === 'javascript' || scheme === 'vbscript') return true
  if (scheme === 'data') return !SAFE_DATA.test(cleanUrl(url).toLowerCase())
  if (scheme === 'view-source') return depth >= VIEW_SOURCE_DEPTH || isScriptUrl(cleanUrl(url).slice('view-source:'.length), depth + 1)
  return false
}

export const isInternal = (url: string): boolean => schemeOf(url) === 'swyr'

/** a note or canvas page: what it shows is a document's own content, which can be imported or pasted */
export function isDocumentPage(url: string): boolean {
  if (!isInternal(url)) return false
  try {
    return ['note', 'canvas'].includes(new URL(cleanUrl(url)).hostname.toLowerCase())
  } catch {
    return false
  }
}

/** the same address, whatever follows a # in either: a page that reloads itself or moves within itself */
function samePage(a: string, b: string): boolean {
  const sansHash = (url: string): string => cleanUrl(url).replace(/#.*$/, '')
  return sansHash(a) === sansHash(b)
}

/**
 * a local file, also behind up to VIEW_SOURCE_DEPTH view-source:. An address with more of them is none: isScriptUrl and
 * isCodeUrl refuse it already wherever a local file is refused, and a page there gets nothing a local file may do
 */
export function isFile(url: string): boolean {
  let at = url
  for (let n = 0; n < VIEW_SOURCE_DEPTH && schemeOf(at) === 'view-source'; n++) at = cleanUrl(at).slice('view-source:'.length)
  return schemeOf(at) === 'file'
}

/**
 * why a URL typed in a renderer (Command Bar, URL field, internal pages) or passed by a page is refused, or null
 * when it may load. fromRenderer: the request came over IPC rather than from swyr's own main process (menus,
 * Link Rules on open-url, the test hook), so local files are refused too.
 */
export function refusedInput(url: string, fromRenderer: boolean): string | null {
  if (isScriptUrl(url)) return 'script URLs never load from input'
  if (fromRenderer && isFile(url)) return 'local files cannot be opened from here'
  return null
}

/** a page at `opener` asks to open `target` in a new tab or window (window.open, target=_blank) */
export function webContentMayOpen(target: string, opener: string): boolean {
  const scheme = schemeOf(target)
  if (isScriptUrl(target)) return false
  if (scheme === 'http' || scheme === 'https') return true
  // a note or canvas opens web pages and nothing else here (its mail links go to the mail app: isNoteMailLink)
  if (isDocumentPage(opener)) return false
  if (cleanUrl(target) === 'about:blank') return true
  // swyr's other pages may open one another; web pages and extensions never reach them
  if (scheme === 'swyr') return isInternal(opener)
  // an extension page may open its own pages
  if (scheme === 'chrome-extension') return schemeOf(opener) === 'chrome-extension' && sameOrigin(target, opener)
  return false
}

/**
 * an image a page shows, as its context menu sees it (Save Image, Open Image in New Tab): web and blob images, and
 * data: URLs that are images. Never a local file or a swyr:// page from the web, never a script URL.
 */
export function webImageKind(src: string, page: string): 'web' | 'blob' | 'data' | null {
  if (!src || src.length > 2_000_000 || isScriptUrl(src)) return null
  const scheme = schemeOf(src)
  if (scheme === 'http' || scheme === 'https') return 'web'
  if (scheme === 'blob') return 'blob'
  if (scheme === 'data') return /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)[;,]/i.test(src) ? 'data' : null
  if (scheme === 'file') return isFile(page) ? 'web' : null
  if (scheme === 'swyr') return isInternal(page) ? 'web' : null
  return null
}

/** a page at `current` starts a navigation (link click, location change, redirect, form) to `target` */
export function webContentMayNavigate(target: string, current: string, depth = 0): boolean {
  const scheme = schemeOf(target)
  if (scheme === 'javascript' || scheme === 'vbscript') return false
  // a note or canvas goes to web pages, and may reload itself. A mail address passes here as it does from other pages, and
  // no page is left for it: the engine asks for the hand-off (PermissionPrompts.ts), which is for web pages alone
  if (isDocumentPage(current)) return scheme === 'http' || scheme === 'https' || scheme === 'mailto' || samePage(target, current)
  // the source of a page is judged as the page itself
  if (scheme === 'view-source') return depth < VIEW_SOURCE_DEPTH && webContentMayNavigate(cleanUrl(target).slice('view-source:'.length), current, depth + 1)
  if (scheme === 'data') return !isScriptUrl(target) || schemeOf(current) === 'data'
  if (scheme === 'swyr') return isInternal(current)
  if (scheme === 'file') return isFile(current)
  return true
}

/**
 * what link.openExternal does with a URL: open it as a web page, hand it to another app, or refuse it.
 * fromPage: a web page asked (a link clicked in it), so only the schemes in PAGE_APP_SCHEMES go to another app
 */
export function externalOpenKind(url: unknown, fromPage = false): 'web' | 'app' | null {
  if (typeof url !== 'string' || url.length > 8192) return null
  const scheme = schemeOf(url)
  if (scheme === 'http' || scheme === 'https') {
    try {
      return new URL(cleanUrl(url)).host ? 'web' : null
    } catch {
      return null
    }
  }
  return (fromPage ? PAGE_APP_SCHEMES : EXTERNAL_APP_SCHEMES).includes(scheme) ? 'app' : null
}

/**
 * whether a link a swyr page opens is a mail link of a note, which goes to the mail app as a mailto: link in a web page
 * does. Notes and mail addresses only (a canvas asks for its own: canvasMailLink in ipc.ts, with the same checks)
 */
export const isNoteMailLink = (url: string, page: string): boolean => /^swyr:\/\/note\/[^/?#]/.test(page) && schemeOf(url) === 'mailto' && externalOpenKind(url, true) === 'app'

/** schemes a page never hands to another app, whatever app claims them */
const NEVER_APP_SCHEMES = new Set([
  ...TRUSTED_ONLY_APP_SCHEMES,
  'http', 'https', 'ws', 'wss', 'ftp', 'file', 'javascript', 'data', 'blob', 'about', 'filesystem', 'view-source',
  'chrome', 'chrome-extension', 'chrome-untrusted', 'devtools', 'swyr', 'applescript', 'shortcuts', 'x-apple-helpbasic', 'help',
  // run a script or a command, or a diagnostic or search tool known for it
  'vbscript', 'ms-msdt', 'search-ms', 'ms-officecmd',
  // open a terminal or a remote shell
  'ssh', 'telnet', 'rlogin', 'x-man-page',
  // mount a volume or connect to another machine
  'smb', 'cifs', 'afp', 'nfs', 'vnc', 'rdp', 'webdav', 'webdavs', 'dav', 'davs',
  // open an editor on a local path, or a pane of System Settings
  'prefs', 'vscode-insiders', 'cursor', 'idea', 'subl', 'txmt'
])
/**
 * the same for whole families: remote shells, file copies and screens, alone or with more behind a dash, dot or plus;
 * schemes carried over ssh (git+ssh); and an editor's name with more behind it (its remote links)
 */
const NEVER_APP_FAMILY = /^(?:(?:ssh|sftp|ftps|scp|rsh|rlogin|telnet|mosh|rsync|sshfs|vnc|rdp)(?:[-.+].*)?|.*\+ssh|(?:vscode|cursor|idea|subl|txmt)[-.+].*)$/
/** a scheme a page may never hand to another app (an answer for it is never stored as Allow) */
export const neverAppScheme = (scheme: string): boolean => NEVER_APP_SCHEMES.has(scheme.toLowerCase()) || NEVER_APP_FAMILY.test(scheme.toLowerCase())

/** test runs: the made-up schemes their app link checks use, each handled by a pretend app (nothing is opened) */
export const TEST_APP_SCHEME = 'x-swyr-test-app'
const TEST_APPS: Record<string, string> = { [TEST_APP_SCHEME]: 'swyr Test App', 'x-swyr-test-other': 'swyr Other App' }

/**
 * the app a page's link would open, for a scheme outside PAGE_APP_SCHEMES that an installed app handles (asked about
 * before anything opens), or null: a scheme a page may never hand off, or one no app handles. appFor: the system's
 * answer (app.getApplicationNameForProtocol); test runs know only the made-up test schemes.
 */
export function appForLink(url: unknown, appFor: (url: string) => string, test = false): string | null {
  if (typeof url !== 'string' || url.length > 8192) return null
  const scheme = schemeOf(url)
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || neverAppScheme(scheme) || PAGE_APP_SCHEMES.includes(scheme)) return null
  if (test) return Object.prototype.hasOwnProperty.call(TEST_APPS, scheme) ? TEST_APPS[scheme] : null
  try {
    const name = appFor(cleanUrl(url))
    return name ? name.replace(/\.app$/i, '') : null
  } catch {
    return null
  }
}

/**
 * a URL's origin as swyr reads it: scheme://host for swyr's own pages and extension pages (the URL standard gives
 * every URL of those schemes the same opaque origin "null"), 'file://' for local files, the URL's origin for web
 * pages, '' for anything without one. The same rule as originOf in sitesettings/SiteSettings.ts.
 */
export function originOf(url: string | undefined): string {
  if (!url) return ''
  try {
    const u = new URL(url)
    if (u.protocol === 'file:') return 'file://'
    if (u.protocol === 'swyr:' || u.protocol === 'chrome-extension:') return u.host ? `${u.protocol}//${u.host.toLowerCase()}` : ''
    return u.origin === 'null' ? '' : u.origin
  } catch {
    return ''
  }
}

/** two URLs of the same origin; a URL without one matches nothing */
function sameOrigin(a: string, b: string): boolean {
  const o = originOf(a)
  return o !== '' && o === originOf(b)
}

/**
 * downloads that run code, install something or open an address when opened (macOS scripts, installers, Automator
 * actions, configuration profiles, Internet location files, saved pages that can run scripts): the Downloads list warns about them and asks before
 * opening one, and swyr never opens them by itself
 */
export const DANGEROUS_DOWNLOAD =
  /\.(dmg|pkg|mpkg|app|sh|command|tool|js|jxa|jar|scpt|scptd|applescript|workflow|wflow|action|terminal|zsh|bash|py|rb|pl|webloc|inetloc|url|fileloc|ftploc|afploc|vncloc|prefpane|osax|mobileconfig|configprofile|shortcut|service|xip|saver|plugin|bundle|kext|dylib|qlgenerator|mdimporter|webarchive)$/i
/**
 * a file name without what trails it unseen: spaces of any kind, invisible format characters (zero-width, direction
 * marks) and control characters, and dots among them
 */
// eslint-disable-next-line no-control-regex
export const trimHiddenTail = (filename: string): string => filename.replace(/[\s.\p{Zs}\p{Cf}\u0000-\u001f\u007f-\u009f]+$/u, '')
/** the name as macOS will treat it: dots, spaces and invisible characters at the end do not count (`setup.pkg. .` is a pkg) */
export const isDangerousDownload = (filename: string): boolean => DANGEROUS_DOWNLOAD.test(trimHiddenTail(filename).trim())
