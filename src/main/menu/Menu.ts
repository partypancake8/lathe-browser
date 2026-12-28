// The macOS menu bar, wired to commands with accelerators from Shortcuts.
// Round 3c: every main-scope binding of the shortcut table appears here (or is handled by before-input-event),
// the Help menu carries Keyboard Shortcuts, Report an Issue and About lathe, and the dock menu lives here too.
import { app, Menu, webContents, type MenuItemConstructorOptions } from 'electron'
import { spacesOn, windowSpaces } from '@shared/ops'
import { NOT_IN_PRIVATE_WINDOWS, bindingAction, isWithoutCmd } from '@shared/commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { appQuitting } from '../util/QuitGuard'
import { personIn } from '../extensions/api/personIn'
import { IMPORTS, IMPORT_FROM_LABEL } from '@shared/importer'

/** where "Report an issue" goes (placeholder until the public repository is final) */
export const ISSUES_URL = 'https://github.com/partypancake8/lathe-browser/issues'
export const REPO_URL = 'https://github.com/partypancake8/lathe-browser'

/** commands for the page, tab or browser window in front: disabled with none in front */
const IN_FRONT: ReadonlySet<string> = new Set([
  'tab.close', 'tab.reload', 'tab.hardReload', 'tab.stop', 'tab.back', 'tab.forward', 'tab.next', 'tab.prev', 'tab.cycleRecent',
  'tab.goTo', 'favorite.goTo', 'tab.togglePin', 'tab.favorite', 'tab.rename', 'tab.duplicate', 'tab.toggleMute', 'tab.archiveAllToday',
  'page.saveAs', 'page.print', 'page.jumpToSelection', 'page.copyUrl', 'page.copyUrlMarkdown', 'page.readerMode', 'page.capture',
  'page.devtools', 'page.console', 'page.viewSource', 'bookmark.add', 'find.open', 'find.next', 'find.prev', 'zoom.in', 'zoom.out', 'zoom.reset',
  'split.add', 'split.remove', 'split.focus', 'split.focusNext', 'split.focusPrev', 'split.setLayout',
  'space.next', 'space.prev', 'sidebar.toggle', 'sidebar.focus', 'window.close', 'window.minimize', 'window.fullscreen'
])
/** commands that show something in a browser window: with none open, a regular one opens first */
const IN_A_WINDOW: ReadonlySet<string> = new Set([
  'tab.new', 'tab.reopen', 'tabs.search', 'commandbar.open', 'note.new', 'canvas.new', 'liveFolder.editor', 'space.new', 'space.edit', 'space.switch',
  'theme.edit', 'library.open', 'archive.open', 'history.open', 'downloads.open', 'settings.open', 'extensions.open', 'browsingData.open',
  'onboarding.open', 'shortcuts.open', 'help.reportIssue', 'import.arc', 'import.chrome', 'import.safari', 'import.firefox', 'import.history', 'data.import'
])
/** with the developer tools of the page in front of its window in front, these act on that page */
const FROM_DEVTOOLS: ReadonlySet<string> = new Set(['tab.reload', 'tab.hardReload', 'page.devtools', 'page.console'])
/** what the window in front does itself, when it is not a browser window (the system's own actions) */
const NATIVE: Readonly<Record<string, string>> = { 'tab.close': 'performClose:', 'window.close': 'performClose:', 'window.minimize': 'performMiniaturize:' }

/**
 * what is in front: no browser window is open, one is in front, or some other window is (developer tools, About, an
 * extension's popup, a system panel; also none, with every browser window minimized). inspects: the browser window whose
 * page in front the developer tools in front are for
 */
type Front = { kind: 'none' | 'browser' } | { kind: 'other'; inspects?: SwyrWindow }

export class AppMenu {
  private signature = ''
  /** what was in front when the menu was last built */
  private built: Front = { kind: 'none' }

  constructor(private readonly core: Core) {
    app.on('web-contents-created', (_e, wc) => {
      wc.on('devtools-focused', () => this.frontChanges())
      // (from developer tools to About no browser window loses the focus)
      wc.on('devtools-opened', () => wc.devToolsWebContents?.on('blur', () => this.frontChanges()))
    })
    app.on('did-resign-active', () => this.frontChanges())
    app.on('did-become-active', () => this.frontChanges())
  }

  private front(): Front {
    const { windows } = this.core
    if (!windows.length) return { kind: 'none' }
    // (chosen while another app is active, through accessibility for one, a command is for the window used last)
    if (typeof app.isActive !== 'function' || !app.isActive() || windows.some((w) => w.win.isFocused())) return { kind: 'browser' }
    const page = webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && wc.isDevToolsFocused())
    const w = page && this.core.windowFor(page)?.w
    return { kind: 'other', ...(w && w.activeContents() === page ? { inspects: w } : {}) }
  }

  /** a window lost the focus or closed: which one is in front now is known a moment later */
  frontChanges(): void {
    setTimeout(() => {
      if (!appQuitting()) this.refresh()
    }, 50)
  }

  /** whether a command can be chosen with what is in front */
  private offered(command: string, front: Front): boolean {
    if (IN_FRONT.has(command)) return front.kind === 'browser' || (front.kind === 'other' && Boolean(front.inspects) && FROM_DEVTOOLS.has(command))
    return front.kind !== 'none' || this.core.windowsBack || !IN_A_WINDOW.has(command)
  }

  /**
   * a regular window for a command chosen with none open. The command bar or a dialog can open in it before its pages
   * are there and the window is shown: it is given the keyboard again then, if the person is in the window
   */
  private newWindow(): SwyrWindow {
    const w = this.core.createWindow()
    const keyboard = (): void => {
      const kind = w.gone() ? undefined : w.overlayState?.kind
      if ((kind === 'commandbar' || kind === 'dialog') && personIn(w.win, this.core.test)) w.overlay.webContents.focus()
    }
    for (const view of [w.shell, w.overlay]) view.webContents.once('did-finish-load', keyboard)
    return w
  }

  /** `needs`: the command the item is listed under above, when its payload makes it another case */
  private run(command: string, payload?: unknown, needs = command): void {
    // (looked at again: the menu can be a moment behind)
    const front = this.front()
    let w = this.core.current()
    if (front.kind === 'other' && NATIVE[needs]) return Menu.sendActionToFirstResponder(NATIVE[needs])
    if (!this.offered(needs, front)) return
    if (front.kind === 'other' && IN_FRONT.has(needs)) w = front.inspects
    if (front.kind === 'none' && IN_A_WINDOW.has(needs)) {
      if (appQuitting()) return
      w = this.newWindow()
    }
    // (nothing here shows an answer: a failed import says so itself)
    const p = IMPORTS.includes(command) ? { ...(payload as object | undefined), tell: true } : payload
    void this.core.commands.run(command, p, w).catch((err) => console.error('[swyr]', err))
    if (command === 'app.about') this.frontChanges()
  }

  /** opens an address when chosen. Not written inside template(): the menu in use would then keep the window it was made for */
  private opens(url: string): () => void {
    return () => this.run('tab.new', { url })
  }

  /** a menu item for a command; its accelerator comes from the binding of that command (and payload). needs: see run */
  private cmd(label: string, command: string, payload?: unknown, bindingId?: string, needs = command): MenuItemConstructorOptions {
    const b = bindingId ? this.core.shortcuts.byId(bindingId) : this.core.shortcuts.accelerator(command, payload)
    const action = b ? bindingAction(b) : { command, payload }
    // a private window offers no command that makes, orders, deletes or switches to regular spaces
    const enabled = this.core.commands.has(action.command) && !(this.core.current()?.incognito && NOT_IN_PRIVATE_WINDOWS.includes(action.command)) && this.offered(needs, this.built)
    // before-input-event handles the key first in every swyr contents; the menu accelerator covers the rest, and the
    // find keys a page in a tab leaves unhandled (pageFirst bindings, see Shortcuts.handleInput)
    const register = Boolean(b && !b.raw && enabled)
    return {
      label,
      accelerator: b?.accelerator || undefined,
      registerAccelerator: b ? register : undefined,
      enabled,
      // (New Tab opens the command bar over the window in front; with no window there is a tab to open first)
      click: () => (this.core.windows.length ? this.run(action.command, action.payload, needs) : this.run(command, payload, needs))
    }
  }

  /**
   * Close Tab and Close Window. With no browser window in front, Close Window is the system's own for the window that is,
   * which greys it out with none, and has the keys of both
   */
  private closeItems(): MenuItemConstructorOptions[] {
    const tab = this.cmd('Close Tab', 'tab.close')
    const win = this.cmd('Close Window', 'window.close')
    if (this.built.kind === 'browser') return [tab, win]
    return [
      { label: 'Close Tab', enabled: false },
      { label: 'Close Window', role: 'close', accelerator: tab.accelerator },
      { label: 'Close Window', role: 'close', accelerator: win.accelerator, visible: false }
    ]
  }

  /**
   * each command here with Control or Option and without Cmd gets a hidden item with the same key, before the shown ones:
   * the menu bar gives a key to its first item that has it. So Shortcuts.menuMayRun is asked for a key that reaches the
   * menu bar, and not for the shown item when it is chosen, which cannot be told from a key as it runs
   */
  private withKeyItems(menus: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
    const keys: MenuItemConstructorOptions[] = []
    const look = (items: MenuItemConstructorOptions['submenu']): void => {
      for (const it of Array.isArray(items) ? (items as MenuItemConstructorOptions[]) : []) {
        const { label, accelerator, click } = it
        look(it.submenu)
        if (!accelerator || !click || it.enabled === false || !isWithoutCmd(accelerator)) continue
        keys.push({ label, accelerator, visible: false, click: (...a) => void (this.core.shortcuts.menuMayRun() && click(...a)) })
      }
    }
    look(menus)
    const [first, ...rest] = menus
    return keys.length && Array.isArray(first.submenu) ? [{ ...first, submenu: [...keys, ...first.submenu] }, ...rest] : menus
  }

  refresh(): void {
    const s = this.core.store.state
    const w = this.core.current()
    const item = w?.activeItem()
    const front = this.front()
    const sig = JSON.stringify([
      front.kind,
      front.kind === 'other' && Boolean(front.inspects),
      this.core.windowsBack,
      s.spaces.map((x) => [x.id, x.name, x.order]),
      w?.activeSpaceId,
      spacesOn(s),
      item?.section,
      s.settings.shortcuts,
      s.settings.sidebarVisible,
      s.settings.appsReadPages === true,
      s.settings.addressBarInFullScreen === true,
      w?.fullscreen,
      item ? w?.media.muted.has(item.id) : false
    ])
    if (sig === this.signature) return
    this.signature = sig
    this.built = front
    Menu.setApplicationMenu(Menu.buildFromTemplate(this.withKeyItems(this.template())))
  }

  /** the dock icon's menu */
  dockMenu(): Menu {
    return Menu.buildFromTemplate([
      { label: 'New Window', click: () => this.run('window.new') },
      { label: 'New Private Window', click: () => this.run('window.newIncognito') }
    ])
  }

  template(): MenuItemConstructorOptions[] {
    const s = this.core.store.state
    const w = this.core.current()
    const item = w?.activeItem()
    const pinned = item && item.section !== 'today'
    const on = spacesOn(s)
    const spaces = windowSpaces(s, w?.activeSpaceId)
    const sep: MenuItemConstructorOptions = { type: 'separator' }
    return [
      {
        label: 'lathe',
        submenu: [
          this.cmd('About lathe', 'app.about'),
          this.cmd('Check for Updates…', 'update.checkInteractive'),
          this.cmd('Welcome Guide', 'onboarding.open'),
          sep,
          this.cmd('Settings…', 'settings.open'),
          this.cmd('Extensions', 'extensions.open'),
          this.cmd('Clear Browsing Data…', 'browsingData.open'),
          this.cmd('Make lathe the Default Browser', 'browser.makeDefault'),
          // also here, not only in Settings: a person whose reader needs it cannot read Settings before it is on
          { ...this.cmd('Let Other Apps Read Web Pages', 'settings.set', { appsReadPages: s.settings.appsReadPages !== true }), type: 'checkbox', checked: s.settings.appsReadPages === true },
          sep,
          { role: 'services' },
          sep,
          this.cmd('Hide lathe', 'app.hide'),
          this.cmd('Hide Others', 'app.hideOthers'),
          { role: 'unhide' },
          sep,
          this.cmd('Quit lathe', 'app.quit')
        ]
      },
      {
        label: 'File',
        submenu: [
          this.cmd('New Tab', 'tab.new'),
          this.cmd('New Window', 'window.new'),
          this.cmd('New Private Window', 'window.newIncognito'),
          this.cmd('New Blank Window', 'window.newBlank'),
          sep,
          this.cmd('New Note', 'note.new'),
          this.cmd('New Note in Split View', 'note.new', { split: true }, undefined, 'split.add'),
          this.cmd('New Canvas', 'canvas.new'),
          sep,
          this.cmd('New Live Folder…', 'liveFolder.editor'), // round 3b
          sep,
          this.cmd('Open File…', 'file.open'),
          this.cmd('Open Location', 'commandbar.open', { mode: 'current' }),
          this.cmd('Edit Current URL', 'commandbar.open', { mode: 'current' }, 'commandbar.editUrl', 'page.copyUrl'),
          sep,
          ...this.closeItems(),
          sep,
          this.cmd('Save Page As…', 'page.saveAs'),
          this.cmd('Print…', 'page.print'),
          sep,
          this.cmd(IMPORT_FROM_LABEL + '…', 'import.arc'),
          {
            label: 'Import Bookmarks',
            submenu: [
              this.cmd('From Chrome…', 'import.chrome'),
              this.cmd('From Safari…', 'import.safari'),
              this.cmd('From Firefox…', 'import.firefox')
            ]
          },
          {
            label: 'Import History',
            submenu: [
              this.cmd('From Chrome', 'import.history', { browser: 'chrome' }),
              this.cmd('From Edge', 'import.history', { browser: 'edge' }),
              this.cmd('From Brave', 'import.history', { browser: 'brave' }),
              this.cmd('From Firefox', 'import.history', { browser: 'firefox' }),
              this.cmd('From Safari', 'import.history', { browser: 'safari' })
            ]
          },
          this.cmd('Export lathe Data…', 'data.export'),
          this.cmd('Import lathe Data…', 'data.import')
        ]
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          sep,
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' },
          sep,
          this.cmd('Find…', 'find.open'),
          this.cmd('Find and Replace…', 'find.open', { replace: true }),
          this.cmd('Find Next', 'find.next'),
          this.cmd('Find Previous', 'find.prev'),
          this.cmd('Jump to Selection', 'page.jumpToSelection'),
          sep,
          this.cmd('Copy URL', 'page.copyUrl'),
          this.cmd('Copy URL as Markdown', 'page.copyUrlMarkdown')
        ]
      },
      {
        label: 'View',
        submenu: [
          this.cmd(s.settings.sidebarVisible ? 'Hide Sidebar' : 'Show Sidebar', 'sidebar.toggle'),
          this.cmd('Move Focus to Sidebar or Page', 'sidebar.focus'),
          this.cmd('Reader Mode', 'page.readerMode'),
          ...(on ? [] : [this.cmd('Edit Colours…', 'theme.edit')]),
          sep,
          this.cmd('Add Split View', 'split.add'),
          this.cmd('Close Split Pane', 'split.remove'),
          this.cmd('Next Split Pane', 'split.focusNext'),
          this.cmd('Previous Split Pane', 'split.focusPrev'),
          this.cmd('Toggle Split Layout', 'split.setLayout'),
          {
            label: 'Focus Split Pane',
            submenu: [1, 2, 3, 4].map((n) => this.cmd(`Pane ${n}`, 'split.focus', { pane: n }))
          },
          sep,
          this.cmd('Reload Page', 'tab.reload'),
          this.cmd('Force Reload Page', 'tab.hardReload'),
          this.cmd('Stop Loading', 'tab.stop'),
          sep,
          this.cmd('Zoom In', 'zoom.in'),
          this.cmd('Zoom Out', 'zoom.out'),
          this.cmd('Actual Size', 'zoom.reset'),
          sep,
          this.cmd(w?.fullscreen ? 'Exit Full Screen' : 'Enter Full Screen', 'window.fullscreen'),
          { ...this.cmd('Show Address Bar in Full Screen', 'settings.set', { addressBarInFullScreen: s.settings.addressBarInFullScreen !== true }), type: 'checkbox', checked: s.settings.addressBarInFullScreen === true },
          sep,
          {
            label: 'Developer',
            submenu: [
              this.cmd('Developer Tools', 'page.devtools'),
              this.cmd('JavaScript Console', 'page.console'),
              this.cmd('View Page Source', 'page.viewSource')
            ]
          }
        ]
      },
      ...(on ? [{
        label: 'Spaces',
        submenu: [
          this.cmd('New Space', 'space.new'),
          this.cmd('Edit Space…', 'space.edit'),
          sep,
          this.cmd('Next Space', 'space.next'),
          this.cmd('Previous Space', 'space.prev'),
          sep,
          ...spaces.map((sp, i): MenuItemConstructorOptions => {
            const base = this.cmd(sp.name, 'space.switch', i < 9 ? { index: i } : { id: sp.id })
            return { ...base, type: 'checkbox', checked: sp.id === w?.activeSpaceId }
          }),
          sep,
          this.cmd('Library', 'library.open')
        ]
      }] : []),
      {
        label: 'Archive',
        submenu: [
          this.cmd('Open Archive', 'archive.open'),
          ...(on ? [] : [this.cmd('Library', 'library.open')]),
          this.cmd('Reopen Closed Tab', 'tab.reopen'),
          sep,
          this.cmd('Archive All Today Tabs', 'tab.archiveAllToday'),
          sep,
          this.cmd('History', 'history.open'),
          this.cmd('Downloads', 'downloads.open'),
          sep,
          this.cmd('Bookmark This Page', 'bookmark.add'),
          this.cmd('Bookmarks', 'library.open', { section: 'bookmarks' }),
          this.cmd('Export Bookmarks…', 'bookmarks.exportHtml')
        ]
      },
      {
        label: 'Tabs',
        submenu: [
          this.cmd(pinned ? 'Unpin Tab' : 'Pin Tab', 'tab.togglePin'),
          this.cmd('Add to Favorites', 'tab.favorite'),
          this.cmd('Rename Tab…', 'tab.rename'),
          this.cmd('Duplicate Tab', 'tab.duplicate'),
          this.cmd(item && w?.media.muted.has(item.id) ? 'Unmute Tab' : 'Mute Tab', 'tab.toggleMute'),
          this.cmd('Capture', 'page.capture'),
          this.cmd('Search Open Tabs…', 'tabs.search'),
          sep,
          this.cmd('Next Tab', 'tab.next'),
          this.cmd('Previous Tab', 'tab.prev'),
          this.cmd('Cycle Recent Tabs', 'tab.cycleRecent'),
          sep,
          this.cmd('Back', 'tab.back'),
          this.cmd('Forward', 'tab.forward'),
          sep,
          {
            label: 'Go to Sidebar Item',
            submenu: Array.from({ length: 9 }, (_, i) => this.cmd(`Item ${i + 1}`, 'tab.goTo', { index: i }))
          },
          {
            label: 'Go to Favorite',
            submenu: Array.from({ length: 9 }, (_, i) => this.cmd(`Favorite ${i + 1}`, 'favorite.goTo', { index: i }))
          }
        ]
      },
      {
        label: 'Window',
        role: 'window',
        submenu: [
          this.built.kind === 'other' ? { label: 'Minimize', role: 'minimize', accelerator: this.cmd('Minimize', 'window.minimize').accelerator } : this.cmd('Minimize', 'window.minimize'),
          { role: 'zoom' },
          sep,
          this.cmd('New Window', 'window.new'),
          this.cmd('New Private Window', 'window.newIncognito'),
          sep,
          { role: 'front' }
        ]
      },
      {
        role: 'help',
        submenu: [
          this.cmd('Keyboard Shortcuts', 'shortcuts.open'),
          this.cmd('Report an Issue', 'help.reportIssue'),
          { label: 'lathe on GitHub', click: this.opens(REPO_URL) },
          sep,
          this.cmd('About lathe', 'app.about')
        ]
      }
    ]
  }
}
