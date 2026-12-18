// swyr's built-in request extension does not start (SWYR_TEST_REQUESTS_FAIL makes its load fail without a word, as
// a broken install would): the profile session's waiters still go on after the bounded wait, a warning is logged
// once, tabs still load, and the session gets no session.webRequest hook back (so no network blocking there).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': req.url === '/page' ? 'text/html' : 'text/plain', 'access-control-allow-origin': '*' })
  res.end(req.url === '/page' ? '<!doctype html><title>still loads</title>ok' : 'reached')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-requests-fail-'))
const filters = path.join(listDir, 'filters.txt')
fs.writeFileSync(filters, '/swyr-ad-banner.js\n')
process.env.SWYR_ADBLOCK_FILTERS = filters
process.env.SWYR_TEST_REQUESTS_FAIL = '1'

const t = await launch()
let log = ''
t.app.process().stdout?.on('data', (d) => (log += d))
t.app.process().stderr?.on('data', (d) => (log += d))
try {
  const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const profile = s.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  // the profile session is made with its first tab
  const t0 = Date.now()
  await t.dispatch('tab.new', { url: at('/page') })
  const hook = async () => t.app.evaluate(() => typeof globalThis.__swyrRequestState === 'function')
  for (let i = 0; i < 100 && !(await hook()); i++) await sleep(100)
  const state = await t.app.evaluate(({ session }, part) => globalThis.__swyrRequestState(session.fromPartition(part)), partition)
  const waited = Date.now() - t0
  console.log('state', state, 'after', waited, 'ms')
  assert.equal(state, 'failed', 'the waiters resolve with the failed state')
  assert.ok(waited < 12000, 'bounded wait: ' + waited)
  await sleep(300)
  const warnings = log.split('\n').filter((l) => l.includes('request extension did not start'))
  assert.equal(warnings.length, 1, 'one warning: ' + JSON.stringify(warnings))
  console.log('ok bounded wait resolves the waiters as failed and warns once')

  // no built-in background page, and no session.webRequest hook came back: swyr's list does not block there
  const bg = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => w.getType() === 'backgroundPage').length)
  assert.equal(bg, 0)
  await t.waitFor((s) => s.items.some((i) => i.url === at('/page') && i.title === 'still loads'), 'a tab still loads')
  const ad = await t.app.evaluate(
    async ({ webContents }, [u, x]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(`fetch(${JSON.stringify(x)}).then((r) => r.text(), () => 'blocked')`),
    [at('/page'), at('/swyr-ad-banner.js')]
  )
  assert.equal(ad, 'reached', 'no session hook was added back')
  console.log('ok tabs load, no session.webRequest hook is added back (network blocking off for that profile)')

  // the failure is shown (platform state for the toolbar sign); a Retry that fails again comes back as failed
  assert.deepEqual((await t.dispatch('platform.state')).requestBlocking, { [profile.id]: 'failed' })
  assert.equal(await t.dispatch('adblock.retry'), true)
  assert.deepEqual((await t.dispatch('platform.state')).requestBlocking, { [profile.id]: 'retrying' })
  const r0 = Date.now()
  while (Date.now() - r0 < 12000 && (await t.dispatch('platform.state')).requestBlocking?.[profile.id] !== 'failed') await sleep(200)
  assert.deepEqual((await t.dispatch('platform.state')).requestBlocking, { [profile.id]: 'failed' }, 'a failed retry is failed again')
  assert.equal(await t.app.evaluate(({ session }, part) => globalThis.__swyrRequestState(session.fromPartition(part)), partition), 'failed')
  console.log('ok the failed state is shown, and a retry that fails again is failed again')
  console.log('requests-fail: passed')
} finally {
  await t.close()
  server.close()
}
