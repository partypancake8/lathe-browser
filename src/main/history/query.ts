// Pure history queries (no Electron imports, so tests/unit-3a.mjs can load this file).
import type { Steps } from '@shared/steps'
import type { HistoryEntry } from '@shared/types'

export interface Visit {
  url: string
  title: string
  visitedAt: number
  /** the person typed the address or picked the page in the command bar (History.watch) */
  typed?: true
}

/** a time further than this from 1970 (ms) is no date, or next to the last one there is: a visit read from a file with one is from 1970 */
export const TIME_MAX = 8.6e15

/** whether a visit is one a search is for; age: how many visits of its list are newer */
export type VisitTest = (v: Visit, age: number) => boolean

/**
 * the clock is looked at each time this many visits or pages were gone over (two or four times as many where less is done
 * with each), and where their addresses or titles are read once more for each long one (steps.ts)
 */
export const A_STEP = 16

/** of an address longer than LONG this much tells it from others */
export const TOLD_BY = 16_000
const LONG = 1_000
/** whether a visit or page has so much address and title that the clock is looked at for it alone too */
export const isLong = (v: { url: unknown; title?: unknown }): boolean => lengthOf(v.url) + lengthOf(v.title) > LONG
/** 0 for what is no text (History.ts makes the visits it reads from a file well-formed) */
export const lengthOf = (text: unknown): number => (typeof text === 'string' ? text.length : 0)
/**
 * an address as the key of a Map or Set. A long one is a key by its start, its length and a number made of its first
 * TOLD_BY characters: the engine tells strings of more than 16,383 characters apart by their length and then letter by
 * letter, which takes long for many of one length
 */
export function urlKey(url: string): string {
  if (lengthOf(url) <= LONG) return url
  let n = 0
  for (let i = 0; i < Math.min(url.length, TOLD_BY); i++) n = (Math.imul(n, 31) + url.charCodeAt(i)) | 0
  return `${url.slice(0, 200)} ${url.length} ${n}`
}

/** newest first, one row per URL with its visit count; the visits kept are those of a test. Out of time: the rows so far */
export function* visitSteps(lists: ReadonlyArray<{ profileId: string; visits: readonly Visit[] }>, keep: VisitTest, limit: number, dedupe: boolean): Steps<HistoryEntry[]> {
  const rows: HistoryEntry[] = []
  let out: boolean | undefined = false
  for (const { profileId, visits: now } of lists) {
    if (out) break
    // (visits come and go between two steps)
    const visits = now.slice()
    const counts = new Map<string, number>()
    if (dedupe)
      for (let i = 0; i < visits.length; i++) {
        const key = urlKey(visits[i].url)
        counts.set(key, (counts.get(key) ?? 0) + 1)
        // (a count is of all visits, also when the time is out)
        if (i % (4 * A_STEP) === 0 || isLong(visits[i])) out = yield
      }
    const seen = new Set<string>()
    for (let i = visits.length - 1; i >= 0 && !out; i--) {
      if (i % A_STEP === 0 || isLong(visits[i])) out = yield
      const v = visits[i]
      const key = dedupe ? urlKey(v.url) : ''
      if (dedupe && seen.has(key)) continue
      if (!keep(v, visits.length - 1 - i)) continue
      if (dedupe) seen.add(key)
      rows.push({ url: v.url, title: v.title, visitedAt: v.visitedAt, visitCount: dedupe ? (counts.get(key) ?? 1) : 1, profileId })
    }
  }
  rows.sort((a, b) => b.visitedAt - a.visitedAt)
  return rows.slice(0, Math.max(1, limit))
}

/** pure, all of it in one go: the visits `query` is found in, in one piece, whatever the case */
export function queryVisits(lists: Array<{ profileId: string; visits: Visit[] }>, query = '', limit = 100, dedupe = true): HistoryEntry[] {
  const q = query.trim().toLowerCase()
  const has = (text: unknown): boolean => typeof text === 'string' && text.toLowerCase().includes(q)
  const steps = visitSteps(lists, (v) => !q || has(v.url) || has(v.title), limit, dedupe)
  let r = steps.next()
  while (!r.done) r = steps.next()
  return r.value
}
