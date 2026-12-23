// Whether the person is in a window. In a window they are not in, swyr refuses an extension's change of the window's
// state, selects a tab for chrome.tabs.update without focusing it, closes an extension's popup instead of showing it,
// and opens a tab for chrome.tabs.create in the background in an already open one when it has recorded no recent user
// action on the extension.
// Closing a tab there is not held back (BUGS.md row 2280).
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

let quiet = false

/**
 * runs an extension's call to open a tab or a window that no recent user action goes with. The library hands the call
 * to platform.ts before `open` returns, which asks openingQuietly() there
 */
export function quietly<T>(open: () => T): T {
  quiet = true
  try {
    return open()
  } finally {
    quiet = false
  }
}

/** what is being opened now must not take the person away from where they are (quietly) */
export const openingQuietly = (): boolean => quiet
