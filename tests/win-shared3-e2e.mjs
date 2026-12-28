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
//   P8  a split whose second pane is at another address in window 2, with the split selected in window 1 last: a click in
//       that pane of window 2 makes Cmd+L, Copy URL, Site Settings, the ad blocker's site and the sidebar row go by that
//       pane's page there, and Enter in the command bar loads its own address again
//   P9  a favorite at different addresses in two windows: dropped on a page in window 2, or in front there as a split is
//       made, its pane opens at window 2's address, not at the one window 1's page wrote
//   P10 the page of window 2 crashes, or its tab is duplicated or closed there: window 2's address comes back
//   P11 window 2's page is at another address: its own title typed as the name is no name, and Settings opened there does
//       not go to a pinned Settings tab whose page there is elsewhere
//   P12 a third window that never opened the split keeps the pane its sidebar row was first drawn with, name and icon,
//       whichever pane the other two focus, and opens the split on it; the pane focused last is the one saved
//   P13 closed in window 2, a split whose panes are at other addresses there is archived and reopened with those; so is a
//       tab whose page there has not finished loading archived with its own, after window 1, which wrote the tab, closed
//   P14 a bookmark made while a page is on its way is of the page that is there; before a first page it is of the address
//       the tab was sent to, and the message says it is saved
//   P15 the space deleted in window 2: the archived split and its panes have the addresses and titles they had there
//   P16 a tab unpinned in window 2 while its page there has not finished loading, after window 1, which wrote the tab,
//       closed: closing window 2 archives it with the address of its page there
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
  if (req.url === '/never') return
  if (held.has(req.url)) return void held.get(req.url).push(() => answer(req, res))
  answer(req, res)
})
function answer(req, res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  // (a page at /stuck holds an image that is never answered, so it never finishes loading)
  res.end(`<!doctype html><title>${req.url}</title><p>${req.url}</p>${req.url === '/stuck' ? '<img src="/never">' : ''}`)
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
async function start(section = 'pinned') {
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
    h.id = await h.run(A, 'tab.new', { url: INBOX, section })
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

await part('P8', 'a click in the other pane of a split', async () => {
  const h = await splitIn(['/left', '/right'])
  const [left, right] = h.ids
  const OWN = `http://localhost:${port}/own`
  /** the views of window 2 are its shell, the panes, and the overlay while it is open */
  const view = (n, code) => h.ev(({ BaseWindow }, [w, i, c]) => BaseWindow.fromId(w).contentView.children.at(i).webContents.executeJavaScript(c), [h.B, n, code])
  const key = (n, keyCode, modifiers = []) =>
    h.ev(({ BaseWindow }, [w, i, k, m]) => {
      const wc = BaseWindow.fromId(w).contentView.children.at(i).webContents
      for (const type of ['keyDown', 'char', 'keyUp']) if (type !== 'char' || k === 'Enter') wc.sendInputEvent({ type, keyCode: k, modifiers: m })
    }, [h.B, n, keyCode, modifiers])
  try {
    await h.run(h.B, 'split.focus', { itemId: left })
    await until(async () => {
      const { tabs } = await h.win(h.B)
      return h.ids.every((id) => tabs[id]?.loading === false)
    }, "window 2's pages")
    await view(2, `setTimeout(() => (location.href = ${JSON.stringify(OWN)}), 0); 1`)
    await until(async () => (await view(2, 'document.title').catch(() => '')) === '/own', "window 2's page in the second pane")
    await h.run(h.A, 'tab.activate', { id: h.split })
    await until(async () => (await h.t.state()).items.find((i) => i.id === right).url === at('/right'), 'the tab to follow window 1')
    // window 2 comes in front and the pane is clicked (hidden windows get neither event by themselves)
    await h.ev(({ BaseWindow }, w) => {
      BaseWindow.fromId(w).emit('focus')
      BaseWindow.fromId(w).contentView.children[2].webContents.emit('focus')
    }, h.B)
    await sleep(300)
    assert.equal(await h.pane(h.B), right, "window 2's focused pane")
    const wrong = []
    const same = (what, seen, want) => seen !== want && wrong.push(`${what}: ${seen}, not ${want}`)
    // (the clipboard is the whole Mac's: the text stays in the app)
    await h.ev(({ clipboard }) => void (clipboard.writeText = () => undefined))
    const shell = (code) => h.ev((_e, [w, c]) => globalThis.__swyr.shellEvalIn(w, c), [h.B, code])
    same('the address bar', await shell("document.querySelector('[data-testid=url-field]').title"), OWN)
    same('the row', await shell(`document.querySelector('[data-item-id="${h.split}"] .sb-title').textContent`), '/own')
    same('Copy URL', await h.run(h.B, 'page.copyUrl'), OWN)
    same('Copy URL of the row', await h.run(h.B, 'item.copyUrl', { itemId: h.split }), OWN)
    same('Copy as Markdown', await h.run(h.B, 'page.copyUrlMarkdown'), `[/own](${OWN})`)
    const info = await h.run(h.B, 'siteSettings.info')
    same('the site popover', `${info.url} ${info.title} ${info.itemId}`, `${OWN} /own ${right}`)
    await h.run(h.B, 'adblock.allowSite', { allow: true })
    same("the ad blocker's site", String((await h.t.state()).settings.adblockAllow), 'localhost')
    await until(async () => !(await h.win(h.B)).overlay, 'the notice to go')
    await key(2, 'L', ['meta'])
    await until(async () => (await h.win(h.B)).overlay?.kind === 'commandbar', 'the command bar')
    const field = await until(() => view(-1, "document.querySelector('[cmdk-input]')?.value"), "the command bar's address")
    same('Cmd+L', field, OWN)
    await sleep(500)
    await key(-1, 'Enter')
    await until(async () => !(await h.win(h.B)).overlay, 'the command bar to close')
    await sleep(500)
    await until(async () => (await view(2, 'document.readyState').catch(() => '')) === 'complete', 'the page after Enter')
    same('the page after Enter', await view(2, 'location.href'), OWN)
    assert.equal((await h.win(h.B)).focusedPane, 1)
    assert.deepEqual(wrong, [])
  } finally {
    await h.t.close()
  }
})

await part('P9', "a favorite's copy in a split opens at the window's own address", async () => {
  const wrong = []
  for (const how of ['dropped on a page', 'in front']) {
    const h = await start('favorites')
    try {
      const page = how === 'in front' ? undefined : await h.run(h.B, 'tab.new', { url: at('/base') })
      assert.equal((await h.item()).url, INBOX)
      const split = how === 'in front' ? await h.run(h.B, 'split.add', { url: at('/side') }) : await h.run(h.B, 'split.drop', { itemId: h.id, edge: 'right' })
      const s = await h.t.state()
      const { itemIds } = s.items.find((i) => i.id === split).panes
      const copy = s.items.find((i) => i.id === itemIds[how === 'in front' ? 0 : 1])
      assert.ok(copy.id !== h.id && copy.id !== page, 'the pane is a copy')
      const seen = await until(async () => {
        const it = (await h.t.state()).items.find((i) => i.id === copy.id)
        return (await h.win(h.B)).tabs[copy.id]?.loading === false && it.url
      }, 'the page of the pane')
      if (seen !== THREAD) wrong.push(`${how}: the pane opened ${seen}, not ${THREAD}`)
      assert.equal((await h.item()).url, INBOX, 'the address kept for the favorite')
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('P10', "window 2's page crashes, its tab is duplicated and closed there", async () => {
  const wrong = []
  const h = await start()
  try {
    // both pages are on screen, and window 1's writes the tab
    await h.ev(({ webContents }, i) => {
      const wc = webContents.fromId(i)
      globalThis.__back = null
      wc.on('did-navigate', (_e, url) => (globalThis.__back = url))
      wc.forcefullyCrashRenderer()
    }, h.b)
    const back = await until(() => h.ev(() => globalThis.__back), 'the page to come back')
    if (back !== THREAD) {
      wrong.push(`after a crash: ${back}, not ${THREAD}`)
      await until(async () => (await h.look(h.b)) === back, 'the page that came back')
      await h.js(h.b, `setTimeout(() => (location.href = ${JSON.stringify(THREAD)}), 0); 1`)
    }
    await h.shows(h.b, THREAD, 'window 2')
    assert.equal((await h.item()).url, INBOX)
    const copy = await h.run(h.B, 'tab.duplicate', { id: h.id })
    const { url } = (await h.t.state()).items.find((i) => i.id === copy)
    if (url !== THREAD) wrong.push(`the copy: ${url}, not ${THREAD}`)
    await h.run(h.B, 'tab.close', { id: h.id })
    const { item } = await until(async () => (await h.t.state()).archive.find((a) => a.item.id === h.id), 'the closed tab')
    if (item.url !== THREAD || item.title !== '/thread/7') wrong.push(`closed: ${item.url} ${item.title}, not ${THREAD}`)
  } finally {
    await h.t.close()
  }
  assert.deepEqual(wrong, [])
})

await part('P11', 'a name typed in window 2, and Settings opened there', async () => {
  const wrong = []
  const h = await start()
  try {
    // the title its page has is no name of its own
    await h.run(h.B, 'tab.rename', { itemId: h.id, title: '/thread/7' })
    const { customTitle } = await h.item()
    if (customTitle) wrong.push(`the page's own title became the name ${customTitle}`)
    const pinned = await h.run(h.A, 'tab.new', { url: 'swyr://settings', section: 'pinned' })
    await h.run(h.B, 'tab.activate', { id: pinned })
    await until(async () => (await h.win(h.B)).tabs[pinned]?.loading === false, 'Settings in window 2')
    await h.run(h.B, 'tab.navigate', { itemId: pinned, url: INBOX })
    await h.shows(await h.wc(h.B), INBOX, 'window 2, sent on')
    await h.run(h.A, 'tab.activate', { id: pinned })
    await until(async () => (await h.t.state()).items.find((i) => i.id === pinned).url.startsWith('swyr://settings'), 'the tab to follow window 1')
    await h.run(h.B, 'settings.open')
    const page = await h.wc(h.B)
    await until(async () => /^(swyr|http)/.test(await h.look(page)), 'the page in front')
    const seen = await h.look(page)
    if (!seen.startsWith('swyr://settings')) wrong.push(`Settings opened ${seen}`)
  } finally {
    await h.t.close()
  }
  assert.deepEqual(wrong, [])
})

await part('P12', 'the row of a split in a window that never opened it', async () => {
  const userData = tmpDir('swyr-test-')
  const h = await splitIn(['/left', '/right'], userData)
  const [left, right] = h.ids
  let again
  try {
    await h.run(h.A, 'split.focus', { itemId: left })
    await h.ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
    const C = (await h.t.waitFor((s) => s.windows.length === 3, 'window 3')).windows.find((w) => w.id !== h.A && w.id !== h.B).id
    const shown = () =>
      h.ev((_e, [w, id]) => globalThis.__swyr.shellEvalIn(w, `(() => {
        const row = document.querySelector('[data-item-id="${id}"]')
        const lit = row ? [...row.querySelectorAll('button[data-no-dnd]')].filter((b) => b.style.background.includes('--tile-active')).map((b) => b.title) : []
        return row ? row.querySelector('.sb-title').textContent + ' ' + lit : ''
      })()`), [C, h.split])
    const kept = async () => (await h.t.state()).items.find((i) => i.id === h.split).panes.focused
    await until(async () => (await shown()).startsWith('/left'), "window 3's row")
    const wrong = []
    const same = async (why) => {
      await sleep(300)
      const seen = await shown()
      if (seen.trim() !== '/left') wrong.push(`${why}: the row shows ${seen}`)
    }
    await h.run(h.B, 'split.focus', { itemId: right })
    assert.equal(await kept(), 1)
    await same('a pane focused in window 2')
    // window 1 comes in front, then window 2 (hidden windows do not get the focus from each other)
    for (const [w, pane] of [[h.A, 0], [h.B, 1]]) {
      await h.ev(({ BaseWindow }, i) => void BaseWindow.fromId(i).emit('focus'), w)
      assert.equal(await kept(), pane)
      await same(`window ${w === h.A ? 1 : 2} in front`)
    }
    await h.run(C, 'tab.activate', { id: h.split })
    await sleep(300)
    if ((await shown()) !== '/left /left') wrong.push(`opened: the row shows ${await shown()}`)
    if ((await h.pane(C)) !== left) wrong.push('window 3 opened the split on the other pane')
    await h.run(h.B, 'split.focus', { itemId: left })
    await h.run(h.B, 'split.focus', { itemId: right })
    if ((await shown()) !== '/left /left') wrong.push(`a pane focused in window 2, the split open: the row shows ${await shown()}`)
    await h.t.close()
    again = await launch({ userData })
    const s = await again.waitFor((x) => x.windows?.length === 3, 'the windows')
    assert.deepEqual(s.windows.map((w) => w.focusedPane), [1, 1, 1], 'after a restart')
    assert.deepEqual(wrong, [])
  } finally {
    await (again ?? h.t).close()
  }
})

/** a split of pinned tabs both windows show: the panes at /left and /right in window 1, selected last, and at /left/two and /right/two in window 2 */
async function splitApart() {
  const h = await splitIn(['/left', '/right'])
  try {
    await h.run(h.B, 'tab.activate', { id: h.split })
    /** the id of window 2's page at a path, once it is loaded */
    const page = (p) =>
      until(
        () =>
          h.ev(({ BaseWindow }, [w, url]) => {
            const pages = BaseWindow.fromId(w).contentView.children.map((v) => v.webContents).filter(Boolean)
            return pages.find((c) => c.getURL() === url && !c.isLoading())?.id
          }, [h.B, at(p)]),
        `window 2's page ${p}`
      )
    for (const p of ['/left', '/right']) {
      const go = `setTimeout(() => (location.href = ${JSON.stringify(at(p + '/two'))}), 0); 1`
      await h.ev(({ webContents }, [i, code]) => webContents.fromId(i).executeJavaScript(code), [await page(p), go])
      await page(p + '/two')
    }
    await h.run(h.A, 'tab.activate', { id: h.split })
    await until(async () => {
      const { items } = await h.t.state()
      return String(h.ids.map((id) => items.find((i) => i.id === id).url)) === String([at('/left'), at('/right')])
    }, 'the panes to follow window 1')
    return h
  } catch (err) {
    await h.t.close()
    throw err
  }
}

await part('P13', 'a split and a loading tab closed in window 2', async () => {
  const wrong = []
  const h = await splitApart()
  try {
    await h.run(h.B, 'tab.close', { id: h.split })
    const entry = await until(async () => (await h.t.state()).archive.find((a) => a.item.id === h.split), 'the closed split')
    const own = [at('/left/two'), at('/right/two')]
    const panes = entry.children.map((i) => `${i.url} ${i.title}`)
    if (String(panes) !== String([`${own[0]} /left/two`, `${own[1]} /right/two`])) wrong.push(`the archive has ${panes}`)
    await h.run(h.B, 'tab.reopen')
    const urls = await until(async () => {
      const { items } = await h.t.state()
      const ids = items.find((i) => i.kind === 'split')?.panes.itemIds
      return ids?.map((id) => items.find((i) => i.id === id)?.url)
    }, 'the split reopened')
    if (String(urls) !== String(own)) wrong.push(`the split reopened at ${urls}`)
  } finally {
    await h.t.close()
  }
  const k = await start()
  try {
    await k.js(k.b, `setTimeout(() => (location.href = ${JSON.stringify(at('/stuck'))}), 0); 1`)
    await until(() => k.ev(({ webContents }, [i, url]) => webContents.fromId(i).mainFrame.url === url, [k.b, at('/stuck')]), "window 2's page")
    await k.run(k.A, 'window.close')
    await until(async () => (await k.t.state()).windows.length === 1, 'window 1 to close')
    await sleep(300)
    assert.equal(await k.look(k.b), 'loading')
    await k.run(k.B, 'tab.close', { id: k.id })
    const { item } = await until(async () => (await k.t.state()).archive.find((a) => a.item.id === k.id), 'the closed tab')
    if (item.url !== at('/stuck') || item.title !== '/stuck') wrong.push(`closed while it loads: ${item.url} ${item.title}`)
  } finally {
    await k.t.close()
  }
  assert.deepEqual(wrong, [])
})

await part('P14', 'a bookmark made while a page is on its way', async () => {
  const wrong = []
  const t = await launch()
  try {
    const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    const run = (command, payload = {}) => t.app.evaluate((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [A, command, payload])
    const marks = async () => ((await t.state()).bookmarks ?? []).map((b) => `${b.url} ${b.title}`)
    const loaded = (id) => until(async () => (await t.state()).windows[0].tabs[id]?.loading === false, 'the page')
    held.set('/first', [])
    held.set('/next', [])
    const id = await run('tab.new', { url: at('/first') })
    await until(() => held.get('/first').length, 'the first request')
    await run('bookmark.add', { toast: true })
    const said = (await t.state()).windows[0].overlay
    if (String(await marks()) !== `${at('/first')} ${at('/first')}`) wrong.push(`before the first page: ${await marks()}`)
    if (said?.message !== 'Saved to Bookmarks') wrong.push(`before the first page it says ${JSON.stringify(said)}`)
    for (const send of held.get('/first').splice(0)) send()
    await loaded(id)
    await until(async () => (await t.state()).items.find((i) => i.id === id).title === '/first', 'the title')
    await run('tab.navigate', { itemId: id, url: at('/next') })
    await until(() => held.get('/next').length, 'the next request')
    await run('bookmark.add')
    if (!(await marks()).includes(`${at('/first')} /first`)) wrong.push(`on its way: ${await marks()}`)
    if (String(await marks()).includes('/next')) wrong.push(`the address on its way: ${await marks()}`)
    for (const send of held.get('/next').splice(0)) send()
    await loaded(id)
    const split = await run('split.add', { url: at('/side') })
    const side = (await t.state()).items.find((i) => i.id === split).panes.itemIds[1]
    await until(async () => (await t.state()).items.find((i) => i.id === side).title === '/side', 'the pane')
    await run('bookmark.add')
    if (!(await marks()).includes(`${at('/side')} /side`)) wrong.push(`a pane: ${await marks()}`)
  } finally {
    held.delete('/first')
    held.delete('/next')
    await t.close()
  }
  assert.deepEqual(wrong, [])
})

await part('P15', 'the space of a split deleted in window 2', async () => {
  const wrong = []
  const h = await splitApart()
  try {
    await h.run(h.B, 'settings.set', { spacesEnabled: true })
    const { spaceId } = (await h.t.state()).items.find((i) => i.id === h.split)
    await h.run(h.B, 'space.new', { name: 'Other', activate: false })
    const front = h.ids.indexOf(await h.pane(h.B))
    assert.equal(await h.run(h.B, 'space.delete', { id: spaceId }), true)
    const entry = (await h.t.state()).archive.find((a) => a.item.id === h.split)
    const own = ['/left/two', '/right/two'].map((x) => `${at(x)} ${x}`)
    const seen = [entry.item, ...entry.children].map((i) => `${i.url} ${i.title}`)
    if (String(seen) !== String([own[front], ...own])) wrong.push(`the archive has ${seen}`)
  } finally {
    await h.t.close()
  }
  assert.deepEqual(wrong, [])
})

await part('P16', 'a window closed with a tab that was pinned and still loads', async () => {
  const wrong = []
  const h = await start()
  try {
    await h.js(h.b, `setTimeout(() => (location.href = ${JSON.stringify(at('/stuck'))}), 0); 1`)
    await until(() => h.ev(({ webContents }, [i, url]) => webContents.fromId(i).mainFrame.url === url, [h.b, at('/stuck')]), "window 2's page")
    await h.ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
    await h.t.waitFor((s) => s.windows.length === 3, 'window 3')
    await h.run(h.A, 'window.close')
    await h.t.waitFor((s) => s.windows.length === 2, 'window 1 to close')
    assert.equal(await h.run(h.B, 'tab.unpin', { itemId: h.id }), true)
    assert.equal((await h.item()).section, 'today')
    assert.equal(await h.look(h.b), 'loading')
    await h.run(h.B, 'window.close')
    await h.t.waitFor((s) => s.windows.length === 1, 'window 2 to close')
    const { item } = await until(async () => (await h.t.state()).archive.find((a) => a.item.id === h.id), 'the tab in the archive')
    if (item.url !== at('/stuck') || item.title !== '/stuck') wrong.push(`the archive has ${item.url} ${item.title}`)
  } finally {
    await h.t.close()
  }
  assert.deepEqual(wrong, [])
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`win-shared3: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('win-shared3: all parts passed')
