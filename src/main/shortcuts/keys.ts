// Which key a press is, for the shortcut table: the character the keyboard layout types counts, not where the key sits.
// Codes are the names of the keys of a US keyboard: 'KeyA' stands for the key that types a, wherever it is.
// Nothing here is imported at run time, so the unit tests can load this file.
import type { Input } from 'electron'
import type { Binding } from '@shared/commands'

export interface Matcher {
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
  code: string
  binding: Binding
}

type Press = Pick<Input, 'key' | 'code' | 'meta' | 'control' | 'alt' | 'shift'>

const PUNCTUATION: Record<string, string> = {
  '=': 'Equal',
  '+': 'Equal',
  '-': 'Minus',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote'
}
/** what Shift makes of the punctuation above: Cmd+Shift+[ arrives as { */
const SHIFTED: Record<string, string> = { _: '-', '{': '[', '}': ']', '<': ',', '>': '.', '?': '/', '|': '\\', ':': ';', '"': "'", '~': '`' }
const NAMED_CODES: Record<string, string> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  tab: 'Tab',
  plus: 'Equal',
  enter: 'Enter',
  escape: 'Escape',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete'
}

/** the code of a key named in an accelerator */
export function keyCode(key: string): string {
  const k = key.toLowerCase()
  return NAMED_CODES[k] ?? charCode(k) ?? key
}

/** the key of a US keyboard that types a character without Shift */
function charCode(c: string): string | undefined {
  if (/^[a-z]$/.test(c)) return `Key${c.toUpperCase()}`
  if (/^[0-9]$/.test(c)) return `Digit${c}`
  return PUNCTUATION[c]
}

export function parseAccelerator(accel: string, binding: Binding): Matcher {
  const parts = accel.endsWith('++') ? [...accel.slice(0, -2).split('+'), 'plus'] : accel.split('+')
  const m: Matcher = { meta: false, ctrl: false, alt: false, shift: false, code: '', binding }
  for (const raw of parts.filter(Boolean)) {
    const p = raw.toLowerCase()
    if (p === 'cmd' || p === 'command' || p === 'cmdorctrl' || p === 'commandorcontrol' || p === 'meta') m.meta = true
    else if (p === 'ctrl' || p === 'control') m.ctrl = true
    else if (p === 'alt' || p === 'option') m.alt = true
    else if (p === 'shift') m.shift = true
    else m.code = keyCode(raw)
  }
  return m
}

/** the keys that type a character. (Not the keypad: its keys go by their own names, so Cmd with a keypad digit is no Cmd+1) */
const TYPES = /^(Key[A-Z]|Digit\d|Minus|Equal|Bracket(Left|Right)|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Intl\w+)$/
const LATIN = /^\p{Script=Latin}$/u
const LETTER = /^\p{L}$/u

export class Layout {
  /** the character each key typed when last pressed without Shift, Option or Control: what a key is while Option is held */
  private readonly types = new Map<string, string>()

  /** every key going down, whether or not it is a shortcut */
  learn(p: Press): void {
    if (p.alt || p.shift || p.control || !TYPES.test(p.code) || [...p.key].length !== 1) return
    const c = p.key.toLowerCase()
    const before = this.types.get(p.code)
    // another layout was chosen: what the other keys typed is out of date
    if (before !== undefined && before !== c) this.types.clear()
    this.types.set(p.code, c)
  }

  /** another layout may be in use */
  clear(): void {
    this.types.clear()
  }

  /**
   * the codes a press can stand for, the likelier first: the key that types this character on a US keyboard, then the
   * place of the key pressed. The place counts for
   *  - a letter key, when it types no Latin letter and no other ASCII character. One that types such a character, for
   *    example a comma, is taken by its place only once a key was seen to type a letter of another script: on some Latin
   *    layouts punctuation sits there
   *  - a digit or punctuation key, when it types no plain letter and no digit (digits that need Shift, an accented
   *    letter or $ where the US keyboard has a bracket), unless another key was seen to type what is bound to the place
   */
  codes(p: Press): string[] {
    if (!TYPES.test(p.code)) return [p.code]
    // with Option the key gives the character Option makes of it, which is seldom the one a shortcut is named after
    let c = [...p.key].length === 1 ? p.key.toLowerCase() : ''
    if (p.alt) c = this.types.get(p.code) ?? (/^[a-z]$/.test(c) ? c : '')
    const typed = charCode(c) ?? (p.shift && SHIFTED[c] ? charCode(SHIFTED[c]) : undefined)
    const seen = [...this.types]
    let place: boolean
    if (p.code.startsWith('Key')) place = !LATIN.test(c) && (!/^[!-~]$/.test(c) || seen.some(([, x]) => LETTER.test(x) && !LATIN.test(x)))
    else place = !/^[a-z0-9]$/.test(c) && !seen.some(([code, x]) => code !== p.code && charCode(x) === p.code)
    return [...new Set([...(typed ? [typed] : []), ...(place ? [p.code] : [])])]
  }
}

const sameModifiers = (m: Omit<Matcher, 'binding'>, p: Press): boolean => m.meta === p.meta && m.ctrl === p.control && m.alt === p.alt && m.shift === p.shift

/** the shortcut a press is, if any */
export function findShortcut(table: readonly Matcher[], layout: Layout, p: Press): Matcher | undefined {
  for (const code of layout.codes(p)) {
    const m = table.find((x) => x.code === code && sameModifiers(x, p))
    if (m) return m
  }
  return undefined
}

/** whether a press is one accelerator */
export function pressIs(m: Omit<Matcher, 'binding'>, layout: Layout, p: Press): boolean {
  return sameModifiers(m, p) && layout.codes(p).includes(m.code)
}
