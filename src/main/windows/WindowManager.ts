// The app core: owns the store, the windows and the shared services.
import { app, nativeTheme, screen, type WebContents } from 'electron'
import type { Item, Rect, SavedWindow } from '@shared/types'
import { isPrivateItem, onlySpace, regularSpaces, spaceById, spacesOn } from '@shared/ops'
import { Store } from '../state/Store'
import type { TabPage } from '../state/tabHistories'
import { Commands } from '../commands/Commands'
import { openTabAt, registerBuiltins } from '../commands/builtins'
import { Shortcuts } from '../shortcuts/Shortcuts'
import { ContextMenus } from '../menu/ContextMenus'
import { AppMenu } from '../menu/Menu'
import { SwyrWindow, type WindowOptions } from './SwyrWindow'
import { appQuitting, onUrgentMark, urgentQuitMarked } from '../util/QuitGuard'
import { runStep } from '../util/errorLog'
import { newId } from '../util/id'
import { SparePage } from '../views/SparePage'
import { UNLOAD_RSS_MB } from '../views/TabViews'
import { profileSession } from '../profiles/Profiles'
// round 2a
import { reconcileSplits, registerSplitCommands } from '../commands/split'
import { registerMediaCommands } from '../media/Media'
import { registerPopupCommands } from '../commands/popups'
import { registerFileCommands } from '../commands/files'
import { registerBookmarkCommands } from '../commands/bookmarks'

/** what a window showed (Core.shownNow) */
interface ShownWindow {
  spaceId: string
  activeItemId: string | null
}

/** how long the restored windows that go into full screen wait for the other windows' sidebars, and for each other */
const FULL_WAIT_MS = 4000

export class Core {
  readonly store: Store
  readonly commands: Commands
  readonly shortcuts: Shortcuts
  readonly contextMenus: ContextMenus
  readonly menu: AppMenu
  /** every window made and not yet forgotten (onWindowClosed), a closing one included */
  private readonly made: SwyrWindow[] = []
  readonly test = process.env.SWYR_TEST === '1'
  private focused: SwyrWindow | null = null
  /** the windows made, front to back: a new one, and one the person comes to, is in front */
  private readonly stack: SwyrWindow[] = []
  private rememberQueued = false
  /** while a quit asks its pages: what each window showed when it began (see rememberWindows) */
  quitShown: Map<SwyrWindow, ShownWindow> | null = null
  /** at launch: the restored windows not shown yet. Those that go into full screen wait for them */
  private readonly unseen = new Set<SwyrWindow>()
  /** the restored windows that are not shown while the person is in another app (holdBack) */
  private readonly held = new Set<SwyrWindow>()
  /** swyr was the active app at some moment since the launch */
  private wasActive = false
  /** at launch: the windows that still go into full screen, the one going there now, and the last that did (nextFull) */
  private toFull: SwyrWindow[] = []
  private goingFull: SwyrWindow | null = null
  private wentFull: SwyrWindow | null = null
  /** the main windows open when an urgent quit was marked, the one in front first (see rememberWindows) */
  private atMark: Map<SwyrWindow, SavedWindow> | null = null
  /** forgets a private profile (its space, tabs and session); called when the last window showing it has closed */
  onPrivateClosed: ((profileId: string) => void) | null = null
  /** the windows of the last run are made: a window opened for a menu command any sooner would be one too many */
  windowsBack = false
  /** the page made ahead for the next new tab */
  readonly spare = new SparePage(UNLOAD_RSS_MB)
  private broadcastQueued = false
  /** the windows due to be sent the state on their own (scheduleSend) */
  private readonly sendQueued = new Set<SwyrWindow>()
  /** at launch: the keys of the windows still to be made, whose Today items wait for them */
  private coming = new Set<string>()
  /** the key of a Today item that comes with no regular window open: that of the last one, whose tabs are still there.
   *  The next window takes them all (createWindow) */
  private nextKey = newId('window')
  /**
   * pages of one item in several windows: the window whose page the item was last written from (see speaker); null when
   * that window closed and the item has not taken over another window's page yet (settleSpeaker)
   */
  private readonly spoke = new Map<string, SwyrWindow | null>()
  /**
   * the tabs whose page in some window was made while another window had one too: what the item keeps can be another
   * window's then, so a window goes by its own page (SwyrWindow.asShown), until a page is made with no other there
   */
  readonly severalPages = new Set<string>()
  /**
   * the page an item's icon was named by, for an icon from a page without an address host: only its address tells it from
   * other such pages (SwyrWindow.ownPage). It holds while the item keeps that icon, and is not saved
   */
  readonly iconPage = new WeakMap<Item, { icon: string; url: string }>()
  private straysQueued = false
  private idleWaiters: Array<() => void> = []

  constructor() {
    this.store = new Store()
    this.commands = new Commands(this)
    registerBuiltins(this.commands)
    registerSplitCommands(this.commands)
    registerMediaCommands(this.commands)
    registerPopupCommands(this.commands)
    registerFileCommands(this.commands)
    registerBookmarkCommands(this.commands)
    this.shortcuts = new Shortcuts(this)
    this.contextMenus = new ContextMenus(this)
    this.menu = new AppMenu(this)
    let spaces = spacesOn(this.store.state)
    this.store.onChange(() => {
      if (spaces !== spacesOn(this.store.state)) {
        spaces = !spaces
        this.shortcuts.reloadBindings()
      }
      this.settleOwners()
      reconcileSplits(this)
      this.keepWindowsOnSpaces()
      this.queueStrays()
      this.scheduleBroadcast()
    })
    nativeTheme.on('updated', () => this.scheduleBroadcast())
    this.active()
    app.on('did-become-active', () => this.comeBack())
    onUrgentMark(() => {
      const open = this.openMain()
      // marked again with every window closed already: the ones noted before still count
      if (open.length) this.atMark = new Map(open.map((w) => [w, this.savedEntry(w)]))
    })
  }

  /**
   * the open windows. A window whose native window is already destroyed (it is closing: its 'closed' handler has not
   * finished) is left out, so nothing that lists the windows (the state broadcast, the test hook's getState, menus)
   * reads a destroyed window
   */
  get windows(): SwyrWindow[] {
    return this.made.filter((w) => !w.closed && !w.win.isDestroyed())
  }

  /** the open regular windows: no private and no blank one */
  regularWindows(): SwyrWindow[] {
    return this.windows.filter((w) => w.key !== undefined)
  }

  /**
   * the other regular window whose own list this item is in, if it is in one. The tabs the last regular window left
   * are in no open window: a regular one opens for them and has them all.
   * One of a window closed under the mark of an update or a shutdown, which keeps its tabs for the next launch, joins
   * the list of `w`, or of the window homeKey names for a blank one
   */
  homeOf(item: Item, w: SwyrWindow): SwyrWindow | undefined {
    if (w.lists(item) || !w.mayShowItem(item) || item.blankWindow !== undefined) return undefined
    const open = this.regularWindows()
    const home = open.find((x) => x.key === item.windowKey)
    if (home || appQuitting()) return home
    if (open.length) {
      const key = this.homeKey(w)
      const root = this.store.state.items.find((i) => i.id === item.parentId) ?? item
      for (const i of this.store.state.items) if (i === root || i.parentId === root.id) i.windowKey = key
      this.store.changed()
      return w.key === key ? undefined : open.find((x) => x.key === key)
    }
    return this.createWindow({ spaceId: item.spaceId ?? undefined })
  }

  /**
   * the window whose page writes the address, title and icon kept in an item. A tab in one window's own list: that
   * window. A pinned tab or a favorite (every window has its own page of it): a window with it on screen, and of
   * several the one where the person last selected it, sent it somewhere or came to it; with none on screen, the one
   * that wrote it last. The others keep their page and write nothing. Each shows its own page's address and title
   * (SwyrWindow.asShown)
   */
  speaker(item: Item): SwyrWindow | undefined {
    if (item.blankWindow !== undefined) return this.windows.find((w) => w.id === item.blankWindow)
    if (item.windowKey !== undefined) return this.windows.find((w) => w.key === item.windowKey)
    const having = this.windows.filter((w) => w.tabs.get(item.id))
    const seen = having.filter((w) => w.tabs.visible().includes(item.id))
    const last = this.spoke.get(item.id)
    if (!seen.length && last && having.includes(last)) return last
    return (seen.length ? seen : having).sort((a, b) => (b.shownAt.get(item.id) ?? 0) - (a.shownAt.get(item.id) ?? 0))[0]
  }

  /** a window makes its page of an item */
  notePage(w: SwyrWindow, id: string): void {
    if (this.windows.some((x) => x !== w && x.tabs.get(id))) this.severalPages.add(id)
    else this.severalPages.delete(id)
  }

  /** the person sent this window's page of an item somewhere: from now on the item follows that page */
  speaksFor(w: SwyrWindow, item: Item): void {
    w.noteShown(item.id)
    this.spoke.set(item.id, w)
  }

  /**
   * another window's page speaks for the item than before: the item takes over what that page shows, once it is loaded.
   * With no page of a shared tab left in an open window (a favorite unloaded) its note goes: the next window to load it
   * starts from what the item keeps. (The speaker of a tab in one window's own list is that window, with a page or not,
   * so a note of such a tab can stay)
   */
  settleSpeaker(item: Item): void {
    if (item.kind !== 'tab') return
    const w = this.speaker(item)
    const before = this.spoke.get(item.id)
    if (!w) this.spoke.delete(item.id)
    if (!w || w === before) return
    const several = this.windows.filter((x) => x.tabs.get(item.id)).length > 1
    if (before === undefined && !several) return
    if (!w.tabs.loadedPage(item.id)) return
    if (several) this.spoke.set(item.id, w)
    else this.spoke.delete(item.id)
    const shown = w.ownPage(item)
    const own = w.tabs.icons.get(item.id)
    if (own?.icon && !own.host) this.iconPage.set(item, { icon: own.icon, url: own.url })
    if (shown.url === item.url && shown.title === item.title && shown.favicon === item.favicon && shown.faviconHost === item.faviconHost) return
    item.url = shown.url
    item.title = shown.title
    item.favicon = shown.favicon
    if (shown.faviconHost === undefined) delete item.faviconHost
    else item.faviconHost = shown.faviconHost
    this.store.changed()
  }

  /**
   * a closed window is let go of; what it wrote last goes over to another window's page of the item, if there is one. An
   * item still waiting for that when no open window has a page of it any more waits no longer
   */
  private forgetSpeaker(w: SwyrWindow): void {
    let left = false
    for (const [id, last] of this.spoke) {
      if (last !== w && last !== null) continue
      if (this.windows.some((x) => x.tabs.get(id))) {
        this.spoke.set(id, null)
        left = true
      } else this.spoke.delete(id)
    }
    // (a window closing for a quit or under an urgent mark schedules no takeover here; another update may still make it)
    if (left && !appQuitting() && !urgentQuitMarked()) this.scheduleBroadcast()
  }

  private settleSpeakers(): void {
    if (this.windows.length < 2 && !this.spoke.size) return
    const ids = new Set([...this.spoke.keys(), ...this.windows.flatMap((w) => [...w.tabs.views.keys()])])
    const byId = new Map(this.store.state.items.map((i) => [i.id, i]))
    for (const id of ids) {
      const item = byId.get(id)
      if (item) this.settleSpeaker(item)
      else this.spoke.delete(id)
    }
  }

  /**
   * a page whose tab the window lists no more ends (one a blank window had of a tab unpinned or moved to a space
   * there): nothing here would lead to it, and it would go on running and playing. A window that shows it goes on to
   * another tab first. A pinned tab or a favorite another window has loaded stays shared (openElsewhere in builtins.ts),
   * so its page there stays
   */
  endStrays(): void {
    if (appQuitting()) return
    const byId = new Map(this.store.state.items.map((i) => [i.id, i]))
    for (const w of this.windows) {
      for (const id of [...w.tabs.views.keys()]) {
        const item = byId.get(id)
        if (!item || w.lists(item)) continue
        if (w.activeItemId && (w.activeItemId === id || w.activeItemId === item.parentId)) {
          w.activeItemId = null
          w.lastActiveBySpace.delete(w.activeSpaceId)
          w.activate(w.pickItemForSpace(w.space())?.id ?? null, { focus: false })
        }
        w.tabs.destroy(id)
        w.layout()
      }
    }
  }

  /** after a change of the state, once the command that made it is through */
  private queueStrays(): void {
    if (this.straysQueued) return
    this.straysQueued = true
    setImmediate(() => {
      this.straysQueued = false
      this.endStrays()
    })
  }

  /** the key a Today item made or moved from `w` carries: that window's; for one with no such list that of the window in
   *  front if it is a regular one, else of the regular window open longest; with none open, that of the next one. None
   *  for a private window */
  homeKey(w?: SwyrWindow): string | undefined {
    if (w?.incognito) return undefined
    if (w?.key) return w.key
    return (this.focused?.key && !this.focused.gone() ? this.focused : this.regularWindows()[0])?.key ?? this.nextKey
  }

  /** an item that belongs in a regular window's own list */
  private ownable(item: Item): boolean {
    return item.section === 'today' && item.blankWindow === undefined && !isPrivateItem(this.store.state, item)
  }

  /**
   * every Today item is in the list of a window: one with no window (an import, a file of an older version) or whose
   * window is gone goes to the regular window homeKey names, and nothing else carries a key. With no regular window open, and
   * while windows close for a quit or an update, items keep the window they had; one that had none waits for the next
   */
  private settleOwners(): void {
    const items = this.store.state.items
    // (a closing window keeps its tabs: it sends them to the archive itself, see the 'closed' handler of SwyrWindow)
    const open = new Set([...this.made.map((w) => w.key), ...this.coming])
    const keep = appQuitting() || urgentQuitMarked()
    const home = this.homeKey()
    const any = this.regularWindows().length > 0
    for (const it of items) {
      if (!this.ownable(it)) {
        if (it.windowKey !== undefined) delete it.windowKey
      } else if (!it.windowKey) it.windowKey = home
      else if (any && !open.has(it.windowKey) && !keep) it.windowKey = home
    }
    // a split's panes are in the window of their split
    const splits = new Map(items.filter((i) => i.kind === 'split').map((i) => [i.id, i]))
    for (const it of items) {
      const split = it.parentId ? splits.get(it.parentId) : undefined
      if (split?.windowKey && it.windowKey !== split.windowKey && it.blankWindow === undefined) it.windowKey = split.windowKey
    }
  }

  /** spaces were turned off: every regular and blank window goes to the one space left to show */
  gatherWindows(): void {
    const s = this.store.state
    const home = spacesOn(s) ? undefined : onlySpace(s)
    for (const w of home ? this.windows : []) {
      if (w.incognito || w.activeSpaceId === home!.id) continue
      if (w.blank) w.activeSpaceId = home!.id
      else w.switchSpace(home!.id)
    }
  }

  systemDark(): boolean {
    return nativeTheme.shouldUseDarkColors
  }

  createWindow(opts: WindowOptions = {}): SwyrWindow {
    // round 3c: the first window reopens where the last one was
    if (!opts.bounds && !this.windows.length) {
      const saved = validBounds(this.store.state.settings.windowBounds)
      if (saved) opts = { ...opts, bounds: saved }
    }
    // with spaces off a window that names no space shows the one there is (the one the other windows show, not a private window's)
    if (!opts.spaceId && !spacesOn(this.store.state)) opts = { ...opts, spaceId: onlySpace(this.store.state, [this.current(), ...this.windows].find((w) => w && !w.incognito)?.activeSpaceId)?.id }
    // swyr goes on: windows closed under a mark that is over are forgotten
    if (!urgentQuitMarked()) this.atMark = null
    const regular = !opts.blank && !spaceById(this.store.state, opts.spaceId)?.incognito
    if (regular && !opts.key) {
      // beside another regular window it starts with an empty list; the only one takes the Today tabs there are (those
      // the last regular window left), and that window's Back and Forward pages of the shared ones
      const key = newId('window')
      const fresh = this.regularWindows().length > 0
      if (!fresh) {
        for (const it of this.store.state.items) if (this.ownable(it)) it.windowKey = key
        this.store.passHistories(key)
      }
      opts = { ...opts, key, fresh }
    }
    const w = new SwyrWindow(this, opts)
    this.made.push(w)
    this.focused = w
    this.toFront(w)
    w.win.on('blur', () => this.menu.frontChanges())
    // (at launch the whole list is written once every window is there)
    if (regular && !this.coming.size) this.rememberWindows()
    this.scheduleBroadcast()
    return w
  }

  /**
   * launch: every main window open at the last quit comes back, each with its own size, place and space (a window
   * whose display is gone is moved onto one that is there) and its own Today tabs; with none saved, one window as
   * before. Tabs of no saved window go to the one in front: all of them, from a file of a version whose windows shared
   * one list
   */
  restoreWindows(): SwyrWindow[] {
    const s = this.store.state
    const saved = (s.settings.windows ?? []).filter((x) => x && typeof x === 'object').slice(0, 20)
    const out: SwyrWindow[] = []
    const keys: string[] = []
    for (const x of saved) keys.push(typeof x.key === 'string' && x.key && !keys.includes(x.key) ? x.key : newId('window'))
    if (keys.length) {
      this.coming = new Set(keys)
      for (const it of s.items) if (this.ownable(it) && !(it.windowKey && this.coming.has(it.windowKey))) it.windowKey = keys[0]
    }
    // back to front: the window that was in front is made last (SwyrWindow.appear keeps the order as they are shown)
    for (const [i, entry] of [...saved.entries()].reverse()) {
      const bounds = validBounds(entry.bounds) ?? undefined
      const space = spacesOn(s) ? s.spaces.find((x) => x.id === entry.spaceId && !x.incognito) : onlySpace(s, saved[0].spaceId)
      const w = this.createWindow({ spaceId: space?.id, key: keys[i], ...(bounds ? { bounds } : {}), restored: { fullscreen: entry.fullscreen === true, maximized: entry.maximized === true } })
      this.unseen.add(w)
      // (a favorite is in no space: it belongs to the profile)
      const item = entry.activeItemId ? s.items.find((i) => i.id === entry.activeItemId && (i.section === 'favorites' ? i.profileId === w.space().profileId : i.spaceId === w.activeSpaceId)) : undefined
      if (item && w.lists(item)) w.activate(item.id, { focus: false })
      // the tab it showed is in the front window now: it starts as a new window does
      else if (item) openTabAt(this, w, 'swyr://newtab', { focus: false })
      out.push(w)
    }
    this.coming = new Set()
    // (a sidebar that does not load holds the others back no longer than this)
    if (saved.some((x) => x.fullscreen === true)) {
      setTimeout(() => {
        this.unseen.clear()
        this.nextFull()
      }, FULL_WAIT_MS)
    }
    if (!out.length) out.push(this.createWindow())
    this.windowsBack = true
    this.rememberWindows()
    return out
  }

  private toFront(w: SwyrWindow): void {
    if (this.stack[0] === w) return
    const i = this.stack.indexOf(w)
    if (i >= 0) this.stack.splice(i, 1)
    this.stack.unshift(w)
  }

  /** the open windows, front to back */
  private stacked(): SwyrWindow[] {
    const open = new Set(this.windows)
    return this.stack.filter((w) => open.has(w))
  }

  /** the window the person used last of those that can take what comes from another app, a new regular one with none */
  lastUsed(takes: (w: SwyrWindow) => boolean): SwyrWindow {
    return this.stacked().find(takes) ?? this.createWindow()
  }

  /** a window comes forward for something the person asked for, also out of the Dock */
  bringForward(w: SwyrWindow): void {
    if (w.gone()) return
    if (w.win.isMinimized()) w.win.restore()
    w.win.focus()
  }

  /** the windows in front of this one, front to back */
  inFrontOf(w: SwyrWindow): SwyrWindow[] {
    const all = this.stacked()
    return all.slice(0, Math.max(0, all.indexOf(w)))
  }

  /** swyr is the active app. The engine tells it on one system; elsewhere one of the windows has the focus then */
  private active(): boolean {
    const is = typeof app.isActive === 'function' ? app.isActive() : this.windows.some((w) => w.win.isFocused())
    if (is) this.wasActive = true
    return is
  }

  /** the person is in one of swyr's windows */
  private personHere(): boolean {
    return this.active() && this.windows.some((w) => w.win.isFocused())
  }

  /**
   * a restored window whose sidebar loads after the person went on to another app is not shown over that one: it waits
   * until they are back (comeBack), also when no window is there yet. Not when swyr was not active so far: a launch
   * shows its windows then, the front one with the focus, as it did before
   */
  holdBack(w: SwyrWindow): boolean {
    if (this.active() || !this.wasActive) return false
    this.held.add(w)
    return true
  }

  /** swyr became the active app, or one of its windows got the focus: what waited for the person goes on (once that is over) */
  private comeBack(): void {
    // (asked for each time: that swyr was the active app is noted there)
    this.active()
    if (!this.held.size && !this.toFull.length && !this.wentFull) return
    setImmediate(() => {
      if (appQuitting()) return
      // (with no window on screen there is none that could get the focus)
      if (this.active() && (this.personHere() || !this.windows.some((w) => w.win.isVisible()))) {
        const held = this.stacked()
          .filter((w) => this.held.delete(w))
          .reverse()
        for (const w of held) this.unseen.add(w)
        for (const w of held) w.appear()
      }
      this.nextFull()
    })
  }

  /** a restored window is there, its sidebar loaded. full: it was in full screen, and goes there again (nextFull) */
  restoredSeen(w: SwyrWindow, full: boolean): void {
    this.unseen.delete(w)
    if (full) this.toFull.push(w)
    this.nextFull()
  }

  /**
   * the restored windows go into full screen again, one after the other and from back to front, as the system shows the
   * one that went last. They start once all of the restored windows are shown, or FULL_WAIT_MS after the launch; one
   * whose sidebar loads later goes when it is there. After them the window in front is shown again, if it is not the one
   * that went last. Each step is taken while the person is in one of swyr's windows: full screen takes them to another
   * desktop. In another app they are left alone, and the rest waits until they are back (comeBack); until then the
   * windows that wait are kept as windows in full screen (SwyrWindow.frameState)
   */
  private nextFull(): void {
    if (this.goingFull || this.unseen.size || appQuitting() || !this.personHere()) return
    const order = this.stacked()
    // (one closed meanwhile is out, and one in full screen already)
    this.toFull = this.toFull.filter((x) => order.includes(x) && !x.win.isFullScreen()).sort((a, b) => order.indexOf(b) - order.indexOf(a))
    const w = this.toFull.shift()
    if (!w) return this.frontAgain(order[0])
    this.goingFull = w
    const done = (): void => {
      if (this.goingFull !== w) return
      this.goingFull = null
      this.wentFull = w
      clearTimeout(timer)
      if (!w.gone()) {
        w.win.removeListener('enter-full-screen', done)
        w.win.removeListener('closed', done)
        w.settleFull()
      }
      this.nextFull()
    }
    const timer = setTimeout(done, FULL_WAIT_MS)
    w.win.once('enter-full-screen', done)
    w.win.once('closed', done)
    w.win.setFullScreen(true)
  }

  /** the last of the restored windows went into full screen: the window in front is where the person goes on */
  private frontAgain(front: SwyrWindow | undefined): void {
    const last = this.wentFull
    this.wentFull = null
    if (!last || !front) return
    // (its focus came with its full screen, see onWindowFocus)
    if (front.win.isFocused()) this.focused = front
    else if (front !== last) front.win.focus()
  }

  /** each open window's space and tab, front to back, as the person left them (taken before a quit asks pages, see rememberWindows) */
  shownNow(): Map<SwyrWindow, ShownWindow> {
    return new Map(this.stacked().map((w) => [w, { spaceId: w.activeSpaceId, activeItemId: w.activeItemId }]))
  }

  /**
   * the tab or space a window shows, its full screen or the order of the windows changed: the list of windows is kept
   * again, once for the changes of a turn, and goes to disk with the store's next write (250 ms after the last change
   * and at most 2 s after the first). Not while a quit asks its pages: a page asking to stay is shown on its own tab
   */
  rememberSoon(): void {
    if (this.rememberQueued) return
    this.rememberQueued = true
    setImmediate(() => {
      this.rememberQueued = false
      if (!appQuitting() && !this.coming.size && !this.quitShown) this.rememberWindows(undefined, true)
    })
  }

  /**
   * keep the list of open main windows for the next launch (not while quitting: windows closing then still count).
   * shown: what each window showed before a quit asked its pages; a page asking to stay is shown on its own tab, in
   * its own window, for the question, and that is not the tab or the window the person had in front.
   * An update restart closes the windows before the quit starts: a window noted at the mark (atMark) and closed since
   * is kept in the list, as it was then. With the mark over and a main window still open, the list is the open windows
   * again. quiet: no window is told of the change (none shows this list).
   */
  rememberWindows(shown?: Map<SwyrWindow, ShownWindow>, quiet = false): void {
    const open = this.openMain(shown)
    if (open.length && !urgentQuitMarked()) this.atMark = null
    const noted = this.atMark
    const list: SavedWindow[] =
      noted && [...noted.keys()].some((w) => !open.includes(w))
        ? // some closed since the mark: its order holds, as closing windows change which one is in front
          [...[...noted].map(([w, entry]) => (open.includes(w) ? this.savedEntry(w, shown) : entry)), ...open.filter((w) => !noted.has(w)).map((w) => this.savedEntry(w, shown))]
        : open.map((w) => this.savedEntry(w, shown))
    // a window closed for good, while another is open, takes along what it had of the pinned tabs and favorites
    if (list.length) this.store.keepHistoriesOf(new Set(list.flatMap((x) => (x.key ? [x.key] : []))))
    const prev = this.store.state.settings.windows
    if (JSON.stringify(prev ?? []) === JSON.stringify(list)) return
    if (!quiet) return this.store.update((s) => (s.settings.windows = list))
    this.store.state.settings.windows = list
    this.store.saveQuietly()
  }

  /** the open main windows (no private and no blank one), front to back */
  private openMain(shown?: Map<SwyrWindow, ShownWindow>): SwyrWindow[] {
    const now = this.stacked()
    const then = shown ? [...shown.keys()].filter((w) => now.includes(w)) : []
    return [...then, ...now.filter((w) => !then.includes(w))].filter((w) => !w.incognito && !w.blank)
  }

  /** what is kept of an open window for the next launch */
  private savedEntry(w: SwyrWindow, shown?: Map<SwyrWindow, ShownWindow>): SavedWindow {
    const { items, spaces } = this.store.state
    const b = w.ordinaryBounds()
    const before = shown?.get(w)
    const keep = before && spaces.some((x) => x.id === before.spaceId) && (!before.activeItemId || items.some((i) => i.id === before.activeItemId))
    const spaceId = keep ? before.spaceId : w.activeSpaceId
    const activeItemId = keep ? before.activeItemId : w.activeItemId
    return { ...(w.key ? { key: w.key } : {}), bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, spaceId, ...(activeItemId ? { activeItemId } : {}), ...w.frameState() }
  }

  /** round 3c: remember a main window's bounds (debounced by the window; `now` writes at once) */
  saveWindowBounds(w: SwyrWindow, now = false): void {
    if (!w.gone() && !appQuitting()) this.rememberWindows()
    if (w.gone() || w.incognito || w.win.isFullScreen() || w.win.isMinimized()) return
    const b = w.win.getBounds()
    const prev = this.store.state.settings.windowBounds
    if (prev && prev.x === b.x && prev.y === b.y && prev.width === b.width && prev.height === b.height) return
    this.store.update((s) => (s.settings.windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height }))
    if (now) this.store.flush()
  }

  first(): SwyrWindow | undefined {
    return this.windows.find((w) => !w.closed)
  }

  current(): SwyrWindow | undefined {
    if (this.focused && !this.focused.gone()) return this.focused
    return this.first()
  }

  onWindowFocus(w: SwyrWindow): void {
    // (one going into full screen at launch comes in front for that, also when others still follow it: a link that
    // arrives then is not for it)
    if (this.goingFull !== w && !(this.wentFull === w && (this.goingFull || this.toFull.length))) {
      this.focused = w
      this.toFront(w)
    }
    this.comeBack()
    this.rememberSoon()
    w.keepPane()
    const id = w.focusedItemId()
    if (id) {
      w.noteShown(id)
      this.scheduleBroadcast()
    }
    this.menu.refresh()
    this.wantSpare()
  }

  onWindowClosed(w: SwyrWindow): void {
    const i = this.made.indexOf(w)
    if (i >= 0) this.made.splice(i, 1)
    const at = this.stack.indexOf(w)
    if (at >= 0) this.stack.splice(at, 1)
    this.unseen.delete(w)
    this.held.delete(w)
    runStep(() => this.nextFull())
    if (this.focused === w) this.focused = this.first() ?? null
    if (w.key && !this.regularWindows().length) this.nextKey = w.key
    // (with the last window goes what the menu offers)
    runStep(() => this.menu.frontChanges())
    // an error in one of these steps must not keep a private window's entries, nor skip the write
    runStep(() => this.forgetSpeaker(w))
    runStep(() => {
      if (!this.first()) this.spare.drop()
    })
    // which closed windows come back at the next launch: see rememberWindows
    runStep(() => {
      if (!urgentQuitMarked()) this.atMark = null
      if (!appQuitting()) this.rememberWindows()
    })
    // a private space can be open in more than one window (New Window from a private window): it goes, with its
    // profile, when the last of them closes, never while another window still shows it
    runStep(() => {
      const own = w.incognito ? spaceById(this.store.state, w.privateSpaceId) : undefined
      if (own && !this.windows.some((x) => !x.closed && x.privateSpaceId === own.id)) this.onPrivateClosed?.(own.profileId)
    })
    this.store.flush()
  }

  /**
   * every window shows a space that exists: a window left on a deleted space (a blank window, which no space command
   * moves) goes to the first regular space; a private window whose own space is gone closes, as it can show nothing
   */
  private keepWindowsOnSpaces(): void {
    const s = this.store.state
    for (const w of [...this.windows]) {
      if (w.closed || spaceById(s, w.activeSpaceId)) continue
      if (w.incognito) {
        if (!w.win.isDestroyed()) w.win.destroy()
        continue
      }
      const target = spacesOn(s) ? regularSpaces(s)[0] : onlySpace(s)
      if (!target) continue
      if (w.blank) w.activeSpaceId = target.id
      else w.switchSpace(target.id)
    }
  }

  windowFor(wc: WebContents): { w: SwyrWindow; role: 'shell' | 'overlay' | 'tab' } | undefined {
    for (const w of this.windows) {
      const role = w.ownsContents(wc)
      if (role) return { w, role }
    }
    return undefined
  }

  scheduleBroadcast(): void {
    if (this.broadcastQueued) return
    this.broadcastQueued = true
    setImmediate(() => {
      this.broadcastQueued = false
      this.sendQueued.clear()
      this.settleSpeakers()
      for (const w of this.windows) this.sendTo(w)
      this.menu.refresh()
    })
  }

  /** the state is sent to one window soon: once for all the calls until then, and not when a broadcast sends it first */
  scheduleSend(w: SwyrWindow): void {
    if (this.broadcastQueued || this.sendQueued.has(w)) return
    this.sendQueued.add(w)
    setImmediate(() => {
      if (this.sendQueued.delete(w)) this.sendTo(w)
    })
  }

  private sendTo(w: SwyrWindow): void {
    try {
      w.sendState()
    } catch (err) {
      // a window closing meanwhile is skipped; the others still get the state
      if (!w.gone()) console.error('[swyr] sending the state to a window failed', err)
    }
  }

  /** tab views of every window for an item (a tab may be loaded in more than one window) */
  destroyItemViews(itemId: string): void {
    for (const w of this.windows) w.tabs.destroy(itemId)
    this.severalPages.delete(itemId)
    this.store.forgetHistory(itemId)
  }

  /**
   * history was cleared: the pages `goes` picks leave the Back and Forward pages of a profile's tabs (of every
   * profile's without one), of the open ones too; what a live page shows stays. Returns what became of the files
   * (Store.clearHistories)
   */
  clearTabHistories(goes: (page: TabPage) => boolean, profileId?: string, keepUnreadable = false): { failed: number; copies: number } {
    const ids = new Set(this.store.state.items.filter((i) => profileId === undefined || i.profileId === profileId).map((i) => i.id))
    for (const w of this.windows) w.tabs.clearHistory(ids, goes)
    // a private profile's are in no file
    if (this.store.state.profiles.some((p) => p.id === profileId && p.incognito)) return { failed: 0, copies: 0 }
    return this.store.clearHistories(goes, profileId, keepUnreadable, (id, key) => this.windows.find((w) => w.key === key)?.tabs.shownAddress(id))
  }

  /** a page finished loading: the next new tab's page is made soon, for the profile of the window in front then */
  wantSpare(): void {
    this.spare.want(() => {
      const w = this.current()
      if (!w || w.gone() || w.incognito) return null
      const profile = this.store.state.profiles.find((p) => p.id === w.space().profileId)
      return profile && !profile.incognito ? profileSession(profile) : null
    })
  }

  emitIdle(): void {
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const fn of waiters) fn()
  }

  /** resolves once the first window's active tab is not loading */
  async waitIdle(timeoutMs = 30000): Promise<void> {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      const wc = this.first()?.activeContents()
      if (!wc || !wc.isLoading()) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 250)
        this.idleWaiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}

/** saved bounds that still fit on a connected display (shrunk to it), or null when they would be off screen */
export function validBounds(b: Rect | undefined): Rect | null {
  if (!b || ![b.x, b.y, b.width, b.height].every((v) => typeof v === 'number' && Number.isFinite(v))) return null
  if (b.width < 200 || b.height < 150) return null
  let displays: Electron.Display[]
  try {
    displays = screen.getAllDisplays()
  } catch {
    return null
  }
  for (const d of displays) {
    const a = d.workArea
    const overlapW = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x)
    const overlapH = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y)
    // enough of the window (including its top edge) must be on this display to grab and move it
    if (overlapW >= 120 && overlapH >= 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 40) {
      const width = Math.max(600, Math.min(b.width, a.width))
      const height = Math.max(400, Math.min(b.height, a.height))
      const x = Math.min(Math.max(b.x, a.x), a.x + a.width - width)
      const y = Math.min(Math.max(b.y, a.y), a.y + a.height - height)
      return { x, y, width, height }
    }
  }
  return null
}
