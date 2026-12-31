// swyr main process: lifecycle, protocol, windows, menus, test hook.
import './test/limitAtStart' // first: a packaged app drops test switches before any module reads one
import { app, BaseWindow, BrowserWindow, powerMonitor, webContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { registerSchemePrivileges } from './protocol/Protocol'
import { profileSession, regularProfiles, setupDefaultSession } from './profiles/Profiles'
import { flushSessionCookies, sessionCookiesRestored } from './profiles/SessionCookies'
import { installChromeIdentity } from './profiles/ChromeIdentity'
import { Core } from './windows/WindowManager'
import { registerIpc } from './ipc'
import { startDownloadNotices } from './downloads/notices'
import { startAutoArchive, runAutoArchive } from './archive/AutoArchive'
import { installTestHook, installTestStdio } from './test/TestHook'
import { runSiteCheck } from './test/SiteCheck'
import { tellUnsavedDocuments } from './commands/documents'
import { initPlatform } from './commands/platform'
import { setupAppIdentity } from './menu/About'
import { startOnboarding } from './onboarding/Onboarding'
import { frontmostApp, type SourceApp } from './linkrules/SourceApp'
import { registerUpdateCommands, startUpdateChecks } from './updates/Updater'
import { installHardening } from './security/Hardening'
import { installClientCertificates } from './security/ClientCerts'
import { installCertErrors } from './security/CertErrors'
import { appQuitting, destroyEach, installQuitGuard, quitByCommand, quitUrgently } from './util/QuitGuard'
import { runQuitCleanup } from './util/QuitCleanup'
import { installNoFocus } from './test/NoFocus'
import { abortQuitQuestions, askPagesBeforeQuit, installPageDialogs } from './dialogs/PageDialogs'
import { isLocalFile, openLocalFiles } from './commands/files'
import { flushDocumentPages } from './commands/documents'
import { sweepSaveStages } from './commands/savePage'
import { documents } from './documents/DocumentStore'
import { pinDataFolder } from './util/dataFolder'
import { installErrorLog } from './util/errorLog'
import { limitAccessibility, startAccessibility } from './util/Accessibility'

const TEST = process.env.SWYR_TEST === '1'
// test runs never activate, show a Dock icon or put anything on screen; first, before the app finishes launching
if (TEST) installNoFocus()

// the internal name, not the one the person sees (that is lathe, in the menus, About.ts and the bundle's InfoPlist.strings):
// macOS keeps the key that encrypts cookies and secrets in the login keychain under this name
app.setName('swyr')
pinDataFolder()
// a dozen modules each watch new web contents once, and each tab's navigations: more than Node's default of 10 for
// one event, a fixed number that never grows (bug 232)
app.setMaxListeners(40)
app.on('web-contents-created', (_e, wc) => wc.setMaxListeners(40))
// development runs (electron out/main/index.js) report swyr's version, not Electron's, so the About panel and
// the updater compare against the real one
if (!app.isPackaged) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')).version
    // app.setVersion exists at runtime but is missing from Electron's typings
    const setVersion = (app as unknown as { setVersion?: (v: string) => void }).setVersion
    if (typeof v === 'string' && setVersion) setVersion.call(app, v)
  } catch {
    /* keep Electron's */
  }
}
if (TEST && process.env.SWYR_USER_DATA) app.setPath('userData', path.resolve(process.env.SWYR_USER_DATA))
// a test run saves its downloads in its own data folder by default. A folder set in the settings or a path given to a
// command is used instead of it
if (TEST) app.setPath('downloads', path.join(app.getPath('userData'), 'downloads'))
// a local error log (util/errorLog.ts): main errors, renderers and child processes that went away, built-in page errors
installErrorLog()
// headless test runs keep their renderer count small: same-site pages share a process past this limit
if (TEST) app.commandLine.appendSwitch('renderer-process-limit', process.env.SWYR_RENDERER_LIMIT || '4')
// test runs that check camera and microphone capture use Chromium's fake capture devices, never the real ones; the
// permission prompt still decides (this switch never grants anything by itself)
if (TEST && process.env.SWYR_FAKE_MEDIA === '1') app.commandLine.appendSwitch('use-fake-device-for-media-stream')
// test runs of HTTPS-first point public-looking names at local servers (SWYR_TEST_HOST_RULES, MAP rules to 127.0.0.1
// only) and trust the one test certificate those servers use (SWYR_TEST_TRUST_CERT, its sha256 fingerprint); a
// packaged app has neither in its environment by now (test/testSwitches.ts)
if (TEST && process.env.SWYR_TEST_HOST_RULES) {
  const rules = process.env.SWYR_TEST_HOST_RULES
  if (rules.split(',').every((r) => /^\s*MAP [a-z0-9.*-]+ 127\.0\.0\.1\s*$/i.test(r))) app.commandLine.appendSwitch('host-resolver-rules', rules)
}
if (TEST && process.env.SWYR_TEST_TRUST_CERT) {
  const trusted = process.env.SWYR_TEST_TRUST_CERT
  app.on('certificate-error', (event, _wc, _url, error, certificate, callback) => {
    if (certificate.fingerprint !== trusted || error !== 'net::ERR_CERT_AUTHORITY_INVALID') return
    event.preventDefault()
    callback(true)
  })
}

// round 8: every renderer sandboxed, secure web preferences and the navigation policy on every webContents
installHardening()
// other apps no longer switch on the accessibility tree of every page; swyr does when macOS needs it (util/Accessibility.ts)
limitAccessibility()
// a site that asks for a client certificate: swyr asks which one, never the first one silently (security/ClientCerts.ts)
installClientCertificates()
// a certificate error the person chose to pass (Proceed on the error page) loads for that host until swyr quits
installCertErrors()
registerSchemePrivileges()
// site compatibility: every session (created anywhere) sends Chrome's user agent and client hint brands
installChromeIdentity()
// headless test runs stay silent: every webContents (tabs, panes, window.open children) starts muted,
// unless SWYR_AUDIO=1; muted media still fires media-started-playing, so the media bar sees it as playing
if (TEST && process.env.SWYR_AUDIO !== '1') {
  app.on('web-contents-created', (_e, wc) => {
    wc.setAudioMuted(true)
    wc.on('did-create-window', (win) => win.webContents.setAudioMuted(true))
  })
}

let core: Core | null = null
/**
 * the windows of the last run are back: an address or a file that comes before that, also from a second start that
 * names one, waits for them. A window opened for it any sooner would be written down as the last run's, and made once
 * more with the same tab, which asks the server for the address a second time (a sign-in's state cookie is then replaced
 * while the first is under way)
 */
let windowsBack = false
const pendingUrls: Array<{ url: string; source: Promise<SourceApp | null> }> = []
let markReady: (c: Core) => void = () => undefined
const ready = new Promise<Core>((resolve) => (markReady = resolve))
if (TEST) {
  installTestHook(ready, () => core)
  installTestStdio()
  // the in-process site check: test runs only, started from the environment, never from a page
  if (process.env.SWYR_SITECHECK) void runSiteCheck(ready, path.resolve(process.env.SWYR_SITECHECK))
}

/**
 * every URL that arrives from outside (open-url, second instance, default browser) goes through Link Rules;
 * round 5: the frontmost app at arrival is recorded as the link's source app, for rules by source app
 */
function openUrl(url: string, source: Promise<SourceApp | null> = frontmostApp()): void {
  if (!core || !windowsBack) {
    pendingUrls.push({ url, source })
    return
  }
  const c = core
  void source
    .catch(() => null)
    .then((app) => c.commands.run('link.openExternal', { url, sourceApp: app ? app.name || app.bundleId : undefined, sourceBundleId: app?.bundleId || undefined }))
    .catch((err) => console.error('[swyr] open url failed', err))
}

// cold start as the default browser: URLs passed on the command line (no source app: swyr was launched for them)
for (const arg of process.argv.slice(1)) if (/^https?:\/\//i.test(arg)) pendingUrls.push({ url: arg, source: Promise.resolve(null) })

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (/^https?:/i.test(url)) openUrl(url)
})

// a file Finder opens with swyr (double-click when swyr is its app, a drop on the Dock icon): a tab; files that arrive
// while swyr starts wait for it
const pendingFiles: string[] = []
app.on('open-file', (event, file) => {
  event.preventDefault()
  if (!core || !windowsBack) pendingFiles.push(file)
  else void openLocalFiles(core, [file]).catch((err) => console.error('[swyr] open file failed', err))
})

const gotLock = TEST ? true : app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  // the program itself started a second time (open -n, or from a shell). A click on the Dock icon or in Finder starts
  // nothing: macOS sends `activate` to the one that runs (below)
  app.on('second-instance', (_e, argv, cwd) => {
    const url = argv.find((a) => /^https?:\/\//i.test(a))
    // files named on the command line open as the ones Finder hands over do (the first argument is the program;
    // in development this file is one too)
    const files = argv.slice(1).filter((a) => !a.startsWith('-')).map((a) => path.resolve(cwd, a)).filter((f) => f !== __filename && isLocalFile(f))
    if (url) openUrl(url)
    else if (files.length && !windowsBack) pendingFiles.push(...files)
    else if (core && files.length && !appQuitting()) void openLocalFiles(core, files).catch((err) => console.error('[swyr] open file failed', err))
    // nothing to open: a new window, as New Window opens it (never a private one, whichever window is in front)
    else if (core && windowsBack && !appQuitting()) {
      const open = core.regularWindows()
      const from = open.find((w) => w === core?.current()) ?? open[0]
      if (!from) core.createWindow()
      else void core.commands.run('window.new', {}, from).catch((err) => console.error('[swyr] new window failed', err))
    }
  })

  app.whenReady().then(async () => {
    // round 3c: About panel and the dock icon in development (swyr is a login item only when the person turns that on in Settings)
    setupAppIdentity(TEST)
    setupDefaultSession()
    // Save Page As folders a crash left in the folders people saved to (recorded paths only, see savePage.ts)
    sweepSaveStages()
    core = new Core()
    initPlatform(core)
    tellUnsavedDocuments(core)
    startDownloadNotices(core)
    startAccessibility(core)
    installPageDialogs(core)
    core.commands.register('archive.runAuto', ({ core: c }, p) => runAutoArchive(c, typeof p.now === 'number' && Number.isFinite(p.now) ? p.now : undefined))
    const c0 = core
    registerUpdateCommands(core.commands, () => c0.store.notify()) // round 7: in-app updates
    registerIpc(core)
    core.menu.refresh()
    // the session-only cookies of the last run are back before any tab loads (bounded: a launch never waits long)
    await Promise.all(regularProfiles(core.store.state).map((p) => sessionCookiesRestored(profileSession(p))))
    core.restoreWindows()
    windowsBack = true
    app.dock?.setMenu(core.menu.dockMenu()) // round 3c
    startOnboarding(core) // round 3c: first run opens swyr://onboarding
    startAutoArchive(core)
    startUpdateChecks()
    markReady(core)
    for (const p of pendingUrls.splice(0)) openUrl(p.url, p.source)
    if (pendingFiles.length) void openLocalFiles(core, pendingFiles.splice(0)).catch((err) => console.error('[swyr] open file failed', err))

    // a system log out, restart or shut down: the quit that follows is not held up by pages asking to stay
    powerMonitor.on('shutdown', () => quitUrgently('shutdown'))
    // the shutdown may have been called off: the person's own Quit command still asks the pages
    core.commands.wrap('app.quit', (quit) => (ctx, p) => quitByCommand(() => quit(ctx, p)))

    app.on('activate', () => {
      if (core && !core.windows.length && !TEST) core.createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  // macOS convention: the app stays alive with no windows (except in tests)
  if (TEST) app.quit()
})

app.on('before-quit', () => {
  core?.store.flush()
})

// the test harness asks for the phases of a quit on stderr, and prints them when a quit does not finish (tests/harness.mjs)
const QUIT_LOG = TEST && process.env.SWYR_QUIT_LOG === '1'
const quitLine = (what: string): void => console.error(`[swyr:quit] ${new Date().toISOString()} ${what}, windows: ${core?.windows.length ?? 'none yet'}`)

// the quit path: once quitting starts, every window and view is destroyed and the process exits within seconds,
// whatever a page or view does: a vetoed close, or a view whose renderer was killed, would otherwise cancel or
// stall the quit and leave swyr running
installQuitGuard(app, {
  // pages holding unsaved work get their leave question first; a Stay calls the quit off, and swyr goes on as before
  // (windows closed after that are forgotten one by one again, as without a quit)
  // what each window shows is noted first: a page that asks to stay is brought to the front for its question, and the
  // next launch opens on the tab the person left, not that one
  ask: () => {
    if (!core) return Promise.resolve(true)
    // (set before the pages are asked: an urgent quit goes ahead while a question is still up)
    const shown = core.shownNow()
    const c = core
    c.quitShown = shown
    return askPagesBeforeQuit(c).then((goes) => {
      c.quitShown = goes ? shown : null
      if (!goes) c.rememberSoon()
      return goes
    })
  },
  // an urgent quit (the system, an update restart) takes down a question still on screen
  abortAsk: () => abortQuitQuestions(),
  // every open window comes back at the next launch, with the space and tab it shows now: written once, when the quit
  // is really going ahead (never for a quit that was called off)
  committed: () => {
    core?.rememberWindows(core.quitShown ?? undefined)
    if (core) core.quitShown = null
    core?.store.flush()
    // from here on a note or canvas change is written the moment it arrives: the process may end any time
    documents().setQuitting()
  },
  // session-only cookies are written once more before any window closes or page goes, and every note and canvas
  // page saves the edit it has not sent yet (both bounded); the quit then goes on
  prepare: () => Promise.all([flushSessionCookies(), core ? flushDocumentPages(core) : undefined]),
  teardown: () => {
    core?.store.flush()
    documents().flush()
    // every window: swyr's own windows are BaseWindows, which BrowserWindow.getAllWindows() does not list; each on its
    // own, so one that throws does not keep the rest open until the watchdog
    const left = destroyEach(BaseWindow.getAllWindows(), (msg) => console.warn(msg))
    // one that could not be destroyed counts as closed from here on: its pages are closed next, and nothing sends to
    // them any more (their views have no webContents then)
    for (const w of core?.windows ?? []) w.closed = true
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (!wc.isDestroyed()) wc.close()
      } catch {
        /* the next one all the same */
      }
    }
    // and once more after the windows went: whatever their pages sent while closing
    core?.store.flush()
    documents().flush()
    return left
  },
  // swyr's own windows close at once when the quit closes them (no page of theirs runs anything first): one still
  // open right after refused its close. A window in fullscreen may close only once its animation ends: it waits.
  refused: () => BaseWindow.getAllWindows().some((w) => !w.isDestroyed() && !(w instanceof BrowserWindow) && !w.isFullScreen()),
  // the watchdog ends a quit that did not finish: app.exit emits no will-quit, so its last work runs here, bounded
  forcedExit: () => void runQuitCleanup({ forced: true, log: (msg) => console.warn(msg) }),
  log: (msg) => console.warn(msg),
  trace: QUIT_LOG ? quitLine : undefined
})
// a normal quit's last work, after the windows closed (the same steps the watchdog runs, with no time cap)
app.on('will-quit', () => void runQuitCleanup({ forced: false, log: (msg) => console.warn(msg) }))

if (process.env.SWYR_DEBUG === '1') {
  for (const ev of ['before-quit', 'will-quit', 'quit', 'window-all-closed'] as const) {
    app.on(ev as 'quit', () => console.log('[swyr:debug]', ev, core?.windows.length))
  }
}
if (QUIT_LOG) {
  // before the other listeners, so that one that hangs comes after its phase's line
  for (const ev of ['before-quit', 'will-quit', 'quit', 'window-all-closed'] as const) app.prependListener(ev as 'quit', () => quitLine(ev))
}
