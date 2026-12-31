// Command metadata shared by main (registry, menu, shortcuts) and renderers (command bar labels).

export interface CommandMeta {
  name: string
  title: string
  /** listed in the command bar's Commands section */
  palette?: boolean
}

export const COMMANDS: CommandMeta[] = [
  { name: 'tab.new', title: 'New Tab', palette: true },
  { name: 'tab.close', title: 'Close Tab', palette: true },
  { name: 'tab.reopen', title: 'Reopen Closed Tab', palette: true },
  { name: 'tab.pin', title: 'Pin Tab', palette: true },
  { name: 'tab.unpin', title: 'Unpin Tab', palette: true },
  { name: 'tab.togglePin', title: 'Pin or Unpin Tab' },
  { name: 'tab.favorite', title: 'Add Tab to Favorites', palette: true },
  { name: 'tab.rename', title: 'Rename Tab', palette: true },
  { name: 'tab.resetToPinnedUrl', title: 'Go Back to Pinned URL', palette: true },
  { name: 'tab.duplicate', title: 'Duplicate Tab', palette: true },
  { name: 'tabs.search', title: 'Search Open Tabs', palette: true },
  { name: 'tab.activate', title: 'Switch to Tab' },
  { name: 'tab.goTo', title: 'Go to Sidebar Item' },
  { name: 'favorite.goTo', title: 'Go to Favorite' },
  { name: 'tab.navigate', title: 'Navigate' },
  { name: 'tab.back', title: 'Back', palette: true },
  { name: 'tab.forward', title: 'Forward', palette: true },
  { name: 'tab.reload', title: 'Reload Page', palette: true },
  { name: 'tab.hardReload', title: 'Force Reload Page', palette: true },
  { name: 'tab.stop', title: 'Stop Loading', palette: true },
  { name: 'tab.next', title: 'Next Tab', palette: true },
  { name: 'tab.prev', title: 'Previous Tab', palette: true },
  { name: 'tab.cycleRecent', title: 'Cycle Recent Tabs' },
  { name: 'tab.archiveAllToday', title: 'Archive All Today Tabs', palette: true },
  { name: 'tab.move', title: 'Move Tab' },
  { name: 'archive.restore', title: 'Restore from Archive' },
  { name: 'archive.open', title: 'Open Archive', palette: true },
  { name: 'space.new', title: 'New Space', palette: true },
  { name: 'space.switch', title: 'Switch Space' },
  { name: 'space.next', title: 'Next Space', palette: true },
  { name: 'space.prev', title: 'Previous Space', palette: true },
  { name: 'space.edit', title: 'Edit Space', palette: true },
  // the colours of the one space, while spaces are off
  { name: 'theme.edit', title: 'Edit Colours', palette: true },
  { name: 'space.delete', title: 'Delete Space' },
  { name: 'sidebar.toggle', title: 'Show or Hide Sidebar', palette: true },
  { name: 'sidebar.setWidth', title: 'Set Sidebar Width' },
  { name: 'sidebar.peek', title: 'Peek Sidebar' },
  { name: 'sidebar.focus', title: 'Move Focus Between Sidebar and Page', palette: true },
  { name: 'commandbar.open', title: 'Open Command Bar' },
  { name: 'commandbar.close', title: 'Close Command Bar' },
  { name: 'window.new', title: 'New Window', palette: true },
  { name: 'window.close', title: 'Close Window' },
  { name: 'page.copyUrl', title: 'Copy URL', palette: true },
  { name: 'page.devtools', title: 'Developer Tools', palette: true },
  { name: 'zoom.in', title: 'Zoom In', palette: true },
  { name: 'zoom.out', title: 'Zoom Out', palette: true },
  { name: 'zoom.reset', title: 'Actual Size', palette: true },
  { name: 'find.open', title: 'Find in Page', palette: true },
  { name: 'find.next', title: 'Find Next' },
  { name: 'find.replace', title: 'Replace in Page' },
  { name: 'find.prev', title: 'Find Previous' },
  { name: 'find.update', title: 'Update Find Query' },
  { name: 'find.close', title: 'Close Find' },
  { name: 'overlay.close', title: 'Close Overlay' },
  { name: 'settings.open', title: 'Settings', palette: true },
  { name: 'downloads.open', title: 'Downloads', palette: true },
  { name: 'tab.contextMenu', title: 'Tab Menu' },
  { name: 'space.contextMenu', title: 'Space Menu' },
  { name: 'settings.set', title: 'Change Setting' },
  { name: 'app.quit', title: 'Quit lathe', palette: true },
  // round 2b: sidebar, folders, archive, library
  { name: 'tab.unfavorite', title: 'Remove from Favorites', palette: true },
  { name: 'item.copyUrl', title: 'Copy Tab URL' },
  { name: 'folder.new', title: 'New Folder', palette: true },
  { name: 'folder.rename', title: 'Rename Folder' },
  { name: 'folder.toggle', title: 'Expand or Collapse Folder' },
  { name: 'folder.delete', title: 'Delete Folder' },
  { name: 'archive.delete', title: 'Delete from Archive' },
  { name: 'archive.clear', title: 'Clear Archive' },
  { name: 'library.open', title: 'Open Library', palette: true },
  { name: 'space.reorder', title: 'Reorder Spaces' },
  { name: 'dialog.open', title: 'Open Dialog' },
  { name: 'menu.popup', title: 'Show Menu' },
  // round 2a
  { name: 'split.add', title: 'Add Split View', palette: true },
  { name: 'split.remove', title: 'Close Split Pane', palette: true },
  { name: 'split.focus', title: 'Focus Split Pane' },
  { name: 'split.focusNext', title: 'Next Split Pane', palette: true },
  { name: 'split.focusPrev', title: 'Previous Split Pane', palette: true },
  { name: 'split.swap', title: 'Swap Split Panes' },
  { name: 'split.setLayout', title: 'Toggle Split Layout', palette: true },
  { name: 'split.setRatios', title: 'Resize Split Panes' },
  { name: 'split.drop', title: 'Drop Tab into Split View' },
  { name: 'split.dropZones', title: 'Split Drop Zones' },
  { name: 'popup.menu', title: 'Blocked Pop-ups' },
  { name: 'popup.openBlocked', title: 'Open Blocked Pop-up' },
  { name: 'popup.allowSite', title: 'Always Allow Pop-ups on This Site' },
  { name: 'media.toggle', title: 'Play or Pause Media', palette: true },
  { name: 'media.close', title: 'Stop Media', palette: true },
  { name: 'media.activate', title: 'Go to Playing Tab', palette: true },
  { name: 'media.pip', title: 'Picture in Picture', palette: true },
  { name: 'tab.toggleMute', title: 'Mute or Unmute Tab', palette: true },
  { name: 'tab.stopCapture', title: 'Stop Camera, Microphone and Screen Sharing and Reload', palette: true },
  { name: 'file.open', title: 'Open File…', palette: true },
  { name: 'bookmark.add', title: 'Bookmark This Page', palette: true },
  { name: 'bookmark.update', title: 'Edit Bookmark' },
  { name: 'bookmark.remove', title: 'Remove Bookmark' },
  { name: 'bookmark.open', title: 'Open Bookmark' },
  { name: 'bookmarks.exportHtml', title: 'Export Bookmarks…', palette: true },
  // round 2c: platform
  { name: 'extensions.open', title: 'Extensions', palette: true },
  { name: 'extensions.openStore', title: 'Open the Chrome Web Store', palette: true },
  { name: 'extensions.loadUnpacked', title: 'Load Unpacked Extension…', palette: true },
  { name: 'extensions.remove', title: 'Remove Extension' },
  { name: 'extensions.toggle', title: 'Turn Extension On or Off' },
  { name: 'extensions.openPopup', title: 'Open Extension Popup' },
  { name: 'downloads.setDirectory', title: 'Change Downloads Folder…' },
  { name: 'downloads.cancel', title: 'Cancel Download' },
  { name: 'downloads.retry', title: 'Retry Download' },
  { name: 'downloads.openFile', title: 'Open Downloaded File' },
  { name: 'downloads.reveal', title: 'Show Download in Finder' },
  { name: 'downloads.clear', title: 'Clear Downloads' },
  { name: 'downloads.seen', title: 'Mark Downloads as Seen' },
  { name: 'adblock.toggle', title: 'Turn Ad Blocker On or Off', palette: true },
  { name: 'adblock.allowSite', title: 'Allow Ads on This Site', palette: true },
  { name: 'linkRules.add', title: 'Add Link Rule' },
  { name: 'linkRules.update', title: 'Edit Link Rule' },
  { name: 'linkRules.remove', title: 'Remove Link Rule' },
  { name: 'link.openExternal', title: 'Open Link' },
  { name: 'import.arc', title: 'Import Sidebar From Another Browser…', palette: true },
  { name: 'data.export', title: 'Export lathe Data…', palette: true },
  { name: 'data.import', title: 'Import lathe Data…', palette: true },
  { name: 'extensions.openOptions', title: 'Extension Options' },
  { name: 'extensions.checkUpdates', title: 'Update Extensions', palette: true },
  { name: 'browsingData.open', title: 'Clear Browsing Data…', palette: true },
  { name: 'browsingData.clear', title: 'Clear Browsing Data' },
  { name: 'profile.new', title: 'New Profile', palette: true },
  { name: 'profile.rename', title: 'Rename Profile' },
  { name: 'profile.delete', title: 'Delete Profile' },
  { name: 'profile.switch', title: 'Switch Profile' },
  { name: 'window.newIncognito', title: 'New Private Window', palette: true },
  { name: 'browser.makeDefault', title: 'Make lathe the Default Browser', palette: true },
  { name: 'browser.dismissDefault', title: 'Hide the Default Browser Reminder' },
  { name: 'app.setOpenAtLogin', title: 'Open lathe at Login', palette: true },
  // round 3a: Styles, Site Settings, Reader, History, capture
  { name: 'style.save', title: 'Save Style' },
  { name: 'style.toggle', title: 'Turn Style On or Off' },
  { name: 'style.delete', title: 'Delete Style' },
  { name: 'style.list', title: 'List Styles' },
  { name: 'style.forActiveSite', title: 'Styles for This Site' },
  { name: 'style.siteDefaults', title: 'Style Defaults for This Site' },
  { name: 'style.pickElement', title: 'Hide an Element on This Page', palette: true },
  { name: 'style.panel', title: 'Style This Site', palette: true },
  { name: 'style.edit', title: 'Edit Style Code for This Site', palette: true },
  { name: 'style.open', title: 'Styles', palette: true },
  { name: 'siteSettings.open', title: 'Site Settings', palette: true },
  { name: 'siteSettings.info', title: 'Site Information' },
  { name: 'siteSettings.setPermission', title: 'Change Site Permission' },
  { name: 'siteSettings.clearData', title: 'Clear Cookies and Site Data', palette: true },
  { name: 'siteSettings.storage', title: 'Site Storage' },
  { name: 'cert.info', title: 'Certificate Error Details' },
  { name: 'cert.proceed', title: 'Proceed Past a Certificate Error' },
  { name: 'cert.revoke', title: 'Turn Certificate Warnings Back On' },
  { name: 'siteSettings.setAdblock', title: 'Ad Blocking for This Site' },
  { name: 'page.readerMode', title: 'Reader Mode', palette: true },
  { name: 'page.copyUrlMarkdown', title: 'Copy URL as Markdown', palette: true },
  { name: 'page.capture', title: 'Capture Page', palette: true },
  { name: 'page.viewSource', title: 'View Page Source', palette: true },
  { name: 'page.print', title: 'Print…', palette: true },
  { name: 'page.saveAs', title: 'Save Page As…', palette: true },
  { name: 'history.query', title: 'Search History' },
  { name: 'history.holds', title: 'Whether There Is History to Clear' },
  { name: 'search.suggest', title: 'Search Suggestions' },
  { name: 'history.clear', title: 'Clear History' },
  { name: 'history.remove', title: 'Remove from History' },
  { name: 'history.open', title: 'History', palette: true },
  { name: 'history.visit', title: 'Open from History' },
  // round 3b: notes, canvases, live folders, library
  { name: 'note.new', title: 'New Note', palette: true },
  { name: 'note.get', title: 'Read Note' },
  { name: 'note.setContent', title: 'Set Note Content' },
  { name: 'note.setTitle', title: 'Rename Note' },
  { name: 'canvas.new', title: 'New Canvas', palette: true },
  { name: 'canvas.get', title: 'Read Canvas' },
  { name: 'canvas.save', title: 'Save Canvas' },
  { name: 'canvas.setTitle', title: 'Rename Canvas' },
  { name: 'canvas.addText', title: 'Add Text to Canvas' },
  { name: 'canvas.addLink', title: 'Add Link to Canvas' },
  { name: 'canvas.getElements', title: 'Canvas Elements' },
  { name: 'documents.list', title: 'List Notes and Canvases' },
  { name: 'documents.delete', title: 'Delete Note or Canvas' },
  { name: 'document.open', title: 'Open Note or Canvas' },
  { name: 'library.media', title: 'Media in Tabs' },
  { name: 'library.mediaRecent', title: 'Recently Played Media' },
  { name: 'liveFolder.editor', title: 'New Live Folder…', palette: true },
  { name: 'liveFolder.new', title: 'New Live Folder' },
  { name: 'liveFolder.refresh', title: 'Refresh Live Folder' },
  { name: 'liveFolder.refreshAll', title: 'Refresh All Live Folders', palette: true },
  { name: 'liveFolder.edit', title: 'Edit Live Folder' },
  { name: 'liveFolder.toggle', title: 'Expand or Collapse Live Folder' },
  { name: 'liveFolder.delete', title: 'Delete Live Folder' }
]

// round 3c: commands behind the full shortcut table, menus, onboarding and packaging
COMMANDS.push(
  { name: 'onboarding.open', title: 'Welcome to lathe', palette: true },
  { name: 'onboarding.complete', title: 'Finish Setup' },
  { name: 'import.chrome', title: 'Import Bookmarks from Chrome…', palette: true },
  { name: 'import.safari', title: 'Import Bookmarks from Safari…', palette: true },
  { name: 'import.firefox', title: 'Import Bookmarks from Firefox…', palette: true },
  { name: 'import.history', title: 'Import History from Another Browser…', palette: true },
  { name: 'style.export', title: 'Copy Style Share Code' },
  { name: 'style.import', title: 'Install Style from Clipboard', palette: true },
  { name: 'window.setBounds', title: 'Set Window Bounds' },
  { name: 'window.newBlank', title: 'New Blank Window', palette: true },
  { name: 'window.fullscreen', title: 'Enter or Exit Full Screen', palette: true },
  { name: 'window.minimize', title: 'Minimize Window', palette: true },
  { name: 'app.hide', title: 'Hide lathe' },
  { name: 'app.hideOthers', title: 'Hide Other Apps' },
  { name: 'app.about', title: 'About lathe', palette: true },
  { name: 'shortcuts.list', title: 'List Shortcuts' },
  { name: 'shortcuts.set', title: 'Change Shortcut' },
  { name: 'shortcuts.open', title: 'Keyboard Shortcuts', palette: true },
  { name: 'page.console', title: 'JavaScript Console', palette: true },
  { name: 'page.jumpToSelection', title: 'Jump to Selection', palette: true },
  { name: 'help.reportIssue', title: 'Report an Issue', palette: true }
)

/**
 * commands a private window never runs or offers: they make, order, delete or switch to regular spaces or profiles, or
 * replace them (Import lathe Data replaces every regular space, tab and archive entry; a sidebar import makes regular
 * spaces). History import stays: it only adds visits, to a regular profile, as nothing of a private window is kept
 */
export const NOT_IN_PRIVATE_WINDOWS: readonly string[] = [
  'space.new',
  'space.reorder',
  'space.delete',
  'profile.switch',
  'profile.new',
  'profile.rename',
  'profile.delete',
  'data.import',
  'import.arc'
]

/** the commands about spaces, which do nothing while spaces are off (Settings.spacesEnabled) */
export const isSpaceCommand = (name: string): boolean => name.startsWith('space.')

/** whether menus, the command bar and the shortcut lists offer a command: with spaces off Edit Colours takes the place of Edit Space */
export const isOffered = (name: string, spaces: boolean): boolean => (spaces ? name !== 'theme.edit' : !isSpaceCommand(name))

export const COMMAND_TITLES: Record<string, string> = Object.fromEntries(COMMANDS.map((c) => [c.name, c.title]))

export interface Binding {
  /** stable id used as the key of settings.shortcuts overrides */
  id: string
  /** the command the shortcut stands for (what shortcuts.list reports) */
  command: string
  payload?: unknown
  accelerator: string
  /** handled by before-input-event instead of a menu accelerator */
  raw?: boolean
  /**
   * offered to the page first: in a tab, before-input-event lets the key through and the menu accelerator runs it
   * only when the page leaves the key unhandled (no preventDefault in any frame), as Chrome does for Cmd+F in
   * pages with their own find (Google Docs). Ignored on a raw binding, which has no menu accelerator.
   */
  pageFirst?: boolean
  // round 3c
  /** label for commands whose metadata lives in another module */
  title?: string
  /** what the key actually runs when that differs from `command` (Cmd+T opens the command bar in new tab mode) */
  run?: { command: string; payload?: unknown }
}

const nums = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1)

/**
 * Default shortcuts (macOS), round 3c: the complete table, one row per default key of the reference
 * browser's shortcut list. Accelerator strings use Electron syntax. Bindings the menu bar does not
 * carry are handled by before-input-event (see src/main/shortcuts/Shortcuts.ts), so `raw` only forces that.
 */
export const DEFAULT_BINDINGS: Binding[] = [
  // tabs and the command bar
  { id: 'tab.new', command: 'tab.new', accelerator: 'Cmd+T', title: 'New Tab', run: { command: 'commandbar.open', payload: { mode: 'new' } } },
  { id: 'commandbar.current', command: 'commandbar.open', payload: { mode: 'current' }, accelerator: 'Cmd+L', title: 'Open Location' },
  // Cmd+K: the same bar on the current tab's URL, fully selected; Enter loads in this tab. Pages that use Cmd+K lose it.
  { id: 'commandbar.editUrl', command: 'commandbar.open', payload: { mode: 'current' }, accelerator: 'Cmd+K', title: 'Edit Current URL' },
  // Open File: a local page, PDF or picture in a new tab, as in Chrome and Safari
  { id: 'file.open', command: 'file.open', accelerator: 'Cmd+O' },
  { id: 'tab.close', command: 'tab.close', accelerator: 'Cmd+W' },
  { id: 'tab.reopen', command: 'tab.reopen', accelerator: 'Cmd+Shift+T' },
  { id: 'tab.archiveAllToday', command: 'tab.archiveAllToday', accelerator: 'Cmd+Shift+K' },
  { id: 'tab.togglePin', command: 'tab.togglePin', accelerator: 'Cmd+D' },
  // Chrome's Search Tabs key: every open tab of every space, with the count
  { id: 'tabs.search', command: 'tabs.search', accelerator: 'Cmd+Shift+A' },
  { id: 'sidebar.toggle', command: 'sidebar.toggle', accelerator: 'Cmd+S' },
  // F6, as in Chrome: the keyboard moves between the page and the sidebar
  { id: 'sidebar.focus', command: 'sidebar.focus', accelerator: 'F6' },
  // windows
  { id: 'window.new', command: 'window.new', accelerator: 'Cmd+N' },
  { id: 'window.newIncognito', command: 'window.newIncognito', accelerator: 'Cmd+Shift+N' },
  { id: 'window.newBlank', command: 'window.newBlank', accelerator: 'Ctrl+Cmd+N' },
  { id: 'window.close', command: 'window.close', accelerator: 'Cmd+Shift+W' },
  // moving around
  { id: 'tab.prev', command: 'tab.prev', accelerator: 'Cmd+Alt+Up' },
  { id: 'tab.next', command: 'tab.next', accelerator: 'Cmd+Alt+Down' },
  { id: 'tab.back', command: 'tab.back', accelerator: 'Cmd+[' },
  { id: 'tab.forward', command: 'tab.forward', accelerator: 'Cmd+]' },
  { id: 'tab.backBrace', command: 'tab.back', accelerator: 'Cmd+Shift+[', raw: true },
  { id: 'tab.forwardBrace', command: 'tab.forward', accelerator: 'Cmd+Shift+]', raw: true },
  ...nums(9).map((n) => ({ id: `tab.goTo:${n}`, command: 'tab.goTo', payload: { index: n - 1 }, accelerator: `Cmd+${n}` })),
  // Opt+1..9: the Nth tile of the Favorites grid (Cmd+1..9 counts every sidebar item)
  ...nums(9).map((n) => ({
    id: `favorite.goTo.${n}`,
    command: 'favorite.goTo',
    payload: { index: n - 1 },
    accelerator: `Alt+${n}`,
    title: `Go to Favorite ${n}`
  })),
  ...nums(9).map((n) => ({
    id: `space.switch:${n}`,
    command: 'space.switch',
    payload: { index: n - 1 },
    accelerator: `Ctrl+${n}`,
    raw: true
  })),
  { id: 'space.prev', command: 'space.prev', accelerator: 'Cmd+Alt+Left', raw: true },
  { id: 'space.next', command: 'space.next', accelerator: 'Cmd+Alt+Right', raw: true },
  { id: 'tab.cycleRecent', command: 'tab.cycleRecent', accelerator: 'Ctrl+Tab', raw: true },
  // Split View
  { id: 'split.add', command: 'split.add', accelerator: 'Ctrl+Shift+=', raw: true },
  { id: 'split.remove', command: 'split.remove', accelerator: 'Ctrl+Shift+-', raw: true },
  ...nums(4).map((n) => ({
    id: `split.focus:${n}`,
    command: 'split.focus',
    payload: { pane: n },
    accelerator: `Ctrl+Shift+${n}`,
    raw: true
  })),
  { id: 'split.focusNext', command: 'split.focusNext', accelerator: 'Ctrl+Shift+]', raw: true },
  { id: 'split.focusPrev', command: 'split.focusPrev', accelerator: 'Ctrl+Shift+[', raw: true },
  // Notes and Canvases (handlers live in the library module)
  { id: 'note.new', command: 'note.new', accelerator: 'Ctrl+N', title: 'New Note' },
  { id: 'note.newInSplit', command: 'note.new', payload: { split: true }, accelerator: 'Ctrl+Alt+N', title: 'New Note in Split View' },
  { id: 'canvas.new', command: 'canvas.new', accelerator: 'Ctrl+Shift+E', title: 'New Canvas' },
  { id: 'canvas.newAlt', command: 'canvas.new', accelerator: 'Ctrl+Shift+L', title: 'New Canvas', raw: true },
  // find and zoom
  // the find keys go to the page first (pageFirst): a page with its own find (Google Docs) keeps them
  { id: 'find.open', command: 'find.open', accelerator: 'Cmd+F', pageFirst: true },
  { id: 'find.replace', command: 'find.open', payload: { replace: true }, accelerator: 'Cmd+Alt+F', title: 'Find and Replace', pageFirst: true },
  { id: 'find.next', command: 'find.next', accelerator: 'Cmd+G', pageFirst: true },
  { id: 'find.prev', command: 'find.prev', accelerator: 'Cmd+Shift+G', pageFirst: true },
  { id: 'page.jumpToSelection', command: 'page.jumpToSelection', accelerator: 'Cmd+J' },
  { id: 'zoom.in', command: 'zoom.in', accelerator: 'Cmd+Plus' },
  { id: 'zoom.inEquals', command: 'zoom.in', accelerator: 'Cmd+=', raw: true },
  { id: 'zoom.out', command: 'zoom.out', accelerator: 'Cmd+-' },
  { id: 'zoom.reset', command: 'zoom.reset', accelerator: 'Cmd+0' },
  // loading
  { id: 'tab.reload', command: 'tab.reload', accelerator: 'Cmd+R' },
  { id: 'tab.hardReload', command: 'tab.hardReload', accelerator: 'Cmd+Shift+R' },
  { id: 'tab.stop', command: 'tab.stop', accelerator: 'Cmd+.' },
  { id: 'window.fullscreen', command: 'window.fullscreen', accelerator: 'Ctrl+Cmd+F' },
  // the page
  { id: 'page.devtools', command: 'page.devtools', accelerator: 'Cmd+Alt+I' },
  { id: 'page.console', command: 'page.console', accelerator: 'Cmd+Alt+J' },
  { id: 'page.viewSource', command: 'page.viewSource', accelerator: 'Cmd+Alt+U' },
  { id: 'page.copyUrl', command: 'page.copyUrl', accelerator: 'Cmd+Shift+C' },
  { id: 'page.copyUrlMarkdown', command: 'page.copyUrlMarkdown', accelerator: 'Cmd+Shift+Alt+C' },
  { id: 'page.saveAs', command: 'page.saveAs', accelerator: 'Cmd+Shift+S' },
  { id: 'page.print', command: 'page.print', accelerator: 'Cmd+P' },
  { id: 'page.capture', command: 'page.capture', accelerator: 'Cmd+Shift+2', title: 'Capture' },
  // Cmd+Shift+R is Force Reload, so reader mode takes Cmd+Alt+R
  { id: 'page.readerMode', command: 'page.readerMode', accelerator: 'Cmd+Alt+R', title: 'Reader Mode' },
  // places
  { id: 'library.open', command: 'library.open', accelerator: 'Cmd+Shift+L', raw: true },
  { id: 'downloads.open', command: 'downloads.open', accelerator: 'Cmd+Shift+J' },
  { id: 'history.open', command: 'history.open', accelerator: 'Cmd+Y', title: 'History' },
  { id: 'extensions.open', command: 'extensions.open', accelerator: 'Cmd+E' },
  { id: 'settings.open', command: 'settings.open', accelerator: 'Cmd+,' },
  // the app
  { id: 'app.hide', command: 'app.hide', accelerator: 'Cmd+H' },
  { id: 'app.hideOthers', command: 'app.hideOthers', accelerator: 'Cmd+Shift+H' },
  { id: 'window.minimize', command: 'window.minimize', accelerator: 'Cmd+M' },
  { id: 'app.quit', command: 'app.quit', accelerator: 'Cmd+Q' },
]

/**
 * the keys a page could plausibly own: the find keys of every Mac app and web page (Cmd+F, Cmd+Alt+F, Cmd+G,
 * Cmd+Shift+G), which pages with their own find (Google Docs) take. Normalized (normalizeAccelerator).
 */
export const PAGE_OWNABLE_KEYS: ReadonlySet<string> = new Set(['cmd+f', 'alt+cmd+f', 'cmd+g', 'shift+cmd+g'])

/**
 * The rule for pageFirst: it follows the command, and holds only while the binding's key is one a page could
 * plausibly own (PAGE_OWNABLE_KEYS). A find key the owner rebinds to another key (Cmd+Shift+P, F3) is browser-first
 * like every other shortcut, so a page can never swallow a key the owner picked for swyr; moved back to a find key,
 * it goes to the page first again. Another command bound to Cmd+F never becomes pageFirst.
 */
export function pageFirstFor(b: Binding, accelerator: string): boolean {
  if (!b.pageFirst) return false
  const norm = normalizeAccelerator(accelerator)
  return norm !== null && PAGE_OWNABLE_KEYS.has(norm)
}

export function resolveBindings(overrides: Record<string, string> | undefined): Binding[] {
  const all = withOverrides(overrides)
  if (!overrides || !Object.keys(overrides).length) return all
  // a key of spaces that was given to another command while they were off stays with that command
  const taken = new Set(all.filter((b) => !isSpaceCommand(b.command)).map((b) => normalizeAccelerator(b.accelerator)))
  return all.map((b) => (isSpaceCommand(b.command) && taken.has(normalizeAccelerator(b.accelerator)) ? { ...b, accelerator: '' } : b))
}

function withOverrides(overrides: Record<string, string> | undefined): Binding[] {
  return DEFAULT_BINDINGS.map((b) => {
    if (!overrides || !overrides[b.id]) return b
    const accelerator = overrides[b.id]
    const next: Binding = { ...b, accelerator }
    if (b.pageFirst && !pageFirstFor(b, accelerator)) delete next.pageFirst
    return next
  })
}

/** the command and payload a key press runs */
export function bindingAction(b: Binding): { command: string; payload?: unknown } {
  return b.run ?? { command: b.command, payload: b.payload }
}

/** a readable name for a binding row */
export function bindingTitle(b: Binding): string {
  const base = COMMAND_TITLES[b.command] ?? b.title ?? b.command
  if (b.title) return b.title
  const p = b.payload as { index?: number; pane?: number } | undefined
  if (p && typeof p.index === 'number') return `${base} ${p.index + 1}`
  if (p && typeof p.pane === 'number') return `${base} ${p.pane}`
  return base
}

const MODIFIER_ORDER = ['ctrl', 'alt', 'shift', 'cmd']
const KEY_ALIASES: Record<string, string> = { plus: '=', '+': '=', return: 'enter', esc: 'escape' }

/**
 * a canonical form of an accelerator for conflict checks: "Cmd+Shift+t" and "Shift+Command+T" are the same key,
 * and Cmd+Plus is Cmd+= on a US keyboard
 */
export function normalizeAccelerator(accel: string): string | null {
  const parts = accel.split('+')
  // "Cmd++" names the plus key
  if (accel.endsWith('++')) parts.splice(parts.length - 2, 2, 'plus')
  const mods = new Set<string>()
  let key = ''
  for (const raw of parts) {
    const p = raw.trim().toLowerCase()
    if (!p) continue
    if (p === 'cmd' || p === 'command' || p === 'cmdorctrl' || p === 'commandorcontrol' || p === 'meta' || p === 'super') mods.add('cmd')
    else if (p === 'ctrl' || p === 'control') mods.add('ctrl')
    else if (p === 'alt' || p === 'option') mods.add('alt')
    else if (p === 'shift') mods.add('shift')
    else if (key) return null
    else key = KEY_ALIASES[p] ?? p
  }
  if (!key) return null
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+')
}

const SYMBOLS: Record<string, string> = {
  cmd: '⌘',
  command: '⌘',
  cmdorctrl: '⌘',
  commandorcontrol: '⌘',
  ctrl: '⌃',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  plus: '+',
  tab: '⇥',
  enter: '↩',
  escape: '⎋'
}

export function acceleratorLabel(accel: string): string {
  // "Plus" names the key; "Cmd++" (a + as the key itself) is read the same way
  const parts = accel === '+' ? ['+'] : accel.endsWith('++') ? [...accel.slice(0, -2).split('+'), '+'] : accel.split('+')
  const order = ['⌃', '⌥', '⇧', '⌘']
  const mods: string[] = []
  let key = ''
  for (const p of parts) {
    const s = SYMBOLS[p.toLowerCase()]
    if (s && order.includes(s)) mods.push(s)
    else key = s ?? p.toUpperCase()
  }
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return mods.join('') + key
}

/** first shortcut label per command (for menus and the command bar) */
export function shortcutLabels(overrides: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const b of resolveBindings(overrides)) {
    const key = b.payload ? `${b.command}:${JSON.stringify(b.payload)}` : b.command
    if (!out[key]) out[key] = acceleratorLabel(b.accelerator)
  }
  return out
}

/**
 * the key each built-in menu role has on the Mac (Electron's defaults): a role item shows no accelerator of its own,
 * so the keys the app menu holds are read from here
 */
export const MENU_ROLE_ACCELERATORS: Readonly<Record<string, string>> = {
  undo: 'Cmd+Z',
  redo: 'Shift+Cmd+Z',
  cut: 'Cmd+X',
  copy: 'Cmd+C',
  paste: 'Cmd+V',
  pasteandmatchstyle: 'Alt+Shift+Cmd+V',
  selectall: 'Cmd+A',
  minimize: 'Cmd+M',
  close: 'Cmd+W',
  quit: 'Cmd+Q',
  hide: 'Cmd+H',
  hideothers: 'Alt+Cmd+H',
  reload: 'Cmd+R',
  forcereload: 'Shift+Cmd+R',
  toggledevtools: 'Alt+Cmd+I',
  togglefullscreen: 'Ctrl+Cmd+F',
  resetzoom: 'Cmd+0',
  zoomin: 'Cmd+Plus',
  zoomout: 'Cmd+-'
}

/**
 * keys no extension command may take, whatever the app menu shows: the Edit menu (undo, redo, cut, copy, paste,
 * paste and match style in both its forms, select all) and the system's own (quit, close, hide, hide others,
 * minimize, app switcher, Spotlight, Settings)
 */
export const RESERVED_APP_KEYS: ReadonlySet<string> = new Set(
  [
    'Cmd+Z', 'Shift+Cmd+Z', 'Cmd+X', 'Cmd+C', 'Cmd+V', 'Shift+Cmd+V', 'Alt+Shift+Cmd+V', 'Cmd+A',
    'Cmd+Q', 'Cmd+W', 'Cmd+H', 'Alt+Cmd+H', 'Cmd+M', 'Cmd+Tab', 'Shift+Cmd+Tab', 'Cmd+Space', 'Cmd+,'
  ].map((k) => normalizeAccelerator(k) as string)
)

const ARROWS = ['left', 'right', 'up', 'down']
/** the Emacs-style Control keys every macOS text field answers (start and end of line, kill, forward, back...) */
const CONTROL_TEXT_KEYS = 'abdefhklnoptvy'.split('')
/** keys named by a word in an accelerator that still type a character */
const TYPING_KEY_NAMES = ['space', 'comma', 'period', 'minus', 'plus']

/**
 * keys that edit text or switch the input source, which an extension command must never take from the page or a text
 * field: Command and Option with the arrows (with Shift to select), Command and Option with Delete, the Control text
 * keys, Control with the arrows (Mission Control), Control+Space, Control+Option+Space and Control+Command+Space (input
 * source and the character viewer), and Option with any key that types a character (Option+E, Option+Shift+-...)
 */
export function isTextEditingKey(norm: string): boolean {
  const parts = norm.split('+')
  const key = parts.pop() ?? ''
  const mods = new Set(parts)
  const only = (...want: string[]): boolean => mods.size === want.length && want.every((m) => mods.has(m))
  if (ARROWS.includes(key)) {
    if (only('cmd') || only('shift', 'cmd') || only('alt') || only('alt', 'shift') || only('ctrl')) return true
  }
  if (key === 'backspace' || key === 'delete') {
    if (only('cmd') || only('alt') || only('ctrl')) return true
  }
  if (only('ctrl') && CONTROL_TEXT_KEYS.includes(key)) return true
  if (key === 'space' && (only('ctrl') || only('ctrl', 'alt') || only('ctrl', 'cmd'))) return true
  // Option, with or without Shift, and a key that types: a letter, a digit, punctuation or the space bar
  if ((only('alt') || only('alt', 'shift')) && (key.length === 1 || TYPING_KEY_NAMES.includes(key))) return true
  return false
}

/** the Control keys of a text field that select with Shift, and with Option go by words (with Shift selecting too) */
const CONTROL_SHIFT_TEXT_KEYS = 'abefnpv'.split('')
const CONTROL_OPTION_TEXT_KEYS = 'bf'.split('')

/**
 * whether a shortcut's key types a character or edits text in a text field, which then gets the key instead: Option
 * with any key but the F keys, and the system's text keys with Control. Never a key with Command. (Wider than
 * isTextEditingKey for Control: that one says which keys no extension may ask for.)
 */
export function isFieldKey(accelerator: string): boolean {
  const parts = (normalizeAccelerator(accelerator) ?? '').split('+')
  const key = parts.pop() ?? ''
  const has = (m: string): boolean => parts.includes(m)
  if (has('cmd') || /^f\d+$/.test(key)) return false
  if (has('ctrl') && has('alt')) return CONTROL_OPTION_TEXT_KEYS.includes(key)
  if (has('alt')) return true
  if (!has('ctrl')) return false
  if (ARROWS.includes(key) || ['backspace', 'delete', 'enter', "'"].includes(key)) return true
  return has('shift') ? CONTROL_SHIFT_TEXT_KEYS.includes(key) : key === '/' || CONTROL_TEXT_KEYS.includes(key)
}

/** whether a shortcut has Control or Option and no Command; every key isFieldKey names is one */
export function isWithoutCmd(accelerator: string): boolean {
  const parts = (normalizeAccelerator(accelerator) ?? '').split('+').slice(0, -1)
  return !parts.includes('cmd') && (parts.includes('ctrl') || parts.includes('alt'))
}

/** whether an accelerator is a key the app keeps: a reserved key, a text-editing key or one the app menu holds (menuKeys) */
export function isReservedAccelerator(accelerator: string, menuKeys: Iterable<string> = []): boolean {
  const norm = normalizeAccelerator(accelerator)
  if (!norm) return false
  if (RESERVED_APP_KEYS.has(norm)) return true
  if (isTextEditingKey(norm)) return true
  for (const k of menuKeys) if (normalizeAccelerator(k) === norm) return true
  return false
}
