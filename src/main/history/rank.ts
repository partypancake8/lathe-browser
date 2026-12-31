// Searching the history (shared/pageMatch.ts says what matches). For the command bar the pages that match, best first, by
// whether the person chose them, how recently and on how many days they were visited; for the History page the visits
// that match, newest first. Pure, no Electron imports, so tests/unit.mjs loads this file. Both, and making the index, go
// in steps (shared/steps.ts).
import { getDomain } from 'tldts-experimental'
import { SITE_ROWS } from '@shared/commandbarRank'
import { exactMatch, hasPiece, isLoose, looseMatch, pageKey, pageText, pieceMatch, pieceOf, queryWords, type Match, type PageText } from '@shared/pageMatch'
import { CHARS, CHOSEN_MS, ITEMS, looked, within, type Steps } from '@shared/steps'
import type { Bookmark, HistoryEntry, Item } from '@shared/types'
import { A_STEP, isLong, lengthOf, TOLD_BY, urlKey, visitSteps, type Visit } from './query'

const DAY = 24 * 60 * 60 * 1000
/** a day with a visit counts half as much after this long */
const HALF_LIFE_MS = 30 * DAY
/** a day on which the page was typed, or picked in the command bar, counts as this many */
const TYPED_COUNTS = 3
/**
 * misspelled and shortened words are looked for in this many of a list: for the command bar in the first of the pages the
 * person did not choose (and in all of those chosen that are looked at), on the History page in the newest visits, several
 * of which can be of one page
 */
export const LOOSE_NEWEST = 5000
/**
 * of the pages the person did not choose, a search looks at this many of each site, then at as many more of each, and so
 * on. A second line only: whoever has many domains gets as many turns. What keeps a person's pages findable however many
 * addresses a site puts in the history is that those they chose come first (HistoryIndex.chosen)
 */
const SITE_TURN = 50

/** the site of a host as pageText gives it (lowercase): its registrable domain, else its last two labels; an IP address is itself */
export function siteOf(host: string): string {
  const name = host.replace(/:\d*$/, '').replace(/\.+$/, '')
  if (name.startsWith('[') || /^[\d.]+$/.test(name)) return name
  return getDomain(name, { allowPrivateDomains: true }) ?? name.split('.').slice(-2).join('.')
}

/**
 * the addresses that count as chosen by the person besides those typed or picked: of the profiles given, the bookmarks and
 * the tabs, each with its address and the one it is pinned at, a favorite's too. Not the tabs in a Live Folder, which it
 * makes from a feed
 */
export function chosenAddresses(bookmarks: readonly Bookmark[], items: readonly Item[], profiles: ReadonlySet<string>): string[] {
  const live = new Set(items.filter((i) => i.kind === 'liveFolder').map((i) => i.id))
  const tabs = items.filter((i) => i.kind === 'tab' && profiles.has(i.profileId) && !(i.parentId && live.has(i.parentId)))
  // (the newest bookmarks first: those are looked up first)
  return [...tabs.flatMap((i) => (i.pinnedUrl && i.pinnedUrl !== i.url ? [i.pinnedUrl, i.url] : [i.url])), ...bookmarks.filter((b) => profiles.has(b.profileId)).map((b) => b.url).reverse()]
}

/** the visits of a page on one day (UTC) */
interface Day {
  day: number
  visits: number
  /** of these, typed or picked */
  typed: number
}

interface Page {
  key: string
  site: string
  url: string
  title: string
  visitedAt: number
  /** 0: no longer in the history */
  visits: number
  typed: number
  days: Day[]
  /** the days, each by its age when the index was made */
  weight: number
  text: PageText
}

/** *sort: a doubling of the weight is this many buckets, and the weights 2^-30 to 2^34 have one of their own */
const FINE = 8
const BUCKETS = 64 * FINE

/** the pages in groups of about the same weight, those that weigh most first */
function* byWeight(pages: Iterable<Page>): Steps<Page[][]> {
  const buckets: Page[][] = Array.from({ length: BUCKETS }, () => [])
  let n = 0
  for (const p of pages) {
    looked[ITEMS]++
    const at = Math.floor(FINE * (30 + Math.log2(p.weight)))
    buckets[Math.max(0, Math.min(BUCKETS - 1, at))].push(p)
    if (++n % (4 * A_STEP) === 0) yield
  }
  return buckets.reverse()
}

/**
 * the pages of a list of visits (oldest first), for the command bar. It is made from the newest visit back, in steps, and
 * can be searched while it is being made; each later change of the list is put in by itself, for the page it is about
 */
export class HistoryIndex {
  private readonly byKey = new Map<string, Page>()
  /** those with a visit that was typed or picked */
  private readonly typed = new Set<Page>()
  /** by host */
  private readonly sites = new Map<string, string>()
  /** by address: the keys of those chosen() was given */
  private readonly keys = new Map<string, string>()
  /** the pages in the order they are looked at (sort); null: to be made again */
  private order: readonly Page[] | null = null
  private changes = 0
  /** the visits before this place in the list are not in the index yet */
  private left: number

  private readonly visits: readonly Visit[]
  private readonly made: number

  constructor(visits: readonly Visit[], now: number) {
    this.visits = visits
    this.made = now
    this.left = visits.length
  }

  *build(): Steps<void> {
    while (this.left > 0) {
      const v = this.visits[--this.left]
      this.add(v, false)
      if (this.left % A_STEP === 0 || isLong(v)) yield
    }
  }

  /**
   * the pages the person chose: those with a visit that was typed or picked in the command bar, and those of the addresses
   * given (chosenAddresses). Of what a page does by itself, the address its tab is at counts, while the tab is open. Out of
   * time: those found so far
   */
  *chosen(urls: readonly string[]): Steps<ReadonlySet<Page>> {
    const pages = new Set<Page>()
    const typed = this.typed.values()
    let t = typed.next()
    for (let n = 0; !t.done || n < urls.length; n++) {
      looked[ITEMS]++
      if (!t.done) {
        pages.add(t.value)
        t = typed.next()
      }
      if (n < urls.length) {
        let key = this.keys.get(urls[n])
        if (key === undefined) {
          looked[CHARS] += Math.min(lengthOf(urls[n]), TOLD_BY)
          this.keys.set(urls[n], (key = urlKey(pageKey(urls[n]))))
        }
        const p = this.byKey.get(key)
        if (p) pages.add(p)
      }
      if ((n % (2 * A_STEP) === 2 * A_STEP - 1 || (n < urls.length && isLong({ url: urls[n] }))) && (yield)) break
    }
    return pages
  }

  /**
   * all pages in the order a search looks at them: the SITE_TURN pages of each site that weigh most, then the next of each,
   * and so on; in each of these turns by weight, which is from how many days and how recently they were visited, however
   * often on one day (weights less than a tenth apart in any order). Nothing is compared page by page: that would take
   * long in one go
   */
  *sort(): Steps<readonly Page[]> {
    if (this.order) return this.order
    // (a page that comes while this goes on is in the next order)
    const before = this.changes
    const order: Page[] = []
    let n = 0
    // (counted anew in each sort: two can go on at the same time)
    const met = new Map<string, number>()
    const turns: Page[][] = []
    for (const bucket of yield* byWeight(this.byKey.values()))
      for (const p of bucket) {
        looked[ITEMS]++
        const own = met.get(p.site) ?? 0
        met.set(p.site, own + 1)
        ;(turns[Math.floor(own / SITE_TURN)] ??= []).push(p)
        if (++n % (4 * A_STEP) === 0) yield
      }
    for (const turn of turns)
      for (const p of turn) {
        looked[ITEMS]++
        order.push(p)
        if (++n % (4 * A_STEP) === 0) yield
      }
    if (before === this.changes) this.order = order
    return order
  }

  /** what a weight is times this at a later time */
  since(now: number): number {
    return Math.pow(2, (this.made - now) / HALF_LIFE_MS)
  }

  /** a visit was put at the end of the list */
  added(v: Visit): void {
    this.add(v, true)
  }

  /** the visit at a place of the list is changed by `change` */
  changed(at: number, v: Visit, change: () => void): void {
    const known = at >= this.left
    if (known) this.drop(v)
    change()
    if (known) this.add(v, true)
  }

  /** the oldest visits were taken off the list */
  trimmed(gone: readonly Visit[]): void {
    for (const v of gone.slice(this.left)) this.drop(v)
    this.left = Math.max(0, this.left - gone.length)
  }

  /** a visit of a page comes (1) or goes (-1) */
  private count(p: Page, v: Visit, by: 1 | -1): void {
    const day = Math.floor(v.visitedAt / DAY)
    const known = p.days.findLast((x) => x.day === day)
    const d = known ?? { day, visits: 0, typed: 0 }
    if (!known) p.days.push(d)
    const worth = (): number => (d.typed ? TYPED_COUNTS : d.visits ? 1 : 0)
    const before = worth()
    d.visits += by
    if (v.typed) d.typed += by
    const age = Math.min(DAY, (day + 0.5) * DAY - this.made)
    p.weight = Math.max(0, p.weight + (worth() - before) * Math.pow(2, age / HALF_LIFE_MS))
    if (!d.visits) p.days.splice(p.days.indexOf(d), 1)
    p.visits += by
    if (!v.typed) return
    p.typed += by
    if (p.typed) this.typed.add(p)
    else this.typed.delete(p)
  }

  private toSort(): void {
    this.order = null
    this.changes++
  }

  private add(v: Visit, live: boolean): void {
    this.toSort()
    const key = urlKey(pageKey(v.url))
    const named = typeof v.title === 'string' ? v.title : ''
    let p = this.byKey.get(key)
    if (!p) {
      const text = pageText(v.url, named)
      let site = this.sites.get(text.host)
      if (site === undefined) this.sites.set(text.host, (site = siteOf(text.host)))
      p = { key, site, url: v.url, title: named, visitedAt: v.visitedAt, visits: 0, typed: 0, days: [], weight: 0, text }
      this.byKey.set(key, p)
    } else {
      const { url, title } = p
      const newest = live && v.visitedAt >= p.visitedAt
      if (newest) {
        p.url = v.url
        p.visitedAt = v.visitedAt
      }
      p.title = newest ? named || title : title || named
      if (p.url !== url || p.title !== title) p.text = pageText(p.url, p.title)
    }
    this.count(p, v, 1)
  }

  /** (the page keeps the title and time of its newest visit when that is the one that goes and it has others) */
  private drop(v: Visit): void {
    const p = this.byKey.get(urlKey(pageKey(v.url)))
    if (!p) return
    this.toSort()
    this.count(p, v, -1)
    if (!p.visits) this.byKey.delete(p.key)
  }
}

/** 0 to 500: a visit today about 140, one a day for a month about 390, one two years ago 0 */
const recency = (weight: number): number => Math.min(500, 60 * Math.log2(1 + 4 * weight))

interface Hit {
  page: Pick<Page, 'key' | 'site' | 'url' | 'title' | 'visitedAt' | 'visits'>
  profileId: string
  match: Match
  score: number
}
const better = (a: Hit, b: Hit): number => b.score - a.score || b.page.visitedAt - a.page.visitedAt || (a.page.url < b.page.url ? -1 : 1)

/** the best `most` of what is added */
class Best {
  private hits: Hit[] = []
  /** what scores less is not among them */
  private least = -Infinity
  private readonly most: number
  constructor(most: number) {
    this.most = most
  }

  takes(score: number): boolean {
    return score >= this.least
  }
  add(h: Hit): void {
    if (!this.takes(h.score)) return
    this.hits.push(h)
    if (this.hits.length >= 4 * this.most) this.sorted()
  }
  sorted(): readonly Hit[] {
    this.hits = this.hits.sort(better).slice(0, this.most)
    if (this.hits.length === this.most) this.least = this.hits[this.most - 1].score
    return this.hits
  }
}

/** the pages that match: the best SITE_ROWS of each site, then the best of the others */
class Matches {
  private readonly firsts = new Map<string, Hit[]>()
  private readonly rest: Best
  private readonly most: number
  constructor(most: number) {
    this.most = most
    this.rest = new Best(most)
  }

  takes(site: string, score: number): boolean {
    const own = this.firsts.get(site)
    return !own || own.length < SITE_ROWS || score >= own[SITE_ROWS - 1].score || this.rest.takes(score)
  }
  add(site: string, h: Hit): void {
    const own = this.firsts.get(site)
    if (!own) return void this.firsts.set(site, [h])
    // (a page is among them once, also when two profiles have it or it is there as a start page again)
    const same = own.findIndex((x) => x.page.key === h.page.key)
    if (same >= 0) {
      if (better(h, own[same]) < 0) own[same] = h
    } else own.push(h)
    own.sort(better)
    if (own.length > SITE_ROWS) this.rest.add(own.pop()!)
  }
  *sorted(): Steps<readonly Hit[]> {
    const first = new Best(this.most)
    let n = 0
    for (const own of this.firsts.values()) {
      looked[ITEMS]++
      for (const h of own) first.add(h)
      if (++n % (4 * A_STEP) === 0) yield
    }
    return [...first.sorted(), ...this.rest.sorted()]
  }
}

/** a page the person chose has this much more: of two pages with the words in like places it comes first (recency gives 500 at most) */
const CHOSEN = 501
/** more than places in a page, recency and CHOSEN give together: a better class of match comes first */
const CLASS = 2000

/** goes over lists of pages, some of each in turn, until the time is out */
function* inTurns(lists: ReadonlyArray<readonly Page[]>, look: (page: Page, list: number) => void): Steps<void> {
  const last = Math.max(0, ...lists.map((l) => l.length))
  for (let from = 0; from < last; from += A_STEP)
    for (let l = 0; l < lists.length; l++) {
      for (let i = from; i < Math.min(from + A_STEP, lists[l].length); i++) {
        looked[ITEMS]++
        look(lists[l][i], l)
        if (isLong(lists[l][i]) && (yield)) return
      }
      if (yield) return
    }
}

/**
 * the best `limit` pages. Those the person chose (HistoryIndex.chosen; own: the addresses besides the typed ones) are
 * looked at first, those that weigh most first, for about CHOSEN_MS; then the others until the time is out. A page of two
 * profiles is there once, and past SITE_ROWS a site's pages come after those of the others. For one word that is in the host
 * of a site, the start page of the site comes before the first of its pages, also when only its other pages were visited
 * (visitCount 0 then)
 */
export function* rankSteps(lists: ReadonlyArray<{ profileId: string; index: HistoryIndex }>, query: string, limit: number, now: number, own: readonly string[] = []): Steps<HistoryEntry[]> {
  const words = queryWords(query)
  if (!words.length) return []
  const piece = pieceOf(query)
  // (a page can be among them once for each list and once as a start page)
  const most = (limit + 1) * (lists.length + 1)
  const exact = new Matches(most)
  const loose = new Matches(most)
  let any = false
  /** by host: the best page of each site whose host has the word */
  const roots = new Map<string, { hit: Hit; site: string; itself?: Page }>()
  const look = (page: Page, profileId: string, since: number, chosen: boolean, looseToo: boolean): void => {
    if (!page.visits) return
    let match = exactMatch(words, page.text) ?? pieceMatch(piece, words, page.text)
    const best = match ? exact : loose
    if (match) any = true
    // (loose ones are for when there is no other)
    else if (!any && looseToo) match = looseMatch(words, page.text)
    if (!match) return
    const score = match.kind * CLASS + match.points + recency(page.weight * since) + (chosen ? CHOSEN : 0)
    if (best.takes(page.site, score)) best.add(page.site, { page, profileId, match, score })
    const { host, suffix, address } = page.text
    if (words.length > 1 || !(host.startsWith(words[0]) || host.slice(0, suffix).includes(words[0])) || !/^https?:/i.test(page.url)) return
    const root = roots.get(host)
    const itself = address === host || address === host + '/' ? page : undefined
    if (!root) roots.set(host, { hit: { page, profileId, match, score }, site: page.site, itself })
    else {
      root.itself ??= itself
      if (score > root.hit.score) root.hit = { page, profileId, match, score }
    }
  }
  const since = lists.map(({ index }) => index.since(now))
  function* chosenOnes(): Steps<Array<ReadonlySet<Page>>> {
    const found: Array<ReadonlySet<Page>> = []
    for (const { index } of lists) found.push(yield* within(index.chosen(own), CHOSEN_MS / 2 / lists.length))
    const inOrder: Page[][] = []
    for (const pages of found) inOrder.push((yield* byWeight(pages)).flat())
    yield* inTurns(inOrder, (page, l) => look(page, lists[l].profileId, since[l], true, true))
    return found
  }
  const chosen = yield* within(chosenOnes(), CHOSEN_MS)
  const orders: Array<readonly Page[]> = []
  for (const { index } of lists) orders.push(yield* index.sort())
  const others = lists.map(() => 0)
  yield* inTurns(orders, (page, l) => {
    if (!chosen[l].has(page)) look(page, lists[l].profileId, since[l], false, others[l]++ < LOOSE_NEWEST)
  })
  let n = 0
  for (const { hit, site, itself } of roots.values()) {
    looked[ITEMS]++
    if (++n % (4 * A_STEP) === 0) yield
    const score = hit.score + 0.5
    if (!exact.takes(site, score)) continue
    const url = itself?.url ?? /^https?:\/\/[^/?#]+/i.exec(hit.page.url)?.[0].replace(/\/\/[^/]*@/, '//').concat('/')
    if (url) exact.add(site, { ...hit, page: itself ?? { key: pageKey(url), site, url, title: '', visitedAt: hit.page.visitedAt, visits: 0 }, score })
  }
  const seen = new Set<string>()
  const rows: HistoryEntry[] = []
  for (const { page, profileId, match } of yield* (any ? exact : loose).sorted()) {
    if (seen.has(page.key)) continue
    seen.add(page.key)
    rows.push({ url: page.url, title: page.title, visitedAt: page.visitedAt, visitCount: page.visits, profileId, site: page.site, ...(isLoose(match) ? { loose: true } : {}) })
    if (rows.length >= limit) break
  }
  return rows
}

interface Known {
  title: string
  text: PageText
  /** searchSteps: the words this page was last looked at for, and whether it has them */
  asked?: readonly string[]
  found: boolean
}
/** what the visits are matched by on the History page, made once for each title an address has had, and kept from one search to the next */
export class PageTexts {
  private readonly byUrl = new Map<string, Known>()
  private readonly otherTitles = new Map<string, Known>()

  of({ url, title }: Visit): Known {
    const own = urlKey(url)
    const first = this.byUrl.get(own)
    if (first && first.title === title) return first
    const key = first ? `${own}\n${title}` : own
    const known = first && this.otherTitles.get(key)
    if (known) return known
    const made: Known = { title, text: pageText(url, title), found: false }
    ;(first ? this.otherTitles : this.byUrl).set(key, made)
    return made
  }
}

/**
 * the visits whose title or address has a query in one piece as typed, or each word of it, newest first; when there are
 * none, those that match loosely. Out of time: those found so far
 */
export function* searchSteps(lists: ReadonlyArray<{ profileId: string; visits: readonly Visit[] }>, query: string, limit: number, dedupe: boolean, texts: PageTexts): Steps<HistoryEntry[]> {
  if (!query.trim()) return yield* visitSteps(lists, () => true, limit, dedupe)
  const words = queryWords(query)
  const piece = pieceOf(query)
  // (a page visited many times is looked at once)
  const exact = (v: Visit): boolean => {
    const k = texts.of(v)
    if (k.asked !== words) {
      k.asked = words
      k.found = exactMatch(words, k.text) !== null || hasPiece(piece, k.text)
    }
    return k.found
  }
  const rows = yield* visitSteps(lists, exact, limit, dedupe)
  if (rows.length || (yield)) return rows
  return yield* visitSteps(lists, (v, age) => age < LOOSE_NEWEST && looseMatch(words, texts.of(v).text) !== null, limit, dedupe)
}
