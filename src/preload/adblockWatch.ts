// The hiding rules for a tab's top document: the page's own ids, classes and link addresses go to main, which answers
// with the rules that can match them (Adblock.ts, the blocker's cosmetic call). It takes the place of the blocker
// package's page script, which did this work 25 ms after every change, scanned the whole subtree again when one class on
// it changed, and scanned elements that were already gone: 25 percent of the speed of a page that keeps changing.
// Here a change is only noted; the noted elements are read when the page is idle. Once the oldest of them has waited a
// second they are all read, idle or not. Only elements that have left the page again have no such promise.
import { ipcRenderer } from './adblockIpc'

interface El {
  readonly nodeType: number
  readonly isConnected: boolean
  readonly nodeName: string
  getAttribute(name: string): string | null
  querySelectorAll(selector: string): Iterable<El>
}
interface Mutation {
  type: string
  target: El
  addedNodes: Iterable<El>
}
interface Page {
  top: unknown
  location: { href: string }
  document: { documentElement: El | null; addEventListener(type: 'visibilitychange', fn: () => void): void }
  addEventListener(type: string, fn: () => void, opts: { once?: boolean; passive: boolean }): void
  navigation?: { addEventListener(type: 'currententrychange', fn: () => void): void }
  requestIdleCallback(fn: (d: { didTimeout: boolean; timeRemaining(): number }) => void, opts: { timeout: number }): number
  MutationObserver: new (fn: (m: Mutation[]) => void) => { observe(el: El, opts: object): void; disconnect(): void }
}

const page = globalThis as unknown as Page
const FEATURES = '[id],[class],[href]'
/** html and body: their own ids and classes bring in no general rules, which would blank the page. Another element with the same class still does */
const IGNORED = new Set(['html', 'body', 'br', 'head', 'link', 'meta', 'script', 'style', 's'])
/** the longest a change waits for an idle moment */
const LATEST_MS = 1000
/**
 * How many ids, classes and links, of each, are remembered as sent. When a list is full nothing more goes into it. An id
 * or link that is not in it is sent each time it is read; a class that is not in it is sent when an element has it in a
 * class attribute that is not remembered (CLASS_LISTS). Main leaves out rules the document already got this way.
 */
const KNOWN = 20_000
/** more noted elements than this and the whole document is read once instead */
const MANY = 5000
/** elements that were gone again before they were read: this many wait for spare time, the newest */
const GONE = 500
/** and this many of them are read when the page never has any */
const GONE_BUSY = 50
/**
 * Class attributes remembered as read: while one is remembered, an element with the very same attribute has none of its
 * classes looked at again. When the list is full it starts again.
 */
const CLASS_LISTS = 5000
/** refused names go out again in parts of this many ids, classes and links, of each, the next part once main took one */
const PART = 1000

/** asks main for rules; whether main took the question (it refuses while the blocker is off for the page, for one) */
const ask = (features?: object): Promise<boolean> =>
  ipcRenderer.invoke('@ghostery/adblocker/inject-cosmetic-filters', page.location.href, features).then(
    (taken) => taken === true,
    () => false
  )

function watch(): void {
  /** tells main which document asks: this script runs once in each */
  const doc = `${performance.timeOrigin}-${Math.random()}`
  const known = { ids: new Set<string>(), classes: new Set<string>(), hrefs: new Set<string>() }
  /** whole class attributes already split, so that the same one is not split again */
  const classLists = new Set<string>()
  const none = (): typeof known => ({ ids: new Set(), classes: new Set(), hrefs: new Set() })
  let fresh = none()
  /** what main refused, to be sent again once it takes questions of this page; up to KNOWN of each */
  const refused = none()
  const some = (f: typeof known): boolean => f.ids.size + f.classes.size + f.hrefs.size > 0
  const add = (kind: keyof typeof known, v: string): void => {
    if (known[kind].has(v)) return
    if (known[kind].size < KNOWN) known[kind].add(v)
    fresh[kind].add(v)
  }
  const read = (el: El): void => {
    if (IGNORED.has(el.nodeName.toLowerCase())) return
    const id = el.getAttribute('id')
    if (id !== null) add('ids', id)
    const list = el.getAttribute('class')
    if (list && !classLists.has(list)) {
      if (classLists.size >= CLASS_LISTS) classLists.clear()
      classLists.add(list)
      for (const c of list.split(/[\t\n\f\r ]+/)) if (c) add('classes', c)
    }
    const href = el.getAttribute('href')
    if (href !== null) add('hrefs', href)
  }
  const readTree = (root: El): void => {
    read(root)
    for (const el of root.querySelectorAll(FEATURES)) read(el)
  }
  const send = async (): Promise<void> => {
    const f = fresh
    if (!some(f)) return
    fresh = none()
    const { href } = page.location
    if (await ask({ type: 'features', doc, ids: [...f.ids], classes: [...f.classes], hrefs: [...f.hrefs] })) return sendRefused()
    for (const kind of ['ids', 'classes', 'hrefs'] as const) for (const v of f[kind]) if (refused[kind].size < KNOWN) refused[kind].add(v)
    // the address it was refused for may be gone by now
    if (page.location.href !== href) askAgain()
  }
  const sendRefused = async (): Promise<void> => {
    if (!some(refused)) return
    for (const kind of ['ids', 'classes', 'hrefs'] as const) {
      let left = PART
      for (const v of refused[kind]) {
        if (left-- <= 0) break
        refused[kind].delete(v)
        fresh[kind].add(v)
      }
    }
    return send()
  }

  const whole = (): void => {
    if (page.document.documentElement) readTree(page.document.documentElement)
  }
  whole()
  void send()

  /** elements added with what is in them, and elements whose own attributes changed */
  const added = new Set<El>()
  const changed = new Set<El>()
  /** noted, but not in the page when their turn came; an ad that is shown for moments only is hidden the next time */
  const gone = new Set<El>()
  let everything = false
  let waiting = false
  /** when the oldest change that is not read yet was noted; 0 when all are read */
  let since = 0
  const later = (): void => {
    if (!since) since = performance.now()
    if (waiting) return
    waiting = true
    page.requestIdleCallback(
      (idle) => {
        waiting = false
        // a page can leave a little idle time in every frame and never enough: what is left over keeps its age
        const due = idle.didTimeout || performance.now() - since >= LATEST_MS
        const time = (): boolean => due || idle.timeRemaining() > 0
        if (everything) {
          everything = false
          whole()
        }
        for (const [set, fn] of [[added, readTree], [changed, read]] as const) {
          for (const el of set) {
            if (!time()) break
            set.delete(el)
            if (el.isConnected) fn(el)
            else {
              gone.add(el)
              if (gone.size > GONE) for (const oldest of gone) {
                gone.delete(oldest)
                break
              }
            }
          }
        }
        let busyReads = GONE_BUSY
        for (const el of gone) {
          if (added.size || changed.size || (due ? busyReads-- <= 0 : idle.timeRemaining() <= 0)) break
          gone.delete(el)
          readTree(el)
        }
        void send()
        askAgain()
        if (!added.size && !changed.size) since = 0
        if (added.size || changed.size || gone.size) later()
      },
      // 0 would mean no limit
      { timeout: Math.max(1, since + LATEST_MS - performance.now()) }
    )
  }
  const start = (root: El): void => {
    new page.MutationObserver((mutations) => {
      if (!everything) {
        for (const m of mutations) {
          if (m.type === 'attributes') changed.add(m.target)
          else for (const node of m.addedNodes) if (node.nodeType === 1) added.add(node)
        }
        if (added.size + changed.size > MANY) {
          everything = true
          added.clear()
          changed.clear()
        }
      }
      if (everything || added.size || changed.size) later()
    }).observe(root, { attributes: true, attributeFilter: ['class', 'id', 'href'], childList: true, subtree: true })
    // what changed while main answered
    everything = true
    later()
  }
  const path = (): string => page.location.href.split('#')[0]
  let watched = false
  /** the address and the time of the last question whether changes can bring in rules */
  let asked = path()
  let askedAt = 0
  /** that question, or the names sent again after it, wait for main; and whether another was wanted meanwhile */
  let asking = false
  let wanted = false
  /** a timer asks again when the last question is LATEST_MS old */
  let timed = false
  /**
   * Whether changes can bring in rules depends on the blocker's settings and on the address, which a page can change
   * without a new document. An answer that they can starts the watching, if it has not started, and sends again what
   * main refused before.
   */
  const decide = (): void => {
    const again = askedAt > 0
    asked = path()
    askedAt = performance.now()
    asking = true
    void ipcRenderer
      .invoke('@ghostery/adblocker/is-mutation-observer-enabled')
      .then((on) => {
        const root = page.document.documentElement
        if (on !== true || !root) return
        if (!watched) {
          watched = true
          // what was sent for the old address got no general rules
          if (again) for (const seen of [known.ids, known.classes, known.hrefs, classLists]) seen.clear()
          start(root)
        }
        return sendRefused()
      })
      .catch(() => undefined)
      .then(() => {
        asking = false
        if (!wanted) return
        wanted = false
        askAgain()
      })
  }
  /**
   * Asks again if there is a reason to: names main refused, or a new address of a page that is not watched. The page
   * can cause this as often as it likes (it can make the events below itself), so the question waits until the last one
   * is answered and LATEST_MS old.
   */
  const askAgain = (): void => {
    if (asking) {
      wanted = true
      return
    }
    if (!some(refused) && (watched || path() === asked)) return
    const wait = askedAt + LATEST_MS - performance.now()
    if (wait <= 0) return decide()
    if (timed) return
    timed = true
    setTimeout(() => {
      timed = false
      askAgain()
    }, wait)
  }
  page.navigation?.addEventListener('currententrychange', askAgain)
  // the person may have turned the blocker on elsewhere and come back
  page.document.addEventListener('visibilitychange', askAgain)
  page.addEventListener('focus', askAgain, { passive: true })
  decide()
}

if ((globalThis as unknown) === page.top && !page.location.href.startsWith('devtools://')) {
  void ask()
  page.addEventListener('DOMContentLoaded', watch, { once: true, passive: true })
}
