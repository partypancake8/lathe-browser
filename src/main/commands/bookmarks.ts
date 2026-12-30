// Bookmarks: pages saved without keeping a tab or a sidebar row (Bookmark This Page), filed in folders, found again in
// the command bar and in Library > Bookmarks; and the export of Favorites, every space's pinned tabs and folders and the
// saved bookmarks as the standard bookmarks HTML file (the Netscape format) that Chrome, Safari, Firefox and Edge
// import. Bookmarks always belong to a regular profile: one saved in a private window goes to the first regular one.
import { app, dialog } from 'electron'
import path from 'node:path'
import type { Bookmark, Item, PersistedState } from '@shared/types'
import { itemTitle, sortedSpaces, spacesOn } from '@shared/ops'
import type { Commands } from './Commands'
import { newId } from '../util/id'
import { notWritten, writeChosenFile } from '../util/atomicWrite'
import { whilePanel } from '../windows/NativePanels'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
/** a folder name: trimmed, one line, at most 80 characters; '' is no folder */
const folderName = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : '')

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const secs = (ms: number | undefined): number => Math.max(0, Math.floor((Number.isFinite(ms) ? (ms as number) : Date.now()) / 1000))
/** web addresses only: swyr:// notes, canvases and internal pages mean nothing to another browser */
const WEB = /^(https?|ftp|file):/i

const byOrder = (a: Item, b: Item): number => a.order - b.order

/** the standard bookmarks HTML for the regular profiles of a state */
export function renderBookmarksHtml(s: PersistedState): string {
  const regular = s.profiles.filter((p) => !p.incognito)
  const ids = new Set(regular.map((p) => p.id))
  const items = s.items.filter((i) => ids.has(i.profileId))
  const out: string[] = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file.',
    '     It will be read and overwritten.',
    '     DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>'
  ]
  const pad = (depth: number): string => '    '.repeat(depth)
  const link = (it: Item, depth: number): void => {
    const url = it.pinnedUrl || it.url
    if (!url || !WEB.test(url)) return
    out.push(`${pad(depth)}<DT><A HREF="${esc(url)}" ADD_DATE="${secs(it.createdAt)}">${esc(itemTitle(it))}</A>`)
  }
  const folder = (title: string, depth: number, add: number, body: () => void, toolbar = false): void => {
    out.push(`${pad(depth)}<DT><H3 ADD_DATE="${secs(add)}" LAST_MODIFIED="${secs(add)}"${toolbar ? ' PERSONAL_TOOLBAR_FOLDER="true"' : ''}>${esc(title)}</H3>`)
    out.push(`${pad(depth)}<DL><p>`)
    body()
    out.push(`${pad(depth)}</DL><p>`)
  }
  /** a sidebar level: tabs as links, folders as folders (with their children), split views as their panes */
  const level = (list: Item[], depth: number): void => {
    for (const it of [...list].sort(byOrder)) {
      if (it.kind === 'folder') folder(itemTitle(it), depth, it.createdAt, () => level(items.filter((x) => x.parentId === it.id), depth + 1))
      else if (it.kind === 'split') for (const id of it.panes?.itemIds ?? []) {
        const pane = items.find((x) => x.id === id)
        if (pane) link(pane, depth)
      }
      else link(it, depth)
    }
  }
  const several = regular.length > 1
  regular.forEach((profile, n) => {
    const mine = items.filter((i) => i.profileId === profile.id)
    const body = (depth: number): void => {
      const favorites = mine.filter((i) => i.section === 'favorites' && !i.parentId)
      // the first profile's Favorites become the other browser's bookmarks bar
      if (favorites.length) folder('Favorites', depth, Date.now(), () => level(favorites, depth + 1), n === 0)
      for (const space of sortedSpaces(s).filter((x) => x.profileId === profile.id && !x.incognito)) {
        const pinned = mine.filter((i) => i.spaceId === space.id && i.section === 'pinned' && !i.parentId)
        if (pinned.length) folder(spacesOn(s) ? space.name : 'Pinned', depth, Date.now(), () => level(pinned, depth + 1))
      }
      const saved = (s.bookmarks ?? []).filter((b) => b.profileId === profile.id)
      if (saved.length) {
        const folders = [...new Set(saved.map((b) => b.folder))].sort((a, b) => a.localeCompare(b))
        folder('Saved Bookmarks', depth, Date.now(), () => {
          for (const f of folders) {
            const inFolder = saved.filter((b) => b.folder === f)
            const links = (d: number): void => {
              for (const b of inFolder) if (WEB.test(b.url)) out.push(`${pad(d)}<DT><A HREF="${esc(b.url)}" ADD_DATE="${secs(b.createdAt)}">${esc(b.title || b.url)}</A>`)
            }
            if (f) folder(f, depth + 1, Date.now(), () => links(depth + 2))
            else links(depth + 1)
          }
        })
      }
    }
    if (several) folder(profile.name, 1, Date.now(), () => body(2))
    else body(1)
  })
  out.push('</DL><p>')
  return out.join('\n') + '\n'
}

/**
 * tells the person how an export or an import went, in the window it was asked for or the one in front: a short text as
 * a notice, which has room for two lines, and a longer one, or one with no window open, in a box
 */
export function tell(core: Core, w: SwyrWindow | undefined | null, message: string, detail = ''): void {
  const at = w && !w.gone() ? w : core.current()
  const whole = [message, detail].filter(Boolean).join(' ')
  if (at && (core.test || whole.length <= 130)) return at.notice(whole)
  const opts = { type: 'info' as const, buttons: ['OK'], message, detail }
  void (at ? whilePanel(at.win, dialog.showMessageBox(at.win, opts)) : dialog.showMessageBox(opts)).catch(() => undefined)
}

export function registerBookmarkCommands(c: Commands): void {
  /** save a page (the focused tab by default) as a bookmark; one per address and profile, saved again it moves */
  c.register('bookmark.add', ({ core, w }, p) => {
    const s = core.store.state
    // the page that is there, not one the tab is on its way to, which may never come; before a first page the tab's address
    const item = w?.arrived(str(p.itemId) ? s.items.find((i) => i.id === str(p.itemId)) : undefined)
    const url = str(p.url) ?? (item?.kind === 'tab' ? item.url : undefined)
    if (!url || !WEB.test(url)) return false
    const title = (str(p.title) ?? (item?.kind === 'tab' && (item.url === url || item.pinnedUrl === url) ? itemTitle(item) : url)).slice(0, 500)
    const space = w?.space()
    const regular = s.profiles.filter((x) => !x.incognito)
    const profileId = regular.find((x) => x.id === space?.profileId)?.id ?? regular[0]?.id
    if (!profileId) return false
    const folder = folderName(p.folder)
    const existing = (s.bookmarks ?? []).find((b) => b.url === url && b.profileId === profileId)
    let id = existing?.id ?? ''
    core.store.update((st) => {
      const list = (st.bookmarks ??= [])
      const b = list.find((x) => x.id === id)
      if (b) {
        b.title = title
        if (typeof p.folder === 'string') b.folder = folder
      } else {
        const fresh: Bookmark = { id: newId('bkm'), profileId, url, title, folder, createdAt: Date.now() }
        id = fresh.id
        list.push(fresh)
      }
    })
    if (!core.test || p.toast === true) w?.toast(existing ? 'Bookmark updated' : folder ? `Saved to Bookmarks in ${folder}` : 'Saved to Bookmarks')
    return id
  })
  c.register('bookmark.update', ({ core }, p) => {
    const b = (core.store.state.bookmarks ?? []).find((x) => x.id === str(p.id))
    if (!b) return false
    core.store.update(() => {
      if (typeof p.title === 'string') b.title = p.title.trim().slice(0, 500) || b.url
      if (typeof p.folder === 'string') b.folder = folderName(p.folder)
    })
    return true
  })
  c.register('bookmark.remove', ({ core }, p) => {
    const id = str(p.id)
    const before = core.store.state.bookmarks?.length ?? 0
    core.store.update((st) => (st.bookmarks = (st.bookmarks ?? []).filter((b) => b.id !== id)))
    return (core.store.state.bookmarks?.length ?? 0) < before
  })
  c.register('bookmark.open', async ({ core, w }, p) => {
    const b = (core.store.state.bookmarks ?? []).find((x) => x.id === str(p.id))
    if (!b) return false
    return core.commands.run('tab.new', { url: b.url, ...(p.background === true ? { background: true } : {}) }, w)
  })

  c.register('bookmarks.exportHtml', async ({ core, w }, p) => {
    let file = typeof p.path === 'string' && p.path ? p.path : ''
    if (!file) {
      // test runs never show the save panel
      if (core.test) return false
      const stamp = new Date().toISOString().slice(0, 10)
      const opts = { title: 'Export Bookmarks', defaultPath: path.join(app.getPath('downloads'), `lathe-bookmarks-${stamp}.html`), filters: [{ name: 'Bookmarks HTML', extensions: ['html'] }] }
      const res = w && !w.win.isDestroyed() ? await whilePanel(w.win, dialog.showSaveDialog(w.win, opts)) : await dialog.showSaveDialog(opts)
      if (res.canceled || !res.filePath) return false
      file = res.filePath
    }
    try {
      await writeChosenFile(file, renderBookmarksHtml(core.store.state))
    } catch (err) {
      const error = notWritten('Bookmarks were', err)
      tell(core, w, error)
      return { error }
    }
    if (!core.test) w?.toast('Bookmarks exported')
    return file
  })
}
