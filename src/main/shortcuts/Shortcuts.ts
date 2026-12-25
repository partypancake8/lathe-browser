// Keyboard shortcuts: every main-scope binding is matched in before-input-event, before the page sees the key.
// The menu bar shows the same accelerators; preventDefault in before-input-event keeps them from firing twice.
// A key left to the menu alone never fired when the page consumed it first (many sites take Cmd+K), and a
// rebound key then looked dead, so the menu is only the fallback for contents without a handler (DevTools).
// The exception is a pageFirst binding (the find keys) pressed in a tab: it is let through to the page, and Chromium
// offers the key to the menu bar only if no frame of the page called preventDefault, as Chrome does, so a page with
// its own find (Google Docs) keeps Cmd+F and every other page gets swyr's find bar from the menu accelerator.
// pageFirst follows the command, and only while its key is one a page could plausibly own (the find keys, see
// pageFirstFor in src/shared/commands.ts): a find key the owner rebinds to another key is browser-first.
// Keys no swyr binding uses go on to the extension keyboard commands (manifest "commands", setExtensionKeys): a
// swyr binding always wins a key both declare.
// Round 3c: the full default table lives in src/shared/commands.ts; this module also lists, changes and
// resets bindings (shortcuts.list / shortcuts.set / shortcuts.reset) with conflict checks.
import { Menu, type Event, type Input, type MenuItem } from 'electron'
import type { ShortcutEntry } from '@shared/types'
import { spacesOn } from '@shared/ops'
import { DEFAULT_BINDINGS, MENU_ROLE_ACCELERATORS, bindingAction, bindingTitle, isOffered, isSpaceCommand, isReservedAccelerator, normalizeAccelerator, resolveBindings, type Binding } from '@shared/commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'

interface Matcher {
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
  code: string
  binding: Binding
}

const NAMED_CODES: Record<string, string> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  tab: 'Tab',
  '=': 'Equal',
  plus: 'Equal',
  '-': 'Minus',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '\\': 'Backslash',
  ';': 'Semicolon',
  "'": 'Quote',
  '`': 'Backquote',
  enter: 'Enter',
  escape: 'Escape',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete'
}

export function keyCode(key: string): string {
  const k = key.toLowerCase()
  if (NAMED_CODES[k]) return NAMED_CODES[k]
  if (/^[a-z]$/.test(k)) return `Key${k.toUpperCase()}`
  if (/^[0-9]$/.test(k)) return `Digit${k}`
  return key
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

/** a key press no swyr binding uses, offered to the extension keyboard commands; true when one ran */
export type ExtensionKeyHandler = (input: Input, w: SwyrWindow) => boolean

let extensionKeys: ExtensionKeyHandler | null = null
/** the live shortcut table, for swyrBindingFor */
let liveBindings: Binding[] = []

/** the swyr binding that uses an accelerator, if any: it wins over an extension command asking for the same key */
export function swyrBindingFor(accelerator: string): Binding | undefined {
  const norm = normalizeAccelerator(accelerator)
  if (!norm) return undefined
  return liveBindings.find((b) => b.accelerator && normalizeAccelerator(b.accelerator) === norm)
}

/** every key the app menu as built holds: the accelerators of its items, and the default keys of its role items */
export function appMenuKeys(menu: Menu | null = Menu.getApplicationMenu()): string[] {
  const out: string[] = []
  const walk = (items: MenuItem[]): void => {
    for (const it of items) {
      if (typeof it.accelerator === 'string' && it.accelerator) out.push(it.accelerator)
      const role = typeof it.role === 'string' ? MENU_ROLE_ACCELERATORS[it.role.toLowerCase()] : undefined
      if (role) out.push(role)
      if (it.submenu) walk(it.submenu.items)
    }
  }
  if (menu) walk(menu.items)
  return out
}

/**
 * whether a key belongs to the app, so no extension command may take it: a swyr binding, an Edit-menu or system key
 * (RESERVED_APP_KEYS), or any key of the app menu as built
 */
export function appKeyFor(accelerator: string): boolean {
  return Boolean(swyrBindingFor(accelerator)) || isReservedAccelerator(accelerator, appMenuKeys())
}

/** the extension layer's keyboard commands (src/main/extensions/api/commands.ts) */
export function setExtensionKeys(handler: ExtensionKeyHandler | null): void {
  extensionKeys = handler
}

/** whether a key press is the accelerator (Electron syntax, normalized by parseAccelerator) */
export function inputMatches(m: Pick<Matcher, 'meta' | 'ctrl' | 'alt' | 'shift' | 'code'>, input: Input): boolean {
  return m.code === input.code && m.meta === input.meta && m.ctrl === input.control && m.alt === input.alt && m.shift === input.shift
}

export type SetResult = { ok: true; accelerator: string } | { ok: false; error: string; conflict?: { id: string; title: string } }

export class Shortcuts {
  bindings: Binding[] = []
  private raw: Matcher[] = []
  /** while the Settings recorder listens, no shortcut fires */
  paused = false

  constructor(private readonly core: Core) {
    this.reloadBindings()
  }

  reloadBindings(): void {
    // the keys of spaces are free, and not listed, while spaces are off
    const s = this.core.store.state
    this.bindings = resolveBindings(s.settings.shortcuts).filter((b) => isOffered(b.command, spacesOn(s)))
    liveBindings = this.bindings
    this.raw = this.bindings
      .filter((b) => b.accelerator)
      .map((b) => parseAccelerator(b.accelerator, b))
  }

  /** after a change: rebuild the key table and the menu bar now, not on the next broadcast */
  private applied(): void {
    this.reloadBindings()
    this.core.menu.refresh()
  }

  /** the first binding of a command (optionally with a payload) */
  accelerator(command: string, payload?: unknown): Binding | undefined {
    const key = payload === undefined ? undefined : JSON.stringify(payload)
    return this.bindings.find(
      (b) => b.command === command && (key === undefined ? b.payload === undefined : JSON.stringify(b.payload) === key)
    )
  }

  /** a binding by its id (for a menu item of a second key that shares another binding's action) */
  byId(id: string): Binding | undefined {
    return this.bindings.find((b) => b.id === id)
  }

  /**
   * `page` is true for a tab's contents: a pageFirst binding is then left to the page, and the menu accelerator
   * runs it only if the page does not handle the key
   */
  handleInput(event: Event, input: Input, w: SwyrWindow, page = false): void {
    if (input.type !== 'keyDown' || this.paused) return
    for (const m of this.raw) {
      if (inputMatches(m, input)) {
        const action = bindingAction(m.binding)
        // a binding whose command is not available in this build leaves the key to the page
        if (!this.core.commands.has(action.command)) return
        if (page && m.binding.pageFirst && !m.binding.raw) return
        event.preventDefault()
        void this.core.commands.run(action.command, action.payload, w).catch((err) => console.error('[swyr]', err))
        return
      }
    }
    // no swyr binding uses the key: an extension's keyboard command may
    if (!input.isAutoRepeat && extensionKeys) {
      let ran = false
      try {
        ran = extensionKeys(input, w)
      } catch (err) {
        console.error('[swyr]', err)
      }
      if (ran) event.preventDefault()
    }
  }

  /** every binding with its current and default accelerator */
  list(): ShortcutEntry[] {
    const overrides = this.core.store.state.settings.shortcuts ?? {}
    const defaults = new Map(DEFAULT_BINDINGS.map((b) => [b.id, b.accelerator]))
    return this.bindings.map((b) => ({
      id: b.id,
      command: b.command,
      accelerator: b.accelerator,
      default: defaults.get(b.id) ?? b.accelerator,
      ...(b.payload !== undefined ? { payload: b.payload } : {}),
      title: bindingTitle(b),
      overridden: Boolean(overrides[b.id])
    }))
  }

  /** the binding that already uses an accelerator (bindings of the same action do not conflict) */
  conflict(id: string, accelerator: string): Binding | undefined {
    // a key for a command of spaces is checked against every command, also while spaces are off (a data import has such keys)
    const all = resolveBindings(this.core.store.state.settings.shortcuts)
    const target = all.find((b) => b.id === id)
    const norm = normalizeAccelerator(accelerator)
    if (!target || !norm) return undefined
    const action = JSON.stringify(bindingAction(target))
    return (isSpaceCommand(target.command) ? all : this.bindings).find(
      (b) =>
        b.id !== id &&
        normalizeAccelerator(b.accelerator) === norm &&
        JSON.stringify(bindingAction(b)) !== action
    )
  }

  set(id: string, accelerator: string): SetResult {
    const target = DEFAULT_BINDINGS.find((b) => b.id === id)
    if (!target) return { ok: false, error: `No shortcut called ${id}.` }
    const norm = normalizeAccelerator(accelerator)
    if (!norm) return { ok: false, error: 'That is not a key combination.' }
    const hasModifier = /(^|\+)(cmd|ctrl|alt)\+/.test(norm)
    if (!hasModifier && !/(^|\+)f\d{1,2}$/.test(norm)) return { ok: false, error: 'Shortcuts need Command, Control or Option (or a function key).' }
    const other = this.conflict(id, accelerator)
    if (other) return { ok: false, error: `Already used by ${bindingTitle(other)}.`, conflict: { id: other.id, title: bindingTitle(other) } }
    const isDefault = normalizeAccelerator(target.accelerator) === norm
    this.core.store.update((s) => {
      const next = { ...(s.settings.shortcuts ?? {}) }
      if (isDefault) delete next[id]
      else next[id] = accelerator
      s.settings.shortcuts = next
    })
    this.applied()
    return { ok: true, accelerator: isDefault ? target.accelerator : accelerator }
  }

  reset(id?: string): boolean {
    if (id && !DEFAULT_BINDINGS.some((b) => b.id === id)) return false
    this.core.store.update((s) => {
      if (!id) s.settings.shortcuts = {}
      else {
        const next = { ...(s.settings.shortcuts ?? {}) }
        delete next[id]
        s.settings.shortcuts = next
      }
    })
    this.applied()
    return true
  }
}
