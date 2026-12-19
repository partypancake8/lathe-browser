// activeTab: a temporary grant for one extension on one tab, made only by a person's gesture on that extension
// (its toolbar button, which also opens its side panel, or one of its items in the page's right-click menu). The
// grant ends when the tab goes to another origin (scheme and host, for every scheme) or closes, and no gesture grants
// anything on a page no extension may reach (swyr's own pages, other browser pages, another extension's pages).
// Handlers that accept activeTab instead of a host permission (tabs.captureVisibleTab, tabs.insertCSS) check it here.
import type { WebContents } from 'electron'
import { activeTabOrigin as originOf, extensionMayReachPage } from './patterns'

export class ActiveTabGrants {
  /** per tab: extension id to the origin the grant was made on */
  private readonly grants = new Map<WebContents, Map<string, string>>()

  /** a gesture on extension `extensionId` while `wc` was in front; ignored unless the extension asked for activeTab */
  grant(wc: WebContents, extensionId: string): void {
    if (wc.isDestroyed()) return
    const ext = wc.session.extensions.getExtension(extensionId)
    const perms = (ext?.manifest as { permissions?: unknown[] } | undefined)?.permissions
    if (!Array.isArray(perms) || !perms.includes('activeTab')) return
    const url = wc.getURL()
    if (!extensionMayReachPage(url, extensionId)) return
    const origin = originOf(url)
    if (!origin) return
    let byExt = this.grants.get(wc)
    if (!byExt) {
      this.grants.set(wc, (byExt = new Map()))
      wc.on('did-start-navigation', (details) => {
        if (!details.isMainFrame || details.isSameDocument) return
        const to = originOf(details.url)
        const m = this.grants.get(wc)
        if (!m) return
        for (const [id, o] of [...m]) if (o !== to) m.delete(id)
      })
      wc.once('destroyed', () => this.grants.delete(wc))
    }
    byExt.set(extensionId, origin)
  }

  /** whether `extensionId` holds a grant on `wc` for the page it shows now */
  has(wc: WebContents, extensionId: string): boolean {
    if (wc.isDestroyed()) return false
    const o = this.grants.get(wc)?.get(extensionId)
    return o !== undefined && o === originOf(wc.getURL())
  }

  /** the extension was turned off or removed */
  forgetExtension(extensionId: string): void {
    for (const m of this.grants.values()) m.delete(extensionId)
  }
}
