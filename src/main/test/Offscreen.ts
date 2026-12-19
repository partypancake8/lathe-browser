// Measurement mode (SWYR_TEST=1 and SWYR_TEST_SHOWN=1 only): the window is really shown to the window server, so
// Chromium treats its pages as on screen, but it sits entirely outside every display and is never focused or
// brought to the front. Hidden test windows are never shown, and a WebContents that was never shown keeps reporting
// itself visible, which hides how background tabs behave in normal use.
import { screen, type BaseWindow, type BaseWindowConstructorOptions } from 'electron'

export const shownTestWindows = (): boolean => process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_SHOWN === '1'

/**
 * Visible pages with no window (SWYR_TEST=1 and SWYR_TEST_VISIBLE_PAGES=1 only): every webContents renders off screen
 * (Chromium's offscreen rendering), so its pages report visibilityState visible, get animation frames and see
 * IntersectionObserver fire, while no native window is ever shown. A page in a hidden test window reports hidden and
 * gets no frames, so a site that waits for either never draws; the site runner turns this on to judge such sites
 * (bug 233).
 */
export const visibleTestPages = (): boolean => process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_VISIBLE_PAGES === '1'

/** the web preferences that mode adds: offscreen rendering at the main display's pixel density */
export function visiblePagePrefs(): { offscreen?: { deviceScaleFactor: number } } {
  if (!visibleTestPages()) return {}
  let deviceScaleFactor = 2
  try {
    deviceScaleFactor = screen.getPrimaryDisplay().scaleFactor || 2
  } catch {
    /* before the app is ready: a Retina display's density */
  }
  return { offscreen: { deviceScaleFactor } }
}

type Box = { x: number; y: number; width: number; height: number }

/** a position to the right of every display, so no part of the window is on any screen */
export function offscreenOrigin(displays: Array<{ bounds: Box }>): { x: number; y: number } {
  const right = Math.max(0, ...displays.map((d) => d.bounds.x + d.bounds.width))
  const top = Math.min(0, ...displays.map((d) => d.bounds.y))
  return { x: right + 400, y: top + 100 }
}

const onAnyDisplay = (b: Box): boolean =>
  screen.getAllDisplays().some(({ bounds: d }) => b.x < d.x + d.width && b.x + b.width > d.x && b.y < d.y + d.height && b.y + b.height > d.y)

/**
 * window options for the measurement mode: macOS keeps a framed window partly on a screen, so the window is
 * frameless and may sit anywhere (enableLargerThanScreen skips the constraint for frameless windows)
 */
export function offscreenWindowOptions(): Partial<BaseWindowConstructorOptions> {
  if (!shownTestWindows()) return {}
  return { ...offscreenOrigin(screen.getAllDisplays()), frame: false, enableLargerThanScreen: true }
}

export function showOffscreen(win: BaseWindow): void {
  if (!shownTestWindows() || win.isDestroyed()) return
  const { x, y } = offscreenOrigin(screen.getAllDisplays())
  const [width, height] = win.getSize()
  win.setBounds({ x, y, width, height })
  if (onAnyDisplay(win.getBounds())) {
    console.warn('[swyr] could not place the test window outside the displays; it stays hidden')
    return
  }
  // shown without activating the app or taking focus (the dock icon stays hidden under the test hook)
  win.showInactive()
  if (onAnyDisplay(win.getBounds())) {
    win.hide()
    console.warn('[swyr] shown test window landed on a display; hidden again')
  }
}
