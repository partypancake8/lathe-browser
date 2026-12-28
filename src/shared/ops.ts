// Pure helpers over the persisted state, used by main and renderers.
import type { Item, PersistedState, Section, Space } from './types'

export const byOrder = (a: Item, b: Item): number => a.order - b.order

/** the sidebar sections an item may be in */
export const SECTIONS: readonly Section[] = ['favorites', 'pinned', 'today']

export function isSection(v: unknown): v is Section {
  return typeof v === 'string' && (SECTIONS as readonly string[]).includes(v)
}

/**
 * the section an item of unknown section goes back to: Today, the default for a new tab, or Pinned for a folder or
 * Live Folder (they are never in Today); an item inside a parent takes its parent's section
 */
export function defaultSectionFor(item: Pick<Item, 'kind'>, parent?: Pick<Item, 'section'>): Section {
  if (parent && isSection(parent.section)) return parent.section
  return item.kind === 'folder' || item.kind === 'liveFolder' ? 'pinned' : 'today'
}

/**
 * load-time repair: every item whose section is not one of the real ones goes to its default section (above), at the
 * end of that list, so it is listed again. Returns the ids moved.
 */
export function repairSections(s: PersistedState): string[] {
  const moved: string[] = []
  const byId = new Map(s.items.map((i) => [i.id, i]))
  for (const it of s.items) {
    if (isSection(it.section)) continue
    const parent = it.parentId ? byId.get(it.parentId) : undefined
    it.section = defaultSectionFor(it, parent)
    if (it.section === 'favorites') it.spaceId = null
    if (it.section === 'today' && it.kind === 'tab') it.pinnedUrl = null
    if (!parent) {
      it.parentId = null
      const siblings = s.items.filter((x) => x !== it && !x.parentId && x.section === it.section && x.spaceId === it.spaceId && isSection(x.section))
      it.order = nextOrder(siblings)
    }
    moved.push(it.id)
  }
  return moved
}

export function spaceById(s: PersistedState, id: string | null | undefined): Space | undefined {
  return s.spaces.find((x) => x.id === id)
}

export function sortedSpaces(s: PersistedState): Space[] {
  return [...s.spaces].sort((a, b) => a.order - b.order)
}

/** whether spaces are offered at all (Settings.spacesEnabled) */
export function spacesOn(s: PersistedState): boolean {
  return s.settings?.spacesEnabled === true
}

/** the regular spaces that hold an item, or had one that is in the archive (a favorite belongs to a profile, a blank window's tab to its window) */
export function usedSpaces(s: PersistedState): Space[] {
  const held = new Set(s.items.filter((i) => i.blankWindow === undefined).map((i) => i.spaceId))
  for (const a of s.archive) held.add(a.item.spaceId)
  return regularSpaces(s).filter((x) => held.has(x.id))
}

/** with spaces off, the space the windows show: the one with items, else the one asked for, else the first */
export function onlySpace(s: PersistedState, asked?: string | null): Space | undefined {
  const all = regularSpaces(s)
  return usedSpaces(s)[0] ?? all.find((x) => x.id === asked) ?? all[0]
}

/**
 * spaces are off only while there is one profile (private windows' aside) and at most one space in use: anything more
 * turns them on, and they stay on. Store.ts asks at load and after every change
 */
export function settleSpaces(s: PersistedState): void {
  if (spacesOn(s)) return
  if (s.profiles.filter((p) => !p.incognito).length > 1 || usedSpaces(s).length > 1) s.settings.spacesEnabled = true
}

/**
 * the spaces one window lists (space switcher, Ctrl+1..9, next/prev, move-to-space menus):
 * a private window lists only its own space, and private spaces never show in any other window. With spaces off it is
 * the one the window shows
 */
export function windowSpaces(s: PersistedState, activeSpaceId: string | null | undefined): Space[] {
  const active = spaceById(s, activeSpaceId)
  if (active?.incognito) return [active]
  if (!spacesOn(s)) return active ? [active] : []
  return sortedSpaces(s).filter((x) => !x.incognito)
}

/** spaces outside any private window: targets for menus and pickers that are not tied to a window */
export function regularSpaces(s: PersistedState): Space[] {
  return sortedSpaces(s).filter((x) => !x.incognito)
}

/** whether an item belongs to a private window: its profile or its space is private */
export function isPrivateItem(s: PersistedState, item: Item): boolean {
  if (s.profiles.some((p) => p.id === item.profileId && p.incognito)) return true
  return Boolean(item.spaceId && s.spaces.some((x) => x.id === item.spaceId && x.incognito))
}

/**
 * whether a window may show an item: a private window only its own space's items (and nothing of another profile),
 * any other window nothing private
 */
export function windowMayShowItem(s: PersistedState, win: { incognito?: boolean; activeSpaceId: string | null }, item: Item): boolean {
  if (!win.incognito) return !isPrivateItem(s, item)
  const own = spaceById(s, win.activeSpaceId)
  if (!own?.incognito) return false
  return item.profileId === own.profileId && (item.spaceId === null || item.spaceId === own.id)
}

/**
 * whether an item is one of a window's own: one windowMayShowItem allows that is not in another window's own list. A
 * pinned tab or a favorite is in none: each window has its own page of it
 */
export function windowListsItem(s: PersistedState, win: { id: number; incognito?: boolean; activeSpaceId: string | null; windowKey?: string }, item: Item): boolean {
  if (!windowMayShowItem(s, win, item)) return false
  if (item.blankWindow !== undefined) return item.blankWindow === win.id
  return item.windowKey === undefined || item.windowKey === win.windowKey
}

export function favoritesFor(s: PersistedState, profileId: string): Item[] {
  return s.items.filter((i) => i.section === 'favorites' && i.profileId === profileId && !i.parentId).sort(byOrder)
}

/** a space's Pinned list (the same in every window), or one window's Today list in it (windowKey: that window's) */
export function sectionItems(s: PersistedState, spaceId: string, section: Exclude<Section, 'favorites'>, windowKey: string | undefined): Item[] {
  return s.items.filter((i) => i.spaceId === spaceId && i.section === section && !i.parentId && i.blankWindow === undefined && (section !== 'today' || i.windowKey === windowKey)).sort(byOrder)
}

/** round 5: the Today tabs a blank window owns */
export function blankItems(s: PersistedState, windowId: number): Item[] {
  return s.items.filter((i) => i.blankWindow === windowId && !i.parentId).sort(byOrder)
}

export function childrenOf(s: PersistedState, parentId: string): Item[] {
  return s.items.filter((i) => i.parentId === parentId).sort(byOrder)
}

/** depth-first flatten, skipping children of collapsed folders when visibleOnly */
export function flatten(s: PersistedState, roots: Item[], visibleOnly: boolean): Item[] {
  const out: Item[] = []
  const walk = (list: Item[]): void => {
    for (const it of list) {
      out.push(it)
      if (isContainer(it) && !(visibleOnly && it.collapsed)) walk(childrenOf(s, it.id))
    }
  }
  walk(roots)
  return out
}

/** round 3b: folders and Live Folders hold tabs but are not tabs themselves */
export function isContainer(item: Item): boolean {
  return item.kind === 'folder' || item.kind === 'liveFolder'
}

/** every activatable item in sidebar order: favorites, pinned, today */
export function sidebarOrder(s: PersistedState, space: Space, windowKey: string | undefined, visibleOnly = true): Item[] {
  return [
    ...favoritesFor(s, space.profileId),
    ...flatten(s, sectionItems(s, space.id, 'pinned', undefined), visibleOnly),
    ...sectionItems(s, space.id, 'today', windowKey)
  ].filter((i) => !isContainer(i))
}

/** items the window with this key lists in a space, for the purpose of switching (favorites of its profile included) */
export function itemVisibleInSpace(item: Item, space: Space, windowKey: string | undefined): boolean {
  if (item.section === 'favorites') return item.profileId === space.profileId
  return item.spaceId === space.id && item.blankWindow === undefined && (item.section !== 'today' || item.windowKey === windowKey)
}

export function nextOrder(items: Item[]): number {
  return items.reduce((m, i) => Math.max(m, i.order), -1) + 1
}

export function itemTitle(item: Item): string {
  if (item.kind === 'folder') return item.customTitle || item.title || 'Folder'
  return item.customTitle || item.title || item.url || 'Untitled'
}

const TITLE_SEP = / [-|–—] /
const LOCAL_HOST = /^(localhost|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2}|\[::1\]|[^.]+\.local)$/i
/** an unread count like "(8,942)" or an email address: the parts of a web app's title that change or name the account */
const VOLATILE = /\(\d[\d,.]*\+?\)|[\w.+-]+@[\w-]+\.[\w.-]+/

/** common public suffixes of two parts (example.co.uk): the site's own name is the label before them */
const TWO_PART_SUFFIXES = new Set(
  'co.uk org.uk ac.uk gov.uk me.uk ltd.uk plc.uk net.uk com.au net.au org.au edu.au gov.au co.nz org.nz net.nz co.jp ne.jp or.jp ac.jp go.jp co.kr or.kr co.za org.za co.in net.in org.in co.il org.il co.id com.br net.br org.br com.cn net.cn org.cn com.mx org.mx com.tw org.tw com.hk org.hk com.sg org.sg com.my com.ar com.tr com.ua com.pl com.ph com.vn com.sa com.eg com.ng com.pk com.co com.pe com.es'.split(' ')
)

/** the name of the site a host belongs to, lowercase: "example" for www.example.co.uk and for example.com */
export function siteLabel(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.')
  if (parts.length >= 3 && TWO_PART_SUFFIXES.has(parts.slice(-2).join('.'))) return parts[parts.length - 3]
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

/**
 * What a tab row shows: a name, and the host as a small second line when the name alone does not say where the tab
 * points. A name set by hand is kept as it is. A web app whose title carries an unread count or an account address
 * ("Inbox (8,942) - me@example.com - Gmail") is shown by its app name, the title's last part, with the host below it,
 * so a row does not change with every new message. A last part that only names the site ("… - Google Search",
 * "… | Slack") is dropped, as the icon already says it. A page on a local address shows that address below its title.
 */
export function rowLabel(item: Item): { name: string; sub: string | null } {
  const full = itemTitle(item)
  if (item.kind !== 'tab' || item.customTitle) return { name: full, sub: null }
  let host = ''
  try {
    const u = new URL(item.url)
    if (/^https?:$/.test(u.protocol)) host = u.host
  } catch {
    host = ''
  }
  const bare = host.replace(/:\d+$/, '')
  const parts = full.split(TITLE_SEP).map((p) => p.trim()).filter(Boolean)
  if (host && parts.length >= 2 && VOLATILE.test(full)) return { name: parts[parts.length - 1], sub: host }
  let name = full
  const label = siteLabel(bare)
  if (label && !/^\d+$/.test(label) && parts.length >= 2) {
    const last = parts[parts.length - 1].toLowerCase().replace(/[^a-z0-9]/g, '')
    if (last.includes(label) && last.length <= label.length + 12) name = full.slice(0, full.lastIndexOf(parts[parts.length - 1])).replace(/\s*[-|–—]\s*$/, '')
  }
  // a name that is not the start of the page's own title (a short name picked from inside it) always shows the
  // host under it, so a page can never stand in for another site by its title alone
  const picked = name !== full && !full.startsWith(name)
  const sub = host && (picked || (LOCAL_HOST.test(bare) && name !== host)) ? host : null
  return { name, sub }
}

/** every item below a folder, depth first */
export function descendantsOf(s: PersistedState, id: string): Item[] {
  const out: Item[] = []
  const walk = (pid: string, depth: number): void => {
    if (depth > 32) return
    for (const c of childrenOf(s, pid)) {
      out.push(c)
      // folders, Live Folders and splits all hold child items
      if (c.kind !== 'tab') walk(c.id, depth + 1)
    }
  }
  walk(id, 0)
  return out
}

/** true when `id` is `ancestorId` or sits somewhere below it */
export function isWithin(s: PersistedState, id: string | null | undefined, ancestorId: string): boolean {
  let cur = s.items.find((i) => i.id === id)
  for (let guard = 0; cur && guard < 64; guard++) {
    if (cur.id === ancestorId) return true
    const pid = cur.parentId
    cur = pid ? s.items.find((i) => i.id === pid) : undefined
  }
  return false
}

/** nesting depth of an item inside pinned folders (0 at the top level) */
export function depthOf(s: PersistedState, item: Item): number {
  let d = 0
  let pid = item.parentId
  while (pid && d < 32) {
    const parent = s.items.find((i) => i.id === pid)
    if (!parent) break
    d++
    pid = parent.parentId
  }
  return d
}

/**
 * the items an item is ordered among: same section and parent, same space (or same profile for favorites), and for
 * Today the same window; a blank window's own Today tab among that window's tabs (the list it shows and Next Tab walks)
 */
export function siblingsOf(s: PersistedState, where: { section: Section; spaceId: string | null; profileId: string; parentId: string | null; blankWindow?: number; windowKey?: string }): Item[] {
  if (where.section === 'favorites') return favoritesFor(s, where.profileId)
  if (where.parentId) return childrenOf(s, where.parentId)
  if (where.section === 'today' && where.blankWindow !== undefined) return blankItems(s, where.blankWindow)
  return sectionItems(s, where.spaceId ?? '', where.section, where.windowKey)
}

/** an address without the part from its first "#" on, and without a slash at its end */
export function pageAddress(url: string): string {
  const hash = url.indexOf('#')
  return (hash < 0 ? url : url.slice(0, hash)).replace(/\/$/, '')
}

/** URLs compare equal ignoring a trailing slash and the fragment */
export function sameUrl(a: string | null | undefined, b: string | null | undefined): boolean {
  return pageAddress(a ?? '') === pageAddress(b ?? '')
}

/** a pinned or favorite tab that navigated away from its pinned URL */
export function awayFromPinned(item: Item): boolean {
  return item.kind === 'tab' && item.section !== 'today' && Boolean(item.pinnedUrl) && !sameUrl(item.url, item.pinnedUrl)
}

/**
 * the tabs and folders a space shows, as the Library and Delete Space count them: a split counts as one tab (not
 * its panes), and notes, canvases, Live Folders and the pages a Live Folder lists are not tabs
 */
export function spaceCounts(s: PersistedState, spaceId: string): { pinned: number; today: number; folders: number } {
  let pinned = 0
  let today = 0
  let folders = 0
  const byId = new Map(s.items.map((i) => [i.id, i]))
  for (const i of s.items) {
    if (i.spaceId !== spaceId) continue
    if (i.kind === 'folder') {
      folders++
      continue
    }
    if (i.kind !== 'tab' && i.kind !== 'split') continue
    const parent = i.parentId ? byId.get(i.parentId) : undefined
    if (parent && (parent.kind === 'split' || parent.kind === 'liveFolder')) continue
    if (i.section === 'pinned') pinned++
    else if (i.section === 'today') today++
  }
  return { pinned, today, folders }
}

/**
 * whether an item may sit inside its parent: folders and Live Folders hold anything but splits' panes, a split holds
 * only web tabs, and the chain of parents ends without a loop
 */
function parentValid(byId: Map<string, Item>, item: Item): boolean {
  const parent = item.parentId ? byId.get(item.parentId) : undefined
  if (!parent) return false
  // a blank window's tab and the space's lists never share a split or folder: one goes when the window closes
  if (parent.blankWindow !== item.blankWindow) return false
  if (parent.kind === 'split') return item.kind === 'tab'
  if (!isContainer(parent)) return false
  const seen = new Set([item.id])
  for (let p: Item | undefined = parent, i = 0; p && i < 64; p = p.parentId ? byId.get(p.parentId) : undefined, i++) {
    if (seen.has(p.id)) return false
    seen.add(p.id)
    if (!p.parentId) return true
  }
  return false
}

/**
 * every item whose parent is missing, is not a folder or split, or may not hold it (a note in a split) goes back to
 * the end of its space's own list, same section; nothing is dropped. Returns the ids moved.
 */
export function rehomeOrphans(s: PersistedState): string[] {
  const moved: string[] = []
  for (let pass = 0; pass < 8; pass++) {
    const byId = new Map(s.items.map((i) => [i.id, i]))
    const bad = s.items.filter((i) => i.parentId && !parentValid(byId, i))
    if (!bad.length) break
    for (const it of bad) {
      it.parentId = null
      const siblings = s.items.filter(
        (x) => x !== it && !x.parentId && x.section === it.section && (it.section === 'favorites' ? x.profileId === it.profileId : x.spaceId === it.spaceId)
      )
      it.order = nextOrder(siblings)
      moved.push(it.id)
    }
  }
  return moved
}
