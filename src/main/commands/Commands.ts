// The command registry: every user action is a named command with a payload.
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { NOT_IN_PRIVATE_WINDOWS, isSpaceCommand } from '@shared/commands'
import { spaceById, spacesOn } from '@shared/ops'

export interface CommandContext {
  core: Core
  /** the window the command runs in (undefined only when no window is open) */
  w: SwyrWindow | undefined
}

/** a tab of another profile was asked for while spaces are off (makeItem refuses it): the person sees the message */
export class WrongProfile extends Error {
  constructor() {
    super('That tab belongs to another profile, so it was not opened.')
  }
}

export type CommandHandler = (ctx: CommandContext, payload: Record<string, unknown>) => unknown | Promise<unknown>

export class Commands {
  private readonly handlers = new Map<string, CommandHandler>()

  /** throw on a name registered twice (test runs and development builds) */
  private readonly strict: boolean

  private readonly core: Core

  constructor(core: Core) {
    this.core = core
    // test runs, and development (electron-vite's dev server gives the renderer address)
    this.strict = Boolean(core.test) || process.env.SWYR_TEST === '1' || Boolean(process.env.ELECTRON_RENDERER_URL)
  }

  /**
   * adds a command. A name registered twice is a mistake (the later one silently won and the earlier became dead
   * code): test runs and development builds throw, and a release build says so loudly and keeps the later one.
   * A deliberate change of an existing command goes through wrap()
   */
  register(name: string, handler: CommandHandler): void {
    if (this.handlers.has(name)) {
      const msg = `command registered twice: ${name}`
      if (this.strict) throw new Error(msg)
      console.error(`[swyr] ${msg}`)
    }
    this.handlers.set(name, handler)
  }

  /** replaces a registered command with one built around it (the old handler is passed in); false when there is none */
  wrap(name: string, make: (previous: CommandHandler) => CommandHandler): boolean {
    const previous = this.handlers.get(name)
    if (!previous) return false
    this.handlers.set(name, make(previous))
    return true
  }

  has(name: string): boolean {
    return this.handlers.has(name)
  }

  names(): string[] {
    return [...this.handlers.keys()]
  }

  async run(name: string, payload?: unknown, w?: SwyrWindow): Promise<unknown> {
    const handler = this.handlers.get(name)
    if (!handler) throw new Error(`unknown command: ${name}`)
    const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const win = w && !w.gone() ? w : this.core.current()
    // spaces are off: nothing makes, shows, changes or switches them, whichever menu, key or page asks
    if (isSpaceCommand(name) && !spacesOn(this.core.store.state)) return false
    // a private window never makes, orders, deletes or switches to regular spaces or profiles, from any menu, key or call
    if (win?.incognito && NOT_IN_PRIVATE_WINDOWS.includes(name)) return false
    // a private window whose own space is gone makes nothing more (it would land in a regular space); it can only close
    if (win?.incognito && !spaceById(this.core.store.state, win.privateSpaceId) && name !== 'window.close') return false
    try {
      return await handler({ core: this.core, w: win }, p)
    } catch (err) {
      if (!(err instanceof WrongProfile)) throw err
      win?.toast(err.message)
      return false
    }
  }
}
