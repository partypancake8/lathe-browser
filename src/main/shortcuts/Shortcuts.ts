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
// The keys that also type or edit text (Option+1, Ctrl+N: isFieldKey) are left to a text field that has the keyboard
// (FieldFocus.ts), and to a page that has not said yet whether it is in one: that press then runs nothing. Such a key can
// come back from a slow page much later and is then offered to the menu bar.
// A key with Control or Option and without Cmd that the handler passed to a page runs no command of the menu bar, however
// late it comes back: see `passed`. (Keys with Cmd that the handler passes, for example the pageFirst keys, are the menu
// bar's when the page leaves them.)
// A key is known by the character it types, as the menu bar knows it, not by its place (keys.ts).
import { app, Menu, systemPreferences, type Event, type Input, type MenuItem, type WebContents } from 'electron'
import type { ShortcutEntry } from '@shared/types'
import { spacesOn } from '@shared/ops'
import { DEFAULT_BINDINGS, MENU_ROLE_ACCELERATORS, bindingAction, bindingTitle, isFieldKey, isOffered, isSpaceCommand, isReservedAccelerator, normalizeAccelerator, resolveBindings, type Binding } from '@shared/commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { FieldFocus } from './FieldFocus'
import { Layout, findShortcut, parseAccelerator, pressIs, type Matcher } from './keys'

export { parseAccelerator }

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

/** the keyboard layout as the keys pressed so far show it */
const layout = new Layout()

/** whether a key press is the accelerator (Electron syntax, normalized by parseAccelerator) */
export function inputMatches(m: Omit<Matcher, 'binding'>, input: Input): boolean {
  return pressIs(m, layout, input)
}

/** a key press as if made on a US keyboard, for the Settings recorder: its code is that of the key that types the character */
export function onUsKeyboard(input: Input): Input {
  return { ...input, code: layout.codes(input)[0] ?? input.code }
}

export type SetResult = { ok: true; accelerator: string } | { ok: false; error: string; conflict?: { id: string; title: string } }

export class Shortcuts {
  bindings: Binding[] = []
  private raw: Matcher[] = []
  /** while the Settings recorder listens, no shortcut fires */
  paused = false
  private readonly fields = new FieldFocus()
  /** the contents each key press is for */
  private readonly from = new WeakMap<Event, WebContents>()
  /**
   * contents that handleInput passed a key to with Option or Control and without Cmd, for example a text key (isFieldKey).
   * It can still come back from there, however late. Each of these contents is, at any time, either `open`, and then the
   * menu bar's items for such keys refuse (menuMayRun), or has its menu shortcuts off, so what comes back from it does not
   * reach the menu bar. The next key going down in it opens it; the focus coming back does not. (With them off, a key with
   * Cmd that is still on its way back is lost to the menu bar too)
   */
  private readonly passed = new WeakSet<WebContents>()
  /** the contents the last key went down in, until it loses the focus */
  private open: WebContents | undefined
  /**
   * by the code of a key held down: whether it runs its shortcut. Decided as the key goes down, for all its repeats: one
   * that was left to the page stays with the page
   */
  private readonly presses = new Map<string, boolean>()

  constructor(private readonly core: Core) {
    this.reloadBindings()
    // another keyboard layout was chosen: what the keys typed is out of date
    systemPreferences.subscribeNotification('com.apple.Carbon.TISNotifySelectedKeyboardInputSourceChanged', () => layout.clear())
    // before any handleInput of the contents
    app.on('web-contents-created', (_e, wc) => {
      wc.on('before-input-event', (e, input) => {
        this.fields.key(wc, input)
        if (!(input.type === 'keyDown' && input.isAutoRepeat)) this.presses.delete(input.code)
        if (input.type !== 'keyDown') return
        this.from.set(e, wc)
        if (this.open !== wc) {
          this.shut()
          this.open = wc
          if (this.passed.has(wc)) wc.setIgnoreMenuShortcuts(false)
        }
        layout.learn(input)
      })
      wc.on('before-mouse-event', (_ev, mouse) => {
        if (mouse.type === 'mouseDown' || mouse.type === 'mouseUp') this.fields.mouse(wc, mouse.type === 'mouseDown')
      })
      wc.on('focus', () => this.fields.focused(wc))
      wc.on('blur', () => {
        this.fields.forget(wc)
        if (this.open === wc) this.shut()
      })
      wc.on('did-start-navigation', (d) => {
        if (d.isMainFrame && !d.isSameDocument) this.fields.forget(wc)
      })
      wc.on('did-frame-navigate', () => this.fields.forget(wc))
    })
  }

  /** closes the open contents. If in `passed`, no key that comes back from it reaches the menu bar until one goes down there */
  private shut(): void {
    const wc = this.open
    this.open = undefined
    if (wc && !wc.isDestroyed() && this.passed.has(wc)) wc.setIgnoreMenuShortcuts(true)
  }

  /** whether the menu bar may run a key with Option or Control and without Cmd that reached it, see `passed` */
  menuMayRun(): boolean {
    return !this.open || this.open.isDestroyed() || !this.passed.has(this.open)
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
    if (input.type !== 'keyDown') return
    const from = this.from.get(event)
    this.decide(event, input, w, page, from)
    const modifier = input.key === 'Alt' || input.key === 'Control' || input.key === 'Shift'
    if (from && !event.defaultPrevented && !modifier && (input.alt || input.control) && !input.meta) this.passed.add(from)
  }

  /** runs what the key is bound to and keeps the key from the page, or leaves it to the page */
  private decide(event: Event, input: Input, w: SwyrWindow, page: boolean, from: WebContents | undefined): void {
    if (this.paused) return
    const m = findShortcut(this.raw, layout, input)
    if (m) {
      const action = bindingAction(m.binding)
      // a binding whose command is not available in this build leaves the key to the page
      if (!this.core.commands.has(action.command)) return
      if (page && m.binding.pageFirst && !m.binding.raw) return
      if (from && isFieldKey(m.binding.accelerator)) {
        const run = input.isAutoRepeat ? this.presses.get(input.code) === true : this.fields.now(from) === false
        this.presses.set(input.code, run)
        // the field's key, or not known: this press runs nothing, now or later
        if (!run) return
      }
      event.preventDefault()
      void this.core.commands.run(action.command, action.payload, w).catch((err) => console.error('[swyr]', err))
      return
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
