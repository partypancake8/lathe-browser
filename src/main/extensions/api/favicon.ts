// chrome-extension://<id>/_favicon/?pageUrl=<url>&size=<px>: the favicon of a page, for extensions with the
// "favicon" permission, as in Chrome. Electron's extension protocol has no such path (it answers 404), and swyr does
// not replace that protocol (it carries the web_accessible_resources checks). So the extension's own preload
// (extensionApiWorld.ts) turns its pages' requests for its _favicon URLs (fetch, <img> src) into a call to the
// handler here, which checks that the caller is that extension and that it holds "favicon". Nothing is served to a
// web page or to an extension without the permission.
// The icon comes only from what swyr already holds: a data: favicon, or the image of a tab's favicon that swyr read
// when the tab showed it (the tab's own icon, read once per icon URL, without cookies, and only in a profile where an
// extension holds "favicon", much as a browser loads every tab's favicon). An extension's request reads that memory and
// nothing else: the same page first, else a tab of the same site, else the default globe. It never starts a network
// request, whatever pageUrl it names.
// The read itself requests nothing on this machine or the local network except the tab's own host (every hop is
// checked by name and by the addresses it resolves to, and the request goes to the address that was checked), and images above MAX_ICON_BYTES or MAX_ICON_PX a side, or of
// a kind it does not know (SVG included), are never decoded. A failed read is tried again after RETRY_FAILED_MS.
import { app, nativeImage, type NativeImage, type Session, type WebContents } from 'electron'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { apiHandler, isRecord, type LibraryContext } from './common'
import { iconRequestHost, isInternalAddress, isInternalHost } from './patterns'

const DEFAULT_SIZE = 16
const MAX_SIZE = 256

/** the page URL and size an extension's _favicon URL asks for; null when it is not one of its own _favicon URLs */
export function parseFaviconUrl(extensionId: string, url: unknown): { pageUrl: string; size: number } | null {
  if (typeof url !== 'string' || url.length > 8192) return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'chrome-extension:' || u.host !== extensionId || !/^\/_favicon\/?$/.test(u.pathname)) return null
  const pageUrl = u.searchParams.get('pageUrl') ?? u.searchParams.get('page_url') ?? ''
  if (!pageUrl) return null
  const n = Number(u.searchParams.get('size') ?? DEFAULT_SIZE)
  const size = Number.isFinite(n) && n > 0 ? Math.min(MAX_SIZE, Math.round(n)) : DEFAULT_SIZE
  return { pageUrl, size }
}

/** a plain grey globe, drawn once per size */
function defaultIcon(size: number): NativeImage {
  const s = Math.max(16, Math.min(size, 64))
  const buf = Buffer.alloc(s * s * 4)
  const c = (s - 1) / 2
  const r = s / 2 - 1
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const dx = x - c
      const dy = y - c
      const d = Math.sqrt(dx * dx + dy * dy)
      if (d > r) continue
      // the outline, the equator and the meridian of a globe
      const line = d > r - 1.5 || Math.abs(dy) < 0.75 || Math.abs(dx) < 0.75 || Math.abs(Math.sqrt(dx * dx * 4 + dy * dy) - r) < 0.9
      const i = (y * s + x) * 4
      const v = line ? 0x70 : 0xd8
      buf[i] = v // BGRA
      buf[i + 1] = v
      buf[i + 2] = v
      buf[i + 3] = 0xff
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: s, height: s })
  return s === size ? img : img.resize({ width: size, height: size, quality: 'best' })
}

function sameSite(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

const MAX_ICON_BYTES = 1_000_000
const MAX_ICON_PX = 1024
/** a base64 data: URL of MAX_ICON_BYTES, with room for its header */
const MAX_DATA_URL = Math.ceil((MAX_ICON_BYTES * 4) / 3) + 256
const ICON_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5

/** how long a favicon that could not be read stays failed before a tab showing it is read again */
function retryFailedMs(): number {
  const n = process.env.SWYR_TEST === '1' ? Number(process.env.SWYR_FAVICON_RETRY_MS) : NaN
  return Number.isFinite(n) && n > 0 ? n : 5 * 60_000
}

/**
 * test runs only (SWYR_TEST_FAVICON_DNS, JSON of host -> addresses): the reader's lookups of those hosts answer with
 * the listed addresses one per lookup, the last one repeating; every lookup is recorded in globalThis.__swyrFaviconDns
 */
function testAnswer(host: string): string[] | null {
  const raw = process.env.SWYR_TEST === '1' ? process.env.SWYR_TEST_FAVICON_DNS : undefined
  if (!raw) return null
  let script: Record<string, string[]>
  try {
    script = JSON.parse(raw) as Record<string, string[]>
  } catch {
    return null
  }
  const list = script[host]
  if (!Array.isArray(list) || !list.length) return null
  const g = globalThis as unknown as { __swyrFaviconDns?: { lookups: string[]; connects: string[] } }
  const log = (g.__swyrFaviconDns ??= { lookups: [], connects: [] })
  const n = log.lookups.filter((h) => h === host).length
  log.lookups.push(host)
  return [list[Math.min(n, list.length - 1)]]
}

/** the addresses a host resolves to, through the profile's resolver */
async function lookupHost(ses: Session, host: string): Promise<string[]> {
  return testAnswer(host) ?? (await ses.resolveHost(host)).endpoints.map((e) => e.address)
}

/**
 * the address the reader may connect to for `url`, or null: http(s) without credentials, on the tab's own host, or on
 * a host that is not on this machine or the local network by its name and by every address it resolves to. The host
 * is looked up once; the request then goes to this address, so a later answer cannot move it elsewhere.
 */
async function hopAddress(ses: Session, url: string, pageHost: string): Promise<string | null> {
  const host = iconRequestHost(url)
  if (!host) return null
  const own = host === pageHost
  if (!own && isInternalHost(host)) return null
  try {
    const addresses = isIP(host) ? [host] : await lookupHost(ses, host)
    if (!addresses.length || (!own && addresses.some((a) => isInternalAddress(a)))) return null
    return addresses[0]
  } catch {
    return null
  }
}

/** test runs never connect to the documentation range (192.0.2.0/24) a scripted lookup hands out: recorded, refused */
function testRefusesConnect(address: string): boolean {
  if (process.env.SWYR_TEST !== '1' || !address.startsWith('192.0.2.')) return false
  const g = globalThis as unknown as { __swyrFaviconDns?: { lookups: string[]; connects: string[] } }
  ;(g.__swyrFaviconDns ??= { lookups: [], connects: [] }).connects.push(address)
  return true
}

/**
 * one request to `address` for `url` (its Host header and TLS name stay the URL's host), without cookies, credentials
 * or a cache, and without following redirects: the body (up to MAX_ICON_BYTES) or the redirect target
 */
function requestOnce(ses: Session, url: string, address: string): Promise<{ body: Buffer } | { redirect: string } | null> {
  return new Promise((resolve) => {
    if (testRefusesConnect(address)) return resolve(null)
    let done = false
    const u = new URL(url)
    const family = isIP(address)
    // every connection of this request goes to the checked address
    const lookup = (_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void): void => {
      if (opts?.all) cb(null, [{ address, family }])
      else cb(null, address, family)
    }
    const options: https.RequestOptions = {
      method: 'GET',
      headers: { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': ses.getUserAgent() },
      agent: false,
      lookup: lookup as unknown as https.RequestOptions['lookup']
    }
    let req: http.ClientRequest
    const finish = (v: { body: Buffer } | { redirect: string } | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      req.destroy()
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), ICON_TIMEOUT_MS)
    try {
      req = (u.protocol === 'https:' ? https : http).request(u, options, (res) => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && typeof res.headers.location === 'string') return finish({ redirect: res.headers.location })
        if (status < 200 || status >= 300) return finish(null)
        const declared = Number(res.headers['content-length'])
        if (Number.isFinite(declared) && declared > MAX_ICON_BYTES) return finish(null)
        const parts: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          if (done) return
          size += chunk.length
          if (size > MAX_ICON_BYTES) return finish(null)
          parts.push(chunk)
        })
        res.on('end', () => finish(size ? { body: Buffer.concat(parts) } : null))
        res.on('error', () => finish(null))
        res.on('aborted', () => finish(null))
      })
    } catch {
      clearTimeout(timer)
      return resolve(null)
    }
    req.on('error', () => finish(null))
    req.end()
  })
}

/** the bytes of an http(s) icon URL: every hop, the first and each of at most MAX_REDIRECTS redirects, is checked and pinned (hopAddress) */
async function fetchIcon(ses: Session, iconUrl: string, pageHost: string): Promise<Buffer | null> {
  let url = iconUrl
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const address = await hopAddress(ses, url, pageHost)
    if (!address) return null
    const r = await requestOnce(ses, url, address)
    if (!r) return null
    if ('body' in r) return r.body
    try {
      url = new URL(r.redirect, url).href
    } catch {
      return null
    }
  }
  return null
}

/** width and height from an image's header (PNG, GIF, JPEG, BMP, ICO, WebP); null for anything else, SVG included */
export function imageSize(b: Buffer): { width: number; height: number } | null {
  try {
    if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    if (b.length >= 10 && b.toString('latin1', 0, 4) === 'GIF8') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
    if (b.length >= 26 && b.toString('latin1', 0, 2) === 'BM') return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) }
    if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
      const kind = b.toString('latin1', 12, 16)
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
      if (kind === 'VP8L') {
        const v = b.readUInt32LE(21)
        return { width: (v & 0x3fff) + 1, height: ((v >>> 14) & 0x3fff) + 1 }
      }
      if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 }
      return null
    }
    if (b.length >= 6 && b.readUInt32LE(0) === 0x00010000) {
      // ICO: the largest image it holds, an embedded PNG by its own header
      const count = b.readUInt16LE(4)
      if (!count || b.length < 6 + count * 16) return null
      let width = 0
      let height = 0
      for (let k = 0; k < count; k++) {
        const e = 6 + k * 16
        let w = b[e] || 256
        let h = b[e + 1] || 256
        const at = b.readUInt32LE(e + 12)
        if (at + 24 <= b.length && b.readUInt32BE(at) === 0x89504e47) {
          w = b.readUInt32BE(at + 16)
          h = b.readUInt32BE(at + 20)
        }
        width = Math.max(width, w)
        height = Math.max(height, h)
      }
      return { width, height }
    }
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null
        const m = b[i + 1]
        if (m === 0xff) {
          i++
          continue
        }
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) {
          i += 2
          continue
        }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) }
        i += 2 + b.readUInt16BE(i + 2)
      }
    }
  } catch {
    /* a header cut short */
  }
  return null
}

/** an image decoded only when its kind is known and it is within MAX_ICON_BYTES and MAX_ICON_PX a side */
function decodeIcon(buf: Buffer): NativeImage | null {
  if (!buf.length || buf.length > MAX_ICON_BYTES) return null
  const size = imageSize(buf)
  if (!size || !size.width || !size.height || size.width > MAX_ICON_PX || size.height > MAX_ICON_PX) return null
  const img = nativeImage.createFromBuffer(buf)
  if (img.isEmpty()) return null
  const s = img.getSize()
  return s.width > MAX_ICON_PX || s.height > MAX_ICON_PX ? null : img
}

/** a favicon image from its URL: a data: URL, an http(s) URL read once without cookies (fetchIcon) */
async function loadIcon(ses: Session, iconUrl: string, pageHost: string): Promise<NativeImage | null> {
  try {
    if (/^data:image\//i.test(iconUrl)) {
      if (iconUrl.length > MAX_DATA_URL) return null
      const comma = iconUrl.indexOf(',')
      if (comma < 0) return null
      const head = iconUrl.slice(0, comma)
      const body = iconUrl.slice(comma + 1)
      return decodeIcon(/;base64$/i.test(head) ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'latin1'))
    }
    if (!/^https?:\/\//i.test(iconUrl)) return null
    const buf = await fetchIcon(ses, iconUrl, pageHost)
    return buf ? decodeIcon(buf) : null
  } catch {
    return null
  }
}

const MAX_ICONS = 200

interface IconEntry {
  /** null while being read, or when it could not be read */
  img: NativeImage | null
  reading: boolean
  /** when the read ended */
  at: number
}

export class Favicons {
  /** icon URL -> its image, for the icons tabs showed (at most MAX_ICONS, the oldest dropped first) */
  private readonly icons = new Map<string, IconEntry>()

  /** whether any extension of this profile holds "favicon" */
  private wanted(ses: Session): boolean {
    return ses.extensions.getAllExtensions().some((x) => {
      const perms = (x.manifest as { permissions?: unknown }).permissions
      return Array.isArray(perms) && perms.includes('favicon')
    })
  }

  /**
   * a tab showed its favicon: read it once, while an extension of its profile may ask for it; an icon that could not
   * be read is read again when a tab shows it after RETRY_FAILED_MS
   */
  private remember(ses: Session, iconUrl: string, pageUrl: string): void {
    const known = this.icons.get(iconUrl)
    if ((known && (known.img || known.reading || Date.now() - known.at < retryFailedMs())) || !this.wanted(ses)) return
    let pageHost = ''
    try {
      pageHost = new URL(pageUrl).hostname.replace(/^\[|\]$/g, '')
    } catch {
      /* no page host: only hosts off this machine and the local network */
    }
    const entry: IconEntry = { img: null, reading: true, at: Date.now() }
    this.icons.delete(iconUrl)
    this.icons.set(iconUrl, entry)
    while (this.icons.size > MAX_ICONS) this.icons.delete(this.icons.keys().next().value as string)
    void loadIcon(ses, iconUrl, pageHost).then((img) => {
      entry.img = img
      entry.reading = false
      entry.at = Date.now()
    })
  }

  /** the favicon an open tab shows for a page: the same page first, else a page of the same site */
  private iconFor(ctx: LibraryContext, pageUrl: string): NativeImage | null {
    const tabs = [...ctx.store.tabs].filter((wc) => !wc.isDestroyed()) as Array<WebContents & { favicon?: string }>
    const held = (wc: WebContents & { favicon?: string }): NativeImage | null => (wc.favicon ? (this.icons.get(wc.favicon)?.img ?? null) : null)
    const exact = tabs.find((wc) => held(wc) && wc.getURL() === pageUrl)
    const tab = exact ?? tabs.find((wc) => held(wc) && sameSite(wc.getURL(), pageUrl))
    return tab ? held(tab) : null
  }

  /** the profile sessions installed, each once */
  private readonly contexts = new Map<Session, LibraryContext>()
  private watching = false

  /** a tab showed its favicon: remember the icon if an extension of that tab's profile may ask for it */
  private readonly onFavicon = (wc: WebContents, favicons: string[]): void => {
    const ctx = this.contexts.get(wc.session)
    // only tabs: swyr's own pages and extension pages are not read
    if (!ctx || !ctx.store.tabs.has(wc)) return
    const icon = favicons.find((f) => /^(https?|data):/i.test(f))
    if (icon) this.remember(ctx.session, icon, wc.getURL())
  }

  install(ctx: LibraryContext): void {
    if (this.contexts.has(ctx.session)) return
    this.contexts.set(ctx.session, ctx)
    // one app listener for every profile session, added once
    if (!this.watching) {
      this.watching = true
      app.on('web-contents-created', (_e, wc) => wc.on('page-favicon-updated', (_ev, favicons) => this.onFavicon(wc, favicons)))
    }
    apiHandler(
      ctx.router,
      'swyr.favicon',
      async (e, url) => {
        const req = parseFaviconUrl(e.extension.id, isRecord(url) ? url.url : url)
        if (!req) throw new Error('Not a favicon URL of this extension.')
        const img = this.iconFor(ctx, req.pageUrl) ?? defaultIcon(req.size)
        const sized = img.getSize().width === req.size ? img : img.resize({ width: req.size, height: req.size, quality: 'best' })
        return sized.toDataURL()
      },
      'favicon'
    )
  }
}
