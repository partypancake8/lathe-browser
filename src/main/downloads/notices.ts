// What the windows are told about downloads beside the list itself (commands/platform.ts sends that to each sidebar):
//   - a page in full screen covers the sidebar and the toolbar: the window whose page started a download, or
//     where Retry was clicked since, gets a message over the page when it starts and when it ends
//   - the sidebar shown over the page (the overlay view) gets the list too
//   - with the sidebar hidden, the button and the notice in the toolbar open the panel in the sidebar over the page
import { app, type Event, type Input, type WebContents } from 'electron'
import type { DownloadEntry } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { plainName } from '@shared/fileNames'
import { movedText } from '@shared/downloadText'
import { platformRuntime, viewerOf } from '../commands/platform'
import { personIn } from '../extensions/api/personIn'
import { theDownloads } from './Downloads'

/** how long the message over a page in full screen stays */
const MESSAGE_MS = 4000

/** a file name with its middle left out when it is long: the start and the ending tell files apart */
export function shortName(name: string, max = 40): string {
  const c = Array.from(name)
  if (c.length <= max) return name
  const tail = Math.floor(max / 2)
  return `${c.slice(0, max - tail - 1).join('')}…${c.slice(-tail).join('')}`
}

function message(d: DownloadEntry): string {
  return [state(d), movedText(d)].filter(Boolean).join('. ')
}

function state(d: DownloadEntry): string {
  const name = shortName(plainName(d.filename))
  if (d.state === 'progressing') return `Downloading ${name}`
  if (d.state === 'completed') return d.taken ? `Downloaded as ${name}` : d.badFolder ? `Downloaded ${name} to another folder` : `Downloaded ${name}`
  return d.state === 'cancelled' ? `Download cancelled: ${name}` : `Download failed: ${name}`
}

function sendToOverlay(w: SwyrWindow): void {
  const wc = w.overlay.webContents
  if (!w.closed && !wc.isDestroyed()) wc.send('swyr:event', { type: 'platform', platform: platformRuntime(w) })
}

/**
 * the sidebar over the page for the downloads panel. The pointer that asked for it is in the toolbar, not over the sidebar:
 * as elsewhere it goes when the pointer leaves it (overlay/App.tsx), and until the pointer was there, with a click on a page
 * of the window or with Escape
 */
function sidebarForPanel(core: Core, w: SwyrWindow): void {
  // (as sidebar.peek: not over a page in full screen)
  if (w.gone() || w.fullPage()) return
  const over = (): string | undefined => w.overlayState?.kind
  if (over() === 'sidebar') return
  // the find bar and a swipe's arrow leave the toolbar free for a click
  if (over() === 'find') w.closeOverlay(personIn(w.win, core.test))
  // anything else that is open now is a question to answer first
  if (over() && over() !== 'toast' && over() !== 'swipe') return
  w.openOverlay({ kind: 'sidebar', byToolbar: true }, false)
  const seq = w.overlayState?.seq
  const watched = new Map<WebContents, () => void>()
  const end = (): void => {
    app.off('web-contents-created', onNew)
    for (const off of watched.values()) off()
    watched.clear()
  }
  /** it is still that sidebar; else nothing is watched any more */
  const there = (): boolean => {
    const is = !w.gone() && w.overlayState?.kind === 'sidebar' && w.overlayState.seq === seq
    if (!is) end()
    return is
  }
  const watch = (wc: WebContents): void => {
    const ui = wc === w.shell.webContents || wc === w.overlay.webContents
    const onMouse = (_e: Event, mouse: { type: string }): void => {
      if (mouse.type === 'mouseDown' && !ui && w.tabs.idOf(wc) && there()) {
        end()
        w.closeOverlay(false)
      }
    }
    const onKey = (e: Event, input: Input): void => {
      if (input.type !== 'keyDown' || input.key !== 'Escape' || (!ui && !w.tabs.idOf(wc)) || !there()) return
      e.preventDefault()
      end()
      w.closeOverlay(false)
    }
    wc.on('before-mouse-event', onMouse)
    wc.on('before-input-event', onKey)
    const gone = (): void => void watched.delete(wc)
    wc.once('destroyed', gone)
    watched.set(wc, () => {
      if (wc.isDestroyed()) return
      wc.off('before-mouse-event', onMouse)
      wc.off('before-input-event', onKey)
      wc.off('destroyed', gone)
    })
  }
  const onNew = (_e: Event, wc: WebContents): void => {
    if (there()) watch(wc)
  }
  app.on('web-contents-created', onNew)
  for (const wc of [w.shell.webContents, w.overlay.webContents, ...[...w.tabs.views.values()].map((v) => v.webContents)]) if (!wc.isDestroyed()) watch(wc)
}

export function startDownloadNotices(core: Core): void {
  const downloads = theDownloads()
  if (!downloads) return
  core.commands.register('downloads.seen', async ({ w }, p) => {
    // look: rows of a list that was just opened, whose files are looked for
    if (Array.isArray(p.look)) await downloads.look(p.look, viewerOf(w))
    return downloads.markSeen(Array.isArray(p.ids) ? p.ids : [])
  })
  // the overlay knows that the panel is open before the sidebar comes over the page for it
  core.commands.wrap('downloads.open', (open) => async (ctx, p) => {
    const is = await open(ctx, p)
    if (!ctx.w) return is
    sendToOverlay(ctx.w)
    // asked for in the toolbar of a window without its sidebar
    if (p.peek === true && !ctx.w.sidebarVisible()) {
      if (is) sidebarForPanel(core, ctx.w)
      else await core.commands.run('sidebar.peek', { show: false }, ctx.w)
    }
    return is
  })
  // (in place of the command as commands/platform.ts has it, which does not say in which window it was given)
  core.commands.wrap('downloads.retry', () => ({ w }, p) => typeof p.id === 'string' && downloads.retry(p.id, w?.id))

  /** whether each download was under way when last looked at */
  let ran = new Map<string, boolean>()
  let timer: NodeJS.Timeout | null = null
  downloads.watchers.push(() => {
    const now = new Map<string, boolean>()
    for (const d of downloads.list) {
      if (d.asking && d.state !== 'interrupted') continue
      const runs = d.state === 'progressing'
      now.set(d.id, runs)
      if (ran.get(d.id) === runs) continue
      const w = core.windows.find((x) => x.id === d.windowId)
      // (with the address bar shown in full screen the toolbar has the notice)
      if (w && !w.gone() && w.fullPage() && core.store.state.settings.addressBarInFullScreen !== true) w.toast(message(d), { ms: MESSAGE_MS, wide: true })
    }
    ran = now
    timer ??= setTimeout(() => {
      timer = null
      for (const w of core.windows) if (w.overlayState?.kind === 'sidebar') sendToOverlay(w)
    }, 60)
  })
}
