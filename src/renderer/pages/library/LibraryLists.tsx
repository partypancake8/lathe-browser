// Library sections for Styles and Downloads.
import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, File, FolderOpen, Paintbrush, RotateCw, Share2, Trash2 } from 'lucide-react'
import { lostText, placeText } from '@shared/downloadText'
import { isLoose, pageText, wholeText, type FindOptions, type PageText } from '@shared/pageMatch'
import { FileNameText } from '../../common/FileName'
import { useFound } from '../../common/found'
import type { Bookmark, DownloadEntry, PlatformRuntime, ViewState } from '@shared/types'
import { isCommitEnter } from '@shared/keys'
import { invoke, useView } from '../../common/store'
import { Button } from '../settings/ui'

function EmptyCard({ id, title, body }: { id: string; title: string; body: string }): ReactNode {
  return (
    <div className="flex flex-col items-center rounded-xl border border-[var(--card-border)] px-6 py-16 text-center" data-empty={id}>
      <h2 className="mb-2 text-[18px] font-bold">{title}</h2>
      <p className="max-w-[420px] text-[14px] leading-6">{body}</p>
    </div>
  )
}

export function StylesView({ vs }: { vs: ViewState | null }): ReactNode {
  const styles = [...(vs?.state.styles ?? [])].sort((a, b) => a.hostPattern.localeCompare(b.hostPattern))
  const [copied, setCopied] = useState<string | null>(null)
  // a style holds hand-written CSS and JavaScript and there is no undo: Delete asks first, as swyr://styles does
  const [confirm, setConfirm] = useState<string | null>(null)
  return (
    <div data-library="styles">
      <div className="mb-1 flex items-center gap-3">
        <h1 className="flex-1 text-[26px] font-bold">Styles</h1>
        <button className="rounded-lg bg-[var(--select)] px-2.5 py-1 text-[12px] font-semibold hover:brightness-95" onClick={() => invoke('style.import', {})}>
          Install from Clipboard
        </button>
        <button className="rounded-lg bg-[var(--select)] px-2.5 py-1 text-[12px] font-semibold hover:brightness-95" onClick={() => invoke('style.open', {})}>
          Manage Styles
        </button>
      </div>
      <p className="mb-6 text-[14px]">Every site you styled: colours, fonts, hidden elements and your own CSS and JavaScript. Share one by copying its code.</p>
      {styles.length === 0 ? (
        <EmptyCard id="styles" title="No styles yet" body="Styles change how a site looks: colours, fonts, custom CSS and hidden elements. Each site you style is listed here." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-[var(--card-border)]">
          {styles.map((st) => {
            const parts = [st.css ? 'CSS' : '', st.js ? 'JavaScript' : '', st.hiddenSelectors.length ? `${st.hiddenSelectors.length} hidden` : '', st.colors.bg || st.colors.fg ? 'Colours' : '', st.font ? st.font : '']
            return (
              <div key={st.id} className="flex items-center gap-3 border-b border-[var(--card-border)] px-4 py-3 last:border-b-0" data-style={st.id}>
                <Paintbrush size={18} strokeWidth={1.9} className="shrink-0" />
                <button className="min-w-0 flex-1 text-left" onClick={() => invoke('style.open', { id: st.id })}>
                  <div className="truncate text-[15px] font-semibold">{st.hostPattern}</div>
                  <div className="truncate text-[12px]">{(st.enabled ? 'On' : 'Off') + (parts.filter(Boolean).length ? ' · ' + parts.filter(Boolean).join(', ') : '')}</div>
                </button>
                <button className="rounded-lg px-2.5 py-1 text-[12px] font-semibold hover:bg-[var(--select)]" onClick={() => invoke('style.toggle', { id: st.id })}>
                  {st.enabled ? 'Turn Off' : 'Turn On'}
                </button>
                <button
                  className="icon-btn"
                  title={copied === st.id ? 'Share code copied' : 'Copy share code'}
                  onClick={() => void invoke('style.export', { id: st.id }).then(() => setCopied(st.id))}
                >
                  <Share2 size={16} strokeWidth={1.9} />
                </button>
                {confirm === st.id ? (
                  <>
                    <Button onClick={() => setConfirm(null)}>Keep</Button>
                    <Button
                      kind="danger"
                      onClick={() => {
                        setConfirm(null)
                        void invoke('style.delete', { id: st.id })
                      }}
                    >
                      Delete
                    </Button>
                  </>
                ) : (
                  <button className="icon-btn" title="Delete style" onClick={() => setConfirm(st.id)}>
                    <Trash2 size={16} strokeWidth={1.9} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 ** 2).toFixed(1)} MB`
}

/** the Library is the tab in front in its window, or a pane of it, and the window is not hidden */
function libraryInFront(): boolean {
  const vs = useView.getState().vs
  const active = vs?.state.items.find((i) => i.id === vs.window.activeItemId)
  const ids = active?.panes?.itemIds ?? [active?.id]
  return document.visibilityState === 'visible' && Boolean(vs?.state.items.some((i) => ids.includes(i.id) && i.url.startsWith('swyr://library')))
}

export function DownloadsView(): ReactNode {
  const [list, setList] = useState<DownloadEntry[] | null>(null)
  useEffect(() => {
    let alive = true
    let looked = false
    const load = (): void => {
      void invoke('platform.state').then((r) => {
        if (!alive) return
        const all = ((r as PlatformRuntime | null)?.downloads ?? []).slice().sort((a, b) => b.startedAt - a.startedAt)
        setList(all)
        // as it opens: are the files still there?
        const listed = looked ? [] : all.filter((d) => d.state === 'completed').map((d) => d.id)
        looked = true
        if (listed.length) void invoke('downloads.seen', { ids: [], look: listed }).then(load)
        // looked at, they are not new any more; a tab in the background says nothing
        const ids = all.filter((d) => d.unseen).map((d) => d.id)
        if (ids.length && libraryInFront()) void invoke('downloads.seen', { ids })
      })
    }
    load()
    const timer = window.setInterval(load, 1000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])
  // a file that is not there any more: its row says so at once
  const act = async (command: string, id: string): Promise<void> => {
    if (await invoke(command, { id })) return
    const now = (await invoke('platform.state')) as PlatformRuntime | null
    setList((was) => was?.map((d) => now?.downloads.find((x) => x.id === d.id) ?? d) ?? null)
  }
  return (
    <div data-library="downloads">
      <div className="mb-1 flex items-center gap-3">
        <h1 className="flex-1 text-[26px] font-bold">Downloads</h1>
        {list && list.length > 0 && (
          <button className="rounded-lg bg-[var(--select)] px-2.5 py-1 text-[12px] font-semibold hover:brightness-95" onClick={() => invoke('downloads.clear')}>
            Clear List
          </button>
        )}
      </div>
      <p className="mb-6 text-[14px]">Files you downloaded in lathe, newest first.</p>
      {list && list.length === 0 && (
        <EmptyCard id="downloads" title="No downloads yet" body="Files you download in lathe show up here, newest first, with buttons to open them or show them in Finder." />
      )}
      {list && list.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-[var(--card-border)]">
          {list.map((d) => (
            <div key={d.id} className="flex items-center gap-3 border-b border-[var(--card-border)] px-4 py-3 last:border-b-0" data-download={d.id}>
              <File size={18} strokeWidth={1.9} className="shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[15px] font-semibold">
                  <FileNameText name={d.filename} />
                </div>
                <div className="truncate text-[12px]">
                  {d.state === 'completed' ? lostText(d) || bytes(d.receivedBytes || d.totalBytes) : d.state === 'progressing' ? `${bytes(d.receivedBytes)} so far` : d.state === 'cancelled' ? 'Cancelled' : 'Failed'}
                </div>
                {placeText(d) && (
                  <div className="break-words text-[12px]" data-download-place="">
                    {placeText(d)}
                  </div>
                )}
                {d.unmarked && d.state === 'completed' && !d.lost && <div className="truncate text-[12px] font-semibold text-[var(--danger)]">Not checked by macOS. Open only if you trust it.</div>}
              </div>
              {d.state === 'completed' && !d.lost && (
                <>
                  <button className="icon-btn" title="Open" onClick={() => void act('downloads.openFile', d.id)}>
                    <ExternalLink size={16} strokeWidth={1.9} />
                  </button>
                  <button className="icon-btn" title="Show in Finder" onClick={() => void act('downloads.reveal', d.id)}>
                    <FolderOpen size={16} strokeWidth={1.9} />
                  </button>
                </>
              )}
              {(d.state === 'interrupted' || d.state === 'cancelled') && !d.noRetry && (
                <button className="icon-btn" title="Retry" aria-label="Retry download" onClick={() => invoke('downloads.retry', { id: d.id })}>
                  <RotateCw size={16} strokeWidth={1.9} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const NO_BOOKMARKS: Bookmark[] = []
const bookmarkText = (b: Bookmark): PageText => pageText(b.url, b.title, b.folder)
const BOOKMARK_FIND: FindOptions<Bookmark> = { whole: (b) => wholeText(b.title, b.url, b.folder) }

/** Library > Bookmarks: saved pages by folder, with a filter by title or address; open, move to a folder, remove */
export function BookmarksView({ vs }: { vs: ViewState | null }): ReactNode {
  const all = vs?.state.bookmarks ?? NO_BOOKMARKS
  const [filter, setFilter] = useState('')
  const q = filter.trim()
  const found = useFound(q, all, bookmarkText, BOOKMARK_FIND)
  // (in the order they are listed in; those found loosely when there are no others)
  const matching = found ? all.filter((b) => found.has(b.id)) : all
  const exact = matching.filter((b) => found && !isLoose(found.get(b.id)!))
  const shown = exact.length ? exact : matching
  const folders = [...new Set(all.map((b) => b.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  const groups = [...new Set(shown.map((b) => b.folder))].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
  return (
    <div data-library="bookmarks">
      <div className="mb-1 flex items-center gap-3">
        <h1 className="flex-1 text-[26px] font-bold">Bookmarks</h1>
        <button className="rounded-lg bg-[var(--select)] px-2.5 py-1 text-[12px] font-semibold hover:brightness-95" onClick={() => invoke('bookmarks.exportHtml', {})}>
          Export Bookmarks…
        </button>
      </div>
      <p className="mb-4 text-[14px]">Pages you saved with Bookmark This Page, without keeping a tab open. The command bar finds them by title or address.</p>
      {all.length === 0 ? (
        <EmptyCard id="bookmarks" title="No bookmarks yet" body="Choose Bookmark This Page in the Archive menu or the command bar to save a page here without keeping its tab." />
      ) : (
        <>
          <input
            className="mb-4 w-full rounded-lg border border-[var(--card-border)] bg-[var(--card)] px-3 py-2 text-[14px] outline-none focus:ring-1 focus:ring-[var(--accent)]"
            placeholder="Find bookmarks by title or address"
            aria-label="Find bookmarks"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <datalist id="bookmark-folders">
            {folders.map((f) => (
              <option key={f} value={f} />
            ))}
          </datalist>
          {groups.map((g) => (
            <section key={g || '-'} className="mb-5" data-bookmark-folder={g}>
              <h2 className="mb-2 text-[13px] font-bold uppercase tracking-wide">{g || 'Not in a folder'}</h2>
              <div className="overflow-hidden rounded-xl border border-[var(--card-border)]">
                {shown
                  .filter((b) => b.folder === g)
                  .map((b) => (
                    <div key={b.id} className="flex items-center gap-3 border-b border-[var(--card-border)] px-4 py-2.5 last:border-b-0" data-bookmark={b.id}>
                      <button className="min-w-0 flex-1 text-left" title={b.url} onClick={() => invoke('bookmark.open', { id: b.id })}>
                        <div className="truncate text-[15px] font-semibold">{b.title || b.url}</div>
                        <div className="truncate text-[12px]">{b.url}</div>
                      </button>
                      <input
                        className="w-36 shrink-0 rounded-md border border-[var(--card-border)] bg-transparent px-2 py-1 text-[12px] outline-none focus:ring-1 focus:ring-[var(--accent)]"
                        list="bookmark-folders"
                        placeholder="Folder"
                        aria-label={`Folder for ${b.title || b.url}`}
                        defaultValue={b.folder}
                        onKeyDown={(e) => {
                          const el = e.target as HTMLInputElement
                          if (isCommitEnter(e)) el.blur()
                          // Escape puts the folder back as it was and leaves the field, writing nothing
                          if (e.key === 'Escape') {
                            el.value = b.folder
                            el.blur()
                          }
                        }}
                        onBlur={(e) => e.target.value.trim() !== b.folder && invoke('bookmark.update', { id: b.id, folder: e.target.value })}
                      />
                      <button className="icon-btn" title="Remove" aria-label={`Remove ${b.title || b.url}`} onClick={() => invoke('bookmark.remove', { id: b.id })}>
                        <Trash2 size={16} strokeWidth={1.9} />
                      </button>
                    </div>
                  ))}
              </div>
            </section>
          ))}
          {shown.length === 0 && <p className="text-[14px]">No bookmark matches.</p>}
        </>
      )}
    </div>
  )
}
