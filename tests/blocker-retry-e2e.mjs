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

/** hosts that got a plain http request (an https attempt at this port is no parsed request) */
const plainHosts = []
const server = http.createServer((req, res) => {
  plainHosts.push(String(req.headers.host ?? '').replace(/:\d+$/, ''))
  res.writeHead(200, { 'content-type': req.url.split('?')[0] === '/page' ? 'text/html' : 'text/plain', 'access-control-allow-origin': '*' })
  res.end(req.url.split('?')[0] === '/page' ? '<!doctype html><title>still loads</title>ok' : 'reached')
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

// every top-level navigation that started, in every webContents (an http navigation stopped before it starts never shows here)
await t.app.evaluate(({ app, webContents }) => {
  const started = (globalThis.__started = [])
  const watch = (wc) => wc.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && started.push(d.url))
  for (const wc of webContents.getAllWebContents()) watch(wc)
  app.on('web-contents-created', (_e, wc) => watch(wc))
})
const startedHttp = (host) => t.app.evaluate((_e, h) => globalThis.__started.filter((u) => u.startsWith(`http://${h}:`)), host)
const noticeFor = (u) =>
  t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().some((w) => w.getURL().startsWith('swyr://error') && w.getURL().includes('https=1') && w.getURL().includes(encodeURIComponent(u))), u)

try {
  const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const profile = s.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  // the first tab, opened while the profile's request path is still starting: the address is tried over https first
  // all the same (no plain http request), and the notice comes when it fails
  const early = `http://early.example.com:${server.address().port}/page`
  await t.dispatch('tab.new', { url: early })
  await until(() => noticeFor(early), 'the notice for an address opened before the request path was ready', 20000)
  assert.ok(!plainHosts.includes('early.example.com'), 'no plain http request for an address opened at startup: ' + JSON.stringify(plainHosts))
  assert.deepEqual(await startedHttp('early.example.com'), [], 'no http navigation started')
  console.log('ok an address opened before the request path is ready is tried over https first')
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
  assert.ok(!plainHosts.includes('nossl.example.com'), 'an address opened by swyr makes no plain http request: ' + JSON.stringify(plainHosts))
  assert.deepEqual(await startedHttp('nossl.example.com'), [], 'an address opened by swyr starts no http navigation')
  // a page's own navigation to http (a link, location.href) is stopped before it starts, not replaced after
  const linked = `http://linked.example.com:${server.address().port}/page`
  await t.dispatch('tab.new', { url: at('/page?from') })
  await t.waitFor((s) => s.items.some((i) => i.url === at('/page?from') && i.title === 'still loads'), 'the page to follow a link from')
  await t.app.evaluate(({ webContents }, [u, to]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(`location.href = ${JSON.stringify(to)}; 1`), [at('/page?from'), linked])
  await until(() => noticeFor(linked), 'the notice for a link followed while the blocker is off')
  assert.ok(!plainHosts.includes('linked.example.com'), 'a followed link makes no plain http request: ' + JSON.stringify(plainHosts))
  // (the navigation itself is reported as started before will-navigate; what matters is that it is stopped there,
  // before its request, rather than replaced once under way)
  const linkLog = (await t.dispatch('httpsFirst.testLog')).filter((e) => e.url.startsWith(linked) && e.event === 'upgrade')
  assert.deepEqual(linkLog.map((e) => e.detail), ['before-request'], 'the link was stopped before its request, not replaced: ' + JSON.stringify(linkLog))
  console.log('ok HTTPS-first still upgrades while the blocker is off, before any http request')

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
