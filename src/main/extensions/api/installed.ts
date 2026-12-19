// runtime.onInstalled and runtime.onStartup. The engine loads extensions without installing them and fires neither, so
// an extension that sets itself up in onInstalled (remembers the tab in front, writes its defaults, opens a welcome
// page) was never set up: its popup asked its worker about the tab in front, which the worker never learned. swyr
// fires them itself, as Chrome does:
//  - onInstalled with reason "install" when an extension loads for the first time in a profile (no saved setting for it
//    yet), and with reason "update" and the previous version on the first load of another version than the one saved
//    with its setting, in this run or after a restart. Turning an extension off and on fires nothing.
//  - onStartup once per extension per browser start: for each extension the profile loads as it starts (not one
//    installed then, not one turned on later, not a service worker waking up again).
// The background context (service worker or background page) asks for each event once, with its first listener (the
// extension preload, src/preload/extensionApiWorld.ts); an event goes to it once.
import type { Session, WebContents } from 'electron'
import { apiHandler, type ApiEvent, type LibraryContext } from './common'

export interface InstalledDetails {
  reason: 'install' | 'update'
  previousVersion?: string
}

export class InstalledEvents {
  /** the onInstalled event each extension has not heard yet, per profile session */
  private readonly pending = new WeakMap<Session, Map<string, InstalledDetails>>()
  /** the extensions that have not heard this start's onStartup yet, per profile session */
  private readonly startups = new WeakMap<Session, Set<string>>()
  /** profile sessions loading their extensions as the browser starts */
  private readonly starting = new WeakSet<Session>()

  install(ctx: LibraryContext): void {
    apiHandler(ctx.router, 'runtime.swyrInstalledEvent', (e) => this.take(e, ctx.session))
    apiHandler(ctx.router, 'runtime.swyrStartupEvent', (e) => this.takeStartup(e, ctx.session))
    ctx.session.extensions.on('extension-unloaded', (_e, ext) => {
      this.pending.get(ctx.session)?.delete(ext.id)
      this.startups.get(ctx.session)?.delete(ext.id)
    })
  }

  /** a profile session starts (true) or has loaded the extensions it starts with (false) */
  setStarting(ses: Session, starting: boolean): void {
    if (starting) this.starting.add(ses)
    else this.starting.delete(ses)
  }

  /**
   * an extension finished loading in a session; isNew: the profile had no saved setting for it before; saved: the
   * version saved with its setting (none for a setting saved before versions were)
   */
  loaded(ses: Session, ext: Electron.Extension, isNew: boolean, saved: string | undefined): void {
    let details: InstalledDetails | null = null
    if (isNew) details = { reason: 'install' }
    else if (saved !== undefined && saved !== ext.version) details = { reason: 'update', previousVersion: saved }
    if (details) {
      let pending = this.pending.get(ses)
      if (!pending) this.pending.set(ses, (pending = new Map()))
      pending.set(ext.id, details)
    }
    if (!isNew && this.starting.has(ses)) {
      let startups = this.startups.get(ses)
      if (!startups) this.startups.set(ses, (startups = new Set()))
      startups.add(ext.id)
    }
  }

  private static background(e: ApiEvent): boolean {
    return e.type === 'service-worker' || (e.sender as unknown as Partial<WebContents>).getType?.() === 'backgroundPage'
  }

  /** the onInstalled event for the caller's extension, once, and only to its service worker or background page */
  private take(e: ApiEvent, ses: Session): InstalledDetails | null {
    if (!InstalledEvents.background(e)) return null
    const pending = this.pending.get(ses)
    const details = pending?.get(e.extension.id) ?? null
    if (details) pending!.delete(e.extension.id)
    return details
  }

  /** whether the caller's extension has this start's onStartup to hear (once, only its background context) */
  private takeStartup(e: ApiEvent, ses: Session): boolean {
    if (!InstalledEvents.background(e)) return false
    return this.startups.get(ses)?.delete(e.extension.id) ?? false
  }
}
