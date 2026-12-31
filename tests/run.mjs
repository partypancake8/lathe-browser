// npm test: unit checks, then headless end-to-end flows against out/ (built by npm test).
//
//   node tests/run.mjs [--jobs=N] [--list] [file ...]
//
// Up to four files run at a time (--jobs=1: one after another), each as a process of its own with a temp folder of
// its own. The files in ALONE run after the others, one at a time with nothing beside them. A file that fails
// beside others runs once more alone at the end: when it passes there it is listed as "failed in parallel, passed
// alone". The exit code is 1 when a file fails alone. Named files run instead of the whole list; --list prints the list.
// Each file's output goes to qa/out/test-logs/<file>.log, and its time to qa/out/test-times.json, which the next run
// reads to start the longest files first.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFocusGuard } from '../qa/focus-guard.mjs'
import { electronCopy } from './electron-copy.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(here, '..')
const MAX_JOBS = 4

/** S11 and S12 of speed40 fail when a page is held up for too long, which anything that runs beside them can cause too */
const ALONE = ['speed40-e2e.mjs']
/** files that write the system's clipboard, which every process shares: never two of them at a time */
const CLIPBOARD = ['p1-rows.mjs', 'page-parity.mjs', 'parity.mjs', 'round3c-e2e.mjs', 'window-own-tabs-e2e.mjs']
/** minutes a file may take before it is stopped and counts as failed */
const LIMIT_MIN = 15
const LONGER_MIN = { 'settle-e2e.mjs': 30, 'speed40-e2e.mjs': 25, 'unlock129-e2e.mjs': 25 }

const listed = []
for (const file of ['unit.mjs', 'swipe-unit.mjs', 'platform-unit.mjs', 'unit-3a.mjs', 'livefolders-unit.mjs', 'site-sweep-unit.mjs', 'quit-unit.mjs', 'downloads-guard-e2e.mjs', 'e2e.mjs', 'e2e-sidebar.mjs', 'views.mjs', 'platform-e2e.mjs', 'documents-e2e.mjs', 'round3c-e2e.mjs', 'cmd-k.mjs', 'find-page-first.mjs', 'updater.mjs', 'security.mjs', 'leave-hostile.mjs', 'popup-frames.mjs', 'tab-navigation.mjs', 'swipe-nav.mjs', 'passkeys-e2e.mjs', 'ext-apis-e2e.mjs', 'ext-gaps-e2e.mjs', 'auth-providers-e2e.mjs', 'ext-requests-e2e.mjs', 'ext-permission-gates-e2e.mjs', 'ext-gates2-e2e.mjs', 'ext-misc-e2e.mjs', 'requests-fail-e2e.mjs', 'session-cookies-e2e.mjs', 'ext-identity-e2e.mjs', 'ext-runtime-e2e.mjs', 'ext-api-gaps-e2e.mjs', 'ext-ui2-e2e.mjs', 'app-links-e2e.mjs', 'blocker-retry-e2e.mjs', 'https-first-e2e.mjs', 'ext-probe-e2e.mjs', 'permission-prompts.mjs', 'permission-state.mjs', 'requirements-e2e.mjs', 'p0-rows.mjs', 'p1-rows.mjs', 'p1-rows-c.mjs', 'p1-safety.mjs', 'p0-standins.mjs', 'engine-age.mjs', 'no-window-drag.mjs', 'page-parity.mjs', 'parity.mjs', 'notes-3.mjs', 'signin-2.mjs', 'notes-4.mjs', 'soak-findings-e2e.mjs', 'restore-state-e2e.mjs', 'site-compat-e2e.mjs', 'security-hunt-e2e.mjs', 'protocol-gesture-e2e.mjs', 'core-dataloss-e2e.mjs', 'core2-e2e.mjs', 'ui-hunt-e2e.mjs', 'win2-e2e.mjs', 'safe3-e2e.mjs', 'sites2-e2e.mjs', 'restore2-e2e.mjs', 'ext4-e2e.mjs', 'ext5-e2e.mjs', 'procs-e2e.mjs', 'hunt6-e2e.mjs', 'misc5-e2e.mjs', 'find2-e2e.mjs', 'restart-e2e.mjs', 'cmd8-e2e.mjs', 'ui9-e2e.mjs', 'cmd10-e2e.mjs', 'shell12-e2e.mjs', 'small7-e2e.mjs', 'web11-e2e.mjs', 'notes15-e2e.mjs', 'net14-e2e.mjs', 'crash16-e2e.mjs', 'settle-e2e.mjs', 'ext17-e2e.mjs', 'reload18-e2e.mjs', 'new19-e2e.mjs', 'nav20-e2e.mjs', 'behave21-e2e.mjs', 'crash22-e2e.mjs', 'safe23-e2e.mjs', 'quit24-e2e.mjs', 'dl25-e2e.mjs', 'quit27-e2e.mjs', 'frame29-e2e.mjs', 'quit30-e2e.mjs', 'site31-e2e.mjs', 'ext45-e2e.mjs', 'search43-e2e.mjs', 'dl42-e2e.mjs', 'dl55-e2e.mjs', 'perm44-e2e.mjs', 'ext47-e2e.mjs', 'speed40-e2e.mjs', 'feel41-e2e.mjs', 'state49-e2e.mjs', 'perm50-e2e.mjs', 'focus57-e2e.mjs', 'focus58-e2e.mjs', 'focus62-e2e.mjs', 'net51-e2e.mjs', 'win52-e2e.mjs', 'ext54-e2e.mjs', 'extstart89-e2e.mjs', 'crash66-e2e.mjs', 'misc69-e2e.mjs', 'ext64-e2e.mjs', 'dl79-e2e.mjs', 'dl80-e2e.mjs', 'priv74-e2e.mjs', 'blocker75-e2e.mjs', 'sec77-e2e.mjs', 'perm78-e2e.mjs', 'perm81-e2e.mjs', 'unload91-e2e.mjs', 'retry90-e2e.mjs', 'dl89-e2e.mjs', 'dl92-e2e.mjs', 'quit93-e2e.mjs', 'perm95-e2e.mjs', 'close97-e2e.mjs', 'perm99-e2e.mjs', 'state98-e2e.mjs', 'crash104-e2e.mjs', 'close100-e2e.mjs', 'import101-e2e.mjs', 'brand107-e2e.mjs', 'imp108-e2e.mjs', 'dl109-e2e.mjs', 'profile-delete-e2e.mjs', 'blank123-e2e.mjs', 'icon-keep-e2e.mjs', 'unlock129-e2e.mjs', 'window-own-tabs-e2e.mjs', 'no-spaces-e2e.mjs', 'window-leak-e2e.mjs', 'win-icons2-e2e.mjs', 'fullscreen152-e2e.mjs', 'signin-return-e2e.mjs', 'backkeys155-e2e.mjs', 'history-restart-e2e.mjs', 'win-shared3-e2e.mjs', 'priv168-e2e.mjs', 'live-folders-e2e.mjs', 'dlind170-e2e.mjs', 'nowindow169-e2e.mjs', 'dlsafe171-e2e.mjs', 'keys172-e2e.mjs', 'find173-e2e.mjs', 'rules177-e2e.mjs', 'media178-e2e.mjs', 'hist180-e2e.mjs', 'notes179-e2e.mjs', 'https183-e2e.mjs', 'errpage184-e2e.mjs', 'savepage185-e2e.mjs', 'httpgap187-e2e.mjs', 'permsheet186-e2e.mjs', 'pdfsave188-e2e.mjs', 'split191-e2e.mjs', 'panel190-e2e.mjs', 'safe192-e2e.mjs', 'signin195-e2e.mjs', 'hidalert196-e2e.mjs', 'frame198-e2e.mjs', 'frame197-e2e.mjs', 'silent199-e2e.mjs', 'early201-e2e.mjs', 'popup202-e2e.mjs', 'privad204-e2e.mjs', 'authnote205-e2e.mjs', 'framemenu206-e2e.mjs', 'privtoken211-e2e.mjs', 'privforget212-e2e.mjs', 'extpriv213-e2e.mjs', 'extprompt215-e2e.mjs', 'histimp217-e2e.mjs', 'bmkeep219-e2e.mjs', 'notelink220-e2e.mjs', 'importrt216-e2e.mjs', 'fuzzy222-e2e.mjs']) {
  listed.push(file)
}

// a file that was renamed or removed would lose its place without a word
for (const f of [...ALONE, ...CLIPBOARD, ...Object.keys(LONGER_MIN)]) if (!listed.includes(f)) throw new Error(`tests/run.mjs names ${f}, which is not in the list`)

const usage = (why) => {
  console.error(`${why}\nusage: node tests/run.mjs [--jobs=1 to ${MAX_JOBS}] [--list] [file ...]`)
  process.exit(2)
}
let jobs = MAX_JOBS
const named = []
for (const a of process.argv.slice(2)) {
  const n = /^--jobs=(\d+)$/.exec(a)
  if (a === '--list') {
    console.log(listed.join('\n'))
    process.exit(0)
  } else if (n && Number(n[1]) >= 1 && Number(n[1]) <= MAX_JOBS) jobs = Number(n[1])
  else if (a.startsWith('-')) usage(`cannot take ${a}`)
  else if (!listed.includes(path.basename(a))) usage(`${a} is not in the list`)
  else named.push(path.basename(a))
}
const files = named.length ? [...new Set(named)] : listed

const started = Date.now()
const minutes = (ms) => `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`

// nothing the tests start may take focus or put a window on screen (qa/out/focus-guard-test.json)
const guard = startFocusGuard('test')

const logs = path.join(repo, 'qa/out/test-logs')
fs.mkdirSync(logs, { recursive: true })
const timesFile = path.join(repo, 'qa/out/test-times.json')
let times = {}
try {
  times = JSON.parse(fs.readFileSync(timesFile, 'utf8'))
} catch {
  // no run was timed yet
}

// every temp folder tests/harness.mjs makes is listed here; the last lines report how many were left behind
const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-run-'))
const ledger = path.join(runDir, 'created.txt')
fs.writeFileSync(ledger, '')
function reportTemp() {
  const made = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean)
  const left = made.filter((d) => fs.existsSync(d))
  console.log(`harness temp folders: ${made.length} created, ${left.length} remain`)
  for (const d of left.slice(0, 20)) console.log(`  left: ${d}`)
  if (process.env.SWYR_TEST_KEEP !== '1') fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

// the finders' own checks that start no app and load no site
for (const file of ['errorlog-selftest.mjs', 'compare-selftest.mjs']) {
  const r = spawnSync(process.execPath, [path.join(here, '../qa/find', file)], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error(`FAILED: qa/find/${file}`)
    reportTemp()
    process.exit(r.status ?? 1)
  }
}

/** pid -> { parent, command } of every process under `root`, itself included */
function tree(root) {
  const all = new Map()
  for (const l of execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)
    if (m) all.set(Number(m[1]), { parent: Number(m[2]), command: m[3] })
  }
  const under = new Map()
  const add = (pid) => {
    if (!all.has(pid) || under.has(pid)) return
    under.set(pid, all.get(pid))
    for (const [p, x] of all) if (x.parent === pid) add(p)
  }
  add(root)
  return { all, under }
}

/** ends a test file and the apps it started: asked first, which lets it clean up, and 10 s later by force */
async function stop(child) {
  const { under } = tree(child.pid)
  child.kill('SIGTERM')
  await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 10000))])
  const { all } = tree(child.pid)
  for (const [pid, { command }] of under) {
    // the same process still, not another one that got its number
    if (all.get(pid)?.command !== command) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // ended in the meantime
    }
  }
}

const running = new Map()
let count = 0
/** runs one file; `how` names the part of the run in its line and its log */
function run(file, how) {
  const tmp = path.join(runDir, String(++count))
  fs.mkdirSync(tmp)
  const log = path.join(logs, `${file}${how === 'again' ? '.again' : ''}.log`)
  const out = fs.openSync(log, 'w')
  const at = Date.now()
  const child = spawn(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(here, file)], {
    stdio: ['ignore', out, out],
    // what is made once and shared by all files stays in the system's temp folder
    env: { ...process.env, SWYR_TEST_LEDGER: ledger, SWYR_TEST_SHARED_TMP: os.tmpdir(), TMPDIR: tmp }
  })
  fs.closeSync(out)
  running.set(child, file)
  const limit = (LONGER_MIN[file] ?? LIMIT_MIN) * 60000
  let late = false
  const timer = setTimeout(() => {
    late = true
    void stop(child)
  }, limit)
  return new Promise((resolve) => {
    child.once('error', (err) => resolve({ file, log, ok: false, end: err.message, ms: Date.now() - at }))
    child.once('exit', (code, signal) => resolve({ file, log, ok: code === 0 && !late, end: late ? `stopped after ${limit / 60000} min` : signal ? `signal ${signal}` : `exit ${code}`, ms: Date.now() - at }))
  }).then((r) => {
    clearTimeout(timer)
    running.delete(child)
    console.log(`${r.ok ? 'pass' : 'FAIL'} ${file} ${r.end} ${(r.ms / 1000).toFixed(1)} s (${how}, load ${os.loadavg()[0].toFixed(1)})`)
    if (r.ok) {
      times[file] = Math.round(r.ms / 100) / 10
      fs.writeFileSync(timesFile, JSON.stringify(times, null, 1) + '\n')
    } else {
      const text = fs.readFileSync(log, 'utf8').trimEnd().split('\n')
      console.log(text.slice(-40).map((l) => '    ' + l).join('\n') + `\n    (${text.length} lines in ${path.relative(repo, log)})`)
    }
    return r
  })
}

let ending = false
async function endRun(why, code) {
  if (ending) return
  ending = true
  console.log(`${why}: the run stops`)
  await Promise.all([...running.keys()].map(stop))
  reportTemp()
  process.exit(code)
}
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(sig, () => void endRun(sig, code))
setInterval(() => guard.result?.violations.length && void endRun('something took focus or showed on screen', 4), 200).unref()

// before the first file starts: files that start at once would each find no copy and make one
electronCopy(repo)

const results = []
// longest first, so that no long file is left to run on its own at the end; one that was never timed counts as long
const queue = files.filter((f) => !ALONE.includes(f))
if (jobs > 1) queue.sort((a, b) => (times[b] ?? 1e9) - (times[a] ?? 1e9))
const inUse = (file) => CLIPBOARD.includes(file) && [...running.values()].some((f) => CLIPBOARD.includes(f))
async function worker() {
  while (queue.length && !ending) {
    const i = queue.findIndex((f) => !inUse(f))
    // only files that share something with one that runs are left: the one that runs takes them on
    if (i < 0) return
    results.push(await run(queue.splice(i, 1)[0], jobs > 1 ? 'parallel' : 'alone'))
  }
}
await Promise.all(Array.from({ length: jobs }, worker))
const parallel = Date.now() - started
for (const file of files.filter((f) => ALONE.includes(f))) if (!ending) results.push(await run(file, 'alone'))

const failed = []
const flaky = []
for (const r of results.filter((x) => !x.ok)) {
  if (ending) break
  if (jobs === 1 || ALONE.includes(r.file)) failed.push(r.file)
  else ((await run(r.file, 'again')).ok ? flaky : failed).push(r.file)
}
if (ending) await new Promise(() => undefined)

reportTemp()
if (files.includes('ext-probe-e2e.mjs') && !process.env.SWYR_EXT_PROBE_DIR) console.log('not tested: ext-probe-e2e.mjs (SWYR_EXT_PROBE_DIR is not set)')
console.log(`${results.length} files, ${jobs} at a time: ${minutes(Date.now() - started)} in all, ${minutes(parallel)} of it in parallel; ${minutes(results.reduce((n, r) => n + r.ms, 0))} added up`)
for (const f of flaky) console.log(`failed in parallel, passed alone: ${f}`)
for (const f of failed) console.log(`FAILED: ${f}`)
if (failed.length) process.exit(1)
console.log(flaky.length ? `all tests passed, ${flaky.length} of them only when run alone` : 'all tests passed')
