// Finding pages by what is typed: the one matcher of the command bar's open tabs, bookmarks, history and closed tabs, the
// History page, the Archive and the Library's bookmarks. Pure functions, no Electron or DOM, so tests/unit.mjs checks them
// directly. Nothing here reads or sends anything.
//
// A page matches when each typed word is found in its title, host or path, in any order, whatever the case and accents.
// Six classes, a higher one before a lower one whatever else speaks for a page:
//   START      each word starts the host, a part of it, or a word of the title or path
//   MIDDLE     each word is there as typed, at least one of them in the middle of a word
//   PIECE      what is typed is there in one piece where the words are not looked for: the scheme and www., the codes of an
//              address (%20), a user name in it, a long title or address past the part for the words
//   TYPO       each word is there, but one is one letter off (one wrong, missing, extra or two swapped)
//   LETTERS    as above, but letters of a word were left out ("vstrl ldgrs" for Vostrill Ledgers)
//   SCATTERED  the letters of each word come in this order somewhere in the title and address; only for the short lists a
//              person made (bookmarks, closed tabs, all open tabs), so that "ls" finds "Lake survey"
//
// A site chooses its title and address, so the work for a page is bounded. The words (WORDS_MAX of them, QUERY_MAX letters
// together) are looked for in the first TITLE_MAX and ADDRESS_MAX characters; for a word of up to HEAD letters at most
// PLACES_MAX places are looked at, for a longer one the text is gone over once. PIECE goes once over the first WHOLE_MAX
// characters of the title and as many of the address. TYPO and LETTERS look for WORDS_MAX words, or parts of words that are
// split at a dot or dash, each in LOOSE_TEXT letters, WORD_MAX times at most. SCATTERED goes over SCATTERED_TEXT characters
// twice at most for each word. How many pages are looked at is the caller's to bound (steps.ts).
import { CHARS, inTime, looked, type Steps } from './steps'

export const START = 6
export const MIDDLE = 5
export const PIECE = 4
export const TYPO = 3
export const LETTERS = 2
export const SCATTERED = 1

export const QUERY_MAX = 300
export const WORDS_MAX = 12
export const TITLE_MAX = 400
export const ADDRESS_MAX = 500
/** a word found this often inside other words is not looked for at the start of one any further */
const PLACES_MAX = 32
/** PIECE: this much of a title, and of an address */
const WHOLE_MAX = 16_000
/** TYPO and LETTERS: this much of the words of a page, and words of at most this many letters */
const LOOSE_TEXT = 400
const WORD_MAX = 24
const SCATTERED_TEXT = 10_000
/**
 * the letters a word needs to be looked for with one letter wrong, and with letters left out. With 3 letters one wrong
 * one makes another common word (cat, cot), and 2 letters in order are in most titles
 */
const TYPO_LEAST = 4
const LETTERS_LEAST = 3
/** in the command bar one or two letters are not looked for as a PIECE: they would find each page by its https:// */
const PIECE_LEAST = 3

const ASCII = /^[^\u0080-\uffff]*$/
const OTHER_LETTERS: Record<string, string> = { ø: 'o', ł: 'l', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' }

/** lowercase, without the accents of Latin letters; the marks of other scripts stay with their letters */
export function fold(text: string): string {
  const low = text.toLowerCase()
  if (ASCII.test(low)) return low
  return low
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[øłđßæœı]/g, (c) => OTHER_LETTERS[c])
    .normalize('NFC')
}

/** cut: the text may end within a letter's code, which is then left out */
function decoded(text: string, cut = false): string {
  if (!text.includes('%')) return text
  let t = text
  for (let i = 0; i < (cut ? 5 : 1); i++) {
    try {
      return decodeURIComponent(t)
    } catch {
      t = t.replace(i ? /%[0-9a-f]{2}$/i : /%[0-9a-f]?$/i, '')
    }
  }
  return text
}

/** what a page is matched by, folded */
export interface PageText {
  /** the scheme, and www. when it is there: only SCATTERED looks at them */
  front: string
  /** without www.; empty for an address without one (a file) */
  host: string
  /** where the last part of the host (.com) starts: a word that is nothing but that says little about the page */
  suffix: number
  /** the host and everything after it, without the scheme and www. */
  address: string
  title: string
  /** the address and the title as they are, of any length */
  url: string
  name: string
  /** whether those have something that is not in the fields above, besides the scheme and www. */
  rest: boolean
  /** the first letter of each word of the title, for SCATTERED, made when first needed */
  initials?: string
  /** the words of all three for TYPO and LETTERS, made when first needed */
  tokens?: Letters[]
}

const SCHEME = /^[a-z][a-z0-9+.-]{0,30}:(\/\/)?/i

export function pageText(url: string, title: string, more = ''): PageText {
  // (an entry of a history file can be without a title)
  if (typeof title !== 'string') title = ''
  if (typeof url !== 'string') url = ''
  const short = url.slice(0, ADDRESS_MAX)
  const scheme = SCHEME.exec(short)?.[0] ?? ''
  const rest = short.slice(scheme.length)
  const end = rest.search(/[/?#]/)
  const site = end < 0 ? rest : rest.slice(0, end)
  // (a user name and password in the address are nothing to find a page by)
  const whole = fold(site.slice(site.lastIndexOf('@') + 1))
  const host = whole.replace(/^www\./, '')
  const dot = host.lastIndexOf('.')
  const path = end < 0 ? '' : fold(decoded(rest.slice(end), url.length > ADDRESS_MAX))
  const name = title.slice(0, TITLE_MAX)
  looked[CHARS] += short.length + name.length
  return {
    url,
    name: more ? `${title} ${more}` : title,
    rest: url.length > ADDRESS_MAX || title.length > TITLE_MAX || more.length > 100 || url.includes('%') || url.includes('@'),
    front: scheme.toLowerCase() + whole.slice(0, whole.length - host.length),
    host,
    suffix: dot < 0 ? host.length : dot,
    address: (host + path).slice(0, ADDRESS_MAX),
    title: fold(more ? `${name} ${more.slice(0, 100)}` : name).slice(0, TITLE_MAX + 101)
  }
}

/** one page under two addresses: http and https, with and without www., with and without a last slash */
export function pageKey(url: string): string {
  if (typeof url !== 'string') return ''
  let from = url.startsWith('https://') ? 8 : url.startsWith('http://') ? 7 : 0
  if (!from) return url
  if (url.startsWith('www.', from)) from += 4
  let end = url.length
  if (url[end - 1] === '#') end--
  if (url[end - 1] === '/') end--
  return url.slice(from, end)
}

/** the words of a query; a scheme or www. in front is not one of them, so "https://" alone has none, and finds nothing */
export function queryWords(query: string): string[] {
  const q = decoded(query.trim().slice(0, QUERY_MAX))
    .replace(/^(https?|file):\/{0,2}/i, '')
    .replace(/^www\./i, '')
  return [...new Set(fold(q).slice(0, QUERY_MAX).split(/\s+/).filter(Boolean))].slice(0, WORDS_MAX)
}

const ALNUM = /[\p{L}\p{N}\p{M}]/u
/** scripts written without spaces: each character may start a word, and a run of them is no word */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

function startsWord(text: string, i: number): boolean {
  if (i === 0) return true
  const c = text.charCodeAt(i - 1)
  if (c < 128) return !((c >= 97 && c <= 122) || (c >= 48 && c <= 57))
  return !ALNUM.test(text[i - 1]) || UNSPACED.test(text[i])
}

/** the first letters of a long word are looked for by the engine, the rest by going over the text once (Knuth, Morris, Pratt) */
const HEAD = 8
interface LongWord {
  word: string
  head: string
  /** for each letter: how much of the word's start is there again when the next one does not fit */
  back: Uint32Array
}
const longWords = new Map<string, LongWord>()
/** (the same word is looked for in one page after another) */
let lastLong: LongWord | undefined
function longWord(word: string): LongWord {
  if (lastLong?.word === word) return lastLong
  const known = longWords.get(word)
  if (known) return (lastLong = known)
  const back = new Uint32Array(word.length)
  for (let i = 1, k = 0; i < word.length; i++) {
    while (k > 0 && word[i] !== word[k]) k = back[k - 1]
    if (word[i] === word[k]) k++
    back[i] = k
  }
  if (longWords.size >= 4 * WORDS_MAX) longWords.clear()
  const made = { word, head: word.slice(0, HEAD), back }
  longWords.set(word, made)
  return (lastLong = made)
}

/** 2: text has the word at the start of one of its words (before `end`), 1: elsewhere, 0: not at all */
function place(text: string, word: string, from = 0, end = text.length): number {
  looked[CHARS] += text.length
  let found = 0
  if (word.length <= HEAD) {
    let left = PLACES_MAX
    for (let i = text.indexOf(word, from); i >= 0 && left > 0; i = text.indexOf(word, i + 1), left--) {
      if (i < end && startsWord(text, i)) return 2
      found = 1
    }
    return found
  }
  const { head, back } = longWord(word)
  const first = text.indexOf(head, from)
  if (first < 0) return 0
  for (let j = first, k = 0; j < text.length; j++) {
    const c = text.charCodeAt(j)
    while (k > 0 && word.charCodeAt(k) !== c) k = back[k - 1]
    if (word.charCodeAt(k) === c) k++
    if (k < word.length) continue
    const i = j - k + 1
    if (i < end && startsWord(text, i)) return 2
    found = 1
    k = back[k - 1]
  }
  return found
}

/** a query in one piece as typed, whatever the case: scheme, www. and all */
export interface Piece {
  text: string
  /** it may be found in, or going on from, a scheme or www. */
  front: boolean
}
export function pieceOf(query: string): Piece {
  const text = query.trim().slice(0, QUERY_MAX).toLowerCase()
  return { text, front: /[/.:]/.test(text) || 'https www file'.includes(text) }
}

/** whether an address or title has it where the words of a query are not looked for (elsewhere they find it) */
export const hasPiece = (piece: Piece, p: PageText): boolean => (p.rest || piece.front) && (hasAsTyped(piece.text, p.url) || hasAsTyped(piece.text, p.name))

/** PIECE, for a page exactMatch does not find; a scheme or www. alone finds none */
export function pieceMatch(piece: Piece, words: readonly string[], p: PageText): Match | null {
  return words.length > 0 && piece.text.length >= PIECE_LEAST && hasPiece(piece, p) ? { kind: PIECE, points: 0 } : null
}

/** whether the first `most` characters of the text have the query (its first QUERY_MAX characters) as it is typed, in one piece and whatever the case */
export function hasAsTyped(query: string, text: string, most = WHOLE_MAX): boolean {
  const q = query.trim().slice(0, QUERY_MAX).toLowerCase()
  return !q || place(text.slice(0, most).toLowerCase(), q) > 0
}
/** the text of a thing for FindOptions.whole: the title, the address and what else it is listed by, as one */
export const wholeText = (title: string, url: string, more: string): string => `${title.slice(0, WHOLE_MAX)} ${url.slice(0, WHOLE_MAX)} ${more.slice(0, 1000)}`

/** how good the best place of a word is, 0 when the page does not have it; 100 and more is the start of a word */
function wordPoints(word: string, p: PageText): number {
  let best = 0
  if (p.host) {
    if (p.host.startsWith(word)) return p.host === word || p.host.slice(0, p.suffix) === word ? 340 : 300
    const h = place(p.host, word, 0, p.suffix)
    if (h === 2) best = 240
    else if (h) best = 80
  }
  const t = place(p.title, word)
  if (t === 2) best = Math.max(best, p.title.startsWith(word) ? 220 : 200)
  else if (t) best = Math.max(best, 60)
  if (best < 130) {
    // (from the host on, so that "site.example/docs" is found; a hit in the host's suffix is one in the middle)
    const a = place(p.address, word, p.host && !/[^a-z0-9]/.test(word) ? p.host.length : 0)
    if (a === 2) best = 130
    else if (a) best = Math.max(best, 20)
  }
  return best
}

export interface Match {
  /** START, MIDDLE, TYPO, LETTERS or SCATTERED */
  kind: number
  /** how good the places are within the class, 0 to 400 */
  points: number
}

/** START or MIDDLE: the page has each word as typed */
export function exactMatch(words: readonly string[], p: PageText): Match | null {
  if (!words.length) return null
  let sum = 0
  let kind = START
  for (const w of words) {
    const n = wordPoints(w, p)
    if (!n) return null
    if (n < 100) kind = MIDDLE
    sum += n
  }
  // the words next to each other as typed
  const phrase = words.length > 1 && (place(p.title, words.join(' ')) || place(p.address, words.join('-'))) ? 60 : 0
  return { kind, points: sum / words.length + phrase }
}

/** a word letter by letter; a letter has its combining marks with it */
type Letters = ArrayLike<string>
const lettersOf = (word: string): Letters => (ASCII.test(word) ? word : (word.match(/\P{M}\p{M}*/gu) ?? []))

const LETTERS_ONLY = /^\p{L}[\p{L}\p{M}]*$/u
const TOKENS = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu
/** what an address is split at: "vostril.example" is looked for as its two words, "c++" is not looked for as "c" */
const ADDRESS_LIKE = /^[\p{L}\p{M}./_-]+$/u

/** the words of the title, the host without its last part, and the path (not what follows a ? or #: ids, mostly) */
function tokensOf(p: PageText): Letters[] {
  if (p.tokens) return p.tokens
  const path = p.address.slice(p.host.length).split(/[?#]/, 1)[0]
  looked[CHARS] += p.address.length + p.title.length
  const tokens: Letters[] = []
  let left = LOOSE_TEXT
  for (const w of new Set(`${p.host.slice(0, p.suffix)} ${p.title} ${path}`.match(TOKENS) ?? [])) {
    // (a run of a script without spaces is a sentence, not a word)
    if (UNSPACED.test(w)) continue
    const t = lettersOf(w.slice(0, 4 * WORD_MAX))
    if (left < t.length) break
    left -= t.length
    tokens.push(t)
  }
  return (p.tokens = tokens)
}

/** whether a word is one letter off the start of a token (of a whole token when the word has only 4 letters) */
function oneOff(word: Letters, token: Letters): boolean {
  const n = word.length
  let i = 0
  while (i < n && word[i] === token[i]) i++
  if (i === n) return false
  // a short word whose first letter differs is another word
  if (i === 0 && n < 5) return false
  const rest = (w: number, t: number): boolean => {
    if (n < 5 ? n - w !== token.length - t : n - w > token.length - t) return false
    while (w < n) if (word[w++] !== token[t++]) return false
    return true
  }
  return (i < token.length && rest(i + 1, i + 1)) || rest(i, i + 1) || rest(i + 1, i) || (i + 1 < n && word[i] === token[i + 1] && word[i + 1] === token[i] && rest(i + 2, i + 2))
}

/** lettersIn: for each letter of the word (WORD_MAX at most); the same three are used for each page */
const WAYS = [0, 1, 2].map(() => new Float64Array(WORD_MAX))

/**
 * whether the letters of a word are there in order: from the start of a token, going on in it or at the start of the
 * next one, with not much more left out than typed. One pass over the letters of the tokens, which keeps for each letter
 * of the word the shortest way to it: a way is as long as the letters it went over
 */
function lettersIn(word: Letters, tokens: readonly Letters[]): boolean {
  const n = word.length
  const most = Math.ceil(n * 2.5)
  /** in the token before: the shortest way to each letter; in this one: that less the place where it ended */
  let before = WAYS[0].fill(Infinity)
  let ways = WAYS[1].fill(Infinity)
  const here = WAYS[2].fill(Infinity)
  /** whether the token before has a way that may go on */
  let going = false
  for (const token of tokens) {
    if (!going && token[0] !== word[0]) continue
    looked[CHARS] += n * token.length
    going = false
    here.fill(Infinity)
    ways.fill(Infinity)
    for (let i = 0; i < token.length; i++) {
      const c = token[i]
      // (from the last letter back, so that one letter of the token stands for one of the word)
      for (let w = n - 1; w >= 0; w--) {
        if (word[w] !== c) continue
        const way = i ? (w ? here[w - 1] + i : Infinity) : w ? before[w - 1] + 1 : 1
        if (way > most) continue
        if (w === n - 1) return true
        if (way - i < here[w]) here[w] = way - i
        if (way < ways[w]) ways[w] = way
        going = true
      }
    }
    const spare = before
    before = ways
    ways = spare
  }
  return false
}

function looseWord(word: string, p: PageText): number {
  const at = wordPoints(word, p)
  const letters = lettersOf(word)
  // (one or two letters are nearly everywhere: here they have to start a word)
  if (at && (at >= 100 || letters.length >= LETTERS_LEAST)) return START
  // numbers and ids are found as typed or not at all, and so is a script written without spaces
  if (!LETTERS_ONLY.test(word) || UNSPACED.test(word) || letters.length < LETTERS_LEAST || letters.length > WORD_MAX) return 0
  const tokens = tokensOf(p)
  looked[CHARS] += tokens.length * letters.length
  if (letters.length >= TYPO_LEAST && tokens.some((t) => oneOff(letters, t))) return TYPO
  return lettersIn(letters, tokens) ? LETTERS : 0
}

/** the words of a query for TYPO and LETTERS, those like an address in their parts; WORDS_MAX of them at most */
let lastParts: { of: readonly string[]; parts: readonly string[] } | undefined
function partsOf(words: readonly string[]): readonly string[] {
  if (lastParts?.of === words) return lastParts.parts
  const parts = words.flatMap((w) => {
    const own = !LETTERS_ONLY.test(w) && ADDRESS_LIKE.test(w) ? (w.match(TOKENS) ?? []) : []
    return own.length && own.every((part) => lettersOf(part).length >= LETTERS_LEAST) ? own : [w]
  })
  lastParts = { of: words, parts: parts.slice(0, WORDS_MAX) }
  return lastParts.parts
}

/** TYPO or LETTERS: for a page exactMatch does not find */
export function looseMatch(words: readonly string[], p: PageText): Match | null {
  if (!words.length) return null
  let kind = TYPO
  for (const part of partsOf(words)) {
    const k = looseWord(part, p)
    if (!k) return null
    kind = Math.min(kind, k)
  }
  return { kind, points: 0 }
}

/** whether the letters of a word come in this order in a text */
function inOrder(letters: Letters, text: Letters): boolean {
  looked[CHARS] += text.length
  let k = 0
  for (let i = 0; i < text.length && k < letters.length; i++) if (text[i] === letters[k]) k++
  return k === letters.length
}

/** whether that is so for each word; one of a single letter has to be found as typed */
function allInOrder(words: readonly string[], p: PageText, text: Letters): boolean {
  for (const w of words) {
    const letters = lettersOf(w)
    if (letters.length < 2 ? !wordPoints(w, p) : !inOrder(letters, text)) return false
  }
  return true
}

/**
 * SCATTERED: each word has two letters or more, and they come in this order in the title and address. More points when
 * they are the first letters of words of the title, the most when it starts with those words
 */
export function scatteredMatch(words: readonly string[], p: PageText): Match | null {
  if (!words.length) return null
  const found = allInOrder(words, p, lettersOf(`${p.title} ${p.front}${p.address}`)) || (p.rest && allInOrder(words, p, lettersOf(`${p.name.slice(0, SCATTERED_TEXT / 2)} ${p.url.slice(0, SCATTERED_TEXT / 2)}`.toLowerCase())))
  if (!found) return null
  if (p.initials === undefined) {
    looked[CHARS] += p.title.length
    p.initials = (p.title.match(TOKENS) ?? []).map((t) => t[0]).join('')
  }
  let points = 200
  for (const w of words) if (!p.initials.startsWith(w)) points = Math.min(points, inOrder(w, p.initials) ? 100 : 0)
  return { kind: SCATTERED, points }
}

export const isLoose = (m: { kind: number }): boolean => m.kind <= TYPO

export interface FindOptions<T> {
  /** 0 to 500 for what else speaks for a thing within its class */
  extra?: (x: T) => number
  /** the class SCATTERED too */
  scattered?: boolean
  /** the text of a thing in which the query in one piece counts too (PIECE), a scheme or www. alone as well */
  whole?: (x: T) => string
  /** the newest of the list are its last */
  newestLast?: boolean
}
export interface Found<T> {
  item: T
  match: Match
}

/**
 * the things a query finds, best first and else in the order given; out of time, those found so far. The list is gone
 * through once, the newest first, and the search in slices keeps no text of what does not match: for a long list that
 * would be much memory, and clearing it up a long wait within a slice. With typedFirst, for a search in one go that can run out of time, it is
 * gone through for what matches as typed, and what does not is kept with its text and gone through after that for what
 * matches by its letters
 */
export function* findSteps<T>(query: string, list: readonly T[], text: (x: T) => PageText, { extra = () => 0, scattered = false, whole, newestLast = false }: FindOptions<T> = {}, typedFirst = false): Steps<Found<T>[]> {
  const words = queryWords(query)
  if (!words.length && !(whole && query.trim())) return []
  const found: Array<Found<T> & { score: number; at: number }> = []
  const add = (at: number, match: Match): void => void found.push({ item: list[at], match, at, score: match.kind * 1000 + match.points + extra(list[at]) })
  const asTyped = (x: T, p: PageText): Match | null => exactMatch(words, p) ?? (whole && hasAsTyped(query, whole(x), Infinity) ? { kind: PIECE, points: 0 } : null)
  const byLetters = (p: PageText): Match | null => looseMatch(words, p) ?? (scattered ? scatteredMatch(words, p) : null)
  const others: Array<[number, PageText]> = []
  let out: boolean | undefined = false
  for (let n = 0; n < list.length && !out; n++) {
    const i = newestLast ? list.length - 1 - n : n
    const p = text(list[i])
    let match = asTyped(list[i], p)
    if (!match && !typedFirst) {
      if ((out = yield)) break
      match = byLetters(p)
    }
    if (match) add(i, match)
    else if (typedFirst) others.push([i, p])
    out = yield
  }
  for (const [i, p] of others) {
    if (out) break
    const match = byLetters(p)
    if (match) add(i, match)
    out = yield
  }
  return found.sort((a, b) => b.score - a.score || a.at - b.at)
}

/** the same in one go; ms: what is found within this time */
export const findPages = <T>(query: string, list: readonly T[], text: (x: T) => PageText, options: FindOptions<T> = {}, ms = Infinity): Found<T>[] => inTime(findSteps(query, list, text, options, ms < Infinity), ms)
