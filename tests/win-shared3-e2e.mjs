// A pinned tab that two windows have loaded has a page in each, and each page can be at another address.
// Hidden launches, local pages only:
//   P1  window 2 closes: the pop-up blocked in window 1 stays in window 1's menu, and its Open opens it
//   P2  window 2's page moves to another site, or is unloaded by the limit of loaded tabs: the same
//   P3  a pop-up blocked in each window, on the same site: each window's indicator and menu have its own one, and an Open
//       in one window leaves the other window's list
//   P4  Always allow in one window counts for the site: the other window's page opens a pop-up without a click too
//   P5  a split of pinned tabs in both windows: a page that commits its first load in window 2, held back until window 1
//       is on the other pane, takes the focus in window 2 and leaves window 1's focused pane and sidebar row alone, for
//       either pane; so does a pane focused by command there
//   P6  a pane closed, added or swapped in window 2 leaves window 1 on its pane; its own pane closed there, it goes to
//       the one before
//   P7  the pane focused last in any window is the one saved, also when it was that window's focused pane already: a page
//       that takes the focus, a window that does, a split selected again; after a restart both windows start on it
// WINSHARED3_ONLY=P1[,P2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('win-shared3', 10)
const only = (process.env.WINSHARED3_ONLY || '').split(',').filter(Boolean)
const failed = []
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

/** addresses whose answers wait, with the answers that do */
const held = new Map()
const server = http.createServer((req, res) => {
  if (held.has(req.url)) return void held.get(req.url).push(() => answer(req, res))
  answer(req, res)
})
function answer(req, res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url}</title><p>${req.url}</p>`)
}
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const at = (p) => `http://127.0.0.1:${port}${p}`
const INBOX = at('/inbox')
const THREAD = at('/thread/7')
const ELSEWHERE = `http://localhost:${port}/other`

async function until(fn, label, ms = 10000) {
  let last
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if ((last = await fn())) return last
  throw new Error('timeout waiting for ' + label)
}

/** a shared tab with a page in two windows: A's at INBOX, B's at THREAD. The person came to A last, whose page writes the tab */
async function start() {
  const t = await launch()
  try {
    const ev = (fn, arg) => t.app.evaluate(fn, arg)
    const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    const h = {
      t,
      ev,
      A,
      run: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
      win: async (w) => (await t.state()).windows.find((x) => x.id === w),
      item: async () => (await t.state()).items.find((i) => i.id === h.id),
      /** the id of the page on screen in a window (the first view is the shell) */
      wc: (w) => ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children[1].webContents.id, w),
      /** what a page shows: its address, 'loading', 'crashed' or 'gone' */
      look: (wc) =>
        ev(({ webContents }, i) => {
          const c = webContents.fromId(i)
          return !c || c.isDestroyed() ? 'gone' : c.isCrashed() ? 'crashed' : c.isLoading() ? 'loading' : c.getURL()
        }, wc),
      async shows(wc, url, why) {
        let seen
        await until(async () => (seen = await h.look(wc)) === url, 'the page').catch(() => {
          throw new Error(`${why}: the page shows ${seen}, not ${url}`)
        })
      },
      js: (wc, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c, false), [wc, code]),
      /** the addresses in a window's list of blocked pop-ups */
      blocked: async (w) => ((await h.win(w))?.tabs[h.id]?.blockedPopups ?? []).map((b) => b.url),
      /** the page opens a window with no click in it */
      async block(w, wc, name) {
        await h.js(wc, `window.open('/p/${name}'); 1`)
        await until(async () => (await h.blocked(w)).includes(at('/p/' + name)), `${name} to be blocked`)
      },
      indicator: (w, code = 'b.textContent') =>
        ev((_e, [i, c]) => globalThis.__swyr.shellEvalIn(i, `(() => { const b = document.querySelector('[data-testid=popup-indicator]'); return b ? ${c} : null })()`), [w, code]),
      /** a click on the indicator opens the menu, which lists these pop-ups */
      async menuLists(w, names, why) {
        const want = names.length === 1 ? 'Pop-up blocked' : `${names.length} pop-ups blocked`
        let seen
        await until(async () => (seen = await h.indicator(w)) === want, 'the indicator', 5000).catch(() => {
          throw new Error(`${why}: the indicator says ${seen}, not ${want}`)
        })
        await h.indicator(w, '(b.click(), 1)')
        await until(async () => (await h.win(w)).overlay?.kind === 'popupMenu', `the menu after a click on the indicator (${why})`, 3000)
        assert.deepEqual(await h.blocked(w), names.map((n) => at('/p/' + n)), why)
      },
      /** Open in the menu, once it takes clicks */
      async open(w, name) {
        const { id } = (await h.win(w)).tabs[h.id].blockedPopups.find((b) => b.url === at('/p/' + name))
        await until(() => h.run(w, 'popup.openBlocked', { id }), 'the menu to take the click', 5000)
        await until(async () => (await t.state()).items.some((i) => i.url === at('/p/' + name)), 'the pop-up in a tab')
      }
    }
    h.id = await h.run(A, 'tab.new', { url: INBOX, section: 'pinned' })
    h.a = await until(() => h.wc(A).catch(() => 0), 'the page of window 1')
    await h.shows(h.a, INBOX, 'window 1 at the start')
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
    const B = (h.B = (await t.waitFor((s) => s.windows.length === 2, 'window 2')).windows.find((w) => w.id !== A).id)
    await h.run(B, 'tab.activate', { id: h.id })
    await until(async () => (await h.win(B)).loaded.includes(h.id), 'the tab in window 2')
    h.b = await h.wc(B)
    await h.shows(h.b, INBOX, 'window 2 at the start')
    await h.js(h.b, `setTimeout(() => (location.href = ${JSON.stringify(THREAD)}), 0); 1`)
    await h.shows(h.b, THREAD, 'window 2 after a link')
    await h.run(A, 'tab.activate', { id: h.id })
    await until(async () => (await h.item()).url === INBOX, 'the tab to follow window 1')
    return h
  } catch (err) {
    await t.close()
    throw err
  }
}

await part('P1', 'window 2 closes', async () => {
  const h = await start()
  try {
    await h.block(h.A, h.a, 'one')
    await h.run(h.B, 'window.close')
    await until(async () => (await h.t.state()).windows.length === 1, 'window 2 to close')
    await h.menuLists(h.A, ['one'], 'after window 2 closed')
    await h.open(h.A, 'one')
  } finally {
    await h.t.close()
  }
})

await part('P2', "window 2's page goes to another site, or is unloaded", async () => {
  const wrong = []
  for (const how of ['another site', 'unloaded']) {
    // (the limit of loaded tabs of each window)
    if (how === 'unloaded') process.env.SWYR_WARM_TABS = '2'
    const h = await start().finally(() => delete process.env.SWYR_WARM_TABS)
    try {
      await h.block(h.A, h.a, 'one')
      if (how === 'unloaded') {
        for (let i = 0; i < 3; i++) await h.run(h.B, 'tab.new', { url: at('/more' + i) })
        await until(async () => !(await h.win(h.B)).loaded.includes(h.id), "window 2's page to go")
      } else {
        await h.js(h.b, `setTimeout(() => (location.href = ${JSON.stringify(ELSEWHERE)}), 0); 1`)
        await h.shows(h.b, ELSEWHERE, 'window 2')
      }
      assert.ok((await h.win(h.A)).loaded.includes(h.id), "window 1's page went too")
      await h.menuLists(h.A, ['one'], how)
      await h.open(h.A, 'one')
    } catch (err) {
      wrong.push(`${how}: ${err.message}`)
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('P3', 'a pop-up blocked in each window', async () => {
  const h = await start()
  try {
    await h.block(h.A, h.a, 'one')
    await h.js(h.b, "window.open('/p/two'); 1")
    await until(async () => (await h.blocked(h.B)).length > 0, 'the pop-up of window 2 to be blocked')
    await h.menuLists(h.B, ['two'], "window 2's menu")
    await h.menuLists(h.A, ['one'], "window 1's menu")
    await h.open(h.B, 'two')
    assert.deepEqual(await h.blocked(h.B), [], "window 2's list after Open")
    assert.deepEqual(await h.blocked(h.A), [at('/p/one')], "window 1's list after the Open in window 2")
  } finally {
    await h.t.close()
  }
})

await part('P4', 'Always allow counts for the site', async () => {
  const h = await start()
  try {
    await h.block(h.A, h.a, 'one')
    await h.menuLists(h.A, ['one'], "window 1's menu")
    await until(() => h.run(h.A, 'popup.allowSite'), 'Always allow', 5000)
    assert.equal((await h.win(h.A)).tabs[h.id].popupSiteAllowed, true)
    await h.js(h.b, "window.open('/p/two'); 1")
    await until(async () => (await h.t.state()).items.some((i) => i.url === at('/p/two')), "the pop-up of window 2's page")
    assert.deepEqual(await h.blocked(h.B), [])
  } finally {
    await h.t.close()
  }
})

/** two windows, and a pinned split of these pages that window 1 shows, on its last pane */
async function splitIn(paths, userData) {
  const t = await launch({ userData })
  try {
    const ev = (fn, arg) => t.app.evaluate(fn, arg)
    const run = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
    const win = async (w) => (await t.state()).windows.find((x) => x.id === w)
    const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
    const B = (await t.waitFor((s) => s.windows.length === 2, 'window 2')).windows.find((w) => w.id !== A).id
    await run(A, 'tab.new', { url: at(paths[0]), section: 'pinned' })
    let split
    for (const p of paths.slice(1)) split = await run(A, 'split.add', { url: at(p) })
    const ids = (await t.state()).items.find((i) => i.id === split).panes.itemIds
    await until(async () => {
      const { tabs } = await win(A)
      return ids.every((id) => tabs[id]?.loading === false)
    }, "window 1's pages")
    /** the item of the pane a window has focused */
    const pane = async (w) => (await t.state()).items.find((i) => i.id === split).panes.itemIds[(await win(w)).focusedPane]
    return { t, ev, run, win, A, B, split, ids, pane }
  } catch (err) {
    await t.close()
    throw err
  }
}

await part('P5', "a page that loads in window 2 leaves window 1's focused pane alone", async () => {
  const h = await splitIn(['/first', '/second'])
  const row = (w, split) => h.ev((_e, [i, id]) => globalThis.__swyr.shellEvalIn(i, `document.querySelector('[data-item-id="${id}"]')?.textContent ?? ''`), [w, split])
  try {
    for (const slow of ['second', 'first']) {
      const base = '/base-' + slow
      const side = '/side-' + slow
      const item = await h.run(h.B, 'tab.new', { url: at(base), section: 'pinned' })
      await until(async () => (await h.win(h.B)).tabs[item]?.loading === false, "window 2's page")
      // a page made ahead takes the focus once more as its first load commits, one made on the spot does not
      const ahead = await until(() => h.ev(({ webContents }) => {
        const page = globalThis.__swyr.sparePage()
        return page?.pid && !webContents.fromId(page.id).isLoading() ? page.id : 0
      }), 'the page made ahead')
      held.set(side, [])
      const split = await h.run(h.B, 'split.add', { url: at(side) })
      await until(() => held.get(side).length, "window 2's request")
      if (slow === 'first') await h.run(h.B, 'split.swap', { from: 1, to: 2 })
      const ids = (await h.t.state()).items.find((i) => i.id === split).panes.itemIds
      const loading = ids.find((id) => id !== item)
      assert.equal(ids[slow === 'first' ? 0 : 1], loading)
      const pane = async (w) => ids[(await h.win(w)).focusedPane]
      await h.run(h.A, 'split.focus', { itemId: item })
      assert.equal((await h.win(h.A)).activeItemId, split, 'window 1 shows the split')
      assert.equal(await pane(h.A), item, 'window 1 on the other pane')
      await until(async () => (await row(h.A, split)).includes(base), "window 1's sidebar row")
      await h.ev(({ webContents }, id) => {
        globalThis.__took = 0
        webContents.fromId(id).on('focus', () => globalThis.__took++)
      }, ahead)
      const answers = held.get(side)
      held.delete(side)
      for (const go of answers) go()
      await until(() => h.ev(() => globalThis.__took), "window 2's page to take the focus")
      await until(async () => (await h.win(h.B)).tabs[loading]?.loading === false, "window 2's page")
      await sleep(300)
      assert.equal(await pane(h.A), item, `window 1's focused pane moved (the ${slow} pane loaded in window 2)`)
      assert.equal(await pane(h.B), loading, "window 2's focused pane")
      assert.ok((await row(h.A, split)).includes(base), "window 1's sidebar row")
      await until(async () => (await row(h.B, split)).includes(side), "window 2's sidebar row")
      await h.run(h.B, 'split.focus', { itemId: item })
      await h.run(h.B, 'split.focus', { itemId: loading })
      await sleep(300)
      assert.equal(await pane(h.A), item, 'a pane focused by command in window 2 moved window 1')
    }
  } finally {
    held.clear()
    await h.t.close()
  }
})

await part('P6', 'panes closed, added and swapped in window 2', async () => {
  const h = await splitIn(['/one', '/two', '/three'])
  const [one, two, three] = h.ids
  try {
    await h.run(h.B, 'tab.activate', { id: one })
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [three, one], 'at the start')
    await h.run(h.B, 'split.swap', { from: 1, to: 3 })
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [three, one], 'after a swap')
    await h.run(h.B, 'split.swap', { from: 1, to: 3 })
    await h.run(h.B, 'split.add', { url: at('/four') })
    await sleep(300)
    const four = (await h.t.state()).items.find((i) => i.kind === 'tab' && i.url === at('/four')).id
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [three, four], 'after a pane was added')
    await h.run(h.B, 'tab.close', { id: one })
    await sleep(300)
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [three, four], 'after another pane was closed')
    await h.run(h.B, 'tab.close', { id: three })
    await sleep(300)
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [two, four], "after window 1's pane was closed")
  } finally {
    await h.t.close()
  }
})

await part('P7', 'the pane focused last in any window is saved', async () => {
  const userData = tmpDir('swyr-test-')
  const h = await splitIn(['/left', '/right'], userData)
  const [left, right] = h.ids
  /** the pane kept with the split, in the state and then in the file */
  const saved = async (want, why) => {
    const of = (s) => ((x) => x?.panes.itemIds[x.panes.focused])(s.items.find((i) => i.id === h.split))
    await sleep(100)
    assert.equal(of(await h.t.state()), want, why)
    const file = path.join(userData, 'state.json')
    await until(() => fs.existsSync(file) && of(JSON.parse(fs.readFileSync(file, 'utf8'))) === want, `the file (${why})`)
  }
  const leftInA = async () => {
    await h.run(h.A, 'split.focus', { itemId: right })
    await h.run(h.A, 'split.focus', { itemId: left })
    await saved(left, 'the left pane focused in window 1')
    assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [left, right])
  }
  let again
  try {
    await h.run(h.B, 'split.focus', { itemId: right })
    await saved(right, 'the right pane focused in window 2')
    // hidden windows do not get the focus from each other: the events a click in window 2 brings are sent to it
    const wrong = []
    for (const [name, come] of [
      ['page', () => h.ev(({ BaseWindow }, w) => void BaseWindow.fromId(w).contentView.children[2].webContents.emit('focus'), h.B)],
      ['window', () => h.ev(({ BaseWindow }, w) => void BaseWindow.fromId(w).emit('focus'), h.B)],
      ['row', () => h.run(h.B, 'tab.activate', { id: h.split })]
    ]) {
      await leftInA()
      await come()
      await saved(right, `back in the right pane of window 2 (${name})`).catch((err) => wrong.push(err.message))
      assert.deepEqual([await h.pane(h.A), await h.pane(h.B)], [left, right], `the windows' own panes (${name})`)
    }
    assert.deepEqual(wrong, [])
    await h.t.close()
    again = await launch({ userData })
    const s = await again.waitFor((x) => x.windows?.length === 2 && x.windows.every((w) => w.activeItemId === h.split), 'both windows on the split')
    assert.deepEqual(s.windows.map((w) => w.focusedPane), [1, 1], 'after a restart')
  } finally {
    await (again ?? h.t).close()
  }
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`win-shared3: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('win-shared3: all parts passed')
