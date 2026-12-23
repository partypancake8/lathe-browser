// Whether the person is in a window. Showing or focusing something in a window can bring that window to the front, so
// for an extension swyr does it only in a window the person is in.
import type { BaseWindow } from 'electron'

/**
 * the window, or one that hangs on it (an extension's popup), has the keyboard focus. The hidden windows of a test run
 * never have it: there every window counts
 */
export function personIn(win: BaseWindow, test: boolean): boolean {
  if (win.isDestroyed()) return false
  if (test && !win.isVisible()) return true
  return win.isFocused() || win.getChildWindows().some((c) => c.isFocused())
}
