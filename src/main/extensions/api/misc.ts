// The rest of the extension API gaps: tabs.query with Chrome's match patterns and window filters, tabs fields swyr
// knows (index, pinned, groupId), tabs.captureVisibleTab and tabs.discard, contextMenus.update, notifications that
// never show in test runs, downloads on top of swyr's downloads, and identity.launchWebAuthFlow in a swyr tab.
// A tab's url, pendingUrl, title and favIconUrl reach an extension only with the "tabs" permission, a host
// permission for the page or an activeTab grant on it, as in Chrome (TabAccess in index.ts); tabs.query by url or
// title matches only tabs the extension may read, so it cannot probe for the others either.
import { net, Notification, WebContentsView, type DownloadItem, type IncomingMessage, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { isIP } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { cancelForExtension, failureText, isRefusedRetry, isReplaced, leftCheckedChain, onSettled, requestDownload, requestedFilenameRefusal, shownSavePath, stateForExtensions, type RequestedDownload } from '../../downloads/Downloads'
import { securePrefs } from '../../security/Hardening'
import { isDangerousDownload } from '../../security/urlPolicy'
import type { ActiveTabGrants } from './activeTab'
import { apiError, apiHandler, hostPermissions, isRecord, type ApiEvent, type LibraryContext, type TabsInternals } from './common'
import type { ExtensionApiHost } from './host'
import { lastWindowFor, windowSeenBy } from './lastWindow'
import type { TabValues } from './tabValues'
import { downloadFilenameRefusal, downloadMatchesQuery, isInternalAddress, isInternalHost, matchesPattern, mayDebugUrl, safeDownloadHeaders, sortDownloads, titleMatches } from './patterns'
import { shownTitle, shownUrl } from '../../views/spareMark'

const WINDOW_ID_CURRENT = -2

interface NotificationRecord {
  extensionId: string
  id: string
  options: Record<string, unknown>
  native?: Notification
}

interface DownloadRecord {
  id: number
  item: DownloadItem
  startTime: string
  /** when the download ended (completed, cancelled or interrupted), fixed from then on */
  endTime?: string
  last: Record<string, unknown>
  /** the address the extension asked for, when the download itself runs from a local copy (POST) */
  shownUrl?: string
  /** the address the extension asked for, when its checked redirects led the download to start at another one */
  firstUrl?: string
  incognito?: boolean
}

/** a POST download (fetched first, then saved): how long it may take and how large it may be */
function postLimits(): { ms: number; bytes: number } {
  const test = process.env.SWYR_TEST === '1'
  const ms = test ? Number(process.env.SWYR_TEST_EXT_POST_MS) : NaN
  const bytes = test ? Number(process.env.SWYR_TEST_EXT_POST_BYTES) : NaN
  return { ms: Number.isInteger(ms) && ms > 0 ? ms : 5 * 60_000, bytes: Number.isInteger(bytes) && bytes > 0 ? bytes : 2 * 1024 ** 3 }
}

/** the file name a POST download's answer suggests (Content-Disposition, else its address); a malformed one is none */
function postFilename(disposition: string | null, url: string): string {
  let name = ''
  const raw = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '')?.[1]
  if (raw) {
    try {
      name = path.basename(decodeURIComponent(raw))
    } catch {
      name = ''
    }
  }
  if (!name) {
    try {
      name = path.basename(decodeURIComponent(new URL(url).pathname))
    } catch {
      name = ''
    }
  }
  return name && !downloadFilenameRefusal(name) ? name : 'download'
}

/** the redirects a POST download follows, each one checked */
const MAX_POST_REDIRECTS = 5

/** a host permission that names a host (not <all_urls> nor a pattern for every host) */
function namesHost(pattern: string): boolean {
  if (pattern === '<all_urls>') return false
  const host = /^[^:]+:\/\/([^/]*)/.exec(pattern)?.[1]?.replace(/:(\d+|\*)$/, '')
  return Boolean(host) && host !== '*'
}

/**
 * why an extension's download request for `url` is refused, null when it may go on. A request with a body or another
 * method than GET needs a host permission for its host (it carries the profile's cookies and a body the extension
 * chose); a host on this machine or the local network, by its name or by any address the profile's resolver gives
 * for it, needs a host permission that names that host (<all_urls> and *://*\/* are not enough). Anything else, an
 * ordinary GET of a public file, needs no host permission, as in Chrome.
 */
async function downloadRefusal(ext: Electron.Extension, ses: Session, url: string, withBody: boolean): Promise<string | null> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'Invalid URL'
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const perms = hostPermissions(ext)
  if (withBody && !perms.some((p) => matchesPattern(p, url))) return `Cannot download "${url}": a request with a body or another method than GET needs a host permission for this host.`
  const host = u.hostname.replace(/^\[|\]$/g, '')
  let local = isInternalHost(host)
  if (!local && !isIP(host)) {
    try {
      local = (await ses.resolveHost(host)).endpoints.some((x) => isInternalAddress(x.address))
    } catch {
      /* no answer: the download fails on its own */
    }
  }
  if (local && !perms.some((p) => namesHost(p) && matchesPattern(p, url))) return `Cannot download "${url}": it is on this machine or the local network, and the extension has no host permission for this host.`
  return null
}

/**
 * one hop of a POST download through the profile's session, with its cookies: the answer, or where it redirects (the
 * redirect is not followed here: the caller checks the next hop first)
 */
function postHop(
  ses: Session,
  url: string,
  method: string,
  body: string | undefined,
  headers: Record<string, string> | undefined,
  signal: AbortSignal
): Promise<{ res: IncomingMessage; abort: () => void } | { redirect: string; status: number }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('The download timed out.'))
    let settled = false
    const req = net.request({ url, method, session: ses, useSessionCookies: true, credentials: 'include', redirect: 'manual' })
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', stop)
      fn()
    }
    const stop = (): void =>
      done(() => {
        req.abort()
        reject(new Error('The download timed out.'))
      })
    signal.addEventListener('abort', stop, { once: true })
    for (const [k, v] of Object.entries(headers ?? {})) {
      try {
        req.setHeader(k, v)
      } catch {
        /* a header the network stack does not take is left out */
      }
    }
    req.on('redirect', (status, _method, next) =>
      done(() => {
        req.abort()
        resolve({ redirect: next, status })
      })
    )
    // the caller ends the request (abort) on every way out once it has the answer
    req.on('response', (res) =>
      done(() =>
        resolve({
          res,
          abort: () => {
            try {
              req.abort()
            } catch {
              /* already over */
            }
          }
        })
      )
    )
    req.on('error', (err) => done(() => reject(err)))
    if (body !== undefined) req.write(body)
    req.end()
  })
}

/** a GET download's redirects, followed by hand and each one checked before it is asked, before the download starts */
const GET_CHECK_MS = 30_000

const originOf = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/**
 * the extension's own headers for a request at the end of `chain`: only while every address so far is on the origin
 * the download started at. A redirect to another origin drops them for the rest of the way, so a token meant for
 * one server never reaches another.
 */
function sameOriginHeaders(chain: string[], headers: Record<string, string> | undefined): Record<string, string> | undefined {
  const first = originOf(chain[0])
  return chain.every((u) => originOf(u) === first) ? headers : undefined
}

/**
 * the addresses a GET download (one without the extension's own headers) goes through, each hop asked here with GET
 * and redirects not followed (the profile's cookies, as the download sends them) and checked by the same rule as the
 * first address and as a POST download's hops; the answer of the last one is not read. Throws the refusal of a hop
 * that fails the rule. The file address is asked twice (here and by the download): a link that works only once fails.
 */
async function checkedGetChain(ext: Electron.Extension, ses: Session, url: string): Promise<string[]> {
  const chain = [url]
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), GET_CHECK_MS)
  try {
    for (let hop = 0; hop <= MAX_POST_REDIRECTS; hop++) {
      const at = chain[chain.length - 1]
      if (hop > 0) {
        const again = await downloadRefusal(ext, ses, at, false)
        if (again) throw new Error(again)
      }
      const r = await postHop(ses, at, 'GET', undefined, undefined, abort.signal)
      if ('res' in r) {
        r.abort()
        return chain
      }
      const next = new URL(r.redirect, at).href
      if (!/^https?:/i.test(next)) throw new Error('Invalid URL')
      chain.push(next)
    }
    throw new Error('Too many redirects.')
  } finally {
    clearTimeout(timer)
  }
}

/** a launchWebAuthFlow start address: https, or http on this machine's loopback address or name */
function webAuthStartAllowed(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'https:') return true
  const h = u.hostname.toLowerCase()
  return u.protocol === 'http:' && (h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h))
}

/** the time one downloads.search may spend on its regular expressions, all of them together */
const REGEX_SEARCH_MS = 250

/** the download records kept per profile session; past it, the oldest finished ones are forgotten */
const MAX_DOWNLOAD_RECORDS = 1000

/** what an extension may see of a tab (index.ts) */
export interface TabAccess {
  /** whether the extension may read the tab's url, title and favicon */
  mayRead(ext: Electron.Extension, wc: WebContents): boolean
  /** the tab's details as the extension may see them */
  view(ses: Session, ext: Electron.Extension, details: Record<string, unknown>): Record<string, unknown>
}

export interface MiscState {
  /** test runs: notifications extensions created (none is shown) */
  notifications: Array<{ extensionId: string; id: string; title: string; message: string }>
}

let nextDownloadId = 1

/** a badge colour as Chrome takes it ([r, g, b, a] or a CSS colour string) as [r, g, b, a]; undefined when unreadable */
export function badgeColorOf(c: unknown): number[] | undefined {
  const byte = (n: unknown): number | undefined => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : undefined)
  if (Array.isArray(c)) {
    const v = c.map(byte)
    if ((v.length !== 3 && v.length !== 4) || v.some((x) => x === undefined)) return undefined
    return v.length === 3 ? [...(v as number[]), 255] : (v as number[])
  }
  if (typeof c !== 'string') return undefined
  const s = c.trim().toLowerCase()
  const named: Record<string, number[]> = { white: [255, 255, 255, 255], black: [0, 0, 0, 255], red: [255, 0, 0, 255], green: [0, 128, 0, 255], blue: [0, 0, 255, 255], transparent: [0, 0, 0, 0] }
  if (named[s]) return [...named[s]]
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(s)
  if (hex) {
    const h = hex[1].length <= 4 ? [...hex[1]].map((x) => x + x).join('') : hex[1]
    const v = (h.match(/../g) ?? []).map((x) => parseInt(x, 16))
    return v.length === 3 ? [...v, 255] : v
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(s)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 255 : Math.round(Number(rgb[4]) * 255)].map((x) => Math.max(0, Math.min(255, x)))
  return undefined
}

/**
 * the longest an identity.launchWebAuthFlow without interaction may take, whatever timeoutMsForNonInteractive says:
 * Chrome's own limit (kNonInteractiveMaxTimeout, one minute)
 */
const SILENT_SIGN_IN_MAX_MS = 60_000
/** the engine's code for a load that was stopped, or given up for another one */
const ERR_ABORTED = -3
/** how long clearing a deleted profile waits for the pages of its ended sign-ins to be gone */
const SIGN_IN_GONE_MS = 1000

/**
 * whether a request for a new window came from a frame inside the page and not from the page itself. The engine tells of
 * the asker only its referrer (HandlerDetails), so a frame is known when the referrer cannot be the page's own and is that
 * of a frame there: another origin, or on the page's own origin another full address. False when it does not say: no
 * referrer (usual for about:blank), the page's own origin alone, or the page's own full address (a srcdoc frame of the
 * page sends it).
 */
function askedByFrame(wc: WebContents, referrer: string): boolean {
  const parse = (url: string): { origin: string; address: string } | null => {
    try {
      const u = new URL(url)
      return u.protocol === 'https:' || u.protocol === 'http:' ? { origin: u.origin, address: u.origin + u.pathname + u.search } : null
    } catch {
      return null
    }
  }
  try {
    const main = wc.mainFrame
    const asker = parse(referrer)
    const page = parse(main.url)
    if (!asker || !page) return false
    const frames = main.framesInSubtree.filter((f) => f !== main).map((f) => parse(f.url))
    if (asker.origin !== page.origin) return frames.some((f) => f?.origin === asker.origin)
    // a referrer policy may leave the origin alone, for the page as for a frame
    if (asker.address === `${asker.origin}/` || asker.address === page.address) return false
    return frames.some((f) => f?.address === asker.address)
  } catch {
    return false
  }
}

/** a launchWebAuthFlow from its start until its page is gone */
interface AuthFlow {
  ses: Session
  extensionId: string
  /** the hidden page's view: a view nothing refers to is collected, and its page goes with it (bug 2611) */
  view?: WebContentsView
  /** the sign-in page, once it is there */
  page?: WebContents
  /** the call has its answer; its page may still be there */
  answered?: boolean
  /** fails the call if it is still open and closes the page a turn later; resolves once the page is gone */
  end(reason: string): Promise<void>
}

export class MiscApis {
  readonly state: MiscState = { notifications: [] }
  /** the notifications of each profile session: the same extension in two profiles keeps two sets */
  private readonly notes = new WeakMap<Session, Map<string, NotificationRecord>>()
  private readonly downloads = new Map<Session, Map<number, DownloadRecord>>()
  private readonly waitingDownloads = new Map<
    Session,
    Array<{ url: string; shownUrl?: string; firstUrl?: string; chain?: string[]; done?: () => void; resolve: (id: number) => void; refuse: (err: Error) => void }>
  >()
  private readonly authFlows = new Set<AuthFlow>()
  /**
   * sessions of deleted profiles: an extension still being stopped there starts no sign-in, until the profile is back
   * (allowSignIns)
   */
  private readonly deletedSessions = new WeakSet<Session>()
  /** per profile session: extension id -> badge text colour per tab id ('all' for every tab) */
  private readonly badgeTextColors = new WeakMap<Session, Map<string, Map<number | 'all', number[]>>>()

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly tabsOf: (ses: Session) => TabsInternals | undefined,
    private readonly access: TabAccess,
    private readonly menusOf: (ses: Session) => Map<string, Map<string | number, Record<string, unknown>>> | undefined,
    private readonly activeTab: ActiveTabGrants,
    private readonly tabValues: TabValues
  ) {}

  private notesOf(ses: Session): Map<string, NotificationRecord> {
    let m = this.notes.get(ses)
    if (!m) this.notes.set(ses, (m = new Map()))
    return m
  }

  private badgeTextColorsOf(ses: Session): Map<string, Map<number | 'all', number[]>> {
    let m = this.badgeTextColors.get(ses)
    if (!m) this.badgeTextColors.set(ses, (m = new Map()))
    return m
  }

  install(ctx: LibraryContext): void {
    const r = ctx.router
    apiHandler(r, 'tabs.query', (e, info) => this.query(e, ctx, info))
    apiHandler(r, 'tabs.captureVisibleTab', (e, windowId, options) => this.capture(e, ctx, windowId, options))
    apiHandler(r, 'tabs.discard', (e, tabId) => this.discard(e, ctx, tabId))
    apiHandler(r, 'contextMenus.update', (e, id, props) => this.menuUpdate(e, ctx, id, props), 'contextMenus')
    apiHandler(r, 'notifications.create', (e, a, b) => this.notify(e, ctx, a, b), 'notifications')
    apiHandler(r, 'notifications.update', (e, id, opts) => this.notifyUpdate(e, ctx, id, opts), 'notifications')
    apiHandler(r, 'notifications.clear', (e, id) => this.notifyClear(e, ctx, id), 'notifications')
    apiHandler(r, 'notifications.getAll', (e) => Object.fromEntries([...this.notesOf(ctx.session).values()].filter((n) => n.extensionId === e.extension.id).map((n) => [n.id, true])), 'notifications')
    apiHandler(r, 'notifications.getPermissionLevel', () => 'granted', 'notifications')
    this.installDownloads(ctx)
    apiHandler(r, 'identity.launchWebAuthFlow', (e, details) => this.webAuthFlow(e, ctx, details), 'identity')
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      for (const f of [...this.authFlows]) if (f.ses === ctx.session && f.extensionId === ext.id) void f.end('The extension was turned off, removed or reloaded.')
    })
    // swyr has no browser account to sign in with: Chrome's answer when nobody is signed in, so extensions fall back to
    // their own sign-in (most use launchWebAuthFlow)
    apiHandler(r, 'identity.getAuthToken', (e) => {
      const oauth = (e.extension.manifest as { oauth2?: unknown }).oauth2
      return apiError(oauth ? 'The user is not signed in.' : 'Invalid OAuth2 Client ID.')
    }, 'identity')
    apiHandler(r, 'identity.getProfileUserInfo', () => ({ email: '', id: '' }), 'identity')
    apiHandler(r, 'identity.removeCachedAuthToken', () => undefined, 'identity')
    apiHandler(r, 'identity.clearAllCachedAuthTokens', () => undefined, 'identity')
    // action.setBadgeTextColor / getBadgeTextColor: remembered per extension and tab (the toolbar draws badge text in
    // its own colour)
    apiHandler(r, 'action.swyrSetBadgeTextColor', (e, details) => this.setBadgeTextColor(e, ctx, details))
    apiHandler(r, 'action.swyrGetBadgeTextColor', (e, details) => this.getBadgeTextColor(e, ctx, details))
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      this.badgeTextColorsOf(ctx.session).delete(ext.id)
      const notes = this.notesOf(ctx.session)
      for (const [key, n] of [...notes]) {
        if (n.extensionId !== ext.id) continue
        n.native?.close()
        notes.delete(key)
      }
    })
  }

  // ----- action badge text colour

  private setBadgeTextColor(e: ApiEvent, ctx: LibraryContext, details: unknown): undefined {
    if (!isRecord(details)) throw new Error('Invalid badge text color.')
    const color = details.color === null ? null : badgeColorOf(details.color)
    if (color === undefined) throw new Error('The color specification could not be parsed.')
    const byExt = this.badgeTextColorsOf(ctx.session)
    const own = byExt.get(e.extension.id) ?? new Map<number | 'all', number[]>()
    byExt.set(e.extension.id, own)
    const key = typeof details.tabId === 'number' ? details.tabId : 'all'
    if (color === null) own.delete(key)
    else own.set(key, color)
    // a tab's own colour ends with the tab's page
    const wc = key === 'all' ? undefined : ctx.store.getTabById(key)
    if (wc && key !== 'all') this.tabValues.set(wc, `${e.extension.id}:textColor`, () => byExt.get(e.extension.id)?.delete(key))
    return undefined
  }

  private getBadgeTextColor(e: ApiEvent, ctx: LibraryContext, details: unknown): number[] {
    const own = this.badgeTextColorsOf(ctx.session).get(e.extension.id)
    const tabId = isRecord(details) && typeof details.tabId === 'number' ? details.tabId : undefined
    return [...((tabId !== undefined ? own?.get(tabId) : undefined) ?? own?.get('all') ?? [255, 255, 255, 255])]
  }

  // ----- tabs

  /**
   * the window a call counts as "current": the caller's own window for a page in a tab or side panel, else the one used
   * last. One the extension can see, or none
   */
  currentWindowId(e: ApiEvent, ses: Session): number | undefined {
    const wc = e.type === 'frame' ? (e.sender as unknown as WebContents) : undefined
    if (wc && typeof wc.getURL === 'function' && !wc.isDestroyed()) {
      const own = this.host.windowOfTab(wc)
      if (windowSeenBy(this.host, own, ses)) return own.id
      for (const w of this.host.windows()) if (windowSeenBy(this.host, w, ses) && w.win.contentView.children.some((v) => (v as WebContentsView).webContents === wc)) return w.id
    }
    return lastWindowFor(this.host, ses)?.id
  }

  /** a tab's details as Chrome reports them, with what swyr knows filled in fresh (for every extension: see view) */
  details(ctx: LibraryContext, wc: WebContents): Record<string, unknown> {
    const tabs = this.tabsOf(ctx.session)
    const base: Record<string, unknown> = tabs ? { ...tabs.getTabDetails(wc) } : { id: wc.id }
    const win = ctx.store.tabToWindow.get(wc)
    const active = base.active === true
    return {
      ...base,
      index: this.host.tabIndex(wc),
      windowId: win && !win.isDestroyed() ? win.id : -1,
      pinned: this.host.tabPinned(wc),
      groupId: -1,
      highlighted: active,
      selected: active,
      title: shownTitle(wc),
      url: shownUrl(wc),
      status: wc.isLoading() ? 'loading' : 'complete',
      audible: wc.isCurrentlyAudible(),
      mutedInfo: { muted: wc.isAudioMuted() },
      incognito: false,
      discarded: false,
      frozen: false
    }
  }

  private query(e: ApiEvent, ctx: LibraryContext, q: unknown): unknown[] {
    const info = isRecord(q) ? q : {}
    const current = this.currentWindowId(e, ctx.session)
    const focused = lastWindowFor(this.host, ctx.session)?.id
    const set = (k: string): boolean => info[k] !== undefined && info[k] !== null
    const ext = e.extension
    // a url or title filter looks only at tabs the extension may read
    const readable = (wc: WebContents): boolean => (typeof info.title !== 'string' && !set('url')) || this.access.mayRead(ext, wc)
    return [...ctx.store.tabs]
      .filter((wc) => !wc.isDestroyed() && this.host.windowOfTab(wc) && readable(wc))
      .map((wc) => this.access.view(ctx.session, ext, this.details(ctx, wc)))
      .filter((t) => {
        for (const k of ['active', 'pinned', 'audible', 'highlighted', 'discarded', 'autoDiscardable', 'frozen', 'groupId', 'status', 'index']) {
          if (set(k) && info[k] !== t[k]) return false
        }
        if (set('muted') && info.muted !== (t.mutedInfo as { muted?: boolean })?.muted) return false
        if (typeof info.title === 'string' && !titleMatches(info.title, String(t.title ?? ''))) return false
        if (set('url')) {
          const pats = (Array.isArray(info.url) ? info.url : [info.url]).filter((p): p is string => typeof p === 'string')
          if (!pats.some((p) => matchesPattern(p, String(t.url ?? '')))) return false
        }
        if (set('windowId')) {
          const want = info.windowId === WINDOW_ID_CURRENT ? current : info.windowId
          if (t.windowId !== want) return false
        }
        if (info.currentWindow === true && t.windowId !== current) return false
        if (info.currentWindow === false && t.windowId === current) return false
        if (info.lastFocusedWindow === true && t.windowId !== focused) return false
        if (info.lastFocusedWindow === false && t.windowId === focused) return false
        if (set('windowType') && info.windowType !== 'normal') return false
        return true
      })
      .sort((a, b) => Number(a.windowId) - Number(b.windowId) || Number(a.index) - Number(b.index))
  }

  private async capture(e: ApiEvent, ctx: LibraryContext, a: unknown, b: unknown): Promise<string> {
    const windowId = typeof a === 'number' ? a : undefined
    const options = (isRecord(a) ? a : isRecord(b) ? b : {}) as { format?: unknown; quality?: unknown }
    const w = windowId !== undefined && windowId !== WINDOW_ID_CURRENT ? this.host.windowById(windowId) : this.host.windowById(this.currentWindowId(e, ctx.session) ?? -1)
    // a private window or another profile's window is answered like an id that names no window
    if (!windowSeenBy(this.host, w, ctx.session)) throw new Error(`No window with id: ${windowId ?? WINDOW_ID_CURRENT}.`)
    const wc = w.activeContents()
    if (!wc || wc.session !== ctx.session) throw new Error('No active tab in that window.')
    const url = wc.getURL()
    const hosts = hostPermissions(e.extension)
    // a host permission for the page, or activeTab granted by a gesture on this extension for this tab
    const allowed = hosts.some((p) => matchesPattern(p, url)) || this.activeTab.has(wc, e.extension.id)
    if (!allowed || !mayDebugUrl(url, e.extension.id)) throw new Error(`Cannot access contents of url "${url}". Extension manifest must request permission to access this host.`)
    const img = await wc.capturePage(undefined, { stayHidden: true })
    if (options.format === 'png') return img.toDataURL()
    const q = typeof options.quality === 'number' ? Math.max(0, Math.min(100, Math.round(options.quality))) : 92
    return 'data:image/jpeg;base64,' + img.toJPEG(q).toString('base64')
  }

  private async discard(e: ApiEvent, ctx: LibraryContext, tabId: unknown): Promise<unknown> {
    const wc = typeof tabId === 'number' ? ctx.store.getTabById(tabId) : undefined
    if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${String(tabId)}.`)
    const before = this.access.view(ctx.session, e.extension, this.details(ctx, wc))
    if (!(await this.host.discardTab(wc))) throw new Error(`Cannot discard tab with id: ${String(tabId)}.`)
    return { ...before, discarded: true, active: false }
  }

  // ----- context menus

  private menuUpdate(e: ApiEvent, ctx: LibraryContext, id: unknown, props: unknown): undefined {
    const items = this.menusOf(ctx.session)?.get(e.extension.id)
    const key = typeof id === 'string' || typeof id === 'number' ? id : undefined
    const item = key !== undefined ? items?.get(key) : undefined
    if (!item || !isRecord(props)) throw new Error(`Cannot find menu item with id ${String(id)}`)
    for (const [k, v] of Object.entries(props)) if (k !== 'id' && k !== 'onclick') item[k] = v
    return undefined
  }

  // ----- notifications

  private notify(e: ApiEvent, ctx: LibraryContext, a: unknown, b: unknown): string {
    const id = typeof a === 'string' && a ? a : randomUUID()
    const opts = (isRecord(a) ? a : b) as Record<string, unknown> | undefined
    if (!isRecord(opts) || typeof opts.title !== 'string' || typeof opts.message !== 'string') throw new Error('Some of the required properties are missing: type, iconUrl, title and message.')
    const key = `${e.extension.id}:${id}`
    const notes = this.notesOf(ctx.session)
    notes.get(key)?.native?.close()
    const rec: NotificationRecord = { extensionId: e.extension.id, id, options: opts }
    notes.set(key, rec)
    if (this.host.test) {
      // test runs never put a notification on screen
      this.state.notifications.push({ extensionId: e.extension.id, id, title: opts.title, message: opts.message })
      return id
    }
    if (Notification.isSupported()) {
      const n = new Notification({ title: opts.title, body: opts.message, silent: opts.silent === true })
      n.on('click', () => ctx.router.sendEvent(e.extension.id, 'notifications.onClicked', id))
      n.once('close', () => {
        if (notes.get(key) !== rec) return
        notes.delete(key)
        ctx.router.sendEvent(e.extension.id, 'notifications.onClosed', id, true)
      })
      rec.native = n
      n.show()
    }
    return id
  }

  private notifyUpdate(e: ApiEvent, ctx: LibraryContext, id: unknown, opts: unknown): boolean {
    const rec = this.notesOf(ctx.session).get(`${e.extension.id}:${String(id)}`)
    if (!rec || !isRecord(opts)) return false
    rec.options = { ...rec.options, ...opts }
    return true
  }

  private notifyClear(e: ApiEvent, ctx: LibraryContext, id: unknown): boolean {
    const key = `${e.extension.id}:${String(id)}`
    const notes = this.notesOf(ctx.session)
    const rec = notes.get(key)
    if (!rec) return false
    notes.delete(key)
    rec.native?.close()
    ctx.router.sendEvent(e.extension.id, 'notifications.onClosed', String(id), false)
    return true
  }

  // ----- downloads: every download of the profile session, as Chrome's downloads API lists them. downloads.download
  // goes through swyr's own downloads (Downloads.ts): the extension's filename inside the downloads folder, its
  // conflict rule (a free name unless it asks to overwrite), the save flow for saveAs and the dangerous-file rules.
  // search filters as Chrome documents, sorts numbers as numbers, and erase acts on its matches only. A record keeps
  // the time its download ended; at most MAX_DOWNLOAD_RECORDS are kept, the oldest finished ones leaving first.

  private installDownloads(ctx: LibraryContext): void {
    const ses = ctx.session
    const list = new Map<number, DownloadRecord>()
    this.downloads.set(ses, list)
    const r = ctx.router
    const P = 'downloads'
    ses.on('will-download', (_e, item, page) => {
      // an extension's own download starts on the session with no page (as Downloads.ts matches it): a page's download
      // of the same address never takes the extension's place (swyr's own Retry of it, which has no page either, can)
      const waiting = page ? undefined : this.waitingDownloads.get(ses)
      const i = waiting?.findIndex((w) => w.url === item.getURL() || w.url === item.getURLChain()[0]) ?? -1
      const asked = waiting && i >= 0 ? waiting.splice(i, 1)[0] : undefined
      // redirected anywhere that was not checked before it started (the server answered differently this time): the
      // download is cancelled before anything is written (Downloads.ts lists nothing either) and the call fails
      if (asked && leftCheckedChain(item, asked.chain)) {
        _e.preventDefault()
        asked.refuse(new Error(`Cannot download "${asked.firstUrl ?? asked.url}": it was redirected to an address that was not checked.`))
        return
      }
      const rec: DownloadRecord = {
        id: nextDownloadId++,
        item,
        startTime: new Date().toISOString(),
        last: {},
        incognito: !ses.isPersistent(),
        ...(asked?.shownUrl ? { shownUrl: asked.shownUrl } : {}),
        ...(asked?.firstUrl ? { firstUrl: asked.firstUrl } : {})
      }
      list.set(rec.id, rec)
      rec.last = this.downloadDetails(rec)
      r.broadcastEvent('downloads.onCreated', rec.last)
      asked?.resolve(rec.id)
      const changed = (): void => {
        // the time it ended, once (an interrupted download that resumes is running again)
        const st = stateForExtensions(item)
        if (st === 'progressing' && !item.isPaused()) delete rec.endTime
        else if (st !== 'progressing' && !rec.endTime) rec.endTime = new Date().toISOString()
        const now = this.downloadDetails(rec)
        const delta: Record<string, unknown> = { id: rec.id }
        let any = false
        for (const k of ['state', 'paused', 'filename', 'error', 'totalBytes', 'fileSize', 'exists', 'endTime', 'canResume', 'mime', 'finalUrl', 'danger']) {
          if (JSON.stringify(now[k]) !== JSON.stringify(rec.last[k])) {
            delta[k] = { previous: rec.last[k], current: now[k] }
            any = true
          }
        }
        rec.last = now
        if (any) r.broadcastEvent('downloads.onChanged', delta)
      }
      item.on('updated', changed)
      // not for a record that was erased, nor for an item the engine has dropped
      onSettled.set(item, () => {
        if (list.get(rec.id) !== rec || this.isGone(rec)) return
        changed()
        this.evictDownloads(list)
      })
      item.once('done', () => {
        changed()
        asked?.done?.()
        this.evictDownloads(list)
      })
      this.evictDownloads(list)
    })
    apiHandler(r, 'downloads.download', (e, opts) => this.download(e, ses, opts), P)
    apiHandler(r, 'downloads.search', (_e, q) => this.searchDownloads(ses, q), P)
    apiHandler(r, 'downloads.cancel', (_e, id) => cancelForExtension(this.downloadItem(ses, id)), P)
    apiHandler(r, 'downloads.pause', (_e, id) => void this.downloadItem(ses, id).pause(), P)
    apiHandler(r, 'downloads.resume', (_e, id) => void this.downloadItem(ses, id).resume(), P)
    apiHandler(r, 'downloads.erase', (_e, q) => {
      const ids = this.searchDownloads(ses, q).map((d) => d.id as number)
      for (const id of ids) list.delete(id)
      for (const id of ids) r.broadcastEvent('downloads.onErased', id)
      return ids
    }, P)
    apiHandler(r, 'downloads.removeFile', async (_e, id) => {
      const item = this.downloadItem(ses, id)
      // until swyr has put the file in its place, an older file the person chose to replace may be at its path
      if (stateForExtensions(item) !== 'completed' || isReplaced(item)) throw new Error('Download must be complete')
      // where the file is now (a download saved through a save panel was moved from its hidden name)
      const file = shownSavePath(item)
      if (file) await fs.promises.unlink(file).catch(() => undefined)
      return undefined
    }, P)
    apiHandler(r, 'downloads.setUiOptions', () => undefined, P)
    apiHandler(r, 'downloads.setShelfEnabled', () => undefined, P)
    apiHandler(r, 'downloads.acceptDanger', () => undefined, P)
    apiHandler(r, 'downloads.show', () => true, P)
    apiHandler(r, 'downloads.showDefaultFolder', () => undefined, P)
    apiHandler(r, 'downloads.open', () => apiError('downloads.open requires the "downloads.open" permission and a click in the extension.'), P)
    apiHandler(r, 'downloads.getFileIcon', () => apiError('Download file icons are not available.'), P)
  }

  /** past the cap, the oldest finished records go (a download still running is never dropped) */
  private evictDownloads(list: Map<number, DownloadRecord>): void {
    const test = process.env.SWYR_TEST === '1' ? Number(process.env.SWYR_TEST_EXT_DOWNLOAD_CAP) : NaN
    const cap = Number.isInteger(test) && test > 0 ? test : MAX_DOWNLOAD_RECORDS
    if (list.size <= cap) return
    const finished = [...list.values()].filter((rec) => this.isGone(rec) || stateForExtensions(rec.item) !== 'progressing').sort((a, b) => a.id - b.id)
    for (const rec of finished) {
      if (list.size <= cap) break
      list.delete(rec.id)
    }
  }

  private downloadItem(ses: Session, id: unknown): DownloadItem {
    const rec = typeof id === 'number' ? this.downloads.get(ses)?.get(id) : undefined
    if (!rec) throw new Error('Invalid download id ' + String(id))
    return rec.item
  }

  /** a download swyr refused as it started (a Retry answered with something else, too many save panels): its item is gone */
  private isGone(rec: DownloadRecord): boolean {
    try {
      rec.item.getState()
      return false
    } catch {
      return true
    }
  }

  private downloadDetails(rec: DownloadRecord): Record<string, unknown> {
    // swyr cancels a Retry whose answer is not the file: no choice of the person
    const cancelText = isRefusedRetry(rec.item) ? 'SERVER_BAD_CONTENT' : 'USER_CANCELED'
    // what was known of it, as a cancelled download without a file: one such record must not break every search
    if (this.isGone(rec)) return { ...rec.last, state: 'interrupted', error: cancelText, filename: '', danger: 'safe', paused: false, canResume: false, fileSize: -1, exists: false }
    const it = rec.item
    // not always the engine's: a finished download may still wait for its save panel, or not have been kept
    const st = stateForExtensions(it)
    const state = st === 'completed' ? 'complete' : st === 'progressing' ? 'in_progress' : 'interrupted'
    // the path to report, '' while its save panel waits (see shownSavePath)
    const savePath = shownSavePath(it)
    return {
      id: rec.id,
      url: rec.shownUrl ?? rec.firstUrl ?? it.getURLChain()[0] ?? it.getURL(),
      finalUrl: rec.shownUrl ?? it.getURL(),
      referrer: '',
      filename: savePath,
      incognito: rec.incognito === true,
      // swyr's dangerous-file rule (Downloads.ts): it asks before such a file is opened
      danger: savePath && isDangerousDownload(path.basename(savePath)) ? 'file' : 'safe',
      mime: it.getMimeType(),
      startTime: rec.startTime,
      ...(rec.endTime ? { endTime: rec.endTime } : {}),
      state,
      paused: it.isPaused(),
      canResume: it.canResume(),
      ...(st === 'cancelled' ? { error: cancelText } : st === 'interrupted' ? { error: failureText(it) } : {}),
      bytesReceived: it.getReceivedBytes(),
      totalBytes: it.getTotalBytes() || -1,
      fileSize: st === 'completed' ? it.getTotalBytes() || it.getReceivedBytes() : -1,
      exists: st === 'completed' && Boolean(savePath) && fs.existsSync(savePath)
    }
  }

  /** downloads.download: the options Chrome takes, checked as Chrome checks them; resolves with the download's id */
  private async download(e: ApiEvent, ses: Session, opts: unknown): Promise<number> {
    if (!isRecord(opts) || typeof opts.url !== 'string') throw new Error('Invalid URL')
    let url: string
    try {
      url = new URL(opts.url, `chrome-extension://${e.extension.id}/`).href
    } catch {
      throw new Error('Invalid URL')
    }
    if (!/^(https?|data|blob):/i.test(url)) throw new Error('Invalid URL')
    if (opts.filename !== undefined) {
      const refusal = downloadFilenameRefusal(opts.filename) ?? requestedFilenameRefusal(opts.filename as string)
      if (refusal) throw new Error(refusal)
    }
    const conflict = opts.conflictAction ?? 'uniquify'
    if (conflict !== 'uniquify' && conflict !== 'overwrite' && conflict !== 'prompt') throw new Error('Invalid conflictAction')
    const method = opts.method ?? 'GET'
    if (method !== 'GET' && method !== 'POST') throw new Error('Invalid method')
    if (opts.body !== undefined && typeof opts.body !== 'string') throw new Error('Invalid body')
    // forbidden and credential headers (Cookie, Authorization, Host, Origin, Referer...) are dropped
    const headers = safeDownloadHeaders(opts.headers)
    const want = { filename: opts.filename as string | undefined, conflict: conflict as 'uniquify' | 'overwrite' | 'prompt', saveAs: opts.saveAs === true }
    const withBody = method !== 'GET' || opts.body !== undefined
    const refusal = await downloadRefusal(e.extension, ses, url, withBody)
    if (refusal) throw new Error(refusal)
    if (method === 'GET' && !/^https?:/i.test(url)) return this.startDownload(ses, url, want, () => ses.downloadURL(url, headers ? { headers } : undefined))
    if (method === 'GET' && !headers) {
      // every redirect is checked before the download starts, by the same rule as the first address; the download
      // then starts at the last address, and one whose own redirects go anywhere else is cancelled before it is
      // written (will-download here and in Downloads.ts)
      const chain = await checkedGetChain(e.extension, ses, url)
      const last = chain[chain.length - 1]
      return this.startDownload(ses, last, { ...want, chain, ...(last !== url ? { firstUrl: url } : {}) }, () => ses.downloadURL(last))
    }
    // POST, and a GET with the extension's own headers: the response is fetched here with the profile's cookies, each
    // redirect checked before it is asked (the engine follows a download's redirects by itself, where nothing can stop
    // a hop or drop a header before it is sent), then saved through the downloads path like any other file (from a
    // private copy that is removed once the download ends). The extension's headers go only while the redirects stay
    // on the first origin, and the file address is asked once.
    if (!/^https?:/i.test(url)) throw new Error('Invalid URL')
    // the whole fetch and copy has a time limit and a size limit; whatever fails, the private copy goes
    const limits = postLimits()
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(new Error('The download timed out.')), limits.ms)
    let dir: string | undefined
    let copy: string | undefined
    // the request whose answer arrived: ended on every way out (too large, an error, the time limit), never left open
    let live: (() => void) | undefined
    let res: IncomingMessage | undefined
    const cleanup = (): void => {
      if (!dir) return
      const d = dir
      const c = copy
      dir = undefined
      void (c ? fs.promises.unlink(c).catch(() => undefined) : Promise.resolve()).finally(() => fs.promises.rmdir(d).catch(() => undefined))
    }
    try {
      // redirects are followed here, each hop checked as the first one was (a 307 or 308 keeps the method and body,
      // any other redirect goes on as a GET without one, as fetch does)
      let at = url
      let hopMethod: string = method
      let hopBody = typeof opts.body === 'string' ? opts.body : undefined
      const passed = [url]
      for (let hop = 0; hop <= MAX_POST_REDIRECTS && !res; hop++) {
        if (hop > 0) {
          const again = await downloadRefusal(e.extension, ses, at, hopMethod !== 'GET' || hopBody !== undefined)
          if (again) throw new Error(again)
          passed.push(at)
        }
        const r = await postHop(ses, at, hopMethod, hopBody, sameOriginHeaders(passed, headers), abort.signal)
        if ('res' in r) {
          res = r.res
          live = r.abort
        } else {
          at = new URL(r.redirect, at).href
          if (!/^https?:/i.test(at)) throw new Error('Invalid URL')
          if (r.status !== 307 && r.status !== 308) {
            hopMethod = 'GET'
            hopBody = undefined
          }
        }
      }
      if (!res) throw new Error('Too many redirects.')
      const answer = res
      const header = (name: string): string | null => [answer.headers[name]].flat()[0] ?? null
      if (answer.statusCode < 200 || answer.statusCode > 299) {
        // an error answer (400 to 599), or a 3xx with nothing to follow (a 304, a redirect without Location): a failed
        // download, as the engine's own download reports one. Its body (an error page) is never read: the request
        // ends here, and the engine is handed a local address with nothing behind it, so the download is created and
        // ends interrupted at once (listed, an id for the extension, no file written), as a GET it fetches itself does
        clearTimeout(timer)
        live?.()
        live = undefined
        ;(answer as unknown as Readable).destroy()
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-ext-download-'))
        const missing = pathToFileURL(path.join(dir, 'none')).href
        return await this.startDownload(ses, missing, { ...want, filename: want.filename ?? postFilename(null, at), shownUrl: url }, () => ses.downloadURL(missing), cleanup)
      }
      const declared = Number(header('content-length') ?? NaN)
      if (Number.isFinite(declared) && declared > limits.bytes) throw new Error('The download is too large.')
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-ext-download-'))
      copy = path.join(dir, 'body')
      let seen = 0
      const counter = new Transform({
        transform(chunk: Buffer, _enc, next) {
          seen += chunk.length
          next(seen > limits.bytes ? new Error('The download is too large.') : null, chunk)
        }
      })
      // streamed to the private copy, never held in memory
      await pipeline(res as unknown as Readable, counter, fs.createWriteStream(copy), { signal: abort.signal })
      clearTimeout(timer)
      const fallback = postFilename(header('content-disposition'), at)
      const fileUrl = pathToFileURL(copy).href
      return await this.startDownload(ses, fileUrl, { ...want, filename: want.filename ?? fallback, shownUrl: url }, () => ses.downloadURL(fileUrl), cleanup)
    } catch (err) {
      clearTimeout(timer)
      live?.()
      ;(res as unknown as Readable | undefined)?.destroy()
      cleanup()
      throw abort.signal.aborted ? new Error('The download timed out.') : err
    }
  }

  /** start one download and resolve with its id once swyr's downloads have taken it */
  private startDownload(ses: Session, url: string, wanted: Omit<RequestedDownload, 'url'> & { firstUrl?: string }, start: () => void, done?: () => void): Promise<number> {
    const { firstUrl, ...want } = wanted
    return new Promise((resolve, reject) => {
      const waiting = this.waitingDownloads.get(ses) ?? []
      this.waitingDownloads.set(ses, waiting)
      const withdraw = requestDownload({ url, session: ses, ...want })
      const entry = {
        url,
        shownUrl: want.shownUrl,
        firstUrl,
        chain: want.chain,
        done,
        refuse: (err: Error) => {
          clearTimeout(timer)
          withdraw()
          done?.()
          reject(err)
        },
        resolve: (id: number) => {
          clearTimeout(timer)
          resolve(id)
        }
      }
      const timer = setTimeout(() => {
        const i = waiting.indexOf(entry)
        if (i >= 0) waiting.splice(i, 1)
        withdraw()
        done?.()
        reject(new Error('The download did not start.'))
      }, 15000)
      waiting.push(entry)
      start()
    })
  }

  /** a downloads.search regular expression over one field, run with a time limit (it comes from the extension) */
  /**
   * the downloads.search regular expressions (filenameRegex, urlRegex, finalUrlRegex) over the records, all in one run
   * with one time limit for the whole search (they come from the extension and run on the main thread)
   */
  private regexFilter(items: Record<string, unknown>[], filters: Array<[string, unknown]>): Record<string, unknown>[] {
    if (!filters.length) return items
    for (const [, source] of filters) {
      if (typeof source !== 'string' || source.length > 2000) throw new Error('Invalid query filter')
      try {
        new RegExp(source)
      } catch {
        throw new Error('Invalid query filter')
      }
    }
    const columns = filters.map(([field, source]) => ({ src: source as string, subjects: items.map((d) => String(d[field] ?? '')) }))
    let hits: unknown
    try {
      hits = vm.runInNewContext('subjects[0].subjects.map((_s, i) => subjects.every((c) => new RegExp(c.src).test(c.subjects[i])))', { subjects: columns }, { timeout: REGEX_SEARCH_MS })
    } catch {
      throw new Error('The regular expression took too long.')
    }
    return items.filter((_d, i) => Array.isArray(hits) && hits[i] === true)
  }

  private searchDownloads(ses: Session, q: unknown): Record<string, unknown>[] {
    const query = isRecord(q) ? q : {}
    let out = [...(this.downloads.get(ses)?.values() ?? [])].map((rec) => this.downloadDetails(rec))
    out = out.filter((d) => downloadMatchesQuery(d, query))
    const regexes: Array<[string, unknown]> = []
    for (const [key, field] of [['filenameRegex', 'filename'], ['urlRegex', 'url'], ['finalUrlRegex', 'finalUrl']]) if (query[key] !== undefined) regexes.push([field, query[key]])
    out = this.regexFilter(out, regexes)
    out = sortDownloads(out, query.orderBy)
    const limit = query.limit === undefined ? 1000 : query.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) throw new Error('Invalid query limit')
    return limit > 0 ? out.slice(0, limit) : out
  }

  // ----- identity

  /**
   * a profile is being deleted: the sign-ins under way in its session end, and no new one starts there. Resolves once
   * their pages are gone (SIGN_IN_GONE_MS at most); undefined when there were none
   */
  endSignIns(ses: Session): Promise<void> | undefined {
    this.deletedSessions.add(ses)
    const flows = [...this.authFlows].filter((f) => f.ses === ses)
    if (!flows.length) return undefined
    const gone = Promise.all(flows.map((f) => f.end('The profile was deleted.')))
    return Promise.race([gone, new Promise((done) => setTimeout(done, SIGN_IN_GONE_MS))]).then(() => undefined)
  }

  /** the pages of the sign-ins under way in a session */
  signInPages(ses: Session): WebContents[] {
    return [...this.authFlows].filter((f) => f.ses === ses).flatMap((f) => (f.page ? [f.page] : []))
  }

  /** whether a page is that of a sign-in whose answer the extension still waits for: the call fails if the page goes */
  signInWaitsOn(page: WebContents): boolean {
    return [...this.authFlows].some((f) => f.page === page && !f.answered)
  }

  /** a profile uses this session again: a deleted one an import put back gets the same Session object */
  allowSignIns(ses: Session): void {
    this.deletedSessions.delete(ses)
  }

  private webAuthFlow(e: ApiEvent, ctx: LibraryContext, details: unknown): Promise<string> {
    if (!isRecord(details) || typeof details.url !== 'string' || !/^https?:\/\//i.test(details.url)) throw new Error('Authorization page could not be loaded.')
    const start = details.url
    // a sign-in page over plain http could be read or changed on the way: https only, except on this machine itself
    // (a sign-in server under development), as other browsers allow
    if (!webAuthStartAllowed(start)) throw new Error('Authorization page could not be loaded: it must use https (plain http only on this machine).')
    // the extension's own redirect origin, exactly
    const ownHost = `${e.extension.id}.chromiumapp.org`
    const isRedirect = (url: string): boolean => {
      try {
        const u = new URL(url)
        return u.protocol === 'https:' && u.host === ownHost && !u.username && !u.password
      } catch {
        return false
      }
    }
    const interactive = details.interactive === true
    const ses = ctx.session
    if (this.deletedSessions.has(ses)) throw new Error('The profile was deleted.')
    // the sign-in runs in a normal window showing the caller's profile, the one used last, never a private one
    const authWindow = lastWindowFor(this.host, ses)
    return new Promise<string>((resolve, reject) => {
      let done = false
      let wc: WebContents | undefined
      let timer: NodeJS.Timeout | undefined
      const flow: AuthFlow = {
        ses,
        extensionId: e.extension.id,
        end: (reason) => {
          finish(reason)
          const page = wc
          return new Promise((gone) => (!page || page.isDestroyed() ? gone() : page.once('destroyed', () => gone())))
        }
      }
      this.authFlows.add(flow)
      const own = (c: WebContents): void => {
        wc = c
        flow.page = c
        c.once('destroyed', () => this.authFlows.delete(flow))
      }
      const finish = (err: string | null, url?: string): void => {
        if (done) return
        done = true
        flow.answered = true
        if (timer) clearTimeout(timer)
        // on a later turn: the redirect is caught inside an event the engine sends while it handles this page's load
        // (the same kind of close as in bug 2540)
        const page = wc
        if (!page) this.authFlows.delete(flow)
        setImmediate(() => {
          if (!page || page.isDestroyed()) return
          if (interactive) this.host.closeTab(page)
          else page.close()
        })
        if (err) reject(new Error(err))
        else resolve(url!)
      }
      const watch = (c: WebContents): void => {
        const check = (ev: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
          if (!isRedirect(ev.url)) return
          // the navigation there is stopped, in a frame of the page too
          ev.preventDefault()
          // the answer is where the page itself is sent: a frame in it may be of another site
          if (ev.isMainFrame) finish(null, ev.url)
        }
        c.on('will-redirect', check)
        c.on('will-navigate', check)
        c.on('will-frame-navigate', check)
        c.once('destroyed', () => finish(interactive ? 'The user did not approve access.' : 'User interaction required.'))
      }
      if (interactive) {
        if (!authWindow) return finish('Authorization page could not be loaded.')
        void this.host.openTab(authWindow, start).then(
          (tab) => {
            if (!tab) return finish('Authorization page could not be loaded.')
            // ended while the tab was opening
            if (done) return void setImmediate(() => !tab.isDestroyed() && this.host.closeTab(tab))
            own(tab)
            if (tab.session !== ses) return finish('Authorization page could not be loaded.')
            watch(tab)
          },
          () => finish('Authorization page could not be loaded.')
        )
        return
      }
      // without interaction: a page nobody sees, which must hand back the redirect on its own
      const hidden = new WebContentsView({ webPreferences: securePrefs({ session: ses }) })
      flow.view = hidden
      own(hidden.webContents)
      wc = hidden.webContents
      watch(wc)
      // a page that wants a window or a sign-in dialog needs interaction: refused, never shown. When the referrer tells
      // that a frame asked, it is refused too and the page goes on.
      const page = wc
      page.setWindowOpenHandler(({ referrer }) => {
        if (!askedByFrame(page, referrer.url)) finish('User interaction required.')
        return { action: 'deny' }
      })
      wc.on('login', (ev, details, _info, callback) => {
        ev.preventDefault()
        callback()
        // a frame or another part of the page gets the refusal of the server or proxy, and the page goes on. isMainFrame is
        // not in Electron's types; without it the question counts as the page's own. (isRequestForNavigation may be
        // changed by authProvider.ts.)
        if ((details as { isMainFrame?: boolean }).isMainFrame !== false) finish('User interaction required.')
      })
      const abortOnLoad = details.abortOnLoadForNonInteractive !== false
      const asked = details.timeoutMsForNonInteractive
      const ms = typeof asked === 'number' && !Number.isNaN(asked) ? asked : 1000
      wc.on('did-finish-load', () => {
        if (abortOnLoad) timer = setTimeout(() => finish('User interaction required.'), Math.min(ms, 1000))
      })
      timer = setTimeout(() => finish('User interaction required.'), Math.min(Math.max(ms, 1000) + 10000, SILENT_SIGN_IN_MAX_MS))
      const notLoaded = (): void => finish('Authorization page could not be loaded.')
      let loads = 0
      wc.on('did-start-navigation', (d) => {
        if (d.isMainFrame && !d.isSameDocument) loads++
      })
      // a page that cannot be loaded ends the sign-in, also one the sign-in page goes on to; a frame's failure does not
      wc.on('did-fail-load', (_ev, code, _desc, _url, isMainFrame) => {
        if (isMainFrame && code !== ERR_ABORTED) notLoaded()
      })
      // this fails as aborted too when the page goes on to another address (the callback, say) before its load is over:
      // the sign-in goes on there. Aborted with no other load begun, no other page is on the way (after a download or an
      // empty answer, say).
      void wc.loadURL(start).catch((err?: { errno?: number }) => {
        if (err?.errno !== ERR_ABORTED || loads < 2) notLoaded()
      })
    })
  }
}
