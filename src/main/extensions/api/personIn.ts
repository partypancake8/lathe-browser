// Whether the person is in a window. In a window they are not in, swyr refuses an extension's change of the window's
// state, selects a tab for chrome.tabs.update without focusing it, and closes an extension's popup instead of showing
// it. Opening a tab or a window and closing a tab are not held back (BUGS.md row 2144).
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
