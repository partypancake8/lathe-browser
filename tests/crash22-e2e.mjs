// The harness sees crashes of the app's main process (BUGS.md row 980). A crash at quit used to pass every test: the
// app still "closed" and macOS wrote no crash report. Hidden launches with temporary profiles, no network; each case
// runs tests/fixtures/crash22/child.mjs (one launch through tests/harness.mjs, which itself always ends with code 0).
//   H1  the harness names a crash from how the process ended (signal, non-zero code) and nothing else
//   H2  a main process that crashes during a test fails that test file, and a harness call waiting on it fails with
//       the crash line at once instead of a timeout
//   H3  a main process that crashes while it quits fails the test file, and close() says so
//   H4  a clean quit passes
//   H5  an app the test ends itself (a kill it sends, or a crash it declares with expectExit) is no failure
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { crashOf, repo } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('crash22', 8)
const failures = []
async function part(name, fn) {
  console.log('crash22:', name)
  try {
    await fn()
    console.log('crash22: PASS', name)
  } catch (err) {
    console.log('crash22: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const child = (mode) => {
  const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(repo, 'tests/fixtures/crash22/child.mjs'), mode], {
    encoding: 'utf8',
    timeout: 120_000,
    env: process.env
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  console.log(out.split('\n').filter((l) => /^(child:|\[harness\])/.test(l)).map((l) => `   | ${l}`).join('\n'))
  return { status: r.status, out }
}

await part('H1 a crash is named from how the main process ended', async () => {
  assert.equal(crashOf({ code: null, signal: 'SIGTRAP' }), 'signal SIGTRAP')
  assert.equal(crashOf({ code: null, signal: 'SIGSEGV' }), 'signal SIGSEGV')
  assert.equal(crashOf({ code: 1, signal: null }), 'exit code 1')
  assert.equal(crashOf({ code: 0, signal: null }), null, 'a clean quit')
  assert.equal(crashOf({ code: null, signal: 'SIGKILL' }, { sent: ['SIGKILL'] }), null, 'a kill the test sent')
  assert.equal(crashOf({ code: null, signal: 'SIGSEGV' }, { sent: ['SIGTERM'] }), 'signal SIGSEGV', 'a crash after another signal the test sent')
  assert.equal(crashOf({ code: null, signal: 'SIGABRT' }, { expected: true }), null, 'an end the test declared')
  assert.equal(crashOf(null), null, 'still running')
})

await part('H2 a main process that crashes during a test fails it, and a waiting call fails with the crash line', async () => {
  const r = child('mid')
  assert.notEqual(r.status, 0, 'the test file failed')
  assert.match(r.out, /\[harness\] app crashed \(pid \d+\): signal SIGABRT/)
  const m = r.out.match(/child: call failed after (\d+) ms: (.*)/)
  assert.ok(m, 'the call failed')
  assert.match(m[2], /^app crashed \(pid \d+\): signal SIGABRT/, 'with the crash line')
  assert.ok(Number(m[1]) < 8000, `at once, not at a timeout (${m[1]} ms)`)
  assert.match(r.out, /\[harness\] FAIL app crashed/, 'listed again as the file ends')
})

await part('H3 a main process that crashes while it quits fails the test file, and close() says so', async () => {
  const r = child('quit')
  assert.notEqual(r.status, 0, 'the test file failed')
  assert.match(r.out, /child: close threw: app crashed \(pid \d+\): signal SIGABRT/)
})

await part('H4 a clean quit passes', async () => {
  const r = child('clean')
  assert.equal(r.status, 0, r.out.slice(-800))
  assert.match(r.out, /child: closed \{"code":0,"signal":null\}/)
  assert.doesNotMatch(r.out, /app crashed/)
})

await part('H5 an app the test ends itself is no failure', async () => {
  const k = child('declared-kill')
  assert.equal(k.status, 0, k.out.slice(-800))
  assert.match(k.out, /child: killed \{"code":null,"signal":"SIGKILL"\}/)
  assert.doesNotMatch(k.out, /app crashed/)
  const c = child('declared-crash')
  assert.equal(c.status, 0, c.out.slice(-800))
  assert.match(c.out, /child: crashed on purpose \{"code":null,"signal":"SIGABRT"\}/)
  assert.doesNotMatch(c.out, /app crashed/)
})

if (failures.length) {
  console.log(`crash22: ${failures.length} part(s) failed: ${failures.join('; ')}`)
  process.exit(1)
}
console.log('crash22: all parts passed')
process.exit(0)
