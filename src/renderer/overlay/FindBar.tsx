// Find in page: a small bar at the top right of the page area, clear of a side panel's header; Find and Replace adds a second row.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { invoke } from '../common/store'
import { isCommitEnter } from '@shared/keys'

interface Props {
  query: string
  active: number
  matches: number
  replace?: boolean
  /** another page, or other content, has come in the tab and is not searched yet */
  waiting?: boolean
  /** the last Replace stopped before the end, after so many */
  stoppedAt?: number
}

export function FindBar({ query, active, matches, replace, waiting, stoppedAt }: Props): ReactNode {
  const [value, setValue] = useState(query)
  const [replacement, setReplacement] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  const opened = useRef(query)
  // Select the text only when the bar opens (App keys this component on the overlay seq, so it mounts once per open).
  // Main echoes the query back in every state push while results stream in; reacting to that selected the typed
  // text after a few characters and the next key replaced it.
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
    if (opened.current) void invoke('find.update', { query: opened.current })
  }, [])
  const run = (all: boolean): void => void invoke('find.replace', { query: value, replacement, all })
  return (
    <div className="flex h-full w-full items-center p-1">
      <div
        className="flex h-full w-full flex-col justify-center gap-1 rounded-xl border border-[var(--card-border)] bg-[var(--card)] py-1 pl-3 pr-1"
        style={{ boxShadow: 'var(--shadow-tight)' }}
      >
        <div className="flex min-h-9 items-center gap-1">
          <input
            ref={ref}
            value={value}
            placeholder="Find in page"
            aria-label="Find"
            className="h-8 min-w-0 flex-1 bg-transparent text-[13px] font-medium outline-none placeholder:text-(color:--fg) placeholder:opacity-75"
            onChange={(e) => {
              setValue(e.target.value)
              void invoke('find.update', { query: e.target.value })
            }}
            onKeyDown={(e) => {
              if (isCommitEnter(e)) void invoke(e.shiftKey ? 'find.prev' : 'find.next')
              if (e.key === 'Escape') void invoke('find.close')
            }}
          />
          <span className="shrink-0 px-1 text-[12px] font-medium tabular-nums">{value && !waiting ? `${active}/${matches}` : ''}</span>
          <button className="icon-btn" title="Previous (⇧⌘G)" onClick={() => invoke('find.prev')}>
            <ChevronUp size={16} />
          </button>
          <button className="icon-btn" title="Next (⌘G)" onClick={() => invoke('find.next')}>
            <ChevronDown size={16} />
          </button>
          <button className="icon-btn" title="Close" onClick={() => invoke('find.close')}>
            <X size={16} />
          </button>
        </div>
        {replace && (
          <div className="flex min-h-9 items-center gap-1 border-t border-[var(--card-border)] pt-1">
            <input
              value={replacement}
              placeholder="Replace with"
              aria-label="Replace with"
              className="h-8 min-w-0 flex-1 bg-transparent text-[13px] font-medium outline-none placeholder:text-(color:--fg) placeholder:opacity-75"
              onChange={(e) => setReplacement(e.target.value)}
              onKeyDown={(e) => {
                if (isCommitEnter(e)) run(e.shiftKey)
                if (e.key === 'Escape') void invoke('find.close')
              }}
            />
            {stoppedAt !== undefined && (
              <span role="status" className="shrink-0 text-[11px] font-medium">
                Replaced {stoppedAt}, stopped early
              </span>
            )}
            <button className="rounded-md px-2 py-1 text-[12px] font-semibold hover:bg-[var(--select)]" onClick={() => run(false)}>
              Replace
            </button>
            <button className="rounded-md px-2 py-1 text-[12px] font-semibold hover:bg-[var(--select)]" onClick={() => run(true)}>
              All
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
