// The text of a note in an import file, cleaned before it is stored: no < that could begin HTML stays in it, in code
// neither. In text, comments and tags that close at the first > are taken out and any other such < becomes &lt;; in a
// block of code each of them becomes &lt;. Images and links are kept as described below, in code as in text.

export const WEB_LINK = /^https?:\/\/[^\s]+$/i

/** an image written exactly as the note editor writes a pasted one: plain alt text and an inline raster image */
const SAFE_IMAGE = /!\[[^[\]\\\n<>]*\]\(data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*\)/gi

/**
 * a note's markdown with nothing in it that loads from elsewhere when the note opens: images only as inline raster
 * data, no reference or shortcut images, no HTML, and links only to http or https addresses
 * (any other link keeps its text and loses the link). Cleaned text comes out as it went in
 */
export function cleanNoteMarkdown(md: string): string {
  // run until nothing changes
  let out = md.replace(/\r\n?/g, '\n')
  for (let i = 0; i < 8; i++) {
    const next = markdownPass(out)
    if (next === out) return escapeTags(out)
    out = next
  }
  // still changing: no images, inline links, link definitions or tags at all
  return escapeTags(out.replace(SAFE_IMAGE, '').replace(/!+\[/g, '[').replace(/\]([(:])/g, '] $1'))
}

function markdownPass(md: string): string {
  const src = md.replaceAll('\0', '').replaceAll('\x01', '')
  let out = ''
  let done = 0
  for (const [from, to] of codeBlocks(src)) {
    out += cleanTags(src.slice(done, from)) + escapeTags(src.slice(from, to))
    done = to
  }
  out += cleanTags(src.slice(done))
  // images: only inline raster images survive (set aside); any other image goes whole when it points at a web
  // address, else its alt text stays; reference and shortcut images become plain text
  const safe: string[] = []
  out = out.replace(SAFE_IMAGE, (m: string) => `\0${safe.push(m) - 1}\0`)
  // the labels reference and shortcut images use: their definitions go too, so they never become images or links
  const imageRefs = new Set<string>()
  for (const m of out.matchAll(/!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?/g)) imageRefs.add((m[2] || m[1]).trim().toLowerCase())
  out = out.replace(/!\[/g, '\x01[')
  // inline links: only to web addresses, else the text alone; a target that never closes on its line loses the syntax
  let res = ''
  let last = 0
  for (let at = out.indexOf('](', last); at >= 0; at = out.indexOf('](', last)) {
    let slashes = 0
    while (at - 1 - slashes >= 0 && out[at - 1 - slashes] === '\\') slashes++
    if (slashes % 2) {
      res += out.slice(last, at + 2)
      last = at + 2
      continue
    }
    const t = inlineTarget(out, at + 2)
    res += out.slice(last, at)
    const start = t && WEB_LINK.test(t.target) ? labelStart(out, at) : -1
    if (start > last && out[start - 1] === '\x01') res = res.slice(0, res.length - (at - start + 1))
    else if (t && WEB_LINK.test(t.target)) res += out.slice(at, t.end)
    else res += t ? ']' : '] ('
    last = t ? t.end : at + 2
  }
  out = res + out.slice(last)
  // reference definitions: only to web addresses, and none an image used
  out = out.replace(/^ {0,3}\[([^\]\n]+)\]:[ \t]*<?([^\s>]*)>?[^\n]*$/gm, (m: string, label: string, target: string) =>
    WEB_LINK.test(target) && !imageRefs.has(label.trim().toLowerCase()) ? m : ''
  )
  return out.replaceAll('\x01', '').replace(/\0(\d+)\0/g, (_m: string, i: string) => safe[Number(i)] ?? '')
}

/** the target of an inline link or image, `(` already read: the text up to its matching `)` on the same line */
function inlineTarget(s: string, from: number): { end: number; target: string } | null {
  let depth = 0
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (c === '\n') return null
    if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')') {
      if (depth === 0) {
        const body = s.slice(from, i).trim()
        const target = body.startsWith('<') ? body.slice(1, body.indexOf('>') < 0 ? undefined : body.indexOf('>')) : body.split(/\s/)[0]
        return { end: i + 1, target }
      }
      depth--
    }
  }
  return null
}

/** where the label that ends at `]` (index `end`) opens: its matching `[` (-1 when none on the line) */
function labelStart(s: string, end: number): number {
  let depth = 0
  for (let i = end - 1; i >= 0; i--) {
    const c = s[i]
    if (c === '\n') return -1
    if (i > 0 && s[i - 1] === '\\') continue
    if (c === ']') depth++
    else if (c === '[') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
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
