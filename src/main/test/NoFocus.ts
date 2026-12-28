// Test runs never take the screen (SWYR_TEST=1 only). A test run starts swyr dozens of times while a person keeps
// working on the same Mac, so under the test hook the app may never become the active app, never show a Dock icon,
// never put a window on a display and never open a native dialog, menu, panel or fullscreen space:
//  - the activation policy is "prohibited" from the first line of the main script, before the app finishes
//    launching, so macOS neither activates it nor gives it a Dock icon or menu bar;
//  - window focus, show, restore, move-to-front and app focus never reach macOS; a window may only be shown inactive and
//    only when it sits outside every display (the off-screen measurement window of SWYR_TEST_SHOWN);
//  - fullscreen is simulated: the window reports it and emits the same events, and HTML fullscreen in a page goes
//    through that simulation (the page's prefs keep Electron from resizing the real window);
//  - message boxes, file pickers, context menus, printing and handing files or links to other apps are answered
//    in place, the way a person cancelling them would.
// Nothing here runs in a normal launch.
import { visiblePagePrefs } from './Offscreen'
import { app, BaseWindow, BrowserWindow, Menu, dialog, screen, shell, type WebContents, type WebPreferences } from 'electron'

export const testMode = (): boolean => process.env.SWYR_TEST === '1'

/**
 * web preferences test runs add to every webContents: page alerts answer at once, HTML fullscreen never resizes the
 * window, and with SWYR_TEST_VISIBLE_PAGES pages render off screen so they count as visible (Offscreen.ts)
 */
export function testPrefs(): WebPreferences {
  return testMode() ? { disableDialogs: true, disableHtmlFullscreenWindowResize: true, ...visiblePagePrefs() } : {}
}

type Box = { x: number; y: number; width: number; height: number }

const onAnyDisplay = (b: Box): boolean => {
  try {
    return screen.getAllDisplays().some(({ bounds: d }) => b.x < d.x + d.width && b.x + b.width > d.x && b.y < d.y + d.height && b.y + b.height > d.y)
  } catch {
    return true
  }
}

const note = (what: string): void => {
  if (process.env.SWYR_DEBUG === '1') console.log('[swyr:test] kept off screen:', what)
}

type AnyFn = (this: unknown, ...a: unknown[]) => unknown

/** replace a method on every prototype in the chain that defines it */
function patch(protos: object[], name: string, make: (original: AnyFn) => AnyFn): void {
  for (const proto of protos) {
    if (!Object.prototype.hasOwnProperty.call(proto, name)) continue
    const original = (proto as Record<string, AnyFn>)[name]
    if (typeof original !== 'function') continue
    ;(proto as Record<string, AnyFn>)[name] = make(original)
  }
}

const fullscreen = new WeakMap<BaseWindow, boolean>()

function setSimulatedFullScreen(win: BaseWindow, on: boolean): void {
  if (win.isDestroyed() || (fullscreen.get(win) ?? false) === on) return
  fullscreen.set(win, on)
  // the real transition reports itself once the animation ends; the simulated one on the next turn
  setImmediate(() => {
    if (!win.isDestroyed()) win.emit(on ? 'enter-full-screen' : 'leave-full-screen')
  })
}

function containsContents(view: Electron.View, wc: WebContents): boolean {
  const own = (view as unknown as { webContents?: WebContents }).webContents
  if (own === wc) return true
  return (view.children ?? []).some((child) => containsContents(child, wc))
}

function windowOf(wc: WebContents): BaseWindow | undefined {
  return BaseWindow.getAllWindows().find((w) => !w.isDestroyed() && containsContents(w.contentView, wc))
}

/** printing never opens the print panel (on its own, so that the patched method does not keep the first page and its window) */
function quietPrint(proto: object): void {
  patch([proto], 'print', () =>
    function (this: unknown, _opts: unknown, callback: unknown) {
      note('print panel')
      if (typeof callback === 'function') setImmediate(() => (callback as (ok: boolean, reason: string) => void)(false, 'Print job canceled'))
    }
  )
}

/** installed from the top of the main script, before the app is ready; does nothing outside test mode */
export function installNoFocus(): void {
  if (!testMode()) return
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')

  // the app itself
  app.focus = () => note('app.focus')
  app.showAboutPanel = () => note('About panel')
  app.setAsDefaultProtocolClient = () => false
  const dock = app.dock
  if (dock) {
    // dock.hide would turn the prohibited app into an accessory one, dock.show would add the Dock icon
    dock.hide = () => undefined
    dock.show = () => Promise.resolve()
    dock.bounce = () => -1
  }

  // windows
  const protos = [BrowserWindow.prototype, BaseWindow.prototype]
  patch(protos, 'focus', () =>
    function (this: unknown) {
      note('window.focus')
    }
  )
  patch(protos, 'moveTop', () =>
    function (this: unknown) {
      note('window.moveTop')
    }
  )
  // (a zoom shows a hidden window)
  patch(protos, 'maximize', () =>
    function (this: unknown) {
      note('window.maximize')
    }
  )
  // (a window comes out of the Dock onto the display)
  patch(protos, 'restore', () =>
    function (this: unknown) {
      note('window.restore')
    }
  )
  // show never activates; a window is only shown (inactive) when it sits outside every display
  const showInactive = (BaseWindow.prototype as unknown as { showInactive: AnyFn }).showInactive
  const showOffDisplay = function (this: unknown): void {
    const win = this as BaseWindow
    if (win.isDestroyed() || onAnyDisplay(win.getBounds())) return note('window.show on a display')
    showInactive.call(win)
  }
  patch(protos, 'show', () => showOffDisplay)
  patch(protos, 'showInactive', () => showOffDisplay)
  patch(protos, 'setFullScreen', () =>
    function (this: unknown, on: unknown) {
      setSimulatedFullScreen(this as BaseWindow, on === true)
    }
  )
  patch(protos, 'isFullScreen', () =>
    function (this: unknown) {
      return fullscreen.get(this as BaseWindow) ?? false
    }
  )
  patch(protos, 'setSimpleFullScreen', () =>
    function (this: unknown, on: unknown) {
      setSimulatedFullScreen(this as BaseWindow, on === true)
    }
  )
  patch(protos, 'isSimpleFullScreen', () =>
    function (this: unknown) {
      return fullscreen.get(this as BaseWindow) ?? false
    }
  )
  patch(protos, 'setKiosk', () =>
    function (this: unknown) {
      note('window.setKiosk')
    }
  )

  // native menus, dialogs and other apps: answered as if the person cancelled
  Menu.prototype.popup = function (this: Menu, opts?: Electron.PopupOptions) {
    note('context menu')
    if (opts?.callback) setImmediate(opts.callback)
  }
  const box = (opts: unknown): Electron.MessageBoxReturnValue => {
    const o = (opts && typeof opts === 'object' && 'message' in opts ? opts : {}) as Electron.MessageBoxOptions
    return { response: typeof o.cancelId === 'number' ? o.cancelId : 0, checkboxChecked: false }
  }
  // the parent window is an optional first argument everywhere
  const lastArg = (args: unknown[]): unknown => args[args.length - 1]
  const d = dialog as unknown as Record<string, AnyFn>
  d.showMessageBox = (...args: unknown[]) => (note('message box'), Promise.resolve(box(lastArg(args))))
  d.showMessageBoxSync = (...args: unknown[]) => (note('message box'), box(lastArg(args)).response)
  d.showOpenDialog = () => (note('open panel'), Promise.resolve({ canceled: true, filePaths: [] }))
  d.showOpenDialogSync = () => (note('open panel'), undefined)
  d.showSaveDialog = () => (note('save panel'), Promise.resolve({ canceled: true, filePath: '' }))
  d.showSaveDialogSync = () => (note('save panel'), undefined)
  d.showErrorBox = (title: unknown, content: unknown) => void console.error('[swyr:test] error box:', title, content)
  d.showCertificateTrustDialog = () => (note('certificate panel'), Promise.resolve())
  const s = shell as unknown as Record<string, AnyFn>
  s.openExternal = (url: unknown) => (note('open externally ' + String(url)), Promise.resolve())
  s.openPath = (p: unknown) => (note('open path ' + String(p)), Promise.resolve(''))
  s.showItemInFolder = (p: unknown) => void note('reveal ' + String(p))

  // web contents: printing never opens the print panel, and HTML fullscreen uses the simulated window fullscreen
  let patchedContents = false
  app.on('web-contents-created', (_e, wc) => {
    if (!patchedContents) {
      patchedContents = true
      quietPrint(Object.getPrototypeOf(wc) as object)
    }
    // a window that was in fullscreen before the page asked stays there when the page leaves, as Electron keeps it
    let before = false
    wc.on('enter-html-full-screen', () => {
      const win = windowOf(wc)
      before = win ? (fullscreen.get(win) ?? false) : false
      if (win) setSimulatedFullScreen(win, true)
    })
    wc.on('leave-html-full-screen', () => {
      const win = windowOf(wc)
      if (win && !before) setSimulatedFullScreen(win, false)
    })
  })
}
