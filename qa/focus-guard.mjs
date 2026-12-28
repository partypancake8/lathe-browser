// The focus guard: while a QA suite or the test suite runs, it samples (every 100 ms) whether any process the
// suite started is the frontmost app, is a regular app with a Dock icon, or owns a window on screen inside a
// display. Every suite gets it through qa/watchdog.mjs (npm test through tests/run.mjs). It writes
// qa/out/focus-guard-<suite>.json = {"samples": N, "violations": [{"t", "kind", "detail"}]} when the suite exits,
// and a suite that took focus or showed anything exits non-zero.
//
//   npm run focus-guard -- --selftest   plants one activation and one 200x100 window (about a second, in a screen
//                                       corner) in a throwaway helper and passes only when the guard catches both
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(here, 'out')
const source = path.join(here, 'focus-guard-probe.swift')
// tests/run.mjs gives each test file a temp folder of its own, and names the one all of them share
const shared = path.join(process.env.SWYR_TEST_SHARED_TMP || os.tmpdir(), 'swyr-focus-guard')

/** the compiled sampler, cached by the hash of its source */
function probeBinary() {
  const src = fs.readFileSync(source)
  const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 12)
  const bin = path.join(shared, `probe-${hash}`)
  if (fs.existsSync(bin)) return bin
  fs.mkdirSync(shared, { recursive: true })
  const tmp = `${bin}.${process.pid}`
  const r = spawnSync('swiftc', ['-O', '-suppress-warnings', '-o', tmp, source], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('focus guard: could not compile the sampler\n' + (r.stderr || r.error?.message || ''))
  fs.renameSync(tmp, bin)
  return bin
}

/**
 * start sampling the process tree under root (this process by default); returns { stop() } and, unless
 * write is false, writes the result file and fails the process on exit when anything took focus
 */
export function startFocusGuard(suite, { root = process.pid, write = true, quiet = false } = {}) {
  if (process.platform !== 'darwin') return { stop: () => ({ samples: 0, violations: [] }) }
  const bin = probeBinary()
  const started = Date.now()
  const result = { samples: 0, violations: [] }
  const add = (v) => {
    result.violations.push(v)
    if (!quiet) console.log(`focus guard (${suite}): ${v.kind} at ${v.t} ms: ${v.detail}`)
  }
  const parse = (text) => {
    for (const line of text.split('\n')) {
      if (line.startsWith('S ')) result.samples++
      else if (line.startsWith('V ')) {
        try {
          const v = JSON.parse(line.slice(2))
          add({ ...v, t: v.t - started })
        } catch {
          /* partial line */
        }
      }
    }
  }
  // the sampler appends its lines to a file: a suite that sits in a synchronous call cannot stall it
  const log = path.join(shared, `${suite}-${process.pid}-${started}.log`)
  fs.writeFileSync(log, '')
  const child = spawn(bin, ['--root', String(root), '--interval', '100', '--out', log], { stdio: 'ignore' })
  child.unref()
  // read what the sampler wrote so far (complete lines only); live while the event loop is free, and at the end
  let offset = 0
  const drain = () => {
    try {
      const bytes = fs.readFileSync(log).subarray(offset)
      const nl = bytes.lastIndexOf(10)
      if (nl < 0) return
      offset += nl + 1
      parse(bytes.subarray(0, nl).toString('utf8'))
    } catch {
      /* nothing yet */
    }
  }
  const live = setInterval(drain, 1000)
  live.unref()
  let stopped = false
  const stop = () => {
    if (stopped) return result
    stopped = true
    drain()
    // one last sample, synchronously, so nothing on screen at the very end slips past
    try {
      parse(execFileSync(bin, ['--root', String(root), '--once'], { encoding: 'utf8', timeout: 5000 }))
    } catch {
      /* the last sample is a bonus */
    }
    try {
      process.kill(child.pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
    clearInterval(live)
    drain()
    fs.rmSync(log, { force: true })
    return result
  }
  if (write) {
    process.on('exit', (code) => {
      stop()
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, `focus-guard-${suite}.json`), JSON.stringify(result, null, 2) + '\n')
      if (result.violations.length) {
        console.log(`focus guard (${suite}): FAIL, ${result.violations.length} violation(s) in ${result.samples} samples (qa/out/focus-guard-${suite}.json)`)
        if (!code) process.exitCode = 4
      } else if (!quiet) console.log(`focus guard (${suite}): ok, ${result.samples} samples, nothing took focus or showed on screen`)
    })
  }
  return { stop, result, started }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function selftest() {
  const guard = startFocusGuard('selftest', { write: false, quiet: true })
  await sleep(1000)
  const t0 = Date.now()
  const plantedAt = t0 - guard.started
  // the planted case: a helper that activates itself and shows a small window in a screen corner for 1.2 s
  const plant = spawn(probeBinary(), ['--plant', '1200'], { stdio: 'ignore' })
  await new Promise((r) => plant.on('exit', r))
  const planted = Date.now() - t0
  await sleep(500)
  const r = guard.stop()
  const quietBefore = r.violations.filter((v) => v.t < plantedAt).length
  const kinds = new Set(r.violations.map((v) => v.kind))
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'focus-guard-selftest.json'), JSON.stringify(r, null, 2) + '\n')
  console.log(`samples ${r.samples}; violations before the planted helper ${quietBefore}; planted helper pid ${plant.pid} ran ${planted} ms`)
  for (const v of r.violations) console.log(`  ${v.t} ms ${v.kind}: ${v.detail}`)
  const ok = quietBefore === 0 && kinds.has('frontmost') && kinds.has('window') && r.samples >= 10
  console.log(ok ? 'selftest PASS: the planted activation and the planted window were both caught' : 'selftest FAIL: ' + JSON.stringify([...kinds]))
  process.exit(ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--selftest')) await selftest()
  else {
    console.log('usage: npm run focus-guard -- --selftest')
    process.exit(2)
  }
}
