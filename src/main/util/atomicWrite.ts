// Write a file so that a reader (or the next launch) sees either the old content or the new, never part of one:
// the bytes go to a temporary file next to the target, which then takes the target's place in one rename.
import fs from 'node:fs'
import path from 'node:path'

let counter = 0

export async function writeFileAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${process.pid}.${++counter}.tmp`
  try {
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

const codeOf = (err: unknown): string => String((err as NodeJS.ErrnoException | null)?.code ?? '')

/** the path a file is at, links followed as the system does (a link to a file that is not there yet too) */
function placeOf(file: string, links = 0): string {
  const at = `${fs.realpathSync.native(path.dirname(file))}/${path.basename(file)}`
  let to: string
  try {
    to = fs.readlinkSync(at)
  } catch {
    return at
  }
  if (links > 32) throw Object.assign(new Error('too many links'), { code: 'ELOOP' })
  return placeOf(to.startsWith('/') ? to : `${path.dirname(at)}/${to}`, links + 1)
}

/**
 * write a file the person chose. One that is there already is replaced in one step, and only once the new one is
 * complete: when the write fails it stays as it was, and what was written is removed. The new file gets the old one's
 * permission bits, on a volume that takes them. A symbolic link stays one, and the file it leads to is the one
 * replaced. In a folder that takes no temporary file (macOS can allow the chosen file alone) a file that is not there
 * yet is written in place, and removed when that fails; one that is there is not touched
 */
export async function writeChosenFile(file: string, data: string): Promise<void> {
  const target = placeOf(file)
  const old = fs.statSync(target, { throwIfNoEntry: false })
  if (old) {
    if (!old.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' })
    // a file the person may not write is not replaced either
    fs.accessSync(target, fs.constants.W_OK)
  }
  const tmp = `${path.dirname(target)}/.lathe-${process.pid}-${++counter}.tmp`
  const write = async (to: string): Promise<void> => {
    let made = false
    try {
      // (made on its own first: only a file made here is removed)
      const handle = await fs.promises.open(to, 'wx', old ? old.mode & 0o777 : 0o666)
      made = true
      try {
        // (the mode given above loses the bits of the umask; when the volume refuses this the export goes on)
        if (old) await handle.chmod(old.mode & 0o777).catch(() => undefined)
        // (through the handle: by its path another file could stand there by now)
        await handle.writeFile(data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (to !== target) await fs.promises.rename(to, target)
    } catch (err) {
      if (made) await fs.promises.rm(to, { force: true }).catch(() => undefined)
      throw made ? err : Object.assign(new Error('not made'), { code: codeOf(err), notMade: true })
    }
  }
  try {
    await write(tmp)
  } catch (err) {
    if (old || !(err as { notMade?: true }).notMade || !['EPERM', 'EACCES'].includes(codeOf(err))) throw err
    await write(target)
  }
}

/** what to tell the person when writeChosenFile failed: what was not saved, and why where that is known */
export function notWritten(what: string, err: unknown): string {
  const code = codeOf(err)
  const why = code === 'ENOSPC' || code === 'EDQUOT' ? 'the disk is full' : ['EPERM', 'EACCES', 'EROFS'].includes(code) ? 'lathe may not write in that place' : 'the file could not be written'
  return `${what} not exported: ${why}. A file that was there before is unchanged.`
}
