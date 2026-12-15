// The sidebar row for a network sign-in page (captive portal): "Sign in to network" opens it in an ordinary tab.
// Quiet on purpose: no pop-up, no window, nothing that takes focus; the x hides it until the network changes.
import { useEffect, type ReactNode } from 'react'
import { Wifi, X } from 'lucide-react'
import { invoke } from '../common/store'
import { startPlatformSync, usePlatform } from './urlrow/platform'

export function CaptiveBar(): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const portal = usePlatform((s) => s.p?.captivePortal)
  if (!portal) return null
  let host = ''
  try {
    host = new URL(portal.url).host
  } catch {
    /* shown without a host */
  }
  return (
    <div className="mb-1 flex min-h-10 shrink-0 items-center gap-1.5 rounded-[10px] bg-[var(--field)] py-1 pl-2 pr-1" data-captive-portal>
      <Wifi size={16} strokeWidth={1.9} className="shrink-0" />
      <button
        className="min-w-0 flex-1 text-left text-[13px] font-medium leading-snug"
        title={host ? `This network wants you to sign in (${host})` : 'This network wants you to sign in'}
        onClick={() => invoke('network.captiveSignIn')}
      >
        Sign in to network
      </button>
      <button className="icon-btn" title="Hide" aria-label="Hide" onClick={() => invoke('network.captiveDismiss')}>
        <X size={15} strokeWidth={2} />
      </button>
    </div>
  )
}
