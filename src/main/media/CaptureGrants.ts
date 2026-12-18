// The camera, microphone and screen sharing indicator's source of truth. The main process hands every capture device
// to a page (the permission request handler for camera and microphone, the display media handler for a screen), so it
// hears of each grant here, for any frame of the tab, before the page gets a stream. The sidebar row is turned on from
// these grants only; what the page itself reports (preload/capture.ts) can at most make the mark quieter.
// Stop on the row closes this page visit to capture (later requests are denied) until the tab's main frame commits a
// new document, which the reload Stop starts does.
import type { WebContents } from 'electron'

export interface CaptureKinds {
  camera?: boolean
  microphone?: boolean
  screen?: boolean
}

export interface CaptureGrantEvent {
  wc: WebContents
  kinds: CaptureKinds
  /** the frame that got the device, and whether it is the tab's own page */
  frameUrl: string
  isMainFrame: boolean
}

type Listener = (e: CaptureGrantEvent) => void
let listener: Listener | null = null
/** tabs whose page visit was stopped from the row: nothing more is granted until the next document */
const closed = new WeakSet<WebContents>()

export function onCaptureGrant(fn: Listener): void {
  listener = fn
}

/** the kinds a media permission request names (mediaTypes: video is the camera, audio the microphone) */
export function mediaKinds(permission: string, mediaTypes: readonly string[] | undefined): CaptureKinds | null {
  if (permission === 'display-capture') return { screen: true }
  if (permission !== 'media') return null
  const types = mediaTypes ?? []
  const kinds = { camera: types.includes('video'), microphone: types.includes('audio') }
  // a request that names no type is treated as both, so the mark is never missing
  return kinds.camera || kinds.microphone ? kinds : { camera: true, microphone: true }
}

/**
 * a capture device is about to be handed to a frame of wc: returns the final answer (false while the tab's page visit
 * is stopped) and, when it is yes, tells the indicator. Call it with the answer that was going to be given.
 */
export function captureGrant(wc: WebContents | null | undefined, kinds: CaptureKinds, frame: { url: string; isMainFrame: boolean }, allow: boolean): boolean {
  if (!allow) return false
  if (!wc || wc.isDestroyed()) return allow
  if (closed.has(wc)) return false
  try {
    listener?.({ wc, kinds, frameUrl: frame.url, isMainFrame: frame.isMainFrame })
  } catch {
    /* the indicator must never change the answer */
  }
  return true
}

/** whether the tab's page visit was stopped from the row */
export function captureClosed(wc: WebContents | null | undefined): boolean {
  return Boolean(wc && closed.has(wc))
}

/** Stop on the row: deny every capture request of this page visit */
export function closeCapture(wc: WebContents): void {
  closed.add(wc)
}

/** the tab's main frame committed a new document: it may ask again */
export function reopenCapture(wc: WebContents): void {
  closed.delete(wc)
}
