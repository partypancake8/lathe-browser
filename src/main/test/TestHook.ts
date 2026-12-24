// Test hook (SWYR_TEST=1 only): globalThis.__swyr drives the app headlessly.
import { app, BrowserWindow, nativeImage, session, webContents, type NativeImage, type WebContents, type WebContentsView } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { Rect, TestState } from '@shared/types'
import { TAB_RADIUS } from '../views/TabViews'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { activePartition, platformRuntime, setTestDefaultBrowser, testAppLinks, testShellLog } from '../commands/platform'
import { partitionOf, privateIconsKept } from '../profiles/Profiles'
import { probe as probeFrontmost, setSourceAppOverride } from '../linkrules/SourceApp'
import { leaveTest } from '../dialogs/PageDialogs'
import { requestDownload, saveAsTest } from '../downloads/Downloads'
import { testMenuLog } from '../commands/items'
import { styleImportTest } from '../commands/pages'
import { webauthnTest, type WebAuthnAccountChoice } from '../security/WebAuthn'
import { clientCertTest, type ClientCertChoice } from '../security/ClientCerts'
import { handleSwipe, setSwipePrefs } from '../gestures/SwipeNav'
import { extensionApis } from '../extensions/api'
import { isWorkerView } from '../extensions/ExtensionPageIdentity'
import { storeGuardState, storeInstallTest, storePackageTest, type StoreInstallQuestion } from '../extensions/Extensions'
import { installSecretsHook } from './SecretsHook'
import { savePageTest } from '../commands/savePage'
import { pageLeaveWaits } from '../commands/pageRun'
import { preconnectLog } from '../network/Preconnect'

export interface SwyrTestHook {
  getState(): TestState | null
  dispatch(command: string, payload?: unknown): Promise<unknown>
  waitIdle(): Promise<void>
  capture(filePath: string): Promise<boolean>
  // round 2a
  /** round 2c: partition of the active tab's session in the first window */
  activePartition(): string
  // round 3c
  /** run a command in a given window (main windows by id) */
  dispatchIn?(windowId: number, command: string, payload?: unknown): Promise<unknown>
  /** the session partition of a window's active tab */
  partitionOf?(windowId: number): string
  /** run JavaScript in the first window's active tab or focused pane and return its result */
  evalInActiveTab?(js: string): Promise<unknown>
  // round 5
  /** run JavaScript in a main window's shell (the sidebar renderer) and return its result */
  shellEvalIn?(windowId: number, js: string): Promise<unknown>
  /** run JavaScript in a main window's overlay (command bar, space editor, drop zones) and return its result */
  overlayEvalIn?(windowId: number, js: string): Promise<unknown>
  /** pretend this app is frontmost when links arrive (Link Rules by source app); null for none, undefined for the real probe */
  setSourceApp?(app: { name: string; bundleId?: string } | null | undefined): void
  /** run the real frontmost-app probe once and report what it saw and how long it took */
  probeSourceApp?(): Promise<{ app: { name: string; bundleId: string } | null; ms: number }>
  // behaviour suite
  /** send input events (keys, chars, mouse) to the first window's active page, shell or overlay; false when it is not there */
  sendInput?(target: 'page' | 'shell' | 'overlay', events: Array<Electron.InputEvent & { wait?: number }>): Promise<boolean>
  /** which of the first window's contents has keyboard focus */
  focusedTarget?(): 'page' | 'shell' | 'overlay' | null
  // performance suite
  /** app.getAppMetrics() per process: pid, type, working set (KB) and cumulative CPU seconds */
  appMetrics?(): Array<{ pid: number; type: string; kb: number; cpu: number }>
  /**
   * every process the app reports and every page it holds, with the page's owner (a window's sidebar, overlay or tab,
   * or nothing swyr keeps), whether a window shows it and its process; for counting helper processes against pages
   */
  processInventory?(): ProcessInventory
  // behaviour suite, pass 2
  /** app links (mailto:, tel:...) handed to macOS so far; a test run records them and opens nothing */
  appLinks?(): string[]
  /** downloads opened (one click in the panel) or shown in Finder so far; a test run records them and opens nothing */
  shellLog?(): Array<{ action: 'open' | 'reveal'; path: string }>
  /** send input events to a main window's active page, shell or overlay by window id */
  sendInputIn?(windowId: number, target: 'page' | 'shell' | 'overlay', events: Array<Electron.InputEvent & { wait?: number }>): Promise<boolean>
  // leave question
  /** answers for the next Leave questions, in order (replaces any left over); with none left the answer is Stay */
  leaveAnswers?(answers: Array<'leave' | 'stay' | 'none'>): void
  /** every objection of a page to an unload so far: whether the person was asked, and whether it was let through */
  leaveLog?(): Array<{ url: string; asked: boolean; leave: boolean; why: string; at: number }>
  // style share codes
  /** answers for the next style install questions, in order (replaces any left over); with none left: Install */
  styleImportAnswers?(answers: Array<'install' | 'cancel'>): void
  /** every style install question so far: its text and buttons, and whether the style was installed */
  styleImportLog?(): Array<{ message: string; detail: string; buttons: string[]; defaultButton: string; installed: boolean }>
  // passkey account choice
  /** answers for the next "Choose a passkey" sheets, in order (an account index, or null for Cancel); none left: Cancel */
  webauthnAnswers?(answers: Array<number | null>): void
  /** every account choice so far: how it was decided and whether an account was used */
  webauthnLog?(): WebAuthnAccountChoice[]
  // client certificates
  /** answers for the next "Choose a certificate" sheets, in order (an index, or null for Cancel); none left: Cancel */
  clientCertAnswers?(answers: Array<number | null>): void
  /** every client certificate request so far: how it was decided and whether a certificate was sent */
  clientCertLog?(): ClientCertChoice[]
  // trackpad swipe
  /** hand swipe messages to the main-process handler as the page at urlPrefix (gestures/SwipeNav.ts); what each did */
  swipeFeed?(urlPrefix: string, messages: unknown[]): string[]
  /** the system settings the swipe machine sees */
  swipePrefs?(p: { enabled?: boolean; natural?: boolean }): void
  // extension APIs
  /** run JavaScript in the extension side panel page a main window shows (first window by default); null when none shows */
  sidePanelEval?(js: string, windowId?: number): Promise<unknown>
  /** save the side panel page a main window shows as a PNG; false when none shows */
  sidePanelCapture?(filePath: string, windowId?: number): Promise<boolean>
  /** notifications extensions created in this run (test runs never show them) */
  extensionNotifications?(): Array<{ extensionId: string; id: string; title: string; message: string }>
  // web store installs
  /** answers for the next "Add ... to swyr?" questions, in order; none left: Cancel */
  storeInstallAnswers?(answers: Array<'add' | 'cancel' | 'add-held'>): void
  /** give the held Add answers ('add-held'); returns how many were waiting */
  storeInstallRelease?(): number
  /** how many Add answers are held now */
  storeInstallHeld?(): number
  /** every Add press so far: asked or refused, and whether it was added */
  storeInstallLog?(): StoreInstallQuestion[]
  /** the store channels limited to the store's exact origin, and whether store installs are available */
  storeGuard?(): { wrapped: string[]; expected: number; available: boolean }
  /** how many icons each private icon reader made so far still keeps */
  privateIconsKept?(): number[]
  /** the store packages downloaded for an install question (their folders), in order */
  storePackagesDownloaded?(): string[]
  // default browser
  /** what the system answers for "is swyr the default browser" from now on (another app took it, or gave it back) */
  setDefaultBrowser?(v: boolean): void
  /** the menus renderers asked for so far (labels), newest last; a test run never pops one up */
  menuLog?(): string[][]
  // save panels and extension download requests
  /** hold save panels in their window's queue (true) or answer them at once with the suggested path (false); the panels so far and the ones on screen */
  savePanels?(hold?: boolean): { hold: boolean; log: Array<{ window: number; suggested: string; answer?: string | null; refused?: boolean }>; open: Array<{ window: number; suggested: string }> }
  /** answer the oldest save panel on screen: 'save' (its suggested path), a path, or null (Cancel) */
  answerSavePanel?(answer: string | null): boolean
  /** what an extension asks for its next download of an address (the step chrome.downloads.download takes before it starts it) */
  requestDownload?(r: { url: string; filename?: string; conflict?: 'uniquify' | 'overwrite' | 'prompt'; saveAs?: boolean; partition?: string }): boolean
  /** the address of the page whose Leave question is on screen now, or null */
  leaveAsking?(): string | null
  /** Save Page As so far: each save's result and what the person was told, and how a late save's folder ended */
  savePageLog?(): Array<{ target: string; result: string; told?: string; lateEnded?: boolean; folderLeft?: boolean }>
  /** the first window's active page: waits sharing its listener set, and its listener counts for those events */
  pageWaits?(): { waits: number; didNavigate: number; processGone: number; destroyed: number } | null
  // navigation speed
  /** the page made ahead for the next new tab, or null while there is none ready */
  sparePage?(): { id: number; pid: number; url: string; partition: string } | null
  /** the connections opened ahead of a page so far, and the ones refused with the rule that refused them */
  preconnects?(): Array<{ origin: string; refused?: string }>
}

export interface ProcessInventory {
  processes: Array<{ pid: number; type: string; name: string; serviceName: string; kb: number }>
  contents: Array<{
    id: number
    type: string
    /** http, internal, extension, devtools, blank (a page that loads nothing), other */
    kind: string
    /** the internal page's name (swyr://<name>), or the extension page's path; nothing for web pages */
    page: string
    /** win<N> shell | overlay | tab <section> (or tab no-item), win<N> closed ..., or none */
    owner: string
    window: number | null
    attached: boolean
    destroyed: boolean
    pid: number
    partition: string
    debugger: boolean
    /**
     * what keeps this page, or '' when nothing does (a leak): a window's own page (ui), a loaded tab of an open window
     * (tab), an extension host of a loaded extension (extension host), an open action popup (popup), the side panel a
     * window shows (side panel), the developer tools of a live page (devtools), one of swyr's protocol helper pages
     * that loads nothing (helper)
     */
    justified: string
  }>
}

declare global {
  var __swyr: SwyrTestHook | undefined
}

/** the most page load lines one test run prints */
const LOAD_LINES = 5000

/**
 * The start of page loads, and the failure of those that show an error page, one line each on the app's output (shown by
 * the tests that launch with log, as tests/parity.mjs does with SWYR_TEST_LOG=1), so a crash inside a load can be put to
 * a page: the page's id, what it is and the address without its query string.
 */
function logPageLoads(current: () => Core | null): void {
  let lines = 0
  const print = (text: string): void => {
    if (lines > LOAD_LINES) return
    console.log('[swyr test] load ' + (lines++ < LOAD_LINES ? text : 'no more lines'))
  }
  // a data: address is its whole content, so its kind is all that is printed
  const plain = (url: string): string => (/^data:/i.test(url) ? 'data:' : url.replace(/[?#][^]*$/, '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1').slice(0, 200))
  app.on('web-contents-created', (_e, wc) => {
    const id = wc.id
    let tab = false
    const about = (mainFrame: boolean, url: string): string => {
      // a tab that was closed is no longer in its window when its load ends
      tab ||= Boolean(current()?.windows.some((w) => w.tabs.idOf(wc)))
      return `contents ${id} ${isWorkerView(wc) ? 'hidden extension view' : tab ? 'tab' : 'other page'} ${mainFrame ? 'main frame' : 'subframe'} ${plain(url)}`
    }
    wc.on('did-start-navigation', (d) => {
      if (!d.isSameDocument) print(`start ${about(d.isMainFrame, d.url)}`)
    })
    // sent when a failed load shows an error page, an aborted one too (did-fail-load leaves those out); a load cancelled
    // before that sends neither
    wc.on('did-fail-provisional-load', (_ev, code, _text, url, mainFrame) => print(`failed ${about(mainFrame, url)} code ${code}`))
  })
}

/**
 * A test's command begins on a turn of its own, as a person's does. Code a test sends in with app.evaluate can run
 * wherever the engine enters JavaScript, also inside an event it sends in the middle of its own work: a tab closed there,
 * while the engine was handling that tab's failed load, ended the main process (bug 2540).
 */
const ownTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface Layer {
  image: NativeImage
  bounds: Rect
  radius: number
}

async function grab(view: Pick<WebContentsView, 'webContents'>): Promise<NativeImage | null> {
  try {
    if (view.webContents.isDestroyed()) return null
    const img = await view.webContents.capturePage(undefined, { stayHidden: true })
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

/** source-over composite of BGRA layers (premultiplied) onto an opaque canvas */
export function composite(width: number, height: number, scale: number, layers: Layer[]): NativeImage {
  const W = Math.max(1, Math.round(width * scale))
  const H = Math.max(1, Math.round(height * scale))
  const out = Buffer.alloc(W * H * 4)
  for (let i = 0; i < out.length; i += 4) out[i + 3] = 255
  for (const layer of layers) {
    const bw = Math.max(1, Math.round(layer.bounds.width * scale))
    const bh = Math.max(1, Math.round(layer.bounds.height * scale))
    const size = layer.image.getSize()
    const img = size.width === bw && size.height === bh ? layer.image : layer.image.resize({ width: bw, height: bh, quality: 'best' })
    const src = img.toBitmap()
    const sw = img.getSize().width
    const sh = img.getSize().height
    const ox = Math.round(layer.bounds.x * scale)
    const oy = Math.round(layer.bounds.y * scale)
    const r = layer.radius * scale
    for (let y = 0; y < sh; y++) {
      const ty = oy + y
      if (ty < 0 || ty >= H) continue
      for (let x = 0; x < sw; x++) {
        const tx = ox + x
        if (tx < 0 || tx >= W) continue
        if (r > 0) {
          const cx = x < r ? r : x > sw - r ? sw - r : x
          const cy = y < r ? r : y > sh - r ? sh - r : y
          const dx = x - cx
          const dy = y - cy
          if (dx * dx + dy * dy > r * r) continue
        }
        const si = (y * sw + x) * 4
        const di = (ty * W + tx) * 4
        const a = src[si + 3]
        if (a === 255) {
          out[di] = src[si]
          out[di + 1] = src[si + 1]
          out[di + 2] = src[si + 2]
        } else if (a > 0) {
          const k = 1 - a / 255
          out[di] = Math.min(255, src[si] + out[di] * k)
          out[di + 1] = Math.min(255, src[si + 1] + out[di + 1] * k)
          out[di + 2] = Math.min(255, src[si + 2] + out[di + 2] * k)
        }
      }
    }
  }
  return nativeImage.createFromBitmap(out, { width: W, height: H })
}

/**
 * Installed synchronously at startup so the hook exists as soon as the app process does;
 * calls made before the app is ready return null (getState) or wait for readiness.
 */
export function installTestHook(ready: Promise<Core>, current: () => Core | null): void {
  logPageLoads(current)
  globalThis.__swyr = {
    getState(): TestState | null {
      const core = current()
      if (!core) return null
      const { extensions, downloads, adblockStats, update } = platformRuntime()
      const windows = core.windows.map((w) => ({ ...w.runtime(), kind: 'main' as const }))
      return JSON.parse(JSON.stringify({ ...core.store.state, windows, extensions, downloads, adblockStats, update }))
    },
    activePartition(): string {
      const core = current()
      return core ? activePartition(core) : ''
    },
    async dispatch(command: string, payload?: unknown): Promise<unknown> {
      const core = await ready
      await ownTurn()
      const result = await core.commands.run(command, payload, core.first())
      try {
        return JSON.parse(JSON.stringify(result ?? null))
      } catch {
        return null
      }
    },
    waitIdle: async () => (await ready).waitIdle(),
    async capture(filePath: string): Promise<boolean> {
      const core = await ready
      const w = core.first()
      if (!w) return false
      const [width, height] = w.win.getContentSize()
      const shellImg = await grab(w.shell)
      if (!shellImg) return false
      const scale = shellImg.getSize().width / Math.max(1, w.shell.getBounds().width)
      const layers: Layer[] = [{ image: shellImg, bounds: w.shell.getBounds(), radius: 0 }]
      for (const id of w.tabs.visible()) {
        const v = w.tabs.get(id)
        const img = v ? await grab(v) : null
        if (v && img) layers.push({ image: img, bounds: v.getBounds(), radius: TAB_RADIUS })
      }
      const panel = extensionApis()?.sidePanels.shownView(w)
      if (panel) {
        const img = await grab(panel)
        if (img) layers.push({ image: img, bounds: panel.getBounds(), radius: 10 })
      }
      if (w.isOverlayAttached()) {
        const img = await grab(w.overlay)
        if (img) layers.push({ image: img, bounds: w.overlay.getBounds(), radius: 0 })
      }
      const png = composite(width, height, scale, layers).toPNG()
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, png)
      return true
    }
  }
  // round 3c: per-window dispatch and partitions (private windows); round 3: page evaluation in the active tab (focused pane of a split)
  const hook = globalThis.__swyr
  if (!hook) return
  const json = (v: unknown): unknown => {
    try {
      return JSON.parse(JSON.stringify(v ?? null))
    } catch {
      return null
    }
  }
  hook.dispatchIn = async (windowId: number, command: string, payload?: unknown): Promise<unknown> => {
    const core = await ready
    await ownTurn()
    const w = core.windows.find((x) => x.id === windowId && !x.closed)
    if (!w) throw new Error(`no window ${windowId}`)
    return json(await core.commands.run(command, payload, w))
  }
  hook.partitionOf = (windowId: number): string => {
    const w = current()?.windows.find((x) => x.id === windowId && !x.closed)
    return partitionOf(w?.activeContents()?.session)
  }
  hook.sparePage = () => {
    const wc = current()?.spare.contents
    return wc && !wc.isDestroyed() && wc.getURL() === 'about:blank' && !wc.isLoading() ? { id: wc.id, pid: wc.getOSProcessId(), url: wc.getURL(), partition: partitionOf(wc.session) } : null
  }
  hook.preconnects = () => preconnectLog.map((x) => ({ ...x }))
  hook.appMetrics = () =>
    app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, kb: m.memory.workingSetSize, cpu: m.cpu.cumulativeCPUUsage ?? 0 }))
  // swyr's own protocol helper pages (a page that loads nothing and runs no script, kept on purpose): the session
  // cookie keeper's page and the pages that set extension service workers' identity or stop them, known by the code
  // that made them
  const helpers = new WeakSet<WebContents>()
  app.on('web-contents-created', (_e, wc) => {
    if (/\bTracker\.contents\b|\binstallExtensionWorkerIdentity\b|\bstopWorkerVersions\b/.test(String(new Error().stack))) helpers.add(wc)
  })
  hook.processInventory = () => {
    const core = current()
    const owners = new Map<number, { owner: string; window: number }>()
    const shown = new Set<number>()
    const made = ((core as unknown as { made?: SwyrWindow[] })?.made ?? core?.windows ?? []) as SwyrWindow[]
    for (const w of made) {
      const tag = `win${w.id}${w.closed || w.win.isDestroyed() ? ' closed' : ''}`
      const own = (wc: WebContents, what: string): void => void owners.set(wc.id, { owner: `${tag} ${what}`, window: w.id })
      own(w.shell.webContents, 'shell')
      own(w.overlay.webContents, 'overlay')
      for (const [id, v] of w.tabs.views) {
        const item = core?.store.state.items.find((i) => i.id === id)
        own(v.webContents, item ? `tab ${item.section}` : 'tab no-item')
      }
      if (!w.win.isDestroyed()) {
        const walk = (v: Electron.View): void => {
          if ('webContents' in v) shown.add((v as WebContentsView).webContents.id)
          for (const c of v.children) walk(c)
        }
        walk(w.win.contentView)
      }
    }
    // what keeps each page alive: only owners that are themselves live count (an open window, a tab with its item, a
    // loaded extension, an open popup, the side panel a window shows)
    const keeps = new Map<number, string>()
    const api = extensionApis()
    for (const w of core?.windows ?? []) {
      if (w.closed || w.win.isDestroyed()) continue
      keeps.set(w.shell.webContents.id, 'ui')
      keeps.set(w.overlay.webContents.id, 'ui')
      for (const [id, v] of w.tabs.views) if (core?.store.state.items.some((i) => i.id === id)) keeps.set(v.webContents.id, 'tab')
      const panel = api?.sidePanels.shownContents(w)
      if (panel) keeps.set(panel.id, 'side panel')
    }
    const spare = core?.spare.contents
    if (spare && !spare.isDestroyed()) {
      keeps.set(spare.id, 'spare page')
      owners.set(spare.id, { owner: 'spare page', window: -1 })
    }
    const justify = (wc: WebContents): string => {
      const own = keeps.get(wc.id)
      if (own) return own
      const url = wc.getURL()
      const ext = /^chrome-extension:\/\/([a-p]{32})\//.exec(url)?.[1]
      if (ext) {
        const loaded = Boolean((wc.session.extensions ?? wc.session).getExtension(ext))
        if (!loaded) return ''
        if (wc.getType() === 'backgroundPage') return 'extension host'
        if (api?.contexts.self(wc).type === 'popup') {
          const host = BrowserWindow.fromWebContents(wc)
          return host && !host.isDestroyed() ? 'popup' : ''
        }
        return ''
      }
      if (url.startsWith('devtools:')) return webContents.getAllWebContents().some((o) => !o.isDestroyed() && o !== wc && o.devToolsWebContents === wc) ? 'devtools' : ''
      // a protocol helper loads nothing; the service worker ones keep their protocol client attached for good
      const blank = !url || url === 'about:blank'
      if (blank && (helpers.has(wc) || wc.debugger.isAttached())) return 'helper'
      return ''
    }
    const kindOf = (url: string): { kind: string; page: string } => {
      if (/^https?:/.test(url)) return { kind: 'http', page: '' }
      if (url.startsWith('swyr:')) return { kind: 'internal', page: url.replace(/^swyr:\/\/([^/?#]*).*$/, '$1') }
      if (url.startsWith('chrome-extension:')) return { kind: 'extension', page: url.replace(/^chrome-extension:\/\/[^/]*/, '').replace(/[?#].*$/, '') }
      if (url.startsWith('devtools:')) return { kind: 'devtools', page: '' }
      if (!url || url === 'about:blank') return { kind: 'blank', page: '' }
      return { kind: 'other', page: url.split(':')[0] }
    }
    return {
      processes: app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, name: m.name ?? '', serviceName: m.serviceName ?? '', kb: m.memory.workingSetSize })),
      contents: webContents.getAllWebContents().map((wc) => {
        const destroyed = wc.isDestroyed()
        const o = owners.get(wc.id)
        return {
          id: wc.id,
          type: destroyed ? '' : wc.getType(),
          ...(destroyed ? { kind: 'destroyed', page: '' } : kindOf(wc.getURL())),
          owner: o?.owner ?? 'none',
          window: o?.window ?? null,
          attached: shown.has(wc.id),
          destroyed,
          pid: destroyed ? 0 : wc.getOSProcessId(),
          partition: destroyed ? '' : partitionOf(wc.session),
          debugger: !destroyed && wc.debugger.isAttached(),
          justified: destroyed ? 'destroyed' : justify(wc)
        }
      })
    }
  }
  hook.setSourceApp = (app) => setSourceAppOverride(app ? { name: app.name ?? '', bundleId: app.bundleId ?? '' } : app)
  hook.probeSourceApp = async () => {
    const t0 = Date.now()
    const app = await probeFrontmost().catch(() => null)
    return { app, ms: Date.now() - t0 }
  }
  hook.shellEvalIn = async (windowId: number, js: string): Promise<unknown> => {
    const core = await ready
    const w = core.windows.find((x) => x.id === windowId && !x.closed)
    if (!w || w.shell.webContents.isDestroyed()) throw new Error(`no window ${windowId}`)
    return json(await w.shell.webContents.executeJavaScript(js, true))
  }
  hook.overlayEvalIn = async (windowId: number, js: string): Promise<unknown> => {
    const core = await ready
    const w = core.windows.find((x) => x.id === windowId && !x.closed)
    if (!w || w.overlay.webContents.isDestroyed()) throw new Error(`no window ${windowId}`)
    return json(await w.overlay.webContents.executeJavaScript(js, true))
  }
  const target = (w: SwyrWindow | undefined, which: 'page' | 'shell' | 'overlay'): WebContents | undefined =>
    which === 'page' ? w?.activeContents() : which === 'shell' ? w?.shell.webContents : w?.overlay.webContents
  hook.appLinks = () => [...testAppLinks]
  hook.shellLog = () => testShellLog.map((x) => ({ ...x }))
  hook.leaveAnswers = (answers) => {
    leaveTest.answers.splice(0, leaveTest.answers.length, ...answers.filter((a) => a === 'leave' || a === 'stay' || a === 'none'))
  }
  hook.leaveLog = () => leaveTest.log.map((x) => ({ ...x }))
  hook.leaveAsking = () => leaveTest.asking()
  hook.savePanels = (hold) => {
    if (typeof hold === 'boolean') saveAsTest.hold = hold
    return { hold: saveAsTest.hold, log: saveAsTest.log.map((x) => ({ ...x })), open: saveAsTest.open.map((x) => ({ window: x.window, suggested: x.suggested })) }
  }
  hook.answerSavePanel = (answer) => saveAsTest.answer(answer)
  hook.savePageLog = () => savePageTest.log.map((x) => ({ ...x }))
  hook.pageWaits = () => {
    const wc = current()?.first()?.activeContents()
    if (!wc || wc.isDestroyed()) return null
    return { waits: pageLeaveWaits(wc), didNavigate: wc.listenerCount('did-navigate'), processGone: wc.listenerCount('render-process-gone'), destroyed: wc.listenerCount('destroyed') }
  }
  hook.requestDownload = (r) => {
    const ses = typeof r.partition === 'string' ? session.fromPartition(r.partition) : undefined
    requestDownload({ url: r.url, filename: r.filename, conflict: r.conflict, saveAs: r.saveAs, ...(ses ? { session: ses } : {}) })
    return true
  }
  hook.styleImportAnswers = (answers) => {
    styleImportTest.answers.splice(0, styleImportTest.answers.length, ...answers.filter((a) => a === 'install' || a === 'cancel'))
  }
  hook.styleImportLog = () => styleImportTest.log.map((x) => ({ ...x, buttons: [...x.buttons] }))
  hook.webauthnAnswers = (answers) => {
    webauthnTest.answers.splice(0, webauthnTest.answers.length, ...answers.filter((a) => a === null || (typeof a === 'number' && Number.isInteger(a))))
  }
  hook.webauthnLog = () => webauthnTest.log.map((x) => ({ ...x }))
  hook.clientCertAnswers = (answers) => {
    clientCertTest.answers.splice(0, clientCertTest.answers.length, ...answers.filter((a) => a === null || (typeof a === 'number' && Number.isInteger(a))))
  }
  hook.clientCertLog = () => clientCertTest.log.map((x) => ({ ...x, labels: [...x.labels] }))
  hook.storeInstallAnswers = (answers) => {
    storeInstallTest.answers.splice(0, storeInstallTest.answers.length, ...answers.filter((a) => a === 'add' || a === 'cancel' || a === 'add-held'))
  }
  hook.storeInstallRelease = () => storeInstallTest.release()
  hook.storeInstallHeld = () => storeInstallTest.held.length
  hook.storeGuard = () => storeGuardState()
  hook.privateIconsKept = () => privateIconsKept()
  hook.storePackagesDownloaded = () => [...storePackageTest.downloaded]
  hook.setDefaultBrowser = (v) => setTestDefaultBrowser(v)
  hook.menuLog = () => testMenuLog.map((m) => [...m])
  hook.storeInstallLog = () => storeInstallTest.log.map((x) => ({ ...x, sites: [...x.sites] }))
  hook.swipeFeed = (urlPrefix, messages) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(urlPrefix))
    return wc ? messages.map((m) => handleSwipe(wc, m)) : ['no-page']
  }
  hook.swipePrefs = (p) => setSwipePrefs(p)
  installSecretsHook()
  const panelOf = async (windowId?: number): Promise<WebContents | undefined> => {
    const core = await ready
    const w = windowId === undefined ? core.first() : core.windows.find((x) => x.id === windowId && !x.closed)
    return w ? extensionApis()?.sidePanels.shownContents(w) : undefined
  }
  hook.sidePanelEval = async (js, windowId) => {
    const wc = await panelOf(windowId)
    return wc ? json(await wc.executeJavaScript(js, true)) : null
  }
  hook.sidePanelCapture = async (filePath, windowId) => {
    const wc = await panelOf(windowId)
    if (!wc) return false
    const img = await wc.capturePage(undefined, { stayHidden: true })
    if (img.isEmpty()) return false
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, img.toPNG())
    return true
  }
  hook.extensionNotifications = () => (extensionApis()?.misc.state.notifications ?? []).map((n) => ({ ...n }))
  hook.sendInputIn = async (windowId, which, events) => {
    const core = await ready
    return sendTo(() => core.windows.find((x) => x.id === windowId && !x.closed), which, events)
  }
  hook.sendInput = async (which, events) => {
    const core = await ready
    return sendTo(() => core.first(), which, events)
  }
  const sendTo = async (win: () => SwyrWindow | undefined, which: 'page' | 'shell' | 'overlay', events: Array<Electron.InputEvent & { wait?: number }>): Promise<boolean> => {
    for (let i = 0; i < 100; i++) {
      const wc = target(win(), which)
      if (wc && !wc.isDestroyed() && !wc.isLoading()) {
        for (const e of events) {
          if (e.wait) await new Promise((r) => setTimeout(r, e.wait))
          else wc.sendInputEvent(e as Parameters<WebContents['sendInputEvent']>[0])
        }
        return true
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return false
  }
  // hidden windows never become key, so isFocused() stays false; the last contents swyr asked to focus stands in for it
  let lastFocused = -1
  void ready.then((core) => {
    const proto = Object.getPrototypeOf(core.first()?.shell.webContents ?? {}) as { focus?: (this: WebContents) => void }
    const original = proto.focus
    if (typeof original !== 'function') return
    proto.focus = function (this: WebContents) {
      lastFocused = this.id
      return original.call(this)
    }
  })
  hook.focusedTarget = () => {
    const w = current()?.first()
    const all = (['page', 'overlay', 'shell'] as const).map((which) => [which, target(w, which)] as const)
    for (const [which, wc] of all) if (wc && !wc.isDestroyed() && wc.isFocused()) return which
    for (const [which, wc] of all) if (wc && !wc.isDestroyed() && wc.id === lastFocused) return which
    return null
  }
  if (!hook.evalInActiveTab) {
    hook.evalInActiveTab = async (js: string): Promise<unknown> => {
      const core = await ready
      const wc = core.first()?.activeContents()
      if (!wc || wc.isDestroyed()) return null
      // a promise the page keeps pending (Notification.requestPermission while its prompt is on screen) returns
      // null after a few seconds and keeps running in the page, so the check can answer the prompt
      const result = wc.executeJavaScript(js, true)
      let timer: NodeJS.Timeout | undefined
      const pending = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Number(process.env.SWYR_EVAL_WAIT_MS) || 5000)))
      result.catch(() => undefined)
      try {
        return json(await Promise.race([result, pending]))
      } finally {
        clearTimeout(timer)
      }
    }
  }
}

/**
 * The packaged app's fuses refuse --inspect, so a test that launches the signed binary cannot reach globalThis.__swyr
 * through the Node inspector. With SWYR_TEST=1 and SWYR_TEST_STDIO=1 the hook also answers on the process's own stdin:
 * one JSON line {"id", "method", "args"} per call, answered on stdout as "SWYR-TEST-REPLY {"id", "value" | "error"}".
 * Only the process that started swyr holds that pipe; renderers and web pages never see it.
 */
export function installTestStdio(): void {
  if (process.env.SWYR_TEST !== '1' || process.env.SWYR_TEST_STDIO !== '1') return
  const reply = (msg: unknown): void => void process.stdout.write('SWYR-TEST-REPLY ' + JSON.stringify(msg) + '\n')
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk: string) => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let req: { id?: unknown; method?: unknown; args?: unknown }
      try {
        req = JSON.parse(line)
      } catch {
        continue
      }
      const id = req.id
      const hook = globalThis.__swyr as unknown as Record<string, unknown> | undefined
      const fn = hook && typeof req.method === 'string' ? hook[req.method] : undefined
      if (typeof fn !== 'function') {
        reply({ id, error: `no test hook method ${String(req.method)}` })
        continue
      }
      const args = Array.isArray(req.args) ? req.args : []
      Promise.resolve()
        .then(() => (fn as (...a: unknown[]) => unknown).apply(hook, args))
        .then(
          (value) => reply({ id, value: value === undefined ? null : value }),
          (err: unknown) => reply({ id, error: err instanceof Error ? err.message : String(err) })
        )
    }
  })
  process.stdin.resume()
}
