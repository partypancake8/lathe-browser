// The spare page: one page made ahead, blank and out of sight, with its renderer process already running, so a new tab
// does not wait for a process to start (the engine keeps no spare one in Electron). It has exactly what a new tab of
// its profile would be made with (same session, preload and secure preferences) and is used once, by the next tab
// opened in that profile; another is made once things are quiet. It never loads anything but about:blank, no private
// window ever gets or causes one, and it is dropped rather than kept when its profile, its process or the app goes.
import { app, WebContentsView, type Session, type WebContents } from 'electron'
import { markSpare } from './spareMark'
import { securePrefs } from '../security/Hardening'
import { preloadPath } from './ShellView'
import { appQuitting } from '../util/QuitGuard'

/** how long after the last page finished loading a spare one is made */
export const SPARE_DELAY_MS = 500

/** the view every tab page is made with */
export function makePageView(session: Session): WebContentsView {
  return new WebContentsView({
    webPreferences: securePrefs({
      session,
      preload: preloadPath('page'),
      scrollBounce: true
    })
  })
}

export class SparePage {
  private spare: { view: WebContentsView; ses: Session; ready: boolean } | null = null
  private timer: NodeJS.Timeout | null = null

  /** maxMb: no spare page is made while the app uses more memory than this */
  constructor(private readonly maxMb: number) {}

  /**
   * a page finished loading: make a spare one soon, for the session `next` names then (null: none is made, and one
   * already there stays). Asked for again before that, the wait starts over, so it never competes with pages loading.
   */
  want(next: () => Session | null): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (!appQuitting()) this.make(next())
    }, SPARE_DELAY_MS)
    this.timer.unref()
  }

  /** the spare page for a new tab of this session, if it is ready; it is the caller's from here on */
  take(ses: Session): WebContentsView | null {
    const s = this.spare
    if (!s || !s.ready || s.ses !== ses) return null
    this.spare = null
    const wc = s.view.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) {
      this.close(s.view)
      return null
    }
    markSpare(wc)
    return s.view
  }

  /** the spare page goes (its profile, or every window, did) */
  drop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const s = this.spare
    this.spare = null
    if (s) this.close(s.view)
  }

  /** its contents, from the moment they are made (test runs read it) */
  get contents(): WebContents | null {
    return this.spare?.view.webContents ?? null
  }

  private make(ses: Session | null): void {
    if (!ses || !ses.isPersistent()) return
    if (this.spare && this.spare.ses !== ses) this.drop()
    if (this.spare) return
    if (app.getAppMetrics().reduce((a, m) => a + m.memory.workingSetSize, 0) / 1024 > this.maxMb) return
    const view = makePageView(ses)
    const wc = view.webContents
    const s = { view, ses, ready: false }
    this.spare = s
    const lost = (): void => {
      if (this.spare !== s) return
      this.spare = null
      this.close(view)
    }
    wc.once('destroyed', lost)
    wc.once('render-process-gone', lost)
    wc.loadURL('about:blank').then(() => (s.ready = true), lost)
  }

  private close(view: WebContentsView): void {
    const wc = view.webContents
    if (wc && !wc.isDestroyed()) wc.close()
  }
}
