// The keyboard on a focused sidebar row: Return or Space does what a click does, Shift+F10 or the menu key opens the
// row's menu under it, Escape goes back to the page. F6 moves between the page and the sidebar (sidebar.focus).
import type { KeyboardEvent } from 'react'
import type { MenuEntry } from '@shared/types'
import { showMenuAt } from '../../common/menu'
import { invoke } from '../../common/store'

export function rowKeyDown(e: KeyboardEvent<HTMLElement>, activate: () => void, menu: () => MenuEntry[]): void {
  // keys typed in a field inside the row (renaming) are the field's
  if (e.target !== e.currentTarget) return
  if ((e.key === 'Enter' || e.key === ' ') && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault()
    activate()
  } else if ((e.key === 'F10' && e.shiftKey) || e.key === 'ContextMenu') {
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    showMenuAt(menu(), Math.round(r.left + 12), Math.round(r.bottom))
  } else if (e.key === 'Escape') {
    e.preventDefault()
    void invoke('sidebar.focus', { to: 'page' })
  }
}

/** the ring a row shows while it has keyboard focus (never for a mouse click) */
export const FOCUS_RING = 'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]'
