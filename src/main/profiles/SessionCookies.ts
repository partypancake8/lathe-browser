// Session-only cookies survive a quit, as in a browser that continues where it left off. swyr always brings its tabs
// back, so the sign-ins those tabs hold (single sign-on providers often use cookies without an expiry) come back too.
//
// A profile session (never a private window) keeps a copy of its session-only cookies next to its other data, in
// <profile partition>/swyr-session-cookies.bin (mode 600), encrypted with safeStorage (the key the cookie store
// itself uses). The copy follows every change (a cookie set, changed or removed, site data cleared) after a short
// pause, and once more as the app quits. At the next launch, before any tab of the profile loads, the cookies are set
// back as session cookies with the attributes they had: host-only or domain, path, Secure, HttpOnly and SameSite.
// A partitioned cookie is left out: Electron's cookie API cannot set a partition, and one restored unpartitioned
// would follow the person across sites. Without safeStorage nothing is written or read.
// The copy is read through the DevTools protocol of a page-less view in the profile's session (made once the app
// runs, never at launch), the one interface that reports whether a cookie is partitioned. Cookie names and values
// are never logged.
// Headless test runs (SWYR_TEST=1) never touch the Keychain: they encrypt with a key from SWYR_TEST_COOKIE_KEY (so a
// relaunch can read the file) or a per-run key.
// A cookie already in the store at launch (same name, domain and path) is never replaced by the copy. The copy is
// removed whenever it cannot be kept current: no encryption, or the live cookies could not be read.
import { safeStorage, WebContentsView, type Session, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const FILE_NAME = 'swyr-session-cookies.bin'
/** how long after the last cookie change the copy is written */
export const SAVE_DELAY_MS = 1000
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
 * cannot come back as it was (a partitioned cookie: Electron's cookie API sets no partition)
 */
export function restoreDetails(c: SavedCookie): Electron.CookiesSetDetails | null {
  if (c.partitionKey) return null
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
    ses.cookies.on('changed', (_e, cookie) => {
      // only session-only cookies are kept (one replaced by a persistent cookie is reported as removed)
      if (cookie.session) this.schedule()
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
    // set back through the session's cookie API (no page-less view at launch); a partitioned cookie is left out,
    // never restored unpartitioned, and a cookie the engine refuses now is dropped
    // never over a cookie the store already holds (a persistent one written since, or one set while this ran)
    const key = (name: string, domain: string | undefined, p: string | undefined): string => `${name}\u0000${domain ?? ''}\u0000${p ?? ''}`
    const have = new Set((await this.ses.cookies.get({}).catch(() => [] as Electron.Cookie[])).map((c) => key(c.name, c.domain, c.path)))
    for (const c of list) {
      if (have.has(key(c.name, c.domain, c.path))) continue
      const d = restoreDetails(c)
      if (d) await this.ses.cookies.set(d).catch(() => undefined)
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
    // the live cookies could not be read: a copy left as it is would bring back cookies that may be gone
    if (!r || !Array.isArray(r.cookies)) return this.remove()
    const kept = (r.cookies as Array<Record<string, unknown>>)
      .map(keepCookie)
      .filter((c): c is SavedCookie => c !== null)
      .slice(0, MAX_COOKIES)
    if (!kept.length) return this.remove()
    const enc = encrypt(JSON.stringify(kept))
    if (!enc) return this.remove()
    await writePrivate(this.file, JSON.stringify(enc))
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

/** a profile was deleted: its copy goes with it */
export async function discardSessionCookies(ses: Session): Promise<void> {
  const t = trackers.get(ses)
  trackers.delete(ses)
  if (t) await t.discard()
}

