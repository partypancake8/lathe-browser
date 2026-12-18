// Privacy signals: every request swyr sends carries Global Privacy Control (Sec-GPC: 1) and, when the person turns it
// on in Settings, Do Not Track (DNT: 1); pages see navigator.globalPrivacyControl (true) and navigator.doNotTrack.
// Profile sessions get the headers from the built-in request extension's network rule (adblock/requestExtension.ts),
// private windows from their session hook (profiles/ChromeIdentity.ts); the page preload asks swyr:privacy.
import type { Header } from '../adblock/requestExtension'
import { refreshPrivacyRules } from '../adblock/requestExtension'
import { setExtraRequestHeaders } from '../profiles/ChromeIdentity'
import { onSync } from '../security/IpcGuard'
import type { Core } from '../windows/WindowManager'

let dnt: () => boolean = () => false

/** the privacy headers of every request, as the request extension sets them */
export function privacyHeaderList(): Header[] {
  return [{ name: 'Sec-GPC', value: '1' }, ...(dnt() ? [{ name: 'DNT', value: '1' }] : [])]
}

let started = false

export function startPrivacySignals(core: Core): void {
  if (started) return
  started = true
  dnt = () => core.store.state.settings.doNotTrack === true
  setExtraRequestHeaders(() => Object.fromEntries(privacyHeaderList().map((h) => [h.name, h.value])))
  // the page preload, before page scripts run: whether to report Do Not Track (GPC is always on)
  onSync('swyr:privacy', ['webPage'], () => ({ dnt: dnt() }))
  let last = dnt()
  core.store.onChange(() => {
    const now = dnt()
    if (now === last) return
    last = now
    refreshPrivacyRules()
  })
}
