// swyr's extension API layer on top of electron-chrome-extensions: the side panel API, the debugger API, tab groups
// and the gaps of the library (see misc.ts), installed on the router of every profile session. The matching
// chrome.* functions are defined in extension contexts by src/preload/extensionApis.ts and extensionApiWorld.ts
// (namespaces the library does not have, and fixes to the library's own).
import type { ContextMenuParams, MenuItemConstructorOptions, Session, WebContents } from 'electron'
import { ActiveTabGrants } from './activeTab'
import type { LibraryContext, TabsInternals } from './common'
import { DebuggerApi } from './debugger'
import type { ExtensionApiHost } from './host'
import { MiscApis } from './misc'
import { matchesPattern } from './patterns'
import { installSenderKinds } from './senders'
import { SidePanels } from './sidePanel'
import { TabGroups } from './tabGroups'

interface LibraryInternals {
  ctx: LibraryContext
  api: {
    tabs: TabsInternals
    contextMenus: {
      menus: Map<string, Map<string | number, Record<string, unknown>>>
      onClicked(extensionId: string, menuItemId: string | number, wc: WebContents, params: ContextMenuParams): void
    }
  }
}

export class ExtensionApis {
  readonly sidePanels: SidePanels
  readonly debugger: DebuggerApi
  readonly tabGroups: TabGroups
  readonly misc: MiscApis
  /** activeTab grants made by gestures on an extension (toolbar button, its menu items) */
  readonly activeTab = new ActiveTabGrants()
  private readonly internals = new Map<Session, LibraryInternals>()

  constructor(readonly host: ExtensionApiHost) {
    const tabsOf = (ses: Session): TabsInternals | undefined => this.internals.get(ses)?.api.tabs
    this.sidePanels = new SidePanels(host)
    this.debugger = new DebuggerApi(host)
    this.tabGroups = new TabGroups(host, tabsOf)
    this.misc = new MiscApis(host, tabsOf, (ses, id) => this.tabGroups.groupIdOf(ses, id), (ses) => this.internals.get(ses)?.api.contextMenus.menus, this.activeTab)
  }

  /** install the handlers on one profile session's extensions library instance */
  install(library: unknown): void {
    const lib = library as LibraryInternals
    this.internals.set(lib.ctx.session, lib)
    this.sidePanels.install(lib.ctx)
    this.debugger.install(lib.ctx)
    this.tabGroups.install(lib.ctx)
    this.misc.install(lib.ctx)
    installSenderKinds(lib.ctx)
    lib.ctx.session.extensions.on('extension-unloaded', (_e, ext) => this.activeTab.forgetExtension(ext.id))
  }

  /**
   * the chrome.contextMenus items for a right-click in a page: one submenu per extension, named after it, so an
   * extension's items can never pass for swyr's own. Choosing one grants the extension activeTab on the tab and
   * reaches its contextMenus.onClicked.
   */
  contextMenuItems(wc: WebContents, params: ContextMenuParams): MenuItemConstructorOptions[] {
    const lib = this.internals.get(wc.session)
    if (!lib) return []
    const contexts = new Set(['all'])
    if (params.mediaType === 'image' || params.mediaType === 'video' || params.mediaType === 'audio') contexts.add(params.mediaType)
    if (params.linkURL) contexts.add('link')
    if (params.frameURL) contexts.add('frame')
    if (params.selectionText) contexts.add('selection')
    if (params.isEditable) contexts.add('editable')
    if (contexts.size === 1 || params.pageURL) contexts.add('page')
    const target = params.srcURL || params.linkURL
    const doc = params.frameURL || params.pageURL || wc.getURL()
    const matches = (props: Record<string, unknown>): boolean => {
      if (props.visible === false) return false
      const want = Array.isArray(props.contexts) ? props.contexts : typeof props.contexts === 'string' ? [props.contexts] : ['page']
      if (!want.some((c) => contexts.has(String(c)))) return false
      const tp = Array.isArray(props.targetUrlPatterns) ? props.targetUrlPatterns : []
      if (tp.length && target && !tp.some((p) => matchesPattern(String(p), target))) return false
      const dp = Array.isArray(props.documentUrlPatterns) ? props.documentUrlPatterns : []
      if (dp.length && !dp.some((p) => matchesPattern(String(p), doc))) return false
      return true
    }
    const out: MenuItemConstructorOptions[] = []
    for (const [extensionId, items] of lib.api.contextMenus.menus) {
      const ext = wc.session.extensions.getExtension(extensionId)
      if (!ext) continue
      const all = [...items.values()]
      const build = (parent: unknown): MenuItemConstructorOptions[] =>
        all
          .filter((p) => (p.parentId ?? null) === (parent ?? null) && matches(p))
          .map((p): MenuItemConstructorOptions => {
            if (p.type === 'separator') return { type: 'separator' }
            const id = p.id as string | number
            const title = String(p.title ?? '')
            const label = params.selectionText && title.includes('%s') ? title.split('%s').join(params.selectionText.slice(0, 80)) : title
            const children = build(id)
            if (children.length) return { label, enabled: p.enabled !== false, submenu: children }
            return {
              label,
              enabled: p.enabled !== false,
              ...(p.type === 'checkbox' || p.type === 'radio' ? { type: p.type, checked: p.checked === true } : {}),
              click: () => {
                if (wc.isDestroyed()) return
                this.activeTab.grant(wc, extensionId)
                lib.api.contextMenus.onClicked(extensionId, id, wc, params)
              }
            }
          })
      const top = build(null)
      if (top.length) out.push({ label: ext.name || extensionId, submenu: top })
    }
    return out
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
