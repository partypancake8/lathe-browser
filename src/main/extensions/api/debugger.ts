// chrome.debugger on top of webContents.debugger, for swyr's web page tabs only: never swyr:// pages, local files,
// swyr's own UI or another extension's pages. It is per extension and needs the "debugger" manifest permission; an
// extension's first attach asks the person once in the tab's window (the answer stays with the extension and can be
// revoked in Extensions). While attached, the tab shows which extension is debugging it, with a button that detaches
// it. The debugger detaches when the tab closes or leaves the web, and when the extension is turned off or removed.
// Leaving the web is checked where the navigation starts, at every redirect (a web page that redirects to a page the
// extension may not debug: swyr://, a local file, another extension's page) and when a page commits, and no command
// is sent to a tab that shows such a page.
// The tab's own frames and workers are reached through Target.setAutoAttach: a child session is handed to the
// extension only when its target is a page it may debug (another extension's frame or worker is detached at once and
// never named to it, and a child that moves to such a page is detached then), and commands go only to the tab itself
// or to a child session handed over this way. Network and Fetch events and results reach the extension without
// cookies or Authorization headers.
import type { Session, WebContents } from 'electron'
import { apiHandler, isRecord, type ApiEvent, type LibraryContext } from './common'
import type { ExtensionApiHost } from './host'
import { debuggerCommandRefusal, debuggerPayloadWithoutCredentials, mayDebugUrl } from './patterns'

const PROTOCOL_VERSION = '1.3'

interface Attachment {
  extensionId: string
  name: string
  ses: Session
  ctx: LibraryContext
  wc: WebContents
  /** the child sessions handed to the extension, with their target ids */
  sessions: Map<string, string>
  dispose(): void
}

type DetachReason = 'target_closed' | 'canceled_by_user'

function versionOk(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true
  const m = /^(\d+)\.(\d+)$/.exec(String(v))
  if (!m) return false
  const [maj, min] = PROTOCOL_VERSION.split('.').map(Number)
  return Number(m[1]) === maj && Number(m[2]) <= min
}

export class DebuggerApi {
  private readonly attached = new Map<WebContents, Attachment>()
  private readonly ids = new WeakMap<WebContents, string>()

  constructor(private readonly host: ExtensionApiHost) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    const P = 'debugger'
    apiHandler(r, 'debugger.attach', (e, target, version) => this.attach(e, ctx, target, version), P)
    apiHandler(r, 'debugger.detach', (e, target) => this.detachFromApi(e, ctx, target), P)
    apiHandler(r, 'debugger.sendCommand', (e, target, method, params) => this.sendCommand(e, ctx, target, method, params), P)
    apiHandler(r, 'debugger.getTargets', (e) => this.getTargets(e, ctx), P)
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      for (const a of [...this.attached.values()]) if (a.ses === ctx.session && a.extensionId === ext.id) this.end(a, null)
    })
  }

  private targetId(wc: WebContents): string {
    let id = this.ids.get(wc)
    if (!id) this.ids.set(wc, (id = `tab-${wc.id}`))
    return id
  }

  /** the tab a Debuggee names: { tabId } or a { targetId } from getTargets; extensions and other targets are refused */
  private resolve(ctx: LibraryContext, target: unknown): { wc: WebContents; tabId: number } {
    if (!isRecord(target)) throw new Error('Invalid debuggee.')
    if (target.extensionId !== undefined) throw new Error('Cannot attach to this target.')
    let wc: WebContents | undefined
    if (typeof target.tabId === 'number') wc = ctx.store.getTabById(target.tabId)
    else if (typeof target.targetId === 'string') wc = [...ctx.store.tabs].find((t) => !t.isDestroyed() && this.targetId(t) === target.targetId)
    else throw new Error('Either tabId, extensionId or targetId must be specified.')
    if (!wc || wc.isDestroyed()) throw new Error(typeof target.tabId === 'number' ? `No tab with given id ${target.tabId}.` : `No target with given id ${String(target.targetId)}.`)
    return { wc, tabId: wc.id }
  }

  private async attach(e: ApiEvent, ctx: LibraryContext, target: unknown, version: unknown): Promise<unknown> {
    const { wc, tabId } = this.resolve(ctx, target)
    if (!versionOk(version)) throw new Error(`Requested protocol version is not supported: ${String(version)}.`)
    if (!this.host.windowOfTab(wc) || !mayDebugUrl(wc.getURL(), e.extension.id)) throw new Error(`Cannot access contents of url "${wc.getURL()}".`)
    if (this.attached.has(wc) || wc.debugger.isAttached()) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`)
    const label = this.host.extensionLabel(ctx.session, e.extension.id)
    let answer = this.host.extensionPermission(ctx.session, e.extension.id, 'debugger')
    if (answer === undefined) answer = (await this.host.askExtensionPermission(wc, { id: e.extension.id, name: label.name, iconDataUrl: label.iconDataUrl }, 'debugger')) ? 'allow' : 'deny'
    if (answer !== 'allow') throw new Error('Debugging tabs is not allowed for this extension.')
    // the tab may have closed, left the web or been taken while the question was up
    if (wc.isDestroyed() || !mayDebugUrl(wc.getURL(), e.extension.id)) throw new Error(`No tab with given id ${tabId}.`)
    if (this.attached.has(wc) || wc.debugger.isAttached()) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`)
    wc.debugger.attach(PROTOCOL_VERSION)
    const extensionId = e.extension.id
    const sessions = new Map<string, string>()
    /** a child target the extension may not debug: let it run and detach it, without telling the extension */
    const dropChild = (child: string, parent: string | undefined, waiting: boolean): void => {
      if (wc.isDestroyed() || !wc.debugger.isAttached()) return
      sessions.delete(child)
      if (waiting) wc.debugger.sendCommand('Runtime.runIfWaitingForDebugger', {}, child).catch(() => undefined)
      wc.debugger.sendCommand('Target.detachFromTarget', { sessionId: child }, parent).catch(() => undefined)
    }
    const onMessage = (_ev: unknown, method: string, params: unknown, sessionId?: string): void => {
      // nothing from a session the extension was never handed
      if (sessionId && !sessions.has(sessionId)) return
      const p = isRecord(params) ? params : {}
      const info = isRecord(p.targetInfo) ? p.targetInfo : {}
      const targetUrl = typeof info.url === 'string' ? info.url : ''
      if (method === 'Target.attachedToTarget') {
        const child = typeof p.sessionId === 'string' ? p.sessionId : ''
        if (!child) return
        if (!mayDebugUrl(targetUrl, extensionId)) return dropChild(child, sessionId, p.waitingForDebugger === true)
        sessions.set(child, String(info.targetId ?? ''))
      } else if (method === 'Target.targetInfoChanged') {
        const child = [...sessions].find(([, t]) => t === info.targetId)?.[0]
        if (child && !mayDebugUrl(targetUrl, extensionId)) return dropChild(child, sessionId, false)
      } else if (method === 'Target.detachedFromTarget') {
        const child = typeof p.sessionId === 'string' ? p.sessionId : ''
        if (!sessions.has(child)) return
        sessions.delete(child)
      }
      const out = debuggerPayloadWithoutCredentials(method, params ?? {})
      ctx.router.sendEvent(extensionId, 'debugger.onEvent', { tabId, ...(sessionId ? { sessionId } : {}) }, method, out)
    }
    const onDetach = (): void => {
      const a = this.attached.get(wc)
      if (a) this.end(a, 'target_closed', false)
    }
    // leaving the web (a swyr:// page, a local file, another extension's page) ends the session before the new page
    // exists: at the start of the navigation and at each redirect it follows
    const onNavigate = (details: { url: string; isMainFrame: boolean }): void => {
      if (!details.isMainFrame || mayDebugUrl(details.url, extensionId)) return
      const a = this.attached.get(wc)
      if (a) this.end(a, 'target_closed')
    }
    // and when a page commits (an error page, anything that got past the two checks above)
    const onCommit = (_e: unknown, url: string): void => onNavigate({ url, isMainFrame: true })
    const onGone = (): void => {
      const a = this.attached.get(wc)
      if (a) this.end(a, 'target_closed', false)
    }
    wc.debugger.on('message', onMessage)
    wc.debugger.on('detach', onDetach)
    wc.on('did-start-navigation', onNavigate)
    wc.on('did-redirect-navigation', onNavigate)
    wc.on('did-navigate', onCommit)
    wc.once('destroyed', onGone)
    const a: Attachment = {
      extensionId,
      name: label.name,
      ses: ctx.session,
      ctx,
      wc,
      sessions,
      dispose: () => {
        wc.debugger.off('message', onMessage)
        wc.debugger.off('detach', onDetach)
        if (!wc.isDestroyed()) {
          wc.off('did-start-navigation', onNavigate)
          wc.off('did-redirect-navigation', onNavigate)
          wc.off('did-navigate', onCommit)
        }
        wc.off('destroyed', onGone)
      }
    }
    this.attached.set(wc, a)
    this.showIndicator(wc)
    return undefined
  }

  /** end a session; reason: the onDetach the extension gets (null: none, the extension asked or went away) */
  private end(a: Attachment, reason: DetachReason | null, detach = true): void {
    if (this.attached.get(a.wc) !== a) return
    this.attached.delete(a.wc)
    a.dispose()
    if (detach && !a.wc.isDestroyed()) {
      try {
        if (a.wc.debugger.isAttached()) a.wc.debugger.detach()
      } catch {
        /* already detached */
      }
    }
    if (reason) a.ctx.router.sendEvent(a.extensionId, 'debugger.onDetach', { tabId: a.wc.id }, reason)
    this.showIndicator(a.wc)
  }

  private showIndicator(wc: WebContents): void {
    if (wc.isDestroyed()) return this.host.changed()
    const a = this.attached.get(wc)
    this.host.setTabRuntime(wc, { debuggedBy: a ? [a.name] : undefined })
    this.host.changed()
  }

  private own(e: ApiEvent, ctx: LibraryContext, target: unknown): Attachment {
    const { wc, tabId } = this.resolve(ctx, target)
    const a = this.attached.get(wc)
    if (!a || a.extensionId !== e.extension.id || a.ses !== ctx.session) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`)
    return a
  }

  private detachFromApi(e: ApiEvent, ctx: LibraryContext, target: unknown): unknown {
    this.end(this.own(e, ctx, target), null)
    return undefined
  }

  private async sendCommand(e: ApiEvent, ctx: LibraryContext, target: unknown, method: unknown, params: unknown): Promise<unknown> {
    const a = this.own(e, ctx, target)
    // the tab shows a page the extension may not debug (it got there without a navigation event swyr saw)
    if (a.wc.isDestroyed() || !mayDebugUrl(a.wc.getURL(), e.extension.id)) {
      const tabId = a.wc.isDestroyed() ? -1 : a.wc.id
      this.end(a, 'target_closed')
      throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`)
    }
    const refusal = debuggerCommandRefusal(method, params, e.extension.id)
    if (refusal) throw new Error(refusal)
    const sessionId = isRecord(target) && typeof target.sessionId === 'string' ? target.sessionId : undefined
    if (isRecord(target) && target.sessionId !== undefined && (!sessionId || !a.sessions.has(sessionId))) throw new Error(`No session with given id: ${String(target.sessionId)}.`)
    const result = await a.wc.debugger.sendCommand(method as string, isRecord(params) ? params : {}, sessionId)
    return debuggerPayloadWithoutCredentials(method as string, result ?? {})
  }

  /** the tabs an extension could debug (web pages only): none until the person has allowed it (and none after a Block) */
  private getTargets(e: ApiEvent, ctx: LibraryContext): unknown[] {
    if (this.host.extensionPermission(ctx.session, e.extension.id, 'debugger') !== 'allow') return []
    return [...ctx.store.tabs]
      .filter((wc) => !wc.isDestroyed() && this.host.windowOfTab(wc) && mayDebugUrl(wc.getURL(), e.extension.id))
      .map((wc) => ({
        type: 'page',
        id: this.targetId(wc),
        tabId: wc.id,
        title: wc.getTitle(),
        url: wc.getURL(),
        attached: this.attached.has(wc) || wc.debugger.isAttached()
      }))
  }

  /** the toolbar's detach button: the person stops the extension debugging this tab */
  cancel(wc: WebContents): boolean {
    const a = this.attached.get(wc)
    if (!a) return false
    this.end(a, 'canceled_by_user')
    return true
  }

  /** the extension's debugger permission was revoked: its sessions end */
  revoke(ses: Session, extensionId: string): void {
    for (const a of [...this.attached.values()]) if (a.ses === ses && a.extensionId === extensionId) this.end(a, 'canceled_by_user')
  }
}
