// The window an extension's call means when it names none, or names the current or the last focused one: of the windows
// the extension can see (those showing its own profile, never a private one), the one the person used last. A window it
// cannot see does not change which window is meant by being in front.
import type { Session } from 'electron'
import type { LibraryContext } from './common'
import type { ApiWindow, ExtensionApiHost } from './host'

/** whether a window can do what it is looked for */
type Takes = (w: ApiWindow) => boolean
let lastUsed: ((ses: Session, takes: Takes) => ApiWindow | undefined) | null = null

/** where the order the windows were used in is read from (set once by platform.ts, from the window manager) */
export function useLastWindow(find: (ses: Session, takes: Takes) => ApiWindow | undefined): void {
  lastUsed = find
}

/** whether the extensions of a profile session can see a window */
export function windowSeenBy(host: ExtensionApiHost, w: ApiWindow | undefined, ses: Session): w is ApiWindow {
  return !!w && !w.closed && !w.win.isDestroyed() && !w.incognito && host.windowShowsProfileOf(w, ses)
}

/** takes: only windows it holds for are looked at */
export function lastWindowFor(host: ExtensionApiHost, ses: Session, takes: Takes = () => true): ApiWindow | undefined {
  const w = lastUsed?.(ses, takes)
  return windowSeenBy(host, w, ses) ? w : undefined
}

/**
 * the library's own calls (windows.getCurrent and getLastFocused, tabs.update, reload, goBack... with no tab id) take the
 * same window. The library notes the focus of each window that held a tab of the profile, also while the window shows
 * another profile: that focus is not noted (windows.onFocusChanged is not sent for it either, see index.ts)
 */
export function followLastWindow(host: ExtensionApiHost, ctx: LibraryContext): void {
  const store = ctx.store
  // null for a window the library does not know yet: untrackedWindow (index.ts) describes it
  store.getLastFocusedWindow = () => {
    const w = lastWindowFor(host, ctx.session)
    return w && store.windows.has(w.win) ? w.win : null
  }
  let noted = store.lastFocusedWindowId
  Object.defineProperty(store, 'lastFocusedWindowId', {
    enumerable: true,
    configurable: true,
    get: () => noted,
    set: (id: number | undefined) => {
      if (id === undefined || windowSeenBy(host, host.windowById(id), ctx.session)) noted = id
    }
  })
}
