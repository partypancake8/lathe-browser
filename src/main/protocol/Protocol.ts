// swyr:// serves the shell, overlay and internal pages from the built renderer.
import { net, protocol, type Session } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const SCHEME = 'swyr'

/** host -> html entry, relative to the renderer root (read through pageFor: only these hosts are pages) */
export const PAGES: Readonly<Record<string, string>> = {
  shell: 'shell/index.html',
  overlay: 'overlay/index.html',
  newtab: 'pages/newtab/index.html',
  settings: 'pages/settings/index.html',
  archive: 'pages/archive/index.html',
  library: 'pages/library/index.html',
  extensions: 'pages/extensions/index.html',
  // round 3a
  history: 'pages/history/index.html',
  styles: 'pages/styles/index.html',
  // round 3b: swyr://note/<docId> and swyr://canvas/<docId>
  note: 'pages/note/index.html',
  canvas: 'pages/canvas/index.html',
  // round 3c
  onboarding: 'pages/onboarding/index.html',
  error: 'pages/error/index.html'
}

/** the html entry of a swyr:// host, or undefined for any host that is not one of PAGES' own keys */
export function pageFor(host: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(PAGES, host) ? PAGES[host] : undefined
}

/** pages that may be opened in a tab */
export const TAB_PAGES = new Set(['newtab', 'settings', 'archive', 'library', 'extensions', 'history', 'styles', 'note', 'canvas', 'onboarding', 'error'])

/** round 3b: hosts whose page path is a document id (swyr://note/<id>) rather than an asset */
const DOC_PAGE_HOSTS = new Set(['note', 'canvas'])
const isDocPagePath = (host: string, pathname: string): boolean => DOC_PAGE_HOSTS.has(host) && /^\/[A-Za-z0-9_-]{1,64}\/?$/.test(pathname)

export function registerSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
    },
    // round 2c: electron-chrome-extensions serves extension icons over crx://
    { scheme: 'crx', privileges: { bypassCSP: true } }
  ])
}

function rendererDir(): string {
  return path.join(__dirname, '../renderer')
}

/**
 * the Content-Security-Policy of swyr:// pages: scripts only from swyr's own bundles (no inline script, no eval,
 * nothing remote), inline styles for Excalidraw and TipTap, and no framing by any page. Images: swyr's own UI pages
 * show the favicons of web pages (remote addresses the browser already loaded for those pages); the pages that show a
 * document's own content (notes and canvases, whose text can be imported or pasted) load images only from swyr
 * itself, data: and blob:, so opening one contacts no other server (img-src also covers CSS url() in inline styles).
 */
function cspWith(imgSrc: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgSrc}`,
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' data: blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ')
}
export const CSP = cspWith("'self' data: blob: https: http:")
/** notes and canvases: nothing from another server */
export const DOC_CSP = cspWith("'self' data: blob:")
const cspFor = (host: string): string => (DOC_PAGE_HOSTS.has(host) ? DOC_CSP : CSP)

/** the CSP of swyr's error and not-found responses: no script at all */
const STATIC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'"

/**
 * a request for a swyr:// URL that web content started: a web page linking, framing, fetching or embedding an
 * internal page or asset, by the origin that made it (the browser's own record, which no page controls) and by any
 * referrer or origin header it carries. Only requests swyr starts itself (loads from main, reloads, history, which the
 * URL policy already allowed) and requests from swyr's own pages (swyr://, devtools://, the dev server) pass.
 */
export function fromWebContent(headers: Headers, referrer: string, initiatorOrigin?: string, dev?: string): boolean {
  if (initiatorOrigin !== undefined && !isOwnOrigin(initiatorOrigin, dev)) return true
  const sources = [headers.get('origin') ?? '', referrer && referrer !== 'about:client' ? referrer : '', headers.get('referer') ?? '']
  for (const src of sources) {
    if (!src || src === 'null') continue
    if (!isOwnOrigin(src, dev)) return true
  }
  const site = headers.get('sec-fetch-site')
  return site === 'cross-site' && Boolean(headers.get('origin'))
}

/** swyr's own pages: swyr://, DevTools, and in development the renderer's dev server */
function isOwnOrigin(origin: string, dev?: string): boolean {
  if (/^(swyr|devtools):/i.test(origin)) return true
  if (!dev) return false
  try {
    return new URL(origin).origin === new URL(dev).origin
  } catch {
    return false
  }
}

const devUrl = (): string | undefined => process.env.ELECTRON_RENDERER_URL

async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const dev = devUrl()
  // internal pages and their assets are only for swyr itself and for other internal pages: every other requester
  // gets this same answer, before anything is looked up
  const initiator = (request as Request & { initiatorOrigin?: string }).initiatorOrigin
  const refused = (): Response =>
    new Response('Not allowed', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': STATIC_CSP } })
  if (fromWebContent(request.headers, request.referrer, initiator, dev)) return refused()
  const host = url.hostname
  const page = pageFor(host)
  // round 3a: page routes like swyr://styles/<id> (a path without a file extension) serve the page itself
  // round 3b: swyr://note/<id> and swyr://canvas/<id> route a document id to the page
  const routed = Boolean(page) && !/\.[a-z0-9]+$/i.test(url.pathname)
  const isAsset = url.pathname !== '/' && url.pathname !== '' && !url.pathname.endsWith('.html') && !routed && !isDocPagePath(host, url.pathname)
  // a request the engine names no requester for is swyr's own load of a page (a tab, a reload, Back). Everything a page
  // itself asks for names that page, so a file asked for without a requester is refused too
  if (initiator === undefined && isAsset) return refused()
  if (dev) {
    const target = isAsset ? `${dev}${url.pathname}${url.search}` : page ? `${dev}/${page}` : ''
    if (target) return net.fetch(target)
  } else {
    const root = rendererDir()
    if (isAsset) {
      const file = path.normalize(path.join(root, url.pathname))
      if (file.startsWith(root + path.sep)) return net.fetch(pathToFileURL(file).toString())
    } else if (page) {
      const res = await net.fetch(pathToFileURL(path.join(root, page)).toString())
      const headers = new Headers(res.headers)
      headers.set('content-type', 'text/html; charset=utf-8')
      headers.set('content-security-policy', cspFor(host))
      return new Response(res.body, { status: res.status, headers })
    }
  }
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Not found</title><body style="font:15px system-ui;padding:40px;color:#111">lathe could not find <b>${host}${url.pathname.replace(/[<>&]/g, '')}</b></body>`,
    { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': STATIC_CSP } }
  )
}

const handled = new WeakSet<Session>()

export function handleProtocol(ses: Session): void {
  if (handled.has(ses)) return
  handled.add(ses)
  ses.protocol.handle(SCHEME, serve)
}

export function isInternalUrl(url: string): boolean {
  return url.startsWith(`${SCHEME}:`)
}
