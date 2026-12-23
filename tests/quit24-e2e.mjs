// Quits that do not finish (BUGS.md rows 1020 and 1021). Hidden launches with temporary profiles, local pages on
// 127.0.0.1 only. Q1 to Q3 run tests/fixtures/quit24/child.mjs (one launch through tests/harness.mjs, which itself
// always ends with code 0), so the failure Q1 makes on purpose does not fail this file.
//   Q1  an app whose quit hangs (its main process blocked at before-quit by the test) fails the test file: close()
//       throws "did not quit within 15 s" and the line is listed again as the file ends
//   Q2  a normal quit passes, well within the limit
//   Q3  a slow quit the test declared (launch({ slowQuit: true }) or t.expectSlowQuit()) is stopped and passes
//   Q4  a test quit with a Stay still queued from an earlier step is called off, as a person's Stay is: the app stays
//       usable, and a quit asked for again goes ahead at once (the slow close at the end of tests/win2-e2e.mjs W4)
//   Q5  the same page with nothing queued: the test quit takes Leave and finishes in a few seconds
//   Q6  a close the test tool gives up on at once, while the app is still quitting, is no slow quit
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('quit24', 8)
const failures = []
async function part(name, fn) {
  console.log('quit24:', name)
  try {
    await fn()
    console.log('quit24: PASS', name)
  } catch (err) {
    console.log('quit24: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

/** the child's own lines, shown here reworded: the full run's log keeps the harness's slow-quit line for real ones */
const child = (mode) => {
  const r = spawnSync(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', path.join(repo, 'tests/fixtures/quit24/child.mjs'), mode], {
    encoding: 'utf8',
    timeout: 120_000,
    env: process.env
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  const shown = out
    .split('\n')
    .filter((l) => /^(child:|\[harness\])/.test(l))
    .map((l) => `   | ${l.replace(/did not quit within (\d+) s/g, 'over the $1 s quit limit')}`)
  console.log(shown.join('\n'))
  return { status: r.status, out }
}

await part('Q1 an app whose quit hangs fails the test file, and close() says so', async () => {
  const r = child('hang')
  assert.notEqual(r.status, 0, 'the test file failed')
  assert.match(r.out, /child: close threw after \d+ ms: app \(pid \d+\) did not quit within 15 s/)
  assert.match(r.out, /\[harness\] FAIL app \(pid \d+\) did not quit within 15 s/, 'listed again as the file ends')
  assert.doesNotMatch(r.out, /app crashed/, 'the harness stop is no crash')
})

await part('Q2 a normal quit passes', async () => {
  const r = child('clean')
  assert.equal(r.status, 0, r.out.slice(-800))
  const m = r.out.match(/child: closed after (\d+) ms \{"code":0,"signal":null\}/)
  assert.ok(m, 'closed cleanly')
  assert.ok(Number(m[1]) < 5000, `quit in ${m[1]} ms`)
  assert.doesNotMatch(r.out, /did not quit|FAIL/)
})

await part('Q3 a slow quit the test declared is stopped and passes', async () => {
  for (const mode of ['declared', 'declared-later']) {
    const r = child(mode)
    assert.equal(r.status, 0, `${mode}: ${r.out.slice(-800)}`)
    assert.match(r.out, /\[harness\] app \(pid \d+\) quit slowly as the test declared; stopping it/, mode)
    assert.match(r.out, /child: closed after \d+ ms \{"code":null,"signal":"SIGKILL"\}/, mode)
    assert.doesNotMatch(r.out, /did not quit|FAIL|app crashed/, mode)
  }
})

// ----------------------------------------------------------------------------------- Q4, Q5: a page asking to stay
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Hostile</title><input style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const URL_ = `http://127.0.0.1:${server.address().port}/hostile`

/** a launch with one page that asks to stay (clicked, so the engine lets it object) in front */
async function withAskingPage() {
  const t = await launch({})
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const win = s0.windows[0].id
  const id = await t.dispatch('tab.new', { url: URL_ })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Hostile' && !s.windows[0].tabs[id]?.loading, 'the page')
  await sleep(400)
  await t.app.evaluate((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 100, y: 40, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 40, button: 'left', clickCount: 1 }]), win)
  await sleep(300)
  return t
}
const quitAsks = async (t, from) => (await t.app.evaluate(() => globalThis.__swyr.leaveLog())).slice(from).filter((x) => x.asked && x.why === 'asked before the quit')

await part('Q4 a test quit with a Stay left in the queue is called off, and a quit asked for again goes ahead', async () => {
  const t = await withAskingPage()
  try {
    const n0 = (await t.app.evaluate(() => globalThis.__swyr.leaveLog())).length
    // an answer queued for an earlier step and never used: the quit's question takes it
    await t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['stay']))
    await t.app.evaluate(({ app }) => void app.quit())
    const t0 = Date.now()
    let asked = []
    while (Date.now() - t0 < 8000 && !asked.length) {
      await sleep(150)
      asked = await quitAsks(t, n0)
    }
    assert.equal(asked.length, 1, 'the quit asked the page')
    assert.equal(asked[0].leave, false, 'and took the Stay')
    await sleep(1000)
    assert.equal(t.exit, null, 'the quit was called off')
    assert.equal((await t.state()).windows.length, 1, 'the app goes on as before')
    // the person quits again: it goes ahead without asking a second time
    const c0 = Date.now()
    await t.close()
    assert.ok(Date.now() - c0 < 5000, `quit again in ${Date.now() - c0} ms`)
    assert.deepEqual(t.exit, { code: 0, signal: null })
  } finally {
    await t.close()
  }
})

await part('Q5 the same page with nothing queued: the test quit takes Leave and finishes promptly', async () => {
  const t = await withAskingPage()
  try {
    await t.app.evaluate(() => globalThis.__swyr.leaveAnswers([]))
    // every Leave question the app logs is also written to its output (a test-side wrap: the app is gone moments
    // after the quit asks, too soon to read its log through the test hook)
    const asked = []
    let out = ''
    t.app.process().stdout?.on('data', (d) => {
      const lines = (out + d).split('\n')
      out = lines.pop()
      for (const l of lines) if (l.startsWith('quit24-leave ')) asked.push(JSON.parse(l.slice(13)))
    })
    await t.app.evaluate(() => {
      const log = globalThis.__swyrLeaveTest.log
      const push = log.push.bind(log)
      log.push = (...entries) => {
        for (const e of entries) process.stdout.write(`quit24-leave ${JSON.stringify(e)}\n`)
        return push(...entries)
      }
    })
    const c0 = Date.now()
    await t.app.evaluate(({ app }) => void app.quit())
    while (Date.now() - c0 < 15000 && t.exit === null) await sleep(50)
    const ms = Date.now() - c0
    await sleep(200) // the last of its output
    assert.equal(asked.filter((x) => x.asked && x.why === 'asked before the quit').length, 1, 'the quit asked the page: ' + JSON.stringify(asked))
    assert.equal(asked.find((x) => x.why === 'asked before the quit').leave, true, 'the quit took Leave')
    assert.ok(ms < 5000, `quit in ${ms} ms`)
    assert.deepEqual(t.exit, { code: 0, signal: null })
  } finally {
    await t.close()
  }
})

await part('Q6 a close the test tool gives up on while the app is still quitting is no slow quit', async () => {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // the app quits by itself in a moment; the tool's own close fails before that
  t.app.close = () => Promise.reject(new Error('the connection is gone'))
  await t.app.evaluate(({ app }) => void setTimeout(() => app.quit(), 1500))
  await t.close()
  assert.deepEqual(t.exit, { code: 0, signal: null }, 'it quit by itself and was not stopped')
})

server.close()
if (failures.length) {
  console.log(`quit24: ${failures.length} part(s) failed: ${failures.join('; ')}`)
  process.exit(1)
}
console.log('quit24: all parts passed')
process.exit(0)
