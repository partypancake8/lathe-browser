// Commands that wait on a page: a tab with no page in it (its address became a download, or nothing has loaded
// yet), a crashed page, or one that is asleep, loading, hung or held by a dialog never keeps a command from answering.
// The engine holds a script until the page can run it, so a script that changes the page carries a deadline and the
// page's address: run late, or in another page, it changes nothing.
import type { WebContents } from 'electron'
import { runAsGesture } from '../security/UserGesture'
import { hasShownPage } from '../views/spareMark'

/** extra time past a limit for an answer already on its way */
export const PAGE_GRACE_MS = 1000

/** the page can be asked: it is still there, not crashed, and a page has been loaded into it */
export function pageCanAnswer(wc: WebContents | null | undefined): wc is WebContents {
  return Boolean(wc) && !wc!.isDestroyed() && !wc!.isCrashed() && hasShownPage(wc!)
}

/** the work's answer, or `late` when it has not answered within limitMs; a rejection is passed on */
export async function withinLimit<T, L>(work: Promise<T>, limitMs: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined
  const out = new Promise<L>((resolve) => (timer = setTimeout(() => resolve(late), limitMs)))
  try {
    return await Promise.race([work, out])
  } finally {
    clearTimeout(timer)
  }
}

/** why a page did not answer: no page to ask, no answer in time (or the script found itself late), or an error */
export type PageMiss = 'no page' | 'late' | 'error'
export type PageAnswer<T> = { ok: true; value: T } | { ok: false; why: PageMiss; error?: unknown }

export interface RunInPageOptions {
  /** how long the command waits for the answer (the grace is added on top) */
  limitMs: number
  /**
   * the script changes the page: it runs only when it starts before its deadline and in the page it was meant for.
   * The deadline is limitMs from now, or startLimitMs for a script that may then take its time (it waits for a click)
   */
  changesPage?: boolean
  startLimitMs?: number
  /** run in this isolated world instead of the page's own */
  world?: number
  /** run as if from a user gesture */
  gesture?: boolean
}

const SKIPPED = '__swyr_page_script_skipped__'

/**
 * the script wrapped in the deadline and address check (code must be an expression). A script that takes its time
 * before it changes the page checks again right before it does: `if (swyrPageLate()) return swyrPageSkipped`
 */
export function guardedScript(code: string, deadline: number, href: string): string {
  const late = `() => Date.now() > ${JSON.stringify(deadline)} || location.href !== ${JSON.stringify(href)}`
  return `(() => { const swyrPageLate = ${late}; const swyrPageSkipped = ${JSON.stringify(SKIPPED)}; if (swyrPageLate()) return swyrPageSkipped; return (${code}) })()`
}

/** runs an expression in the page and answers within the limit, whatever state the page is in */
export async function runInPage<T = unknown>(wc: WebContents | null | undefined, code: string, opts: RunInPageOptions): Promise<PageAnswer<T>> {
  if (!pageCanAnswer(wc)) return { ok: false, why: 'no page' }
  const deadline = Date.now() + (opts.startLimitMs ?? opts.limitMs)
  const script = opts.changesPage ? guardedScript(code, deadline, wc.getURL()) : code
  const gesture = opts.gesture === true
  const LATE = Symbol('late')
  let run: Promise<unknown>
  try {
    run = gesture ? runAsGesture(wc, script, { world: opts.world }) : opts.world !== undefined ? wc.executeJavaScriptInIsolatedWorld(opts.world, [{ code: script }], false) : wc.executeJavaScript(script, false)
  } catch (error) {
    return { ok: false, why: 'error', error }
  }
  // the wait also ends when the tab goes to another page, its page crashes or the tab closes: the answer can no
  // longer come from the page that was asked, so nothing is held until the limit
  let leave: () => void = () => undefined
  const left = new Promise<typeof LATE>((resolve) => (leave = () => resolve(LATE)))
  const stopWatching = watchPageLeave(wc, leave)
  try {
    const value = await withinLimit(Promise.race([run, left]), opts.limitMs + PAGE_GRACE_MS, LATE)
    if (value === LATE || value === SKIPPED) return { ok: false, why: 'late' }
    return { ok: true, value: value as T }
  } catch (error) {
    return { ok: false, why: 'error', error }
  } finally {
    stopWatching()
  }
}

/**
 * one set of listeners per page for every wait on it (did-navigate, render-process-gone, destroyed): many waits at
 * once on one tab add no listeners of their own, and the set is removed when the last wait ends
 */
const leaveWatch = new WeakMap<WebContents, { waits: Set<() => void>; off: () => void }>()

function watchPageLeave(wc: WebContents, fn: () => void): () => void {
  let watch = leaveWatch.get(wc)
  if (!watch) {
    const waits = new Set<() => void>()
    const fire = (): void => {
      for (const f of [...waits]) f()
    }
    const gone = (): void => {
      fire()
      leaveWatch.delete(wc)
    }
    wc.on('did-navigate', fire)
    wc.on('render-process-gone', fire)
    wc.once('destroyed', gone)
    const off = (): void => {
      leaveWatch.delete(wc)
      if (wc.isDestroyed()) return
      wc.off('did-navigate', fire)
      wc.off('render-process-gone', fire)
      wc.off('destroyed', gone)
    }
    watch = { waits, off }
    leaveWatch.set(wc, watch)
  }
  const w = watch
  w.waits.add(fn)
  return () => {
    if (!w.waits.delete(fn) || w.waits.size) return
    if (leaveWatch.get(wc) === w) w.off()
  }
}

/** test runs: how many waits share the page's listener set (0 when it has none) */
export function pageLeaveWaits(wc: WebContents): number {
  return leaveWatch.get(wc)?.waits.size ?? 0
}
