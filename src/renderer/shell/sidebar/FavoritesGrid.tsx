// Favorites: icon tiles in balanced rows that share the full width (see favoritesLayout), shared by every space of a profile.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useDroppable } from '@dnd-kit/core'
import { CornerUpLeft } from 'lucide-react'
import type { Item, MenuEntry, Space, ViewState } from '@shared/types'
import { favoritesRows, FAV_GAP } from '@shared/favoritesLayout'
import { awayFromPinned, favoritesFor, itemTitle } from '@shared/ops'
import { Favicon } from '../../common/Favicon'
import { IconOrMark } from '../../common/brand/LatheMark'
import { SEP, showMenu } from '../../common/menu'
import { invoke } from '../../common/store'
import { FOCUS_RING, rowKeyDown } from './keys'
import { useDndUi, zoneDndId, type DragData } from './dnd'
import { useItemDnd } from './TabRow'

function favoriteMenu(item: Item): MenuEntry[] {
  return [
    { label: 'Open', command: 'tab.activate', payload: { id: item.id } },
    { label: 'Rename…', command: 'tab.rename', payload: { itemId: item.id } },
    ...(awayFromPinned(item) ? [{ label: 'Go Back to Pinned URL', command: 'tab.resetToPinnedUrl', payload: { itemId: item.id } }] : []),
    SEP,
    { label: 'Remove from Favorites', command: 'tab.unfavorite', payload: { itemId: item.id } },
    { label: 'Copy URL', command: 'item.copyUrl', payload: { itemId: item.id } },
    SEP,
    { label: 'Unload', command: 'tab.close', payload: { id: item.id }, enabled: true }
  ]
}

function Tile({ item, vs }: { item: Item; vs: ViewState }): ReactNode {
  const win = vs.window
  const active = item.id === win.activeItemId
  const loaded = win.loaded.includes(item.id)
  const loading = loaded && Boolean(win.tabs[item.id]?.loading)
  const away = awayFromPinned(item)
  const dnd = useItemDnd(item)
  const ind = dnd.indicator
  return (
    <div
      ref={dnd.ref}
      {...dnd.attributes}
      {...dnd.listeners}
      {...dnd.nativeDrag}
      role="button"
      tabIndex={0}
      title={itemTitle(item)}
      aria-label={itemTitle(item)}
      aria-current={active ? 'page' : undefined}
      className={`group no-drag relative flex h-[var(--sb-tile-h)] min-w-0 flex-1 items-center justify-center rounded-[var(--sb-radius)] outline-none ${FOCUS_RING} ${
        active
          ? 'bg-[color-mix(in_srgb,var(--accent)_24%,var(--tile-active))] shadow-sm ring-2 ring-inset ring-[color-mix(in_srgb,var(--accent)_80%,transparent)]'
          : 'bg-[var(--tile)] hover:bg-[var(--row-active)]'
      } ${dnd.isDragging ? 'opacity-40' : ''}`}
      onMouseDown={(e) => {
        if (e.button === 0) void invoke('tab.activate', { id: item.id })
      }}
      onContextMenu={(e) => showMenu(favoriteMenu(item), e)}
      onKeyDown={(e) => rowKeyDown(e, () => void invoke('tab.activate', { id: item.id }), () => favoriteMenu(item))}
      data-item={item.id} data-item-id={item.id}
      data-section="favorites"
    >
      {/* flex, as in a tab row: a plain span is a line of text, which leaves room for descenders under the icon */}
      <span className="flex" style={{ opacity: loaded || active ? 1 : 0.8 }}>
        <IconOrMark kind={loading ? 'turn' : null}>
          <Favicon item={item} size={16} />
        </IconOrMark>
      </span>
      {away && (
        <button
          data-no-dnd
          className="absolute right-1 top-1 hidden h-4 w-4 items-center justify-center rounded-full bg-[var(--card)] shadow-sm group-hover:flex group-focus-within:flex"
          title="Back to pinned URL"
          aria-label="Back to pinned URL"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation()
            void invoke('tab.resetToPinnedUrl', { itemId: item.id })
          }}
        >
          <CornerUpLeft size={10} strokeWidth={2.4} />
        </button>
      )}
      {ind && ind.position !== 'inside' && (
        <span className="pointer-events-none absolute inset-y-1 w-[2px] rounded-full bg-[var(--accent)]" style={ind.position === 'before' ? { left: -4 } : { right: -4 }} />
      )}
    </div>
  )
}

export function FavoritesGrid({ vs, space }: { vs: ViewState; space: Space }): ReactNode {
  const data: DragData = { kind: 'zone', zone: 'favorites' }
  const zone = useDroppable({ id: zoneDndId('favorites'), data })
  const dragging = useDndUi((s) => s.activeId !== null && s.activeId.startsWith('item:'))
  const zoneOn = useDndUi((s) => s.indicator?.overId === zoneDndId('favorites'))
  const favorites = favoritesFor(vs.state, space.profileId)
  const gridRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(236)
  useLayoutEffect(() => {
    const el = gridRef.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [favorites.length > 0])
  if (!favorites.length && !dragging) return <div ref={zone.setNodeRef} />
  return (
    <div ref={zone.setNodeRef} className={`mb-1.5 rounded-xl ${zoneOn && favorites.length ? 'bg-[var(--row-hover)]' : ''}`} data-section="favorites">
      {favorites.length ? (
        <div ref={gridRef} className="flex flex-col" style={{ gap: FAV_GAP }}>
          {favoritesRows(favorites.length, width).map((n, r, rows) => {
            const start = rows.slice(0, r).reduce((a, b) => a + b, 0)
            return (
              <div key={r} className="flex" style={{ gap: FAV_GAP }}>
                {favorites.slice(start, start + n).map((f) => (
                  <Tile key={f.id} item={f} vs={vs} />
                ))}
              </div>
            )
          })}
        </div>
      ) : (
        <div className={`drop-zone flex h-[var(--sb-tile-h)] items-center justify-center text-[12px] font-semibold ${zoneOn ? 'drop-zone-on' : ''}`}>Drop here to add to Favorites</div>
      )}
    </div>
  )
}
