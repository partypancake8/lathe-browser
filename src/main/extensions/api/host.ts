// What the extension API layer needs from swyr's windows and tabs. platform.ts implements it on top of the window
// manager, so the API modules never import the window code itself.
import type { BaseWindow, WebContents, WebContentsView } from 'electron'
import type { Rect, SidePanelRuntime, TabRuntime } from '@shared/types'
import type { GrantedPermissions } from './common'

/** a swyr browser window as the extension APIs see it */
export interface ApiWindow {
  readonly id: number
  readonly win: BaseWindow
  readonly closed: boolean
  readonly incognito: boolean
  /** the focused tab (the focused pane of a split) */
  activeContents(): WebContents | undefined
  /** lay the window out again (the side panel opened, closed or changed size) */
  layout(): void
  /** where the page area ends: the side panel attaches its view into the window's content view */
  addChildView(view: WebContentsView): void
  removeChildView(view: WebContentsView): void
}

export interface ExtensionApiHost {
  test: boolean
  windows(): ApiWindow[]
  windowById(id: number): ApiWindow | undefined
  /** the window a tab is in */
  windowOfTab(wc: WebContents): ApiWindow | undefined
  /** the window in front, whichever it is: what an extension is told goes by lastWindowFor (lastWindow.ts) instead */
  focusedWindow(): ApiWindow | undefined
  /** the tab's position among its window's tabs in sidebar order, or -1 */
  tabIndex(wc: WebContents): number
  /** the tab is pinned (or a favorite) in the sidebar */
  tabPinned(wc: WebContents): boolean
  /** tabs' page zoom changed outside swyr's zoom commands (tabs.setZoom): the toolbar shows the new levels */
  zoomChanged(): void
  /** runtime fields the shell shows for a tab (debugger indicator, tab group, extension buttons) */
  setTabRuntime(wc: WebContents, patch: Partial<Pick<TabRuntime, 'debuggedBy' | 'group' | 'extensionActions'>>): void
  /**
   * tabs.move: put a tab at `index` of its window's tab order (sidebar order, as tabIndex counts), -1 for the end. The
   * tab keeps its section (favorites, pinned, today) and its folder: the index is clamped to the run of tabs it shares
   * them with. Its index before and after, or why it cannot move.
   */
  moveTab(wc: WebContents, index: number): { from: number; to: number } | string
  /** the tab at a position of a window's tab order, its page loaded if it was not; undefined past the end */
  tabAt(w: ApiWindow, index: number): WebContents | undefined
  /** whether a window's tab order has a tab at a position (its page is not loaded) */
  hasTabAt(w: ApiWindow, index: number): boolean
  /** bring a tab to the front of its window without focusing the window */
  activateTab(wc: WebContents): boolean
  /** whether a window shows a space of the profile whose session this is now */
  windowShowsProfileOf(w: ApiWindow, ses: Electron.Session): boolean
  /** the window's side panel as the shell draws it */
  setSidePanelRuntime(w: ApiWindow, panel: SidePanelRuntime | null): void
  /** open a web page in a new foreground tab of a window (or the focused one) */
  openTab(w: ApiWindow | undefined, url: string): Promise<WebContents | undefined>
  closeTab(wc: WebContents): void
  /** unload a background tab (tabs.discard); false when it cannot be unloaded now */
  discardTab(wc: WebContents): Promise<boolean>
  /**
   * ask the person once, in the tab's window, whether an extension may use a powerful API on tabs; the answer is
   * remembered with the extension's settings. Resolves true when allowed.
   */
  askExtensionPermission(tab: WebContents, ext: { id: string; name: string; iconDataUrl?: string }, permission: 'debugger'): Promise<boolean>
  /** the remembered answer for an extension in a profile session, if any */
  extensionPermission(profileSessionOf: WebContents | Electron.Session, extensionId: string, permission: 'debugger'): 'allow' | 'deny' | undefined
  /** the permissions an extension was granted through permissions.request in a profile session (kept with its settings) */
  grantedPermissions(ses: Electron.Session, extensionId: string): GrantedPermissions | undefined
  setGrantedPermissions(ses: Electron.Session, extensionId: string, granted: GrantedPermissions | undefined): void
  /**
   * ask the person, in the permission prompt, whether an extension may have the optional permissions and sites it
   * lists; resolves true when allowed, false when declined or unanswered for the prompt time limit (test runs answer
   * through permission.respond). The prompt shows in the window of the extension page or popup that asked (from), or
   * else the window the person is in or another window of the extension's profile; the window must show that profile
   * and be on screen, or the request is refused (rejects with Chrome's error). No window is brought to the front.
   */
  askOptionalPermissions(ses: Electron.Session, ext: { id: string; name: string; iconDataUrl?: string }, asks: string[], from?: Electron.WebContents): Promise<boolean>
  /** the extension's display name and toolbar icon */
  extensionLabel(ses: Electron.Session, extensionId: string): { name: string; iconDataUrl?: string }
  /** keyboard shortcuts typed in an extension's side panel reach swyr like in a tab */
  wireShortcuts(wc: WebContents, w: ApiWindow): void
  /** the side panel width (settings.sidePanelWidth) */
  sidePanelWidth(): number
  setSidePanelWidth(width: number): void
  /** state changed: broadcast to the shells */
  changed(): void
}

export type { Rect }
