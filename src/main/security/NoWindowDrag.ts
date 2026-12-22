// Web content never makes window drag areas. Some sites ship the CSS of their own desktop app (chatgpt.com marks
// its header strip with -webkit-app-region: drag). Chrome ignores app-region on web pages, but Electron honours it
// in every webContents, so in a tab that strip would move the window and swallow clicks on the controls in it.
// Every webContents except swyr's own UI views (shell, overlay) gets a user-origin stylesheet in each new document:
// a user !important declaration beats any author rule, !important or inline, and reaches shadow trees too.
// The value is no-drag, not initial, for two reasons:
//  - an element that says no-drag cuts itself out of a drag area under it;
//  - every document then sends its own list of areas to the window. A document that says nothing sends nothing, and
//    the areas of the page before it stay over it.
// What this cannot stop: a page that animates app-region (@keyframes, element.animate). The engine drops !important
// after the first frame of such an animation, whatever the sheet says. The elements inside still cut themselves out.
import type { WebContents } from 'electron'

/**
 * The pseudo-elements that get a box of their own, so could be a drag area. Not in the list because they never become
 * one, while a rule for them would change how pages look: scrollbar parts, ::selection, ::first-line, ::first-letter,
 * ::marker, ::cue. The parts of form controls and of media players are elements, so * reaches them.
 */
const BOXED_PSEUDO_ELEMENTS = [
  'placeholder', 'file-selector-button', 'details-content', 'backdrop', 'checkmark', 'picker-icon', 'picker(select)',
  'interest-button', 'expand-icon', 'permission-icon', 'overscroll-backdrop',
  'scroll-button(*)', 'scroll-marker', 'scroll-marker-group', 'column::scroll-marker',
  'view-transition', 'view-transition-group(*)', 'view-transition-group-children(*)', 'view-transition-image-pair(*)', 'view-transition-old(*)', 'view-transition-new(*)'
]

const NO_DRAG = '{ -webkit-app-region: no-drag !important; app-region: no-drag !important; }'

/** one rule per pseudo-element: a name the engine does not know voids only its own rule */
export const NO_WINDOW_DRAG_CSS = [`*, *::before, *::after ${NO_DRAG}`, ...BOXED_PSEUDO_ELEMENTS.map((p) => `*::${p} ${NO_DRAG}`)].join('\n')

/** swyr's own UI views, which keep their drag areas */
const exempt = new WeakSet<WebContents>()

/** call for swyr's own UI views before they load anything */
export function allowWindowDrag(wc: WebContents): void {
  exempt.add(wc)
}

/** the frame of the document a webContents shows; every new document gets a new one, a restored one brings its own back */
function frameOf(wc: WebContents): string {
  try {
    return wc.mainFrame.frameToken
  } catch {
    return ''
  }
}

/** how many documents of a tab are remembered as covered (the engine keeps fewer in its back/forward cache) */
const REMEMBERED = 12

/** installed on every webContents as it is created (Hardening) */
export function blockWindowDrag(wc: WebContents): void {
  /** frames whose document has the sheet */
  const covered = new Set<string>()
  /** the insert under way, and the frame it is for */
  let running: { frame: string; done: Promise<boolean> } | null = null

  const insert = (frame: string): Promise<boolean> => {
    const done = wc.insertCSS(NO_WINDOW_DRAG_CSS, { cssOrigin: 'user' }).then(
      () => {
        // the page may have moved on while the sheet was on its way
        if (!frame || wc.isDestroyed() || frameOf(wc) !== frame) return false
        covered.add(frame)
        if (covered.size > REMEMBERED) covered.delete(covered.values().next().value as string)
        return true
      },
      (err: unknown) => {
        if (!wc.isDestroyed() && frameOf(wc) === frame) console.error('no-window-drag: the sheet did not go in', err)
        return false
      }
    )
    running = { frame, done }
    return done
  }

  /** the frames that already had the sheet when their document was committed: only a restored document has one */
  let restored = ''
  wc.on('did-navigate', () => {
    if (exempt.has(wc)) return
    const frame = frameOf(wc)
    // one copy per document: every copy is matched again for every element whose style is worked out
    restored = frame && covered.has(frame) ? frame : ''
    if (!restored) void insert(frame)
  })
  // the backup: for a document that came without did-navigate, for an insert that failed, and for a new document in a
  // frame that had one before (dom-ready does not come for a restored document)
  wc.on('dom-ready', () => {
    if (exempt.has(wc)) return
    const frame = frameOf(wc)
    if (restored && restored === frame) {
      restored = ''
      void insert(frame)
      return
    }
    if (covered.has(frame)) return
    if (running?.frame !== frame || !frame) {
      void insert(frame)
      return
    }
    void running.done.then((ok) => {
      if (!ok && !wc.isDestroyed() && frameOf(wc) === frame && !covered.has(frame)) void insert(frame)
    })
  })
}
