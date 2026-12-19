// Document ids for webNavigation. Chrome names every document a frame shows (documentId, 32 hex digits) in the
// webNavigation events from onCommitted on and in getFrame / getAllFrames, and a frame's parent document as
// parentDocumentId; extensions key their per-page records on them. The extensions library sent no documentId in its
// events and "not-implemented" from getFrame and getAllFrames, so code that looked a page up by its document failed
// (a page store keyed on documentId threw on undefined). Here a frame gets a new id when it commits a new document
// (onCommitted), and every other event and frame lookup of that frame names the same id until its next commit; a
// main-frame commit forgets the frames of the page before. Nothing new is reachable: the ids go only into events and
// answers the gates already let through.
import crypto from 'node:crypto'
import type { WebContents } from 'electron'
import { isRecord, type LibraryContext, type Router } from './common'

/** the events that name the frame's document (onBeforeNavigate and onCreatedNavigationTarget come before it exists) */
const WITH_DOCUMENT = new Set(['onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated', 'onTabReplaced'])

type Callback = (e: unknown, ...a: unknown[]) => unknown

export class DocumentIds {
  /** "tabId:frameId" to the id of the document the frame shows */
  private readonly docs = new Map<string, string>()
  private readonly watched = new WeakSet<WebContents>()

  private static newId(): string {
    return crypto.randomBytes(16).toString('hex').toUpperCase()
  }

  private watch(ctx: LibraryContext, tabId: number): void {
    const wc = ctx.store.getTabById(tabId)
    if (!wc || this.watched.has(wc)) return
    this.watched.add(wc)
    wc.once('destroyed', () => this.forgetTab(tabId))
  }

  private forgetTab(tabId: number): void {
    const prefix = `${tabId}:`
    for (const k of [...this.docs.keys()]) if (k.startsWith(prefix)) this.docs.delete(k)
  }

  /** the id of the document a frame shows now (made the first time it is asked for) */
  idFor(tabId: number, frameId: number): string {
    const key = `${tabId}:${frameId}`
    let id = this.docs.get(key)
    if (!id) this.docs.set(key, (id = DocumentIds.newId()))
    return id
  }

  /** frame details (an event's or a getFrame answer) with the ids of its document and its parent's */
  private named(ctx: LibraryContext, details: Record<string, unknown>, tabId: number, withDocument: boolean): Record<string, unknown> {
    const out = { ...details }
    const frameId = typeof out.frameId === 'number' ? out.frameId : undefined
    if (frameId === undefined) return out
    this.watch(ctx, tabId)
    if (withDocument) out.documentId = this.idFor(tabId, frameId)
    else delete out.documentId
    const parent = typeof out.parentFrameId === 'number' ? out.parentFrameId : -1
    if (parent >= 0) out.parentDocumentId = this.idFor(tabId, parent)
    else delete out.parentDocumentId
    return out
  }

  install(ctx: LibraryContext): void {
    const router = ctx.router as Router & { handlers?: Map<string, { callback: Callback }> }
    const send = router.sendEvent.bind(router)
    router.sendEvent = (target: string | undefined, eventName: string, ...args: unknown[]): void => {
      const name = eventName.startsWith('webNavigation.') ? eventName.slice('webNavigation.'.length) : ''
      const d = args[0]
      if (!name || !isRecord(d) || typeof d.tabId !== 'number' || typeof d.frameId !== 'number') return send(target, eventName, ...args)
      if (name === 'onCommitted') {
        // a new document in this frame; a new page in the main frame also ends the frames of the page before
        if (d.frameId === 0) this.forgetTab(d.tabId)
        this.docs.set(`${d.tabId}:${d.frameId}`, DocumentIds.newId())
      }
      send(target, eventName, this.named(ctx, d, d.tabId, WITH_DOCUMENT.has(name)), ...args.slice(1))
    }
    // getFrame and getAllFrames (their gates stay inside): the ids the events name
    for (const handler of ['webNavigation.getFrame', 'webNavigation.getAllFrames']) {
      const h = router.handlers?.get(handler)
      if (!h) continue
      const orig = h.callback
      h.callback = async (e, ...a) => {
        const r = await orig(e, ...a)
        const tabId = isRecord(a[0]) && typeof a[0].tabId === 'number' ? a[0].tabId : undefined
        if (tabId === undefined) return r
        const one = (f: unknown): unknown => (isRecord(f) && typeof f.url === 'string' ? this.named(ctx, f, tabId, true) : f)
        return Array.isArray(r) ? r.map(one) : one(r)
      }
    }
  }
}
