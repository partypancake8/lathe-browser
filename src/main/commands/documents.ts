// Notes, canvases and Live Folders (round 3b): note.*, canvas.*, liveFolder.*, documents.*, library.media.
import { randomUUID } from 'node:crypto'
import { webContents, type WebContents } from 'electron'
import type { CanvasDocument, DocumentSummary, Item, MediaEntry, NoteDocument, PersistedState, Section, SwyrDocument } from '@shared/types'
import { NOTE_MAX_CHARS } from '@shared/types'
import { blankItems, childrenOf, itemTitle, nextOrder, siblingsOf, sortedSpaces, spaceById } from '@shared/ops'
import { newId } from '../util/id'
import { documents, docIdFromUrl, docUrl, isDocId } from '../documents/DocumentStore'
import { blankBoardDataUrl } from '../documents/BoardThumb'
import { AUTO_REFRESH_MS, cleanConfig, isLiveSource, liveFolders, privateProfileOf, refreshFolder } from '../livefolders/LiveFolders'
import { allMayClose, archiveItems } from './builtins'
import type { Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { cleanToken, secretFor, setSecretFor } from '../secrets/Secrets'
import { recentMedia } from '../media/Media'
import { inputAt } from '../security/UserGesture'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const NOTE_TITLE = 'Untitled note'
export const CANVAS_TITLE = 'Untitled canvas'

/** commands the swyr://note, swyr://canvas and swyr://library pages may run */
export const DOCUMENT_PAGE_COMMANDS = [
  'note.new',
  'note.get',
  'note.setContent',
  'note.setTitle',
  'canvas.new',
  'canvas.get',
  'canvas.save',
  'canvas.setTitle',
  'canvas.getElements',
  'documents.list',
  'documents.delete',
  'document.open',
  'library.media',
  'library.mediaRecent',
  'media.toggle',
  'media.activate',
  'media.pip',
  'media.close'
]

// ----- helpers

/** the revision of each document's content (a note's text, a canvas's board): one up with every change, whoever made it */
const revs = new Map<string, number>()
const rev = (id: string): number => revs.get(id) ?? 0
/** the page whose saves made the latest revisions of a document, and the revision its first one of them was made on */
const runs = new Map<string, { page: string; from: number }>()

/** the content of a document changed: a new revision. page: the page whose save it was (none for a command) */
function nextRev(id: string, page?: string): number {
  if (page === undefined) runs.delete(id)
  else if (runs.get(id)?.page !== page) runs.set(id, { page, from: rev(id) })
  revs.set(id, rev(id) + 1)
  return rev(id)
}

/**
 * whether a page's save was made on the content stored now: on its latest revision, or on an older one that only this
 * page's own saves came after (a page sends its next save without waiting for the answer to the last one)
 */
function savedOnLatest(id: string, p: Record<string, unknown>): boolean {
  const base = num(p.baseRev)
  if (base === rev(id)) return true
  const run = runs.get(id)
  return base !== undefined && run !== undefined && run.page === str(p.page) && base >= run.from && base < rev(id)
}

/** the revision of its note that a page showed as it is stored, because its editor cannot display the text */
const notShown = new WeakMap<WebContents, { docId: string; rev: number }>()

/** a note page tells that of the note it shows (ipc.ts, which knows the page that sent it) */
export function noteNotShown(wc: WebContents, p: Record<string, unknown>): boolean {
  const docId = str(p.docId)
  const at = num(p.rev)
  if (!docId || at === undefined || wc.isDestroyed() || docIdFromUrl(wc.getURL())?.id !== docId) return false
  notShown.set(wc, { docId, rev: at })
  return true
}

/**
 * a page's content write for the note it told that of is not made unless it was made on a later text: what the page gets
 * then, as from a save on an old text. null: the write is checked as any other. Asking for the note again ends it
 */
export function refusedNotShown(core: Core, w: SwyrWindow | undefined, wc: WebContents, command: string, p: Record<string, unknown>): Record<string, unknown> | null {
  const told = notShown.get(wc)
  if (!told || (command !== 'note.get' && command !== 'note.setContent')) return null
  const doc = docOf(core, p, w, 'note') as NoteDocument | undefined
  if (doc?.id !== told.docId) return null
  if (command === 'note.get') notShown.delete(wc)
  else if ((num(p.baseRev) ?? 0) <= told.rev) return { ok: false, rev: rev(doc.id), markdown: doc.markdown }
  return null
}

/** canvas elements main added while a page showed the board, kept until a save from that page includes them */
const pendingCanvas = new Map<string, Map<string, Record<string, unknown>>>()

function itemsFor(s: PersistedState, docId: string): Item[] {
  return s.items.filter((i) => docIdFromUrl(i.url)?.id === docId)
}

/**
 * whether a window may see or change a document: a private window's notes and canvases are seen only by that window
 * (any other window, and a later private one, never learns of them)
 */
function mayUse(w: SwyrWindow | undefined, docId: string): boolean {
  const store = documents()
  if (!store.isEphemeral(docId)) return true
  const owner = store.ownerOf(docId)
  if (!owner || !w || !w.incognito || w.closed) return false
  return w.privateProfileId === owner
}

/** the id of the document a payload names, when the window may use it: docId, or itemId (or id) of a note or canvas item, or the active item */
function docIdOf(core: Core, p: Record<string, unknown>, w: SwyrWindow | undefined): string | undefined {
  let id = str(p.docId)
  if (!id) {
    const itemId = str(p.itemId) ?? str(p.id) ?? w?.activeItemId ?? undefined
    const item = core.store.state.items.find((i) => i.id === itemId)
    id = docIdFromUrl(item?.url)?.id
  }
  return id && isDocId(id) && mayUse(w, id) ? id : undefined
}

/** the document a payload names (docIdOf) */
function docOf(core: Core, p: Record<string, unknown>, w: SwyrWindow | undefined, kind?: 'note' | 'canvas'): SwyrDocument | undefined {
  const id = docIdOf(core, p, w)
  const doc = id ? documents().get(id) : undefined
  return doc && (!kind || doc.kind === kind) ? doc : undefined
}

/** what is known of a document whose file could not be read: its id tells the kind (else a tab of it), and a tab its name */
function unreadOf(core: Core, id: string): Pick<SwyrDocument, 'id' | 'kind' | 'title'> {
  const s = core.store.state
  const item = [...s.items, ...s.archive.map((a) => a.item)].find((i) => docIdFromUrl(i.url)?.id === id)
  const kind = /^(note|canvas)_/.exec(id)?.[1] ?? docIdFromUrl(item?.url)?.kind ?? 'note'
  return { id, kind: kind as 'note' | 'canvas', title: item?.title || `unreadable ${kind}` }
}

/** the document a payload names when its file is there and could not be read (after docOf gave none) */
function unreadDocOf(core: Core, p: Record<string, unknown>, w: SwyrWindow | undefined): ReturnType<typeof unreadOf> | undefined {
  const id = docIdOf(core, p, w)
  return id && documents().isUnreadable(id) ? unreadOf(core, id) : undefined
}

/** the open pages that show a document, in every window that may see it */
function pagesFor(core: Core, docId: string): WebContents[] {
  const out: WebContents[] = []
  for (const w of core.windows) {
    if (!mayUse(w, docId)) continue
    for (const [, v] of w.tabs.views) {
      const wc = v.webContents
      if (!wc.isDestroyed() && docIdFromUrl(wc.getURL())?.id === docId) out.push(wc)
    }
  }
  return out
}

/** one page is told of a document's change; false when it cannot be (it is going away) */
function tell(wc: WebContents, detail: Record<string, unknown>): boolean {
  try {
    wc.send('swyr:doc-updated', detail)
    return true
  } catch {
    return false
  }
}

/**
 * tell the open pages of a document about a change made outside them (the page listens for 'doc-updated'). saved: the
 * payload of the page's save that made the change, and its window. That page passes over what carries its own name; it is
 * not told at all when it is the one page of its window that shows the document, so its own content does not come back
 */
function pushToPages(core: Core, docId: string, detail: Record<string, unknown>, saved?: { w: SwyrWindow | undefined; p: Record<string, unknown> }): number {
  // sent as data over IPC (the page preload turns it into the event); no script is built from document content
  const from = saved ? str(saved.p.page) : undefined
  let pages = pagesFor(core, docId)
  if (from !== undefined && saved?.w && saved.p.going !== true) {
    const here = pages.filter((wc) => saved.w?.tabs.idOf(wc))
    if (here.length === 1) pages = pages.filter((wc) => wc !== here[0])
  }
  for (const wc of pages) tell(wc, { docId, ...detail, ...(from !== undefined ? { from } : {}) })
  return pages.length
}

/**
 * tell the open Library pages that a document's summary changed (a new canvas thumbnail), so they list it again: only
 * in windows that may see the document (a private window's canvas is never named to another window)
 */
function pushToLibrary(core: Core, docId: string, detail: Record<string, unknown>): void {
  for (const w of core.windows) {
    if (!mayUse(w, docId)) continue
    for (const [, v] of w.tabs.views) {
      const wc = v.webContents
      if (!wc.isDestroyed() && /^swyr:\/\/library(\/|$|[?#])/.test(wc.getURL())) tell(wc, { docId, ...detail })
    }
  }
}

/** rename the sidebar items of a document (unless the user gave an item its own name) */
function retitleItems(core: Core, docId: string, title: string): void {
  const items = itemsFor(core.store.state, docId)
  if (!items.length) return
  core.store.update(() => {
    for (const it of items) it.title = title
  })
}

function createDocItem(core: Core, w: SwyrWindow | undefined, kind: 'note' | 'canvas', p: Record<string, unknown>): string | undefined {
  const s = core.store.state
  // a blank window makes it in the space under it, as tab.new does (the item is the window's own, see addItemFor)
  const space = w ? (w.blank ? w.space() : w.spaceFor(str(p.spaceId))) : (spaceById(s, str(p.spaceId)) ?? sortedSpaces(s)[0])
  if (!space) return undefined
  const fallback = kind === 'note' ? NOTE_TITLE : CANVAS_TITLE
  const title = (str(p.title) ?? '').trim().slice(0, 300) || fallback
  const id = newId(kind)
  // round 8: notes and canvases made in a private window live in memory only and are never written to disk
  const priv = space.incognito === true || s.profiles.some((x) => x.id === space.profileId && x.incognito)
  if (priv) documents().markEphemeral(id, space.profileId)
  const doc: SwyrDocument =
    kind === 'note'
      ? { id, kind: 'note', title, markdown: typeof p.markdown === 'string' ? p.markdown : '', updatedAt: 0 }
      : { id, kind: 'canvas', title, elements: [], appState: {}, files: {}, updatedAt: 0 }
  documents().put(doc)
  // a canvas has a thumbnail from the start (an empty board); the canvas page replaces it with every save
  if (doc.kind === 'canvas') documents().setThumbnail(id, blankBoardDataUrl())
  const section: Section = str(p.section) === 'pinned' ? 'pinned' : 'today'
  const itemId = addItemFor(core, w, doc, space.id, section, p.activate !== false)
  return itemId
}

/**
 * a new sidebar item (Today, or Pinned) that opens a document. In a blank window it is one of that window's own Today
 * items, as a tab.new there is: listed in its list, never in the space's, and gone with the window
 */
function addItemFor(core: Core, w: SwyrWindow | undefined, doc: Pick<SwyrDocument, 'id' | 'kind' | 'title'>, spaceId: string, asked: Section, activate: boolean): string {
  const s = core.store.state
  const blank = w?.blank ? w.id : undefined
  const space = (blank !== undefined && w ? w.space() : spaceById(s, spaceId)) ?? sortedSpaces(s)[0]
  const section: Section = blank !== undefined ? 'today' : asked
  const windowKey = blank === undefined && section === 'today' && !space.incognito ? core.homeKey(w) : undefined
  const now = Date.now()
  const url = docUrl(doc.kind, doc.id)
  const item: Item = {
    id: newId(doc.kind),
    spaceId: space.id,
    profileId: space.profileId,
    parentId: null,
    section,
    kind: doc.kind,
    order: nextOrder(blank !== undefined ? blankItems(s, blank) : siblingsOf(s, { section, spaceId: space.id, profileId: space.profileId, parentId: null, windowKey })),
    customTitle: null,
    pinnedUrl: section === 'today' ? null : url,
    url,
    title: doc.title,
    favicon: null,
    createdAt: now,
    lastActiveAt: now,
    ...(blank !== undefined ? { blankWindow: blank } : {}),
    ...(windowKey !== undefined ? { windowKey } : {})
  }
  core.store.update((st) => st.items.push(item))
  if (w && activate) {
    if (space.id !== w.activeSpaceId) w.activeSpaceId = space.id
    w.activate(item.id)
  } else core.scheduleBroadcast()
  return item.id
}

/** a page opens a document whose file could not be read whole: the person is told, as the page shows only what could be */
function tellDamaged(w: SwyrWindow | undefined, doc: SwyrDocument): void {
  if (w && documents().isDamaged(doc.id)) w.toast(`Part of this ${doc.kind} could not be read. Its damaged file is kept.`, { ms: 8000, wide: true })
}

/** what a page gets that asks for a document there is none of (null), or whose file could not be read: the person is told then */
function noDocument(core: Core, p: Record<string, unknown>, w: SwyrWindow | undefined): { unreadable: true } | null {
  const doc = unreadDocOf(core, p, w)
  if (!doc) return null
  w?.notice(`this ${doc.kind} could not be read. its file is still there`)
  return { unreadable: true }
}

/** from now on, changes to a damaged document that are not saved are said in the window that shows it, else in the one in use */
export function tellUnsavedDocuments(core: Core): void {
  documents().onUnsaved = (id) => {
    const items = itemsFor(core.store.state, id)
    const w = core.windows.find((x) => !x.gone() && items.some((i) => i.id === x.activeItemId)) ?? core.current()
    w?.notice('changes to a note or canvas are not saved: no copy of its damaged file could be made')
  }
}

function firstText(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const t = line.replace(/^\s*(#+|[-*+]\s+\[[ xX]\]|[-*+]|\d+\.|>)\s*/, '').replace(/[*_`~]|!\[[^\]]*\]\([^)]*\)/g, '').trim()
    if (t) return t.slice(0, 140)
  }
  return ''
}

/** where a document is in the sidebar */
function placesOf(core: Core, docId: string): Pick<DocumentSummary, 'itemIds' | 'spaceIds'> {
  const items = itemsFor(core.store.state, docId)
  return { itemIds: items.map((i) => i.id), spaceIds: [...new Set(items.map((i) => i.spaceId).filter((x): x is string => Boolean(x)))] }
}

function summarize(core: Core, doc: SwyrDocument): DocumentSummary {
  const live = (el: Record<string, unknown>): boolean => el.isDeleted !== true
  return {
    id: doc.id,
    kind: doc.kind,
    title: doc.title || (doc.kind === 'note' ? NOTE_TITLE : CANVAS_TITLE),
    updatedAt: doc.updatedAt,
    ...placesOf(core, doc.id),
    preview: doc.kind === 'note' ? firstText(doc.markdown) : `${doc.elements.filter(live).length} ${doc.elements.filter(live).length === 1 ? 'element' : 'elements'}`,
    ...(doc.kind === 'canvas' ? { thumbnail: documents().thumbnail(doc.id) ?? blankBoardDataUrl() } : {})
  }
}

// ----- canvas elements made by main: Excalidraw element skeletons, turned into full elements by the page

const elementId = (): string => randomUUID().replace(/-/g, '').slice(0, 20)

/** a skeleton is stored as-is until a canvas page converts it (convertToExcalidrawElements) and saves the real elements */
function textSkeleton(text: string, x: number, y: number): Record<string, unknown> {
  return { id: elementId(), type: 'text', x, y, text, fontSize: 20, strokeColor: '#1e1e1e', swyrSkeleton: true }
}

function linkSkeleton(url: string, title: string, x: number, y: number): Record<string, unknown> {
  let host = url
  try {
    host = new URL(url).hostname.replace(/^www\./, '')
  } catch {
    /* keep the raw text */
  }
  const label = `${title}\n${host}`
  return {
    id: elementId(),
    type: 'rectangle',
    x,
    y,
    width: Math.max(220, Math.min(420, 12 * Math.max(title.length, host.length) + 40)),
    height: 76,
    link: url,
    backgroundColor: '#dbe8ff',
    strokeColor: '#1d4ed8',
    fillStyle: 'solid',
    roundness: { type: 3 },
    label: { text: label, fontSize: 18, strokeColor: '#0f172a' },
    swyrSkeleton: true
  }
}

/** a free spot below the board's content for an element added without coordinates */
function nextSpot(doc: CanvasDocument): { x: number; y: number } {
  let bottom = 0
  let left = Infinity
  for (const e of doc.elements) {
    if (e.isDeleted === true) continue
    const y = (num(e.y) ?? 0) + (num(e.height) ?? 40)
    bottom = Math.max(bottom, y)
    left = Math.min(left, num(e.x) ?? 0)
  }
  return { x: Number.isFinite(left) ? left : 100, y: bottom ? bottom + 40 : 100 }
}

function addCanvasElement(core: Core, doc: CanvasDocument, el: Record<string, unknown>): Record<string, unknown> {
  doc.elements = [...doc.elements, el]
  documents().put(doc)
  const pages = pushToPages(core, doc.id, { kind: 'canvas', add: [el] })
  if (pages) {
    const pend = pendingCanvas.get(doc.id) ?? new Map<string, Record<string, unknown>>()
    pend.set(String(el.id), el)
    pendingCanvas.set(doc.id, pend)
  }
  return el
}

/** where a page looks at the board: each page has its own, and it is no part of the content */
const VIEW_KEYS = ['scrollX', 'scrollY', 'zoom']
const APP_STATE_KEYS = [...VIEW_KEYS, 'viewBackgroundColor', 'gridSize', 'gridModeEnabled', 'theme', 'currentItemFontFamily', 'currentItemStrokeColor']

function appStateSubset(raw: unknown, keys = APP_STATE_KEYS): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const k of keys) {
    const v = (raw as Record<string, unknown>)[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

/** the board of a save: its elements, and the files (images) they use; files as they are kept when the save has none */
function boardOf(p: Record<string, unknown>, kept: Record<string, unknown>[] = [], files: Record<string, unknown> = {}): Pick<CanvasDocument, 'elements' | 'files'> {
  const elements = [...(p.elements as unknown[]).filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object'), ...kept]
  if (!p.files || typeof p.files !== 'object' || Array.isArray(p.files)) return { elements, files }
  // keep only files the board still uses
  const used = new Set(elements.map((e) => e.fileId).filter((x): x is string => typeof x === 'string'))
  return { elements, files: Object.fromEntries(Object.entries(p.files as Record<string, unknown>).filter(([k]) => used.has(k))) }
}

/** the content of a canvas as its other pages take it: the board without where one page looks at it */
function boardPush(doc: CanvasDocument): Record<string, unknown> {
  const { elements, files } = doc
  return { kind: 'canvas', elements, files, appState: appStateSubset(doc.appState, APP_STATE_KEYS.filter((k) => !VIEW_KEYS.includes(k))), rev: rev(doc.id) }
}

/**
 * the content of a page that goes and could not be saved, because the document changed elsewhere: kept as a document of
 * its own beside it. Its item id, or undefined when none could be made
 */
function keepAsCopy(core: Core, w: SwyrWindow | undefined, doc: SwyrDocument, p: Record<string, unknown>): string | undefined {
  const title = `${(str(p.title) ?? doc.title).trim() || (doc.kind === 'note' ? NOTE_TITLE : CANVAS_TITLE)} (your copy)`
  const itemId = createDocItem(core, w, doc.kind, { title, markdown: p.markdown, activate: false })
  if (doc.kind === 'note' || !itemId) return itemId
  const copy = documents().get(docIdFromUrl(core.store.state.items.find((i) => i.id === itemId)?.url)?.id ?? '')
  if (copy?.kind !== 'canvas') return undefined
  Object.assign(copy, boardOf(p, [], doc.files), { appState: appStateSubset(p.appState) })
  documents().put(copy)
  return itemId
}

// ----- media for the Library

/** the tabs that play now, as one window may list them: a private window's are listed in its own windows only */
export function mediaEntries(core: Core, viewer?: SwyrWindow): MediaEntry[] {
  const out: MediaEntry[] = []
  for (const w of core.windows) {
    if ((w.privateProfileId ?? null) !== (viewer?.privateProfileId ?? null)) continue
    const ids = new Set<string>([...(w.media.current ? [w.media.current] : []), ...w.media.playing])
    for (const id of ids) {
      const kept = core.store.state.items.find((i) => i.id === id)
      if (!kept || !w.tabs.get(id)) continue
      const item = w.media.pageOf(kept)
      out.push({ itemId: id, windowId: w.id, title: itemTitle(item), url: item.url, favicon: item.favicon, playing: w.media.playing.has(id) })
    }
  }
  return out
}

/** the documents for Export data: every note and canvas that could be read, in full, and how many could not */
export function exportDocuments(): { docs: { folder: string; documents: SwyrDocument[] }; unread: number } {
  const store = documents()
  store.flush()
  const unread = store.unreadable().length
  return { docs: { folder: store.dir, documents: store.list().filter((d) => !store.isEphemeral(d.id)) }, unread }
}

// ----- the pages' last edits

/** pages asked to save at once (flushDocumentPages), by webContents id: a page's own answer ends its waits */
const flushWaits = new Map<number, Array<() => void>>()

/**
 * a page answered document.flushed (ipc.ts, which knows the page that sent it): its last save arrived before this.
 * Only a page that was asked, for the document it shows; false for any other.
 */
export function documentFlushed(wc: WebContents, docId: unknown): boolean {
  if (wc.isDestroyed() || !str(docId) || docIdFromUrl(wc.getURL())?.id !== docId) return false
  const waits = flushWaits.get(wc.id)
  flushWaits.delete(wc.id)
  for (const done of waits ?? []) setImmediate(done)
  return Boolean(waits?.length)
}

/** how long a note or canvas page gets to save its last edit before it goes */
const FLUSH_WAIT_MS = 1000

/** whether this is the page of a note or canvas that exists: its last edit may not be saved yet (none for a page that ended) */
export function isDocumentPage(wc: WebContents | undefined | null): wc is WebContents {
  if (!wc || wc.isDestroyed() || wc.isCrashed()) return false
  const doc = docIdFromUrl(wc.getURL())
  return Boolean(doc && documents().get(doc.id))
}

/**
 * these pages save their last edit now; resolves the ones that answered, once every one did or after waitMs. stay: the
 * page may stay open, so it asks the person about an edit it cannot save, and answers when its save was; without it the
 * page goes and keeps such an edit as a copy
 */
function flushPages(wcs: WebContents[], waitMs: number, stay = false): Promise<WebContents[]> {
  const pages: Array<{ wc: WebContents; id: number; docId: string; kind: 'note' | 'canvas' }> = []
  for (const wc of new Set(wcs)) {
    const doc = wc.isDestroyed() || wc.isCrashed() ? null : docIdFromUrl(wc.getURL())
    // (a page still loading holds an edit when the person clicked or typed in it: an image of the note can be slow)
    if (doc && (!wc.isLoading() || inputAt(wc) > 0)) pages.push({ wc, id: wc.id, docId: doc.id, kind: doc.kind })
  }
  if (!pages.length) return Promise.resolve([])
  return new Promise((resolve) => {
    let left = pages.length
    const answers: WebContents[] = []
    const mine: Array<{ id: number; fn: () => void; gone: () => void }> = []
    const done = (): void => {
      clearTimeout(timer)
      for (const { id, fn, gone } of mine) {
        const list = (flushWaits.get(id) ?? []).filter((x) => x !== fn)
        if (list.length) flushWaits.set(id, list)
        else flushWaits.delete(id)
        // by id: the page may be gone by now
        const wc = webContents.fromId(id)
        wc?.off('destroyed', gone)
        wc?.off('render-process-gone', gone)
      }
      mine.length = 0
      resolve(answers)
    }
    const timer = setTimeout(done, waitMs)
    for (const p of pages) {
      let ended = false
      const end = (answered: boolean): void => {
        if (ended) return
        ended = true
        if (answered) answers.push(p.wc)
        if (--left === 0) done()
      }
      const fn = (): void => end(true)
      // a page that goes away has nothing left to send
      const gone = (): void => end(false)
      mine.push({ id: p.id, fn, gone })
      flushWaits.set(p.id, [...(flushWaits.get(p.id) ?? []), fn])
      p.wc.once('destroyed', gone)
      p.wc.once('render-process-gone', gone)
      if (!tell(p.wc, { docId: p.docId, kind: p.kind, flush: true, ...(stay ? { stay } : {}) })) gone()
    }
  })
}

/**
 * every note and canvas page in these windows (all windows when none are named) saves its last edit now, before the
 * pages go away (a window closing, swyr quitting): the pages save only a moment after each edit, and a page that is
 * closed takes an edit it has not sent yet with it. Resolves once every page answered, or after waitMs.
 */
export async function flushDocumentPages(core: Core, windows: SwyrWindow[] = core.windows, waitMs = FLUSH_WAIT_MS): Promise<void> {
  await flushPages(windows.filter((w) => !w.closed).flatMap((w) => [...[...w.tabs.views.values()].map((v) => v.webContents), ...w.tabs.leaving.keys()]), waitMs)
}

/** a note or canvas page whose tab is gone already saves its last edit; it may be closed once this resolves */
export const flushBeforeGoing = (wc: WebContents): Promise<unknown> => flushPages([wc], FLUSH_WAIT_MS)

/**
 * before tabs close: their note and canvas pages save their last edit. Resolves the pages that hold one they could not save
 * and ask the person about it: those tabs stay open. A page that does not answer in time is none of them.
 */
export async function unsavedDocumentPages(wcs: Array<WebContents | undefined>): Promise<WebContents[]> {
  const answered = await flushPages(wcs.filter(isDocumentPage), FLUSH_WAIT_MS, true)
  const asks = await Promise.all(
    answered.map((wc) => {
      if (wc.isDestroyed()) return false
      return Promise.race([
        wc.mainFrame.executeJavaScript(`document.documentElement.hasAttribute('data-unsaved')`).then((v) => v === true, () => false),
        new Promise<boolean>((r) => setTimeout(() => r(false), FLUSH_WAIT_MS))
      ])
    })
  )
  return answered.filter((_wc, i) => asks[i])
}

// ----- live folders

function startAutoRefresh(c: Commands): void {
  const timer = setInterval(() => void c.run('liveFolder.refreshAll').catch(() => undefined), AUTO_REFRESH_MS)
  timer.unref()
}

export function registerDocumentCommands(c: Commands): void {
  // ----- notes
  c.register('note.new', async ({ core, w }, p) => {
    if (p.split !== true || !w) return createDocItem(core, w, 'note', p)
    // "New Note in Split View": the note opens as a new pane of the active tab's split. Split panes are tabs, so
    // the pane is a tab on swyr://note/<id>; the standalone sidebar item is dropped once the pane exists.
    const itemId = createDocItem(core, w, 'note', { ...p, activate: false })
    const item = itemId ? core.store.state.items.find((i) => i.id === itemId) : undefined
    if (!item) return itemId
    const splitId = await core.commands.run('split.add', { url: item.url }, w)
    if (typeof splitId !== 'string') {
      w.activate(item.id)
      return itemId
    }
    core.store.update((st) => {
      st.items = st.items.filter((i) => i.id !== item.id)
    })
    return splitId
  })

  c.register('note.get', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'note')
    if (!doc) return noDocument(core, p, w)
    tellDamaged(w, doc)
    return { ...doc, rev: rev(doc.id) }
  })

  c.register('note.setContent', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'note') as NoteDocument | undefined
    if (!doc || typeof p.markdown !== 'string') return false
    const fromPage = num(p.baseRev) !== undefined
    if (fromPage && !savedOnLatest(doc.id, p)) {
      // the note changed since the page last saw it: nothing is written, and the page gets what is stored
      if (p.markdown === doc.markdown) return { ok: true, rev: rev(doc.id) }
      const copied = p.going === true ? keepAsCopy(core, w, doc, p) : undefined
      return { ok: false, rev: rev(doc.id), markdown: doc.markdown, ...(copied ? { copied } : {}) }
    }
    if (p.markdown.length > NOTE_MAX_CHARS) {
      // never cut: what is stored stays. A page that goes keeps its text as a new note, which may be longer
      const copied = p.going === true ? keepAsCopy(core, w, doc, p) : undefined
      return { ok: false, tooLarge: true, rev: rev(doc.id), ...(copied ? { copied, markdown: doc.markdown } : {}) }
    }
    doc.markdown = p.markdown
    documents().put(doc)
    nextRev(doc.id, fromPage ? (str(p.page) ?? '') : undefined)
    // every other page that shows the note takes the change (a command's change goes to all of them, with the title)
    pushToPages(core, doc.id, { kind: 'note', markdown: doc.markdown, storedTitle: doc.title, ...(fromPage ? {} : { title: doc.title }), rev: rev(doc.id) }, fromPage ? { w, p } : undefined)
    return { ok: true, rev: rev(doc.id) }
  })

  const setTitle = (kind: 'note' | 'canvas') => ({ core, w }: { core: Core; w: SwyrWindow | undefined }, p: Record<string, unknown>) => {
    const doc = docOf(core, p, w, kind)
    if (!doc || typeof p.title !== 'string') return false
    doc.title = p.title.trim().slice(0, 300)
    documents().put(doc)
    retitleItems(core, doc.id, doc.title || (kind === 'note' ? NOTE_TITLE : CANVAS_TITLE))
    pushToPages(core, doc.id, { kind, title: doc.title }, p.fromPage === true ? { w, p } : undefined)
    return true
  }
  c.register('note.setTitle', setTitle('note'))

  // ----- canvases
  c.register('canvas.new', ({ core, w }, p) => createDocItem(core, w, 'canvas', p))
  c.register('canvas.setTitle', setTitle('canvas'))

  c.register('canvas.get', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'canvas')
    if (!doc) return noDocument(core, p, w)
    tellDamaged(w, doc)
    return { ...doc, rev: rev(doc.id) }
  })

  c.register('canvas.getElements', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'canvas') as CanvasDocument | undefined
    return doc ? doc.elements : null
  })

  /**
   * the canvas page saves its board; elements main added that the page has not seen yet are kept. A save made on an older
   * revision is not written, and the page gets the one stored. `view` alone (the page was panned or zoomed) changes only
   * where the board opens, and is not written over a file that could not be read whole. `copy`: the page goes with its
   * question open, and its board is kept as a canvas of its own
   */
  c.register('canvas.save', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'canvas') as CanvasDocument | undefined
    if (!doc) return false
    if (p.view && typeof p.view === 'object') {
      doc.appState = { ...doc.appState, ...appStateSubset(p.view, VIEW_KEYS) }
      if (!documents().isDamaged(doc.id)) documents().put(doc)
      return { ok: true, rev: rev(doc.id) }
    }
    if (!Array.isArray(p.elements)) return false
    if (p.copy === true) {
      const copied = keepAsCopy(core, w, doc, p)
      return copied ? { ok: true, copied } : false
    }
    const fromPage = num(p.baseRev) !== undefined
    if (fromPage && !savedOnLatest(doc.id, p)) {
      const copied = p.going === true ? keepAsCopy(core, w, doc, p) : undefined
      return { ok: false, ...boardPush(doc), ...(copied ? { copied } : {}) }
    }
    const ids = new Set(p.elements.map((e: unknown) => String((e as Record<string, unknown> | null)?.id)))
    const pend = pendingCanvas.get(doc.id)
    const kept: Record<string, unknown>[] = []
    if (pend) {
      for (const [id, el] of pend) {
        if (ids.has(id)) pend.delete(id)
        else kept.push(el)
      }
      if (!pend.size) pendingCanvas.delete(doc.id)
    }
    Object.assign(doc, boardOf(p, kept, doc.files))
    doc.appState = appStateSubset(p.appState)
    documents().put(doc)
    nextRev(doc.id, fromPage ? (str(p.page) ?? '') : undefined)
    pushToPages(core, doc.id, boardPush(doc), fromPage ? { w, p } : undefined)
    // the page exports a small PNG of the scene with every save; the Library shows it
    if (typeof p.thumbnail === 'string' && documents().setThumbnail(doc.id, p.thumbnail)) pushToLibrary(core, doc.id, { kind: 'canvas', thumbnail: true })
    return { ok: true, kept: kept.length, rev: rev(doc.id) }
  })

  c.register('canvas.addText', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'canvas') as CanvasDocument | undefined
    const text = typeof p.text === 'string' ? p.text.slice(0, 10000) : ''
    if (!doc || !text) return false
    const spot = nextSpot(doc)
    const el = addCanvasElement(core, doc, textSkeleton(text, num(p.x) ?? spot.x, num(p.y) ?? spot.y))
    return el.id
  })

  c.register('canvas.addLink', ({ core, w }, p) => {
    const doc = docOf(core, p, w, 'canvas') as CanvasDocument | undefined
    const url = str(p.url)
    if (!doc || !url || !/^https?:\/\//i.test(url)) return false
    const spot = nextSpot(doc)
    const title = (str(p.title) ?? url).slice(0, 200)
    const el = addCanvasElement(core, doc, linkSkeleton(url, title, num(p.x) ?? spot.x, num(p.y) ?? spot.y))
    return el.id
  })

  // ----- documents (Library)
  // folder: true asks for more than the list: also whether the documents folder could not be listed
  c.register('documents.list', ({ core, w }, p) => {
    const kind = str(p.kind)
    // one whose file could not be read is listed too, after the others: no time of it is known
    const unread = documents()
      .unreadable()
      .map((id): DocumentSummary => ({ ...unreadOf(core, id), ...placesOf(core, id), updatedAt: 0, preview: '', unreadable: true }))
    const read = documents()
      .list()
      .filter((d) => mayUse(w, d.id))
      .map((d) => summarize(core, d))
    const listed = [...read.sort((a, b) => b.updatedAt - a.updatedAt), ...unread].filter((d) => !kind || d.kind === kind)
    return p.folder === true ? { documents: listed, folderUnread: documents().isFolderUnread() } : listed
  })

  /** open a document: its sidebar item in this window's space if it has one, else a new Today item */
  c.register('document.open', ({ core, w }, p) => {
    const doc = docOf(core, p, w) ?? unreadDocOf(core, p, w)
    if (!doc || !w) return false
    const items = itemsFor(core.store.state, doc.id)
    // an item this window lists: a blank window only its own, any other window none of another window's
    const shown = items.filter((i) => w.lists(i) && i.blankWindow === (w.blank ? w.id : undefined))
    const here = shown.find((i) => i.spaceId === w.activeSpaceId) ?? (w.incognito ? undefined : shown.find((i) => i.spaceId))
    if (here) {
      w.activate(here.id)
      return here.id
    }
    return addItemFor(core, w, doc, w.activeSpaceId, 'today', true)
  })

  /** delete a document for good, with every sidebar item and archive entry that points at it */
  c.register('documents.delete', ({ core, w }, p) => {
    const doc = docOf(core, p, w) ?? unreadDocOf(core, p, w)
    if (!doc) return false
    const items = itemsFor(core.store.state, doc.id)
    // the document goes first: its pages then have nothing to save it to, and make no copy of it either
    if (!documents().remove(doc.id)) {
      w?.notice(`this ${doc.kind} was not deleted: its file could not be removed`)
      return false
    }
    if (items.length) archiveItems(core, items, 'manual')
    core.store.update((st) => {
      st.archive = st.archive.filter((a) => docIdFromUrl(a.item.url)?.id !== doc.id)
    })
    revs.delete(doc.id)
    runs.delete(doc.id)
    pendingCanvas.delete(doc.id)
    return true
  })

  c.register('library.media', ({ core, w }) => mediaEntries(core, w))
  // what played earlier this session (kept in memory only, private windows never recorded)
  c.register('library.mediaRecent', () => recentMedia())

  // ----- live folders
  /** where a token goes: null for the stored one; in a private window, and for a folder of one, that window's own */
  const tokenOwner = (core: Core, w: SwyrWindow | undefined, profileId?: string): string | null =>
    w?.privateProfileId ?? (profileId ? privateProfileOf(core, profileId) : null)
  c.register('liveFolder.new', ({ core, w }, p) => {
    const s = core.store.state
    const source = p.source
    if (!isLiveSource(source)) return false
    const space = w ? w.spaceFor(str(p.spaceId)) : (spaceById(s, str(p.spaceId)) ?? sortedSpaces(s)[0])
    const name = (str(p.name) ?? str(p.title) ?? 'Live Folder').trim().slice(0, 200) || 'Live Folder'
    const raw = (p.sourceConfig && typeof p.sourceConfig === 'object' ? p.sourceConfig : {}) as Record<string, unknown>
    const token = cleanToken(raw.token)
    if (token) setSecretFor(tokenOwner(core, w, space.profileId), 'githubToken', token)
    const now = Date.now()
    const folder: Item = {
      id: newId('live'),
      spaceId: space.id,
      profileId: space.profileId,
      parentId: null,
      section: 'pinned',
      kind: 'liveFolder',
      order: nextOrder(siblingsOf(s, { section: 'pinned', spaceId: space.id, profileId: space.profileId, parentId: null })),
      customTitle: null,
      pinnedUrl: null,
      url: '',
      title: name,
      favicon: null,
      collapsed: false,
      createdAt: now,
      lastActiveAt: now,
      live: { source, sourceConfig: cleanConfig(source, raw), lastRefreshedAt: 0, error: null }
    }
    core.store.update((st) => st.items.push(folder))
    void refreshFolder(core, folder.id).catch((err) => console.error('[swyr] live folder refresh', err instanceof Error ? err.message : err))
    return folder.id
  })

  const liveOf = (core: Core, p: Record<string, unknown>): Item | undefined =>
    core.store.state.items.find((i) => i.id === (str(p.itemId) ?? str(p.id)) && i.kind === 'liveFolder')

  c.register('liveFolder.refresh', async ({ core }, p) => {
    const folder = liveOf(core, p)
    if (!folder) return false
    try {
      const n = await refreshFolder(core, folder.id)
      return { ok: true, count: n }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  c.register('liveFolder.refreshAll', async ({ core }) => {
    let n = 0
    for (const f of liveFolders(core)) {
      try {
        await refreshFolder(core, f.id)
        n++
      } catch {
        /* the error is shown on the folder row */
      }
    }
    return n
  })

  c.register('liveFolder.edit', ({ core, w }, p) => {
    const folder = liveOf(core, p)
    if (!folder?.live) return false
    const live = folder.live
    const source = isLiveSource(p.source) ? p.source : live.source
    const raw = p.sourceConfig && typeof p.sourceConfig === 'object' ? (p.sourceConfig as Record<string, unknown>) : null
    const token = raw && raw.token !== undefined ? (cleanToken(raw.token) ?? undefined) : undefined
    const changedSource = source !== live.source || raw !== null
    core.store.update(() => {
      const name = str(p.name)?.trim()
      if (name) folder.title = name.slice(0, 200)
      if (typeof p.collapsed === 'boolean') folder.collapsed = p.collapsed
      if (changedSource) folder.live = { ...live, source, sourceConfig: cleanConfig(source, raw ?? live.sourceConfig), error: null }
    })
    if (token !== undefined) setSecretFor(tokenOwner(core, w, folder.profileId), 'githubToken', token || undefined)
    if (changedSource || token !== undefined) void refreshFolder(core, folder.id).catch(() => undefined)
    return true
  })

  // the GitHub token goes to the encrypted secrets file, one given in a private window to memory only; renderers only
  // ever see whether one is set
  c.register('liveFolder.setToken', ({ core, w }, p) => {
    const token = cleanToken(p.token)
    if (token === null) return false
    const owner = tokenOwner(core, w)
    setSecretFor(owner, 'githubToken', token || undefined)
    core.store.notify()
    return Boolean(secretFor(owner, 'githubToken'))
  })
  c.register('liveFolder.hasToken', ({ core, w }) => Boolean(secretFor(tokenOwner(core, w), 'githubToken')))

  c.register('liveFolder.toggle', ({ core }, p) => {
    const folder = liveOf(core, p)
    if (!folder) return false
    const next = typeof p.collapsed === 'boolean' ? p.collapsed : !folder.collapsed
    core.store.update(() => (folder.collapsed = next))
    return next
  })

  c.register('liveFolder.delete', async ({ core }, p) => {
    const target = liveOf(core, p)
    if (!target) return false
    // the pages open from its list are asked first, and a Stay keeps the folder with all of them
    if (!(await allMayClose(core, childrenOf(core.store.state, target.id)))) return false
    const folder = core.store.state.items.find((i) => i.id === target.id)
    if (!folder) return false
    const kids = childrenOf(core.store.state, folder.id)
    const ids = new Set([folder.id, ...kids.map((k) => k.id)])
    for (const w of core.windows) {
      if (w.activeItemId && ids.has(w.activeItemId)) {
        w.activeItemId = null
        w.lastActiveBySpace.delete(w.activeSpaceId)
        const pick = w.pickItemForSpace(w.space())
        if (pick && !ids.has(pick.id)) w.activate(pick.id, { focus: false })
      }
    }
    core.store.update((st) => (st.items = st.items.filter((i) => !ids.has(i.id))))
    for (const id of ids) core.destroyItemViews(id)
    for (const w of core.windows) w.layout()
    return true
  })

  /** the editor dialog (overlay): with itemId it edits that folder, without it creates one */
  c.register('liveFolder.editor', ({ core, w }, p) => {
    if (!w) return false
    const folder = liveOf(core, p)
    w.openOverlay({ kind: 'dialog', dialog: 'liveFolder', itemId: folder?.id })
    return true
  })

  startAutoRefresh(c)
}
