// Page preload: which capture devices a web page says it still holds (camera, microphone, screen). Only a hint: the
// sidebar mark is turned on by the main process's own grants (main/media/CaptureGrants.ts), and these counts can only
// dim it to "allowed on this page" while the page lets its tracks go. Stop comes back from main and ends the tracks
// this wrapper saw, with the engine's own MediaStreamTrack.stop; main then reloads the tab to be sure.
import { contextBridge, ipcRenderer } from 'electron'

export interface CaptureCounts {
  camera: number
  microphone: number
  screen: number
}

export function watchCapture(): void {
  let stopAll: (() => void) | null = null
  ipcRenderer.on('swyr:captureStop', () => stopAll?.())
  try {
    contextBridge.executeInMainWorld({
      func: captureWatch,
      args: [
        (c: CaptureCounts): void => ipcRenderer.send('swyr:capture', c),
        (fn: () => void): void => {
          if (!stopAll && typeof fn === 'function') stopAll = fn
        }
      ]
    })
  } catch {
    /* no indicator on this page */
  }
}

/** runs in the page's main world before any page script; self-contained (executeInMainWorld serializes it) */
function captureWatch(report: (c: CaptureCounts) => void, onStop: (fn: () => void) => void): void {
  type Track = { kind: string; readyState: string; addEventListener(t: string, fn: () => void): void }
  type Stream = { getTracks(): Track[] }
  const g = globalThis as unknown as {
    MediaDevices?: { prototype: Record<string, unknown> }
    MediaStreamTrack?: { prototype: Record<string, unknown> }
    addEventListener(type: string, fn: (e: { persisted?: boolean }) => void): void
  }
  const md = g.MediaDevices?.prototype
  const tp = g.MediaStreamTrack?.prototype
  if (!md || !tp) return
  const stop = tp.stop as (this: Track) => void
  const clone = tp.clone as (this: Track) => Track
  // the wrappers read as the engine's own: Function.prototype.toString reports them as native code (bug 230)
  const natives = new WeakMap<object, string>()
  const asNative = <F extends object>(fn: F, name: string): F => {
    natives.set(fn, `function ${name}() { [native code] }`)
    return fn
  }
  try {
    const before = Function.prototype.toString
    const toString = asNative(
      {
        toString(this: unknown): string {
          if ((typeof this === 'function' || typeof this === 'object') && this !== null && natives.has(this as object)) return natives.get(this as object) as string
          return before.call(this as () => void)
        }
      }.toString,
      'toString'
    )
    Object.defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false })
  } catch {
    /* leave toString alone */
  }
  const live = new Set<Track>()
  const kinds = new WeakMap<Track, keyof CaptureCounts>()
  let last = ''
  // a page put away in the back/forward cache holds nothing while hidden; its tracks count again when it comes back
  let hidden = false
  const send = (): void => {
    const c: CaptureCounts = { camera: 0, microphone: 0, screen: 0 }
    for (const t of [...live]) {
      if (t.readyState !== 'live') live.delete(t)
      else if (!hidden) c[kinds.get(t) ?? 'camera']++
    }
    const key = `${c.camera},${c.microphone},${c.screen}`
    if (key === last) return
    last = key
    try {
      report(c)
    } catch {
      /* the page is going away */
    }
  }
  const add = (t: Track, kind: keyof CaptureCounts): void => {
    kinds.set(t, kind)
    live.add(t)
    t.addEventListener('ended', send)
  }
  const wrap = (name: string, screen: boolean): void => {
    const orig = md[name] as ((this: unknown, ...a: unknown[]) => Promise<Stream>) | undefined
    if (typeof orig !== 'function') return
    const fn = {
      [name](this: unknown, ...args: unknown[]): Promise<Stream> {
        return orig.apply(this, args).then((s) => {
          try {
            for (const t of s.getTracks()) add(t, screen ? 'screen' : t.kind === 'video' ? 'camera' : 'microphone')
            send()
          } catch {
            /* the stream still goes to the page */
          }
          return s
        })
      }
    }[name]
    md[name] = asNative(fn, name)
  }
  wrap('getUserMedia', false)
  wrap('getDisplayMedia', true)
  // stop() ends a track without an 'ended' event; a clone holds the device as long as the original does
  tp.stop = asNative(
    {
      stop(this: Track): void {
        stop.call(this)
        if (live.has(this)) send()
      }
    }.stop,
    'stop'
  )
  tp.clone = asNative(
    {
      clone(this: Track): Track {
        const c = clone.call(this)
        const kind = kinds.get(this)
        if (live.has(this) && kind) add(c, kind)
        return c
      }
    }.clone,
    'clone'
  )
  onStop(() => {
    for (const t of [...live]) {
      try {
        stop.call(t)
      } catch {
        /* already ended */
      }
    }
    send()
  })
  g.addEventListener('pagehide', (e) => {
    hidden = true
    // a page that is really unloading lets its tracks go; one kept for back/forward keeps them for its return
    if (!e?.persisted) live.clear()
    send()
  })
  g.addEventListener('pageshow', (e) => {
    if (!e?.persisted) return
    hidden = false
    // a new page process (or a changed main side) needs the counts again, even when they match the last ones sent
    last = ''
    send()
  })
}
