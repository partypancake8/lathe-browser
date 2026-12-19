// The frame of an extension's side panel, docked at the right of the content area: a card like the page's, with a
// header (the extension's icon and name, and a close button) above the extension page, and a drag handle in the gap
// between the page and the panel that sets the panel's width. The page itself is a view the main process places.
import { useMemo, type PointerEvent, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { ViewState } from '@shared/types'
import { invoke } from '../common/store'
import { createPointerDrag } from '../common/drag'

/** height of the header strip (layout/Layout.ts SIDE_PANEL_HEADER) */
export const SIDE_PANEL_HEADER = 36

export function SidePanelFrame({ vs }: { vs: ViewState }): ReactNode {
  const panel = vs.window.sidePanel
  const drag = useMemo(() => createPointerDrag<number>((x) => void invoke('sidePanel.resize', { x })), [])
  if (!panel) return null
  const { frame, divider } = panel
  const onDown = (e: PointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.down(e.clientX)
  }
  const onMove = (e: PointerEvent<HTMLDivElement>): void => drag.move(e.clientX, e.buttons)
  return (
    <>
      <div
        data-side-panel={panel.extensionId}
        className="absolute flex flex-col overflow-hidden rounded-[10px] bg-[var(--content)]"
        style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, boxShadow: 'var(--shadow)' }}
      >
        <div className="no-drag flex shrink-0 items-center gap-2 border-b border-[var(--card-border)] pl-3 pr-1.5" style={{ height: SIDE_PANEL_HEADER }}>
          {panel.iconDataUrl ? (
            <img src={panel.iconDataUrl} alt="" width={16} height={16} draggable={false} className="h-4 w-4 shrink-0 rounded-[3px]" />
          ) : (
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] bg-[var(--fg)] text-[10px] font-bold leading-none text-[var(--content)]">
              {(panel.title || '?').trim().charAt(0).toUpperCase()}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" data-testid="side-panel-title">
            {panel.title}
          </span>
          <button className="icon-btn shrink-0" title="Close side panel" data-testid="side-panel-close" onClick={() => invoke('sidePanel.close')}>
            <X size={15} strokeWidth={1.9} />
          </button>
        </div>
      </div>
      <div
        data-side-panel-divider
        className="no-drag group absolute z-10 flex cursor-col-resize items-center justify-center"
        style={{ left: divider.x, top: divider.y, width: divider.width, height: divider.height }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={drag.end}
        onPointerCancel={drag.end}
        onLostPointerCapture={drag.end}
        onDoubleClick={() => invoke('sidePanel.resize', { width: 380 })}
      >
        <div className="rounded-full bg-[var(--fg)] opacity-0 transition-opacity group-hover:opacity-40" style={{ width: 3, height: 36 }} />
      </div>
    </>
  )
}
