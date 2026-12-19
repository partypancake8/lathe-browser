// Error log reader: collects the error evidence the installed app and its automated runs left on the development machine, read-only,
// and writes only error kinds and stacks. Sources: what src/main writes (crashReporter, log files, error hooks),
// ~/Library/Logs/swyr*, the crash and log folders of the app's data folder (never its cookies, history, storage or
// state), macOS crash reports for swyr and for the Electron test builds, the engine update logs, and the unified
// log's errors and faults for swyr processes (format strings only).
//
//   node qa/find/errorlog.mjs [--out DIR] [--days N]
//
// Output: <out>/errorlog.tsv (id, severity, surface, summary, evidence) and <out>/errorlog/summary.json.
// Every message is scrubbed: addresses, host names, paths under the home folder, emails, tokens and query strings
// become placeholders. Nothing a person browsed (page addresses, titles, cookies, history) is read or written.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

// ---------- scrubbing
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10)
export function scrub(text) {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)\]]*/gi, (m) => (/^(swyr|chrome|devtools|file):/i.test(m) ? m.split(/[?#]/)[0].replace(/^file:\/\/.*/, 'file://<path>') : '<url>'))
    .replace(new RegExp(HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^\\s\'"):]*', 'g'), '~/<path>')
    .replace(/\/(Users|private\/var|var\/folders)\/[^\s'"):]*/g, '<path>')
    .replace(/\?[^\s'"]*/g, '?<query>')
    .replace(/\b(?=[A-Za-z0-9_-]{24,}\b)(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '<token>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\b(?:[a-z0-9-]+\.)+(?!(?:js|ts|mjs|cjs|tsx|jsx|json|html|css|map|txt|log|ips|node|dylib|plist|asar)\b)[a-z]{2,}\b/gi, '<host>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(:\d+)?\b/g, '<ip>')
    .replace(/:\d{2,5}\b/g, ':<port>')
}
/** the shape of a message: scrubbed, with numbers folded so repeats group */
const shape = (s) => scrub(s).replace(/\b\d+\b/g, 'N').trim().slice(0, 200)

// ---------- findings
const groups = new Map()
const sources = []
function add({ key, severity, surface, summary, evidence, when, version, frames, kind, message, file, lines = 0 }) {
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
  groups.set(id, { id, severity, surface, summary, evidence, kind, message: message ?? null, frames: frames ?? [], files: file ? [file] : [], lines: file ? lines : 0, count: 1, firstSeen: when ?? null, lastSeen: when ?? null, versions: version ? [version] : [] })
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
  for (const f of files.filter((x) => /\.log$/i.test(x.p))) {
    const text = fs.readFileSync(f.p, 'utf8')
    const lines = text.split('\n')
    out.files++
    out.lines += lines.length
    const engine = /swyr-engine-update/.test(f.p)
    const base = path.basename(f.p)
    const version = (/(\d+\.\d+\.\d+)/.exec(base) ?? [])[1]
    const when = iso(f.st.mtimeMs)
    for (const line of lines) {
      let m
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
      } else if (/\b(Uncaught|Unhandled|TypeError|ReferenceError|RangeError|FATAL|Check failed|SIGSEGV|SIGTRAP|SIGABRT)\b/.test(line)) {
        const msg = shape(line.replace(/^\S+Z\s+/, ''))
        add({ key: 'log-error|' + msg.slice(0, 120), severity: 2, surface: engine ? 'engine update test runs' : 'app log', summary: `error line in ${engine ? 'engine update' : 'app'} logs: ${msg.slice(0, 150)}`, evidence: `${engine ? 'engine update' : 'app'} text logs`, kind: 'log-error', message: msg, when, version, file: f.p, lines: lines.length })
      }
    }
  }
  sources.push({ source: 'log files (~/Library/Logs/swyr*, app data Crashpad/logs)', files: files.length, logFiles: out.files, lines: out.lines, minidumps: crashDumps.length })
  return { files: files.length, minidumps: crashDumps.length, lines: out.lines }
}

// ---------- 3. macOS crash reports
function readIps(file) {
  const text = fs.readFileSync(file, 'utf8')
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
function scanCrashReports() {
  const dirs = [path.join(LIB, 'Logs/DiagnosticReports'), path.join(LIB, 'Logs/DiagnosticReports/Retired'), '/Library/Logs/DiagnosticReports']
  const stats = { installed: 0, testRuns: 0, otherElectron: 0, files: 0, lines: 0 }
  for (const dir of dirs) {
    for (const e of listDir(dir)) {
      if (!e.isFile() || !/^(swyr|Electron)/i.test(e.name) || !/\.(ips|crash)$/.test(e.name)) continue
      const file = path.join(dir, e.name)
      let r
      try {
        r = readIps(file)
      } catch {
        continue
      }
      const { head, body } = r
      const procPath = String(body?.procPath ?? '')
      const bundle = String(head.bundleID ?? body?.bundleInfo?.CFBundleIdentifier ?? '')
      const installed = bundle === 'com.swyr.browser' || /\/swyr\.app\//.test(procPath) || /^swyr/i.test(e.name)
      // test builds run a clone of node_modules' Electron.app from the temp folder (tests/harness.mjs), started by node
      const testRun = !installed && /^com\.github\.Electron/.test(bundle) && /\/var\/folders\/|swyr-test-electron|swyr-browser/.test(procPath)
      if (!installed && !testRun) {
        stats.otherElectron++
        continue
      }
      const when = head.timestamp ? new Date(String(head.timestamp).replace(' ', 'T').replace(/\.\d+ /, ' ').replace(' ', '')).toISOString() : iso(fs.statSync(file).mtimeMs)
      stats.files++
      stats.lines += r.lines
      if (installed) stats.installed++
      else stats.testRuns++
      const proc = String(body?.procName ?? head.app_name ?? head.name ?? 'unknown')
      const role = /Renderer/.test(proc) ? 'renderer' : /GPU/.test(proc) ? 'gpu' : /Helper/.test(proc) ? 'helper' : 'main'
      const exc = body?.exception ?? {}
      const term = body?.termination ?? {}
      const kind = `${exc.type ?? 'unknown'} ${exc.signal ?? ''}`.trim()
      const thread = body?.threads?.[body?.faultingThread ?? 0]
      const images = body?.usedImages ?? []
      const frames = (thread?.frames ?? []).slice(0, 6).map((f) => `${images[f.imageIndex]?.name ?? '?'}: ${scrub(f.symbol ?? '+' + (f.imageOffset ?? '?'))}`)
      const asi = body?.asi ? Object.values(body.asi).flat().map(shape).join(' | ').slice(0, 200) : ''
      const version = String(head.app_version ?? body?.bundleInfo?.CFBundleShortVersionString ?? '')
      const who = installed ? 'installed swyr' : 'swyr test builds (Electron)'
      const severity = installed ? (role === 'main' ? 1 : 2) : role === 'main' ? 2 : 3
      add({
        key: `crash|${installed ? 'installed' : 'test'}|${role}|${kind}|${frames.slice(0, 3).join('/')}`,
        severity,
        surface: `${who}, ${role} process`,
        summary: `${role} process crash in ${who}: ${kind}${term.indicator ? ' (' + scrub(term.indicator) + ')' : ''}; top frame ${frames[0] ?? 'unknown'}${asi ? '; abort message: ' + asi : ''}`,
        evidence: `macOS crash reports (.ips, ${installed ? 'installed app' : 'test builds'})`,
        file,
        lines: r.lines,
        kind: 'crash',
        message: asi || null,
        frames,
        when,
        version
      })
    }
  }
  sources.push({ source: 'macOS crash reports', ...stats })
  return stats
}

// ---------- 4. unified log: errors and faults of swyr processes, format strings only
function scanUnifiedLog() {
  if (process.platform !== 'darwin') return { entries: 0 }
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
      when: d.timestamp ? new Date(String(d.timestamp).replace(' ', 'T').replace(/([+-]\d\d)(\d\d)$/, '$1:$2')).toISOString() : null
    })
  }
  sources.push({ source: `unified log, last ${DAYS} days`, entries, exit: r.status, timedOut: Boolean(r.error) })
  return { entries }
}

// ---------- run
const code = scanSource()
const logs = scanLogFiles()
const crashes = scanCrashReports()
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

fs.mkdirSync(path.join(OUT, 'errorlog'), { recursive: true })
const list = [...groups.values()].sort((a, b) => a.severity - b.severity || b.count - a.count)
const clean = (x) => String(x).replace(/[\t\n\r]+/g, ' ')
const rows = ['id\tseverity\tsurface\tsummary\tevidence']
for (const g of list) {
  const seen = g.firstSeen ? `; ${g.count}x, first ${g.firstSeen.slice(0, 10)}, last ${g.lastSeen.slice(0, 10)}${g.versions.length ? ', version ' + g.versions.join('/') : ''}` : g.count > 1 ? `; ${g.count}x` : ''
  rows.push([g.id, g.severity, g.surface, g.summary + seen, g.files.length ? `${g.evidence}: ${g.files.length} file(s), ${g.lines} lines` : g.evidence].map(clean).join('\t'))
}
fs.writeFileSync(path.join(OUT, 'errorlog.tsv'), rows.join('\n') + '\n')
fs.writeFileSync(
  path.join(OUT, 'errorlog', 'summary.json'),
  JSON.stringify({ generated: new Date().toISOString(), appVersion: readInstalledVersion(), sourceHooks: Object.fromEntries(Object.entries(code).map(([k, v]) => [k, v.length])), sources, groups: list.map(({ files, ...g }) => ({ ...g, files: files.length })) }, null, 2) + '\n'
)
console.log(`errorlog: ${list.length} rows; log files ${logs.files} (${logs.lines} lines), crash reports ${crashes.files} (installed ${crashes.installed}, test builds ${crashes.testRuns}), unified log entries ${ulog.entries}; ${path.join(OUT, 'errorlog.tsv')}`)

function readInstalledVersion() {
  try {
    const plist = fs.readFileSync('/Applications/swyr.app/Contents/Info.plist', 'utf8')
    return (/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist) ?? [])[1] ?? null
  } catch {
    return null
  }
}
