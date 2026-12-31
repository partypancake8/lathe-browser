// One lazily created WebContentsView per loaded tab, with a warm cache of the 8 most recent (pages typed in since they
// last loaded are extra); background tabs are unloaded after a while out of sight or under memory pressure, and come
// back with their history when selected.
import { app, WebContentsView, type DownloadItem, type Session, type WebContents } from 'electron'
import type { Item, Rect, TabRuntime } from '@shared/types'
import { makePageView } from './SparePage'
import { historyAt, withoutPicked, type TabHistory, type TabPage } from '../state/tabHistories'
import { dropTime, seedTimes, timedEntries, type TimedEntry } from './entryTimes'
import { hasShownPage, shownUrl } from './spareMark'
import { privateIcon, profileSession } from '../profiles/Profiles'
import { isInternalUrl } from '../protocol/Protocol'
import { hostOf } from '@shared/url'
import { extensionsService } from '../extensions/Extensions'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { panesInFront } from '../commands/split'
import { flushBeforeGoing, isDocumentPage, unsavedDocumentPages } from '../commands/documents'
import { isUnreadablePage } from '../documents/DocumentStore'
import { PAGE_UNRESPONSIVE, committedInTab, errorAddressOf, errorPageNavigation, failedAddress, failedUrlOf, isErrorPageUrl, sameAddress, showErrorPage, triedAddressOf } from '../errorpage/ErrorPage'
import { appQuitting } from '../util/QuitGuard'
import { runStep } from '../util/errorLog'
import { isDocumentPage as isDocumentAddress, isNoteMailLink, webContentMayOpen } from '../security/urlPolicy'
import { makeItem } from '../commands/builtins'
import { WrongProfile } from '../commands/Commands'
import { placeholderTitle } from './lazyTitle'
import { activatingInputAt, inputAt, popupMayAsk, takeLimiterPass, takePopupGesture } from '../security/UserGesture'
import { noteRefused, refusedForNow, watchEngineActivation } from '../security/PopupEngine'
import { blockedOnNavigate, clearBlocked, forgetBlocked, popupBlocked, popupContents, popupTab, popupsAllowed } from '../commands/popups'
import { addressWaits, closeUnlessVetoed, firstLoadStopped, noteFirstLoad, noteHung, pageBeingAsked, startLoad, startNavigation, takeClosedHung, takeMainLoad, watchFirstCommit } from '../dialogs/PageDialogs'
import { httpsFirstAgain, httpsFirstFailed, httpsFirstLoadUrl, httpsFirstRestore } from '../network/HttpsFirst'
import { certificateExceptionFor } from '../security/CertErrors'

export const WARM_CACHE = 8
/**
 * a tab navigation that turns into a download never commits: each tab's page says here what then happens to its tab
 * (see wire), from one will-download listener per session
 */
const onDownload = new WeakMap<WebContents, (dl: DownloadItem) => void>()
const downloadSessions = new WeakSet<Session>()
function watchDownloads(wc: WebContents): void {
  const ses = wc.session
  if (downloadSessions.has(ses)) return
  downloadSessions.add(ses)
  ses.on('will-download', (_e, dl, source) => {
    if (source && !source.isDestroyed()) onDownload.get(source)?.(dl)
  })
}

/** an address as the engine puts it in a request: parsed, without its #part */
function requestedForm(url: string): string {
  try {
    const u = new URL(url)
    u.hash = ''
    return u.href
  } catch {
    return url
  }
}

/** swyr's own page whose renderer died is reloaded by itself at most once in this long */
export const INTERNAL_REVIVE_MS = 10000

/** test runs may shrink the warm cache (SWYR_WARM_TABS) to stay under a machine's renderer process limit */
const WARM_LIMIT = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_WARM_TABS) > 0 ? Math.floor(Number(process.env.SWYR_WARM_TABS)) : WARM_CACHE
export const TAB_RADIUS = 10

const positive = (v: string | undefined): number | undefined => (Number(v) > 0 ? Number(v) : undefined)
const TEST = process.env.SWYR_TEST === '1'
/**
 * a background tab is unloaded after this long out of sight (SWYR_TAB_UNLOAD_MINUTES, default 30; test runs may set
 * SWYR_TAB_UNLOAD_MS), and background tabs are unloaded oldest first while the app uses more than UNLOAD_RSS_MB
 */
export const UNLOAD_AFTER_MS = (TEST ? positive(process.env.SWYR_TAB_UNLOAD_MS) : undefined) ?? (positive(process.env.SWYR_TAB_UNLOAD_MINUTES) ?? 30) * 60000
export const UNLOAD_RSS_MB = (TEST ? positive(process.env.SWYR_TAB_UNLOAD_RSS_MB) : undefined) ?? 4096
const UNLOAD_TICK_MS = Math.min(60000, Math.max(250, Math.round(UNLOAD_AFTER_MS / 4)))
/** how long an unload waits for the page's beforeunload handlers */
const UNLOAD_WAIT_MS = 3000
/** a page whose unload timed out and that closes within this long after counts as unloaded */
const LATE_UNLOAD_MS = 60_000
/** not a net error: the page's renderer kept crashing, so the tab shows the error page with Reload (swyr's own code) */
const PAGE_CRASHED = 2
/** the net error of a load that ended without a reason */
const ERR_FAILED = -2
/** the largest inline (data:) favicon a tab keeps, as Import lathe Data allows; a bigger one is not used */
const MAX_FAVICON_DATA = 200_000
/** the longest favicon address a tab keeps */
const MAX_FAVICON_URL = 8192

/**
 * what tells a page without an address host (file:, data:, about:blank) from another one: its address without the
 * #part, and for a file: page without the query too, which the page itself can change (pushState) and leaves the file
 */
export function hostlessPage(url: string): string {
  const page = url.split('#')[0]
  return page.startsWith('file:') ? page.split('?')[0] : page
}

/**
 * whether a frame holds something a reload would lose, run in every frame of the page: a beforeunload handler that
 * asks to stay (however it was added: the handlers are asked with a beforeunload event made for the purpose, since
 * Chromium only lets a page that was clicked in hold up a real unload), edited form fields, a focused editor
 */
const UNSAVED_WORK = `(() => {
  try {
    if (typeof window.onbeforeunload === 'function') return true
    const ask = document.createEvent('BeforeUnloadEvent')
    ask.initEvent('beforeunload', false, true)
    window.dispatchEvent(ask)
    if (ask.defaultPrevented || (ask.returnValue !== '' && ask.returnValue != null && ask.returnValue !== true)) return true
    const a = document.activeElement
    if (a && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName))) return true
    for (const e of document.querySelectorAll('input, textarea, select')) {
      if (e.tagName === 'SELECT') { if ([...e.options].some((o) => o.selected !== o.defaultSelected)) return true }
      else if (e.type === 'checkbox' || e.type === 'radio') { if (e.checked !== e.defaultChecked) return true }
      else if (e.type !== 'hidden' && e.value !== e.defaultValue) return true
    }
    return false
  } catch (err) {
    return true
  }
})()`

/**
 * keys that do not count as typing: moving about, modifiers, function and media keys. Some can change text all the same:
 * in a code editor Tab indents, and Alt with an arrow key can move a line (BUGS.md row 2798)
 */
const QUIET_KEY = /^(Escape|Tab|Shift|Control|Alt|Meta|AltGraph|CapsLock|NumLock|ScrollLock|Fn|FnLock|Hyper|Super|Symbol|SymbolLock|OS|Arrow\w+|Home|End|PageUp|PageDown|ContextMenu|Help|PrintScreen|Pause|F\d+|Audio\w+|Media\w+|Brightness\w+|LaunchApp\w+)$/

/**
 * whether a key going down can change text in a page. With Cmd: paste, cut, undo, bold, italic, underline and the
 * deleting keys; with Ctrl: the text system's editing keys (Ctrl+D, H, K, O, T, Y) and the deleting ones. An unknown
 * key counts (an input method composing). It tells nothing of where the key goes: Space that scrolls a page counts too.
 */
export function editsText(input: Pick<Electron.Input, 'type' | 'key' | 'code' | 'meta' | 'control'>): boolean {
  if (input.type !== 'keyDown' && input.type !== 'rawKeyDown') return false
  if (QUIET_KEY.test(input.key)) return false
  if (!input.meta && !input.control) return true
  if (/^(Backspace|Delete)$/.test(input.key)) return true
  // the letter by the layout or by its place, for a layout with other letters
  const is = (letters: string): boolean => new RegExp(`^[${letters}]$`, 'i').test(input.key) || new RegExp(`^Key[${letters}]$`, 'i').test(input.code)
  return input.meta ? is('vxzbiu') : is('dhkoty')
}

/** how soon after a click or key press in a note its mail link may go to the mail app, as on a canvas (ipc.ts) */
const LINK_INPUT_MS = 2000
/** the input (its time) each note page last spent on a mail link: one click or key press opens one */
const mailInputUsed = new WeakMap<WebContents, number>()

/** pages the person typed in since their top document last loaded, as the main process saw the input (wireTyping) */
const typedIn = new WeakSet<WebContents>()
/** a character this soon after a key went down belongs to that key */
const SAME_KEY_MS = 1000

interface SavedHistory {
  entries: TimedEntry[]
  index: number
}

/** the URL row's Not secure mark: the page in front was loaded past a certificate error the person passed */
function markCert(r: TabRuntime, wc: WebContents): void {
  if (!wc.isDestroyed() && certificateExceptionFor(wc.session, wc.getURL())) r.certException = true
  else delete r.certException
}

/** whether contents the engine made have an opener; when that cannot be read they count as having one */
function hasOpener(guest: WebContents): boolean {
  try {
    return guest.opener !== null
  } catch {
    return true
  }
}

export class TabViews {
  readonly views = new Map<string, WebContentsView>()
  readonly runtime = new Map<string, TabRuntime>()
  /** note and canvas pages whose tab is gone and that save their last edit before they close, with the tab's id (see destroy) */
  readonly leaving = new Map<WebContents, { id: string; view: WebContentsView }>()
  /** loaded ids, most recent first */
  mru: string[] = []
  private attached: string[] = []
  /** the page in full screen, shown without rounded corners */
  private square: string | null = null
  /** the tab last reported to the extensions host as selected (the focused pane of a split) */
  private selected: string | null = null
  /** recent automatic reloads per tab after a renderer crash */
  private readonly revived = new Map<string, number[]>()
  /** swyr's own pages waiting for their next automatic reload after a crash (at most one per INTERNAL_REVIVE_MS) */
  private readonly reviveLater = new Map<string, NodeJS.Timeout>()
  /** tabs whose first page load has finished (or failed); the warm cache unloads these first */
  private readonly settled = new Set<string>()
  /** when each loaded tab left the screen (tabs on screen have no entry) */
  private readonly hiddenSince = new Map<string, number>()
  /** navigation history (with scroll positions and form state) of tabs whose view was unloaded, restored on load */
  private readonly saved = new Map<string, SavedHistory>()
  private readonly unloading = new Set<string>()
  /** when a tab last refused to be unloaded (unsaved work, a beforeunload handler that asked to stay) */
  private readonly refused = new Map<string, number>()
  private readonly unloadTimer: NodeJS.Timeout

  constructor(private readonly w: SwyrWindow) {
    this.unloadTimer = setInterval(() => this.unloadIdle(), UNLOAD_TICK_MS)
    this.unloadTimer.unref()
  }

  get(id: string | null | undefined): WebContentsView | undefined {
    return id ? this.views.get(id) : undefined
  }

  idOf(wc: WebContents): string | undefined {
    for (const [id, v] of this.views) if (v.webContents === wc) return id
    return this.leaving.get(wc)?.id
  }

  /** visible tab ids in z-order */
  /** the Not secure mark of every tab, again (a certificate exception was turned off) */
  refreshCertMarks(): void {
    for (const [id, r] of this.runtime) {
      const wc = this.views.get(id)?.webContents
      if (wc) markCert(r, wc)
    }
  }

  /**
   * the icon each loaded page here named last, the host it came from and the address of the page then (null: none since
   * the page came to that host)
   */
  readonly icons = new Map<string, { icon: string | null; host: string; url: string }>()

  visible(): string[] {
    return [...this.attached]
  }

  /**
   * the address swyr sent each page here to, until a page commits in it or the load ends: this window's own, while the
   * item's address can be of another window's page (SwyrWindow.asShown)
   */
  private readonly sent = new Map<string, string>()

  /** this window's page of a tab is sent to an address, which the tab lists from now on */
  sentTo(id: string, url: string): void {
    if (this.views.has(id)) this.sent.set(id, url)
  }

  /** this window's page of a tab stays where it is */
  staysAt(id: string): void {
    this.sent.delete(id)
  }

  /** the address this window's page of a tab is on its way to, or the one it was sent to when it has shown none */
  sentAddress(id: string): string | undefined {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed()) return undefined
    return !hasShownPage(wc) || wc.isLoadingMainFrame() || wc.isCrashed() || addressWaits(wc) ? this.sent.get(id) : undefined
  }

  ensure(item: Item): WebContentsView {
    const existing = this.views.get(item.id)
    if (existing) {
      this.touch(item.id)
      return existing
    }
    const core = this.w.core
    const profile = core.store.state.profiles.find((p) => p.id === item.profileId) ?? core.store.state.profiles[0]
    const ses = profileSession(profile)
    // a page made ahead saves the start of a renderer process; a tab coming back with its history needs a page that
    // never loaded anything (the engine restores a history into no other), and a blob: address loads in no page made ahead
    const view = (this.saved.has(item.id) || this.keptHistory(item) || this.seeded || item.url.startsWith('blob:') ? null : core.spare.take(ses)) ?? makePageView(ses)
    view.setBackgroundColor('#ffffff')
    view.setBorderRadius(TAB_RADIUS)
    core.notePage(this.w, item.id)
    this.views.set(item.id, view)
    this.runtime.set(item.id, { loading: true, canGoBack: false, canGoForward: false, zoom: 0 })
    this.wire(item.id, view)
    extensionsService()?.tabAdded(view.webContents, this.w.win) // round 2c
    this.load(item, view.webContents)
    if (!this.attached.includes(item.id)) this.hiddenSince.set(item.id, Date.now())
    this.touch(item.id)
    return view
  }

  /**
   * take over a live view (a popup's contents, see popupTab) as the view of `item`;
   * the previous owner must have removed its listeners already
   */
  adopt(item: Item, view: WebContentsView): WebContentsView {
    const existing = this.views.get(item.id)
    if (existing) return existing
    view.setBorderRadius(TAB_RADIUS)
    this.w.core.notePage(this.w, item.id)
    this.views.set(item.id, view)
    const wc = view.webContents
    this.runtime.set(item.id, {
      loading: wc.isLoadingMainFrame(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      zoom: wc.getZoomLevel()
    })
    this.wire(item.id, view)
    // a view that already finished loading elsewhere sends no further load events
    if (!wc.isLoading()) this.settled.add(item.id)
    if (!this.attached.includes(item.id)) this.hiddenSince.set(item.id, Date.now())
    this.touch(item.id)
    return view
  }

  /**
   * a tab behind the one in front, on the contents the engine made for a page of the tab `openerId`: the page's own request
   * goes on in them, as the page's (a load main starts would count as the person's). Whether they were taken over
   */
  private keepBehind(openerId: string, url: string, guest: WebContents): boolean {
    const w = this.w
    const s = w.core.store.state
    const opener = s.items.find((i) => i.id === openerId)
    const space = w.space()
    let item: Item
    try {
      item = makeItem(s, {
        url,
        section: 'today',
        profileId: opener?.profileId ?? space.profileId,
        spaceId: !w.blank && opener?.section === 'today' && opener.spaceId ? opener.spaceId : space.id,
        title: ''
      })
    } catch (err) {
      if (!(err instanceof WrongProfile)) throw err
      w.toast(err.message)
      return false
    }
    if (w.blank) item.blankWindow = w.id
    else if (w.key) item.windowKey = w.key
    const view = new WebContentsView({ webContents: guest })
    view.setBackgroundColor('#ffffff')
    w.core.store.update((st) => st.items.push(item))
    this.adopt(item, view)
    extensionsService()?.tabAdded(guest, w.win)
    w.core.scheduleBroadcast()
    return true
  }

  /**
   * an unloaded tab comes back with its history, scroll position and form state, and one from before a restart with the
   * addresses this window's page of it had (keptHistory); any other tab loads its URL
   */
  private load(item: Item, wc: WebContents): void {
    const url = item.url || 'swyr://newtab'
    this.sentTo(item.id, url)
    // its https try had failed: tried again the same way, so that a failure brings the notice again
    if (item.triedHttps === url) httpsFirstAgain(wc, url)
    const seed = this.seeded && this.seeded.url === url && Date.now() - this.seeded.at < 5000 ? this.seeded.history : undefined
    this.seeded = null
    const saved = this.saved.get(item.id) ?? seed ?? this.keptHistory(item)
    this.saved.delete(item.id)
    if (saved && saved.entries[saved.index]?.url === url) {
      // an http entry the request path cannot upgrade yet is restored at its https address (HTTPS-first)
      const history = wc.navigationHistory
      const entries = httpsFirstRestore(wc, saved.entries, saved.index)
      const again = (): void => history.goToIndex(history.getActiveIndex())
      noteFirstLoad(wc, entries[saved.index].url, undefined, again)
      seedTimes(wc, entries, saved.index)
      history.restore({ entries, index: saved.index }).catch((err?: { errno?: number }) => {
        // a restore that failed on its own falls back to the tab's URL; one aborted because the tab was sent
        // somewhere else meanwhile (tab.navigate right after selecting it) must not take the tab back
        const now = this.w.core.store.state.items.find((i) => i.id === item.id)
        if (wc.isDestroyed() || !now || (this.sent.get(item.id) ?? this.w.asShown(now).url) !== url) return
        if (!/^(https?|file):/i.test(url)) return startLoad(wc, httpsFirstLoadUrl(wc, url), false)
        // it loads after all, or the person stopped it: it stays as it is
        if (wc.isLoading() || firstLoadStopped(wc)) return
        // no load failed, the engine did not take the history: the address alone
        if (err?.errno === undefined) return startLoad(wc, httpsFirstLoadUrl(wc, url), false)
        // any other error of a load brings the error page (did-fail-load)
        if (err.errno !== ERR_FAILED) return
        // the engine dropped the load without a word (the first tab of a profile, as its session is made): the same
        // entry again, as a new load would put the page in the history twice
        noteFirstLoad(wc, entries[saved.index].url, undefined, again)
        startNavigation(wc, again, false)
      })
      return
    }
    startLoad(wc, httpsFirstLoadUrl(wc, url), false)
  }

  /** a loaded tab's history, or the history kept for it while unloaded */
  historyOf(id: string): SavedHistory | undefined {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) {
      const item = this.w.core.store.state.items.find((i) => i.id === id)
      return this.saved.get(id) ?? (item && this.keptHistory(item))
    }
    if (!hasShownPage(wc)) return undefined
    try {
      const { entries, index } = timedEntries(wc)
      return entries.length && index >= 0 && index < entries.length ? { entries, index } : undefined
    } catch {
      return undefined
    }
  }

  /**
   * the Back and Forward pages the store has for this window's page of a tab, for the address the tab has now: only this
   * window's own, never what another window's page of a pinned tab had. None in a private or a blank window
   */
  private keptHistory(item: Item): SavedHistory | undefined {
    const kept = this.w.key ? this.w.core.store.historyOf(item.id, this.w.key) : undefined
    return kept && item.url ? historyAt(kept, item.url, item.title) : undefined
  }

  /**
   * hand the store the Back and Forward pages of this window's page of a tab, for the next launch: an error page counts
   * as the address it stands for. Never of a private window, nor of a blank one, which does not come back
   */
  noteHistory(id: string): void {
    const { core, key } = this.w
    const item = core.store.state.items.find((i) => i.id === id)
    const wc = this.views.get(id)?.webContents
    if (!item || !key || !wc || wc.isDestroyed() || !wc.session.isPersistent() || !hasShownPage(wc)) return
    // a tab that went to another window's own list: that window's page of it counts
    if (item.section === 'today' && item.windowKey !== undefined && item.windowKey !== key) return
    const history = wc.isCrashed() ? undefined : this.historyOf(id)
    if (!history) return
    const entries = history.entries.map((e) => {
      const failed = errorAddressOf(e.url)
      return { url: failed ?? e.url, title: failed === null ? e.title : '', at: e.at }
    })
    core.store.noteHistory(id, key, { entries, index: history.index })
  }

  /** the address of the entry a tab's live page is at (of a failed page, the one that failed), which the engine keeps */
  shownAddress(id: string): string | undefined {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed()) return undefined
    try {
      const url = wc.navigationHistory.getEntryAtIndex(wc.navigationHistory.getActiveIndex())?.url
      return url && (errorAddressOf(url) ?? url)
    } catch {
      return undefined
    }
  }

  /** history was cleared: the pages `goes` picks leave the Back and Forward pages of these tabs; what a live page shows stays */
  clearHistory(ids: ReadonlySet<string>, goes: (page: TabPage) => boolean): void {
    const gone = (e: TabPage): boolean => [...new Set([errorAddressOf(e.url) ?? e.url, failedUrlOf(e.url) ?? e.url])].some((url) => goes({ ...e, url }))
    for (const [id, h] of [...this.saved]) {
      if (!ids.has(id)) continue
      // (a page still closing for its unload counts as live)
      const left = withoutPicked(h, gone, this.shownAddress(id) !== undefined)
      if (left) this.saved.set(id, left)
      else this.saved.delete(id)
    }
    for (const [id, v] of this.views) {
      const wc = v.webContents
      if (!ids.has(id) || wc.isDestroyed()) continue
      try {
        const h = wc.navigationHistory
        const { entries } = timedEntries(wc)
        // (the engine takes any entry out but the one shown)
        for (let i = entries.length - 1; i >= 0; i--) if (i !== h.getActiveIndex() && gone(entries[i]) && h.removeEntryAtIndex(i)) dropTime(wc, i)
        const r = this.runtime.get(id)
        if (r) Object.assign(r, { canGoBack: h.canGoBack(), canGoForward: h.canGoForward() })
      } catch {
        /* the page is going */
      }
      this.noteHistory(id)
    }
    this.w.core.scheduleBroadcast()
  }

  /**
   * a tab from the archive is in this window again: its page comes back with the Back and Forward pages it had when it was
   * closed. Those of a blank window's own tab are in no file: they wait here, as an unloaded tab's do. A folder restored
   * from a blank window goes to a space's Pinned list: its tabs' pages go to the window Core.homeKey names
   */
  reopenWith(item: Item, history: TabHistory): void {
    if (item.blankWindow !== undefined) return void this.saved.set(item.id, historyAt(history, item.url, item.title))
    const key = item.windowKey ?? this.w.core.homeKey(this.w)
    if (key) this.w.core.store.noteHistory(item.id, key, history)
  }

  /** the next tab this window loads at `url` starts with this history (Duplicate); used once, within a few seconds */
  seedHistory(url: string, history: SavedHistory): void {
    this.seeded = { url, history, at: Date.now() }
  }
  private seeded: { url: string; history: SavedHistory; at: number } | null = null

  private saveHistory(id: string): void {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed() || !hasShownPage(wc)) return
    try {
      const { entries, index } = timedEntries(wc)
      if (entries.length && index >= 0 && index < entries.length) this.saved.set(id, { entries, index })
    } catch {
      /* the tab reloads its URL instead */
    }
  }

  /**
   * whether a loaded background tab may be unloaded: never the tab on screen, a pane of any split, a tab playing
   * media or in picture-in-picture, a pinned tab or favorite, swyr's own pages, a page that is still loading, a tab
   * whose own side panel is open (it closes with the page, and what was typed in it goes), or a tab with the page of an
   * extension's sign-in under way (the sign-in fails when its page goes)
   */
  private mayUnload(id: string): boolean {
    const v = this.views.get(id)
    if (!v || v.webContents.isDestroyed() || this.attached.includes(id) || this.unloading.has(id)) return false
    // a tab that refused is asked again no sooner than a full unload period later, by the timer or under memory pressure
    if (Date.now() - (this.refused.get(id) ?? -Infinity) < UNLOAD_AFTER_MS) return false
    if (id === this.w.activeItemId || this.protectedIds().has(id) || this.w.media.pip.has(id)) return false
    const s = this.w.core.store.state
    const item = s.items.find((i) => i.id === id)
    if (!item || item.section !== 'today') return false
    if (s.items.some((i) => i.panes?.itemIds.includes(id))) return false
    const wc = v.webContents
    if (wc.isLoading() || isInternalUrl(wc.getURL()) || isInternalUrl(item.url || '')) return false
    const apis = extensionsService()?.apis
    return !apis?.sidePanels.openForTab(wc.id) && !apis?.misc.signInWaitsOn(wc)
  }

  /** unload tabs out of sight for UNLOAD_AFTER_MS, and the oldest one while the app is over UNLOAD_RSS_MB */
  private unloadIdle(): void {
    if (this.w.closed || appQuitting()) return
    const now = Date.now()
    const candidates = [...this.hiddenSince.entries()]
      .filter(([id]) => this.mayUnload(id))
      .sort((a, b) => a[1] - b[1])
      .map(([id]) => id)
    if (!candidates.length) return
    const idle = candidates.filter((id) => now - (this.hiddenSince.get(id) ?? now) >= UNLOAD_AFTER_MS)
    for (const id of idle) void this.unload(id)
    const rest = candidates.filter((id) => !idle.includes(id))
    if (rest.length) {
      const mb = app.getAppMetrics().reduce((a, m) => a + m.memory.workingSetSize, 0) / 1024
      if (mb > UNLOAD_RSS_MB) void this.unload(rest[0])
    }
  }

  /**
   * unload a background tab: its view goes, its sidebar row, title, favicon, URL and history stay, and it loads
   * again in place when it is selected. A page with unsaved work, or whose beforeunload handler objects, stays.
   */
  async unload(id: string): Promise<boolean> {
    const v = this.views.get(id)
    if (!v || !this.mayUnload(id)) return false
    const wc = v.webContents
    const refuse = (): false => {
      this.refused.set(id, Date.now())
      return false
    }
    this.unloading.add(id)
    try {
      const unsaved = await this.unsavedWork(wc)
      this.unloading.delete(id)
      if (unsaved || this.views.get(id) !== v || !this.mayUnload(id)) return refuse()
      this.unloading.add(id)
      this.saveHistory(id)
      // the page's real beforeunload handlers run too, and any of them asking to stay keeps the page
      if (await this.closeForMemory(wc)) return true
      if (!this.lateUnloads.has(wc)) this.saved.delete(id)
      return refuse()
    } finally {
      this.unloading.delete(id)
    }
  }

  /**
   * whether a tab's loaded page holds unsaved work (an edited form, a focused editor, a beforeunload handler that asks
   * to stay), asked without unloading anything; a tab with no page, a dead one or one of swyr's own pages holds none
   */
  async unsavedWorkOf(id: string): Promise<boolean> {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed() || isInternalUrl(wc.getURL())) return false
    return this.unsavedWork(wc)
  }

  /**
   * pages whose unload timed out (closeUnlessVetoed): if one closes after all within LATE_UNLOAD_MS, it was unloaded,
   * so a tab selected meanwhile loads again in place instead of being left with no page
   */
  private readonly lateUnloads = new WeakMap<WebContents, number>()

  /**
   * closeUnlessVetoed for an unload; a page that neither closed nor objected in time may still close later, and that
   * close is the unload's, not the tab's. Told by the page's objection, not by the time that passed: a timer can end
   * a millisecond short of its time by the clock.
   */
  private async closeForMemory(wc: WebContents): Promise<boolean> {
    // a note or canvas that asks which version to keep stays, as a page that objects does
    if (isDocumentPage(wc) && (await unsavedDocumentPages([wc])).length) return false
    if (wc.isDestroyed()) return true
    let objected = false
    const onObjects = (): void => {
      objected = true
    }
    wc.once('will-prevent-unload', onObjects)
    const closed = await closeUnlessVetoed(wc, UNLOAD_WAIT_MS)
    if (wc.isDestroyed()) return closed
    wc.off('will-prevent-unload', onObjects)
    if (!closed && !objected) this.noteLateUnload(wc)
    return closed
  }

  private noteLateUnload(wc: WebContents): void {
    this.lateUnloads.set(wc, Date.now())
    // a page that objects after all has ended that unload: a close that comes later (window.close()) is its own
    wc.once('will-prevent-unload', () => this.lateUnloads.delete(wc))
  }

  private unloadedLate(wc: WebContents): boolean {
    const at = this.lateUnloads.get(wc)
    return at !== undefined && Date.now() - at < LATE_UNLOAD_MS
  }

  /** ask every frame of a page whether it holds unsaved work; a frame that cannot answer counts as holding some */
  private async unsavedWork(wc: WebContents): Promise<boolean> {
    let frames: Electron.WebFrameMain[]
    try {
      frames = wc.mainFrame.framesInSubtree
    } catch {
      return true
    }
    const gone = (f: Electron.WebFrameMain): boolean => {
      try {
        return f.isDestroyed() || f.detached
      } catch {
        return true
      }
    }
    const answers = await Promise.all(
      frames.map((f) =>
        Promise.race([
          // a frame that was removed meanwhile holds nothing; any other failure is taken as unsaved work
          f.executeJavaScript(UNSAVED_WORK).then((r) => r !== false, () => !gone(f)),
          new Promise<boolean>((r) => setTimeout(() => r(true), 2000))
        ])
      )
    )
    return answers.some(Boolean)
  }

  /**
   * bookkeeping for a view whose contents closed on their own: its view and runtime go (the item stays);
   * reloadIfShown: an unloaded tab that was selected while it was closing loads again in place
   */
  private forget(id: string, v: WebContentsView, reloadIfShown: boolean): void {
    if (this.views.get(id) !== v) return
    const wasAttached = this.attached.includes(id)
    if (wasAttached) {
      if (!this.w.win.isDestroyed()) this.w.win.contentView.removeChildView(v)
      this.attached = this.attached.filter((x) => x !== id)
    }
    this.views.delete(id)
    clearBlocked(this.w, id)
    this.runtime.delete(id)
    this.revived.delete(id)
    clearTimeout(this.reviveLater.get(id))
    this.reviveLater.delete(id)
    this.settled.delete(id)
    this.icons.delete(id)
    this.sent.delete(id)
    this.w.shownAt.delete(id)
    this.hiddenSince.delete(id)
    this.refused.delete(id)
    this.mru = this.mru.filter((x) => x !== id)
    this.w.media.forget(id)
    // a page that closed itself in full screen: the window gets its layout back
    if (this.w.fullPage() === id) this.w.layout()
    try {
      extensionsService()?.tabRemoved(v.webContents)
    } catch {
      /* the extensions host already let go of it */
    }
    // selected again while it was closing: it loads again in place
    if (wasAttached && reloadIfShown) {
      const item = this.w.core.store.state.items.find((i) => i.id === id)
      if (item) this.ensure(item)
      this.w.layout()
    }
    this.w.core.scheduleBroadcast()
  }

  /** ids that must stay loaded besides the attached ones (panes being shown, playing media) */
  private protectedIds(): Set<string> {
    const out = new Set<string>()
    const s = this.w.core.store.state
    const active = s.items.find((i) => i.id === this.w.activeItemId)
    if (active?.panes) for (const id of active.panes.itemIds) out.add(id)
    for (const id of this.views.keys()) if (this.w.media.protects(id)) out.add(id)
    return out
  }

  private touch(id: string): void {
    this.mru = [id, ...this.mru.filter((x) => x !== id)]
    this.trim(id)
  }

  /**
   * unload the least recent tabs past the warm limit. A tab still on its first load is unloaded only when the hard
   * cap (WARM_CACHE) leaves no other choice, so tabs opened in a quick burst get to finish loading and keep their
   * titles; one that is unloaded anyway is named after its address until it loads (see destroy). A page noted in typedIn
   * is extra: it is not unloaded here and does not count, so noted pages make no other tab go. A tab whose own side
   * panel is open, or that has the page of an extension's sign-in under way, counts but stays (the panel closes with the
   * page, and the sign-in fails): the next least recent one goes instead, and with no other to take, more stay loaded
   * than the limit.
   */
  private trim(current?: string): void {
    const keep = this.protectedIds()
    if (current) keep.add(current)
    const typed = (x: string): boolean => {
      const wc = this.views.get(x)?.webContents
      return !!wc && !wc.isDestroyed() && !wc.isCrashed() && typedIn.has(wc)
    }
    const apis = extensionsService()?.apis
    const needed = (x: string): boolean => {
      const wc = this.views.get(x)?.webContents
      return !!wc && !wc.isDestroyed() && !!apis && (apis.sidePanels.openForTab(wc.id) || apis.misc.signInWaitsOn(wc))
    }
    const counted = this.mru.filter((x) => !typed(x))
    // tabs already on their way out (asked below, or by the idle unloading) no longer count
    const loaded = (): number => counted.filter((x) => !this.unloading.has(x) && this.views.has(x)).length
    const now = Date.now()
    while (loaded() > WARM_LIMIT) {
      const candidates = [...counted]
        .reverse()
        .filter((x) => !this.attached.includes(x) && !keep.has(x) && !this.unloading.has(x) && this.views.has(x) && now - (this.refused.get(x) ?? -Infinity) >= UNLOAD_AFTER_MS && !needed(x))
      const victim = candidates.find((x) => this.settled.has(x)) ?? (loaded() > WARM_CACHE ? candidates[0] : undefined)
      if (!victim) break
      if (this.mayObject(victim)) void this.evict(victim)
      else this.destroy(victim, true)
    }
  }

  /**
   * whether a page could hold its unload back: a web page someone clicked or typed in (Chromium lets no other page
   * object), or one with frames, whose clicks may not reach main as input on the tab
   */
  private mayObject(id: string): boolean {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return false
    // (a note or canvas the person used can hold an edit that needs an answer)
    if (isInternalUrl(wc.getURL())) return isDocumentPage(wc) && inputAt(wc) > 0
    try {
      return inputAt(wc) > 0 || wc.mainFrame.frames.length > 0
    } catch {
      return true
    }
  }

  /**
   * the warm cache unloads a page that could object the way the idle unloading does: its beforeunload handlers run,
   * and a page that asks to stay stays loaded (past the warm limit) and is not asked again for a full unload period
   */
  private async evict(id: string): Promise<void> {
    const v = this.views.get(id)
    if (!v) return
    this.saveHistory(id)
    this.nameIfUnsettled(id)
    this.unloading.add(id)
    try {
      const closed = await this.closeForMemory(v.webContents)
      if (!closed && this.views.get(id) === v) {
        if (!this.lateUnloads.has(v.webContents)) this.saved.delete(id)
        this.refused.set(id, Date.now())
      }
    } finally {
      this.unloading.delete(id)
    }
  }

  /** the page of a tab here, once it shows one and is not on its way to another */
  loadedPage(id: string): WebContents | undefined {
    const wc = this.views.get(id)?.webContents
    return wc && !wc.isDestroyed() && hasShownPage(wc) && !wc.isLoading() ? wc : undefined
  }

  /** a tab unloaded before its first page finished and before it had a title is named after its address */
  private nameIfUnsettled(id: string): void {
    // site and path, never the raw URL. Nothing is requested for it: the page loads, once, when the tab is selected,
    // and its real title replaces this one then.
    const item = this.w.core.store.state.items.find((i) => i.id === id)
    if (this.settled.has(id) || !item || item.title || !item.url) return
    const title = placeholderTitle(item.url)
    if (title) {
      item.title = title
      this.w.core.store.changed()
    }
  }

  private settle(id: string): void {
    if (this.settled.has(id) || !this.views.has(id)) return
    this.settled.add(id)
    this.trim(this.w.activeItemId ?? undefined)
  }

  /** note typing in the page for the warm cache (typedIn), from the input the main process sees, frames included */
  private wireTyping(id: string, wc: WebContents): void {
    let keyAt = 0
    wc.on('before-input-event', (e, input) => {
      if (input.type === 'keyUp') return
      keyAt = Date.now()
      // a key swyr took as a shortcut does not reach the page
      if (!(e as { defaultPrevented?: boolean }).defaultPrevented && editsText(input)) typedIn.add(wc)
    })
    // text without a key of its own (an input method); a key's own character was judged with the key
    wc.on('input-event', (_e, input) => {
      if (input.type === 'char' && Date.now() - keyAt > SAME_KEY_MS) typedIn.add(wc)
    })
    // the context menu's Paste, Cut and spelling go to the page unseen: opening it on a field counts
    wc.on('context-menu', (_e, params) => {
      if (params.isEditable) typedIn.add(wc)
    })
    // another document, or the same one loaded again (a #part or pushState change sends did-navigate-in-page)
    wc.on('did-navigate', () => {
      if (!typedIn.delete(wc)) return
      // it counts toward the limit again
      setTimeout(() => {
        if (this.views.get(id)?.webContents === wc) this.trim(this.w.activeItemId ?? undefined)
      }, 0)
    })
  }

  private wire(id: string, view: WebContentsView): void {
    const wc = view.webContents
    const core = this.w.core
    // a reload before the page's first commit waits for its first load (reloadPage)
    watchFirstCommit(wc)
    // contents that went away while the view is still this tab's: the dead view leaves at once. An unloaded tab
    // stays (and loads again in place if it was selected meanwhile); a popup closed by script takes its tab along;
    // a page closed after its beforeunload ran leaves the closing to whoever asked (PageDialogs.closeAsking)
    wc.once('destroyed', () => {
      if (appQuitting() || this.w.closed || this.views.get(id) !== view) return
      const unloaded = this.unloading.has(id) || this.unloadedLate(wc)
      this.forget(id, view, unloaded)
      if (!unloaded && popupContents.has(wc)) {
        setImmediate(() => {
          if (this.w.closed || this.w.win.isDestroyed() || appQuitting()) return
          if (core.store.state.items.some((i) => i.id === id)) void core.commands.run('tab.close', { id, force: true }, this.w).catch(() => undefined)
        })
      }
    })
    const item = (): Item | undefined => core.store.state.items.find((i) => i.id === id)
    // the item, when this window's page is the one that writes it (Core.speaker): another window's page writes nothing
    const written = (): Item | undefined => {
      const it = item()
      return it && core.speaker(it) === this.w ? it : undefined
    }
    const rt = (): TabRuntime | undefined => this.runtime.get(id)
    const syncNav = (): void => {
      const r = rt()
      if (!r || wc.isDestroyed()) return
      r.canGoBack = wc.navigationHistory.canGoBack()
      r.canGoForward = wc.navigationHistory.canGoForward()
      // the page itself: a frame a finished page adds or loads again, and a pushState or #part change, count as loading
      // in isLoading too, and a page that works that way would trade its icon for the loading mark every few seconds
      r.loading = wc.isLoadingMainFrame()
      markCert(r, wc)
      core.scheduleBroadcast()
    }
    // noted once the event is through: what else hears it may still take a failed or blank entry out. arrived: a page of
    // the tab itself (not of a frame in it) was arrived at
    let noting = false
    let came = false
    const noteHistory = (arrived = false): void => {
      came ||= arrived
      if (noting) return
      noting = true
      setImmediate(() => {
        noting = false
        const now = came
        came = false
        if (this.w.closed || this.views.get(id) !== view || wc.isDestroyed()) return
        timedEntries(wc, now)
        this.noteHistory(id)
      })
    }
    // (a page that came with a past, a pop-up: its entries count from now, or as they did in the window it was in)
    timedEntries(wc)
    wc.on('did-frame-navigate', (_e, _url, _code, _status, isMainFrame) => {
      if (!isMainFrame) noteHistory()
    })
    const setUrl = (at: string): void => {
      noteHistory(true)
      const it = written()
      // round 3c: the tab's address on the error page is the one that failed (a link, a redirect or Back can have led
      // there). An error page address someone typed stays the tab's own
      const url = isErrorPageUrl(at) ? (it && !isErrorPageUrl(it.url) ? failedAddress(wc, at) : null) : at
      if (url === null) return syncNav()
      // the blank document of a page made ahead is never the tab's address
      if (!hasShownPage(wc)) return syncNav()
      const tried = (it && triedAddressOf(at)) ?? undefined
      if (it && (it.url !== url || it.triedHttps !== tried)) {
        it.url = url
        if (tried) it.triedHttps = tried
        else delete it.triedHttps
        core.store.changed()
      }
      syncNav()
    }
    // a tab sent to an address the server hands over as a file stays on the page it shows, as the address bar does:
    // the download address is not kept as the tab's, so a restart (or a reload after an unload) neither fetches the
    // file again nor restores a tab whose page never loads; a tab that never showed a page goes to the new tab page
    watchDownloads(wc)
    onDownload.set(wc, (dl) => {
      const it = item()
      if (!it || appQuitting()) return
      const chain = dl.getURLChain().map(requestedForm)
      // the tab may hold the address as it was typed (no slash after the host, capitals, a #part): compared in the
      // form the engine requests it in, without the #part on either side
      const wanted = requestedForm(this.sent.get(id) ?? it.url)
      if (!chain.some((u) => u === wanted || u.replace(/^https:/, 'http:') === wanted)) return
      const shown = shownUrl(wc)
      if (shown) this.sent.delete(id)
      else this.sent.set(id, 'swyr://newtab')
      if (shown === it.url || isErrorPageUrl(shown)) return
      if (core.speaker(it) !== this.w) {
        // another window's page writes the item: only this page goes to the new tab page, if it never showed one
        if (!shown) setImmediate(() => !wc.isDestroyed() && !shownUrl(wc) && startLoad(wc, 'swyr://newtab', false))
        return
      }
      if (shown) {
        it.url = shown
        core.store.changed()
        return syncNav()
      }
      it.url = 'swyr://newtab'
      core.store.changed()
      setImmediate(() => {
        if (wc.isDestroyed() || shownUrl(wc) || item()?.url !== 'swyr://newtab') return
        startLoad(wc, 'swyr://newtab', false)
      })
    })
    wc.on('did-start-loading', syncNav)
    // a page load that begins while a frame still loads sends no did-start-loading
    wc.on('did-start-navigation', (d) => {
      if (d.isMainFrame && !d.isSameDocument) syncNav()
    })
    wc.on('did-stop-loading', () => {
      // the load ended with the page that was there: that page's address is the tab's here again
      if (hasShownPage(wc) && this.sentAddress(id) === undefined) this.sent.delete(id)
      syncNav()
      core.emitIdle()
      core.wantSpare()
      setTimeout(() => this.settle(id), 0)
    })
    // pinch to zoom magnifies the page (Electron turns visual zoom off unless the limits are set); pinching back undoes it
    const pinch = (): void => void wc.setVisualZoomLevelLimits(1, 3).catch(() => undefined)
    pinch()
    let iconAsk = 0
    // the host of the page the tab shows, which its icon came from: the icon stays until that site has a newer one, and
    // goes with the site (the tab's address may already be the next one, see tab.navigate)
    let iconHost = item()?.faviconHost ?? hostOf(item()?.url ?? '')
    // the page itself when that host is empty
    let iconFrom = hostlessPage(item()?.url ?? '')
    wc.on('did-navigate', (_e, url) => {
      blockedOnNavigate(this.w, id, url)
      committedInTab(wc, url)
      if (hasShownPage(wc)) this.sent.delete(id)
      const ended = this.ended.get(wc)
      if (ended && failedUrlOf(url) !== ended.url) {
        clearTimeout(ended.timer)
        this.ended.delete(wc)
      }
      if (!isErrorPageUrl(url) && hasShownPage(wc) && hostOf(url) !== iconHost) {
        iconHost = hostOf(url)
        iconAsk++
        this.icons.set(id, { icon: null, host: iconHost, url })
        const it = written()
        if (it?.favicon) {
          it.favicon = null
          delete it.faviconHost
          core.store.changed()
        }
      } else if (!isErrorPageUrl(url) && hasShownPage(wc) && !iconHost && hostlessPage(url) !== iconFrom) {
        // the icon noted was the page's before; with no note this window goes by the item's icon where that is for this
        // page (SwyrWindow.ownPage). The item keeps its icon, which another window may still show at the page before
        iconAsk++
        this.icons.delete(id)
      }
      if (!isErrorPageUrl(url) && hasShownPage(wc)) iconFrom = hostlessPage(url)
      setUrl(url)
      pinch()
    })
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
      if (isMainFrame) setUrl(url)
      else noteHistory()
    })
    wc.on('page-title-updated', (_e, title) => {
      noteHistory()
      const it = written()
      if (it && title && it.title !== title && hasShownPage(wc) && !isUnreadablePage(wc.getURL())) {
        it.title = title
        core.store.changed()
      } else core.scheduleBroadcast()
      if (title) setTimeout(() => this.settle(id), 0)
    })
    /** this page's icon: noted for this window, and kept in the item when this window's page writes it */
    const setIcon = (icon: string, host: string, url: string): void => {
      const had = this.icons.get(id)
      this.icons.set(id, { icon, host, url })
      const it = written()
      if (!it) {
        // nothing in the item changes: this window is told of its own icon here (its sidebar shows it for a page out of
        // sight too), and the other windows, which do not show it, are not
        if (had?.icon !== icon || had.host !== host) core.scheduleSend(this.w)
        return
      }
      if (!host) core.iconPage.set(it, { icon, url })
      if (it.favicon === icon && it.faviconHost === host) return
      it.favicon = icon
      it.faviconHost = host
      core.store.changed()
    }
    wc.on('page-favicon-updated', (_e, favicons) => {
      if (!item()) return
      // an inline icon over the import limit is not kept (state.json is written whole on every change): the icon the
      // tab has from this site stays, or the default icon shows
      const next = favicons.find((f) => (/^https?:/.test(f) && f.length <= MAX_FAVICON_URL) || (/^data:/.test(f) && f.length <= MAX_FAVICON_DATA))
      if (!next) return
      const host = iconHost
      const url = wc.getURL()
      const ask = ++iconAsk
      // a private tab's web icon is read here through its own session and shown inline (Profiles.privateIcon)
      if (/^https?:/.test(next) && !wc.session.isPersistent()) {
        void privateIcon(wc.session, next, wc.getURL(), wc.id).then((inline) => {
          // an icon that could not be read leaves the one the tab has
          if (ask === iconAsk && inline && this.views.get(id) === view) setIcon(inline, host, url)
        })
        return
      }
      setIcon(next, host, url)
    })
    // the address of the main-frame load under way when main itself started it (startLoad) for that very address; null
    // for everything else: a page's own navigation, and a reload, Back or Forward, whose entry a page may have chosen
    let ownLoad: string | null = null
    wc.on('did-start-navigation', (d) => {
      if (!d.isMainFrame) return
      // used up by a move within the page too, so it never waits for a later navigation
      const asked = takeMainLoad(wc)
      if (d.isSameDocument) return
      ownLoad = !d.initiator && sameAddress(asked, d.url) ? d.url : null
    })
    wc.on('will-navigate', (e) => {
      // loads main starts do not pass here: a page started this one
      ownLoad = null
      // from the error page the engine goes to web addresses only: this leaves file addresses alone too, but
      // security/Hardening.ts stops those. A swyr or extension page is loaded by main itself, or not at all
      if (isErrorPageUrl(wc.getURL())) {
        if (!errorPageNavigation(wc, e.url, Boolean(e.initiator) && e.initiator === wc.mainFrame)) e.preventDefault()
        return
      }
      // web pages may not navigate a tab into the privileged swyr:// pages
      // (pinned tabs and favorites navigate like any tab: links, redirects and sign-in round trips stay in the tab)
      if (isInternalUrl(e.url) && !isInternalUrl(wc.getURL())) e.preventDefault()
    })
    // every window the engine makes for this tab is judged when it delivers it, and destroyed unless kept here
    // (security/PopupEngine): the popup blocker lets a page keep a window only right after a click or key press, one
    // per click or key press, and only from the frame the person acted in or one of its ancestors (the engine's own
    // answer for the frame that asked, see UserGesture); a
    // site the person allowed pop-ups on (from the blocked pop-ups menu or Site Settings) keeps them without one. A
    // blocked one is kept for this tab and shown in the toolbar only while this tab is in front (see commands/popups)
    watchEngineActivation(wc, (d) => {
      const w = this.w
      // a web page opened from a note or canvas never has an opener, whatever the document's page asked for: it could send
      // the document's tab elsewhere, and the document's page could reach it again. Such a window is not kept
      const ofDocument = isDocumentAddress(wc.getURL())
      if (ofDocument && hasOpener(d.guest)) return false
      // the kinds of window Electron itself would make; anything else is not kept
      if (d.disposition !== 'foreground-tab' && d.disposition !== 'new-window' && d.disposition !== 'background-tab' && d.disposition !== 'save-to-disk') return false
      // kept: the engine says the frame that asked has user activation, and the page's one action is live (and used
      // up by it); or the site may open pop-ups
      if (!popupsAllowed(core, wc) && !(d.activated && takePopupGesture(wc))) {
        popupBlocked(w, id, wc, d.url)
        noteRefused(wc, d.referrer)
        return false
      }
      // one opened behind a note or canvas stays the document's request, not the person's
      if (ofDocument && d.disposition === 'background-tab') return !w.closed && !w.win.isDestroyed() && this.keepBehind(id, d.url, d.guest)
      // a background tab is a new tab of swyr's own, as before; these contents go
      if (d.disposition === 'background-tab') {
        void core.commands.run('tab.new', { url: d.url, background: true }, w)
        return false
      }
      // a foreground tab on the contents Chromium made, so the opener keeps its handle to the popup (none once the
      // window has closed)
      if (w.closed || w.win.isDestroyed()) return false
      const tab = popupTab(core, w, id, d.url)
      if (tab.action !== 'allow' || !tab.createWindow) return false
      tab.createWindow({ webContents: d.guest } as Electron.BrowserWindowConstructorOptions)
      return true
    })
    wc.setWindowOpenHandler(({ url, referrer }) => {
      // a mail link clicked in a note goes to the mail app; no window is made for it
      if (isNoteMailLink(url, wc.getURL())) {
        const at = inputAt(wc)
        if (Date.now() - at <= LINK_INPUT_MS && at > (mailInputUsed.get(wc) ?? 0)) {
          mailInputUsed.set(wc, at)
          void core.commands.run('link.openExternal', { url }, this.w).catch(() => undefined)
        }
        return { action: 'deny' }
      }
      // web pages, notes and canvases open web pages only: never swyr:// pages, local files or script URLs
      if (!webContentMayOpen(url, wc.getURL())) return { action: 'deny' }
      // nor from a beforeunload handler swyr runs to ask the page whether it may go (as inside a real unload)
      if (pageBeingAsked(wc)) return { action: 'deny' }
      // no contents are made at all without a click or key press in the page, nor for a site of the page whose
      // windows the engine refused too often with no input in the page since (PopupEngine.refusedForNow)
      if (!popupsAllowed(core, wc) && (!popupMayAsk(wc) || refusedForNow(wc, referrer?.url ?? '', activatingInputAt(wc), () => takeLimiterPass(wc)))) {
        popupBlocked(this.w, id, wc, url)
        return { action: 'deny' }
      }
      // the window's preferences; the window itself is only ever made by the judge above, never by Electron
      const tab = popupTab(core, this.w, id, url)
      return tab.action === 'allow' ? { ...tab, createWindow: (options): WebContents => (options as { webContents?: WebContents }).webContents as WebContents } : tab
    })
    this.w.media.wire(id, wc)
    // HTML full screen: the page fills the window until it leaves, or until its tab is no longer in front
    wc.on('enter-html-full-screen', () => this.w.pageEntersFull(id, wc))
    wc.on('leave-html-full-screen', () => this.w.pageLeavesFull(wc))
    // clicking into a pane of the active split focuses that pane
    wc.on('focus', () => this.w.onTabFocus(id))
    wc.on('before-input-event', (e, input) => core.shortcuts.handleInput(e, input, this.w, true))
    // after the shortcuts, which it goes by
    this.wireTyping(id, wc)
    wc.on('context-menu', (_e, params) => core.contextMenus.page(this.w, id, params))
    wc.on('found-in-page', (_e, result) => this.w.onFindResult(id, result.activeMatchOrdinal, result.matches))
    wc.on('zoom-changed', () => {
      const r = rt()
      if (r) r.zoom = wc.getZoomLevel()
    })
    // a page that stops answering: "not responding" with Wait and Close (dialogs/PageDialogs.ts)
    wc.on('unresponsive', () => noteHung(wc, true))
    wc.on('responsive', () => noteHung(wc, false))
    wc.on('render-process-gone', (_e, details) => {
      const r = rt()
      if (r) r.loading = false
      core.scheduleBroadcast()
      // closed from the "not responding" sheet: the tab says so (with Reload) instead of loading the page again
      if (takeClosedHung(wc)) {
        const url = this.addressHere(id) || shownUrl(wc)
        setTimeout(() => this.showEnded(id, wc, PAGE_UNRESPONSIVE, 'PAGE_UNRESPONSIVE', url), 50)
        return
      }
      // a tab on screen reloads at once; a hidden one reloads when it is shown again (see show)
      if (details.reason !== 'clean-exit' && this.attached.includes(id)) setTimeout(() => this.reviveIfCrashed(id), 50)
    })
    // round 3c: a failed main-frame load shows swyr://error in the tab
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      // an HTTPS-first attempt that failed falls back to http (with its own page) instead
      if (httpsFirstFailed(wc, code, desc, url, isMainFrame)) return
      showErrorPage(wc, code, desc, url, isMainFrame, url === ownLoad)
    })
  }

  /** per page, while it is there: the error page a renderer's end got it (what it says, when it was shown, when it is due again) */
  private readonly ended = new WeakMap<WebContents, { code: number; name: string; url: string; shownAt: number; timer?: NodeJS.Timeout }>()

  /**
   * the error page in a tab whose renderer ended. When it was that error page itself that ended, the same one comes back
   * no sooner than INTERNAL_REVIVE_MS after the last time, so an error page that keeps crashing makes no loop; that wait
   * ends when anything else commits in the tab (did-navigate)
   */
  private showEnded(id: string, wc: WebContents, code: number, name: string, url: string): void {
    if (wc.isDestroyed() || !wc.isCrashed() || appQuitting()) return
    const now = Date.now()
    const last = this.ended.get(wc)
    clearTimeout(last?.timer)
    if (last && failedUrlOf(wc.getURL()) === last.url) {
      const wait = last.shownAt + INTERNAL_REVIVE_MS - now
      if (wait > 0) {
        last.timer = setTimeout(() => {
          if (this.ended.get(wc) === last && !wc.isDestroyed() && !wc.isLoading()) this.showEnded(id, wc, last.code, last.name, last.url)
        }, wait)
        return
      }
      ;({ code, name, url } = last)
    }
    this.ended.set(wc, { code, name, url, shownAt: now })
    showErrorPage(wc, code, name, url, true, this.addressHere(id) === url)
  }

  /** the address a tab has in this window: of its own page here, when another window has one too */
  private addressHere(id: string): string | undefined {
    const item = this.w.core.store.state.items.find((i) => i.id === id)
    return item && this.w.asShown(item).url
  }

  /** reload a tab whose renderer process died (crash, out of memory, killed) */
  private reviveIfCrashed(id: string): void {
    const wc = this.views.get(id)?.webContents
    if (!wc || wc.isDestroyed() || !wc.isCrashed() || appQuitting()) return
    // it was the error page of an ended renderer that ended: that notice comes back, not the page it is about
    const ended = this.ended.get(wc)
    if (ended && failedUrlOf(wc.getURL()) === ended.url) return this.showEnded(id, wc, ended.code, ended.name, ended.url)
    // a page that keeps crashing is left alone after a few quick attempts
    const now = Date.now()
    const recent = (this.revived.get(id) ?? []).filter((t) => now - t < 30000)
    // load the tab's URL rather than reload: a crash during a navigation leaves the old entry committed
    const url = this.addressHere(id) || shownUrl(wc) || 'swyr://newtab'
    if (isInternalUrl(url)) {
      // swyr's own page comes back by itself, not as an error page: it is never left blank, and never reloaded more than once
      // per INTERNAL_REVIVE_MS (a page that dies again soon after reloads when that time is up, if it is on screen
      // then; a hidden one when it is shown again)
      clearTimeout(this.reviveLater.get(id))
      this.reviveLater.delete(id)
      const last = recent.length ? recent[recent.length - 1] : -Infinity
      if (now - last < INTERNAL_REVIVE_MS) {
        this.reviveLater.set(id, setTimeout(() => {
          this.reviveLater.delete(id)
          if (this.attached.includes(id)) this.reviveIfCrashed(id)
        }, last + INTERNAL_REVIVE_MS - now))
        return
      }
    } else if (recent.length >= 3) {
      // a web page, a local file or an extension page that keeps crashing is not loaded again by itself: the tab says
      // so, with Reload, instead of staying blank
      this.showEnded(id, wc, PAGE_CRASHED, 'PAGE_CRASHED', url)
      return
    }
    this.revived.set(id, [...recent, now])
    startLoad(wc, httpsFirstLoadUrl(wc, url), false)
  }

  /** attach the given ids at the given rects, detach every other tab view; full: the one that is a page in full screen */
  show(ids: string[], rects: Rect[], full: string | null = null): void {
    const content = this.w.win.contentView
    if (full !== this.square) {
      if (this.square) this.views.get(this.square)?.setBorderRadius(TAB_RADIUS)
      if (full) this.views.get(full)?.setBorderRadius(0)
      this.square = full
    }
    const hidden: string[] = []
    for (const id of this.attached) {
      if (!ids.includes(id)) {
        const v = this.views.get(id)
        if (v) content.removeChildView(v)
        hidden.push(id)
        this.hiddenSince.set(id, Date.now())
      }
    }
    const shown = ids.filter((id) => !this.attached.includes(id) && this.views.has(id))
    const next: string[] = []
    ids.forEach((id, i) => {
      const v = this.views.get(id)
      if (!v) return
      if (!this.attached.includes(id)) {
        content.addChildView(v)
        this.reviveIfCrashed(id)
      }
      v.setBounds(rects[i])
      this.hiddenSince.delete(id)
      next.push(id)
    })
    this.attached = next
    this.tellSelected()
    // (a pane behind another pane's full screen is still in front: its video does not go to picture-in-picture)
    const front = full ? panesInFront(this.w).ids : []
    const left = hidden.filter((id) => !front.includes(id))
    if (left.length || shown.length) this.w.media.onVisibility(left, shown)
  }

  /** round 2c: tell the extensions host which tab has focus (the focused pane when a split is shown) */
  tellSelected(): void {
    const focused = this.w.focusedItemId()
    const selected = focused && this.attached.includes(focused) ? focused : (this.attached[0] ?? null)
    if (!selected || selected === this.selected) return
    this.selected = selected
    const v = this.views.get(selected)
    if (v) extensionsService()?.tabSelected(v.webContents)
  }

  /**
   * close a tab's view; evicted: the warm cache unloads it and the tab stays open, so it keeps its history (it
   * comes back with it when selected) and, if its first page never finished, a title made from its address
   */
  destroy(id: string, evicted = false): void {
    if (evicted) this.saveHistory(id)
    else this.saved.delete(id)
    const v = this.views.get(id)
    if (!v) {
      // an unloaded tab that closes: its media marks (muted) go with it
      if (!evicted) this.w.media.forget(id)
      return
    }
    if (this.attached.includes(id)) {
      if (!this.w.win.isDestroyed()) this.w.win.contentView.removeChildView(v)
      this.attached = this.attached.filter((x) => x !== id)
    }
    if (evicted) this.nameIfUnsettled(id)
    this.views.delete(id)
    clearBlocked(this.w, id)
    this.runtime.delete(id)
    this.revived.delete(id)
    clearTimeout(this.reviveLater.get(id))
    this.reviveLater.delete(id)
    this.settled.delete(id)
    this.icons.delete(id)
    this.sent.delete(id)
    this.w.shownAt.delete(id)
    this.hiddenSince.delete(id)
    this.refused.delete(id)
    this.mru = this.mru.filter((x) => x !== id)
    this.w.media.forget(id)
    extensionsService()?.tabRemoved(v.webContents) // round 2c
    this.closePage(id, v)
    this.w.core.scheduleBroadcast()
  }

  /** closes a page whose tab is gone; a note or canvas page saves its last edit first (within a second) */
  private closePage(id: string, view: WebContentsView): void {
    const wc = view.webContents
    if (wc.isDestroyed()) return
    if (this.w.closed || appQuitting() || !isDocumentPage(wc)) return wc.close()
    this.leaving.set(wc, { id, view })
    void flushBeforeGoing(wc).finally(() => {
      this.leaving.delete(wc)
      if (!wc.isDestroyed()) wc.close()
    })
  }

  /**
   * close every view without touching the (already destroyed) window. Each page on its own: an error in closing one is
   * reported and the others still close
   */
  releaseAll(): void {
    clearInterval(this.unloadTimer)
    forgetBlocked(this.w)
    for (const v of this.views.values()) {
      // a page the quit's teardown already closed: its view has no webContents any more
      const wc = v.webContents as WebContents | undefined
      if (!wc) continue
      runStep(() => extensionsService()?.tabRemoved(wc)) // round 2c
      runStep(() => {
        if (!wc.isDestroyed()) wc.close()
      })
    }
    this.views.clear()
    this.runtime.clear()
    this.settled.clear()
    this.hiddenSince.clear()
    this.refused.clear()
    this.saved.clear()
    this.sent.clear()
    this.mru = []
    this.attached = []
  }

  destroyAll(): void {
    for (const id of [...this.views.keys()]) this.destroy(id)
  }
}
