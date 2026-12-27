// A tab's Back and Forward pages come back with it after a restart (BUGS.md row 2752). Hidden launches on temporary
// profiles, local pages on 127.0.0.1 only.
//   H1  a tab at the last of three pages: after a restart Back is enabled at once, Cmd+[ twice and Cmd+] once walk the
//       pages; a second restart in the middle of them keeps Back and Forward. What was typed in a form is in no file
//   H2  a tab out of sight, a pinned tab, a favorite and the tab of a second window: each has its pages after a restart,
//       and a tab out of sight loads nothing before it is selected
//   H3  a private window's tab: none of its pages is in the state file
//   H4  a damaged state file: a history that is no such thing, or names a script, is left out, and the start goes on; a
//       file without the field loads as before
//   H5  a page that failed to load is kept as its own address, never as the error page
//   H6  Clear Browsing Data and the history page's Clear take the pages from open tabs, the file and its backup; a time
//       range takes those visited in it; clearing cookies only takes none
//   H7  a start with the site out of reach still leaves Back enabled
//   H8  a pinned tab open in two windows: after a restart each window has the pages of its own page and none of the
//       other's; one closed starts afresh
//   H9  a tab selected after a restart whose server does not answer: a Reload reaches it again soon, a Stop is not undone, and the pages
//       are in the history once each, after a hard Reload too
//   H10 a clear of a time range takes every page arrived at in it, also in-page addresses the history list merged and a
//       page that failed to load, from the open tab and the file; older pages and the page shown stay
//   H11 removing a row on the history page takes that address out of tabs in sight, out of sight and not loaded yet, and
//       out of the file; the page a live tab shows stays, and a list whose own current page goes is dropped
//   H12 a second window that opens a pinned tab, stays in front or goes on in it takes nothing from the first window's
//       page: its Back works after a restart. A window closed for good leaves nothing in the file; the last one closed
//       leaves its pages to the next
//   H13 an inline page (data:) in front keeps the pages before it
//   H14 a history the engine refuses without an error number leaves the tab with its page
//   H15 a copy of the state that does not parse goes with a clear, for a time range and from the history page too, but
//       not with one row; a file that cannot be cleaned is told of
//   H16 a list protects no page that no live page shows: the page a window had of a pinned tab before another window went
//       on in it, not loaded since the restart, goes with its row and with a time range; so does that of an unloaded tab
//       and of the last window closed
//   H17 a page whose frame went on is in the saved list once: Back leaves it at once after a restart
// HISTORY_ONLY=H1,H2 runs those parts alone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('history-restart', 14)
const only = (process.env.HISTORY_ONLY || '').split(',').filter(Boolean)

const hits = []
/** a page whose name is here gets no answer until it is taken out */
const held = new Set()
const serve = async (port = 0) => {
  const server = http.createServer((req, res) => {
    hits.push(req.url)
    if (held.has(req.url.slice(1))) return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>${req.url.slice(1)}</title><h1>${req.url}</h1><textarea id="field"></textarea>`)
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return { port: server.address().port, stop: () => new Promise((r) => (server.close(r), server.closeAllConnections())) }
}
const main = await serve()
const at = (p, port = main.port) => `http://127.0.0.1:${port}/${p}`

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

const start = async (userData) => {
  const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'the window')
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ...t,
    ev,
    inWin: (w, command, payload = {}) => ev((_e, a) => globalThis.__swyr.dispatchIn(...a), [w, command, payload]),
    /** the page in front of a window: its item, its own address, and whether Back and Forward are enabled */
    front: async (w) => {
      const s = await t.state()
      const win = w === undefined ? s.windows[0] : s.windows.find((x) => x.id === w)
      const url = await ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children.map((v) => v.webContents?.getURL() ?? '').find((u) => /^(https?:|data:|swyr:..(newtab|error))/.test(u)) ?? '', win.id)
      const rt = win.tabs[win.activeItemId]
      return { id: win.activeItemId, url, back: rt?.canGoBack, forward: rt?.canGoForward, loading: rt?.loading }
    },
    shows: async (url, back, forward, label, w) => {
      let f
      await until(async () => {
        f = await h.front(w)
        return f.url === url && f.back === back && f.forward === forward && !f.loading
      }, label).catch(() => assert.deepEqual({ url: f.url, back: f.back, forward: f.forward }, { url, back, forward }, label))
      await t.waitIdle()
    },
    /** a tab that went to name1, name2 and name3 */
    three: async (name, w) => {
      const win = w ?? (await t.state()).windows[0].id
      await h.inWin(win, 'tab.new', { url: at(name + 1) })
      await until(async () => (await h.front(win)).url === at(name + 1), name + 1)
      await t.waitIdle()
      for (const n of [2, 3]) {
        await h.inWin(win, 'tab.navigate', { url: at(name + n) })
        await h.shows(at(name + n), true, false, name + n, win)
      }
      return (await h.front(win)).id
    },
    key: async (keyCode) => {
      const events = ['keyDown', 'keyUp'].map((type) => ({ type, keyCode, modifiers: ['meta'] }))
      assert.ok(await ev((_e, e) => globalThis.__swyr.sendInput('page', e), events), 'the page takes keys')
    }
  }
  return h
}
const stateFile = (dir) => path.join(dir, 'state.json')
const read = (file) => fs.readFileSync(file, 'utf8')
/** the histories the state file has for a tab, one per window (or the one there is, so that the steps also run on a build that keeps one) */
const kept = (dir, id) => {
  const lists = JSON.parse(read(stateFile(dir))).tabHistories?.[id] ?? {}
  return Array.isArray(lists.entries) ? [lists] : Object.values(lists)
}
const urls = (h) => h?.entries.map((e) => e.url)
/** quits, checks nothing, and starts again on the same profile */
const again = async (h, dir) => {
  await sleep(500)
  await h.close()
  return start(dir)
}

const parts = {
  async H1(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('page')
    await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).executeJavaScript(`document.getElementById('field').value = 'typed-in-a-form'`), at('page3'))
    h = open(await again(h, dir))
    await h.shows(at('page3'), true, false, 'the tab after the restart, Back enabled')
    await h.key('[')
    await h.shows(at('page2'), true, true, 'Cmd+[ once')
    await h.key('[')
    await h.shows(at('page1'), false, true, 'Cmd+[ twice')
    await h.key(']')
    await h.shows(at('page2'), true, true, 'Cmd+] once')
    h = open(await again(h, dir))
    await h.shows(at('page2'), true, true, 'the tab after the second restart')
    await h.key(']')
    await h.shows(at('page3'), true, false, 'Cmd+] after the second restart')
    await sleep(500)
    const text = read(stateFile(dir))
    const [own, ...others] = kept(dir, id)
    assert.deepEqual([own.entries.map((e) => [e.url, e.title]), own.index, others], [[1, 2, 3].map((n) => [at('page' + n), 'page' + n]), 2, []])
    assert.ok(own.entries.every((e) => Date.now() - e.at < 600000 && Object.keys(e).sort().join() === 'at,title,url'), 'each with its time and nothing else')
    assert.ok(!text.includes('typed-in-a-form') && !text.includes('pageState'), 'no form text in the file')
  },
  async H2(dir, open) {
    let h = open(await start(dir))
    const ids = {}
    ids.pinned = await h.three('pinned')
    await h.dispatch('tab.pin', { id: ids.pinned })
    ids.favorite = await h.three('favorite')
    await h.dispatch('tab.favorite', { id: ids.favorite })
    ids.hidden = await h.three('hidden')
    await h.three('front')
    const first = (await h.state()).windows[0].id
    await h.dispatch('window.new')
    const second = (await until(async () => (await h.state()).windows.find((w) => w.id !== first), 'the second window')).id
    await h.three('second', second)
    h = open(await again(h, dir))
    hits.length = 0
    await h.waitFor((s) => s.windows.length === 2, 'both windows')
    const wins = (await h.state()).windows.map((w) => w.id)
    const names = []
    for (const w of wins) {
      const { url } = await until(async () => ((await h.front(w)).url ? h.front(w) : null), 'a page')
      names.push(url.match(/(front|second)3$/)?.[1])
      await h.shows(url, true, false, `${url} after the restart`, w)
    }
    assert.deepEqual([...names].sort(), ['front', 'second'])
    assert.ok(!hits.some((x) => /hidden|pinned|favorite/.test(x)), 'a tab out of sight loaded: ' + hits)
    const w = wins[names.indexOf('front')]
    for (const [name, id] of Object.entries(ids)) {
      await h.inWin(w, 'tab.activate', { id })
      await h.shows(at(name + 3), true, false, `${name}, selected`, w)
      await h.inWin(w, 'tab.back')
      await h.shows(at(name + 2), true, true, `${name}, Back`, w)
    }
  },
  async H3(dir, open) {
    const h = open(await start(dir))
    await h.three('open')
    const before = (await h.state()).windows.map((w) => w.id)
    await h.dispatch('window.newIncognito')
    const priv = await until(async () => (await h.state()).windows.find((w) => !before.includes(w.id)), 'the private window')
    await h.three('secret', priv.id)
    await sleep(800)
    assert.ok(read(stateFile(dir)).includes('open2') && !read(stateFile(dir)).includes('secret'), 'before the quit')
    await h.close()
    for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('state.json'))) assert.ok(!read(path.join(dir, f)).includes('secret'), f)
  },
  async H4(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('kept')
    await sleep(500)
    await h.close()
    const good = JSON.parse(read(stateFile(dir)))
    const entry = (url) => ({ url, title: '' })
    const here = entry(at('kept3'))
    const [key] = Object.keys(good.tabHistories[id])
    const one = (history) => ({ [id]: { [key]: history } })
    const cases = [
      ['no field', undefined, false, false],
      ['a list', [1, 2], false, false],
      ['text', 'x', false, false],
      ['an index past the end', one({ entries: [entry(at('kept1')), here], index: 7 }), false, false],
      ['a list that is not by window', { [id]: { entries: [entry(at('kept1')), here], index: 1 } }, false, false],
      ['the list of a window that is gone', { [id]: { window_gone: { entries: [entry(at('kept1')), here], index: 1 } } }, false, false],
      ['no entries', one({ entries: null, index: 0 }), false, false],
      ['too many entries', one({ entries: [...Array.from({ length: 5000 }, () => entry(at('kept1'))), here], index: 5000 }), false, false],
      ['the page shown is another: the tab was on its way', one({ entries: [entry(at('kept0')), entry(at('kept1')), entry(at('kept9'))], index: 1 }), true, false],
      ['a script, an error page and an address too long', one({ entries: [entry('javascript:alert(1)'), entry('data:text/html,<p>x'), entry('swyr://error?url=x'), entry(at('a'.repeat(9000))), { url: 5 }, null, here], index: 6 }), false, false],
      ['one good entry among bad ones', one({ entries: [{ ...entry(at('kept1')), at: 'x' }, entry('javascript:alert(1)'), here], index: 2 }), true, false]
    ]
    for (const [name, tabHistories, back, forward] of cases) {
      fs.writeFileSync(stateFile(dir), JSON.stringify({ ...good, tabHistories }))
      h = open(await start(dir))
      await h.shows(at('kept3'), back, forward, name)
      if (back) {
        await h.dispatch('tab.back')
        await h.shows(at('kept1'), name.startsWith('the page'), true, name + ', Back')
      }
      await h.close()
      assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.corrupt-')), name + ': no damaged copy')
    }
  },
  async H5(dir, open) {
    const other = await serve()
    let h = open(await start(dir))
    const id = await h.three('before')
    await other.stop()
    await h.dispatch('tab.navigate', { url: at('down', other.port) })
    await until(async () => (await h.front()).url.startsWith('swyr://error'), 'the error page')
    await sleep(800)
    const [saved] = kept(dir, id)
    assert.deepEqual([urls(saved), saved.index], [[at('before1'), at('before2'), at('before3'), at('down', other.port)], 3])
    await h.close()
    const back = await serve(other.port)
    try {
      h = open(await start(dir))
      await h.shows(at('down', other.port), true, false, 'the page that failed loads')
      await h.dispatch('tab.back')
      await h.shows(at('before3'), true, true, 'Back')
    } finally {
      await back.stop()
    }
  },
  async H6(dir, open) {
    let h = open(await start(dir))
    const none = { history: false, cookies: false, cache: false, downloads: false }
    const files = () => ['state.json', 'state.json.backup'].map((f) => Object.keys(JSON.parse(read(path.join(dir, f))).tabHistories ?? {}).length)
    const clears = {
      'Clear Browsing Data, all time': () => h.dispatch('browsingData.clear', { range: 'all', ...none, history: true }),
      'Clear Browsing Data, the last hour': () => h.dispatch('browsingData.clear', { range: 'hour', ...none, history: true }),
      'the history page': () => h.dispatch('history.clear', {})
    }
    for (const [name, clear] of Object.entries(clears)) {
      await h.three('clear')
      h = open(await again(h, dir))
      await h.shows(at('clear3'), true, false, name + ': before')
      await until(() => files().every((n) => n === 1), name + ': in the file and its backup')
      await h.dispatch('browsingData.clear', { range: 'all', ...none, cookies: true })
      assert.deepEqual(files(), [1, 1], name + ': cookies alone take none')
      await clear()
      await h.shows(at('clear3'), false, false, name + ': after')
      assert.deepEqual(files(), [0, 0], name + ': the files')
      h = open(await again(h, dir))
      await h.shows(at('clear3'), false, false, name + ': after a restart')
      await h.dispatch('tab.close')
    }
    // a range that covers no visit takes no page
    await h.three('stays')
    await sleep(50)
    await h.dispatch('browsingData.clear', { from: Date.now(), ...none, history: true })
    await h.shows(at('stays3'), true, false, 'a range after the visits')
  },
  async H7(dir, open) {
    const other = await serve()
    let h = open(await start(dir))
    await h.dispatch('tab.new', { url: at('one', other.port) })
    await h.waitIdle()
    await h.dispatch('tab.navigate', { url: at('two', other.port) })
    await h.shows(at('two', other.port), true, false, 'page two')
    await sleep(500)
    await h.close()
    await other.stop()
    h = open(await start(dir))
    await until(async () => (await h.front()).url.startsWith('swyr://error'), 'the error page')
    assert.equal((await h.front()).back, true, 'Back is enabled')
    const back = await serve(other.port)
    try {
      await h.waitIdle()
      await h.dispatch('tab.back')
      await until(async () => (await h.front()).url === at('one', other.port), 'Back to page one')
    } finally {
      await back.stop()
    }
  },
  async H8(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('shared')
    await h.dispatch('tab.pin', { id })
    const first = (await h.state()).windows[0].id
    await h.dispatch('window.new')
    const second = (await until(async () => (await h.state()).windows.find((w) => w.id !== first), 'the second window')).id
    await h.inWin(second, 'tab.activate', { id })
    await h.shows(at('shared3'), false, false, 'the second window starts afresh', second)
    // the first window's page speaks for the tab again
    await h.inWin(first, 'tab.navigate', { itemId: id, url: at('shared4') })
    await h.shows(at('shared4'), true, false, 'the first window goes on', first)
    h = open(await again(h, dir))
    await h.waitFor((s) => s.windows.length === 2, 'both windows')
    const backs = []
    for (const w of (await h.state()).windows) {
      if (w.activeItemId !== id) await h.inWin(w.id, 'tab.activate', { id })
      await until(async () => (await h.front(w.id)).url === at('shared4') && !(await h.front(w.id)).loading, 'the page in each window')
      backs.push((await h.front(w.id)).back)
    }
    assert.deepEqual(backs.sort(), [false, true], 'Back in the window that went through the pages, not in the other')
    const w = (await h.state()).windows[0].id
    await h.inWin(w, 'tab.close', { id })
    await sleep(500)
    assert.equal(JSON.parse(read(stateFile(dir))).tabHistories?.[id], undefined, 'a closed pinned tab keeps no pages')
  },
  async H9(dir, open, hard = false) {
    let h = open(await start(dir))
    const id = await h.three('slow')
    // (the test tool waits for the page in front at launch)
    await h.dispatch('tab.new', { url: at('front') })
    await h.waitIdle()
    await sleep(500)
    await h.close()
    const asked = () => hits.filter((x) => x === '/slow3').length
    const entries = () => h.ev(({ webContents }) => webContents.getAllWebContents().find((c) => c.getURL().includes('/slow'))?.navigationHistory.getAllEntries().map((e) => e.url))
    held.add('slow3')
    try {
      hits.length = 0
      h = open(await start(dir))
      await h.dispatch('tab.activate', { id })
      await until(() => asked(), 'the first request')
      await sleep(1500)
      const n = asked()
      await h.dispatch('tab.stop')
      await sleep(1500)
      assert.equal(asked(), n, 'a Stop is not undone')
      await h.dispatch('tab.reload')
      await until(() => asked() > n, 'a Reload after the Stop')
      await sleep(1200)
      const m = asked()
      held.clear()
      await h.dispatch(hard ? 'tab.hardReload' : 'tab.reload')
      await until(() => asked() > m, 'a Reload while the server does not answer', 3000)
      await h.shows(at('slow3'), true, false, 'the page')
      assert.deepEqual(await entries(), [1, 2, 3].map((i) => at('slow' + i)))
    } finally {
      held.clear()
    }
    if (hard) return
    await h.close()
    await parts.H9(tmpDir('swyr-history-restart-'), open, true)
  },
  async H10(dir, open) {
    const none = { cookies: false, cache: false, downloads: false }
    const clears = {
      'Clear Browsing Data': (h, from) => h.dispatch('browsingData.clear', { from, ...none, history: true }),
      'the history page': (h, from) => h.dispatch('history.clear', { from })
    }
    let h = open(await start(dir))
    for (const [name, clear] of Object.entries(clears)) {
      const other = await serve()
      const id = await h.three('old')
      await sleep(30)
      const from = Date.now()
      await h.dispatch('tab.navigate', { url: at('app') })
      await h.shows(at('app'), true, false, 'the app')
      for (const q of ['a', 'b', 'c']) {
        await h.ev(({ webContents }, [u, next]) => webContents.getAllWebContents().find((c) => c.getURL().startsWith(u)).executeJavaScript(`history.pushState({}, '', ${JSON.stringify(next)})`, true), [at('app'), '/app?q=' + q])
        await until(async () => (await h.front()).url === at('app?q=' + q), 'q=' + q)
      }
      await other.stop()
      await h.dispatch('tab.navigate', { url: at('down', other.port) })
      await until(async () => (await h.front()).url.startsWith('swyr://error'), 'the error page')
      await h.dispatch('tab.navigate', { url: at('last') })
      await h.shows(at('last'), true, false, 'the last page')
      await sleep(500)
      assert.deepEqual(urls(kept(dir, id)[0]), [...['old1', 'old2', 'old3', 'app', 'app?q=a', 'app?q=b', 'app?q=c'].map((p) => at(p)), at('down', other.port), at('last')], name + ': before')
      await clear(h, from)
      const left = ['old1', 'old2', 'old3', 'last'].map((p) => at(p))
      const live = () => h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u)?.navigationHistory.getAllEntries().map((e) => e.url), at('last'))
      assert.deepEqual(await live(), left, name + ': the open tab')
      assert.deepEqual(urls(kept(dir, id)[0]), left, name + ': the file')
      for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('state.json'))) assert.ok(!/app\?q=|\/down"/.test(read(path.join(dir, f))), `${name}: ${f}`)
      h = open(await again(h, dir))
      await h.shows(at('last'), true, false, name + ': after a restart')
      await h.dispatch('tab.back')
      await h.shows(at('old3'), true, true, name + ': Back after a restart')
      // an entry that came back from the file has the time it had, the page loaded again at the start a new one
      const before = Date.now()
      await h.dispatch('tab.back')
      await h.shows(at('old2'), true, true, name + ': Back again')
      await clear(h, before)
      await until(async () => (await h.front()).forward, name + ': pages from before the range stay').catch(() => assert.fail(name + ': pages from before the range went'))
      assert.equal((await h.front()).back, true)
      await clear(h, from)
      await h.shows(at('old2'), true, false, name + ': what was arrived at again went, the first page stays')
      await h.dispatch('tab.close')
    }
  },
  async H11(dir, open) {
    let h = open(await start(dir))
    const asleep = await h.three('row')
    await h.dispatch('tab.new', { url: at('row2') })
    await h.shows(at('row2'), false, false, 'a tab that shows the address')
    const showing = (await h.front()).id
    await h.dispatch('tab.navigate', { url: at('next') })
    await h.shows(at('next'), true, false, 'on')
    await h.dispatch('tab.back')
    await h.shows(at('row2'), false, true, 'and back')
    await h.three('row')
    const seen = (await h.front()).id
    h = open(await again(h, dir))
    await h.shows(at('row3'), true, false, 'before')
    const profileId = (await h.state()).profiles[0].id
    await h.dispatch('history.remove', { url: at('row2'), profileId, from: Date.now() - 3600000 })
    assert.deepEqual(await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).navigationHistory.getAllEntries().map((e) => e.url), at('row3')), [at('row1'), at('row3')], 'the open tab')
    for (const id of [asleep, seen]) assert.deepEqual(urls(kept(dir, id)[0]), [at('row1'), at('row3')], 'the file')
    assert.deepEqual(kept(dir, showing), [], 'a list whose current page went, with no live page')
    await h.dispatch('history.remove', { url: at('row3'), profileId })
    assert.deepEqual(urls(kept(dir, seen)[0]), [at('row1'), at('row3')], 'the page a live tab shows stays')
    assert.deepEqual(kept(dir, asleep), [], 'the page of a tab with no live page goes')
    await h.shows(at('row3'), true, false, 'the live tab')
    await h.dispatch('tab.activate', { id: asleep })
    await h.shows(at('row3'), false, false, 'the tab not loaded yet opens at its address alone')
    await h.dispatch('tab.activate', { id: seen })
    await h.dispatch('tab.back')
    await h.shows(at('row1'), false, true, 'Back passes the address')
  },
  async H12(dir, open) {
    for (const goesOn of [false, true]) {
      dir = tmpDir('swyr-history-restart-')
      let h = open(await start(dir))
      const id = await h.three('both')
      await h.dispatch('tab.pin', { id })
      const first = (await h.state()).windows[0].id
      await h.dispatch('window.new')
      const second = (await until(async () => (await h.state()).windows.find((w) => w.id !== first), 'the second window')).id
      await h.inWin(second, 'tab.activate', { id })
      await h.shows(at('both3'), false, false, 'the second window starts afresh', second)
      if (goesOn) {
        await h.inWin(second, 'tab.navigate', { itemId: id, url: at('both4') })
        await h.shows(at('both4'), true, false, 'the second window goes on', second)
      }
      await h.shows(at('both3'), true, false, 'the first window keeps its page', first)
      h = open(await again(h, dir))
      await h.waitFor((s) => s.windows.length === 2, 'both windows')
      const url = at(goesOn ? 'both4' : 'both3')
      const pages = []
      for (const w of (await h.state()).windows) {
        if (w.activeItemId !== id) await h.inWin(w.id, 'tab.activate', { id })
        await until(async () => (await h.front(w.id)).url === url && !(await h.front(w.id)).loading, 'the tab in each window')
        pages.push({ w: w.id, back: await h.ev(({ BaseWindow }, [i, u]) => BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((c) => c?.getURL() === u).navigationHistory.getAllEntries().map((e) => e.url), [w.id, url]) })
      }
      const mine = [...[1, 2, 3].map((n) => at('both' + n)), ...(goesOn ? [url] : [])]
      const one = pages.find((p) => p.back.length === mine.length)
      const two = pages.find((p) => p !== one)
      assert.ok(one, 'the first window has its pages: ' + JSON.stringify(pages))
      assert.deepEqual([one.back, two.back], [mine, goesOn ? [at('both3'), url] : [url]], 'each window its own')
      await h.inWin(one.w, 'tab.back')
      await h.shows(mine.at(-2), true, true, 'Back in the first window', one.w)
      await sleep(500)
      assert.equal(kept(dir, id).length, goesOn ? 2 : 1, 'a list per window')
      await h.inWin(two.w, 'window.close')
      await h.waitFor((s) => s.windows.length === 1, 'one window')
      await sleep(500)
      assert.deepEqual(kept(dir, id).map(urls), [mine], 'a window closed for good leaves nothing')
      // the last regular window closed leaves its tabs, and their pages, to the next one (a blank window stays open: a
      // test run ends with its last window)
      const own = await h.three('own', one.w)
      await h.dispatch('window.newBlank')
      const blank = (await until(async () => (await h.state()).windows.find((w) => w.id !== one.w), 'the blank window')).id
      await h.inWin(one.w, 'window.close')
      await h.waitFor((s) => s.windows.length === 1, 'the blank window alone')
      await h.dispatch('window.new')
      const next = (await until(async () => (await h.state()).windows.find((w) => w.id !== blank), 'the next window')).id
      await h.inWin(next, 'tab.activate', { id })
      await h.shows(mine.at(-2), true, true, 'the next window has the pages', next)
      await h.inWin(next, 'tab.activate', { id: own })
      await h.shows(at('own3'), true, false, 'and those of the Today tab', next)
      await h.close()
    }
  },
  async H13(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('inline')
    await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).loadURL('data:text/html,<title>x</title>inline'), at('inline3'))
    await h.shows('data:text/html,<title>x</title>inline', true, false, 'the inline page')
    await sleep(500)
    assert.deepEqual([urls(kept(dir, id)[0]), kept(dir, id)[0].index], [[1, 2, 3].map((n) => at('inline' + n)), 3])
    h = open(await again(h, dir))
    await h.shows('data:text/html,<title>x</title>inline', true, false, 'the inline page after a restart')
    await h.dispatch('tab.back')
    await h.shows(at('inline3'), true, true, 'Back')
  },
  async H14(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('refused')
    await h.dispatch('tab.new', { url: at('front') })
    await h.waitIdle()
    h = open(await again(h, dir))
    const patched = await h.ev(({ app }) => {
      globalThis.__refused = 0
      app.on('web-contents-created', (_e, wc) => {
        wc.navigationHistory.restore = () => (globalThis.__refused++, Promise.reject(new Error('refused')))
      })
      return true
    })
    assert.ok(patched)
    await h.dispatch('tab.activate', { id })
    await h.shows(at('refused3'), false, false, 'the page')
    assert.equal(await h.ev(() => globalThis.__refused), 1, 'the history was refused')
  },
  async H15(dir, open) {
    let h = open(await start(dir))
    await h.three('copy')
    h = open(await again(h, dir))
    await h.shows(at('copy3'), true, false, 'the tab')
    const copy = stateFile(dir) + '.corrupt-1700000000000'
    const damage = () => fs.writeFileSync(copy, `{"tabHistories":{"x":{"w":{"entries":[{"url":"${at('copy1')}"`)
    const none = { cookies: false, cache: false, downloads: false }
    damage()
    await h.dispatch('history.remove', { url: at('elsewhere') })
    assert.ok(fs.existsSync(copy), 'one row removed leaves the copy')
    await h.dispatch('browsingData.clear', { from: Date.now(), ...none, history: true })
    assert.ok(!fs.existsSync(copy), 'Clear Browsing Data for a time range')
    damage()
    await h.dispatch('history.clear', { from: Date.now() })
    assert.ok(!fs.existsSync(copy), 'the history page')
    await h.shows(at('copy3'), true, false, 'the pages outside the range stay')
    // a copy that cannot be read or removed: a folder in its place
    fs.mkdirSync(copy)
    await h.dispatch('history.clear', {})
    const toast = async () => (await h.state()).windows[0].overlay?.message ?? JSON.stringify((await h.state()).windows[0])
    assert.match(await toast(), /Not everything was cleared/)
    fs.rmdirSync(copy)
  },
  async H16(dir, open) {
    const none = { cookies: false, cache: false, downloads: false }
    const clears = {
      'a row removed': (h) => h.dispatch('history.remove', { url: at('X') }),
      'a time range': (h, from) => h.dispatch('browsingData.clear', { from, ...none, history: true }),
      'a row removed after the last window closed': (h) => h.dispatch('history.remove', { url: at('X') })
    }
    // (the tab's own record names X as the address it was pinned at)
    const named = (d) => fs.readdirSync(d).filter((f) => f.startsWith('state.json') && JSON.stringify(JSON.parse(read(path.join(d, f))).tabHistories ?? {}).includes(at('X') + '"'))
    const wrong = []
    for (const [name, clear] of Object.entries(clears)) {
      dir = tmpDir('swyr-history-restart-')
      let h = open(await start(dir))
      const first = (await h.state()).windows[0].id
      await h.dispatch('tab.new', { url: at('W') })
      await h.shows(at('W'), false, false, 'W')
      const id = (await h.front()).id
      await sleep(30)
      const from = Date.now()
      await h.dispatch('tab.navigate', { url: at('X') })
      await h.shows(at('X'), true, false, 'X')
      await h.dispatch('tab.pin', { id })
      await h.dispatch('window.new')
      const second = (await until(async () => (await h.state()).windows.find((w) => w.id !== first), 'the second window')).id
      await h.inWin(second, 'tab.activate', { id })
      await h.shows(at('X'), false, false, 'the second window', second)
      await h.inWin(second, 'tab.navigate', { itemId: id, url: at('Y') })
      await h.shows(at('Y'), true, false, 'the second window goes on', second)
      await h.inWin(first, 'tab.new', { url: at('other') })
      await h.shows(at('other'), false, false, 'another tab in the first window', first)
      h = open(await again(h, dir))
      const wins = (await h.waitFor((s) => s.windows.length === 2 && s.windows, 'both windows')) && (await h.state()).windows
      let one = wins.find((w) => w.activeItemId !== id).id
      await until(async () => named(dir).length === 2, 'X in the file and its backup')
      if (name.includes('closed')) {
        await h.dispatch('window.newBlank')
        const blank = (await until(async () => (await h.state()).windows.find((w) => !wins.some((x) => x.id === w.id)), 'the blank window')).id
        for (const w of [...wins].sort((a) => (a.id === one ? 1 : -1))) await h.inWin(w.id, 'window.close')
        await h.waitFor((s) => s.windows.length === 1, 'the blank window alone')
        await clear(h, from)
        await h.dispatch('window.new')
        one = (await until(async () => (await h.state()).windows.find((w) => w.id !== blank), 'the next window')).id
      } else await clear(h, from)
      await sleep(400)
      const files = named(dir)
      await h.inWin(one, 'tab.activate', { id })
      await until(async () => (await h.front(one)).url === at('Y') && !(await h.front(one)).loading, 'the tab in the first window')
      const { back } = await h.front(one)
      if (files.length || back) wrong.push({ name, files, back })
      await h.close()
    }
    assert.deepEqual(wrong, [], 'X is still in a file, or Back is enabled')
    // a tab unloaded out of sight, in the same run
    const had = process.env.SWYR_TAB_UNLOAD_MS
    process.env.SWYR_TAB_UNLOAD_MS = '1500'
    try {
      const h = open(await start(tmpDir('swyr-history-restart-')))
      const id = await h.three('sleeps')
      await h.dispatch('tab.new', { url: at('front') })
      await h.waitFor((s) => !s.windows[0].loaded.includes(id), 'the tab unloaded')
      await h.dispatch('history.remove', { url: at('sleeps3') })
      await h.dispatch('tab.activate', { id })
      await h.shows(at('sleeps3'), false, false, 'the unloaded tab opens at its address alone')
    } finally {
      if (had === undefined) delete process.env.SWYR_TAB_UNLOAD_MS
      else process.env.SWYR_TAB_UNLOAD_MS = had
    }
  },
  async H17(dir, open) {
    let h = open(await start(dir))
    const id = await h.three('frame')
    const entries = () => h.ev(({ webContents }, u) => webContents.getAllWebContents().find((c) => c.getURL() === u).navigationHistory.getAllEntries().map((e) => e.url), at('frame3'))
    const run = (code) => h.ev(({ webContents }, [u, js]) => webContents.getAllWebContents().find((c) => c.getURL() === u).executeJavaScript(js, true), [at('frame3'), code])
    await run(`new Promise((r) => { const f = document.createElement('iframe'); f.onload = () => r(1); f.src = '/in1'; document.body.append(f) })`)
    for (const n of [2, 3]) await run(`new Promise((r) => { const f = document.querySelector('iframe'); f.onload = () => r(1); f.contentWindow.location.href = '/in${n}' })`)
    assert.equal((await until(async () => (await entries()).length === 5 && entries(), 'an entry for each step of the frame')).length, 5)
    await sleep(500)
    assert.deepEqual([urls(kept(dir, id)[0]), kept(dir, id)[0].index], [[1, 2, 3].map((n) => at('frame' + n)), 2], 'the file')
    h = open(await again(h, dir))
    await h.shows(at('frame3'), true, false, 'after a restart')
    await h.dispatch('tab.back')
    await h.shows(at('frame2'), true, true, 'Back')
  }
}

let failed = 0
for (const [name, run] of Object.entries(parts)) {
  if (only.length && !only.includes(name)) continue
  let h = null
  try {
    await run(tmpDir('swyr-history-restart-'), (next) => (h = next))
    console.log('PASS', name)
  } catch (err) {
    failed++
    console.log('FAIL', name, String(err?.stack ?? err).split('\n').slice(0, 14).join('\n  '))
  } finally {
    await h?.close().catch((e) => console.log('close:', e.message))
  }
}
await main.stop()
console.log(failed ? `history-restart: ${failed} failed` : 'history-restart: all passed')
process.exit(failed ? 1 : 0)
