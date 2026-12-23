// User actions on an extension, for the APIs Chrome allows only "in response to a user action" (sidePanel.open).
// swyr records the actions it hands an extension itself: a click on its toolbar button, one of its items in the
// page's right-click menu, one of its keyboard commands. Each one lets the extension make one such call within
// USER_ACTION_MS, from its service worker or any of its pages. A page of the extension (its popup, its side panel)
// may also use a click or key press of its own (UserGesture.ts).
// A click or key press in a page an extension's debugger session is attached to is no such action of the page.
import type { Session, WebContents } from 'electron'
import { takeGesture } from '../../security/UserGesture'
import { callerUrl, type ApiEvent } from './common'

/** how long one user action on an extension lets it make one gesture-gated call (Chromium's transient activation) */
export const USER_ACTION_MS = 5000

export class UserActions {
  private readonly at = new WeakMap<Session, Map<string, number>>()

  /** a person acted on extension `extensionId` (toolbar button, its menu item, its keyboard command) */
  grant(ses: Session, extensionId: string): void {
    let m = this.at.get(ses)
    if (!m) this.at.set(ses, (m = new Map()))
    m.set(extensionId, Date.now())
  }

  /** use up the extension's user action; false (nothing used up) when there is none or it timed out */
  take(ses: Session, extensionId: string): boolean {
    const m = this.at.get(ses)
    const t = m?.get(extensionId)
    if (t === undefined) return false
    m!.delete(extensionId)
    return Date.now() - t <= USER_ACTION_MS
  }

  /** the call comes in response to a user action: one swyr handed the extension, or a click in the calling page */
  takeFor(e: ApiEvent, ses: Session): boolean {
    if (this.take(ses, e.extension.id)) return true
    if (e.type !== 'frame') return false
    const wc = e.sender as unknown as WebContents
    if (typeof wc.isDestroyed !== 'function' || wc.isDestroyed()) return false
    return takeGesture(wc, callerUrl(e.sender))
  }

  forgetExtension(ses: Session, extensionId: string): void {
    this.at.get(ses)?.delete(extensionId)
  }
}
