// The menu bar with no browser window in front, and the window a link or a file from another app goes to; hidden
// launches, local pages:
//   N1  the menu with a window, with none and with another kind of window in front: which items can be chosen
//   N2  with no window New Tab, Open Location, Reopen Closed Tab, History and the others open one window and act in it
//   N3  a link goes to the regular window used last when a private or a blank one is in front, and that window alone is
//       brought forward; with no regular window it gets a new one
//   N4  a file does the same, and opens in a blank window in front
//   N5  a minimized window is restored before it is brought forward for a link and for a file
//   N6  with a window in front that is no browser window, Close Tab closes no tab: the close goes to that window
//   N7  with developer tools in front Reload and Developer Tools act on their page, and the zoom of the tab stays
//   N8  Open File with a private window in front: the file goes to the window used last that is not private, which comes
//       forward, and is restored first when it is minimized
//   N9  a test run cannot take a window out of the Dock (src/main/test/NoFocus.ts)
//   N10 the focus going from developer tools to About is noticed: their items are disabled
// Which window has the focus, whether swyr is the active app and what is minimized are stand-ins; calls that raise,
// restore or close a window through the system are noted. Nothing here shows what the system does with them.
// NOWIN_ONLY=N3[,N4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('nowindow169', 12)
const only = (process.env.NOWIN_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`

async function until(fn, label, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const got = await fn()
    if (got) return got
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

async function start() {
  const t = await launch()
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await ev(({ app, BaseWindow, Menu }) => {
    // (a test run quits with its last window)
    app.removeAllListeners('window-all-closed').on('window-all-closed', () => undefined)
    globalThis.__stubbed = Object.fromEntries(['focus', 'restore'].map((n) => [n, !/native code/.test(Function.prototype.toString.call(BaseWindow.prototype[n]))]))
    const sys = (globalThis.__sys = { front: 0, active: false, minimized: [], calls: [] })
    app.isActive = () => sys.active
    BaseWindow.prototype.isFocused = function () {
      return sys.active && sys.front === this.id
    }
    BaseWindow.prototype.isMinimized = function () {
      return sys.minimized.includes(this.id)
    }
    BaseWindow.prototype.restore = function () {
      sys.calls.push(['restore', this.id])
      sys.minimized = sys.minimized.filter((id) => id !== this.id)
    }
    BaseWindow.prototype.focus = function () {
      sys.calls.push(['focus', this.id])
    }
    Menu.sendActionToFirstResponder = (action) => void sys.calls.push(['system', action])
    globalThis.__swyr.setSourceApp(null)
  })
  const h = {
    t,
    ev,
    state: () => t.state(),
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (id) => (await t.state()).windows.find((w) => w.id === id),
    /** the person comes to a window (0: to one that is no browser window) */
    front: async (id) => {
      await ev(({ BaseWindow }, i) => {
        const before = globalThis.__sys.front
        Object.assign(globalThis.__sys, { active: true, front: i })
        if (before && before !== i) BaseWindow.fromId(before)?.emit('blur')
        if (i) BaseWindow.fromId(i).emit('focus')
      }, id)
      await sleep(250)
    },
    calls: () => ev(() => globalThis.__sys.calls.splice(0)),
    /** every item of the menu bar that is a command: its place and name, and whether it can be chosen */
    items: () =>
      ev(({ Menu }) => {
        const out = {}
        const walk = (menu, at) => {
          for (const it of menu.items) {
            if (it.type === 'separator' || !it.visible) continue
            const name = at + it.label
            if (it.submenu) walk(it.submenu, name + ' > ')
            else out[name] = it.role ? 'system' : it.enabled
          }
        }
        for (const top of Menu.getApplicationMenu().items) if (top.submenu) walk(top.submenu, (top.label || top.role) + ' > ')
        return out
      }),
    /** choose an item as a person can: not one that is disabled */
    choose: (name, force = false) =>
      ev(({ Menu }, [n, f]) => {
        let menu = Menu.getApplicationMenu()
        const steps = n.split(' > ')
        let it
        for (const s of steps) {
          it = menu.items.find((m) => m.label === s && m.visible)
          if (!it) throw new Error('no item ' + n)
          menu = it.submenu
        }
        if (it.enabled || f) it.click()
        return it.enabled
      }, [name, force]),
    closeAll: async () => {
      await ev(({ BaseWindow }) => BaseWindow.getAllWindows().forEach((w) => w.close()))
      await t.waitFor((s) => s.windows.length === 0, 'no window')
      await sleep(200)
      await h.calls()
    },
    open: async (w, p) => {
      const id = await h.inWin(w, 'tab.new', { url: at(p) })
      await until(async () => (await h.state()).items.find((i) => i.id === id)?.title === p, p)
      return id
    },
    /** the tab at an address: once it is there, the id of the window whose list it is in */
    where: (url) =>
      until(async () => {
        const s = await h.state()
        const it = s.items.find((i) => i.url === url)
        return it && s.windows.find((w) => (it.blankWindow !== undefined ? w.id === it.blankWindow : w.windowKey === it.windowKey))?.id
      }, 'a tab at ' + url),
    link: (url) => ev(({ app }, u) => void app.emit('open-url', { preventDefault: () => undefined }, u), url),
    file: (f) => ev(({ app }, p) => void app.emit('open-file', { preventDefault: () => undefined }, p), f)
  }
  h.A = (await t.state()).windows[0].id
  return h
}

async function part(name, title, fn) {
  if (only.length && !only.includes(name)) return
  const h = await start()
  try {
    await fn(h)
    console.log(`ok ${name} ${title}`)
  } catch (e) {
    failed.push(name)
    console.log(`FAILED ${name} ${title}: ${e.message}`)
  } finally {
    await h.t.close()
  }
}

/** disabled with no browser window in front */
const IN_FRONT = [
  'File > New Note in Split View', 'File > Edit Current URL', 'File > Close Tab', 'File > Save Page As…', 'File > Print…',
  'Edit > Find…', 'Edit > Find and Replace…', 'Edit > Find Next', 'Edit > Find Previous', 'Edit > Jump to Selection', 'Edit > Copy URL', 'Edit > Copy URL as Markdown',
  'View > Hide Sidebar', 'View > Move Focus to Sidebar or Page', 'View > Reader Mode', 'View > Add Split View', 'View > Close Split Pane', 'View > Next Split Pane',
  'View > Previous Split Pane', 'View > Toggle Split Layout', ...[1, 2, 3, 4].map((n) => `View > Focus Split Pane > Pane ${n}`),
  'View > Reload Page', 'View > Force Reload Page', 'View > Stop Loading', 'View > Zoom In', 'View > Zoom Out', 'View > Actual Size', 'View > Enter Full Screen',
  'View > Developer > Developer Tools', 'View > Developer > JavaScript Console', 'View > Developer > View Page Source',
  'Archive > Archive All Today Tabs', 'Archive > Bookmark This Page',
  'Tabs > Pin Tab', 'Tabs > Add to Favorites', 'Tabs > Rename Tab…', 'Tabs > Duplicate Tab', 'Tabs > Mute Tab', 'Tabs > Capture',
  'Tabs > Next Tab', 'Tabs > Previous Tab', 'Tabs > Cycle Recent Tabs', 'Tabs > Back', 'Tabs > Forward',
  ...Array.from({ length: 9 }, (_, i) => [`Tabs > Go to Sidebar Item > Item ${i + 1}`, `Tabs > Go to Favorite > Favorite ${i + 1}`]).flat()
].sort()

await part('N1', 'the items that need a browser window in front are disabled without one', async (h) => {
  const off = (items) => Object.keys(items).filter((k) => items[k] === false).sort()
  await h.open(h.A, 'one')
  await h.front(h.A)
  const all = await h.items()
  assert.deepEqual(off(all), [], 'with a browser window in front')
  await h.front(0)
  let now = await h.items()
  assert.deepEqual(Object.keys(now), Object.keys(all), 'the items, with another window in front')
  assert.deepEqual(off(now), IN_FRONT, 'with another window in front')
  assert.deepEqual([now['File > Close Window'], now['Window > Minimize']], ['system', 'system'])
  await h.front(h.A)
  assert.deepEqual(await h.items(), all, 'back in the browser window')
  await h.closeAll()
  now = await h.items()
  assert.deepEqual(Object.keys(now), Object.keys(all), 'the items with no window')
  assert.deepEqual(off(now), [...IN_FRONT, 'Window > Minimize'].sort(), 'with no window')
  assert.equal(now['File > Close Window'], 'system')
})

await part('N2', 'with no window a command opens one window and acts in it', async (h) => {
  const kept = await h.open(h.A, 'kept')
  const closed = await h.open(h.A, 'closed')
  await h.inWin(h.A, 'tab.close', { id: closed })
  const one = async (name) => {
    await h.closeAll()
    const before = (await h.state()).items.map((i) => i.id)
    assert.equal(await h.choose(name), true, name + ' is disabled')
    const s = await h.t.waitFor((x) => x.windows.length > 0, 'a window for ' + name, 6000)
    await sleep(400)
    const now = await h.state()
    assert.equal(now.windows.length, 1, name + ': windows')
    const w = now.windows[0]
    assert.ok(!w.incognito && !w.blank && w.windowKey, name + ': a regular window')
    assert.equal(now.items.find((i) => i.id === kept)?.windowKey, w.windowKey, name + ': it has the tabs the last window left')
    assert.ok(s)
    return { w, item: now.items.find((i) => i.id === w.activeItemId), added: now.items.filter((i) => !before.includes(i.id)) }
  }
  let r = await one('Archive > Reopen Closed Tab')
  assert.deepEqual([r.item?.url, r.added.length], [at('closed'), 1])
  r = await one('File > New Tab')
  assert.deepEqual(r.added.map((i) => i.url.replace(/\/$/, '')), ['swyr://newtab'])
  assert.equal(r.w.activeItemId, r.added[0].id)
  r = await one('File > Open Location')
  assert.deepEqual([r.w.overlay?.kind, r.w.overlay?.mode, r.added.length], ['commandbar', 'current', 0])
  // (hidden windows never have the keyboard: this is the page swyr gave it to last, and the field that has it there)
  const typing = async () =>
    (await h.ev(() => globalThis.__swyr.focusedTarget())) === 'overlay' && (await h.ev((_e, i) => globalThis.__swyr.overlayEvalIn(i, "document.activeElement?.tagName === 'INPUT'"), r.w.id))
  await until(typing, 'the address field to have the keyboard')
  await sleep(1000)
  assert.equal(await typing(), true, 'the address field lost the keyboard')

  for (const [name, url] of [
    ['Archive > History', 'swyr://history'],
    ['Archive > Library', 'swyr://library'],
    ['Archive > Bookmarks', 'swyr://library'],
    ['Archive > Open Archive', 'swyr://archive'],
    ['lathe > Settings…', 'swyr://settings'],
    ['lathe > Extensions', 'swyr://extensions'],
    ['lathe > Welcome Guide', 'swyr://onboarding'],
    ['help > Keyboard Shortcuts', 'swyr://settings'],
    ['File > New Note', 'swyr://note/'],
    ['File > New Canvas', 'swyr://canvas/']
  ]) {
    r = await one(name.replace('help', Object.keys(await h.items()).find((k) => k.endsWith('Keyboard Shortcuts')).split(' > ')[0]))
    assert.ok(r.item?.url.startsWith(url), `${name} shows ${r.item?.url}`)
  }
  for (const [name, dialog] of [['File > New Live Folder…', 'liveFolder'], ['lathe > Clear Browsing Data…', 'clearBrowsingData']]) {
    r = await one(name)
    assert.deepEqual([r.w.overlay?.kind, r.w.overlay?.dialog], ['dialog', dialog])
  }
  r = await one('Tabs > Search Open Tabs…')
  assert.deepEqual([r.w.overlay?.kind, r.w.overlay?.mode], ['commandbar', 'tabs'])
  await one('Archive > Downloads')
  // these made their own window before
  await h.closeAll()
  await h.choose('File > New Window')
  await sleep(600)
  assert.equal((await h.state()).windows.length, 1, 'New Window')
})

await part('N3', 'a link from another app goes to the regular window used last', async (h) => {
  const { A } = h
  await h.open(A, 'a')
  const B = await h.inWin(A, 'window.new')
  await h.open(B, 'b')
  const C = await h.inWin(A, 'window.new')
  await h.open(C, 'c')
  const priv = await h.inWin(A, 'window.newIncognito')
  const blank = await h.inWin(A, 'window.newBlank')
  for (const [i, [used, other]] of [[B, priv], [B, blank], [C, priv], [A, blank]].entries()) {
    await h.front(used)
    await h.front(other)
    const before = new Map((await h.state()).windows.map((w) => [w.id, w.activeItemId]))
    await h.calls()
    await h.link(at('link' + i))
    assert.equal(await h.where(at('link' + i)), used, `link ${i}: the window`)
    await sleep(200)
    assert.deepEqual(await h.calls(), [['focus', used]], `link ${i}: the windows brought forward`)
    for (const w of (await h.state()).windows) if (w.id !== used) assert.equal(w.activeItemId, before.get(w.id), 'another window changed')
  }
  // a regular window in front takes it itself
  await h.front(B)
  await h.link(at('own'))
  assert.equal(await h.where(at('own')), B)
  // no regular window
  for (const w of [A, B, C]) await h.inWin(w, 'window.close')
  await h.t.waitFor((s) => s.windows.length === 2, 'the private and the blank window')
  await h.front(priv)
  await h.link(at('fresh'))
  const fresh = await h.where(at('fresh'))
  assert.ok(![priv, blank].includes(fresh))
  assert.equal((await h.state()).windows.length, 3)
})

const dir = tmpDir('swyr-nowin-')
const fileOf = (name) => {
  const f = path.join(dir, name + '.html')
  fs.writeFileSync(f, `<!doctype html><title>${name}</title>`)
  return [f, 'file://' + f]
}
await part('N4', 'a file from another app goes to the window used last that is not private', async (h) => {
  const { A } = h
  const B = await h.inWin(A, 'window.new')
  const priv = await h.inWin(A, 'window.newIncognito')
  await h.front(B)
  await h.front(priv)
  await h.calls()
  const [f1, u1] = fileOf('first')
  await h.file(f1)
  assert.equal(await h.where(u1), B)
  await sleep(200)
  assert.deepEqual(await h.calls(), [['focus', B]])
  const blank = await h.inWin(A, 'window.newBlank')
  await h.front(blank)
  const [f2, u2] = fileOf('second')
  await h.file(f2)
  assert.equal(await h.where(u2), blank)
})

await part('N5', 'a minimized window is restored for a link and for a file', async (h) => {
  const { A } = h
  await h.front(A)
  for (const [i, send] of [() => h.link(at('low')), () => h.file(fileOf('low')[0])].entries()) {
    await h.ev((_e, id) => void (globalThis.__sys.minimized = [id]), A)
    await h.calls()
    await send()
    await h.where(i ? fileOf('low')[1] : at('low'))
    await sleep(200)
    assert.deepEqual(await h.calls(), [['restore', A], ['focus', A]], i ? 'a file' : 'a link')
    // one that is not minimized is not restored
    await send()
    await sleep(500)
    assert.deepEqual(await h.calls(), [['focus', A]])
  }
})

const closeKeys = (h) =>
  h.ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.filter((i) => i.label.startsWith('Close ')).map((i) => [i.label, i.role ?? null, i.accelerator ?? null]))
await part('N6', 'with a window in front that is no browser window, Close Tab closes no tab', async (h) => {
  const { A } = h
  await h.open(A, 'one')
  const two = await h.open(A, 'two')
  await h.front(A)
  const own = await closeKeys(h)
  assert.deepEqual(own, [['Close Tab', null, 'Cmd+W'], ['Close Window', null, 'Cmd+Shift+W']])
  await h.calls()
  // the menu is not told yet: the item is still the one for the tab
  await h.ev(() => void (globalThis.__sys.front = 0))
  assert.equal(await h.choose('File > Close Tab'), true)
  await sleep(500)
  assert.equal((await h.win(A)).activeItemId, two, 'the tab behind was closed')
  assert.deepEqual(await h.calls(), [['system', 'performClose:']])
  await h.choose('View > Zoom In')
  assert.equal(await h.choose('File > Close Window'), true)
  await sleep(500)
  assert.ok(await h.win(A), 'the window behind was closed')
  assert.deepEqual(await h.calls(), [['system', 'performClose:']])
  // and once it is, the key belongs to the system's Close
  await h.ev(({ BaseWindow }, id) => void BaseWindow.fromId(id).emit('blur'), A)
  await sleep(250)
  assert.deepEqual(await closeKeys(h), [['Close Tab', null, null], ['Close Window', 'close', 'Cmd+W'], ['Close Window', 'close', 'Cmd+Shift+W']])
  await h.front(A)
  assert.deepEqual(await closeKeys(h), own)
  await h.choose('File > Close Tab')
  await until(async () => !(await h.state()).items.some((i) => i.id === two), 'Close Tab in the browser window')
})

await part('N7', 'with developer tools in front Reload acts on their page and the zoom stays', async (h) => {
  const { A } = h
  await h.open(A, 'one')
  await h.front(A)
  const B = await h.inWin(A, 'window.new')
  await h.open(B, 'two')
  // the developer tools of the page in the first window, while the second was used last
  await h.front(B)
  await h.ev(({ webContents }, u) => {
    const page = webContents.getAllWebContents().find((c) => c.getURL() === u)
    page.isDevToolsFocused = () => globalThis.__sys.tools === true
    globalThis.__loads = []
    for (const c of webContents.getAllWebContents()) c.on('did-start-navigation', (d) => d.isMainFrame && globalThis.__loads.push(d.url))
    globalThis.__sys.tools = true
  }, at('one'))
  await h.front(0)
  const items = await h.items()
  assert.deepEqual(['View > Reload Page', 'View > Force Reload Page', 'View > Developer > Developer Tools', 'View > Developer > JavaScript Console', 'View > Zoom In', 'Tabs > Back', 'Edit > Find…'].map((n) => items[n]), [true, true, true, true, false, false, false])
  await h.choose('View > Reload Page')
  await until(async () => (await h.ev(() => globalThis.__loads)).length, 'a reload')
  await sleep(300)
  assert.deepEqual(await h.ev(() => globalThis.__loads), [at('one')], 'the page that was loaded again')
  // chosen from a menu that is a moment behind
  await h.choose('View > Zoom In', true)
  await sleep(200)
  assert.deepEqual(await h.ev(({ webContents }, us) => webContents.getAllWebContents().filter((c) => us.includes(c.getURL())).map((c) => c.getZoomLevel()), [at('one'), at('two')]), [0, 0])
  // developer tools of a page that is not in front of its window: nothing to act on
  await h.ev(() => void (globalThis.__sys.tools = false))
  await h.front(B)
  await h.front(0)
  assert.equal((await h.items())['View > Reload Page'], false)
})

await part('N8', 'a file chosen with Open File in a private window goes to the window used last that is not private', async (h) => {
  const { A } = h
  const B = await h.inWin(A, 'window.new')
  const priv = await h.inWin(A, 'window.newIncognito')
  await h.front(B)
  await h.front(priv)
  const before = (await h.win(priv)).activeItemId
  for (const [name, low] of [['picked', false], ['pickedlow', true]]) {
    await h.ev((_e, ids) => void (globalThis.__sys.minimized = ids), low ? [B] : [])
    await h.calls()
    const [f, url] = fileOf(name)
    // (a test run shows no file panel: the command is given the path the panel gives it)
    await h.inWin(priv, 'file.open', { path: f })
    assert.equal(await h.where(url), B, name + ': the window')
    await sleep(200)
    assert.deepEqual(await h.calls(), low ? [['restore', B], ['focus', B]] : [['focus', B]], name)
    assert.equal((await h.win(priv)).activeItemId, before, 'the private window changed')
  }
})

await part('N9', 'a test run cannot take a window out of the Dock', async (h) => {
  assert.deepEqual(await h.ev(() => globalThis.__stubbed), { focus: true, restore: true })
})

await part('N10', 'from developer tools to About the items of the developer tools are disabled', async (h) => {
  const { A } = h
  await h.open(A, 'one')
  await h.front(A)
  await h.ev(({ webContents }, u) => {
    const page = webContents.getAllWebContents().find((c) => c.getURL() === u)
    page.isDevToolsFocused = () => globalThis.__sys.tools === true
    // stands for the page of the developer tools
    const heard = []
    globalThis.__toolsBlur = () => heard.forEach((fn) => fn())
    Object.defineProperty(page, 'devToolsWebContents', { configurable: true, value: { on: (name, fn) => name === 'blur' && heard.push(fn) } })
    page.emit('devtools-opened')
  }, at('one'))
  const reload = async () => (await h.items())['View > Reload Page']
  const toTools = async () => {
    await h.ev(() => void (globalThis.__sys.tools = true))
    await h.front(A)
    await h.front(0)
    assert.equal(await reload(), true, 'in developer tools')
  }
  await toTools()
  // About is open already, and clicked
  await h.ev(() => {
    globalThis.__sys.tools = false
    globalThis.__toolsBlur()
  })
  await sleep(250)
  assert.equal(await reload(), false, 'in About')
  // About is opened from the menu
  await toTools()
  await h.ev(() => void (globalThis.__sys.tools = false))
  await h.choose('lathe > About lathe')
  await sleep(250)
  assert.equal(await reload(), false, 'in About, opened from the menu')
})

server.close()
if (failed.length) {
  console.log(`nowindow169: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('nowindow169: all passed')
