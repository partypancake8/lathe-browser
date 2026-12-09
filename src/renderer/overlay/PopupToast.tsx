// The Pop-up blocked toast: the blocked pop-up can still be opened once, or pop-ups allowed on the site for good
// (stored in Site Settings as Pop-ups: Allow, where it can be reset).
import type { ReactNode } from 'react'
import { ExternalLink, ShieldCheck } from 'lucide-react'
import type { BlockedPopup } from '@shared/types'
import { invoke } from '../common/store'

export function PopupToast({ message, popup }: { message: string; popup: BlockedPopup }): ReactNode {
  const button = 'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] font-semibold hover:brightness-110'
  return (
    <div className="flex h-full items-center justify-center p-1">
      <div
        role="status"
        className="flex items-center gap-2 rounded-full bg-[var(--fg)] py-1.5 pl-4 pr-1.5 text-[13px] font-semibold text-(color:--card)"
        style={{ boxShadow: 'var(--shadow)' }}
      >
        <span className="shrink-0">{message}</span>
        <button type="button" className={`${button} bg-(color:--card) text-[var(--fg)]`} onClick={() => void invoke('popup.openBlocked', { id: popup.id })}>
          <ExternalLink size={14} strokeWidth={2.2} />
          Open
        </button>
        {popup.host && (
          <button
            type="button"
            title={`Always allow pop-ups on ${popup.host}`}
            className={`${button} bg-(color:--card) text-[var(--fg)]`}
            onClick={() => void invoke('popup.allowSite', { id: popup.id })}
          >
            <ShieldCheck size={14} strokeWidth={2.2} />
            Always allow on this site
          </button>
        )}
      </div>
    </div>
  )
}
