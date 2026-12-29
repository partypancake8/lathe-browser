// The side panel of an extension beside the page, the panes of a split and the find bar. Hidden launches with a temporary
// profile, a local server and an extension made here, whose toolbar button opens its side panel (a panel of the tab's own
// on pages named own*).
//   A1  a tab whose own side panel is open is not unloaded for being out of sight, and what was typed in the panel stays;
//       a tab without one is unloaded meanwhile, and so is that tab once its panel was closed
//   A2  the same for the unload under memory pressure
//   E1  nor by the unload that keeps at most eight pages loaded in a window: the next least recent tabs go instead
//   E2  with a panel open on each tab that could go, more pages than that stay loaded
//   F1  the automatic archive leaves a tab whose own side panel is open and can take it once the panel is closed: at the
//       next pass when the extension closed it and the time of the tab is over, and the time set after the tab was last in
//       front when the person closed it
//   B1  in a narrow window the page keeps at least 320 px beside the panel, and the panel lies over the page when there is
//       no room for both; its close button is on screen, and what was typed in the panel stays through all sizes
//   B2  the toolbar button does not close a panel that is not on screen (a page in full screen)
//   C1  each pane of a split of four keeps a tenth of it, however its dividers are dragged, also in what is saved
//   C2  a split saved with a narrower pane comes back with a tenth for it
//   D1  the find bar is at the top right of the page, not over the side panel's header, at several widths and in a split
//       with its panes side by side
// PANEL_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('panel190', 10)
const only = (process.env.PANEL_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><div id="film">a page</div>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`

const extDir = path.join(tmpDir('swyr-panel190-'), 'panel')
fs.mkdirSync(extDir)
for (const [name, text] of Object.entries({
  'manifest.json': JSON.stringify({ manifest_version: 3, name: 'panel190', version: '1.0', background: { service_worker: 'sw.js' }, permissions: ['sidePanel', 'tabs'], side_panel: { default_path: 'panel.html' }, action: {} }),
  'sw.js': `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
chrome.tabs.onUpdated.addListener((tabId, _change, tab) => {
  if (/\\/own/.test(tab.url ?? '')) chrome.sidePanel.setOptions({ tabId, path: 'panel.html?tab=' + tabId, enabled: true })
})
`,
  'panel.html': '<!doctype html><title>panel190</title><textarea id="note"></textarea>'
})) fs.writeFileSync(path.join(extDir, name), text)

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    t,
    ev,
    win: async () => (await t.state()).windows[0],
    /** a new tab at an address of the server, in front and loaded */
    open: async (name) => {
      await t.dispatch('tab.new', { url: at(name) })
      const s = await t.waitFor((x) => x.items.some((i) => i.id === x.windows[0].activeItemId && i.title === name), name)
      return s.windows[0].activeItemId
    },
    /** the window's size and its views, the topmost last */
    look: () =>
      ev(({ BaseWindow }, i) => {
        const w = BaseWindow.fromId(i)
        const [width, height] = w.getContentSize()
        return { width, height, views: w.contentView.children.map((v) => ({ url: v.webContents?.getURL() ?? '', bounds: v.getBounds() })) }
      }, h.id),
    size: async (width, height = 800) => {
      await ev(({ BaseWindow }, [i, w, ht]) => BaseWindow.fromId(i).setContentSize(w, ht), [h.id, width, height])
      await until(async () => (await h.look()).width === width, `a window ${width} wide`)
      await sleep(200)
    },
    shell: (js) => ev(({ webContents }, j) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell')).executeJavaScript(j, true), js),
    /** a click on the extension's toolbar button */
    click: () => t.dispatch('extensions.openPopup', { id: h.ext }),
    /** a script in the panel page that shows, null when none does */
    panel: (js) => ev((_e, j) => globalThis.__swyr.sidePanelEval(j), js).catch(() => null),
    note: () => h.panel("document.getElementById('note')?.value ?? null"),
    /** opens the panel with the toolbar button and types in it */
    write: async (text) => {
      assert.equal(await h.click(), true)
      await until(() => h.panel("Boolean(document.getElementById('note'))"), 'the panel page')
      await h.panel(`(() => { document.getElementById('note').value = ${JSON.stringify(text)}; return true })()`)
      assert.equal(await h.note(), text)
    }
  }
  return h
}

/** runs with a launch of its own and the extension loaded; env: set for that launch */
async function withApp(fn, { env = {}, ...opts } = {}) {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  Object.assign(process.env, env)
  let t
  try {
    t = await launch(opts)
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'a window')
    h.id = (await h.win()).id
    h.ext = (await t.dispatch('extensions.loadUnpacked', { path: extDir })).id
    // its worker has set itself up
    await sleep(1500)
    return await fn(h)
  } finally {
    await t.close({ keepProfile: opts.userData !== undefined })
  }
}

async function part(name, label, fn) {
  if (only.length && !only.includes(name)) return
  try {
    await fn()
    console.log('ok', name, label)
  } catch (err) {
    failed.push(name)
    console.log('FAIL', name, label, '-', err.message.slice(0, 600))
  }
}

// ===================================================================================== A: unloading and the panel
/** a tab with a panel of its own, one without, and a third in front: the first is out of sight the longest */
async function outOfSight(h, ms) {
  const own = await h.open('own')
  await h.write('half a letter')
  assert.match(await h.panel('location.search'), /^\?tab=\d+$/, 'a panel of the tab itself')
  const other = await h.open('other')
  await h.open('front')
  assert.equal((await h.win()).sidePanel ?? null, null, 'no panel on another tab')
  await until(async () => !(await h.win()).loaded.includes(other), 'the tab without a panel to be unloaded', ms)
  return own
}
async function stillThere(h, own) {
  const loaded = (await h.win()).loaded.includes(own)
  await h.t.dispatch('tab.activate', { id: own })
  await until(() => h.panel('true'), 'the panel', 5000).catch(() => undefined)
  assert.deepEqual({ loaded, note: await h.note() }, { loaded: true, note: 'half a letter' }, `the tab with the panel: ${loaded ? 'loaded' : 'unloaded'}, in the panel: ${await h.note()}`)
}

await part('A1', 'a tab whose side panel is open is not unloaded for being out of sight', () =>
  withApp(async (h) => {
    const own = await outOfSight(h, 12000)
    // it was out of sight for longer than the other one, and stays so for two more periods
    await sleep(4000)
    await stillThere(h, own)
    // closed with its close button, it holds the tab no more
    assert.equal(await h.t.dispatch('sidePanel.close'), true)
    await h.open('front2')
    await until(async () => !(await h.win()).loaded.includes(own), 'the tab to be unloaded after its panel was closed', 12000)
  }, { env: { SWYR_TAB_UNLOAD_MS: '2000' } }))

await part('A2', 'nor under memory pressure', () =>
  withApp(async (h) => {
    const own = await outOfSight(h, 25000)
    await stillThere(h, own)
  }, { env: { SWYR_TAB_UNLOAD_MS: '40000', SWYR_TAB_UNLOAD_RSS_MB: '1' } }))

// ===================================================================================== E: the limit of loaded pages
await part('E1', 'the unload that keeps at most eight pages loaded takes the next least recent tabs instead', () =>
  withApp(async (h) => {
    const own = await h.open('own')
    await h.write('half a letter')
    const tabs = []
    for (let i = 0; i < 9; i++) tabs.push(await h.open('t' + i))
    // pages still on their first load go last: each of these had finished
    await sleep(1000)
    const names = new Map([[own, 'own'], ...tabs.map((id, i) => [id, 't' + i])])
    const loaded = (await h.win()).loaded.map((id) => names.get(id) ?? 'another tab')
    assert.deepEqual(loaded.sort(), ['own', 't2', 't3', 't4', 't5', 't6', 't7', 't8'], 'loaded: ' + loaded.join(' '))
    await stillThere(h, own)
  }))

await part('E2', 'with a panel open on each tab that could go, more pages stay loaded than the limit', () =>
  withApp(async (h) => {
    const own = []
    for (const name of ['own', 'own2', 'own3']) {
      own.push(await h.open(name))
      await h.write('half a letter')
    }
    await h.open('front')
    await sleep(1000)
    const { loaded } = await h.win()
    assert.deepEqual(own.map((id) => loaded.includes(id)), [true, true, true], `of three tabs with a panel ${own.filter((id) => loaded.includes(id)).length} are loaded`)
    for (const id of own) await stillThere(h, id)
  }, { env: { SWYR_WARM_TABS: '2' } }))

// ===================================================================================== F: the automatic archive
await part('F1', 'the automatic archive leaves a tab whose side panel is open until the panel is closed', () =>
  withApp(async (h) => {
    const HOUR = 3600_000
    /** a pass of the archive that many hours from now, and whether each of the tabs is still one */
    const pass = async (hours, ...ids) => {
      await h.t.dispatch('archive.runAuto', { now: Date.now() + hours * HOUR })
      const { items } = await h.t.state()
      return ids.map((id) => items.some((i) => i.id === id))
    }
    const own = await h.open('own')
    await h.write('half a letter')
    const own2 = await h.open('own2')
    await h.write('half a letter')
    const other = await h.open('other')
    const front = await h.open('front')
    const kept = await pass(13, own, own2, other, front)
    assert.deepEqual(kept, [true, true, false, true], `still tabs: two with a panel ${kept[0]} ${kept[1]}, one without ${kept[2]}, the one in front ${kept[3]}`)
    // the extension closes the panel of a tab that stays behind
    assert.equal(await h.click(), true)
    await until(() => h.panel('true'), 'the panel for the whole window')
    await h.panel("chrome.tabs.query({}).then((all) => chrome.sidePanel.setOptions({ tabId: all.find((t) => t.title === 'own2').id, enabled: false })).then(() => true)")
    assert.deepEqual(await pass(13, own, own2), [true, false], 'still tabs after the extension closed the panel of the second')
    // the person closes the other one, which takes having the tab in front
    await stillThere(h, own)
    assert.equal(await h.t.dispatch('sidePanel.close'), true)
    await h.open('front2')
    assert.deepEqual(await pass(11, own), [true], 'still a tab 11 hours after it was in front')
    assert.deepEqual(await pass(13, own), [false], 'still a tab 13 hours after it was in front')
  }))

// ===================================================================================== B: a narrow window
const PAGE_MIN = 320
const PANEL_MIN = 260
/** the page and the panel of the window as they are on screen, and the panel's close button */
async function onScreen(h, label) {
  const s = await until(async () => {
    const w = await h.win()
    return w.sidePanel && w
  }, `${label}: the panel in the window`, 3000)
  // the shell draws the frame for the new state
  await sleep(300)
  const { width, height, views } = await h.look()
  const page = views.find((v) => v.url === h.page)?.bounds
  const panel = views.findIndex((v) => v.url.startsWith('chrome-extension://'))
  assert.ok(page && panel >= 0, `${label}: the page and the panel are shown`)
  assert.ok(panel > views.findIndex((v) => v.url === h.page), `${label}: the panel is above the page`)
  const p = views[panel].bounds
  assert.ok(p.x >= 0 && p.x + p.width <= width && p.y >= 40 && p.y + p.height <= height && p.height > 200, `${label}: the panel is inside the window: ${JSON.stringify(p)}`)
  const close = await h.shell(`(() => {
    const e = document.querySelector('[data-testid=side-panel-close]')
    if (!e) return null
    const r = e.getBoundingClientRect()
    const x = r.x + r.width / 2, y = r.y + r.height / 2
    return { x, y, free: Boolean(document.elementFromPoint(x, y)?.closest('[data-testid=side-panel-close]')) }
  })()`)
  assert.ok(close?.free, `${label}: the close button is drawn`)
  const over = views.slice(1).filter(({ bounds: b }) => close.x >= b.x && close.x <= b.x + b.width && close.y >= b.y && close.y <= b.y + b.height)
  assert.deepEqual(over, [], `${label}: nothing covers the close button`)
  return { page, panel: p, frame: s.sidePanel.frame }
}

await part('B1', 'in a narrow window the page keeps at least 320 px beside the panel or is under it, and the close button is on screen', () =>
  withApp(async (h) => {
    await h.open('page')
    h.page = at('page')
    await h.size(1200)
    await h.write('half a letter')
    const wide = await onScreen(h, 'wide')
    assert.equal(wide.panel.width, 380)
    assert.ok(wide.page.x + wide.page.width < wide.panel.x, 'beside the page')
    // window, sidebar, and what is left for both
    const wrong = []
    for (const [width, sidebar] of [[900, 260], [854, 260], [853, 260], [600, 260], [600, 400]]) {
      const label = `${width} with a sidebar of ${sidebar}`
      await h.t.dispatch('sidebar.setWidth', { width: sidebar })
      await h.size(width)
      const room = width - sidebar - 8
      try {
        const now = await onScreen(h, label)
        assert.ok(now.page.width >= Math.min(PAGE_MIN, room), `${label}: the page has ${now.page.width}`)
        assert.ok(now.panel.width >= Math.min(PANEL_MIN, room), `${label}: the panel has ${now.panel.width}`)
        const beside = room >= PAGE_MIN + 6 + PANEL_MIN
        assert.equal(now.page.x + now.page.width < now.panel.x, beside, `${label}: ${beside ? 'beside' : 'over'} the page`)
        assert.equal(await h.note(), 'half a letter', label)
      } catch (err) {
        wrong.push(err.message)
      }
    }
    assert.deepEqual(wrong, [], wrong.join('; '))
    await h.t.dispatch('sidebar.setWidth', { width: 260 })
    await h.size(1200)
    assert.deepEqual(await onScreen(h, 'wide again'), wide)
    assert.equal(await h.note(), 'half a letter')
    // the close button and the toolbar button close the panel that is on screen, and the page has the whole area again
    await h.size(600)
    await onScreen(h, 'narrow again')
    await h.shell("document.querySelector('[data-testid=side-panel-close]').click()")
    await until(async () => !(await h.win()).sidePanel, 'the panel closed')
    const { views } = await h.look()
    assert.deepEqual(views.find((v) => v.url === h.page).bounds, { x: 260, y: 40, width: 332, height: 752 })
    assert.equal(await h.click(), true)
    await onScreen(h, 'opened in a narrow window')
    assert.equal(await h.click(), true)
    await until(async () => !(await h.win()).sidePanel, 'the panel closed by the toolbar button')
  }))

await part('B2', 'the toolbar button does not close a panel that is not on screen', () =>
  withApp(async (h) => {
    await h.open('page')
    h.page = at('page')
    await h.size(1200)
    await h.write('half a letter')
    // a page in full screen has the area under the toolbar, whose buttons can be clicked
    await h.t.dispatch('settings.set', { addressBarInFullScreen: true })
    const film = (js) => h.ev(({ webContents }, [u, j]) => webContents.getAllWebContents().find((w) => w.getURL() === u).executeJavaScript(j, true), [h.page, js])
    await film("document.getElementById('film').requestFullscreen().then(() => true)")
    await until(async () => !(await h.win()).sidePanel, 'the page in full screen, without the panel')
    assert.equal(await h.click(), true)
    await sleep(500)
    await film('document.exitFullscreen().then(() => true)')
    await onScreen(h, 'after full screen')
    assert.equal(await h.note(), 'half a letter')
  }))

// ===================================================================================== C: the panes of a split
/** the share of the window's panes along the split, as they are on screen */
const shares = async (h) => {
  const w = await h.win()
  const key = w.dividers[0].layout === 'horizontal' ? 'width' : 'height'
  const total = w.paneRects.reduce((a, r) => a + r[key], 0)
  return w.paneRects.map((r) => r[key] / total)
}
/** a pane may be a pixel short of its share */
const atLeast = (all, min, label) => assert.ok(all.every((v) => v >= min - 0.002), `${label}: ${all.map((v) => (v * 100).toFixed(1) + '%').join(' ')}`)
/** drags a divider as far as it goes */
const drag = async (h, divider, pos) => h.t.dispatch('split.setRatios', { divider, pos, layout: (await h.t.state()).items.find((i) => i.kind === 'split').panes.layout })
const savedRatios = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).items.find((i) => i.kind === 'split').panes

await part('C1', 'each pane of a split keeps a tenth of it, however its dividers are dragged, also in what is saved', async () => {
  const dir = tmpDir('swyr-panel190-profile-')
  await withApp(async (h) => {
    await h.size(1200)
    await h.open('one')
    for (let i = 0; i < 3; i++) assert.ok(await h.t.dispatch('split.add'))
    await until(async () => (await h.win()).paneRects.length === 4, 'four panes')
    const wrong = []
    for (const [layout, back, on] of [['horizontal', 0, 5000], ['vertical', 0, 5000]]) {
      await h.t.dispatch('split.setLayout', { layout })
      await h.t.dispatch('split.setRatios', { ratios: [1, 1, 1, 1] })
      // one drag from four equal panes goes to a tenth of the whole, as before
      await drag(h, 0, back)
      const first = await shares(h)
      if (Math.abs(first[0] - 0.1) > 0.004) wrong.push(`${layout}: one drag: ${first}`)
      for (const [order, to] of [[[1, 0], back], [[1, 2], on]]) {
        for (let i = 0; i < 6; i++) for (const d of order) await drag(h, d, to)
        try {
          atLeast(await shares(h), 0.1, `${layout}, dragged to ${to}`)
        } catch (err) {
          wrong.push(err.message)
        }
      }
    }
    // left at the smallest first pane, for what is saved
    for (let i = 0; i < 6; i++) for (const d of [1, 0]) await drag(h, d, 0)
    // the other panes stay where they are while a divider moves
    const before = await shares(h)
    await drag(h, 2, 5000)
    const after = await shares(h)
    if (Math.abs(before[0] - after[0]) > 0.004 || Math.abs(before[1] - after[1]) > 0.004) wrong.push(`the last divider moved others: ${before} to ${after}`)
    assert.deepEqual(wrong, [], wrong.join('; '))
  }, { userData: dir })
  atLeast(savedRatios(dir).ratios, 0.1, 'saved')
})

await part('C2', 'a split saved with a narrower pane comes back with a tenth for it', async () => {
  const dir = tmpDir('swyr-panel190-profile-')
  await withApp(async (h) => {
    await h.open('one')
    for (let i = 0; i < 3; i++) assert.ok(await h.t.dispatch('split.add'))
    await until(async () => (await h.win()).paneRects.length === 4, 'four panes')
  }, { userData: dir })
  const file = path.join(dir, 'state.json')
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  state.items.find((i) => i.kind === 'split').panes.ratios = [0.012, 0.048, 0.19, 0.75]
  fs.writeFileSync(file, JSON.stringify(state))
  await withApp(async (h) => {
    await until(async () => (await h.win()).paneRects.length === 4, 'the split again')
    atLeast(await shares(h), 0.1, 'after the restart')
  }, { userData: dir })
})

// ===================================================================================== D: the find bar
await part('D1', 'the find bar is at the top right of the page, not over the side panel', () =>
  withApp(async (h) => {
    await h.open('page')
    h.page = at('page')
    const bar = async (label) => {
      assert.ok(await h.t.dispatch('find.open'), label)
      const v = await until(async () => (await h.look()).views.find((x) => x.url.startsWith('swyr://overlay')), `${label}: the find bar`)
      await h.t.dispatch('find.close')
      return v.bounds
    }
    await h.size(1200)
    const alone = await bar('no panel')
    assert.deepEqual(alone, { x: 1192 - 360 - 12, y: 50, width: 360, height: 52 }, 'without a panel')
    assert.equal(await h.click(), true)
    for (const [width, sidebar] of [[1200, 260], [854, 260], [600, 260], [600, 400]]) {
      const label = `${width} with a sidebar of ${sidebar}`
      await h.t.dispatch('sidebar.setWidth', { width: sidebar })
      await h.size(width)
      const { page, frame } = await onScreen(h, label)
      const b = await bar(label)
      assert.ok(b.x >= page.x && b.x + b.width <= page.x + page.width && b.y >= page.y, `${label}: the bar at ${JSON.stringify(b)} is in the page at ${JSON.stringify(page)}`)
      // beside the panel, or under the header with the close button
      assert.ok(b.x + b.width <= frame.x || b.y >= frame.y + 36, `${label}: the bar at ${JSON.stringify(b)} is off the panel's header at ${JSON.stringify(frame)}`)
    }
    // a split with its panes side by side: at the right of the last one
    await h.t.dispatch('sidebar.setWidth', { width: 260 })
    await h.size(1200)
    assert.ok(await h.t.dispatch('split.add'))
    await until(async () => (await h.win()).paneRects.length === 2 && (await h.win()).sidePanel, 'two panes beside the panel')
    const last = (await h.win()).paneRects[1]
    const b = await bar('split')
    assert.equal(b.x + b.width + 12, last.x + last.width)
  }))

server.close()
server.closeAllConnections?.()
console.log(failed.length ? `panel190: failed ${failed.join(', ')}` : 'panel190: passed')
process.exitCode = failed.length ? 1 : 0
