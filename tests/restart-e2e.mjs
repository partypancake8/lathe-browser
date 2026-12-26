// A restart with tabs whose address turned into a download (BUGS.md rows 640 to 642). Hidden launches with a
// temporary profile and local pages only.
//   R1  the soak's state: a tab that showed a page and was then sent to a file the server hands over as a download,
//       a new tab opened straight on that file (it never shows a page), a copy of it moved into a folder, a second
//       space and a second window. Each tab keeps the page it shows (a tab that never showed one goes to the new
//       tab page), the quit finishes within 8 s, the next start comes up within 30 s without fetching the file
//       again, and the windows, spaces, folders and tabs are the same as before the quit.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('restart', 6)
const failures = []
async function part(name, fn) {
  console.log('restart:', name)
  try {
    await fn()
    console.log('restart: PASS', name)
  } catch (err) {
    console.log('restart: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

let fileHits = 0
const server = http.createServer((req, res) => {
  if (req.url === '/file.txt') {
    fileHits++
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="restart-file.txt"', 'cache-control': 'no-store' })
    return res.end('a plain text file')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9]/gi, '')}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const FILE = A('/file.txt')

const dispatchIn = (t, id, command, payload) => t.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })

/** quits the way the menu does; the time it took, or a failure after 8 s (the process is then stopped) */
async function quit(t) {
  const proc = t.app.process()
  if (proc.exitCode !== null) return 0
  const gone = new Promise((r) => proc.once('exit', r))
  const t0 = Date.now()
  await t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 10)).catch(() => undefined)
  const done = await Promise.race([gone.then(() => true), sleep(8000).then(() => false)])
  if (!done) {
    proc.kill('SIGKILL')
    await Promise.race([gone, sleep(3000)])
    throw new Error('quit did not finish within 8 s')
  }
  return Date.now() - t0
}

/** windows, spaces and the sidebar as restore must bring them back */
function shape(s) {
  const items = s.items
    .filter((i) => ['tab', 'folder'].includes(i.kind))
    .map((i) => `${i.id}|${i.kind}|${i.section}|${i.spaceId}|${i.parentId ?? ''}|${i.section === 'today' ? '' : (i.pinnedUrl ?? '')}`)
    .sort()
  return { spaces: s.spaces.map((x) => `${x.id}|${x.name}`).sort(), items, windows: s.windows.filter((w) => !w.incognito && !w.blank).length }
}

await part('R1 tabs on a download address: quick quit, quick start, no second download, same session', async () => {
  const dir = tmpDir('swyr-restart-r1-')
  let t = await launch({ userData: dir })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  let t2 = null
  try {
    let s = await t.waitFor((x) => x.windows?.length === 1, 'started')
    // made first: the setting takes only a folder that exists
    fs.mkdirSync(dir + '/downloads', { recursive: true })
    await t.dispatch('settings.set', { downloadDirectory: dir + '/downloads', askDownloadLocation: false })
    const main = s.windows[0].id
    // a tab that shows a page, then is sent to the file
    const shown = await t.dispatch('tab.new', { url: A('/shown') })
    await t.waitFor((x) => x.items.find((i) => i.id === shown)?.title === 'shown', 'the first page')
    await t.dispatch('tab.navigate', { itemId: shown, url: FILE })
    await t.waitFor(() => fileHits >= 1, 'the first download')
    // a new tab straight on the file, renamed to nothing, and a copy of it moved into a folder
    const fresh = await t.dispatch('tab.new', { url: FILE })
    await t.waitFor(() => fileHits >= 2, 'the second download')
    await t.dispatch('tab.rename', { itemId: fresh, title: '' })
    await t.dispatch('tab.duplicate', { id: fresh })
    s = await t.waitFor((x) => x.items.filter((i) => i.kind === 'tab').length === 3, 'the copy')
    const copy = s.items.find((i) => i.kind === 'tab' && i.id !== fresh && i.id !== shown)
    assert.ok(copy, 'the copy is a tab')
    const folder = await t.dispatch('folder.new', { name: 'Folder', itemIds: [copy.id] })
    assert.ok(folder, 'the folder is made')
    // a second space and a second window that shows the new tab
    await t.dispatch('space.new', { name: 'Second' })
    const second = await t.dispatch('window.new', {})
    await t.waitFor((x) => x.windows.length === 2, 'the second window')
    await dispatchIn(t, second, 'tab.activate', { id: fresh })
    await dispatchIn(t, main, 'tab.activate', { id: copy.id })
    await sleep(1500)
    s = await t.state()
    const urls = (x) => [shown, fresh, copy.id].map((id) => x.items.find((i) => i.id === id)?.url)
    const urlsBefore = urls(s)
    const before = shape(s)
    const hitsBefore = fileHits

    const ms = await quit(t)
    console.log(`restart: quit took ${ms} ms`)
    const t0 = Date.now()
    const started = launch({ userData: dir })
    const r = await Promise.race([started.then((x) => ({ x }), (e) => ({ e })), sleep(30000).then(() => ({ timeout: true }))])
    if (r.timeout) {
      // the launch gives up by itself (and stops the process) at its own limit
      await started.then((x) => x.close({ keepProfile: true }), () => undefined)
      throw new Error('the next start did not come up within 30 s')
    }
    if (r.e) throw r.e
    t2 = r.x
    const after = await t2.waitFor((x) => x.windows?.length >= 2, 'both windows back')
    console.log(`restart: the next start came up in ${Date.now() - t0} ms`)
    await sleep(1500)
    assert.deepEqual(shape(await t2.state()), before, 'the windows, spaces, folders and tabs are the same after the restart')
    assert.equal(fileHits, hitsBefore, 'the start does not fetch the file again')
    // checked after the restart, so a failure shows the stalled start first
    assert.equal(urlsBefore[0], A('/shown'), 'a tab sent to a download keeps the page it shows')
    for (const u of urlsBefore.slice(1)) assert.notEqual(u, FILE, 'a tab that never showed a page does not keep the download address')
    assert.deepEqual(urls(after), urlsBefore, 'the tabs come back on the same addresses')
  } finally {
    await (t2 ?? t).close()
  }
})

server.close()
if (failures.length) {
  console.log('restart: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('restart: all passed')
