// History page helpers with no DOM: day labels by the calendar (a day around a clock change is 23 or 25 hours), one
// row per page per profile per day, and a guard that keeps only the newest search's answer.
import type { HistoryEntry } from '@shared/types'

/** midnight (local time) of the day `t` falls in, `days` days later (negative for earlier) */
function midnight(t: number, days = 0): number {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  if (days) d.setDate(d.getDate() + days)
  return d.getTime()
}

export function dayLabel(t: number, now = Date.now()): string {
  const today = midnight(now)
  if (t >= today) return 'Today'
  if (t >= midnight(now, -1)) return 'Yesterday'
  const d = new Date(t)
  const sameYear = d.getFullYear() === new Date(now).getFullYear()
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })
}

/** the start and end of the day a visit falls in (local time), for removing one row */
export function dayBounds(t: number): { from: number; to: number } {
  return { from: midnight(t), to: midnight(t, 1) }
}

/** one row per URL per profile per day, newest first */
export function groupByDay(rows: HistoryEntry[], now = Date.now()): Array<{ day: string; rows: HistoryEntry[] }> {
  const groups: Array<{ day: string; rows: HistoryEntry[]; seen: Set<string> }> = []
  for (const r of rows) {
    const day = dayLabel(r.visitedAt, now)
    let g = groups[groups.length - 1]
    if (!g || g.day !== day) {
      g = { day, rows: [], seen: new Set() }
      groups.push(g)
    }
    const key = `${r.profileId}\n${r.url}`
    if (g.seen.has(key)) continue
    g.seen.add(key)
    g.rows.push(r)
  }
  return groups.map(({ day, rows }) => ({ day, rows }))
}

/**
 * wraps an asking function so only the answer to the newest call is handed on: an older search that answers late
 * never replaces the newer one's rows
 */
export function newestOnly<A extends unknown[], R>(ask: (...args: A) => Promise<R>, use: (r: R) => void): (...args: A) => Promise<void> {
  let seq = 0
  return async (...args: A) => {
    const mine = ++seq
    const r = await ask(...args)
    if (mine === seq) use(r)
  }
}
