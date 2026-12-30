// The window an extension's question about an optional permission is shown in: the one used last of those that show the
// extension's own profile. One hidden launch, a local server and a made-up extension whose service worker asks after a
// click on its toolbar button.
//   A1  with a private window in front
//   A2  with another profile's window in front
//   A3  with no window of its profile open, and another profile's in front, the request is refused
//   A4  with a window of its own profile in front, in that one
//   A5  the same as A3 with a private window in front; and no question of this file was up in the private window or in
//       the other profile's
//   A6  the window opened first has no tab, and the one used last has
//   A7  the one used last is minimized: in the one used last before it
// No window has the real focus here: the one in front is set by its focus event, and A7 stands in for a minimized one.
// EXTPROMPT215_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('extprompt215', 4)

const only = (process.env.EXTPROMPT215_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('extprompt215: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('extprompt215: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 30).join('\n   '))
  }
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout waiting for ' + label)
    await sleep(100)
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>page ${pathname}</title><body>page ${pathname}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`

const work = tmpDir('swyr-extprompt215-')
const ext = path.join(work, 'ext')
fs.mkdirSync(ext)
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'extprompt215', version: '1.0', optional_permissions: ['contextMenus'], action: {}, background: { service_worker: 'bg.js' } }))
fs.writeFileSync(path.join(ext, 'driver.html'), '<!doctype html><title>driver</title>')
fs.writeFileSync(
  path.join(ext, 'bg.js'),
  `chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m === 'hello') return void reply({ ok: true })
  chrome.permissions.request({ permissions: ['contextMenus'] }).then((ok) => reply({ ok }), (e) => reply({ err: String(e?.message ?? e) }))
  return true
})
`
)

// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host
const names = path.join(work, 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\n`)
delete process.env.SWYR_TEST_HOST_RULES
const t = await launch({ require: [names] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inWindow = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
/** the window counts as the one in use, by its focus event alone */
const use = (id) => ev(({ BaseWindow }, i) => void BaseWindow.fromId(i).emit('focus'), id)
const tabAt = (url) => until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading())?.id, url), url)
async function openTab(w, url) {
  await inWindow(w, 'tab.new', { url })
  return tabAt(url)
}
const windowOf = async (id) => (await t.state()).windows.find((w) => w.id === id)
/** the windows on screen or with the focus: none in this file */
const seen = () => ev(({ BaseWindow }) => BaseWindow.getAllWindows().filter((w) => w.isVisible() || w.isFocused()).length)

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'the window')
  // (words are searched for on this machine)
  await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s`, spacesEnabled: true })
  assert.equal((await t.state()).settings.searchEngine, `${web}/search?q=%s`)
  const profile = s0.profiles.find((p) => !p.incognito)
  const first = s0.windows[0].id
  const home = s0.windows[0].activeSpaceId
  await openTab(first, `${web}/first`)
  const { id: extId } = await t.dispatch('extensions.loadUnpacked', { path: ext })
  assert.match(extId, /^[a-p]{32}$/)
  // a hidden page of the extension, which passes what it is told on to the worker
  await ev(
    async ({ session, BrowserWindow }, [p, i]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/driver.html`)
      globalThis.__driver = w
    },
    [profile.partition || `persist:profile-${profile.id}`, extId]
  )
  const tell = (m) => ev((_e, x) => globalThis.__driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(x)})`), m)
  await until(() => tell('hello').then((r) => r?.ok === true, () => false), 'the worker')

  const second = await t.dispatch('window.new', {})
  await openTab(second, `${web}/second`)
  const otherProfile = await t.dispatch('profile.new', { name: 'Other' })
  const other = await t.dispatch('window.new', {})
  await inWindow(other, 'profile.switch', { id: otherProfile })
  await openTab(other, `${web}/other`)
  const priv = await t.dispatch('window.newIncognito', { url: `${web}/priv` })
  await tabAt(`${web}/priv`)

  /** the windows a question of this file was up in */
  const askedIn = new Set()
  const questions = async () => (await t.state()).windows.filter((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === extId)
  /**
   * a click on the extension's button in a window, then `front` is used, and the worker asks: the windows with the question,
   * and what the worker is told once it is answered with No
   */
  async function ask(click, front, between = async () => undefined) {
    await inWindow(click, 'extensions.openPopup', { id: extId })
    await between()
    for (const w of front) await use(w)
    let told = null
    const asked = tell('ask').then((r) => (told = r), (e) => (told = { lost: String(e) }))
    await until(async () => told || (await questions()).length, 'the question or a refusal')
    await sleep(400)
    const up = await questions()
    for (const w of up) askedIn.add(w.id)
    for (const w of up) await inWindow(w.id, 'permission.respond', { allow: false, promptId: w.overlay.promptId })
    await asked
    return { in: up.map((w) => w.id), told }
  }
  const REFUSED = { in: [], told: { err: 'Could not find an active window.' } }
  const inOne = (id) => ({ in: [id], told: { ok: false } })
  /** both windows of the extension's profile show the other one meanwhile */
  async function withNoneOfItsOwn(front) {
    try {
      return await ask(second, [front], async () => {
        for (const w of [first, second]) await inWindow(w, 'profile.switch', { id: otherProfile })
      })
    } finally {
      for (const w of [first, second]) await inWindow(w, 'space.switch', { id: home })
    }
  }

  for (const [id, what, front] of [['A1', 'a private window', priv], ['A2', "another profile's window", other]]) {
    await part(id, `${what} in front: the question is in the window used last`, async () => {
      const got = []
      for (const last of [second, first]) got.push(await ask(last, [last, front]))
      assert.deepEqual(got, [inOne(second), inOne(first)])
      assert.equal(await seen(), 0)
    })
  }
  await part('A3', 'no window the extension can see', async () => assert.deepEqual(await withNoneOfItsOwn(other), REFUSED))
  await part('A4', "a window of the extension's own profile in front", async () => {
    const got = []
    for (const w of [first, second]) got.push(await ask(w, [w]))
    assert.deepEqual(got, [inOne(first), inOne(second)])
  })
  await part('A5', 'not in the private window', async () => {
    assert.deepEqual(await withNoneOfItsOwn(priv), REFUSED)
    assert.deepEqual([priv, other].filter((w) => askedIn.has(w)), [])
  })
  await part('A6', 'the window opened first has no tab', async () => {
    const mine = (await t.state()).items.filter((i) => i.url === `${web}/first`).map((i) => i.id)
    for (const id of mine) await inWindow(first, 'tab.close', { id })
    await until(async () => (await windowOf(first)).activeItemId === null, 'the window with no tab')
    try {
      assert.deepEqual(await ask(second, [second, priv]), inOne(second))
    } finally {
      await openTab(first, `${web}/first`)
    }
  })
  await part('A7', 'the window used last is minimized', async () => {
    const third = await t.dispatch('window.new', {})
    await openTab(third, `${web}/third`)
    await ev(({ BaseWindow }, i) => void (BaseWindow.fromId(i).isMinimized = () => true), third)
    try {
      assert.deepEqual(await ask(second, [second, third, priv]), inOne(second))
    } finally {
      await inWindow(third, 'window.close')
      await until(async () => !(await windowOf(third)), 'the third window closed')
    }
  })
} catch (err) {
  failed.push('set-up')
  console.log('extprompt215: FAIL the set-up\n  ', String(err?.stack || err))
} finally {
  await t.close()
  server.close()
}
if (failed.length) {
  console.log('extprompt215: failed', failed.join(', '))
  process.exitCode = 1
} else console.log('extprompt215: all passed')
