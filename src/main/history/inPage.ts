// In-page address changes (pushState, replaceState, a new #hash) of one document, as history keeps them: a page that
// changes its address all the time (a map, a player's ?t=, a router) leaves one entry for the run of changes instead of
// one per change. No Electron here, so the rule is checked on its own (tests/unit.mjs).

/** a new in-page address within this long of the last one replaces it */
export const IN_PAGE_WINDOW_MS = 30_000
/** at most this many new in-page entries per document and minute; past it each change replaces the last one */
export const IN_PAGE_PER_MINUTE = 6

/** what history remembers about one tab's current document */
export interface InPageRun {
  /** the visit the last in-page change made or replaced (null: none yet in this document) */
  last: { url: string; title: string; visitedAt: number } | null
  /** when the in-page entries of the last minute were added */
  added: number[]
}

export function newInPageRun(): InPageRun {
  return { last: null, added: [] }
}

/** the address without its query and hash */
function base(url: string): string {
  try {
    const u = new URL(url)
    return u.origin + u.pathname
  } catch {
    return url.split(/[?#]/)[0]
  }
}

/**
 * how an in-page change to url at time now is kept: 'replace' the run's last entry (within IN_PAGE_WINDOW_MS of it,
 * only its query or hash differ, or the document is over IN_PAGE_PER_MINUTE), or 'add' a new one
 */
export function inPageStep(run: InPageRun, url: string, now: number): 'add' | 'replace' {
  run.added = run.added.filter((t) => now - t < 60_000)
  const last = run.last
  if (last && (now - last.visitedAt < IN_PAGE_WINDOW_MS || base(last.url) === base(url) || run.added.length >= IN_PAGE_PER_MINUTE)) return 'replace'
  run.added.push(now)
  return 'add'
}
