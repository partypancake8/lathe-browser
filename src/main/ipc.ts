// IPC between renderers and the command registry. Every channel goes through the guard in security/IpcGuard.ts:
// swyr's UI views (shell, overlay) may run any command except the main-only ones, swyr:// pages in tabs run a
// short list, and web pages get only the mouse back/forward channel, the trackpad swipe samples and the note that they are about to navigate. Payloads are checked before any handler runs.
import type { Core } from './windows/WindowManager'
import { PLATFORM_PAGE_COMMANDS } from './commands/platform'
import { PAGE_3A_COMMANDS } from './commands/pages'
import { DOCUMENT_PAGE_COMMANDS } from './commands/documents' // round 3b
import { APP_PAGE_COMMANDS } from './commands/app'
import { UPDATE_PAGE_COMMANDS } from './updates/Updater'
import { MAIN_ONLY_COMMANDS, classify, handle, isCommandName, isRecord, on, rendererPayload, setGuardCore, type Sender } from './security/IpcGuard'
import { externalOpenKind, isFile, isScriptUrl, schemeOf } from './security/urlPolicy'
import { historyHas } from './commands/pages'
import { startNavigation } from './dialogs/PageDialogs'
import { inputAt } from './security/UserGesture'
import { handleSwipe, setSwipeCore } from './gestures/SwipeNav'
import { httpsFirstContinue } from './network/HttpsFirst'
import { onCaptureGrant } from './media/CaptureGrants'
import { originOf } from './sitesettings/SiteSettings'
import { certInfoForPage, certProceedFromPage } from './security/CertErrors'
import { errorKind, isPrivateContents, recordIpcFailure } from './util/errorLog'

/** how soon after the mouse-down a back or forward button's mouse-up must arrive */
const MOUSE_NAV_MS = 2000

/**
 * swyr://history may reopen or remove a file:// visit that is in history: swyr itself is asking, for a URL it
 * recorded. Anything else (another page, another command, a file that was never visited) takes the normal path,
 * where local files are refused.
 */
function historyPagePayload(core: Core, sender: Sender, command: string, payload: unknown): Record<string, unknown> | null {
  if (sender.role !== 'internalPage' || !/^swyr:\/\/history(\/|$|[?#])/.test(sender.url)) return null
  if (command !== 'history.visit' && command !== 'history.remove') return null
  if (!isRecord(payload) || typeof payload.url !== 'string' || payload.url.length > 8192) return null
  const url = payload.url
  if (!isFile(url) || isScriptUrl(url) || !historyHas(core, url)) return null
  const range = command === 'history.remove' ? Object.fromEntries((['from', 'to'] as const).filter((k) => typeof payload[k] === 'number').map((k) => [k, payload[k]])) : {}
  return { url, ...(typeof payload.profileId === 'string' ? { profileId: payload.profileId } : {}), ...range }
}

/** how soon after a click or key press in a canvas its mailto: link card may hand the address to the mail app */
const LINK_INPUT_MS = 2000

/**
 * a mailto: link card clicked on swyr://canvas goes to the mail app the way a mailto: link in a web page does: that
 * page only, mail addresses only, right after a click or key press in it. Any other scheme or page gets false.
 */
function canvasMailLink(core: Core, sender: Sender, payload: unknown): Promise<unknown> | false {
  if (!/^swyr:\/\/canvas\/[^/?#]/.test(sender.url) || !isRecord(payload) || typeof payload.url !== 'string') return false
  const url = payload.url
  if (schemeOf(url) !== 'mailto' || externalOpenKind(url, true) !== 'app') return false
  // one click or key press opens one mail link: the input is used up here, and a later ask needs a newer one
  const at = inputAt(sender.wc)
  if (Date.now() - at > LINK_INPUT_MS || at <= (mailInputUsed.get(sender.wc) ?? 0)) return false
  mailInputUsed.set(sender.wc, at)
  return core.commands.run('link.openExternal', { url }, sender.w)
}
/** the input (its time) each canvas page last spent on a mail link */
const mailInputUsed = new WeakMap<Sender['wc'], number>()

/** commands an internal page (swyr://newtab, settings, archive) may run */
export const PAGE_COMMANDS = new Set([
  'commandbar.open',
  'archive.restore',
  'archive.open',
  'settings.open',
  'settings.set',
  'tab.navigate',
  'tab.new',
  'space.edit',
  // round 2b: archive and library pages
  'archive.delete',
  'archive.clear',
  'library.open',
  'space.delete',
  'space.switch',
  // the "no secure connection" page (swyr://error with https=1): Continue to the http site
  'httpsFirst.continue',
  // swyr://library: Bookmarks
  'bookmark.open',
  'bookmark.update',
  'bookmark.remove',
  'bookmarks.exportHtml',
  // the certificate error page: whether it may offer Proceed, and Proceed itself
  'cert.info',
  'cert.proceed',
  ...PLATFORM_PAGE_COMMANDS, // round 2c
  ...PAGE_3A_COMMANDS, // round 3a: swyr://styles, swyr://history
  ...DOCUMENT_PAGE_COMMANDS, // round 3b
  ...APP_PAGE_COMMANDS, // round 3c
  ...UPDATE_PAGE_COMMANDS // round 7
])

/**
 * a message handler whose failure is written to the error log here: for a page in a private window only the
 * channel and the kind of error, never its message (it can hold the page's address or title); others as before
 */
function logged(channel: string, fn: (sender: Sender, ...args: unknown[]) => unknown): (sender: Sender, ...args: unknown[]) => void {
  const failed = (sender: Sender, err: unknown): void => {
    recordIpcFailure(channel, err, sender.wc)
    // the console gets no more than the log: a private window's page gives the channel and the kind of error only
    if (process.env.SWYR_TEST !== '1') {
      if (isPrivateContents(sender.wc)) console.error(`[swyr] IPC handler for ${channel} failed: ${errorKind(err)}`)
      else console.error(`[swyr] IPC handler for ${channel} failed:`, err)
    }
  }
  return (sender, ...args) => {
    try {
      const r = fn(sender, ...args)
      if (r instanceof Promise) r.catch((err: unknown) => failed(sender, err))
    } catch (err) {
      failed(sender, err)
    }
  }
}

const clone = (result: unknown): unknown => {
  try {
    return JSON.parse(JSON.stringify(result ?? null))
  } catch {
    return null
  }
}

/**
 * a command a renderer asked for, with every check swyr:invoke makes: the name, main-only commands, the commands an
 * internal page may run, and the payload (no local paths, no refused URLs). Also used for the entries of a menu a
 * renderer built (menu.popup), so a menu entry is never a way around these checks
 */
export async function runAsSender(core: Core, sender: Sender, command: unknown, payload: unknown): Promise<unknown> {
  if (!isCommandName(command) || MAIN_ONLY_COMMANDS.has(command)) throw new Error('bad command')
  if (command === 'link.openExternal' && sender.role === 'internalPage') return clone(await canvasMailLink(core, sender, payload))
  if (sender.role === 'internalPage' && !PAGE_COMMANDS.has(command)) throw new Error(`not allowed: ${command}`)
  const p = historyPagePayload(core, sender, command, payload) ?? rendererPayload(command, payload)
  // Continue on the "no secure connection" notice: only the page showing that notice, for that very address
  if (command === 'httpsFirst.continue') return sender.role === 'internalPage' && httpsFirstContinue(sender.wc, typeof p.url === 'string' ? p.url : '')
  // the certificate error page: what it may show, and Proceed; only that page, for its own address and certificate
  if (command === 'cert.info') return sender.role === 'internalPage' ? clone(await certInfoForPage(sender.wc, typeof p.url === 'string' ? p.url : '')) : { overridable: false, reason: 'unknown' }
  if (command === 'cert.proceed') return sender.role === 'internalPage' && (await certProceedFromPage(sender.wc, typeof p.url === 'string' ? p.url : '', p.fingerprint))
  return clone(await core.commands.run(command, p, sender.w))
}

export function registerIpc(core: Core): void {
  setGuardCore(core)
  handle('swyr:invoke', ['shell', 'overlay', 'internalPage'], (sender, command, payload) => runAsSender(core, sender, command, payload))
  // page preload: mouse back/forward buttons, from tab pages only; the sender navigates its own
  // history, so a split pane goes back in that pane. Only right after a real click in that page (its mouse-down
  // reaches main as input): a page cannot fake the button to start navigations of its own from main
  on('swyr:mouseNav', ['webPage', 'internalPage'], logged('swyr:mouseNav', (sender, dir) => {
    if (dir !== 'back' && dir !== 'forward') return
    if (Date.now() - inputAt(sender.wc) > MOUSE_NAV_MS) return
    const h = sender.wc.navigationHistory
    if (dir === 'back' && h.canGoBack()) startNavigation(sender.wc, () => h.goBack(), 'button')
    if (dir === 'forward' && h.canGoForward()) startNavigation(sender.wc, () => h.goForward(), 'button')
  }))
  // page preload: trackpad swipe samples (gestures/SwipeNav.ts acts only while real wheel input reaches the page)
  setSwipeCore(core)
  on('swyr:swipe', ['webPage', 'internalPage'], logged('swyr:swipe', (sender, msg) => handleSwipe(sender.wc, msg)))
  // the capture indicator: main's own grants of a camera, microphone or screen to any frame of a tab turn it on
  // (media/CaptureGrants.ts); a frame of another site than the page is named on the mark
  onCaptureGrant(({ wc, kinds, frameUrl, isMainFrame }) => {
    const page = originOf(wc.getURL())
    const own = originOf(frameUrl)
    let frameHost: string | null = null
    if (!isMainFrame) {
      frameHost = ''
      if (own && own !== page) {
        try {
          frameHost = new URL(own).host
        } catch {
          /* no host to name */
        }
      }
    }
    let held = false
    for (const w of core.windows) {
      const id = w.tabs.idOf(wc)
      if (!id) continue
      w.media.noteGrant(id, kinds, frameHost)
      held = true
    }
    // a page outside every tab (a popup's contents that never became a tab) has no row for the mark: no device
    return held || classify(wc)?.role === 'extensionPage'
  })
  // page preload: how many camera, microphone and screen tracks the page's main world says it holds (preload/capture.ts).
  // Only a hint for its own tab's mark, which it can make quieter but never remove (MediaTracker.pageReport)
  on('swyr:capture', ['webPage'], logged('swyr:capture', (sender, c) => {
    if (!isRecord(c)) return
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(99, Math.floor(v))) : 0)
    const holding = n(c.camera) + n(c.microphone) + n(c.screen) > 0
    for (const w of core.windows) {
      const id = w.tabs.idOf(sender.wc)
      if (id) w.media.pageReport(id, holding)
    }
  }))
  handle('swyr:getState', ['shell', 'overlay', 'internalPage'], (sender) => (sender.w ? sender.w.viewState() : null))
}

