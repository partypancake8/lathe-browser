// Permission prompts. A web page that asks for notifications, location, camera, microphone, MIDI, clipboard
// reading, pointer lock and the like gets a prompt in its window's overlay (OverlayState kind 'permission') with
// Allow and Block. The answer is remembered per site (settings.sitePermissions, or in memory for private windows),
// a prompt nobody answers in 60 seconds is denied, and closing the prompt without answering denies once.
// A prompt that ran out its time keeps the site quiet: the same site asking for the same thing in the same profile
// is denied without a prompt for QUIET_AFTER_TIMEOUT_MS, so a page cannot put the question straight back up.
// A screen sharing picker takes a Share only for itself (its promptId) and only once it has been on screen for
// PICKER_ARM_MS, so the second click of a double click, landing on the next picker as it appears, answers nothing.
// A prompt is on screen only while the tab that asked is in front in its window: a background tab's question waits
// for the person to go to that tab (its time limit starts then), and goes away when that tab navigates or closes.
// An extension's question about its optional permissions is the exception: its time limit runs from when it was asked.
// A local file's answer is never stored for "file://" (every local file): it holds for that tab's document of that
// exact file only.
import { app as electronApp, webContents as allWebContents, type Session, type WebContents } from 'electron'
import type { PermissionOverlay, ScreenSource, SitePermission } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { PermissionDecision } from '@shared/types'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify, onSync } from '../security/IpcGuard'
import { newId } from '../util/id'
import { appForLink, externalOpenKind, neverAppScheme, schemeOf } from '../security/urlPolicy'
import { handOffAppLink } from '../commands/appLinks'
import { gestureAt, hasGesture, takeGesture } from '../security/UserGesture'
import { appLinkDecision, checkPolicy, decisions, dropFileDecisions, isPrivateSession, markPrivateSession, onDecisionChange, originOf, permissionsFor, remembered, requestPolicy, setAppLinkDecision, setDecision, setNeverAppSchemes } from './SiteSettings'
import { attachWebShare } from './WebShare'
import { captureClosed, captureGrant, documentOf, mediaKinds, requestFrame } from '../media/CaptureGrants'
import { useSystemPicker } from './ScreenShare'
import { committedNavigation, siteKey } from '../dialogs/PageDialogs'
import { hasPermission } from '../extensions/api/common'

setNeverAppSchemes(neverAppScheme)

export const PROMPT_TIMEOUT_MS = 60_000
/** after a prompt timed out: how long the same site, asking for the same thing, is denied without a prompt */
export const QUIET_AFTER_TIMEOUT_MS = 10 * 60_000
/** how long a screen sharing picker is on screen before Share can answer it */
export const PICKER_ARM_MS = 500

/** the prompt time limit; test runs may shorten it (SWYR_PROMPT_TIMEOUT_MS) */
function promptTimeoutMs(): number {
  const v = Number(process.env.SWYR_PROMPT_TIMEOUT_MS)
  return process.env.SWYR_TEST === '1' && Number.isFinite(v) && v > 0 ? v : PROMPT_TIMEOUT_MS
}

/** per profile session: `${origin} ${perms}` to when its prompt timed out */
const quiet = new WeakMap<Session, Map<string, number>>()
const quietKey = (origin: string, perms: readonly string[]): string => `${origin} ${[...perms].sort().join(',')}`

function quieted(ses: Session, origin: string, perms: readonly string[]): boolean {
  const m = quiet.get(ses)
  const at = m?.get(quietKey(origin, perms))
  if (at === undefined) return false
  if (Date.now() - at < QUIET_AFTER_TIMEOUT_MS) return true
  m!.delete(quietKey(origin, perms))
  return false
}

/** a prompt ran out its time: settle it as a denial and keep its site quiet for a while */
function timedOut(w: SwyrWindow, prompt: Prompt): void {
  const q = queues.get(w)
  if (!q?.includes(prompt)) return
  let m = quiet.get(prompt.ses)
  if (!m) quiet.set(prompt.ses, (m = new Map()))
  m.set(quietKey(prompt.origin, prompt.perms), Date.now())
  // the site reads "denied" while it is kept quiet (Chrome's embargo does the same)
  sendPageState(prompt.origin)
  settle(w, prompt, false, false)
}

export type PageState = 'granted' | 'denied' | 'prompt'

/**
 * the permission names a page can query (navigator.permissions, Notification.permission) that swyr answers itself,
 * with the Electron permission each stands for. Electron's check handler can only say yes or no, and no reads as
 * "denied" in the page; the page preload (src/preload/page.ts) shows these states instead.
 */
const PAGE_NAMES: Record<string, { permission: string; media?: string }> = {
  notifications: { permission: 'notifications' },
  camera: { permission: 'media', media: 'video' },
  microphone: { permission: 'media', media: 'audio' },
  geolocation: { permission: 'geolocation' },
  'clipboard-read': { permission: 'clipboard-read' },
  midi: { permission: 'midi' },
  'idle-detection': { permission: 'idle-detection' },
  'window-management': { permission: 'window-management' },
  'local-fonts': { permission: 'local-fonts' },
  // a page that calls a service on this Mac (a sign-in app's local check) reads "prompt" until the site is decided,
  // as in Chrome, not "denied" while its request goes through
  'local-network-access': { permission: 'local-network-access' },
  'local-network': { permission: 'local-network' },
  'loopback-network': { permission: 'loopback-network' }
}

/**
 * what a page of this origin is told about each permission: "granted" exactly when the permission check says yes,
 * "denied" for a stored Block, a site kept quiet after an unanswered prompt, or a permission swyr never gives,
 * and "prompt" when asking would show swyr's prompt. Only a report: nothing is granted from it.
 */
export function pageState(core: Core, ses: Session, origin: string): Record<string, PageState> {
  const out: Record<string, PageState> = {}
  for (const [name, { permission, media }] of Object.entries(PAGE_NAMES)) {
    if (checkPolicy(core, permission, origin, media, ses)) {
      out[name] = 'granted'
      continue
    }
    const types = media ? [media] : undefined
    const perms = permissionsFor(permission, types)
    out[name] = requestPolicy(permission, origin, types) === 'ask' && remembered(decisions(core, origin, ses), perms) === null && !quieted(ses, origin, perms) ? 'prompt' : 'denied'
  }
  return out
}

/** a site's decisions changed: every open page of that origin gets its new state (main frames only) */
function sendPageState(origin: string): void {
  const core = coreRef
  if (!core || !origin) return
  for (const wc of allWebContents.getAllWebContents()) {
    if (wc.isDestroyed() || originOf(wc.getURL()) !== origin || classify(wc)?.role !== 'webPage') continue
    try {
      wc.mainFrame.send('swyr:permState', pageState(core, wc.session, origin))
    } catch {
      /* the page is going away */
    }
  }
}

let pageStateWired = false
/** the page preload asks for its own state when it starts: only a tab's main frame, for the origin it shows */
function wirePageState(core: Core): void {
  if (pageStateWired) return
  pageStateWired = true
  onSync('swyr:permState', ['webPage'], (sender) => {
    const origin = originOf(sender.url)
    return origin ? pageState(core, sender.wc.session, origin) : null
  })
  onDecisionChange((origin) => sendPageState(origin))
}

const LABELS: Record<SitePermission, string> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  notifications: 'show notifications',
  location: 'know your location',
  clipboard: 'see text and images you copy',
  midi: 'use your MIDI devices',
  pointerLock: 'hide and lock your pointer',
  keyboardLock: 'capture your keyboard',
  idleDetection: 'know when you are away',
  windowManagement: 'manage windows on your displays',
  localFonts: 'use the fonts on this Mac',
  localNetwork: 'connect to devices on your network',
  popups: 'open pop-ups',
  screen: 'share your screen',
  debugger: 'control and read this tab with the debugger',
  apps: 'open apps on this Mac'
}

export function describePermissions(perms: SitePermission[]): string {
  const parts = perms.map((p) => LABELS[p] ?? p)
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '')
}

interface Prompt {
  id: string
  wc: WebContents
  ses: Session
  origin: string
  perms: SitePermission[]
  callbacks: Array<(allow: boolean, choice?: string) => void>
  /** the time limit, started when the prompt first appears on screen */
  timer?: NodeJS.Timeout
  /** a screen sharing picker: what the page may share, and whether it asked for audio */
  sources?: ScreenSource[]
  audio?: boolean
  /** an extension asks: its answer is kept by remember (with the extension's settings), not per site */
  extension?: { id: string; name: string; iconDataUrl?: string }
  remember?: (allow: boolean) => void
  /** an app link: the app it opens */
  app?: string
  /** an app link from a frame of another site: the host of the page around it */
  embeddedIn?: string
  /** when the prompt last appeared on screen (0: not yet) */
  shownAt: number
  /** the tab's main-frame document when it asked (CaptureGrants.documentOf): a prompt does not outlive it */
  document?: number
  /** a local file asks: its path, shown in place of a site */
  file?: string
}

const queues = new Map<SwyrWindow, Prompt[]>()
let coreRef: Core | null = null

function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin
  } catch {
    return origin
  }
}

function overlayFor(p: Prompt): Omit<PermissionOverlay, 'seq'> {
  return {
    kind: 'permission',
    promptId: p.id,
    origin: p.origin,
    host: p.file ? p.file.slice(p.file.lastIndexOf('/') + 1) || p.file : hostOf(p.origin),
    ...(p.file ? { file: p.file } : {}),
    permission: p.perms[0],
    permissions: p.perms,
    incognito: isPrivateSession(p.ses),
    ...(p.sources ? { sources: p.sources, audio: Boolean(p.audio) } : {}),
    ...(p.extension ? { extension: p.extension, host: p.extension.name } : {}),
    ...(p.app ? { app: p.app } : {}),
    ...(p.embeddedIn ? { embeddedIn: p.embeddedIn } : {})
  }
}

/** the tab is in front in its window: the selected tab, or a pane of the split on screen */
function inFront(w: SwyrWindow, wc: WebContents): boolean {
  if (w.closed || wc.isDestroyed()) return false
  const id = w.tabs.idOf(wc)
  return Boolean(id) && (w.focusedItemId() === id || w.activeItemId === id || w.tabs.visible().includes(id as string))
}

/** put up the first prompt whose tab is in front; prompts of background tabs wait for their tab */
function show(w: SwyrWindow): void {
  const head = queues.get(w)?.find((p) => inFront(w, p.wc))
  if (!head || w.closed) return
  if (w.overlayState?.kind === 'permission' && w.overlayState.promptId === head.id) return
  head.shownAt = Date.now()
  if (!head.timer) {
    head.timer = setTimeout(() => timedOut(w, head), promptTimeoutMs())
    head.timer.unref?.()
  }
  w.openOverlay(overlayFor(head))
}

/** a prompt taken off screen because its tab went to the background: it waits, unanswered */
let parking: string | null = null

/** the window's tabs changed: a prompt whose tab left the front waits; one whose tab came to the front appears */
function refresh(w: SwyrWindow): void {
  const q = queues.get(w)
  if (!q?.length || w.closed) return
  const o = w.overlayState
  if (o?.kind === 'permission') {
    const current = q.find((p) => p.id === o.promptId)
    if (!current || inFront(w, current.wc)) return
    parking = current.id
    try {
      w.closeOverlay(false)
    } finally {
      parking = null
    }
  }
  if (!w.overlayState || w.overlayState.kind === 'toast') show(w)
}

/**
 * settle a prompt: every request waiting on it gets the answer; remember: store the decision for the site.
 * A screen picker is allowed only with a choice among the sources it offered.
 */
function settle(w: SwyrWindow, prompt: Prompt, allow: boolean, remember: boolean, choice?: string): void {
  const q = queues.get(w) ?? []
  const i = q.indexOf(prompt)
  if (i < 0) return
  if (prompt.sources) {
    if (allow && !prompt.sources.some((src) => src.id === choice)) return
    // nothing is remembered from the picker itself: ScreenShare.ts lists the site once a stream was handed over
    remember = false
  }
  q.splice(i, 1)
  if (!q.length) queues.delete(w)
  clearTimeout(prompt.timer)
  if (remember && prompt.remember) prompt.remember(allow)
  else if (remember && coreRef) for (const perm of prompt.perms) setDecision(coreRef, prompt.origin, perm, allow ? 'allow' : 'deny', prompt.ses)
  for (const cb of prompt.callbacks.splice(0)) {
    try {
      cb(allow, allow ? choice : undefined)
    } catch {
      /* the page went away */
    }
  }
  if (w.closed) return
  const showing = w.overlayState?.kind === 'permission' && w.overlayState.promptId === prompt.id
  if (q.length) {
    if (showing || !w.overlayState) show(w)
  } else if (showing) {
    w.closeOverlay()
  }
}

/** permission.respond: answer the prompt on screen in this window (or the one named by promptId); choice: the source a screen picker shares */
export function respond(w: SwyrWindow | undefined, allow: boolean, promptId?: string, remember = true, choice?: string): boolean {
  if (!w) return false
  const q = queues.get(w)
  // with no promptId: the prompt on screen
  const onScreen = w.overlayState?.kind === 'permission' ? w.overlayState.promptId : undefined
  const prompt = q?.find((p) => p.id === (promptId ?? onScreen))
  if (!prompt) return false
  if (allow && prompt.sources) {
    if (!prompt.sources.some((src) => src.id === choice)) return false
    // Share answers only the picker it names, while that picker is the one on screen and has been for a moment
    const showing = w.overlayState?.kind === 'permission' && w.overlayState.promptId === prompt.id
    if (!promptId || !showing || !prompt.shownAt || Date.now() - prompt.shownAt < PICKER_ARM_MS) return false
  }
  settle(w, prompt, allow, remember, choice)
  return true
}

/** the window's overlay closed: a dismissed prompt denies once; a prompt hidden behind another overlay comes back */
export function onOverlayClosed(w: SwyrWindow, closed: { kind: string; promptId?: string } | null): void {
  const q = queues.get(w)
  if (!q?.length) return
  if (closed?.kind === 'permission' && closed.promptId !== parking) {
    const prompt = q.find((p) => p.id === closed.promptId)
    if (prompt) return settle(w, prompt, false, false)
  }
  setImmediate(() => {
    if (!w.closed && !w.overlayState) show(w)
  })
}

/** the window closed or a page went away: deny what it was still asking */
function dropFor(match: (p: Prompt) => boolean): void {
  for (const [w, q] of [...queues]) for (const p of [...q]) if (match(p)) settle(w, p, false, false)
}

export function pendingPrompts(w: SwyrWindow): number {
  return queues.get(w)?.length ?? 0
}

function ask(
  wc: WebContents,
  ses: Session,
  origin: string,
  perms: SitePermission[],
  callback: (allow: boolean, choice?: string) => void,
  picker?: { sources: ScreenSource[]; audio: boolean },
  opts?: { app?: string; embeddedIn?: string; remember?: (allow: boolean) => void; file?: string }
): void {
  const app = opts?.app
  const sender = classify(wc)
  const w = sender?.w
  // only pages in tabs ask; anything else (extension popups, hidden pages) is denied
  if (!w || sender.role !== 'webPage') return callback(false)
  // a prompt for the same thing ran out its time a moment ago
  if (quieted(ses, origin, perms)) return callback(false)
  const q = queues.get(w) ?? []
  const same = picker ? undefined : q.find((p) => p.wc === wc && p.origin === origin && p.perms.join() === perms.join() && p.app === app)
  if (same) {
    same.callbacks.push(callback)
    return
  }
  const prompt: Prompt = {
    id: newId('perm'),
    wc,
    ses,
    origin,
    perms,
    callbacks: [callback],
    shownAt: 0,
    document: documentOf(wc),
    ...(picker ? { sources: picker.sources, audio: picker.audio } : {}),
    ...(app ? { app } : {}),
    ...(opts?.embeddedIn ? { embeddedIn: opts.embeddedIn } : {}),
    ...(opts?.remember ? { remember: opts.remember } : {}),
    ...(opts?.file ? { file: opts.file } : {})
  }
  q.push(prompt)
  queues.set(w, q)
  if (!watched.has(wc)) {
    watched.add(wc)
    wc.once('destroyed', () => dropFor((p) => p.wc === wc))
    wc.on('did-start-navigation', (details) => {
      // a page that goes elsewhere takes its prompts with it; a navigation to an app link (which never replaces the
      // page) leaves the prompt up, so the question on screen is never swapped for another one
      if (details.isMainFrame && !details.isSameDocument && PAGE_LOADING_SCHEMES.has(schemeOf(details.url))) dropFor((p) => p.wc === wc)
    })
    // a question the old page asked while the navigation was under way goes once the new document is in: its answer
    // could only reach the new page (the tab's document count moved on in CaptureGrants first)
    wc.on('did-navigate', () => dropFor((p) => p.wc === wc && p.document !== undefined && p.document !== documentOf(wc)))
  }
  if (!w.overlayState || w.overlayState.kind === 'toast' || q.length === 1) show(w)
}

const watched = new WeakSet<WebContents>()
/** schemes a navigation of the page itself loads (anything else is handed to another app or refused) */
const PAGE_LOADING_SCHEMES = new Set(['http', 'https', 'file', 'about', 'data', 'blob', 'swyr', 'chrome-extension', 'view-source', 'chrome', 'devtools'])

/**
 * an extension asks to use a powerful API on a tab (the debugger API): the prompt shows in the tab's window, names the
 * extension, and Allow or Block is kept by remember. Closing it without answering denies this once. Pending
 * questions of the tab go when it closes or navigates, like a site's.
 */
export function askExtension(
  w: SwyrWindow,
  wc: WebContents,
  extension: { id: string; name: string; iconDataUrl?: string },
  perm: SitePermission,
  remember: (allow: boolean) => void,
  callback: (allow: boolean) => void,
  opts?: { deadline?: boolean }
): void {
  if (w.closed || wc.isDestroyed()) return callback(false)
  const origin = `chrome-extension://${extension.id}`
  if (quieted(wc.session, origin, [perm])) return callback(false)
  const q = queues.get(w) ?? []
  const same = q.find((p) => p.wc === wc && p.origin === origin && p.perms.join() === perm)
  if (same) {
    same.callbacks.push(callback)
    return
  }
  const prompt: Prompt = {
    id: newId('perm'),
    wc,
    ses: wc.session,
    origin,
    perms: [perm],
    callbacks: [callback],
    shownAt: 0,
    extension,
    remember
  }
  q.push(prompt)
  queues.set(w, q)
  // a prompt not tied to what its tab is doing (an extension's optional permissions) has its time limit from now: it
  // is refused and removed when nobody answers, even if it never came on screen (its tab went to the background)
  if (opts?.deadline) {
    prompt.timer = setTimeout(() => timedOut(w, prompt), promptTimeoutMs())
    prompt.timer.unref?.()
  }
  if (!watched.has(wc)) {
    watched.add(wc)
    wc.once('destroyed', () => dropFor((p) => p.wc === wc))
    wc.on('did-start-navigation', (details) => {
      // a page that goes elsewhere takes its prompts with it; a navigation to an app link (which never replaces the
      // page) leaves the prompt up, so the question on screen is never swapped for another one
      if (details.isMainFrame && !details.isSameDocument && PAGE_LOADING_SCHEMES.has(schemeOf(details.url))) dropFor((p) => p.wc === wc)
    })
  }
  if (!w.overlayState || w.overlayState.kind === 'toast' || q.length === 1) show(w)
}

/**
 * a page asked to share its screen, a window or a tab: show the picker (the prompt with a list of sources) and hand
 * the chosen source id to done, or null when the person cancels, closes it, or nobody answers. The caller has
 * already checked the site, the page and the user action.
 */
export function askScreen(wc: WebContents, ses: Session, origin: string, sources: ScreenSource[], audio: boolean, done: (choice: string | null) => void): void {
  ask(wc, ses, origin, ['screen'], (allow, choice) => done(allow && choice ? choice : null), { sources, audio })
}

/** how soon after one hand-off the same tab may hand off the next app link (a page that loops is not a stream of launches) */
export const APP_LINK_INTERVAL_MS = 1000
const lastAppLink = new WeakMap<WebContents, number>()
/** the tabs with an app link prompt up: a link asking while it is up is dropped, never queued or swapped in */
const pendingAppLink = new WeakSet<WebContents>()
/**
 * app link prompts the person dismissed (closed without Allow or Block) in this tab, by origin and scheme: when the
 * last one was dismissed and how many were. The same site and scheme asks again only after a new click or key press
 * in the page, and not at all after APP_LINK_DISMISS_LIMIT dismissals. It holds through the page's own reloads and
 * its navigations on the same site (a page cannot clear it without the person), and ends when the person navigates
 * the tab through swyr (Reload, the address field, Back), the tab shows another site, or the tab closes.
 */
const dismissedAppLinks = new WeakMap<WebContents, { site: string; keys: Map<string, { at: number; count: number }> }>()
export const APP_LINK_DISMISS_LIMIT = 2
const visitWatched = new WeakSet<WebContents>()

function noteAppLinkDismissed(wc: WebContents, key: string): void {
  let m = dismissedAppLinks.get(wc)
  if (!m) dismissedAppLinks.set(wc, (m = { site: siteKey(wc.getURL()), keys: new Map() }))
  const d = m.keys.get(key)
  m.keys.set(key, { at: Date.now(), count: (d?.count ?? 0) + 1 })
  if (visitWatched.has(wc)) return
  visitWatched.add(wc)
  // a new document in the tab: what was dismissed holds unless the person navigated the tab or it shows another site
  // (PageDialogs tells the person's navigations from the page's own; its listener runs before this one)
  wc.on('did-navigate', (_e, url) => {
    const held = dismissedAppLinks.get(wc)
    if (!held) return
    const nav = committedNavigation(wc)
    if (!nav || nav.byPerson || siteKey(url) !== held.site) dismissedAppLinks.delete(wc)
  })
}

/** whether a dismissed prompt for this site and scheme may come back now (it uses up the click or key press) */
function mayAskAgain(wc: WebContents, key: string, requestingUrl: string | undefined): boolean {
  const d = dismissedAppLinks.get(wc)?.keys.get(key)
  if (!d) return true
  if (d.count >= APP_LINK_DISMISS_LIMIT) return false
  // a click or key press in the page made after the dismissal (the dismissal itself happened in swyr, not the page)
  return gestureAt(wc) > d.at && takeGesture(wc, requestingUrl)
}

/**
 * a page asked to open an app link. The common app schemes (mail, phone, meetings...) go to macOS straight after a
 * click or key press in the frame that asks. Any other scheme an installed app handles (a sign-in app's "open the
 * app" step, often without a click) is asked about first in the window's prompt, "open <app>", as Chrome does.
 * Allow or Block is remembered for the site that asks (a frame's own origin) and that link scheme only; a remembered
 * Allow opens the app without a prompt only right after a click or key press in the page, and asks again otherwise.
 * Allow opens exactly the link the prompt was shown for; links arriving while it is up are dropped.
 * A frame of another site names both sites in the prompt. The page itself is never navigated away, reloaded or
 * replaced. Never: a scheme that runs commands, mounts volumes or opens a terminal, an editor or System Settings,
 * swyr's own or the engine's schemes, local files or scripts.
 */
function openAppLink(core: Core, wc: WebContents | null, ses: Session, url: string | undefined, requestingUrl: string | undefined): void {
  if (!wc || wc.isDestroyed() || !url) return
  const sender = classify(wc)
  if (!sender?.w || sender.role !== 'webPage') return
  if (externalOpenKind(url, true) === 'app') {
    if (!takeGesture(wc, requestingUrl)) return
    void core.commands.run('link.openExternal', { url }, sender.w).catch(() => undefined)
    return
  }
  const app = appForLink(url, (u) => electronApp.getApplicationNameForProtocol(u), core.test)
  if (!app) return
  const scheme = schemeOf(url)
  // the site that asks is the frame's own; the page around it is read here too, never taken from the page
  const origin = originOf(requestingUrl || wc.getURL())
  if (!/^https?:\/\//.test(origin)) return
  const top = originOf(wc.getURL())
  const embeddedIn = top && top !== origin ? hostOf(top) : undefined
  const handOff = (link: string): void => {
    lastAppLink.set(wc, Date.now())
    void handOffAppLink(core, link)
  }
  // a prompt is up in this tab: this link is dropped (Allow there opens the link it names, nothing else)
  if (pendingAppLink.has(wc)) return
  const decided = appLinkDecision(core, origin, scheme, ses)
  if (decided === 'deny') return
  const key = `${origin} ${scheme}`
  if (decided === 'allow' && takeGesture(wc, requestingUrl)) {
    // a remembered Allow goes straight through, but not twice within APP_LINK_INTERVAL_MS (a page that loops is not a
    // stream of launches): the second one asks instead of being dropped without a word
    if (Date.now() - (lastAppLink.get(wc) ?? 0) >= APP_LINK_INTERVAL_MS) return handOff(url)
  } else if (!mayAskAgain(wc, key, requestingUrl)) return
  if (quieted(ses, origin, ['apps'])) return
  pendingAppLink.add(wc)
  let answered = false
  ask(
    wc,
    ses,
    origin,
    ['apps'],
    (allow) => {
      pendingAppLink.delete(wc)
      // Allow opens the link the prompt named (the person said so: no interval); closing it without an answer is a
      // dismissal, which keeps the same question down for a while
      if (allow && !wc.isDestroyed()) handOff(url)
      else if (!allow && !answered && !wc.isDestroyed()) noteAppLinkDismissed(wc, key)
    },
    undefined,
    {
      app,
      ...(embeddedIn ? { embeddedIn } : {}),
      remember: (allow) => {
        answered = true
        setAppLinkDecision(core, origin, scheme, allow ? 'allow' : 'deny', ses)
      }
    }
  )
}

/** a local file's answers: per tab, for one document of one file only; never stored */
const fileAnswers = new WeakMap<WebContents, { document: number | undefined; file: string; site: Partial<Record<SitePermission, PermissionDecision>> }>()

/** the path of a file: URL (no query or fragment), or '' */
function filePathOf(url: string): string {
  try {
    const u = new URL(url)
    return u.protocol === 'file:' ? decodeURIComponent(u.pathname) : ''
  } catch {
    return ''
  }
}

function fileDecisions(wc: WebContents, file: string): Partial<Record<SitePermission, PermissionDecision>> {
  const a = fileAnswers.get(wc)
  return a && a.file === file && a.document === documentOf(wc) ? a.site : {}
}

function setFileDecisions(wc: WebContents, file: string, perms: SitePermission[], value: PermissionDecision): void {
  if (wc.isDestroyed()) return
  const site = { ...fileDecisions(wc, file) }
  for (const p of perms) site[p] = value
  fileAnswers.set(wc, { document: documentOf(wc), file, site })
}

let tabChangesWired = false
/** prompts follow their tabs (store changes come after every tab switch); grants once stored for every file go */
function wireTabChanges(core: Core): void {
  if (tabChangesWired) return
  tabChangesWired = true
  dropFileDecisions(core)
  core.store.onChange(() => {
    for (const w of [...queues.keys()]) refresh(w)
  })
}

/** install the prompting permission handlers on a profile session */
export function attachPermissions(core: Core, ses: Session, incognito: boolean): void {
  coreRef = core
  if (incognito) markPrivateSession(ses)
  wirePageState(core)
  wireTabChanges(core)
  attachWebShare()
  ses.setPermissionRequestHandler((wc, permission, answer, details) => {
    // a camera or microphone grant (asked, remembered or by policy) is told to the tab's capture indicator on its way
    // to the page; the answer itself is unchanged, except while the person stopped this page visit from the row
    const kinds = mediaKinds(permission, (details as { mediaTypes?: string[] }).mediaTypes)
    const frame = requestFrame(details)
    // the document the request came from: an answer that arrives after the main frame left it grants nothing
    const document = documentOf(wc)
    const callback = (allow: boolean): void => {
      // screen sharing goes on to swyr's picker, which tells the indicator once a stream is handed over; the macOS
      // picker never reports back (Electron does not say whether a stream was handed over or the picker cancelled),
      // so with it the grant here is the only signal
      if (permission === 'display-capture' && !useSystemPicker(core)) return answer(allow && !captureClosed(wc) && documentOf(wc) === document)
      answer(kinds ? captureGrant(wc, kinds, frame, allow, document) : allow)
    }
    // a link to another app (mailto:, tel:, zoommtg:...) clicked in a page goes to link.openExternal, which hands
    // the short list of app schemes to macOS; Electron is never allowed to open it on its own
    if (permission === 'openExternal') {
      openAppLink(core, wc, ses, (details as { externalURL?: string }).externalURL, details.requestingUrl)
      return callback(false)
    }
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    let origin = originOf(details.requestingUrl || wc?.getURL())
    if (isClipboardRead(permission)) {
      const top = details.isMainFrame !== false ? origin : originOf(wc && !wc.isDestroyed() ? wc.getURL() : '')
      const rule = clipboardReadRule(ses, origin, top)
      if (typeof rule === 'boolean') return callback(rule)
      // an extension or swyr page framed in a web page: the web page's own state decides (and its prompt asks)
      origin = rule
    }
    const policy = requestPolicy(permission, origin, mediaTypes)
    if (policy !== 'ask') return callback(policy === 'allow')
    // screen sharing: only a web page in a tab, right after a click or key press in it, on a site not set to Block.
    // Nothing is granted here: the picker that follows (swyr's, or the macOS one) asks every time
    if (permission === 'display-capture') {
      // the user action is only looked at here; the display media handler uses it up (ScreenShare.ts). Nothing is
      // recorded either: the macOS picker never tells swyr whether anything was shared, and a cancelled picker must
      // not leave the site listed as allowed
      return callback(screenGate(core, wc, ses, origin, details.requestingUrl, false))
    }
    const perms = permissionsFor(permission, mediaTypes)
    if (origin === 'file://') {
      // a local file: only this tab's answer for this document of this exact file, never one for every file
      if (!wc || wc.isDestroyed()) return callback(false)
      const file = filePathOf(details.requestingUrl || wc.getURL())
      if (!file) return callback(false)
      const known = remembered(fileDecisions(wc, file), perms)
      if (known !== null) return callback(known)
      return ask(wc, ses, origin, perms, callback, undefined, { file, remember: (allow) => setFileDecisions(wc, file, perms, allow ? 'allow' : 'deny') })
    }
    const known = remembered(decisions(core, origin, ses), perms)
    if (known !== null) return callback(known)
    if (!wc || wc.isDestroyed()) return callback(false)
    ask(wc, ses, origin, perms, callback)
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const mediaType = (details as { mediaType?: string }).mediaType
    let origin = originOf(requestingOrigin)
    if (isClipboardRead(permission)) {
      const d = details as { isMainFrame?: boolean; embeddingOrigin?: string }
      const top = d.isMainFrame !== false || !d.embeddingOrigin ? origin : originOf(d.embeddingOrigin)
      const rule = clipboardReadRule(ses, origin, top)
      if (typeof rule === 'boolean') return rule
      origin = rule
    }
    return checkPolicy(core, permission, origin, mediaType, ses)
  })
}

const isClipboardRead = (permission: string): boolean => permission === 'clipboard-read' || permission === 'deprecated-sync-clipboard-read'

/** swyr's own pages that read the clipboard: the canvas (pasting copied shapes and images); no other swyr page does */
const CLIPBOARD_READ_PAGES = new Set(['canvas'])

/**
 * Reading the clipboard, for extension pages and swyr's own pages (web pages keep the usual per-site prompt):
 *  - a top-level page of an extension (a tab, its popup, side panel or offscreen document, or a frame of its own
 *    inside one) reads without a prompt only when the extension declares "clipboardRead" (in its manifest or granted
 *    later); without it, never;
 *  - swyr's own pages read only where they use it (CLIPBOARD_READ_PAGES), top-level;
 *  - an extension or swyr page framed in a page of another origin gains nothing from being one: the page it is in
 *    decides (its origin is returned, so a web page's own remembered answer or prompt applies).
 * origin: the frame that asks; top: the top document of its page. Returns the decision, or the origin to decide for.
 */
function clipboardReadRule(ses: Session, origin: string, top: string): boolean | string {
  const special = (o: string): boolean => o.startsWith('chrome-extension://') || o.startsWith('swyr://')
  if (!special(origin)) return origin
  const who = top && top !== origin ? top : origin
  if (who.startsWith('chrome-extension://')) {
    const ext = ses.extensions.getExtension(who.slice('chrome-extension://'.length))
    return Boolean(ext) && hasPermission(ext!, 'clipboardRead')
  }
  if (who.startsWith('swyr://')) return CLIPBOARD_READ_PAGES.has(who.slice('swyr://'.length))
  return who || false
}

/**
 * whether a page may go on to the screen sharing picker (the picker itself is the question). The click or key press
 * must have been in the frame that asks (requesterUrl: its URL) or one that speaks for it (UserGesture.ts), not
 * anywhere in the tab; take: use the action up, so one click opens one picker.
 */
export function screenGate(core: Core, wc: WebContents | null | undefined, ses: Session, origin: string, requesterUrl: string | undefined, take: boolean): boolean {
  if (!wc || wc.isDestroyed() || !/^https?:\/\//.test(origin)) return false
  const sender = classify(wc)
  if (!sender?.w || sender.role !== 'webPage') return false
  if (decisions(core, origin, ses).screen === 'deny') return false
  if (quieted(ses, origin, ['screen'])) return false
  return take ? takeGesture(wc, requesterUrl) : hasGesture(wc, requesterUrl)
}

/** swyr's own UI session (shell, overlay): clipboard writes and fullscreen only */
export function attachUiPermissions(ses: Session): void {
  const ok = new Set(['clipboard-sanitized-write', 'fullscreen'])
  const dev = process.env.ELECTRON_RENDERER_URL ? originOf(process.env.ELECTRON_RENDERER_URL) : ''
  const ours = (url: string): boolean => {
    const o = originOf(url)
    return o.startsWith('swyr:') || (Boolean(dev) && o === dev)
  }
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => callback(ok.has(permission) && ours(details.requestingUrl)))
  ses.setPermissionCheckHandler((_wc, permission, origin) => ok.has(permission) && ours(origin))
}

/** a window closed: its pending prompts are denied */
export function forgetWindow(w: SwyrWindow): void {
  dropFor((p) => queues.get(w)?.includes(p) ?? false)
  queues.delete(w)
}
