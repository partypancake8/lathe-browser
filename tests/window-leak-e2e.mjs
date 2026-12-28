// A closed window is freed: its window object and the wrappers of its pages (sidebar, overlay, tabs) are collected.
// Hidden launches, local pages. use() has a window load pages, answer an alert and a permission prompt, open and close the
// command bar and the find bar, reload, go to another page and back, save a file and make a split.
//   L1  a window opened beside another, whose tab was the last one selected. use() in it, with a pinned tab the first window
//       has loaded too, and a page menu
//   L2  the first window, whose page was the first of its profile, while a later one stays. use() in both, with a pinned tab
//       both load, and a page menu
//   L3  a private window, then the second of two on one private space. use() in both, with a page menu, no pinned tab
//   L4  a blank window. use() in it, with a page menu, no pinned tab
//   L5  a window whose page asked to stay and was left, then three closed with an alert, a permission prompt and a sign-in up.
//       No use(): each only loads its page
//   L6  the last window, with none open after it. use() in it, with a pinned tab, no page menu
//   L7  a window that asked where to save files: one saved, one cancelled in its panel, and two downloads cancelled before
//       their panels were answered. No use(): it loads one page
//   L8  a window whose save panel is up, unanswered, as it closes: its finished file is saved at the path suggested
//   L9  the same with the download already cancelled: no file is left
//   L10 the same with a second download waiting behind the panel: it is asked about without a window, and saved
//   L11 a private window whose save panel is up over a finished file: the file goes with it
//   L12 as L8, and another program put a file at the suggested path while the panel was up: that file stays, and the
//      download gets a free name
//   L13 the same for a file put there after the window closed, before the download ended, also when the download is
//      copied as to another disk
//   L14 the same for a file put there after the window closed, when swyr quits before the download is in its place
//   L15 as L8, and another program takes each name just before the file is moved there, 21 times and then each time: the
//      file is kept, and its row finds it
//   L16 swyr quits before the download is in its place, which is on another disk, and another program takes the free name
//      in the downloads folder just before the file is moved there: that file stays
//   L17 as L8, and the hidden name of the file cannot be removed once as the file gets its place: it is gone once the download
//      is finished, also after a cancel while the file is marked, which leaves the file, and after a quit while it is marked
//   L18 as L12 with a suggested name that swyr numbered: the free name counts on
//   L19 downloads that waited behind the panel of a closed window do not count against new ones that ask without a window
//   L20 a private window whose save panel is up, while another shows the same private space: the file is saved, as one
//      answered with Save is, and both stay when the space ends
//   L21 swyr quits before the download is in its place, also when that is on another disk, and the hidden name of the file
//      cannot be removed once as the quit moves it: the file is there once
//   L22 the panel's answer comes after the window's close event and before the window has closed, as its page is asked to
//      leave: the file at the path the panel held stays, and the download gets the suggested name, also when the window
//      stays open
//   L23 a window closed under the mark of a shutdown that does not come: its file is saved
//   L24 as L15 with a file that can run code, kept under its hidden name: its row says so
//   L25 as L15 with the file copied as to another disk, kept under the hidden name of the copy: when swyr quits while it is
//      marked, its row still has the path of the file
//   L26 the panel's answer comes as its window closes, and swyr quits: in an ordinary quit, also one that has to wait for another
//      window to close, one where the answer comes 50 ms after the close, and one where the window is destroyed without a
//      close event and the answer comes 50 ms later; and under the mark of a shutdown, there also without an answer. The file is kept under a free name, and the file at the path the panel held stays
//   L27 the page keeps its window open and the panel stays up: a path answered more than 5 s later is used
//   L28 as L25 with a name that is free, and the first file is gone while its copy is being marked: a quit puts the copy in
//      its place
// In L1, L3, L4, L5 and L7 to L28 the first window stays open and only loads a page (in L1 the pinned tab too). Before a window is
// closed a page menu is opened in one that stays (see close; not in L6).
// In every step but L6 a window that is still open is looked at the same way, and must still be there.
// The window objects are caught as the app filters its list of them (Array filter); only weak references are kept.
// WINLEAK_ONLY=L1[,L2] runs only those parts; WINLEAK_HEAP=<file> writes a heap snapshot at the first window that stays.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('window-leak', 12)
const only = (process.env.WINLEAK_ONLY || '').split(',').filter(Boolean)
const failed = []

const held = []
const server = http.createServer((req, res) => {
  if (req.url === '/file') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="leak.bin"' })
    return res.end('file')
  }
  if (req.url === '/run') {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="leak.command"' })
    return res.end('file')
  }
  if (req.url === '/held') {
    // ended by the test (nosniff: the engine does not wait for more bytes before it calls it a download)
    res.writeHead(200, { 'x-content-type-options': 'nosniff', 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="leak.bin"' })
    res.write('fi')
    return void held.push(() => res.end('le'))
  }
  if (req.url === '/slow') {
    // sent until the download is cancelled
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': '1000000' })
    return void res.write(Buffer.alloc(20000))
  }
  if (req.url === '/login') {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="leak"', 'content-type': 'text/html' })
    return res.end('<title>login</title>')
  }
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  const stay = req.url.startsWith('/draft') ? '<script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = "x" }</script>' : ''
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><p>${name}</p><textarea></textarea>${stay}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const got = await fn()
    if (got) return got
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (id) => (await t.state()).windows.find((w) => w.id === id),
    /** the id of the page a window has on screen on this address, once it is loaded */
    page: (id, url) =>
      until(
        () => ev(({ BaseWindow }, [i, u]) => BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((w) => w && w.getURL() === u && !w.isLoading())?.id, [id, url]),
        `${url} in window ${id}`
      ),
    js: (wc, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c, true), [wc, code]),
    overlay: (id, kind) => until(async () => { const o = (await h.win(id)).overlay; return o?.kind === kind && o }, `${kind} in window ${id}`),
    noOverlay: (id) => until(async () => { const o = (await h.win(id)).overlay; return !o || o.kind === 'toast' }, `nothing over window ${id}`),
    async press(wc) {
      await ev(({ webContents }, i) => {
        for (const type of ['mouseDown', 'mouseUp']) webContents.fromId(i).sendInputEvent({ type, x: 60, y: 60, button: 'left', clickCount: 1 })
      }, wc)
      await sleep(300)
    },
    /** the window a command opens */
    async opens(w, command, payload) {
      const before = (await t.state()).windows.map((x) => x.id)
      await h.inWin(w, command, payload)
      return (await t.waitFor((s) => s.windows.length === before.length + 1, 'a new window')).windows.find((x) => !before.includes(x.id)).id
    },
    /** weak references to a window and its pages, by name */
    note: (id) =>
      ev((_e, i) => {
        const w = globalThis.__made.map((r) => r.deref()).find((x) => x?.id === i)
        const refs = { window: w, 'native window': w.win, sidebar: w.shell.webContents, overlay: w.overlay.webContents }
        for (const [k, v] of w.tabs.views) refs['tab ' + v.webContents.getURL().replace(/^.*\//, '') + ' ' + k] = v.webContents
        globalThis.__noted ??= {}
        globalThis.__noted[i] = Object.entries(refs).map(([name, x]) => [name, new WeakRef(x)])
        return Object.keys(refs).length
      }, id),
    /** what of a noted window is still in memory, after a collection */
    kept: (id) =>
      ev(async (_e, i) => {
        const node = (m) => process.getBuiltinModule(m)
        if (!globalThis.__collect) {
          node('v8').setFlagsFromString('--expose-gc')
          globalThis.__collect = node('vm').runInNewContext('gc')
        }
        for (let n = 0; n < 3; n++) {
          await new Promise((r) => setTimeout(r, 50))
          globalThis.__collect()
        }
        return globalThis.__noted[i].filter(([, r]) => r.deref()).map(([name]) => name)
      }, id),
    /** the page menu, opened for a page (never on screen) */
    menu: (wc) =>
      ev(({ webContents }, i) => {
        const c = webContents.fromId(i)
        c.emit('context-menu', {}, { x: 5, y: 5, frame: c.mainFrame, linkURL: '', linkText: '', pageURL: c.getURL(), frameURL: '', srcURL: '', mediaType: 'none', selectionText: '', isEditable: false, misspelledWord: '', dictionarySuggestions: [], editFlags: {}, mediaFlags: {} })
      }, wc),
    /** closes a window. A test run keeps the last page menu it made, with its page (ContextMenus.last): one for a page of
     *  the window that stays open takes its place */
    close: async (id, open) => {
      if (open) await h.menu(await until(() => ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((w) => w && /^(http|swyr:..newtab)/.test(w.getURL()))?.id, open), 'a page of the open window'))
      const n = (await t.state()).windows.length
      await h.inWin(id, 'window.close').catch(() => undefined)
      await t.waitFor((s) => s.windows.length === n - 1, `window ${id} to close`)
    },
    /** a closed window is collected, and one still open is not */
    async freed(id, what, open) {
      let left
      await until(async () => !(left = await h.kept(id)).length, 'the collection', 10000).catch(async (err) => {
        if (!left?.length) throw err
        if (process.env.WINLEAK_HEAP) await ev((_e, f) => void process.getBuiltinModule('v8').writeHeapSnapshot(f), process.env.WINLEAK_HEAP)
        throw new Error(`${what} is still in memory: ${left.join(', ')}`)
      })
      if (open !== undefined) for (const name of ['window', 'native window', 'sidebar', 'overlay']) assert.ok((await h.kept(open)).includes(name), `the open window lost its ${name}`)
    }
  }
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

async function start() {
  // the downloads folder swyr uses is a temp one here. The engine's own default one, where it makes and removes an empty
  // file at a download, is in the app's data folder (src/main/index.ts, in a test run)
  const folder = tmpDir('swyr-leak-dl-')
  const t = await launch()
  try {
    const h = bind(t)
    /** how many whole files were saved */
    h.saved = () => fs.readdirSync(folder).filter((f) => /^leak.*\.bin$/.test(f) && fs.readFileSync(path.join(folder, f), 'utf8') === 'file').length
    h.folder = folder
    h.files = () => fs.readdirSync(folder)
    /** the hidden files that wait for a save panel's answer */
    h.hidden = () => h.files().filter((f) => f.startsWith('.swyr-saving-')).map((name) => ({ name, text: fs.readFileSync(path.join(folder, name), 'utf8') }))
    /** the save panels up now */
    h.panels = () => h.ev(() => globalThis.__swyr.savePanels().open)
    const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    await t.dispatch('settings.set', { downloadDirectory: folder })
    assert.equal((await t.state()).settings.downloadDirectory, folder, 'the downloads folder is not the temp one')
    const [engine, data] = await h.ev(({ app }) => [app.getPath('downloads'), app.getPath('userData')])
    assert.equal(engine, path.join(data, 'downloads'), "the engine's downloads folder is not in the app's data folder")
    await h.inWin(A, 'tab.new', { url: at('/home') })
    await h.page(A, at('/home'))
    // the app filters its list of windows whenever it is asked for them: from here on a weak reference to each one seen
    // there goes to __made
    await h.ev(() => {
      const made = (globalThis.__made = [])
      const own = (x) => x?.win && x.tabs?.views && x.shell && x.overlay
      const add = (x) => void (own(x) && !made.some((r) => r.deref() === x) && made.push(new WeakRef(x)))
      const filter = Array.prototype.filter
      Array.prototype.filter = function (...a) {
        if (own(this[0])) for (const x of this) add(x)
        return filter.apply(this, a)
      }
    })
    await t.state()
    return { t, h, A }
  } catch (err) {
    await t.close()
    throw err
  }
}

/** a window is used the way a person would (see the head of this file) */
async function use(h, id, pinned, menu = true) {
  await h.inWin(id, 'tab.new', { url: at('/one') })
  await h.page(id, at('/one'))
  if (pinned) {
    await h.inWin(id, 'tab.activate', { id: pinned })
    await h.page(id, at('/pinned'))
  }
  const two = await h.inWin(id, 'tab.new', { url: at('/two') })
  const wc = await h.page(id, at('/two'))
  await h.press(wc)
  // an alert
  await h.js(wc, 'setTimeout(() => alert("hello"), 0); 1')
  const alert = await h.overlay(id, 'dialog')
  await h.inWin(id, 'page.dialogRespond', { promptId: alert.promptId, ok: true })
  await h.noOverlay(id)
  // a permission prompt
  await h.js(wc, 'void Notification.requestPermission(); 1')
  const ask = await h.overlay(id, 'permission')
  await h.inWin(id, 'permission.respond', { promptId: ask.promptId, allow: false, remember: false })
  await h.noOverlay(id)
  // the command bar and the find bar
  await h.inWin(id, 'commandbar.open', {})
  await h.overlay(id, 'commandbar')
  await sleep(300)
  await h.inWin(id, 'overlay.close')
  await h.inWin(id, 'find.open')
  await h.overlay(id, 'find')
  await h.inWin(id, 'find.update', { query: 'two', text: 'two' })
  await sleep(300)
  await h.inWin(id, 'find.close')
  // the page menu, a reload, a move and back, a download
  if (menu) await h.menu(wc)
  await h.inWin(id, 'tab.reload', { id: two })
  await sleep(500)
  await h.inWin(id, 'tab.navigate', { url: at('/three') })
  await h.page(id, at('/three'))
  await h.inWin(id, 'tab.back')
  await h.page(id, at('/two'))
  const saved = h.saved()
  await h.js(wc, 'location.href = "/file"; 1')
  await until(() => h.saved() === saved + 1, 'the downloaded file')
  // a split of two tabs, and the tab alone again
  const three = await h.inWin(id, 'tab.new', { url: at('/four') })
  await h.page(id, at('/four'))
  await h.inWin(id, 'split.add', { itemId: two })
  await sleep(500)
  await h.inWin(id, 'tab.activate', { id: three })
  await sleep(300)
}

const pin = (h, w) => h.inWin(w, 'tab.new', { url: at('/pinned'), section: 'pinned' })

await part('L1', 'a window opened beside another', async () => {
  const { t, h, A } = await start()
  try {
    const pinned = await pin(h, A)
    await h.page(A, at('/pinned'))
    const B = await h.opens(A, 'window.new')
    await use(h, B, pinned)
    for (const w of [A, B]) assert.ok((await h.note(w)) >= 5)
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
  } finally {
    await t.close()
  }
})

await part('L2', 'the first window, while a later one stays', async () => {
  const { t, h, A } = await start()
  try {
    const pinned = await pin(h, A)
    await use(h, A, pinned)
    const B = await h.opens(A, 'window.new')
    await use(h, B, pinned)
    for (const w of [A, B]) assert.ok((await h.note(w)) >= 5)
    await h.close(A, B)
    await h.freed(A, 'the closed window', B)
  } finally {
    await t.close()
  }
})

await part('L3', 'private windows', async () => {
  const { t, h, A } = await start()
  try {
    const V = await h.opens(A, 'window.newIncognito')
    await use(h, V, undefined)
    const V2 = await h.opens(V, 'window.new')
    await use(h, V2, undefined)
    for (const w of [A, V, V2]) await h.note(w)
    await h.close(V, V2)
    await h.freed(V, 'the first private window', V2)
    await h.close(V2, A)
    await h.freed(V2, 'the last private window', A)
  } finally {
    await t.close()
  }
})

await part('L4', 'a blank window', async () => {
  const { t, h, A } = await start()
  try {
    const B = await h.opens(A, 'window.newBlank')
    await use(h, B, undefined)
    for (const w of [A, B]) await h.note(w)
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
  } finally {
    await t.close()
  }
})

await part('L5', 'closed with questions up', async () => {
  const { t, h, A } = await start()
  try {
    // the page asks to stay, and is left
    const B = await h.opens(A, 'window.new')
    await h.inWin(B, 'tab.new', { url: at('/draft') })
    await h.press(await h.page(B, at('/draft')))
    await h.ev(() => globalThis.__swyr.leaveAnswers(['leave']))
    for (const w of [A, B]) await h.note(w)
    await h.close(B, A)
    const asked = (await h.ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.url === at('/draft') && x.asked && x.leave)
    assert.equal(asked.length, 1, 'the page did not ask to stay before its window closed')
    await h.freed(B, 'the window whose page was left', A)
    const up = {
      'an alert': [(wc) => h.js(wc, 'setTimeout(() => alert("hello"), 0); 1'), 'dialog'],
      'a permission prompt': [(wc) => h.js(wc, 'void Notification.requestPermission(); 1'), 'permission'],
      'a sign-in': [(wc) => h.js(wc, 'location.href = "/login"; 1'), 'dialog']
    }
    for (const [what, [ask, kind]] of Object.entries(up)) {
      const C = await h.opens(A, 'window.new')
      await h.inWin(C, 'tab.new', { url: at('/two') })
      const wc = await h.page(C, at('/two'))
      await h.press(wc)
      await ask(wc)
      await h.overlay(C, kind)
      await h.note(C)
      await h.close(C, A)
      await h.freed(C, `the window closed with ${what} up`, A)
    }
  } finally {
    await t.close()
  }
})

await part('L6', 'the last window', async () => {
  const { t, h, A } = await start()
  try {
    await use(h, A, await pin(h, A), false)
    // a test run quits with its last window; the app as people have it stays
    await h.ev(({ app }) => void app.removeAllListeners('window-all-closed').on('window-all-closed', () => undefined))
    await h.note(A)
    await h.close(A)
    await h.freed(A, 'the last window')
  } finally {
    await t.close()
  }
})

await part('L7', 'save panels', async () => {
  const { t, h, A } = await start()
  try {
    const B = await h.opens(A, 'window.new')
    await h.inWin(B, 'tab.new', { url: at('/two') })
    const wc = await h.page(B, at('/two'))
    await h.inWin(A, 'settings.set', { askDownloadLocation: true })
    await h.ev(() => globalThis.__swyr.savePanels(true))
    const open = (n) => until(async () => (await h.ev(() => globalThis.__swyr.savePanels().open.length)) === n, `${n} save panels`)
    const file = async (p) => {
      await h.press(wc)
      await h.js(wc, `location.href = "${p}"; 1`)
    }
    for (const answer of ['save', null]) {
      await file('/file')
      await open(1)
      await h.ev((_e, a) => globalThis.__swyr.answerSavePanel(a), answer)
      await open(0)
    }
    await file('/slow')
    await open(1)
    await file('/slow')
    const listed = async (state) => (await t.state()).downloads.filter((d) => d.state === state)
    const under = await until(async () => { const l = await listed('progressing'); return l.length === 2 && l }, 'two downloads under way')
    for (const d of under) await h.inWin(A, 'downloads.cancel', { id: d.id })
    await until(async () => !(await listed('progressing')).length, 'the downloads to end')
    await h.ev(() => globalThis.__swyr.answerSavePanel(null))
    await open(0)
    await sleep(500)
    for (const w of [A, B]) await h.note(w)
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
  } finally {
    await t.close()
  }
})

/** a window (a private one) whose page asked for these files, with save panels on; the first panel is up */
async function asking(h, A, command, files) {
  const B = await h.opens(A, command)
  await h.inWin(B, 'tab.new', { url: at('/two') })
  const wc = await h.page(B, at('/two'))
  await h.inWin(A, 'settings.set', { askDownloadLocation: true })
  await h.ev(() => globalThis.__swyr.savePanels(true))
  for (const [i, p] of files.entries()) {
    await h.press(wc)
    await h.js(wc, `location.href = "${p}"; 1`)
    await until(async () => (await h.ev(() => globalThis.__swyr.savePanels().log.length)) === i + 1, 'the download to ask')
  }
  assert.deepEqual((await h.panels()).map((p) => p.window), [B], 'one panel is up, on the window')
  for (const w of [A, B]) await h.note(w)
  return B
}

await part('L8', 'closed with a save panel up', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
    await until(() => h.saved() === 1 && !h.hidden().length, 'the saved file')
    assert.deepEqual(await h.panels(), [])
    assert.deepEqual((await t.waitFor((s) => s.downloads[0]?.state === 'completed', 'the row')).downloads.map((d) => path.basename(d.path)), ['leak.bin'])
  } finally {
    await t.close()
  }
})

await part('L9', 'closed with the save panel of a cancelled download up', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/slow'])
    const [d] = (await t.state()).downloads
    await h.inWin(A, 'downloads.cancel', { id: d.id })
    await t.waitFor((s) => s.downloads[0]?.state === 'cancelled', 'the download to end')
    assert.equal((await h.panels()).length, 1, 'the panel stays up')
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
    assert.deepEqual(await h.panels(), [])
    assert.equal((await t.state()).downloads[0].state, 'cancelled')
    assert.deepEqual(h.files(), [])
  } finally {
    await t.close()
  }
})

await part('L10', 'closed with a second download waiting behind the save panel', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file', '/file'])
    await h.close(B, A)
    await h.freed(B, 'the closed window', A)
    await until(() => h.saved() === 1, 'the first file')
    assert.deepEqual((await h.panels()).map((p) => p.window), [0], 'the second one is asked about without a window')
    await h.ev(() => globalThis.__swyr.answerSavePanel('save'))
    await until(() => h.saved() === 2 && !h.hidden().length, 'the second file')
    assert.deepEqual(await h.panels(), [])
  } finally {
    await t.close()
  }
})

await part('L11', 'a private window closed with a save panel up', async () => {
  const { t, h, A } = await start()
  try {
    const V = await asking(h, A, 'window.newIncognito', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    await h.close(V, A)
    await h.freed(V, 'the private window', A)
    await until(() => !h.files().length, 'the file to go')
    assert.deepEqual(await h.panels(), [])
  } finally {
    await t.close()
  }
})

/** the other program's file is there with its own content, and the download beside it; nothing else is left */
function bothThere(folder) {
  const read = (f) => fs.readFileSync(path.join(folder, f), 'utf8')
  assert.deepEqual(fs.readdirSync(folder).sort().map((f) => [f, read(f)]), [['leak (1).bin', 'file'], ['leak.bin', 'of another program']])
}

await part('L12', 'a file put at the suggested path while the panel is up stays', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    fs.writeFileSync(path.join(h.folder, 'leak.bin'), 'of another program')
    await h.close(B, A)
    const s = await t.waitFor((x) => x.downloads[0]?.state === 'completed', 'the download to end')
    bothThere(h.folder)
    assert.equal(s.downloads[0].path, path.join(h.folder, 'leak (1).bin'))
    assert.equal(s.downloads[0].filename, 'leak (1).bin')
  } finally {
    await t.close()
  }
})

await part('L13', 'a file put at the suggested path before the download ends stays', async () => {
  for (const otherDisk of ['', '1']) {
    const { t, h, A } = await start()
    try {
      await h.ev((_e, v) => void (process.env.SWYR_TEST_OTHER_DISK = v), otherDisk)
      const B = await asking(h, A, 'window.new', ['/held'])
      await h.close(B, A)
      await t.waitFor((x) => x.downloads[0]?.state === 'progressing' && x.downloads[0].path === path.join(h.folder, 'leak.bin'), 'the suggested path')
      await until(async () => !(await h.panels()).length, 'the panel to go')
      fs.writeFileSync(path.join(h.folder, 'leak.bin'), 'of another program')
      held.pop()()
      const s = await t.waitFor((x) => x.downloads[0]?.state === 'completed', 'the download to end')
      bothThere(h.folder)
      assert.equal(s.downloads[0].path, path.join(h.folder, 'leak (1).bin'))
    } finally {
      await t.close()
    }
  }
})

await part('L14', 'a file put at the suggested path before a quit stays', async () => {
  const { t, h, A } = await start()
  try {
    // marking the finished file takes a while, so that it is not in its place yet
    await h.ev(() => void (process.env.SWYR_TEST_QUARANTINE = 'slow'))
    const B = await asking(h, A, 'window.new', ['/held'])
    await h.close(B, A)
    await until(async () => !(await h.panels()).length, 'the panel to go')
    held.pop()()
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    fs.writeFileSync(path.join(h.folder, 'leak.bin'), 'of another program')
    assert.equal((await t.state()).downloads[0].state, 'progressing', 'the test came too late')
  } finally {
    await t.close()
  }
  bothThere(h.folder)
})

/** the fs calls of the app that move a hidden file fail as asked: `take`: another program takes the new name just before, so many
 *  times; `keep`: the hidden name cannot be removed, so many times */
const faults = (h, { take = 0, keep = 0 }) =>
  h.ev((_e, [taken, kept]) => {
    const m = process.getBuiltinModule('node:fs')
    const { basename } = process.getBuiltinModule('node:path')
    const hidden = (p) => basename(String(p)).startsWith('.swyr-saving-')
    for (const name of ['linkSync', 'renameSync']) {
      const call = m[name]
      m[name] = (from, to) => {
        if (hidden(from) && !m.existsSync(to) && taken-- > 0) m.writeFileSync(to, 'of another program')
        return call(from, to)
      }
    }
    const unlink = m.unlinkSync
    m.unlinkSync = (p) => {
      if (hidden(p) && m.existsSync(p) && kept-- > 0) throw Object.assign(new Error('not permitted (test)'), { code: 'EPERM' })
      return unlink(p)
    }
  }, [take, keep])
const contents = (folder) => Object.fromEntries(fs.readdirSync(folder).map((f) => [f, fs.readFileSync(path.join(folder, f), 'utf8')]))

await part('L15', 'a file is kept when each free name is taken just before it is moved there', async () => {
  for (const take of [21, 1000]) {
    const { t, h, A } = await start()
    try {
      const B = await asking(h, A, 'window.new', ['/file'])
      await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
      await faults(h, { take })
      await h.close(B, A)
      const [row] = (await t.waitFor((s) => s.downloads[0]?.state !== 'progressing', 'the download to end')).downloads
      const all = Object.entries(contents(h.folder))
      const mine = all.filter(([, text]) => text === 'file').map(([name]) => name)
      assert.equal(mine.length, 1, `${take}: the downloaded file is gone`)
      assert.ok(all.every(([name, text]) => name === mine[0] || text === 'of another program'))
      assert.ok(all.length > 21, `${take}: only ${all.length} files`)
      assert.equal(row.state, 'completed')
      assert.equal(row.path, path.join(h.folder, mine[0]))
      assert.match(mine[0], take === 21 ? /^leak \([0-9a-f]{12}\)\.bin$/ : /^\.swyr-saving-/)
    } finally {
      await t.close()
    }
  }
})

await part('L16', 'a file put at the free name in the downloads folder as swyr quits stays', async () => {
  const { t, h, A } = await start()
  try {
    await h.ev(() => void Object.assign(process.env, { SWYR_TEST_QUARANTINE: 'slow', SWYR_TEST_OTHER_DISK: '1' }))
    const B = await asking(h, A, 'window.new', ['/held'])
    await h.close(B, A)
    await until(async () => !(await h.panels()).length, 'the panel to go')
    await faults(h, { take: 1 })
    held.pop()()
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    assert.equal((await t.state()).downloads[0].state, 'progressing', 'the test came too late')
  } finally {
    await t.close()
  }
  assert.deepEqual(contents(h.folder), { 'leak (1).bin': 'of another program', 'leak (2).bin': 'file' })
})

await part('L17', 'a hidden name that could not be removed at first', async () => {
  const wrong = []
  for (const [then, left] of [['cancel', { 'leak.bin': 'file' }], ['finish', { 'leak.bin': 'file' }], ['quit', { 'leak.bin': 'file' }]]) {
    const { t, h, A } = await start()
    try {
      const B = await asking(h, A, 'window.new', ['/file'])
      await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
      await h.ev(() => void (process.env.SWYR_TEST_QUARANTINE = 'slow'))
      await faults(h, { keep: 1 })
      await h.close(B, A)
      await until(() => h.files().includes('leak.bin'), 'the file in its place')
      const [row] = (await t.state()).downloads
      assert.equal(row.state, 'progressing', 'the test came too late')
      assert.equal(h.hidden().length, 1, 'the hidden name was removed')
      if (then === 'cancel') await h.inWin(A, 'downloads.cancel', { id: row.id })
      if (then !== 'quit') await t.waitFor((s) => s.downloads[0]?.state === 'completed', 'the download to end')
    } finally {
      await t.close()
    }
    try {
      assert.deepEqual(contents(h.folder), left, then)
    } catch (err) {
      wrong.push(`${then}: ${h.files().join(', ')}`)
      if (err.code !== 'ERR_ASSERTION') throw err
    }
  }
  assert.deepEqual(wrong, [])
})

await part('L18', 'a free name beside one that swyr numbered counts on', async () => {
  const { t, h, A } = await start()
  try {
    fs.writeFileSync(path.join(h.folder, 'leak.bin'), 'of another program')
    const B = await asking(h, A, 'window.new', ['/file'])
    assert.equal(path.basename((await h.panels())[0].suggested), 'leak (1).bin')
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    fs.writeFileSync(path.join(h.folder, 'leak (1).bin'), 'of another program')
    await h.close(B, A)
    const s = await t.waitFor((x) => x.downloads[0]?.state === 'completed', 'the download to end')
    assert.deepEqual(contents(h.folder), { 'leak.bin': 'of another program', 'leak (1).bin': 'of another program', 'leak (2).bin': 'file' })
    assert.equal(s.downloads[0].path, path.join(h.folder, 'leak (2).bin'))
  } finally {
    await t.close()
  }
})

await part('L19', 'downloads that lost their window leave room for new ones without a window', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file', '/file', '/file', '/file'])
    await h.close(B, A)
    await until(async () => (await h.panels())[0]?.window === 0, 'the next panel, without a window')
    const log = () => h.ev(() => globalThis.__swyr.savePanels().log)
    const page = await h.page(A, at('/home'))
    // without a page, as an extension's download
    for (let i = 5; i <= 9; i++) {
      await h.ev(({ webContents }, [wc, url]) => webContents.fromId(wc).session.downloadURL(url), [page, at('/file')])
      await until(async () => (await log()).length === i, 'the download to ask')
    }
    assert.deepEqual((await log()).map((x) => x.refused === true), [...Array(8).fill(false), true], 'refused')
    for (let i = 0; i < 7; i++) {
      await until(async () => (await h.panels()).length === 1, 'a panel')
      await h.ev(() => globalThis.__swyr.answerSavePanel('save'))
    }
    await until(() => h.saved() === 8 && !h.hidden().length, 'eight files')
    assert.deepEqual(await h.panels(), [])
  } finally {
    await t.close()
  }
})

await part('L20', 'a private window closed with a save panel up, while another shows its space', async () => {
  const { t, h, A } = await start()
  try {
    const V = await asking(h, A, 'window.newIncognito', ['/file'])
    const V2 = await h.opens(V, 'window.new')
    await h.close(V, A)
    await until(() => h.saved() === 1 && !h.hidden().length, 'the saved file')
    await h.inWin(V2, 'tab.new', { url: at('/two') })
    const wc = await h.page(V2, at('/two'))
    await h.press(wc)
    await h.js(wc, 'location.href = "/file"; 1')
    await until(async () => (await h.panels()).length === 1, 'the panel')
    await h.ev(() => globalThis.__swyr.answerSavePanel('save'))
    await until(() => h.saved() === 2 && !h.hidden().length, 'the file answered with Save')
    await h.close(V2, A)
    await sleep(500)
    assert.deepEqual(contents(h.folder), { 'leak.bin': 'file', 'leak (1).bin': 'file' })
  } finally {
    await t.close()
  }
})

await part('L21', 'a hidden name that could not be removed at first as swyr quits', async () => {
  const left = {}
  for (const otherDisk of ['', '1']) {
    const { t, h, A } = await start()
    try {
      await h.ev((_e, v) => void Object.assign(process.env, { SWYR_TEST_QUARANTINE: 'slow', SWYR_TEST_OTHER_DISK: v }), otherDisk)
      const B = await asking(h, A, 'window.new', ['/held'])
      await h.close(B, A)
      await until(async () => !(await h.panels()).length, 'the panel to go')
      await faults(h, { keep: 1 })
      held.pop()()
      await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
      assert.equal((await t.state()).downloads[0].state, 'progressing', 'the test came too late')
      assert.equal(h.files().length, 1, 'the file was moved before the quit')
    } finally {
      await t.close()
    }
    left[otherDisk ? 'other disk' : 'same disk'] = contents(h.folder)
  }
  // (on another disk it gets a free name in the downloads folder, and its own first name is held)
  assert.deepEqual(left, { 'same disk': { 'leak.bin': 'file' }, 'other disk': { 'leak (1).bin': 'file' } })
})

await part('L22', "a panel's answer that comes before the window has closed", async () => {
  const wrong = []
  for (const page of ['leave', 'stay']) {
    const { t, h, A } = await start()
    try {
      const B = await asking(h, A, 'window.new', ['/file'])
      // from here on the page asks to stay
      await h.js(await h.page(B, at('/two')), 'onbeforeunload = (e) => { e.preventDefault(); e.returnValue = "x" }; 1')
      await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
      const typed = path.join(h.folder, 'typed.bin')
      fs.writeFileSync(typed, 'of another program')
      await h.ev(({ BaseWindow }, [id, p, a]) => {
        globalThis.__swyr.leaveAnswers([a])
        // as the engine ends the panel at a close: answered with what it held, in a later task
        BaseWindow.fromId(id).once('close', () => setImmediate(() => (globalThis.__early = globalThis.__swyr.answerSavePanel(p))))
      }, [B, typed, page])
      if (page === 'leave') await h.close(B, A)
      else await h.inWin(B, 'window.close').catch(() => undefined)
      await t.waitFor((s) => s.downloads[0]?.state === 'completed', 'the download to end')
      assert.equal(await h.ev(() => globalThis.__early), true, 'the answer did not come before the window closed')
      assert.equal((await t.state()).windows.length, page === 'leave' ? 1 : 2)
      const there = JSON.stringify(contents(h.folder))
      if (there !== JSON.stringify({ 'leak.bin': 'file', 'typed.bin': 'of another program' })) wrong.push(`${page}: ${there}`)
    } finally {
      await t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('L23', 'a window closed under the mark of a shutdown that does not come', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
    // (the app keeps the closed window's object while the mark holds, to bring it back: not looked at here)
    await h.close(B, A)
    await until(() => h.saved() === 1 && !h.hidden().length, 'the saved file')
    assert.deepEqual(contents(h.folder), { 'leak.bin': 'file' })
    assert.deepEqual(await h.panels(), [])
  } finally {
    await t.close()
  }
})

await part('L24', 'a file that can run code, kept under its hidden name', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/run'])
    assert.equal((await t.state()).downloads[0].dangerous, true)
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    await faults(h, { take: 1000 })
    await h.close(B, A)
    const [row] = (await t.waitFor((s) => s.downloads[0]?.state === 'completed', 'the download to end')).downloads
    assert.match(row.filename, /^\.swyr-saving-/)
    assert.equal(row.dangerous, true, 'the row does not say that the file can run code')
  } finally {
    await t.close()
  }
})

await part('L25', 'the row of a copy kept under its hidden name as swyr quits', async () => {
  const { t, h, A } = await start()
  const last = path.join(h.folder, '..', `${path.basename(h.folder)}.json`)
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    const [first] = h.hidden()
    await h.ev(() => void Object.assign(process.env, { SWYR_TEST_QUARANTINE: 'slow', SWYR_TEST_OTHER_DISK: '1' }))
    await faults(h, { take: 22 })
    await h.close(B, A)
    // copied and marked under a hidden name, which is then the file's own; it is marked once more there
    const row = await until(async () => { const [d] = (await t.state()).downloads; return d.filename.startsWith('.swyr-saving-') && d }, 'the hidden name of the copy')
    await until(() => !h.files().includes(first.name), 'the first file to go')
    assert.equal(row.state, 'progressing', 'the test came too late')
    // (the other disk's error is one for the first file, which is gone)
    await h.ev(() => void (process.env.SWYR_TEST_OTHER_DISK = ''))
    // the row as it is once the clean-up of the quit has run
    await h.ev(({ app }, f) => void app.once('quit', () => process.getBuiltinModule('node:fs').writeFileSync(f, JSON.stringify(globalThis.__swyr.getState().downloads[0]))), last)
  } finally {
    await t.close()
  }
  const row = JSON.parse(fs.readFileSync(last, 'utf8'))
  fs.unlinkSync(last)
  const mine = Object.entries(contents(h.folder)).filter(([, text]) => text === 'file').map(([name]) => name)
  assert.equal(mine.length, 1, 'the file is there once')
  assert.equal(row.path, path.join(h.folder, mine[0]))
})

/** as the engine ends the panel at a close: answered with what it held, before the window has closed */
const answerAtClose = (h, id, p) =>
  h.ev(({ BaseWindow }, [i, to]) => void BaseWindow.fromId(i).once('close', () => (globalThis.__early = globalThis.__swyr.answerSavePanel(to))), [id, p])
/** the answer in a later task than the close, or than the destruction (no close event) of the window by the quit going ahead */
const answerLater = (h, id, p, destroyed) =>
  h.ev(
    ({ app, BaseWindow }, [i, to, gone]) => {
      const w = BaseWindow.fromId(i)
      const later = () => void setTimeout(() => globalThis.__swyr.answerSavePanel(to), 50)
      if (!gone) return void w.once('close', later)
      // (a quit is first put off for the pages and their last writes)
      app.on('before-quit', (e) => {
        if (e.defaultPrevented || w.isDestroyed()) return
        w.destroy()
        later()
      })
    },
    [id, p, destroyed]
  )

await part('L26', "a panel's answer that comes as its window closes, and a quit", async () => {
  const wrong = []
  for (const [how, answered] of [['quit', true], ['slow quit', true], ['quit, 50 ms later', true], ['quit, destroyed', true], ['shutdown', true], ['shutdown', false]]) {
    const { t, h, A } = await start()
    try {
      const B = await asking(h, A, 'window.new', ['/file'])
      await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
      const typed = path.join(h.folder, 'typed.bin')
      for (const f of [typed, path.join(h.folder, 'leak.bin')]) fs.writeFileSync(f, 'of another program')
      if (how.startsWith('quit,')) await answerLater(h, B, typed, how.endsWith('destroyed'))
      else if (answered) await answerAtClose(h, B, typed)
      if (how === 'shutdown') {
        await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
        await h.close(B, A)
        if (answered) assert.equal(await h.ev(() => globalThis.__early), true, 'the panel was not answered')
      } else if (how === 'slow quit') {
        // stands in for a window that takes a while to close, as one leaving full screen: it is never shown
        await h.ev(({ BrowserWindow }) => void (globalThis.__slow = new BrowserWindow({ show: false })).once('close', (e) => e.preventDefault()))
      }
    } finally {
      await t.close()
    }
    const there = JSON.stringify(contents(h.folder))
    if (there !== JSON.stringify({ 'leak (1).bin': 'file', 'leak.bin': 'of another program', 'typed.bin': 'of another program' })) wrong.push(`${how}, ${answered ? 'answered' : 'no answer'}: ${there}`)
  }
  assert.deepEqual(wrong, [])
})

await part('L27', 'a panel that stays up when its page keeps the window open', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await h.js(await h.page(B, at('/two')), 'onbeforeunload = (e) => { e.preventDefault(); e.returnValue = "x" }; 1')
    await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
    await h.inWin(B, 'window.close').catch(() => undefined)
    await until(async () => (await h.ev(() => globalThis.__swyr.leaveLog())).some((x) => x.asked && !x.leave), 'the page to stay')
    // the time after which an answer does not count as the engine's own any more
    await sleep(5500)
    assert.equal((await h.panels()).length, 1, 'the panel is gone')
    await h.ev((_e, p) => globalThis.__swyr.answerSavePanel(p), path.join(h.folder, 'chosen.bin'))
    await t.waitFor((s) => s.downloads[0]?.state === 'completed', 'the download to end')
    assert.deepEqual(contents(h.folder), { 'chosen.bin': 'file' })
  } finally {
    await t.close()
  }
})

await part('L28', 'the first file is gone while its copy is marked as swyr quits', async () => {
  const { t, h, A } = await start()
  try {
    const B = await asking(h, A, 'window.new', ['/file'])
    await until(() => h.hidden().some((f) => f.text === 'file'), 'the finished file')
    const [first] = h.hidden()
    await h.ev(() => void Object.assign(process.env, { SWYR_TEST_QUARANTINE: 'slow', SWYR_TEST_OTHER_DISK: '1' }))
    await h.close(B, A)
    await until(() => h.hidden().filter((f) => f.text === 'file').length === 2, 'the copy')
    fs.unlinkSync(path.join(h.folder, first.name))
    await h.ev(() => void (process.env.SWYR_TEST_OTHER_DISK = ''))
  } finally {
    await t.close()
  }
  assert.deepEqual(contents(h.folder), { 'leak.bin': 'file' })
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`window-leak: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('window-leak: all parts passed')
