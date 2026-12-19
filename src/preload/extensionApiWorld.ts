// Shared by the two extension preloads. makeBridge runs in the preload's isolated world and talks to swyr's API
// handlers over the extensions library's crx-msg channel; installExtensionApis runs in the extension's main world
// (through contextBridge.executeInMainWorld, so it must not use anything from outside its own body) and defines the
// chrome.* functions on top of the bridge.
//  - the early run (before the library's preload, which freezes the chrome object): the namespaces the library lacks
//    (sidePanel, debugger, tabGroups, identity) and tabs additions;
//  - the late run (after it, chrome is frozen): replacements for library functions that are missing, wrong or
//    swallow errors (tabs.query, tabs.insertCSS, cookies, webNavigation frames, contextMenus.update, notifications,
//    downloads, storage.managed, runtime.getContexts).
// Errors come back as chrome.runtime.lastError in callbacks and as rejected promises otherwise, like Chrome.
import { ipcRenderer } from 'electron'

export interface ApiBridge {
  bind(extensionId: unknown): void
  invoke(name: string, args: unknown[]): Promise<unknown>
  subscribe(name: string, dispatch: (...args: unknown[]) => void): void
  unsubscribe(name: string): void
  /** whether a message sender's tab id is a real tab ('tab'), an extension view that is not one ('view'), or unknown */
  senderKind(tabId: unknown): 'tab' | 'view' | null
  /** what this page itself is (view type, tab, window), for extension.getViews; null in a worker or when unknown */
  selfContext(): { type: string; tabId: number; windowId: number } | null
}

/**
 * the isolated-world half. The extension id is bound once, by swyr's own main-world script before any extension
 * code runs; later calls cannot name another extension.
 */
export function makeBridge(): ApiBridge {
  let bound: string | null = null
  const subs = new Map<string, (e: unknown, ...a: unknown[]) => void>()
  return {
    bind(id) {
      if (bound === null && typeof id === 'string' && /^[a-p]{32}$/.test(id)) bound = id
    },
    invoke(name, args) {
      if (!bound) return Promise.reject(new Error('not an extension context'))
      return ipcRenderer.invoke('crx-msg', bound, name, ...(Array.isArray(args) ? args : []))
    },
    subscribe(name, dispatch) {
      if (!bound || subs.has(name) || typeof name !== 'string') return
      const h = (_e: unknown, ...a: unknown[]): void => dispatch(...a)
      subs.set(name, h)
      ipcRenderer.on(`crx-${name}`, h)
      ipcRenderer.send('crx-add-listener', bound, name)
    },
    unsubscribe(name) {
      const h = subs.get(name)
      if (!h || !bound) return
      subs.delete(name)
      ipcRenderer.removeListener(`crx-${name}`, h)
      ipcRenderer.send('crx-remove-listener', bound, name)
    },
    senderKind(tabId) {
      if (!bound || typeof tabId !== 'number') return null
      try {
        // synchronous, so the listener sees the fixed sender (src/main/extensions/api/senders.ts)
        const r: unknown = ipcRenderer.sendSync('swyr:crx-sender-kind', tabId)
        return r === 'tab' || r === 'view' ? r : null
      } catch {
        return null
      }
    },
    selfContext() {
      if (!bound || process.type === 'service-worker') return null
      try {
        // synchronous: getViews answers at once (src/main/extensions/api/contexts.ts)
        const r: unknown = ipcRenderer.sendSync('swyr:crx-self-context')
        if (!r || typeof r !== 'object') return null
        const o = r as { type?: unknown; tabId?: unknown; windowId?: unknown }
        return typeof o.type === 'string' && typeof o.tabId === 'number' && typeof o.windowId === 'number' ? { type: o.type, tabId: o.tabId, windowId: o.windowId } : null
      } catch {
        return null
      }
    }
  }
}

/** the main-world half; self-contained (it is serialized into the extension's world) */
export function installExtensionApis(bridge: ApiBridge): void {
  type Fn = (...a: unknown[]) => unknown
  type Obj = Record<string, unknown>
  const g = globalThis as unknown as { chrome?: Obj & { runtime?: Obj }; console: { error: Fn } }
  const chrome = g.chrome
  const runtime = chrome?.runtime as (Obj & { id?: string; getManifest?: () => Obj }) | undefined
  const id = runtime?.id
  if (!chrome || !runtime || typeof id !== 'string') return
  bridge.bind(id)
  const phase = Object.isFrozen(chrome) ? 'late' : 'early'
  const manifest = (typeof runtime.getManifest === 'function' ? runtime.getManifest() : {}) as { permissions?: unknown[]; optional_permissions?: unknown[] }
  // optional permissions too: one granted later (permissions.request) needs the same functions; main gates the calls
  const perms = new Set([...(Array.isArray(manifest.permissions) ? manifest.permissions : []), ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : [])])
  const ERR = '__swyrApiError'
  const clean = (m: unknown): string => String(m).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  // the error shows for the callback only; what was there before (the engine's lastError, keepNativeLastError) is
  // put back after it
  const withLastError = (message: string, fn: () => void): void => {
    const rt = (g.chrome as Obj).runtime as Obj
    const before = Object.getOwnPropertyDescriptor(rt, 'lastError')
    try {
      Object.defineProperty(rt, 'lastError', { value: { message }, configurable: true, writable: true, enumerable: true })
    } catch {
      /* a frozen runtime: the promise still rejects */
    }
    try {
      fn()
    } finally {
      try {
        if (before) Object.defineProperty(rt, 'lastError', before)
        else delete rt.lastError
      } catch {
        /* see above */
      }
    }
  }
  const call = (name: string, args: unknown[], cb?: Fn): Promise<unknown> | undefined => {
    const p = Promise.resolve()
      .then(() => bridge.invoke(name, args))
      .then(
        (r) => {
          if (r && typeof r === 'object' && typeof (r as Obj)[ERR] === 'string') throw new Error((r as Obj)[ERR] as string)
          return r
        },
        (err: unknown) => {
          throw new Error(clean((err as Error)?.message ?? err))
        }
      )
    if (typeof cb === 'function') {
      p.then(
        (r) => cb(r),
        (err: Error) => withLastError(err.message, () => cb())
      )
      return undefined
    }
    return p
  }
  const fn =
    (name: string, shape?: (args: unknown[]) => unknown[]): Fn =>
    (...args: unknown[]) => {
      const cb = typeof args[args.length - 1] === 'function' ? (args.pop() as Fn) : undefined
      while (args.length && args[args.length - 1] === undefined) args.pop()
      return call(name, shape ? shape(args) : args, cb)
    }
  class Ev {
    private readonly l: Fn[] = []
    constructor(private readonly name: string) {}
    addListener(cb: Fn): void {
      if (typeof cb !== 'function' || this.l.includes(cb)) return
      this.l.push(cb)
      if (this.l.length === 1) bridge.subscribe(this.name, (...a: unknown[]) => this.emit(...a))
    }
    removeListener(cb: Fn): void {
      const i = this.l.indexOf(cb)
      if (i < 0) return
      this.l.splice(i, 1)
      if (!this.l.length) bridge.unsubscribe(this.name)
    }
    hasListener(cb: Fn): boolean {
      return this.l.includes(cb)
    }
    hasListeners(): boolean {
      return this.l.length > 0
    }
    private emit(...a: unknown[]): void {
      for (const l of [...this.l]) {
        try {
          l(...a)
        } catch (err) {
          g.console.error(`Error in event handler for ${this.name}:`, err)
        }
      }
    }
  }
  const define = (obj: Obj, key: string, value: unknown): void => {
    if (obj[key] !== undefined) return
    try {
      Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true })
    } catch {
      /* not extensible */
    }
  }
  const set = (obj: Obj | undefined, values: Obj): void => {
    if (!obj) return
    for (const [k, v] of Object.entries(values)) {
      try {
        Object.defineProperty(obj, k, { value: v, enumerable: true, configurable: true, writable: true })
      } catch {
        /* frozen */
      }
    }
  }

  if (phase === 'early') {
    if (perms.has('sidePanel')) {
      define(chrome, 'sidePanel', {
        setOptions: fn('sidePanel.setOptions'),
        getOptions: fn('sidePanel.getOptions'),
        setPanelBehavior: fn('sidePanel.setPanelBehavior'),
        getPanelBehavior: fn('sidePanel.getPanelBehavior'),
        open: fn('sidePanel.open'),
        close: fn('sidePanel.close'),
        getLayout: (cb?: Fn) => {
          const layout = { side: 'right' }
          if (typeof cb === 'function') return void Promise.resolve().then(() => cb(layout))
          return Promise.resolve(layout)
        },
        onOpened: new Ev('sidePanel.onOpened'),
        onClosed: new Ev('sidePanel.onClosed'),
        Side: { LEFT: 'left', RIGHT: 'right' }
      })
    }
    if (perms.has('debugger')) {
      define(chrome, 'debugger', {
        attach: fn('debugger.attach'),
        detach: fn('debugger.detach'),
        sendCommand: fn('debugger.sendCommand'),
        getTargets: fn('debugger.getTargets'),
        onEvent: new Ev('debugger.onEvent'),
        onDetach: new Ev('debugger.onDetach'),
        DetachReason: { CANCELED_BY_USER: 'canceled_by_user', TARGET_CLOSED: 'target_closed' },
        TargetInfoType: { BACKGROUND_PAGE: 'background_page', OTHER: 'other', PAGE: 'page', WORKER: 'worker' }
      })
    }
    if (perms.has('tabGroups')) {
      define(chrome, 'tabGroups', {
        get: fn('tabGroups.get'),
        query: fn('tabGroups.query'),
        update: fn('tabGroups.update'),
        move: fn('tabGroups.move'),
        onCreated: new Ev('tabGroups.onCreated'),
        onUpdated: new Ev('tabGroups.onUpdated'),
        onRemoved: new Ev('tabGroups.onRemoved'),
        onMoved: new Ev('tabGroups.onMoved'),
        TAB_GROUP_ID_NONE: -1,
        Color: { GREY: 'grey', BLUE: 'blue', RED: 'red', YELLOW: 'yellow', GREEN: 'green', PINK: 'pink', PURPLE: 'purple', CYAN: 'cyan', ORANGE: 'orange' }
      })
    }
    if (perms.has('identity')) {
      define(chrome, 'identity', {
        launchWebAuthFlow: fn('identity.launchWebAuthFlow'),
        getRedirectURL: (path?: unknown) => `https://${id}.chromiumapp.org/${typeof path === 'string' ? path.replace(/^\//, '') : ''}`,
        getAuthToken: fn('identity.getAuthToken'),
        getProfileUserInfo: fn('identity.getProfileUserInfo'),
        removeCachedAuthToken: fn('identity.removeCachedAuthToken'),
        clearAllCachedAuthTokens: fn('identity.clearAllCachedAuthTokens'),
        getAccounts: (cb?: Fn) => (typeof cb === 'function' ? void Promise.resolve().then(() => cb([])) : Promise.resolve([])),
        onSignInChanged: new Ev('identity.onSignInChanged'),
        AccountStatus: { SYNC: 'SYNC', ANY: 'ANY' }
      })
    }
    // Manifest V2 pages: reading the engine's deprecated extension.sendRequest, onRequest or onRequestExternal throws,
    // and the library's setup reads every property of chrome.extension, so it stopped half way (no browserAction,
    // runtime, storage, tabs or windows functions of its own, chrome never frozen, so none of the fixes below ran
    // either). The library gets a copy without the properties that throw.
    const nativeExtension = chrome.extension as Obj | undefined
    if (nativeExtension) {
      let throws = false
      const copy: Obj = {}
      for (const k of Object.getOwnPropertyNames(nativeExtension)) {
        try {
          const v = nativeExtension[k]
          copy[k] = typeof v === 'function' ? (v as Fn).bind(nativeExtension) : v
        } catch {
          throws = true
        }
      }
      if (throws) {
        try {
          Object.defineProperty(chrome, 'extension', { value: copy, enumerable: true, configurable: true, writable: true })
        } catch {
          /* not replaceable */
        }
      }
    }
    // chrome.omnibox for an extension with a keyword: swyr's address bar does not hand keywords to extensions yet, so
    // the events never fire, but an extension that sets them up at start runs (it threw before)
    const omnibox = (manifest as { omnibox?: { keyword?: unknown } }).omnibox
    if (omnibox && typeof omnibox.keyword === 'string') {
      const DESCRIPTION_MISSING =
        "Error in invocation of omnibox.setDefaultSuggestion(omnibox.DefaultSuggestResult suggestion, optional function callback): Error at parameter 'suggestion': Missing required property 'description'."
      define(chrome, 'omnibox', {
        setDefaultSuggestion: (suggestion: unknown, cb?: Fn) => {
          const okay = !!suggestion && typeof suggestion === 'object' && typeof (suggestion as Obj).description === 'string'
          if (!okay) {
            if (typeof cb === 'function') return void Promise.resolve().then(() => withLastError(DESCRIPTION_MISSING, () => cb()))
            return Promise.reject(new Error(DESCRIPTION_MISSING))
          }
          if (typeof cb === 'function') return void Promise.resolve().then(() => cb())
          return Promise.resolve()
        },
        onInputStarted: new Ev('omnibox.onInputStarted'),
        onInputChanged: new Ev('omnibox.onInputChanged'),
        onInputEntered: new Ev('omnibox.onInputEntered'),
        onInputCancelled: new Ev('omnibox.onInputCancelled'),
        onDeleteSuggestion: new Ev('omnibox.onDeleteSuggestion'),
        OnInputEnteredDisposition: { CURRENT_TAB: 'currentTab', NEW_FOREGROUND_TAB: 'newForegroundTab', NEW_BACKGROUND_TAB: 'newBackgroundTab' },
        DescriptionStyleType: { URL: 'url', MATCH: 'match', DIM: 'dim' }
      })
    }
    if (perms.has('fontSettings')) {
      const existing = chrome.fontSettings as Obj | undefined
      if (existing) set(existing, { getFontList: fn('fontSettings.getFontList') })
      else define(chrome, 'fontSettings', { getFontList: fn('fontSettings.getFontList') })
    }
    const tabs = chrome.tabs as Obj | undefined
    if (tabs) {
      define(tabs, 'group', fn('tabs.group'))
      define(tabs, 'ungroup', fn('tabs.ungroup'))
      define(tabs, 'captureVisibleTab', fn('tabs.captureVisibleTab'))
      define(tabs, 'discard', fn('tabs.discard'))
      define(tabs, 'TAB_ID_NONE', -1)
      define(tabs, 'TAB_INDEX_NONE', -1)
      define(tabs, 'MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND', 2)
    }
    return
  }

  // ----- late: fixes to the library's functions
  const tabs = chrome.tabs as Obj | undefined
  set(tabs, { query: fn('tabs.query'), captureVisibleTab: fn('tabs.captureVisibleTab'), discard: fn('tabs.discard'), group: fn('tabs.group'), ungroup: fn('tabs.ungroup') })
  // tabs.move, highlight and detectLanguage (src/main/extensions/api/tabsExtra.ts), with the events they fire
  set(tabs, {
    move: fn('tabs.move'),
    highlight: fn('tabs.highlight'),
    detectLanguage: fn('tabs.detectLanguage'),
    onMoved: new Ev('tabs.onMoved'),
    onHighlighted: new Ev('tabs.onHighlighted')
  })
  // action / browserAction (src/main/extensions/api/action.ts): setIcon with pixels as well as paths, enable and
  // disable that the toolbar honours, isEnabled; the pixels go as width, height and bytes, and only when the size is
  // one the main process takes (it checks again)
  const pixels = (x: unknown): unknown => {
    if (!x || typeof x !== 'object') return x
    const o = x as { width?: unknown; height?: unknown; data?: unknown }
    const w = Number(o.width)
    const h = Number(o.height)
    if (!(w >= 1 && w <= 128 && h >= 1 && h <= 128)) return { width: o.width, height: o.height }
    const d = o.data as { length?: unknown } | undefined
    const bytes = d && typeof d === 'object' && d.length === w * h * 4 ? Uint8Array.from(d as ArrayLike<number>) : new Uint8Array(0)
    return { width: w, height: h, data: bytes }
  }
  // a path is resolved as Chrome resolves it: against the address of the calling page or worker (so "../icons/a.png"
  // from a worker in a folder, or a full address from runtime.getURL); main checks that it names the extension's own file
  const here = String((globalThis as unknown as { location?: { href?: string } }).location?.href ?? '')
  const resolvePath = (p: unknown): unknown => {
    if (typeof p !== 'string' || !here) return p
    try {
      return new URL(p, here).href
    } catch {
      return p
    }
  }
  const iconDetails = (details: unknown): unknown => {
    if (!details || typeof details !== 'object') return details
    const d = { ...(details as Obj) }
    const img = d.imageData
    if (img && typeof img === 'object') {
      d.imageData = 'width' in (img as Obj) ? pixels(img) : Object.fromEntries(Object.entries(img as Obj).slice(0, 16).map(([k, v]) => [k, pixels(v)]))
    }
    const path = d.path
    if (typeof path === 'string') d.path = resolvePath(path)
    else if (path && typeof path === 'object') d.path = Object.fromEntries(Object.entries(path as Obj).slice(0, 16).map(([k, v]) => [k, resolvePath(v)]))
    return d
  }
  for (const ns of ['action', 'browserAction']) {
    const a = chrome[ns] as Obj | undefined
    if (!a) continue
    set(a, {
      setIcon: fn('action.swyrSetIcon', (args) => [iconDetails(args[0])]),
      enable: fn('action.swyrEnable'),
      disable: fn('action.swyrDisable')
    })
    if (ns === 'action') {
      // swyr shows every extension's button on the toolbar and has no setting to hide one, so this never fires
      set(a, { isEnabled: fn('action.swyrIsEnabled'), onUserSettingsChanged: new Ev('action.onUserSettingsChanged') })
    }
  }
  // extension.isAllowedFileSchemeAccess / isAllowedIncognitoAccess: the real answers (src/main/extensions/api/extensionInfo.ts)
  const extension = chrome.extension as Obj | undefined
  if (extension) {
    set(extension, {
      isAllowedFileSchemeAccess: fn('extension.swyrIsAllowedFileSchemeAccess'),
      isAllowedIncognitoAccess: fn('extension.swyrIsAllowedIncognitoAccess')
    })
    // getBackgroundPage: the engine's own for an event or background page; null without one (a service worker), as in
    // Chrome, where the engine gave undefined
    const bg = (manifest as { background?: { page?: unknown; scripts?: unknown } }).background
    if (!bg || (typeof bg.page !== 'string' && !Array.isArray(bg.scripts))) set(extension, { getBackgroundPage: () => null })
    // getViews: the engine knows none of the pages swyr hosts as extension views (it found no tab, popup or side panel),
    // so the calling page is added when the filter matches it (its type, tab and window, from main); pages in other
    // tabs or windows cannot be reached from here and are listed only where the engine finds them
    const nativeGetViews = extension.getViews as Fn | undefined
    const G = globalThis as unknown as Obj
    if (typeof nativeGetViews === 'function' && G.window === G) {
      let me: { type: string; tabId: number; windowId: number } | null | undefined
      set(extension, {
        getViews(filter?: unknown) {
          const found = nativeGetViews.call(extension, filter) as unknown
          const list = Array.isArray(found) ? [...(found as unknown[])] : []
          if (me === undefined) me = bridge.selfContext()
          const o = (filter && typeof filter === 'object' ? filter : {}) as { type?: unknown; tabId?: unknown; windowId?: unknown }
          const matches =
            me !== null &&
            (o.type === undefined || o.type === me.type) &&
            (o.tabId === undefined || o.tabId === me.tabId) &&
            (o.windowId === undefined || o.windowId === -2 || o.windowId === me.windowId)
          if (matches && !list.includes(G)) list.push(G)
          return list
        }
      })
    }
  }
  // runtime.getBackgroundPage: the engine's answer, with its error reaching a callback as runtime.lastError (the
  // engine set it on its own runtime object, which extensions no longer see)
  const nativeGetBackgroundPage = (runtime as Obj).getBackgroundPage as Fn | undefined
  if (typeof nativeGetBackgroundPage === 'function') {
    set(runtime as Obj, {
      getBackgroundPage(cb?: Fn) {
        const p = Promise.resolve().then(() => nativeGetBackgroundPage.call(runtime))
        if (typeof cb !== 'function') return p
        p.then(
          (r) => cb(r),
          (err: Error) => withLastError(String(err?.message ?? err), () => cb())
        )
        return undefined
      }
    })
  }
  if (perms.has('contextMenus')) set(chrome.contextMenus as Obj | undefined, { update: fn('contextMenus.update') })
  // calls main gates by permission and host (src/main/extensions/api/libraryGates.ts) or refuses for a tab id that is no
  // tab (api/index.ts): their refusals reject here, where the library's own functions resolved them to undefined
  set(tabs, {
    insertCSS: fn('tabs.insertCSS'),
    create: fn('tabs.create'),
    update: fn('tabs.update'),
    get: fn('tabs.get'),
    remove: fn('tabs.remove'),
    reload: fn('tabs.reload'),
    goBack: fn('tabs.goBack'),
    goForward: fn('tabs.goForward')
  })
  set(chrome.windows as Obj | undefined, { create: fn('windows.create') })
  set(chrome.permissions as Obj | undefined, { contains: fn('permissions.contains'), getAll: fn('permissions.getAll'), remove: fn('permissions.remove'), request: fn('permissions.request') })
  set(chrome.cookies as Obj | undefined, Object.fromEntries(['get', 'getAll', 'set', 'remove', 'getAllCookieStores'].map((n) => [n, fn(`cookies.${n}`)])))
  set(chrome.webNavigation as Obj | undefined, { getFrame: fn('webNavigation.getFrame'), getAllFrames: fn('webNavigation.getAllFrames') })
  if (perms.has('notifications')) {
    set(chrome.notifications as Obj | undefined, {
      create: fn('notifications.create'),
      update: fn('notifications.update'),
      clear: fn('notifications.clear'),
      getAll: fn('notifications.getAll'),
      getPermissionLevel: fn('notifications.getPermissionLevel'),
      onClicked: new Ev('notifications.onClicked'),
      onClosed: new Ev('notifications.onClosed'),
      onButtonClicked: new Ev('notifications.onButtonClicked'),
      onPermissionLevelChanged: new Ev('notifications.onPermissionLevelChanged'),
      TemplateType: { BASIC: 'basic', IMAGE: 'image', LIST: 'list', PROGRESS: 'progress' },
      PermissionLevel: { GRANTED: 'granted', DENIED: 'denied' }
    })
  }
  if (perms.has('downloads')) {
    const names = ['download', 'search', 'cancel', 'pause', 'resume', 'erase', 'removeFile', 'setUiOptions', 'setShelfEnabled', 'acceptDanger', 'show', 'showDefaultFolder', 'open', 'getFileIcon']
    set(chrome.downloads as Obj | undefined, {
      ...Object.fromEntries(names.map((n) => [n, fn(`downloads.${n}`)])),
      onCreated: new Ev('downloads.onCreated'),
      onChanged: new Ev('downloads.onChanged'),
      onErased: new Ev('downloads.onErased'),
      onDeterminingFilename: new Ev('downloads.onDeterminingFilename'),
      State: { IN_PROGRESS: 'in_progress', INTERRUPTED: 'interrupted', COMPLETE: 'complete' }
    })
  }
  // storage.managed holds policy: swyr sets none, so it is an empty read-only area (the library pointed it at local)
  const storage = chrome.storage as Obj | undefined
  if (storage) {
    const empty = (keys?: unknown, cb?: Fn): Promise<unknown> | undefined => {
      const c = typeof keys === 'function' ? (keys as Fn) : cb
      if (typeof c === 'function') return void Promise.resolve().then(() => c({}))
      return Promise.resolve({})
    }
    const readOnly = (...a: unknown[]): Promise<unknown> | undefined => {
      const c = a.find((x) => typeof x === 'function') as Fn | undefined
      if (c) return void Promise.resolve().then(() => withLastError('This is a read-only store.', () => c()))
      return Promise.reject(new Error('This is a read-only store.'))
    }
    set(storage, {
      managed: {
        get: empty,
        getKeys: (cb?: Fn) => (typeof cb === 'function' ? void Promise.resolve().then(() => cb([])) : Promise.resolve([])),
        getBytesInUse: (_k?: unknown, cb?: Fn) => {
          const c = typeof _k === 'function' ? (_k as Fn) : cb
          return typeof c === 'function' ? void Promise.resolve().then(() => c(0)) : Promise.resolve(0)
        },
        set: readOnly,
        remove: readOnly,
        clear: readOnly,
        setAccessLevel: readOnly,
        onChanged: new Ev('storage.managed.onChanged')
      }
    })
  }
  // tabs zoom: swyr's own page zoom (src/main/extensions/api/zoom.ts); Electron's versions misread the factor
  set(tabs, {
    getZoom: fn('tabs.getZoom'),
    setZoom: fn('tabs.setZoom'),
    getZoomSettings: fn('tabs.getZoomSettings'),
    setZoomSettings: fn('tabs.setZoomSettings'),
    onZoomChange: new Ev('tabs.onZoomChange'),
    ZoomSettingsMode: { AUTOMATIC: 'automatic', MANUAL: 'manual', DISABLED: 'disabled' },
    ZoomSettingsScope: { PER_ORIGIN: 'per-origin', PER_TAB: 'per-tab' }
  })
  const callbackLast = (a: unknown[]): Fn | undefined => (typeof a[a.length - 1] === 'function' ? (a[a.length - 1] as Fn) : undefined)
  // runtime.requestUpdateCheck: swyr updates extensions itself, so there is never an update to hand over
  set(runtime as Obj, {
    requestUpdateCheck: (cb?: Fn) => {
      const r = { status: 'no_update' }
      if (typeof cb === 'function') return void Promise.resolve().then(() => cb(r))
      return Promise.resolve(r)
    }
  })
  // action badge text colour (remembered in main; Electron's version dropped it)
  if (chrome.action) set(chrome.action as Obj, { setBadgeTextColor: fn('action.swyrSetBadgeTextColor'), getBadgeTextColor: fn('action.swyrGetBadgeTextColor') })
  // privacy.services (src/main/extensions/api/privacy.ts): only with the "privacy" permission, as in Chrome; the
  // library's placeholders, which never answered, are taken away from extensions without it
  const privacy = chrome.privacy as Obj | undefined
  if (privacy) {
    if (perms.has('privacy')) {
      const setting = (name: string): Obj => ({
        get: (...a: unknown[]) => call('privacy.swyrGet', [name], callbackLast(a)),
        set: (details: unknown, cb?: Fn) => call('privacy.swyrSet', [name, details], typeof cb === 'function' ? () => cb() : undefined),
        clear: (...a: unknown[]) => {
          const cb = callbackLast(a)
          return call('privacy.swyrClear', [name], cb ? () => cb() : undefined)
        },
        onChange: new Ev(`privacy.services.${name}.onChange`)
      })
      const services = (privacy.services && typeof privacy.services === 'object' ? privacy.services : {}) as Obj
      set(services, Object.fromEntries(['passwordSavingEnabled', 'autofillEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled'].map((n) => [n, setting(n)])))
      // settings of features swyr does not have: off, not controllable, set and clear refused (main says so)
      const fixed = (full: string): Obj => ({
        get: (...a: unknown[]) => call('privacy.swyrGet', [full], callbackLast(a)),
        set: (_details: unknown, cb?: Fn) => call('privacy.swyrSet', [full, _details], typeof cb === 'function' ? () => cb() : undefined),
        clear: (...a: unknown[]) => {
          const cb = callbackLast(a)
          return call('privacy.swyrClear', [full], cb ? () => cb() : undefined)
        },
        onChange: new Ev(`privacy.${full}.onChange`)
      })
      set(services, { alternateErrorPagesEnabled: fixed('services.alternateErrorPagesEnabled') })
      const websites = (privacy.websites && typeof privacy.websites === 'object' ? privacy.websites : {}) as Obj
      set(websites, Object.fromEntries(['adMeasurementEnabled', 'fledgeEnabled', 'topicsEnabled'].map((n) => [n, fixed(`websites.${n}`)])))
      set(privacy, { services, websites })
    } else {
      for (const k of Object.keys(privacy)) {
        try {
          delete privacy[k]
        } catch {
          /* fixed */
        }
      }
    }
  }
  // webRequest.onAuthRequired for extensions with "webRequestAuthProvider" (src/main/extensions/api/authProvider.ts):
  // Electron refuses blocking listeners, so swyr asks the extension and passes its answer back. Without the
  // permission the native event stays, which (as in Chrome) takes no blocking listener.
  const webRequest = chrome.webRequest as Obj | undefined
  if (webRequest && perms.has('webRequest') && perms.has('webRequestAuthProvider')) {
    type Listener = { cb: Fn; urls: RegExp[] | null; types: unknown[] | null; tabId: unknown; spec: unknown[] }
    const listeners: Listener[] = []
    const glob = (s: string): string => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    const patternRe = (p: string): RegExp | null => {
      if (p === '<all_urls>') return /^(https?|wss?|ftp|file):/i
      const m = /^(\*|https?|wss?|ftp|file):\/\/(\*|\*\.[^/*]+|[^/*]+)?(\/.*)$/i.exec(p)
      if (!m) return null
      const scheme = m[1] === '*' ? '(https?|wss?)' : m[1]
      const host = !m[2] || m[2] === '*' ? '[^/]*' : m[2].startsWith('*.') ? `([^/]*\\.)?${glob(m[2].slice(2))}(:\\d+)?` : `${glob(m[2])}(:\\d+)?`
      return new RegExp(`^${scheme}://${host}${glob(m[3])}$`, 'i')
    }
    const matches = (l: Listener, d: Obj): boolean => {
      if (l.urls && !l.urls.some((re) => re.test(String(d.url)))) return false
      if (l.types && !l.types.includes(d.type)) return false
      if (typeof l.tabId === 'number' && l.tabId !== d.tabId) return false
      return true
    }
    const dispatch = (...a: unknown[]): void => {
      const d = (a[0] && typeof a[0] === 'object' ? a[0] : {}) as Obj
      let open = 0
      let answered = false
      const answer = (r: unknown): void => {
        if (answered) return
        answered = true
        void call('webRequest.swyrAuthAnswer', [d.requestId, r && typeof r === 'object' ? r : {}])?.catch(() => undefined)
      }
      // as in Chrome: an empty answer decides nothing, a cancel wins at once, credentials wait for the other blocking
      // listeners (a cancel still wins; one second at most, as in main) and the first given are used; when every
      // blocking listener passed, swyr asks
      let creds: Obj | null = null
      const reply = (r: unknown): void => {
        const o = r && typeof r === 'object' ? (r as Obj) : {}
        if (o.cancel === true) return answer(o)
        if (!creds && o.authCredentials && typeof o.authCredentials === 'object') {
          creds = o
          const first = o
          setTimeout(() => answer(first), 1000)
        }
        if (--open <= 0) answer(creds ?? {})
      }
      const heard = listeners.filter((x) => matches(x, d))
      // every blocking listener is counted before the first runs: one that answers at once cannot decide for the rest
      open = heard.filter((l) => l.spec.includes('blocking') || l.spec.includes('asyncBlocking')).length
      for (const l of heard) {
        const blocking = l.spec.includes('blocking')
        const isAsync = l.spec.includes('asyncBlocking')
        let once = false
        try {
          if (isAsync) {
            l.cb({ ...d }, (r: unknown) => {
              if (once) return
              once = true
              reply(r)
            })
          } else if (blocking) reply(l.cb({ ...d }))
          else l.cb({ ...d })
        } catch (err) {
          g.console.error('Error in event handler for webRequest.onAuthRequired:', err)
          if (blocking || (isAsync && !once)) {
            once = true
            reply({})
          }
        }
      }
      if (open <= 0) answer({})
    }
    set(webRequest, {
      onAuthRequired: {
        addListener(cb: unknown, filter?: unknown, spec?: unknown) {
          if (typeof cb !== 'function' || listeners.some((l) => l.cb === cb)) return
          const f = (filter && typeof filter === 'object' ? filter : {}) as Obj
          const urls = Array.isArray(f.urls) ? f.urls.map((u) => patternRe(String(u))).filter((re): re is RegExp => re !== null) : null
          listeners.push({ cb: cb as Fn, urls, types: Array.isArray(f.types) ? f.types : null, tabId: f.tabId, spec: Array.isArray(spec) ? spec : [] })
          if (listeners.length === 1) bridge.subscribe('webRequest.swyrAuthRequired', dispatch)
        },
        removeListener(cb: unknown) {
          const i = listeners.findIndex((l) => l.cb === cb)
          if (i < 0) return
          listeners.splice(i, 1)
          if (!listeners.length) bridge.unsubscribe('webRequest.swyrAuthRequired')
        },
        hasListener: (cb: unknown) => listeners.some((l) => l.cb === cb),
        hasListeners: () => listeners.length > 0
      }
    })
  }
  // static declarativeNetRequest rulesets (src/main/extensions/api/rulesets.ts): the set the extension should have is
  // applied through Chromium's own updateEnabledRulesets before it reads or changes its rulesets, and each change is
  // remembered by swyr
  const dnr = chrome.declarativeNetRequest as Obj | undefined
  const ruleResources = (manifest as { declarative_net_request?: { rule_resources?: unknown } }).declarative_net_request?.rule_resources
  if (dnr && Array.isArray(ruleResources) && ruleResources.length && typeof dnr.updateEnabledRulesets === 'function' && typeof dnr.getEnabledRulesets === 'function') {
    const nativeUpdate = dnr.updateEnabledRulesets as Fn
    const nativeGet = dnr.getEnabledRulesets as Fn
    const ready = Promise.resolve(call('declarativeNetRequest.swyrStaticRulesets', []))
      .then((r) => {
        const o = (r && typeof r === 'object' ? r : {}) as Obj
        return nativeUpdate.call(dnr, { enableRulesetIds: Array.isArray(o.enable) ? o.enable : [], disableRulesetIds: Array.isArray(o.disable) ? o.disable : [] })
      })
      .catch(() => undefined)
    const after = (work: () => Promise<unknown>, cb?: Fn): Promise<unknown> | undefined => {
      const p = ready.then(work)
      if (typeof cb !== 'function') return p
      p.then(
        (r) => cb(r),
        (err: Error) => withLastError(String(err?.message ?? err), () => cb())
      )
      return undefined
    }
    set(dnr, {
      getEnabledRulesets: (cb?: Fn) => after(() => Promise.resolve(nativeGet.call(dnr)), cb),
      updateEnabledRulesets: (options: unknown, cb?: Fn) =>
        after(async () => {
          await nativeUpdate.call(dnr, options)
          await call('declarativeNetRequest.swyrStaticRulesetsChanged', [await nativeGet.call(dnr)])
          return undefined
        }, cb)
    })
  }
  // chrome-extension://<id>/_favicon/?pageUrl=...&size=...: Electron's extension protocol has no such path, so for an
  // extension with the "favicon" permission its own requests for its _favicon URLs (fetch, an <img> src set by
  // script, setAttribute or markup) are answered by swyr (src/main/extensions/api/favicon.ts, which checks the caller
  // and the permission again). Extensions without the permission get Chromium's answer (not found), as before.
  if (perms.has('favicon')) {
    const G = globalThis as unknown as Obj
    const prefix = `chrome-extension://${id}/_favicon`
    const base = (): string => String((G.location as { href?: unknown } | undefined)?.href ?? `chrome-extension://${id}/`)
    const favUrl = (u: unknown): string | null => {
      if (typeof u !== 'string' && !(u instanceof URL)) return null
      try {
        const href = new URL(String(u), base()).href
        return href.startsWith(prefix + '/') || href.startsWith(prefix + '?') ? href : null
      } catch {
        return null
      }
    }
    const icon = (href: string): Promise<string> => call('swyr.favicon', [href]) as Promise<string>
    const nativeFetch = G.fetch as Fn | undefined
    if (typeof nativeFetch === 'function') {
      set(G, {
        fetch(input: unknown, init?: unknown) {
          const raw = typeof input === 'string' || input instanceof URL ? String(input) : input && typeof input === 'object' && typeof (input as { url?: unknown }).url === 'string' ? (input as { url: string }).url : null
          const href = raw === null ? null : favUrl(raw)
          if (!href) return nativeFetch.call(G, input, init)
          return icon(href).then((dataUrl) => {
            const bin = atob(String(dataUrl).slice(String(dataUrl).indexOf(',') + 1))
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })
          })
        }
      })
    }
    type El = { getAttribute(n: string): string | null; querySelectorAll?(q: string): ArrayLike<El>; tagName?: string }
    const Img = G.HTMLImageElement as { prototype: object } | undefined
    const ElementCtor = G.Element as { prototype: { setAttribute: Fn } } | undefined
    const doc = G.document as (El & { documentElement?: unknown }) | undefined
    const desc = Img ? Object.getOwnPropertyDescriptor(Img.prototype, 'src') : undefined
    if (Img && ElementCtor && doc && desc?.set) {
      const srcSet = desc.set
      const nativeSetAttribute = ElementCtor.prototype.setAttribute
      const isImg = (x: unknown): boolean => x instanceof (Img as unknown as new () => object)
      const apply = (img: object, href: string): void => {
        void icon(href).then(
          (dataUrl) => srcSet.call(img, dataUrl),
          () => srcSet.call(img, href)
        )
      }
      try {
        Object.defineProperty(Img.prototype, 'src', {
          ...desc,
          set(this: object, v: unknown) {
            const href = favUrl(v)
            if (href) apply(this, href)
            else srcSet.call(this, v)
          }
        })
        Object.defineProperty(ElementCtor.prototype, 'setAttribute', {
          value: function (this: object, name: unknown, value: unknown) {
            const href = isImg(this) && String(name).toLowerCase() === 'src' ? favUrl(String(value)) : null
            if (href) return apply(this, href)
            return nativeSetAttribute.call(this, name, value)
          },
          configurable: true,
          writable: true,
          enumerable: false
        })
      } catch {
        /* a page that froze the prototypes keeps the default behaviour */
      }
      // images from markup
      const take = (node: unknown): void => {
        const el = node as El
        if (isImg(el)) {
          const href = favUrl(el.getAttribute('src') ?? '')
          if (href) apply(el, href)
        }
        if (typeof el.querySelectorAll === 'function') {
          const list = el.querySelectorAll('img[src*="_favicon"]')
          for (let i = 0; i < list.length; i++) take(list[i])
        }
      }
      const MO = G.MutationObserver as (new (cb: (records: Array<{ addedNodes: ArrayLike<unknown> }>) => void) => { observe(t: unknown, o: unknown): void }) | undefined
      if (MO) {
        new MO((records) => {
          for (const r of records) for (let i = 0; i < r.addedNodes.length; i++) take(r.addedNodes[i])
        }).observe(doc, { childList: true, subtree: true })
      }
    }
  }

  const rt = chrome.runtime as Obj
  // runtime.onInstalled and runtime.onStartup: the engine fires neither (src/main/extensions/api/installed.ts). The
  // first listener asks main once for the event (main answers only the service worker or background page, once); the
  // answer comes after the script that added the listener has run, and every listener added by then hears it.
  const swyrFired = (ev: Obj | undefined, channel: string, name: string, argsOf: (answer: unknown) => unknown[] | null): void => {
    if (!ev || typeof ev.addListener !== 'function' || typeof ev.removeListener !== 'function') return
    const add = ev.addListener as Fn
    const remove = ev.removeListener as Fn
    const heard: Fn[] = []
    let asked = false
    set(ev, {
      addListener: (cb: unknown, ...rest: unknown[]) => {
        const r = add.call(ev, cb, ...rest)
        if (typeof cb === 'function' && !heard.includes(cb as Fn)) heard.push(cb as Fn)
        if (!asked) {
          asked = true
          call(channel, [])?.then(
            (answer) => {
              const args = argsOf(answer)
              if (!args) return
              for (const l of [...heard]) {
                try {
                  l(...args)
                } catch (err) {
                  g.console.error(`Error in event handler for ${name}:`, err)
                }
              }
            },
            () => undefined
          )
        }
        return r
      },
      removeListener: (cb: unknown) => {
        const i = heard.indexOf(cb as Fn)
        if (i >= 0) heard.splice(i, 1)
        return remove.call(ev, cb)
      }
    })
  }
  swyrFired(rt.onInstalled as Obj | undefined, 'runtime.swyrInstalledEvent', 'runtime.onInstalled', (d) => (d && typeof d === 'object' ? [d] : null))
  swyrFired(rt.onStartup as Obj | undefined, 'runtime.swyrStartupEvent', 'runtime.onStartup', (d) => (d === true ? [] : null))
  // sender.tab: Electron gives every sender a tab, Chrome only real tabs. A message or port from a side panel, popup
  // or other extension view (or a frame inside one) arrives without one, as in Chrome, so the extension's own checks
  // on where a message came from hold. Tab ids found to be real tabs are remembered.
  const realTabs = new Set<number>()
  const fixSender = (sender: unknown): void => {
    if (!sender || typeof sender !== 'object') return
    const s = sender as { tab?: { id?: unknown } }
    const tabId = s.tab?.id
    if (typeof tabId !== 'number' || realTabs.has(tabId)) return
    const kind = bridge.senderKind(tabId)
    if (kind === 'tab') realTabs.add(tabId)
    else if (kind === 'view') {
      try {
        delete s.tab
      } catch {
        /* a sender that cannot change keeps its tab */
      }
    }
  }
  const wrapEvent = (ev: unknown, senderOf: (args: unknown[]) => unknown): void => {
    const e = ev as Obj | undefined
    if (!e || typeof e.addListener !== 'function') return
    const add = e.addListener as Fn
    const remove = e.removeListener as Fn
    const has = e.hasListener as Fn
    const wrapped = new WeakMap<Fn, Fn>()
    const wrap = (cb: unknown): unknown => {
      if (typeof cb !== 'function') return cb
      let w = wrapped.get(cb as Fn)
      if (!w) {
        w = function (this: unknown, ...a: unknown[]): unknown {
          fixSender(senderOf(a))
          return (cb as Fn).apply(this, a)
        }
        wrapped.set(cb as Fn, w)
      }
      return w
    }
    const known = (cb: unknown): unknown => (typeof cb === 'function' ? (wrapped.get(cb as Fn) ?? cb) : cb)
    set(e, {
      addListener: (cb: unknown, ...rest: unknown[]) => add.call(e, wrap(cb), ...rest),
      removeListener: (cb: unknown) => remove.call(e, known(cb)),
      hasListener: (cb: unknown) => has.call(e, known(cb))
    })
  }
  wrapEvent(rt.onMessage, (a) => a[1])
  wrapEvent(rt.onMessageExternal, (a) => a[1])
  wrapEvent(rt.onConnect, (a) => (a[0] as Obj | undefined)?.sender)
  wrapEvent(rt.onConnectExternal, (a) => (a[0] as Obj | undefined)?.sender)
  // runtime.getContexts: Chromium's own list (the worker, offscreen documents) with the pages swyr hosts that the
  // engine does not know as extension views: tabs, the action popup and side panels (src/main/extensions/api/contexts.ts)
  const nativeGetContexts = rt.getContexts as Fn | undefined
  if (typeof nativeGetContexts === 'function') {
    set(rt, {
      getContexts(filter?: unknown, cb?: Fn) {
        const f = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>
        const p = Promise.all([Promise.resolve(nativeGetContexts.call(rt, {})).catch(() => []), call('runtime.swyrContexts', []) as Promise<unknown>]).then(([nat, listed]) => {
          const ours = (Array.isArray(listed) ? listed : []) as Obj[]
          const urls = new Set(ours.map((x) => x.documentUrl))
          const kinds = new Set(['TAB', 'POPUP', 'SIDE_PANEL'])
          let all = ((Array.isArray(nat) ? nat : []) as Obj[]).filter((c) => !kinds.has(String(c.contextType)) && !(c.contextType !== 'BACKGROUND' && c.tabId === -1 && urls.has(c.documentUrl))).concat(ours)
          const pick = (key: string, field: string): void => {
            const want = f[key]
            if (Array.isArray(want)) all = all.filter((c) => want.includes(c[field]))
          }
          pick('contextTypes', 'contextType')
          pick('contextIds', 'contextId')
          pick('tabIds', 'tabId')
          pick('windowIds', 'windowId')
          pick('documentIds', 'documentId')
          pick('frameIds', 'frameId')
          pick('documentUrls', 'documentUrl')
          pick('documentOrigins', 'documentOrigin')
          if (typeof f.incognito === 'boolean') all = all.filter((c) => c.incognito === f.incognito)
          return all
        })
        if (typeof cb === 'function') {
          p.then(
            (r) => cb(r),
            (err: Error) => withLastError(err.message, () => cb())
          )
          return undefined
        }
        return p
      }
    })
  }
}

/**
 * chrome.runtime.lastError as Chromium sets it. The extensions library's preload replaces chrome.runtime with a copy of
 * the engine's object, and the engine sets lastError on its own object only: a callback of runtime.sendMessage,
 * tabs.sendMessage or any other engine call that checked chrome.runtime.lastError read nothing, took a failed call
 * for an answer, and the engine then logged "Unchecked runtime.lastError" anyway. The run before the library keeps the
 * engine's runtime aside (on the chrome object, not enumerable); the run after it makes the copy's lastError read the
 * engine's, which also marks it checked. Self-contained: it runs in the extension's main world.
 */
export function keepNativeLastError(): void {
  type Obj = Record<string, unknown>
  const chrome = (globalThis as unknown as { chrome?: Obj }).chrome
  const KEY = '__swyrNativeRuntime'
  if (!chrome) return
  if (!Object.isFrozen(chrome)) {
    const runtime = chrome.runtime
    if (!runtime || chrome[KEY]) return
    try {
      Object.defineProperty(chrome, KEY, { value: runtime, enumerable: false, configurable: false, writable: false })
    } catch {
      /* not extensible */
    }
    return
  }
  const native = chrome[KEY] as Obj | undefined
  const runtime = chrome.runtime as Obj | undefined
  if (!native || !runtime || runtime === native) return
  try {
    Object.defineProperty(runtime, 'lastError', { get: () => native.lastError, set: () => undefined, enumerable: true, configurable: true })
  } catch {
    /* frozen */
  }
}

/**
 * chrome.webRequest.onHeadersReceived as Chromium has it. The extensions library's preload replaces the event with
 * one that its main-process half never fires, so no extension heard a response header. The run before the library
 * keeps the native event aside (on the chrome object, not enumerable); the run after it puts it back. Self-contained:
 * it runs in the extension's main world.
 */
export function keepNativeHeadersReceived(): void {
  type Obj = Record<string, unknown>
  const chrome = (globalThis as unknown as { chrome?: Obj }).chrome
  const KEY = '__swyrNativeHeadersReceived'
  if (!chrome) return
  if (!Object.isFrozen(chrome)) {
    const webRequest = chrome.webRequest as Obj | undefined
    const native = webRequest?.onHeadersReceived
    if (!native || chrome[KEY]) return
    try {
      Object.defineProperty(chrome, KEY, { value: native, enumerable: false, configurable: false, writable: false })
    } catch {
      /* not extensible */
    }
    return
  }
  const native = chrome[KEY]
  const webRequest = chrome.webRequest as Obj | undefined
  if (!native || !webRequest || webRequest.onHeadersReceived === native) return
  try {
    Object.defineProperty(webRequest, 'onHeadersReceived', { value: native, enumerable: true, configurable: true, writable: true })
  } catch {
    /* frozen */
  }
}
