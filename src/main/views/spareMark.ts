// Which pages still show the blank document they were made ahead with (views/SparePage.ts). To everything that asks
// what a tab shows, such a page shows nothing yet, as a page made on the spot does before its first load commits.
import type { WebContents } from 'electron'

const blank = new WeakSet<WebContents>()

/** a page made ahead becomes a tab: it has shown nothing until the first address loaded from here on commits */
export function markSpare(wc: WebContents): void {
  blank.add(wc)
  wc.once('did-navigate', () => {
    blank.delete(wc)
    // the blank document it was made with is no page of the tab's: Back never leads to it, and history.length
    // counts from the first real page
    try {
      const h = wc.navigationHistory
      if (h.length() > 1 && h.getEntryAtIndex(0).url === 'about:blank') h.removeEntryAtIndex(0)
      if (h.length() === 1) h.clear()
    } catch {
      /* the entry stays: one Back leads to a blank page */
    }
  })
}

/** the address of the page a tab shows; '' while it has shown none */
export const shownUrl = (wc: WebContents): string => {
  const url = wc.getURL()
  return url === 'about:blank' && blank.has(wc) ? '' : url
}
