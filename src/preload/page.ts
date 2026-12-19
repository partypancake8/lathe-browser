// Preload for tab pages (split panes and pop-up tabs included). Only swyr:// internal pages get an API (window.swyr, checked
// again by main on every call). Web pages get no API and no Node or Electron objects: only Chrome's look
// (navigator.userAgentData brands and window.chrome, see chromeLook.ts), set before page scripts run, the mouse
// back/forward channel, the trackpad swipe samples (swipe.ts) and the count of capture tracks it holds (capture.ts). Reader, Styles and the hide-element picker run from main in isolated worlds.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { chromeLook } from './chromeLook'
import { watchSwipes } from './swipe'
import { watchCapture } from './capture'

const loc = (globalThis as unknown as { location?: { protocol: string } }).location
if (loc?.protocol === 'swyr:') {
  contextBridge.exposeInMainWorld('swyr', {
    invoke: (command: string, payload?: unknown): Promise<unknown> => ipcRenderer.invoke('swyr:invoke', command, payload),
    getState: (): Promise<unknown> => ipcRenderer.invoke('swyr:getState'),
    onState(cb: (state: unknown) => void): () => void {
      const fn = (_e: IpcRendererEvent, s: unknown): void => cb(s)
      ipcRenderer.on('swyr:state', fn)
      return () => ipcRenderer.off('swyr:state', fn)
    },
    onEvent(): () => void {
      return () => undefined
    }
  })
  // a note or canvas changed outside the page (sidebar rename, a command): main sends the change as data and the
  // page sees it as a 'doc-updated' event on window
  ipcRenderer.on('swyr:doc-updated', (_e: IpcRendererEvent, detail: unknown) => {
    if (!detail || typeof detail !== 'object') return
    try {
      contextBridge.executeInMainWorld({
        func: (d: unknown) => {
          const g = globalThis as unknown as {
            dispatchEvent(e: unknown): void
            CustomEvent: new (type: string, init: { detail: unknown }) => unknown
          }
          g.dispatchEvent(new g.CustomEvent('doc-updated', { detail: d }))
        },
        args: [detail]
      })
    } catch {
      /* the page is going away */
    }
  })
} else if (loc && /^(https?|file):$/.test(loc.protocol)) {
  try {
    contextBridge.executeInMainWorld({ func: chromeLook })
  } catch {
    /* the page keeps the stock objects */
  }
  try {
    const v: unknown = ipcRenderer.sendSync('swyr:privacy')
    contextBridge.executeInMainWorld({ func: privacySignals, args: [Boolean(v && typeof v === 'object' && (v as { dnt?: unknown }).dnt === true)] })
  } catch {
    /* the page keeps the stock objects */
  }
  pageSideStates()
  // the camera, microphone or screen the page holds open, for the sidebar row's indicator (capture.ts)
  watchCapture()
}

/**
 * runs in the page's main world, before any page script (self-contained): Global Privacy Control is on
 * (navigator.globalPrivacyControl, as the Sec-GPC header every request carries says), and navigator.doNotTrack says
 * "1" when Do Not Track is on in Settings, as the DNT header does
 */
function privacySignals(dnt: boolean): void {
  const nav = (globalThis as unknown as { Navigator?: { prototype: object } }).Navigator?.prototype
  if (!nav) return
  // the getters read as native, like the engine's own: accessors of an object literal (no prototype, no own properties
  // beyond length and name) whose source text Function.prototype.toString reports as native code (bug 230)
  const natives = new WeakMap<object, string>()
  try {
    const before = Function.prototype.toString
    const toString = {
      toString(this: unknown): string {
        if ((typeof this === 'function' || typeof this === 'object') && this !== null && natives.has(this as object)) return natives.get(this as object) as string
        return before.call(this as () => void)
      }
    }.toString
    natives.set(toString, 'function toString() { [native code] }')
    Object.defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false })
  } catch {
    /* leave toString alone */
  }
  const define = (name: string, holder: object): void => {
    const get = Object.getOwnPropertyDescriptor(holder, name)?.get
    if (!get) return
    natives.set(get, `function get ${name}() { [native code] }`)
    try {
      Object.defineProperty(nav, name, { get, set: undefined, enumerable: true, configurable: true })
    } catch {
      /* leave the engine's own */
    }
  }
  define('globalPrivacyControl', {
    get globalPrivacyControl(): boolean {
      return true
    }
  })
  if (dnt)
    define('doNotTrack', {
      get doNotTrack(): string {
        return '1'
      }
    })
}

/**
 * What a web page is told about its permissions. Electron's permission check can only say yes or no, and no reads as
 * "denied" in the page, so a site nobody has decided about looked blocked (Chrome says "prompt", Notification.permission
 * "default") and never asked. Main answers the state of this frame's own origin (granted / denied / prompt, see
 * pageState in PermissionPrompts.ts) and sends it again whenever a decision changes; the page sees it through
 * navigator.permissions, PermissionStatus change events and Notification. It is only a report: a request still goes
 * through swyr's prompt, and a capability is only ever given by the permission handlers in main.
 * Also navigator.share (WebShare.ts in main).
 */
function pageSideStates(): void {
  type States = Record<string, string>
  const isStates = (v: unknown): v is States => typeof v === 'object' && v !== null && Object.values(v).every((x) => typeof x === 'string')
  const ask = (): States | null => {
    try {
      const v: unknown = ipcRenderer.sendSync('swyr:permState')
      return isStates(v) ? v : null
    } catch {
      return null
    }
  }
  let states = ask()
  let changed: (() => void) | null = null
  ipcRenderer.on('swyr:permState', (_e: IpcRendererEvent, v: unknown) => {
    if (!isStates(v)) return
    states = v
    changed?.()
  })
  const share = (data: unknown): Promise<unknown> => ipcRenderer.invoke('swyr:share', data).catch(() => 'AbortError')
  // alert, confirm and prompt: asked by swyr on a sheet in the tab's window; the page waits for the answer, as it
  // does for Chrome's own dialog (Electron alone has no prompt() at all)
  const dialog = (kind: string, message: string, defaultText: string): unknown => {
    try {
      return ipcRenderer.sendSync('swyr:jsDialog', kind, message, defaultText) as unknown
    } catch {
      return null
    }
  }
  try {
    contextBridge.executeInMainWorld({
      func: pageStates,
      args: [
        (name: string): string | null => (states && typeof name === 'string' ? (states[name] ?? null) : null),
        (): void => {
          states = ask() ?? states
        },
        (fn: () => void): void => {
          if (!changed && typeof fn === 'function') changed = fn
        },
        share,
        dialog
      ]
    })
  } catch {
    /* the page keeps the engine's answers */
  }
}

/**
 * runs in the page's main world, before any page script. Self-contained: executeInMainWorld serializes it.
 * state(name): swyr's answer for a permission name, or null for one swyr leaves to the engine; refresh(): ask main
 * again now; onChange(fn): fn runs when main sends a new state; share: navigator.share's request to main.
 */
function pageStates(
  state: (name: string) => string | null,
  refresh: () => void,
  onChange: (fn: () => void) => void,
  share: (data: unknown) => Promise<unknown>,
  dialog: (kind: string, message: string, defaultText: string) => unknown
): void {
  const g = globalThis as unknown as Record<string, unknown> & {
    Permissions?: { prototype: Record<string, unknown> }
    PermissionStatus?: { prototype: object }
    Notification?: Record<string, unknown>
    Navigator?: { prototype: Record<string, unknown> }
    navigator: { userActivation?: { isActive: boolean } }
    location: { href: string }
    document: { baseURI: string }
    isSecureContext?: boolean
    DOMException: new (message: string, name: string) => Error
    Event: new (type: string) => object
    WeakRef: new <T extends object>(t: T) => { deref(): T | undefined }
    addEventListener(type: string, fn: () => void, capture: boolean): void
    setTimeout(fn: () => void, ms: number): unknown
  }
  type Status = {
    name?: string
    state: string
    dispatchEvent(e: object): boolean
    addEventListener(t: string, fn: (e: { stopImmediatePropagation(): void }) => void): void
  }

  // functions put on page objects read as native, like the engine's own: methods and accessors of object literals (no
  // prototype, no own properties beyond length and name, not constructors) whose source text Function.prototype.toString
  // reports as native code. Plain function expressions were constructors with a prototype, which bot checks read as a
  // browser that replaced its built-ins (bug 230)
  const natives = new WeakMap<object, string>()
  const asNative = <F extends object>(fn: F, name: string): F => {
    natives.set(fn, `function ${name}() { [native code] }`)
    return fn
  }
  const getter = <T>(holder: object, key: string): (() => T) => Object.getOwnPropertyDescriptor(holder, key)?.get as () => T
  try {
    const before = Function.prototype.toString
    const toString = asNative(
      {
        toString(this: unknown): string {
          if ((typeof this === 'function' || typeof this === 'object') && this !== null && natives.has(this as object)) return natives.get(this as object) as string
          return before.call(this as () => void)
        }
      }.toString,
      'toString'
    )
    Object.defineProperty(Function.prototype, 'toString', {
      value: toString,
      writable: true,
      configurable: true,
      enumerable: false
    })
  } catch {
    /* leave toString alone */
  }

  // PermissionStatus.state: swyr's answer where it has one
  const statusProto = g.PermissionStatus?.prototype
  const stateDesc = statusProto ? Object.getOwnPropertyDescriptor(statusProto, 'state') : undefined
  const nativeState = stateDesc?.get
  const nameDesc = statusProto ? Object.getOwnPropertyDescriptor(statusProto, 'name') : undefined
  const names = new WeakMap<object, string>()
  const nameOf = (s: object): string => names.get(s) ?? String(nameDesc?.get?.call(s) ?? '')
  const shown = (s: object): string => state(nameOf(s)) ?? String(nativeState?.call(s))
  if (statusProto && stateDesc && nativeState) {
    try {
      Object.defineProperty(statusProto, 'state', {
        ...stateDesc,
        get: asNative(
          getter<string>(
            {
              get state(): string {
                return shown(this as unknown as object)
              }
            },
            'state'
          ),
          'get state'
        )
      })
    } catch {
      /* the engine's state */
    }
  }

  // change events: the state each status last reported; one event per real change, whoever noticed it first
  const watched: Array<{ deref(): Status | undefined }> = []
  const last = new WeakMap<object, string>()
  const ours = new WeakSet<object>()
  const watch = (s: Status, name: string): void => {
    if (last.has(s)) return
    names.set(s, name)
    last.set(s, shown(s))
    watched.push(new g.WeakRef(s))
    // the engine's own change event: let it through only when the state shown really changed
    s.addEventListener('change', (e) => {
      if (ours.has(e)) return
      const now = shown(s)
      if (now === last.get(s)) e.stopImmediatePropagation()
      else last.set(s, now)
    })
  }
  onChange(() => {
    for (let i = watched.length - 1; i >= 0; i--) {
      const s = watched[i].deref()
      if (!s) {
        watched.splice(i, 1)
        continue
      }
      const now = shown(s)
      if (now === last.get(s)) continue
      last.set(s, now)
      const e = new g.Event('change')
      ours.add(e)
      s.dispatchEvent(e)
    }
  })

  const permsProto = g.Permissions?.prototype
  const query = permsProto?.query as ((this: unknown, d: unknown) => Promise<Status>) | undefined
  if (permsProto && typeof query === 'function') {
    try {
      Object.defineProperty(permsProto, 'query', {
        value: asNative(
          {
            query(this: unknown, descriptor: unknown): Promise<Status> {
              return query.call(this, descriptor).then((s) => {
                const name = descriptor && typeof descriptor === 'object' ? (descriptor as { name?: unknown }).name : undefined
                if (typeof name === 'string' && state(name) !== null) watch(s, name)
                return s
              })
            }
          }.query,
          'query'
        ),
        writable: true,
        configurable: true,
        enumerable: true
      })
    } catch {
      /* the engine's query */
    }
  }

  // Notification.permission and requestPermission: "default" while undecided, as in Chrome
  const N = g.Notification
  if (N) {
    const toWord = (s: string | null): string | null => (s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : s === 'prompt' ? 'default' : null)
    const permDesc = Object.getOwnPropertyDescriptor(N, 'permission')
    const nativePerm = permDesc?.get
    if (permDesc && nativePerm) {
      try {
        Object.defineProperty(N, 'permission', {
          ...permDesc,
          get: asNative(
            getter<string>(
              {
                get permission(): string {
                  return toWord(state('notifications')) ?? String(nativePerm.call(this))
                }
              },
              'permission'
            ),
            'get permission'
          )
        })
      } catch {
        /* the engine's answer */
      }
    }
    const request = N.requestPermission as ((this: unknown) => Promise<string>) | undefined
    if (typeof request === 'function') {
      try {
        Object.defineProperty(N, 'requestPermission', {
          value: asNative(
            {
              requestPermission(this: unknown, callback?: unknown): Promise<string> {
                return request.call(this).then((answer) => {
                  // a prompt closed without an answer leaves the question open ("default"); a Block or a site kept quiet stays "denied"
                  let out = answer
                  if (answer !== 'granted') {
                    refresh()
                    out = toWord(state('notifications')) === 'default' ? 'default' : answer
                  }
                  if (typeof callback === 'function') {
                    try {
                      ;(callback as (p: string) => void)(out)
                    } catch {
                      /* the page's callback threw */
                    }
                  }
                  return out
                })
              }
            }.requestPermission,
            'requestPermission'
          ),
          writable: true,
          configurable: true,
          enumerable: true
        })
      } catch {
        /* the engine's request */
      }
    }
  }

  // alert(), confirm() and prompt(): swyr's sheet. Not while the page unloads (Chrome ignores dialogs from
  // beforeunload, pagehide and unload handlers too); a page swyr cannot ask about gets Cancel, as with dialogs off.
  let unloading = false
  let inBeforeUnload = false
  g.addEventListener('beforeunload', () => {
    inBeforeUnload = true
    g.setTimeout(() => (inBeforeUnload = false), 0)
  }, true)
  g.addEventListener('pagehide', () => (unloading = true), true)
  g.addEventListener('pageshow', () => (unloading = false), true)
  const ask = (kind: string, message: string, defaultText: string): { ok?: unknown; text?: unknown } | null => {
    if (unloading || inBeforeUnload) return null
    const r = dialog(kind, message, defaultText)
    return r && typeof r === 'object' ? (r as { ok?: unknown; text?: unknown }) : null
  }
  const own = (name: string, fn: object): void => {
    try {
      Object.defineProperty(g, name, { value: asNative(fn, name), writable: true, configurable: true, enumerable: true })
    } catch {
      /* the engine's own */
    }
  }
  const dialogs = {
    alert(...args: unknown[]): void {
      ask('alert', args.length ? String(args[0]) : '', '')
    },
    confirm(...args: unknown[]): boolean {
      return ask('confirm', args.length ? String(args[0]) : '', '')?.ok === true
    },
    prompt(...args: unknown[]): string | null {
      const r = ask('prompt', args.length ? String(args[0]) : '', args.length > 1 && args[1] !== undefined ? String(args[1]) : '')
      return r?.ok === true && typeof r.text === 'string' ? r.text : null
    }
  }
  own('alert', dialogs.alert)
  own('confirm', dialogs.confirm)
  own('prompt', dialogs.prompt)

  // navigator.share and navigator.canShare (secure pages only, as in Chrome): text, title and an http(s) link
  const navProto = g.Navigator?.prototype
  if (navProto && g.isSecureContext && !('share' in navProto)) {
    const checked = (data: unknown): { title?: string; text?: string; url?: string } | null => {
      if (!data || typeof data !== 'object') return null
      const d = data as Record<string, unknown>
      const files = d.files as { length?: number } | undefined
      if (files && files.length) return null
      const out: { title?: string; text?: string; url?: string } = {}
      if (d.title !== undefined) out.title = String(d.title)
      if (d.text !== undefined) out.text = String(d.text)
      if (d.url !== undefined) {
        let u: URL
        try {
          u = new URL(String(d.url), g.document.baseURI)
        } catch {
          return null
        }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
        out.url = u.href
      }
      return out.title !== undefined || out.text !== undefined || out.url !== undefined ? out : null
    }
    let busy = false
    try {
      Object.defineProperty(navProto, 'canShare', {
        value: asNative(
          {
            canShare(data?: unknown): boolean {
              return checked(data) !== null
            }
          }.canShare,
          'canShare'
        ),
        writable: true,
        configurable: true,
        enumerable: true
      })
      Object.defineProperty(navProto, 'share', {
        value: asNative(
          {
            share(data?: unknown): Promise<void> {
              const d = checked(data)
              if (!d) return Promise.reject(new TypeError("Failed to execute 'share' on 'Navigator': No known share data fields supplied."))
              if (busy) return Promise.reject(new g.DOMException('An earlier share has not yet completed.', 'InvalidStateError'))
              if (!g.navigator.userActivation?.isActive) return Promise.reject(new g.DOMException('Must be handling a user gesture to perform a share request.', 'NotAllowedError'))
              busy = true
              return share(d).then((r) => {
                busy = false
                if (r === 'ok') return undefined
                if (r === 'TypeError') throw new TypeError('Invalid share data.')
                const name = r === 'InvalidStateError' || r === 'NotAllowedError' ? r : 'AbortError'
                throw new g.DOMException(name === 'NotAllowedError' ? 'Permission denied' : name === 'AbortError' ? 'Share canceled' : 'An earlier share has not yet completed.', name)
              })
            }
          }.share,
          'share'
        ),
        writable: true,
        configurable: true,
        enumerable: true
      })
    } catch {
      /* no navigator.share */
    }
  }
}

// Mouse thumb buttons (DOM button 3 = back, 4 = forward) on every page. Listening on window runs after the page's
// own document handlers, so a page that handles the button itself and calls preventDefault keeps it. Only a real
// button counts: an event a page script made up (isTrusted false) is not sent, and main checks the click too.
type MouseUp = {
  button: number
  isTrusted: boolean
  defaultPrevented: boolean
  preventDefault(): void
}
const target = globalThis as unknown as {
  addEventListener?: (type: string, fn: (e: MouseUp) => void) => void
}
target.addEventListener?.('mouseup', (m) => {
  if (!m.isTrusted || m.defaultPrevented || (m.button !== 3 && m.button !== 4)) return
  m.preventDefault()
  ipcRenderer.send('swyr:mouseNav', m.button === 3 ? 'back' : 'forward')
})

// two-finger swipe between pages: samples of a sideways trackpad scroll go to main, which decides (swipe.ts)
watchSwipes()
