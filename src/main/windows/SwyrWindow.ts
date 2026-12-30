// One browser window: BaseWindow + shell view + tab views + overlay view.
import { BaseWindow, type WebContents, type WebContentsView } from 'electron'
import { secretsView } from '../secrets/Secrets'
import type { Item, OverlayInput, OverlayState, Rect, SavedWindow, SidePanelRuntime, Space, SplitPanes, ViewState, WindowRuntime } from '@shared/types'
import { baseColor, isDark } from '@shared/theme'
import { hostOf } from '@shared/url'
import { blankItems, itemVisibleInSpace, sidebarOrder, sortedSpaces, spaceById, regularSpaces, windowListsItem, windowMayShowItem } from '@shared/ops'
import { computeLayout, type LayoutInput, type OverlayLayout } from '../layout/Layout'
import { createShellView } from '../views/ShellView'
import { createOverlayView } from '../views/OverlayView'
import { hostlessPage, TabViews } from '../views/TabViews'
import { offscreenWindowOptions, showOffscreen, shownTestWindows } from '../test/Offscreen'
import type { Core } from './WindowManager'
import { MediaTracker } from '../media/Media'
import { focusedIndex, focusedPaneId, isSplit, panesInFront, parentSplit, resolveActivation, visiblePanes } from '../commands/split'
import { forgetWindow as forgetPermissionPrompts, onOverlayClosed as onPermissionOverlayClosed } from '../sitesettings/PermissionPrompts'
import { askPagesBeforeWindowCloses, closeAgain, forgetDialogs, onDialogOverlayClosed, onTabSelected, pagesToAskBeforeWindowCloses } from '../dialogs/PageDialogs'
import { appQuitting, urgentQuitMarked, urgentQuitReason } from '../util/QuitGuard'
import { runStep } from '../util/errorLog'
import { newId } from '../util/id'
import { archiveItems, pagesOf, see } from '../commands/builtins'
import { rememberPrivateView } from '../security/IpcGuard'
import { withPrivateSites } from '../sitesettings/privateSites'
import { documents } from '../documents/DocumentStore'
import { flushDocumentPages } from '../commands/documents'
import { SWIPE_LINGER_MS, threeFingerSwipe } from '../gestures/SwipeNav'
import { extensionApis } from '../extensions/api'
import { personIn } from '../extensions/api/personIn'
import { errorAddressOf } from '../errorpage/ErrorPage'
import { arrivedUrl, shownTitle, shownUrl } from '../views/spareMark'
import { PageFind } from './PageFind'

export const TRAFFIC_LIGHTS = { x: 14, y: 14 }

export interface WindowOptions {
  spaceId?: string
  /** round 5: a blank window (no spaces, neutral theme, its own Today list) */
  blank?: boolean
  bounds?: { x?: number; y?: number; width: number; height: number }
  /** a regular window's own key (a restored window keeps the one it had); a new one when missing */
  key?: string
  /** a window that opens beside others: it selects nothing by itself */
  fresh?: boolean
  /** a window of the last run that comes back at launch, and how its frame was then */
  restored?: { fullscreen: boolean; maximized: boolean }
}

/** the world of the script that takes a page out of full screen: out of the page's reach */
const FULL_SCREEN_WORLD = 1073
/** (a page that was only just let into full screen gets there a moment later: it leaves then) */
const LEAVE_FULL_SCREEN = `(() => {
  const leave = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined) }
  if (document.fullscreenElement) return leave()
  document.addEventListener('fullscreenchange', leave)
  setTimeout(() => document.removeEventListener('fullscreenchange', leave), 1000)
})()`

/** counts what every window shows, so the latest can be told (SwyrWindow.shownAt) */
let showCount = 0

export class SwyrWindow {
  readonly win: BaseWindow
  readonly id: number
  readonly shell: WebContentsView
  readonly overlay: WebContentsView
  readonly tabs: TabViews
  // round 2a
  readonly media: MediaTracker
  private paneRects: WindowRuntime['paneRects'] = []
  private dividers: WindowRuntime['dividers'] = []
  private spaceId: string
  private shownItemId: string | null = null
  /** the item in front, and of a split its panes, when last looked at (noteFront) */
  private front: string[] = []
  overlayState: OverlayState | null = null
  renamingItemId: string | null = null
  peeking = false
  fullscreen = false
  /**
   * the pages in full screen (HTML full screen) of the item in front, the last to ask last: that one fills the window.
   * byPage: the window went into full screen for the page, and leaves it with the page
   */
  private fullPages: Array<{ id: string; wc: WebContents; byPage: boolean }> = []
  readonly lastActiveBySpace = new Map<string, string>()
  /**
   * split id to the pane focused in this window, from when it first shows the split: only this window's own commands and
   * pages change it, or the pane going. panes.focused in the state is the last pane focused in any window: where a window
   * that never showed the split starts, also after a restart
   */
  readonly paneFocus = new Map<string, string>()
  /** when each tab was last selected here, sent somewhere from here, or in front when the person came here: a count */
  readonly shownAt = new Map<string, number>()
  private overlayAttached = false
  /** whether the overlay was attached when it was last sent the state */
  private overlaySynced = false
  private overlaySeq = 0
  /** when the overlay on screen, or the last one, was opened; for the find bar also the last step to another match */
  overlayAt = 0
  /** the find bar's search and the page it is in, from the first words asked for until the bar closes */
  private finding: PageFind | null = null
  /** its sidebar has loaded, and the window was shown (a hidden test run shows none) */
  private seen = false
  /** a window of the last run, until it is there again (appear) */
  private restored: WindowOptions['restored'] | null
  /** in full screen by itself, not for a page; true from the start for one that comes back to it */
  private ownFull: boolean
  /** its place and size when last neither in full screen nor zoomed nor minimized (noteFrame) */
  private frame: Rect
  /** whether it was zoomed when last neither in full screen nor minimized: the engine calls no other window zoomed */
  private zoomed: boolean
  private toastTimer: NodeJS.Timeout | null = null
  /** a notice that waits for the overlay in front to close */
  private waiting: string | null = null
  private swipeTimer: NodeJS.Timeout | null = null
  closed = false
  // round 3c
  /** a private window (its space belongs to an in-memory incognito profile) */
  readonly incognito: boolean
  /** a private window's own space: the only space it ever shows */
  readonly privateSpaceId: string | null
  /** a private window's own in-memory profile (its notes and canvases belong to it) */
  readonly privateProfileId: string | null
  /** the pages agreed (or had nothing to ask): the next close goes ahead */
  private closeCleared = false
  /** the pages are being asked before the window closes */
  private closeAsking = false
  /** extensions waiting to hear what became of the window they asked to close (closeForExtension) */
  private readonly closeHeard = new Set<(closed: boolean) => void>()
  // round 5
  readonly blank: boolean
  /** a regular window's own key, which its Today items carry (Item.windowKey); none for a private or a blank window */
  readonly key: string | undefined
  private boundsTimer: NodeJS.Timeout | null = null
  /** the extension side panel the shell draws (set by the side panel API at layout) */
  sidePanelRuntime: SidePanelRuntime | null = null
  /** the window's bounds when last read, for a read after its native window is gone */
  private lastBounds: Rect = { x: 0, y: 0, width: 0, height: 0 }

  private tellClose(closed: boolean): void {
    const heard = [...this.closeHeard]
    this.closeHeard.clear()
    for (const tell of heard) tell(closed)
  }

  /**
   * an extension closes the window (chrome.windows.remove): its pages are asked as for Close Window. While they are
   * being asked it only waits for the outcome: the extension's call does not count as the second close that goes on
   * without the answer (closeAgain). When the person closes the window or quits more than 3 s into a question an
   * extension raised, the window goes without an answer. Resolves true once the window closed, false when it stays open.
   */
  closeForExtension(): Promise<boolean> {
    return new Promise((resolve) => {
      this.closeHeard.add(resolve)
      if (!this.closeAsking) this.win.close()
    })
  }

  constructor(
    readonly core: Core,
    opts: WindowOptions = {}
  ) {
    const s = core.store.state
    const space = spaceById(s, opts.spaceId) ?? regularSpaces(s)[0] ?? sortedSpaces(s)[0]
    this.spaceId = space.id
    this.incognito = space.incognito === true
    this.privateSpaceId = this.incognito ? space.id : null
    this.privateProfileId = this.incognito ? space.profileId : null
    this.blank = opts.blank === true && !this.incognito
    this.key = this.incognito || this.blank ? undefined : (opts.key ?? newId('window'))
    this.restored = opts.restored ?? null
    this.ownFull = opts.restored?.fullscreen === true
    this.zoomed = opts.restored?.maximized === true
    const dark = this.blank ? core.systemDark() : isDark(space.theme, core.systemDark())
    const bg = this.blank ? baseColor(undefined, dark) : baseColor(space, dark)
    this.win = new BaseWindow({
      width: opts.bounds?.width ?? 1280,
      height: opts.bounds?.height ?? 820,
      x: opts.bounds?.x,
      y: opts.bounds?.y,
      minWidth: 600,
      minHeight: 400,
      show: false,
      title: 'lathe',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: TRAFFIC_LIGHTS,
      backgroundColor: bg,
      ...offscreenWindowOptions()
    })
    this.id = this.win.id
    this.frame = this.win.getBounds()
    this.shell = createShellView(bg)
    this.overlay = createOverlayView()
    if (this.incognito) for (const v of [this.shell, this.overlay]) rememberPrivateView(v.webContents)
    this.media = new MediaTracker(this)
    this.tabs = new TabViews(this)
    this.win.contentView.addChildView(this.shell)

    for (const wc of [this.shell.webContents, this.overlay.webContents]) {
      wc.on('before-input-event', (e, input) => core.shortcuts.handleInput(e, input, this))
    }
    this.shell.webContents.on('did-finish-load', () => {
      this.sendState()
      this.appear()
    })
    this.overlay.webContents.on('did-finish-load', () => this.sendState())
    this.win.on('resize', () => {
      this.layout()
      this.queueSaveBounds()
    })
    this.win.on('move', () => {
      // (a move that changes the size too can be a step on the way into full screen or a zoom: read once it is over)
      const b = this.win.getBounds()
      if (b.width === this.frame.width && b.height === this.frame.height) this.noteFrame()
      this.queueSaveBounds()
    })
    this.win.on('enter-full-screen', () => {
      this.fullscreen = true
      this.ownFull = !this.fullPages.some((p) => p.byPage)
      this.layout()
      core.scheduleBroadcast()
      this.remember()
    })
    this.win.on('leave-full-screen', () => {
      this.fullscreen = false
      this.ownFull = false
      // left with the green button or the menu: no page stays in full screen in a window that is not
      this.endFullPages(this.fullPages)
      this.layout()
      core.scheduleBroadcast()
      this.remember()
    })
    this.win.on('focus', () => core.onWindowFocus(this))
    // mouse back/forward buttons on Windows and Linux arrive as app commands
    this.win.on('app-command', (_e, cmd) => {
      if (cmd === 'browser-backward') void core.commands.run('tab.back', {}, this)
      if (cmd === 'browser-forward') void core.commands.run('tab.forward', {}, this)
    })
    // a three-finger swipe (when the trackpad is set to swipe between pages with three fingers) goes back or forward
    // in the pane under the pointer
    this.win.on('swipe', (_e, direction) => {
      if (direction === 'left' || direction === 'right') threeFingerSwipe(this, direction)
    })
    // closing the window (its close button, Close Window): its pages are asked first, the way closing a tab asks them,
    // and note and canvas pages save their last edit; a Stay keeps the window. A quit asked the pages already.
    // An update restart closes the windows before the quit starts: under its mark the pages are not asked, and a
    // question already up goes with the window. Under a system shutdown's mark a window closing before the quit starts
    // asks as usual: the shutdown may have been called off.
    this.win.on('close', (e) => {
      if (this.closeCleared || appQuitting()) return
      const updating = urgentQuitReason() === 'update'
      const asking = updating ? [] : pagesToAskBeforeWindowCloses(this)
      // (also those whose tab is closed already and that still have to save)
      const docPages = this.tabs.leaving.size > 0 || [...this.tabs.views.values()].some((v) => !v.webContents.isDestroyed() && /^swyr:\/\/(note|canvas)\//.test(v.webContents.getURL()))
      if (!asking.length && !docPages) return
      e.preventDefault()
      // closed again while asking: once the Leave question has been up a few seconds, the window goes without it
      if (this.closeAsking && !updating) return void closeAgain(this)
      this.closeAsking = true
      void (async () => {
        let goOn = true
        try {
          if (asking.length) goOn = await askPagesBeforeWindowCloses(this)
          if (goOn) await flushDocumentPages(core, [this])
        } catch (err) {
          console.error('[swyr] asking pages before the window closes failed', err)
        } finally {
          this.closeAsking = false
        }
        if (!goOn && !this.closed) this.tellClose(false)
        if (!goOn || this.closed || this.win.isDestroyed()) return
        this.closeCleared = true
        this.win.close()
      })()
    })
    this.win.on('closed', () => {
      this.closed = true
      // (the last regular window's tabs stay, and so does what a quit writes)
      runStep(() => this.noteFront([]))
      // each step on its own: an error in one must not keep a private window's entries (onWindowClosed clears them)
      runStep(() => this.tellClose(true))
      // a regular window's Today tabs go to the archive as closed tabs, while another regular window is open: the last
      // one's stay, and the next regular window has them, as do the tabs of windows that come back after a quit
      runStep(() => {
        if (!this.key || appQuitting() || urgentQuitMarked() || !core.regularWindows().length) return
        const own = core.store.state.items.filter((i) => i.windowKey === this.key && !i.parentId)
        // (a tab that was shared before can still hold what another window wrote: its page here counts)
        const seen = see(core, this, own.filter((i) => pagesOf(i).some((id) => core.severalPages.has(id))))
        const empty = new Set(own.filter((i) => i.kind === 'tab' && (seen.get(i.id) ?? i).url.startsWith('swyr://newtab')).map((i) => i.id))
        if (empty.size) core.store.update((st) => (st.items = st.items.filter((i) => !empty.has(i.id))))
        archiveItems(core, own.filter((i) => !empty.has(i.id)), 'closed', () => false, seen)
      })
      // a private window's notes and canvases go with the last window on its space (they were never written)
      const owner = this.privateProfileId
      runStep(() => {
        if (owner && !core.windows.some((x) => x !== this && !x.closed && x.privateProfileId === owner)) documents().forgetOwner(owner)
      })
      runStep(() => extensionApis()?.sidePanels.forgetWindow(this.id))
      runStep(() => forgetPermissionPrompts(this))
      runStep(() => forgetDialogs(this))
      if (this.boundsTimer) clearTimeout(this.boundsTimer)
      // each page on its own too: one whose closing fails must not keep the others until the quit
      runStep(() => this.tabs.releaseAll())
      // (a view whose page the quit's teardown already closed has no webContents any more)
      for (const v of [this.shell, this.overlay]) {
        runStep(() => {
          const wc = v.webContents as WebContents | undefined
          if (wc && !wc.isDestroyed()) wc.close()
        })
      }
      // round 5: a blank window's Today tabs go with it; spaces and other windows stay as they were
      runStep(() => {
        if (this.blank && core.store.state.items.some((i) => i.blankWindow === this.id)) {
          core.store.update((st) => (st.items = st.items.filter((i) => i.blankWindow !== this.id)))
        }
      })
      core.onWindowClosed(this)
    })

    const initial = this.blank || opts.fresh ? undefined : this.pickItemForSpace(space)
    if (initial) this.activate(initial.id, { focus: false })
    this.layout()
  }

  /** closed, or closing: its native window is destroyed (nothing may be read from it or sent to it) */
  gone(): boolean {
    return this.closed || this.win.isDestroyed()
  }

  /**
   * the window is shown, once its sidebar has loaded. A window of the last run takes its place among the others, whatever
   * order their sidebars load in: shown without the focus when another one is in front of it, and those raised over it.
   * With the person in another app it can wait until they are back (Core.holdBack)
   */
  appear(): void {
    const { core, restored } = this
    if (this.seen || this.gone() || (restored && core.holdBack(this))) return
    this.seen = true
    this.restored = null
    const front = restored ? core.inFrontOf(this) : []
    if (!core.test || shownTestWindows()) {
      if (core.test) showOffscreen(this.win)
      // (in a test run neither call takes the focus nor shows a window on a display, see NoFocus.ts)
      if (front.length) this.win.showInactive()
      else this.win.show()
      if (restored?.maximized && !this.win.isMaximized()) this.win.maximize()
    }
    if (!restored) return
    for (const w of front.reverse()) if (w.seen && !w.win.isMinimized() && !w.win.isFullScreen()) w.win.moveTop()
    core.restoredSeen(this, restored.fullscreen)
  }

  private noteFrame(): void {
    if (this.win.isFullScreen() || this.win.isMinimized()) return
    this.zoomed = this.win.isMaximized()
    if (!this.zoomed) this.frame = this.win.getBounds()
  }

  /**
   * its place and size outside full screen, not zoomed nor minimized. The engine's getNormalBounds takes note of them
   * only when the app itself sets the bounds, the zoom or the full screen, not when the person drags the window or
   * presses its green button
   */
  ordinaryBounds(): Rect {
    return this.win.isFullScreen() || this.win.isMaximized() || this.win.isMinimized() ? this.frame : this.win.getNormalBounds()
  }

  /** its full screen and zoom as kept for the next launch: what it comes back to, until it is there */
  frameState(): Pick<SavedWindow, 'fullscreen' | 'maximized'> {
    const maximized = this.restored ? this.restored.maximized : this.win.isFullScreen() || this.win.isMinimized() ? this.zoomed : this.win.isMaximized()
    return { ...(this.ownFull ? { fullscreen: true } : {}), ...(maximized ? { maximized: true } : {}) }
  }

  /** a window of the last run went into full screen again, or did not: from now on what it is counts */
  settleFull(): void {
    this.ownFull = this.win.isFullScreen()
    this.remember()
  }

  /** what is kept of this window for the next launch changed (nothing is of a private or a blank one) */
  private remember(): void {
    if (this.key) this.core.rememberSoon()
  }

  /** round 3c: persist bounds shortly after the last move or resize */
  private queueSaveBounds(): void {
    if (this.incognito || this.blank) return
    if (this.boundsTimer) clearTimeout(this.boundsTimer)
    this.boundsTimer = setTimeout(() => {
      this.boundsTimer = null
      if (!this.gone()) this.noteFrame()
      this.core.saveWindowBounds(this)
    }, 400)
  }

  /**
   * the space this window shows. Every change goes through here: a private window never leaves its own space, and
   * any other window only ever moves to a regular space that exists (anything else is ignored)
   */
  get activeSpaceId(): string {
    return this.spaceId
  }
  set activeSpaceId(id: string) {
    if (this.incognito) return
    const space = spaceById(this.core.store.state, id)
    if (!space || space.incognito || space.id === this.spaceId) return
    this.spaceId = space.id
    this.remember()
  }

  /**
   * the item in front. When it changes with the find bar open, the find ends in the page that was searched
   */
  get activeItemId(): string | null {
    return this.shownItemId
  }
  set activeItemId(id: string | null) {
    if (id === this.shownItemId) return
    this.endFind()
    this.shownItemId = id
    this.noteFront()
    this.remember()
  }

  /**
   * automatic archiving counts from when a tab was last in front (lastFrontAt): one that was in front in this window and
   * is not any more takes the time it is now. ids: what is in front from now on
   */
  private noteFront(ids = this.frontIds()): void {
    const left = this.front.filter((id) => !ids.includes(id))
    this.front = ids
    if (!left.length) return
    const now = Date.now()
    for (const i of this.core.store.state.items) if (left.includes(i.id)) i.lastFrontAt = now
    this.core.store.saveQuietly()
  }

  /** the item in front, and of a split all its panes, loaded or not */
  private frontIds(): string[] {
    const item = this.activeItem()
    return item ? [item.id, ...(isSplit(item) ? item.panes.itemIds : [])] : []
  }

  space(): Space {
    const s = this.core.store.state
    return spaceById(s, this.activeSpaceId) ?? regularSpaces(s)[0] ?? sortedSpaces(s)[0]
  }

  /** a private window shows only its own space; any other window never shows a private space */
  mayShow(space: Space | undefined): space is Space {
    if (!space) return false
    return this.incognito ? space.id === this.privateSpaceId : !space.incognito
  }

  /** the same rule for an item: a private window only its own items, any other window nothing private */
  mayShowItem(item: Item): boolean {
    return windowMayShowItem(this.core.store.state, { incognito: this.incognito, activeSpaceId: this.incognito ? this.privateSpaceId : this.activeSpaceId }, item)
  }

  /**
   * a closed tab this window offers (the Archive, the command bar, Reopen Closed Tab): in a regular window those of the
   * profile it shows, as with the history, and those of a profile that is gone; in a private window its own
   */
  offersClosed(item: Item): boolean {
    if (!this.mayShowItem(item)) return false
    return this.incognito || item.profileId === this.space().profileId || !this.core.store.state.profiles.some((p) => p.id === item.profileId)
  }

  /** an item this window may select: one mayShowItem allows that is not in another window's own list */
  lists(item: Item): boolean {
    return windowListsItem(this.core.store.state, { id: this.id, incognito: this.incognito, activeSpaceId: this.incognito ? this.privateSpaceId : this.activeSpaceId, windowKey: this.key }, item)
  }

  /** a space a command asked for, when this window may show it; else this window's own space */
  spaceFor(spaceId: string | null | undefined): Space {
    const asked = spaceById(this.core.store.state, spaceId)
    return asked && this.mayShow(asked) ? asked : this.space()
  }

  activeItem(): Item | undefined {
    return this.core.store.state.items.find((i) => i.id === this.activeItemId)
  }

  /** the item whose page has focus: the focused pane when a split is active */
  focusedItemId(): string | null {
    return focusedPaneId(this, this.activeItem()) ?? this.activeItemId
  }

  activeContents(): WebContents | undefined {
    const v = this.tabs.get(this.focusedItemId())
    return v && !v.webContents.isDestroyed() ? v.webContents : undefined
  }

  sidebarVisible(): boolean {
    return this.core.store.state.settings.sidebarVisible && !this.fullscreen && !this.fullPage()
  }

  /** the tab whose page is in full screen and fills this window */
  fullPage(): string | null {
    return this.fullPages.at(-1)?.id ?? null
  }

  pageEntersFull(id: string, wc: WebContents): void {
    if (this.gone()) return
    // (a page that goes from one element to another in full screen asks again)
    const byPage = this.fullPages.find((p) => p.wc === wc)?.byPage ?? (!this.fullscreen && !this.fullPages.length)
    this.fullPages = [...this.fullPages.filter((p) => p.wc !== wc), { id, wc, byPage }]
    // (the toolbar and the page commands go by the focused pane)
    this.onTabFocus(id)
    // the sidebar shown over the page goes
    if (this.overlayState?.kind === 'sidebar') this.closeOverlay(false)
    this.layout()
    this.core.scheduleBroadcast()
  }

  pageLeavesFull(wc: WebContents): void {
    if (this.gone() || !this.fullPages.some((p) => p.wc === wc)) return
    this.fullPages = this.fullPages.filter((p) => p.wc !== wc)
    this.layout()
    this.core.scheduleBroadcast()
  }

  /** these pages leave full screen, and the window with them when it went there for one of them */
  private endFullPages(pages: SwyrWindow['fullPages']): void {
    if (!pages.length) return
    this.fullPages = this.fullPages.filter((p) => !pages.includes(p))
    for (const { wc } of pages) {
      if (!wc.isDestroyed() && !wc.isCrashed()) void wc.executeJavaScriptInIsolatedWorld(FULL_SCREEN_WORLD, [{ code: LEAVE_FULL_SCREEN }], false).catch(() => undefined)
    }
    if (pages.some((p) => p.byPage)) this.win.setFullScreen(false)
  }

  /** pageFull for the layout: what the page in full screen fills, undefined with none */
  private pageFull(): LayoutInput['pageFull'] {
    if (!this.fullPage()) return undefined
    return this.core.store.state.settings.addressBarInFullScreen === true ? 'underToolbar' : 'window'
  }

  /** the most recently active item of a space, or its first sidebar item */
  pickItemForSpace(space: Space): Item | undefined {
    const s = this.core.store.state
    if (this.blank) return blankItems(s, this.id).sort((a, b) => b.lastActiveAt - a.lastActiveAt)[0]
    const remembered = s.items.find((i) => i.id === this.lastActiveBySpace.get(space.id))
    if (remembered && itemVisibleInSpace(remembered, space, this.key)) return remembered
    const own = s.items
      .filter((i) => i.spaceId === space.id && i.kind === 'tab' && this.lists(i))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    // (a pane stands for its split, which keeps its focused pane: all its panes were active at the same time)
    return parentSplit(s, own[0]) ?? own[0] ?? sidebarOrder(s, space, this.key).find((i) => i.section !== 'favorites')
  }

  activate(itemId: string | null, opts: { focus?: boolean } = {}): void {
    const s = this.core.store.state
    const found = s.items.find((i) => i.id === itemId)
    // a pane activates its split, focused on that pane
    const resolved = found ? resolveActivation(this.core, found) : undefined
    const item = resolved?.item
    // never across the private line: a private window shows nothing regular, a regular window nothing private
    if (item && !this.mayShowItem(item)) return
    // a tab of another window's own list is shown only there: here no sidebar would list it, and it would go with
    // that window
    if (item && !this.lists(item)) return
    // (also for another pane of the split in front, or the same tab: the find bar closes below)
    this.endFind()
    if (!item || item.kind === 'folder') {
      this.activeItemId = null
    } else {
      if (item.spaceId && item.spaceId !== this.activeSpaceId) this.activeSpaceId = item.spaceId
      this.activeItemId = item.id
      const now = Date.now()
      item.lastActiveAt = now
      this.noteShown(item.id)
      this.lastActiveBySpace.set(this.activeSpaceId, item.id)
      if (isSplit(item)) {
        if (resolved?.focus !== undefined && resolved.focus >= 0) {
          item.panes.focused = resolved.focus
          this.paneFocus.set(item.id, item.panes.itemIds[resolved.focus])
        } else {
          const pane = focusedPaneId(this, item)
          if (pane) this.paneFocus.set(item.id, pane)
          if (opts.focus !== false) this.keepPane()
        }
        for (const id of item.panes.itemIds) {
          const pane = s.items.find((i) => i.id === id)
          if (!pane) continue
          pane.lastActiveAt = now
          this.noteShown(id)
          this.tabs.ensure(pane)
        }
      } else {
        this.tabs.ensure(item)
      }
      this.core.store.changed()
    }
    if (this.overlayState?.kind === 'find') this.closeOverlay(false)
    this.layout()
    // a sign-in dialog waiting for the tab now selected is asked; one for the tab left behind waits
    onTabSelected(this)
    if (opts.focus !== false && !this.overlayState) this.focusContent()
    this.core.scheduleBroadcast()
  }

  /** round 5: the activatable items of this window in sidebar order (a blank window has only its own Today tabs) */
  order(): Item[] {
    const s = this.core.store.state
    return this.blank ? blankItems(s, this.id) : sidebarOrder(s, this.space(), this.key)
  }

  switchSpace(spaceId: string): boolean {
    if (this.blank) return false // a blank window has no spaces to switch between
    const space = spaceById(this.core.store.state, spaceId)
    // a private window stays on its own space; a regular window never shows a private one
    if (!space || !this.mayShow(space)) return false
    this.activeSpaceId = space.id
    const pick = this.pickItemForSpace(space)
    this.activeItemId = null
    if (!this.gone()) this.win.setBackgroundColor(baseColor(space, isDark(space.theme, this.core.systemDark())))
    this.activate(pick?.id ?? null)
    return true
  }

  focusContent(): void {
    if (this.gone()) return
    const wc = this.activeContents()
    if (wc) wc.focus()
    else if (!this.shell.webContents.isDestroyed()) this.shell.webContents.focus()
  }

  overlayLayout(): OverlayLayout {
    const o = this.overlayState
    if (!o) return 'none'
    if (o.kind === 'find') return o.replace ? 'findReplace' : 'find'
    if (o.kind === 'sidebar') return 'sidebar'
    if (o.kind === 'toast') return o.wide ? 'toastWide' : 'toast'
    if (o.kind === 'splitDrop') return 'content'
    if (o.kind === 'swipe') return 'swipe'
    return 'full'
  }

  layout(): void {
    if (this.gone()) return
    // (a pane taken out of the split in front)
    this.noteFront()
    this.leaveFind()
    // a page in full screen whose tab closed or is no longer in front leaves it
    if (this.fullPages.length) {
      const { ids } = panesInFront(this)
      this.endFullPages(this.fullPages.filter((p) => !ids.includes(p.id) || this.tabs.get(p.id)?.webContents !== p.wc))
    }
    const [width, height] = this.win.getContentSize()
    const settings = this.core.store.state.settings
    const visible = this.sidebarVisible()
    const { ids: active, split } = visiblePanes(this)
    const L = computeLayout({
      width,
      height,
      sidebarVisible: visible,
      sidebarWidth: settings.sidebarWidth,
      panes: active.length,
      split,
      overlay: this.overlayLayout(),
      ...(this.overlayState?.kind === 'swipe' ? { swipe: { pane: this.overlayState.pane, dir: this.overlayState.dir } } : {}),
      sidePanel: this.sidePanelWidth(),
      pageFull: this.pageFull()
    })
    this.shell.setBounds(L.shell)
    this.tabs.show(active, L.panes, this.fullPage())
    // the extension side panel beside the panes, under the overlay
    extensionApis()?.sidePanels.place(this, L.sidePanel)
    this.paneRects = L.panes
    this.dividers = L.dividers.map((d) => ({ ...d, layout: split?.layout ?? 'horizontal' }))
    const content = this.win.contentView
    if (L.overlay) {
      // adding an existing child moves it to the top of the z-order
      content.addChildView(this.overlay)
      this.overlay.setBounds(L.overlay)
      this.overlayAttached = true
    } else if (this.overlayAttached) {
      content.removeChildView(this.overlay)
      this.overlayAttached = false
    }
    this.win.setWindowButtonVisibility(settings.sidebarVisible || this.overlayState?.kind === 'sidebar' || this.fullscreen)
  }

  /** the width of the extension side panel shown in this window (0 for none) */
  sidePanelWidth(): number {
    return extensionApis()?.sidePanels.widthFor(this) ?? 0
  }

  addChildView(view: WebContentsView): void {
    if (!this.closed && !this.win.isDestroyed()) this.win.contentView.addChildView(view)
  }

  removeChildView(view: WebContentsView): void {
    if (!this.closed && !this.win.isDestroyed()) this.win.contentView.removeChildView(view)
  }

  /** the content area (the region drop zones cover), window coordinates */
  contentRect(): Rect {
    if (this.gone()) return { x: 0, y: 0, width: 0, height: 0 }
    const [width, height] = this.win.getContentSize()
    const settings = this.core.store.state.settings
    const L = computeLayout({ width, height, sidebarVisible: this.sidebarVisible(), sidebarWidth: settings.sidebarWidth, panes: 1, overlay: 'content', pageFull: this.pageFull() })
    return L.overlay ?? { x: 0, y: 0, width, height }
  }

  isOverlayAttached(): boolean {
    return this.overlayAttached
  }

  openOverlay(state: OverlayInput, focus = true): void {
    if (this.toastTimer && state.kind !== 'toast') {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
    // (another overlay takes the bar's place)
    if (state.kind !== 'find') this.endFind()
    this.overlayState = { ...state, seq: ++this.overlaySeq } as OverlayState
    this.overlayAt = Date.now()
    this.layout()
    if (focus && !this.overlay.webContents.isDestroyed()) this.overlay.webContents.focus()
    this.core.scheduleBroadcast()
  }

  /** ends the find bar's search in the page it is in, before the bar closes or another page comes in front */
  private endFind(): void {
    const f = this.finding
    this.finding = null
    f?.end()
  }

  /** the search belongs to one pane of a split: the bar closes when another one gets the focus, as with another tab */
  private leaveFind(): void {
    if (this.overlayState?.kind === 'find' && this.finding && this.finding.itemId !== this.focusedItemId()) this.closeOverlay(false)
  }

  /** the find bar's words, searched in the page in front (none: the search ends); false with no page there */
  find(query: string): boolean {
    const wc = this.activeContents()
    if (!wc) return false
    if (query) {
      const f = this.findHere(wc)
      if (f) f.search(query)
      else wc.findInPage(query)
    } else {
      this.endFind()
      wc.stopFindInPage('clearSelection')
      this.onFindResult(this.focusedItemId() ?? '', 0, 0)
    }
    return true
  }

  /** with the find bar open: on to the next match, or back to the one before */
  findStep(query: string, forward: boolean): void {
    this.overlayAt = Date.now()
    const wc = this.activeContents()
    if (wc) this.findHere(wc)?.step(query, forward)
  }

  /** the find bar's search in this page, the one in front; null with no find bar */
  private findHere(wc: WebContents): PageFind | null {
    const id = this.focusedItemId()
    if (!id || this.overlayState?.kind !== 'find') return null
    if (this.finding?.wc === wc) return this.finding
    this.endFind()
    return (this.finding = new PageFind(id, wc, (count) => {
      const o = this.overlayState
      if (o?.kind !== 'find') return
      if (count) {
        delete o.waiting
        this.onFindResult(id, count.active, count.matches, true)
      } else {
        delete o.stoppedAt
        Object.assign(o, { active: 0, matches: 0, waiting: true })
        this.core.scheduleBroadcast()
      }
    }))
  }

  closeOverlay(refocus = true): void {
    if (!this.overlayState) return
    this.endFind()
    const closed = this.overlayState
    this.overlayState = null
    this.layout()
    if (refocus) this.focusContent()
    this.core.scheduleBroadcast()
    // a dismissed permission prompt denies once; one that waited behind another overlay comes up
    onPermissionOverlayClosed(this, closed.kind === 'permission' ? { kind: closed.kind, promptId: closed.promptId } : { kind: closed.kind })
    onDialogOverlayClosed(this, closed.kind === 'dialog' ? { kind: closed.kind, promptId: closed.promptId } : { kind: closed.kind })
    if (this.waiting !== null && !this.overlayState && !this.gone()) this.notice(this.waiting)
  }

  /**
   * a toast that says why a command did nothing. The find bar and the sidebar shown over the page close for it; behind
   * any other overlay (the command bar, a question) it waits, and shows when that closes
   */
  notice(message: string): void {
    if (this.gone()) return
    this.waiting = message
    const kind = this.overlayState?.kind
    // (the keyboard goes to the page then, if the person is still in this window)
    if (kind === 'find' || kind === 'sidebar') return this.closeOverlay(personIn(this.win, this.core.test))
    if (kind && kind !== 'toast') return
    this.waiting = null
    this.toast(message, { ms: 5000, wide: true })
  }

  /** wide: a whole sentence, on one line where the window has the room */
  toast(message: string, opts: { ms?: number; wide?: boolean } = {}): void {
    if (this.overlayState && this.overlayState.kind !== 'toast') return
    this.openOverlay({ kind: 'toast', message, ...(opts.wide ? { wide: true } : {}) }, false)
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      if (this.overlayState?.kind === 'toast') this.closeOverlay(false)
    }, opts.ms ?? 1600)
  }

  /** what the engine found in a page (TabViews). The bar's own search says itself what counts of it: told */
  onFindResult(itemId: string, active: number, matches: number, told = false): void {
    const o = this.overlayState
    if (itemId !== this.focusedItemId() || o?.kind !== 'find' || (this.finding && !told)) return
    o.active = active
    o.matches = matches
    this.core.scheduleBroadcast()
  }

  runtime(): WindowRuntime {
    // a window that is closing reads as it was last seen (its native window throws on every read)
    if (!this.gone()) {
      const r = this.win.getBounds()
      this.lastBounds = { x: r.x, y: r.y, width: r.width, height: r.height }
    }
    const b = this.lastBounds
    return {
      id: this.id,
      activeSpaceId: this.activeSpaceId,
      activeItemId: this.activeItemId,
      sidebarVisible: this.sidebarVisible(),
      bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
      loaded: [...this.tabs.mru],
      tabs: Object.fromEntries([...this.tabs.runtime].map(([id, r]) => [id, this.media.decorate(id, r)])),
      overlay: this.overlayState,
      renamingItemId: this.renamingItemId,
      fullscreen: this.fullscreen,
      // round 2a
      kind: 'main',
      focusedPane: this.focusedPane(),
      paneRects: this.paneRects,
      dividers: this.dividers,
      media: this.media.runtime(),
      // round 3c
      incognito: this.incognito,
      // round 5
      blank: this.blank,
      ...(this.key ? { windowKey: this.key } : {}),
      sidePanel: this.sidePanelRuntime
    }
  }

  /** 0-based focused pane of the active split in this window */
  focusedPane(): number {
    const item = this.activeItem()
    return isSplit(item) ? focusedIndex(item, this) : 0
  }

  /** a tab page got keyboard focus: if it is a pane of the active split, focus that pane, in this window only */
  onTabFocus(itemId: string): void {
    const item = this.activeItem()
    if (!isSplit(item)) return
    const idx = item.panes.itemIds.indexOf(itemId)
    if (idx < 0) return
    if (idx === focusedIndex(item, this)) return this.keepPane()
    this.paneFocus.set(item.id, itemId)
    this.core.store.update(() => (item.panes.focused = idx))
    this.leaveFind()
    this.tabs.tellSelected()
  }

  /** the focused pane of the split in front is the one kept with the split: another window's can have been kept since */
  keepPane(): void {
    const item = this.activeItem()
    if (!isSplit(item)) return
    const idx = focusedIndex(item, this)
    if (idx === focusedIndex(item)) return
    item.panes.focused = idx
    this.core.store.saveQuietly()
  }

  /** the address of this window's own page of an item; '' with none loaded here, or none shown yet */
  private pageAddress(itemId: string): string {
    const wc = this.tabs.get(itemId)?.webContents
    if (!wc || wc.isDestroyed()) return ''
    const url = shownUrl(wc)
    // the error page stands for the address that failed
    return errorAddressOf(url) ?? url
  }

  /** an item with the address, title and icon of this window's own page of it; as it is with none loaded here */
  ownPage(item: Item, url = this.pageAddress(item.id)): Item {
    const wc = this.tabs.get(item.id)?.webContents
    if (item.kind !== 'tab' || !url || !wc) return item
    const own = this.tabs.icons.get(item.id)
    // (a page that named no icon of its own goes by the item's when that is from the same host, as icons are kept; file:,
    // data: and about:blank addresses have an empty host, so there it takes the page that named the icon (hostlessPage);
    // when that is not known (an icon kept from before a restart), the item's address stands for it)
    const host = hostOf(url)
    const named = this.core.iconPage.get(item)
    const from = named && named.icon === item.favicon ? named.url : item.url
    const same = host === (item.faviconHost ?? hostOf(item.url)) && (host !== '' || hostlessPage(url) === hostlessPage(from))
    const { favicon, faviconHost } = own ? { favicon: own.icon, faviconHost: own.icon ? own.host : undefined } : same ? item : { favicon: null, faviconHost: undefined }
    return { ...item, url, title: shownTitle(wc) || (url === item.url ? item.title : ''), favicon, faviconHost }
  }

  /**
   * an item as this window shows it: for the state sent to its pages (the address bar, the sidebar, the command bar) and
   * for the commands that ask here. A pinned tab or a favorite has a page of its own in each window, and the item keeps what one of them showed last (Core.speaker): a
   * window with a page of a tab that another window had one of too goes by its own page, also while that page writes the
   * item, which can still hold what the other one wrote (settleSpeaker waits for a page that loads). Its address is the
   * one the page was sent to while that is on its way, else the one it is at
   */
  asShown(item: Item): Item {
    if (isSplit(item)) return this.ownSplit(item)
    this.core.settleSpeaker(item)
    if (!this.core.severalPages.has(item.id) && this.core.speaker(item) === this) return item
    return this.ownPage(item, this.tabs.sentAddress(item.id) ?? this.pageAddress(item.id))
  }

  /** the tab in front as this window shows it: of a split, the pane this window has focused */
  shownTab(): Item | undefined {
    const item = this.frontTab()
    return item && this.asShown(item)
  }

  /** the tab in front, or of a split the focused pane, as it is stored */
  private frontTab(): Item | undefined {
    return this.core.store.state.items.find((i) => i.id === this.focusedItemId()) ?? this.activeItem()
  }

  /**
   * a tab (the one in front by default) as a bookmark takes it: by the page that is there, also while the tab is on its
   * way to another address. As asShown, which can be the address it is on its way to, while no page has arrived here
   * yet, with none loaded here, and after the page crashed
   */
  arrived(item = this.frontTab()): Item | undefined {
    if (!item) return undefined
    const shown = this.asShown(item)
    const wc = this.tabs.get(item.id)?.webContents
    if (item.kind !== 'tab' || !wc || wc.isDestroyed() || wc.isCrashed() || wc.getURL().startsWith('view-source:')) return shown
    const at = arrivedUrl(wc)
    // (the error page stands for the address that failed)
    const url = errorAddressOf(at) ?? at
    return !url || url === shown.url ? shown : this.ownPage(item, url)
  }

  /**
   * a split as this window shows it: with its own focused pane, and that pane's address, title and icon. A window that
   * lists a split it never had a pane of focused takes the one kept with the split, once: its row stays on that pane
   * when another window's is kept
   */
  private ownSplit(split: Item & { panes: SplitPanes }): Item {
    const focused = focusedIndex(split, this)
    const pane = this.core.store.state.items.find((i) => i.id === split.panes.itemIds[focused])
    if (!pane) return split
    if (!this.paneFocus.has(split.id) && this.lists(split)) this.paneFocus.set(split.id, pane.id)
    const { url, title, favicon } = this.asShown(pane)
    return { ...split, url, title, favicon, panes: { ...split.panes, focused } }
  }

  noteShown(id: string): void {
    this.shownAt.set(id, ++showCount)
  }

  viewState(): ViewState {
    const stored = this.core.store.state
    // (also with one window open: a window that closed can have written the item last)
    const state = withPrivateSites(this, { ...stored, items: stored.items.map((i) => (isSplit(i) || this.tabs.views.has(i.id) ? this.asShown(i) : i)) })
    // the closed tabs of the profile this window shows and of profiles that are gone; a private window sees only those it
    // closed (offersClosed)
    const archive = state.archive.filter((a) => this.offersClosed(a.item))
    return { state: archive.length === state.archive.length ? state : { ...state, archive }, window: this.runtime(), systemDark: this.core.systemDark(), secrets: secretsView(this.privateProfileId) }
  }

  sendState(): void {
    if (this.gone()) return
    const vs = this.viewState()
    // every send is a structured clone of the whole state, and the archive (up to 2000 entries) is most of it in a
    // long-used profile: the sidebar never shows the archive, so it gets the state without it
    const shell = this.shell.webContents
    if (!shell.isDestroyed()) shell.send('swyr:state', { ...vs, state: { ...vs.state, archive: [] } })
    // the overlay is off screen unless it is attached: it gets the state while attached, plus one last time after it
    // detaches so it never shows a stale overlay when it is attached again (it reads the state itself when it loads)
    const overlay = this.overlay.webContents
    if (!overlay.isDestroyed() && (this.overlayAttached || this.overlaySynced)) overlay.send('swyr:state', vs)
    this.overlaySynced = this.overlayAttached
    for (const [, v] of this.tabs.views) {
      const wc = v.webContents
      if (!wc.isDestroyed() && wc.getURL().startsWith('swyr:')) wc.send('swyr:state', vs)
    }
  }

  /** the swipe arrow on the pane that shows wc: opened once per gesture, then moved with cheap events */
  showSwipe(wc: WebContents, dir: 'back' | 'forward', progress: number, armed: boolean): void {
    const id = this.tabs.idOf(wc)
    const pane = id ? visiblePanes(this).ids.indexOf(id) : -1
    if (pane < 0) return
    const o = this.overlayState
    // another overlay (the command bar, a dialog, a prompt) stays; the swipe still works, without the arrow
    if (o && o.kind !== 'swipe' && o.kind !== 'toast') return
    if (this.swipeTimer) {
      clearTimeout(this.swipeTimer)
      this.swipeTimer = null
    }
    if (o?.kind === 'swipe' && o.pane === pane && o.dir === dir) {
      o.progress = progress
      o.armed = armed
    } else {
      this.openOverlay({ kind: 'swipe', pane, dir, progress, armed }, false)
    }
    if (!this.overlay.webContents.isDestroyed()) this.overlay.webContents.send('swyr:event', { type: 'swipe', progress, armed })
  }

  /** the gesture ended: the arrow finishes its move (in on commit, out on cancel) and goes */
  endSwipe(done: 'commit' | 'cancel'): void {
    const o = this.overlayState
    if (o?.kind !== 'swipe') return
    if (!this.overlay.webContents.isDestroyed()) this.overlay.webContents.send('swyr:event', { type: 'swipe', progress: done === 'commit' ? 1 : 0, armed: done === 'commit', done })
    if (this.swipeTimer) clearTimeout(this.swipeTimer)
    const seq = o.seq
    this.swipeTimer = setTimeout(() => {
      this.swipeTimer = null
      if (this.overlayState?.kind === 'swipe' && this.overlayState.seq === seq) this.closeOverlay(false)
    }, SWIPE_LINGER_MS)
  }

  sendEvent(event: unknown): void {
    if (!this.shell.webContents.isDestroyed()) this.shell.webContents.send('swyr:event', event)
  }

  ownsContents(wc: WebContents): 'shell' | 'overlay' | 'tab' | null {
    if (wc === this.shell.webContents) return 'shell'
    if (wc === this.overlay.webContents) return 'overlay'
    return this.tabs.idOf(wc) ? 'tab' : null
  }
}
