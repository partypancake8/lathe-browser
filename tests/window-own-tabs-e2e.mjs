// Each regular window has its own unpinned tabs; pinned tabs and favorites are the same in every window. Hidden
// launches, local pages:
//   W1  a new window (File menu, Dock menu, the app started again) has no unpinned tab but its new tab; the first window
//       keeps its tabs and its selection
//   W2  tabs opened, selected, sent somewhere and closed in one window change nothing in the other, both ways; the
//       command bar's Switch goes to the window a tab is in
//   W3  pinned tabs and favorites are listed in both windows; one shown in both has a page of its own in each, and each
//       window's address goes by its own page; unpinned, it is a tab of the window that unpinned it
//   W4  a window closed beside another sends its tabs to the archive (Reopen Closed Tab brings one back where it is asked
//       for); the last window's tabs stay for the next window
//   W5  quit and start again: both windows, each with its own tabs and the tab it showed; after a crash each with its tabs
//   W6  a state file of a version whose windows shared one list: every tab is in the front window, none is lost
// WINTABS_ONLY=W3[,W4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('window-own-tabs', 8)
const only = (process.env.WINTABS_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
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
    const shown = (await h.win(B)).activeItemId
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
    assert.ok(shown, 'the second window was left with no tab')
    // Next Tab and Archive All Today Tabs keep to the window
    for (let i = 0; i < 3; i++) {
      await h.inWin(B, 'tab.next')
      assert.ok([blank, four].includes((await h.win(B)).activeItemId), 'Next Tab left the window')
    }
    // Switch in the command bar (tab.activate) for a tab of the other window: that window shows it, this one stays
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
    const pin = await h.inWin(A, 'tab.new', { url: at('/pin') })
    await h.inWin(A, 'tab.pin', { id: pin })
    const fav = await h.inWin(A, 'tab.new', { url: at('/fav') })
    await h.inWin(A, 'tab.favorite', { id: fav })
    const { id: B, tab: blank } = await h.newWindow(A)
    for (const w of [A, B]) {
      const { all, today } = await h.bar(w)
      assert.ok(all.includes(pin) && all.includes(fav), 'a window does not list the pinned tab and the favorite')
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
    }
    // unpinned in the second window: its tab, and the first window goes on to another
    await h.inWin(A, 'tab.activate', { id: pin })
    await h.inWin(B, 'tab.activate', { id: pin })
    await h.inWin(B, 'tab.unpin', { id: pin })
    await h.lists(B, [blank, pin], 'the window that unpinned it')
    await h.lists(A, [one, two], 'the other window')
    const next = (await h.win(A)).activeItemId
    assert.ok(next && next !== pin, 'the other window still shows the tab, or nothing')
    await until(async () => (await h.page(A)).startsWith('http'), 'a page in the other window')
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
    await h.inWin(B, 'window.close')
    let s = await t.waitFor((x) => x.windows.length === 1, 'one window')
    assert.ok(!s.items.some((i) => i.id === three), 'a tab of the closed window is still open')
    assert.deepEqual(s.archive.map((a) => [a.item.id, a.reason]), [[three, 'closed']])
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

server.close()
if (failed.length) {
  console.log(`window-own-tabs: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('window-own-tabs: all parts passed')
