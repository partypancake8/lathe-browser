// The macOS quarantine mark on downloaded files. The engine does not set it, and without it Gatekeeper never checks a
// downloaded app or installer when it is opened. It is set on each downloaded file only: the Info.plist switch
// (LSFileQuarantineEnabled) would mark every file swyr writes, its own updates among them.
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'

/** "downloaded from the internet, not opened yet", as other browsers write it */
const FLAGS = '0081'
const TOOL = '/usr/bin/xattr'
/** a disk that takes longer than this to write the mark counts as one that failed */
const LIMIT_MS = 10_000

/**
 * marked; unsupported: the file is on a disk that keeps no such marks (or is gone already), nothing can be done;
 * failed: the disk could hold it, but it was not written
 */
export type MarkResult = 'marked' | 'unsupported' | 'failed'

/** the address a file came from is not recorded */
const args = (file: string): string[] => ['-w', 'com.apple.quarantine', `${FLAGS};${Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')};swyr;`, file]

/** test runs: 'fail' and 'unsupported' stand in for what the tool says on such a disk, 'slow' takes 1.5 s first */
const testMode = (): string => (process.env.SWYR_TEST === '1' ? (process.env.SWYR_TEST_QUARANTINE ?? '') : '')

/** mark a downloaded file, without holding up the app; a download is shown as finished only after this */
export async function quarantineFile(file: string): Promise<MarkResult> {
  if (process.platform !== 'darwin') return 'unsupported'
  const mode = testMode()
  if (mode === 'slow') await new Promise((r) => setTimeout(r, 1500))
  const error = await new Promise<string | null>((resolve) => {
    if (mode === 'fail') return resolve('[Errno 1] Operation not permitted')
    if (mode === 'unsupported') return resolve('[Errno 45] Operation not supported')
    execFile(TOOL, args(file), { timeout: LIMIT_MS, env: { LANG: 'C' } }, (err, _out, stderr) => resolve(err ? stderr || err.message : null))
  })
  if (error === null) return 'marked'
  // ENOTSUP and EOPNOTSUPP: the disk itself has no place for it
  return /\[Errno (45|102)\]/.test(error) || !fs.existsSync(file) ? 'unsupported' : 'failed'
}

/** the same as swyr quits, when nothing can be waited for */
export function quarantineFileNow(file: string): void {
  if (process.platform !== 'darwin') return
  try {
    execFileSync(TOOL, args(file), { stdio: 'ignore', timeout: 1000 })
  } catch {
    /* the quit goes on */
  }
}
