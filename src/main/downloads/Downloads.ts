// Downloads: will-download on every profile session, saved straight into the downloads folder (no dialog),
// progress kept as runtime state for the sidebar panel. swyr never opens a download by itself: files open only
// from the panel, and files that run code (dmg, pkg, app, sh, command, js, jar...) are flagged and ask first.
import { app, type DownloadItem, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { DownloadEntry } from '@shared/types'
import { newId } from '../util/id'
import { isDangerousDownload } from '../security/urlPolicy'

/** who a session belongs to, for tagging its downloads */
export interface DownloadOrigin {
  profileId: string
  incognito: boolean
}

export interface DownloadsHost {
  directory(): string | undefined
  changed(): void
}

/** a free file name in dir: "name.ext", then "name (1).ext", ... */
export function uniquePath(dir: string, filename: string, exists: (p: string) => boolean = fs.existsSync): string {
  const clean = filename.replace(/[/\\:]/g, '_').replace(/^\.+/, '') || 'download'
  const ext = path.extname(clean)
  const base = clean.slice(0, clean.length - ext.length)
  let candidate = path.join(dir, clean)
  for (let i = 1; exists(candidate) && i < 1000; i++) candidate = path.join(dir, `${base} (${i})${ext}`)
  return candidate
}

let current: Downloads | null = null
/** the app's downloads list, for Save Link As in the page menu */
export function useDownloads(d: Downloads): void {
  current = d
}

/** Save Link As: the link downloads through the normal path, and the person picks where (test runs: the folder) */
export function saveLinkAs(wc: WebContents, url: string): boolean {
  if (!current || wc.isDestroyed()) return false
  current.askWhere.set(url, Date.now())
  wc.downloadURL(url)
  return true
}

export class Downloads {
  readonly list: DownloadEntry[] = []
  private readonly items = new Map<string, DownloadItem>()
  private readonly sessions = new WeakSet<Session>()
  /** links the person chose Save Link As for, and when: their download asks where to save */
  readonly askWhere = new Map<string, number>()

  constructor(private readonly host: DownloadsHost) {}

  directory(): string {
    return this.host.directory() || app.getPath('downloads')
  }

  attach(ses: Session, origin?: DownloadOrigin): void {
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    ses.on('will-download', (_event, item) => this.track(item, origin))
  }

  /**
   * the downloads one window may list: a private window sees only its own profile's private downloads, every
   * other window only the regular ones
   */
  visibleTo(viewer: { incognito: boolean; profileId: string } | undefined): DownloadEntry[] {
    if (!viewer) return this.list
    return this.list.filter((d) => (viewer.incognito ? d.incognito === true && d.profileId === viewer.profileId : d.incognito !== true))
  }

  /** a private window closed: its downloads leave the list (finished files stay on disk, unfinished ones stop) */
  forgetProfile(profileId: string): number {
    const gone = this.list.filter((d) => d.incognito && d.profileId === profileId)
    if (!gone.length) return 0
    for (const d of gone) {
      const item = this.items.get(d.id)
      if (item && d.state === 'progressing') item.cancel()
      this.items.delete(d.id)
    }
    const keep = this.list.filter((d) => !gone.includes(d))
    this.list.splice(0, this.list.length, ...keep)
    this.host.changed()
    return gone.length
  }

  private track(item: DownloadItem, origin?: DownloadOrigin): void {
    const dir = this.directory()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* setSavePath reports the failure through 'done' */
    }
    const savePath = uniquePath(dir, item.getFilename())
    const first = item.getURLChain()[0] ?? item.getURL()
    const asked = this.askWhere.get(first)
    this.askWhere.delete(first)
    const saveAs = asked !== undefined && Date.now() - asked < 60_000
    // Save Link As: Electron's save panel on the window, starting in the downloads folder; test runs never show it
    if (saveAs && process.env.SWYR_TEST !== '1') item.setSaveDialogOptions({ defaultPath: savePath })
    else item.setSavePath(savePath)
    const entry: DownloadEntry = {
      id: newId('dl'),
      filename: path.basename(savePath),
      url: item.getURL().startsWith('data:') ? item.getURL().slice(0, 64) : item.getURL(),
      path: savePath,
      state: 'progressing',
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
      startedAt: Date.now(),
      dangerous: isDangerousDownload(path.basename(savePath)),
      ...(origin ? { profileId: origin.profileId } : {}),
      ...(origin?.incognito ? { incognito: true } : {}),
      ...(saveAs ? { saveAs: true } : {})
    }
    this.list.unshift(entry)
    this.items.set(entry.id, item)
    item.on('updated', (_e, state) => {
      entry.receivedBytes = item.getReceivedBytes()
      entry.totalBytes = item.getTotalBytes()
      entry.state = state === 'interrupted' ? 'interrupted' : 'progressing'
      this.host.changed()
    })
    item.once('done', (_e, state) => {
      entry.receivedBytes = item.getReceivedBytes()
      entry.totalBytes = item.getTotalBytes() || entry.receivedBytes
      entry.path = item.getSavePath() || entry.path
      entry.filename = path.basename(entry.path)
      entry.dangerous = isDangerousDownload(entry.filename)
      entry.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
      this.items.delete(entry.id)
      this.host.changed()
    })
    this.host.changed()
  }

  get(id: string): DownloadEntry | undefined {
    return this.list.find((d) => d.id === id)
  }

  /** downloads the network cut: resume the ones Chromium can continue (the server keeps the file); returns how many */
  resumeInterrupted(): number {
    let n = 0
    for (const d of this.list) {
      const item = this.items.get(d.id)
      if (d.state !== 'interrupted' || !item || item.getState() !== 'interrupted' || !item.canResume()) continue
      item.resume()
      n++
    }
    return n
  }

  cancel(id: string): boolean {
    const item = this.items.get(id)
    if (!item) return false
    item.cancel()
    return true
  }

  /** remove finished entries from the list (files stay on disk) */
  clear(viewer?: { incognito: boolean; profileId: string }): number {
    const mine = new Set(this.visibleTo(viewer))
    const keep = this.list.filter((d) => d.state === 'progressing' || !mine.has(d))
    const removed = this.list.length - keep.length
    this.list.splice(0, this.list.length, ...keep)
    this.host.changed()
    return removed
  }
}
