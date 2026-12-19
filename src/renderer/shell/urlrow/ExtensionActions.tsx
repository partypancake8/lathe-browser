// Toolbar extras: one action button per extension of the active profile, at the right end of the toolbar.
// Popups open under the button, right-aligned to it. The blocked count lives in Site Settings.
import { useEffect, type ReactNode } from 'react'
import type { ExtensionRuntime, ViewState } from '@shared/types'
import { invoke } from '../../common/store'
import { activeSpace } from '../../common/theme'
import { focusedItem } from '../SplitRow'
import { startPlatformSync, usePlatform } from './platform'

function ActionButton({ ext, tab }: { ext: ExtensionRuntime; tab?: { enabled?: boolean; iconDataUrl?: string } }): ReactNode {
  const label = ext.actionTitle || ext.name
  // what the extension set for the tab in front wins over what it set for every tab (action.enable / disable, setIcon)
  const enabled = tab?.enabled ?? !ext.actionDisabled
  const icon = tab?.iconDataUrl ?? ext.iconDataUrl
  return (
    <button
      className="icon-btn no-drag shrink-0 disabled:opacity-40"
      data-extension-action={ext.id}
      title={label}
      disabled={!enabled}
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        void invoke('extensions.openPopup', { id: ext.id, anchor: { x: r.left, y: r.top, width: r.width, height: r.height } })
      }}
    >
      {icon ? (
        <img src={icon} alt="" width={16} height={16} draggable={false} className="h-4 w-4 rounded-[3px]" />
      ) : (
        <span className="flex h-[18px] w-[18px] items-center justify-center rounded-[5px] bg-[var(--fg)] text-[11px] font-bold leading-none text-[var(--content)]">
          {(ext.name || '?').trim().charAt(0).toUpperCase()}
        </span>
      )}
    </button>
  )
}

export function ExtensionActions({ vs, divider = false }: { vs: ViewState; divider?: boolean }): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const p = usePlatform((s) => s.p)
  const space = activeSpace(vs)
  const actions = (p?.extensions ?? []).filter((e) => e.enabled && e.hasAction && e.profileId === space?.profileId)
  const active = focusedItem(vs)
  const perTab = active ? vs.window.tabs[active.id]?.extensionActions : undefined
  if (!actions.length) return null
  return (
    <div className="no-drag flex shrink-0 items-center gap-0.5" data-testid="extension-actions">
      {divider && <span className="mx-1 h-4 w-px shrink-0 bg-[var(--card-border)]" aria-hidden />}
      {actions.map((ext) => (
        <ActionButton key={`${ext.profileId}:${ext.id}`} ext={ext} tab={perTab?.[ext.id]} />
      ))}
    </div>
  )
}
