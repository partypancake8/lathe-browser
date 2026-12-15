// swyr's extension API layer on top of electron-chrome-extensions: the side panel API, the debugger API, tab groups
// and the gaps of the library (see misc.ts), installed on the router of every profile session. The matching
// chrome.* functions are defined in extension contexts by src/preload/extension-apis.ts (namespaces the library
// does not have) and src/preload/extension.ts (fixes to the library's own).
import type { Session, WebContents } from 'electron'
import type { LibraryContext, TabsInternals } from './common'
import { DebuggerApi } from './debugger'
import type { ExtensionApiHost } from './host'
import { MiscApis } from './misc'
import { SidePanels } from './sidePanel'
import { TabGroups } from './tabGroups'

interface LibraryInternals {
  ctx: LibraryContext
  api: {
    tabs: TabsInternals
    contextMenus: { menus: Map<string, Map<string | number, Record<string, unknown>>> }
  }
}

export class ExtensionApis {
  readonly sidePanels: SidePanels
  readonly debugger: DebuggerApi
  readonly tabGroups: TabGroups
  readonly misc: MiscApis
  private readonly internals = new Map<Session, LibraryInternals>()

  constructor(readonly host: ExtensionApiHost) {
    const tabsOf = (ses: Session): TabsInternals | undefined => this.internals.get(ses)?.api.tabs
    this.sidePanels = new SidePanels(host)
    this.debugger = new DebuggerApi(host)
    this.tabGroups = new TabGroups(host, tabsOf)
    this.misc = new MiscApis(host, tabsOf, (ses, id) => this.tabGroups.groupIdOf(ses, id), (ses) => this.internals.get(ses)?.api.contextMenus.menus)
  }

  /** install the handlers on one profile session's extensions library instance */
  install(library: unknown): void {
    const lib = library as LibraryInternals
    this.internals.set(lib.ctx.session, lib)
    this.sidePanels.install(lib.ctx)
    this.debugger.install(lib.ctx)
    this.tabGroups.install(lib.ctx)
    this.misc.install(lib.ctx)
  }

  /** the library's tab details hook: what swyr knows about a tab that the library does not */
  assignTabDetails(details: Record<string, unknown>, tab: WebContents): void {
    if (tab.isDestroyed()) return
    details.index = this.host.tabIndex(tab)
    details.pinned = this.host.tabPinned(tab)
    details.groupId = this.tabGroups.groupIdOf(tab.session, tab.id)
    details.highlighted = details.active === true
  }
}

let current: ExtensionApis | null = null
export function setExtensionApis(a: ExtensionApis): void {
  current = a
}
export function extensionApis(): ExtensionApis | null {
  return current
}
