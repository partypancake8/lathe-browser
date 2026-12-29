// Save Page As writes into a hidden folder of its own beside the chosen file, and moves the page (and its
// resource folder) into place only once the save has finished in time. A save that runs past its limit leaves
// nothing behind: its folder is removed at once, which ends the engine's writes with an error, and removed again
// when the engine reports the job over, so no page appears later after the person was told it was not saved.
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

/** changed: the tab went on to another page before the save began, so there was none */
export type SavePageResult = 'saved' | 'failed' | 'late' | 'changed'

/** test runs: what each save did, and what happened to a late one's folder when its job ended */
export const savePageTest = {
  log: [] as Array<{ target: string; result: SavePageResult; told?: string; lateEnded?: boolean; folderLeft?: boolean }>
}

/** moves every entry of `from` into `to`; a folder already there gets the new files, nothing else in it goes */
function moveInto(from: string, to: string): void {
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name)
    const dest = path.join(to, name)
    const srcDir = fs.lstatSync(src).isDirectory()
    const destDir = fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory() === true
    if (srcDir && destDir) moveInto(src, dest)
    else fs.renameSync(src, dest)
  }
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

/** writes the page to target within limitMs: 'saved', 'failed' (an error or no file written), or 'late' */
export async function savePageWithin(wc: WebContents, target: string, format: 'HTMLOnly' | 'HTMLComplete', limitMs: number): Promise<SavePageResult> {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  // a private window's save is never written to the record (only the quit removes its folder)
  const recorded = wc.session.isPersistent()
  const stage = makeStage(dir, recorded)
  // the staged file keeps the chosen name, so the resource folder the engine makes (and the page's links to it)
  // already carry the names they will have in place
  const staged = path.join(stage, path.basename(target))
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
    return 'late'
  }
  try {
    if (!ok || !fs.existsSync(staged)) return 'failed'
    moveInto(stage, dir)
    return fs.existsSync(target) ? 'saved' : 'failed'
  } finally {
    dropStage(stage, recorded)
  }
}
