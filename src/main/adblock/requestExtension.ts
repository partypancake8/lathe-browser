// swyr's own request handling (the ad blocker's network rules and the Chrome client hint headers) as a small
// built-in extension, so the extensions a person installs get the request path Chrome gives them.
//
// Why: Electron hands a session's requests to Chromium's extension request path (declarativeNetRequest and the
// extension webRequest events) only while that session has no session.webRequest listener at all
// (ElectronBrowserClient::WillCreateURLLoaderFactory: `if (!web_request->HasListener() ...)`). Any swyr hook there
// silently turned every content blocker and privacy extension off. Profile sessions therefore carry no
// session.webRequest listener; this extension's background page listens with blocking chrome.webRequest listeners
// instead and asks the main process (the same Adblock and client hint code as before) over one synchronous IPC per
// event. Chromium then merges its answers with the other extensions' rules and listeners exactly as Chrome does.
// Sessions that cannot hold extensions (private windows) keep the session.webRequest hooks.
import fs from 'node:fs'
import path from 'node:path'
import { app, webContents, type Session, type WebContents } from 'electron'
import { onSync } from '../security/IpcGuard'
import { hasShownPage } from '../views/spareMark'

export const REQUESTS_CHANNEL = 'swyr:requests'
export const REQUESTS_PAGE = 'swyr-requests.html'

/** a request as the extension reports it (chrome.webRequest details, trimmed) */
export interface ExtRequest {
  requestId: string
  url: string
  method?: string
  /** a tab's own request (main_frame) with something in its body */
  hasBody?: boolean
  type: string
  tabId: number
  frameId: number
  initiator?: string
  documentUrl?: string
}

export interface Header {
  name: string
  value: string
}

export interface RequestHandlers {
  beforeRequest(ses: Session, d: ExtRequest): { cancel?: boolean; redirectUrl?: string } | null
  /** headers to add to a document's response; the ones it came with are never changed */
  addedHeaders(ses: Session, d: ExtRequest): Header[] | null
  sendHeaders(ses: Session, url: string, hints: Header[]): Header[] | null
  /** the client hint headers a secure request carries in Chrome (fixed values) */
  hintHeaders(ses: Session): Header[]
  /** the privacy signals every request carries (Sec-GPC, and DNT when it is on: privacy/PrivacySignals.ts) */
  privacyHeaders(ses: Session): Header[]
}

const MANIFEST = {
  manifest_version: 2,
  name: 'swyr requests',
  version: '1.0.0',
  description: "swyr's built-in content blocking and Chrome client hint headers.",
  permissions: ['webRequest', 'webRequestBlocking', 'declarativeNetRequest', '<all_urls>'],
  background: { page: REQUESTS_PAGE, persistent: true },
  incognito: 'not_allowed'
}

// the background page. The extension preload (src/preload/extension.ts) gives this page, and only this page,
// __swyrRequests; main checks the sender again. A missing answer (null) never changes a request.
const PAGE_SCRIPT = `'use strict'
;(() => {
  const call = globalThis.__swyrRequests
  if (typeof call !== 'function') return
  const ask = (kind, a, b) => { try { return call(kind, a, b) } catch { return null } }
  // the body itself stays here (an empty one comes as an error)
  const hasBody = (b) => Boolean(b && (Object.keys(b.formData || {}).length || (b.raw || []).some((r) => r.file || (r.bytes && r.bytes.byteLength))))
  const brief = (d) => ({ requestId: String(d.requestId), url: d.url, method: d.method, hasBody: hasBody(d.requestBody), type: d.type, tabId: d.tabId, frameId: d.frameId, initiator: d.initiator, documentUrl: d.documentUrl })
  const before = (d) => {
    const r = ask('beforeRequest', brief(d))
    if (r && r.cancel) return { cancel: true }
    if (r && typeof r.redirectUrl === 'string') return { redirectUrl: r.redirectUrl }
    return undefined
  }
  chrome.webRequest.onBeforeRequest.addListener((d) => (d.type === 'main_frame' ? undefined : before(d)), { urls: ['<all_urls>'] }, ['blocking'])
  // a tab's own requests come with their body, so that only one that sends something keeps its http address
  chrome.webRequest.onBeforeRequest.addListener(before, { urls: ['<all_urls>'], types: ['main_frame'] }, ['blocking', 'requestBody'])
  // the low-entropy client hint headers Chrome sends on every secure request (and to this machine) are fixed values:
  // declarativeNetRequest sets them inside the network path, with no stop in this page. Documents (where sites read
  // the opt-in high-entropy hints, Sec-CH-UA-Full-Version-List) also pass through main's full rewrite below.
  const ALL = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other']
  const low = ask('hintHeaders')
  const set = Array.isArray(low) ? low.map((h) => ({ header: h.name, operation: 'set', value: h.value })) : []
  const rules = set.length && chrome.declarativeNetRequest
    ? chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [1, 2],
        addRules: [
          { id: 1, priority: 1, action: { type: 'modifyHeaders', requestHeaders: set }, condition: { regexFilter: '^(https|wss)://', resourceTypes: ALL } },
          { id: 2, priority: 1, action: { type: 'modifyHeaders', requestHeaders: set }, condition: { regexFilter: '^(http|ws)://(localhost|127\\\\.0\\\\.0\\\\.1|\\\\[::1\\\\])(:|/)', resourceTypes: ALL } }
        ]
      })
    : Promise.resolve()
  // one answer per set of header values and security: they repeat on every document
  const hintCache = new Map()
  const isHint = (n) => /^sec-ch-ua/i.test(n)
  chrome.webRequest.onBeforeSendHeaders.addListener((d) => {
    const hints = d.requestHeaders.filter((h) => isHint(h.name)).map((h) => ({ name: h.name, value: h.value ?? '' }))
    const secure = /^(https|wss):/i.test(d.url)
    const key = (secure ? 's' : 'p') + JSON.stringify(hints)
    let out = hintCache.get(key)
    if (out === undefined) {
      out = ask('sendHeaders', secure ? 'https:' : 'http:', hints)
      if (hintCache.size > 32) hintCache.clear()
      hintCache.set(key, out)
    }
    if (!Array.isArray(out)) return undefined
    const headers = d.requestHeaders.slice()
    for (const h of out) {
      const i = headers.findIndex((x) => x.name.toLowerCase() === h.name.toLowerCase())
      if (i >= 0) headers[i] = { name: headers[i].name, value: h.value }
      else headers.push({ name: h.name, value: h.value })
    }
    return { requestHeaders: headers }
  }, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] }, ['blocking', 'requestHeaders', 'extraHeaders'])
  chrome.webRequest.onHeadersReceived.addListener((d) => {
    const added = ask('addedHeaders', brief(d))
    return Array.isArray(added) ? { responseHeaders: (d.responseHeaders || []).concat(added) } : undefined
  }, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] }, ['blocking', 'responseHeaders', 'extraHeaders'])
  // the privacy signals on every request (rule 3); main calls this again when the Do Not Track setting changes
  const privacy = () => {
    const list = ask('privacyHeaders')
    const headers = Array.isArray(list) ? list.map((h) => ({ header: h.name, operation: 'set', value: h.value })) : []
    if (!chrome.declarativeNetRequest) return Promise.resolve()
    return chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [3],
      addRules: headers.length ? [{ id: 3, priority: 1, action: { type: 'modifyHeaders', requestHeaders: headers }, condition: { regexFilter: '^(https?|wss?)://', resourceTypes: ALL } }] : []
    })
  }
  globalThis.__swyrPrivacy = () => privacy().then(() => true, () => false)
  rules.then(privacy, privacy).then(() => ask('ready'), () => ask('ready'))
})()
`
const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>swyr requests</title><script src="requests.js"></script>\n`

const dirs = new Set<string>()

/**
 * how long a profile session waits for the built-in extension's listeners. Past it (or at once when the load fails)
 * the waiters go on, a warning is logged once, and that session stays without swyr's network blocking and client
 * hint rewrite: no session.webRequest hook is added back (that would turn every extension's request rules off
 * again); cosmetic hiding, which does not use the request path, stays on.
 */
export const READY_TIMEOUT_MS = 5000

/** whether a loaded extension is this built-in one (it is never listed, saved or shown) */
export function isRequestExtension(ext: { path: string }): boolean {
  return dirs.has(path.resolve(ext.path))
}

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return
  } catch {
    /* not there yet */
  }
  fs.writeFileSync(file, content)
}

const str = (v: unknown, max = 8192): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined)
const int = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : -1)

function readRequest(v: unknown): ExtRequest | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const url = str(o.url, 1 << 20)
  const type = str(o.type, 32)
  if (!url || !type) return null
  return { requestId: str(o.requestId, 64) ?? '', url, method: str(o.method, 32), hasBody: o.hasBody === true, type, tabId: int(o.tabId), frameId: int(o.frameId), initiator: str(o.initiator), documentUrl: str(o.documentUrl, 1 << 20) }
}

function readHeaders(v: unknown): Header[] | null {
  if (!Array.isArray(v) || v.length > 512) return null
  const out: Header[] = []
  for (const h of v) {
    const name = str((h as Record<string, unknown> | null)?.name, 256)
    const value = str((h as Record<string, unknown> | null)?.value, 1 << 16)
    if (name === undefined || value === undefined) return null
    out.push({ name, value })
  }
  return out
}

export type RequestState = 'ready' | 'failed'

export class RequestExtension {
  private readonly readyWaiters = new Map<Session, Array<(state: RequestState) => void>>()
  private readonly readySessions = new WeakSet<Session>()
  private readonly failedSessions = new WeakSet<Session>()
  /** tabs to load again wait for the listeners themselves, a while past READY_TIMEOUT_MS on a slow start */
  private readonly replayWaiters = new Map<Session, (loaded: boolean) => void>()
  /** sessions started again after a failure that have not answered yet */
  private readonly retrying = new WeakSet<Session>()
  private readonly attempts = new WeakMap<Session, number>()
  private warned = false
  private wired = false

  constructor(
    private readonly dir: string,
    private readonly handlers: RequestHandlers,
    /** the failed or retrying state of a session changed (the shell shows it) */
    private readonly onState?: () => void
  ) {}

  /** write the extension (only when it changed) and load it into a session that can hold extensions */
  attach(ses: Session): void {
    this.wire()
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      writeIfChanged(path.join(this.dir, 'manifest.json'), JSON.stringify(MANIFEST, null, 2) + '\n')
      writeIfChanged(path.join(this.dir, REQUESTS_PAGE), PAGE_HTML)
      writeIfChanged(path.join(this.dir, 'requests.js'), PAGE_SCRIPT)
    } catch (err) {
      console.warn('[swyr] request extension could not be written', (err as Error).message)
      return
    }
    dirs.add(path.resolve(this.dir))
    this.replayLostNavigations(ses)
    if (process.env.SWYR_DEBUG === '1') {
      const t0 = Date.now()
      void this.whenReady(ses).then((st) => console.log('[swyr:requests] listeners', st, Date.now() - t0, 'ms after the session was made'))
    }
    this.load(ses)
  }

  /** start (or start again) the built-in extension in a session, bounded by READY_TIMEOUT_MS */
  private load(ses: Session): void {
    const timer = setTimeout(() => this.fail(ses, `no answer in ${READY_TIMEOUT_MS / 1000} s`), READY_TIMEOUT_MS)
    timer.unref()
    // a test run can make the load fail without a word (SWYR_TEST_REQUESTS_FAIL), as a broken install would: '1'
    // every time, 'once' only the first time in a session (a retry then starts it)
    const failing = process.env.SWYR_TEST === '1' ? process.env.SWYR_TEST_REQUESTS_FAIL : undefined
    const attempt = (this.attempts.get(ses) ?? 0) + 1
    this.attempts.set(ses, attempt)
    if (failing === '1' || (failing === 'once' && attempt === 1)) return
    // the extension preloads of the session register in the same turn (Extensions.attach); load after them
    void Promise.resolve()
      // file access: requests that file:// pages make are hidden from an extension without it
      .then(() => ses.extensions.loadExtension(this.dir, { allowFileAccess: true }))
      .catch((err: Error) => {
        clearTimeout(timer)
        this.fail(ses, err.message)
        this.replayWaiters.get(ses)?.(false)
      })
  }

  /**
   * how the built-in extension stands in a session: 'failed' (it did not start: no network blocking there),
   * 'retrying' (started again after a failure, no answer yet) or 'ok' (ready, or still starting the first time)
   */
  status(ses: Session): 'ok' | 'failed' | 'retrying' {
    if (this.failedSessions.has(ses)) return 'failed'
    return this.retrying.has(ses) ? 'retrying' : 'ok'
  }

  /**
   * start the built-in extension again in a session where it failed: a copy that loaded too late is removed first,
   * and the same bounded wait applies. Returns false when the session had not failed.
   */
  retry(ses: Session): boolean {
    if (!this.failedSessions.has(ses)) return false
    this.failedSessions.delete(ses)
    this.retrying.add(ses)
    this.changed()
    try {
      for (const ext of ses.extensions.getAllExtensions()) if (isRequestExtension(ext)) ses.extensions.removeExtension(ext.id)
    } catch {
      /* nothing loaded */
    }
    this.load(ses)
    return true
  }

  private changed(): void {
    try {
      this.onState?.()
    } catch {
      /* the listener's own problem */
    }
  }

  /** resolves once the session's request listeners are in place ('ready'), or when they did not come ('failed') */
  whenReady(ses: Session): Promise<RequestState> {
    if (this.readySessions.has(ses)) return Promise.resolve('ready')
    if (this.failedSessions.has(ses)) return Promise.resolve('failed')
    return new Promise((resolve) => this.readyWaiters.set(ses, [...(this.readyWaiters.get(ses) ?? []), resolve]))
  }

  private settle(ses: Session, state: RequestState): void {
    const waiters = this.readyWaiters.get(ses) ?? []
    this.readyWaiters.delete(ses)
    for (const fn of waiters) fn(state)
  }

  private fail(ses: Session, why: string): void {
    if (this.readySessions.has(ses) || this.failedSessions.has(ses)) return
    this.failedSessions.add(ses)
    this.retrying.delete(ses)
    this.changed()
    if (!this.warned) {
      this.warned = true
      console.warn('[swyr] request extension did not start (' + why + '): network blocking is off for that profile until swyr restarts')
    }
    this.settle(ses, 'failed')
  }

  /**
   * the first extension with request access in a session makes Chromium renew the session's request factories
   * (WebRequestAPI::UpdateMayHaveProxies); a tab navigation started in that moment (the first tab of a profile,
   * opened as its session is made) never reaches the network and never fails. Those tabs load their address again
   * once the listeners are in place.
   */
  private replayLostNavigations(ses: Session): void {
    const started = new Map<WebContents, string>()
    const track = (_e: unknown, wc: WebContents): void => {
      if (wc.session !== ses) return
      wc.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument && !this.readySessions.has(ses)) started.set(wc, details.url)
      })
    }
    app.on('web-contents-created', track)
    void new Promise<boolean>((resolve) => {
      const giveUp = setTimeout(() => resolve(false), READY_TIMEOUT_MS * 6)
      giveUp.unref()
      this.replayWaiters.set(ses, (loaded) => {
        clearTimeout(giveUp)
        resolve(loaded)
      })
    }).then((loaded) => {
      this.replayWaiters.delete(ses)
      app.off('web-contents-created', track)
      if (!loaded) return started.clear()
      for (const [wc, url] of started) {
        if (!wc.isDestroyed() && !hasShownPage(wc) && !wc.isLoading()) void wc.loadURL(url).catch(() => undefined)
      }
      started.clear()
    })
  }

  private wire(): void {
    if (this.wired) return
    this.wired = true
    // test runs read a profile session's state ('ready' or 'failed') through the main process
    if (process.env.SWYR_TEST === '1') (globalThis as { __swyrRequestState?: unknown }).__swyrRequestState = (ses: Session) => this.whenReady(ses)
    onSync(REQUESTS_CHANNEL, ['extensionPage'], (s, kind, a, b) => {
      const ses = s.wc.session
      // only this extension's own background page
      const id = /^chrome-extension:\/\/([a-p]{32})\//.exec(s.url)?.[1]
      const ext = id ? ses.extensions.getExtension(id) : null
      if (!ext || !isRequestExtension(ext) || s.url !== `chrome-extension://${id}/${REQUESTS_PAGE}` || s.wc.getType() !== 'backgroundPage') return null
      switch (kind) {
        case 'beforeRequest': {
          const d = readRequest(a)
          return d ? this.handlers.beforeRequest(ses, d) : null
        }
        case 'addedHeaders': {
          const d = readRequest(a)
          return d ? this.handlers.addedHeaders(ses, d) : null
        }
        case 'sendHeaders': {
          const h = readHeaders(b)
          return h && (a === 'https:' || a === 'http:') ? this.handlers.sendHeaders(ses, a === 'https:' ? 'https://x/' : 'http://x/', h) : null
        }
        case 'hintHeaders':
          return this.handlers.hintHeaders(ses)
        case 'privacyHeaders':
          return this.handlers.privacyHeaders(ses)
        case 'ready': {
          const was = this.status(ses)
          this.readySessions.add(ses)
          this.failedSessions.delete(ses)
          this.retrying.delete(ses)
          this.settle(ses, 'ready')
          if (was !== 'ok') this.changed()
          this.replayWaiters.get(ses)?.(true)
          return true
        }
        default:
          return null
      }
    })
  }
}

/** the built-in extension sets its privacy header rule again in every session (the Do Not Track setting changed) */
export function refreshPrivacyRules(): void {
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed() || wc.getType() !== 'backgroundPage') continue
    const id = /^chrome-extension:\/\/([a-p]{32})\//.exec(wc.getURL())?.[1]
    const ext = id ? wc.session.extensions.getExtension(id) : null
    if (!ext || !isRequestExtension(ext) || wc.getURL() !== `chrome-extension://${id}/${REQUESTS_PAGE}`) continue
    void wc.executeJavaScript('globalThis.__swyrPrivacy ? globalThis.__swyrPrivacy() : false', false).catch(() => undefined)
  }
}
