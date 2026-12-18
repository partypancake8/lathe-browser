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
import { app, type Session, type WebContents } from 'electron'
import { onSync } from '../security/IpcGuard'

export const REQUESTS_CHANNEL = 'swyr:requests'
export const REQUESTS_PAGE = 'swyr-requests.html'

/** a request as the extension reports it (chrome.webRequest details, trimmed) */
export interface ExtRequest {
  requestId: string
  url: string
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
  headersReceived(ses: Session, d: ExtRequest, headers: Header[]): Header[] | null
  sendHeaders(ses: Session, url: string, hints: Header[]): Header[] | null
  /** the client hint headers a secure request carries in Chrome (fixed values) */
  hintHeaders(ses: Session): Header[]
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
  const brief = (d) => ({ requestId: String(d.requestId), url: d.url, type: d.type, tabId: d.tabId, frameId: d.frameId, initiator: d.initiator, documentUrl: d.documentUrl })
  chrome.webRequest.onBeforeRequest.addListener((d) => {
    const r = ask('beforeRequest', brief(d))
    if (r && r.cancel) return { cancel: true }
    if (r && typeof r.redirectUrl === 'string') return { redirectUrl: r.redirectUrl }
    return undefined
  }, { urls: ['<all_urls>'] }, ['blocking'])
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
    const out = ask('headersReceived', brief(d), (d.responseHeaders || []).map((h) => ({ name: h.name, value: h.value ?? '' })))
    return Array.isArray(out) ? { responseHeaders: out } : undefined
  }, { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame'] }, ['blocking', 'responseHeaders', 'extraHeaders'])
  rules.then(() => ask('ready'), () => ask('ready'))
})()
`
const PAGE_HTML = `<!doctype html><meta charset="utf-8"><title>swyr requests</title><script src="requests.js"></script>\n`

const dirs = new Set<string>()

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
  return { requestId: str(o.requestId, 64) ?? '', url, type, tabId: int(o.tabId), frameId: int(o.frameId), initiator: str(o.initiator), documentUrl: str(o.documentUrl, 1 << 20) }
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

export class RequestExtension {
  private readonly readyWaiters = new Map<Session, Array<() => void>>()
  private readonly readySessions = new WeakSet<Session>()
  private wired = false

  constructor(
    private readonly dir: string,
    private readonly handlers: RequestHandlers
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
      void this.whenReady(ses).then(() => console.log('[swyr:requests] listeners ready', Date.now() - t0, 'ms after the session was made'))
    }
    // the extension preloads of the session register in the same turn (Extensions.attach); load after them
    void Promise.resolve()
      // file access: requests that file:// pages make are hidden from an extension without it
      .then(() => ses.extensions.loadExtension(this.dir, { allowFileAccess: true }))
      .catch((err: Error) => console.warn('[swyr] request extension failed to load', err.message))
  }

  /** resolves once the session's request listeners are in place */
  whenReady(ses: Session): Promise<void> {
    if (this.readySessions.has(ses)) return Promise.resolve()
    return new Promise((resolve) => this.readyWaiters.set(ses, [...(this.readyWaiters.get(ses) ?? []), resolve]))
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
    void this.whenReady(ses).then(() => {
      app.off('web-contents-created', track)
      for (const [wc, url] of started) {
        if (!wc.isDestroyed() && wc.getURL() === '' && !wc.isLoading()) void wc.loadURL(url).catch(() => undefined)
      }
      started.clear()
    })
  }

  private wire(): void {
    if (this.wired) return
    this.wired = true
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
        case 'headersReceived': {
          const d = readRequest(a)
          const h = readHeaders(b)
          return d && h ? this.handlers.headersReceived(ses, d, h) : null
        }
        case 'sendHeaders': {
          const h = readHeaders(b)
          return h && (a === 'https:' || a === 'http:') ? this.handlers.sendHeaders(ses, a === 'https:' ? 'https://x/' : 'http://x/', h) : null
        }
        case 'hintHeaders':
          return this.handlers.hintHeaders(ses)
        case 'ready': {
          this.readySessions.add(ses)
          for (const fn of this.readyWaiters.get(ses) ?? []) fn()
          this.readyWaiters.delete(ses)
          return true
        }
        default:
          return null
      }
    })
  }
}
