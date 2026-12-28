// Each regular window has its own unpinned tabs; pinned tabs and favorites are the same in every window. Hidden
// launches, local pages:
//   W1  a new window (File menu, Dock menu, the program started a second time) has no unpinned tab but its new tab; the
//       first window keeps its tabs and its selection. A second start that names a file opens the file, and no window
//   W2  tabs opened, selected, sent somewhere and closed in one window change nothing in the other, both ways; a tab
//       selected by its id from the other window (tab.activate) shows in the window it is in
//   W3  pinned tabs and favorites are listed in both windows; one shown in both has a page of its own in each, and each
//       window's address goes by its own page; one the other window has not loaded, unpinned, is a tab of the window
//       that unpinned it
//   W4  a window closed beside another sends its tabs to the archive (Reopen Closed Tab brings one back where it is asked
//       for); the last window's tabs stay for the next window
//   W5  quit and start again: both windows, each with its own tabs and the tab it showed; after a crash each with its tabs
//   W6  a state file of a version whose windows shared one list: every tab is in the front window, none is lost
//   W7  quit and start again with a favorite on screen: it is on screen again
//   W8  the same with two windows: a favorite in one and an own tab in the other, both ways, a pinned tab in one and a
//       favorite in the other, and the same favorite in both
//   B1  a pinned tab or favorite another window has loaded stays shared when unpinned here, whatever its page there is
//       like: what was typed there stays (also on a page with no beforeunload handler), nobody is asked, no window
//       changes, and a notice says what to do; the other window closed, or a favorite unloaded, it goes through
//   B2  Keyboard Shortcuts, Settings, Library, History, Archive, Extensions and Styles opened in one window leave the
//       tab another window has on that page alone
//   B3  the same for the Welcome Guide
//   R1  one page at a time writes the address and title kept for a pinned tab two windows have loaded
//   V1  a blank window keeps the page of a pinned tab, a favorite or a pane of a pinned split picked in its command bar
//       while it shows another tab, and keeps the tab shared; unpinned in the blank window, a tab no other window has
//       loaded goes on in a regular window, but not after the person used its page there, until that is loaded again
//   V2  with no regular window open, a tab the last one left is not offered in a blank or a private window's command bar;
//       selected by its id from the blank one, it opens a regular window that has all of those tabs
//   V3  in a regular, a blank and a private window, a second one on the private space, and one on a space of a second
//       profile: the command bar's list of open tabs is the window's own tabs, pinned tabs and favorites, and each row of
//       it, picked, shows the tab in that window (WINTABS_TABLE=1 prints the table)
//   V4  the same refusal in a blank window, for a tab two regular windows have loaded
//   V5  a window closed beside another while a shutdown is announced keeps its tabs; selected by their id from the other
//       window or a blank one, they show in the regular window that is open
//   V6  a pinned split of which another window has one page: Unpin, a move to Today and a move to a space of another
//       profile are refused, also with text on a page without a beforeunload handler; without that window they are not
//   V7  the same for a pinned tab put into a split of a window's own list
//   V8  the notice comes when the command bar closes, and at once in place of the find bar; Unpin chosen in the command
//       bar shows it too
//   V9  two windows unpin the same tab at the same time: it goes to one, and the other says that it changed
//   V10 a tab moved to another profile's space, or put into a pinned split of one, while its page asks: the tab is pinned
//       and opened in the other window meanwhile, or the split's tab is unpinned; both are refused, and that page stays
//   I1  the icon of a pinned tab two windows have on two hosts: each window shows its own page's, and the icon and host
//       kept for the tab are those of the window that writes
//   I2  a new icon in the window that does not write shows there with nothing else happening, and is not kept
//   I3  a move to a third host in that window leaves the icon kept for the tab, also after going back
//   I4  a reload and an address change within the page, on the same host, keep the icon in both windows
//   I5  the window that writes closes (a regular one, then a blank one, then with a page that has no icon in the other):
//       the tab takes over the other page's icon and host together
//   I6  http and https of one host and port: a page that names no usable icon goes by the tab's, and keeps it at the takeover
//   I7  a window that wrote a pinned tab is not noted for it any more once it closed, whether another window has the tab
//       loaded or not
//   I8  I2 in two private windows, whose icons are kept inline
//   L1  an address open in another window, picked in the command bar by a word of its title or typed in full, for a new
//       tab and for the current one, opens in the window asked; the other window keeps its tab in front and its tabs, and
//       does not come forward. A tab of the window asked is still switched to
//   L2  the same for a pinned tab and a favorite, from the command bar and the sidebar: the window asked shows its own page
//   L3  the same for an address from outside the app: it opens in the window in front, also when the other one has it open
//   L4  the same for an entry under Played earlier in the Library
//   L5  the same for a bookmark, a visit in History, a link in a page and a note
//   M1  a pinned tab plays out of sight in one window while the other shows it on another page: the media bar of the
//       first has the title and icon of the page that plays, also after that page changes its title
//   M2  what starts to play there is listed under Played earlier in the Library with its own address, title and icon, and
//       the other page's entry stays
//   M3  the tab plays a page in each window: the Library has a row for each, with its own address, title and icon
// The second start is a `second-instance` event sent to the app, not a second process, the File and Dock menu clicks are
// calls of the menu items, the shutdown is the event
// alone, and which window has the focus is a stand-in (isFocused, focus, a `focus` event sent to it): hidden windows
// never get it.
// WINTABS_ONLY=W3[,W4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('window-own-tabs', 12)
const only = (process.env.WINTABS_ONLY || '').split(',').filter(Boolean)
const failed = []
const ELSEWHERE = 'This tab is also open elsewhere. Close every other window that has it open first'
const FAVORITE = 'This favorite is also open in another window. Finish there, then choose Unload'
const CHANGED = 'This tab was changed in another window'
const RELOAD = 'This page was used since it loaded. Reload it, then move the tab'

/** two seconds of a tone (8 kHz, 8-bit mono); test runs keep every page muted */
const TONE = (() => {
  const n = 16000
  const b = Buffer.alloc(44 + n)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(8000, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(60 * Math.sin((i / 8000) * 2 * Math.PI * 440))
  return b
})()

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  if (req.url === '/tone.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': TONE.length })
    return res.end(TONE)
  }
  if (req.url.endsWith('.svg')) {
    res.writeHead(200, { 'content-type': 'image/svg+xml' })
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>')
  }
  if (req.url.startsWith('/song')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(`<!doctype html><title>${name}</title><link rel="icon" href="${req.url}.svg"><p>${name}</p><audio src="/tone.wav" loop></audio>`)
  }
  const stay = req.url.startsWith('/draft') ? '<script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = "x" }</script>' : ''
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><p>${name}</p><textarea></textarea>${stay}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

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

/** helpers bound to one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (id) => (await t.state()).windows.find((w) => w.id === id),
    /** the address of the page a window shows; '' for none */
    page: (id) =>
      ev(({ BaseWindow }, i) => {
        const urls = BaseWindow.fromId(i).contentView.children.map((v) => v.webContents?.getURL() ?? '')
        return urls.find((u) => /^(http|swyr:..newtab)/.test(u)) ?? ''
      }, id),
    /** the ids of the loaded pages on this address, and a script run in one */
    pagesOn: (url) => ev(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).map((w) => w.id), url),
    js: (wc, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c), [wc, code]),
    /** the id of the page a window has on screen */
    wcOf: (id) => ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((w) => w && /^(http|swyr:..newtab)/.test(w.getURL()))?.id, id),
    item: async (id) => (await t.state()).items.find((i) => i.id === id),
    /** a press in a page, as a person's: only then may it ask to stay */
    press: async (wc) => {
      await ev(({ webContents }, i) => {
        for (const type of ['mouseDown', 'mouseUp']) webContents.fromId(i).sendInputEvent({ type, x: 60, y: 60, button: 'left', clickCount: 1 })
      }, wc)
      await sleep(300)
    },
    /** text typed in a page, after a press in it */
    async type(wc, text) {
      await h.press(wc)
      await h.js(wc, `document.querySelector('textarea').value = ${JSON.stringify(text)}; 1`)
    },
    notice: async (w) => {
      const o = (await h.win(w)).overlay
      return o?.kind === 'toast' ? o.message : undefined
    },
    /** what every window shows and has loaded, and where every tab is */
    async everything() {
      const s = await t.state()
      return {
        windows: s.windows.map((w) => [w.id, w.activeItemId, [...w.loaded].sort()]),
        items: s.items.map((i) => [i.id, i.section, i.parentId, i.windowKey, i.blankWindow, i.spaceId, i.url]),
        text: await ev(({ webContents }) => Promise.all(webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith('http')).map(async (w) => [w.id, await w.executeJavaScript(`document.querySelector('textarea')?.value ?? ''`)]))),
        asked: (await ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.asked).length
      }
    },
    /** a command that is refused: false, nothing changed in any window, nobody asked, and the notice in window w */
    async refused(w, command, payload, why) {
      // (an answer waits, so a question would not go unseen)
      await ev(() => globalThis.__swyr.leaveAnswers(['leave', 'leave']))
      const before = await h.everything()
      const { section } = await h.item(payload.itemId ?? payload.id)
      assert.equal(await h.inWin(w, command, payload), false, `${command} was not refused`)
      assert.equal(await h.notice(w), why ?? (section === 'favorites' ? FAVORITE : ELSEWHERE), `${command}: the notice`)
      await sleep(500)
      assert.deepEqual(await h.everything(), before, `${command}: something changed`)
      await ev(() => globalThis.__swyr.leaveAnswers([]))
    },
    /** the ids of the tabs a window's command bar offers (its list of open tabs, Cmd+Shift+A), which stays open */
    async offered(id) {
      await h.inWin(id, 'commandbar.open', { mode: 'tabs' })
      const rows = () => ev((_e, i) => globalThis.__swyr.overlayEvalIn(i, `[...document.querySelectorAll('[data-cmd-row][data-kind="tab"]')].map((e) => e.dataset.value.slice(4))`), id)
      const count = () => ev((_e, i) => globalThis.__swyr.overlayEvalIn(i, `parseInt(document.querySelector('[data-cb-mode="tabs"]')?.textContent ?? '-1')`), id)
      return until(async () => {
        const [list, n] = [await rows(), await count()]
        return n >= 0 && list.length === n && list
      }, 'the rows of the command bar')
    },
    /** a click on a tab's row in a window's command bar */
    async pick(id, item) {
      assert.ok((await h.offered(id)).includes(item), 'the command bar does not offer the tab')
      await ev((_e, [i, x]) => globalThis.__swyr.overlayEvalIn(i, `document.querySelector('[data-cmd-row][data-value="tab:${x}"]').click()`), [id, item])
      await until(async () => (await h.win(id)).overlay?.kind !== 'commandbar', 'the command bar to close')
    },
    /** what a window's sidebar lists, section by section, and its address field */
    bar: async (id) =>
      JSON.parse(
        await ev(
          (_e, i) =>
            globalThis.__swyr.shellEvalIn(
              i,
              `JSON.stringify({
                today: [...document.querySelectorAll('[data-section="today"] [data-item-id]')].map((e) => e.dataset.itemId),
                all: [...document.querySelectorAll('[data-item-id]')].map((e) => e.dataset.itemId),
                field: document.querySelector('[data-testid="url-field"]')?.title ?? ''
              })`
            ),
          id
        )
      ),
    /** the window's Today list is exactly these tabs */
    async lists(id, ids, why) {
      let seen
      await until(async () => JSON.stringify((seen = (await h.bar(id)).today)) === JSON.stringify(ids), 'the list', 4000).catch(() => {
        throw new Error(`${why}: the window lists ${JSON.stringify(seen)}, not ${JSON.stringify(ids)}`)
      })
    },
    /** the window shows this item on this address, and says so */
    async shows(id, item, url, why) {
      let seen
      await until(async () => {
        seen = { active: (await h.win(id))?.activeItemId, page: await h.page(id), field: (await h.bar(id)).field }
        return seen.active === item && seen.page === url && seen.field === url
      }, 'the page').catch(() => {
        throw new Error(`${why}: ${JSON.stringify(seen)}, not ${item} on ${url}`)
      })
    },
    async other(id) {
      const s = await t.waitFor((x) => x.windows.length === 2, 'two windows')
      return s.windows.find((w) => w.id !== id).id
    },
    /** File > New Window; resolves its id and its new tab */
    async newWindow(from) {
      await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
      const id = await h.other(from)
      const tab = await until(async () => (await h.win(id)).activeItemId, 'the tab it shows')
      return { id, tab }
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
/** a launch with one window holding two tabs, the second selected */
async function start(opts = {}) {
  const t = await launch(opts)
  const h = bind(t)
  const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
  const one = await h.inWin(A, 'tab.new', { url: at('/one') })
  const two = await h.inWin(A, 'tab.new', { url: at('/two') })
  await h.shows(A, two, at('/two'), 'the first window')
  await h.lists(A, [one, two], 'the first window')
  return { t, h, A, one, two }
}

await part('W1', 'a new window starts fresh', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const ways = {
      'the File menu': () => h.ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click()),
      'the Dock menu': () => h.ev(({ app }) => app.dock.getMenu().items.find((i) => i.label === 'New Window').click()),
      'a second start': () => h.ev(({ app }) => void app.emit('second-instance', {}, ['swyr'], '/'))
    }
    for (const [way, open] of Object.entries(ways)) {
      await open()
      const B = await h.other(A)
      const tab = await until(async () => (await h.win(B)).activeItemId, `a tab in the window from ${way}`)
      assert.equal((await t.state()).items.find((i) => i.id === tab).url, 'swyr://newtab', `the window from ${way} does not show a new tab`)
      await h.lists(B, [tab], `the window from ${way}`)
      await until(async () => (await h.page(B)).startsWith('swyr://newtab'), `the new tab page in the window from ${way}`)
      await h.lists(A, [one, two], 'the first window')
      await h.shows(A, two, at('/two'), 'the first window')
      await h.inWin(B, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'one window')
    }
    assert.equal((await t.state()).archive.length, 0, 'an empty new tab went to the archive')
    await h.lists(A, [one, two], 'the first window')
    const file = path.join(tmpDir('swyr-wintabs-file-'), 'page.html')
    fs.writeFileSync(file, '<!doctype html><title>a file</title>')
    await h.ev(({ app }, [f, d]) => void app.emit('second-instance', {}, ['swyr', f], d), [path.basename(file), path.dirname(file)])
    await t.waitFor((s) => s.items.some((i) => i.title === 'a file'), 'the file in a tab')
    assert.equal((await t.state()).windows.length, 1, 'a window opened for the file')
    // the file the first start was given too
    await h.ev(({ app }, f) => {
      process.argv[1] = f
      app.emit('second-instance', {}, ['swyr', f], '/')
    }, file)
    await t.waitFor((s) => s.items.filter((i) => i.title === 'a file').length === 2, 'the file of the first start in a tab')
    assert.equal((await t.state()).windows.length, 1, 'a window opened for the file of the first start')
  } finally {
    await t.close()
  }
})

await part('W2', 'tabs of one window leave the other alone', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const { id: B, tab: blank } = await h.newWindow(A)
    const three = await h.inWin(B, 'tab.new', { url: at('/three') })
    const four = await h.inWin(B, 'tab.new', { url: at('/four') })
    await h.shows(B, four, at('/four'), 'the second window')
    await h.lists(B, [blank, three, four], 'the second window')
    const calm = async (id, item, url, ids, why) => {
      await h.lists(id, ids, why)
      await h.shows(id, item, url, why)
    }
    await calm(A, two, at('/two'), [one, two], 'the first window after tabs opened in the second')
    await h.inWin(B, 'tab.activate', { id: three })
    await h.inWin(B, 'tab.navigate', { url: at('/moved') })
    await h.shows(B, three, at('/moved'), 'the second window')
    await calm(A, two, at('/two'), [one, two], 'the first window after the second selected and moved a tab')
    await h.inWin(B, 'tab.close', { id: three })
    await h.lists(B, [blank, four], 'the second window')
    await calm(A, two, at('/two'), [one, two], 'the first window after the second closed a tab')
    await h.shows(B, four, at('/four'), 'the second window once its tab closed')
    await h.inWin(B, 'tab.activate', { id: four })
    // and the other way round
    const five = await h.inWin(A, 'tab.new', { url: at('/five') })
    await h.inWin(A, 'tab.navigate', { url: at('/six') })
    await h.shows(A, five, at('/six'), 'the first window')
    await calm(B, four, at('/four'), [blank, four], 'the second window after the first opened and moved a tab')
    await h.inWin(A, 'tab.close', { id: five })
    await h.inWin(A, 'tab.activate', { id: one })
    await h.shows(A, one, at('/one'), 'the first window')
    await calm(B, four, at('/four'), [blank, four], 'the second window after the first closed and selected a tab')
    // Next Tab and Archive All Today Tabs keep to the window
    for (let i = 0; i < 3; i++) {
      await h.inWin(B, 'tab.next')
      assert.ok([blank, four].includes((await h.win(B)).activeItemId), 'Next Tab left the window')
    }
    // tab.activate with the id of a tab of the other window: that window shows it, this one stays
    const front = (await h.win(B)).activeItemId
    assert.equal(await h.inWin(B, 'tab.activate', { id: two }), true)
    await h.shows(A, two, at('/two'), 'the window the tab is in')
    assert.equal((await h.win(B)).activeItemId, front, 'the window that asked changed its tab')
    await h.lists(B, [blank, four], 'the window that asked')
    // the tab's window comes forward when the person is in the one that asked, and only then
    await h.ev(({ BaseWindow }) => {
      globalThis.__raised = []
      for (const w of BaseWindow.getAllWindows()) {
        w.isVisible = () => true
        w.isFocused = () => globalThis.__front === w.id
        w.focus = () => globalThis.__raised.push(w.id)
      }
    })
    for (const [there, raised] of [[true, [A]], [false, []]]) {
      await h.ev((_e, i) => {
        globalThis.__front = i
        globalThis.__raised = []
      }, there ? B : 0)
      await h.inWin(A, 'tab.activate', { id: one })
      await h.inWin(B, 'tab.activate', { id: two })
      await h.shows(A, two, at('/two'), 'the window the tab is in')
      assert.deepEqual(await h.ev(() => globalThis.__raised), raised, there ? 'the window did not come forward' : 'the window came forward with nobody there')
    }
    await h.inWin(B, 'tab.archiveAllToday')
    await h.lists(B, [], 'the second window')
    await calm(A, two, at('/two'), [one, two], 'the first window after Archive All in the second')
  } finally {
    await t.close()
  }
})

await part('W3', 'pinned tabs and favorites are shared', async () => {
  const { t, h, A, one, two } = await start()
  try {
    let pin = await h.inWin(A, 'tab.new', { url: at('/pin') })
    await h.inWin(A, 'tab.pin', { id: pin })
    const fav = await h.inWin(A, 'tab.new', { url: at('/fav') })
    await h.inWin(A, 'tab.favorite', { id: fav })
    const { id: B, tab: blank } = await h.newWindow(A)
    for (const w of [A, B]) {
      // (a new window's sidebar is drawn a moment after the window is there)
      const { today } = await until(async () => {
        const bar = await h.bar(w)
        return bar.all.includes(pin) && bar.all.includes(fav) && bar
      }, 'a window to list the pinned tab and the favorite', 4000)
      assert.ok(!today.includes(pin) && !today.includes(fav))
    }
    for (const [item, name] of [[pin, 'pin'], [fav, 'fav']]) {
      await h.inWin(A, 'tab.activate', { id: item })
      await h.shows(A, item, at('/' + name), 'the first window')
      await h.inWin(B, 'tab.activate', { id: item })
      await h.shows(B, item, at('/' + name), 'the second window')
      await h.shows(A, item, at('/' + name), 'the first window, once the second shows the tab too')
      await h.inWin(B, 'tab.navigate', { url: at(`/${name}away`) })
      await h.shows(B, item, at(`/${name}away`), 'the window that moved it')
      await h.shows(A, item, at('/' + name), 'the other window')
      assert.equal(await h.inWin(A, 'page.copyUrl'), at('/' + name))
      for (const [w, url] of [[A, at('/' + name)], [B, at(`/${name}away`)]]) {
        assert.equal(await h.inWin(w, 'item.copyUrl', { id: item }), url, 'Copy URL in a row menu')
        const copy = await h.inWin(w, 'tab.duplicate', { id: item })
        await h.shows(w, copy, url, 'the duplicate, in the window it was made in')
        await h.inWin(w, 'tab.close', { id: copy })
        await h.inWin(w, 'tab.activate', { id: item })
      }
    }
    // a third window goes elsewhere in the favorite and closes: this one keeps its address, and goes on
    const C = (await t.state()).windows.map((w) => w.id)
    await h.ev(({ app }) => void app.emit('second-instance', {}, ['swyr'], '/'))
    const third = (await t.waitFor((s) => s.windows.length === 3, 'three windows')).windows.find((w) => !C.includes(w.id)).id
    await h.inWin(third, 'tab.activate', { id: fav })
    await h.inWin(third, 'tab.navigate', { url: at('/last') })
    await h.shows(third, fav, at('/last'), 'the third window')
    await h.inWin(third, 'window.close')
    await t.waitFor((s) => s.windows.length === 2, 'two windows')
    await h.shows(A, fav, at('/fav'), 'the first window after the third closed')
    await h.shows(B, fav, at('/favaway'), 'the second window after the third closed')
    await h.inWin(A, 'tab.navigate', { url: at('/on') })
    await h.shows(A, fav, at('/on'), 'the first window, sent on')
    await until(async () => (await h.item(fav)).url === at('/on'), 'the address kept for the favorite')
    // unpinned in the second window, the only one that has it loaded: its tab
    pin = await h.inWin(B, 'tab.new', { url: at('/pin2'), section: 'pinned' })
    await until(async () => (await h.bar(A)).all.includes(pin), 'the pinned tab in the first window')
    assert.equal(await h.inWin(B, 'tab.unpin', { id: pin }), true)
    await h.lists(B, [blank, pin], 'the window that unpinned it')
    await h.lists(A, [one, two], 'the other window')
    await until(async () => !(await h.bar(A)).all.includes(pin), 'the other window to list it no more', 4000)
    // pinned again: back in both
    await h.inWin(B, 'tab.pin', { id: pin })
    await until(async () => (await h.bar(A)).all.includes(pin), 'the pinned tab in the other window')
    await h.lists(B, [blank], 'the window that pinned it')
  } finally {
    await t.close()
  }
})

await part('W4', 'closing a window', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    const three = await h.inWin(B, 'tab.new', { url: at('/three') })
    await h.shows(B, three, at('/three'), 'the second window')
    const key = (await h.win(B)).windowKey
    await h.inWin(B, 'window.close')
    let s = await t.waitFor((x) => x.windows.length === 1, 'one window')
    assert.ok(!s.items.some((i) => i.id === three), 'a tab of the closed window is still open')
    assert.deepEqual(s.archive.map((a) => [a.item.id, a.reason, a.item.windowKey]), [[three, 'closed', key]])
    await h.lists(A, [one, two], 'the first window')
    await h.shows(A, two, at('/two'), 'the first window')
    const back = await h.inWin(A, 'tab.reopen')
    await h.lists(A, [one, two, back], 'the window that reopened it')
    await h.shows(A, back, at('/three'), 'the window that reopened it')
    // the last regular window (a private one stays open): its tabs wait for the next one
    const priv = await t.dispatch('window.newIncognito', {})
    await h.inWin(A, 'window.close')
    s = await t.waitFor((x) => x.windows.length === 1 && x.windows[0].id === priv, 'the private window alone')
    assert.deepEqual(s.items.filter((i) => [one, two, back].includes(i.id)).length, 3, 'the last window lost tabs')
    assert.equal(s.archive.length, 0)
    await h.ev(({ app }) => void app.emit('second-instance', {}, ['swyr'], '/'))
    const C = await h.other(priv)
    await h.lists(C, [one, two, back], 'the next window')
    assert.equal((await h.win(C)).activeItemId, back)
  } finally {
    await t.close()
  }
})

await part('W5', 'both windows come back with their own tabs', async () => {
  for (const how of ['quit', 'killed']) {
    const userData = tmpDir('swyr-wintabs-')
    const { t, h, A, one, two } = await start({ userData })
    let three, four, blank
    try {
      const second = await h.newWindow(A)
      blank = second.tab
      three = await h.inWin(second.id, 'tab.new', { url: at('/three') })
      four = await h.inWin(second.id, 'tab.new', { url: at('/four') })
      await h.shows(second.id, four, at('/four'), 'the second window')
      await h.inWin(second.id, 'tab.activate', { id: three })
      await h.inWin(A, 'tab.activate', { id: one })
      await h.shows(A, one, at('/one'), 'the first window')
      await h.shows(second.id, three, at('/three'), 'the second window')
      if (how === 'killed') {
        // (state.json is written shortly after a change)
        await sleep(2500)
        t.expectExit('killed')
        t.app.process().kill('SIGKILL')
        await until(() => t.exit, 'the app to end')
      }
    } finally {
      await t.close({ keepProfile: true })
    }
    const t2 = await launch({ userData })
    const h2 = bind(t2)
    try {
      const s = await t2.waitFor((x) => x.windows?.length === 2, `two windows (${how})`)
      const holds = (id) => s.windows.find((w) => w.windowKey === s.items.find((i) => i.id === id)?.windowKey)
      const [a, b] = [holds(one), holds(three)]
      assert.ok(a && b && a !== b, `the tabs are not in two windows (${how})`)
      await h2.lists(a.id, [one, two], `the first window (${how})`)
      await h2.lists(b.id, [blank, three, four], `the second window (${how})`)
      assert.equal(s.archive.length, 0, `tabs went to the archive (${how})`)
      if (how === 'quit') {
        await h2.shows(a.id, one, at('/one'), 'the first window')
        await h2.shows(b.id, three, at('/three'), 'the second window')
      }
    } finally {
      await t2.close()
    }
  }
})

await part('W6', 'a state file of the version before', async () => {
  const userData = tmpDir('swyr-wintabs-')
  const { t, h, A, one, two } = await start({ userData })
  const file = path.join(userData, 'state.json')
  let pin
  try {
    pin = await h.inWin(A, 'tab.new', { url: at('/pin') })
    await h.inWin(A, 'tab.pin', { id: pin })
    await h.inWin(A, 'split.add', { url: at('/pane') })
    await h.inWin(A, 'tab.activate', { id: two })
    await h.inWin(A, 'split.add', { url: at('/side') })
    await h.newWindow(A)
  } finally {
    await t.close()
  }
  // as 7d282e8 writes it: no item and no window has a key, and both windows show tabs of the one list
  const old = JSON.parse(fs.readFileSync(file, 'utf8'))
  old.items = old.items.filter((i) => i.url !== 'swyr://newtab')
  for (const i of old.items) delete i.windowKey
  assert.equal(old.settings.windows.length, 2)
  const split = old.items.find((i) => i.kind === 'split' && i.section === 'today').id
  old.settings.windows = old.settings.windows.map(({ bounds, spaceId }, i) => ({ bounds, spaceId, activeItemId: i ? one : split }))
  fs.writeFileSync(file, JSON.stringify(old))
  const t2 = await launch({ userData })
  const h2 = bind(t2)
  try {
    const s = await t2.waitFor((x) => x.windows?.length === 2, 'two windows')
    for (const i of old.items) assert.ok(s.items.some((x) => x.id === i.id && x.section === i.section && x.parentId === i.parentId), 'lost or moved: ' + i.url)
    const front = s.windows.find((w) => w.activeItemId === split)?.id
    assert.ok(front, 'the front window does not show the tab it had')
    const rest = s.windows.find((w) => w.id !== front)
    await h2.lists(front, [one, split], 'the front window')
    await until(async () => (await h2.page(rest.id)).startsWith('swyr://newtab'), 'a new tab in the other window')
    await h2.lists(rest.id, [(await h2.win(rest.id)).activeItemId], 'the other window')
    assert.equal(s.items.length, old.items.length + 1, 'the items there are not the old ones and the new tab')
  } finally {
    await t2.close()
  }
})

await part('W7', 'a favorite on screen comes back', async () => {
  const userData = tmpDir('swyr-wintabs-')
  const { t, h, A, one, two } = await start({ userData })
  let fav
  try {
    fav = await h.inWin(A, 'tab.new', { url: at('/fav'), section: 'favorites' })
    await h.shows(A, fav, at('/fav'), 'the window before the restart')
  } finally {
    await t.close({ keepProfile: true })
  }
  const t2 = await launch({ userData })
  const h2 = bind(t2)
  try {
    const { id } = (await t2.waitFor((x) => x.windows?.length === 1, 'the window')).windows[0]
    await h2.shows(id, fav, at('/fav'), 'the window after the restart')
    await h2.lists(id, [one, two], 'the window after the restart')
  } finally {
    await t2.close()
  }
})

await part('W8', 'two windows come back on the favorite, pinned tab or own tab each showed', async () => {
  const userData = tmpDir('swyr-wintabs-')
  const first = await start({ userData })
  let { t, h } = first
  let ids = [first.A]
  const { one, two } = first
  try {
    const second = await h.newWindow(first.A)
    ids.push(second.id)
    const keys = (await t.state()).windows.map((w) => [w.id, w.windowKey])
    const [keyA, keyB] = ids.map((id) => keys.find(([x]) => x === id)[1])
    const three = await h.inWin(second.id, 'tab.new', { url: at('/three') })
    const fav = await h.inWin(first.A, 'tab.new', { url: at('/fav'), section: 'favorites' })
    const pin = await h.inWin(first.A, 'tab.new', { url: at('/pin'), section: 'pinned' })
    const url = { [one]: '/one', [three]: '/three', [fav]: '/fav', [pin]: '/pin' }
    const wrong = []
    for (const [what, a, b] of [
      ['a favorite and an own tab', fav, three],
      ['an own tab and a favorite', one, fav],
      ['a pinned tab and a favorite', pin, fav],
      ['the same favorite', fav, fav]
    ]) {
      const each = [[0, a, 'the first window'], [1, b, 'the second window']]
      for (const [i, item] of each) await h.inWin(ids[i], 'tab.activate', { id: item })
      for (const [i, item, name] of each) await h.shows(ids[i], item, at(url[item]), `${name} before the restart (${what})`)
      await t.close({ keepProfile: true })
      t = await launch({ userData })
      h = bind(t)
      const s = await t.waitFor((x) => x.windows?.length === 2, `two windows (${what})`)
      ids = [keyA, keyB].map((key) => s.windows.find((w) => w.windowKey === key)?.id)
      for (const [i, item, name] of each) await h.shows(ids[i], item, at(url[item]), `${name} after the restart (${what})`).catch((err) => wrong.push(err.message))
      assert.notEqual(await h.wcOf(ids[0]), await h.wcOf(ids[1]), `both windows have one page (${what})`)
      await h.lists(ids[0], [one, two], `the first window (${what})`)
      await h.lists(ids[1], [second.tab, three], `the second window (${what})`)
    }
    assert.deepEqual(wrong, [])
  } finally {
    await t.close()
  }
})

await part('B1', 'a tab another window has loaded stays shared', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const { id: B, tab: blank } = await h.newWindow(A)
    const pages = []
    // a page that would object to closing, and one that would not; shown in the other window, and hidden there
    for (const [name, section, command] of [['plain', 'pinned', 'tab.unpin'], ['draft', 'pinned', 'tab.unpin'], ['plainfav', 'favorites', 'tab.unfavorite'], ['draftfav', 'favorites', 'tab.unfavorite']]) {
      const url = at('/' + name)
      const id = await h.inWin(A, 'tab.new', { url, section })
      await h.shows(A, id, url, 'the first window')
      await h.inWin(B, 'tab.activate', { id })
      await h.shows(B, id, url, 'the second window')
      const wc = await h.wcOf(B)
      await h.type(wc, 'typed in ' + name)
      await h.refused(A, command, { id })
      await h.inWin(B, 'tab.activate', { id: blank })
      await sleep(300)
      await h.refused(A, command, { id })
      await h.refused(A, 'tab.move', { itemId: id, section: 'today' })
      await h.refused(A, 'tab.togglePin', { id })
      if (section === 'favorites') await h.refused(A, 'tab.favorite', { id, toggle: true })
      assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed in ' + name)
      pages.push({ id, command, wc })
    }
    // a favorite closed is unloaded in every window: then it can go
    const { id: fav } = pages[2]
    await h.ev(() => globalThis.__swyr.leaveAnswers(['leave', 'leave']))
    await h.inWin(B, 'tab.close', { id: fav })
    await until(async () => (await t.state()).windows.every((w) => !w.loaded.includes(fav)), 'the favorite to be unloaded')
    assert.equal(await h.inWin(A, 'tab.unfavorite', { id: fav }), true)
    await h.lists(A, [one, two, fav], 'the window that took it out of Favorites')
    // the other window closed, the rest can go
    await h.ev(() => globalThis.__swyr.leaveAnswers(['leave', 'leave', 'leave', 'leave']))
    await h.inWin(B, 'window.close')
    await t.waitFor((x) => x.windows.length === 1, 'the second window closed')
    const mine = [one, two, fav]
    for (const { id, command } of pages.filter((p) => p.id !== fav)) {
      assert.equal(await h.inWin(A, command, { id }), true)
      mine.push(id)
      await h.lists(A, mine, 'the window that unpinned it')
    }
  } finally {
    await t.close()
  }
})

/** a page of swyr's own opened by its command in both windows: each has its own tab on it */
async function ownInEach(h, t, A, B, command, base, again = base) {
  const mine = (w, s) => s.windows.find((x) => x.id === w).activeItemId
  await h.inWin(A, command)
  let s = await t.waitFor((x) => x.items.find((i) => i.id === mine(A, x))?.url.startsWith(base), `${command} in the first window`)
  const first = mine(A, s)
  // (the page adds a slash to its address once it is there)
  const address = (x) => x.items.find((i) => i.id === first).url.replace(/\/$/, '')
  const before = address(s)
  await h.inWin(B, command === 'settings.open' ? 'shortcuts.open' : command)
  await sleep(500)
  s = await t.state()
  const second = mine(B, s)
  assert.ok(second && second !== first && s.items.find((i) => i.id === second).url.startsWith(again), `${command}: the second window shows ${s.items.find((i) => i.id === second)?.url}`)
  assert.equal(address(s), before, `${command}: the tab of the first window was sent elsewhere`)
  assert.equal(mine(A, s), first, `${command}: the first window went to another tab`)
  // asked for again, the tab of this window is used
  await h.inWin(B, command)
  assert.equal(mine(B, await t.state()), second, `${command}: a second tab in the same window`)
}

await part('B2', 'pages of the app open in the window asked', async () => {
  const { t, h, A } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    await ownInEach(h, t, A, B, 'settings.open', 'swyr://settings')
    for (const [command, base] of [['library.open', 'swyr://library'], ['history.open', 'swyr://history'], ['archive.open', 'swyr://archive'], ['extensions.open', 'swyr://extensions'], ['style.open', 'swyr://styles']]) await ownInEach(h, t, A, B, command, base)
  } finally {
    await t.close()
  }
})

await part('B3', 'the Welcome Guide opens in the window asked', async () => {
  const { t, h, A } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    await ownInEach(h, t, A, B, 'onboarding.open', 'swyr://onboarding')
  } finally {
    await t.close()
  }
})

await part('R1', 'one page writes what is kept for a pinned tab', async () => {
  const { t, h, A, one } = await start()
  try {
    const id = await h.inWin(A, 'tab.new', { url: at('/pin'), section: 'pinned' })
    await h.shows(A, id, at('/pin'), 'the first window')
    const { id: B, tab: blank } = await h.newWindow(A)
    await h.inWin(B, 'tab.activate', { id })
    await h.shows(B, id, at('/pin'), 'the second window')
    const [a, b] = [await h.wcOf(A), await h.wcOf(B)]
    const go = (wc, name) => h.js(wc, `history.pushState(0, '', '/${name}'); document.title = '${name}'`)
    const kept = async (name, why) => {
      await sleep(400)
      const it = await h.item(id)
      assert.deepEqual([it.url, it.title], [at('/' + name), name], why)
    }
    await go(b, 'second')
    await kept('second', 'the window that showed it last writes')
    await go(a, 'first')
    await kept('second', 'the other window wrote')
    await h.shows(A, id, at('/first'), 'the other window goes by its own page')
    await h.shows(B, id, at('/second'), 'the window that showed it last')
    // hidden in the second window: the page on screen in the first writes, the hidden one does not
    await h.inWin(B, 'tab.activate', { id: blank })
    await kept('first', 'the page still on screen')
    await go(b, 'hidden')
    await kept('first', 'a hidden page wrote')
    // back in the second window: its page again
    await h.inWin(B, 'tab.activate', { id })
    await kept('hidden', 'the window that shows it last')
    // hidden in both: the one shown last
    await h.inWin(B, 'tab.activate', { id: blank })
    await h.inWin(A, 'tab.activate', { id: one })
    await kept('first', 'the page hidden last')
  } finally {
    await t.close()
  }
})

await part('V1', 'a blank window keeps the pages of shared tabs', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const Z = await h.inWin(A, 'window.newBlank')
    const own = await h.inWin(Z, 'tab.new', { url: at('/own') })
    for (const [name, section] of [['draft', 'pinned'], ['draftfav', 'favorites']]) {
      const url = at('/' + name)
      const id = await h.inWin(A, 'tab.new', { url, section, background: true })
      await until(async () => (await h.pagesOn(url)).length === 1, 'the page in the regular window')
      const [first] = await h.pagesOn(url)
      await h.pick(Z, id)
      await h.shows(Z, id, url, 'the blank window')
      const wc = await h.wcOf(Z)
      assert.notEqual(wc, first)
      await h.press(wc)
      await h.js(wc, `document.querySelector('textarea').value = 'typed'; 1`)
      await h.inWin(Z, 'tab.activate', { id: own })
      await h.shows(Z, own, at('/own'), 'the blank window')
      await sleep(600)
      assert.ok((await h.pagesOn(url)).includes(wc), `the blank window ended its page of the tab in ${section}`)
      await h.pick(Z, id)
      await h.shows(Z, id, url, 'the blank window')
      assert.equal(await h.wcOf(Z), wc, 'another page')
      assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed')
      await h.inWin(Z, 'tab.activate', { id: own })
      // not unpinned in the regular window while the blank one has it loaded
      await h.refused(A, section === 'pinned' ? 'tab.unpin' : 'tab.unfavorite', { id })
      assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed')
    }
    // a pinned split, picked by one of its panes
    const left = await h.inWin(A, 'tab.new', { url: at('/left'), section: 'pinned' })
    const split = await h.inWin(A, 'split.add', { url: at('/right') })
    const right = (await h.item(split)).panes.itemIds.find((i) => i !== left)
    await h.inWin(A, 'tab.activate', { id: two })
    const loaded = async (w, ids) => ids.every((i) => w.loaded.includes(i))
    await h.pick(Z, right)
    await sleep(600)
    let w = await h.win(Z)
    assert.equal(w.activeItemId, split, 'the pinned split does not stay in the blank window')
    assert.ok(await loaded(w, [left, right]), 'a pane has no page')
    await h.inWin(Z, 'tab.activate', { id: own })
    await sleep(600)
    w = await h.win(Z)
    assert.equal(w.activeItemId, own)
    assert.ok(await loaded(w, [left, right]), 'a pane of the pinned split ended')
    // the split is loaded in the regular window: it stays pinned
    await h.pick(Z, right)
    await h.refused(Z, 'tab.unpin', { id: split })
    await h.inWin(Z, 'tab.activate', { id: own })
    // one that the blank window alone has loaded goes on in the regular window when it is unpinned there
    const solo = await h.inWin(Z, 'tab.new', { url: at('/solo') })
    const pair = await h.inWin(Z, 'split.add', { url: at('/pair') })
    assert.equal(await h.inWin(Z, 'tab.pin', { id: pair }), true)
    await until(async () => (await h.item(pair)).section === 'pinned' && (await h.item(solo)).section === 'pinned', 'the split to be pinned')
    await h.pick(Z, solo)
    await sleep(600)
    // (not after a click in it since it loaded, nor with something typed)
    const [typed] = await h.pagesOn(at('/solo'))
    await h.press(typed)
    await h.refused(Z, 'tab.unpin', { id: pair }, RELOAD)
    await h.type(typed, 'typed')
    await h.refused(Z, 'tab.unpin', { id: pair }, RELOAD)
    assert.equal(await h.js(typed, `document.querySelector('textarea').value`), 'typed')
    await h.js(typed, 'location.reload(); 1')
    await until(async () => (await h.js(typed, `document.querySelector('textarea')?.value`).catch(() => null)) === '', 'the page loaded again')
    assert.equal(await h.inWin(Z, 'tab.unpin', { id: pair }), true)
    await until(async () => (await h.win(A)).activeItemId === pair, 'the split in the regular window')
    await h.lists(A, [one, two, pair], 'the regular window')
    w = await until(async () => {
      const x = await h.win(Z)
      return x.activeItemId && x.activeItemId !== pair && !x.loaded.includes(solo) && x
    }, 'the blank window to go on')
    // its own tab moved to another space's Today ends there: not with something typed in it
    const mine = await h.inWin(Z, 'tab.new', { url: at('/mine') })
    await h.shows(Z, mine, at('/mine'), 'the blank window')
    const wc = await h.wcOf(Z)
    await h.type(wc, 'typed')
    await t.dispatch('settings.set', { spacesEnabled: true })
    const other = await h.inWin(A, 'space.new', { name: 'other', activate: false })
    await h.refused(Z, 'tab.move', { itemId: mine, section: 'today', spaceId: other }, RELOAD)
    await h.inWin(Z, 'tab.reload')
    await until(async () => (await h.js(wc, `document.querySelector('textarea')?.value`).catch(() => null)) === '', 'the page loaded again')
    assert.equal(await h.inWin(Z, 'tab.move', { itemId: mine, section: 'today', spaceId: other }), true)
    await until(async () => !(await h.pagesOn(at('/mine'))).includes(wc), 'the page to end')
  } finally {
    await t.close()
  }
})

await part('V2', 'the tabs of a closed window, selected from a blank one', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const pin = await h.inWin(A, 'tab.new', { url: at('/pin'), section: 'pinned' })
    const Z = await h.inWin(A, 'window.newBlank')
    const own = await h.inWin(Z, 'tab.new', { url: at('/own') })
    const V = await t.dispatch('window.newIncognito', {})
    await h.inWin(A, 'window.close')
    await t.waitFor((s) => s.windows.length === 2, 'the blank and the private window')
    const offered = await h.offered(V)
    assert.ok(![one, two, pin, own].some((i) => offered.includes(i)), 'the private window offers a regular tab')
    await h.inWin(V, 'commandbar.close')
    const here = await h.offered(Z)
    assert.ok(here.includes(pin) && here.includes(own) && !here.includes(one) && !here.includes(two), 'the blank window offers a tab it does not list')
    await h.inWin(Z, 'commandbar.close')
    assert.equal(await h.inWin(Z, 'tab.activate', { id: one }), true)
    let s = await t.waitFor((x) => x.windows.length === 3, 'a regular window for the tab')
    const B = s.windows.find((w) => w.id !== Z && w.id !== V).id
    await h.shows(B, one, at('/one'), 'the regular window')
    await h.lists(B, [one, two], 'the regular window')
    await h.shows(Z, own, at('/own'), 'the blank window')
    // sent somewhere by its id, the same
    await h.inWin(B, 'window.close')
    await t.waitFor((x) => x.windows.length === 2, 'two windows')
    assert.equal(await h.inWin(Z, 'tab.navigate', { itemId: two, url: at('/moved') }), true)
    s = await t.waitFor((x) => x.windows.length === 3, 'a regular window for the address')
    const C = s.windows.find((w) => w.id !== Z && w.id !== V).id
    await h.shows(C, two, at('/moved'), 'the regular window')
    // unpinned in the blank window with no regular one open
    await h.inWin(C, 'window.close')
    await t.waitFor((x) => x.windows.length === 2, 'two windows')
    await h.pick(Z, pin)
    await h.shows(Z, pin, at('/pin'), 'the blank window')
    assert.equal(await h.inWin(Z, 'tab.unpin', { id: pin }), true)
    s = await t.waitFor((x) => x.windows.length === 3, 'a regular window for the tab')
    const E = s.windows.find((w) => w.id !== Z && w.id !== V).id
    await h.shows(E, pin, at('/pin'), 'the regular window')
    await h.lists(E, [one, two, pin], 'the regular window')
    await h.shows(Z, own, at('/own'), 'the blank window')
    assert.equal((await h.pagesOn(at('/pin'))).length, 1, 'the blank window still runs its page')
    assert.equal(s.archive.length, 0)
  } finally {
    await t.close()
  }
})

await part('V3', 'every tab the command bar offers opens', async () => {
  const { t, h, A, one } = await start()
  try {
    const profile = await h.inWin(A, 'profile.new', { name: 'second' })
    const space2 = await h.inWin(A, 'space.new', { name: 'second', profileId: profile, activate: false })
    const add = (w, name, p = {}) => h.inWin(w, 'tab.new', { url: at('/' + name), ...p })
    const panes = async (split) => (await h.item(split)).panes.itemIds
    // the regular window A: its own tab, a split of its own, a pinned tab, a favorite, a pinned split
    const tabs = {}
    await add(A, 'splitown')
    tabs['own split pane of A'] = (await panes(await h.inWin(A, 'split.add', { url: at('/splitown2') })))[0]
    tabs['pinned'] = await add(A, 'pinned', { section: 'pinned' })
    tabs['favorite'] = await add(A, 'favorite', { section: 'favorites' })
    await add(A, 'splitpin', { section: 'pinned' })
    tabs['pinned split pane'] = (await panes(await h.inWin(A, 'split.add', { url: at('/splitpin2') })))[0]
    tabs['own of A'] = one
    const { id: B } = await h.newWindow(A)
    tabs['own of B'] = await add(B, 'ownb')
    // a regular window on the second profile's space
    const S = await h.inWin(B, 'window.new')
    await h.inWin(S, 'space.switch', { id: space2 })
    tabs['own of the second profile'] = await add(S, 'owns')
    tabs['pinned, second profile'] = await add(S, 'pinneds', { section: 'pinned' })
    tabs['favorite, second profile'] = await add(S, 'favorites', { section: 'favorites' })
    // a window closed beside others: its tab is in the archive
    const X = await h.inWin(B, 'window.new')
    const gone = await add(X, 'gone')
    await h.inWin(X, 'window.close')
    await t.waitFor((s) => s.archive.some((a) => a.item.id === gone), 'the tab of the closed window in the archive')
    const Z = await h.inWin(A, 'window.newBlank')
    tabs['own of the blank window'] = await add(Z, 'ownz')
    const Z2 = await h.inWin(A, 'window.newBlank')
    tabs['own of another blank window'] = await add(Z2, 'ownz2')
    const V = await t.dispatch('window.newIncognito', {})
    tabs['own of the private window'] = await add(V, 'ownv')
    tabs['pinned, private window'] = await add(V, 'pinnedv', { section: 'pinned' })
    // a second window on the private space
    const V2 = await h.inWin(V, 'window.new')
    const names = new Map([[A, 'regular A'], [B, 'regular B'], [Z, 'blank'], [V, 'private'], [V2, 'second private'], [S, 'regular, second profile']])
    const known = new Map(Object.entries(tabs).map(([name, id]) => [id, name]))
    const privates = [V, V2]
    /** the window that has to show an item when it is picked in w: w itself; undefined: w must not offer it */
    const placeOf = (s, w, it) => {
      const secret = s.spaces.find((x) => x.id === it.spaceId)?.incognito === true
      if (secret || privates.includes(w)) return secret && privates.includes(w) ? w : undefined
      if (it.blankWindow !== undefined) return it.blankWindow === w ? w : undefined
      return it.section !== 'today' || it.windowKey === (s.windows.find((x) => x.id === w).windowKey ?? '') ? w : undefined
    }
    const table = []
    let picked = 0
    for (const [w, kind] of names) {
      const s = await t.state()
      const home = s.windows.find((x) => x.id === w).activeItemId
      const places = new Map(s.items.filter((i) => i.kind === 'tab').map((i) => [i.id, placeOf(s, w, i)]))
      const offered = await h.offered(w)
      await h.inWin(w, 'commandbar.close')
      assert.deepEqual([...offered].sort(), [...places].filter(([, place]) => place !== undefined).map(([id]) => id).sort(), `${kind}: the tabs offered`)
      for (const [id, name] of known) if (!offered.includes(id)) table.push([kind, name, 'not offered'])
      for (const id of offered) {
        const it = s.items.find((i) => i.id === id)
        const name = known.get(id) ?? `(other) ${it.section} ${it.url.replace(/^http:..[^/]*/, '')}`
        const place = places.get(id)
        // another tab first, so the pick has something to do
        const front = it.parentId ?? id
        const away = s.items.find((i) => i.id !== front && !i.parentId && i.kind === 'tab' && placeOf(s, place, i) === place)
        if (away) {
          await h.inWin(place, 'tab.activate', { id: away.id })
          assert.notEqual((await h.win(place)).activeItemId, front)
        }
        await h.pick(w, id)
        await until(async () => (await h.win(place)).activeItemId === front && (await h.win(place)).loaded.includes(id), `${kind}: ${name}: on screen in ${names.get(place)}`)
        picked++
        // on to another tab: the page stays
        if (away) await h.inWin(place, 'tab.activate', { id: away.id })
        await sleep(200)
        assert.ok((await h.win(place)).loaded.includes(id), `${kind}: ${name}: its page ended once another tab was selected`)
        table.push([kind, name, 'offered', 'shows here', away ? 'page stays' : 'the one tab there'])
      }
      await h.inWin(w, 'tab.activate', { id: home })
    }
    console.log(`picked ${picked} rows`)
    // the tab of the window that closed, from the archive: a tab of the window that asks
    for (const w of [Z, S]) {
      const id = await h.inWin(w, 'archive.restore', { id: gone })
      await h.shows(w, id, at('/gone'), names.get(w))
      await h.inWin(w, 'tab.close', { id })
    }
    if (process.env.WINTABS_TABLE) for (const row of table) console.log('table | ' + row.join(' | '))
  } finally {
    await t.close()
  }
})

await part('V4', 'unpinned from a blank window, loaded in two others', async () => {
  const { t, h, A } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    const Z = await h.inWin(A, 'window.newBlank')
    for (const [name, section, command, payload] of [['plain', 'pinned', 'tab.unpin', {}], ['draftfav', 'favorites', 'tab.unfavorite', {}], ['draft', 'pinned', 'tab.move', { section: 'today' }]]) {
      const url = at('/' + name)
      const id = await h.inWin(A, 'tab.new', { url, section, background: true })
      for (const w of [A, B, Z]) {
        await h.inWin(w, 'tab.activate', { id })
        await h.shows(w, id, url, 'the window')
        await h.type(await h.wcOf(w), 'typed in ' + w)
      }
      await h.refused(Z, command, { id, itemId: id, ...payload })
      for (const w of [A, B, Z]) assert.equal(await h.js(await h.wcOf(w), `document.querySelector('textarea').value`), 'typed in ' + w)
    }
  } finally {
    await t.close()
  }
})

await part('V5', 'the tabs of a window closed while a shutdown is announced', async () => {
  const { t, h, A, one, two } = await start()
  try {
    const { id: B, tab: blank } = await h.newWindow(A)
    const three = await h.inWin(B, 'tab.new', { url: at('/three') })
    const four = await h.inWin(B, 'tab.new', { url: at('/four') })
    const split = await h.inWin(B, 'split.add', { url: at('/pane') })
    const Z = await h.inWin(A, 'window.newBlank')
    await h.ev(({ powerMonitor }) => void powerMonitor.emit('shutdown'))
    await h.inWin(B, 'window.close')
    let s = await t.waitFor((x) => x.windows.length === 2, 'the second window closed')
    assert.ok([blank, three, four].every((id) => s.items.some((i) => i.id === id)), 'the closed window lost its tabs')
    await h.inWin(A, 'tab.activate', { id: three })
    await h.shows(A, three, at('/three'), 'the window that asked')
    await h.lists(A, [one, two, three], 'the window that asked')
    await h.inWin(Z, 'tab.activate', { id: four })
    await until(async () => (await h.win(A)).activeItemId === split, 'the split in the regular window')
    s = await t.state()
    const key = (await h.win(A)).windowKey
    assert.ok(s.items.filter((i) => i.id === split || i.parentId === split).every((i) => i.windowKey === key), 'the split is not whole')
  } finally {
    await t.close()
  }
})

/** a second window, a pinned tab with text typed in that window, and that window on another tab */
async function typedElsewhere(h, A, name) {
  const { id: B, tab } = await h.newWindow(A)
  const url = at('/' + name)
  const p1 = await h.inWin(A, 'tab.new', { url, section: 'pinned' })
  await h.shows(A, p1, url, 'the first window')
  await h.inWin(B, 'tab.activate', { id: p1 })
  await h.shows(B, p1, url, 'the second window')
  const wc = await h.wcOf(B)
  await h.type(wc, 'typed')
  await h.inWin(B, 'tab.activate', { id: tab })
  return { B, p1, url, wc }
}

/** the window with the typed text closes (its page may ask: Leave) */
async function closes(t, h, B) {
  await h.ev(() => globalThis.__swyr.leaveAnswers(['leave', 'leave']))
  await h.inWin(B, 'window.close')
  await t.waitFor((s) => s.windows.length === 1, 'the second window closed')
}

await part('V6', 'a pinned split another window has one page of', async () => {
  for (const name of ['plain', 'draft']) {
    const { t, h, A } = await start()
    try {
      const { B, p1, wc } = await typedElsewhere(h, A, name)
      const split = await h.inWin(A, 'split.add', { url: at('/second') })
      await until(async () => (await h.pagesOn(at('/second'))).length === 1, 'the page of the second pane')
      const { panes } = await h.item(split)
      assert.equal(panes.itemIds.length, 2)
      const [p2] = panes.itemIds.filter((i) => i !== p1)
      const hasPages = async (w) => {
        const { loaded } = await h.win(w)
        return [p1, p2].filter((i) => loaded.includes(i))
      }
      assert.deepEqual(await hasPages(B), [p1], 'the second window has a page of the second pane')
      const profile = await h.inWin(A, 'profile.new', { name: 'second' })
      const space = await h.inWin(A, 'space.new', { name: 'second', profileId: profile, activate: false })
      await h.refused(A, 'tab.unpin', { id: split })
      await h.refused(A, 'tab.move', { itemId: split, section: 'today' })
      await h.refused(A, 'tab.move', { itemId: split, section: 'today', spaceId: space })
      assert.deepEqual(await hasPages(B), [p1], 'a page was loaded in the second window')
      assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed')
      await closes(t, h, B)
      assert.equal(await h.inWin(A, 'tab.unpin', { id: split }), true)
      const s = await t.state()
      for (const i of [split, p1, p2]) assert.deepEqual([s.items.find((x) => x.id === i).section, s.items.find((x) => x.id === i).windowKey], ['today', (await h.win(A)).windowKey])
      assert.deepEqual(await hasPages(A), [p1, p2], 'the window that unpinned it lost a page')
    } finally {
      await t.close()
    }
  }
})

await part('V7', 'a pinned tab put into a split of one window', async () => {
  for (const name of ['plain', 'draft']) {
    const { t, h, A, one } = await start()
    try {
      const { B, p1, wc } = await typedElsewhere(h, A, name)
      await h.inWin(A, 'tab.activate', { id: one })
      await h.refused(A, 'split.add', { itemId: p1 })
      assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed')
      await closes(t, h, B)
      const split = await h.inWin(A, 'split.add', { itemId: p1 })
      assert.ok((await h.item(split)).panes.itemIds.includes(p1), 'the tab is not in the split')
      assert.equal((await h.win(A)).activeItemId, split)
    } finally {
      await t.close()
    }
  }
})

await part('V8', 'the notice, with something open over the page', async () => {
  const { t, h, A } = await start()
  try {
    const { p1, wc } = await typedElsewhere(h, A, 'plain')
    await h.inWin(A, 'tab.activate', { id: p1 })
    await sleep(300)
    const before = await h.everything()
    // the command bar stays, and the notice comes when it closes
    await h.inWin(A, 'commandbar.open', { mode: 'new' })
    assert.equal(await h.inWin(A, 'tab.unpin', { id: p1 }), false)
    assert.equal((await h.win(A)).overlay?.kind, 'commandbar')
    await h.inWin(A, 'commandbar.close')
    assert.equal(await h.notice(A), ELSEWHERE, 'no notice once the command bar closed')
    // the find bar gives way, and the page gets the keyboard
    await h.inWin(A, 'find.open')
    await h.ev(({ webContents }, i) => {
      const page = webContents.fromId(i)
      const focus = page.focus
      globalThis.__focused = 0
      page.focus = function () {
        globalThis.__focused++
        return focus.call(this)
      }
    }, await h.wcOf(A))
    assert.equal((await h.win(A)).overlay?.kind, 'find')
    assert.equal(await h.inWin(A, 'tab.unpin', { id: p1 }), false)
    assert.equal(await h.notice(A), ELSEWHERE, 'no notice in place of the find bar')
    assert.equal(await h.ev(() => globalThis.__focused), 1, 'the page did not get the keyboard')
    // Unpin Tab, chosen in the command bar
    await h.inWin(A, 'commandbar.open', { mode: 'new', query: 'Unpin Tab' })
    const row = `document.querySelector('[data-cmd-row][data-value="cmd:tab.unpin"]')`
    await until(() => h.ev((_e, [i, x]) => globalThis.__swyr.overlayEvalIn(i, `Boolean(${x})`), [A, row]), 'the Unpin Tab row')
    await h.ev((_e, [i, x]) => globalThis.__swyr.overlayEvalIn(i, `${x}.click()`), [A, row])
    await until(async () => (await h.notice(A)) === ELSEWHERE, 'the notice after the command bar')
    await sleep(700)
    assert.equal(await h.notice(A), ELSEWHERE, 'the notice went at once')
    assert.deepEqual(await h.everything(), before, 'something changed')
    assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed')
  } finally {
    await t.close()
  }
})

await part('V9', 'two windows unpin a tab at once', async () => {
  const { t, h, A } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    for (const command of ['tab.unpin', 'tab.unfavorite', 'tab.move']) {
      const id = await h.inWin(A, 'tab.new', { url: at('/' + command.replace('.', '')), section: 'favorites', background: true })
      // (unloaded in every window)
      await h.inWin(A, 'tab.close', { id })
      await until(async () => (await t.state()).windows.every((w) => !w.loaded.includes(id)), 'the favorite to be unloaded')
      const done = await h.ev((_e, [a, b, c, p]) => Promise.all([globalThis.__swyr.dispatchIn(a, c, p), globalThis.__swyr.dispatchIn(b, c, p)]), [A, B, command, { id, itemId: id, section: 'today' }])
      assert.deepEqual(done, [true, false], command)
      assert.equal((await h.item(id)).windowKey, (await h.win(A)).windowKey)
      assert.equal(await h.notice(B), CHANGED, `${command}: the notice in the second window`)
      assert.equal(await h.notice(A), undefined)
    }
  } finally {
    await t.close()
  }
})

await part('V10', 'what is shared changes while a page asks', async () => {
  const { t, h, A } = await start()
  try {
    const { id: B } = await h.newWindow(A)
    const first = (await h.win(A)).activeSpaceId
    const profile = await h.inWin(A, 'profile.new', { name: 'second' })
    const space = await h.inWin(A, 'space.new', { name: 'second', profileId: profile, activate: false })
    /** these commands run while this page is asked whether it may go; it is let go */
    const during = (wc, commands) =>
      h.ev(({ webContents }, [i, list]) => {
        const page = webContents.fromId(i)
        const run = page.executeJavaScriptInIsolatedWorld
        globalThis.__ran = []
        globalThis.__swyr.leaveAnswers(['leave'])
        page.executeJavaScriptInIsolatedWorld = async function (...args) {
          page.executeJavaScriptInIsolatedWorld = run
          for (const [w, c, p] of list) globalThis.__ran.push(await globalThis.__swyr.dispatchIn(w, c, p))
          return run.apply(page, args)
        }
      }, [wc, commands])
    const ran = () => h.ev(() => globalThis.__ran)
    // its own tab, moved to the other profile's space; pinned and opened in the other window while its page asks
    const mine = await h.inWin(A, 'tab.new', { url: at('/draftmine') })
    await h.shows(A, mine, at('/draftmine'), 'the first window')
    let asked = await h.wcOf(A)
    await h.type(asked, 'typed')
    await during(asked, [[A, 'tab.pin', { id: mine }], [B, 'tab.activate', { id: mine }]])
    assert.equal(await h.inWin(A, 'tab.move', { itemId: mine, section: 'today', spaceId: space }), false, 'the tab was moved')
    assert.equal((await ran())[0], true)
    assert.equal(await h.notice(A), ELSEWHERE)
    assert.deepEqual([(await h.item(mine)).section, (await h.item(mine)).spaceId], ['pinned', first])
    await h.shows(B, mine, at('/draftmine'), 'the second window')
    // a pinned tab put into a split with a pinned tab of the other profile, which is unpinned while the page asks
    const shared = await h.inWin(A, 'tab.new', { url: at('/draftshared'), section: 'pinned' })
    await h.shows(A, shared, at('/draftshared'), 'the first window')
    asked = await h.wcOf(A)
    await h.type(asked, 'typed')
    await h.inWin(B, 'tab.activate', { id: shared })
    await h.shows(B, shared, at('/draftshared'), 'the second window')
    const wc = await h.wcOf(B)
    await h.type(wc, 'typed in the second window')
    await h.js(wc, 'onbeforeunload = null; 1')
    await h.inWin(A, 'space.switch', { spaceId: space, id: space })
    const base = await h.inWin(A, 'tab.new', { url: at('/base'), section: 'pinned' })
    await h.shows(A, base, at('/base'), 'the first window')
    await during(asked, [[A, 'tab.unpin', { id: base }]])
    assert.equal(await h.inWin(A, 'split.add', { itemId: shared }), false, 'the tab was put into the split')
    assert.deepEqual(await ran(), [true])
    assert.equal(await h.notice(A), ELSEWHERE)
    assert.deepEqual([(await h.item(base)).section, (await h.item(shared)).section, (await h.item(shared)).parentId], ['today', 'pinned', null])
    assert.equal(await h.js(wc, `document.querySelector('textarea').value`), 'typed in the second window')
  } finally {
    await t.close()
  }
})

// one port that answers http and https alike, so both have the same host and port: the first byte tells them apart
const certDir = tmpDir('swyr-wintabs-cert-')
const [keyFile, certFile] = [path.join(certDir, 'key.pem'), path.join(certDir, 'cert.pem')]
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' })
const cert = fs.readFileSync(certFile, 'utf8')
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')
/** each host serves /icon.svg and /new.svg; /huge names only an inline icon over the limit, which is not used */
const iconPages = (req, res) => {
  res.setHeader('cache-control', 'no-store')
  if (req.url.endsWith('.svg')) {
    const color = req.url === '/new.svg' ? 'green' : req.headers.host.startsWith('localhost') ? 'blue' : 'red'
    res.setHeader('content-type', 'image/svg+xml')
    return void res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="${color}"/></svg>`)
  }
  if (!/^\/(page|huge)/.test(req.url)) return void res.writeHead(404).end()
  const icon = req.url.startsWith('/huge') ? `data:image/svg+xml,${'%20'.repeat(210_000)}` : '/icon.svg'
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><title>icons</title><link rel="icon" href="${icon}"><p>icons</p>`)
}
const [plainIcons, secureIcons] = [http.createServer(iconPages), https.createServer({ key: fs.readFileSync(keyFile, 'utf8'), cert }, iconPages)]
const iconDoor = net.createServer((socket) => {
  socket.on('error', () => undefined)
  socket.once('data', (first) => {
    socket.pause()
    socket.unshift(first)
    ;(first[0] === 22 ? secureIcons : plainIcons).emit('connection', socket)
    process.nextTick(() => socket.resume())
  })
})
await new Promise((r) => iconDoor.listen(0, '127.0.0.1', r))
const [hostX, hostY, hostZ] = ['127.0.0.1', 'localhost', 'third.localhost'].map((n) => `${n}:${iconDoor.address().port}`)
const [X, Y, Z] = [hostX, hostY, hostZ].map((host) => ({ host, page: `http://${host}/page`, huge: `http://${host}/huge`, icon: `http://${host}/icon.svg`, fresh: `http://${host}/new.svg` }))

/** helpers for the icon of one pinned tab, selected in each window they are asked about */
function iconsOf(t, h, id) {
  const shell = (w, js) => h.ev((_e, [i, code]) => globalThis.__swyr.shellEvalIn(i, code), [w, js])
  // the icon in the tab's row (a blank window has none for a pinned tab) and in the address field: its address,
  // 'default', or 'none' (only the loading mark)
  const look = `(() => {
    const at = (el) => {
      const icon = el?.querySelector('[data-favicon-kind]')
      return !icon ? 'none' : icon.tagName === 'IMG' ? icon.src : 'default'
    }
    const row = document.querySelector('[data-item-id="${id}"]')
    return [...(row ? [at(row)] : []), at(document.querySelector('[data-testid="url-field"]'))]
  })()`
  const x = {
    /** the window shows this icon in both places */
    async shown(w, icon, why, ms = 10000) {
      let seen
      await until(async () => (seen = await shell(w, look)).every((v) => v === icon), 'the icon', ms).catch(() => {
        throw new Error(`${why}: ${JSON.stringify(seen)}, not ${icon}`)
      })
    },
    /** what the tab keeps: its address, its icon and the host the icon is from */
    async kept() {
      const it = await h.item(id)
      return [it.url, it.favicon ?? null, it.faviconHost ?? null]
    },
    async keeps(want, why) {
      let seen
      await until(async () => JSON.stringify((seen = await x.kept())) === JSON.stringify(want), 'the kept icon', 5000).catch(() => {
        throw new Error(`${why}: the tab keeps ${JSON.stringify(seen)}, not ${JSON.stringify(want)}`)
      })
    },
    /** the page a window shows goes to an address by itself */
    async go(w, url) {
      await h.js(await h.wcOf(w), `setTimeout(() => { location.href = ${JSON.stringify(url)} }, 0); 1`)
      await h.shows(w, id, url, 'the page sent there')
    },
    setIcon: async (w, href) => h.js(await h.wcOf(w), `document.querySelector('link[rel=icon]').href = ${JSON.stringify(href)}; 1`),
    /** every icon a window shows for the tab while fn runs, read at each change of its sidebar */
    async during(windows, fn) {
      for (const w of windows) {
        await shell(w, `(() => {
          const seen = (window.__icons = new Set())
          const note = () => ${look}.forEach((v) => seen.add(v))
          note()
          window.__iconWatch = new MutationObserver(note)
          window.__iconWatch.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
          return 1
        })()`)
      }
      await fn()
      const out = []
      for (const w of windows) out.push(await shell(w, '(window.__iconWatch.disconnect(), [...window.__icons])'))
      return out
    }
  }
  return x
}

/** a pinned tab two windows show, on host X in the first and on host Y in the second, whose page writes the tab */
async function twoHosts(second = async (h, A) => (await h.newWindow(A)).id) {
  const { t, h, A } = await start()
  try {
    const id = await h.inWin(A, 'tab.new', { url: X.page, section: 'pinned' })
    await h.shows(A, id, X.page, 'the first window')
    const x = iconsOf(t, h, id)
    await x.shown(A, X.icon, 'the first window alone')
    const B = await second(h, A)
    await h.inWin(B, 'tab.activate', { id })
    await h.shows(B, id, X.page, 'the second window')
    await x.shown(B, X.icon, 'the second window')
    await x.go(B, Y.page)
    await x.shown(B, Y.icon, 'the second window on its host')
    await x.keeps([Y.page, Y.icon, Y.host], 'the window that shows it last writes')
    return { t, h, A, B, id, x }
  } catch (err) {
    await t.close()
    throw err
  }
}

await part('I1', 'each window shows the icon of its own page', async () => {
  const { t, h, A, B, id, x } = await twoHosts()
  try {
    await h.shows(A, id, X.page, 'the first window')
    await x.shown(A, X.icon, 'the first window')
    await x.shown(B, Y.icon, 'the second window')
    // the first window comes to it again: its page writes now
    await h.inWin(A, 'tab.activate', { id })
    await x.keeps([X.page, X.icon, X.host], 'the first window writes')
    await x.shown(A, X.icon, 'the first window, writing')
    await x.shown(B, Y.icon, 'the second window, not writing')
  } finally {
    await t.close()
  }
})

await part('I2', 'a new icon in the window that does not write', async () => {
  const { t, A, B, x } = await twoHosts()
  try {
    await sleep(1500)
    await x.setIcon(A, '/new.svg')
    await x.shown(A, X.fresh, 'the window with the new icon', 3000)
    await x.shown(B, Y.icon, 'the other window')
    assert.deepEqual(await x.kept(), [Y.page, Y.icon, Y.host], 'the new icon was kept for the tab')
  } finally {
    await t.close()
  }
})

await part('I3', 'a move to another host in the window that does not write', async () => {
  const { t, h, A, B, id, x } = await twoHosts()
  try {
    const want = [Y.page, Y.icon, Y.host]
    const [, seen] = await x.during([A, B], async () => {
      await x.go(A, Z.huge)
      await x.shown(A, 'default', 'a page with no usable icon on a third host')
      assert.deepEqual(await x.kept(), want, 'the move changed what the tab keeps')
      await h.js(await h.wcOf(A), 'setTimeout(() => history.back(), 0); 1')
      await h.shows(A, id, X.page, 'the first window, back')
      await x.shown(A, X.icon, 'the first window, back')
      assert.deepEqual(await x.kept(), want, 'going back changed what the tab keeps')
    })
    assert.deepEqual(seen, [Y.icon], 'the icon of the other window changed')
  } finally {
    await t.close()
  }
})

await part('I4', 'a reload and an address change on the same host', async () => {
  const { t, h, A, B, x } = await twoHosts()
  try {
    const seen = await x.during([A, B], async () => {
      for (const w of [A, B]) {
        for (let i = 0; i < 3; i++) {
          const wc = await h.wcOf(w)
          await h.js(wc, 'window.__old = 1; setTimeout(() => location.reload(), 0); 1')
          await until(() => h.js(wc, `!window.__old && document.readyState === 'complete'`).catch(() => false), 'the reloaded page')
          await h.js(wc, `history.pushState(null, '', '/page?${i}'); location.hash = 'part${i}'; 1`)
          await sleep(300)
        }
      }
    })
    // ('none': the loading mark alone)
    assert.deepEqual(seen.map((s) => s.filter((v) => v !== 'none')), [[X.icon], [Y.icon]], 'an icon went out of view')
    await x.shown(A, X.icon, 'the first window')
    await x.shown(B, Y.icon, 'the second window')
    assert.deepEqual((await x.kept()).slice(1), [Y.icon, Y.host])
  } finally {
    await t.close()
  }
})

await part('I5', 'the window that writes closes', async () => {
  const ways = [
    ['a regular window', undefined, [X.page, X.icon, X.host]],
    ['a blank window', (h, A) => h.inWin(A, 'window.newBlank'), [X.page, X.icon, X.host]],
    ['a regular window, with no icon in the other', undefined, [Z.huge, null, null]]
  ]
  for (const [name, second, want] of ways) {
    const { t, h, A, B, x } = await twoHosts(second)
    try {
      if (want[0] === Z.huge) {
        await x.go(A, Z.huge)
        await x.shown(A, 'default', name)
      }
      await sleep(1000)
      const pairs = []
      const before = await x.kept()
      await h.inWin(B, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'the window closed')
      await until(async () => {
        const now = await x.kept()
        pairs.push(now)
        return JSON.stringify(now) === JSON.stringify(want)
      }, 'the takeover', 5000).catch(() => {
        throw new Error(`${name}: the tab keeps ${JSON.stringify(pairs.at(-1))}, not ${JSON.stringify(want)}`)
      })
      for (const p of pairs) assert.ok([before, want].some((w) => JSON.stringify(w) === JSON.stringify(p)), `${name}: a mixed icon and host ${JSON.stringify(p)}`)
      await x.shown(A, want[1] ?? 'default', name)
    } finally {
      await t.close()
    }
  }
})

await part('I6', 'http and https of one host', async () => {
  const { t, h, A } = await start()
  try {
    const id = await h.inWin(A, 'tab.new', { url: X.huge, section: 'pinned' })
    await h.shows(A, id, X.huge, 'the first window')
    const x = iconsOf(t, h, id)
    const { id: B } = await h.newWindow(A)
    await h.inWin(B, 'tab.activate', { id })
    await h.shows(B, id, X.huge, 'the second window')
    const secure = X.huge.replace('http:', 'https:')
    await x.go(B, secure)
    await x.shown(B, 'default', 'the second window, with no icon for the tab')
    // the first window writes, and its page has an icon now
    await h.inWin(A, 'tab.activate', { id })
    await x.setIcon(A, '/icon.svg')
    await x.keeps([X.huge, X.icon, X.host], 'the first window writes')
    await x.shown(A, X.icon, 'the first window')
    const why = []
    await x.shown(B, X.icon, 'the second window', 3000).catch((err) => why.push(err.message))
    await h.inWin(A, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'the first window closed')
    await x.keeps([secure, X.icon, X.host], 'the takeover').catch((err) => why.push(err.message))
    assert.deepEqual(why, [])
  } finally {
    await t.close()
  }
})

await part('I7', 'a closed window is let go of', async () => {
  const { t, h, A } = await start()
  try {
    // every list by tab that a window is put into from here on (other parts of the browser may keep a closed window
    // too, so that it is freed at once is not what this says)
    await h.ev(() => {
      const set = Map.prototype.set
      globalThis.__lists = []
      Map.prototype.set = function (key, value) {
        if (typeof key === 'string' && value?.win && value.tabs?.views && !globalThis.__lists.includes(this)) globalThis.__lists.push(this)
        return set.call(this, key, value)
      }
    })
    const listed = (id, closed) => h.ev((_e, [i, c]) => globalThis.__lists.filter((m) => m.get(i) && m.get(i).closed === c).length, [id, closed])
    // no other window has the tab loaded; then one has it
    for (const both of [false, true]) {
      const { id: B } = await h.newWindow(A)
      const id = await h.inWin(B, 'tab.new', { url: X.page, section: 'pinned' })
      await h.shows(B, id, X.page, 'the second window')
      if (both) {
        await h.inWin(A, 'tab.activate', { id })
        await h.shows(A, id, X.page, 'the first window')
      }
      const url = `${X.page}?${both}`
      await h.inWin(B, 'tab.navigate', { url })
      await h.shows(B, id, url, 'the second window')
      assert.equal(await listed(id, false), 1, 'the window that wrote the tab is not noted')
      await h.inWin(B, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'the second window closed')
      await sleep(500)
      assert.equal(await listed(id, true), 0, 'the closed window is still noted')
      await h.inWin(A, 'tab.activate', { id })
      await h.shows(A, id, both ? X.page : url, 'the first window')
      await iconsOf(t, h, id).shown(A, X.icon, 'the first window')
      await iconsOf(t, h, id).keeps([both ? X.page : url, X.icon, X.host], 'the first window writes')
    }
  } finally {
    await t.close()
  }
})

await part('I8', 'a new icon in a private window that does not write', async () => {
  const { t, h, A } = await start()
  try {
    const V = await h.inWin(A, 'window.newIncognito')
    const id = await h.inWin(V, 'tab.new', { url: X.page, section: 'pinned' })
    await h.shows(V, id, X.page, 'the private window')
    const V2 = await h.inWin(V, 'window.new')
    await h.inWin(V2, 'tab.activate', { id })
    await h.shows(V2, id, X.page, 'the second private window')
    const x = iconsOf(t, h, id)
    const first = await until(async () => (await h.item(id)).favicon, 'the icon')
    assert.match(first, /^data:/)
    for (const w of [V, V2]) await x.shown(w, first, 'a private window')
    await sleep(1500)
    await x.setIcon(V, '/new.svg')
    const green = await until(async () => {
      const [src] = await h.ev((_e, [i, code]) => globalThis.__swyr.shellEvalIn(i, code), [V, `[...document.querySelectorAll('[data-item-id="${id}"] img')].map((i) => i.src)`])
      return src !== first && src
    }, 'the new icon in the private window', 3000)
    assert.match(green, /^data:/)
    await x.shown(V, green, 'the private window')
    await x.shown(V2, first, 'the second private window')
    assert.deepEqual(await x.kept(), [X.page, first, X.host], 'the new icon was kept for the tab')
  } finally {
    await t.close()
  }
})

/**
 * two windows: A with its tabs one and two, and B with a tab on /lantern behind the one in front (/four). Which window the
 * person is in is a stand-in (`front`), as is a window coming forward (`raised`)
 */
async function apart() {
  const x = await start()
  const { t, h, A } = x
  const { id: B, tab } = await h.newWindow(A)
  const lantern = await h.inWin(B, 'tab.new', { url: at('/lantern') })
  await h.shows(B, lantern, at('/lantern'), 'the second window')
  await until(async () => (await h.item(lantern)).title === 'lantern', 'the title of the tab')
  const four = await h.inWin(B, 'tab.new', { url: at('/four') })
  await h.shows(B, four, at('/four'), 'the second window')
  await h.ev(({ BaseWindow }) => {
    globalThis.__raised = []
    for (const w of BaseWindow.getAllWindows()) {
      w.isVisible = () => true
      w.isFocused = () => globalThis.__front === w.id
      for (const name of ['focus', 'show', 'moveTop', 'restore']) w[name] = () => globalThis.__raised.push([w.id, name])
    }
  })
  const front = (w) =>
    h.ev(({ BaseWindow }, i) => {
      globalThis.__front = i
      BaseWindow.fromId(i).emit('focus')
    }, w)
  /** what a window shows, has loaded and lists, and the tabs there are of it */
  const of = async (w) => {
    const s = await t.state()
    const { activeItemId, loaded, windowKey, activeSpaceId } = s.windows.find((x) => x.id === w)
    return { activeItemId, activeSpaceId, page: await h.page(w), loaded: [...loaded].sort(), today: (await h.bar(w)).today, own: s.items.filter((i) => i.windowKey === windowKey).map((i) => [i.id, i.url]) }
  }
  return {
    ...x, B, tab, lantern, four, front,
    /** fn, asked in window `at`, shows `url` there; the other window stays as it was and nothing brings it forward. Resolves the item shown */
    async opens(w, url, fn, why, tabs = 1) {
      const other = w === A ? B : A
      await front(w)
      await sleep(300)
      const before = await of(other)
      const mine = (await of(w)).own.length
      await h.ev(() => (globalThis.__raised = []))
      await fn()
      let seen
      await until(async () => (seen = await h.page(w)) === url, 'the page', 6000).catch(() => {
        throw new Error(`${why}: the window asked shows ${seen}, not ${url}`)
      })
      await sleep(400)
      assert.deepEqual(await of(other), before, `${why}: the other window changed`)
      assert.deepEqual((await h.ev(() => globalThis.__raised)).filter(([id]) => id === other), [], `${why}: the other window came forward`)
      const now = await of(w)
      assert.equal(now.own.length - mine, tabs, `${why}: the tabs the window asked has more`)
      await h.shows(w, now.activeItemId, url, why)
      return now.activeItemId
    },
    /** the command bar with this text, and a click on the first row that would show the address */
    async bar(w, mode, query, url) {
      await h.inWin(w, 'commandbar.open', { mode, query })
      const id = await until(
        () =>
          h.ev(
            (_e, [i, u, words]) =>
              globalThis.__swyr.overlayEvalIn(
                i,
                `(() => { const all = [...document.querySelectorAll('[data-cmd-row]')]; const r = all.find((e) => (e.dataset.kind === 'tab' && e.textContent.includes(${JSON.stringify(words)})) || e.dataset.value === 'url' || e.dataset.value.endsWith(${JSON.stringify(':' + u)})); if (!r) return ''; r.click(); return r.dataset.kind })()`
              ),
            [w, url, query]
          ),
        `a row for ${query}`,
        6000
      )
      await until(async () => (await h.win(w)).overlay?.kind !== 'commandbar', 'the command bar to close')
      return id
    }
  }
}

await part('L1', 'an address open in another window, from the command bar', async () => {
  const { t, h, A, B, one, two, lantern, opens, bar } = await apart()
  try {
    const url = at('/lantern')
    const wrong = []
    const each = async (why, fn) => fn().catch((err) => wrong.push(`${why}: ${err.message}`))
    let mine
    await each('a word of the title, new tab', async () => {
      let kind
      mine = await opens(A, url, async () => (kind = await bar(A, 'new', 'lantern', url)), 'a word of the title, new tab')
      assert.equal(kind, 'history')
      assert.ok(![one, two, lantern].includes(mine), 'not a new tab')
    })
    if (mine) await h.inWin(A, 'tab.close', { id: mine, force: true })
    await h.inWin(A, 'tab.activate', { id: one })
    await each('a word of the title, current tab', async () => assert.equal(await opens(A, url, () => bar(A, 'current', 'lantern', url), 'a word of the title, current tab', 0), one))
    await h.inWin(A, 'tab.activate', { id: one })
    await h.inWin(A, 'tab.navigate', { url: at('/one') })
    await h.shows(A, one, at('/one'), 'the first window')
    await each('the address, new tab', async () => (mine = await opens(A, url, () => bar(A, 'new', url, url), 'the address, new tab')))
    // no command bar of the first window offers the tab of the second
    for (const mode of ['new', 'current', 'tabs']) {
      await each(`the tabs offered (${mode})`, async () => {
        await h.inWin(A, 'commandbar.open', { mode })
        await sleep(500)
        const rows = await h.ev((_e, i) => globalThis.__swyr.overlayEvalIn(i, `[...document.querySelectorAll('[data-cmd-row][data-kind="tab"]')].map((e) => e.dataset.value.slice(4))`), A)
        await h.inWin(A, 'commandbar.close')
        // (for the current tab the bar opens with its address, which no other tab of this window has)
        assert.ok((rows.length > 0 || mode === 'current') && !rows.includes(lantern), `offers ${rows.join(', ')}`)
      })
    }
    // the first window has a tab on it as well now: that one is switched to
    await h.inWin(A, 'tab.activate', { id: two })
    await each('a tab of this window', async () => {
      let kind
      assert.equal(await opens(A, url, async () => (kind = await bar(A, 'new', 'lantern', url)), 'a tab of this window', 0), mine)
      assert.equal(kind, 'tab')
    })
    assert.equal((await t.state()).windows.length, 2)
    assert.ok((await h.bar(B)).today.includes(lantern))
    assert.deepEqual(wrong, [])
  } finally {
    await t.close()
  }
})

await part('L2', 'a pinned tab and a favorite the other window shows', async () => {
  const { t, h, A, B, two, opens, bar } = await apart()
  try {
    for (const [name, section] of [['kettle', 'pinned'], ['anchor', 'favorites']]) {
      const url = at('/' + name)
      const id = await h.inWin(B, 'tab.new', { url, section })
      await h.shows(B, id, url, 'the second window')
      await until(async () => (await h.item(id)).title === name, 'the title')
      const page = await h.wcOf(B)
      await h.inWin(A, 'tab.activate', { id: two })
      assert.equal(await opens(A, url, () => bar(A, 'new', name, url), `${section}, command bar`, 0), id)
      assert.notEqual(await h.wcOf(A), page, 'one page for both windows')
      await h.inWin(A, 'tab.activate', { id: two })
      const click = () => h.ev((_e, [i, x]) => globalThis.__swyr.shellEvalIn(i, `document.querySelector('[data-item-id="${x}"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))`), [A, id])
      assert.equal(await opens(A, url, click, `${section}, sidebar`, 0), id)
      assert.equal(await h.wcOf(B), page)
    }
  } finally {
    await t.close()
  }
})

await part('L3', 'an address from outside the app', async () => {
  const { t, h, A, B, opens } = await apart()
  try {
    const link = (url) => () => h.ev(({ app }, u) => void app.emit('open-url', { preventDefault() {} }, u), url)
    const again = (url) => () => h.ev(({ app }, u) => void app.emit('second-instance', {}, ['swyr', u], '/'), url)
    await opens(A, at('/lantern'), link(at('/lantern')), 'a link, the first window in front')
    await opens(B, at('/two'), link(at('/two')), 'a link, the second window in front')
    await opens(A, at('/four'), again(at('/four')), 'a second start, the first window in front')
    await opens(B, at('/one'), again(at('/one')), 'a second start, the second window in front')
  } finally {
    await t.close()
  }
})

await part('L4', 'an address played in another window, from the Library', async () => {
  const { t, h, A, B, lantern, opens } = await apart()
  try {
    const url = at('/lantern')
    const [wc] = await h.pagesOn(url)
    await h.ev(({ webContents }, i) => webContents.fromId(i).emit('media-started-playing'), wc)
    await h.inWin(B, 'media.close', { itemId: lantern })
    await h.inWin(A, 'library.open', { section: 'media' })
    const row = `document.querySelector('[data-media-recent-entry=${JSON.stringify(url)}]')`
    const library = () => h.ev(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://library'))?.id)
    const page = await until(library, 'the Library')
    await until(() => h.js(page, `Boolean(${row})`), 'the entry')
    await opens(A, url, () => h.js(page, `${row}.click(); 1`), 'Played earlier')
  } finally {
    await t.close()
  }
})

await part('L5', 'a bookmark, a visit, a link and a note', async () => {
  const { t, h, A, B, two, lantern, opens } = await apart()
  try {
    const url = at('/lantern')
    await h.inWin(B, 'tab.activate', { id: lantern })
    const mark = (await h.inWin(B, 'bookmark.add', { url, title: 'lantern' }), (await t.state()).bookmarks.find((b) => b.url === url).id)
    await opens(A, url, () => h.inWin(A, 'bookmark.open', { id: mark }), 'a bookmark')
    await opens(A, url, () => h.inWin(A, 'history.visit', { url }), 'a visit')
    await h.inWin(A, 'tab.activate', { id: two })
    await h.shows(A, two, at('/two'), 'the first window')
    const wc = await h.wcOf(A)
    await h.js(wc, `document.body.insertAdjacentHTML('afterbegin', '<a href="${url}" target="_blank" style="position:fixed;left:0;top:0;width:200px;height:200px;background:#eee">to</a>'); 1`)
    await opens(A, url, () => h.press(wc), 'a link for a new tab')
    await h.inWin(A, 'tab.activate', { id: two })
    await h.js(wc, `document.querySelector('a').target = ''; 1`)
    assert.equal(await opens(A, url, () => h.press(wc), 'a link', 0), two)
    // a note open in the second window
    await h.inWin(B, 'note.new', {})
    const note = await until(async () => (await t.state()).items.find((i) => i.kind === 'note'), 'the note')
    const before = await h.win(B)
    await h.ev(() => (globalThis.__raised = []))
    const id = await h.inWin(A, 'document.open', { docId: note.url.split('/').pop() })
    assert.ok(id && id !== note.id, 'the note of the other window')
    await until(async () => (await h.win(A)).activeItemId === id, 'the note in the window asked')
    assert.equal((await h.win(B)).activeItemId, before.activeItemId)
    assert.deepEqual((await h.ev(() => globalThis.__raised)).filter(([w]) => w === B), [])
  } finally {
    await t.close()
  }
})

/** a pinned tab on /songx in window A, which shows it, and on /songy in window B, which shows another tab */
async function songs() {
  const x = await start()
  const { t, h, A } = x
  try {
    const song = (name) => ({ url: at(`/${name}`), title: name, favicon: at(`/${name}.svg`) })
    const [sx, sy] = [song('songx'), song('songy')]
    const id = await h.inWin(A, 'tab.new', { url: sx.url, section: 'pinned' })
    await h.shows(A, id, sx.url, 'the first window')
    const { id: B, tab } = await h.newWindow(A)
    await h.inWin(B, 'tab.activate', { id })
    await h.shows(B, id, sx.url, 'the second window')
    const wcB = await h.wcOf(B)
    await h.js(wcB, `setTimeout(() => { location.href = ${JSON.stringify(sy.url)} }, 0); 1`)
    await h.shows(B, id, sy.url, 'the second window, sent on')
    const wcA = await h.wcOf(A)
    assert.notEqual(wcA, wcB)
    const away = async () => {
      await h.inWin(B, 'tab.activate', { id: tab })
      await h.inWin(A, 'tab.activate', { id })
      await h.shows(A, id, sx.url, 'the first window again')
      // the tab's own record is the first window's page from here on
      let kept
      await until(async () => {
        const it = await h.item(id)
        kept = [it.url, it.title, it.favicon]
        return JSON.stringify(kept) === JSON.stringify([sx.url, sx.title, sx.favicon])
      }, 'the record').catch(() => {
        throw new Error(`the tab keeps ${JSON.stringify(kept)}`)
      })
    }
    return {
      ...x, B, id, sx, sy, wcA, wcB, away,
      play: async (w, wc) => {
        assert.equal(await h.js(wc, `document.querySelector('audio').play().then(() => true, (e) => String(e))`), true)
        await until(async () => (await h.win(w)).media?.playing === true, 'the page to play')
        // the engine tells of the sound a moment later, and that marks the tab as playing again (BUGS.md 2791)
        await until(() => h.ev(({ webContents }, i) => webContents.fromId(i).isCurrentlyAudible(), wc), 'the sound')
      },
      /** the Library's Media section, opened in window A: a script run in it */
      library: async () => {
        await h.inWin(A, 'library.open', { section: 'media' })
        const wc = await until(() => h.ev(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://library'))?.id), 'the Library')
        return (code) => h.js(wc, code)
      }
    }
  } catch (err) {
    await t.close()
    throw err
  }
}
const named = ({ url, title, favicon }) => ({ url, title, favicon })
const byUrl = (list) => [...list].sort((a, b) => a.url.localeCompare(b.url))

await part('M1', 'the media bar names the page that plays', async () => {
  const { t, h, B, id, sy, wcB, play, away } = await songs()
  try {
    await play(B, wcB)
    await away()
    const bar = () =>
      h.ev(
        (_e, i) =>
          globalThis.__swyr.shellEvalIn(i, `(() => { const b = document.querySelector('[data-media]'); return b && JSON.stringify([b.dataset.media, b.querySelector('button').textContent.trim(), b.querySelector('button').title, b.querySelector('img')?.src ?? null]) })()`),
        B
      )
    const says = async (title, why) => {
      let seen
      await until(async () => (seen = await bar()) === JSON.stringify([id, title, `Go to ${title}`, sy.favicon]), 'the media bar', 5000).catch(() => {
        throw new Error(`${why}: the media bar has ${seen}, not ${title}`)
      })
    }
    await says('songy', 'out of sight')
    await h.js(wcB, `document.title = 'songy, second verse'; 1`)
    await says('songy, second verse', 'a new title')
  } finally {
    await t.close()
  }
})

await part('M2', 'Played earlier lists the page that played', async () => {
  const { t, h, A, B, id, sx, sy, wcA, wcB, play, away, library } = await songs()
  try {
    await away()
    await play(A, wcA)
    await h.inWin(A, 'media.close', { itemId: id })
    const recent = async () => (await h.inWin(A, 'library.mediaRecent')).map((m) => ({ ...named(m), windowId: m.windowId }))
    assert.deepEqual(await recent(), [{ ...sx, windowId: A }], 'the first page')
    await play(B, wcB)
    await h.inWin(B, 'media.close', { itemId: id })
    assert.deepEqual(await recent(), [{ ...sy, windowId: B }, { ...sx, windowId: A }], 'both pages')
    const inLibrary = await library()
    const rows = () => inLibrary(`JSON.stringify([...document.querySelectorAll('[data-media-recent-entry]')].map((e) => [e.dataset.mediaRecentEntry, e.querySelector('.font-semibold').textContent]))`)
    await until(async () => (await rows()) === JSON.stringify([[sy.url, sy.title], [sx.url, sx.title]]), 'the entries in the Library')
  } finally {
    await t.close()
  }
})

await part('M3', 'the Library has a row for each page that plays', async () => {
  const { t, h, A, B, sx, sy, wcA, wcB, play, away, library } = await songs()
  try {
    await away()
    await play(A, wcA)
    await play(B, wcB)
    const list = byUrl(await h.inWin(A, 'library.media'))
    assert.deepEqual(list.map((m) => ({ ...named(m), windowId: m.windowId, playing: m.playing })), [{ ...sx, windowId: A, playing: true }, { ...sy, windowId: B, playing: true }])
    const inLibrary = await library()
    const rows = () => inLibrary(`JSON.stringify([...document.querySelectorAll('[data-library="media"] [data-media]')].map((e) => [e.querySelector('.font-semibold').textContent, e.querySelector('img')?.src ?? null]).sort())`)
    await until(async () => (await rows()) === JSON.stringify([[sx.title, sx.favicon], [sy.title, sy.favicon]]), 'the rows in the Library')
  } finally {
    await t.close()
  }
})

server.close()
iconDoor.close()
if (failed.length) {
  console.log(`window-own-tabs: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('window-own-tabs: all parts passed')
