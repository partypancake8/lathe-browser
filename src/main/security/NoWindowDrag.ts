// Web content never makes window drag areas. Some sites ship the CSS of their own desktop app (chatgpt.com marks
// its header strip with -webkit-app-region: drag). Chrome ignores app-region on web pages, but Electron honours it
// in every webContents, so in a tab that strip would move the window and swallow clicks on the controls in it.
// Every webContents except swyr's own UI views (shell, overlay) gets a user-origin stylesheet in each new document:
// a user !important declaration beats any author rule, !important or inline, and reaches shadow trees too.
// The value is initial (nothing said about dragging), not no-drag: with a drag or no-drag value anywhere, the engine
// collects the box of every element that has one after each layout and sends the list to the main process, and it reads
// a written none as no-drag too.
import type { WebContents } from 'electron'

export const NO_WINDOW_DRAG_CSS =
  '*, *::before, *::after { -webkit-app-region: initial !important; app-region: initial !important; }'

/** swyr's own UI views, which keep their drag areas */
const exempt = new WeakSet<WebContents>()

/** call for swyr's own UI views before they load anything */
export function allowWindowDrag(wc: WebContents): void {
  exempt.add(wc)
}

/** the document a webContents shows: its frame and address */
function documentOf(wc: WebContents): string {
  try {
    return `${wc.mainFrame.frameToken} ${wc.mainFrame.url.split('#')[0]}`
  } catch {
    return ''
  }
}

/** installed on every webContents as it is created (Hardening) */
export function blockWindowDrag(wc: WebContents): void {
  /** the document that got the sheet when it was committed */
  let covered = ''
  const apply = (committed: boolean): void => {
    if (wc.isDestroyed() || exempt.has(wc)) return
    const doc = documentOf(wc)
    // one copy per document: every copy is matched again for every element whose style is worked out
    if (!committed && doc && doc === covered) return
    covered = committed ? doc : ''
    void wc.insertCSS(NO_WINDOW_DRAG_CSS, { cssOrigin: 'user' }).catch(() => undefined)
  }
  // the new document is committed by did-navigate; dom-ready covers documents that commit without it
  // (a restored history entry, a renderer that was replaced)
  wc.on('did-navigate', () => apply(true))
  wc.on('dom-ready', () => {
    apply(false)
    covered = ''
  })
}
