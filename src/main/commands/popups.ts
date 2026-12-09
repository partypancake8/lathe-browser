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
import type { Commands } from './Commands'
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
      popupContents.add(wc)
      const view = new WebContentsView({ webContents: wc })
      view.setBackgroundColor('#ffffff')
      if (w.closed) return wc
      const s = core.store.state
      const opener = s.items.find((i) => i.id === openerItemId)
      const space = w.space()
      const item = makeItem(s, {
        url,
        section: 'today',
        profileId: opener?.profileId ?? space.profileId,
        spaceId: w.blank ? space.id : (opener?.section === 'today' && opener.spaceId ? opener.spaceId : space.id),
        title: ''
      })
      if (w.blank) item.blankWindow = w.id
      core.store.update((st) => st.items.push(item))
      w.tabs.adopt(item, view)
      extensionsService()?.tabAdded(wc, w.win)
      if (item.spaceId && item.spaceId !== w.activeSpaceId) w.activeSpaceId = item.spaceId
      w.activate(item.id)
      return wc
    }
  }
}

// ----- the pop-up blocker's toast: open a blocked pop-up once, or always allow pop-ups on the site

interface Blocked {
  url: string
  /** the page that asked, for the URL policy check when it is opened after all */
  openerUrl: string
  /** the site the pop-ups are allowed on: the top page's origin, as in Chrome */
  origin: string
  windowId: number
  session: Session
}

const blocked = new Map<string, Blocked>()
let blockedSeq = 0
const BLOCKED_KEPT = 20

/** whether the site of the page in wc may open pop-ups without a click first (Site Settings, Pop-ups: Allow) */
export function popupsAllowed(core: Core, wc: WebContents): boolean {
  const origin = originOf(wc.getURL())
  return Boolean(origin) && decisions(core, origin, wc.session).popups === 'allow'
}

/** a pop-up the blocker stopped: remember it and show the toast that can still open it */
export function popupBlocked(w: SwyrWindow, wc: WebContents, url: string): void {
  const openerUrl = wc.getURL()
  const origin = originOf(openerUrl)
  let host = ''
  try {
    host = new URL(openerUrl).host
  } catch {
    /* no host: the toast still offers to open it */
  }
  const id = `p${++blockedSeq}`
  blocked.set(id, { url, openerUrl, origin, windowId: w.id, session: wc.session })
  for (const key of blocked.keys()) if (blocked.size > BLOCKED_KEPT) blocked.delete(key)
  // pop-ups can be allowed for web sites only (not for a file:// page)
  w.toast('Pop-up blocked', { id, host: /^https?:/.test(origin) ? host : '' })
}

function takeBlocked(p: Record<string, unknown>): Blocked | null {
  const id = typeof p.id === 'string' ? p.id : ''
  const b = blocked.get(id)
  if (!b) return null
  blocked.delete(id)
  // the same check as when the page asked: web pages open web pages only, never swyr://, files or script URLs
  return webContentMayOpen(b.url, b.openerUrl) ? b : null
}

export function registerPopupCommands(c: Commands): void {
  c.register('popup.openBlocked', async ({ core, w }, p) => {
    const b = takeBlocked(p)
    const target = b ? (core.windows.find((x) => x.id === b.windowId && !x.closed) ?? w) : null
    if (!b || !target) return false
    if (target.overlayState?.kind === 'toast') target.closeOverlay(false)
    return core.commands.run('tab.new', { url: b.url }, target)
  })

  c.register('popup.allowSite', async ({ core, w }, p) => {
    const b = takeBlocked(p)
    const target = b ? (core.windows.find((x) => x.id === b.windowId && !x.closed) ?? w) : null
    if (!b || !target || !/^https?:/.test(b.origin)) return false
    setDecision(core, b.origin, 'popups', 'allow', b.session)
    if (target.overlayState?.kind === 'toast') target.closeOverlay(false)
    return core.commands.run('tab.new', { url: b.url }, target)
  })
}
