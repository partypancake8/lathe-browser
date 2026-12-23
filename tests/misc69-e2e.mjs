// Tabs that open directly on their address, headless, with a local server and a fixture extension.
//   W1 chrome.windows.create shows an extension's own page in the new window, and nothing is searched for (bug 2201)
//   W2 chrome.tabs.create and chrome.windows.create do not search for a blob: address of the extension
//   N1 the network sign-in tab starts on the sign-in page, with no blank page before it
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('misc69-e2e', 5)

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

/** every address asked of the server, which stands in for the search engine and for a network's check and sign-in pages */
const seen = []
const server = http.createServer((req, res) => {
  seen.push(req.url)
  if (req.url === '/probe') {
    res.writeHead(302, { location: '/login' })
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>${req.url.split('?')[0]}</title>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`
const searches = () => seen.filter((u) => u.startsWith('/search'))

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { searchEngine: at('/search?q=%s') })
  assert.equal((await t.state()).settings.searchEngine, at('/search?q=%s'))
  const { id } = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-runtime') })
  assert.match(id ?? '', /^[a-p]{32}$/)
  const profile = s0.profiles.find((p) => !p.incognito)
  // a hidden page of the extension, to call its API from
  await t.app.evaluate(
    async ({ session, BrowserWindow }, [p, e]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      globalThis.__driver = w
      await w.loadURL(`chrome-extension://${e}/page.html`)
    },
    [profile.partition || `persist:profile-${profile.id}`, id]
  )
  const inExtension = (js) => t.app.evaluate((_e, code) => globalThis.__driver.webContents.executeJavaScript(code, true), js)
  /** the new window's tab in front, once loaded */
  const newWindow = async (before) => {
    const known = before.windows.map((w) => w.id)
    const s = await t.waitFor((x) => x.windows.some((w) => !known.includes(w.id) && w.tabs[w.activeItemId]?.loading === false), 'the new window loaded', 10000)
    const w = s.windows.find((x) => !known.includes(x.id))
    return { windows: s.windows.length, item: s.items.find((i) => i.id === w.activeItemId) }
  }

  for (const [name, asked] of [
    ['an address', `chrome-extension://${id}/options.html`],
    ['a path', 'options.html'],
    ['a list', [`chrome-extension://${id}/options.html`]]
  ]) {
    await check(`W1 chrome.windows.create shows the extension's page (${name})`, async () => {
      const before = await t.state()
      const url = `chrome-extension://${id}/options.html`
      seen.length = 0
      await inExtension(`chrome.windows.create({ url: ${JSON.stringify(asked)} }).then((w) => w.id)`)
      const made = await newWindow(before)
      await sleep(300)
      assert.deepEqual(searches(), [], 'nothing is searched for')
      assert.equal(made.windows, before.windows.length + 1)
      assert.equal(made.item.url, url)
      assert.ok(!before.items.some((i) => i.id === made.item.id), 'in a tab of its own')
      assert.equal(made.item.title, 'options', 'the page is shown')
    })
  }

  for (const how of ['tabs', 'windows']) {
    await check(`W2 chrome.${how}.create does not search for a blob: address`, async () => {
      const blob = await inExtension(`URL.createObjectURL(new Blob(['<title>made</title>text'], { type: 'text/html' }))`)
      assert.match(blob, new RegExp(`^blob:chrome-extension://${id}/`))
      seen.length = 0
      await inExtension(`chrome.${how}.create({ url: ${JSON.stringify(blob)} }).then((x) => x.id)`)
      const s = await t.waitFor((x) => x.windows.some((w) => x.items.some((i) => (i.url === blob || i.url.includes('/search')) && w.tabs[i.id]?.loading === false)), 'the tab loaded', 10000)
      await sleep(300)
      assert.deepEqual(searches(), [], 'nothing is searched for')
      assert.equal(s.items.find((i) => i.url === blob)?.title, 'made', 'the page is shown')
    })
  }

  await check('N1 the network sign-in tab starts on the sign-in page', async () => {
    assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: at('/probe') }), 'portal')
    const tab = await t.dispatch('network.captiveSignIn')
    const s = await t.waitFor((x) => x.windows.some((w) => w.tabs[tab]?.loading === false && x.items.some((i) => i.id === tab && i.title === '/login')), 'the sign-in page', 10000)
    assert.equal(s.items.find((i) => i.id === tab).url, at('/login'))
    const entries = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).navigationHistory.getAllEntries().map((e) => e.url), at('/login'))
    assert.deepEqual(entries, [at('/login')], 'the page is the first in the tab')
  })
  await check('no page crashed', () => assert.deepEqual(t.pageCrashes(), []))
} finally {
  await t.close()
  server.close()
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('misc69-e2e: all passed')
