// The Today section: the New Tab row, then the unpinned tabs; the whole area below the divider is a drop zone.
import type { ReactNode } from 'react'
import { useDroppable } from '@dnd-kit/core'
import { Plus } from 'lucide-react'
import type { Space, ViewState } from '@shared/types'
import { blankItems, sectionItems } from '@shared/ops'
import { invoke } from '../../common/store'
import { useDndUi, zoneDndId, type DragData } from './dnd'
import { ROW_PAD, TabRow } from './TabRow'

export function TodayList({ vs, space }: { vs: ViewState; space: Space }): ReactNode {
  const data: DragData = { kind: 'zone', zone: 'today' }
  const zone = useDroppable({ id: zoneDndId('today'), data })
  const zoneOn = useDndUi((s) => s.indicator?.overId === zoneDndId('today'))
  // a window lists only the tabs it owns
  const today = vs.window.blank ? blankItems(vs.state, vs.window.id) : sectionItems(vs.state, space.id, 'today', vs.window.windowKey)
  return (
    <div ref={zone.setNodeRef} className={`sb-list min-h-16 flex-1 rounded-lg ${zoneOn ? 'bg-[var(--row-hover)]' : ''}`} data-section="today">
      <button
        data-no-dnd
        data-new-tab
        className="sb-row sb-muted no-drag text-left hover:bg-[var(--row-hover)]"
        style={{ paddingLeft: ROW_PAD }}
        onClick={() => invoke('commandbar.open', { mode: 'new' })}
      >
        <Plus size={16} strokeWidth={1.9} className="shrink-0" />
        <span className="sb-title">New Tab</span>
      </button>
      {today.map((it) => (
        <TabRow key={it.id} item={it} depth={0} vs={vs} space={space} />
      ))}
      <div className="flex-1" />
    </div>
  )
}
