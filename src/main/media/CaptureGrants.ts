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

/** tells the indicator; returns whether a tab (or an extension page) holds the contents, so the grant may go ahead */
type Listener = (e: CaptureGrantEvent) => boolean
let listener: Listener | null = null
/** tabs whose page visit was stopped from the row: nothing more is granted until the next document */
const closed = new WeakSet<WebContents>()
/** per tab, a count of the documents its main frame has committed: a request belongs to the document it came from */
const documents = new WeakMap<WebContents, number>()

/** the main-frame document a tab shows now (compare it with the one a request came from) */
export function documentOf(wc: WebContents | null | undefined): number {
  return wc ? (documents.get(wc) ?? 0) : 0
}

/**
 * the frame a permission request names, from Electron's details: it is the tab's own page only when isMainFrame is
 * exactly true (anything else, missing included, counts as an embedded frame)
 */
export function requestFrame(details: { requestingUrl?: string; isMainFrame?: unknown }, fallbackUrl = ''): { url: string; isMainFrame: boolean } {
  return { url: details.requestingUrl || fallbackUrl, isMainFrame: details.isMainFrame === true }
}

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
 * a capture device is about to be handed to a frame of wc: returns the final answer and, when it is yes, tells the
 * indicator. Call it with the answer that was going to be given. No: while the tab's page visit is stopped; when the
 * request came from a document the main frame has since left (document: documentOf at the request); when no tab
 * holds the contents (a popup's contents never adopted into a tab has no row to show the mark on).
 */
export function captureGrant(wc: WebContents | null | undefined, kinds: CaptureKinds, frame: { url: string; isMainFrame: boolean }, allow: boolean, document?: number): boolean {
  if (!allow) return false
  if (!wc || wc.isDestroyed()) return false
  if (closed.has(wc)) return false
  if (document !== undefined && document !== documentOf(wc)) return false
  let held = false
  try {
    held = listener?.({ wc, kinds, frameUrl: frame.url, isMainFrame: frame.isMainFrame }) === true
  } catch {
    /* a failing indicator denies rather than grants without a mark */
  }
  return held
}

/** whether the tab's page visit was stopped from the row */
export function captureClosed(wc: WebContents | null | undefined): boolean {
  return Boolean(wc && closed.has(wc))
}

/** Stop on the row: deny every capture request of this page visit */
export function closeCapture(wc: WebContents): void {
  closed.add(wc)
}

/** the tab's main frame committed a new document (or its page went away): it may ask again */
export function reopenCapture(wc: WebContents): void {
  closed.delete(wc)
  documents.set(wc, documentOf(wc) + 1)
}
