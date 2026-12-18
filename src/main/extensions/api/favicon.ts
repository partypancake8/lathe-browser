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
import { app, nativeImage, net, type NativeImage, type Session, type WebContents } from 'electron'
import { apiHandler, isRecord, type LibraryContext } from './common'
import { iconRedirectAllowed } from './patterns'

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

const MAX_ICON_BYTES = 2_000_000
const ICON_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5

/**
 * the bytes of an http(s) icon URL, read once without cookies or credentials: reading stops (and the request is
 * cancelled) as soon as the body passes MAX_ICON_BYTES, and a redirect is followed only to a web host that is not on
 * this machine or the local network (iconRedirectAllowed)
 */
function fetchIcon(ses: Session, iconUrl: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let done = false
    let redirects = 0
    const req = net.request({ url: iconUrl, session: ses, credentials: 'omit', useSessionCookies: false, redirect: 'manual', cache: 'default' })
    const finish = (buf: Buffer | null): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (!buf) {
        try {
          req.abort()
        } catch {
          /* already over */
        }
      }
      resolve(buf)
    }
    const timer = setTimeout(() => finish(null), ICON_TIMEOUT_MS)
    req.on('redirect', (_status, _method, to) => {
      if (++redirects > MAX_REDIRECTS || !iconRedirectAllowed(to)) return finish(null)
      req.followRedirect()
    })
    req.on('response', (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) return finish(null)
      const declared = Number([res.headers['content-length']].flat()[0])
      if (Number.isFinite(declared) && declared > MAX_ICON_BYTES) return finish(null)
      const parts: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        if (done) return
        size += chunk.length
        if (size > MAX_ICON_BYTES) return finish(null)
        parts.push(chunk)
      })
      res.on('end', () => finish(size ? Buffer.concat(parts) : null))
      res.on('error', () => finish(null))
      res.on('aborted', () => finish(null))
    })
    req.on('error', () => finish(null))
    req.on('abort', () => finish(null))
    req.end()
  })
}

/** a favicon image from its URL: a data: URL decoded, an http(s) URL read once without cookies (fetchIcon) */
async function loadIcon(ses: Session, iconUrl: string): Promise<NativeImage | null> {
  try {
    if (/^data:image\//i.test(iconUrl)) {
      const img = nativeImage.createFromDataURL(iconUrl)
      return img.isEmpty() ? null : img
    }
    if (!/^https?:\/\//i.test(iconUrl)) return null
    const buf = await fetchIcon(ses, iconUrl)
    if (!buf) return null
    const img = nativeImage.createFromBuffer(buf)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

const MAX_ICONS = 200

export class Favicons {
  /** icon URL -> its image, for the icons tabs showed (null while being read or when it could not be read) */
  private readonly icons = new Map<string, NativeImage | null>()

  /** whether any extension of this profile holds "favicon" */
  private wanted(ses: Session): boolean {
    return ses.extensions.getAllExtensions().some((x) => {
      const perms = (x.manifest as { permissions?: unknown }).permissions
      return Array.isArray(perms) && perms.includes('favicon')
    })
  }

  /** a tab showed its favicon: read it once, while an extension of its profile may ask for it */
  private remember(ses: Session, iconUrl: string): void {
    if (this.icons.has(iconUrl) || !this.wanted(ses)) return
    this.icons.set(iconUrl, null)
    while (this.icons.size > MAX_ICONS) this.icons.delete(this.icons.keys().next().value as string)
    void loadIcon(ses, iconUrl).then((img) => {
      if (this.icons.has(iconUrl)) this.icons.set(iconUrl, img)
    })
  }

  /** the favicon an open tab shows for a page: the same page first, else a page of the same site */
  private iconFor(ctx: LibraryContext, pageUrl: string): NativeImage | null {
    const tabs = [...ctx.store.tabs].filter((wc) => !wc.isDestroyed()) as Array<WebContents & { favicon?: string }>
    const held = (wc: WebContents & { favicon?: string }): NativeImage | null => (wc.favicon ? (this.icons.get(wc.favicon) ?? null) : null)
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
    if (icon) this.remember(ctx.session, icon)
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
