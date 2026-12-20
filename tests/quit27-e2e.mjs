// Quits that only ended through the quit watchdog (BUGS.md rows 1080 and 1081). Hidden launches with temporary profiles,
// no pages from the network.
//   Q1  a window that refuses its close at the quit (a close listener that calls preventDefault, as a vetoed close
//       does): the quit closes every window itself and ends within 1.5 s through the normal path, never the watchdog
//       4 s after it began; both windows come back at the next launch
//   Q2  the same with the only window refusing
//   Q3  a quit nothing refuses stays prompt and never says a window refused
// Each quit is timed from app.quit() to the end of the process; the app's own output is read for the watchdog's line
// ("quit did not finish in time") and the refusal line.
import assert from 'node:assert/strict'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('quit27', 4)
const failures = []
async function part(name, fn) {
  console.log('quit27:', name)
  try {
    await fn()
    console.log('quit27: PASS', name)
  } catch (err) {
    console.log('quit27: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

/** everything the app writes from now on */
function output(t) {
  const lines = []
  const take = (d) => lines.push(...String(d).split('\n'))
  t.app.process().stdout?.on('data', take)
  t.app.process().stderr?.on('data', take)
  return lines
}

/** app.quit() in the app, then the time until its process ended (ms), at most 10 s */
async function timedQuit(t) {
  const c0 = Date.now()
  await t.app.evaluate(({ app }) => void setTimeout(() => app.quit(), 0))
  while (Date.now() - c0 < 10000 && t.exit === null) await sleep(20)
  return Date.now() - c0
}

/** a window that refuses to close: its close is cancelled, the way a vetoed close is */
const refuseClose = (t, id) => t.app.evaluate(({ BaseWindow }, wid) => void BaseWindow.fromId(wid).on('close', (e) => e.preventDefault()), id)

const WATCHDOG_LINE = /quit did not finish in time/
const REFUSED_LINE = /a window refused to close at the quit/

await part('Q1 a window that refuses its close at the quit: the quit ends at once through the normal path', async () => {
  const dir = tmpDir('swyr-quit27-q1-')
  let t = await launch({ userData: dir })
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const second = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.length === 2 && s.windows.some((w) => w.id === second), 'two windows')
    await refuseClose(t, second)
    const out = output(t)
    const ms = await timedQuit(t)
    await sleep(100)
    assert.deepEqual(t.exit, { code: 0, signal: null }, 'the app ended by itself')
    assert.ok(!out.some((l) => WATCHDOG_LINE.test(l)), `the watchdog ended the quit after ${ms} ms`)
    assert.ok(ms < 1500, `the quit took ${ms} ms`)
    assert.ok(out.some((l) => REFUSED_LINE.test(l)), 'the refusal was noticed')
    await t.close({ keepProfile: true })
    // the windows open at the quit come back: the session was saved as at any quit
    t = await launch({ userData: dir })
    const s1 = await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
    await sleep(500)
    const s2 = await t.state()
    assert.equal(s2.windows.length, 2, `windows after the relaunch: ${s2.windows.length} (before: ${s0.windows.length + 1}, first seen ${s1.windows.length})`)
  } finally {
    await t.close()
  }
})

await part('Q2 the only window refusing its close: the quit still ends at once', async () => {
  const t = await launch({})
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    await refuseClose(t, s0.windows[0].id)
    const out = output(t)
    const ms = await timedQuit(t)
    await sleep(100)
    assert.deepEqual(t.exit, { code: 0, signal: null }, 'the app ended by itself')
    assert.ok(!out.some((l) => WATCHDOG_LINE.test(l)), `the watchdog ended the quit after ${ms} ms`)
    assert.ok(ms < 1500, `the quit took ${ms} ms`)
  } finally {
    await t.close()
  }
})

await part('Q3 a quit nothing refuses stays prompt and says nothing about a refusal', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('window.new', {})
    await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => s.windows.length === 3, 'three windows')
    const out = output(t)
    const ms = await timedQuit(t)
    await sleep(100)
    assert.deepEqual(t.exit, { code: 0, signal: null })
    assert.ok(ms < 1500, `the quit took ${ms} ms`)
    assert.ok(!out.some((l) => WATCHDOG_LINE.test(l) || REFUSED_LINE.test(l)), out.filter((l) => l.trim()).slice(-6).join(' / '))
  } finally {
    await t.close()
  }
})

if (failures.length) {
  console.log(`quit27: ${failures.length} part(s) failed: ${failures.join('; ')}`)
  process.exit(1)
}
console.log('quit27: all parts passed')
process.exit(0)
