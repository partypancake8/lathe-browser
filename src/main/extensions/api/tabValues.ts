// What extensions set for one tab (a toolbar button turned off, its icon, badge, title and popup) belongs to the page
// the tab showed: as in Chrome, it ends when the tab commits another document, a reload included. An address change
// inside the page (a hash, history.pushState) and a navigation that never commits end nothing. swyr tells extensions
// of a navigation as it starts (tabs.onUpdated), before Chrome does, so a value set while the next page is on its way
// was set for that page and stays with it.
import type { WebContents } from 'electron'

interface TabRecord {
  /** main-frame navigations to another document started so far */
  started: number
  values: Map<string, { at: number; drop: () => void }>
}

export class TabValues {
  private readonly tabs = new WeakMap<WebContents, TabRecord>()

  /** value `key` was set for the tab now; drop takes it back when its page is gone, or the tab */
  set(wc: WebContents, key: string, drop: () => void): void {
    let rec = this.tabs.get(wc)
    if (!rec) this.tabs.set(wc, (rec = this.watch(wc)))
    rec.values.set(key, { at: rec.started, drop })
  }

  private watch(wc: WebContents): TabRecord {
    const rec: TabRecord = { started: 0, values: new Map() }
    const end = (all: boolean): void => {
      for (const [key, v] of [...rec.values]) {
        if (!all && v.at >= rec.started) continue
        rec.values.delete(key)
        v.drop()
      }
    }
    wc.on('did-start-navigation', (d) => {
      if (d.isMainFrame && !d.isSameDocument) rec.started++
    })
    // a committed main-frame navigation to another document
    wc.on('did-navigate', () => end(false))
    wc.once('destroyed', () => end(true))
    return rec
  }
}
