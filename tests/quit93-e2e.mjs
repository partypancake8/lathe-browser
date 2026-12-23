// Urgent quits and pages that ask to stay (BUGS.md rows 2421, 2530, 2531 and 2550). Hidden launches with temporary profiles, a local
// feed and local pages. No update is downloaded or installed: the test tells electron-updater that one is there.
//   R1  the restart goes on with a page that would answer Stay
//   R2  the same with that page's Leave question already on screen, just asked by a window close
//   R3  the same when the update is handed over long after the restart was asked for
//   R4  after an install that failed, closing the window asks the page again
//   R5  a note's last edit is saved by the restart
//   R6  the main windows open at the restart are back at the next launch, a private one is not (row 2440)
//   R7  one of two windows, closed during a restart that then failed, does not come back after an ordinary quit
//   R8  a window closed after a system shutdown was announced asks its page (row 2530)
//   R9  a window closed while a restart waits for the system's updater asks its page, and the restart then goes on
//       (row 2531)
//   R10 the Quit command after a system shutdown was announced asks the page, and a quit the system makes after that
//       Stay goes on without asking (row 2550)
//   R11 a quit the system makes while the Quit command's question is on screen goes on (row 2550)
// QUIT93_ONLY=R1[,R2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('quit93', 8)
const only = (process.env.QUIT93_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/feed/latest-mac.yml')) {
    res.writeHead(200, { 'content-type': 'text/yaml' })
    return res.end(`version: 9.9.9\nfiles:\n  - url: none-arm64.zip\n    sha512: none\n    size: 1\npath: none-arm64.zip\nsha512: none\nreleaseDate: '2026-01-01T00:00:00.000Z'\n`)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('mousedown', () => { window.clicked = true }); addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
Object.assign(process.env, { SWYR_UPDATE_FEED: `${base}/feed`, SWYR_UPDATE_NO_DOWNLOAD: '1', SWYR_UPDATE_INSTALL: '1' })

async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

async function start(userData) {
  const t = await launch(userData ? { userData } : {})
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('update.check')
  await t.waitFor((s) => s.update?.status === 'available', 'the update on offer')
  const h = {
    t,
    ev,
    /** an update is there: fetched says whether it was handed over to the system's updater too */
    ready: async (fetched) => {
      await ev(({ app }, f) => {
        const { autoUpdater } = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json')('electron-updater')
        autoUpdater.squirrelDownloadedUpdate = f
        autoUpdater.emit('update-downloaded', { version: '9.9.9' })
      }, fetched)
      await t.waitFor((s) => s.update?.status === 'ready', 'the update ready')
    },
    answers: (...a) => ev((_e, list) => globalThis.__swyr.leaveAnswers(list), a),
    asked: async () => (await ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.asked).length,
    closeWindow: () => ev(({ BaseWindow }, id) => void setTimeout(() => BaseWindow.fromId(id).close(), 0), h.window),
    /** a page the person clicked in, which asks to stay */
    draft: async () => {
      const id = await t.dispatch('tab.new', { url: `${base}/draft` })
      await t.waitFor((s) => s.windows[0].activeItemId === id && s.items.find((i) => i.id === id)?.title === 'Draft', 'the draft page')
      // a click sent before the page is drawn is lost
      await until(async () => {
        await ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]))
        await sleep(200)
        return ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript('window.clicked === true') ?? false, `${base}/draft`)
      }, 'a click in the page')
    },
    install: async () => assert.equal(await t.dispatch('update.install'), true, 'the restart did not start'),
    ended: (label) => until(() => t.exit, label, 9000)
  }
  h.window = (await t.state()).windows[0].id
  return h
}

async function part(id, name, fn) {
  if (only.length && !only.includes(id)) return
  console.log(`step ${id} ${name}`)
  try {
    await fn()
    console.log(`ok ${id}`)
  } catch (err) {
    failed.push(id)
    console.log(`not ok ${id} ${err.stack ?? err}`)
  }
}
/** a part with an app of its own, closed again whatever happened */
const appPart = (id, name, fn, userData) =>
  part(id, name, async () => {
    const h = await start(userData)
    try {
      await fn(h)
    } finally {
      if (!h.t.exit) {
        await h.answers('leave', 'leave').catch(() => undefined)
        await h.t.close()
      }
    }
  })

await appPart('R1', 'an update restart goes on with a page that would answer Stay', async (h) => {
  await h.draft()
  await h.t.dispatch('window.new', {})
  await h.t.waitFor((s) => s.windows.length === 2, 'a second window')
  await h.answers('stay')
  await h.ready(true)
  await h.install()
  await h.ended('swyr to end for the update')
})

await appPart('R2', 'an update restart goes on with a Leave question just asked by a window close', async (h) => {
  // a note tab too: its window waits for the note to be saved before it closes
  await h.t.dispatch('note.new', {})
  await h.draft()
  await h.ready(true)
  await h.answers('none')
  await h.closeWindow()
  await until(() => h.ev(() => globalThis.__swyrLeaveTest.asking()), 'the question')
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed without an answer')
  await h.install()
  await h.ended('swyr to end for the update')
})

await appPart('R3', 'an update handed over long after the restart was asked for', async (h) => {
  await h.draft()
  await h.answers('stay')
  await h.ready(false)
  await h.install()
  await sleep(10500)
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed before the update was there')
  await h.ev(({ autoUpdater }) => void setTimeout(() => autoUpdater.emit('update-downloaded'), 0))
  await h.ended('swyr to end for the update')
})

await appPart('R4', 'after an install that failed a window close asks again', async (h) => {
  await h.draft()
  await h.answers('stay')
  await h.ready(false)
  await h.install()
  await sleep(300)
  // the system's updater was about to close the windows: the restart's mark is set
  await h.ev(({ autoUpdater }) => void autoUpdater.emit('before-quit-for-update'))
  await h.ev(({ autoUpdater }) => void autoUpdater.emit('error', new Error('refused by the test')))
  const n0 = await h.asked()
  await h.closeWindow()
  await until(async () => (await h.asked()) === n0 + 1, 'the page to be asked')
  await sleep(500)
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed after Stay')
})

const notes = tmpDir('swyr-quit93-')
await appPart(
  'R5',
  "a note's last edit is saved by the restart",
  async (h) => {
    const item = await h.t.dispatch('note.new', {})
    const url = (await h.t.state()).items.find((i) => i.id === item).url
    const inNote = (code) => h.ev(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(c) ?? null, [url, code])
    await until(() => inNote('Boolean(document.querySelector(".ProseMirror"))'), 'the editor')
    await inNote('document.querySelector(".ProseMirror").focus()')
    await h.ready(true)
    // typed and restarted in one go: the page has not sent the edit yet
    await h.ev(({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
      void wc.executeJavaScript('document.execCommand("insertText", false, "last words")').then(() => globalThis.__swyr.dispatch('update.install'))
    }, url)
    await h.ended('swyr to end for the update')
    const doc = JSON.parse(fs.readFileSync(path.join(notes, 'documents', `${url.split('/').pop()}.json`), 'utf8'))
    assert.equal(doc.markdown, 'last words')
  },
  notes
)

/** what the next launch on this folder opens: each window's tab, sorted */
async function relaunched(userData, n) {
  const t = await launch({ userData })
  try {
    await t.waitFor((s) => s.windows?.length >= n, `${n} windows after the relaunch`, 10000)
    await sleep(500)
    const s = await t.state()
    assert.ok(s.windows.every((w) => !w.incognito), 'a private window came back')
    return s.windows.map((w) => s.items.find((i) => i.id === w.activeItemId)?.url).sort()
  } finally {
    await t.close()
  }
}
/** two windows, each on a page of its own; returns the second one's id */
async function twoWindows(h) {
  const open = async (windowId, name) => {
    const id = await h.ev((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url }), [windowId, `${base}/${name}`])
    await h.t.waitFor((s) => s.windows.find((w) => w.id === windowId)?.activeItemId === id, `the page ${name}`)
  }
  await h.t.dispatch('window.new', {})
  const s = await h.t.waitFor((x) => x.windows.length === 2, 'a second window')
  const second = s.windows.find((w) => w.id !== h.window).id
  await open(h.window, 'one')
  await open(second, 'two')
  return second
}

const kept = tmpDir('swyr-quit93-')
await appPart(
  'R6',
  'the windows open at the restart come back',
  async (h) => {
    await twoWindows(h)
    await h.t.dispatch('window.newIncognito', {})
    await h.t.waitFor((s) => s.windows.length === 3, 'a private window')
    await h.ready(true)
    await h.install()
    await h.ended('swyr to end for the update')
    assert.deepEqual(await relaunched(kept, 2), [`${base}/one`, `${base}/two`])
  },
  kept
)

const failedInstall = tmpDir('swyr-quit93-')
await appPart(
  'R7',
  'one of two windows closed during a restart that then failed stays closed',
  async (h) => {
    const second = await twoWindows(h)
    await h.ready(false)
    await h.install()
    await sleep(300)
    // the system's updater was about to close the windows: the restart's mark is set
    await h.ev(({ autoUpdater }) => void autoUpdater.emit('before-quit-for-update'))
    await h.ev(({ BaseWindow }, id) => void setTimeout(() => BaseWindow.fromId(id).close(), 0), second)
    await h.t.waitFor((s) => s.windows.length === 1, 'the second window closed')
    await h.ev(({ autoUpdater }) => void autoUpdater.emit('error', new Error('refused by the test')))
    await h.t.close()
    assert.deepEqual(await relaunched(failedInstall, 1), [`${base}/one`])
  },
  failedInstall
)

await appPart('R8', 'a window closed after a system shutdown was announced asks its page', async (h) => {
  await h.draft()
  await h.answers('stay')
  const n0 = await h.asked()
  // the announcement alone: no quit follows it
  await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
  await h.closeWindow()
  await until(async () => (await h.asked()) === n0 + 1, 'the page to be asked')
  await sleep(500)
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed after Stay')
})

await appPart('R9', "a window closed while a restart waits for the system's updater asks its page", async (h) => {
  await h.draft()
  await h.answers('stay', 'stay')
  await h.ready(false)
  await h.install()
  await sleep(300)
  const n0 = await h.asked()
  await h.closeWindow()
  await until(async () => (await h.asked()) === n0 + 1, 'the page to be asked')
  await sleep(500)
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed after Stay')
  // the update is handed over: a second Stay is there to be given, and the restart goes on
  await h.ev(({ autoUpdater }) => void setTimeout(() => autoUpdater.emit('update-downloaded'), 0))
  await h.ended('swyr to end for the update')
})

/** a quit the system makes: it reaches the app without the Quit command */
const systemQuit = (h) => h.ev(({ app }) => void setTimeout(() => app.quit(), 0))

await appPart('R10', 'the Quit command after a system shutdown was announced asks the page', async (h) => {
  await h.draft()
  await h.answers('stay', 'stay')
  const n0 = await h.asked()
  // the announcement alone: no quit of the system's follows it
  await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
  await h.t.dispatch('app.quit')
  await until(async () => (await h.asked()) === n0 + 1, 'the page to be asked')
  // past the 10 s in which any quit after a Stay goes ahead
  await sleep(10500)
  assert.equal(h.t.exit, null, 'swyr ended after Stay')
  assert.equal((await h.t.state()).windows.length, 1, 'the window closed after Stay')
  // the shutdown goes on after all: a second Stay is there to be given, and the quit is not held up
  await systemQuit(h)
  await h.ended('swyr to end for the shutdown')
})

await appPart('R11', "the system's quit goes on while the Quit command's question is on screen", async (h) => {
  await h.draft()
  await h.answers('none')
  await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
  await h.t.dispatch('app.quit')
  await until(() => h.ev(() => globalThis.__swyrLeaveTest.asking()), 'the question')
  await systemQuit(h)
  await h.ended('swyr to end for the shutdown')
})

server.close()
server.closeAllConnections()
if (failed.length) {
  console.log('quit93: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('quit93: all parts passed')
process.exit(0)
