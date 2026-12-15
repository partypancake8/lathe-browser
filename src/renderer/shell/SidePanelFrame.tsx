// The frame of an extension's side panel, docked at the right of the content area: a card like the page's, with a
// header (the extension's icon and name, and a close button) above the extension page, and a drag handle in the gap
// between the page and the panel that sets the panel's width. The page itself is a view the main process places.
import { useRef, type PointerEvent, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { ViewState } from '@shared/types'
import { invoke } from '../common/store'

/** height of the header strip (layout/Layout.ts SIDE_PANEL_HEADER) */
export const SIDE_PANEL_HEADER = 36

export function SidePanelFrame({ vs }: { vs: ViewState }): ReactNode {
  const panel = vs.window.sidePanel
  const drag = useRef<{ raf: number; x: number } | null>(null)
  if (!panel) return null
  const { frame, divider } = panel
  const send = (): void => {
    const d = drag.current
    if (!d || d.raf) return
    d.raf = requestAnimationFrame(() => {
      if (!drag.current) return
      drag.current.raf = 0
      void invoke('sidePanel.resize', { x: drag.current.x })
    })
  }
  const onDown = (e: PointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { raf: 0, x: e.clientX }
  }
  const onMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (!drag.current) return
    drag.current.x = e.clientX
    send()
  }
  const onUp = (): void => {
    const d = drag.current
    if (d?.raf) cancelAnimationFrame(d.raf)
    drag.current = null
    if (d) void invoke('sidePanel.resize', { x: d.x })
  }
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
        onPointerUp={onUp}
        onDoubleClick={() => invoke('sidePanel.resize', { width: 380 })}
      >
        <div className="rounded-full bg-[var(--fg)] opacity-0 transition-opacity group-hover:opacity-40" style={{ width: 3, height: 36 }} />
      </div>
    </>
  )
}
