// swyr://history: visits grouped by day, a search box, and Clear History (a time range, or all of it); a row's remove
// button removes that page's visits on that day. Clicking a visit opens it in a new Today tab
// (history.visit: local files reopen too, because the main process checks the URL against history).
import { createRoot } from 'react-dom/client'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Clock, FileText, Globe, Search, Trash2, X } from 'lucide-react'
import '../../common/base.css'
import '../page.css'
import '../settings/settings.css'
import { invoke, startViewSync, useView } from '../../common/store'
import { activeSpace, useSpaceTheme } from '../../common/theme'
import type { HistoryEntry } from '@shared/types'
import { displayUrl } from '@shared/url'
import { isComposingKey } from '@shared/keys'
import { Button, Card, inputClass } from '../settings/ui'
import { dayBounds, groupByDay, newestOnly } from './days'

const DAY = 24 * 60 * 60 * 1000

/** Clear History's time ranges, as Chrome offers them */
const RANGES: Array<{ id: string; label: string; ms: number | null }> = [
  { id: 'hour', label: 'Last hour', ms: 60 * 60 * 1000 },
  { id: 'day', label: 'Last 24 hours', ms: DAY },
  { id: 'week', label: 'Last 7 days', ms: 7 * DAY },
  { id: 'month', label: 'Last 4 weeks', ms: 28 * DAY },
  { id: 'all', label: 'All time', ms: null }
]

const timeLabel = (t: number): string => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

/** which page asks: main ends a search of it that is still going on when the next one comes */
const ASKER = crypto.randomUUID()

function HistoryPage(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  useSpaceTheme(space, vs?.systemDark ?? false)
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<HistoryEntry[] | null>(null)
  /** there is something to clear, also when no row shows it: a damaged file, or a search that finds nothing */
  const [holds, setHolds] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [range, setRange] = useState('all')

  // a slow answer to an older search never replaces the rows of a newer one
  const load = useMemo(
    () =>
      newestOnly(
        (q: string) => invoke('history.query', { query: q, limit: 3000, dedupe: false, asker: ASKER }),
        (r) => setRows(Array.isArray(r) ? (r as HistoryEntry[]) : [])
      ),
    []
  )
  useEffect(() => {
    const t = window.setTimeout(() => void load(query), query ? 120 : 0)
    return () => window.clearTimeout(t)
  }, [query, load])

  useEffect(() => {
    let last = true
    void invoke('history.holds').then((r) => last && setHolds(r === true), () => undefined)
    return () => {
      last = false
    }
  }, [rows])

  const groups = useMemo(() => groupByDay(rows ?? []), [rows])
  const profiles = vs?.state.profiles.filter((p) => !p.incognito) ?? []
  const profileName = (id: string): string => profiles.find((p) => p.id === id)?.name ?? ''

  return (
    <div className="mx-auto max-w-[820px] px-6 py-10">
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <h1 className="flex-1 text-[26px] font-bold">History</h1>
        {confirm ? (
          <>
            <span className="text-[13px] font-semibold">Clear browsing history from</span>
            <select aria-label="Time range" className={inputClass} value={range} onChange={(e) => setRange(e.target.value)}>
              {RANGES.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.label}
                </option>
              ))}
            </select>
            <Button onClick={() => setConfirm(false)}>Keep</Button>
            <Button
              kind="danger"
              onClick={() => {
                setConfirm(false)
                const ms = RANGES.find((r) => r.id === range)?.ms ?? null
                void invoke('history.clear', ms === null ? {} : { from: Date.now() - ms }).then(() => load(query))
              }}
            >
              Clear History
            </Button>
          </>
        ) : (
          <Button kind="danger" disabled={!rows?.length && !holds} onClick={() => setConfirm(true)}>
            <span className="flex items-center gap-1.5">
              <Trash2 size={14} /> Clear History…
            </span>
          </Button>
        )}
      </div>
      <label className="mb-6 flex items-center gap-2 rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-3 py-2.5">
        <Search size={17} strokeWidth={2} className="shrink-0" />
        <input
          autoFocus
          aria-label="Search history"
          className={`${inputClass} !border-0 !bg-transparent !p-0 flex-1 !text-[15px]`}
          placeholder="Search history"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button className="icon-btn !h-6 !w-6" title="Clear search" onClick={() => setQuery('')}>
            <X size={14} strokeWidth={2.2} />
          </button>
        )}
      </label>
      {rows && groups.length === 0 && (
        <Card>
          <div className="px-4 py-10 text-center">
            <Clock size={22} className="mx-auto mb-2" />
            <div className="text-[15px] font-semibold">{query ? `Nothing in your history matches "${query}"` : 'No history yet'}</div>
            <div className="mt-1 text-[13px]">Pages you visit show up here. Private windows are never recorded.</div>
          </div>
        </Card>
      )}
      {groups.map((g) => (
        <section key={g.day} className="mb-6" data-history-day={g.day}>
          <h2 className="mb-2 text-[13px] font-bold uppercase tracking-wide">{g.day}</h2>
          <Card>
            {g.rows.map((r) => (
              <div
                key={`${r.profileId}:${r.url}:${r.visitedAt}`}
                className="group flex cursor-default items-center gap-3 border-b border-[var(--card-border)] px-4 py-2.5 outline-none last:border-b-0 hover:bg-[var(--select)] focus-visible:bg-[var(--select)] focus-visible:shadow-[inset_0_0_0_2px_var(--accent)]"
                onClick={() => void invoke('history.visit', { url: r.url, profileId: r.profileId })}
                // from the keyboard too: Tab reaches each row, Enter opens it, Delete removes it (keys in its button are the button's)
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || isComposingKey(e)) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void invoke('history.visit', { url: r.url, profileId: r.profileId })
                  } else if (e.key === 'Delete' || e.key === 'Backspace') {
                    e.preventDefault()
                    void invoke('history.remove', { url: r.url, profileId: r.profileId, ...dayBounds(r.visitedAt) }).then(() => load(query))
                  }
                }}
                title={r.url}
                data-history-entry=""
                data-url={r.url}
              >
                <span className="w-[64px] shrink-0 text-[12.5px] font-semibold tabular-nums">{timeLabel(r.visitedAt)}</span>
                {r.url.startsWith('file:') ? <FileText size={16} strokeWidth={1.8} className="shrink-0" /> : <Globe size={16} strokeWidth={1.8} className="shrink-0" />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-semibold">{r.title || displayUrl(r.url)}</div>
                  <div className="truncate text-[12.5px] font-medium">
                    {displayUrl(r.url)}
                    {profiles.length > 1 && profileName(r.profileId) ? ` · ${profileName(r.profileId)}` : ''}
                  </div>
                </div>
                <button
                  className="icon-btn !h-7 !w-7 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                  title="Remove from history"
                  onClick={(e) => {
                    e.stopPropagation()
                    // this row: the page's visits on that day only
                    void invoke('history.remove', { url: r.url, profileId: r.profileId, ...dayBounds(r.visitedAt) }).then(() => load(query))
                  }}
                >
                  <X size={14} strokeWidth={2.2} />
                </button>
              </div>
            ))}
          </Card>
        </section>
      ))}
    </div>
  )
}

startViewSync()
createRoot(document.getElementById('root')!).render(<HistoryPage />)
