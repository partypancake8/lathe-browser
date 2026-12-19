// User activation as the main process sees it: the last time a person clicked or pressed a key in a page. Chromium's
// own popup blocker and external protocol prompt live in Chrome's UI layer, which swyr does not have, so window.open
// and links to other apps (mailto:) check here that a person just acted in the page, the way Chrome does.
//
// One user action is one activation. A click is its mouse-down (the mouse-up belongs to the same click and never
// arms anything by itself); a key press is its key-down (the character that follows belongs to the same press).
// Escape and the bare modifier keys are not activations, as in Chromium.
//
// Where the input comes from: 'input-event' only reports input to the top document's widget, so a click inside a frame
// from another site (its own process and widget) never shows up there. 'before-mouse-event' is reported for every
// mouse event the browser routes into the page, frames from other sites included, and 'before-input-event' for every
// key event; all three are input the browser itself received, never anything a page script made up. One action can be
// reported twice (once by each event); the second report of the same action is ignored.
//
// Which frame it belongs to: Electron (45) does not say which frame an input event went to, nor which frame asks
// for a window: the window.open handler gets the URL, the features and the referrer. So an activation is bound to
// origins: it belongs to the frame that has focus once the input has landed (webContents.focusedFrame: the frame a
// click focuses, the frame a key goes to), to all of that frame's ancestors up to the top document (activation reaches
// up the frame tree, as in Chromium) and to frames of those origins. Whoever asks is known by the origin of its
// referrer; a request that hides its referrer is honoured only when the action was in the top page or a frame of the
// top page's origin (it could otherwise be a frame next to the one the person clicked in).
//
// Which document it belongs to: an action belongs to the documents that were there when the input arrived. The top
// document's origin is recorded at that moment; a frame that has committed a new document since (the frame the click
// landed in included) does not inherit it; and a new document in the top frame (a cross-document navigation, not a
// same-document one such as a #fragment link or pushState) ends the action, as Chromium does with its activation.
import type { WebContents, WebFrameMain } from 'electron'

/** how long one click or key press lets a page open one window or app link (Chromium's transient activation) */
export const GESTURE_MS = 5000
/** a character this soon after a key-down is the same key press */
const SAME_PRESS_MS = 1000
/** how long a click gets to move focus to the frame it landed in before the focused frame is read */
const FOCUS_SETTLE_MS = 80
/** two reports of input this close together, of the same kind, are the same action (input-event and its twin) */
const SAME_ACTION_MS = 40

interface Activation {
  at: number
  /** origins the action speaks for; null until the focused frame has been read */
  origins: Set<string> | null
  /** whether the action was in the top document or a frame of its origin */
  top: boolean
  /** the top document's origin when the input arrived */
  mainOrigin: string | null
  /** the page's document count when the input arrived (see docs) */
  docSeq: number
}

/** per page: a count of documents committed in any of its frames, and for each frame the count at its last commit */
interface Docs {
  seq: number
  frames: Map<string, number>
}
const docs = new WeakMap<WebContents, Docs>()
const frameKey = (processId: number, routingId: number): string => `${processId}:${routingId}`
function docsOf(wc: WebContents): Docs {
  let d = docs.get(wc)
  if (!d) docs.set(wc, (d = { seq: 0, frames: new Map() }))
  return d
}
/** whether a frame has committed a new document since the count `seq` */
function newDocumentSince(wc: WebContents, f: WebFrameMain, seq: number): boolean {
  return (docsOf(wc).frames.get(frameKey(f.processId, f.routingId)) ?? 0) > seq
}

/** the top document's origin now */
function mainOriginOf(wc: WebContents): string | null {
  try {
    if (wc.isDestroyed()) return null
    const main = wc.mainFrame
    return originOfUrl(main.url) ?? (main.origin && main.origin !== 'null' ? main.origin : null)
  } catch {
    return null
  }
}

const last = new WeakMap<WebContents, Activation>()
/** when a person last clicked or pressed a key in the page, kept even once used up (see inputAt) */
const lastInput = new WeakMap<WebContents, number>()
const lastKeyDown = new WeakMap<WebContents, number>()
/** when each kind of action was last armed, to drop the second report of the same action */
const lastArmed = new WeakMap<WebContents, { pointer: number; key: number }>()
const watched = new WeakSet<WebContents>()

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'Symbol', 'SymbolLock', 'OS'])

interface KeyLike {
  type: string
  key?: string
  isAutoRepeat?: boolean
  modifiers?: string[]
}

/** which input events start a new user action: 'pointer', 'key', or null for everything else (pure, for the tests) */
export function startsAction(input: KeyLike, msSinceKeyDown: number): 'pointer' | 'key' | null {
  if (input.type === 'mouseDown' || input.type === 'touchEnd') return 'pointer'
  if (input.type === 'keyDown' || input.type === 'rawKeyDown') {
    if (input.isAutoRepeat || input.modifiers?.includes('isautorepeat')) return null
    if (input.key === 'Escape' || (input.key !== undefined && MODIFIER_KEYS.has(input.key))) return null
    return 'key'
  }
  // text that arrives without a key-down of its own (an input method committing a word); after a key-down it is
  // the same press, whatever that key was (the character of an Escape is no activation either)
  if (input.type === 'char') return msSinceKeyDown > SAME_PRESS_MS ? 'key' : null
  return null
}

export function originOfUrl(url: string | undefined | null): string | null {
  if (!url) return null
  try {
    const o = new URL(url).origin
    return o && o !== 'null' ? o : null
  } catch {
    return null
  }
}

/**
 * the origins the focused frame's activation covers: its own, and those of its ancestors up to the top document, as
 * they were when the input arrived. A frame on that path with a new document since then speaks for nothing: the
 * action then covers the top document's origin only, and not a request that hides its referrer.
 */
function readFocus(wc: WebContents, a: Activation): void {
  if (a.origins) return
  const origins = new Set<string>()
  if (a.mainOrigin) origins.add(a.mainOrigin)
  let top = true
  try {
    if (!wc.isDestroyed()) {
      const main = wc.mainFrame
      const chain: WebFrameMain[] = []
      for (let f: WebFrameMain | null = wc.focusedFrame; f && f !== main; f = f.parent) chain.push(f)
      if (chain.some((f) => newDocumentSince(wc, f, a.docSeq))) {
        top = false
      } else {
        for (const f of chain) {
          // a sandboxed frame has an opaque origin, and its requests still carry its URL as their referrer
          for (const o of [f.origin, originOfUrl(f.url)]) if (o && o !== 'null') origins.add(o)
          if (f.origin !== main.origin) top = false
        }
      }
    }
  } catch {
    /* a frame that went away mid-read: the activation covers the top document only */
  }
  a.origins = origins
  a.top = top
}

/** start recording user input in a web contents (idempotent) */
export function watchGestures(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  // every document a frame commits; a new top document ends the page's action (same-document navigations do not)
  wc.on('did-frame-navigate', (_e, _url, _code, _status, isMainFrame, processId, routingId) => {
    const d = docsOf(wc)
    // a new top document replaces every frame of the old one
    if (isMainFrame) d.frames.clear()
    d.frames.set(frameKey(processId, routingId), ++d.seq)
    if (isMainFrame) last.delete(wc)
  })
  /** the documents at the moment input arrives */
  const snapshot = (): { mainOrigin: string | null; docSeq: number } => ({ mainOrigin: mainOriginOf(wc), docSeq: docsOf(wc).seq })
  const arm = (kind: 'pointer' | 'key', at: { mainOrigin: string | null; docSeq: number } = snapshot()): void => {
    const now = Date.now()
    const armed = lastArmed.get(wc) ?? { pointer: 0, key: 0 }
    if (now - armed[kind] < SAME_ACTION_MS) return
    // the top document changed between the input and now: the action was for a document that is gone
    if (newDocumentSince(wc, wc.mainFrame, at.docSeq)) return
    armed[kind] = now
    lastArmed.set(wc, armed)
    lastInput.set(wc, now)
    const a: Activation = { at: now, origins: null, top: true, mainOrigin: at.mainOrigin, docSeq: at.docSeq }
    last.set(wc, a)
    // a key goes to the frame that has focus now; a click first moves focus to the frame it landed in
    if (kind === 'key') readFocus(wc, a)
    else setTimeout(() => readFocus(wc, a), FOCUS_SETTLE_MS).unref?.()
  }
  const onKey = (input: KeyLike, at = snapshot()): void => {
    const now = Date.now()
    const kind = startsAction(input, now - (lastKeyDown.get(wc) ?? 0))
    if (input.type === 'keyDown' || input.type === 'rawKeyDown') lastKeyDown.set(wc, now)
    if (kind) arm(kind, at)
  }
  // the top document's widget: clicks, touches and keys there
  wc.on('input-event', (_e, input) => {
    if (input.type === 'mouseDown' || input.type === 'touchEnd') arm('pointer')
    else onKey(input as KeyLike)
  })
  // every mouse event routed into the page, frames from other sites included
  wc.on('before-mouse-event', (_e, mouse) => {
    if (mouse.type === 'mouseDown') arm('pointer')
  })
  // every key event sent to the page, whichever frame has focus
  // (a key swyr keeps for itself, a shortcut, is no action in the page: decided once every listener has run)
  wc.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' && input.type !== 'rawKeyDown' && input.type !== 'char') return
    const at = snapshot()
    setImmediate(() => {
      if (!(e as { defaultPrevented?: boolean }).defaultPrevented && !wc.isDestroyed()) onKey(input as unknown as KeyLike, at)
    })
  })
}

function live(wc: WebContents): Activation | undefined {
  const a = last.get(wc)
  return a && Date.now() - a.at <= GESTURE_MS ? a : undefined
}

/** when a person last acted in the page, if that action has not been used up or timed out (0 otherwise) */
export function gestureAt(wc: WebContents): number {
  return live(wc)?.at ?? 0
}

/** when a person last clicked or pressed a key in the page (0: never); never used up, never set by the page itself */
export function inputAt(wc: WebContents): number {
  return lastInput.get(wc) ?? 0
}

/**
 * use up the page's user action for one window or app link asked for by the frame at requesterUrl (the referrer of
 * a window.open, the requesting URL of an app link; empty when the page hides it). False, and nothing used up, when
 * there is no action or it was not in a frame that speaks for the one asking.
 */
export function takeGesture(wc: WebContents, requesterUrl: string | undefined | null): boolean {
  if (!hasGesture(wc, requesterUrl)) return false
  last.delete(wc)
  return true
}

/** whether takeGesture would succeed for the frame at requesterUrl, without using the action up */
export function hasGesture(wc: WebContents, requesterUrl: string | undefined | null): boolean {
  const a = live(wc)
  if (!a) return false
  readFocus(wc, a)
  const who = originOfUrl(requesterUrl)
  return who ? Boolean(a.origins?.has(who)) : a.top
}
