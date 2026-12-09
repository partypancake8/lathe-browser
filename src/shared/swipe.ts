// Two-finger history swipe: the state machine that turns a stream of trackpad wheel samples into one Back or Forward.
// Pure and clock-free (every sample carries its own time), so the unit tests drive it directly.
//
// A sequence is the run of wheel samples between quiet gaps. The page preload marks its first sample with what the
// page can do at the pointer (can the element under it, or anything around it, still scroll left or right, and does
// overscroll-behavior-x stop the gesture), and sends an end marker once the samples stop. The machine:
//   - decides from the first few samples whether the sequence is horizontal; a vertical start ignores the whole run
//   - ignores a run whose start is already decaying smoothly (the momentum tail of an earlier flick)
//   - ignores a run when the page can still scroll that way, overscroll-behavior-x stops it, history cannot go that
//     way, the setting is off, or the page called preventDefault on a wheel event
//   - follows the fingers with progress; a reversal of REVERSE_PX from the furthest point cancels
//   - on release (the end marker, or the smooth decay that macOS sends as momentum once the fingers lift) commits
//     when past THRESHOLD_PX, otherwise cancels; nothing after that in the same run (the momentum) does anything

/** which way the page would scroll: left is a negative deltaX */
export type ScrollSide = 'left' | 'right'
/** at the pointer, per side: the page scrolls that way itself, overscroll-behavior-x stops it, or it is free */
export type EdgeState = 'page' | 'blocked' | 'free'
export interface SwipeEdges {
  left: EdgeState
  right: EdgeState
}

export interface SwipeSample {
  dx: number
  dy: number
  /** milliseconds, from the page's clock */
  t: number
  /** set on the first sample of a sequence */
  start?: SwipeEdges
  /** the page called preventDefault on this wheel event */
  prevented?: boolean
}

export type SwipeOutput =
  | { type: 'none' }
  | { type: 'progress'; side: ScrollSide; progress: number; armed: boolean }
  | { type: 'commit'; side: ScrollSide }
  | { type: 'cancel' }

export interface SwipeOptions {
  /** the system setting that turns two-finger swipes between pages on */
  enabled: () => boolean
  /** history can go the way this side maps to */
  canGo: (side: ScrollSide) => boolean
}

/** distance past the edge, in pixels of wheel delta, that commits on release */
export const THRESHOLD_PX = 110
/** a pull back of this much from the furthest point cancels */
export const REVERSE_PX = 30
/** the movement needed before the direction is decided */
export const DECIDE_PX = 6
/** samples needed before the direction is decided (so a decaying start can be seen) */
export const DECIDE_SAMPLES = 3
/** horizontal must beat vertical by this factor from the start */
export const DOMINANCE = 2
/** consecutive smoothly shrinking samples that read as momentum after the fingers lifted */
export const DECAY_RUN = 4

type Phase = 'idle' | 'deciding' | 'tracking' | 'over'

const NONE: SwipeOutput = { type: 'none' }

export class SwipeTracker {
  private phase: Phase = 'idle'
  private edges: SwipeEdges = { left: 'free', right: 'free' }
  private side: ScrollSide = 'left'
  private sumX = 0
  private sumY = 0
  private acc = 0
  private peak = 0
  private recent: SwipeSample[] = []

  private readonly opts: SwipeOptions

  constructor(opts: SwipeOptions) {
    this.opts = opts
  }

  /** a sequence is in progress and could still navigate (for the indicator's owner) */
  get tracking(): boolean {
    return this.phase === 'tracking'
  }

  feed(s: SwipeSample): SwipeOutput {
    if (s.start) {
      // a new sequence; one still open without its end marker is dropped (it never commits)
      this.reset()
      this.edges = s.start
      this.phase = 'deciding'
    }
    if (this.phase === 'idle' || this.phase === 'over') return NONE
    if (s.prevented) return this.stop()
    this.recent.push(s)
    if (this.recent.length > DECAY_RUN + 1) this.recent.shift()
    if (this.phase === 'deciding') return this.decide(s)
    return this.track(s)
  }

  /** the samples stopped: the fingers lifted with no momentum, or the sequence ended */
  end(): SwipeOutput {
    if (this.phase !== 'tracking') {
      this.phase = 'idle'
      return NONE
    }
    const out = this.release()
    this.phase = 'idle'
    return out
  }

  private reset(): void {
    this.phase = 'idle'
    this.sumX = 0
    this.sumY = 0
    this.acc = 0
    this.peak = 0
    this.recent = []
  }

  private stop(): SwipeOutput {
    const was = this.phase
    this.phase = 'over'
    return was === 'tracking' ? { type: 'cancel' } : NONE
  }

  private decide(s: SwipeSample): SwipeOutput {
    this.sumX += s.dx
    this.sumY += s.dy
    const moved = Math.abs(this.sumX) + Math.abs(this.sumY)
    if (this.recent.length < DECIDE_SAMPLES || moved < DECIDE_PX) return NONE
    if (Math.abs(this.sumX) < DOMINANCE * Math.abs(this.sumY)) return this.stop()
    // the tail of an earlier flick: it starts already slowing down smoothly, a finger starts by speeding up
    if (decaying(this.recent.slice(0, DECIDE_SAMPLES))) return this.stop()
    const side: ScrollSide = this.sumX < 0 ? 'left' : 'right'
    if (this.edges[side] !== 'free' || !this.opts.enabled() || !this.opts.canGo(side)) return this.stop()
    this.side = side
    this.acc = Math.abs(this.sumX)
    this.peak = this.acc
    this.phase = 'tracking'
    return this.progress()
  }

  private track(s: SwipeSample): SwipeOutput {
    const d = this.side === 'left' ? -s.dx : s.dx
    this.acc = Math.max(0, this.acc + d)
    this.peak = Math.max(this.peak, this.acc)
    if (this.peak - this.acc >= REVERSE_PX) return this.stop()
    // macOS momentum after the fingers lift: a smooth decay at frame pace. Release there, ignore the rest.
    if (this.recent.length > DECAY_RUN && decaying(this.recent.slice(-DECAY_RUN - 1)) && this.recent.every((r) => sameSign(r.dx, this.side))) {
      const out = this.release()
      this.phase = 'over'
      return out
    }
    return this.progress()
  }

  private release(): SwipeOutput {
    return this.acc >= THRESHOLD_PX ? { type: 'commit', side: this.side } : { type: 'cancel' }
  }

  private progress(): SwipeOutput {
    return { type: 'progress', side: this.side, progress: Math.min(1, this.acc / THRESHOLD_PX), armed: this.acc >= THRESHOLD_PX }
  }
}

function sameSign(dx: number, side: ScrollSide): boolean {
  return side === 'left' ? dx < 0 : dx > 0
}

/** every step shrinks by a steady factor, at frame pace: what momentum looks like and a finger does not */
function decaying(run: SwipeSample[]): boolean {
  if (run.length < 3) return false
  for (let i = 1; i < run.length; i++) {
    const a = Math.abs(run[i - 1].dx)
    const b = Math.abs(run[i].dx)
    if (a < 1) return false
    const ratio = b / a
    if (ratio < 0.6 || ratio > 0.985) return false
    if (run[i].t - run[i - 1].t > 34) return false
  }
  return true
}

/** with natural scrolling, fingers moving right scroll the page left: that is Back */
export function navForSide(side: ScrollSide, natural: boolean): 'back' | 'forward' {
  return (side === 'left') === natural ? 'back' : 'forward'
}

// ----- what the page can do at the pointer (run by the page preload on the first sample of a sequence)

export interface Style {
  overflowX: string
  overscrollBehaviorX: string
  direction: string
}
export interface El {
  nodeType: number
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
}
/** the little of a page's window that edgesAt reads (the page preload passes the real one) */
export interface SwipeWin {
  getComputedStyle(el: El): Style
  document: { scrollingElement: El | null; documentElement: El | null; body: El | null }
}

/** can this scroller still move left or right (right-to-left scrollers count from their right edge) */
function room(el: El, rtl: boolean): { left: boolean; right: boolean } {
  const max = el.scrollWidth - el.clientWidth
  if (max <= 1) return { left: false, right: false }
  const x = el.scrollLeft
  return rtl ? { left: x > -max + 0.5, right: x < -0.5 } : { left: x > 0.5, right: x < max - 0.5 }
}

/** what the page can do at the pointer: walk the scrollers from the element under it out to the page itself */
export function edgesAt(path: unknown[], w: SwipeWin): SwipeEdges {
  const out: SwipeEdges = { left: 'free', right: 'free' }
  const done = { left: false, right: false }
  const settle = (side: 'left' | 'right', v: EdgeState): void => {
    if (done[side]) return
    out[side] = v
    done[side] = true
  }
  const root = w.document.scrollingElement
  const docEl = w.document.documentElement
  const body = w.document.body
  for (const node of path) {
    const el = node as El
    if (!el || el.nodeType !== 1 || el === root || el === docEl || el === body) continue
    const cs = w.getComputedStyle(el)
    if (!/^(auto|scroll|overlay)$/.test(cs.overflowX) || el.scrollWidth <= el.clientWidth + 1) continue
    const r = room(el, cs.direction === 'rtl')
    if (r.left) settle('left', 'page')
    if (r.right) settle('right', 'page')
    // a scroller at its edge with overscroll-behavior-x set keeps the gesture to itself
    if (cs.overscrollBehaviorX && cs.overscrollBehaviorX !== 'auto') {
      settle('left', 'blocked')
      settle('right', 'blocked')
    }
  }
  if (root) {
    const rootStyle = docEl ? w.getComputedStyle(docEl) : null
    const bodyStyle = body ? w.getComputedStyle(body) : null
    const hidden = rootStyle?.overflowX === 'hidden' || rootStyle?.overflowX === 'clip'
    if (!hidden) {
      const r = room(root, rootStyle?.direction === 'rtl')
      if (r.left) settle('left', 'page')
      if (r.right) settle('right', 'page')
    }
    for (const st of [rootStyle, bodyStyle]) {
      if (st && st.overscrollBehaviorX && st.overscrollBehaviorX !== 'auto') {
        settle('left', 'blocked')
        settle('right', 'blocked')
      }
    }
  }
  return out
}
