// Single JSON document at userData/state.json with debounced atomic writes.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { SCHEMA_VERSION, type ArchiveEntry, type Bookmark, type Item, type PersistedState, type Profile, type Space } from '@shared/types'
import { defaultSettings, defaultState, makeSpace } from './defaults'
import { migrateSpaceIcon } from './migrateIcons'
import { rehomeOrphans, repairSections, settleSpaces } from '@shared/ops'
import { SECRET_NAMES, adoptLegacySecrets, secrets, type SecretName } from '../secrets/Secrets'
import { isCodeUrl } from '../security/urlPolicy'
import { moveSplitsOut } from '../livefolders/splits'
import { archivedItems, cleanHistory, closedToWrite, fitClosed, historiesToWrite, readClosed, readHistories, withoutPicked, type ClosedHistories, type Histories, type TabHistory, type TabPage } from './tabHistories'
import { PRIVATE_PARTITION, marksPrivate, purgePrivateEntries, withoutPrivateEntries, withoutPrivateText } from './privateEntries'

/** secrets never reach state.json, even if a bug puts one into the state */
const SECRET_KEYS = new Set<string>(SECRET_NAMES)
const withoutSecrets = (key: string, value: unknown): unknown => (SECRET_KEYS.has(key) ? undefined : value)

/** the tabs muted, by item id, then by the key of the window whose page of it is */
type MutedTabs = Map<string, Map<string, true>>

/** the muted tabs in a state file (mutedTabs: window keys by tab id), of the tabs it lists; anything else in the field is left out */
function readMuted(raw: unknown, items: readonly Item[]): MutedTabs {
  const saved = isObj(raw) && isObj(raw.mutedTabs) ? raw.mutedTabs : {}
  const out: MutedTabs = new Map()
  for (const { id } of items) {
    const keys = Object.hasOwn(saved, id) ? saved[id] : null
    const mine = Array.isArray(keys) ? keys.slice(0, 50).filter(isId) : [] // (as many windows as tabHistories.ts reads)
    if (mine.length) out.set(id, new Map(mine.map((key) => [key, true])))
  }
  return out
}

/** what the state file gets: the muted tabs among those in it */
function mutedToWrite(all: MutedTabs, items: readonly Item[]): Record<string, string[]> | undefined {
  const mine = all.size ? items.filter((i) => i.blankWindow === undefined && all.has(i.id)) : []
  return mine.length ? Object.fromEntries(mine.map((i) => [i.id, [...all.get(i.id)!.keys()]])) : undefined
}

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
/** how many copies of damaged state files are kept when one more is made, that one included */
const CORRUPT_KEPT = 5
/** the storage partition a regular profile's session may have: on disk, in a folder of its own */
const PARTITION = /^persist:[A-Za-z0-9_-]{1,120}$/

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
/** whether text is JSON that holds an object, as a state file does */
const parsesAsState = (text: string): boolean => {
  try {
    return isObj(JSON.parse(text))
  } catch {
    return false
  }
}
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
  const { windowKey, lastFrontAt, ...rest } = v as unknown as Item
  return {
    ...rest,
    ...(isId(windowKey) ? { windowKey } : {}),
    ...(Number.isFinite(lastFrontAt) ? { lastFrontAt } : {}),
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

/** a saved bookmark that is well formed and points at a web page or a local file, as it is; null for any other */
function cleanBookmark(v: unknown): Bookmark | null {
  if (!isObj(v) || ![v.id, v.url, v.profileId, v.title, v.folder].every((x) => typeof x === 'string')) return null
  return BOOKMARK_SCHEMES.test(v.url as string) ? (v as unknown as Bookmark) : null
}

/** keep the entries of a saved list that clean() accepts; counts the ones dropped, and a list that is something else as one */
function cleanList<T>(v: unknown, clean: (x: unknown, i: number) => T | null, report: { dropped: number }): T[] {
  if (!Array.isArray(v)) {
    if (v !== undefined && v !== null) report.dropped++
    return []
  }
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
      // no time: 0, never now, so no Clear of a time range takes it for a tab just closed
      const entry = { ...(x as unknown as ArchiveEntry), item, archivedAt: numOr(x.archivedAt, 0), reason: (['auto', 'manual', 'closed'] as const).find((r) => r === x.reason) ?? 'closed' }
      if (x.children !== undefined) entry.children = cleanList(x.children, (c) => cleanItem(c, now), report)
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
  // settings that are something else than an object: the defaults stand in for them
  if (s.settings !== undefined && s.settings !== null && !isObj(s.settings)) report.dropped++
  // saved bookmarks (added in 0.2.4): a script or data address written into the file by hand is dropped; the field
  // stays absent until the first one
  const bookmarks = cleanList(s.bookmarks, cleanBookmark, report)
  if (Array.isArray(s.bookmarks)) out.bookmarks = bookmarks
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
  // an older version left a split made from a Live Folder's page inside the folder, where a refresh took it away
  moveSplitsOut(out)
  if (!out.spaces.length) {
    const space = base.spaces[0]
    space.profileId = out.profiles[0].id
    out.spaces = [space]
  }
  settleSpaces(out)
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
  settleSpaces(state)
  return state
}

/** what of the archive a Clear takes: one profile's closed pages, from a time on (all of them without one) */
export interface ClosedPages {
  profileId: string
  /** the profiles there are; an entry of any other profile goes too (undefined: such entries are left alone) */
  existing?: ReadonlySet<string>
  /** ms since 1970; undefined: all time */
  from?: number
  /** a deleted profile: a copy that cannot be read as a state stays as it is (it may be the only copy of other profiles' tabs) */
  keepUnreadable?: boolean
}

/** a closed tab that shows a web page (http or https); a local file, an extension's page, a note and the like are none */
const isWebPage = (i: Record<string, unknown>): boolean => typeof i.url === 'string' && /^https?:/i.test(i.url)

/** whether a Clear covers an item: it is the profile's, or belongs to a profile that no longer exists */
const covers = (what: ClosedPages, profileId: unknown): boolean =>
  profileId === what.profileId || Boolean(what.existing && !(typeof profileId === 'string' && what.existing.has(profileId)))

/** an archive entry without the pages `goes` picks: what is left of it (nothing, for a plain tab) */
function withoutPages(entry: Record<string, unknown>, goes: (i: Record<string, unknown>) => boolean): Record<string, unknown>[] {
  const item = entry.item as Record<string, unknown>
  if (item.kind !== 'folder' && item.kind !== 'split' && item.kind !== 'liveFolder') return goes(item) ? [] : [entry]
  const kids = (Array.isArray(entry.children) ? entry.children : []).filter(isObj)
  const gone = new Set(kids.filter(goes))
  if (!gone.size) return [entry]
  // a Live Folder was set up by the person; the pages in it come from its feed and return with the next refresh
  if (item.kind === 'liveFolder') return [{ ...entry, children: kids.filter((k) => !gone.has(k)) }]
  // a split that loses a pane is no split any more: what else it held stands on its own
  if (item.kind === 'split') return kids.filter((k) => !gone.has(k)).map((k, i) => ({ ...entry, id: i ? `${String(entry.id)}-${i}` : entry.id, item: { ...k, parentId: null }, children: undefined }))
  const byId = new Map(kids.map((k) => [k.id, k]))
  const broken = new Set([...gone].map((k) => byId.get(k.parentId)).filter((p) => p?.kind === 'split'))
  const left = kids.filter((k) => !gone.has(k) && !broken.has(k)).map((k) => {
    const split = byId.get(k.parentId)
    return split && broken.has(split) ? { ...k, parentId: split.parentId } : k
  })
  // the folder itself goes once it holds nothing but folders
  return left.some((k) => (k as Record<string, unknown>).kind !== 'folder') ? [{ ...entry, children: left }] : []
}

/**
 * an archive (of the live state, or of a parsed state file) without the pages one profile closed in a time range
 * (`pages`: the ids of the tabs that went). An
 * entry is looked at only when it went to the archive in the range (a visit to one of its addresses since then says
 * nothing about it), and of one swyr archived by itself only the pages also used in the range go. An entry without a
 * time stays for any range but all time. Only web pages go: notes, canvases, Live Folders, local files and extension
 * pages stay, and so does every entry of another profile that exists.
 */
export function withoutClosedPages(archive: readonly unknown[], what: ClosedPages): { kept: unknown[]; removed: number; pages: string[] } {
  const { from } = what
  let removed = 0
  const pages: string[] = []
  const kept = archive.flatMap((x) => {
    if (!isObj(x) || !isObj(x.item) || !covers(what, x.item.profileId)) return [x]
    if (from !== undefined && !(numOr(x.archivedAt, -Infinity) >= from)) return [x]
    const used = (i: Record<string, unknown>): boolean => from === undefined || x.reason !== 'auto' || numOr(i.lastActiveAt, -Infinity) >= from
    const left = withoutPages(x, (i) => {
      if (!isWebPage(i) || !used(i)) return false
      if (isId(i.id)) pages.push(i.id)
      return true
    })
    if (left[0] === x) return [x]
    removed++
    return left
  })
  return { kept, removed, pages }
}

/**
 * the list of tabs of an older copy of the state without the tabs `goes` picks. As in the archive, a split that loses a
 * pane goes too (it carries the address of one), and its other panes stand where it stood
 */
function withoutTabs(items: readonly unknown[], goes: (i: Record<string, unknown>) => boolean): unknown[] {
  const gone = new Set(items.filter((i) => isObj(i) && goes(i)))
  if (!gone.size) return [...items]
  const byId = new Map(items.filter(isObj).map((i) => [i.id, i]))
  const parent = (i: unknown): Record<string, unknown> | undefined => (isObj(i) && isId(i.parentId) ? byId.get(i.parentId) : undefined)
  for (const i of [...gone]) {
    const p = parent(i)
    if (p?.kind === 'split') gone.add(p)
  }
  return items
    .filter((i) => !gone.has(i))
    .map((i) => {
      const p = parent(i)
      return p?.kind === 'split' && gone.has(p) ? { ...(i as Record<string, unknown>), parentId: p.parentId ?? null } : i
    })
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
  /** state.json could not be loaded whole and no copy of it could be kept: it is not overwritten before one is (flush) */
  private writeBlocked = false
  /** the text of that file, and whether it was loaded without its damaged entries */
  private damaged = { text: '', loaded: false }
  /** the ids of the closed tabs Clear Browsing Data took out of the archive in this run (cleanCopy) */
  private readonly clearedTabs = new Set<string>()
  /**
   * what state.json gets instead of the live state (private windows' spaces, tabs and profiles left out). It returns
   * a copy and never changes the live state: nothing that reads the state while the file is written (another window,
   * the test hook) may see it without them
   */
  persisted: ((s: PersistedState) => PersistedState) | null = null
  /** an older version's token that could not be encrypted: it stays in state.json, where it was, until it can be */
  private heldSecrets: Partial<Record<SecretName, string>> = {}
  /** the Back and Forward pages of tabs: written with the state, but no part of what the windows are sent */
  private tabHistories: Histories = new Map()
  /** those of the tabs in the archive, for Reopen Closed Tab; one goes when its tab leaves the archive (settleHistories) */
  private closedHistories: ClosedHistories = new Map()
  /** the archive as it was when closedHistories was last settled */
  private settledArchive: { list?: ArchiveEntry[]; length: number; last?: ArchiveEntry } = { length: 0 }
  /** the window whose own list each Today tab in tabHistories was in when last looked at (settleHistories) */
  private readonly listedIn = new Map<string, string>()
  /** the tabs the person muted: written with the state, as the Back and Forward pages are, and settled by the same rules */
  private mutedTabs: MutedTabs = new Map()
  /** as listedIn, for the tabs in mutedTabs */
  private readonly mutedListedIn = new Map<string, string>()

  constructor(dir = app.getPath('userData')) {
    this.file = path.join(dir, 'state.json')
    // before load: a copy that goes here takes no place among those a new one leaves
    this.cleanCorruptCopies()
    this.state = this.load()
    this.settleHistories()
    // after load, which can make the backup again from what it loaded
    this.cleanAtStart(this.backupFile, true)
    // older versions kept the GitHub token in settings: it moves to the encrypted secrets file
    this.heldSecrets = adoptLegacySecrets(this.state.settings as unknown as Record<string, unknown>)
    this.scheduleWrite()
  }

  /**
   * the copy of the last state.json that loaded cleanly, refreshed once per launch. At every start a private window's
   * entries are taken out of it, and one that marks them and does not parse is removed (cleanAtStart)
   */
  get backupFile(): string {
    return this.file + '.backup'
  }

  /**
   * state.json, checked entry by entry. Of a file that loads only after bad entries were dropped, or not at all,
   * a copy is kept as state.json.corrupt-<time> first, by the rule of keepCorrupt. A file that cannot be used at all is replaced by the temp file a write left
   * behind, or else the backup of the last good file; only with neither is the state a new one.
   */
  private load(): PersistedState {
    const parse = (text: string): { state: PersistedState; dropped: number; purged: number } => {
      const report = { dropped: 0, purged: 0 }
      const raw = JSON.parse(text)
      // before migrate drops a damaged entry too: a private space that lost its profile id still says which tabs were on it
      const purged = isObj(raw) ? purgePrivateEntries(raw) : 0
      const state = migrate(raw, report)
      this.tabHistories = readHistories(raw, state.items)
      this.closedHistories = readClosed(raw, state.archive)
      this.mutedTabs = readMuted(raw, state.items)
      return { state, dropped: report.dropped, purged: purged + report.purged }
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
    // repaired or unusable: a copy is kept, by keepCorrupt's rule, before anything overwrites the file
    this.keepCorrupt(text, main !== null)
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
    const tabHistories = historiesToWrite(this.tabHistories, state.items)
    if (tabHistories) state = { ...state, tabHistories } as PersistedState
    const closedHistories = closedToWrite(this.closedHistories, state.archive)
    if (closedHistories) state = { ...state, closedHistories } as PersistedState
    const mutedTabs = mutedToWrite(this.mutedTabs, state.items)
    if (mutedTabs) state = { ...state, mutedTabs } as PersistedState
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

  /**
   * the damaged file is kept as a copy for recovery, without the private window's entries found in it; when they
   * cannot be taken out (the file does not parse, say) no copy is kept. A file that could be loaded stays at its name
   * when no copy can be made; one that could not is moved to the copy's name then
   */
  private keepCorrupt(text: string, loaded: boolean): void {
    this.writeBlocked = false
    this.damaged = { text, loaded }
    const clean = withoutPrivateText(text, withoutSecrets)
    if (marksPrivate(clean ?? text)) {
      console.warn('[swyr] no copy of the damaged state.json is kept: it holds private entries that cannot be taken out')
      return
    }
    const copy = this.file + '.corrupt-' + Date.now()
    const tmp = copy + '.tmp'
    try {
      if (clean !== null) {
        fs.writeFileSync(tmp, clean)
        fs.renameSync(tmp, copy)
      } else this.copyOrMove(tmp, copy, !loaded)
    } catch (err) {
      // the file stays as it is until the copy can be made
      if (clean !== null || (err as NodeJS.ErrnoException).code !== 'ENOENT') this.writeBlocked = true
      console.error('[swyr] could not keep a copy of the damaged state.json', err instanceof Error ? err.message : err)
      return
    } finally {
      // what a copy cut off half way left (a full disk)
      this.removeCopy(tmp)
    }
    this.removeOlderCopies(copy)
  }

  /** the copy gets its name once it is whole */
  private copyOrMove(tmp: string, copy: string, mayMove: boolean): void {
    try {
      fs.copyFileSync(this.file, tmp)
      fs.renameSync(tmp, copy)
    } catch (err) {
      // moved away, a file that loads would be missing at the next start if nothing can be written in its place
      if (!mayMove) throw err
      fs.renameSync(this.file, copy)
    }
  }

  private removeCopy(file: string): void {
    try {
      fs.rmSync(file, { force: true })
    } catch (err) {
      console.error(`[swyr] could not remove ${path.basename(file)}`, err instanceof Error ? err.message : err)
    }
  }

  /** after a copy was made: it and the newest others stay, CORRUPT_KEPT in all (also when the clock was ahead before) */
  private removeOlderCopies(made: string): void {
    const others = this.corruptCopies().filter((f) => f !== made)
    for (const file of others.slice(0, Math.max(0, others.length - (CORRUPT_KEPT - 1)))) this.removeCopy(file)
  }

  /**
   * the copies of damaged state files already on disk (earlier versions kept them whole, or those that did not
   * parse) lose a private window's entries by the rule of keepCorrupt: a copy they cannot be taken out of is
   * removed. What a copy cut off by a kill left goes too: the file it was made from is still there
   */
  private cleanCorruptCopies(): void {
    for (const file of this.corruptCopies('.tmp')) this.removeCopy(file)
    for (const file of this.corruptCopies()) this.cleanAtStart(file, false)
  }

  /**
   * take a private window's entries out of an older copy of the state. Text that marks one and does not parse is
   * removed; so is a copy that still marks one after the cleaning, unless `keepParsed` (the backup, which a later
   * start can load). A file that cannot be read or written now is tried again at the next start
   */
  private cleanAtStart(file: string, keepParsed: boolean): void {
    const tmp = file + '.tmp'
    try {
      const text = fs.readFileSync(file, 'utf8')
      if (!marksPrivate(text)) return
      const clean = withoutPrivateText(text, withoutSecrets)
      if (keepParsed ? clean === null && !parsesAsState(text) : clean === null || marksPrivate(clean)) {
        fs.rmSync(file)
        return
      }
      if (clean === null) return
      fs.writeFileSync(tmp, clean)
      fs.renameSync(tmp, file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      console.error(`[swyr] could not clean ${path.basename(file)}`, err instanceof Error ? err.message : err)
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        /* the folder takes no changes */
      }
    }
  }

  /** the copies of damaged state files, oldest first; with an ending, the files named like a copy with it added */
  private corruptCopies(ending = ''): string[] {
    const name = `${path.basename(this.file)}.corrupt-`
    const stamp = (f: string): string => f.slice(name.length, f.length - ending.length)
    const time = (f: string): number => Number(stamp(f))
    const dir = path.dirname(this.file)
    try {
      const all = fs.readdirSync(dir).filter((f) => f.startsWith(name) && f.endsWith(ending) && /^\d+$/.test(stamp(f)))
      return all.sort((a, b) => time(a) - time(b)).map((f) => path.join(dir, f))
    } catch {
      return []
    }
  }

  /**
   * Clear Browsing Data, and a deleted profile: the pages a profile closed in a time range leave the archive, on disk at once, and the older
   * copies of the state swyr keeps (the backup, damaged files) lose the same ones, from their list of open tabs too
   * (cleanCopy). A copy that cannot be read as a
   * state is removed whole for all time. For a time range it is removed only when it does not parse and marks a private
   * window's entry, and else left to clearHistories. With `keepUnreadable` it always stays. `removed`: how many entries went or lost pages; `copies`: how many copies
   * were removed whole; `failed`: how many files could not be cleaned (state.json itself included). A private window's
   * Clear leaves the files alone (`filesToo` false).
   */
  clearClosedPages(what: ClosedPages, filesToo = true): { removed: number; copies: number; failed: number } {
    const live = withoutClosedPages(this.state.archive, what)
    for (const id of live.pages) this.clearedTabs.add(id)
    if (live.removed) {
      this.state.archive = live.kept as ArchiveEntry[]
      this.changed()
    }
    if (!filesToo) return { removed: live.removed, copies: 0, failed: 0 }
    this.flush()
    // state.json was not written: the copies are the only other ones there are, so they stay as well
    if (this.writeBlocked || this.failures) return { removed: live.removed, copies: 0, failed: 1 }
    let failed = 0
    let copies = 0
    for (const file of [this.backupFile, ...this.corruptCopies()]) {
      const done = this.cleanCopy(file, what)
      if (done === 'failed') failed++
      else if (done === 'removed') copies++
    }
    return { removed: live.removed, copies, failed }
  }

  /**
   * one older copy of the state loses the pages a Clear takes, or is removed whole when it cannot be read (unless
   * `keepUnreadable`). Its list of
   * open tabs is from an earlier start: of the tabs that are not open now, those cleared from the archive in this run go,
   * and for all time the other web pages the Clear covers too, except the pinned tabs and Favorites of the profile
   * being cleared (this copy may be the last place that has them). The private entries a load would drop go for any
   * range
   */
  private cleanCopy(file: string, what: ClosedPages): 'done' | 'removed' | 'failed' {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'done' : 'failed'
    }
    let raw: unknown
    let parses = true
    try {
      raw = JSON.parse(text)
    } catch {
      parses = false
    }
    const tmp = file + '.tmp'
    const write = (state: Record<string, unknown>): void => {
      fs.writeFileSync(tmp, JSON.stringify(state))
      fs.renameSync(tmp, file)
    }
    try {
      const purged = isObj(raw) ? purgePrivateEntries(raw) : 0
      if (!isObj(raw) || (raw.archive !== undefined && !Array.isArray(raw.archive))) {
        if (what.keepUnreadable) return 'done'
        if (what.from !== undefined && (parses || !marksPrivate(text))) {
          if (isObj(raw) && purged) write(raw)
          return 'done'
        }
        fs.rmSync(file)
        return 'removed'
      }
      const { kept, removed } = withoutClosedPages(raw.archive ?? [], what)
      const open = new Set(this.state.items.map((i) => i.id))
      const before = Array.isArray(raw.items) ? raw.items : []
      // the pages in a Live Folder are listed as pinned too, but come from its feed
      const feeds = new Set(before.filter((i) => isObj(i) && i.kind === 'liveFolder' && isId(i.id)).map((i) => i.id))
      // a profile that is gone keeps none: it can have been a private window's
      const pinned = (i: Record<string, unknown>): boolean =>
        i.profileId === what.profileId && (i.section === 'favorites' || (i.section === 'pinned' && !feeds.has(i.parentId)))
      const goes = (i: Record<string, unknown>): boolean =>
        isWebPage(i) &&
        !(isId(i.id) && open.has(i.id)) &&
        ((isId(i.id) && this.clearedTabs.has(i.id)) || (what.from === undefined && covers(what, i.profileId) && !pinned(i)))
      const items = withoutTabs(before, goes)
      if (!purged && !removed && items.length === before.length) return 'done'
      // the Back and Forward pages of a tab go with it
      const left = new Set(items.map((i) => (isObj(i) ? i.id : undefined)))
      const histories = isObj(raw.tabHistories) ? { tabHistories: Object.fromEntries(Object.entries(raw.tabHistories).filter(([id]) => left.has(id))) } : {}
      const closed = raw.closedHistories === undefined ? {} : { closedHistories: Object.fromEntries(readClosed(raw, kept)) }
      write({ ...raw, ...histories, ...closed, ...(raw.archive ? { archive: kept } : {}), ...(Array.isArray(raw.items) ? { items } : {}) })
      return 'done'
    } catch (err) {
      console.error(`[swyr] could not clean ${path.basename(file)}`, err instanceof Error ? err.message : err)
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        /* the folder takes no changes */
      }
      return 'failed'
    }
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

  /** the Back and Forward pages of a tab's page in the window with this key, as last noted */
  historyOf(itemId: string, windowKey: string): TabHistory | undefined {
    this.settleHistories()
    return this.tabHistories.get(itemId)?.get(windowKey)
  }

  /** the pages a window's page of a tab can go Back and Forward to have changed */
  noteHistory(itemId: string, windowKey: string, history: TabHistory): void {
    this.settleHistories()
    const next = cleanHistory(history)
    const lists = this.tabHistories.get(itemId) ?? new Map<string, TabHistory>()
    const before = lists.get(windowKey)
    if (next ? JSON.stringify(next) === JSON.stringify(before) : !before) return
    if (next) lists.set(windowKey, next)
    else lists.delete(windowKey)
    this.tabHistories.set(itemId, lists)
    this.settleHistories()
    this.scheduleWrite()
  }

  /** a tab's pages were closed: it has no Back and Forward pages in any window any more */
  forgetHistory(itemId: string): void {
    if (this.tabHistories.delete(itemId)) this.scheduleWrite()
  }

  /**
   * the Back and Forward pages a tab that closes takes into the archive: of a Today tab those of the window whose list it
   * is in (none: a blank or a private window), of a pinned tab or a favorite those of the window it is closed in. That
   * window can have none, as when it never showed the tab: then the first of the windows in `shownBy` with some (those
   * that showed it, the last one first), else a list that is at the tab's address, else any
   */
  closingHistory(item: Item, closedIn: string | null | undefined, shownBy: readonly string[]): TabHistory | undefined {
    this.settleHistories()
    const lists = this.tabHistories.get(item.id)
    if (!lists) return undefined
    if (item.section === 'today') return item.windowKey === undefined ? undefined : lists.get(item.windowKey)
    for (const key of [closedIn, ...shownBy]) {
      const history = key ? lists.get(key) : undefined
      if (history) return history
    }
    const all = [...lists.values()]
    return all.find((h) => h.entries[h.index]?.url === item.url) ?? all[0]
  }

  /** tabs went into the archive, each with its Back and Forward pages (none: undefined): to be called with the entry there */
  keepClosed(pages: ReadonlyMap<string, TabHistory | undefined>): void {
    for (const [id, history] of pages) {
      this.closedHistories.delete(id)
      if (history) this.closedHistories.set(id, history)
    }
    fitClosed(this.closedHistories)
  }

  /** the Back and Forward pages a tab in the archive had when it was closed */
  closedHistory(itemId: string): TabHistory | undefined {
    return this.closedHistories.get(itemId)
  }

  /** the archive is replaced by another one, which can name the same tabs */
  forgetClosed(): void {
    this.closedHistories.clear()
  }

  /** whether the person muted a tab in the window with this key */
  isMuted(itemId: string, windowKey: string): boolean {
    // (settling adds no tab)
    if (!this.mutedTabs.has(itemId)) return false
    this.settleHistories()
    return this.mutedTabs.get(itemId)?.has(windowKey) === true
  }

  /** a tab was muted or unmuted in the window with this key */
  noteMuted(itemId: string, windowKey: string, muted: boolean): void {
    this.settleHistories()
    const keys = this.mutedTabs.get(itemId) ?? new Map<string, true>()
    if (muted) keys.set(windowKey, true)
    else keys.delete(windowKey)
    this.mutedTabs.set(itemId, keys)
    this.settleHistories()
    this.scheduleWrite()
  }

  /**
   * a Today tab is in the list of one window, and its Back and Forward pages are that window's: they go with it to
   * another window, and what other windows had of it when it was pinned goes. Those of tabs that are gone go too. The
   * same holds for whether it is muted. Those of a closed tab go once it is not in the archive any more
   */
  private settleHistories(): void {
    this.settleLists(this.tabHistories, this.listedIn)
    this.settleLists(this.mutedTabs, this.mutedListedIn)
    if (!this.closedHistories.size) return
    // (the archive is long, and most changes leave it as it is: entries are added at its end, and what takes some out
    // makes it shorter or another list)
    const list = this.state.archive
    const { list: before, length, last } = this.settledArchive
    if (list === before && list.length === length && list.at(-1) === last) return
    this.settledArchive = { list, length: list.length, last: list.at(-1) }
    const archived = new Set(archivedItems(list).map((i) => i.id))
    for (const id of [...this.closedHistories.keys()]) if (!archived.has(id)) this.closedHistories.delete(id)
  }

  private settleLists<T>(all: Map<string, Map<string, T>>, listedIn: Map<string, string>): void {
    if (!all.size) return listedIn.clear()
    const items = new Map(this.state.items.map((i) => [i.id, i]))
    for (const [id, lists] of [...all]) {
      const item = items.get(id)
      const today = item?.section === 'today' && item.blankWindow === undefined
      const key = today ? item.windowKey : undefined
      if (key !== undefined) {
        const from = listedIn.get(id)
        const own = (from !== undefined ? lists.get(from) : undefined) ?? lists.get(key)
        if (lists.size !== 1 || lists.get(key) !== own) {
          lists.clear()
          if (own) lists.set(key, own)
        }
        listedIn.set(id, key)
      } else if (!today) listedIn.delete(id)
      if (!item || !lists.size) {
        all.delete(id)
        listedIn.delete(id)
      }
    }
  }

  /** the pinned tabs and favorites, whose pages are each window's own: their Back and Forward pages, and where they are muted */
  private sharedLists(): [Array<Map<string, TabHistory>>, Array<Map<string, true>>] {
    this.settleHistories()
    const shared = <T>(all: Map<string, Map<string, T>>, listedIn: Map<string, string>): Array<Map<string, T>> => [...all].filter(([id]) => !listedIn.has(id)).map(([, lists]) => lists)
    return [shared(this.tabHistories, this.listedIn), shared(this.mutedTabs, this.mutedListedIn)]
  }

  /** the windows there are, or that come back at the next launch: what another window had of a pinned tab or a favorite goes */
  keepHistoriesOf(windowKeys: ReadonlySet<string>): void {
    let gone = false
    for (const lists of this.sharedLists().flat()) for (const key of [...lists.keys()]) if (!windowKeys.has(key)) gone = lists.delete(key) || gone
    if (gone) this.scheduleWrite()
  }

  /** the next window after the last one closed takes over what that one had of pinned tabs and favorites, as it does its Today tabs */
  passHistories(windowKey: string): void {
    const pass = <T>(all: Array<Map<string, T>>): void => {
      const keys = new Set(all.flatMap((lists) => [...lists.keys()]))
      if (keys.size !== 1 || keys.has(windowKey)) return
      for (const lists of all) {
        const [had] = lists.values()
        lists.clear()
        lists.set(windowKey, had)
      }
      this.scheduleWrite()
    }
    const [histories, muted] = this.sharedLists()
    pass(histories)
    pass(muted)
  }

  /**
   * history was cleared: the pages `goes` picks leave the saved Back and Forward pages of a profile's tabs, open and
   * closed (of every profile's without one; closed ones of a profile that is gone count as this one's), on disk at once, in the copies of the state swyr keeps too. A copy that does not parse
   * cannot be shown to name none of them: it is removed, unless `keepUnreadable`. `failed`: how many files could not be
   * cleaned; `copies`: how many were removed. shownIn: the address a tab's live page shows now in the window with a key;
   * only that entry stays, and none in the copies
   */
  clearHistories(
    goes: (page: TabPage) => boolean,
    profileId?: string,
    keepUnreadable = false,
    shownIn: (itemId: string, windowKey: string) => string | undefined = () => undefined
  ): { failed: number; copies: number } {
    const without = (all: Histories, items: readonly unknown[], shows = (_id: string, _key: string, _h: TabHistory): boolean => false): Histories => {
      const other = new Set(items.filter((i) => isObj(i) && profileId !== undefined && i.profileId !== profileId).map((i) => (i as { id?: unknown }).id))
      const out: Histories = new Map()
      for (const [id, lists] of all) {
        const left = new Map<string, TabHistory>()
        for (const [key, h] of lists) {
          const kept = other.has(id) ? h : cleanHistory(withoutPicked(h, goes, shows(id, key, h)))
          if (kept) left.set(key, kept)
        }
        if (left.size) out.set(id, left)
      }
      return out
    }
    const profiles = new Set(this.state.profiles.map((p) => p.id))
    const withoutClosed = (all: ClosedHistories, archive: unknown): ClosedHistories => {
      const owner = new Map(archivedItems(archive).map((i) => [i.id, i.profileId]))
      const out: ClosedHistories = new Map()
      for (const [id, h] of all) {
        const of = owner.get(id)
        const other = profileId !== undefined && of !== profileId && typeof of === 'string' && profiles.has(of)
        const kept = other ? h : cleanHistory(withoutPicked(h, goes, false))
        if (kept) out.set(id, kept)
      }
      return out
    }
    this.settleHistories()
    this.closedHistories = withoutClosed(this.closedHistories, this.state.archive)
    this.tabHistories = without(this.tabHistories, this.state.items, (id, key, h) => h.entries[h.index] !== undefined && h.entries[h.index].url === shownIn(id, key))
    this.flush()
    // state.json was not written: the copies are the only other ones there are, so they stay as well
    if (this.writeBlocked || this.failures) return { failed: 1, copies: 0 }
    let failed = 0
    let copies = 0
    for (const file of [this.backupFile, ...this.corruptCopies()]) {
      const tmp = file + '.tmp'
      try {
        const text = fs.readFileSync(file, 'utf8')
        let raw: unknown
        try {
          raw = JSON.parse(text)
        } catch {
          if (keepUnreadable) continue
          fs.rmSync(file)
          copies++
          continue
        }
        if (!isObj(raw) || (raw.tabHistories === undefined && raw.closedHistories === undefined)) continue
        const items = Array.isArray(raw.items) ? raw.items.filter((i): i is Item => isObj(i) && isId(i.id)) : []
        const left: Record<string, unknown> = {}
        if (raw.tabHistories !== undefined) left.tabHistories = Object.fromEntries([...without(readHistories(raw, items), items)].map(([id, lists]) => [id, Object.fromEntries(lists)]))
        if (raw.closedHistories !== undefined) left.closedHistories = Object.fromEntries(withoutClosed(readClosed(raw, raw.archive), raw.archive))
        if (Object.entries(left).every(([field, v]) => JSON.stringify(v) === JSON.stringify(raw[field]))) continue
        fs.writeFileSync(tmp, JSON.stringify({ ...raw, ...left }))
        fs.renameSync(tmp, file)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
        failed++
        console.error(`[swyr] could not clean ${path.basename(file)}`, err instanceof Error ? err.message : err)
        this.removeCopy(tmp)
      }
    }
    return { failed, copies }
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
    // at once, not with the listeners: no code runs with spaces off and a second profile
    settleSpaces(this.state)
    this.settleHistories()
    this.scheduleWrite()
    this.notify()
  }

  /** persist after a direct mutation without telling the windows */
  saveQuietly(): void {
    this.scheduleWrite()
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
      this.keepCorrupt(this.damaged.text, this.damaged.loaded)
      if (this.writeBlocked) return this.retryLater('no copy of the damaged file yet')
    }
    const tmp = this.file + '.tmp'
    this.settleHistories()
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
