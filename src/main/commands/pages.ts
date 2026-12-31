// Round 3a page commands: Styles, Site Settings, Reader, History, capture, print and save (copy as Markdown
// and view source are in app.ts). registerPageCommands runs from the builtins; 'pages.start' wires the services to every
// web contents (styles, history, reader state) and to every profile session (permissions).
import { app, clipboard, ClipboardItem, dialog, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Item, PermissionDecision, SiteInfo, SitePermission } from '@shared/types'
import { itemTitle } from '@shared/ops'
import { importFailure } from '@shared/importer'
import type { CommandContext, Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { StyleApplier, PICKER_SCRIPT, saveStyle, siteStyle } from '../styles/Styles'
import { sitePattern, stylesFor } from '../styles/match'
import { History, HISTORY_LIMIT, isPrivateProfileId, type VisitRange } from '../history/History'
import { chosenAddresses } from '../history/rank'
import { arrivedIn } from '../state/tabHistories'
import { defaultHistoryPath, readBrowserHistory, type HistoryBrowser } from '../import/BrowserHistory'
import { readerState, showReader } from '../reader/Reader'
import { SITE_PERMISSIONS, appLinkDecisions, decisions, originOf, setAppLinkDecision, setDecision } from '../sitesettings/SiteSettings'
import { attachPermissions, forgetFrames, frameAnswersFor, removeFrameAnswer, respond as respondPermission } from '../sitesettings/PermissionPrompts'
import { adsAllowedOn, dropStyle, privateSessionOf, putStyle, stylesOf } from '../sitesettings/privateSites'
import { attachScreenShare } from '../sitesettings/ScreenShare'
import { onProfileSession, regularProfiles } from '../profiles/Profiles'
import { blockedOnPage, platformRuntime } from './platform'
import { certificateExceptionFor } from '../security/CertErrors'
import { hostAllowed } from '../adblock/Adblock'
import { isFile, neverAppScheme } from '../security/urlPolicy'
import { reloadPage } from '../dialogs/PageDialogs'
import { pageCanAnswer, runInPage, withinLimit } from './pageRun'
import { fetchDocument, fileAt, noteLoaded, savePageTest, savePageWithin, shownDocument, writeDocument, type SavePageEnd } from './savePage'
import { saveAsTest } from '../downloads/Downloads'
import { pageFileName } from '../downloads/fileNames'
import { shownUrl } from '../views/spareMark'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** what a Clear says when a file it should have cleaned could not be */
export const NOT_ALL_CLEARED = 'Not everything was cleared: some saved copies could not be cleaned and may still name closed tabs or visited pages'
/** what a Clear adds when it removed damaged copies of the state */
export const damagedRemoved = (n: number): string[] => (n ? [`${n} ${n === 1 ? 'damaged copy' : 'damaged copies'} of lathe's saved data removed`] : [])

/** commands the internal pages swyr://styles and swyr://history may run over IPC */
export const PAGE_3A_COMMANDS = [
  'style.save',
  'style.toggle',
  'style.delete',
  'style.list',
  'style.open',
  'style.export',
  'style.import',
  'history.query',
  'history.holds',
  'history.clear',
  'history.remove',
  'history.open',
  'history.visit'
]

interface Services {
  styles: StyleApplier
  history: History
}

let S: Services | null = null
/** web contents showing the Reader view */
const readers = new WeakSet<WebContents>()
/** web contents whose Reader view is being made, and what will come of it: pressed again, it is that one */
const making = new WeakMap<WebContents, Promise<boolean>>()
/** how long a page just turned into Reader is waited for to say that it still is */
const READER_STATE_MS = 2000
/** main-frame navigations of each web contents so far: Reader, turned on after a wait, checks the page is the same */
const navigations = new WeakMap<WebContents, number>()
const PICKER_WORLD = 1032
/** how long Capture waits for the page's picture, and Save Page As for the page to be written */
const CAPTURE_LIMIT_MS = 10000
const SAVE_LIMIT_MS = 30000
/** how long it waits for the server of a document that is no page to answer, and then for each next part of it */
const DOCUMENT_LIMIT_MS = 50000
/** what the person is told of a Save Page As on a document that is no page */
function documentTold({ result, name, unmarked }: SavePageEnd & { unmarked?: boolean }): string {
  if (result === 'saved') return unmarked ? 'Document saved, but it could not be marked as a download, so macOS will not check it as one' : 'Document saved'
  if (result === 'taken') return `The document was not saved: ${name} is already there, and it was not replaced`
  if (result === 'late') return 'The document stopped coming, so nothing was saved'
  return 'The document could not be saved'
}
/** what the person is told of a Save Page As */
function saveTold({ result, name }: SavePageEnd): string {
  if (result === 'saved') return name ? `Page saved, with its files in the folder ${name}` : 'Page saved'
  if (result === 'changed') return 'The page changed while the save panel was open, so it was not saved'
  if (result === 'taken') return `The page was not saved: ${name} is already there, and it was not replaced`
  if (result === 'late') return 'The page did not finish saving, so nothing was saved'
  return 'The page could not be saved'
}
/** the element picker must start this soon; then it waits for the click (or Escape) up to the longer limit */
const PICKER_START_MS = 5000
const PICKER_LIMIT_MS = 10 * 60 * 1000
const STYLE_CODE_PREFIX = 'swyr-style:'

export function historyService(): History | null {
  return S?.history ?? null
}

function start(core: Core): Services {
  if (S) return S
  const styles = new StyleApplier(core)
  const history = new History()
  S = { styles, history }
  app.on('web-contents-created', (_e, wc) => {
    styles.watch(wc)
    history.watch(wc)
    wc.on('did-navigate', (_e, url) => {
      navigations.set(wc, (navigations.get(wc) ?? 0) + 1)
      noteLoaded(wc, url)
      if (!readers.has(wc)) return
      readers.delete(wc)
      setReader(core, wc, false)
    })
    wc.on('did-navigate-in-page', (_e, _url, isMainFrame) => {
      if (isMainFrame) void movedOn(core, wc).catch(() => undefined)
    })
  })
  onProfileSession((ses, profile) => {
    attachPermissions(core, ses, Boolean(profile.incognito))
    attachScreenShare(core, ses)
  })
  return S
}

/**
 * a page in Reader moved within itself. Moved to another address, it has put its own content back (Reader.ts): it is not
 * loaded, and Reader has ended. Where that came too late, after the site drew, it is loaded at its address
 */
async function movedOn(core: Core, wc: WebContents): Promise<void> {
  if (!readers.has(wc)) return
  const now = await readerState(wc)
  if (now === 'shown' || wc.isDestroyed() || !readers.delete(wc)) return
  S?.styles.suspend(wc, false)
  setReader(core, wc, false)
  if (now === 'late') reloadPage(wc, false, false)
}

async function makeReader(core: Core, w: SwyrWindow, wc: WebContents): Promise<boolean> {
  const nav = navigations.get(wc) ?? 0
  const ok = await showReader(wc)
  // test runs may hold the answer back, to navigate meanwhile
  if (core.test && Number(process.env.SWYR_TEST_READER_WAIT_MS) > 0) await new Promise((r) => setTimeout(r, Number(process.env.SWYR_TEST_READER_WAIT_MS)))
  // the page navigated (or went) while Reader was being made: the new page is not in Reader and keeps its styles
  if (wc.isDestroyed() || (navigations.get(wc) ?? 0) !== nav) return false
  if (ok === 'no page' || ok === 'late') {
    w.toast('This page did not answer; try Reader again once it has loaded')
    return false
  }
  if (!ok) {
    w.toast('This page has no article to show in Reader')
    return false
  }
  // the page went on to another address within itself meanwhile, which ended Reader (movedOn)
  const now = await withinLimit(readerState(wc).catch(() => 'gone' as const), READER_STATE_MS, 'shown')
  if (now === 'gone' || wc.isDestroyed() || (navigations.get(wc) ?? 0) !== nav) return false
  if (now === 'late') {
    reloadPage(wc, false, false)
    return false
  }
  readers.add(wc)
  S?.styles.suspend(wc)
  setReader(core, wc, true)
  return true
}

function setReader(core: Core, wc: WebContents, on: boolean): void {
  for (const w of core.windows) {
    const id = w.tabs.idOf(wc)
    const rt = id ? w.tabs.runtime.get(id) : undefined
    if (rt) rt.reader = on
  }
  core.scheduleBroadcast()
}

/** the item, as the window shows it, and page of the focused tab (or focused pane) */
function active(w: SwyrWindow | undefined): { item: Item | undefined; wc: WebContents | undefined } {
  if (!w) return { item: undefined, wc: undefined }
  return { item: w.shownTab(), wc: w.activeContents() }
}

/**
 * the session whose answers for sites a command reads or changes: that of the page in front, and in a private window with
 * no page there still the private one. Without a session they are the saved answers of the regular profiles
 */
function answersOf(core: Core, w: SwyrWindow | undefined): Session | undefined {
  return active(w).wc?.session ?? privateSessionOf(core, w) ?? undefined
}

function pageUrl(w: SwyrWindow | undefined): string {
  const { item, wc } = active(w)
  return (wc && !wc.isDestroyed() ? shownUrl(wc) : '') || item?.url || ''
}

/**
 * the profile whose history a window offers and clears: the one it shows, whatever the page that asks names. A private
 * window keeps none of its own and has that of the regular profiles; a command without a window has the one it names
 */
function historyProfile(w: SwyrWindow | undefined, asked: unknown): string | undefined {
  return w && !w.incognito ? w.space().profileId : str(asked)
}

/** the history lists of that profile (History.listsFor), or of the one a command without a window names (none: all) */
function historyLists(core: Core, w: SwyrWindow | undefined, asked: unknown): string | string[] | undefined {
  const profileId = historyProfile(w, asked)
  return profileId && w && !w.incognito ? start(core).history.listsFor(profileId, core.store.state.profiles.map((x) => x.id)) : profileId
}

/** the addresses the person chose (history/rank.ts) in the regular profiles whose history is searched, none of a private window */
function chosenPages(core: Core, lists: string | readonly string[] | undefined): string[] {
  const s = core.store.state
  const ids = s.profiles.filter((x) => !x.incognito && (lists === undefined || (typeof lists === 'string' ? lists === x.id : lists.includes(x.id)))).map((x) => x.id)
  return chosenAddresses(s.bookmarks ?? [], s.items, new Set(ids))
}

/** an address typed, or a page picked in the command bar, is about to be opened in a tab of a profile: its visit is marked as typed (none in a private window) */
export function noteTypedVisit(core: Core, profileId: string, url: string): void {
  if (core.store.state.profiles.some((x) => x.id === profileId && !x.incognito)) start(core).history.noteTyped(profileId, url)
}

/** whether a URL is in the history a window offers (the IPC guard asks before it lets swyr://history reopen a local file) */
export function historyHas(core: Core, w: SwyrWindow | undefined, url: string): boolean {
  return start(core).history.has(url, historyLists(core, w, undefined))
}

/** open an internal page in this space: reuse a tab already on it, else a new Today tab */
function openPage(ctx: CommandContext, base: string, url = base): unknown {
  const { core, w } = ctx
  if (!w) return undefined
  const space = w.space()
  const existing = core.store.state.items.find((i) => i.kind === 'tab' && i.spaceId === space.id && w.lists(i) && w.asShown(i).url.startsWith(base))
  if (existing) {
    if (w.asShown(existing).url !== url) return core.commands.run('tab.navigate', { itemId: existing.id, url }, w).then(() => existing.id)
    w.activate(existing.id)
    return existing.id
  }
  return core.commands.run('tab.new', { url }, w)
}

function toggleOverlay(w: SwyrWindow | undefined, kind: 'siteSettings' | 'stylePanel', p: Record<string, unknown>): boolean {
  if (!w) return false
  const open = typeof p.show === 'boolean' ? p.show : w.overlayState?.kind !== kind
  if (open) w.openOverlay({ kind })
  else if (w.overlayState?.kind === kind) w.closeOverlay()
  return open
}

function captureDir(core: Core): string {
  return core.test ? path.join(app.getPath('userData'), 'captures') : path.join(os.homedir(), 'Pictures', 'swyr Captures')
}

function stamp(d = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} at ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`
}

function siteInfo(core: Core, w: SwyrWindow | undefined): SiteInfo {
  const { item, wc } = active(w)
  const url = pageUrl(w)
  const origin = originOf(url)
  let host = ''
  try {
    const u = new URL(url)
    host = u.protocol === 'file:' ? 'Local file' : u.hostname
  } catch {
    /* not a URL */
  }
  const web = /^(https?|file):/i.test(url)
  const s = core.store.state
  const own = privateSessionOf(core, w)
  const ses = answersOf(core, w)
  const plat = platformRuntime()
  // this window's own page: another window's page of the same pinned tab or favorite has a count of its own
  const blocked = item && wc ? blockedOnPage(wc) : { count: 0, hosts: [] }
  const profileId = item?.profileId ?? w?.space().profileId
  const bareHost = host.replace(/^www\./, '')
  return {
    itemId: item?.id ?? null,
    url,
    origin,
    host,
    title: item ? itemTitle(item) : '',
    favicon: item?.favicon ?? null,
    web,
    adblockEnabled: s.settings.adblock !== false,
    adblockAllowed: Boolean(bareHost && /^https?:/i.test(url) && hostAllowed(bareHost, adsAllowedOn(core, own))),
    blockedCount: blocked.count,
    blocked: blocked.hosts,
    certificateException: Boolean(wc && !wc.isDestroyed() && certificateExceptionFor(wc.session, url)),
    requestBlocking: profileId ? plat.requestBlocking?.[profileId] : undefined,
    styles: web ? stylesFor(stylesOf(core, own), url, false) : [],
    zoom: wc && !wc.isDestroyed() ? wc.getZoomLevel() : 0,
    permissions: origin ? decisions(core, origin, ses) : {},
    appLinks: origin
      ? Object.entries(appLinkDecisions(core, origin, ses))
          .map(([scheme, decision]) => ({ scheme, decision }))
          .sort((a, b) => a.scheme.localeCompare(b.scheme))
      : [],
    frames: frameAnswersFor(wc, origin),
    extensions: plat.extensions
      .filter((e) => e.enabled && e.profileId === profileId)
      .map((e) => ({ id: e.id, name: e.name, iconDataUrl: e.iconDataUrl }))
  }
}

/** the confirmation before a shared style with JavaScript is installed; headless test runs answer yes */
/** test runs (SWYR_TEST=1) never show the install question: answers come from this queue (none left: Install) */
export const styleImportTest = {
  answers: [] as Array<'install' | 'cancel'>,
  log: [] as Array<{ message: string; detail: string; buttons: string[]; defaultButton: string; installed: boolean }>
}

/** decode css escapes and drop comments, so an escaped or split url( or @import is still seen */
function plainCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ')
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_m, hex: string) => {
      const n = parseInt(hex, 16)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd'
    })
    .replace(/\\([^\n])/g, '$1')
}

/**
 * what a style's css loads from servers (the @import and url( targets, and the files an image-set or src( names) that
 * are not data: urls; '' for a target that could not be read
 */
export function remoteCssTargets(css: string): string[] {
  const text = plainCss(css)
  const out: string[] = []
  const add = (t: string): void => {
    const v = t.trim().replace(/^["']|["']$/g, '').trim()
    if (!/^data:/i.test(v)) out.push(v)
  }
  for (const m of text.matchAll(/@import\s*(?:url\(\s*)?(["']?)([^"')\s;]*)/gi)) add(m[2])
  for (const m of text.matchAll(/\b(?:url|src)\(\s*(["']?)([^"')\s]*)/gi)) add(m[2])
  for (const m of text.matchAll(/image-set\(([^)]*)\)/gi)) for (const q of m[1].matchAll(/(["'])(.*?)\1/g)) add(q[2])
  return [...new Set(out)]
}

/** control characters and line breaks, which a value from a code never brings into the question */
const isControl = (ch: string): boolean => {
  const c = ch.charCodeAt(0)
  return c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
}
const hasControl = (v: string): boolean => [...v].some(isControl)

/** a value from a code as the question shows it: control characters gone, whitespace collapsed, cut to max */
function shownValue(v: string, max: number): string {
  const clean = [...v].map((ch) => (isControl(ch) ? ' ' : ch)).join('').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}...` : clean
}

/** the longest site pattern a code may carry (a host name is at most 253 characters) */
const MAX_CODE_PATTERN = 253

/** the server names a style's css loads from, for the question (relative targets load from the site itself) */
function remoteHosts(targets: string[]): string[] {
  const hosts = new Set<string>()
  for (const t of targets) {
    try {
      const u = new URL(t.startsWith('//') ? `https:${t}` : t)
      if (u.host) hosts.add(u.host)
    } catch {
      /* relative or unreadable: counted, not named */
    }
  }
  return [...hosts]
}

/** the longest hidden-element selector a style keeps */
export const MAX_HIDDEN_SELECTOR = 500

/**
 * a hidden-element selector from a shared code, kept only when it is a plain selector: no at-rule, declaration or
 * block characters, no escapes, no comment, nothing that loads a file (url(, src(, image(), at most 500 characters
 */
export function safeHiddenSelector(sel: string): boolean {
  const s = sel.trim()
  return Boolean(s) && s.length <= MAX_HIDDEN_SELECTOR && !/[@;{}\\]/.test(s) && !/url\(|src\(|image\(|\/\*|\*\//i.test(s)
}

/**
 * before a style from a shared code is installed: the question in the window, naming the sites it applies to, and
 * saying plainly when it runs code there and when its css loads files from other servers. Cancel is the default.
 */
async function confirmStyleImport(core: Core, w: SwyrWindow | undefined, hostPattern: string, hasJs: boolean, remote: string[]): Promise<boolean> {
  // the fixed sentences come first; every value from the code follows them, cleaned and cut short
  const hosts = remoteHosts(remote)
  const lines: string[] = []
  if (hasJs) lines.push('This style runs code.')
  if (remote.length) lines.push('Its CSS loads files from other servers.')
  lines.push(`It applies to: ${shownValue(hostPattern, 80)}.`)
  if (hasJs) lines.push('Its code runs on every page it applies to and can read and change anything there, including what you type.')
  if (remote.length) {
    lines.push('Those servers can tell when you open one of those pages.')
    if (hosts.length) {
      const shown = hosts.slice(0, 5).map((h) => shownValue(h, 60))
      lines.push(`Servers: ${shown.join(', ')}${hosts.length > 5 ? ` and ${hosts.length - 5} more` : ''}.`)
    }
  }
  lines.push('Install it only if you trust the person who shared it.')
  const opts = {
    type: hasJs || remote.length ? ('warning' as const) : ('question' as const),
    buttons: [hasJs ? 'Install and Run Code' : 'Install', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: hasJs ? 'Install a style that runs code?' : 'Install this style?',
    detail: lines.join(' ')
  }
  if (core.test) {
    const ok = styleImportTest.answers.shift() !== 'cancel'
    styleImportTest.log.push({ message: opts.message, detail: opts.detail, buttons: opts.buttons, defaultButton: opts.buttons[opts.defaultId], installed: ok })
    return ok
  }
  // only as a sheet on the window it was asked from; with no window there is no question and nothing is installed
  if (!w || w.closed || w.win.isDestroyed()) return false
  const r = await dialog.showMessageBox(w.win, opts)
  return r.response === 0
}

export function registerPageCommands(c: Commands): void {
  c.register('pages.start', ({ core }) => Boolean(start(core)))

  // ----- Styles
  c.register('style.save', ({ core, w }, p) => saveStyle(core, privateSessionOf(core, w), p as Record<string, unknown> & { hostPattern: string }))
  c.register('style.toggle', ({ core, w }, p) => {
    const own = privateSessionOf(core, w)
    const style = stylesOf(core, own).find((s) => s.id === str(p.id))
    if (!style) return false
    const enabled = typeof p.enabled === 'boolean' ? p.enabled : !style.enabled
    putStyle(core, own, { ...style, enabled })
    return enabled
  })
  c.register('style.delete', ({ core, w }, p) => {
    const own = privateSessionOf(core, w)
    const id = str(p.id)
    if (!id || !stylesOf(core, own).some((x) => x.id === id)) return false
    dropStyle(core, own, id)
    return true
  })
  c.register('style.list', ({ core, w }) => stylesOf(core, privateSessionOf(core, w)))
  // sharing: a style travels as a "swyr-style:" code (base64url JSON) that anyone can install
  c.register('style.export', ({ core, w }, p) => {
    const style = stylesOf(core, privateSessionOf(core, w)).find((s) => s.id === str(p.id))
    if (!style) return null
    const { hostPattern, colors, font, fontScale, css, js, hiddenSelectors } = style
    const code = STYLE_CODE_PREFIX + Buffer.from(JSON.stringify({ v: 1, hostPattern, colors, font, fontScale, css, js, hiddenSelectors }), 'utf8').toString('base64url')
    clipboard.writeText(code)
    w?.toast('Style share code copied')
    return code
  })
  c.register('style.import', async ({ core, w }, p) => {
    // (asked before the question: the private window can close while it is up)
    const own = privateSessionOf(core, w)
    const text = (str(p.code) ?? str(p.text) ?? (await clipboard.readText())).trim()
    if (!text.startsWith(STYLE_CODE_PREFIX)) return { error: 'That is not a lathe style code.' }
    try {
      const data = JSON.parse(Buffer.from(text.slice(STYLE_CODE_PREFIX.length), 'base64url').toString('utf8')) as Record<string, unknown>
      const hostPattern = typeof data.hostPattern === 'string' ? data.hostPattern.trim() : ''
      if (!hostPattern) return { error: 'That style code has no site.' }
      // a pattern no site could have is refused outright: no question, nothing installed
      if (hostPattern.length > MAX_CODE_PATTERN || hasControl(hostPattern)) return { error: 'That style code is damaged.' }
      // hidden-element selectors from a code are plain selectors only; the others are never saved
      const hiddenSelectors = Array.isArray(data.hiddenSelectors) ? data.hiddenSelectors.filter((x): x is string => typeof x === 'string' && safeHiddenSelector(x)) : []
      // always asked first: which sites it applies to, whether it runs code there and whether its css loads files from
      // other servers; installed only on a yes
      const hasJs = typeof data.js === 'string' && Boolean(data.js.trim())
      const remote = typeof data.css === 'string' ? remoteCssTargets(data.css) : []
      if (!(await confirmStyleImport(core, w, hostPattern, hasJs, remote))) return { error: 'Not installed.' }
      const style = saveStyle(core, own, { ...data, hiddenSelectors, id: undefined, enabled: true } as unknown as Record<string, unknown> & { hostPattern: string })
      if (!style) return { error: 'That style code has no site.' }
      w?.toast(`Installed a style for ${style.hostPattern}`)
      return style
    } catch {
      return { error: 'That style code is damaged.' }
    }
  })
  c.register('style.forActiveSite', ({ core, w }) => {
    const url = pageUrl(w)
    return /^(https?|file):/i.test(url) ? stylesFor(stylesOf(core, privateSessionOf(core, w)), url, false) : []
  })
  c.register('style.siteDefaults', ({ w }) => ({ hostPattern: sitePattern(pageUrl(w)), url: pageUrl(w) }))
  c.register('style.pickElement', async ({ core, w }) => {
    const { wc } = active(w)
    const url = pageUrl(w)
    if (!w || !wc || !/^(https?|file):/i.test(url)) return null
    const own = privateSessionOf(core, w)
    if (w.overlayState && w.overlayState.kind !== 'toast') w.closeOverlay()
    wc.focus()
    const picked = await runInPage<string | null>(wc, PICKER_SCRIPT, { limitMs: PICKER_LIMIT_MS, startLimitMs: PICKER_START_MS, changesPage: true, world: PICKER_WORLD, gesture: true })
    const selector = picked.ok ? picked.value : null
    if (typeof selector !== 'string' || !selector) return null
    const style = siteStyle(core, own, url)
    if (!style) return null
    saveStyle(core, own, { id: style.id, hostPattern: style.hostPattern, enabled: true, hiddenSelectors: [...style.hiddenSelectors, selector] })
    w.toast('Element hidden')
    return selector
  })
  c.register('style.open', (ctx, p) => {
    const id = str(p.id)
    return openPage(ctx, 'swyr://styles', id ? `swyr://styles/${encodeURIComponent(id)}` : 'swyr://styles')
  })
  c.register('style.panel', ({ w }, p) => toggleOverlay(w, 'stylePanel', p))
  c.register('style.edit', async (ctx) => {
    // "Edit code" from the panel: the site's style in the code editor
    const style = siteStyle(ctx.core, privateSessionOf(ctx.core, ctx.w), pageUrl(ctx.w))
    if (!style) return false
    ctx.w?.closeOverlay(false)
    return ctx.core.commands.run('style.open', { id: style.id }, ctx.w)
  })

  // ----- Site Settings
  c.register('siteSettings.open', ({ w }, p) => toggleOverlay(w, 'siteSettings', p))
  c.register('siteSettings.info', ({ core, w }) => siteInfo(core, w))
  c.register('siteSettings.setPermission', ({ core, w }, p) => {
    const origin = str(p.origin) ?? originOf(pageUrl(w))
    const perm = str(p.permission) as SitePermission | undefined
    if (!origin || !perm || !SITE_PERMISSIONS.includes(perm)) return false
    const value = p.value === 'allow' || p.value === 'deny' ? (p.value as PermissionDecision) : null
    const ses = answersOf(core, w)
    setDecision(core, origin, perm, value, ses)
    return decisions(core, origin, ses)
  })
  c.register('siteSettings.resetPermissions', ({ core, w }, p) => {
    const origin = str(p.origin) ?? originOf(pageUrl(w))
    if (!origin) return false
    const ses = answersOf(core, w)
    for (const perm of Object.keys(decisions(core, origin, ses)) as SitePermission[]) setDecision(core, origin, perm, null, ses)
    for (const scheme of Object.keys(appLinkDecisions(core, origin, ses))) setAppLinkDecision(core, origin, scheme, null, ses)
    // and what was answered for it in a frame on another page, or for frames on its own
    forgetFrames(origin, ses)
    return true
  })
  // one answer given for a site in a frame on another site's page, in this tab's profile: forget it
  c.register('siteSettings.removeFrame', ({ w }, p) => {
    const site = str(p.site)
    const permission = str(p.permission) as SitePermission | undefined
    const scheme = str(p.scheme)
    if (!site || typeof p.page !== 'string' || (permission === undefined) === (scheme === undefined)) return false
    return removeFrameAnswer(active(w).wc, { site, page: p.page, permission, scheme })
  })
  // one remembered app link answer (a site and a link scheme): change it, or forget it (value null)
  c.register('siteSettings.setAppLink', ({ core, w }, p) => {
    // only a web origin in its exact form and a plain scheme; an Allow for a never-handed-off scheme is refused
    const origin = p.origin === undefined ? originOf(pageUrl(w)) : str(p.origin)
    const scheme = str(p.scheme)
    if (!origin || !scheme || scheme !== scheme.toLowerCase()) return false
    if (p.value !== undefined && p.value !== null && p.value !== 'allow' && p.value !== 'deny') return false
    if (p.value === 'allow' && neverAppScheme(scheme)) return false
    const value = p.value === 'allow' || p.value === 'deny' ? (p.value as PermissionDecision) : null
    const ses = answersOf(core, w)
    if (!setAppLinkDecision(core, origin, scheme, value, ses)) return false
    return appLinkDecisions(core, origin, ses)
  })
  // the permission prompt in the overlay: Allow or Block for the request on screen
  c.register('permission.respond', ({ w }, p) => {
    if (typeof p.allow !== 'boolean') return false
    return respondPermission(w, p.allow, str(p.promptId), p.remember !== false, str(p.sourceId))
  })
  c.register('siteSettings.clearData', async ({ w }) => {
    const { wc } = active(w)
    const origin = originOf(pageUrl(w))
    if (!wc || !/^https?:/i.test(origin)) return false
    await wc.session.clearStorageData({ origin })
    w?.toast(`Cleared cookies and site data for ${new URL(origin).hostname}`)
    return true
  })
  c.register('siteSettings.setAdblock', async ({ core, w }, p) => {
    let host = ''
    try {
      host = new URL(pageUrl(w)).hostname.replace(/^www\./, '')
    } catch {
      /* not a URL */
    }
    if (!host) return false
    // allow = ads allowed on this site (blocking off)
    return core.commands.run('adblock.allowSite', { host, allow: p.allow === true }, w)
  })

  // ----- Reader
  c.register('page.readerMode', async ({ core, w }, p) => {
    const { item, wc } = active(w)
    if (!w || !item || !wc || wc.isDestroyed()) return false
    const on = readers.has(wc)
    const want = typeof p.enabled === 'boolean' ? p.enabled : !on
    if (want === on) return on
    if (!want) {
      // the reload ends Reader (see did-navigate above); a page that asks to stay and is kept stays in Reader
      reloadPage(wc)
      return false
    }
    if (!/^(https?|file):/i.test(wc.getURL())) {
      w.toast('Reader is available on web pages')
      return false
    }
    const pending = making.get(wc) ?? makeReader(core, w, wc).finally(() => making.delete(wc))
    making.set(wc, pending)
    return pending
  })

  // ----- page actions
  c.register('page.capture', async ({ core, w }, p) => {
    const { wc } = active(w)
    if (!w || !pageCanAnswer(wc)) return false
    // a page asleep, hung or crashed meanwhile gives no picture in time: nothing is saved or copied
    const image = await withinLimit(wc.capturePage(undefined, { stayHidden: true }), CAPTURE_LIMIT_MS, null).catch(() => null)
    if (!image || image.isEmpty()) return false
    const toClipboard = p.toClipboard === true
    let file: string | null = null
    if (str(p.path) || !toClipboard) {
      file = str(p.path) ? path.resolve(str(p.path)!.replace(/^~(?=$|\/)/, os.homedir())) : path.join(captureDir(core), `lathe Capture ${stamp()}.png`)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, image.toPNG())
    }
    if (toClipboard) await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })])
    w.toast(file && toClipboard ? 'Capture saved and copied' : file ? `Capture saved to ${path.basename(path.dirname(file))}` : 'Capture copied')
    return file ?? true
  })
  c.register('page.print', ({ core, w }) => {
    const { wc } = active(w)
    if (!wc) return false
    if (core.test) return 'skipped in test mode'
    wc.print({}, (ok, reason) => {
      if (!ok && reason && reason !== 'Print job canceled') console.error('[swyr] print failed', reason)
    })
    return true
  })
  c.register('page.saveAs', async ({ core, w }, p) => {
    const { item, wc } = active(w)
    if (!w || !wc || !item || !pageCanAnswer(wc)) return false
    const nav = navigations.get(wc) ?? 0
    let file = str(p.path)
    const asked = !file
    // test runs show no panel: the stand-in of the download panels takes its place when one is asked for
    if (asked && core.test && !saveAsTest.hold) return 'skipped in test mode'
    const askWhere = async (name: string, filters?: Electron.FileFilter[]): Promise<string | undefined> => {
      const suggested = path.join(app.getPath('downloads'), name)
      if (core.test) return (await saveAsTest.show(w.win.id, suggested).answer) ?? undefined
      const res = await dialog.showSaveDialog({ title: 'Save Page As', defaultPath: suggested, ...(filters ? { filters } : {}) })
      return res.canceled ? undefined : res.filePath
    }
    const placeOf = (chosen: string): string => path.resolve(chosen.replace(/^~(?=$|\/)/, os.homedir()))
    const testLimit = core.test ? Number(process.env.SWYR_TEST_SAVE_LIMIT_MS) || 0 : 0
    // a document that is no page (a PDF, a picture) is fetched again. It is the one the tab shows now: where the tab goes
    // from here on does not matter to it
    const doc = await shownDocument(wc)
    if (wc.isDestroyed()) return false
    document: if (doc) {
      const refuse = (told: string): false => {
        if (core.test) savePageTest.log.push({ target: '', result: 'failed', told })
        w.notice(told)
        return false
      }
      if ((navigations.get(wc) ?? 0) !== nav) return refuse('The page changed before it was saved, so it was not saved')
      if ('refused' in doc) return refuse(doc.refused)
      const limit = testLimit > 0 ? testLimit : DOCUMENT_LIMIT_MS
      const recorded = wc.session.isPersistent()
      const closed = 'The tab was closed before the document was saved, so nothing was saved'
      // a closed tab ends the request and what is not saved yet, so a private window's document does not go on without it
      const over = new AbortController()
      const stop = (): void => over.abort()
      wc.once('destroyed', stop)
      try {
        const coming = await fetchDocument(wc.session, doc, limit, over)
        if (wc.isDestroyed()) return refuse(closed)
        if (typeof coming === 'string') return refuse(coming)
        // a page after all
        if (!coming) break document
        file ??= await askWhere(coming.name)
        if (!file) return false
        if (wc.isDestroyed()) return refuse(closed)
        const target = placeOf(file)
        // (as for a page, below)
        const there = asked ? fileAt(target) : undefined
        const end = await writeDocument(coming, target, recorded, limit, there?.isDirectory() ? undefined : there).catch(() => ({ result: 'failed' as const }))
        const told = documentTold(end)
        if (core.test) savePageTest.log.push({ target, result: end.result, told })
        if (told === 'Document saved') w.toast(told)
        else w.notice(told)
        return end.result === 'saved' ? target : false
      } finally {
        stop()
        if (!wc.isDestroyed()) wc.off('destroyed', stop)
      }
    }
    file ??= await askWhere(pageFileName(itemTitle(item)), [{ name: 'Web Page', extensions: ['html'] }])
    if (!file) return false
    const target = placeOf(file)
    // the page may have gone, crashed or stopped answering while the panel was open; a save that fails, does not
    // finish in time, or reports success without writing the file (a folder that cannot be made) says so instead
    // of leaving the command unanswered or claiming a saved page. A save past its limit is stopped and leaves no
    // file (see savePage.ts); the person is told once. Where the tab loaded a page while the panel was open, what is
    // there now is not what the person asked to save
    let end: SavePageEnd
    try {
      // the save panel asks about a file it finds at the path, so what is there now counts as agreed on; about a path that
      // came with the command nobody was asked
      const there = asked ? fileAt(target) : undefined
      const limit = testLimit > 0 ? testLimit : SAVE_LIMIT_MS
      if (wc.isDestroyed()) end = { result: 'failed' }
      else if ((navigations.get(wc) ?? 0) !== nav) end = { result: 'changed' }
      else end = await savePageWithin(wc, target, p.format === 'HTMLOnly' ? 'HTMLOnly' : 'HTMLComplete', limit, there?.isDirectory() ? undefined : there)
    } catch (err) {
      if (!core.test) console.error('[swyr] save page failed', err)
      end = { result: 'failed' }
    }
    const { result } = end
    const told = saveTold(end)
    if (core.test) savePageTest.log.push({ target, result, told })
    if (result === 'changed' || end.name) w.notice(told)
    else if (!w.win.isDestroyed()) w.toast(told)
    return result === 'saved' ? target : false
  })

  // ----- History
  c.register('history.query', ({ core, w }, p) => {
    const h = start(core).history
    const limit = typeof p.limit === 'number' && Number.isFinite(p.limit) ? Math.max(1, Math.min(5000, Math.floor(p.limit))) : 100
    const asker = str(p.asker)?.slice(0, 64)
    // the command bar: the best matches for what is typed, not the newest
    if (p.ranked === true) {
      const query = str(p.query) ?? ''
      const lists = historyLists(core, w, p.profileId)
      return h.suggest(query, Math.min(limit, 50), lists, query.trim() ? chosenPages(core, lists) : [], asker)
    }
    return h.query({ query: str(p.query) ?? '', limit, profiles: historyLists(core, w, p.profileId), dedupe: p.dedupe !== false, asker })
  })
  /** whether Clear History has something to take, also what the page has no row for */
  c.register('history.holds', ({ core, w }, p) => start(core).history.holds(historyLists(core, w, p.profileId)))
  // a time range: from (inclusive) and to (exclusive), ms; History's Clear uses from (the last hour, day, week...),
  // a row's remove the bounds of its day
  const range = (p: Record<string, unknown>): VisitRange => {
    const t = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    return { from: t(p.from), to: t(p.to) }
  }
  c.register('history.clear', ({ core, w }, p) => {
    const r = range(p)
    const { history } = start(core)
    const all = r.from === undefined && r.to === undefined
    const profileId = historyProfile(w, p.profileId)
    const profiles = profileId ? [profileId] : core.store.state.profiles.filter((x) => !x.incognito).map((x) => x.id)
    const { removed: n, failed } = history.clear(historyLists(core, w, p.profileId), r)
    // the pages open tabs can go Back and Forward to: all of them, or those arrived at in the range, whether or not the
    // history lists them (it keeps one visit of a page that changes its address, and none of a page that failed)
    const tabs = profiles.map((id) => core.clearTabHistories(all ? () => true : arrivedIn(r), id))
    const copies = tabs.reduce((sum, t) => sum + t.copies, 0)
    const done = failed || tabs.some((t) => t.failed) ? NOT_ALL_CLEARED : all ? 'History cleared' : n === 1 ? '1 visit removed' : `${n} visits removed`
    w?.toast([done, ...damagedRemoved(copies)].join('; '))
    return n
  })
  c.register('history.remove', ({ core, w }, p) => {
    const url = str(p.url)
    if (!url) return 0
    const profileId = historyProfile(w, p.profileId)
    const n = start(core).history.remove(url, historyLists(core, w, p.profileId), range(p))
    // that address leaves the Back and Forward pages of every tab; a tab showing it now keeps it, and can go
    // back to it once it goes on. A damaged copy of the state stays: it can be the last one
    // of the person's tabs, and one row was removed, not the history
    if (core.clearTabHistories((page) => page.url === url, profileId, true).failed) w?.toast(NOT_ALL_CLEARED)
    return n
  })
  c.register('history.open', (ctx) => openPage(ctx, 'swyr://history'))
  // the history page reopens a visit; a local file only opens when it really is in the history the window offers
  c.register('history.visit', ({ core, w }, p) => {
    const url = str(p.url)
    if (!url || !w) return false
    if (isFile(url) && !historyHas(core, w, url)) return false
    return core.commands.run('tab.new', { url }, w)
  })
  c.register('import.history', async ({ core, w }, p) => {
    const browsers: HistoryBrowser[] = ['chrome', 'edge', 'brave', 'firefox', 'safari']
    const browser = browsers.find((b) => b === str(p.browser)) ?? 'chrome'
    let file = str(p.path) ?? defaultHistoryPath(browser) ?? undefined
    if (!str(p.path) && !core.test && (!file || !fs.existsSync(file))) {
      const res = await dialog.showOpenDialog({ title: 'Choose a browser history file', buttonLabel: 'Import', properties: ['openFile', 'showHiddenFiles'] })
      if (res.canceled || !res.filePaths[0]) return null
      file = res.filePaths[0]
    }
    if (!file) return { error: 'No history file was found for that browser.' }
    // a private window's profile keeps nothing: history imported there goes to the first regular profile, as an
    // import of spaces or bookmarks from a private window does
    const s = core.store.state
    const asked = str(p.profileId) ?? w?.space().profileId
    const askedProfile = asked ? s.profiles.find((x) => x.id === asked) : undefined
    const isPrivate = Boolean(askedProfile?.incognito) || Boolean(asked && isPrivateProfileId(asked))
    const profileId = asked && !isPrivate ? asked : regularProfiles(s)[0]?.id
    if (!profileId) return { error: 'There is no profile to import into.' }
    const { history } = start(core)
    const have = history.visits(profileId)
    let read: ReturnType<typeof readBrowserHistory>
    try {
      read = readBrowserHistory(file, have, HISTORY_LIMIT - have.length)
    } catch (err) {
      return { error: importFailure(err, { missing: 'No history file was found at that path.', wrong: 'That file is not a browser history database.' }) }
    }
    const { format, visits, found } = read
    const done = history.importVisits(profileId, visits)
    const added = done.added
    const leftOut = read.leftOut + done.leftOut
    const [some, out, most] = [added, leftOut, HISTORY_LIMIT].map((n) => n.toLocaleString('en-US'))
    if (!leftOut) w?.toast(`Imported ${some} history entries`)
    else if (added) w?.notice(`Imported ${some} history entries; ${out} older ones were left out, as history holds ${most}`)
    else w?.notice(`Nothing was imported: history is full at ${most} entries, and ${out} of the file were left out`)
    // loaded: the rows taken out of the file, for the tests
    return { browser, format, visits: found, added, leftOut, profileId, ...(core.test ? { loaded: visits.length } : {}) }
  })

  void c.run('pages.start')
}
