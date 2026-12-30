// Downloads: will-download on every profile session, saved into the downloads folder, or asking where for each
// download when the person turned that on in Settings (and for Save Link As). A download is written under a hidden name and
// moved to its place once it is whole; a file that is there by then stays, unless it is the very file the person chose to
// replace or an extension asked to overwrite. Progress kept as runtime state for the
// sidebar panel, where a failed or cancelled download can be retried. swyr never opens a download by itself: files open only
// from the panel, and files that run code (dmg, pkg, app, sh, command, js, jar...) are flagged and ask first.
import { app, dialog, type BaseWindow, type DownloadItem, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import type { DownloadEntry } from '@shared/types'
import { newId } from '../util/id'
import { onQuitCleanup } from '../util/QuitCleanup'
import { appQuitting } from '../util/QuitGuard'
import { runStep } from '../util/errorLog'
import { isDangerousDownload, trimHiddenTail } from '../security/urlPolicy'
import { classify } from '../security/IpcGuard'
import { fitName, isReserved, isTaken, pathKey, reservePath, uniquePath } from './fileNames'
import { fileHead, isPageName, startsAsPage } from './content'
import { quarantineFile, quarantineFileNow, type MarkResult } from './quarantine'
import { panelOpens } from '../windows/NativePanels'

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

let current: Downloads | null = null
/** the app's downloads list, for Save Link As in the page menu */
export function useDownloads(d: Downloads): void {
  current = d
}
export const theDownloads = (): Downloads | null => current

/**
 * what an extension asked for one download (chrome.downloads.download): filename, a path inside the downloads folder
 * (already checked: relative, no `..`, no reserved names); conflict, what happens when that file exists (uniquify by
 * default, never a silent overwrite); saveAs, the person picks where; shownUrl, the address to list when the download
 * itself runs from a local copy (a POST body); session, the profile session the extension starts it in
 */
export interface RequestedDownload {
  url: string
  filename?: string
  conflict?: 'uniquify' | 'overwrite' | 'prompt'
  saveAs?: boolean
  shownUrl?: string
  session?: Session
  /**
   * every address the download may pass through (its redirects, each one checked before it starts): a download whose
   * own redirect chain has any other address is cancelled before it is written anywhere
   */
  chain?: string[]
}

/** an extension's download went through an address that was not checked before it started */
export function leftCheckedChain(item: DownloadItem, chain: string[] | undefined): boolean {
  return Boolean(chain) && item.getURLChain().some((u) => !chain?.includes(u))
}
const requested: Array<RequestedDownload & { at: number }> = []
/** how long an extension's request waits for its download to start */
const REQUEST_MS = 20_000
/**
 * how long a Retry waits for its server's answer before its row comes back as failed; an answer that comes after that
 * is refused. A test run may shorten it.
 */
const retryWaitMs = (): number => (process.env.SWYR_TEST === '1' && Number(process.env.SWYR_TEST_RETRY_WAIT_MS)) || 5 * 60_000

/** an extension's download is about to start: track() takes what it asked for; returns a function that withdraws it */
export function requestDownload(r: RequestedDownload): () => void {
  const entry = { ...r, at: Date.now() }
  requested.push(entry)
  return () => {
    const i = requested.indexOf(entry)
    if (i >= 0) requested.splice(i, 1)
  }
}

/**
 * the extension request a download belongs to, matched exactly: an extension starts its download on the profile
 * session itself (no page), so a download a page started (it has a page) never takes a request, whatever its address;
 * then the same session (when the request names it) and the same address, oldest request first. The only other
 * session-level downloads, swyr's own Retry, are told apart before this.
 */
function takeRequested(url: string, ses: Session, page: WebContents | null | undefined): RequestedDownload | undefined {
  const now = Date.now()
  for (let i = requested.length - 1; i >= 0; i--) if (now - requested[i].at > REQUEST_MS) requested.splice(i, 1)
  if (page) return undefined
  const i = requested.findIndex((r) => r.url === url && (!r.session || r.session === ses))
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
  const parts = filename.split('/').slice(0, -1)
  if (parts.some((x) => !x || x === '.' || x === '..')) return null
  for (const [i, part] of parts.entries()) {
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
        if (!within(real) || !fs.statSync(real).isDirectory()) return null
      } catch {
        return null
      }
      cur = real
      shown = path.join(shown, part)
      continue
    }
    if (st && !st.isDirectory()) return null
    if (!st) {
      // nothing below a missing folder exists yet: the rest stays inside
      if (!create) return path.join(shown, ...parts.slice(i))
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
 * in the folder itself. Without create (a save panel still to be answered) nothing is made: the path is where the
 * file would go. older: which file is there now that it asked to overwrite (plainStamp), '' for none.
 */
function requestedPlace(dir: string, r: RequestedDownload, fallback: string, create: boolean): { path: string; older: string } {
  if (!r.filename) return { path: uniquePath(dir, fallback), older: '' }
  const asked = trimHiddenTail(path.basename(r.filename)) || 'download'
  const name = fitName(asked)
  const parent = folderInside(dir, r.filename, create)
  if (!parent) return { path: uniquePath(dir, name), older: '' }
  const target = path.join(parent, name)
  // overwrite replaces a file that is there, never the file of another download still under way, nor one that only has
  // the name this one was shortened to (the extension did not ask for that file), nor a folder or a link
  if (r.conflict === 'overwrite' && name === asked && !isReserved(target)) {
    const older = plainStamp(target)
    if (older || !isTaken(target)) return { path: target, older }
  }
  return { path: uniquePath(parent, path.basename(target)), older: '' }
}

/** Save Link As: the link downloads through the normal path, and the person picks where (test runs: the folder) */
export function saveLinkAs(wc: WebContents, url: string): boolean {
  if (!current || wc.isDestroyed()) return false
  current.askFor(wc.session, url)
  wc.downloadURL(url)
  return true
}

/** how long after Save Link As the download of its address still asks where to save */
const ASK_WHERE_MS = 60_000

/**
 * a download that asks where to save is refused when more than this many are in its window's queue already, the one on
 * screen included. For downloads that ask without a window, those moved there from a closed window (askWithoutWindow) are
 * not counted
 */
export const SAVE_PANELS_WAITING = 3

/**
 * test runs never show a save panel: by default the answer is the suggested path, at once (as before); with hold on,
 * each panel waits in its window's queue as a real one would, until answer() gives the oldest one on screen its
 * answer ('save': the suggested path, a path, or null for Cancel)
 */
export const saveAsTest = {
  hold: false,
  /** every panel of a test run so far (noteTestPanel): its window (0: none), the file it suggested, and its answer once given */
  log: [] as Array<{ window: number; suggested: string; answer?: string | null; refused?: boolean }>,
  /** the panels on screen now (held), oldest first */
  open: [] as Array<{ window: number; suggested: string; resolve: (a: string | null) => void }>,
  /** answer the oldest panel on screen: 'save' (its suggested path), a path, or null (Cancel); false when none is up */
  answer(a: 'save' | string | null): boolean {
    const p = saveAsTest.open.shift()
    if (!p) return false
    p.resolve(a === 'save' ? p.suggested : a)
    return true
  },
  /** puts a stand-in panel up; takeDown: it is gone without an answer, as a panel goes with its window */
  show(window: number, suggested: string): { answer: Promise<string | null>; takeDown: () => void } {
    let resolve: (a: string | null) => void = () => undefined
    const answer = new Promise<string | null>((r) => (resolve = r))
    const p = { window, suggested, resolve }
    saveAsTest.open.push(p)
    return {
      answer,
      takeDown: () => {
        const i = saveAsTest.open.indexOf(p)
        if (i >= 0) saveAsTest.open.splice(i, 1)
      }
    }
  }
}

/** the log is kept in test runs only: file names and chosen paths are not collected in real use */
function noteTestPanel(entry: (typeof saveAsTest.log)[number]): void {
  if (process.env.SWYR_TEST === '1') saveAsTest.log.push(entry)
}

/** the system's save panel, on a window or on its own; null: cancelled. (Not async: one left open would keep the window) */
function showSavePanel(win: BaseWindow | null, defaultPath: string): Promise<string | null> {
  const shown = win ? dialog.showSaveDialog(win as Electron.BrowserWindow, { defaultPath }) : dialog.showSaveDialog({ defaultPath })
  return shown.then((r) => (r.canceled || !r.filePath ? null : r.filePath))
}

/** a panel still up this long after its window's close event was not ended by it: a path it gives later is the person's */
const PANEL_END_MS = 5000

/** how long a quit is held for the answer of a panel whose window it closed */
const QUIT_ANSWER_MS = 250

/** in place of a panel's answer: its window closed first */
const CLOSED = Symbol('window closed')

/** a download waiting for its save panel's answer: it runs meanwhile into a hidden file that is moved once answered */
interface SaveQuestion {
  item: DownloadItem
  entry: DownloadEntry
  /** the path the panel suggests (its folders are made only when that path is the answer) */
  suggested: string
  /** the downloads folder it was made for */
  dir: string
  ext?: RequestedDownload
  fallback: string
  /** where the file is written, and where it is until it has its name */
  hidden: string
  win: BaseWindow | null
  key: BaseWindow | 'app'
  /** null: cancelled; undefined: not answered yet */
  target?: string | null
  /** the file that was at the path as the panel was answered with it (plainStamp): the one file it may replace; '' for none */
  older?: string
  /** it waited behind the panel of a window that closed: asked about without a window, and not counted for SAVE_PANELS_WAITING */
  moved?: boolean
  /** the name a free one is made from, once answered: the one chosen, or the download's own without a number swyr gave it, when that was suggested */
  name?: string
  release: () => void
  /** lets go of the suggested path, held until the answer so that no other download takes or suggests it */
  releaseSuggested: () => void
  /** the finished hidden file is being marked as downloaded */
  marking?: Promise<MarkResult>
  /** answered and finished, but its file is not being moved to its place yet: cancelWaiting can still stop it */
  stoppable?: boolean
  /** where the file is copied to on another disk, until it has its name there */
  copy?: string
  /** the file is in its place, but its hidden name could not be removed then: this path */
  second?: string
  /** the file is where it stays */
  settled?: boolean
  /** swyr quits: placeNow sees to the file */
  left?: boolean
  log: (typeof saveAsTest.log)[number]
}

/**
 * its panel was answered, or is not shown any more. The question can outlive its window: the download's own listeners refer
 * to it, and the downloads extensions are told of (extensions/api/misc.ts) keep the download
 */
function letGoOfWindow(q: SaveQuestion): void {
  q.win = null
  q.key = 'app'
}

/** whether a finished download was refused (or could not be put in its place): the engine still calls it completed */
const refusals = new WeakMap<DownloadItem, () => boolean>()
/** the engine completed it, but swyr did not keep the file: to extensions it is an interrupted download without a file */
export const wasRefused = (item: DownloadItem): boolean => item.getState() === 'completed' && refusals.get(item)?.() === true

/** the save question of each download that has one */
const questions = new WeakMap<DownloadItem, SaveQuestion>()
/**
 * a download's state for extensions. The engine calls a download with a save panel completed while its file still waits
 * for the panel's answer or is being marked or moved: it is under way until the file is in its place and
 * marking it was tried. One ended by a cancel that swyr took (cancelWaiting) is cancelled.
 */
export function stateForExtensions(item: DownloadItem): ReturnType<DownloadItem['getState']> {
  const state = item.getState()
  if (state !== 'completed') return state
  if (wasRefused(item)) return 'interrupted'
  const q = questions.get(item)
  if (!q || q.entry.state === 'completed') return 'completed'
  return q.target === null ? 'cancelled' : 'progressing'
}
/** an extension cancels a download; for one the engine has finished its own cancel does nothing, swyr may still stop it */
export function cancelForExtension(item: DownloadItem): void {
  const q = questions.get(item)
  if (q && current?.cancelWaiting(q)) return
  item.cancel()
}
/** where each finished download's file was put, and which file that was (fileStamp) */
const placed = new WeakMap<DownloadItem, { path: string; stamp: string }>()
/** the file now at a finished download's path is another one, or was written to since: an extension may not remove it */
export function isReplaced(item: DownloadItem): boolean {
  const own = placed.get(item)
  const now = own ? fileStamp(own.path) : ''
  return now !== '' && now !== own?.stamp
}

/** downloads whose finished file could not be put in its place */
const misplaced = new WeakSet<DownloadItem>()
/** Retries refused as they started, because the answer was not the file */
const refusedRetries = new WeakSet<DownloadItem>()
export const isRefusedRetry = (item: DownloadItem): boolean => refusedRetries.has(item)
/** the error extensions get for a download that failed */
export const failureText = (item: DownloadItem): string => (misplaced.has(item) ? 'FILE_FAILED' : wasRefused(item) ? 'SERVER_BAD_CONTENT' : 'NETWORK_FAILED')
/** told when a finished download was cancelled, or its file was put in its place or could not be: the engine has no event for that */
export const onSettled = new WeakMap<DownloadItem, () => void>()

/** where each download goes, not its hidden name ('' until its save panel is answered) */
const answeredPaths = new WeakMap<DownloadItem, () => string>()
/**
 * the path to report for a download (an extension's downloads API), which is written under a hidden name: its place, or,
 * with a save panel, '' until the answer and then the path answered ('' again after cancelWaiting); '' for a refused one (what is at its
 * path, if anything, is not its file), and for a finished one that may replace a file, until it has its place
 */
export function shownSavePath(item: DownloadItem): string {
  if (wasRefused(item)) return ''
  if (questions.get(item)?.older && item.getState() === 'completed' && stateForExtensions(item) === 'progressing') return ''
  const answered = answeredPaths.get(item)
  return answered ? answered() : item.getSavePath()
}

/** the window a page's download asks in (none for a download without a page, an extension's) */
function windowFor(page: WebContents | null | undefined): BaseWindow | null {
  if (!page || page.isDestroyed()) return null
  const w = classify(page)?.w
  return w && !w.closed && !w.win.isDestroyed() ? w.win : null
}

/** what a download's server said it sends */
interface Answer {
  mime: string
  disposition: string
  /** the file name the engine made of it */
  name: string
}
const answerOf = (item: DownloadItem): Answer => ({ mime: item.getMimeType(), disposition: item.getContentDisposition(), name: item.getFilename() })
/** a download's source: its session, the full address it started from and the answer it got */
interface Source {
  ses: Session
  url: string
  answer: Answer
}

const JSON_TYPE = /^(application\/([\w.-]+\+)?|text\/)json$/i
/** types an error is commonly sent as, web pages aside */
const ERROR_TYPE = /^(text\/plain|(text|application)\/xml|application\/problem\+xml)$/i
const TEXT_TYPE = /^text\/|[/+](x-)?(json|ndjson|xml|yaml|toml|javascript|ecmascript|typescript|sql|csv|sh|csh|perl|python|ruby|php|httpd-php|tex|latex|subrip|pem-file|mpegurl|bibtex|patch|diff)$/i
const TEXT_NAME =
  /\.(txt|text|log|md|markdown|rst|csv|tsv|tab|json|jsonl|ndjson|geojson|topojson|ipynb|har|map|webmanifest|xml|xsd|xsl|xslt|gpx|kml|tcx|rss|atom|opml|svg|plist|x?html?|css|scss|less|m?[jt]sx?|cjs|vue|ya?ml|toml|ini|cfg|conf|env|properties|srt|vtt|ass|lrc|sql|sh|bash|zsh|fish|command|bat|ps1|py|rb|pl|php|lua|r|c|h|cc|cpp|hpp|m|mm|java|kt|swift|go|rs|cs|scala|dart|tex|bib|ris|ics|vcf|eml|pem|crt|key|pub|asc|sig|diff|patch|m3u8?|pls|cue|torrc|obj|stl|step|stp|gcode|dxf|scad|ps|eps)$/i

/**
 * an error in plain text, JSON or XML in place of the file, as far as the change of type tells. An answer sent with
 * the same disposition as before is taken for the file.
 */
function isErrorInPlace(was: Answer, now: Answer): boolean {
  const json = JSON_TYPE.test(now.mime)
  if (!was.mime || (!json && !ERROR_TYPE.test(now.mime))) return false
  if (now.disposition && now.disposition === was.disposition) return false
  if (!TEXT_TYPE.test(was.mime) && !TEXT_NAME.test(was.name)) return true
  return json && /^text\/(?!plain$|json$)/i.test(was.mime) && !/json$/i.test(was.name)
}

/**
 * a download started again got something else than the file: a page, an answer not sent as a file any more, or an error
 * by its type. An answer with an error status needs no look here: the engine fails that download by itself. A form
 * post's address asked again without the form, or a sign-in that ran out, answers so (with status 200); the engine
 * tells neither the method nor the form of a page's download, so the answers are compared. unseen: no first
 * bytes were read, and a disposition that is gone then says nothing while the type is the same, unless a page or an
 * error is commonly sent as that type: a real file can be refused so, which is better than an error saved as it.
 */
function otherAnswer(was: Answer, now: Answer, unseen = false): boolean {
  // no answer at all (the first or the second time, a lost connection) says nothing
  if (!(was.mime || was.disposition) || !(now.mime || now.disposition)) return false
  const isPage = (a: Answer): boolean => /^(text\/html|application\/xhtml\+xml)\b/i.test(a.mime)
  const isFile = (a: Answer): boolean => /^\s*attachment\b/i.test(a.disposition)
  const goesOn = unseen && now.mime === was.mime && !isPage(now) && !JSON_TYPE.test(now.mime) && !ERROR_TYPE.test(now.mime)
  return (isPage(now) && !isPage(was)) || (isFile(was) && !isFile(now) && !goesOn) || isErrorInPlace(was, now)
}

/** what is at a path (a link itself, not what it leads to), undefined for nothing */
function statOf(p: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(p, { bigint: true })
  } catch {
    return undefined
  }
}
const stampOf = (st: fs.BigIntStats): string => `${st.ino} ${st.size} ${st.mtimeNs} ${st.dev}`
/** which file is at a path and when it was last written ('' for none) */
function fileStamp(p: string): string {
  const st = statOf(p)
  return st ? stampOf(st) : ''
}
/** the same, for a plain file: '' for a folder, a link or anything else too */
function plainStamp(p: string): string {
  const st = statOf(p)
  return st?.isFile() ? stampOf(st) : ''
}

/** the file each download has put in its place, as it was then */
const ownFiles = new WeakMap<DownloadEntry, fs.BigIntStats>()
/** rows whose file a later download replaced, one that is listed where the row is */
const replacedRows = new WeakSet<DownloadEntry>()
/** rows at whose path another download's file was put since: what is there now is only theirs when it is their own file */
const sharedPath = new WeakSet<DownloadEntry>()

/** the same file on the same disk, written to since or not */
const isSameFile = (own: fs.BigIntStats, now: fs.BigIntStats): boolean => own.dev === now.dev && own.ino === now.ino

/** the file at a path a file was just moved to, if it is that file still (it can have another number there); else the file as it was */
function movedTo(at: string, was: fs.BigIntStats): fs.BigIntStats {
  const now = statOf(at)
  return now?.isFile() && now.size === was.size && now.mtimeNs === was.mtimeNs ? now : was
}

/**
 * moves a file to a path where nothing is; false when something is there (a folder and a link count), which stays as it is.
 * A second name is made and the first one removed: the system refuses the second name when the path is taken, in the same
 * step, where a rename would replace a file that came just before. A disk without second names: the path is taken with an
 * empty file, which the system also refuses when something is there, and the file is renamed over that one.
 */
function moveIfFree(from: string, to: string): boolean {
  try {
    fs.linkSync(from, to)
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException
    if (code === 'EXDEV') throw err
    if (code === 'EEXIST' || isTaken(to)) return false
    return moveOverOwn(from, to)
  }
  try {
    fs.unlinkSync(from)
  } catch {
    /* it is in its place; its hidden name is left too, see SaveQuestion.second */
  }
  return true
}

function moveOverOwn(from: string, to: string): boolean {
  let own: fs.BigIntStats
  try {
    const f = fs.openSync(to, 'wx', 0o600)
    try {
      own = fs.fstatSync(f, { bigint: true })
    } finally {
      fs.closeSync(f)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  /** the empty file made here is there, and still empty */
  const isOwn = (): boolean => {
    const now = statOf(to)
    return now !== undefined && now.isFile() && now.dev === own.dev && now.ino === own.ino && now.size === 0n
  }
  // written to, or another file by now: it is someone else's
  if (!isOwn()) return false
  try {
    fs.renameSync(from, to)
    return true
  } catch (err) {
    if (isOwn()) fs.unlinkSync(to)
    throw err
  }
}

/**
 * a finished file gets the path wanted, or else a free name beside it, in one step each (moveIfFree); what is there stays.
 * When 21 names were taken one after the other it gets one with a random ending, and should that be taken too it stays where it is.
 * take is told each path before it is tried. Returns the path the file has.
 */
function putFree(from: string, wanted: string, name: string, take?: (p: string) => void, put = moveIfFree): string {
  const dir = path.dirname(wanted)
  for (let to = wanted, tries = 0; ; tries++) {
    take?.(to)
    if (put(from, to)) return to
    if (tries > 20) return from
    // (with each name called taken, uniquePath gives the random ending)
    to = tries < 20 ? uniquePath(dir, name) : uniquePath(dir, name, () => true)
  }
}

/** as moveIfFree, for whatever was set aside: a link is made anew, a folder takes the place of an empty one made there */
function moveAnyIfFree(from: string, to: string): boolean {
  const st = statOf(from)
  if (!st?.isSymbolicLink() && !st?.isDirectory()) return moveIfFree(from, to)
  try {
    if (st.isDirectory()) fs.mkdirSync(to)
    else fs.symlinkSync(fs.readlinkSync(from), to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  if (st.isDirectory()) {
    try {
      fs.renameSync(from, to)
    } catch (err) {
      fs.rmdirSync(to)
      throw err
    }
  } else removeHidden(from)
  return true
}

/** a path with the name as its folder has it: the disk also finds a file by other letter cases */
function trueName(p: string): string {
  try {
    const name = path.basename(fs.realpathSync.native(p))
    const own = path.join(path.dirname(p), name)
    return pathKey(own) === pathKey(p) ? own : p
  } catch {
    return p
  }
}

/** what replaceThat had to move out of the way and could not leave under its own name: its old path, the new one, and which it is */
type Displaced = (was: string, now: string, st: fs.BigIntStats | undefined) => void

/**
 * a finished file takes the place of the one file it may replace, older (plainStamp). What is at the path is first moved to a
 * hidden name and looked at there: a rename right over it would also replace a file that came after the look. Anything but
 * that file goes back, and so does that file when the download cannot have the path after all: under its own name, else under
 * a free one, else it stays under the hidden one; displaced is told of the last two. Returns the file that was replaced;
 * undefined when there was none to replace, and the download has to take a free name. keepMode: it gets that file's permissions
 */
function replaceThat(from: string, to: string, older: string, keepMode: boolean, displaced: Displaced): fs.BigIntStats | undefined {
  if (!older || plainStamp(to) !== older) return undefined
  const own = trueName(to)
  const aside = hiddenIn(path.dirname(to))
  try {
    fs.renameSync(to, aside)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
  const st = statOf(aside)
  const back = (): void => {
    let at = aside
    try {
      at = putFree(aside, own, path.basename(own), undefined, moveAnyIfFree)
    } catch {
      /* it stays under its hidden name */
    }
    if (at !== own) displaced(own, at, st)
  }
  if (!st?.isFile() || stampOf(st) !== older) {
    back()
    return undefined
  }
  try {
    if (keepMode) fs.chmodSync(from, Number(st.mode) & 0o777)
  } catch {
    /* it keeps its own */
  }
  let done = false
  try {
    done = moveIfFree(from, to)
  } finally {
    if (!done) back()
  }
  if (!done) return undefined
  removeHidden(aside)
  // (replaced, but the disk did not let it go)
  if (isTaken(aside)) displaced(own, aside, st)
  return st
}

const HIDDEN = '.swyr-saving-'
/** a path as a row tells it: the folder and the name */
const inFolder = (p: string): string => path.join(path.basename(path.dirname(p)), path.basename(p))
/** a hidden name in a folder, for a file until it is in its place */
function hiddenIn(dir: string): string {
  for (;;) {
    const p = path.join(dir, HIDDEN + newId('dl'))
    if (!isTaken(p)) return p
  }
}

/**
 * the whole file of a download the engine has not called completed yet is there: as many bytes as the server announced.
 * False when the engine knows no size (none was announced, or the file is sent compressed): it is not known then.
 */
function isWhole(item: DownloadItem, file: string): boolean {
  const total = item.getTotalBytes()
  return item.getState() === 'progressing' && total > 0 && item.getReceivedBytes() === total && fileStamp(file).split(' ')[1] === String(total)
}

/** a retried download is the window's where Retry was clicked, not its first window's; without one it is no window's */
function belongsTo(d: DownloadEntry, windowId: number | undefined): void {
  if (windowId === undefined) delete d.windowId
  else d.windowId = windowId
}

/** the hidden file a download waiting for its save panel is written to, and the partial name Chromium may give it */
function removeHidden(hidden: string): void {
  for (const f of [hidden, hidden + '.crdownload']) {
    try {
      fs.unlinkSync(f)
    } catch {
      /* not there */
    }
  }
}

/** how many rows a list that is opened looks for the files of */
const LOOKS_AT_ONCE = 200

const COPY_STEP = 4 * 1024 * 1024
/** copies a file in steps, as long as goOn says so: a copy in one piece keeps the process from ending until it is done */
async function copyInSteps(from: string, to: string, goOn: () => boolean): Promise<void> {
  const source = await fs.promises.open(from, 'r')
  try {
    const copy = await fs.promises.open(to, 'wx', (await source.stat()).mode)
    try {
      const buf = Buffer.allocUnsafe(COPY_STEP)
      for (;;) {
        const { bytesRead } = await source.read(buf, 0, COPY_STEP, null)
        if (!bytesRead) break
        for (let at = 0; at < bytesRead; ) {
          if (!goOn()) throw new Error('given up')
          at += (await copy.write(buf, at, bytesRead - at, null)).bytesWritten
        }
      }
    } finally {
      await copy.close()
    }
  } finally {
    await source.close()
  }
}

/** a test run may ask for the way to another disk: the first move fails as it does there */
function testOtherDisk(): void {
  if (process.env.SWYR_TEST === '1' && process.env.SWYR_TEST_OTHER_DISK === '1') throw Object.assign(new Error('another disk (test)'), { code: 'EXDEV' })
}

/**
 * a Retry's own mark, asked for as the #part of its address: a #part is not sent to the server, and the engine keeps
 * it on the download, also through redirects without one of their own. Random for each run.
 */
const RETRY_MARK = `#swyr-${newId('retry')}-`
/** the Retry a download was started by ('' for none) */
const retryIdOf = (item: DownloadItem): string => item.getURLChain()[0]?.split(RETRY_MARK)[1] ?? ''
/** from here on the download gives its addresses with the #part the Retry's own address had in place of the mark */
function hideRetryMark(item: DownloadItem, part: string): void {
  const url = item.getURL.bind(item)
  const chain = item.getURLChain.bind(item)
  const plain = (u: string): string => (u.includes(RETRY_MARK) ? u.split(RETRY_MARK)[0] + part : u)
  item.getURL = () => plain(url())
  item.getURLChain = () => chain().map(plain)
}
/** an address in two: what comes before its #part, and the #part */
function splitPart(url: string): [string, string] {
  const i = url.indexOf('#')
  return i < 0 ? [url, ''] : [url.slice(0, i), url.slice(i)]
}

/** a Retry waiting for its server's answer */
interface Restart {
  id: string
  source: Source
  entry: DownloadEntry
  /** the window where Retry was clicked */
  windowId?: number
  timer: NodeJS.Timeout
}

export class Downloads {
  readonly list: DownloadEntry[] = []
  private readonly items = new Map<string, DownloadItem>()
  /** downloads that were cut or resumed at any time: what they end with may not be what they began with */
  private readonly restarted = new WeakSet<DownloadItem>()
  private readonly sessions = new WeakSet<Session>()
  /** the profiles that are gone (forgetProfile): a download answered there late is refused */
  private readonly forgotten = new Set<string>()
  /** where each download came from, for Retry */
  private readonly sources = new Map<string, Source>()
  /** links the person chose Save Link As for, by the session of their page, and when: their download there asks where to save */
  private readonly askWhere = new Map<Session, Map<string, number>>()
  /** Retry starts on the session itself, like an extension's download: these are told apart from extension requests */
  private readonly restarting: Restart[] = []
  /**
   * save panels per window: the first is on screen, the rest wait their turn. A new one is taken while at most
   * SAVE_PANELS_WAITING are in the queue, not counting those moved from a closed window; the one on screen counts unless
   * it is a moved one
   */
  private readonly panels = new Map<BaseWindow | 'app', SaveQuestion[]>()
  /** downloads written under a hidden name that is still on disk (or may be), by entry id, until moved or removed */
  private readonly hiddenFiles = new Map<string, SaveQuestion>()
  /** downloads under way without a save panel, and the hidden file each is written to */
  private readonly writing = new Map<DownloadItem, string>()
  /** told after each change of the list, beside the host */
  readonly watchers: Array<() => void> = []
  /** the clean-up of the quit ran: an answered file that the engine calls completed after it is put in its place at once */
  private quitting = false

  /** the questions whose window a quit closed before their panel answered */
  private readonly ending = new Set<SaveQuestion>()
  /** the hold of the quit for their answers: none yet, asked for by the clean-up, under way, over */
  private hold: 'no' | 'due' | 'on' | 'over' = 'no'

  constructor(private readonly host: DownloadsHost) {
    // at the quit, also one the quit watchdog ends
    onQuitCleanup('downloads', (forced) => this.dropWaitingFiles(forced))
    // after the clean-up of the same event (index.ts registers that as it loads): the quit is made again, and so is the
    // clean-up. One asked for meanwhile waits too; the quit watchdog runs on
    app.on('will-quit', (e) => {
      if (this.hold !== 'due' && this.hold !== 'on') return
      e.preventDefault()
      if (this.hold === 'on') return
      this.hold = 'on'
      setTimeout(() => {
        this.hold = 'over'
        app.quit()
      }, QUIT_ANSWER_MS)
    })
  }

  /** the list changed: each entry says whether it ended and whether Retry can do anything for it, then the windows are told */
  private changed(): void {
    for (const d of this.list) {
      if (d.state === 'progressing') {
        delete d.endedAt
        delete d.unseen
      } else if (d.endedAt === undefined) {
        d.endedAt = Date.now()
        // (one that failed while its save panel is up is news; one cancelled there is not)
        if (!d.asking || d.state === 'interrupted') d.unseen = true
      }
      if (d.asking && d.state === 'cancelled') delete d.unseen
      if ((d.state === 'interrupted' || d.state === 'cancelled') && !this.canResume(d) && !this.canRestart(d)) d.noRetry = true
      else delete d.noRetry
    }
    this.host.changed()
    for (const told of this.watchers) runStep(told)
  }

  /** a downloads panel lists these rows: the ones that ended are not new any more */
  markSeen(ids: readonly unknown[]): boolean {
    const now = this.list.filter((d) => d.unseen && ids.includes(d.id))
    for (const d of now) delete d.unseen
    if (now.length) this.changed()
    return now.length > 0
  }

  /** the engine can go on with it where it stopped */
  private canResume(d: DownloadEntry): boolean {
    const item = this.items.get(d.id)
    return d.state === 'interrupted' && item !== undefined && item.getState() === 'interrupted' && item.canResume()
  }

  private resume(id: string): void {
    const item = this.items.get(id)
    if (!item) return
    this.restarted.add(item)
    item.resume()
  }

  /** its address can be asked again (a data: or blob: one cannot) */
  private canRestart(d: DownloadEntry): boolean {
    return /^(https?|ftp):/i.test(this.sources.get(d.id)?.url ?? '')
  }

  directory(): string {
    return this.host.directory() || app.getPath('downloads')
  }

  attach(ses: Session, origin?: DownloadOrigin): void {
    // also a deleted profile that an import brings back
    if (origin) this.forgotten.delete(origin.profileId)
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    ses.on('will-download', (event, item, page) => this.track(event, item, origin, ses, page))
  }

  /** Save Link As: the next download of the address in this session asks where to save. One that does not start is not kept */
  askFor(ses: Session, url: string): void {
    const links = this.askWhere.get(ses) ?? new Map<string, number>()
    this.askWhere.set(ses, links.set(url, Date.now()))
    // (the timer holds no address, so a private window's can go before it)
    setTimeout(() => this.dropOldAsks(), ASK_WHERE_MS + 100).unref()
  }

  private dropOldAsks(): void {
    for (const [ses, links] of this.askWhere) {
      for (const [url, at] of links) if (Date.now() - at >= ASK_WHERE_MS) links.delete(url)
      if (!links.size) this.askWhere.delete(ses)
    }
  }

  /** whether a download that starts is the one Save Link As was chosen for, which is then no longer waited for */
  private takeAsked(ses: Session, url: string): boolean {
    const links = this.askWhere.get(ses)
    const at = links?.get(url)
    if (!links || at === undefined) return false
    links.delete(url)
    if (!links.size) this.askWhere.delete(ses)
    return Date.now() - at < ASK_WHERE_MS
  }

  /**
   * the downloads one window may list: a private window sees only its own profile's private downloads, every
   * other window only the regular ones
   */
  visibleTo(viewer: { incognito: boolean; profileId: string } | undefined): DownloadEntry[] {
    return this.list.filter((d) => this.isVisible(d, viewer))
  }

  private isVisible(d: DownloadEntry, viewer: { incognito: boolean; profileId: string } | undefined): boolean {
    if (!viewer) return true
    return viewer.incognito ? d.incognito === true && d.profileId === viewer.profileId : d.incognito !== true
  }

  /** waiting Retries whose rows are cleared: the rows do not come back, and their answers are refused */
  private dropRestarts(which: (d: DownloadEntry) => boolean): void {
    for (const r of [...this.restarting]) if (which(r.entry)) this.takeRestart(r.id)
  }

  /**
   * a private window closed or a profile was deleted: its downloads leave the list (finished files stay on disk,
   * unfinished ones stop), and with its session given, the links it was to ask about are forgotten
   */
  forgetProfile(profileId: string, ses?: Session): number {
    this.forgotten.add(profileId)
    if (ses) this.askWhere.delete(ses)
    // a Retry still waiting for its answer never puts its row back, and its answer is refused
    runStep(() => this.dropRestarts((d) => d.profileId === profileId))
    const gone = this.list.filter((d) => d.profileId === profileId)
    if (!gone.length) return 0
    for (const d of gone) {
      const item = this.items.get(d.id)
      // (one that cannot be stopped must not keep the others running, nor the rows)
      runStep(() => {
        if (item && d.state === 'progressing') item.cancel()
      })
      runStep(() => this.dropEntryFiles(d.id))
      this.items.delete(d.id)
      this.sources.delete(d.id)
    }
    const keep = this.list.filter((d) => !gone.includes(d))
    this.list.splice(0, this.list.length, ...keep)
    this.changed()
    return gone.length
  }

  private track(event: Electron.Event, item: DownloadItem, origin: DownloadOrigin | undefined, ses: Session, page: WebContents | null | undefined): void {
    // asked for before its profile was deleted and answered after: nothing is saved, and the cookies the answer set go
    if (origin && this.forgotten.has(origin.profileId)) {
      event.preventDefault()
      ses.clearStorageData({ storages: ['cookies'] }).catch((err) => console.error('[swyr] clearing the cookies of a late download failed', err))
      return
    }
    const dir = this.directory()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      /* setSavePath reports the failure through 'done' */
    }
    // swyr's own Retry (a download on the session itself, like an extension's), known by its mark: never an extension's request
    const retryId = page ? '' : retryIdOf(item)
    const again = retryId ? this.takeRestart(retryId) : undefined
    if (retryId) hideRetryMark(item, splitPart(again?.source.url ?? '')[1])
    const first = item.getURLChain()[0] ?? item.getURL()
    const answer = answerOf(item)
    // started again, but the server sends something else now: nothing is saved, and the failed row comes back
    if (again && otherAnswer(again.source.answer, answer)) {
      event.preventDefault()
      refusedRetries.add(item)
      again.entry.state = 'interrupted'
      this.putBack(again)
      return
    }
    // the answer to a Retry that is not waited for any more, however late it comes: nothing is saved
    if (retryId && !again) {
      event.preventDefault()
      return
    }
    // an extension's download: its file name, conflict rule and save flow (and the dangerous-file rules below)
    const ext = again ? undefined : takeRequested(first, ses, page)
    // an extension's download that was redirected anywhere not checked before it started: cancelled, nothing listed
    if (ext && leftCheckedChain(item, ext.chain)) {
      event.preventDefault()
      return
    }
    // Save Link As of this address: a Retry or an extension's download of it is not the one that asks
    const asked = !again && !ext && this.takeAsked(ses, first)
    const saveAs = again?.entry.saveAs === true || asked || this.host.askEachTime?.() === true || ext?.saveAs === true || ext?.conflict === 'prompt'
    // Save Link As, or every download with "Ask where to save each file" on: a save panel on the window, starting in
    // the downloads folder, one at a time per window (later ones wait, past SAVE_PANELS_WAITING they are refused);
    // the extension's folders are made only once that path is the answer. A test run answers at once with the
    // suggested path (unless saveAsTest.hold), and shows nothing.
    const panel = saveAs && (process.env.SWYR_TEST !== '1' || saveAsTest.hold)
    const win = panel ? windowFor(page) : null
    const key = win ?? 'app'
    if (panel && (this.panels.get(key)?.filter((w) => !w.moved).length ?? 0) > SAVE_PANELS_WAITING) {
      noteTestPanel({ window: win?.id ?? 0, suggested: item.getFilename(), refused: true })
      event.preventDefault()
      if (again) this.putBack(again)
      return
    }
    // older: a file there that an extension asked to overwrite, the one it may replace (with a panel its answer says which)
    const { path: savePath, older } = ext ? requestedPlace(dir, ext, item.getFilename(), !panel) : { path: uniquePath(dir, item.getFilename()), older: '' }
    // the file is written under a hidden name (a fresh id: a name nothing else uses) and moved once it is whole: beside its
    // place, or with a panel in the downloads folder until that is answered. The engine would replace a file that came
    // to the path meanwhile, and write into one put in place of its own.
    const hidden = hiddenIn(panel ? dir : path.dirname(savePath))
    item.setSavePath(hidden)
    // the name a free one is made from, without a number swyr gave it
    const ownName = path.basename(ext?.filename ?? item.getFilename())
    // without a panel: where the file goes, and once it is there where it is
    let place = savePath
    if (!panel) {
      answeredPaths.set(item, () => place)
      this.writing.set(item, hidden)
    }
    const from = again ? again.windowId : windowFor(page)?.id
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
      ...(saveAs ? { saveAs: true } : {}),
      ...(from !== undefined ? { windowId: from } : {}),
      ...(panel ? { asking: true } : {})
    }
    // the path is held until the download ends, however it ends
    const release = reservePath(panel ? hidden : savePath)
    this.list.unshift(entry)
    this.items.set(entry.id, item)
    // Retry asks for the address the download started from, not where its redirects ended (often a short-lived link)
    this.sources.set(entry.id, { ses, url: first, answer })
    let q: SaveQuestion | undefined
    if (panel) {
      const log = { window: win?.id ?? 0, suggested: savePath }
      noteTestPanel(log)
      q = { item, entry, suggested: savePath, dir, ext, fallback: item.getFilename(), hidden, win, key, release, releaseSuggested: reservePath(savePath), log }
      const asked = q
      questions.set(item, q)
      answeredPaths.set(item, () => (typeof asked.target === 'string' ? asked.target : ''))
      this.hiddenFiles.set(entry.id, q)
      const queue = this.panels.get(key) ?? []
      this.panels.set(key, queue)
      queue.push(q)
      if (queue.length === 1) void this.nextPanel(key)
    }
    // the partial file marked last (its inode): a download started over goes on in a new file
    let marked = ''
    // the engine starts a cut download over by itself when it cannot go on: seen as a stop, fewer bytes than before or
    // another size, once is enough
    let last = 0
    const size = item.getTotalBytes()
    const watch = (state: string): void => {
      const got = item.getReceivedBytes()
      if (state === 'interrupted' || got < last || (size > 0 && item.getTotalBytes() !== size)) this.restarted.add(item)
      last = got
    }
    // the file's first bytes, read while the first answer is certainly still the one being written
    let began: Buffer = Buffer.alloc(0)
    // judged once, for whoever asks first (an extension's own listener may run before the one below)
    let swapped: boolean | undefined
    refusals.set(item, () => {
      if (swapped === undefined) {
        watch(item.getState())
        swapped = this.isSwapped(item, answer, began, path.basename(savePath), hidden)
        if (!swapped && !panel) {
          try {
            place = this.putInPlace(entry, hidden, savePath, ownName, older)
          } catch {
            this.keep(entry, hidden, ownName)
            misplaced.add(item)
            swapped = true
          }
        }
      }
      return swapped
    })
    item.on('updated', (_e, state) => {
      watch(state)
      if (began.length < 512 && item.getReceivedBytes() > 0 && !this.restarted.has(item) && item.getContentDisposition() === answer.disposition && item.getMimeType() === answer.mime) began = fileHead(hidden)
      entry.receivedBytes = item.getReceivedBytes()
      entry.totalBytes = item.getTotalBytes()
      entry.state = state === 'interrupted' ? 'interrupted' : 'progressing'
      const inode = fileStamp(hidden).split(' ')[0]
      // the file being written is marked, and again when another file is there
      if (inode && inode !== marked) {
        marked = inode
        void quarantineFile(hidden)
      }
      this.changed()
    })
    item.once('done', (_e, ended) => {
      this.writing.delete(item)
      const refused = ended === 'completed' && wasRefused(item)
      const state = refused ? 'interrupted' : ended
      // (one that could not be put in its place is kept)
      if (!q && state !== 'completed' && !misplaced.has(item) && !ownFiles.has(entry)) removeHidden(hidden)
      entry.receivedBytes = item.getReceivedBytes()
      entry.totalBytes = item.getTotalBytes() || entry.receivedBytes
      entry.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
      this.items.delete(entry.id)
      if (!q) {
        release()
        if (state === 'completed') {
          entry.path = place
          entry.filename = path.basename(place)
          // (a hidden name does not tell the type)
          entry.dangerous = isDangerousDownload(place === hidden ? ownName : entry.filename)
          placed.set(item, { path: entry.path, stamp: this.ownStamp(entry) })
          // shown as finished (and so open to a click) once it is marked
          entry.state = 'progressing'
          entry.inPlace = true
          void quarantineFile(entry.path).then((mark) => {
            // tried once more, for when it could not be removed at the move
            if (place !== hidden) removeHidden(hidden)
            this.finish(entry, mark)
            this.changed()
          })
        }
      } else if (q.target === undefined) {
        // finished before the answer: the file waits under its hidden name (the answer moves it); one that failed or
        // was cancelled needs no panel any more
        if (state === 'completed') {
          entry.state = 'progressing'
          q.marking = quarantineFile(hidden)
        } else {
          this.dropQuestion(q)
          // nothing will use the part written so far (Retry starts afresh once the download is done): it goes
          this.dropHidden(q)
        }
      } else if (typeof q.target === 'string') {
        if (state === 'completed') {
          entry.state = 'progressing'
          if (this.quitting) this.placeNow(q)
          else {
            q.marking = quarantineFile(hidden)
            void this.settleFile(q)
          }
        } else {
          q.release()
          this.dropHidden(q)
        }
      } else this.dropHidden(q)
      this.changed()
    })
    this.changed()
  }

  /**
   * a finished download that is not the file it began as: it was started over, and a page or an error came. A file
   * that still begins with the bytes it began with is the file: a server that goes on with one may leave its
   * disposition out. Otherwise the last answer is judged as a Retry's is (the engine reports its type and disposition
   * once a download was started over), and a page sent under a file's type is told by its own first bytes, unless
   * the file began like a page too.
   */
  private isSwapped(item: DownloadItem, first: Answer, began: Buffer, name: string, file: string): boolean {
    const now = answerOf(item)
    const restarted = this.restarted.has(item) || now.disposition !== first.disposition || now.mime !== first.mime
    if (!restarted && !began.length) return false
    const head = fileHead(file)
    if (began.length && head.subarray(0, began.length).equals(began)) return false
    if (otherAnswer(first, now, !began.length)) return true
    return startsAsPage(head) && !startsAsPage(began) && !isPageName(name) && !/html/i.test(first.mime)
  }

  /** a Retry is taken off the waiting ones: its answer is there, or is not waited for any more */
  private takeRestart(id: string): Restart | undefined {
    const i = this.restarting.findIndex((r) => r.id === id)
    if (i < 0) return undefined
    const [r] = this.restarting.splice(i, 1)
    clearTimeout(r.timer)
    return r
  }

  /** a Retry that saved nothing: the row it replaced comes back, and can be tried again */
  private putBack(r: Restart): void {
    delete r.entry.endedAt // it ended again now
    belongsTo(r.entry, r.windowId)
    this.list.unshift(r.entry)
    this.sources.set(r.entry.id, r.source)
    this.changed()
  }

  /**
   * the finished file of a download without a save panel goes to its place: older, an extension asked to overwrite that file.
   * Returns the path it has; throws when it cannot be moved
   */
  private putInPlace(entry: DownloadEntry, hidden: string, wanted: string, name: string, older: string): string {
    const place = this.settleAt(entry, hidden, wanted, name, older, true)
    if (place !== wanted) entry.taken = path.basename(wanted)
    return place
  }

  /**
   * moves a finished file to the path wanted, in place of the one file it may replace (older) or when nothing is there, else
   * to a free name beside it, and keeps which file it is. Rows of a file that was replaced are told
   */
  private settleAt(entry: DownloadEntry, from: string, wanted: string, name: string, older: string, keepMode: boolean, take?: (p: string) => void): string {
    const was = statOf(from)
    const replaced = replaceThat(from, wanted, older, keepMode, (old, now, st) => {
      const hidden = path.basename(now).startsWith(HIDDEN)
      entry.moved = { from: path.basename(old), to: hidden ? `the hidden file ${inFolder(now)}` : path.basename(now) }
      // rows of that file do not take what is at their path for it
      for (const d of this.list) {
        const own = ownFiles.get(d)
        if (own && st && isSameFile(own, st)) sharedPath.add(d)
      }
    })
    const at = replaced ? wanted : putFree(from, wanted, name, take)
    if (was) ownFiles.set(entry, movedTo(at, was))
    for (const d of this.list) {
      const own = d === entry ? undefined : ownFiles.get(d)
      if (!own) continue
      if (pathKey(d.path) === pathKey(at)) sharedPath.add(d)
      // (a row does not tell of a download that is not listed where it is)
      if (replaced && isSameFile(own, replaced) && d.incognito === entry.incognito && (!d.incognito || d.profileId === entry.profileId)) replacedRows.add(d)
    }
    return at
  }

  /** the stamp of the file a download put in its place, as it was then */
  private ownStamp(entry: DownloadEntry): string {
    const own = ownFiles.get(entry)
    return own ? stampOf(own) : ''
  }

  /**
   * a finished file that could not be put in its place is not lost: it gets a free name in the folder it is in, or
   * keeps its hidden one when that fails too. Its row, a failed one, says where it is
   */
  private keep(entry: DownloadEntry, hidden: string, name: string): void {
    if (!fileStamp(hidden)) return
    let at = hidden
    try {
      at = putFree(hidden, uniquePath(path.dirname(hidden), name), name)
    } catch {
      /* it stays */
    }
    entry.path = at
    entry.kept = inFolder(at)
    void quarantineFile(at)
  }

  /** a file is in its place and its mark was tried: finished; one that could not be marked warns, and asks before it opens */
  private finish(entry: DownloadEntry, mark: MarkResult): void {
    entry.state = 'completed'
    delete entry.inPlace
    if (mark !== 'failed') return
    entry.unmarked = true
    entry.dangerous = true
  }

  /**
   * the save panel next in a window's queue: shown (a test run with hold: waits for answer()), then the next. Once the
   * window has closed, the ones still waiting are asked without a window
   */
  private async nextPanel(key: BaseWindow | 'app'): Promise<void> {
    const queue = this.panels.get(key)
    const q = queue?.[0]
    if (!queue || !q) {
      this.panels.delete(key)
      return
    }
    let answer: string | null | typeof CLOSED = null
    // (false: its row was dropped with its private window or profile, and its file with it)
    const wanted = (): boolean => q.target === undefined && this.hiddenFiles.has(q.entry.id)
    if (wanted()) {
      try {
        answer = await this.askPanel(q)
      } catch {
        answer = null
      }
    }
    if (q.target === undefined) this.answer(q, wanted() ? answer : null)
    letGoOfWindow(q)
    if (queue[0] === q) queue.shift()
    if (key !== 'app' && key.isDestroyed()) return this.askWithoutWindow(key, queue)
    if (queue.length) void this.nextPanel(key)
    else if (this.panels.get(key) === queue) this.panels.delete(key)
  }

  /** the questions left in a closed window's queue: asked one at a time without a window, after those already asked so (when swyr quits they stay for dropWaitingFiles) */
  private askWithoutWindow(win: BaseWindow, left: SaveQuestion[]): void {
    if (left.length && appQuitting()) return
    this.panels.delete(win)
    if (!left.length) return
    for (const q of left) {
      letGoOfWindow(q)
      q.moved = true
    }
    const queue = this.panels.get('app')
    if (queue) return void queue.push(...left)
    this.panels.set('app', left)
    void this.nextPanel('app')
  }

  /**
   * a panel's answer, or CLOSED when its window closes first, also under the mark of a shutdown or an update, which can come
   * before the quit. Not once swyr quits: the quit is held a moment for the panel's own answer (see dropWaitingFiles)
   */
  private async askPanel(q: SaveQuestion): Promise<string | null | typeof CLOSED> {
    const win = q.win && !q.win.isDestroyed() ? q.win : null
    let onClosed = (): void => undefined
    let closing = false
    let stays: NodeJS.Timeout | undefined
    const closed = new Promise<typeof CLOSED>((resolve) => {
      onClosed = () => {
        // a window that is destroyed closes without a close event
        closing = true
        clearTimeout(stays)
        if (appQuitting()) this.ending.add(q)
        else resolve(CLOSED)
      }
    })
    win?.once('closed', onClosed)
    // the engine ends the panel as the window starts to close, and answers with the path it held, confirmed or not
    // (concluded from its source, not observed). A path that comes within PANEL_END_MS after the close event is therefore
    // taken as CLOSED, also when swyr quits or the page then keeps the window open; one that comes before that event is
    // used, and an answer with no path is Cancel
    const onClose = (): void => {
      closing = true
      clearTimeout(stays)
      stays = setTimeout(() => (closing = false), PANEL_END_MS)
    }
    win?.on('close', onClose)
    const held = process.env.SWYR_TEST === '1' ? saveAsTest.show(win?.id ?? 0, q.suggested) : null
    const panelGone = panelOpens(win)
    try {
      const answer = await Promise.race([held ? held.answer : showSavePanel(win, q.suggested), closed])
      return closing && typeof answer === 'string' ? CLOSED : answer
    } finally {
      held?.takeDown()
      panelGone()
      win?.removeListener('closed', onClosed)
      win?.removeListener('close', onClose)
      clearTimeout(stays)
      this.ending.delete(q)
    }
  }

  /**
   * a panel's answer: Cancel stops the download; the path answered is its place (the folders of a suggested one are made now).
   * The panel asked about a plain file that is there now, and that file is the one it may replace. CLOSED: the person
   * asked for the file and did not cancel it, so it goes to the suggested path, and nobody was asked about replacing
   */
  private answer(q: SaveQuestion, answer: string | null | typeof CLOSED): void {
    let target = answer === CLOSED ? q.suggested : answer
    q.log.answer = target
    q.releaseSuggested()
    if (target === null) {
      q.target = null
      q.release()
      this.endCancelled(q)
      return
    }
    const isSuggested = path.resolve(target) === path.resolve(q.suggested)
    q.name = isSuggested ? path.basename(q.ext?.filename ?? q.fallback) : path.basename(target)
    q.older = answer === CLOSED ? '' : plainStamp(target)
    if (isSuggested && q.ext?.filename) {
      const { dir } = q
      const parent = path.dirname(target)
      // a folder on the way is something else by now, or leads out of the downloads folder: the downloads folder itself
      if (path.resolve(parent) !== path.resolve(dir) && folderInside(dir, q.ext.filename, true) !== parent) {
        q.entry.badFolder = path.relative(dir, parent)
        target = uniquePath(dir, path.basename(target))
        q.older = ''
      }
    }
    delete q.entry.asking
    this.setPlace(q, target)
    if (q.item.getState() === 'completed') void this.settleFile(q)
    this.changed()
  }

  /** the path a download is to be saved at, for its row too, and held so that no other download takes it before the file is there */
  private setPlace(q: SaveQuestion, target: string): void {
    q.target = target
    q.entry.path = target
    q.entry.filename = path.basename(target)
    q.entry.dangerous = isDangerousDownload(q.entry.filename)
    const hold = reservePath(target)
    const done = q.release
    q.release = () => {
      done()
      hold()
    }
  }

  /**
   * moves a finished file to the path answered (settleAt). Something else there stays, and the download gets a free name beside
   * it, which its row says. A file whose names were all taken stays where it is, for its row to show. One from another
   * folder goes to that of its place under a hidden name first, as a copy to another disk does
   */
  private move(q: SaveQuestion, from: string): void {
    const wanted = q.target
    if (typeof wanted !== 'string') return
    if (from === q.hidden && path.dirname(from) !== path.dirname(wanted)) {
      const near = hiddenIn(path.dirname(wanted))
      fs.renameSync(from, near)
      q.hidden = from = near
    }
    const name = q.name ?? path.basename(wanted)
    const at = this.settleAt(q.entry, from, wanted, name, q.older ?? '', false, (p) => {
      if (p !== q.target) this.setPlace(q, p)
    })
    q.settled = true
    if (at !== wanted) q.entry.taken = path.basename(wanted)
    if (at !== from) {
      if (isTaken(from)) q.second = from
      return
    }
    q.copy = undefined
    this.setPlace(q, from)
    // the hidden name does not tell the type
    q.entry.dangerous = isDangerousDownload(name)
  }

  /** the hidden name that was left beside a file in its place is tried once more */
  private dropSecond(q: SaveQuestion): void {
    if (q.second) removeHidden(q.second)
  }

  /** a download cancelled in its save panel, or finished and cancelled by cancelWaiting: its file goes, its row says cancelled and extensions are told */
  private endCancelled(q: SaveQuestion): void {
    if (q.item.getState() === 'progressing' || q.item.getState() === 'interrupted') q.item.cancel()
    else void fs.promises.unlink(q.hidden).catch(() => undefined)
    this.hiddenFiles.delete(q.entry.id)
    q.entry.state = 'cancelled'
    q.entry.path = ''
    this.changed()
    // the engine tells of the cancel itself when the download was still running
    if (q.item.getState() === 'completed') onSettled.get(q.item)?.()
  }

  /**
   * cancels a finished download that waits for its save panel's answer, as Cancel there does, or whose answered file is
   * not being moved to its place yet; false for any other
   */
  cancelWaiting(q: SaveQuestion): boolean {
    if (q.item.getState() !== 'completed') return false
    if (q.target === undefined) this.dropQuestion(q)
    else if (q.stoppable) {
      // settleFile sees this before it moves anything
      q.stoppable = false
      q.target = null
      q.release()
      if (q.copy) removeHidden(q.copy)
    } else return false
    this.endCancelled(q)
    return true
  }

  /**
   * the finished file goes where the panel's answer says, marked before it has its name there. On another disk it is
   * copied under a hidden name first, and marked again: a copy does not keep the mark.
   */
  private async settleFile(q: SaveQuestion): Promise<void> {
    let target = q.target
    if (typeof target !== 'string') return
    const place = target
    // right before a move: a cancel does nothing while it runs, so no move is stopped halfway
    const startMove = (): void => {
      if (q.target === null || q.left) throw new Error('cancelled')
      q.stoppable = false
    }
    q.stoppable = true
    try {
      await q.marking
      startMove()
      try {
        testOtherDisk()
        this.move(q, q.hidden)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
        q.stoppable = true
        q.copy = hiddenIn(path.dirname(place))
        await copyInSteps(q.hidden, q.copy, () => q.target !== null && !q.left)
        await quarantineFile(q.copy)
        startMove()
        this.move(q, q.copy)
        await fs.promises.unlink(q.hidden).catch(() => undefined)
        q.copy = undefined
      }
      target = q.target ?? place
      placed.set(q.item, { path: target, stamp: this.ownStamp(q.entry) })
      q.entry.inPlace = true
      this.changed()
      // whatever way it came, the file in its place is the one that has to be marked
      const mark = await quarantineFile(target)
      this.dropSecond(q)
      this.finish(q.entry, mark)
    } catch {
      q.stoppable = false
      if (q.copy) await fs.promises.unlink(q.copy).catch(() => undefined)
      if (q.left) return
      // cancelled: the hidden file goes too, cancelWaiting has done the rest
      if (q.target === null) return void (await fs.promises.unlink(q.hidden).catch(() => undefined))
      // it could not be moved there
      this.keep(q.entry, q.hidden, q.name ?? path.basename(place))
      refusals.set(q.item, () => true)
      misplaced.add(q.item)
      q.entry.state = 'interrupted'
    }
    this.hiddenFiles.delete(q.entry.id)
    q.release()
    this.changed()
    onSettled.get(q.item)?.()
  }

  /**
   * swyr quits: a file still waiting for its save panel's answer is removed. Outside a private space, when the quit
   * closed the panel's window, the answer may be on its way: the quit is held once for QUIT_ANSWER_MS (not one the
   * watchdog ends), and the file removed after it if there is still no answer. In a private space the file went already as
   * its last window closed (forgetProfile). Removed too is that of a download not called completed yet: the engine can
   * leave it there when it ends during the quit. A file that is whole though not called completed yet (isWhole) is judged and put in its place, when its panel was answered or it has
   * none; the parts of stopped downloads without a save panel are seen to by dropParts
   */
  private dropWaitingFiles(forced: boolean): void {
    this.quitting = true
    if (!forced && this.hold === 'no' && this.ending.size) this.hold = 'due'
    const held = (q: SaveQuestion): boolean => !forced && (this.hold === 'due' || this.hold === 'on') && this.ending.has(q)
    this.dropParts()
    for (const [item, hidden] of [...this.writing]) {
      if (!isWhole(item, hidden)) continue
      quarantineFileNow(hidden)
      // a file that is not refused is put in its place here
      if (refusals.get(item)?.() && !misplaced.has(item)) removeHidden(hidden)
    }
    for (const queue of this.panels.values()) {
      for (const q of queue) {
        if (q.target !== undefined || q.item.getState() !== 'completed' || held(q)) continue
        try {
          fs.unlinkSync(q.hidden)
        } catch {
          /* already gone */
        }
      }
    }
    for (const q of [...this.hiddenFiles.values()]) {
      if (held(q)) continue
      if (q.item.getState() === 'interrupted') this.dropHidden(q)
      else if (q.item.getState() === 'progressing' && q.target === undefined) removeHidden(q.hidden)
      else if (typeof q.target === 'string' && isWhole(q.item, q.hidden)) {
        if (refusals.get(q.item)?.()) this.dropHidden(q)
        else this.placeNow(q)
      } else if (q.item.getState() === 'completed' && typeof q.target === 'string') {
        this.placeNow(q)
      }
    }
  }

  /** the parts of stopped downloads without a save panel go: the engine removes them */
  private dropParts(): void {
    for (const item of [...this.writing.keys()]) {
      try {
        if (item.getState() === 'interrupted') item.cancel()
      } catch {
        /* the quit goes on */
      }
    }
  }

  /**
   * swyr quits while an answered, finished file is on its way to its place: it is put there now. On another disk there is
   * no time to copy it: it gets its chosen name in the downloads folder, or a free name beside one that is taken. The path
   * it was to go to counts as taken, as the download itself holds it.
   */
  private placeNow(q: SaveQuestion): void {
    // once: the engine can call it completed after the quit's clean-up saw to its file
    if (typeof q.target !== 'string' || q.left) return
    q.left = true
    // in its place already: a hidden name of it goes, and the file a copy was made of. Not when it is not there any more, as
    // with a disk that has gone: what is left under a hidden name is kept then
    if (q.settled) {
      const own = ownFiles.get(q.entry)
      const now = statOf(q.target)
      if (own && now && isSameFile(own, now)) {
        this.dropSecond(q)
        if (q.target !== q.hidden) removeHidden(q.hidden)
        return
      }
    }
    if (!fileStamp(q.hidden)) {
      // gone while it was copied to another disk: a part of a copy is removed, and a whole one is the file now
      const size = q.copy && fileStamp(q.copy).split(' ')[1]
      if (!q.copy || !size) return
      if (size !== String(q.item.getReceivedBytes())) return removeHidden(q.copy)
      q.hidden = q.copy
      q.copy = undefined
    }
    if (q.copy) removeHidden(q.copy)
    quarantineFileNow(q.hidden)
    try {
      testOtherDisk()
      this.move(q, q.hidden)
    } catch {
      if (!isTaken(q.hidden)) return
      try {
        q.older = ''
        this.setPlace(q, uniquePath(path.dirname(q.hidden), q.name ?? path.basename(q.target)))
        this.move(q, q.hidden)
      } catch {
        /* it stays under its hidden name */
      }
    }
    this.dropSecond(q)
  }

  /** the hidden file of a download that will not be moved into place any more (and its partial name) is removed */
  private dropHidden(q: SaveQuestion): void {
    if (this.hiddenFiles.get(q.entry.id) !== q) return
    this.hiddenFiles.delete(q.entry.id)
    // (one that is in its place, or that the quit has seen to, can have its hidden name for good)
    if (!q.settled && !q.left) removeHidden(q.hidden)
  }

  /**
   * an entry leaves the list: a stopped download that could go on is cancelled (nothing can resume it any more), which
   * removes its partial file and frees its path; so is what was written under a hidden name
   */
  private dropEntryFiles(id: string): void {
    const item = this.items.get(id)
    if (item?.getState() === 'interrupted') item.cancel()
    const q = this.hiddenFiles.get(id)
    if (!q) return
    // finished and answered: settleFile is moving it to its place
    if (typeof q.target === 'string' && q.item.getState() === 'completed') return
    if (q.item.getState() === 'interrupted') q.item.cancel()
    if (q.item.getState() !== 'progressing') this.dropHidden(q)
  }

  /** a download that ended before its panel was answered (cancelled, failed): its panel is not shown any more */
  private dropQuestion(q: SaveQuestion): void {
    q.target = null
    q.release()
    q.releaseSuggested()
    const queue = this.panels.get(q.key)
    const i = queue ? queue.indexOf(q) : -1
    // the one on screen is taken down by its own answer; one still waiting leaves the queue
    if (queue && i > 0) {
      queue.splice(i, 1)
      letGoOfWindow(q)
    }
  }

  /**
   * a finished download's own file is not at its path now: nothing is there, or the file of another download. A file nobody
   * knows is taken for its own, as many editors save by putting a new file in place of the old one, but not once another
   * download's file was put at the path. A link there to its file will do. undefined when it is there, and when the disk
   * does not say
   */
  private async lostFile(d: DownloadEntry): Promise<DownloadEntry['lost']> {
    const own = ownFiles.get(d)
    try {
      const now = await fs.promises.stat(d.path, { bigint: true })
      if (!own || isSameFile(own, now)) return undefined
      const ofAnother = (x: DownloadEntry): boolean => {
        const other = ownFiles.get(x)
        return other !== undefined && isSameFile(other, now)
      }
      if (!sharedPath.has(d) && !this.list.some(ofAnother)) return undefined
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    }
    return replacedRows.has(d) ? 'replaced' : 'gone'
  }

  /** looks for the files of finished downloads, one after the other, and has each row say what was found */
  private async lookFor(rows: DownloadEntry[]): Promise<void> {
    let news = false
    for (const d of rows) {
      const lost = d.state === 'completed' ? await this.lostFile(d) : undefined
      if (lost === d.lost) continue
      if (lost) d.lost = lost
      else delete d.lost
      news = true
    }
    if (news) this.changed()
  }

  /** a list of downloads was opened with these rows: are their files still there? At most LOOKS_AT_ONCE, newest first */
  async look(ids: readonly unknown[], viewer?: { incognito: boolean; profileId: string }): Promise<void> {
    await this.lookFor(this.visibleTo(viewer).filter((d) => ids.includes(d.id)).slice(0, LOOKS_AT_ONCE))
  }

  /** a finished download whose file is there now, to open or show it; undefined for any other, and its row then says so */
  async withFile(id: string): Promise<DownloadEntry | undefined> {
    const d = this.list.find((x) => x.id === id)
    if (d?.state !== 'completed') return undefined
    await this.lookFor([d])
    return d.lost ? undefined : d
  }

  /** downloads the network cut: resume the ones Chromium can continue (the server keeps the file); returns how many */
  resumeInterrupted(): number {
    let n = 0
    for (const d of this.list) {
      if (!this.canResume(d)) continue
      this.resume(d.id)
      n++
    }
    return n
  }

  /**
   * Retry from the panel: a download Chromium can continue (the server keeps the file and the part is on disk) goes on
   * where it stopped; any other failed or cancelled one starts again from its address in the same profile, as a new
   * row in place of the old one (asking where to save again when the old one did). The old row comes back when the
   * server's answer is not the file, or does not come in time. windowId: the window where it was asked for, whose download
   * it is from then on. Returns how, or false when there is nothing to retry.
   */
  retry(id: string, windowId?: number): 'resumed' | 'restarted' | false {
    const d = this.list.find((x) => x.id === id)
    if (!d || (d.state !== 'interrupted' && d.state !== 'cancelled')) return false
    if (this.canResume(d)) {
      belongsTo(d, windowId)
      this.resume(id)
      return 'resumed'
    }
    const source = this.sources.get(id)
    if (!source || !this.canRestart(d)) return false
    this.dropEntryFiles(id)
    this.items.delete(id)
    this.sources.delete(id)
    const i = this.list.indexOf(d)
    if (i >= 0) this.list.splice(i, 1)
    const waiting: Restart = {
      id: newId('r'),
      source,
      entry: d,
      windowId,
      timer: setTimeout(() => {
        this.takeRestart(waiting.id)
        this.putBack(waiting)
      }, retryWaitMs())
    }
    waiting.timer.unref()
    this.restarting.push(waiting)
    source.ses.downloadURL(splitPart(source.url)[0] + RETRY_MARK + waiting.id)
    this.changed()
    return 'restarted'
  }

  /**
   * Cancel in the list; for one the engine has finished its own cancel does nothing, swyr may still stop it. Not once its file
   * is in its place: it may have replaced another one there, and both would be gone
   */
  cancel(id: string): boolean {
    const q = this.hiddenFiles.get(id)
    if (q && this.cancelWaiting(q)) return true
    const item = this.items.get(id)
    if (!item) return false
    item.cancel()
    return true
  }

  /** finished downloads leave the list (the files stay); with `from`, only those started since then (ms) */
  clear(viewer?: { incognito: boolean; profileId: string }, from?: number): number {
    this.dropRestarts((d) => this.isVisible(d, viewer) && (from === undefined || d.startedAt >= from))
    const mine = new Set(this.visibleTo(viewer))
    const keep = this.list.filter((d) => d.state === 'progressing' || !mine.has(d) || (from !== undefined && d.startedAt < from))
    for (const d of this.list) {
      if (keep.includes(d)) continue
      this.sources.delete(d.id)
      this.dropEntryFiles(d.id)
    }
    const removed = this.list.length - keep.length
    this.list.splice(0, this.list.length, ...keep)
    this.changed()
    return removed
  }
}
