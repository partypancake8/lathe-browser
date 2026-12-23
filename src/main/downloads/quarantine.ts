// The macOS quarantine mark on downloaded files. The engine does not set it, and without it Gatekeeper never checks a
// downloaded app or installer when it is opened. It is set on each downloaded file only: the Info.plist switch
// (LSFileQuarantineEnabled) would mark every file swyr writes, its own updates among them.
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** "downloaded from the internet, not opened yet", as other browsers write it */
const FLAGS = '0081'
const TOOL = '/usr/bin/xattr'
/** a disk that takes longer than this to write the mark counts as one that failed */
const LIMIT_MS = 10_000

/**
 * marked; unsupported: the file is on a disk that keeps no such marks (or is gone already), nothing can be done;
 * failed: anything else, a time out and an unknown error included
 */
export type MarkResult = 'marked' | 'unsupported' | 'failed'

/** the address a file came from is not recorded; the file comes after "--", whatever it is called */
const args = (file: string): string[] => ['-w', 'com.apple.quarantine', `${FLAGS};${Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')};lathe;`, '--', file]

/** test runs: 'fail' (this file only), 'unsupported' (the whole disk), 'stuck' (no answer), 'slow' (1.5 s first) */
const testMode = (): string => (process.env.SWYR_TEST === '1' ? (process.env.SWYR_TEST_QUARANTINE ?? '') : '')

/** how the tool ended: its exit status and what it said, or null when it did not end by itself (time out, not started) */
type Ended = { status: number; said: string } | null
const runTool = (tool: string, list: string[], limit: number, cwd?: string): Promise<Ended> =>
  new Promise((resolve) => {
    try {
      execFile(tool, list, { timeout: limit, cwd, env: { LANG: 'C' } }, (err, _out, stderr) => {
        if (!err) resolve({ status: 0, said: '' })
        else resolve(typeof err.code === 'number' && !err.killed ? { status: err.code, said: stderr } : null)
      })
    } catch {
      // some reasons not to start are thrown instead of told: the file is one that could not be marked
      resolve(null)
    }
  })

const PROBE = '.swyr-mark-probe-'
/** a probe this much older than a new one is taken for one that a crash left */
const PROBE_LEFT_MS = 60_000

/** removes the empty probe files a crash left in a folder, told by their name, their age and their owner, which is the new probe's */
async function dropOldProbes(dir: string, probe: string): Promise<void> {
  try {
    const own = await fs.promises.lstat(probe)
    for (const name of await fs.promises.readdir(dir)) {
      if (!name.startsWith(PROBE) || !/^[0-9a-f]{12}$/.test(name.slice(PROBE.length))) continue
      const file = path.join(dir, name)
      const st = await fs.promises.lstat(file)
      if (st.isFile() && st.size === 0 && st.uid === own.uid && own.mtimeMs - st.mtimeMs > PROBE_LEFT_MS) await fs.promises.unlink(file)
    }
  } catch {
    /* the next probe tries again */
  }
}

/**
 * a disk with no place for the mark: asked with an empty file of swyr's own beside the download. The download's own
 * error is never read, as it holds the file's name, which the server chose; here the tool is given a name without any
 * folder, so nothing it says comes from outside.
 */
async function diskHasNoMarks(dir: string): Promise<boolean> {
  const name = `${PROBE}${randomBytes(6).toString('hex')}`
  const probe = path.join(dir, name)
  try {
    await fs.promises.writeFile(probe, '', { flag: 'wx' })
  } catch {
    return false
  }
  await dropOldProbes(dir, probe)
  const ended = testMode() === 'unsupported' ? { status: 1, said: `xattr: [Errno 45] Operation not supported: '${name}'` } : await runTool(TOOL, args(name), LIMIT_MS, dir)
  await fs.promises.unlink(probe).catch(() => undefined)
  // ENOTSUP and EOPNOTSUPP, at the very start of what it says
  return ended !== null && ended.status !== 0 && /^xattr: \[Errno (45|102)\] /.test(ended.said)
}

/** mark a downloaded file, without holding up the app; a download is shown as finished only after this */
export async function quarantineFile(file: string): Promise<MarkResult> {
  if (process.platform !== 'darwin') return 'unsupported'
  const mode = testMode()
  if (mode === 'slow') await new Promise((r) => setTimeout(r, 1500))
  let ended: Ended
  if (mode === 'fail' || mode === 'unsupported') ended = { status: 1, said: '' }
  else if (mode === 'stuck') ended = await runTool('/bin/sleep', ['5'], 300)
  else ended = await runTool(TOOL, args(file), LIMIT_MS)
  if (ended?.status === 0) return 'marked'
  if (!fs.existsSync(file)) return 'unsupported'
  return ended !== null && (await diskHasNoMarks(path.dirname(file))) ? 'unsupported' : 'failed'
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
