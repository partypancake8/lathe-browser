// Permission prompts. A web page that asks for notifications, location, camera, microphone, MIDI, clipboard
// reading, pointer lock and the like gets a prompt in its window's overlay (OverlayState kind 'permission') with
// Allow and Block. The answer is remembered per site (settings.sitePermissions, or in memory for private windows),
// a prompt nobody answers in 60 seconds is denied, and closing the prompt without answering denies once.
// A prompt that ran out its time keeps the site quiet: the same site asking for the same thing in the same profile
// is denied without a prompt for QUIET_AFTER_TIMEOUT_MS, so a page cannot put the question straight back up.
// A screen sharing picker takes a Share only for itself (its promptId) and only once it has been on screen for
// PICKER_ARM_MS, so the second click of a double click, landing on the next picker as it appears, answers nothing.
import type { Session, WebContents } from 'electron'
import type { PermissionOverlay, ScreenSource, SitePermission } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify } from '../security/IpcGuard'
import { newId } from '../util/id'
import { externalOpenKind } from '../security/urlPolicy'
import { hasGesture, takeGesture } from '../security/UserGesture'
import { checkPolicy, decisions, isPrivateSession, markPrivateSession, originOf, permissionsFor, remembered, requestPolicy, setDecision } from './SiteSettings'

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
  settle(w, prompt, false, false)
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
  debugger: 'control and read this tab with the debugger'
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
  timer: NodeJS.Timeout
  /** a screen sharing picker: what the page may share, and whether it asked for audio */
  sources?: ScreenSource[]
  audio?: boolean
  /** an extension asks: its answer is kept by remember (with the extension's settings), not per site */
  extension?: { id: string; name: string; iconDataUrl?: string }
  remember?: (allow: boolean) => void
  /** when the prompt last appeared on screen (0: not yet) */
  shownAt: number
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
    host: hostOf(p.origin),
    permission: p.perms[0],
    permissions: p.perms,
    incognito: isPrivateSession(p.ses),
    ...(p.sources ? { sources: p.sources, audio: Boolean(p.audio) } : {}),
    ...(p.extension ? { extension: p.extension, host: p.extension.name } : {})
  }
}

function show(w: SwyrWindow): void {
  const head = queues.get(w)?.[0]
  if (!head || w.closed) return
  if (w.overlayState?.kind === 'permission' && w.overlayState.promptId === head.id) return
  head.shownAt = Date.now()
  w.openOverlay(overlayFor(head))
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
  const prompt = promptId ? q?.find((p) => p.id === promptId) : q?.[0]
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
  if (closed?.kind === 'permission') {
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
  picker?: { sources: ScreenSource[]; audio: boolean }
): void {
  const sender = classify(wc)
  const w = sender?.w
  // only pages in tabs ask; anything else (extension popups, hidden pages) is denied
  if (!w || sender.role !== 'webPage') return callback(false)
  // a prompt for the same thing ran out its time a moment ago
  if (quieted(ses, origin, perms)) return callback(false)
  const q = queues.get(w) ?? []
  const same = picker ? undefined : q.find((p) => p.wc === wc && p.origin === origin && p.perms.join() === perms.join())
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
    timer: setTimeout(() => timedOut(w, prompt), promptTimeoutMs()),
    shownAt: 0,
    ...(picker ? { sources: picker.sources, audio: picker.audio } : {})
  }
  prompt.timer.unref?.()
  q.push(prompt)
  queues.set(w, q)
  if (!watched.has(wc)) {
    watched.add(wc)
    wc.once('destroyed', () => dropFor((p) => p.wc === wc))
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) dropFor((p) => p.wc === wc)
    })
  }
  if (!w.overlayState || w.overlayState.kind === 'toast' || q.length === 1) show(w)
}

const watched = new WeakSet<WebContents>()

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
  callback: (allow: boolean) => void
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
    timer: setTimeout(() => timedOut(w, prompt), promptTimeoutMs()),
    shownAt: 0,
    extension,
    remember
  }
  prompt.timer.unref?.()
  q.push(prompt)
  queues.set(w, q)
  if (!watched.has(wc)) {
    watched.add(wc)
    wc.once('destroyed', () => dropFor((p) => p.wc === wc))
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) dropFor((p) => p.wc === wc)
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

/**
 * a page asked to open an app link: only from a tab, right after a click or key press in the frame that asks, and
 * only the app schemes a page may use (never an editor or System Settings link)
 */
function openAppLink(core: Core, wc: WebContents | null, url: string | undefined, requestingUrl: string | undefined): void {
  if (!wc || wc.isDestroyed() || !url || externalOpenKind(url, true) !== 'app') return
  const sender = classify(wc)
  if (!sender?.w || sender.role !== 'webPage') return
  if (!takeGesture(wc, requestingUrl)) return
  void core.commands.run('link.openExternal', { url }, sender.w).catch(() => undefined)
}

/** install the prompting permission handlers on a profile session */
export function attachPermissions(core: Core, ses: Session, incognito: boolean): void {
  coreRef = core
  if (incognito) markPrivateSession(ses)
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    // a link to another app (mailto:, tel:, zoommtg:...) clicked in a page goes to link.openExternal, which hands
    // the short list of app schemes to macOS; Electron is never allowed to open it on its own
    if (permission === 'openExternal') {
      openAppLink(core, wc, (details as { externalURL?: string }).externalURL, details.requestingUrl)
      return callback(false)
    }
    const mediaTypes = (details as { mediaTypes?: string[] }).mediaTypes
    const origin = originOf(details.requestingUrl || wc?.getURL())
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
    const known = remembered(decisions(core, origin, ses), perms)
    if (known !== null) return callback(known)
    if (!wc || wc.isDestroyed()) return callback(false)
    ask(wc, ses, origin, perms, callback)
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const mediaType = (details as { mediaType?: string }).mediaType
    return checkPolicy(core, permission, originOf(requestingOrigin), mediaType, ses)
  })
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
