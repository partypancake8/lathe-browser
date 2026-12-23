// Headless checks:
//   S1  a packaged app drops the test switches its own tests do not use, before any module reads one
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, tmpDir } from './harness.mjs'

const failed = []
async function part(id, name, fn) {
  console.log(`step ${id} ${name}`)
  try {
    await fn()
    console.log(`ok ${id}`)
  } catch (err) {
    failed.push(id)
    console.log(`not ok ${id} ${err.stack ?? err}`)
  }
}

await part('S1', 'a packaged app drops test switches at start', async () => {
  const dir = tmpDir('swyr-sec77-')
  const logs = path.join(dir, 'logs')
  const userData = tmpDir('swyr-sec77-data-')
  const packaged = path.join(dir, 'packaged.cjs')
  // its own data folder and no activation whatever swyr makes of the switches
  fs.writeFileSync(
    packaged,
    `const { app } = require('electron')
Object.defineProperty(app, 'isPackaged', { value: true })
app.setPath('userData', ${JSON.stringify(userData)})
app.setActivationPolicy('prohibited')
`
  )
  // a switch read while modules load (SWYR_RENDERER_LIMIT) and one read as the error log starts
  const extra = { SWYR_RENDERER_LIMIT: '7', SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: logs, SWYR_UPDATE_FEED: 'http://127.0.0.1:9/', SWYR_SITECHECK_NOTE: '1' }
  Object.assign(process.env, extra)
  let t
  try {
    t = await launch({ userData, require: [packaged] })
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const got = await t.app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      names: Object.keys(process.env).filter((k) => k.startsWith('SWYR_')).sort(),
      limit: app.commandLine.getSwitchValue('renderer-process-limit')
    }))
    assert.equal(got.packaged, true)
    assert.deepEqual(got.names, ['SWYR_TEST', 'SWYR_USER_DATA'])
    assert.equal(got.limit, '4', 'the switch was read before it was dropped')
    assert.equal(fs.existsSync(logs), false, 'the error log went to the folder the environment names')
  } finally {
    for (const k of Object.keys(extra)) delete process.env[k]
    await t?.close()
  }
})

if (failed.length) {
  console.log(`sec77: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('sec77: all passed')
