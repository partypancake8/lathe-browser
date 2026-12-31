// Sidebar item commands: moving, pinning, favorites, rename, pinned-URL reset, folders, archive, library, menus.
import { Menu, clipboard, type MenuItemConstructorOptions } from 'electron'
import type { ArchiveEntry, DialogKind, Item, MenuEntry, PersistedState, Section, Space } from '@shared/types'
import { SECTIONS, blankItems, isSection, childrenOf, descendantsOf, isContainer, isPrivateItem, isWithin, itemTitle, itemVisibleInSpace, nextOrder, siblingsOf, sortedSpaces, spaceById, spacesOn } from '@shared/ops'
import { resolveWithSettings, SIGN_IN_LEFT_OUT } from '@shared/url'
import { newId } from '../util/id'
import { splitTarget } from './split'
import { noteTypedVisit } from './pages'
import { allMayClose, openElsewhere, openElsewhereNotice, pagesIn, pagesOf } from './builtins'
import { actedIn } from '../dialogs/PageDialogs'
import type { Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { isCodeUrl } from '../security/urlPolicy'
import { dropWaitingReload, noteAddressWaiting, startLoad } from '../dialogs/PageDialogs'
import { httpsFirstLoadUrl, noteTyped } from '../network/HttpsFirst'
// a cycle (ipc.ts -> documents.ts -> builtins.ts -> this file): safe, runAsSender is only called when an entry is clicked
import { runAsSender } from '../ipc'
import { shownUrl } from '../views/spareMark'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/**
 * Navigating a tab whose first page has not committed yet would replace that page's history entry, so Back
 * could not return to it. Wait for the first commit (capped at 1.5 s) and then load.
 */
function loadAfterFirstCommit(wc: Electron.WebContents, url: string): void {
  // the new address wins over a reload still waiting for the first load (it would load the old one afresh meanwhile)
  dropWaitingReload(wc)
  const load = (): void => startLoad(wc, httpsFirstLoadUrl(wc, url))
  if (shownUrl(wc) !== '' || !wc.isLoading()) return load()
  let done = false
  noteAddressWaiting(wc, true)
  const go = (): void => {
    if (done) return
    done = true
    noteAddressWaiting(wc, false)
    clearTimeout(timer)
    wc.off('did-navigate', go)
    wc.off('did-fail-load', go)
    if (!wc.isDestroyed()) load()
  }
  const timer = setTimeout(go, 1500)
  wc.once('did-navigate', go)
  wc.once('did-fail-load', go)
}

/** payloads name the item `itemId` (round 2 contract) or `id` (round 1); both work, the active item is the fallback */
function itemIdOf(p: Record<string, unknown>): string | undefined {
  return str(p.itemId) ?? str(p.id)
}

function findItem(core: Core, p: Record<string, unknown>, w?: SwyrWindow): Item | undefined {
  const id = itemIdOf(p) ?? w?.activeItemId ?? undefined
  return core.store.state.items.find((i) => i.id === id)
}

function renumber(list: Item[]): void {
  list.forEach((it, i) => (it.order = i))
}

/**
 * windows whose active item is no longer visible in their space move on to another item; a blank window whose own
 * tab left its list (to a space, Pinned or Favorites: `leftBlank`) moves on to its next tab, or its empty state
 */
function settleWindows(core: Core, movedIds: Set<string>, reloadIds: Set<string>, leftBlank?: number): void {
  for (const id of reloadIds) core.destroyItemViews(id)
  for (const w of core.windows) {
    const id = w.activeItemId
    if (!id || !movedIds.has(id)) continue
    const item = core.store.state.items.find((i) => i.id === id)
    if (item && itemVisibleInSpace(item, w.space(), w.key) && !(w.blank && w.id === leftBlank)) {
      if (reloadIds.has(id)) w.activate(id, { focus: false })
      continue
    }
    w.activeItemId = null
    w.lastActiveBySpace.delete(w.activeSpaceId)
    const pick = w.pickItemForSpace(w.space())
    w.activate(pick?.id ?? null, { focus: false })
  }
  core.endStrays()
  for (const w of core.windows) w.layout()
  core.scheduleBroadcast()
}

export interface MoveTarget {
  section: Section
  spaceId?: string | null
  parentId?: string | null
  index?: number
}

/** the space a move puts an item in, or null when the move is refused */
function moveSpace(core: Core, w: SwyrWindow | undefined, item: Item, target: MoveTarget): Space | null {
  const s = core.store.state
  if (!SECTIONS.includes(target.section)) return null
  if ((item.kind === 'folder' || item.kind === 'liveFolder') && target.section !== 'pinned') return null
  const space = spaceById(s, target.spaceId ?? undefined) ?? spaceById(s, item.spaceId) ?? w?.space() ?? sortedSpaces(s)[0]
  // never across the private line: a private window's items stay in its space, regular items never go into one
  if (isPrivateItem(s, item) !== Boolean(space.incognito || s.profiles.some((x) => x.id === space.profileId && x.incognito))) return null
  if (w && !w.mayShow(space)) return null
  return space
}

/** the tabs a move to this space loads again in its profile: the item's own, its panes', a folder's */
function reloadedBy(core: Core, item: Item, space: Space): Item[] {
  return [item, ...descendantsOf(core.store.state, item.id)].filter((i) => i.kind === 'tab' && i.profileId !== space.profileId)
}

/**
 * the key of the window whose Today list a move puts an item in: a tab stays in the window it is in; one that comes from
 * Pinned or Favorites goes to the window it is moved in, or to another for one with no such list (Core.homeKey)
 */
const destination = (core: Core, w: SwyrWindow | undefined, item: Item, section: Section): string | undefined =>
  section !== 'today' || isPrivateItem(core.store.state, item) ? undefined : (item.windowKey ?? core.homeKey(w))

/**
 * whether a move takes the item out of the lists several windows have: a pinned tab or a favorite that becomes one
 * window's own tab, or a blank window's own tab that goes to another list of Today tabs
 */
function leavesLists(item: Item, target: MoveTarget, space: Space): boolean {
  if (target.section !== 'today' || space.incognito) return false
  return item.blankWindow !== undefined ? Boolean(target.parentId) || space.id !== item.spaceId : item.section !== 'today'
}

/**
 * move an item for the person: pages the move loads again in another profile are asked first, as when a whole space
 * changes profile, and a Stay leaves the item where it was (false). A shared tab that becomes one window's own is moved
 * by unshare
 */
async function moveAsking(core: Core, w: SwyrWindow | undefined, item: Item, target: MoveTarget): Promise<boolean> {
  const space = moveSpace(core, w, item, target)
  if (!space) return false
  const asked = reloadedBy(core, item, space)
  if (leavesLists(item, target, space) && !(item.blankWindow !== undefined && asked.length)) return unshare(core, w, item, target, space, asked)
  if (!asked.length) return moveItem(core, w, item, target)
  if (!(await allMayClose(core, asked))) return false
  // the item as it is now: the space may have gone meanwhile, or a tab that was not asked come into the folder
  const now = core.store.state.items.find((i) => i.id === item.id)
  if (!now || !core.store.state.spaces.includes(space)) return false
  if (reloadedBy(core, now, space).some((i) => !asked.some((a) => a.id === i.id))) return false
  // (pinned while the question was up, it may be open in another window by now)
  if (leavesLists(now, target, space) && openElsewhere(core, w, now)) {
    w?.notice(openElsewhereNotice(now))
    return false
  }
  return moveItem(core, w, now, { ...target, spaceId: space.id })
}

/** the notice in a window whose command came after another window had changed the tab */
const CHANGED_ELSEWHERE = 'This tab was changed in another window'
/** the notice for a page of the window of the command that a move would end after the person clicked or typed in it */
const RELOAD_FIRST = 'This page was used since it loaded. Reload it, then move the tab'

/** whether the tab is in another open window's own list by now (it was unpinned there first): `w` says so */
function takenElsewhere(core: Core, w: SwyrWindow | undefined, item: Item): boolean {
  if (!w || item.section !== 'today' || item.windowKey === undefined || w.lists(item) || !w.mayShowItem(item)) return false
  if (!core.regularWindows().some((x) => x.key === item.windowKey)) return false
  w.notice(CHANGED_ELSEWHERE)
  return true
}

/**
 * a move that takes the item out of several windows' lists (leavesLists). With a page of it loaded in another window it
 * stays where it is, and the window of the command says why; no page there is ended, asked or looked into. Decided and
 * done in one step. A blank window does not list the tab afterwards, so its own page of it ends: not one the person has
 * used since it loaded. reloads: the tabs loaded again in another profile; their pages in the window of the command are
 * asked first, as in any such move, and the decision is made after the answer
 */
async function unshare(core: Core, w: SwyrWindow | undefined, item: Item, target: MoveTarget, space: Space, reloads: Item[]): Promise<boolean> {
  const { section, blankWindow } = item
  const key = destination(core, w, item, target.section)
  const to = core.regularWindows().find((x) => x.key === key)
  const here = w ?? to
  const refuse = (why: string): false => {
    here?.notice(why)
    return false
  }
  if (openElsewhere(core, here, item)) return refuse(openElsewhereNotice(item))
  if (reloads.length && here && !(await allMayClose(core, reloads, here))) return false
  const s = core.store.state
  const now = s.items.find((i) => i.id === item.id && i.section === section && i.blankWindow === blankWindow)
  // (what the answer was for: the same tabs, in a space that is still there)
  if (!now || !s.spaces.includes(space) || reloadedBy(core, now, space).some((i) => !reloads.some((r) => r.id === i.id))) return refuse(CHANGED_ELSEWHERE)
  if (openElsewhere(core, here, now)) return refuse(openElsewhereNotice(now))
  if (!reloads.length && here && here !== to && pagesIn([here], now).some(actedIn)) return refuse(RELOAD_FIRST)
  // what other windows keep of the tab without a page (its history) goes
  for (const x of core.windows) if (x !== here && x !== to) for (const id of pagesOf(now)) x.tabs.destroy(id)
  const gone = to && !core.regularWindows().includes(to)
  return moveItem(core, w, now, { ...target, spaceId: space.id }, gone ? destination(core, w, now, target.section) : key)
}

/**
 * Move an item to a section, folder, position and space.
 * pinned: pinnedUrl defaults to the current url. today: pinnedUrl and parentId cleared.
 * favorites: spaceId null, profileId from the space, pinnedUrl kept or set. key: the window whose Today
 * list it goes to (destination).
 */
function moveItem(core: Core, w: SwyrWindow | undefined, item: Item, target: MoveTarget, key = destination(core, w, item, target.section)): boolean {
  const s = core.store.state
  const section = target.section
  const space = moveSpace(core, w, item, target)
  if (!space) return false
  let parentId: string | null = null
  if (section === 'pinned' && target.parentId) {
    const parent = s.items.find((i) => i.id === target.parentId)
    const valid = parent && parent.kind === 'folder' && parent.spaceId === space.id && !(item.kind === 'folder' && isWithin(s, parent.id, item.id))
    parentId = valid ? parent.id : null
  }
  const moved = new Set([item.id])
  const reload = new Set<string>()
  const oldProfile = item.profileId
  const oldSpaceId = item.spaceId
  const wasBlank = item.blankWindow
  const leavesBlank = w?.blank && wasBlank === undefined && w.activeItemId === item.id ? w : undefined
  core.store.update((st: PersistedState) => {
    item.section = section
    item.parentId = parentId
    item.profileId = space.profileId
    item.spaceId = section === 'favorites' ? null : space.id
    if (item.kind === 'tab') {
      if (section === 'today') item.pinnedUrl = null
      else item.pinnedUrl = item.pinnedUrl ?? item.url
    }
    if (oldProfile !== space.profileId && item.kind === 'tab') reload.add(item.id)
    // a blank window has no Pinned or Favorites: a tab of its own moved there joins the space for good (it was shown
    // in the regular Favorites and then lost with its window). Only a move inside its own list (Today, no folder, the
    // same space) keeps it the window's: one moved to another space joins that space's Today, listed there, and
    // stays when the blank window closes
    const keepBlank = section === 'today' && !parentId && space.id === oldSpaceId ? item.blankWindow : undefined
    if (keepBlank === undefined) delete item.blankWindow
    if (key && keepBlank === undefined) item.windowKey = key
    else delete item.windowKey
    if (item.kind === 'split') {
      // split panes mirror their split's section, space and profile
      for (const pane of childrenOf(st, item.id)) {
        moved.add(pane.id)
        if (pane.profileId !== space.profileId && pane.kind === 'tab') {
          reload.add(pane.id)
          reload.add(item.id)
        }
        pane.section = section
        pane.spaceId = item.spaceId
        pane.profileId = space.profileId
        if (keepBlank === undefined) delete pane.blankWindow
        if (pane.kind === 'tab') pane.pinnedUrl = section === 'today' ? null : (pane.pinnedUrl ?? pane.url)
      }
    }
    if (item.kind === 'folder' || item.kind === 'liveFolder') {
      // every child (and grandchild, split panes included) goes with its folder; order and parent links are kept
      for (const d of descendantsOf(st, item.id)) {
        moved.add(d.id)
        if (d.profileId !== space.profileId && d.kind === 'tab') reload.add(d.id)
        d.spaceId = space.id
        d.profileId = space.profileId
        d.section = 'pinned'
      }
    }
    // (a blank window's own tab is placed among that window's tabs, the positions its sidebar counts in)
    const others = siblingsOf(st, { section, spaceId: item.spaceId, profileId: item.profileId, parentId, blankWindow: item.blankWindow, windowKey: item.windowKey }).filter((i) => i.id !== item.id)
    const index = Math.max(0, Math.min(others.length, Math.round(target.index ?? others.length)))
    others.splice(index, 0, item)
    renumber(others)
  })
  settleWindows(core, moved, reload, wasBlank !== undefined && item.blankWindow === undefined ? wasBlank : undefined)
  // a pinned tab or a favorite a blank window shows, unpinned there, is a regular window's tab now: it goes on there
  if (leavesBlank && !leavesBlank.lists(item)) void core.commands.run('tab.activate', { id: item.id }, leavesBlank)
  return true
}

function folderIn(core: Core, id: string | undefined, spaceId: string): Item | undefined {
  const f = core.store.state.items.find((i) => i.id === id)
  return f && f.kind === 'folder' && f.spaceId === spaceId ? f : undefined
}

function startRename(core: Core, w: SwyrWindow, item: Item): void {
  if (item.section === 'favorites') {
    w.openOverlay({ kind: 'dialog', dialog: 'rename', itemId: item.id })
    return
  }
  if (!core.store.state.settings.sidebarVisible) core.store.update((s) => (s.settings.sidebarVisible = true))
  // reveal the row: open every collapsed folder above it
  let pid = item.parentId
  const s = core.store.state
  const opened: Item[] = []
  for (let guard = 0; pid && guard < 32; guard++) {
    const parent = s.items.find((i) => i.id === pid)
    if (!parent) break
    if (parent.collapsed) opened.push(parent)
    pid = parent.parentId
  }
  if (opened.length) core.store.update(() => opened.forEach((f) => (f.collapsed = false)))
  w.renamingItemId = item.id
  w.layout()
  if (!w.shell.webContents.isDestroyed()) w.shell.webContents.focus()
}

function rename(core: Core, w: SwyrWindow | undefined, item: Item, p: Record<string, unknown>): boolean {
  if (typeof p.title === 'string') {
    const title = p.title.trim()
    const shown = w?.asShown(item) ?? item
    // a name the same as the one shown changes nothing (no write): a tab keeps following its page title. The page's
    // own title, or an emptied field, takes a custom name away
    const folderTitle = title || item.title || 'New Folder'
    const custom = !title || title === (shown.title ?? '').trim() || (!item.customTitle && title === itemTitle(shown).trim()) ? null : title
    const same = item.kind === 'folder' ? folderTitle === item.title : custom === (item.customTitle ?? null)
    if (!same)
      core.store.update(() => {
        if (item.kind === 'folder') item.title = folderTitle
        else item.customTitle = custom
      })
    if (w && w.renamingItemId === item.id) w.renamingItemId = null
  } else if (p.cancel === true) {
    if (w) w.renamingItemId = null
  } else if (w) {
    startRename(core, w, item)
  }
  core.scheduleBroadcast()
  return true
}

function buildMenu(core: Core, w: SwyrWindow, entries: MenuEntry[]): MenuItemConstructorOptions[] {
  return entries.slice(0, 64).map((e): MenuItemConstructorOptions => {
    if (e.type === 'separator') return { type: 'separator' }
    const opt: MenuItemConstructorOptions = { label: String(e.label ?? ''), enabled: e.enabled !== false }
    if (e.type === 'checkbox') {
      opt.type = 'checkbox'
      opt.checked = Boolean(e.checked)
    }
    if (Array.isArray(e.submenu)) opt.submenu = buildMenu(core, w, e.submenu)
    else if (typeof e.command === 'string' && e.command !== 'menu.popup') {
      const command = e.command
      opt.click = () => void runMenuEntry(core, w, command, e.payload).catch((err) => console.error('[swyr]', command, err))
    }
    return opt
  })
}

/**
 * a chosen entry of a menu a renderer built runs as that renderer asking for it over IPC (swyr's shell or overlay,
 * the only callers of menu.popup): the same checks of the name, the main-only commands and the payload
 */
function runMenuEntry(core: Core, w: SwyrWindow, command: string, payload: unknown): Promise<unknown> {
  const wc = w.shell.webContents
  return runAsSender(core, { role: 'shell', wc, url: wc.isDestroyed() ? '' : wc.getURL(), w }, command, payload)
}

function openPage(core: Core, w: SwyrWindow, base: string, url: string): Promise<unknown> | unknown {
  const s = core.store.state
  const space = w.space()
  const match = (i: Item): boolean => i.kind === 'tab' && w.lists(i) && w.asShown(i).url.startsWith(base)
  const existing = s.items.find((i) => match(i) && i.spaceId === space.id) ?? s.items.find((i) => match(i) && i.section !== 'favorites')
  if (existing) {
    if (w.asShown(existing).url !== url && url !== base) return core.commands.run('tab.navigate', { itemId: existing.id, url }, w).then(() => existing.id)
    w.activate(existing.id)
    return existing.id
  }
  return core.commands.run('tab.new', { url }, w)
}

/** menus a test run would have shown (test runs never pop one up), newest last */
export const testMenuLog: string[][] = []
/** test runs: the last menu built, never shown, so an entry can be chosen by its label */
let testLastMenu: Electron.Menu | null = null

/** how many ids of deleted folders a space keeps for the next import (Space.removedFolders) */
const MAX_REMOVED_FOLDERS = 2000
const LIBRARY_SECTIONS = new Set(['archive', 'bookmarks', 'spaces', 'downloads', 'notes', 'canvases', 'styles', 'media'])
const DIALOGS = new Set<DialogKind>(['rename', 'confirmDeleteSpace', 'confirmClearArchive'])

export function registerItemCommands(c: Commands): void {
  // ----- moving between sections, folders and spaces
  c.register('tab.move', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item) return false
    const section = isSection(p.section) ? p.section : item.section
    if (section === 'today' && takenElsewhere(core, w, item)) return false
    const parentId = p.parentId === null ? null : str(p.parentId)
    return moveAsking(core, w, item, { section, spaceId: str(p.spaceId), parentId, index: num(p.index) })
  })

  c.register('tab.pin', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item) return false
    if (item.section === 'pinned') return true
    return moveAsking(core, w, item, { section: 'pinned', spaceId: item.spaceId ?? w?.activeSpaceId, index: num(p.index) })
  })

  c.register('tab.unpin', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item || item.kind === 'folder') return false
    if (item.section === 'today') return !takenElsewhere(core, w, item)
    return moveAsking(core, w, item, { section: 'today', spaceId: item.spaceId ?? w?.activeSpaceId, index: num(p.index) })
  })

  c.register('tab.togglePin', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item) return false
    return core.commands.run(item.section === 'today' ? 'tab.pin' : 'tab.unpin', { itemId: item.id }, w)
  })

  c.register('tab.favorite', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item || item.kind === 'folder') return false
    if (item.section === 'favorites') {
      // already a favorite: only an explicit toggle removes it
      if (p.toggle === true) return moveAsking(core, w, item, { section: 'today', spaceId: w?.activeSpaceId })
      if (num(p.index) !== undefined) return moveAsking(core, w, item, { section: 'favorites', index: num(p.index) })
      return true
    }
    return moveAsking(core, w, item, { section: 'favorites', spaceId: item.spaceId ?? w?.activeSpaceId, index: num(p.index) })
  })

  c.register('tab.unfavorite', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item || item.section !== 'favorites') {
      if (item) takenElsewhere(core, w, item)
      return false
    }
    return moveAsking(core, w, item, { section: str(p.section) === 'pinned' ? 'pinned' : 'today', spaceId: str(p.spaceId) ?? w?.activeSpaceId, index: num(p.index) })
  })

  // ----- rename and pinned url
  c.register('tab.rename', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item) return false
    return rename(core, w, item, p)
  })

  c.register('tab.resetToPinnedUrl', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item?.pinnedUrl || !w) return false
    return core.commands.run('tab.navigate', { itemId: item.id, url: item.pinnedUrl }, w)
  })

  c.register('tab.navigate', ({ core, w }, p) => {
    if (!w) return false
    const input = str(p.url) ?? str(p.input)
    // round 8: javascript: and vbscript: never load into a tab (they would run in the page that is showing)
    if (!input || isCodeUrl(input)) return false
    const found = resolveWithSettings(input, core.store.state.settings)
    if (found.kind === 'held') {
      w.notice(found.label)
      return false
    }
    const { url } = found
    if (isCodeUrl(url)) return false
    // an address typed with no scheme falls back to http when HTTPS fails (network/HttpsFirst.ts)
    noteTyped(typeof p.typed === 'string' ? p.typed : (found.typed ?? input), url)
    const typed = p.picked === true || typeof p.typed === 'string' || (!str(p.url) && found.kind === 'url')
    // (the command bar sends the address without them, and says so)
    const signInLeftOut = found.signIn === 'leftOut' || p.signInLeftOut === true
    const item = splitTarget(core, w, findItem(core, p, w))
    if (!item || item.kind === 'folder') {
      if (typed) noteTypedVisit(core, w.space().profileId, url)
      return core.commands.run('tab.new', { url, signInLeftOut }, w)
    }
    // a tab in another window's own list goes there in that window, as Switch shows it there
    const home = core.homeOf(item, w)
    const at = home ?? w
    if (!home && !w.lists(item)) return false
    if (typed) noteTypedVisit(core, item.profileId, url)
    core.speaksFor(at, item)
    at.tabs.sentTo(item.id, url)
    core.store.update(() => (item.url = url))
    const view = at.tabs.get(item.id)
    if (view) loadAfterFirstCommit(view.webContents, url)
    if (signInLeftOut) w.notice(SIGN_IN_LEFT_OUT)
    if (home) return core.commands.run('tab.activate', { id: item.id }, w)
    if (w.activeItemId !== item.id) w.activate(item.id)
    else w.focusContent()
    return true
  })

  c.register('item.copyUrl', ({ core, w }, p) => {
    const item = findItem(core, p, w)
    if (!item || item.kind === 'folder') return false
    const url = w?.asShown(item).url ?? item.url
    clipboard.writeText(url)
    w?.toast('Copied URL')
    return url
  })

  // ----- folders
  c.register('folder.new', async ({ core, w }, p) => {
    const s = core.store.state
    const space = w ? w.spaceFor(str(p.spaceId)) : (spaceById(s, str(p.spaceId)) ?? sortedSpaces(s)[0])
    const parent = folderIn(core, str(p.parentId), space.id)
    const now = Date.now()
    const siblings = parent ? childrenOf(s, parent.id) : siblingsOf(s, { section: 'pinned', spaceId: space.id, profileId: space.profileId, parentId: null })
    const folder: Item = {
      id: newId('folder'),
      spaceId: space.id,
      profileId: space.profileId,
      parentId: parent?.id ?? null,
      section: 'pinned',
      kind: 'folder',
      order: nextOrder(siblings),
      customTitle: null,
      pinnedUrl: null,
      url: '',
      title: (str(p.name) ?? str(p.title) ?? 'New Folder').trim() || 'New Folder',
      favicon: null,
      collapsed: false,
      createdAt: now,
      lastActiveAt: now
    }
    core.store.update((st) => {
      st.items.push(folder)
      if (parent) parent.collapsed = false
    })
    // the name field takes the focus before a page can be asked, not after the answer
    if (p.rename === true && w) startRename(core, w, folder)
    if (Array.isArray(p.itemIds)) {
      for (const id of p.itemIds) {
        const it = core.store.state.items.find((i) => i.id === id)
        if (it && it.id !== folder.id) await moveAsking(core, w, it, { section: 'pinned', spaceId: space.id, parentId: folder.id })
      }
    }
    core.scheduleBroadcast()
    return folder.id
  })

  c.register('folder.rename', ({ core, w }, p) => {
    const item = findItem(core, p, undefined)
    if (!item || item.kind !== 'folder') return false
    return rename(core, w, item, p)
  })

  c.register('folder.toggle', ({ core }, p) => {
    const item = findItem(core, p, undefined)
    if (!item || item.kind !== 'folder') return false
    const next = typeof p.collapsed === 'boolean' ? p.collapsed : !item.collapsed
    core.store.update(() => (item.collapsed = next))
    return next
  })

  c.register('folder.delete', ({ core }, p) => {
    const folder = findItem(core, p, undefined)
    if (!folder || folder.kind !== 'folder') return false
    core.store.update((st) => {
      const kids = childrenOf(st, folder.id)
      const where = { section: 'pinned' as const, spaceId: folder.spaceId, profileId: folder.profileId, parentId: folder.parentId }
      const siblings = siblingsOf(st, where)
      const at = siblings.findIndex((i) => i.id === folder.id)
      const rest = siblings.filter((i) => i.id !== folder.id)
      for (const k of kids) k.parentId = folder.parentId
      rest.splice(at < 0 ? rest.length : at, 0, ...kids)
      renumber(rest)
      st.items = st.items.filter((i) => i.id !== folder.id)
      // noted on each space of the profile: the space the folder was in may be deleted before the next import
      const { importId } = folder
      if (!importId) return
      for (const space of st.spaces) {
        if (space.incognito || space.profileId !== folder.profileId) continue
        space.removedFolders = [...(space.removedFolders ?? []).filter((x) => x !== importId), importId].slice(-MAX_REMOVED_FOLDERS)
      }
    })
    return true
  })

  // ----- archive
  c.register('archive.restore', ({ core, w }, p) => {
    if (!w) return false
    const s = core.store.state
    const id = str(p.entryId) ?? str(p.id) ?? str(p.itemId)
    // a private window restores only its own closed tabs; any other window those of the profile it shows
    const archive = s.archive.filter((a) => w.offersClosed(a.item))
    const entry = id
      ? (archive.find((a) => a.id === id) ?? archive.find((a) => a.item.id === id))
      : [...archive].sort((a, b) => b.archivedAt - a.archivedAt)[0]
    if (!entry) return false
    const snap = entry.item
    // a folder or Live Folder comes back to Pinned (it is never in Today) and is not selected; anything else to Today
    const isFolder = isContainer(snap)
    // a blank window takes back a tab or split as one of its own; a folder goes to the space under it (a blank window
    // has no Pinned list), and every other window takes it into its space unmarked, so it is listed where it lands
    const blank = w.blank && !isFolder ? w.id : undefined
    // back into its own space when this window may show it, else into this window's space (never across the private
    // line, nor into a space that went to another profile meanwhile)
    const own = w.blank ? w.space() : w.spaceFor(snap.spaceId)
    const space = own.profileId === snap.profileId ? own : w.space()
    const section: Section = isFolder ? 'pinned' : 'today'
    const windowKey = blank === undefined && !isFolder ? core.homeKey(w) : undefined
    const siblings = blank !== undefined ? blankItems(s, blank) : siblingsOf(s, { section, spaceId: space.id, profileId: space.profileId, parentId: null, windowKey })
    const now = Date.now()
    const used = new Set<string>()
    const freshId = (x: string, kind: Item['kind']): string => {
      const id = s.items.some((i) => i.id === x) || used.has(x) ? newId(kind === 'folder' ? 'folder' : kind === 'liveFolder' ? 'live' : kind === 'split' ? 'split' : kind === 'tab' ? 'tab' : kind) : x
      used.add(id)
      return id
    }
    const mark = (it: Item): Item => {
      if (blank === undefined) delete it.blankWindow
      else it.blankWindow = blank
      if (windowKey === undefined) delete it.windowKey
      else it.windowKey = windowKey
      return it
    }
    const item: Item = mark({
      ...snap,
      id: freshId(snap.id, snap.kind),
      section,
      parentId: null,
      spaceId: space.id,
      profileId: space.profileId,
      pinnedUrl: isFolder ? (snap.pinnedUrl ?? null) : null,
      order: nextOrder(siblings),
      lastActiveAt: now
    })
    if (item.kind === 'tab' && !item.url) item.url = 'swyr://newtab'
    // an archived split brings its panes back, same order, layout and ratios
    const panes: Item[] = []
    // the archived tab each one comes from
    const from = new Map<Item, Item | undefined>([[item, snap]])
    if (snap.kind === 'split' && snap.panes) {
      const kids = entry.children ?? []
      const ids: string[] = []
      kids.forEach((k, i) => {
        const pane: Item = mark({
          ...k,
          id: freshId(k.id, 'tab'),
          parentId: item.id,
          section,
          spaceId: space.id,
          profileId: space.profileId,
          pinnedUrl: null,
          order: i,
          lastActiveAt: now
        })
        if (!pane.url) pane.url = 'swyr://newtab'
        panes.push(pane)
        from.set(pane, k)
        ids.push(pane.id)
      })
      if (ids.length >= 2) {
        const ratios = snap.panes.ratios.length === ids.length ? [...snap.panes.ratios] : ids.map(() => 1 / ids.length)
        item.panes = { ...snap.panes, itemIds: ids, ratios, focused: Math.min(snap.panes.focused ?? 0, ids.length - 1) }
      } else {
        // fewer than two panes survived: restore the one page as a plain tab
        const only = panes[0]
        item.kind = 'tab'
        delete item.panes
        item.url = only?.url || item.url || 'swyr://newtab'
        item.title = only?.title ?? item.title
        from.set(item, kids[0])
        panes.length = 0
      }
    } else if (isFolder) {
      // a folder or Live Folder brings back everything that was inside it (tabs, inner folders, splits and their
      // panes, a Live Folder's pages), in place, under new ids where the old ones are taken
      const kids = entry.children ?? []
      const ids = new Map<string, string>([[snap.id, item.id]])
      for (const k of kids) ids.set(k.id, freshId(k.id, k.kind))
      for (const k of kids) {
        const child: Item = mark({
          ...k,
          id: ids.get(k.id) ?? k.id,
          parentId: (k.parentId && ids.get(k.parentId)) || item.id,
          section,
          spaceId: space.id,
          profileId: space.profileId,
          pinnedUrl: k.kind === 'tab' ? (k.pinnedUrl ?? k.url) : (k.pinnedUrl ?? null)
        })
        if (child.kind === 'tab' && !child.url) child.url = 'swyr://newtab'
        if (child.panes) child.panes = { ...child.panes, itemIds: child.panes.itemIds.map((x) => ids.get(x) ?? x), ratios: [...child.panes.ratios] }
        panes.push(child)
        from.set(child, k)
      }
    }
    // with the Back and Forward pages it had, unless it comes back in another profile (a tab moved there has none either)
    const pages = [item, ...panes].flatMap((it) => {
      const was = from.get(it)
      const history = was?.profileId === it.profileId ? core.store.closedHistory(was.id) : undefined
      return history ? [{ it, history }] : []
    })
    core.store.update((st) => {
      st.archive = st.archive.filter((a) => a.id !== entry.id)
      // a tab closed a moment ago (Cmd+W, then Cmd+Shift+T) goes back to the place it was closed from
      if (entry.reason === 'closed' && !isFolder && snap.section === 'today' && !snap.parentId && snap.spaceId === space.id && snap.blankWindow === blank && snap.windowKey === windowKey) {
        const list = (blank !== undefined ? blankItems(st, blank) : siblingsOf(st, { section, spaceId: space.id, profileId: space.profileId, parentId: null, windowKey })).sort((a, b) => a.order - b.order)
        list.splice(list.filter((i) => i.order < snap.order).length, 0, item)
        renumber(list)
      }
      st.items.push(item, ...panes)
    })
    for (const { it, history } of pages) w.tabs.reopenWith(it, history)
    if (space.id !== w.activeSpaceId) w.switchSpace(space.id)
    if (!isFolder && p.activate !== false) w.activate(item.id)
    else core.scheduleBroadcast()
    return item.id
  })

  // delete and clear touch only the entries the window offers (the rule archive.restore applies): a private window its
  // own closed tabs, any other window those of the profile it shows
  c.register('archive.delete', ({ core, w }, p) => {
    const id = str(p.id)
    if (!id || !core.store.state.archive.some((a) => a.id === id && (!w || w.offersClosed(a.item)))) return false
    core.store.update((st) => (st.archive = st.archive.filter((a) => a.id !== id)))
    return true
  })

  c.register('archive.clear', ({ core, w }) => {
    const mine = (a: ArchiveEntry): boolean => !w || w.offersClosed(a.item)
    const n = core.store.state.archive.filter(mine).length
    core.store.update((st) => (st.archive = st.archive.filter((a) => !mine(a))))
    return n
  })

  // ----- library
  c.register('library.open', ({ core, w }, p) => {
    if (!w) return undefined
    const asked = str(p.section)
    const section = asked === 'spaces' && !spacesOn(core.store.state) ? undefined : asked
    const url = section && LIBRARY_SECTIONS.has(section) ? `swyr://library/#${section}` : 'swyr://library/'
    return openPage(core, w, 'swyr://library', url)
  })

  // ----- dialogs and native menus built by the renderer
  c.register('dialog.open', ({ core, w }, p) => {
    const dialog = str(p.dialog) as DialogKind | undefined
    if (!w || !dialog || !DIALOGS.has(dialog) || (dialog === 'confirmDeleteSpace' && !spacesOn(core.store.state))) return false
    w.openOverlay({ kind: 'dialog', dialog, itemId: str(p.itemId), spaceId: str(p.spaceId) })
    return true
  })

  c.register('menu.popup', ({ core, w }, p) => {
    if (!w || !Array.isArray(p.entries)) return false
    const entries = p.entries as MenuEntry[]
    if (core.test) {
      const labels = entries.map((e) => e.label ?? '-')
      testMenuLog.push(labels)
      testLastMenu = Menu.buildFromTemplate(buildMenu(core, w, entries))
      return labels
    }
    const x = num(p.x)
    const y = num(p.y)
    Menu.buildFromTemplate(buildMenu(core, w, entries)).popup({ window: w.win, ...(x !== undefined && y !== undefined ? { x: Math.round(x), y: Math.round(y) } : {}) })
    return true
  })
  // test runs: choose an entry of the last menu.popup menu by its label, as a click on it would
  c.register('menu.clickLast', ({ core }, p) => {
    if (!core.test || !testLastMenu || typeof p.label !== 'string') return false
    const entry = testLastMenu.items.find((m) => m.label === p.label)
    if (!entry || !entry.enabled) return false
    entry.click()
    return true
  })
}
