// Chrome native messaging (chrome.runtime.sendNativeMessage / connectNative) for extensions, replacing the partial
// handlers in electron-chrome-extensions: Chrome's host manifest lookup and validation, length-prefixed framing that
// buffers partial reads, Chrome's size limits, and Chrome's error strings. Errors travel back to the extension as
// { [NATIVE_ERROR_KEY]: message } (the library's preload swallows thrown errors); the swyr extension preload turns that
// into chrome.runtime.lastError or a rejected promise.
import { app, type Session } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { callerIs, hasPermission, swyrCallbacks, type ApiEvent as CallerEvent } from './api/common'
import { letWorkerRest, workerNumber } from './ExtensionPageIdentity'
import { afterWork, beginWork } from './workerWork'
import { onQuitCleanup } from '../util/QuitCleanup'

export const NATIVE_ERROR_KEY = '__swyrNativeError'
export const NATIVE_DISCONNECT_KEY = '__swyrNativeDisconnect'

/** Chrome's own lastError texts */
export const NativeErrors = {
  notFound: 'Specified native messaging host not found.',
  forbidden: 'Access to the specified native messaging host is forbidden.',
  invalidName: 'Invalid native messaging host name specified.',
  failedToStart: 'Failed to start native messaging host.',
  exited: 'Native host has exited.',
  comm: 'Error when communicating with the native messaging host.',
  noAnswer: 'Native host did not answer in time.'
} as const

/** largest message a host may send (Chrome: 1 MB) and the largest we send to it (Chrome: 64 MB) */
export const MAX_FROM_HOST = 1024 * 1024
export const MAX_TO_HOST = 64 * 1024 * 1024
/** the most written to a host that it has not read yet: past it the connection ends instead of buffering more */
const MAX_PENDING_TO_HOST = MAX_TO_HOST
/** after its input closes, a host gets this long to exit before SIGTERM, then this long more before SIGKILL */
const STOP_TERM_MS = 2000
const STOP_KILL_MS = 3000
/**
 * a host that exited (or closed its input) can have written more than swyr has read yet: its output is read to the
 * end, or until nothing came for DRAIN_QUIET_MS (a process it left behind can hold the output open), DRAIN_MAX_MS at
 * the most
 */
const DRAIN_QUIET_MS = 2000
const DRAIN_MAX_MS = 10_000
/** how long a worker whose port's host went away has to connect again before it may go idle (letWorkerRest) */
const RECONNECT_MS = 3000
/** past the time limit, a host part way through its answer goes on while more of it comes at least this often */
const ANSWER_STEP_MS = 5000

/**
 * the environment a host starts with: only these variables of swyr's own (Chrome documents no native messaging
 * variables on macOS or Linux; the caller's origin is the host's first argument). Nothing else of swyr's environment
 * (tokens, test switches, the variables of whatever started swyr) reaches a host.
 */
export const HOST_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR'] as const

export function hostEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of HOST_ENV_KEYS) if (typeof env[k] === 'string') out[k] = env[k] as string
  return out
}

/** a signal to every process of a host's group (the group id is the pid of the host swyr started); never by name */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    /* the group is gone */
  }
}

/** the process groups of hosts swyr started that may still have processes: each ends at quit at the latest */
const liveGroups = new Set<number>()
const liveHosts = new Set<NativeHost>()
let quitWired = false

/** how long a quit the watchdog ends waits after SIGTERM for the hosts' groups to end, before the exit's SIGKILL */
export const HOST_TERM_WAIT_MS = 200

/** whether any process of the group is still there (a host that exited but is not reaped yet counts) */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

/** a synchronous wait of ms (the forced exit gives nothing back to the event loop) */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * every host ends with swyr: at will-quit (or as the quit watchdog ends the process) each is closed and its group
 * asked to stop (SIGTERM), and as the process exits every group still listed is stopped (SIGKILL). The watchdog's exit
 * comes right after its SIGTERM, so there the hosts get up to HOST_TERM_WAIT_MS to end on their own first.
 */
function endHostsAtQuit(): void {
  if (quitWired) return
  quitWired = true
  // at the quit, also one the quit watchdog ends
  onQuitCleanup('native hosts', (forced) => {
    for (const h of [...liveHosts]) {
      try {
        h.close()
      } catch {
        /* its group is still signalled below */
      }
    }
    for (const pid of liveGroups) signalGroup(pid, 'SIGTERM')
    if (!forced) return
    const until = Date.now() + HOST_TERM_WAIT_MS
    while (Date.now() < until && [...liveGroups].some(groupAlive)) pause(10)
  })
  process.once('exit', () => {
    for (const pid of liveGroups) signalGroup(pid, 'SIGKILL')
    liveGroups.clear()
  })
}

/** how long sendNativeMessage waits for the answer (test runs may shorten it) */
function replyTimeoutMs(): number {
  const n = process.env.SWYR_TEST === '1' ? Number(process.env.SWYR_NATIVE_REPLY_TIMEOUT_MS) : NaN
  return Number.isFinite(n) && n > 0 ? n : 5 * 60_000
}

export interface HostManifest {
  name: string
  description?: string
  path: string
  type: 'stdio'
  allowed_origins: string[]
  /** the manifest file it came from */
  file: string
}

export type Lookup = { ok: true; manifest: HostManifest } | { ok: false; error: string }

const NAME_RE = /^([a-z0-9_]+\.)*[a-z0-9_]+$/

/**
 * host manifest directories, in lookup order: swyr's own (<userData>/NativeMessagingHosts) first, then Chrome's and
 * Chromium's. Nothing else is honoured: a host is never looked up in a path a page or extension supplies, and the
 * SWYR_NATIVE_HOST_DIRS override works only in headless test runs.
 */
export function hostDirs(): string[] {
  const override = process.env.SWYR_TEST === '1' ? process.env.SWYR_NATIVE_HOST_DIRS : undefined
  if (override !== undefined) return override.split(path.delimiter).filter((d) => path.isAbsolute(d))
  const home = os.homedir()
  const own = path.join(app.getPath('userData'), 'NativeMessagingHosts')
  if (process.platform === 'darwin') {
    const lib = path.join(home, 'Library', 'Application Support')
    return [
      own,
      path.join(lib, 'Google', 'Chrome', 'NativeMessagingHosts'),
      '/Library/Google/Chrome/NativeMessagingHosts',
      path.join(lib, 'Chromium', 'NativeMessagingHosts'),
      '/Library/Application Support/Chromium/NativeMessagingHosts'
    ]
  }
  return [
    own,
    path.join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
    '/etc/opt/chrome/native-messaging-hosts',
    path.join(home, '.config', 'chromium', 'NativeMessagingHosts'),
    '/etc/chromium/native-messaging-hosts'
  ]
}

/** finds and validates the host manifest for `name` as seen by `origin` (chrome-extension://<id>/) */
export function findHost(name: string, origin: string, dirs = hostDirs()): Lookup {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return { ok: false, error: NativeErrors.invalidName }
  let forbidden = false
  for (const dir of dirs) {
    const file = path.join(dir, `${name}.json`)
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const m = raw as Partial<HostManifest>
    if (!m || m.name !== name || m.type !== 'stdio' || typeof m.path !== 'string' || !m.path) continue
    // as in Chrome on macOS and Linux, the host's path must be absolute (a relative one is not looked up anywhere)
    if (process.platform !== 'win32' && !path.isAbsolute(m.path)) continue
    // a Mozilla manifest lists allowed_extensions instead of origins: it cannot grant a Chrome origin
    if (!Array.isArray(m.allowed_origins) || !m.allowed_origins.includes(origin)) {
      forbidden = true
      continue
    }
    const exe = path.isAbsolute(m.path) ? m.path : path.resolve(dir, m.path)
    return { ok: true, manifest: { name, description: m.description, path: exe, type: 'stdio', allowed_origins: m.allowed_origins, file } }
  }
  return { ok: false, error: forbidden ? NativeErrors.forbidden : NativeErrors.notFound }
}

/** 4-byte little-endian length then UTF-8 JSON */
export function encodeFrame(message: unknown): Buffer {
  const json = JSON.stringify(message)
  if (json === undefined) throw new Error(NativeErrors.comm)
  const body = Buffer.from(json, 'utf8')
  if (body.length > MAX_TO_HOST) throw new Error(NativeErrors.comm)
  const head = Buffer.alloc(4)
  head.writeUInt32LE(body.length, 0)
  return Buffer.concat([head, body])
}

/** splits a growing stdout buffer into messages; throws on an oversized or malformed frame */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0)
  /** a message has begun and is not complete yet */
  get partial(): boolean {
    return this.buf.length > 0
  }
  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: unknown[] = []
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0)
      if (len > MAX_FROM_HOST) throw new Error(NativeErrors.comm)
      if (this.buf.length < 4 + len) break
      const body = this.buf.subarray(4, 4 + len).toString('utf8')
      this.buf = this.buf.subarray(4 + len)
      out.push(JSON.parse(body))
    }
    return out
  }
}

export interface HostEvents {
  message(msg: unknown): void
  /** called once; error is a Chrome lastError text, or undefined for a clean close by the extension */
  closed(error: string | undefined): void
}

/** one running native host process */
export class NativeHost {
  private proc: ChildProcess | null = null
  private readonly reader = new FrameReader()
  private done = false
  /** set while the output of a host that exited or closed its input is read to its end */
  private drain: NodeJS.Timeout | null = null
  /** how often the host's output was read so far, and whether it came to its end */
  private reads = 0
  private outputEnded = false

  constructor(
    readonly manifest: HostManifest,
    readonly origin: string,
    private readonly events: HostEvents
  ) {}

  start(): void {
    // closed before it started (its caller went away): nothing is started
    if (this.done) return
    let proc: ChildProcess
    try {
      fs.accessSync(this.manifest.path, fs.constants.X_OK)
      // Chrome passes the caller origin as the first argument and runs the host from its own directory; the host runs
      // with a small environment, in a process group of its own (detached), so everything it starts ends with it
      proc = spawn(this.manifest.path, [this.origin], { cwd: path.dirname(this.manifest.path), stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true, env: hostEnv() })
    } catch {
      return this.finish(NativeErrors.failedToStart)
    }
    this.proc = proc
    if (typeof proc.pid === 'number') liveGroups.add(proc.pid)
    liveHosts.add(this)
    proc.on('error', () => this.finish(NativeErrors.failedToStart))
    // its exit, or a write it no longer reads, can be seen before its last output is
    proc.on('exit', () => this.finishAfterOutput())
    proc.stdin?.on('error', () => this.finishAfterOutput())
    proc.stdout?.on('close', () => {
      this.outputEnded = true
      if (this.drain) this.finish(NativeErrors.exited)
    })
    proc.stderr?.on('data', (d: Buffer) => {
      if (process.env.SWYR_NATIVE_DEBUG) console.warn(`[swyr] native host ${this.manifest.name}:`, d.toString().trimEnd())
    })
    if (process.env.SWYR_NATIVE_DEBUG) console.warn(`[swyr] native host ${this.manifest.name} started for ${this.origin}`)
    proc.stdout?.on('data', (chunk: Buffer) => {
      this.reads++
      let msgs: unknown[]
      try {
        msgs = this.reader.push(chunk)
      } catch {
        return this.finish(NativeErrors.comm)
      }
      if (process.env.SWYR_NATIVE_DEBUG && msgs.length) console.warn(`[swyr] native host ${this.manifest.name} sent ${msgs.length} message(s)`)
      for (const m of msgs) if (!this.done) this.events.message(m)
    })
  }

  post(message: unknown): void {
    if (this.done || !this.proc?.stdin) return
    let frame: Buffer
    try {
      frame = encodeFrame(message)
    } catch {
      return this.finish(NativeErrors.comm)
    }
    // a host that does not read its input cannot make swyr hold more than MAX_PENDING_TO_HOST for it
    const pending = this.proc.stdin.writableLength
    if (pending > 0 && pending + frame.length > MAX_PENDING_TO_HOST) return this.finish(NativeErrors.comm)
    this.proc.stdin.write(frame)
  }

  /** the host is part way through a message; reads tells whether more of it came since */
  progress(): { partial: boolean; reads: number } {
    return { partial: !this.done && this.reader.partial, reads: this.reads }
  }

  /** the host is done or no longer listens: what it wrote is still delivered, then the connection ends */
  private finishAfterOutput(): void {
    if (this.done || this.drain) return
    if (this.outputEnded) return this.finish(NativeErrors.exited)
    const until = Date.now() + DRAIN_MAX_MS
    const wait = (seen: number): void => {
      this.drain = setTimeout(() => {
        // output that is there already is read before the timer's word counts (swyr may have been busy meanwhile)
        setImmediate(() => {
          if (this.done) return
          if (this.reads !== seen && Date.now() < until) wait(this.reads)
          else this.finish(NativeErrors.exited)
        })
      }, DRAIN_QUIET_MS)
    }
    wait(this.reads)
  }

  /** the extension closed the connection: close stdin, then make sure the process goes away */
  close(): void {
    this.finish(undefined)
  }

  get closed(): boolean {
    return this.done
  }

  private finish(error: string | undefined): void {
    if (this.done) return
    if (process.env.SWYR_NATIVE_DEBUG) console.warn(`[swyr] native host ${this.manifest.name} closed: ${error ?? 'by the extension'}`)
    this.done = true
    if (this.drain) clearTimeout(this.drain)
    liveHosts.delete(this)
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        proc.stdin?.end()
      } catch {
        /* already closed */
      }
      // the host's whole process group (by the group id of the pid swyr started): asked to stop STOP_TERM_MS after its
      // input closed (at once when the host itself has exited), then stopped. What the host started ends with it.
      const pid = proc.pid
      if (typeof pid === 'number') {
        const running = proc.exitCode === null && proc.signalCode === null
        const wait = running ? STOP_TERM_MS : 0
        setTimeout(() => signalGroup(pid, 'SIGTERM'), wait).unref()
        setTimeout(() => {
          signalGroup(pid, 'SIGKILL')
          liveGroups.delete(pid)
        }, wait + STOP_KILL_MS).unref()
      }
    }
    this.events.closed(error)
  }
}

/** what a library api handler receives as the caller: a frame's webContents, or a service worker */
interface Sender {
  send(channel: string, ...args: unknown[]): void
  ipc: { on(channel: string, fn: (...args: unknown[]) => void): unknown; off(channel: string, fn: (...args: unknown[]) => void): unknown }
  isDestroyed?: () => boolean
  on?: (event: string, fn: (...args: unknown[]) => void) => unknown
  off?: (event: string, fn: (...args: unknown[]) => void) => unknown
  id?: number
  versionId?: number
  getURL?: () => string
  scope?: string
}
interface ApiEvent {
  type?: 'frame' | 'service-worker'
  sender: Sender
  extension: Electron.Extension
}
interface Router {
  handle(name: string, cb: (event: ApiEvent, ...args: unknown[]) => unknown, opts?: { permission?: string }): void
  /** the profile session the router serves */
  session?: Session
}

const errorReply = (message: string): Record<string, string> => ({ [NATIVE_ERROR_KEY]: message })

/** the context a call came from: one page (its webContents) or one service worker version */
function contextKey(event: ApiEvent): string {
  const s = event.sender
  return event.type === 'service-worker' ? `sw:${String(s.versionId)}:${String(s.scope)}` : `wc:${String(s.id)}`
}

/** null when the caller may use native messaging: it is the extension it names, and that extension holds the permission */
function refusal(event: ApiEvent): string | null {
  if (!callerIs(event as unknown as CallerEvent)) return 'Native messaging was called from outside its extension.'
  if (!hasPermission(event.extension, 'nativeMessaging')) return NativeErrors.forbidden
  return null
}

/**
 * calls `end` once the calling context goes away: its page navigates to another document, closes or crashes, its
 * service worker stops, or its extension unloads. Returns the function that stops watching.
 */
function whenContextEnds(ses: Session | undefined, event: ApiEvent, end: () => void): () => void {
  const s = event.sender
  const extId = event.extension.id
  const offs: Array<() => void> = []
  let ended = false
  const fire = (): void => {
    if (ended) return
    ended = true
    for (const off of offs) off()
    end()
  }
  const listen = (target: { on?: Sender['on']; off?: Sender['off'] } | undefined, name: string, fn: (...a: unknown[]) => void): void => {
    if (!target?.on) return
    target.on(name, fn)
    offs.push(() => target.off?.(name, fn))
  }
  if (event.type === 'service-worker') {
    const versionId = s.versionId
    listen(ses?.serviceWorkers as unknown as Sender | undefined, 'running-status-changed', (...a) => {
      const d = a[0] as { versionId?: number; runningStatus?: string } | undefined
      if (d && d.versionId === versionId && (d.runningStatus === 'stopping' || d.runningStatus === 'stopped')) fire()
    })
  } else {
    listen(s, 'destroyed', fire)
    listen(s, 'render-process-gone', fire)
    // a new document in the page: the one that opened the port is gone (same-document navigations keep it)
    listen(s, 'did-navigate', fire)
  }
  listen(ses?.extensions as unknown as Sender | undefined, 'extension-unloaded', (...a) => {
    if ((a[1] as Electron.Extension | undefined)?.id === extId) fire()
  })
  if (s.isDestroyed?.()) fire()
  return () => {
    ended = true
    for (const off of offs) off()
  }
}

/** registers swyr's runtime.sendNativeMessage / connectNative / disconnectNative on an extensions router */
export function installNativeMessaging(router: Router): void {
  const ses = router.session
  endHostsAtQuit()
  /** these are swyr's own and check their caller themselves (refusal): the gates let them replace the library's */
  const handle: Router['handle'] = (name, cb, opts) => {
    swyrCallbacks.add(cb)
    router.handle(name, cb, opts)
  }
  /** open ports: connection id -> the host and the context that opened it */
  const ports = new Map<string, { host: NativeHost; owner: string; extensionId: string }>()
  /** extension id -> when its worker is let go, one at a time */
  const resting = new Map<string, NodeJS.Timeout>()
  /**
   * a worker's port ended with its host: unless the worker connects again soon, it may go idle and start over at its
   * next event, once nothing it waits for in swyr is open (a sendNativeMessage without its answer)
   */
  const restSoon = (extensionId: string, worker: number, wait = RECONNECT_MS): void => {
    clearTimeout(resting.get(extensionId))
    const timer = setTimeout(() => {
      resting.delete(extensionId)
      if (!ses || [...ports.values()].some((p) => p.extensionId === extensionId && p.owner.startsWith('sw:'))) return
      if (afterWork(ses, extensionId, () => restSoon(extensionId, worker))) return
      const again = letWorkerRest(ses, extensionId, worker)
      if (again) restSoon(extensionId, worker, again)
    }, wait).unref()
    resting.set(extensionId, timer)
  }

  handle(
    'runtime.sendNativeMessage',
    async (event, application, message) => {
      const refused = refusal(event)
      if (refused) return errorReply(refused)
      const origin = `chrome-extension://${event.extension.id}/`
      const found = findHost(String(application), origin)
      if (!found.ok) return errorReply(found.error)
      return new Promise((resolve) => {
        let answered = false
        let timer: NodeJS.Timeout | undefined
        const watch: { stop?: () => void } = {}
        // a service worker stays running until its answer is there, like Chrome
        const over = beginWork(ses, event)
        const answer = (v: unknown): void => {
          if (answered) return
          answered = true
          clearTimeout(timer)
          watch.stop?.()
          resolve(v)
          over()
        }
        const host = new NativeHost(found.manifest, origin, {
          message: (msg) => {
            answer(msg)
            host.close()
          },
          closed: (error) => answer(errorReply(error ?? NativeErrors.exited))
        })
        // one message, one answer: the host ends after the answer, after the timeout, or with its caller
        const limit = replyTimeoutMs()
        const giveUp = (): void => {
          answer(errorReply(NativeErrors.noAnswer))
          host.close()
        }
        // a host part way through its answer gets on with it for as long as more of it comes, once more the limit at most
        const step = Math.min(limit, ANSWER_STEP_MS)
        const extend = (until: number): void => {
          const seen = host.progress().reads
          timer = setTimeout(() => {
            setImmediate(() => {
              if (answered) return
              if (host.progress().reads !== seen && Date.now() < until) extend(until)
              else giveUp()
            })
          }, step)
        }
        timer = setTimeout(() => {
          // an answer that is there already is read before the limit counts (swyr may have been busy meanwhile)
          setImmediate(() => {
            if (answered) return
            if (host.progress().partial) extend(Date.now() + limit)
            else giveUp()
          })
        }, limit)
        // a caller that is gone already ends the host before it starts
        watch.stop = whenContextEnds(ses, event, () => host.close())
        host.start()
        host.post(message)
      })
    },
    { permission: 'nativeMessaging' }
  )

  handle(
    'runtime.connectNative',
    (event, connectionId, application) => {
      const refused = refusal(event)
      const id = typeof connectionId === 'string' && connectionId && connectionId.length <= 128 ? connectionId : randomUUID()
      const sender = event.sender
      const owner = contextKey(event)
      const origin = `chrome-extension://${event.extension.id}/`
      const channel = `crx-native-msg-${id}`
      const alive = (): boolean => !sender.isDestroyed?.()
      const ref: { host?: NativeHost; unwatch?: () => void; over?: () => void } = {}
      const fromExtension = (_e: unknown, msg: unknown): void => ref.host?.post(msg)
      const disconnect = (error: string | undefined): void => {
        if (ref.host && ports.get(id)?.host === ref.host) ports.delete(id)
        sender.ipc.off(channel, fromExtension as (...a: unknown[]) => void)
        ref.unwatch?.()
        ref.over?.()
        if (!alive()) return
        try {
          if (error) sender.send(channel, { [NATIVE_DISCONNECT_KEY]: error })
          sender.send(`${channel}-disconnect`)
        } catch {
          /* the caller went away */
        }
      }
      // a connection id belongs to the context that opened it: one in use is not handed to another port
      if (refused || ports.has(id)) {
        setTimeout(() => disconnect(refused ?? NativeErrors.comm), 0)
        return
      }
      const found = findHost(String(application), origin)
      if (!found.ok) {
        // Chrome reports a missing host through onDisconnect, after connectNative returns
        setTimeout(() => disconnect(found.error), 0)
        return
      }
      sender.ipc.on(channel, fromExtension as (...a: unknown[]) => void)
      // a service worker stays running while its native port is open, like Chrome
      ref.over = beginWork(ses, event)
      const worker = ses ? workerNumber(ses, event.extension.id) : 0
      const h = new NativeHost(found.manifest, origin, {
        message: (msg) => {
          if (!alive()) return h.close()
          try {
            sender.send(channel, msg)
          } catch {
            h.close()
          }
        },
        closed: (error) => {
          disconnect(error)
          // a host that failed to start was never connected: the worker has no old connection to forget
          if (error && error !== NativeErrors.failedToStart && event.type === 'service-worker') restSoon(event.extension.id, worker)
        }
      })
      ref.host = h
      ports.set(id, { host: h, owner, extensionId: event.extension.id })
      ref.unwatch = whenContextEnds(ses, event, () => h.close())
      h.start()
    },
    { permission: 'nativeMessaging' }
  )

  handle(
    'runtime.disconnectNative',
    (event, connectionId) => {
      if (refusal(event)) return
      const port = ports.get(String(connectionId))
      // only the context that opened the port may close it
      if (!port || port.owner !== contextKey(event) || port.extensionId !== event.extension.id) return
      port.host.close()
    },
    { permission: 'nativeMessaging' }
  )
}
