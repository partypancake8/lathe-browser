// Error log reader: collects the error evidence the installed app and its automated runs left on the development machine, read-only,
// and writes only error kinds and stacks. Sources: what src/main writes (crashReporter, log files, error hooks),
// ~/Library/Logs/swyr*, the crash and log folders of the app's data folder (never its cookies, history, storage or
// state), macOS crash reports for swyr and for the Electron test builds, the engine update logs, and the unified
// log's errors and faults for swyr processes (format strings only).
//
//   node qa/find/errorlog.mjs [--out DIR] [--since DIR] [--days N] [--symbols DIR] [--crash-dirs DIR[:DIR...]] [--no-unified-log]
//
//   --since DIR     the --out folder of an earlier run: what is new is counted from that run instead of the last one into
//                   this --out folder (read only; for runs that each get a folder of their own)
//   --symbols DIR   engine symbol files (.sym, laid out as DIR[/<version>]/<module>/<id>/<module>.sym; default
//                   $SWYR_SYMBOLS). Crash frames in the app bundle's own binaries are named from the symbol file whose id
//                   matches the binary's uuid in the report; the names a crash report prints for them are the nearest
//                   exported symbol of a stripped binary and are never used. Without a matching file such a frame is
//                   printed as module+0xoffset and its row is marked "unsymbolized".
//   --crash-dirs    read crash reports from these folders instead of the system's report folders (fixtures)
//   --no-unified-log  skip the unified log (fixtures)
//
// Output: <out>/errorlog.tsv (id, severity, surface, summary, evidence), <out>/errorlog-summary.json (per source:
// readable, total, new since the last run, newest time), <out>/errorlog/summary.json and <out>/errorlog-state.json (what
// the next run into the same folder compares with: times, sizes and hashes of file names, no path). A source that cannot be read
// is printed as an ERROR line: a run that saw nothing new says so with counts, and a run that saw nothing says why.
// Every message is scrubbed: addresses, host names, paths under the home folder, emails, tokens and query strings
// become placeholders. Nothing a person browsed (page addresses, titles, cookies, history) is read or written; of the
// app's own error log (<logs>/errors.jsonl) only the kind, error name, process and stack frames are kept.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const argv = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}
const OUT = path.resolve(opt('out', path.join(repo, 'qa/out/find')))
const DAYS = Number(opt('days', '3'))
const HOME = os.homedir()
const LIB = path.join(HOME, 'Library')
const APP_DATA = path.join(LIB, 'Application Support/swyr')
const SYMBOLS = opt('symbols', process.env.SWYR_SYMBOLS || '') ? path.resolve(opt('symbols', process.env.SWYR_SYMBOLS)) : null
const CRASH_DIRS = opt('crash-dirs', null)?.split(':').filter(Boolean).map((d) => path.resolve(d)) ?? null
const NO_ULOG = argv.includes('--no-unified-log')
const STATE = path.join(OUT, 'errorlog-state.json')
const SINCE = opt('since', null) === null ? null : path.join(path.resolve(opt('since', '')), 'errorlog-state.json')
const tilde = (p) => (p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p)

// ---------- freshness: what the last run saw (counts, times and positions only)
let prev = null
let prevError = 'it is a symlink'
try {
  const from = SINCE ?? STATE
  if (!fs.lstatSync(from).isSymbolicLink()) prev = JSON.parse(fs.readFileSync(from, 'utf8'))
} catch (e) {
  prevError = e.code ?? e.message // a first run has no state yet
}
const problems = []
/** a source that could not be read: printed loudly, and kept in errorlog-summary.json */
const blind = (source, msg) => {
  problems.push({ source, error: msg })
  console.error(`errorlog: ERROR ${source}: ${msg}`)
}
if (SINCE && !prev) blind('--since', `cannot read the state of that run (${prevError}), so everything counts as new`)
const fresh = {
  crashReports: { readable: true, total: 0, new: 0, newest: null, unreadableFiles: 0, oldFormatFiles: 0, skippedOtherApps: 0, folders: [] },
  logEntries: { readable: true, total: 0, new: 0, newest: null, appErrorLog: 'absent', files: 0 },
  unifiedLog: { readable: true, total: 0, new: 0, newest: null, skipped: NO_ULOG }
}
const newer = (a, b) => (!b || (a && a > b) ? a : b)
const nextState = { version: 1, crashReports: { newest: null, seen: [] }, logEntries: { newest: null, positions: {} }, unifiedLog: { newest: null } }

// ---------- scrubbing
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10)
// the rest of a path: names may hold spaces and nothing marks where a path ends in a sentence, so all of the line up to
// a quote or a colon goes with it (an apostrophe inside a word, or a colon inside a name, does not end it)
const PATH_REST = `(?:[^'":\\n\\r]|'(?=\\w)|:(?=[^\\s\\d'"]))*`
const FILE_URLS = new RegExp('\\bfile://' + PATH_REST, 'gi')
const HOME_PATHS = new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + PATH_REST, 'g')
const OTHER_PATHS = new RegExp('/(?:Users|Volumes|private/var|private/tmp|var/folders)/' + PATH_REST, 'g')
// short ones that can also be the middle of another path (src/home/...): only where a path starts
const START_PATHS = new RegExp('(?<![\\w.<>~/-])(?:~|/home|/tmp)/' + PATH_REST, 'g')
// a host whose last part is one of these reads as a file name (index.js); with three parts or more it goes too
const FILE_ENDINGS = 'js|ts|mjs|cjs|tsx|jsx|json|html|css|map|txt|log|ips|node|dylib|plist|asar'
const HOSTS = new RegExp(`\\b(?:(?:[a-z0-9-]+\\.)+(?!(?:${FILE_ENDINGS})\\b)|(?:[a-z0-9-]+\\.){2,})[a-z]{2,}\\b`, 'gi')
// an IPv6 address on its own: hex groups with :: among them, or eight of them (a time such as 10:00:00 is neither)
const IPV6 = /(?<!\w)(?=[\da-f:.]*(?:::|(?::[\da-f]{1,4}){7}))(?=[:.]*[\da-f])[\da-f:.]+(?:%[\w.-]+)?(?![\w:])/gi
// a longer text is cut before it is matched: the time some of these patterns take grows with the square of its length
const MAX_TEXT = 4000
/** the start of a long text, without the word the cut falls in (half a token would not look like one) */
const capped = (s) => (s.length <= MAX_TEXT ? s : s.slice(0, Math.max(0, s.slice(0, MAX_TEXT).search(/\s\S*$/))).trimEnd() || '<long text>')
/** words that make a line of a text log an error */
const ERROR_WORD = /\b(Uncaught|Unhandled|TypeError|ReferenceError|RangeError|FATAL|Check failed|SIGSEGV|SIGTRAP|SIGABRT)\b/
export function scrub(text) {
  return capped(String(text ?? ''))
    .replace(FILE_URLS, 'file://<path>')
    .replace(START_PATHS, '<path>')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s'"<>)\]/@]*@)?(?:\[[^\s\]]*\])?[^\s'"<>)\]]*/gi, (m) => (/^(swyr|chrome|devtools|file):/i.test(m) ? m.split(/[?#]/)[0].replace(/^file:\/\/.*/, 'file://<path>') : '<url>'))
    // the name a lookup or connection failed for, whatever it looks like (intranet, printer.lan)
    .replace(/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH) [^\s'",;)]+/g, '$1 <host>')
    .replace(IPV6, '<ip>')
    .replace(HOME_PATHS, '~/<path>')
    .replace(OTHER_PATHS, '<path>')
    .replace(/\?[^\s'"]*/g, '?<query>')
    .replace(/\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '<token>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(HOSTS, '<host>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(:\d+)?\b/g, '<ip>')
    .replace(/:\d{2,5}\b/g, ':<port>')
}
/** the shape of a message: scrubbed, with numbers folded so repeats group */
const shape = (s) => scrub(s).replace(/\b\d+\b/g, 'N').trim().slice(0, 200)

// ---------- findings
const groups = new Map()
const sources = []
function add({ key, severity, surface, summary, evidence, when, version, frames, kind, message, file, lines = 0, symbolized }) {
  const id = 'err-' + hash(key)
  const g = groups.get(id)
  if (g) {
    g.count++
    if (file && !g.files.includes(file)) {
      g.files.push(file)
      g.lines += lines
    }
    if (when && (!g.firstSeen || when < g.firstSeen)) g.firstSeen = when
    if (when && (!g.lastSeen || when > g.lastSeen)) g.lastSeen = when
    if (version && !g.versions.includes(version)) g.versions.push(version)
    return
  }
  groups.set(id, { id, severity, surface, summary, evidence, kind, message: message ?? null, frames: frames ?? [], ...(symbolized === undefined ? {} : { symbolized }), files: file ? [file] : [], lines: file ? lines : 0, count: 1, firstSeen: when ?? null, lastSeen: when ?? null, versions: version ? [version] : [] })
}

const listDir = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}
const iso = (ms) => (ms ? new Date(ms).toISOString() : null)

// ---------- 1. what src/main writes
function scanSource() {
  const hooks = {
    crashReporter: /crashReporter\.start/,
    logsPath: /getPath\(['"]logs['"]\)|setAppLogsPath/,
    crashDumpsPath: /getPath\(['"]crashDumps['"]\)/,
    uncaught: /process\.on\(['"](uncaughtException|unhandledRejection)['"]/,
    rendererGone: /render-process-gone/,
    childGone: /child-process-gone/,
    logFile: /createWriteStream|appendFileSync|appendFile\(/,
    consoleForward: /console-message/
  }
  const found = Object.fromEntries(Object.keys(hooks).map((k) => [k, []]))
  const walk = (dir) => {
    for (const e of listDir(dir)) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|js|mjs)$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8')
        for (const [k, re] of Object.entries(hooks)) if (re.test(text)) found[k].push(path.relative(repo, p))
      }
    }
  }
  walk(path.join(repo, 'src/main'))
  return found
}

// ---------- 2. log files the app or its tools wrote
function scanLogFiles() {
  const out = { files: 0, lines: 0 }
  const logRoots = listDir(path.join(LIB, 'Logs'))
    .filter((e) => /^swyr/i.test(e.name))
    .map((e) => path.join(LIB, 'Logs', e.name))
  // the app's own data folder: only crash and log folders, by name; nothing else there is opened
  for (const name of ['Crashpad', 'logs', 'Logs', 'crashes']) if (fs.existsSync(path.join(APP_DATA, name))) logRoots.push(path.join(APP_DATA, name))
  for (const e of listDir(APP_DATA)) if (e.isFile() && /\.log$/i.test(e.name)) logRoots.push(path.join(APP_DATA, e.name))
  const files = []
  const walk = (p) => {
    let st
    try {
      st = fs.statSync(p)
    } catch {
      return
    }
    if (st.isDirectory()) for (const e of listDir(p)) walk(path.join(p, e.name))
    else files.push({ p, st })
  }
  logRoots.forEach(walk)
  const crashDumps = files.filter((f) => /\.dmp$/i.test(f.p))
  for (const f of crashDumps) add({ key: 'crashpad-dump|' + path.basename(path.dirname(f.p)), severity: 1, surface: 'crash dump', summary: 'Crashpad minidump left by the app', evidence: 'Crashpad minidump files', kind: 'minidump', when: iso(f.st.mtimeMs) })
  // freshness: an entry with its own time is new when it is newer than the newest entry of the last run; one without
  // a time is new when it lies past the byte position the last run read the file to (or the file was rotated)
  const prevNewest = prev?.logEntries?.newest ?? null
  const entry = (f, offset, time) => {
    fresh.logEntries.total++
    const pos = prev?.logEntries?.positions?.[hash(f.p)]
    const isNew = !prev || (time ? !prevNewest || time > prevNewest : !pos || f.st.size < pos.size || offset >= pos.size)
    if (isNew) fresh.logEntries.new++
    const t = time ?? iso(f.st.mtimeMs)
    fresh.logEntries.newest = newer(t, fresh.logEntries.newest)
  }
  const read = (f) => {
    try {
      const text = fs.readFileSync(f.p, 'utf8')
      nextState.logEntries.positions[hash(f.p)] = { size: f.st.size }
      fresh.logEntries.files++
      return text
    } catch (e) {
      fresh.logEntries.readable = false
      blind('log files', `cannot read ${tilde(f.p)}: ${e.code ?? e.message}`)
      return null
    }
  }
  // the app's own error log (src/main/util/errorLog.ts): one JSON line per error
  const appLogDir = path.join(LIB, 'Logs', 'swyr')
  try {
    fs.readdirSync(appLogDir)
    fresh.logEntries.appErrorLog = 'present'
  } catch (e) {
    if (e.code !== 'ENOENT') {
      fresh.logEntries.appErrorLog = 'unreadable'
      fresh.logEntries.readable = false
      blind('app error log', `cannot read ${tilde(appLogDir)}: ${e.code ?? e.message}`)
    } else console.error(`errorlog: WARNING app error log: ${tilde(appLogDir)} does not exist, so no app errors could be seen (none written yet, or the log is elsewhere)`)
  }
  for (const f of files.filter((x) => /(^|\/)errors(\.\d+)?\.jsonl$/.test(x.p))) {
    const text = read(f)
    if (text === null) continue
    out.files++
    const lines = text.split('\n')
    out.lines += lines.length
    let offset = 0
    for (const line of lines) {
      const at = offset
      offset += Buffer.byteLength(line) + 1
      let d
      try {
        d = JSON.parse(line)
      } catch {
        continue
      }
      if (!d || typeof d.kind !== 'string') continue
      const time = typeof d.time === 'string' && !Number.isNaN(Date.parse(d.time)) ? new Date(d.time).toISOString() : null
      entry(f, at, time)
      addAppLogEntry(d, time, f.p, lines.length)
    }
  }
  for (const f of files.filter((x) => /\.log$/i.test(x.p))) {
    const text = read(f)
    if (text === null) continue
    const lines = text.split('\n')
    out.files++
    out.lines += lines.length
    const engine = /swyr-engine-update/.test(f.p)
    const base = path.basename(f.p)
    const version = (/(\d+\.\d+\.\d+)/.exec(base) ?? [])[1]
    const when = iso(f.st.mtimeMs)
    let offset = 0
    for (const line of lines) {
      const at = offset
      offset += Buffer.byteLength(line) + 1
      const stamp = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\s/.exec(line)?.[1] ?? null
      // looked for in the whole line; what is kept of it is cut and scrubbed (shape)
      const word = ERROR_WORD.exec(line)?.[1]
      let m
      if (/^\s*FAIL(?:ED)?:?\s+/.test(line) || word) entry(f, at, stamp)
      if ((m = /^\s*FAIL(?:ED)?:?\s+(.+?)(?::\s+(.*))?$/.exec(line))) {
        const name = shape(m[1])
        add({
          key: 'engine-fail|' + name,
          severity: 3,
          surface: engine ? 'engine update test runs' : 'log file',
          summary: `test failure on the engine update runs: ${name}${m[2] ? ' (' + shape(m[2]).slice(0, 110) + ')' : ''}`,
          evidence: 'engine update test logs (text)',
          file: f.p,
          lines: lines.length,
          kind: 'test-failure',
          message: m[2] ? shape(m[2]) : null,
          when,
          version
        })
      } else if (word) {
        const start = capped(line)
        // a word past the cut is named without the text around it: cut out of the middle, that text may not be scrubbed whole
        const msg = ERROR_WORD.test(start) ? shape(start.replace(/^\S+Z\s+/, '')) : `${word} (far into a long line)`
        add({ key: 'log-error|' + msg.slice(0, 120), severity: 2, surface: engine ? 'engine update test runs' : 'app log', summary: `error line in ${engine ? 'engine update' : 'app'} logs: ${msg.slice(0, 150)}`, evidence: `${engine ? 'engine update' : 'app'} text logs`, kind: 'log-error', message: msg, when, version, file: f.p, lines: lines.length })
      }
    }
  }
  sources.push({ source: 'log files (~/Library/Logs/swyr*, app data Crashpad/logs)', files: files.length, logFiles: out.files, lines: out.lines, minidumps: crashDumps.length })
  return { files: files.length, minidumps: crashDumps.length, lines: out.lines }
}

// one line of a stack: "at function (file:line:col)", "at file:line:col", "at function (native)" or "(<anonymous>)"
const FN = String.raw`((?:(?:async|new|get|set) )*[\w$.#<>]+(?: \[as [\w$.#]+\])?)`
const FRAME_NAMED = new RegExp(String.raw`^\s*at ${FN} \((?:(.+):(\d+):\d+|native|<anonymous>)\)\s*$`)
const FRAME_BARE = /^\s*at (?:async )?((?:\/|<|[a-z]+:)[^()]*):(\d+):\d+\s*$/
/**
 * top stack frames of a JS stack as "function (file:line)", file names only. A stack starts with the error's name and
 * message, and a message may have lines that look like frames: that header is cut off by the entry's own message, and a
 * stack that does not start with it gives no frames at all.
 */
function jsFrames(stack, message) {
  if (typeof stack !== 'string' || typeof message !== 'string') return []
  const head = /^[\w$.]+(?: \[\w+\])?/.exec(stack)?.[0]
  if (head === undefined) return []
  const header = message ? `${head}: ${message}` : head
  if (!stack.startsWith(header + '\n')) return []
  const file = (p) => scrub(path.basename(p))
  const frames = []
  for (const l of stack.slice(header.length + 1).split('\n')) {
    let m
    if ((m = FRAME_NAMED.exec(l))) frames.push(`${scrub(m[1])} (${m[2] ? `${file(m[2])}:${m[3]}` : 'native'})`)
    else if ((m = FRAME_BARE.exec(l))) frames.push(`<anonymous> (${file(m[1])}:${m[2]})`)
    if (frames.length === 4) break
  }
  return frames
}
const APP_LOG_SEVERITY = { 'main-uncaught': 2, 'main-rejection': 2, 'renderer-gone': 2, 'child-gone': 2, unresponsive: 3, 'renderer-console': 3, 'adblock-fallback': 3, 'extension-gate': 4 }
// a reason is free text of a few words: a name with a port in it is a host, whatever the name looks like
const REASON_HOSTS = /(?<![\w.:-])[\w.-]+:\d+\b\S*/g
/** one entry of the app's error log: kind, error name, process, reason and stack frames; never the message */
function addAppLogEntry(d, when, file, lines) {
  const kind = shape(d.kind).slice(0, 40)
  const name = d.name ? shape(d.name).slice(0, 60) : ''
  const proc = d.process ? shape(d.process).slice(0, 60) : ''
  const reason = typeof d.reason === 'string' && /^[\w ./:-]{1,60}$/.test(d.reason) ? shape(d.reason.replace(REASON_HOSTS, '<host>')) : ''
  const frames = d.private ? [] : jsFrames(d.stack, d.message)
  add({
    key: `applog|${kind}|${name}|${proc}|${reason}|${frames.slice(0, 2).join('/').replace(/:\d+\)/g, ')')}`,
    severity: APP_LOG_SEVERITY[d.kind] ?? 3,
    surface: 'app error log',
    summary: `${kind} in the app error log${name ? ': ' + name : ''}${proc ? ' (' + proc + ')' : ''}${reason ? '; reason ' + reason : ''}${d.private ? '; private window, kind only' : ''}${frames.length ? '; top frame ' + frames[0] : ''}`,
    evidence: 'app error log (errors.jsonl: kinds and stacks)',
    file,
    lines,
    kind: 'app-log',
    frames,
    when,
    version: typeof d.version === 'string' ? scrub(d.version).slice(0, 20) : undefined
  })
}

// ---------- 3. macOS crash reports
function readIps(file) {
  const text = fs.readFileSync(file, 'utf8')
  // the text format of older systems (.crash) starts with the process, not with a line of JSON; it is not read here
  if (/^Process:\s/.test(text)) return null
  const nl = text.indexOf('\n')
  const head = JSON.parse(text.slice(0, nl))
  let body = null
  try {
    body = JSON.parse(text.slice(nl + 1))
  } catch {
    /* an older text report: header only */
  }
  return { head, body, lines: text.split('\n').length }
}
// ---------- 3a. symbol files: a crash report names frames in a stripped binary after the nearest exported symbol,
// which is usually a different function; the engine symbol files (.sym) give the real one (parsed here, no tool)
/** the symbol file for a binary: <root>[/<version>]/<module>/<uuid without dashes, upper case, + "0">/<module>.sym */
function findSymbolFile(name, uuid) {
  if (!SYMBOLS || !uuid || !name) return null
  const tail = path.join(name, uuid.replace(/-/g, '').toUpperCase() + '0', name + '.sym')
  const cands = [path.join(SYMBOLS, tail), ...listDir(SYMBOLS).filter((e) => e.isDirectory()).map((e) => path.join(SYMBOLS, e.name, tail))]
  return cands.find((p) => fs.existsSync(p)) ?? null
}
/** offset -> { func, plus, line } for the offsets that fall inside a FUNC record; null when the file's id differs */
async function readSymbols(file, uuid, offsets) {
  const want = [...offsets].sort((a, b) => a - b)
  const id = uuid.replace(/-/g, '').toUpperCase() + '0'
  const found = new Map()
  const files = new Map()
  let cur = null
  let first = true
  const input = fs.createReadStream(file)
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    if (first) {
      first = false
      // MODULE <os> <arch> <id> <name>
      if (line.split(' ')[3] !== id) {
        rl.close()
        input.destroy()
        return null
      }
      continue
    }
    if (/^[0-9a-f]/.test(line)) {
      // a line record of the current function: <address> <size> <line> <file number>
      if (!cur) continue
      const p = line.split(' ')
      const a = parseInt(p[0], 16)
      const s = parseInt(p[1], 16)
      for (const o of cur) if (o >= a && o < a + s) found.get(o).line = `${path.basename(files.get(p[3]) ?? '?')}:${p[2]}`
    } else if (line.startsWith('FILE ')) {
      const sp = line.indexOf(' ', 5)
      files.set(line.slice(5, sp), line.slice(sp + 1))
    } else if (line.startsWith('FUNC ')) {
      // FUNC [m] <address> <size> <parameter size> <name>
      let p = line.slice(5).split(' ')
      if (p[0] === 'm') p = p.slice(1)
      const a = parseInt(p[0], 16)
      const s = parseInt(p[1], 16)
      cur = want.filter((o) => o >= a && o < a + s)
      for (const o of cur) found.set(o, { func: p.slice(3).join(' '), plus: o - a, line: null })
      if (!cur.length) cur = null
    } else if (!line.startsWith('INLINE')) cur = null
  }
  return found
}
/**
 * the offset a frame is looked up at: below the top frame it is a return address, which after a call that never returns
 * (a failed check) already belongs to the next function, so the byte before it is used
 */
const lookupOffset = (f, i) => (i > 0 && f.imageOffset > 0 ? f.imageOffset - 1 : f.imageOffset)
/** the app bundle's own binaries (the engine framework, helpers); system libraries keep the report's names */
const ownImage = (img) => /\.app\/Contents\//.test(String(img?.path ?? ''))

async function scanCrashReports() {
  const dirs = CRASH_DIRS
    ? CRASH_DIRS.map((d) => ({ d, required: true }))
    : [
        { d: path.join(LIB, 'Logs/DiagnosticReports'), required: true },
        { d: path.join(LIB, 'Logs/DiagnosticReports/Retired'), required: false },
        { d: '/Library/Logs/DiagnosticReports', required: false }
      ]
  const stats = { installed: 0, testRuns: 0, otherElectron: 0, files: 0, lines: 0, symbolized: 0, unsymbolized: 0 }
  const fc = fresh.crashReports
  const prevSeen = new Set(prev?.crashReports?.seen ?? [])
  const reports = []
  for (const { d: dir, required } of dirs) {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (e) {
      if (!required && e.code === 'ENOENT') {
        fc.folders.push({ folder: tilde(dir), readable: false, absent: true })
        continue
      }
      fc.readable = false
      fc.folders.push({ folder: tilde(dir), readable: false, error: e.code ?? e.message })
      blind('crash reports', `cannot read ${tilde(dir)}: ${e.code ?? e.message}`)
      continue
    }
    fc.folders.push({ folder: tilde(dir), readable: true })
    for (const e of entries) {
      if (!e.isFile() || !/^(swyr|Electron)/i.test(e.name) || !/\.(ips|crash)$/.test(e.name)) continue
      const file = path.join(dir, e.name)
      let r
      try {
        r = readIps(file)
      } catch {
        fc.unreadableFiles++
        continue
      }
      if (!r) {
        fc.oldFormatFiles++
        continue
      }
      const { head, body } = r
      const procPath = String(body?.procPath ?? '')
      const bundle = String(head.bundleID ?? body?.bundleInfo?.CFBundleIdentifier ?? '')
      const installed = bundle === 'com.swyr.browser' || /\/swyr\.app\//.test(procPath) || /^swyr/i.test(e.name)
      // test builds run a clone of node_modules' Electron.app from the temp folder (tests/harness.mjs), started by node.
      // With a temp folder under the home folder the report hides the path (/Users/USER/*/Electron.app/...): an
      // unbranded engine started by node (a helper: by that engine) counts as a test build then too
      const hidden = /^\/Users\/USER\/\*\/Electron\.app\//.test(procPath) && /^(node|Electron)$/.test(String(body?.parentProc ?? ''))
      const testRun = !installed && /^com\.github\.Electron/.test(bundle) && (hidden || /\/var\/folders\/|swyr-test-electron|swyr-browser/.test(procPath))
      if (!installed && !testRun) {
        stats.otherElectron++
        continue
      }
      const when = head.timestamp ? new Date(String(head.timestamp).replace(' ', 'T').replace(/\.\d+ /, ' ').replace(' ', '')).toISOString() : iso(fs.statSync(file).mtimeMs)
      stats.files++
      stats.lines += r.lines
      if (installed) stats.installed++
      else stats.testRuns++
      // freshness: a report is new when the last run did not see it (its file name and time)
      const seenKey = hash(`${e.name}|${when}`)
      nextState.crashReports.seen.push(seenKey)
      fc.total++
      if (!prev || !prevSeen.has(seenKey)) fc.new++
      fc.newest = newer(when, fc.newest)
      reports.push({ e, file, r, installed, when })
    }
  }
  // a folder that could not be read this time: what was seen there before stays seen
  if (!fc.readable) nextState.crashReports.seen = [...new Set([...nextState.crashReports.seen, ...prevSeen])]
  if (fc.unreadableFiles) blind('crash reports', `${fc.unreadableFiles} report file(s) could not be parsed`)
  fc.skippedOtherApps = stats.otherElectron

  // symbol files for the app bundle's own binaries named in the top frames, one pass over each file
  const need = new Map()
  for (const { r } of reports) {
    const images = r.body?.usedImages ?? []
    for (const [i, f] of (r.body?.threads?.[r.body?.faultingThread ?? 0]?.frames ?? []).slice(0, 6).entries()) {
      const img = images[f.imageIndex]
      if (!ownImage(img) || typeof f.imageOffset !== 'number' || !img.uuid) continue
      const k = `${img.name}|${img.uuid}`
      if (!need.has(k)) need.set(k, { name: img.name, uuid: img.uuid, version: img.CFBundleVersion ?? img.CFBundleShortVersionString ?? '', offsets: new Set() })
      need.get(k).offsets.add(lookupOffset(f, i))
    }
  }
  const named = new Map()
  for (const [k, n] of need) {
    const file = findSymbolFile(n.name, n.uuid)
    let found = null
    try {
      found = file ? await readSymbols(file, n.uuid, n.offsets) : null
    } catch (e) {
      blind('symbol files', `cannot read the symbol file for ${n.name} ${n.version}: ${e.code ?? e.message}`)
    }
    named.set(k, { found, why: !SYMBOLS ? 'no --symbols folder given' : !file ? `no symbol file for ${n.name} ${n.version} (id ${n.uuid})` : !found ? `symbol file for ${n.name} does not match id ${n.uuid}` : '' })
  }

  for (const { file, r, installed, when } of reports) {
    const { head, body } = r
    const proc = String(body?.procName ?? head.app_name ?? head.name ?? 'unknown')
    const role = /Renderer/.test(proc) ? 'renderer' : /GPU/.test(proc) ? 'gpu' : /Helper/.test(proc) ? 'helper' : 'main'
    const exc = body?.exception ?? {}
    const term = body?.termination ?? {}
    const kind = `${exc.type ?? 'unknown'} ${exc.signal ?? ''}`.trim()
    const thread = body?.threads?.[body?.faultingThread ?? 0]
    const images = body?.usedImages ?? []
    const why = new Set()
    // a frame in the app bundle's binaries: "module: function" from the symbol file, else "module+0xoffset"; a
    // system library frame keeps the report's name, which is right there (those libraries are not stripped)
    const frames = (thread?.frames ?? []).slice(0, 6).map((f, i) => {
      const img = images[f.imageIndex]
      if (!ownImage(img) || typeof f.imageOffset !== 'number') return { key: `${img?.name ?? '?'}: ${scrub(f.symbol ?? '+' + (f.imageOffset ?? '?'))}` }
      const s = named.get(`${img.name}|${img.uuid}`)
      const hit = s?.found?.get(lookupOffset(f, i))
      if (hit) return { key: `${img.name}: ${hit.func}`, text: `${img.name}: ${hit.func} + ${hit.plus + f.imageOffset - lookupOffset(f, i)}${hit.line ? ' (' + hit.line + ')' : ''}` }
      why.add(s?.why || `no function in the symbol file covers ${img.name}+0x${f.imageOffset.toString(16)}`)
      return { key: `${img.name}+0x${f.imageOffset.toString(16)}`, unsymbolized: true }
    })
    const symbolized = !frames.some((f) => f.unsymbolized)
    if (symbolized) stats.symbolized++
    else stats.unsymbolized++
    const asi = body?.asi ? Object.values(body.asi).flat().map(shape).join(' | ').slice(0, 200) : ''
    const engine = images.find((i) => ownImage(i) && /Framework$/.test(String(i.name)) && i.CFBundleVersion)
    const version = String(head.app_version || body?.bundleInfo?.CFBundleShortVersionString || engine?.CFBundleVersion || '')
    const who = installed ? 'installed swyr' : 'swyr test builds (Electron)'
    const severity = installed ? (role === 'main' ? 1 : 2) : role === 'main' ? 2 : 3
    const top = frames[0] ? (frames[0].text ?? frames[0].key) : 'unknown'
    add({
      key: `crash|${installed ? 'installed' : 'test'}|${role}|${kind}|${frames
        .slice(0, 3)
        .map((f) => f.key)
        .join('/')}`,
      severity,
      surface: `${who}, ${role} process`,
      summary: `${role} process crash in ${who}: ${kind}${term.indicator ? ' (' + scrub(term.indicator) + ')' : ''}; top frame ${top}${symbolized ? '' : '; unsymbolized: ' + [...why].join(', ')}${asi ? '; abort message: ' + asi : ''}`,
      evidence: `macOS crash reports (.ips, ${installed ? 'installed app' : 'test builds'})`,
      file,
      lines: r.lines,
      kind: 'crash',
      message: asi || null,
      frames: frames.map((f) => f.text ?? f.key),
      symbolized,
      when,
      version
    })
  }
  sources.push({ source: 'macOS crash reports', ...stats })
  return stats
}

// ---------- 4. unified log: errors and faults of swyr processes, format strings only
function scanUnifiedLog() {
  const fu = fresh.unifiedLog
  if (NO_ULOG || process.platform !== 'darwin') {
    fu.readable = null
    fu.skipped = true
    return { entries: 0 }
  }
  const r = spawnSync('/usr/bin/log', ['show', '--last', `${DAYS}d`, '--style', 'ndjson', '--predicate', '(process == "swyr" OR process BEGINSWITH "swyr Helper") AND (messageType == error OR messageType == fault)'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 240000
  })
  let entries = 0
  for (const line of String(r.stdout ?? '').split('\n')) {
    let d
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (!d.formatString && !d.subsystem) continue
    entries++
    const when = d.timestamp ? new Date(String(d.timestamp).replace(' ', 'T').replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString() : null
    const prevNewest = prev?.unifiedLog?.newest
    if (!prev || !prevNewest || (when && when > prevNewest)) fu.new++
    fu.newest = newer(when, fu.newest)
    const proc = path.basename(String(d.processImagePath ?? 'swyr'))
    const fmt = shape(d.formatString ?? '')
    const fault = d.messageType === 'Fault' || d.messageType === 'fault'
    add({
      key: `ulog|${proc}|${d.subsystem}|${d.category}|${fmt}`,
      severity: fault ? 3 : 4,
      surface: `unified log, ${proc}`,
      summary: `${fault ? 'fault' : 'error'} from ${d.subsystem || 'no subsystem'}/${d.category || '-'} in ${proc}: ${fmt.slice(0, 140)}`,
      evidence: 'macOS unified log (format strings only)',
      kind: 'unified-log',
      message: fmt,
      when
    })
  }
  fu.total = entries
  if (r.status !== 0 || r.error) {
    fu.readable = false
    blind('unified log', r.error ? `log show did not finish: ${r.error.code ?? r.error.message}` : `log show exited ${r.status}: ${scrub(String(r.stderr ?? '').trim().split('\n')[0] ?? '').slice(0, 160)}`)
  }
  sources.push({ source: `unified log, last ${DAYS} days`, entries, exit: r.status, timedOut: Boolean(r.error) })
  return { entries }
}

// ---------- run
const code = scanSource()
const logs = scanLogFiles()
const crashes = await scanCrashReports()
const ulog = scanUnifiedLog()

const writesErrors = code.crashReporter.length || code.logsPath.length || code.crashDumpsPath.length || (code.uncaught.length && code.logFile.length)
if (!writesErrors) {
  add({
    key: 'no-error-log',
    severity: 2,
    surface: 'error logging',
    summary:
      'swyr writes no error log and no crash dump in real use: src/main has no crashReporter.start, no app.getPath(logs) or crashDumps, and no process uncaughtException or unhandledRejection hook, so main process errors, renderer crashes (render-process-gone) and helper crashes (child-process-gone) vanish. ' +
      'To add: in src/main/index.ts call crashReporter.start({ uploadToServer: false }) before app ready, and register process.on(uncaughtException) and process.on(unhandledRejection) plus app.on(render-process-gone) and app.on(child-process-gone) that append the error name, scrubbed message, top stack frames and app version to a rotating file under app.getPath(logs)',
    evidence: `src/main scan: crashReporter 0, logs path ${code.logsPath.length}, crashDumps path ${code.crashDumpsPath.length}, uncaught hooks ${code.uncaught.length}, render-process-gone ${code.rendererGone.length} file(s), log writers ${code.logFile.length}`,
    kind: 'missing'
  })
  groups.get('err-' + hash('no-error-log')).id = 'err-no-error-log'
}

/** writes one output file; O_NOFOLLOW: not through a symlink of that name */
function writeOut(file, text, mode = 0o644) {
  const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, mode)
  try {
    fs.writeFileSync(fd, text)
  } finally {
    fs.closeSync(fd)
  }
}
const detailDir = path.join(OUT, 'errorlog')
fs.mkdirSync(detailDir, { recursive: true })
if (fs.lstatSync(detailDir).isSymbolicLink()) throw new Error(`${tilde(detailDir)} is a symlink; nothing is written through it`)
const list = [...groups.values()].sort((a, b) => a.severity - b.severity || b.count - a.count)
const clean = (x) => String(x).replace(/[\t\n\r]+/g, ' ')
const rows = ['id\tseverity\tsurface\tsummary\tevidence']
for (const g of list) {
  const seen = g.firstSeen ? `; ${g.count}x, first ${g.firstSeen.slice(0, 10)}, last ${g.lastSeen.slice(0, 10)}${g.versions.length ? ', version ' + g.versions.join('/') : ''}` : g.count > 1 ? `; ${g.count}x` : ''
  rows.push([g.id, g.severity, g.surface, g.summary + seen, g.files.length ? `${g.evidence}: ${g.files.length} file(s), ${g.lines} lines` : g.evidence].map(clean).join('\t'))
}
writeOut(path.join(OUT, 'errorlog.tsv'), rows.join('\n') + '\n')
writeOut(
  path.join(detailDir, 'summary.json'),
  JSON.stringify({ generated: new Date().toISOString(), appVersion: readInstalledVersion(), sourceHooks: Object.fromEntries(Object.entries(code).map(([k, v]) => [k, v.length])), sources, groups: list.map(({ files, ...g }) => ({ ...g, files: files.length })) }, null, 2) + '\n'
)
// freshness summary and the state the next run compares with
nextState.crashReports.newest = fresh.crashReports.newest ?? prev?.crashReports?.newest ?? null
nextState.logEntries.newest = newer(fresh.logEntries.newest, prev?.logEntries?.newest ?? null)
nextState.unifiedLog.newest = newer(fresh.unifiedLog.newest, prev?.unifiedLog?.newest ?? null)
const summary = {
  generated: new Date().toISOString(),
  previousRun: prev?.updated ?? null,
  symbols: SYMBOLS ? 'given' : 'none',
  crashReports: { ...fresh.crashReports, symbolized: crashes.symbolized, unsymbolized: crashes.unsymbolized },
  logEntries: fresh.logEntries,
  unifiedLog: fresh.unifiedLog,
  problems
}
writeOut(path.join(OUT, 'errorlog-summary.json'), JSON.stringify(summary, null, 2) + '\n')
try {
  writeOut(STATE, JSON.stringify({ ...nextState, updated: summary.generated }) + '\n', 0o600)
} catch (e) {
  blind('state file', `cannot write ${tilde(STATE)}: ${e.code ?? e.message}; the next run cannot tell what is new`)
}
const when = (t) => (t ? t.slice(0, 16).replace('T', ' ') + 'Z' : 'none')
const fcs = fresh.crashReports
const fls = fresh.logEntries
const fus = fresh.unifiedLog
console.log(`errorlog: ${list.length} rows; log files ${logs.files} (${logs.lines} lines), crash reports ${crashes.files} (installed ${crashes.installed}, test builds ${crashes.testRuns}), unified log entries ${ulog.entries}; ${path.join(OUT, 'errorlog.tsv')}`)
console.log(
  `errorlog: since ${SINCE ? 'the run given' : 'the last run'}${prev ? ' (' + when(prev.updated) + ')' : ' (none: everything counts as new)'}: ` +
    `crash reports ${fcs.readable ? `${fcs.new} new of ${fcs.total}, newest ${when(fcs.newest)}, ${crashes.symbolized} symbolized, ${crashes.unsymbolized} unsymbolized, ${fcs.skippedOtherApps} skipped as other apps${fcs.oldFormatFiles ? `, ${fcs.oldFormatFiles} in the old text format not read` : ''}` : 'UNREADABLE'}; ` +
    `log entries ${fls.readable ? `${fls.new} new of ${fls.total}, newest ${when(fls.newest)}, app error log ${fls.appErrorLog}` : 'UNREADABLE'}; ` +
    `unified log ${fus.skipped ? 'skipped' : fus.readable ? `${fus.new} new of ${fus.total}, newest ${when(fus.newest)}` : 'UNREADABLE'}` +
    (problems.length ? `; ${problems.length} source problem(s), see ERROR lines` : '')
)

function readInstalledVersion() {
  try {
    const plist = fs.readFileSync('/Applications/swyr.app/Contents/Info.plist', 'utf8')
    return (/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist) ?? [])[1] ?? null
  } catch {
    return null
  }
}
