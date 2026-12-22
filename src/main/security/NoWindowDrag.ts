// Keeps web content from making window drag areas, with two gaps (below). Some sites ship the CSS of their own desktop
// app (chatgpt.com marks its header strip with -webkit-app-region: drag). Chrome ignores app-region on web pages, but
// Electron honours it in every webContents, so in a tab that strip would move the window and swallow clicks on the
// controls in it.
// Every webContents except swyr's own UI views (shell, overlay) gets a user-origin stylesheet in each new document:
// a user !important declaration beats any author rule, !important or inline, and reaches shadow trees too.
// The value is no-drag, not initial, for two reasons:
//  - an element that says no-drag cuts itself out of a drag area under it;
//  - every document then sends its own list of areas to the window. A document that says nothing sends nothing, and
//    the areas of the page before it stay over it.
// The first gap (BUGS row 1403): a page that animates app-region (@keyframes, element.animate). The engine drops
// !important after the first frame of such an animation, whatever the sheet says. The same goes for a transition of
// app-region that takes for ever (allow-discrete), where the page was styled before the sheet arrived. The elements
// inside still cut themselves out.
// The second gap (BUGS row 1404): a scroll button (::scroll-button) the page styles. A rule for it, even for one
// direction, made a page that keeps changing about three times slower, so there is none.
import type { WebContents } from 'electron'

/**
 * The pseudo-elements that get a box of their own, so could be a drag area, except ::scroll-button (above). Also not in
 * the list, because they never become one, while a rule for them would change how pages look: scrollbar parts,
 * ::selection, ::first-line, ::first-letter, ::marker, ::cue. The parts of form controls and of media players are
 * elements, so * reaches them.
 * A rule for the pseudo-element of every element makes the engine look for that box on every element it styles. So where
 * only some elements can have the box (the engine makes it for no other), the rule names those.
 */
const BOXED_PSEUDO_ELEMENTS = [
  '*::placeholder', '*::file-selector-button', '*::details-content', '*::picker(select)', '*::permission-icon',
  '*::backdrop', '*::scroll-marker', '*::scroll-marker-group', '*::column::scroll-marker',
  'option::checkmark', 'menuitem::checkmark', 'input::checkmark', 'select::picker-icon', 'menuitem::expand-icon',
  '[interestfor]::interest-button', '[overscrollarea]::overscroll-backdrop',
  // the page or the one element a transition runs in
  ...['', '-group(*)', '-group-children(*)', '-image-pair(*)', '-old(*)', '-new(*)'].map((part) => `:active-view-transition::view-transition${part}`)
]

const NO_DRAG = '{ -webkit-app-region: no-drag !important; app-region: no-drag !important; }'

/** one rule per pseudo-element: a name the engine does not know voids only its own rule */
export const NO_WINDOW_DRAG_CSS = [`*, *::before, *::after ${NO_DRAG}`, ...BOXED_PSEUDO_ELEMENTS.map((p) => `${p} ${NO_DRAG}`)].join('\n')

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
  // the new document is committed by did-navigate; dom-ready covers documents that commit without it (a restored
  // history entry, a renderer that was replaced, a javascript: address that writes a new document into the same frame).
  // Most documents get the sheet twice. Leaving the second one out was tried twice, and each time some document ended
  // up without any; a second copy only costs time, a few percent on a page that changes all the time.
  wc.on('did-navigate', () => apply(wc))
  wc.on('dom-ready', () => apply(wc))
}
