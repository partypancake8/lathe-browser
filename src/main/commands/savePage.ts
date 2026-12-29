// Save Page As writes into a hidden folder of its own beside the chosen file, and moves the page (and its
// resource folder) into place only once the save has finished in time. What is there already stays, but for
// one file: the one found at the chosen path right after the save panel was answered. A resource folder whose name is
// taken as the save begins gets a free one; the save is refused when the name of a folder the page needs is taken during
// the save, or when each name tried is taken.
// A save that runs past its limit leaves nothing behind: its folder is removed at once, which ends the engine's writes
// with an error, and removed again when the engine reports the job over, so no page appears later after the person was
// told it was not saved.
// A quit removes every folder still in use (as Downloads.ts removes its hidden parts); for a crash, each folder's full
// path is recorded in the profile folder before the folder is made, and the next launch removes what is recorded
// (only a real folder whose name is exactly a stage name: the record is read as untrusted). A private window's save
// is never recorded (the record would tell where it saved after the window is gone): only the quit removes its folder.
// A document that is no web page (an open PDF, a picture) is not written by the engine's page save, which would write the
// page around it: swyr asks its address for it again and writes what comes (from shownDocument on), into a folder of the
// same kind and into place by the same rules. That is no download: it has no row in the list of downloads.
import { app, net, type ClientRequest, type Session, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { withinLimit } from './pageRun'
import { onQuitCleanup } from '../util/QuitCleanup'
import { fitName, pageFileName } from '../downloads/fileNames'
import { quarantineFile } from '../downloads/quarantine'
import { isDangerousDownload } from '../security/urlPolicy'

/**
 * changed: the tab went on to another page before the save began, so there was none. taken: something the person did not
 * agree to replace is where the page or its resource folder was to go, and nothing was saved
 */
export type SavePageResult = 'saved' | 'failed' | 'late' | 'changed' | 'taken'
/** name: what is in the way (taken), or the resource folder when it is not named after the page (saved) */
export type SavePageEnd = { result: SavePageResult; name?: string }

/** test runs: what each save did, and what happened to a late one's folder when its job ended */
export const savePageTest = {
  log: [] as Array<{ target: string; result: SavePageResult; told?: string; lateEnded?: boolean; folderLeft?: boolean }>
}

/** what is at a path, a link as itself; undefined when nothing is, or it cannot be looked at */
export function fileAt(p: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(p, { bigint: true, throwIfNoEntry: false })
  } catch {
    return undefined
  }
}
/** the same file as far as its device, its number there, its size and its time of change say; the content is not compared */
const unchanged = (a: fs.BigIntStats, b: fs.BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs

/** moves a file or a folder to a path where nothing is; false, with nothing changed, when something is there */
function moveIfFree(from: string, to: string): boolean {
  const folder = fs.lstatSync(from).isDirectory()
  // the path is taken in one step that fails when something is there; the move then replaces what this step made
  try {
    if (folder) fs.mkdirSync(to)
    else fs.closeSync(fs.openSync(to, 'wx'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
  try {
    fs.renameSync(from, to)
  } catch (err) {
    if (folder) fs.rmdirSync(to)
    else fs.unlinkSync(to)
    throw err
  }
  return true
}

/**
 * moves the saved page and its resource folder from the stage into place, or neither. replace: the file found at the
 * target as the save panel was answered; it is replaced while it is the same one (unchanged, above). Returns the name that is
 * in the way, or null
 */
function putInPlace(stage: string, staged: string, target: string, replace: fs.BigIntStats | undefined): string | null {
  const moved: Array<[from: string, to: string]> = []
  let done = false
  try {
    for (const x of fs.readdirSync(stage, { withFileTypes: true })) {
      if (!x.isDirectory()) continue
      const pair: [string, string] = [path.join(stage, x.name), path.join(path.dirname(target), x.name)]
      if (!moveIfFree(...pair)) return x.name
      moved.push(pair)
    }
    const there = replace && fileAt(target)
    if (there && unchanged(there, replace)) fs.renameSync(staged, target)
    else if (!moveIfFree(staged, target)) return path.basename(target)
    done = true
    return null
  } finally {
    // back into the stage, which is removed
    if (!done) for (const [from, to] of moved) fs.renameSync(to, from)
  }
}

/** how many names are tried for a resource folder */
const FOLDER_NAMES = 1000

/**
 * the name the page is written under in the stage. The engine names the resource folder after it ("Report.html" has
 * "Report_files") and the page's links say that name. Where the folder's name is taken it is the first of "Report 2.html",
 * "Report 3.html"... that has neither a folder nor a page there yet; null when each one tried has
 */
function stagedName(target: string): string | null {
  const { dir, name, ext } = path.parse(target)
  const taken = (n: string): boolean => fileAt(path.join(dir, n)) !== undefined
  if (!taken(name + '_files')) return name + ext
  for (let i = 2; i <= FOLDER_NAMES; i++) if (!taken(`${name} ${i}_files`) && !taken(`${name} ${i}${ext}`)) return `${name} ${i}${ext}`
  return null
}

/** a stage folder's name: the prefix and six letters or digits, as stageName makes it */
const STAGE_NAME = /^\.swyr-saving-[A-Za-z0-9]{6}$/
const STAGE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
/** the record of stage folders in use, in the profile folder */
const RECORD = 'save-page-stages.json'

function stageName(): string {
  return '.swyr-saving-' + [...crypto.randomBytes(6)].map((b) => STAGE_CHARS[b % STAGE_CHARS.length]).join('')
}

/** the stage folders of saves still running (or a late one whose job has not ended): removed at quit */
const live = new Set<string>()
let quitHooked = false

function recordFile(): string {
  return path.join(app.getPath('userData'), RECORD)
}

/** the recorded stage paths that look like ones swyr made (anything else in the record is ignored) */
function readRecord(): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(recordFile(), 'utf8')) as unknown
    if (!Array.isArray(v)) return []
    return v.filter((p): p is string => typeof p === 'string' && p.length < 4096 && path.isAbsolute(p) && path.resolve(p) === p && STAGE_NAME.test(path.basename(p)))
  } catch {
    return []
  }
}

function writeRecord(paths: string[]): void {
  try {
    if (paths.length) fs.writeFileSync(recordFile(), JSON.stringify(paths))
    else fs.rmSync(recordFile(), { force: true })
  } catch {
    /* the profile folder cannot be written: nothing more to do */
  }
}

/**
 * removes one stage folder: only an absolute path whose name is exactly a stage name and that is a real folder (never
 * a link: nothing is followed through one, and rm never follows links inside the folder either)
 */
function removeStage(stage: string): void {
  if (!path.isAbsolute(stage) || !STAGE_NAME.test(path.basename(stage))) return
  try {
    if (!fs.lstatSync(stage).isDirectory()) return
    fs.rmSync(stage, { recursive: true, force: true })
  } catch {
    // already gone, or the engine still holds a file in it: the job's end removes it again
  }
}

/** a stage folder is done with: removed, and once it is gone no longer live nor recorded */
function dropStage(stage: string, recorded: boolean): void {
  removeStage(stage)
  if (fs.existsSync(stage)) return
  live.delete(stage)
  if (recorded) writeRecord(readRecord().filter((p) => p !== stage))
}

/**
 * a new stage folder in `dir`: recorded first (unless private), then made; a name already taken gets another. At
 * quit every live one is removed.
 */
function makeStage(dir: string, recorded: boolean): string {
  if (!quitHooked) {
    quitHooked = true
    // at the quit, also one the quit watchdog ends
    onQuitCleanup('save page stages', () => {
      for (const stage of [...live]) removeStage(stage)
      const gone = [...live].filter((s) => !fs.existsSync(s))
      writeRecord(readRecord().filter((p) => !gone.includes(p)))
    })
  }
  for (let attempt = 0; ; attempt++) {
    const stage = path.join(path.resolve(dir), stageName())
    if (recorded) writeRecord([...readRecord(), stage])
    try {
      fs.mkdirSync(stage)
      live.add(stage)
      return stage
    } catch (err) {
      if (recorded) writeRecord(readRecord().filter((p) => p !== stage))
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST' || attempt >= 10) throw err
    }
  }
}

/**
 * at launch: every stage folder still recorded belonged to a save that a crash interrupted; each goes (removeStage's
 * rules), then the record. A record that cannot be read is dropped; nothing here throws.
 */
export function sweepSaveStages(): string[] {
  const swept: string[] = []
  try {
    for (const stage of readRecord()) {
      removeStage(stage)
      if (!fs.existsSync(stage)) swept.push(stage)
    }
    fs.rmSync(recordFile(), { force: true })
  } catch {
    /* nothing to sweep */
  }
  return swept
}

/**
 * writes the page to target within limitMs. replace: what was found there right after the save panel was answered (fileAt),
 * which counts as agreed on; without it a file at the target is in the way
 */
export async function savePageWithin(wc: WebContents, target: string, format: 'HTMLOnly' | 'HTMLComplete', limitMs: number, replace?: fs.BigIntStats): Promise<SavePageEnd> {
  const dir = path.dirname(target)
  if (!replace && fileAt(target)) return { result: 'taken', name: path.basename(target) }
  const own = path.parse(target).name + '_files'
  const name = format === 'HTMLOnly' ? path.basename(target) : stagedName(target)
  if (name === null) return { result: 'taken', name: own }
  fs.mkdirSync(dir, { recursive: true })
  // a private window's save is never written to the record (only the quit removes its folder)
  const recorded = wc.session.isPersistent()
  const stage = makeStage(dir, recorded)
  const staged = path.join(stage, name)
  let late = false
  const job = wc.savePage(staged, format).then(
    () => true,
    (err: unknown) => {
      if (!late) throw err
      return false
    }
  )
  void job
    .catch(() => undefined)
    .finally(() => {
      if (!late) return
      dropStage(stage, recorded)
      savePageTest.log.push({ target, result: 'late', lateEnded: true, folderLeft: fs.existsSync(stage) })
    })
  let ok: boolean | 'late'
  try {
    ok = await withinLimit(job, limitMs, 'late' as const)
  } catch (err) {
    dropStage(stage, recorded)
    throw err
  }
  if (ok === 'late') {
    late = true
    removeStage(stage)
    return { result: 'late' }
  }
  try {
    if (!ok || !fs.existsSync(staged)) return { result: 'failed' }
    const inTheWay = putInPlace(stage, staged, target, replace)
    if (inTheWay !== null) return { result: 'taken', name: inTheWay }
    if (!fs.existsSync(target)) return { result: 'failed' }
    const folder = path.parse(name).name + '_files'
    return folder !== own && fs.existsSync(path.join(dir, folder)) ? { result: 'saved', name: folder } : { result: 'saved' }
  } finally {
    dropStage(stage, recorded)
  }
}

/** types the engine's page save is left with: web pages, and XML, which may be styled into one */
const PAGE_TYPE = /^(text\/html|(text|application)\/([^/]+\+)?xml)$/i
/** how long a page is waited for to say what type it is */
const TYPE_LIMIT_MS = 1000
/**
 * the type is read in a world of its own, through the engine's own getter: a page can neither change that nor put an
 * element of that name in its place. (The headers of the answer are not seen for each load, for example not for a file)
 */
const TYPE_WORLD = 1076
const TYPE_OF = `Object.getOwnPropertyDescriptor(Document.prototype, 'contentType').get.call(document)`

/** the kinds of body a form is sent with, as the engine keeps them with a page: a text of its own, or the start of one */
const FORM_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'].map((x) => Buffer.from(x, 'utf16le'))
/** the kept state of a page says that a form was sent for it: one of its texts (each comes after its length) starts so */
function sentForm(pageState: string | undefined): boolean {
  const state = Buffer.from(pageState ?? '', 'base64')
  return FORM_TYPES.some((type) => {
    for (let i = state.indexOf(type, 4); i >= 0; i = state.indexOf(type, i + 1)) {
      const length = state.readUInt32LE(i - 4) * 2
      if (length === type.length || (length > type.length && length < 1000 && state.readUInt16LE(i + type.length) === 0x3b)) return true
    }
    return false
  })
}

/** what a tab loaded last: the address, and whether a form was sent for it */
const loaded = new WeakMap<WebContents, { url: string; form: boolean }>()
/**
 * a tab's main frame loaded a document (did-navigate). Noted then, because a script can later give the tab's entry another
 * address without a load, and the engine then forgets the form too
 */
export function noteLoaded(wc: WebContents, url: string): void {
  const h = wc.navigationHistory
  const entry = h.getEntryAtIndex(h.getActiveIndex())
  // (the event names the source of a page by the address of that page)
  loaded.set(wc, { url: /^view-source:/i.test(entry?.url ?? '') ? entry.url : url, form: sentForm(entry?.pageState) })
}

const NO_TYPE = 'This tab is still loading or does not answer, so nothing was saved; try again once it has loaded'
/** endings of local files that the engine shows as pages */
const PAGE_FILE = /\.(html?|xht(ml)?)$/i

/**
 * what a tab shows when that is no web page: where it can be fetched again, or what the person is told when it cannot;
 * null for a page. While the tab loads (or its script is busy), the engine holds a script for the world of its own back,
 * and what the page says in its own world is good for nothing. Then the type is '', and the answer to the request for the
 * document tells it (fetchDocument); where there is no such answer, the address does. The answer to a form is not asked
 * for again, so then nothing is saved
 */
export async function shownDocument(wc: WebContents): Promise<{ url: string; type: string } | { refused: string } | null> {
  const read = (ask: () => Promise<unknown>): Promise<string> =>
    withinLimit((async () => ask())(), TYPE_LIMIT_MS, '').then(
      (v) => (typeof v === 'string' ? v : ''),
      () => ''
    )
  const type = await read(() => wc.executeJavaScriptInIsolatedWorld(TYPE_WORLD, [{ code: TYPE_OF }]))
  if (PAGE_TYPE.test(type) || wc.isDestroyed()) return null
  const from = loaded.get(wc)
  if (!from) return type ? null : { refused: NO_TYPE }
  if (/^view-source:/i.test(from.url)) return null
  const { protocol, pathname } = new URL(from.url)
  if (!type) {
    if (from.form) return { refused: NO_TYPE }
    if (/^(about|swyr):$/.test(protocol)) return null
    if (/^(https?|data):$/.test(protocol)) return { url: from.url, type }
    return protocol !== 'blob:' && PAGE_FILE.test(pathname) ? null : { refused: NO_TYPE }
  }
  if (!/^(https?|file|data):$/.test(protocol)) return { refused: `Save Page As does not save a document with a ${protocol} address, so nothing was saved` }
  if (from.form) return { refused: 'This document is the answer to a form, which lathe does not send again, so it was not saved' }
  return { url: from.url, type }
}

/** a document that was asked for again and is coming: the name for it, and its bytes */
export interface ComingDocument {
  name: string
  body: Readable
  /** ends what is still under way; nothing of it is left */
  stop: () => void
}

/** the document is taken in while the person looks at the save panel until two buffers of this size are full */
const AHEAD_BYTES = 16 * 1024 * 1024
const MAX_REDIRECTS = 20

/** the usual endings of some types, the one to add first: a name with none of them gets it */
const ENDINGS: Record<string, string[]> = {
  'application/pdf': ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg', 'jfif'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/avif': ['avif'],
  'image/bmp': ['bmp'],
  'image/svg+xml': ['svg'],
  'audio/mpeg': ['mp3'],
  'audio/mp4': ['m4a', 'mp4'],
  'audio/ogg': ['ogg', 'oga', 'opus'],
  'audio/wav': ['wav'],
  'video/mp4': ['mp4', 'm4v'],
  'video/webm': ['webm'],
  'video/quicktime': ['mov']
}
/** the same for types whose files have many endings: only a name without one gets it */
const ENDING_IF_NONE: Record<string, string> = { 'text/plain': 'txt', 'application/json': 'json' }

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** the file name a Content-Disposition header gives, '' for none */
function givenName(disposition: string): string {
  const coded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;\s]+)/i.exec(disposition)?.[1]
  if (coded) return decoded(coded)
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(disposition)
  return decoded(plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2] ?? '')
}

/** the name suggested for a document: the server's, else the last part of the address; cleaned and cut as a page's is */
function documentName(given: string, url: string, type: string): string {
  const { protocol, pathname } = new URL(url)
  const name = given || (protocol === 'data:' ? 'download' : decoded(pathname.split('/').pop() ?? ''))
  // (a file type as such: letters and digits, not all of the name)
  const [, base, end] = /^(.+)\.([a-z0-9]{1,10})$/i.exec(name.trim()) ?? [undefined, name, '']
  const usual = ENDINGS[type.toLowerCase()]
  const whole = usual ? usual.includes(end.toLowerCase()) : end !== ''
  const add = usual?.[0] ?? ENDING_IF_NONE[type.toLowerCase()] ?? ''
  const stem = pageFileName(whole ? base : name).slice(0, -'.html'.length)
  const ending = whole ? end : add
  return fitName(ending ? `${stem}.${ending}` : stem)
}

const NOT_AGAIN = 'The document could not be fetched again, so nothing was saved'
const DANGEROUS = 'Save Page As does not save a file that can run or open something when it is opened, so nothing was saved'
/** the types of an answer that is a page, for a tab that did not tell its own */
const PAGE_ANSWER = /^(text\/html|application\/xhtml\+xml)$/
const mediaType = (header: string): string => header.split(/[;,]/)[0].trim().toLowerCase()

/** the request was sent on from https to an address without it, which was not asked */
class Unsafe extends Error {}

/** GET of an http or https address in the tab's session, with its cookies; the address where the redirects ended */
function ask(ses: Session, url: string, signal: AbortSignal): Promise<{ at: string; res: Electron.IncomingMessage; req: ClientRequest }> {
  return new Promise((resolve, reject) => {
    let at = url
    let hops = 0
    const req = net.request({ url, session: ses, credentials: 'include', redirect: 'manual' })
    const stop = (why = new Error('stopped')): void => {
      req.abort()
      reject(why)
    }
    signal.addEventListener('abort', () => stop(), { once: true })
    req.on('redirect', (_status, _method, next) => {
      at = new URL(next, at).href
      if (/^https:/i.test(url) && /^http:/i.test(at)) stop(new Unsafe())
      else if (/^https?:/i.test(at) && ++hops <= MAX_REDIRECTS) req.followRedirect()
      else stop()
    })
    req.on('response', (res) => resolve({ at, res, req }))
    req.on('error', reject)
    req.end()
  })
}

/**
 * asks for a document again (shownDocument gives its address and type). What the head of the answer says is judged here,
 * before anyone is asked where to save: a text is what the person is told when nothing is saved. An http answer has to
 * come from the document's origin, be a success and have the document's type. Without a type to compare with, the
 * answer's is taken: null when that is a page's. A name that a download would be warned about is refused. limitMs: the
 * longest wait for that head. over: ends the request and what comes of it, at any time
 */
export async function fetchDocument(ses: Session, { url, type }: { url: string; type: string }, limitMs: number, over: AbortController): Promise<ComingDocument | string | null> {
  // an error of it is met by whoever reads it (writeDocument)
  const body = new PassThrough({ highWaterMark: AHEAD_BYTES })
  body.on('error', () => undefined)
  const stop = (): void => over.abort()
  over.signal.addEventListener('abort', () => body.destroy(), { once: true })
  const coming = (from: Readable, kind = type, given = '', at = url): ComingDocument | string => {
    const name = documentName(given, at, kind)
    if (isDangerousDownload(name)) {
      from.on('error', () => undefined).destroy()
      return DANGEROUS
    }
    void pipeline(from, body, { signal: over.signal }).catch(() => undefined)
    return { name, body, stop }
  }
  if (/^file:/i.test(url)) {
    try {
      const file = await fs.promises.open(fileURLToPath(url), 'r')
      return coming(file.createReadStream())
    } catch {
      return 'The file could not be read again, so nothing was saved'
    }
  }
  if (/^data:/i.test(url)) {
    try {
      const res = await fetch(url)
      const kind = type || mediaType(res.headers.get('content-type') ?? '')
      if (!type && PAGE_ANSWER.test(kind)) return null
      return coming(Readable.from([Buffer.from(await res.arrayBuffer())]), kind)
    } catch {
      return NOT_AGAIN
    }
  }
  let late = false
  const timer = setTimeout(() => {
    late = true
    stop()
  }, limitMs)
  try {
    const { at, res, req } = await ask(ses, url, over.signal)
    const header = (name: string): string => [res.headers[name]].flat()[0] ?? ''
    const kind = mediaType(header('content-type'))
    let end: ComingDocument | string | null
    if (new URL(at).origin !== new URL(url).origin) end = 'This time the document came from another site, so nothing was saved'
    else if (res.statusCode < 200 || res.statusCode > 299) end = NOT_AGAIN
    else if (!type && PAGE_ANSWER.test(kind)) end = null
    else if (!kind || (type && kind !== type.toLowerCase())) end = `What the server sent this time is not marked as ${type ? 'the same' : 'any'} kind of document, so nothing was saved`
    else end = coming(res as unknown as Readable, kind, givenName(header('content-disposition')), at)
    if (typeof end === 'string' || !end) {
      req.abort()
      stop()
    }
    return end
  } catch (err) {
    stop()
    if (err instanceof Unsafe) return 'The server sent the request on to an address without https, so nothing was saved'
    if (late) return type ? 'The document did not come in time, so nothing was saved' : NO_TYPE
    return NOT_AGAIN
  } finally {
    clearTimeout(timer)
  }
}

/**
 * writes a document that is coming to the target, through a stage folder beside it as a page's save does. replace: as for
 * savePageWithin. limitMs: the longest wait for more of it. unmarked: the mark that a download gets could not be set (a
 * copy of a local file gets it too: the file may have it, and what is written here is a new one)
 */
export async function writeDocument(doc: ComingDocument, target: string, recorded: boolean, limitMs: number, replace?: fs.BigIntStats): Promise<SavePageEnd & { unmarked?: boolean }> {
  if (!replace && fileAt(target)) return { result: 'taken', name: path.basename(target) }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const stage = makeStage(path.dirname(target), recorded)
  const staged = path.join(stage, path.basename(target))
  let late = false
  let timer: NodeJS.Timeout | undefined
  const wait = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      late = true
      doc.stop()
    }, limitMs)
  }
  try {
    wait()
    await pipeline(
      doc.body,
      async function* (parts: AsyncIterable<Buffer>) {
        for await (const part of parts) {
          wait()
          yield part
        }
      },
      fs.createWriteStream(staged, { flags: 'wx' })
    )
    clearTimeout(timer)
    const mark = await quarantineFile(staged)
    const inTheWay = putInPlace(stage, staged, target, replace)
    if (inTheWay !== null) return { result: 'taken', name: inTheWay }
    return mark === 'failed' ? { result: 'saved', unmarked: true } : { result: 'saved' }
  } catch (err) {
    if (late) return { result: 'late' }
    throw err
  } finally {
    clearTimeout(timer)
    dropStage(stage, recorded)
  }
}
