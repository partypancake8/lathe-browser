// What a frame of the page's own origin, at an address of it, is told about its permissions. The check handler can only answer
// yes or no, and no reads as "denied" in the page. A tab's own document gets swyr's states from the page preload
// (src/preload/page.ts), which does not run in frames, so such a frame is told the page's states by a script from here
// once a document loaded in it. That is no secret from it: it can read them in the page itself. The script goes no
// further in a document that cannot reach the page, and leaves out what the page's permissions policy (the frame's
// allow attribute) keeps from the frame. In a page that is not a secure context a "prompt" is passed on for
// notifications, which can put up a question there, and told as "denied" for the rest. Frames of other sites are told
// nothing: BUGS.md row 736. Only a report, as for the page: nothing is granted from it.
// policyRefuses below asks frames, a page's main frame and those of other sites too, what their policy allows, and that
// is used to refuse.
import type { WebFrameMain } from 'electron'

/** what PermissionStatus.name says in this engine where it is not the name the page asked with */
const ENGINE_NAMES: Record<string, string> = {
  camera: 'video_capture',
  microphone: 'audio_capture',
  'clipboard-read': 'clipboard_read',
  'idle-detection': 'idle_detection',
  'local-fonts': 'local_fonts'
}

/**
 * runs in the frame's page. PermissionStatus.state and Notification.permission answer with the page's states; their
 * getters stay the engine's own behind a proxy, so they still read as native code. Running it
 * again puts the new states in front of the old ones.
 */
const REPORT = `((states, engineNames) => {
  // first of all, before anything the document could have replaced is called: one of another origin throws here
  // (window.top cannot be replaced)
  try { if (!top.document) return } catch { return }
  const { apply } = Reflect
  const front = (holder, key, tell) => {
    const d = holder && Object.getOwnPropertyDescriptor(holder, key)
    if (!d || !d.get || !d.configurable) return
    const get = new Proxy(d.get, { apply: (target, self, args) => tell(apply(target, self, args), self) })
    Object.defineProperty(holder, key, { ...d, get })
  }
  // a permission's feature in the policy has the permission's name; notifications have none
  const policy = document.featurePolicy
  const features = policy ? policy.allowedFeatures() : []
  const allowed = (key) => key === 'notifications' || features.includes(key) ||
    (key === 'local-network-access' && features.includes('local-network') && features.includes('loopback-network'))
  const own = Object.create(null)
  // "denied" is said, not left out: an answer put in front before this one could still say "granted"
  const told = (key) => (states[key] === 'prompt' && key !== 'notifications' && !globalThis.isSecureContext ? 'denied' : states[key])
  for (const key of Object.keys(states)) if (allowed(key)) own[key] = own[engineNames[key] || key] = told(key)
  const proto = globalThis.PermissionStatus && PermissionStatus.prototype
  const name = proto && Object.getOwnPropertyDescriptor(proto, 'name')
  if (name && name.get) front(proto, 'state', (native, self) => own[apply(name.get, self, [])] || native)
  front(globalThis.Notification, 'permission', (native) => (own.notifications === 'prompt' ? 'default' : own.notifications || native))
})`

/** tell a frame's document these states; the caller has checked that it is of the page's own origin */
export function tellFrame(frame: WebFrameMain, states: Record<string, string>): void {
  // never as a user gesture: that would let the frame act as if it had been clicked
  void frame.executeJavaScript(`${REPORT}(${JSON.stringify(states)}, ${JSON.stringify(ENGINE_NAMES)})`, false).catch(() => undefined)
}

/** how long the frames (a page's main frame is one too) have to answer policyRefuses, and how many of them are asked at most */
const POLICY_ANSWER_MS = 1000
const POLICY_FRAMES = 20

/**
 * whether every one of these frames says that its document's permissions policy lets it use none of these features.
 * Read in the frame's own page, which can answer falsely, so a yes may be used to refuse a request and for nothing
 * else. No answer in time, an error, no frame at all or too many of them is a no.
 */
export async function policyRefuses(frames: WebFrameMain[], features: string[]): Promise<boolean> {
  if (!frames.length || frames.length > POLICY_FRAMES) return false
  const code = `${JSON.stringify(features)}.some((f) => document.featurePolicy.allowsFeature(f))`
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), POLICY_ANSWER_MS)))
  try {
    const refused = Promise.all(frames.map(async (f) => (await f.executeJavaScript(code, false)) === false))
    return await Promise.race([refused.then((all) => all.every(Boolean)), late])
  } catch {
    return false // a frame went away, or has no such thing
  } finally {
    clearTimeout(timer)
  }
}
