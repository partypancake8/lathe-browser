// Screen sharing (navigator.mediaDevices.getDisplayMedia) for Meet, Zoom, Teams and the like.
//
// Two steps, both per request. The 'display-capture' permission request (PermissionPrompts.ts, screenGate) lets a
// request through only from a web page in a tab, on an http(s) site not set to Block in Site Settings, right after a
// click or key press in the frame that asks (or a frame that speaks for it, UserGesture.ts; a click elsewhere in the
// tab does not count), and that click is used up: one click, one picker. swyr's own pages and extensions never get it. Then a picker asks every time: the
// macOS picker where the system has one (macOS 15 and later), else swyr's picker in the window's overlay, which lists
// the screens, the windows and the tabs of the same profile (never swyr:// pages). Sharing a tab can share its audio.
// Nothing is ever granted without the picker, and cancelling it refuses the request. The site is listed as allowed
// in Site Settings (where Block stops it) only once swyr's picker has handed a stream over; a cancelled or failed
// share records nothing, and neither does the macOS picker, which never says what happened.
//
// Test runs never touch the screen: no macOS picker, no desktopCapturer (its first use brings up the Screen
// Recording question), so the picker lists tabs only and the test answers it with permission.respond.
import { desktopCapturer, webContents as allWebContents, type DesktopCapturerSource, type Session, type WebContents } from 'electron'
import type { ScreenSource } from '@shared/types'
import type { Core } from '../windows/WindowManager'
import { classify } from '../security/IpcGuard'
import { schemeOf } from '../security/urlPolicy'
import { askScreen, screenGate, topOf } from './PermissionPrompts'
import { decisions, originOf, setDecision } from './SiteSettings'
import { captureGrant, documentOf } from '../media/CaptureGrants'
import { shownTitle, shownUrl } from '../views/spareMark'

const THUMB_WIDTH = 240
const THUMB_TIMEOUT_MS = 1500

/** whether a tab may be offered for sharing to a page in session ses */
function shareableTab(wc: WebContents, ses: Session): boolean {
  if (wc.isDestroyed() || wc.session !== ses) return false
  const s = classify(wc)
  if (!s || s.role !== 'webPage') return false
  const scheme = schemeOf(wc.getURL())
  return scheme === 'http' || scheme === 'https'
}

async function tabThumbnail(wc: WebContents): Promise<string | undefined> {
  try {
    const img = await Promise.race([
      wc.capturePage(undefined, { stayHidden: true }),
      new Promise<null>((r) => setTimeout(() => r(null), THUMB_TIMEOUT_MS).unref?.())
    ])
    if (!img || img.isEmpty()) return undefined
    return img.resize({ width: THUMB_WIDTH, quality: 'good' }).toDataURL()
  } catch {
    return undefined
  }
}

/** the tabs of this profile a page may share, the asking tab first */
async function tabSources(core: Core, asker: WebContents, ses: Session): Promise<ScreenSource[]> {
  const tabs: WebContents[] = []
  for (const w of core.windows) {
    if (w.closed) continue
    for (const id of w.tabs.mru) {
      const wc = w.tabs.get(id)?.webContents
      if (wc && !tabs.includes(wc) && shareableTab(wc, ses)) tabs.push(wc)
    }
  }
  tabs.sort((a, b) => (a === asker ? -1 : b === asker ? 1 : 0))
  return Promise.all(
    tabs.map(async (wc) => {
      const thumbnail = await tabThumbnail(wc)
      return { id: `tab:${wc.id}`, kind: 'tab' as const, name: shownTitle(wc) || shownUrl(wc), ...(thumbnail ? { thumbnail } : {}) }
    })
  )
}

/** screens and windows (never in test runs: desktopCapturer asks macOS for Screen Recording the first time) */
async function desktopSources(core: Core): Promise<DesktopCapturerSource[]> {
  if (core.test) return []
  try {
    return await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: THUMB_WIDTH, height: 150 }, fetchWindowIcons: false })
  } catch {
    return []
  }
}

/** the macOS picker is used where the system has one; tests and other systems use swyr's picker */
export function useSystemPicker(core: Core): boolean {
  return process.platform === 'darwin' && !core.test && process.env.SWYR_SCREEN_PICKER !== 'swyr'
}

/** install the getDisplayMedia handler on a profile session (private windows included) */
export function attachScreenShare(core: Core, ses: Session): void {
  const system = useSystemPicker(core)
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      let answered = false
      const answer = (streams: Parameters<typeof callback>[0]): void => {
        if (answered) return
        answered = true
        try {
          callback(streams)
        } catch {
          /* the frame went away */
        }
      }
      const deny = (): void => answer(null)
      const frame = request.frame
      if (!frame || !request.videoRequested) return deny()
      const wc = allWebContents.fromFrame(frame)
      const origin = originOf(frame.url) || request.securityOrigin
      if (!wc || !request.userGesture || !screenGate(core, wc, ses, origin, frame.url, true)) return deny()
      // the document that asked: once the tab's main frame has left it, the picker's answer grants nothing
      const document = documentOf(wc)
      const isMainFrame = frame === wc.mainFrame || frame.parent === null
      // a stream handed over: the site is listed in Site Settings, where Block stops it
      const shared = (streams: Parameters<typeof callback>[0]): void => {
        // the tab's capture indicator hears of the stream as it is handed over (any frame, iframes included)
        if (!captureGrant(wc, { screen: true }, { url: frame.url, isMainFrame }, true, document)) return deny()
        answer(streams)
        if (!decisions(core, origin, ses).screen) setDecision(core, origin, 'screen', 'allow', ses)
      }
      void (async () => {
        const [tabs, desktop] = await Promise.all([tabSources(core, wc, ses), desktopSources(core)])
        const sources: ScreenSource[] = [
          ...desktop.map((d) => ({
            id: d.id,
            kind: d.id.startsWith('screen:') ? ('screen' as const) : ('window' as const),
            name: d.name,
            ...(d.thumbnail && !d.thumbnail.isEmpty() ? { thumbnail: d.thumbnail.toDataURL() } : {})
          })),
          ...tabs
        ]
        if (!sources.length || wc.isDestroyed() || documentOf(wc) !== document) return deny()
        askScreen(wc, ses, origin, sources, request.audioRequested, (choice) => {
          if (!choice || wc.isDestroyed() || [origin, topOf(wc)].some((o) => o && decisions(core, o, ses).screen === 'deny')) return deny()
          if (choice.startsWith('tab:')) {
            const target = allWebContents.fromId(Number(choice.slice(4)))
            if (!target || !shareableTab(target, ses)) return deny()
            return shared({ video: target.mainFrame, ...(request.audioRequested ? { audio: target.mainFrame } : {}) })
          }
          const src = desktop.find((d) => d.id === choice)
          if (!src) return deny()
          shared({ video: src })
        })
      })().catch(deny)
    },
    { useSystemPicker: system }
  )
}
