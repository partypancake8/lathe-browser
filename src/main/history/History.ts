// Browsing history: every committed main-frame navigation per profile, in userData/history/<profileId>.json
// (a JSON array of visits, newest last, capped at 50k, written with debounced atomic writes).
// Private windows and swyr:// pages are never recorded.
import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { HistoryEntry } from '@shared/types'
import { queryVisits, type Visit } from './query'
import { inPageStep, newInPageRun, type InPageRun } from './inPage'
import { profileOf } from '../profiles/Profiles'
import { onQuitCleanup } from '../util/QuitCleanup'

export const HISTORY_LIMIT = 50000
const WRITE_DELAY_MS = 800
/** an in-page entry that was only replaced is written at the latest this long after */
const IN_PAGE_WRITE_MS = 10_000


const RECORDABLE = /^(https?|file):/i

/** a private window's profile id (profiles/Profiles.ts makes them "private_<id>"): its history never reaches disk */
export const isPrivateProfileId = (id: string): boolean => id.startsWith('private_')

/** a time range of visits: from inclusive, to exclusive (ms since 1970); either end may be left open */
export interface VisitRange {
  from?: number
  to?: number
}
const inRange = (v: Visit, r: VisitRange): boolean => (r.from === undefined || v.visitedAt >= r.from) && (r.to === undefined || v.visitedAt < r.to)

export class History {
  private readonly lists = new Map<string, Visit[]>()
  private readonly dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  /** the write of in-page entries that were only replaced (recordInPage) */
  private slowTimer: NodeJS.Timeout | null = null
  /** profiles whose history file exists but could not be read: kept in memory only, the file is never overwritten */
  private readonly unreadable = new Set<string>()
  readonly dir: string

  constructor(dir = path.join(app.getPath('userData'), 'history')) {
    this.dir = dir
    // a private profile's history file left by an older version goes: private windows keep no history
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.json') && isPrivateProfileId(f)) fs.rmSync(path.join(dir, f), { force: true })
    } catch {
      /* no history yet */
    }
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
   * stay in memory).
   */
  private list(profileId: string): Visit[] {
    const known = this.lists.get(profileId)
    if (known) return known
    const file = this.file(profileId)
    let l: Visit[] = []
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
      if (Array.isArray(raw)) l = raw.filter((v) => v && typeof v.url === 'string' && typeof v.visitedAt === 'number')
      else {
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
      for (const f of fs.readdirSync(this.dir)) if (f.endsWith('.json') && !isPrivateProfileId(f)) ids.add(f.slice(0, -5))
    } catch {
      /* no history yet */
    }
    return [...ids]
  }

  /** record a committed main-frame navigation; returns false when it is not recordable */
  record(profileId: string, url: string, title: string, inPage = false): boolean {
    if (!RECORDABLE.test(url)) return false
    const l = this.list(profileId)
    const last = l[l.length - 1]
    const now = Date.now()
    // a reload or an in-page hop to the same URL a moment later is the same visit
    if (last && last.url === url && (inPage || now - last.visitedAt < 1500)) {
      if (title) last.title = title
      last.visitedAt = now
    } else {
      l.push({ url, title, visitedAt: now })
      if (l.length > HISTORY_LIMIT) l.splice(0, l.length - HISTORY_LIMIT)
    }
    this.touch(profileId)
    return true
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
    if (step === 'replace' && run.last) {
      run.last.url = url
      if (title) run.last.title = title
      run.last.visitedAt = now
      // written with the next write, or within IN_PAGE_WRITE_MS: a replaced entry does not rewrite the file each time
      this.dirty.add(profileId)
      if (!this.timer && !this.slowTimer) this.slowTimer = setTimeout(() => this.flush(), IN_PAGE_WRITE_MS)
      return true
    }
    const last = l[l.length - 1]
    // the same address again a moment later is the same visit
    if (last && last.url === url) {
      if (title) last.title = title
      last.visitedAt = now
      // that entry is not one this run made (a full load, another tab): the run's next change does not replace it
      run.last = null
    } else {
      const visit = { url, title, visitedAt: now }
      l.push(visit)
      if (l.length > HISTORY_LIMIT) l.splice(0, l.length - HISTORY_LIMIT)
      run.last = visit
    }
    this.touch(profileId)
    return true
  }

  /** a deleted profile: its visits and its history file go */
  forgetProfile(profileId: string): void {
    this.lists.delete(profileId)
    this.dirty.delete(profileId)
    this.unreadable.delete(profileId)
    try {
      fs.rmSync(this.file(profileId), { force: true })
    } catch (err) {
      console.error('[swyr] history file of a deleted profile could not be removed', err instanceof Error ? err.message : err)
    }
  }

  /** the title arrived after the navigation: put it on the newest visit of that URL */
  title(profileId: string, url: string, title: string): void {
    if (!title) return
    const l = this.list(profileId)
    for (let i = l.length - 1; i >= Math.max(0, l.length - 20); i--) {
      if (l[i].url === url) {
        if (l[i].title !== title) {
          l[i].title = title
          this.touch(profileId)
        }
        return
      }
    }
  }

  query(opts: { query?: string; limit?: number; profiles?: string | readonly string[]; dedupe?: boolean } = {}): HistoryEntry[] {
    return queryVisits(
      this.ids(opts.profiles).map((id) => ({ profileId: id, visits: this.list(id) })),
      opts.query ?? '',
      opts.limit ?? 100,
      opts.dedupe !== false
    )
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
    this.touch(profileId)
    this.flush()
    return { added: taken.length, leftOut }
  }

  /** remove every visit (or only those in a time range: from inclusive, to exclusive, ms) */
  clear(profiles?: string | readonly string[], range: VisitRange = {}): number {
    let n = 0
    for (const id of this.ids(profiles)) {
      const l = this.list(id)
      const kept = l.filter((v) => !inRange(v, range))
      n += l.length - kept.length
      if (kept.length !== l.length) {
        this.lists.set(id, kept)
        this.touch(id)
      }
    }
    this.flush()
    return n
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
    wc.on('did-navigate', (_e, url, code) => {
      run = newInPageRun()
      const id = profileId()
      // the title arrives with page-title-updated; getTitle() still names the previous document here
      if (id && code !== 204) this.record(id, url, '')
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
