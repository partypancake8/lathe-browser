// node qa/find/errorlog-selftest.mjs
//
// Checks the error log finder (errorlog.mjs) on made-up crash reports, symbol files and logs in a temp folder that
// stands in for the home folder: nothing of the real one is read and no app is started.
//   crash frames in the engine's own binary are named from the symbol file with the binary's id, never from the name
//   the report prints (the nearest exported symbol of a stripped binary); without a matching file: module+0xoffset
//   a second run says what is new since the first; a source that cannot be read is an ERROR line, not a quiet log
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpDir } from '../tmp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const work = tmpDir('swyr-errorlog-selftest-')
let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` (${detail})`}`)
  if (!ok) failed++
}

const home = path.join(work, 'home')
const crashDir = path.join(work, 'crashes')
const logDir = path.join(home, 'Library/Logs/swyr')
const symbols = path.join(work, 'symbols')
for (const d of [home, crashDir, logDir, symbols]) fs.mkdirSync(d, { recursive: true })

const MODULE = 'Test Framework'
const UUID = '00000000-1111-2222-3333-444444444444' // made up
const ID = UUID.replace(/-/g, '').toUpperCase() + '0'
const symFile = path.join(symbols, '1.2.3', MODULE, ID, `${MODULE}.sym`)
const writeSymbols = (id) => {
  fs.mkdirSync(path.dirname(symFile), { recursive: true })
  fs.writeFileSync(
    symFile,
    `MODULE mac arm64 ${id} ${MODULE}
FILE 0 ../../base/real.cc
INLINE_ORIGIN 0 inlined()
FUNC 1000 40 0 real::Crash(int)
INLINE 0 5 0 0 1000 10
1000 20 11 0
1020 20 12 0
FUNC m 2000 20 0 real::Caller()
2000 20 21 0
FUNC 2020 20 0 real::Unrelated()
2020 20 31 0
PUBLIC 3000 0 exported_far_away
`
  )
}

let n = 0
/** one crash report; the names it prints for the engine's frames are wrong on purpose */
function report({ procPath = '/private/var/folders/*/Electron.app/Contents/MacOS/Electron', parentProc = 'node', time = '2026-01-02 10:00:00.00 +0000' } = {}) {
  const base = procPath.slice(0, procPath.indexOf('Electron.app'))
  const file = path.join(crashDir, `Electron-${++n}.ips`)
  const head = { app_name: 'Electron', timestamp: time, app_version: '1.2.3', bundleID: 'com.github.Electron' }
  const body = {
    procName: 'Electron',
    procPath,
    parentProc,
    exception: { type: 'EXC_BREAKPOINT', signal: 'SIGTRAP' },
    faultingThread: 0,
    threads: [
      {
        frames: [
          { imageIndex: 0, imageOffset: 0x1024, symbol: 'wrong_exported_name' },
          { imageIndex: 0, imageOffset: 0x2020, symbol: 'wrong_exported_name' }, // a return address at its caller's end
          { imageIndex: 1, imageOffset: 64, symbol: 'system_function' }
        ]
      }
    ],
    usedImages: [
      { name: MODULE, uuid: UUID, path: `${base}Electron.app/Contents/Frameworks/${MODULE}`, CFBundleVersion: '1.2.3' },
      { name: 'libsystem_test.dylib', uuid: 'x', path: '/usr/lib/system/libsystem_test.dylib' }
    ]
  }
  fs.writeFileSync(file, JSON.stringify(head) + '\n' + JSON.stringify(body, null, 2))
  return file
}

const out = path.join(work, 'out')
const state = path.join(out, 'errorlog-state.json')
function run(args = [], { crashDirs = crashDir } = {}) {
  const env = { ...process.env, HOME: home }
  delete env.SWYR_SYMBOLS
  const r = spawnSync(process.execPath, [path.join(here, 'errorlog.mjs'), '--out', out, '--crash-dirs', crashDirs, '--no-unified-log', ...args], { encoding: 'utf8', env })
  if (r.status !== 0) check('the finder ran to its end', false, r.stderr)
  const read = (f) => fs.readFileSync(path.join(out, f), 'utf8')
  return { stdout: r.stdout, stderr: r.stderr, tsv: read('errorlog.tsv'), summary: JSON.parse(read('errorlog-summary.json')), groups: JSON.parse(read('errorlog/summary.json')).groups }
}
const crash = (r) => r.groups.find((g) => g.kind === 'crash')

report()
writeSymbols(ID)
{
  const r = run(['--symbols', symbols])
  const f = crash(r)?.frames ?? []
  check('the top frame is named from the symbol file, with its line', f[0] === `${MODULE}: real::Crash(int) + 36 (real.cc:12)`, f[0])
  check('a return address at the end of its function names the caller, not the next function', f[1] === `${MODULE}: real::Caller() + 32 (real.cc:21)`, f[1])
  check('a system library frame keeps the name in the report', f[2] === 'libsystem_test.dylib: system_function', f[2])
  check('the first run counts every report as new', r.summary.previousRun === null && r.summary.crashReports.new === 1 && r.summary.crashReports.symbolized === 1)
}
{
  const r = run(['--symbols', symbols])
  check('a second run with nothing new says so with counts', r.summary.crashReports.new === 0 && r.summary.crashReports.total === 1 && /crash reports 0 new of 1, newest 2026-01-02 10:00Z/.test(r.stdout), r.stdout)
}
for (const [name, args, why] of [
  ['without symbol files', [], 'no --symbols folder given'],
  ['with a symbol file of another build', ['--symbols', symbols], 'does not match id']
]) {
  if (args.length) writeSymbols('0'.repeat(33))
  const r = run(args)
  check(`${name} a frame is printed as an offset and the row marked`, crash(r)?.frames[0] === `${MODULE}+0x1024` && crash(r)?.symbolized === false && r.tsv.includes('unsymbolized: ') && r.tsv.includes(why), crash(r)?.summary)
  check(`${name} the wrong name in the report is not used`, !r.tsv.includes('wrong_exported_name') && !JSON.stringify(r.groups).includes('wrong_exported_name'))
}
writeSymbols(ID)
{
  // an older report that turns up late, from a test run whose temp folder is under the home folder
  report({ procPath: '/Users/USER/*/Electron.app/Contents/MacOS/Electron', time: '2026-01-01 10:00:00.00 +0000' })
  report({ procPath: '/Users/USER/*/Electron.app/Contents/MacOS/Electron', parentProc: 'launchd' })
  const r = run(['--symbols', symbols])
  check('a test build whose path the report hides is counted, and new', r.summary.crashReports.total === 2 && r.summary.crashReports.new === 1, JSON.stringify(r.summary.crashReports))
  check('an engine not started by a test run is counted as skipped', r.summary.crashReports.skippedOtherApps === 1)
}
{
  const missing = path.join(work, 'missing')
  const r = run([], { crashDirs: missing })
  check('a crash report folder that cannot be read is an ERROR', /ERROR crash reports: cannot read/.test(r.stderr) && r.stdout.includes('crash reports UNREADABLE') && r.summary.crashReports.readable === false && r.summary.problems.length === 1, r.stdout)
  const back = run()
  check('once it can be read again the reports seen before are not new', back.summary.crashReports.new === 0, String(back.summary.crashReports.new))
}
{
  const bad = path.join(crashDir, 'Electron-bad.ips')
  fs.writeFileSync(bad, 'not a report\n')
  check('a report that cannot be parsed is an ERROR', /ERROR crash reports: 1 report file/.test(run().stderr))
  fs.unlinkSync(bad)
}
{
  const log = path.join(logDir, 'errors.jsonl')
  const line = (time, extra) => JSON.stringify({ time, version: '1.0.0', kind: 'main-uncaught', name: 'TypeError', message: 'secret message', stack: 'TypeError: secret message\n    at openTab (/x/out/main/index.js:12:3)', ...extra }) + '\n'
  fs.writeFileSync(log, line('2026-01-02T10:00:00.000Z'))
  const a = run()
  const g = a.groups.find((x) => x.kind === 'app-log')
  check("the app's error log is read: kind, name and top frame", g?.frames[0] === 'openTab (index.js:12)' && g.summary.includes('main-uncaught') && a.summary.logEntries.new === 1, g?.summary)
  check('its messages are never written', !JSON.stringify(a.groups).includes('secret') && !a.tsv.includes('secret'))
  fs.appendFileSync(log, line('2026-01-02T11:00:00.000Z', { private: true, name: undefined, stack: undefined }))
  const b = run()
  check('one more line is one new entry', b.summary.logEntries.new === 1 && b.summary.logEntries.total === 2, JSON.stringify(b.summary.logEntries))
  // a message of several lines with lines that look like frames: nothing of it may come out
  const titles = ['Zebra Invoice', 'Quokka Letter', 'Walrus']
  const message = `could not open\n    at ${titles[0]}\n    at ${titles[1]} (/x/page.js:1:2)\n    at ${titles[2]} (/x/page.js:3:4)`
  const frame = '\n    at openAll [as go] (/x/out/main/load.js:7:1)\n    at new Promise (<anonymous>)\n    at async /x/out/main/index.js:9:2'
  fs.appendFileSync(log, line('2026-01-02T12:00:00.000Z', { name: 'RangeError', message, stack: `RangeError: ${message}${frame}` }))
  fs.appendFileSync(log, line('2026-01-02T12:01:00.000Z', { name: 'EvalError', message: 'changed later', stack: `EvalError: ${message}${frame}` }))
  const t = run()
  const written = [t.stdout, t.stderr, ...fs.readdirSync(out, { recursive: true }).map((f) => path.join(out, f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8'))].join('\n')
  const of = (name) => t.groups.find((x) => x.kind === 'app-log' && x.summary.includes(name))
  check('a message line that looks like a frame appears in no output', !titles.some((x) => written.includes(x.split(' ')[0])))
  check('the real frames after such a message are kept', of('RangeError')?.frames.join(' | ') === 'openAll [as go] (load.js:7) | new Promise (native) | <anonymous> (index.js:9)', of('RangeError')?.frames.join(' | '))
  check('a stack that does not start with its message gives no frames', of('EvalError')?.frames.length === 0, of('EvalError')?.frames.join(' | '))
  fs.chmodSync(log, 0)
  const c = run()
  fs.chmodSync(log, 0o600)
  check('a log that cannot be read is an ERROR', /ERROR log files: cannot read/.test(c.stderr) && c.stdout.includes('log entries UNREADABLE'), c.stderr)
}
{
  fs.chmodSync(symFile, 0)
  const r = run(['--symbols', symbols])
  fs.chmodSync(symFile, 0o600)
  check('a symbol file that cannot be read is an ERROR and names nothing', /ERROR symbol files: cannot read/.test(r.stderr) && crash(r)?.symbolized === false, r.stderr)
}

{
  const text = fs.readFileSync(state, 'utf8')
  const positions = Object.keys(JSON.parse(text).logEntries.positions)
  check('the state file is in the --out folder and holds no path', positions.length > 0 && positions.every((k) => /^[0-9a-f]{10}$/.test(k)) && !text.includes('/') && !text.includes('errors.jsonl'), text)
  check('nothing is written beside the --out folder', fs.readdirSync(work).sort().join() === 'crashes,home,out,symbols' && !fs.existsSync(path.join(home, '.cache')), fs.readdirSync(work).join())
  const target = path.join(work, 'target.json')
  fs.writeFileSync(target, 'untouched')
  fs.unlinkSync(state)
  fs.symlinkSync(target, state)
  const r = run()
  check('the state file is never written through a symlink', fs.readFileSync(target, 'utf8') === 'untouched' && /ERROR state file: cannot write/.test(r.stderr), r.stderr)
  fs.unlinkSync(state)
}
{
  const paths = [
    '/Volumes/Zebra Disk/Quokka Folder/walrus notes.txt',
    "/Volumes/Zebra's Disk/quokka (final) walrus.txt",
    '/Users/zebra/Quokka Folder/walrus notes.txt',
    path.join(home, 'Zebra Folder/quokka walrus.txt'),
    'file:///Volumes/Zebra Disk/quokka walrus.txt'
  ]
  fs.writeFileSync(path.join(logDir, 'paths.log'), paths.map((p, i) => `Uncaught Error: case${'abcde'[i]} cannot open ${p}\nUncaught Error: quoted${'abcde'[i]} open '${p}': no such file\n`).join(''))
  const r = run()
  const rows = r.groups.filter((g) => g.kind === 'log-error')
  const text = JSON.stringify(r.groups) + r.tsv + r.stdout + r.stderr
  check('paths on other volumes and paths with spaces are scrubbed whole', rows.length === 10 && !/zebra|quokka|walrus/i.test(text), rows.map((g) => g.message).join(' | '))
  check('the text after a quoted path is kept', rows.filter((g) => g.message.endsWith("': no such file")).length === 5, rows.map((g) => g.message).join(' | '))
}
{
  // hosts, short paths and lookups in one log line each: what a person browsed or named must not come out
  const lines = [
    ['ipv6', 'http://[2001:db8::7]:8080/zebra/quokka?walrus=1 refused'],
    ['ipv6user', 'https://zebra:quokka@[2001:db8::7]/walrus refused'],
    ['ending', 'no answer from zebra.quokka.map or www.walrus.js'],
    ['lookup', 'getaddrinfo ENOTFOUND zebra'],
    ['connect', 'connect ECONNREFUSED quokka.lan:8443'],
    ['bare', 'no route to 2001:db8::7, fe80::db8%en0 or 2001:db8:1:2:3:4:5:6'],
    ['tilde', 'cannot open ~/Zebra Folder/quokka.txt'],
    ['home', 'cannot open /home/zebra/walrus.txt'],
    ['tmp', 'cannot open /tmp/quokka/walrus.txt'],
    ['ptmp', 'cannot open /private/tmp/quokka/walrus.txt'],
    ['long', 'x '.repeat(1000) + 'y'.repeat(300_000) + ' zebra ' + 'a.'.repeat(100_000)]
  ]
  fs.writeFileSync(path.join(logDir, 'paths.log'), lines.map(([k, l]) => `Uncaught Error: ${k} ${l}\n`).join('') + 'Uncaught Error: kept in src/home/list.ts and index.js\nUncaught Error: at 10:00:01 in std::vector and cc::Layer\n')
  const t0 = Date.now()
  const r = run()
  const ms = Date.now() - t0
  const rows = r.groups.filter((g) => g.kind === 'log-error')
  const text = JSON.stringify(r.groups) + r.tsv + r.stdout + r.stderr
  check('IPv6 addresses, names with a file ending, failed lookups and ~/, /home and /tmp paths are scrubbed', rows.length === lines.length + 2 && !/zebra|quokka|walrus|db8/i.test(text), rows.map((g) => g.message.slice(0, 120)).join(' | '))
  check('a file name and a path inside the project are kept', rows.some((g) => g.message.endsWith('kept in src/home/list.ts and index.js')), rows.at(-1)?.message)
  check('a time and names with :: are not taken for addresses', rows.some((g) => /at N:\S+ in std::vector and cc::Layer$/.test(g.message)), rows.at(-1)?.message)
  check('a very long line takes no long time', ms < 20_000, `${ms} ms`)
  fs.unlinkSync(path.join(logDir, 'paths.log'))
}
{
  // the error word far into a long line, and long lines with no space in them
  const far = path.join(logDir, 'far.log')
  fs.writeFileSync(far, `${'zebra '.repeat(2000)}TypeError: quokka\n${'zebra,'.repeat(2000)}RangeError:quokka\nFAIL ${'walrus-'.repeat(2000)}\nFATAL:${'walrus-'.repeat(2000)}\n`)
  const r = run()
  const at = (g) => g.message ?? g.summary
  const rows = r.groups.filter((g) => g.kind === 'log-error' || g.kind === 'test-failure')
  check('an error word past the cut is still found, spaces or none', rows.some((g) => at(g) === 'TypeError (far into a long line)') && rows.some((g) => at(g) === 'RangeError (far into a long line)') && rows.some((g) => at(g) === 'FATAL (far into a long line)'), rows.map(at).join(' | '))
  check('a long line with no space is named, not empty', rows.some((g) => g.kind === 'test-failure' && g.summary.endsWith('<long text>')), rows.map((g) => g.summary).join(' | '))
  check('nothing else of those lines comes out', rows.length === 4 && !/zebra|quokka|walrus/i.test(JSON.stringify(r.groups) + r.tsv + r.stdout + r.stderr), rows.map(at).join(' | ').slice(0, 300))
  fs.unlinkSync(far)
}
{
  fs.appendFileSync(path.join(logDir, 'errors.jsonl'), JSON.stringify({ time: '2026-01-02T13:00:00.000Z', version: '1.0.0', kind: 'main-uncaught', name: 'URIError', message: 'm', stack: 'URIError: m', reason: 'IPC handler for tab:open' }) + '\n')
  const g = run().groups.find((x) => x.kind === 'app-log' && x.summary.includes('URIError'))
  check('a reason with a colon is kept', g?.summary.includes('reason IPC handler for tab:open'), g?.summary)
  fs.appendFileSync(path.join(logDir, 'errors.jsonl'), JSON.stringify({ time: '2026-01-02T13:01:00.000Z', version: '1.0.0', kind: 'main-uncaught', name: 'HostError', message: 'm', stack: 'HostError: m', reason: 'no answer from zebra:8080/quokka in time' }) + '\n')
  const r = run()
  const h = r.groups.find((x) => x.kind === 'app-log' && x.summary.includes('HostError'))
  check('a host with a port in a reason is scrubbed', h?.summary.includes('reason no answer from <host> in time') && !/zebra|quokka/.test(JSON.stringify(r.groups) + r.tsv + r.stdout), h?.summary)
}
{
  const old = path.join(crashDir, 'Electron_2020-01-02-100000_host.crash')
  fs.writeFileSync(old, 'Process:               Electron [123]\nPath:                  /x/Electron\n')
  const r = run()
  check('a crash file in the old text format is counted, not an ERROR', r.summary.crashReports.oldFormatFiles === 1 && r.summary.crashReports.unreadableFiles === 0 && !/ERROR/.test(r.stderr) && r.stdout.includes('1 in the old text format not read'), r.stderr)
  fs.unlinkSync(old)
}
{
  // a run into a folder of its own, told which run came before
  const next = path.join(work, 'next')
  const go = (args) => spawnSync(process.execPath, [path.join(here, 'errorlog.mjs'), '--out', next, '--crash-dirs', crashDir, '--no-unified-log', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  const summary = () => JSON.parse(fs.readFileSync(path.join(next, 'errorlog-summary.json'), 'utf8'))
  run()
  const before = fs.readFileSync(state, 'utf8')
  go(['--since', out])
  check('--since counts from the run in the folder it names', summary().previousRun !== null && summary().crashReports.new === 0 && summary().logEntries.new === 0, JSON.stringify(summary().crashReports))
  check('and leaves that folder as it was', fs.readFileSync(state, 'utf8') === before)
  const r = go(['--since', path.join(work, 'missing')])
  check('--since with no run there is an ERROR, and everything is new', /ERROR --since/.test(r.stderr) && summary().crashReports.new === summary().crashReports.total, r.stderr)
}
{
  const target = path.join(work, 'target.json')
  fs.unlinkSync(path.join(out, 'errorlog.tsv'))
  fs.symlinkSync(target, path.join(out, 'errorlog.tsv'))
  const l = spawnSync(process.execPath, [path.join(here, 'errorlog.mjs'), '--out', out, '--crash-dirs', crashDir, '--no-unified-log'], { encoding: 'utf8', env: { ...process.env, HOME: home } })
  check('the rows are not written through a symlink', l.status !== 0 && fs.readFileSync(target, 'utf8') === 'untouched', l.stderr)
  fs.unlinkSync(path.join(out, 'errorlog.tsv'))
}

console.log(failed ? `${failed} check(s) failed` : 'all checks passed')
process.exit(failed ? 1 : 0)
