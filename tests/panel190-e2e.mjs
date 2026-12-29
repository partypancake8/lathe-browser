// The side panel of an extension beside the page, the panes of a split and the find bar. Hidden launches with a temporary
// profile, a local server and an extension made here, whose toolbar button opens its side panel (a panel of the tab's own
// on pages named own*).
//   A1  a tab whose own side panel is open is not unloaded for being out of sight, and what was typed in the panel stays;
//       a tab without one is unloaded meanwhile, and so is that tab once its panel was closed
//   A2  the same for the unload under memory pressure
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

server.close()
server.closeAllConnections?.()
console.log(failed.length ? `panel190: failed ${failed.join(', ')}` : 'panel190: passed')
process.exitCode = failed.length ? 1 : 0
