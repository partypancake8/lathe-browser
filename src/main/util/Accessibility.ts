// Who may switch on the accessibility tree of web pages.
// With that tree on, the engine rebuilds and sends a description of the page after every change, in every tab: measured
// with Speedometer 3.1, 27 to 31 percent of a page's speed. Electron switches it on for any app that asks (the
// AXManualAccessibility attribute, which launchers, dictation and password tools set on every Electron app they see) and
// never off again, so one such tool made swyr much slower than Chrome, which has no such attribute.
// So the engine's own switch is off (limitAccessibility, before the app is ready), and swyr turns the tree on itself:
//  - while VoiceOver or another macOS feature that reads the screen is on;
//  - when the person lets other apps read web pages (Settings and the swyr menu, appsReadPages).
// The tree is one for the whole app: the engine cannot keep it for swyr's own sidebar and Settings page and leave it off
// for web pages. So a person whose reader is not one of macOS's own turns it on in the swyr menu, which macOS draws and
// every reader can read.
// What cannot be told counts as on: a page a screen reader cannot read is worse than a slow one. When macOS's settings
// cannot be read at launch, the engine's own switch stays as it was.
import { app } from 'electron'
import { execFile, spawnSync } from 'node:child_process'
import path from 'node:path'
import type { Core } from '../windows/WindowManager'

const TEST = process.env.SWYR_TEST === '1'
/** a test may put its own `defaults` and `pgrep` in a folder; otherwise test runs never look at the Mac's settings */
const TEST_TOOLS = TEST ? process.env.SWYR_TEST_ASSISTIVE_TOOLS : undefined
const TOOL = { defaults: '/usr/bin/defaults', pgrep: '/usr/bin/pgrep' }
/**
 * Every one of these features can be switched on with a keystroke or from the menu bar while swyr stays in front, and
 * macOS tells nobody, so they are looked for this often while swyr is in front, and less often behind other windows.
 */
const LOOK_MS = 5000
const LOOK_BEHIND_MS = 30_000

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

/**
 * The macOS settings that mean a page has to be readable, by the domain `defaults` knows them under. Not here: Zoom,
 * which follows the focus the engine reports with or without the tree, and Live Captions, which listens.
 */
const READER_KEYS: Record<string, string[]> = {
  'com.apple.universalaccess': ['voiceOverOnOffKey'],
  'com.apple.Accessibility': ['VoiceOverTouchEnabled', 'BrailleInputDeviceConnected']
}
const OTHER_KEYS: Record<string, string[]> = {
  'com.apple.universalaccess': [
    'speakSelectionEnabled', // Speak selection
    'speakItemUnderMouseEnabled', // Speak item under the pointer
    'typingEchoEnabled', // Speak typing feedback
    'AccessibilityReaderEnabled', // Accessibility Reader
    'liveSpeechEnabled', // Live Speech
    'hoverTextEnabled', // Hover Text
    'hoverTypingEnabled', // Hover Typing
    'switchOnOffKey', // Switch Control
    'keyboardAccessEnabled', // Full Keyboard Access
    'virtualKeyboardOnOff', // Accessibility Keyboard
    'dwellEnabled', // Dwell Control
    'dwellOnOff',
    'headMouseEnabled' // Head pointer
  ],
  'com.apple.Accessibility': [
    'CommandAndControlEnabled', // Voice Control
    'FullKeyboardAccessEnabled',
    'SpeakThisEnabled', // Speak selection
    'HoverTextEnabled',
    'AssistiveTouchScannerEnabled' // Switch Control
  ]
}
const DOMAINS = Object.keys(READER_KEYS)

/** whether one of the keys is on in the text `defaults read <domain>` printed (top-level keys only) */
function anyKeyOn(text: string, keys: string[]): boolean {
  return keys.some((k) => {
    const v = new RegExp(`^ {4}"?${k}"? = "?([^";]*)"?;$`, 'm').exec(text)?.[1]
    return v !== undefined && v !== '' && v !== '0'
  })
}

interface Answer {
  /** the exit code; -1 when the tool did not start or did not end in time */
  code: number
  out: string
}

/**
 * What the tools answered: pgrep for VoiceOver, then `defaults read` for each of DOMAINS. null: one of them could not
 * tell. Both domains have content on every Mac, so an error or an empty answer is a refusal, never "nothing is set".
 */
function readAnswers(voiceOver: Answer, domains: Answer[]): AssistiveState | null {
  if (voiceOver.code !== 0 && voiceOver.code !== 1) return null
  if (domains.length !== DOMAINS.length || domains.some((d) => d.code !== 0 || !/^\{\n/.test(d.out))) return null
  const on = (keys: Record<string, string[]>): boolean => domains.some((d, i) => anyKeyOn(d.out, keys[DOMAINS[i]]))
  return { reader: voiceOver.code === 0 || on(READER_KEYS), other: on(OTHER_KEYS) }
}

const tool = (name: keyof typeof TOOL): string => (TEST_TOOLS ? path.join(TEST_TOOLS, name) : TOOL[name])
const MAX = 16 << 20

function run(file: string, args: string[]): Promise<Answer> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, maxBuffer: MAX }, (err, out) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, out: String(out) })
    })
  })
}

async function assistiveState(): Promise<AssistiveState | null> {
  const [voiceOver, ...domains] = await Promise.all([run(tool('pgrep'), ['-x', 'VoiceOver']), ...DOMAINS.map((d) => run(tool('defaults'), ['read', d]))])
  return readAnswers(voiceOver, domains)
}

/** the same at launch, where the answer is needed before the engine starts: all at once in one shell, about 25 ms */
function assistiveStateNow(): AssistiveState | null {
  const script = `"$1" read ${DOMAINS[0]} >&3 & a=$!; "$1" read ${DOMAINS[1]} >&4 & b=$!; "$2" -x VoiceOver >/dev/null; v=$?; wait $a; a=$?; wait $b; echo "$v $a $?"`
  const r = spawnSync('/bin/sh', ['-c', script, 'sh', tool('defaults'), tool('pgrep')], { timeout: 2000, maxBuffer: MAX, stdio: ['ignore', 'pipe', 'ignore', 'pipe', 'pipe'] })
  const codes = /^(\d+) (\d+) (\d+)$/.exec(String(r.stdout ?? '').trim())
  if (!codes || r.status !== 0) return null
  const [v, a, b] = codes.slice(1).map(Number)
  return readAnswers({ code: v, out: '' }, [{ code: a, out: String(r.output[3] ?? '') }, { code: b, out: String(r.output[4] ?? '') }])
}

let state: AssistiveState = { reader: false, other: false }

/**
 * Call once, before app ready: other apps no longer switch the tree on by themselves. Not when a macOS feature needs
 * the tree already, or when that cannot be told: then the engine keeps its own ways of switching it on as well.
 */
export function limitAccessibility(): void {
  if (process.platform !== 'darwin') return
  if (!TEST || TEST_TOOLS) {
    state = assistiveStateNow() ?? { reader: false, other: true }
    if (state.reader || state.other) return
  }
  app.commandLine.appendSwitch('disable-platform-accessibility-integration')
}

/** call once, after the store is there: the tree follows macOS's accessibility features and the setting */
export function startAccessibility(core: Core): void {
  if (process.platform !== 'darwin') return
  let applied = ''
  const apply = (): void => {
    const features = accessibilityFeatures(state, core.store.state.settings.appsReadPages === true)
    if (features.join() === applied) return
    applied = features.join()
    app.setAccessibilitySupportFeatures(features)
  }
  apply()
  core.store.onChange(apply)
  if (TEST && !TEST_TOOLS) {
    // a test says what is on
    ;(globalThis as { __swyrAssistive?: (s: AssistiveState) => string[] }).__swyrAssistive = (s) => {
      state = s
      apply()
      return app.getAccessibilitySupportFeatures()
    }
    return
  }
  let looking = false
  let again = false
  let last = Date.now()
  const look = async (): Promise<void> => {
    // something changed while the tools were being read: what they say now may be older than the change
    if (looking) {
      again = true
      return
    }
    looking = true
    do {
      again = false
      state = (await assistiveState().catch(() => null)) ?? { ...state, other: true }
      apply()
    } while (again)
    looking = false
    last = Date.now()
  }
  // a screen reader that starts asks the app in front, and the other features are turned on in System Settings
  app.on('accessibility-support-changed', () => void look())
  app.on('did-become-active', () => void look())
  setInterval(() => {
    // a test's app is never in front
    if (!looking && (TEST || app.isActive() || Date.now() - last >= LOOK_BEHIND_MS)) void look()
  }, LOOK_MS).unref()
}
