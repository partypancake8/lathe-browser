// Importer for the user's own Arc sidebar file (StorableSidebar.json).
// Read locally and only on a user action; nothing is uploaded. The format is undocumented, so every
// access is defensive. Shape (from public open-source exporters):
//   sidebar.containers: [ { global: {} }, { spaces: [...], items: [...], topAppsContainerIDs?: [...] } ]
//   spaces: alternating id strings and dicts { id, title, newContainerIDs: [{pinned:{}}, id, {unpinned:{}}, id] }
//   items:  alternating id strings and dicts { id, parentID, title, childrenIds, data: { tab: { savedTitle, savedURL } } | { list: {} } }
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import type { ImportSummary } from '@shared/types'

export const ARC_SIDEBAR_PATH = path.join(os.homedir(), 'Library', 'Application Support', 'Arc', 'StorableSidebar.json')

type Dict = Record<string, unknown>

const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length ? v : undefined)

export interface ImportedTab {
  kind: 'tab'
  /** its id in the file */
  id: string | null
  url: string
  title: string
  customTitle: string | null
}

export interface ImportedFolder {
  kind: 'folder'
  id: string | null
  title: string
  children: ImportedNode[]
}

export type ImportedNode = ImportedTab | ImportedFolder

export interface ImportedSpace {
  /** its id in the file, or a key made from what the file gives (spaceKey) */
  id: string
  title: string
  /** the exported space emoji or icon name as found; the import command maps it to a Lucide icon name (iconFromEmoji) */
  icon: string | null
  /** the exported space colours (hex) and light or dark look, when the file has them */
  theme: ImportedTheme | null
  pinned: ImportedNode[]
  today: ImportedTab[]
}

export interface ImportedSidebar {
  spaces: ImportedSpace[]
  favorites: ImportedTab[]
  /** tabs left out because their saved address may not open in a tab (a script, data or unknown address) or their folders are nested too deep */
  skipped: number
}

export interface ImportedTheme {
  colors: string[]
  appearance: 'light' | 'dark' | null
}

const isRgb = (v: unknown): v is Dict => isDict(v) && typeof v.red === 'number' && typeof v.green === 'number' && typeof v.blue === 'number'

function hex(c: Dict): string {
  const ch = (x: unknown): string =>
    Math.round(Math.min(1, Math.max(0, Number(x))) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${ch(c.red)}${ch(c.green)}${ch(c.blue)}`.toUpperCase()
}

/** every colour dict under a value, in file order */
function rgbList(v: unknown, out: Dict[] = [], depth = 0): Dict[] {
  if (depth > 12) return out
  if (isRgb(v)) out.push(v)
  else if (Array.isArray(v)) for (const x of v) rgbList(x, out, depth + 1)
  else if (isDict(v)) for (const x of Object.values(v)) rgbList(x, out, depth + 1)
  return out
}

/** a space's exported background colours and light or dark look (customInfo.windowTheme) */
function importedTheme(sp: Dict): ImportedTheme | null {
  const info = isDict(sp.customInfo) ? sp.customInfo : {}
  const win = isDict(info.windowTheme) ? info.windowTheme : {}
  const bg = isDict(win.background) ? win.background : {}
  const variant = Object.values(bg).find(isDict)
  const inner = variant && isDict(variant._0) ? variant._0 : variant
  const look = inner ? inner.contentOverBackgroundAppearance : undefined
  const appearance = look === 'dark' || look === 'light' ? look : null
  let colors = [...new Set(rgbList(inner && isDict(inner.style) ? inner.style : undefined).map(hex))].slice(0, 3)
  if (!colors.length) {
    const palette = isDict(win.primaryColorPalette) ? win.primaryColorPalette : isDict(info.primaryColorPalette) ? info.primaryColorPalette : {}
    const mid = palette.midTone
    if (isRgb(mid)) colors = [hex(mid)]
  }
  if (!colors.length && !appearance) return null
  if (colors.length === 1) colors = [colors[0], colors[0]]
  return { colors, appearance }
}

/** a space's exported emoji or icon name (customInfo.iconType.emoji_v2, emoji or icon) */
function importedIcon(sp: Dict): string | null {
  const info = isDict(sp.customInfo) ? sp.customInfo : {}
  const type = isDict(info.iconType) ? info.iconType : {}
  const raw = str(type.emoji_v2) ?? str(type.emoji) ?? str(type.icon) ?? str(sp.emoji) ?? str(sp.icon)
  // symbol names may carry a suffix such as "star.fill"
  return raw ? raw.split('.')[0] : null
}

/** the dicts of a list that alternates id strings and dicts */
function dicts(list: unknown): Dict[] {
  return Array.isArray(list) ? list.filter(isDict) : []
}

function pickContainer(root: unknown): Dict | undefined {
  const sidebar = isDict(root) && isDict(root.sidebar) ? root.sidebar : undefined
  const containers = sidebar && Array.isArray(sidebar.containers) ? sidebar.containers : []
  const globalIdx = containers.findIndex((c) => isDict(c) && 'global' in c)
  const after = globalIdx >= 0 ? containers[globalIdx + 1] : undefined
  if (isDict(after) && Array.isArray(after.spaces) && Array.isArray(after.items)) return after
  return containers.find((c): c is Dict => isDict(c) && Array.isArray(c.spaces) && Array.isArray(c.items))
}

/** container ids following each marker dict ({pinned:{}} / {unpinned:{}} / {default:true}) */
function markedIds(list: unknown): { marker: string; id: string }[] {
  const out: { marker: string; id: string }[] = []
  if (!Array.isArray(list)) return out
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    const next = list[i + 1]
    if (isDict(m) && typeof next === 'string') {
      out.push({ marker: Object.keys(m)[0] ?? '', id: next })
      i++
    }
  }
  return out
}

/** swyr's own pages an imported tab may open: the ones that show the person's own data and run nothing from the file */
const SAFE_PAGES = new Set(['newtab', 'history', 'archive', 'library', 'settings', 'extensions', 'styles'])

/**
 * the address a tab from the sidebar file may open: a web address (http or https, no user name or password), a local
 * file (the file says file:, nothing else becomes one) or one of swyr's own pages in SAFE_PAGES; null for anything
 * else (javascript:, data:, blob:, other schemes), so that tab is left out
 */
export function importedTabUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > 8192) return null
  const text = v.trim()
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return null
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname && !u.username && !u.password ? text : null
  if (u.protocol === 'file:') return text
  if (u.protocol === 'swyr:') return SAFE_PAGES.has(u.hostname) && !u.username && !u.password ? text : null
  return null
}

export function parseSidebar(root: unknown): ImportedSidebar {
  const c = pickContainer(root)
  if (!c) throw new Error('This file does not look like a sidebar export (no spaces found).')
  const byId = new Map<string, Dict>()
  for (const it of dicts(c.items)) {
    const id = str(it.id)
    if (id) byId.set(id, it)
  }
  const byParent = new Map<unknown, Dict[]>()
  for (const it of byId.values()) {
    const same = byParent.get(it.parentID)
    if (same) same.push(it)
    else byParent.set(it.parentID, [it])
  }
  const childrenOf = (id: string): Dict[] => {
    const own = byId.get(id)
    const ids = own && Array.isArray(own.childrenIds) ? own.childrenIds.filter((x): x is string => typeof x === 'string') : null
    if (ids && ids.length) return ids.map((x) => byId.get(x)).filter(isDict)
    // fall back to parentID links, in file order
    return byParent.get(id) ?? []
  }
  // the tabs left out for their address or their depth, by id (a tab reached twice is counted once), and those that came in
  const refused = new Set<string>()
  const came = new Set<string>()
  // (a loop: nothing limits how deep the rest goes)
  const looked = new Set<string>()
  const refuseBelow = (parentId: string): void => {
    const left = [parentId]
    for (let id = left.pop(); id !== undefined; id = left.pop()) {
      if (looked.has(id)) continue
      looked.add(id)
      for (const it of childrenOf(id)) {
        const own = str(it.id)
        if (!own) continue
        const tab = isDict(it.data) && isDict(it.data.tab) ? it.data.tab : undefined
        if (tab && typeof tab.savedURL === 'string' && tab.savedURL.trim()) refused.add(own)
        else left.push(own)
      }
    }
  }
  const asTab = (it: Dict): ImportedTab | null => {
    const data = isDict(it.data) ? it.data : undefined
    const tab = data && isDict(data.tab) ? data.tab : undefined
    // a tab whose address could run script or load something no tab should (importedTabUrl) is left out, and counted
    const url = tab ? importedTabUrl(tab.savedURL) : null
    if (tab && !url && typeof tab.savedURL === 'string' && tab.savedURL.trim()) refused.add(str(it.id) ?? `#${refused.size}`)
    if (!tab || !url) return null
    if (str(it.id)) came.add(String(it.id))
    const saved = str(tab.savedTitle) ?? ''
    const custom = str(it.title)
    return { kind: 'tab', id: str(it.id) ?? null, url, title: saved || custom || url, customTitle: custom && custom !== saved ? custom : null }
  }
  const walk = (parentId: string, depth: number, seen: Set<string>): ImportedNode[] => {
    if (depth > 12) {
      refuseBelow(parentId)
      return []
    }
    const out: ImportedNode[] = []
    for (const it of childrenOf(parentId)) {
      const id = str(it.id)
      if (!id || seen.has(id)) continue
      seen.add(id)
      const tab = asTab(it)
      if (tab) {
        out.push(tab)
        continue
      }
      const data = isDict(it.data) ? it.data : undefined
      const kids = walk(id, depth + 1, seen)
      if (data && isDict(data.list)) out.push({ kind: 'folder', id, title: str(it.title) ?? 'Folder', children: kids })
      else out.push(...kids) // split views and other groupings: keep their tabs
    }
    return out
  }
  const flatTabs = (nodes: ImportedNode[]): ImportedTab[] => nodes.flatMap((n) => (n.kind === 'tab' ? [n] : flatTabs(n.children)))

  // a space without an id gets a key that is the same each time the file is read: the id of its tab list, else its name;
  // a second space with the same key gets a number, so two spaces stay two
  const keys = new Map<string, number>()
  const spaceKey = (list: string | undefined, title: string): string => {
    const key = list ? `container:${list}` : `name:${title}`
    const n = (keys.get(key) ?? 0) + 1
    keys.set(key, n)
    return JSON.stringify([key, n])
  }

  const spaces: ImportedSpace[] = []
  for (const sp of dicts(c.spaces)) {
    const marks = markedIds(sp.newContainerIDs ?? sp.containerIDs)
    const pinnedId = marks.find((m) => m.marker === 'pinned')?.id
    const unpinnedId = marks.find((m) => m.marker === 'unpinned')?.id
    const seen = new Set<string>()
    const title = str(sp.title) ?? `Imported space ${spaces.length + 1}`
    spaces.push({
      id: str(sp.id) ?? spaceKey(pinnedId ?? unpinnedId, title),
      title,
      icon: importedIcon(sp),
      theme: importedTheme(sp),
      pinned: pinnedId ? walk(pinnedId, 0, seen) : [],
      today: unpinnedId ? flatTabs(walk(unpinnedId, 0, seen)) : []
    })
  }
  // one favorites container per source profile; swyr merges them into the importing profile
  const favorites: ImportedTab[] = []
  const favUrls = new Set<string>()
  for (const m of markedIds(c.topAppsContainerIDs)) {
    for (const t of flatTabs(walk(m.id, 0, new Set()))) {
      if (favUrls.has(t.url)) continue
      favUrls.add(t.url)
      favorites.push(t)
    }
  }
  return { spaces, favorites, skipped: [...refused].filter((id) => !came.has(id)).length }
}

export function summarize(sidebar: ImportedSidebar): ImportSummary {
  let folders = 0
  let pinned = 0
  const count = (nodes: ImportedNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'folder') {
        folders++
        count(n.children)
      } else pinned++
    }
  }
  for (const s of sidebar.spaces) count(s.pinned)
  return {
    spaces: sidebar.spaces.length,
    folders,
    pinned,
    today: sidebar.spaces.reduce((n, s) => n + s.today.length, 0),
    favorites: sidebar.favorites.length,
    // listed only when there were some
    ...(sidebar.skipped ? { skipped: sidebar.skipped } : {})
  }
}

export function readSidebarFile(file = ARC_SIDEBAR_PATH): ImportedSidebar {
  const raw = fs.readFileSync(file, 'utf8')
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error('The sidebar file is not valid JSON.')
  }
  return parseSidebar(json)
}
