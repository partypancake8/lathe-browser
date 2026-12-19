// Downloads: will-download on every profile session, saved straight into the downloads folder, or asking where for each
// download when the person turned that on in Settings (and for Save Link As); progress kept as runtime state for the
// sidebar panel, where a failed or cancelled download can be retried. swyr never opens a download by itself: files open only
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
  /** Settings: ask where to save each download */
  askEachTime?(): boolean
}

/**
 * paths given to downloads still under way: the file appears only when a download ends, so a second download of the
 * same name that starts meanwhile must not be given the same path (it would replace the first one's file)
 */
const reserved = new Set<string>()
const takenOrReserved = (p: string): boolean => reserved.has(path.resolve(p)) || fs.existsSync(p)

/** hold a path for a download under way; returns the function that lets it go (once) */
export function reservePath(p: string): () => void {
  const key = path.resolve(p)
  reserved.add(key)
  let held = true
  return () => {
    if (held) reserved.delete(key)
    held = false
  }
}

/** a free file name in dir: "name.ext", then "name (1).ext", ... (a path held by a download under way is not free) */
export function uniquePath(dir: string, filename: string, exists: (p: string) => boolean = takenOrReserved): string {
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

/**
 * what an extension asked for one download (chrome.downloads.download), matched to the download by its address:
 * filename, a path inside the downloads folder (already checked: relative, no `..`, no reserved names); conflict,
 * what happens when that file exists (uniquify by default, never a silent overwrite); saveAs, the person picks where;
 * shownUrl, the address to list when the download itself runs from a local copy (a POST body)
 */
export interface RequestedDownload {
  url: string
  filename?: string
  conflict?: 'uniquify' | 'overwrite' | 'prompt'
  saveAs?: boolean
  shownUrl?: string
}
const requested: Array<RequestedDownload & { at: number }> = []
/** how long an extension's request waits for its download to start */
const REQUEST_MS = 20_000

/** an extension's download is about to start: track() takes what it asked for; returns a function that withdraws it */
export function requestDownload(r: RequestedDownload): () => void {
  const entry = { ...r, at: Date.now() }
  requested.push(entry)
  return () => {
    const i = requested.indexOf(entry)
    if (i >= 0) requested.splice(i, 1)
  }
}

function takeRequested(url: string): RequestedDownload | undefined {
  const now = Date.now()
  for (let i = requested.length - 1; i >= 0; i--) if (now - requested[i].at > REQUEST_MS) requested.splice(i, 1)
  const i = requested.findIndex((r) => r.url === url)
  return i >= 0 ? requested.splice(i, 1)[0] : undefined
}

/**
 * the folder an extension's filename puts its file in, inside the downloads folder: each folder on the way is checked
 * before anything is made, and one that is a link (or anything else) leading out of the downloads folder stops it.
 * With create, missing folders are made, one at a time, after their parent was checked. Null when it would leave.
 */
function folderInside(dir: string, filename: string, create: boolean): string | null {
  let root: string
  try {
    root = fs.realpathSync(dir)
  } catch {
    return null
  }
  const within = (p: string): boolean => p === root || p.startsWith(root + path.sep)
  // cur: the real folder reached so far (checked); shown: the same folder as a path under `dir`
  let cur = root
  let shown = dir
  for (const part of filename.split('/').slice(0, -1)) {
    if (!part || part === '.' || part === '..') return null
    const next = path.join(cur, part)
    let st: fs.Stats | null
    try {
      st = fs.lstatSync(next)
    } catch {
      st = null
    }
    if (st?.isSymbolicLink()) {
      let real: string
      try {
        real = fs.realpathSync(next)
      } catch {
        return null
      }
      if (!within(real) || !fs.statSync(real).isDirectory()) return null
      cur = real
      shown = path.join(shown, part)
      continue
    }
    if (st && !st.isDirectory()) return null
    if (!st) {
      // nothing below a missing folder exists yet: the rest stays inside
      if (!create) return path.join(shown, part)
      try {
        fs.mkdirSync(next)
      } catch {
        return null
      }
    }
    cur = next
    shown = path.join(shown, part)
  }
  return shown
}

/**
 * why an extension's filename may not be used in the downloads folder now (a folder on its path is a link leading
 * out of it), or null
 */
export function requestedFilenameRefusal(filename: string): string | null {
  const dir = current?.directory()
  if (!dir) return null
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    return null
  }
  return folderInside(dir, filename, false) === null ? 'Invalid filename' : null
}

/**
 * where an extension's download goes: its filename inside the downloads folder (folders made as needed), a free name
 * unless it asked to overwrite a plain file; anything that would land outside the folder falls back to a free name
 * in the folder itself
 */
export function requestedSavePath(dir: string, r: RequestedDownload, fallback: string): string {
  if (!r.filename) return uniquePath(dir, fallback)
  const name = path.basename(r.filename)
  const parent = folderInside(dir, r.filename, true)
  if (!parent) return uniquePath(dir, name)
  const target = path.join(parent, name)
  // overwrite replaces a file that is there, never the file of another download still under way
  if (r.conflict === 'overwrite' && !reserved.has(path.resolve(target))) {
    try {
      // only a plain file is replaced, never a folder or a link
      if (fs.lstatSync(target).isFile()) return target
    } catch {
      return target
    }
  }
  return uniquePath(parent, path.basename(target))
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
  /** where each download came from (its session and full address), for Retry */
  private readonly sources = new Map<string, { ses: Session; url: string }>()
  /** links the person chose Save Link As for, and when: their download asks where to save */
  readonly askWhere = new Map<string, number>()

  constructor(private readonly host: DownloadsHost) {}

  directory(): string {
    return this.host.directory() || app.getPath('downloads')
  }

  attach(ses: Session, origin?: DownloadOrigin): void {
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    ses.on('will-download', (_event, item) => this.track(item, origin, ses))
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
      this.sources.delete(d.id)
    }
    const keep = this.list.filter((d) => !gone.includes(d))
    this.list.splice(0, this.list.length, ...keep)
    this.host.changed()
    return gone.length
  }

  private track(item: DownloadItem, origin: DownloadOrigin | undefined, ses: Session): void {
    const dir = this.directory()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* setSavePath reports the failure through 'done' */
    }
    const first = item.getURLChain()[0] ?? item.getURL()
    // an extension's download: its file name, conflict rule and save flow (and the dangerous-file rules below)
    const ext = takeRequested(first)
    const savePath = ext ? requestedSavePath(dir, ext, item.getFilename()) : uniquePath(dir, item.getFilename())
    const asked = this.askWhere.get(first)
    this.askWhere.delete(first)
    const saveAs = (asked !== undefined && Date.now() - asked < 60_000) || this.host.askEachTime?.() === true || ext?.saveAs === true || ext?.conflict === 'prompt'
    // Save Link As, or every download with "Ask where to save each file" on: Electron's save panel on the window,
    // starting in the downloads folder; test runs never show it (they save into the folder and record saveAs)
    if (saveAs && process.env.SWYR_TEST !== '1') item.setSaveDialogOptions({ defaultPath: savePath })
    else item.setSavePath(savePath)
    const entry: DownloadEntry = {
      id: newId('dl'),
      filename: path.basename(savePath),
      url: ext?.shownUrl ?? (item.getURL().startsWith('data:') ? item.getURL().slice(0, 64) : item.getURL()),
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
    // the path is held until the download ends, however it ends
    const release = reservePath(savePath)
    this.list.unshift(entry)
    this.items.set(entry.id, item)
    // Retry asks for the address the download started from, not where its redirects ended (often a short-lived link)
    this.sources.set(entry.id, { ses, url: first })
    item.on('updated', (_e, state) => {
      entry.receivedBytes = item.getReceivedBytes()
      entry.totalBytes = item.getTotalBytes()
      entry.state = state === 'interrupted' ? 'interrupted' : 'progressing'
      this.host.changed()
    })
    item.once('done', (_e, state) => {
      release()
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

  /**
   * Retry from the panel: a download Chromium can continue (the server keeps the file and the part is on disk) goes on
   * where it stopped; any other failed or cancelled one starts again from its address in the same profile, as a new
   * row in place of the old one. Returns how, or false when there is nothing to retry.
   */
  retry(id: string): 'resumed' | 'restarted' | false {
    const d = this.get(id)
    if (!d || (d.state !== 'interrupted' && d.state !== 'cancelled')) return false
    const item = this.items.get(id)
    if (d.state === 'interrupted' && item && item.getState() === 'interrupted' && item.canResume()) {
      item.resume()
      return 'resumed'
    }
    const src = this.sources.get(id)
    if (!src || !/^(https?|ftp):/i.test(src.url)) return false
    if (item && item.getState() === 'interrupted') item.cancel()
    this.items.delete(id)
    this.sources.delete(id)
    const i = this.list.indexOf(d)
    if (i >= 0) this.list.splice(i, 1)
    src.ses.downloadURL(src.url)
    this.host.changed()
    return 'restarted'
  }

  cancel(id: string): boolean {
    const item = this.items.get(id)
    if (!item) return false
    item.cancel()
    return true
  }

  /** remove finished entries from the list (files stay on disk) */
  /** finished downloads leave the list (the files stay); with `from`, only those started since then (ms) */
  clear(viewer?: { incognito: boolean; profileId: string }, from?: number): number {
    const mine = new Set(this.visibleTo(viewer))
    const keep = this.list.filter((d) => d.state === 'progressing' || !mine.has(d) || (from !== undefined && d.startedAt < from))
    for (const d of this.list) if (!keep.includes(d)) this.sources.delete(d.id)
    const removed = this.list.length - keep.length
    this.list.splice(0, this.list.length, ...keep)
    this.host.changed()
    return removed
  }
}
