// npm run sitecheck: real sites over the real network, measured from inside the app. The built app starts hidden
// on a temp profile with SWYR_TEST=1 and SWYR_SITECHECK=<file>; its main process opens each site in a normal tab,
// samples it, writes the rows and quits (src/main/test/SiteCheck.ts). Nothing attaches to the app (no remote
// debugging, no automation switches), so the sites see what a person's copy of swyr shows them.
// Rows: YouTube plays 60 s with no player error, Google search shows results, Reddit loads, Google Docs reaches the
// editor or the normal sign-in page, the ChatGPT login page shows its form. Each row is pass, fail or skipped-automation (only if a page still saw
// navigator.webdriver === true). Results: qa/out/sitecheck-results.json. Exits 0 when no row is fail.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ensureBuilt, outDir, repo, tempProfile } from './lib.mjs'
import { testElectron } from '../tests/harness.mjs'
import { watchdog } from './watchdog.mjs'

watchdog('sitecheck', 5)

// the app has its own run limit (220 s); this one stops it by PID if even that fails
const TIMEOUT_MS = 4 * 60 * 1000

ensureBuilt()
fs.mkdirSync(outDir, { recursive: true })
const file = path.join(outDir, 'sitecheck-results.json')
fs.rmSync(file, { force: true })

// the test copy of Electron: no Dock icon and no activation from the moment it starts
const electron = testElectron()
const env = { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: tempProfile('sitecheck'), SWYR_SITECHECK: file }
delete env.SWYR_AUDIO // pages stay muted
const child = spawn(electron, [path.join(repo, 'out/main/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
const log = []
child.stdout.on('data', (d) => log.push(String(d)))
child.stderr.on('data', (d) => log.push(String(d)))
let timedOut = false
const code = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    timedOut = true
    console.log(`app ${child.pid} still running after ${TIMEOUT_MS / 1000} s; stopping it`)
    process.kill(child.pid, 'SIGTERM')
    setTimeout(() => child.exitCode === null && child.signalCode === null && process.kill(child.pid, 'SIGKILL'), 3000).unref()
  }, TIMEOUT_MS)
  child.once('exit', (c, sig) => {
    clearTimeout(timer)
    resolve(c ?? sig)
  })
})

const lastStep = () => (log.join('').match(/\[sitecheck\] [^\n]*/g) ?? []).pop() ?? ''
let rows = []
try {
  rows = JSON.parse(fs.readFileSync(file, 'utf8')).rows ?? []
} catch {
  rows = []
}
const expected = ['youtube video plays for 60 s', 'google search results load', 'reddit loads', 'google docs reaches the editor or the sign-in page', 'chatgpt login page loads']
for (const name of expected) {
  if (!rows.some((r) => r.name === name)) rows.push({ name, status: 'fail', pass: false, driver: 'in-process', webdriver: null, detail: timedOut ? `runner timed out (${lastStep() || 'no step reported'})` : `no result (app exit ${code})` })
}
fs.writeFileSync(file, JSON.stringify({ rows }, null, 2) + '\n')
for (const r of rows) console.log(`${r.status.toUpperCase()} ${r.name}: ${r.detail}`)
const n = (st) => rows.filter((r) => r.status === st).length
if (n('fail')) console.log('app output tail:\n' + log.join('').slice(-1500))
console.log(`sitecheck: ${n('pass')} pass, ${n('skipped-automation')} skipped-automation, ${n('fail')} fail -> ${file}`)
process.exit(n('fail') === 0 ? 0 : 1)
