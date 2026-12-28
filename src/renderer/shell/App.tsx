// The shell renders the sidebar, the toolbar above the page and the frame behind the tab views.
import { SpaceIcon } from '../common/SpaceIcon'
import { LatheMark } from '../common/brand/LatheMark'
import { useCallback, useMemo, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { useView, invoke } from '../common/store'
import { spacesOn } from '@shared/ops'
import { SpaceBackground, activeSpace, useSpaceTheme } from '../common/theme'
import { Sidebar } from './Sidebar'
import { SplitDividers, useTabDragWatcher } from './SplitDropZones'
import { DownloadsPanel } from './DownloadsPanel'
import { DownloadNews } from './DownloadNotice'
import { TOOLBAR, Toolbar } from './urlrow/Toolbar'
import { SidePanelFrame } from './SidePanelFrame'
import { createPointerDrag } from '../common/drag'

const INSET = 8

export function App(): ReactNode {
  const vs = useView((s) => s.vs)
  // round 5: a blank window has no space, so it draws on the neutral theme
  const space = vs && !vs.window.blank ? activeSpace(vs) : undefined
  const { dark } = useSpaceTheme(space, vs?.systemDark ?? false)
  /** the space whose name an empty window shows */
  const named = vs && spacesOn(vs.state) ? space : undefined
  const drag = useMemo(() => createPointerDrag<number>((width) => void invoke('sidebar.setWidth', { width })), [])
  useTabDragWatcher()

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.down(e.clientX)
    },
    [drag]
  )
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => drag.move(e.clientX, e.buttons), [drag])

  if (!vs) return <div className="h-full" />
  const visible = vs.window.sidebarVisible
  const width = vs.state.settings.sidebarWidth
  const left = visible ? width : INSET
  const active = vs.state.items.find((i) => i.id === vs.window.activeItemId)
  const split = (vs.window.paneRects?.length ?? 0) > 1
  const showsTab = split || Boolean(active && vs.window.loaded.includes(active.id))
  // an extension side panel takes the right of the content area, beside the page
  const panel = vs.window.sidePanel
  const right = panel ? INSET + panel.frame.width + panel.divider.width : INSET

  return (
    <SpaceBackground space={space} dark={dark} className="h-full w-full overflow-hidden">
      {visible ? (
        <div className="absolute inset-y-0 left-0" style={{ width }}>
          <Sidebar vs={vs} />
          <DownloadsPanel windowId={vs.window.id} />
          <div
            className="no-drag absolute inset-y-0 right-0 z-10 w-[6px] cursor-col-resize"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={drag.end}
            onPointerCancel={drag.end}
            onLostPointerCapture={drag.end}
            onDoubleClick={() => invoke('sidebar.setWidth', { width: 260 })}
          />
        </div>
      ) : (
        <div className="absolute bottom-0 left-0 z-10 w-[6px]" style={{ top: TOOLBAR }} onMouseEnter={() => invoke('sidebar.peek', { show: true })} />
      )}
      <div className="absolute top-0" style={{ left: visible ? width : 0, right: INSET }}>
        <Toolbar vs={vs} />
      </div>
      <div
        className={`absolute overflow-hidden rounded-[10px] ${split ? '' : 'bg-[var(--content)]'}`}
        style={{ left, top: TOOLBAR, right, bottom: INSET, boxShadow: split ? 'none' : 'var(--shadow)' }}
      >
        {!showsTab && (
          <div className="flex h-full flex-col items-center justify-center gap-3">
            <div className="flex items-center gap-1.5 text-[15px] font-semibold">
              {named ? <SpaceIcon name={named.icon} size={16} /> : <LatheMark kind="small" size={16} className="shrink-0" />}
              {named ? named.name : 'lathe'}
            </div>
            <button
              className="flex items-center gap-2 rounded-lg bg-[var(--select)] px-3 py-1.5 text-[13px] font-medium hover:brightness-95"
              onClick={() => invoke('commandbar.open', { mode: 'new' })}
            >
              <Plus size={15} strokeWidth={2} /> New Tab <span className="font-normal">⌘T</span>
            </button>
          </div>
        )}
      </div>
      <SplitDividers vs={vs} />
      <DownloadNews vs={vs} />
      <SidePanelFrame vs={vs} />
    </SpaceBackground>
  )
}
