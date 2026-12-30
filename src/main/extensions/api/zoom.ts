// tabs.getZoom, setZoom, getZoomSettings, setZoomSettings and onZoomChange on swyr's own page zoom (the level the
// View menu's Zoom In, Zoom Out and Actual Size change, shown in the toolbar). Electron's built-in versions of the
// first four misread the factor (setZoom(1.44) zoomed the page to 500%) and never fired onZoomChange. A zoom factor is
// 1.2 to the power of the zoom level, as in Chrome; zoom is per site (scope "per-origin", mode "automatic"), which is
// how swyr's zoom works. Like Chrome, the zoom calls need no permission but never reach swyr's own pages, other browser
// pages or another extension's pages. onZoomChange goes to every extension listening, for setZoom and for swyr's own
// zoom commands alike.
import type { Session, WebContents } from 'electron'
import { apiHandler, isRecord, type ApiEvent, type LibraryContext } from './common'
import type { ExtensionApiHost } from './host'
import { lastWindowFor } from './lastWindow'
import { extensionMayReachPage } from './patterns'

const MIN_FACTOR = 0.25
const MAX_FACTOR = 5
const ZOOM_SETTINGS = { mode: 'automatic', scope: 'per-origin', defaultZoomFactor: 1 }

export const zoomFactorOf = (level: number): number => Math.round(Math.pow(1.2, level) * 1e6) / 1e6
export const zoomLevelOf = (factor: number): number => Math.log(factor) / Math.log(1.2)

export class ZoomApi {
  /** the zoom level each tab had when last looked at, to tell onZoomChange what changed */
  private readonly levels = new WeakMap<WebContents, number>()
  private readonly contexts = new Map<Session, LibraryContext>()

  constructor(private readonly host: ExtensionApiHost) {}

  install(ctx: LibraryContext): void {
    this.contexts.set(ctx.session, ctx)
    const r = ctx.router
    apiHandler(r, 'tabs.getZoom', (e, tabId) => zoomFactorOf(this.reachable(e, this.tab(e, ctx, tabId)).getZoomLevel()))
    apiHandler(r, 'tabs.setZoom', (e, a, b) => this.setZoom(e, ctx, b === undefined || b === null ? undefined : a, b === undefined || b === null ? a : b))
    apiHandler(r, 'tabs.getZoomSettings', (e, tabId) => {
      this.reachable(e, this.tab(e, ctx, tabId))
      return { ...ZOOM_SETTINGS }
    })
    apiHandler(r, 'tabs.setZoomSettings', (e, a, b) => {
      const settings = isRecord(b) ? b : a
      this.tab(e, ctx, isRecord(a) ? undefined : a)
      if (!isRecord(settings)) throw new Error('Invalid zoom settings.')
      if (settings.mode !== undefined && settings.mode !== 'automatic') throw new Error(`Zoom mode "${String(settings.mode)}" is not supported in lathe.`)
      if (settings.scope !== undefined && settings.scope !== 'per-origin') throw new Error(`Zoom scope "${String(settings.scope)}" is not supported in lathe.`)
      return undefined
    })
  }

  /** the tab a call names, or the active tab of the extension's last used window */
  private tab(_e: ApiEvent, ctx: LibraryContext, tabId: unknown): WebContents {
    if (tabId === undefined || tabId === null) {
      const wc = lastWindowFor(this.host, ctx.session)?.activeContents()
      if (!wc || wc.isDestroyed() || wc.session !== ctx.session) throw new Error('No active tab.')
      return wc
    }
    const wc = typeof tabId === 'number' ? ctx.store.getTabById(tabId) : undefined
    if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${String(tabId)}.`)
    return wc
  }

  /** the tab, if the extension may reach its page (never swyr's own pages, other browser pages or another extension's) */
  private reachable(e: ApiEvent, wc: WebContents): WebContents {
    const url = wc.getURL()
    if (!extensionMayReachPage(url, e.extension.id)) throw new Error(`Cannot access contents of url "${url}". Extension manifest must request permission to access this host.`)
    return wc
  }

  private setZoom(e: ApiEvent, ctx: LibraryContext, tabId: unknown, factor: unknown): undefined {
    const wc = this.tab(e, ctx, tabId)
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0) throw new Error('Invalid zoom factor.')
    if (factor !== 0 && (factor < MIN_FACTOR || factor > MAX_FACTOR)) throw new Error('Zoom value is out of range.')
    this.reachable(e, wc)
    this.sync(ctx.session)
    const level = factor === 0 ? 0 : zoomLevelOf(factor)
    wc.setZoomLevel(level)
    this.host.zoomChanged()
    this.sync(ctx.session)
    return undefined
  }

  /**
   * look at every tab's zoom level and tell the extensions about each change since the last look (zoom is per site,
   * so one change can move several tabs); a tab seen for the first time is only remembered
   */
  sync(ses?: Session): void {
    for (const [s, ctx] of this.contexts) {
      if (ses && s !== ses) continue
      for (const wc of ctx.store.tabs) {
        if (wc.isDestroyed()) continue
        const now = wc.getZoomLevel()
        const before = this.levels.get(wc)
        this.levels.set(wc, now)
        if (before === undefined || Math.abs(before - now) < 1e-9) continue
        ctx.router.broadcastEvent('tabs.onZoomChange', { tabId: wc.id, oldZoomFactor: zoomFactorOf(before), newZoomFactor: zoomFactorOf(now), zoomSettings: { mode: 'automatic', scope: 'per-origin' } })
      }
    }
  }
}
