// window.open and target=_blank from a page: the new page opens as a swyr tab, but on the web contents Chromium
// made for it, so the opener keeps its handle (window.open returns a window it can postMessage to and close, the
// way sign-in popups work) and the popup can close itself. Before this every such request was turned into a plain
// new tab and window.open returned null.
import { WebContentsView, type Session, type WebContents } from 'electron'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { makeItem } from './builtins'
import { preloadPath } from '../views/ShellView'
import { securePrefs } from '../security/Hardening'
import { extensionsService } from '../extensions/Extensions'
import type { Item } from '@shared/types'
import { WrongProfile, type Commands } from './Commands'
import { webContentMayOpen } from '../security/urlPolicy'
import { decisions, originOf, setDecision } from '../sitesettings/SiteSettings'

/** contents swyr opened as popups: the only pages that may close themselves (window.close) and their tab with them */
export const popupContents = new WeakSet<WebContents>()

/** the window.open answer that opens `url` as a new foreground tab of w, next to the opener's tab */
export function popupTab(core: Core, w: SwyrWindow, openerItemId: string, url: string): Electron.WindowOpenHandlerResponse {
  return {
    action: 'allow',
    // the tab outlives the page that opened it (a closed or unloaded opener tab must not take the popup with it)
    outlivesOpener: true,
    overrideBrowserWindowOptions: { show: false, webPreferences: securePrefs({ preload: preloadPath('page'), scrollBounce: true }) },
    createWindow: (options): WebContents => {
      // Electron passes the contents it made for the popup in the options (missing from its typings)
      const wc = (options as { webContents?: WebContents }).webContents as WebContents
      // the window closed between the page's request and now: the popup has no tab to live in, so it closes at once
      // (nothing is made for it, and no hidden page keeps running)
      if (w.closed || w.win.isDestroyed()) {
        setImmediate(() => {
          if (!wc.isDestroyed()) wc.close()
        })
        return wc
      }
      popupContents.add(wc)
      const view = new WebContentsView({ webContents: wc })
      view.setBackgroundColor('#ffffff')
      const s = core.store.state
      const opener = s.items.find((i) => i.id === openerItemId)
      const space = w.space()
      let item: Item
      try {
        item = makeItem(s, {
          url,
          section: 'today',
          profileId: opener?.profileId ?? space.profileId,
          spaceId: w.blank ? space.id : (opener?.section === 'today' && opener.spaceId ? opener.spaceId : space.id),
          title: ''
        })
      } catch (err) {
        if (!(err instanceof WrongProfile)) throw err
        w.toast(err.message)
        setImmediate(() => {
          if (!wc.isDestroyed()) wc.close()
        })
        return wc
      }
      if (w.blank) item.blankWindow = w.id
      else if (w.key) item.windowKey = w.key
      core.store.update((st) => st.items.push(item))
      w.tabs.adopt(item, view)
      extensionsService()?.tabAdded(wc, w.win)
      if (item.spaceId && item.spaceId !== w.activeSpaceId) w.activeSpaceId = item.spaceId
      w.activate(item.id)
      return wc
    }
  }
}

// ----- blocked pop-ups: an indicator in the toolbar (never over the page) and a menu under it that names each one
//
// The page decides when a pop-up is blocked, so nothing it causes may put a clickable control where the person is
// about to click, or change what a control on screen does just before a click. So: each tab keeps its own blocked
// pop-ups (a tab several windows have loaded has a page, and so a list, in each of them), and the toolbar shows
// them only while that tab is the one in front; a tab in the background puts nothing on screen. They queue (newest
// last, a few at most) instead of replacing each other, so the first one stays what it was. The menu opens only
// from the toolbar indicator, and for a moment after it opens, or after what it lists changes, its items do nothing
// (checked here, not only in the menu). Ids stay in main and the shell: a page never sees them.

interface Blocked {
  id: string
  url: string
  /** the page that asked, for the URL policy check when it is opened after all */
  openerUrl: string
}

interface TabBlocked {
  list: Blocked[]
  /** the site the pop-ups can be allowed on: the tab's committed top page's origin, as in Chrome */
  origin: string
  session: Session
  /** when the list last changed */
  changedAt: number
}

interface WindowBlocked {
  byTab: Map<string, TabBlocked>
  /** when each tab's menu was last opened */
  menuOpenedAt: Map<string, number>
}

/** per window: a pinned tab or a favorite has a page of its own in each window */
const byWindow = new WeakMap<SwyrWindow, WindowBlocked>()
function blockedIn(w: SwyrWindow): WindowBlocked {
  let own = byWindow.get(w)
  if (!own) byWindow.set(w, (own = { byTab: new Map(), menuOpenedAt: new Map() }))
  return own
}
let blockedSeq = 0
/** how many blocked pop-ups a tab's page in one window keeps; later ones are not listed (the first ones keep their place) */
export const BLOCKED_KEPT = 5
/** how long the menu's items ignore clicks after it opens or its list changes */
export const MENU_ARM_MS = 600

/** whether the site of the page in wc may open pop-ups without a click first (Site Settings, Pop-ups: Allow) */
export function popupsAllowed(core: Core, wc: WebContents): boolean {
  const origin = originOf(wc.getURL())
  return Boolean(origin) && decisions(core, origin, wc.session).popups === 'allow'
}

const webOrigin = (origin: string): boolean => /^https?:/.test(origin)

function hostOfOrigin(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return ''
  }
}

/** copy a tab's blocked pop-ups into its runtime, which the shell and overlay receive */
function publish(w: SwyrWindow, itemId: string): void {
  const rt = w.tabs.runtime.get(itemId)
  const tb = blockedIn(w).byTab.get(itemId)
  if (rt) {
    if (tb?.list.length) {
      rt.blockedPopups = tb.list.map((b) => ({ id: b.id, url: b.url }))
      rt.popupSite = webOrigin(tb.origin) ? hostOfOrigin(tb.origin) : ''
      rt.popupSiteAllowed = webOrigin(tb.origin) && decisions(w.core, tb.origin, tb.session).popups === 'allow'
    } else {
      delete rt.blockedPopups
      delete rt.popupSite
      delete rt.popupSiteAllowed
    }
  }
  if (!tb?.list.length && w.overlayState?.kind === 'popupMenu' && w.overlayState.itemId === itemId) w.closeOverlay(false)
  w.core.scheduleBroadcast()
}

/** a pop-up the blocker stopped in w's page of tab itemId: remember it for that page (shown only while the tab is in front) */
export function popupBlocked(w: SwyrWindow, itemId: string, wc: WebContents, url: string): void {
  // only web addresses are offered (a blank window, which a page fills in by script, has nothing to open)
  if (!/^https?:/i.test(url)) return
  const openerUrl = wc.getURL()
  const origin = originOf(openerUrl)
  const { byTab } = blockedIn(w)
  let tb = byTab.get(itemId)
  if (!tb || tb.origin !== origin || tb.session !== wc.session) {
    tb = { list: [], origin, session: wc.session, changedAt: 0 }
    byTab.set(itemId, tb)
  }
  // the same address again, or a full list: nothing changes (the listed ones keep their place and target)
  if (tb.list.length >= BLOCKED_KEPT || tb.list.some((b) => b.url === url)) return
  tb.list.push({ id: `p${++blockedSeq}`, url, openerUrl })
  tb.changedAt = Date.now()
  publish(w, itemId)
}

/** forget the blocked pop-ups of w's page of a tab: the tab closed, the page went away, or it moved to another site */
export function clearBlocked(w: SwyrWindow, itemId: string): void {
  const { byTab, menuOpenedAt } = blockedIn(w)
  menuOpenedAt.delete(itemId)
  if (!byTab.delete(itemId)) return
  publish(w, itemId)
}

/** the same, for a window that is going away: nothing is redrawn */
export function forgetBlocked(w: SwyrWindow): void {
  byWindow.delete(w)
}

/** the top page of the tab in w committed a navigation to url: blocked pop-ups of another site go */
export function blockedOnNavigate(w: SwyrWindow, itemId: string, url: string): void {
  const tb = blockedIn(w).byTab.get(itemId)
  if (tb && originOf(url) !== tb.origin) clearBlocked(w, itemId)
}

/**
 * the tab whose menu may act now: the menu is open for the tab in front, the tab's page is still on the site the
 * pop-ups were blocked on, and the menu has been open, unchanged, long enough for the click to be meant for it
 */
function actionable(w: SwyrWindow | undefined): { w: SwyrWindow; itemId: string; tb: TabBlocked } | null {
  if (!w || w.overlayState?.kind !== 'popupMenu') return null
  const itemId = w.overlayState.itemId
  if (itemId !== w.focusedItemId()) return null
  const { byTab, menuOpenedAt } = blockedIn(w)
  const tb = byTab.get(itemId)
  const wc = w.tabs.get(itemId)?.webContents
  if (!tb || !wc || wc.isDestroyed() || originOf(wc.getURL()) !== tb.origin) return null
  const since = Math.max(tb.changedAt, menuOpenedAt.get(itemId) ?? Infinity)
  if (Date.now() - since < MENU_ARM_MS) return null
  return { w, itemId, tb }
}

export function registerPopupCommands(c: Commands): void {
  // the toolbar indicator: opens (or closes) the menu of the tab in front, when it has blocked pop-ups
  c.register('popup.menu', ({ w }, p) => {
    if (!w) return false
    const itemId = w.focusedItemId()
    const open = typeof p.show === 'boolean' ? p.show : !(w.overlayState?.kind === 'popupMenu' && w.overlayState.itemId === itemId)
    if (!open || !itemId || !blockedIn(w).byTab.get(itemId)?.list.length) {
      if (w.overlayState?.kind === 'popupMenu') w.closeOverlay()
      return false
    }
    blockedIn(w).menuOpenedAt.set(itemId, Date.now())
    publish(w, itemId)
    w.openOverlay({ kind: 'popupMenu', itemId })
    return true
  })

  // Open pop-up to <host>: opens that one blocked pop-up once, through the same URL policy as when the page asked
  c.register('popup.openBlocked', async ({ core, w }, p) => {
    const a = actionable(w)
    const id = typeof p.id === 'string' ? p.id : ''
    const b = a?.tb.list.find((x) => x.id === id)
    if (!a || !b) return false
    a.tb.list = a.tb.list.filter((x) => x !== b)
    a.tb.changedAt = Date.now()
    if (!a.tb.list.length) blockedIn(a.w).byTab.delete(a.itemId)
    publish(a.w, a.itemId)
    // web pages open web pages only, never swyr://, files or script URLs
    if (!webContentMayOpen(b.url, b.openerUrl)) return false
    return core.commands.run('tab.new', { url: b.url }, a.w)
  })

  // Always allow pop-ups on <site>: stores Pop-ups: Allow for the tab's top site; the listed ones stay to open
  c.register('popup.allowSite', ({ core, w }) => {
    const a = actionable(w)
    if (!a || !webOrigin(a.tb.origin)) return false
    setDecision(core, a.tb.origin, 'popups', 'allow', a.tb.session)
    a.tb.changedAt = Date.now()
    publish(a.w, a.itemId)
    return true
  })
}
