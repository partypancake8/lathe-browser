// A count, per window, of panels and sheets of the system's that swyr's own code shows there and reports here. Examples:
// the save panel of a download, "Leave this page?". It knows of no others: a page's file chooser and the print dialog,
// for example, are not counted.
import type { BaseWindow } from 'electron'

const open = new WeakMap<BaseWindow, { panels: number }>()
let onEnd: ((win: BaseWindow) => void) | null = null

/** count a panel that goes up on this window (none: nothing is counted); call what it returns when the panel is gone */
export function panelOpens(win: BaseWindow | null | undefined): () => void {
  if (!win) return () => undefined
  const count = open.get(win) ?? { panels: 0 }
  open.set(win, count)
  count.panels++
  // (a panel that is left without an answer does not keep its window)
  const ref = new WeakRef(win)
  let gone = false
  return () => {
    if (gone) return
    gone = true
    if (--count.panels) return
    const w = ref.deref()
    if (w) onEnd?.(w)
  }
}

/** a panel on this window that was just asked for, counted until its answer */
export function whilePanel<T>(win: BaseWindow, answer: Promise<T>): Promise<T> {
  return answer.finally(panelOpens(win))
}

/** whether a counted panel is up on this window */
export function panelOver(win: BaseWindow): boolean {
  return Boolean(open.get(win)?.panels)
}

/** told when the last counted panel on a window is gone (sitesettings/PermissionPrompts.ts) */
export function onPanelsGone(fn: (win: BaseWindow) => void): void {
  onEnd = fn
}
