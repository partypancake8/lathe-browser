// What a frame of another site is told about its permissions. The check handler can only answer yes or no, and no
// reads as "denied" in the page, so an embedded widget that looks before it asks gave up without asking. A tab's own
// document gets its states from the page preload (src/preload/page.ts); frames get no preload, so the states are put
// in a frame's page by script from here as soon as its document is in, and again when an answer changes them. The
// script is on its way before the engine answers the frame's first look at a permission; a frame that looks in its very
// first statement can still, rarely, be ahead of it and read "denied", as every frame did before.
// Only a report, as for the tab's own document: nothing is granted from it, and a frame that changes it fools only
// itself. A frame the page hands no such permission to (its allow attribute) is left exactly as the engine made it:
// the engine refuses those requests by itself, and most embedded frames are of that kind.
import { app, webContents as allWebContents, webFrameMain, type WebContents, type WebFrameMain } from 'electron'

/** the state of each permission, by the name a page asks navigator.permissions for it with */
export type FrameStates = Record<string, string>

/** what PermissionStatus.name says in this engine where it is not the name the page asked with */
const ENGINE_NAMES: Record<string, string> = {
  camera: 'video_capture',
  microphone: 'audio_capture',
  'clipboard-read': 'clipboard_read',
  'idle-detection': 'idle_detection',
  'local-fonts': 'local_fonts'
}

/**
 * runs in the frame's page: PermissionStatus.state answers with these states for what the frame may ask for (a
 * permission's feature in the frame's policy has the permission's name). The getter stays the engine's own behind a
 * proxy, so it still refuses other objects and reads as native code. Running again replaces the states.
 */
const REPORT = `((states, engineNames) => {
  const proto = globalThis.PermissionStatus && PermissionStatus.prototype
  const state = proto && Object.getOwnPropertyDescriptor(proto, 'state')
  const name = proto && Object.getOwnPropertyDescriptor(proto, 'name')
  const policy = document.featurePolicy
  if (!state || !state.get || !state.configurable || !name || !name.get || !policy) return
  const allowed = policy.allowedFeatures()
  // the older name of the two local network permissions has no feature of its own
  if (allowed.includes('local-network') || allowed.includes('loopback-network')) allowed.push('local-network-access')
  const own = Object.create(null)
  for (const key of Object.keys(states)) if (allowed.includes(key)) own[key] = own[engineNames[key] || key] = states[key]
  if (!Object.keys(own).length) return
  const { apply } = Reflect
  const get = new Proxy(state.get, {
    apply(target, self, args) {
      const native = apply(target, self, args)
      return own[apply(name.get, self, [])] || native
    }
  })
  Object.defineProperty(proto, 'state', { ...state, get })
})`

interface Told {
  frame: WebFrameMain
  /** the states its document was last sent, as text */
  sent: string
  read: () => FrameStates
}

/** the frames told, per tab, by process and routing id: a new document in a frame knows nothing and is told anew */
const tabs = new Map<WebContents, Map<string, Told>>()

function send(told: Map<string, Told>, key: string, t: Told): void {
  try {
    if (t.frame.isDestroyed() || t.frame.detached) return void told.delete(key)
    const sent = JSON.stringify(t.read())
    if (sent === t.sent) return
    t.sent = sent
    // never as a user gesture: that would let the frame act as if it had been clicked
    void t.frame.executeJavaScript(`${REPORT}(${sent}, ${JSON.stringify(ENGINE_NAMES)})`, false).catch(() => undefined)
  } catch {
    told.delete(key) // the frame went away
  }
}

/** an answer was given, changed or taken back, or a frame looks (wc: its tab): the frames get what holds now */
export function updateFrames(wc?: WebContents): void {
  for (const [tab, told] of [...tabs]) if (!wc || wc === tab) for (const [key, t] of [...told]) send(told, key, t)
}

/** tell the frames of every page; statesFor: what a frame's new document is told, or null for a frame left alone */
export function watchFrames(statesFor: (wc: WebContents, url: string) => (() => FrameStates) | null): void {
  const watch = (wc: WebContents): void => {
    wc.once('destroyed', () => tabs.delete(wc))
    wc.on('did-frame-navigate', (_e, url, _code, _status, isMainFrame, processId, routingId) => {
      if (isMainFrame) return void tabs.delete(wc)
      const key = `${processId}:${routingId}`
      const told = tabs.get(wc)
      told?.delete(key)
      const read = /^https?:/i.test(url) ? statesFor(wc, url) : null
      const frame = read && webFrameMain.fromId(processId, routingId)
      // a sandboxed frame has no origin: the engine refuses it by itself
      if (!read || !frame || frame.origin === 'null') return
      const map = told ?? new Map<string, Told>()
      const t: Told = { frame, sent: '', read }
      map.set(key, t)
      tabs.set(wc, map)
      // a page that keeps replacing its frames (advertisements) leaves the old ones behind here
      if (map.size % 64 === 0) updateFrames(wc)
      send(map, key, t)
    })
  }
  app.on('web-contents-created', (_e, wc) => watch(wc))
  allWebContents.getAllWebContents().forEach(watch)
}
