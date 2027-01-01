// The text of a note in an import file, cleaned before it is stored: no < that could begin HTML stays in it, in code
// neither. In text, comments and tags that close at the first > are taken out and any other such < becomes &lt;; in a
// block of code each of them becomes &lt;. Images and links are kept as described at cleanLinks, in code as in text.

export const WEB_LINK = /^https?:\/\/[^\s]+$/i

/** an image written exactly as the note editor writes a pasted one: plain alt text and an inline raster image */
const SAFE_IMAGE = /!\[[^[\]\\\n<>]*\]\(data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*\)/iy

/** how long the links of one note are cleaned one by one, in milliseconds. After that its brackets are written as plain text */
const LINK_TIME = 1500

/**
 * a note's markdown with nothing in it that loads from elsewhere when the note opens: images only as inline raster
 * data, no reference or shortcut images, no HTML, and links only to http or https addresses
 * (any other link becomes text, without its address as described at cleanLinks). Cleaned text comes out as it went in, as
 * long as the time for its links is enough both times
 */
export function cleanNoteMarkdown(md: string, linkTime = LINK_TIME, lastPass = (text: string): string => plainBrackets(text)): string {
  const src = md.replace(/\r\n?/g, '\n').replaceAll('\0', '').replaceAll('\x01', '')
  let out = ''
  let done = 0
  const code: Array<[number, number]> = []
  for (const [from, to] of codeBlocks(src)) {
    out += cleanTags(src.slice(done, from))
    const start = out.length
    out += escapeTags(src.slice(from, to))
    code.push([start, out.length])
    done = to
  }
  const text = out + cleanTags(src.slice(done))
  return escapeTags(lastPass(cleanLinks(text, code, linkTime) ?? plainBrackets(text, true)))
}

// ----- links, images and link definitions

/** what goes before a character of the cleaned text */
const BACKSLASH = 1
const SPACE = 2
const NEW_LINE = 4
const NEW_PARAGRAPH = 8
/** (this goes in the place of the character) */
const APOSTROPHE = 16
/** a space between a ! and a [, as long as the ! stays */
const GAP = 32

/** a character written as itself, with any backslashes before it, or by its number */
const written = (char: string): string => {
  const code = char.charCodeAt(0)
  const hex = code.toString(16)
  return String.raw`(?:(?<!\\)\\+)?(?:\x${hex}|&#0*${code};|&#[xX]0*(?:${hex}|${hex.toUpperCase()});)`
}
const LINK_INSIDE = new RegExp(written(']') + written('('), 'g')
const ENDS_IN_LINK = new RegExp(`${written(']')}${written('(')}$`)
const SLASHES = new RegExp(written('/') + written('/'), 'y')
const REFERENCE = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|lt|gt|quot|amp);/y
const PUNCTUATION = /[!-/:-@[-`{-~]/
/** what may stand on a line before a block that is in a quote or a list */
const BEFORE_BLOCK = /[^\S\n]+|>|(?:[-+*]|(?:\d{1,30}|[ivxlcdm]{1,30}|[a-z]{1,2})[.)])(?=\s)(?:[^\S\n]+\[[ x]\](?=\s))?/iy
/** what else begins or ends a block */
const BLOCK = /#{1,6}\s|```|~~~|---|===?|\*\*\*|___/y
const BEFORE_NEXT_LINE = /(?:[^\S\n]|>)*/y
const INDENTED = /\n(?: {4}| {0,3}\t)/y
const TO_LINE_END = /[^\S\n]*(?=\n|$)/y
const SPACES = /[\t-\r ]*/y
const NO_SPACE = /\S+/y
const BANGS = /!*/y
const HOST = /\[[\da-f:.]{2,45}\]:\d/iy
/** a space can go in these before the last character */
const APART = /[()[\]@:\\&!`]|www/gi
const ANGLED = /<(?:\\.|[^\n<>\\])+>(?=[\s)])/y
/** a title on one line that stays the same title each time the editor writes it (it writes one between " as it is) */
const PLAIN_TITLE = /(?:"(?:[^"\\[\]`<&\n]|&(?!#))*"|'(?:[^"'\\[\]`<&\n]|&(?!#))*'|\((?:[^"()\\[\]`<&\n]|&(?!#))*\))/y
const FTP = /ftps?:/i
/** an image with the name of a definition: ![text][name], ![name][] or ![name] */
const IMAGE_NAME = /(?<!\\)!\[((?:\\.|[^[\]\\])*)\](?!\()(?:\[((?:\\.|[^[\]\\])*)\])?/g
const nameOf = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase()
const WEB_TARGET = /\(\s*https?:\/\/[^\s)]/iy
const WEB_WORD = /https?:\/\/[a-z\d]/iy
const WEB_START = /^https?:\/\//i
/** the start of an address up to a colon, each character as it is, after a backslash or by its number */
const TO_COLON = /<?(?:[a-z\d+.-]|\\[+.-]|&#(?:\d{1,7}|x[\da-f]{1,6});)*(?:\\?:|&colon;)/iy
/** the rest of a mail address after its @ */
const MAIL_HOST = /[\w\\&#;-]*[.;<`]/y
const isQuote = (char: string | undefined): boolean => char === '"' || char === "'" || char === '('

/** the target of a link: from and to, its title with the marks around it, and where the link ends */
interface Target {
  from: number
  to: number
  title: [number, number] | null
  end: number
}

/** a [ that is not closed yet */
interface Open {
  at: number
  /** where its line starts, and whether a block can begin with it */
  line: number
  first: boolean
  /** where the ! before it start (-1: none) */
  image: number
  /** it holds other brackets */
  nested: boolean
  /** how many brackets in brackets are in it */
  depth: number
  /** it held other brackets in the text that came in */
  held: boolean
  /** how many ` are before it, and how many runs of them */
  ticks: number
  runs: number
  /** the character that is seen before it, and whether a backslash would not be enough there */
  before: string
  behind: string
  letters: string
  hot: boolean
  /** it is in an address or in the language of a block of code */
  strict: boolean
  fence: boolean
  /** it is the host of a web address, as in http://[::1]:8080 */
  host: boolean
  /** the backslash of the bare address before it */
  tail: number
  /** it is the label after the [text] of an image */
  ofImage: boolean
  /** it holds an empty line, the start of a block, or a line break that is written by its number: it is no link */
  broken: boolean
  code: boolean
}

/**
 * text in which each link, image and link definition has a web address (images: inline raster data). Of any other link or
 * image the label stays, and the address goes with its title. A definition with another address, or with the name an image
 * uses, stays as text: it loses the address when that has a scheme, and nothing else. What only looks like a link, and each
 * other ]: that may have such an address after it, stays as text too. Text gets a backslash before its brackets, or a space
 * after them where a backslash is not enough: in the text of a link, in an address, and in or after code.
 * The rule is for the characters alone, whatever is around them: each ]( in the text that comes out, in an address, a
 * title, a label or code too, has a web address after it, the data of a pasted image or one of those two marks, and each
 * line that begins like a definition has a web address or a mark. A title the editor would not write back as it is goes too. One pass over the text, which ends without
 * an answer (null) when it takes longer than time, in milliseconds
 */
function cleanLinks(s: string, code: Array<[number, number]>, time: number): string | null {
  const stopAt = performance.now() + time
  let turns = 0
  const n = s.length
  const put = new Uint8Array(n + 1)
  const cut = new Map<number, number>()
  /** (this goes in the place of what is cut there) */
  const instead = new Map<number, string>()
  const { targetAt, titleEnd, blankIn, linkIn, addressIn, mailIn, apartIn, otherTick, staysOpen, closedBy } = targetsOf(s)

  /** the names of the definitions that images use */
  const ofImages = new Set(Array.from(s.matchAll(IMAGE_NAME), (m) => nameOf(m[2] || m[1])))

  const open: Open[] = []
  /** the places of the mail addresses since the last link that stays: a space there ends them */
  const mails: number[] = []
  /** the last character that is seen when the text so far is shown */
  let seen = '\n'
  /** when that is a *, _ or ~: the one before such marks, as the editor can leave them out */
  let behind = ''
  /** the last brackets that were closed end with a !, which is before what follows when the editor leaves the brackets out */
  let afterBang = false
  const isBefore = (char: string): boolean => {
    const at = /[*_~]/.test(seen) && behind ? behind : seen
    return at === char || (char === '!' && at === ']' && afterBang)
  }
  /** the last letters that are seen, without what the editor can leave out between them */
  let letters = ''
  let ticks = 0
  /** closed brackets have a ` in them: where a label ends is not sure from there on */
  let unsure = false
  let line = 0
  /** on this line, the language of a block of code */
  let fence = false
  let anyFence = false
  /** these characters without a space can have a bare address in them; plainWeb: they are a web address and nothing else */
  let address = false
  const startsWeb = (at: number): boolean => /^\(?https?:\/\/[a-z\d]/i.test(s.slice(at, at + 12))
  let plainWeb = startsWeb(0)
  /** a bare address has begun in them; tail: the first backslash in what may be too much at its end (-1: none) */
  let bare = false
  let tail = -1
  /** the ( in it without a ) so far (-1: it has a ) without a (, and may end before that) */
  let pairsOpen = 0
  /** whether they are counted: from the :// or www on, up to a space */
  let counted = false
  /** brackets are in them */
  let boxed = false
  /** after a ! in them, and the tail there: an address that begins after it gets a space before it */
  let bang = -1
  let bangTail = -1
  const endBang = (): void => {
    if (bang < 0) return
    put[bang] |= SPACE
    if (bangTail >= 0) put[bangTail] |= SPACE
    bang = -1
    spaceIn()
  }
  const endCount = (): void => {
    counted = false
    pairsOpen = 0
  }
  /** a space goes in before this place, or can, or another address begins here: a ( before it has no ) after it */
  const spaceIn = (): void => {
    pairsOpen = Math.min(pairsOpen, 0)
  }
  const endBare = (): void => {
    if (bare && tail >= 0) {
      put[tail] |= SPACE
      plainWeb = false
    }
    bare = false
    tail = -1
    endCount()
  }
  /** the target of what stays as text: 1 before it, 2 in it */
  let inTarget = 0
  const afterSpace = (char: string, next: number): void => {
    seen = char
    letters = ''
    bang = -1
    endBare()
    boxed = false
    if (inTarget === 2) inTarget = 0
    address = false
    plainWeb = startsWeb(next)
  }
  /** the places of such a space, and the tail there */
  const gaps: Array<[number, number]> = []
  /** the parentheses that are closed in a bare address, and the tail there */
  const pairs: Array<[number, number]> = []
  let imageStart = -1
  let seenBeforeImage = ''
  let labelOfImage = -1
  /** it may be in a list */
  let list = false
  /** the end of the last line of what begins like a definition and stays as text (-1: none so far) */
  let textEnd = -1
  /** that text began on the line after the label */
  let textBelow = false
  /** a part of a link goes. (The line it ends on is then a part of the line it began on) */
  const cutOut = (from: number, to: number): void => {
    cut.set(from, to)
    if (textEnd < from || textEnd >= to) return
    const end = s.indexOf('\n', to)
    endTextAt(end < 0 ? n : end)
  }
  /** the last line this was asked for, and the answer */
  let textLine = -1
  let textLineEnd = -1
  const endTextAt = (lineEnd: number): void => {
    if (lineEnd !== textLine) {
      textLine = lineEnd
      textLineEnd = withTitle(lineEnd)
    }
    textEnd = textLineEnd
  }
  const withTitle = (lineEnd: number): number => {
    // (a title can be on the next line)
    const start = lineEnd < n ? endOf(BEFORE_NEXT_LINE, s, lineEnd + 1) : n
    const last = isQuote(s[start]) ? titleEnd(start, false) : -1
    return last >= 0 && !blankIn(start, last) ? endOf(TO_LINE_END, s, last) : lineEnd
  }

  let block = 0
  const inCode = (at: number): boolean => {
    while (block < code.length && code[block][1] <= at) block++
    return block < code.length && code[block][0] <= at
  }
  /** how many [ without a backslash are in the text since the last empty line */
  let brackets = 0
  /** where that text begins, and how many ` and runs of them were before it */
  let paragraph = 0
  let ticksBefore = 0
  let runsBefore = 0
  /** whether a backslash would not be enough here. (The [ itself does not count) */
  const hot = (o?: Open): boolean => open.length > 0 || brackets > (o && o.at >= paragraph ? 1 : 0) || unsure || fence || address
  /** the last place on this line where a block can begin */
  let blockAt = 0
  /** the address on this line went, and the line is empty now */
  let emptied = false
  const startLine = (at: number): void => {
    line = at
    const afterBlank = at > 0 && (emptied || (put[at] & NEW_LINE) > 0 || blankIn(at - 1, at))
    emptied = false
    if (afterBlank) {
      inTarget = brackets = 0
      paragraph = at
      ticksBefore = ticks
      runsBefore = runs.length
    }
    if (at < n && !/\s/.test(s[at]) && (!at || afterBlank)) list = false
    blockAt = at
    for (let to = endOf(BEFORE_BLOCK, s, at); to >= 0; to = endOf(BEFORE_BLOCK, s, to)) blockAt = to
    const marks = s.slice(at, blockAt)
    // (in a list each kind of number begins another item, in other text that is so for 1. alone)
    if (open.length && ((list ? /\S/ : /[-+*>]|(?:^|\s)1[.)]/).test(marks) || endOf(BLOCK, s, blockAt) >= 0)) open[open.length - 1].broken = true
    if (/[-+*.)](?:\s|$)/.test(marks)) list = true
  }
  const blankLine = (at: number): void => {
    put[at] |= NEW_LINE
    if (open.length) open[open.length - 1].broken = true
  }
  const spaceBefore = (o: Open): void => {
    put[o.at] |= SPACE
    if (o.tail >= 0) put[o.tail] |= SPACE
  }
  const asText = (o: Open, to: number): void => {
    if (!(put[o.at] & BACKSLASH) && o.at >= paragraph) brackets--
    put[o.at] |= BACKSLASH
    if (o.hot && o.before === '!') spaceBefore(o)
    put[to] |= BACKSLASH
  }
  const keepMails = (from: number): void => {
    while (mails.length && mails[mails.length - 1] > from) mails.pop()
  }
  const endMails = (from: number): void => {
    while (mails.length && mails[mails.length - 1] > from) put[mails.pop()!] |= SPACE
    spaceIn()
  }
  const noImage = (o: Open): void => {
    if (o.image < 0) return
    if (fence || o.code) spaceBefore(o)
    else {
      cut.set(o.image, o.at)
      if (o.before === '!') spaceBefore(o)
      else put[o.at] &= ~GAP
    }
  }
  const isPlainTitle = (from: number, to: number): boolean => endOf(PLAIN_TITLE, s, from) === to && !FTP.test(s.slice(from, to))

  /** the ` that stay, as many as are side by side together: how many, and where they end (0: with a backslash) */
  const runs: Array<{ size: number; end: number }> = []
  const addTick = (at: number, plain: boolean): void => {
    const last = runs[runs.length - 1]
    if (!plain && last && last.size && last.end === at) {
      last.size++
      last.end++
    } else runs.push({ size: plain ? 0 : 1, end: at + 1 })
  }
  const endRuns = (from: number): void => {
    runs.length = Math.min(runs.length, from)
    runsBefore = Math.min(runsBefore, from)
    for (let i = open.length - 1; i >= 0 && open[i].runs > from; i--) open[i].runs = from
  }
  /** the ` from this one on that have no pair up to here */
  const alone = (from: number): Array<{ size: number; end: number }> => {
    /** for each of them the next one of its size */
    const pairs: number[] = []
    const last = new Map<number, number>()
    for (let i = runs.length - 1; i >= from; i--) {
      pairs[i - from] = last.get(runs[i].size) ?? -1
      last.set(runs[i].size, i)
    }
    const found = []
    for (let i = from; i < runs.length; i++) {
      if (!runs[i].size) continue
      const pair = pairs[i - from]
      if (pair < 0) found.push(runs[i])
      else i = pair
    }
    return found
  }
  /** each ` in the label of this link that has no pair in it gets written by its number: it could be one with a ` outside */
  const endCode = (o: Open): void => {
    for (const { size, end } of alone(o.runs)) {
      for (let at = end - size; at < end; at++) {
        cut.set(at, at + 1)
        instead.set(at, '&#96;')
      }
    }
  }

  /** a ] with a ( after it. Returns where to go on */
  const link = (at: number, o: Open | undefined): number => {
    const isWeb = endOf(WEB_TARGET, s, at + 1) >= 0
    const target = isWeb || (o && !o.broken && o.depth < 2) ? targetAt(at + 1) : null
    const block = inCode(at)
    plainWeb = false
    if (target && WEB_START.test(s.slice(target.from, target.from + 9))) {
      if ((o && o.image >= 0 && !block) || !isWebAddress(s.slice(target.from, target.to))) return withoutTarget(at, o, target.end)
      /** a ` without a pair stays in the label: the reader does not take it as one */
      let halfCode = false
      if (o) {
        // (the [ itself can be in code, with the text before it)
        const from = Math.min(runsBefore, o.runs)
        halfCode = alone(o.runs).length > 0
        const begun = halfCode && runs.length - from <= 50 && !alone(from).length
        if (halfCode && !begun && otherTick(o.at, at)) {
          endCode(o)
          halfCode = false
        }
        // (the ones in it are settled)
        endRuns(begun ? from : o.runs)
      }
      // (a ( that stays open could take in what looks like a title, or another link)
      const then = s.slice(target.end, target.end + 50) + (target.end + 50 < n ? '' : ' .')
      keepAddress(target.from, target.to, o ? !target.title && /^[^\s()[\]"'`!]*[ \t]+[^\s("']/.test(then) : /^[^\s("'!]*[ \t]+[^\s("']/.test(then))
      if (target.title && !isPlainTitle(...target.title)) {
        cutOut(target.to, target.title[1])
        // (a bare address takes in all that has no space before it)
        if (s[target.end] === '[' || s[target.end] === '!' || ((!o || o.broken || o.strict || o.depth > 1) && /\S/.test(s[target.end] ?? ' '))) put[target.end] |= SPACE
      }
      if (o) {
        noImage(o)
        keepMails(o.at)
        // (a link without text is not seen at all: what is around it stays apart)
        if (!s.slice(o.at + 1, at).trim()) {
          seen = o.before
          behind = o.behind
          if (/[\w:/]/.test(seen) && /^(?:\\?[\w:/@.]|&#(?!96;))/.test(s.slice(target.end, target.end + 5))) put[target.end] |= SPACE
        }
      }
      address = true
      // (without a label it is a bare address, and what follows can be a part of it)
      if (!o || halfCode || o.broken || o.strict || o.depth > 1 || o.at < paragraph) {
        bare = counted = true
        pairsOpen = -1
      }
      return target.end
    }
    if (target && o && !linkIn(target.from, target.end) && (!block || addressIn(target.from, target.end))) return withoutTarget(at, o, target.end)
    if (o) noImage(o)
    if (block || ticks > ticksBefore || (o && ticks > o.ticks) || hot(o)) {
      put[at + 1] |= SPACE
      seen = ' '
    } else if (o) asText(o, at)
    else put[at] |= BACKSLASH
    if (!isWeb) inTarget = 1
    return at + 1
  }

  /** a web address that stays. What could be another link in it is written by its number */
  const keepAddress = (from: number, to: number, canStayOpen: boolean): void => {
    const written = webAddress(s.slice(from, to), canStayOpen)
    // (what comes after it can still be in a target)
    if (ENDS_IN_LINK.test(s.slice(from, to))) inTarget = 1
    if (written !== s.slice(from, to)) {
      cut.set(from, to)
      instead.set(from, written)
    }
    for (let i = written.indexOf('['); i >= 0; i = written.indexOf('[', i + 1)) brackets++
  }

  /** the label stays and the target goes, which ends at to. Returns where to go on */
  const withoutTarget = (at: number, o: Open | undefined, to: number): number => {
    cutOut(at + 1, to)
    if (s[to] === '(') {
      put[to] |= SPACE
      seen = ' '
      inTarget = 1
    }
    if (!o) {
      if (s[to] === ':') put[to] |= SPACE
      return to
    }
    noImage(o)
    endMails(o.at)
    const from = o.image >= 0 ? o.image : o.at
    // (without a label nothing is left of a paragraph that is only this)
    if (!s.slice(o.at + 1, at).trim() && (!from || s.endsWith('\n\n', from)) && (to === n || s.startsWith('\n\n', to))) cut.set(from, to)
    // (not the start of something else, nor the box of a task)
    else if (s[to] === '[' || s[to] === ':' || /^\[[ x]\]$/i.test(s.slice(o.at, at + 1))) asText(o, at)
    return to
  }

  /** the address of a definition that goes: from and to (-1: none) */
  let goneFrom = -1
  let goneTo = -1

  // what was found last of these is kept, as many ] with a : can be before one end
  const tokens = { from: 0, to: 0 }
  /** where the characters without a space from this place on end (-1: a space is here) */
  const tokenEnd = (at: number): number => {
    if (at < tokens.from || at >= tokens.to) Object.assign(tokens, { from: at, to: endOf(NO_SPACE, s, at) })
    return tokens.to
  }
  const bangs = { from: 0, to: -1 }
  /** whether a [ is here, or after the ! that begin here */
  const isLabel = (at: number): boolean => {
    if (at < bangs.from || at > bangs.to) Object.assign(bangs, { from: at, to: endOf(BANGS, s, at) })
    return s[bangs.to] === '['
  }
  const lines = { from: 0, to: -1, angle: -1 }
  /** where this line ends, and the end of the last > on it when nothing is after that (-1: none) */
  const lineAt = (at: number): { to: number; angle: number } => {
    if (at < lines.from || at > lines.to) {
      const end = s.indexOf('\n', at)
      const to = end < 0 ? n : end
      const close = s.slice(at, to).trimEnd()
      Object.assign(lines, { from: at, to, angle: close.endsWith('>') ? at + close.length : -1 })
    }
    return lines
  }
  const ends = { to: -1, rest: -1, quote: false, close: -1 }
  /** what is after an address that ends here: where it starts, whether that is a mark of a title, and where the title ends (-1: none) */
  const afterAddress = (to: number): { rest: number; quote: boolean; close: number } => {
    if (to !== ends.to) {
      let rest = to
      while (rest < n && /[^\S\n]/.test(s[rest])) rest++
      const quote = rest > to && isQuote(s[rest])
      Object.assign(ends, { to, rest, quote, close: quote ? titleEnd(rest, false) : -1 })
    }
    return ends
  }
  /** whether the address that begins here has a scheme, as the reader takes it */
  const hasScheme = (from: number): boolean => {
    const to = endOf(TO_COLON, s, from)
    if (to < 0) return false
    const start = s
      .slice(from, to)
      .replace(/^<|\\/g, '')
      .replace(/&#(x?)([\da-f]+);/gi, (_m, hex: string, number: string) => String.fromCharCode(parseInt(number, hex ? 16 : 10)))
      .replace(/&colon;/i, ':')
    return /^[a-z][a-z\d+.-]*:/i.test(start)
  }

  /** any other ] with a : after it: it gets a mark when what follows has the form of an address that is not to the web */
  const colon = (at: number, o: Open | undefined): void => {
    // (with a space before the [ it is none)
    if (o?.host && !(put[o.at] & SPACE)) return
    let from = at + 2
    while (s[from] === ' ' || s[from] === '\t') from++
    if (s[from] === '\n') from = endOf(BEFORE_NEXT_LINE, s, from + 1)
    const to = tokenEnd(from)
    // (a > can be the mark of a quote, or the target)
    const quoted = s.slice(at + 2, from).includes('>')
    if (to < 0) {
      if (from < n && !quoted) return
    } else if (!quoted || (s[from - 1] !== '>' && !isQuote(s[from]))) {
      // (one that begins with a mark can get a space there)
      if (endOf(WEB_WORD, s, from) >= 0) return
      const { rest, quote } = afterAddress(to)
      if (s[from] !== '<' && !quote && rest < n && s[rest] !== '\n' && !apartIn(from, to)) return
    }
    if (o && !o.code && !hot(o)) asText(o, at)
    else {
      endBare()
      put[at + 1] |= SPACE
    }
    if (open.length) open[open.length - 1].broken = true
    if (to < 0 || mailIn(from, to)) inTarget = 1
  }

  /** a ] with a : after it that closes the first [ of a block. Returns where to go on */
  const definition = (at: number, o: Open): number => {
    let from = at + 2
    while (s[from] === ' ' || s[from] === '\t') from++
    const nextLine = s[from] === '\n'
    if (nextLine) from = endOf(BEFORE_NEXT_LINE, s, from + 1)
    let to = tokenEnd(from)
    // (a > can be the mark of a quote, or the target)
    const quoted = nextLine && s.slice(at + 2, from).includes('>')
    const { to: lineEnd, angle } = lineAt(Math.max(from, to))
    const text = (mail: boolean): number => {
      asText(o, at)
      if (open.length) open[open.length - 1].broken = true
      if (hot(o)) put[at + 1] |= SPACE
      textBelow = nextLine
      endTextAt(lineEnd)
      if (mail) inTarget = 1
      seen = ':'
      address = true
      if (endOf(SLASHES, s, at + 2) >= 0) {
        spaceIn()
        bare = counted = true
      }
      return at + 2
    }
    // (an address has no space in it, so that its start is enough)
    const isWeb = to >= 0 && isWebAddress(s.slice(from, Math.min(to, from + 12)))
    // (it may be in a block of code)
    const indented = nextLine && /\t| {4}/.test(s.slice(o.line, o.at))
    if (indented && (to < 0 || isWeb)) return text(true)
    if (to < 0 && !quoted && !anyFence) return at + 1
    if (to < 0 || (quoted && (s[from - 1] === '>' || isQuote(s[from])))) return text(true)
    if (s[from] === '<') {
      // (between < and > there can be spaces in it)
      if (angle <= from) return text(true)
      to = angle
    }
    const { rest, quote, close } = afterAddress(to)
    const whole = rest === lineEnd || close >= 0
    const mail = mailIn(from, to)
    /** it stays as text, without the address when that has a scheme */
    const refused = (): number => {
      if (!hasScheme(from)) return text(mail)
      const empties = nextLine && !quoted && rest === lineEnd
      // (the line goes too when it would be empty before an indented line, which would be code then)
      goneFrom = empties && !indented && endOf(INDENTED, s, lineEnd) >= 0 ? s.indexOf('\n', at) : from
      goneTo = to
      cut.set(goneFrom, to)
      // (what comes after it can still be in a target)
      const inLink = linkIn(from, to)
      const next = text(inLink)
      if (empties && goneFrom === from) {
        emptied = !inLink
        if (textEnd === lineEnd) textEnd = -1
      }
      return next
    }
    // (what looks like the start of a title may be one once the text in it is cleaned)
    if (!whole && quote) return text(mail)
    /** the text after it can change too */
    const changes = nextLine && /[[\]()"'<]/.test(s.slice(to, lineEnd))
    const target = s.slice(from, to)

    if (isWeb) {
      if (!whole) return changes || /[[\]()\\`]|&#|ftps?:/i.test(target) ? text(false) : at + 1
      // (the address goes with the images that use it)
      if (!open.length && !o.held && o.line === line && !inCode(at) && (close < 0 || !blankIn(rest, close)) && ofImages.has(nameOf(s.slice(o.at + 1, at)))) return refused()
      // (right after a line of text it would be a part of that)
      // (not before an indented line, which would be code then)
      const after = s.indexOf('\n', close < 0 ? to : close)
      const codeBelow = textBelow && after >= 0 && endOf(INDENTED, s, after) >= 0
      if (!codeBelow && o.line && o.line === textEnd + 1 && line === o.line && endOf(BEFORE_NEXT_LINE, s, o.line) === o.at) {
        blankLine(o.line)
        paragraph = o.line
        brackets = 1
        ticksBefore = o.ticks
        runsBefore = o.runs
      }
      keepMails(o.at)
      seen = ' '
      keepAddress(from, to, true)
      let end = to
      if (close >= 0) {
        if (blankIn(rest, close)) {
          put[rest] |= NEW_PARAGRAPH
          paragraph = rest
          brackets = 0
          ticksBefore = ticks
          runsBefore = runs.length
          if (open.length) open[open.length - 1].broken = true
          return rest
        }
        if (isPlainTitle(rest, close)) return close
        end = endOf(TO_LINE_END, s, close)
        cut.set(to, end)
      }
      // a title can be on the next line too. (Where one is gone, what follows is kept apart)
      for (let gone = close >= 0; ; gone = true) {
        const next = s.indexOf('\n', end)
        const start = next < 0 ? n : endOf(BEFORE_NEXT_LINE, s, next + 1)
        if (!isQuote(s[start])) return end
        const last = titleEnd(start, false)
        if (gone || last < 0 || blankIn(start, last)) {
          if (last >= 0 || maybeTitle(start)) blankLine(next + 1)
          return end
        }
        if (isPlainTitle(start, last)) return last
        const after = endOf(TO_LINE_END, s, last)
        cut.set(end, after)
        end = after
      }
    }

    if (whole && (close < 0 || !blankIn(rest, close))) return refused()
    if (indented) return text(true)
    // (brackets in the target are cleaned too)
    if (/[[\]]/.test(target)) return text(mail)
    // (a space can go in it later, before a @, a ( or an address, and a title after that)
    if (whole || changes || (nextLine && mail) || /mailto|ftps?:/i.test(target) || (/["'(]/.test(target) && /:\/\/|www\.|&#|`/i.test(target))) return text(mail)
    textBelow = nextLine
    endTextAt(lineEnd)
    return at + 1
  }

  /** whether what looks like the start of a title at the start of a line may be one once the text in it is cleaned */
  const maybeTitle = (at: number): boolean => {
    const close = s[at] === '(' ? ')' : s[at]
    for (let i = at + 1; i < n && s[i] !== '\n'; i++) {
      if (s[i] === close) return false
      if (s[i] === '[' || s[i] === ']' || s[i] === '\\') return true
    }
    return true
  }

  startLine(0)
  for (let i = 0; i < n; ) {
    if (turns++ % 64 === 0 && performance.now() >= stopAt) return null
    if (i === goneFrom) {
      i = goneTo
      continue
    }
    let c = s[i]
    let next = i + 1
    /** it is written in a way in which it is a character of the text and nothing else */
    let plain = false
    if (c === '\\') {
      if (s[next] === '`') {
        ticks++
        addTick(next, true)
      }
      if (s[next] === '&' && endOf(REFERENCE, s, next) >= 0) {
        // (the reader takes the backslash away first)
        if (tail < 0) tail = i
        i = next
        continue
      }
      if (next < n && PUNCTUATION.test(s[next])) c = s[next++]
      if (c === '\\') {
        // (the editor can write it in another way)
        if (inTarget) inTarget = 2
        if (tail < 0) tail = i
        if (next > i + 1) endBare()
        plainWeb = false
        i = next
        continue
      }
      plain = true
    } else if (c === '&') {
      const end = endOf(REFERENCE, s, i)
      if (end >= 0) {
        const number = s[i + 1] !== '#' ? 0 : /x/i.test(s[i + 2]) ? parseInt(s.slice(i + 3, end - 1), 16) : Number(s.slice(i + 2, end - 1))
        c = number > 0 && number < 128 ? String.fromCharCode(number) : 'x'
        next = end
        if (s[i + 1] === '#' && number < 32 && open.length) open[open.length - 1].broken = true
        plain = true
        if (s[i + 1] === '#' && c !== '`') address = true
        plainWeb = false
      }
    } else if (/\s/.test(c)) {
      afterSpace(c, next)
      if (c === '\n') {
        startLine(next)
        fence = false
      }
      i = next
      continue
    }
    if (bare && !plain && (s[i - 1] === ')' || pairsOpen < 0) && !(put[i] & SPACE) && isLabel(i)) {
      // (what follows an address in brackets is not a part of it)
      afterSpace(' ', i)
      put[i] |= SPACE
    }
    if (inTarget && c !== '>' && !(c === '(' && s[i - 1] === ']')) inTarget = 2
    if (c === '[' && isBefore('!') && hot() && (plain || imageStart < 0 || s[i - 1] !== '!')) {
      // (the space goes before the [)
      put[i] |= SPACE
      endBare()
    }
    const before = bare ? tail : -1
    if (open.length) {
      const last = open[open.length - 1]
      if (c === '<' && !plain && last.strict) last.broken = true
    }
    if (c === '<' && plain) {
      if (tail < 0) tail = i
      endBare()
    } else if (!/[?!.,:;*_'"~)]/.test(c)) tail = -1
    else if (tail < 0 && s[i] === '\\') tail = i
    if (c === '[' || c === ']') boxed = true
    if (bare && ((c === '(' && (plain || staysOpen(i))) || (c === '`' && boxed))) {
      tail = before >= 0 ? before : i
      endBare()
    } else if (bare && c === '(') pairs.push([before >= 0 ? before : i, i])
    if (put[i] & (SPACE | GAP)) endCount()
    // (one with a backslash counts too: in a bare address that is a character like any other)
    if (counted && s[i] !== '&' && pairsOpen >= 0) pairsOpen += c === '(' ? 1 : c === ')' ? -1 : 0
    if (plainWeb && (plain || !/[A-Za-z\d:/.?=&%#,@-]/.test(c))) plainWeb = false

    if (!plain) {
      if (c === '!') {
        const end = s[next] === '[' ? endOf(SAFE_IMAGE, s, i) : -1
        if (end >= 0) {
          const image = s.slice(i, end)
          for (let k = image.indexOf('`'); k >= 0; k = image.indexOf('`', k + 1)) put[i + k] |= APOSTROPHE
          brackets++
          if (open.length) open[open.length - 1].nested = true
          if (address && (list || bare)) {
            tail = before
            endBare()
            put[i] |= SPACE
          }
          seen = 'x'
          i = end
          continue
        }
        if (imageStart < 0 || s[i - 1] !== '!') {
          imageStart = i
          seenBeforeImage = seen
        }
        seen = c
        if (address) {
          bang = next
          bangTail = bare ? tail : -1
        }
        i = next
        continue
      }
      const image = s[i - 1] === '!' ? imageStart : -1
      imageStart = -1
      if (c === '[') {
        // (it stays apart from the ! before it, or the ! goes)
        if (seen === '!') {
          put[i] |= GAP
          spaceIn()
          if (before >= 0) gaps.push([i, before])
        }
        if (image >= 0) {
          seen = seenBeforeImage
          if (seen !== '!' && isBefore('!') && hot()) {
            tail = before
            endBare()
            put[i] |= SPACE
          }
        }
        brackets++
        open.push({ at: i, line, first: i <= blockAt, image, nested: false, depth: 0, held: false, ticks, runs: runs.length, before: seen, behind, letters, hot: hot(), strict: fence || address, fence, host: /https?:\/\/$/i.test(s.slice(Math.max(0, i - 8), i)) && endOf(HOST, s, i) >= 0, tail: before, ofImage: labelOfImage === i, broken: false, code: inCode(i) })
        letters = ''
        i = next
        continue
      }
      if (c === ']') {
        const o = open.pop()
        const after = s[next]
        afterBang = isBefore('!') || (afterBang && o?.before === ']')
        seen = c
        if (after === '(') next = link(i, o)
        else if (o) {
          const label = s.slice(o.at + 1, i).trim() !== ''
          if (o.image >= 0 && (label || o.strict || isLabel(next))) {
            noImage(o)
            // (one with brackets in it is not the name of a definition)
            if (label && !o.fence && !o.code && (after === '[' || !o.nested)) {
              asText(o, i)
              if (after === '[') labelOfImage = next
            }
          } else if (o.ofImage) asText(o, i)
          else if (after === ':' && label && !o.nested && o.first) next = definition(i, o)
        }
        if (after === ':' && next === i + 1 && !(put[i] & BACKSLASH)) colon(i, o)
        if (o) {
          // (one that goes whole does not count)
          const start = o.image >= 0 ? o.image : o.at
          if (open.length && (cut.get(start) ?? 0) <= o.at) {
            // (with a backslash it is not one of them, but what is in it is)
            const outer = open[open.length - 1]
            const itself = put[o.at] & BACKSLASH ? 0 : 1
            outer.depth = Math.max(outer.depth, o.depth + itself)
            outer.nested ||= outer.depth > 0
          }
          if (open.length) {
            const outer = open[open.length - 1]
            outer.held = true
            outer.broken ||= o.broken
          }
          if (ticks > o.ticks) unsure = true
          letters = o.letters
        }
        i = next
        continue
      }
      if (c === '`') {
        ticks++
        addTick(i, false)
      }
      if ((c === '`' || c === '~') && s[i + 1] === c && s[i + 2] === c) fence = anyFence = true
    } else {
      imageStart = -1
      if (c === '!' && address) {
        bang = next
        bangTail = bare ? tail : -1
      }
    }

    if (c === '(') {
      if (isBefore(']')) {
        inTarget = 1
        if (hot()) {
          put[i] |= SPACE
          plainWeb = false
          endCount()
        }
      }
    } else if (c === ':') {
      address = true
      if (!plainWeb && /ftps?$/i.test(letters) && /[^\sA-Za-z\d]/.test(s[next] ?? ' ')) {
        endBare()
        put[next] |= SPACE
      }
      if (endOf(SLASHES, s, next) >= 0) {
        endBang()
        if (!bare) tail = -1
        spaceIn()
        bare = counted = true
      }
    } else if ((c === 'w' || c === 'W') && /^www/i.test(s.slice(i, i + 3))) {
      endBang()
      spaceIn()
      address = bare = counted = true
    } else if (c === '@' && i > 0 && /[\w.+;-]/.test(s[i - 1]) && endOf(MAIL_HOST, s, next) >= 0) {
      endBang()
      plainWeb = false
      // (after a ) that can be the end of the address the editor can write it in another way)
      if (pairsOpen < 0) {
        tail = before
        endBare()
        put[i] |= SPACE
      } else if (inTarget) put[i] |= SPACE
      else mails.push(i)
    }
    if (c === ']') afterBang = isBefore('!')
    if (plain || !/[*_~]/.test(c)) behind = ''
    else if (!/[*_~]/.test(seen) || !behind) behind = seen
    if (!/[*_~]/.test(c)) letters = /[a-z]/i.test(c) ? (letters + c).slice(-4) : ''
    seen = c
    i = next
  }

  endBare()
  for (const [at, tail] of gaps) if (put[at] & GAP) put[tail] |= SPACE
  // (a ( whose ) is not in the same address any more, or can be written by its number, gets a space too)
  for (let i = n, near = n + 1; pairs.length; i--) {
    if (put[i] & (SPACE | GAP | NEW_LINE | NEW_PARAGRAPH) || instead.has(i) || (s.charCodeAt(i) > 127 && /\s/.test(s[i]))) near = i
    const [tail, at] = pairs[pairs.length - 1]
    if (at < i) continue
    pairs.pop()
    if (near <= closedBy(at)) {
      put[tail] |= SPACE
      near = tail
    }
  }

  let out = ''
  let done = 0
  for (let i = 0; i <= n; i++) {
    const flags = put[i]
    const to = cut.get(i)
    if (!flags && to === undefined) continue
    out += s.slice(done, i)
    if (flags & NEW_PARAGRAPH) out += '\n\n'
    if (flags & NEW_LINE) out += '\n'
    if (flags & (SPACE | GAP)) out += ' '
    if (flags & BACKSLASH) out += '\\'
    if (flags & APOSTROPHE) out += "'"
    if (to !== undefined) out += instead.get(i) ?? ''
    done = to ?? (flags & APOSTROPHE ? i + 1 : i)
    if (to !== undefined) i = to - 1
  }
  return out + s.slice(done)
}

const WRITTEN = /&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|lt|gt|quot|amp);/y
const MAIL = /@[\w\\&#;-]*[.;<`]/y
const isSpace = (char: string): boolean => /\s/.test(char)

/**
 * a last pass that applies the rule of cleanLinks to the finished text, without what cleanLinks found out about it: each
 * ]( before an address that is not to the web gets a space in it, and so does each ]: with such an address where a
 * definition could have it, and each ![ that is no pasted image. One with a backslash gets it where the backslash may not
 * be enough. It goes by the characters, in code and in addresses too, and asks for no [ before the ]. With all, each of
 * them gets the space, whatever is after it. Every character stays
 */
export function plainBrackets(s: string, all = false): string {
  const n = s.length
  const spaces: number[] = []
  /** a [ without a backslash is in the text since the last empty line */
  let inBrackets = false
  /** the last bracket without a backslash: a [ in text, a [ in an address, or none of them */
  let last: 'text' | 'address' | '' = ''
  /** an address has begun since the last space; address: and it has not ended with the ) of a link */
  let near = false
  let address = false
  /** a ) without its ( is in the address: it can end there */
  let ended = false
  /** how much of the :// before it is there */
  let slashes = 0
  let fence = false
  let emptyLine = true
  /** the character before this one, without the * _ ~ between them, and whether it is written as itself */
  let before = ''
  let beforeBare = false
  let letters = ''
  /** the target of what stays as text: 1 before it, 2 in it */
  let target = 0
  /** a ] : was just written */
  let apart = false
  /** the characters since the last space are a web address and nothing else */
  const startsWeb = (at: number): boolean => /^https?:\/\/[a-z\d]/i.test(s.slice(at, at + 12))
  let plainWeb = startsWeb(0)
  /**
   * the ( since the last space that have no ) yet: where a space goes if the link turns out to be none (-1: nowhere), whether
   * its ) ends the address, and whether another link is in it
   */
  let opened: Array<{ at: number; ends: boolean; holds: boolean }> = []
  /** nothing but spaces is after the last one */
  let fresh = false
  /** (one that holds another link to the web, or is in an address itself, can stay open: the reader takes it as it is) */
  const noLinks = (canHold = false): void => {
    for (const { at, ends, holds } of opened) if (at >= 0 && !(canHold && (holds || !ends))) spaces.push(at)
    opened = []
  }
  const space = (at: number): void => {
    noLinks()
    spaces.push(at)
    near = address = ended = false
    plainWeb = startsWeb(at)
    before = ' '
  }
  /** whether a web address begins here. (Its first characters are enough) */
  const isWeb = (at: number): boolean => {
    let from = at
    while (from < n && isSpace(s[from])) from++
    let to = from
    while (to < n && to < from + 12 && !isSpace(s[to]) && s[to] !== ')') to++
    const start = s.slice(from, to)
    return WEB_LINK.test(start) && WEB_LINK.test(start.replace(/\\([\p{P}\p{S}])/gu, '$1'))
  }
  let end = 0
  let isLast = false
  let lastApart = -1
  /**
   * whether the characters without a space from here on are the last on their line, or have the start of a title after them,
   * or may be once there is a space in them
   */
  const isDefined = (from: number): boolean => {
    if (from >= end) {
      for (end = from; end < n && !isSpace(s[end]); end++) if (/[()[\]@:\\&!`]/.test(s[end]) || /^www/i.test(s.slice(end, end + 3))) lastApart = end
      let rest = end
      while (rest < n && s[rest] !== '\n' && isSpace(s[rest])) rest++
      isLast = rest === n || /[\n"'(]/.test(s[rest])
    }
    return isLast || s[from] === '<' || lastApart >= from
  }
  /** for each mark of a title, the next one from the last place that was asked for, and where the spaces after it end */
  const marks = new Map<string, { close: number; after: number }>()
  /** whether the target of a link ends after the spaces here, with a title or without */
  const endsAt = (at: number): boolean => {
    let i = at
    while (i < n && isSpace(s[i])) i++
    if (!/["'(]/.test(s[i] ?? '')) return s[i] === ')'
    const mark = s[i] === '(' ? ')' : s[i]
    let found = marks.get(mark)
    if (!found || found.close <= i) {
      let close = i + 1
      while (close < n && s[close] !== mark) close += s[close] === '\\' ? 2 : 1
      let after = close + 1
      while (after < n && isSpace(s[after])) after++
      marks.set(mark, (found = { close, after }))
    }
    return s[found.after] === ')'
  }
  /** where the pasted image that begins here ends (-1: none does) */
  const imageEnd = (at: number): number => {
    let i = at + 2
    while (i < n && !/[[\]\\\n<>`]/.test(s[i])) i++
    const start = /^\]\(data:image\/(?:png|jpeg|gif|webp);base64,/i.exec(s.slice(i, i + 32))
    if (!start) return -1
    i += start[0].length
    while (i < n && /[A-Za-z0-9+/=]/.test(s[i])) i++
    return s[i] === ')' ? i + 1 : -1
  }

  for (let i = 0; i < n; ) {
    let c = s[i]
    let next = i + 1
    let bare = true
    // (the reader takes a backslash before the number of a character away first)
    const at = c === '\\' && s[next] === '&' ? next : i
    WRITTEN.lastIndex = at
    if (s[at] === '&' && WRITTEN.test(s)) {
      WRITTEN.lastIndex = at
      const written = WRITTEN.exec(s)![0]
      const number = written[1] !== '#' ? 0 : /x/i.test(written[2]) ? parseInt(written.slice(3), 16) : parseInt(written.slice(2), 10)
      c = number > 32 && number < 128 ? String.fromCharCode(number) : '&'
      next = at + written.length
      bare = false
    } else if (c === '\\' && /[!-/:-@[-`{-~]/.test(s[next] ?? '')) {
      c = s[next++]
      bare = false
    } else if (c === '%' && /^[\da-f]{2}$/i.test(s.slice(next, next + 2))) next += 2
    else if (isSpace(c)) {
      if (c === '\n') {
        if (emptyLine) {
          inBrackets = false
          target = 0
        }
        emptyLine = true
        fence = false
      }
      near = address = ended = false
      slashes = 0
      letters = ''
      before = ' '
      if (target === 2) target = 0
      plainWeb = startsWeb(next)
      if (c <= ' ' && opened.length) {
        const last = fresh ? opened.pop() : undefined
        if (last || !endsAt(i)) noLinks(true)
        opened = last ? [last] : []
      }
      if (c > ' ' && !fresh && opened.length && next < n && !isSpace(s[next]) && s[next] !== ')') {
        // (the reader takes another kind of space as a part of the address, but for one at its end)
        noLinks()
      }
      i = next
      continue
    }
    emptyLine = false
    const isHot = all || inBrackets || near || fence
    /** both characters are written as themselves, side by side */
    const isPair = bare && beforeBare && s[i - 1] === before
    // (a > can be the mark of a quote before it)
    if (target === 1 && c !== '>') target = 2
    if (plainWeb && (!bare || !/[A-Za-z\d:/.?=&%#,@-]/.test(c))) plainWeb = false
    fresh = bare && c === '('
    if (bare && c === ')') {
      const link = opened.pop()
      ended ||= !link && address
      if (link?.ends) address = false
      if (link && link.at >= 0 && opened.length) opened[opened.length - 1].holds = true
    }
    if (bare && c === '(') opened.push({ at: before === ']' && !all && (isHot || isPair) ? i : -1, ends: before === ']' && !address, holds: false })
    if (c === '[') {
      const image = before === '!' && isPair && !all ? imageEnd(i - 1) : -1
      if (image >= 0) {
        // (an address in text would take it in)
        if (address) space(i - 1)
        inBrackets = true
        last = ''
        before = 'x'
        letters = ''
        i = image
        continue
      }
      if ((bare && ended) || (before === '!' && (isHot || isPair))) space(i)
      if (bare) {
        inBrackets = true
        last = address ? 'address' : 'text'
      }
    } else if (c === '(' && before === ']') {
      const web = isWeb(next)
      ended = false
      if (all || (!web && (isHot || isPair))) {
        if (bare) opened.pop()
        space(i)
      }
      target = web ? 0 : 1
    } else if (c === ']' && bare) {
      if (s[next] === ':' && (all || !address || last === 'text')) {
        let from = next + 1
        while (s[from] === ' ' || s[from] === '\t') from++
        // (outside a quote the reader takes a > that touches the address as a part of it, and one before a title as the
        // address. In a quote it is the mark of the quote; the line becomes text there too)
        let quoted = false
        if (s[from] === '\n') for (from++; from < n && s[from] !== '\n' && (s[from] === '>' || isSpace(s[from])); from++) quoted ||= s[from] === '>'
        const empty = from >= n || isSpace(s[from])
        if (all || (empty ? quoted || from >= n : (quoted && (s[from - 1] === '>' || /["'(]/.test(s[from]))) || (isDefined(from) && !isWeb(from)))) {
          space(next)
          apart = true
        }
      }
      last = ''
    } else if (c === ':') {
      if (!plainWeb && /ftps?$/i.test(letters) && (address ? s.startsWith('//', next) : /[/\\&*_~]/.test(s[next] ?? ''))) {
        space(next)
        slashes = -1
      }
      if (apart) target = 1
      apart = false
    } else if (c === '@' && (all || target) && /[\w.+;-]/.test(s[i - 1] ?? '')) {
      MAIL.lastIndex = i
      if (MAIL.test(s)) space(i)
    } else if (bare && (c === '`' || c === '~') && s[next] === c && s[next + 1] === c) fence = true

    slashes = c === ':' ? (slashes < 0 ? 0 : 1) : c === '/' && slashes ? slashes + 1 : 0
    if (slashes === 3 || (/w/i.test(c) && /^www/i.test(s.slice(i, i + 3)))) near = address = true
    // (one with a backslash before it is no mark of emphasis; a backslash itself can go when the editor writes the text)
    if (c === '\\' && s[next - 1] === c) beforeBare = false
    else if (!bare || !/[*_~]/.test(c)) {
      before = c
      beforeBare = bare
      letters = /[a-z]/i.test(c) ? (letters + c).slice(-4) : ''
    }
    // (in an address the marks of emphasis are a part of it)
    else if (address) letters = ''
    i = next
  }

  noLinks(true)
  let out = ''
  let done = 0
  for (const at of spaces.sort((a, b) => a - b)) {
    out += `${s.slice(done, at)} `
    done = at
  }
  return out + s.slice(done)
}

/** whether an address is to the web, as it is written and as the reader takes it */
const isWebAddress = (address: string): boolean => WEB_LINK.test(address) && WEB_LINK.test(address.replace(/\\([\p{P}\p{S}])/gu, '$1'))

/**
 * a web address that is the same address whatever the text around it is read as: what is in it is no link that is not to
 * the web, and the editor can write it between ( and ) as it is. Some characters in it are written by their number (%28
 * for a parenthesis): a `, a ! before what it could begin something with, the & of a character reference, the colon of
 * ftp://, a parenthesis after a ] or without its pair (but for one before a web address, where the reader takes it as it
 * is), and a @ after such a parenthesis; then a *, _ or ~ too. A backslash becomes a slash
 */
function webAddress(address: string, canStayOpen: boolean): string {
  if (!/[()\\`]|![[hw*_~]|&#|ftps?:/i.test(address)) return address
  const out: string[] = []
  /** the parentheses that are open: where they are in out, whether they get written by their number, and whether a backslash is before them */
  const opened: Array<{ at: number; other: boolean; escaped: boolean }> = []
  let last = ''
  /** a ] is before it */
  let boxed = false
  let inside = false
  let query = false
  for (let i = 0; i < address.length; i++) {
    const at = i
    if (address[i] === '\\' && PUNCTUATION.test(address[i + 1] ?? '')) i++
    const c = address[i]
    let text = address.slice(at, i + 1)
    if (c === '?' || c === '#') query = true
    if (c === '\\') text = query ? '%5C' : '/'
    else if (c === '`') text = '%60'
    else if (c === '!' && /^[[hw*_~\\]/i.test(address.slice(i + 1, i + 2))) text = '%21'
    else if (c === '&' && /^&#(?:\d{1,7}|x[\da-f]{1,6});/i.test(address.slice(i, i + 12))) text = '%26'
    else if (c === '@' && inside) text = '%40'
    else if (c === '(') {
      // (one right after a ] with a web address in it can stay)
      const other = boxed && !(last === ']' && /^https?:\/\/[\w[%]/i.test(address.slice(i + 1, i + 10)))
      opened.push({ at: out.length, other, escaped: i > at })
      if (other) {
        inside = true
        text = '%28'
      }
    } else if (c === ')') {
      const pair = opened.pop()
      if (!pair || pair.other || pair.escaped !== i > at) text = '%29'
      if (pair && pair.escaped !== i > at) out[pair.at] = '%28'
    }
    out.push(text)
    boxed ||= c === ']'
    last = c
  }
  // (the one ( of a web address in it can stay open: the reader takes both as they are)
  const open = canStayOpen && opened.length === 1 && out.length > 0 && !address.includes(')') && address[address.indexOf('(') - 1] === ']' && !opened[0].escaped && !opened[0].other
  for (const { at } of opened) if (!open) out[at] = '%28'
  const withoutFtp = (s: string): string => s.replace(/(ftps?)\\?:(?=\\?\/\\?\/)/gi, '$1%3A')
  const text = withoutFtp(out.join(''))
  // (next to such a number these could begin or end other text)
  return text === address ? text : withoutFtp(text.replace(/\\?[*_~]/g, (mark) => `%${mark.charCodeAt(mark.length - 1).toString(16).toUpperCase()}`))
}

/** where the targets of links and the titles end, found in one pass over the text */
function targetsOf(s: string): {
  /** the target that begins with this ( (null: none, and what follows is text) */
  targetAt: (at: number) => Target | null
  /** where the title ends that this mark opens, before a ) or at the end of a line (-1: it is none) */
  titleEnd: (at: number, inline: boolean) => number
  /** whether an empty line, a ] with a ( after it, or a character that addresses have, is in this part of the text */
  blankIn: (from: number, to: number) => boolean
  linkIn: (from: number, to: number) => boolean
  addressIn: (from: number, to: number) => boolean
  /** whether what a mail address can have is in it */
  mailIn: (from: number, to: number) => boolean
  apartIn: (from: number, to: number) => boolean
  /** whether the text around this part of it has a ` up to the next empty line */
  otherTick: (from: number, to: number) => boolean
  /** whether this ( stays open in an address that has a ) after it, and the ) of one that does not (-1: none) */
  staysOpen: (at: number) => boolean
  closedBy: (at: number) => number
} {
  const n = s.length
  // for each (: its ), or -1 when another ( after it is not closed, or -2 less the place where the characters without a
  // space around it end. first: the same for the start of such characters, as if a ( was before it
  const closing = new Int32Array(n + 1)
  const first = new Int32Array(n + 1)
  /** where the characters without a space that this one is in end */
  const runEnd = new Int32Array(n + 1)
  for (let i = n, end = n; i >= 0; i--) {
    if (s.charCodeAt(i) <= 32) end = i
    runEnd[i] = end
  }
  /** the marks that can end a title, and apart from them those with a backslash */
  const marks: Record<string, [number[], number[]]> = { '"': [[], []], "'": [[], []], ')': [[], []] }
  const blanks: number[] = []
  let stack: number[] = []
  let start = 0
  let stray = -1
  let empty = true
  for (let i = 0; i <= n; i++) {
    const c = i < n ? s.charCodeAt(i) : 10
    if (c <= 32) {
      first[start] = stray >= 0 ? stray : stack.length ? -1 : -2 - i
      if (stack.length) {
        for (const at of stack) closing[at] = -1
        closing[stack[stack.length - 1]] = -2 - i
        stack = []
      }
      stray = -1
      start = i + 1
      if (c === 10) {
        if (empty) blanks.push(i)
        empty = true
      }
      continue
    }
    empty = false
    if (c === 92) {
      const next = s.charCodeAt(i + 1)
      if (next <= 32 || i + 1 >= n) continue
      i++
      if (next === 34 || next === 39 || next === 41) marks[s[i]][1].push(i)
    } else if (c === 40) stack.push(i)
    else if (c === 41) {
      marks[')'][0].push(i)
      const from = stack.pop()
      if (from !== undefined) closing[from] = i
      else if (stray < 0) stray = i
    } else if (c === 34 || c === 39) marks[s[i]][0].push(i)
  }

  /** which of these places is the first that is not before this one */
  const indexFrom = (places: number[], at: number): number => {
    let low = 0
    let high = places.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (places[mid] < at) low = mid + 1
      else high = mid
    }
    return low
  }
  const isIn =
    (places: number[]) =>
    (from: number, to: number): boolean =>
      (places[indexFrom(places, from)] ?? n + 1) < to
  const blankIn = isIn(blanks)

  const known = new Map<number, boolean>()
  const endsAt = (at: number, inline: boolean): boolean => {
    const key = at * 2 + (inline ? 1 : 0)
    let answer = known.get(key)
    if (answer === undefined) known.set(key, (answer = inline ? s[endOf(SPACES, s, at)] === ')' : endOf(TO_LINE_END, s, at) >= 0))
    return answer
  }
  const titleEnd = (at: number, inline: boolean): number => {
    const [plain, escaped] = marks[s[at] === '(' ? ')' : s[at]]
    const last = plain[indexFrom(plain, at + 1)] ?? n
    if (last < n && endsAt(last + 1, inline)) return last + 1
    // (the reader takes one with a backslash too when no other fits)
    const from = indexFrom(escaped, at + 1)
    for (let k = from; k < escaped.length && escaped[k] < last && k < from + 100; k++) if (endsAt(escaped[k] + 1, inline)) return escaped[k] + 1
    return -1
  }
  /** the last ) in the characters without a space from here on, when the reader takes what is before it as the address (-1) */
  const shorter = (start: number, balanced: boolean): number => {
    const end = runEnd[start]
    const [plain, escaped] = marks[')']
    const last = (places: number[]): number => {
      const k = indexFrom(places, end) - 1
      return k >= 0 && places[k] >= start ? places[k] : -1
    }
    const a = last(plain)
    const b = last(escaped)
    const place = Math.max(a, b)
    const alone = indexFrom(plain, place) + indexFrom(escaped, place) === indexFrom(plain, start) + indexFrom(escaped, start)
    return place >= 0 && (alone || (balanced && b > a)) ? place : -1
  }
  /** where the spaces from this place on end (this and the next are kept, as many targets can end at one place) */
  const spaces = new Map<number, number>()
  const spacesEnd = (at: number): number => {
    let end = spaces.get(at)
    if (end === undefined) spaces.set(at, (end = endOf(SPACES, s, at)))
    return end
  }
  /** where the text before this place ends without the spaces at its end */
  const trimmed = new Map<number, number>()
  const trimmedEnd = (at: number): number => {
    let end = trimmed.get(at)
    if (end === undefined) {
      end = at
      while (end > 0 && /\s/.test(s[end - 1])) end--
      trimmed.set(at, end)
    }
    return end
  }
  const targetAt = (at: number): Target | null => {
    const start = endOf(SPACES, s, at + 1)
    if (start >= n || blankIn(at, start)) return null
    // (the reader takes other kinds of spaces away from both ends of an address)
    const target = (to: number, title: Target['title'], end: number): Target => {
      let from = start
      while (from < to && /\s/.test(s[from])) from++
      return { from, to: Math.max(from, trimmedEnd(to)), title, end }
    }
    let to = s[start] === '<' ? endOf(ANGLED, s, start) : -1
    let balanced = false
    /** it has a ( that stays open and a ) in it */
    let uneven = false
    if (to < 0) {
      const close = start === at + 1 ? closing[at] : first[start]
      if (close >= 0) return target(close, null, close + 1)
      balanced = close < -1
      to = runEnd[start]
      const parens = (places: number[]): boolean => (places[indexFrom(places, start)] ?? n) < to
      uneven = !balanced && (parens(marks[')'][0]) || parens(marks[')'][1]))
    }
    const after = spacesEnd(to)
    if (after < n && !blankIn(to, after)) {
      if (s[after] === ')') return uneven ? null : target(to, null, after + 1)
      const end = after > to && isQuote(s[after]) ? titleEnd(after, true) : -1
      if (end >= 0 && !blankIn(after, spacesEnd(end))) return uneven ? null : target(to, [after, end], spacesEnd(end) + 1)
    }
    const close = s[start] === '<' ? -1 : shorter(start, balanced)
    return close < 0 ? null : target(close, null, close + 1)
  }
  const staysOpen = (at: number): boolean => {
    // (in a bare address a backslash is a character like any other)
    return closing[at] === -1 || (closing[at] < 0 && marks[')'].some((places) => (places[indexFrom(places, at)] ?? n) < -2 - closing[at]))
  }
  const placesOf = (pattern: RegExp): number[] => Array.from(s.matchAll(pattern), (m) => m.index)
  const tickIn = isIn(placesOf(/`/g))
  const otherTick = (from: number, to: number): boolean => tickIn(blanks[indexFrom(blanks, from) - 1] ?? 0, from) || tickIn(to, blanks[indexFrom(blanks, to)] ?? n)
  return { targetAt, titleEnd, blankIn, linkIn: isIn(placesOf(LINK_INSIDE)), addressIn: isIn(placesOf(/[@:&]/g)), mailIn: isIn(placesOf(/mailto|@|&#|`/gi)), apartIn: isIn(placesOf(APART)), otherTick, staysOpen, closedBy: (at) => Math.max(closing[at], -1) }
}

const FENCE = /^(`{3,}(?!`)|~{3,}(?!~))([^\n]*)$/

/**
 * what looks like a block of code, as [from, to): between two fences at the start of their lines, both of them included. It
 * decides whether a tag is taken out or written as text
 */
function codeBlocks(md: string): Array<[number, number]> {
  const blocks: Array<[number, number]> = []
  let open: { from: number; fence: string } | null = null
  for (let at = 0; at < md.length; ) {
    const next = md.indexOf('\n', at)
    const to = next < 0 ? md.length : next
    const [, fence, rest] = FENCE.exec(md.slice(at, to)) ?? []
    if (fence && !open) {
      if (fence[0] === '~' || !rest.includes('`')) open = { from: at, fence }
    } else if (open && fence?.startsWith(open.fence) && !rest.trim()) {
      blocks.push([open.from, to])
      open = null
    }
    at = to + 1
  }
  return blocks
}

const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/iy
const TAG_NAME = /<\/?[A-Za-z][\w:.-]*/y
// (a quoted value has no > in it, so that a tag closes at the first > after its <, and no more than that is taken out; it has no
// < in it either: a tag is looked for up to the next < at most, which keeps the time in step with the length)
const ATTRIBUTE = /[\s/]+[A-Za-z_:][\w:.-]*(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'=<>`]+))?/y
const TAG_END = /[\s/]*>/y

/** where the match of a sticky pattern at this place ends (-1: no match) */
function endOf(pattern: RegExp, s: string, at: number): number {
  pattern.lastIndex = at
  return pattern.test(s) ? pattern.lastIndex : -1
}

/** where the tag that starts here ends (-1: none does, or an empty line is in it, which makes it text) */
function tagEnd(s: string, at: number): number {
  let end = endOf(TAG_NAME, s, at)
  if (end < 0) return -1
  let valued = false
  for (let next = endOf(ATTRIBUTE, s, end); next >= 0; next = endOf(ATTRIBUTE, s, end)) {
    valued ||= s.slice(end, next).includes('=')
    end = next
  }
  const close = endOf(TAG_END, s, end)
  if (close < 0 || /\n\s*\n/.test(s.slice(at, close))) return -1
  // (after a few words alone, a > at the start of the next line is the mark of a quote)
  return !valued && /\n[ \t]*>$/.test(s.slice(end, close)) ? -1 : close
}

/** each < before one of these is written as &lt; */
const escapeTags = (s: string): string => s.replace(/<(?=[A-Za-z/!?\\]|\s*`)/g, '&lt;')

/** text without its comments and the tags tagEnd finds (a web address in angle brackets stays, as a plain address); no other < stays that could begin HTML */
function cleanTags(s: string): string {
  let out = ''
  let done = 0
  let comments = true
  for (let i = s.indexOf('<'); i >= 0; i = s.indexOf('<', i)) {
    let end = -1
    if (s.startsWith('<!--', i)) {
      const close = /^-?>/.exec(s.slice(i + 4, i + 6))
      if (close) end = i + 4 + close[0].length
      else if (comments) {
        const at = s.indexOf('-->', i + 4)
        if (at < 0) comments = false
        else end = at + 3
      }
    } else end = tagEnd(s, i)
    const address = endOf(AUTOLINK, s, i)
    if (address >= 0) end = address
    if (end < 0) i++
    else {
      out += s.slice(done, i) + (address >= 0 ? s.slice(i + 1, end - 1) : '')
      i = done = end
    }
  }
  return escapeTags(out + s.slice(done))
}
