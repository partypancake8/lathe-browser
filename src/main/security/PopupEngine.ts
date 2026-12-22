// The window a page asks for, as the engine delivers it, and the engine's own answer to "did a person just act in the
// frame that asked for it?".
//
// Electron (45) hands the window.open handler no frame and no activation; the handler only says whether the request
// may go on at all (TabViews). The engine then makes the new contents and delivers them in Electron's own
// '-add-new-contents' step, together with its answer for the frame that asked: that frame's transient user activation
// (set only by real input the browser routed to it or to a frame inside it, kept 5 seconds, used up by the first
// window or other use). For a window with an opener it is the opening frame's own state in the engine; for one
// without (noopener, noreferrer) it is the browser's record of the activation the request used up. No page script
// can set that state, hand it to a frame next door, or keep it past its time; a frame that cannot run script, or is
// gone, has none.
//
// The step often comes in the same task as the handler's call, but nothing here counts on that, nor on the order in
// which requests from several frames are made or delivered: each delivery is judged on its own, only from what the
// engine delivers with it (these contents and its answer for them), and kept only when the judge keeps it. Everything
// else is destroyed in the step itself, before the page holding it can use or load it. Electron's own listener for
// the step, which makes a window from whatever the latest handler call for the tab left behind, never runs for a tab.
import { app, type WebContents } from 'electron'
import { testMode } from '../test/NoFocus'

/** what the engine delivered with one new contents */
export interface Delivery {
  guest: WebContents
  url: string
  disposition: string
  /** the engine's answer: the asking frame has transient user activation (anything but a plain true is no) */
  activated: boolean
  /** who asked, as its referrer (for the rate limit only: never for a decision to open) */
  referrer: string
}

/** a tab's judge: true when it kept the contents (made them a tab); false: they are destroyed now */
export type Judge = (d: Delivery) => boolean

/** windows the engine delivered for tabs since start (test runs read it: __swyrPopupsDelivered) */
let delivered = 0
if (testMode()) (globalThis as { __swyrPopupsDelivered?: () => number }).__swyrPopupsDelivered = () => delivered

const judges = new WeakMap<WebContents, Judge>()
const watched = new WeakSet<WebContents>()

interface StepEvent {
  preventDefault: () => void
}

/**
 * Whether a browser-level debugging client may be attached (only with a remote debugging switch, which swyr never
 * sets itself; test runs do). Such a client can make the engine hold the opening page at each new window until it
 * resumes the window, and a window destroyed in the step is never resumed: the opening page would hang. Then a
 * refused window with an opener is kept inert instead, for at most HOLD_MS, at most HOLD_MAX at a time.
 */
const debuggable = (): boolean => app.commandLine.hasSwitch('remote-debugging-port') || app.commandLine.hasSwitch('remote-debugging-pipe')
const HOLD_MS = 1000
const HOLD_MAX = 8
let holding = 0

/** destroy contents the engine just delivered, in its own step (it destroys them when the step is prevented) */
function destroyNow(event: StepEvent, guest: WebContents | null): void {
  if (!guest || holding >= HOLD_MAX || !debuggable() || !hasOpener(guest) || !holdInert(guest)) event.preventDefault()
}

function hasOpener(guest: WebContents): boolean {
  try {
    return Boolean(guest.opener)
  } catch {
    return false
  }
}

/**
 * keep refused contents that load nothing, ask nothing, sound nothing, until the engine starts them or HOLD_MS; false
 * (and nothing held) when any step of that fails: the caller then destroys them in the step at once
 */
function holdInert(guest: WebContents): boolean {
  holding++
  let done = false
  let timer: NodeJS.Timeout | undefined
  const end = (): void => {
    if (done) return
    done = true
    holding--
    clearTimeout(timer)
    destroyContents(guest)
  }
  try {
    const stop = (e: { preventDefault: () => void }): void => e.preventDefault()
    guest.on('will-navigate', stop)
    guest.on('will-frame-navigate', stop)
    guest.on('will-redirect', stop)
    guest.setWindowOpenHandler(() => ({ action: 'deny' }))
    const ee = guest as unknown as NodeJS.EventEmitter
    ee.removeAllListeners('-run-dialog')
    ee.on('-run-dialog', (_info: unknown, callback: (ok: boolean, text: string) => void) => callback(false, ''))
    ee.removeAllListeners('-add-new-contents')
    ee.on('-add-new-contents', (e: StepEvent) => e.preventDefault())
    guest.setAudioMuted(true)
    timer = setTimeout(end, HOLD_MS)
    guest.once('did-start-navigation', () => setImmediate(end))
    guest.once('destroyed', end)
    return true
  } catch {
    // undecided contents are never left behind: the step destroys them (and end() lets the count go)
    done = true
    holding--
    clearTimeout(timer)
    return false
  }
}

function destroyContents(guest: WebContents): void {
  try {
    if (!guest.isDestroyed()) (guest as unknown as { destroy: () => void }).destroy()
  } catch {
    /* gone already */
  }
}

/** judge every window the engine delivers for this tab (idempotent; the judge is replaced when the tab is rewired) */
export function watchEngineActivation(wc: WebContents, judge: Judge): void {
  judges.set(wc, judge)
  if (watched.has(wc)) return
  watched.add(wc)
  const ee = wc as unknown as NodeJS.EventEmitter
  for (const l of ee.listeners('-add-new-contents')) ee.removeListener('-add-new-contents', l as (...a: unknown[]) => void)
  ee.on('-add-new-contents', (event: StepEvent, guest: unknown, disposition: unknown, userGesture: unknown, _x: unknown, _y: unknown, _w: unknown, _h: unknown, url: unknown, _name: unknown, referrer: unknown) => {
    const g = guest && typeof (guest as WebContents).isDestroyed === 'function' ? (guest as WebContents) : null
    delivered++
    let kept = false
    try {
      if (g && !g.isDestroyed()) {
        const ref = referrer && typeof referrer === 'object' ? (referrer as { url?: unknown }).url : undefined
        const judgeOf = judges.get(wc)
        kept = Boolean(
          judgeOf?.({ guest: g, url: typeof url === 'string' ? url : '', disposition: typeof disposition === 'string' ? disposition : '', activated: userGesture === true, referrer: typeof ref === 'string' ? ref : '' })
        )
      }
    } catch {
      kept = false
    }
    if (!kept) destroyNow(event, g)
  })
  if (testMode()) delayForTests(wc)
}

/**
 * test runs only (SWYR_TEST=1 and SWYR_TEST_POPUP_DELAY_MS): deliver the engine's step to the listeners that many ms
 * late, as an engine that delivered it after other requests and timers would. Meanwhile the new contents load nothing
 * (as the engine holds a new window's loads until it is delivered); a late step's "prevent" destroys them.
 */
function delayForTests(wc: WebContents): void {
  const ms = Number(process.env.SWYR_TEST_POPUP_DELAY_MS)
  if (!Number.isFinite(ms) || ms <= 0) return
  const ee = wc as unknown as { emit: (name: string, ...a: unknown[]) => boolean }
  const emit = ee.emit.bind(wc)
  ee.emit = (name: string, ...a: unknown[]): boolean => {
    if (name !== '-add-new-contents') return emit(name, ...a)
    const guest = a[1] as WebContents
    let held: string | null = null
    const hold = (e: { preventDefault: () => void; url: string; isMainFrame?: boolean }): void => {
      e.preventDefault()
      if (e.isMainFrame !== false) held = e.url
    }
    guest.on('will-navigate', hold)
    guest.on('will-frame-navigate', hold)
    setTimeout(() => {
      guest.removeListener('will-navigate', hold)
      guest.removeListener('will-frame-navigate', hold)
      if (guest.isDestroyed()) return
      let refused = false
      const late = { defaultPrevented: false, preventDefault: () => ((refused = true), destroyContents(guest)) }
      emit(name, late, ...a.slice(1))
      // kept: the load it asked for while held goes on now
      if (!refused && held && !guest.isDestroyed()) void guest.loadURL(held).catch(() => undefined)
    }, ms)
    return false
  }
}

/** per tab and asking site: how many windows the engine refused lately, and when the limit was reached or lifted */
interface Refusals {
  /** the latest refusals (at most REFUSE_LIMIT + 2 are kept: past the limit more say nothing) */
  times: number[]
  /** when REFUSE_LIMIT was reached (null: not limited) */
  limitedAt: number | null
  /** when real input last lifted the limit */
  liftedAt: number
}
/**
 * The limit on refused windows. A site of a tab that had REFUSE_LIMIT windows refused within REFUSE_WINDOW_MS has its
 * requests refused in the handler, with no contents made, until real input that activates (a mouse button or touch
 * coming up, Enter going down, Space coming up, in UserGesture) lifts it, at most once per REFUSE_LIFT_MS. Besides,
 * each input that can make a page ask for a window (those, and a button or Enter or Space going the other way) lets
 * LIMITER_PASSES (3) requests through within 250 ms, the first that come, from whichever frame.
 * Worst case, a frame that asks without a pause while the person clicks or types as fast as anyone can gets windows
 * made for it (each destroyed at once) at most: REFUSE_LIMIT per lift (one a second), plus 3 per such input, plus
 * REFUSE_LIMIT per REFUSE_WINDOW_MS. A click is two such inputs (the button going down and coming up), and so is a
 * press of Enter or Space, in typed text too: about 20 + 3 x 30 + 2 = 112 a second at 15 clicks a second, and about
 * 20 + 3 x 14 + 2 = 64 a second at 7 presses of Space or Enter a second. Other keys, and the repeats of a held key,
 * neither lift the limit nor give passes: 2 a second (20 in 10 s). Without any limit it was about 650 a second.
 */
export const REFUSE_LIMIT = 20
export const REFUSE_WINDOW_MS = 10_000
export const REFUSE_LIFT_MS = 1000
/** asking sites kept per tab (the oldest go first) */
const REFUSE_SITES = 64
const refusals = new WeakMap<WebContents, Map<string, Refusals>>()

/** note a window the engine refused (made and destroyed) for the site at referrer */
export function noteRefused(wc: WebContents, referrer: string): void {
  let m = refusals.get(wc)
  if (!m) refusals.set(wc, (m = new Map()))
  const now = Date.now()
  // sites that asked nothing for REFUSE_WINDOW_MS go; past REFUSE_SITES, the ones that asked longest ago
  for (const [k, r] of m) if (now - (r.times[r.times.length - 1] ?? 0) >= REFUSE_WINDOW_MS) m.delete(k)
  const key = siteKey(referrer)
  const r = m.get(key) ?? { times: [], limitedAt: null, liftedAt: 0 }
  m.delete(key)
  r.times = r.times.filter((t) => now - t < REFUSE_WINDOW_MS)
  r.times.push(now)
  if (r.times.length > REFUSE_LIMIT + 2) r.times.splice(0, r.times.length - (REFUSE_LIMIT + 2))
  if (r.times.length >= REFUSE_LIMIT && r.limitedAt === null) r.limitedAt = now
  m.set(key, r)
  while (m.size > REFUSE_SITES) m.delete(m.keys().next().value as string)
}

/**
 * whether a request from the site at referrer is refused in the handler itself, without any contents made (see
 * REFUSE_LIMIT): activatedAt is the page's last input that activates; takePass uses up the pass its last input gave.
 * Keyed by the asking frame's referrer origin, which a frame can hide but never set to another site's: a frame that
 * loops never stops another frame's window, and one that hides its referrer is put with the others that hide theirs
 * (the person's no-referrer links among them: those get through on the lift their own click or key brings, or on its
 * passes, unless a frame took all of them first and the limit was lifted less than a second before).
 */
export function refusedForNow(wc: WebContents, referrer: string, activatedAt: number, takePass: () => boolean): boolean {
  const r = refusals.get(wc)?.get(siteKey(referrer))
  if (!r || r.limitedAt === null) return false
  const now = Date.now()
  if (activatedAt > Math.max(r.limitedAt, r.liftedAt) && now - r.liftedAt >= REFUSE_LIFT_MS) {
    r.limitedAt = null
    r.times = []
    r.liftedAt = now
    return false
  }
  return !takePass()
}

function siteKey(referrer: string): string {
  try {
    const o = new URL(referrer).origin
    return o && o !== 'null' ? o : ''
  } catch {
    return ''
  }
}

