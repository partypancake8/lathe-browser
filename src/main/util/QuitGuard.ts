// The quit path: once the app starts quitting (Quit in the menu, the dock, the system, or a test harness calling
// app.quit), every window and view is torn down and the process ends within a few seconds, whatever a page, a
// view or a pending prompt does. Without it a single window whose close is vetoed (a page's beforeunload, a view
// that never closes) cancels the quit silently and leaves the process running with no windows.
// No Electron import here, so the logic is unit-tested with a stand-in app (tests/unit.mjs).

// A quit the system makes (log out, restart, shut down) or an update restart is urgent: the pages are not asked, and a
// quit's question already on screen when it comes holds it at most URGENT_ASK_MS longer, whatever its answer. An update
// restart on macOS closes the windows before before-quit: their close handler reads the mark (urgentQuitReason). A quit
// asked for again within STAY_REQUIT_MS of a Stay goes ahead without asking a second time.
// A shutdown can be called off, and nothing tells the app so. The person's Quit command (quitByCommand) therefore asks
// the pages under a shutdown's mark too; the system's own quit does not come through that command.

export const QUIT_WATCHDOG_MS = 4000
/** how long a question already on screen may hold an urgent quit */
export const URGENT_ASK_MS = 5000
/** a quit asked for this soon after a Stay goes ahead without asking again */
export const STAY_REQUIT_MS = 10000
/** how long a mark that the next quit is urgent holds (the system quits right after it) */
export const URGENT_MARK_MS = 60000
/**
 * how long the mark for an update restart holds: short, so that a later quit by the person asks the pages again when
 * the install did not go ahead (the updater marks right before it closes the windows)
 */
export const URGENT_UPDATE_MARK_MS = 10000
/** how long windows get to close normally (pages flush their last edits in beforeunload) before they are destroyed */
export const QUIT_GRACE_MS = 1500
/** how long the work that runs before windows close (opts.prepare) may take */
export const QUIT_PREPARE_MS = 1500

export interface QuitEvent {
  preventDefault(): void
}

export interface QuitApp {
  on(event: 'before-quit' | 'will-quit', listener: (e?: QuitEvent) => void): unknown
  exit(code?: number): void
  quit(): void
}

export interface QuitGuardOptions {
  /**
   * destroy every window and view; called once, when the windows had their grace period to close on their own.
   * Returns how many windows were still open: a window still open then had vetoed its close and cancelled the quit.
   */
  teardown: () => number
  /** last resort: the process exits this long after the quit started, even if something kept it alive */
  watchdogMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  graceMs?: number
  /**
   * work that must finish while every window and page is still alive (state written at the last moment): the first
   * quit request waits for it, at most prepareMs, and is then made again; the grace period starts only after it
   */
  prepare?: () => Promise<unknown>
  prepareMs?: number
  /**
   * asked once per quit request, before anything else, while every window and page is still there (the pages that
   * want to keep unsaved work get their leave question): false calls the quit off, and swyr goes on as if no quit
   * had been asked for (nothing is torn down, appQuitting stays false). Only quits that come with a before-quit
   * event are asked; a failure counts as going on.
   */
  ask?: () => Promise<boolean>
  /** a quit was called off by ask */
  cancelled?: () => void
  /**
   * the quit is going ahead: runs once, right as it starts, before the last-moment work and before any window closes
   * (state that describes the windows open now, to bring them back at the next launch)
   */
  committed?: () => void
  /** an asking round is cut short (an urgent quit): whatever question it has on screen is taken down */
  abortAsk?: () => void
  /**
   * asked right after the quit has closed the windows: true when a window that closes at once (one with no page that
   * runs anything as it closes) is still open, so it refused its close and the quit stopped; everything is torn down
   * then, without waiting out the grace period, and the quit made again
   */
  refused?: () => boolean
  /**
   * the watchdog ends the process: runs right before app.exit, which emits no will-quit, so the last work will-quit
   * does runs here instead. Must be synchronous and bounded; a throw is logged and the exit goes ahead.
   */
  forcedExit?: () => void
  /** the clock (tests) */
  now?: () => number
  log?: (msg: string) => void
  /** told when the watchdog is armed and when it fires (test runs only) */
  trace?: (msg: string) => void
}

/**
 * destroys every item still alive, each on its own: one whose destroy throws is logged and the rest are destroyed all
 * the same. Returns how many were still alive.
 */
export function destroyEach(items: Iterable<{ isDestroyed(): boolean; destroy(): void }>, log?: (msg: string) => void): number {
  let left = 0
  for (const item of items) {
    try {
      if (item.isDestroyed()) continue
      left++
      item.destroy()
    } catch (err) {
      try {
        log?.(`[swyr] quit teardown: a window could not be destroyed: ${err instanceof Error ? err.message : String(err)}`)
      } catch {
        /* the next one all the same */
      }
    }
  }
  return left
}

let urgentUntil = 0
let urgentWhy = ''
let urgentHook: (() => void) | null = null
let markHook: (() => void) | null = null

/** fn runs each time an urgent quit is marked, before quitUrgently returns (one listener: a later call replaces it) */
export function onUrgentMark(fn: () => void): void {
  markHook = fn
}

/**
 * the quit that follows is urgent (why: 'shutdown' for a system log out, restart or shut down, 'update' for an update
 * restart): it is not held up by the pages' questions, and a quit's round of questions under way is cut short. What a
 * window closing while the mark holds does: see its close handler in SwyrWindow.ts.
 */
export function quitUrgently(why: string, now = Date.now()): void {
  urgentUntil = now + (why === 'update' ? URGENT_UPDATE_MARK_MS : URGENT_MARK_MS)
  urgentWhy = why
  markHook?.()
  urgentHook?.()
}

/** the urgent quit marked by quitUrgently is not happening after all (an update install that did not quit) */
export function clearUrgentQuit(): void {
  urgentUntil = 0
  urgentWhy = ''
}

/** an urgent quit is marked */
export const urgentQuitMarked = (now = Date.now()): boolean => now < urgentUntil
/** why the urgent quit marked now was marked (see quitUrgently), '' with no mark */
export const urgentQuitReason = (now = Date.now()): string => (urgentQuitMarked(now) ? urgentWhy : '')

let commandQuit = false
/** runs quit (which asks the app to quit before it returns) as the person's own Quit command */
export function quitByCommand<T>(quit: () => T): T {
  commandQuit = true
  try {
    return quit()
  } finally {
    commandQuit = false
  }
}

let quittingNow = false
/** true once the app has started quitting: crashed views are not revived then (a reload would hold up the quit) */
export const appQuitting = (): boolean => quittingNow

export interface QuitGuard {
  /** true once a quit has started (the watchdog is running) */
  readonly quitting: boolean
}

export function installQuitGuard(app: QuitApp, opts: QuitGuardOptions): QuitGuard {
  const ms = opts.watchdogMs ?? QUIT_WATCHDOG_MS
  const setTimer = opts.setTimer ?? ((fn, t) => setTimeout(fn, t))
  const grace = opts.graceMs ?? QUIT_GRACE_MS
  const now = opts.now ?? Date.now
  const state = { quitting: false, tornDown: false, asking: false, cleared: false, stayedAt: -Infinity, round: 0, underMark: false }
  const urgent = (): boolean => urgentQuitMarked(now())
  /** the person's Quit command under a shutdown's mark */
  const askUnderMark = (): boolean => commandQuit && urgentQuitReason(now()) === 'shutdown'
  /** the asking round ends: go on with the quit, or call it off (Stay) */
  const endRound = (round: number, goOn: boolean): void => {
    if (!state.asking || state.round !== round) return
    state.asking = false
    if (!goOn) {
      state.stayedAt = now()
      // a shutdown's mark holds on: the shutdown may still be going on, and its own quit is not to be held up
      if (urgentQuitReason(now()) !== 'shutdown') clearUrgentQuit()
      opts.log?.('[swyr] quit called off: a page asked to stay')
      try {
        opts.cancelled?.()
      } catch {
        /* nothing to undo */
      }
      return
    }
    state.cleared = true
    app.quit()
  }
  // an urgent quit while a question is on screen: it gets URGENT_ASK_MS, then the quit goes on whatever the answer
  urgentHook = () => {
    if (!state.asking) return
    state.underMark = false
    const round = state.round
    opts.log?.(`[swyr] urgent quit (${urgentWhy}) while pages are asked`)
    setTimer(() => {
      if (!state.asking || state.round !== round) return
      try {
        opts.abortAsk?.()
      } catch {
        /* the question is gone either way */
      }
      endRound(round, true)
    }, URGENT_ASK_MS)
  }
  const teardown = (requit: boolean): void => {
    if (state.tornDown) return
    state.tornDown = true
    let left = 0
    try {
      left = opts.teardown()
    } catch (err) {
      opts.log?.(`[swyr] quit teardown failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    // a window that vetoed its close cancelled the quit; with every window gone now, quit again
    if (requit && left > 0) app.quit()
  }
  const start = (e?: QuitEvent): void => {
    if (state.quitting) return
    // the pages are asked first: until they all agree nothing is quitting (a Stay leaves swyr exactly as it was)
    const ask = opts.ask
    if (ask && e && !state.cleared && ((urgent() && !askUnderMark()) || now() - state.stayedAt < STAY_REQUIT_MS)) {
      // an urgent quit, or one asked for again right after a Stay: the pages are not asked (again)
      opts.log?.(urgent() && !askUnderMark() ? `[swyr] urgent quit (${urgentWhy}): pages are not asked` : '[swyr] quit asked for again after Stay: going ahead')
      state.cleared = true
      state.underMark = false
    }
    if (ask && e && !state.cleared) {
      e.preventDefault()
      if (state.asking) return
      state.asking = true
      // a Stay counts in a round begun under the mark, until the system's own quit or a new mark comes
      state.underMark = askUnderMark()
      const round = ++state.round
      let verdict: Promise<boolean>
      try {
        verdict = Promise.resolve(ask())
      } catch (err) {
        verdict = Promise.reject(err)
      }
      void verdict
        .then(
          (v) => v !== false,
          (err: unknown) => {
            opts.log?.(`[swyr] asking pages before quitting failed: ${err instanceof Error ? err.message : String(err)}`)
            return true
          }
        )
        .then((goOn) => endRound(round, goOn || (urgent() && !state.underMark)))
      return
    }
    state.quitting = true
    quittingNow = true
    // the watchdog is armed first, so nothing below (or anything that hangs later) can keep the process alive
    setTimer(() => {
      try {
        opts.trace?.('watchdog fired')
      } catch {
        /* the exit goes ahead */
      }
      opts.log?.('[swyr] quit did not finish in time; exiting')
      // the bounded last work of the quit (no will-quit comes on this path); the exit follows whatever it does
      try {
        opts.forcedExit?.()
      } catch (err) {
        opts.log?.(`[swyr] quit cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      app.exit(0)
    }, ms)
    opts.trace?.(`watchdog armed for ${ms} ms`)
    try {
      opts.committed?.()
    } catch (err) {
      opts.log?.(`[swyr] quit start failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    // windows close normally first (beforeunload flushes, state saves); whatever is still around then is destroyed
    const closeWindows = (): void => void setTimer(() => teardown(true), grace)
    const prepare = opts.prepare
    if (!prepare || !e) return closeWindows()
    // the last-moment work runs first, with every page still there; then the quit goes on as usual
    e.preventDefault()
    let done = false
    const goOn = (): void => {
      if (done) return
      done = true
      closeWindows()
      app.quit()
      // a refused close stopped the quit for good: nothing in the grace period would close that window
      let refused: boolean
      try {
        refused = !state.tornDown && opts.refused?.() === true
      } catch {
        refused = false
      }
      if (refused) {
        opts.log?.('[swyr] a window refused to close at the quit; closing every window now')
        teardown(true)
      }
    }
    setTimer(goOn, opts.prepareMs ?? QUIT_PREPARE_MS)
    let work: Promise<unknown>
    try {
      work = Promise.resolve(prepare())
    } catch (err) {
      work = Promise.reject(err)
    }
    work.then(goOn, (err: unknown) => {
      opts.log?.(`[swyr] quit preparation failed: ${err instanceof Error ? err.message : String(err)}`)
      goOn()
    })
  }
  app.on('before-quit', start)
  app.on('will-quit', () => {
    start()
    teardown(false)
  })
  return {
    get quitting() {
      return state.quitting
    }
  }
}
