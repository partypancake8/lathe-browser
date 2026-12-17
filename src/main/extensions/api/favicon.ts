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
import { app, nativeImage, type NativeImage, type Session, type WebContents } from 'electron'
import { apiHandler, isRecord, type LibraryContext } from './common'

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

/** a favicon image from its URL: a data: URL decoded, an http(s) URL read once without cookies */
async function loadIcon(ses: Session, iconUrl: string): Promise<NativeImage | null> {
  try {
    if (/^data:image\//i.test(iconUrl)) {
      const img = nativeImage.createFromDataURL(iconUrl)
      return img.isEmpty() ? null : img
    }
    if (!/^https?:\/\//i.test(iconUrl)) return null
    const res = await ses.fetch(iconUrl, { credentials: 'omit', redirect: 'follow' } as RequestInit)
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > 2_000_000) return null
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

  install(ctx: LibraryContext): void {
    const watch = (wc: WebContents): void => {
      if (wc.session !== ctx.session) return
      wc.on('page-favicon-updated', (_e, favicons) => {
        // only tabs: swyr's own pages and extension pages are not read
        if (!ctx.store.tabs.has(wc)) return
        const icon = favicons.find((f) => /^(https?|data):/i.test(f))
        if (icon) this.remember(ctx.session, icon)
      })
    }
    app.on('web-contents-created', (_e, wc) => watch(wc))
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
