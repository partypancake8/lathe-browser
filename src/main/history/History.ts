// Browsing history: every committed main-frame navigation per profile, in userData/history/<profileId>.json
// (a JSON array of visits, newest last, capped at 50k, written with debounced atomic writes). Beside it there can be
// <profileId>.json.tmp, of a write that was cut short, and <profileId>.json.corrupt-<time>, a copy of a file that did not
// parse: a clear takes them too (clear).
// Private windows and swyr:// pages are never recorded.
import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { pageKey } from '@shared/pageMatch'
import { PAGE_SEARCH_MS, SEARCH_MS, Turns } from '@shared/steps'
import type { HistoryEntry } from '@shared/types'
import { TIME_MAX, type Visit } from './query'
import { HistoryIndex, PageTexts, rankSteps, searchSteps } from './rank'
import { inPageStep, newInPageRun, type InPageRun } from './inPage'
import { profileOf } from '../profiles/Profiles'
import { onQuitCleanup } from '../util/QuitCleanup'

export const HISTORY_LIMIT = 50000
const WRITE_DELAY_MS = 800
/** an in-page entry that was only replaced is written at the latest this long after */
const IN_PAGE_WRITE_MS = 10_000
/** what the searches of the command bar and the History page keep of a history is let go this long after the last one */
const INDEX_KEPT_MS = 60_000
/** a search of the command bar waits this long for an index being made, then goes over the pages that are in it */
const INDEX_WAIT_MS = 250
/** a typed address, or a page picked in the command bar, counts for a navigation to it that starts within this time */
const TYPED_MS = 30_000

const RECORDABLE = /^(https?|file):/i

/** a private window's profile id (profiles/Profiles.ts makes them "private_<id>"): its history never reaches disk */
export const isPrivateProfileId = (id: string): boolean => id.startsWith('private_')

/** a time range of visits: from inclusive, to exclusive (ms since 1970); either end may be left open */
export interface VisitRange {
  from?: number
  to?: number
}
const inRange = (v: Visit, r: VisitRange): boolean => (r.from === undefined || v.visitedAt >= r.from) && (r.to === undefined || v.visitedAt < r.to)

/** a title of the history file that is a list has at most this many levels of lists in it, and items in all of them; else it is none */
const TITLE_LEVELS = 64
const TITLE_ITEMS = 10_000
/**
 * the text for a title of the history file, which can be any JSON value: of a finite number (but 0) and of a list what the
 * History page would show for it, that is the texts and numbers in the list and in lists within it, one after the other.
 * For what it could not show (a list with an object in it, another object) or shows nothing for, none
 */
const titleText = (title: unknown): string => {
  if (typeof title === 'string') return title
  if (typeof title === 'number') return title && Number.isFinite(title) ? String(title) : ''
  if (!Array.isArray(title)) return ''
  let text = ''
  let items = 0
  /** the lists being gone through, each an item of the one before it */
  const open: Array<Iterator<unknown>> = [title.values()]
  while (open.length) {
    const next = open[open.length - 1].next()
    if (next.done) {
      open.pop()
      continue
    }
    if (++items > TITLE_ITEMS) return ''
    const item = next.value
    if (typeof item === 'string' || typeof item === 'number') text += String(item)
    else if (Array.isArray(item)) {
      if (open.length === TITLE_LEVELS) return ''
      open.push(item.values())
    } else if (typeof item === 'object' && item !== null) return ''
  }
  return text
}
/**
 * a visit of the history file as the searches and the History page need it: a title that has no text becomes none, and a
 * time that is no date becomes 1970. The visit is kept, for its address
 */
const wellFormed = (v: Visit): Visit => {
  const dated = Math.abs(v.visitedAt) <= TIME_MAX
  return typeof v.title === 'string' && dated ? v : { ...v, title: titleText(v.title), visitedAt: dated ? v.visitedAt : 0 }
}

const siteHost = (url: string): string => /^[a-z]+:\/\/(?:[^/?#]*@)?(?:www\.)?([^/?#]*)/i.exec(url)?.[1].toLowerCase() ?? ''

/** the files of the history folder: a profile's own, what a write that was cut short left, and the copies of one that did not parse */
const STORE_FILE = /^(.+)\.json(?:\.tmp|\.corrupt-\d+)?$/
/** those of a private window's profile, which this version makes none of */
const PRIVATE_FILE = /^private_[A-Za-z0-9_-]+\.json(?:\.tmp|\.corrupt-\d+)?$/

/** an address typed, or a page picked in the command bar, that is about to be opened */
interface Typed {
  url: string
  at: number
  clears: number
}

export class History {
  private readonly lists = new Map<string, Visit[]>()
  private readonly dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  /** the write of in-page entries that were only replaced (recordInPage) */
  private slowTimer: NodeJS.Timeout | null = null
  /** profiles whose history file exists but could not be read: kept in memory only, the file is never overwritten */
  private readonly unreadable = new Set<string>()
  /** the pages of a list for the command bar's search, begun with the first text typed (never for an empty one) */
  private readonly indexes = new Map<string, { index: HistoryIndex; of: Visit[]; ready: Promise<unknown> }>()
  private texts = new PageTexts()
  private searchTimer: NodeJS.Timeout | null = null
  /** searches and the making of an index share the main thread with the windows: one short slice, then what else waits */
  private readonly turns = new Turns((fn) => void setImmediate(fn))
  /** how many times visits were removed: a search that was under way then starts over */
  private removals = 0
  /** the indexes being put in order (inOrder) */
  private readonly sorting = new Map<HistoryIndex, Promise<unknown>>()
  /** the last question of each asker (a History page, a command bar), while it is being answered */
  private readonly asked = new Map<string, object>()
  /** the last address typed or picked per profile, until its visit is recorded */
  private readonly typed = new Map<string, Typed>()
  /** how often the history was cleared: what was typed before is not marked after */
  private clears = 0
  readonly dir: string

  constructor(dir = path.join(app.getPath('userData'), 'history')) {
    this.dir = dir
    this.removePrivate()
    // written when the quit starts and again once the windows have closed (a title that arrived meanwhile), also when
    // the quit watchdog ends the process
    app.on('before-quit', () => this.flush())
    onQuitCleanup('history', () => this.flush())
  }

  private file(profileId: string): string {
    return path.join(this.dir, `${profileId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`)
  }

  /**
   * a profile's visits, read from its file once. A file that does not parse is kept as <file>.corrupt-<time> before
   * anything is written over it; a file that exists but cannot be read is never written over (the visits of this run
   * stay in memory), but by a clear of all time. Entries without an address or a time are left out, and the file is written
   * again without them a moment later.
   */
  private list(profileId: string): Visit[] {
    const known = this.lists.get(profileId)
    if (known) return known
    const file = this.file(profileId)
    let l: Visit[] = []
    let dropped = false
    let text: string | null = null
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[swyr] history file could not be read; it is left as it is', err instanceof Error ? err.message : err)
        this.unreadable.add(profileId)
      }
    }
    if (text !== null) {
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        raw = undefined
      }
      if (Array.isArray(raw)) {
        l = raw.filter((v) => v && typeof v.url === 'string' && typeof v.visitedAt === 'number').map(wellFormed)
        dropped = l.length < raw.length
      } else {
        try {
          fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`)
          console.error('[swyr] history file did not parse; kept as .corrupt')
        } catch (err) {
          console.error('[swyr] history file did not parse and could not be kept; it is left as it is', err instanceof Error ? err.message : err)
          this.unreadable.add(profileId)
        }
      }
    }
    this.lists.set(profileId, l)
    if (dropped) this.touch(profileId)
    return l
  }

  /**
   * the lists a window of a profile offers: that profile's, and those left by profiles that are gone (an import replaced
   * them), which count as this one's, as their closed tabs do. existing: the ids of the profiles there are
   */
  listsFor(profileId: string, existing: readonly string[]): string[] {
    const taken = new Set([profileId, ...existing].map((id) => this.file(id)))
    return [profileId, ...this.knownProfiles().filter((id) => !taken.has(this.file(id)))]
  }

  private ids(profiles?: string | readonly string[]): readonly string[] {
    return profiles === undefined ? this.knownProfiles() : typeof profiles === 'string' ? [profiles] : profiles
  }

  private knownProfiles(): string[] {
    const ids = new Set(this.lists.keys())
    try {
      for (const f of fs.readdirSync(this.dir)) {
        const id = STORE_FILE.exec(f)?.[1]
        if (id && !isPrivateProfileId(id)) ids.add(id)
      }
    } catch {
      /* no history yet */
    }
    return [...ids]
  }

  /** an address was typed, or a page picked in the command bar, and is about to be opened: the visit it leads to is marked (watch) */
  noteTyped(profileId: string, url: string): void {
    if (!isPrivateProfileId(profileId) && RECORDABLE.test(url) && URL.canParse(url)) this.typed.set(profileId, { url: new URL(url).href, at: Date.now(), clears: this.clears })
  }

  /** the note a navigation that starts at this address is the one to, if any */
  private noteFor(profileId: string, url: string): Typed | null {
    const t = this.typed.get(profileId)
    return t && Date.now() - t.at <= TYPED_MS && pageKey(t.url) === pageKey(url) ? t : null
  }

  /** the navigation of a note is over, wherever it led: no later one is marked for it */
  private noteOver(note: Typed): void {
    for (const [id, t] of this.typed) if (t === note) this.typed.delete(id)
  }

  /** record a committed main-frame navigation; returns false when it is not recordable. typed: see Visit */
  record(profileId: string, url: string, title: string, inPage = false, typed = false): boolean {
    if (!RECORDABLE.test(url)) return false
    const l = this.list(profileId)
    const last = l[l.length - 1]
    const now = Date.now()
    const index = this.indexes.get(profileId)?.index
    // a reload or an in-page hop to the same URL a moment later is the same visit
    if (last && last.url === url && (inPage || now - last.visitedAt < 1500)) {
      const again = (): void => {
        if (title) last.title = title
        last.visitedAt = now
        if (typed) last.typed = true
      }
      if (index) index.changed(l.length - 1, last, again)
      else again()
    } else this.push(profileId, l, { url, title, visitedAt: now, ...(typed ? { typed: true } : {}) })
    this.touch(profileId)
    return true
  }

  private push(profileId: string, l: Visit[], visit: Visit): void {
    const index = this.indexes.get(profileId)?.index
    l.push(visit)
    index?.added(visit)
    if (l.length <= HISTORY_LIMIT) return
    const gone = l.splice(0, l.length - HISTORY_LIMIT)
    index?.trimmed(gone)
  }

  /**
   * an in-page address change of a document (pushState, replaceState, a new #hash): a run of them leaves one entry,
   * replaced as the address moves on (history/inPage.ts), so a page that changes its address all the time cannot
   * flood the history or keep its file being rewritten with new entries
   */
  recordInPage(profileId: string, url: string, title: string, run: InPageRun): boolean {
    if (!RECORDABLE.test(url)) return false
    const l = this.list(profileId)
    const now = Date.now()
    const prev = run.last
    // the entry the run made, if it is still among the newest (cleared or trimmed meanwhile: a new one)
    let at = -1
    if (prev) for (let i = l.length - 1; i >= Math.max(0, l.length - 200); i--) if (l[i] === prev) at = i
    if (at < 0) run.last = null
    const step = inPageStep(run, url, now)
    const index = this.indexes.get(profileId)?.index
    if (step === 'replace' && run.last) {
      const entry = run.last
      const replace = (): void => {
        entry.url = url
        if (title) entry.title = title
        entry.visitedAt = now
      }
      if (index) index.changed(at, entry, replace)
      else replace()
      // written with the next write, or within IN_PAGE_WRITE_MS: a replaced entry does not rewrite the file each time
      this.dirty.add(profileId)
      if (!this.timer && !this.slowTimer) this.slowTimer = setTimeout(() => this.flush(), IN_PAGE_WRITE_MS)
      return true
    }
    const last = l[l.length - 1]
    // the same address again a moment later is the same visit
    if (last && last.url === url) {
      const again = (): void => {
        if (title) last.title = title
        last.visitedAt = now
      }
      if (index) index.changed(l.length - 1, last, again)
      else again()
      // that entry is not one this run made (a full load, another tab): the run's next change does not replace it
      run.last = null
    } else {
      const visit = { url, title, visitedAt: now }
      this.push(profileId, l, visit)
      run.last = visit
    }
    this.touch(profileId)
    return true
  }

  /** a deleted profile: its visits and its history files go */
  forgetProfile(profileId: string): void {
    this.lists.delete(profileId)
    this.removed()
    this.typed.delete(profileId)
    this.dirty.delete(profileId)
    this.unreadable.delete(profileId)
    try {
      fs.rmSync(this.file(profileId), { force: true })
    } catch (err) {
      console.error('[swyr] history file of a deleted profile could not be removed', err instanceof Error ? err.message : err)
    }
    this.removeBeside(profileId, true)
  }

  /** the files of the history folder with these names go (of a link the link itself). Returns how many could not be removed */
  private removeFiles(which: (name: string) => boolean): number {
    let failed = 0
    let files: string[]
    try {
      files = fs.readdirSync(this.dir)
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1
    }
    for (const f of files) {
      if (!which(f)) continue
      try {
        fs.rmSync(path.join(this.dir, f), { force: true })
      } catch (err) {
        failed++
        console.error('[swyr] a file of the history could not be removed', err instanceof Error ? err.message : err)
      }
    }
    return failed
  }

  /** a private profile's history files left by an older version go: private windows keep no history */
  private removePrivate(): number {
    return this.removeFiles((f) => PRIVATE_FILE.test(f))
  }

  /**
   * removes what is beside a profile's history file: what a write that was cut short left and, with damaged, the copies of
   * a file that did not parse. Returns how many could not be removed
   */
  private removeBeside(profileId: string, damaged: boolean): number {
    const name = path.basename(this.file(profileId))
    return this.removeFiles((f) => f !== name && STORE_FILE.exec(f)?.[1] === name.slice(0, -5) && (damaged || f.endsWith('.tmp')))
  }

  /** the title arrived after the navigation: put it on the newest visit of that URL */
  title(profileId: string, url: string, title: string): void {
    if (!title) return
    const l = this.list(profileId)
    for (let i = l.length - 1; i >= Math.max(0, l.length - 20); i--) {
      if (l[i].url === url) {
        if (l[i].title !== title) {
          const index = this.indexes.get(profileId)?.index
          if (index) index.changed(i, l[i], () => (l[i].title = title))
          else l[i].title = title
          this.touch(profileId)
        }
        return
      }
    }
  }

  /**
   * the visits for what is typed on the History page, newest first (history/rank.ts); past PAGE_SEARCH_MS of work those
   * found so far. asker: a page that wants the answer to its last question only; one before it ends with no rows
   */
  query(opts: { query?: string; limit?: number; profiles?: string | readonly string[]; dedupe?: boolean; asker?: string } = {}): Promise<HistoryEntry[]> {
    if (opts.query) this.keepForSearch()
    return this.lastOf(opts.asker, (wanted) => {
      const lists = this.ids(opts.profiles).map((id) => ({ profileId: id, visits: this.list(id) }))
      return this.turns.run(searchSteps(lists, opts.query ?? '', opts.limit ?? 100, opts.dedupe !== false, this.texts), PAGE_SEARCH_MS, wanted)
    })
  }

  /** the answer of a search; a newer question of the same asker ends it, with no rows */
  private async lastOf(asker: string | undefined, search: (wanted: () => boolean) => Promise<HistoryEntry[] | undefined>): Promise<HistoryEntry[]> {
    const question = {}
    if (asker) this.asked.set(asker, question)
    const wanted = (): boolean => !asker || this.asked.get(asker) === question
    try {
      return await this.unremoved(() => search(wanted))
    } finally {
      if (asker && wanted()) this.asked.delete(asker)
    }
  }

  /** the pages for what is typed in the command bar, best first (history/rank.ts; own: the addresses the person chose besides typed ones); past SEARCH_MS of work the best so far. Nothing typed gives none */
  async suggest(query: string, limit: number, profiles?: string | readonly string[], own: readonly string[] = [], asker?: string): Promise<HistoryEntry[]> {
    if (!query.trim()) return []
    this.keepForSearch()
    return this.lastOf(asker, async (wanted) => {
      const lists = this.ids(profiles).map((id) => ({ profileId: id, ...this.index(id) }))
      let timer: NodeJS.Timeout | undefined
      await Promise.race([Promise.all(lists.map((l) => l.ready)), new Promise((r) => (timer = setTimeout(r, INDEX_WAIT_MS)))])
      clearTimeout(timer)
      // (the order the pages are looked at in, kept until the history changes, is not in the time of the search)
      for (const { index } of lists) await this.inOrder(index)
      return this.turns.run(rankSteps(lists, query, limit, Date.now(), own), SEARCH_MS, wanted)
    })
  }

  /** puts the pages of an index in order. A newer key does not end this: its search waits for the same work */
  private inOrder(index: HistoryIndex): Promise<unknown> {
    let sorting = this.sorting.get(index)
    if (!sorting) {
      const used = (): boolean => [...this.indexes.values()].some((x) => x.index === index)
      sorting = this.turns.run(index.sort(), Infinity, used).finally(() => this.sorting.delete(index))
      this.sorting.set(index, sorting)
    }
    return sorting
  }

  /** the answer of a search during which no visit was removed */
  private async unremoved(search: () => Promise<HistoryEntry[] | undefined>): Promise<HistoryEntry[]> {
    for (;;) {
      const before = this.removals
      const rows = await search()
      if (before === this.removals) return rows ?? []
    }
  }

  private keepForSearch(): void {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.searchTimer = setTimeout(() => this.forgetSearch(), INDEX_KEPT_MS)
    this.searchTimer.unref()
  }

  /** also at once when visits are removed: nothing of them is kept (a search under way fills the texts it began with, not these) */
  private forgetSearch(): void {
    this.indexes.clear()
    this.texts = new PageTexts()
  }

  private removed(): void {
    this.removals++
    this.forgetSearch()
  }

  private index(profileId: string): { index: HistoryIndex; ready: Promise<unknown> } {
    const of = this.list(profileId)
    const known = this.indexes.get(profileId)
    if (known?.of === of) return known
    const index = new HistoryIndex(of, Date.now())
    const ready = this.turns.run(index.build(), Infinity, () => this.indexes.get(profileId)?.index === index)
    this.indexes.set(profileId, { index, of, ready })
    return { index, ready }
  }

  /** the addresses visited in a time range (one profile), newest last */
  urlsInRange(profileId: string, range: VisitRange): string[] {
    return [...new Set(this.list(profileId).filter((v) => inRange(v, range)).map((v) => v.url))]
  }

  /** whether a URL was visited (in any profile, or those named) */
  has(url: string, profiles?: string | readonly string[]): boolean {
    for (const id of this.ids(profiles)) if (this.list(id).some((v) => v.url === url)) return true
    return false
  }

  /** whether any page of an origin (scheme, host and port, as URL.origin gives it) was visited in this profile */
  hasOrigin(origin: string, profileId: string): boolean {
    const under = origin + '/'
    return this.list(profileId).some((v) => v.url.startsWith(under))
  }

  /** a profile's visits, oldest first */
  visits(profileId: string): readonly Visit[] {
    return this.list(profileId)
  }

  /**
   * merge visits imported from another browser. None of the visits already there goes for them: past HISTORY_LIMIT only
   * the newest that fit beside those are taken. Returns how many were added, and how many new ones were left out
   */
  importVisits(profileId: string, visits: Visit[]): { added: number; leftOut: number } {
    if (isPrivateProfileId(profileId)) return { added: 0, leftOut: visits.length }
    const l = this.list(profileId)
    const seen = new Set(l.map((v) => v.url + '\u0000' + v.visitedAt))
    const fresh = visits.filter((v) => !seen.has(v.url + '\u0000' + v.visitedAt))
    const byTime = (a: Visit, b: Visit): number => a.visitedAt - b.visitedAt
    const leftOut = Math.max(0, fresh.length - Math.max(0, HISTORY_LIMIT - l.length))
    const taken = fresh.sort(byTime).slice(leftOut)
    if (!taken.length) return { added: 0, leftOut }
    this.lists.set(profileId, [...l, ...taken].sort(byTime))
    this.indexes.delete(profileId)
    this.touch(profileId)
    this.flush()
    return { added: taken.length, leftOut }
  }

  /**
   * remove every visit (or only those in a time range: from inclusive, to exclusive, ms). What was typed before is not
   * marked after. With no range the file is emptied whatever it holds: entries that were left out when it was read, text
   * that does not parse, or what could not be read. Its damaged copies go then too: nobody can tell what time their visits
   * are from, and what is left of the history of private windows. failed: how many files could not be written or removed
   * or, with a range, could not be read, so that what they have of it is not known
   */
  clear(profiles?: string | readonly string[], range: VisitRange = {}): { removed: number; failed: number } {
    this.typed.clear()
    this.clears++
    const all = range.from === undefined && range.to === undefined
    const ids = this.ids(profiles)
    let removed = 0
    for (const id of ids) {
      const l = this.list(id)
      const kept = l.filter((v) => !inRange(v, range))
      removed += l.length - kept.length
      const whole = all && (this.unreadable.has(id) || fs.existsSync(this.file(id)))
      if (whole) this.unreadable.delete(id)
      if (whole || kept.length !== l.length) {
        this.lists.set(id, kept)
        this.touch(id)
        this.removed()
      }
    }
    this.flush()
    let failed = all ? this.removePrivate() : 0
    for (const id of ids) failed += Number(this.dirty.has(id) || this.unreadable.has(id)) + this.removeBeside(id, all)
    return { removed, failed }
  }

  /** whether a clear of all time would have something to take there: a visit, a file with anything in it, or one beside it */
  holds(profiles?: string | readonly string[]): boolean {
    const ids = this.ids(profiles)
    if (ids.some((id) => this.list(id).length > 0 || this.unreadable.has(id))) return true
    const own = new Set(ids.map((id) => path.basename(this.file(id))))
    try {
      // (an emptied history file is "[]")
      return fs.readdirSync(this.dir).some((f) => (own.has(f) ? fs.statSync(path.join(this.dir, f)).size > 2 : own.has(`${STORE_FILE.exec(f)?.[1]}.json`)))
    } catch {
      return false
    }
  }

  /** remove every visit of one URL (or only those in a time range, such as one day of the history page) */
  remove(url: string, profiles?: string | readonly string[], range: VisitRange = {}): number {
    let n = 0
    for (const id of this.ids(profiles)) {
      const l = this.list(id)
      const kept = l.filter((v) => v.url !== url || !inRange(v, range))
      n += l.length - kept.length
      if (kept.length !== l.length) {
        this.lists.set(id, kept)
        this.touch(id)
        this.removed()
      }
    }
    return n
  }

  private touch(profileId: string): void {
    this.dirty.add(profileId)
    if (this.timer) return
    this.timer = setTimeout(() => this.flush(), WRITE_DELAY_MS)
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.slowTimer) {
      clearTimeout(this.slowTimer)
      this.slowTimer = null
    }
    if (!this.dirty.size) return
    try {
      fs.mkdirSync(this.dir, { recursive: true })
    } catch {
      return
    }
    for (const id of [...this.dirty]) {
      if (this.unreadable.has(id) || isPrivateProfileId(id)) {
        this.dirty.delete(id)
        continue
      }
      const file = this.file(id)
      const tmp = file + '.tmp'
      try {
        fs.writeFileSync(tmp, JSON.stringify(this.lists.get(id) ?? []))
        fs.renameSync(tmp, file)
        this.dirty.delete(id)
      } catch (err) {
        console.error('[swyr] history write failed', err)
      }
    }
  }

  /** record the navigations of a web contents, for the profile that owns its session */
  watch(wc: WebContents): void {
    const profileId = (): string | null => {
      const p = profileOf(wc.session)
      return p && !p.incognito ? p.id : null
    }
    // the in-page changes of the document shown now (a new document starts a new run)
    let run = newInPageRun()
    // the note of the navigation under way when it is the one to an address the person typed or picked, and the host. A page
    // can mark none of its addresses by itself: a navigation counts that starts at the very address noted (pageKey) and was
    // not begun by a page (initiator), and an in-page change is never marked. Where the server sends such a navigation on
    // to another address of the same host, that one is marked: one address for one act of the person. Once the navigation
    // has ended, or the tab is gone, so is the note; one whose navigation never starts counts for TYPED_MS
    let typed: { note: Typed; host: string } | null = null
    const over = (): void => {
      if (typed) this.noteOver(typed.note)
      typed = null
    }
    wc.on('did-start-navigation', (d) => {
      if (!d.isMainFrame) return
      const id = profileId()
      const note = id && !d.initiator ? this.noteFor(id, d.url) : null
      // (to another place in the page shown, by its #: over at once)
      if (d.isSameDocument) {
        if (note) this.noteOver(note)
      } else if (note) typed = { note, host: siteHost(d.url) }
      else over()
    })
    wc.on('destroyed', over)
    // (one that brought no page: a download, no content, stopped)
    wc.on('did-stop-loading', () => {
      if (!wc.isLoadingMainFrame()) over()
    })
    wc.on('did-navigate', (_e, url, code) => {
      run = newInPageRun()
      const id = profileId()
      const mark = typed !== null && typed.host === siteHost(url) && typed.note.clears === this.clears
      over()
      // the title arrives with page-title-updated; getTitle() still names the previous document here
      if (id && code !== 204) this.record(id, url, '', false, mark)
    })
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      const id = profileId()
      if (id && isMainFrame) this.recordInPage(id, url, wc.getTitle(), run)
    })
    wc.on('page-title-updated', (_e, title) => {
      const id = profileId()
      if (id) this.title(id, wc.getURL(), title)
    })
  }
}
