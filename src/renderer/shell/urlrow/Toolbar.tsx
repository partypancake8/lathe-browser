// The toolbar above the page: back, forward and reload, the URL field, site controls and extension buttons. With the
// sidebar hidden it also carries the sidebar toggle, so it never disappears with the sidebar.
import type { ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Paintbrush, PanelLeft, RotateCw, SlidersHorizontal, X } from 'lucide-react'
import type { Item, ViewState } from '@shared/types'
import { displayUrl } from '@shared/url'
import { Favicon } from '../../common/Favicon'
import { invoke } from '../../common/store'
import { focusedItem } from '../SplitRow'
import { ExtensionActions } from './ExtensionActions'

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
      </div>
    </div>
  )
}

function UrlField({ item, loading }: { item: Item | undefined; loading: boolean }): ReactNode {
  const text = item ? (item.url.startsWith('swyr://newtab') ? 'Search or enter URL' : displayUrl(item.url)) : 'Search or enter URL'
  return (
    <button
      data-testid="url-field"
      className="no-drag relative flex h-8 w-full min-w-0 flex-1 items-center justify-center overflow-hidden rounded-[9px] bg-[var(--field)] px-2.5 hover:brightness-[1.02]"
      title={item?.url}
      onClick={() => invoke('commandbar.open', { mode: 'current' })}
    >
      {/* the icon and the address sit centred in the field as one group; a long address ends in an ellipsis, its host stays in view */}
      <span data-testid="url-display" className="flex min-w-0 max-w-full items-center gap-2">
        {item && !item.url.startsWith('swyr://newtab') ? <Favicon item={item} size={14} /> : null}
        <span className="min-w-0 truncate text-[13px] font-medium">{text}</span>
      </span>
      {loading && (
        <span className="absolute inset-x-0 bottom-0 h-[2px] overflow-hidden">
          <span className="loading-bar block h-full w-2/5 rounded-full bg-[var(--accent)]" />
        </span>
      )}
    </button>
  )
}
