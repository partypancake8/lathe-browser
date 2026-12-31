// Platform commands and services: extensions, ad blocker, downloads, link rules, importer, profiles,
// private windows, default browser, settings. registerPlatformCommands runs after the builtins and
// replaces settings.set and downloads.open with fuller versions.
import { app, dialog, shell, webContents, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ExtensionSetting, ImportSummary, Item, LinkRule, PersistedState, PlatformRuntime, Profile, RequestBlockingState, Settings, Space } from '@shared/types'
import { plainName } from '@shared/fileNames'
import { importFailure } from '@shared/importer'
import { onlySpace, sortedSpaces, spaceById, spacesOn, favoritesFor, nextOrder, siblingsOf } from '@shared/ops'
import { defaultSettings, makeSpace } from '../state/defaults'
import { iconFromEmoji } from '../state/migrateIcons'
import { newId } from '../util/id'
import { runStep } from '../util/errorLog'
import { Adblock, hostAllowed } from '../adblock/Adblock'
import { fromElectronDetails } from '@ghostery/adblocker-electron'
import { registerPreconnectCommands, setPreconnectBlocker } from '../network/Preconnect'
import { Downloads, useDownloads } from '../downloads/Downloads'
import { openWarning } from '../downloads/openWarning'
import { Extensions, WEB_STORE_URL, setExtensions } from '../extensions/Extensions'
import { matchRule, normalizePattern, sourceFromPayload, withoutRule } from '../linkrules/LinkRules'
import { ARC_SIDEBAR_PATH, readSidebarFile, summarize, type ImportedNode, type ImportedSidebar } from '../import/ArcImport'
import {
  forgetProfileSession,
  liveSessions,
  makeIncognitoProfile,
  makeProfile,
  onProfileSession,
  partitionFor,
  partitionOf,
  profileOf,
  profileSession,
  regularProfiles
} from '../profiles/Profiles'
import { allMayClose, openTabAt } from './builtins'
import { useLastWindow } from '../extensions/api/lastWindow'
import { openingQuietly, personIn } from '../extensions/api/personIn'
import { historyService } from './pages'
import type { CommandContext, Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { exportDocuments } from './documents' // round 3b
import { tell } from './bookmarks'
import { documents } from '../documents/DocumentStore'
import { applySettingsInput } from '../state/settingsInput'
import { cameInText, countLost, entrySize, ImportRejected, importQuestion, IMPORT_MAX_BYTES, leftOutText, lose, NOT_CARRIED, readImportFile, sanitizeImport, type ImportedData } from '../state/ImportData'
import { notWritten, writeChosenFile } from '../util/atomicWrite'
import { updateRuntime } from '../updates/Updater' // round 7
import { externalOpenKind, isDangerousDownload } from '../security/urlPolicy'
import { captiveRuntime, onNetworkBack, startNetwork } from '../network/Network'
import { attachWebAuthn } from '../security/WebAuthn'
import { forgetCertExceptions } from '../security/CertErrors'
import { forgetClientCertificates } from '../security/ClientCerts'
import { forgetPrivateAnswers, forgetProfileFrames } from '../sitesettings/SiteSettings'
import { adsAllowedOn, forgetPrivateSites, privateSessionOf, setAdsAllowedOn } from '../sitesettings/privateSites'
import { dropPrivateSecrets } from '../secrets/Secrets'
import { forgetQuietSites } from '../sitesettings/PermissionPrompts'
import { clearRecentMedia } from '../media/Media'
import { forgetAllowedHttp, setRequestPathCheck, startHttpsFirst } from '../network/HttpsFirst'
import { makeApiHost, registerExtensionApiCommands } from '../extensions/apiHost'
import { installExtensionPageIdentity } from '../extensions/ExtensionPageIdentity'
import { handOffAppLink } from './appLinks'
import { startPrivacySignals } from '../privacy/PrivacySignals'
import { runAsGesture } from '../security/UserGesture'
import { whilePanel } from '../windows/NativePanels'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** commands the internal pages (swyr://settings, swyr://extensions) may run over IPC */
export const PLATFORM_PAGE_COMMANDS = [
  'platform.state',
  'settings.reset',
  'extensions.open',
  'extensions.openStore',
  'extensions.loadUnpacked',
  'extensions.remove',
  'extensions.toggle',
  'extensions.revokeDebugger',
  'extensions.openOptions',
  'extensions.checkUpdates',
  'downloads.setDirectory',
  'downloads.openFile',
  'downloads.reveal',
  'downloads.clear',
  'downloads.retry',
  'adblock.toggle',
  'linkRules.add',
  'linkRules.update',
  'linkRules.remove',
  'import.arc',
  'data.export',
  'data.import',
  'browsingData.open',
  'profile.new',
  'profile.rename',
  'profile.delete',
  'browser.makeDefault',
  'browser.dismissDefault',
  'app.setOpenAtLogin',
  'shortcuts.record',
  'shortcuts.reset'
]

interface PlatformServices {
  core: Core
  extensions: Extensions
  adblock: Adblock
  downloads: Downloads
  panels: Set<number>
  defaultBrowser: boolean
}

let P: PlatformServices | null = null

// ----- runtime state

/** test runs: what the system answers for "is swyr the default browser" and for the login item (nothing real changes) */
const testSystem: { defaultBrowser: boolean; openAtLogin: boolean } = { defaultBrowser: false, openAtLogin: false }
/** test hook: pretend another app took the default browser setting, or gave it back */
export function setTestDefaultBrowser(v: boolean): void {
  if (process.env.SWYR_TEST === '1') testSystem.defaultBrowser = v
}

function isDefaultBrowser(): boolean {
  if (P?.core.test) return testSystem.defaultBrowser
  try {
    return app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
  } catch {
    return false
  }
}

/** read the default browser again (Settings, the app becoming active): remember it was ours, and notice losing it */
function checkDefaultBrowser(): void {
  if (!P) return
  const now = isDefaultBrowser()
  const changed = now !== P.defaultBrowser
  P.defaultBrowser = now
  const s = P.core.store.state.settings
  if (now && !s.wasDefaultBrowser) P.core.store.update((st) => (st.settings.wasDefaultBrowser = true))
  if (changed) {
    notifyPlatform()
    P.core.scheduleBroadcast() // swyr://settings reads the platform state again
  }
}

/** the login item as the system last said it; the question blocks, so no state push asks it */
let loginItem: boolean | null = null

function openAtLogin(): boolean {
  // test runs that count the question (SWYR_TEST_LOGIN_QUERY=1) ask it for real: it only reads
  if (P?.core.test && process.env.SWYR_TEST_LOGIN_QUERY !== '1') return testSystem.openAtLogin
  if (loginItem === null) {
    try {
      loginItem = app.getLoginItemSettings().openAtLogin
    } catch {
      loginItem = false
    }
  }
  return loginItem
}

/** coming back to swyr (after System Settings, where login items are changed): asked again, and shown when it changed */
function checkLoginItem(): void {
  const was = loginItem
  loginItem = null
  if (openAtLogin() === was) return
  notifyPlatform()
  P?.core.scheduleBroadcast()
}

/** the profile a window shows, for filtering private downloads (undefined: no filter, as the test hook asks) */
export function viewerOf(w: SwyrWindow | undefined): { incognito: boolean; profileId: string } | undefined {
  if (!w || !P) return undefined
  const space = w.closed ? undefined : w.space()
  const profile = space ? P.core.store.state.profiles.find((x) => x.id === space.profileId) : undefined
  return { incognito: Boolean(profile?.incognito || space?.incognito), profileId: space?.profileId ?? '' }
}

/** what the ad blocker blocked on what a tab's page shows: how many, and by host (most first), each with its addresses */
export function blockedOnPage(wc: WebContents): { count: number; hosts: { host: string; count: number; urls: string[] }[] } {
  const record = P?.adblock.blockedOn(wc.id)
  const by = new Map<string, string[]>()
  for (const url of record?.urls ?? []) {
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      continue
    }
    by.set(host, [...(by.get(host) ?? []), url])
  }
  const hosts = [...by].map(([host, urls]) => ({ host, count: urls.length, urls })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host))
  return { count: record?.count ?? 0, hosts }
}

/** the blocked counts of a window's own pages, by tab; without a window, each tab's in the first window with a count for it */
function blockedPerTab(p: NonNullable<typeof P>, w: SwyrWindow | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const x of w ? [w] : p.core.windows)
    for (const [id, { webContents: wc }] of x.tabs.views) {
      const record = id in out || !wc || wc.isDestroyed() ? undefined : p.adblock.blockedOn(wc.id)
      if (record) out[id] = record.count
    }
  return out
}

/** Clear Browsing Data: a profile's finished downloads leave the list (all, or those started since `from`) */
export function clearDownloadsList(profileId: string, from?: number, incognito = false): number {
  return P ? P.downloads.clear({ incognito, profileId }, from) : 0
}

/** platform runtime state; with a window, downloads are the ones that window may list and blocked counts are its own pages' */

export { testAppLinks } from './appLinks'
/** downloads a test run would have opened or shown in Finder (test runs open nothing) */
export const testShellLog: Array<{ action: 'open' | 'reveal'; path: string }> = []

/** the extensions swyr lists: not the ones that stay off in the saved settings for a deleted profile (profile.delete) */
function listedExtensions(p: NonNullable<typeof P>): PlatformRuntime['extensions'] {
  return p.extensions.list(liveSessions()).filter((x) => x.enabled || profileById(p.core, x.profileId))
}

export function platformRuntime(w?: SwyrWindow, extensions?: PlatformRuntime['extensions']): PlatformRuntime {
  if (!P) {
    return { extensions: [], downloads: [], adblockStats: { blocked: 0, perTab: {} }, downloadsPanel: [], defaultBrowser: false, adblockLists: 'bundled', downloadDirectory: '', update: updateRuntime() }
  }
  return {
    extensions: extensions ?? listedExtensions(P),
    downloads: P.downloads.visibleTo(viewerOf(w)).map((d) => ({ ...d })),
    adblockStats: { blocked: P.adblock.blocked, perTab: blockedPerTab(P, w) },
    downloadsPanel: [...P.panels],
    defaultBrowser: P.defaultBrowser,
    adblockLists: P.adblock.lists,
    downloadDirectory: P.downloads.directory(),
    update: updateRuntime(),
    captivePortal: captiveRuntime(),
    requestBlocking: requestBlocking(),
    openAtLogin: openAtLogin(),
    defaultBrowserLost: !P.defaultBrowser && P.core.store.state.settings.wasDefaultBrowser === true
  }
}

/** profiles whose built-in request blocker failed to start or is starting again (see adblock/requestExtension.ts) */
function requestBlocking(): Record<string, RequestBlockingState> {
  const out: Record<string, RequestBlockingState> = {}
  if (!P) return out
  for (const [profileId, ses] of liveSessions()) {
    const st = P.adblock.requestStatus(ses)
    if (st !== 'ok') out[profileId] = st
  }
  return out
}

let notifyTimer: NodeJS.Timeout | null = null
function notifyPlatform(): void {
  if (!P || notifyTimer) return
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    if (!P) return
    // one list for every window: it does not depend on the window
    const extensions = listedExtensions(P)
    for (const w of P.core.windows) {
      const wc = w.shell.webContents
      if (!w.closed && !wc.isDestroyed()) wc.send('swyr:event', { type: 'platform', platform: platformRuntime(w, extensions) })
    }
  }, 60)
}

/** the active tab's session partition in the first window (test hook) */
export function activePartition(core: Core): string {
  return partitionOf(core.first()?.activeContents()?.session)
}

function isTab(core: Core, id: number): boolean {
  const wc = webContents.fromId(id)
  return Boolean(wc && core.windows.some((w) => w.tabs.idOf(wc)))
}

// ----- private windows never reach state.json

function privateIds(s: PersistedState): Set<string> {
  return new Set(s.profiles.filter((p) => p.incognito).map((p) => p.id))
}

function withoutPrivate(s: PersistedState): PersistedState {
  const priv = privateIds(s)
  if (!priv.size) return s
  return {
    ...s,
    profiles: s.profiles.filter((p) => !priv.has(p.id)),
    spaces: s.spaces.filter((x) => !priv.has(x.profileId) && !x.incognito),
    items: s.items.filter((i) => !priv.has(i.profileId)),
    archive: s.archive.filter((a) => !priv.has(a.item.profileId))
  }
}

function purgePrivate(core: Core, profileId?: string): void {
  const s = core.store.state
  const ids = profileId ? new Set([profileId]) : privateIds(s)
  if (!ids.size && !s.spaces.some((x) => x.incognito)) return
  const doomed = s.items.filter((i) => ids.has(i.profileId))
  // (a page that cannot be closed must not keep the entries)
  for (const it of doomed) runStep(() => core.destroyItemViews(it.id))
  core.store.update((st) => {
    st.items = st.items.filter((i) => !ids.has(i.profileId))
    st.archive = st.archive.filter((a) => !ids.has(a.item.profileId))
    st.spaces = st.spaces.filter((x) => !ids.has(x.profileId) && !(x.incognito && !profileId))
    st.profiles = st.profiles.filter((p) => !ids.has(p.id))
  })
  for (const id of ids) {
    const ses = liveSessions().get(id)
    // each on its own: an error in one must not keep the next, nor the session
    runStep(() => P?.downloads.forgetProfile(id, ses))
    runStep(() => historyService()?.forgetProfile(id))
    dropPrivateSecrets(id)
    // the answers kept in memory for its session, which the app holds until it quits
    if (ses) for (const forget of [forgetCertExceptions, forgetClientCertificates, forgetPrivateAnswers, forgetAllowedHttp, forgetQuietSites, forgetPrivateSites]) runStep(() => forget(ses))
    void forgetProfileSession(id, true)
  }
}

// ----- init

function normalizeSettings(core: Core): void {
  core.store.update((s) => {
    const st = s.settings
    if (!Array.isArray(st.extensions)) st.extensions = []
    if (!Array.isArray(st.adblockAllow)) st.adblockAllow = []
    if (!Array.isArray(st.linkRules)) st.linkRules = []
    st.linkRules = st.linkRules.filter((r) => r && (typeof r.pattern === 'string' || typeof r.sourceApp === 'string')).map((r) => ({ ...r, pattern: r.pattern ?? '' }))
    st.linkRules = st.linkRules.map((r) => ({ ...r, id: r.id || newId('rule') }))
  })
}

/** profiles were added while spaces are off (Store.changed then turns them on): one without a space gets one, named after it */
function spacesForProfiles(st: PersistedState): void {
  if (spacesOn(st)) return
  for (const p of regularProfiles(st)) {
    if (st.spaces.some((x) => x.profileId === p.id)) continue
    st.spaces.push(makeSpace(p.name, p.id, st.spaces.reduce((m, x) => Math.max(m, x.order), -1) + 1))
  }
}

/** a regular space of the profile an extension session belongs to (a private profile's extension has none) */
function extensionSpace(core: Core, ses: Session, prefer?: string | null): Space | undefined {
  const profile = profileOf(ses)
  if (!profile || profile.incognito) return undefined
  if (!spacesOn(core.store.state)) return onlySpace(core.store.state, prefer)
  const spaces = sortedSpaces(core.store.state).filter((x) => !x.incognito && x.profileId === profile.id)
  return spaces.find((x) => x.id === prefer) ?? spaces[0]
}

const showsProfile = (w: SwyrWindow, profile: Profile): boolean => !w.gone() && !w.incognito && w.space().profileId === profile.id

/** of the windows that show a profile, are not private and that takes holds for, the one the person used last; none is made */
function lastWindowOf(core: Core, profile: Profile | undefined, takes: (w: SwyrWindow) => boolean = () => true): SwyrWindow | undefined {
  if (!profile || profile.incognito) return undefined
  const fits = (w: SwyrWindow): boolean => showsProfile(w, profile) && takes(w)
  return core.windows.some(fits) ? core.lastUsed(fits) : undefined
}

/**
 * the window an extension's new tab opens in, as Chrome picks it: of the windows that show the extension's own profile and
 * are not private the one used last, else a new window on a space of that profile. An
 * extension never opens a tab in a private window, nor in a window of another profile. windowId: the window the call
 * named, taken when it is such a window. quiet: a new window opens as in windowForExtension
 */
export function extensionWindow(core: Core, ses: Session, windowId?: number, quiet = false): SwyrWindow {
  const profile = profileOf(ses)
  if (!profile || profile.incognito) throw new Error('No window for this extension.')
  const named = windowId === undefined ? undefined : core.windows.find((w) => w.id === windowId)
  if (named && showsProfile(named, profile)) return named
  const last = lastWindowOf(core, profile)
  if (last) return last
  const focused = core.current()
  const space = extensionSpace(core, ses, focused?.incognito ? undefined : focused?.activeSpaceId)
  if (!space) throw new Error('No window for this extension.')
  return windowForExtension(core, space.id, quiet)
}

/** a new private window, on a space of a private profile of its own; open: makes the window on that space */
function newPrivateWindow(core: Core, open: (spaceId: string) => SwyrWindow): SwyrWindow {
  const profile = makeIncognitoProfile()
  const s = core.store.state
  const order = s.spaces.reduce((m, x) => Math.max(m, x.order), -1) + 1
  const space = makeSpace('Private', profile.id, order)
  space.incognito = true
  space.theme = { colors: ['#2c2e35', '#3b3546'], angle: 160, noise: 0.12, appearance: 'dark' }
  core.store.update((st) => {
    st.profiles.push(profile)
    st.spaces.push(space)
  })
  // the private profile goes when the last window on its space closes (New Window from it opens another one there)
  core.onPrivateClosed = (profileId) => purgePrivate(core, profileId)
  return open(space.id)
}

/**
 * a new window for an extension. quiet: it is shown without the focus and behind the window of swyr the person is in,
 * which swyr goes on taking for the one in front
 */
function windowForExtension(core: Core, spaceId: string, quiet: boolean): SwyrWindow {
  const before = core.current()
  // the last used window of the same profile stays that too, whichever window is in front
  const last = lastWindowOf(core, core.store.state.profiles.find((p) => p.id === core.store.state.spaces.find((x) => x.id === spaceId)?.profileId))
  const w = core.createWindow({ spaceId })
  if (!quiet) return w
  const win = w.win as { show?: () => void }
  // SwyrWindow shows it once its sidebar has loaded
  win.show = () => {
    delete win.show
    w.win.showInactive()
    core.windows.find((x) => x !== w && personIn(x.win, false))?.win.moveTop()
  }
  if (last) core['toFront'](last)
  if (before) core.onWindowFocus(before)
  return w
}

/**
 * a new tab in `w` for an address an extension asked for (libraryGates.ts checks the ones in its calls to tabs.create
 * and windows.create). tab.new takes a chrome-extension:, blob: or filesystem: address for words to search for, so the
 * tab opens on the address itself; a blank page first, replaced while its process was still starting, could crash that
 * process under the test tool (bug 2200)
 */
async function openForExtension(core: Core, w: SwyrWindow, url: string | undefined, how: { background?: boolean; focus?: boolean }): Promise<string> {
  if (url && /^(chrome-extension|blob|filesystem):/i.test(url)) return openTabAt(core, w, url, how)
  return (await core.commands.run('tab.new', { url, ...how }, w)) as string
}

export function initPlatform(core: Core): void {
  if (P) return
  normalizeSettings(core)
  purgePrivate(core)
  const store = core.store
  // state.json never holds a private window's space, tabs or profile; the live state keeps them while it is written
  store.persisted = withoutPrivate

  const userData = app.getPath('userData')
  let extensionsRef: Extensions | null = null
  useLastWindow((ses, takes) => lastWindowOf(core, profileOf(ses), takes))
  const extensions = new Extensions({
    api: makeApiHost(core, () => extensionsRef, () => notifyPlatform()),
    test: core.test,
    extensionsDir: (profileId) => path.join(userData, 'extensions', profileId),
    settings: () => core.store.state.settings.extensions ?? [],
    saveSettings: (list: ExtensionSetting[]) => core.store.update((s) => (s.settings.extensions = list)),
    createTab: async (url, active, ses, windowId) => {
      const quiet = openingQuietly()
      const open = core.windows
      const w = extensionWindow(core, ses, windowId, quiet)
      // quietly, a tab asked for in front is selected without focus in a window made for it
      const fresh = !open.includes(w)
      const id = await openForExtension(core, w, url, { background: !active || (quiet && !fresh && !personIn(w.win, core.test)), focus: !(quiet && fresh) })
      const item = core.store.state.items.find((i) => i.id === id)
      const view = w.tabs.get(id) ?? (item ? w.tabs.ensure(item) : undefined)
      if (!view) throw new Error('tab not created')
      // the extensions library takes a tab it is told of for the one selected in its window, until told again
      const shown = w.activeContents()
      if (shown && shown !== view.webContents) {
        const front = lastWindowOf(core, profileOf(ses))?.activeContents()
        extensions.tabSelected(shown)
        if (front && front !== shown) extensions.tabSelected(front)
      }
      return [view.webContents, w.win]
    },
    selectTab: (wc) => {
      for (const w of core.windows) {
        const id = w.tabs.idOf(wc)
        if (!id) continue
        // already the focused tab (or focused pane): nothing to do, and no echo of our own tabSelected
        if (w.focusedItemId() === id) return
        return w.activate(id)
      }
    },
    closeTab: (wc) => {
      for (const w of core.windows) {
        const id = w.tabs.idOf(wc)
        if (id) return void core.commands.run('tab.close', { id }, w)
      }
    },
    createWindow: async (url, ses) => {
      // only a space of the extension's own profile: with none (a new profile, or its last space deleted) the window
      // would open on another profile's space, so the call is refused as for a new tab
      const space = extensionSpace(core, ses)
      if (!space) throw new Error('No window for this extension.')
      const quiet = openingQuietly()
      const w = windowForExtension(core, space.id, quiet)
      if (url) await openForExtension(core, w, url, { focus: !quiet })
      else if (!w.activeItemId) await core.commands.run('tab.new', { focus: !quiet }, w)
      return w.win
    },
    createPrivateWindow: async (url, ses) => {
      // refused where a regular window is
      if (!extensionSpace(core, ses)) throw new Error('No window for this extension.')
      const quiet = openingQuietly()
      const w = newPrivateWindow(core, (spaceId) => windowForExtension(core, spaceId, quiet))
      if (url) await core.commands.run('tab.new', { url, focus: !quiet }, w)
    },
    closeWindow: async (win) => core.windows.find((w) => w.win === win)?.closeForExtension() ?? true,
    changed: notifyPlatform
  })
  extensionsRef = extensions
  setExtensions(extensions)
  registerPreconnectCommands(core.commands, (c, w) => profileSession(windowProfile(c, w)))
  // extension pages outside tabs name "Google Chrome" in their client hints, as web pages do
  installExtensionPageIdentity((wc) => core.windows.some((w) => !w.closed && Boolean(w.tabs.idOf(wc))))
  const adblock = new Adblock(
    {
      enabled: () => core.store.state.settings.adblock !== false,
      allowList: (ses) => adsAllowedOn(core, ses),
      isTab: (id) => isTab(core, id),
      changed: notifyPlatform
    },
    path.join(userData, 'adblock')
  )
  // a connection is never made ahead to a site the lists would stop as a script, image, frame or request of a page.
  // Only the site's root is asked about, for those four types: a rule for one path, another type or one page's site is
  // not seen, and neither are blocker extensions (BUGS row 1205)
  setPreconnectBlocker((url) => {
    if (core.store.state.settings.adblock === false) return false
    return ['script', 'image', 'subFrame', 'xhr'].some((resourceType) => {
      const { match } = adblock['engine'].match(fromElectronDetails({ id: 0, url, resourceType, referrer: 'https://page.invalid/' } as Electron.OnBeforeRequestListenerDetails))
      return match
    })
  })
  const downloads = new Downloads({
    directory: () => core.store.state.settings.downloadDirectory,
    changed: notifyPlatform,
    askEachTime: () => core.store.state.settings.askDownloadLocation === true
  })
  useDownloads(downloads)
  P = { core, extensions, adblock, downloads, panels: new Set(), defaultBrowser: false }
  checkDefaultBrowser()
  // coming back to swyr (after System Settings or another browser's question): the default browser is read again
  app.on('did-become-active', checkDefaultBrowser)
  app.on('did-become-active', checkLoginItem)

  onProfileSession((ses: Session, profile: Profile) => {
    adblock.attach(ses)
    downloads.attach(ses, { profileId: profile.id, incognito: Boolean(profile.incognito) })
    extensions.attach(ses, profile)
    attachWebAuthn(ses)
  })
  void adblock.loadFullLists()
  extensions.startUpdateChecks(liveSessions) // store extensions update themselves
  core.store.onChange(() => notifyPlatform())
  startNetwork(core, notifyPlatform) // Secure DNS and the captive portal check
  startHttpsFirst(core) // http:// tried over HTTPS first, with a fallback
  startPrivacySignals(core) // Global Privacy Control on every request, and Do Not Track when it is on
  setRequestPathCheck((ses) => adblock.requestPathState(ses), (ses) => adblock.whenReady(ses))
  onNetworkBack(() => P?.downloads.resumeInterrupted()) // after sleep or a lost network, cut downloads go on
}

// ----- helpers

function profileById(core: Core, id: string | undefined): Profile | undefined {
  return core.store.state.profiles.find((p) => p.id === id)
}

function windowProfile(core: Core, w: SwyrWindow | undefined): Profile {
  const s = core.store.state
  return profileById(core, w?.space().profileId) ?? regularProfiles(s)[0] ?? s.profiles[0]
}

function sessionFor(core: Core, profileId: string | undefined, w: SwyrWindow | undefined): { ses: Session; profile: Profile } {
  const profile = profileById(core, profileId) ?? windowProfile(core, w)
  return { ses: profileSession(profile), profile }
}

function openInternal(ctx: CommandContext, url: string): unknown {
  const { core, w } = ctx
  if (!w) return undefined
  const space = w.space()
  const existing = core.store.state.items.find((i) => i.spaceId === space.id && w.lists(i) && w.asShown(i).url.startsWith(url))
  if (existing) {
    w.activate(existing.id)
    return existing.id
  }
  return core.commands.run('tab.new', { url }, w)
}

function tabContents(w: SwyrWindow | undefined, itemId?: string): WebContents | undefined {
  if (!w) return undefined
  if (itemId) {
    const v = w.tabs.get(itemId)
    return v && !v.webContents.isDestroyed() ? v.webContents : undefined
  }
  return w.activeContents()
}

/** move a space to another profile; its tabs reload in that profile's session */
export function assignSpaceProfile(core: Core, space: Space, profileId: string): boolean {
  const s = core.store.state
  if (!s.profiles.some((p) => p.id === profileId) || space.profileId === profileId) return false
  const items = s.items.filter((i) => i.spaceId === space.id)
  for (const it of items) core.destroyItemViews(it.id)
  core.store.update(() => {
    space.profileId = profileId
    for (const it of items) it.profileId = profileId
  })
  for (const w of core.windows) if (w.activeSpaceId === space.id) w.switchSpace(space.id)
  return true
}

const MODIFIER_CODES = new Set(['MetaLeft', 'MetaRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'ControlLeft', 'ControlRight', 'CapsLock', 'Fn'])
const CODE_KEYS: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Equal: '=',
  Minus: '-',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Tab: 'Tab',
  Enter: 'Enter',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete'
}

export function acceleratorFromInput(input: Electron.Input): string | null {
  if (MODIFIER_CODES.has(input.code)) return null
  let key = CODE_KEYS[input.code]
  if (!key) {
    const m = /^(?:Key|Digit)(\w)$/.exec(input.code)
    if (m) key = m[1].toUpperCase()
    else if (/^F\d{1,2}$/.test(input.code)) key = input.code
  }
  if (!key) return null
  const mods: string[] = []
  if (input.control) mods.push('Ctrl')
  if (input.alt) mods.push('Alt')
  if (input.shift) mods.push('Shift')
  if (input.meta) mods.push('Cmd')
  if (!mods.length && !/^F\d/.test(key)) return null
  return [...mods, key].join('+')
}

// ----- importer

/** an address in one form, so a saved address and the one a page loaded under compare equal */
function plainAddress(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

/**
 * Puts a sidebar file's spaces, folders and tabs into one profile and returns what it added; what another profile has
 * from the file does not count as there. A tab or folder with an importId (its id in the file) that is in the archive, or
 * a folder whose importId is in a space's removedFolders, is not added again to a space that is still there. What has no
 * importId is looked for by name and address.
 */
function applyImport(core: Core, w: SwyrWindow | undefined, sidebar: ImportedSidebar): { spaceIds: string[]; added: ImportSummary } {
  const s = core.store.state
  const profile = windowProfile(core, w)
  const profileId = profile.incognito ? (regularProfiles(s)[0] ?? s.profiles[0]).id : profile.id
  const now = Date.now()
  const created: string[] = []
  const added: ImportSummary = { spaces: 0, folders: 0, pinned: 0, today: 0, favorites: 0 }
  core.store.update((st) => {
    let order = st.spaces.reduce((m, x) => Math.max(m, x.order), -1) + 1
    // what this profile had before this import
    const known = new Map(st.items.flatMap((i) => (i.importId && i.profileId === profileId ? [[i.importId, i] as const] : [])))
    // (an archived tab keeps the profile it was closed in; its space may have moved to another one since)
    const homes = new Map(st.spaces.map((x) => [x.id, x.profileId]))
    const wasHere = (i: Item): boolean => ((i.spaceId && homes.get(i.spaceId)) || i.profileId) === profileId
    const archived = new Set(st.archive.flatMap((a) => [a.item, ...(a.children ?? [])]).flatMap((i) => (i.importId && wasHere(i) ? [i.importId] : [])))
    const deleted = new Set(st.spaces.flatMap((x) => (x.profileId === profileId ? (x.removedFolders ?? []) : [])))
    const older = st.items.filter((i) => !i.importId && (i.kind === 'tab' || i.kind === 'folder'))
    const olderSpaces = st.spaces.filter((x) => !x.importId && !x.incognito && x.profileId === profileId)
    const plain = new Map<string, string>()
    const address = (url: string): string => plain.get(url) ?? plain.set(url, plainAddress(url)).get(url)!
    const isAt = (i: Item, url: string): boolean => i.kind === 'tab' && address(i.pinnedUrl ?? i.url) === address(url)

    type Where = Pick<Item, 'section' | 'spaceId' | 'profileId' | 'parentId'>
    const add = (n: ImportedNode, where: Where): Item => {
      const item: Item = {
        id: newId(n.kind),
        ...where,
        kind: n.kind,
        order: nextOrder(siblingsOf(st, where)),
        customTitle: n.kind === 'tab' ? n.customTitle : null,
        pinnedUrl: n.kind === 'tab' && where.section !== 'today' ? n.url : null,
        url: n.kind === 'tab' ? n.url : '',
        title: n.title,
        favicon: null,
        createdAt: now,
        lastActiveAt: now,
        ...(n.kind === 'folder' ? { collapsed: false } : {}),
        ...(n.id ? { importId: n.id } : {})
      }
      st.items.push(item)
      if (n.kind === 'folder') added.folders++
      else added[where.section]++
      return item
    }
    const find = (n: ImportedNode, space: Space): Item | undefined =>
      (n.id ? known.get(n.id) : undefined) ??
      older.find((i) => i.spaceId === space.id && (n.kind === 'folder' ? i.kind === 'folder' && i.title === n.title : isAt(i, n.url)))
    /** an item found by name or address stands for one entry of the file */
    const claim = (item: Item, n: ImportedNode): void => {
      const at = older.indexOf(item)
      if (at < 0) return
      older.splice(at, 1)
      if (n.id) item.importId = n.id
    }
    const spaceTabs = (nodes: ImportedNode[]): string[] => nodes.flatMap((n) => (n.kind === 'tab' ? [n.url] : spaceTabs(n.children)))

    // with spaces off, a file with one space that holds anything goes into the space there is
    const held = sidebar.spaces.filter((x) => x.pinned.length || x.today.length)
    const here = spacesOn(st) || held.length > 1 ? undefined : w && !w.incognito ? w.space() : onlySpace(st)
    const into = here?.profileId === profileId ? here : undefined
    if (into && held[0]) into.importId ??= held[0].id
    for (const sp of into ? held : sidebar.spaces) {
      let space = into ?? st.spaces.find((x) => x.importId === sp.id && x.profileId === profileId)
      if (!space) {
        const urls = [...spaceTabs(sp.pinned), ...sp.today.map((t) => t.url)]
        const at = olderSpaces.findIndex((x) => {
          if (x.name !== sp.title) return false
          const own = older.filter((i) => i.spaceId === x.id)
          return urls.length ? own.some((i) => urls.some((u) => isAt(i, u))) : !own.length
        })
        if (at >= 0) {
          space = olderSpaces.splice(at, 1)[0]
          space.importId = sp.id
        }
      }
      const isNew = !space
      if (!space) {
        space = makeSpace(sp.title, profileId, order++, iconFromEmoji(sp.icon))
        if (sp.theme?.colors.length) space.theme.colors = [...sp.theme.colors]
        if (sp.theme?.appearance) space.theme.appearance = sp.theme.appearance
        space.importId = sp.id
        st.spaces.push(space)
        created.push(space.id)
        added.spaces++
      }
      const home = space
      const closed = (n: ImportedNode): boolean => !isNew && n.id !== null && (archived.has(n.id) || (n.kind === 'folder' && deleted.has(n.id)))
      const isMissing = (n: ImportedNode): boolean =>
        n.kind === 'folder' && n.children.length ? n.children.some(isMissing) : !find(n, home) && !closed(n)
      const addNodes = (nodes: ImportedNode[], where: Where): void => {
        for (const n of nodes) {
          let item = find(n, home)
          if (item) claim(item, n)
          else if (!isNew && !isMissing(n)) continue
          else if (!closed(n)) item = add(n, where)
          if (n.kind !== 'folder') continue
          const inside = item?.kind === 'folder' ? { section: item.section, spaceId: item.spaceId, profileId: item.profileId, parentId: item.id } : where
          addNodes(n.children, inside)
        }
      }
      const top = { spaceId: home.id, profileId: home.profileId, parentId: null }
      addNodes(sp.pinned, { ...top, section: 'pinned' })
      addNodes(sp.today, { ...top, section: 'today' })
    }
    for (const f of sidebar.favorites) {
      if (f.id && (known.has(f.id) || archived.has(f.id))) continue
      const same = favoritesFor(st, profileId).find((i) => isAt(i, f.url))
      if (same) {
        if (f.id) same.importId ??= f.id
        continue
      }
      add(f, { section: 'favorites', spaceId: null, profileId, parentId: null })
    }
  })
  return { spaceIds: created, added }
}

/** what an import did, for the toast */
function importToast(added: ImportSummary, skipped = 0): string {
  const count = (n: number, one: string): string => `${n} ${n === 1 ? one : one + 's'}`
  const tabs = added.pinned + added.today + added.favorites
  const did = added.spaces ? `Imported ${count(added.spaces, 'space')}` : tabs ? `Imported ${count(tabs, 'tab')}` : added.folders ? `Imported ${count(added.folders, 'folder')}` : 'Nothing new to import'
  return skipped ? `${did}; ${count(skipped, 'link')} could not be imported` : did
}

/**
 * the items whose pages Import lathe Data closes: all but those of private windows and blank windows. A blank window's tab
 * of a profile the file does not have is among them: it moves to the file's first profile and loads again in it.
 */
function replacedItems(s: PersistedState, next: ImportedData): Item[] {
  const priv = privateIds(s)
  const profiles = new Set(next.profiles.map((x) => x.id))
  return s.items.filter((x) => !priv.has(x.profileId) && (x.blankWindow === undefined || !profiles.has(x.profileId)))
}

// ----- commands

export function registerPlatformCommands(c: Commands): void {
  c.register('platform.state', ({ w }) => {
    checkDefaultBrowser()
    return platformRuntime(w)
  })

  c.register('settings.set', ({ core, w }, given) => {
    const own = privateSessionOf(core, w)
    // the sites a private window allows ads on are its session's own (sitesettings/privateSites.ts), not a saved setting
    const { adblockAllow, ...rest } = given
    const p = own ? rest : given
    // secrets never go through settings: the GitHub token is set with liveFolder.setToken, which encrypts it
    if ('githubToken' in p || p.key === 'githubToken') throw new Error('settings.set does not take githubToken; use liveFolder.setToken')
    // every key is checked for its type, shape and range (state/settingsInput.ts); a value that fails, or a key
    // settings.set does not take, changes nothing
    let refused: string[] = []
    core.store.update((s) => {
      refused = applySettingsInput(s.settings, p)
    })
    if (own && 'adblockAllow' in given) {
      const checked: Partial<Settings> = {}
      refused.push(...applySettingsInput(checked as Settings, { adblockAllow }))
      if (checked.adblockAllow) setAdsAllowedOn(core, own, checked.adblockAllow)
    }
    if (refused.length && !core.test) console.warn('[swyr] settings.set refused', refused.join(', '))
    if ('spacesEnabled' in p) core.gatherWindows()
    core.shortcuts.reloadBindings()
    if ('sidebarWidth' in p || 'addressBarInFullScreen' in p) for (const w of core.windows) w.layout()
    return own ? { ...core.store.state.settings, adblockAllow: adsAllowedOn(core, own) } : core.store.state.settings
  })

  c.register('settings.reset', ({ core, w }) => {
    const own = privateSessionOf(core, w)
    core.store.update((s) => {
      const keep = { extensions: s.settings.extensions, linkRules: s.settings.linkRules, sidebarVisible: s.settings.sidebarVisible, addressBarInFullScreen: s.settings.addressBarInFullScreen, appsReadPages: s.settings.appsReadPages, spacesEnabled: s.settings.spacesEnabled }
      // (a private window takes the sites ads are allowed on off its session's list, not off the saved one)
      s.settings = { ...defaultSettings(), adblockAllow: own ? (s.settings.adblockAllow ?? []) : [], ...keep }
    })
    if (own) setAdsAllowedOn(core, own, [])
    core.shortcuts.reloadBindings()
    for (const w of core.windows) w.layout()
    return own ? { ...core.store.state.settings, adblockAllow: adsAllowedOn(core, own) } : core.store.state.settings
  })

  // ----- extensions
  c.register('extensions.open', (ctx) => openInternal(ctx, 'swyr://extensions'))
  c.register('extensions.openStore', ({ core, w }) => core.commands.run('tab.new', { url: WEB_STORE_URL }, w))

  c.register('extensions.loadUnpacked', async ({ core, w }, p) => {
    if (!P) return null
    let dir = str(p.path)
    if (!dir) {
      if (core.test) return { error: 'a path is required in test mode' }
      const res = await dialog.showOpenDialog({ title: 'Load Unpacked Extension', buttonLabel: 'Load', properties: ['openDirectory'] })
      if (res.canceled || !res.filePaths[0]) return null
      dir = res.filePaths[0]
    }
    const asked = str(p.profileId)
    if (asked && !profileById(core, asked)) return { error: 'That profile is gone.' }
    const { ses, profile } = sessionFor(core, asked, w)
    if (profile.incognito) return { error: 'Extensions cannot be added in a private window.' }
    try {
      const ext = await P.extensions.loadUnpacked(ses, dir)
      const list = core.store.state.settings.extensions ?? []
      const rest = list.filter((x) => !(x.id === ext.id && x.profileId === profile.id))
      core.store.update((s) => (s.settings.extensions = [...rest, { id: ext.id, path: ext.path, enabled: true, profileId: profile.id, source: 'unpacked', version: ext.version }]))
      notifyPlatform()
      return { id: ext.id, name: ext.name }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })

  /**
   * the profile an extension command is for. null, and the command is refused, for an id that is no profile (any more):
   * sessionFor would take the window's profile, and a deleted profile's extension that is off or held would load there
   */
  const extProfile = (core: Core, id: string, given: string | undefined, w: SwyrWindow | undefined): string | null => {
    if (given) return profileById(core, given)?.id ?? null
    const s = core.store.state.settings.extensions ?? []
    return s.find((x) => x.id === id && profileById(core, x.profileId))?.profileId ?? windowProfile(core, w).id
  }
  c.register('extensions.remove', async ({ core, w }, p) => {
    const id = str(p.id)
    if (!P || !id) return false
    const profileId = extProfile(core, id, str(p.profileId), w)
    if (!profileId) return false
    return P.extensions.remove(sessionFor(core, profileId, w).ses, profileId, id)
  })
  c.register('extensions.toggle', async ({ core, w }, p) => {
    const id = str(p.id)
    if (!P || !id) return false
    const profileId = extProfile(core, id, str(p.profileId), w)
    if (!profileId) return false
    const current = platformRuntime().extensions.find((e) => e.id === id && e.profileId === profileId)
    const enabled = typeof p.enabled === 'boolean' ? p.enabled : !current?.enabled
    return P.extensions.setEnabled(sessionFor(core, profileId, w).ses, profileId, id, enabled)
  })
  c.register('extensions.revokeDebugger', async ({ core, w }, p) => {
    const id = str(p.id)
    if (!P || !id) return false
    const profileId = extProfile(core, id, str(p.profileId), w)
    if (!profileId) return false
    return P.extensions.revokeDebugger(sessionFor(core, profileId, w).ses, profileId, id)
  })
  /** an extension's options page, in a tab of a space that uses the extension's profile */
  c.register('extensions.openOptions', async ({ core, w }, p) => {
    const id = str(p.id)
    if (!P || !id || !w) return false
    const profileId = extProfile(core, id, str(p.profileId), w)
    if (!profileId) return false
    const { ses, profile } = sessionFor(core, profileId, w)
    if (profile.incognito) return false
    const url = P.extensions.optionsUrl(ses, id)
    if (!url) return false
    // a window that cannot show the extension's profile (a private one) is refused the switch: no options page then
    if (w.space().profileId !== profile.id) {
      const switched = await core.commands.run('profile.switch', { id: profile.id }, w)
      if (switched === false || w.gone() || w.incognito || w.space().profileId !== profile.id) return false
    }
    return openTabAt(core, w, url)
  })
  /** check the store extensions for updates now (they also check on their own) */
  c.register('extensions.checkUpdates', async ({ w }) => {
    if (!P) return []
    const updated = await P.extensions.checkUpdates(liveSessions())
    w?.toast(updated.length ? `${updated.length === 1 ? '1 extension' : `${updated.length} extensions`} updated` : 'Extensions are up to date')
    return updated
  })
  registerExtensionApiCommands(c)
  c.register('extensions.openPopup', ({ w }, p) => {
    const id = str(p.id) ?? str(p.extensionId)
    const tab = w?.activeContents()
    if (!P || !id || !tab) return false
    const a = (p.anchor ?? {}) as Partial<Record<'x' | 'y' | 'width' | 'height', number>>
    const n = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
    return P.extensions.openPopup(tab, id, { x: n(a.x, 12), y: n(a.y, 84), width: n(a.width, 28), height: n(a.height, 28) })
  })

  // test-only: hand values to an extension through its chrome.storage.local
  c.register('extensions.setStorageLocal', async ({ core, w }, p) => {
    if (!core.test || process.env.SWYR_TEST !== '1') throw new Error('extensions.setStorageLocal is only available in test mode')
    const id = str(p.extensionId) ?? str(p.id)
    if (!P || !id) return false
    const values = p.values && typeof p.values === 'object' ? (p.values as Record<string, unknown>) : {}
    const profileId = extProfile(core, id, str(p.profileId), w)
    if (!profileId) return false
    return P.extensions.setStorageLocal(sessionFor(core, profileId, w).ses, id, values)
  })

  // ----- ad blocker
  c.register('adblock.toggle', ({ core }, p) => {
    const enabled = typeof p.enabled === 'boolean' ? p.enabled : !core.store.state.settings.adblock
    core.store.update((s) => (s.settings.adblock = enabled))
    return enabled
  })
  /** start the built-in request blocker again in a profile (the window's) where it failed to start */
  c.register('adblock.retry', ({ core, w }, p) => {
    if (!P) return false
    const { ses } = sessionFor(core, str(p.profileId), w)
    return P.adblock.retryRequests(ses)
  })
  c.register('adblock.allowSite', ({ core, w }, p) => {
    let host = str(p.host)
    if (!host) {
      try {
        host = new URL(w?.shownTab()?.url ?? '').hostname.replace(/^www\./, '')
      } catch {
        host = undefined
      }
    }
    if (!host) return false
    const own = privateSessionOf(core, w)
    const list = adsAllowedOn(core, own)
    const allow = typeof p.allow === 'boolean' ? p.allow : !hostAllowed(host, list)
    const h = host.toLowerCase()
    // blocking again: an entry for a parent domain allows this host too, so it goes as well
    setAdsAllowedOn(core, own, allow ? [...new Set([...list, h])] : list.filter((x) => !hostAllowed(h, [x])))
    w?.toast(allow ? `Ads allowed on ${h}` : `Blocking ads on ${h}`)
    return allow
  })

  // ----- downloads
  c.register('downloads.open', ({ w }, p) => {
    if (!P || !w) return false
    const open = typeof p.show === 'boolean' ? p.show : !P.panels.has(w.id)
    if (open) P.panels.add(w.id)
    else P.panels.delete(w.id)
    notifyPlatform()
    return open
  })
  c.register('downloads.setDirectory', async ({ core }, p) => {
    let dir = str(p.path)
    if (!dir) {
      if (core.test) return false
      const res = await dialog.showOpenDialog({ title: 'Downloads Folder', buttonLabel: 'Choose', properties: ['openDirectory', 'createDirectory'], defaultPath: P?.downloads.directory() })
      if (res.canceled || !res.filePaths[0]) return false
      dir = res.filePaths[0]
    }
    const resolved = path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()))
    core.store.update((s) => (s.settings.downloadDirectory = resolved))
    return resolved
  })
  c.register('downloads.cancel', (_ctx, p) => Boolean(P && str(p.id) && P.downloads.cancel(str(p.id)!)))
  c.register('downloads.retry', (_ctx, p) => (P && str(p.id) ? P.downloads.retry(str(p.id)!) : false))
  c.register('downloads.clear', ({ w }, p) => (P ? P.downloads.clear(viewerOf(w), typeof p.from === 'number' && Number.isFinite(p.from) ? p.from : undefined) : 0))
  // (a row whose file is not there says so from then on, and nothing is asked of the system)
  c.register('downloads.openFile', async ({ core, w }, p) => {
    const d = await P?.downloads.withFile(str(p.id) ?? '')
    if (!d) return false
    if (d.dangerous) {
      // a file that runs code asks first in real use: a test run shows no question and never records the file as opened,
      // unless it stands in for the dialog (SWYR_TEST_OPEN_QUESTION=1)
      if (core.test && process.env.SWYR_TEST_OPEN_QUESTION !== '1') return 'asks first'
      const r = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Open', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        ...openWarning(d, isDangerousDownload(d.filename))
      })
      if (r.response !== 0) return false
      // looked at again: the file can have gone, or a later download replaced it, while the question was up
      if (!(await P?.downloads.withFile(d.id))) return false
    }
    // test runs record what would open instead of putting another app on screen
    if (core.test) {
      testShellLog.push({ action: 'open', path: d.path })
      return true
    }
    if ((await shell.openPath(d.path)) === '') return true
    if (await P?.downloads.withFile(d.id)) w?.toast(`macOS could not open ${plainName(d.filename)}`, { wide: true })
    return false
  })
  c.register('downloads.reveal', async ({ core }, p) => {
    // finished, as for opening: one still being marked is not handed to Finder either
    const d = await P?.downloads.withFile(str(p.id) ?? '')
    if (!d) return false
    if (core.test) {
      testShellLog.push({ action: 'reveal', path: d.path })
      return true
    }
    shell.showItemInFolder(d.path)
    return true
  })

  c.register('page.runJs', async ({ core, w }, p) => {
    // test-only convenience: never available outside SWYR_TEST=1
    if (!core.test || process.env.SWYR_TEST !== '1') throw new Error('page.runJs is only available in test mode')
    const wc = tabContents(w, str(p.itemId))
    const js = typeof p.js === 'string' ? p.js : ''
    if (!wc || !js) return null
    return runAsGesture(wc, js)
  })

  // ----- link rules
  // a rule names a site pattern, a source app (round 5), or both
  c.register('linkRules.add', ({ core }, p) => {
    const pattern = normalizePattern(str(p.pattern) ?? '')
    const sourceApp = str(p.sourceApp)?.slice(0, 120)
    const space = spaceById(core.store.state, str(p.spaceId))
    if ((!pattern && !sourceApp) || !space || space.incognito) return false
    const profileId = profileById(core, str(p.profileId))?.id ?? space.profileId
    const rule: LinkRule = { id: newId('rule'), pattern, spaceId: space.id, profileId }
    if (sourceApp) rule.sourceApp = sourceApp
    const same = (r: LinkRule): boolean => r.pattern === pattern && (r.sourceApp ?? '').toLowerCase() === (sourceApp ?? '').toLowerCase()
    core.store.update((s) => (s.settings.linkRules = [...s.settings.linkRules.filter((r) => !same(r)), rule]))
    return rule.id
  })
  c.register('linkRules.update', ({ core }, p) => {
    const rule = core.store.state.settings.linkRules.find((r) => r.id === str(p.id))
    if (!rule) return false
    const pattern = typeof p.pattern === 'string' ? normalizePattern(p.pattern) : rule.pattern
    const sourceApp = typeof p.sourceApp === 'string' ? p.sourceApp.trim().slice(0, 120) : (rule.sourceApp ?? '')
    const space = p.spaceId === undefined ? spaceById(core.store.state, rule.spaceId) : spaceById(core.store.state, str(p.spaceId))
    if ((!pattern && !sourceApp) || !space || space.incognito) return false
    core.store.update(() => {
      rule.pattern = pattern
      if (sourceApp) rule.sourceApp = sourceApp
      else delete rule.sourceApp
      rule.spaceId = space.id
      rule.profileId = space.profileId
    })
    return true
  })
  c.register('linkRules.remove', ({ core }, p) => {
    const before = core.store.state.settings.linkRules.length
    core.store.update((s) => (s.settings.linkRules = withoutRule(s.settings.linkRules, str(p.id), str(p.pattern))))
    return core.store.state.settings.linkRules.length < before
  })

  // links from outside swyr (open-url, default browser) and from pages: web pages open in swyr, a short list of app
  // schemes (mailto, tel, zoommtg...) goes to macOS, and anything else is refused with false, never an error
  c.register('link.openExternal', async ({ core, w }, p) => {
    const url = str(p.url)
    const kind = externalOpenKind(url)
    if (!url || !kind) return false
    // headless test runs record the hand-off instead of opening another app
    if (kind === 'app') return handOffAppLink(core, url)
    const s = core.store.state
    // a private or a blank window takes no link: it goes to the regular window the person used last
    const regular = (x: SwyrWindow): boolean => !x.blank && !x.incognito
    const target = w && !w.gone() && regular(w) ? w : core.lastUsed(regular)
    // a rule names a space: none applies while spaces are off
    const rule = !spacesOn(s) ? undefined : matchRule(s.settings.linkRules, url, sourceFromPayload(p))
    const space = rule ? spaceById(s, rule.spaceId) : undefined
    if (space && target.activeSpaceId !== space.id) target.switchSpace(space.id)
    const result = await core.commands.run('tab.new', space ? { url, spaceId: space.id } : { url }, target)
    core.bringForward(target)
    return result
  })

  // ----- default browser
  c.register('browser.makeDefault', ({ core }) => {
    if (!core.test) {
      app.setAsDefaultProtocolClient('http')
      app.setAsDefaultProtocolClient('https')
    } else testSystem.defaultBrowser = true // a test run records the hand-over (macOS asks the person in real use)
    checkDefaultBrowser()
    notifyPlatform()
    return P?.defaultBrowser ?? false
  })
  // the sidebar row after another app took the default: "not now" hides it until swyr is the default again
  c.register('browser.dismissDefault', ({ core }) => {
    core.store.update((s) => (s.settings.wasDefaultBrowser = false))
    notifyPlatform()
    return true
  })

  // ----- start at login (Settings); macOS 13 and later lists swyr under Login Items in System Settings
  c.register('app.setOpenAtLogin', ({ core }, p) => {
    const open = typeof p.open === 'boolean' ? p.open : !openAtLogin()
    if (core.test) testSystem.openAtLogin = open
    else app.setLoginItemSettings({ openAtLogin: open })
    loginItem = null
    notifyPlatform()
    core.scheduleBroadcast()
    return openAtLogin()
  })

  // ----- importer and export
  c.register('import.arc', async ({ core, w }, p) => {
    let file = str(p.path)
    if (!file) {
      if (core.test) file = ARC_SIDEBAR_PATH
      else {
        const res = await dialog.showOpenDialog({
          title: 'Choose your sidebar file',
          buttonLabel: 'Import',
          defaultPath: ARC_SIDEBAR_PATH,
          properties: ['openFile', 'showHiddenFiles'],
          filters: [{ name: 'Sidebar data', extensions: ['json'] }]
        })
        if (res.canceled || !res.filePaths[0]) return null
        file = res.filePaths[0]
      }
    }
    let sidebar: ImportedSidebar
    try {
      sidebar = readSidebarFile(file)
    } catch (err) {
      return { error: importFailure(err, { missing: 'No sidebar file was found at that path.', wrong: 'That file is not a sidebar export.' }) }
    }
    const summary = summarize(sidebar)
    if (p.dryRun === true) return { ...summary, dryRun: true }
    const { spaceIds, added } = applyImport(core, w, sidebar)
    if (!core.test) w?.toast(importToast(added, summary.skipped))
    return { ...added, ...(summary.skipped ? { skipped: summary.skipped } : {}), spaceIds }
  })

  /**
   * what to say of the export just written, which is read back and checked as an import on this Mac would: what that would
   * leave out, cut short or change, or that it would be refused and why; and what an import does not take. A shortcut that
   * clashes or is for no command here, and a note whose id is a canvas where it comes in, are found only by an import
   */
  const notComingBack = (core: Core, file: string): [string, string] => {
    try {
      // (not readImportFile, which calls a file it cannot read refused too: that says nothing about what is in it)
      if (fs.statSync(file).size > IMPORT_MAX_BYTES) throw new ImportRejected('That file is too large to be a lathe data export.')
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
      const { state } = core.store
      const left = leftOutText(countLost(raw, sanitizeImport(raw, state), state), spacesOn(state))
      return left ? ['Saved. An import on this Mac would not bring all of it back.', `${left} ${NOT_CARRIED}`] : ['Saved.', NOT_CARRIED]
    } catch (err) {
      return err instanceof ImportRejected ? ['Saved, but an import will refuse this file.', err.message] : ['Saved, but lathe could not check whether an import takes this file.', NOT_CARRIED]
    }
  }
  c.register('data.export', async ({ core, w }, p) => {
    let file = str(p.path)
    if (!file) {
      if (core.test) return false
      const stamp = new Date().toISOString().slice(0, 10)
      const res = await dialog.showSaveDialog({ title: 'Export lathe Data', defaultPath: path.join(app.getPath('downloads'), `lathe-data-${stamp}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (res.canceled || !res.filePath) return false
      file = res.filePath
    }
    // round 3b: notes and canvases go along in full; the GitHub token for Live Folders stays out
    const data = withoutPrivate(core.store.state)
    const { docs, unread } = exportDocuments()
    const all = { ...data, documents: docs }
    try {
      await writeChosenFile(file, JSON.stringify(all, null, 1))
    } catch (err) {
      const error = err instanceof RangeError ? 'lathe data was not exported: it is too large for one file.' : notWritten('lathe data was', err)
      tell(core, w, error)
      return { error }
    }
    const [saved, more] = notComingBack(core, file)
    tell(core, w, saved, unread ? `${unread === 1 ? '1 note or canvas' : `${unread} notes or canvases`} could not be read and ${unread === 1 ? 'is' : 'are'} not in the file. ${more}` : more)
    return file
  })

  /** why a file was refused; nothing is changed by then */
  const notChecked = (err: unknown): { error: string } => {
    if (err instanceof ImportRejected) return { error: err.message }
    console.error('[swyr] data.import', err)
    return { error: 'Nothing was imported: lathe could not check that file.' }
  }
  // Import lathe Data: the file Export lathe Data wrote puts spaces, tabs, folders, favorites, archive entries,
  // bookmarks, profiles, the settings a file may carry, notes and canvases back, each checked (state/ImportData.ts).
  // Page styles, what this Mac has installed (extensions) and open private windows stay. Asks first, outside test
  // runs, then asks the pages it closes; a file that fails a check, or a page that stays, changes nothing.
  c.register('data.import', async ({ core, w }, p) => {
    // the file comes only from the open panel here; a test run may name one (SWYR_TEST=1 only)
    let file: string | undefined
    if (core.test && process.env.SWYR_TEST === '1') {
      file = str(p.path)
      if (!file) return { error: 'a path is required in test mode' }
    } else {
      const res = await dialog.showOpenDialog({ title: 'Import lathe Data', buttonLabel: 'Import', properties: ['openFile'], filters: [{ name: 'lathe data', extensions: ['json'] }] })
      if (res.canceled || !res.filePaths[0]) return null
      file = res.filePaths[0]
    }
    let raw: Record<string, unknown>
    let next: ImportedData
    try {
      raw = readImportFile(file)
      next = sanitizeImport(raw, core.store.state)
    } catch (err) {
      return notChecked(err)
    }
    const question = importQuestion(next, spacesOn(core.store.state), countLost(raw, next, core.store.state))
    if (!core.test) {
      const opts = { type: 'warning' as const, buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1, ...question }
      const r = w && !w.closed ? await whilePanel(w.win, dialog.showMessageBox(w.win, opts)) : await dialog.showMessageBox(opts)
      if (r.response !== 0) return null
    }
    // the pages the import closes or loads again are asked first; when one stays, nothing is imported
    if (!(await allMayClose(core, replacedItems(core.store.state, next)))) return { error: 'Nothing was imported: a page with unsaved work is still open.' }
    // what stays from this Mac is read again: settings may have changed while the questions were open
    try {
      next = sanitizeImport(raw, core.store.state)
    } catch (err) {
      return notChecked(err)
    }
    const docList = next.documents
    const cur = core.store.state
    const lost = countLost(raw, next, cur)
    const priv = privateIds(cur)
    // what grants a site or an app something, this Mac's extensions and window places and secrets stay as they are
    const settings = next.settings as unknown as Record<string, unknown>
    const kept = (x: Item): boolean => priv.has(x.profileId) || x.blankWindow !== undefined
    const replaced = replacedItems(cur, next)
    const archive = [...next.archive]
    const moved = replaced.filter(kept)
    for (const it of replaced) core.destroyItemViews(it.id)
    core.store.update((st) => {
      st.profiles = [...next.profiles, ...cur.profiles.filter((x) => priv.has(x.id))]
      st.spaces = [...next.spaces, ...cur.spaces.filter((x) => priv.has(x.profileId) || x.incognito)]
      const imported = new Set(next.items.map((x) => x.id))
      st.items = [...next.items, ...cur.items.filter((x) => kept(x) && !imported.has(x.id))]
      for (const it of moved) it.profileId = next.profiles[0].id
      st.archive = next.archive
      core.store.forgetClosed()
      // page styles are never imported: this Mac's stay as they are
      if (next.bookmarks) st.bookmarks = next.bookmarks
      st.settings = settings as unknown as Settings
      spacesForProfiles(st)
    })
    const store = documents()
    // (the archive has its own limit, and the oldest go: Store.ts update)
    lose(lost, 'over', 'archive', archive.slice(0, archive.length - next.archive.length).reduce((n, a) => n + entrySize(a), 0))
    const stored = new Set<string>()
    for (const doc of docList) {
      const id = doc.id
      const prev = store.get(id)
      if (!prev || prev.kind === doc.kind) {
        store.put(doc, { touch: false })
        stored.add(id)
      }
    }
    // (an id that is a note here and a canvas in the file, or the other way round)
    lose(lost, 'refused', 'documents', new Set(docList.map((d) => d.id)).size - stored.size)
    store.flush()
    // shortcuts one by one through the same checks as Settings > Shortcuts (a key needs a modifier and no clash)
    const shortcutsSkipped: string[] = []
    if (next.shortcuts) {
      core.shortcuts.reset()
      for (const [id, accelerator] of next.shortcuts) if (!core.shortcuts.set(id, accelerator).ok) shortcutsSkipped.push(id)
    }
    core.shortcuts.reloadBindings()
    for (const win of core.windows) {
      if (win.closed) continue
      if (win.blank) {
        win.layout()
        continue
      }
      const keep = spacesOn(core.store.state) || win.incognito ? spaceById(core.store.state, win.activeSpaceId) : onlySpace(core.store.state, win.activeSpaceId)
      win.switchSpace(keep?.id ?? sortedSpaces(core.store.state).find((x) => !x.incognito)?.id ?? core.store.state.spaces[0].id)
      win.layout()
    }
    core.store.flush()
    lose(lost, 'refused', 'shortcuts', shortcutsSkipped.length)
    const spaces = spacesOn(core.store.state)
    const leftOut = leftOutText(lost, spaces)
    const cameIn = cameInText(next, stored.size, spaces)
    // (told here for every caller: the import closes the Settings tab, which could not show the answer)
    if (leftOut || !core.test) tell(core, w, `lathe data imported: ${cameIn}.`, leftOut)
    return { spaces: next.spaces.length, items: next.items.length, documents: docList.length, dropped: { ...next.dropped, shortcuts: shortcutsSkipped }, cameIn, leftOut, question }
  })

  // ----- profiles
  c.register('profile.new', ({ core }, p) => {
    const profile = makeProfile(str(p.name) ?? `Profile ${regularProfiles(core.store.state).length + 1}`)
    core.store.update((s) => {
      s.profiles.push(profile)
      spacesForProfiles(s)
    })
    return profile.id
  })
  c.register('profile.rename', ({ core }, p) => {
    const profile = profileById(core, str(p.id))
    const name = str(p.name)
    if (!profile || !name || profile.incognito) return false
    core.store.update(() => (profile.name = name))
    return true
  })
  c.register('profile.delete', async ({ core }, p) => {
    const target = profileById(core, str(p.id))
    if (!target || target.incognito || regularProfiles(core.store.state).length < 2) return false
    // its tabs load again in another profile: their pages are asked first, and a Stay keeps the profile
    if (!(await allMayClose(core, core.store.state.items.filter((i) => i.profileId === target.id)))) return false
    // the state as it is now (it may have changed while the pages were asked)
    const s = core.store.state
    const profile = profileById(core, target.id)
    const regular = regularProfiles(s)
    if (!profile || profile.incognito || regular.length < 2) return false
    const fallback = regular.find((x) => x.id !== profile.id)!
    const items = s.items.filter((i) => i.profileId === profile.id)
    const ses = liveSessions().get(profile.id)
    // a tab that holds an extension's sign-in, or an extension's own page, ends with the profile's extensions: in
    // another profile it would load that address again
    const ending = new Set(
      items.filter((i) => i.kind === 'tab' && ses && core.windows.some((x) => P?.extensions.goesWithProfile(ses, x.tabs.get(i.id)?.webContents, i.pinnedUrl ? [i.pinnedUrl, i.url] : [i.url]))).map((i) => i.id)
    )
    for (const it of items) core.destroyItemViews(it.id)
    const spaces = s.spaces.filter((x) => x.profileId === profile.id)
    core.store.update((st) => {
      // Favorites are one list per profile: the deleted profile's go after the fallback's own, numbered on from them,
      // and a page the list already has (the same address) is not added twice; the fallback keeps its own tile
      const own = favoritesFor(st, fallback.id)
      const moved = favoritesFor(st, profile.id)
      const address = (i: Item): string => i.pinnedUrl ?? i.url
      const seen = new Set(own.filter((i) => i.kind === 'tab').map(address))
      const drop = new Set(ending)
      for (const f of moved) {
        if (f.kind !== 'tab' || drop.has(f.id)) continue
        if (seen.has(address(f)) && !st.items.some((i) => i.parentId === f.id)) drop.add(f.id)
        else seen.add(address(f))
      }
      for (const it of items) it.profileId = fallback.id
      for (const sp of spaces) sp.profileId = fallback.id
      if (drop.size) st.items = st.items.filter((i) => !drop.has(i.id))
      ;[...own, ...moved.filter((f) => !drop.has(f.id))].forEach((f, i) => (f.order = i))
      st.settings.linkRules = st.settings.linkRules.map((r) => (r.profileId === profile.id ? { ...r, profileId: fallback.id } : r))
      // the files of its store extensions stay, and load when an import puts the profile back: each keeps a row that says
      // whether it is on, off or waits for approval (without the permissions the person had granted it, and without the
      // remembered answer for the debugger, an allowance or a refusal)
      st.settings.extensions = (st.settings.extensions ?? []).flatMap((x) => {
        if (x.profileId !== profile.id) return [x]
        if (x.source === 'unpacked') return []
        const { granted: _granted, debugger: _debugger, ...row } = x
        return [{ ...row, enabled: x.enabled && !x.needsApproval }]
      })
      for (const b of st.bookmarks ?? []) if (b.profileId === profile.id) b.profileId = fallback.id
      st.profiles = st.profiles.filter((x) => x.id !== profile.id)
    })
    // its closed tabs go like its history: from the older copies of the state too, by the rules of Clear Browsing Data
    // (but a copy that cannot be read stays), and from the archive also those that show no web page
    runStep(() => void core.store.clearClosedPages({ profileId: profile.id, keepUnreadable: true }))
    runStep(() => void core.store.clearHistories(() => true, profile.id, true))
    runStep(() => core.store.update((st) => (st.archive = st.archive.filter((a) => a.item.profileId !== profile.id))))
    runStep(() => clearRecentMedia(profile.id))
    runStep(() => P?.downloads.forgetProfile(profile.id))
    // the answers kept in memory for its session, which an import in this run would bring back
    if (ses) for (const forget of [forgetCertExceptions, forgetClientCertificates, forgetProfileFrames, forgetAllowedHttp, forgetQuietSites]) runStep(() => forget(ses))
    // its sign-ins and site data go even when its session was not opened in this run, and so does its history
    core.spare.drop()
    // its extensions are unloaded first, their sign-ins, workers and pages with them: they could write there again after
    // the clearing (which runs even when that fails)
    void forgetProfileSession(profile.id, true, partitionFor(profile), ses && P?.extensions.endProfile(ses))
    historyService()?.forgetProfile(profile.id)
    for (const w of core.windows) if (spaces.some((sp) => sp.id === w.activeSpaceId)) w.switchSpace(w.activeSpaceId)
    return fallback.id
  })
  c.register('profile.switch', ({ core, w }, p) => {
    const profile = profileById(core, str(p.id))
    if (!w || w.incognito || !profile || profile.incognito) return false
    const s = core.store.state
    // with spaces off there is one profile, and the window shows its space already
    if (!spacesOn(s)) return w.activeSpaceId
    let space = sortedSpaces(s).find((x) => x.profileId === profile.id)
    if (!space) {
      const order = s.spaces.reduce((m, x) => Math.max(m, x.order), -1) + 1
      space = makeSpace(profile.name, profile.id, order)
      const created = space
      core.store.update((st) => st.spaces.push(created))
    }
    w.switchSpace(space.id)
    return space.id
  })

  c.register('window.newIncognito', async ({ core }, p) => {
    const w = newPrivateWindow(core, (spaceId) => core.createWindow({ spaceId }))
    // Open Link in Private Window: the link opens as the private window's tab
    const url = str(p.url)
    if (url) await core.commands.run('tab.new', { url }, w)
    return w.id
  })
}
