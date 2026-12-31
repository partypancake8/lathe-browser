// Chrome bookmarks (the profile's "Bookmarks" JSON file) into one folder in the Pinned section.
// Read locally and only on a user action; nothing is uploaded. Every access is defensive.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BOOKMARK_LIMIT } from '@shared/importer'

export const CHROME_BOOKMARKS_PATH = path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Bookmarks')

export interface BookmarkLink {
  kind: 'tab'
  title: string
  url: string
}
export interface BookmarkFolder {
  kind: 'folder'
  title: string
  children: BookmarkNode[]
}
export type BookmarkNode = BookmarkLink | BookmarkFolder

type Dict = Record<string, unknown>
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v)

const ROOT_TITLES: Record<string, string> = { bookmark_bar: 'Bookmarks Bar', other: 'Other Bookmarks', synced: 'Mobile Bookmarks' }

export interface ParsedBookmarks {
  nodes: BookmarkNode[]
  links: number
  folders: number
  /** more bookmarks of the file, past the limit of one import or in folders nested too deep */
  leftOut: number
  /** how many of leftOut are in folders nested too deep */
  tooDeep: number
}

/** folders nested deeper than this do not come in */
export const FOLDER_LEVELS = 24
export const WEB_URL = /^(https?|ftp):\/\//i

/** the bookmarks at or below a node that is too deep, for the count (without recursion, as nothing limits how deep it goes) */
export function countBelow(top: unknown, childrenOf: (node: unknown) => unknown, isLink: (node: unknown) => boolean): number {
  const left = [top]
  let n = 0
  while (left.length) {
    const node = left.pop()
    if (isLink(node)) n++
    else {
      const children = childrenOf(node)
      if (Array.isArray(children)) for (const c of children) left.push(c)
    }
  }
  return n
}

const isLink = (v: unknown): boolean => isDict(v) && v.type === 'url' && typeof v.url === 'string' && WEB_URL.test(v.url)
const childrenOf = (v: unknown): unknown => (isDict(v) && v.type !== 'url' ? v.children : undefined)

export function parseChromeBookmarks(raw: unknown): ParsedBookmarks {
  let links = 0
  let leftOut = 0
  let tooDeep = 0
  const walk = (node: unknown, depth: number): BookmarkNode | null => {
    if (!isDict(node)) return null
    if (depth > FOLDER_LEVELS) {
      tooDeep += countBelow(node, childrenOf, isLink)
      return null
    }
    if (node.type === 'url') {
      const url = typeof node.url === 'string' ? node.url : ''
      if (!WEB_URL.test(url)) return null
      if (links >= BOOKMARK_LIMIT) {
        leftOut++
        return null
      }
      links++
      return { kind: 'tab', url, title: typeof node.name === 'string' && node.name ? node.name : url }
    }
    if (node.type === 'folder' || Array.isArray(node.children)) {
      const children = (Array.isArray(node.children) ? node.children : []).map((c) => walk(c, depth + 1)).filter((c): c is BookmarkNode => c !== null)
      if (!children.length) return null
      return { kind: 'folder', title: typeof node.name === 'string' && node.name ? node.name : 'Folder', children }
    }
    return null
  }
  const roots = isDict(raw) && isDict(raw.roots) ? raw.roots : {}
  const nodes: BookmarkNode[] = []
  for (const key of ['bookmark_bar', 'other', 'synced']) {
    const root = roots[key]
    if (!isDict(root)) continue
    const parsed = walk({ ...root, type: 'folder' }, 0)
    if (parsed && parsed.kind === 'folder') {
      // the bookmarks bar's contents sit directly in the import folder; the other roots stay as sub-folders
      if (key === 'bookmark_bar') nodes.push(...parsed.children)
      else nodes.push({ ...parsed, title: ROOT_TITLES[key] })
    }
  }
  const countFolders = (list: BookmarkNode[]): number => list.reduce((n, x) => n + (x.kind === 'folder' ? 1 + countFolders(x.children) : 0), 0)
  return { nodes, links, folders: countFolders(nodes), leftOut: leftOut + tooDeep, tooDeep }
}

export function readChromeBookmarks(file: string): ParsedBookmarks {
  return parseChromeBookmarks(JSON.parse(fs.readFileSync(file, 'utf8')))
}
