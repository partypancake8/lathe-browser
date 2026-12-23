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
/** an English word that names a sign-in or a secret, a colon and something after it (password: ...) */
const SECRET_LABEL_RE = /(?<![\p{L}\p{N}])(password|passwd|passphrase|passcode|pass|pwd|pin|secret|token|key|cvv|cvc|ssn|otp|login|username|user)["'\u2019\u201d)\]]*\s*:\s*\S/iu
/** an IPv4 address anywhere in the text (four numbers with dots between them) */
const IPV4_RE = /(^|[^\d.])\d{1,3}(\.\d{1,3}){3}(?!\.?\d)/

/** one word of a search phrase: not part of an address, a local path, a sign-in or a key */
function plainWord(typed: string): boolean {
  const word = typed.replace(OPENING_RE, '').replace(CLOSING_RE, '').replace(SEARCH_OPERATOR_RE, '')
  if (/[@\uff20\\]/.test(word) || word.startsWith('~')) return false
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
 * card number is not, which costs only the suggestions; searching for it with Enter still works. It judges the shape
 * of the text as it stands. Some private text looks like words and passes, such as a bare password, one after a word
 * with no sign between them (password hunter2) or after a label in another language, a single host name, word/word, and
 * the first characters of a key typed by hand.
 */
export function isPlainSearchPhrase(input: string): boolean {
  const t = input.trim()
  // eslint-disable-next-line no-control-regex
  if (!t || t.length > 200 || /[\x00-\x1f\x7f\u2028\u2029]/.test(t)) return false
  if (looksLikeUrl(t) || SCHEME_WORD_RE.test(t) || CARD_RE.test(t)) return false
  if (NAME_VALUE_RE.test(t) || SECRET_LABEL_RE.test(t) || IPV4_RE.test(t)) return false
  return t.split(/\s+/).every(plainWord)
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

/** the search address for the words: line breaks and runs of spaces become one space, every %s gets the words */
export function searchUrl(query: string, template = DEFAULT_SEARCH): string {
  return template.split('%s').join(encodeURIComponent(query.replace(/\s+/g, ' ').trim()))
}

export function resolveInput(input: string, template = DEFAULT_SEARCH): string {
  const t = input.trim()
  if (!t) return 'swyr://newtab'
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
  url: string
  kind: 'url' | 'search' | 'siteSearch'
  label: string
}

/** resolve with site search keywords ("yt cats") and the default engine */
export function resolveWithSettings(
  input: string,
  settings: { searchEngine: string; siteSearch: { keyword: string; name: string; urlTemplate: string }[] }
): ResolvedInput {
  const t = input.trim()
  // the words may run over more than one line (pasted text)
  const m = /^(\S+)\s+([\s\S]+)$/.exec(t)
  if (m) {
    const site = settings.siteSearch.find((s) => s.keyword.toLowerCase() === m[1].toLowerCase())
    if (site) return { url: searchUrl(m[2], site.urlTemplate), kind: 'siteSearch', label: `Search ${site.name} for "${m[2]}"` }
  }
  if (looksLikeUrl(t)) return { url: resolveInput(t), kind: 'url', label: t }
  return { url: searchUrl(t, settings.searchEngine || DEFAULT_SEARCH), kind: 'search', label: `Search for "${t}"` }
}
