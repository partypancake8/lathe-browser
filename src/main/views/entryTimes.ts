// When each Back and Forward entry of a page was last arrived at. The engine keeps no time with an entry, so one is
// kept here beside its list and carried over whenever the list changes. Clearing history for a time range goes by it.
import type { NavigationEntry, WebContents } from 'electron'

export type TimedEntry = NavigationEntry & { at?: number }
interface Known {
  pages: Array<{ url: string; at?: number }>
  index: number
}
const known = new WeakMap<WebContents, Known>()

/** a page is about to come back with these entries, each with the time it had; the one at `index` loads now */
export function seedTimes(wc: WebContents, pages: Known['pages'], index: number): void {
  known.set(wc, { pages: pages.map(({ url, at }, i) => ({ url, at: i === index ? Date.now() : at })), index })
}

/** an entry was taken out of the page's list */
export function dropTime(wc: WebContents, i: number): void {
  const k = known.get(wc)
  if (!k) return
  k.pages.splice(i, 1)
  if (i < k.index) k.index--
}

/** the most entries the engine keeps for a page */
const FULL = 50

/**
 * the times of the entries now in the list, from those noted before. The same addresses in the same places keep theirs
 * (the page shown may be another one: Back, Forward, a load in its place). Else the entries before the page shown are
 * matched from it back, as a new page cuts off what was after it and a full list drops its oldest entry, and those
 * after it from the end. An entry not seen before came since the last look: now
 */
function carry(old: Known, urls: string[], index: number, now: number): Known['pages'] {
  const was = old.pages
  const others = (test: (i: number) => boolean): boolean => urls.every((_, i) => i === index || test(i))
  if (urls.length === was.length && others((i) => urls[i] === was[i].url)) {
    // a new page at the end of a full list moves the others up by one. Where the addresses do not tell that from the
    // last page loading again, each gets the later of its two possible times
    const moved = urls.length >= FULL && index === urls.length - 1 && old.index === index && others((i) => urls[i] === was[i + 1].url)
    return urls.map((url, i) => ({ url, at: moved && i < index ? later(was[i].at, was[i + 1].at) : was[i].at }))
  }
  const out: Known['pages'] = urls.map((url) => ({ url, at: now }))
  const match = (from: number, to: number, last: number): void => {
    for (let i = from, p = last; i >= to; i--) {
      let q = p
      while (q >= 0 && was[q].url !== urls[i]) q--
      if (q < 0) continue
      out[i].at = was[q].at
      p = q - 1
    }
  }
  match(index - 1, 0, old.index)
  match(urls.length - 1, index + 1, was.length - 1)
  return out
}
const later = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined || b === undefined ? undefined : Math.max(a, b))

/**
 * a page's entries, each with its time. arrived: a navigation of the page ended since the last look, so the page shown
 * was arrived at now, also one gone back to or loaded again
 */
export function timedEntries(wc: WebContents, arrived = false): { entries: TimedEntry[]; index: number } {
  const entries = wc.navigationHistory.getAllEntries()
  const index = wc.navigationHistory.getActiveIndex()
  const now = Date.now()
  const old = known.get(wc)
  const pages = old ? carry(old, entries.map((e) => e.url), index, now) : entries.map((e) => ({ url: e.url, at: now }))
  if (pages[index] && (arrived || !old || index !== old.index || entries.length !== old.pages.length)) pages[index].at = now
  known.set(wc, { pages, index })
  return { entries: entries.map((e, i) => ({ ...e, at: pages[i].at })), index }
}
