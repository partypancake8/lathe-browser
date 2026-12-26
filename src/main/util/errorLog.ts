// A local error log: one JSON line per uncaught error, unhandled rejection or failed one-way IPC message in the main
// process, renderer or child process that went away, page that stopped answering, problem with an extension API gate,
// and console error of a built-in swyr:// page, and one a launch for each kind of reason why the ad blocker's lists
// were left to the main process, at most 120 lines a minute, in <logs>/errors.jsonl (rotated at 2 MB, one old file
// kept). It stays on this Mac: nothing is ever sent anywhere. Before a line is written, what looks like an address,
// host name, path in the home folder, email address or query string is replaced with a placeholder; web pages' console
// output is never read. An event of a private window's own page, sidebar or overlay (also one still there after its
// window closed) gives its kind, the time and the app's version and build, and a failed IPC message from one also the
// handler's name and the type of the error; an uncaught error or unhandled rejection in the main process outside of
// those is written with its scrubbed message and stack, also when it came up while a private window was used or closed.
import { app, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

declare const __SWYR_BUILD__: string | undefined

const MAX_BYTES = 2 * 1024 * 1024
const FILE = 'errors.jsonl'
const OLD = 'errors.1.jsonl'
/** at most this many lines a minute, so a page that logs in a loop cannot keep the disk busy */
const PER_MINUTE = 120
const MAX_TEXT = 4000

export type ErrorKind = 'main-uncaught' | 'main-rejection' | 'renderer-gone' | 'child-gone' | 'unresponsive' | 'renderer-console' | 'extension-gate' | 'adblock-fallback'

interface Extra {
  reason?: string
  exitCode?: number
  process?: string
}

// common top-level domains; a dotted name ending in one is taken for a host name (file names such as index.js are not)
const TLDS =
  'com|net|org|edu|gov|mil|int|io|dev|app|co|ai|me|tv|cc|biz|info|xyz|site|online|tech|cloud|page|test|example|local|localhost|internal|lan|home|corp|' +
  'uk|de|fr|jp|cn|ru|ca|au|nl|se|no|fi|dk|pl|ch|at|be|es|pt|br|mx|ar|kr|tw|hk|sg|nz|za|eu|us'
const HOST = new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS})\\b`, 'gi')

/** replace every address, host name, home folder path, email address and query string in a text */
export function scrub(text: string): string {
  const home = os.homedir()
  let out = String(text).slice(0, MAX_TEXT)
  out = out.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '<email>')
  out = out.replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s'"<>()[\]{}]*/gi, '<url>')
  out = out.replace(/\b(?:data|blob|mailto|javascript):[^\s'"<>()]*/gi, '<url>')
  if (home && home.length > 1) out = out.split(home).join('<home>')
  out = out.replace(/\/(?:Users|home)\/[^/\s'"):]+/g, '<home>')
  out = out.replace(/<home>[^\s'"():]*/g, '<home>/<path>')
  out = out.replace(/\?[^\s'"<>()]*=[^\s'"<>()]*/g, '<query>')
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
  out = out.replace(HOST, '<host>')
  return out
}

let enabled = false
let dir = ''
let windowStart = 0
let windowCount = 0

function logDir(): string {
  if (!dir) {
    const override = process.env.SWYR_TEST === '1' ? process.env.SWYR_ERROR_LOG_DIR : undefined
    dir = override ? path.resolve(override) : app.getPath('logs')
  }
  return dir
}

function write(line: Record<string, unknown>): void {
  const now = Date.now()
  if (now - windowStart > 60_000) {
    windowStart = now
    windowCount = 0
  }
  if (++windowCount > PER_MINUTE) return
  try {
    const d = logDir()
    fs.mkdirSync(d, { recursive: true })
    const file = path.join(d, FILE)
    const text = JSON.stringify(line) + '\n'
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      /* no file yet */
    }
    if (size > 0 && size + Buffer.byteLength(text) > MAX_BYTES) fs.renameSync(file, path.join(d, OLD))
    // written at once: the process may be about to end
    fs.appendFileSync(file, text, { mode: 0o600 })
  } catch {
    /* the log must never be a new source of errors */
  }
}

/** record one event; `priv` (a private window) keeps the kind and the time only */
export function recordError(kind: ErrorKind, err?: unknown, extra: Extra = {}, priv = false): void {
  if (!enabled) return
  const line: Record<string, unknown> = {
    time: new Date().toISOString(),
    version: app.getVersion(),
    build: typeof __SWYR_BUILD__ === 'string' ? __SWYR_BUILD__ : 'unknown',
    kind
  }
  if (priv) {
    line.private = true
    write(line)
    return
  }
  if (extra.reason !== undefined) line.reason = scrub(extra.reason)
  if (extra.exitCode !== undefined) line.exitCode = extra.exitCode
  if (extra.process !== undefined) line.process = scrub(extra.process)
  if (err !== undefined) {
    const e = err instanceof Error ? err : undefined
    line.name = scrub(e?.name ?? typeof err)
    line.message = scrub(e ? e.message : typeof err === 'string' ? err : safeString(err))
    if (e?.stack) line.stack = scrub(e.stack)
  }
  write(line)
}

/**
 * run one step of a clean-up whose later steps must run too. An error in it does not stop them: it is thrown again right
 * after the current event, so it is reported as any uncaught exception is (the log above, Electron's own handling)
 */
export function runStep(step: () => void): void {
  try {
    step()
  } catch (err) {
    process.nextTick(() => {
      throw err
    })
  }
}

/**
 * an IPC handler failed on a message from `wc`. A private window's page gives the handler's name and the kind of
 * error only (its message can hold an address or a title); any other sender is logged in full, as recordError does.
 */
export function recordIpcFailure(channel: string, err: unknown, wc: WebContents | null | undefined): void {
  const reason = `IPC handler for ${channel}`
  if (!isPrivateContents(wc)) return recordError('main-uncaught', err, { reason })
  if (!enabled) return
  write({
    time: new Date().toISOString(),
    version: app.getVersion(),
    build: typeof __SWYR_BUILD__ === 'string' ? __SWYR_BUILD__ : 'unknown',
    kind: 'main-uncaught',
    private: true,
    reason,
    name: errorKind(err)
  })
}

/** the kind of an error (TypeError, Error, string...), never its message */
export function errorKind(err: unknown): string {
  const kind = err instanceof Error ? err.constructor?.name || 'Error' : typeof err
  return /^[A-Za-z]{1,40}$/.test(kind) ? kind : 'Error'
}

/** a private window's contents (its session is in memory only); a page that cannot be read counts as private */
export function isPrivateContents(wc: WebContents | null | undefined): boolean {
  return Boolean(wc) && isPrivate(wc as WebContents)
}

function safeString(v: unknown): string {
  try {
    return typeof v === 'object' ? JSON.stringify(v) : String(v)
  } catch {
    return String(v)
  }
}

let privateView: (wc: WebContents) => boolean = () => false
/** how to tell a private window's own views (its sidebar and overlay), whose session is swyr's shared one */
export function setPrivateViews(fn: (wc: WebContents) => boolean): void {
  privateView = fn
}

/** a private window's contents: a page whose session is in memory only, or one of the window's own views */
function isPrivate(wc: WebContents): boolean {
  try {
    return !wc.session.isPersistent() || privateView(wc)
  } catch {
    return true
  }
}

function isBuiltIn(wc: WebContents): boolean {
  try {
    return wc.getURL().startsWith('swyr:')
  } catch {
    return false
  }
}

/**
 * Hooks the log in, once, before the app is ready. Off in test runs (SWYR_TEST=1) unless SWYR_ERROR_LOG=1, and
 * SWYR_ERROR_LOG_DIR then names its folder. It only watches: an uncaught exception goes on exactly as before.
 */
export function installErrorLog(): void {
  const test = process.env.SWYR_TEST === '1'
  if (enabled || (test && process.env.SWYR_ERROR_LOG !== '1')) return
  enabled = true
  // the monitor event sees every uncaught exception (and every unhandled rejection that ends as one) without
  // handling it, so Electron and Node do what they did before
  process.on('uncaughtExceptionMonitor', (err, origin) => recordError(origin === 'unhandledRejection' ? 'main-rejection' : 'main-uncaught', err))
  // Electron's main process only warns about an unhandled rejection and goes on; a listener stops Node's own warning,
  // so it is printed here, as before
  process.on('unhandledRejection', (reason) => {
    recordError('main-rejection', reason)
    console.error('[swyr] unhandled promise rejection:', reason)
  })
  app.on('render-process-gone', (_e, wc, details) => recordError('renderer-gone', undefined, { reason: details.reason, exitCode: details.exitCode }, isPrivate(wc)))
  app.on('child-process-gone', (_e, details) =>
    recordError('child-gone', undefined, { reason: details.reason, exitCode: details.exitCode, process: details.serviceName || details.type })
  )
  app.on('web-contents-created', (_e, wc) => {
    wc.on('unresponsive', () => recordError('unresponsive', undefined, {}, isPrivate(wc)))
    // console errors of built-in pages only; a web page's console output is never read
    wc.on('console-message', (event: unknown, level?: unknown, message?: unknown) => {
      if (!isBuiltIn(wc)) return
      const ev = event as { level?: unknown; message?: unknown }
      const lvl = typeof ev?.level === 'string' ? ev.level : level === 3 ? 'error' : ''
      if (lvl !== 'error') return
      const text = typeof ev?.message === 'string' ? ev.message : String(message ?? '')
      const err = new Error(text)
      err.name = 'console.error'
      err.stack = undefined
      recordError('renderer-console', err, {}, isPrivate(wc))
    })
  })
  if (test) {
    ;(globalThis as Record<string, unknown>).__swyrErrorLog = {
      scrub,
      /** fill the log past 2 MB, write one line and report whether it rotated */
      rotateCheck: () => {
        const file = path.join(logDir(), FILE)
        fs.appendFileSync(file, JSON.stringify({ kind: 'filler', pad: 'x'.repeat(MAX_BYTES) }) + '\n')
        windowCount = 0
        recordError('main-uncaught', new Error('after the fill'))
        return { old: fs.existsSync(path.join(logDir(), OLD)), size: fs.statSync(file).size }
      }
    }
  }
}
