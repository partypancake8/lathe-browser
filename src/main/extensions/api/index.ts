// swyr's extension API layer on top of electron-chrome-extensions: the side panel API, the debugger API, tab groups
// and the gaps of the library (see misc.ts), installed on the router of every profile session. The matching
// chrome.* functions are defined in extension contexts by src/preload/extensionApis.ts and extensionApiWorld.ts
// (namespaces the library does not have, and fixes to the library's own).
// What an extension sees of a tab (TabAccess): url, pendingUrl, title and favIconUrl only with the "tabs" permission,
// a host permission for the page, or an activeTab grant on it, and a groupId only for its own groups. That holds for
// every tabs and windows call and for the tabs, windows, action, context menu and command events, library ones
// included (their results and events are filtered here, per extension).
import type { ContextMenuParams, Input, MenuItemConstructorOptions, Session, WebContents } from 'electron'
import { reloadPage } from '../../dialogs/PageDialogs'
import { ActionApi, type LibraryActions } from './action'
import { ActiveTabGrants } from './activeTab'
import { AuthProviders } from './authProvider'
import { API_ERROR_KEY, apiError, apiHandler, hasPermission, hostPermissions, isRecord, type ApiEvent, type LibraryContext, type Router, type TabsInternals } from './common'
import { ExtensionCommands } from './commands'
import { ExtensionContexts } from './contexts'
import { DebuggerApi } from './debugger'
import { DocumentIds } from './documents'
import { ExtensionInfo } from './extensionInfo'
import { InstalledEvents } from './installed'
import { Favicons } from './favicon'
import type { ApiWindow, ExtensionApiHost } from './host'
import { MiscApis, type TabAccess } from './misc'
import { extensionMayReachPage, matchesPattern } from './patterns'
import { PrivacyApi } from './privacy'
import { StaticRulesets } from './rulesets'
import { TabValues } from './tabValues'
import { installLibraryGates } from './libraryGates'
import { followLastWindow, lastWindowFor, windowSeenBy } from './lastWindow'
import { installSenderKinds } from './senders'
import { SidePanels } from './sidePanel'
import { TabGroups } from './tabGroups'
import { TabsExtra } from './tabsExtra'
import { UserActions } from './userActions'
import { countCalls } from '../workerWork'
import { ZoomApi } from './zoom'
import { hasShownPage } from '../../views/spareMark'

/** the tab fields an extension reads only with "tabs", a host permission for the page, or activeTab */
const PRIVATE_TAB_FIELDS = ['url', 'pendingUrl', 'title', 'favIconUrl'] as const

/** events whose arguments carry tab details (the index of the tab, or of a window with tabs) */
const TAB_EVENTS: Record<string, { tab?: number; window?: number; changeInfo?: number }> = {
  'tabs.onCreated': { tab: 0 },
  'tabs.onUpdated': { changeInfo: 1, tab: 2 },
  'windows.onCreated': { window: 0 },
  'windows.onBoundsChanged': { window: 0 },
  'browserAction.onClicked': { tab: 0 },
  'action.onClicked': { tab: 0 },
  'contextMenus.onClicked': { tab: 1 },
  'commands.onCommand': { tab: 1 }
}

/** library handlers whose results carry tab details */
const TAB_RESULTS = ['tabs.get', 'tabs.getCurrent', 'tabs.getAllInWindow', 'tabs.create', 'tabs.update', 'windows.get', 'windows.getCurrent', 'windows.getLastFocused', 'windows.getAll', 'windows.create', 'windows.update']

/**
 * library handlers that take tab ids, and the ids a call names (none: the call is about the tab in front). An id that
 * is no live tab of the caller's profile fails as in Chrome ("No tab with id: N."), never answers { id: -1 } or does
 * nothing; a private window's tab is in another session's list, so it is reported exactly like an unknown id
 */
const TAB_ID_CALLS: Record<string, (args: unknown[]) => unknown[]> = {
  'tabs.get': (a) => [a[0]],
  'tabs.update': (a) => (typeof a[0] === 'number' ? [a[0]] : []),
  'tabs.reload': (a) => (typeof a[0] === 'number' ? [a[0]] : []),
  'tabs.goBack': (a) => (typeof a[0] === 'number' ? [a[0]] : []),
  'tabs.goForward': (a) => (typeof a[0] === 'number' ? [a[0]] : []),
  'tabs.remove': (a) => (Array.isArray(a[0]) ? a[0] : [a[0]])
}

/** library window getters and the argument that holds their query options ({ populate }) */
const WINDOW_QUERIES: Record<string, number> = { 'windows.get': 1, 'windows.getCurrent': 0, 'windows.getLastFocused': 0, 'windows.getAll': 0 }

interface LibraryInternals {
  ctx: LibraryContext
  api: {
    tabs: TabsInternals
    browserAction?: LibraryActions
    contextMenus: {
      menus: Map<string, Map<string | number, Record<string, unknown>>>
      onClicked(extensionId: string, menuItemId: string | number, wc: WebContents, params: ContextMenuParams): void
    }
  }
}

export class ExtensionApis {
  readonly sidePanels: SidePanels
  readonly debugger: DebuggerApi
  readonly tabGroups: TabGroups
  readonly misc: MiscApis
  /** activeTab grants made by gestures on an extension (toolbar button, its menu items, its keyboard commands) */
  readonly activeTab = new ActiveTabGrants()
  /** user actions on an extension, for the calls that need one */
  readonly userActions = new UserActions()
  readonly commands: ExtensionCommands
  readonly favicons = new Favicons()
  readonly zoom: ZoomApi
  readonly privacy = new PrivacyApi()
  readonly authProviders = new AuthProviders()
  readonly staticRulesets = new StaticRulesets()
  /** what extensions set for one tab, which ends with the tab's page */
  private readonly tabValues = new TabValues()
  /** action setIcon with pixels, enable / disable / isEnabled (the toolbar reads them) */
  readonly action: ActionApi
  /** tabs.move, highlight and detectLanguage */
  readonly tabsExtra: TabsExtra
  /** extension.isAllowedFileSchemeAccess / isAllowedIncognitoAccess, fontSettings.getFontList */
  readonly extensionInfo = new ExtensionInfo()
  /** runtime.onInstalled, which the engine never fires */
  readonly installed = new InstalledEvents()
  /** what an extension may see of a tab */
  readonly access: TabAccess
  /** runtime.getContexts and extension.getViews for the pages swyr hosts */
  readonly contexts: ExtensionContexts
  /** webNavigation documentId and parentDocumentId */
  readonly documents = new DocumentIds()
  /** set by Extensions: a click on an extension's toolbar button (for _execute_action) */
  clickAction: ((tab: WebContents, extensionId: string) => boolean) | null = null
  private readonly internals = new Map<Session, LibraryInternals>()

  constructor(readonly host: ExtensionApiHost) {
    const tabsOf = (ses: Session): TabsInternals | undefined => this.internals.get(ses)?.api.tabs
    this.sidePanels = new SidePanels(host, this.userActions)
    this.contexts = new ExtensionContexts(host, (id, ses) => this.sidePanels.contextsOf(id, ses))
    this.debugger = new DebuggerApi(host)
    this.tabGroups = new TabGroups(host, tabsOf, (e, ctx, tabs, props) => this.tabsExtra.moveTogether(e, ctx, tabs, props))
    this.access = {
      mayRead: (ext, wc) => this.mayReadTab(ext, wc),
      view: (ses, ext, details) => this.tabFor(ses, ext, details)
    }
    this.misc = new MiscApis(host, tabsOf, this.access, (ses) => this.internals.get(ses)?.api.contextMenus.menus, this.activeTab, this.tabValues)
    this.zoom = new ZoomApi(host)
    this.action = new ActionApi(host, this.tabValues)
    this.tabsExtra = new TabsExtra(host, this.misc, this.access, tabsOf)
    this.commands = new ExtensionCommands((ses, extensionId, name, tab, w) => this.runCommand(ses, extensionId, name, tab, w))
  }

  /** whether an extension may read a tab's url, title and favicon (Chrome's rule) */
  mayReadTab(ext: Electron.Extension, wc: WebContents | undefined): boolean {
    if (hasPermission(ext, 'tabs')) return true
    if (!wc || wc.isDestroyed()) return false
    const url = wc.getURL()
    return hostPermissions(ext).some((p) => matchesPattern(p, url)) || this.activeTab.has(wc, ext.id)
  }

  /** a tab's details as extension `ext` may see them (a copy; the library's cached details are shared) */
  tabFor(ses: Session, ext: Electron.Extension, details: Record<string, unknown>): Record<string, unknown> {
    const out = { ...details }
    const id = typeof out.id === 'number' ? out.id : -1
    const wc = id >= 0 ? this.internals.get(ses)?.ctx.store.getTabById(id) : undefined
    if (!this.mayReadTab(ext, wc)) for (const k of PRIVATE_TAB_FIELDS) delete out[k]
    // a tab that has shown nothing has no address or title, also when its page was made ahead
    else if (wc && !wc.isDestroyed() && !hasShownPage(wc)) for (const k of ['url', 'title'] as const) if (k in out) out[k] = ''
    if ('groupId' in out || wc) out.groupId = this.tabGroups.groupIdFor(ses, id, ext.id)
    return out
  }

  /** a window's details (with its tabs) as extension `ext` may see them */
  private windowFor(ses: Session, ext: Electron.Extension, details: Record<string, unknown>): Record<string, unknown> {
    if (!Array.isArray(details.tabs)) return details
    return { ...details, tabs: details.tabs.map((t) => (isRecord(t) ? this.tabFor(ses, ext, t) : t)) }
  }

  /** window details (one or a list) with the tabs each window has now, in tab order */
  private populated(ses: Session, r: unknown): unknown {
    const lib = this.internals.get(ses)
    if (!lib) return r
    const store = lib.ctx.store
    // the same details and the same tabs as tabs.query({ windowId }) (MiscApis.details: index, pinned and title fresh)
    const one = (w: unknown): unknown => {
      if (!isRecord(w) || typeof w.id !== 'number' || w.id < 0) return w
      const tabs = [...store.tabs]
        .filter((tab) => !tab.isDestroyed() && this.host.windowOfTab(tab))
        .map((tab) => this.misc.details(lib.ctx, tab))
        .filter((t) => t.windowId === w.id)
        .sort((a, b) => Number(a.index) - Number(b.index))
      return { ...w, tabs }
    }
    return Array.isArray(r) ? r.map(one) : one(r)
  }

  /** a result of a tabs or windows call, filtered for the extension that made it */
  private resultFor(ses: Session, ext: Electron.Extension | undefined, name: string, r: unknown): unknown {
    if (!ext) return r
    const one = (x: unknown): unknown => (isRecord(x) ? (name.startsWith('windows.') ? this.windowFor(ses, ext, x) : this.tabFor(ses, ext, x)) : x)
    return Array.isArray(r) ? r.map(one) : one(r)
  }

  /**
   * the library's tabs and windows calls and every event with tab details go through TabAccess: results are
   * filtered for the caller, and an event is sent to each listening extension with the details it may see (a
   * tabs.onUpdated whose only changes it may not see is not sent to it)
   */
  private guardTabs(ctx: LibraryContext): void {
    const ses = ctx.session
    const router = ctx.router as Router & { handlers?: Map<string, { callback: (e: { extension?: Electron.Extension }, ...a: unknown[]) => unknown }>; listeners?: Map<string, Array<{ extensionId: string }>> }
    // tabs.reload as the library makes it (tab id and bypassCache read the same way), through reloadPage: a reload
    // before a tab's first commit waits for its first load instead of crashing the page
    const reload = router.handlers?.get('tabs.reload')
    if (reload) {
      reload.callback = (_e, a, b) => {
        const tabId = typeof a === 'number' ? a : undefined
        const props = isRecord(a) ? a : isRecord(b) ? b : {}
        const tab = tabId ? ctx.store.getTabById(tabId) : ctx.store.getActiveTabOfCurrentWindow()
        if (tab && !tab.isDestroyed()) reloadPage(tab, props.bypassCache === true, null)
      }
    }
    for (const [name, idsOf] of Object.entries(TAB_ID_CALLS)) {
      const h = router.handlers?.get(name)
      if (!h) continue
      const orig = h.callback
      h.callback = (event, ...args) => {
        for (const id of idsOf(args)) {
          const wc = typeof id === 'number' ? ctx.store.getTabById(id) : undefined
          if (!wc || wc.isDestroyed()) return apiError(`No tab with id: ${String(id)}.`)
        }
        return orig(event, ...args)
      }
    }
    for (const name of TAB_RESULTS) {
      const h = router.handlers?.get(name)
      if (!h) continue
      const orig = h.callback
      const query = WINDOW_QUERIES[name]
      h.callback = async (event, ...args) => {
        let r = await orig(event, ...args)
        if (isRecord(r) && API_ERROR_KEY in r) return r
        // the library knows a window only once one of its tabs is tracked: a worker that asked for the window in
        // front before that (at start, in a window with no tab yet) got null, where Chrome answers the window
        if ((name === 'windows.getCurrent' || name === 'windows.getLastFocused') && !isRecord(r)) {
          r = this.untrackedWindow(ctx, event as ApiEvent, name === 'windows.getCurrent')
          if (!r) return apiError(name === 'windows.getCurrent' ? 'No current window' : 'No last-focused window')
        }
        // populate: the library keeps each window's tab list from the moment it first described the window (empty
        // for a window whose tabs came later), so a worker that asked for the tab in front of the window got none
        if (query !== undefined && isRecord(args[query]) && args[query].populate === true) r = this.populated(ses, r)
        return this.resultFor(ses, event.extension, name, r)
      }
    }
    const send = router.sendEvent.bind(router)
    router.sendEvent = (target: string | undefined, eventName: string, ...args: unknown[]): void => {
      // the focus of a window the extension cannot see now (lastWindow.ts)
      if (eventName === 'windows.onFocusChanged' && !windowSeenBy(this.host, this.host.windowById(Number(args[0])), ses)) return
      const shape = TAB_EVENTS[eventName]
      if (!shape) return send(target, eventName, ...args)
      const ids = target ? [target] : [...new Set((router.listeners?.get(eventName) ?? []).map((l) => l.extensionId))]
      for (const id of ids) {
        const ext = ses.extensions.getExtension(id)
        if (!ext) continue
        const a = [...args]
        if (shape.tab !== undefined && isRecord(a[shape.tab])) a[shape.tab] = this.tabFor(ses, ext, a[shape.tab] as Record<string, unknown>)
        if (shape.window !== undefined && isRecord(a[shape.window])) a[shape.window] = this.windowFor(ses, ext, a[shape.window] as Record<string, unknown>)
        if (shape.changeInfo !== undefined && isRecord(a[shape.changeInfo])) {
          const change = { ...(a[shape.changeInfo] as Record<string, unknown>) }
          const tab = isRecord(a[shape.tab ?? -1]) ? (a[shape.tab!] as Record<string, unknown>) : {}
          for (const k of PRIVATE_TAB_FIELDS) if (k in change && !(k in tab)) delete change[k]
          if ('groupId' in change) change.groupId = tab.groupId ?? -1
          if (!Object.keys(change).length) continue
          a[shape.changeInfo] = change
        }
        send(id, eventName, ...a)
      }
    }
    // commands.getAll: each command with the key it really has in swyr (none when swyr or another extension holds it)
    apiHandler(ctx.router, 'commands.getAll', (e) => this.commands.getAll(ses, e.extension.id))
  }

  /**
   * the details of the window a windows.getCurrent (the caller's own window for a page, else the one used last) or
   * windows.getLastFocused call means, when the library does not know it yet: a window showing this profile, never a
   * private one, with the fields the library gives a window
   */
  private untrackedWindow(ctx: LibraryContext, e: ApiEvent, current: boolean): Record<string, unknown> | null {
    const ses = ctx.session
    const own = current && e?.extension ? this.misc.currentWindowId(e, ses) : undefined
    const pick = own !== undefined ? this.host.windowById(own) : lastWindowFor(this.host, ses)
    if (!pick) return null
    const win = pick.win
    const [left, top] = win.getPosition()
    const [width, height] = win.getSize()
    const state = win.isFullScreen() ? 'fullscreen' : win.isMinimized() ? 'minimized' : win.isMaximized() ? 'maximized' : 'normal'
    return { id: pick.id, focused: win.isFocused(), top, left, width, height, tabs: [], incognito: false, type: 'normal', state, alwaysOnTop: win.isAlwaysOnTop(), sessionId: 'default' }
  }

  /** a key press no swyr binding uses: an extension keyboard command, if one asked for that key */
  handleKey(input: Input, w: ApiWindow): boolean {
    return this.commands.handleKey(input, w)
  }

  /** run an extension keyboard command for the tab in front: a user action on the extension, like its button */
  private runCommand(ses: Session, extensionId: string, name: string, tab: WebContents, w: ApiWindow): void {
    if (!ses.extensions.getExtension(extensionId)) return
    const isAction = name === '_execute_action' || name === '_execute_browser_action' || name === '_execute_page_action'
    // the key of a disabled toolbar button is ignored like a click on it: it grants nothing
    if (isAction && !this.action.isEnabled(ses, extensionId, tab.id)) return
    this.activeTab.grant(tab, extensionId)
    this.userActions.grant(ses, extensionId)
    if (isAction) {
      this.clickAction?.(tab, extensionId)
      return
    }
    if (name === '_execute_side_panel') {
      // the key itself is the user action this opening uses
      this.userActions.take(ses, extensionId)
      this.sidePanels.open(w, ses, extensionId, tab.id)
      return
    }
    const lib = this.internals.get(ses)
    const details = lib?.api.tabs.getTabDetails(tab)
    lib?.ctx.router.sendEvent(extensionId, 'commands.onCommand', name, details ? { ...details } : undefined)
  }

  /** install the handlers on one profile session's extensions library instance */
  install(library: unknown): void {
    const lib = library as LibraryInternals
    this.internals.set(lib.ctx.session, lib)
    countCalls(lib.ctx.router, lib.ctx.session)
    followLastWindow(this.host, lib.ctx)
    this.sidePanels.install(lib.ctx)
    this.debugger.install(lib.ctx)
    this.tabGroups.install(lib.ctx)
    this.misc.install(lib.ctx)
    this.favicons.install(lib.ctx)
    this.zoom.install(lib.ctx)
    this.privacy.install(lib.ctx)
    this.authProviders.install(lib.ctx)
    this.staticRulesets.install(lib.ctx)
    this.action.install(lib.ctx, lib.api.browserAction)
    this.tabsExtra.install(lib.ctx)
    this.extensionInfo.install(lib.ctx)
    this.installed.install(lib.ctx)
    this.contexts.install(lib.ctx)
    installSenderKinds(lib.ctx)
    installLibraryGates(lib.ctx, { activeTab: this.activeTab, userActions: this.userActions, host: this.host, currentWindowId: (e) => this.misc.currentWindowId(e, lib.ctx.session), loadedWithoutFileAccess: (id) => this.extensionInfo.loadedWithoutFileAccess(lib.ctx.session, id) })
    this.guardTabs(lib.ctx)
    this.documents.install(lib.ctx)
    lib.ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      this.activeTab.forgetExtension(lib.ctx.session, ext.id)
      this.userActions.forgetExtension(lib.ctx.session, ext.id)
    })
  }

  /**
   * the chrome.contextMenus items for a right-click in a page: one submenu per extension, named after it, so an
   * extension's items can never pass for swyr's own. Choosing one grants the extension activeTab on the tab and
   * reaches its contextMenus.onClicked. None on swyr's own pages or other browser pages (swyr://, chrome://...),
   * where no extension reaches, and only an extension's own items on its own pages; the click checks again what the
   * tab shows then.
   */
  contextMenuItems(wc: WebContents, params: ContextMenuParams): MenuItemConstructorOptions[] {
    const lib = this.internals.get(wc.session)
    if (!lib || wc.isDestroyed()) return []
    const pages = [wc.getURL(), params.pageURL, params.frameURL].filter((u): u is string => typeof u === 'string' && u.length > 0)
    const reaches = (extensionId: string): boolean => !wc.isDestroyed() && pages.concat(wc.getURL()).every((u) => extensionMayReachPage(u, extensionId))
    const contexts = new Set(['all'])
    if (params.mediaType === 'image' || params.mediaType === 'video' || params.mediaType === 'audio') contexts.add(params.mediaType)
    if (params.linkURL) contexts.add('link')
    if (params.frameURL) contexts.add('frame')
    if (params.selectionText) contexts.add('selection')
    if (params.isEditable) contexts.add('editable')
    // as in Chrome, "page" is the least specific context: only where no link, media, selection or field is (a frame's
    // page still counts)
    const media = Boolean(params.mediaType) && params.mediaType !== 'none'
    if (!params.linkURL && !params.selectionText && !params.isEditable && !media) contexts.add('page')
    const target = params.srcURL || params.linkURL
    const doc = params.frameURL || params.pageURL || wc.getURL()
    const matches = (props: Record<string, unknown>): boolean => {
      if (props.visible === false) return false
      const want = Array.isArray(props.contexts) ? props.contexts : typeof props.contexts === 'string' ? [props.contexts] : ['page']
      if (!want.some((c) => contexts.has(String(c)))) return false
      // as in Chrome, an item with targetUrlPatterns shows only for a link or media whose URL matches (never for a
      // click with no target URL)
      const tp = Array.isArray(props.targetUrlPatterns) ? props.targetUrlPatterns : []
      if (tp.length && (!target || !tp.some((p) => matchesPattern(String(p), target)))) return false
      const dp = Array.isArray(props.documentUrlPatterns) ? props.documentUrlPatterns : []
      if (dp.length && !dp.some((p) => matchesPattern(String(p), doc))) return false
      return true
    }
    const out: MenuItemConstructorOptions[] = []
    for (const [extensionId, items] of lib.api.contextMenus.menus) {
      const ext = wc.session.extensions.getExtension(extensionId)
      if (!ext || !reaches(extensionId)) continue
      const all = [...items.values()]
      const build = (parent: unknown): MenuItemConstructorOptions[] =>
        all
          .filter((p) => (p.parentId ?? null) === (parent ?? null) && matches(p))
          .map((p): MenuItemConstructorOptions => {
            if (p.type === 'separator') return { type: 'separator' }
            const id = p.id as string | number
            const title = String(p.title ?? '')
            const label = params.selectionText && title.includes('%s') ? title.split('%s').join(params.selectionText.slice(0, 80)) : title
            const children = build(id)
            if (children.length) return { label, enabled: p.enabled !== false, submenu: children }
            return {
              label,
              enabled: p.enabled !== false,
              ...(p.type === 'checkbox' || p.type === 'radio' ? { type: p.type, checked: p.checked === true } : {}),
              click: () => {
                if (wc.isDestroyed() || !reaches(extensionId)) return
                this.activeTab.grant(wc, extensionId)
                this.userActions.grant(wc.session, extensionId)
                lib.api.contextMenus.onClicked(extensionId, id, wc, params)
              }
            }
          })
      const top = build(null)
      if (top.length) out.push({ label: ext.name || extensionId, submenu: top })
    }
    return out
  }

  /** the library's tab details hook: what swyr knows about a tab that the library does not */
  assignTabDetails(details: Record<string, unknown>, tab: WebContents): void {
    if (tab.isDestroyed()) return
    details.index = this.host.tabIndex(tab)
    details.pinned = this.host.tabPinned(tab)
    // shared by every extension: each sees only its own groups (tabFor)
    details.groupId = -1
    details.highlighted = details.active === true
  }
}

let current: ExtensionApis | null = null
export function setExtensionApis(a: ExtensionApis): void {
  current = a
}
export function extensionApis(): ExtensionApis | null {
  return current
}
