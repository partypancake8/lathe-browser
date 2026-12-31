// Import lathe Data: what a file from Export lathe Data may bring back, and nothing more. A file can come from anywhere,
// so every field is checked the way swyr checks the same thing when the person makes it: addresses are web addresses
// only, ids have the shape swyr gives them, settings go through the same rules as Settings, and anything that grants a
// site or another app something (site permissions, app link answers, blocker exceptions, certificate decisions,
// installed extensions, secrets) is never read from the file. Security settings only move in the safe direction: a file
// can turn protection on, never off. Page styles are never imported (they inject CSS into sites). A file that fails a
// check changes nothing. Once a file is taken, entries that do not come in as it has them are counted by kind (countLost,
// at the end, with what is not counted), and leftOutText says the numbers to the person.
import fs from 'node:fs'
import type { ArchiveEntry, Bookmark, CanvasDocument, Item, LinkRule, PersistedState, Profile, Settings, SiteSearch, Space, SwyrDocument } from '@shared/types'
import { spacesOn } from '@shared/ops'
import { importFailure } from '@shared/importer'
import { cleanSearchTemplate, cleanSuggestTemplate } from '@shared/url'
import { clampSidebar } from '../layout/Layout'
import { normalizePattern } from '../linkrules/LinkRules'
import { isSecureDnsChoice } from '../network/secureDns'
import { docIdFromUrl, isDocId } from '../documents/DocumentStore'
import { newId } from '../util/id'

/** the largest file Import lathe Data reads */
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024
const MAX_PROFILES = 50
const MAX_SPACES = 200
const MAX_ITEMS = 20_000
const MAX_ARCHIVE = 20_000
const MAX_URL = 8192
const MAX_TITLE = 1000
const MAX_NAME = 200
const MAX_DOCS = 5000
const MAX_MARKDOWN = 2 * 1024 * 1024
const MAX_ELEMENTS = 20_000
const MAX_ELEMENT_JSON = 200_000
const MAX_CANVAS_FILE = 10 * 1024 * 1024
const MAX_BOOKMARKS = 20_000

/** ids as swyr makes them (util/id.ts newId): a lowercase prefix, an underscore and 12 hex digits */
const PROFILE_ID = /^profile_[0-9a-f]{12}$/
const SPACE_ID = /^space_[0-9a-f]{12}$/
const ITEM_ID = /^[a-z]{2,16}_[0-9a-f]{12}$/

const NOT_AN_EXPORT = 'That file is not a lathe data export.'

export class ImportRejected extends Error {}

export interface ImportedData {
  profiles: Profile[]
  spaces: Space[]
  items: Item[]
  archive: ArchiveEntry[]
  settings: Settings
  /** notes and canvases, checked: nothing in them loads from the network when opened */
  documents: SwyrDocument[]
  /** the file's shortcuts, to go through shortcuts.set one by one (undefined: the file has none; this Mac's stay) */
  shortcuts?: Array<[string, string]>
  /** the file's bookmarks (web addresses only), or undefined when it has none: this Mac's stay */
  bookmarks?: Bookmark[]
  /** what was left out, for the confirmation and the result */
  dropped: { items: number; settings: string[] }
}

/** why something of a file does not come in as it is */
const WHY = {
  refused: 'Left out (not allowed in an import)',
  over: 'Left out (too large or too many)',
  here: 'Removed here (their space is not in the file)',
  cut: 'Cut short (too long)',
  changed: "Changed by the import's cleaning"
}
const count = (one: string, many: string) => (n: number) => (n === 1 ? `1 ${one}` : `${n} ${many}`)
/** what it is, in words for the person */
const WHAT = {
  profiles: count('private profile', 'private profiles'),
  spaces: count('space', 'spaces'),
  docTabs: count('tab with a note or canvas', 'tabs with notes or canvases'),
  fileTabs: count('tab with a local file', 'tabs with local files'),
  ownTabs: count("tab with a page of lathe's own", "tabs with pages of lathe's own"),
  tabs: count('other tab', 'other tabs'),
  items: count('other sidebar item', 'other sidebar items'),
  archive: count('closed tab in the archive', 'closed tabs in the archive'),
  bookmarks: count('bookmark', 'bookmarks'),
  documents: count('note or canvas', 'notes and canvases'),
  images: count('image on a canvas', 'images on canvases'),
  shapes: count('frame or other element on a canvas', 'frames and other elements on canvases'),
  shapeLinks: count('link on a canvas element', 'links on canvas elements'),
  shapeData: count("canvas element's data of another program", "canvas elements' data of other programs"),
  boards: count('canvas background or grid', 'canvas backgrounds and grids'),
  searches: count('search shortcut', 'search shortcuts'),
  linkRules: count('link rule', 'link rules'),
  shortcuts: count('keyboard shortcut', 'keyboard shortcuts'),
  styles: count('page style', 'page styles'),
  settings: count('other setting', 'other settings'),
  names: count('title, name or rule', 'titles, names and rules'),
  notes: count('note', 'notes'),
  places: count('item whose folder or split did not come in', 'items whose folder or split did not come in'),
  splits: count('split (its panes)', 'splits (their panes)'),
  looks: count('space (icon or colors)', 'spaces (icon or colors)'),
  details: count('entry (another detail)', 'entries (other details)'),
  parts: count('other part of the file', 'other parts of the file')
}
type Why = keyof typeof WHY
type What = keyof typeof WHAT
/** how many of each; incomplete: the counting failed on the way */
export type Lost = Partial<Record<`${Why}.${What}`, number>> & { incomplete?: true }
export function lose(lost: Lost, why: Why, what: What, n = 1): void {
  if (n > 0) lost[`${why}.${what}`] = (lost[`${why}.${what}`] ?? 0) + n
}
const list = (parts: string[]): string => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0])

/** the same words with spaces off */
const WHY_ONE = { ...WHY, here: 'Removed here (nothing in the file goes with them)' }
const WHAT_ONE = { ...WHAT, spaces: count('other entry', 'other entries'), looks: count('sidebar (icon or colors)', 'sidebars (icon or colors)') }

/** what is left out, cut short or changed, and why, with the numbers ('' for nothing) */
export function leftOutText(lost: Lost, spaces: boolean): string {
  const whys = spaces ? WHY : WHY_ONE
  const whats = spaces ? WHAT : WHAT_ONE
  const says = (Object.keys(WHY) as Why[])
    .map((why) => ({ why, parts: (Object.keys(WHAT) as What[]).filter((what) => lost[`${why}.${what}`]).map((what) => whats[what](lost[`${why}.${what}`]!)) }))
    .filter(({ parts }) => parts.length)
    .map(({ why, parts }) => `${whys[why]}: ${list(parts)}.`)
  return [...says, ...(lost.incomplete ? ['lathe could not count everything that was left out.'] : [])].join(' ')
}
/** what came in, with the numbers */
export function cameInText(d: Pick<ImportedData, 'spaces' | 'items' | 'archive' | 'bookmarks'>, documents: number, spaces: boolean): string {
  const closed = d.archive.reduce((n, a) => n + entrySize(a), 0)
  return list([
    ...(spaces ? [WHAT.spaces(d.spaces.length)] : []),
    count('sidebar item', 'sidebar items')(d.items.length),
    ...(closed ? [WHAT.archive(closed)] : []),
    ...(d.bookmarks?.length ? [WHAT.bookmarks(d.bookmarks.length)] : []),
    ...(documents ? [WHAT.documents(documents)] : [])
  ])
}
/** how many closed tabs an entry of the archive is: the one it is for and those closed with it */
export const entrySize = (a: unknown): number => 1 + (isObj(a) && Array.isArray(a.children) ? a.children.length : 0)

/** for every export: what its file does not hold, and what an import does not take from it */
export const NOT_CARRIED = 'The file has no history or passwords, and an import leaves out page styles, site permissions, extensions and some settings.'

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

/** a web address (http or https, no user name or password), as a restored tab may hold; null for anything else */
export function importableUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > MAX_URL) return null
  try {
    const u = new URL(v)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return null
    return u.href
  } catch {
    return null
  }
}

/** a site icon: an inline raster image only (swyr fetches a site's own icon again when the page loads) */
function importableFavicon(v: unknown): string | null {
  if (typeof v !== 'string') return null
  return /^data:image\/(png|gif|jpeg|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length <= 200_000 ? v : null
}

/** read the file the person picked: at most IMPORT_MAX_BYTES of JSON, or an error that changes nothing */
export function readImportFile(file: string): Record<string, unknown> {
  let raw: unknown
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) throw new ImportRejected(NOT_AN_EXPORT)
    if (st.size > IMPORT_MAX_BYTES) throw new ImportRejected('That file is too large to be a lathe data export.')
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err instanceof ImportRejected) throw err
    throw new ImportRejected(importFailure(err, { missing: 'No file was found at that path.', wrong: NOT_AN_EXPORT }))
  }
  if (!isObj(raw)) throw new ImportRejected(NOT_AN_EXPORT)
  return raw
}

function sanitizeProfile(v: unknown, current: Profile[]): Profile {
  if (!isObj(v) || typeof v.id !== 'string' || !PROFILE_ID.test(v.id)) throw new ImportRejected('That file has a profile lathe did not make.')
  const here = current.find((p) => p.id === v.id && !p.incognito)
  // the partition is always swyr's own: the one this Mac already uses for the profile, or the shape swyr gives a new one
  return { id: v.id, name: text(v.name, MAX_NAME) || 'Profile', partition: here?.partition ?? `persist:profile-${v.id}`, createdAt: finite(v.createdAt, Date.now()) }
}

const COLOR = /^(#[0-9a-fA-F]{3,8}|rgba?\([0-9.,\s%]+\)|hsla?\([0-9.,\s%deg]+\))$/
const APPEARANCES = ['light', 'dark', 'auto'] as const

function sanitizeSpace(v: unknown, profileIds: Set<string>, spaces: boolean): Space | null {
  if (!isObj(v) || typeof v.id !== 'string' || !SPACE_ID.test(v.id)) throw new ImportRejected(spaces ? 'That file has a space lathe did not make.' : NOT_AN_EXPORT)
  if (v.incognito || typeof v.profileId !== 'string' || !profileIds.has(v.profileId)) return null
  const theme = isObj(v.theme) ? v.theme : {}
  const colors = Array.isArray(theme.colors) ? theme.colors.filter((c): c is string => typeof c === 'string' && COLOR.test(c)).slice(0, 8) : []
  return {
    id: v.id,
    name: text(v.name, MAX_NAME) || 'Space',
    icon: typeof v.icon === 'string' && /^[a-z0-9-]{1,60}$/.test(v.icon) ? v.icon : 'circle',
    profileId: v.profileId,
    theme: {
      colors: colors.length ? colors : ['#8e9aaf', '#cbc0d3'],
      angle: finite(theme.angle, 150),
      noise: Math.min(1, Math.max(0, finite(theme.noise, 0.18))),
      appearance: (APPEARANCES as readonly unknown[]).includes(theme.appearance) ? (theme.appearance as Space['theme']['appearance']) : 'auto'
    },
    order: finite(v.order, 0)
  }
}

const SECTIONS = ['favorites', 'pinned', 'today'] as const
const KINDS = ['tab', 'folder', 'split', 'note', 'canvas', 'liveFolder'] as const

/** one item as a restored tab may be: web addresses only (notes and canvases keep their own swyr address) */
function sanitizeItem(v: unknown, profileIds: Set<string>, spaceIds: Set<string>): Item | null {
  if (!isObj(v) || typeof v.id !== 'string' || !ITEM_ID.test(v.id)) return null
  if (typeof v.profileId !== 'string' || !profileIds.has(v.profileId)) return null
  if (v.spaceId !== null && (typeof v.spaceId !== 'string' || !spaceIds.has(v.spaceId))) return null
  if (!(SECTIONS as readonly unknown[]).includes(v.section) || !(KINDS as readonly unknown[]).includes(v.kind)) return null
  const kind = v.kind as Item['kind']
  let url: string
  if (kind === 'tab') {
    const u = importableUrl(v.url)
    if (!u) return null
    url = u
  } else if (kind === 'note' || kind === 'canvas') {
    const d = docIdFromUrl(typeof v.url === 'string' ? v.url : '')
    if (!d || d.kind !== kind || !isDocId(d.id)) return null
    url = `swyr://${d.kind}/${d.id}`
  } else url = ''
  const pinnedUrl = v.pinnedUrl === null || v.pinnedUrl === undefined ? null : importableUrl(v.pinnedUrl)
  if (v.pinnedUrl && !pinnedUrl && kind === 'tab') return null
  const item: Item = {
    id: v.id,
    spaceId: v.spaceId as string | null,
    profileId: v.profileId,
    parentId: typeof v.parentId === 'string' && ITEM_ID.test(v.parentId) ? v.parentId : null,
    section: v.section as Item['section'],
    kind,
    order: finite(v.order, 0),
    customTitle: typeof v.customTitle === 'string' ? v.customTitle.slice(0, MAX_TITLE) : null,
    pinnedUrl: kind === 'tab' ? pinnedUrl : null,
    url,
    title: text(v.title, MAX_TITLE),
    favicon: importableFavicon(v.favicon),
    createdAt: finite(v.createdAt, Date.now()),
    lastActiveAt: finite(v.lastActiveAt, Date.now())
  }
  if (typeof v.collapsed === 'boolean') item.collapsed = v.collapsed
  if (kind === 'split') {
    const panes = isObj(v.panes) ? v.panes : null
    const ids = panes && Array.isArray(panes.itemIds) ? panes.itemIds.filter((x): x is string => typeof x === 'string' && ITEM_ID.test(x)).slice(0, 4) : []
    if (ids.length < 2) return null
    const ratios = panes && Array.isArray(panes.ratios) && panes.ratios.length === ids.length && panes.ratios.every((r) => typeof r === 'number' && r > 0 && r < 1) ? (panes.ratios as number[]) : ids.map(() => 1 / ids.length)
    item.panes = { itemIds: ids, layout: panes?.layout === 'vertical' ? 'vertical' : 'horizontal', ratios }
    if (typeof panes?.focused === 'number' && panes.focused >= 0 && panes.focused < ids.length) item.panes.focused = Math.floor(panes.focused)
  }
  if (kind === 'liveFolder') {
    // a feed or a search of the person's own GitHub account; never the test source, which reads a local file
    const live = isObj(v.live) ? v.live : null
    const cfg = live && isObj(live.sourceConfig) ? live.sourceConfig : {}
    if (live?.source === 'rss') {
      const feed = importableUrl(cfg.url)
      if (!feed) return null
      item.live = { source: 'rss', sourceConfig: { url: feed } }
    } else if (live?.source === 'github-prs' || live?.source === 'github-issues') {
      item.live = { source: live.source, sourceConfig: { query: text(cfg.query, 500) } }
    } else return null
  }
  return item
}

/**
 * a bookmark: a web address only (the store keeps ftp and file bookmarks the person saved here, but a file never
 * brings in a local file address), in an imported profile
 */
function sanitizeBookmark(v: unknown, profileIds: Set<string>): Bookmark | null {
  if (!isObj(v) || typeof v.id !== 'string' || !ITEM_ID.test(v.id)) return null
  if (typeof v.profileId !== 'string' || !profileIds.has(v.profileId)) return null
  const url = importableUrl(v.url)
  if (!url) return null
  return { id: v.id, profileId: v.profileId, url, title: text(v.title, MAX_TITLE), folder: text(v.folder, MAX_NAME), createdAt: finite(v.createdAt, Date.now()) }
}

/** an inline raster image (never SVG, which can carry links and scripts) */
const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]*$/i
const WEB_LINK = /^https?:\/\/[^\s]+$/i

/**
 * a note's markdown with nothing in it that loads from elsewhere when the note opens: images only as inline raster
 * data, no reference or shortcut images, no raw HTML (tags and comments), and links only to http or https addresses
 * (any other link keeps its text and loses the link)
 */
export function importableMarkdown(md: string): string {
  if (md.length > MAX_MARKDOWN) throw new ImportRejected('That file has a note larger than lathe can import.')
  // each pass can uncover new syntax (a link label holding an image); run until nothing changes
  let out = md.replace(/\r\n?/g, '\n')
  for (let i = 0; i < 8; i++) {
    const next = markdownPass(out)
    if (next === out) return out
    out = next
  }
  // still changing: no images at all, and no inline link syntax left
  return out.replace(SAFE_IMAGE, '').replace(/!\[/g, '[').replace(/\]\(/g, '] (')
}

/** the target of an inline link or image, `(` already read: the text up to its matching `)` on the same line */
function inlineTarget(s: string, from: number): { end: number; target: string } | null {
  let depth = 0
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (c === '\n') return null
    if (c === '\\') i++
    else if (c === '(') depth++
    else if (c === ')') {
      if (depth === 0) {
        const body = s.slice(from, i).trim()
        const target = body.startsWith('<') ? body.slice(1, body.indexOf('>') < 0 ? undefined : body.indexOf('>')) : body.split(/\s/)[0]
        return { end: i + 1, target }
      }
      depth--
    }
  }
  return null
}

/** an image written exactly as the note editor writes a pasted one: plain alt text and an inline raster image */
const SAFE_IMAGE = /!\[[^[\]\\\n<>]*\]\(data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*\)/gi

/** where the label that ends at `]` (index `end`) opens: its matching `[` (-1 when none on the line) */
function labelStart(s: string, end: number): number {
  let depth = 0
  for (let i = end - 1; i >= 0; i--) {
    const c = s[i]
    if (c === '\n') return -1
    if (i > 0 && s[i - 1] === '\\') continue
    if (c === ']') depth++
    else if (c === '[') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

function markdownPass(md: string): string {
  // HTML: comments, then anything shaped like a tag (an angle-bracket web address stays, as a plain address)
  let out = md.replaceAll('\0', '').replaceAll('\x01', '')
  out = out.replace(/<!--[\s\S]*?(-->|$)/g, '')
  out = out.replace(/<(https?:\/\/[^\s<>]+)>/gi, '$1')
  out = out.replace(/<\/?[A-Za-z!?][^>]*>?/g, '')
  // images: only inline raster images survive (set aside); any other image goes whole when it points at a web
  // address, else its alt text stays; reference and shortcut images become plain text
  const safe: string[] = []
  out = out.replace(SAFE_IMAGE, (m: string) => `\0${safe.push(m) - 1}\0`)
  // the labels reference and shortcut images use: their definitions go too, so they never become images or links
  const imageRefs = new Set<string>()
  for (const m of out.matchAll(/!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?/g)) imageRefs.add((m[2] || m[1]).trim().toLowerCase())
  out = out.replace(/!\[/g, '\x01[')
  // inline links: only to web addresses, else the text alone; a target that never closes on its line loses the syntax
  let res = ''
  let last = 0
  for (let at = out.indexOf('](', last); at >= 0; at = out.indexOf('](', last)) {
    let slashes = 0
    while (at - 1 - slashes >= 0 && out[at - 1 - slashes] === '\\') slashes++
    if (slashes % 2) {
      res += out.slice(last, at + 2)
      last = at + 2
      continue
    }
    const t = inlineTarget(out, at + 2)
    res += out.slice(last, at)
    const start = t && WEB_LINK.test(t.target) ? labelStart(out, at) : -1
    if (start > last && out[start - 1] === '\x01') res = res.slice(0, res.length - (at - start + 1))
    else if (t && WEB_LINK.test(t.target)) res += out.slice(at, t.end)
    else res += t ? ']' : '] ('
    last = t ? t.end : at + 2
  }
  out = res + out.slice(last)
  // reference definitions: only to web addresses, and none an image used
  out = out.replace(/^ {0,3}\[([^\]\n]+)\]:[ \t]*<?([^\s>]*)>?[^\n]*$/gm, (m: string, label: string, target: string) =>
    WEB_LINK.test(target) && !imageRefs.has(label.trim().toLowerCase()) ? m : ''
  )
  return out.replaceAll('\x01', '').replace(/\0(\d+)\0/g, (_m: string, i: string) => safe[Number(i)] ?? '')
}

/** the drawing element types the canvas page makes; frames, embeds, iframes and anything unknown never */
const CANVAS_TYPES = new Set(['rectangle', 'diamond', 'ellipse', 'arrow', 'line', 'freedraw', 'text', 'image'])

/** a canvas with nothing in it that loads from elsewhere: inline raster images only, drawing elements only, no settings */
export function importableCanvas(d: Record<string, unknown>): { elements: Record<string, unknown>[]; files: Record<string, unknown> } {
  const files: Record<string, unknown> = {}
  if (isObj(d.files)) {
    for (const [key, f] of Object.entries(d.files)) {
      if (!isObj(f) || typeof f.dataURL !== 'string' || f.dataURL.length > MAX_CANVAS_FILE || !DATA_IMAGE.test(f.dataURL)) continue
      const mime = /^data:(image\/[a-z]+);/i.exec(f.dataURL)![1].toLowerCase()
      // __proto__ would set the object's prototype rather than add a file
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(key) || key === '__proto__') continue
      files[key] = { id: key, mimeType: mime, dataURL: f.dataURL, created: finite(f.created, Date.now()) }
    }
  }
  const raw = Array.isArray(d.elements) ? d.elements : []
  if (raw.length > MAX_ELEMENTS) throw new ImportRejected('That file has a canvas larger than lathe can import.')
  const elements: Record<string, unknown>[] = []
  for (const e of raw) {
    if (!isObj(e) || typeof e.type !== 'string' || !CANVAS_TYPES.has(e.type)) continue
    if (JSON.stringify(e).length > MAX_ELEMENT_JSON) throw new ImportRejected('That file has a canvas larger than lathe can import.')
    // the file must be one of this canvas's own (a name such as constructor or toString is no file of it)
    if (e.type === 'image' && (typeof e.fileId !== 'string' || !Object.hasOwn(files, e.fileId))) continue
    const el: Record<string, unknown> = { ...e }
    // a link on a shape opens on click only; kept for web addresses
    if ('link' in el) el.link = typeof el.link === 'string' && WEB_LINK.test(el.link) ? el.link : null
    delete el.customData
    elements.push(el)
  }
  return { elements, files }
}

/** one note or canvas of a file, checked (null: not a note or a canvas) */
function importableDocument(d: unknown): SwyrDocument | null {
  if (!isObj(d) || !isDocId(d.id)) return null
  const updatedAt = finite(d.updatedAt, Date.now())
  const title = text(d.title, MAX_TITLE)
  if (d.kind === 'note') return { id: d.id, kind: 'note', title, markdown: importableMarkdown(typeof d.markdown === 'string' ? d.markdown : ''), updatedAt }
  if (d.kind === 'canvas') return { id: d.id, kind: 'canvas', title, ...importableCanvas(d), appState: {}, updatedAt }
  return null
}

const ARCHIVE_AFTER = ['12h', '24h', '7d', '30d', 'never'] as const
/** Secure DNS choices a file may turn on: the named providers; a server named by the file itself never */
const SAFE_DNS = ['automatic', 'cloudflare', 'google', 'quad9']

/**
 * the settings of a file, through the rules of Settings: only the keys listed here, each checked as settings.set
 * checks it; everything else stays as it is on this Mac. Security settings only move toward safer.
 */
function sanitizeSettings(v: Record<string, unknown>, cur: Settings, spaces: Space[]): { settings: Settings; skipped: string[] } {
  const next = { ...cur } as Settings
  const skipped: string[] = []
  const skip = (k: string): void => void (k in v && skipped.push(k))
  if ((ARCHIVE_AFTER as readonly unknown[]).includes(v.archiveAfter)) next.archiveAfter = v.archiveAfter as Settings['archiveAfter']
  else skip('archiveAfter')
  const engine = cleanSearchTemplate(v.searchEngine)
  if (engine) next.searchEngine = engine
  else skip('searchEngine')
  if (v.searchSuggest === undefined || v.searchSuggest === '' || v.searchSuggest === null) delete next.searchSuggest
  else if (cleanSuggestTemplate(v.searchSuggest) !== null) next.searchSuggest = cleanSearchTemplate(v.searchSuggest) ?? undefined
  else skip('searchSuggest')
  if ((APPEARANCES as readonly unknown[]).includes(v.appearance)) next.appearance = v.appearance as Settings['appearance']
  if (typeof v.pipAuto === 'boolean') next.pipAuto = v.pipAuto
  if (typeof v.sidebarVisible === 'boolean') next.sidebarVisible = v.sidebarVisible
  if (typeof v.addressBarInFullScreen === 'boolean') next.addressBarInFullScreen = v.addressBarInFullScreen
  if (typeof v.sidebarWidth === 'number' && Number.isFinite(v.sidebarWidth)) next.sidebarWidth = clampSidebar(v.sidebarWidth)
  if (Array.isArray(v.siteSearch)) {
    next.siteSearch = v.siteSearch
      .filter(isObj)
      .map((s): SiteSearch | null => {
        const t = cleanSearchTemplate(s.urlTemplate)
        const keyword = text(s.keyword, 32).trim()
        return t && keyword && !/\s/.test(keyword) ? { keyword, name: text(s.name, 100) || keyword, urlTemplate: t } : null
      })
      .filter((s): s is SiteSearch => s !== null)
      .slice(0, 100)
  }
  // link rules: each as linkRules.add makes one (a site pattern or a source app, into an imported space)
  if (Array.isArray(v.linkRules)) {
    const byId = new Map(spaces.map((s) => [s.id, s]))
    next.linkRules = v.linkRules
      .filter(isObj)
      .map((r): LinkRule | null => {
        const pattern = normalizePattern(text(r.pattern, 500))
        const sourceApp = text(r.sourceApp, 120).trim()
        const space = typeof r.spaceId === 'string' ? byId.get(r.spaceId) : undefined
        if ((!pattern && !sourceApp) || !space) return null
        const rule: LinkRule = { id: newId('rule'), pattern, spaceId: space.id, profileId: space.profileId }
        if (sourceApp) rule.sourceApp = sourceApp
        return rule
      })
      .filter((r): r is LinkRule => r !== null)
      .slice(0, 500)
  } else next.linkRules = cur.linkRules.filter((r) => spaces.some((s) => s.id === r.spaceId))
  // protection: on when the file says on, otherwise as it is here
  if (v.adblock === true) next.adblock = true
  else skip('adblock')
  if (v.httpsFirst === true) next.httpsFirst = true
  else skip('httpsFirst')
  if (v.doNotTrack === true) next.doNotTrack = true
  else skip('doNotTrack')
  if ((cur.secureDns === undefined || cur.secureDns === 'off') && typeof v.secureDns === 'string' && SAFE_DNS.includes(v.secureDns) && isSecureDnsChoice(v.secureDns)) next.secureDns = v.secureDns
  else skip('secureDns')
  skip('secureDnsTemplate')
  // never from a file: what grants a site or an app something, what belongs to this Mac, and secrets
  for (const k of ['appsReadPages', 'sitePermissions', 'appLinks', 'adblockAllow', 'extensions', 'githubToken', 'windows', 'windowBounds', 'onboarded', 'wasDefaultBrowser', 'openAtLogin', 'downloadDirectory', 'askDownloadLocation']) skip(k)
  return { settings: next, skipped: [...new Set(skipped)] }
}

/**
 * check a parsed export against this Mac's state; throws ImportRejected (with the reason to show) when the file
 * cannot be imported at all, and otherwise returns only what may be imported
 */
export function sanitizeImport(raw: Record<string, unknown>, cur: PersistedState): ImportedData {
  if (typeof raw.schemaVersion !== 'number' || !Array.isArray(raw.profiles) || !Array.isArray(raw.spaces) || !Array.isArray(raw.items) || !isObj(raw.settings)) {
    throw new ImportRejected(NOT_AN_EXPORT)
  }
  if (raw.archive !== undefined && !Array.isArray(raw.archive)) throw new ImportRejected(NOT_AN_EXPORT)
  if (raw.profiles.length > MAX_PROFILES || raw.spaces.length > MAX_SPACES || raw.items.length > MAX_ITEMS) throw new ImportRejected('That file holds more than lathe can import.')
  const profiles = raw.profiles.filter((p) => !(isObj(p) && p.incognito)).map((p) => sanitizeProfile(p, cur.profiles))
  if (!profiles.length) throw new ImportRejected('That file has no profiles.')
  if (new Set(profiles.map((p) => p.id)).size !== profiles.length) throw new ImportRejected(NOT_AN_EXPORT)
  const profileIds = new Set(profiles.map((p) => p.id))
  const spaces = raw.spaces.map((s) => sanitizeSpace(s, profileIds, spacesOn(cur))).filter((s): s is Space => s !== null)
  if (!spaces.length) throw new ImportRejected(spacesOn(cur) ? 'That file has no spaces.' : NOT_AN_EXPORT)
  const spaceIds = new Set(spaces.map((s) => s.id))
  let droppedItems = 0
  const items: Item[] = []
  for (const v of raw.items) {
    const it = sanitizeItem(v, profileIds, spaceIds)
    if (it) items.push(it)
    else droppedItems++
  }
  const itemIds = new Set(items.map((i) => i.id))
  for (const it of items) {
    if (it.parentId && !itemIds.has(it.parentId)) it.parentId = null
    if (it.panes) it.panes.itemIds = it.panes.itemIds.filter((id) => itemIds.has(id))
  }
  const archive: ArchiveEntry[] = []
  for (const a of (raw.archive as unknown[] | undefined) ?? []) {
    if (archive.length >= MAX_ARCHIVE) break
    if (!isObj(a)) continue
    const item = sanitizeItem(a.item, profileIds, new Set([...spaceIds]))
    if (!item) {
      droppedItems++
      continue
    }
    const entry: ArchiveEntry = {
      id: typeof a.id === 'string' && ITEM_ID.test(a.id) ? a.id : newId('arch'),
      item,
      // no time: 0, as in a loaded state file (Store.ts migrate), so no Clear of a time range takes it for one just closed
      archivedAt: finite(a.archivedAt, 0),
      reason: a.reason === 'auto' || a.reason === 'closed' ? a.reason : 'manual'
    }
    if (Array.isArray(a.children)) entry.children = a.children.map((c) => sanitizeItem(c, profileIds, spaceIds)).filter((c): c is Item => c !== null)
    archive.push(entry)
  }
  if (raw.bookmarks !== undefined && !Array.isArray(raw.bookmarks)) throw new ImportRejected(NOT_AN_EXPORT)
  let bookmarks: Bookmark[] | undefined
  if (Array.isArray(raw.bookmarks)) {
    bookmarks = raw.bookmarks
      .slice(0, MAX_BOOKMARKS)
      .map((b) => sanitizeBookmark(b, profileIds))
      .filter((b): b is Bookmark => b !== null)
    droppedItems += Math.min(raw.bookmarks.length, MAX_BOOKMARKS) - bookmarks.length
  }
  const { settings, skipped } = sanitizeSettings(raw.settings, cur.settings, spaces)
  const sc = raw.settings.shortcuts
  const shortcuts = isObj(sc) ? Object.entries(sc).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length <= 64 && e[0].length <= 100).slice(0, 500) : undefined
  const docsRaw = isObj(raw.documents) ? raw.documents.documents : undefined
  const docsIn = Array.isArray(docsRaw) ? docsRaw : []
  if (docsIn.length > MAX_DOCS) throw new ImportRejected('That file holds more than lathe can import.')
  const documents = docsIn.map(importableDocument).filter((d): d is SwyrDocument => d !== null)
  return { profiles, spaces, items, archive, settings, documents, ...(bookmarks ? { bookmarks } : {}), ...(shortcuts ? { shortcuts } : {}), dropped: { items: droppedItems, settings: skipped } }
}

/** the question before anything is replaced: what goes, what comes, and what is never taken from a file */
export function importQuestion(d: ImportedData, spaces = true, lost: Lost = {}): { message: string; detail: string } {
  return {
    message: 'Replace your lathe data with this export?',
    detail:
      `Your ${spaces ? 'spaces, ' : ''}tabs, favorites, archive and settings${d.bookmarks ? ' and bookmarks' : ''} are replaced by the ${spaces ? `${d.spaces.length} spaces and ` : ''}${d.items.length} items in the file, and its ${d.documents.length} notes and canvases are restored. ` +
      (leftOutText(lost, spaces) && `${leftOutText(lost, spaces)} `) +
      'The file can change your search engine and its suggestions address, keyboard shortcuts and link rules. Page styles are not imported: the styles on this Mac stay as they are. ' +
      'Settings that grant sites or apps access (site permissions, app links, sites where the blocker is off, certificate decisions), installed extensions, history and passwords are not imported and stay as they are. ' +
      'A file can turn protections such as HTTPS-First and the blocker on, never off; the download folder, local file bookmarks, start at login and the default browser are not taken from it.'
  }
}

// ----- what does not come in, in numbers

/** nothing set: off, 0, an empty text, an empty list */
const isNone = (v: unknown): boolean => !v || (typeof v === 'object' && !Object.keys(v).length)

/**
 * whether the file has something there that did not come in as it is. A value the file leaves out or empty is nothing
 * lost. This goes no deeper than what came in, however deep the file is
 */
function differs(given: unknown, got: unknown): boolean {
  if (given === undefined || given === null || given === '' || given === got || (isNone(given) && isNone(got))) return false
  if (Array.isArray(got)) return !Array.isArray(given) || given.length !== got.length || got.some((x, i) => differs(given[i], x))
  if (isObj(got)) return !isObj(given) || Object.keys(given).some((k) => differs(given[k], Object.hasOwn(got, k) ? got[k] : undefined))
  return true
}

/** how a kind of entry is counted */
interface Fields {
  /** texts that are cut at so many characters */
  max?: Record<string, number>
  /** fields with a word of their own for the person */
  kinds?: Partial<Record<string, What>>
  /** fields that are not compared here */
  skip?: string[]
}
/** counts the fields of an entry that did not come in as they are; true when there is one without a word of its own */
function countFields(lost: Lost, given: Record<string, unknown>, got: object, { max = {}, kinds = {}, skip = [] }: Fields): boolean {
  const seen = new Set<What>()
  let other = false
  for (const [k, v] of Object.entries(given)) {
    if (skip.includes(k) || !differs(v, Object.hasOwn(got, k) ? (got as Record<string, unknown>)[k] : undefined)) continue
    if (typeof v === 'string' && Object.hasOwn(max, k) && v.length > max[k]) lose(lost, 'cut', 'names')
    else if (Object.hasOwn(kinds, k)) seen.add(kinds[k]!)
    else other = true
  }
  for (const what of seen) lose(lost, 'changed', what)
  return other
}
const detail = (lost: Lost, other: boolean): void => lose(lost, 'changed', 'details', other ? 1 : 0)

/** what lathe notes on an item for itself: its icon, the window it was in, when it was last in front and the like */
const OWN_NOTES = ['favicon', 'faviconHost', 'triedHttps', 'windowKey', 'blankWindow', 'lastFrontAt', 'importId']

/** an item that came in */
function countItem(lost: Lost, given: Record<string, unknown>, got: Item): void {
  // (an address comes in as the browser writes it)
  const skip = [...OWN_NOTES, 'live', ...(got.url ? ['url'] : []), ...(got.pinnedUrl ? ['pinnedUrl'] : [])]
  let other = countFields(lost, given, got, { max: { title: MAX_TITLE, customTitle: MAX_TITLE }, kinds: { parentId: 'places', ...(got.panes ? { panes: 'splits' } : {}) }, skip })
  if (!got.live) other ||= !isNone(given.live)
  else if (isObj(given.live)) {
    other = countFields(lost, given.live, got.live, { skip: ['sourceConfig', 'lastRefreshedAt', 'error'] }) || other
    if (isObj(given.live.sourceConfig)) other = countFields(lost, given.live.sourceConfig, got.live.sourceConfig, { max: { query: 500 }, skip: got.live.source === 'rss' ? ['url'] : [] }) || other
    else other ||= !isNone(given.live.sourceConfig)
  }
  detail(lost, other)
}

/** an item that did not: a tab by the kind of its address when that is why, anything else as what */
function countLeftOut(lost: Lost, given: unknown, profileIds: Set<string>, spaceIds: Set<string>, what: 'items' | 'archive'): void {
  const v = isObj(given) ? given : {}
  if (v.kind !== 'tab' || !sanitizeItem({ id: v.id, profileId: v.profileId, spaceId: v.spaceId, section: v.section, kind: 'tab', url: 'https://a.example/' }, profileIds, spaceIds)) return lose(lost, 'refused', what)
  const bad = importableUrl(v.url) ? v.pinnedUrl : v.url
  const url = typeof bad === 'string' ? bad : ''
  if (/^swyr:/i.test(url)) lose(lost, 'refused', docIdFromUrl(url) ? 'docTabs' : 'ownTabs')
  else if (/^file:/i.test(url)) lose(lost, 'refused', 'fileTabs')
  else lose(lost, url.length > MAX_URL && /^https?:/i.test(url) ? 'over' : 'refused', 'tabs')
}

/** the drawings, images and settings of a canvas that came in */
function countCanvas(lost: Lost, given: Record<string, unknown>, got: CanvasDocument): void {
  const files = isObj(given.files) ? given.files : {}
  if (!Array.isArray(given.elements)) lose(lost, 'refused', 'shapes', isNone(given.elements) ? 0 : 1)
  for (const e of Array.isArray(given.elements) ? (given.elements as unknown[]) : []) {
    // (one the person deleted is still in the file, and nothing is lost with it)
    if (isObj(e) && e.isDeleted === true) continue
    if (!isObj(e) || typeof e.type !== 'string' || !CANVAS_TYPES.has(e.type)) lose(lost, 'refused', 'shapes')
    else if (e.type === 'image' && (typeof e.fileId !== 'string' || !Object.hasOwn(got.files, e.fileId))) {
      const f = typeof e.fileId === 'string' && Object.hasOwn(files, e.fileId) ? files[e.fileId] : null
      lose(lost, isObj(f) && typeof f.dataURL === 'string' && f.dataURL.length > MAX_CANVAS_FILE ? 'over' : 'refused', 'images')
    } else {
      if (!isNone(e.link) && !(typeof e.link === 'string' && WEB_LINK.test(e.link))) lose(lost, 'refused', 'shapeLinks')
      if (!isNone(e.customData)) lose(lost, 'refused', 'shapeData')
    }
  }
  const look = isObj(given.appState) ? given.appState : { given: given.appState }
  const plain = (k: string, v: unknown): boolean => ['scrollX', 'scrollY', 'zoom'].includes(k) || isNone(v) || (k === 'viewBackgroundColor' && typeof v === 'string' && /^(#fff(fff)?|transparent)$/i.test(v))
  if (Object.entries(look).some(([k, v]) => !plain(k, v))) lose(lost, 'refused', 'boards')
}

/** the entries of a list of settings: checked one by one as the import does, those past its limit counted as too many */
function countList<T extends object>(lost: Lost, given: unknown[], got: T[], what: What, takes: (v: Record<string, unknown>) => boolean, fields: Fields): void {
  let n = 0
  for (const v of given) {
    if (!isObj(v) || !takes(v)) lose(lost, 'refused', what)
    else if (n >= got.length) lose(lost, 'over', what)
    else detail(lost, countFields(lost, v, got[n++], fields))
  }
}

function countSettings(lost: Lost, v: Record<string, unknown>, got: ImportedData, cur: Settings): void {
  const next = got.settings
  if (Array.isArray(v.siteSearch)) {
    const takes = (s: Record<string, unknown>): boolean => typeof s.urlTemplate === 'string' && sanitizeSettings({ siteSearch: [s] }, cur, []).settings.siteSearch.length > 0
    countList(lost, v.siteSearch, next.siteSearch, 'searches', takes, { max: { keyword: 32, name: 100 } })
  }
  if (Array.isArray(v.linkRules)) {
    const byId = new Map(got.spaces.map((s) => [s.id, s]))
    const takes = (r: Record<string, unknown>): boolean => {
      const space = typeof r.spaceId === 'string' ? byId.get(r.spaceId) : undefined
      return space !== undefined && sanitizeSettings({ linkRules: [r] }, cur, [space]).settings.linkRules.length > 0
    }
    countList(lost, v.linkRules, next.linkRules, 'linkRules', takes, { max: { pattern: 500, sourceApp: 120 }, skip: ['id', 'profileId'] })
  } else lose(lost, 'here', 'linkRules', cur.linkRules.length - next.linkRules.length)
  if (isObj(v.shortcuts)) {
    const all = Object.entries(v.shortcuts)
    const fit = all.filter(([id, keys]) => typeof keys === 'string' && keys.length <= 64 && id.length <= 100).length
    lose(lost, 'refused', 'shortcuts', all.length - fit)
    lose(lost, 'over', 'shortcuts', fit - (got.shortcuts?.length ?? 0))
  }
  // every other setting that is not the same here afterwards, but for what lathe notes about its windows and first start
  for (const [k, given] of Object.entries(v)) {
    if (['windows', 'windowBounds', 'onboarded', 'wasDefaultBrowser'].includes(k)) continue
    if (k === 'shortcuts' ? isObj(given) : ['siteSearch', 'linkRules'].includes(k) && Array.isArray(given)) continue
    if (differs(given, (next as unknown as Record<string, unknown>)[k])) lose(lost, 'refused', 'settings')
  }
}

function countAll(lost: Lost, raw: Record<string, unknown>, got: ImportedData, cur: PersistedState): void {
  const lists = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
  const profileIds = new Set(got.profiles.map((p) => p.id))
  const spaceIds = new Set(got.spaces.map((s) => s.id))
  let n = 0
  for (const p of lists(raw.profiles)) {
    if (!isObj(p) || p.incognito) lose(lost, 'refused', 'profiles')
    else detail(lost, countFields(lost, p, got.profiles[n++], { max: { name: MAX_NAME }, skip: ['partition'] }))
  }
  n = 0
  for (const s of lists(raw.spaces)) {
    if (!isObj(s) || !sanitizeSpace(s, profileIds, true)) lose(lost, 'refused', 'spaces')
    else detail(lost, countFields(lost, s, got.spaces[n++], { max: { name: MAX_NAME }, kinds: { icon: 'looks', theme: 'looks' }, skip: ['importId', 'removedFolders'] }))
  }
  /** a list of items and what came of it, in the same order */
  const items = (given: unknown[], came: Item[], what: 'items' | 'archive'): void => {
    let at = 0
    for (const v of given) {
      if (sanitizeItem(v, profileIds, spaceIds)) countItem(lost, v as Record<string, unknown>, came[at++])
      else countLeftOut(lost, v, profileIds, spaceIds, what)
    }
  }
  items(lists(raw.items), got.items, 'items')
  n = 0
  for (const a of lists(raw.archive)) {
    if (n >= MAX_ARCHIVE) lose(lost, 'over', 'archive', entrySize(a))
    else if (!isObj(a)) lose(lost, 'refused', 'archive')
    else if (!sanitizeItem(a.item, profileIds, spaceIds)) {
      countLeftOut(lost, a.item, profileIds, spaceIds, 'archive')
      // (those closed with it go too)
      lose(lost, 'refused', 'archive', entrySize(a) - 1)
    } else {
      const came = got.archive[n++]
      items([a.item], [came.item], 'archive')
      items(lists(a.children), came.children ?? [], 'archive')
      detail(lost, countFields(lost, a, came, { skip: ['item', ...(Array.isArray(a.children) ? ['children'] : [])] }))
    }
  }
  n = 0
  for (const [i, b] of lists(raw.bookmarks).entries()) {
    if (i >= MAX_BOOKMARKS) lose(lost, 'over', 'bookmarks')
    else if (!sanitizeBookmark(b, profileIds)) lose(lost, 'refused', 'bookmarks')
    else detail(lost, countFields(lost, b as Record<string, unknown>, got.bookmarks![n++], { max: { title: MAX_TITLE, folder: MAX_NAME }, skip: ['url'] }))
  }
  countSettings(lost, raw.settings as Record<string, unknown>, got, cur.settings)
  const docs = isObj(raw.documents) ? raw.documents : { documents: raw.documents }
  if (!Array.isArray(docs.documents) && !isNone(docs.documents)) lose(lost, 'refused', 'documents')
  n = 0
  for (const d of lists(docs.documents)) {
    if (!isObj(d) || !isDocId(d.id) || (d.kind !== 'note' && d.kind !== 'canvas')) {
      lose(lost, 'refused', 'documents')
      continue
    }
    const came = got.documents[n++]
    detail(lost, countFields(lost, d, came, { max: { title: MAX_TITLE }, kinds: { markdown: came.kind === 'note' ? 'notes' : 'details' }, skip: came.kind === 'canvas' ? ['elements', 'files', 'appState'] : [] }))
    if (came.kind === 'canvas') countCanvas(lost, d, came)
  }
  // (of those with one id only one is kept)
  lose(lost, 'refused', 'documents', got.documents.length - new Set(got.documents.map((d) => d.id)).size)
  // (page styles never come from a file: these are the ones that are not here as they are in it)
  const styles = new Map(cur.styles.map((x) => [x.id as unknown, x]))
  for (const x of lists(raw.styles)) if (!isObj(x) || !styles.has(x.id) || differs(x, styles.get(x.id))) lose(lost, 'refused', 'styles')
  if (!Array.isArray(raw.styles) && !isNone(raw.styles)) lose(lost, 'refused', 'parts')
  const known = ['schemaVersion', 'profiles', 'spaces', 'items', 'archive', 'bookmarks', 'settings', 'documents', 'styles']
  lose(lost, 'refused', 'parts', Object.keys(raw).filter((k) => !known.includes(k) && !isNone(raw[k])).length)
  if (isObj(raw.documents)) lose(lost, 'refused', 'parts', Object.keys(docs).filter((k) => !['folder', 'documents'].includes(k) && !isNone((docs as Record<string, unknown>)[k])).length)
}

/**
 * the entries of a file that is taken that do not come in as they are there: left out, cut short or changed. got is what
 * sanitizeImport made of it, so this work comes after the last refusal, and an error in it keeps no file from coming in.
 * Not counted, among others: the icons of sites; how an address is written; what the file leaves empty; its version; the
 * data folder of a profile; the folder notes were in; the id and the profile of a link rule; the type, date and other
 * fields beside the data of a canvas image, image data that no element shows, and elements that were deleted; how far a
 * canvas was scrolled; and what lathe notes for itself: OWN_NOTES, when a Live Folder was last read and how that failed,
 * which sidebar file a space came from and the folders deleted since, and its windows and first start
 */
export function countLost(raw: Record<string, unknown>, got: ImportedData, cur: PersistedState): Lost {
  const lost: Lost = {}
  try {
    countAll(lost, raw, got, cur)
  } catch (err) {
    console.error('[swyr] counting what an import leaves out', err)
    lost.incomplete = true
  }
  return lost
}
