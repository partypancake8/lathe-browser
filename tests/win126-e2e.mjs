// A second window (File > New Window), hidden launch, local pages:
//   N1  the menu, the Dock menu and a second start of the app: the first two open a window on the same space, on a page
//       of its own of the same tab; the last opens no window
//   N2  each window keeps its own selected tab and its own space
//   N3  a tab shown in both windows and sent somewhere in one: the other keeps its page, and its address field, sidebar
//       row, Copy URL and Duplicate go by that page, not by the other window's
//   N4  the same once the other window is closed, and after the window's own page moves on
// WIN126_ONLY=N1[,N2] runs only those parts (N1 opens the second window and always runs).
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('win126', 4)
const only = (process.env.WIN126_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({})
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inWin = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
const win = async (id) => (await t.state()).windows.find((w) => w.id === id)
/** the address of the page a window shows */
const page = (id) =>
  ev(({ BaseWindow }, i) => {
    const urls = BaseWindow.fromId(i).contentView.children.map((v) => v.webContents?.getURL() ?? '')
    return urls.find((u) => u.startsWith('http')) ?? ''
  }, id)
/** what a window says it shows: its address field, and its sidebar row of a tab */
const says = (id, item) =>
  ev((_e, [i, x]) => globalThis.__swyr.shellEvalIn(i, `({ field: document.querySelector('[data-testid="url-field"]')?.title ?? '', row: document.querySelector('[data-item-id="${x}"]')?.textContent ?? '' })`), [id, item])

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}
/** the window's page is this address, and the window says so */
async function shows(id, item, path, why) {
  await until(async () => (await page(id)) === at(path), `${why}: the page ${path}`)
  let seen
  await until(async () => (seen = await says(id, item)).field === at(path) && seen.row.startsWith(path.slice(1)), 'the address', 3000).catch(() => {
    throw new Error(`${why}: the page is ${at(path)}, the window says ${JSON.stringify(seen)}`)
  })
}
async function part(id, name, fn) {
  if (id !== 'N1' && only.length && !only.includes(id)) return
  console.log(`step ${id} ${name}`)
  try {
    await fn()
    console.log(`ok ${id}`)
  } catch (err) {
    failed.push(id)
    console.log(`not ok ${id} ${err.stack ?? err}`)
  }
}

try {
  const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
  const one = await inWin(A, 'tab.new', { url: at('/one') })
  const two = await inWin(A, 'tab.new', { url: at('/two') })
  await shows(A, two, '/two', 'the first window')
  let B

  await part('N1', 'the ways to open a second window', async () => {
    await ev(({ app }) => void app.emit('second-instance', {}, ['swyr'], '/'))
    await sleep(500)
    assert.equal((await t.state()).windows.length, 1, 'a second start of the app opened a window')
    await ev(({ app }) => app.dock.getMenu().items.find((i) => i.label === 'New Window').click())
    const dock = (await t.waitFor((s) => s.windows.length === 2, 'the Dock menu window')).windows.find((w) => w.id !== A)
    assert.equal(dock.activeItemId, two)
    await inWin(dock.id, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'one window')
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
    const s = await t.waitFor((x) => x.windows.length === 2, 'the menu window')
    const b = s.windows.find((w) => w.id !== A)
    B = b.id
    assert.equal(b.activeSpaceId, s.windows.find((w) => w.id === A).activeSpaceId)
    await shows(A, two, '/two', 'the first window')
    await shows(B, two, '/two', 'the second window')
  })

  await part('N2', 'each window has its own tab and space', async () => {
    await inWin(A, 'tab.activate', { id: one })
    await shows(A, one, '/one', 'the first window')
    assert.equal((await win(B)).activeItemId, two, 'the second window followed the first')
    const home = (await win(B)).activeSpaceId
    await inWin(B, 'space.new', { name: 'Other' })
    assert.notEqual((await win(B)).activeSpaceId, home)
    assert.deepEqual([(await win(A)).activeSpaceId, (await win(A)).activeItemId], [home, one], 'the first window followed the second')
    await inWin(B, 'space.switch', { id: home })
    await until(async () => (await win(B)).activeSpaceId === home, 'the space')
  })

  await part('N3', 'a tab in both windows, sent somewhere in one', async () => {
    await inWin(A, 'tab.activate', { id: one })
    await inWin(B, 'tab.activate', { id: one })
    await shows(B, one, '/one', 'the second window')
    await inWin(A, 'tab.navigate', { url: at('/fromA') })
    await shows(A, one, '/fromA', 'the window that navigated')
    await shows(B, one, '/one', 'the other window')
    assert.equal(await inWin(B, 'page.copyUrl'), at('/one'))
    assert.equal(await inWin(B, 'item.copyUrl', { id: one }), at('/one'))
    assert.equal(await inWin(A, 'page.copyUrl'), at('/fromA'))
    const copy = await inWin(B, 'tab.duplicate', { id: one })
    await until(async () => (await page(B)) === at('/one') && (await says(B, copy)).field === at('/one'), 'the duplicate on the page of the window it was made in')
    await inWin(B, 'tab.activate', { id: one })
    await inWin(B, 'tab.navigate', { url: at('/fromB') })
    await shows(B, one, '/fromB', 'the window that navigated')
    await shows(A, one, '/fromA', 'the other window')
  })

  await part('N4', 'the other window closes, and the page moves on', async () => {
    await inWin(A, 'tab.activate', { id: two })
    await inWin(B, 'tab.activate', { id: two })
    await inWin(A, 'tab.navigate', { url: at('/apart') })
    await shows(A, two, '/apart', 'the window that navigated')
    await inWin(B, 'tab.navigate', { url: at('/last') })
    await shows(B, two, '/last', 'the window that navigated')
    await inWin(B, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'one window')
    await shows(A, two, '/apart', 'the window left')
    await inWin(A, 'tab.navigate', { url: at('/on') })
    await shows(A, two, '/on', 'the window left, after its page moved on')
    assert.equal((await t.state()).items.find((i) => i.id === two).url, at('/on'))
  })
} finally {
  await t.close()
  server.close()
}
if (failed.length) {
  console.log(`win126: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('win126: all parts passed')
