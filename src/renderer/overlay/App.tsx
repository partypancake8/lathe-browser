// The overlay view: command bar, find bar, space editor, sidebar peek, toasts and the swipe arrow.
import { useEffect, type ReactNode } from 'react'
import { useView, invoke } from '../common/store'
import { SpaceBackground, activeSpace, useSpaceTheme } from '../common/theme'
import { Sidebar } from '../shell/Sidebar'
import { DownloadsPanel } from '../shell/DownloadsPanel'
import { refreshPlatform } from '../shell/urlrow/platform'
import { CommandBar } from './CommandBar'
import { FindBar } from './FindBar'
import { SpaceEditor } from './SpaceEditor'
import { Dialogs } from './dialogs/Dialogs'
import { SplitDropZones } from '../shell/SplitDropZones'
import { SiteSettings } from './SiteSettings'
import { StylePanel } from './StylePanel'
import { PermissionPrompt } from './PermissionPrompt'
import { PopupMenu } from './PopupMenu'
import { SwipeArrow } from './SwipeArrow'
import { regularSpaces, spacesOn } from '@shared/ops'
import type { Space, ViewState } from '@shared/types'

/** whether main's space.delete would take this space: never a private one, nothing from a private window, and only with another regular space left */
function mayDeleteSpace(vs: ViewState, space: Space): boolean {
  return spacesOn(vs.state) && !space.incognito && !vs.window.incognito && regularSpaces(vs.state).length > 1
}

export function App(): ReactNode {
  const vs = useView((s) => s.vs)
  const space = vs ? activeSpace(vs) : undefined
  const { dark } = useSpaceTheme(space, vs?.systemDark ?? false)
  const overlay = vs?.window.overlay ?? null

  const byToolbar = overlay?.kind === 'sidebar' && overlay.byToolbar === true
  useEffect(() => {
    if (overlay?.kind !== 'sidebar') return
    refreshPlatform()
    // opened for the downloads panel from the toolbar, the pointer is not over it yet: a leave counts once it was
    let entered = !byToolbar
    const enter = (): void => void (entered = true)
    const leave = (): void => {
      if (entered) void invoke('sidebar.peek', { show: false })
    }
    const root = document.documentElement
    root.addEventListener('mousemove', enter)
    root.addEventListener('mouseleave', leave)
    return () => {
      root.removeEventListener('mousemove', enter)
      root.removeEventListener('mouseleave', leave)
    }
  }, [overlay?.kind, byToolbar])

  if (!vs || !overlay) return null

  switch (overlay.kind) {
    case 'commandbar':
      return (
        <div className="fixed inset-0 bg-[var(--backdrop)]" onMouseDown={(e) => e.target === e.currentTarget && invoke('commandbar.close')}>
          <div className="flex justify-center" style={{ paddingTop: '20vh' }} onMouseDown={(e) => e.target === e.currentTarget && invoke('commandbar.close')}>
            <CommandBar key={overlay.seq} vs={vs} mode={overlay.mode} initialQuery={overlay.query} />
          </div>
        </div>
      )
    case 'find':
      return <FindBar key={overlay.seq} query={overlay.query} active={overlay.active} matches={overlay.matches} replace={overlay.replace} waiting={overlay.waiting} stoppedAt={overlay.stoppedAt} />
    case 'spaceEdit': {
      const target = vs.state.spaces.find((s) => s.id === overlay.spaceId)
      if (!target) return null
      return (
        <div
          className="fixed inset-0 flex items-start justify-center bg-[var(--backdrop)]"
          style={{ paddingTop: '18vh' }}
          onMouseDown={(e) => e.target === e.currentTarget && invoke('overlay.close')}
        >
          <SpaceEditor key={overlay.seq} space={target} canDelete={mayDeleteSpace(vs, target)} profiles={vs.state.profiles} spaces={spacesOn(vs.state)} systemDark={vs.systemDark} />
        </div>
      )
    }
    case 'sidebar':
      return (
        <div className="h-full pr-2">
          <SpaceBackground space={space} dark={dark} className="h-full overflow-hidden rounded-r-xl" style={{ boxShadow: '0 12px 32px rgba(0,0,0,0.25)' }}>
            <Sidebar vs={vs} peek />
            <DownloadsPanel windowId={vs.window.id} />
          </SpaceBackground>
        </div>
      )
    case 'dialog':
      return <Dialogs key={overlay.seq} vs={vs} dialog={overlay} />
    case 'toast':
      return (
        <div className="flex h-full items-center justify-center p-1">
          <div className="rounded-full bg-[var(--fg)] px-4 py-2 text-[13px] font-semibold text-(color:--card)" style={{ boxShadow: 'var(--shadow)' }}>
            {overlay.message}
          </div>
        </div>
      )
    // round 2a
    case 'splitDrop':
      return <SplitDropZones key={overlay.seq} hover={overlay.edge} />
    // round 3a
    case 'siteSettings':
      return <SiteSettings key={overlay.seq} vs={vs} />
    case 'stylePanel':
      return <StylePanel key={overlay.seq} vs={vs} />
    case 'popupMenu':
      return <PopupMenu key={overlay.seq} vs={vs} itemId={overlay.itemId} />
    // round 8
    case 'permission':
      return <PermissionPrompt key={overlay.promptId} vs={vs} prompt={overlay} />
    case 'swipe':
      return <SwipeArrow key={overlay.seq} dir={overlay.dir} progress={overlay.progress} armed={overlay.armed} />
    default:
      return null
  }
}
