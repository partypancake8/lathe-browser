// The last work of a quit that must not be lost or left behind: history's last writes, the hidden files of downloads
// that will never finish, Save Page As stage folders, native hosts still running. It runs at will-quit, and also when
// the quit watchdog ends a quit that did not finish (app.exit emits no will-quit): each module registers its step here
// once, and both paths run the same steps. Nothing here imports the app framework, so it is unit-tested with
// stand-ins.

/** the most the steps may take together when the quit watchdog ends the process: it exists to end a stuck quit */
export const FORCED_CLEANUP_MS = 500

export interface QuitCleanupStep {
  name: string
  /** forced: true when the watchdog ends the process (the exit follows at once) */
  run: (forced: boolean) => void
  /** also runs when the watchdog ends the process (false: only at a normal quit's will-quit) */
  forced: boolean
}

const steps: QuitCleanupStep[] = []

/**
 * a step to run when swyr quits, synchronous and quick (it may run again at a later will-quit, so it must be safe to
 * repeat). forced: false for work that is unsafe on a quit the watchdog ends.
 */
export function onQuitCleanup(name: string, run: (forced: boolean) => void, { forced = true }: { forced?: boolean } = {}): void {
  steps.push({ name, run, forced })
}

export interface QuitCleanupOptions {
  /** the watchdog ends the process: only the forced steps run, within capMs */
  forced: boolean
  /** the steps (the registered ones when omitted) */
  steps?: readonly QuitCleanupStep[]
  /** past this long no further step starts (forced runs: FORCED_CLEANUP_MS when omitted) */
  capMs?: number
  now?: () => number
  log?: (msg: string) => void
}

/**
 * runs the steps in the order they were registered, each on its own: a step that throws is logged and the next one
 * runs. A forced run stops starting steps once capMs has passed. Never throws; returns the names of the steps that
 * ran to the end.
 */
export function runQuitCleanup(opts: QuitCleanupOptions): string[] {
  const list = opts.steps ?? steps
  const now = opts.now ?? Date.now
  const cap = opts.capMs ?? (opts.forced ? FORCED_CLEANUP_MS : Infinity)
  const t0 = now()
  const done: string[] = []
  for (const step of [...list]) {
    if (opts.forced && !step.forced) continue
    if (now() - t0 > cap) {
      opts.log?.(`[swyr] quit cleanup out of time: ${step.name} and later steps skipped`)
      break
    }
    try {
      step.run(opts.forced)
      done.push(step.name)
    } catch (err) {
      try {
        opts.log?.(`[swyr] quit cleanup step ${step.name} failed: ${err instanceof Error ? err.message : String(err)}`)
      } catch {
        /* nothing more to do */
      }
    }
  }
  return done
}
