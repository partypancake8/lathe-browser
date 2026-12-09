// The blocked pop-ups menu, under the toolbar like Site Settings, opened from the toolbar indicator of the tab in
// front. Each row names where the pop-up would go (its site in bold, the whole address under it); the last row names
// the site that Always allow stores Pop-ups: Allow for. For a moment after the menu opens or its list changes the
// rows take no clicks (main checks the same), so a click aimed at something else cannot land on one.
import { useEffect, useState, type ReactNode } from 'react'
import { AppWindow, ExternalLink, ShieldCheck } from 'lucide-react'
import type { ViewState } from '@shared/types'
import { invoke } from '../common/store'
import { AddressText } from '../common/AddressText'
import { Popover } from './SiteSettings'
import { focusedItem } from '../shell/SplitRow'

/** a little longer than main's MENU_ARM_MS (commands/popups), so an armed row is armed in main too */
const ARM_MS = 650

export function PopupMenu({ vs, itemId }: { vs: ViewState; itemId: string }): ReactNode {
  const rt = vs.window.tabs[itemId]
  const list = rt?.blockedPopups ?? []
  const site = rt?.popupSite ?? ''
  const allowed = Boolean(rt?.popupSiteAllowed)
  const contents = list.map((b) => b.id).join(',') + '|' + String(allowed)
  const [armedFor, setArmedFor] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setArmedFor(contents), ARM_MS)
    return () => clearTimeout(t)
  }, [contents])
  const armed = armedFor === contents
  // the menu belongs to the tab in front: another tab coming to the front closes it
  const inFront = focusedItem(vs)?.id === itemId
  useEffect(() => {
    if (!inFront) void invoke('overlay.close')
  }, [inFront])
  if (!list.length || !inFront) return null
  const row = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left'
  const live = armed ? 'hover:bg-[var(--select)]' : 'cursor-default'
  return (
    <Popover vs={vs} width={380} label="Blocked pop-ups">
      <div className="flex items-center gap-3 border-b border-[var(--card-border)] px-4 py-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--select)]">
          <AppWindow size={18} strokeWidth={1.9} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold">{list.length === 1 ? 'Pop-up blocked' : `${list.length} pop-ups blocked`}</div>
          <div className="text-[12.5px] font-medium">{site ? `${site} tried to open ${list.length === 1 ? 'it' : 'them'} without a click` : 'This page tried to open it without a click'}</div>
        </div>
      </div>
      <div className="min-h-0 overflow-y-auto p-1.5" data-testid="popup-menu" data-armed={armed ? 'yes' : 'no'}>
        {list.map((b) => (
          <button
            key={b.id}
            type="button"
            data-testid="popup-open"
            data-url={b.url}
            className={`${row} ${live}`}
            disabled={!armed}
            title={b.url}
            onClick={() => armed && void invoke('popup.openBlocked', { id: b.id })}
          >
            <ExternalLink size={16} strokeWidth={1.9} className="shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-1 text-[13px] font-semibold">
                <span className="shrink-0">Open pop-up to</span>
                <AddressText url={b.url} path={false} strongHost />
              </span>
              <AddressText url={b.url} query className="text-[12px] font-medium" />
            </span>
          </button>
        ))}
      </div>
      {site && (
        <div className="border-t border-[var(--card-border)] p-1.5">
          {allowed ? (
            <div className={row} data-testid="popup-allowed">
              <ShieldCheck size={16} strokeWidth={1.9} className="shrink-0" />
              <span className="min-w-0 flex-1 text-[13px] font-semibold [overflow-wrap:anywhere]">
                Pop-ups are allowed on <span className="font-bold">{site}</span>
              </span>
            </div>
          ) : (
            <button
              type="button"
              data-testid="popup-allow"
              className={`${row} ${live}`}
              disabled={!armed}
              onClick={() => armed && void invoke('popup.allowSite')}
            >
              <ShieldCheck size={16} strokeWidth={1.9} className="shrink-0" />
              <span className="min-w-0 flex-1 text-[13px] font-semibold [overflow-wrap:anywhere]">
                Always allow pop-ups on <span className="font-bold">{site}</span>
              </span>
            </button>
          )}
        </div>
      )}
    </Popover>
  )
}
