// Extension keyboard commands: the manifest's "commands" with a suggested_key, routed through swyr's shortcut
// system (Shortcuts.handleInput offers a key here only when no swyr binding uses it, so a swyr binding always wins).
// A key runs, for the window's tab in front and its profile's extensions:
//   _execute_action (_execute_browser_action, _execute_page_action): a click on the extension's toolbar button
//   _execute_side_panel: opens the extension's side panel
//   any other name: chrome.commands.onCommand(name, tab)
// Each counts as a user action on the extension (activeTab on the tab, one call that needs one). Two extensions that ask
// for the same key: the one loaded first keeps it, as in Chrome. No extension gets a key of the app: a swyr binding,
// an Edit-menu or system key, any key of the app menu as built (appKeyFor), or a key that edits text or switches the
// input source (Command or Option with the arrows or Delete, the Control text keys, Option with a key that types a
// character, Control+Space...: isTextEditingKey in src/shared/commands.ts). As in Chrome, a key must use Command
// (Ctrl), Control (MacCtrl) or Option (Alt), with Shift if it likes, or be a media key; a bare or Shift-only key is
// refused.
import type { Input, Session, WebContents } from 'electron'
import { acceleratorLabel } from '@shared/commands'
import { parseAccelerator, inputMatches, appKeyFor } from '../../shortcuts/Shortcuts'
import type { ApiWindow } from './host'

export interface ExtensionCommand {
  name: string
  description: string
  /** Electron accelerator syntax, or '' when the command has no key (or its key is not usable) */
  accelerator: string
}

const MEDIA_KEYS: Record<string, string> = {
  medianexttrack: 'MediaTrackNext',
  mediaprevtrack: 'MediaTrackPrevious',
  mediaplaypause: 'MediaPlayPause',
  mediastop: 'MediaStop'
}
const NAMED_KEYS: Record<string, string> = {
  comma: ',',
  period: '.',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  space: 'Space',
  insert: 'Insert',
  delete: 'Delete',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right'
}

/**
 * a Chrome suggested_key ("Ctrl+Shift+Y", "Command+Shift+Y", "MacCtrl+Shift+Y", "Alt+Comma", "MediaPlayPause") as
 * an Electron accelerator for the Mac: Ctrl and Command are the Command key, MacCtrl is Control. Null when Chrome
 * would refuse it (no Ctrl, Command, MacCtrl or Alt, a key it does not allow, two keys).
 */
export function suggestedKeyAccelerator(key: unknown): string | null {
  if (typeof key !== 'string' || !key.trim() || key.length > 64) return null
  const mods = new Set<string>()
  let main = ''
  for (const raw of key.split('+').map((p) => p.trim())) {
    const p = raw.toLowerCase()
    if (p === 'ctrl' || p === 'command') mods.add('Cmd')
    else if (p === 'macctrl') mods.add('Ctrl')
    else if (p === 'alt') mods.add('Alt')
    else if (p === 'shift') mods.add('Shift')
    else if (main) return null
    else if (/^[a-z0-9]$/.test(p)) main = raw.toUpperCase()
    else if (NAMED_KEYS[p]) main = NAMED_KEYS[p]
    else if (MEDIA_KEYS[p]) main = MEDIA_KEYS[p]
    else return null
  }
  if (!main) return null
  const media = Object.values(MEDIA_KEYS).includes(main)
  if (media) return mods.size ? null : main
  if (!mods.has('Cmd') && !mods.has('Ctrl') && !mods.has('Alt')) return null
  // Chrome refuses Ctrl+Alt (Command+Option here): it is AltGr on many keyboards
  if (mods.has('Cmd') && mods.has('Alt')) return null
  return [...['Ctrl', 'Alt', 'Shift', 'Cmd'].filter((m) => mods.has(m)), main].join('+')
}

/** the commands a manifest declares, with the Mac key each one asks for */
export function manifestCommands(manifest: unknown): ExtensionCommand[] {
  const cmds = (manifest as { commands?: unknown } | undefined)?.commands
  if (!cmds || typeof cmds !== 'object' || Array.isArray(cmds)) return []
  const out: ExtensionCommand[] = []
  for (const [name, d] of Object.entries(cmds as Record<string, unknown>)) {
    const det = (d && typeof d === 'object' ? d : {}) as { description?: unknown; suggested_key?: unknown }
    const sk = det.suggested_key
    const key = typeof sk === 'string' ? sk : sk && typeof sk === 'object' ? ((sk as Record<string, unknown>).mac ?? (sk as Record<string, unknown>).default) : undefined
    out.push({ name, description: typeof det.description === 'string' ? det.description : '', accelerator: suggestedKeyAccelerator(key) ?? '' })
  }
  return out
}

const matcherOf = (accelerator: string): ReturnType<typeof parseAccelerator> => parseAccelerator(accelerator, { id: '', command: '', accelerator })

export type CommandRunner = (ses: Session, extensionId: string, name: string, tab: WebContents, w: ApiWindow) => void

export class ExtensionCommands {
  /** per session: the keys its extensions ask for, read again once one loads or unloads */
  private readonly asked = new WeakMap<Session, { keys: ReturnType<typeof parseAccelerator>[] | null }>()

  constructor(private readonly run: CommandRunner) {}

  /**
   * whether an extension of the session asks for this key at all. Every key press no swyr binding uses comes here,
   * plain typing included, so it reads no manifest and no menu: who really gets the key (effective) is worked out only
   * for a key someone asked for.
   */
  private askedFor(ses: Session, input: Input): boolean {
    // a command's key always has Command, Control or Option, or is a media key (suggestedKeyAccelerator)
    if (!input.meta && !input.control && !input.alt && !input.code.startsWith('Media')) return false
    let a = this.asked.get(ses)
    if (!a) {
      const made: { keys: ReturnType<typeof parseAccelerator>[] | null } = { keys: null }
      this.asked.set(ses, (a = made))
      ses.extensions.on('extension-loaded', () => (made.keys = null))
      ses.extensions.on('extension-unloaded', () => (made.keys = null))
    }
    a.keys ??= ses.extensions
      .getAllExtensions()
      .flatMap((ext) => manifestCommands(ext.manifest))
      .filter((c) => c.accelerator)
      .map((c) => matcherOf(c.accelerator))
    return a.keys.some((k) => inputMatches(k, input))
  }

  /** the key each command of an extension actually has in swyr: none when the app or an earlier extension holds it */
  effective(ses: Session): Map<string, ExtensionCommand[]> {
    const taken = new Set<string>()
    const out = new Map<string, ExtensionCommand[]>()
    for (const ext of ses.extensions.getAllExtensions()) {
      const list = manifestCommands(ext.manifest).map((c) => {
        if (!c.accelerator) return c
        const k = c.accelerator.toLowerCase()
        if (taken.has(k) || appKeyFor(c.accelerator)) return { ...c, accelerator: '' }
        taken.add(k)
        return c
      })
      if (list.length) out.set(ext.id, list)
    }
    return out
  }

  /** a key press no swyr binding uses, in window w: true when an extension command ran */
  handleKey(input: Input, w: ApiWindow): boolean {
    if (input.type !== 'keyDown' || w.closed) return false
    const tab = w.activeContents()
    if (!tab || tab.isDestroyed()) return false
    const ses = tab.session
    if (!this.askedFor(ses, input)) return false
    for (const [extensionId, list] of this.effective(ses)) {
      for (const c of list) {
        if (!c.accelerator) continue
        if (!inputMatches(matcherOf(c.accelerator), input)) continue
        this.run(ses, extensionId, c.name, tab, w)
        return true
      }
    }
    return false
  }

  /** chrome.commands.getAll: each command with the key it has in swyr, in Chrome's notation */
  getAll(ses: Session, extensionId: string): Array<{ name: string; description: string; shortcut: string }> {
    const list = this.effective(ses).get(extensionId) ?? []
    return list.map((c) => ({ name: c.name, description: c.description, shortcut: c.accelerator ? acceleratorLabel(c.accelerator) : '' }))
  }
}
