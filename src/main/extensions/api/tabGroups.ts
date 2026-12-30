// chrome.tabGroups with chrome.tabs.group and ungroup: groups an extension makes of its tabs, kept in memory per
// profile session like Chrome keeps them per browser run. swyr's sidebar folders are the person's own lasting
// organisation, so extension groups do not move tabs into folders; a grouped tab shows its group's colour in the
// sidebar instead. Tabs report their groupId, and the tabGroups and tabs.onUpdated events fire as in Chrome.
// Each extension has groups of its own: it sees, changes and hears about only the groups it made (a tab's groupId
// is -1 to every other extension), so one extension can neither read nor rearrange another's. The sidebar shows the
// group a tab joined last.
import type { Session, WebContents } from 'electron'
import { apiHandler, isRecord, type ApiEvent, type LibraryContext, type TabsInternals } from './common'
import type { ExtensionApiHost } from './host'
import { lastWindowFor } from './lastWindow'
import { GROUP_COLORS, globMatch, isGroupColor, type GroupColor } from './patterns'

export const TAB_GROUP_ID_NONE = -1

export interface TabGroup {
  id: number
  title: string
  color: GroupColor
  collapsed: boolean
  windowId: number
  shared: false
}

interface ExtensionGroups {
  groups: Map<number, TabGroup>
  /** tab id to group id */
  member: Map<number, number>
}

let nextGroupId = 1

export class TabGroups {
  /** per profile session, per extension id */
  private readonly bySession = new Map<Session, Map<string, ExtensionGroups>>()
  /** per profile session: tab id to the extension whose group it joined last (what the sidebar shows) */
  private readonly shown = new Map<Session, Map<number, string>>()
  private readonly watched = new WeakSet<WebContents>()

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly tabsOf: (ses: Session) => TabsInternals | undefined,
    /** puts tabs next to each other at an index of their window's tab order (TabsExtra.moveTogether); true when one moved */
    private readonly moveTabs: (e: ApiEvent, ctx: LibraryContext, tabs: WebContents[], props: unknown) => boolean
  ) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    const ses = ctx.session
    this.bySession.set(ses, new Map())
    this.shown.set(ses, new Map())
    apiHandler(r, 'tabGroups.get', (e, id) => this.get(ses, e.extension.id, id), 'tabGroups')
    apiHandler(r, 'tabGroups.query', (e, q) => this.query(ses, e.extension.id, q), 'tabGroups')
    apiHandler(r, 'tabGroups.update', (e, id, props) => this.update(ctx, e.extension.id, id, props), 'tabGroups')
    apiHandler(r, 'tabGroups.move', (e, id, props) => this.move(e, ctx, id, props), 'tabGroups')
    // Chrome gates tabs.group and ungroup on the tabs API itself
    apiHandler(r, 'tabs.group', (e, opts) => this.group(ctx, e.extension.id, opts))
    apiHandler(r, 'tabs.ungroup', (e, ids) => this.ungroup(ctx, e.extension.id, ids))
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => this.forgetExtension(ctx, ext.id))
  }

  private state(ses: Session, extensionId: string): ExtensionGroups {
    let all = this.bySession.get(ses)
    if (!all) this.bySession.set(ses, (all = new Map()))
    let s = all.get(extensionId)
    if (!s) all.set(extensionId, (s = { groups: new Map(), member: new Map() }))
    return s
  }

  /** the group a tab is in, as extension `extensionId` sees it: only its own groups, else -1 */
  groupIdFor(ses: Session, tabId: number, extensionId: string): number {
    return this.bySession.get(ses)?.get(extensionId)?.member.get(tabId) ?? TAB_GROUP_ID_NONE
  }

  private get(ses: Session, extensionId: string, id: unknown): TabGroup {
    const g = typeof id === 'number' ? this.state(ses, extensionId).groups.get(id) : undefined
    if (!g) throw new Error(`No group with id: ${String(id)}.`)
    return { ...g }
  }

  private query(ses: Session, extensionId: string, q: unknown): TabGroup[] {
    const info = isRecord(q) ? q : {}
    const current = lastWindowFor(this.host, ses)?.id
    return [...this.state(ses, extensionId).groups.values()]
      .filter((g) => {
        if (typeof info.title === 'string' && !globMatch(info.title, g.title)) return false
        if (typeof info.color === 'string' && info.color !== g.color) return false
        if (typeof info.collapsed === 'boolean' && info.collapsed !== g.collapsed) return false
        if (typeof info.shared === 'boolean' && info.shared !== g.shared) return false
        if (typeof info.windowId === 'number') {
          const want = info.windowId === -2 ? current : info.windowId
          if (g.windowId !== want) return false
        }
        return true
      })
      .map((g) => ({ ...g }))
  }

  private update(ctx: LibraryContext, extensionId: string, id: unknown, props: unknown): TabGroup {
    const g = typeof id === 'number' ? this.state(ctx.session, extensionId).groups.get(id) : undefined
    if (!g) throw new Error(`No group with id: ${String(id)}.`)
    const p = isRecord(props) ? props : {}
    // checked first: a refused update changes nothing
    if (p.color !== undefined && !isGroupColor(p.color)) throw new Error(`Invalid color: ${String(p.color)}.`)
    if (typeof p.title === 'string') g.title = p.title
    if (isGroupColor(p.color)) g.color = p.color
    if (typeof p.collapsed === 'boolean') g.collapsed = p.collapsed
    ctx.router.sendEvent(extensionId, 'tabGroups.onUpdated', { ...g })
    this.showMembers(ctx, extensionId, g.id)
    return { ...g }
  }

  /** the group's tabs move together, in the order they have; each stays in its section and folder (as in tabs.move) */
  private move(e: ApiEvent, ctx: LibraryContext, id: unknown, props: unknown): TabGroup {
    const extensionId = e.extension.id
    const g = this.get(ctx.session, extensionId, id)
    const tabs = [...this.state(ctx.session, extensionId).member]
      .filter(([, gid]) => gid === g.id)
      .map(([tabId]) => ctx.store.getTabById(tabId))
      .filter((wc): wc is WebContents => !!wc && !wc.isDestroyed())
    if (this.moveTabs(e, ctx, tabs, props)) ctx.router.sendEvent(extensionId, 'tabGroups.onMoved', { ...g })
    return g
  }

  private tabIds(ids: unknown): number[] {
    const list = Array.isArray(ids) ? ids : [ids]
    if (!list.length || !list.every((x) => typeof x === 'number')) throw new Error('Invalid tab ids.')
    return list as number[]
  }

  private tabsById(ctx: LibraryContext, ids: unknown): Array<{ id: number; wc: WebContents }> {
    return this.tabIds(ids).map((id) => {
      const wc = ctx.store.getTabById(id)
      if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${id}.`)
      return { id, wc }
    })
  }

  private group(ctx: LibraryContext, extensionId: string, opts: unknown): number {
    if (!isRecord(opts)) throw new Error('Invalid options.')
    const s = this.state(ctx.session, extensionId)
    const tabs = this.tabsById(ctx, opts.tabIds).map((x) => x.wc)
    let g: TabGroup | undefined
    if (opts.groupId !== undefined) {
      g = typeof opts.groupId === 'number' ? s.groups.get(opts.groupId) : undefined
      if (!g) throw new Error(`No group with id: ${String(opts.groupId)}.`)
    } else {
      const create = isRecord(opts.createProperties) ? opts.createProperties : {}
      const windowId = typeof create.windowId === 'number' ? create.windowId : (this.host.windowOfTab(tabs[0])?.id ?? -1)
      const color = GROUP_COLORS[s.groups.size % GROUP_COLORS.length]
      g = { id: nextGroupId++, title: '', color, collapsed: false, windowId, shared: false }
      s.groups.set(g.id, g)
      ctx.router.sendEvent(extensionId, 'tabGroups.onCreated', { ...g })
    }
    const left = new Set<number>()
    for (const wc of tabs) {
      const before = s.member.get(wc.id)
      if (before !== undefined && before !== g.id) left.add(before)
      s.member.set(wc.id, g.id)
      this.shown.get(ctx.session)?.set(wc.id, extensionId)
      this.watch(ctx, wc)
      this.changed(ctx, extensionId, wc)
    }
    for (const id of left) this.dropIfEmpty(ctx, extensionId, id)
    return g.id
  }

  private ungroup(ctx: LibraryContext, extensionId: string, ids: unknown): undefined {
    const s = this.state(ctx.session, extensionId)
    const left = new Set<number>()
    // every tab is looked up first: a refused call changes nothing
    for (const { id, wc } of this.tabsById(ctx, ids)) {
      const g = s.member.get(id)
      if (g === undefined) continue
      s.member.delete(id)
      left.add(g)
      this.changed(ctx, extensionId, wc)
    }
    for (const id of left) this.dropIfEmpty(ctx, extensionId, id)
    return undefined
  }

  private dropIfEmpty(ctx: LibraryContext, extensionId: string, id: number): void {
    const s = this.state(ctx.session, extensionId)
    if ([...s.member.values()].includes(id)) return
    const g = s.groups.get(id)
    if (!g) return
    s.groups.delete(id)
    ctx.router.sendEvent(extensionId, 'tabGroups.onRemoved', { ...g })
  }

  private watch(ctx: LibraryContext, wc: WebContents): void {
    if (this.watched.has(wc)) return
    this.watched.add(wc)
    const id = wc.id
    wc.once('destroyed', () => {
      this.shown.get(ctx.session)?.delete(id)
      for (const [extensionId, s] of this.bySession.get(ctx.session) ?? []) {
        const g = s.member.get(id)
        s.member.delete(id)
        if (g !== undefined) this.dropIfEmpty(ctx, extensionId, g)
      }
    })
  }

  /** the extension was turned off or removed: its groups go, and the sidebar stops showing them */
  private forgetExtension(ctx: LibraryContext, extensionId: string): void {
    const s = this.bySession.get(ctx.session)?.get(extensionId)
    if (!s) return
    this.bySession.get(ctx.session)?.delete(extensionId)
    for (const tabId of s.member.keys()) {
      const wc = ctx.store.getTabById(tabId)
      if (wc && !wc.isDestroyed()) this.showInSidebar(ctx, wc)
    }
  }

  /**
   * a tab's group changed for one extension: that extension hears tabs.onUpdated with the tab's new groupId (no
   * other extension sees the group), and the sidebar shows the group
   */
  private changed(ctx: LibraryContext, extensionId: string, wc: WebContents): void {
    const details = this.tabsOf(ctx.session)?.getTabDetails(wc)
    if (details) ctx.router.sendEvent(extensionId, 'tabs.onUpdated', wc.id, { groupId: this.groupIdFor(ctx.session, wc.id, extensionId) }, { ...details })
    this.showInSidebar(ctx, wc)
  }

  /** the sidebar shows the group the tab joined last, or the group it is still in for another extension */
  private showInSidebar(ctx: LibraryContext, wc: WebContents): void {
    const all = this.bySession.get(ctx.session)
    const shown = this.shown.get(ctx.session)
    let owner = shown?.get(wc.id)
    if (!owner || this.groupIdFor(ctx.session, wc.id, owner) === TAB_GROUP_ID_NONE) {
      owner = [...(all?.entries() ?? [])].find(([, s]) => s.member.has(wc.id))?.[0]
      if (owner) shown?.set(wc.id, owner)
      else shown?.delete(wc.id)
    }
    const gid = owner ? this.groupIdFor(ctx.session, wc.id, owner) : TAB_GROUP_ID_NONE
    const g = owner && gid !== TAB_GROUP_ID_NONE ? all?.get(owner)?.groups.get(gid) : undefined
    this.host.setTabRuntime(wc, { group: g ? { id: g.id, title: g.title, color: g.color } : undefined })
    this.host.changed()
  }

  private showMembers(ctx: LibraryContext, extensionId: string, groupId: number): void {
    const s = this.state(ctx.session, extensionId)
    for (const [tabId, gid] of s.member) {
      if (gid !== groupId) continue
      const wc = ctx.store.getTabById(tabId)
      if (wc && !wc.isDestroyed()) this.showInSidebar(ctx, wc)
    }
  }
}
