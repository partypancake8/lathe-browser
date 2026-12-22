// Who may switch on the accessibility tree of web pages.
// With that tree on, the engine rebuilds and sends a description of the page after every change, in every tab: measured
// with Speedometer 3.1, 27 to 31 percent of a page's speed. Electron switches it on for any app that asks (the
// AXManualAccessibility attribute, which launchers, dictation and password tools set on every Electron app they see) and
// never off again, so one such tool made swyr much slower than Chrome, which has no such attribute.
// So the engine's own switch is off (limitAccessibility, before the app is ready), and swyr turns the tree on itself:
//  - always while VoiceOver or another macOS feature that reads the screen is on (screenReaderState);
//  - when the person lets other apps read web pages (Settings, appsReadPages).
// A check that cannot tell counts as on: a page a screen reader cannot read is worse than a slow one.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import type { Core } from '../windows/WindowManager'

const TEST = process.env.SWYR_TEST === '1'
/** VoiceOver can start with a keystroke while swyr stays in front, so it is looked for this often while swyr is active */
const LOOK_MS = 5000

export interface AssistiveState {
  /** a screen reader runs */
  reader: boolean
  /** another macOS feature that needs to know what is on the page */
  other: boolean
}

/** the features of the engine's accessibility support for a state; an empty list is off */
export function accessibilityFeatures(s: AssistiveState, appsReadPages: boolean): string[] {
  if (!s.reader && !s.other && !appsReadPages) return []
  return ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties', ...(s.reader ? ['screenReader'] : [])]
}

/** the macOS settings that mean a page has to be readable, as `defaults read` prints them (domain, then key) */
const READER_KEYS = { 'com.apple.universalaccess': ['voiceOverOnOffKey'], 'com.apple.Accessibility': ['VoiceOverTouchEnabled', 'BrailleInputDeviceConnected'] }
const OTHER_KEYS = {
  // Switch Control, Hover Text, Full Keyboard Access
  'com.apple.universalaccess': ['switchOnOffKey', 'hoverTextEnabled', 'keyboardAccessEnabled'],
  // Voice Control, Full Keyboard Access, Speak Selection, Switch Control
  'com.apple.Accessibility': ['CommandAndControlEnabled', 'FullKeyboardAccessEnabled', 'SpeakThisEnabled', 'AssistiveTouchScannerEnabled']
}

type Domain = keyof typeof READER_KEYS
const DOMAINS = Object.keys(READER_KEYS) as Domain[]

/** whether one of the keys is on in the text `defaults read <domain>` printed (top-level keys only) */
export function anyKeyOn(text: string, keys: string[]): boolean {
  return keys.some((k) => new RegExp(`^ {4}"?${k}"? = 1;$`, 'm').test(text))
}

function run(file: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, maxBuffer: 16 << 20 }, (err, out) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
      resolve({ code, out: String(out) })
    })
  })
}

/** VoiceOver's own process: pgrep answers 0 (runs) or 1 (does not); anything else could not tell */
async function voiceOverRuns(): Promise<boolean> {
  return (await run('/usr/bin/pgrep', ['-x', 'VoiceOver'])).code !== 1
}

async function assistiveState(): Promise<AssistiveState> {
  const [runs, ...texts] = await Promise.all([voiceOverRuns(), ...DOMAINS.map((d) => run('/usr/bin/defaults', ['read', d]))])
  const state = { reader: runs, other: false }
  texts.forEach(({ code, out }, i) => {
    // exit 1: nothing was ever set there
    if (code === 1) return
    if (code !== 0) state.other = true
    else {
      state.reader ||= anyKeyOn(out, READER_KEYS[DOMAINS[i]])
      state.other ||= anyKeyOn(out, OTHER_KEYS[DOMAINS[i]])
    }
  })
  return state
}

/** call once, before app ready: other apps no longer switch the tree on by themselves */
export function limitAccessibility(): void {
  if (process.platform === 'darwin') app.commandLine.appendSwitch('disable-platform-accessibility-integration')
}

/** call once, after the store is there: the tree follows macOS's accessibility features and the setting */
export function startAccessibility(core: Core): void {
  if (process.platform !== 'darwin') return
  let state: AssistiveState = { reader: false, other: false }
  let applied = ''
  const apply = (): void => {
    const features = accessibilityFeatures(state, core.store.state.settings.appsReadPages === true)
    if (features.join() === applied) return
    applied = features.join()
    app.setAccessibilitySupportFeatures(features)
  }
  let looking = false
  const look = async (): Promise<void> => {
    if (looking) return
    looking = true
    try {
      state = await assistiveState()
    } catch {
      state = { reader: true, other: true }
    }
    looking = false
    apply()
  }
  apply()
  core.store.onChange(apply)
  if (TEST) {
    // test runs never look at the Mac's own settings; a test says what is on
    ;(globalThis as { __swyrAssistive?: (s: AssistiveState) => string[] }).__swyrAssistive = (s) => {
      state = s
      apply()
      return app.getAccessibilitySupportFeatures()
    }
    return
  }
  void look()
  // a screen reader that starts asks the app in front, and the other features are turned on in System Settings
  app.on('accessibility-support-changed', () => void look())
  app.on('did-become-active', () => void look())
  setInterval(() => {
    if (!app.isActive() || state.reader) return
    void voiceOverRuns().then((on) => {
      if (on) void look()
    })
  }, LOOK_MS).unref()
}
