// Shared by the two extension preloads. makeBridge runs in the preload's isolated world and talks to swyr's API
// handlers over the extensions library's crx-msg channel; installExtensionApis runs in the extension's main world
// (through contextBridge.executeInMainWorld, so it must not use anything from outside its own body) and defines the
// chrome.* functions on top of the bridge.
//  - the early run (before the library's preload, which freezes the chrome object): the namespaces the library lacks
//    (sidePanel, debugger, tabGroups, identity) and tabs additions;
//  - the late run (after it, chrome is frozen): replacements for library functions that are missing, wrong or
//    swallow errors (tabs.query, contextMenus.update, notifications, downloads, storage.managed, runtime.getContexts).
// Errors come back as chrome.runtime.lastError in callbacks and as rejected promises otherwise, like Chrome.
import { ipcRenderer } from 'electron'

export interface ApiBridge {
  bind(extensionId: unknown): void
  invoke(name: string, args: unknown[]): Promise<unknown>
  subscribe(name: string, dispatch: (...args: unknown[]) => void): void
  unsubscribe(name: string): void
  /** whether a message sender's tab id is a real tab ('tab'), an extension view that is not one ('view'), or unknown */
  senderKind(tabId: unknown): 'tab' | 'view' | null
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
  const manifest = (typeof runtime.getManifest === 'function' ? runtime.getManifest() : {}) as { permissions?: unknown[] }
  const perms = new Set(Array.isArray(manifest.permissions) ? manifest.permissions : [])
  const ERR = '__swyrApiError'
  const clean = (m: unknown): string => String(m).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
  const withLastError = (message: string, fn: () => void): void => {
    const rt = (g.chrome as Obj).runtime as Obj
    try {
      Object.defineProperty(rt, 'lastError', { value: { message }, configurable: true, writable: true, enumerable: true })
    } catch {
      /* a frozen runtime: the promise still rejects */
    }
    try {
      fn()
    } finally {
      try {
        Object.defineProperty(rt, 'lastError', { value: undefined, configurable: true, writable: true, enumerable: true })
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
  if (perms.has('contextMenus')) set(chrome.contextMenus as Obj | undefined, { update: fn('contextMenus.update') })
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
  const rt = chrome.runtime as Obj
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
  // runtime.getContexts: Chromium's own list, with the side panels swyr hosts reported as SIDE_PANEL contexts
  const nativeGetContexts = rt.getContexts as Fn | undefined
  if (typeof nativeGetContexts === 'function') {
    set(rt, {
      getContexts(filter?: unknown, cb?: Fn) {
        const f = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>
        const p = Promise.all([Promise.resolve(nativeGetContexts.call(rt, {})).catch(() => []), call('runtime.swyrPanelContexts', []) as Promise<unknown>]).then(([nat, panels]) => {
          const ours = (Array.isArray(panels) ? panels : []) as Obj[]
          const urls = new Set(ours.map((x) => x.documentUrl))
          let all = ((Array.isArray(nat) ? nat : []) as Obj[]).filter((c) => !(c.contextType !== 'BACKGROUND' && c.tabId === -1 && urls.has(c.documentUrl))).concat(ours)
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
