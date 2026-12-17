// The site sweep's site list and its blocker-on versus blocker-off comparison (qa/sitecheck.mjs --sweep).
import assert from 'node:assert/strict'
import { SWEEP_SITES, sweepVerdict, sweepDiff, sweepTable } from '../qa/sitecheck.mjs'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const row = (extra = {}) => ({
  key: 'site', kind: 'x', url: 'https://example.com/', adblock: true, load: 'ok', httpStatus: 200, finalUrl: 'https://example.com/', title: 't', textLength: 1000,
  elements: 400, media: 2, blank: false, spinner: false, consoleErrors: 0, firstError: '', firstErrorSource: '', uncaught: 0, firstUncaught: '', crashed: '',
  dragElements: 0, dragRules: 0, blocked: 0, webdriver: false, ms: 1000, note: '', ...extra
})

test('sweep: at least 60 public https sites, unique keys, every kind the sweep promises', () => {
  assert.ok(SWEEP_SITES.length >= 60, `only ${SWEEP_SITES.length} sites`)
  assert.equal(new Set(SWEEP_SITES.map((s) => s.key)).size, SWEEP_SITES.length)
  for (const s of SWEEP_SITES) assert.match(s.url, /^https:\/\/[^/]+\//, s.key)
  const kinds = new Set(SWEEP_SITES.map((s) => s.kind))
  for (const k of ['search', 'webmail', 'docs', 'video', 'music', 'social', 'shopping', 'news', 'dev', 'maps', 'chat', 'school', 'bank', 'assistant', 'design', 'cloud']) assert.ok(kinds.has(k), k)
})

test('sweep: verdicts name a crash, a failed load, a spinner and a blank page', () => {
  assert.equal(sweepVerdict(row()), 'ok')
  assert.equal(sweepVerdict(row({ crashed: 'oom' })), 'crashed')
  assert.equal(sweepVerdict(row({ load: 'fail -105 ERR_NAME_NOT_RESOLVED' })), 'fail -105 ERR_NAME_NOT_RESOLVED')
  assert.equal(sweepVerdict(row({ spinner: true, blank: true })), 'spinner')
  assert.equal(sweepVerdict(row({ blank: true })), 'blank')
  assert.equal(sweepVerdict(undefined), 'missing')
})

test('sweep: a site blank only with the blocker on is a difference; equal loads are not', () => {
  assert.deepEqual(sweepDiff(row(), row({ adblock: false })), [])
  const d = sweepDiff(row({ blank: true, textLength: 0, elements: 20, uncaught: 1, firstUncaught: 'Uncaught RangeError: Maximum call stack size exceeded' }), row({ adblock: false }))
  assert.ok(d.some((x) => x.startsWith('verdict on=blank off=ok')), d.join())
  assert.ok(d.some((x) => x.startsWith('text on=0')), d.join())
  assert.ok(d.some((x) => x.includes('Maximum call stack')), d.join())
  // small pages wobble; a page under 200 characters with the blocker off is not judged on text
  assert.deepEqual(sweepDiff(row({ textLength: 40 }), row({ textLength: 150, adblock: false })), [])
  assert.deepEqual(sweepDiff(row(), undefined), ['one of the two loads is missing'])
})

test('sweep: the table has one line per site and marks the ones that differ', () => {
  const sites = [{ key: 'a', kind: 'k', url: 'https://a.example/' }, { key: 'b', kind: 'k', url: 'https://b.example/' }]
  const { text, diffs } = sweepTable([row({ key: 'a' }), row({ key: 'b', blank: true })], [row({ key: 'a', adblock: false }), row({ key: 'b', adblock: false })], sites)
  const lines = text.split('\n')
  assert.equal(lines.length, 3)
  assert.ok(!lines[1].includes('DIFF') && lines[2].includes('DIFF'))
  assert.deepEqual(diffs.map((d) => d.key), ['b'])
})

console.log(`site sweep unit: ${n} passed`)
