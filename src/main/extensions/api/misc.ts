// The rest of the extension API gaps: tabs.query with Chrome's match patterns and window filters, tabs fields swyr
// knows (index, pinned, groupId), tabs.captureVisibleTab and tabs.discard, contextMenus.update, notifications that
// never show in test runs, downloads on top of swyr's downloads, and identity.launchWebAuthFlow in a swyr tab.
// A tab's url, pendingUrl, title and favIconUrl reach an extension only with the "tabs" permission, a host
// permission for the page or an activeTab grant on it, as in Chrome (TabAccess in index.ts); tabs.query by url or
// title matches only tabs the extension may read, so it cannot probe for the others either.
import { Notification, WebContentsView, type DownloadItem, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { securePrefs } from '../../security/Hardening'
import type { ActiveTabGrants } from './activeTab'
import { apiError, apiHandler, hostPermissions, isRecord, type ApiEvent, type LibraryContext, type TabsInternals } from './common'
import type { ExtensionApiHost } from './host'
import { matchesPattern, mayDebugUrl, safeDownloadHeaders, titleMatches } from './patterns'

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
  last: Record<string, unknown>
}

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

export class MiscApis {
  readonly state: MiscState = { notifications: [] }
  private readonly notes = new Map<string, NotificationRecord>()
  private readonly downloads = new Map<Session, Map<number, DownloadRecord>>()
  private readonly waitingDownloads = new Map<Session, Array<{ url: string; resolve: (id: number) => void }>>()
  /** extension id -> badge text colour per tab id ('all' for every tab) */
  private readonly badgeTextColors = new Map<string, Map<number | 'all', number[]>>()

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly tabsOf: (ses: Session) => TabsInternals | undefined,
    private readonly access: TabAccess,
    private readonly menusOf: (ses: Session) => Map<string, Map<string | number, Record<string, unknown>>> | undefined,
    private readonly activeTab: ActiveTabGrants
  ) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    apiHandler(r, 'tabs.query', (e, info) => this.query(e, ctx, info))
    apiHandler(r, 'tabs.captureVisibleTab', (e, windowId, options) => this.capture(e, ctx, windowId, options))
    apiHandler(r, 'tabs.discard', (e, tabId) => this.discard(e, ctx, tabId))
    apiHandler(r, 'contextMenus.update', (e, id, props) => this.menuUpdate(e, ctx, id, props), 'contextMenus')
    apiHandler(r, 'notifications.create', (e, a, b) => this.notify(e, ctx, a, b), 'notifications')
    apiHandler(r, 'notifications.update', (e, id, opts) => this.notifyUpdate(e, id, opts), 'notifications')
    apiHandler(r, 'notifications.clear', (e, id) => this.notifyClear(e, ctx, id), 'notifications')
    apiHandler(r, 'notifications.getAll', (e) => Object.fromEntries([...this.notes.values()].filter((n) => n.extensionId === e.extension.id).map((n) => [n.id, true])), 'notifications')
    apiHandler(r, 'notifications.getPermissionLevel', () => 'granted', 'notifications')
    this.installDownloads(ctx)
    apiHandler(r, 'identity.launchWebAuthFlow', (e, details) => this.webAuthFlow(e, ctx, details), 'identity')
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
    apiHandler(r, 'action.swyrSetBadgeTextColor', (e, details) => this.setBadgeTextColor(e, details))
    apiHandler(r, 'action.swyrGetBadgeTextColor', (e, details) => this.getBadgeTextColor(e, details))
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      this.badgeTextColors.delete(ext.id)
      for (const [key, n] of [...this.notes]) {
        if (n.extensionId !== ext.id) continue
        n.native?.close()
        this.notes.delete(key)
      }
    })
  }

  // ----- action badge text colour

  private setBadgeTextColor(e: ApiEvent, details: unknown): undefined {
    if (!isRecord(details)) throw new Error('Invalid badge text color.')
    const color = details.color === null ? null : badgeColorOf(details.color)
    if (color === undefined) throw new Error('The color specification could not be parsed.')
    const own = this.badgeTextColors.get(e.extension.id) ?? new Map<number | 'all', number[]>()
    this.badgeTextColors.set(e.extension.id, own)
    const key = typeof details.tabId === 'number' ? details.tabId : 'all'
    if (color === null) own.delete(key)
    else own.set(key, color)
    return undefined
  }

  private getBadgeTextColor(e: ApiEvent, details: unknown): number[] {
    const own = this.badgeTextColors.get(e.extension.id)
    const tabId = isRecord(details) && typeof details.tabId === 'number' ? details.tabId : undefined
    return [...((tabId !== undefined ? own?.get(tabId) : undefined) ?? own?.get('all') ?? [255, 255, 255, 255])]
  }

  // ----- tabs

  /** the window a call counts as "current": the caller's own window for a page in a tab or side panel, else the focused one */
  currentWindowId(e: ApiEvent): number | undefined {
    const wc = e.type === 'frame' ? (e.sender as unknown as WebContents) : undefined
    if (wc && typeof wc.getURL === 'function' && !wc.isDestroyed()) {
      const own = this.host.windowOfTab(wc)
      if (own) return own.id
      for (const w of this.host.windows()) if (w.win.contentView.children.some((v) => (v as WebContentsView).webContents === wc)) return w.id
    }
    return this.host.focusedWindow()?.id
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
      title: wc.getTitle(),
      url: wc.getURL(),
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
    const current = this.currentWindowId(e)
    const focused = this.host.focusedWindow()?.id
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
    const w = windowId !== undefined && windowId !== WINDOW_ID_CURRENT ? this.host.windowById(windowId) : this.host.windowById(this.currentWindowId(e) ?? -1)
    if (!w) throw new Error(`No window with id: ${windowId ?? WINDOW_ID_CURRENT}.`)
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
    this.notes.get(key)?.native?.close()
    const rec: NotificationRecord = { extensionId: e.extension.id, id, options: opts }
    this.notes.set(key, rec)
    if (this.host.test) {
      // test runs never put a notification on screen
      this.state.notifications.push({ extensionId: e.extension.id, id, title: opts.title, message: opts.message })
      return id
    }
    if (Notification.isSupported()) {
      const n = new Notification({ title: opts.title, body: opts.message, silent: opts.silent === true })
      n.on('click', () => ctx.router.sendEvent(e.extension.id, 'notifications.onClicked', id))
      n.once('close', () => {
        if (this.notes.get(key) !== rec) return
        this.notes.delete(key)
        ctx.router.sendEvent(e.extension.id, 'notifications.onClosed', id, true)
      })
      rec.native = n
      n.show()
    }
    return id
  }

  private notifyUpdate(e: ApiEvent, id: unknown, opts: unknown): boolean {
    const rec = this.notes.get(`${e.extension.id}:${String(id)}`)
    if (!rec || !isRecord(opts)) return false
    rec.options = { ...rec.options, ...opts }
    return true
  }

  private notifyClear(e: ApiEvent, ctx: LibraryContext, id: unknown): boolean {
    const key = `${e.extension.id}:${String(id)}`
    const rec = this.notes.get(key)
    if (!rec) return false
    this.notes.delete(key)
    rec.native?.close()
    ctx.router.sendEvent(e.extension.id, 'notifications.onClosed', String(id), false)
    return true
  }

  // ----- downloads: every download of the profile session, as Chrome's downloads API lists them

  private installDownloads(ctx: LibraryContext): void {
    const ses = ctx.session
    const list = new Map<number, DownloadRecord>()
    this.downloads.set(ses, list)
    const r = ctx.router
    const P = 'downloads'
    ses.on('will-download', (_e, item) => {
      const rec: DownloadRecord = { id: nextDownloadId++, item, startTime: new Date().toISOString(), last: {} }
      list.set(rec.id, rec)
      rec.last = this.downloadDetails(rec)
      r.broadcastEvent('downloads.onCreated', rec.last)
      const waiting = this.waitingDownloads.get(ses)
      const i = waiting?.findIndex((w) => w.url === item.getURL() || w.url === item.getURLChain()[0]) ?? -1
      if (waiting && i >= 0) waiting.splice(i, 1)[0].resolve(rec.id)
      const changed = (): void => {
        const now = this.downloadDetails(rec)
        const delta: Record<string, unknown> = { id: rec.id }
        let any = false
        for (const k of ['state', 'paused', 'filename', 'error', 'totalBytes', 'fileSize', 'exists', 'endTime', 'canResume', 'mime', 'finalUrl']) {
          if (JSON.stringify(now[k]) !== JSON.stringify(rec.last[k])) {
            delta[k] = { previous: rec.last[k], current: now[k] }
            any = true
          }
        }
        rec.last = now
        if (any) r.broadcastEvent('downloads.onChanged', delta)
      }
      item.on('updated', changed)
      item.once('done', changed)
    })
    apiHandler(r, 'downloads.download', (_e, opts) => this.download(ses, opts), P)
    apiHandler(r, 'downloads.search', (_e, q) => this.searchDownloads(ses, q), P)
    apiHandler(r, 'downloads.cancel', (_e, id) => void this.downloadItem(ses, id).cancel(), P)
    apiHandler(r, 'downloads.pause', (_e, id) => void this.downloadItem(ses, id).pause(), P)
    apiHandler(r, 'downloads.resume', (_e, id) => void this.downloadItem(ses, id).resume(), P)
    apiHandler(r, 'downloads.erase', (_e, q) => {
      const ids = this.searchDownloads(ses, q).map((d) => d.id as number)
      for (const id of ids) list.delete(id)
      if (ids.length) for (const id of ids) r.broadcastEvent('downloads.onErased', id)
      return ids
    }, P)
    apiHandler(r, 'downloads.removeFile', async (_e, id) => {
      const item = this.downloadItem(ses, id)
      if (item.getState() !== 'completed') throw new Error('Download must be complete')
      await fs.promises.unlink(item.getSavePath()).catch(() => undefined)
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

  private downloadItem(ses: Session, id: unknown): DownloadItem {
    const rec = typeof id === 'number' ? this.downloads.get(ses)?.get(id) : undefined
    if (!rec) throw new Error('Invalid download id ' + String(id))
    return rec.item
  }

  private downloadDetails(rec: DownloadRecord): Record<string, unknown> {
    const it = rec.item
    const st = it.getState()
    const state = st === 'completed' ? 'complete' : st === 'progressing' ? 'in_progress' : 'interrupted'
    const savePath = it.getSavePath()
    return {
      id: rec.id,
      url: it.getURLChain()[0] ?? it.getURL(),
      finalUrl: it.getURL(),
      referrer: '',
      filename: savePath,
      incognito: false,
      danger: 'safe',
      mime: it.getMimeType(),
      startTime: rec.startTime,
      ...(st === 'completed' || st === 'cancelled' || st === 'interrupted' ? { endTime: new Date().toISOString() } : {}),
      state,
      paused: it.isPaused(),
      canResume: it.canResume(),
      ...(st === 'cancelled' ? { error: 'USER_CANCELED' } : st === 'interrupted' ? { error: 'NETWORK_FAILED' } : {}),
      bytesReceived: it.getReceivedBytes(),
      totalBytes: it.getTotalBytes() || -1,
      fileSize: st === 'completed' ? it.getTotalBytes() || it.getReceivedBytes() : -1,
      exists: st === 'completed' && Boolean(savePath) && fs.existsSync(savePath)
    }
  }

  private download(ses: Session, opts: unknown): Promise<number> {
    if (!isRecord(opts) || typeof opts.url !== 'string') throw new Error('Invalid URL')
    const url = opts.url
    if (!/^(https?|data|blob):/i.test(url)) throw new Error('Invalid URL')
    if (typeof opts.filename === 'string' && (path.isAbsolute(opts.filename) || opts.filename.split(/[/\\]/).includes('..'))) throw new Error('Invalid filename')
    return new Promise((resolve, reject) => {
      const waiting = this.waitingDownloads.get(ses) ?? []
      this.waitingDownloads.set(ses, waiting)
      const entry = { url, resolve: (id: number) => (clearTimeout(timer), resolve(id)) }
      const timer = setTimeout(() => {
        const i = waiting.indexOf(entry)
        if (i >= 0) waiting.splice(i, 1)
        reject(new Error('The download did not start.'))
      }, 15000)
      waiting.push(entry)
      // forbidden and credential headers (Cookie, Authorization, Host, Origin, Referer...) are dropped
      const headers = safeDownloadHeaders(opts.headers)
      ses.downloadURL(url, headers ? { headers } : undefined)
    })
  }

  private searchDownloads(ses: Session, q: unknown): Record<string, unknown>[] {
    const query = isRecord(q) ? q : {}
    let out = [...(this.downloads.get(ses)?.values() ?? [])].map((rec) => this.downloadDetails(rec))
    for (const k of ['id', 'url', 'finalUrl', 'filename', 'state', 'paused', 'mime', 'exists', 'danger']) {
      if (query[k] !== undefined) out = out.filter((d) => d[k] === query[k])
    }
    if (typeof query.query === 'object' && Array.isArray(query.query)) {
      const terms = (query.query as unknown[]).filter((t): t is string => typeof t === 'string')
      out = out.filter((d) => terms.every((t) => (t.startsWith('-') ? !`${d.url} ${d.filename}`.includes(t.slice(1)) : `${d.url} ${d.filename}`.includes(t))))
    }
    const order = Array.isArray(query.orderBy) ? (query.orderBy as string[]) : ['-startTime']
    for (const key of [...order].reverse()) {
      const desc = key.startsWith('-')
      const k = desc ? key.slice(1) : key
      out.sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : String(a[k]) > String(b[k]) ? 1 : 0) * (desc ? -1 : 1))
    }
    if (typeof query.limit === 'number' && query.limit > 0) out = out.slice(0, query.limit)
    return out
  }

  // ----- identity

  private webAuthFlow(e: ApiEvent, ctx: LibraryContext, details: unknown): Promise<string> {
    if (!isRecord(details) || typeof details.url !== 'string' || !/^https?:\/\//i.test(details.url)) throw new Error('Authorization page could not be loaded.')
    const start = details.url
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
    // the sign-in runs in a normal window showing the caller's profile (the one in front if it does), never a private one
    const focused = this.host.focusedWindow()
    const authWindow = [focused, ...this.host.windows()].find((w) => w && !w.closed && !w.incognito && this.host.windowShowsProfileOf(w, ses))
    return new Promise<string>((resolve, reject) => {
      let done = false
      let wc: WebContents | undefined
      let timer: NodeJS.Timeout | undefined
      const finish = (err: string | null, url?: string): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        if (wc && !wc.isDestroyed()) {
          if (interactive) this.host.closeTab(wc)
          else wc.close()
        }
        if (err) reject(new Error(err))
        else resolve(url!)
      }
      const watch = (c: WebContents): void => {
        const check = (ev: { url: string; preventDefault(): void }): void => {
          if (!isRedirect(ev.url)) return
          ev.preventDefault()
          finish(null, ev.url)
        }
        c.on('will-redirect', check)
        c.on('will-navigate', check)
        c.on('will-frame-navigate', (ev) => {
          if (ev.isMainFrame) check(ev)
        })
        c.once('destroyed', () => finish(interactive ? 'The user did not approve access.' : 'User interaction required.'))
      }
      if (interactive) {
        if (!authWindow) return finish('Authorization page could not be loaded.')
        void this.host.openTab(authWindow, start).then(
          (tab) => {
            if (!tab) return finish('Authorization page could not be loaded.')
            wc = tab
            if (tab.session !== ses) return finish('Authorization page could not be loaded.')
            watch(tab)
          },
          () => finish('Authorization page could not be loaded.')
        )
        return
      }
      // without interaction: a page nobody sees, which must hand back the redirect on its own
      const hidden = new WebContentsView({ webPreferences: securePrefs({ session: ses }) })
      wc = hidden.webContents
      watch(wc)
      // a page that wants a window or a sign-in dialog needs interaction: refused, never shown
      wc.setWindowOpenHandler(() => {
        finish('User interaction required.')
        return { action: 'deny' }
      })
      wc.on('login', (ev, _details, _info, callback) => {
        ev.preventDefault()
        callback()
        finish('User interaction required.')
      })
      const abortOnLoad = details.abortOnLoadForNonInteractive !== false
      const ms = typeof details.timeoutMsForNonInteractive === 'number' ? details.timeoutMsForNonInteractive : 1000
      wc.on('did-finish-load', () => {
        if (abortOnLoad) timer = setTimeout(() => finish('User interaction required.'), Math.min(ms, 1000))
      })
      timer = setTimeout(() => finish('User interaction required.'), Math.max(ms, 1000) + 10000)
      void wc.loadURL(start).catch(() => finish('Authorization page could not be loaded.'))
    })
  }
}
