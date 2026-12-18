// SEC-01: the bundled engine (Electron, and with it Chromium) may not fall behind Chrome's security fixes.
// The check fails when npm has offered a newer stable Electron of the pinned major for more than 14 days, when the
// pinned major has left the three majors Electron still supports, or when node_modules runs another Electron than the
// pin. The decision is a pure function, proven here on fixed registry data; the live comparison asks the npm registry
// once (no cookies, nothing about the machine) and, with no network, says so and leaves the decision to the next run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const MAX_DAYS_BEHIND = 14
const DAY = 86_400_000

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  return m ? m.slice(1).map(Number) : null
}
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

/**
 * how far the pin is behind: { ok, newest, daysBehind, supported, reason }. times: version -> ISO release time,
 * as the npm registry's "time" field. Pre-releases never count.
 */
export function engineAge(pin, times, now = Date.now()) {
  const p = parse(pin)
  if (!p) return { ok: false, reason: `the pin ${pin} is not an exact stable version` }
  const stable = Object.keys(times).map((v) => [v, parse(v)]).filter(([, x]) => x)
  const majors = [...new Set(stable.map(([, x]) => x[0]))].sort((a, b) => b - a)
  const supported = majors.slice(0, 3)
  const newer = stable.filter(([, x]) => x[0] === p[0] && cmp(x, p) > 0).sort((a, b) => cmp(a[1], b[1]))
  const newest = newer.length ? newer[newer.length - 1][0] : pin
  // the clock runs from the first release that replaced the pin
  const firstNewer = newer[0]?.[0]
  const daysBehind = firstNewer ? Math.floor((now - Date.parse(times[firstNewer])) / DAY) : 0
  if (!supported.includes(p[0])) return { ok: false, newest, daysBehind, supported, reason: `Electron ${p[0]} is no longer supported (supported: ${supported.join(', ')})` }
  if (daysBehind > MAX_DAYS_BEHIND) return { ok: false, newest, daysBehind, supported, reason: `Electron ${newest} has been out for ${daysBehind} days; the pin ${pin} is behind` }
  return { ok: true, newest, daysBehind, supported, reason: firstNewer ? `behind by ${daysBehind} days (limit ${MAX_DAYS_BEHIND})` : 'the newest patch of its major' }
}

// ----- the decision, on fixed data
const now = Date.parse('2026-06-30T00:00:00Z')
const times = {
  '44.1.0': '2026-04-01T00:00:00Z',
  '45.1.0': '2026-05-01T00:00:00Z',
  '45.2.0': '2026-06-01T00:00:00Z',
  '45.2.1': '2026-06-25T00:00:00Z',
  '46.0.0-beta.1': '2026-06-28T00:00:00Z',
  '43.9.0': '2026-03-01T00:00:00Z',
  '42.9.0': '2026-02-01T00:00:00Z'
}
assert.equal(engineAge('45.2.1', times, now).ok, true, 'the newest patch passes')
assert.equal(engineAge('45.2.0', times, now).ok, true, 'five days behind passes')
const late = engineAge('45.1.0', times, now)
assert.equal(late.ok, false, 'a pin replaced 29 days ago fails')
assert.equal(late.newest, '45.2.1')
assert.equal(late.daysBehind, 29)
assert.equal(engineAge('42.9.0', times, now).ok, false, 'a major Electron no longer supports fails')
assert.equal(engineAge('^45.2.1', times, now).ok, false, 'a range is not a pin')
assert.equal(engineAge('45.2.1', { ...times, '45.3.0-beta.1': '2026-06-01T00:00:00Z' }, now).ok, true, 'pre-releases never count')

// ----- the live pin
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
const pin = pkg.devDependencies?.electron ?? pkg.dependencies?.electron
const installed = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules/electron/package.json'), 'utf8')).version
assert.equal(installed, pin, `node_modules runs Electron ${installed}, package.json pins ${pin}`)
let registry = null
try {
  const res = await fetch('https://registry.npmjs.org/electron', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) })
  if (res.ok) registry = await res.json()
} catch {
  registry = null
}
if (!registry?.time) {
  console.log(`engine-age: SEC-01 no answer from the npm registry; the pin ${pin} is compared on the next run with a network`)
} else {
  const r = engineAge(pin, registry.time)
  console.log(`engine-age: SEC-01 pin ${pin}, newest ${r.newest}, ${r.reason}`)
  assert.ok(r.ok, `SEC-01: ${r.reason}. Bump electron in package.json, run npm test, and release.`)
}
console.log('engine-age: SEC-01 the pinned Electron is the newest patch of its major, or behind by at most 14 days')
