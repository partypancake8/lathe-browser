// A tiny test file for tests/quit24-e2e.mjs: one hidden launch through the harness, closed the way argv[2] says. It
// always tries to end with exit code 0 itself, so a non-zero code can only come from the harness's own checks.
import { launch } from '../../harness.mjs'

const mode = process.argv[2]
/**
 * the app's main process blocks for good as its quit starts (no product code path: a test-only evaluate). The wait
 * holds the whole main thread, so nothing the app has (its quit watchdog included) can end it: only the harness's stop.
 */
const hangAtQuit = (t) =>
  t.app.evaluate(({ app }) => {
    app.on('before-quit', () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    })
  })

async function closeAndSay(t) {
  const t0 = Date.now()
  try {
    await t.close()
    console.log(`child: closed after ${Date.now() - t0} ms`, JSON.stringify(t.exit))
  } catch (err) {
    console.log(`child: close threw after ${Date.now() - t0} ms: ${String(err?.message ?? err).split('\n')[0]}`)
  }
}

if (mode === 'clean') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await closeAndSay(t)
} else if (mode === 'hang') {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await hangAtQuit(t)
  await closeAndSay(t)
} else if (mode === 'declared') {
  // declared at launch
  const t = await launch({ slowQuit: true })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await hangAtQuit(t)
  await closeAndSay(t)
} else if (mode === 'declared-later') {
  // declared once the test makes the quit hang
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await hangAtQuit(t)
  t.expectSlowQuit()
  await closeAndSay(t)
} else {
  console.log('child: unknown mode', mode)
}
process.exit(0)
