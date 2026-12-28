// How a window shows that a download started, runs and ended while the downloads panel is closed: the downloads button
// (a ring while something runs, a dot for what ended since a panel listed it) and a notice in the window whose page
// started the download, or where Retry was clicked since. In the sidebar the notice is a row above the button; with the
// sidebar hidden both are in the toolbar.
import { useEffect, type ReactNode } from 'react'
import { Download, File, Files, FolderOpen, TriangleExclamationPoint } from 'lucide-react'
import type { DownloadEntry, ViewState } from '@shared/types'
import { plainName } from '@shared/fileNames'
import { lostText, placeText } from '@shared/downloadText'
import { FileName } from '../common/FileName'
import { invoke } from '../common/store'
import { size } from './DownloadsPanel'
import { counts, followDownloads, holdNotice, panelShown, progress, runs, showDownloads, useNotice } from './downloadState'
import { startPlatformSync, usePlatform } from './urlrow/platform'

const NONE: DownloadEntry[] = []
const RADIUS = 12.5
const ROUND = 2 * Math.PI * RADIUS
const percent = (part: number): number => Math.floor(part * 100)

/** part: how much of the ring is drawn; null: not known, a short arc goes round */
function Ring({ part }: { part: number | null }): ReactNode {
  return (
    <svg
      data-download-ring={part === null ? 'unknown' : percent(part)}
      viewBox="0 0 28 28"
      className={`pointer-events-none absolute inset-0 h-7 w-7 ${part === null ? 'animate-spin' : ''}`}
      fill="none"
      strokeWidth={2}
      aria-hidden
    >
      <circle cx={14} cy={14} r={RADIUS} stroke="var(--divider)" />
      <circle
        cx={14}
        cy={14}
        r={RADIUS}
        stroke="currentColor"
        strokeLinecap="round"
        strokeDasharray={ROUND}
        strokeDashoffset={ROUND * (1 - (part === null ? 0.25 : Math.max(0.03, part)))}
        transform="rotate(-90 14 14)"
        className="transition-[stroke-dashoffset] duration-200"
      />
    </svg>
  )
}

export function DownloadButton({ vs }: { vs: ViewState }): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const list = usePlatform((s) => s.p?.downloads) ?? NONE
  const shown = panelShown(vs, usePlatform((s) => s.p?.downloadsPanel))
  const { ids, starts, moving } = useNotice()
  const { running, unseen } = counts(list)
  const isNew = shown ? 0 : unseen
  const label = ['Downloads', running.length ? `${running.length} in progress` : '', isNew ? `${isNew} new` : ''].filter(Boolean).join(', ')
  // a small file is over before it is seen: its start still shows a ring, a full one
  const ring = running.length > 0 || moving
  // (with a notice in this window the ring counts what the notice counts, those that ended too)
  return (
    <button className="icon-btn relative shrink-0" title={label} aria-label={label} data-download-button="" onClick={() => void showDownloads(vs, !shown)}>
      {ring && <Ring part={running.length ? progress(list.filter((d) => running.includes(d) || ids.includes(d.id))) : 1} />}
      <span key={starts} className={`flex ${moving ? 'download-start' : ''}`} data-download-moving={moving ? '' : undefined}>
        <Download size={ring ? 14 : 16} strokeWidth={ring ? 2.1 : 1.9} />
      </span>
      {isNew > 0 && <span data-download-dot="" className={`absolute h-[7px] w-[7px] rounded-full bg-[var(--fg)] ${ring ? 'right-0 top-0' : 'right-0.5 top-0.5'}`} />}
    </button>
  )
}

interface Said {
  title: string
  /** the title as one piece of text, for a tooltip and a screen reader */
  plain: string
  text: string
  /** the same for a screen reader, without the progress: it is said once at the start and once at the end */
  spoken: string
  state: 'progressing' | 'completed' | 'failed' | 'cancelled'
  part: number | null
  /** the text is more than a few words: it is not cut off, or can be read by pointing at it */
  long?: boolean
}

function say(list: DownloadEntry[]): Said {
  const one = list.length === 1 ? list[0] : null
  const title = one ? one.filename : `${list.length} downloads`
  const plain = plainName(title)
  const n = (state: DownloadEntry['state']): number => list.filter((d) => d.state === state).length
  const failed = n('interrupted')
  const cancelled = n('cancelled')
  const lost = list.filter((d) => d.lost).length
  const bad = [failed ? `${failed} failed` : '', cancelled ? `${cancelled} cancelled` : '', lost ? `${lost} not there any more` : ''].filter(Boolean)
  if (list.some(runs)) {
    const part = progress(list)
    const got = list.reduce((sum, d) => sum + d.receivedBytes, 0)
    const far = part ? ` ${percent(part)}%` : got > 0 ? ` ${size(got)}` : ''
    return { title, plain, text: [`Downloading…${far}`, ...bad].join(', '), spoken: [`Downloading ${one ? plain : `${list.length} files`}`, ...bad].join(', '), state: 'progressing', part }
  }
  const state = failed ? 'failed' : cancelled ? 'cancelled' : 'completed'
  const done = n('completed') - lost
  // when another file has a new name because of one of them, both new names are told
  const moved = list.filter((d) => d.moved).map(placeText)
  const saved = one?.badFolder ? 'Saved in another folder' : one?.taken ? 'Saved under a new name' : 'Downloaded'
  const short = !bad.length ? saved : one ? (failed ? 'Download failed' : cancelled ? 'Download cancelled' : lostText(one)) : [done ? `${done} downloaded` : '', ...bad].filter(Boolean).join(', ')
  const text = (one && moved.length && !bad.length ? moved : [short, ...moved]).join('. ')
  return { title, plain, text, spoken: `${plain}: ${text}`, state, part: null, long: moved.length > 0 }
}

/** the downloads the notice is about; none while the panel, which lists them, is on screen */
function useAbout(vs: ViewState): DownloadEntry[] {
  const ids = useNotice((s) => s.ids)
  const list = usePlatform((s) => s.p?.downloads) ?? NONE
  const shown = panelShown(vs, usePlatform((s) => s.p?.downloadsPanel))
  return shown ? NONE : list.filter((d) => ids.includes(d.id))
}

function Notice({ vs, list, bar }: { vs: ViewState; list: DownloadEntry[]; bar: boolean }): ReactNode {
  // it can go while the pointer is over it, when the panel opens
  useEffect(() => () => holdNotice(false), [])
  const { title, plain, text, state, part, long } = say(list)
  const done = list.filter((d) => d.state === 'completed' && !d.lost).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
  // whoever looks at the file in its folder has seen what the notice is about
  const reveal = async (): Promise<void> => {
    if (await invoke('downloads.reveal', { id: done.id })) await invoke('downloads.seen', { ids: list.map((d) => d.id) })
  }
  const Icon = state === 'failed' ? TriangleExclamationPoint : list.length > 1 ? Files : File
  return (
    <div
      data-download-notice={state}
      className={
        bar
          ? 'no-drag flex h-7 min-w-0 items-center gap-1.5 rounded-[7px] bg-[var(--field)] pl-2 pr-0.5 max-[760px]:hidden'
          : 'mb-1 flex min-h-[55px] shrink-0 items-center gap-2 rounded-[10px] bg-[var(--field)] py-1.5 pl-2.5 pr-1'
      }
      onPointerEnter={() => holdNotice(true)}
      onPointerLeave={() => holdNotice(false)}
      onFocus={() => holdNotice(true)}
      onBlur={() => holdNotice(false)}
    >
      <Icon size={bar ? 14 : 16} strokeWidth={1.9} className="shrink-0" />
      <button className={`min-w-0 text-left ${bar ? 'flex items-center gap-1.5 pr-1.5 text-[12.5px]' : 'flex-1 text-[13px]'}`} title={long ? `${plain}: ${text}` : plain} data-download-notice-open="" onClick={() => void showDownloads(vs, true)}>
        <span data-download-title="" className={`block min-w-0 font-semibold ${bar ? 'max-w-[150px]' : ''}`}>
          {list.length === 1 ? <FileName name={title} /> : title}
        </span>
        <span className={`block font-medium tabular-nums ${bar ? (long ? 'max-w-[320px] truncate' : 'shrink-0 whitespace-nowrap') : long ? 'break-words text-[11px]' : 'truncate text-[11px]'}`} data-download-text="">
          {text}
        </span>
        {!bar && state === 'progressing' && (
          <span className="mt-1 block h-[3px] overflow-hidden rounded-full bg-[var(--divider)]">
            {part !== null && <span className="block h-full rounded-full bg-[var(--fg)]" style={{ width: `${percent(part)}%` }} />}
          </span>
        )}
      </button>
      {state !== 'progressing' && done && (
        <button className={`icon-btn shrink-0 ${bar ? '!h-6 !w-6' : ''}`} title="Show in Finder" aria-label="Show in Finder" data-download-reveal="" onClick={() => void reveal()}>
          <FolderOpen size={bar ? 14 : 15} strokeWidth={1.9} />
        </button>
      )}
    </div>
  )
}

/** the notice as a row of the sidebar, right above its bottom buttons */
export function DownloadNotice({ vs }: { vs: ViewState }): ReactNode {
  const list = useAbout(vs)
  return list.length ? <Notice vs={vs} list={list} bar={false} /> : null
}

/** the toolbar's own button and notice, for a window without its sidebar: there while they have something to say */
export function ToolbarDownloads({ vs }: { vs: ViewState }): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const about = useAbout(vs)
  const moving = useNotice((s) => s.moving)
  const { running, unseen } = counts(usePlatform((s) => s.p?.downloads) ?? NONE)
  if (!about.length && !running.length && !unseen && !moving) return null
  return (
    <div className="no-drag flex min-w-0 items-center gap-0.5" data-testid="toolbar-downloads">
      {about.length > 0 && <Notice vs={vs} list={about} bar />}
      <DownloadButton vs={vs} />
    </div>
  )
}

/** keeps the window's notice up to date, and says what it says to screen readers, in turn with what they are reading */
export function DownloadNews({ vs }: { vs: ViewState }): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const shown = panelShown(vs, usePlatform((s) => s.p?.downloadsPanel))
  const id = vs.window.id
  useEffect(() => followDownloads(id, shown), [id, shown])
  const list = useAbout(vs)
  return (
    <div className="sr-only" role="status" aria-live="polite" data-download-news="">
      {list.length ? say(list).spoken : ''}
    </div>
  )
}
