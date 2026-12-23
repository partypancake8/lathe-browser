// chrome.tabs functions the extensions library does not have: move, highlight and detectLanguage. None needs the "tabs"
// permission (as in Chrome); every tab and window they reach is one of the caller's own profile, never a private
// window's, and what they hand back about a tab goes through TabAccess like every other tabs result.
//  - move: swyr's tab order is the sidebar's (favorites, pinned with their folders, today), the order tabs.query and
//    Tab.index use. A tab keeps its section and folder: the index is clamped to the run of tabs it shares them with
//    (ExtensionApiHost.moveTab). A window id must be the tab's own window; a private window or another profile's
//    window is refused with Chrome's errors, and another window of the same profile with an error saying swyr cannot
//    (a tab's page lives in one window).
//  - highlight: swyr has one highlighted tab per window, the active one, so highlighting activates the first tab named;
//    the others are only checked to exist, never loaded (a sleeping tab stays asleep).
//  - move and highlight take at most MAX_TAB_LIST ids or indices; the caller, and the window or tabs being of its own
//    profile, are checked before any tab is touched.
//  - detectLanguage: what the page declares (its lang attribute, else a content-language meta, else the Content-Language header
//    it came with), as BCP 47, else "und"; read in an isolated world, never on swyr's own pages or other non-web pages.
import type { WebContents } from 'electron'
import { apiHandler, isRecord, type ApiEvent, type LibraryContext, type Router, type TabsInternals } from './common'
import type { ApiWindow, ExtensionApiHost } from './host'
import type { MiscApis, TabAccess } from './misc'

const WINDOW_ID_CURRENT = -2
/** the most tab ids (move) or indices (highlight) one call takes */
export const MAX_TAB_LIST = 200
/** the isolated world detectLanguage reads the page from */
const LANGUAGE_WORLD = 1207

/** the longest language tag taken from a page (RFC 5646 asks for room for 35 characters) */
const MAX_TAG = 35

/** a language tag as a page wrote it, in BCP 47 case (fr-ca -> fr-CA), or 'und' */
export function languageTag(raw: unknown): string {
  if (typeof raw !== 'string') return 'und'
  const first = raw.split(',')[0].trim().replace(/_/g, '-')
  if (first.length > MAX_TAG || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(first)) return 'und'
  return first
    .split('-')
    .map((p, i) => (i === 0 ? p.toLowerCase() : p.length === 2 ? p.toUpperCase() : p.length === 4 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p.toLowerCase()))
    .join('-')
}

// the header shows only in the locale the engine gives a document that names none itself: its computed style
const READ_LANGUAGE = `(() => {
  const lang = document.documentElement ? document.documentElement.getAttribute('lang') || '' : ''
  const meta = [...document.querySelectorAll('meta[http-equiv]')].find((m) => m.httpEquiv.toLowerCase() === 'content-language')
  const own = document.documentElement ? getComputedStyle(document.documentElement).webkitLocale || '' : ''
  return [lang, meta ? meta.content || '' : '', own.replace(/^"|"$/g, '')].map((x) => String(x).slice(0, 200))
})()`

interface Moved {
  wc: WebContents
  w: ApiWindow
  from: number
  to: number
}

export class TabsExtra {
  constructor(
    private readonly host: ExtensionApiHost,
    private readonly misc: MiscApis,
    private readonly access: TabAccess,
    private readonly tabsOf: (ses: Electron.Session) => TabsInternals | undefined
  ) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    apiHandler(r, 'tabs.move', (e, ids, props) => this.move(e, ctx, ids, props))
    apiHandler(r, 'tabs.highlight', (e, info) => this.highlight(e, ctx, info))
    apiHandler(r, 'tabs.detectLanguage', (e, tabId) => this.detectLanguage(e, ctx, tabId))
  }

  /** a tab of this profile by id, in a window of swyr */
  private tab(ctx: LibraryContext, id: unknown): { wc: WebContents; w: ApiWindow } {
    const wc = typeof id === 'number' ? ctx.store.getTabById(id) : undefined
    const w = wc && !wc.isDestroyed() ? this.host.windowOfTab(wc) : undefined
    if (!wc || !w) throw new Error(`No tab with id: ${String(id)}.`)
    return { wc, w }
  }

  /** a window of this profile, not a private one: the caller's current window when none is named */
  private window(e: ApiEvent, ctx: LibraryContext, id: unknown): ApiWindow {
    const want = id === undefined || id === null || id === WINDOW_ID_CURRENT ? this.misc.currentWindowId(e) : id
    const w = typeof want === 'number' ? this.host.windowById(want) : undefined
    if (!w || w.incognito || !this.host.windowShowsProfileOf(w, ctx.session)) throw new Error(`No window with id: ${String(id ?? WINDOW_ID_CURRENT)}.`)
    return w
  }

  private view(e: ApiEvent, ctx: LibraryContext, wc: WebContents): Record<string, unknown> {
    return this.access.view(ctx.session, e.extension, this.misc.details(ctx, wc))
  }

  private move(e: ApiEvent, ctx: LibraryContext, ids: unknown, props: unknown): unknown {
    const list = Array.isArray(ids) ? ids : [ids]
    if (list.length > MAX_TAB_LIST) throw new Error(`Error in invocation of tabs.move: at most ${MAX_TAB_LIST} tab ids at once.`)
    if (!list.length || !list.every((x) => Number.isInteger(x))) throw new Error("Error in invocation of tabs.move: 'tabIds' must be a tab id or a list of tab ids.")
    const tabs = list.map((id) => this.tab(ctx, id))
    let index = this.checkMove(e, ctx, 'tabs.move', tabs, props)
    const moved: Moved[] = []
    for (const { wc, w } of tabs) {
      const r = this.host.moveTab(wc, index)
      if (typeof r === 'string') throw new Error(r)
      moved.push({ wc, w, from: r.from, to: r.to })
      // the next tab goes right after this one
      if (index >= 0) index = r.to + 1
    }
    this.tellMoved(ctx, moved)
    const fresh = tabs.map(({ wc }) => this.view(e, ctx, wc))
    return Array.isArray(ids) ? fresh : fresh[0]
  }

  /**
   * tabGroups.move: the tabs go next to each other, in the order they have now, the first at the index (-1: at the end),
   * each kept in its section and folder; true when one of them has another place than before
   */
  moveTogether(e: ApiEvent, ctx: LibraryContext, wcs: WebContents[], props: unknown): boolean {
    const tabs = wcs.map((wc) => this.tab(ctx, wc.id))
    const index = this.checkMove(e, ctx, 'tabGroups.move', tabs, props)
    const before = tabs.map((t) => ({ ...t, from: this.host.tabIndex(t.wc) })).sort((a, b) => a.from - b.from)
    const put = (wc: WebContents, i: number): void => {
      const r = this.host.moveTab(wc, i)
      if (typeof r === 'string') throw new Error(r)
    }
    // first to the end one after the other, so none of them is counted before the index they go to
    for (const { wc } of before) put(wc, -1)
    if (index >= 0) before.forEach(({ wc }, i) => put(wc, index + i))
    const moved = before.map((t) => ({ ...t, to: this.host.tabIndex(t.wc) })).filter((t) => t.from !== t.to)
    this.tellMoved(ctx, moved)
    return moved.length > 0
  }

  /** the index a move asks for, once nothing stands in its way: a refused move moves no tab */
  private checkMove(e: ApiEvent, ctx: LibraryContext, what: string, tabs: Array<{ wc: WebContents; w: ApiWindow }>, props: unknown): number {
    if (!isRecord(props) || typeof props.index !== 'number' || !Number.isInteger(props.index) || props.index < -1) throw new Error(`Error in invocation of ${what}: 'moveProperties.index' must be an integer of -1 or more.`)
    if (props.windowId !== undefined && props.windowId !== null) {
      const want = props.windowId === WINDOW_ID_CURRENT ? this.misc.currentWindowId(e) : props.windowId
      const target = typeof want === 'number' ? this.host.windowById(want) : undefined
      if (!target) throw new Error(`No window with id: ${String(props.windowId)}.`)
      if (target.incognito) throw new Error('Tabs can only be moved to and from normal windows.')
      if (!this.host.windowShowsProfileOf(target, ctx.session)) throw new Error('Tabs can only be moved between windows in the same profile.')
      if (tabs.some((t) => t.w.id !== target.id)) throw new Error('Tabs cannot be moved to another window in lathe: a tab stays in the window it was opened in.')
    }
    const stuck = tabs.find((t) => this.host.tabIndex(t.wc) < 0)
    if (stuck) throw new Error(`Tab ${stuck.wc.id} cannot be moved: it is inside a split view or a closed folder.`)
    return props.index
  }

  private tellMoved(ctx: LibraryContext, moved: Moved[]): void {
    for (const { wc, w, from, to } of moved) if (from !== to) ctx.router.broadcastEvent('tabs.onMoved', wc.id, { windowId: w.id, fromIndex: from, toIndex: to })
    // the library keeps each tab's details (index included) until something changes them: every tab of the profile is
    // read again, so tabs.get and the events after this see the new order
    const lib = this.tabsOf(ctx.session)
    for (const wc of ctx.store.tabs) if (!wc.isDestroyed()) lib?.onUpdated(wc.id)
  }

  private async highlight(e: ApiEvent, ctx: LibraryContext, info: unknown): Promise<unknown> {
    if (!isRecord(info)) throw new Error("Error in invocation of tabs.highlight: 'highlightInfo' is required.")
    const indices = Array.isArray(info.tabs) ? info.tabs : [info.tabs]
    if (indices.length > MAX_TAB_LIST) throw new Error(`Error in invocation of tabs.highlight: at most ${MAX_TAB_LIST} tab indices at once.`)
    if (!indices.length || !indices.every((x) => Number.isInteger(x))) throw new Error("Error in invocation of tabs.highlight: 'highlightInfo.tabs' must be a tab index or a list of them.")
    // the window first: one of the caller's own profile, never a private one, before any tab of it is looked at
    const w = this.window(e, ctx, info.windowId)
    // every index must name a tab; only the first is shown (and so loaded): the others are selected in Chrome, which
    // swyr does not have, so a sleeping tab among them stays asleep
    for (const i of indices as number[]) if (!this.host.hasTabAt(w, i)) throw new Error(`No tab at index: ${i}.`)
    const first = this.host.tabAt(w, (indices as number[])[0])
    if (!first || first.session !== ctx.session) throw new Error(`No tab at index: ${String(indices[0])}.`)
    this.host.activateTab(first)
    // swyr highlights one tab per window, the active one
    ctx.router.broadcastEvent('tabs.onHighlighted', { windowId: w.id, tabIds: [first.id] })
    const get = (ctx.router as Router & { handlers?: Map<string, { callback: (ev: ApiEvent, ...a: unknown[]) => unknown }> }).handlers?.get('windows.get')
    const win = get ? await get.callback(e, w.id, { populate: true }) : undefined
    return isRecord(win) ? win : { id: w.id, focused: false, incognito: false, type: 'normal', state: 'normal', alwaysOnTop: false }
  }

  private async detectLanguage(e: ApiEvent, ctx: LibraryContext, tabId: unknown): Promise<string> {
    let wc: WebContents | undefined
    if (tabId === undefined || tabId === null) {
      const w = this.window(e, ctx, undefined)
      wc = w.activeContents()
      if (!wc || wc.session !== ctx.session) throw new Error('No active tab in the current window.')
    } else wc = this.tab(ctx, tabId).wc
    const url = wc.getURL()
    if (!/^(https?|file):/i.test(url)) return 'und'
    const read = wc.executeJavaScriptInIsolatedWorld(LANGUAGE_WORLD, [{ code: READ_LANGUAGE }]) as Promise<unknown>
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000))
    const got = await Promise.race([read.catch(() => null), timeout])
    return (Array.isArray(got) ? got : []).map(languageTag).find((tag) => tag !== 'und') ?? 'und'
  }
}
