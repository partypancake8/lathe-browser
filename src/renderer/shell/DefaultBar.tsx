// The sidebar row after another app took the default browser setting from swyr: one click asks macOS to give it back
// (macOS shows its own question), the x hides it until swyr is the default again. Quiet: no pop-up, no window.
import { useEffect, type ReactNode } from 'react'
import { Globe, X } from 'lucide-react'
import { invoke } from '../common/store'
import { startPlatformSync, usePlatform } from './urlrow/platform'

export function DefaultBar(): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const lost = usePlatform((s) => s.p?.defaultBrowserLost)
  if (!lost) return null
  return (
    <div className="mb-1 flex min-h-10 shrink-0 items-center gap-1.5 rounded-[10px] bg-[var(--field)] py-1 pl-2 pr-1" data-default-browser-lost>
      <Globe size={16} strokeWidth={1.9} className="shrink-0" />
      <button
        className="min-w-0 flex-1 text-left text-[13px] font-medium leading-snug"
        title="Another app became your default browser. Click to make lathe the default again."
        onClick={() => invoke('browser.makeDefault')}
      >
        Make lathe the default browser again
      </button>
      <button className="icon-btn" title="Not now" aria-label="Not now" onClick={() => invoke('browser.dismissDefault')}>
        <X size={15} strokeWidth={2} />
      </button>
    </div>
  )
}
