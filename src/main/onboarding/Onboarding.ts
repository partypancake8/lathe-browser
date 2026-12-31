// First-run onboarding: swyr://onboarding opens as the first window's active Today tab until it is finished.
import { dialog } from 'electron'
import fs from 'node:fs'
import type { ArchiveAfter, Item, OnboardingCompletePayload } from '@shared/types'
import { IMPORTS, bookmarksImported, importFailure, noBookmarks } from '@shared/importer'
import { onlySpace, regularSpaces, siblingsOf, spaceById, spacesOn } from '@shared/ops'
import { baseColor, isDark } from '@shared/theme'
import { newId } from '../util/id'
import { makeItem } from '../commands/builtins'
import type { CommandContext, Commands } from '../commands/Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { CHROME_BOOKMARKS_PATH, readChromeBookmarks, type BookmarkNode, type ParsedBookmarks } from './ChromeBookmarks'
import { SAFARI_BOOKMARKS_PATH, firefoxPlacesPath, readFirefoxBookmarks, readSafariBookmarks } from '../import/OtherBookmarks'
import { startLoad } from '../dialogs/PageDialogs'

export const ONBOARDING_URL = 'swyr://onboarding'
const NEWTAB_URL = 'swyr://newtab'
const ARCHIVE_CHOICES: ArchiveAfter[] = ['12h', '24h', '7d', '30d', 'never']
const HEX = /^#[0-9a-f]{6}$/i

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export function needsOnboarding(core: Core): boolean {
  return core.store.state.settings.onboarded !== true && process.env.SWYR_SKIP_ONBOARDING !== '1'
}

/** called once at startup, after the first window exists */
export function startOnboarding(core: Core): void {
  if (!needsOnboarding(core)) return
  void core.commands.run('onboarding.open', {}, core.first()).catch((err) => console.error('[swyr] onboarding', err))
}

function isOnboardingItem(i: Item): boolean {
  return i.url.startsWith(ONBOARDING_URL)
}

/** the space bookmarks and onboarding choices go to: the window's space unless it is private */
function targetSpace(core: Core, w: SwyrWindow | undefined, spaceId?: string) {
  const s = core.store.state
  const explicit = spaceById(s, spaceId)
  if (explicit && !explicit.incognito) return explicit
  const current = w?.space()
  if (current && !current.incognito) return current
  return regularSpaces(s)[0]
}

function addBookmarks(core: Core, spaceId: string, profileId: string, nodes: BookmarkNode[], title: string): string {
  const s = core.store.state
  const now = Date.now()
  const rootOrder = siblingsOf(s, { section: 'pinned', spaceId, profileId, parentId: null }).reduce((m, i) => Math.max(m, i.order), -1) + 1
  const base = (p: Partial<Item> & Pick<Item, 'kind' | 'order' | 'url' | 'title'>): Item => ({
    id: newId(p.kind === 'folder' ? 'folder' : 'tab'),
    spaceId,
    profileId,
    parentId: null,
    section: 'pinned',
    customTitle: null,
    pinnedUrl: null,
    favicon: null,
    createdAt: now,
    lastActiveAt: 0,
    ...p
  })
  const root = base({ kind: 'folder', order: rootOrder, url: '', title, collapsed: false })
  core.store.update((st) => {
    st.items.push(root)
    const add = (list: BookmarkNode[], parentId: string): void => {
      list.forEach((n, i) => {
        if (n.kind === 'folder') {
          const f = base({ kind: 'folder', order: i, url: '', title: n.title, parentId, collapsed: true })
          st.items.push(f)
          add(n.children, f.id)
        } else {
          st.items.push(base({ kind: 'tab', order: i, url: n.url, pinnedUrl: n.url, title: n.title, parentId }))
        }
      })
    }
    add(nodes, root.id)
  })
  return root.id
}

/** the toast of an import of bookmarks; one that left some out stays longer, and waits for what is open over the page */
function tellImported(core: Core, w: SwyrWindow | undefined, { links, leftOut, tooDeep }: ParsedBookmarks): void {
  const told = bookmarksImported(links, leftOut, tooDeep)
  if (leftOut) w?.notice(told)
  else if (!core.test) w?.toast(told)
}

/**
 * an import that throws answers { error } like one that fails, and one asked for with `tell` says in its window why it
 * failed. A page that shows the answer itself asks without it
 */
function tellFailures(c: Commands): void {
  for (const name of IMPORTS) {
    c.wrap(name, (run) => async (ctx, p) => {
      let r: unknown
      try {
        r = await run(ctx, p)
      } catch (err) {
        console.error('[swyr] ' + name, err)
        r = { error: 'The import stopped before it was done.' }
      }
      const error = r && typeof r === 'object' && 'error' in r ? r.error : undefined
      if (p.tell === true && typeof error === 'string') (ctx.w && !ctx.w.gone() ? ctx.w : ctx.core.current())?.notice(error)
      return r
    })
  }
}

/** the bookmarks of a file into one folder in Pinned, and the answer of the command */
function takeBookmarks({ core, w }: CommandContext, p: Record<string, unknown>, parsed: ParsedBookmarks, title: string): object {
  if (!parsed.links) return { error: noBookmarks(parsed.tooDeep) }
  const space = targetSpace(core, w, str(p.spaceId))
  if (!space) return { error: 'There is no space to import into.' }
  const folderId = addBookmarks(core, space.id, space.profileId, parsed.nodes, str(p.title) ?? title)
  tellImported(core, w, parsed)
  return { bookmarks: parsed.links, folders: parsed.folders, leftOut: parsed.leftOut, tooDeep: parsed.tooDeep, folderId, spaceId: space.id }
}

export function registerOnboardingCommands(c: Commands): void {
  c.register('onboarding.open', ({ core, w }) => {
    if (!w) return null
    const space = w.space()
    const existing = core.store.state.items.find((i) => i.spaceId === space.id && w.lists(i) && isOnboardingItem(w.asShown(i)))
    if (existing) {
      w.activate(existing.id)
      return existing.id
    }
    return core.commands.run('tab.new', { url: ONBOARDING_URL, title: 'Welcome to lathe' }, w)
  })

  c.register('onboarding.complete', ({ core }, p) => {
    const choice = p as OnboardingCompletePayload
    const colors = Array.isArray(choice.themeColors) ? choice.themeColors.filter((x) => typeof x === 'string' && HEX.test(x)).slice(0, 3) : []
    const archiveAfter = ARCHIVE_CHOICES.includes(choice.archiveAfter as ArchiveAfter) ? (choice.archiveAfter as ArchiveAfter) : undefined
    const first = spacesOn(core.store.state) ? regularSpaces(core.store.state)[0] : onlySpace(core.store.state)
    core.store.update((s) => {
      if (first && colors.length) first.theme = { ...first.theme, colors: colors.map((x) => x.toLowerCase()) }
      if (typeof choice.adblock === 'boolean') s.settings.adblock = choice.adblock
      if (archiveAfter) s.settings.archiveAfter = archiveAfter
      s.settings.onboarded = true
      // picked web apps become Favorites of the first space's profile (skipping ones already there)
      const picks = Array.isArray(choice.favorites) ? choice.favorites.filter((f) => f && typeof f.url === 'string' && /^https:\/\//i.test(f.url)).slice(0, 12) : []
      if (first) {
        for (const f of picks) {
          const exists = s.items.some((i) => i.section === 'favorites' && i.profileId === first.profileId && i.url === f.url)
          if (exists) continue
          const fav = makeItem(s, { url: f.url, section: 'favorites', profileId: first.profileId, title: typeof f.title === 'string' ? f.title.slice(0, 200) : '' })
          fav.pinnedUrl = f.url
          s.items.push(fav)
        }
      }
    })
    // the onboarding tab turns into a new tab page in place
    for (const item of core.store.state.items.filter(isOnboardingItem)) {
      // (a window whose own page of the tab went elsewhere keeps it)
      const at = core.windows.filter((win) => isOnboardingItem(win.asShown(item)))
      core.store.update(() => {
        item.url = NEWTAB_URL
        item.title = 'New Tab'
      })
      for (const win of at) {
        const view = win.tabs.get(item.id)
        if (!view || view.webContents.isDestroyed()) continue
        win.tabs.sentTo(item.id, NEWTAB_URL)
        startLoad(view.webContents, NEWTAB_URL)
      }
    }
    for (const win of core.windows) {
      if (first && win.activeSpaceId === first.id) win.win.setBackgroundColor(baseColor(first, isDark(first.theme, core.systemDark())))
    }
    return { onboarded: true, spaceId: first?.id ?? null }
  })

  c.register('import.chrome', async ({ core, w }, p) => {
    let file = str(p.path)
    if (!file) {
      if (core.test || fs.existsSync(CHROME_BOOKMARKS_PATH)) file = CHROME_BOOKMARKS_PATH
      else {
        const res = await dialog.showOpenDialog({
          title: 'Choose a Chrome Bookmarks file',
          buttonLabel: 'Import',
          defaultPath: CHROME_BOOKMARKS_PATH,
          properties: ['openFile', 'showHiddenFiles']
        })
        if (res.canceled || !res.filePaths[0]) return null
        file = res.filePaths[0]
      }
    }
    let parsed: ParsedBookmarks
    try {
      parsed = readChromeBookmarks(file)
    } catch (err) {
      return { error: importFailure(err, { missing: 'No Chrome bookmarks file was found. Is Chrome installed with a Default profile?', wrong: 'That file is not a Chrome bookmarks file.' }) }
    }
    return takeBookmarks({ core, w }, p, parsed, 'Chrome Bookmarks')
  })

  // round 5: Safari and Firefox bookmarks, through the same flow as Chrome's (one folder in Pinned of the current space)
  const otherBrowser = (
    name: 'Safari' | 'Firefox',
    defaultPath: () => string | null,
    read: (file: string) => ParsedBookmarks,
    dialogOpts: { title: string; filters?: Electron.FileFilter[] },
    missing: string
  ) =>
    (async ({ core, w }, p) => {
      let file = str(p.path)
      if (!file) {
        const guess = defaultPath()
        // headless tests only ever read fixture files they pass in
        if (core.test) return { error: `Pass a ${name} bookmarks file path in test mode.` }
        if (guess && fs.existsSync(guess)) file = guess
        else {
          const res = await dialog.showOpenDialog({ ...dialogOpts, buttonLabel: 'Import', defaultPath: guess ?? undefined, properties: ['openFile', 'showHiddenFiles'] })
          if (res.canceled || !res.filePaths[0]) return null
          file = res.filePaths[0]
        }
      }
      let parsed: ParsedBookmarks
      try {
        parsed = read(file)
      } catch (err) {
        const blocked = `macOS blocked reading the ${name} bookmarks. Give lathe Full Disk Access in System Settings, Privacy & Security, then try again.`
        return { error: importFailure(err, { missing, blocked, wrong: `That file is not a ${name} bookmarks file.` }) }
      }
      return takeBookmarks({ core, w }, p, parsed, `${name} Bookmarks`)
    }) satisfies Parameters<Commands['register']>[1]
  c.register(
    'import.safari',
    otherBrowser('Safari', () => SAFARI_BOOKMARKS_PATH, readSafariBookmarks, { title: 'Choose Safari\'s Bookmarks.plist', filters: [{ name: 'Safari bookmarks', extensions: ['plist'] }] }, 'No Safari bookmarks file was found.')
  )
  c.register(
    'import.firefox',
    otherBrowser('Firefox', firefoxPlacesPath, readFirefoxBookmarks, { title: 'Choose Firefox\'s places.sqlite', filters: [{ name: 'Firefox places', extensions: ['sqlite'] }] }, 'No Firefox profile with bookmarks was found.')
  )
  // (those of commands/platform.ts and commands/pages.ts are registered before)
  tellFailures(c)
}
