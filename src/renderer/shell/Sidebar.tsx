// The sidebar: window controls row, Favorites, the space's name, Pinned, Today, bottom bar with the space switcher.
import { SpaceIcon } from '../common/SpaceIcon'
import { useEffect, useRef, useState, type ReactNode, type WheelEvent } from 'react'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  type PointerSensorOptions
} from '@dnd-kit/core'
import { Folder, History } from 'lucide-react'
import type { Item, ViewState } from '@shared/types'
import { itemTitle, spacesOn, windowSpaces } from '@shared/ops'
import { Favicon } from '../common/Favicon'
import { SEP, showMenu } from '../common/menu'
import { invoke, useView } from '../common/store'
import { activeSpace } from '../common/theme'
import { computeDrop, dropCommand, sidebarCollision, useDndUi, type Drop, type DragData } from './sidebar/dnd'
import { FavoritesGrid } from './sidebar/FavoritesGrid'
import { Divider, PinnedList, SpaceHeader } from './sidebar/PinnedList'
import { TodayList } from './sidebar/TodayList'
import { SpaceSwitcher } from './sidebar/SpaceSwitcher'
import { MediaBar } from './MediaBar'
import { UpdateBar } from './UpdateBar'
import { DownloadButton, DownloadNotice } from './DownloadNotice'
import { CaptiveBar } from './CaptiveBar'
import { DefaultBar } from './DefaultBar'
import { SidebarToggle } from './urlrow/Toolbar'

/** pointer drags start after 5 px; Option-drags and drags from inputs or buttons marked data-no-dnd are left alone */
class SidebarPointerSensor extends PointerSensor {
  static activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: ({ nativeEvent: e }: { nativeEvent: PointerEvent }, { onActivation }: PointerSensorOptions): boolean => {
        if (!e.isPrimary || e.button !== 0 || e.altKey) return false
        const el = e.target as HTMLElement | null
        if (el?.closest('input, textarea, select, [data-no-dnd]')) return false
        onActivation?.({ event: e })
        return true
      }
    }
  ]
}

/** ends a live sidebar drag the way the drag library's pointer sensor takes a cancel (it listens on the document) */
const cancelDrag = (): void => void document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, isPrimary: true }))

const SWIPE_THRESHOLD = 110
const SWIPE_QUIET_MS = 220
const SWIPE_MIN_GAP_MS = 380

export function Sidebar({ vs, peek = false }: { vs: ViewState; peek?: boolean }): ReactNode {
  const { state, window: win } = vs
  const space = activeSpace(vs)
  const blank = win.blank === true
  const on = spacesOn(state)
  const spaces = windowSpaces(state, win.activeSpaceId)
  const spaceIndex = spaces.findIndex((s) => s.id === space?.id)

  // ----- space switch animation: slide from the side the new space sits on
  const [anim, setAnim] = useState({ spaceId: space?.id ?? '', index: spaceIndex, dir: 0 })
  if (space && anim.spaceId !== space.id) {
    setAnim({ spaceId: space.id, index: spaceIndex, dir: spaceIndex >= anim.index ? 1 : -1 })
  }

  // ----- two-finger horizontal swipe: accumulate deltaX, one switch per gesture, follow the fingers a little
  const swipe = useRef({ acc: 0, last: 0, locked: false, lockedAt: 0 })
  const [offset, setOffset] = useState(0)
  const settle = useRef<number | null>(null)
  useEffect(() => () => {
    if (settle.current) window.clearTimeout(settle.current)
  }, [])
  const onWheel = (e: WheelEvent): void => {
    const now = performance.now()
    const g = swipe.current
    if (now - g.last > SWIPE_QUIET_MS) {
      g.acc = 0
      if (now - g.lockedAt > SWIPE_MIN_GAP_MS) g.locked = false
    }
    g.last = now
    if (settle.current) window.clearTimeout(settle.current)
    settle.current = window.setTimeout(() => {
      swipe.current.acc = 0
      setOffset(0)
    }, SWIPE_QUIET_MS)
    if (g.locked) return
    if (Math.abs(e.deltaX) < 1.2 * Math.abs(e.deltaY)) return
    if (spaces.length < 2) return
    g.acc += e.deltaX
    setOffset(Math.max(-28, Math.min(28, -g.acc * 0.22)))
    if (Math.abs(g.acc) >= SWIPE_THRESHOLD) {
      void invoke(g.acc > 0 ? 'space.next' : 'space.prev')
      g.locked = true
      g.lockedAt = now
      g.acc = 0
      setOffset(0)
    }
  }

  // ----- drag and drop
  const sensors = useSensors(useSensor(SidebarPointerSensor, { activationConstraint: { distance: 5 } }))
  const start = useRef({ x: 0, y: 0 })
  const lastDrop = useRef<Drop | null>(null)
  const pointer = useRef({ x: 0, y: 0 })
  const expandTimer = useRef<{ id: string; timer: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState<DragData | null>(null)

  const clearExpand = (): void => {
    if (expandTimer.current) window.clearTimeout(expandTimer.current.timer)
    expandTimer.current = null
  }
  const resetDrag = (): void => {
    clearExpand()
    lastDrop.current = null
    setDragging(null)
    useDndUi.setState({ indicator: null, activeId: null, endedAt: Date.now() })
    useView.setState({ draggingItemId: null })
  }

  // a drag always ends cleanly. The drag library keeps its pointer listeners on the document until pointerup, Escape or
  // pointercancel and has no cleanup when its context unmounts: hiding the sidebar mid-drag would leave the drag (and
  // the split drop zones it shows) alive, and the release later would run this unmounted sidebar's drop. So a drag is
  // cancelled the way the library takes it (a pointercancel on the document) when the sidebar goes away or the window
  // loses focus, and an unmounted sidebar drops nothing
  const alive = useRef(true)
  const dragLive = dragging !== null
  useEffect(() => {
    if (!dragLive) return
    window.addEventListener('blur', cancelDrag)
    return () => window.removeEventListener('blur', cancelDrag)
  }, [dragLive])
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      if (useDndUi.getState().activeId === null && useView.getState().draggingItemId === null) return
      cancelDrag()
      clearExpand()
      lastDrop.current = null
      useDndUi.setState({ indicator: null, activeId: null, endedAt: Date.now() })
      useView.setState({ draggingItemId: null })
    }
  }, [])

  const onDragStart = (e: DragStartEvent): void => {
    const ev = e.activatorEvent as PointerEvent
    start.current = { x: ev.clientX, y: ev.clientY }
    pointer.current = { ...start.current }
    const data = e.active.data.current as DragData | undefined
    setDragging(data ?? null)
    useDndUi.setState({ activeId: String(e.active.id), indicator: null })
    if (data?.kind === 'item') {
      useView.setState({ draggingItemId: data.itemId })
      window.dispatchEvent(new CustomEvent('swyr:item-drag', { detail: { itemId: data.itemId } }))
    }
  }

  /** recompute the drop target and indicator; `over` from dnd-kit can lag one move behind, so onDragOver and onDragEnd also call this */
  const track = (e: DragMoveEvent | DragOverEvent | DragEndEvent): Drop | null => {
    const data = e.active.data.current as DragData | undefined
    if (data?.kind !== 'item' || !space) return null
    const moving = state.items.find((i) => i.id === data.itemId)
    const over = e.over
    if (!moving || !over || !over.data.current) {
      lastDrop.current = null
      clearExpand()
      if (useDndUi.getState().indicator) useDndUi.setState({ indicator: null })
      return null
    }
    const r = over.rect
    const fx = r.width ? (pointer.current.x - r.left) / r.width : 0.5
    const fy = r.height ? (pointer.current.y - r.top) / r.height : 0.5
    const res = computeDrop(state, space, moving, { data: over.data.current as DragData, fx, fy }, String(over.id))
    lastDrop.current = res?.drop ?? null
    const prev = useDndUi.getState().indicator
    const next = res?.indicator ?? null
    if (prev?.overId !== next?.overId || prev?.position !== next?.position || prev?.depth !== next?.depth) useDndUi.setState({ indicator: next })
    // hovering a collapsed folder opens it
    const target = res?.drop.type === 'move' && res.indicator.position === 'inside' ? res.drop.parentId : null
    const folder = target ? state.items.find((i) => i.id === target) : undefined
    if (folder?.collapsed) {
      if (expandTimer.current?.id !== folder.id) {
        clearExpand()
        expandTimer.current = { id: folder.id, timer: window.setTimeout(() => void invoke('folder.toggle', { itemId: folder.id, collapsed: false }), 650) }
      }
    } else clearExpand()
    return lastDrop.current
  }

  const onDragMove = (e: DragMoveEvent): void => {
    pointer.current = { x: start.current.x + e.delta.x, y: start.current.y + e.delta.y }
    track(e)
  }

  const onDragEnd = (e: DragEndEvent): void => {
    if (!alive.current) return resetDrag()
    const data = e.active.data.current as DragData | undefined
    pointer.current = { x: start.current.x + e.delta.x, y: start.current.y + e.delta.y }
    const drop = data?.kind === 'item' ? track(e) : null
    if (data?.kind === 'space') {
      const overData = e.over?.data.current as DragData | undefined
      if (overData?.kind === 'space' && overData.spaceId !== data.spaceId) {
        const index = spaces.findIndex((s) => s.id === overData.spaceId)
        if (index >= 0) void invoke('space.reorder', { id: data.spaceId, index })
      }
    } else if (data?.kind === 'item' && space) {
      const moving = state.items.find((i) => i.id === data.itemId)
      const cmd = moving && drop ? dropCommand(moving, drop, space) : null
      if (cmd) void invoke(cmd.command, cmd.payload)
      else if (!e.over) {
        // dropped outside the sidebar, e.g. on the page: drop zones elsewhere (split view) can take it
        const width = rootRef.current?.getBoundingClientRect().right ?? 0
        if (pointer.current.x > width) {
          window.dispatchEvent(new CustomEvent('swyr:item-drop', { detail: { itemId: data.itemId, clientX: pointer.current.x, clientY: pointer.current.y } }))
        }
      }
    }
    resetDrag()
  }

  const dragItem = dragging?.kind === 'item' ? state.items.find((i) => i.id === dragging.itemId) : undefined
  const dragSpace = dragging?.kind === 'space' ? state.spaces.find((s) => s.id === dragging.spaceId) : undefined

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={sidebarCollision}
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragOver={track}
      onDragEnd={onDragEnd}
      onDragCancel={resetDrag}
    >
      <div ref={rootRef} data-sidebar-root data-blank-window={blank ? '' : undefined} className="flex h-full flex-col px-2 pb-2" onWheel={onWheel}>
        <div className="drag flex h-10 shrink-0 items-center gap-0.5" style={{ paddingLeft: win.fullscreen ? 2 : 72 }}>
          <SidebarToggle shown />
          <div className="flex-1" />
          {space?.incognito && <span className="rounded-md bg-[#17181c] px-1.5 py-0.5 text-[11px] font-bold text-white">Private</span>}
        </div>

        <div
          className="mt-1 flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden"
          onContextMenu={(e) =>
            showMenu(
              blank
                ? [{ label: 'New Tab', command: 'commandbar.open', payload: { mode: 'new' } }]
                : [
                { label: 'New Tab', command: 'commandbar.open', payload: { mode: 'new' } },
                { label: 'New Folder', command: 'folder.new', payload: { name: 'New Folder', rename: true } },
                // round 3b
                { label: 'New Note', command: 'note.new' },
                { label: 'New Canvas', command: 'canvas.new' },
                { label: 'New Live Folder…', command: 'liveFolder.editor' },
                SEP,
                // a private window makes no spaces
                ...(win.incognito || !on ? [] : [{ label: 'New Space', command: 'space.new' }]),
                on ? { label: 'Edit Space…', command: 'space.edit', payload: { id: space?.id } } : { label: 'Edit Colours…', command: 'theme.edit' },
                SEP,
                { label: 'Archive All Today Tabs', command: 'tab.archiveAllToday' },
                { label: 'Open Library', command: 'library.open' }
              ],
              e
            )
          }
        >
          {space && (
            <div
              key={anim.spaceId}
              className={`flex min-h-full flex-col ${anim.dir > 0 ? 'space-in-next' : anim.dir < 0 ? 'space-in-prev' : ''}`}
              style={{ transform: offset ? `translateX(${offset}px)` : undefined, transition: offset ? 'none' : 'transform 0.2s ease-out' }}
            >
              {!blank && (
                <>
                  <FavoritesGrid vs={vs} space={space} />
                  {on && <SpaceHeader space={space} />}
                  <PinnedList vs={vs} space={space} />
                  <Divider
                    hasToday={vs.state.items.some((i) => i.spaceId === space.id && i.section === 'today' && i.blankWindow === undefined && i.windowKey === win.windowKey)}
                    line={on || vs.state.items.some((i) => (i.section === 'pinned' && i.spaceId === space.id) || (i.section === 'favorites' && i.profileId === space.profileId))}
                  />
                </>
              )}
              <TodayList vs={vs} space={space} />
            </div>
          )}
        </div>

        <MediaBar vs={vs} />
        <CaptiveBar />
        <DefaultBar />
        <UpdateBar />
        {/* (with the sidebar over the page the toolbar has it) */}
        {!peek && <DownloadNotice vs={vs} />}
        <div className="flex h-10 shrink-0 items-center gap-1 pt-1">
          <button className="icon-btn" title="Archive" onClick={() => invoke('archive.open')} onContextMenu={(e) => showMenu([{ label: 'Open Library', command: 'library.open' }], e)}>
            <History size={16} strokeWidth={1.9} />
          </button>
          {blank || !on ? <div className="flex-1" /> : <SpaceSwitcher vs={vs} />}
          <DownloadButton vs={vs} />
        </div>
        {peek && <div className="sr-only">sidebar preview</div>}
      </div>
      <DragOverlay dropAnimation={null}>
        {dragItem ? <DragGhost item={dragItem} /> : dragSpace ? <div className="flex h-7 min-w-7 items-center justify-center rounded-full bg-[var(--tile-active)] px-1 text-[14px] shadow-lg"><SpaceIcon name={dragSpace.icon} size={14} /></div> : null}
      </DragOverlay>
    </DndContext>
  )
}

function DragGhost({ item }: { item: Item }): ReactNode {
  if (item.section === 'favorites') {
    return (
      <div className="flex h-[var(--sb-tile-h)] w-16 items-center justify-center rounded-[var(--sb-radius)] bg-[var(--card)] shadow-lg ring-1 ring-[var(--card-border)]">
        <Favicon item={item} size={16} />
      </div>
    )
  }
  return (
    <div className="sb-row w-[220px] bg-[var(--card)] px-2.5 shadow-lg ring-1 ring-[var(--card-border)]">
      {item.kind === 'folder' ? <Folder size={16} strokeWidth={1.9} /> : <Favicon item={item} size={16} />}
      <span className="sb-title min-w-0 flex-1 truncate font-semibold">{itemTitle(item)}</span>
    </div>
  )
}
