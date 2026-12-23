// Trackpad swipe between pages. Electron draws no history swipe of its own (the browser's swipe lives in Chrome's
// own window code, which Electron does not ship), so swyr builds it:
//   - two fingers: the page's preload forwards the samples of a sideways scroll (src/preload/swipe.ts) and the
//     state machine in src/shared/swipe.ts decides. This file is its main-process half: it only listens while real
//     wheel input reaches that page (input-event), commits only when the page let the scroll through (the browser
//     turns a wheel event a page cancels into no scroll at all), and navigates through startNavigation, so a page
//     that asks to stay still gets the Leave question. The page's preload reports, main checks that a person is really
//     at the trackpad, and the navigation then counts as the person's, as with the Back and Forward commands.
//   - three fingers: the window's 'swipe' event, when the trackpad is set to swipe between pages with three fingers.
// macOS settings honoured: "Swipe between pages" (AppleEnableSwipeNavigateWithScrolls, off turns the two-finger
// swipe off) and natural scrolling (com.apple.swipescrolldirection, which flips which way is Back).
import { execFile } from 'node:child_process'
import { screen, type WebContents } from 'electron'
import { SwipeTracker, navForSide, type EdgeState, type ScrollSide, type SwipeEdges, type SwipeOutput } from '@shared/swipe'
import { startNavigation } from '../dialogs/PageDialogs'
import { visiblePanes } from '../commands/split'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'

/** a sample counts only this soon after real wheel input reached the page */
const WHEEL_MS = 500
/** a commit needs the browser to have scrolled for this page (a cancelled wheel event never does) this recently */
const SCROLL_MS = 800
/** no message for this long ends the gesture (the page went away mid-swipe) */
const STALE_MS = 1500
/** how long the arrow stays after the gesture ends, for its last move */
export const SWIPE_LINGER_MS = 180

interface Entry {
  tracker: SwipeTracker | null
  lastWheel: number
  lastScroll: number
  stale: NodeJS.Timeout | null
  shown: SwyrWindow | null
}

const entries = new WeakMap<WebContents, Entry>()
let coreRef: Core | null = null

/** the system settings, read in the background (the first gesture uses the macOS defaults) */
const prefs = { enabled: true, natural: true, readAt: 0 }

export function setSwipeCore(core: Core): void {
  coreRef = core
  refreshPrefs()
}

/** test support: the settings the state machine sees */
export function setSwipePrefs(p: { enabled?: boolean; natural?: boolean }): void {
  if (p.enabled !== undefined) prefs.enabled = p.enabled
  if (p.natural !== undefined) prefs.natural = p.natural
  prefs.readAt = Number.MAX_SAFE_INTEGER
}

function refreshPrefs(): void {
  if (process.platform !== 'darwin' || process.env.SWYR_TEST === '1') return
  if (Date.now() - prefs.readAt < 10_000) return
  prefs.readAt = Date.now()
  readBool('AppleEnableSwipeNavigateWithScrolls', (v) => (prefs.enabled = v ?? true))
  readBool('com.apple.swipescrolldirection', (v) => (prefs.natural = v ?? true))
}

/** a global default: true, false, or null when it was never set (then macOS uses its default) */
function readBool(key: string, done: (v: boolean | null) => void): void {
  execFile('/usr/bin/defaults', ['read', '-g', key], { timeout: 2000 }, (err, out) => done(err ? null : String(out).trim() !== '0'))
}

const navFor = (side: ScrollSide): 'back' | 'forward' => navForSide(side, prefs.natural)

function canGo(wc: WebContents, nav: 'back' | 'forward'): boolean {
  const h = wc.navigationHistory
  return nav === 'back' ? h.canGoBack() : h.canGoForward()
}

function go(wc: WebContents, nav: 'back' | 'forward'): boolean {
  if (wc.isDestroyed() || !canGo(wc, nav)) return false
  const h = wc.navigationHistory
  startNavigation(wc, () => (nav === 'back' ? h.goBack() : h.goForward()))
  return true
}

function entryOf(wc: WebContents): Entry {
  let e = entries.get(wc)
  if (!e) {
    e = { tracker: null, lastWheel: 0, lastScroll: 0, stale: null, shown: null }
    entries.set(wc, e)
  }
  return e
}

/** real wheel input and the scrolls the browser made from it, for every page */
export function watchSwipeInput(wc: WebContents): void {
  wc.on('input-event', (_e, ev) => {
    if (ev.type === 'mouseWheel') entryOf(wc).lastWheel = Date.now()
    else if (ev.type === 'gestureScrollBegin' || ev.type === 'gestureScrollUpdate') entryOf(wc).lastScroll = Date.now()
  })
}

function windowOf(wc: WebContents): SwyrWindow | null {
  for (const w of coreRef?.windows ?? []) if (!w.closed && w.ownsContents(wc) === 'tab') return w
  return null
}

const num = (v: unknown, cap: number): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-cap, Math.min(cap, v)) : null)
const edge = (v: unknown): EdgeState | null => (v === 'page' || v === 'blocked' || v === 'free' ? v : null)

function edgesOf(v: unknown): SwipeEdges | null {
  if (typeof v !== 'object' || v === null) return null
  const r = v as Record<string, unknown>
  const left = edge(r.left)
  const right = edge(r.right)
  return left && right ? { left, right } : null
}

/**
 * one message from a page's preload: a wheel sample ({ k: 's', dx, dy, t, start?, prevented? }) or the end of the
 * samples ({ k: 'e' }). Returns what it did, for the tests: 'ignored', 'none', 'progress', 'back', 'forward',
 * 'cancel' or 'refused' (a commit with no real scroll behind it).
 */
export function handleSwipe(wc: WebContents, msg: unknown): string {
  if (wc.isDestroyed() || typeof msg !== 'object' || msg === null) return 'ignored'
  const m = msg as Record<string, unknown>
  const e = entryOf(wc)
  if (m.k === 'e') {
    if (!e.tracker) return 'none'
    return apply(wc, e, e.tracker.end())
  }
  if (m.k !== 's') return 'ignored'
  const dx = num(m.dx, 1000)
  const dy = num(m.dy, 1000)
  const t = num(m.t, Number.MAX_SAFE_INTEGER)
  if (dx === null || dy === null || t === null) return 'ignored'
  const start = m.start === undefined ? undefined : edgesOf(m.start)
  if (start === null) return 'ignored'
  // no real wheel input reached this page just now: a page cannot make up a swipe
  if (Date.now() - e.lastWheel > WHEEL_MS) return 'ignored'
  if (start) refreshPrefs()
  if (!e.tracker) e.tracker = new SwipeTracker({ enabled: () => prefs.enabled, canGo: (side) => canGo(wc, navFor(side)) })
  if (e.stale) clearTimeout(e.stale)
  e.stale = setTimeout(() => {
    e.stale = null
    if (e.tracker) apply(wc, e, e.tracker.end())
  }, STALE_MS)
  return apply(wc, e, e.tracker.feed({ dx, dy, t, ...(start ? { start } : {}), ...(m.prevented === true ? { prevented: true } : {}) }))
}

function apply(wc: WebContents, e: Entry, out: SwipeOutput): string {
  switch (out.type) {
    case 'progress': {
      const w = e.shown ?? windowOf(wc)
      if (w && !w.closed) {
        w.showSwipe(wc, navFor(out.side), out.progress, out.armed)
        e.shown = w
      }
      return 'progress'
    }
    case 'commit': {
      const nav = navFor(out.side)
      const real = Date.now() - e.lastScroll <= SCROLL_MS
      const went = real && go(wc, nav)
      hide(e, went ? 'commit' : 'cancel')
      return real ? (went ? nav : 'cancel') : 'refused'
    }
    case 'cancel':
      hide(e, 'cancel')
      return 'cancel'
    default:
      if (e.shown && !e.tracker?.tracking) hide(e, 'cancel')
      return 'none'
  }
}

function hide(e: Entry, done: 'commit' | 'cancel'): void {
  if (e.stale) {
    clearTimeout(e.stale)
    e.stale = null
  }
  const w = e.shown
  e.shown = null
  if (w && !w.closed) w.endSwipe(done)
}

/** the window's three-finger swipe: Back or Forward in the pane under the pointer (else the focused one) */
export function threeFingerSwipe(w: SwyrWindow, direction: 'left' | 'right'): void {
  const bounds = w.win.getContentBounds()
  const p = screen.getCursorScreenPoint()
  const x = p.x - bounds.x
  const y = p.y - bounds.y
  const rects = w.runtime().paneRects
  const ids = visiblePanes(w).ids
  const i = rects.findIndex((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)
  const wc = (i >= 0 ? w.tabs.get(ids[i])?.webContents : undefined) ?? w.activeContents()
  if (!wc) return
  // fingers moving right ('right') go back, as in every Mac browser
  go(wc, direction === 'right' ? 'back' : 'forward')
}
