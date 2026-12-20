// A tiny test file for tests/crash22-e2e.mjs: one hidden launch through the harness, ended the way argv[2] says. It
// always tries to end with exit code 0 itself, so a non-zero code can only come from the harness's crash check.
import { launch, sleep } from '../../harness.mjs'

const mode = process.argv[2]
/** the main process ends itself the way a crash does (no product code path: a test-only evaluate) */
const abortIn = (t, ms) => t.app.evaluate((_e, delay) => void setTimeout(() => process.abort(), delay), ms).catch(() => undefined)

if (mode === 'clean') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.close()
  console.log('child: closed', JSON.stringify(t.exit))
} else if (mode === 'mid') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await abortIn(t, 50)
  const t0 = Date.now()
  let msg
  try {
    // a harness call made while the app dies: it fails with the crash line, not a timeout
    for (;;) {
      await t.state()
      await sleep(100)
    }
  } catch (err) {
    msg = String(err?.message ?? err).split('\n')[0]
  }
  console.log(`child: call failed after ${Date.now() - t0} ms: ${msg}`)
  await t.close().catch((err) => console.log('child: close said:', String(err?.message ?? err).split('\n')[0]))
} else if (mode === 'quit') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // the main process crashes on the way out, as the bug 220 quit did
  await t.app.evaluate(({ app }) => app.once('will-quit', () => process.abort()))
  try {
    await t.close()
    console.log('child: close passed')
  } catch (err) {
    console.log('child: close threw:', String(err?.message ?? err).split('\n')[0])
  }
} else if (mode === 'declared-kill') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const pid = t.app.process().pid
  const gone = new Promise((r) => t.app.process().once('exit', r))
  process.kill(pid, 'SIGKILL')
  await Promise.race([gone, sleep(5000)])
  await t.close()
  console.log('child: killed', JSON.stringify(t.exit))
} else if (mode === 'declared-crash') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  t.expectExit('killed')
  const gone = new Promise((r) => t.app.process().once('exit', r))
  await abortIn(t, 50)
  await Promise.race([gone, sleep(10000)])
  await t.close()
  console.log('child: crashed on purpose', JSON.stringify(t.exit))
} else {
  console.log('child: unknown mode', mode)
}
process.exit(0)
