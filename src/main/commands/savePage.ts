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
import { app, type WebContents } from 'electron'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { withinLimit } from './pageRun'
import { onQuitCleanup } from '../util/QuitCleanup'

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
