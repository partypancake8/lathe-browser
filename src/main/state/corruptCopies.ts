// The copies kept of a saved file that did not load whole: <file>.corrupt-<time>, beside it.
import fs from 'node:fs'
import path from 'node:path'

/** how many copies of one damaged file are kept when one more is made, that one included */
const CORRUPT_KEPT = 5

/** the copies of a damaged file, oldest first; with an ending, the files named like a copy with it added */
export function corruptCopies(of: string, ending = ''): string[] {
  const name = `${path.basename(of)}.corrupt-`
  const stamp = (f: string): string => f.slice(name.length, f.length - ending.length)
  const time = (f: string): number => Number(stamp(f))
  const dir = path.dirname(of)
  try {
    const all = fs.readdirSync(dir).filter((f) => f.startsWith(name) && f.endsWith(ending) && /^\d+$/.test(stamp(f)))
    return all.sort((a, b) => time(a) - time(b)).map((f) => path.join(dir, f))
  } catch {
    return []
  }
}

export function removeCopy(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch (err) {
    console.error(`[swyr] could not remove ${path.basename(file)}`, err instanceof Error ? err.message : err)
  }
}

/** after a copy was made: it and the newest others stay, CORRUPT_KEPT in all (also when the clock was ahead before) */
export function removeOlderCopies(of: string, made: string): void {
  const others = corruptCopies(of).filter((f) => f !== made)
  for (const file of others.slice(0, Math.max(0, others.length - (CORRUPT_KEPT - 1)))) removeCopy(file)
}

/** a copy of a damaged file as it is now, which gets its name once it is whole; throws when it cannot be made. A file that is gone has none */
export function keepCorruptCopy(of: string): void {
  // what an earlier one cut off by a kill left
  for (const file of corruptCopies(of, '.tmp')) removeCopy(file)
  const copy = `${of}.corrupt-${Date.now()}`
  const tmp = `${copy}.tmp`
  try {
    fs.copyFileSync(of, tmp)
    fs.renameSync(tmp, copy)
  } catch (err) {
    removeCopy(tmp)
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(of)) return
    throw err
  }
  removeOlderCopies(of, copy)
}
