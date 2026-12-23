// Crashes of a page's process that send no event, headless (bug 2200).
//   D1 a test run whose page crashes fails, though the run itself passed
//   D2 a page the test crashes on purpose fails nothing
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { launch } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

// ----- a small test run of its own, for D1 and D2: it ends without an error of its own
const mode = process.env.SWYR_CRASH66_RUN
if (mode) {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.app.evaluate(async ({ BrowserWindow }, how) => {
    const w = new BrowserWindow({ show: false })
    await w.loadURL('about:blank')
    const gone = new Promise((r) => w.webContents.once('render-process-gone', r))
    if (how === 'crash') w.webContents.loadURL('chrome://crash').catch(() => undefined)
    else w.webContents.forcefullyCrashRenderer()
    await gone
  }, mode)
  await t.close()
  console.log('run ended')
  process.exit(0)
}

watchdog('crash66-e2e', 5)

const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}
const run = (how) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, SWYR_CRASH66_RUN: how }, encoding: 'utf8', timeout: 90000 })
  return { status: r.status, out: r.stdout + r.stderr }
}

await check('D1 a page crash fails the test run', () => {
  const r = run('crash')
  assert.match(r.out, /run ended/, r.out.replace(/\s+/g, ' '))
  assert.match(r.out, /\[harness\] FAIL a page's process crashed/, r.out.replace(/\s+/g, ' '))
  assert.equal(r.status, 1)
})
await check('D2 a page crashed on purpose fails nothing', () => {
  const r = run('asked')
  assert.match(r.out, /run ended/, r.out.replace(/\s+/g, ' '))
  assert.equal(r.status, 0, r.out.replace(/\s+/g, ' '))
})

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('crash66-e2e: all passed')
