// Temp folders for the QA scripts, with the test harness's rules (tests/harness.mjs tmpDir): every folder made here
// (mkdtemp under the system temp folder, or under `parent`) is removed when the script exits, also when it fails or
// is stopped with Ctrl-C; SWYR_TEST_KEEP=1 keeps them for debugging. Only folders made here are ever removed: a
// finder's output folders (--out, --work, --profiles) are the caller's and are never made or removed through this.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const keep = process.env.SWYR_TEST_KEEP === '1'
const owned = new Set()

/** removes a folder made by tmpDir now (a no-op for any other path, and with SWYR_TEST_KEEP=1) */
export function dropTmpDir(dir) {
  if (keep || !owned.has(dir)) return
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    owned.delete(dir)
  } catch (e) {
    console.error(`[qa] could not remove ${dir}: ${e.code ?? e.message}`)
  }
}

/** makes a temp folder named prefix + random characters, removed when the process exits */
export function tmpDir(prefix, parent = os.tmpdir()) {
  fs.mkdirSync(parent, { recursive: true })
  const dir = fs.mkdtempSync(path.join(parent, prefix))
  owned.add(dir)
  return dir
}

process.on('exit', () => {
  for (const dir of [...owned]) dropTmpDir(dir)
})
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(sig, () => process.exit(code)) // runs the exit cleanup above
}
