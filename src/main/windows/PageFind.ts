// The find bar's search in one page, while the bar is open: it goes on in the next page the tab loads, so that the count
// is that page's. After a move within the page that changed its words it ends, with no count, until the next Enter or
// typing: a search scrolls to a match, and nobody asked for one.
import type { Result, WebContents } from 'electron'

/** the world of the script that looks at the page's words: out of the page's reach */
const FIND_WORLD = 1074
/** a move within the page is followed by looks at the page: what it then fetches comes later */
const LOOKS_MS = [0, 300, 1000, 3000]
/** a look reads so many elements and pieces of text from the start of the page, with so many characters, and gives up after so long */
const LOOK_NODES = 100_000
const LOOK_CHARS = 2_000_000
const LOOK_BUDGET_MS = 100

// page script, run at every search: what the page's words are at the moment of a move within the page is kept in this
// script's own world, and a look says whether they are others now. A move soon after another one is compared with the
// page as it was before the first. Words are the pieces of text, the fields and the open shadow trees that have the words
// looked for, and how often. Nothing in the page changes, and what is kept goes with the page.
// `document.x` is read through the prototype, as an image or a form named x can stand in for it.
const WATCH = String.raw`(query, moved, forMs, maxNodes, maxChars, budget) => {
  const rootOf = Object.getOwnPropertyDescriptor(Document.prototype, 'documentElement').get
  const shadowOf = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot').get
  const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode').get
  const q = query.toLowerCase()
  // null when it takes too long: the time is read every 100 nodes, after a piece of text that makes it 100,000 characters more, and at the end
  const words = () => {
    const end = performance.now() + budget
    const at = []
    let all = ''
    let nodes = 0
    let read = 0
    const late = () => performance.now() > end
    const more = () => nodes < maxNodes && all.length < maxChars
    const trees = [rootOf.call(document)]
    for (let i = 0; i < trees.length && more(); i++) {
      const walker = Document.prototype.createTreeWalker.call(document, trees[i], NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n && more(); n = walker.nextNode()) {
        if (++nodes % 100 === 0 && late()) return null
        let text = ''
        if (n instanceof Text) text = n.data
        else if (n instanceof HTMLTextAreaElement || (n instanceof HTMLInputElement && n.type !== 'password')) text = n.value
        else if (shadowOf.call(n)) trees.push(shadowOf.call(n))
        if (!text) continue
        const p = parentOf.call(n)
        if (p instanceof HTMLScriptElement || p instanceof HTMLStyleElement) continue
        text = text.slice(0, maxChars - all.length).toLowerCase()
        all += text
        if (all.length - read > 100_000) {
          read = all.length
          if (late()) return null
        }
        if (text.includes(q)) at.push(new WeakRef(n))
      }
    }
    const count = all.split(q).length
    return late() ? null : { at, count }
  }
  const first = !globalThis.swyrFind
  const me = (globalThis.swyrFind ??= {})
  me.was = undefined
  me.keep = () => {
    if (me.was !== undefined && performance.now() - me.since < forMs) return
    me.since = performance.now()
    me.was = words()
  }
  me.changed = () => {
    const now = me.was && words()
    return !now || me.was.count !== now.count || me.was.at.length !== now.at.length || now.at.some((n, i) => me.was.at[i].deref() !== n.deref())
  }
  if (moved) me.keep()
  // (called right before a move; one that only writes over the entry is none)
  if (first) navigation.addEventListener('navigate', (e) => {
    if ((e.navigationType === 'push' || e.navigationType === 'traverse') && (e.canIntercept || e.destination.sameDocument)) me.keep()
  })
}`

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** what a page writing over its history entry leaves as it was: a new entry, Back and Forward change it */
function entryOf(wc: WebContents): string {
  const h = wc.navigationHistory
  const i = h.getActiveIndex()
  // (the entry before too: a tab at its limit of entries drops its first one, and the number stays)
  return `${i} ${i > 0 ? h.getEntryAtIndex(i - 1)?.url : ''}`
}

export class PageFind {
  query = ''
  /** another page has come and has not been searched yet: what the engine says until then counts for no page */
  private waits = false
  /** a move within the page changed its words: there is no search, and no count, until the person asks for one */
  private ended = false
  private entry: string
  /** a page is loading: the engine also says it stopped after every move within a page */
  private loading: boolean
  /** counts what makes the looks under way pointless: other words, another page, the end */
  private run = 0
  /** counts the searches, and the ends of them: a look that began before one says nothing of it */
  private asked = 0
  /** when the page last moved within itself */
  private moved = -Infinity
  private readonly off: () => void

  /** tell: the count to show, null while the page is not searched */
  constructor(
    readonly itemId: string,
    readonly wc: WebContents,
    private readonly tell: (count: { active: number; matches: number } | null) => void
  ) {
    this.entry = entryOf(wc)
    this.loading = wc.isLoadingMainFrame()
    const navigated = (): void => {
      this.entry = entryOf(wc)
      this.loading = true
      this.run++
      this.asked++
      this.moved = -Infinity
      this.ended = false
      if (!this.query) return
      this.waits = true
      this.tell(null)
    }
    // the engine searches a page again by itself, but only once everything in it has loaded
    const ready = (): void => {
      if (this.waits) this.again()
    }
    const stopped = (): void => {
      if (!this.loading) return
      this.loading = false
      // (or the engine searches it again by itself now, also after a move within the page meanwhile)
      if (this.waits) this.again()
      else if (this.query && !this.ended) this.watch()
    }
    // (a page that only writes over its entry, as some do while they are scrolled, is not searched again)
    const movedWithin = (_e: unknown, _url: string, isMainFrame: boolean): void => {
      if (!isMainFrame) return
      const entry = entryOf(wc)
      if (entry === this.entry) return
      this.entry = entry
      this.moved = Date.now()
      if (this.query && !this.waits && !this.ended) void this.lookOn()
    }
    const found = (_e: unknown, r: Result): void => {
      if (!this.waits && !this.ended) this.tell({ active: r.activeMatchOrdinal, matches: r.matches })
    }
    wc.on('did-navigate', navigated)
    wc.on('dom-ready', ready)
    wc.on('did-stop-loading', stopped)
    wc.on('did-navigate-in-page', movedWithin)
    wc.on('found-in-page', found)
    this.off = () => {
      wc.off('did-navigate', navigated)
      wc.off('dom-ready', ready)
      wc.off('did-stop-loading', stopped)
      wc.off('did-navigate-in-page', movedWithin)
      wc.off('found-in-page', found)
    }
  }

  /** the words asked for in the bar */
  search(query: string): void {
    this.begin(query)
    this.wc.findInPage(query)
  }

  step(query: string, forward: boolean): void {
    this.begin(query)
    this.wc.findInPage(query, { forward, findNext: true })
  }

  private begin(query: string): void {
    this.query = query
    this.waits = this.ended = false
    this.asked++
    this.watch()
  }

  /** ends the search and its highlights */
  end(): void {
    this.run++
    this.asked++
    if (this.wc.isDestroyed()) return
    this.off()
    this.unwatch()
    this.wc.stopFindInPage('clearSelection')
  }

  /** the same words from the start of the page */
  private again(): void {
    this.wc.stopFindInPage('clearSelection')
    this.search(this.query)
  }

  /** the page's words are kept from now on, at each move within the page; the looks of a move just made go on */
  private watch(): void {
    this.run++
    // (a page still loading would only run it once it has loaded)
    if (this.loading) return
    const last = LOOKS_MS[LOOKS_MS.length - 1]!
    const left = this.moved + last - Date.now()
    void this.ask(`(${WATCH})(${JSON.stringify(this.query)}, ${left > 0}, ${last}, ${LOOK_NODES}, ${LOOK_CHARS}, ${LOOK_BUDGET_MS})`)
    if (left > 0) void this.lookOn(LOOKS_MS.filter((ms) => this.moved + ms > Date.now()))
  }

  /** with no search the page is not read at its moves */
  private unwatch(): void {
    void this.ask('if (globalThis.swyrFind) swyrFind.keep = () => {}')
  }

  /** after a move within the page: once its words are others, what was found is of the old ones, and the search ends */
  private async lookOn(looks = LOOKS_MS): Promise<void> {
    const run = ++this.run
    const { asked, moved } = this
    let same = false
    for (const ms of looks) {
      await pause(Math.max(0, moved + ms - Date.now()))
      if (run !== this.run) return
      const changed = await this.ask('globalThis.swyrFind ? swyrFind.changed() : true')
      // (also when the page has moved again meanwhile: it is compared with the page before both)
      if (changed === true && asked === this.asked) return this.leave()
      if (run !== this.run) return
      if (changed === false) same = true
    }
    // (a page that could not say counts as changed)
    if (!same) this.leave()
  }

  /** ends the search and its highlights, with no count until the next one */
  private leave(): void {
    this.run++
    this.asked++
    if (this.wc.isDestroyed()) return
    this.ended = true
    this.unwatch()
    this.wc.stopFindInPage('clearSelection')
    this.tell(null)
  }

  /** the answer of a script in this file's world; undefined when the page cannot say now */
  private async ask(code: string): Promise<unknown> {
    const { wc } = this
    // a page still loading would only answer once it has loaded
    if (wc.isDestroyed() || wc.isCrashed() || wc.isLoadingMainFrame()) return undefined
    return wc.executeJavaScriptInIsolatedWorld(FIND_WORLD, [{ code }], false).catch(() => undefined)
  }
}
