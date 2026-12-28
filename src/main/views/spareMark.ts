// Whether a page has shown anything yet. A page made on the spot has no address (getURL() is '') until its first load
// commits; one made ahead (views/SparePage.ts) already shows the blank document it was made with. Code that acts on
// "has this tab committed a real page", or shows, keeps or copies the address a tab shows, asks here, so both kinds of
// tab get the same answer: never read getURL() === '' for it. Not every reader of getURL() asks here.
import type { WebContents } from 'electron'

const BLANK = 'about:blank'
/** tabs made ahead that have committed nothing of their own yet; true: about:blank is what the tab was sent to */
const blank = new WeakMap<WebContents, boolean>()

/** a page made ahead becomes a tab: it has shown nothing until the first address loaded from here on commits */
export function markSpare(wc: WebContents): void {
  blank.set(wc, false)
  const onCommit = (_e: unknown, url: string): void => {
    // the blank document loaded again (an extension's debugger can ask for that) is still no page of the tab's
    if (url === BLANK && !blank.get(wc)) return
    wc.off('did-navigate', onCommit)
    blank.delete(wc)
    // the entry of the blank document goes as the first real page commits, before that page can go Back to it (the
    // engine drops the entry a page shows only once another has committed)
    try {
      const h = wc.navigationHistory
      if (h.length() > 1 && h.getEntryAtIndex(0).url === BLANK) h.removeEntryAtIndex(0)
      if (h.length() === 1) h.clear()
    } catch {
      /* the entry stays: one Back leads to a blank page */
    }
  }
  wc.on('did-navigate', onCommit)
}

/** swyr sends a tab to an address (startLoad): about:blank counts as a page of the tab's only when asked for */
export function noteSpareLoad(wc: WebContents, url: string): void {
  if (blank.has(wc)) blank.set(wc, url === BLANK)
}

/** the address of the page a tab shows; '' while it has shown none */
export const shownUrl = (wc: WebContents): string => {
  const url = wc.getURL()
  return url === BLANK && blank.has(wc) ? '' : url
}

/**
 * the address of the page that has arrived in a tab, also while the tab is on its way to another one (getURL gives the
 * address of a load swyr started before its page is there); '' while none has arrived
 */
export const arrivedUrl = (wc: WebContents): string => {
  const url = wc.mainFrame.url
  return url === BLANK && blank.has(wc) ? '' : url
}

/** whether a page of the tab's own has committed in it */
export const hasShownPage = (wc: WebContents): boolean => shownUrl(wc) !== ''

/** the title of the page a tab shows; '' while it has shown none */
export const shownTitle = (wc: WebContents): string => (hasShownPage(wc) ? wc.getTitle() : '')
