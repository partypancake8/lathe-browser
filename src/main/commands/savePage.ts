// Save Page As writes into a hidden folder of its own beside the chosen file, and moves the page (and its
// resource folder) into place only once the save has finished in time. A save that runs past its limit leaves
// nothing behind: its folder is removed at once, which ends the engine's writes with an error, and removed again
// when the engine reports the job over, so no page appears later after the person was told it was not saved.
import type { WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { withinLimit } from './pageRun'

export type SavePageResult = 'saved' | 'failed' | 'late'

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

/** removes the save's own folder (made by mkdtemp below, never anything else) */
function removeStage(stage: string): void {
  try {
    fs.rmSync(stage, { recursive: true, force: true })
  } catch {
    // already gone, or the engine still holds a file in it: the job's end removes it again
  }
}

/** writes the page to target within limitMs: 'saved', 'failed' (an error or no file written), or 'late' */
export async function savePageWithin(wc: WebContents, target: string, format: 'HTMLOnly' | 'HTMLComplete', limitMs: number): Promise<SavePageResult> {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const stage = fs.mkdtempSync(path.join(dir, '.swyr-saving-'))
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
      removeStage(stage)
      savePageTest.log.push({ target, result: 'late', lateEnded: true, folderLeft: fs.existsSync(stage) })
    })
  let ok: boolean | 'late'
  try {
    ok = await withinLimit(job, limitMs, 'late' as const)
  } catch (err) {
    removeStage(stage)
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
    removeStage(stage)
  }
}
