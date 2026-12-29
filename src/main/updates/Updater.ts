// Round 7: in-app updates from GitHub Releases through electron-updater.
// The packaged app checks 20 s after launch and every 2 hours, downloads the zip named in latest-mac.yml and
// installs it on quit (or on "Restart to update"). It also checks again whenever swyr comes to the foreground and
// the last check started more than 30 minutes ago (under SWYR_TEST, on every focus). Under SWYR_TEST only SWYR_UPDATE_FEED (a generic feed) is
// checked, and only when a test runs update.check; SWYR_UPDATE_NO_DOWNLOAD=1 stops after "available", and
// SWYR_UPDATE_CONFIG names the update config file a download reads. SWYR_UPDATE_INSTALL=1 lets update.install run there.
import { app, autoUpdater as systemUpdater, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import electronUpdater, { type AppUpdater } from 'electron-updater'
import type { UpdateRuntime } from '@shared/types'
import type { Commands } from '../commands/Commands'
import { REPO_URL } from '../menu/Menu'
import { clearUrgentQuit, quitUrgently } from '../util/QuitGuard'
import { whilePanel } from '../windows/NativePanels'

const TEST = process.env.SWYR_TEST === '1'
const FIRST_CHECK_MS = 20_000
const INTERVAL_MS = 2 * 60 * 60 * 1000
/** a foreground check runs when the last one started longer ago than this */
const FOCUS_GAP_MS = TEST ? 0 : 30 * 60 * 1000
/** a check that has not finished after this long is given up (test runs may shorten it: SWYR_UPDATE_CHECK_TIMEOUT_MS) */
const CHECK_TIMEOUT_MS = (TEST && Number(process.env.SWYR_UPDATE_CHECK_TIMEOUT_MS) > 0 ? Number(process.env.SWYR_UPDATE_CHECK_TIMEOUT_MS) : undefined) ?? 60_000
/** a download with no progress for this long is given up (test runs may shorten it: SWYR_UPDATE_DOWNLOAD_STALL_MS) */
const DOWNLOAD_STALL_MS = (TEST && Number(process.env.SWYR_UPDATE_DOWNLOAD_STALL_MS) > 0 ? Number(process.env.SWYR_UPDATE_DOWNLOAD_STALL_MS) : undefined) ?? 5 * 60_000

/** commands the internal pages (swyr://settings) may run over IPC */
export const UPDATE_PAGE_COMMANDS = ['update.check', 'update.install', 'update.openReleaseNotes', 'update.state']

/**
 * a packaged build without app-update.yml (made with electron-builder --dir and installed by hand) has no feed:
 * it stays quiet instead of reporting the missing file as an error. Tests pretend with SWYR_UPDATE_LOCAL=1.
 */
function localBuild(): boolean {
  if (TEST) return process.env.SWYR_UPDATE_LOCAL === '1'
  return app.isPackaged && !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))
}

const LOCAL_TEXT = 'Installed locally. This copy of lathe does not update itself.'

let state: Omit<UpdateRuntime, 'current'> = { status: 'idle' }
let changed: () => void = () => undefined
let updater: AppUpdater | null = null
/** the running download: its cancel, and the timer that gives it up when it stops making progress */
let download: { cancel: (() => void) | null; timer: NodeJS.Timeout | null } = { cancel: null, timer: null }

function endDownloadWatch(): void {
  if (download.timer) clearTimeout(download.timer)
  download = { cancel: null, timer: null }
}

/**
 * (re)start the no-progress timer of the download. A stalled download (a connection that stops sending without
 * closing) would otherwise keep the status at "downloading", and every later check returns at once on that status:
 * it is cancelled, the version stays on offer with an error, and the next check starts a fresh download.
 */
function watchDownload(u: AppUpdater): void {
  if (download.timer) clearTimeout(download.timer)
  download.timer = setTimeout(() => {
    const cancel = download.cancel
    endDownloadWatch()
    if (state.status !== 'downloading') return
    try {
      cancel?.()
    } catch {
      /* the download is dropped below either way */
    }
    ;(u as unknown as { downloadPromise: unknown }).downloadPromise = null
    set({ status: 'available', percent: undefined, error: 'The download stalled. Check again to retry.', checkedAt: Date.now() })
  }, DOWNLOAD_STALL_MS)
}

export function updateRuntime(): UpdateRuntime {
  return { ...state, current: app.getVersion() }
}

function set(patch: Partial<UpdateRuntime>): void {
  state = { ...state, ...patch }
  changed()
}

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  if (/404|HttpError: 404|Cannot find latest/i.test(text)) return 'No release is published yet.'
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|net::ERR/i.test(text)) return 'Could not reach the update server.'
  return text.split('\n')[0].slice(0, 200)
}

/** the updater, or null when this build cannot update (development builds outside tests) */
function setup(): AppUpdater | null {
  if (updater) return updater
  if (localBuild()) return null
  const feed = TEST ? process.env.SWYR_UPDATE_FEED : undefined
  if (TEST && !feed) return null
  if (!TEST && !app.isPackaged) return null
  const u = electronUpdater.autoUpdater
  u.logger = null
  u.autoDownload = !(TEST && process.env.SWYR_UPDATE_NO_DOWNLOAD === '1')
  u.autoInstallOnAppQuit = true
  if (feed) {
    u.forceDevUpdateConfig = true
    u.setFeedURL({ provider: 'generic', url: feed })
    // the update config a download needs (its cache folder name), from a test's own file
    if (process.env.SWYR_UPDATE_CONFIG) u.updateConfigPath = process.env.SWYR_UPDATE_CONFIG
  }
  u.on('checking-for-update', () => set({ status: 'checking', error: undefined }))
  u.on('update-available', (info) => {
    set({ status: u.autoDownload ? 'downloading' : 'available', version: info.version, percent: u.autoDownload ? 0 : undefined, checkedAt: Date.now() })
    if (u.autoDownload) watchDownload(u)
  })
  u.on('update-not-available', () => set({ status: 'upToDate', version: undefined, percent: undefined, checkedAt: Date.now() }))
  u.on('download-progress', (p) => {
    if (state.status !== 'downloading') return
    watchDownload(u)
    const percent = Math.floor(p.percent)
    if (percent !== state.percent) set({ status: 'downloading', percent })
  })
  u.on('update-downloaded', (info) => {
    endDownloadWatch()
    set({ status: 'ready', version: info.version, percent: 100 })
  })
  u.on('error', (err) => {
    endDownloadWatch()
    // an install that failed does not quit: the next quit is an ordinary one again
    clearUrgentQuit()
    // a failed download or install (Squirrel.Mac refusing the bundle) keeps the version on offer, so the
    // sidebar row and Settings still point at the release page
    if (state.version && (state.status === 'downloading' || state.status === 'available' || state.status === 'ready')) set({ status: 'available', error: message(err), checkedAt: Date.now() })
    else set({ status: 'error', error: message(err), checkedAt: Date.now() })
  })
  // the system's updater says this right before it closes the windows: the person chose to restart, so the mark lets
  // them close without asking their pages. quitAndInstall can wait a while for it; a window closed in that wait asks
  systemUpdater.on('before-quit-for-update', () => quitUrgently('update'))
  updater = u
  return u
}

let lastStart = 0
/** the check under way, and whether a person asked for it (also one who asked while it ran) */
let running: Promise<UpdateRuntime> | null = null
let asked = false

/**
 * check the feed. checkedAt is stamped when a check starts (and again when it finishes), so it moves on every
 * check, failed ones included. background: a check swyr started by itself; a build that cannot update only
 * records the attempt instead of showing an error. Asked for while a check runs: the outcome of that check.
 */
export async function checkForUpdates(opts: { background?: boolean } = {}): Promise<UpdateRuntime> {
  if (state.status === 'ready' || state.status === 'downloading') return updateRuntime()
  if (!running) asked = false
  if (!opts.background) asked = true
  running ??= check().finally(() => (running = null))
  return running
}

async function check(): Promise<UpdateRuntime> {
  lastStart = Date.now()
  const u = setup()
  if (!u) {
    if (localBuild()) set({ status: 'local', error: undefined, checkedAt: undefined })
    else if (!asked) set({ checkedAt: lastStart })
    else set({ status: 'error', error: 'This build does not update itself. Install a release build.', checkedAt: lastStart })
    return updateRuntime()
  }
  set({ checkedAt: lastStart })
  // a check that never settles (a connection that stalls without closing) gives up after CHECK_TIMEOUT_MS: the status
  // leaves "checking" (idle again for a check swyr started by itself, an error for one the person asked for) and the
  // next check starts afresh instead of waiting on the stuck one
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), CHECK_TIMEOUT_MS)))
  try {
    const r = await Promise.race([u.checkForUpdates(), timedOut])
    // the download this check started can be cancelled when it stalls
    const token = r && r !== 'timeout' ? r.cancellationToken : undefined
    if (token && (state.status as UpdateRuntime['status']) === 'downloading') download.cancel = () => token.cancel()
    if (r === 'timeout') {
      ;(u as unknown as { checkForUpdatesPromise: unknown }).checkForUpdatesPromise = null
      if ((state.status as UpdateRuntime['status']) === 'checking') {
        if (!asked) set({ status: 'idle', error: undefined, checkedAt: Date.now() })
        else set({ status: 'error', error: 'The update check did not finish. Try again later.', checkedAt: Date.now() })
      }
    }
  } catch (err) {
    if (state.status !== 'error' && state.status !== 'available') set({ status: 'error', error: message(err), checkedAt: Date.now() })
  } finally {
    clearTimeout(timer)
  }
  return updateRuntime()
}

export function releaseUrl(version = state.version): string {
  return version ? `${REPO_URL}/releases/tag/v${version}` : `${REPO_URL}/releases/latest`
}

export function registerUpdateCommands(c: Commands, onChange: () => void): void {
  changed = onChange
  if (localBuild()) state = { status: 'local' }
  c.register('update.state', () => updateRuntime())
  c.register('update.check', () => checkForUpdates())
  // the app menu item: check, then say what happened (the sidebar row and Settings carry the rest)
  c.register('update.checkInteractive', async ({ core, w }) => {
    const r = await checkForUpdates()
    if (TEST) return r
    const detail =
      r.status === 'local'
        ? LOCAL_TEXT
        : r.status === 'upToDate'
        ? `lathe ${r.current} is the newest version.`
        : r.status === 'ready'
          ? `lathe ${r.version} is ready. Restart lathe to update.`
          : r.status === 'downloading' || r.status === 'available'
            ? `lathe ${r.version} is available${r.status === 'downloading' ? ' and downloading' : ''}.`
            : r.error || 'The check did not finish.'
    const buttons = r.status === 'ready' ? ['Restart to Update', 'Later'] : r.version ? ['OK', 'Release Notes'] : ['OK']
    const opts = { type: 'info' as const, message: r.status === 'error' ? 'Could not check for updates' : 'Software update', detail, buttons }
    // the window may have closed during the check (up to CHECK_TIMEOUT_MS): the message then stands on its own
    const parent = w && !w.closed && !w.win.isDestroyed() ? w.win : null
    const res = parent ? await whilePanel(parent, dialog.showMessageBox(parent, opts)) : await dialog.showMessageBox(opts)
    const live = w && !w.closed && !w.win.isDestroyed() ? w : core.first()
    if (r.status === 'ready' && res.response === 0) return core.commands.run('update.install', {}, live)
    if (r.version && r.status !== 'ready' && res.response === 1) return core.commands.run('update.openReleaseNotes', {}, live)
    return r
  })
  c.register('update.install', () => {
    if (state.status !== 'ready' || !updater) return false
    if (TEST && process.env.SWYR_UPDATE_INSTALL !== '1') return 'skipped in test mode'
    // quitAndInstall closes every window first; give the menu click time to return
    setImmediate(() => {
      try {
        updater?.quitAndInstall(false, true)
      } catch (err) {
        // the install did not quit: the next quit is an ordinary one again
        clearUrgentQuit()
        console.error('[swyr] update install failed', err)
      }
    })
    return true
  })
  c.register('update.openReleaseNotes', ({ core, w }) => core.commands.run('tab.new', { url: releaseUrl() }, w))
}

/** a check when swyr comes to the foreground, if the last one started more than FOCUS_GAP_MS ago */
function checkOnForeground(): void {
  if (Date.now() - lastStart < FOCUS_GAP_MS && lastStart > 0) return
  void checkForUpdates({ background: true })
}

/** packaged builds: first check 20 s after launch, then every 2 hours, and on coming to the foreground after a gap */
export function startUpdateChecks(): void {
  if (localBuild()) return
  if (TEST || app.isPackaged) {
    app.on('browser-window-focus', checkOnForeground)
    app.on('activate', checkOnForeground)
  }
  if (TEST || !app.isPackaged) return
  const run = (): void => void checkForUpdates({ background: true })
  setTimeout(run, FIRST_CHECK_MS).unref()
  setInterval(run, INTERVAL_MS).unref()
}
