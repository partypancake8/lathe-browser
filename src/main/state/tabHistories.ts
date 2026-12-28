// The Back and Forward pages of open tabs, kept in state.json so they are there after a restart (tabHistories: by tab id,
// then by the key of the window whose page it is: each window has a page of its own of an open pinned tab or favorite,
// and gets no other window's list for it). Only addresses, titles and times are kept, never the engine's page state: that holds what
// was typed into forms and sent with them. A history from the file goes through the same rules as one about to be
// written. Of a tab that was closed one window's pages at most are kept (closedHistories: by tab id), for as long as the
// archive has it: those of the window it was closed in, or of a pinned tab or favorite that window has none of, those of
// another window (the rule is in Store.closingHistory).
import type { Item } from '@shared/types'
import { isScriptUrl, schemeOf } from '../security/urlPolicy'

export interface TabPage {
  url: string
  title: string
  /** when the tab last arrived at it */
  at?: number
}
export interface TabHistory {
  entries: TabPage[]
  /** the page the tab shows; one past the last entry when that page is not kept (an inline page, say) */
  index: number
}
/** by item id, then by window key */
export type Histories = Map<string, Map<string, TabHistory>>
/** of the tabs in the archive, by item id, the one closed first in front */
export type ClosedHistories = Map<string, TabHistory>

/** entries kept per tab: the ones nearest the page it shows (the engine itself keeps 50) */
const MAX_ENTRIES = 50
const MAX_URL = 8192
const MAX_TITLE = 300
/** characters kept per tab and window, and for all of them (the tabs used last come first) */
const MAX_TAB_CHARS = 64_000
const MAX_CHARS = 1_000_000
/** the same for all the closed tabs together (those closed last stay) */
const MAX_CLOSED_CHARS = 500_000
/** a list longer than this is no history the app wrote */
const MAX_READ = 1000
/** windows whose pages of one tab are read, and the longest window key */
const MAX_WINDOWS = 50
const MAX_KEY = 100

const SCHEMES = new Set(['http', 'https', 'file', 'swyr', 'chrome-extension'])
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** an address a tab may go back to after a restart: one a tab loads by address, never a script, an error page or a blob */
function mayReturn(url: unknown): url is string {
  if (typeof url !== 'string' || !url || url.length > MAX_URL || isScriptUrl(url)) return false
  try {
    const u = new URL(url)
    return url === 'about:blank' || (SCHEMES.has(schemeOf(url)) && !(u.protocol === 'swyr:' && u.host === 'error'))
  } catch {
    return false
  }
}

/** a time an entry may carry; without one it counts as in every range that is cleared */
const timeOf = (v: unknown): { at?: number } => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? { at: v } : {})
/** what an entry takes of the room there is: its text, and about what the file needs around it */
const sizeOf = (e: TabPage): number => e.url.length + e.title.length + 50
const sizeOfAll = (h: TabHistory): number => h.entries.reduce((n, e) => n + sizeOf(e), 0)

/**
 * a history as it may be kept or used: the entries nearest the page the tab shows, within the limits, without those a
 * tab may not go back to. When the page shown is such a one, the entries before it are kept. Null when it is no history
 * or there is nothing to go to
 */
export function cleanHistory(v: unknown): TabHistory | null {
  if (!isObj(v) || !Array.isArray(v.entries) || v.entries.length > MAX_READ || !Number.isInteger(v.index)) return null
  const all = v.entries as unknown[]
  const at = v.index as number
  if (at < 0 || at > all.length) return null
  let room = MAX_TAB_CHARS
  const take = (e: unknown): TabPage | null => {
    if (!isObj(e) || !mayReturn(e.url)) return null
    const entry = { url: e.url, title: typeof e.title === 'string' ? e.title.slice(0, MAX_TITLE) : '', ...timeOf(e.at) }
    room -= sizeOf(entry)
    return entry
  }
  const here = take(all[at])
  const end = here ? all.length : at
  const before: TabPage[] = []
  const after: TabPage[] = []
  const full = (): boolean => before.length + after.length + 1 >= MAX_ENTRIES
  for (let d = 1; !full() && (at - d >= 0 || at + d < end); d++) {
    const prev = take(all[at - d])
    if (room < 0) break
    if (prev) before.unshift(prev)
    if (full()) break
    const next = at + d < end ? take(all[at + d]) : null
    if (room < 0) break
    if (next) after.push(next)
  }
  const { entries, index } = oneEach({ entries: [...before, ...(here ? [here] : []), ...after], index: before.length })
  return entries.length > (here ? 1 : 0) ? { entries, index } : null
}

/**
 * entries next to each other with one address (a frame in the page went on, a page that failed and its error page) as
 * one, with the later time: only the engine's page state, which is not kept, tells them apart
 */
function oneEach(h: TabHistory): TabHistory {
  const entries: TabPage[] = []
  let index = -1
  h.entries.forEach((e, i) => {
    const last = entries.at(-1)
    if (last?.url === e.url) {
      const { at: _at, ...rest } = last
      const at = last.at === undefined || e.at === undefined ? undefined : Math.max(last.at, e.at)
      entries[entries.length - 1] = { ...rest, title: e.title || last.title, ...timeOf(at) }
    } else entries.push(e)
    if (i === h.index) index = entries.length - 1
  })
  return { entries, index: index < 0 ? entries.length : index }
}

/**
 * a history without the pages `goes` picks; null when nothing is left to go to. shown: a live page shows its current
 * entry now, which then stays, as the engine keeps it. Without one that entry goes as well, and with it the history:
 * the tab comes back at its address alone
 */
export function withoutPicked(h: TabHistory, goes: (page: TabPage) => boolean, shown: boolean): TabHistory | null {
  const stays = h.entries.map((e, i) => (shown && i === h.index) || !goes(e))
  if (stays.every(Boolean)) return h
  if (stays[h.index] === false) return null
  const entries = h.entries.filter((_, i) => stays[i])
  const index = stays.slice(0, h.index).filter(Boolean).length
  return entries.length > (h.index < h.entries.length ? 1 : 0) ? { entries, index } : null
}

/** whether an entry was arrived at in a time range (from inclusive, to exclusive); one with no time counts as in it */
export const arrivedIn =
  (range: { from?: number; to?: number }) =>
  ({ at }: TabPage): boolean =>
    at === undefined || ((range.from === undefined || at >= range.from) && (range.to === undefined || at < range.to))

/**
 * the entries a tab comes back with at `url`: when its history is of another page (the tab was on its way to `url`,
 * another window's page of a pinned tab went there, or the page is one that is not kept), that page and those before
 * it, then `url`
 */
export function historyAt(h: TabHistory, url: string, title: string): TabHistory {
  if (h.entries[h.index]?.url === url) return h
  const before = h.entries.slice(0, h.index + 1).slice(1 - MAX_ENTRIES)
  return { entries: [...before, { url, title }], index: before.length }
}

/** the histories in a state file, of the tabs it lists; a field or a history that is no such thing is left out */
export function readHistories(raw: unknown, items: readonly Item[]): Histories {
  const out: Histories = new Map()
  const saved = isObj(raw) && isObj(raw.tabHistories) ? raw.tabHistories : {}
  for (const it of items) {
    const lists = Object.hasOwn(saved, it.id) ? saved[it.id] : null
    const mine = new Map<string, TabHistory>()
    for (const [key, v] of isObj(lists) ? Object.entries(lists).slice(0, MAX_WINDOWS) : []) {
      const h = key.length <= MAX_KEY ? cleanHistory(v) : null
      if (h) mine.set(key, h)
    }
    if (mine.size) out.set(it.id, mine)
  }
  return out
}

/** what the state file gets: the histories of the tabs in it, those used last first, up to MAX_CHARS */
export function historiesToWrite(all: Histories, items: readonly Item[]): Record<string, Record<string, TabHistory>> | undefined {
  const mine = items.filter((i) => i.blankWindow === undefined && all.has(i.id)).sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  const out: Record<string, Record<string, TabHistory>> = {}
  let room = MAX_CHARS
  for (const it of mine) {
    const fits = [...(all.get(it.id) ?? [])].filter(([, h]) => room > 0 && (room -= sizeOfAll(h)) >= 0)
    if (fits.length) out[it.id] = Object.fromEntries(fits)
    if (room <= 0) break
  }
  return Object.keys(out).length ? out : undefined
}

/** the tabs an archive holds (of the live state, or of a parsed state file), those inside a split or a folder too */
export function archivedItems(archive: unknown): Array<Record<string, unknown> & { id: string }> {
  const all = (Array.isArray(archive) ? archive : []).flatMap((a: unknown) => (isObj(a) ? [a.item, ...(Array.isArray(a.children) ? a.children : [])] : []))
  return all.filter((i): i is Record<string, unknown> & { id: string } => isObj(i) && typeof i.id === 'string')
}

/** drops the closed tabs' histories that are over MAX_CLOSED_CHARS together, those closed first */
export function fitClosed(all: ClosedHistories): void {
  let room = MAX_CLOSED_CHARS
  for (const [id, h] of [...all].reverse()) if (room < 0 || (room -= sizeOfAll(h)) < 0) all.delete(id)
}

/** the closed tabs' histories in a state file, of the tabs in its archive; anything else in the field is left out */
export function readClosed(raw: unknown, archive: unknown): ClosedHistories {
  const saved = isObj(raw) && isObj(raw.closedHistories) ? raw.closedHistories : {}
  const out: ClosedHistories = new Map()
  for (const { id } of archivedItems(archive)) {
    const h = Object.hasOwn(saved, id) ? cleanHistory(saved[id]) : null
    if (h) out.set(id, h)
  }
  fitClosed(out)
  return out
}

/** what the state file gets: the histories of the closed tabs in its archive */
export function closedToWrite(all: ClosedHistories, archive: unknown): Record<string, TabHistory> | undefined {
  const mine = all.size ? archivedItems(archive).filter(({ id }) => all.has(id)) : []
  return mine.length ? Object.fromEntries(mine.map(({ id }) => [id, all.get(id)!])) : undefined
}
