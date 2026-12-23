// Modal dialogs drawn by the overlay: rename (favorites and any item), confirm space delete, confirm archive clear,
// and the questions pages ask (leave a page that wants to stay, sign in to a site, alert, confirm and prompt).
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { DialogOverlay, ViewState } from '@shared/types'
import { itemTitle, spaceCounts } from '@shared/ops'
import { isCommitEnter } from '@shared/keys'
import { Favicon } from '../../common/Favicon'
import { invoke } from '../../common/store'
import { LiveFolderEditor } from '../../shell/sidebar/LiveFolderRow' // round 3b
import { useArmGuard } from '../../common/armGuard'

function Card({ title, children, onClose, armed }: { title: string; children: ReactNode; onClose: () => void; armed?: boolean }): ReactNode {
  return (
    <div
      className="fixed inset-0 flex items-start justify-center bg-[var(--backdrop)]"
      style={{ paddingTop: '22vh' }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="w-[360px] rounded-2xl border border-[var(--card-border)] bg-[var(--card)] p-5" style={{ boxShadow: '0 24px 48px rgba(0,0,0,0.22)' }} role="dialog" aria-label={title} data-armed={armed ? '' : undefined}>
        <div className="mb-3 text-[15px] font-semibold">{title}</div>
        {children}
      </div>
    </div>
  )
}

const btn = 'rounded-lg px-3 py-1.5 text-[13px] font-semibold hover:bg-[var(--select)]'
const primary = 'rounded-lg bg-[var(--fg)] px-3 py-1.5 text-[13px] font-semibold text-(color:--card)'
const danger = 'rounded-lg bg-[#b42318] px-3 py-1.5 text-[13px] font-semibold text-white hover:brightness-110'

function RenameDialog({ vs, itemId }: { vs: ViewState; itemId: string }): ReactNode {
  const item = vs.state.items.find((i) => i.id === itemId)
  // the name the field started with: the page title can change while the dialog is open
  const [initial] = useState(item ? itemTitle(item) : '')
  const [value, setValue] = useState(initial)
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const close = (): void => void invoke('overlay.close')
  if (!item) return null
  const save = async (): Promise<void> => {
    // a name left as it was is not written: the tab keeps following its page title, also one that changed meanwhile
    if (value.trim() !== initial.trim()) await invoke('tab.rename', { itemId: item.id, title: value })
    close()
  }
  return (
    <Card title={item.kind === 'folder' ? 'Rename Folder' : 'Rename'} onClose={close}>
      <label className="mb-4 flex h-10 items-center gap-2 rounded-lg bg-[var(--select)] px-3">
        {item.kind !== 'folder' && <Favicon item={item} size={16} />}
        <input
          ref={ref}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => isCommitEnter(e) && void save()}
          placeholder={item.title || 'Name'}
          aria-label="Name"
          className="min-w-0 flex-1 bg-transparent text-[14px] font-medium outline-none"
        />
      </label>
      {item.kind !== 'folder' && <p className="mb-4 text-[12px]">Leave it empty to use the page title.</p>}
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={close}>
          Cancel
        </button>
        <button className={primary} onClick={save}>
          Save
        </button>
      </div>
    </Card>
  )
}

function ConfirmDeleteSpace({ vs, spaceId }: { vs: ViewState; spaceId: string }): ReactNode {
  const space = vs.state.spaces.find((s) => s.id === spaceId)
  const close = (): void => void invoke('overlay.close')
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => ref.current?.focus(), [])
  if (!space) return null
  const c = spaceCounts(vs.state, space.id)
  const last = vs.state.spaces.length < 2
  return (
    <Card title={`Delete ${space.name}?`} onClose={close}>
      <p className="mb-4 text-[13px] leading-5">
        {last
          ? 'This is your only space, so it cannot be deleted.'
          : `Its ${c.pinned} pinned ${c.pinned === 1 ? 'tab' : 'tabs'} and ${c.folders} ${c.folders === 1 ? 'folder' : 'folders'} move to the Archive, and its ${c.today} Today ${c.today === 1 ? 'tab is' : 'tabs are'} closed into the Archive. You can restore any of them later, unless you clear browsing data.`}
      </p>
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={close}>
          Cancel
        </button>
        {!last && (
          <button
            ref={ref}
            className={danger}
            onClick={async () => {
              await invoke('overlay.close')
              await invoke('space.delete', { id: space.id })
            }}
          >
            Delete Space
          </button>
        )}
      </div>
    </Card>
  )
}

function ConfirmClearArchive({ vs }: { vs: ViewState }): ReactNode {
  const close = (): void => void invoke('overlay.close')
  const n = vs.state.archive.length
  return (
    <Card title="Clear the Archive?" onClose={close}>
      <p className="mb-4 text-[13px] leading-5">{`This permanently removes ${n} archived ${n === 1 ? 'tab' : 'tabs'}. It cannot be undone.`}</p>
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={close}>
          Cancel
        </button>
        <button
          className={danger}
          onClick={async () => {
            await invoke('archive.clear')
            close()
          }}
        >
          Clear Archive
        </button>
      </div>
    </Card>
  )
}

// HTTP basic or digest auth: the site (or a proxy) asks for a user name and password
function HttpAuth({ dialog }: { dialog: DialogOverlay }): ReactNode {
  // a key or click meant for the page does not answer the question as it appears
  const armed = useArmGuard(`auth ${dialog.promptId}`, { enterAfterArm: true })
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const cancel = (): void => void invoke('auth.respond', { promptId: dialog.promptId, cancel: true })
  const submit = (): void => void invoke('auth.respond', { promptId: dialog.promptId, username, password })
  const field = 'flex h-10 items-center rounded-lg bg-[var(--select)] px-3'
  const input = 'min-w-0 flex-1 bg-transparent text-[14px] font-medium outline-none'
  return (
    <Card title={dialog.proxy ? `Sign in to the proxy ${dialog.host ?? ''}` : `Sign in to ${dialog.host ?? 'this site'}`} onClose={cancel} armed={armed}>
      {dialog.realm && <p className="mb-3 break-words text-[12px] leading-5">{`The site says: ${dialog.realm}`}</p>}
      <label className={field + ' mb-3'}>
        <input ref={ref} value={username} onChange={(e) => setUsername(e.target.value)} onKeyDown={(e) => isCommitEnter(e) && submit()} placeholder="User name" aria-label="User name" autoComplete="off" spellCheck={false} className={input} />
      </label>
      <label className={field + ' mb-4'}>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => isCommitEnter(e) && submit()} placeholder="Password" aria-label="Password" autoComplete="off" className={input} />
      </label>
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={cancel} data-arm-cancel="">
          Cancel
        </button>
        <button className={primary} onClick={submit}>
          Sign In
        </button>
      </div>
    </Card>
  )
}

// a page's own alert(), confirm() or prompt(): "<site> says", the message, and OK (Cancel for confirm and prompt)
function JsDialog({ dialog }: { dialog: DialogOverlay }): ReactNode {
  // a key or click meant for the page (typing, Enter in a form) does not answer the dialog as it appears
  const armed = useArmGuard(`js ${dialog.promptId}`, { enterAfterArm: true })
  const [text, setText] = useState(dialog.defaultText ?? '')
  const [suppress, setSuppress] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const okRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (dialog.jsKind === 'prompt') {
      field.current?.focus()
      field.current?.select()
    } else okRef.current?.focus()
  }, [dialog.jsKind])
  const answer = (ok: boolean): void => void invoke('page.dialogRespond', { promptId: dialog.promptId, ok, text: ok ? text : undefined, suppress: dialog.offerSuppress === true && suppress })
  const message = dialog.message ?? ''
  const title = dialog.embedded ? (dialog.host ? `An embedded page at ${dialog.host} says` : 'An embedded page on this page says') : dialog.host ? `${dialog.host} says` : 'This page says'
  return (
    <Card title={title} onClose={() => answer(false)} armed={armed}>
      {message && <p className="mb-4 max-h-[40vh] overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-5" data-js-message>{message}</p>}
      {dialog.jsKind === 'prompt' && (
        <label className="mb-4 flex h-10 items-center rounded-lg bg-[var(--select)] px-3">
          <input
            ref={field}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => isCommitEnter(e) && answer(true)}
            aria-label="Answer"
            className="min-w-0 flex-1 bg-transparent text-[14px] font-medium outline-none"
          />
        </label>
      )}
      {dialog.offerSuppress && (
        <label className="mb-4 flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={suppress} onChange={(e) => setSuppress(e.target.checked)} aria-label="Don't let this page show more dialogs" data-js-suppress />
          {"Don't let this page show more dialogs"}
        </label>
      )}
      <div className="flex justify-end gap-2">
        {dialog.jsKind !== 'alert' && (
          <button className={btn} onClick={() => answer(false)} data-arm-cancel="">
            Cancel
          </button>
        )}
        <button ref={okRef} className={primary} onClick={() => answer(true)}>
          OK
        </button>
      </div>
    </Card>
  )
}

// Clear Browsing Data, as in Chrome: a time range and what to clear, for this window's profile
const CLEAR_RANGE_LABELS: Array<[string, string]> = [
  ['hour', 'Last hour'],
  ['day', 'Last 24 hours'],
  ['week', 'Last 7 days'],
  ['month', 'Last 4 weeks'],
  ['all', 'All time']
]
const CLEAR_KINDS: Array<[key: 'history' | 'cookies' | 'cache' | 'downloads', label: string, detail: string]> = [
  ['history', 'Browsing history', 'Pages you visited. Web pages that went to the Archive in that time are removed from it too and cannot be restored (those lathe archived by itself, only if they were used in that time).'],
  ['cookies', 'Cookies and other site data', 'Signs you out of most sites'],
  ['cache', 'Cached images and files', 'Some sites may load more slowly next time'],
  ['downloads', 'Download history', 'The list only; the files stay where they are']
]

function ClearBrowsingData(): ReactNode {
  const [range, setRange] = useState('hour')
  const [what, setWhat] = useState({ history: true, cookies: true, cache: true, downloads: true })
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLSelectElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const close = (): void => void invoke('overlay.close')
  const clear = async (): Promise<void> => {
    setBusy(true)
    await invoke('browsingData.clear', { range, ...what }).catch(() => undefined)
    close()
  }
  return (
    <Card title="Clear Browsing Data" onClose={close}>
      <label className="mb-3 flex items-center justify-between gap-3 text-[13px] font-semibold">
        Time range
        <select ref={ref} aria-label="Time range" value={range} onChange={(e) => setRange(e.target.value)} className="rounded-lg bg-[var(--select)] px-2 py-1.5 text-[13px] font-medium outline-none">
          {CLEAR_RANGE_LABELS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <div className="mb-4 flex flex-col gap-2">
        {CLEAR_KINDS.map(([key, label, detail]) => (
          <label key={key} className="flex items-start gap-2.5 text-[13px]">
            <input type="checkbox" className="mt-0.5" aria-label={label} checked={what[key]} onChange={(e) => setWhat({ ...what, [key]: e.target.checked })} />
            <span>
              <span className="block font-semibold">{label}</span>
              <span className="block text-[12px]">{detail}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={close}>
          Cancel
        </button>
        <button className={danger} disabled={busy || !Object.values(what).some(Boolean)} onClick={() => void clear()}>
          Clear Data
        </button>
      </div>
    </Card>
  )
}

// a page stopped responding: Wait leaves it be, Close Page ends that page only (swyr keeps working)
function PageHung({ dialog }: { dialog: DialogOverlay }): ReactNode {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const answer = (close: boolean): void => void invoke('page.hungRespond', { promptId: dialog.promptId, close })
  return (
    <Card title="Page not responding" onClose={() => answer(false)}>
      <p className="mb-4 break-words text-[13px] leading-5">{`${dialog.host || 'This page'} is not responding. You can wait for it, or close the page. Changes you made there may be lost.`}</p>
      <div className="flex justify-end gap-2">
        <button ref={ref} className={btn} onClick={() => answer(false)}>
          Wait
        </button>
        <button className={danger} onClick={() => answer(true)}>
          Close Page
        </button>
      </div>
    </Card>
  )
}

export function Dialogs({ vs, dialog }: { vs: ViewState; dialog: DialogOverlay }): ReactNode {
  switch (dialog.dialog) {
    case 'rename':
      return dialog.itemId ? <RenameDialog vs={vs} itemId={dialog.itemId} /> : null
    case 'confirmDeleteSpace':
      return dialog.spaceId ? <ConfirmDeleteSpace vs={vs} spaceId={dialog.spaceId} /> : null
    case 'confirmClearArchive':
      return <ConfirmClearArchive vs={vs} />
    case 'httpAuth':
      return <HttpAuth dialog={dialog} />
    case 'pageHung':
      return <PageHung key={dialog.promptId} dialog={dialog} />
    case 'jsDialog':
      return <JsDialog key={dialog.promptId} dialog={dialog} />
    case 'clearBrowsingData':
      return <ClearBrowsingData />
    case 'liveFolder': // round 3b
      return <LiveFolderEditor vs={vs} itemId={dialog.itemId} />
    default:
      return null
  }
}
