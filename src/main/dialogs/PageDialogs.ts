// Questions a page asks that Chrome's own UI used to answer: "Leave this page?" (a beforeunload handler that wants
// to keep the page) and "Sign in to this site" (HTTP basic and digest auth, and proxies). Without them Electron
// cancels both on its own: a page with a beforeunload handler silently refused every navigation swyr started (typed
// URLs, Back, Reload), tabs closed without asking, and sites behind a password could never be signed in to.
//
// Leave or Stay is decided inside Electron's will-prevent-unload, the one moment a page's beforeunload handler holds
// back an unload that is already under way (a tab close, a navigation, a reload, swyr freeing memory). The question
// is a native sheet on the window, answered before the handler returns; Leave calls preventDefault there, so Chromium
// goes on with that very unload, and Stay (or no answer, or anything uncertain) leaves the event alone, which keeps
// the page. Nothing is remembered for later and nothing is started again, and the page has no say beyond objecting:
// where Leave goes is wherever the unload in progress was going. Chromium only lets a page object after a person
// has clicked or typed in it, and swyr asks at most once per thing the person did: a page that objects again by
// itself (a reload loop) stays without a question until the person acts again. Unloads swyr starts on its own
// (an idle tab, the warm cache) never ask: a page that objects to them stays.
//
// Sign-in is asked only for the page a tab is going to (a main-frame navigation): images, scripts, fetches and
// frames that answer 401 just fail, as they would for a page nobody is looking at. The dialog belongs to its tab:
// it waits for a background tab to be selected and never switches tabs. A Cancel is remembered for that tab and
// site (whatever realm the server names) until the person navigates the tab again, so nothing can ask over and over.
import { app, BaseWindow, dialog, type BrowserWindow, type View, type WebContents, type WebContentsView, type WebFrameMain } from 'electron'
import type { DialogOverlay } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify, onSyncLater } from '../security/IpcGuard'
import { newId } from '../util/id'
import { gestureAt, inputAt } from '../security/UserGesture'
import { isInternalUrl } from '../protocol/Protocol'
import { appQuitting } from '../util/QuitGuard'
import { addressParts } from '@shared/address'
import { hasShownPage, noteSpareLoad } from '../views/spareMark'
// a cycle (HttpsFirst.ts -> this file): safe, both sides are only called once swyr runs
import { httpsFirstLoadUrl } from '../network/HttpsFirst'
import { retryFailed } from '../errorpage/ErrorPage'
// a cycle too (PermissionPrompts.ts -> this file), called once swyr runs
import { isDocumentPage, unsavedDocumentPages } from '../commands/documents'
import { closeQuestion, openQuestion, stopWaiting, tooEarlyForYes, type Handover } from '../sitesettings/PermissionPrompts'
import { panelOpens } from '../windows/NativePanels'

interface AuthPrompt extends Handover {
  id: string
  wc: WebContents
  host: string
  realm: string
  proxy: boolean
  callbacks: Array<(username?: string, password?: string) => void>
  /** a page's own alert(), confirm() or prompt() instead of a sign-in: the page waits for reply */
  js?: {
    kind: JsDialogKind
    message: string
    defaultText: string
    /** asked by a frame of another site inside the page: the sheet names that frame's host */
    embedded: boolean
    /** the page asked before since it was loaded: the sheet offers to stop its dialogs */
    offerSuppress: boolean
    /** asked through Electron's own dialog path (a frame inside the page) rather than the page preload */
    native: boolean
    reply: (ok: boolean, text: string | null) => void
  }
  /** "page is not responding": Wait (false) or Close the page (true) */
  hung?: { reply: (close: boolean) => void }
}

export type JsDialogKind = 'alert' | 'confirm' | 'prompt'
/** pages with an alert, confirm or prompt waiting for an answer (their renderer is blocked until it comes) */
const jsWaiting = new WeakSet<WebContents>()
/** whether a page is waiting on one of its own dialogs (a page blocked there is not a hung page) */
export function jsDialogOpen(wc: WebContents): boolean {
  return jsWaiting.has(wc)
}

const TEST = process.env.SWYR_TEST === '1'

const queues = new Map<SwyrWindow, AuthPrompt[]>()
/** background pages being closed to free memory (closeUnlessVetoed): a page that objects stays, and nobody is asked */
const quietCloses = new WeakMap<WebContents, () => void>()
/** tab closes the person asked for that wait on the page's beforeunload handlers; each is told every verdict */
const closing = new WeakMap<WebContents, Set<(leave: boolean) => void>>()
/** when the person last asked swyr to navigate or close the page (a command, a shortcut, the address field) */
const actedAt = new WeakMap<WebContents, number>()
/** when the last Leave question about the page was answered: the page gets no other until the person acts again */
const answeredAt = new WeakMap<WebContents, number>()
/** when the page's current document committed: only a click or key press after it can let the page object */
const committedAt = new WeakMap<WebContents, number>()
/**
 * a navigation or close swyr started in the page that has not begun yet: until it begins, the page's own navigations
 * need a click or key press made after it (Chromium's rule for navigations a page starts while the browser's own is
 * waiting, which it does not apply while the page's beforeunload handlers run)
 */
const pending = new WeakMap<WebContents, { at: number; byPerson: boolean }>()
/** the page whose Leave question is on screen; an objection that arrives meanwhile is answered Stay */
let askingNow: WebContents | null = null
/** how long after the person acted through swyr an objection counts as theirs (a page's handlers run at once) */
const ACTED_MS = 10000
/** the main-frame navigation each tab has under way (the only request that may ask to sign in) */
const mainNavigation = new WeakMap<WebContents, string>()
/** sign-ins the person cancelled, per tab: "proxy|host" and when; forgotten when the person navigates the tab */
const cancelledAuth = new WeakMap<WebContents, { at: number; keys: Set<string> }>()
/** a sign-in dialog being taken off screen because its tab is no longer selected (it is not an answer) */
let parking: AuthPrompt | null = null
const watched = new WeakSet<WebContents>()
let coreRef: Core | null = null

/** how long a page gets to run its beforeunload handlers when its tab closes, before the tab closes anyway */
export const CLOSE_WAIT_MS = 2000

/**
 * test runs (SWYR_TEST=1) never show the native question: the answers are taken from this queue in order (none left:
 * Stay), and every objection is logged with what became of it
 */
export const leaveTest = {
  /** 'none': the question is left unanswered (until an urgent quit takes it down; an ordinary quit waits) */
  answers: [] as Array<'leave' | 'stay' | 'none'>,
  log: [] as Array<{ url: string; asked: boolean; leave: boolean; why: string; at: number }>,
  /** this many of the next unanswered ('none') questions before a window closes never reach the screen */
  unshown: 0,
  /** the address of the page whose Leave question is on screen now, or null */
  asking: (): string | null => (askingNow && !askingNow.isDestroyed() ? committedUrl(askingNow) : null)
}
if (TEST) (globalThis as Record<string, unknown>).__swyrLeaveTest = leaveTest

/** a second close of a window (or a quit) whose Leave question has been up this long closes it without asking more */
export const CLOSE_AGAIN_MS = 3000
/** a window's Leave question not on screen this long after it was asked for lets the window close */
export const SHEET_SHOW_MS = 5000
/** how long a quit or a window close waits, all its pages together, for them to say whether they would ask to stay */
export const ASK_ALL_MS = 4000

/** windows asking their pages before they close: when their Leave question went up (0: none up yet), and the abort */
const windowQuestions = new Map<SwyrWindow, { since: number; abort: AbortController; forced: boolean }>()

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** the address of the document the page shows now (getURL can already name a navigation still being decided) */
function committedUrl(wc: WebContents): string {
  try {
    return wc.mainFrame.url || wc.getURL()
  } catch {
    return ''
  }
}

function overlayFor(p: AuthPrompt): Omit<DialogOverlay, 'seq'> {
  if (p.hung) return { kind: 'dialog', dialog: 'pageHung', promptId: p.id, host: p.host, itemId: tabWindowOf(p.wc)?.tabs.idOf(p.wc) }
  const itemId = windowOf(p.wc)?.tabs.idOf(p.wc)
  if (p.js)
    return {
      kind: 'dialog',
      dialog: 'jsDialog',
      promptId: p.id,
      host: p.host,
      itemId,
      jsKind: p.js.kind,
      message: p.js.message,
      defaultText: p.js.defaultText,
      ...(p.js.embedded ? { embedded: true } : {}),
      ...(p.js.offerSuppress ? { offerSuppress: true } : {})
    }
  return { kind: 'dialog', dialog: 'httpAuth', promptId: p.id, host: p.host, realm: p.realm, proxy: p.proxy, itemId }
}

function windowOf(wc: WebContents): SwyrWindow | undefined {
  const s = classify(wc)
  return s && s.role === 'webPage' ? s.w : undefined
}

/** the window whose tab shows these contents, whatever page it is (web, swyr, its error page, extension); for the "not responding" sheet */
function tabWindowOf(wc: WebContents): SwyrWindow | undefined {
  return coreRef?.windows.find((w) => !w.closed && w.tabs.idOf(wc))
}

/** where a page lives and whether the person can see it: a tab or a split pane */
interface Owner {
  win: BaseWindow
  visible: boolean
  /** bring the page in front of the person before asking about it */
  show?: () => void
}

function ownerOf(wc: WebContents): Owner | null {
  const core = coreRef
  if (!core || wc.isDestroyed()) return null
  for (const w of core.windows) {
    if (w.closed || w.win.isDestroyed()) continue
    const id = w.tabs.idOf(wc)
    if (id) {
      const visible = w.tabs.visible().includes(id)
      return { win: w.win, visible, show: visible ? undefined : () => w.activate(id, { focus: false }) }
    }
  }
  return null
}

/** the address the tab showing these contents has in its window */
function addressOf(wc: WebContents): string | undefined {
  for (const w of coreRef?.windows ?? []) {
    const id = w.tabs.idOf(wc)
    const item = id ? coreRef?.store.state.items.find((i) => i.id === id) : undefined
    if (id) return (item && w.asShown(item).url) || undefined
  }
  return undefined
}

const showing = (w: SwyrWindow, p: AuthPrompt): boolean => w.overlayState?.kind === 'dialog' && w.overlayState.promptId === p.id

/** whether the tab of a prompt's page is one the person is looking at (the active tab, or a pane of the active split) */
function selected(w: SwyrWindow, p: AuthPrompt): boolean {
  const itemId = w.tabs.idOf(p.wc)
  return Boolean(itemId) && (w.focusedItemId() === itemId || w.activeItemId === itemId || w.tabs.visible().includes(itemId as string))
}

function show(w: SwyrWindow): void {
  const q = queues.get(w)
  if (!q || w.closed || q.some((p) => showing(w, p))) return
  // a sign-in never moves the person to another tab: it waits for its tab to be selected
  const head = q.find((p) => selected(w, p))
  if (head) openQuestion(w, head, () => overlayFor(head))
}

function enqueue(w: SwyrWindow, p: AuthPrompt): void {
  const q = queues.get(w) ?? []
  q.push(p)
  queues.set(w, q)
  watch(p.wc)
  if (!selected(w, p) || q.some((x) => showing(w, x))) return
  if (!w.overlayState || w.overlayState.kind === 'toast') show(w)
  // a page's own alert, confirm or prompt never covers or replaces swyr's UI (the command bar, a permission prompt,
  // a sheet swyr opened): it waits behind it and is asked when it closes (onDialogOverlayClosed)
  else if (p.js) return
  else if (!q.some((x) => x !== p && selected(w, x))) openQuestion(w, p, () => overlayFor(p))
}

/** the window's selected tab changed: a sign-in waiting for the tab now selected is asked, one for a tab left behind waits */
export function onTabSelected(w: SwyrWindow): void {
  const q = queues.get(w)
  if (!q?.length || w.closed) return
  const left = q.find((p) => showing(w, p) && !selected(w, p))
  if (left) {
    parking = left
    try {
      w.closeOverlay(false)
    } finally {
      parking = null
    }
  }
  if (!w.overlayState || w.overlayState.kind === 'toast') show(w)
}

/** answer a sign-in: credentials, or nothing (cancelled: remembered for the tab and site) */
function settle(w: SwyrWindow, p: AuthPrompt, answer: { username?: string; password?: string; cancelled?: boolean; ok?: boolean; text?: string; suppress?: boolean }): void {
  const q = queues.get(w) ?? []
  const i = q.indexOf(p)
  if (i < 0) return
  q.splice(i, 1)
  if (!q.length) queues.delete(w)
  const wasShowing = !w.closed && showing(w, p)
  if (wasShowing) closeQuestion(w)
  if (p.hung) {
    try {
      p.hung.reply(answer.ok === true)
    } catch {
      /* the page is gone */
    }
    if (!w.closed && q.length && !w.overlayState) show(w)
    return
  }
  if (p.js) {
    jsWaiting.delete(p.wc)
    // "Don't let this page show more dialogs": only when the sheet offered it; lasts until the tab navigates
    if (answer.suppress === true && p.js.offerSuppress && !p.wc.isDestroyed()) jsSuppressed.set(p.wc, siteKey(committedUrl(p.wc)))
    const ok = answer.ok === true
    try {
      p.js.reply(ok, ok && p.js.kind === 'prompt' ? (answer.text ?? '') : null)
    } catch {
      /* the page is gone */
    }
    if (!w.closed && q.length && !w.overlayState) show(w)
    return
  }
  const ok = typeof answer.username === 'string'
  if (!ok && answer.cancelled && !p.wc.isDestroyed()) {
    const c = cancelledAuth.get(p.wc) ?? { at: 0, keys: new Set<string>() }
    c.at = Date.now()
    c.keys.add(authKey(p.proxy, p.host))
    cancelledAuth.set(p.wc, c)
  }
  for (const cb of p.callbacks.splice(0)) {
    try {
      if (ok) cb(answer.username, answer.password ?? '')
      else cb()
    } catch {
      /* the request is gone */
    }
  }
  if (!w.closed && q.length && !w.overlayState) show(w)
}

const sansHash = (url: string): string => url.split('#')[0]
/** a Cancel covers the whole site, whatever realm it names next: a server could change the realm to ask again */
const authKey = (proxy: boolean, host: string): string => `${proxy ? 'proxy' : 'site'}|${host}`

/** the person navigated the tab (address field, Back, Reload, a link they clicked): cancelled sign-ins may be asked again */
function personNavigated(wc: WebContents): void {
  cancelledAuth.delete(wc)
}

/** Stay: the tab keeps showing the page, so its URL in the sidebar goes back to that page */
function revertItemUrl(wc: WebContents): void {
  const core = coreRef
  if (!core || wc.isDestroyed()) return
  // (the blank document of a page made ahead is no page to go back to)
  if (wc.getURL() === 'about:blank' && !hasShownPage(wc)) return
  const url = committedUrl(wc)
  if (!url || isInternalUrl(url)) return
  for (const w of core.windows) {
    const id = w.closed ? undefined : w.tabs.idOf(wc)
    const item = id ? core.store.state.items.find((i) => i.id === id) : undefined
    if (id) w.tabs.staysAt(id)
    if (item && item.url !== url && core.speaker(item) === w) core.store.update(() => (item.url = url))
  }
}

function dropFor(match: (p: AuthPrompt) => boolean): void {
  for (const [w, q] of [...queues]) for (const p of [...q]) if (match(p)) settle(w, p, {})
}

/** navigations that load a page in the tab (anything else is an app link handed off, or refused) */
const PAGE_LOADING = /^(https?|file|about|data|blob|swyr|chrome-extension|view-source|chrome|devtools):/i

function watch(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.once('destroyed', () => dropFor((p) => p.wc === wc))
  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    // a navigation to an app link never replaces the page (it is handed to the app, after asking): the page's
    // questions stay
    if (!PAGE_LOADING.test(details.url)) return
    // a new navigation in the tab: questions asked before it no longer apply
    dropFor((p) => p.wc === wc)
  })
}

/**
 * the one door for navigations swyr starts in a page: Back, Forward, Reload and every load, in tabs
 * and split panes alike. Until it begins, the page's own navigations cannot take its place (see will-navigate below).
 * byPerson: the person asked for it (a command, a shortcut, the address field), so a page that objects gets the
 * Leave question even out of sight, and a cancelled sign-in may ask again. false: swyr started it by itself (an error
 * page, a reload after a crash or a style change). 'button': the mouse Back or Forward button in the page (a trackpad
 * swipe passes true); its click
 * already counts as the person acting in the page, and the page is the one on screen.
 */
export function startNavigation(wc: WebContents, run: () => void, byPerson: boolean | 'button' = true, load?: AddressLoad): void {
  if (wc.isDestroyed()) return
  watchStart(wc, byPerson, load && !load.options?.postData ? load : undefined)
  begin(wc, run, byPerson)
}

/** a plain address load: the only kind of navigation swyr starts again when the engine lost it */
export interface AddressLoad {
  url: string
  options?: Electron.LoadURLOptions
}

/** per page: the address startLoad is loading, until a navigation begins in the main frame or swyr starts another one (a reload, Back, Forward) */
const mainLoads = new WeakMap<WebContents, string>()
/** the address main asked this page to load, for the navigation beginning now (which uses it up) */
export function takeMainLoad(wc: WebContents): string | undefined {
  const url = mainLoads.get(wc)
  mainLoads.delete(wc)
  return url
}

/** startNavigation for a plain address load (GET), which is started again when the engine loses it */
export function startLoad(wc: WebContents, url: string, byPerson: boolean | 'button' = true, options?: Electron.LoadURLOptions): void {
  if (wc.isDestroyed()) return
  noteSpareLoad(wc, url)
  noteFirstLoad(wc, url, options)
  const load = (): void => {
    mainLoads.set(wc, url)
    void wc.loadURL(url, options).catch(() => undefined)
  }
  startNavigation(wc, load, byPerson, { url, options })
}

/**
 * a page's first load is a plain address load swyr made: a reload while its answer is missing loads it afresh. again: a
 * tab coming back with its history loads its entry there afresh (a new load would put the page in the history twice)
 */
export function noteFirstLoad(wc: WebContents, url: string, options?: Electron.LoadURLOptions, again?: () => void): void {
  watchFirstCommit(wc)
  const s = firstCommits.get(wc)
  if (!s || s.committed) return
  // counted before it begins: its own start is the next one (the engine may report it before loadURL returns)
  s.load = options?.postData ? undefined : { url, options, starts: s.starts, ...(again ? { again } : {}) }
}

/** the person stops the page */
export function stopPage(wc: WebContents): void {
  const load = firstCommits.get(wc)?.load
  if (load) load.stopped = true
  wc.stop()
}

/** whether the person stopped the page's first load, which the engine does not tell from a load it dropped */
export const firstLoadStopped = (wc: WebContents): boolean => firstCommits.get(wc)?.load?.stopped === true

/** the headers a hard reload sends (the engine's own hard reload sends these too), added to a load's own */
function bypassingCache(options: Electron.LoadURLOptions | undefined): Electron.LoadURLOptions {
  const own = options?.extraHeaders ?? ''
  return { ...options, extraHeaders: `${own}${own && !own.endsWith('\n') ? '\n' : ''}pragma: no-cache\ncache-control: no-cache\n` }
}

/**
 * Reload and hard reload, safe in a page that has not shown anything yet. The engine can crash the new renderer when a
 * reload is asked for while a page's very first navigation is between its response and its commit (seen with the test
 * tool's focus emulation on, also in a bare engine app with no swyr code); once anything committed in the page a reload is
 * safe, during later loads too. A reload asked for before the first commit therefore waits for that first load to end
 * and is then made as asked (a form sent into a new tab then gets the engine's own handling of a reload after a form,
 * and is never sent again or loaded by address instead). It is dropped when that load ends without a page (a download,
 * a stop, a failure), when anything else begins in the page (another address, swyr's error page), when the page
 * closes, or after FIRST_RELOAD_WAIT_MS; reloads asked for meanwhile make one (a hard one if any was).
 * A first load that ended without a page (stopped, answered with no content, handed to another app) leaves nothing to
 * reload: when it was a plain address load swyr made, that address is loaded again; after any other (a pop-up's own, a
 * form sent into a new tab) Reload does nothing, so a form is never sent again.
 * One exception: when that first load is a plain address load swyr made (startLoad: GET, never a form) and it has had
 * no answer for HUNG_FIRST_LOAD_MS since it began, the waiting reload stops it and loads its address afresh (hard: the
 * request bypasses the cache; in a tab that came back with its history the entry loads as it does without), at once if the reload is asked that late: a page whose server never answers would
 * otherwise never load again. A stop and a fresh load is safe in every state of a first load (the reload itself is
 * not, see above). A first load swyr did not make itself (a pop-up, a form sent into a new tab) always waits.
 * byPerson as in startNavigation; null: made without startNavigation (the extension API, which reloads as the engine
 * itself does).
 */
export function reloadPage(wc: WebContents, hard = false, byPerson: boolean | 'button' | null = true): void {
  if (wc.isDestroyed()) return
  watchFirstCommit(wc)
  const s = firstCommits.get(wc)
  if (!s || s.committed) return reloadNow(wc, hard, byPerson)
  // the person sent the tab to another address, which loads in a moment: that load is the fresh one
  if (addressWaits(wc)) return
  // no first load on its way: safe as it is (a pop-up's blank page), or the first load ended without a page
  if (!wc.isLoading()) {
    // a tab that came back with its history already names its page: its entry again, as swyr's own first load
    const again = s.load?.again
    if (s.load && again) {
      s.load = { ...s.load, starts: s.starts, began: undefined, stopped: false }
      return startNavigation(wc, hard ? () => wc.reloadIgnoringCache() : again, byPerson ?? false)
    }
    if (hasShownPage(wc)) return reloadNow(wc, hard, byPerson)
    const load = s.load
    if (!load) return
    // the tab's own address, as swyr first loaded it (an http one gets its https try, and the way back, again)
    const own = addressOf(wc)
    const url = own ? httpsFirstLoadUrl(wc, own) : load.url
    noteSpareLoad(wc, url)
    s.load = { url, options: load.options, starts: s.starts }
    const options = hard ? bypassingCache(load.options) : load.options
    return startNavigation(wc, () => void wc.loadURL(url, options).catch(() => undefined), byPerson ?? false, { url, options })
  }
  if (s.wait) {
    s.wait.hard ||= hard
    if (personRank(byPerson) > personRank(s.wait.byPerson)) s.wait.byPerson = byPerson
    return checkHung(wc, s)
  }
  // the first load's own start may still be on its way; any start after it is another navigation
  const timer = setTimeout(() => {
    if (s.wait?.timer !== timer) return
    clearWait(s)
    // committed meanwhile and its load never ended (the reload was not made): nothing is left to watch
    if (s.committed) s.end?.()
  }, FIRST_RELOAD_WAIT_MS)
  timer.unref?.()
  s.wait = { hard, byPerson, starts: Math.max(s.starts, 1), timer }
  checkHung(wc, s)
}

/** a navigation swyr was asked for in the page (one that may itself wait for the first commit): a reload still waiting is dropped */
export function dropWaitingReload(wc: WebContents): void {
  const s = firstCommits.get(wc)
  if (s) clearWait(s)
}

/** pages with a typed address about to be loaded (items.ts loadAfterFirstCommit): a reload would load the old one again */
const addressWaiting = new WeakMap<WebContents, number>() // how many are waiting in the page
export function noteAddressWaiting(wc: WebContents, waiting: boolean): void {
  addressWaiting.set(wc, (addressWaiting.get(wc) ?? 0) + (waiting ? 1 : -1))
}
export const addressWaits = (wc: WebContents): boolean => (addressWaiting.get(wc) ?? 0) > 0

/** how long a reload asked for before a page's first commit waits for that first load at most */
const FIRST_RELOAD_WAIT_MS = 15000
/** how long swyr's own first address load may go without an answer before a reload waiting for it loads it afresh */
const HUNG_FIRST_LOAD_MS = 1000
/** per page: whether anything committed in it yet, its main-frame navigations begun, and a reload waiting */
interface FirstCommit {
  committed: boolean
  starts: number
  /** the first load, when swyr made it by address (startLoad); starts: the starts counted before it, began: when it began */
  load?: { url: string; options?: Electron.LoadURLOptions; starts: number; began?: number; again?: () => void; stopped?: boolean }
  wait?: {
    hard: boolean
    byPerson: boolean | 'button' | null
    starts: number
    timer: ReturnType<typeof setTimeout>
    hung?: ReturnType<typeof setTimeout>
  }
  /** ends the watch (all its listeners) */
  end?: () => void
}

function clearWait(s: FirstCommit): void {
  if (s.wait) {
    clearTimeout(s.wait.timer)
    clearTimeout(s.wait.hung)
  }
  s.wait = undefined
}

/** swyr's own first address load, if it is the one on its way now: begun, and nothing begun in the main frame after it */
function ownFirstLoad(s: FirstCommit): FirstCommit['load'] {
  return s.load && s.load.began !== undefined && s.starts === s.load.starts + 1 ? s.load : undefined
}

/**
 * a reload waits for swyr's own first address load: once that load has gone HUNG_FIRST_LOAD_MS without an answer, it
 * is stopped and loaded afresh (checked again when that time comes, as long as the reload still waits)
 */
function checkHung(wc: WebContents, s: FirstCommit): void {
  const w = s.wait
  if (!w || wc.isDestroyed() || s.committed) return
  clearTimeout(w.hung)
  w.hung = undefined
  // not swyr's own load, or not begun yet (then looked at again later)
  const known = s.load && s.starts <= s.load.starts + 1 ? s.load : undefined
  if (!known) return
  const load = ownFirstLoad(s)
  const left = load?.began !== undefined ? load.began + HUNG_FIRST_LOAD_MS - Date.now() : HUNG_FIRST_LOAD_MS
  if (left > 0 || !load) {
    w.hung = setTimeout(() => checkHung(wc, s), Math.max(left, 50))
    w.hung.unref?.()
    return
  }
  // an answer on its way (its response arrived, the commit not yet) is waited for: a stop then would throw it away
  if (!wc.isLoading() || !wc.isWaitingForResponse()) return
  clearWait(s)
  const byPerson = w.byPerson ?? false
  // the fresh load is again swyr's own first load (a reload asked for while it waits is looked at the same way)
  s.load = { ...load, starts: s.starts, began: undefined }
  const { again } = load
  const options = w.hard ? bypassingCache(load.options) : load.options
  wc.stop()
  // (a hard one too: an address the cache had an answer for would not have hung, and a new load would put the page in
  // the history twice)
  if (again) return startNavigation(wc, again, byPerson)
  startNavigation(wc, () => void wc.loadURL(load.url, options).catch(() => undefined), byPerson, { url: load.url, options })
}
const firstCommits = new WeakMap<WebContents, FirstCommit>()
const personRank = (b: boolean | 'button' | null): number => (b === true ? 3 : b === 'button' ? 2 : b === false ? 1 : 0)

function reloadNow(wc: WebContents, hard: boolean, byPerson: boolean | 'button' | null): void {
  // an error page stands for the address that failed: a reload someone or an extension asked for loads that address
  if (byPerson !== false && retryFailed(wc, hard, byPerson ?? false)) return
  const run = (): void => (hard ? wc.reloadIgnoringCache() : wc.reload())
  if (byPerson === null) run()
  else startNavigation(wc, run, byPerson)
}

/**
 * watch a page from its creation (TabViews, before its first load) until its first commit, for reloadPage. A page
 * first seen later counts as committed once it shows an address other than the initial blank one.
 */
export function watchFirstCommit(wc: WebContents): void {
  if (wc.isDestroyed() || firstCommits.has(wc)) return
  const url = wc.getURL()
  const s: FirstCommit = { committed: url !== '' && url !== 'about:blank', starts: wc.isLoading() ? 1 : 0 }
  firstCommits.set(wc, s)
  if (s.committed) return
  // the one way the watch ends, on every exit: the reload made or dropped after the commit, the page gone
  let ended = false
  const end = (): void => {
    if (ended) return
    ended = true
    clearWait(s)
    s.load = undefined
    s.end = undefined
    if (wc.isDestroyed()) return
    wc.off('did-start-navigation', onStart)
    wc.off('did-navigate', onCommit)
    wc.off('did-stop-loading', onStop)
    wc.off('destroyed', end)
  }
  s.end = end
  const onStart = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (!details.isMainFrame || details.isSameDocument) return
    s.starts++
    if (s.load && s.starts === s.load.starts + 1) s.load.began = Date.now()
    if (s.wait && s.starts > s.wait.starts) clearWait(s)
  }
  const onCommit = (): void => {
    // (the blank document of a page made ahead, loaded again, is no page)
    if (!hasShownPage(wc)) return
    s.committed = true
    s.load = undefined
    if (!s.wait) end()
  }
  const onStop = (): void => {
    const w = s.wait
    if (!w) return
    // the load ended without a page: nothing to reload
    if (!s.committed) return clearWait(s)
    clearWait(s)
    // the watch stays on until the reload is made, so a navigation beginning in between still counts
    const startsNow = s.starts
    setImmediate(() => {
      const newer = s.starts !== startsNow
      end()
      if (newer || wc.isDestroyed() || wc.isLoading()) return
      reloadNow(wc, w.hard, w.byPerson)
    })
  }
  wc.on('did-start-navigation', onStart)
  wc.on('did-navigate', onCommit)
  wc.on('did-stop-loading', onStop)
  wc.once('destroyed', end)
}

/** how long a navigation swyr started may still not have begun after a page navigation committed in its place */
export const LOST_START_MS = 400
/** how long the page gets to show it is idle (not running its beforeunload handlers) before a lost navigation is ended */
const IDLE_PING_MS = 300
/** how long a navigation swyr started is watched for that at most */
const START_WATCH_MS = 15000
/** the latest navigation swyr started in each page (an older one's watch ends when a newer one starts) */
const starts = new WeakMap<WebContents, number>()
/** the watch on in each page (one at a time), and the sessions whose downloads end it */
const watches = new WeakMap<WebContents, () => void>()
const downloadSessions = new WeakSet<Electron.Session>()
/** when each page last had a navigation turn into a download */
const downloadedAt = new WeakMap<WebContents, number>()

/**
 * a navigation that turns into a download ends the watch of its page. One listener per session, which lives as long as
 * the session: it is made here, where no page is in scope, as inside watchStart it would keep the first page and its window
 */
function watchDownloads(ses: Electron.Session): void {
  if (downloadSessions.has(ses)) return
  downloadSessions.add(ses)
  ses.on('will-download', (_e, _item, source) => {
    if (!source) return
    downloadedAt.set(source, Date.now())
    watches.get(source)?.()
  })
}

/** resolves true when the page's main frame runs a script within ms (it is not busy in its own handlers) */
function pageIdle(wc: WebContents, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    try {
      wc.mainFrame.executeJavaScript('0').then(
        () => {
          clearTimeout(timer)
          resolve(true)
        },
        () => {
          clearTimeout(timer)
          resolve(false)
        }
      )
    } catch {
      clearTimeout(timer)
      resolve(false)
    }
  })
}

/** input that can make a page navigate (moves and wheels do not) */
const NAVIGATING_INPUT = /^(mouse(Down|Up)|touch(Start|End)|gestureTap|rawKeyDown|key(Down|Up)|char)$/
/** how many times the page is asked again at most because input came meanwhile */
const QUIET_TRIES = 10

/**
 * asks the page whether it is idle (pageIdle) until it answered twice in a row with no click or key press sent to it in
 * between, so that a link such input opened has mostly been seen to start by then. No promise: it resolves false at the
 * first answer that takes longer than IDLE_PING_MS, true after QUIET_TRIES answers whatever input came, and it asks the
 * main frame alone (a click in a frame of another site, whose link opens in the whole tab, is not waited for)
 */
async function pageQuiet(wc: WebContents): Promise<boolean> {
  let inputs = 0
  const onInput = (_e: Electron.Event, input: { type: string }): void => {
    if (NAVIGATING_INPUT.test(input.type)) inputs++
  }
  wc.on('input-event', onInput)
  wc.on('before-mouse-event', onInput)
  try {
    for (let quiet = 0, n = 0; quiet < 2 && n < QUIET_TRIES; n++) {
      const before = inputs
      if (!(await pageIdle(wc, IDLE_PING_MS))) return false
      quiet = inputs === before ? quiet + 1 : 0
    }
    return true
  } finally {
    if (!wc.isDestroyed()) {
      wc.off('input-event', onInput)
      wc.off('before-mouse-event', onInput)
    }
  }
}

/**
 * A navigation swyr starts in the moment a page's own navigation (a form sent, a link followed by script) is about to
 * commit is lost by the engine: the page's navigation commits, swyr's never begins (no request is made, no load
 * fails) and the tab stays loading for ever, as if waiting for a response. swyr's navigation is watched until it
 * begins. It counts as lost only when another navigation committed after it was asked for, nothing at all began in
 * the main frame since it was asked for, the tab is still loading and waiting LOST_START_MS after the commit, swyr
 * started nothing newer there, and the page itself is idle (a page still running slow beforeunload handlers is left to
 * finish). A lost plain address load is then stopped and loaded again (restartLost, at most one request reaches the
 * server); a lost reload, Back or Forward is only stopped (it would act on the page that committed in its place: a
 * reload could send that page's form again, Back would go to the wrong entry), so the tab stays on the page the page
 * itself went to. Any navigation beginning in the main frame (swyr's own, a link the person clicked, the page
 * navigating, an anchor), a download, a Leave question or a newer navigation from swyr ends the watch without
 * touching anything.
 */
function watchStart(wc: WebContents, byPerson: boolean | 'button', load: AddressLoad | undefined): void {
  watches.get(wc)?.()
  const token = (starts.get(wc) ?? 0) + 1
  starts.set(wc, token)
  watchDownloads(wc.session)
  let check: ReturnType<typeof setTimeout> | undefined
  const off = (): void => {
    clearTimeout(check)
    clearTimeout(cap)
    if (watches.get(wc) === off) watches.delete(wc)
    if (wc.isDestroyed()) return
    wc.off('did-start-navigation', onStart)
    wc.off('did-navigate', onCommit)
    wc.off('will-prevent-unload', off)
    wc.off('destroyed', off)
  }
  const onStart = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    // any navigation beginning in the main frame ends the watch: swyr's own (it was not lost), or another one (a link
    // the person clicked, the page navigating), before or after the commit, which is never stopped for an older load.
    // The page's navigation that commits in swyr's place began before swyr's was asked for (a navigation the page
    // starts while swyr's waits is held back: see will-navigate below)
    if (details.isMainFrame) off()
  }
  const lost = (): boolean => !wc.isDestroyed() && starts.get(wc) === token && wc.isLoading() && wc.isWaitingForResponse()
  const onCommit = (): void => {
    clearTimeout(check)
    check = setTimeout(() => {
      try {
        if (!lost()) return off()
        void pageQuiet(wc).then((idle) => {
          // the watch is still on only while nothing started in the main frame
          const on = watches.get(wc) === off
          off()
          try {
            if (!idle || !on || !lost()) return
            // the lost navigation holds the tab (a new load would wait behind it), so it is stopped. A lost reload,
            // Back or Forward stays stopped; an address load starts again once the stop has settled (a load started
            // while it settles is dropped with it), unless something else began meanwhile
            if (!load) return wc.stop()
            restartLost(wc, token, load, byPerson, 1)
          } catch {
            /* the page went away meanwhile */
          }
        })
      } catch {
        off()
      }
    }, LOST_START_MS)
  }
  const cap = setTimeout(off, START_WATCH_MS)
  cap.unref?.()
  wc.on('did-start-navigation', onStart)
  wc.on('did-navigate', onCommit)
  watches.set(wc, off)
  // the page objects: the Leave question decides, and Stay keeps the page as it is
  wc.once('will-prevent-unload', off)
  wc.once('destroyed', off)
}

/** how long a stopped page gets to settle before a lost address load is started again anyway */
const STOP_SETTLE_MS = 500
/** how long a load made again gets to begin before it counts as dropped too */
const RESTART_CHECK_MS = 800
/** how many times a lost address load is made again at most, each only after the one before it never began */
const RESTART_TRIES = 3
/** per page: the navigation (its watch token) whose load made again raised the page's Leave question */
const leaveRaised = new WeakMap<WebContents, number>()

/**
 * stops the lost navigation and, once the page stopped loading, loads its address again, if nothing began in the main
 * frame meanwhile and swyr started nothing newer there. The page is asked first (pageQuiet), so that a link clicked just
 * before is mostly seen to start: one that starts after this load was asked for and before this load begins is refused
 * as older than it, and the engine drops this load for it all the same. The load is made whatever pageQuiet answers.
 * A navigation sends no request before it begins (its
 * did-start-navigation comes first), so the load made again is final as soon as any navigation begins in the main
 * frame, whatever becomes of it (a 204 answer, a download, a page). Only when nothing at all began within
 * RESTART_CHECK_MS and the tab is idle (the engine dropped this load too, which can happen just after a stop) is it
 * made once more, RESTART_TRIES loads in all: the server gets at most one request for the person's one load.
 * A load made again that raises the page's Leave question has not begun either (the page's beforeunload handlers run
 * first): the question ends it all, whatever the answer (Leave lets that load go on, Stay keeps the page for good),
 * and nothing is made again while a Leave question about the page is on screen.
 */
function restartLost(wc: WebContents, token: number, load: AddressLoad, byPerson: boolean | 'button', attempt: number): void {
  let done = false
  let other = false
  let settle: ReturnType<typeof setTimeout> | undefined
  const onStartWhileStopping = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (details.isMainFrame) other = true
  }
  const onStopped = (): void => void setImmediate(go)
  const current = (): boolean =>
    !wc.isDestroyed() && starts.get(wc) === token && !watches.has(wc) && leaveRaised.get(wc) !== token && askingNow !== wc
  function go(): void {
    if (done) return
    done = true
    clearTimeout(settle)
    if (wc.isDestroyed()) return
    wc.off('did-stop-loading', onStopped)
    void pageQuiet(wc).then(loadAgain, loadAgain)
  }
  function loadAgain(): void {
    if (wc.isDestroyed()) return
    wc.off('did-start-navigation', onStartWhileStopping)
    if (other || !current() || wc.isLoading()) return
    // any navigation beginning in the main frame from here on makes this load final
    let begun = false
    const onBegin = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (details.isMainFrame) begun = true
    }
    // the page objects to this load (a Leave question, asked or not): the sequence ends here
    const onObjects = (): void => void leaveRaised.set(wc, token)
    let check: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      clearTimeout(check)
      if (wc.isDestroyed()) return
      wc.off('did-start-navigation', onBegin)
      wc.off('will-prevent-unload', onObjects)
    }
    try {
      wc.on('did-start-navigation', onBegin)
      wc.on('will-prevent-unload', onObjects)
      begin(wc, () => void wc.loadURL(load.url, load.options).catch(() => undefined), byPerson)
      check = setTimeout(() => {
        cleanup()
        try {
          if (begun || attempt >= RESTART_TRIES || !current() || wc.isLoading()) return
          restartLost(wc, token, load, byPerson, attempt + 1)
        } catch {
          /* the page went away meanwhile */
        }
      }, RESTART_CHECK_MS)
    } catch {
      cleanup()
    }
  }
  try {
    settle = setTimeout(go, STOP_SETTLE_MS)
    wc.on('did-start-navigation', onStartWhileStopping)
    wc.once('did-stop-loading', onStopped)
    if (wc.isLoading()) wc.stop()
    else setImmediate(go)
  } catch {
    clearTimeout(settle)
    done = true
    if (!wc.isDestroyed()) {
      wc.off('did-start-navigation', onStartWhileStopping)
      wc.off('did-stop-loading', onStopped)
    }
  }
}

function begin(wc: WebContents, run: () => void, byPerson: boolean | 'button'): void {
  if (wc.isDestroyed()) return
  quietCloses.delete(wc)
  // a page waiting on its own alert, confirm or prompt cannot run its unload handlers: the question goes first
  cancelJsDialogs(wc)
  pending.set(wc, { at: Date.now(), byPerson: byPerson === true })
  if (byPerson) personNavigated(wc)
  if (byPerson === true) actedAt.set(wc, Date.now())
  mainLoads.delete(wc)
  run()
}

/**
 * close a background page to free its memory, only if the page agrees: its beforeunload handlers run (in every
 * frame), and if any of them asks to stay the page stays exactly as it is and nobody is asked. Resolves true once
 * the page is gone, false when it objected or did not answer within waitMs (a page that answers later still stays
 * if it objects).
 */
export function closeUnlessVetoed(wc: WebContents, waitMs = 3000): Promise<boolean> {
  if (wc.isDestroyed()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (closed: boolean, keepMark = false): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      wc.off('destroyed', onDestroyed)
      // a page still running its handlers keeps the mark, so a late objection is honoured too
      if (!keepMark && quietCloses.get(wc) === veto) quietCloses.delete(wc)
      resolve(closed)
    }
    const veto = (): void => finish(false)
    const onDestroyed = (): void => finish(true)
    const timer = setTimeout(() => finish(wc.isDestroyed(), true), waitMs)
    quietCloses.set(wc, veto)
    wc.once('destroyed', onDestroyed)
    wc.close({ waitForBeforeUnload: true })
  })
}

/** swyr's own page that keeps typed work until Save (the style editor) asks too; the others save as you type */
const ASKS_INTERNAL = /^swyr:\/\/styles\/[^/?#]/

/** whether closing this page runs its beforeunload handlers first (every page but swyr's own, except the style editor) */
function runsUnload(wc: WebContents | undefined | null): wc is WebContents {
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return false
  const url = wc.getURL()
  return Boolean((!isInternalUrl(url) || ASKS_INTERNAL.test(url)) && ownerOf(wc))
}

/** whether closing this page waits for it: its beforeunload handlers run, or it is a note or canvas and saves its last edit */
export function closesAsking(wc: WebContents | undefined | null): wc is WebContents {
  return runsUnload(wc) || (isDocumentPage(wc) && Boolean(ownerOf(wc)))
}

/**
 * a note or canvas holds an edit it could not save, so its tab stays: the window the person used last says so, as the page
 * can be one that is not in front there
 */
function sayUnsaved(wc: WebContents): void {
  const holder = tabWindowOf(wc)
  const asked = holder && coreRef?.lastUsed(() => true)
  const what = /^swyr:\/\/canvas\//.test(wc.getURL()) ? 'canvas' : 'note'
  asked?.notice(`A ${what}${holder !== asked ? ' in another window' : ''} is not saved. The message at its top says what to do`)
}

/**
 * close pages the way a browser does: each page's beforeunload handlers run first, and a page that asks to stay
 * gets the Leave question; a note or canvas saves its last edit first, and proceed closes it. Pages are closed one after the other; proceed runs once every one of them is gone, and
 * a Stay ends it there: that page and the ones after it stay open, proceed does not run. before runs ahead of each
 * page's close. Resolves 'closed' once proceed has run, or 'stayed'.
 */
export async function closeAsking(pages: WebContents | WebContents[] | undefined, proceed: () => unknown, before?: () => void): Promise<'closed' | 'stayed'> {
  for (const wc of Array.isArray(pages) ? pages : pages ? [pages] : []) {
    if (!closesAsking(wc)) continue
    before?.()
    if (isDocumentPage(wc)) {
      // it saves its last edit; one that asks which version to keep stays, in front of the person
      if (!(await unsavedDocumentPages([wc])).length) continue
      ownerOf(wc)?.show?.()
      sayUnsaved(wc)
      return 'stayed'
    }
    if ((await closeOne(wc)) === 'stayed') return 'stayed'
  }
  await Promise.resolve(proceed()).catch(() => undefined)
  return 'closed'
}

/** a quit is asking its pages (askPagesBeforeQuit): in test runs a question with no queued answer is Leave then */
let quitAsking = false

/** the quit questions on screen now: aborting takes them down (no answer) */
let quitAbort: AbortController | null = null

/** an urgent quit (the system logs out, an update restarts swyr): the quit's question on screen is taken down */
export function abortQuitQuestions(): void {
  quitAbort?.abort()
  archiveAbort?.abort()
}

/**
 * pages swyr is asking whether they may go (wouldObject): the unload this starts is never let through, and an
 * objection that arrives meanwhile is never put to the person (the asking round does that, once)
 */
const probing = new WeakSet<WebContents>()
/** a page swyr is asking (wouldObject) opens no windows: its handlers run as inside a real unload */
export const pageBeingAsked = (wc: WebContents): boolean => probing.has(wc)
/** the isolated world the main frame's check runs in (out of the page's reach) */
const UNLOAD_CHECK_WORLD = 1071
/** where the check's navigation points: never reached (always held back), and refused for web pages anyway */
const UNLOAD_CHECK_URL = 'swyr://unload-check/'

/**
 * run in the main frame's isolated world: a navigation away, started and held back at once, which makes the engine
 * run the page's real beforeunload handlers (a trusted event, exactly as for a link the person clicked). A listener
 * added last records whether the page's own handlers asked to stay (preventDefault, a returnValue, a string returned
 * from onbeforeunload), then holds the navigation back itself, so the page never unloads; it is removed right after.
 * Answers true or false, or null when the listener did not run (a handler stopped the event).
 */
const MAIN_FRAME_CHECK = `(() => {
  let verdict = null
  const last = (e) => {
    verdict = e.defaultPrevented === true || (typeof e.returnValue === 'string' && e.returnValue !== '')
    e.preventDefault()
    e.returnValue = 'swyr'
  }
  addEventListener('beforeunload', last)
  try { location.href = ${JSON.stringify(UNLOAD_CHECK_URL)} } catch {} finally { removeEventListener('beforeunload', last) }
  return verdict
})()`

/**
 * run in a frame inside the page (the engine runs no beforeunload in other frames for the check above), and in the
 * main frame when the engine ran none: the frame's handlers on an event of swyr's own, and whether one asks to stay
 */
const SUBFRAME_CHECK = `(() => { try { const e = document.createEvent('BeforeUnloadEvent'); e.initEvent('beforeunload', false, true); window.dispatchEvent(e); return e.defaultPrevented === true || (typeof e.returnValue === 'string' && e.returnValue !== '') } catch { return false } })()`

/**
 * whether a page would ask to stay if it were closed now, found without closing it or unloading anything (Chrome
 * asks every tab before it quits the same way, and closes none until all agreed). The main frame's real beforeunload
 * handlers run through a navigation that is always held back; frames inside it are asked on an event of swyr's own, and
 * so is the main frame when the engine ran no handlers there.
 * The engine itself refuses navigations, windows and dialogs from inside a real beforeunload; a navigation the page
 * starts by itself just after (a timer set in its handler) is refused until the person acts in it again, for at most
 * ACTED_MS from the start of the check, and for at most 500 ms after the check when it does not object.
 * unanswered: whether a page that does not answer in time (waitMs for each step, never past the deadline) counts as one
 * that objects.
 */
async function wouldObject(wc: WebContents, waitMs = CLOSE_WAIT_MS, deadline = Infinity, unanswered = false): Promise<boolean> {
  if (wc.isDestroyed()) return false
  cancelJsDialogs(wc)
  probing.add(wc)
  const mark = { at: Date.now(), byPerson: false }
  pending.set(wc, mark)
  let timer: NodeJS.Timeout | undefined
  let objects = false
  const preventedBefore = preventedUnloads.get(wc) ?? 0
  try {
    // each step waits waitMs at most, and never past the deadline shared with the other pages being asked
    const within = <T>(p: Promise<T>, fallback: T): Promise<T> =>
      Promise.race([p.catch(() => fallback), new Promise<T>((r) => (timer = setTimeout(() => r(fallback), Math.max(0, Math.min(waitMs, deadline - Date.now())))))])
    const main = await within(wc.executeJavaScriptInIsolatedWorld(UNLOAD_CHECK_WORLD, [{ code: MAIN_FRAME_CHECK }], false) as Promise<unknown>, unanswered)
    clearTimeout(timer)
    // the listener did not run (a handler stopped the event): the engine's own answer counts, an objection only if
    // the page's handlers asked to stay before it (the held-back unload then came from them)
    objects = main === true || (main === null && (preventedUnloads.get(wc) ?? 0) > preventedBefore)
    // no beforeunload ran at all: the engine refused the navigation (a page that navigated itself too often is
    // held back for a while), so the main frame is asked on an event of swyr's own like the frames inside it
    const unchecked = main !== true && main !== false && !objects
    if (!objects && !wc.isDestroyed()) {
      let frames: WebFrameMain[] = []
      try {
        frames = wc.mainFrame.framesInSubtree.filter((f) => unchecked || f !== wc.mainFrame)
      } catch {
        frames = []
      }
      if (frames.length) {
        const answers = frames.map((f) => {
          try {
            return f.executeJavaScript(SUBFRAME_CHECK).then((v) => v === true, () => false)
          } catch {
            return Promise.resolve(false)
          }
        })
        objects = await within(
          new Promise<boolean>((resolve) => {
            let left = answers.length
            for (const a of answers) void a.then((v) => (v ? resolve(true) : --left === 0 && resolve(false)))
          }),
          unanswered
        )
      }
    }
  } finally {
    clearTimeout(timer)
    probing.delete(wc)
    if (!objects) setTimeout(() => (pending.get(wc) === mark ? void pending.delete(wc) : undefined), 500)
  }
  return objects
}

/**
 * whether a page may object to a close the person did not ask for (automatic archiving), found without a question: its
 * main frame's handlers run as for a close by the person, and a page that does not answer in time counts as one that objects
 */
export async function mayObjectQuietly(wc: WebContents | undefined): Promise<boolean> {
  if (isDocumentPage(wc)) return (await unsavedDocumentPages([wc])).length > 0
  return runsUnload(wc) && (await wouldObject(wc, CLOSE_WAIT_MS, Infinity, true).catch(() => true))
}

/** whether a page may ask before it goes: the person clicked or typed in it since it loaded */
export const actedIn = (wc: WebContents): boolean => runsUnload(wc) && inputAt(wc) > (committedAt.get(wc) ?? 0)

/** the pages of a window that may ask before they go (actedIn) */
function askablePages(w: SwyrWindow, ids: Iterable<string>, into: WebContents[] = []): WebContents[] {
  if (w.closed || w.win.isDestroyed()) return into
  for (const id of ids) {
    const wc = w.tabs.get(id)?.webContents
    if (wc && !into.includes(wc) && actedIn(wc)) into.push(wc)
  }
  return into
}

/**
 * ask pages whether they may go, closing none of them: all of them at once, within one shared time limit (a page that
 * does not answer in time, hung or busy, holds nothing up), then a page whose handlers ask to stay gets the Leave
 * question on its own tab, one after the other in the order given. Resolves true when every page may go (no
 * objection, or Leave), false at the first Stay; nothing has been closed either way. why: 'quit' (with no queued test
 * answer: Leave) or 'window' (Stay); for a window, `question` is told when its Leave question is up and when it is not.
 */
async function askPages(pages: WebContents[], signal: AbortSignal, why: 'quit' | 'window', question?: (up: boolean) => void, forced?: () => boolean): Promise<boolean> {
  const live = pages.filter((wc) => closesAsking(wc))
  const now = Date.now()
  for (const wc of live) actedAt.set(wc, now)
  const deadline = now + ASK_ALL_MS
  const objects = await Promise.all(live.map((wc) => wouldObject(wc, CLOSE_WAIT_MS, deadline).catch(() => false)))
  for (let i = 0; i < live.length; i++) {
    const wc = live[i]
    if (signal.aborted) return true
    if (!objects[i] || !closesAsking(wc)) continue
    question?.(true)
    let leave: boolean | null | 'unshown'
    try {
      leave = await askLeaveLater(wc, signal, why)
    } finally {
      question?.(false)
    }
    const what =
      leave === 'unshown' ? 'the question did not appear in time' : leave === null ? (forced?.() ? 'closed again while asking' : 'taken down unanswered') : `asked before the ${why === 'quit' ? 'quit' : 'window closes'}`
    if (TEST || coreRef?.test) leaveTest.log.push({ url: committedUrl(wc), asked: true, leave: leave !== false, why: what, at: Date.now() })
    if (!wc.isDestroyed()) answeredAt.set(wc, Date.now())
    if (leave === false) return false
  }
  return true
}

/**
 * before swyr quits: every tab page the person clicked or typed in since it loaded (Chromium lets no other page
 * object) is asked whether it may go, one after the other, and none is closed: a page that asks to stay gets the
 * Leave question on its own tab, in a sheet that waits for an answer as long as it takes (the person may have quit
 * and walked away from unsaved work); only an urgent quit takes it down. A Stay calls the quit off and every page
 * stays exactly as it is, with what was typed in it. Resolves true when the quit may go on; the pages are closed
 * with their windows once the quit is certain.
 */
export async function askPagesBeforeQuit(core: Core): Promise<boolean> {
  // a window whose Leave question has been up a while: the quit is the second close, the window goes without it and
  // its pages are not asked again; one that has only just asked keeps its question, and the quit is called off
  const skip = new Set<SwyrWindow>()
  for (const [w, q] of windowQuestions) {
    if (!q.since) continue
    if (!closeAgain(w)) return false
    skip.add(w)
  }
  const pages: WebContents[] = []
  for (const w of core.windows) if (!skip.has(w)) askablePages(w, [...w.tabs.mru, ...core.store.state.items.map((i) => i.id)], pages)
  // an archive question still up is taken down while the quit asks (one question on screen at a time) and asked again
  // when the quit is called off; once the quit goes ahead the archive ends, nothing more archived than its answers allow
  let decided: (goes: boolean) => void = () => undefined
  const decision = new Promise<boolean>((r) => (decided = r))
  quitDecision = decision
  if (archiveQuestion) {
    archiveQuestion.forQuit = true
    archiveQuestion.abort.abort()
  }
  let goes = false
  try {
    if (!pages.length) {
      goes = true
      return true
    }
    quitAsking = true
    quitAbort = new AbortController()
    try {
      goes = await askPages(pages, quitAbort.signal, 'quit')
      return goes
    } finally {
      quitAsking = false
      quitAbort = null
    }
  } finally {
    if (goes) archiveAbort?.abort()
    if (quitDecision === decision) quitDecision = null
    decided(goes)
  }
}

/** the pages of a window that get asked before it closes (none: the window closes at once) */
export function pagesToAskBeforeWindowCloses(w: SwyrWindow): WebContents[] {
  return askablePages(w, [...(w.activeItemId ? [w.activeItemId] : []), ...w.tabs.mru, ...w.tabs.views.keys()])
}

/**
 * before a window closes (its close button, Close Window, Cmd+W on an empty window): its pages are asked the way a
 * tab close asks, none is closed until all agreed. Resolves true when the window may close, false at a Stay (the
 * window and every page in it stay as they are).
 */
export async function askPagesBeforeWindowCloses(w: SwyrWindow): Promise<boolean> {
  const pages = pagesToAskBeforeWindowCloses(w)
  if (!pages.length) return true
  const abort = new AbortController()
  const entry = { since: 0, abort, forced: false }
  windowQuestions.set(w, entry)
  const onGone = (): void => abort.abort()
  w.win.once('closed', onGone)
  try {
    return await askPages(pages, abort.signal, 'window', (up) => (entry.since = up ? Date.now() : 0), () => entry.forced)
  } finally {
    if (windowQuestions.get(w) === entry) windowQuestions.delete(w)
    if (!w.win.isDestroyed()) w.win.off('closed', onGone)
  }
}

/**
 * the person closes a window again (its close button, Close Window, Cmd+W) or quits while its pages are being asked:
 * once its Leave question has been up for CLOSE_AGAIN_MS the question is taken down and the window closes without
 * asking anything more (true); before that the second close does nothing (false)
 */
export function closeAgain(w: SwyrWindow): boolean {
  const q = windowQuestions.get(w)
  if (!q || !q.since || Date.now() - q.since <= CLOSE_AGAIN_MS) return false
  q.forced = true
  q.abort.abort()
  return true
}

/**
 * askPagesBeforeArchive is asking pages (an archive by hand, a space, profile or Live Folder being deleted, a space or
 * an item moving to another profile, a tab of another profile being added to a split, a tab loaded in another window
 * being closed, Import lathe Data): a second one meanwhile is refused
 */
let archiveAskBusy = false

/** the archive asking its pages now: an urgent quit, or a quit that goes ahead, ends it (no answer) */
let archiveAbort: AbortController | null = null
/** the archive question on screen now: a quit takes it down while it asks its own pages (forQuit), then it is asked again */
let archiveQuestion: { abort: AbortController; forQuit: boolean } | null = null
/** a quit asking its pages: resolves whether the quit goes ahead (an archive waits for it before asking anything) */
let quitDecision: Promise<boolean> | null = null

/**
 * before a command of the person takes several tabs away: every page among them the person
 * clicked or typed in since it loaded is asked whether it may go, the way a window close asks, and none is closed
 * here; a page that asks to stay gets the Leave question on its own tab, one tab after the other (a test run with no
 * queued answer: Stay). items: each tab's id and the ids of the pages it shows (a split's panes), in the order they
 * are asked. Each page is asked once at most. A Stay keeps only that tab, and the next tab is asked (with stopAtStay,
 * for a close of all or none, the first Stay ends it and every tab stays). A page that does not answer the check within
 * CLOSE_WAIT_MS (hung or busy) counts as one that does not ask, and its tab may go. A question taken down unanswered
 * (a quit, the window closed) ends it: nothing more is asked, and that tab and every tab after it stay. `only`: the
 * pages of this one window are asked. Note and canvas pages save their last edit first, all together, and a tab with one
 * that asks which version to keep stays, as after a Stay.
 * Resolves the ids that stay (every other tab may go), or null when another archive is still asking its pages (the
 * person is answering that one: this one does nothing).
 */
export async function askPagesBeforeArchive(core: Core, items: Array<{ id: string; pages: string[] }>, stopAtStay = false, only?: SwyrWindow): Promise<Set<string> | null> {
  if (archiveAskBusy) return null
  archiveAskBusy = true
  const stays = new Set<string>()
  const abort = new AbortController()
  archiveAbort = abort
  // a page shown by more than one tab is asked once, and its answer holds for each of them
  const answered = new Map<WebContents, boolean>()
  // every page that may ask is checked first, all of them together within one shared time limit (a hung page costs
  // CLOSE_WAIT_MS once, not once per page); the questions then come one after the other. A page that only became
  // askable later is checked on its own when its turn comes.
  const checks = new Map<WebContents, Promise<boolean>>()
  const check = (wc: WebContents, deadline = Infinity): Promise<boolean> => {
    let c = checks.get(wc)
    if (!c) {
      actedAt.set(wc, Date.now())
      c = wouldObject(wc, CLOSE_WAIT_MS, deadline).catch(() => false)
      checks.set(wc, c)
    }
    return c
  }
  const all: WebContents[] = []
  const asking = (): SwyrWindow[] => (only ? [only] : core.windows)
  for (const it of items) for (const w of asking()) askablePages(w, it.pages, all)
  const deadline = Date.now() + ASK_ALL_MS
  for (const wc of all) if (closesAsking(wc)) void check(wc, deadline)
  try {
    const pagesIn = (it: { pages: string[] }): WebContents[] => asking().flatMap((w) => it.pages.flatMap((id) => w.tabs.get(id)?.webContents ?? []))
    const notes = items.flatMap(pagesIn).filter(isDocumentPage)
    const unsaved = notes.length ? await unsavedDocumentPages(notes) : []
    if (unsaved.length) sayUnsaved(unsaved[0])
    for (let n = 0; n < items.length; n++) {
      const it = items[n]
      if (unsaved.length && pagesIn(it).some((wc) => unsaved.includes(wc))) {
        for (const rest of stopAtStay ? items.slice(n) : [it]) stays.add(rest.id)
        if (stopAtStay) return stays
        continue
      }
      const pages: WebContents[] = []
      for (const w of asking()) askablePages(w, it.pages, pages)
      for (const wc of pages) {
        const before = answered.get(wc)
        if (before === false) {
          stays.add(it.id)
          break
        }
        if (before === true || !closesAsking(wc)) continue
        if (!(await check(wc)) || wc.isDestroyed()) continue
        let leave: boolean | null | 'unshown' = null
        for (;;) {
          // a quit is asking its pages: this question waits for it, and ends unanswered when the quit goes ahead
          if (quitDecision && (await quitDecision)) break
          if (abort.signal.aborted || !closesAsking(wc)) break
          const q = { abort: new AbortController(), forQuit: false }
          const onEnd = (): void => q.abort.abort()
          abort.signal.addEventListener('abort', onEnd, { once: true })
          archiveQuestion = q
          try {
            leave = await askLeaveLater(wc, q.abort.signal, 'archive')
          } finally {
            abort.signal.removeEventListener('abort', onEnd)
            if (archiveQuestion === q) archiveQuestion = null
          }
          // taken down for a quit's question: asked again once the quit is called off
          if (leave !== null || !q.forQuit || abort.signal.aborted) break
          if (TEST || coreRef?.test) leaveTest.log.push({ url: committedUrl(wc), asked: true, leave: false, why: 'taken down while the quit asks', at: Date.now() })
        }
        if (TEST || coreRef?.test) leaveTest.log.push({ url: committedUrl(wc), asked: true, leave: leave === true, why: leave === null ? 'taken down unanswered' : 'asked before archiving', at: Date.now() })
        if (!wc.isDestroyed()) answeredAt.set(wc, Date.now())
        if (leave === true) {
          answered.set(wc, true)
          continue
        }
        if (leave === false && !stopAtStay) {
          // Stay: this tab is kept (its other panes are not asked) and the next tab is asked
          answered.set(wc, false)
          stays.add(it.id)
          break
        }
        for (const rest of items.slice(n)) stays.add(rest.id)
        return stays
      }
    }
    return stays
  } finally {
    archiveAskBusy = false
    if (archiveAbort === abort) archiveAbort = null
  }
}

/**
 * the Leave question about a page, on its tab, asked outside any unload (the page stays as it is meanwhile): true
 * for Leave, false for Stay, null when it was taken down unanswered (an urgent quit, the window gone). It has no
 * time limit: the question waits for the person. Before a window closes, a question that does not reach the screen
 * within SHEET_SHOW_MS is taken down ('unshown': the window closes).
 */
async function askLeaveLater(wc: WebContents, signal: AbortSignal, why: 'quit' | 'window' | 'archive'): Promise<boolean | null | 'unshown'> {
  const owner = ownerOf(wc)
  if (!owner || owner.win.isDestroyed() || signal.aborted) return null
  owner.show?.()
  const limit = new AbortController()
  const stop = (): void => limit.abort()
  signal.addEventListener('abort', stop, { once: true })
  // before an archive: the window closing takes its question down (no answer)
  if (why === 'archive') owner.win.once('closed', stop)
  askingNow = wc
  // before a window closes: a question that is not on screen within SHEET_SHOW_MS (another sheet holds the window, the
  // sheet failed) is taken down, and the window closes ('unshown'), so a window can always be closed. Only where the
  // question is a sheet on that window and the window says when a sheet begins: macOS, with the window on screen and
  // not minimised (the engine shows a question for a hidden or minimised window as a free-standing alert, which
  // gives no such signal). Anywhere else the question waits for an answer, as before.
  const test = TEST || coreRef?.test === true
  const sheetWatched = process.platform === 'darwin' && (test || (owner.win.isVisible() && !owner.win.isMinimized()))
  let shown = why !== 'window' || !sheetWatched
  let unshown = false
  const onShown = (): void => {
    shown = true
  }
  const showTimer = shown
    ? undefined
    : setTimeout(() => {
        if (shown) return
        unshown = true
        limit.abort()
      }, SHEET_SHOW_MS)
  if (!shown) owner.win.once('sheet-begin', onShown)
  const panelGone = panelOpens(owner.win)
  try {
    if (TEST || coreRef?.test) {
      // a test run never puts a dialog on screen: the queued answer, or no answer ('none', until taken down); with
      // nothing queued a quit goes on (Leave) and a window close stays, as a tab close does
      const a = leaveTest.answers.shift()
      if (a === undefined) return why === 'quit'
      if (a !== 'none') return a === 'leave'
      // an unanswered question is on screen at once, unless the test asked for one that never appears
      if (!shown && leaveTest.unshown > 0) leaveTest.unshown--
      else onShown()
      await new Promise<void>((r) => (limit.signal.aborted ? r() : limit.signal.addEventListener('abort', () => r(), { once: true })))
      return unshown ? 'unshown' : null
    }
    const host = hostOf(committedUrl(wc))
    const r = await dialog.showMessageBox(owner.win as Electron.BrowserWindow, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: 'Leave this page?',
      detail: `${host || 'This page'} asks you to stay. Changes you made may not be saved.`,
      signal: limit.signal
    })
    if (unshown) return 'unshown'
    if (limit.signal.aborted) return null
    return r.response === 0
  } catch {
    return unshown ? 'unshown' : null
  } finally {
    clearTimeout(showTimer)
    panelGone()
    if (!owner.win.isDestroyed()) owner.win.off('sheet-begin', onShown)
    if (!owner.win.isDestroyed()) owner.win.off('closed', stop)
    signal.removeEventListener('abort', stop)
    if (askingNow === wc) askingNow = null
  }
}

function closeOne(wc: WebContents): Promise<'closed' | 'stayed'> {
  quietCloses.delete(wc)
  cancelJsDialogs(wc)
  actedAt.set(wc, Date.now())
  pending.set(wc, { at: Date.now(), byPerson: true })
  return new Promise((resolve) => {
    const waiters = closing.get(wc) ?? new Set<(leave: boolean) => void>()
    closing.set(wc, waiters)
    let done = false
    let timer: NodeJS.Timeout | undefined
    const finish = (how: 'closed' | 'stayed'): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      wc.off('destroyed', onDestroyed)
      waiters.delete(onVerdict)
      if (!waiters.size && closing.get(wc) === waiters) closing.delete(wc)
      resolve(how)
    }
    const onDestroyed = (): void => finish('closed')
    // Stay ends the close; once Leave was answered for it, a later objection (a navigation the page starts while it
    // is closing) does not take that back: the close goes on
    let left = false
    const onVerdict = (leave: boolean): void => {
      if (leave) left = true
      else if (!left) finish('stayed')
    }
    // a page that never answers (hung, busy) does not keep its tab open; a question on screen is not a hung page
    const arm = (): void => {
      timer = setTimeout(() => (askingNow === wc ? arm() : finish('closed')), CLOSE_WAIT_MS)
    }
    arm()
    waiters.add(onVerdict)
    wc.once('destroyed', onDestroyed)
    wc.close({ waitForBeforeUnload: true })
  })
}

/** ask the person Leave or Stay about a page, on its window; true only for an explicit Leave */
function askLeave(wc: WebContents, win: BaseWindow): boolean {
  const host = hostOf(committedUrl(wc))
  if (TEST || coreRef?.test) {
    // a test run never puts a dialog on screen: the answer comes from the test's queue, and no answer is Stay (Leave
    // while a quit asks, so a test run always ends)
    const a = leaveTest.answers.shift()
    return a === undefined ? quitAsking : a === 'leave'
  }
  const panelGone = panelOpens(win)
  try {
    const choice = dialog.showMessageBoxSync(win as Electron.BrowserWindow, {
      type: 'question',
      buttons: ['Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: 'Leave this page?',
      detail: `${host || 'This page'} asks you to stay. Changes you made may not be saved.`
    })
    return choice === 0
  } finally {
    panelGone()
  }
}

/** Leave (true) or Stay (false) for an unload the page holds back right now; anything uncertain is Stay */
function decide(wc: WebContents): { leave: boolean; asked: boolean; why: string } {
  if (wc.isDestroyed() || appQuitting()) return { leave: false, asked: false, why: 'gone or quitting' }
  // one question at a time: an objection that arrives while another is on screen is answered Stay
  if (askingNow) return { leave: false, asked: false, why: 'another question is on screen' }
  const owner = ownerOf(wc)
  if (!owner || owner.win.isDestroyed()) return { leave: false, asked: false, why: 'no window to ask in' }
  const now = Date.now()
  const swyrAct = actedAt.get(wc) ?? 0
  // Chromium's rule, held to here too: a page objects only once a person clicked or typed in it (some objections
  // reach main without that, from navigations a page starts while another unload is under way). A close the person
  // asked for is the exception: they are asked, so no page can keep its tab from closing.
  if (inputAt(wc) <= (committedAt.get(wc) ?? 0) && !closing.has(wc)) return { leave: false, asked: false, why: 'nobody clicked or typed in the page' }
  const acted = Math.max(swyrAct, inputAt(wc))
  const last = answeredAt.get(wc)
  // one question per thing the person did: a page that objects again by itself waits for the person to act again
  if (last !== undefined && acted <= last) return { leave: false, asked: false, why: 'already asked since the person last acted' }
  // a page the person is not looking at is not put in front of them, unless the unload is one they asked swyr for
  // that has not begun yet (a close, or a navigation still waiting on the page's handlers)
  const started = pending.get(wc)
  const theirs = closing.has(wc) || Boolean(started?.byPerson && now - started.at < ACTED_MS)
  if (!theirs && !owner.visible) return { leave: false, asked: false, why: 'page out of sight' }
  askingNow = wc
  try {
    if (theirs) owner.show?.()
    return { leave: askLeave(wc, owner.win), asked: true, why: 'asked' }
  } finally {
    askingNow = null
    if (!wc.isDestroyed()) answeredAt.set(wc, Date.now())
  }
}

/** how many unloads each page held back, counted as they come (wouldObject reads it) */
const preventedUnloads = new WeakMap<WebContents, number>()

function onWillPreventUnload(e: Electron.Event, wc: WebContents): void {
  preventedUnloads.set(wc, (preventedUnloads.get(wc) ?? 0) + 1)
  // swyr is asking the page whether it may go (wouldObject): the unload stays held back and nobody is asked here
  if (probing.has(wc)) return
  // a background page being closed to free memory objects: it stays (not calling preventDefault keeps the page)
  const quiet = quietCloses.get(wc)
  let verdict: { leave: boolean; asked: boolean; why: string }
  if (quiet) {
    quietCloses.delete(wc)
    quiet()
    verdict = { leave: false, asked: false, why: 'swyr freeing memory' }
  } else {
    try {
      verdict = decide(wc)
    } catch {
      verdict = { leave: false, asked: false, why: 'error' }
    }
  }
  if (TEST || coreRef?.test) leaveTest.log.push({ url: committedUrl(wc), asked: verdict.asked, leave: verdict.leave, why: verdict.why, at: Date.now() })
  // closes waiting on this page are told
  for (const told of [...(closing.get(wc) ?? [])]) told(verdict.leave)
  // Leave: the one place the page's objection is overridden, for the unload that is under way right now
  if (verdict.leave) {
    e.preventDefault()
    return
  }
  // Stay: the sidebar shows the page that stayed. The person's answer ends whatever swyr had started there, so the
  // page's own navigations are its own again.
  if (verdict.asked) pending.delete(wc)
  revertItemUrl(wc)
}

/** the overlay closed: a dismissed sign-in answers Cancel; one hidden behind another overlay comes back */
export function onDialogOverlayClosed(w: SwyrWindow, closed: { kind: string; promptId?: string } | null): void {
  if (closed?.kind === 'dialog') stopWaiting(w)
  const q = queues.get(w)
  if (!q?.length) return
  const p = closed?.kind === 'dialog' ? q.find((x) => x.id === closed.promptId) : undefined
  // a sign-in taken off screen with its tab keeps waiting; a dismissed one answers Cancel
  if (p && p === parking) return
  if (p) return settle(w, p, { cancelled: true })
  setImmediate(() => {
    if (!w.closed && !w.overlayState) show(w)
  })
}

/** a window closed: what it was still asking is answered no */
export function forgetDialogs(w: SwyrWindow): void {
  dropFor((p) => queues.get(w)?.includes(p) ?? false)
  queues.delete(w)
}

export function respondAuth(w: SwyrWindow | undefined, promptId: string | undefined, creds: { username: string; password: string } | null): boolean {
  const p = w && queues.get(w)?.find((x) => !x.js && !x.hung && (!promptId || x.id === promptId))
  if (!w || !p) return false
  if (creds && tooEarlyForYes(w, p)) return false
  settle(w, p, creds ? { username: creds.username, password: creds.password } : { cancelled: true })
  return true
}

/** answer a page's alert, confirm or prompt: OK (with the text typed for a prompt) or Cancel */
export function respondJs(w: SwyrWindow | undefined, promptId: string | undefined, ok: boolean, text?: string, suppress = false): boolean {
  const p = w && queues.get(w)?.find((x) => x.js && (!promptId || x.id === promptId))
  if (!w || !p) return false
  if (ok && tooEarlyForYes(w, p)) return false
  settle(w, p, { ok, text, suppress })
  return true
}

/** answer the "not responding" sheet: Close ends the page, Wait leaves it be */
export function respondHung(w: SwyrWindow | undefined, promptId: string | undefined, close: boolean): boolean {
  const p = w && queues.get(w)?.find((x) => x.hung && (!promptId || x.id === promptId))
  if (!w || !p) return false
  if (close && tooEarlyForYes(w, p)) return false
  settle(w, p, { ok: close })
  return true
}

/** pages the person closed from the "not responding" sheet: their tab shows a notice instead of reloading */
const closedHung = new WeakSet<WebContents>()
/** whether the renderer that just ended was closed from that sheet; answered once, so a later crash is a crash */
export function takeClosedHung(wc: WebContents): boolean {
  return closedHung.delete(wc)
}
/** how long after Wait the question comes back while the page still does not respond */
export const HUNG_ASK_AGAIN_MS = 30_000

/**
 * a tab's page stopped answering (Chromium's hang monitor) or answers again. The question waits for its tab to be
 * selected and never covers another tab; the rest of swyr keeps working because only that page's renderer is stuck.
 * A page waiting on its own alert, confirm or prompt is not hung. Close crashes that renderer only.
 */
function pageResponsive(wc: WebContents, responsive: boolean): void {
  clearTimeout(hungTimers.get(wc))
  hungTimers.delete(wc)
  if (responsive) {
    dropFor((p) => p.wc === wc && Boolean(p.hung))
    return
  }
  const w = tabWindowOf(wc)
  if (!w || w.closed || wc.isDestroyed() || jsWaiting.has(wc) || appQuitting()) return
  if (queues.get(w)?.some((p) => p.wc === wc && p.hung)) return
  enqueue(w, {
    id: newId('hung'),
    wc,
    // a swyr or extension page has no site to name: the sheet says "This page"
    host: classify(wc)?.role === 'webPage' ? hostOf(committedUrl(wc)) : '',
    realm: '',
    proxy: false,
    callbacks: [],
    hung: {
      reply: (close) => {
        if (wc.isDestroyed()) return
        if (close) {
          closedHung.add(wc)
          wc.forcefullyCrashRenderer()
          return
        }
        // Wait: asked again later if it still does not answer
        hungTimers.set(wc, setTimeout(() => {
          hungTimers.delete(wc)
          if (!wc.isDestroyed() && !wc.isCrashed() && stillHung.has(wc)) pageResponsive(wc, false)
        }, HUNG_ASK_AGAIN_MS))
      }
    }
  })
}
const hungTimers = new WeakMap<WebContents, NodeJS.Timeout>()
/** pages Chromium last reported as not responding (cleared when they respond) */
const stillHung = new WeakSet<WebContents>()
export function noteHung(wc: WebContents, hung: boolean): void {
  if (hung) stillHung.add(wc)
  else stillHung.delete(wc)
  if (!hung) closedHung.delete(wc)
  pageResponsive(wc, !hung)
}

/** a page about to be closed: its open alert, confirm or prompt is answered Cancel first, so the page can unload */
export function cancelJsDialogs(wc: WebContents): void {
  if (jsWaiting.has(wc)) dropFor((p) => p.wc === wc && Boolean(p.js))
}

/** most dialogs one page may ask in a row without the person acting in it, before the rest are answered at once */
const JS_DIALOG_BURST = 30

/**
 * a page's alert(), confirm() or prompt(): asked on a sheet in the tab's window, in swyr's style, the way Chrome asks
 * inside the tab. from: who the sheet names (the page's host, or for a frame of another site inside it that frame's
 * host, both found by main). Resolves with the answer: { ok, text } (text only for a prompt). A page that is not in
 * a tab, that has gone, that the person stopped from showing dialogs, or that asked too often is answered Cancel at once.
 */
function askJs(wc: WebContents, kind: JsDialogKind, message: string, defaultText: string, from: { host: string; embedded: boolean; native?: boolean }): Promise<{ ok: boolean; text: string | null }> {
  return new Promise((resolve) => {
    const w = windowOf(wc)
    if (!w || w.closed || wc.isDestroyed() || jsWaiting.has(wc) || jsSuppressed.has(wc) || probing.has(wc) || appQuitting()) return resolve({ ok: false, text: null })
    const burst = jsBursts.get(wc)
    const acted = inputAt(wc)
    if (burst && burst.since >= acted && burst.count >= JS_DIALOG_BURST) return resolve({ ok: false, text: null })
    jsBursts.set(wc, burst && burst.since >= acted ? { since: burst.since, count: burst.count + 1 } : { since: Date.now(), count: 1 })
    // from the second dialog of the page onward the sheet offers to stop them (per tab, until it navigates)
    const asked = (jsAsked.get(wc) ?? 0) + 1
    jsAsked.set(wc, asked)
    jsWaiting.add(wc)
    enqueue(w, {
      id: newId('page'),
      wc,
      host: from.host,
      realm: '',
      proxy: false,
      callbacks: [],
      js: { kind, message, defaultText, embedded: from.embedded, offerSuppress: asked > 1, native: from.native === true, reply: (ok, text) => resolve({ ok, text }) }
    })
  })
}
/** dialogs a page asked since the person last clicked or typed in it (a page looping on alert() is cut off) */
const jsBursts = new WeakMap<WebContents, { since: number; count: number }>()
/** how many dialogs the tab's page asked since the tab last navigated */
const jsAsked = new WeakMap<WebContents, number>()
/**
 * tabs whose page the person stopped from showing dialogs, with the site it was stopped for. It holds for that tab
 * and site until the tab shows a page of another site, or the person navigates the tab through swyr (byPerson in
 * lastCommit below): a page reloading itself or going elsewhere on its own site keeps it. Closing the tab ends it.
 */
const jsSuppressed = new WeakMap<WebContents, string>()
/** tabs whose main-frame navigation under way was started by the person through swyr (not by the page) */
const personNavigation = new WeakSet<WebContents>()
/** the last main-frame document each tab committed: whether the person started that navigation through swyr */
const lastCommit = new WeakMap<WebContents, { byPerson: boolean; site: string }>()

/**
 * the main-frame navigation a tab committed last (read in a did-navigate listener added after this module's): whether
 * the person started it through swyr (for example Reload, the address field, the Back and Forward commands, a trackpad
 * swipe between pages) rather than the page, and the page's site. The mouse Back and Forward buttons in the page do not
 * count as the person here.
 */
export function committedNavigation(wc: WebContents): { byPerson: boolean; site: string } | undefined {
  return lastCommit.get(wc)
}

/** the site of a page for the stop-dialogs choice: scheme and registrable domain (with port), or the whole origin */
export function siteKey(url: string): string {
  const parts = addressParts(url)
  if (parts) return `${url.slice(0, url.indexOf(':'))}://${parts.site}`.toLowerCase()
  try {
    return new URL(url).origin
  } catch {
    return url
  }
}

/** the host a frame's origin names ('' for an opaque origin such as a sandboxed frame) */
function originHost(origin: string): string {
  if (!origin || origin === 'null') return ''
  return hostOf(origin)
}

/**
 * who a dialog from this frame of a tab's page is shown as, decided here in main from the frame itself: the main
 * frame and frames of the same origin speak for the page (its host); a frame of another origin is "an embedded page
 * at" its own host. null: the frame is gone.
 */
export function dialogAttribution(wc: WebContents, frame: WebFrameMain | null | undefined): { host: string; embedded: boolean } | null {
  if (!frame || wc.isDestroyed()) return null
  let top: WebFrameMain
  let topOrigin: string
  let frameOrigin: string
  let frameUrl: string
  try {
    top = wc.mainFrame
    if (frame === top || frame.parent === null) return { host: hostOf(committedUrl(wc)), embedded: false }
    topOrigin = top.origin
    frameOrigin = frame.origin
    frameUrl = frame.url
  } catch {
    return null
  }
  if (frameOrigin && frameOrigin !== 'null' && frameOrigin === topOrigin) return { host: hostOf(committedUrl(wc)), embedded: false }
  return { host: originHost(frameOrigin) || (frameOrigin === 'null' ? '' : hostOf(frameUrl)), embedded: true }
}

const holds = (view: View, wc: WebContents): boolean => (view as Partial<WebContentsView>).webContents === wc || view.children.some((v) => holds(v, wc))

/**
 * whether a page has no tab and is in no window, so that nobody can see it: for example an extension's sign-in page
 * without interaction, or a side panel set for one tab while another tab is in front. A tab in the background is not one
 * of them, nor is a page with a window of its own (an extension's popup).
 */
function outOfSight(wc: WebContents): boolean {
  // the developer tools have a window that is not in the list
  if (tabWindowOf(wc) || wc.getURL().startsWith('devtools:')) return false
  // (BrowserWindow.fromWebContents still names the window a view was taken out of)
  return !BaseWindow.getAllWindows().some((w) => !w.isDestroyed() && ((w as Partial<BrowserWindow>).webContents === wc || holds(w.contentView, wc)))
}

interface RunDialogInfo {
  frame?: WebFrameMain | null
  dialogType?: string
  messageText?: string
  defaultPromptText?: string
}
type RunDialogCallback = (success: boolean, userInput: string) => void
type RunDialogListener = (info: RunDialogInfo, callback: RunDialogCallback) => void
/** dialogs asked through Electron's own path whose answer must no longer be sent (Electron cancelled them) */
const nativeCancelled = new WeakMap<WebContents, number>()

/**
 * Electron's own alert/confirm path, which every frame without swyr's page preload takes (frames inside a page:
 * preloads run in the main frame only). Electron answers it with a native message box (and prompt() with null);
 * for a tab's web page swyr asks on its sheet instead, with the frame's host found from the frame Electron names.
 * A page with no tab that is in no window is answered Cancel at once: Electron's box would come up out of nowhere, with
 * words the page chose. Anything else (swyr's own pages, extension pages) keeps Electron's handling. Electron emits these as internal
 * events on the webContents ('-run-dialog' and '-cancel-dialogs'); if a later Electron stops emitting them, frames
 * fall back to Electron's own handling, as before.
 */
function takeFrameDialogs(wc: WebContents): void {
  const ee = wc as unknown as {
    listeners(name: string): RunDialogListener[]
    removeAllListeners(name: string): void
    on(name: string, fn: (...a: unknown[]) => void): void
  }
  let electrons: RunDialogListener[]
  try {
    electrons = ee.listeners('-run-dialog')
  } catch {
    return
  }
  if (!electrons.length) return
  ee.removeAllListeners('-run-dialog')
  const fallback = (info: RunDialogInfo, callback: RunDialogCallback): void => {
    for (const fn of electrons) fn.call(wc, info, callback)
  }
  ee.on('-run-dialog', (...a: unknown[]) => {
    const info = (a[0] ?? {}) as RunDialogInfo
    const callback = a[1] as RunDialogCallback
    if (typeof callback !== 'function') return
    const kind = info.dialogType
    const s = wc.isDestroyed() ? null : classify(wc)
    const answer = (ok: boolean, text: string): void => {
      try {
        if (!wc.isDestroyed()) callback(ok, text)
      } catch {
        /* the frame is gone */
      }
    }
    if (!s || s.role !== 'webPage' || (kind !== 'alert' && kind !== 'confirm' && kind !== 'prompt')) {
      if (!wc.isDestroyed() && outOfSight(wc)) return answer(false, '')
      return fallback(info, callback)
    }
    const from = dialogAttribution(wc, info.frame)
    if (!from) return answer(false, '')
    // Chrome gives a frame of another site no prompt(): it gets null, without a sheet
    if (from.embedded && kind === 'prompt') return answer(false, '')
    const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
    const epoch = nativeCancelled.get(wc) ?? 0
    void askJs(wc, kind, text(info.messageText, 10000), text(info.defaultPromptText, 10000), { ...from, native: true }).then((r) => {
      if ((nativeCancelled.get(wc) ?? 0) !== epoch) return
      answer(r.ok, r.ok && kind === 'prompt' ? (r.text ?? '') : '')
    })
  })
  // Electron cancels the dialogs of a page it is navigating away from or closing: the sheet goes, and no answer is sent
  ee.on('-cancel-dialogs', () => {
    nativeCancelled.set(wc, (nativeCancelled.get(wc) ?? 0) + 1)
    if (jsWaiting.has(wc)) dropFor((p) => p.wc === wc && p.js?.native === true)
  })
}

export function installPageDialogs(core: Core): void {
  if (coreRef) return
  coreRef = core
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  core.commands.register('auth.respond', ({ w }, p) => {
    const username = str(p.username)
    const creds = p.cancel === true || username === undefined ? null : { username: username.slice(0, 1024), password: (str(p.password) ?? '').slice(0, 1024) }
    return respondAuth(w, str(p.promptId), creds)
  })
  core.commands.register('page.hungRespond', ({ w }, p) => respondHung(w, str(p.promptId), p.close === true))
  core.commands.register('page.dialogRespond', ({ w }, p) => respondJs(w, str(p.promptId), p.ok === true, str(p.text)?.slice(0, 100000), p.suppress === true))
  onSyncLater('swyr:jsDialog', ['webPage'], (sender, kind, message, defaultText) => {
    if (kind !== 'alert' && kind !== 'confirm' && kind !== 'prompt') return null
    const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
    return askJs(sender.wc, kind, text(message, 10000), text(defaultText, 10000), { host: hostOf(sender.url) || hostOf(committedUrl(sender.wc)), embedded: false })
  })
  app.on('web-contents-created', (_e, wc) => {
    takeFrameDialogs(wc)
    wc.on('will-prevent-unload', (e) => onWillPreventUnload(e, wc))
    wc.on('will-navigate', (e) => {
      // the navigation wouldObject starts to run the page's beforeunload is never let through
      if (e.url.startsWith(UNLOAD_CHECK_URL)) {
        e.preventDefault()
        return
      }
      if (!e.isMainFrame) return
      // a navigation the page starts by itself while one swyr started is still waiting (on the page's beforeunload
      // handlers, or a Leave answer) does not take its place, unless the person clicked or typed in the page since
      const since = pending.get(wc)?.at
      if (since !== undefined && Date.now() - since < ACTED_MS && inputAt(wc) <= since) {
        e.preventDefault()
        return
      }
      quietCloses.delete(wc)
      // a link the person clicked since the last Cancel (a page reloading itself is not the person)
      const cancelled = cancelledAuth.get(wc)
      if (cancelled && gestureAt(wc) > cancelled.at) personNavigated(wc)
    })
    wc.on('did-start-navigation', (details) => {
      if (!details.isMainFrame) return
      if (!details.isSameDocument && PAGE_LOADING.test(details.url)) {
        // who started the navigation that will commit next: the person through swyr, or the page (or swyr by itself)
        if (!details.initiator && pending.get(wc)?.byPerson) personNavigation.add(wc)
        else personNavigation.delete(wc)
      }
      // the navigation swyr started has begun (one the page started names the frame that started it)
      if (!details.initiator) pending.delete(wc)
      if (!details.isSameDocument) mainNavigation.set(wc, sansHash(details.url))
    })
    wc.on('did-navigate', (_e, url) => {
      committedAt.set(wc, Date.now())
      closedHung.delete(wc)
      // a new page in the tab: its first dialog has no "show more" choice. Stopped dialogs stay stopped on the same
      // site unless the person navigated the tab (a page cannot undo the choice by reloading itself)
      jsAsked.delete(wc)
      lastCommit.set(wc, { byPerson: personNavigation.has(wc), site: siteKey(url) })
      const stopped = jsSuppressed.get(wc)
      if (stopped !== undefined && (personNavigation.has(wc) || siteKey(url) !== stopped)) jsSuppressed.delete(wc)
      personNavigation.delete(wc)
      pending.delete(wc)
    })
    wc.on('did-redirect-navigation', (details) => {
      if (details.isMainFrame) mainNavigation.set(wc, sansHash(details.url))
    })
    const navigationOver = (): void => void mainNavigation.delete(wc)
    wc.on('did-navigate', navigationOver)
    wc.on('did-stop-loading', navigationOver)
  })
  app.on('login', (event, wc, details, authInfo, callback) => {
    const w = wc && !wc.isDestroyed() ? windowOf(wc) : undefined
    // requests with no tab behind them (service workers, extension pages) are cancelled as before
    if (!wc || !w || w.closed) return
    // only the page the tab is going to may ask: a request that is a navigation, to the URL the tab's main frame is
    // navigating to right now. Sub-resources and frames get the server's 401 and no dialog.
    if (!details.isRequestForNavigation || mainNavigation.get(wc) !== sansHash(details.url)) return
    const host = authInfo.port && !/:\d+$/.test(authInfo.host) ? `${authInfo.host}:${authInfo.port}` : authInfo.host
    const realm = String(authInfo.realm ?? '').slice(0, 200)
    const proxy = authInfo.isProxy === true
    // cancelled before for this tab, and the person has not navigated it since: the request fails without asking
    if (cancelledAuth.get(wc)?.keys.has(authKey(proxy, host))) return
    event.preventDefault()
    const same = queues.get(w)?.find((p) => p.wc === wc && p.host === host && p.realm === realm && p.proxy === proxy)
    if (same) {
      same.callbacks.push(callback)
      return
    }
    enqueue(w, { id: newId('auth'), wc, host, realm, proxy, callbacks: [callback] })
  })
}
