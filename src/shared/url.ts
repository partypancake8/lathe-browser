// Turn command bar input into a URL: a real URL, a bare domain, or a search.

// javascript: and vbscript: are not here (typed, they are searched for); data: and file: typed in a renderer are
// refused by the IPC guard (src/main/security/IpcGuard.ts)
const SCHEME_RE = /^(https?|swyr|file|about|data|chrome|view-source|mailto):/i
/** a host name in ASCII (an internationalized one after punycode): dot separated labels, a letter top level or xn-- */
const ASCII_HOST_RE = /^([a-z0-9-]+\.)+([a-z]{2,}|xn--[a-z0-9-]{2,})$/i
/** hosts that open over plain http: localhost, an IPv4 address, a bracketed IPv6 address */
const LOCAL_HOST_RE = /^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i
/** typed text as host, port and the rest (path, query or fragment); no user name, no spaces */
const TYPED_RE = /^(\[[0-9a-f:.]+\]|[^\s/?#:@\\[\]]+)(:\d{1,5})?([/?#].*)?$/iu

export const DEFAULT_SEARCH = 'https://www.google.com/search?q=%s'

/** the typed host in the form a URL carries (punycode for an internationalized name), or null when it is not one */
function typedHost(host: string): { host: string; local: boolean } | null {
  if (LOCAL_HOST_RE.test(host)) return { host: host.toLowerCase(), local: true }
  if (ASCII_HOST_RE.test(host)) return { host, local: false }
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(host)) return null
  try {
    const ascii = new URL(`http://${host}/`).hostname
    return ASCII_HOST_RE.test(ascii) ? { host: ascii, local: false } : null
  } catch {
    return null
  }
}

/** a scheme-less address the person typed (example.com/x, localhost:3000, [::1]:8080), with its URL; null if not one */
export function typedAddress(t: string): string | null {
  const m = TYPED_RE.exec(t)
  if (!m) return null
  const h = typedHost(m[1])
  if (!h) return null
  return (h.local ? 'http://' : 'https://') + h.host + (m[2] ?? '') + (m[3] ?? '')
}

/** quotes and brackets that may stand around the whole text, each with what closes it */
const AROUND = new Map([
  ['"', '"'], ["'", "'"], ['`', '`'], ['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'],
  ['\u201c', '\u201d'], ['\u201d', '\u201d'], ['\u201e', '\u201c\u201d'], ['\u2018', '\u2019'], ['\u201a', '\u2018\u2019'], ['\u00ab', '\u00bb'], ['\u2039', '\u203a'],
  ['\u300c', '\u300d'], ['\u300e', '\u300f'], ['\u3008', '\u3009'], ['\u300a', '\u300b'], ['\u3010', '\u3011']
])

/** the text without quotes or brackets around it and without the punctuation of a sentence at its end */
function bared(text: string): string {
  let from = 0
  let to = text.length
  for (;;) {
    while (to > from && '.,;!?'.includes(text[to - 1])) to--
    if (to - from < 2 || !AROUND.get(text[from])?.includes(text[to - 1])) return text.slice(from, to)
    from++
    to--
  }
}

/** a host typedAddress takes, with a port and a path or not, that a URL can hold; null for other text and for a query */
function hostAndPath(rest: string): { typed: string; url: string } | null {
  const url = /[?#]/.test(rest) ? null : typedAddress(rest)
  try {
    return url && new URL(url).hostname ? { typed: rest, url } : null
  } catch {
    return null
  }
}

/** zero width space, non-joiner and joiner, word joiner and byte order mark: a password can be pasted with one in it, and the last counts as white space */
const NO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff]/g

/**
 * one word (no white space) with a colon and an @ somewhere after it can hold a password. This comes before the text is
 * read as an address or a search:
 *  - user:password@host, with something on each side of the colon, one @, no / ? or # before it and a host after it that
 *    swyr opens when it is typed alone: that host with its port and path, without what stood before it
 *  - http:// or https:// in front: that address as it is (kept), without quotes or brackets around it
 *  - null for text to be read as an address or a search: a mailto or file address typed as such, one with :// and another
 *    scheme that swyr opens, and other text with a slash between the colon and the @ (site:host.example/@name,
 *    host.example:8080/a@b)
 *  - 'unsure' for others, which are neither opened nor searched for: user:password@name, host.example:8080?x=a@b, and an
 *    address with :// and a scheme that swyr does not open (ftp://user:password@host)
 * Judged with wide signs read as plain ones (NFKC), without the characters of NO_WIDTH_RE, quotes or brackets around it
 * and punctuation at its end.
 */
export function typedSignIn(input: string): { typed: string; url: string; kept?: true } | 'unsure' | null {
  const t = input.replace(NO_WIDTH_RE, '').trim()
  if (/\s/.test(t)) return null
  const plain = t.normalize('NFKC')
  const word = bared(plain)
  const colon = word.indexOf(':')
  const at = colon < 0 ? -1 : word.indexOf('@', colon + 1)
  if (at < 0) return null
  if (/^(mailto|file):/i.test(input.trim()) && looksLikeUrl(input)) return null
  const before = word.slice(0, colon)
  if (word.startsWith('//', colon + 1) && !/[/?#]/.test(before)) {
    if (/^https?$/i.test(before)) {
      const url = [t, bared(t)].find((x) => /^https?:/i.test(x)) ?? word
      return { typed: url, url, kept: true }
    }
    return looksLikeUrl(input) ? null : 'unsure'
  }
  if (word.slice(colon + 1, at).includes('/')) return null
  if (!before || at === colon + 1 || word.indexOf('@') !== at || word.includes('@', at + 1) || /[/?#]/.test(word.slice(0, at))) return 'unsure'
  // what is opened is the text as it was typed, where that is a host and a path by itself
  const asTyped = plain.startsWith(word) ? hostAndPath(t.slice(t.search(/[@\ufe6b\uff20]/) + 1)) : null
  return asTyped ?? hostAndPath(word.slice(at + 1)) ?? 'unsure'
}

/** whether an address typed with its scheme holds a user name or a password (http://user:password@host) */
function holdsSignIn(url: string): boolean {
  try {
    const u = new URL(url.replace(/^(view-source:)+/i, ''))
    return Boolean(u.username || u.password)
  } catch {
    // (http or https text the engine cannot read as an address: what stands before an @ in it may still be one)
    return /^https?:/i.test(url) && url.includes('@')
  }
}

export function looksLikeUrl(input: string): boolean {
  const t = input.trim()
  if (!t || /\s/.test(t)) return false
  return SCHEME_RE.test(t) || typedAddress(t) !== null
}

/** a search engine's own operators, the only words with something right after their colon in text sent for suggestions */
const SEARCH_OPERATOR_RE = /^-?(site|filetype|ext|intitle|inurl|intext|define|before|after):/i
/** a time or a ratio: 12:30, 16:9, 1:02:03 */
const TIME_OR_RATIO_RE = /^\d{1,3}:\d{1,3}(:\d{2})?$/
/** an ordinary word with a colon after it, as in a title (Star Wars: Andor); a host name or an IP address is none */
const WORD_COLON_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}'\u2019&+-]*["'\u2019\u201d)\]]*:$/u
/** the start of an address (ftp: before its //) at the end of the text or with a space after it */
const SCHEME_WORD_RE = /(^|\s)["'(]*(https?|wss?|s?ftps?|ssh|smb|cifs|afp|nfs|vnc|rdp|telnet|ldaps?|file|data|blob|javascript|vbscript|view-source|mailto|tel|sms):(\s|$)/i
/** two plain words with one slash (and/or, TCP/IP, 24/7), or a date */
const PLAIN_SLASH_RE = /^([\p{L}\p{N}]+\/[\p{L}\p{N}]+|\d{1,4}\/\d{1,2}\/\d{1,4})$/u

/** quotes, brackets and punctuation around a word, in any script */
const OPENING_RE = /^["'([{<\p{Ps}\p{Pi}\u201a\u201e]+/u
const CLOSING_RE = /["')\]}>,;\p{Pe}\p{Pf}\u201c\u2026\u3001\u3002\uff0c\uff1b]+$/u
/** 13 digits or more, as in a card number: together, or with up to three spaces, dots, commas, underscores or dashes between two of them */
const CARD_RE = /\d(?:[\s.,_\u2010-\u2015\u2212-]{0,3}\d){12,}/
/** a word, one equals sign and something after it, with or without spaces around the sign (password = ...) */
const NAME_VALUE_RE = /[\p{L}_][^\s=]*\s*=(?!=)\s*[^\s=]/u
/** one of a fixed list of words, a colon and something after it (password: ...) */
const SECRET_LABEL_RE = /(?<![\p{L}\p{N}])(password|passwd|passphrase|passcode|pass|pwd|pin|secret|token|key|cvv|cvc|ssn|otp|login|username|user)["'\u2019\u201d)\]]*\s*:\s*\S/iu
/** an IPv4 address anywhere in the text (four numbers with dots between them) */
const IPV4_RE = /(^|[^\d.])\d{1,3}(\.\d{1,3}){3}(?!\.?\d)/

/** one word of a search phrase: not part of an address, a local path, a sign-in or a key */
function plainWord(typed: string): boolean {
  const word = typed.replace(OPENING_RE, '').replace(CLOSING_RE, '').replace(SEARCH_OPERATOR_RE, '')
  if (/[@\\]/.test(word) || word.startsWith('~')) return false
  if (word.includes(':') && !TIME_OR_RATIO_RE.test(word) && !WORD_COLON_RE.test(word)) return false
  if (word.includes('/') && !PLAIN_SLASH_RE.test(word)) return false
  // a name joined to its value (password=..., ?id=...)
  if (/[^=]=+[^=]|[?&#][^=]*=/.test(word)) return false
  // a key or token: a long run with letters mixed with digits (or longer than any word)
  for (const [run] of word.matchAll(/[\x21-\x7e]{20,}/g)) if ((/\d/.test(run) && /[a-z]/i.test(run)) || run.length >= 40) return false
  return true
}

/**
 * whether typed text is plainly words to search for, the only text that may go to a suggestion service while it is
 * being typed. Text shaped like an address, a local path, a user name with a password, a name=value, a long key or a
 * card number is not, nor is one word with a colon inside it (user:password as it is being typed, but define:word too).
 * That costs only the suggestions; what Enter does is for resolveWithSettings to say. It judges the shape
 * of the text as it stands. Some private text looks like words and passes, such as a bare password, one after a word
 * with no sign between them (password hunter2) or after a label in another language, a single host name, word/word, and
 * the first characters of a key typed by hand.
 */
export function isPlainSearchPhrase(input: string): boolean {
  const t = input.trim()
  // eslint-disable-next-line no-control-regex
  if (!t || t.length > 200 || /[\x00-\x1f\x7f\u2028\u2029]/.test(t)) return false
  // (a wide colon or @ counts as a plain one, and the characters of NO_WIDTH_RE do not count)
  const plain = t.replace(NO_WIDTH_RE, '').normalize('NFKC')
  // user:password while it is typed, before the @ is there
  if (!/\s/.test(t.replace(NO_WIDTH_RE, '')) && /:[^/]/.test(plain)) return false
  if (looksLikeUrl(plain) || SCHEME_WORD_RE.test(plain) || CARD_RE.test(plain)) return false
  if (NAME_VALUE_RE.test(plain) || SECRET_LABEL_RE.test(plain) || IPV4_RE.test(plain)) return false
  return plain.split(/\s+/).every(plainWord)
}

/**
 * a search address typed into Settings: an http or https URL with %s where the search words go, no user name or
 * password in it; null when it is not one (script, file and other addresses are never kept)
 */
export function cleanSearchTemplate(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (!t || t.length > 2048 || /\s/.test(t) || !t.includes('%s')) return null
  try {
    const u = new URL(t.replace(/%s/g, 'x'))
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname || u.username || u.password) return null
    return t
  } catch {
    return null
  }
}

/**
 * a suggestions address typed into Settings (OpenSearch JSON, %s for the words), as the {query} form main fetches.
 * main sends every typed word there in the background, so it must be https; plain http only on this machine
 * (localhost, 127.0.0.1, [::1]). The search address itself may stay http: the person opens that one.
 */
export function cleanSuggestTemplate(v: unknown): string | null {
  const t = cleanSearchTemplate(v)
  if (!t) return null
  try {
    const u = new URL(t.replace(/%s/g, 'x'))
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null
  } catch {
    return null
  }
  return t.replace('%s', '{query}')
}

/** the search address for the words: line breaks and runs of spaces become one space, every %s gets the words. An empty template (Settings.searchEngine) is the default one */
export function searchUrl(query: string, template = DEFAULT_SEARCH): string {
  return (template || DEFAULT_SEARCH).split('%s').join(encodeURIComponent(query.replace(/\s+/g, ' ').trim()))
}

/** the address the text opens or the search for it; empty for text that is neither opened nor searched for (typedSignIn) */
export function resolveInput(input: string, template = DEFAULT_SEARCH): string {
  const t = input.trim()
  if (!t) return 'swyr://newtab'
  const signIn = typedSignIn(t)
  if (signIn) return signIn === 'unsure' ? '' : signIn.url
  // text with a space or a line break in it is words to search for, even when it starts like an address
  if (/\s/.test(t)) return searchUrl(t, template)
  if (SCHEME_RE.test(t)) return t
  return typedAddress(t) ?? searchUrl(t, template)
}

/**
 * the address a link card on a canvas points to: http, https and mailto addresses as typed, a bare address with
 * https:// in front; null for script, data, file and other addresses, which a card never holds
 */
export function linkCardAddress(input: string): string | null {
  const v = input.trim()
  if (!v || /\s/.test(v)) return null
  if (/^https?:\/\//i.test(v) || /^mailto:[^/]/i.test(v)) return v
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) && !typedAddress(v)) return null
  return `https://${v}`
}

export function displayUrl(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol === 'swyr:') return url.replace(/\/$/, '')
    return u.host + (u.pathname === '/' ? '' : u.pathname)
  } catch {
    return url
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

export interface ResolvedInput {
  /** empty for held */
  url: string
  /** held: neither opened nor searched for, the label says why */
  kind: 'url' | 'search' | 'siteSearch' | 'held'
  label: string
  /** a user name and password in front of the host: left out of url and typed, or kept in an address typed with its scheme */
  signIn?: 'leftOut' | 'kept'
  /** the address as typed, without them, or without the quotes around it */
  typed?: string
}

/** what a window says when the user name and password were left out of the address it opens */
export const SIGN_IN_LEFT_OUT = 'The user name and password were left out'
/** what it says of text that may hold a password and is neither opened nor searched for */
export const SIGN_IN_UNSURE = 'This may hold a password, so it is not opened or searched.'

/** resolve with site search keywords ("yt cats") and the default engine */
export function resolveWithSettings(
  input: string,
  settings: { searchEngine: string; siteSearch: { keyword: string; name: string; urlTemplate: string }[] }
): ResolvedInput {
  const t = input.trim()
  const signIn = typedSignIn(t)
  if (signIn === 'unsure') return { url: '', kind: 'held', label: SIGN_IN_UNSURE }
  if (signIn) {
    const how = signIn.kept ? (holdsSignIn(signIn.url) ? ({ signIn: 'kept' } as const) : {}) : ({ signIn: 'leftOut' } as const)
    return { url: signIn.url, kind: 'url', label: signIn.typed, typed: signIn.typed, ...how }
  }
  // the words may run over more than one line (pasted text)
  const m = /^(\S+)\s+([\s\S]+)$/.exec(t)
  if (m) {
    const site = settings.siteSearch.find((s) => s.keyword.toLowerCase() === m[1].toLowerCase())
    if (site) return { url: searchUrl(m[2], site.urlTemplate), kind: 'siteSearch', label: `Search ${site.name} for "${m[2]}"` }
  }
  if (looksLikeUrl(t)) return { url: resolveInput(t), kind: 'url', label: t, ...(holdsSignIn(t) ? { signIn: 'kept' } : {}) }
  return { url: searchUrl(t, settings.searchEngine || DEFAULT_SEARCH), kind: 'search', label: `Search for "${t}"` }
}
