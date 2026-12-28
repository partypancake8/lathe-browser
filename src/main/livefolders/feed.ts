// A small RSS 2.0 / RSS 1.0 / Atom parser: just the entry titles and links a Live Folder needs. No dependencies.

export interface LiveEntry {
  title: string
  url: string
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m
    }
    return ENTITIES[code.toLowerCase()] ?? m
  })
}

// The text comes from any server, up to MAX_FEED_BYTES of it. One pass reads it from left to right, and a search for an end that found none
// is not made again, so the time grows with the length of the text and not with its square.

interface Tag {
  /** as written, in lower case */
  name: string
  /** the name without its prefix */
  local: string
  /** where the text after the tag starts */
  end: number
  /** ends with "/>" */
  empty: boolean
  href?: string
  rel?: string
  about?: string
}

const NAME = /[a-z_:\u0080-\uffff][^\s/>=<"']*/iy
const KEPT: Record<string, 'href' | 'rel' | 'about'> = { href: 'href', rel: 'rel', 'rdf:about': 'about' }
const isSpace = (c: string): boolean => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'

/**
 * the tag whose name starts here. A ">", or something like a tag, in a quoted value is part of the value. A number where there is
 * no whole tag: the place to read on from, the next "<", or the end of the text when the tag or a quoted value in it does not end
 */
function readTag(xml: string, nameAt: number): Tag | number {
  NAME.lastIndex = nameAt
  const name = NAME.exec(xml)?.[0].toLowerCase()
  if (!name) return nameAt
  const tag: Tag = { name, local: name.slice(name.lastIndexOf(':') + 1), end: 0, empty: false }
  const stops = (i: number): boolean => i >= xml.length || isSpace(xml[i]) || xml[i] === '>' || xml[i] === '<'
  let i = nameAt + name.length
  let key = ''
  for (;;) {
    if (i >= xml.length || xml[i] === '<') return i
    if (xml[i] === '>') return { ...tag, end: i + 1, empty: xml[i - 1] === '/' }
    if (xml[i] === '=') {
      i++
      while (i < xml.length && isSpace(xml[i])) i++
      if (xml[i] === '"' || xml[i] === "'") {
        const close = xml.indexOf(xml[i], i + 1)
        if (close < 0) return xml.length
        const kept = KEPT[key.toLowerCase()]
        if (kept) tag[kept] ??= decodeEntities(xml.slice(i + 1, close))
        i = close + 1
      } else while (!stops(i)) i++
      key = ''
    } else if (isSpace(xml[i]) || xml[i] === '/') i++
    else {
      const from = i
      while (!stops(i) && xml[i] !== '=' && xml[i] !== '/') i++
      key = xml.slice(from, i)
    }
  }
}

/** where a "<!..." declaration ends, a doctype with quoted text, comments and a part in brackets too; the end of the text when it does not */
function declarationEnd(xml: string, at: number): number {
  const re = /["'[\]>]|<!--|<\?/g
  let depth = 0
  re.lastIndex = at + 2
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[0] === '[') depth++
    else if (m[0] === ']') depth--
    else if (m[0] === '>') {
      if (depth <= 0) return re.lastIndex
    } else {
      const close = m[0] === '<!--' ? '-->' : m[0] === '<?' ? '?>' : m[0]
      const end = xml.indexOf(close, re.lastIndex)
      if (end < 0) break
      re.lastIndex = end + close.length
    }
  }
  return xml.length
}

/** the text without what stands between "<" and ">" */
function withoutTags(s: string): string {
  let out = ''
  let at = 0
  for (;;) {
    const start = s.indexOf('<', at)
    const end = start < 0 ? -1 : s.indexOf('>', start)
    if (end < 0) return out + s.slice(at)
    out += s.slice(at, start)
    at = end + 1
  }
}

const isWebUrl = (u: string): boolean => /^https?:\/\//i.test(u)

type Field = 'title' | 'link' | 'guid'
const isField = (local: string): local is Field => local === 'title' || local === 'link' || local === 'guid'

/** an item or entry while its content is read. Of several titles, links or guids the one with the lowest rank counts, then the first with text in it */
class Entry {
  private found: Partial<Record<Field, { rank: number; text: string }>> = {}
  private href: { rank: number; text: string } | null = null
  /** the fields whose text is being read: at most one title, one link and one guid */
  private reading: Array<{ field: Field; rank: number; text: string }> = []

  readonly tag: Tag
  /** how many elements are open around it */
  readonly depth: number

  constructor(tag: Tag, depth: number) {
    this.tag = tag
    this.depth = depth
  }

  /**
   * a tag inside it. Of titles, guids and links with text, a child with the entry's own prefix ranks first, then one with another prefix,
   * then what stands deeper. Of links with an href, a child comes before what stands deeper, whatever its prefix, then rel="alternate" or
   * no rel before another rel
   */
  start(tag: Tag, depth: number): void {
    if (!isField(tag.local)) return
    const direct = depth === this.depth + 1
    if (tag.local === 'link' && tag.href) {
      const rank = (direct ? 0 : 2) + (!tag.rel || tag.rel === 'alternate' ? 0 : 1)
      if (!this.href || rank < this.href.rank) this.href = { rank, text: tag.href }
    }
    const prefix = (t: Tag): string => t.name.slice(0, -t.local.length)
    const rank = !direct ? 2 : prefix(tag) === prefix(this.tag) ? 0 : 1
    if (tag.empty) return this.offer(tag.local, rank, '')
    // one inside another belongs to the outer one, unless that is a stray tag deeper in the entry
    const at = this.reading.findIndex((r) => r.field === tag.local)
    if (at >= 0 && this.reading[at].rank <= rank) return
    if (at >= 0) this.reading.splice(at, 1)
    this.reading.push({ field: tag.local, rank, text: '' })
  }

  text(s: string): void {
    for (const r of this.reading) r.text += s
  }

  end(local: string): void {
    const at = this.reading.findIndex((r) => r.field === local)
    if (at < 0) return
    const [r] = this.reading.splice(at, 1)
    this.offer(r.field, r.rank, r.text.replace(/\s+/g, ' ').trim())
  }

  private offer(field: Field, rank: number, text: string): void {
    const had = this.found[field]
    if (!had || rank < had.rank || (rank === had.rank && !had.text)) this.found[field] = { rank, text }
  }

  /** its title and link, or null without a web link */
  result(): LiveEntry | null {
    const link = this.found.link?.text ?? ''
    const guid = this.found.guid?.text ?? ''
    const url = (this.tag.local === 'entry' ? (this.href?.text ?? '') : isWebUrl(link) ? link : isWebUrl(guid) ? guid : link || (this.tag.about ?? '')).trim()
    return isWebUrl(url) ? { title: this.found.title?.text || url, url } : null
  }
}

const NOT_A_FEED = 'the answer is not an RSS or Atom feed'
/** elements that HTML in a feed, or a message printed ahead of one, leaves without an end tag */
const VOID = new Set(['br', 'hr', 'img', 'wbr'])

/**
 * entries of an RSS or Atom document, in feed order; entries without a web link are skipped. The document starts at the first rss,
 * feed or RDF tag that stands in no other element and ends at that element's own end tag; what stands before and after it is ignored.
 * An end tag ends the nearest open element of its name, with those left open inside it. It is ignored when there is none, and so is the end
 * tag of a channel inside one of its entries. Throws when there is no such document, when a web page starts before it, or when its end does
 * not come: a feed cut off on the way is not a feed without entries
 */
export function parseFeed(xml: string, limit = 50): LiveEntry[] {
  const out: LiveEntry[] = []
  /** the names of the open elements, without prefixes, and the places of each name in that list */
  const open: string[] = []
  const places = new Map<string, number[]>()
  let inFeed = false
  let entry: Entry | null = null
  let at = 0
  const endless = new Set<string>()

  /**
   * where the comment, CDATA section or processing instruction that opens here ends. One without an end takes the rest of the text. Ahead of
   * the feed that holds for a processing instruction alone, as in the source of a script that prints a feed: there a comment or CDATA
   * section without an end takes nothing but its mark
   */
  const partEnd = (from: number, mark: string, close: string): number => {
    const end = endless.has(close) ? -1 : xml.indexOf(close, from + mark.length)
    if (end >= 0) return end + close.length
    endless.add(close)
    return inFeed || mark === '<?' ? xml.length : from + mark.length
  }

  const close = (local: string): void => {
    const place = places.get(local)?.at(-1)
    if (place === undefined || (local === 'channel' && entry && place < entry.depth)) return
    while (open.length > place) {
      places.get(open.pop() as string)?.pop()
      if (entry && open.length === entry.depth) {
        const found = entry.result()
        if (found) out.push(found)
        entry = null
      }
    }
  }

  /** where the end tag of a script or style stands, whose text holds no tags */
  const rawEnd = (from: number, local: string): number => {
    const re = /<!--|<!\[CDATA\[|<\/(?:[\w.-]+:)?(script|style)(?=[\s/>])/gi
    re.lastIndex = from
    for (let m = re.exec(xml); m; m = re.exec(xml)) {
      if (m[1]?.toLowerCase() === local) return m.index
      if (!m[1]) re.lastIndex = partEnd(m.index, m[0], m[0] === '<!--' ? '-->' : ']]>')
    }
    return xml.length
  }

  for (;;) {
    const lt = xml.indexOf('<', at)
    if (lt < 0) throw new Error(inFeed ? 'the feed is cut off' : NOT_A_FEED)
    entry?.text(decodeEntities(xml.slice(at, lt)))
    const next = xml[lt + 1] ?? ''
    if (next === '!' && xml.startsWith('<!--', lt)) at = partEnd(lt, '<!--', '-->')
    else if (next === '!' && xml.startsWith('<![CDATA[', lt)) {
      at = partEnd(lt, '<![CDATA[', ']]>')
      entry?.text(withoutTags(xml.slice(lt + 9, at - 3)))
    } else if (next === '!' && /[a-z[]/i.test(xml[lt + 2] ?? '')) {
      if (!inFeed && /^<!doctype\s+html\b/i.test(xml.slice(lt, lt + 200))) throw new Error(NOT_A_FEED)
      at = declarationEnd(xml, lt)
    } else if (next === '?') {
      // an XML declaration with a plain ">" at its end
      const plain = inFeed ? null : /^<\?xml(?:\s+\w+\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))+\s*>/.exec(xml.slice(lt, lt + 200))
      at = plain ? lt + plain[0].length : partEnd(lt, '<?', '?>')
    } else {
      const ends = next === '/'
      const tag = readTag(xml, lt + (ends ? 2 : 1))
      if (typeof tag === 'number') {
        entry?.text(decodeEntities(xml.slice(lt, tag)))
        at = tag
        continue
      }
      at = tag.end
      const { name, local } = tag
      if (ends) {
        entry?.end(local)
        close(local)
        if (inFeed && !open.length) return out
        continue
      }
      if (!inFeed) {
        if (name === 'html' || name === 'head' || name === 'body') throw new Error(NOT_A_FEED)
        if (!open.length && (local === 'rss' || local === 'feed' || local === 'rdf')) {
          if (tag.empty) return out
          inFeed = true
        }
      } else if ((local === 'item' || local === 'entry') && !tag.empty) {
        // one that starts right inside another with the same name and prefix: the other was left without an end tag
        if (entry?.tag.name === name && open.length === entry.depth + 1) close(local)
        if (!entry && out.length < limit) entry = new Entry(tag, open.length)
      }
      if (entry && entry.tag !== tag) entry.start(tag, open.length)
      if (tag.empty || VOID.has(name)) continue
      const same = places.get(local)
      if (same) same.push(open.length)
      else places.set(local, [open.length])
      open.push(local)
      if (local === 'script' || local === 'style') at = rawEnd(at, local)
    }
  }
}

/** entries from the test source's JSON fixture: [{ title, url }] */
export function parseFixture(raw: unknown, limit = 200): LiveEntry[] {
  if (!Array.isArray(raw)) throw new Error('the fixture is not a JSON array')
  const out: LiveEntry[] = []
  for (const e of raw) {
    if (out.length >= limit) break
    const r = e as { title?: unknown; url?: unknown }
    if (typeof r?.url !== 'string' || !isWebUrl(r.url)) continue
    out.push({ title: typeof r.title === 'string' && r.title ? r.title : r.url, url: r.url })
  }
  return out
}

/** entries of a GitHub search answer. One without a list of results, or an empty one of a search that ran out of time, throws */
export function parseGithub(raw: unknown): LiveEntry[] {
  const r = (raw ?? {}) as { items?: unknown; incomplete_results?: unknown }
  if (!Array.isArray(r.items)) throw new Error('the answer has no list of results')
  if (!r.items.length && r.incomplete_results === true) throw new Error('the search ran out of time')
  return (r.items as Array<{ title?: string; html_url?: string; number?: number; repository_url?: string }>)
    .filter((i) => typeof i.html_url === 'string')
    .map((i) => {
      const repo = (i.repository_url ?? '').split('/').slice(-1)[0]
      const prefix = repo && i.number ? `${repo}#${i.number} ` : ''
      return { title: `${prefix}${i.title ?? ''}`.trim() || String(i.html_url), url: String(i.html_url) }
    })
}

/** the search query for a GitHub source, with the right type qualifier added when missing */
export function githubQuery(source: 'github-prs' | 'github-issues', query: string | undefined): string {
  const q = (query ?? '').trim() || (source === 'github-prs' ? 'is:pr is:open author:@me' : 'is:issue is:open assignee:@me')
  if (/\b(is|type):(pr|issue|pull-request)\b/i.test(q)) return q
  return `${source === 'github-prs' ? 'is:pr' : 'is:issue'} ${q}`
}
