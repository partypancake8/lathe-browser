// Native context menus for sidebar tab rows, space buttons and web pages.
import { Menu, clipboard, type ContextMenuParams, type MenuItemConstructorOptions } from 'electron'
import type { Item } from '@shared/types'
import { resolveWithSettings } from '@shared/url'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { webContentMayOpen, webImageKind } from '../security/urlPolicy'
import { startNavigation } from '../dialogs/PageDialogs'
import { extensionsService } from '../extensions/Extensions'

export class ContextMenus {
  /** test mode only: the last menu that would have been shown (menus never pop up headless) */
  last: MenuItemConstructorOptions[] | null = null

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

  private run(w: SwyrWindow, command: string, payload?: unknown): () => void {
    return () => {
      void this.core.commands.run(command, payload, w).catch((err) => console.error('[swyr]', err))
    }
  }

  tab(w: SwyrWindow, item: Item): void {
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
    this.show(w, [
      { label: 'Edit Space…', click: this.run(w, 'space.edit', { id: spaceId }) },
      { label: 'New Space', click: this.run(w, 'space.new') },
      { type: 'separator' },
      { label: 'Delete Space', enabled: many, click: this.run(w, 'space.delete', { id: spaceId }) }
    ])
  }

  page(w: SwyrWindow, itemId: string, params: ContextMenuParams): void {
    const wc = w.tabs.get(itemId)?.webContents
    if (!wc) return
    const sep: MenuItemConstructorOptions = { type: 'separator' }
    const t: MenuItemConstructorOptions[] = []
    // links a page may not open (swyr:// pages, local files, script URLs) get only Copy Link
    if (params.linkURL && !webContentMayOpen(params.linkURL, wc.getURL())) {
      t.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) }, sep)
    } else if (params.linkURL) {
      t.push(
        { label: 'Open Link in New Tab', click: this.run(w, 'tab.new', { url: params.linkURL, background: true }) },
        { label: 'Open Link in Split View', click: this.run(w, 'split.add', { url: params.linkURL }) },
        { label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) },
        sep
      )
    }
    // an image: open it, save it through the downloads path (and its dangerous-file rules), copy it or its address.
    // Open in a new tab only for web images (a data: or blob: image is no page of its own; it is saved or copied)
    const image = params.mediaType === 'image' && params.srcURL ? webImageKind(params.srcURL, wc.getURL()) : null
    if (image) {
      const src = params.srcURL
      if (image === 'web' && webContentMayOpen(src, wc.getURL())) t.push({ label: 'Open Image in New Tab', click: this.run(w, 'tab.new', { url: src, background: true }) })
      t.push(
        { label: 'Save Image', click: () => !wc.isDestroyed() && wc.downloadURL(src) },
        { label: 'Copy Image', click: () => !wc.isDestroyed() && wc.copyImageAt(params.x, params.y) },
        { label: 'Copy Image Address', click: () => void clipboard.writeText(src) },
        sep
      )
    }
    if (params.isEditable) {
      t.push({ role: 'cut', enabled: params.editFlags.canCut }, { role: 'copy', enabled: params.editFlags.canCopy }, { role: 'paste', enabled: params.editFlags.canPaste }, sep)
    } else if (params.selectionText) {
      const text = params.selectionText.trim()
      const short = text.length > 24 ? text.slice(0, 24) + '…' : text
      t.push(
        { role: 'copy' },
        { label: `Search for "${short}"`, click: this.run(w, 'tab.new', { url: resolveWithSettings(text, this.core.store.state.settings).url }) },
        sep
      )
    }
    // items extensions added (chrome.contextMenus), one submenu per extension under its name
    const fromExtensions = extensionsService()?.contextMenuItems(wc, params) ?? []
    if (fromExtensions.length) t.push(...fromExtensions, sep)
    t.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => startNavigation(wc, () => wc.navigationHistory.goBack()) },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => startNavigation(wc, () => wc.navigationHistory.goForward()) },
      { label: 'Reload', click: () => startNavigation(wc, () => wc.reload()) },
      sep,
      { label: 'Inspect', click: () => wc.inspectElement(params.x, params.y) }
    )
    this.show(w, t)
  }
}
