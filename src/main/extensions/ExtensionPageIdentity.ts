// Extension pages present the same browser as web pages: the client hint brand list (Sec-CH-UA and, when a site asks,
// Sec-CH-UA-Full-Version-List) on the requests an installed extension's pages make, and navigator.userAgentData in
// those pages and their workers, name "Google Chrome" next to "Chromium", as they do in Chrome.
//
// Why here: a profile session carries no session.webRequest listener (that would turn every extension's request path
// off, see adblock/requestExtension.ts), and swyr's built-in request extension may not touch another extension's
// requests (Chrome hides them from it). An extension page (side panel, popup, options page, offscreen document,
// Manifest V2 background page) outside a tab therefore gets Chrome's brand list as a user agent override of its own
// page, through its webContents' DevTools protocol, before its first request. Tabs are never touched (chrome.debugger
// belongs to extensions there), nor swyr's built-in request extension.
//
// A Manifest V3 background service worker has no webContents, and without help its requests carry no client hint
// headers at all while its pages carry Chrome's, so a server sees two different browsers from one extension (and
// may end the sign-in). Each such extension in a profile gets one page-less, hidden view on a resource of its own
// (its manifest, scripts off) whose DevTools protocol client attaches to the extension's service workers as they start
// (held until set up): the same user agent and brand list as its pages (navigator.userAgentData in the worker) and
// the low-entropy client hint headers its pages send (Sec-CH-UA, -Mobile, -Platform) on its https requests only. A worker already running when
// the extension loads is set up as soon as it is reached. The view goes when the extension is unloaded. Private
// windows hold no extensions.
import { app, WebContentsView, type Session, type WebContents } from 'electron'
import { CHROME_MAJOR, chromeBrandList, chromeClientHintHeaders, chromeLikeUserAgent, greaseFor } from '../profiles/ChromeIdentity'
import { onProfileSession } from '../profiles/Profiles'
import { onQuitCleanup } from '../util/QuitCleanup'

/** Chrome's user agent metadata for this build (Emulation.UserAgentMetadata) */
export function chromeUserAgentMetadata(): Record<string, unknown> {
  const full = process.versions.chrome || `${CHROME_MAJOR}.0.0.0`
  const grease = greaseFor(CHROME_MAJOR)[0]
  const low = chromeBrandList([grease, { brand: 'Chromium', version: String(CHROME_MAJOR) }])
  const fullList = chromeBrandList([{ brand: grease.brand, version: `${grease.version}.0.0.0` }, { brand: 'Chromium', version: full }])
  const platform = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux'
  return {
    brands: low,
    fullVersionList: fullList,
    fullVersion: full,
    platform,
    platformVersion: process.getSystemVersion?.() ?? '',
    architecture: process.arch === 'arm64' || process.arch === 'arm' ? 'arm' : 'x86',
    model: '',
    mobile: false,
    bitness: process.arch === 'ia32' || process.arch === 'arm' ? '32' : '64',
    wow64: false
  }
}

const REQUESTS_PAGE = /^chrome-extension:\/\/[a-p]{32}\/swyr-requests\.html$/

/**
 * The engine's own extension hosts (an offscreen document, a Manifest V2 background page) answer a media question with
 * a check that the extension holds the audioCapture and videoCapture permissions of packaged apps, which no Chrome
 * extension can hold: navigator.mediaDevices.enumerateDevices() or getUserMedia() in one of them ended swyr's main
 * process (a recorder's offscreen document does this as it starts). In those pages, in every frame and before any of
 * their own scripts, the media calls answer as a browser that allows no devices: no devices listed, every request
 * refused (NotAllowedError), and the call never reaches the engine.
 */
const HOST_MEDIA_GUARD = `(() => {
  const refused = () => new DOMException('Permission denied', 'NotAllowedError')
  const fix = (proto, name, fn) => {
    if (!proto || !(name in proto)) return
    try {
      Object.defineProperty(proto, name, { value: fn, writable: false, configurable: false, enumerable: true })
    } catch {}
  }
  const md = globalThis.MediaDevices && globalThis.MediaDevices.prototype
  fix(md, 'enumerateDevices', function enumerateDevices() { return Promise.resolve([]) })
  for (const name of ['getUserMedia', 'getDisplayMedia', 'getAllScreensMedia', 'selectAudioOutput']) fix(md, name, function () { return Promise.reject(refused()) })
  const nav = globalThis.Navigator && globalThis.Navigator.prototype
  for (const name of ['getUserMedia', 'webkitGetUserMedia']) fix(nav, name, function (_c, _ok, fail) { if (typeof fail === 'function') setTimeout(() => fail(refused())) })
})()`

/** extension hosts are contents the engine made itself (Electron reports them as 'remote' or 'backgroundPage') */
function isExtensionHost(wc: WebContents): boolean {
  const type = wc.getType()
  return type === 'remote' || type === 'backgroundPage'
}

/** the media guard on an extension host page and on every frame it embeds, through the page's DevTools client */
function guardHostMedia(wc: WebContents): void {
  const d = wc.debugger
  const send = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown> => d.sendCommand(method, params, sessionId).catch(() => undefined)
  const guard = (sessionId?: string): Promise<unknown> =>
    Promise.all([
      send('Page.addScriptToEvaluateOnNewDocument', { source: HOST_MEDIA_GUARD }, sessionId),
      send('Runtime.evaluate', { expression: HOST_MEDIA_GUARD }, sessionId),
      // frames in other processes are held at start until they carry the guard too (frames only: a DevTools client
      // on the extension's worker would keep it from ever going idle)
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, sessionId)
    ])
  d.on('message', (_e, method, params: { sessionId?: string; targetInfo?: { type?: string } }) => {
    if (method !== 'Target.attachedToTarget' || !params.sessionId) return
    const sid = params.sessionId
    if (params.targetInfo?.type !== 'iframe') {
      void send('Runtime.runIfWaitingForDebugger', {}, sid).then(() => send('Target.detachFromTarget', { sessionId: sid }))
      return
    }
    void guard(sid).finally(() => void send('Runtime.runIfWaitingForDebugger', {}, sid))
  })
  void guard()
}

/**
 * install: every extension page outside a tab gets Chrome's identity, and the engine's extension hosts the media guard.
 * isTab: whether a webContents is one of swyr's tabs (left alone).
 */
export function installExtensionPageIdentity(isTab: (wc: WebContents) => boolean): void {
  const done = new WeakSet<WebContents>()
  const apply = (wc: WebContents): void => {
    if (done.has(wc) || wc.isDestroyed() || isTab(wc) || wc.debugger.isAttached()) return
    done.add(wc)
    try {
      wc.debugger.attach('1.3')
    } catch {
      return
    }
    if (isExtensionHost(wc)) guardHostMedia(wc)
    void wc.debugger
      .sendCommand('Emulation.setUserAgentOverride', { userAgent: chromeLikeUserAgent(wc.getUserAgent()), userAgentMetadata: chromeUserAgentMetadata() })
      .catch(() => undefined)
  }
  app.on('web-contents-created', (_e, wc) => {
    wc.on('did-start-navigation', (d) => {
      if (d.isMainFrame && !d.isSameDocument && /^chrome-extension:\/\//i.test(d.url) && !REQUESTS_PAGE.test(d.url) && !workerViews.has(wc)) apply(wc)
    })
  })
  onProfileSession((ses, profile) => {
    if (!profile.incognito) installExtensionWorkerIdentity(ses)
  })
}

/** the page-less views that hold the service worker identity, per session and extension id */
const workerViewsBySession = new WeakMap<Session, Map<string, WebContentsView>>()
const workerViews = new WeakSet<WebContents>()
/** every such view alive now, in any session */
const liveWorkerViews = new Set<WebContentsView>()
/** whether this page is one of those hidden views */
export const isWorkerView = (wc: WebContents): boolean => workerViews.has(wc)

/**
 * The views end before swyr does: one still open, its DevTools client on the extension's worker, when the app shut
 * down ended the main process with a SIGTRAP instead of a clean exit (every quit with a Manifest V3 extension on, and
 * every window close that quits). Each view's client lets go and its contents close as the quit begins.
 */
function closeWorkerViews(): void {
  for (const view of liveWorkerViews) {
    liveWorkerViews.delete(view)
    const wc = view.webContents
    if (wc.isDestroyed()) continue
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      /* already detached */
    }
    if (!wc.isDestroyed()) wc.close()
  }
}
let quitHooked = false

/** how long the client leaves a worker alone: the engine ends one with nothing to do 30 s after its last event */
const REST_MS = 40_000
/** a worker that went on running after its rest gets no other one for this long */
const REST_AGAIN_MS = 10 * 60_000
/** per session and extension id: which worker runs (counted as they start), and letting that one go idle */
const workerRests = new WeakMap<Session, Map<string, { worker(): number; rest(): number }>>()
/** workers started so far, in any session: a number is never used again, also after the extension is loaded anew */
let workersStarted = 0

/** the extension's worker that runs now, for letWorkerRest */
export const workerNumber = (ses: Session, extensionId: string): number => workerRests.get(ses)?.get(extensionId)?.worker() ?? 0

/**
 * An extension's worker lost its native messaging host. In Chrome such a worker ends once it has nothing to do, and the
 * next event starts one that connects to its host again. The DevTools client that gives the worker its identity keeps
 * it running instead, with what it remembers of the connection that is gone. So the client lets go of the worker for
 * REST_MS; one that has work goes on, and gets its identity back after that (in between its https requests carry no
 * client hint headers and its navigator.userAgentData does not name Google Chrome). Not for an extension that waits for
 * something in swyr: the caller asks workerWork.ts first. worker: the one that lost its host (workerNumber); a later one
 * is left alone. Returns 0, or in how many ms to ask again: this worker had its rest less than REST_AGAIN_MS ago.
 */
export function letWorkerRest(ses: Session, extensionId: string, worker: number): number {
  const rests = workerRests.get(ses)?.get(extensionId)
  return rests?.worker() === worker ? rests.rest() : 0
}

interface PausedRequest {
  requestId?: string
  request?: { url?: string; headers?: Record<string, string> }
}

/**
 * the headers an extension service worker's request goes on with: the client hint headers only on https and wss, as
 * a page's requests get them (none on plain http); everything else as the request had it
 */
export function workerRequestHeaders(url: string, headers: Record<string, string>): Record<string, string> {
  return /^(https|wss):/i.test(url) ? chromeClientHintHeaders(url, headers) : { ...headers }
}

function hasServiceWorker(ext: Electron.Extension): boolean {
  const bg = (ext.manifest as { manifest_version?: number; background?: { service_worker?: unknown } } | undefined) ?? {}
  return bg.manifest_version === 3 && typeof bg.background?.service_worker === 'string'
}

/** every Manifest V3 extension of a profile session gets its service workers' identity set (idempotent per extension) */
export function installExtensionWorkerIdentity(ses: Session): void {
  if (workerViewsBySession.has(ses)) return
  if (!quitHooked) {
    quitHooked = true
    // a normal quit only: a quit the watchdog ends leaves them to the process exit (closing views there is unsafe)
    onQuitCleanup('extension worker views', closeWorkerViews, { forced: false })
  }
  const views = new Map<string, WebContentsView>()
  workerViewsBySession.set(ses, views)
  const rests = new Map<string, { worker(): number; rest(): number }>()
  workerRests.set(ses, rests)
  const exts = ses.extensions
  const add = (ext: Electron.Extension): void => {
    if (views.has(ext.id) || !/^[a-p]{32}$/.test(ext.id) || !hasServiceWorker(ext)) return
    const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } })
    views.set(ext.id, view)
    liveWorkerViews.add(view)
    const wc = view.webContents
    workerViews.add(wc)
    wc.once('destroyed', () => liveWorkerViews.delete(view))
    wc.setAudioMuted(true)
    const d = wc.debugger
    const ua = chromeLikeUserAgent(wc.getUserAgent())
    try {
      d.attach('1.3')
    } catch {
      return
    }
    const send = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown> => d.sendCommand(method, params, sessionId).catch(() => undefined)
    /** the client's sessions on the extension's workers */
    const held = new Set<string>()
    let resting: NodeJS.Timeout | undefined
    let restedAt = -Infinity
    /** the number of the worker that runs now */
    let born = ++workersStarted
    const attachAll = (on: boolean): Promise<unknown> => send('Target.setAutoAttach', { autoAttach: on, waitForDebuggerOnStart: on, flatten: true })
    const rest = (): number => {
      if (!resting && !held.size) return 0
      const wait = restedAt + REST_AGAIN_MS - performance.now()
      if (wait > 0) return wait
      restedAt = performance.now()
      for (const sid of held) void send('Target.detachFromTarget', { sessionId: sid })
      held.clear()
      resting = setTimeout(() => {
        resting = undefined
        // the worker went on: it is reached again by attaching anew
        if (held.size || wc.isDestroyed() || !d.isAttached()) return
        void attachAll(false).then(() => attachAll(true))
      }, REST_MS)
      return 0
    }
    rests.set(ext.id, { worker: () => born, rest })
    d.on('message', (_e, method, params: { sessionId?: string; waitingForDebugger?: boolean; targetInfo?: { type?: string; url?: string } }, eventSession?: string) => {
      if (method === 'Fetch.requestPaused') return void continueWithHints(params as unknown as PausedRequest, eventSession)
      if (method === 'Target.detachedFromTarget' && params.sessionId) held.delete(params.sessionId)
      if (method !== 'Target.attachedToTarget' || !params.sessionId) return
      const sid = params.sessionId
      const info = params.targetInfo ?? {}
      // only this extension's own service workers; anything else the view's page reaches is let go untouched
      if (info.type !== 'service_worker' || !String(info.url ?? '').startsWith(`chrome-extension://${ext.id}/`)) {
        void send('Runtime.runIfWaitingForDebugger', {}, sid).then(() => send('Target.detachFromTarget', { sessionId: sid }))
        return
      }
      held.add(sid)
      // held at its start: a new worker, which has had no rest yet, and the rest of the one before it is over
      if (params.waitingForDebugger) {
        clearTimeout(resting)
        resting = undefined
        restedAt = -Infinity
        born = ++workersStarted
      }
      // the user agent override needs the network domain on; nothing is buffered (bodies are never read here). The
      // client hint headers go only on secure requests, as a page's do: the worker's https requests pause before they
      // are sent and go on with the headers added, plain http ones are never paused
      void send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 }, sid)
        .then(() => send('Network.setUserAgentOverride', { userAgent: ua, userAgentMetadata: chromeUserAgentMetadata() }, sid))
        .then(() => send('Fetch.enable', { patterns: [{ urlPattern: 'https://*', requestStage: 'Request' }] }, sid))
        .finally(() => void send('Runtime.runIfWaitingForDebugger', {}, sid))
    })
    /** a paused worker request goes on at once, with the client hint headers a page would send on it */
    /**
     * a paused worker request always goes on: with the client hint headers a page would send on it, or unchanged when
     * they cannot be built or are refused (a request with no id cannot be named, so there is nothing to continue)
     */
    const continueWithHints = (p: PausedRequest, sid?: string): void => {
      const requestId = p?.requestId
      if (!requestId) return
      const bare = (): Promise<unknown> => d.sendCommand('Fetch.continueRequest', { requestId }, sid).catch(() => undefined)
      let headers: Array<{ name: string; value: string }>
      try {
        const h = workerRequestHeaders(String(p.request?.url ?? ''), p.request?.headers ?? {})
        headers = Object.entries(h).map(([name, value]) => ({ name, value: String(value) }))
      } catch {
        void bare()
        return
      }
      void d.sendCommand('Fetch.continueRequest', { requestId, headers }, sid).catch(bare)
    }
    d.on('detach', () => {
      clearTimeout(resting)
      if (views.get(ext.id) === view) {
        views.delete(ext.id)
        rests.delete(ext.id)
      }
      // on a later turn: the engine can send this from inside its own work on the page (a precaution, bug 2540). Until
      // then the view is still in liveWorkerViews, so a normal quit in between closes it
      setImmediate(() => {
        if (!wc.isDestroyed()) wc.close()
      })
    })
    // a resource of the extension itself, so the extension's service workers are in reach of this view's client
    void wc
      .loadURL(`chrome-extension://${ext.id}/manifest.json`)
      .catch(() => undefined)
      .then(() => (wc.isDestroyed() ? undefined : attachAll(true)))
  }
  const remove = (id: string): void => {
    const view = views.get(id)
    views.delete(id)
    rests.delete(id)
    if (view && !view.webContents.isDestroyed()) view.webContents.close()
  }
  exts.on('extension-loaded', (_e, ext) => add(ext))
  exts.on('extension-unloaded', (_e, ext) => remove(ext.id))
  for (const ext of exts.getAllExtensions()) add(ext)
}
