// The copy of Electron.app that test runs start (tests/harness.mjs testElectron): how it is made, and checked before each use.
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

const PLIST = 'Electron.app/Contents/Info.plist'

/**
 * What is wrong with the copy in dir, or null when it is whole. macOS removes old files from the temp folder every
 * night, one by one, so each file, folder and link of the source is looked for: a file by its size, a link by its
 * target. Info.plist, which differs, has to say LSUIElement: without it the app gets a Dock icon.
 */
export function copyFault(src, dir) {
  if (!fs.existsSync(path.join(dir, 'ready'))) return 'ready'
  const walk = (from, rel) => {
    const a = fs.lstatSync(from)
    const to = path.join(dir, rel)
    const b = fs.lstatSync(to, { throwIfNoEntry: false })
    if (!b) return rel
    if (a.isSymbolicLink()) return b.isSymbolicLink() && fs.readlinkSync(from) === fs.readlinkSync(to) ? null : rel
    if (a.isDirectory()) {
      if (!b.isDirectory()) return rel
      for (const name of fs.readdirSync(from)) {
        const fault = walk(path.join(from, name), path.join(rel, name))
        if (fault) return fault
      }
      return null
    }
    return b.isFile() && (rel === PLIST || a.size === b.size) ? null : rel
  }
  const fault = walk(src, 'Electron.app')
  if (fault) return fault
  try {
    const said = execFileSync('plutil', ['-extract', 'LSUIElement', 'raw', path.join(dir, PLIST)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return said.trim() === 'true' ? null : PLIST
  } catch {
    return PLIST
  }
}

/**
 * Leaves a whole copy of src (an Electron.app) in dir, or throws. A copy that is not whole is replaced: the new one is
 * made in a folder of its own, "ready" is written in it last, and it takes the place of the old one by a rename.
 */
export function ensureCopy(src, dir) {
  if (!copyFault(src, dir)) return
  const tmp = `${dir}.${process.pid}`
  const old = `${tmp}.old`
  const remove = (d) => fs.rmSync(d, { recursive: true, force: true })
  try {
    remove(tmp)
    fs.mkdirSync(tmp, { recursive: true })
    try {
      execFileSync('cp', ['-c', '-R', src, path.join(tmp, 'Electron.app')], { stdio: 'pipe' }) // an APFS clone: no extra disk space
    } catch {
      remove(tmp)
      fs.mkdirSync(tmp, { recursive: true })
      execFileSync('cp', ['-R', src, path.join(tmp, 'Electron.app')])
    }
    execFileSync('plutil', ['-replace', 'LSUIElement', '-bool', 'YES', path.join(tmp, PLIST)])
    fs.writeFileSync(path.join(tmp, 'ready'), '')
    // another run can have made it in the meantime
    if (copyFault(src, dir)) {
      remove(old)
      if (fs.existsSync(dir)) fs.renameSync(dir, old)
      fs.renameSync(tmp, dir)
    }
  } catch (e) {
    // two runs that replace it at once: one rename fails, and the copy the other run left is judged below
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e
  } finally {
    remove(tmp)
    remove(old)
  }
  const fault = copyFault(src, dir)
  if (fault) throw new Error(`the test copy of Electron in ${dir} is not whole (${fault}); no app was started`)
}

/**
 * The program test runs start, in a whole copy of the Electron.app of `repo`: one copy for each Electron build. A full
 * run gives every file a temp folder of its own and names the shared one, where the copy is, in SWYR_TEST_SHARED_TMP.
 */
export function electronCopy(repo) {
  const src = path.join(repo, 'node_modules/electron/dist/Electron.app')
  if (process.platform !== 'darwin') return null
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules/electron/package.json'), 'utf8')).version
  const made = Math.round(fs.statSync(path.join(src, 'Contents/MacOS/Electron')).mtimeMs)
  const dir = path.join(process.env.SWYR_TEST_SHARED_TMP || os.tmpdir(), 'swyr-test-electron', `${version}-${made}`)
  ensureCopy(src, dir)
  return path.join(dir, 'Electron.app/Contents/MacOS/Electron')
}
