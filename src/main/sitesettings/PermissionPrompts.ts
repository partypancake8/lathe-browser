// Permission prompts. A web page that asks for notifications, location, camera, microphone, MIDI, clipboard
// reading, pointer lock and the like gets a prompt in its window's overlay (OverlayState kind 'permission') with
// Allow and Block. The answer is remembered per site (settings.sitePermissions, or in memory for private windows),
// a prompt nobody answers in 60 seconds is denied, and closing the prompt without answering denies once.
// A prompt that ran out its time keeps the site quiet: the same site asking for the same thing in the same profile
// is denied without a prompt for QUIET_AFTER_TIMEOUT_MS, so a page cannot put the question straight back up.
// A screen sharing picker takes a Share only for itself (its promptId) and only once it has been on screen for
// PICKER_ARM_MS, so the second click of a double click, landing on the next picker as it appears, answers nothing.
// A prompt is on screen only while the tab that asked is in front in its window: a background tab's question waits
// for the person to go to that tab, and goes away when that tab navigates or closes.
// A prompt does not take the place of another overlay of its window (the command bar, an editor, a page's dialog, the
// sign-in sheet; free() has the exceptions), nor come up while a panel counted in NativePanels.ts is up on its window:
// it waits, and comes up when that closes, if its tab is in front then. One that another overlay was opened over comes
// back in the same way. Panels that are not counted (a page's file chooser, for example) hold nothing back.
// The time limit starts anew each time the prompt comes up, and when a counted panel over it is gone (startTime).
// When its site is set to Block for what it asks meanwhile, a page's question is refused.
// A local file's answer is never stored for "file://" (every local file): it holds for that tab's document of that
// exact file only.
// A frame of another site is never answered for by what its site was allowed as a page of its own (SiteSettings.ts,
// decisionsAt): it asks, and its prompt names both its own site and the page it is embedded in.
import { app as electronApp, webContents as allWebContents, webFrameMain, type BaseWindow, type Session, type WebContents, type WebFrameMain } from 'electron'
import type { DialogOverlay, PermissionOverlay, ScreenSource, SiteInfo, SitePermission } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { PermissionDecision } from '@shared/types'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify, onSync } from '../security/IpcGuard'
import { newId } from '../util/id'
import { appForLink, externalOpenKind, neverAppScheme, schemeOf } from '../security/urlPolicy'
import { handOffAppLink } from '../commands/appLinks'
import { gestureAt, hasGesture, inputAt, takeGesture } from '../security/UserGesture'
import {
  allowFrameAppLink,
  appLinkDecisionAt,
  checkPolicy,
  decisions,
  decisionsAt,
  dropFileDecisions,
  forgetFrameAnswer,
  forgetFrameAnswers,
  frameAnswersOf,
  isPrivateSession,
  keepsFrameAnswers,
  markPrivateSession,
  onDecisionChange,
  originOf,
  permissionsFor,
  remembered,
  requestPolicy,
  scopeOf,
  setAppLinkDecision,
  setDecision,
  setFrameDecision,
  setNeverAppSchemes,
  type FrameAnswer,
  type Place
} from './SiteSettings'
import { attachWebShare } from './WebShare'
import { policyRefuses, tellFrame } from './FrameStates'
import { captureClosed, captureGrant, documentOf, mediaKinds, requestFrame } from '../media/CaptureGrants'
import { useSystemPicker } from './ScreenShare'
import { committedNavigation, siteKey } from '../dialogs/PageDialogs'
import { hasPermission } from '../extensions/api/common'
import { onPanelsGone, panelOver } from '../windows/NativePanels'
import { capExtensionName, plainName } from '@shared/extensionAsks'

setNeverAppSchemes(neverAppScheme)

export const PROMPT_TIMEOUT_MS = 60_000
/** after a prompt timed out: how long the same site, asking for the same thing, is denied without a prompt */
export const QUIET_AFTER_TIMEOUT_MS = 10 * 60_000
/** how many questions a tab's pages may have waiting; what they ask for beyond that is refused */
export const MAX_WAITING = 8
/** how long a screen sharing picker is on screen before Share can answer it */
export const PICKER_ARM_MS = 500

/** the prompt time limit; test runs may shorten it (SWYR_PROMPT_TIMEOUT_MS) */
function promptTimeoutMs(): number {
  const v = Number(process.env.SWYR_PROMPT_TIMEOUT_MS)
  return process.env.SWYR_TEST === '1' && Number.isFinite(v) && v > 0 ? v : PROMPT_TIMEOUT_MS
}

/** per profile session: `${scope} ${perms}` (scopeOf: the site, or the site in a frame on a page) to when its prompt timed out */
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

/** a deleted profile (an import can bring its session back) or a closed private window: the sites kept quiet there are forgotten */
export function forgetQuietSites(ses: Session): void {
  quiet.delete(ses)
}

/** a prompt ran out its time: settle it as a denial and keep its site quiet for a while */
function timedOut(w: SwyrWindow, prompt: Prompt): void {
  const q = queues.get(w)
  if (!q?.includes(prompt)) return
  let m = quiet.get(prompt.ses)
  if (!m) quiet.set(prompt.ses, (m = new Map()))
  m.set(quietKey(prompt.scope, prompt.perms), Date.now())
  // the site reads "denied" while it is kept quiet (Chrome's embargo does the same)
  sendPageState(prompt.origin)
  settle(w, prompt, false, false, 'timeout')
}

export type PageState = 'granted' | 'denied' | 'prompt'

/**
 * the permission names a page can query (navigator.permissions, Notification.permission) that swyr answers itself,
 * with the Electron permission each stands for. Electron's check handler can only say yes or no, and no reads as
 * "denied" in the page; the page preload (src/preload/page.ts) and FrameStates.ts show these states instead.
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

/** a site's decisions changed: every open page of that origin gets its new state, and so do its frames that ofSite accepts */
function sendPageState(origin: string): void {
  const core = coreRef
  if (!core || !origin) return
  for (const wc of allWebContents.getAllWebContents()) {
    if (wc.isDestroyed() || originOf(wc.getURL()) !== origin || classify(wc)?.role !== 'webPage') continue
    try {
      const states = pageState(core, wc.session, origin)
      wc.mainFrame.send('swyr:permState', states)
      for (const f of wc.mainFrame.framesInSubtree) if (f !== wc.mainFrame && ofSite(f, origin)) tellFrame(f, states)
    } catch {
      /* the page is going away */
    }
  }
}

/**
 * the frame's document has this web origin itself (one sandboxed without allow-same-origin has none), and so has its
 * address, which the request handler decides by: what a srcdoc or blank frame asks is refused without a question
 */
const ofSite = (f: WebFrameMain, origin: string): boolean => /^https?:/.test(origin) && f.origin === origin && originOf(f.url) === origin

/** a new document in a frame that ofSite accepts is told the page's states */
function watchFrameStates(core: Core): void {
  const watch = (wc: WebContents): void => {
    wc.on('did-frame-navigate', (_e, _url, _code, _status, isMainFrame, processId, routingId) => {
      if (isMainFrame) return
      try {
        const frame = webFrameMain.fromId(processId, routingId)
        const origin = originOf(wc.getURL())
        if (frame && ofSite(frame, origin) && classify(wc)?.role === 'webPage') tellFrame(frame, pageState(core, wc.session, origin))
      } catch {
        /* the frame went away */
      }
    })
  }
  electronApp.on('web-contents-created', (_e, wc) => watch(wc))
  allWebContents.getAllWebContents().forEach(watch)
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
  onDecisionChange((origin) => {
    sendPageState(origin)
    dropBlocked(core)
  })
  onPanelsGone(onPanelGone)
  watchFrameStates(core)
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

/**
 * how a prompt ended: the person pressed one of its buttons, the person closed it without answering, nobody answered
 * in time, or its page went away (a navigation, a closed tab or window). 'refused': it was never put up, or its site
 * was set to Block meanwhile
 */
type Ending = 'answered' | 'closed' | 'timeout' | 'dropped' | 'refused'
type Answer = (allow: boolean, choice: string | undefined, ending: Ending) => void

interface Prompt extends Handover {
  id: string
  wc: WebContents
  ses: Session
  origin: string
  /** what the question is about besides its permissions: the site, or the site in a frame on a page */
  scope: string
  perms: SitePermission[]
  callbacks: Answer[]
  /** the time limit (startTime) */
  timer?: NodeJS.Timeout
  /** the time limit also ends it while its tab is in the background */
  deadline?: boolean
  /** a screen sharing picker: what the page may share, and whether it asked for audio */
  sources?: ScreenSource[]
  audio?: boolean
  /** an extension asks: its answer is kept by remember (with the extension's settings), not per site */
  extension?: { id: string; name: string; iconDataUrl?: string }
  remember?: (allow: boolean) => void
  /** an app link: the app it opens */
  app?: string
  /** a frame of another site asks: the page around it, and how long its answer is kept */
  embeddedIn?: string
  lasts?: 'session' | 'page' | 'once'
  /** who asks, where it has no address to name (a sandboxed frame): shown in place of the origin's host */
  host?: string
  /** when the prompt last appeared on screen (0: not yet) */
  shownAt: number
  /** the tab's main-frame document when it asked (CaptureGrants.documentOf): a prompt does not outlive it */
  document?: number
  /** an app link, or a frame of another site: whether it is set to Block by now for such links, or for what the frame asks there */
  blocked?: () => boolean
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

/** a name in quotes that it cannot close itself */
const quoted = (name: string): string => `"${name.replace(/["\u201c\u201d]/g, "'")}"`

/**
 * a site as prompts name it: its host. An extension chooses its own name, which could be a site's: it is shown as
 * the name of an extension
 */
function siteLabel(ses: Session, origin: string): string {
  if (!origin.startsWith('chrome-extension://')) return hostOf(origin)
  const name = capExtensionName(ses.extensions.getExtension(origin.slice('chrome-extension://'.length))?.name ?? '')
  return name ? `The extension ${quoted(name)}` : origin
}

/** a file as prompts name it: its name, plain, the end kept where it is long */
function baseName(file: string): string {
  const chars = [...plainName(file.slice(file.lastIndexOf('/') + 1))]
  return (chars.length > 80 ? `${chars.slice(0, 39).join('')}…${chars.slice(-40).join('')}` : chars.join('')) || 'a local file'
}

/** the page around a frame as prompts name it */
function pageLabel(wc: WebContents, top: string): string {
  if (top === 'file://') return `the file ${quoted(baseName(filePathOf(wc.mainFrame.url)))}`
  return top ? siteLabel(wc.session, top).replace(/^The /, 'the ') : 'a page with no address'
}

function overlayFor(p: Prompt): Omit<PermissionOverlay, 'seq'> {
  return {
    kind: 'permission',
    promptId: p.id,
    origin: p.origin,
    host: p.host ?? (p.file ? baseName(p.file) : siteLabel(p.ses, p.origin)),
    ...(p.file ? { file: p.file } : {}),
    permission: p.perms[0],
    permissions: p.perms,
    incognito: isPrivateSession(p.ses),
    ...(p.sources ? { sources: p.sources, audio: Boolean(p.audio) } : {}),
    ...(p.extension ? { extension: p.extension, host: plainName(p.extension.name) } : {}),
    ...(p.app ? { app: p.app } : {}),
    ...(p.embeddedIn ? { embeddedIn: p.embeddedIn } : {}),
    ...(p.lasts ? { lasts: p.lasts } : {})
  }
}

/** the tab is in front in its window: the selected tab, or a pane of the split on screen */
function inFront(w: SwyrWindow, wc: WebContents): boolean {
  if (w.closed || wc.isDestroyed()) return false
  const id = w.tabs.idOf(wc)
  return Boolean(id) && (w.focusedItemId() === id || w.activeItemId === id || w.tabs.visible().includes(id as string))
}

/**
 * the person can still bring this tab to the front in this window. Not once the tab went to another window (one of a
 * blank window moved to a space, a pinned tab unpinned in a blank window): that window loads the page anew, and the one
 * left behind here is ended (Core.endStrays), or is in no sidebar list here (a blank window's tab that was pinned)
 */
function reachable(w: SwyrWindow, wc: WebContents): boolean {
  if (inFront(w, wc)) return true
  const id = w.closed || wc.isDestroyed() ? undefined : w.tabs.idOf(wc)
  const item = id && w.core.store.state.items.find((i) => i.id === id)
  if (!item) return false
  // a blank window's sidebar lists no favorites, but its command bar offers them, and going there shows the question
  if (w.blank) return item.blankWindow === w.id || (item.section === 'favorites' && w.mayShowItem(item))
  return item.blankWindow === undefined && w.lists(item)
}

/** the person is in this window: it has the keyboard, or a window that hangs on it (an extension's popup) has */
function personIn(w: SwyrWindow): boolean {
  return !w.gone() && (w.win.isFocused() || w.win.getChildWindows().some((c) => c.isFocused()))
}

/** a question (a permission prompt, or one of dialogs/PageDialogs.ts) that can come up in a window the person is not in */
export interface Handover {
  /** it came up without the focus and its window has not got it since */
  waits?: boolean
  /** when its window last got the focus while it was open */
  handedAt?: number
}

/** windows with a question put up by openQuestion, each with its listener for the window's focus */
const focusListeners = new WeakMap<SwyrWindow, () => void>()

/**
 * put a question on screen. Focusing a window's contents can also bring the window to the front, so in a window the
 * person is not in the question leaves the focus alone. When that window gets the focus, the question takes the
 * keyboard if it is still on screen. Each time the window gets the focus while the question is open, a yes is refused
 * for a moment (tooEarlyForYes)
 */
export function openQuestion(w: SwyrWindow, q: Handover, overlay: () => Omit<PermissionOverlay, 'seq'> | Omit<DialogOverlay, 'seq'>): void {
  stopWaiting(w)
  const here = personIn(w)
  q.waits = !here
  const shown = overlay()
  w.openOverlay(shown, here)
  if (w.gone()) return
  const onFocus = (): void => {
    q.handedAt = Date.now()
    // it has had the keyboard: it stays as it is, with what was typed in it
    if (!q.waits) return
    setImmediate(() => {
      // gone meanwhile, or put up again (which has a listener of its own)
      if (w.gone() || !q.waits || focusListeners.get(w) !== onFocus) return
      const o = w.overlayState
      if ((o?.kind !== 'permission' && o?.kind !== 'dialog') || o.promptId !== shown.promptId) return
      // the focus has moved on already: the next time counts
      if (!personIn(w)) return
      // opened anew (a new seq), so the overlay's guard against a click meant for something else starts over too
      q.waits = false
      q.handedAt = Date.now()
      w.openOverlay(overlay(), true)
    })
  }
  focusListeners.set(w, onFocus)
  w.win.on('focus', onFocus)
}

/** the question left the screen: its window's focus no longer concerns it */
export function stopWaiting(w: SwyrWindow): void {
  const onFocus = focusListeners.get(w)
  focusListeners.delete(w)
  if (onFocus && !w.gone()) w.win.off('focus', onFocus)
}

/** the question has not been handed the keyboard since it came up without it: a yes is refused. Test runs leave out hidden windows */
const waitsForPerson = (w: SwyrWindow, q: Handover): boolean => q.waits === true && (!w.core.test || w.win.isVisible())

/** a yes is refused: the question still waits for the keyboard, or its window got the focus a moment ago (the click may be the one that brought the person here) */
export function tooEarlyForYes(w: SwyrWindow, q: Handover): boolean {
  return waitsForPerson(w, q) || Boolean(q.handedAt && Date.now() - q.handedAt < PICKER_ARM_MS)
}

/** take a question off screen; the page gets the keyboard back if the person is in the window */
export function closeQuestion(w: SwyrWindow): void {
  w.closeOverlay(personIn(w))
}

const onScreen = (w: SwyrWindow, p: Prompt): boolean => w.overlayState?.kind === 'permission' && w.overlayState.promptId === p.id

/**
 * windows whose command bar closed a moment ago: the address or tab picked in it is opened only then (CommandBar.tsx),
 * and a prompt put up meanwhile would go again at once, with its page or its tab
 */
const afterBar = new WeakSet<SwyrWindow>()
const AFTER_BAR_MS = 150

/** the prompt show() puts up: the first whose tab is in front; prompts of background tabs wait for their tab */
const next = (w: SwyrWindow): Prompt | undefined => queues.get(w)?.find((p) => inFront(w, p.wc))

/**
 * the whole time limit from now on. When it is up, it ends a prompt that is on screen with no counted panel over it, and
 * an extension's about its optional permissions (deadline) whose tab is in the background. Another one is left as it is:
 * its time starts anew when it comes up again, or for a deadline at once
 */
function startTime(w: SwyrWindow, p: Prompt): void {
  clearTimeout(p.timer)
  p.timer = setTimeout(() => {
    if ((onScreen(w, p) && !panelOver(w.win)) || (p.deadline && !inFront(w, p.wc))) return timedOut(w, p)
    p.timer = undefined
    if (p.deadline) startTime(w, p)
  }, promptTimeoutMs())
  p.timer.unref?.()
}

function show(w: SwyrWindow): void {
  const head = next(w)
  if (!head || w.closed || afterBar.has(w) || panelOver(w.win) || onScreen(w, head)) return
  head.shownAt = Date.now()
  startTime(w, head)
  openQuestion(w, head, () => overlayFor(head))
}

/**
 * nothing is open that this prompt would have to wait for. A toast gives way. So does the find bar (without its field
 * for a replacement, which is kept nowhere) once the person clicked or pressed a key in the page after the last use of
 * the bar: the keyboard is in the page then, and a click there may be what the page asks for
 */
function free(w: SwyrWindow, p: Prompt): boolean {
  const o = w.overlayState
  if (!o || o.kind === 'toast') return true
  return o.kind === 'find' && !o.replace && inputAt(p.wc) > Math.max(w.overlayAt, inputAt(w.overlay.webContents))
}

/** a page or an extension asked: its prompt, or the one before it, comes up unless something else is open */
function showIfFree(w: SwyrWindow): void {
  const head = next(w)
  if (head && free(w, head)) show(w)
}

/** a prompt taken off screen because its tab went to the background: it waits, unanswered */
let parking: string | null = null

/** the window's tabs changed: a prompt whose tab left the front waits; one whose tab came to the front appears */
function refresh(w: SwyrWindow): void {
  // nobody could answer these any more: refused now, so the page is not left waiting
  dropFor((p) => Boolean(queues.get(w)?.includes(p)) && !reachable(w, p.wc))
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
function settle(w: SwyrWindow, prompt: Prompt, allow: boolean, remember: boolean, ending: Ending, choice?: string): void {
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
      cb(allow, allow ? choice : undefined, ending)
    } catch {
      /* the page went away */
    }
  }
  if (w.closed) return
  const showing = onScreen(w, prompt)
  if (q.length) {
    if (showing || !w.overlayState) show(w)
    // the questions left wait for tabs in the background: this one still leaves the screen
    if (showing && onScreen(w, prompt)) closeQuestion(w)
  } else if (showing) {
    closeQuestion(w)
  }
}

/** permission.respond: answer the prompt on screen in this window (or the one named by promptId); choice: the source a screen picker shares */
export function respond(w: SwyrWindow | undefined, allow: boolean, promptId?: string, remember = true, choice?: string): boolean {
  if (!w) return false
  const q = queues.get(w)
  // with no promptId: the prompt on screen
  const prompt = q?.find((p) => (promptId ? p.id === promptId : onScreen(w, p)))
  if (!prompt) return false
  if (allow && tooEarlyForYes(w, prompt)) return false
  if (allow && prompt.sources) {
    if (!prompt.sources.some((src) => src.id === choice)) return false
    // Share answers only the picker it names, while that picker is the one on screen and has been for a moment
    const showing = onScreen(w, prompt)
    if (!promptId || !showing || !prompt.shownAt || Date.now() - prompt.shownAt < PICKER_ARM_MS) return false
  }
  settle(w, prompt, allow, remember, allow || remember ? 'answered' : 'closed', choice)
  return true
}

/** the window's overlay closed: a dismissed prompt denies once; a prompt that waited behind another overlay comes up */
export function onOverlayClosed(w: SwyrWindow, closed: { kind: string; promptId?: string } | null): void {
  if (closed?.kind === 'permission') stopWaiting(w)
  const q = queues.get(w)
  if (!q?.length) return
  if (closed?.kind === 'permission' && closed.promptId !== parking) {
    const prompt = q.find((p) => p.id === closed.promptId)
    if (prompt) return settle(w, prompt, false, false, 'closed')
  }
  const comeUp = (): void => {
    afterBar.delete(w)
    if (!w.closed && !w.overlayState) show(w)
  }
  if (closed?.kind === 'commandbar') {
    afterBar.add(w)
    setTimeout(comeUp, AFTER_BAR_MS)
  } else setImmediate(comeUp)
}

/** the last counted panel on a window is gone: a prompt under it has its whole time again, one that waited comes up */
function onPanelGone(win: BaseWindow): void {
  for (const [w, q] of queues) {
    if (w.win !== win || w.closed) continue
    const under = q.find((p) => onScreen(w, p))
    if (under) startTime(w, under)
    else
      setImmediate(() => {
        if (!w.closed && !w.overlayState) show(w)
      })
  }
}

/** a site's settings changed: what a page would now be refused without a question is refused */
function dropBlocked(core: Core): void {
  const blocked = (p: Prompt): boolean =>
    p.blocked ? p.blocked() : !p.extension && !p.wc.isDestroyed() && [p.origin, topOf(p.wc)].some((o) => o && remembered(decisions(core, o, p.ses), p.perms) === false)
  for (const [w, q] of [...queues]) for (const p of [...q]) if (blocked(p)) settle(w, p, false, false, 'refused')
}

/** the window closed or a page went away: deny what it was still asking */
function dropFor(match: (p: Prompt) => boolean): void {
  for (const [w, q] of [...queues]) for (const p of [...q]) if (match(p)) settle(w, p, false, false, 'dropped')
}

export function pendingPrompts(w: SwyrWindow): number {
  return queues.get(w)?.length ?? 0
}

/**
 * a web site asks from a frame in an extension's page: its question names the site and the extension, and the answer is
 * kept for the two together (SiteSettings.ts, setFrameDecision), so it does not hold for the extension's own page
 */
const webFrameOfExtension = (origin: string, top: string): boolean => /^https?:\/\//.test(origin) && top.startsWith('chrome-extension://')

/**
 * such a frame where the extension's page is in no tab (its popup, side panel, a hidden page): an Allow given in
 * a tab does not hold there
 */
const extensionFrameOutsideTabs = (wc: WebContents, origin: string, top: string): boolean => webFrameOfExtension(origin, top) && !classify(wc)?.w

function ask(
  wc: WebContents,
  ses: Session,
  origin: string,
  perms: SitePermission[],
  callback: Answer,
  picker?: { sources: ScreenSource[]; audio: boolean },
  opts?: Pick<Prompt, 'app' | 'blocked' | 'embeddedIn' | 'lasts' | 'remember' | 'file' | 'host'> & { scope?: string }
): void {
  const { scope = origin, ...shows } = opts ?? {}
  const sender = classify(wc)
  const w = sender?.w
  // only tabs ask, for a web page or for a web frame in an extension's page; the rest is refused here
  if (!w || !(sender.role === 'webPage' || (sender.role === 'extensionPage' && webFrameOfExtension(origin, topOf(wc)))) || !reachable(w, wc)) return callback(false, undefined, 'refused')
  // a prompt for the same thing ran out its time a moment ago
  if (quieted(ses, scope, perms)) return callback(false, undefined, 'refused')
  const q = queues.get(w) ?? []
  const same = picker ? undefined : q.find((p) => p.wc === wc && p.scope === scope && p.perms.join() === perms.join() && p.app === shows.app && p.file === shows.file)
  if (same) {
    same.callbacks.push(callback)
    return showIfFree(w)
  }
  // a page that keeps taking its questions down to put them up again
  if (!picker && !shows.app && takesDownItsQuestions(wc)) return callback(false, undefined, 'refused')
  // a page with many frames, or one that asks for everything, does not pile up questions
  if (q.filter((p) => p.wc === wc && !p.extension).length >= MAX_WAITING) return callback(false, undefined, 'refused')
  const prompt: Prompt = {
    id: newId('perm'),
    wc,
    ses,
    origin,
    scope,
    perms,
    callbacks: [callback],
    shownAt: 0,
    document: documentOf(wc),
    ...(picker ? { sources: picker.sources, audio: picker.audio } : {}),
    ...shows
  }
  q.push(prompt)
  queues.set(w, q)
  watch(wc)
  showIfFree(w)
}

/**
 * a page can put a question up, start a navigation that takes it down (one that never replaces the page, or a reload)
 * and ask again. When its pages took down LOOP_DROPS questions within LOOP_WINDOW_MS in this tab, each with no click or
 * key press in the page since it came up, what they ask next is refused until a new click or key press, or until
 * LOOP_WINDOW_MS after the first of the last LOOP_DROPS; the next one taken down like that may stop them again. The
 * new document of some navigations by the person, such as a load from the address field or a Reload, starts it over.
 * App links have limits of their own (droppedAppLinks), and a screen sharing picker needs a click each time.
 */
const takenDown = new WeakMap<WebContents, number[]>()
const LOOP_DROPS = 3
const LOOP_WINDOW_MS = 10 * 60_000

/** the tab's main frame is on its way elsewhere: note a question that was on screen and that nobody acted on */
function noteTakenDown(wc: WebContents, goes: (p: Prompt) => boolean): void {
  const acted = inputAt(wc)
  const lost = [...queues.values()].flat().some((p) => p.wc === wc && goes(p) && !p.extension && !p.app && !p.sources && p.shownAt > acted)
  if (lost) takenDown.set(wc, [...(takenDown.get(wc) ?? []), Date.now()].slice(-LOOP_DROPS))
}

function takesDownItsQuestions(wc: WebContents): boolean {
  const times = takenDown.get(wc) ?? []
  return times.length >= LOOP_DROPS && Date.now() - times[0] < LOOP_WINDOW_MS && inputAt(wc) <= times[times.length - 1]
}

const watched = new WeakSet<WebContents>()
/** schemes a navigation of the page itself loads (anything else is handed to another app or refused) */
const PAGE_LOADING_SCHEMES = new Set(['http', 'https', 'file', 'about', 'data', 'blob', 'swyr', 'chrome-extension', 'view-source', 'chrome', 'devtools'])

/** a tab with a prompt, whoever asked first (its page or an extension): its prompts go when it closes or navigates */
function watch(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  wc.once('destroyed', () => dropFor((p) => p.wc === wc))
  wc.on('did-start-navigation', (details) => {
    // a page that goes elsewhere takes its prompts with it; a navigation to an app link (which never replaces the
    // page) leaves the prompt up, so the question on screen is never swapped for another one
    if (details.isMainFrame && !details.isSameDocument && PAGE_LOADING_SCHEMES.has(schemeOf(details.url))) {
      noteTakenDown(wc, () => true)
      dropFor((p) => p.wc === wc)
    }
  })
  // a question the old page asked while the navigation was under way goes once the new document is in: its answer
  // could only reach the new page (the tab's document count moved on in CaptureGrants first)
  wc.on('did-navigate', () => {
    const old = (p: Prompt): boolean => p.wc === wc && p.document !== undefined && p.document !== documentOf(wc)
    noteTakenDown(wc, old)
    dropFor(old)
    if (committedNavigation(wc)?.byPerson) takenDown.delete(wc)
  })
}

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
  if (w.closed || wc.isDestroyed() || !reachable(w, wc)) return callback(false)
  const origin = `chrome-extension://${extension.id}`
  if (quieted(wc.session, origin, [perm])) return callback(false)
  const q = queues.get(w) ?? []
  const same = q.find((p) => p.wc === wc && p.origin === origin && p.perms.join() === perm)
  if (same) {
    same.callbacks.push(callback)
    return showIfFree(w)
  }
  const prompt: Prompt = {
    id: newId('perm'),
    wc,
    ses: wc.session,
    origin,
    scope: origin,
    perms: [perm],
    callbacks: [callback],
    shownAt: 0,
    document: documentOf(wc),
    extension,
    remember
  }
  q.push(prompt)
  queues.set(w, q)
  // a prompt not tied to what its tab is doing (an extension's optional permissions) has a time limit from now: it is
  // refused and removed when nobody answers, even if it never came on screen (its tab went to the background)
  if (opts?.deadline) {
    prompt.deadline = true
    startTime(w, prompt)
  }
  watch(wc)
  showIfFree(w)
}

/**
 * a page asked to share its screen, a window or a tab: show the picker (the prompt with a list of sources) and hand
 * the chosen source id to done, or null when the person cancels, closes it, or nobody answers. The caller has
 * already checked the site, the page and the user action.
 */
export function askScreen(wc: WebContents, ses: Session, origin: string, sources: ScreenSource[], audio: boolean, done: (choice: string | null) => void): void {
  const at = placeOf(wc, origin)
  ask(wc, ses, origin, ['screen'], (allow, choice) => done(allow && choice ? choice : null), { sources, audio }, at.framed ? { scope: scopeOf(at), embeddedIn: pageLabel(wc, at.top) } : undefined)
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
 * its navigations on the same site (a page cannot clear it without the person), and ends with some
 * navigations by the person, such as a load from the address field or a Reload, and when the tab shows another site.
 * refused: when the last app link prompts of this tab were dismissed or blocked, whatever their site and scheme. After
 * REFUSALS_PER_ACTION of them with no click or key press in the page since the first, no app link question comes up until
 * there is one, until some navigations by the person, such as a load from the address field or a Reload, or until the
 * tab shows another site.
 */
const dismissedAppLinks = new WeakMap<WebContents, { site: string; refused: number[]; keys: Map<string, { at: number; count: number }> }>()
export const APP_LINK_DISMISS_LIMIT = 2
const REFUSALS_PER_ACTION = 3
/**
 * app link prompts that went away because their page navigated, per tab. A sign-in that goes through a page or two
 * on its own is no refusal (it may ask on the last one), but a page could put its question up, start a navigation
 * that takes it down (one that never replaces the page, or a reload) and do it again without end. So in one document
 * the next question waits QUIET_AFTER_DROP_MS or for a new click or key press, and there is none after
 * DROPS_PER_DOCUMENT; in one tab there is none after DROPS_PER_TAB within DROP_WINDOW_MS, whatever sites and
 * documents it shows and whatever is clicked. Some navigations by the person that bring a new document, such as a load
 * from the address field, a Reload or a trackpad swipe Back or Forward, start all of this over.
 */
const droppedAppLinks = new WeakMap<WebContents, { document: number; inDocument: number; times: number[] }>()
const QUIET_AFTER_DROP_MS = 10_000
const DROPS_PER_DOCUMENT = 2
const DROPS_PER_TAB = 3
const DROP_WINDOW_MS = 10 * 60_000
const visitWatched = new WeakSet<WebContents>()

/** the person said no to an app link question in this tab, by closing it or with Block */
function noteAppLinkRefused(wc: WebContents): Map<string, { at: number; count: number }> {
  let m = dismissedAppLinks.get(wc)
  if (!m) dismissedAppLinks.set(wc, (m = { site: siteKey(wc.getURL()), refused: [], keys: new Map() }))
  m.refused = [...m.refused, Date.now()].slice(-REFUSALS_PER_ACTION)
  watchVisit(wc)
  return m.keys
}

function noteAppLinkDismissed(wc: WebContents, key: string): void {
  const keys = noteAppLinkRefused(wc)
  const d = keys.get(key)
  keys.set(key, { at: Date.now(), count: (d?.count ?? 0) + 1 })
}

function noteAppLinkDropped(wc: WebContents, document: number): void {
  const d = droppedAppLinks.get(wc)
  const now = Date.now()
  droppedAppLinks.set(wc, {
    document,
    inDocument: d?.document === document ? d.inDocument + 1 : 1,
    times: [...(d?.times ?? []).filter((at) => now - at < DROP_WINDOW_MS), now]
  })
  watchVisit(wc)
}

function watchVisit(wc: WebContents): void {
  if (visitWatched.has(wc)) return
  visitWatched.add(wc)
  // a new document in the tab: what was dismissed holds unless the person navigated the tab or it shows another site
  // (PageDialogs tells the person's navigations from the page's own; its listener runs before this one)
  wc.on('did-navigate', (_e, url) => {
    const nav = committedNavigation(wc)
    if (nav?.byPerson) droppedAppLinks.delete(wc)
    const held = dismissedAppLinks.get(wc)
    if (!held) return
    if (!nav || nav.byPerson || siteKey(url) !== held.site) dismissedAppLinks.delete(wc)
  })
}

/** the page's app link questions are at an end for now: one of the two limits of droppedAppLinks is reached */
function dropsExhausted(wc: WebContents): boolean {
  const d = droppedAppLinks.get(wc)
  if (!d) return false
  const now = Date.now()
  return d.times.filter((at) => now - at < DROP_WINDOW_MS).length >= DROPS_PER_TAB || (d.document === documentOf(wc) && d.inDocument >= DROPS_PER_DOCUMENT)
}

/** said when the person clicks an app link of a page whose questions are at an end: never a click without a word */
export const APP_LINKS_PAUSED = 'App prompts from this page are paused. Reload to allow them again.'
const PAUSED_NOTICE_MS = 5000

/** whether an app link prompt may come up now, after others were dismissed, blocked or dropped (where it needs a new click or key press for that site and scheme, it uses it up) */
function mayAskAgain(wc: WebContents, key: string, requestingUrl: string | undefined): boolean {
  const held = dismissedAppLinks.get(wc)
  if (held && held.refused.length >= REFUSALS_PER_ACTION && held.refused[0] > inputAt(wc)) return false
  const dismissed = held?.keys.get(key)
  if (dismissed && dismissed.count >= APP_LINK_DISMISS_LIMIT) return false
  // the action has to be newer than this (a dismissal itself happens in swyr, not in the page)
  let since = dismissed?.at ?? 0
  const dropped = droppedAppLinks.get(wc)
  if (dropped) {
    if (dropsExhausted(wc)) return false
    const at = dropped.times.at(-1) ?? 0
    if (dropped.document === documentOf(wc) && Date.now() - at < QUIET_AFTER_DROP_MS) since = Math.max(since, at)
  }
  return !since || (gestureAt(wc) > since && takeGesture(wc, requestingUrl))
}

/**
 * a page asked to open an app link. The common app schemes (mail, phone, meetings...) go to macOS straight after a
 * click or key press in the frame that asks. Any other scheme an installed app handles (a sign-in app's "open the
 * app" step, often without a click) is asked about first in the window's prompt, "open <app>", as Chrome does.
 * Allow or Block is remembered for the site that asks (a frame's own origin) and that link scheme only; a remembered
 * Allow opens the app without a prompt only right after a click or key press in the page, and asks again otherwise.
 * Allow opens exactly the link the prompt was shown for; links arriving while it is up are dropped.
 * A frame of another site names both sites in the prompt; its Allow holds only for this site in a frame on this page,
 * until swyr quits (SiteSettings.ts, appLinkDecisionAt). The page itself is never navigated away, reloaded or
 * replaced. Never: a scheme that runs commands, mounts volumes or opens a terminal, an editor or System Settings,
 * swyr's own or the engine's schemes, local files or scripts.
 */
function openAppLink(core: Core, wc: WebContents | null, ses: Session, url: string | undefined, requestingUrl: string | undefined, isMainFrame: boolean): void {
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
  const top = topOf(wc)
  // (a blank page's own link has no page around it)
  const at: Place = { origin, top, framed: top !== origin && !(isMainFrame && !top) }
  // a frame with no origin of its own (sandboxed, data:): the engine names nobody, and the page around it stands in.
  // What the page was allowed is not the frame's, so it always asks, says so, and neither answer is kept
  const nameless = !requestingUrl && !isMainFrame
  const handOff = (link: string): void => {
    lastAppLink.set(wc, Date.now())
    void handOffAppLink(core, link)
  }
  // a prompt is up in this tab: this link is dropped (Allow there opens the link it names, nothing else)
  if (pendingAppLink.has(wc)) return
  const kept = appLinkDecisionAt(core, at, scheme, ses)
  if (kept === 'deny') return
  const decided = nameless ? undefined : kept
  const key = `${nameless ? 'nameless ' : ''}${origin} ${scheme}`
  if (decided === 'allow' && takeGesture(wc, requestingUrl)) {
    // a remembered Allow goes straight through, but not twice within APP_LINK_INTERVAL_MS (a page that loops is not a
    // stream of launches): the second one asks instead of being dropped without a word
    if (Date.now() - (lastAppLink.get(wc) ?? 0) >= APP_LINK_INTERVAL_MS) return handOff(url)
  } else if (!mayAskAgain(wc, key, requestingUrl)) {
    // only for the person's own click or key press, which it uses up: a page that keeps trying says nothing
    if (dropsExhausted(wc) && inFront(sender.w, wc) && takeGesture(wc, requestingUrl)) sender.w.toast(APP_LINKS_PAUSED, { ms: PAUSED_NOTICE_MS, wide: true })
    return
  }
  if (quieted(ses, scopeOf(at), ['apps'])) return
  pendingAppLink.add(wc)
  const document = documentOf(wc)
  ask(
    wc,
    ses,
    origin,
    ['apps'],
    (allow, _choice, ending) => {
      pendingAppLink.delete(wc)
      // Allow opens the link the prompt named (the person said so: no interval); the person closing it without an
      // answer is a dismissal, which keeps the same question down for a while, and so is Block for a frame with no
      // address, which is kept for nobody. A page that moved on is counted apart; a prompt nobody answered is none
      if (wc.isDestroyed()) return
      if (allow) handOff(url)
      else if (ending === 'closed' || (nameless && ending === 'answered')) noteAppLinkDismissed(wc, key)
      else if (ending === 'answered') noteAppLinkRefused(wc)
      else if (ending === 'dropped') noteAppLinkDropped(wc, document)
    },
    undefined,
    {
      app,
      blocked: () => appLinkDecisionAt(core, at, scheme, ses) === 'deny',
      ...(at.framed ? framedAsk(wc, at) : {}),
      ...(nameless ? { scope: `${top} nameless`, host: 'A frame with no address', embeddedIn: pageLabel(wc, top), lasts: 'once' as const } : {}),
      remember: (allow) => {
        // neither answer is the page's, and there is nobody else to keep it for
        if (nameless) return
        if (allow && at.framed) allowFrameAppLink(at, scheme, ses)
        else setAppLinkDecision(core, origin, scheme, allow ? 'allow' : 'deny', ses)
      }
    }
  )
}

/** the origin of a tab's main document: its URL's, or the one a blank page got from its opener ('' for none) */
export function topOf(wc: WebContents | null | undefined): string {
  try {
    if (!wc || wc.isDestroyed()) return ''
    const main = wc.mainFrame
    return originOf(main.url) || (main.origin && main.origin !== 'null' ? originOf(main.origin) : '')
  } catch {
    return ''
  }
}

/** where a request comes from: a frame of another site, or the page itself (and frames of its own site) */
function placeOf(wc: WebContents | null | undefined, origin: string, isMainFrame = false): Place {
  const top = isMainFrame ? origin : topOf(wc)
  return { origin, top, framed: top !== origin, ofPage: () => heldByPage(wc, origin, top) }
}

/**
 * the camera or the microphone asked for from the page itself, or from a frame at this address: whether the
 * permissions policy (the page's own header, a frame's allow attribute) keeps all that is asked for from the page, or
 * from its frames at that address. The engine refuses such a document after a yes, so the question is not worth asking
 */
async function keptByPolicy(wc: WebContents, byPage: boolean, url: string, perms: SitePermission[]): Promise<boolean> {
  try {
    const main = wc.mainFrame
    return await policyRefuses(byPage ? [main] : main.framesInSubtree.filter((f) => f !== main && f.url === url), perms)
  } catch {
    return false // the tab or a frame went away while it was read
  }
}

/**
 * whether nothing but frames of the page's own origin or the asking one is between the page and each frame of this
 * origin. The engine names the origin that asks, not the frame, so one that a third site holds is enough for a no; so
 * is an origin found in no frame
 */
function heldByPage(wc: WebContents | null | undefined, origin: string, top: string): boolean {
  try {
    if (!wc || wc.isDestroyed()) return false
    const main = wc.mainFrame
    const asking = main.framesInSubtree.filter((f) => f !== main && (originOf(f.url) === origin || originOf(f.origin) === origin))
    return asking.length > 0 && asking.every((f) => {
      for (let up = f.parent; up && up !== main; up = up.parent) if (![origin, top].includes(originOf(up.origin))) return false
      return true
    })
  } catch {
    return false // a frame went away while it was read
  }
}

/** what a prompt raised by a frame of another site shows, and what tells its question apart from the site's own */
function framedAsk(wc: WebContents, at: Place): { scope: string; embeddedIn: string; lasts: 'session' | 'page' } {
  return { scope: scopeOf(at), embeddedIn: pageLabel(wc, at.top), lasts: keepsFrameAnswers(at.top) ? 'session' : 'page' }
}

/**
 * answers kept for one document of a tab only, never stored: a local file's (by its path), and those of frames on a
 * page whose answers are not kept (by the frame's origin)
 */
const fileAnswers = new WeakMap<WebContents, { document: number; by: Map<string, Partial<Record<SitePermission, PermissionDecision>>> }>()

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
  return (a && a.document === documentOf(wc) && a.by.get(file)) || {}
}

function setFileDecisions(wc: WebContents, file: string, perms: SitePermission[], value: PermissionDecision): void {
  if (wc.isDestroyed()) return
  const site = { ...fileDecisions(wc, file) }
  for (const p of perms) site[p] = value
  let a = fileAnswers.get(wc)
  if (!a || a.document !== documentOf(wc)) fileAnswers.set(wc, (a = { document: documentOf(wc), by: new Map() }))
  a.by.set(file, site)
}

/** Reset permissions of a site: what was answered for it in a frame, or for frames on its pages, goes too */
export function forgetFrames(origin: string, ses?: Session | null): void {
  forgetFrameAnswers(origin, ses)
  for (const wc of allWebContents.getAllWebContents()) {
    const by = ses && wc.session !== ses ? undefined : fileAnswers.get(wc)?.by
    for (const scope of [...(by?.keys() ?? [])]) if (!scope.startsWith('/') && scope.split(' ').includes(origin)) by?.delete(scope)
  }
}

/** Site Settings: the answers given for a site in frames, and for frames on its page (one kept for this visit included) */
export function frameAnswersFor(wc: WebContents | undefined, origin: string): SiteInfo['frames'] {
  if (!wc || wc.isDestroyed() || !origin) return []
  const ses = wc.session
  const all: FrameAnswer[] = frameAnswersOf(origin, ses)
  const a = fileAnswers.get(wc)
  if (a && a.document === documentOf(wc))
    for (const [scope, site] of a.by) {
      if (scope.startsWith('/') || !scope.split(' ').includes(origin)) continue
      const [page, frame] = scope.split(' ')
      for (const permission of Object.keys(site) as SitePermission[]) if (site[permission]) all.push({ site: frame, page, permission, decision: site[permission] })
    }
  return all.map((x) => ({ ...x, siteName: siteLabel(ses, x.site), pageName: x.page === 'file://' ? 'this file' : siteLabel(ses, x.page).replace(/^The /, 'the ') }))
}

/** Site Settings, Remove on one of those: that frame asks again there */
export function removeFrameAnswer(wc: WebContents | undefined, one: Pick<FrameAnswer, 'site' | 'page' | 'permission' | 'scheme'>): boolean {
  if (!wc || wc.isDestroyed()) return false
  if (keepsFrameAnswers(one.page)) return forgetFrameAnswer(one, wc.session)
  const site = one.permission ? fileAnswers.get(wc)?.by.get(`${one.page} ${one.site}`) : undefined
  if (!site || !one.permission || !site[one.permission]) return false
  delete site[one.permission]
  return true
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
      openAppLink(core, wc, ses, (details as { externalURL?: string }).externalURL, details.requestingUrl, details.isMainFrame === true)
      return callback(false)
    }
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    // a frame the engine gives no address for is not the page around it: it has no origin to decide for
    const origin = originOf(details.requestingUrl || (details.isMainFrame === true ? wc?.getURL() : ''))
    const at = placeOf(wc, origin, details.isMainFrame === true)
    /** whose rules decide whether to ask at all */
    let ruledBy = origin
    if (isClipboardRead(permission)) {
      const rule = clipboardReadRule(ses, origin, at.top)
      if (typeof rule === 'boolean') return callback(rule)
      // an extension or swyr page framed in a web page: the web page's own state decides (and its prompt asks)
      ruledBy = rule
    }
    const policy = requestPolicy(permission, ruledBy, mediaTypes)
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
    /** before a question for the camera or the microphone: refused where keptByPolicy says so */
    const checkFirst = (tab: WebContents): void => {
      void keptByPolicy(tab, details.isMainFrame === true, details.requestingUrl, perms).then((kept) => {
        // the page may have gone meanwhile, and an answer may have been given
        if (kept || tab.isDestroyed() || documentOf(tab) !== document) return callback(false)
        decide(false)
      })
    }
    const decide = (first: boolean): void => {
      if (at.framed) {
        // a frame of another site: the page around it answers for it where it may, or an answer given for this very
        // site in a frame on this very page; else it asks, naming both
        if (!wc || wc.isDestroyed() || extensionFrameOutsideTabs(wc, origin, at.top)) return callback(false)
        const kept = keepsFrameAnswers(at.top)
        const known = remembered(decisionsAt(core, at, permission, ses), perms) ?? (kept ? null : remembered(fileDecisions(wc, scopeOf(at)), perms))
        if (known !== null) return callback(known)
        if (first) return checkFirst(wc)
        return ask(wc, ses, origin, perms, callback, undefined, {
          ...framedAsk(wc, at),
          blocked: () => remembered(decisionsAt(core, at, permission, ses), perms) === false,
          remember: (allow) => {
            const value = allow ? 'allow' : 'deny'
            if (kept) for (const p of perms) setFrameDecision(at, p, value, ses)
            else setFileDecisions(wc, scopeOf(at), perms, value)
          }
        })
      }
      if (origin === 'file://') {
        // a local file: only this tab's answer for this document of this exact file, never one for every file
        if (!wc || wc.isDestroyed()) return callback(false)
        const file = filePathOf(details.requestingUrl || wc.getURL())
        if (!file) return callback(false)
        const known = remembered(fileDecisions(wc, file), perms)
        if (known !== null) return callback(known)
        const page = filePathOf(wc.mainFrame.url)
        if (first) return checkFirst(wc)
        return ask(wc, ses, origin, perms, callback, undefined, {
          file,
          ...(page !== file ? { embeddedIn: pageLabel(wc, origin) } : {}),
          remember: (allow) => setFileDecisions(wc, file, perms, allow ? 'allow' : 'deny')
        })
      }
      const known = remembered(decisions(core, origin, ses), perms)
      if (known !== null) return callback(known)
      if (!wc || wc.isDestroyed()) return callback(false)
      if (first) return checkFirst(wc)
      ask(wc, ses, origin, perms, callback)
    }
    decide(permission === 'media')
  })
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const mediaType = (details as { mediaType?: string }).mediaType
    const origin = originOf(requestingOrigin)
    // the page around the one that asks is the tab's own: what the engine calls the embedding origin can be a frame's.
    // Without a tab (a worker, an origin asked about by itself) the top page is not known, so nothing that is asked
    // about is granted: a frame inside a frame of its own site would pass for the site's own page. Notifications are
    // the exception: a service worker shows them, and its checks always come without a tab
    const d = details as { isMainFrame?: boolean; embeddingOrigin?: string }
    const top = d.isMainFrame === true ? origin : wc ? topOf(wc) : originOf(d.embeddingOrigin)
    // (a web frame in an extension's page outside every tab is treated the same)
    const known = wc ? !extensionFrameOutsideTabs(wc, origin, top) : (permission === 'notifications' && top === origin)
    const at: Place = known ? { origin, top, framed: top !== origin, ofPage: () => heldByPage(wc, origin, top) } : { origin, top: '', framed: true }
    let ruledBy = origin
    if (isClipboardRead(permission)) {
      const rule = clipboardReadRule(ses, origin, top)
      if (typeof rule === 'boolean') return rule
      ruledBy = rule
    }
    return checkPolicy(core, permission, ruledBy, mediaType, ses, at)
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
  const at = placeOf(wc, origin)
  if (decisionsAt(core, at, 'display-capture', ses).screen === 'deny') return false
  if (quieted(ses, scopeOf(at), ['screen'])) return false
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
