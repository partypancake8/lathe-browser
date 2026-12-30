// chrome.sidePanel: an extension page docked at the right of a window's content area, beside the page (over its right
// part where a narrow window has no room for both), as a WebContentsView in the extension's own profile session. One panel shows per window: the extension panel open for
// the tab in front (a tab-specific panel), else the window's global panel of the profile the window shows. Global
// panels are kept per window and profile: an extension opens, closes or replaces only its own profile's, and a window
// that switches to another profile's space hides the panel (its page stays) until it switches back. Panels keep their page while hidden behind
// another tab, close with their tab, their window, their extension, the header's close button or window.close().
// sidePanel.open works only in response to a user action, as in Chrome (userActions.ts): a click on the extension's
// toolbar button or menu item, its keyboard command, or a click in one of its own pages.
import { WebContentsView, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import type { SidePanelRects } from '../../layout/Layout'
import { securePrefs } from '../../security/Hardening'
import { apiError, apiHandler, isRecord, type ApiEvent, type LibraryContext } from './common'
import type { ApiWindow, ExtensionApiHost } from './host'
import { windowSeenBy } from './lastWindow'
import { sidePanelUrl } from './patterns'
import type { UserActions } from './userActions'

export const SIDE_PANEL_GESTURE_ERROR = '`sidePanel.open()` may only be called in response to a user gesture.'

interface PanelOptions {
  /** the path as the extension gave it, and the URL it names */
  path?: string
  url?: string
  enabled?: boolean
}

interface ExtensionPanels {
  global: PanelOptions
  tabs: Map<number, PanelOptions>
  openOnAction: boolean
}

interface OpenPanel {
  ses: Session
  extensionId: string
}

interface PanelView {
  view: WebContentsView
  /** the view's page (kept here: a view drops its webContents once the page is gone) */
  wc: WebContents
  extensionId: string
  ses: Session
  /** the URL last loaded */
  url: string
  /** the tab a tab-specific panel belongs to, null for the window's global panel */
  tabId: number | null
  contextId: string
}

interface WindowPanels {
  /** the global panel open per profile session */
  globals: Map<Session, OpenPanel>
  tabs: Map<number, OpenPanel>
  views: Map<string, PanelView>
  shown: string | null
}

interface Resolved extends OpenPanel {
  key: string
  url: string
  path: string
  tabId: number | null
}

const SIDE_PANEL_RADIUS = 10

export class SidePanels {
  private readonly options = new WeakMap<Session, Map<string, ExtensionPanels>>()
  private readonly wins = new Map<number, WindowPanels>()
  private readonly contexts = new Map<Session, LibraryContext>()
  private readonly watchedTabs = new WeakSet<WebContents>()
  /** a key per profile session, for the view keys */
  private readonly sesKeys = new WeakMap<Session, number>()
  private nextSesKey = 1

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly userActions: UserActions
  ) {}

  install(ctx: LibraryContext): void {
    this.contexts.set(ctx.session, ctx)
    const r = ctx.router
    const P = 'sidePanel'
    apiHandler(r, 'sidePanel.setOptions', (e, opts) => this.setOptions(e, opts, ctx.session), P)
    apiHandler(r, 'sidePanel.getOptions', (e, opts) => this.getOptions(e, opts, ctx.session), P)
    apiHandler(r, 'sidePanel.setPanelBehavior', (e, b) => this.setBehavior(e, b, ctx.session), P)
    apiHandler(r, 'sidePanel.getPanelBehavior', (e) => ({ openPanelOnActionClick: this.ext(e.extension, ctx.session).openOnAction }), P)
    apiHandler(r, 'sidePanel.open', (e, opts) => this.openFromApi(e, opts, ctx), P)
    apiHandler(r, 'sidePanel.close', (e, opts) => this.closeFromApi(e, opts, ctx), P)
    // the side panel contexts of an extension, for runtime.getContexts
    apiHandler(r, 'runtime.swyrPanelContexts', (e) => this.contextsOf(e.extension.id, ctx.session))
    const exts = ctx.session.extensions
    exts.on('extension-unloaded', (_e, ext) => {
      this.closeExtension(ctx.session, ext.id)
      this.options.get(ctx.session)?.delete(ext.id)
    })
  }

  // ----- options

  private ext(ext: Electron.Extension, ses: Session): ExtensionPanels {
    let map = this.options.get(ses)
    if (!map) this.options.set(ses, (map = new Map()))
    let e = map.get(ext.id)
    if (!e) {
      const def = (ext.manifest as { side_panel?: { default_path?: unknown } }).side_panel?.default_path
      const url = sidePanelUrl(ext.id, def)
      e = { global: url ? { path: String(def), url, enabled: true } : { enabled: true }, tabs: new Map(), openOnAction: false }
      map.set(ext.id, e)
    }
    return e
  }

  private extById(ses: Session, id: string): ExtensionPanels | undefined {
    const ext = ses.extensions.getExtension(id)
    return ext ? this.ext(ext, ses) : undefined
  }

  /** the options in effect for a tab: tab-specific ones over the global ones */
  private effective(ses: Session, extensionId: string, tabId: number | undefined): { enabled: boolean; url?: string; path?: string; tabSpecific: boolean } {
    const e = this.extById(ses, extensionId)
    if (!e) return { enabled: false, tabSpecific: false }
    const t = tabId !== undefined ? e.tabs.get(tabId) : undefined
    const tabSpecific = Boolean(t?.url)
    return {
      enabled: t?.enabled ?? e.global.enabled ?? true,
      url: t?.url ?? e.global.url,
      path: t?.path ?? e.global.path,
      tabSpecific
    }
  }

  private setOptions(e: ApiEvent, opts: unknown, ses: Session): unknown {
    if (!isRecord(opts)) throw new Error('Invalid options.')
    const ext = this.ext(e.extension, ses)
    let target: PanelOptions = ext.global
    if (opts.tabId !== undefined) {
      if (typeof opts.tabId !== 'number' || !this.tab(ses, opts.tabId)) throw new Error(`No tab with tabId: ${String(opts.tabId)}.`)
      target = ext.tabs.get(opts.tabId) ?? {}
      ext.tabs.set(opts.tabId, target)
      this.watchTab(ses, opts.tabId)
    }
    if (opts.path !== undefined) {
      const url = sidePanelUrl(e.extension.id, opts.path)
      if (!url) throw new Error(`Invalid path: ${String(opts.path)}.`)
      target.path = String(opts.path)
      target.url = url
    }
    if (typeof opts.enabled === 'boolean') target.enabled = opts.enabled
    // a panel that is disabled now closes; one whose path changed shows the new page
    for (const [winId, wp] of this.wins) {
      for (const [tabId, open] of [...wp.tabs]) {
        if (open.ses === ses && open.extensionId === e.extension.id && !this.effective(ses, open.extensionId, tabId).enabled) this.dropOpen(winId, { tabId })
      }
      if (wp.globals.get(ses)?.extensionId === e.extension.id && ext.global.enabled === false) this.dropOpen(winId, { global: ses })
    }
    this.relayout(ses, e.extension.id)
    return undefined
  }

  private getOptions(e: ApiEvent, opts: unknown, ses: Session): unknown {
    const ext = this.ext(e.extension, ses)
    const tabId = isRecord(opts) && typeof opts.tabId === 'number' ? opts.tabId : undefined
    if (tabId === undefined) return { enabled: ext.global.enabled ?? true, ...(ext.global.path ? { path: ext.global.path } : {}) }
    const eff = this.effective(ses, e.extension.id, tabId)
    return { tabId, enabled: eff.enabled, ...(eff.path ? { path: eff.path } : {}) }
  }

  private setBehavior(e: ApiEvent, b: unknown, ses: Session): unknown {
    if (!isRecord(b)) throw new Error('Invalid behavior.')
    const ext = this.ext(e.extension, ses)
    if (typeof b.openPanelOnActionClick === 'boolean') ext.openOnAction = b.openPanelOnActionClick
    return undefined
  }

  /** the extension asked the toolbar button to open its panel instead of a click event */
  opensOnAction(ses: Session, extensionId: string): boolean {
    return this.extById(ses, extensionId)?.openOnAction === true
  }

  // ----- open and close

  private tab(ses: Session, tabId: number): WebContents | undefined {
    const wc = this.contexts.get(ses)?.store.getTabById(tabId)
    return wc && !wc.isDestroyed() ? wc : undefined
  }

  private openFromApi(e: ApiEvent, opts: unknown, ctx: LibraryContext): unknown {
    if (!isRecord(opts) || (opts.tabId === undefined && opts.windowId === undefined)) throw new Error('At least one of `tabId` and `windowId` must be provided')
    const ses = ctx.session
    if (typeof opts.tabId === 'number') {
      const wc = this.tab(ses, opts.tabId)
      const w = wc ? this.host.windowOfTab(wc) : undefined
      if (!wc || !w) throw new Error(`No tab with tabId: ${opts.tabId}.`)
      if (!this.userActions.takeFor(e, ses)) throw new Error(SIDE_PANEL_GESTURE_ERROR)
      if (!this.open(w, ses, e.extension.id, opts.tabId)) return apiError(`No active side panel for tabId: ${opts.tabId}`)
      return undefined
    }
    const w = typeof opts.windowId === 'number' ? this.host.windowById(opts.windowId) : undefined
    // a private window or another profile's window is answered like an id that names no window
    if (!windowSeenBy(this.host, w, ses)) throw new Error(`No window with id: ${String(opts.windowId)}.`)
    if (!this.userActions.takeFor(e, ses)) throw new Error(SIDE_PANEL_GESTURE_ERROR)
    if (!this.open(w, ses, e.extension.id, undefined)) return apiError(`No active side panel for windowId: ${w.id}`)
    return undefined
  }

  private closeFromApi(e: ApiEvent, opts: unknown, ctx: LibraryContext): unknown {
    if (!isRecord(opts) || (opts.tabId === undefined && opts.windowId === undefined)) throw new Error('At least one of `tabId` and `windowId` must be provided')
    const ses = ctx.session
    if (typeof opts.tabId === 'number') {
      const wc = this.tab(ses, opts.tabId)
      const w = wc ? this.host.windowOfTab(wc) : undefined
      const wp = w ? this.wins.get(w.id) : undefined
      const own = wp?.tabs.get(opts.tabId)
      if (own?.extensionId === e.extension.id && own.ses === ses) {
        this.dropOpen(w!.id, { tabId: opts.tabId })
        return undefined
      }
      if (wp?.globals.get(ses)?.extensionId === e.extension.id) {
        this.dropOpen(w!.id, { global: ses })
        return undefined
      }
      throw new Error(`No active side panel for tabId: ${opts.tabId}`)
    }
    const w = typeof opts.windowId === 'number' ? this.host.windowById(opts.windowId) : undefined
    const wp = w ? this.wins.get(w.id) : undefined
    // only the panel of the caller's own profile
    if (!w || wp?.globals.get(ses)?.extensionId !== e.extension.id) throw new Error(`No active side panel for windowId: ${String(opts.windowId)}`)
    this.dropOpen(w.id, { global: ses })
    return undefined
  }

  /**
   * open an extension's panel in a window: for one tab when the extension set tab-specific options for it, else as
   * the window's global panel. False when the extension has no enabled panel there.
   */
  open(w: ApiWindow, ses: Session, extensionId: string, tabId: number | undefined): boolean {
    const eff = this.effective(ses, extensionId, tabId)
    if (!eff.enabled || !eff.url) return false
    const wp = this.windowPanels(w.id)
    const entry = { ses, extensionId }
    // another extension's panel in the same place closes (its page with it), like Chrome
    if (tabId !== undefined && eff.tabSpecific) {
      if (wp.tabs.get(tabId)?.extensionId !== extensionId) this.dropOpen(w.id, { tabId })
      wp.tabs.set(tabId, entry)
      this.watchTab(ses, tabId)
    } else {
      if (wp.globals.get(ses)?.extensionId !== extensionId) this.dropOpen(w.id, { global: ses })
      wp.globals.set(ses, entry)
    }
    w.layout()
    this.emit(ses, extensionId, 'sidePanel.onOpened', { windowId: w.id, path: eff.path ?? '', ...(tabId !== undefined && eff.tabSpecific ? { tabId } : {}) })
    return true
  }

  /**
   * the toolbar button of an extension whose panel opens on action click: toggles its panel for the tab in front. A
   * panel that is open but not on screen (a page in full screen has its place) stays open: a click closes what the
   * person sees
   */
  toggleForAction(w: ApiWindow, tab: WebContents, extensionId: string): boolean {
    const open = this.resolve(w)
    if (open && open.extensionId === extensionId && open.ses === tab.session) {
      if (this.wins.get(w.id)?.shown === open.key) this.closeShown(w)
      else w.layout()
      return true
    }
    return this.open(w, tab.session, extensionId, tab.id)
  }

  /** whether a tab-specific panel is open for a tab, on screen or behind another tab */
  openForTab(tabId: number): boolean {
    return [...this.wins.values()].some((wp) => wp.tabs.has(tabId))
  }

  /** the header's close button: closes the panel in front */
  closeShown(w: ApiWindow): boolean {
    const r = this.resolve(w)
    if (!r) return false
    if (r.tabId !== null) this.dropOpen(w.id, { tabId: r.tabId })
    else {
      const wc = w.activeContents()
      const wp = this.wins.get(w.id)
      if (wc && wp?.tabs.has(wc.id)) this.dropOpen(w.id, { tabId: wc.id })
      else this.dropOpen(w.id, { global: r.ses })
    }
    return true
  }

  /** the key of a panel's view: its profile, its extension, and its tab or global */
  private viewKey(ses: Session, extensionId: string, tabId: number | null): string {
    let k = this.sesKeys.get(ses)
    if (k === undefined) this.sesKeys.set(ses, (k = this.nextSesKey++))
    return `${k}|${extensionId}|${tabId === null ? 'global' : `tab:${tabId}`}`
  }

  private dropOpen(winId: number, which: { tabId?: number; global?: Session }): void {
    const wp = this.wins.get(winId)
    if (!wp) return
    let closed: OpenPanel | null = null
    if (which.tabId !== undefined) {
      closed = wp.tabs.get(which.tabId) ?? null
      wp.tabs.delete(which.tabId)
      if (closed) this.destroyView(wp, this.viewKey(closed.ses, closed.extensionId, which.tabId))
    } else if (which.global) {
      closed = wp.globals.get(which.global) ?? null
      wp.globals.delete(which.global)
      if (closed) this.destroyView(wp, this.viewKey(closed.ses, closed.extensionId, null))
    }
    const w = this.host.windowById(winId)
    if (closed) {
      const eff = this.effective(closed.ses, closed.extensionId, which.tabId)
      this.emit(closed.ses, closed.extensionId, 'sidePanel.onClosed', { windowId: winId, path: eff.path ?? '', ...(which.tabId !== undefined ? { tabId: which.tabId } : {}) })
    }
    w?.layout()
  }

  private destroyView(wp: WindowPanels, key: string): void {
    const pv = wp.views.get(key)
    if (!pv) return
    wp.views.delete(key)
    if (wp.shown === key) wp.shown = null
    const w = [...this.wins].find(([, x]) => x === wp)?.[0]
    const win = w !== undefined ? this.host.windowById(w) : undefined
    try {
      win?.removeChildView(pv.view)
    } catch {
      /* the window is gone */
    }
    if (!pv.wc.isDestroyed()) pv.wc.close()
  }

  private closeExtension(ses: Session, extensionId: string): void {
    for (const [winId, wp] of this.wins) {
      for (const [tabId, open] of [...wp.tabs]) if (open.ses === ses && open.extensionId === extensionId) this.dropOpen(winId, { tabId })
      if (wp.globals.get(ses)?.extensionId === extensionId) this.dropOpen(winId, { global: ses })
      for (const [key, pv] of [...wp.views]) if (pv.ses === ses && pv.extensionId === extensionId) this.destroyView(wp, key)
    }
  }

  /** a window closed: its panels go */
  forgetWindow(winId: number): void {
    const wp = this.wins.get(winId)
    if (!wp) return
    this.wins.delete(winId)
    for (const pv of wp.views.values()) if (!pv.wc.isDestroyed()) pv.wc.close()
  }

  private watchTab(ses: Session, tabId: number): void {
    const wc = this.tab(ses, tabId)
    if (!wc || this.watchedTabs.has(wc)) return
    this.watchedTabs.add(wc)
    wc.once('destroyed', () => {
      this.options.get(ses)?.forEach((e) => e.tabs.delete(tabId))
      for (const [winId, wp] of this.wins) if (wp.tabs.has(tabId)) this.dropOpen(winId, { tabId })
    })
  }

  private windowPanels(id: number): WindowPanels {
    let wp = this.wins.get(id)
    if (!wp) this.wins.set(id, (wp = { globals: new Map(), tabs: new Map(), views: new Map(), shown: null }))
    return wp
  }

  private relayout(ses: Session, extensionId: string): void {
    for (const [winId, wp] of this.wins) {
      const uses = wp.globals.get(ses)?.extensionId === extensionId || [...wp.tabs.values()].some((o) => o.extensionId === extensionId && o.ses === ses)
      if (uses) this.host.windowById(winId)?.layout()
    }
  }

  private emit(ses: Session, extensionId: string, name: string, info: unknown): void {
    this.contexts.get(ses)?.router.sendEvent(extensionId, name, info)
  }

  // ----- layout (called from the window's layout)

  /** the panel that shows in a window right now, if any */
  private resolve(w: ApiWindow): Resolved | null {
    const wp = this.wins.get(w.id)
    if (!wp) return null
    const wc = w.activeContents()
    const tabId = wc?.id
    let open: OpenPanel | undefined
    if (tabId !== undefined && wp.tabs.has(tabId)) open = wp.tabs.get(tabId)
    // the global panel of the profile the window shows now
    else if (wc) open = wp.globals.get(wc.session)
    else open = [...wp.globals].find(([ses]) => this.host.windowShowsProfileOf(w, ses))?.[1]
    if (!open) return null
    const eff = this.effective(open.ses, open.extensionId, tabId)
    if (!eff.enabled || !eff.url) return null
    const specific = eff.tabSpecific && tabId !== undefined && wp.tabs.get(tabId) === open
    return {
      ...open,
      key: this.viewKey(open.ses, open.extensionId, specific ? tabId! : null),
      url: eff.url,
      path: eff.path ?? '',
      tabId: specific ? tabId! : null
    }
  }

  /** the panel width a window lays out with (0 when no panel shows) */
  widthFor(w: ApiWindow): number {
    return this.resolve(w) ? this.host.sidePanelWidth() : 0
  }

  /** attach the panel that shows (at rects.view), detach any other */
  place(w: ApiWindow, rects: SidePanelRects | null): void {
    const wp = this.wins.get(w.id)
    if (!wp) return
    const r = rects ? this.resolve(w) : null
    if (wp.shown && (!r || wp.shown !== r.key)) {
      const old = wp.views.get(wp.shown)
      if (old) w.removeChildView(old.view)
      wp.shown = null
    }
    if (!r || !rects) {
      this.host.setSidePanelRuntime(w, null)
      return
    }
    let pv = wp.views.get(r.key)
    if (!pv) pv = this.createView(w, wp, r)
    else if (pv.url !== r.url) {
      pv.url = r.url
      void pv.wc.loadURL(r.url).catch(() => undefined)
    }
    w.addChildView(pv.view)
    pv.view.setBounds(rects.view)
    wp.shown = r.key
    const label = this.host.extensionLabel(r.ses, r.extensionId)
    this.host.setSidePanelRuntime(w, { extensionId: r.extensionId, title: label.name, iconDataUrl: label.iconDataUrl, frame: rects.frame, divider: rects.divider })
  }

  private createView(w: ApiWindow, wp: WindowPanels, r: Resolved): PanelView {
    const view = new WebContentsView({ webPreferences: securePrefs({ session: r.ses }) })
    view.setBorderRadius(SIDE_PANEL_RADIUS)
    view.setBackgroundColor('#ffffff')
    const wc = view.webContents
    const own = `chrome-extension://${r.extensionId}/`
    const pv: PanelView = { view, wc, extensionId: r.extensionId, ses: r.ses, url: r.url, tabId: r.tabId, contextId: randomUUID() }
    wp.views.set(r.key, pv)
    this.host.wireShortcuts(wc, w)
    // the panel shows the extension's own pages; a link to the web opens as a tab beside it, never a popup window
    const toTab = (url: string): void => {
      if (/^https?:\/\//i.test(url)) void this.host.openTab(w, url)
    }
    wc.setWindowOpenHandler(({ url }) => {
      toTab(url)
      return { action: 'deny' }
    })
    wc.on('will-navigate', (e) => {
      if (e.url.startsWith(own)) return
      e.preventDefault()
      toTab(e.url)
    })
    // (fires for a frame too, which will-navigate does not: a frame in the panel may load web pages, also through a redirect)
    wc.on('will-redirect', (e) => {
      if (e.isMainFrame && !e.url.startsWith(own)) e.preventDefault()
    })
    // window.close() in the panel page, or a crash: the panel closes
    wc.once('destroyed', () => this.viewGone(w.id, r.key, pv))
    wc.on('render-process-gone', () => this.viewGone(w.id, r.key, pv))
    void wc.loadURL(r.url).catch(() => undefined)
    return pv
  }

  private viewGone(winId: number, key: string, pv: PanelView): void {
    const wp = this.wins.get(winId)
    if (!wp || wp.views.get(key) !== pv) return
    if (pv.tabId !== null) {
      if (wp.tabs.get(pv.tabId)?.extensionId === pv.extensionId) this.dropOpen(winId, { tabId: pv.tabId })
    } else if (wp.globals.get(pv.ses)?.extensionId === pv.extensionId) {
      this.dropOpen(winId, { global: pv.ses })
    }
    this.destroyView(wp, key)
    this.host.windowById(winId)?.layout()
  }

  /** runtime.getContexts entries for an extension's side panels */
  contextsOf(extensionId: string, ses: Session): unknown[] {
    const out: unknown[] = []
    for (const [winId, wp] of this.wins) {
      for (const pv of wp.views.values()) {
        if (pv.extensionId !== extensionId || pv.ses !== ses || pv.wc.isDestroyed()) continue
        const url = pv.wc.getURL() || pv.url
        out.push({
          contextType: 'SIDE_PANEL',
          contextId: pv.contextId,
          tabId: -1,
          windowId: winId,
          frameId: 0,
          documentUrl: url,
          documentOrigin: `chrome-extension://${extensionId}`,
          incognito: false
        })
      }
    }
    return out
  }

  /** the view of the panel shown in a window (the test hook's window capture draws it) */
  shownView(w: ApiWindow): WebContentsView | undefined {
    const wp = this.wins.get(w.id)
    const pv = wp?.shown ? wp.views.get(wp.shown) : undefined
    return pv && !pv.wc.isDestroyed() ? pv.view : undefined
  }

  /** test support: the page of the panel shown in a window */
  shownContents(w: ApiWindow): WebContents | undefined {
    const wp = this.wins.get(w.id)
    const pv = wp?.shown ? wp.views.get(wp.shown) : undefined
    return pv && !pv.wc.isDestroyed() ? pv.wc : undefined
  }
}
