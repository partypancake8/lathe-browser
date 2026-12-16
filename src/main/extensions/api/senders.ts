// sender.tab in extension messages. Electron describes the webContents of every message sender as a tab, so a
// message from an extension's side panel, popup or other extension view (or from a frame inside one) reaches the
// extension with a tab its own checks do not expect: Chrome gives sender.tab only for real tabs. The extension
// preload (extensionApiWorld.ts) asks here, once per sender, whether a sender's tab id is a tab, and drops sender.tab
// for the views that are not. The answer comes over a synchronous IPC so the listener sees the fixed sender.
import { webContents, type Session, type ServiceWorkerMain } from 'electron'
import { onSync } from '../../security/IpcGuard'
import type { LibraryContext } from './common'

export const SENDER_KIND_CHANNEL = 'swyr:crx-sender-kind'

export type SenderKind = 'tab' | 'view' | null

const contexts = new Map<Session, LibraryContext>()
let framesWired = false

/**
 * what a sender's tab id is in this session: 'tab' when the extensions library tracks it as a tab, 'view' when it is
 * a webContents showing an extension page that is not a tab (side panel, popup, offscreen document), null otherwise
 */
export function senderKind(ctx: LibraryContext, tabId: unknown): SenderKind {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return null
  if (ctx.store.getTabById(tabId)) return 'tab'
  const wc = webContents.fromId(tabId)
  if (!wc || wc.isDestroyed() || wc.session !== ctx.session) return null
  return /^chrome-extension:\/\//i.test(wc.getURL()) ? 'view' : null
}

/** answers the extension preload of every page and service worker in this library's session */
export function installSenderKinds(ctx: LibraryContext): void {
  contexts.set(ctx.session, ctx)
  if (!framesWired) {
    framesWired = true
    onSync(
      SENDER_KIND_CHANNEL,
      ['extensionPage'],
      (s, tabId) => {
        const c = contexts.get(s.wc.session)
        return c ? senderKind(c, tabId) : null
      },
      { subframes: true }
    )
  }
  const workers = new WeakSet<ServiceWorkerMain>()
  ctx.session.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
    if (runningStatus !== 'starting') return
    const worker = ctx.session.serviceWorkers.getWorkerFromVersionID(versionId)
    if (!worker || workers.has(worker) || !worker.scope?.startsWith('chrome-extension://')) return
    workers.add(worker)
    worker.ipc.on(SENDER_KIND_CHANNEL, (event, tabId: unknown) => {
      try {
        event.returnValue = senderKind(ctx, tabId)
      } catch {
        event.returnValue = null
      }
    })
  })
}
