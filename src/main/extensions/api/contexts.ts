// runtime.getContexts and extension.getViews for the extension pages swyr hosts. The engine gives swyr's extension
// pages no view type, so its own answers knew only the worker and offscreen documents: an extension's tabs and its
// action popup were never listed, and getViews found no page at all. swyr lists them itself:
//  - runtime.swyrContexts: the caller's own pages in its own profile session, each with Chrome's context fields: a
//    page in a tab (and a frame of the extension inside a tab) is a TAB context with the tab, window and frame, the
//    action popup a POPUP context with the window it opened from, a side panel a SIDE_PANEL context (sidePanel.ts).
//    Never another extension's pages; a private window's tabs are in another session and never listed.
//  - swyr:crx-self-context (synchronous, for getViews): what the asking page itself is (its view type, tab and
//    window), so getViews can include the calling page when the filter matches it. Pages in other tabs or windows
//    cannot be handed over as window objects (each page is its own document with no reference to the others), so
//    getViews still returns only what the engine finds plus the calling page.
import { webContents, type BaseWindow, type Session, type WebContents } from 'electron'
import crypto from 'node:crypto'
import { onSync } from '../../security/IpcGuard'
import { apiHandler, type LibraryContext } from './common'
import type { ExtensionApiHost } from './host'

export const SELF_CONTEXT_CHANNEL = 'swyr:crx-self-context'

export interface ExtensionContext {
  contextType: 'TAB' | 'POPUP' | 'SIDE_PANEL'
  contextId: string
  documentId: string
  documentUrl: string
  documentOrigin: string
  tabId: number
  windowId: number
  frameId: number
  incognito: false
}

export interface SelfContext {
  type: 'tab' | 'popup' | 'side_panel' | 'other'
  tabId: number
  windowId: number
}

/** a document's ids, the same for as long as the frame shows that address (Chrome's are per document) */
const SALT = crypto.randomBytes(16).toString('hex')
function idsOf(key: string): { contextId: string; documentId: string } {
  const h = crypto.createHash('sha256').update(SALT + key).digest('hex')
  return { contextId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`, documentId: h.slice(32, 64).toUpperCase() }
}

export class ExtensionContexts {
  /** action popups: their page and the window they opened from */
  private readonly popups = new WeakMap<WebContents, BaseWindow>()
  private readonly sessions = new Set<Session>()
  private wired = false

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly panels: (extensionId: string, ses: Session) => unknown[]
  ) {}

  install(ctx: LibraryContext): void {
    this.sessions.add(ctx.session)
    apiHandler(ctx.router, 'runtime.swyrContexts', (e) => this.list(ctx.session, e.extension.id))
    if (this.wired) return
    this.wired = true
    onSync(SELF_CONTEXT_CHANNEL, ['extensionPage'], (s) => (this.sessions.has(s.wc.session) ? this.self(s.wc) : null))
  }

  /** an action popup opened from a window (Extensions.popupCreated) */
  popupOpened(wc: WebContents, parent: BaseWindow | undefined): void {
    if (parent) this.popups.set(wc, parent)
  }

  private windowIdOf(win: BaseWindow | undefined): number {
    if (!win) return -1
    return this.host.windows().find((w) => w.win === win && !w.incognito)?.id ?? -1
  }

  /** what an extension page itself is, for extension.getViews */
  self(wc: WebContents): SelfContext {
    const w = this.host.windowOfTab(wc)
    if (w && !w.incognito) return { type: 'tab', tabId: wc.id, windowId: w.id }
    if (this.popups.has(wc)) return { type: 'popup', tabId: -1, windowId: this.windowIdOf(this.popups.get(wc)) }
    const url = wc.getURL()
    const id = /^chrome-extension:\/\/([a-p]{32})\//.exec(url)?.[1]
    const panel = id ? (this.panels(id, wc.session) as Array<{ documentUrl?: string; windowId?: number }>).find((p) => p.documentUrl === url) : undefined
    if (panel) return { type: 'side_panel', tabId: -1, windowId: panel.windowId ?? -1 }
    return { type: 'other', tabId: -1, windowId: -1 }
  }

  /** the TAB, POPUP and SIDE_PANEL contexts of one extension in one profile session */
  list(ses: Session, extensionId: string): ExtensionContext[] {
    const origin = `chrome-extension://${extensionId}`
    const own = (url: string): boolean => url.startsWith(`${origin}/`)
    const out: ExtensionContext[] = []
    const add = (contextType: ExtensionContext['contextType'], key: string, url: string, tabId: number, windowId: number, frameId: number): void => {
      out.push({ contextType, ...idsOf(`${key}|${url}`), documentUrl: url, documentOrigin: origin, tabId, windowId, frameId, incognito: false })
    }
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (wc.isDestroyed() || wc.session !== ses) continue
        const w = this.host.windowOfTab(wc)
        if (w) {
          if (w.incognito) continue
          // the tab's own document and every frame of the extension inside it (an options page in an iframe)
          for (const f of wc.mainFrame.framesInSubtree) {
            if (f.isDestroyed() || !own(f.url)) continue
            add('TAB', `tab:${wc.id}:${f.processId}:${f.routingId}`, f.url, wc.id, w.id, f === f.top ? 0 : f.frameTreeNodeId)
          }
          continue
        }
        if (this.popups.has(wc) && own(wc.getURL())) add('POPUP', `popup:${wc.id}`, wc.getURL(), -1, this.windowIdOf(this.popups.get(wc)), 0)
      } catch {
        /* gone meanwhile */
      }
    }
    out.push(...(this.panels(extensionId, ses) as ExtensionContext[]))
    return out
  }
}
