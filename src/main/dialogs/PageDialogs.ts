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
import { app, dialog, type BaseWindow, type WebContents, type WebFrameMain } from 'electron'
import type { DialogOverlay } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify, onSyncLater } from '../security/IpcGuard'
import { newId } from '../util/id'
import { gestureAt, inputAt } from '../security/UserGesture'
import { isInternalUrl } from '../protocol/Protocol'
import { appQuitting } from '../util/QuitGuard'
import { addressParts } from '@shared/address'

interface AuthPrompt {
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
  /** 'none': the question is left unanswered (until its time limit, or an urgent quit takes it down) */
  answers: [] as Array<'leave' | 'stay' | 'none'>,
  log: [] as Array<{ url: string; asked: boolean; leave: boolean; why: string; at: number }>
}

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
  const itemId = windowOf(p.wc)?.tabs.idOf(p.wc)
  if (p.hung) return { kind: 'dialog', dialog: 'pageHung', promptId: p.id, host: p.host, itemId }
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
  if (head) w.openOverlay(overlayFor(head))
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
  else if (!q.some((x) => x !== p && selected(w, x))) w.openOverlay(overlayFor(p))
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
  if (wasShowing) w.closeOverlay()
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
  const url = committedUrl(wc)
  if (!url || isInternalUrl(url)) return
  for (const w of core.windows) {
    const id = w.closed ? undefined : w.tabs.idOf(wc)
    const item = id ? core.store.state.items.find((i) => i.id === id) : undefined
    if (item && item.url !== url) core.store.update(() => (item.url = url))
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
 * page, a reload after a crash or a style change). 'button': the mouse Back or Forward button in the page; its click
 * already counts as the person acting in the page, and the page is the one on screen.
 */
export function startNavigation(wc: WebContents, run: () => void, byPerson: boolean | 'button' = true): void {
  quietCloses.delete(wc)
  // a page waiting on its own alert, confirm or prompt cannot run its unload handlers: the question goes first
  cancelJsDialogs(wc)
  pending.set(wc, { at: Date.now(), byPerson: byPerson === true })
  if (byPerson) personNavigated(wc)
  if (byPerson === true) actedAt.set(wc, Date.now())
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

/** whether closing this page runs its beforeunload handlers first (every page but swyr's own) */
export function closesAsking(wc: WebContents | undefined | null): wc is WebContents {
  return Boolean(wc && !wc.isDestroyed() && !wc.isCrashed() && !isInternalUrl(wc.getURL()) && ownerOf(wc))
}

/**
 * close pages the way a browser does: each page's beforeunload handlers run first, and a page that asks to stay
 * gets the Leave question. Pages are closed one after the other; proceed runs once every one of them is gone, and
 * a Stay ends it there: that page and the ones after it stay open, proceed does not run. Resolves 'closed' once
 * proceed has run, or 'stayed'.
 */
export async function closeAsking(pages: WebContents | WebContents[] | undefined, proceed: () => unknown): Promise<'closed' | 'stayed'> {
  for (const wc of Array.isArray(pages) ? pages : pages ? [pages] : []) {
    if (closesAsking(wc) && (await closeOne(wc)) === 'stayed') return 'stayed'
  }
  await Promise.resolve(proceed()).catch(() => undefined)
  return 'closed'
}

/** a quit is asking its pages (askPagesBeforeQuit): in test runs a question with no queued answer is Leave then */
let quitAsking = false

/**
 * before swyr quits: every tab page the person clicked or typed in since it loaded (Chromium lets no other page
 * object) is closed the way a tab close is, one after the other, so one that asks to stay gets the Leave question
 * on its own tab. A Stay calls the quit off: that page and the ones not reached yet stay exactly as they are (pages
 * already closed by a Leave come back when their tab is shown). Resolves true when the quit may go on.
 */
/** how long a quit's Leave question may stay unanswered before the quit goes on (the page is left, as with Leave) */
export const QUIT_QUESTION_MS = TEST && Number(process.env.SWYR_TEST_QUIT_QUESTION_MS) > 0 ? Number(process.env.SWYR_TEST_QUIT_QUESTION_MS) : 30000
/**
 * pages a quit is closing: their objection is not answered inside the unload (a question there holds the whole app
 * until it is answered) but after it, in a question with a time limit that an urgent quit can take down
 */
const quitObjections = new WeakMap<WebContents, () => void>()
/** the quit questions on screen now: aborting takes them down (no answer) */
let quitAbort: AbortController | null = null

/** an urgent quit (the system logs out, an update restarts swyr): the quit's question on screen is taken down */
export function abortQuitQuestions(): void {
  quitAbort?.abort()
}

export async function askPagesBeforeQuit(core: Core): Promise<boolean> {
  const pages: WebContents[] = []
  for (const w of core.windows) {
    if (w.closed || w.win.isDestroyed()) continue
    for (const id of [...w.tabs.mru, ...core.store.state.items.map((i) => i.id)]) {
      const wc = w.tabs.get(id)?.webContents
      if (wc && !pages.includes(wc) && closesAsking(wc) && inputAt(wc) > (committedAt.get(wc) ?? 0)) pages.push(wc)
    }
  }
  if (!pages.length) return true
  quitAsking = true
  quitAbort = new AbortController()
  try {
    for (const wc of pages) {
      if (quitAbort.signal.aborted) return true
      if (closesAsking(wc) && (await closeForQuit(wc, quitAbort.signal)) === 'stayed') return false
    }
    return true
  } finally {
    quitAsking = false
    quitAbort = null
  }
}

/**
 * close one page for a quit, the way a tab close is, except that the page's objection gets its question after the
 * unload was held back: Leave (or no answer within QUIT_QUESTION_MS, or an urgent quit) closes it without asking
 * again, Stay keeps it
 */
function closeForQuit(wc: WebContents, signal: AbortSignal): Promise<'closed' | 'stayed'> {
  quietCloses.delete(wc)
  cancelJsDialogs(wc)
  actedAt.set(wc, Date.now())
  return new Promise((resolve) => {
    let done = false
    let timer: NodeJS.Timeout | undefined
    const finish = (how: 'closed' | 'stayed'): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      quitObjections.delete(wc)
      wc.off('destroyed', onDestroyed)
      resolve(how)
    }
    const onDestroyed = (): void => finish('closed')
    // a page that never runs its handlers (hung, busy) does not hold the quit
    timer = setTimeout(() => finish('closed'), CLOSE_WAIT_MS)
    quitObjections.set(wc, () => {
      clearTimeout(timer)
      void askQuitLeave(wc, signal).then((leave) => {
        if (TEST || coreRef?.test) leaveTest.log.push({ url: committedUrl(wc), asked: true, leave: leave !== false, why: leave === null ? 'no answer in time' : 'asked', at: Date.now() })
        if (!wc.isDestroyed()) answeredAt.set(wc, Date.now())
        if (leave === false) {
          revertItemUrl(wc)
          return finish('stayed')
        }
        if (wc.isDestroyed()) return finish('closed')
        // Leave: closed without its handlers running again
        timer = setTimeout(() => finish('closed'), CLOSE_WAIT_MS)
        wc.close()
      })
    })
    wc.once('destroyed', onDestroyed)
    wc.close({ waitForBeforeUnload: true })
  })
}

/**
 * the quit's Leave question about a page, on its tab: true for Leave, false for Stay, null when it went unanswered
 * for QUIT_QUESTION_MS or an urgent quit took it down
 */
async function askQuitLeave(wc: WebContents, signal: AbortSignal): Promise<boolean | null> {
  const owner = ownerOf(wc)
  if (!owner || owner.win.isDestroyed() || signal.aborted) return null
  owner.show?.()
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(), QUIT_QUESTION_MS)
  const stop = (): void => limit.abort()
  signal.addEventListener('abort', stop, { once: true })
  askingNow = wc
  try {
    if (TEST || coreRef?.test) {
      // a test run never puts a dialog on screen: the queued answer, Leave when none is queued, or no answer
      const a = leaveTest.answers.shift()
      if (a !== 'none') return a !== 'stay'
      await new Promise<void>((r) => (limit.signal.aborted ? r() : limit.signal.addEventListener('abort', () => r(), { once: true })))
      return null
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
    if (limit.signal.aborted) return null
    return r.response === 0
  } catch {
    return null
  } finally {
    clearTimeout(timer)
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

function onWillPreventUnload(e: Electron.Event, wc: WebContents): void {
  // a page a quit is closing: the unload is held back (the page stays for now) and its question follows, with a
  // time limit, outside the unload
  const forQuit = quitObjections.get(wc)
  if (forQuit && !quietCloses.has(wc)) {
    quitObjections.delete(wc)
    forQuit()
    return
  }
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
  settle(w, p, creds ? { username: creds.username, password: creds.password } : { cancelled: true })
  return true
}

/** answer a page's alert, confirm or prompt: OK (with the text typed for a prompt) or Cancel */
export function respondJs(w: SwyrWindow | undefined, promptId: string | undefined, ok: boolean, text?: string, suppress = false): boolean {
  const p = w && queues.get(w)?.find((x) => x.js && (!promptId || x.id === promptId))
  if (!w || !p) return false
  settle(w, p, { ok, text, suppress })
  return true
}

/** answer the "not responding" sheet: Close ends the page, Wait leaves it be */
export function respondHung(w: SwyrWindow | undefined, promptId: string | undefined, close: boolean): boolean {
  const p = w && queues.get(w)?.find((x) => x.hung && (!promptId || x.id === promptId))
  if (!w || !p) return false
  settle(w, p, { ok: close })
  return true
}

/** pages the person closed from the "not responding" sheet: their tab shows a notice instead of reloading */
const closedHung = new WeakSet<WebContents>()
export function wasClosedHung(wc: WebContents): boolean {
  return closedHung.has(wc)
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
  const w = windowOf(wc)
  if (!w || w.closed || wc.isDestroyed() || jsWaiting.has(wc) || appQuitting()) return
  if (queues.get(w)?.some((p) => p.wc === wc && p.hung)) return
  enqueue(w, {
    id: newId('hung'),
    wc,
    host: hostOf(committedUrl(wc)),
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
    if (!w || w.closed || wc.isDestroyed() || jsWaiting.has(wc) || jsSuppressed.has(wc) || appQuitting()) return resolve({ ok: false, text: null })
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
 * and site until the tab shows a page of another site, or the person navigates the tab through swyr (Reload, the
 * address field, Back): a page reloading itself or going elsewhere on its own site keeps it. Closing the tab ends it.
 */
const jsSuppressed = new WeakMap<WebContents, string>()
/** tabs whose main-frame navigation under way was started by the person through swyr (not by the page) */
const personNavigation = new WeakSet<WebContents>()
/** the last main-frame document each tab committed: whether the person started that navigation through swyr */
const lastCommit = new WeakMap<WebContents, { byPerson: boolean; site: string }>()

/**
 * the main-frame navigation a tab committed last (read in a did-navigate listener added after this module's): whether
 * the person started it through swyr (Reload, the address field, Back) rather than the page, and the page's site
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
 * Anything else (swyr's own pages, extension pages) keeps Electron's handling. Electron emits these as internal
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
    if (!s || s.role !== 'webPage' || (kind !== 'alert' && kind !== 'confirm' && kind !== 'prompt')) return fallback(info, callback)
    const answer = (ok: boolean, text: string): void => {
      try {
        if (!wc.isDestroyed()) callback(ok, text)
      } catch {
        /* the frame is gone */
      }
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
