// Notes and canvases: one JSON file per document at userData/documents/<id>.json, with debounced atomic writes.
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { CanvasDocument, NoteDocument, SwyrDocument } from '@shared/types'
import { onQuitCleanup } from '../util/QuitCleanup'

const WRITE_DELAY_MS = 300
/** changes that keep coming are written at the latest this long after the first one not yet on disk */
const MAX_WRITE_DELAY_MS = 2000
/** a failed write is tried again after this long, doubling up to RETRY_MAX_MS */
const RETRY_FIRST_MS = 500
const RETRY_MAX_MS = 30000
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const THUMB_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/
/** a thumbnail is small (about 320 px on its long side); anything bigger is refused */
const THUMB_MAX = 1_500_000

export const isDocId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id)

/** the document a swyr://note/<id> or swyr://canvas/<id> URL points at */
export function docIdFromUrl(url: string | null | undefined): { kind: 'note' | 'canvas'; id: string } | null {
  const m = /^swyr:\/\/(note|canvas)\/([A-Za-z0-9_-]{1,64})\/?(?:[?#].*)?$/.exec(url ?? '')
  return m ? { kind: m[1] as 'note' | 'canvas', id: m[2] } : null
}

export function docUrl(kind: 'note' | 'canvas', id: string): string {
  return `swyr://${kind}/${id}`
}

function normalize(raw: Record<string, unknown>, id: string): SwyrDocument | null {
  const title = typeof raw.title === 'string' ? raw.title : ''
  const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : 0
  if (raw.kind === 'note') {
    return { id, kind: 'note', title, markdown: typeof raw.markdown === 'string' ? raw.markdown : '', updatedAt }
  }
  if (raw.kind === 'canvas') {
    const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
    return {
      id,
      kind: 'canvas',
      title,
      elements: Array.isArray(raw.elements) ? (raw.elements.filter((e) => e && typeof e === 'object') as Record<string, unknown>[]) : [],
      appState: obj(raw.appState),
      files: obj(raw.files),
      updatedAt
    }
  }
  return null
}

export class DocumentStore {
  readonly dir: string
  private readonly cache = new Map<string, SwyrDocument>()
  private readonly dirty = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  /** when the oldest change not yet on disk was made (0: everything is written) */
  private dirtySince = 0
  private scanned = false
  /** private window documents (id to the private profile that owns them): kept in memory, never written */
  private readonly ephemeral = new Map<string, string>()
  /** private window documents whose window closed: gone, and never stored again (a late save from their page) */
  private readonly forgotten = new Set<string>()
  /** failed writes in a row (the next try waits longer) */
  private failures = 0
  /** the app is quitting: every change is written at once */
  private quitting = false

  /** a document of a private window: owner is that window's private profile */
  markEphemeral(id: string, owner: string): void {
    if (isDocId(id)) this.ephemeral.set(id, owner)
  }

  isEphemeral(id: string): boolean {
    return this.ephemeral.has(id) || this.forgotten.has(id)
  }

  /** the private profile that owns a private window document (undefined for any other document) */
  ownerOf(id: string): string | undefined {
    return this.ephemeral.get(id)
  }

  /** a private window closed: its documents are dropped from memory (they were never on disk) */
  forgetOwner(owner: string): number {
    let n = 0
    for (const [id, o] of [...this.ephemeral]) {
      if (o !== owner) continue
      this.ephemeral.delete(id)
      this.forgotten.add(id)
      this.cache.delete(id)
      this.dirty.delete(id)
      this.thumbs.delete(id)
      n++
    }
    return n
  }

  /** from now on every change is written at once (the app is quitting and may end any moment) */
  setQuitting(): void {
    this.quitting = true
    this.flush()
  }

  constructor(dir = path.join(app.getPath('userData'), 'documents')) {
    this.dir = dir
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`)
  }

  private thumbFile(id: string): string {
    return path.join(this.dir, `${id}.thumb.png`)
  }

  /** canvas thumbnails (PNG data URLs) by document id; stored next to the document as <id>.thumb.png */
  private readonly thumbs = new Map<string, string | null>()

  /** store a canvas thumbnail: a data:image/png;base64 URL the canvas page exported from its scene */
  setThumbnail(id: string, dataUrl: string): boolean {
    if (!isDocId(id) || !THUMB_RE.test(dataUrl) || dataUrl.length > THUMB_MAX || this.forgotten.has(id)) return false
    this.thumbs.set(id, dataUrl)
    if (this.ephemeral.has(id)) return true
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      const target = this.thumbFile(id)
      const tmp = `${target}.tmp`
      fs.writeFileSync(tmp, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'))
      fs.renameSync(tmp, target)
    } catch (err) {
      console.error('[swyr] thumbnail write failed', id, err)
    }
    return true
  }

  /** the canvas thumbnail as a data URL, or null when the board has not been saved with one yet */
  thumbnail(id: string): string | null {
    if (!isDocId(id) || this.forgotten.has(id)) return null
    const hit = this.thumbs.get(id)
    if (hit !== undefined) return hit
    let url: string | null = null
    try {
      const buf = fs.readFileSync(this.thumbFile(id))
      if (buf.length && buf.length * 1.4 < THUMB_MAX) url = `data:image/png;base64,${buf.toString('base64')}`
    } catch {
      /* no thumbnail yet */
    }
    this.thumbs.set(id, url)
    return url
  }

  get(id: string): SwyrDocument | undefined {
    if (!isDocId(id) || this.forgotten.has(id)) return undefined
    const hit = this.cache.get(id)
    if (hit) return hit
    try {
      const doc = normalize(JSON.parse(fs.readFileSync(this.file(id), 'utf8')), id)
      if (doc) this.cache.set(id, doc)
      return doc ?? undefined
    } catch {
      return undefined
    }
  }

  note(id: string): NoteDocument | undefined {
    const d = this.get(id)
    return d?.kind === 'note' ? d : undefined
  }

  canvas(id: string): CanvasDocument | undefined {
    const d = this.get(id)
    return d?.kind === 'canvas' ? d : undefined
  }

  /** every document on disk (read once, then served from the cache) */
  list(): SwyrDocument[] {
    if (!this.scanned) {
      this.scanned = true
      try {
        for (const f of fs.readdirSync(this.dir)) {
          if (f.endsWith('.json')) this.get(f.slice(0, -5))
        }
      } catch {
        /* no documents yet */
      }
    }
    return [...this.cache.values()]
  }

  /** store a new or changed document and write it soon (at once while the app quits) */
  put(doc: SwyrDocument, opts: { touch?: boolean } = {}): SwyrDocument {
    if (this.forgotten.has(doc.id)) return doc
    if (opts.touch !== false) doc.updatedAt = Date.now()
    this.cache.set(doc.id, doc)
    this.dirty.add(doc.id)
    if (this.quitting) {
      this.flush()
      return doc
    }
    // a retry after a failed write keeps its own (longer) wait
    if (this.failures && this.timer) return doc
    if (this.timer) clearTimeout(this.timer)
    const now = Date.now()
    if (!this.dirtySince) this.dirtySince = now
    this.timer = setTimeout(() => this.flush(), Math.max(0, Math.min(WRITE_DELAY_MS, this.dirtySince + MAX_WRITE_DELAY_MS - now)))
    return doc
  }

  remove(id: string): boolean {
    if (!isDocId(id)) return false
    const had = this.cache.delete(id)
    this.dirty.delete(id)
    this.thumbs.delete(id)
    try {
      fs.rmSync(this.thumbFile(id), { force: true })
      fs.rmSync(this.file(id), { force: true })
    } catch {
      /* already gone */
    }
    return had
  }

  /**
   * write every dirty document now (write a temp file, then rename over the old one). A document stays dirty until
   * its write succeeded; failed writes are tried again by themselves, waiting longer after each failure.
   */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.dirty.size) return
    let failed = false
    try {
      fs.mkdirSync(this.dir, { recursive: true })
    } catch (err) {
      console.error('[swyr] documents folder', err)
      failed = true
    }
    for (const id of failed ? [] : [...this.dirty]) {
      const doc = this.cache.get(id)
      if (!doc || this.isEphemeral(id)) {
        this.dirty.delete(id)
        continue
      }
      const target = this.file(id)
      const tmp = `${target}.tmp`
      try {
        fs.writeFileSync(tmp, JSON.stringify(doc))
        fs.renameSync(tmp, target)
        this.dirty.delete(id)
      } catch (err) {
        failed = true
        console.error('[swyr] document write failed', id, err instanceof Error ? err.message : err)
      }
    }
    if (!failed) {
      this.failures = 0
      this.dirtySince = 0
      return
    }
    this.failures++
    this.timer = setTimeout(() => this.flush(), Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (this.failures - 1)))
  }
}

let shared: DocumentStore | null = null

/**
 * the app's document store, created on first use; flushed when the app quits, before and after the windows close,
 * and when the quit watchdog ends a quit that did not finish
 */
export function documents(): DocumentStore {
  if (!shared) {
    shared = new DocumentStore()
    const store = shared
    app.on('before-quit', () => store.flush())
    onQuitCleanup('documents', () => store.flush())
    app.on('quit', () => store.flush())
  }
  return shared
}
