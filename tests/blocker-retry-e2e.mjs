// The built-in request blocker failed to start (SWYR_TEST_REQUESTS_FAIL=once: its first load in a session fails
// without a word, as a broken install would): the platform state names the profile, the shell's toolbar shows
// "Blocker off: failed to start" with Retry, Site Settings says so too, and Retry starts it, after which ads are
// blocked again and the sign goes away. No popup or window.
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

const listDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-blocker-retry-'))
const filters = path.join(listDir, 'filters.txt')
fs.writeFileSync(filters, '/swyr-ad-banner.js\n')
process.env.SWYR_ADBLOCK_FILTERS = filters
process.env.SWYR_TEST_REQUESTS_FAIL = 'once'
// HTTPS-first still works in a profile whose blocker failed: a public-looking name on this server, whose https port
// is the http one (so the secure connection fails), gets the "no secure connection" page
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${server.address().port}:${server.address().port}`

const t = await launch()
const shellEval = (js) =>
  t.app.evaluate(({ webContents }, code) => {
    const shell = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell/'))
    return shell ? shell.executeJavaScript(code, true) : null
  }, js)
const chip = () => shellEval(`(() => { const e = document.querySelector('[data-testid=blocker-failed]'); return e ? { state: e.dataset.state, text: e.textContent } : null })()`)
const adFetch = () =>
  t.app.evaluate(
    async ({ webContents }, [u, x]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(`fetch(${JSON.stringify(x)}).then((r) => r.text(), () => 'blocked')`),
    [at('/page'), at('/swyr-ad-banner.js')]
  )
async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(200)
  }
  throw new Error('timeout waiting for ' + label)
}

try {
  const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const profile = s.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  await t.dispatch('tab.new', { url: at('/page') })
  await until(() => t.app.evaluate(() => typeof globalThis.__swyrRequestState === 'function'), 'request state hook')
  const state = await t.app.evaluate(({ session }, part) => globalThis.__swyrRequestState(session.fromPartition(part)), partition)
  assert.equal(state, 'failed')

  // the state reaches the renderers: platform state, the toolbar chip and Site Settings
  const plat = await t.dispatch('platform.state')
  assert.deepEqual(plat.requestBlocking, { [profile.id]: 'failed' }, 'platform state names the profile: ' + JSON.stringify(plat.requestBlocking))
  const c = await until(chip, 'the toolbar sign')
  assert.equal(c.state, 'failed')
  assert.match(c.text, /Blocker off: failed to start/)
  assert.match(c.text, /Retry/)
  await t.waitFor((s) => s.items.some((i) => i.url === at('/page') && i.title === 'still loads'), 'tab loaded')
  const info = await t.dispatch('siteSettings.info')
  assert.equal(info.requestBlocking, 'failed', 'Site Settings shows it too')
  assert.equal(await adFetch(), 'reached', 'no network blocking while it is off')
  const windows = await t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)
  assert.equal(windows, 1, 'no popup or extra window')
  console.log('ok failed state reaches the toolbar and Site Settings')
  const insecure = `http://nossl.example.com:${server.address().port}/page`
  await t.dispatch('tab.new', { url: insecure })
  await until(
    () => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().some((w) => w.getURL().startsWith('swyr://error') && w.getURL().includes('https=1') && w.getURL().includes(encodeURIComponent(u))), insecure),
    'the no secure connection page in a profile without its blocker'
  )
  console.log('ok HTTPS-first still upgrades while the blocker is off')

  // Retry from the toolbar starts the blocker again
  await shellEval(`document.querySelector('[data-testid=blocker-retry]').click()`)
  await until(async () => (await t.app.evaluate(({ session }, part) => globalThis.__swyrRequestState(session.fromPartition(part)), partition)) === 'ready', 'the blocker ready after Retry')
  await until(async () => Object.keys((await t.dispatch('platform.state')).requestBlocking ?? {}).length === 0, 'platform state clear')
  await until(async () => (await chip()) === null, 'the toolbar sign gone')
  assert.equal(await adFetch(), 'blocked', 'network blocking works after Retry')
  assert.equal((await t.dispatch('siteSettings.info')).requestBlocking, undefined)
  console.log('ok Retry starts the blocker, ads are blocked, the sign goes away')
  console.log('blocker-retry: passed')
} finally {
  await t.close()
  server.close()
}
