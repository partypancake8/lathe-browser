// The requirements table: tests/requirements.json is the one source, README.md shows it between the feature-table
// markers, and tests/parity.mjs calls verifyRequirements at its end.
// Each row: id, area, requirement, priority (P0 cannot be a daily browser without it, P1 hit weekly, P2 polish),
// status (done, partial, missing, out of scope), evidence, and optionally check and route.
// check is "parity:<row id>" (a row() of tests/parity.mjs that must pass in the same run) or "<file>: <text>", a test
// file and the exact check name or text it contains. A done row must have a check; a missing P0 row must have a route.
// Usage: node tests/requirements.mjs           verify the data and that README.md matches it (no app launch)
//        node tests/requirements.mjs --write   rewrite the README table from the data
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const STATUSES = ['done', 'partial', 'missing', 'out of scope']
export const PRIORITIES = ['P0', 'P1', 'P2']
const START = '<!-- feature-table:start -->'
const END = '<!-- feature-table:end -->'

export function loadRequirements() {
  return JSON.parse(fs.readFileSync(path.join(repo, 'tests/requirements.json'), 'utf8'))
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')

export function renderTable(rows = loadRequirements()) {
  const lines = ['| Row | Area | Requirement | P | Status | Evidence |', '|---|---|---|---|---|---|']
  for (const r of rows) {
    let ev = r.evidence
    if (r.check && !r.check.startsWith('parity:')) ev += `; check: ${r.check}`
    if (r.route) ev += `; route: ${r.route}`
    lines.push(`| ${cell(r.id)} | ${cell(r.area)} | ${cell(r.requirement)} | ${r.priority} | ${r.status} | ${cell(ev)} |`)
  }
  return lines.join('\n')
}

function readmeBlock() {
  const text = fs.readFileSync(path.join(repo, 'README.md'), 'utf8')
  const a = text.indexOf(START)
  const b = text.indexOf(END)
  if (a < 0 || b < a) throw new Error('README.md has no feature-table markers')
  return { text, a: a + START.length, b }
}

export function writeReadme(rows = loadRequirements()) {
  const { text, a, b } = readmeBlock()
  fs.writeFileSync(path.join(repo, 'README.md'), text.slice(0, a) + '\n' + renderTable(rows) + '\n' + text.slice(b))
}

/** suites npm test runs (tests/run.mjs), so a check there has passed whenever npm test passes */
function npmTestSuites() {
  const run = fs.readFileSync(path.join(repo, 'tests/run.mjs'), 'utf8')
  return new Set([...run.matchAll(/'([\w-]+\.mjs)'/g)].map((m) => 'tests/' + m[1]).concat('tests/run.mjs', 'tests/parity.mjs'))
}

/**
 * Check the data, every check reference and the README copy. passed: ids of parity rows that passed in this run
 * (null when no app ran: parity references are then only looked up in tests/parity.mjs).
 * Returns { problems, summary, lines }.
 */
export function verifyRequirements(passed = null, rows = loadRequirements()) {
  const problems = []
  const seen = new Set()
  const suites = npmTestSuites()
  const parityText = fs.readFileSync(path.join(repo, 'tests/parity.mjs'), 'utf8')
  const fileCache = new Map()
  const fileText = (f) => {
    if (!fileCache.has(f)) fileCache.set(f, fs.existsSync(path.join(repo, f)) ? fs.readFileSync(path.join(repo, f), 'utf8') : null)
    return fileCache.get(f)
  }
  const proof = { parity: 0, suite: 0, other: 0 }
  for (const r of rows) {
    const where = `row ${r.id}`
    if (!r.id || seen.has(r.id)) problems.push(`${where}: missing or repeated id`)
    seen.add(r.id)
    if (!r.area || !r.requirement || !r.evidence) problems.push(`${where}: area, requirement and evidence are required`)
    if (!PRIORITIES.includes(r.priority)) problems.push(`${where}: priority ${r.priority}`)
    if (!STATUSES.includes(r.status)) problems.push(`${where}: status ${r.status}`)
    if (r.status === 'missing' && r.priority === 'P0' && !r.route) problems.push(`${where}: a missing P0 row needs a route`)
    if (r.status === 'done' && !r.check) problems.push(`${where}: done without a check`)
    if (!r.check) continue
    if (r.check.startsWith('parity:')) {
      const id = r.check.slice(7)
      const declared = new RegExp(`await row\\(\\s*(${id}|'${id}')\\s*,`).test(parityText)
      if (!declared) problems.push(`${where}: tests/parity.mjs has no row ${id}`)
      else if (r.status === 'done' && passed && !passed.has(id)) problems.push(`${where}: parity row ${id} did not pass`)
      else if (r.status === 'done') proof.parity++
      continue
    }
    const m = /^([\w./-]+\.mjs): (.+)$/.exec(r.check)
    if (!m) {
      problems.push(`${where}: check "${r.check}" is not "parity:<id>" or "<file>: <text>"`)
      continue
    }
    const text = fileText(m[1])
    if (text === null) problems.push(`${where}: ${m[1]} does not exist`)
    else if (!text.includes(m[2])) problems.push(`${where}: ${m[1]} does not contain "${m[2]}"`)
    else if (r.status === 'done' && suites.has(m[1])) proof.suite++
    else if (r.status === 'done') proof.other++
  }
  try {
    const { text, a, b } = readmeBlock()
    if (text.slice(a, b).trim() !== renderTable(rows).trim()) problems.push('README.md table differs from tests/requirements.json (run node tests/requirements.mjs --write)')
  } catch (err) {
    problems.push(String(err.message))
  }
  const count = (pred) => rows.filter(pred).length
  const open = (p) => rows.filter((r) => r.priority === p && (r.status === 'partial' || r.status === 'missing'))
  const summary =
    `requirements: ${rows.length} rows; ${count((r) => r.status === 'done')} done (${proof.parity} by parity rows, ${proof.suite} by other npm test suites, ` +
    `${proof.other} by qa or packaged checks), ${count((r) => r.status === 'partial')} partial, ${count((r) => r.status === 'missing')} missing, ` +
    `${count((r) => r.status === 'out of scope')} out of scope; open by priority: P0 ${open('P0').length}, P1 ${open('P1').length}, P2 ${open('P2').length}`
  const lines = [summary, `requirements: P0 open: ${open('P0').map((r) => `${r.id} (${r.status})`).join(', ') || 'none'}`]
  return { problems, summary, lines }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write')) writeReadme()
  const { problems, lines } = verifyRequirements()
  for (const l of lines) console.log(l)
  for (const p of problems) console.log('REQUIREMENT FAIL', p)
  process.exit(problems.length ? 1 : 0)
}
