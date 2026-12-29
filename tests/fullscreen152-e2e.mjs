// A page in full screen (its own full screen button) fills the window; hidden launches, local pages:
//   F1  the page's bounds are the window's content area, it is the topmost view and its corners are square; the page's own
//       exit puts the exact layout back, the sidebar shown again
//   F2  Escape, a move to another page and a crash of the page do the same, and so does F1 with the sidebar hidden before
//   F3  View > Show Address Bar in Full Screen: off at first; on, the page starts right under the toolbar and fills the
//       rest; chosen while pages are in full screen it changes them at once, in both windows
//   F4  the choice is there again after a restart, and works
//   F5  in a split the pane that asked fills the window, and the split comes back as it was
//   F6  a pinned tab two windows show: only the window whose page asked changes
//   F7  another tab selected, the tab closed, and the page closing itself in full screen: the page and the window leave
//       full screen, and the layout is back
//   F8  the window's own full screen keeps the toolbar and the inset; a page that enters and leaves full screen inside it
//       leaves the window in full screen; the window leaving full screen takes the page out too
// The page's request and exit are the engine's own; the window's full screen is the stand-in of src/main/test/NoFocus.ts,
// so its size never changes and the system's transition is not run.
// FULL_ONLY=F3[,F4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('fullscreen152', 12)
const only = (process.env.FULL_ONLY || '').split(',').filter(Boolean)
const failed = []
const TOOLBAR = 40
const LABEL = 'Show Address Bar in Full Screen'

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><div id="film">film</div>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`

async function until(fn, label, ms = 8000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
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
    first: async () => (await t.state()).windows[0].id,
    /** what a window shows: its size and its views, the topmost last, each with its address, bounds and corner radius */
    look: (id) =>
      ev(({ BaseWindow }, i) => {
        const w = BaseWindow.fromId(i)
        const [width, height] = w.getContentSize()
        return {
          area: { x: 0, y: 0, width, height },
          full: w.isFullScreen(),
          views: w.contentView.children.map((v) => ({ url: v.webContents?.getURL() ?? '', bounds: v.getBounds(), radius: globalThis.__radius.get(v) ?? null }))
        }
      }, id),
    /** run a script in the page a window shows at an address, as a click would */
    js: (id, url, code) =>
      ev(({ BaseWindow }, [i, u, c]) => {
        const v = BaseWindow.fromId(i).contentView.children.find((x) => x.webContents?.getURL() === u)
        if (!v) throw new Error('not shown: ' + u)
        return v.webContents.executeJavaScript(c, true)
      }, [id, url, code]),
    /** whether each loaded page at an address has an element in full screen */
    inFull: (url) =>
      ev(({ webContents }, u) => Promise.all(webContents.getAllWebContents().filter((c) => c.getURL() === u).map((c) => c.executeJavaScript('Boolean(document.fullscreenElement)'))), url),
    enter: async (id, url) => {
      await h.js(id, url, "document.getElementById('film').requestFullscreen().then(() => true)")
      await until(async () => (await h.look(id)).full && (await h.win(id)).fullscreen, 'the window in full screen')
      // the page is told its new size
      await sleep(300)
    },
    /** whether a window shows a page at an address that has a live renderer and is not loading */
    live: (id, url) =>
      ev(({ BaseWindow }, [i, u]) => {
        const wc = BaseWindow.fromId(i).contentView.children.find((x) => x.webContents?.getURL() === u)?.webContents
        return Boolean(wc) && !wc.isCrashed() && !wc.isLoading()
      }, [id, url]),
    leave: (id, url) => h.js(id, url, 'document.exitFullscreen().then(() => true)'),
    /** the menu bar's item: whether it is ticked, after a click when asked for one */
    item: (click = false) =>
      ev(({ Menu }, [label, press]) => {
        const view = Menu.getApplicationMenu().items.find((m) => m.label === 'View')
        const it = view.submenu.items.find((m) => m.label === label)
        if (!it) return null
        if (press) it.click()
        return { type: it.type, checked: it.checked, enabled: it.enabled }
      }, [LABEL, click]),
    open: async (id, url) => {
      await h.inWin(id, 'tab.new', { url })
      await until(async () => (await h.look(id)).views.some((v) => v.url === url), url)
      await t.waitIdle()
      return (await h.win(id)).activeItemId
    },
    /** the layout is what it was, to the point */
    back: async (id, before, label) => {
      try {
        await until(async () => JSON.stringify(await h.look(id)) === JSON.stringify(before), label, 5000)
      } catch {
        assert.deepEqual(await h.look(id), before, label)
      }
    }
  }
  return h
}

async function start(opts) {
  const t = await launch(opts)
  await t.app.evaluate(({ View, WebContentsView }) => {
    globalThis.__radius = new WeakMap()
    for (const proto of [WebContentsView.prototype, View.prototype]) {
      if (!Object.hasOwn(proto, 'setBorderRadius')) continue
      const set = proto.setBorderRadius
      proto.setBorderRadius = function (r) {
        globalThis.__radius.set(this, r)
        return set.call(this, r)
      }
    }
  })
  return Object.assign(t, { h: bind(t) })
}

/** the page fills the area under `top`, topmost and square, and is told that size */
async function fills(h, id, url, top, label) {
  const s = await h.look(id)
  const page = s.views.at(-1)
  assert.equal(page.url, url, `${label}: the page is the topmost view`)
  assert.deepEqual(page.bounds, { x: 0, y: top, width: s.area.width, height: s.area.height - top }, `${label}: bounds`)
  assert.equal(page.radius, 0, `${label}: square corners`)
  assert.equal(s.views.length, 2, `${label}: only the shell is behind it`)
  assert.deepEqual(await h.js(id, url, '[innerWidth, innerHeight]'), [s.area.width, s.area.height - top], `${label}: the size the page sees`)
  assert.equal((await h.win(id)).sidebarVisible, false, `${label}: no sidebar`)
}

const parts = {
  async F1(t) {
    const { h } = t
    const w = await h.first()
    const a = at('one')
    await h.open(w, a)
    const before = await h.look(w)
    assert.equal(before.views.at(-1).bounds.x, 260)
    assert.equal(before.views.at(-1).bounds.y, TOOLBAR)
    await h.enter(w, a)
    await fills(h, w, a, 0, 'F1')
    await h.leave(w, a)
    await h.back(w, before, 'F1: the layout before')
    assert.equal((await h.win(w)).sidebarVisible, true)
  },
  async F2(t) {
    const { h } = t
    const w = await h.first()
    await h.open(w, at('two'))
    const out = {
      escape: () =>
        h.ev(({ webContents }, u) => {
          const c = webContents.getAllWebContents().find((x) => x.getURL() === u)
          for (const type of ['keyDown', 'keyUp']) c.sendInputEvent({ type, keyCode: 'Escape' })
        }, at('two')),
      crash: () => h.ev(({ webContents }, u) => webContents.getAllWebContents().find((x) => x.getURL() === u).forcefullyCrashRenderer(), at('two')),
      move: () => h.js(w, at('two'), `void (location.href = ${JSON.stringify(at('three'))})`)
    }
    for (const [name, go] of Object.entries(out)) {
      const before = await h.look(w)
      await h.enter(w, at('two'))
      await fills(h, w, at('two'), 0, `F2 ${name}`)
      await go()
      if (name === 'move') before.views.at(-1).url = at('three')
      await h.back(w, before, `F2 ${name}: the layout before`)
      await t.waitIdle()
      // a crashed page is loaded again a moment after the crash, and until then it is not loading: waitIdle returns at once
      await until(() => h.live(w, before.views.at(-1).url), `F2 ${name}: the page back and loaded`)
    }
    // the sidebar hidden before stays hidden
    await h.inWin(w, 'sidebar.toggle')
    const before = await h.look(w)
    assert.equal(before.views.at(-1).bounds.x, 8)
    await h.enter(w, at('three'))
    await fills(h, w, at('three'), 0, 'F2 hidden sidebar')
    // the edge that shows a hidden sidebar over the page does not in full screen
    await h.inWin(w, 'sidebar.peek', { show: true })
    assert.equal((await h.win(w)).overlay, null, 'F2: no sidebar over the page')
    await h.leave(w, at('three'))
    await h.back(w, before, 'F2: the hidden sidebar')
    assert.equal((await h.win(w)).sidebarVisible, false)
    await h.inWin(w, 'sidebar.toggle')
  },
  async F3(t) {
    const { h } = t
    const w = await h.first()
    await h.open(w, at('four'))
    const w2 = await h.inWin(w, 'window.new')
    await h.open(w2, at('five'))
    const before = [await h.look(w), await h.look(w2)]
    assert.deepEqual(await h.item(), { type: 'checkbox', checked: false, enabled: true }, 'F3: the menu item')
    await h.enter(w, at('four'))
    await h.enter(w2, at('five'))
    await fills(h, w, at('four'), 0, 'F3 off')
    for (const [checked, top] of [[true, TOOLBAR], [false, 0], [true, TOOLBAR]]) {
      await h.item(true)
      await until(async () => (await h.item()).checked === checked, `the tick ${checked}`)
      await sleep(300)
      await fills(h, w, at('four'), top, `F3 ${checked}`)
      await fills(h, w2, at('five'), top, `F3 ${checked}, the other window`)
    }
    // the shell draws its toolbar at its usual height above the page
    const bar = await h.ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children[0].webContents.executeJavaScript("(({ top, height }) => ({ top, height }))(document.querySelector('[data-toolbar]').getBoundingClientRect())"), w)
    assert.deepEqual(bar, { top: 0, height: TOOLBAR })
    await h.leave(w, at('four'))
    await h.leave(w2, at('five'))
    await h.back(w, before[0], 'F3: the layout before')
    await h.back(w2, before[1], 'F3: the layout before, the other window')
    await h.item(true)
    await until(async () => (await h.item()).checked === false, 'the tick gone')
    await h.inWin(w2, 'window.close')
    await until(async () => (await t.state()).windows.length === 1, 'one window')
  },
  async F4() {
    const dir = tmpDir('swyr-full-')
    let t = await start({ userData: dir })
    const url = at('six')
    try {
      await t.h.open(await t.h.first(), url)
      assert.equal((await t.h.item())?.checked, false, 'F4: off at first')
      await t.h.item(true)
      await until(async () => (await t.h.item()).checked, 'F4: the tick')
    } finally {
      await t.close({ keepProfile: true })
    }
    t = await start({ userData: dir })
    try {
      const w = await t.h.first()
      await until(async () => (await t.h.look(w)).views.some((v) => v.url === url), 'F4: the tab again')
      await t.waitIdle()
      assert.equal((await t.state()).settings.addressBarInFullScreen, true)
      assert.equal((await t.h.item()).checked, true, 'F4: ticked after the restart')
      await t.h.enter(w, url)
      await fills(t.h, w, url, TOOLBAR, 'F4')
    } finally {
      await t.close()
    }
  },
  async F5(t) {
    const { h } = t
    const w = await h.first()
    const left = await h.open(w, at('left'))
    const right = await h.open(w, at('right'))
    await h.inWin(w, 'tab.activate', { id: left })
    await h.inWin(w, 'split.add', { itemId: right })
    await until(async () => (await h.look(w)).views.length === 3, 'both panes')
    await sleep(300)
    const places = async () => (await h.look(w)).views.map((v) => [v.url, v.bounds]).sort((a, b) => a[0].localeCompare(b[0]))
    const before = await places()
    for (const url of [at('left'), at('right')]) {
      await h.enter(w, url)
      await fills(h, w, url, 0, `F5 ${url.slice(-5)}`)
      await h.leave(w, url)
      await until(async () => JSON.stringify(await places()) === JSON.stringify(before), 'F5: the split as it was').catch(async () => assert.deepEqual(await places(), before))
      assert.equal((await h.win(w)).sidebarVisible, true)
    }
  },
  async F6(t) {
    const { h } = t
    const w = await h.first()
    const url = at('pinned')
    const id = await h.open(w, url)
    await h.inWin(w, 'tab.pin', { id })
    const w2 = await h.inWin(w, 'window.new')
    await h.inWin(w2, 'tab.activate', { id })
    await until(async () => (await h.look(w2)).views.some((v) => v.url === url), 'the pinned tab in the other window')
    await t.waitIdle()
    const before = [await h.look(w), await h.look(w2)]
    await h.enter(w2, url)
    await fills(h, w2, url, 0, 'F6')
    assert.deepEqual(await h.look(w), before[0], 'F6: the other window stays')
    await h.leave(w2, url)
    await h.back(w2, before[1], 'F6: the layout before')
    assert.deepEqual(await h.look(w), before[0])
    await h.inWin(w2, 'window.close')
    await until(async () => (await t.state()).windows.length === 1, 'one window')
  },
  async F7(t) {
    const { h } = t
    const w = await h.first()
    const other = await h.open(w, at('other'))
    const before = await h.look(w)
    const film = await h.open(w, at('film'))
    await h.enter(w, at('film'))
    await fills(h, w, at('film'), 0, 'F7')
    await h.inWin(w, 'tab.activate', { id: other })
    await h.back(w, before, 'F7: another tab, in the usual layout')
    await until(async () => (await h.inFull(at('film'))).join() === 'false', 'F7: the page left full screen')
    await h.inWin(w, 'tab.activate', { id: film })
    await sleep(300)
    assert.deepEqual((await h.look(w)).views.at(-1).bounds, before.views.at(-1).bounds, 'F7: the tab comes back in the usual layout')
    assert.equal((await h.look(w)).views.at(-1).radius, before.views.at(-1).radius)
    // it can go again, and from one element to another; then its tab closes
    await h.enter(w, at('film'))
    await h.js(w, at('film'), 'document.documentElement.requestFullscreen().then(() => true)')
    await sleep(300)
    await fills(h, w, at('film'), 0, 'F7 again')
    await h.inWin(w, 'tab.close', { id: film })
    await until(async () => !(await h.look(w)).full, 'F7: the window left full screen')
    await h.inWin(w, 'tab.activate', { id: other })
    await h.back(w, before, 'F7: the tab closed')
    // a page that goes by itself
    await h.open(w, at('gone'))
    await h.enter(w, at('gone'))
    await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).close(), at('gone'))
    await until(async () => !(await h.look(w)).full && (await h.win(w)).sidebarVisible, 'F7: the window left full screen with the page')
  },
  async F8(t) {
    const { h } = t
    const w = await h.first()
    const url = at('green')
    await h.open(w, url)
    const windowed = await h.look(w)
    const own = (on) => h.ev(({ BaseWindow }, [i, v]) => BaseWindow.fromId(i).setFullScreen(v), [w, on])
    await own(true)
    await until(async () => (await h.win(w)).fullscreen, 'the window in full screen')
    const before = await h.look(w)
    const { area } = before
    assert.deepEqual(before.views.at(-1).bounds, { x: 8, y: TOOLBAR, width: area.width - 16, height: area.height - TOOLBAR - 8 }, 'F8: the layout of a window in full screen')
    await h.enter(w, url)
    await fills(h, w, url, 0, 'F8')
    await h.leave(w, url)
    await h.back(w, before, 'F8: the window stays in full screen')
    await h.enter(w, url)
    await own(false)
    await h.back(w, windowed, 'F8: the window left full screen')
    await until(async () => (await h.inFull(url)).join() === 'false', 'F8: the page left it too')
  }
}

const t = await start()
for (const [name, part] of Object.entries(parts)) {
  if (only.length && !only.includes(name)) continue
  try {
    await part(t)
    console.log(`ok ${name}`)
  } catch (e) {
    failed.push(name)
    console.log(`FAILED ${name}: ${e.message}`)
    // the next part starts from a window that is not in full screen, with the sidebar shown
    await t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().forEach((w) => w.setFullScreen(false)))
    const s = await t.state()
    for (const x of s.windows.slice(1)) await t.h.inWin(x.id, 'window.close').catch(() => undefined)
    if (!s.settings.sidebarVisible) await t.dispatch('sidebar.toggle')
    await sleep(500)
  }
}
await t.close()
server.close()
if (failed.length) {
  console.log(`fullscreen152: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('fullscreen152: all passed')
