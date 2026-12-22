// The permission prompt: a site asks for notifications, location, the camera and so on. Allow and Block answer it
// (permission.respond) and swyr remembers the answer for the site; Escape or a click outside closes it and denies
// this one request without remembering anything. A screen sharing request is a picker instead: the screens, windows
// and tabs the page may share, with Share and Cancel (Cancel, Escape or a click outside refuses the request).
// Every prompt has the guard of common/armGuard: for ARM_MS after it appears or changes, Allow and Share ignore clicks
// and key presses (one meant for the page cannot answer it), while Escape, Block and Cancel work at once; Enter never
// answers it.
import { useState, type ReactNode } from 'react'
import { AppWindow, FilePen, FolderPen, Monitor, PanelTop, ShieldCheck } from 'lucide-react'
import type { PermissionOverlay, ScreenSource, ViewState } from '@shared/types'
import { capExtensionName, extensionAskLines } from '@shared/extensionAsks'
import { invoke } from '../common/store'
import { Popover, PERMISSION_LABELS } from './SiteSettings'
import { Button } from '../pages/settings/ui'
import { useArmGuard } from '../common/armGuard'

function askText(p: PermissionOverlay): string {
  if (p.app) return `open ${p.app}`
  if (p.edit) return p.edit.folder ? 'change and delete files in this folder:' : 'edit this file:'
  const parts = p.permissions.map((x) => (x === 'fileEdit' ? 'edit a file' : (PERMISSION_LABELS[x]?.ask ?? x)))
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '')
}

/** how long the answer holds */
function noteText(p: PermissionOverlay): string {
  if (p.edit) return `Allow lasts until you leave or reload this page. If the page could not save, try again there after you allow it.`
  if (p.lasts === 'once') return 'Your answer is for this link only.'
  if (p.app && p.embeddedIn) {
    const allowed = p.lasts === 'page' ? 'Allow opens it this once.' : `Allow is kept until ${p.incognito ? 'the window closes' : 'swyr quits'}, only for this site in a frame on ${p.embeddedIn}.`
    return `${allowed} Block is remembered for this site.`
  }
  if (p.incognito) return 'This is a private window: swyr forgets your answer when the window closes.'
  if (p.file) return 'swyr asks again the next time this file opens.'
  if (p.embeddedIn) return p.lasts === 'page' ? 'swyr asks again the next time this page opens.' : `swyr keeps your answer until it quits, only for this site in a frame on ${p.embeddedIn}.`
  if (p.app) return 'swyr remembers your answer for this site and this kind of link. Allowed links open after a click; you can change it in Site Settings.'
  return 'swyr remembers your answer for this site. You can change it in Site Settings.'
}

const KIND_LABEL: Record<ScreenSource['kind'], string> = { screen: 'Entire screen', window: 'Window', tab: 'Tab' }
const KIND_ICON = { screen: Monitor, window: AppWindow, tab: PanelTop }

/** a frame of another site asks: the page it is embedded in */
function EmbeddedIn({ prompt }: { prompt: PermissionOverlay }): ReactNode {
  if (!prompt.embeddedIn) return null
  return (
    <div className="break-words text-[12.5px] font-medium" data-testid="permission-embedded-in">
      in a frame on {prompt.embeddedIn}
    </div>
  )
}

function ScreenPicker({ vs, prompt, sources }: { vs: ViewState; prompt: PermissionOverlay; sources: ScreenSource[] }): ReactNode {
  const [picked, setPicked] = useState<string | null>(sources.length === 1 ? sources[0].id : null)
  const pickedKind = sources.find((s) => s.id === picked)?.kind
  const share = (): void => void (picked && invoke('permission.respond', { allow: true, promptId: prompt.promptId, sourceId: picked }))
  const cancel = (): void => void invoke('permission.respond', { allow: false, promptId: prompt.promptId })
  const kinds = (['screen', 'window', 'tab'] as const).filter((k) => sources.some((s) => s.kind === k))
  return (
    <Popover vs={vs} width={560} label="Share your screen">
      <div className="px-4 pb-2 pt-4">
        <div className="break-words text-[15px] font-bold" data-testid="permission-host">
          {prompt.host}
        </div>
        <EmbeddedIn prompt={prompt} />
        <div className="mt-0.5 text-[13.5px] font-medium">wants to share the contents of your screen. Pick what to share.</div>
      </div>
      <div className="min-h-0 overflow-y-auto px-4 pb-2" data-testid="screen-sources">
        {kinds.map((k) => (
          <div key={k} className="mb-2">
            <div className="mb-1.5 text-[12px] font-bold uppercase tracking-wide">{KIND_LABEL[k]}</div>
            <div className="grid grid-cols-3 gap-2">
              {sources
                .filter((s) => s.kind === k)
                .map((s) => {
                  const Icon = KIND_ICON[s.kind]
                  const on = s.id === picked
                  return (
                    <button
                      key={s.id}
                      data-source={s.id}
                      title={s.name}
                      onClick={() => setPicked(s.id)}
                      onDoubleClick={() => void invoke('permission.respond', { allow: true, promptId: prompt.promptId, sourceId: s.id })}
                      className={`flex flex-col gap-1 rounded-[10px] p-1.5 text-left ${on ? 'bg-[var(--select)] outline outline-2 outline-[var(--accent)]' : 'hover:bg-[var(--select)]'}`}
                    >
                      <span className="flex aspect-video w-full items-center justify-center overflow-hidden rounded-md bg-[var(--field)]">
                        {s.thumbnail ? <img src={s.thumbnail} alt="" className="h-full w-full object-contain" /> : <Icon size={22} strokeWidth={1.6} />}
                      </span>
                      <span className="truncate text-[12.5px] font-medium">{s.name}</span>
                    </button>
                  )
                })}
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-[var(--card-border)] px-4 py-3">
        <span className="mr-auto text-[12px] font-medium">
          {prompt.audio && pickedKind === 'tab' ? 'The tab’s sound is shared too.' : 'Stop sharing from the page at any time.'}
        </span>
        <Button onClick={cancel} data-arm-cancel="">
          Cancel
        </Button>
        <Button kind="primary" disabled={!picked} onClick={share}>
          Share
        </Button>
      </div>
    </Popover>
  )
}

export function PermissionPrompt({ vs, prompt }: { vs: ViewState; prompt: PermissionOverlay }): ReactNode {
  useArmGuard(`${prompt.promptId} ${prompt.seq}`)
  if (prompt.sources) return <ScreenPicker vs={vs} prompt={prompt} sources={prompt.sources} />
  const answer = (allow: boolean): void => void invoke('permission.respond', { allow, promptId: prompt.promptId })
  const Icon = prompt.permission === 'fileEdit' ? (prompt.edit?.folder ? FolderPen : FilePen) : (PERMISSION_LABELS[prompt.permission]?.icon ?? ShieldCheck)
  const ext = prompt.extension
  const asks = ext?.asks ? extensionAskLines(ext.asks) : null
  return (
    <Popover vs={vs} width={360} label="Permission request">
      <div className="flex items-start gap-3 px-4 pb-3 pt-4">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--select)]">
          {ext?.iconDataUrl ? <img src={ext.iconDataUrl} alt="" width={18} height={18} className="h-[18px] w-[18px] rounded-[4px]" /> : <Icon size={18} strokeWidth={1.9} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="break-words text-[15px] font-bold" data-testid="permission-host">
            {asks && ext ? capExtensionName(ext.name) : prompt.host}
          </div>
          <EmbeddedIn prompt={prompt} />
          {asks ? <div className="mt-0.5 text-[13.5px] font-medium">wants to:</div> : <div className="mt-0.5 text-[13.5px] font-medium">wants to {askText(prompt)}</div>}
          {prompt.edit && (
            <div className="mt-1.5" data-testid="permission-edit">
              <div className="break-all text-[13.5px] font-bold">{prompt.edit.name}</div>
              <div className="break-all text-[12.5px] font-medium">in {prompt.edit.where}</div>
            </div>
          )}
        </div>
      </div>
      {asks && (
        // every site first, on its own line; the rest scrolls inside the prompt, the buttons stay in view
        <div className="px-4 pb-2" data-testid="permission-asks">
          {asks.allSites && <div className="mb-1 text-[13.5px] font-bold">{asks.allSites}</div>}
          <ul className="max-h-40 overflow-y-auto text-[13px] font-medium">
            {asks.lines.map((line) => (
              <li key={line} className="break-words py-0.5">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="px-4 pb-3 text-[12.5px] font-medium">
        {ext?.asks
          ? 'The extension keeps what you allow until it gives it up or is removed.'
          : ext
          ? 'This extension could then see and change everything in your tabs. swyr remembers your answer; you can change it in Extensions.'
          : noteText(prompt)}
      </div>
      <div className="flex justify-end gap-2 border-t border-[var(--card-border)] px-4 py-3">
        <Button onClick={() => answer(false)} data-arm-cancel="">
          Block
        </Button>
        <Button kind="primary" onClick={() => answer(true)}>
          Allow
        </Button>
      </div>
    </Popover>
  )
}
