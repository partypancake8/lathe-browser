// Who may switch on the accessibility tree of web pages.
// With that tree on, the engine rebuilds and sends a description of the page after every change, in every tab: measured
// with Speedometer 3.1, 27 to 31 percent of a page's speed. Electron switches it on for any app that asks (the
// AXManualAccessibility attribute, which launchers, dictation and password tools set on every Electron app they see) and
// never off again, so one such tool made swyr much slower than Chrome, which has no such attribute.
// So the engine's own switch is off (limitAccessibility, before the app is ready), and swyr turns the tree on itself:
//  - while VoiceOver or another macOS feature that reads the screen is on;
//  - when the person lets other apps read web pages (Settings and the lathe menu, appsReadPages).
// The tree is one for the whole app: the engine cannot keep it for swyr's own sidebar and Settings page and leave it off
// for web pages. So a person whose reader is not one of macOS's own turns it on in the lathe menu, which macOS draws and
// every reader can read.
// When part of macOS's settings cannot be read, only what the rest says is on counts, and otherwise swyr does nothing of
// its own: at launch the engine's own switch then stays as it was, so VoiceOver and any other app can turn the tree on as
// in every Electron app; later, what was on stays on until everything can be read again, or swyr quits.
import { app } from 'electron'
import { execFile, spawnSync } from 'node:child_process'
import path from 'node:path'
import type { Core } from '../windows/WindowManager'

/** never in a packaged app: there the environment decides nothing here */
const TEST = !app.isPackaged && process.env.SWYR_TEST === '1'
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
 * The macOS settings that mean a page has to be readable, by the domain `defaults` knows them under. The names are the
 * ones macOS's own libraries use (UniversalAccessCore, libAccessibility, AppKit). Not here: Zoom, which follows the
 * focus the engine reports with or without the tree, and Live Captions, which listens.
 */
const UA = 'com.apple.universalaccess'
const AX = 'com.apple.Accessibility'
const SPEECH = 'com.apple.speech.synthesis.general.prefs'
const DOMAINS = [UA, AX, SPEECH]
const READER_KEYS: Record<string, string[]> = {
  [UA]: ['voiceOverOnOffKey'],
  [AX]: ['VoiceOverTouchEnabled', 'BrailleInputDeviceConnected']
}
const OTHER_KEYS: Record<string, string[]> = {
  [UA]: [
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
  [AX]: [
    'CommandAndControlEnabled', // Voice Control, see VOICE_CONTROL
    'FullKeyboardAccessEnabled',
    'SpeakThisEnabled', // Speak screen
    'QuickSpeak', // Speak selection
    'LiveSpeechEnabled',
    'AXDwellEnabled',
    'HoverTextEnabled',
    'AssistiveTouchScannerEnabled' // Switch Control
  ],
  [SPEECH]: ['SpokenUIUseSpeakingHotKeyFlag'] // Speak selection, where the Mac's Settings app keeps it
}
/**
 * Voice Control's setting. A Mac where it was never used may not have the key, which means off, unless its process runs.
 */
const VOICE_CONTROL = 'CommandAndControlEnabled'
/**
 * The second sign, so that one wrong name above cannot shut a person out: macOS runs these features in processes of
 * their own. VoiceOver; Switch Control, the Accessibility Keyboard, Dwell Control and the head pointer; Full Keyboard
 * Access; Speak selection, Speak item under the pointer, typing feedback, Hover Text and the Reader; Live Speech.
 */
const PROCESSES = ['VoiceOver', 'Assistive Control', 'KeyboardAccessAgent', 'AXVisualSupportAgent', 'LiveSpeech']
/** runs Voice Control and also plain dictation, which needs no tree: looked at only where Voice Control's key is missing */
const DICTATION = 'DictationIM'
const PATTERN = `(${[...PROCESSES, DICTATION].join('|')})`

/** the value of a top-level key in the text `defaults read <domain>` printed */
function valueOf(text: string, key: string): string | undefined {
  return new RegExp(`^ {4}"?${key}"? = "?([^";]*)"?;$`, 'm').exec(text)?.[1]
}
function anyKeyOn(text: string, keys: string[] = []): boolean {
  return keys.some((k) => !['', '0', undefined].includes(valueOf(text, k)))
}

interface Answer {
  /** the exit code; -1 when the tool did not start or did not end in time */
  code: number
  out: string
}

interface Told extends AssistiveState {
  /** every tool answered, so what is not on is off */
  sure: boolean
}

/**
 * What the tools answered: pgrep for the processes, then `defaults read` for each of DOMAINS. What one of them says is
 * on counts also when another could not tell. The first two domains have content on every Mac, so an error or an empty
 * answer is a refusal, never "nothing is set"; the third is not there until something is set in it, and `defaults` says so.
 */
function readAnswers(processes: Answer, domains: Answer[]): Told {
  // pgrep prints the pid and the start of the name; 1 is its word for none
  const running = processes.code === 0 ? processes.out.split('\n').flatMap((line) => /^\d+ (.+)$/.exec(line)?.[1] ?? []) : []
  const read = domains.map((d) => (d.code === 0 && /^\{\n/.test(d.out) ? d.out : null))
  const on = (keys: Record<string, string[]>): boolean => read.some((text, i) => text !== null && anyKeyOn(text, keys[DOMAINS[i]]))
  const ax = read[DOMAINS.indexOf(AX)]
  const voiceControl = running.includes(DICTATION) && ax !== null && valueOf(ax, VOICE_CONTROL) === undefined
  return {
    reader: running.includes('VoiceOver') || on(READER_KEYS),
    other: running.some((name) => name !== 'VoiceOver' && name !== DICTATION) || voiceControl || on(OTHER_KEYS),
    sure: (processes.code === 0 || processes.code === 1) && read.every((text, i) => text !== null || (DOMAINS[i] === SPEECH && domains[i].code === 1 && /does not exist/.test(domains[i].out)))
  }
}

const tool = (name: keyof typeof TOOL): string => (TEST_TOOLS ? path.join(TEST_TOOLS, name) : TOOL[name])
const MAX = 16 << 20

function run(file: string, args: string[]): Promise<Answer> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000, maxBuffer: MAX }, (err, out, errors) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0
      resolve({ code, out: code ? String(errors) : String(out) })
    })
  })
}

async function assistiveState(): Promise<Told> {
  const [processes, ...domains] = await Promise.all([run(tool('pgrep'), ['-lx', PATTERN]), ...DOMAINS.map((d) => run(tool('defaults'), ['read', d]))])
  return readAnswers(processes, domains)
}

/** the same at launch, where the answer is needed before the engine starts: all at once in one shell, about 25 ms */
function assistiveStateNow(): Told {
  const script = `d="$1"; "$d" read ${UA} >&3 2>&1 & a=$!; "$d" read ${AX} >&4 2>&1 & b=$!; "$d" read ${SPEECH} >&5 2>&1 & c=$!; "$2" -lx "$3" >&6; p=$?; wait $a; a=$?; wait $b; b=$?; wait $c; echo "$p $a $b $?"`
  const pipe = 'pipe' as const
  const r = spawnSync('/bin/sh', ['-c', script, 'sh', tool('defaults'), tool('pgrep'), PATTERN], { timeout: 2000, maxBuffer: MAX, stdio: ['ignore', pipe, 'ignore', pipe, pipe, pipe, pipe] })
  const codes = /^(\d+) (\d+) (\d+) (\d+)$/.exec(String(r.stdout ?? '').trim())
  const answer = (n: number, fd: number): Answer => {
    const out = String(r.output?.[fd] ?? '')
    // the shell did not get to the end, because one tool took too long, say: what another has printed in full still counts
    const printed = /^(\{\n[^]*\n\}|\d+ [^]+)\n$/.test(out)
    return { code: codes ? Number(codes[n]) : printed ? 0 : -1, out }
  }
  return readAnswers(answer(1, 6), [answer(2, 3), answer(3, 4), answer(4, 5)])
}

let state: AssistiveState = { reader: false, other: false }
/**
 * Where not every tool answered, what was on before stays on: until they all answer again, and if they never do, until
 * swyr quits.
 */
function take(now: Told): void {
  state = { reader: now.reader || (!now.sure && state.reader), other: now.other || (!now.sure && state.other) }
}

/**
 * Call once, before app ready: other apps no longer switch the tree on by themselves. Not when a macOS feature needs
 * the tree already, or when that cannot be told: then the engine keeps its own ways of switching it on, for the whole run.
 */
export function limitAccessibility(): void {
  if (process.platform !== 'darwin') return
  if (!TEST || TEST_TOOLS) {
    const now = assistiveStateNow()
    take(now)
    if (!now.sure || state.reader || state.other) return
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
    try {
      do {
        again = false
        take(await assistiveState())
        apply()
      } while (again)
    } finally {
      looking = false
      last = Date.now()
    }
  }
  // a screen reader that starts asks the app in front, and the other features are turned on in System Settings
  app.on('accessibility-support-changed', () => void look())
  app.on('did-become-active', () => void look())
  setInterval(() => {
    // a test's app is never in front
    if (!looking && (TEST || app.isActive() || Date.now() - last >= LOOK_BEHIND_MS)) void look()
  }, LOOK_MS).unref()
}
