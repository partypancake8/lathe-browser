// Shared launcher for headless checks: starts the built app through the __swyr test hook.
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { electronCopy } from './electron-copy.mjs'

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(repo, 'package.json'))
const { _electron } = require('playwright')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** p, or what `late` gives after ms. The timer ends with the race: one left running keeps a finished test file from ending. */
export async function within(p, ms, late) {
  const over = Symbol('over')
  let timer
  try {
    const v = await Promise.race([p, new Promise((r) => (timer = setTimeout(r, ms, over)))])
    return v === over ? late() : v
  } finally {
    clearTimeout(timer)
  }
}

/*
 * Temp folder cleanup. Every folder the harness makes with mkdtemp (launch profiles, tmpDir() folders) is
 * removed when its app quits (profiles) and at process exit (all), also when a test fails. Only folders made
 * here are ever removed. SWYR_TEST_KEEP=1 keeps them for debugging. When the runner sets SWYR_TEST_LEDGER,
 * each new folder's path is appended there so tests/run.mjs can report how many were left behind.
 */
const keepTemp = process.env.SWYR_TEST_KEEP === '1'
const ownedTemp = new Set()

function removeOwned(dir) {
  if (keepTemp || !ownedTemp.has(dir)) return
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    ownedTemp.delete(dir)
  } catch (e) {
    console.error(`[harness] could not remove ${dir}: ${e.code ?? e.message}`)
  }
}

/**
 * Makes a temp folder (mkdtemp under the system temp folder) that the harness removes at process exit. Its path is the
 * real one: macOS names its temp folder through a link (/var), and an extension's id follows from the path it is given.
 */
export function tmpDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  ownedTemp.add(dir)
  if (process.env.SWYR_TEST_LEDGER) {
    try {
      fs.appendFileSync(process.env.SWYR_TEST_LEDGER, dir + '\n')
    } catch {
      // the count is only a report; a failed write must not fail the test
    }
  }
  return dir
}

process.on('exit', () => {
  for (const dir of [...ownedTemp]) removeOwned(dir)
})
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(sig, () => process.exit(code)) // runs the exit cleanup above
}

/**
 * The Electron binary test runs start: a copy-on-write clone of node_modules' Electron.app whose Info.plist says
 * LSUIElement, so macOS starts it without a Dock icon and without activating it, before any of swyr's code runs
 * (the test hook then makes it a "prohibited" app that can never activate). Cached per Electron build; a cached copy
 * with a part missing is made again, and this throws, before anything starts, when no whole copy can be made.
 */
export function testElectron() {
  return electronCopy(repo) ?? require('electron')
}

/*
 * Crashes of the app's main process. The system writes no crash report for most of them and a quit that crashes still
 * "closes", so every launched app's end is checked here: an app whose main process ended by a signal nobody in this
 * test process sent it, or with a non-zero exit code, is a crash. It is reported at once ("[harness] app crashed
 * ..."), makes the harness calls waiting on that app fail with the same line, makes close() throw it, and fails the
 * test file at exit even when the test went on. Not crashes: a signal this test process sent to the app (through
 * app.process().kill(), process.kill(pid) or the harness's own stop after a quit that did not finish), and any end
 * after the test declared one with expectExit: launch({ expectExit: 'killed' }) or t.expectExit('killed').
 */
const appPids = new Set()
/** pid -> signals this test process sent it */
const sentSignals = new Map()
const crashLines = []
const realKill = process.kill.bind(process)
process.kill = (pid, signal) => {
  const p = Math.abs(Number(pid))
  if (appPids.has(p) && signal !== 0) noteSent(p, signal ?? 'SIGTERM')
  return realKill(pid, signal)
}
function noteSent(pid, signal) {
  if (!sentSignals.has(pid)) sentSignals.set(pid, new Set())
  // by name, as the process 'exit' event gives it: process.kill also takes a number
  const name = typeof signal === 'number' ? Object.entries(os.constants.signals).find(([, n]) => n === signal)?.[0] : signal
  sentSignals.get(pid).add(String(name ?? signal))
}

/**
 * Why an app's main process end is a crash, or null when it is not. end: { code, signal } as the process 'exit'
 * event gives them; sent: the signals this test process sent it (an end by another signal is still a crash); expected: the test declared an end of its own.
 */
export function crashOf(end, { sent = [], expected = false } = {}) {
  if (!end || expected) return null
  if (end.signal) return [...sent].includes(end.signal) ? null : `signal ${end.signal}`
  if (typeof end.code === 'number' && end.code !== 0) return `exit code ${end.code}`
  return null
}

/*
 * Quits that do not finish. close() asks the app to quit and gives it QUIT_LIMIT_MS; an app still running then is
 * stopped (SIGKILL, not a crash) and, unless the test declared a slow quit (launch({ slowQuit: true }) or
 * t.expectSlowQuit()), that fails the test file the way a crash does: close() throws the line, and the line is listed
 * again as the file ends with a non-zero exit code. A quit that hangs is a hung app at shutdown for a real person.
 */
export const QUIT_LIMIT_MS = 15000
/** the last of the app's stderr is printed for a quit that fails the file this way: at most so many lines and characters */
const STDERR_LINES = 200
const STDERR_CHARS = 65536

/** the child processes of pid that are alive, one line each: pid, program and what the engine started it as */
function childrenOf(pid) {
  const r = spawnSync('pgrep', ['-lf', '-P', String(pid)], { encoding: 'utf8', timeout: 3000 })
  if (r.status === 1) return ['none']
  if (r.status !== 0) return [`not known: pgrep ${r.error?.code ?? r.signal ?? `exit code ${r.status}`}`]
  return r.stdout.trimEnd().split('\n').map((line) => {
    const [, child, command] = line.match(/^(\d+) (.*)$/) ?? [null, '?', line]
    const program = path.basename(command.split(/ -/)[0])
    return [child, program, ...(command.match(/--(?:type|utility-sub-type)=\S+/g) ?? [])].join(' ')
  })
}

/**
 * Prints what is known of an app whose quit did not finish, while it still runs: the last of its stderr (with the
 * phases of the quit, which SWYR_QUIT_LOG asks the app for) and its child processes. It is printed at once, as many
 * tests drop the error of close().
 */
function printStuckQuit(pid, stderr, askedAt) {
  const lines = stderr.trim() ? stderr.trimEnd().split('\n').slice(-STDERR_LINES) : ['(nothing came)']
  console.log(
    [
      `[harness] ---- app (pid ${pid}): quit asked at ${new Date(askedAt).toISOString()}; the last of its stderr:`,
      ...lines.map((l) => `  | ${l}`),
      `[harness] ---- app (pid ${pid}): its child processes at ${new Date().toISOString()}:`,
      ...childrenOf(pid).map((l) => `  | ${l}`),
      `[harness] ---- app (pid ${pid}): end`
    ].join('\n')
  )
}
const slowQuitLines = []

process.on('exit', () => {
  const lines = [...crashLines, ...slowQuitLines, ...rendererCrashLines]
  if (!lines.length) return
  for (const line of lines) console.log(`[harness] FAIL ${line}`)
  if (!process.exitCode) process.exitCode = 1
})

/*
 * Crashes of a page's process (a renderer). The engine sends no event for some of them (bug 2200), so each launch gets a
 * crash dump folder of its own and the dumps in it are what is counted: when close() is done and again as the test file
 * ends. A dump of a renderer that the app did not crash on request (webContents.forcefullyCrashRenderer) is reported when
 * found and fails the test file at exit. An engine note that is no crash (code NOT_A_CRASH, seen from the main process)
 * is left out.
 */
const NOT_A_CRASH = 0x43507378
const dumpFolders = new Set()
const rendererCrashLines = []

/** runs in the app before swyr: dumps go to the folder this file is in, and renderers crashed on request are noted */
const RECORDER = `const { app, crashReporter } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
app.setPath('crashDumps', __dirname)
crashReporter.start({ uploadToServer: false, submitURL: '', ignoreSystemCrashHandler: false })
app.on('web-contents-created', (_e, wc) => {
  const crash = wc.forcefullyCrashRenderer
  wc.forcefullyCrashRenderer = function () {
    fs.appendFileSync(path.join(__dirname, 'asked.txt'), wc.getOSProcessId() + '\\n')
    return crash.call(this)
  }
})
`

/** what a crash dump (a minidump file) is of: { pid, program, code, address }; a field it does not name is null */
export function readDump(file) {
  const b = fs.readFileSync(file)
  const out = { pid: null, program: null, code: null, address: null }
  const count = b.readUInt32LE(8)
  const dir = b.readUInt32LE(12)
  for (let i = 0; i < count; i++) {
    const type = b.readUInt32LE(dir + 12 * i)
    const at = b.readUInt32LE(dir + 12 * i + 8)
    if (type === 4 && b.readUInt32LE(at) > 0) {
      // the first module is the program itself
      const name = b.readUInt32LE(at + 4 + 20)
      out.program = path.basename(b.toString('utf16le', name + 4, name + 4 + b.readUInt32LE(name)))
    } else if (type === 6) {
      out.code = b.readUInt32LE(at + 8)
      out.address = '0x' + b.readBigUInt64LE(at + 24).toString(16)
    } else if (type === 15) out.pid = b.readUInt32LE(at + 8)
  }
  return out
}

/** the renderer crashes in a dump folder ({ dir, appPid, seen }) that are not in `seen` yet, one line each */
export function newDumps(d) {
  const lines = []
  // read after the dump it is asked about: the app notes a crash on request before it makes the crash
  const asked = (pid) => {
    try {
      return fs.readFileSync(path.join(d.dir, 'asked.txt'), 'utf8').split('\n').filter(Boolean).map(Number).includes(pid)
    } catch {
      return false // no renderer was crashed on request
    }
  }
  for (const sub of ['pending', 'completed']) {
    let files = []
    try {
      files = fs.readdirSync(path.join(d.dir, sub)).filter((f) => f.endsWith('.dmp'))
    } catch {
      // no dump was written there
    }
    for (const f of files) {
      if (d.seen.has(f)) continue
      d.seen.add(f)
      let line
      try {
        const x = readDump(path.join(d.dir, sub, f))
        if (x.code === NOT_A_CRASH || !/\(Renderer\)/.test(x.program ?? '') || asked(x.pid)) continue
        line = `a page's process crashed (pid ${x.pid}, address ${x.address}) in app pid ${d.appPid}`
      } catch (e) {
        if (e.code === 'ENOENT') {
          // moved (pending to completed) or removed since the folder was listed: found again where it is now, if it is
          d.seen.delete(f)
          continue
        }
        line = `a crash dump of app pid ${d.appPid} could not be read: ${e.message}`
      }
      lines.push(line)
    }
  }
  return lines
}

/** reports the renderer crashes of one launch that were not reported yet; returns every one found in it so far */
function checkDumps(d) {
  for (const line of newDumps(d)) {
    console.log(`[harness] ${line}`)
    d.lines.push(line)
    rendererCrashLines.push(line)
  }
  return d.lines
}

/**
 * waits until the process that writes a launch's dumps is gone (5 s at most): it goes on for a moment after the app, and
 * a crash as the app ended is in its folder only then. It is known by the folder, which it is started with.
 */
async function dumpsWritten(d) {
  if (process.platform !== 'darwin') return
  for (const t0 = Date.now(); Date.now() - t0 < 5000; await sleep(50)) if (spawnSync('pgrep', ['-f', d.dir]).status !== 0) return
}

// before the cleanup above removes the folders
process.prependListener('exit', () => {
  for (const d of dumpFolders) checkDumps(d)
})

// a run's arguments that are no options are taken as output folders: the downloads guard allows its apps to write there
process.env.SWYR_TEST_OUT ??= process.argv
  .slice(2)
  .filter((a) => !a.startsWith('-'))
  .map((a) => path.resolve(a))
  .join(path.delimiter)

/*
 * Refusals of the downloads guard. An app that a file starts with launch code of its own inherits this name from the
 * environment; launch() below gives each app a file in its own dump folder. A refusal that was not reported yet is
 * printed when this process exits, and makes its exit code 1, also after a process.exit(0).
 */
const ownRefusals = path.join(os.tmpdir(), `swyr-refused-${process.pid}-${Date.now()}.txt`)
process.env.SWYR_TEST_REFUSED = ownRefusals
// before the cleanup above removes the dump folders
process.prependListener('exit', () => {
  for (const file of [ownRefusals, ...[...dumpFolders].filter((d) => !d.refusalTold).map((d) => path.join(d.dir, 'refused.txt'))]) {
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) console.log(`[harness] FAIL downloads guard ${line}`)
    if (!process.exitCode) process.exitCode = 1
  }
  fs.rmSync(ownRefusals, { force: true })
})

/**
 * Electron's arguments that load tests/downloads-guard.cjs, a net for some mistakes: its head says what it judges and
 * what not. Used by launch() below and by files with launch code of their own, among them misc5, site-compat, unlock129
 * and downloads-guard-e2e in tests/, sitecheck and perf in qa/, feel, compare and speed in qa/find/. Not by the packaged
 * tests (packaged-cdp.mjs): a packaged app has its fuses set and takes no -r
 */
export const guardArgs = ['-r', path.join(repo, 'tests/downloads-guard.cjs')]

// require: modules the main process loads before the app (a test's stand-in for a changed dependency)
// expectExit: 'killed' when the test itself ends the app (a kill, a crash it causes on purpose): no end is a crash
// slowQuit: true when the test makes the app's quit hang on purpose: the harness's stop after QUIT_LIMIT_MS is no failure
export async function launch({ userData, log, onboarding = false, require: preload = [], expectExit, slowQuit = false } = {}) {
  const dir = userData ?? tmpDir('swyr-test-')
  const dumps = { dir: tmpDir('swyr-dumps-'), appPid: null, seen: new Set(), lines: [] }
  dumpFolders.add(dumps)
  const recorder = path.join(dumps.dir, 'recorder.cjs')
  fs.writeFileSync(recorder, RECORDER)
  // written by the downloads guard when it ends the app
  const refusedFile = path.join(dumps.dir, 'refused.txt')
  /** what the guard wrote, for the caller to report */
  const refused = () => {
    if (!fs.existsSync(refusedFile)) return null
    dumps.refusalTold = true
    return 'downloads guard ' + fs.readFileSync(refusedFile, 'utf8').trim()
  }
  const app = await _electron.launch({
    executablePath: testElectron(),
    args: [...guardArgs, ...[recorder, ...preload].flatMap((m) => ['-r', m]), path.join(repo, 'out/main/index.js')],
    // round 3c: suites written before onboarding start past it unless they ask for it
    env: { ...process.env, SWYR_TEST: '1', SWYR_USER_DATA: dir, SWYR_TEST_REFUSED: refusedFile, SWYR_QUIT_LOG: '1', ...(onboarding ? {} : { SWYR_SKIP_ONBOARDING: '1' }) },
    timeout: 60000
  }).catch((e) => {
    throw refused() ? new Error(refused()) : e
  })
  // the guard says it passed the downloads folder. No answer in time fails the launch; an error (the connection to the
  // app is gone) does not: how such an app ended is looked at below
  const guard = await within(app.evaluate(() => globalThis.__downloadsGuard ?? 'none').catch(() => null), 30000, () => 'late')
  if (refused()) throw new Error(refused())
  if (guard === 'none' || guard === 'late') {
    app.process().kill('SIGKILL')
    throw new Error(guard === 'late' ? 'the app did not say within 30 s that the downloads guard ran' : 'the downloads guard did not run in the app')
  }
  if (log) {
    app.process().stdout?.on('data', (d) => process.stdout.write('[main] ' + d))
    app.process().stderr?.on('data', (d) => process.stdout.write('[main:err] ' + d))
  }
  const proc = app.process()
  let stderrTail = ''
  proc.stderr?.on('data', (d) => (stderrTail = (stderrTail + d).slice(-STDERR_CHARS)))
  const pid = proc.pid
  appPids.add(pid)
  dumps.appPid = pid
  const ownKill = proc.kill.bind(proc)
  proc.kill = (signal) => {
    noteSent(pid, signal ?? 'SIGTERM')
    return ownKill(signal)
  }
  const watch = { expected: expectExit === 'killed', end: null, crash: null, slowQuit: slowQuit === true, stuck: null }
  /** resolves with the crash line once the process ends by a crash; never for any other end */
  let onCrash
  const crashed = new Promise((r) => (onCrash = r))
  const ended = new Promise((resolve) => {
    const done = (code, signal) => {
      if (watch.end) return
      watch.end = { code, signal }
      appPids.delete(pid)
      const why = refused() ?? crashOf(watch.end, { sent: sentSignals.get(pid) ?? [], expected: watch.expected })
      if (why) {
        watch.crash = `app crashed (pid ${pid}): ${why}`
        console.log(`[harness] ${watch.crash}`)
        crashLines.push(watch.crash)
        onCrash(watch.crash)
      }
      resolve(watch.end)
    }
    if (proc.exitCode !== null || proc.signalCode !== null) done(proc.exitCode, proc.signalCode)
    else proc.once('exit', done)
  })
  // the line stays listed for the end of the test file too: a test that catches the error does not hide the crash
  const crashError = (line) => new Error(line)
  const withTimeout = (p, ms, label) =>
    within(Promise.race([p, crashed.then((line) => Promise.reject(crashError(line)))]), ms, () => {
      throw new Error('timeout: ' + label)
    })
  const api = {
    app,
    userData: dir,
    /** how the app's main process ended ({ code, signal }), null while it runs */
    get exit() {
      return watch.end
    },
    /** the test ends the app itself from here on (a kill or a crash it causes on purpose): that end is no crash */
    expectExit(kind = 'killed') {
      watch.expected = kind === 'killed'
    },
    /** the test makes this app's quit hang on purpose from here on: the harness's stop at close() is no failure */
    expectSlowQuit(yes = true) {
      watch.slowQuit = yes === true
    },
    state: () => withTimeout(app.evaluate(() => globalThis.__swyr?.getState() ?? null), 10000, 'getState'),
    dispatch: (command, payload) =>
      withTimeout(app.evaluate((_e, [c, p]) => globalThis.__swyr.dispatch(c, p), [command, payload]), 15000, command),
    capture: (file) => withTimeout(app.evaluate((_e, f) => globalThis.__swyr.capture(f), file), 20000, 'capture'),
    waitIdle: () => withTimeout(app.evaluate(() => globalThis.__swyr.waitIdle()), 35000, 'waitIdle'),
    async waitFor(pred, label, ms = 30000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const s = await api.state()
        if (s && pred(s)) return s
        await sleep(250)
      }
      throw new Error('timeout waiting for ' + label)
    },
    /** the crashes of its pages' processes so far, one line each (each one fails the test file at exit) */
    pageCrashes: () => [...checkDumps(dumps)],
    /** Quits the app, then removes the profile the harness made for it, unless { keepProfile: true } (relaunch on it). */
    close: async ({ keepProfile = false } = {}) => {
      if (!watch.end) {
        const askedAt = Date.now()
        // a close the test tool gives up on early (its connection to the app is gone) says nothing about the quit: the
        // app has the rest of the limit to end
        const how = await within(app.close().then(() => 'closed', () => ended), QUIT_LIMIT_MS, () => 'limit')
        if (how === 'limit' && !watch.end) {
          // the harness's own stop of an app whose quit did not finish: not a crash, but a failure unless declared
          if (watch.slowQuit) {
            console.log(`[harness] app (pid ${pid}) quit slowly as the test declared; stopping it`)
          } else {
            watch.stuck = `app (pid ${pid}) did not quit within ${QUIT_LIMIT_MS / 1000} s`
            console.log(`[harness] ${watch.stuck}; stopping it`)
            slowQuitLines.push(watch.stuck)
            printStuckQuit(pid, stderrTail, askedAt)
          }
          proc.kill('SIGKILL')
        }
        // the process 'exit' event can come after the app reports closed: its end is what is judged
        await within(ended, 5000, () => undefined)
      }
      await dumpsWritten(dumps)
      checkDumps(dumps)
      if (!keepProfile && userData === undefined) removeOwned(dir)
      if (watch.crash) throw crashError(watch.crash)
      if (watch.stuck) throw new Error(`${watch.stuck}; the last of its stderr and its child processes are printed where it was stopped`)
    }
  }
  return api
}
