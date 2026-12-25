// npm run sweep: launches the built app hidden on a temp profile, walks the UI surfaces in light and dark at three
// window sizes, saves a screenshot of each to qa/out/shots/ and runs the detectors in detectors.mjs on it.
// Results: qa/out/sweep-results.json with the surfaces, the detector kinds, and one finding per defect (an id built
// from the surface, the kind and the element's signature, so the same defect on every row and in every variant is
// one finding that lists its variants). Exits 0 whenever the sweep ran, whatever it found.
// npm run sweep -- --selftest: plants one broken case and one healthy control per detector kind, and exits 0 only if
// every detector flags its broken case and no detector flags any healthy control.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { detectorSource, ensureBuilt, jsIn, KINDS, launch, outDir, sleep, tempProfile, waitForJs, writeJson } from './lib.mjs'
import { watchdog } from './watchdog.mjs'

watchdog('sweep', 15)

const SELFTEST = process.argv.includes('--selftest')
const shots = path.join(outDir, 'shots')
const page = (title, body = '') => `data:text/html,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}`)}`
const TEXT = '<p>' + 'the quick brown fox jumps over the lazy dog, gjpqy. '.repeat(40) + '</p>'

// local pages for the surfaces that need a real origin (reader view, permission prompt, loading)
const hung = new Set()
const server = http.createServer((req, res) => {
  const name = decodeURIComponent((req.url || '/').slice(1).split('?')[0]) || 'root'
  // a page that paints its head and then never finishes: the tab stays in its loading state
  if (name === 'hang') {
    hung.add(res)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.write(`<!doctype html><meta charset="utf-8"><title>Still loading gjpqy</title><h1>Still loading</h1>${' '.repeat(2048)}`)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  if (name === 'article') {
    const para = '<p>Readers notice typography first: the quick brown fox jumps over the lazy dog while jumpy quirky glyphs hang below the line. '.repeat(6) + '</p>'
    return res.end(`<!doctype html><title>A long read about typography</title><body><nav><a href="/">Home</a> <a href="/x">Other</a></nav><article><h1>A long read about typography</h1><p class="byline">By A. Writer</p>${para.repeat(12)}</article></body>`)
  }
  res.end(`<!doctype html><meta charset="utf-8"><title>Page ${name}</title><h1>Page ${name}</h1>${TEXT}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const P = (n) => `http://127.0.0.1:${server.address().port}/${n}`

ensureBuilt()
fs.mkdirSync(shots, { recursive: true })
const t = await launch({ userData: tempProfile('sweep'), log: process.env.SWYR_QA_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))

const scan = async (prefix, root, exclude) => {
  const r = await jsIn(t, prefix, detectorSource(root, exclude))
  return Array.isArray(r) ? r : []
}

// ----- selftest: per kind, a broken case that must be flagged with that kind and a control nothing may flag
const BTN = 'height:28px;padding:0 10px;border:0;border-radius:6px;background:#e8e8e8;color:#111;font:500 13px system-ui'
const PLANTS = {
  'clipped-text': {
    bad: '<span style="display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;line-height:1">google docs - Google Search</span>',
    good: '<span style="display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;line-height:18px">google docs - Google Search</span>'
  },
  overflow: {
    bad: '<div style="width:80px;white-space:nowrap">a label that is far wider than its box</div>',
    good: '<div style="width:80px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:18px">a label that is far wider than its box</div>'
  },
  'overflow-wrapped': {
    kind: 'overflow',
    bad: `<button style="${BTN};width:50px;height:28px">Make it yours</button>`,
    good: `<button style="${BTN};height:28px;white-space:nowrap">Make it yours</button>`
  },
  'low-contrast': {
    bad: '<p style="margin:0;color:#aaaaaa">light gray caption on white</p>',
    good: '<p style="margin:0;color:#3a3a3a">dark caption on white</p>'
  },
  offscreen: {
    bad: `<div style="position:fixed;top:300px;left:calc(100vw - 30px)"><button style="${BTN};width:90px">Cut off</button></div>`,
    good: `<div style="position:fixed;top:300px;left:20px"><button style="${BTN};width:90px">On screen</button></div>`
  },
  'offscreen-start': {
    kind: 'offscreen',
    bad: `<div style="display:flex;justify-content:center;gap:4px;width:120px;overflow-x:auto">${[1, 2, 3, 4, 5].map((n) => `<button style="${BTN};flex-shrink:0">Space ${n}</button>`).join('')}</div>`,
    good: `<div style="display:flex;justify-content:safe center;gap:4px;width:120px;overflow-x:auto">${[1, 2, 3, 4, 5].map((n) => `<button style="${BTN};flex-shrink:0">Space ${n}</button>`).join('')}</div>`
  },
  overlap: {
    bad: `<div style="display:flex"><button style="${BTN}">First</button><button style="${BTN};margin-left:-16px">Second</button></div>`,
    good: `<div style="display:flex;gap:8px"><button style="${BTN}">First</button><button style="${BTN}">Second</button></div>`
  },
  'tiny-target': {
    bad: `<button aria-label="Close" style="${BTN};width:12px;height:12px;padding:0">×</button>`,
    good: `<button aria-label="Close" style="${BTN};width:24px;height:24px;padding:0">×</button>`
  },
  'unlabelled-control': {
    bad: `<button style="${BTN};width:28px;padding:0"><svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 2l10 10" stroke="#111"/></svg></button>`,
    good: `<button aria-label="Delete" style="${BTN};width:28px;padding:0"><svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 2l10 10" stroke="#111"/></svg></button>`
  },
  misaligned: {
    bad: '<div style="display:flex;align-items:center;gap:6px;height:28px"><span style="line-height:18px">Label</span><span style="line-height:18px;margin-top:10px">Shifted</span></div>',
    good: '<div style="display:flex;align-items:center;gap:6px;height:28px"><span style="line-height:18px">Label</span><span style="line-height:18px">Level</span></div>'
  }
}

async function selftest() {
  await waitForJs(t, 'swyr://shell', `Boolean(document.querySelector('[data-section="today"]'))`, 'shell')
  const html = Object.entries(PLANTS)
    .map(([k, v], i) => ['bad', 'good'].map((w, j) => `<div id="qa-${w}-${k}" style="position:fixed;left:${20 + j * 300}px;top:${10 + i * 36}px;width:260px">${v[w]}</div>`).join(''))
    .join('')
  await jsIn(
    t,
    'swyr://shell',
    `(() => { const box = document.createElement('div'); box.id = 'qa-plant'; box.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#fff;color:#111;font:500 13px system-ui'; box.innerHTML = ${JSON.stringify(html)}; document.body.appendChild(box); return true })()`
  )
  const tested = []
  let ok = true
  const failed = new Set()
  for (const [key, plant] of Object.entries(PLANTS)) {
    const kind = plant.kind ?? key
    const bad = await scan('swyr://shell', `#qa-bad-${key}`)
    const good = await scan('swyr://shell', `#qa-good-${key}`)
    const caught = bad.some((f) => f.kind === kind)
    const clean = good.length === 0
    console.log(`${caught && clean ? 'ok  ' : 'FAIL'} ${key}: planted -> ${JSON.stringify(bad.map((f) => f.kind + ': ' + f.detail))}; control -> ${JSON.stringify(good.map((f) => f.kind + ': ' + f.detail))}`)
    if (!caught || !clean) {
      failed.add(kind)
      ok = false
    } else if (!tested.includes(kind)) tested.push(kind)
  }
  // a kind with any failing plant is not proven
  for (const k of failed) if (tested.includes(k)) tested.splice(tested.indexOf(k), 1)
  await jsIn(t, 'swyr://shell', `document.getElementById('qa-plant').remove()`)
  const missing = KINDS.filter((k) => !tested.includes(k))
  if (missing.length) ok = false
  writeJson('sweep-selftest.json', { detectors: KINDS, selftested: tested })
  console.log(ok ? 'SELFTEST PASS' : `SELFTEST FAIL (not proven: ${missing.join(', ')})`)
  return ok ? tested : null
}

async function setSize(width, height) {
  // main windows are BaseWindows (BrowserWindow.getAllWindows does not list them)
  const ids = (await t.state()).windows.map((x) => x.id)
  const got = await t.app.evaluate(({ BaseWindow }, [w, h, ids]) => {
    const out = []
    for (const win of BaseWindow.getAllWindows()) {
      if (win.isDestroyed() || !ids.includes(win.id)) continue
      win.setContentSize(w, h)
      out.push(win.getContentSize().join('x'))
    }
    return out
  }, [width, height, ids])
  if (!got.length || got.some((x) => x !== `${width}x${height}`)) throw new Error(`window size ${got.join(', ')} after asking for ${width}x${height}`)
  await sleep(500)
}

async function setTheme(appearance) {
  const s = await t.state()
  for (const sp of s.spaces) await t.dispatch('space.edit', { id: sp.id, theme: { appearance } })
  await t.dispatch('settings.set', { appearance }).catch(() => undefined)
  await sleep(400)
}

const byTitle = (s, title) => s.items.find((i) => i.title === title)

// ----- fixtures: tabs with short, long, non-Latin and emoji titles, a very long URL, pinned tabs, favorites,
// folders, a split; a second space with 40+ tabs in deep folders; an empty space
const TITLES = {
  docs: 'google docs - Google Search',
  long: 'Typography, glyphs and jumpy quirky descenders: a very long page title that cannot fit',
  short: 'Gym',
  pinned: 'Pinned page with gjpqy',
  folderTab: 'Inside a folder: paging through jpg galleries',
  fav1: 'Favorite one',
  fav2: 'Favorite two',
  split1: 'Left pane gjpq',
  split2: 'Right pane gjpq',
  cjk: '東京の天気予報 — 週間天気と雨雲レーダー',
  arabic: 'أخبار اليوم: الطقس في القاهرة',
  emoji: '🎉 Party plans 🍕🎈 with friends 👩‍👩‍👧‍👦',
  devanagari: 'हिन्दी समाचार: आज की ताज़ा ख़बरें'
}
const LONG_URL = P('a/very/long/path/' + 'segment-'.repeat(30) + 'end') + '?q=' + 'x'.repeat(300)

async function fixtures() {
  await t.waitFor((s) => s.windows?.length === 1, 'first window')
  for (const k of Object.keys(TITLES)) {
    await t.dispatch('tab.new', { url: page(TITLES[k], TEXT) })
    await t.waitFor((s) => byTitle(s, TITLES[k]), 'title of ' + k, 15000)
  }
  await t.dispatch('tab.new', { url: LONG_URL })
  const s = await t.state()
  const id = (k) => byTitle(s, TITLES[k]).id
  await t.dispatch('tab.pin', { itemId: id('pinned') })
  await t.dispatch('tab.favorite', { itemId: id('fav1') })
  await t.dispatch('tab.favorite', { itemId: id('fav2') })
  const folder = await t.dispatch('folder.new', { name: 'Reading list: typography, jpg galleries and quirky long names', section: 'pinned' })
  await t.dispatch('tab.move', { itemId: id('folderTab'), section: 'pinned', parentId: folder })
  await t.dispatch('folder.new', { name: 'Empty', section: 'pinned' })
  await t.dispatch('tab.activate', { id: id('split1') })
  await t.dispatch('split.add', { itemId: id('split2') }).catch(() => undefined)
  const home = s.windows[0].activeSpaceId ?? s.spaces[0].id

  // a space with a long sidebar: 3 levels of folders and 44 tabs
  const big = await t.dispatch('space.new', { name: 'Big list', icon: 'briefcase', activate: false })
  let parent = null
  const folders = []
  for (const name of ['Projects and a folder name long enough to need truncating', 'Level two', 'Level three: the deepest folder']) {
    parent = await t.dispatch('folder.new', { name, spaceId: big, parentId: parent })
    folders.push(parent)
  }
  for (let i = 1; i <= 44; i++) {
    const title = `Tab ${i}: ${['notes', 'jpg gallery', 'quarterly typography', 'long reading list entry with gjpqy'][i % 4]}`
    const tid = await t.dispatch('tab.new', { url: page(title), title, spaceId: big, background: true })
    if (i <= 9) await t.dispatch('tab.move', { itemId: tid, section: 'pinned', parentId: folders[i % 3] })
    if (i % 4 === 0) await sleep(150)
  }
  const empty = await t.dispatch('space.new', { name: 'Empty space', icon: 'leaf', activate: false })
  await t.dispatch('tab.activate', { id: id('docs') })
  await t.waitIdle().catch(() => undefined)
  return { id, home, big, empty }
}

const state = () => t.state()
async function openTab(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await sleep(300)
  return itemId
}
const closeTab = (itemId) => (itemId ? t.dispatch('tab.close', { id: itemId }).catch(() => undefined) : undefined)
const hash = (s) => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0').slice(0, 6)
}
const settingsPane = (pane) => async () => {
  await t.dispatch('settings.open')
  await waitForJs(t, 'swyr://settings', `Boolean(document.querySelector('[data-settings-pane]'))`, 'settings')
  await jsIn(t, 'swyr://settings', `(location.hash = '#${pane}', true)`)
  await waitForJs(t, 'swyr://settings', `document.querySelector('[data-settings-pane]')?.dataset.settingsPane === '${pane}'`, 'pane ' + pane)
}

// ----- surfaces: each one opens itself, names the renderer and root to scan, and closes again.
let fx
const scratch = {}
const SURFACES = [
  {
    name: 'sidebar tab list (pinned and today)',
    open: () => t.dispatch('tab.activate', { id: fx.id('docs') }),
    targets: [['swyr://shell', '[data-section="pinned"], [data-section="today"]']]
  },
  {
    name: 'sidebar favorites',
    open: () => t.dispatch('tab.activate', { id: fx.id('fav1') }),
    targets: [['swyr://shell', '[data-section="favorites"]']]
  },
  {
    name: 'sidebar folders',
    open: () => t.dispatch('tab.activate', { id: fx.id('folderTab') }),
    targets: [['swyr://shell', '[data-kind="folder"], [data-kind="liveFolder"]']]
  },
  {
    name: 'sidebar chrome (address field, space switcher, footer)',
    open: () => t.dispatch('tab.activate', { id: fx.id('long') }),
    // the lists have their own surfaces above
    targets: [['swyr://shell', null, '[data-section]']]
  },
  {
    name: 'sidebar with non-Latin and emoji titles',
    open: () => t.dispatch('tab.activate', { id: fx.id('emoji') }),
    targets: [['swyr://shell', '[data-section="today"]']]
  },
  {
    name: 'sidebar with a very long URL in the address field',
    async open() {
      const s = await state()
      const it = s.items.find((i) => i.url === LONG_URL || (i.url || '').includes('segment-segment'))
      if (it) await t.dispatch('tab.activate', { id: it.id })
    },
    targets: [['swyr://shell', null, '[data-section]']]
  },
  {
    name: 'sidebar with 40+ tabs and deep folders',
    async open() {
      await t.dispatch('space.switch', { id: fx.big })
      const s = await state()
      for (const f of s.items.filter((i) => i.spaceId === fx.big && i.kind === 'folder' && i.collapsed)) await t.dispatch('folder.toggle', { id: f.id })
    },
    close: () => t.dispatch('space.switch', { id: fx.home }),
    targets: [['swyr://shell', '[data-section="pinned"], [data-section="today"]']]
  },
  {
    name: 'empty space (no tabs)',
    open: () => t.dispatch('space.switch', { id: fx.empty }),
    close: () => t.dispatch('space.switch', { id: fx.home }),
    targets: [['swyr://shell', null]]
  },
  {
    name: 'space switcher with many spaces',
    async open() {
      scratch.spaces = []
      for (let i = 1; i <= 12; i++) scratch.spaces.push(await t.dispatch('space.new', { name: `Space number ${i}`, activate: false }))
      await sleep(300)
    },
    async close() {
      for (const sp of scratch.spaces ?? []) await t.dispatch('space.delete', { id: sp }).catch(() => undefined)
    },
    targets: [['swyr://shell', '[role="tablist"][aria-label="Spaces"]']]
  },
  {
    name: 'command bar with results',
    async open() {
      await t.dispatch('commandbar.open', { query: 'g' })
      await waitForJs(t, 'swyr://overlay', `document.querySelectorAll('[data-cmd-row]').length > 1`, 'command bar rows', 5000).catch(() => undefined)
    },
    close: () => t.dispatch('commandbar.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'command bar with no results',
    async open() {
      await t.dispatch('commandbar.open', { query: 'zzqqxxjjwvv no such thing' })
      await sleep(300)
    },
    close: () => t.dispatch('commandbar.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'find bar',
    async open() {
      await t.dispatch('tab.activate', { id: fx.id('long') })
      await t.dispatch('find.open', {})
      await t.dispatch('find.update', { query: 'quick' }).catch(() => undefined)
    },
    close: () => t.dispatch('find.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'find and replace bar',
    async open() {
      await t.dispatch('tab.activate', { id: fx.id('long') })
      await t.dispatch('find.open', { replace: true })
    },
    close: () => t.dispatch('find.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'split view',
    async open() {
      const s = await state()
      const split = s.items.find((i) => i.kind === 'split')
      if (split) await t.dispatch('tab.activate', { id: split.id })
    },
    targets: [['swyr://shell', '[data-split]']]
  },
  {
    name: 'settings page',
    open: settingsPane('general'),
    targets: [['swyr://settings', null]]
  },
  {
    name: 'settings profiles pane',
    open: settingsPane('profiles'),
    targets: [['swyr://settings', null]]
  },
  {
    name: 'settings link rules pane',
    open: settingsPane('linkrules'),
    targets: [['swyr://settings', null]]
  },
  {
    name: 'settings shortcuts pane',
    open: settingsPane('shortcuts'),
    targets: [['swyr://settings', null]]
  },
  {
    name: 'settings advanced pane (import)',
    open: settingsPane('advanced'),
    close: () => jsIn(t, 'swyr://settings', `(location.hash = '#general', true)`),
    targets: [['swyr://settings', null]]
  },
  {
    name: 'extensions page',
    open: () => t.dispatch('extensions.open'),
    targets: [['swyr://extensions', null]]
  },
  {
    name: 'library page',
    open: () => t.dispatch('library.open'),
    targets: [['swyr://library', null]]
  },
  {
    name: 'history page',
    open: () => t.dispatch('history.open'),
    targets: [['swyr://history', null]]
  },
  {
    name: 'history page, empty',
    async open() {
      scratch.history = ((await t.dispatch('history.query', {}).catch(() => null)) ?? []).map?.((h) => h.url) ?? []
      await t.dispatch('history.clear', {})
      await t.dispatch('history.open')
      await sleep(400)
    },
    targets: [['swyr://history', null]]
  },
  {
    name: 'archive page',
    open: () => t.dispatch('archive.open'),
    targets: [['swyr://archive', null]]
  },
  {
    name: 'new tab page',
    async open() {
      scratch.newtab = await t.dispatch('tab.new', {})
    },
    close: () => closeTab(scratch.newtab),
    targets: [['swyr://newtab', null]]
  },
  {
    name: 'onboarding',
    async open() {
      scratch.onboarding = await t.dispatch('onboarding.open')
      await waitForJs(t, 'swyr://onboarding', `document.body.innerText.trim().length > 20`, 'onboarding', 5000).catch(() => undefined)
    },
    close: () => closeTab(scratch.onboarding),
    targets: [['swyr://onboarding', null]]
  },
  {
    name: 'notes editor',
    async open() {
      if (!scratch.note) scratch.note = await t.dispatch('note.new', { title: 'Meeting notes with jumpy gjpqy descenders' })
      else await t.dispatch('tab.activate', { id: scratch.note })
      await waitForJs(t, 'swyr://note', `Boolean(document.querySelector('[contenteditable]'))`, 'note editor', 5000).catch(() => undefined)
    },
    targets: [['swyr://note', null]]
  },
  {
    name: 'canvas board',
    async open() {
      if (!scratch.canvas) scratch.canvas = await t.dispatch('canvas.new', { title: 'Board for the typography project' })
      else await t.dispatch('tab.activate', { id: scratch.canvas })
      await waitForJs(t, 'swyr://canvas', `Boolean(document.querySelector('.excalidraw, canvas'))`, 'canvas', 5000).catch(() => undefined)
      await sleep(600)
    },
    // the drawing library's own toolbar is third-party; swyr's chrome around it is what the sweep checks
    targets: [['swyr://canvas', null, '.excalidraw']]
  },
  {
    name: 'reader view',
    async open() {
      if (!scratch.article) {
        scratch.article = await openTab(P('article'))
        await t.waitFor((s) => byTitle(s, 'A long read about typography'), 'article title', 15000)
      } else await t.dispatch('tab.activate', { id: scratch.article })
      await t.waitIdle().catch(() => undefined)
      await t.dispatch('page.readerMode', { enabled: true })
      await sleep(600)
    },
    close: () => t.dispatch('page.readerMode', { enabled: false }).catch(() => undefined),
    targets: [[P('article'), null]]
  },
  {
    name: 'permission prompt',
    async open() {
      if (!scratch.perm) scratch.perm = await openTab(P('permission'))
      else await t.dispatch('tab.activate', { id: scratch.perm })
      await t.waitIdle().catch(() => undefined)
      await t.app.evaluate(() => globalThis.__swyr.evalInActiveTab?.(`navigator.geolocation.getCurrentPosition(() => {}, () => {}); true`)).catch(() => undefined)
      await waitForJs(t, 'swyr://overlay', `document.body.innerText.length > 10`, 'permission prompt', 5000).catch(() => undefined)
    },
    async close() {
      await t.dispatch('permission.respond', { allow: false, remember: false }).catch(() => undefined)
      await t.dispatch('overlay.close').catch(() => undefined)
    },
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'error page',
    async open() {
      if (!scratch.error) scratch.error = await openTab('http://127.0.0.1:1/unreachable')
      else await t.dispatch('tab.activate', { id: scratch.error })
      await waitForJs(t, 'swyr://error', `document.body.innerText.trim().length > 10`, 'error page', 5000).catch(() => undefined)
    },
    targets: [['swyr://error', null]]
  },
  {
    name: 'loading tab in the sidebar',
    async open() {
      if (!scratch.loading) scratch.loading = await openTab(P('hang'))
      else await t.dispatch('tab.activate', { id: scratch.loading })
    },
    targets: [['swyr://shell', '[data-section="today"]']]
  },
  {
    name: 'downloads panel, empty',
    open: () => t.dispatch('downloads.open', { show: true }),
    close: () => t.dispatch('downloads.open', { show: false }),
    targets: [['swyr://shell', null, '[data-section]']]
  },
  {
    name: 'site settings popup',
    async open() {
      await t.dispatch('tab.activate', { id: scratch.article ?? fx.id('long') })
      await t.dispatch('siteSettings.open', {})
    },
    close: () => t.dispatch('overlay.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'style panel',
    async open() {
      await t.dispatch('tab.activate', { id: scratch.article ?? fx.id('long') })
      await t.dispatch('style.panel', { show: true })
    },
    close: () => t.dispatch('overlay.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'space editor popup',
    open: () => t.dispatch('space.edit', {}),
    close: () => t.dispatch('overlay.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'rename dialog',
    open: () => t.dispatch('dialog.open', { dialog: 'rename', itemId: fx.id('long') }),
    close: () => t.dispatch('overlay.close'),
    targets: [['swyr://overlay', null]]
  },
  {
    name: 'confirm dialog',
    async open() {
      const s = await state()
      await t.dispatch('dialog.open', { dialog: 'confirmClearArchive', count: 3, spaceId: s.spaces[0].id })
    },
    close: () => t.dispatch('overlay.close'),
    targets: [['swyr://overlay', null]]
  }
]

async function sweep(selftested) {
  fx = await fixtures()
  const byId = new Map()
  const surfaces = []
  const errors = []
  const sizes = [
    [1280, 800],
    [960, 640],
    [800, 600]
  ]
  for (const appearance of ['light', 'dark']) {
    await setTheme(appearance)
    for (const [w, h] of sizes) {
      await setSize(w, h)
      for (const sf of SURFACES) {
        if (!surfaces.includes(sf.name)) surfaces.push(sf.name)
        const slug = sf.name.replace(/\(.*?\)/g, '').trim().replace(/[^a-z0-9]+/gi, '-').toLowerCase()
        const variant = `${appearance} ${w}x${h}`
        const shot = path.join(shots, `${slug}-${appearance}-${w}x${h}.png`)
        try {
          await sf.open()
          await sleep(700)
          const ok = await t.capture(shot)
          if (!ok) throw new Error('capture failed')
          for (const [prefix, root, exclude] of sf.targets) {
            const found = await scan(prefix, root, exclude)
            for (const f of found) {
              const fid = `${slug}-${f.kind}-${hash(f.sig)}`
              const prev = byId.get(fid)
              if (prev) {
                if (!prev.variants.includes(variant)) prev.variants.push(variant)
                prev.count++
                continue
              }
              byId.set(fid, {
                id: fid,
                surface: sf.name,
                kind: f.kind,
                detail: `${f.detail}; ${f.selector}${f.text ? ` "${f.text}"` : ''}; first seen ${variant}`,
                variants: [variant],
                count: 1,
                screenshot: path.relative(outDir, shot)
              })
            }
          }
        } catch (err) {
          errors.push(`${sf.name} ${variant}: ${String(err?.message ?? err).slice(0, 200)}`)
        } finally {
          if (sf.close) await sf.close().catch(() => undefined)
          await sleep(150)
        }
      }
    }
  }
  const findings = [...byId.values()]
  const file = writeJson('sweep-results.json', { surfaces, detectors: KINDS, selftested, sizes: sizes.map(([w, h]) => `${w}x${h}`), findings, errors })
  const counts = {}
  for (const f of findings) counts[`${f.kind} | ${f.surface}`] = (counts[`${f.kind} | ${f.surface}`] ?? 0) + 1
  for (const [k, n] of Object.entries(counts)) console.log(`${n}\t${k}`)
  for (const e of errors) console.log('surface error:', e)
  console.log(`sweep: ${surfaces.length} surfaces, ${KINDS.length} detectors, ${findings.length} findings -> ${file}`)
}

let code = 0
try {
  const tested = await selftest()
  if (SELFTEST) code = tested ? 0 : 1
  else await sweep(tested ?? [])
} catch (err) {
  console.error('sweep failed:', err)
  code = 2
} finally {
  await t.close()
  for (const res of hung) res.destroy()
  server.close()
}
process.exit(code)
