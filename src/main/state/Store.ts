// Single JSON document at userData/state.json with debounced atomic writes.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { SCHEMA_VERSION, type ArchiveEntry, type Item, type PersistedState, type Profile, type Space } from '@shared/types'
import { defaultSettings, defaultState, makeSpace } from './defaults'
import { migrateSpaceIcon } from './migrateIcons'
import { rehomeOrphans, repairSections } from '@shared/ops'
import { SECRET_NAMES, adoptLegacySecrets, secrets, type SecretName } from '../secrets/Secrets'
import { isCodeUrl } from '../security/urlPolicy'
import { PRIVATE_PARTITION, purgePrivateEntries, redactPrivateText, withoutPrivateEntries } from './privateEntries'

/** secrets never reach state.json, even if a bug puts one into the state */
const SECRET_KEYS = new Set<string>(SECRET_NAMES)
const withoutSecrets = (key: string, value: unknown): unknown => (SECRET_KEYS.has(key) ? undefined : value)

type Listener = (state: PersistedState) => void

const WRITE_DELAY_MS = 250
/** a steady stream of changes is written at the latest this long after the first change not yet on disk */
const MAX_WRITE_DELAY_MS = 2000
/** a failed write is tried again after this long, doubling up to RETRY_MAX_MS */
const RETRY_FIRST_MS = 500
const RETRY_MAX_MS = 30000
/** the address schemes a saved bookmark may have */
const BOOKMARK_SCHEMES = /^(https?|ftp|file):/i
const ARCHIVE_LIMIT = 2000
/** how many copies of damaged state files are kept (the newest) */
const CORRUPT_KEEP = 5
/** the storage partition a regular profile's session may have: on disk, in a folder of its own */
const PARTITION = /^persist:[A-Za-z0-9_-]{1,120}$/

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const strOr = (v: unknown, d: string): string => (typeof v === 'string' ? v : d)
const numOr = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/** a saved profile, its missing fields filled in; null when it has no id */
function cleanProfile(v: unknown, now: number): Profile | null {
  if (!isObj(v) || !isId(v.id)) return null
  // an empty or missing partition is the profile's own default (as Profiles.ts partitionFor reads it), and so is one no
  // version of swyr ever wrote: the engine would keep such a profile's sign-ins in memory only, or under any name the
  // file gives. A private window's form stays, so its entries are still known and taken out
  const given = strOr(v.partition, '')
  const partition = PARTITION.test(given) || PRIVATE_PARTITION.test(given) ? given : `persist:profile-${v.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`
  return { ...(v as unknown as Profile), name: strOr(v.name, 'Personal'), partition, createdAt: numOr(v.createdAt, now) }
}

/** a saved space, its missing fields filled in; null when it has no id or profile */
function cleanSpace(v: unknown, index: number): Space | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.profileId)) return null
  const fallback = makeSpace(strOr(v.name, 'Space'), v.profileId, index)
  const theme = isObj(v.theme) && Array.isArray(v.theme.colors) ? (v.theme as unknown as Space['theme']) : fallback.theme
  return { ...(v as unknown as Space), name: strOr(v.name, 'Space'), theme, order: numOr(v.order, index) }
}

/** a saved sidebar item, its missing fields filled in; null when it has no id, profile, kind or section */
function cleanItem(v: unknown, now: number): Item | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.profileId) || typeof v.kind !== 'string' || typeof v.section !== 'string') return null
  return {
    ...(v as unknown as Item),
    spaceId: strOrNull(v.spaceId),
    parentId: strOrNull(v.parentId),
    order: numOr(v.order, 0),
    customTitle: strOrNull(v.customTitle),
    // a script address (javascript:, vbscript:) never loads in a tab, whoever wrote the file
    pinnedUrl: typeof v.pinnedUrl === 'string' && !isCodeUrl(v.pinnedUrl) ? v.pinnedUrl : null,
    url: typeof v.url === 'string' && !isCodeUrl(v.url) ? v.url : '',
    title: strOr(v.title, ''),
    favicon: strOrNull(v.favicon),
    createdAt: numOr(v.createdAt, now),
    lastActiveAt: numOr(v.lastActiveAt, now)
  }
}

/** keep the entries of a saved list that clean() accepts; counts the ones dropped */
function cleanList<T>(v: unknown, clean: (x: unknown, i: number) => T | null, report: { dropped: number }): T[] {
  if (!Array.isArray(v)) return []
  const out: T[] = []
  v.forEach((x, i) => {
    const c = clean(x, i)
    if (c) out.push(c)
    else report.dropped++
  })
  return out
}

/**
 * upgrade an older document in place; add a case per schema bump. Every entry is checked on its own: one that cannot
 * be used is dropped (and counted in report.dropped) and the rest are kept. The profile ids are kept whenever they can
 * be read, from the profiles list or, with no usable list, from the spaces and tabs that name them: a new id is a new
 * storage partition, which would orphan every sign-in. A private window's entries are taken out (counted in
 * report.purged).
 */
export function migrate(raw: Record<string, unknown>, report: { dropped: number; purged?: number } = { dropped: 0 }): PersistedState {
  if (!isObj(raw)) throw new Error('state is not an object')
  const version = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0
  const base = defaultState()
  const now = Date.now()
  const s = raw as Partial<PersistedState>
  const spaces = cleanList(s.spaces, cleanSpace, report)
  // round 5: tabs of blank windows never outlive their window
  const items = cleanList(s.items, (x) => cleanItem(x, now), report).filter((i) => i.blankWindow === undefined)
  let profiles = cleanList(s.profiles, (x) => cleanProfile(x, now), report)
  if (!profiles.length) {
    // no usable profiles list: the profiles the spaces and tabs belong to, under their own ids
    const ids = [...new Set([...spaces.map((x) => x.profileId), ...items.map((i) => i.profileId)])]
    profiles = ids.map((id, i) => ({ id, name: i === 0 ? 'Personal' : `Profile ${i + 1}`, partition: `persist:profile-${id}`, createdAt: now }))
    report.dropped++
  }
  if (!profiles.length) profiles = base.profiles
  const archive = cleanList(
    s.archive,
    (x) => {
      if (!isObj(x) || !isId(x.id)) return null
      const item = cleanItem(x.item, now)
      if (!item) return null
      const entry = { ...(x as unknown as ArchiveEntry), item, archivedAt: numOr(x.archivedAt, now), reason: (['auto', 'manual', 'closed'] as const).find((r) => r === x.reason) ?? 'closed' }
      if (x.children !== undefined) entry.children = Array.isArray(x.children) ? x.children.map((c) => cleanItem(c, now)).filter((c): c is Item => Boolean(c)) : []
      return entry
    },
    report
  )
  const out: PersistedState = {
    schemaVersion: SCHEMA_VERSION,
    profiles,
    spaces,
    items,
    archive,
    settings: { ...defaultSettings(), ...(isObj(s.settings) ? (s.settings as Partial<PersistedState['settings']>) : {}) },
    styles: cleanList(s.styles, (x) => (isObj(x) ? (x as unknown as PersistedState['styles'][number]) : null), report)
  }
  // saved bookmarks (added in 0.2.4): kept when well formed and pointing at a web page or a local file (a script or
  // data address written into the file by hand is dropped); the field stays absent until the first one
  if (Array.isArray(s.bookmarks)) {
    out.bookmarks = s.bookmarks.filter(
      (b) =>
        b &&
        typeof b.id === 'string' &&
        typeof b.url === 'string' &&
        typeof b.profileId === 'string' &&
        typeof b.title === 'string' &&
        typeof b.folder === 'string' &&
        BOOKMARK_SCHEMES.test(b.url)
    )
  }
  if (version < 1) {
    // version 0 had no schema field; nothing else to convert yet
  }
  // the Mini Window is gone: its setting and the "always open this site in a mini window" link rules are dropped
  delete (out.settings as unknown as Record<string, unknown>).openExternalLinksInMiniWindow
  if (Array.isArray(out.settings.linkRules)) out.settings.linkRules = out.settings.linkRules.filter((r) => r && !(r as { mini?: unknown }).mini)
  // app link answers were once kept per site for every scheme (never released): dropped, the site asks again per scheme
  const perms = out.settings.sitePermissions
  if (perms && typeof perms === 'object') {
    for (const [origin, site] of Object.entries(perms)) {
      if (!site || typeof site !== 'object' || !('apps' in site)) continue
      const rest = { ...site }
      delete (rest as Record<string, unknown>).apps
      if (Object.keys(rest).length) perms[origin] = rest
      else delete perms[origin]
    }
  }
  // spaces carried an emoji before 0.2.3; they now carry a Lucide icon name
  for (const sp of out.spaces) if (sp && typeof sp === 'object') migrateSpaceIcon(sp as unknown as Record<string, unknown>)
  // an item left inside a split or folder that no longer exists (or cannot hold it) goes back to its space's list
  out.items = out.items.filter((i) => i && typeof i === 'object' && typeof i.id === 'string')
  // a private window's profile, space, tabs and archive entries never outlive it, whoever wrote them into the file
  report.purged = (report.purged ?? 0) + purgePrivateEntries(out as unknown as Record<string, unknown>)
  if (!out.profiles.length) out.profiles = base.profiles
  // tabs whose space entry was lost get that space back, under its own id
  for (const it of out.items) {
    if (!it.spaceId || out.spaces.some((x) => x.id === it.spaceId)) continue
    const space = makeSpace(out.spaces.length ? `Space ${out.spaces.length + 1}` : 'Personal', it.profileId, out.spaces.length)
    space.id = it.spaceId
    out.spaces.push(space)
  }
  // an item saved with a section no list shows (an older tab.new took any string) goes back to its default section
  repairSections(out)
  rehomeOrphans(out)
  if (!out.spaces.length) {
    const space = base.spaces[0]
    space.profileId = out.profiles[0].id
    out.spaces = [space]
  }
  return out
}

/**
 * a new state for a state.json nothing could be loaded from, keeping the profile ids that can still be read in its text
 * (their partitions hold the sign-ins); the first one gets the new state's space
 */
function withSalvagedProfiles(state: PersistedState, text: string): PersistedState {
  const ids = [...new Set([...text.matchAll(/"partition"\s*:\s*"persist:profile-([A-Za-z0-9_-]{1,80})"/g)].map((m) => m[1]))]
  if (!ids.length) return state
  const now = Date.now()
  state.profiles = ids.map((id, i) => ({ id, name: i === 0 ? 'Personal' : `Profile ${i + 1}`, partition: `persist:profile-${id}`, createdAt: now }))
  for (const sp of state.spaces) sp.profileId = ids[0]
  return state
}

/** what of the archive a Clear takes: one profile's closed pages, from a time on (all of them without one) */
export interface ClosedPages {
  profileId: string
  /** ms since 1970; undefined: all time */
  from?: number
  /** pages the history has visits of in that time: a tab showing one was in use then, whenever it was selected */
  visited?: ReadonlySet<string>
}

/** a closed tab that names a page: anything but swyr's own pages (a note, a canvas, Settings) */
const namesPage = (i: Record<string, unknown>): boolean => [i.url, i.pinnedUrl].some((u) => typeof u === 'string' && u !== '' && !/^(swyr:|about:blank$)/i.test(u))

/** an archive entry without the pages it names: what is left of it (nothing, for a plain tab) */
function withoutPages(entry: Record<string, unknown>): Record<string, unknown>[] {
  const item = entry.item as Record<string, unknown>
  const kids = (Array.isArray(entry.children) ? entry.children : []).filter(isObj)
  if (![item, ...kids].some(namesPage)) return [entry]
  // a Live Folder was set up by the person; the pages in it come from its feed and return with the next refresh
  if (item.kind === 'liveFolder') return [{ ...entry, children: kids.filter((k) => !namesPage(k)) }]
  if (item.kind !== 'folder' && item.kind !== 'split') return []
  const byId = new Map(kids.map((k) => [k.id, k]))
  const kept = kids.filter((k) => k.kind !== 'folder' && k.kind !== 'split' && !namesPage(k))
  // a split losing a pane is no split any more: a note or canvas it held stands on its own
  if (item.kind === 'split') return kept.map((k, i) => ({ ...entry, id: i ? `${String(entry.id)}-${i}` : entry.id, item: { ...k, parentId: null }, children: undefined }))
  if (!kept.length) return []
  const folders = new Set<unknown>()
  const children = kept.map((k) => {
    let parentId = k.parentId
    let parent = byId.get(parentId)
    for (let n = 0; parent && n < 64; n++, parent = byId.get(parent.parentId)) {
      if (parent.kind !== 'split') folders.add(parent.id)
      else if (parentId === parent.id) parentId = parent.parentId
    }
    return { ...k, parentId }
  })
  return [{ ...entry, children: [...kids.filter((k) => folders.has(k.id)), ...children] }]
}

/**
 * an archive (of the live state, or of a parsed state file) without the pages one profile closed in a time range. A tab
 * counts as of when it was closed; one swyr archived by itself as of when it was last used. Notes, canvases and Live
 * Folders stay: they are the person's own. Entries of a deleted profile (none of `profiles`) go with any profile's
 * Clear: nothing else would ever reach them.
 */
export function withoutClosedPages(archive: readonly unknown[], what: ClosedPages, profiles: ReadonlySet<unknown>): { kept: unknown[]; removed: number } {
  let removed = 0
  const kept = archive.flatMap((x) => {
    if (!isObj(x) || !isObj(x.item)) return [x]
    const owner = x.item.profileId
    if (owner !== what.profileId && profiles.has(owner)) return [x]
    if (what.from !== undefined) {
      const all = [x.item, ...(Array.isArray(x.children) ? x.children.filter(isObj) : [])]
      const at = x.reason === 'auto' ? Math.max(...all.map((i) => numOr(i.lastActiveAt, 0))) : numOr(x.archivedAt, Infinity)
      if (at < what.from && !all.some((i) => typeof i.url === 'string' && what.visited?.has(i.url))) return [x]
    }
    const left = withoutPages(x)
    if (left[0] === x) return [x]
    removed++
    return left
  })
  return { kept, removed }
}

export class Store {
  state: PersistedState
  readonly file: string
  private timer: NodeJS.Timeout | null = null
  private listeners = new Set<Listener>()
  private notifyQueued = false
  /** when the oldest change not yet on disk was made (0: everything is written) */
  private dirtySince = 0
  /** failed writes in a row (the next try waits longer) */
  private failures = 0
  /** state.json could not be loaded and no copy of it could be kept: it is not overwritten before one is (flush) */
  private writeBlocked = false
  /** the text of that file */
  private damaged = ''
  /**
   * what state.json gets instead of the live state (private windows' spaces, tabs and profiles left out). It returns
   * a copy and never changes the live state: nothing that reads the state while the file is written (another window,
   * the test hook) may see it without them
   */
  persisted: ((s: PersistedState) => PersistedState) | null = null
  /** an older version's token that could not be encrypted: it stays in state.json, where it was, until it can be */
  private heldSecrets: Partial<Record<SecretName, string>> = {}

  constructor(dir = app.getPath('userData')) {
    this.file = path.join(dir, 'state.json')
    this.state = this.load()
    // older versions kept the GitHub token in settings: it moves to the encrypted secrets file
    this.heldSecrets = adoptLegacySecrets(this.state.settings as unknown as Record<string, unknown>)
    this.scheduleWrite()
  }

  /** the copy of the last state.json that loaded cleanly, refreshed once per launch */
  get backupFile(): string {
    return this.file + '.backup'
  }

  /**
   * state.json, checked entry by entry. A file that loads only after bad entries were dropped, or not at all, is kept
   * as state.json.corrupt-<time> first. A file that cannot be used at all is replaced by the temp file a write left
   * behind, or else the backup of the last good file; only with neither is the state a new one.
   */
  private load(): PersistedState {
    const parse = (text: string): { state: PersistedState; dropped: number; purged: number } => {
      const report = { dropped: 0, purged: 0 }
      const state = migrate(JSON.parse(text), report)
      return { state, dropped: report.dropped, purged: report.purged }
    }
    let text = ''
    let main: { state: PersistedState; dropped: number; purged: number } | null = null
    try {
      text = fs.readFileSync(this.file, 'utf8')
      main = parse(text)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultState()
      console.error('[swyr] state.json could not be loaded', err instanceof Error ? err.message : err)
    }
    if (main && !main.dropped) {
      // a file that held a private window's entries is written again without them at once, and the backup is made
      // from what is left: no copy of them stays on disk
      if (main.purged) this.rewrite(main.state)
      this.keepBackup(main.purged ? main.state : undefined)
      return main.state
    }
    // repaired or unusable: the file as it was is kept before anything overwrites it (without a private window's
    // entries when it can be read as JSON)
    this.keepCorrupt(text)
    if (main) {
      console.warn(`[swyr] state.json: ${main.dropped} damaged entries dropped`)
      if (main.purged) {
        this.rewrite(main.state)
        this.keepBackup(main.state)
      }
      return main.state
    }
    for (const file of [this.file + '.tmp', this.backupFile]) {
      try {
        const got = parse(fs.readFileSync(file, 'utf8'))
        console.warn(`[swyr] state.json restored from ${path.basename(file)}`)
        if (got.purged) {
          this.rewrite(got.state)
          this.keepBackup(got.state)
        }
        return got.state
      } catch {
        /* not usable either */
      }
    }
    return withSalvagedProfiles(defaultState(), text)
  }

  /** write a state to a file through a temp file next to it (the file is whole or as it was) */
  private writeFileAtomic(file: string, state: PersistedState): void {
    const tmp = file + '.tmp'
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, this.serialize(state))
    fs.renameSync(tmp, file)
  }

  /**
   * state.json's text: no secret, except an older version's token that could not be moved yet (heldSecrets), kept
   * in settings only while it is still the one in use (a token changed or cleared since is never brought back)
   */
  private serialize(state: PersistedState): string {
    const held = Object.entries(this.heldSecrets).filter(([name, v]) => secrets().get(name as SecretName) === v)
    if (!held.length) return JSON.stringify(state, withoutSecrets)
    const settings = { ...state.settings, ...Object.fromEntries(held) }
    return JSON.stringify({ ...state, settings }, function (this: unknown, key: string, value: unknown) {
      return SECRET_KEYS.has(key) && this !== settings ? undefined : value
    })
  }

  /** state.json written now from a cleaned state (a failure is left to the normal write soon after) */
  private rewrite(state: PersistedState): void {
    if (this.writeBlocked) return
    try {
      this.writeFileAtomic(this.file, state)
    } catch (err) {
      console.error('[swyr] state.json could not be written', err instanceof Error ? err.message : err)
    }
  }

  /** the damaged file is kept as a copy (the newest CORRUPT_KEEP stay); without one it is never overwritten */
  private keepCorrupt(text = ''): void {
    this.writeBlocked = false
    this.damaged = text
    const copy = this.file + '.corrupt-' + Date.now()
    // a private window's entries are taken out of the copy: from the file's lists when it parses, else from its text
    let clean: string | null = null
    try {
      const raw = JSON.parse(text) as unknown
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && purgePrivateEntries(raw as Record<string, unknown>)) clean = JSON.stringify(raw, withoutSecrets)
    } catch {
      const redacted = redactPrivateText(text)
      clean = redacted === text ? null : redacted
    }
    if (clean !== null) {
      try {
        fs.writeFileSync(copy, clean)
        this.pruneCorrupt()
      } catch (err) {
        // never kept with the private entries in it: the file stays as it is until the copy can be written
        this.writeBlocked = true
        console.error('[swyr] could not keep a copy of the damaged state.json', err instanceof Error ? err.message : err)
      }
      return
    }
    try {
      fs.copyFileSync(this.file, copy)
      this.pruneCorrupt()
      return
    } catch {
      /* try moving it instead */
    }
    try {
      fs.renameSync(this.file, copy)
    } catch (err) {
      // no copy could be kept: the only copy of the file is never overwritten
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.writeBlocked = true
      console.error('[swyr] could not keep a copy of the damaged state.json', err instanceof Error ? err.message : err)
    }
  }

  /** the copies of damaged state files, oldest first */
  private corruptCopies(): string[] {
    const name = `${path.basename(this.file)}.corrupt-`
    const time = (f: string): number => Number(f.slice(name.length))
    const dir = path.dirname(this.file)
    try {
      const all = fs.readdirSync(dir).filter((f) => f.startsWith(name) && /^\d+$/.test(f.slice(name.length)))
      return all.sort((a, b) => time(a) - time(b)).map((f) => path.join(dir, f))
    } catch {
      return []
    }
  }

  /** only the newest few copies stay (called once a new one is on disk) */
  private pruneCorrupt(): void {
    for (const f of this.corruptCopies().slice(0, -CORRUPT_KEEP)) {
      try {
        fs.rmSync(f, { force: true })
      } catch {
        /* the next time */
      }
    }
  }

  /**
   * Clear Browsing Data: the pages a profile closed in a time range leave the archive, on disk at once, and the older
   * copies of the state swyr keeps (the backup, damaged files that still parse) lose the same ones. Returns how many
   * entries went.
   */
  clearClosedPages(what: ClosedPages): number {
    const profiles = new Set<unknown>(this.state.profiles.map((p) => p.id))
    const live = withoutClosedPages(this.state.archive, what, profiles)
    if (live.removed) {
      this.state.archive = live.kept as ArchiveEntry[]
      this.changed()
      this.flush()
    }
    for (const file of [this.backupFile, ...this.corruptCopies()]) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
        if (!isObj(raw) || !Array.isArray(raw.archive)) continue
        const { kept, removed } = withoutClosedPages(raw.archive, what, profiles)
        if (!removed) continue
        const tmp = file + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify({ ...raw, archive: kept }))
        fs.renameSync(tmp, file)
      } catch {
        /* no such copy, or one that cannot be read as a state */
      }
    }
    return live.removed
  }

  /** the backup: a copy of state.json, or written from `from` (a state cleaned of a private window's entries) */
  private keepBackup(from?: PersistedState): void {
    const tmp = this.backupFile + '.tmp'
    try {
      if (from) this.writeFileAtomic(this.backupFile, from)
      else {
        fs.copyFileSync(this.file, tmp)
        fs.renameSync(tmp, this.backupFile)
      }
    } catch (err) {
      console.error('[swyr] state backup failed', err instanceof Error ? err.message : err)
    }
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** mutate state, then persist and broadcast */
  update(fn: (s: PersistedState) => void): void {
    fn(this.state)
    if (this.state.archive.length > ARCHIVE_LIMIT) this.state.archive.splice(0, this.state.archive.length - ARCHIVE_LIMIT)
    this.changed()
  }

  /** persist and broadcast after a direct mutation */
  changed(): void {
    this.scheduleWrite()
    this.notify()
  }

  notify(): void {
    if (this.notifyQueued) return
    this.notifyQueued = true
    queueMicrotask(() => {
      this.notifyQueued = false
      for (const l of this.listeners) l(this.state)
    })
  }

  /**
   * write soon: WRITE_DELAY_MS after the last change, but never later than MAX_WRITE_DELAY_MS after the first change
   * not yet written (a title that changes every moment does not hold the write back). After a failed write the retry
   * already waiting is kept.
   */
  private scheduleWrite(): void {
    const now = Date.now()
    if (!this.dirtySince) this.dirtySince = now
    if (this.failures && this.timer) return
    if (this.timer) clearTimeout(this.timer)
    const wait = Math.max(0, Math.min(WRITE_DELAY_MS, this.dirtySince + MAX_WRITE_DELAY_MS - now))
    this.timer = setTimeout(() => this.flush(), wait)
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.writeBlocked) {
      // the damaged file has no copy yet (the folder was read-only when swyr started): tried again first
      this.keepCorrupt(this.damaged)
      if (this.writeBlocked) return this.retryLater('no copy of the damaged file yet')
    }
    const tmp = this.file + '.tmp'
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      // compact JSON: indenting a long-used profile's state costs more time than the rest of the write and adds bytes
      const state = withoutPrivateEntries(this.state)
      fs.writeFileSync(tmp, this.serialize(this.persisted ? this.persisted(state) : state))
      fs.renameSync(tmp, this.file)
      this.dirtySince = 0
      this.failures = 0
    } catch (err) {
      this.retryLater(err instanceof Error ? err.message : err)
    }
  }

  /** tried again by itself, waiting longer after each failure (a full disk, a folder that went read-only) */
  private retryLater(why: unknown): void {
    this.failures++
    if (!this.dirtySince) this.dirtySince = Date.now()
    const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (this.failures - 1))
    console.error(`[swyr] state write failed (trying again in ${wait} ms)`, why)
    this.timer = setTimeout(() => this.flush(), wait)
  }
}
