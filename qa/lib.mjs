// Shared pieces for the QA scripts (sweep, sitecheck, reliability): launching the built app hidden on a temp
// profile, and running JavaScript in its renderers.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { launch, repo, sleep } from '../tests/harness.mjs'
import { tmpDir } from './tmp.mjs'

export { launch, repo, sleep }

export const outDir = path.join(repo, 'qa/out')

// a small warm cache and a renderer cap keep the process count low, as in the test suite
process.env.SWYR_WARM_TABS ??= '2'
process.env.SWYR_RENDERER_LIMIT ??= '4'

/** build out/ when it is missing or older than src/ (the QA scripts always drive the built app) */
export function ensureBuilt() {
  const main = path.join(repo, 'out/main/index.js')
  const newest = (dir) => {
    let t = 0
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs)
    }
    return t
  }
  if (fs.existsSync(main) && fs.statSync(main).mtimeMs >= newest(path.join(repo, 'src'))) return
  const r = spawnSync('npm', ['run', '--silent', 'build'], { cwd: repo, stdio: ['ignore', 'ignore', 'inherit'] })
  if (r.status !== 0) throw new Error('build failed')
}

/** a profile folder for one run, removed when the script exits (qa/tmp.mjs) */
export function tempProfile(tag) {
  return tmpDir(`swyr-qa-${tag}-`)
}

export function writeJson(name, data) {
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, name)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  return file
}

/** run JavaScript in the first web contents whose URL starts with prefix */
export function jsIn(t, prefix, code) {
  return t.app.evaluate(async ({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : '__no_contents__'
  }, [prefix, code])
}

export async function waitForJs(t, prefix, code, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await jsIn(t, prefix, code).catch(() => null)
    if (v && v !== '__no_contents__') return v
    await sleep(200)
  }
  throw new Error('timeout waiting for ' + label)
}

// the sweep's detectors live in detectors.mjs
export { detectorSource, KINDS } from './detectors.mjs'
