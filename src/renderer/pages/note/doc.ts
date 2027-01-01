// Helpers shared by the note and canvas pages: the document id from the URL and change events from the main process.

/** swyr://note/<id> and swyr://canvas/<id>: the id is the first path segment */
export function docIdFromLocation(): string {
  const seg = window.location.pathname.replace(/^\/+/, '').split('/')[0] ?? ''
  return /^[A-Za-z0-9_-]{1,64}$/.test(seg) ? seg : ''
}

/** this page's name in its saves: main tells its own saves from another page's by it */
export const PAGE = crypto.randomUUID()

export interface DocUpdate {
  docId: string
  kind: 'note' | 'canvas'
  /** the page whose save made the change (none: a command) */
  from?: string
  /** note: the new content, set from outside the page */
  markdown?: string
  title?: string
  /** note, with markdown: its name as it is stored, for a page that has none yet */
  storedTitle?: string
  rev?: number
  /** canvas: element skeletons main added */
  add?: Record<string, unknown>[]
  /** canvas: the new board, saved from another page or set by a command */
  elements?: Record<string, unknown>[]
  files?: Record<string, unknown>
  appState?: Record<string, unknown>
  /** the page is about to go (its window closes, swyr quits): save the last edit now, then send document.flushed */
  flush?: boolean
  /** with flush: the page may stay open (its tab is to close), so it answers once its save was, and asks about an edit it cannot save */
  stay?: boolean
}

/** the page holds an edit it cannot save and asks the person about it: main keeps its tab open then */
export const markUnsaved = (on: boolean): void => void document.documentElement.toggleAttribute('data-unsaved', on)

/** the main process dispatches 'doc-updated' on window when a document changes outside its page */
export function onDocUpdated(docId: string, cb: (u: DocUpdate) => void): () => void {
  const fn = (e: Event): void => {
    const detail = (e as CustomEvent<DocUpdate>).detail
    // what this page saved itself comes back to it when its window shows the document twice
    if (detail && detail.docId === docId && detail.from !== PAGE) cb(detail)
  }
  window.addEventListener('doc-updated', fn)
  return () => window.removeEventListener('doc-updated', fn)
}

/** runs fn once the calls pause for ms, and at the latest maxMs after the first call still waiting */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number, maxMs: number): { run: (...args: A) => void; cancel: () => void; flush: () => void; take: () => A | null; waiting: () => boolean } {
  let timer: number | null = null
  let last: A | null = null
  let since = 0
  return {
    run(...args: A) {
      const now = performance.now()
      if (last === null) since = now
      last = args
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        const a = last
        last = null
        if (a) fn(...a)
      }, Math.max(0, Math.min(ms, since + maxMs - now)))
    },
    cancel() {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      last = null
    },
    flush() {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      const a = last
      last = null
      if (a) fn(...a)
    },
    /** the arguments of the call still waiting, which no longer runs (null when none waits) */
    take() {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      const a = last
      last = null
      return a
    },
    waiting: () => last !== null
  }
}

/** typing or drawing that never pauses is saved at least this often */
export const MAX_SAVE_MS = 2000

export function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}
