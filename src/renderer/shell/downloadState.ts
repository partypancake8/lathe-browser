// What the sidebar and the toolbar say about downloads: the counts for the button, the progress of several downloads as
// one, and which downloads the notice of this window is about.
import { create } from 'zustand'
import type { DownloadEntry, ViewState } from '@shared/types'
import { invoke } from '../common/store'
import { usePlatform } from './urlrow/platform'

/** how long the notice stays once its last download ended */
const STAYS_MS = 4000
/** and at least this long after the pointer left it */
const LEFT_MS = 1000
/** how long the button's motion at a start takes (base.css download-start), and the ring of a download that was over at once */
const MOTION_MS = 700

export const runs = (d: DownloadEntry): boolean => d.state === 'progressing'

/** it waits for its save panel's answer, or was cancelled there: nothing is shown of it. One that failed meanwhile is */
const waits = (d: DownloadEntry): boolean => d.asking === true && d.state !== 'interrupted'

/** under way (without those that wait for their save panel), and ended but not looked at yet */
export function counts(list: readonly DownloadEntry[]): { running: DownloadEntry[]; unseen: number } {
  return { running: list.filter((d) => runs(d) && !waits(d)), unseen: list.filter((d) => d.unseen).length }
}

/** how far these downloads are together, 0 to 1; null when the size of one under way is not known */
export function progress(list: readonly DownloadEntry[]): number | null {
  let got = 0
  let all = 0
  for (const d of list) {
    if (!runs(d) && d.state !== 'completed') continue
    if (d.totalBytes <= 0 && runs(d)) return null
    const size = Math.max(d.totalBytes, d.receivedBytes)
    got += runs(d) ? d.receivedBytes : size
    all += size
  }
  return all > 0 ? got / all : null
}

/** this window shows its downloads panel now: it is in the sidebar, which can be hidden */
export function panelShown(vs: ViewState, open: readonly number[] | undefined): boolean {
  return Boolean(open?.includes(vs.window.id)) && (vs.window.sidebarVisible || vs.window.overlay?.kind === 'sidebar')
}

/** opens the downloads panel (or closes it), with the sidebar over the page while the sidebar is hidden */
export const showDownloads = (vs: ViewState, show: boolean): Promise<unknown> => invoke('downloads.open', { show, peek: !vs.window.sidebarVisible })

interface Notice {
  /** the downloads the notice is about, newest first; none: no notice */
  ids: string[]
  /** counts the starts in this window: each one moves the button once */
  starts: number
  moving: boolean
}
export const useNotice = create<Notice>(() => ({ ids: [], starts: 0, moving: false }))

let windowId = 0
let panel = false
let held = false
let leftAt = 0
/** the downloads of this window that had their start, and when each ended: one that is retried starts again */
const known = new Map<string, number | undefined>()
let again: number | undefined
let still: number | undefined

function follow(): void {
  window.clearTimeout(again)
  const p = usePlatform.getState().p
  if (!p || !windowId) return
  const now = Date.now()
  // `panel` is from the last time the window was drawn: the panel may have been closed in this very change
  const listed = panel && p.downloadsPanel.includes(windowId)
  const mine = p.downloads.filter((d) => d.windowId === windowId && !waits(d))
  const { ids: before, starts: count } = useNotice.getState()
  // one that is over before the list came here is as new as one that runs
  const starts = (d: DownloadEntry): boolean => !known.has(d.id) || (known.get(d.id) !== undefined && known.get(d.id) !== d.endedAt)
  const fresh = mine.filter((d) => starts(d) && (runs(d) || now - (d.endedAt ?? 0) < STAYS_MS))
  for (const d of mine) known.set(d.id, d.endedAt)
  let about = mine.filter((d) => runs(d) || (!listed && (before.includes(d.id) || fresh.includes(d))))
  if (!about.some(runs)) {
    const until = Math.max(leftAt + LEFT_MS, ...about.map((d) => (d.endedAt ?? 0) + STAYS_MS))
    if (!held && now >= until) about = []
    else if (!held) again = window.setTimeout(follow, until - now)
  }
  const ids = about.map((d) => d.id)
  if (ids.join() !== before.join()) useNotice.setState({ ids })
  if (!fresh.length) return
  useNotice.setState({ starts: count + 1, moving: true })
  window.clearTimeout(still)
  still = window.setTimeout(() => useNotice.setState({ moving: false }), MOTION_MS)
}

/** the notice of this window follows the list from here on; `shown`: its downloads panel is on screen */
export function followDownloads(id: number, shown: boolean): void {
  if (!windowId) usePlatform.subscribe(follow)
  windowId = id
  panel = shown
  follow()
}

/** the pointer or the keyboard is in the notice: it stays */
export function holdNotice(on: boolean): void {
  if (held && !on) leftAt = Date.now()
  held = on
  follow()
}
