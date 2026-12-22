// Session-only cookies survive a quit, as in a browser that continues where it left off. swyr always brings its tabs
// back, so the sign-ins those tabs hold (single sign-on providers often use cookies without an expiry) come back too.
//
// A profile session (never a private window) keeps a copy of its session-only cookies next to its other data, in
// <profile partition>/swyr-session-cookies.bin (mode 600), encrypted with safeStorage (the key the cookie store
// itself uses). The copy follows every change (a cookie set, changed or removed, site data cleared) after a short
// pause, and once more as the app quits. At the next launch, before any tab of the profile loads, the cookies are set
// back as session cookies with the attributes they had: host-only or domain, path, Secure, HttpOnly and SameSite.
// A partitioned cookie (CHIPS: set with the Partitioned attribute, as sign-in providers embedded in another site's
// page do) comes back in its own partition, the top-level site it was set under: Electron's cookie API cannot set a
// partition, so those few go through the DevTools protocol of a page-less view in the profile's session (made at
// launch only when the copy holds a partitioned cookie). One that cannot be set back in its partition is dropped,
// never set unpartitioned, where it would follow the person across sites. Without safeStorage nothing is written or
// read. The copy is read through the same page-less view (made once the app runs), the one interface that reports
// whether a cookie is partitioned. Cookie names and values are never logged.
// Headless test runs (SWYR_TEST=1) never touch the Keychain: they encrypt with a key from SWYR_TEST_COOKIE_KEY (so a
// relaunch can read the file) or a per-run key.
// A cookie already in the store at launch (same name, domain and path) is never replaced by the copy. The copy is
// removed when it cannot be kept current (no encryption); when the live cookies could not be read, the last good copy
// stays and the read is tried again later, unless a session cookie in it was removed since (a sign-out, site data
// cleared): then the copy is removed, so the next launch never brings that cookie back.
import { safeStorage, WebContentsView, type Session, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const FILE_NAME = 'swyr-session-cookies.bin'
/** how long after the last cookie change the copy is written */
export const SAVE_DELAY_MS = 1000
/** a copy that could not be brought up to date is tried again, at most this long after the last try */
export const RETRY_MAX_MS = 60_000
/** how long a launch waits for the cookies to be set back before tabs load anyway */
export const RESTORE_TIMEOUT_MS = 3000
/** a sanity limit: a copy keeps at most this many cookies, and one with more is not read */
export const MAX_COOKIES = 5000
/** a copy bigger than this is not read (looked at before reading it) */
export const MAX_FILE_BYTES = 8 * 1024 * 1024

const TEST = process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_KEYCHAIN !== '1'
const testKey = TEST ? (/^[0-9a-f]{64}$/i.test(process.env.SWYR_TEST_COOKIE_KEY ?? '') ? Buffer.from(process.env.SWYR_TEST_COOKIE_KEY!, 'hex') : crypto.randomBytes(32)) : null

/** a cookie as the DevTools protocol reports it (Network.Cookie), the fields that are kept */
export interface SavedCookie {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite?: string
  priority?: string
  sourceScheme?: string
  sourcePort?: number
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean }
}

interface CookieFile {
  v: 1
  mode: 'safeStorage' | 'test'
  data: string
}

export function encryptionAvailable(): boolean {
  if (testKey) return true
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function encrypt(plain: string): CookieFile | null {
  if (testKey) {
    const iv = crypto.randomBytes(12)
    const c = crypto.createCipheriv('aes-256-gcm', testKey, iv)
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
    return { v: 1, mode: 'test', data: Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') }
  }
  if (!encryptionAvailable()) return null
  return { v: 1, mode: 'safeStorage', data: safeStorage.encryptString(plain).toString('base64') }
}

function decrypt(f: CookieFile): string | null {
  try {
    const buf = Buffer.from(f.data, 'base64')
    if (f.mode === 'test') {
      if (!testKey) return null
      const d = crypto.createDecipheriv('aes-256-gcm', testKey, buf.subarray(0, 12))
      d.setAuthTag(buf.subarray(12, 28))
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')
    }
    if (f.mode === 'safeStorage' && !testKey && encryptionAvailable()) return safeStorage.decryptString(buf)
  } catch {
    /* another key or a damaged file: nothing to restore */
  }
  return null
}

const str = (v: unknown): v is string => typeof v === 'string'

/** a session-only cookie from Network.getAllCookies, trimmed to the fields kept (null: not session-only or not usable) */
export function keepCookie(c: Record<string, unknown>): SavedCookie | null {
  if (c.session !== true || !str(c.name) || !str(c.value) || !str(c.domain) || !str(c.path) || !c.domain) return null
  const out: SavedCookie = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: c.secure === true, httpOnly: c.httpOnly === true }
  if (str(c.sameSite)) out.sameSite = c.sameSite
  if (str(c.priority)) out.priority = c.priority
  if (str(c.sourceScheme)) out.sourceScheme = c.sourceScheme
  if (typeof c.sourcePort === 'number' && Number.isInteger(c.sourcePort)) out.sourcePort = c.sourcePort
  const pk = c.partitionKey as Record<string, unknown> | string | undefined
  if (pk && typeof pk === 'object' && str(pk.topLevelSite)) out.partitionKey = { topLevelSite: pk.topLevelSite, hasCrossSiteAncestor: pk.hasCrossSiteAncestor === true }
  else if (str(pk) && pk) out.partitionKey = { topLevelSite: pk, hasCrossSiteAncestor: false }
  return out
}

const SAME_SITE: Record<string, 'strict' | 'lax' | 'no_restriction'> = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' }

/**
 * the session.cookies.set details that set a saved cookie back as a session cookie (no expiry), or null for one that
 * cannot come back that way (a partitioned cookie: Electron's cookie API sets no partition; see restoreParams)
 */
export function restoreDetails(c: SavedCookie): Electron.CookiesSetDetails | null {
  if (c.partitionKey) return null
  return unpartitionedDetails(c)
}

/**
 * the DevTools protocol Network.setCookie parameters that set a saved partitioned cookie back in its partition, as a
 * session cookie (no expiry), or null for a cookie that is not partitioned or names no usable partition
 */
export function restoreParams(c: SavedCookie): Record<string, unknown> | null {
  const pk = c.partitionKey
  // a partition is an https top-level site only (Chromium partitions cookies only under secure sites)
  if (!pk || !/^https:\/\/[^/\s]+$/i.test(pk.topLevelSite)) return null
  const d = unpartitionedDetails(c)
  const p: Record<string, unknown> = {
    name: c.name,
    value: c.value,
    url: d.url,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    partitionKey: { topLevelSite: pk.topLevelSite, hasCrossSiteAncestor: pk.hasCrossSiteAncestor }
  }
  if (d.domain) p.domain = d.domain
  if (c.sameSite && SAME_SITE[c.sameSite]) p.sameSite = c.sameSite
  if (c.priority && /^(Low|Medium|High)$/.test(c.priority)) p.priority = c.priority
  if (c.sourceScheme && /^(Unset|NonSecure|Secure)$/.test(c.sourceScheme)) p.sourceScheme = c.sourceScheme
  if (c.sourcePort && c.sourcePort > 0) p.sourcePort = c.sourcePort
  return p
}

function unpartitionedDetails(c: SavedCookie): Electron.CookiesSetDetails {
  const hostOnly = !c.domain.startsWith('.')
  const host = hostOnly ? c.domain : c.domain.slice(1)
  const secure = c.secure || c.sourceScheme === 'Secure'
  const port = c.sourcePort && c.sourcePort > 0 && c.sourcePort !== (secure ? 443 : 80) ? `:${c.sourcePort}` : ''
  const d: Electron.CookiesSetDetails = {
    url: `${secure ? 'https' : 'http'}://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}${port}${c.path.startsWith('/') ? c.path : '/'}`,
    name: c.name,
    value: c.value,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: (c.sameSite && SAME_SITE[c.sameSite]) || 'unspecified'
  }
  // a domain cookie names its domain; a host-only cookie is set from the URL alone
  if (!hostOnly) d.domain = c.domain
  return d
}

async function writePrivate(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.promises.writeFile(tmp, data, { mode: 0o600 })
    await fs.promises.chmod(tmp, 0o600)
    await fs.promises.rename(tmp, file)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref())])

class Tracker {
  private view: WebContentsView | null = null
  private timer: NodeJS.Timeout | null = null
  private dirty = false
  private saving: Promise<void> = Promise.resolve()
  private stopped = false
  readonly file: string
  readonly restored: Promise<void>

  constructor(private readonly ses: Session) {
    this.file = path.join(ses.getStoragePath() ?? '', FILE_NAME)
    this.restored = this.restore()
    ses.cookies.on('changed', (_e, cookie, cause, removed) => {
      // only session-only cookies are kept (one replaced by a persistent cookie is reported as removed)
      if (!cookie.session) return
      // a session cookie that went away (not one replaced by a new value): the copy must not outlive it
      if (removed && cause !== 'overwrite') this.removedSinceCopy = true
      this.schedule()
    })
  }

  private contents(): WebContents | null {
    if (this.stopped) return null
    if (!this.view || this.view.webContents.isDestroyed()) {
      this.view = new WebContentsView({ webPreferences: { session: this.ses, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } })
    }
    return this.view.webContents
  }

  /** one protocol command; the protocol client is attached only for the command, so nothing else ever meets it */
  private async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const wc = this.contents()
    if (!wc) return null
    const d = wc.debugger
    const mine = !d.isAttached()
    try {
      if (mine) d.attach('1.3')
      return (await d.sendCommand(method, params)) as Record<string, unknown>
    } catch {
      return null
    } finally {
      if (mine && !wc.isDestroyed()) {
        try {
          d.detach()
        } catch {
          /* already detached */
        }
      }
    }
  }

  private async restore(): Promise<void> {
    if (!encryptionAvailable()) return
    let list: SavedCookie[] = []
    try {
      const st = await fs.promises.stat(this.file)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return
      const raw = JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as CookieFile
      const plain = raw && raw.v === 1 && str(raw.data) ? decrypt(raw) : null
      const parsed = plain ? (JSON.parse(plain) as unknown) : []
      if (Array.isArray(parsed) && parsed.length <= MAX_COOKIES) list = parsed.map((c) => keepCookie({ ...(c as object), session: true })).filter((c): c is SavedCookie => c !== null)
    } catch {
      return
    }
    // set back through the session's cookie API; a partitioned cookie is never restored unpartitioned (below), and a
    // cookie the engine refuses now is dropped
    // never over a cookie the store already holds (a persistent one written since, or one set while this ran)
    const key = (name: string, domain: string | undefined, p: string | undefined): string => `${name}\u0000${domain ?? ''}\u0000${p ?? ''}`
    const have = new Set((await this.ses.cookies.get({}).catch(() => [] as Electron.Cookie[])).map((c) => key(c.name, c.domain, c.path)))
    for (const c of list) {
      if (c.partitionKey || have.has(key(c.name, c.domain, c.path))) continue
      const d = restoreDetails(c)
      if (d) await this.ses.cookies.set(d).catch(() => undefined)
    }
    // partitioned cookies go back in their own partition through the protocol (the page-less view is made only now
    // that there is one to set); the partition is part of what makes a cookie the same one
    const parted = list.filter((c) => c.partitionKey)
    if (!parted.length) return
    const pkey = (c: SavedCookie): string => `${key(c.name, c.domain, c.path)}\u0000${c.partitionKey?.topLevelSite ?? ''}\u0000${c.partitionKey?.hasCrossSiteAncestor ? 1 : 0}`
    const live = await this.send('Network.getAllCookies')
    if (!live || !Array.isArray(live.cookies)) return
    const haveParted = new Set(
      (live.cookies as Array<Record<string, unknown>>)
        .map((c) => keepCookie({ ...c, session: true }))
        .filter((c): c is SavedCookie => c !== null && Boolean(c.partitionKey))
        .map(pkey)
    )
    for (const c of parted) {
      if (haveParted.has(pkey(c))) continue
      const p = restoreParams(c)
      if (p) await this.send('Network.setCookie', p)
    }
  }

  schedule(): void {
    if (this.stopped) return
    this.dirty = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.save(), SAVE_DELAY_MS)
    this.timer.unref()
  }

  /** write the copy now if anything changed since the last one */
  save(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty) return this.saving
    this.dirty = false
    this.saving = this.saving.then(() => this.write()).catch(() => undefined)
    return this.saving
  }

  private async write(): Promise<void> {
    await this.restored
    const r = await this.send('Network.getAllCookies')
    // the live cookies could not be read (another protocol client holds the page-less view, the engine is busy): the
    // last good copy stays as it is, and the read is tried again a little later, waiting longer each time. A copy
    // holding a session cookie removed since (a sign-out) is removed instead: a quit before the next good read would
    // otherwise bring that cookie back at the next launch.
    if (!r || !Array.isArray(r.cookies)) {
      if (this.removedSinceCopy) await this.remove()
      return this.retryLater()
    }
    this.failures = 0
    this.removedSinceCopy = false
    const kept = (r.cookies as Array<Record<string, unknown>>)
      .map(keepCookie)
      .filter((c): c is SavedCookie => c !== null)
      .slice(0, MAX_COOKIES)
    if (!kept.length) return this.remove()
    const enc = encrypt(JSON.stringify(kept))
    if (!enc) return this.remove()
    await writePrivate(this.file, JSON.stringify(enc))
  }

  /** a session cookie was removed (not overwritten) since the copy was last brought up to date */
  private removedSinceCopy = false

  /** reads that failed in a row (write), for the wait before the next try */
  private failures = 0

  private retryLater(): void {
    if (this.stopped) return
    this.failures++
    this.dirty = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.save(), Math.min(RETRY_MAX_MS, SAVE_DELAY_MS * 2 ** Math.min(this.failures, 10)))
    this.timer.unref()
  }

  private async remove(): Promise<void> {
    await fs.promises.rm(this.file, { force: true }).catch(() => undefined)
  }

  /** the profile is gone: stop following it and remove its copy */
  async discard(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.saving.catch(() => undefined)
    await fs.promises.rm(this.file, { force: true }).catch(() => undefined)
    this.close()
  }

  close(): void {
    const v = this.view
    this.view = null
    if (v && !v.webContents.isDestroyed()) v.webContents.close()
  }
}

const trackers = new Map<Session, Tracker>()

/** follow a persistent profile session's session-only cookies and set back the ones from the last run */
export function trackSessionCookies(ses: Session): void {
  if (trackers.has(ses) || !ses.isPersistent()) return
  if (!encryptionAvailable()) {
    // a copy from a run that could encrypt is never read now and goes stale: it is removed
    const dir = ses.getStoragePath()
    if (dir) void fs.promises.rm(path.join(dir, FILE_NAME), { force: true }).catch(() => undefined)
    return
  }
  trackers.set(ses, new Tracker(ses))
}

/** resolves once the session's saved cookies are back (or after RESTORE_TIMEOUT_MS) */
export function sessionCookiesRestored(ses: Session): Promise<void> {
  const t = trackers.get(ses)
  return t ? withTimeout(t.restored, RESTORE_TIMEOUT_MS, undefined) : Promise.resolve()
}

/** write every pending copy (the app is quitting, before any page is torn down); bounded so a quit is never held up */
export function flushSessionCookies(ms = 1200): Promise<void> {
  return withTimeout(Promise.all([...trackers.values()].map((t) => t.save())).then(() => undefined), ms, undefined)
}

/** a profile was deleted: its copy goes with it, also when its session was not opened (and so not followed) in this run */
export async function discardSessionCookies(ses: Session): Promise<void> {
  const t = trackers.get(ses)
  trackers.delete(ses)
  if (t) return t.discard()
  const dir = ses.getStoragePath()
  if (dir) await fs.promises.rm(path.join(dir, FILE_NAME), { force: true }).catch(() => undefined)
}

