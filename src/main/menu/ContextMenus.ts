// Native context menus for sidebar tab rows, space buttons and web pages.
import { Menu, app, clipboard, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron'
import type { Item } from '@shared/types'
import { DEFAULT_SEARCH, resolveWithSettings, searchUrl } from '@shared/url'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { schemeOf, webContentMayOpen, webImageKind } from '../security/urlPolicy'
import { reloadPage, startNavigation } from '../dialogs/PageDialogs'
import { extensionsService } from '../extensions/Extensions'
import { saveLinkAs } from '../downloads/Downloads'

/**
 * the addresses a link or an image in a page's menu is judged by, all of which have to allow it: the page's own, and in
 * a frame the frame's origin too. '' stands for a frame without an origin of its own (a sandboxed one, also when it was
 * loaded from an address) and for one that is gone or cannot be read: it counts as neither an extension's nor lathe's.
 */
function clickedIn(wc: Electron.WebContents, params: ContextMenuParams): string[] {
  const page = wc.getURL()
  try {
    const frame: Electron.WebFrameMain | null | undefined = params.frame
    // (the engine names the frame of a click in the page itself too; test events may say nothing of a frame)
    if (frame ? !frame.parent : frame === undefined && !params.frameURL) return [page]
    const origin = frame?.origin
    return [page, origin && origin !== 'null' ? origin : '']
  } catch {
    return [page, '']
  }
}

export class ContextMenus {
  /** test mode only: the last menu that would have been shown (menus never pop up headless) */
  last: MenuItemConstructorOptions[] | null = null
  /** test mode only: menu entries that would put system UI on screen or change the Mac (Look Up, Emoji & Symbols, Add to Dictionary), as run */
  readonly systemLog: string[] = []

  constructor(private readonly core: Core) {}

  private show(w: SwyrWindow, template: MenuItemConstructorOptions[]): void {
    if (this.core.test) {
      this.last = template
      return
    }
    Menu.buildFromTemplate(template).popup({ window: w.win })
  }

  /** test mode: labels of the last menu, and running one of its entries by label */
  lastLabels(): string[] {
    return (this.last ?? []).map((e) => (e.type === 'separator' ? '-' : (e.label ?? e.role ?? '')))
  }

  clickLast(label: string): boolean {
    // a label inside a submenu is named "<submenu> > <item>"
    const path = label.split(' > ')
    let list: MenuItemConstructorOptions[] = this.last ?? []
    let entry: MenuItemConstructorOptions | undefined
    for (const [i, part] of path.entries()) {
      entry = list.find((e) => e.label === part)
      if (i < path.length - 1) list = Array.isArray(entry?.submenu) ? (entry.submenu as MenuItemConstructorOptions[]) : []
    }
    if (!entry || typeof entry.click !== 'function') return false
    ;(entry.click as () => void)()
    return true
  }

  /** an entry that opens system UI or writes to the Mac's own lists: test runs note it instead */
  private system(what: string, fn: () => void): () => void {
    return () => {
      if (this.core.test) this.systemLog.push(what)
      else fn()
    }
  }

  private run(w: SwyrWindow, command: string, payload?: unknown): () => void {
    return () => {
      void this.core.commands.run(command, payload, w).catch((err) => console.error('[swyr]', err))
    }
  }

  tab(w: SwyrWindow, stored: Item): void {
    const item = w.asShown(stored)
    const sep: MenuItemConstructorOptions = { type: 'separator' }
    const template: MenuItemConstructorOptions[] = [
      { label: 'Rename…', click: this.run(w, 'tab.rename', { id: item.id }) },
      item.section === 'pinned'
        ? { label: 'Unpin', click: this.run(w, 'tab.unpin', { id: item.id }) }
        : { label: 'Pin', click: this.run(w, 'tab.pin', { id: item.id }) },
      item.section === 'favorites'
        ? { label: 'Remove from Favorites', click: this.run(w, 'tab.unpin', { id: item.id }) }
        : { label: 'Add to Favorites', click: this.run(w, 'tab.favorite', { id: item.id }) },
      { label: 'Duplicate', click: this.run(w, 'tab.duplicate', { id: item.id }) },
      { label: 'Copy URL', click: () => clipboard.writeText(item.url) }
    ]
    if (item.pinnedUrl && item.pinnedUrl !== item.url) {
      template.push({ label: 'Go Back to Pinned URL', click: this.run(w, 'tab.resetToPinnedUrl', { id: item.id }) })
    }
    template.push(sep, { label: 'Archive', click: this.run(w, 'tab.close', { id: item.id, remove: true }) })
    this.show(w, template)
  }

  space(w: SwyrWindow, spaceId: string): void {
    const many = this.core.store.state.spaces.length > 1
    // a private window has only its own space: nothing to make or delete
    if (w.incognito) {
      this.show(w, [{ label: 'Edit Space…', click: this.run(w, 'space.edit', { id: spaceId }) }])
      return
    }
    this.show(w, [
      { label: 'Edit Space…', click: this.run(w, 'space.edit', { id: spaceId }) },
      { label: 'New Space', click: this.run(w, 'space.new') },
      { type: 'separator' },
      { label: 'Delete Space', enabled: many, click: this.run(w, 'space.delete', { id: spaceId }) }
    ])
  }

  /** what a selection offers besides Copy: search for it, look it up, hear it, share it (Chrome on the Mac) */
  private selectionTools(w: SwyrWindow, wc: Electron.WebContents, text: string, short: string): MenuItemConstructorOptions[] {
    const settings = this.core.store.state.settings
    // the page chose this text: only a web address in it is opened, any other scheme (file:, data:, swyr:) is searched for
    const found = resolveWithSettings(text, settings)
    const url = /^https?:/i.test(found.url) ? found.url : searchUrl(text, settings.searchEngine || DEFAULT_SEARCH)
    // (text that is neither opened nor searched for goes as it is: tab.new says why)
    const open = found.kind === 'held' ? { input: text } : { url, signInLeftOut: found.signIn === 'leftOut' }
    return [
      { label: `Search for "${short}"`, click: this.run(w, 'tab.new', open) },
      { label: `Look Up "${short}"`, click: this.system('lookUp', () => !wc.isDestroyed() && wc.showDefinitionForSelection()) },
      { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
      { label: 'Share', role: 'shareMenu', sharingItem: { texts: [text] } }
    ]
  }

  page(w: SwyrWindow, itemId: string, params: ContextMenuParams): void {
    const wc = w.tabs.get(itemId)?.webContents
    if (!wc) return
    const sep: MenuItemConstructorOptions = { type: 'separator' }
    const t: MenuItemConstructorOptions[] = []
    const from = clickedIn(wc, params)
    const mayOpen = (url: string): boolean => from.every((address) => webContentMayOpen(url, address))
    // links a page may not open (swyr:// pages, local files, script URLs; in a note or canvas all but web pages) get only Copy Link
    if (params.linkURL && !mayOpen(params.linkURL)) {
      t.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) }, sep)
    } else if (params.linkURL) {
      const link = params.linkURL
      t.push(
        { label: 'Open Link in New Tab', click: this.run(w, 'tab.new', { url: link, background: true }) },
        { label: 'Open Link in New Window', click: this.run(w, 'window.new', { url: link }) },
        { label: 'Open Link in Private Window', click: this.run(w, 'window.newIncognito', { url: link }) },
        { label: 'Open Link in Split View', click: this.run(w, 'split.add', { url: link }) },
        sep
      )
      // through the downloads path (its dangerous-file rules), asking where to save as Chrome does; only a web
      // address can be saved (a mailto:, tel: or other app link is no file)
      const scheme = schemeOf(link)
      if (scheme === 'http' || scheme === 'https') t.push({ label: 'Save Link As…', click: () => !wc.isDestroyed() && saveLinkAs(wc, link) })
      t.push({ label: 'Copy Link', click: () => clipboard.writeText(link) }, sep)
    }
    // an image: open it, save it through the downloads path (and its dangerous-file rules), copy it or its address.
    // Open in a new tab only for web images (a data: or blob: image is no page of its own; it is saved or copied)
    const shows = params.mediaType === 'image' && params.srcURL && from.every((address) => webImageKind(params.srcURL, address))
    const image = shows ? webImageKind(params.srcURL, from[0]) : null
    if (image) {
      const src = params.srcURL
      if (image === 'web' && mayOpen(src)) t.push({ label: 'Open Image in New Tab', click: this.run(w, 'tab.new', { url: src, background: true }) })
      t.push(
        { label: 'Save Image', click: () => !wc.isDestroyed() && wc.downloadURL(src) },
        { label: 'Copy Image', click: () => !wc.isDestroyed() && wc.copyImageAt(params.x, params.y) },
        { label: 'Copy Image Address', click: () => void clipboard.writeText(src) },
        sep
      )
    }
    const text = (params.selectionText ?? '').trim()
    const short = text.length > 24 ? text.slice(0, 24) + '…' : text
    if (params.isEditable) {
      // a misspelled word: the spelling checker's guesses replace it, or it joins the dictionary
      const word = params.misspelledWord
      if (word) {
        const guesses = (params.dictionarySuggestions ?? []).slice(0, 5)
        if (guesses.length) for (const g of guesses) t.push({ label: g, click: () => !wc.isDestroyed() && wc.replaceMisspelling(g) })
        else t.push({ label: 'No Guesses Found', enabled: false })
        t.push({ label: 'Add to Dictionary', click: this.system(`addWord:${word}`, () => wc.session.addWordToSpellCheckerDictionary(word)) }, sep)
      }
      const f = params.editFlags
      const edit = (fn: () => void) => () => !wc.isDestroyed() && fn()
      t.push(
        { label: 'Undo', enabled: f.canUndo !== false, click: edit(() => wc.undo()) },
        { label: 'Redo', enabled: f.canRedo !== false, click: edit(() => wc.redo()) },
        sep,
        { role: 'cut', enabled: f.canCut },
        { role: 'copy', enabled: f.canCopy },
        { role: 'paste', enabled: f.canPaste },
        { label: 'Paste and Match Style', enabled: f.canPaste !== false, click: edit(() => wc.pasteAndMatchStyle()) },
        { label: 'Select All', enabled: f.canSelectAll !== false, click: edit(() => wc.selectAll()) },
        sep
      )
      if (text) t.push(...this.selectionTools(w, wc, text, short), sep)
      t.push({ label: 'Emoji & Symbols', click: this.system('emoji', () => app.showEmojiPanel()) }, sep)
    } else if (text) {
      t.push({ role: 'copy' }, ...this.selectionTools(w, wc, text, short), sep)
    }
    // items extensions added (chrome.contextMenus), one submenu per extension under its name
    const fromExtensions = extensionsService()?.contextMenuItems(wc, params) ?? []
    if (fromExtensions.length) t.push(...fromExtensions, sep)
    // the page may go while the menu is open (its tab closed, its process gone): then these do nothing
    const live = (fn: () => void) => () => void (!wc.isDestroyed() && fn())
    t.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: live(() => startNavigation(wc, () => wc.navigationHistory.goBack())) },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: live(() => startNavigation(wc, () => wc.navigationHistory.goForward())) },
      { label: 'Reload', click: live(() => reloadPage(wc)) },
      sep,
      { label: 'Inspect', click: live(() => wc.inspectElement(params.x, params.y)) }
    )
    this.show(w, t)
  }
}
