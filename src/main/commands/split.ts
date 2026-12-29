// Split View: an item of kind 'split' whose panes are ordinary tab items parented to it.
// Pane items keep parentId = split.id and mirror the split's section, space and profile.
import type { Item, PersistedState, SplitEdge, SplitPanes } from '@shared/types'
import { nextOrder, sectionItems, favoritesFor, rehomeOrphans } from '@shared/ops'
import { resolveWithSettings } from '@shared/url'
import { MAX_PANES, normalizeRatios, ratiosForDrag, computeLayout } from '../layout/Layout'
import { newId } from '../util/id'
import { allMayClose, archiveItems, makeItem, openElsewhere, openElsewhereNotice, type Seen } from './builtins'
import { moveSplitsOut } from '../livefolders/splits'
import type { Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { isCodeUrl } from '../security/urlPolicy'
import { personIn } from '../extensions/api/personIn'

type SplitItem = Item & { panes: SplitPanes }
type Edge = SplitEdge

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function isSplit(item: Item | undefined | null): item is SplitItem {
  return Boolean(item && item.kind === 'split' && item.panes)
}

export function itemById(s: PersistedState, id: string | null | undefined): Item | undefined {
  return id ? s.items.find((i) => i.id === id) : undefined
}

/** the split an item is a pane of */
export function parentSplit(s: PersistedState, item: Item | undefined): SplitItem | undefined {
  if (!item?.parentId) return undefined
  const parent = itemById(s, item.parentId)
  return isSplit(parent) ? parent : undefined
}

/** the focused pane of a split in a window (each has its own); with none, as in one that never drew the split, the one kept with it */
export function focusedIndex(split: SplitItem, w?: SwyrWindow): number {
  const own = split.panes.itemIds.indexOf(w?.paneFocus.get(split.id) ?? '')
  if (own >= 0) return own
  const n = split.panes.itemIds.length
  return Math.max(0, Math.min(n - 1, split.panes.focused ?? 0))
}

/** the item whose page has focus in a window: its focused pane for a split, else the item itself */
export function focusedPaneId(w: SwyrWindow | undefined, item: Item | undefined): string | undefined {
  if (!item) return undefined
  if (isSplit(item)) return item.panes.itemIds[focusedIndex(item, w)]
  return item.id
}

/** for commands that act on a page: a split resolves to its focused pane in the window */
export function splitTarget(core: Core, w: SwyrWindow | undefined, item: Item | undefined): Item | undefined {
  if (!isSplit(item)) return item
  return itemById(core.store.state, focusedPaneId(w, item)) ?? item
}

interface Panes {
  ids: string[]
  split?: { layout: 'horizontal' | 'vertical'; ratios: number[] }
}

/** which tab ids a window shows and how: only the page in full screen while there is one */
export function visiblePanes(w: SwyrWindow): Panes {
  const full = w.fullPage()
  return full ? { ids: [full] } : panesInFront(w)
}

/** the loaded tabs of the item in front: each pane of a split, also while one of them is in full screen */
export function panesInFront(w: SwyrWindow): Panes {
  const s = w.core.store.state
  const active = itemById(s, w.activeItemId)
  if (!active) return { ids: [] }
  if (isSplit(active)) {
    const ids = active.panes.itemIds.filter((id) => w.tabs.get(id))
    return { ids, split: { layout: active.panes.layout, ratios: ids.length === active.panes.itemIds.length ? active.panes.ratios : [] } }
  }
  return { ids: w.tabs.get(active.id) ? [active.id] : [] }
}

function placeLike(target: Item, like: Item): void {
  target.section = like.section
  target.spaceId = like.spaceId
  target.profileId = like.profileId
  target.parentId = like.parentId
  target.order = like.order
  if (like.windowKey === undefined) delete target.windowKey
  else target.windowKey = like.windowKey
}

/** these panes and no others: the one kept as focused stays the one, while it is among them */
function setPanes(split: SplitItem, ids: string[]): void {
  const kept = ids.indexOf(split.panes.itemIds[focusedIndex(split)])
  if (kept >= 0) split.panes.focused = kept
  split.panes.itemIds = ids
}

function attachPane(core: Core, split: SplitItem, pane: Item, position: 'start' | 'end'): void {
  const old = parentSplit(core.store.state, pane)
  if (old && old.id !== split.id) setPanes(old, old.panes.itemIds.filter((x) => x !== pane.id))
  if (pane.profileId !== split.profileId) core.destroyItemViews(pane.id)
  pane.parentId = split.id
  pane.section = split.section
  pane.spaceId = split.spaceId
  pane.profileId = split.profileId
  if (split.windowKey === undefined) delete pane.windowKey
  else pane.windowKey = split.windowKey
  pane.pinnedUrl = split.section === 'today' ? null : (pane.pinnedUrl ?? pane.url)
  const ids = split.panes.itemIds.filter((x) => x !== pane.id)
  if (position === 'start') ids.unshift(pane.id)
  else ids.push(pane.id)
  split.panes.itemIds = ids
  split.panes.ratios = normalizeRatios(ids.length)
  split.panes.focused = ids.indexOf(pane.id)
}

interface AddOptions {
  itemId?: string
  url?: string
  position?: 'start' | 'end'
  layout?: 'horizontal' | 'vertical'
  /** false: the page is not focused */
  focus?: boolean
}

interface Joining {
  active: Item
  target?: Item
  current?: SplitItem
  owner: number | undefined
}

/** what adding a tab (or a new one) to an item, the window's active one unless given, starts from; null when it is refused */
function joining(core: Core, w: SwyrWindow, itemId: string | undefined, active = itemById(core.store.state, w.activeItemId)): Joining | null {
  const s = core.store.state
  // only web tabs are panes: a note, canvas or folder as the active item has no split to join (a note made a pane was
  // dropped from the split and left inside it after the split dissolved)
  if (!active || (active.kind !== 'tab' && !isSplit(active))) return null
  const target = itemId ? itemById(s, itemId) : undefined
  if (itemId && !target) return null
  if (target && (target.kind !== 'tab' || target.id === active.id)) return null
  // a pane never crosses the private line (a regular tab into a private window's split, or the other way)
  if (target && !w.mayShowItem(target)) return null
  const current = isSplit(active) ? active : undefined
  if (current && target && current.panes.itemIds.includes(target.id)) return null
  if (current && current.panes.itemIds.length >= MAX_PANES) return null
  // the split and its panes belong where the base tab does: a blank window's own list, or the space's (a split
  // without that mark in a blank window showed in the regular sidebar and lost its blank pane at the next launch)
  const owner = current ? current.blankWindow : active.section === 'favorites' ? (w.blank ? w.id : undefined) : active.blankWindow
  return { active, target, current, owner }
}

/** favorites stay favorites, and a tab of another list (another window's, or the space's when this split is a blank
 *  window's) stays in it: their page joins the split as a copy */
const joinsAsCopy = (w: SwyrWindow, target: Item, owner: number | undefined): boolean => target.section === 'favorites' || target.blankWindow !== owner || !w.lists(target)

/** whether the tab that joins is a pinned one that would be this window's own from then on */
const unshared = (w: SwyrWindow, { active, target, current, owner }: Joining): boolean =>
  target?.section === 'pinned' && (current ?? active).section !== 'pinned' && !w.space().incognito && !joinsAsCopy(w, target, owner)

/** what a tab dropped on the page joins: the item in front, or the one that was there before the press on the tab's row put it in front */
function dropBase(core: Core, w: SwyrWindow, itemId: string, baseId: string | undefined): Item | undefined {
  const s = core.store.state
  const before = baseId !== itemId && w.activeItemId === itemId ? itemById(s, baseId) : undefined
  return before && w.lists(before) ? resolveActivation(core, before).item : itemById(s, w.activeItemId)
}

/** what a drop of this tab would do now: null when nothing, `elsewhere` when it stays where it is as another window has a page of it */
function dropping(core: Core, w: SwyrWindow, itemId: string, baseId: string | undefined): { join: Joining; elsewhere: boolean } | null {
  const join = joining(core, w, itemId, dropBase(core, w, itemId, baseId))
  return join && { join, elsewhere: unshared(w, join) && openElsewhere(core, w, join.target!) }
}

/**
 * addToSplit for the person: a tab whose page the split would load again in another profile is asked first, and a Stay
 * leaves it where it was (false). A pinned tab that joins a split in this window's own list is this window's from then
 * on: with a page of it loaded in another window it stays where it was, and this window says why (openElsewhere)
 */
async function addAsking(core: Core, w: SwyrWindow, opts: AddOptions): Promise<string | false> {
  const join = joining(core, w, opts.itemId)
  if (!join) return false
  const { active, target } = join
  const space = w.space()
  const profileId = !join.current && active.section === 'favorites' ? space.profileId : active.profileId
  if (!target || joinsAsCopy(w, target, join.owner)) return addToSplit(core, w, opts)
  const reloads = target.profileId !== profileId
  const ownPageOnly = unshared(w, join)
  const refused = (to: Joining): boolean => {
    if (!(ownPageOnly || unshared(w, to)) || !openElsewhere(core, w, target)) return false
    w.notice(openElsewhereNotice(target))
    return true
  }
  if (refused(join)) return false
  if (!reloads) return addToSplit(core, w, opts)
  if (!(await allMayClose(core, [target], ownPageOnly ? w : undefined))) return false
  // the question can have brought the tab to the front: back to the item it joins, if that is still there
  const s = core.store.state
  if (w.gone() || !s.spaces.includes(space) || !itemById(s, active.id)) return false
  w.activeSpaceId = space.id
  w.activate(active.id, { focus: false })
  // (what it joins as it is now: a pinned tab can have been unpinned while the question was up)
  const now = joining(core, w, opts.itemId)
  if (!now || refused(now)) return false
  // the person may have gone to another window meanwhile: focusing the page would bring this one forward
  return addToSplit(core, w, { ...opts, focus: personIn(w.win, core.test) })
}

/**
 * add `target` (or a new tab) to the window's active split, creating the split in place of the
 * active tab when the active item is a plain tab; returns the split id
 */
function addToSplit(core: Core, w: SwyrWindow, opts: AddOptions): string | false {
  const join = joining(core, w, opts.itemId)
  if (!join) return false
  const { active, target, current, owner } = join
  const space = w.space()

  // a copy opens at the address this window has, not at the one another window's page of the tab wrote
  const shown = { active: w.asShown(active), target: target && w.asShown(target) }
  let splitId = ''
  let paneId = ''
  core.store.update((st) => {
    const fresh = (url: string, from?: Pick<Item, 'title' | 'favicon'>): Item => {
      const it = makeItem(st, {
        url,
        section: 'today',
        profileId: space.profileId,
        spaceId: space.id,
        title: from?.title ?? '',
        favicon: from?.favicon ?? null
      })
      if (owner !== undefined) it.blankWindow = owner
      else if (w.key) it.windowKey = w.key
      st.items.push(it)
      return it
    }
    let pane = target
    if (!pane) {
      const url = opts.url && !isCodeUrl(opts.url) ? resolveWithSettings(opts.url, st.settings).url || 'swyr://newtab' : 'swyr://newtab'
      pane = fresh(isCodeUrl(url) ? 'swyr://newtab' : url)
    }
    else if (joinsAsCopy(w, pane, owner)) pane = fresh(shown.target!.url, shown.target)

    let split = current
    if (!split) {
      let base = active
      if (active.section === 'favorites') {
        base = fresh(shown.active.url, shown.active)
        base.order = nextOrder(sectionItems(st, space.id, 'today', w.key))
      }
      const made = makeItem(st, {
        url: base.url,
        title: base.title,
        favicon: base.favicon,
        section: base.section,
        profileId: base.profileId,
        spaceId: base.spaceId,
        parentId: base.parentId
      })
      split = { ...made, id: newId('split'), kind: 'split', order: base.order, panes: { itemIds: [base.id], layout: opts.layout ?? 'horizontal', ratios: [1], focused: 0 } } as SplitItem
      if (owner !== undefined) split.blankWindow = owner
      if (base.windowKey !== undefined) split.windowKey = base.windowKey
      st.items.push(split)
      base.parentId = split.id
      base.order = 0
      if (base.profileId !== split.profileId) core.destroyItemViews(base.id)
    }
    if (opts.layout) split.panes.layout = opts.layout
    attachPane(core, split, pane, opts.position ?? 'end')
    splitId = split.id
    paneId = pane.id
  })
  // (the other windows that show the split stay on their pane, and one that shows the tab it was made of on that tab)
  w.paneFocus.set(splitId, paneId)
  w.activate(splitId, { focus: opts.focus })
  layoutShowing(core, splitId)
  return splitId
}

/** lays out the windows that show this split, after a change to its panes, layout or ratios: each stays on its tab and pane */
function layoutShowing(core: Core, splitId: string): void {
  for (const w of core.windows) if (w.activeItemId === splitId) w.layout()
}

/** remove one pane; the tab is archived, with the address, title and icon in `seen`, unless `keep`, in which case it becomes a tab after the split */
export function removePane(core: Core, pane: Item, keep = false, seen?: Seen): boolean {
  const s = core.store.state
  const split = parentSplit(s, pane)
  if (!split) return false
  const idx = split.panes.itemIds.indexOf(pane.id)
  core.store.update((st) => {
    const ids = split.panes.itemIds.filter((x) => x !== pane.id)
    const ratios = split.panes.ratios.filter((_, i) => i !== idx)
    split.panes.ratios = normalizeRatios(ids.length, ratios.length === ids.length ? ratios : undefined)
    // a window on another pane stays on it; one on this pane goes to the pane before it
    const next = ids[Math.max(0, idx - 1)]
    const kept = split.panes.itemIds[focusedIndex(split)]
    for (const w of core.windows) if (w.paneFocus.get(split.id) === pane.id) w.paneFocus.set(split.id, next)
    split.panes.itemIds = ids
    split.panes.focused = Math.max(0, ids.indexOf(kept === pane.id ? next : kept))
    if (keep) {
      placeLike(pane, split)
      if (pane.section === 'today') pane.pinnedUrl = null
      const siblings =
        split.section === 'favorites'
          ? favoritesFor(st, split.profileId)
          : st.items.filter((i) => i.spaceId === split.spaceId && i.section === split.section && i.windowKey === split.windowKey && (i.parentId ?? null) === (split.parentId ?? null)).sort((a, b) => a.order - b.order)
      const others = siblings.filter((i) => i.id !== pane.id)
      others.splice(others.indexOf(split) + 1, 0, pane)
      others.forEach((it, i) => (it.order = i))
    }
  })
  if (!keep) archiveItems(core, [pane], 'closed', undefined, seen)
  dissolveIfSingle(core, split)
  for (const w of core.windows) w.layout()
  core.scheduleBroadcast()
  return true
}

/** a split with one pane left turns back into that tab, in the split's place */
function dissolveIfSingle(core: Core, split: SplitItem): void {
  const s = core.store.state
  if (!s.items.includes(split) || split.panes.itemIds.length > 1) return
  const remaining = itemById(s, split.panes.itemIds[0])
  core.store.update((st) => {
    if (remaining) placeLike(remaining, split)
    if (!remaining) {
      // nothing left: keep the row as a plain tab of the split's last page
      split.kind = 'tab'
      delete (split as Item).panes
      return
    }
    st.items = st.items.filter((i) => i.id !== split.id)
  })
  if (!remaining) return
  for (const w of core.windows) {
    for (const [space, id] of w.lastActiveBySpace) if (id === split.id) w.lastActiveBySpace.set(space, remaining.id)
    if (w.activeItemId === split.id) w.activate(remaining.id, { focus: false })
  }
}

/** keep pane items consistent with their split; runs after every state change */
export function reconcileSplits(core: Core): void {
  const s = core.store.state
  let changed = false
  const singles: SplitItem[] = []
  let relayoutAll = false
  for (const split of s.items.filter(isSplit)) {
    const ids = split.panes.itemIds.filter((id) => {
      const it = itemById(s, id)
      return it && it.parentId === split.id && it.kind === 'tab' && it.blankWindow === split.blankWindow
    })
    for (const it of s.items) if (it.parentId === split.id && it.kind === 'tab' && it.blankWindow === split.blankWindow && !ids.includes(it.id) && ids.length < MAX_PANES) ids.push(it.id)
    if (ids.length !== split.panes.itemIds.length || ids.some((id, i) => id !== split.panes.itemIds[i])) {
      setPanes(split, ids)
      split.panes.ratios = normalizeRatios(ids.length)
      changed = true
    }
    if (split.panes.ratios.length !== ids.length) {
      split.panes.ratios = normalizeRatios(ids.length, split.panes.ratios)
      changed = true
    }
    for (const id of ids) {
      const pane = itemById(s, id)!
      if (pane.section !== split.section || pane.spaceId !== split.spaceId || pane.profileId !== split.profileId) {
        pane.section = split.section
        pane.spaceId = split.spaceId
        pane.profileId = split.profileId
        if (split.section !== 'today') pane.pinnedUrl = pane.pinnedUrl ?? pane.url
        else pane.pinnedUrl = null
        changed = true
      }
    }
    // a window whose focused pane left the split goes to the one kept with the split
    for (const w of core.windows) if (ids.length && w.paneFocus.has(split.id)) w.paneFocus.set(split.id, ids[focusedIndex(split, w)])
    const focused = itemById(s, ids[Math.max(0, Math.min(ids.length - 1, split.panes.focused ?? 0))])
    if (focused && (split.url !== focused.url || split.title !== focused.title || split.favicon !== focused.favicon)) {
      split.url = focused.url
      split.title = focused.title
      split.favicon = focused.favicon
      changed = true
    }
    if (ids.length < 2) singles.push(split)
  }
  if (changed) core.store.changed()
  for (const split of singles) dissolveIfSingle(core, split)
  // nothing stays inside a split or folder that is gone (or cannot hold it): back to its space's list
  if (rehomeOrphans(s).length) {
    core.store.changed()
    relayoutAll = true
  }
  // a split made from a Live Folder's page, or restored inside one, is no entry of it
  if (moveSplitsOut(s)) core.store.changed()
  // every window shows a valid item: a pane shows as its split, a missing item gives way to the space's next one
  for (const w of core.windows) {
    if (w.closed || !w.activeItemId) continue
    const item = itemById(s, w.activeItemId)
    const parent = parentSplit(s, item)
    if (parent) {
      // the tab in front became a pane: this window stays on it
      w.paneFocus.set(parent.id, item!.id)
      w.activate(parent.id, { focus: false })
    } else if (!item) {
      w.activeItemId = null
      w.activate(w.pickItemForSpace(w.space())?.id ?? null, { focus: false })
    }
  }
  // views of items that no longer exist (archived splits take their panes with them)
  const live = new Set(s.items.map((i) => i.id))
  for (const w of core.windows) for (const id of [...w.paneFocus.keys()]) if (!live.has(id)) w.paneFocus.delete(id)
  let relayout = changed || singles.length > 0 || relayoutAll
  for (const w of core.windows) {
    for (const id of [...w.tabs.views.keys()]) {
      if (!live.has(id)) {
        w.tabs.destroy(id)
        relayout = true
      }
    }
  }
  if (relayout) for (const w of core.windows) w.layout()
}

/** tab.close routing: Cmd+W in a split closes the focused pane; returns undefined to fall through. seen: what tab.close noted */
export function routeSplitClose(core: Core, w: SwyrWindow | undefined, p: Record<string, unknown>, seen: Seen): boolean | undefined {
  const s = core.store.state
  if (!w) return undefined
  const explicit = str(p.id) ?? str(p.itemId)
  const item = itemById(s, explicit ?? w.activeItemId)
  if (!item) return undefined
  if (!explicit && isSplit(item)) {
    const pane = itemById(s, focusedPaneId(w, item))
    return pane ? removePane(core, pane, false, seen) : undefined
  }
  if (parentSplit(s, item)) return removePane(core, item, false, seen)
  if (isSplit(item)) {
    // closing the whole split row unloads (favorite) or archives (pinned, today) every pane with it. What is archived
    // ends its pages itself, once it has their Back and Forward pages (archiveItems)
    if (item.section === 'favorites' && p.remove !== true) for (const id of item.panes.itemIds) core.destroyItemViews(id)
  }
  return undefined
}

function activeSplit(w: SwyrWindow | undefined): SplitItem | undefined {
  if (!w) return undefined
  const it = itemById(w.core.store.state, w.activeItemId)
  return isSplit(it) ? it : undefined
}

function setFocus(core: Core, w: SwyrWindow, split: SplitItem, index: number): boolean {
  const n = split.panes.itemIds.length
  if (!n) return false
  const i = ((index % n) + n) % n
  w.paneFocus.set(split.id, split.panes.itemIds[i])
  core.store.update(() => (split.panes.focused = i))
  if (w.activeItemId !== split.id) w.activate(split.id)
  else {
    w.layout()
    w.focusContent()
  }
  core.scheduleBroadcast()
  return true
}

/** pane number (1-based) or item id to a 0-based index */
function paneIndex(split: SplitItem, v: unknown): number {
  if (typeof v === 'string') return split.panes.itemIds.indexOf(v)
  const n = num(v)
  return n === undefined ? -1 : Math.round(n) - 1
}

export function registerSplitCommands(c: Commands): void {
  c.register('split.add', ({ core, w }, p) => {
    if (!w) return false
    return addAsking(core, w, { itemId: str(p.itemId) ?? str(p.id), url: str(p.url) })
  })

  c.register('split.remove', ({ core, w }, p) => {
    const s = core.store.state
    const explicit = str(p.itemId) ?? str(p.id)
    const split = activeSplit(w)
    const pane = explicit ? itemById(s, explicit) : split ? itemById(s, focusedPaneId(w, split)) : undefined
    if (!pane) return false
    if (p.keep === true) return removePane(core, pane, true)
    if (!parentSplit(s, pane)) return false
    // closed as tab.close closes it: the pane's page can ask to stay first
    return core.commands.run('tab.close', { id: pane.id }, w)
  })

  c.register('split.focus', ({ core, w }, p) => {
    if (!w) return false
    const s = core.store.state
    const itemId = str(p.itemId) ?? str(p.id)
    if (itemId) {
      const it = itemById(s, itemId)
      if (!it) return false
      if (!w.lists(it)) return core.commands.run('tab.activate', { id: it.id }, w)
      const parent = parentSplit(s, it)
      if (parent) return setFocus(core, w, parent, parent.panes.itemIds.indexOf(it.id))
      w.activate(it.id)
      return true
    }
    const split = activeSplit(w)
    if (!split) return false
    const delta = num(p.delta)
    if (delta !== undefined) return setFocus(core, w, split, focusedIndex(split, w) + Math.round(delta))
    const idx = paneIndex(split, p.pane)
    if (idx < 0 || idx >= split.panes.itemIds.length) return false
    return setFocus(core, w, split, idx)
  })
  c.register('split.focusNext', ({ core, w }) => core.commands.run('split.focus', { delta: 1 }, w))
  c.register('split.focusPrev', ({ core, w }) => core.commands.run('split.focus', { delta: -1 }, w))

  c.register('split.swap', ({ core, w }, p) => {
    const split = activeSplit(w)
    if (!split || !w) return false
    const a = paneIndex(split, p.from)
    const b = paneIndex(split, p.to)
    const n = split.panes.itemIds.length
    if (a < 0 || b < 0 || a >= n || b >= n || a === b) return false
    core.store.update(() => {
      const ids = split.panes.itemIds.slice()
      ;[ids[a], ids[b]] = [ids[b], ids[a]]
      const f = focusedIndex(split)
      split.panes.itemIds = ids
      split.panes.focused = f === a ? b : f === b ? a : f
    })
    layoutShowing(core, split.id)
    return split.panes.itemIds
  })

  c.register('split.setLayout', ({ core, w }, p) => {
    const split = activeSplit(w)
    if (!split || !w) return false
    const layout = p.layout === 'horizontal' || p.layout === 'vertical' ? p.layout : split.panes.layout === 'horizontal' ? 'vertical' : 'horizontal'
    core.store.update(() => (split.panes.layout = layout))
    layoutShowing(core, split.id)
    return layout
  })

  c.register('split.setRatios', ({ core, w }, p) => {
    const split = activeSplit(w)
    if (!split || !w) return false
    const n = split.panes.itemIds.length
    let ratios: number[] | undefined
    if (Array.isArray(p.ratios) && p.ratios.every((x) => typeof x === 'number')) ratios = normalizeRatios(n, p.ratios as number[])
    else {
      // divider drag from the shell: { divider, pos, layout }, pos in window coordinates across the panes of the layout
      // the window showed as the drag began. One from before the layout changed would be read on the other axis
      const divider = num(p.divider)
      const pos = num(p.pos)
      if (divider === undefined || pos === undefined || p.layout !== split.panes.layout) return false
      const [width, height] = w.win.getContentSize()
      const L = computeLayout({ width, height, sidebarVisible: w.sidebarVisible(), sidebarWidth: core.store.state.settings.sidebarWidth, panes: n, overlay: 'none', sidePanel: w.sidePanelWidth() })
      ratios = ratiosForDrag(L.paneArea, n, { layout: split.panes.layout, ratios: split.panes.ratios }, divider, pos)
    }
    core.store.update(() => (split.panes.ratios = ratios!))
    layoutShowing(core, split.id)
    return ratios
  })

  // payload { show } from a native drag; { show, x, y } (window coordinates) from a sidebar pointer drag also highlights the edge under the pointer.
  // With { itemId, baseId } as split.drop takes them, the zones show while a drop of that item would be taken, and also
  // for a tab over its own page, whose drop does nothing
  c.register('split.dropZones', ({ core, w }, p) => {
    if (!w) return false
    if (p.show === false) {
      if (w.overlayState?.kind === 'splitDrop') w.closeOverlay(false)
      return true
    }
    const x = num(p.x)
    const y = num(p.y)
    const o = w.overlayState
    const itemId = str(p.itemId)
    if (itemId) {
      const drop = dropping(core, w, itemId, str(p.baseId))
      const base = dropBase(core, w, itemId, str(p.baseId))
      const own = base?.id === itemId && base.kind === 'tab'
      if (drop ? drop.elsewhere : !own) {
        if (o?.kind === 'splitDrop') w.closeOverlay(false)
        return false
      }
    }
    if (o?.kind === 'splitDrop') {
      if (x !== undefined && y !== undefined) {
        const edge = edgeAt(w.contentRect(), x, y)
        if (edge !== (o.edge ?? null)) {
          o.edge = edge
          core.scheduleBroadcast()
        }
      }
      return true
    }
    if (!w.activeItemId || (o && o.kind !== 'toast')) return false
    w.openOverlay({ kind: 'splitDrop', edge: x !== undefined && y !== undefined ? edgeAt(w.contentRect(), x, y) : null, baseId: str(p.baseId) ?? null }, false)
    core.scheduleBroadcast()
    return true
  })

  // payload { itemId, edge } from the drop zones, or { itemId, x, y } (window coordinates) from a sidebar pointer drag
  // baseId: the item that was on screen before the press that started the drag (pressing a sidebar row activates it)
  c.register('split.drop', ({ core, w }, p) => {
    if (!w) return false
    const o = w.overlayState
    const baseId = str(p.baseId) ?? (o?.kind === 'splitDrop' ? (o.baseId ?? undefined) : undefined)
    if (o?.kind === 'splitDrop') w.closeOverlay(false)
    const itemId = str(p.itemId) ?? str(p.id)
    const x = num(p.x)
    const y = num(p.y)
    const edge = (str(p.edge) as Edge | undefined) ?? (x !== undefined && y !== undefined ? (edgeAt(w.contentRect(), x, y) ?? undefined) : undefined)
    if (!itemId || !edge || !['left', 'right', 'top', 'bottom'].includes(edge)) return false
    // a drop that is refused leaves the window on the tab it shows
    const drop = dropping(core, w, itemId, baseId)
    if (!drop) return false
    if (drop.elsewhere) {
      w.notice(openElsewhereNotice(drop.join.target!))
      return false
    }
    if (drop.join.active.id !== w.activeItemId) w.activate(drop.join.active.id, { focus: false })
    return addAsking(core, w, {
      itemId,
      position: edge === 'left' || edge === 'top' ? 'start' : 'end',
      layout: edge === 'left' || edge === 'right' ? 'horizontal' : 'vertical'
    })
  })
}

/** the drop edge under a point of the content area: the outer 20 % on each side, nothing in the middle or outside */
export function edgeAt(r: { x: number; y: number; width: number; height: number }, px: number, py: number): Edge | null {
  if (px < r.x || py < r.y || px > r.x + r.width || py > r.y + r.height) return null
  const x = (px - r.x) / Math.max(1, r.width)
  const y = (py - r.y) / Math.max(1, r.height)
  if (x < 0.2) return 'left'
  if (x > 0.8) return 'right'
  if (y < 0.2) return 'top'
  if (y > 0.8) return 'bottom'
  return null
}

/** helpers the window uses when activating: pane ids resolve to their split */
export function resolveActivation(core: Core, item: Item): { item: Item; focus?: number } {
  const parent = parentSplit(core.store.state, item)
  if (parent) return { item: parent, focus: parent.panes.itemIds.indexOf(item.id) }
  return { item }
}
