// The toolbar above the page: back, forward and reload, the URL field, site controls and extension buttons. With the
// sidebar hidden it also carries the sidebar toggle, so it never disappears with the sidebar.
import { useEffect, type ReactNode } from 'react'
import { AppWindow, ArrowLeft, ArrowRight, Bug, Paintbrush, PanelLeft, RotateCw, ShieldAlert, ShieldOff, SlidersHorizontal, X } from 'lucide-react'
import type { Item, ViewState } from '@shared/types'
import { Favicon } from '../../common/Favicon'
import { IconOrMark, usePageMark } from '../../common/brand/LatheMark'
import { AddressText } from '../../common/AddressText'
import { invoke } from '../../common/store'
import { focusedItem } from '../SplitRow'
import { ToolbarDownloads } from '../DownloadNotice'
import { ExtensionActions } from './ExtensionActions'
import { startPlatformSync, usePlatform } from './platform'

/** height of the toolbar strip; the main process lays the page out under it (layout/Layout.ts TOOLBAR) */
export const TOOLBAR = 40

export function SidebarToggle({ shown }: { shown: boolean }): ReactNode {
  return (
    <button className="icon-btn" title={shown ? 'Hide sidebar (⌘S)' : 'Show sidebar (⌘S)'} onClick={() => invoke('sidebar.toggle')}>
      <PanelLeft size={16} strokeWidth={1.9} />
    </button>
  )
}

/** back, forward and reload (stop while loading) for the focused tab */
export function HistoryButtons({ vs }: { vs: ViewState }): ReactNode {
  const active = focusedItem(vs)
  const rt = active ? vs.window.tabs[active.id] : undefined
  return (
    <>
      <button className="icon-btn" title="Back (⌘[)" disabled={!rt?.canGoBack} onClick={() => invoke('tab.back')}>
        <ArrowLeft size={16} strokeWidth={1.9} />
      </button>
      <button className="icon-btn" title="Forward (⌘])" disabled={!rt?.canGoForward} onClick={() => invoke('tab.forward')}>
        <ArrowRight size={16} strokeWidth={1.9} />
      </button>
      <button
        className="icon-btn"
        title={rt?.loading ? 'Stop (⌘.)' : 'Reload (⌘R)'}
        disabled={!active}
        onClick={() => invoke(rt?.loading ? 'tab.stop' : 'tab.reload')}
      >
        {rt?.loading ? <X size={16} strokeWidth={1.9} /> : <RotateCw size={15} strokeWidth={1.9} />}
      </button>
    </>
  )
}

export function Toolbar({ vs }: { vs: ViewState }): ReactNode {
  const win = vs.window
  const active = focusedItem(vs)
  const rt = active ? win.tabs[active.id] : undefined
  const hidden = !win.sidebarVisible
  const web = Boolean(active && /^(https?|file):/i.test(active.url))
  return (
    <div
      data-toolbar
      className="drag flex shrink-0 items-center gap-1"
      style={{ height: TOOLBAR, paddingLeft: hidden ? (win.fullscreen ? 2 : 72) : 0 }}
    >
      <div className="flex shrink-0 items-center gap-0.5 pr-1" data-testid="history-buttons">
        {hidden && <SidebarToggle shown={false} />}
        <HistoryButtons vs={vs} />
      </div>
      <UrlField item={active} loading={Boolean(rt?.loading)} />
      <div className="flex shrink-0 items-center gap-0.5" data-testid="site-controls">
        {rt?.certException && <NotSecure />}
        <BlockerFailed vs={vs} />
        <Debugging names={rt?.debuggedBy} itemId={active?.id} />
        <BlockedPopups count={rt?.blockedPopups?.length ?? 0} />
        {/* round 3a: Styles and Site Settings for the active site */}
        {web && (
          <>
            <button className="icon-btn no-drag shrink-0" title="Styles for this site" data-testid="url-styles" onClick={() => invoke('style.panel')}>
              <Paintbrush size={15} strokeWidth={1.9} />
            </button>
            <button className="icon-btn no-drag shrink-0" title="Site Settings" data-testid="url-site-settings" onClick={() => invoke('siteSettings.open')}>
              <SlidersHorizontal size={15} strokeWidth={1.9} />
            </button>
          </>
        )}
        <ExtensionActions vs={vs} divider={web} />
        {hidden && <ToolbarDownloads vs={vs} />}
      </div>
    </div>
  )
}

/**
 * the page in front was loaded past a certificate error (Proceed on the error page): a chip says so until swyr quits or
 * the warning is turned back on, and opens Site Settings, where it can be
 */
function NotSecure(): ReactNode {
  return (
    <button
      data-testid="url-not-secure"
      className="no-drag mr-0.5 flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[var(--field)] px-2 text-[12.5px] font-semibold text-[var(--danger)]"
      title="The certificate of this site is not valid. Site Settings can turn the warning back on."
      onClick={() => invoke('siteSettings.open')}
    >
      <ShieldAlert size={14} strokeWidth={1.9} />
      <span>Not secure</span>
    </button>
  )
}

/**
 * the built-in request blocker of this window's profile did not start (adblock/requestExtension.ts): ads and trackers
 * are not blocked there. A quiet chip in the toolbar says so, with Retry; nothing pops up.
 */
function BlockerFailed({ vs }: { vs: ViewState }): ReactNode {
  useEffect(() => startPlatformSync(), [])
  const profileId = vs.state.spaces.find((s) => s.id === vs.window.activeSpaceId)?.profileId
  const st = usePlatform((s) => (profileId ? s.p?.requestBlocking?.[profileId] : undefined))
  if (!st || vs.state.settings.adblock === false) return null
  const failed = st === 'failed'
  return (
    <span
      data-testid="blocker-failed"
      data-state={st}
      className="no-drag mr-0.5 flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[var(--field)] pl-2 pr-0.5 text-[12.5px] font-semibold"
      title={failed ? 'The ad and tracker blocker failed to start, so this profile has no network blocking' : 'Starting the ad and tracker blocker again'}
    >
      <ShieldOff size={14} strokeWidth={1.9} />
      <span className={failed ? '' : 'pr-1.5'}>{failed ? 'Blocker off: failed to start' : 'Blocker starting…'}</span>
      {failed && (
        <button className="rounded-[6px] px-1.5 py-0.5 text-[12px] font-semibold text-[var(--accent)] hover:bg-[var(--row-hover)]" data-testid="blocker-retry" onClick={() => invoke('adblock.retry', profileId ? { profileId } : undefined)}>
          Retry
        </button>
      )}
    </span>
  )
}

/**
 * an extension has the debugger attached to the tab in front: it can see and change everything in it. The chip names
 * the extension; its button stops the debugging (the extension is told it was cancelled).
 */
function Debugging({ names, itemId }: { names: string[] | undefined; itemId: string | undefined }): ReactNode {
  if (!names?.length || !itemId) return null
  const who = names.join(', ')
  return (
    <span
      data-testid="debugger-indicator"
      className="no-drag mr-0.5 flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[var(--field)] pl-2 pr-0.5 text-[12.5px] font-semibold"
      title={`${who} is debugging this tab: it can see and change everything in it`}
    >
      <Bug size={14} strokeWidth={1.9} />
      <span className="max-w-[180px] truncate">{who} is debugging this tab</span>
      <button className="icon-btn h-6 w-6" title="Stop debugging" data-testid="debugger-stop" onClick={() => invoke('extensions.debuggerDetach', { itemId })}>
        <X size={13} strokeWidth={2} />
      </button>
    </span>
  )
}

/**
 * the blocked pop-ups of the tab in front, in the toolbar (never over the page): it opens the menu that names each
 * one; a tab in the background shows nothing until it is in front
 */
function BlockedPopups({ count }: { count: number }): ReactNode {
  if (!count) return null
  const label = count === 1 ? 'Pop-up blocked' : `${count} pop-ups blocked`
  return (
    <button
      type="button"
      data-testid="popup-indicator"
      className="no-drag mr-0.5 flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[7px] bg-[var(--field)] px-2 text-[12.5px] font-semibold hover:bg-[var(--row-hover)]"
      title="Show the blocked pop-ups"
      onClick={() => invoke('popup.menu')}
    >
      <AppWindow size={15} strokeWidth={1.9} />
      {label}
    </button>
  )
}

function UrlField({ item, loading }: { item: Item | undefined; loading: boolean }): ReactNode {
  const empty = !item || item.url.startsWith('swyr://newtab')
  const mark = usePageMark(item?.id, loading)
  return (
    <button
      data-testid="url-field"
      className="no-drag relative flex h-8 w-full min-w-0 flex-1 items-center justify-center overflow-hidden rounded-[9px] bg-[var(--field)] px-2.5 hover:brightness-[1.02]"
      title={item?.url}
      onClick={() => invoke('commandbar.open', { mode: 'current' })}
    >
      {/* the icon and the address sit centred in the field as one group; a long address loses its path first, then the
          left of its host: the site (registrable domain) always stays in view */}
      <span data-testid="url-display" className="flex min-w-0 max-w-full items-center gap-2">
        {!empty && item ? (
          <IconOrMark kind={mark.kind} onDone={mark.onDone}>
            <Favicon item={item} size={14} />
          </IconOrMark>
        ) : null}
        {empty ? (
          <span className="min-w-0 truncate text-[13px] font-medium">Search or enter URL</span>
        ) : (
          <AddressText url={item?.url ?? ''} className="text-[13px] font-medium" />
        )}
      </span>
    </button>
  )
}
