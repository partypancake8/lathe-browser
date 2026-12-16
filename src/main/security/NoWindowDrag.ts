// Web content never makes window drag areas. Some sites ship the CSS of their own desktop app (chatgpt.com marks
// its header strip with -webkit-app-region: drag). Chrome ignores app-region on web pages, but Electron honours it
// in every webContents, so in a tab that strip would move the window and swallow clicks on the controls in it.
// Every webContents except swyr's own UI views (shell, overlay) gets a user-origin stylesheet in each new document:
// a user !important declaration beats any author rule, !important or inline, and reaches shadow trees too.
import type { WebContents } from 'electron'

export const NO_WINDOW_DRAG_CSS =
  '*, *::before, *::after { -webkit-app-region: no-drag !important; app-region: no-drag !important; }'

/** swyr's own UI views, which keep their drag areas */
const exempt = new WeakSet<WebContents>()

/** call for swyr's own UI views before they load anything */
export function allowWindowDrag(wc: WebContents): void {
  exempt.add(wc)
}

function apply(wc: WebContents): void {
  if (wc.isDestroyed() || exempt.has(wc)) return
  void wc.insertCSS(NO_WINDOW_DRAG_CSS, { cssOrigin: 'user' }).catch(() => undefined)
}

/** installed on every webContents as it is created (Hardening) */
export function blockWindowDrag(wc: WebContents): void {
  // the new document is committed by did-navigate; dom-ready covers documents that commit without it
  // (a restored history entry, a renderer that was replaced); a second copy of the sheet is harmless
  wc.on('did-navigate', () => apply(wc))
  wc.on('dom-ready', () => apply(wc))
}
