// chrome.privacy.services (passwordSavingEnabled, autofillEnabled, autofillAddressEnabled,
// autofillCreditCardEnabled) for extensions with the "privacy" permission. swyr has no password saving and no form
// autofill of its own, so each setting's value is always false: a password manager that turns them off finds them
// off, and one that asks finds nothing to compete with. set and clear resolve and are remembered for the session as
// Chrome reports them (levelOfControl "controlled_by_this_extension" once this extension set it,
// "controlled_by_other_extensions" when another one did, else "controllable_by_this_extension"), and onChange tells
// the extensions listening. The library's own placeholders never answered (a get with a callback hung).
import type { Session } from 'electron'
import { apiHandler, isRecord, type LibraryContext } from './common'

export const PRIVACY_SERVICES = ['passwordSavingEnabled', 'autofillEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled'] as const
type Service = (typeof PRIVACY_SERVICES)[number]
const isService = (v: unknown): v is Service => typeof v === 'string' && (PRIVACY_SERVICES as readonly string[]).includes(v)

export class PrivacyApi {
  /** per profile session: the extension that last set each setting */
  private readonly controllers = new Map<Session, Map<Service, string>>()

  private details(ses: Session, name: Service, extensionId: string): { value: false; levelOfControl: string } {
    const by = this.controllers.get(ses)?.get(name)
    const levelOfControl = by === extensionId ? 'controlled_by_this_extension' : by ? 'controlled_by_other_extensions' : 'controllable_by_this_extension'
    return { value: false, levelOfControl }
  }

  install(ctx: LibraryContext): void {
    const ses = ctx.session
    const mine = new Map<Service, string>()
    this.controllers.set(ses, mine)
    const r = ctx.router
    const P = 'privacy'
    const changed = (name: Service): void => {
      const listeners = (r as unknown as { listeners?: Map<string, Array<{ extensionId: string }>> }).listeners
      const event = `privacy.services.${name}.onChange`
      for (const id of new Set((listeners?.get(event) ?? []).map((l) => l.extensionId))) r.sendEvent(id, event, this.details(ses, name, id))
    }
    const service = (name: unknown): Service => {
      if (!isService(name)) throw new Error('Unknown privacy setting.')
      return name
    }
    apiHandler(r, 'privacy.swyrGet', (e, name) => this.details(ses, service(name), e.extension.id), P)
    apiHandler(r, 'privacy.swyrSet', (e, name, details) => {
      const n = service(name)
      if (!isRecord(details) || typeof details.value !== 'boolean') throw new Error("Error at parameter 'details': Error at property 'value': Invalid type: expected boolean.")
      mine.set(n, e.extension.id)
      changed(n)
      return undefined
    }, P)
    apiHandler(r, 'privacy.swyrClear', (e, name) => {
      const n = service(name)
      if (mine.get(n) === e.extension.id) {
        mine.delete(n)
        changed(n)
      }
      return undefined
    }, P)
    ses.extensions.on('extension-unloaded', (_e, ext) => {
      for (const [n, id] of [...mine]) {
        if (id !== ext.id) continue
        mine.delete(n)
        changed(n)
      }
    })
  }
}
