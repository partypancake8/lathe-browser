// The command registry: every user action is a named command with a payload.
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { NOT_IN_PRIVATE_WINDOWS } from '@shared/commands'
import { spaceById } from '@shared/ops'

export interface CommandContext {
  core: Core
  /** the window the command runs in (undefined only when no window is open) */
  w: SwyrWindow | undefined
}

export type CommandHandler = (ctx: CommandContext, payload: Record<string, unknown>) => unknown | Promise<unknown>

export class Commands {
  private readonly handlers = new Map<string, CommandHandler>()

  constructor(private readonly core: Core) {}

  register(name: string, handler: CommandHandler): void {
    this.handlers.set(name, handler)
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
    const win = w && !w.closed ? w : this.core.current()
    // a private window never makes, orders, deletes or switches to regular spaces or profiles, from any menu, key or call
    if (win?.incognito && NOT_IN_PRIVATE_WINDOWS.includes(name)) return false
    // a private window whose own space is gone makes nothing more (it would land in a regular space); it can only close
    if (win?.incognito && !spaceById(this.core.store.state, win.privateSpaceId) && name !== 'window.close') return false
    return handler({ core: this.core, w: win }, p)
  }
}
