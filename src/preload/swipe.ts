// Two-finger history swipe, the page side. Trackpad wheel events reach only the page under the pointer, so the
// page's preload sees them first: it finds what the page itself can do at the pointer and forwards the samples of a
// horizontal-looking sequence to main (swyr:swipe). Main runs the state machine (src/shared/swipe.ts) and acts only
// while real wheel input is reaching this page (input-event in main), so nothing a page script does can start a
// navigation: a made-up wheel event (isTrusted false) is never forwarded either. Vertical scrolling sends nothing.
import { ipcRenderer } from 'electron'
import { edgesAt, type SwipeEdges, type SwipeWin } from '../shared/swipe'

/** a gap this long between wheel events starts a new sequence */
const QUIET_MS = 150
/** this long without a wheel event ends the forwarded sequence (the fingers lifted with no momentum) */
const END_MS = 120

interface Wheel {
  isTrusted: boolean
  defaultPrevented: boolean
  deltaX: number
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
  shiftKey: boolean
  timeStamp: number
  composedPath(): unknown[]
}
interface Win extends SwipeWin {
  addEventListener(type: 'wheel', fn: (e: Wheel) => void, opts: { capture: boolean; passive: boolean }): void
  setTimeout(fn: () => void, ms: number): number
  clearTimeout(id: number): void
}

const win = globalThis as unknown as Partial<Win>

export function watchSwipes(): void {
  if (!win.addEventListener || !win.getComputedStyle || !win.document) return
  const w = win as Win
  let last = -Infinity
  let forwarding = false
  let endTimer = 0
  const send = (msg: unknown): void => {
    try {
      ipcRenderer.send('swyr:swipe', msg)
    } catch {
      /* the page is going away */
    }
  }
  w.addEventListener(
    'wheel',
    (e) => {
      if (!e.isTrusted) return
      const t = e.timeStamp
      const fresh = t - last > QUIET_MS
      last = t
      if (fresh) {
        // only a pixel-precise sideways start (pinch-zoom is a ctrl+wheel, shift+wheel is a mouse turned sideways)
        forwarding = e.deltaMode === 0 && !e.ctrlKey && !e.shiftKey && Math.abs(e.deltaX) >= Math.abs(e.deltaY)
      }
      if (!forwarding) return
      let start: SwipeEdges | undefined
      if (fresh) {
        try {
          start = edgesAt(e.composedPath(), w)
        } catch {
          start = { left: 'page', right: 'page' }
        }
      }
      const dx = e.deltaX
      const dy = e.deltaY
      // after the page's own listeners have run, so a page that called preventDefault keeps the gesture
      w.setTimeout(() => send({ k: 's', dx, dy, t, ...(start ? { start } : {}), ...(e.defaultPrevented ? { prevented: true } : {}) }), 0)
      w.clearTimeout(endTimer)
      endTimer = w.setTimeout(() => {
        // the sequence is over: the next wheel event starts a new one, even when it comes before QUIET_MS has passed
        // (a second quick swipe), so its samples are never dropped
        last = -Infinity
        if (!forwarding) return
        forwarding = false
        send({ k: 'e' })
      }, END_MS)
    },
    { capture: true, passive: true }
  )
}
