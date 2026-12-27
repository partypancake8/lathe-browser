// Clear Browsing Data, as in Chrome: history, cookies and other site data, cached images and files, and the
// downloads list, for the last hour, day, week, four weeks or all time, in one sheet (browsingData.open) for the
// window's profile. All time clears everything of those kinds except extensions' own storage. A shorter range clears
// the sites seen in it: the pages and frames that loaded (from history and from this run), whose cookies, storage
// and service workers go, and every cookie written in it this run. The cache has no time stamps swyr can read, so it
// is emptied whole for any range. History also takes: the web pages (http, https) closed into the archive in the range,
// those of a deleted profile included (and the same ones in the copies of the state swyr keeps), the list of what
// played in it, the pages open tabs can go Back and Forward to (for a range, those arrived at in it), and the suggestions held in memory for typed words (all of them, for any range). All time also takes the damaged copies of the profile's history
// file, and whole the damaged copies of the state that cannot be read; a time range takes only those of them that do not
// parse. The private entries in the copies that can be read go for any range.
// A private window clears its own session and closed tabs; its history choice takes nothing out of any file.
// swyr's own session, which loads site icons for the sidebar and is shared by every profile, loses all of its cookies
// or its whole cache when a regular window clears that kind, whatever the range.
// Bookmarks, Favorites, pinned and open tabs, notes, canvases and Live Folders stay, with the addresses in them.
// Also Site Settings' storage figures for one site (siteSettings.storage).
import { app, session, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { Profile } from '@shared/types'
import type { Commands } from '../commands/Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { damagedRemoved, historyService, NOT_ALL_CLEARED } from '../commands/pages'
import { arrivedIn } from '../state/tabHistories'
import { onProfileSession, profileSession, regularProfiles } from '../profiles/Profiles'
import { originOf } from '../sitesettings/SiteSettings'
import { clearDownloadsList } from '../commands/platform'
import { clearRecentMedia } from '../media/Media'
import { clearSuggestions } from '../search/Suggest'

export const CLEAR_RANGES = { hour: 3600_000, day: 86400_000, week: 7 * 86400_000, month: 28 * 86400_000, all: null } as const
export type ClearRange = keyof typeof CLEAR_RANGES

/** how many sites and cookies one session remembers for range clearing (oldest dropped first) */
const SEEN_LIMIT = 20000

interface Seen {
  /** web origins a page or frame loaded, with the last time */
  origins: Map<string, number>
  /** cookies written (domain, path and name), with the last time */
  cookies: Map<string, { at: number; url: string; name: string }>
}
const seen = new WeakMap<Session, Seen>()

function seenOf(ses: Session): Seen {
  let s = seen.get(ses)
  if (!s) seen.set(ses, (s = { origins: new Map(), cookies: new Map() }))
  return s
}

function bump<V>(m: Map<string, V>, key: string, v: V): void {
  m.delete(key)
  m.set(key, v)
  if (m.size > SEEN_LIMIT) m.delete(m.keys().next().value as string)
}

function noteOrigin(ses: Session, url: string): void {
  if (!/^https?:/i.test(url)) return
  const origin = originOf(url)
  if (origin) bump(seenOf(ses).origins, origin, Date.now())
}

let started = false

function start(): void {
  if (started) return
  started = true
  app.on('web-contents-created', (_e, wc: WebContents) => {
    wc.on('did-frame-navigate', (_ev, url) => {
      if (!wc.isDestroyed()) noteOrigin(wc.session, url)
    })
  })
  onProfileSession((ses) => {
    ses.cookies.on('changed', (_e, cookie, _cause, removed) => {
      if (removed || !cookie.domain) return
      const host = cookie.domain.replace(/^\./, '')
      const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`
      bump(seenOf(ses).cookies, `${cookie.domain}\u0000${cookie.path}\u0000${cookie.name}`, { at: Date.now(), url, name: cookie.name })
    })
  })
}

export interface ClearOptions {
  /** ms since 1970; undefined clears all time */
  from?: number
  history: boolean
  cookies: boolean
  cache: boolean
  downloads: boolean
}

export interface ClearResult {
  history: number
  /** entries that left the archive, or lost pages */
  archive: number
  /** copies of the state removed whole */
  copies: number
  /** files that could not be cleaned: copies of the state, state.json itself, damaged history files */
  failed: number
  sites: number
  cookies: number
  cache: boolean
  downloads: number
}

/** the profile of the window the command came from: a private window clears its own session, nothing else */
function profileFor(core: Core, w: SwyrWindow | undefined): Profile {
  const s = core.store.state
  const p = s.profiles.find((x) => x.id === w?.space().profileId)
  return p ?? regularProfiles(s)[0] ?? s.profiles[0]
}

/** the origins of the extensions a session has loaded: their own storage is never site data */
function extensionOrigins(ses: Session): string[] {
  try {
    return ses.extensions.getAllExtensions().map((e) => `chrome-extension://${e.id}`)
  } catch {
    return []
  }
}

const SITE_DATA_TYPES = ['cookies', 'localStorage', 'indexedDB', 'fileSystems', 'serviceWorkers', 'webSQL', 'backgroundFetch'] as const

/** visited: the pages the history has in the range, read before the history itself is cleared */
export async function clearSiteData(ses: Session, from: number | undefined, visited: Iterable<string>): Promise<{ sites: number; cookies: number }> {
  if (from === undefined) {
    const before = (await ses.cookies.get({}).catch(() => [])).length
    const exclude = extensionOrigins(ses)
    await ses.clearData({ dataTypes: [...SITE_DATA_TYPES], ...(exclude.length ? { excludeOrigins: exclude } : {}) })
    const s = seenOf(ses)
    s.origins.clear()
    s.cookies.clear()
    return { sites: -1, cookies: before }
  }
  const s = seenOf(ses)
  const origins = new Set<string>()
  for (const [o, at] of s.origins) if (at >= from) origins.add(o)
  for (const url of visited) {
    const o = /^https?:/i.test(url) ? originOf(url) : ''
    if (o) origins.add(o)
  }
  // each site's cookies (those sent to it), storage, caches of its service workers and the workers themselves
  for (const origin of origins) {
    await ses.clearStorageData({ origin }).catch(() => undefined)
    s.origins.delete(origin)
  }
  // every cookie written in the range, whichever site wrote it
  let cookies = 0
  for (const [key, c] of [...s.cookies]) {
    if (c.at < from) continue
    await ses.cookies.remove(c.url, c.name).then(() => cookies++, () => undefined)
    s.cookies.delete(key)
  }
  return { sites: origins.size, cookies }
}

/**
 * a profile's history files that did not parse, kept as copies (history/History.ts): nobody can tell what time their
 * visits are from, so they go when all of the profile's history does. Returns how many could not be removed
 */
function clearDamagedHistory(profileId: string): number {
  const dir = historyService()?.dir
  if (!dir) return 0
  let failed = 0
  const name = `${profileId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json.corrupt-`
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(name) || !/^\d+$/.test(f.slice(name.length))) continue
      try {
        fs.rmSync(path.join(dir, f), { force: true })
      } catch {
        failed++
      }
    }
  } catch {
    /* no history yet */
  }
  return failed
}

export async function clearBrowsingData(core: Core, w: SwyrWindow | undefined, opts: ClearOptions): Promise<ClearResult> {
  const profile = profileFor(core, w)
  const ses = profileSession(profile)
  const out: ClearResult = { history: 0, archive: 0, copies: 0, failed: 0, sites: 0, cookies: 0, cache: false, downloads: 0 }
  // read first: which sites to clear is told by the history about to go
  const visited = new Set(opts.from === undefined || profile.incognito ? [] : (historyService()?.urlsInRange(profile.id, { from: opts.from }) ?? []))
  if (opts.history) {
    // a private window keeps no history, only the tabs it closed
    if (!profile.incognito) {
      out.history = historyService()?.clear(profile.id, opts.from !== undefined ? { from: opts.from } : {}) ?? 0
      if (opts.from === undefined) out.failed += clearDamagedHistory(profile.id)
      clearRecentMedia(profile.id, opts.from)
      clearSuggestions()
    }
    // entries of a deleted profile have no window to clear them from: any regular window's Clear covers them
    const existing = profile.incognito ? undefined : new Set(core.store.state.profiles.map((p) => p.id))
    const closed = core.store.clearClosedPages({ profileId: profile.id, existing, from: opts.from }, !profile.incognito)
    out.archive = closed.removed
    // the pages open tabs can go Back and Forward to: all of them, or for a range those arrived at in it
    const tabs = core.clearTabHistories(opts.from === undefined ? () => true : arrivedIn({ from: opts.from }), profile.id)
    out.copies = closed.copies + tabs.copies
    // both go through the same files: one that could not be cleaned counts once
    out.failed += Math.max(closed.failed, tabs.failed)
  }
  if (opts.cookies) {
    Object.assign(out, await clearSiteData(ses, opts.from, visited))
    // icon servers' cookies: nobody signs in through this session, so a range takes all of them
    if (!profile.incognito) await session.defaultSession.clearStorageData({ storages: ['cookies'] })
  }
  if (opts.cache) {
    await ses.clearCache()
    if (!profile.incognito) await session.defaultSession.clearCache()
    await ses.clearCodeCaches({}).catch(() => undefined)
    out.cache = true
  }
  if (opts.downloads) out.downloads = clearDownloadsList(profile.id, opts.from, Boolean(profile.incognito))
  return out
}

/** how much a site stores: cookies sent to it, its local storage, and Chromium's quota-managed storage */
export interface SiteStorage {
  origin: string
  cookies: number
  cookieBytes: number
  localStorageBytes: number
  /** IndexedDB, Cache Storage, service workers and file systems (Chromium's quota manager) */
  usage: number
  quota: number
}

/** a world of its own for reading a page's storage figures (the page's scripts never see it) */
const STORAGE_WORLD = 1063

export async function siteStorage(wc: WebContents): Promise<SiteStorage | null> {
  if (wc.isDestroyed()) return null
  const url = wc.getURL()
  const origin = /^https?:/i.test(url) ? originOf(url) : ''
  if (!origin) return null
  const cookies = await wc.session.cookies.get({ url }).catch(() => [])
  const cookieBytes = cookies.reduce((n, c) => n + c.name.length + c.value.length, 0)
  const js = `(() => {
    let ls = 0
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); ls += (k.length + (localStorage.getItem(k) || '').length) * 2 } } catch {}
    return ls
  })()`
  const ls = Number(await wc.executeJavaScriptInIsolatedWorld(STORAGE_WORLD, [{ code: js }], false).catch(() => 0)) || 0
  const q = await usageAndQuota(wc, origin)
  return { origin, cookies: cookies.length, cookieBytes, localStorageBytes: ls, usage: q.usage, quota: q.quota }
}

/**
 * Chromium's own figures for an origin's quota-managed storage (IndexedDB, Cache Storage, service workers, file
 * systems) and the quota it holds the origin to, through the page's DevTools protocol for a moment. When something
 * else is attached to the page (an extension's debugger, DevTools), nothing is read: { 0, 0 }.
 */
async function usageAndQuota(wc: WebContents, origin: string): Promise<{ usage: number; quota: number }> {
  const d = wc.debugger
  if (d.isAttached()) return { usage: 0, quota: 0 }
  try {
    d.attach('1.3')
  } catch {
    return { usage: 0, quota: 0 }
  }
  try {
    const r = (await d.sendCommand('Storage.getUsageAndQuota', { origin })) as { usage?: number; quota?: number }
    return { usage: Number(r.usage) || 0, quota: Number(r.quota) || 0 }
  } catch {
    return { usage: 0, quota: 0 }
  } finally {
    try {
      d.detach()
    } catch {
      /* already gone */
    }
  }
}

const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d)

export function registerBrowsingDataCommands(c: Commands): void {
  start()
  /** the Clear Browsing Data sheet on the window */
  c.register('browsingData.open', ({ w }) => {
    if (!w) return false
    w.openOverlay({ kind: 'dialog', dialog: 'clearBrowsingData' })
    return true
  })
  /** range: hour, day, week, month or all (or from: ms since 1970); what: history, cookies, cache, downloads */
  c.register('browsingData.clear', async ({ core, w }, p) => {
    const range = typeof p.range === 'string' && p.range in CLEAR_RANGES ? (p.range as ClearRange) : undefined
    const span = range ? CLEAR_RANGES[range] : undefined
    const from = typeof p.from === 'number' && Number.isFinite(p.from) ? p.from : span ? Date.now() - span : undefined
    if (!range && from === undefined && p.range !== undefined) return false
    const r = await clearBrowsingData(core, w, {
      from,
      history: bool(p.history, true),
      cookies: bool(p.cookies, true),
      cache: bool(p.cache, true),
      downloads: bool(p.downloads, true)
    })
    const n = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`
    const also = [
      ...(r.archive ? [`${n(r.archive, 'Archive entry', 'Archive entries')} removed or trimmed`] : []),
      ...damagedRemoved(r.copies)
    ]
    const first = r.failed ? NOT_ALL_CLEARED : 'Browsing data cleared'
    w?.toast([first, ...also].join('; '))
    return r
  })
  /** Site Settings: what the active site stores, and the quota Chromium holds it to */
  c.register('siteSettings.storage', async ({ w }) => {
    const wc = w?.activeContents()
    return wc ? siteStorage(wc) : null
  })
}
