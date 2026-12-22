// The parts of chrome.action (browserAction in Manifest V2) the extensions library left out or stubbed:
//  - setIcon with imageData (one ImageData or a dictionary of sizes; the library dropped it in Manifest V3 and needed
//    a canvas in V2): the pixels arrive as width, height and RGBA bytes, are checked (sides of 1 to 128 pixels, bytes
//    matching the size, at most 8 sizes) before anything is decoded, and become the icon the toolbar shows, for every
//    tab or one tab. setIcon with a path goes the same way, so the toolbar shows that too; a path is the extension's
//    own file as Chrome resolves it (relative to the calling page or worker, or a full chrome-extension:// address).
//  - enable / disable, for every tab or one tab, and action.isEnabled: a disabled button shows disabled in the
//    toolbar and a click on it (or its _execute_action key) does nothing (Extensions.openPopup asks isEnabled).
// What an extension set for one tab, here and in the library (badge, title, popup), ends with the tab's page
// (tabValues.ts).
// The library keeps its own copy of the icon (served on crx://extension-icon), updated through its own handler.
import { nativeImage, type Session, type WebContents } from 'electron'
import path from 'node:path'
import { apiHandler, isRecord, type ApiEvent, type LibraryContext, type Router } from './common'
import type { ExtensionApiHost } from './host'
import type { TabValues } from './tabValues'

/** the largest side of an icon given as pixels, and how many sizes one call may give */
export const ICON_MAX_SIDE = 128
const ICON_MAX_SIZES = 8
const ICON_SHOWN = 32

/** the library's own state of the buttons: what it keeps for one tab, per extension */
export interface LibraryActions {
  actionMap?: Map<string, { tabs: Record<number, Record<string, unknown> | undefined> }>
  onUpdate?(): void
}

/** the library's setters, and the fields each one writes */
const LIBRARY_SETTERS: Record<string, string[]> = {
  'browserAction.setBadgeBackgroundColor': ['color'],
  'browserAction.setBadgeText': ['text'],
  'browserAction.setTitle': ['title'],
  'browserAction.setPopup': ['popup'],
  'browserAction.setIcon': ['icon', 'iconModified']
}

interface TabState {
  enabled?: boolean
  iconDataUrl?: string
}

interface ActionState {
  enabled: boolean
  iconDataUrl?: string
  tabs: Map<number, TabState>
}

const ICON_INVALID = 'Icon invalid.'

/** one ImageData as an image, or an error message; nothing is decoded before the size is checked */
export function imageFromPixels(v: unknown): Electron.NativeImage | string {
  if (!isRecord(v)) return ICON_INVALID
  const { width, height } = v
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isInteger(width) || !Number.isInteger(height)) return ICON_INVALID
  if (width < 1 || height < 1 || width > ICON_MAX_SIDE || height > ICON_MAX_SIDE) return `${ICON_INVALID} An icon given as pixels must be 1 to ${ICON_MAX_SIDE} pixels on each side.`
  const raw = v.data
  const bytes = raw instanceof Uint8Array ? raw : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : null
  if (!bytes || bytes.length !== width * height * 4) return ICON_INVALID
  // ImageData is RGBA, not premultiplied; the engine's bitmaps are BGRA, premultiplied
  const out = Buffer.alloc(bytes.length)
  for (let i = 0; i < bytes.length; i += 4) {
    const a = bytes[i + 3]
    out[i] = Math.round((bytes[i + 2] * a) / 255)
    out[i + 1] = Math.round((bytes[i + 1] * a) / 255)
    out[i + 2] = Math.round((bytes[i] * a) / 255)
    out[i + 3] = a
  }
  const img = nativeImage.createFromBitmap(out, { width, height })
  return img.isEmpty() ? ICON_INVALID : img
}

/**
 * the file a setIcon path names: a full address of the extension's own files (the preload resolves a relative path
 * against the calling page or worker, as Chrome does), or a path from the extension's root. Never a file outside the
 * extension, another extension's file or a web address: null.
 */
export function iconFile(ext: { id: string; path: string }, file: string): string | null {
  let rel = file
  if (/^[a-z][a-z0-9+.-]*:/i.test(file)) {
    let u: URL
    try {
      u = new URL(file)
    } catch {
      return null
    }
    if (u.protocol !== 'chrome-extension:' || u.host !== ext.id) return null
    try {
      rel = decodeURIComponent(u.pathname)
    } catch {
      return null
    }
  }
  const root = path.resolve(ext.path)
  const abs = path.resolve(root, rel.replace(/^\/+/, ''))
  return abs.startsWith(root + path.sep) ? abs : null
}

/** the size of a dictionary of icons closest to what the toolbar draws */
function pickSize<T>(sizes: Array<[number, T]>): T | undefined {
  return [...sizes].sort((a, b) => Math.abs(a[0] - ICON_SHOWN) - Math.abs(b[0] - ICON_SHOWN))[0]?.[1]
}

const toolbarIcon = (img: Electron.NativeImage): string => img.resize({ width: ICON_SHOWN, height: ICON_SHOWN, quality: 'best' }).toDataURL()

export class ActionApi {
  private readonly bySession = new Map<Session, Map<string, ActionState>>()

  constructor(
    private readonly host: ExtensionApiHost,
    private readonly tabValues: TabValues
  ) {}

  private state(ses: Session, extensionId: string): ActionState {
    let all = this.bySession.get(ses)
    if (!all) this.bySession.set(ses, (all = new Map()))
    let s = all.get(extensionId)
    if (!s) all.set(extensionId, (s = { enabled: true, tabs: new Map() }))
    return s
  }

  /** whether the extension's toolbar button works on a tab (its own state for the tab, else its global one) */
  isEnabled(ses: Session, extensionId: string, tabId?: number): boolean {
    const s = this.bySession.get(ses)?.get(extensionId)
    if (!s) return true
    const t = tabId !== undefined ? s.tabs.get(tabId)?.enabled : undefined
    return t ?? s.enabled
  }

  /** the icon the extension set for every tab, for the toolbar (undefined: its manifest icon) */
  iconFor(ses: Session, extensionId: string): string | undefined {
    return this.bySession.get(ses)?.get(extensionId)?.iconDataUrl
  }

  /** the extension disabled its button for every tab */
  globallyDisabled(ses: Session, extensionId: string): boolean {
    return this.bySession.get(ses)?.get(extensionId)?.enabled === false
  }

  install(ctx: LibraryContext, library: LibraryActions | undefined): void {
    const r = ctx.router
    this.endLibraryValues(ctx, library)
    const ses = ctx.session
    apiHandler(r, 'action.swyrSetIcon', (e, details) => this.setIcon(e, ctx, details))
    apiHandler(r, 'action.swyrEnable', (e, tabId) => this.setEnabled(e, ctx, tabId, true))
    apiHandler(r, 'action.swyrDisable', (e, tabId) => this.setEnabled(e, ctx, tabId, false))
    apiHandler(r, 'action.swyrIsEnabled', (e, tabId) => {
      this.needsAction(e)
      const id = this.tabIdOf(ctx, tabId)
      return this.isEnabled(ses, e.extension.id, id)
    })
    ses.extensions.on('extension-unloaded', (_e, ext) => {
      const s = this.bySession.get(ses)?.get(ext.id)
      if (!s) return
      this.bySession.get(ses)?.delete(ext.id)
      for (const tabId of s.tabs.keys()) this.showTab(ctx, ext.id, tabId)
      this.host.changed()
    })
  }

  /** Chrome offers the API only to extensions that declare the button */
  private needsAction(e: ApiEvent): void {
    const m = e.extension.manifest as { manifest_version?: number; action?: unknown; browser_action?: unknown }
    if (!(m.manifest_version === 2 ? m.browser_action : m.action)) throw new Error('The extension has no toolbar action.')
  }

  /** a tab id given to an action call: undefined for every tab; a tab of this profile, else an error */
  private tabIdOf(ctx: LibraryContext, tabId: unknown): number | undefined {
    if (tabId === undefined || tabId === null) return undefined
    const wc = typeof tabId === 'number' ? ctx.store.getTabById(tabId) : undefined
    if (!wc || wc.isDestroyed()) throw new Error(`No tab with id: ${String(tabId)}.`)
    return tabId as number
  }

  /** a field an extension set for one tab: it goes with the tab's page */
  private endWithPage(ctx: LibraryContext, extensionId: string, tabId: number, field: keyof TabState): void {
    const wc = ctx.store.getTabById(tabId)
    if (!wc) return
    this.tabValues.set(wc, `${extensionId}:${field}`, () => {
      const tabs = this.bySession.get(ctx.session)?.get(extensionId)?.tabs
      const t = tabs?.get(tabId)
      if (!tabs || !t) return
      delete t[field]
      if (t.enabled === undefined && !t.iconDataUrl) tabs.delete(tabId)
      this.showTab(ctx, extensionId, tabId)
      this.host.changed()
    })
  }

  /** the library keeps what its setters set for a tab until the tab closes: it goes with the tab's page too */
  private endLibraryValues(ctx: LibraryContext, library: LibraryActions | undefined): void {
    const handlers = (ctx.router as Router & { handlers?: Map<string, { callback: (ev: ApiEvent, ...a: unknown[]) => unknown }> }).handlers
    for (const [name, fields] of Object.entries(LIBRARY_SETTERS)) {
      const h = handlers?.get(name)
      if (!h) continue
      const orig = h.callback
      h.callback = (e, details, ...a) => {
        const tabId = isRecord(details) && typeof details.tabId === 'number' ? details.tabId : undefined
        const wc = tabId === undefined ? undefined : ctx.store.getTabById(tabId)
        const id = e.extension?.id
        if (wc && id && tabId !== undefined) {
          this.tabValues.set(wc, `${id}:${name}`, () => {
            const tabs = library?.actionMap?.get(id)?.tabs
            const tab = tabs?.[tabId]
            if (!tabs || !tab) return
            for (const f of fields) delete tab[f]
            // the library's getters look at what is set for every tab only while the tab has no record at all
            if (!Object.keys(tab).length) delete tabs[tabId]
            library?.onUpdate?.()
          })
        }
        return orig(e, details, ...a)
      }
    }
  }

  /** what the shell shows for one tab of the extension's button */
  private showTab(ctx: LibraryContext, extensionId: string, tabId: number): void {
    const wc: WebContents | undefined = ctx.store.getTabById(tabId)
    if (!wc || wc.isDestroyed()) return
    const tabState = this.bySession.get(ctx.session)?.get(extensionId)?.tabs.get(tabId)
    const rt = { ...(this.tabRuntime.get(wc) ?? {}) }
    if (tabState && (tabState.enabled !== undefined || tabState.iconDataUrl)) rt[extensionId] = { ...tabState }
    else delete rt[extensionId]
    this.tabRuntime.set(wc, rt)
    this.host.setTabRuntime(wc, { extensionActions: Object.keys(rt).length ? rt : undefined })
  }

  /** per tab: what every extension set for it (the shell reads it from the tab's runtime) */
  private readonly tabRuntime = new WeakMap<WebContents, Record<string, TabState>>()

  private tabEntry(ctx: LibraryContext, extensionId: string, tabId: number): TabState {
    const s = this.state(ctx.session, extensionId)
    let t = s.tabs.get(tabId)
    if (!t) s.tabs.set(tabId, (t = {}))
    return t
  }

  private setEnabled(e: ApiEvent, ctx: LibraryContext, tabId: unknown, enabled: boolean): undefined {
    this.needsAction(e)
    const id = this.tabIdOf(ctx, tabId)
    if (id === undefined) this.state(ctx.session, e.extension.id).enabled = enabled
    else {
      this.tabEntry(ctx, e.extension.id, id).enabled = enabled
      this.endWithPage(ctx, e.extension.id, id, 'enabled')
      this.showTab(ctx, e.extension.id, id)
    }
    this.host.changed()
    return undefined
  }

  /**
   * setIcon: { imageData: pixels or { size: pixels } } or { path: string or { size: string } }, with an optional
   * tabId. The toolbar shows the size nearest to what it draws; the library gets every size as a data URL.
   */
  private async setIcon(e: ApiEvent, ctx: LibraryContext, details: unknown): Promise<undefined> {
    this.needsAction(e)
    if (!isRecord(details)) throw new Error(ICON_INVALID)
    const tabId = this.tabIdOf(ctx, details.tabId)
    let shown: Electron.NativeImage | undefined
    const forLibrary: Record<string, unknown> = {}
    if (details.imageData !== undefined && details.imageData !== null) {
      const d = details.imageData
      // one ImageData has a width; a dictionary has sizes for keys
      if (isRecord(d) && 'width' in d) {
        const img = imageFromPixels(d)
        if (typeof img === 'string') throw new Error(img)
        shown = img
        forLibrary.imageData = img.toDataURL()
      } else if (isRecord(d)) {
        const entries = Object.entries(d)
        if (!entries.length || entries.length > ICON_MAX_SIZES) throw new Error(ICON_INVALID)
        const decoded: Array<[number, Electron.NativeImage]> = []
        for (const [k, v] of entries) {
          const size = Number(k)
          if (!Number.isInteger(size) || size < 1 || size > ICON_MAX_SIDE) throw new Error(ICON_INVALID)
          const img = imageFromPixels(v)
          if (typeof img === 'string') throw new Error(img)
          decoded.push([size, img])
        }
        shown = pickSize(decoded)
        forLibrary.imageData = Object.fromEntries(decoded.map(([k, img]) => [String(k), img.toDataURL()]))
      } else throw new Error(ICON_INVALID)
    } else if (typeof details.path === 'string' || isRecord(details.path)) {
      const p = details.path
      const entries: Array<[number, unknown]> = typeof p === 'string' ? [[ICON_SHOWN, p]] : Object.entries(p).map(([k, v]) => [Number(k), v])
      if (!entries.length || entries.length > ICON_MAX_SIZES) throw new Error(ICON_INVALID)
      // every path must name a file of the extension; the size nearest what the toolbar draws is read
      const files: Array<[number, string]> = []
      for (const [size, v] of entries) {
        const abs = typeof v === 'string' ? iconFile(e.extension, v) : null
        if (!abs) throw new Error(ICON_INVALID)
        files.push([size, abs])
      }
      const img = nativeImage.createFromPath(pickSize(files)!)
      if (img.isEmpty()) throw new Error('Failed to set icon: the image could not be read.')
      shown = img
      // the library takes paths from the extension's root
      const root = path.resolve(e.extension.path)
      const fromRoot = (abs: string): string => path.relative(root, abs).split(path.sep).join('/')
      forLibrary.path = typeof p === 'string' ? fromRoot(files[0][1]) : Object.fromEntries(files.map(([k, abs]) => [String(k), fromRoot(abs)]))
    } else throw new Error(ICON_INVALID)
    const dataUrl = shown ? toolbarIcon(shown) : undefined
    if (tabId === undefined) this.state(ctx.session, e.extension.id).iconDataUrl = dataUrl
    else {
      this.tabEntry(ctx, e.extension.id, tabId).iconDataUrl = dataUrl
      this.endWithPage(ctx, e.extension.id, tabId, 'iconDataUrl')
      this.showTab(ctx, e.extension.id, tabId)
    }
    // the library's copy (its crx://extension-icon answers)
    const lib = (ctx.router as Router & { handlers?: Map<string, { callback: (ev: unknown, ...a: unknown[]) => unknown }> }).handlers?.get('browserAction.setIcon')
    try {
      await lib?.callback(e, { ...forLibrary, ...(tabId !== undefined ? { tabId } : {}) })
    } catch {
      /* the toolbar has it either way */
    }
    this.host.changed()
    return undefined
  }
}
