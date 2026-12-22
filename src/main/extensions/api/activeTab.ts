// activeTab: a temporary grant for one extension on one tab, made only by a person's gesture on that extension
// (its toolbar button, which also opens its side panel, or one of its items in the page's right-click menu). As in
// Chrome, the grant ends when the tab commits a page of another origin (scheme and host, for every scheme; where a
// redirect ends counts, and a navigation that never commits ends nothing) or closes; pages of the same origin keep
// it. No gesture grants
// anything on a page no extension may reach (swyr's own pages, other browser pages, another extension's pages).
// Handlers that accept activeTab instead of a host permission (tabs.captureVisibleTab, tabs.insertCSS) check it here.
import type { Session, WebContents } from 'electron'
import { shownUrl } from '../../views/spareMark'
import { hasPermission } from './common'
import { activeTabOrigin as originOf, extensionMayReachPage } from './patterns'

export class ActiveTabGrants {
  /** per tab: extension id to the origin the grant was made on */
  private readonly grants = new Map<WebContents, Map<string, string>>()

  /** a gesture on extension `extensionId` while `wc` was in front; ignored unless the extension asked for activeTab */
  grant(wc: WebContents, extensionId: string): void {
    if (wc.isDestroyed()) return
    const ext = wc.session.extensions.getExtension(extensionId)
    if (!ext || !hasPermission(ext, 'activeTab')) return
    const url = shownUrl(wc)
    if (!extensionMayReachPage(url, extensionId)) return
    const origin = originOf(url)
    if (!origin) return
    let byExt = this.grants.get(wc)
    if (!byExt) {
      this.grants.set(wc, (byExt = new Map()))
      // a committed cross-document main-frame navigation, at the URL it committed (after its redirects)
      wc.on('did-navigate', (_e, url) => {
        const to = originOf(url)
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

  /** the extension was turned off or removed in a profile: its grants on that profile's tabs end */
  forgetExtension(ses: Session, extensionId: string): void {
    for (const [wc, m] of this.grants) if (wc.isDestroyed() || wc.session === ses) m.delete(extensionId)
  }
}
