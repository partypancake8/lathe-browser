// chrome.tabGroups with chrome.tabs.group and ungroup: groups an extension makes of its tabs, kept in memory per
// profile session like Chrome keeps them per browser run. swyr's sidebar folders are the person's own lasting
// organisation, so extension groups do not move tabs into folders; a grouped tab shows its group's colour in the
// sidebar instead. Tabs report their groupId, and the tabGroups and tabs.onUpdated events fire as in Chrome.
import type { Session, WebContents } from 'electron'
import { apiHandler, isRecord, type LibraryContext, type TabsInternals } from './common'
import type { ExtensionApiHost } from './host'
import { GROUP_COLORS, isGroupColor, type GroupColor } from './patterns'

export const TAB_GROUP_ID_NONE = -1

export interface TabGroup {
  id: number
  title: string
  color: GroupColor
  collapsed: boolean
  windowId: number
  shared: false
}

interface SessionGroups {
  groups: Map<number, TabGroup>
  /** tab id to group id */
  member: Map<number, number>
}

let nextGroupId = 1

export class TabGroups {
  private readonly bySession = new Map<Session, SessionGroups>()
  private readonly watched = new WeakSet<WebContents>()

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly tabsOf: (ses: Session) => TabsInternals | undefined
  ) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    const ses = ctx.session
    this.bySession.set(ses, { groups: new Map(), member: new Map() })
    apiHandler(r, 'tabGroups.get', (_e, id) => this.get(ses, id), 'tabGroups')
    apiHandler(r, 'tabGroups.query', (_e, q) => this.query(ses, q), 'tabGroups')
    apiHandler(r, 'tabGroups.update', (_e, id, props) => this.update(ctx, id, props), 'tabGroups')
    apiHandler(r, 'tabGroups.move', (_e, id) => this.get(ses, id), 'tabGroups')
    // Chrome gates tabs.group and ungroup on the tabs API itself
    apiHandler(r, 'tabs.group', (_e, opts) => this.group(ctx, opts))
    apiHandler(r, 'tabs.ungroup', (_e, ids) => this.ungroup(ctx, ids))
  }

  private state(ses: Session): SessionGroups {
    let s = this.bySession.get(ses)
    if (!s) this.bySession.set(ses, (s = { groups: new Map(), member: new Map() }))
    return s
  }

  /** the group a tab is in, for tab details */
  groupIdOf(ses: Session, tabId: number): number {
    return this.bySession.get(ses)?.member.get(tabId) ?? TAB_GROUP_ID_NONE
  }

  private get(ses: Session, id: unknown): TabGroup {
    const g = typeof id === 'number' ? this.state(ses).groups.get(id) : undefined
    if (!g) throw new Error(`No group with id: ${String(id)}.`)
    return { ...g }
  }

  private query(ses: Session, q: unknown): TabGroup[] {
    const info = isRecord(q) ? q : {}
    const current = this.host.focusedWindow()?.id
    return [...this.state(ses).groups.values()]
      .filter((g) => {
        if (typeof info.title === 'string' && !new RegExp('^' + info.title.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(g.title)) return false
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

  private update(ctx: LibraryContext, id: unknown, props: unknown): TabGroup {
    const g = typeof id === 'number' ? this.state(ctx.session).groups.get(id) : undefined
    if (!g) throw new Error(`No group with id: ${String(id)}.`)
    const p = isRecord(props) ? props : {}
    if (typeof p.title === 'string') g.title = p.title
    if (p.color !== undefined) {
      if (!isGroupColor(p.color)) throw new Error(`Invalid color: ${String(p.color)}.`)
      g.color = p.color
    }
    if (typeof p.collapsed === 'boolean') g.collapsed = p.collapsed
    ctx.router.broadcastEvent('tabGroups.onUpdated', { ...g })
    this.showMembers(ctx, g.id)
    return { ...g }
  }

  private tabIds(ids: unknown): number[] {
    const list = Array.isArray(ids) ? ids : [ids]
    if (!list.length || !list.every((x) => typeof x === 'number')) throw new Error('Invalid tab ids.')
    return list as number[]
  }

  private group(ctx: LibraryContext, opts: unknown): number {
    if (!isRecord(opts)) throw new Error('Invalid options.')
    const s = this.state(ctx.session)
    const ids = this.tabIds(opts.tabIds)
    const tabs = ids.map((id) => {
      const wc = ctx.store.getTabById(id)
      if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${id}.`)
      return wc
    })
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
      ctx.router.broadcastEvent('tabGroups.onCreated', { ...g })
    }
    const left = new Set<number>()
    for (const wc of tabs) {
      const before = s.member.get(wc.id)
      if (before !== undefined && before !== g.id) left.add(before)
      s.member.set(wc.id, g.id)
      this.watch(ctx, wc)
      this.changed(ctx, wc)
    }
    for (const id of left) this.dropIfEmpty(ctx, id)
    return g.id
  }

  private ungroup(ctx: LibraryContext, ids: unknown): undefined {
    const s = this.state(ctx.session)
    const left = new Set<number>()
    for (const id of this.tabIds(ids)) {
      const wc = ctx.store.getTabById(id)
      if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${id}.`)
      const g = s.member.get(id)
      if (g === undefined) continue
      s.member.delete(id)
      left.add(g)
      this.changed(ctx, wc)
    }
    for (const id of left) this.dropIfEmpty(ctx, id)
    return undefined
  }

  private dropIfEmpty(ctx: LibraryContext, id: number): void {
    const s = this.state(ctx.session)
    if ([...s.member.values()].includes(id)) return
    const g = s.groups.get(id)
    if (!g) return
    s.groups.delete(id)
    ctx.router.broadcastEvent('tabGroups.onRemoved', { ...g })
  }

  private watch(ctx: LibraryContext, wc: WebContents): void {
    if (this.watched.has(wc)) return
    this.watched.add(wc)
    const id = wc.id
    wc.once('destroyed', () => {
      const s = this.state(ctx.session)
      const g = s.member.get(id)
      s.member.delete(id)
      if (g !== undefined) this.dropIfEmpty(ctx, g)
    })
  }

  /** a tab's group changed: its details refresh (tabs.onUpdated with groupId) and the sidebar shows the group */
  private changed(ctx: LibraryContext, wc: WebContents): void {
    this.tabsOf(ctx.session)?.onUpdated(wc.id)
    const gid = this.groupIdOf(ctx.session, wc.id)
    const g = gid === TAB_GROUP_ID_NONE ? undefined : this.state(ctx.session).groups.get(gid)
    this.host.setTabRuntime(wc, { group: g ? { id: g.id, title: g.title, color: g.color } : undefined })
    this.host.changed()
  }

  private showMembers(ctx: LibraryContext, groupId: number): void {
    const s = this.state(ctx.session)
    for (const [tabId, gid] of s.member) {
      if (gid !== groupId) continue
      const wc = ctx.store.getTabById(tabId)
      if (wc && !wc.isDestroyed()) this.changed(ctx, wc)
    }
  }
}
