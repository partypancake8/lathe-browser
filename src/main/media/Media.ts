// Media: which tab of a window plays audio or video, sidebar controls, and automatic picture-in-picture.
import type { WebContents, WebFrameMain } from 'electron'
import type { CaptureState, Item, MediaEntry, MediaRuntime, TabRuntime } from '@shared/types'
import { itemTitle } from '@shared/ops'
import type { Commands } from '../commands/Commands'
import { panesInFront } from '../commands/split'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { closeCapture, reopenCapture, type CaptureKinds } from './CaptureGrants'
import { reloadPage } from '../dialogs/PageDialogs'
import { noteMediaTracker } from '../test/MediaMarks'
import { runAsGesture } from '../security/UserGesture'
import { shownUrl } from '../views/spareMark'

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
/** headless test runs keep every page silent (see index.ts): a tab swyr unmutes stays muted underneath */
const SILENT_TEST = process.env.SWYR_TEST === '1' && process.env.SWYR_AUDIO !== '1'

/** the video of a frame that picture-in-picture would take. auto: swyr goes there by itself, and one its page has muted, or set to a volume of 0, stays */
const pipVideo = (auto: boolean): string =>
  `[...document.querySelectorAll('video')].find((v) => !v.paused && !v.ended && v.readyState > 2 && !v.disablePictureInPicture${auto ? ' && !v.muted && v.volume > 0' : ''})`

/** whether this frame has one (asked of every frame, as no user gesture) */
const pipCan = (auto: boolean): string => `(() => document.pictureInPictureEnabled && !document.pictureInPictureElement && Boolean(${pipVideo(auto)}))()`

/** request picture-in-picture for it, if any; resolves true when it entered */
const pipEnter = (auto: boolean): string => `(async () => {
  try {
    if (!document.pictureInPictureEnabled || document.pictureInPictureElement) return false
    const v = ${pipVideo(auto)}
    if (!v) return false
    await v.requestPictureInPicture()
    return true
  } catch (e) {
    return false
  }
})()`

export const PIP_EXIT = `(async () => {
  try {
    if (!document.pictureInPictureElement) return false
    await document.exitPictureInPicture()
    return true
  } catch (e) {
    return false
  }
})()`

/** pause everything that plays, or resume the most recent element; returns the new state */
export const MEDIA_TOGGLE = `(() => {
  const els = [...document.querySelectorAll('video, audio')]
  const playing = els.filter((e) => !e.paused && !e.ended)
  if (playing.length) {
    els.forEach((e) => delete e.dataset.swyrPaused)
    playing.forEach((e) => {
      e.dataset.swyrPaused = '1'
      e.pause()
    })
    return 'paused'
  }
  // resume everything the last toggle paused, else the most recent element
  const marked = els.filter((e) => e.dataset.swyrPaused === '1')
  const resume = marked.length ? marked : [els.find((e) => e.currentTime > 0) || els[0]].filter(Boolean)
  if (!resume.length) return 'none'
  resume.forEach((e) => {
    delete e.dataset.swyrPaused
    const p = e.play()
    if (p && p.catch) p.catch(() => undefined)
  })
  return 'playing'
})()`

export const MEDIA_PAUSE = `(() => { document.querySelectorAll('video, audio').forEach((e) => e.pause()); return true })()`

/** whether anything in this frame plays */
const MEDIA_PLAYING = `[...document.querySelectorAll('video, audio')].some((e) => !e.paused && !e.ended)`

/** pause what plays in this frame and mark it, so the next toggle resumes it */
const MEDIA_PAUSE_MARK = `(() => {
  const els = [...document.querySelectorAll('video, audio')]
  els.forEach((e) => delete e.dataset.swyrPaused)
  els.filter((e) => !e.paused && !e.ended).forEach((e) => { e.dataset.swyrPaused = '1'; e.pause() })
  return true
})()`

/** every live frame of a page: the main frame first, then its iframes (media often plays in an embed) */
function framesOf(wc: WebContents): WebFrameMain[] {
  try {
    const main = wc.mainFrame
    return main ? [main, ...main.framesInSubtree.filter((f) => f !== main)] : []
  } catch {
    return []
  }
}

/** how long a frame's answer is waited for: a hung page never answers, and the media bar must not wait on it */
const FRAME_WAIT_MS = 1500

/**
 * run a script in every frame of a page and collect what each returned (undefined: no answer in FRAME_WAIT_MS). Never
 * as a user gesture: that would give every frame, those of other sites included, the engine's user activation (and
 * with it the pop-up blocker's, see security/PopupEngine). A step that needs one runs in the single frame it is for.
 */
export async function inEveryFrame(wc: WebContents, code: string): Promise<unknown[]> {
  if (wc.isDestroyed()) return []
  const frames = framesOf(wc)
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), FRAME_WAIT_MS)))
  try {
    return await Promise.all(frames.map((f) => Promise.race([f.executeJavaScript(code, false).catch(() => undefined), late])))
  } finally {
    clearTimeout(timer)
  }
}

/** recently played media this session (not saved), newest first, for the Library's Media section */
const RECENT_LIMIT = 20
const recent: Array<MediaEntry & { playedAt: number }> = []
/** the profile each of them played in */
const recentProfile = new WeakMap<MediaEntry, string>()

function remember(entry: MediaEntry, profileId: string): void {
  const i = recent.findIndex((r) => r.url === entry.url)
  if (i >= 0) recent.splice(i, 1)
  const kept = { ...entry, playing: false, playedAt: Date.now() }
  recentProfile.set(kept, profileId)
  recent.unshift(kept)
  if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT
}

/** what played earlier this session, newest first */
export function recentMedia(): Array<MediaEntry & { playedAt: number }> {
  return recent.map((r) => ({ ...r }))
}

/** Clear Browsing Data, and a deleted profile: forget what a profile played from a time on (undefined: all of it); returns how many went */
export function clearRecentMedia(profileId: string, from?: number): number {
  const before = recent.length
  const kept = recent.filter((r) => recentProfile.get(r) !== profileId || (from !== undefined && r.playedAt < from))
  recent.splice(0, recent.length, ...kept)
  return before - recent.length
}

/**
 * picture-in-picture for the first frame (main frame, then iframes) whose video can enter it. Entering needs a user
 * gesture: only that one frame gets one (asking which frame it is takes none). away: for a tab swyr sends there by
 * itself, whether it is still out of sight, asked once the page has said which frame it is
 */
async function enterPip(wc: WebContents, away?: () => boolean): Promise<boolean> {
  const auto = away !== undefined
  const frames = framesOf(wc)
  const can = await inEveryFrame(wc, pipCan(auto))
  const f = frames[can.findIndex((x) => x === true)]
  if (!f || (away && !away())) return false
  return (await runAsGesture(wc, pipEnter(auto), { frame: f }).catch(() => false)) === true
}

/** how long after a tab starts to play the engine may still have to say that it is heard */
const UNHEARD_MS = 3000
/** how long after a tab was paused or stopped the engine may still say so */
const FADE_MS = 1000

export class MediaTracker {
  /** tabs of this window that currently play media */
  readonly playing = new Set<string>()
  /** the tab shown in the sidebar media bar */
  current: string | null = null
  /** when each tab with a page last started to play, the last one at the end */
  private readonly startedAt = new Map<string, number>()
  /** when a tab was last paused or stopped */
  private readonly endedAt = new Map<string, number>()
  /** tabs we put into picture-in-picture */
  readonly pip = new Set<string>()
  /** tabs the person muted in a private or a blank window, which has no key: kept in memory only */
  private readonly mutedHere = new Set<string>()
  /**
   * tabs the person muted in this window; kept while the tab is unloaded, so it comes back muted. A regular window's are
   * in the store by its key, and so are there after a restart. A pinned tab or a favorite has a page in each window, and
   * is muted in the window it was muted in
   */
  readonly muted = {
    has: (id: string): boolean => (this.w.key ? this.w.core.store.isMuted(id, this.w.key) : this.mutedHere.has(id))
  }
  /** tabs whose page visit was handed the camera, microphone or screen (told by main's grants, CaptureGrants.ts) */
  readonly capture = new Map<string, CaptureState & { fromFrame: boolean }>()

  constructor(private readonly w: SwyrWindow) {
    noteMediaTracker(this)
  }

  wire(id: string, wc: WebContents): void {
    // (a tab's own page is wired before its first load starts)
    if (this.muted.has(id)) wc.setAudioMuted(true)
    // a new document of the main frame (a navigation or a reload) holds nothing until it asks again; did-navigate is
    // the main frame's only, so an iframe that navigates leaves the mark
    wc.on('did-navigate', () => {
      reopenCapture(wc)
      this.clearCapture(id)
    })
    wc.on('render-process-gone', () => {
      reopenCapture(wc)
      this.clearCapture(id)
    })
    const started = (): void => {
      const fresh = !this.playing.has(id) || this.current !== id
      this.playing.add(id)
      this.startedAt.delete(id)
      this.startedAt.set(id, Date.now())
      this.current = id
      if (fresh) this.record(id, wc)
      this.w.core.scheduleBroadcast()
    }
    // fires for media in any frame of the page, iframes included
    wc.on('media-started-playing', started)
    // an iframe player that makes sound counts as playing even if the media event was missed
    const heard = (): void => {
      if (wc.isDestroyed() || !wc.isCurrentlyAudible()) return
      if (this.playing.has(id)) this.passBar()
      else started()
    }
    wc.on('audio-state-changed', (e) => {
      if (!e.audible) return
      // (of a tab just paused or stopped the engine may say so late: asked again once that is over)
      const rest = (this.endedAt.get(id) ?? 0) + FADE_MS - Date.now()
      if (this.playing.has(id) || rest <= 0) heard()
      else setTimeout(heard, rest + 100).unref()
    })
    wc.on('media-paused', () => {
      // another frame of the page may still be playing
      void inEveryFrame(wc, MEDIA_PLAYING).then((r) => {
        if (r.some((x) => x === true)) return
        this.playing.delete(id)
        this.ended(id)
        this.w.core.scheduleBroadcast()
      })
    })
  }

  /** a tab paused or was stopped: the bar goes on, now or once the engine no longer says that this one is heard */
  private ended(id: string): void {
    this.endedAt.set(id, Date.now())
    this.passBar(id)
    setTimeout(() => this.passBar(id), FADE_MS + 100).unref()
  }

  /**
   * the tab in the bar no longer plays, or none is in it: the bar goes to the tab of this window that started last of
   * those the engine says are heard and that are not muted in the sidebar. The engine hears what no search of the page
   * for players finds (Web Audio, an audio object that is not in the page). With none it goes to one that started so
   * lately that the engine may not have said so yet, else it stays as it is. not: the tab that just ended
   */
  private passBar(not?: string): void {
    if (this.current !== null && this.playing.has(this.current)) return
    const now = Date.now()
    const ids = [...this.startedAt.keys()].reverse().filter((id) => id !== not && id !== this.current && !this.muted.has(id))
    const heard = (id: string): boolean => {
      const wc = this.w.tabs.get(id)?.webContents
      return wc !== undefined && !wc.isDestroyed() && wc.isCurrentlyAudible() && (this.playing.has(id) || now - (this.endedAt.get(id) ?? 0) > FADE_MS)
    }
    const next = ids.find(heard) ?? ids.find((id) => this.playing.has(id) && now - (this.startedAt.get(id) ?? 0) < UNHEARD_MS)
    if (next === undefined) return
    this.playing.add(next)
    this.current = next
    this.w.core.scheduleBroadcast()
  }

  /**
   * the item with the address, title and icon of this window's page of it, which is the one that plays here. A pinned
   * tab or a favorite has a page in each window, and the item keeps those of only one of them; a tab in one window's
   * own list has one page, and the item is as that page wrote it. A name the person gave the tab stays
   */
  pageOf(item: Item): Item {
    const shared = item.windowKey === undefined && item.blankWindow === undefined
    return shared ? this.w.ownPage(item) : item
  }

  /** note a tab that started playing in the session's media history (never for private windows) */
  private record(id: string, wc: WebContents): void {
    if (this.w.space().incognito) return
    const kept = this.w.core.store.state.items.find((i) => i.id === id)
    const item = kept && this.pageOf(kept)
    const url = item?.url || (wc.isDestroyed() ? '' : shownUrl(wc))
    if (!url) return
    remember({ itemId: id, windowId: this.w.id, title: item ? itemTitle(item) : url, url, favicon: item?.favicon ?? null, playing: true }, item?.profileId ?? this.w.space().profileId)
  }

  /**
   * a tab's page went: its marks go; muted stays only while the tab itself does (unloaded, or loading again), which the
   * store sees to for a regular window
   */
  forget(id: string): void {
    if (!this.w.core.store.state.items.some((i) => i.id === id)) this.mutedHere.delete(id)
    this.capture.delete(id)
    this.playing.delete(id)
    this.pip.delete(id)
    this.startedAt.delete(id)
    this.endedAt.delete(id)
    if (this.current === id) {
      this.current = null
      this.passBar()
    }
  }

  /** mute or unmute a tab (undefined: toggle); returns whether it is muted now */
  setMuted(id: string, muted?: boolean): boolean {
    const next = muted ?? !this.muted.has(id)
    if (this.w.key) this.w.core.store.noteMuted(id, this.w.key, next)
    else if (next) this.mutedHere.add(id)
    else this.mutedHere.delete(id)
    // (a tab in another window's own list is not muted from here)
    const now = this.muted.has(id)
    const wc = this.w.tabs.get(id)?.webContents
    if (wc && !wc.isDestroyed()) wc.setAudioMuted(now || SILENT_TEST)
    if (!now) this.passBar()
    this.w.core.scheduleBroadcast()
    return now
  }

  /** main handed a capture device to a frame of this tab's page: the mark goes on (or back to "in use") */
  noteGrant(id: string, kinds: CaptureKinds, frameHost: string | null): void {
    const c = this.capture.get(id) ?? { camera: false, microphone: false, screen: false, live: true, frames: [], fromFrame: false }
    c.camera ||= Boolean(kinds.camera)
    c.microphone ||= Boolean(kinds.microphone)
    c.screen ||= Boolean(kinds.screen)
    c.live = true
    if (frameHost !== null) {
      c.fromFrame = true
      if (frameHost && !c.frames.includes(frameHost)) c.frames = [...c.frames, frameHost].slice(0, 8)
    }
    this.capture.set(id, c)
    this.w.core.scheduleBroadcast()
  }

  /**
   * what the page's own main world says it still holds (preload/capture.ts). Only a hint: it can turn a granted mark
   * quieter ("allowed on this page") or back to "in use", and never adds or removes the mark. A device handed to an
   * embedded frame is out of the page script's sight, so then the hint is ignored.
   */
  pageReport(id: string, holding: boolean): void {
    const c = this.capture.get(id)
    if (!c || c.fromFrame || c.live === holding) return
    c.live = holding
    this.w.core.scheduleBroadcast()
  }

  /** the page visit ended (navigation, reload, crash): nothing is held any more */
  clearCapture(id: string): void {
    if (this.capture.delete(id)) this.w.core.scheduleBroadcast()
  }

  /**
   * the row's Stop: no device is handed to this page visit any more, the page's tracks are ended where the page lets
   * swyr reach them, and the tab reloads, which is what makes sure: a new document holds nothing it did not ask for.
   */
  stopCapture(id: string): boolean {
    const wc = this.w.tabs.get(id)?.webContents
    if (!this.capture.has(id) || !wc || wc.isDestroyed()) return false
    closeCapture(wc)
    try {
      wc.mainFrame.send('swyr:captureStop')
    } catch {
      /* the page is going away */
    }
    reloadPage(wc, false, true)
    return true
  }

  /** a tab's runtime as the sidebar sees it: whether it plays sound, is muted, or holds a capture device */
  decorate(id: string, r: TabRuntime): TabRuntime {
    const playing = this.playing.has(id)
    const muted = this.muted.has(id)
    const capturing = this.capture.get(id)
    if (!playing && !muted && !capturing) return r
    return { ...r, ...(playing ? { audible: true } : {}), ...(muted ? { muted: true } : {}), ...(capturing ? { capturing: { camera: capturing.camera, microphone: capturing.microphone, screen: capturing.screen, live: capturing.live, frames: [...capturing.frames] } } : {}) }
  }

  /** a tab that plays media or holds a capture device (a call) must not be evicted from the warm cache */
  protects(id: string): boolean {
    return this.playing.has(id) || this.current === id || this.capture.has(id)
  }

  runtime(): MediaRuntime | null {
    const id = this.current
    if (!id) return null
    const item = this.w.core.store.state.items.find((i) => i.id === id)
    if (!item || !this.w.tabs.get(id)) return null
    return { itemId: id, title: itemTitle(this.pageOf(item)), playing: this.playing.has(id) }
  }

  /**
   * mark a tab as sent to picture-in-picture by swyr, only while the page that entered it is still the tab's page: a
   * tab closed or unloaded while the request was under way (forget() already ran) keeps no mark
   */
  markPip(id: string, wc: WebContents): void {
    if (wc.isDestroyed() || this.w.tabs.get(id)?.webContents !== wc) return
    this.pip.add(id)
  }

  /** tab views just left or joined the content area */
  onVisibility(hidden: string[], shown: string[]): void {
    const auto = this.w.core.store.state.settings.pipAuto
    for (const id of shown) {
      if (!this.pip.has(id)) continue
      this.pip.delete(id)
      const wc = this.w.tabs.get(id)?.webContents
      if (wc && !wc.isDestroyed()) void inEveryFrame(wc, PIP_EXIT)
    }
    if (!auto) return
    for (const id of hidden) {
      if (!this.playing.has(id)) continue
      const wc = this.w.tabs.get(id)?.webContents
      if (!wc || wc.isDestroyed()) continue
      const away = (): boolean => !panesInFront(this.w).ids.includes(id)
      void enterPip(wc, away).then((ok) => {
        if (!ok) return
        if (away()) this.markPip(id, wc)
        // shown again while its video went there
        else if (!wc.isDestroyed()) void inEveryFrame(wc, PIP_EXIT)
      })
    }
  }

  async toggle(id: string): Promise<string> {
    const wc = this.w.tabs.get(id)?.webContents
    if (!wc || wc.isDestroyed()) return 'none'
    // media in iframes counts: pause every frame when any plays, else resume in each frame (no user gesture: pages
    // may play without one, Electron's default autoplay policy)
    const answers = await inEveryFrame(wc, MEDIA_PLAYING)
    // no frame answered: the page is hung, and a play or pause sent now would land whenever it wakes up
    if (answers.length && answers.every((x) => x === undefined)) return 'none'
    const playing = answers.some((x) => x === true)
    if (playing) {
      await inEveryFrame(wc, MEDIA_PAUSE_MARK)
      return 'paused'
    }
    const r = await inEveryFrame(wc, MEDIA_TOGGLE)
    return r.includes('playing') ? 'playing' : 'none'
  }

  async stop(id: string): Promise<boolean> {
    // the tab leaves the bar at once; the pause reaches the page when it answers (a hung page may never). Another tab
    // that is heard goes on, and takes its place
    this.playing.delete(id)
    if (this.current === id) this.current = null
    this.ended(id)
    this.w.core.scheduleBroadcast()
    const wc = this.w.tabs.get(id)?.webContents
    if (wc && !wc.isDestroyed()) void inEveryFrame(wc, MEDIA_PAUSE)
    return true
  }
}

export function registerMediaCommands(c: Commands): void {
  c.register('media.toggle', async ({ w }, p) => {
    const id = str(p.itemId) ?? w?.media.current
    if (!w || !id) return 'none'
    return w.media.toggle(id)
  })
  c.register('media.close', async ({ w }, p) => {
    const id = str(p.itemId) ?? w?.media.current
    if (!w || !id) return false
    return w.media.stop(id)
  })
  c.register('media.activate', ({ core, w }, p) => {
    const id = str(p.itemId) ?? w?.media.current
    if (!w || !id) return false
    return core.commands.run('tab.activate', { id }, w)
  })
  c.register('tab.toggleMute', ({ w }, p) => {
    const id = str(p.id) ?? str(p.itemId) ?? w?.focusedItemId() ?? undefined
    if (!w || !id || !w.core.store.state.items.some((i) => i.id === id)) return false
    return w.media.setMuted(id, typeof p.muted === 'boolean' ? p.muted : undefined)
  })
  c.register('tab.stopCapture', ({ w }, p) => {
    const id = str(p.id) ?? str(p.itemId) ?? w?.focusedItemId() ?? undefined
    if (!w || !id) return false
    return w.media.stopCapture(id)
  })
  c.register('media.pip', async ({ w }, p) => {
    const id = str(p.itemId) ?? w?.media.current
    const wc = id ? w?.tabs.get(id)?.webContents : undefined
    if (!w || !id || !wc || wc.isDestroyed()) return false
    const ok = await enterPip(wc)
    if (ok) w.media.markPip(id, wc)
    return ok
  })
}
