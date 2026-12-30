// chrome.webRequest.onAuthRequired for extensions with the "webRequestAuthProvider" permission (and "webRequest"):
// when a site or proxy asks for HTTP credentials, such an extension (a password manager) may answer with a user name
// and password, cancel, or leave it to swyr's own sign-in dialog. Electron refuses blocking webRequest listeners, so
// the event is swyr's: the extension's preload (extensionApiWorld.ts) replaces chrome.webRequest.onAuthRequired and
// its answers come back through the 'webRequest.swyrAuthAnswer' handler, checked against the requests that extension
// was really asked about.
// - Only extensions with both permissions and a host permission for the URL are asked, all at once. As in Chrome an
//   empty answer decides nothing, a cancel wins over credentials, and otherwise the first credentials given win. Once
//   credentials are in, the others get CREDENTIALS_GRACE_MS more (one that never answers holds nothing back); after
//   AUTH_WAIT_MS in all the rest are no longer waited for. An extension without the permission never hears of it.
// - The credentials go to the network request only, never to any page or other extension.
// - When the server turns down credentials an extension gave, the retry is not offered to the extensions again: it
//   goes to swyr's dialog, so a wrong password cannot loop.
// - While the extensions are being asked, swyr's own dialog (dialogs/PageDialogs.ts, a later 'login' listener) is held
//   back by marking the request as not a navigation for that one dispatch; if no extension answers, the request is
//   handed to the other 'login' listeners exactly as it came, so the dialog appears as before. A listener that only takes
//   note of a request asks isNavigationLogin instead.
// - A navigation request is reported as main_frame, frame 0, when it is for the address the contents' main frame is on its way to
//   and no other frame there is recorded as on its way to it. Any other navigation is reported as sub_frame (frameFor).
import { app, webContents, webFrameMain, type AuthenticationResponseDetails, type AuthInfo, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { apiHandler, hasPermission, hostPermissions, isRecord, type LibraryContext } from './common'
import { extensionMayReachPage, matchesPattern } from './patterns'

export const AUTH_EVENT = 'webRequest.swyrAuthRequired'
const AUTH_WAIT_MS = 10_000
/** once one extension gave credentials, how long the others still have to cancel (Chrome waits for them all) */
export const CREDENTIALS_GRACE_MS = 1000
/** how long credentials an extension gave count as "already tried" for the same request */
const TRIED_MS = 30_000

const sansHash = (url: string): string => url.split('#')[0]

/** the login requests held back from swyr's dialog, and whether each is for a navigation */
const heldBack = new WeakMap<AuthenticationResponseDetails, boolean>()

/** whether a login request is for a navigation, also while extensions are asked about it and its own field says it is not */
export function isNavigationLogin(details: AuthenticationResponseDetails): boolean {
  return heldBack.get(details) ?? details.isRequestForNavigation
}

type LoginCallback = (username?: string, password?: string) => void
type Answer = { kind: 'credentials'; username: string; password: string } | { kind: 'cancel' } | { kind: 'none' }

/** an extension's reply to onAuthRequired, as Chrome reads it */
export function authAnswerOf(r: unknown): Answer {
  if (!isRecord(r)) return { kind: 'none' }
  if (r.cancel === true) return { kind: 'cancel' }
  const c = r.authCredentials
  if (isRecord(c) && typeof c.username === 'string' && typeof c.password === 'string' && c.username.length <= 1024 && c.password.length <= 1024) {
    return { kind: 'credentials', username: c.username, password: c.password }
  }
  return { kind: 'none' }
}

export class AuthProviders {
  private readonly contexts = new Map<Session, LibraryContext>()
  /** requests an extension was asked about: `${extensionId}:${requestId}` -> its answer */
  private readonly waiting = new Map<string, (r: unknown) => void>()
  /** requests extensions gave credentials for: key -> when */
  private readonly tried = new Map<string, number>()
  /**
   * by contents, then by frameTreeNodeId: the addresses of the loads a frame started, less those that showed. More than one
   * when a load started before another ended: the earlier one may still show. One that never does stays here until loading
   * stops, which can only make a request count as a sub_frame
   */
  private readonly headed = new WeakMap<WebContents, Map<number, string[]>>()
  private installed = false

  install(ctx: LibraryContext): void {
    this.contexts.set(ctx.session, ctx)
    apiHandler(
      ctx.router,
      'webRequest.swyrAuthAnswer',
      (e, requestId, response) => {
        const key = `${e.extension.id}:${String(requestId)}`
        const done = this.waiting.get(key)
        if (!done) return false
        this.waiting.delete(key)
        done(response)
        return true
      },
      'webRequestAuthProvider'
    )
    if (this.installed) return
    this.installed = true
    for (const wc of webContents.getAllWebContents()) this.watchFrames(wc)
    app.on('web-contents-created', (_e, wc) => this.watchFrames(wc))
    // before swyr's own dialog listener, so the extensions are asked first
    app.prependListener('login', this.onLogin)
  }

  private watchFrames(wc: WebContents): void {
    if (wc.isDestroyed() || this.headed.has(wc)) return
    const headed = new Map<number, string[]>()
    this.headed.set(wc, headed)
    wc.on('did-start-navigation', (d) => {
      if (d.isSameDocument || !d.frame) return
      const id = d.frame.frameTreeNodeId
      headed.set(id, [...(headed.get(id) ?? []), sansHash(d.url)])
    })
    // (the last load started: an earlier one that is still to show has had its answer)
    wc.on('did-redirect-navigation', (d) => {
      if (!d.frame) return
      const id = d.frame.frameTreeNodeId
      headed.set(id, [...(headed.get(id) ?? []).slice(0, -1), sansHash(d.url)])
    })
    wc.on('did-frame-navigate', (_e, url, _code, _text, _isMainFrame, processId, routingId) => {
      const id = webFrameMain.fromId(processId, routingId)?.frameTreeNodeId
      const loads = id === undefined ? undefined : headed.get(id)
      // one record for one load: another load of the same address is still on its way
      const at = loads?.indexOf(sansHash(url)) ?? -1
      if (at >= 0) loads?.splice(at, 1)
    })
    wc.on('did-stop-loading', () => headed.clear())
  }

  /**
   * the frame a navigation request is for, as webRequest names it. A 'login' event names no frame, only that it is a
   * navigation and its address, so it is the one frame on its way there; with none or several of them, a sub_frame that is
   * not known (-1)
   */
  private frameFor(wc: WebContents, url: string): { type: 'main_frame' | 'sub_frame'; frameId: number; parentFrameId: number } {
    const headed = this.headed.get(wc)
    const top = wc.mainFrame.frameTreeNodeId
    const found = wc.mainFrame.framesInSubtree.filter((f) => headed?.get(f.frameTreeNodeId)?.includes(sansHash(url)))
    const frame = found.length === 1 ? found[0] : undefined
    if (frame?.frameTreeNodeId === top) return { type: 'main_frame', frameId: 0, parentFrameId: -1 }
    const parent = frame?.parent?.frameTreeNodeId ?? -1
    return { type: 'sub_frame', frameId: frame?.frameTreeNodeId ?? -1, parentFrameId: parent === top ? 0 : parent }
  }

  /** the extensions that may answer a request for url in this session, in load order */
  private providers(ctx: LibraryContext, url: string): string[] {
    const listeners = (ctx.router as unknown as { listeners?: Map<string, Array<{ extensionId: string }>> }).listeners
    const ids = [...new Set((listeners?.get(AUTH_EVENT) ?? []).map((l) => l.extensionId))]
    return ids.filter((id) => {
      const ext = ctx.session.extensions.getExtension(id)
      if (!ext || !hasPermission(ext, 'webRequest') || !hasPermission(ext, 'webRequestAuthProvider')) return false
      return extensionMayReachPage(url, id) && hostPermissions(ext).some((p) => matchesPattern(p, url))
    })
  }

  private readonly onLogin = (event: Electron.Event, wc: WebContents | null, details: AuthenticationResponseDetails, authInfo: AuthInfo, callback: LoginCallback): void => {
    if (!wc || wc.isDestroyed() || !/^https?:/i.test(details.url)) return
    const ctx = this.contexts.get(wc.session)
    if (!ctx) return
    const now = Date.now()
    for (const [k, at] of this.tried) if (now - at > TRIED_MS) this.tried.delete(k)
    const key = `${wc.id}|${authInfo.isProxy ? 'proxy' : 'server'}|${authInfo.host}:${authInfo.port}|${authInfo.realm}|${details.url}`
    // a retry after credentials an extension gave were turned down: this attempt is the person's
    if (!details.firstAuthAttempt && this.tried.has(key)) return
    const providers = this.providers(ctx, details.url)
    if (!providers.length) return
    event.preventDefault()
    // hold swyr's own dialog back for this dispatch (it only answers navigations); handed over unchanged below
    const navigation = details.isRequestForNavigation
    heldBack.set(details, navigation)
    details.isRequestForNavigation = false
    setImmediate(() => (details.isRequestForNavigation = navigation))
    const isTab = ctx.store.tabs.has(wc)
    const info = {
      url: details.url,
      method: 'GET',
      ...(navigation ? this.frameFor(wc, details.url) : { type: 'other', frameId: -1, parentFrameId: -1 }),
      tabId: isTab ? wc.id : -1,
      timeStamp: now,
      scheme: authInfo.scheme,
      realm: authInfo.realm,
      challenger: { host: authInfo.host, port: authInfo.port },
      isProxy: authInfo.isProxy,
      statusLine: authInfo.isProxy ? 'HTTP/1.1 407 Proxy Authentication Required' : 'HTTP/1.1 401 Unauthorized',
      statusCode: authInfo.isProxy ? 407 : 401
    }
    void (async () => {
      const answer = await this.askAll(ctx, providers, info)
      if (wc.isDestroyed()) return callback()
      if (answer.kind === 'cancel') return callback()
      if (answer.kind === 'credentials') {
        this.tried.set(key, Date.now())
        return callback(answer.username, answer.password)
      }
      // nobody answered: the other 'login' listeners (swyr's dialog) get the request as it came
      details.isRequestForNavigation = navigation
      let taken = false
      const handOver = { preventDefault: () => void (taken = true) } as Electron.Event
      for (const l of app.listeners('login') as Array<(...a: unknown[]) => void>) {
        if (l === this.onLogin) continue
        try {
          l.call(app, handOver, wc, details, authInfo, callback)
        } catch {
          /* a failing listener leaves the request to the next */
        }
      }
      // what Electron does when no listener takes a request: cancel it
      if (!taken) callback()
    })()
  }

  /**
   * asks every provider at once and decides as Chrome does once they have all answered: an empty answer decides
   * nothing, a cancel wins over credentials, otherwise the first credentials given win. A cancel decides at once;
   * credentials wait for the rest, CREDENTIALS_GRACE_MS at most (a cancel in that time still wins; one that never
   * answers does not hold the sign-in back). After AUTH_WAIT_MS the answers so far decide; later ones are dropped.
   */
  private askAll(ctx: LibraryContext, providers: string[], info: Record<string, unknown>): Promise<Answer> {
    return new Promise((resolve) => {
      const keys: string[] = []
      let open = providers.length
      let settled = false
      let credentials: Answer | null = null
      let grace: NodeJS.Timeout | undefined
      const finish = (a: Answer): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(grace)
        for (const k of keys) this.waiting.delete(k)
        resolve(a)
      }
      const timer = setTimeout(() => finish(credentials ?? { kind: 'none' }), AUTH_WAIT_MS)
      for (const extensionId of providers) {
        const requestId = randomUUID()
        const key = `${extensionId}:${requestId}`
        keys.push(key)
        this.waiting.set(key, (r) => {
          const a = authAnswerOf(r)
          if (a.kind === 'cancel') return finish(a)
          if (a.kind === 'credentials' && !credentials) {
            credentials = a
            grace = setTimeout(() => finish(a), CREDENTIALS_GRACE_MS)
          }
          if (--open === 0) finish(credentials ?? { kind: 'none' })
        })
        ctx.router.sendEvent(extensionId, AUTH_EVENT, { ...info, requestId })
      }
    })
  }
}
