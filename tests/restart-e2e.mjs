// A restart with tabs whose address turned into a download (BUGS.md rows 640 to 642). Hidden launches with a
// temporary profile and local pages only.
//   R1  the soak's state: a tab that showed a page and was then sent to a file the server hands over as a download,
//       a new tab opened straight on that file (it never shows a page), a copy of it moved into a folder, a second
//       space and a second window. Each tab keeps the page it shows (a tab that never showed one goes to the new
//       tab page), the quit finishes within 8 s, the next start comes up within 30 s without fetching the file
//       again, and the windows, spaces, folders and tabs are the same as before the quit.
//   R2  the app ends without a quit (a crash, a force quit): the tab the person was on comes back, and selecting tabs
//       quickly does not write the state each time; R2b the same for the space, R2c for the focused pane of a split (that
//       one passed before too)
//   R3  a window in full screen comes back in full screen, with the size it has outside it; one in full screen for a page
//       only, one that left it, and one from a file without the field come back as ordinary windows
//   R4  a zoomed window comes back zoomed, with the size it has otherwise, also when it was minimized or in full screen
//   R5  the windows come back in the order they were in, front to back, after a quit and after a crash; R5b they are put
//       in that order whichever sidebar loads first, and the front one alone is shown with the focus
//   R6  windows go into full screen again from back to front, each after the one before it is there, and then the window in
//       front is shown again; a sidebar that loads after the 4 s limit, a window closed before its turn, a link meanwhile
//   R7  with the person in another app nothing is shown, raised or put in full screen; it goes on when they are back, and
//       a window that waits is kept as one in full screen; R7b also when the person left before any window was there
// No window is shown: full screen is the stand-in of src/main/test/NoFocus.ts, and in R3 to R7b a script loaded before the
// app replaces the engine's calls that show, raise, focus or zoom a window by ones that only write the call down, and
// answers which app is active and which window has the focus. What the system does with those calls is not tested.
// RESTART_ONLY=R2[,R3] runs only those parts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('restart', 6)
const only = (process.env.RESTART_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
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
  const done = await within(gone.then(() => true), 8000, () => false)
  if (!done) {
    proc.kill('SIGKILL')
    await within(gone, 3000, () => undefined)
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
    const r = await within(started.then((x) => ({ x }), (e) => ({ e })), 30000, () => ({ timeout: true }))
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

/** ends the app as a crash or a force quit does: nothing more is saved */
async function die(t) {
  t.expectExit('killed')
  t.app.process().kill('SIGKILL')
  await until(() => t.exit, 'the app to end')
  await t.close({ keepProfile: true })
}

async function until(fn, label, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) {
    const v = await fn()
    if (v) return v
  }
  throw new Error('timeout waiting for ' + label)
}

/** the windows in the state file; none before it is first written */
const savedWindows = (dir) => {
  const file = path.join(dir, 'state.json')
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')).settings.windows ?? []) : []
}
const setBounds = (t, id, b) => t.app.evaluate(({ BaseWindow }, [i, r]) => BaseWindow.fromId(i).setBounds(r), [id, b])
/** what the system tells the app as the person comes to a window */
const comeTo = (t, id) => t.app.evaluate(({ BaseWindow }, i) => void BaseWindow.fromId(i).emit('focus'), id)
/**
 * the bounds the engine gives as the ordinary ones once the person dragged a window and put it in full screen or zoomed it
 * by hand: the ones it was made with (read in the engine's source)
 */
const engineBounds = (t, id) =>
  t.app.evaluate(({ BaseWindow }, i) => {
    const w = BaseWindow.fromId(i)
    const made = w.getBounds()
    const read = w.getNormalBounds
    w.getNormalBounds = () => (w.isFullScreen() || w.isMaximized() || w.isMinimized() ? made : read.call(w))
  }, id)
const ownFull = (t, id, on) => t.app.evaluate(({ BaseWindow }, [i, v]) => BaseWindow.fromId(i).setFullScreen(v), [id, on])

/** loaded before the app: counts the writes of state.json */
const writesModule = path.join(tmpDir('swyr-restart-writes-'), 'writes.cjs')
fs.writeFileSync(writesModule, `const fs = require('node:fs')
globalThis.__writes = 0
const rename = fs.renameSync
fs.renameSync = function (from, to) {
  if (String(to).endsWith('state.json')) globalThis.__writes++
  return rename.call(this, from, to)
}
`)

/**
 * loaded before the app: the engine's own show, showInactive, moveTop, focus, maximize and setFullScreen of a window are
 * gone, and each call the app makes is written down (__calls: the name, which window (box), how many sidebars had
 * loaded). delays: how long the sidebar of the first, second, ... window made takes longer to load. fullMs: how long a
 * window takes into full screen (written down as "entered"). __sys stands for the system: whether the app is the active
 * one, and the window with the focus (with none shown, the last one made)
 */
function framesModule({ delays = [], fullMs = 0 } = {}) {
  const file = path.join(tmpDir('swyr-restart-frames-'), 'frames.cjs')
  fs.writeFileSync(file, `const { app, BaseWindow } = require('electron')
const calls = (globalThis.__calls = [])
const sys = (globalThis.__sys = { active: true, key: null })
const delays = ${JSON.stringify(delays)}
let made = 0
let loaded = 0
globalThis.__loaded = () => loaded
const write = (name, w, on) => calls.push({ name, x: w.getBounds().width - 700, on, loaded })
const focus = (w) => {
  if (w.isDestroyed()) return
  sys.key = w
  if (sys.active) w.emit('focus')
}
app.isActive = () => sys.active
BaseWindow.prototype.isFocused = function () {
  return sys.active && (sys.key ?? BaseWindow.getAllWindows().sort((a, b) => b.id - a.id)[0]) === this
}
for (const name of ['show', 'showInactive', 'moveTop', 'focus', 'maximize', 'setFullScreen']) {
  const none = () => undefined
  let inner = null
  const noted = function (...a) {
    write(name, this, a[0])
    if (name === 'show') sys.active = true
    if (name === 'show' || name === 'focus') setImmediate(focus, this)
    if (name !== 'setFullScreen') return inner?.apply(this, a)
    // (written down before the app is told)
    if (a[0]) this.prependOnceListener('enter-full-screen', () => write('entered', this))
    setTimeout(() => {
      if (this.isDestroyed()) return
      if (a[0]) focus(this)
      inner.apply(this, a)
    }, ${fullMs})
  }
  Object.defineProperty(BaseWindow.prototype, name, { configurable: true, get: () => (inner || name === 'maximize' ? noted : none), set: (fn) => (inner = fn) })
}
app.on('web-contents-created', (_e, wc) => {
  const emit = wc.emit
  let n = null
  wc.emit = function (event, ...a) {
    if (event !== 'did-finish-load' || wc.getURL() !== 'swyr://shell/') return emit.call(this, event, ...a)
    n ??= order.indexOf(wc)
    setTimeout(() => {
      loaded++
      if (!wc.isDestroyed()) emit.call(this, event, ...a)
    }, delays[n] ?? 0)
    return true
  }
  // (the sidebar is the first page made for a window)
  if (made < BaseWindow.getAllWindows().length) {
    made = BaseWindow.getAllWindows().length
    order.push(wc)
  }
})
const order = []
`)
  return file
}
const allCalls = (t) => t.app.evaluate(() => globalThis.__calls)
/** the calls that put a window in full screen or give it the focus, and the ends of the former */
const steps = (calls) => calls.filter((c) => ['setFullScreen', 'entered', 'focus'].includes(c.name)).map((c) => `${c.name} ${c.x}`)
/** the person goes to another app */
const goAway = (t) => t.app.evaluate(() => void (globalThis.__sys.active = false))
/** and comes back, to this window */
const comeBackTo = (t, x) =>
  t.app.evaluate(({ app, BaseWindow }, width) => {
    const w = BaseWindow.getAllWindows().find((v) => v.getBounds().width === width)
    Object.assign(globalThis.__sys, { active: true, key: w })
    app.emit('did-become-active')
    w.emit('focus')
  }, 700 + x)

/** the windows front to back after the calls that show or raise one */
function stackOf(calls) {
  const stack = []
  for (const c of calls) {
    if (!['show', 'showInactive', 'moveTop'].includes(c.name)) continue
    if (stack.includes(c.x)) stack.splice(stack.indexOf(c.x), 1)
    stack.unshift(c.x)
  }
  return stack
}

/** a launch in the mode that shows its windows, where showing is only written down */
async function launchShown(opts) {
  process.env.SWYR_TEST_SHOWN = '1'
  try {
    return await launch(opts)
  } finally {
    delete process.env.SWYR_TEST_SHOWN
  }
}

/** saved windows, in place of those of the last run: one for each x, front to back */
function saveWindows(dir, list) {
  const file = path.join(dir, 'state.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  st.settings.windows = list.map(({ x, ...rest }) => ({ key: 'window_' + x, bounds: box(x), spaceId: st.spaces[0].id, ...rest }))
  fs.writeFileSync(file, JSON.stringify(st))
}
/** a window's place in these parts. Its width names it too: the mode that shows windows puts them all off the displays */
const box = (x) => ({ x, y: 60, width: 700 + x, height: 520 })
const xs = (list) => list.map((w) => w.bounds.width - 700)

await part('R2 the tab the person was on comes back after a crash', async () => {
  const dir = tmpDir('swyr-restart-r2-')
  let t = await launch({ userData: dir, require: [writesModule] })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await t.dispatch('settings.set', { spacesEnabled: true })
    const w = (await t.state()).windows[0].id
    const tabs = []
    for (const p of ['/one', '/two', '/three']) {
      tabs.push(await t.dispatch('tab.new', { url: A(p) }))
      await t.waitFor((s) => s.items.find((i) => i.id === tabs.at(-1))?.title === p.slice(1), p)
    }
    const [one, two, three] = tabs
    await setBounds(t, w, box(80))
    await until(() => savedWindows(dir)[0]?.activeItemId === three && savedWindows(dir)[0].bounds.x === 80, 'the moved window in the file')
    // quickly from tab to tab: 30 in about 1.2 s, ending on the first
    await sleep(1000)
    const writes = await t.app.evaluate(async (_e, ids) => {
      const before = globalThis.__writes
      for (let i = 0; i < 30; i++) {
        await globalThis.__swyr.dispatch('tab.activate', { id: ids[(i + 1) % 3] })
        await new Promise((r) => setTimeout(r, 40))
      }
      await new Promise((r) => setTimeout(r, 1000))
      return globalThis.__writes - before
    }, [two, three, one])
    console.log('restart: writes of the state for 30 selections:', writes)
    assert.ok(writes >= 1 && writes <= 3, `30 selections wrote the state ${writes} times`)
    await t.dispatch('tab.activate', { id: one })
    await sleep(2500)
    await die(t)
    t = await launch({ userData: dir })
    const s = await t.waitFor((x) => x.windows?.length === 1, 'back')
    assert.equal(s.windows[0].activeItemId, one, 'the tab the person was on')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R2b the space the person was in comes back after a crash', async () => {
  const dir = tmpDir('swyr-restart-r2b-')
  let t = await launch({ userData: dir })
  try {
    let s = await t.waitFor((x) => x.windows?.length === 1, 'started')
    await t.dispatch('settings.set', { spacesEnabled: true })
    const one = await t.dispatch('tab.new', { url: A('/one') })
    // another space, on a tab there
    const first = s.windows[0].activeSpaceId
    await t.dispatch('space.new', { name: 'Second' })
    await t.waitFor((x) => x.windows[0].activeSpaceId !== first, 'the second space')
    const four = await t.dispatch('tab.new', { url: A('/four') })
    await setBounds(t, s.windows[0].id, box(100))
    await until(() => savedWindows(dir)[0]?.activeItemId === four, 'the second space in the file')
    await t.dispatch('space.switch', { id: first })
    await sleep(2500)
    assert.equal((await t.state()).windows[0].activeSpaceId, first)
    await die(t)
    t = await launch({ userData: dir })
    s = await t.waitFor((x) => x.windows?.length === 1, 'back again')
    assert.equal(s.windows[0].activeSpaceId, first, 'the space the person was in')
    assert.equal(s.windows[0].activeItemId, one, 'its tab')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R2c the pane the person was in comes back after a crash', async () => {
  const dir = tmpDir('swyr-restart-r2c-')
  let t = await launch({ userData: dir })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const two = await t.dispatch('tab.new', { url: A('/two') })
    await t.dispatch('tab.new', { url: A('/one') })
    await t.dispatch('split.add', { itemId: two })
    let s = await t.waitFor((x) => x.items.find((i) => i.id === x.windows[0].activeItemId)?.kind === 'split', 'the split')
    const split = s.windows[0].activeItemId
    const other = 1 - s.windows[0].focusedPane
    await setBounds(t, s.windows[0].id, box(120))
    await sleep(1500)
    await t.dispatch('split.focus', { pane: other + 1 })
    await t.waitFor((x) => x.windows[0].focusedPane === other, 'the other pane')
    await sleep(2500)
    await die(t)
    t = await launch({ userData: dir })
    s = await t.waitFor((x) => x.windows?.length === 1, 'back with the split')
    assert.equal(s.windows[0].activeItemId, split, 'the split')
    assert.equal(s.windows[0].focusedPane, other, 'the pane the person was in')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R3 a window in full screen comes back in full screen', async () => {
  const dir = tmpDir('swyr-restart-r3-')
  const calls = (t) => t.app.evaluate(() => globalThis.__calls.filter((c) => c.name === 'setFullScreen'))
  let t = await launch({ userData: dir })
  try {
    let id = (await t.waitFor((s) => s.windows?.length === 1, 'started')).windows[0].id
    await engineBounds(t, id)
    await setBounds(t, id, box(90))
    await sleep(600)
    await ownFull(t, id, true)
    await t.waitFor((s) => s.windows[0].fullscreen, 'in full screen')
    await sleep(800)
    await quit(t)
    assert.equal(savedWindows(dir)[0].fullscreen, true, 'kept: in full screen')
    assert.deepEqual(savedWindows(dir)[0].bounds, box(90), 'kept: the size outside it')
    t = await launch({ userData: dir, require: [framesModule()] })
    let w = (await t.waitFor((s) => s.windows?.[0]?.fullscreen, 'in full screen again')).windows[0]
    assert.deepEqual(w.bounds, box(90), 'made with the size outside full screen')
    assert.deepEqual((await calls(t)).map(({ x, on }) => [x, on]), [[90, true]], 'one call, on the window at that size')
    // left: an ordinary window of that size, also after a crash
    id = w.id
    await ownFull(t, id, false)
    w = (await t.waitFor((s) => !s.windows[0].fullscreen, 'out of full screen')).windows[0]
    assert.deepEqual(w.bounds, box(90))
    await sleep(2500)
    await die(t)
    assert.equal('fullscreen' in savedWindows(dir)[0], false, 'a file without the field')
    t = await launch({ userData: dir, require: [framesModule()] })
    id = (await t.waitFor((s) => s.windows?.length === 1, 'an ordinary window')).windows[0].id
    // a page in full screen, and the window for it only
    const page = await t.dispatch('tab.new', { url: A('/film') })
    await t.waitFor((s) => s.items.find((i) => i.id === page)?.title === 'film', 'the page')
    assert.deepEqual(await calls(t), [], 'nothing sent it into full screen')
    await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).executeJavaScript('document.documentElement.requestFullscreen().then(() => true)', true), A('/film'))
    await t.waitFor((s) => s.windows[0].fullscreen, 'the page in full screen')
    await sleep(800)
    await quit(t)
    assert.equal('fullscreen' in savedWindows(dir)[0], false, 'a page in full screen is not the window in full screen')
    t = await launch({ userData: dir, require: [framesModule()] })
    await t.waitFor((s) => s.items.find((i) => i.id === page)?.title === 'film' && s.windows[0].loaded.includes(page), 'the page again')
    await sleep(800)
    assert.deepEqual(await calls(t), [], 'nothing sent the window into full screen after the restart')
    assert.equal((await t.state()).windows[0].fullscreen, false, 'an ordinary window after the restart')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R4 a zoomed window comes back zoomed', async () => {
  const dir = tmpDir('swyr-restart-r4-')
  let t = await launch({ userData: dir })
  try {
    const id = (await t.waitFor((s) => s.windows?.length === 1, 'started')).windows[0].id
    await engineBounds(t, id)
    await setBounds(t, id, box(110))
    await sleep(600)
    // (a zoom shows a hidden window: this one says it is zoomed, and has another size)
    await t.app.evaluate(({ BaseWindow }, i) => void (BaseWindow.fromId(i).isMaximized = () => true), id)
    await setBounds(t, id, box(300))
    await sleep(600)
    const kept = () => savedWindows(dir)[0]
    // (the engine calls neither a window in full screen nor a minimized one zoomed)
    const zoomedNow = (v) => t.app.evaluate(({ BaseWindow }, [i, on]) => void (BaseWindow.fromId(i).isMaximized = () => on), [id, v])
    await zoomedNow(false)
    await ownFull(t, id, true)
    await until(() => kept()?.fullscreen, 'the full screen in the file')
    assert.deepEqual([kept().maximized, kept().bounds], [true, box(110)], 'kept in full screen: zoomed, and the size otherwise')
    await zoomedNow(true)
    await ownFull(t, id, false)
    await until(() => !kept().fullscreen, 'the end of full screen in the file')
    await t.app.evaluate(({ BaseWindow }, i) => void Object.assign(BaseWindow.fromId(i), { isMaximized: () => false, isMinimized: () => true }), id)
    await quit(t)
    assert.equal(kept().maximized, true, 'kept: zoomed')
    assert.deepEqual(kept().bounds, box(110), 'kept: the size otherwise')
    t = await launchShown({ userData: dir, require: [framesModule()] })
    const calls = await until(async () => {
      const all = await t.app.evaluate(() => globalThis.__calls)
      return all.some((c) => c.name === 'maximize') && all.map((c) => c.name)
    }, 'the zoom')
    // (the test mode puts the window off the displays and shows it there first, with showInactive; the app's own call for
    // the only window is show)
    assert.deepEqual(calls.filter((c) => c.startsWith('show') || c === 'maximize'), ['showInactive', 'show', 'maximize'], 'zoomed once, after the app showed it')
    const { width, height } = await t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0].getBounds())
    assert.deepEqual([width, height], [box(110).width, box(110).height], 'made with the size otherwise')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R5 the windows come back in their order, after a quit and after a crash', async () => {
  const dir = tmpDir('swyr-restart-r5-')
  let t = await launch({ userData: dir })
  try {
    const at = { 60: (await t.waitFor((s) => s.windows?.length === 1, 'started')).windows[0].id }
    for (const x of [160, 260]) at[x] = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.length === 3, 'three windows')
    for (const x of [60, 160, 260]) await setBounds(t, at[x], box(x))
    for (const x of [160, 260, 60]) await comeTo(t, at[x])
    await sleep(800)
    await quit(t)
    assert.deepEqual(xs(savedWindows(dir)), [60, 260, 160], 'kept front to back')
    t = await launch({ userData: dir })
    await t.waitFor((s) => s.windows?.length === 3, 'three windows again')
    // the person comes to the window furthest back, and the app dies
    await sleep(2500)
    assert.deepEqual(xs(savedWindows(dir)), [60, 260, 160], 'the start keeps the order')
    const keys = savedWindows(dir).map((w) => w.key)
    const back = (await t.state()).windows.find((w) => w.windowKey === keys[2]).id
    await comeTo(t, back)
    await sleep(2500)
    await die(t)
    assert.deepEqual(xs(savedWindows(dir)), [160, 60, 260], 'kept after a crash')
    t = await launch({ userData: dir })
    const s = await t.waitFor((x) => x.windows?.length === 3, 'three windows after the crash')
    assert.deepEqual(s.windows.map((w) => w.windowKey), [keys[1], keys[0], keys[2]], 'made back to front')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R5b the windows are put in their order, whichever sidebar loads first', async () => {
  const dir = tmpDir('swyr-restart-r5b-')
  let t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await quit(t)
    // delays: the front window's sidebar loads first and the one furthest back last, then the middle one last, then as made
    for (const delays of [[1600, 800, 0], [0, 1600, 800], [0, 800, 1600]]) {
      saveWindows(dir, [{ x: 60 }, { x: 260 }, { x: 160 }])
      t = await launchShown({ userData: dir, require: [framesModule({ delays })] })
      // (the test mode puts each window off the displays and shows it there first; the app's own choice is the next call)
      const shows = (calls, x) => calls.filter((c) => c.x === x && c.name.startsWith('show')).map((c) => c.name)
      await until(async () => {
        const all = await allCalls(t)
        return [60, 160, 260].every((x) => shows(all, x).length > 0)
      }, 'every window shown')
      await sleep(300)
      const calls = await allCalls(t)
      assert.deepEqual(stackOf(calls), [60, 260, 160], `the order after the calls ${JSON.stringify(calls)}`)
      assert.deepEqual([60, 260, 160].map((x) => shows(calls, x)[1]), ['show', 'showInactive', 'showInactive'], 'the front one alone is shown with the focus')
      assert.deepEqual(calls.filter((c) => c.name === 'focus'), [], 'nothing asked for the focus')
      assert.equal(await t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().some((w) => w.isVisible())), false, 'no window is on screen')
      await quit(t)
    }
  } finally {
    await t.close().catch(() => undefined)
  }
})

const three = [{ x: 60 }, { x: 160, fullscreen: true }, { x: 260, fullscreen: true }]
/** the windows in the file, front to back, and whether each is kept as in full screen */
const keptFull = (dir) => savedWindows(dir).map((w) => [w.bounds.width - 700, w.fullscreen === true])

await part('R6 windows go into full screen again one at a time, and the front one stays in front', async () => {
  const dir = tmpDir('swyr-restart-r6-')
  let t = await launch({ userData: dir })
  const start = async (list, opts) => {
    saveWindows(dir, list)
    t = await launchShown({ userData: dir, require: [framesModule({ fullMs: 400, ...opts })] })
  }
  const settled = async (n) => {
    await until(async () => (await allCalls(t)).filter((c) => c.name === 'entered').length === n, `${n} in full screen`)
    await sleep(700)
    return allCalls(t)
  }
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await quit(t)
    // the window furthest back, a full screen one, is there first
    await start(three, { delays: [0, 0, 900] })
    let calls = await settled(2)
    assert.deepEqual(steps(calls), ['setFullScreen 260', 'entered 260', 'setFullScreen 160', 'entered 160', 'focus 60'], 'each after the one before it')
    assert.ok(calls.filter((c) => c.name === 'setFullScreen').every((c) => c.loaded === 3), 'once every window is there')
    await quit(t)
    assert.deepEqual(keptFull(dir), [[60, false], [160, true], [260, true]], 'kept again')
    // the front one too: it goes last
    await start([{ x: 60, fullscreen: true }, { x: 160 }, { x: 260, fullscreen: true }])
    assert.deepEqual(steps(await settled(2)), ['setFullScreen 260', 'entered 260', 'setFullScreen 60', 'entered 60'], 'the front one last')
    await quit(t)
    // a sidebar that loads after the 4 s limit: the others do not wait for it, and the front one is shown again after it
    await start(three, { delays: [5500, 0, 0] })
    calls = await settled(2)
    assert.deepEqual(steps(calls), ['setFullScreen 160', 'entered 160', 'focus 60', 'setFullScreen 260', 'entered 260', 'focus 60'], 'the late one after the others')
    await quit(t)
    // the last one closes before its turn, and a link arrives
    await start(three, { fullMs: 1500 })
    await until(async () => steps(await allCalls(t)).length === 1, 'the first going into full screen')
    await sleep(200)
    // (the system gives it the focus at the start of its way there)
    await t.app.evaluate(({ BaseWindow }) => {
      const w = BaseWindow.getAllWindows().find((v) => v.getBounds().width === 960)
      globalThis.__sys.key = w
      w.emit('focus')
    })
    await t.app.evaluate(({ app }, url) => void app.emit('open-url', { preventDefault: () => undefined }, url), A('/link'))
    const link = await until(async () => (await t.state()).items.find((i) => i.url === A('/link')), 'the link')
    await t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((v) => v.getBounds().width === 860).close())
    calls = await settled(1)
    // (the first focus is the link's)
    assert.deepEqual(steps(calls), ['setFullScreen 260', 'focus 60', 'entered 260', 'focus 60'], 'the front one is shown again')
    assert.equal(link.windowKey, 'window_60', 'the link is in the window in front')
    await quit(t)
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R7 with the person in another app the windows wait, and stay kept as in full screen', async () => {
  const dir = tmpDir('swyr-restart-r7-')
  let t = await launch({ userData: dir })
  /** the front window is there, the person goes to another app, and then the sidebar furthest back loads */
  const start = async () => {
    saveWindows(dir, three)
    t = await launchShown({ userData: dir, require: [framesModule({ delays: [2500, 0, 0], fullMs: 600 })] })
    await until(async () => (await allCalls(t)).some((c) => c.name.startsWith('show') && c.x === 60), 'the front window')
    await sleep(200)
  }
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await quit(t)
    await start()
    await goAway(t)
    const before = (await allCalls(t)).length
    // (longer than the late sidebar and the 4 s limit)
    await sleep(6500)
    assert.deepEqual((await allCalls(t)).slice(before).map((c) => `${c.name} ${c.x}`), [], 'no window is shown, raised, focused or put in full screen')
    // a save meanwhile
    await t.dispatch('tab.new', { url: A('/meanwhile') })
    await until(() => savedWindows(dir).some((w) => w.activeItemId), 'a save')
    assert.deepEqual(keptFull(dir), [[60, false], [160, true], [260, true]], 'kept while they wait')
    await comeBackTo(t, 60)
    await until(async () => steps(await allCalls(t)).includes('setFullScreen 260'), 'the first going into full screen')
    // away again before it is there: the other one waits, and nothing asks for the focus
    await goAway(t)
    await sleep(2500)
    const now = (await allCalls(t)).slice(before)
    assert.deepEqual(steps(now), ['setFullScreen 260', 'entered 260'], 'the late one first, and the next one waits')
    assert.deepEqual(stackOf(now), [60, 160, 260], 'shown behind the others')
    assert.equal(now.some((c) => c.name === 'show'), false, 'without the focus')
    await comeBackTo(t, 260)
    await until(async () => steps(await allCalls(t)).includes('focus 60'), 'the front one again')
    await sleep(500)
    assert.deepEqual(steps(await allCalls(t)), ['setFullScreen 260', 'entered 260', 'setFullScreen 160', 'entered 160', 'focus 60'], 'in the same order')
    await quit(t)
    assert.deepEqual(keptFull(dir), [[60, false], [160, true], [260, true]], 'kept after it')
    // a quit before the person is back
    await start()
    await goAway(t)
    await sleep(3500)
    await quit(t)
    assert.deepEqual(keptFull(dir), [[60, false], [160, true], [260, true]], 'kept by the quit')
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('R7b with the person gone before any window is there, none is shown until they are back', async () => {
  const dir = tmpDir('swyr-restart-r7b-')
  let t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await quit(t)
    saveWindows(dir, three)
    t = await launchShown({ userData: dir, require: [framesModule({ delays: [4000, 4000, 4000], fullMs: 400 })] })
    await goAway(t)
    assert.deepEqual(await allCalls(t), [], 'no window was there yet')
    await until(() => t.app.evaluate(() => globalThis.__loaded() === 3), 'every sidebar')
    // (longer than the 4 s limit)
    await sleep(4500)
    assert.deepEqual((await allCalls(t)).map((c) => `${c.name} ${c.x}`), [], 'no window is shown, raised, focused or put in full screen')
    // (no window is on screen that could get the focus)
    await t.app.evaluate(({ app }) => {
      globalThis.__sys.active = true
      app.emit('did-become-active')
    })
    await until(async () => steps(await allCalls(t)).includes('focus 60'), 'the front one again')
    await sleep(500)
    const calls = await allCalls(t)
    assert.deepEqual(stackOf(calls), [60, 160, 260], 'in their order')
    assert.deepEqual(calls.filter((c) => c.name === 'show').map((c) => c.x), [60], 'the front one alone with the focus')
    assert.deepEqual(steps(calls), ['setFullScreen 260', 'entered 260', 'setFullScreen 160', 'entered 160', 'focus 60'], 'then full screen, one at a time')
    await quit(t)
    assert.deepEqual(keptFull(dir), [[60, false], [160, true], [260, true]], 'kept after it')
  } finally {
    await t.close().catch(() => undefined)
  }
})

server.close()
if (failures.length) {
  console.log('restart: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('restart: all passed')
