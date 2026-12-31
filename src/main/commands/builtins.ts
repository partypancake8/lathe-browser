// Built-in commands. Menus, shortcuts, the command bar, IPC and the test hook all call these.
import { app, clipboard } from 'electron'
import type { ArchiveEntry, ArchiveReason, Item, PersistedState, Section, Space } from '@shared/types'
import type { TabHistory } from '../state/tabHistories'
import { blankItems, descendantsOf, isContainer, isSection, nextOrder, sectionItems, spaceById, spacesOn, favoritesFor, itemTitle, windowSpaces } from '@shared/ops'
import { resolveWithSettings, SIGN_IN_LEFT_OUT } from '@shared/url'
import { clampSidebar } from '../layout/Layout'
import { newId } from '../util/id'
import { WrongProfile, type CommandContext, type Commands } from './Commands'
import { registerItemCommands } from './items'
import { registerSpaceCommands } from './spaces'
import { registerPlatformCommands } from './platform'
import { noteTypedVisit, registerPageCommands } from './pages'
import { registerDocumentCommands } from './documents' // round 3b
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { focusedPaneId, isSplit, parentSplit, routeSplitClose, splitTarget } from './split'
import { registerAppCommands } from './app'
import { registerSuggest } from '../search/Suggest'
import { registerNetworkCommands } from '../network/Network'
import { noteTyped, registerHttpsFirstCommands } from '../network/HttpsFirst'
import { registerCertCommands } from '../security/CertErrors'
import { registerBrowsingDataCommands } from '../privacy/BrowsingData'
import { isCodeUrl } from '../security/urlPolicy'
import { askPagesBeforeArchive, closeAsking, closesAsking, reloadPage, startNavigation, stopPage } from '../dialogs/PageDialogs'
import { runInPage } from './pageRun'
import { personIn } from '../extensions/api/personIn'
import { isInternalUrl } from '../protocol/Protocol'

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function findItem(core: Core, id: unknown, w?: SwyrWindow): Item | undefined {
  const s = core.store.state
  const target = str(id) ?? w?.activeItemId
  return s.items.find((i) => i.id === target)
}

export function makeItem(s: PersistedState, p: Partial<Item> & { url: string; section: Section; profileId: string }): Item {
  // with spaces off there is one profile: a page of another one would load with the wrong sign-ins
  if (!spacesOn(s) && !s.profiles.some((x) => x.id === p.profileId && (x.incognito || x === s.profiles.find((y) => !y.incognito)))) throw new WrongProfile()
  const now = Date.now()
  const siblings =
    p.section === 'favorites'
      ? favoritesFor(s, p.profileId)
      : s.items.filter((i) => i.spaceId === p.spaceId && i.section === p.section && (i.parentId ?? null) === (p.parentId ?? null))
  return {
    id: newId('tab'),
    spaceId: null,
    parentId: null,
    kind: 'tab',
    order: nextOrder(siblings),
    customTitle: null,
    pinnedUrl: null,
    title: '',
    favicon: null,
    createdAt: now,
    lastActiveAt: now,
    ...p
  }
}

/** the item to show after `item` leaves the sidebar: the next one below, else the one above */
function neighbor(_core: Core, w: SwyrWindow, item: Item, exclude: Set<string>): Item | undefined {
  const order = w.order().filter((i) => i.section !== 'favorites')
  const idx = order.findIndex((i) => i.id === item.id)
  const rest = order.filter((i) => !exclude.has(i.id))
  if (idx < 0) return rest[0]
  const below = order.slice(idx + 1).find((i) => !exclude.has(i.id))
  const above = [...order.slice(0, idx)].reverse().find((i) => !exclude.has(i.id))
  return below ?? above
}

/**
 * what tab.close would close, as routeSplitClose and the plain close see it: the id to close (a pane of a split is
 * named itself), the item whose pages end with it, the pages of this window whose beforeunload handlers must run
 * first, and whether another window has a copy of one of them loaded
 */
function closedBy(core: Core, w: SwyrWindow, p: Record<string, unknown>): { id: string; target: Item; pages: Electron.WebContents[]; elsewhere: boolean } | null {
  const s = core.store.state
  const explicit = str(p.id) ?? str(p.itemId)
  const item = findItem(core, explicit, w)
  if (!item) return null
  const target = !explicit && isSplit(item) ? s.items.find((i) => i.id === focusedPaneId(w, item)) : item
  if (!target) return null
  const ids = isSplit(target) ? target.panes.itemIds : [target.id]
  const pages = ids.map((id) => w.tabs.get(id)?.webContents).filter(closesAsking)
  const elsewhere = core.windows.some((x) => x !== w && !x.gone() && ids.some((id) => closesAsking(x.tabs.get(id)?.webContents)))
  // a pane is closed by its own id; anything else keeps the way it was named
  return { id: parentSplit(s, target) ? target.id : item.id, target, pages, elsewhere }
}

/** the address, title and icon tabs had in one window, by tab id, and that window's key (null: it has none) */
export type Seen = Map<string, Pick<Item, 'url' | 'title' | 'favicon' | 'faviconHost'> & { key: string | null }>

/**
 * notes how a window shows these items (a split with its panes), for the archive: called before a close ends their pages,
 * as asShown reads the live page. What was noted of a page that is gone by now stays
 */
export function see(core: Core, w: SwyrWindow, items: Item[], seen: Seen = new Map()): Seen {
  for (const id of items.flatMap(pagesOf)) {
    const it = core.store.state.items.find((i) => i.id === id)
    const wc = w.tabs.get(id)?.webContents
    if (it && !(seen.has(id) && (!wc || wc.isDestroyed()))) seen.set(id, asSeen(w, it))
  }
  return seen
}

function asSeen(w: SwyrWindow, it: Item): NonNullable<ReturnType<Seen['get']>> {
  const { url, title, favicon, faviconHost } = w.asShown(it)
  return { url, title, favicon, faviconHost, key: w.key ?? null }
}

/** what tab.close noted of the pages it ended, for the tab.close it runs next (by that one's payload) */
const seenBefore = new WeakMap<object, Seen>()

/**
 * focus: whether a window that moves on to another tab may give that tab's page the keyboard. seen: the items as the
 * window that closes them showed them, which is what the archive keeps of them. An item not in it is kept as the window
 * its stored address follows shows it (Core.speaker; of a split, that of the pane kept as focused), or as it is stored
 * when there is none. Its Back and Forward pages go into the archive with it (Store.closingHistory)
 */
function archiveItems(core: Core, items: Item[], reason: ArchiveReason, focus: (w: SwyrWindow) => boolean = () => true, seen: Seen = new Map()): void {
  if (!items.length) return
  const state = core.store.state
  const asked = new Set(items.map((i) => i.id))
  const byId = new Map(state.items.map((i) => [i.id, i]))
  // an item whose split, folder or Live Folder is archived in the same step goes inside that one's entry, never as an
  // entry of its own (Delete Space archives a split and its panes, a folder and its tabs): one entry each, no copies
  const inside = (it: Item): boolean => {
    let pid = it.parentId
    for (let guard = 0; pid && guard < 64; guard++) {
      if (asked.has(pid)) return true
      pid = byId.get(pid)?.parentId ?? null
    }
    return false
  }
  const roots = items.filter((it) => !inside(it))
  // a split, folder or Live Folder keeps everything below it (panes, tabs, inner folders), so it restores whole
  const below = new Map(roots.map((it) => [it.id, it.kind === 'tab' ? [] : descendantsOf(state, it.id)]))
  const ids = new Set([...roots.map((i) => i.id), ...[...below.values()].flat().map((i) => i.id)])
  const now = Date.now()
  // (read before the windows move on and the pages go)
  const shown: Seen = new Map(seen)
  for (const id of ids) {
    const it = byId.get(id)
    if (!it || shown.has(id)) continue
    const w = core.speaker(byId.get(focusedPaneId(undefined, it) ?? id) ?? it)
    if (w) shown.set(id, asSeen(w, it))
  }
  const as = (it: Item): Item => {
    const page = shown.get(it.id)
    if (!page) return { ...it }
    const { key: _key, ...own } = page
    return { ...it, ...own }
  }
  // windows that show one of these items move on to a neighbor first
  for (const w of core.windows) {
    if (w.activeItemId && ids.has(w.activeItemId)) {
      const current = core.store.state.items.find((i) => i.id === w.activeItemId)
      const next = current ? neighbor(core, w, current, ids) : undefined
      w.activeItemId = null
      w.lastActiveBySpace.delete(w.activeSpaceId)
      if (next) w.activate(next.id, { focus: focus(w) })
    }
  }
  const pages = new Map<string, TabHistory | undefined>()
  for (const id of ids) {
    const it = byId.get(id)
    const at = (w: SwyrWindow): number => w.shownAt.get(id) ?? 0
    const shownBy = core.windows.filter((w) => at(w) > 0).sort((a, b) => at(b) - at(a)).flatMap((w) => w.key ?? [])
    if (it) pages.set(id, core.store.closingHistory(it, shown.get(id)?.key, shownBy))
  }
  core.store.update((s) => {
    for (const it of roots) {
      const entry: ArchiveEntry = { id: newId('arch'), item: as(it), archivedAt: now, reason }
      // a split keeps its panes (and their order and layout) so it restores as a split
      if (it.kind === 'split' && it.panes) {
        const panes = it.panes.itemIds.map((pid) => s.items.find((i) => i.id === pid)).filter((i): i is Item => Boolean(i))
        entry.item = { ...as(it), panes: { ...it.panes, itemIds: [...it.panes.itemIds], ratios: [...it.panes.ratios] } }
        entry.children = panes.map(as)
      } else if (it.kind !== 'tab') {
        const kids = below.get(it.id) ?? []
        if (kids.length || isContainer(it)) entry.children = kids.map((k) => ({ ...as(k), ...(k.panes ? { panes: { ...k.panes, itemIds: [...k.panes.itemIds], ratios: [...k.panes.ratios] } } : {}) }))
      }
      s.archive.push(entry)
    }
    s.items = s.items.filter((i) => !ids.has(i.id))
    core.store.keepClosed(pages)
  })
  for (const id of ids) core.destroyItemViews(id)
  for (const w of core.windows) w.layout()
}

export { archiveItems }

/** the pages an item shows: its own, and a split's panes */
export function pagesOf(item: Item): string[] {
  return item.kind === 'split' && item.panes ? [item.id, ...item.panes.itemIds] : [item.id]
}

/** the loaded pages of an item in these windows */
export const pagesIn = (windows: SwyrWindow[], item: Item): Electron.WebContents[] =>
  windows.flatMap((w) => pagesOf(item).flatMap((id) => w.tabs.get(id)?.webContents ?? []))

/**
 * the notice for a tab that stays shared (openElsewhere): the least that lets it go. A favorite can be unloaded (in every
 * window at once); a pinned tab's page ends without its tab when its window closes, as Close Tab archives the tab
 */
export const openElsewhereNotice = (item: Item): string =>
  item.section === 'favorites'
    ? 'This favorite is also open in another window. Finish there, then choose Unload'
    : 'This tab is also open elsewhere. Close every other window that has it open first'

/**
 * whether a window other than `w` has a page of this tab loaded (of a split: of the split or any pane). Such a tab does
 * not stop being shared (Unpin, Remove from Favorites, a move to Today, a pinned tab put into a split of Today): its
 * page there would end with whatever the person has in it
 */
export const openElsewhere = (core: Core, w: SwyrWindow | undefined, item: Item): boolean =>
  pagesIn(core.windows.filter((x) => x !== w), item).some((wc) => !wc.isDestroyed())

/**
 * archive tabs the person asked to archive (Archive All Today Tabs): their pages are asked first, in sidebar order,
 * the way closing a tab asks them; a Stay keeps only that tab, and every other one goes, all in one archive step
 * (none when every tab stays). Resolves the ids archived.
 */
export async function archiveAsking(core: Core, items: Item[], reason: ArchiveReason): Promise<string[]> {
  if (!items.length) return []
  const stays = await askPagesBeforeArchive(core, items.map((i) => ({ id: i.id, pages: pagesOf(i) })))
  // another archive is asking its pages: this one does nothing
  if (!stays) return []
  // the tabs as they are now: one closed or moved meanwhile is not archived again
  const now = core.store.state.items
  const go = items.filter((i) => !stays.has(i.id)).map((i) => now.find((x) => x.id === i.id)).filter((i): i is Item => Boolean(i))
  archiveItems(core, go, reason)
  return go.map((i) => i.id)
}

/**
 * whether every page of these tabs may go, for a close that takes all of them or none (a space, a profile or a Live
 * Folder deleted, a space or an item moved to another profile, a tab of another profile added to a split, a tab loaded
 * in another window closed, Import lathe Data): the pages are asked as in archiveAsking, and the first Stay ends it.
 * only: the pages of this one window are asked
 */
export async function allMayClose(core: Core, items: Item[], only?: SwyrWindow): Promise<boolean> {
  const stays = await askPagesBeforeArchive(core, items.map((i) => ({ id: i.id, pages: pagesOf(i) })), true, only)
  return stays !== null && stays.size === 0
}

function openInternal(ctx: CommandContext, url: string): unknown {
  const { core, w } = ctx
  if (!w) return undefined
  const s = core.store.state
  const space = w.space()
  const existing = s.items.find((i) => i.spaceId === space.id && w.lists(i) && w.asShown(i).url.startsWith(url))
  if (existing) {
    w.activate(existing.id)
    return existing.id
  }
  return core.commands.run('tab.new', { url }, w)
}

/** how long a page has to say that it can run a script, before a Find and Replace is sent to it */
const REPLACE_ASK_MS = 3000
/** how long the page then has to start it; after that the page script changes nothing */
const REPLACE_START_MS = 1000
/** the page script begins no edit later than this after its start, and does at most so many edits and enters so many fields */
const REPLACE_BUDGET_MS = 2000
const REPLACE_MAX_EDITS = 2000
const REPLACE_MAX_FIELDS = 1000
/** how long the command waits for the end of the last edit, which lasts as long as the page's own handlers for it do */
const REPLACE_LIMIT_MS = 30_000
/** the world of the script that replaces: out of the page's reach, and past what the page put over its fields' values */
const REPLACE_WORLD = 1075
// page script: replace the first (or every) case-insensitive match in the editable fields of the top document that the
// engine reports as rendered; returns how many it changed, and whether it stopped before the end. A match is selected and
// typed over (the engine's own editing), from the first to the last, so the page gets the events of an edit from the
// engine, and Undo takes the edits back one by one. The page's own handlers run at the focus and at every edit and may
// change anything: the field is looked at again right before each edit.
// Elements that can be or hold a form, and the document, are read through the prototypes' own getters: a control or an
// image with a name like "parentElement" can stand in for the property.
const REPLACE_IN_PAGE = String.raw`(query, replacement, all, budget, maxEdits, maxFields) => {
  const end = Date.now() + budget
  let edits = 0
  let fields = 0
  let stopped = false
  const late = () => stopped || (stopped = Date.now() > end)
  // (asked only with something left to do)
  const spent = () => late() || (stopped = edits >= maxEdits || fields > maxFields)
  const getter = (proto, name) => {
    const get = Object.getOwnPropertyDescriptor(proto, name).get
    return (o) => get.call(o)
  }
  const [parentOf, isConnected] = ['parentElement', 'isConnected'].map((n) => getter(Node.prototype, n))
  const [bodyOf, activeOf] = ['body', 'activeElement'].map((n) => getter(Document.prototype, n))
  const contentEditable = getter(HTMLElement.prototype, 'isContentEditable')
  const editable = (el) => el instanceof HTMLElement && contentEditable(el)
  const queryAll = (what) => Document.prototype.querySelectorAll.call(document, what)
  const closest = (el, what) => Element.prototype.closest.call(el, what)
  const esc = query.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')
  // the first match in the text from this place on
  const next = (text, from) => {
    const words = new RegExp(esc, 'gi')
    words.lastIndex = from
    let m = words.exec(text)
    while (m && m[0] === replacement) m = words.exec(text)
    return m && { at: m.index, text: m[0] }
  }
  let left = all ? Infinity : 1
  let count = 0
  const type = (text) => (text ? Document.prototype.execCommand.call(document, 'insertText', false, text) : Document.prototype.execCommand.call(document, 'delete'))
  // what the engine says of it: rendered, with a box, and not visibility hidden or opacity 0. What is rendered and cannot be
  // seen for another reason counts as shown. (Without the option for content-visibility: auto, as that is said of fields
  // further down that are rendered once the page is scrolled there.)
  const shown = (el) => Element.prototype.checkVisibility.call(el, { opacityProperty: true, visibilityProperty: true }) && Element.prototype.getClientRects.call(el).length > 0
  const inert = (el) => {
    if (closest(el, '[inert]')) return true
    const modal = [...queryAll('dialog:modal')]
    return modal.length > 0 && !modal.some((d) => Node.prototype.contains.call(d, el))
  }
  const focus = (el) => {
    HTMLElement.prototype.focus.call(el, { preventScroll: true })
    return activeOf(document) === el
  }
  // the fields typed in, with what they held before
  const edited = new Map()
  const allowed = (el) => /^(textarea|text|search|url|email)$/.test(el.type)
  const open = (el) => isConnected(el) && allowed(el) && !el.readOnly && !el.matches(':disabled') && !inert(el)
  // what a field of this kind makes of the text: the engine trims an email address
  const kept = (el, text) => {
    const other = Document.prototype.createElement.call(document, 'input')
    other.type = el.type
    other.multiple = el.multiple
    other.value = text
    return other.value
  }
  const inField = (el) => {
    if (!open(el) || !next(el.value, 0) || !shown(el)) return
    fields++
    if (spent() || !focus(el) || !open(el)) return
    // (what it holds now: the page may write it anew as it gets the focus)
    const first = el.value
    let from = 0
    while (left > 0) {
      if (activeOf(document) !== el || !open(el) || !shown(el)) return
      const now = el.value
      const m = next(now, from)
      if (!m || spent()) return
      const { at, text } = m
      const then = now.slice(0, at) + replacement + now.slice(at + text.length)
      from = at + text.length
      // (typing past the field's limit would cut the new text off)
      if (el.maxLength >= 0 && then.length > el.maxLength) continue
      // (an email field has no places to select, and can show spaces that its value does not have: all of it is typed)
      const whole = el.selectionStart === null
      if (whole) el.select()
      else {
        el.setSelectionRange(at, from)
        if (el.selectionStart !== at || el.selectionEnd !== from) continue
      }
      if (activeOf(document) !== el || !open(el) || el.value !== now) return
      edits++
      if (!edited.has(el)) edited.set(el, first)
      type(whole ? then : replacement)
      // the page made something else of it: a password field is not read, and other text is no replacement
      if (!allowed(el)) return
      const is = el.value
      if (is !== then && !(whole && is === kept(el, then))) return
      // (all that was new can be what the engine takes out: the value is what it was)
      if (is !== now) {
        left--
        count++
      }
      // (by what comes after it, where the engine took out spaces before)
      from = is === then ? at + replacement.length : Math.max(0, is.length - (then.length - at - replacement.length))
    }
  }
  const hostOf = (el) => {
    for (let p = parentOf(el); editable(p); p = parentOf(p)) el = p
    return el
  }
  // an element made editable: a match is one in a single piece of text. Places are counted, and texts compared, in the
  // bare text of the element, all its pieces in a row without white space, as the engine drops white space that is not
  // shown and makes other spaces of some when it types. After an edit the pieces are read anew, as the engine or the page
  // can have made others, and the next match is looked for from the end of the new text on. When the bare text is not what
  // the edit makes of it, the page has changed it: the edit is not counted, and nothing further is changed in this element.
  const solid = (s) => s.replace(/\s+/g, '')
  // the index in the text right after so many characters that are no white space
  const after = (text, length) => {
    if (!length) return 0
    for (const m of text.matchAll(/\S+/g)) {
      if (length <= m[0].length) return m.index + length
      length -= m[0].length
    }
    return text.length
  }
  const inEditable = (host) => {
    const read = (inTime) => {
      const pieces = []
      let [text, bare] = ['', '']
      const walker = Document.prototype.createTreeWalker.call(document, host, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (inTime && pieces.length % 500 === 499 && late()) return null
        const start = bare.length
        text += n.data
        bare += solid(n.data)
        pieces.push({ n, start, end: bare.length })
      }
      return { text, bare, pieces }
    }
    const typeable = (n) => {
      const p = isConnected(n) && parentOf(n)
      return Boolean(p) && editable(p) && !closest(p, 'textarea, script, style') && hostOf(p) === host && shown(p)
    }
    let now = read(true)
    // the first match at this place of the bare text or after it
    const first = (from) => {
      for (const { n, start, end } of now.pieces) {
        if (end < from) continue
        let place = Math.max(start, from)
        let i = after(n.data, place - start)
        for (let m = next(n.data, i); m; m = next(n.data, i)) {
          place += solid(n.data.slice(i, m.at)).length
          if (typeable(n)) return { n, at: m.at, text: m.text, place }
          if (late()) return null
          place += solid(m.text).length
          i = m.at + m.text.length
        }
      }
      return null
    }
    if (!now || !first(0) || inert(host) || !shown(host)) return
    fields++
    if (spent() || !focus(host)) return
    const ready = () => isConnected(host) && activeOf(document) === host && !inert(host)
    const sel = getSelection()
    const [typed, length] = [solid(replacement), solid(replacement).length]
    // (words that begin with white space could be found again in the white space the new text ends with)
    const past = /^\s/.test(query) && /\s$/.test(replacement) ? length + 1 : length
    // (as it is now: the page may change it as it gets the focus)
    now = read(true)
    let m = now && first(0)
    while (m && left > 0) {
      if (spent() || !ready()) return
      const { n, at, text, place } = m
      const to = at + text.length
      const selected = () => sel.anchorNode === n && sel.anchorOffset === at && sel.focusNode === n && sel.focusOffset === to
      sel.setBaseAndExtent(n, at, n, to)
      if (!selected() || !ready() || !typeable(n) || n.data.slice(at, to) !== text) return
      const was = now
      edits++
      const done = type(replacement)
      now = read(false)
      if (!isConnected(host) || now.bare !== was.bare.slice(0, place) + typed + was.bare.slice(place + solid(text).length)) return
      // (where only white space differs the bare text is the same with the edit and without it)
      if (solid(text) === typed && (!done || selected() || now.text === was.text)) return
      left--
      count++
      m = first(place + past)
    }
  }
  const had = activeOf(document)
  const sel = getSelection()
  const range = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null
  // the engine sends change when the focus leaves an edited field, but not while the find bar has the keyboard
  const told = (e) => edited.delete(e.target)
  addEventListener('change', told, true)
  try {
    for (const el of queryAll('input, textarea, [contenteditable]')) {
      if (left <= 0 || late()) break
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) inField(el)
      else if (editable(el) && !editable(parentOf(el))) inEditable(el)
    }
    // the focus goes back to where it was
    const now = activeOf(document)
    if (now !== had) {
      if (now instanceof HTMLElement) HTMLElement.prototype.blur.call(now)
      if (had instanceof HTMLElement && had !== bodyOf(document) && isConnected(had)) focus(had)
      if (range && isConnected(range.startContainer) && !(had instanceof HTMLInputElement || had instanceof HTMLTextAreaElement)) sel.setBaseAndExtent(range.startContainer, range.startOffset, range.endContainer, range.endOffset)
    }
    for (const [el, first] of [...edited]) if (el !== activeOf(document) && isConnected(el) && allowed(el) && el.value !== first) el.dispatchEvent(new Event('change', { bubbles: true }))
  } finally {
    removeEventListener('change', told, true)
  }
  return { count, stopped }
}`

/**
 * a new tab in `w`, made with `url` as it stands: the address-field rules and checks of tab.new are not applied here, so
 * the caller checks that the address may open. For main's own code: a renderer can send tab.new, so it takes no such
 * address. p: background, section and title as in tab.new; focus: false selects the tab without focusing its page
 */
export function openTabAt(core: Core, w: SwyrWindow, url: string, p: Record<string, unknown> = {}, space: Space = w.space()): string {
  const s = core.store.state
  // round 5: a blank window only has Today tabs, owned by that window
  // a section no list shows falls back to Today (an item there would be listed nowhere, and saved for good)
  const section: Section = w.blank || !isSection(p.section) ? 'today' : p.section
  const item = makeItem(s, {
    url,
    section,
    profileId: space.profileId,
    spaceId: section === 'favorites' ? null : space.id,
    title: str(p.title) ?? ''
  })
  if (w.blank) item.blankWindow = w.id
  else if (section === 'today' && w.key) item.windowKey = w.key
  if (section !== 'today') item.pinnedUrl = url
  core.store.update((st) => st.items.push(item))
  if (p.background === true) {
    w.tabs.ensure(item)
    core.scheduleBroadcast()
  } else {
    if (space.id !== w.activeSpaceId) w.activeSpaceId = space.id
    w.activate(item.id, { focus: p.focus !== false })
  }
  return item.id
}

/** windows whose keyboard focus F6 moved into the sidebar */
const sidebarKeyboard = new WeakSet<SwyrWindow>()

export function registerBuiltins(c: Commands): void {
  // ----- tabs
  c.register('tab.new', ({ core, w }, p) => {
    if (!w) return undefined
    const s = core.store.state
    // a space the window may show (a private window only its own)
    const space = w.blank ? w.space() : w.spaceFor(str(p.spaceId))
    const input = str(p.url) ?? str(p.input)
    // round 8: javascript: and vbscript: never open, from anywhere; data: and file: from renderers stop at the IPC guard
    if (input && isCodeUrl(input)) return undefined
    const found = input ? resolveWithSettings(input, s.settings) : undefined
    if (found?.kind === 'held') {
      w.notice(found.label)
      return undefined
    }
    const url = found?.url ?? 'swyr://newtab'
    if (isCodeUrl(url)) return undefined
    // an address typed with no scheme falls back to http when HTTPS fails (network/HttpsFirst.ts)
    noteTyped(str(p.typed) ?? found?.typed ?? input, url)
    if (p.picked === true || str(p.typed) || (!str(p.url) && found?.kind === 'url')) noteTypedVisit(core, space.profileId, url)
    const id = openTabAt(core, w, url, p, space)
    // (the command bar sends the address without them, and says so)
    if (found?.signIn === 'leftOut' || p.signInLeftOut === true) w.notice(SIGN_IN_LEFT_OUT)
    return id
  })

  c.register('tab.activate', ({ core, w }, p) => {
    const item = findItem(core, p.id, w)
    if (!w || !item) return false
    // a tab in another regular window's list is shown there; that window comes forward only when the person is in the
    // one that asked
    const person = personIn(w.win, core.test)
    const home = core.homeOf(item, w)
    if (home) {
      home.activate(item.id, { focus: person })
      if (person) {
        if (home.win.isMinimized()) home.win.restore()
        home.win.focus()
      }
      return true
    }
    // another blank window's own tab is never selected here (SwyrWindow.activate refuses it)
    if (!w.lists(item)) return false
    w.activate(item.id)
    return true
  })

  c.register('tab.goTo', ({ w }, p) => {
    if (!w) return false
    const list = w.order()
    const index = num(p.index) ?? 0
    const item = list[index]
    if (item) w.activate(item.id)
    return Boolean(item)
  })

  c.register('favorite.goTo', ({ core, w }, p) => {
    // the Nth tile of the active profile's Favorites grid, as a click on it
    if (!w) return false
    const space = spaceById(core.store.state, w.activeSpaceId)
    if (!space) return false
    const index = num(p.index) ?? 0
    const item = favoritesFor(core.store.state, space.profileId)[index]
    if (item) w.activate(item.id)
    return Boolean(item)
  })

  c.register('tab.close', ({ core, w }, p) => {
    // every page the close ends (the tab, the focused pane of a split, or every pane of a split row) gets to run its
    // beforeunload handlers first, and one that asks to stay gets the Leave question; Stay keeps it open
    const closing = p.force === true || !w ? null : closedBy(core, w, p)
    // the archive keeps what this window showed: noted before each page goes, as closeAsking ends them one by one
    const seen: Seen = seenBefore.get(p) ?? new Map()
    const note = (): void => {
      const named = closing?.target ?? findItem(core, str(p.id) ?? str(p.itemId), w)
      if (w && named) see(core, w, [named], seen)
    }
    note()
    if (closing?.elsewhere) {
      // the close ends the copies in other windows too: every copy that can object is asked, each on its own window,
      // before any is closed, and a Stay keeps them all
      return allMayClose(core, [closing.target]).then((go) => go && core.commands.run('tab.close', { ...p, id: closing.id, force: true, asked: true }, w))
    }
    if (closing && closing.pages.length) {
      const close = (): unknown => {
        const next = { ...p, id: closing.id, force: true }
        seenBefore.set(next, seen)
        return core.commands.run('tab.close', next, w)
      }
      return closeAsking(closing.pages, close, note).then((how) => how === 'closed')
    }
    const routed = routeSplitClose(core, w, p, seen)
    if (routed !== undefined) return routed
    const item = findItem(core, p.id, w)
    if (w && !item && p.id === undefined && !w.activeItemId) {
      // Cmd+W with no tab left in the window closes the window
      w.win.close()
      return 'window'
    }
    if (!w || !item) return false
    // a folder or Live Folder is not a tab: closing one by its id does what the sidebar's own Delete does (a folder
    // goes and its tabs stay, moved up to where it was; a Live Folder goes with the pages its feed lists)
    if (item.kind === 'folder') return core.commands.run('folder.delete', { itemId: item.id }, w)
    if (item.kind === 'liveFolder') return core.commands.run('liveFolder.delete', { itemId: item.id }, w)
    // focusing a page can bring its window forward: another window that moves on from the tab does so without that
    // unless the person is in it, and so does this one after copies in other windows were asked (asked)
    const focus = (x: SwyrWindow): boolean => (x === w && p.asked !== true) || personIn(x.win, core.test)
    if (item.section === 'favorites' && p.remove !== true) {
      // favorites stay in the grid; closing unloads them. A closed pinned tab leaves the pinned list and goes to the
      // archive like a closed Today tab, so Reopen Closed Tab brings it back
      // its page goes in every window, so each window that shows it moves on
      for (const x of core.windows) {
        if (x.activeItemId !== item.id) continue
        const next = neighbor(core, x, item, new Set([item.id]))
        x.activeItemId = null
        x.lastActiveBySpace.delete(x.activeSpaceId)
        if (next) x.activate(next.id, { focus: focus(x) })
      }
      core.destroyItemViews(item.id)
      core.store.update(() => {
        if (item.pinnedUrl) item.url = item.pinnedUrl
      })
      for (const x of core.windows) x.layout()
      return true
    }
    archiveItems(core, [item], p.remove === true ? 'manual' : 'closed', focus, seen)
    return true
  })

  c.register('tab.reopen', ({ core, w }) => core.commands.run('archive.restore', {}, w))

  c.register('tab.duplicate', async ({ core, w }, p) => {
    const item = splitTarget(core, w, findItem(core, p.id, w))
    if (!item || !w) return undefined
    // the copy keeps the tab's history (Back goes where the original's Back goes), as Chrome's Duplicate does
    const from = w.tabs.historyOf(item.id)
    const { url } = w.asShown(item)
    if (from) w.tabs.seedHistory(url, from)
    return core.commands.run('tab.new', { url, spaceId: item.spaceId ?? w.activeSpaceId }, w)
  })

  const withContents = (fn: (wc: Electron.WebContents, w: SwyrWindow) => void) => ({ w }: CommandContext) => {
    const wc = w?.activeContents()
    if (!wc || !w) return false
    fn(wc, w)
    return true
  }
  c.register('tab.back', withContents((wc) => wc.navigationHistory.canGoBack() && startNavigation(wc, () => wc.navigationHistory.goBack())))
  c.register('tab.forward', withContents((wc) => wc.navigationHistory.canGoForward() && startNavigation(wc, () => wc.navigationHistory.goForward())))
  c.register('tab.reload', ({ w }, p) => {
    const wc = w?.activeContents()
    if (!wc) {
      const item = w?.activeItem()
      if (item && w) w.activate(item.id)
      return Boolean(item)
    }
    reloadPage(wc, p.hard === true)
    return true
  })
  c.register('tab.hardReload', ({ core, w }) => core.commands.run('tab.reload', { hard: true }, w))
  c.register('tab.stop', withContents((wc) => stopPage(wc)))

  const step = (dir: 1 | -1) => ({ w }: CommandContext) => {
    if (!w) return false
    const list = w.order()
    if (!list.length) return false
    const idx = list.findIndex((i) => i.id === w.activeItemId)
    const next = list[(idx + dir + list.length) % list.length] ?? list[0]
    w.activate(next.id)
    return true
  }
  c.register('tab.next', step(1))
  c.register('tab.prev', step(-1))

  let cycle: { at: number; list: string[]; pos: number; win: number } | null = null
  c.register('tab.cycleRecent', ({ w }) => {
    if (!w) return false
    const now = Date.now()
    if (!cycle || cycle.win !== w.id || now - cycle.at > 1500) {
      const list = w
        .order()
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
        .slice(0, 5)
        .map((i) => i.id)
      cycle = { at: now, list, pos: 0, win: w.id }
    }
    if (cycle.list.length < 2) return false
    cycle.pos = (cycle.pos + 1) % cycle.list.length
    cycle.at = now
    w.activate(cycle.list[cycle.pos])
    return true
  })

  c.register('tab.archiveAllToday', async ({ core, w }) => {
    if (!w) return 0
    // a page with unsaved work is asked first; one that gets a Stay keeps its tab, and the rest are archived
    // a blank window's Today list is its own tabs (as Next Tab and Close Tab see it), never the space it came from
    const today = w.blank ? blankItems(core.store.state, w.id) : sectionItems(core.store.state, w.activeSpaceId, 'today', w.key)
    return (await archiveAsking(core, today, 'manual')).length
  })

  c.register('archive.open', (ctx) => openInternal(ctx, 'swyr://archive'))
  c.register('settings.open', (ctx) => openInternal(ctx, 'swyr://settings'))

  // ----- spaces
  c.register('space.switch', ({ core, w }, p) => {
    if (!w) return false
    const spaces = windowSpaces(core.store.state, w.activeSpaceId)
    const target = str(p.id) ? spaces.find((x) => x.id === p.id) : spaces[num(p.index) ?? -1]
    if (!target) return false
    if (target.id !== w.activeSpaceId) w.switchSpace(target.id)
    return true
  })

  const spaceStep = (dir: 1 | -1) => ({ core, w }: CommandContext) => {
    if (!w) return false
    const spaces = windowSpaces(core.store.state, w.activeSpaceId)
    if (spaces.length < 2) return false
    const idx = spaces.findIndex((x) => x.id === w.activeSpaceId)
    w.switchSpace(spaces[(idx + dir + spaces.length) % spaces.length].id)
    return true
  }
  c.register('space.next', spaceStep(1))
  c.register('space.prev', spaceStep(-1))

  c.register('space.contextMenu', ({ core, w }, p) => {
    if (w) core.contextMenus.space(w, str(p.id) ?? w.activeSpaceId)
    return true
  })

  // ----- sidebar
  c.register('sidebar.toggle', ({ core }) => {
    core.store.update((s) => (s.settings.sidebarVisible = !s.settings.sidebarVisible))
    for (const win of core.windows) {
      // the split drop zones belong to a sidebar drag, which ends when the sidebar goes
      if (win.overlayState?.kind === 'sidebar' || (!core.store.state.settings.sidebarVisible && win.overlayState?.kind === 'splitDrop')) win.closeOverlay(false)
      win.layout()
    }
    return core.store.state.settings.sidebarVisible
  })

  // F6: the keyboard moves between the page and the sidebar (the active row first; Tab walks every row and button)
  c.register('sidebar.focus', ({ core, w }, p) => {
    if (!w || w.closed) return false
    const shell = w.shell.webContents
    const page = w.activeContents()
    // where the keyboard is: the shell when it has focus, or when F6 put it there and the page has not taken it back
    const inSidebar = shell.isFocused() || (sidebarKeyboard.has(w) && !page?.isFocused())
    if (p.to === 'page' || (p.to !== 'sidebar' && inSidebar)) {
      sidebarKeyboard.delete(w)
      if (!page) return false
      page.focus()
      return 'page'
    }
    sidebarKeyboard.add(w)
    if (!core.store.state.settings.sidebarVisible) {
      core.store.update((s) => (s.settings.sidebarVisible = true))
      w.layout()
    }
    shell.focus()
    const id = JSON.stringify(w.activeItemId ?? '')
    void shell
      .executeJavaScript(
        `(() => { const sel = '[data-item-id="' + CSS.escape(${id}) + '"]'; const el = document.querySelector(sel) || document.querySelector('[data-sidebar-root] [tabindex="0"], [data-sidebar-root] button'); if (el) el.focus({ focusVisible: true }); return Boolean(el) })()`,
        true
      )
      .catch(() => false)
    return 'sidebar'
  })

  c.register('sidebar.setWidth', ({ core }, p) => {
    const width = num(p.width)
    if (width === undefined) return false
    core.store.update((s) => (s.settings.sidebarWidth = clampSidebar(width)))
    for (const win of core.windows) win.layout()
    return core.store.state.settings.sidebarWidth
  })

  c.register('sidebar.peek', ({ w }, p) => {
    if (!w || w.sidebarVisible()) return false
    if (p.show === false) {
      if (w.overlayState?.kind === 'sidebar') w.closeOverlay(false)
    } else if (!w.fullPage() && (!w.overlayState || w.overlayState.kind === 'toast')) {
      w.openOverlay({ kind: 'sidebar' }, false)
    }
    return true
  })

  c.register('tab.contextMenu', ({ core, w }, p) => {
    const item = findItem(core, p.id, w)
    if (w && item) core.contextMenus.tab(w, item)
    return true
  })

  // ----- overlays
  c.register('commandbar.open', ({ w }, p) => {
    if (!w) return false
    const mode = p.mode === 'current' ? 'current' : p.mode === 'tabs' ? 'tabs' : 'new'
    // (of a split the pane this window has focused, which the address typed goes to)
    const current = w.shownTab()
    // a blank tab or an internal swyr:// page opens the bar empty; a web page opens it on its URL
    const prefill = current && !/^(swyr:|about:blank)/.test(current.url) ? current.url : ''
    const query = str(p.query) ?? (mode === 'current' ? prefill : '')
    w.openOverlay({ kind: 'commandbar', mode: mode === 'current' && !current ? 'new' : mode, query })
    return true
  })
  // the overview of every open tab, in every space, with the count
  c.register('tabs.search', (ctx) => ctx.core.commands.run('commandbar.open', { mode: 'tabs' }, ctx.w))
  c.register('commandbar.close', ({ w }) => {
    if (w?.overlayState?.kind === 'commandbar') w.closeOverlay()
    return true
  })
  c.register('overlay.close', ({ w }) => {
    w?.closeOverlay()
    return true
  })

  c.register('find.open', ({ w }, p) => {
    if (!w || !w.activeContents()) return false
    const prev = w.overlayState?.kind === 'find' ? w.overlayState.query : lastFind(w)
    w.openOverlay({ kind: 'find', query: prev, active: 0, matches: 0, replace: p.replace === true })
    return true
  })
  // Find and Replace: replaces matches inside the page's editable fields (inputs, text areas, contenteditable)
  c.register('find.replace', async ({ core, w }, p) => {
    const wc = w?.activeContents()
    if (!wc || !w) return 0
    const query = str(p.query) ?? (w.overlayState?.kind === 'find' ? w.overlayState.query : lastFind(w))
    const replacement = typeof p.replacement === 'string' ? p.replacement : ''
    if (!query) return 0
    // of lathe's own pages only a note has text to edit: the fields of the others are settings, names and searches
    if (isInternalUrl(wc.getURL()) && !wc.getURL().startsWith('swyr://note')) return 0
    if (w.overlayState?.kind === 'find') delete w.overlayState.stoppedAt
    // a tab with no page in it yet, and a page that does not answer in time (still loading, hung, held by a dialog), is
    // not sent the replace at all: the engine would hold it and run it after the command has answered
    if (!(await runInPage(wc, 'true', { limitMs: REPLACE_ASK_MS, world: REPLACE_WORLD })).ok || w.activeContents() !== wc) return 0
    // once started the script begins no edit after its budget, and the command waits well past that for its answer (a
    // page whose own handlers hold an edit for longer is answered with 0 all the same: BUGS.md row 2861)
    const args = [query, replacement, p.all === true, REPLACE_BUDGET_MS, REPLACE_MAX_EDITS, REPLACE_MAX_FIELDS].map((a) => JSON.stringify(a)).join(', ')
    const ran = await runInPage<{ count: number; stopped: boolean }>(wc, `(${REPLACE_IN_PAGE})(${args})`, { limitMs: REPLACE_LIMIT_MS, startLimitMs: REPLACE_START_MS, changesPage: true, world: REPLACE_WORLD, gesture: true })
    if (!ran.ok) return 0
    const { count, stopped } = ran.value
    // the bar, if it is still open on this page, says when it stopped early, and searches again
    if (w.overlayState?.kind === 'find' && w.activeContents() === wc) {
      if (stopped) w.overlayState.stoppedAt = count
      if (count) {
        wc.stopFindInPage('keepSelection')
        w.find(query)
      }
      core.scheduleBroadcast()
    }
    return count
  })
  // the words last looked for: one for every regular window, one for each private window (gone with it), so
  // a private window's words never come up in another window
  let regularFind = ''
  const privateFind = new WeakMap<SwyrWindow, string>()
  const lastFind = (w: SwyrWindow): string => (w.incognito ? (privateFind.get(w) ?? '') : regularFind)
  c.register('find.update', ({ w }, p) => {
    if (!w) return false
    const query = str(p.query) ?? ''
    if (w.incognito) privateFind.set(w, query)
    else regularFind = query
    // (the bar's words can come once it is closed: kept for the next time, but no bar would end a search begun now)
    if (w.overlayState?.kind !== 'find') return false
    w.overlayState.query = query
    delete w.overlayState.stoppedAt
    return w.find(query)
  })
  const findStep = (forward: boolean) => ({ core, w }: CommandContext) => {
    const wc = w?.activeContents()
    if (!wc || !w) return false
    const query = w.overlayState?.kind === 'find' ? w.overlayState.query : lastFind(w)
    if (!query) return core.commands.run('find.open', {}, w)
    if (w.overlayState?.kind !== 'find') w.openOverlay({ kind: 'find', query, active: 0, matches: 0 }, false)
    w.findStep(query, forward)
    return true
  }
  c.register('find.next', findStep(true))
  c.register('find.prev', findStep(false))
  c.register('find.close', ({ w }) => {
    if (w?.overlayState?.kind === 'find') w.closeOverlay()
    return true
  })

  // ----- page
  c.register('page.copyUrl', ({ w }) => {
    const item = w?.shownTab()
    if (!item || !w) return false
    const { url } = item
    clipboard.writeText(url)
    w.toast('Copied URL')
    return url
  })
  c.register('page.devtools', ({ core, w }) => {
    const wc = w?.activeContents()
    if (!wc) return false
    if (core.test) return 'skipped in test mode'
    if (wc.isDevToolsOpened()) wc.closeDevTools()
    else wc.openDevTools({ mode: 'detach' })
    return true
  })
  const zoom = (fn: (level: number) => number) => ({ w }: CommandContext) => {
    const wc = w?.activeContents()
    if (!wc || !w) return false
    const level = Math.max(-3, Math.min(5, fn(wc.getZoomLevel())))
    wc.setZoomLevel(level)
    const id = w.activeItemId
    const rt = id ? w.tabs.runtime.get(id) : undefined
    if (rt) rt.zoom = level
    w.toast(`Zoom ${Math.round(Math.pow(1.2, level) * 100)}%`)
    return level
  }
  c.register('zoom.in', zoom((l) => l + 0.5))
  c.register('zoom.out', zoom((l) => l - 0.5))
  c.register('zoom.reset', zoom(() => 0))

  // ----- windows and app
  c.register('window.new', async ({ core, w }, p) => {
    const nw = core.createWindow({ spaceId: w?.activeSpaceId })
    // Open Link in New Window: the link opens as the new window's tab
    const url = str(p.url)
    if (url) await core.commands.run('tab.new', { url }, nw)
    else if (!nw.incognito && !nw.activeItemId) await core.commands.run('tab.new', {}, nw)
    return nw.id
  })
  c.register('window.close', ({ w }) => {
    w?.win.close()
    return true
  })
  c.register('app.quit', () => {
    app.quit()
    return true
  })

  registerItemCommands(c)
  registerSpaceCommands(c)
  registerPlatformCommands(c) // round 2c: extensions, ad blocker, downloads, link rules, importer, profiles
  registerPageCommands(c) // round 3a: styles, site settings, reader, history, capture
  registerDocumentCommands(c) // round 3b: notes, canvases, live folders, library
  registerAppCommands(c) // round 3c: onboarding, window bounds, shortcut table, About, page commands
  registerSuggest(c) // Command Bar live search suggestions, fetched here, never from the overlay
  registerNetworkCommands(c) // Secure DNS state, the captive portal check and its sign-in tab
  registerHttpsFirstCommands(c) // Continue on the "no secure connection" page
  registerCertCommands(c) // Proceed past a certificate error, until swyr quits
  registerBrowsingDataCommands(c) // Clear Browsing Data, and a site's storage figures

  // test mode: native menus never pop up headless, so the last one is inspectable and clickable by label
  c.register('contextMenu.last', ({ core }) => core.contextMenus.lastLabels())
  c.register('contextMenu.click', ({ core }, p) => core.contextMenus.clickLast(str(p.label) ?? ''))
  c.register('contextMenu.systemLog', ({ core }) => (core.test ? [...core.contextMenus.systemLog] : []))

  c.register('debug.titles', ({ w }) => (w ? w.order().map(itemTitle) : []))
}
