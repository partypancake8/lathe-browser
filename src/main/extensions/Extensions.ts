// Chrome extensions: electron-chrome-extensions (MIT) on every profile session, the Chrome Web Store
// through electron-chrome-web-store (MIT), and unpacked extensions loaded from settings.
import { app, BaseWindow, BrowserWindow, dialog, ipcMain, nativeImage, webContents, WebContentsView, type Session, type WebContents, type WebFrameMain } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ElectronChromeExtensions } from 'electron-chrome-extensions'
import { downloadExtension, installChromeWebStore, loadAllExtensions, uninstallExtension, updateExtensions } from 'electron-chrome-web-store'
import type { ExtensionRuntime, ExtensionSetting, Profile } from '@shared/types'
import { installNativeMessaging } from './NativeMessaging'
import { securePrefs } from '../security/Hardening'
import { ExtensionApis, setExtensionApis } from './api'
import type { ApiWindow, ExtensionApiHost } from './api/host'
import { usePrivateWindows } from './api/libraryGates'
import { personIn } from './api/personIn'
import { setExtensionKeys } from '../shortcuts/Shortcuts'
import { isRequestExtension } from '../adblock/requestExtension'
import { classify } from '../security/IpcGuard'
import { unreadApproval } from '../state/savedSettings'
import { FileCache } from './fileCache'
import { whilePanel } from '../windows/NativePanels'

export const WEB_STORE_URL = 'https://chromewebstore.google.com/'
const WEB_STORE_ORIGIN = 'https://chromewebstore.google.com'

/**
 * one Add to Chrome press: asked (the person chose), or refused without a question (not the store's own page in a tab);
 * 'asked again' is the second question, with the downloaded package's own name and sites, when the package differs
 * from what the store page showed (differs: what it adds)
 */
export interface StoreInstallQuestion {
  id: string
  name: string
  sites: string[]
  how: 'asked' | 'refused' | 'asked again'
  added: boolean
  why?: string
  differs?: string[]
}

/**
 * test runs (SWYR_TEST=1) never show the question: each press takes the next answer ('add' or 'cancel'; none left:
 * Cancel). 'add-held' is Add given only when the test calls release(), as a person who takes their time would.
 */
export const storeInstallTest = {
  answers: [] as Array<'add' | 'cancel' | 'add-held'>,
  log: [] as StoreInstallQuestion[],
  held: [] as Array<() => void>,
  release(): number {
    const n = this.held.length
    for (const fn of this.held.splice(0)) fn()
    return n
  }
}

const hiddenChar = (c: number): boolean => c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
const cleanText = (v: unknown, max: number): string => {
  const t = [...String(v ?? '')].filter((ch) => !hiddenChar(ch.codePointAt(0) ?? 0)).join('').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

/** how many sites an install question lists by name (the rest are counted: "and N more") */
const SITES_SHOWN = 20

/**
 * every site pattern an extension asks to read, from its manifest: host permissions, match patterns and content script
 * matches, exactly as written (no cap, nothing shortened): ['all sites'] for every site. Decisions use this list.
 */
function manifestSitePatterns(manifest: unknown): string[] {
  const m = (manifest ?? {}) as { host_permissions?: unknown; permissions?: unknown; content_scripts?: unknown }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const patterns = [
    ...list(m.host_permissions),
    ...list(m.permissions).filter((p) => p === '<all_urls>' || p.includes('://')),
    ...(Array.isArray(m.content_scripts) ? m.content_scripts.flatMap((c) => list((c as { matches?: unknown })?.matches)) : [])
  ]
  const out = [...new Set(patterns.map((p) => p.trim()).filter(Boolean))]
  return out.some((p) => p === '<all_urls>' || p === '*://*/*') ? ['all sites'] : out
}

/** the sites an extension asks to read, as a question shows them: the first SITES_SHOWN, each cleaned and capped */
export function manifestSites(manifest: unknown): string[] {
  const all = manifestSitePatterns(manifest)
  return [...new Set(all.slice(0, SITES_SHOWN).map((p) => cleanText(p, 120)).filter(Boolean))]
}

/** the IPC channels the store library answers for the store page (all registered by its installChromeWebStore) */
export const STORE_CHANNELS: readonly string[] = [
  'chromeWebstore.beginInstall',
  'chromeWebstore.completeInstall',
  'chromeWebstore.enableAppLauncher',
  'chromeWebstore.getBrowserLogin',
  'chromeWebstore.getExtensionStatus',
  'chromeWebstore.getFullChromeVersion',
  'chromeWebstore.getIsLauncherEnabled',
  'chromeWebstore.getMV2DeprecationStatus',
  'chromeWebstore.getReferrerChain',
  'chromeWebstore.getStoreLogin',
  'chromeWebstore.getWebGLStatus',
  'chromeWebstore.install',
  'chromeWebstore.isInIncognitoMode',
  'chromeWebstore.isPendingCustodianApproval',
  'chromeWebstore.setStoreLogin',
  'chrome.runtime.getManifest',
  'chrome.management.getAll',
  'chrome.management.setEnabled',
  'chrome.management.uninstall'
]
const STORE_CHANNEL_SET = new Set(STORE_CHANNELS)

type InvokeHandler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * installed: ipcMain.handle is wrapped. wrapped: store channels registered limited to the store page. available: the
 * last profile set up got every store channel limited (an earlier failed setup does not keep later ones out).
 */
const storeGuard = { installed: false, wrapped: new Set<string>(), available: true }
/** test runs (SWYR_TEST_STORE_SETUP_FAIL=once): the first profile's store setup has failed */
let storeSetupFailedOnce = false

/** which store channels answer only the store's own page, and whether store installs are available at all */
export function storeGuardState(): { wrapped: string[]; expected: number; available: boolean } {
  return { wrapped: [...storeGuard.wrapped].sort(), expected: STORE_CHANNELS.length, available: storeGuard.available }
}

/**
 * The one test for "this is the store's own page": the store's exact origin, the top document (no parent frame), shown
 * in an ordinary tab. Returns the tab's window, or why not. Used by every store channel and by the install question.
 */
export function storePage(frame: WebFrameMain | null | undefined): { win: BaseWindow } | { why: string } {
  try {
    if (!frame || frame.isDestroyed()) return { why: 'no frame' }
    if (frame.parent) return { why: 'not the top document' }
    if (frame.origin !== WEB_STORE_ORIGIN) return { why: 'not the store' }
    const wc = webContents.fromFrame(frame)
    const s = wc ? classify(wc) : null
    if (!s || s.role !== 'webPage' || !s.w || s.w.closed || s.w.win.isDestroyed()) return { why: 'not a tab' }
    return { win: s.w.win }
  } catch {
    return { why: 'error' }
  }
}

function markStoreUnavailable(why: string): void {
  if (storeGuard.available) console.error(`[swyr] web store installs are unavailable: ${why}`)
  storeGuard.available = false
}

/** a profile's store setup finished without an error and every store channel is limited: installs work again */
function markStoreAvailable(): void {
  if (!storeGuard.available) console.warn('[swyr] web store installs are available again')
  storeGuard.available = true
}

/**
 * The store library answers its channels (install, uninstall, the list of installed extensions...) for any frame whose
 * origin starts with the store's, a sub-frame or a host such as chromewebstore.google.com.<anything> included, so a
 * page could list the extensions or remove one without a question. Before the library is first set up,
 * ipcMain.handle is wrapped for exactly its channel names, so each handler it registers is registered already limited
 * to the store's own page (storePage): no channel ever answers anything else. Returns whether the wrap is in place;
 * when it is not, the library is never set up (store installs unavailable).
 */
function captureStoreChannels(): boolean {
  if (storeGuard.installed) return true
  // test runs can make the wrap fail, to prove the fail-closed path
  if (process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_STORE_GUARD_FAIL === '1') return false
  try {
    const register = ipcMain.handle.bind(ipcMain)
    const wrapped = (channel: string, handler: InvokeHandler): void => {
      if (!STORE_CHANNEL_SET.has(channel)) return register(channel, handler)
      // marked before it is registered: whatever register does, a channel is never left registered and unmarked
      // (unmarked channels are removed and keep the store unavailable, see checkStoreChannels). A register that
      // throws leaves nothing behind: no handler, guarded or not, stays on the channel.
      storeGuard.wrapped.add(channel)
      try {
        register(channel, (event, ...args) => ('win' in storePage(event.senderFrame) ? handler(event, ...args) : undefined))
      } catch (err) {
        storeGuard.wrapped.delete(channel)
        try {
          ipcMain.removeHandler(channel)
        } catch {
          /* nothing registered */
        }
        throw err
      }
    }
    // deliberate and permanent: ipcMain.handle stays wrapped for the life of the app (only the store channel names)
    ipcMain.handle = wrapped
    if (ipcMain.handle !== wrapped) return false
    storeGuard.installed = true
    return true
  } catch {
    return false
  }
}

/**
 * Second line of defence, after each setup (also one that threw): any store channel not registered through the wrap
 * has its handler removed, so no page gets an answer on it, and store installs are reported unavailable.
 */
function checkStoreChannels(): boolean {
  const missing = STORE_CHANNELS.filter((c) => !storeGuard.wrapped.has(c))
  if (!missing.length) return true
  for (const c of missing) ipcMain.removeHandler(c)
  markStoreUnavailable(`${missing.length} store channels could not be limited to the store's page`)
  return false
}

/**
 * The question before a store install. Only the store's own page, as the top document of a tab, may ask: the store
 * library hands its install API to any page whose address starts with the store's (a host such as
 * chromewebstore.google.com.<anything> passed) and trusts the name the page gives, so anything else is refused here
 * without a question. The question is a sheet on the tab's window naming the extension and the sites it can read.
 */
async function confirmStoreInstall(
  details: { id: string; localizedName: string; manifest: unknown; frame: WebFrameMain },
  test: boolean,
  extensionsDir: string,
  ses: Session,
  installed: (id: string) => boolean
): Promise<{ action: 'allow' | 'deny' }> {
  const m = (details.manifest ?? {}) as { name?: unknown }
  // the id comes from the page: anything but an extension id is refused before it names a folder or an address
  const validId = STORE_EXTENSION_ID.test(String(details.id))
  const name = cleanText(details.localizedName, 80) || cleanText(m.name, 80) || (validId ? details.id : '')
  const sites = manifestSites(details.manifest)
  const record = (q: Omit<StoreInstallQuestion, 'id' | 'name' | 'sites'> & { name?: string; sites?: string[] }): void => {
    if (test) storeInstallTest.log.push({ id: cleanText(details.id, 80), name, sites, ...q })
  }
  if (!validId) {
    record({ how: 'refused', added: false, why: 'not an extension id' })
    return { action: 'deny' }
  }
  // a private window's session cannot hold extensions (they never run in private windows): the install is refused
  // before any question, download or folder, and the store page gets the library's normal "cancelled" answer
  if (!ses.isPersistent()) {
    record({ how: 'refused', added: false, why: 'private window' })
    return { action: 'deny' }
  }
  const page = storePage(details.frame)
  const why = !storeGuard.available ? 'store unavailable' : 'why' in page ? page.why : ''
  const win = 'win' in page ? page.win : null
  if (why || !win) {
    record({ how: 'refused', added: false, why: why || 'not a tab' })
    return { action: 'deny' }
  }
  const reads = (list: string[], total = list.length): string => {
    if (list.length === 0) return 'It asks to read no sites.'
    if (list[0] === 'all sites') return 'It can read and change data on all sites.'
    const more = total > list.length ? ` and ${total - list.length} more` : ''
    return `It can read and change data on: ${list.join(', ')}${more}.`
  }
  /** one question: Add or Cancel (test runs: the next scripted answer) */
  const ask = async (message: string, detail: string): Promise<boolean> => {
    // the store tab's window closed meanwhile (during the download, say): no question, it counts as Cancel
    if (!win || win.isDestroyed()) return false
    if (test) {
      const answer = storeInstallTest.answers.shift()
      if (answer === 'add-held') await new Promise<void>((resolve) => storeInstallTest.held.push(resolve))
      return answer === 'add' || answer === 'add-held'
    }
    const { response } = await whilePanel(win, dialog.showMessageBox(win as BrowserWindow, { type: 'question', buttons: ['Add Extension', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true, message, detail }))
    return response === 0
  }
  /** the page may have changed while a question was open (navigated, closed, the store unavailable): why, or '' */
  const changedSince = (): string => {
    const after = storePage(details.frame)
    return !storeGuard.available ? 'store unavailable' : 'why' in after ? after.why : ''
  }
  const added = await ask(`Add "${name}" to lathe?`, `${reads(sites, manifestSitePatterns(details.manifest).length)} You can remove it any time in Extensions.`)
  // Add counts only if the asker is still the store's own page in a tab, by the same test as before
  if (added) {
    const changed = changedSince()
    if (changed) {
      record({ how: 'asked', added: false, why: `the store page changed during the question: ${changed}` })
      return { action: 'deny' }
    }
  }
  if (!added) {
    record({ how: 'asked', added: false })
    return { action: 'deny' }
  }
  // the question named what the store page sent; the package itself is downloaded now into a staging folder the
  // launch never loads from, and its own manifest is compared with what was shown
  const pkg = await storePackage(details.id, extensionsDir, installed(details.id))
  if ('why' in pkg) {
    record({ how: 'asked', added: false, why: `the package could not be read: ${pkg.why}` })
    return { action: 'deny' }
  }
  // from here on the staged folder never outlives this install, whatever happens (a question that throws included):
  // placeStaged moves the package out and drops the folder, every other way out drops it here (dropStaged does
  // nothing for a folder already dropped)
  try {
    /** approved: a staged package moves into the profile's extensions folder and loads (an installed copy loads as it is) */
    const approve = async (q: Parameters<typeof record>[0]): Promise<{ action: 'allow' | 'deny' }> => {
      if (!pkg.staged) {
        try {
          // (then the store library finds it loaded)
          if (!ses.extensions.getExtension(details.id)) await loadForPerson(ses, pkg.dir)
        } catch (err) {
          record({ ...q, added: false, why: `the package could not be loaded: ${cleanText((err as Error)?.message, 200)}` })
          return { action: 'deny' }
        }
        record(q)
        return { action: 'allow' }
      }
      const placed = await placeStaged(pkg, extensionsDir, details.id)
      if ('why' in placed) {
        record({ ...q, added: false, why: `the package could not be installed: ${placed.why}` })
        return { action: 'deny' }
      }
      try {
        // loaded here, from the folder that was compared, so the store library (which loads the newest copy of the id
        // it finds) has nothing left to choose
        await loadForPerson(ses, placed.dir)
      } catch (err) {
        await fs.promises.rm(placed.dir, { recursive: true, force: true }).catch(() => undefined)
        record({ ...q, added: false, why: `the package could not be loaded: ${cleanText((err as Error)?.message, 200)}` })
        return { action: 'deny' }
      }
      record(q)
      return { action: 'allow' }
    }
    const differs = packageDiffers(details.manifest, name, pkg)
    // awaited here: the finally below drops the staging folder, which must not go while the package moves out of it
    if (!differs.length) return await approve({ how: 'asked', added: true })
    record({ how: 'asked', added: true })
    // the package asks for more than the question showed: the question again, with the package's own name and sites
    const realName = cleanText(pkg.names[0], 80) || details.id
    const realSites = manifestSites(pkg.manifest)
    // the store tab's window closed during the download: no second question, the install is refused (Cancel)
    if (!win || win.isDestroyed()) {
      record({ how: 'refused', added: false, name: realName, sites: realSites, differs, why: 'the window closed before the second question' })
      return { action: 'deny' }
    }
    const again = await ask(
      `"${realName}" is not what the store page showed. Add it anyway?`,
      `The downloaded package differs from what the store page showed: ${differs.join('; ')}. ${reads(realSites, manifestSitePatterns(pkg.manifest).length)} You can remove it any time in Extensions.`
    )
    const changed = again ? changedSince() : ''
    const keep = again && !changed
    const q = { how: 'asked again' as const, added: keep, name: realName, sites: realSites, differs, ...(changed ? { why: `the store page changed during the question: ${changed}` } : {}) }
    if (keep) return await approve(q)
    record(q)
    // declined: the staged files go (an installed copy of the same extension is left alone)
    return { action: 'deny' }
  } finally {
    if (pkg.staged) await dropStaged(pkg.staged)
  }
}

/** a store extension id: exactly 32 letters a to p */
const STORE_EXTENSION_ID = /^[a-p]{32}$/
/** a package version as Chrome reads one: one to four dot-separated numbers */
const PACKAGE_VERSION = /^\d{1,9}(\.\d{1,9}){0,3}$/

/**
 * a store package on disk: its manifest, the names it gives itself (every locale), where it is, and for one downloaded
 * for this question the staging folder swyr made for it (null: an installed copy, already in the extensions folder)
 */
interface StorePackage {
  manifest: Record<string, unknown>
  names: string[]
  dir: string
  staged: string | null
}

/** test runs: the store packages swyr downloaded for an install question (their folders), in order */
export const storePackageTest = { downloaded: [] as string[] }

/** the names a manifest gives its extension: its name, or each locale's message for a __MSG_x__ name */
function packageNames(dir: string, manifest: Record<string, unknown>): string[] {
  const raw = typeof manifest.name === 'string' ? manifest.name : ''
  const msg = /^__MSG_(\w+)__$/.exec(raw)?.[1]?.toLowerCase()
  if (!msg) return [raw]
  const names: string[] = []
  const locales = path.join(dir, '_locales')
  const order = [typeof manifest.default_locale === 'string' ? manifest.default_locale : '', ...(fs.existsSync(locales) ? fs.readdirSync(locales) : [])]
  for (const loc of [...new Set(order.filter(Boolean))]) {
    try {
      const messages = JSON.parse(fs.readFileSync(path.join(locales, path.basename(loc), 'messages.json'), 'utf8')) as Record<string, { message?: unknown }>
      for (const [k, v] of Object.entries(messages)) if (k.toLowerCase() === msg && typeof v?.message === 'string') names.push(v.message)
    } catch {
      /* a locale without messages */
    }
  }
  return names.length ? names : [raw]
}

/** whether version a is newer than version b, number by number */
function newerVersion(a: unknown, b: unknown): boolean {
  const parts = (v: unknown): number[] => String(v ?? '').split('.').map((x) => Number(x) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

/** the store package of `id` already in `extensionsDir` with the highest version by newerVersion, or null */
function existingPackage(id: string, extensionsDir: string): StorePackage | null {
  if (!STORE_EXTENSION_ID.test(id)) return null
  const root = path.join(extensionsDir, id)
  let best: StorePackage | null = null
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const dir = path.join(root, e.name)
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>
        if (!manifest.key) continue
        if (!best || newerVersion(manifest.version, best.manifest.version)) best = { manifest, names: packageNames(dir, manifest), dir, staged: null }
      } catch {
        /* not a package */
      }
    }
  } catch {
    return null
  }
  return best
}

// ----- staging: a package downloaded for an install question waits outside the extensions folder (the launch loads
// every store package in that folder), in a folder of its own that swyr made and recorded; it moves in only once the
// person approved it. clearStaging runs at launch for what an interrupted install left there.

/** where a profile's packages wait for approval: <user data>/extension-staging/<profile id> (beside extensions/<id>) */
export function stagingRoot(extensionsDir: string): string {
  const dir = path.resolve(extensionsDir)
  return path.join(path.dirname(path.dirname(dir)), 'extension-staging', path.basename(dir))
}

const STAGING_RECORD = 'pending.json'
/** the form of the names newStaging makes (a UUID); readStagingRecord and clearStaging skip other names */
const STAGING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function readStagingRecord(root: string): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, STAGING_RECORD), 'utf8')) as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && STAGING_NAME.test(x)) : []
  } catch {
    return []
  }
}

function writeStagingRecord(root: string, names: string[]): void {
  fs.writeFileSync(path.join(root, STAGING_RECORD), JSON.stringify(names))
}

/**
 * a path to the folder at `dir` that goes on naming that folder when something else takes its place: macOS finds
 * /.vol/<device>/<inode> by number. null when `dir` is not a folder (a link is not one); `dir` itself on a disk
 * without such paths
 */
function heldFolder(dir: string): string | null {
  try {
    const st = fs.lstatSync(dir, { bigint: true })
    if (!st.isDirectory()) return null
    const held = `/.vol/${st.dev}/${st.ino}`
    try {
      if (fs.lstatSync(held, { bigint: true }).ino === st.ino) return held
    } catch {
      /* no such paths here */
    }
    return dir
  } catch {
    return null
  }
}

/** the staging folder `root`, held (heldFolder); null when it or the folder it is in is missing or a link */
function heldStaging(root: string): string | null {
  const parent = heldFolder(path.dirname(root))
  return parent && heldFolder(path.join(parent, path.basename(root)))
}

/** a new, recorded staging folder (recorded before anything is written into it); throws when a link is in the way */
function newStaging(extensionsDir: string): string {
  const root = stagingRoot(extensionsDir)
  fs.mkdirSync(path.dirname(root), { recursive: true })
  const parent = heldFolder(path.dirname(root))
  if (parent) fs.mkdirSync(path.join(parent, path.basename(root)), { recursive: true })
  const held = heldStaging(root)
  if (!held) throw new Error('the staging folder is not a folder of its own')
  const name = crypto.randomUUID()
  writeStagingRecord(held, [...readStagingRecord(held), name])
  fs.mkdirSync(path.join(held, name))
  return path.join(root, name)
}

/** remove one staging folder swyr made, and its record (only a recorded name directly inside the staging root) */
async function dropStaged(dir: string): Promise<void> {
  const root = heldStaging(path.dirname(dir))
  const name = path.basename(dir)
  if (!root || !STAGING_NAME.test(name) || !readStagingRecord(root).includes(name)) return
  await fs.promises.rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined)
  try {
    writeStagingRecord(
      root,
      readStagingRecord(root).filter((x) => x !== name)
    )
  } catch {
    /* the folder went meanwhile */
  }
}

/**
 * at launch, before the profile's extensions load: removes from the profile's staging folder what the record names,
 * the folders there with a name of the form STAGING_NAME (the record can be cut off), and the record itself
 * (pending.json); nothing when the staging folder or the one that holds it is a link. Returns the paths of the folders
 * it tried to remove.
 */
export function clearStaging(extensionsDir: string): string[] {
  // a link in place of the staging folder or the one that holds it: nothing is removed
  const root = heldStaging(stagingRoot(extensionsDir))
  if (!root) return []
  const names = readStagingRecord(root)
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && STAGING_NAME.test(e.name) && !names.includes(e.name)) names.push(e.name)
  } catch {
    /* no staging folder */
  }
  for (const name of names) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true })
    } catch {
      /* already gone */
    }
  }
  if (names.length || fs.existsSync(path.join(root, STAGING_RECORD))) {
    try {
      fs.rmSync(path.join(root, STAGING_RECORD), { force: true })
    } catch {
      /* nothing recorded */
    }
  }
  return names.map((n) => path.join(stagingRoot(extensionsDir), n))
}

/**
 * the store package an install will load: the copy of an installed extension (turned off, say) as it is on disk; for
 * anything else a fresh download, unpacked into a staging folder (never a copy left on disk by an earlier install that
 * is not installed now: that is not trusted, and it is left where it is)
 */
async function storePackage(id: string, extensionsDir: string, isInstalled: boolean): Promise<StorePackage | { why: string }> {
  if (isInstalled) {
    const existing = existingPackage(id, extensionsDir)
    if (existing) return existing
  }
  let staged: string | null = null
  try {
    staged = newStaging(extensionsDir)
    const dir = path.resolve(await downloadExtension(id, staged))
    if (process.env.SWYR_TEST === '1') storePackageTest.downloaded.push(dir)
    // the library names the folder after the package's id and version: it must be <staging>/<id>/<something>
    if (path.dirname(path.dirname(dir)) !== path.resolve(staged) || path.basename(path.dirname(dir)) !== id) throw new Error('the package unpacked somewhere unexpected')
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>
    return { manifest, names: packageNames(dir, manifest), dir, staged }
  } catch (err) {
    if (staged) await dropStaged(staged)
    return { why: cleanText((err as Error)?.message, 200) || 'error' }
  }
}

/**
 * move an approved staged package into <extensions>/<id>/<version>_<n>: a folder name no other copy uses (a copy left
 * there earlier stays as it is), then the staging folder goes
 */
async function placeStaged(pkg: StorePackage, extensionsDir: string, id: string): Promise<{ dir: string } | { why: string }> {
  const staged = pkg.staged as string
  try {
    const version = typeof pkg.manifest.version === 'string' ? pkg.manifest.version : ''
    if (!PACKAGE_VERSION.test(version)) throw new Error('the package has no valid version')
    const root = path.join(extensionsDir, id)
    await fs.promises.mkdir(root, { recursive: true })
    let n = 0
    while (fs.existsSync(path.join(root, `${version}_${n}`))) n++
    const dir = path.join(root, `${version}_${n}`)
    await fs.promises.rename(pkg.dir, dir)
    return { dir }
  } catch (err) {
    return { why: cleanText((err as Error)?.message, 200) || 'error' }
  } finally {
    await dropStaged(staged)
  }
}

/** API permissions a manifest asks for (host patterns are sites: manifestSites) */
function apiPermissions(manifest: unknown): string[] {
  const p = (manifest as { permissions?: unknown } | null)?.permissions
  return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string' && x !== '<all_urls>' && !x.includes('://')) : []
}

/**
 * what the package adds to what the question showed: another name, a permission or a site the store page's manifest
 * did not list. Empty when the package is what was shown.
 */
function packageDiffers(shownManifest: unknown, shownName: string, pkg: { manifest: unknown; names: string[] }): string[] {
  const out: string[] = []
  const shownRaw = cleanText((shownManifest as { name?: unknown } | null)?.name, 80)
  if (!pkg.names.some((n) => cleanText(n, 80) === shownName || (shownRaw && cleanText(n, 80) === shownRaw))) out.push(`its name is "${cleanText(pkg.names[0], 80)}"`)
  const perms = new Set(apiPermissions(shownManifest))
  const morePerms = apiPermissions(pkg.manifest).filter((x) => !perms.has(x))
  if (morePerms.length) out.push(`it also asks for ${morePerms.map((x) => cleanText(x, 60)).join(', ')}`)
  // every pattern on both sides, not only the ones a question lists
  const shownSites = manifestSitePatterns(shownManifest)
  const moreSites = shownSites[0] === 'all sites' ? [] : manifestSitePatterns(pkg.manifest).filter((x) => !shownSites.includes(x))
  if (moreSites.length) {
    const named = moreSites.slice(0, SITES_SHOWN).map((x) => cleanText(x, 120))
    out.push(`it can also read ${named.join(', ')}${moreSites.length > named.length ? ` and ${moreSites.length - named.length} more` : ''}`)
  }
  return out
}

export interface ExtensionsHost {
  test: boolean
  extensionsDir(profileId: string): string
  settings(): ExtensionSetting[]
  saveSettings(list: ExtensionSetting[]): void
  /**
   * open a tab for an extension of the profile of ses (chrome.tabs.create), in the window the call named when that
   * window shows the profile; returns its contents and window
   */
  createTab(url: string | undefined, active: boolean, ses: Session, windowId?: number): Promise<[WebContents, BaseWindow]>
  selectTab(wc: WebContents): void
  closeTab(wc: WebContents): void
  createWindow(url: string | undefined, ses: Session): Promise<BaseWindow>
  /** open a private window (chrome.windows.create with incognito); nothing about it is handed back */
  createPrivateWindow(url: string | undefined, ses: Session): Promise<void>
  /** close a window for an extension, its pages asked first; false when it stays open */
  closeWindow(win: BaseWindow): Promise<boolean>
  changed(): void
  /** windows and tabs for the extension API layer (side panel, debugger, tab groups...) */
  api: ExtensionApiHost
}

interface Anchor {
  x: number
  y: number
  width: number
  height: number
}

interface PopupLike {
  browserWindow?: Electron.BrowserWindow
  extensionId: string
  setSize(size: { width: number; height: number }): void
  updatePosition(): void
  show(): void
  isDestroyed(): boolean
  destroy(): void
  hidden: boolean
}

/** where a popup opened by a keyboard command (_execute_action) hangs: the toolbar's first button slot */
const COMMAND_ANCHOR: Anchor = { x: 12, y: 84, width: 28, height: 28 }

/** Chrome's action popup limits */
const POPUP_MIN = 25
const POPUP_MAX = { width: 800, height: 600 }

/** the swyr preload for extension service workers and pages (built next to the other preloads) */
const EXTENSION_PRELOAD = path.join(__dirname, '../preload/extension.js')
/**
 * the preload that defines the chrome.* namespaces the library lacks (sidePanel, debugger, tabGroups...): registered
 * once before the library is created (its preload freezes the chrome object) and once after it, to fix library
 * functions
 */
const EXTENSION_APIS_PRELOAD = path.join(__dirname, '../preload/extensionApis.js')

interface BrowserActionInternals {
  activateClick(details: { eventType: string; extensionId: string; tabId: number; anchorRect: Anchor; alignment?: string }): void
  getState(): { actions: { id: string; title?: string; popup?: string }[] }
}

type Manifest = {
  name?: string
  version?: string
  description?: string
  default_locale?: string
  icons?: Record<string, string>
  action?: { default_title?: string; default_icon?: string | Record<string, string>; default_popup?: string }
  browser_action?: { default_title?: string; default_icon?: string | Record<string, string>; default_popup?: string }
}

function localize(ext: { path: string }, manifest: Manifest, value: string | undefined, uses: (file: string) => void): string | undefined {
  const m = value ? /^__MSG_(\w+)__$/.exec(value) : null
  if (!m) return value
  for (const locale of [manifest.default_locale, 'en', 'en_US'].filter(Boolean) as string[]) {
    try {
      const file = path.join(ext.path, '_locales', locale, 'messages.json')
      uses(file)
      const messages = JSON.parse(fs.readFileSync(file, 'utf8'))
      const key = Object.keys(messages).find((k) => k.toLowerCase() === m[1].toLowerCase())
      if (key && typeof messages[key]?.message === 'string') return messages[key].message
    } catch {
      /* try the next locale */
    }
  }
  return value
}

function iconDataUrl(dir: string, manifest: Manifest, uses: (file: string) => void): string | undefined {
  const action = manifest.action ?? manifest.browser_action
  const pick = (icons: string | Record<string, string> | undefined): string | undefined => {
    if (!icons) return undefined
    if (typeof icons === 'string') return icons
    const sizes = Object.keys(icons)
      .map(Number)
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => Math.abs(a - 32) - Math.abs(b - 32))
    return sizes.length ? icons[String(sizes[0])] : undefined
  }
  const rel = pick(action?.default_icon) ?? pick(manifest.icons)
  if (!rel) return undefined
  try {
    const file = path.resolve(dir, rel.replace(/^\//, ''))
    if (!file.startsWith(path.resolve(dir))) return undefined
    uses(file)
    const img = nativeImage.createFromPath(file)
    if (img.isEmpty()) return undefined
    return img.resize({ width: 32, height: 32, quality: 'best' }).toDataURL()
  } catch {
    return undefined
  }
}

/** what the lists and labels show of an extension's files: its texts in its language, its icon */
interface Described {
  manifest: Manifest | undefined
  name?: string
  description?: string
  actionTitle?: string
  iconDataUrl?: string
}

function describe(dir: string, manifest: Manifest | undefined, name: string | undefined, uses: (file: string) => void): Described {
  if (!manifest) return { manifest }
  const at = { path: dir }
  return {
    manifest,
    name: localize(at, manifest, name, uses),
    description: localize(at, manifest, manifest.description, uses),
    actionTitle: localize(at, manifest, (manifest.action ?? manifest.browser_action)?.default_title, uses),
    iconDataUrl: iconDataUrl(dir, manifest, uses)
  }
}

/** the options page of an extension (options_ui, else options_page), as a chrome-extension:// address */
function optionsPage(ext: Electron.Extension): string | null {
  const m = (ext.manifest ?? {}) as { options_ui?: { page?: unknown }; options_page?: unknown }
  const page = typeof m.options_ui?.page === 'string' ? m.options_ui.page : typeof m.options_page === 'string' ? m.options_page : ''
  const clean = page.replace(/^\/+/, '')
  if (!clean || clean.includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return null
  return `chrome-extension://${ext.id}/${clean}`
}

/** what a manifest asks for: API permissions, site access and the sites its content scripts run on */
function asksFor(manifest: unknown): string[] {
  const m = (manifest && typeof manifest === 'object' ? manifest : {}) as Record<string, unknown>
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const scripts = Array.isArray(m.content_scripts) ? m.content_scripts.flatMap((c) => strings((c as { matches?: unknown } | null)?.matches)) : []
  return [...new Set([...strings(m.permissions), ...strings(m.host_permissions), ...scripts])]
}

function readManifest(dir: string): Manifest | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest
  } catch {
    return undefined
  }
}

/**
 * what the rule says of one extension of the store library: load a folder, leave it as saved (off), or hold it. path (when
 * it stays): the folder its record names, as it is called now
 */
type Start = { load: string } | { stay: true; path: string | undefined } | { hold: string[]; path: string | undefined; known: boolean }

/** whether a folder is one extension's own in a profile's store library (root), with a manifest of that id */
function isLibraryFolderOf(root: string, id: string, dir: string): boolean {
  const home = path.dirname(realFolder(dir))
  return path.basename(home).toLowerCase() === id && sameFolder(path.dirname(home), root) && keyIdOf(dir) === id
}

/**
 * the folder a record names, by its place in the library (extensions/<profile>/<id>/<folder>): one saved while the data
 * folder was somewhere else, or had another name, names the folder of that place in this library
 */
function namedFolder(root: string, id: string, dir: string): string {
  if (isLibraryFolderOf(root, id, dir)) return dir
  const [library, profile, extension, folder] = dir.split(/[\\/]/).slice(-4)
  return library === path.basename(path.dirname(root)) && profile === path.basename(root) && extension === id && folder ? path.join(root, id, folder) : dir
}

/**
 * THE RULE for the store library (initLoads asks it for every folder the library finds and every saved store extension as
 * a profile starts; onLoaded asks it again for a folder that was loaded without the person asking for it): it says to load an
 * extension only if the profile has one record for its id that says source 'store', enabled, and has no needsApproval, and
 * the folder the record names (namedFolder) is there, in the id's own folder of the library, with a manifest of that id.
 * The folder to load is the one it names; with none named, the one found.
 * A newer copy found beside it is an update that was cut off: one that asks for nothing more is finished (the record names
 * it from then on), one that asks for more is held, with what it adds.
 * An extension that is off, or held, stays so. Anything else (no record, a record repaired as the state was loaded, a
 * folder that is gone or somewhere else) is not known to be approved, and is held.
 * rows: the profile's records for the id. root: the profile's store library. found: the newest copy in it, if any. known:
 * what is held is an update of a copy that was approved.
 */
function startOf(rows: ExtensionSetting[], root: string, id: string, found: string | undefined): Start {
  const [row] = rows
  // (of several records: every name one of them has, whatever their order)
  const pending = rows.some((x) => x.needsApproval) ? [...new Set(rows.flatMap((x) => x.needsApproval ?? []))].sort() : undefined
  const named = row?.path === undefined ? undefined : namedFolder(root, id, row.path)
  if (rows.length !== 1 || row.source !== 'store' || (named !== undefined && !isLibraryFolderOf(root, id, named))) return { hold: unreadApproval(pending), path: found, known: false }
  if (row.needsApproval) {
    if (!row.enabled && row.needsApproval.length && named) return { stay: true, path: named }
    return { hold: row.needsApproval.length ? row.needsApproval : unreadApproval(), path: named ?? found, known: false }
  }
  if (!row.enabled) return { stay: true, path: named }
  if (!named) return found ? { load: found } : { stay: true, path: undefined }
  if (!found || sameFolder(found, named) || !isLibraryFolderOf(root, id, found)) return { load: named }
  const was = readManifest(named)
  const next = readManifest(found)
  if (!newerVersion(next?.version, was?.version)) return { load: named }
  const asked = asksFor(was)
  const added = asksFor(next).filter((a) => !asked.includes(a))
  return added.length ? { hold: added, path: found, known: true } : { load: found }
}

/** the folders of extensions being loaded because the person asked for it, by session */
const personLoads = new WeakMap<Session, string[]>()

/**
 * load an extension because the person asked for it now (an install they said Add to, turning one on, Load Unpacked):
 * it is on from here, whatever its record said (onLoaded). The engine is given the path that the check for the
 * store library resolves (realFolder): with each '.' and '..' taken out as text, and with its links as they are (the id of
 * an extension with no key comes from this path)
 */
async function loadForPerson(ses: Session, dir: string, opts?: Electron.LoadExtensionOptions): Promise<Electron.Extension> {
  const folder = path.resolve(dir)
  const all = personLoads.get(ses) ?? []
  personLoads.set(ses, all)
  all.push(folder)
  try {
    return await ses.extensions.loadExtension(folder, opts)
  } finally {
    all.splice(all.indexOf(folder), 1)
  }
}

const isPersonLoad = (ses: Session, dir: string): boolean => personLoads.get(ses)?.some((x) => sameFolder(x, dir)) === true

/**
 * the folder the system resolves a path to, for comparing folders (.native asks the system; the plain realpathSync reads
 * a '..' in what a link leads to as text). A '.' or '..' in the path given is taken out first, as text. Of a path that
 * does not resolve, for whatever reason: the nearest folder above it that does, resolved, and the rest as text. The
 * engine does not resolve links for an extension's id: with no key in the manifest, the id follows from the path it is
 * given
 */
function realFolder(dir: string): string {
  const at = path.resolve(dir)
  try {
    return fs.realpathSync.native(at)
  } catch {
    return path.dirname(at) === at ? at : path.join(realFolder(path.dirname(at)), path.basename(at))
  }
}

/** whether two paths are one folder on the disk (links and letter case do not matter) */
function sameFolder(a: string, b: string): boolean {
  const onDisk = (p: string): string | undefined => {
    try {
      const { dev, ino } = fs.statSync(p, { bigint: true })
      return `${dev}:${ino}`
    } catch {
      return undefined
    }
  }
  return (onDisk(a) ?? path.resolve(a)) === (onDisk(b) ?? path.resolve(b))
}

/** whether a path is the folder root or lies in it, by its name or by the folder it leads to */
function liesIn(root: string, dir: string): boolean {
  return [path.resolve(dir), realFolder(dir)].some((start) => {
    for (let at = start; ; at = path.dirname(at)) {
      if (sameFolder(at, root)) return true
      if (path.dirname(at) === at) return false
    }
  })
}

/** the id a folder's manifest names with its key */
const keyIdOf = (dir: string): string | undefined => extensionIdFromKey((readManifest(dir) as { key?: unknown } | undefined)?.key)

/** the id the engine gives an extension that names its key in the manifest (every store package does) */
function extensionIdFromKey(key: unknown): string | undefined {
  if (typeof key !== 'string' || !key.trim()) return undefined
  const der = Buffer.from(key, 'base64')
  if (!der.length) return undefined
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}

function hasServiceWorker(ext: Electron.Extension | undefined): boolean {
  const m = (ext?.manifest ?? {}) as { manifest_version?: number; background?: { service_worker?: unknown } }
  return m.manifest_version === 3 && typeof m.background?.service_worker === 'string'
}

/** the versions of an extension's service worker running now, oldest first */
function workerVersions(ses: Session, id: string): number[] {
  const all = ses.serviceWorkers.getAllRunning()
  return Object.keys(all)
    .map(Number)
    .filter((v) => String(all[v]?.scope ?? '').startsWith(`chrome-extension://${id}/`))
    .sort((a, b) => a - b)
}

/** resolves once the extension's worker registration is done or a worker newer than `after` runs, or after ms */
function workerSettled(ses: Session, id: string, after: number, ms: number): Promise<void> {
  const sw = ses.serviceWorkers
  const scope = `chrome-extension://${id}/`
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      sw.off('registration-completed', onRegistered)
      sw.off('running-status-changed', onRunning)
      resolve()
    }
    const onRegistered = (_e: Electron.Event, d: { scope: string }): void => {
      if (String(d?.scope ?? '').startsWith(scope)) done()
    }
    const onRunning = (d: { versionId: number; runningStatus: string }): void => {
      if (d.runningStatus !== 'running' || !(d.versionId > after)) return
      try {
        if (String(sw.getInfoFromVersionID(d.versionId)?.scope ?? '').startsWith(scope)) done()
      } catch {
        /* gone already */
      }
    }
    const timer = setTimeout(done, ms)
    sw.on('registration-completed', onRegistered)
    sw.on('running-status-changed', onRunning)
  })
}

/** the hidden views stopWorkerVersions is using: a view nothing refers to may be collected, and its page goes with it */
const stoppingViews = new Set<WebContentsView>()

/**
 * stops the given service worker versions, as the engine stops an idle one (its DevTools protocol, from a hidden
 * contents of the same session that loads nothing)
 */
async function stopWorkerVersions(ses: Session, versions: number[]): Promise<void> {
  if (!versions.length) return
  const view = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } })
  const wc = view.webContents
  stoppingViews.add(view)
  try {
    wc.setAudioMuted(true)
    wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('ServiceWorker.enable')
    for (const v of versions) await wc.debugger.sendCommand('ServiceWorker.stopWorker', { versionId: String(v) }).catch(() => undefined)
  } catch {
    /* nothing to stop with */
  } finally {
    try {
      if (wc.debugger.isAttached()) wc.debugger.detach()
    } catch {
      /* already detached */
    }
    stoppingViews.delete(view)
    if (!wc.isDestroyed()) wc.close()
  }
}

/** how long a load of an extension waits for the one before it to register its worker */
const WORKER_SETTLE_MS = 4000
/** how long a worker may take to stop by itself after its extension is turned off or removed */
const WORKER_STOP_MS = 1500
/** how long unloading a deleted profile's extensions waits for a worker told to stop, and then for their pages, to be gone */
const EXTENSION_GONE_MS = 1000
/** how long clearing a deleted profile's data waits for its extensions to be unloaded */
const PROFILE_END_MS = 5000

/**
 * One service worker per extension. Loading an extension that is loaded already replaces it, and the engine's
 * loadExtension returns before the new worker's registration is done: a second load of the same extension in that
 * window (the package the store library loads at launch loaded again at once, an update, two loads back to back) left
 * the first registration's worker running next to the new one, untracked, and every API call it made failed with "No
 * SW". A load of an extension (by its key's id, or by folder) now waits until the load before it has registered its
 * worker (WORKER_SETTLE_MS at most), and once a load has settled any older version of its worker still running is
 * stopped. Loads of different extensions never wait for each other. Installed once per session, before anything loads.
 * ended: the session's profile was deleted, and nothing loads there.
 */
function guardLoads(ses: Session, ended: () => boolean): void {
  const exts = ses.extensions
  const load = exts.loadExtension.bind(exts)
  /** the settling of the last load, by extension id and by folder */
  const busy = new Map<string, Promise<void>>()
  exts.loadExtension = function (this: Electron.Extensions, dir: string, opts?: Electron.LoadExtensionOptions): Promise<Electron.Extension> {
    const folder = realFolder(dir)
    const known =
      keyIdOf(folder) ?? exts.getAllExtensions().find((e) => realFolder(e.path) === folder)?.id
    const before = [busy.get(folder), known ? busy.get(known) : undefined].filter((x): x is Promise<void> => Boolean(x))
    let after = -1
    const loaded = Promise.all(before).then(() => {
      if (ended()) throw new Error('The profile was deleted.')
      after = Math.max(-1, ...(known ? workerVersions(ses, known) : []))
      return load(dir, opts)
    })
    const settled = loaded.then(
      async (ext) => {
        if (!ext?.id || !hasServiceWorker(ext)) return
        busy.set(ext.id, settled)
        await workerSettled(ses, ext.id, after, WORKER_SETTLE_MS)
        const versions = workerVersions(ses, ext.id)
        await stopWorkerVersions(ses, versions.slice(0, -1))
      },
      () => undefined
    )
    busy.set(folder, settled)
    if (known) busy.set(known, settled)
    void settled.then(() => {
      for (const [k, v] of busy) if (v === settled) busy.delete(k)
    })
    return loaded
  } as typeof exts.loadExtension
}

/** a store extension an update check brought to a newer version, or holds for approval (what it adds) */
interface ExtensionUpdate {
  id: string
  profileId: string
  from: string
  to: string
  needsApproval?: string[]
}

export class Extensions {
  /** profile sessions loading the extensions they start with */
  private readonly starting = new WeakSet<Session>()
  private readonly bySession = new Map<Session, { profile: Profile; ece: ElectronChromeExtensions; ready: Promise<void> }>()
  /**
   * every state push lists the extensions, and every side panel layout labels one: what the engine and the files say
   * is kept. Per session, its loaded extensions and their descriptions, until one loads or unloads there (an install,
   * an update, a reload, a turn off or on); the ones turned off by folder, until then or until their files change.
   */
  private readonly loaded = new WeakMap<Session, { all: Electron.Extension[]; described: FileCache<Described> }>()
  private readonly turnedOff = new FileCache<Described>()
  /** the sessions of deleted profiles, until the profile is back (attach): settled once their extensions are unloaded */
  private readonly ended = new Map<Session, Promise<void>>()
  /** true while swyr itself reports a selection, so the host callback does not echo it back */
  private selecting = false

  /** a popup made now is one the person opened (openPopup), not one an extension asked for */
  private personOpens = false
  /** told of each tab that comes to the front of its window: the open popups an extension opened itself (showQuietly) */
  private readonly quietPopups = new Set<(wc: WebContents) => void>()
  /** the tab of each session swyr last reported as focused */
  private readonly lastSelected = new WeakMap<Session, WeakRef<WebContents>>()

  /** tabs swyr is letting go of itself (tabRemoved): not a chrome.tabs.remove request */
  private readonly releasing = new WeakSet<WebContents>()

  readonly apis: ExtensionApis

  constructor(private readonly host: ExtensionsHost) {
    this.apis = new ExtensionApis(host.api)
    setExtensionApis(this.apis)
    usePrivateWindows((url, ses) => host.createPrivateWindow(url, ses))
    // _execute_action: the same as a click on the extension's toolbar button
    this.apis.clickAction = (tab, id) => this.openPopup(tab, id, COMMAND_ANCHOR)
    // keys no swyr binding uses go to the extension keyboard commands (manifest "commands")
    setExtensionKeys((input, w) => this.apis.handleKey(input, w as unknown as ApiWindow))
  }

  /** session hook: called for every profile session, and again for that of a deleted profile an import put back */
  attach(ses: Session, profile: Profile): void {
    this.apis.misc.allowSignIns(ses)
    const known = this.bySession.get(ses)
    if (known) {
      const ending = this.ended.get(ses)
      if (!ending) return
      // everything here is set up already; the extensions, unloaded with the deleted profile, load as at launch
      this.ended.delete(ses)
      known.profile = profile
      known.ready = ending.then(() => this.init(ses, profile, true))
      return
    }
    const host = this.host
    try {
      ses.registerPreloadScript({ id: 'swyr-extension-apis-worker', type: 'service-worker', filePath: EXTENSION_APIS_PRELOAD })
      ses.registerPreloadScript({ id: 'swyr-extension-apis-page', type: 'frame', filePath: EXTENSION_APIS_PRELOAD })
    } catch (err) {
      console.warn('[swyr] extension API preload failed', (err as Error).message)
    }
    // each extension API module the library sets up watches unloads once per session: more than Node's default of 10,
    // never growing (bug 232)
    ses.extensions.setMaxListeners(Math.max(ses.extensions.getMaxListeners(), 40))
    const ece = new ElectronChromeExtensions({
      session: ses,
      // swyrWindowId: the window the call itself named, checked by the tabs.create gate (libraryGates.ts); the library's
      // own windowId is filled in when the call named none
      createTab: async (details) => host.createTab(details.url, details.active !== false, ses, (details as { swyrWindowId?: number }).swyrWindowId),
      selectTab: (wc) => {
        // ignore the echo of our own tabSelected call
        if (this.selecting) return
        // in a window the person is not in, without focusing the page: that can bring the window to the front
        const w = host.api.windowOfTab(wc)
        if (w && !personIn(w.win, host.test)) host.api.activateTab(wc)
        else host.selectTab(wc)
      },
      // the library calls this for chrome.tabs.remove and also whenever swyr itself stops tracking a tab; only the
      // first is a request to close it (closing a window used to archive every tab that window had loaded)
      removeTab: (wc) => {
        if (!this.releasing.has(wc)) host.closeTab(wc)
      },
      createWindow: async (details) => host.createWindow(Array.isArray(details.url) ? details.url[0] : details.url, ses),
      // chrome.windows.remove: closed the way Close Window closes it, its pages asked first (without this the library
      // destroys the window with what was typed in its pages). The library has dropped it from its list by now: it is
      // put back until the window is gone.
      removeWindow: async (win) => {
        const closing = host.closeWindow(win)
        if (!win.isDestroyed()) (ece as unknown as { ctx: { store: { windows: Set<BaseWindow> } } }).ctx.store.windows.add(win)
        // (the library then tells no extension that the window is gone)
        if (!(await closing)) throw new Error('The window was not closed: a page in it asked to stay.')
      },
      assignTabDetails: (details, tab) => this.apis.assignTabDetails(details as unknown as Record<string, unknown>, tab)
    })
    this.apis.install(ece)
    ece.on('browser-action-popup-created', (popup: PopupLike) => this.popupCreated(popup))
    const ctx = (ece as unknown as { ctx: { router: Parameters<typeof installNativeMessaging>[0] } }).ctx
    installNativeMessaging(ctx.router)
    try {
      ses.registerPreloadScript({ id: 'swyr-extension-preload', type: 'service-worker', filePath: EXTENSION_PRELOAD })
      ses.registerPreloadScript({ id: 'swyr-extension-page-preload', type: 'frame', filePath: EXTENSION_PRELOAD })
      // the second run of the API preload, after the library's (see src/preload/extensionApis.ts)
      ses.registerPreloadScript({ id: 'swyr-extension-apis-worker-late', type: 'service-worker', filePath: EXTENSION_APIS_PRELOAD })
      ses.registerPreloadScript({ id: 'swyr-extension-apis-page-late', type: 'frame', filePath: EXTENSION_APIS_PRELOAD })
    } catch (err) {
      console.warn('[swyr] extension preload failed', (err as Error).message)
    }
    const exts = ses.extensions
    exts.on('extension-loaded', (_e, ext) => this.onLoaded(ses, profile, ext))
    exts.on('extension-unloaded', () => {
      this.forgetLists(ses)
      host.changed()
    })
    guardLoads(ses, () => this.ended.has(ses))
    const ready = this.init(ses, profile)
    this.bySession.set(ses, { profile, ece, ready })
  }

  /**
   * Showing a popup gives it the keyboard and can bring its window to the front. So when its page is ready: in a window
   * the person is not in (any more) it is closed instead, and one the extension opened itself (action.openPopup) comes
   * up without the keyboard. Until the person clicks in it, that one gets no blur: a press in the page that was in
   * front when it came up, another tab coming to the front of its window, or going straight from its window to another
   * window of swyr, closes it.
   */
  private showQuietly(popup: PopupLike, win: Electron.BrowserWindow): void {
    const parent = (popup as PopupLike & { parent?: BaseWindow }).parent
    if (!parent) return
    const byPerson = this.personOpens
    const show = popup.show.bind(popup)
    const close = (): void => void setImmediate(() => popup.destroy())
    popup.show = () => {
      if (popup.isDestroyed() || win.isDestroyed()) return
      if (!personIn(parent, this.host.test)) return close()
      if (byPerson) return show()
      popup.hidden = false
      win.showInactive()
      const page = this.host.api.windowById(parent.id)?.activeContents()
      const onMouse = (_e: unknown, mouse: { type: string }): void => {
        if (mouse.type === 'mouseDown') close()
      }
      const onBlur = (): void => {
        setImmediate(() => {
          if (!win.isDestroyed() && !win.isFocused() && BaseWindow.getAllWindows().some((w) => w !== parent && w.isFocused())) popup.destroy()
        })
      }
      const onTab = (wc: WebContents): void => {
        if (wc !== page && this.host.api.windowOfTab(wc)?.id === parent.id) close()
      }
      this.quietPopups.add(onTab)
      page?.on('before-mouse-event', onMouse)
      parent.on('blur', onBlur)
      win.once('closed', () => {
        this.quietPopups.delete(onTab)
        if (page && !page.isDestroyed()) page.off('before-mouse-event', onMouse)
        if (!parent.isDestroyed()) parent.off('blur', onBlur)
      })
    }
  }

  /** sizes an action popup to its document like Chrome: preferred size from Chromium, the page's scroll size as a fallback */
  private popupCreated(popup: PopupLike): void {
    const win = popup.browserWindow
    if (!win) return
    if (this.host.test) {
      // headless: the popup renders but is never shown
      win.show = () => undefined
      win.showInactive = () => undefined
    }
    this.showQuietly(popup, win)
    const wc = win.webContents
    // runtime.getContexts lists it as a POPUP context of the window it opened from
    this.apis.contexts.popupOpened(wc, (popup as PopupLike & { parent?: BaseWindow }).parent)
    let preferred = false
    wc.on('preferred-size-changed', (_e, size: { width: number; height: number }) => {
      if (size.width > 0 && size.height > 0) preferred = true
    })
    const onSize = (_e: Electron.IpcMainEvent, size: { width?: unknown; height?: unknown }): void => {
      if (popup.isDestroyed() || win.isDestroyed() || preferred) return
      const n = (v: unknown, max: number): number => Math.min(max, Math.max(POPUP_MIN, typeof v === 'number' && Number.isFinite(v) ? Math.ceil(v) : POPUP_MIN))
      popup.setSize({ width: n(size?.width, POPUP_MAX.width), height: n(size?.height, POPUP_MAX.height) })
      popup.updatePosition()
      if (popup.hidden) popup.show()
    }
    wc.ipc.on('swyr:extension-page-size', onSize)
  }

  /** again: the session was set up before (its deleted profile is back), and only the extensions load */
  private async init(ses: Session, profile: Profile, again = false): Promise<void> {
    // every extension loaded until the end of this setup is one the profile starts with (runtime.onStartup)
    this.apis.installed.setStarting(ses, true)
    this.starting.add(ses)
    try {
      await this.initLoads(ses, profile, again)
    } finally {
      this.apis.installed.setStarting(ses, false)
      this.starting.delete(ses)
    }
  }

  private async initLoads(ses: Session, profile: Profile, again: boolean): Promise<void> {
    const dir = this.host.extensionsDir(profile.id)
    // before the extensions load: what an interrupted store install left in staging
    clearStaging(dir)
    let setUp = false
    const exts = ses.extensions
    const load = exts.loadExtension
    const storeRoot = path.resolve(dir)
    const inLibrary = (p: string): boolean => this.inLibrary(p)
    const rowsOf = (id: string): ExtensionSetting[] => this.host.settings().filter((x) => x.id === id && x.profileId === profile.id)
    /** the ids startOf was asked for */
    const asked = new Set<string>()
    /** the folder to load for an extension of the store library, if it may load; what is held is saved so */
    const startFolder = (id: string, found: string | undefined): string | undefined => {
      asked.add(id)
      const rows = rowsOf(id)
      const start = startOf(rows, storeRoot, id, found)
      if ('hold' in start) return void this.holdAtStart(profile.id, id, start)
      const named = 'load' in start ? start.load : start.path
      if (named !== rows[0].path) this.updateSettings((list) => list.map((x) => (x === rows[0] ? { ...x, path: named } : x)))
      return 'load' in start ? named : undefined
    }
    // the one gate: whatever the store library loads until the end of this setup goes through it
    exts.loadExtension = async function (this: Electron.Extensions, p: string, opts?: Electron.LoadExtensionOptions): Promise<Electron.Extension> {
      const resolved = path.resolve(p)
      if (!inLibrary(resolved) || isPersonLoad(ses, resolved)) return load.call(exts, resolved, opts)
      const id = keyIdOf(resolved)
      const folder = id && startFolder(id, resolved)
      return folder ? load.call(exts, path.resolve(folder), opts) : (undefined as unknown as Electron.Extension)
    } as typeof exts.loadExtension
    try {
      // test runs can make the first profile's setup fail before the store library registers anything
      if (process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_STORE_SETUP_FAIL === 'once' && !storeSetupFailedOnce) {
        storeSetupFailedOnce = true
        throw new Error('test: store setup failed')
      }
      // a private profile keeps nothing on disk: no extensions folder (its store installs are refused)
      if (!profile.incognito) fs.mkdirSync(dir, { recursive: true })
      // the store channels are wrapped as the library registers them (synchronously, before its first await); without
      // the wrap the library is never set up: installed store extensions still load, the store gets no install API
      if (again) await loadAllExtensions(ses, dir, { allowUnpacked: false })
      else if (!captureStoreChannels()) {
        markStoreUnavailable('the store channels could not be limited to the store page')
        if (!profile.incognito) await loadAllExtensions(ses, dir, { allowUnpacked: false })
      } else await installChromeWebStore({
        session: ses,
        extensionsPath: dir,
        loadExtensions: !profile.incognito,
        allowUnpackedExtensions: false,
        // store extensions update on swyr's own schedule (startUpdateChecks), which tests can run
        autoUpdate: false,
        beforeInstall: (details) => confirmStoreInstall(details, this.host.test, dir, ses, (id) => Boolean(ses.extensions.getExtension(id)) || this.host.settings().some((x) => x.id === id && x.profileId === profile.id))
      }).then(() => (setUp = true))
    } catch (err) {
      console.warn('[swyr] web store setup failed', (err as Error).message)
    } finally {
      // availability is decided per setup: one that finished with every channel limited makes installs available
      // (again); any channel not limited is removed and keeps them unavailable, whatever came before
      if (checkStoreChannels() && setUp && storeGuard.installed) markStoreAvailable()
      exts.loadExtension = load
    }
    if (profile.incognito) return
    // the saved ones the library found no folder for: every record that says 'store' or names a folder of the library, and
    // every id with more than one record
    for (const s of this.host.settings().filter((x) => x.profileId === profile.id)) {
      if (asked.has(s.id) || (s.source !== 'store' && !(s.path && inLibrary(s.path)) && rowsOf(s.id).length === 1)) continue
      if (!ses.extensions.getExtension(s.id)) startFolder(s.id, existingPackage(s.id, storeRoot)?.dir)
    }
    // unpacked extensions from settings, and store installs the user turned off
    for (const s of this.host.settings().filter((x) => x.profileId === profile.id)) {
      const loaded = ses.extensions.getExtension(s.id)
      if (!s.enabled && loaded) ses.extensions.removeExtension(s.id)
      // a folder that resolves into the store library is left to the gate above, whatever the record says of its source
      else if (s.enabled && !loaded && s.path && !this.isStore(s, s.path)) {
        // a folder that is another saved extension's is loaded, or not, by that one's record
        const own = keyIdOf(s.path)
        if (own && own !== s.id && rowsOf(own).length) continue
        await ses.extensions.loadExtension(path.resolve(s.path), { allowFileAccess: true }).catch((err: Error) => console.warn('[swyr] extension load failed', s.path, err.message))
      }
    }
    this.host.changed()
  }

  /**
   * a store extension startOf holds is saved as off, waiting for approval; unless it is a known one, without what was
   * granted to it. Several records of one id become one, the same whatever their order
   */
  private holdAtStart(profileId: string, id: string, h: { hold: string[]; path: string | undefined; known: boolean }): void {
    const mine = (x: ExtensionSetting): boolean => x.id === id && x.profileId === profileId
    this.updateSettings((list) => {
      const rows = list.filter(mine)
      // unpacked ones, from a folder of their own
      const own = rows.filter((x) => x.source === 'unpacked' && x.path && !this.inLibrary(x.path))
      if (rows.length === 1 && own.length) return list
      const next: ExtensionSetting = { ...(rows.length === 1 ? rows[0] : { id, profileId }), path: h.path, enabled: false, source: 'store', needsApproval: h.hold }
      if (rows.some((x) => x.debugger === 'deny')) next.debugger = 'deny'
      if (!h.known) delete next.granted
      if (!h.known && next.debugger === 'allow') delete next.debugger
      if (own.length && (own.length === rows.length || !h.path)) {
        // no copy in the library, or no record that speaks of one: the unpacked one, on if all of them say so
        const [folder] = own.map((x) => x.path as string).sort()
        Object.assign(next, { path: folder, source: 'unpacked', enabled: rows.every((x) => x.source === 'unpacked' && x.enabled && x.path === folder) })
        delete next.needsApproval
      }
      return [...list.filter((x) => !mine(x)), next]
    })
  }

  /** an extension loaded or unloaded in a session: its lists are read again */
  private forgetLists(ses: Session): void {
    this.loaded.delete(ses)
    this.turnedOff.clear()
  }

  /** the session's loaded extensions as the engine gave them last */
  private loadedIn(ses: Session): { all: Electron.Extension[]; described: FileCache<Described> } {
    let l = this.loaded.get(ses)
    if (!l) this.loaded.set(ses, (l = { all: ses.extensions.getAllExtensions(), described: new FileCache() }))
    return l
  }

  private describeLoaded(ses: Session, ext: Electron.Extension): Described {
    return this.loadedIn(ses).described.get(ext.id, (uses) => describe(ext.path, (ext.manifest ?? {}) as Manifest, ext.name, uses))
  }

  private onLoaded(ses: Session, profile: Profile, ext: Electron.Extension): void {
    this.forgetLists(ses)
    // swyr's own request handling (src/main/adblock/requestExtension.ts) is never listed or saved
    if (isRequestExtension(ext)) return
    // a load that was under way as the profile was deleted: not saved, and unloaded again
    if (this.ended.has(ses)) return void setImmediate(() => this.ended.has(ses) && void this.unloadAll(ses))
    if (profile.incognito) return this.host.changed()
    const list = this.host.settings()
    const source: 'store' | 'unpacked' = this.inLibrary(ext.path) ? 'store' : 'unpacked'
    const existing = list.find((x) => x.id === ext.id && x.profileId === profile.id)
    const byPerson = isPersonLoad(ses, ext.path)
    // a store extension is turned on, and its record given another folder, by the person or by the rule (startOf), not by
    // having been loaded: otherwise (or, as the profile starts, with no record) it is unloaded again, and the record stays
    const admitted = (): boolean => {
      if (source === 'unpacked') return existing?.source !== 'store'
      if (!existing) return !this.starting.has(ses)
      const start = startOf(list.filter((x) => x.id === ext.id && x.profileId === profile.id), path.resolve(this.host.extensionsDir(profile.id)), ext.id, ext.path)
      return 'load' in start && sameFolder(start.load, ext.path)
    }
    if (!byPerson && !admitted()) {
      return void setImmediate(() => ses.extensions.getExtension(ext.id) && ses.extensions.removeExtension(ext.id))
    }
    // runtime.onInstalled: a first load in this profile is an install, another version than the saved one an update
    // (also across a restart); runtime.onStartup: an extension the profile loads as it starts
    this.apis.installed.loaded(ses, ext, !existing, existing?.version)
    const version = ext.version
    if (!existing) this.host.saveSettings([...list, { id: ext.id, path: ext.path, enabled: true, profileId: profile.id, source, version }])
    else if (existing.path !== ext.path || !existing.enabled || existing.version !== version || (byPerson && existing.needsApproval)) {
      const next: ExtensionSetting = { ...existing, path: ext.path, enabled: true, source, version }
      if (byPerson) delete next.needsApproval
      this.host.saveSettings(list.map((x) => (x === existing ? next : x)))
    }
    this.host.changed()
  }

  private entry(ses: Session): { profile: Profile; ece: ElectronChromeExtensions; ready: Promise<void> } | undefined {
    return this.bySession.get(ses)
  }

  async whenReady(ses: Session): Promise<void> {
    await this.entry(ses)?.ready
  }

  async loadUnpacked(ses: Session, dir: string): Promise<Electron.Extension> {
    await this.whenReady(ses)
    const resolved = path.resolve(dir)
    if (!readManifest(resolved)) throw new Error('No readable manifest.json in that folder.')
    if (this.inLibrary(resolved)) throw new Error('That folder belongs to an extension from the store.')
    const already = ses.extensions.getAllExtensions().find((e) => path.resolve(e.path) === resolved)
    if (already) return already
    return loadForPerson(ses, resolved, { allowFileAccess: true })
  }

  /**
   * every change to the saved extension list: the current list is read and written in one synchronous step, so a
   * change saved while another one awaited a load or an uninstall (an update held for approval, another extension
   * turned off) is never overwritten by an older copy of the list
   */
  private updateSettings(change: (list: ExtensionSetting[]) => ExtensionSetting[]): void {
    this.host.saveSettings(change(this.host.settings()))
  }

  /** whether a path is in the store library (that of any profile), as text or by the folder the system resolves it to */
  private inLibrary(dir: string): boolean {
    return liesIn(path.dirname(path.resolve(this.host.extensionsDir('profile'))), dir)
  }

  /** whether an extension came from the store: its saved source, or its files are in the store library */
  private isStore(s: ExtensionSetting | undefined, dir: string | undefined): boolean {
    return s?.source === 'store' || Boolean(dir && this.inLibrary(dir))
  }

  /**
   * Chrome closes an extension's own pages when it is turned off or removed: its tabs (an options page, a welcome page
   * it opened), its popup and its side panel (closed by the side panel layer as the extension unloads). Web tabs are
   * never touched, nor the engine's own extension hosts (they close with the extension).
   */
  private closeOwnPages(ses: Session, id: string): void {
    const origin = `chrome-extension://${id}/`
    for (const wc of webContents.getAllWebContents()) {
      try {
        if (wc.isDestroyed() || wc.session !== ses || !wc.getURL().startsWith(origin)) continue
        const type = wc.getType()
        if (type === 'remote' || type === 'backgroundPage') continue
        if (this.host.api.windowOfTab(wc)) {
          this.host.closeTab(wc)
          continue
        }
        // a window of its own whose page is the extension's (an action popup): never a window that only holds it
        const win = BrowserWindow.fromWebContents(wc)
        if (win && !win.isDestroyed() && win.webContents === wc) win.close()
      } catch {
        /* gone meanwhile */
      }
    }
  }

  /**
   * an extension turned off or removed: its own pages close, and a worker of it still running `grace` ms later
   * (one held by an open port or an untracked older version) is stopped. Resolves once none is left, or
   * EXTENSION_GONE_MS after the stop
   */
  private teardown(ses: Session, id: string, grace = WORKER_STOP_MS): Promise<void> {
    this.closeOwnPages(ses, id)
    const t0 = Date.now()
    let stopped = 0
    return new Promise((resolve) => {
      const poll = (): void => {
        const left = workerVersions(ses, id)
        if (!left.length || ses.extensions.getExtension(id)) return resolve()
        if (stopped ? Date.now() - stopped < EXTENSION_GONE_MS : Date.now() - t0 < grace) return void setTimeout(poll, stopped ? 20 : 100)
        if (stopped) return resolve()
        // the stop is answered before the worker is gone
        void stopWorkerVersions(ses, left).then(() => {
          stopped = Date.now()
          poll()
        })
      }
      setTimeout(poll, Math.min(grace, 100))
    })
  }

  /**
   * every extension of a session is unloaded (swyr's own request handling stays). Resolves once their workers and pages
   * are gone, or after waiting EXTENSION_GONE_MS for each
   */
  private async unloadAll(ses: Session): Promise<void> {
    const ids = ses.extensions.getAllExtensions().filter((x) => !isRequestExtension(x)).map((x) => x.id)
    await Promise.all(
      ids.map(async (id) => {
        try {
          ses.extensions.removeExtension(id)
          await this.teardown(ses, id, 0)
        } catch (err) {
          console.error('[swyr] unloading an extension of a deleted profile failed', err)
        }
      })
    )
    const own = (wc: WebContents): boolean => !wc.isDestroyed() && wc.session === ses && ids.some((id) => wc.getURL().startsWith(`chrome-extension://${id}/`))
    for (const t0 = Date.now(); Date.now() - t0 < EXTENSION_GONE_MS && webContents.getAllWebContents().some(own); ) await new Promise((r) => setTimeout(r, 50))
  }

  async setEnabled(ses: Session, profileId: string, id: string, enabled: boolean): Promise<boolean> {
    await this.whenReady(ses)
    const s = this.host.settings().find((x) => x.id === id && x.profileId === profileId)
    const loaded = ses.extensions.getExtension(id)
    if (!s && !loaded) return false
    if (loaded && isRequestExtension(loaded)) return false
    const path_ = s?.path ?? loaded?.path
    // a store extension is turned on from its own folder in the library; with none left it stays off
    if (enabled && !loaded && this.isStore(s, path_) && !(path_ && isLibraryFolderOf(path.resolve(this.host.extensionsDir(profileId)), id, path_))) return false
    // file access only for unpacked developer extensions, as on every other load path (a store extension turned off
    // and on is loaded as the store library loads it)
    if (enabled && !loaded && path_) await loadForPerson(ses, path_, { allowFileAccess: !this.isStore(s, path_) })
    if (!enabled && loaded) {
      ses.extensions.removeExtension(id)
      void this.teardown(ses, id)
    }
    this.updateSettings((list) => {
      const cur = list.find((x) => x.id === id && x.profileId === profileId)
      const base: ExtensionSetting = cur ?? { id, path: path_, enabled, profileId, source: 'unpacked' }
      // turning on an update that needed approval approves it (swyr://extensions names what it adds beside the button)
      const next: ExtensionSetting = { ...base, enabled }
      if (enabled) delete next.needsApproval
      return [...list.filter((x) => x !== cur), next]
    })
    this.host.changed()
    return true
  }

  async remove(ses: Session, profileId: string, id: string): Promise<boolean> {
    await this.whenReady(ses)
    const s = this.host.settings().find((x) => x.id === id && x.profileId === profileId)
    const loaded = ses.extensions.getExtension(id)
    if (!s && !loaded) return false
    if (loaded && isRequestExtension(loaded)) return false
    if (loaded) ses.extensions.removeExtension(id)
    void this.teardown(ses, id)
    if (s?.source === 'store' || (loaded && loaded.path.startsWith(path.resolve(this.host.extensionsDir(profileId))))) {
      await uninstallExtension(id, { session: ses, extensionsPath: this.host.extensionsDir(profileId) }).catch(() => undefined)
    }
    this.updateSettings((list) => list.filter((x) => !(x.id === id && x.profileId === profileId)))
    this.host.changed()
    return true
  }

  /**
   * a profile is being deleted: its extensions' sign-ins end and its extensions are unloaded, their workers and pages
   * with them, and nothing loads there until the profile is back (attach). Resolves when that is done, whatever failed
   * in it, or after PROFILE_END_MS
   */
  endProfile(ses: Session): Promise<void> {
    const end = async (): Promise<void> => {
      let signIns: Promise<void> | undefined
      try {
        signIns = this.apis.misc.endSignIns(ses)
      } catch (err) {
        console.error('[swyr] ending the sign-ins of a deleted profile failed', err)
      }
      const ready = this.entry(ses)?.ready
      await Promise.all([signIns, this.unloadAll(ses)])
      // one that was still loading as the session was set up
      await ready
      if (this.ended.has(ses)) await this.unloadAll(ses)
    }
    const done = end().catch((err: Error) => console.error('[swyr] unloading the extensions of a deleted profile failed', err))
    const ended = Promise.race([done, new Promise<void>((r) => setTimeout(r, PROFILE_END_MS))])
    this.ended.set(ses, ended)
    return ended
  }

  /** whether a tab goes with its profile's extensions: it holds a sign-in under way, or one of its addresses (pinned, current) is a page of a loaded extension */
  goesWithProfile(ses: Session, page: WebContents | undefined, urls: string[]): boolean {
    if (page && this.apis.misc.signInPages(ses).includes(page)) return true
    return ses.extensions.getAllExtensions().some((x) => urls.some((u) => u.startsWith(`chrome-extension://${x.id}/`)))
  }

  /** forget the remembered debugger API answer of an extension; its debugging sessions end */
  async revokeDebugger(ses: Session, profileId: string, id: string): Promise<boolean> {
    await this.whenReady(ses)
    const list = this.host.settings()
    const s = list.find((x) => x.id === id && x.profileId === profileId)
    if (!s) return false
    const rest: ExtensionSetting = { ...s }
    delete rest.debugger
    this.host.saveSettings(list.map((x) => (x === s ? rest : x)))
    this.apis.debugger.revoke(ses, id)
    this.host.changed()
    return true
  }

  /** the options page of a loaded extension (options_ui, else options_page), as a chrome-extension:// address */
  optionsUrl(ses: Session, id: string): string | null {
    const ext = ses.extensions.getExtension(id)
    return !ext || isRequestExtension(ext) ? null : optionsPage(ext)
  }

  private lastUpdateCheck = 0
  private updateTimer: NodeJS.Timeout | null = null

  /**
   * Chrome Web Store extensions update themselves: a check shortly after launch, every five hours after that, and when
   * swyr comes to the front after three hours without one. Test runs check only when SWYR_TEST_EXT_UPDATE_MS says when.
   */
  startUpdateChecks(sessions: () => Map<string, Session>): void {
    if (this.updateTimer) return
    const testDelay = this.host.test ? Number(process.env.SWYR_TEST_EXT_UPDATE_MS) : NaN
    if (this.host.test && !(testDelay > 0)) return
    const first = this.host.test ? testDelay : 60_000
    const run = (): void => void this.checkUpdates(sessions()).catch(() => undefined)
    this.updateTimer = setTimeout(() => {
      run()
      this.updateTimer = setInterval(run, 5 * 3600_000)
      this.updateTimer.unref()
    }, first)
    this.updateTimer.unref()
    app.on('did-become-active', () => {
      if (Date.now() - this.lastUpdateCheck > 3 * 3600_000) run()
    })
  }

  /**
   * check every profile's store extensions for a newer version and install it; returns what was updated. A version
   * that asks for more than the installed one (API permissions, sites, sites its scripts run on) is downloaded but
   * never loaded: the extension is turned off and swyr://extensions says it needs approval, naming what it adds.
   * One check at a time (each stands in for the session's loadExtension while it runs): a check asked for during
   * another one is that one.
   */
  checkUpdates(sessions: Map<string, Session>): Promise<ExtensionUpdate[]> {
    this.updateCheck ??= this.runUpdateCheck(sessions).finally(() => (this.updateCheck = null))
    return this.updateCheck
  }

  private updateCheck: Promise<ExtensionUpdate[]> | null = null

  private async runUpdateCheck(sessions: Map<string, Session>): Promise<ExtensionUpdate[]> {
    this.lastUpdateCheck = Date.now()
    const out: ExtensionUpdate[] = []
    for (const [profileId, ses] of sessions) {
      const e = this.entry(ses)
      if (!e || e.profile.incognito) continue
      await e.ready
      const before = new Map(ses.extensions.getAllExtensions().map((x) => [x.id, { version: x.version, asks: asksFor(x.manifest) }]))
      const inLibrary = (p: string): boolean => this.inLibrary(p)
      const held: Array<{ id: string; path: string; version: string; added: string[] }> = []
      // the store library loads an update with ses.extensions.loadExtension: an update that asks for more is held
      const exts = ses.extensions
      const load = exts.loadExtension
      exts.loadExtension = async function (this: Electron.Extensions, dir: string, opts?: Electron.LoadExtensionOptions): Promise<Electron.Extension> {
        const resolved = path.resolve(dir)
        const id = path.basename(path.dirname(resolved))
        const was = before.get(id)
        if (was && inLibrary(resolved)) {
          const next = readManifest(resolved) as Record<string, unknown> | undefined
          const added = next ? asksFor(next).filter((a) => !was.asks.includes(a)) : ['an unreadable manifest']
          if (added.length) {
            held.push({ id, path: resolved, version: typeof next?.version === 'string' ? next.version : '', added })
            // not loaded: the library goes on as if it were, and removes the old version's files
            return { id, name: id, path: resolved, version: String(next?.version ?? ''), url: `chrome-extension://${id}/`, manifest: next ?? {} } as Electron.Extension
          }
        }
        return load.call(exts, resolved, opts)
      } as typeof exts.loadExtension
      try {
        await updateExtensions(ses)
      } catch (err) {
        console.warn('[swyr] extension update check failed', (err as Error).message)
      } finally {
        exts.loadExtension = load
      }
      for (const h of held) {
        const list = this.host.settings()
        const s = list.find((x) => x.id === h.id && x.profileId === profileId)
        const base: ExtensionSetting = s ?? { id: h.id, enabled: false, profileId, source: 'store' }
        this.host.saveSettings([...list.filter((x) => x !== s), { ...base, path: h.path, enabled: false, needsApproval: h.added }])
        if (ses.extensions.getExtension(h.id)) {
          ses.extensions.removeExtension(h.id)
          this.teardown(ses, h.id)
        }
        out.push({ id: h.id, profileId, from: before.get(h.id)?.version ?? '', to: h.version, needsApproval: h.added })
      }
      for (const x of ses.extensions.getAllExtensions()) {
        const was = before.get(x.id)?.version
        if (was && was !== x.version) out.push({ id: x.id, profileId, from: was, to: x.version })
      }
    }
    if (out.length) this.host.changed()
    return out
  }

  /** the display name and toolbar icon of a loaded extension */
  label(ses: Session, id: string): { name: string; iconDataUrl?: string } {
    const ext = this.loadedIn(ses).all.find((x) => x.id === id)
    if (!ext) return { name: id }
    const d = this.describeLoaded(ses, ext)
    return { name: d.name ?? ext.id, iconDataUrl: d.iconDataUrl }
  }

  /** test support: writes values into an extension's chrome.storage.local through a hidden page of that extension */
  async setStorageLocal(ses: Session, id: string, values: Record<string, unknown>): Promise<boolean> {
    await this.whenReady(ses)
    const ext = ses.extensions.getExtension(id)
    if (!ext) throw new Error('extension not loaded: ' + id)
    const manifest = (ext.manifest ?? {}) as Manifest & { options_page?: string; options_ui?: { page?: string } }
    const action = manifest.action ?? manifest.browser_action
    let page = action?.default_popup ?? manifest.options_ui?.page ?? manifest.options_page
    if (!page) page = fs.readdirSync(ext.path).find((f) => f.endsWith('.html')) ?? 'manifest.json'
    const win = new BrowserWindow({ show: false, width: 100, height: 100, webPreferences: { ...securePrefs({ session: ses }), contextIsolation: true, nodeIntegration: false, sandbox: true } })
    try {
      await win.webContents.loadURL(`chrome-extension://${id}/${page.replace(/^\//, '')}`)
      return Boolean(await win.webContents.executeJavaScript(`chrome.storage.local.set(${JSON.stringify(values)}).then(() => true)`, true))
    } finally {
      win.destroy()
    }
  }

  /** opens the extension's action popup under a rect in window content coordinates, its right edge on the rect's right edge */
  openPopup(tab: WebContents, id: string, anchor: Anchor): boolean {
    const e = this.entry(tab.session)
    if (!e || !tab.session.extensions.getExtension(id)) return false
    // a button the extension disabled (action.disable) for this tab or every tab takes no clicks
    if (!this.apis.action.isEnabled(tab.session, id, tab.id)) return false
    // a click on the extension's button grants it activeTab on this tab, and one call that needs a user action
    this.apis.activeTab.grant(tab, id)
    this.apis.userActions.grant(tab.session, id)
    // an extension that set openPanelOnActionClick: its button opens and closes its side panel
    if (this.apis.sidePanels.opensOnAction(tab.session, id)) {
      const w = this.host.api.windowOfTab(tab)
      return w ? this.apis.sidePanels.toggleForAction(w, tab, id) : false
    }
    const api = (e.ece as unknown as { api: { browserAction: BrowserActionInternals } }).api.browserAction
    this.personOpens = true
    try {
      api.activateClick({ eventType: 'click', extensionId: id, tabId: tab.id, anchorRect: anchor, alignment: 'bottom left' })
      return true
    } catch (err) {
      console.warn('[swyr] extension popup failed', (err as Error).message)
      return false
    } finally {
      this.personOpens = false
    }
  }

  /** the items extensions added with chrome.contextMenus for a right-click in a page, one submenu per extension */
  contextMenuItems(wc: WebContents, params: Electron.ContextMenuParams): Electron.MenuItemConstructorOptions[] {
    if (!this.entry(wc.session)) return []
    return this.apis.contextMenuItems(wc, params)
  }

  /** runtime list: loaded extensions of every live profile session plus the disabled ones from settings */
  list(sessions: Map<string, Session>): ExtensionRuntime[] {
    const out: ExtensionRuntime[] = []
    const seen = new Set<string>()
    for (const [profileId, ses] of sessions) {
      const e = this.entry(ses)
      if (!e || e.profile.incognito) continue
      let titles = new Map<string, { title?: string; popup?: string }>()
      try {
        const api = (e.ece as unknown as { api: { browserAction: BrowserActionInternals } }).api.browserAction
        titles = new Map(api.getState().actions.map((a) => [a.id, a]))
      } catch {
        /* no action state yet */
      }
      for (const ext of this.loadedIn(ses).all) {
        if (isRequestExtension(ext)) continue
        const d = this.describeLoaded(ses, ext)
        const action = d.manifest?.action ?? d.manifest?.browser_action
        const setting = this.host.settings().find((x) => x.id === ext.id && x.profileId === profileId)
        out.push({
          id: ext.id,
          name: d.name ?? ext.id,
          version: ext.version,
          enabled: true,
          profileId,
          hasAction: Boolean(action),
          actionTitle: action ? (titles.get(ext.id)?.title ?? d.actionTitle ?? ext.name) : undefined,
          iconDataUrl: this.apis.action.iconFor(ses, ext.id) ?? d.iconDataUrl,
          description: d.description,
          ...(this.apis.action.globallyDisabled(ses, ext.id) ? { actionDisabled: true } : {}),
          source: setting?.source ?? 'unpacked',
          ...(optionsPage(ext) ? { hasOptions: true } : {}),
          ...(setting?.debugger ? { debugger: setting.debugger } : {})
        })
        seen.add(`${profileId}:${ext.id}`)
      }
    }
    for (const s of this.host.settings()) {
      if (seen.has(`${s.profileId}:${s.id}`)) continue
      const dir = s.path
      const d = dir
        ? this.turnedOff.get(dir, (uses) => {
            uses(path.join(dir, 'manifest.json'))
            const m = readManifest(dir)
            return describe(dir, m, m?.name, uses)
          })
        : undefined
      const manifest = d?.manifest
      out.push({
        id: s.id,
        name: d?.name ?? s.id,
        version: manifest?.version ?? '',
        enabled: false,
        profileId: s.profileId,
        hasAction: Boolean(manifest?.action ?? manifest?.browser_action),
        description: d?.description,
        iconDataUrl: d?.iconDataUrl,
        source: s.source ?? 'unpacked',
        ...(s.needsApproval?.length ? { needsApproval: s.needsApproval } : {})
      })
    }
    return out
  }

  // ----- tab tracking (called by TabViews)
  tabAdded(wc: WebContents, win: BaseWindow): void {
    // the extensions library marks every tab it starts tracking as the active one and asks the host to select it,
    // which brought background tabs (Cmd+click) to the front; adding a tab is not a selection, so swyr ignores that
    // and tells the library again which tab really has focus
    this.selecting = true
    try {
      ElectronChromeExtensions.fromSession(wc.session)?.addTab(wc, win)
      const last = this.lastSelected.get(wc.session)?.deref()
      if (last && last !== wc && !last.isDestroyed()) ElectronChromeExtensions.fromSession(wc.session)?.selectTab(last)
    } catch {
      /* the tab's session has no extension support */
    } finally {
      this.selecting = false
    }
    wc.on('dom-ready', () => relabelStore(wc))
  }

  tabRemoved(wc: WebContents): void {
    // a page that is no tab any more is not selected again (tabAdded)
    if (!wc.isDestroyed() && this.lastSelected.get(wc.session)?.deref() === wc) this.lastSelected.delete(wc.session)
    this.releasing.add(wc)
    try {
      const ext = wc.isDestroyed() ? undefined : ElectronChromeExtensions.fromSession(wc.session)
      // the library forgets a window when its last tracked tab goes and, when a tab comes back, observes it again
      // with another focus, resized and closed listener each time (bug 232); a window still open stays known
      const store = (ext as unknown as { ctx?: { store?: { windows?: Set<BaseWindow>; tabToWindow?: WeakMap<WebContents, BaseWindow> } } } | undefined)?.ctx?.store
      const win = store?.tabToWindow?.get(wc)
      ext?.removeTab(wc)
      if (win && !win.isDestroyed()) store?.windows?.add(win)
    } catch {
      /* not tracked */
    } finally {
      this.releasing.delete(wc)
    }
  }

  tabSelected(wc: WebContents): void {
    for (const tell of this.quietPopups) tell(wc)
    if (!wc.isDestroyed()) this.lastSelected.set(wc.session, new WeakRef(wc))
    this.selecting = true
    try {
      if (!wc.isDestroyed()) ElectronChromeExtensions.fromSession(wc.session)?.selectTab(wc)
    } catch {
      /* not tracked */
    } finally {
      this.selecting = false
    }
  }
}

/** on the Chrome Web Store, the install button reads "Add to swyr" */
function relabelStore(wc: WebContents): void {
  if (wc.isDestroyed() || !/^https:\/\/chromewebstore\.google\.com\//.test(wc.getURL())) return
  const js = `(() => {
    const fix = () => {
      for (const el of document.querySelectorAll('button span, button')) {
        for (const n of el.childNodes) {
          if (n.nodeType === 3 && /Add to Chrome/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace('Add to Chrome', 'Add to lathe')
          if (n.nodeType === 3 && /Remove from Chrome/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace('Remove from Chrome', 'Remove from lathe')
        }
      }
    }
    fix()
    if (!window.__swyrStoreObserver) {
      window.__swyrStoreObserver = new MutationObserver(fix)
      window.__swyrStoreObserver.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
    }
  })()`
  // an isolated world: the store page's own scripts cannot see or replace the observer
  void wc.executeJavaScriptInIsolatedWorld(STORE_WORLD, [{ code: js }], false).catch(() => undefined)
}
const STORE_WORLD = 1041

// single instance shared with TabViews
let current: Extensions | null = null
export function setExtensions(e: Extensions): void {
  current = e
}
export function extensionsService(): Extensions | null {
  return current
}
