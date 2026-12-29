// Split View in more than one window, its drop zones and its divider. Hidden launches and local pages. The drags of A1,
// A2, B1 to B4 and B6 are mouse input events sent to the hidden window; A3 drops by command; B5 dispatches made-up drag
// events with an empty DataTransfer at the rows, whose own handler fills it. Layouts, swaps and tabs change by command:
//   A1  the layout toggled in window 1: window 2, which shows the split too, stacks its panes with it, and its divider
//       then goes where the mouse puts it. Window 2 is not raised or focused and stays on its tab and pane, and window 3
//       stays on its own tab
//   A2  the divider dragged in window 1, the ratios made even and two panes swapped there: window 2 has the same panes in
//       the same places
//   A3  a tab of the page that the split's row is named after, dropped on the top edge in window 1, which stacks the
//       panes: window 2 stacks the panes it has loaded
//   B1  a folder, a split, and the split again now that it is in front, dragged to the edge of the page: no drop zones,
//       and after the release the window is on the tab it was on during the drag
//   B2  a tab dragged onto a split of four panes, and onto a note: the same
//   B3  a pinned tab with a page of it in window 2, dragged onto a Today tab: no drop zones, and the release says why
//   B4  a tab dragged onto a tab: the zones show, the left edge lights, and the drop makes a split of the two
//   B5  an Option-drag of a split shows no drop zones, one of a tab does
//   B6  the divider moved and held, the layout toggled, the button let go without a move: the ratios stay as they were
// SPLIT191_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('split191', 8)
const only = (process.env.SPLIT191_ONLY || '').split(',').filter(Boolean)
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

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><title>${req.url}</title><p>${req.url}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, label, ms = 10000) {
  let last
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if ((last = await fn())) return last
  throw new Error('timeout waiting for ' + label)
}

async function start() {
  const t = await launch()
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    t,
    ev,
    run: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (w) => (await t.state()).windows.find((x) => x.id === w),
    item: async (id) => (await t.state()).items.find((i) => i.id === id),
    shell: (w, code) => ev((_e, [i, c]) => globalThis.__swyr.shellEvalIn(i, c), [w, code]),
    mouse: (w, events) => ev((_e, [i, e]) => globalThis.__swyr.sendInputIn(i, 'shell', e), [w, events]),
    /** a new window */
    async open() {
      const had = (await t.state()).windows.map((w) => w.id)
      await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
      return (await t.waitFor((s) => s.windows.length === had.length + 1, 'a window more')).windows.find((w) => !had.includes(w.id)).id
    },
    /** a tab whose page has loaded */
    async tab(w, path, section = 'today') {
      const id = await h.run(w, 'tab.new', { url: at(path), section })
      await until(async () => (await h.win(w)).tabs[id]?.loading === false, `the page ${path}`)
      return id
    },
    /** where a window has its panes: their rects and its dividers */
    async panes(w) {
      const { paneRects, dividers } = await h.win(w)
      return { paneRects, dividers }
    },
    /** the page each pane rect of a window shows, by its path */
    pages: (w) =>
      ev(({ BaseWindow }, i) => {
        const pages = BaseWindow.fromId(i).contentView.children.map((v) => ({ url: v.webContents?.getURL() ?? '', b: v.getBounds() }))
        return pages.filter((p) => p.url.startsWith('http')).sort((a, b) => a.b.x - b.b.x || a.b.y - b.b.y).map((p) => new URL(p.url).pathname)
      }, w),
    /** press on (x, y), move by steps to (tx, ty), and release there after `held` */
    async drag(w, x, y, tx, ty, held) {
      const down = { modifiers: ['leftButtonDown'] }
      await h.mouse(w, [
        { type: 'mouseMove', x, y },
        { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
        { wait: 80 },
        { type: 'mouseMove', x: x + 4, y: y + 4, ...down },
        { wait: 40 },
        { type: 'mouseMove', x: x + 8, y: y + 8, ...down },
        { wait: 120 }
      ])
      const moves = []
      for (let i = 1; i <= 8; i++) moves.push({ type: 'mouseMove', x: Math.round(x + ((tx - x) * i) / 8), y: Math.round(y + ((ty - y) * i) / 8), ...down }, { wait: 30 })
      await h.mouse(w, [...moves, { wait: 200 }])
      if (held) await held()
      await h.mouse(w, [{ type: 'mouseUp', x: tx, y: ty, button: 'left', clickCount: 1 }])
      await sleep(400)
    },
    /** the middle of what a selector finds in the sidebar or over the page */
    middle: (w, selector) =>
      until(
        () => h.shell(w, `(() => { const r = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null })()`),
        selector
      )
  }
  try {
    h.A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    return h
  } catch (err) {
    await t.close()
    throw err
  }
}

/** windows 1 and 2 on a pinned split of these pages, all loaded in both, each on its first pane */
async function shared(paths) {
  const h = await start()
  try {
    h.B = await h.open()
    const first = await h.tab(h.A, paths[0], 'pinned')
    for (const p of paths.slice(1)) h.split = await h.run(h.A, 'split.add', { url: at(p) })
    h.ids = (await h.item(h.split)).panes.itemIds
    for (const w of [h.A, h.B]) {
      await h.run(w, 'tab.activate', { id: first })
      await until(async () => {
        const { tabs, paneRects } = await h.win(w)
        return h.ids.every((id) => tabs[id]?.loading === false) && paneRects.length === paths.length
      }, 'the pages of the split')
    }
    assert.deepEqual(await h.panes(h.B), await h.panes(h.A), 'both windows have the same size')
    return h
  } catch (err) {
    await h.t.close()
    throw err
  }
}

/** notes every call that would raise or focus a window or one of its pages, from now on */
const listen = (h, w) =>
  h.ev(({ BaseWindow }, i) => {
    const win = BaseWindow.fromId(i)
    const calls = ((globalThis.__raised ??= {})[i] = [])
    const note = (o, name, what) => {
      const was = o[name]
      o[name] = function (...a) {
        calls.push(`${what}.${name}`)
        return was.apply(this, a)
      }
    }
    for (const name of ['focus', 'show', 'showInactive', 'moveTop', 'restore']) note(win, name, 'window')
    for (const v of win.contentView.children) if (v.webContents) note(v.webContents, 'focus', v.webContents.getURL())
  }, w)
const raised = (h, w) => h.ev((_e, i) => globalThis.__raised[i], w)

const near = (a, b, why, by = 3) => assert.ok(Math.abs(a - b) <= by, `${why}: ${a}, not ${b}`)

await part('A1', 'the layout toggled in window 1', async () => {
  const h = await shared(['/one', '/two'])
  try {
    const C = await h.open()
    const alone = await h.tab(C, '/alone')
    await h.run(h.B, 'split.focus', { pane: 2 })
    const others = { [h.B]: await h.panes(h.B), [C]: await h.panes(C) }
    for (const w of [h.B, C]) await listen(h, w)
    assert.equal(await h.run(h.A, 'split.setLayout'), 'vertical')
    const seen = await h.panes(h.B)
    // the sidebar's page hears of a new place after main has it: a press before that can miss the divider
    const drawn = (label) =>
      until(async () => {
        const { rect } = (await h.win(h.B)).dividers[0]
        const r = await h.shell(h.B, `(() => { const r = document.querySelector('[data-divider="0"]')?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null })()`)
        return r && Object.keys(r).every((k) => Math.abs(r[k] - rect[k]) < 1)
      }, label)
    await drawn("window 2's divider drawn in the new layout")
    const d = await h.middle(h.B, '[data-divider="0"]')
    // (one move of 8 points, let go before the window is drawn again)
    await h.mouse(h.B, [
      { type: 'mouseMove', x: d.x, y: d.y },
      { type: 'mouseDown', x: d.x, y: d.y, button: 'left', clickCount: 1 },
      { type: 'mouseMove', x: d.x + 8, y: d.y + 8, modifiers: ['leftButtonDown'] },
      { type: 'mouseUp', x: d.x + 8, y: d.y + 8, button: 'left', clickCount: 1 }
    ])
    await sleep(400)
    const [moved] = (await h.item(h.split)).panes.ratios
    await h.run(h.B, 'split.setRatios', { ratios: [1, 1] })
    await drawn("window 2's divider drawn even")
    await h.drag(h.B, d.x, d.y, d.x, d.y + 60)
    const { panes } = await h.item(h.split)
    const after = await h.panes(h.B)
    const wrong = []
    const check = (fn) => {
      try {
        fn()
      } catch (e) {
        wrong.push(e.message)
      }
    }
    check(() => assert.equal(seen.dividers[0].layout, 'vertical', "window 2's layout after the toggle in window 1"))
    check(() => assert.equal(seen.paneRects[0].x, seen.paneRects[1].x, 'the panes of window 2 are not stacked'))
    check(() => near(moved, 0.51, "the ratio after window 2's divider moved by 8 points", 0.01))
    check(() => near(after.dividers[0].rect.y + after.dividers[0].rect.height / 2, d.y + 60, "window 2's divider after the drag"))
    const [a, b] = after.paneRects
    check(() => near(panes.ratios[0], a.height / (a.height + b.height), 'the ratio', 0.01))
    const { activeItemId, focusedPane } = await h.win(h.B)
    check(() => assert.deepEqual([activeItemId, focusedPane], [h.split, 1], "window 2's tab and pane"))
    check(() => assert.notDeepEqual(after, others[h.B]))
    const inA = await h.panes(h.A)
    check(() => assert.deepEqual(inA, after, 'window 1 after the drag in window 2'))
    const inC = await h.panes(C)
    const front = (await h.win(C)).activeItemId
    check(() => assert.deepEqual([front, inC], [alone, others[C]], 'window 3'))
    const calls = { B: await raised(h, h.B), C: await raised(h, C) }
    check(() => assert.deepEqual(calls, { B: [], C: [] }, 'calls that raise or focus'))
    assert.deepEqual(wrong, [])
  } finally {
    await h.t.close()
  }
})

await part('A2', 'the divider, even ratios and a swap in window 1', async () => {
  const h = await shared(['/one', '/two', '/three'])
  try {
    const wrong = []
    const same = async (what) => {
      const [a, b] = [await h.panes(h.A), await h.panes(h.B)]
      const [pa, pb] = [await h.pages(h.A), await h.pages(h.B)]
      if (JSON.stringify(a) !== JSON.stringify(b)) wrong.push(`${what}: window 2 has its panes at x ${b.paneRects.map((r) => r.x)}, window 1 at ${a.paneRects.map((r) => r.x)}`)
      if (String(pa) !== String(pb)) wrong.push(`${what}: window 2 shows ${pb}, window 1 ${pa}`)
    }
    await listen(h, h.B)
    const even = await h.panes(h.A)
    const d = await h.middle(h.A, '[data-divider="0"]')
    await h.drag(h.A, d.x, d.y, d.x - 60, d.y)
    near((await h.panes(h.A)).dividers[0].rect.x, even.dividers[0].rect.x - 60, "window 1's divider")
    await same('a drag')
    assert.ok(await h.run(h.A, 'split.setRatios', { ratios: [1, 1, 1] }))
    assert.deepEqual(await h.panes(h.A), even)
    await same('even ratios')
    await h.run(h.A, 'split.setRatios', { ratios: [2, 1, 1] })
    await h.run(h.A, 'split.swap', { from: 1, to: 3 })
    assert.deepEqual(await h.pages(h.A), ['/three', '/two', '/one'])
    await same('a swap')
    assert.deepEqual(await raised(h, h.B), [], 'calls that raise or focus window 2')
    assert.deepEqual([(await h.win(h.B)).activeItemId, (await h.win(h.B)).focusedPane], [h.split, 2], "window 2's tab and pane")
    assert.deepEqual(wrong, [])
  } finally {
    await h.t.close()
  }
})

await part('A3', 'a tab dropped on the top edge in window 1', async () => {
  const h = await shared(['/one', '/two'])
  try {
    // (the page the split has in its first pane, so that its row keeps its name)
    const more = await h.tab(h.A, '/one')
    await h.run(h.A, 'tab.activate', { id: h.split })
    await listen(h, h.B)
    assert.equal(await h.run(h.A, 'split.drop', { itemId: more, edge: 'top' }), h.split)
    await sleep(300)
    const a = await h.panes(h.A)
    assert.deepEqual([a.paneRects.length, a.dividers[0].layout], [3, 'vertical'], 'window 1')
    const b = await h.panes(h.B)
    assert.equal(b.dividers[0].layout, 'vertical', "window 2's layout")
    assert.equal(b.paneRects[0].x, b.paneRects[1].x, 'the panes of window 2 are not stacked')
    assert.equal((await h.win(h.B)).activeItemId, h.split)
    assert.deepEqual(await raised(h, h.B), [], 'calls that raise or focus window 2')
  } finally {
    await h.t.close()
  }
})

/** drags an item's row to the left edge of the page: the drop zones over the page then, and what is there after the release */
async function toEdge(h, w, id) {
  const row = await h.middle(w, `[data-item="${id}"]`)
  const right = await h.shell(w, "Math.round(document.querySelector('[data-sidebar-root]').getBoundingClientRect().right)")
  const s = {}
  await h.drag(w, row.x, row.y, right + 40, 420, async () => {
    const { overlay, activeItemId } = await h.win(w)
    s.zones = overlay?.kind === 'splitDrop' ? `zones, ${overlay.edge ?? 'no edge'} lit` : (overlay?.kind ?? 'none')
    s.during = activeItemId
  })
  const { overlay, activeItemId } = await h.win(w)
  return { ...s, after: activeItemId, message: overlay?.message ?? overlay?.kind ?? null }
}
const splits = async (h) => (await h.t.state()).items.filter((i) => i.kind === 'split').map((i) => i.panes.itemIds)

/** what was seen, by name, against a drag that nothing takes: `front` is the tab the window is on during and after it */
const nothing = (front) => ({ zones: 'none', during: front, after: front, message: null })

await part('B1', 'a folder and a split', async () => {
  const h = await start()
  try {
    const one = await h.tab(h.A, '/one')
    const split = await h.run(h.A, 'split.add', { url: at('/two') })
    const folder = await h.run(h.A, 'folder.new', { name: 'Work' })
    const three = await h.tab(h.A, '/three')
    const before = await splits(h)
    const seen = { folder: await toEdge(h, h.A, folder), split: await toEdge(h, h.A, split) }
    seen.front = await toEdge(h, h.A, split)
    assert.deepEqual(seen, { folder: nothing(three), split: nothing(split), front: nothing(split) })
    assert.deepEqual(await splits(h), before)
    assert.ok(before[0].includes(one))
  } finally {
    await h.t.close()
  }
})

await part('B2', 'a split of four panes, and a note', async () => {
  const h = await start()
  try {
    const more = await h.tab(h.A, '/more')
    const note = await h.run(h.A, 'note.new')
    await h.tab(h.A, '/one')
    let split
    for (const p of ['/two', '/three', '/four']) split = await h.run(h.A, 'split.add', { url: at(p) })
    const before = await splits(h)
    assert.equal(before[0].length, 4)
    const seen = {}
    for (const [name, id] of [['split', split], ['note', note]]) {
      await h.run(h.A, 'tab.activate', { id })
      await until(async () => (await h.win(h.A)).activeItemId === id, name)
      await sleep(300)
      seen[name] = await toEdge(h, h.A, more)
    }
    assert.deepEqual(seen, { split: nothing(more), note: nothing(more) })
    assert.deepEqual(await splits(h), before)
  } finally {
    await h.t.close()
  }
})

await part('B3', 'a pinned tab that window 2 has open', async () => {
  const h = await start()
  try {
    const pinned = await h.tab(h.A, '/pinned', 'pinned')
    const B = await h.open()
    await h.run(B, 'tab.activate', { id: pinned })
    await until(async () => (await h.win(B)).tabs[pinned]?.loading === false, 'the page in window 2')
    await h.tab(h.A, '/today')
    const { message, ...seen } = await toEdge(h, h.A, pinned)
    assert.deepEqual(seen, { zones: 'none', during: pinned, after: pinned })
    assert.match(message ?? '', /also open elsewhere/)
    assert.deepEqual(await splits(h), [])
  } finally {
    await h.t.close()
  }
})

await part('B4', 'a tab onto a tab', async () => {
  const h = await start()
  try {
    const one = await h.tab(h.A, '/one')
    const two = await h.tab(h.A, '/two')
    const seen = await toEdge(h, h.A, one)
    const [split] = (await h.t.state()).items.filter((i) => i.kind === 'split')
    assert.deepEqual(split?.panes.itemIds, [one, two])
    assert.deepEqual(seen, { zones: 'zones, left lit', during: one, after: split.id, message: null })
  } finally {
    await h.t.close()
  }
})

await part('B5', 'Option-drags', async () => {
  const h = await start()
  try {
    await h.tab(h.A, '/one')
    const split = await h.run(h.A, 'split.add', { url: at('/two') })
    const three = await h.tab(h.A, '/three')
    await h.tab(h.A, '/four')
    const zones = async (id) => {
      await h.middle(h.A, `[data-item="${id}"]`)
      const event = (type) => h.shell(h.A, `document.querySelector('[data-item="${id}"]').dispatchEvent(new DragEvent('${type}', { bubbles: true, cancelable: true, altKey: true, dataTransfer: new DataTransfer() })); 1`)
      await event('dragstart')
      await sleep(400)
      const { overlay } = await h.win(h.A)
      await event('dragend')
      await until(async () => !(await h.win(h.A)).overlay, 'the zones to go')
      return overlay?.kind ?? 'none'
    }
    assert.deepEqual({ tab: await zones(three), split: await zones(split) }, { tab: 'splitDrop', split: 'none' })
  } finally {
    await h.t.close()
  }
})

await part('B6', 'the layout toggled while the divider is held', async () => {
  const h = await start()
  try {
    await h.tab(h.A, '/one')
    const split = await h.run(h.A, 'split.add', { url: at('/two') })
    const ratio = async () => (await h.item(split)).panes.ratios[0]
    const wrong = []
    for (const layout of ['vertical', 'horizontal']) {
      const d = await h.middle(h.A, '[data-divider="0"]')
      const [x, y] = layout === 'vertical' ? [d.x + 90, d.y] : [d.x, d.y + 90]
      const was = await ratio()
      await h.mouse(h.A, [
        { type: 'mouseMove', x: d.x, y: d.y },
        { type: 'mouseDown', x: d.x, y: d.y, button: 'left', clickCount: 1 },
        { wait: 60 },
        { type: 'mouseMove', x, y, modifiers: ['leftButtonDown'] },
        { wait: 300 }
      ])
      const held = await ratio()
      assert.ok(held > was + 0.05, `the drag before the toggle to ${layout}: ${was} to ${held}`)
      assert.equal(await h.run(h.A, 'split.setLayout'), layout)
      await sleep(300)
      const toggled = await ratio()
      await h.mouse(h.A, [{ type: 'mouseUp', x, y, button: 'left', clickCount: 1 }])
      await sleep(400)
      const after = await ratio()
      if (toggled !== held || after !== held) wrong.push(`to ${layout}: ${held}, ${toggled} after the toggle, ${after} after the release`)
      await h.run(h.A, 'split.setRatios', { ratios: [1, 1] })
    }
    assert.deepEqual(wrong, [])
    // a position without its layout, or with another one, changes nothing
    for (const more of [{}, { layout: 'vertical' }, { layout: 'sideways' }, { layout: 1 }]) assert.equal(await h.run(h.A, 'split.setRatios', { divider: 0, pos: 700, ...more }), false)
    assert.equal(await ratio(), 0.5)
  } finally {
    await h.t.close()
  }
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`split191: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('split191: all parts passed')
