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
// or to a child session handed over this way (flat sessions only: Target.setAutoAttach needs flatten: true). Network
// and Fetch events and results reach the extension without cookies or Authorization headers. A paused request or
// response for a site the extension holds no permission for may only go on unchanged or fail (see credentialPolicy).
// While a session is attached, no input to the tab is recorded as a user action (UserGesture.ts), an extension
// keyboard command aside.
// An attach answered after the extension was turned off, removed or updated is refused.
import type { Session, WebContents } from 'electron'
import { apiHandler, hostPermissionFor, hostPermissions, isRecord, type ApiEvent, type LibraryContext } from './common'
import type { ExtensionApiHost } from './host'
import { authChallengeAnswer, credentialHeaderEntries, debuggerCommandRefusal, debuggerPayloadWithoutCredentials, mayDebugUrl, setsCredentialHeader } from './patterns'
import { beginWork } from '../workerWork'
import { ignoreInputWhileDebugged } from '../../security/UserGesture'
import { shownTitle, shownUrl } from '../../views/spareMark'

const PROTOCOL_VERSION = '1.3'
/** paused requests remembered per attachment (the oldest are forgotten first) */
const MAX_PAUSED = 500

const pausedKey = (sessionId: string | undefined, requestId: unknown): string => `${sessionId ?? ''}:${String(requestId)}`

interface Attachment {
  extensionId: string
  name: string
  ses: Session
  ctx: LibraryContext
  wc: WebContents
  /** the child sessions handed to the extension, with their target ids */
  sessions: Map<string, string>
  /** paused requests (Fetch.requestPaused) by session and request id: their URL and the credential headers held back */
  paused: Map<string, { url: string; credentials: Array<{ name: string; value: string }> }>
  /** lets the tab's user actions be recorded again (UserGesture.ts) */
  recordAgain: () => void
  /** gestures the engine makes up over time (Input.synthesize...), sent and not known to be over */
  gestures: number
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
  /** per session: how many times each extension was unloaded (turned off, removed, updated) */
  private readonly unloads = new WeakMap<Session, Map<string, number>>()

  constructor(private readonly host: ExtensionApiHost) {}

  install(ctx: LibraryContext): void {
    const r = ctx.router
    const P = 'debugger'
    apiHandler(r, 'debugger.attach', (e, target, version) => this.attach(e, ctx, target, version), P)
    apiHandler(r, 'debugger.detach', (e, target) => this.detachFromApi(e, ctx, target), P)
    apiHandler(r, 'debugger.sendCommand', (e, target, method, params) => this.sendCommand(e, ctx, target, method, params), P)
    apiHandler(r, 'debugger.getTargets', (e) => this.getTargets(e, ctx), P)
    const unloads = new Map<string, number>()
    this.unloads.set(ctx.session, unloads)
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      unloads.set(ext.id, (unloads.get(ext.id) ?? 0) + 1)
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
    const unloadsBefore = this.unloads.get(ctx.session)?.get(e.extension.id) ?? 0
    let answer = this.host.extensionPermission(ctx.session, e.extension.id, 'debugger')
    if (answer === undefined) answer = (await this.host.askExtensionPermission(wc, { id: e.extension.id, name: label.name, iconDataUrl: label.iconDataUrl }, 'debugger')) ? 'allow' : 'deny'
    if (answer !== 'allow') throw new Error('Debugging tabs is not allowed for this extension.')
    // the extension must still be the one that asked: not turned off, removed or updated while the question was up
    if (!ctx.session.extensions.getExtension(e.extension.id) || (this.unloads.get(ctx.session)?.get(e.extension.id) ?? 0) !== unloadsBefore) throw new Error('Debugging tabs is not allowed for this extension.')
    // the tab may have closed, left the web or been taken while the question was up
    if (wc.isDestroyed() || !mayDebugUrl(wc.getURL(), e.extension.id)) throw new Error(`No tab with given id ${tabId}.`)
    if (this.attached.has(wc) || wc.debugger.isAttached()) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`)
    wc.debugger.attach(PROTOCOL_VERSION)
    const recordAgain = ignoreInputWhileDebugged(wc)
    const extensionId = e.extension.id
    const sessions = new Map<string, string>()
    const paused = new Map<string, { url: string; credentials: Array<{ name: string; value: string }> }>()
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
      } else if (method === 'Fetch.requestPaused' || method === 'Fetch.authRequired') {
        // remembered before the credentials are taken out of what the extension sees
        const req = isRecord(p.request) ? p.request : {}
        if (paused.size >= MAX_PAUSED) paused.delete(paused.keys().next().value as string)
        paused.set(pausedKey(sessionId, p.requestId), {
          url: typeof req.url === 'string' ? req.url : '',
          credentials: credentialHeaderEntries(req.headers)
        })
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
    // the extension's worker stays running while it debugs a tab, like Chrome
    const over = beginWork(ctx.session, e)
    const a: Attachment = {
      extensionId,
      name: label.name,
      ses: ctx.session,
      ctx,
      wc,
      sessions,
      paused,
      recordAgain,
      gestures: 0,
      dispose: () => {
        over()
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
    // a gesture the engine is still making up goes on after the session, and nothing tells swyr when it is over: no
    // click or key press in the page is then its user action for as long as the tab's contents exist
    const goesOn = a.gestures > 0
    if (detach && !a.wc.isDestroyed()) {
      try {
        if (a.wc.debugger.isAttached()) a.wc.debugger.detach()
      } catch {
        /* already detached */
      }
    }
    if (!goesOn) a.recordAgain()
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
    // answered and not sent on: the window a page is in is the person's to bring to the front
    if (method === 'Page.bringToFront') return {}
    const sent = this.credentialPolicy(e.extension, a, method as string, isRecord(params) ? { ...params } : {}, sessionId)
    // with a native key code the browser handles the key before the page does, like one from the keyboard: a swyr
    // shortcut or an extension's keyboard command could run
    if (method === 'Input.dispatchKeyEvent') delete sent.nativeVirtualKeyCode
    const gesture = (method as string).startsWith('Input.synthesize')
    if (gesture) a.gestures++
    const over = (): void => void (gesture && a.gestures--)
    let result: unknown
    try {
      result = await a.wc.debugger.sendCommand(method as string, sent, sessionId)
      over()
    } catch (err) {
      // a child session that went away can fail its command while the gesture goes on
      if (!sessionId) setImmediate(over)
      throw err
    }
    return debuggerPayloadWithoutCredentials(method as string, result ?? {})
  }

  /**
   * The rule for answering a paused request (the Fetch domain), keyed on the URL the engine paused, never on one the
   * extension gives. Limit by design: an extension the person allowed to debug a tab can still read and change that
   * page itself (its script, its content, the cookies the page itself can read). What this rule protects is HttpOnly
   * cookies and sign-in headers for sites the extension holds no host permission for, and it never lets the extension
   * answer in place of such a site: there it may only let the request or response go on unchanged, or fail it. For a
   * site it holds a permission for it may change headers and bodies as in Chrome, and a request sent on to a new
   * address needs a permission for that site too. No header is read to decide any of this.
   * Network.setExtraHTTPHeaders reaches every host: credential headers there need a permission for all of them.
   * Returns the params to send.
   */
  private credentialPolicy(ext: Electron.Extension, a: Attachment, method: string, params: Record<string, unknown>, sessionId: string | undefined): Record<string, unknown> {
    const allowedFor = (url: string): boolean => {
      try {
        return Boolean(url) && hostPermissionFor(ext, new URL(url).href)
      } catch {
        return false
      }
    }
    if (method === 'Network.setExtraHTTPHeaders') {
      const all = hostPermissions(ext).some((p) => p === '<all_urls>' || p === '*://*/*')
      if (setsCredentialHeader(params.headers) && !all) throw new Error('Setting cookies or credentials needs a host permission for "every site".')
      return params
    }
    if (!method.startsWith('Fetch.')) return params
    const fields = FETCH_FIELDS[method]
    if (!fields) return params
    // only the fields the protocol defines for the command: an unknown one never changes what it means
    params = Object.fromEntries(Object.entries(params).filter(([k]) => fields.includes(k) && params[k] !== undefined))
    const shape = fetchShapeRefusal(params)
    if (shape) throw new Error(shape)
    if (method === 'Fetch.continueWithAuth') {
      // exactly the fields its answer uses: a name or password never rides along with Default or CancelAuth
      const auth = authChallengeAnswer(params.authChallengeResponse)
      if (!auth) throw new Error('Invalid authChallengeResponse.')
      params = { ...params, authChallengeResponse: auth }
    }
    const key = pausedKey(sessionId, params.requestId)
    const rec = a.paused.get(key)
    if (method === 'Fetch.failRequest' || method === 'Fetch.getResponseBody') {
      if (method === 'Fetch.failRequest') a.paused.delete(key)
      return params
    }
    // the request is the one swyr saw paused (its URL from the engine, never from the extension); none, no answer
    if (!rec) throw new Error('No paused request with that id.')
    const original = rec.url
    if (!allowedFor(original)) {
      // a site the extension holds no permission for: on unchanged, failed, or a sign-in challenge left to the page
      const answer = (params.authChallengeResponse as { response?: string } | undefined)?.response
      const unchanged =
        method === 'Fetch.continueWithAuth' ? answer === 'CancelAuth' || answer === 'Default' : (method === 'Fetch.continueRequest' || method === 'Fetch.continueResponse') && Object.keys(params).every((k) => k === 'requestId')
      if (!unchanged) throw new Error(`Changing or answering a request for "${original || 'that request'}" needs a host permission for it.`)
      a.paused.delete(key)
      return params
    }
    if (method === 'Fetch.continueRequest') {
      let target = original
      if (params.url !== undefined) {
        // resolved here and sent resolved: the engine never reads the extension's own text
        let abs: URL
        try {
          abs = new URL(String(params.url), original)
        } catch (err) {
          throw new Error('Invalid url.', { cause: err })
        }
        if (abs.protocol !== 'http:' && abs.protocol !== 'https:') throw new Error('Invalid url.')
        if (!allowedFor(abs.href)) throw new Error('Sending a paused request to another site needs host permissions for both sites.')
        target = abs.href
        params = { ...params, url: target }
      }
      const moved = !sameOrigin(target, original)
      if (moved) {
        // without a header list the engine sends the original (hidden) credentials on to the new site
        if (params.headers === undefined) throw new Error('A paused request sent to another site needs its own header list.')
        if (!allowedFor(target)) params = { ...params, headers: (params.headers as HeaderEntry[]).filter((h) => !setsCredentialHeader([h])) }
      } else if (Array.isArray(params.headers) && rec.credentials.length && !setsCredentialHeader(params.headers)) {
        // a header list for the same site keeps the credential headers the extension was never shown
        params = { ...params, headers: [...(params.headers as HeaderEntry[]), ...rec.credentials] }
      }
    }
    a.paused.delete(key)
    return params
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
        title: shownTitle(wc),
        url: shownUrl(wc),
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

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** the fields the protocol defines for each Fetch command that answers a paused request */
const FETCH_FIELDS: Record<string, string[]> = {
  'Fetch.continueRequest': ['requestId', 'url', 'method', 'postData', 'headers', 'interceptResponse'],
  'Fetch.fulfillRequest': ['requestId', 'responseCode', 'responseHeaders', 'binaryResponseHeaders', 'body', 'responsePhrase'],
  'Fetch.continueResponse': ['requestId', 'responseCode', 'responsePhrase', 'responseHeaders', 'binaryResponseHeaders'],
  'Fetch.continueWithAuth': ['requestId', 'authChallengeResponse'],
  'Fetch.failRequest': ['requestId', 'errorReason'],
  'Fetch.getResponseBody': ['requestId']
}

type HeaderEntry = { name: string; value: string }

const isHeaderList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((h) => isRecord(h) && typeof h.name === 'string' && typeof h.value === 'string' && !/[\r\n\0]/.test(h.name) && !/[\r\n\0]/.test(h.value))

/** a Fetch answer's header fields must be well formed: header lists of { name, value } strings without line breaks or NUL, binary headers as strict base64 */
function fetchShapeRefusal(params: Record<string, unknown>): string | null {
  for (const k of ['headers', 'responseHeaders']) if (k in params && !isHeaderList(params[k])) return `Invalid ${k}.`
  if ('binaryResponseHeaders' in params) {
    const v = params.binaryResponseHeaders
    if (typeof v !== 'string' || Buffer.from(v, 'base64').toString('base64') !== v) return 'Invalid binaryResponseHeaders.'
  }
  return null
}
