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
// An extension the person allowed to debug tabs can send input through its debugger session, which the browser receives
// like the person's. So no click or key press in a page is taken as the page's user action while such a session is
// attached to it, and for DEBUGGED_TAIL_MS after (ignoreInputWhileDebugged), whoever it comes from; an extension's
// keyboard command, matched in Shortcuts.ts, still counts, and inputAt still tells of the input.
//
// Which frame it belongs to: Electron (45) does not say which frame an input event went to, nor which frame asks
// for a window: the window.open handler gets the URL, the features and the referrer. So an activation is bound to
// origins: a key belongs to the frame that has focus (webContents.focusedFrame, where the key goes); a click to the
// frame under its point, looked up in the top document and down through the frames (never the focus, which a script
// can move into another frame after the click); and both to all of that frame's ancestors up to the top document
// (activation reaches up the frame tree, as in Chromium) and to frames of those origins. Whoever asks is known by the origin of its
// referrer; a request that hides its referrer is honoured only when the action was in the top page or a frame of the
// top page's origin (it could otherwise be a frame next to the one the person clicked in).
//
// Pop-ups are judged more strictly (takePopupGesture), on each window the engine makes: the point of a click and the
// focus are never evidence there, since a page can move or swap frames under the one and move the other. A window is
// kept only if the engine says the frame that asked for it has user activation (PopupEngine.ts), which no page script
// can set, move to another frame or prolong, and the page has a live action here, which that window then uses up.
//
// Which document it belongs to: an action belongs to the documents that were there when the input arrived. The top
// document's origin is recorded at that moment; a frame that has committed a new document since (the frame the click
// landed in included) does not inherit it; and a new document in the top frame (a cross-document navigation, not a
// same-document one such as a #fragment link or pushState) ends the action, as Chromium does with its activation.
import type { View, WebContents, WebFrameMain } from 'electron'

/** how long one click or key press lets a page open one window or app link (Chromium's transient activation) */
export const GESTURE_MS = 5000
/** a character this soon after a key-down is the same key press */
const SAME_PRESS_MS = 1000
/** how many frames deep the frame under a click is looked for */
const HIT_DEPTH = 4
/** the isolated world the top document's part of that search runs in (out of the page's reach) */
const HIT_WORLD = 1072
/** two reports of input this close together, of the same kind, are the same action (input-event and its twin) */
const SAME_ACTION_MS = 40

interface Activation {
  at: number
  /** origins the action speaks for; null until the focused frame has been read */
  origins: Set<string> | null
  /**
   * a click: the frame it landed in, found from the click's point (null: the top document, or not found yet). It is
   * never taken from the focus, which a script can move into any frame after the click.
   */
  pointer?: { frame: WebFrameMain | null }
  /** the search for the clicked frame has started */
  point?: boolean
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
/** pages an extension's debugger session is or was attached to: how many holds are not yet released, and the end of the tail */
const debugged = new WeakMap<WebContents, { holds: number; until: number }>()
/** how long after an extension's debugger session ends the page's input is still taken for it */
const DEBUGGED_TAIL_MS = 2000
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
  // a click is read from the frame it landed in, each time (the search for it may still be under way); a key once
  if (a.origins && !a.pointer) return
  const origins = new Set<string>()
  if (a.mainOrigin) origins.add(a.mainOrigin)
  let top = true
  try {
    if (!wc.isDestroyed()) {
      const main = wc.mainFrame
      const chain: WebFrameMain[] = []
      const from = a.pointer ? a.pointer.frame : wc.focusedFrame
      for (let f: WebFrameMain | null = from; f && f !== main; f = f.parent) chain.push(f)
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

/**
 * in one frame's document: the element at a point (CSS pixels of that frame's viewport); when it is a frame, its
 * index among the document's child frames (the engine's frame tree order, the same as WebFrameMain.frames) and the
 * point inside it
 */
const HIT_CHECK = `((x, y) => {
  const el = document.elementFromPoint(x, y)
  if (!el || !('contentWindow' in el) || !el.contentWindow) return null
  const i = Array.prototype.indexOf.call(window, el.contentWindow)
  if (i < 0) return null
  const r = el.getBoundingClientRect()
  return { i, x: x - r.left - el.clientLeft, y: y - r.top - el.clientTop }
})`

/** a mouse event's point as reported: in the widget it went to, and on the screen when known */
interface MousePoint {
  x: number
  y: number
  globalX?: number
  globalY?: number
}

/** where a page's top-left corner is on the screen: its window's content area plus the view's place in it */
async function pageOrigin(wc: WebContents): Promise<{ x: number; y: number } | null> {
  // loaded here: the pure parts of this file are also used outside electron
  const { BaseWindow, WebContentsView } = await import('electron')
  const find = (v: View, ox: number, oy: number): { x: number; y: number } | null => {
    const b = v.getBounds()
    const x = ox + b.x
    const y = oy + b.y
    if (v instanceof WebContentsView && v.webContents === wc) return { x, y }
    for (const c of v.children) {
      const hit = find(c, x, y)
      if (hit) return hit
    }
    return null
  }
  for (const w of BaseWindow.getAllWindows()) {
    if (w.isDestroyed()) continue
    const cb = w.getContentBounds()
    const hit = find(w.contentView, cb.x, cb.y)
    if (hit) return hit
  }
  return null
}

/**
 * a mouse event's point in the top document's view. 'before-mouse-event' gives x and y in the widget the event went
 * to (a frame from another site has its own), so the point comes from the screen position less the page's place on
 * the screen; an event made by swyr itself has no screen position and is given in the page's own terms.
 */
async function pagePoint(wc: WebContents, m: MousePoint): Promise<{ x: number; y: number } | null> {
  if (!m.globalX && !m.globalY) return { x: m.x, y: m.y }
  try {
    const o = await pageOrigin(wc)
    return o ? { x: (m.globalX ?? 0) - o.x, y: (m.globalY ?? 0) - o.y } : null
  } catch {
    return null
  }
}

/**
 * the frame a click landed in: the frame element under its point in the top document (asked in an isolated world the
 * page cannot reach), then inside that frame, and so on; each frame found counts at once, so a pop-up asked for
 * while the search goes deeper is judged by the frame found so far. Nothing found: the top document.
 */
async function findClickedFrame(wc: WebContents, a: Activation, mouse: MousePoint): Promise<void> {
  if (!a.pointer || wc.isDestroyed()) return
  const point = await pagePoint(wc, mouse)
  if (!point || wc.isDestroyed() || last.get(wc) !== a) return
  const zoom = wc.getZoomFactor() || 1
  let x = point.x / zoom
  let y = point.y / zoom
  let frame: WebFrameMain = wc.mainFrame
  for (let depth = 0; depth < HIT_DEPTH; depth++) {
    const code = `${HIT_CHECK}(${JSON.stringify(x)}, ${JSON.stringify(y)})`
    let hit: unknown
    try {
      hit = depth === 0 ? await wc.executeJavaScriptInIsolatedWorld(HIT_WORLD, [{ code }], false) : await frame.executeJavaScript(code)
    } catch {
      return
    }
    if (!hit || typeof hit !== 'object' || wc.isDestroyed() || last.get(wc) !== a) return
    const h = hit as { i?: unknown; x?: unknown; y?: unknown }
    if (typeof h.i !== 'number' || typeof h.x !== 'number' || typeof h.y !== 'number') return
    let child: WebFrameMain | undefined
    try {
      child = frame.frames[h.i]
    } catch {
      return // the frame went away while it was asked
    }
    if (!child) return
    frame = child
    a.pointer.frame = child
    x = h.x
    y = h.y
  }
}

/** an extension's debugger session is attached to the page from now on: call what this returns once it has ended */
export function ignoreInputWhileDebugged(wc: WebContents): () => void {
  let s = debugged.get(wc)
  if (!s) debugged.set(wc, (s = { holds: 0, until: 0 }))
  const held = s
  held.holds++
  let ended = false
  return () => {
    if (ended) return
    ended = true
    held.holds--
    held.until = Date.now() + DEBUGGED_TAIL_MS
  }
}

/** whether input that reaches the page now may come from an extension's debugger session: then it is no user action */
function inputIgnored(wc: WebContents): boolean {
  const s = debugged.get(wc)
  return s !== undefined && (s.holds > 0 || Date.now() < s.until)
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
  /** the documents at the moment input arrives, and whether it is no user action (inputIgnored) */
  interface Arrival {
    mainOrigin: string | null
    docSeq: number
    ignored: boolean
  }
  const snapshot = (): Arrival => ({ mainOrigin: mainOriginOf(wc), docSeq: docsOf(wc).seq, ignored: inputIgnored(wc) })
  const arm = (kind: 'pointer' | 'key', at: Arrival = snapshot(), point?: MousePoint): void => {
    const now = Date.now()
    const armed = lastArmed.get(wc) ?? { pointer: 0, key: 0 }
    if (now - armed[kind] < SAME_ACTION_MS) {
      // the second report of the same click may be the one with its point
      const a = last.get(wc)
      // (an ignored click made no action: the last one is then an older click's)
      if (kind === 'pointer' && point && !at.ignored && a?.pointer && !a.point && a.at === armed.pointer) {
        a.point = true
        void findClickedFrame(wc, a, point)
      }
      return
    }
    // the top document changed between the input and now: the action was for a document that is gone
    if (newDocumentSince(wc, wc.mainFrame, at.docSeq)) return
    armed[kind] = now
    lastArmed.set(wc, armed)
    lastInput.set(wc, now)
    if (at.ignored) return
    const a: Activation = { at: now, origins: null, top: true, mainOrigin: at.mainOrigin, docSeq: at.docSeq, ...(kind === 'pointer' ? { pointer: { frame: null } } : {}) }
    last.set(wc, a)
    // a key goes to the frame that has focus now; a click belongs to the frame under its point
    if (kind === 'key') readFocus(wc, a)
    else if (point) {
      a.point = true
      void findClickedFrame(wc, a, point)
    }
  }
  // most input is no action at all (moves, wheel and scroll events, many a second): the documents are read only for one that is
  const onKey = (input: KeyLike, at?: Arrival): void => {
    const now = Date.now()
    const kind = startsAction(input, now - (lastKeyDown.get(wc) ?? 0))
    if (input.type === 'keyDown' || input.type === 'rawKeyDown') lastKeyDown.set(wc, now)
    if (kind) arm(kind, at)
  }
  // the top document's widget: clicks, touches and keys there
  wc.on('input-event', (_e, input) => {
    if (input.type === 'touchEnd' && !inputIgnored(wc)) limiterInput(wc, true)
    const m = input as { x?: unknown; y?: unknown }
    if (input.type === 'mouseDown' || input.type === 'touchEnd') arm('pointer', snapshot(), typeof m.x === 'number' && typeof m.y === 'number' ? { x: m.x, y: m.y } : undefined)
    else onKey(input as KeyLike)
  })
  // every mouse event routed into the page, frames from other sites included
  wc.on('before-mouse-event', (_e, mouse) => {
    if ((mouse.type === 'mouseDown' || mouse.type === 'mouseUp') && !inputIgnored(wc)) limiterInput(wc, mouse.type === 'mouseUp')
    if (mouse.type === 'mouseDown') arm('pointer', snapshot(), mouse)
  })
  // every key event sent to the page, whichever frame has focus
  // (a key swyr keeps for itself, a shortcut, is no action in the page: decided once every listener has run)
  wc.on('before-input-event', (e, input) => {
    // Enter and Space, not repeats: the keys that activate a link or a button (Enter as it goes down, Space as it
    // comes up)
    const down = input.type === 'keyDown' || (input.type as string) === 'rawKeyDown'
    if ((input.key === 'Enter' || input.key === ' ') && !input.isAutoRepeat && (down || input.type === 'keyUp') && !inputIgnored(wc)) limiterInput(wc, input.key === 'Enter' ? down : !down)
    if (input.type !== 'keyDown' && input.type !== 'rawKeyDown' && input.type !== 'char') return
    const at = snapshot()
    setImmediate(() => {
      if (!(e as { defaultPrevented?: boolean }).defaultPrevented && !wc.isDestroyed()) onKey(input as unknown as KeyLike, at)
    })
  })
}

/**
 * real input that can make a page ask for a window, for the pop-up limit only (PopupEngine.refusedForNow), never an
 * action by itself: a mouse button going down or up, a touch ending, Enter or Space going down or up (no repeats).
 * Each such input gives LIMITER_PASSES passes the limit lets through within LIMITER_PASS_MS (the first requests after
 * it take them, whoever asks: a frame asking without a pause often comes first, and with one pass took it from a
 * held click 3 times in 3, with three it never did); the ones that activate (a button or touch coming up, Enter going down, Space coming up) may also lift
 * the limit.
 */
interface LimiterInputs {
  /** the last input that activates */
  activatedAt: number
  /** the passes: when they were given, and how many are left */
  passAt: number
  passes: number
}
const LIMITER_PASS_MS = 250
export const LIMITER_PASSES = 3
const limiterInputs = new WeakMap<WebContents, LimiterInputs>()

function limiterInput(wc: WebContents, activates: boolean): void {
  const now = Date.now()
  const s = limiterInputs.get(wc) ?? { activatedAt: 0, passAt: 0, passes: 0 }
  if (activates) s.activatedAt = now
  s.passAt = now
  s.passes = LIMITER_PASSES
  limiterInputs.set(wc, s)
}

/** when the page last got input that activates (0: never) */
export function activatingInputAt(wc: WebContents): number {
  return limiterInputs.get(wc)?.activatedAt ?? 0
}

/** use up one of the passes the last input gave, if any is left and fresh */
export function takeLimiterPass(wc: WebContents): boolean {
  const s = limiterInputs.get(wc)
  if (!s || s.passes <= 0 || Date.now() - s.passAt >= LIMITER_PASS_MS) return false
  s.passes--
  return true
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

/**
 * until when no action counts for pop-ups (runAsGesture): swyr handed page content the engine's activation, which
 * the engine keeps for GESTURE_MS, so neither the action of that moment nor one that comes while the engine's lasts
 * may give a window to whatever frame got it
 */
const noPopupUntil = new WeakMap<WebContents, number>()

/** the live action, unless swyr has handed page content the engine's activation within GESTURE_MS */
function livePopupAction(wc: WebContents): Activation | undefined {
  if (Date.now() < (noPopupUntil.get(wc) ?? 0)) return undefined
  return live(wc)
}

/** whether the page has a live user action, the condition for any window it asks for to be made at all */
export function popupMayAsk(wc: WebContents): boolean {
  return livePopupAction(wc) !== undefined
}

/**
 * run a script in a tab's page (or one frame of it, or an isolated world of its top document) as a user gesture:
 * swyr itself handing page content the engine's user activation. Every such call goes through here: no action of
 * the tab counts for pop-ups for GESTURE_MS from now (the action live now, and any a real input arms meanwhile), so a
 * swyr command never turns into a pop-up for whatever frame the script ran in; the page's requests meanwhile go to
 * the blocked pop-ups. Other uses of the action, permission prompts and the like, are not affected.
 */
export function runAsGesture(wc: WebContents, code: string, where: { frame?: WebFrameMain; world?: number } = {}): Promise<unknown> {
  noPopupUntil.set(wc, Date.now() + GESTURE_MS)
  if (where.frame) return where.frame.executeJavaScript(code, true)
  if (where.world !== undefined) return wc.executeJavaScriptInIsolatedWorld(where.world, [{ code }], true)
  return wc.executeJavaScript(code, true)
}

/**
 * the pop-up blocker's single-use action, for one window the engine made and said its asking frame had activation
 * for: true, and used up, when the page has a live action (so one press keeps one window, the first the engine
 * delivers with a yes; when a frame and its ancestor both ask, whichever window arrives first)
 */
export function takePopupGesture(wc: WebContents): boolean {
  if (!livePopupAction(wc)) return false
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
