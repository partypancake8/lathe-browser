// Pure-function checks (Node strips TypeScript types natively).
import assert from 'node:assert/strict'
import { computeLayout, normalizeRatios, splitRect, clampSidebar, clampSidePanel, TOOLBAR, SIDE_PANEL_HEADER, SIDE_PANEL_MIN } from '../src/main/layout/Layout.ts'
import { matchesPattern, globMatch, mayDebugUrl, debuggerCommandRefusal, sidePanelUrl, isGroupColor, safeDownloadHeaders, DEBUGGER_ALLOW_LIST, iconRequestHost, isInternalHost, isInternalAddress } from '../src/main/extensions/api/patterns.ts'
import { resolveInput, resolveWithSettings, looksLikeUrl, displayUrl, cleanSuggestTemplate, cleanSearchTemplate } from '../src/shared/url.ts'
import { isDangerousDownload, isDocumentPage, isNoteMailLink, webContentMayNavigate, webContentMayOpen } from '../src/main/security/urlPolicy.ts'
import { acceleratorLabel, resolveBindings, DEFAULT_BINDINGS, bindingAction, normalizeAccelerator, pageFirstFor, isReservedAccelerator, isFieldKey } from '../src/shared/commands.ts'
import { Layout, findShortcut, parseAccelerator } from '../src/main/shortcuts/keys.ts'
import { sectionOrder, strongTabMatch, suggestionRows, suggestEndpoint, parseSuggestions, queryTokens } from '../src/shared/commandbarRank.ts'
import { sidebarOrder, sameUrl, awayFromPinned, isWithin, depthOf, descendantsOf, windowSpaces, rowLabel, isSection, onlySpace, repairSections, settleSpaces } from '../src/shared/ops.ts'

import { favoritesRows, favoritesPerRow } from '../src/shared/favoritesLayout.ts'
import { addressParts, elideAddress, siteEnds } from '../src/shared/address.ts'
import { scopedScriptlet, frameStyleScript } from '../src/main/adblock/scriptlets.ts'
import { newRules } from '../src/main/adblock/newRules.ts'
import { hostMatches as styleHostMatches } from '../src/main/styles/match.ts'
import { limitTestSwitches } from '../src/main/test/testSwitches.ts'
import * as linkRules from '../src/main/linkrules/LinkRules.ts'
import * as importer from '../src/shared/importer.ts'
import { copyFault, ensureCopy } from './electron-copy.mjs'
import vm from 'node:vm'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

test('test switches: a packaged app drops them, and has test mode only on an empty data folder', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-unit-switches-')))
  const own = { HOME: '/h', PATH: '/bin', SWYR_NATIVE_DEBUG: '1', SWYR_SCREEN_PICKER: 'swyr' }
  const packagedTest = { SWYR_TEST: '1', SWYR_TEST_STDIO: '1', SWYR_NATIVE_HOST_DIRS: '/n' }
  const rest = { SWYR_TEST_FAVICON_DNS: '{}', SWYR_UPDATE_FEED: 'http://127.0.0.1/', SWYR_SITECHECK: '/x', SWYR_DEBUG: '1', SWYR_NOT_WRITTEN_YET: '1', ELECTRON_RENDERER_URL: 'http://127.0.0.1/' }
  const after = (env, packaged) => {
    const e = { ...env }
    limitTestSwitches(e, packaged)
    return e
  }
  try {
    const all = { ...own, ...packagedTest, ...rest, SWYR_USER_DATA: dir }
    assert.deepEqual(after(all, false), all, 'a development run keeps every switch')
    assert.deepEqual(after(all, true), { ...own, ...packagedTest, SWYR_USER_DATA: dir }, 'the packaged tests')
    assert.deepEqual(after({ ...all, SWYR_TEST: '0' }, true), own, 'no test mode asked for')
    fs.writeFileSync(path.join(dir, 'state.json'), '{}')
    for (const SWYR_USER_DATA of [undefined, '', dir, path.join(dir, 'none'), path.join(dir, 'state.json')]) {
      assert.deepEqual(after({ ...all, SWYR_USER_DATA }, true), own, String(SWYR_USER_DATA))
    }
  } finally {
    fs.rmSync(path.join(dir, 'state.json'), { force: true })
    fs.rmdirSync(dir)
  }
})

if (process.platform === 'darwin') test('test copy of Electron: one with a part missing is found and made again, and it throws when that fails', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-unit-copy-')))
  const src = path.join(root, 'src/Electron.app')
  const dir = path.join(root, 'cache/1')
  const at = (p) => path.join(dir, 'Electron.app/Contents', p)
  try {
    fs.mkdirSync(path.join(src, 'Contents/MacOS'), { recursive: true })
    fs.mkdirSync(path.join(src, 'Contents/Frameworks/A.framework/Versions/A'), { recursive: true })
    fs.writeFileSync(path.join(src, 'Contents/MacOS/Electron'), 'program')
    fs.writeFileSync(path.join(src, 'Contents/Frameworks/A.framework/Versions/A/A'), 'library')
    fs.symlinkSync('Versions/A/A', path.join(src, 'Contents/Frameworks/A.framework/A'))
    const plist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Electron</string></dict></plist>'
    fs.writeFileSync(path.join(src, 'Contents/Info.plist'), plist)
    ensureCopy(src, dir)
    assert.equal(copyFault(src, dir), null)
    const made = fs.statSync(dir).ino
    ensureCopy(src, dir)
    assert.equal(fs.statSync(dir).ino, made, 'a whole copy is used again')
    const damage = {
      'no program': () => fs.unlinkSync(at('MacOS/Electron')),
      'no Info.plist': () => fs.unlinkSync(at('Info.plist')),
      'an Info.plist that asks for a Dock icon': () => fs.writeFileSync(at('Info.plist'), plist),
      'an Info.plist cut short': () => fs.writeFileSync(at('Info.plist'), plist.slice(0, 60)),
      'no library': () => fs.unlinkSync(at('Frameworks/A.framework/Versions/A/A')),
      'a library cut short': () => fs.writeFileSync(at('Frameworks/A.framework/Versions/A/A'), 'lib'),
      'no link': () => fs.unlinkSync(at('Frameworks/A.framework/A')),
      'no mark that it was finished': () => fs.unlinkSync(path.join(dir, 'ready'))
    }
    for (const [what, damageIt] of Object.entries(damage)) {
      damageIt()
      assert.notEqual(copyFault(src, dir), null, what)
      ensureCopy(src, dir)
      assert.equal(copyFault(src, dir), null, what + ': made again')
      assert.deepEqual(fs.readdirSync(path.join(root, 'cache')), ['1'], what + ': nothing else left')
    }
    // a source whose Info.plist cannot be changed gives no whole copy
    fs.writeFileSync(path.join(src, 'Contents/Info.plist'), 'not a list')
    fs.unlinkSync(at('Info.plist'))
    assert.throws(() => ensureCopy(src, dir))
    assert.notEqual(copyFault(src, dir), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('test switches: the data folder that is checked is the one swyr opens, links and .. included', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-unit-links-')))
  const at = (...p) => path.join(dir, ...p)
  // home/data is in use; elsewhere/data is empty; home/link leads to elsewhere/sub
  const folders = ['home', 'home/data', 'elsewhere', 'elsewhere/data', 'elsewhere/sub'].map((p) => at(p))
  const after = (SWYR_USER_DATA) => {
    const e = { SWYR_TEST: '1', SWYR_TEST_STDIO: '1', SWYR_USER_DATA }
    limitTestSwitches(e, true)
    return e
  }
  try {
    for (const f of folders) fs.mkdirSync(f)
    fs.writeFileSync(at('home/data/state.json'), '{}')
    fs.symlinkSync(at('elsewhere/sub'), at('home/link'))
    fs.symlinkSync(at('home/data'), at('used'))
    const tricky = at('home/link') + '/../data'
    assert.deepEqual(fs.readdirSync(tricky), [], 'the system follows the link first')
    assert.equal(path.resolve(tricky), at('home/data'))
    assert.deepEqual(after(tricky), {}, 'a link followed by ..')
    assert.deepEqual(after(at('used')), {}, 'a link to a folder in use')
    assert.deepEqual(after(at('home/link')), { SWYR_TEST: '1', SWYR_TEST_STDIO: '1', SWYR_USER_DATA: at('elsewhere/sub') }, 'a link to an empty folder')
  } finally {
    for (const f of ['home/data/state.json', 'home/link', 'used']) fs.rmSync(at(f), { force: true })
    for (const f of folders.reverse()) fs.rmdirSync(f)
    fs.rmdirSync(dir)
  }
})

test('ops: a private space is listed only in its own window', () => {
  const sp = (id, order, incognito) => ({ id, name: id, icon: 'home', profileId: 'p', order, theme: { colors: ['#fff'], angle: 0, noise: 0, appearance: 'light' }, ...(incognito ? { incognito: true } : {}) })
  const st = { settings: { spacesEnabled: true }, spaces: [sp('a', 0), sp('priv', 1, true), sp('b', 2)] }
  assert.deepEqual(windowSpaces(st, 'a').map((x) => x.id), ['a', 'b'])
  assert.deepEqual(windowSpaces(st, null).map((x) => x.id), ['a', 'b'])
  assert.deepEqual(windowSpaces(st, 'priv').map((x) => x.id), ['priv'])
})

test('ops: spaces are off only with one profile and one space in use', () => {
  const sp = (id, order, incognito) => ({ id, order, ...(incognito ? { incognito } : {}) })
  const make = (more = {}) => ({
    settings: {},
    profiles: [{ id: 'p' }, { id: 'priv', incognito: true }],
    spaces: [sp('a', 0), sp('b', 1), sp('priv', 2, true)],
    items: [{ spaceId: 'b' }, { spaceId: 'priv' }, { spaceId: null }, { spaceId: 'a', blankWindow: 3 }],
    archive: [{ item: { spaceId: 'b' } }, { item: { spaceId: 'priv' } }, { item: { spaceId: 'gone' } }],
    ...more
  })
  const on = (st) => (settleSpaces(st), st.settings.spacesEnabled === true)
  const st = make()
  assert.deepEqual(windowSpaces(st, 'b').map((x) => x.id), ['b'])
  assert.deepEqual(windowSpaces(st, 'priv').map((x) => x.id), ['priv'])
  assert.equal(onlySpace(st, 'a').id, 'b')
  assert.equal(onlySpace(make({ items: [] }), 'a').id, 'b')
  assert.equal(onlySpace(make({ items: [], archive: [] }), 'b').id, 'b')
  assert.equal(onlySpace(make({ items: [], archive: [] }), 'priv').id, 'a')
  assert.equal(on(st), false)
  assert.equal(on(make({ items: [{ spaceId: 'a' }, { spaceId: 'b' }] })), true)
  assert.equal(on(make({ archive: [{ item: { spaceId: 'a' } }] })), true)
  assert.equal(on(make({ profiles: [{ id: 'p' }, { id: 'q' }] })), true)
  st.items.push({ spaceId: 'a' })
  assert.equal(on(st), true)
  assert.deepEqual(windowSpaces(st, 'b').map((x) => x.id), ['a', 'b'])
})

test('commands: a key of spaces given to another command stays with it when spaces return', () => {
  const list = resolveBindings({ 'tab.next': 'Ctrl+2' })
  assert.deepEqual(list.filter((b) => b.accelerator === 'Ctrl+2').map((b) => b.id), ['tab.next'])
  assert.equal(list.find((b) => b.id === 'space.switch:2').accelerator, '')
  assert.equal(list.find((b) => b.id === 'space.switch:3').accelerator, 'Ctrl+3')
})

test('ops: an item with a section no list shows goes back to its default section, at the end of that list', () => {
  assert.ok(isSection('today') && isSection('pinned') && isSection('favorites'))
  assert.ok(!isSection('x') && !isSection(undefined) && !isSection(''))
  const it = (id, kind, section, extra = {}) => ({ id, kind, section, spaceId: 's', profileId: 'p', parentId: null, order: 0, url: 'https://a.test/', pinnedUrl: 'https://a.test/', ...extra })
  const st = {
    items: [
      it('t1', 'tab', 'today', { order: 0, pinnedUrl: null }),
      it('t2', 'tab', 'today', { order: 1, pinnedUrl: null }),
      it('bad', 'tab', 'nowhere'),
      it('f', 'folder', 'pinned'),
      it('badFolder', 'folder', 'x'),
      it('badKid', 'tab', 'y', { parentId: 'f', order: 3 })
    ]
  }
  assert.deepEqual(repairSections(st).sort(), ['bad', 'badFolder', 'badKid'])
  const by = (id) => st.items.find((i) => i.id === id)
  assert.equal(by('bad').section, 'today')
  assert.equal(by('bad').order, 2, 'at the end of Today')
  assert.equal(by('bad').pinnedUrl, null)
  assert.equal(by('badFolder').section, 'pinned', 'a folder is never in Today')
  assert.equal(by('badKid').section, 'pinned', 'a child takes its parent section')
  assert.equal(by('badKid').parentId, 'f')
  assert.deepEqual(repairSections(st), [], 'nothing left to repair')
})

test('row labels: app name for inbox titles, site suffix dropped, local address below', () => {
  const it = (title, url, extra = {}) => ({ id: 'x', kind: 'tab', section: 'pinned', title, url, customTitle: null, pinnedUrl: url, ...extra })
  assert.deepEqual(rowLabel(it('Inbox (8,942) - someone@example.com - Gmail', 'https://mail.google.com/mail/u/0/#inbox')), { name: 'Gmail', sub: 'mail.google.com' })
  assert.deepEqual(rowLabel(it('Inbox (12) - a@b.edu - School Mail', 'https://mail.google.com/mail/u/1/')), { name: 'School Mail', sub: 'mail.google.com' })
  assert.deepEqual(rowLabel(it('Find your workspace | Slack', 'https://app.slack.com/client')), { name: 'Find your workspace', sub: null })
  assert.deepEqual(rowLabel(it('paper boat - Google Search', 'https://www.google.com/search?q=paper+boat')), { name: 'paper boat', sub: null })
  assert.deepEqual(rowLabel(it('Build log · notes', 'http://127.0.0.1:4329/')), { name: 'Build log · notes', sub: '127.0.0.1:4329' })
  assert.deepEqual(rowLabel(it('Dev', 'http://localhost:3000/')), { name: 'Dev', sub: 'localhost:3000' })
  assert.deepEqual(rowLabel(it('Docs - Project', 'https://docs.example.com/')), { name: 'Docs - Project', sub: null })
  assert.deepEqual(rowLabel(it('Google Search', 'https://www.google.com/')), { name: 'Google Search', sub: null })
  assert.deepEqual(rowLabel(it('Inbox (3) - me@x.com - Gmail', 'https://mail.google.com/', { customTitle: 'Mail' })), { name: 'Mail', sub: null })
})

test('favorites: balanced rows that adapt to the width', () => {
  const normal = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => favoritesRows(c, 236))
  assert.deepEqual(normal.slice(0, 8), [[1], [2], [3], [2, 2], [3, 2], [3, 3], [4, 3], [4, 4]])
  assert.deepEqual(normal.slice(8), [[3, 3, 3], [4, 3, 3], [4, 4, 3], [4, 4, 4]])
  assert.deepEqual(favoritesRows(6, 376), [6])
  assert.deepEqual(favoritesRows(8, 376), [4, 4])
  assert.deepEqual(favoritesRows(12, 376), [6, 6])
  assert.deepEqual(favoritesRows(9, 376), [5, 4])
  assert.deepEqual(favoritesRows(6, 176), [3, 3])
  assert.deepEqual(favoritesRows(7, 176), [3, 2, 2])
  assert.deepEqual(favoritesRows(0, 236), [])
  for (const w of [176, 236, 376]) for (let c = 1; c <= 12; c++) {
    const r = favoritesRows(c, w)
    assert.equal(r.reduce((a, b) => a + b, 0), c)
    assert.ok(Math.max(...r) - Math.min(...r) <= 1 && Math.max(...r) <= favoritesPerRow(w))
  }
})

test('layout: sidebar visible, one pane', () => {
  const L = computeLayout({ width: 1280, height: 800, sidebarVisible: true, sidebarWidth: 260, panes: 1, overlay: 'none' })
  assert.deepEqual(L.shell, { x: 0, y: 0, width: 1280, height: 800 })
  assert.deepEqual(L.content, { x: 260, y: 40, width: 1012, height: 752 })
  assert.deepEqual(L.panes, [L.content])
  assert.equal(L.overlay, null)
})

test('layout: the page sits under the toolbar, with or without the sidebar', () => {
  assert.equal(TOOLBAR, 40)
  for (const sidebarVisible of [true, false]) {
    const L = computeLayout({ width: 1000, height: 600, sidebarVisible, sidebarWidth: 260, panes: 2, overlay: 'none' })
    assert.equal(L.content.y, TOOLBAR, 'content starts below the toolbar')
    assert.equal(L.content.y + L.content.height, 600 - 8, 'bottom inset unchanged')
    for (const p of L.panes) assert.ok(p.y >= TOOLBAR, 'no pane under the toolbar')
  }
})

test('layout: sidebar hidden uses the 8 px inset', () => {
  const L = computeLayout({ width: 1000, height: 600, sidebarVisible: false, sidebarWidth: 260, panes: 1, overlay: 'full' })
  assert.deepEqual(L.content, { x: 8, y: 40, width: 984, height: 552 })
  assert.deepEqual(L.overlay, L.shell)
})

test('layout: a page in full screen fills the window, or all of it under the toolbar', () => {
  for (const sidebarVisible of [true, false]) {
    const base = { width: 1000, height: 600, sidebarVisible, sidebarWidth: 260, panes: 1, overlay: 'none', sidePanel: 380 }
    const all = computeLayout({ ...base, pageFull: 'window' })
    assert.deepEqual(all.panes, [{ x: 0, y: 0, width: 1000, height: 600 }])
    assert.equal(all.sidePanel, null)
    const under = computeLayout({ ...base, pageFull: 'underToolbar' })
    assert.deepEqual(under.panes, [{ x: 0, y: TOOLBAR, width: 1000, height: 600 - TOOLBAR }])
    assert.equal(under.sidePanel, null)
  }
})

test('layout: 2 to 4 panes tile the content area without overlap', () => {
  for (const layout of ['horizontal', 'vertical']) {
    for (let k = 2; k <= 4; k++) {
      const area = { x: 260, y: 8, width: 1012, height: 784 }
      const rects = splitRect(area, k, { layout, ratios: [] })
      assert.equal(rects.length, k)
      const key = layout === 'horizontal' ? ['x', 'width'] : ['y', 'height']
      const end = rects[k - 1][key[0]] + rects[k - 1][key[1]]
      assert.equal(end, area[key[0]] + area[key[1]])
      for (let i = 1; i < k; i++) assert.ok(rects[i][key[0]] >= rects[i - 1][key[0]] + rects[i - 1][key[1]])
    }
  }
})

test('layout: ratios clamp to 20..80 % for two panes', () => {
  const r = normalizeRatios(2, [0.95, 0.05])
  assert.ok(r[1] >= 0.17 && r[0] <= 0.83)
  assert.equal(clampSidebar(50), 200)
  assert.equal(clampSidebar(900), 400)
})

test('layout: find and sidebar overlays', () => {
  const find = computeLayout({ width: 1200, height: 800, sidebarVisible: true, sidebarWidth: 260, panes: 1, overlay: 'find' }).overlay
  assert.ok(find && find.x + find.width <= 1200 - 8 && find.height === 52)
  const side = computeLayout({ width: 1200, height: 800, sidebarVisible: false, sidebarWidth: 300, panes: 1, overlay: 'sidebar' }).overlay
  assert.deepEqual(side, { x: 0, y: 0, width: 308, height: 800 })
})

test('url resolution', () => {
  assert.equal(resolveInput('example.com'), 'https://example.com')
  assert.equal(resolveInput('localhost:3000'), 'http://localhost:3000')
  assert.equal(resolveInput('https://a.b/c'), 'https://a.b/c')
  assert.match(resolveInput('how tall is a giraffe'), /^https:\/\/www\.google\.com\/search\?q=how%20tall/)
  assert.equal(looksLikeUrl('hello world'), false)
  assert.equal(displayUrl('https://example.com/'), 'example.com')
  const s = { searchEngine: 'https://duckduckgo.com/?q=%s', siteSearch: [{ keyword: 'yt', name: 'YouTube', urlTemplate: 'https://www.youtube.com/results?search_query=%s' }] }
  assert.equal(resolveWithSettings('yt cats', s).url, 'https://www.youtube.com/results?search_query=cats')
  assert.equal(resolveWithSettings('cats', s).url, 'https://duckduckgo.com/?q=cats')
})

test('shortcuts: defaults, overrides, labels', () => {
  const ids = new Set(DEFAULT_BINDINGS.map((b) => b.id))
  assert.equal(ids.size, DEFAULT_BINDINGS.length)
  const accel = (id) => DEFAULT_BINDINGS.find((b) => b.id === id).accelerator
  assert.equal(accel('tab.new'), 'Cmd+T')
  // round 3c: Cmd+T is listed as tab.new and opens the command bar in new tab mode
  assert.deepEqual(bindingAction(DEFAULT_BINDINGS.find((b) => b.id === 'tab.new')), { command: 'commandbar.open', payload: { mode: 'new' } })
  // no two bindings of one scope share a key unless they run the same action
  const seen = new Map()
  for (const b of DEFAULT_BINDINGS) {
    const key = (b.scope ?? 'main') + ' ' + normalizeAccelerator(b.accelerator)
    const action = JSON.stringify(bindingAction(b))
    if (seen.has(key)) assert.equal(seen.get(key), action, 'shortcut conflict on ' + key)
    seen.set(key, action)
  }
  assert.equal(normalizeAccelerator('Shift+Command+t'), 'shift+cmd+t')
  assert.equal(normalizeAccelerator('Cmd+Plus'), normalizeAccelerator('Cmd+='))
  assert.equal(accel('commandbar.current'), 'Cmd+L')
  assert.equal(accel('tab.togglePin'), 'Cmd+D')
  assert.equal(accel('sidebar.toggle'), 'Cmd+S')
  assert.equal(accel('tab.archiveAllToday'), 'Cmd+Shift+K')
  assert.equal(accel('space.switch:3'), 'Ctrl+3')
  assert.equal(accel('tab.goTo:9'), 'Cmd+9')
  assert.equal(acceleratorLabel('Cmd+Shift+T'), '⇧⌘T')
  assert.equal(acceleratorLabel('Cmd+Alt+Down'), '⌥⌘↓')
  assert.equal(resolveBindings({ 'tab.close': 'Cmd+Shift+X' }).find((b) => b.id === 'tab.close').accelerator, 'Cmd+Shift+X')
  // Opt+1..9 jump to the Nth favorite, separate from Cmd+1..9
  assert.equal(accel('favorite.goTo.1'), 'Alt+1')
  assert.deepEqual(bindingAction(DEFAULT_BINDINGS.find((b) => b.id === 'favorite.goTo.9')), { command: 'favorite.goTo', payload: { index: 8 } })
})

test('shortcuts: resolveBindings applies an override by binding id', () => {
  const resolved = resolveBindings({ 'commandbar.current': 'Cmd+Shift+O' })
  assert.equal(resolved.length, DEFAULT_BINDINGS.length)
  const row = resolved.find((b) => b.id === 'commandbar.current')
  assert.equal(row.accelerator, 'Cmd+Shift+O')
  // the action and the rest of the table stay as they were
  assert.deepEqual(bindingAction(row), { command: 'commandbar.open', payload: { mode: 'current' } })
  assert.equal(resolved.find((b) => b.id === 'tab.new').accelerator, 'Cmd+T')
  assert.ok(!resolved.some((b) => normalizeAccelerator(b.accelerator) === 'cmd+l'), 'Cmd+L is free after the rebind')
  // empty and unknown overrides are ignored
  assert.deepEqual(resolveBindings({ 'commandbar.current': '', nope: 'Cmd+Q' }), DEFAULT_BINDINGS)
  assert.deepEqual(resolveBindings(undefined), DEFAULT_BINDINGS)
})

test('shortcuts: Cmd+K edits the current URL through the same action as Cmd+L', () => {
  const k = DEFAULT_BINDINGS.find((b) => b.id === 'commandbar.editUrl')
  const l = DEFAULT_BINDINGS.find((b) => b.id === 'commandbar.current')
  assert.equal(k.accelerator, 'Cmd+K')
  assert.equal(l.accelerator, 'Cmd+L')
  assert.deepEqual(bindingAction(k), { command: 'commandbar.open', payload: { mode: 'current' } })
  assert.deepEqual(bindingAction(k), bindingAction(l))
  assert.equal(DEFAULT_BINDINGS.filter((b) => normalizeAccelerator(b.accelerator) === 'cmd+k').length, 1, 'nothing else on Cmd+K')
})

test('ops: sidebar order is favorites, pinned, today', () => {
  const space = { id: 's1', profileId: 'p1' }
  const it = (id, section, order, extra = {}) => ({ id, section, order, kind: 'tab', spaceId: section === 'favorites' ? null : 's1', profileId: 'p1', parentId: null, ...extra })
  const state = { items: [it('t2', 'today', 1), it('p1', 'pinned', 0), it('f1', 'favorites', 0), it('t1', 'today', 0), it('x', 'today', 0, { spaceId: 's2' })] }
  assert.deepEqual(sidebarOrder(state, space, undefined).map((i) => i.id), ['f1', 'p1', 't1', 't2'])
  // two windows: each its own Today tabs, the same favorites and pinned items
  for (const i of state.items) if (i.section === 'today') i.windowKey = i.id === 't2' ? 'w2' : 'w1'
  assert.deepEqual(sidebarOrder(state, space, 'w1').map((i) => i.id), ['f1', 'p1', 't1'])
  assert.deepEqual(sidebarOrder(state, space, 'w2').map((i) => i.id), ['f1', 'p1', 't2'])
})

test('ops: pinned url, nesting helpers', () => {
  assert.ok(sameUrl('https://example.com/', 'https://example.com'))
  assert.ok(!sameUrl('https://example.com/other', 'https://example.com/'))
  const tab = { kind: 'tab', section: 'pinned', url: 'https://a.b/x', pinnedUrl: 'https://a.b/' }
  assert.ok(awayFromPinned(tab))
  assert.ok(!awayFromPinned({ ...tab, section: 'today' }))
  const f = (id, parentId, kind = 'folder') => ({ id, parentId, kind, order: 0 })
  const state = { items: [f('r', null), f('i', 'r'), f('t', 'i', 'tab')] }
  assert.ok(isWithin(state, 't', 'r'))
  assert.ok(!isWithin(state, 'r', 'i'))
  assert.equal(depthOf(state, state.items[2]), 2)
  assert.deepEqual(descendantsOf(state, 'r').map((x) => x.id), ['i', 't'])
})


test('command bar: search and suggestions rank above weakly matching tabs', () => {
  const decoy = { title: 'fine ill do it myself - Google Search', url: 'https://www.google.com/search?q=fine' }
  assert.deepEqual(queryTokens('what is pumpking'), ['what', 'pumpking'])
  assert.equal(strongTabMatch('what is pumpking', decoy.title, decoy.url), false)
  assert.equal(strongTabMatch('what are jolly ranchers made of search', decoy.title, decoy.url), false)
  assert.equal(strongTabMatch('pumpkin carving', 'Pumpkin carving guide', 'http://127.0.0.1:1/x'), true)
  assert.equal(strongTabMatch('github', 'Pull requests', 'https://github.com/pulls'), true, 'host counts')
  assert.equal(strongTabMatch('go', 'Go docs', 'https://go.dev'), false, 'no token of 3+ characters')
  assert.equal(strongTabMatch('example.com/path', 'x', 'https://example.com/path?a=1', true), true)
  assert.deepEqual(sectionOrder('what is pumpking', 'search', false).slice(0, 3), ['search', 'suggestion', 'tab'])
  assert.deepEqual(sectionOrder('what are jolly ranchers made', 'search', true).slice(0, 3), ['search', 'suggestion', 'tab'], 'long query keeps search first even with a strong tab')
  assert.deepEqual(sectionOrder('pumpkin carving', 'search', true).slice(0, 2), ['tab', 'search'])
  assert.equal(sectionOrder('example.com/path', 'url', true)[0], 'url')
  assert.equal(sectionOrder('yt cats', 'siteSearch', false)[0], 'sitesearch')
  assert.deepEqual(sectionOrder('', 'search', false), ['tab', 'command'])
  assert.deepEqual(suggestionRows('cats', ['cats', 'cats memes', 'Cats Memes', 'cat videos', '', 'a', 'b', 'c', 'd']), ['cats memes', 'cat videos', 'a', 'b', 'c', 'd'])
  assert.match(suggestEndpoint('https://www.google.com/search?q=%s'), /suggestqueries\.google\.com.*client=chrome/)
  assert.match(suggestEndpoint('https://duckduckgo.com/?q=%s'), /ac\.duckduckgo\.com\/ac\/\?type=list/)
  assert.match(suggestEndpoint('https://www.bing.com/search?q=%s'), /api\.bing\.com\/osjson/)
  assert.equal(suggestEndpoint('https://kagi.com/search?q=%s'), 'https://kagisuggest.com/api/autosuggest?q={query}')
  assert.equal(suggestEndpoint('https://intranet.example/find?q=%s'), null)
  assert.deepEqual(parseSuggestions(['q', ['a', 'b', 3], [], { x: 1 }]), ['a', 'b'])
  assert.deepEqual(parseSuggestions({ q: 1 }), [])
})

test('address: a long subdomain never hides the site; the path goes first, then the left of the host', () => {
  const long = 'https://login.account-security.verify-your-identity.service-update.example.co.uk/signin/step/two?x=1'
  assert.deepEqual(addressParts(long), {
    sub: 'login.account-security.verify-your-identity.service-update',
    site: 'example.co.uk',
    path: '/signin/step/two',
    query: '?x=1'
  })
  const shown = elideAddress(long, 40)
  assert.ok(shown.endsWith('.example.co.uk'), shown)
  assert.ok(shown.startsWith('…'), shown)
  assert.ok(shown.length <= 40, shown)
  assert.ok(!shown.includes('/signin'), 'the path is dropped before the host is cut: ' + shown)
  // room for the host: the path is cut at its end, the host stays whole
  assert.equal(elideAddress('https://www.example.com/a/very/long/path/name', 26), 'www.example.com/a/very/lo…')
  // the site is the last thing to give way, and then only in the middle of its name: the public suffix stays
  assert.equal(elideAddress('https://a.b.c.example.com/', 11), 'example.com')
  assert.equal(elideAddress('https://a.b.c.example.com/', 4), '…ple.com')
  // private suffixes count as their own site
  assert.equal(addressParts('https://x.someone.github.io/').site, 'someone.github.io')
})

test('address: user name and password are never shown', () => {
  const p = addressParts('https://bank.example.com:secret@evil.example.net/login')
  assert.deepEqual(p, { sub: 'evil', site: 'example.net', path: '/login', query: '' })
  assert.ok(!JSON.stringify(p).includes('secret') && !JSON.stringify(p).includes('bank'))
  assert.ok(!elideAddress('https://user:pw@www.example.org/', 80).includes('pw'))
  assert.ok(!elideAddress('https://user:pw@www.example.org/', 80).includes('user'))
})

test('address: IP addresses, localhost with a port and single names show whole', () => {
  assert.deepEqual(addressParts('http://192.168.1.20:8080/admin'), { sub: '', site: '192.168.1.20:8080', path: '/admin', query: '' })
  assert.deepEqual(addressParts('http://[::1]:3000/'), { sub: '', site: '[::1]:3000', path: '', query: '' })
  assert.deepEqual(addressParts('http://localhost:5173/app'), { sub: '', site: 'localhost:5173', path: '/app', query: '' })
  assert.equal(addressParts('http://intranet/').site, 'intranet')
  assert.equal(addressParts('https://shop.example.com:8443/').site, 'example.com:8443')
  assert.equal(addressParts('swyr://settings'), null)
  assert.equal(addressParts('file:///tmp/a.html'), null)
})

test('address: a host that mixes scripts shows its punycode form', () => {
  // a Cyrillic а among Latin letters
  const p = addressParts('https://аpple.com/')
  assert.equal(p.site, 'xn--pple-43d.com')
  assert.equal(addressParts('https://login.аpple.com/x').sub, 'login')
  assert.equal(elideAddress('https://аpple.com/', 80), 'xn--pple-43d.com')
})

test('sidebar host line: a shortened name always has its host, and the host keeps the real site in view', () => {
  const it = (title, url) => ({ id: 'x', kind: 'tab', title, url, section: 'today', parentId: null })
  const evil = 'https://mail.google.com.signin.verify.attacker.example/mail/u/0/'
  // the attacker titles the page like a web app; the row shows the short name, so the host line must be there
  assert.deepEqual(rowLabel(it('Inbox (3) - Gmail', evil)), { name: 'Gmail', sub: 'mail.google.com.signin.verify.attacker.example' })
  // a row that shows the page's own title (or its start) adds no host line
  assert.equal(rowLabel(it('Weekly notes', 'https://docs.example.com/x')).sub, null)
  // the host line is drawn by AddressText from the tab URL with the path left out; in characters that is
  // elideAddress on the origin: narrow (200 px sidebar), normal (260 px) and wide (400 px) widths
  const line = (url, max) => elideAddress(new URL(url).origin, max)
  const narrow = line(evil, 20)
  const normal = line(evil, 30)
  const wide = line(evil, 60)
  for (const shown of [narrow, normal, wide]) assert.ok(shown.endsWith('attacker.example'), 'the site stays whole: ' + shown)
  assert.equal(narrow, '…fy.attacker.example')
  assert.equal(normal, '…ignin.verify.attacker.example')
  assert.equal(wide, 'mail.google.com.signin.verify.attacker.example')
  assert.ok(!narrow.startsWith('mail.google.com'), 'the misleading start is what gets cut')
  // narrower than the site itself: the cut goes into the middle of the name, the end and the suffix stay
  assert.equal(line('https://login.averyveryverylongattackername.example/', 20), 'averyver…ame.example')
  // an IP address, localhost with a port and a punycode host
  assert.equal(line('http://192.168.1.20:8080/admin', 30), '192.168.1.20:8080')
  // no registrable name to cut into: an IP address and localhost stay whole
  assert.equal(line('http://192.168.1.20:8080/admin', 12), '192.168.1.20:8080')
  assert.deepEqual(rowLabel(it('Dev', 'http://localhost:3000/')), { name: 'Dev', sub: 'localhost:3000' })
  assert.equal(line('http://localhost:3000/', 30), 'localhost:3000')
  assert.equal(line('http://localhost:3000/', 10), 'localhost:3000')
  assert.equal(line('https://mail.аpple.com/', 30), 'mail.xn--pple-43d.com')
  assert.equal(line('https://login.secure.mail.аpple.com/', 20), '…il.xn--pple-43d.com')
  assert.equal(line('https://login.secure.mail.аpple.com/', 12), 'xn--…43d.com')
  // the pieces AddressText lays out when even the site is too wide
  assert.deepEqual(siteEnds('attacker.example'), { head: 'attac', tail: 'ker.example' })
  assert.deepEqual(siteEnds('example.co.uk'), { head: 'exam', tail: 'ple.co.uk' })
  assert.deepEqual(siteEnds('localhost:3000'), { head: '', tail: 'localhost:3000' })
  assert.deepEqual(siteEnds('example.com:8443'), { head: 'exam', tail: 'ple.com:8443' })
  assert.deepEqual(siteEnds('abc.com'), { head: '', tail: 'abc.com' })
})

test('extension side panel: carved from the right of the content, page beside it, clamped', () => {
  const base = { width: 1280, height: 800, sidebarVisible: true, sidebarWidth: 260, panes: 1, overlay: 'none' }
  const plain = computeLayout(base)
  assert.equal(plain.sidePanel, null)
  const L = computeLayout({ ...base, sidePanel: 380 })
  const { frame, view, divider } = L.sidePanel
  assert.equal(frame.width, 380)
  assert.equal(frame.x + frame.width, plain.panes[0].x + plain.panes[0].width, 'flush with the content edge')
  assert.equal(view.y, frame.y + SIDE_PANEL_HEADER)
  assert.equal(view.height, frame.height - SIDE_PANEL_HEADER)
  assert.equal(divider.x + divider.width, frame.x)
  assert.ok(L.panes[0].x + L.panes[0].width <= divider.x, 'the page ends before the handle')
  // two panes share what is left
  const S = computeLayout({ ...base, panes: 2, sidePanel: 380 })
  assert.ok(S.panes[1].x + S.panes[1].width <= S.sidePanel.divider.x)
  assert.equal(clampSidePanel(10, 1000), SIDE_PANEL_MIN)
  assert.ok(clampSidePanel(5000, 1000) <= 1000 - 320)
  assert.equal(clampSidePanel(400, 1000), 400)
})

test('extension match patterns: Chrome semantics', () => {
  assert.ok(matchesPattern('<all_urls>', 'https://a.example/x'))
  assert.ok(matchesPattern('http://127.0.0.1/*', 'http://127.0.0.1:5173/page'), 'no port in the pattern: any port')
  assert.ok(!matchesPattern('http://127.0.0.1:80/*', 'http://127.0.0.1:5173/page'))
  assert.ok(matchesPattern('*://*.example.com/*', 'https://www.example.com/a'))
  assert.ok(matchesPattern('*://*.example.com/*', 'http://example.com/'))
  assert.ok(!matchesPattern('*://*.example.com/*', 'https://badexample.com/'))
  assert.ok(!matchesPattern('*://*/*', 'file:///etc/hosts'), '* scheme is http or https only')
  assert.ok(matchesPattern('https://a.example/path/*', 'https://a.example/path/x?q=1'))
  assert.ok(!matchesPattern('https://a.example/path/*', 'https://a.example/other'))
  assert.ok(globMatch('Re*ch', 'Research'))
  assert.ok(!globMatch('Re*ch', 'Researcher'))
})

test('debugger API policy: web tabs only, an allow-list of per-tab commands', () => {
  const id = 'a'.repeat(32)
  for (const u of ['https://example.com/', 'http://127.0.0.1:3000/', 'about:blank', 'data:text/html,x']) assert.ok(mayDebugUrl(u, id), u)
  for (const u of ['swyr://settings/', 'chrome://gpu', 'devtools://devtools/x', 'file:///etc/hosts', `chrome-extension://${'b'.repeat(32)}/p.html`, 'view-source:https://example.com/'])
    assert.ok(!mayDebugUrl(u, id), u)
  // what a full-featured side panel extension sends, plus ordinary per-tab commands
  const allowed = [
    'Page.captureScreenshot', 'Page.enable', 'Page.stopScreencast', 'Page.startScreencast', 'Page.getFrameTree', 'Page.handleJavaScriptDialog', 'Page.bringToFront',
    'Page.getNavigationHistory', 'Network.setBypassServiceWorker', 'Network.enable', 'Network.disable', 'Runtime.enable', 'Runtime.evaluate',
    'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.cancelDragging', 'Emulation.setFocusEmulationEnabled',
    'DOM.getDocument', 'DOMSnapshot.captureSnapshot', 'CSS.enable', 'Accessibility.getFullAXTree', 'Log.enable', 'Console.enable', 'Overlay.highlightNode',
    'Performance.getMetrics', 'Fetch.enable', 'Network.getResponseBody', 'Target.setAutoAttach', 'Target.getTargetInfo'
  ]
  // Target.setAutoAttach only with flat sessions
  for (const m of allowed) assert.equal(debuggerCommandRefusal(m, m === 'Target.setAutoAttach' ? { flatten: true } : {}, id), null, m)
  assert.equal(debuggerCommandRefusal('Input.dispatchDragEvent', { type: 'dragEnter', x: 1, y: 1, data: { items: [{ mimeType: 'text/plain', data: 'x' }], dragOperationsMask: 1 } }, id), null)
  assert.equal(debuggerCommandRefusal('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: [], dragOperationsMask: 1 } }, id), null)
  const refused = [
    // cookies through the debugger, in every form
    'Network.getCookies', 'Network.getAllCookies', 'Network.setCookie', 'Network.setCookies', 'Network.deleteCookies', 'Network.clearBrowserCookies',
    'Page.getCookies', 'Page.deleteCookie',
    'Network.clearBrowserCache', 'Network.loadNetworkResource', 'Network.setCookieControls', 'Network.takeResponseBodyForInterceptionAsStream',
    // Storage: other origins' data
    'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies', 'Storage.clearDataForOrigin', 'Storage.clearDataForStorageKey', 'Storage.getUsageAndQuota',
    'Storage.overrideQuotaForOrigin', 'Storage.trackCacheStorageForOrigin', 'Storage.trackIndexedDBForOrigin', 'Storage.untrackCacheStorageForOrigin',
    'Storage.untrackIndexedDBForOrigin', 'Storage.getTrustTokens', 'Storage.clearTrustTokens', 'Storage.getInterestGroupDetails', 'Storage.setInterestGroupTracking',
    'Storage.getSharedStorageMetadata', 'Storage.getSharedStorageEntries', 'Storage.setSharedStorageEntry', 'Storage.deleteSharedStorageEntry',
    'Storage.clearSharedStorageEntries', 'Storage.resetSharedStorageBudget', 'Storage.setSharedStorageTracking', 'Storage.setStorageBucketTracking',
    'Storage.deleteStorageBucket', 'Storage.runBounceTrackingMitigations', 'Storage.getStorageKeyForFrame', 'Storage.getRelatedWebsiteSets',
    // the browser
    'Browser.close', 'Browser.crash', 'Browser.crashGpuProcess', 'Browser.getVersion', 'Browser.getBrowserCommandLine', 'Browser.getHistograms', 'Browser.getHistogram',
    'Browser.getWindowBounds', 'Browser.getWindowForTarget', 'Browser.setWindowBounds', 'Browser.setDockTile', 'Browser.executeBrowserCommand',
    'Browser.grantPermissions', 'Browser.resetPermissions', 'Browser.setPermission', 'Browser.setDownloadBehavior', 'Browser.cancelDownload',
    // other targets
    'Target.activateTarget', 'Target.attachToBrowserTarget', 'Target.attachToTarget', 'Target.autoAttachRelated', 'Target.closeTarget', 'Target.createBrowserContext',
    'Target.createTarget', 'Target.detachFromTarget', 'Target.disposeBrowserContext', 'Target.exposeDevToolsProtocol', 'Target.getBrowserContexts', 'Target.getTargets',
    'Target.sendMessageToTarget', 'Target.setDiscoverTargets', 'Target.setRemoteLocations',
    // streams and files
    'IO.read', 'IO.close', 'IO.resolveBlob', 'DOM.setFileInputFiles', 'DOM.getFileInfo', 'Fetch.takeResponseBodyAsStream', 'Page.setDownloadBehavior', 'Page.close', 'Page.crash',
    // domains not on the list
    'SystemInfo.getInfo', 'Tracing.start', 'Tethering.bind', 'ServiceWorker.enable', 'Debugger.enable', 'HeapProfiler.takeHeapSnapshot', 'Security.setIgnoreCertificateErrors',
    'IndexedDB.requestData', 'CacheStorage.requestEntries', 'DOMStorage.getDOMStorageItems', 'WebAuthn.enable', 'Extensions.loadUnpacked', 'Memory.getDOMCounters', 'nonsense'
  ]
  for (const m of refused) assert.ok(debuggerCommandRefusal(m, {}, id), m)
  assert.match(debuggerCommandRefusal('Network.getAllCookies', {}, id), /not allowed/)
  assert.ok(debuggerCommandRefusal('Target.getTargetInfo', { targetId: 'other' }, id), 'another target\'s info')
  assert.ok(debuggerCommandRefusal('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false }, id), 'non-flat sessions')
  assert.match(debuggerCommandRefusal('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/etc/hosts'], dragOperationsMask: 1 } }, id), /files/)
  assert.ok(debuggerCommandRefusal('Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: '/etc/hosts', dragOperationsMask: 1 } }, id))
  assert.ok(debuggerCommandRefusal('Page.printToPDF', { transferMode: 'ReturnAsStream' }, id))
  assert.ok(debuggerCommandRefusal('Page.navigate', { url: 'swyr://settings' }, id))
  assert.ok(debuggerCommandRefusal('Page.navigate', { url: 'file:///etc/hosts' }, id))
  assert.equal(debuggerCommandRefusal('Page.navigate', { url: 'https://example.com/' }, id), null)
  assert.ok(!DEBUGGER_ALLOW_LIST.network.some((m) => /cookie/i.test(m)), 'no cookie method on the list')
})

test('extension downloads drop forbidden and credential headers', () => {
  const h = (pairs) => pairs.map(([name, value]) => ({ name, value }))
  assert.deepEqual(
    safeDownloadHeaders(h([['Cookie', 'a=1'], ['Authorization', 'Bearer x'], ['Host', 'evil'], ['Origin', 'https://x'], ['Referer', 'https://x'], ['Proxy-Authorization', 'x'], ['Sec-Fetch-Site', 'none'], ['X-Ok', '1'], ['Accept', 'text/plain']])),
    { 'X-Ok': '1', Accept: 'text/plain' }
  )
  assert.equal(safeDownloadHeaders(h([['cookie', 'a']])), undefined)
  assert.equal(safeDownloadHeaders(h([['X-Bad', 'a\r\nCookie: b']])), undefined)
  assert.equal(safeDownloadHeaders(undefined), undefined)
})

test('side panel paths stay inside the extension; group colours', () => {
  const id = 'a'.repeat(32)
  assert.equal(sidePanelUrl(id, 'panel.html?tabId=3'), `chrome-extension://${id}/panel.html?tabId=3`)
  assert.equal(sidePanelUrl(id, '/panel.html'), `chrome-extension://${id}/panel.html`)
  assert.equal(sidePanelUrl(id, 'https://evil.example/'), null)
  assert.equal(sidePanelUrl(id, '//evil.example/x'), null)
  assert.equal(sidePanelUrl(id, `chrome-extension://${'b'.repeat(32)}/x.html`), null)
  assert.equal(sidePanelUrl(id, ''), null)
  assert.ok(isGroupColor('blue') && !isGroupColor('black'))
})

test('ad blocker: two scriptlets with the same helper do not clobber each other (chatgpt.com login spinner)', () => {
  // the shape the blocker's scriptlets have: a top-level helper that keeps state on itself and wraps toString
  const scriptlet = `if (typeof scriptletGlobals === 'undefined') { var scriptletGlobals = {}; };
function proxyApplyFn() {
  if (proxyApplyFn.nativeToString === undefined) {
    proxyApplyFn.nativeToString = Function.prototype.toString
    Function.prototype.toString = new Proxy(Function.prototype.toString, { apply(_t, self) { return proxyApplyFn.nativeToString.call(self) } })
  }
}
proxyApplyFn()`
  const run = (wrap) => {
    const ctx = vm.createContext({})
    for (let i = 0; i < 2; i++) vm.runInContext(wrap(scriptlet), ctx)
    return () => vm.runInContext('Function.prototype.toString.call(function probe() {})', ctx)
  }
  assert.throws(run((c) => c), { name: 'RangeError', message: /call stack/ }) // run bare, the second copy overwrites the first one's state
  assert.match(run(scopedScriptlet)(), /probe/)
  assert.ok(scopedScriptlet('a()\n// trailing comment').endsWith('\n})();'))
})

test('ad blocker: hiding rules for a frame go into that frame\'s document as one style element', () => {
  // a minimal document: the script adds the rules once the document element is there
  const made = []
  const doc = (ready) => ({
    documentElement: ready ? { appendChild: (el) => made.push(el) } : null,
    head: null,
    createElement: (tag) => ({ tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v }, textContent: '' }),
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn }
  })
  const css = '.ad[data-x="</style>"] { display: none !important; }'
  const now = doc(true)
  vm.runInContext(frameStyleScript(css), vm.createContext({ document: now }))
  assert.equal(made.length, 1)
  assert.equal(made[0].tag, 'style')
  assert.equal(made[0].textContent, css, 'the rules arrive unchanged, quotes and all')
  assert.ok('data-swyr-cosmetic' in made[0].attrs)
  const later = doc(false)
  vm.runInContext(frameStyleScript(css), vm.createContext({ document: later }))
  assert.equal(made.length, 1, 'nothing before the document element exists')
  later.documentElement = { appendChild: (el) => made.push(el) }
  later.listeners.readystatechange()
  assert.equal(made.length, 2)
})

test('hiding rules a document already has are left out', () => {
  const seen = new Set()
  const hide = '{ display: none !important; }'
  assert.equal(newRules(`.a,\n.b, .c > i ${hide}`, seen), `.a,\n.b, .c > i ${hide}`)
  assert.equal(newRules(`.a,\n.d ${hide}`, seen), `.d ${hide}`)
  assert.equal(newRules(`.d,\n.a ${hide}`, seen), '')
  assert.equal(newRules(`.a { height: 1px }\n\n.d,\n.e ${hide}`, seen), `.a { height: 1px }\n.e ${hide}`, 'another style is another rule')
  const other = '@media print {\n  .a { color: red }\n}'
  assert.equal(newRules(other, seen), other, 'a form it does not know goes in whole')
})

test('glob match: same answers as before, and linear on a hostile pattern', () => {
  assert.ok(globMatch('a*c', 'abbbc'))
  assert.ok(globMatch('*', ''))
  assert.ok(globMatch('**', 'x'))
  assert.ok(!globMatch('a*c', 'abbb'))
  assert.ok(globMatch('/path/*', '/path/x?q=1'))
  assert.ok(!globMatch('/path/*', '/other'))
  assert.ok(globMatch('a.b?c', 'a.b?c'), 'regex characters are literal')
  assert.ok(!globMatch('a.b', 'axb'))
  assert.ok(globMatch('*a*b*a*', 'xxaxxbxxa'))
  assert.ok(!globMatch('*a*b*a*', 'xxaxxbxx'))
  // many stars against a long text with no match: a regex of .* runs takes exponential-looking time here
  const hostile = '*a'.repeat(24) + '*b'
  const text = 'a'.repeat(5000)
  const t0 = performance.now()
  assert.equal(globMatch(hostile, text), false)
  assert.equal(matchesPattern(`https://x.test/${hostile}`, `https://x.test/${text}`), false)
  const ms = performance.now() - t0
  assert.ok(ms < 500, `hostile pattern took ${Math.round(ms)} ms`)
})

test('pageFirst follows the command, only while its key is one a page could own', () => {
  const byId = (bs, id) => bs.find((b) => b.id === id)
  const def = resolveBindings({})
  for (const id of ['find.open', 'find.replace', 'find.next', 'find.prev']) assert.equal(byId(def, id).pageFirst, true, id)
  // a find key moved to a key no page owns is browser-first
  const moved = resolveBindings({ 'find.open': 'Cmd+Shift+P', 'find.next': 'F3' })
  assert.ok(!byId(moved, 'find.open').pageFirst, 'find moved to Cmd+Shift+P')
  assert.ok(!byId(moved, 'find.next').pageFirst, 'find next moved to F3')
  assert.equal(byId(moved, 'find.prev').pageFirst, true, 'the others keep it')
  // moved to another find key (written another way): still pageFirst
  assert.equal(byId(resolveBindings({ 'find.open': 'Command+Option+F' }), 'find.open').pageFirst, true)
  // another command on Cmd+F never becomes pageFirst
  const other = resolveBindings({ 'find.open': 'Cmd+Shift+P', 'page.jumpToSelection': 'Cmd+F' })
  assert.ok(!byId(other, 'page.jumpToSelection').pageFirst)
  assert.equal(pageFirstFor(byId(def, 'find.open'), 'Cmd+G'), true)
  assert.equal(pageFirstFor(byId(def, 'tab.close'), 'Cmd+F'), false)
})

test('glob match: a star matches exactly what the old .* matched, never past a line terminator', () => {
  const old = (glob, text) => new RegExp('^' + glob.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(text)
  assert.equal(globMatch('a*b', 'a\nb'), false)
  assert.equal(globMatch('*', 'x\u2028'), false)
  assert.equal(globMatch('a\n*', 'a\nbc'), true, 'a literal line break still matches itself')
  // every small pattern against every small text, with line terminators in both
  let seed = 7
  const rnd = (k) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k
  const pick = (chars, len) => Array.from({ length: len }, () => chars[rnd(chars.length)]).join('')
  for (let i = 0; i < 20000; i++) {
    const glob = pick(['a', 'b', '*', '*', '\n', '.', '\r'], rnd(6))
    const text = pick(['a', 'b', '\n', '.', '\r', '\u2029'], rnd(7))
    assert.equal(globMatch(glob, text), old(glob, text), JSON.stringify([glob, text]))
  }
})

test('style host patterns: same answers as the old regex, and linear on a pattern with many stars (BUGS 620)', () => {
  const old = (p, text) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i').test(text)
  let seed = 11
  const rnd = (k) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k
  const pick = (chars, len) => Array.from({ length: len }, () => chars[rnd(chars.length)]).join('')
  for (let i = 0; i < 20000; i++) {
    const glob = pick(['a', 'b', '*', '*', '.'], 1 + rnd(6))
    const host = pick(['a', 'b', '.'], 1 + rnd(7)).replace(/^\.+|\.+$/g, '') || 'a'
    const url = `https://${host}/`
    let hostOk
    try {
      hostOk = new URL(url).hostname
    } catch {
      continue
    }
    const want = glob === '*' || old(glob, hostOk) || (glob.startsWith('*.') && hostOk === glob.slice(2))
    if (glob.includes('*')) assert.equal(styleHostMatches(glob, url), want, JSON.stringify([glob, hostOk]))
    assert.equal(styleHostMatches(`https://${glob}`, url), old(`https://${glob}`, `https://${hostOk}`), JSON.stringify(['origin', glob, hostOk]))
  }
  assert.ok(styleHostMatches('*.example.test', 'https://a.example.test/x'))
  assert.ok(styleHostMatches('*.example.test', 'https://example.test/'))
  assert.ok(styleHostMatches('https://*.example.test', 'https://a.example.test/x'))
  assert.ok(!styleHostMatches('https://*.example.test', 'http://a.example.test/x'))
  assert.ok(styleHostMatches('file://*', 'file:///tmp/a.html'))
  // a 253 character pattern (the longest a style code may carry) against a long host of "a" labels
  const hostile = ('*a'.repeat(126) + '*b').slice(-253)
  const host = Array.from({ length: 50 }, () => 'aaaa').join('.')
  const t0 = performance.now()
  assert.equal(styleHostMatches(hostile, `https://${host}/`), false)
  assert.equal(styleHostMatches(`https://${hostile}`, `https://${host}/`), false)
  assert.equal(styleHostMatches('*a*a*a*a*a*a*a*a*a*a*a*a*b', `https://${host}/`), false)
  const ms = performance.now() - t0
  assert.ok(ms < 50, `hostile style pattern took ${Math.round(ms)} ms`)
})

test('extension keys: the Edit menu, system and app menu keys are the app\'s', () => {
  for (const k of ['Cmd+Z', 'Cmd+Shift+Z', 'Cmd+X', 'Cmd+C', 'Cmd+V', 'Cmd+Shift+V', 'Cmd+Alt+Shift+V', 'Cmd+A', 'Cmd+Q', 'Cmd+W', 'Cmd+H', 'Cmd+Alt+H', 'Cmd+M', 'Cmd+Tab', 'Cmd+Space', 'Cmd+,', 'Command+C', 'CmdOrCtrl+V']) {
    assert.equal(isReservedAccelerator(k), true, k)
  }
  for (const k of ['Shift+Cmd+Y', 'Ctrl+Shift+P', 'Ctrl+Shift+K']) assert.equal(isReservedAccelerator(k), false, k)
  assert.equal(isReservedAccelerator('Shift+Cmd+Y', ['Cmd+Shift+Y']), true, 'a key the built menu holds')
})

test('shortcuts: the default keys a text field keeps are Option+digit, Ctrl+N and Ctrl+Shift+E', () => {
  const kept = DEFAULT_BINDINGS.filter((b) => isFieldKey(b.accelerator)).map((b) => b.accelerator)
  assert.deepEqual(kept, [...'123456789'].map((n) => 'Alt+' + n).concat('Ctrl+N', 'Ctrl+Shift+E'))
  for (const k of [...'ABDEFHKLNOPTVY'].map((c) => 'Ctrl+' + c).concat('Alt+E', 'Alt+Shift+8', 'Alt+Left', 'Alt+Shift+Right', 'Alt+Backspace', 'Alt+Delete', 'Ctrl+Backspace', 'Ctrl+Shift+A', 'Ctrl+Alt+B')) assert.equal(isFieldKey(k), true, k)
  for (const k of ['Cmd+A', 'Cmd+Left', 'Cmd+Alt+E', 'Ctrl+Cmd+F', 'Ctrl+1', 'Ctrl+Tab', 'Ctrl+Shift+L', 'Ctrl+Alt+N', 'Ctrl+M', 'F6', 'Alt+F5']) assert.equal(isFieldKey(k), false, k)
})

test('shortcuts: on the imitated layouts and keys checked here, a key of a menu item runs the command of that item', () => {
  const PLACES = ['Backquote', ...'1234567890'].map((c) => (c.length === 1 ? 'Digit' + c : c)).concat('Minus', 'Equal', [...'QWERTYUIOP'].map((c) => 'Key' + c), 'BracketLeft', 'BracketRight', [...'ASDFGHJKL'].map((c) => 'Key' + c), 'Semicolon', 'Quote', 'Backslash', [...'ZXCVBNM'].map((c) => 'Key' + c), 'Comma', 'Period', 'Slash')
  // what each place types, without and with Shift
  const layouts = {
    us: ["`1234567890-=qwertyuiop[]asdfghjkl;'\\zxcvbnm,./", '~!@#$%^&*()_+QWERTYUIOP{}ASDFGHJKL:"|ZXCVBNM<>?'],
    'A and Q, W and Z swapped, digits with Shift': ['²&é"\'(-è_çà)=azertyuiop^$qsdfghjklmù*wxcvbn,;:!', '~1234567890°+AZERTYUIOP¨£QSDFGHJKLM%µWXCVBN?./§'],
    'Y and Z swapped': ["^1234567890ß´qwertzuiopü+asdfghjklöä#yxcvbnm,.-", '°!"§$%&/()=?`QWERTZUIOPÜ*ASDFGHJKLÖÄ\'YXCVBNM;:_'],
    'letters by frequency': ["`1234567890[]',.pyfgcrl/=aoeuidhtns-\\;qjkxbmwvz", '~!@#$%^&*(){}"<>PYFGCRL?+AOEUIDHTNS_|:QJKXBMWVZ'],
    'another script': ['ё1234567890-=йцукенгшщзхъфывапролджэ\\ячсмитьбю.', 'Ё!"№;%:?*()_+ЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭ/ЯЧСМИТЬБЮ,'],
    'another script with punctuation at letters': ["§1234567890-=/'קראטוןםפ][שדגכעיחלךף,\\זסבהנמצתץ.", "±!@#$%^&*)(_+QWERTYUIOP}{ASDFGHJKL:\"|ZXCVBNM><?"]
  }
  const table = DEFAULT_BINDINGS.map((b) => parseAccelerator(b.accelerator, b))
  const char = (b) => b.accelerator.replace(/Plus$/, '+').slice(-1).toLowerCase()
  const action = (m) => JSON.stringify(bindingAction(m.binding))
  const unshifted = (c) => "-=[];',./\\`"['_+{}:"<>?|~'.indexOf(c)]
  let menuKeys = 0
  for (const [name, rows] of Object.entries(layouts)) {
    const [plain, shifted] = rows.map((r) => [...r])
    assert.deepEqual([plain.length, shifted.length], [PLACES.length, PLACES.length], name)
    const seen = new Layout()
    const none = { meta: false, control: false, alt: false, shift: false }
    PLACES.forEach((code, i) => seen.learn({ ...none, code, key: plain[i] }))
    for (const layout of [seen, new Layout()])
      PLACES.forEach((code, i) => {
        for (const mods of ['meta', 'meta shift', 'meta alt', 'meta alt shift', 'control', 'control shift', 'control alt', 'control meta', 'alt']) {
          const has = Object.fromEntries(Object.keys(none).map((m) => [m, mods.split(' ').includes(m)]))
          // (with Option the character is another one: the letter is known once the key was seen)
          if (has.alt && layout !== seen) continue
          const key = has.alt ? '∆' : (has.shift ? shifted : plain)[i]
          const m = findShortcut(table, layout, { ...has, code, key })
          const typed = [plain[i], ...(has.shift ? [shifted[i].toLowerCase(), unshifted(shifted[i])] : [])]
          // the menu bar goes by the character: an item with this one and these modifiers
          const items = table.filter((x) => !x.binding.raw && /^(Key|Digit|Minus|Equal|Bracket|Comma|Period)/.test(x.code) && x.meta === has.meta && x.ctrl === has.control && x.alt === has.alt && x.shift === has.shift && typed.includes(char(x.binding)))
          if (!items.length) continue
          menuKeys++
          assert.ok(m && items.some((x) => action(x) === action(m)), `${name}: ${mods} ${code} runs ${m?.binding.id}, the menu has ${items.map((x) => x.binding.id)}`)
        }
      })
  }
  assert.ok(menuKeys > 300, String(menuKeys))
  // a letter goes by the character, on the first press already; a layout of another script by the place
  const run = (code, key, layout = new Layout()) => findShortcut(table, layout, { meta: true, control: false, alt: false, shift: false, code, key })?.binding.id
  assert.deepEqual([run('KeyQ', 'a'), run('KeyA', 'q'), run('KeyW', 'z'), run('KeyZ', 'w'), run('KeyQ', 'й'), run('KeyQ', "'")], [undefined, 'app.quit', undefined, 'tab.close', 'app.quit', undefined])
  const script = new Layout()
  script.learn({ meta: false, control: false, alt: false, shift: false, code: 'KeyA', key: 'ש' })
  assert.equal(run('KeyQ', '/', script), 'app.quit')
  // another layout was chosen: what the keys typed before counts no more
  script.clear()
  assert.equal(run('KeyQ', '/', script), undefined)
  // the keypad's keys go by their own names
  assert.deepEqual(['1', '9'].map((n) => run('Numpad' + n, n)), [undefined, undefined])
  assert.deepEqual([run('Digit1', '&'), run('Digit6', '-'), run('BracketRight', '+'), run('BracketLeft', 'ü'), run('Slash', '-')], ['tab.goTo:1', 'zoom.out', 'zoom.in', 'tab.back', 'zoom.out'])
})

test('extension keys: text-editing and input-source keys stay with the page', () => {
  const editing = [
    'Cmd+Left', 'Cmd+Right', 'Cmd+Up', 'Cmd+Down', 'Shift+Cmd+Left', 'Shift+Cmd+Down',
    'Cmd+Backspace', 'Cmd+Delete', 'Alt+Left', 'Alt+Right', 'Alt+Shift+Left', 'Alt+Up', 'Alt+Backspace', 'Alt+Delete',
    'Ctrl+A', 'Ctrl+E', 'Ctrl+K', 'Ctrl+F', 'Ctrl+B', 'Ctrl+N', 'Ctrl+P', 'Ctrl+D', 'Ctrl+H', 'Ctrl+Left', 'Ctrl+Right',
    'Alt+E', 'Alt+O', 'Alt+3', 'Alt+Shift+-', 'Alt+Shift+P', 'Alt+,', 'Alt+Space', 'Alt+Comma',
    'Ctrl+Space', 'Ctrl+Alt+Space', 'Ctrl+Cmd+Space'
  ]
  for (const k of editing) assert.equal(isReservedAccelerator(k), true, k)
  // keys a normal extension command uses are still free
  for (const k of ['Shift+Cmd+Y', 'Shift+Cmd+L', 'Shift+Cmd+X', 'Ctrl+Shift+P', 'Ctrl+Shift+F', 'Ctrl+Shift+Space', 'Alt+F5', 'Ctrl+Alt+P']) {
    assert.equal(isReservedAccelerator(k), false, k)
  }
})

test('favicon requests: only http(s) URLs without credentials, only hosts that are not on this machine or the local network', () => {
  const allowed = (u) => {
    const h = iconRequestHost(u)
    return Boolean(h) && !isInternalHost(h)
  }
  for (const u of ['https://cdn.example.com/icon.png', 'http://example.org/f.ico', 'https://93.184.216.34/x.png', 'https://[2606:4700::1111]/x.png']) assert.equal(allowed(u), true, u)
  for (const u of [
    'file:///etc/passwd', 'data:image/png;base64,AAAA', 'chrome-extension://abc/x.png', 'swyr://settings', 'javascript:alert(1)', 'ftp://example.com/x',
    'http://localhost/x', 'http://app.localhost:3000/x', 'http://printer.local/x', 'http://127.0.0.1:8080/x', 'http://127.1.2.3/x', 'http://10.0.0.1/x',
    'http://172.16.5.4/x', 'http://172.31.255.255/x', 'http://192.168.1.1/x', 'http://169.254.169.254/latest', 'http://100.64.0.1/x', 'http://0.0.0.0/x',
    'http://[::1]/x', 'http://[fd00::1]/x', 'http://[fe80::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://2130706433/x', 'http://0x7f000001/x',
    'https://user:pw@example.com/x', 'not a url', 'http://intranet/x', 'http://nas.lan/x', 'http://wiki.corp/x', 'http://0177.0.0.1/x'
  ]) assert.equal(allowed(u), false, u)
  assert.equal(iconRequestHost('https://[2606:4700::1111]:8443/x'), '2606:4700::1111')
  assert.equal(iconRequestHost('https://user@example.com/x'), null)
  assert.equal(isInternalHost('172.32.0.1'), false)
  assert.equal(isInternalHost('example.com'), false)
})

test('internal addresses: the resolved addresses the favicon reader refuses', () => {
  for (const a of ['127.0.0.1', '10.2.3.4', '172.20.1.1', '192.168.0.1', '169.254.1.1', '100.100.1.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fe80::1%en0', 'fc00::1', 'fd00::5', '::ffff:127.0.0.1', '::ffff:c0a8:1', '64:ff9b::7f00:1', '2002:c0a8:101::1']) assert.equal(isInternalAddress(a), true, a)
  for (const a of ['93.184.216.34', '8.8.8.8', '192.0.2.10', '2606:4700::1111', '::ffff:5db8:d822', 'not-an-address']) assert.equal(isInternalAddress(a), false, a)
})

test('downloads: macOS files that run code or open an address when opened ask first', () => {
  const kinds = ['webloc', 'inetloc', 'url', 'action', 'wflow', 'workflow', 'app', 'terminal', 'command', 'tool', 'scpt', 'scptd', 'applescript', 'jar', 'pkg', 'mpkg', 'dmg', 'prefPane', 'osax', 'fileloc', 'ftploc', 'mobileconfig', 'configprofile']
  for (const k of kinds) {
    assert.equal(isDangerousDownload(`thing.${k}`), true, k)
    assert.equal(isDangerousDownload(`THING.${k.toUpperCase()}`), true, k + ' upper case')
    assert.equal(isDangerousDownload(` thing.${k} `), true, k + ' with spaces')
  }
  for (const f of ['report.pdf', 'photo.png', 'notes.txt', 'archive.zip', 'song.mp3', 'page.html', 'urlnotes.txt', 'apple.pkgx']) assert.equal(isDangerousDownload(f), false, f)
})

test('downloads: a saved page of the kind .webarchive, which can run scripts when opened, asks first', () => {
  for (const f of ['page.webarchive', 'PAGE.WebArchive', 'a.pdf.webarchive', 'page.webarchive.', 'page.webarchive . ', 'page.webarchive\u200b']) assert.equal(isDangerousDownload(f), true, JSON.stringify(f))
  for (const f of ['page.webarchive.txt', 'page.webarchives', 'webarchive', 'webarchive.pdf']) assert.equal(isDangerousDownload(f), false, f)
})

test('custom suggestions address: https only, plain http only on this machine', () => {
  assert.equal(cleanSuggestTemplate('https://s.example/ac?q=%s'), 'https://s.example/ac?q={query}')
  for (const u of ['http://localhost:8080/ac?q=%s', 'http://127.0.0.1:4000/ac?q=%s', 'http://[::1]:4000/ac?q=%s']) assert.ok(cleanSuggestTemplate(u), u)
  for (const u of ['http://s.example/ac?q=%s', 'http://192.168.1.4/ac?q=%s', 'http://127.0.0.2/ac?q=%s', 'http://localhost.example.com/ac?q=%s', 'http://app.localhost/ac?q=%s', 'javascript:%s', 'https://s.example/ac']) assert.equal(cleanSuggestTemplate(u), null, u)
  // the search address itself may stay plain http
  assert.equal(cleanSearchTemplate('http://s.example/find?q=%s'), 'http://s.example/find?q=%s')
})

test('internal hosts: IPv4-compatible IPv6 and the unspecified addresses', () => {
  for (const h of ['::7f00:1', '[::7f00:1]', '::127.0.0.1', '::a00:1', '::10.0.0.1', '::c0a8:101', '::192.168.1.1', '::', '[::]', '0.0.0.0', '::0', '0:0:0:0:0:0:0:0', '::0.0.0.0', '::1']) assert.equal(isInternalHost(h), true, h)
  for (const u of ['http://[::7f00:1]/x', 'http://[::127.0.0.1]/x', 'http://[::]/x', 'http://0.0.0.0/x', 'http://[::a00:1]/x']) assert.equal(isInternalHost(iconRequestHost(u)), true, u)
  assert.equal(isInternalHost('2606:4700::1111'), false)
  assert.equal(isInternalHost('::5db8:d822'), false, '::93.184.216.34 is a public IPv4 written IPv4-compatible')
})

// BUGS.md rows 402, 408 and 416: each case loads its module itself, so one that is missing fails only its case
let failedAsync = 0
const atest = async (name, fn) => {
  try {
    await fn()
    n++
    console.log('ok', name)
  } catch (err) {
    failedAsync++
    console.log('FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
  }
}

await atest('history: a run of in-page address changes keeps one entry (30 s, query or hash, a per-minute cap)', async () => {
  const { inPageStep, newInPageRun, IN_PAGE_WINDOW_MS, IN_PAGE_PER_MINUTE } = await import('../src/main/history/inPage.ts')
  const visit = (run, url, at, step) => {
    const s = inPageStep(run, url, at)
    assert.equal(s, step, `${url} at ${at}`)
    if (s === 'add' || !run.last) run.last = { url, title: '', visitedAt: at }
    else Object.assign(run.last, { url, visitedAt: at })
  }
  const run = newInPageRun()
  visit(run, 'https://maps.example/@1,2', 0, 'add')
  // every 200 ms for a minute: always the same entry
  for (let t = 200; t < 60_000; t += 200) visit(run, `https://maps.example/@1,${t}`, t, 'replace')
  // a new path after a quiet spell is a new entry; a new query or hash of the same path never is
  visit(run, 'https://maps.example/route', 60_000 + IN_PAGE_WINDOW_MS, 'add')
  visit(run, 'https://maps.example/route?t=5#x', 60_000 + 3 * IN_PAGE_WINDOW_MS, 'replace')
  // a page that moves to a new path just past the window, again and again, adds at most IN_PAGE_PER_MINUTE a minute
  const r2 = newInPageRun()
  let added = 0
  for (let i = 0; i < 40; i++) {
    const at = 1_000_000 + i * 1500
    const step = inPageStep(r2, `https://app.example/view/${i}`, at)
    if (step === 'add') added++
    if (step === 'add' || !r2.last) r2.last = { url: `https://app.example/view/${i}`, title: '', visitedAt: at - IN_PAGE_WINDOW_MS }
    else r2.last.visitedAt = at - IN_PAGE_WINDOW_MS
  }
  assert.ok(added <= IN_PAGE_PER_MINUTE, `${added} entries in one minute`)
})

await atest('sidebar import: tab addresses are web pages, local files from the file, or swyr pages that show your own data', async () => {
  const { parseSidebar } = await import('../src/main/import/ArcImport.ts')
  const raw = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/sidebar-sample.json'), 'utf8'))
  const tabs = []
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') {
      if (v.data?.tab && typeof v.data.tab.savedURL === 'string') tabs.push(v.data.tab)
      Object.values(v).forEach(walk)
    }
  }
  walk(raw)
  assert.ok(tabs.length >= 4, 'the sample has tabs')
  const urls = ['javascript:alert(document.cookie)', 'file:///tmp/swyr-import-page.html', 'data:text/html,<script>1</script>', 'https://ok.example/a']
  tabs.forEach((t, i) => (t.savedURL = urls[i] ?? 'swyr://unload-check/x'))
  const sb = parseSidebar(raw)
  const got = []
  const flat = (nodes) => nodes.forEach((x) => (x.kind === 'tab' ? got.push(x.url) : flat(x.children)))
  for (const sp of sb.spaces) {
    flat(sp.pinned)
    flat(sp.today)
  }
  for (const f of sb.favorites) got.push(f.url)
  assert.deepEqual(got.filter((u) => !/^(https?|file):/.test(u)), [], 'an address that should not load came through: ' + JSON.stringify(got))
  assert.ok(got.includes('https://ok.example/a') && got.includes('file:///tmp/swyr-import-page.html'), JSON.stringify(got))
})

if (failedAsync) {
  console.log(`unit: ${failedAsync} failed`)
  process.exit(1)
}
// ===================================================================== window UI and built-in pages (bugs 360 on)
// Each case runs on its own and a failure does not stop the others; the run fails at the end. Modules are loaded
// here, after the hooks below: renderer helpers import '@shared/...', and the page preloads import electron (a stub).
{
  const { registerHooks } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const pathMod = await import('node:path')
  const srcShared = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '../src/shared')
  globalThis.__swyrElectronStub = { sent: [], calls: [], main: [] }
  const stub = 'data:text/javascript,' + encodeURIComponent(
    'const s = globalThis.__swyrElectronStub;' +
      'export const ipcRenderer = { send: (c, m) => s.sent.push([c, m]), on: () => undefined, invoke: async () => undefined };' +
      'export const contextBridge = { executeInMainWorld: (o) => s.main.push(o), exposeInMainWorld: () => undefined };' +
      'export default { ipcRenderer, contextBridge };'
  )
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'electron') return { url: stub, shortCircuit: true }
      if (specifier.startsWith('@shared/')) return { url: pathToFileURL(pathMod.join(srcShared, specifier.slice(8) + '.ts')).href, shortCircuit: true }
      // the app's own sources import each other without the .ts the bundler adds
      if (specifier.startsWith('.') && !pathMod.extname(specifier) && context.parentURL?.includes('/src/'))
        return { url: new URL(specifier + '.ts', context.parentURL).href, shortCircuit: true }
      return next(specifier, context)
    }
  })
  const load = (p) => import(p).catch((err) => ({ __error: err }))
  const urlM = await load('../src/shared/url.ts')
  const opsM = await load('../src/shared/ops.ts')
  const cmdM = await load('../src/shared/commands.ts')
  const rankM = await load('../src/shared/commandbarRank.ts')
  const keysM = await load('../src/shared/keys.ts')
  const dragM = await load('../src/renderer/common/drag.ts')
  const daysM = await load('../src/renderer/pages/history/days.ts')
  const dndM = await load('../src/renderer/shell/sidebar/dnd.ts')
  const searchM = await load('../src/renderer/pages/settings/search.ts')
  const linksM = await load('../src/renderer/common/links.ts')
  const fails = []
  const hunt = async (name, fn) => {
    try {
      await fn()
      n++
      console.log('ok', name)
    } catch (err) {
      fails.push(name)
      console.log('FAIL', name, '\n   ', String(err?.message ?? err).split('\n').slice(0, 6).join('\n    '))
    }
  }
  const needs = (m, ...names) => {
    if (m.__error) throw new Error('cannot load: ' + m.__error.message)
    for (const k of names) if (typeof m[k] !== 'function') throw new Error(`no ${k}`)
  }

  await hunt('ui-31 a tab whose page keeps crashing gets its own plain message on the error page', async () => {
    const { errorCopy } = await import('../src/renderer/pages/error/messages.ts')
    const c = errorCopy(2)
    assert.equal(c.title, 'This page keeps crashing')
    assert.match(c.detail('crash.example'), /crash\.example crashed several times/)
    assert.notEqual(errorCopy(-2).title, c.title, 'a net error of another code keeps its own wording')
  })

  await hunt('ui-03 every command is listed once, so the command bar has no duplicate rows', () => {
    const count = {}
    for (const c of cmdM.COMMANDS) count[c.name] = (count[c.name] ?? 0) + 1
    assert.deepEqual(Object.entries(count).filter(([, v]) => v > 1), [])
  })

  // typed text: one table, each row tagged with the bug it checks ('' for the existing contract)
  const G = (q) => urlM.DEFAULT_SEARCH.replace('%s', encodeURIComponent(q))
  const idn = (h) => new URL(`http://${h}/`).hostname
  const urlTable = [
    ['', 'example.com', 'https://example.com'],
    ['', 'localhost:3000', 'http://localhost:3000'],
    ['', 'https://a.b/c', 'https://a.b/c'],
    ['', 'how tall is a giraffe', G('how tall is a giraffe')],
    ['', 'about:blank', 'about:blank'],
    ['', '127.0.0.1:8080/x', 'http://127.0.0.1:8080/x'],
    ['', 'javascript:alert(1)', G('javascript:alert(1)')],
    ['', 'someone@example.com', G('someone@example.com')],
    ['', 'word', G('word')],
    ['ui-06', 'https://example.com/a b', G('https://example.com/a b')],
    ['ui-06', 'swyr://settings please', G('swyr://settings please')],
    ['ui-06', 'http: is not secure', G('http: is not secure')],
    ['ui-27', 'example.com?x=1', 'https://example.com?x=1'],
    ['ui-27', 'example.com#f', 'https://example.com#f'],
    ['ui-27', 'example.com:8443/a?b=1#c', 'https://example.com:8443/a?b=1#c'],
    ['ui-27', '[::1]:8080', 'http://[::1]:8080'],
    ['ui-27', '[::1]:8080/x?y', 'http://[::1]:8080/x?y'],
    ['ui-27', 'line one\nline two', G('line one line two')],
    ['ui-15', 'bücher.example', 'https://' + idn('bücher.example')],
    ['ui-15', 'пример.испытание/путь', 'https://' + idn('пример.испытание') + '/путь'],
    ['ui-15', 'shop.xn--p1ai', 'https://shop.xn--p1ai'],
    ['ui-15', 'münchen.example:8080', 'https://' + idn('münchen.example') + ':8080']
  ]
  const urlRows = (tag) => {
    const bad = urlTable.filter(([t, input, want]) => t === tag && urlM.resolveInput(input) !== want).map(([, input, want]) => `${JSON.stringify(input)}: ${urlM.resolveInput(input)} (want ${want})`)
    assert.deepEqual(bad, [])
  }
  const S = { searchEngine: 'https://search.example/?q=%s', siteSearch: [{ keyword: 'ex', name: 'Example', urlTemplate: 'https://find.example/?q=%s' }] }

  await hunt('url: typed text the existing tests cover resolves as before', () => urlRows(''))

  await hunt('ui-06 typed text that starts with a scheme but has spaces in it is a search', () => {
    urlRows('ui-06')
    assert.equal(urlM.looksLikeUrl('https://example.com/a b'), false)
    assert.equal(urlM.resolveWithSettings('https://example.com/a b', S).kind, 'search')
    assert.equal(urlM.resolveWithSettings('https://example.com/a b', S).url, 'https://search.example/?q=https%3A%2F%2Fexample.com%2Fa%20b')
  })

  await hunt('ui-15 internationalized host names open as addresses, in punycode', () => {
    urlRows('ui-15')
    assert.ok(idn('bücher.example').startsWith('xn--'))
    // a look-alike name (a Cyrillic a) is sent and shown in punycode, never as the name it imitates
    const look = urlM.resolveInput('exаmple.com')
    assert.equal(look, 'https://' + idn('exаmple.com'))
    assert.ok(urlM.displayUrl(look).startsWith('xn--'), urlM.displayUrl(look))
  })

  await hunt('ui-27 query, fragment and IPv6 addresses open; line breaks and every %s in a search', () => {
    urlRows('ui-27')
    assert.equal(urlM.looksLikeUrl('example.com?x=1'), true)
    assert.equal(urlM.resolveWithSettings('example.com#f', S).kind, 'url')
    assert.equal(urlM.resolveWithSettings('[::1]:8080', S).url, 'http://[::1]:8080')
    assert.equal(urlM.resolveWithSettings('ex two\nlines', S).url, 'https://find.example/?q=two%20lines')
    assert.equal(urlM.searchUrl('a b', 'https://s.example/?q=%s&also=%s'), 'https://s.example/?q=a%20b&also=a%20b')
  })

  await hunt('hist180 one word with a colon and an @: a certain sign-in opens its host alone, an unsure one is held, others are searched for', () => {
    needs(urlM, 'typedSignIn')
    // the host with its port and path, and nothing of what stood before it
    const opened = [
      ['user:pass@192.168.1.1', 'http://192.168.1.1'],
      ['user:pass@192.168.1.1:8080/x', 'http://192.168.1.1:8080/x'],
      ['user:pass@example.com', 'https://example.com'],
      ['user:pass@example.com:8443/a', 'https://example.com:8443/a'],
      ['user:pa:ss@example.com', 'https://example.com'],
      ['user:pass@localhost:3000', 'http://localhost:3000'],
      ['user:pass@[::1]:8080/x', 'http://[::1]:8080/x'],
      ['user:pass@[fe80::1]', 'http://[fe80::1]'],
      ['user:pass@bücher.example/a', 'https://' + idn('bücher.example') + '/a'],
      ['user:pass@xn--bcher-kva.example', 'https://xn--bcher-kva.example'],
      [' user:pass@192.168.1.1\n', 'http://192.168.1.1'],
      // punctuation after it, quotes and brackets around it
      ['user:pass@192.168.1.1.', 'http://192.168.1.1'],
      ['user:pass@example.com!', 'https://example.com'],
      ['"user:pass@example.com".', 'https://example.com'],
      ['user:pass@example.com:8080.', 'https://example.com:8080'],
      ['user:pass@example.com...', 'https://example.com'],
      ['user:pass@example.com\u2026', 'https://example.com'],
      ['"user:pass@192.168.1.1/a"', 'http://192.168.1.1/a'],
      ['<user:pass@[::1]>,', 'http://[::1]'],
      ['\u201cuser:pass@example.com\u201d', 'https://example.com'],
      ['\u300cuser:pass@example.com\u300d', 'https://example.com'],
      // the path as it was typed, once the host is certain
      ['user:pass@example.com/a.', 'https://example.com/a.'],
      ['user:pass@example.com/\ufb01le', 'https://example.com/\ufb01le'],
      // wide and small signs
      ['user\uff1apass\uff20192.168.1.1', 'http://192.168.1.1'],
      ['user\ufe55pass\ufe6b192.168.1.1', 'http://192.168.1.1'],
      ['user:pass@\uff11\uff12\uff17.0.0.1', 'http://127.0.0.1'],
      // characters that take no room, the byte order mark too
      ['user:pass\ufeff@host.example', 'https://host.example'],
      ['us\u200ber\u200c:\u200dpass\u2060@host.example\ufeff', 'https://host.example'],
      // a scheme's name that is a user name here
      ['data:pass@host.example', 'https://host.example'],
      ['http:pass@host.example/a', 'https://host.example/a'],
      ['word:name@host.example', 'https://host.example']
    ]
    for (const [typed, url] of opened) {
      const r = urlM.resolveWithSettings(typed, S)
      assert.deepEqual([r.url, r.kind, r.signIn], [url, 'url', 'leftOut'], typed)
      assert.equal(urlM.resolveInput(typed), url, typed)
      assert.ok(!/pa:?ss|user/.test(JSON.stringify(r)), typed)
      assert.equal(urlM.isPlainSearchPhrase(typed), false, typed)
    }
    // neither opened nor searched for
    const held = [
      // more than one @, and / ? or # before it
      'user:p@ss.word?@nas', 'user:p@ss@example.com', 'user:p@ss/word@nas', 'me@mail.example:pass@nas.example', 'user:pass@example.com/@someone', 'user:1234#x@nas', 'user:pa?ss@example.com',
      // no host after it that swyr opens when it is typed alone: a single name, three numbers, a port or an address that is none, a query
      'user:pass@nas', 'user:pass@my_nas:5000/x', 'pkg:name@1.2.3', 'pkg:name@latest', 'user:pass@192.168.1.999', 'user:pass@192.168.1.1:', 'user:pass@example.com:99999', 'user:pass@fe80::1', 'user:pass@nas\\share', 'user:pass@example.com/x?y=1',
      'user:pass@', 'user:pass@!!', ':pass@example.com', 'user:@example.com', 'via:@someone', '12:30@cafe', 'img:tag@sha256:abc', '"user:pass@nas".', 'user\uff1apass\uff20nas',
      // a scheme that is not http or https in front
      'ftp://user:pass@host.example', '"ftp://user:pass@host.example".', 'ftp\uff1a//user:pass@host.example', 'x://@name', 'ssh://git@host', 'x-app://abc/options.html?e=a@b', 'fi\u200ble://user:pass@host.example',
      // text that would open as an address, were it not for the @ after a colon with no slash between them
      'jane.doe:2024?Secret@nas', 'host.example:8080?x=a@b', 'host.example/a:b@c', 'data:,a@b', 'about:blank#a@b', 'ssh://name@host.example', 'from:@name'
    ]
    for (const typed of held) {
      const r = urlM.resolveWithSettings(typed, S)
      assert.deepEqual(r, { url: '', kind: 'held', label: urlM.SIGN_IN_UNSURE }, typed)
      assert.equal(urlM.resolveInput(typed), '', typed)
      assert.equal(urlM.isPlainSearchPhrase(typed), false, typed)
    }
    // searched for as typed: white space in it, no colon before an @, a slash between the two
    for (const typed of ['someone@example.com', 'someone@example.com:8080', 'root@192.168.1.1', '@someone', '@someone:server.example', 'a@b', 'a @ b', 'what is a:b@c', 'a:b@c in a sentence', 'site:host.example/@name', 'site:host.example/@a/@b', 'nas:8080/@someone', 'inurl:/@a/b', 'ftp://files.example/x', '"http://host.example/a"', 'define:word', '16:9', 'user:pass\u00a0@host.example', 'name\u200c@host.example'])
      assert.deepEqual(urlM.resolveWithSettings(typed, S), { url: urlM.searchUrl(typed, S.searchEngine), kind: 'search', label: `Search for "${typed}"` }, typed)
    // addresses open as before: a slash between the colon and the @, and the schemes swyr opens
    for (const [typed, url] of [['localhost:3000/@fs/x', 'http://localhost:3000/@fs/x'], ['host.example:8080/a@b', 'https://host.example:8080/a@b'], ['jane.doe:12/ab@nas', 'https://jane.doe:12/ab@nas'], ['host.example/http://web.example/@name', 'https://host.example/http://web.example/@name'],
      ...['mailto:name@host.example', 'file:///tmp/a@b.txt', 'data:text/html,a@b', 'swyr://settings?a@b', 'view-source:https://host.example/a@b'].map((x) => [x, x])]) {
      assert.deepEqual(urlM.resolveWithSettings(typed, S), { url, kind: 'url', label: typed }, typed)
      assert.equal(urlM.resolveInput(typed), url, typed)
    }
    assert.deepEqual(urlM.resolveWithSettings('http://user:pass@host/', S), { url: 'http://user:pass@host/', kind: 'url', label: 'http://user:pass@host/', typed: 'http://user:pass@host/', signIn: 'kept' })
    // and an http or https address with an @ in it that stands in quotes or brackets is the one without them
    for (const [typed, url] of [['"http://user:pass@host.example"', 'http://user:pass@host.example'], ['<https://user:pass@host.example/a>.', 'https://user:pass@host.example/a'], ['"https://host.example/@name"', 'https://host.example/@name']]) {
      assert.deepEqual(urlM.resolveWithSettings(typed, S), urlM.resolveWithSettings(url, S), typed)
      assert.equal(urlM.resolveWithSettings(typed, S).url, url)
      assert.equal(urlM.resolveInput(typed), url)
      assert.equal(urlM.isPlainSearchPhrase(typed), false, typed)
    }
    // long text is judged quickly
    const from = performance.now()
    for (const typed of ['x:y' + '@'.repeat(200000), 'a:b@'.repeat(50000), '('.repeat(200000) + 'a:b@c' + ')'.repeat(200000), 'x:y@' + ':'.repeat(200000)]) assert.equal(urlM.resolveWithSettings(typed, S).kind, 'held')
    assert.ok(performance.now() - from < 2000, 'time taken')
  })

  await hunt('hist180 one word with a colon inside it asks for no suggestions, at any length', () => {
    for (const whole of ['admin:hunter2@192.168.1.1', 'admin\uff1ahunter2@192.168.1.1', 'admin\ufe55hunter2', 'admin:!hunter2', 'user:p@ss.word?@nas', '"admin:hunter2"', ':hunter2', 'ftp://user:pass@host.example', '"ftp://user:pa', 'admin:\ufeffhunter2', 'admin:\u200bhunter2']) {
      // (from the first character after the colon that is one to see)
      const from = whole.normalize('NFKC').search(/:[\u200b\ufeff]?[^\u200b\ufeff]/) + (/[\u200b\ufeff]/.test(whole) ? 3 : 2)
      for (let n = from; n <= whole.length; n++) assert.equal(urlM.isPlainSearchPhrase(whole.slice(0, n)), false, whole.slice(0, n))
    }
    for (const typed of ['ftp://user:pa', 'define:word', 'site:example.com', '12:30', '\u6620\u753b\uff1a\u4e88\u544a\u7de8', 'my login admin\uff1ahunter2 now']) assert.equal(urlM.isPlainSearchPhrase(typed), false, typed)
    for (const typed of ['admin', 'recipe:', 'Star Wars: Andor', 'site:example.com cats', 'time 12:30', 'define: word']) assert.equal(urlM.isPlainSearchPhrase(typed), true, typed)
  })

  await hunt('ui-08 a site on a two-part suffix (example.co.uk) keeps title words that only start like it', () => {
    const it = (title, url) => ({ id: 'x', kind: 'tab', section: 'today', title, url, customTitle: null, parentId: null })
    assert.deepEqual(opsM.rowLabel(it('Coffee guide - Cooking', 'https://www.example.co.uk/coffee')), { name: 'Coffee guide - Cooking', sub: null })
    assert.deepEqual(opsM.rowLabel(it('Weather today - Example', 'https://www.example.co.uk/w')), { name: 'Weather today', sub: null })
    assert.deepEqual(opsM.rowLabel(it('Docs - Example', 'https://docs.example.com.au/')), { name: 'Docs', sub: null })
    assert.deepEqual(opsM.rowLabel(it('Docs - Project', 'https://docs.example.com/')), { name: 'Docs - Project', sub: null })
  })

  await hunt('ui-09 space counts: a split is one tab, and notes, canvases and Live Folders are not tabs', () => {
    const base = { profileId: 'p', title: '', url: 'http://127.0.0.1/', customTitle: null, order: 0 }
    const i = (id, kind, section, parentId = null) => ({ ...base, id, kind, section, parentId, spaceId: 's' })
    const st = {
      items: [
        i('t1', 'tab', 'pinned'),
        i('sp', 'split', 'today'),
        i('p1', 'tab', 'today', 'sp'),
        i('p2', 'tab', 'today', 'sp'),
        i('n', 'note', 'today'),
        i('c', 'canvas', 'pinned'),
        i('lf', 'liveFolder', 'pinned'),
        i('lf1', 'tab', 'pinned', 'lf'),
        i('lf2', 'tab', 'pinned', 'lf'),
        i('f', 'folder', 'pinned'),
        i('t2', 'tab', 'pinned', 'f'),
        i('t3', 'tab', 'today'),
        { ...i('other', 'tab', 'today'), spaceId: 'o' }
      ]
    }
    assert.deepEqual(opsM.spaceCounts(st, 's'), { pinned: 2, today: 2, folders: 1 })
  })

  await hunt('ui-14 one or two Chinese, Japanese or Korean characters still match an open tab', () => {
    assert.deepEqual(rankM.queryTokens('東京'), ['東京'])
    assert.deepEqual(rankM.queryTokens('서울 go'), ['서울'])
    assert.equal(rankM.strongTabMatch('東京', '東京の天気', 'http://127.0.0.1/w'), true)
    assert.equal(rankM.strongTabMatch('go', 'Go docs', 'https://go.example'), false, 'two Latin letters still do not count')
  })

  // ----- finding pages by what is typed (shared/pageMatch.ts, main/history/rank.ts)
  const matchM = await load('../src/shared/pageMatch.ts')
  const histM = await load('../src/main/history/rank.ts')
  const stepsM = await load('../src/shared/steps.ts')
  const pagesM = await load('./fixtures/pages222.mjs')
  const DAY = 86_400_000
  const NOW = Date.UTC(2026, 11, 30, 12)
  const whole = (steps) => stepsM.inTime(steps, Infinity)
  const indexed = (visits) => {
    const index = new histM.HistoryIndex(visits, NOW)
    whole(index.build())
    return index
  }
  const ranked = (visits, query, limit = 20) => whole(histM.rankSteps([{ profileId: 'p', index: indexed(visits) }], query, limit, NOW))
  const page = (url, title, days = 1, n = 1) => Array.from({ length: n }, (_, k) => ({ url, title, visitedAt: NOW - (days + n - k) * DAY }))
  const byTime = (...lists) => lists.flat().sort((a, b) => a.visitedAt - b.visitedAt)
  const urls = (rows) => rows.map((r) => r.url.replace('https://', ''))

  await hunt('fuzzy222 each kind of query finds its page in a history of 60 sites, before any other', () => {
    const list = pagesM.visits(NOW)
    const wrong = []
    for (const [kind, query, first] of pagesM.QUERIES) {
      // (what is open in a tab or bookmarked is found by the same matcher, here among the rest)
      const own = [...pagesM.TABS, ...pagesM.BOOKMARKS]
      const text = (x) => matchM.pageText(`https://${x.host}${x.path}`, x.title, x.folder)
      const got = kind === 'an open tab' || kind === 'a bookmark' ? matchM.findPages(query, own, text).map(({ item }) => item.host + item.path) : urls(ranked(list, query))
      if (got[0] !== first) wrong.push(`${kind} "${query}": ${got.slice(0, 3).join(', ') || 'nothing'}`)
      if (new Set(got).size !== got.length) wrong.push(`${query}: a page twice`)
    }
    assert.deepEqual(wrong, [])
    assert.deepEqual(ranked(list, 'zzqq xvvj'), [])
    assert.deepEqual(ranked(list, 'bearing nothing-has-this'), [], 'each word has to match')
  })

  await hunt('fuzzy222 the start of a word comes before its middle, and a word as typed before one that is nearly it', () => {
    const list = byTime(page('https://thub.example/a', 'x', 1, 90), page('https://hub.example/a', 'x', 700))
    assert.deepEqual(urls(ranked(list, 'hub')), ['hub.example/', 'hub.example/a', 'thub.example/', 'thub.example/a'])
    // one exact page, visited once long ago, and a near one visited each day: only the exact one is there
    const near = byTime(page('https://a.example/lantern', 'x', 1, 90), page('https://b.example/lanterm', 'x', 700))
    assert.deepEqual(ranked(near, 'lanterm').map((r) => [r.url, r.loose]), [['https://b.example/lanterm', undefined]])
    assert.deepEqual(ranked(page('https://a.example/lantern', 'x'), 'lanterm').map((r) => r.loose), [true])
    // the classes one after the other
    const text = (t) => matchM.pageText('https://a.example/', t)
    assert.equal(matchM.pieceMatch(matchM.pieceOf('a%2f'), ['a%2f'], matchM.pageText('https://a.example/a%2Fb', '')).kind, matchM.PIECE)
    assert.ok(matchM.MIDDLE > matchM.PIECE && matchM.PIECE > matchM.TYPO)
    assert.deepEqual(matchM.findPages('lntr', ['l one n two t r', 'lantern report', 'lntx', 'xlntr', 'lntr'], text, { scattered: true }).map((x) => x.match.kind), [matchM.START, matchM.MIDDLE, matchM.TYPO, matchM.LETTERS, matchM.SCATTERED])
  })

  await hunt('fuzzy222 how recently and how often a page was visited decides among like matches, and typing it counts more', () => {
    const old = page('https://old.example/guide', 'Guide', 700, 3)
    const often = page('https://often.example/guide', 'Guide', 1, 20)
    const once = page('https://once.example/guide', 'Guide', 1)
    assert.deepEqual(urls(ranked(byTime(old, often, once), 'guide')), ['often.example/guide', 'once.example/guide', 'old.example/guide'])
    const typed = page('https://typed.example/guide', 'Guide', 1).map((v) => ({ ...v, typed: true }))
    assert.deepEqual(urls(ranked(byTime(typed, page('https://plain.example/guide', 'Guide', 1)), 'guide')), ['typed.example/guide', 'plain.example/guide'])
    const list = byTime(old, often, once, typed)
    for (let i = 0; i < 5; i++) assert.deepEqual(ranked(list, 'gui'), ranked(list, 'gui'), 'the same query, the same rows')
  })

  await hunt('fuzzy222 a page is there once, and the start page of a site whose host matches is offered', () => {
    const list = byTime(page('http://www.shop.example/sale', 'Sale', 9), page('https://shop.example/sale/', 'Sale', 2), page('https://shop.example/sale#', '', 1))
    const rows = ranked(list, 'sale')
    assert.deepEqual(rows.map((r) => [r.url, r.title, r.visitCount]), [['https://shop.example/sale#', 'Sale', 3]])
    assert.deepEqual(ranked(list, 'shop').map((r) => [r.url, r.visitCount]), [['https://shop.example/', 0], ['https://shop.example/sale#', 3]])
    assert.deepEqual(urls(ranked(byTime(list, page('https://shop.example/', 'Shop', 300)), 'shop')), ['shop.example/', 'shop.example/sale#'])
    assert.equal(ranked(page('file:///srv/shop/a.html', 'A'), 'shop').length, 1, 'a file has no start page')
    // of two profiles' lists too
    const two = whole(histM.rankSteps(['p', 'q'].map((profileId) => ({ profileId, index: indexed(page('https://a.example/x', 'Lantern')) })), 'lantern', 20, NOW))
    assert.equal(two.length, 1)
  })

  await hunt('fuzzy222 what does not match: numbers nearly the same, short words nearly the same, other letters', () => {
    const text = (t) => matchM.pageText('https://a.example/', t)
    const finds = (q, t) => matchM.findPages(q, [t], text).length === 1
    for (const [q, t] of [['issue 43', 'issue 42'], ['u705x', 'u705'], ['cat', 'cot'], ['male', 'table'], ['trn', 'lantern'], ['lgt', 'long story about nothing much today'], ['press-fits9', 'press fits']]) assert.equal(finds(q, t), false, `${q} in ${t}`)
    for (const [q, t] of [['tabel', 'table'], ['tabl', 'table'], ['tabble', 'table'], ['toble', 'table'], ['vldgr', 'vostrill ledgers'], ['ØRE', 'øre'], ['vostril.exmple', 'vostrill example']]) assert.equal(finds(q, t), true, `${q} in ${t}`)
    assert.equal(matchM.pageText('https://me:word@a.example/x', '').address, 'a.example/x', 'a password is not searched')
    assert.equal(finds('100%', '100% wool'), true, 'a % that encodes nothing')
  })

  await hunt('fuzzy222 a query that is a scheme or www. alone finds no page, in any list', () => {
    const list = pagesM.visits(NOW)
    for (const q of ['https://', 'http://', 'https:', 'http:', 'www.', 'https://www.', 'HTTPS://', ' https:// ']) {
      assert.deepEqual(ranked(list, q), [], q)
      assert.deepEqual(matchM.findPages(q, pagesM.TABS, (x) => matchM.pageText(`https://${x.host}${x.path}`, x.title), { scattered: true }), [], q)
    }
  })

  await hunt('fuzzy222 what is typed is found in one piece in the bar too: www, http, codes, a user name, the end of a long address or title', () => {
    const own = [
      ['https://www.ferndollop.example/a', 'x'],
      ['http://plain.example/b', 'x'],
      ['https://coded.example/caf%C3%A9%2Fmenu', 'x'],
      ['https://wren@named.example/', 'x'],
      [`https://long.example/${'x/'.repeat(4_000)}lastpart`, 'x'],
      ['https://titled.example/', `${'word '.repeat(900)}lastword`]
    ].flatMap(([url, title], i) => page(url, title, i + 1))
    const at = (q) => ranked(own, q).filter((h) => h.visitCount > 0).map((h) => own.findIndex((v) => v.url === h.url))
    for (const [q, want] of [['www', [0]], ['www.fern', [0]], ['s://www.fern', [0]], ['http://plain', [1]], ['p://plain', [1]], ['%C3%A9%2Fm', [2]], ['wren@', [3]], ['lastpart', [4]], ['X/x/lastpart', [4]], ['lastword', [5]], ['word lastw', [5]]]) assert.deepEqual(at(q), want, q)
    assert.equal(at('http').length, own.length)
    // one or two letters are not looked for in the scheme
    assert.deepEqual(at('ps'), [])
    // a page that has the words comes before one that has them only so
    assert.deepEqual(at('https').length, 5)
    assert.equal(urls(ranked([...page('https://b.example/https-guide', 'x', 400), ...page('https://c.example/', 'x', 1, 50)], 'https'))[0], 'b.example/https-guide')
    // in the lists of the Library and the Archive as well, there also a scheme alone
    const text = (v) => matchM.pageText(v.url, v.title)
    const found = (q) => matchM.findPages(q, own, text, { whole: (v) => `${v.title} ${v.url} folder` }).map((x) => own.indexOf(x.item))
    for (const [q, want] of [['http://', [1]], ['lastpart', [4]], ['lastword https://titled', [5]], [`${'word '.repeat(300)}lastword`, [5]]]) assert.deepEqual(found(q), want, q.slice(-20))
    assert.equal(found('https://').length, 5)
    assert.deepEqual(matchM.findPages('zq', [{ url: `https://a.example/${'x'.repeat(2_000)}z-q`, title: 'x' }], text, { scattered: true }).length, 1, 'letters in order past the first 500')
  })

  await hunt('fuzzy222 an index changed visit by visit gives the rows of one made anew', () => {
    let seed = 7
    const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n
    const url = () => `http${rnd(4) ? 's' : ''}://${rnd(3) ? '' : 'www.'}s${rnd(12)}.example/p${rnd(9)}${rnd(5) ? '' : '/'}`
    const visit = (i) => ({ url: url(), title: rnd(4) ? `Page ${rnd(30)}` : '', visitedAt: NOW - (3_000 - i) * 3_600_000, ...(rnd(20) ? {} : { typed: true }) })
    const list = Array.from({ length: 900 }, (_, i) => visit(i))
    const index = new histM.HistoryIndex(list, NOW)
    const build = index.build()
    let built = false
    for (let i = 900; i < 2_000; i++) {
      if (!built && i % 7 === 0) built = build.next().done
      const v = visit(i)
      list.push(v)
      index.added(v)
      if (rnd(3) === 0) index.changed(list.length - 1, v, () => (v.title = `Late ${rnd(30)}`))
      if (rnd(3) === 0) index.changed(list.length - 1, v, () => Object.assign(v, { url: url(), visitedAt: v.visitedAt + 60_000 }))
      if (list.length > 1_000) index.trimmed(list.splice(0, list.length - 1_000))
    }
    while (!built) built = build.next().done
    // (a page may stand under an address of an older visit once the newest one's was changed: http or https, www. or not)
    const rows = (x, q) => whole(histM.rankSteps([{ profileId: 'p', index: x }], q, 200, NOW)).map((h) => [matchM.pageKey(h.url), h.visitCount]).sort()
    for (const q of ['example', 's3', 'p4', 's11.example/p2']) assert.deepEqual(rows(index, q), rows(indexed(list), q), q)
  })

  await hunt('fuzzy222 a site with thousands of addresses, each visited a few times, does not stand in the way of the other pages', () => {
    const own = pagesM.visits(NOW)
    const flood = (url, title) => Array.from({ length: 15_000 }, (_, i) => ({ url: url(i % 5_000), title: title(i % 5_000), visitedAt: NOW - (15_000 - i) * 1_000 }))
    const wrong = []
    for (const [name, url] of [['one host', (i) => `https://flood.example/q/${i}`], ['a host for each', (i) => `https://h${i}.flood.example/q/`]]) {
      const index = indexed([...own, ...flood(url, (i) => `Qqq ${i}`)])
      const lists = [{ profileId: 'p', index }]
      whole(index.sort?.() ?? histM.rankSteps(lists, 'x', 1, NOW))
      for (const [kind, query, first] of pagesM.QUERIES) {
        if (kind === 'an open tab' || kind === 'a bookmark') continue
        const all = urls(whole(histM.rankSteps(lists, query, 20, NOW)))
        if (all[0] !== first) wrong.push(`${name}, ${kind} "${query}": ${all[0]}`)
        // the time out after 640 of the 5,000 pages
        const steps = histM.rankSteps(lists, query, 20, NOW)
        let r = steps.next()
        for (let i = 0; !r.done; i++) r = steps.next(i >= 40)
        if (urls(r.value)[0] !== first) wrong.push(`${name}, ${kind} "${query}", out of time: ${urls(r.value)[0]}`)
      }
    }
    assert.deepEqual(wrong, [])
    assert.equal(matchM.pieceOf('ab'.repeat(400)).text.length, 300, 'the query in one piece')
    // when all its pages match, and better, it has three of the rows until the others had theirs
    const lists = [{ profileId: 'p', index: indexed([...own, ...page('https://quiet.example/one', 'About a bearing', 90), ...flood((i) => `https://bearing.flood.example/${i}`, () => 'Bearing')]) }]
    const rows = urls(whole(histM.rankSteps(lists, 'bearing', 20, NOW)))
    assert.equal(rows.slice(0, 6).filter((u) => u.includes('flood.example')).length, 3, rows.slice(0, 6).join())
    assert.equal(rows.length, 20)
    assert.equal(new Set(rows).size, 20)
  })

  // the pages of the queries, each visited once 60 days ago, and one letter of the longest word of its title wrong
  const CHOSEN = [...new Set(pagesM.QUERIES.map(([, , first]) => first))].flatMap((first) => {
    const v = pagesM.visits(NOW).find((x) => x.url === `https://${first}`)
    if (!v) return []
    const word = v.title.toLowerCase().split(/[^\p{L}]+/u).sort((a, b) => b.length - a.length)[0]
    return [{ first, wrong: `${word.slice(0, 2)}q${word.slice(3)}`, visit: { url: v.url, title: v.title, visitedAt: NOW - 60 * DAY } }]
  })
  const FLOODS = [
    ['a dot after the host', (i) => `https://h${i}.flood.example./q/`],
    ['a hyphen before the host', (i) => `https://-h${i}.flood.example/q/`],
    ['a hyphen after the label', (i) => `https://h${i}-.flood.example/q/`],
    ['100 domains', (i) => `https://flood${i % 100}.example/q/${i}`],
    ['5,000 domains', (i) => `https://flood${i}.example/q/`]
  ]

  await hunt('fuzzy222 a page the person typed once 60 days ago, or bookmarked, is found before 5,000 addresses pages went to by themselves today', () => {
    const wrong = []
    assert.ok(CHOSEN.length > 10)
    for (const [name, url] of FLOODS)
      for (const how of ['typed', 'bookmarked']) {
        // (some of the 5,000 have the titles of the person's pages)
        const flood = Array.from({ length: 5_000 }, (_, i) => ({ url: url(i), title: i % 3 ? `Qqq ${i}` : CHOSEN[i % CHOSEN.length].visit.title, visitedAt: NOW - (5_000 - i) * 1_000 }))
        const lists = [{ profileId: 'p', index: indexed([...CHOSEN.map(({ visit }) => (how === 'typed' ? { ...visit, typed: true } : visit)), ...flood]) }]
        const own = how === 'typed' ? [] : CHOSEN.map(({ visit }) => visit.url)
        const queries = [...pagesM.QUERIES.filter(([kind]) => kind !== 'an open tab' && kind !== 'a bookmark'), ...CHOSEN.map(({ first, wrong }) => ['a letter of the title wrong', wrong, first])]
        for (const [kind, query, first] of queries)
          for (const ms of [Infinity, 0]) {
            const got = urls(stepsM.inTime(histM.rankSteps(lists, query, 20, NOW, own), ms))
            // (the start page of a site that was not visited may stand before the page)
            if (got.find((u) => u === first || !u.endsWith('.example/')) !== first) wrong.push(`${name}, ${how}, ${kind} "${query}", ${ms} ms: ${got.slice(0, 3).join(', ') || 'nothing'}`)
          }
      }
    assert.deepEqual(wrong, [])
  })

  await hunt('fuzzy222 bookmarks, tabs and favorites count as chosen, the tabs a Live Folder made do not', () => {
    needs(histM, 'chosenAddresses')
    const item = (id, url, more = {}) => ({ id, kind: 'tab', section: 'today', profileId: 'p', parentId: null, pinnedUrl: null, url, ...more })
    const items = [
      item('a', 'https://a.example/now'),
      item('b', 'https://b.example/moved', { section: 'pinned', pinnedUrl: 'https://b.example/', parentId: 'folder' }),
      item('c', 'https://c.example/', { section: 'favorites', pinnedUrl: 'https://c.example/' }),
      item('folder', '', { kind: 'folder' }),
      item('live', '', { kind: 'liveFolder', section: 'pinned' }),
      item('d', 'https://feed.example/1', { section: 'pinned', pinnedUrl: 'https://feed.example/1', parentId: 'live' }),
      item('e', 'https://other.example/', { profileId: 'q' })
    ]
    const bookmarks = [{ profileId: 'p', url: 'https://old.example/' }, { profileId: 'p', url: 'https://new.example/' }, { profileId: 'q', url: 'https://other.example/2' }]
    const own = histM.chosenAddresses(bookmarks, items, new Set(['p']))
    assert.deepEqual(own, ['https://a.example/now', 'https://b.example/', 'https://b.example/moved', 'https://c.example/', 'https://new.example/', 'https://old.example/'])
    // a page of the feed is found as any other, after one that is chosen
    const list = byTime(page('https://feed.example/1', 'Lantern', 1, 9), page('https://a.example/now', 'Lantern', 60))
    assert.deepEqual(urls(whole(histM.rankSteps([{ profileId: 'p', index: indexed(list) }], 'lantern', 20, NOW, own))), ['a.example/now', 'feed.example/1'])
  })

  await hunt('fuzzy222 50,000 pages the person chose leave time for the others, and those that weigh most are looked at first', async () => {
    const pad = 'xaexoxit'.repeat(200)
    // (each on its own day, so that they weigh differently, the last least)
    const list = Array.from({ length: 50_000 }, (_, i) => ({ url: `https://s${i}x.example/${pad}${i}`, title: `z${pad.slice(0, 900)}`, visitedAt: NOW - (i % 400) * DAY, typed: true }))
    list.push(...page('https://heavy.example/anvil', 'Anvil', 0, 30).map((v) => ({ ...v, typed: true })), ...page('https://often.example/lantern', 'Lantern', 0, 20))
    const lists = [{ profileId: 'p', index: indexed(byTime(list)) }]
    const own = list.slice(0, 20_000).map((v) => v.url)
    for (const [query, first] of [['lantern', 'often.example/lantern'], ['anvil', 'heavy.example/anvil']])
      for (let i = 0; i < 3; i++) {
        const from = performance.now()
        const rows = await new stepsM.Turns(setImmediate).run(histM.rankSteps(lists, query, 20, NOW, own), stepsM.SEARCH_MS)
        if (process.env.FUZZY222_TOLD) console.log(`50,000 chosen, ${query}: ${(performance.now() - from).toFixed(1)} ms`)
        assert.equal(urls(rows)[0], first, `${query}, ${i + 1}`)
      }
    // a newer question ends the search in its first pages
    let asked = 0
    const steps = histM.rankSteps(lists, 'zzzz', 20, NOW, own)
    assert.equal(await new stepsM.Turns(setImmediate).run(steps, Infinity, () => ++asked < 3), undefined)
    assert.equal(asked, 3)
  })

  await hunt('fuzzy222 visits of one day count once, and two sorts at a time give the order of one', () => {
    const burst = Array.from({ length: 400 }, (_, i) => ({ url: 'https://burst.example/guide', title: 'Guide', visitedAt: NOW - i * 1_000 })).reverse()
    assert.deepEqual(urls(ranked(byTime(page('https://days.example/guide', 'Guide', 1, 3), burst), 'guide')), ['days.example/guide', 'burst.example/guide'])
    const list = byTime(burst, ...Array.from({ length: 400 }, (_, i) => page(`https://${i % 2 ? 'one' : `s${i}`}.example/${i}`, 'x', 1 + (i % 40))))
    const index = indexed(list)
    const [a, b] = [index.sort(), index.sort()]
    let [x, y] = [a.next(), b.next()]
    while (!x.done || !y.done) {
      if (!x.done) x = a.next()
      if (!y.done) y = b.next()
    }
    const keys = (pages) => pages.map((p) => p.key)
    assert.deepEqual(keys(x.value), keys(whole(indexed(list).sort())))
    assert.deepEqual(keys(y.value), keys(x.value))
  })

  await hunt('fuzzy222 a site has three history rows before those of other sites, whatever its hosts look like, and the rest where there is room', () => {
    needs(histM, 'siteOf')
    needs(rankM, 'sitesInTurn')
    for (const [host, site] of [['www.a.example', 'a.example'], ['a.example.', 'a.example'], ['x.a.example..', 'a.example'], ['-x.a.example', 'a.example'], ['x-.a.example:8080', 'a.example'], ['a.shop.co.uk', 'shop.co.uk'], ['127.0.0.1:80', '127.0.0.1'], ['[::1]:80', '[::1]'], ['localhost', 'localhost'], ['', '']]) assert.equal(histM.siteOf(host), site, host)
    const hosts = ['a.example', 'a.example.', '-x.a.example', 'x-.a.example', 'www.a.example', 'y.a.example']
    const list = byTime(...hosts.map((h, i) => page(`https://${h}/lantern/${i}`, 'Lantern', 1 + i)), page('https://b.example/lantern', 'Lantern', 300), ...[1, 2, 3, 4].map((i) => page(`file:///srv/lantern/${i}`, 'Lantern', 500)))
    const shown = (visits) => rankM.sitesInTurn(ranked(visits, 'lantern')).map((r) => r.site)
    assert.deepEqual(shown(list).slice(0, 8).sort(), ['', '', '', '', 'a.example', 'a.example', 'a.example', 'b.example'])
    assert.deepEqual(shown(list).slice(8), ['a.example', 'a.example', 'a.example'])
    // the five rows of the bar: five pages of one site and nothing else, then with two of other sites, older
    const five = hosts.slice(0, 5).map((h, i) => page(`https://${h}/lantern/${i}`, 'Lantern', 1 + i))
    assert.deepEqual(shown(byTime(...five)).slice(0, 5), Array(5).fill('a.example'))
    const others = ['b.example', 'c.example'].map((h, i) => page(`https://${h}/lantern`, 'Lantern', 300 + i))
    assert.deepEqual(shown(byTime(...five, ...others)).slice(0, 5), ['a.example', 'a.example', 'a.example', 'b.example', 'c.example'])
    // also where the rows are given in another order (some are taken out before)
    assert.deepEqual(rankM.sitesInTurn(['a', 'a', 'a', 'a', 'a', 'b', 'c'].map((site) => ({ site }))).slice(0, 5).map((r) => r.site), ['a', 'a', 'a', 'b', 'c'])
  })

  await hunt('fuzzy222 bookmarks and closed tabs: the newest are looked at first, all of them when it goes on in slices, and first letters of words count', async () => {
    const list = Array.from({ length: 5_000 }, (_, i) => ({ url: `https://a.example/${i}`, title: `Entry ${i}` }))
    list.push({ url: 'https://b.example/', title: 'Lantern repair' })
    const text = (b) => matchM.pageText(b.url, b.title)
    const titlesOf = (found) => found.map((x) => x.item.title)
    // with no time only the first is looked at: the newest
    assert.deepEqual(titlesOf(matchM.findPages('lantern', list, text, { scattered: true, newestLast: true }, 0)), ['Lantern repair'])
    assert.deepEqual(titlesOf(matchM.findPages('lantern', list, text, { scattered: true }, 0)), [])
    // in slices all are
    for (const q of ['lantern', 'lanturn']) assert.deepEqual(titlesOf(await new stepsM.Turns(setImmediate).run(matchM.findSteps(q, list, text))), ['Lantern repair'], q)
    const titles = ['Offers', 'Leaf sorter', 'Big fast sorter', 'Fast sorter'].map((title) => ({ url: 'https://a.example/', title }))
    assert.deepEqual(matchM.findPages('fs', titles, text, { scattered: true }).map((x) => x.item.title), ['Fast sorter', 'Big fast sorter', 'Offers', 'Leaf sorter'])
    // the overview of open tabs: a scheme alone
    assert.equal(matchM.findPages('https://', titles, text, { scattered: true, whole: (x) => matchM.wholeText(x.title, x.url, '') }).length, 4)
  })

  await hunt('fuzzy222 punctuation, and scripts other than Latin', () => {
    const text = (t) => matchM.pageText('https://a.example/', t)
    const kinds = (q, t) => matchM.findPages(q, [t], text, { scattered: true }).map((x) => x.match.kind)[0] ?? 0
    // what is left of "c++" is one letter, which is in most titles
    for (const q of ['c++', 'c#', '.c', 'a.b', '&&', '...', '(c)', '++', 'c/c++', '-', 'x-ray+']) for (const t of ['Cold cellar plans', 'Baked cabbage', 'Xylophone relay']) assert.equal(kinds(q, t), 0, `${q} in ${t}`)
    assert.equal(kinds('c++', 'Notes on C++ templates'), matchM.START)
    // Chinese and Japanese: as typed or not at all, as one character is a word
    assert.equal(kinds('提灯', '青い提灯の店'), matchM.START)
    for (const q of ['提灯屋', '青提灯店舗', '青い提打の店', '灯']) assert.equal(matchM.looseMatch(matchM.queryWords(q), text('青い提灯の書店')) !== null, q === '灯', q)
    // Korean: whole syllables; one of four wrong, not one of two
    assert.equal(kinds('파란 등불', '작은 등불 파란 집'), matchM.START)
    assert.equal(kinds('등대', '등불'), 0)
    assert.equal(kinds('파란등대', '파란등불'), matchM.TYPO)
    // Hindi: a vowel sign belongs to its letter, so a word with another sign has another letter there
    assert.equal(kinds('दीपक', 'नीला दीपक'), matchM.START)
    assert.equal(kinds('दापक', 'नीला दीपक'), 0, 'three letters, one wrong')
    assert.equal(kinds('कीताबघर', 'किताबघर'), matchM.TYPO)
    // Russian and Greek go by the same rules as Latin letters
    assert.equal(kinds('фанарь', 'Синий фонарь'), matchM.TYPO)
    assert.equal(kinds('φανρι', 'Μπλε φανάρι'), matchM.TYPO)
    assert.equal(kinds('фнрь', 'Синий фонарь'), matchM.LETTERS)
  })

  await hunt('fuzzy222 bookmarks, closed tabs and the list of all open tabs are found by two letters that come in order', () => {
    const list = [...pagesM.BOOKMARKS, ...pagesM.TABS]
    const found = (q, scattered = true) => matchM.findPages(q, list, (x) => matchM.pageText(`https://${x.host}${x.path}`, x.title, x.folder), { scattered }).map((x) => x.item.title)
    for (const [q, title] of [['fs', 'Feeds and speeds chart'], ['ku', 'Kiln setup sheet'], ['tr', 'Turbine team room'], ['hf', 'Hourly forecast'], ['https', 'Kiln setup sheet']]) {
      assert.ok(found(q).includes(title), q)
      assert.ok(!found(q, false).includes(title), `${q}: by its letters only`)
    }
    assert.equal(matchM.findPages('fs', ['Feeds and speeds', 'offshore'], (t) => matchM.pageText('https://a.example/', t), { scattered: true })[0].item, 'offshore', 'as typed comes first')
  })

  await hunt('fuzzy222 the History page: each word in any order, newest first, loose only when nothing has the words', () => {
    const list = [{ profileId: 'p', visits: pagesM.visits(NOW) }]
    const search = (lists, q, limit, dedupe) => whole(histM.searchSteps(lists, q, limit, dedupe, new histM.PageTexts()))
    const found = (q, dedupe = true) => search(list, q, 3000, dedupe)
    assert.deepEqual(urls(found('press bearing')), ['machinist.example/bearing/press-fits', 'oldforum.example/thread/bearing-press'])
    assert.equal(found('press bearing', false).length, 12, 'each visit')
    assert.deepEqual(urls(found('lasogna')), ['www.ferndollop-kitchen.example/recipes/lasagna'])
    assert.equal(found('', false).length, list[0].visits.length)
    // the text in one piece is found wherever it was before: the scheme, www. and codes too
    for (const q of ['https', 'https://', 'www', 'www.', 'tps://www.fern', 'caf%C3%A9']) {
      const own = [...list[0].visits, { url: 'https://a.example/caf%C3%A9', title: 'x', visitedAt: NOW }]
      const has = own.filter((v) => `${v.url}\n${v.title}`.toLowerCase().includes(q.toLowerCase())).length
      assert.ok(has > 0)
      assert.equal(search([{ profileId: 'p', visits: own }], q, 3000, false).length, has, q)
    }
    // one address with a title for each visit: each visit by its own, and its text made once
    const many = Array.from({ length: 300 }, (_, i) => ({ url: 'https://turns.example/', title: `Turn ${i % 100}`, visitedAt: NOW + i }))
    assert.equal(search([{ profileId: 'p', visits: many }], 'turn 42', 3000, false).length, 3)
    const texts = new histM.PageTexts()
    const made = many.map((v) => texts.of(v))
    assert.ok(new Set(made).size === 100 && many.every((v, i) => texts.of(v) === made[i]))
    const rows = found('brindlecode', false)
    assert.ok(rows.length === 23 && rows.every((r, i) => !i || rows[i - 1].visitedAt >= r.visitedAt))
  })

  await hunt('fuzzy222 pages that match come before the live suggestions, and Search stays first', () => {
    assert.deepEqual(rankM.sectionOrder('lasagna', 'search', false, true).slice(0, 5), ['search', 'tab', 'bookmark', 'history', 'suggestion'])
    assert.deepEqual(rankM.sectionOrder('lasagna', 'search', true, true).slice(0, 5), ['tab', 'search', 'bookmark', 'history', 'suggestion'])
    assert.deepEqual(rankM.sectionOrder('how to make lasagna', 'search', true, true).slice(0, 2), ['search', 'tab'])
    for (const strong of [false, true]) assert.deepEqual([...rankM.sectionOrder('a b', 'search', strong, true)].sort(), [...rankM.sectionOrder('a b', 'search', strong)].sort())
  })

  // (bounds many times what they take, for a busy machine)
  const median = (fn, n = 5) => {
    const took = Array.from({ length: n }, () => {
      const from = performance.now()
      fn()
      return performance.now() - from
    }).sort((a, b) => a - b)
    return took[n >> 1]
  }

  await hunt('fuzzy222 a title or a query of thousands of the same letters takes 40 ms at most, as the median of three runs', () => {
    const a = (n) => 'a'.repeat(n)
    const titles = [a(10_000), `${a(9_999)}b`, 'a '.repeat(5_000), 'aaaaaaaab '.repeat(1_000), 'ab'.repeat(5_000), `${a(200)} ${a(199)}b ${a(5_000)}`, '\u0301'.repeat(10_000), 'और'.repeat(5_000)]
    const queries = [a(5_000), `${a(24)}`, `${a(20)}b`, `b${a(30)}`, `${a(299)}b`, 'aaaaaaaa'.repeat(3), `${a(9)}b ${a(10)}b ${a(11)}b ${a(12)}b ${a(13)}b ${a(14)}b`, 'ab'.repeat(2_500), 'a '.repeat(2_500), '%'.repeat(5_000), '\u0301'.repeat(5_000), 'c+'.repeat(2_500), 'और'.repeat(12)]
    const slow = []
    for (const title of titles)
      for (const q of queries) {
        const url = `https://a.example/${title.replaceAll(' ', '%20')}`
        const ms = median(() => matchM.findPages(q, [0], () => matchM.pageText(url, title), { scattered: true }), 3)
        const page = median(() => whole(histM.searchSteps([{ profileId: 'p', visits: [{ url, title, visitedAt: NOW }] }], q, 10, false, new histM.PageTexts())), 3)
        if (ms > 40 || page > 40) slow.push(`${title.slice(0, 12)} by ${q.slice(0, 12)}: ${ms.toFixed(1)} and ${page.toFixed(1)} ms`)
      }
    assert.deepEqual(slow, [])
    assert.ok(matchM.queryWords(a(5_000))[0].length <= matchM.QUERY_MAX && matchM.queryWords('a b c d e f g h i j k l m n o').length === matchM.WORDS_MAX)
    const long = matchM.pageText(`https://a.example/${a(9_000)}`, a(10_000))
    assert.ok(long.title.length <= matchM.TITLE_MAX + 101 && long.address.length <= matchM.ADDRESS_MAX)
    // a long word is found as indexOf finds it
    for (const [t, w] of [['aaaaaaaaaaab', 'aaaaaaaaab'], ['abcabcabcabcabd', 'abcabcabcabd'], ['xxabcdefghij', 'abcdefghij'], ['abcdefgh', 'abcdefghij']]) assert.equal(matchM.hasAsTyped(w, t), t.includes(w), `${w} in ${t}`)
  })

  await hunt('fuzzy222 the bar connects ahead for a page row only where one stood with the suggestions first', () => {
    const before = rankM.sectionOrder('a', 'search', false)
    const kinds = ['search', 'bookmark', 'history', 'history', 'suggestion', 'suggestion', 'command']
    const may = (list, order = before) => list.map((_, i) => rankM.pageStoodThere(list, i, order))
    assert.deepEqual(may(kinds), [true, false, false, true, true, true, true])
    assert.deepEqual(may(['search', 'history', 'history']), [true, true, true], 'no suggestions')
    assert.deepEqual(may(['url', 'search', 'bookmark', 'history'], rankM.sectionOrder('a.example', 'url', false)), [true, true, true, true])
    assert.deepEqual(may(['tab', 'search', 'history', 'suggestion'], rankM.sectionOrder('a', 'search', true)), [true, true, false, true])
  })

  // hostile sets, each with its searches: [what, its steps, the time its slices may take together]
  const TWELVE = 'xa ae ex xo ox xi it ax tx aex exo oxi'
  const manyPages = () => {
    const pad = (i) => 'xaexoxit'.repeat(300).slice(i % 8, 1_900 + (i % 8))
    const list = Array.from({ length: 50_000 }, (_, i) => ({ url: `https://s${i}x.example/${pad(i)}${i}`, title: `z${pad(i + 3).slice(0, 1_000)}`, visitedAt: NOW - (50_000 - i) * 300_000 }))
    // (some addresses are far longer still)
    for (let i = 5; i < list.length; i += 25) list[i].url = `https://s${i}x.example/${'xaexoxit'.repeat(2_500)}${i}`
    // (pages of the person's own among them, long ago, visited often)
    list.splice(100, 5, ...page('https://lantern.example/axe', 'Lantern axe', 100, 5))
    return list
  }
  const textOf = (v) => matchM.pageText(v.url, v.title)
  const manySearches = (list, index) => {
    const lists = [{ profileId: 'p', visits: list }]
    const own = list.slice(-20_000)
    return [
      ['index', () => new histM.HistoryIndex(list, NOW).build()],
      ...['a', 'x', TWELVE, 'aexo exox oxit xaex itxa txae xoxi exoxi aexox oxitx itxae xitxa', 'xaexoxat xaexoyit', 'xaexoxit'.repeat(30), 'https://s', 'zzzz', 'lantern'].flatMap((q) => [
        [`key ${q.slice(0, 12)}`, () => histM.rankSteps([{ profileId: 'p', index }], q, 20, NOW), stepsM.SEARCH_MS],
        [`History page ${q.slice(0, 12)}`, () => histM.searchSteps(lists, q, 3000, false, new histM.PageTexts()), stepsM.PAGE_SEARCH_MS]
      ]),
      ['History page, nothing typed', () => histM.searchSteps(lists, '', 3000, true, new histM.PageTexts()), stepsM.PAGE_SEARCH_MS],
      ...['a', TWELVE, 'zzzz'].map((q) => [`Archive and Library ${q.slice(0, 12)}`, () => matchM.findSteps(q, own, textOf, { scattered: true, whole: (v) => `${v.title} ${v.url}` })])
    ]
  }
  const longPages = () => {
    const tail = 'a'.repeat(2_000_000)
    const list = Array.from({ length: 64 }, (_, i) => ({ url: `https://long.example/${tail}${i + 10}`, title: tail.slice(0, 4_000), visitedAt: NOW - (64 - i) * 1_000 }))
    // (as a navigation or the file gives them: in one piece in memory)
    for (const v of list) v.url = JSON.parse(JSON.stringify(v.url))
    return list
  }
  const longSearches = (list, index) => [
    ['index', () => new histM.HistoryIndex(list, NOW).build()],
    ...[`${'a'.repeat(200)}b`, 'aaaaaaaab', 'z/z', Array.from({ length: 75 }, (_, i) => `aa${String.fromCharCode(97 + (i % 26))}`).join('.'), 'a '.repeat(12)].flatMap((q) => [
      [`key ${q.slice(0, 10)}`, () => histM.rankSteps([{ profileId: 'p', index }], q, 20, NOW)],
      [`History page ${q.slice(0, 10)}`, () => histM.searchSteps([{ profileId: 'p', visits: list }], q, 3000, true, new histM.PageTexts())],
      [`Archive and Library ${q.slice(0, 10)}`, () => matchM.findSteps(q, list, textOf, { scattered: true, whole: (v) => matchM.wholeText(v.title, v.url, '') })]
    ])
  ]

  // how much is looked at from one look at the clock to the next, whatever the machine: pages and addresses, and
  // characters of their texts. Counted by the code (steps.ts looked) are the making of a page's text, the going over a text
  // for a word (pageMatch.ts place, inOrder, oneOff and lettersIn), the taking of the words and initials from one and the
  // making of a key of a chosen address (rank.ts); here, each reading of a visit's address, as a key. Not counted are,
  // among others, the short checks of a word against a site's name and against the start of a title or of its initials,
  // the lowercasing and copying of a text before it is looked through, the copy of the list and the one sorting of the
  // rows at the end.
  // The numbers are what the searches come to on these sets, and a little more; other sets can come to more
  const A_STEP_AT_MOST = { 'Archive and Library': [2, 62_000], 'own lists': [1, 41_000], index: [16, 65_000], key: [80, 27_000], 'History page': [20, 70_000] }
  await hunt('fuzzy222 from one look at the clock to the next no search looks at more than a fixed number of pages and characters, on the same hostile sets', () => {
    const { looked, ITEMS, CHARS } = stepsM
    const now = () => ({ items: looked[ITEMS], chars: looked[CHARS] })
    const read = { items: 0, chars: 0 }
    /** (of an address longer than this much, no more is read for a key: query.ts TOLD_BY) */
    const KEY = 16_000
    class Read {
      #url
      constructor({ url, title, visitedAt }) {
        this.#url = url
        this.title = title
        this.visitedAt = visitedAt
      }
      get url() {
        read.items++
        read.chars += Math.min(this.#url.length, KEY)
        return this.#url
      }
    }
    const over = []
    const seen = {}
    const short = []
    // out: the search is told from its start that its time is out
    const check = (what, steps, out, least) => {
      const most = { items: 0, chars: 0 }
      const start = [now(), { ...read }]
      for (let done = false; !done; ) {
        const before = [now(), { ...read }]
        done = steps.next(out).done
        const after = now()
        for (const k of ['items', 'chars']) most[k] = Math.max(most[k], after[k] - before[0][k] + read[k] - before[1][k])
      }
      // (a search with all the time it wants goes over the whole set: the counting has to show that)
      if (!out) {
        const counted = { pages: now().items - start[0].items, chars: now().chars - start[0].chars, reads: read.items - start[1].items, keys: read.chars - start[1].chars }
        for (const [k, n] of Object.entries(least)) if (!(n > 0 && counted[k] >= n)) short.push(`${what}: ${k} ${counted[k]}, under ${n}`)
      }
      if (process.env.FUZZY222_TOLD) console.log(`step ${what}${out ? ', out of time' : ''} items ${most.items} characters ${most.chars}`)
      const kind = Object.keys(A_STEP_AT_MOST).find((k) => what.startsWith(k))
      const [items, chars] = A_STEP_AT_MOST[kind]
      if (most.items > items || most.chars > chars) over.push(`${what}: ${most.items} pages, ${most.chars} characters in one step, over ${items} or ${chars}`)
      seen[kind] = [Math.max(seen[kind]?.[0] ?? 0, most.items), Math.max(seen[kind]?.[1] ?? 0, most.chars)]
    }
    for (const [set, searches] of [[manyPages(), manySearches], [longPages(), longSearches]]) {
      const list = set.map((v) => new Read(v))
      const index = indexed(list)
      const all = searches(list, index)
      const addresses = set.slice(0, 5_000).map((v) => v.url)
      all.push(['key, with chosen addresses', () => histM.rankSteps([{ profileId: 'p', index: indexed(list) }], 'zzzz', 20, NOW, addresses)])
      for (const q of ['a', TWELVE, 'zzzz']) all.push([`own lists ${q.slice(0, 12)}`, () => matchM.findSteps(q, list.slice(-20_000), textOf, { scattered: true, newestLast: true }, true)])
      const sum = (of, n) => of.reduce((all, v) => all + n(v), 0)
      const keys = (of) => sum(of, (v) => Math.min(v.url.length, KEY))
      const titles = (of) => sum(of, (v) => Math.min(v.title.length, matchM.TITLE_MAX))
      const texts = (of) => titles(of) + sum(of, (v) => Math.min(v.url.length, matchM.ADDRESS_MAX))
      // (long addresses that are the same for their first 16,000 characters, and as long, are one page)
      const once = [...index.byKey.values()]
      const last = set.slice(-20_000)
      /** the least that one pass over the set for this search is */
      const leastOf = (what) => {
        // (each host starts with an s: nothing else of the page is looked at)
        if (what === 'key https://s') return { pages: once.length }
        if (what.startsWith('key')) return { pages: once.length, chars: titles(once) }
        if (what === 'History page, nothing typed') return { reads: set.length, keys: keys(set) }
        if (what.startsWith('History page') || what === 'index') return { reads: set.length, keys: keys(set), chars: texts(once) }
        return { reads: last.length, chars: texts(last) }
      }
      for (const [what, steps] of all) for (const out of [false, true]) check(what, steps(), out, leastOf(what))
    }
    for (const [kind, [items, chars]] of Object.entries(seen)) console.log(`fuzzy222 most in one step, ${kind}: ${items} pages (at most ${A_STEP_AT_MOST[kind][0]}), ${chars} characters (at most ${A_STEP_AT_MOST[kind][1]})`)
    assert.deepEqual(over, [])
    assert.deepEqual(short, [], 'the counting')
  })

  // the most work in one go (the check above has run the same searches before, and an index was made before the timed
  // ones), as time this thread was at work: the clock also counts the time the machine gave to others or slept (a slice of
  // 4 ms of work was seen to take 156 ms by it). That time is told, not checked. The engine clears up its memory whenever
  // it likes, which with its helper threads off took more than 50 ms: what it says it took of that within a slice is told
  // by itself, and the rest of the slice is checked.
  // The searches that go in slices are run five times, and the longest slice of each run is taken. The check fails when the
  // shortest of those five is over the bound (STRETCH): when each run had a slice over it. The bar's own lists are run once,
  // in one go, against OWN_LISTS, and a change of the index once, against STRETCH. A long slice in one to four of the runs does not fail it. On
  // a machine that is shared or briefly held up a slice can be long by time that was not the search's, which this thread
  // cannot tell from its own; what is too long in some runs only, by the search's own doing, is not found here either
  const STRETCH = 30
  const OWN_LISTS = 60
  const { PerformanceObserver } = await import('node:perf_hooks')
  const atWork = (fn) => {
    const [cpu, from] = [process.threadCpuUsage(), performance.now()]
    fn()
    const to = performance.now()
    const used = process.threadCpuUsage(cpu)
    return { work: (used.user + used.system) / 1000, from, to }
  }
  /**
   * a slice apart from the pauses (from, to; in order) in which the engine cleared up. No script runs in a pause, so the
   * slice's own work is at most its time by the clock without them, and at most the time the thread was at work. (The
   * pauses are by the clock, and the thread may have waited in one: they are not taken off the time it was at work)
   */
  const apart = ({ work, from, to }, pauses) => {
    // (one can lie within another: no time is taken off twice)
    let [gc, till] = [0, from]
    for (const [start, end] of pauses) {
      if (end <= till || start >= to) continue
      gc += Math.min(to, end) - Math.max(till, start)
      till = Math.min(to, end)
    }
    return { own: Math.min(work, Math.max(0, to - from - gc)), gc, work, clock: to - from }
  }
  /** runs fn(note), which notes what atWork gives; for each of those the clearing up within it and the work without that */
  const cleared = async (fn) => {
    const pauses = []
    const take = (entries) => pauses.push(...entries.map((e) => [e.startTime, e.startTime + e.duration]))
    const seen = new PerformanceObserver((l) => take(l.getEntries()))
    seen.observe({ entryTypes: ['gc'] })
    const noted = []
    await fn((slice) => noted.push(slice))
    // (the engine's notes come with the next turns of the loop; one that did not come would leave its time in the work)
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
    take(seen.takeRecords())
    seen.disconnect()
    pauses.sort((a, b) => a[0] - b[0])
    return noted.map((slice) => apart(slice, pauses))
  }
  const worst = { own: 0, least: 0, gc: 0 }
  const most = (slices, k) => slices.reduce((n, x) => Math.max(n, x[k]), 0)
  /** runs: the slices of each. What is over the bound: the longest slice of the run in which that is shortest */
  const judged = (what, runs, bound) => {
    const [gc, work, clock] = ['gc', 'work', 'clock'].map((k) => most(runs.flat(), k))
    const each = runs.map((slices) => most(slices, 'own'))
    const least = Math.min(...each)
    const all = each.map((n) => n.toFixed(1)).join(', ')
    if (bound === STRETCH) [worst.own, worst.least, worst.gc] = [Math.max(worst.own, ...each), Math.max(worst.least, least), Math.max(worst.gc, gc)]
    if (process.env.FUZZY222_TOLD) console.log(`${what} clock ${clock.toFixed(1)} work ${work.toFixed(1)} clearing up ${gc.toFixed(1)} without it ${all}`)
    return least > bound ? [`${what}: over ${bound} ms in each run, the longest slices ${all} ms without the clearing up (${gc.toFixed(1)} ms at most)`] : []
  }
  const stretches = async (steps, ms) => {
    const rows = []
    const runs = []
    for (let i = 0; i < 5; i++)
      runs.push(
        await cleared(async (note) => {
          rows.push(await new stepsM.Turns((fn) => setImmediate(() => note(atWork(fn)))).run(steps(), ms))
        })
      )
    return { runs, rows }
  }
  const tellWorst = () => console.log(`fuzzy222 longest slice so far, without the clearing up: ${worst.own.toFixed(1)} ms in any run, ${worst.least.toFixed(1)} ms in the best run of a search (at most ${STRETCH}); longest clearing up within one ${worst.gc.toFixed(1)} ms`)

  /** fn(history) with the history of a profile p read from a file with this text, in a folder of its own */
  const withHistoryFile = async (text, fn) => {
    const { registerHooks } = await import('node:module')
    // (History.ts reads the file; what it has from the rest of the app is not needed here)
    const none = 'data:text/javascript,export const app = { on: () => undefined }; export const profileOf = () => null; export const onQuitCleanup = () => undefined'
    const hooks = registerHooks({
      resolve: (what, context, next) =>
        context.parentURL?.endsWith('/history/History.ts') && ['electron', '../profiles/Profiles', '../util/QuitCleanup'].includes(what) ? { url: none, shortCircuit: true } : next(what, context)
    })
    const { History } = await import('../src/main/history/History.ts').finally(() => hooks.deregister())
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fuzzy222-'))
    const file = path.join(dir, 'p.json')
    fs.writeFileSync(file, text)
    const history = new History(dir)
    try {
      await fn(history, file)
    } finally {
      // (nothing is written after the folder is gone)
      history.flush()
      for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f))
      fs.rmdirSync(dir)
    }
  }

  await hunt('fuzzy222 a history with an entry that has no title and one that has no address is searched by the History page and by the command bar', async () => {
    const visits = [
      { url: 'https://garden.example/', title: 'Garden', visitedAt: NOW - 5_000 },
      { url: 'https://lantern.example/a', visitedAt: NOW - 4_000 },
      { title: 'Lantern with no address', visitedAt: NOW - 3_000 },
      { url: 'https://number.example/', title: 7, visitedAt: NOW - 2_000 },
      { url: 'https://bridge.example/', title: 'Lantern bridge', visitedAt: NOW - 1_000 }
    ]
    await withHistoryFile(JSON.stringify(visits), async (history) => {
      const [bridge, number, lantern, garden] = ['https://bridge.example/', 'https://number.example/', 'https://lantern.example/a', 'https://garden.example/']
      for (const dedupe of [true, false]) {
        const page = async (query) => (await history.query({ query, profiles: 'p', dedupe })).map((r) => [r.url, r.title])
        assert.deepEqual(await page(''), [[bridge, 'Lantern bridge'], [number, '7'], [lantern, ''], [garden, 'Garden']])
        assert.deepEqual(await page('lantern'), [[bridge, 'Lantern bridge'], [lantern, '']])
      }
      assert.deepEqual(await history.suggest('', 20, 'p'), [])
      assert.deepEqual((await history.suggest('lantern', 20, 'p')).map((r) => [r.url, r.title]).sort(), [[bridge, 'Lantern bridge'], ['https://lantern.example/', ''], [lantern, '']])
    })
    // the same without the reading of the file, which leaves an entry with no address out
    const lists = [{ profileId: 'p', visits }]
    for (const dedupe of [true, false]) {
      const page = (query) => whole(histM.searchSteps(lists, query, 20, dedupe, new histM.PageTexts())).map((r) => r.title)
      assert.deepEqual(page(''), ['Lantern bridge', 7, 'Lantern with no address', undefined, 'Garden'])
      assert.deepEqual(page('lantern'), ['Lantern bridge', 'Lantern with no address', undefined])
    }
    assert.deepEqual(whole(histM.rankSteps([{ profileId: 'p', index: indexed(visits) }], 'lantern', 20, NOW, [undefined, 'https://garden.example/'])).map((r) => [r.url, r.title, r.visitCount]), [
      [undefined, 'Lantern with no address', 1],
      ['https://lantern.example/', '', 0],
      ['https://lantern.example/a', '', 1],
      ['https://bridge.example/', 'Lantern bridge', 1]
    ])
    const { queryVisits } = await import('../src/main/history/query.ts')
    assert.deepEqual(queryVisits(lists, 'lantern').map((r) => r.title), ['Lantern bridge', 'Lantern with no address', undefined])
  })

  await hunt('histshape87 an entry of the history file whose title is no text is listed and found by its address, with the text the page showed for it or none', async () => {
    const address = 'https://lantern.example/a'
    // (the page showed numbers, and the texts of a list one after the other)
    for (const [title, text] of [[{ toString: 1 }, ''], [{ a: 1 }, ''], [null, ''], [true, ''], [[], ''], [['Gar', { a: 1 }], ''], [7, '7'], [-1.5, '-1.5'], [['Garden'], 'Garden'], [['Gar', 'den'], 'Garden']]) {
      const visits = [
        { url: address, title, visitedAt: NOW - 3_000 },
        { url: address, title: 'Garden', visitedAt: NOW - 2_000 },
        { url: 'https://bridge.example/', title, visitedAt: NOW - 1_000 }
      ]
      await withHistoryFile(JSON.stringify(visits), async (history) => {
        const page = async (query, dedupe) => (await history.query({ query, profiles: 'p', dedupe })).map((r) => [r.url, r.title, r.visitCount])
        const what = JSON.stringify(title)
        assert.deepEqual(await page('lantern', false), [[address, 'Garden', 1], [address, text, 1]], what)
        assert.deepEqual(await page('lantern', true), [[address, 'Garden', 2]], what)
        assert.deepEqual(await page('', false), [['https://bridge.example/', text, 1], [address, 'Garden', 1], [address, text, 1]], what)
        assert.deepEqual((await history.suggest('bridge', 20, 'p')).map((r) => [r.url, r.title]), [['https://bridge.example/', text]], what)
      })
    }
  })

  await hunt('histshape87 the title of an entry of the history file is the text the page showed for each kind of value, or none', async () => {
    const lists = (levels, inner) => '['.repeat(levels) + inner + ']'.repeat(levels)
    const items = (n) => `[${Array(n).fill('"a"').join()}]`
    // (as they are in the file; 1e999 is read as Infinity. What `title || address` showed; a number too large was saved as null)
    const table = [
      // a text
      ['"Garden"', 'Garden'], ['""', ''], ['"0"', '0'],
      // a number
      ['7', '7'], ['-1.5', '-1.5'], ['1e21', '1e+21'], ['0', ''], ['-0', ''], ['1e999', ''], ['-1e999', ''],
      // true, false, null and none
      ['true', ''], ['false', ''], ['null', ''], [undefined, ''],
      // a list
      ['["Garden"]', 'Garden'], ['["Gar","den"]', 'Garden'], ['["Chapter ",7]', 'Chapter 7'], ['[1,2]', '12'], ['[1,0]', '10'], ['[0]', '0'], ['[-0]', '0'], ['["a",1e999,-1e999]', 'aInfinity-Infinity'],
      ['["Garden",null]', 'Garden'], ['["Garden",true]', 'Garden'], ['[false,"Garden"]', 'Garden'], ['[null,true,false]', ''],
      ['[["Gar"],["den"]]', 'Garden'], ['["G",["ar",[["d"],[]],7],"en"]', 'Gard7en'], ['[]', ''], ['[[],[[]]]', ''], ['[""]', ''],
      ['["a",{}]', ''], ['["a",[["b",{"c":1}]]]', ''], ['[{"toString":1}]', ''],
      // any other object
      ['{}', ''], ['{"a":1}', ''], ['{"toString":1}', ''], ['{"length":1,"0":"a"}', ''], ['{"__proto__":["a"]}', ''],
      // the bounds of a list: 64 levels, 10,000 items of all levels
      [lists(64, '"a"'), 'a'], [lists(65, '"a"'), ''], [lists(1_000, ''), ''], [items(10_000), 'a'.repeat(10_000)], [items(10_001), ''], [`[${items(9_999)}]`, 'a'.repeat(9_999)], [`[${items(10_000)}]`, '']
    ]
    const text = `[${table.map(([title], i) => `{"url":"https://garden.example/${i}",${title === undefined ? '' : `"title":${title},`}"visitedAt":${NOW - i}}`).join()}]`
    await withHistoryFile(text, async (history) => {
      assert.deepEqual(history.visits('p').map((v, i) => [table[i][0]?.slice(0, 40), v.title]), table.map(([title, shown]) => [title?.slice(0, 40), shown]))
      assert.equal((await history.query({ query: 'garden', profiles: 'p', limit: 100 })).length, table.length)
    })
  })

  await hunt('histshape87 an entry of the history file whose time is no date is the oldest, on a day of its own, and is still there after the file is written', async () => {
    const { dayBounds, groupByDay } = await import('../src/renderer/pages/history/days.ts')
    // (JSON.parse makes 1e999 Infinity; the last date there is lies at 8.64e15)
    for (const time of ['1e999', '-1e999', '1e300', '8.65e15', '-8.65e15']) {
      const text = `[{"url":"https://garden.example/","title":"Garden","visitedAt":${NOW - 2_000}},{"url":"https://lantern.example/","title":"Lantern","visitedAt":${time}},{"url":"https://bridge.example/","title":"Bridge","visitedAt":${NOW - 1_000}}]`
      await withHistoryFile(text, async (history, file) => {
        const rows = await history.query({ profiles: 'p', dedupe: false })
        assert.deepEqual(rows.map((r) => r.title), ['Bridge', 'Garden', 'Lantern'], time)
        const days = groupByDay(rows, NOW)
        assert.deepEqual(days.map((d) => d.rows.length), [2, 1], time)
        assert.doesNotMatch(days.map((d) => d.day).join(), /Invalid/, time)
        // (the bounds of a day are what the page removes a row by)
        const { from, to } = dayBounds(rows[2].visitedAt)
        assert.ok(from <= rows[2].visitedAt && rows[2].visitedAt < to, `${time}: from ${from} to ${to}`)
        assert.ok(history.record('p', 'https://motor.example/', 'Motor'))
        history.flush()
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).map((v) => [v.title, typeof v.visitedAt]), [['Garden', 'number'], ['Lantern', 'number'], ['Bridge', 'number'], ['Motor', 'number']], time)
      })
    }
  })

  await hunt('histshape87 all of a damaged history goes with Clear History for all time, and for a time range the entries of that range', async () => {
    const entry = (host, title, time) => `{"url":"https://${host}.example/","title":${title},"visitedAt":${time}}`
    const text = `[${entry('object', '{"a":1}', NOW - 3_000)},${entry('number', '7', NOW - 2 * 86_400_000)},${entry('late', '"Late"', '1e300')},${entry('never', '"Never"', '1e999')},${entry('early', '"Early"', '-1e999')},{"title":"No address","visitedAt":${NOW}}]`
    await withHistoryFile(text, async (history, file) => {
      const left = () => history.visits('p').map((v) => new URL(v.url).host.split('.')[0])
      assert.equal(history.clear('p', { from: NOW - 3_600_000 }).removed, 1)
      assert.deepEqual(left(), ['number', 'late', 'never', 'early'])
      assert.equal(history.clear('p').removed, 4)
      assert.deepEqual(left(), [])
      assert.equal(fs.readFileSync(file, 'utf8'), '[]')
    })
  })

  // entries the app cannot use: no address, an address that is no text, a time that is no number, no entry at all
  const UNUSABLE = [
    '{"title":"https://lantern.example/title","visitedAt":1}',
    '{"url":["https://lantern.example/list"],"title":"","visitedAt":1}',
    '{"url":"https://lantern.example/text","title":"","visitedAt":"yesterday"}',
    '{"url":"https://lantern.example/none","title":""}',
    '"https://lantern.example/alone"',
    'null'
  ]
  const usableVisit = (name, visitedAt) => ({ url: `https://${name}.example/`, title: name, visitedAt })
  /** the files of a history folder that name the address of the entries above */
  const naming = (file) =>
    fs
      .readdirSync(path.dirname(file))
      .filter((f) => fs.readFileSync(path.join(path.dirname(file), f), 'utf8').includes('lantern'))
      .sort()
  const hosts = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).map((v) => new URL(v.url).host.split('.')[0])
  /** fn() while nothing can be written in the folder of this file */
  const noWrites = (file, fn) => {
    const said = console.error
    console.error = () => undefined
    fs.chmodSync(path.dirname(file), 0o500)
    try {
      fn()
    } finally {
      fs.chmodSync(path.dirname(file), 0o700)
      console.error = said
    }
  }
  const quietly = async (fn) => {
    const said = console.error
    console.error = () => undefined
    try {
      await fn()
    } finally {
      console.error = said
    }
  }

  await hunt('histclear88 Clear History for all time leaves no entry in the file when none of its entries could be used', async () => {
    await withHistoryFile(`[${UNUSABLE.join()}]`, async (history, file) => {
      assert.deepEqual(history.visits('p'), [])
      history.clear('p')
      assert.deepEqual([naming(file), fs.readFileSync(file, 'utf8')], [[], '[]'])
    })
  })

  await hunt('histclear88 Clear History for all time leaves no entry of a file that does not parse, nor of the copy made of it', async () => {
    for (const text of ['[{"url":"https://lantern.example/a","title":"","visitedAt":1},{"url":"https://lant', '{"url":"https://lantern.example/a"}', 'https://lantern.example/a'])
      await quietly(() =>
        withHistoryFile(text, async (history, file) => {
          history.visits('p')
          assert.deepEqual(naming(file).map((f) => f.replace(/\d+$/, '')), ['p.json', 'p.json.corrupt-'], 'kept until then')
          history.clear('p', { from: NOW - 3_600_000 })
          assert.equal(naming(file).length, 2, 'and with a time range')
          history.clear('p')
          assert.deepEqual([naming(file), fs.readFileSync(file, 'utf8')], [[], '[]'], text)
        })
      )
  })

  await hunt('histclear88 Clear History for all time takes the files left beside the history file, also those of a profile that has no other; another profile keeps its own', async () => {
    for (const profiles of ['p', undefined])
      await withHistoryFile(JSON.stringify([usableVisit('garden', NOW)]), async (history, file) => {
        const beside = ['p.json.tmp', 'p.json.corrupt-1700000000000', 'q.json.tmp', 'q.json.corrupt-1700000000000']
        for (const f of beside) fs.writeFileSync(path.join(path.dirname(file), f), '[{"url":"https://lantern.example/a","title":"","visitedAt":1}')
        history.clear(profiles)
        assert.deepEqual(naming(file), profiles ? ['q.json.corrupt-1700000000000', 'q.json.tmp'] : [], String(profiles))
        assert.deepEqual(hosts(file), [])
      })
  })

  await hunt('histclear88 Clear History for all time clears a history file that cannot be read, and what is visited later is kept', async () => {
    await quietly(() =>
      withHistoryFile('[{"url":"https://lantern.example/a","title":"","visitedAt":1}]', async (history, file) => {
        fs.chmodSync(file, 0o000)
        try {
          history.visits('p')
          history.clear('p')
        } finally {
          fs.chmodSync(file, 0o600)
        }
        assert.deepEqual([naming(file), fs.readFileSync(file, 'utf8')], [[], '[]'])
        history.record('p', 'https://garden.example/', 'Garden')
        history.flush()
        assert.deepEqual(hosts(file), ['garden'])
      })
    )
  })

  await hunt('histclear88 Clear History for a time range with no visit in it leaves none of the entries that cannot be used, and keeps every other', async () => {
    const kept = [usableVisit('garden', NOW - 86_400_000), usableVisit('bridge', NOW - 7_200_000)]
    await withHistoryFile(`[${[UNUSABLE[0], JSON.stringify(kept[0]), ...UNUSABLE.slice(1), JSON.stringify(kept[1])].join()}]`, async (history, file) => {
      history.clear('p', { from: NOW - 3_600_000 })
      assert.deepEqual([naming(file), JSON.parse(fs.readFileSync(file, 'utf8'))], [[], kept])
    })
  })

  await hunt('histclear88 Clear History for a time range takes what a write that was cut short left beside the history file', async () => {
    const kept = [usableVisit('garden', NOW - 86_400_000)]
    await withHistoryFile(JSON.stringify(kept), async (history, file) => {
      fs.writeFileSync(file + '.tmp', '[{"url":"https://lantern.example/a","title":"","visitedAt":1}')
      history.clear('p', { from: NOW - 3_600_000 })
      assert.deepEqual([fs.readdirSync(path.dirname(file)), JSON.parse(fs.readFileSync(file, 'utf8'))], [['p.json'], kept])
    })
  })

  await hunt('histclear88 a history file is written without the entries that cannot be used once it was read, and stays as it is while that fails', async () => {
    const kept = [usableVisit('garden', NOW - 2_000), usableVisit('bridge', NOW - 1_000)]
    const text = `[${[JSON.stringify(kept[0]), ...UNUSABLE, JSON.stringify(kept[1])].join()}]`
    await withHistoryFile(text, async (history, file) => {
      noWrites(file, () => {
        assert.deepEqual(history.visits('p'), kept)
        history.flush()
        assert.equal(fs.readFileSync(file, 'utf8'), text)
      })
      history.flush()
      assert.deepEqual([naming(file), JSON.parse(fs.readFileSync(file, 'utf8'))], [[], kept])
    })
    // (by itself, a moment later)
    await withHistoryFile(text, async (history, file) => {
      history.visits('p')
      for (const end = Date.now() + 5_000; naming(file).length && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual([naming(file), JSON.parse(fs.readFileSync(file, 'utf8'))], [[], kept])
    })
  })

  await hunt('histclear88 a history file that has nothing to leave out is not written when it is read', async () => {
    // (also not for a title or a time that was made well-formed)
    const text = `[ ${JSON.stringify(usableVisit('garden', NOW))}, {"url":"https://bridge.example/","title":7,"visitedAt":1e300} ]`
    await withHistoryFile(text, async (history, file) => {
      assert.equal(history.visits('p').length, 2)
      history.flush()
      assert.equal(fs.readFileSync(file, 'utf8'), text)
    })
    // nor is anything written for a private window
    await withHistoryFile('[]', async (history, file) => {
      const own = path.join(path.dirname(file), 'private_a.json')
      const damaged = `[${UNUSABLE.join()}]`
      fs.writeFileSync(own, damaged)
      history.visits('private_a')
      history.flush()
      assert.equal(fs.readFileSync(own, 'utf8'), damaged)
    })
  })

  await hunt('histclear88 a clear that could not be written says so, and is written with the next write', async () => {
    await withHistoryFile('[{"url":"https://lantern.example/a","title":"","visitedAt":1}]', async (history, file) => {
      noWrites(file, () => assert.deepEqual(history.clear('p'), { removed: 1, failed: 1 }))
      history.flush()
      assert.deepEqual(naming(file), [])
      assert.deepEqual(history.clear('p'), { removed: 0, failed: 0 })
    })
  })

  await hunt('histclear90 a clear of a time range counts a history file that could not be read, or not be kept, as not cleared', async () => {
    const text = '[{"url":"https://lantern.example/a","title":"","visitedAt":1}]'
    await quietly(() =>
      withHistoryFile(text, async (history, file) => {
        fs.chmodSync(file, 0o000)
        let told
        try {
          told = [history.clear('p', { from: 0 }), history.clear('p', { from: 0, to: NOW })]
        } finally {
          fs.chmodSync(file, 0o600)
        }
        assert.deepEqual([told, fs.readFileSync(file, 'utf8')], [[{ removed: 0, failed: 1 }, { removed: 0, failed: 1 }], text])
        // for all time it is emptied, and that is everything
        assert.deepEqual([history.clear('p'), fs.readFileSync(file, 'utf8')], [{ removed: 0, failed: 0 }, '[]'])
        assert.deepEqual(history.clear('p', { from: 0 }), { removed: 0, failed: 0 })
      })
    )
    await quietly(() =>
      withHistoryFile(text.slice(0, -1), async (history, file) => {
        noWrites(file, () => history.visits('p'))
        assert.equal(history.clear('p', { from: 0 }).failed, 1)
      })
    )
  })

  await hunt('histclear90 the history files an older version left of a private window go at the start and with a clear of all time, and no other file', async () => {
    await withHistoryFile('[]', async (history, file) => {
      const dir = path.dirname(file)
      const away = fs.mkdtempSync(path.join(os.tmpdir(), 'histclear90-'))
      const target = path.join(away, 'target.json')
      fs.writeFileSync(target, 'https://lantern.example/a')
      const own = ['private_0123456789ab.json', 'private_0123456789ab.json.tmp', 'private_0123456789ab.json.corrupt-1700000000000', 'private_ba9876543210.json.tmp']
      const others = ['private_0123456789ab.json.tmp.old', 'private_.json.tmp', 'private_a b.json.tmp', 'my private_0123456789ab.json.tmp', 'private_0123456789ab.txt', 'private_0123456789ab.json.corrupt-x', 'profile_private_a.json.tmp']
      const fill = () => {
        for (const f of [...own, ...others]) fs.writeFileSync(path.join(dir, f), 'https://lantern.example/a')
        fs.symlinkSync(target, path.join(dir, 'private_111111111111.json.tmp'))
      }
      const left = () => fs.readdirSync(dir).sort()
      try {
        fill()
        // (one profile's clear leaves what belongs to another, but these belong to none)
        history.clear('p', { from: 0 })
        assert.equal(left().length, own.length + others.length + 2, 'a time range takes none')
        assert.equal(history.clear('p').failed, 0)
        assert.deepEqual(left(), [...others, 'p.json'].sort(), 'after a clear')
        fill()
        new history.constructor(dir)
        assert.deepEqual(left(), [...others, 'p.json'].sort(), 'after the start')
        assert.equal(fs.readFileSync(target, 'utf8'), 'https://lantern.example/a', 'what a link leads to')
      } finally {
        fs.unlinkSync(target)
        fs.rmdirSync(away)
      }
    })
  })

  await hunt('histclear90 the history page learns whether a clear would have something to take', async () => {
    for (const [name, text, want] of [['p.json', '[]', false], ['p.json', '[{"url":"https://garden.example/","title":"","visitedAt":1}]', true], ['p.json', '[{"url":"https://garden.example/"}]', true], ['p.json', 'x', true], ['p.json.tmp', '', true], ['p.json.corrupt-1700000000000', '', true], ['q.json', 'https://garden.example/', false]])
      await quietly(() =>
        withHistoryFile('[]', async (history, file) => {
          fs.writeFileSync(path.join(path.dirname(file), name), text)
          assert.equal(history.holds('p'), want, `${name} ${text}`)
          history.clear('p')
          assert.equal(history.holds('p'), false, `${name} ${text} after a clear`)
        })
      )
  })

  await hunt('histclear88 a deleted profile leaves no file of its history', async () => {
    await withHistoryFile('[{"url":"https://lantern.example/a","title":"","visitedAt":1}]', async (history, file) => {
      for (const end of ['.tmp', '.corrupt-1700000000000']) fs.writeFileSync(file + end, 'https://lantern.example/a')
      history.forgetProfile('p')
      assert.deepEqual(fs.readdirSync(path.dirname(file)), [])
    })
  })

  await hunt('histclear88 an address that a browser history has twice with times that are no date, or twice at one time, is imported once', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { readBrowserHistory } = await import('../src/main/import/BrowserHistory.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'histclear88-'))
    const from = path.join(dir, 'places')
    const db = new DatabaseSync(from)
    db.exec(`CREATE TABLE moz_places (url, title, last_visit_date);
      INSERT INTO moz_places VALUES ('https://lantern.example/', x'0102', 1e200), ('https://lantern.example/', 'Lantern', -1e200), ('https://lantern.example/', NULL, 1e199),
        ('https://garden.example/', 'Garden', ${NOW}000), ('https://garden.example/', 'Garden', ${NOW}000), ('https://garden.example/', 'Garden', ${NOW - 1_000}000),
        ('https://bridge.example/', 'Bridge', 9e999), ('ftp://bridge.example/', 'Bridge', 1e200)`)
    db.close()
    try {
      const all = [['https://lantern.example/', 'Lantern', 0], ['https://garden.example/', 'Garden', NOW - 1_000], ['https://garden.example/', 'Garden', NOW]]
      const rows = (visits) => visits.map((v) => [v.url, v.title, v.visitedAt])
      await withHistoryFile('[]', async (history) => {
        const read = readBrowserHistory(from, history.visits('p'))
        assert.deepEqual([rows(read.visits), read.found, read.leftOut], [all, 3, 0])
        assert.deepEqual(history.importVisits('p', read.visits), { added: 3, leftOut: 0 })
        assert.deepEqual(rows(history.visits('p')), all)
        const again = readBrowserHistory(from, history.visits('p'))
        assert.deepEqual([again.visits, again.found, again.leftOut], [[], 3, 0])
      })
      const few = readBrowserHistory(from, [], 2)
      assert.deepEqual([rows(few.visits), few.found, few.leftOut], [all.slice(1), 3, 1])
    } finally {
      fs.unlinkSync(from)
      fs.rmdirSync(dir)
    }
  })

  await hunt('history import: the temporary copy goes when the database cannot be copied', async () => {
    const { readBrowserHistory } = await import('../src/main/import/BrowserHistory.ts')
    const mine = () => new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('swyr-history-')))
    const before = mine()
    assert.throws(() => readBrowserHistory(path.join(os.tmpdir(), `swyr-no-such-history-${process.pid}.db`)))
    const left = [...mine()].filter((f) => !before.has(f))
    assert.deepEqual(left, [], 'a temporary folder was left behind')
  })

  await hunt('histshape87 the times and titles of a browser history that is imported are as well-formed, and a second import of it adds nothing', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { readBrowserHistory } = await import('../src/main/import/BrowserHistory.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'histshape87-'))
    const from = path.join(dir, 'History')
    const db = new DatabaseSync(from)
    db.exec('CREATE TABLE urls (url TEXT, title, last_visit_time INTEGER)')
    const add = db.prepare('INSERT INTO urls VALUES (?, ?, ?)')
    add.run('https://garden.example/', 'Garden', (BigInt(NOW) + 11644473600000n) * 1000n)
    add.run('https://lantern.example/', null, 9_200_000_000_000_000_000n)
    add.run('https://bridge.example/', new Uint8Array([1, 2]), (BigInt(NOW - 1_000) + 11644473600000n) * 1000n)
    db.close()
    try {
      await withHistoryFile('[]', async (history) => {
        const bring = () => history.importVisits('p', readBrowserHistory(from, history.visits('p')).visits)
        assert.deepEqual(bring(), { added: 3, leftOut: 0 })
        assert.deepEqual(history.visits('p').map((v) => [v.url, v.title, v.visitedAt]), [['https://lantern.example/', '', 0], ['https://bridge.example/', '', NOW - 1_000], ['https://garden.example/', 'Garden', NOW]])
        // (once more with the file as it is now: nothing in it is new, and what is no date takes no room)
        const has = (room) => (({ visits, found, leftOut }) => [visits.length, found, leftOut])(readBrowserHistory(from, history.visits('p'), room))
        assert.deepEqual(has(1), [0, 3, 0])
        assert.deepEqual(readBrowserHistory(from, history.visits('p').slice(0, 1), 1).visits.map((v) => v.title), ['Garden'])
        assert.deepEqual(bring(), { added: 0, leftOut: 0 })
      })
      // of a file with a time of any size in it the entries that are newest by a date come first
      const other = new DatabaseSync(from)
      other.exec(`DROP TABLE urls; CREATE TABLE moz_places (url, title, last_visit_date);
        INSERT INTO moz_places VALUES ('https://a.example/', 'A', 1e200), ('https://b.example/', 'B', ${NOW}000), ('https://c.example/', 'C', -1e200), ('https://d.example/', 'D', 9e999), ('https://e.example/', 'E', 'x')`)
      other.close()
      const read = readBrowserHistory(from, [], 2)
      assert.deepEqual([read.visits.at(-1), read.visits[0].visitedAt, read.found, read.leftOut], [{ url: 'https://b.example/', title: 'B', visitedAt: NOW }, 0, 4, 2])
    } finally {
      fs.unlinkSync(from)
      fs.rmdirSync(dir)
    }
  })

  await hunt('fuzzy222 a slice with too much work of its own in each run is over the bound, also when the engine cleared up for long within it', async () => {
    const fails = (slice, pauses) => judged('made up', [[apart(slice, pauses)]], STRETCH).length === 1
    // 60 ms of matching, and a pause of 50 ms of which the thread was at work for 5
    assert.equal(apart({ work: 65, from: 1_000, to: 1_110 }, [[1_030, 1_080]]).own, 60)
    assert.equal(fails({ work: 65, from: 1_000, to: 1_110 }, [[1_030, 1_080]]), true)
    // the same with a pause within the pause, and others that reach over the slice's ends or lie outside it
    const many = [[900, 990], [990, 1_005], [1_030, 1_080], [1_040, 1_050], [1_105, 1_300], [1_301, 1_400]]
    assert.deepEqual(apart({ work: 65, from: 1_000, to: 1_110 }, many), { own: 50, gc: 60, work: 65, clock: 110 })
    // the thread was off for 200 ms outside a pause, and at work for 6; 5 ms of matching and a pause of 90
    assert.equal(fails({ work: 6, from: 0, to: 206 }, []), false)
    assert.equal(fails({ work: 95, from: 0, to: 95 }, [[2, 92]]), false)
    // a search with 60 ms of matching in one step, in each of its runs and in four of the five
    const slow = (times) => () => {
      const long = times-- > 0
      return (function* () {
        yield
        // (2 ms, 30 times: a clearing up that takes long shortens only the one it falls in)
        for (let i = 0; long && i < 30; i++) for (const from = process.threadCpuUsage().user; process.threadCpuUsage().user - from < 2_000; ) matchM.findPages('lanturn', list, textOf, { scattered: true })
        yield
      })()
    }
    const list = Array.from({ length: 100 }, (_, i) => ({ url: `https://garden.example/${i}`, title: `Bridge ${i}` }))
    const each = judged('made up, long in each run', (await stretches(slow(5))).runs, STRETCH)
    assert.equal(each.length, 1)
    assert.match(each[0], /^made up, long in each run: over 30 ms in each run, the longest slices (\d+\.\d, ){4}\d+\.\d ms/)
    assert.deepEqual(judged('made up, long in four runs', (await stretches(slow(4))).runs, STRETCH), [])
    Object.assign(worst, { own: 0, least: 0, gc: 0 })
  })

  await hunt('fuzzy222 on 50,000 pages, each with a long hostile address and title, nothing goes on for long in one go: a key, a search of the History page, the index, the lists', async () => {
    const list = manyPages()
    const index = indexed(list)
    const over = []
    const one = atWork(() => {
      index.changed(list.length - 1, list.at(-1), () => (list.at(-1).title = 'Newest'))
      index.added(list[7])
    })
    assert.ok(one.work < STRETCH, 'a change of the index')
    for (const [what, steps, ms] of manySearches(list, index)) {
      const { runs, rows } = await stretches(steps, ms)
      over.push(...judged(what, runs, STRETCH))
      // (these have stepsM.SEARCH_MS by the clock, which a pause can take up: what is to be found is found in one run or more
      // of the five, and with no time limit)
      const finds = { 'key lantern': (found) => found[0]?.url === 'https://lantern.example/', 'key a': (found) => found.length === 20 }[what]
      if (finds) assert.ok(rows.some(finds) && finds(whole(steps())), `${what}: a page visited often, or as many as fit, is found among them`)
    }
    // (the bar's three lists, one after the other, for 15 ms each; the rest of them goes in slices as above)
    for (const q of ['a', TWELVE, 'zzzz']) {
      const three = await cleared((note) => note(atWork(() => [0, 1, 2].forEach(() => matchM.findPages(q, list.slice(-20_000), textOf, { scattered: true, newestLast: true }, 15)))))
      over.push(...judged(`own lists ${q.slice(0, 12)}`, [three], OWN_LISTS))
    }
    tellWorst()
    assert.deepEqual(over, [])
  })

  await hunt('fuzzy222 addresses of two million characters, all as long, do not make a step long', async () => {
    const list = longPages()
    const over = []
    for (const [what, steps] of longSearches(list, indexed(list))) over.push(...judged(`2 MB ${what}`, (await stretches(steps)).runs, STRETCH))
    tellWorst()
    assert.deepEqual(over, [])
  })

  await hunt('fuzzy222 on an ordinary history of 50,000 pages a search with no time limit takes 150 ms at most, as the median of its runs', async () => {
    const list = Array.from({ length: 50_000 }, (_, i) => ({ url: `https://site${i % 997}.example/part-${i % 53}/article-${(i * 7919) % 60_013}?ref=${i}`, title: `Article ${i} about ${['lanterns', 'bridges', 'turbines', 'gardens', 'motors'][i % 5]}`, visitedAt: NOW - (50_000 - i) * 300_000 }))
    const index = indexed(list)
    const over = []
    for (const q of ['l', 'lantern', 'bridges article', 'lanturn', 'lntrn rtcl', 'site12.example/part', 'zzqqxx']) {
      const steps = () => histM.rankSteps([{ profileId: 'p', index }], q, 20, NOW)
      const all = whole(steps())
      const ms = median(() => assert.deepEqual(whole(steps()), all))
      if (process.env.FUZZY222_TOLD) console.log(`ordinary ${q} ${ms.toFixed(1)}`)
      if (ms > 150) over.push(`${q}: ${ms.toFixed(1)} ms, over 150`)
      // out of time at once: rows from the pages looked at first, no error
      const early = stepsM.inTime(steps(), 0)
      assert.ok(early.length <= all.length)
    }
    assert.deepEqual(over, [])
  })

  await hunt('ui-20 a + key shows as + (Cmd++ and Cmd+Plus alike)', () => {
    assert.equal(cmdM.acceleratorLabel('Cmd++'), '⌘+')
    assert.equal(cmdM.acceleratorLabel('Cmd+Shift++'), '⇧⌘+')
    assert.equal(cmdM.acceleratorLabel('Cmd+Plus'), '⌘+')
    assert.equal(cmdM.acceleratorLabel('Cmd+Shift+T'), '⇧⌘T')
  })

  await hunt('ui-23 search suggestions go only to the engine itself, never to a look-alike host', () => {
    const engine = new URL(urlM.DEFAULT_SEARCH).hostname
    const name = engine.split('.').at(-2)
    for (const host of [`${engine}.attacker.example`, `${name}.attacker.example`, `www.${name}.evil.example`])
      assert.equal(rankM.suggestEndpoint(urlM.DEFAULT_SEARCH.replace(engine, host)), null, host)
    assert.notEqual(rankM.suggestEndpoint(urlM.DEFAULT_SEARCH), null, 'the engine itself')
    assert.notEqual(rankM.suggestEndpoint(urlM.DEFAULT_SEARCH.replace(engine, engine.replace(/\.com$/, '.co.uk'))), null, 'a country site')
  })

  await hunt('ui-07 Enter that confirms an input method candidate does not commit a field', () => {
    needs(keysM, 'isCommitEnter')
    const { isCommitEnter } = keysM
    assert.equal(isCommitEnter({ key: 'Enter' }), true)
    assert.equal(isCommitEnter({ key: 'Enter', isComposing: true }), false)
    assert.equal(isCommitEnter({ key: 'Enter', keyCode: 229 }), false)
    assert.equal(isCommitEnter({ key: 'Enter', nativeEvent: { isComposing: true } }), false)
    assert.equal(isCommitEnter({ key: 'Enter', nativeEvent: { keyCode: 229 } }), false)
    assert.equal(isCommitEnter({ key: 'a' }), false)
  })

  await hunt('ui-10 a resize drag ends on cancel, lost capture or a buttonless move, with the last value sent', () => {
    needs(dragM, 'createPointerDrag')
    const frames = { q: [], request(fn) { this.q.push(fn); return this.q.length }, cancel(id) { this.q[id - 1] = null } }
    const sent = []
    const d = dragM.createPointerDrag((v) => sent.push(v), frames)
    d.down(260)
    d.move(270, 1)
    d.move(280, 1)
    assert.deepEqual(sent, [], 'at most one value a frame')
    d.end() // pointerup before the frame: the last value still goes out
    assert.deepEqual(sent, [280])
    assert.equal(d.active(), false)
    // pointercancel / lostpointercapture: the same end
    d.down(280)
    d.move(300, 1)
    d.end()
    assert.deepEqual(sent, [280, 300])
    // a move with no button held ends the drag; later moves change nothing
    d.down(300)
    d.move(320, 1)
    d.move(350, 0)
    d.move(390, 0)
    assert.deepEqual(sent, [280, 300, 320])
    assert.equal(d.active(), false)
    for (const f of frames.q) f?.()
    assert.deepEqual(sent, [280, 300, 320], 'a stale frame sends nothing after the end')
  })

  await hunt('ui-11 a slow answer to an older history search never replaces a newer one', async () => {
    needs(daysM, 'newestOnly')
    const pending = []
    const shown = []
    const load = daysM.newestOnly((q) => new Promise((r) => pending.push([q, r])), (rows) => shown.push(rows))
    const a = load('a')
    const ab = load('ab')
    pending[1][1](['ab rows'])
    pending[0][1](['a rows'])
    await Promise.all([a, ab])
    assert.deepEqual(shown, [['ab rows']])
  })

  await hunt('ui-17 history days follow the calendar across a clock change, and rows are per profile', () => {
    needs(daysM, 'dayLabel', 'groupByDay')
    const tz = process.env.TZ
    process.env.TZ = 'America/New_York'
    try {
      // the day after the spring change: 23:30 two days before is not Yesterday
      const now = new Date(2026, 2, 9, 10, 0).getTime()
      assert.equal(daysM.dayLabel(new Date(2026, 2, 8, 0, 30).getTime(), now), 'Yesterday')
      assert.notEqual(daysM.dayLabel(new Date(2026, 2, 7, 23, 30).getTime(), now), 'Yesterday')
      // the day after the autumn change: 00:30 of the 25-hour day is Yesterday
      const now2 = new Date(2026, 10, 2, 10, 0).getTime()
      assert.equal(daysM.dayLabel(new Date(2026, 10, 1, 0, 30).getTime(), now2), 'Yesterday')
      const v = (profileId, url, t) => ({ profileId, url, title: url, visitedAt: t })
      const g = daysM.groupByDay([v('a', 'http://127.0.0.1/x', now - 1000), v('b', 'http://127.0.0.1/x', now - 2000), v('a', 'http://127.0.0.1/x', now - 3000)], now)
      assert.equal(g.length, 1)
      assert.deepEqual(g[0].rows.map((r) => r.profileId), ['a', 'b'])
    } finally {
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })

  await hunt('ui-16 a drop on a row inside a Live Folder lands next to the Live Folder', () => {
    needs(dndM, 'computeDrop')
    const base = { profileId: 'p', title: '', url: 'http://127.0.0.1/', customTitle: null, spaceId: 's', section: 'pinned' }
    const i = (id, kind, order, parentId = null) => ({ ...base, id, kind, order, parentId })
    const st = { items: [i('lf', 'liveFolder', 0), i('c1', 'tab', 0, 'lf'), i('c2', 'tab', 1, 'lf'), i('t1', 'tab', 1), i('t2', 'tab', 2)] }
    const space = { id: 's', profileId: 'p' }
    const moving = st.items.find((x) => x.id === 't2')
    const r = dndM.computeDrop(st, space, moving, { data: { kind: 'item', itemId: 'c2' }, fx: 0.5, fy: 0.3 }, 'item:c2')
    assert.ok(r)
    assert.equal(r.drop.parentId, null, 'never inside the Live Folder')
    assert.equal(r.drop.index, 0, 'before the Live Folder, among its own siblings')
    const after = dndM.computeDrop(st, space, moving, { data: { kind: 'item', itemId: 'c1' }, fx: 0.5, fy: 0.8 }, 'item:c1')
    assert.equal(after.drop.parentId, null)
    assert.equal(after.drop.index, 1)
  })

  await hunt('ui-18 settings search shows a changed shortcut, and the shortcut filter ignores letter case', () => {
    needs(searchM, 'searchSettings', 'shortcutMatches')
    const label = (id) => id
    const hit = searchM.searchSettings('new tab', label, { 'tab.new': 'Cmd+Shift+Y' }).find((e) => e.id === 'shortcut:tab.new')
    assert.ok(hit, 'the shortcut is found')
    assert.equal(hit.detail, 'Keyboard shortcut ⇧⌘Y')
    const plain = searchM.searchSettings('new tab', label).find((e) => e.id === 'shortcut:tab.new')
    assert.equal(plain.detail, 'Keyboard shortcut ⌘T')
    const row = { title: 'Go to Tab 1', accelerator: 'Cmd+1', command: 'tab.goTo' }
    assert.equal(searchM.shortcutMatches(row, 'goto'), true)
    assert.equal(searchM.shortcutMatches(row, 'GOTO'), true)
    assert.equal(searchM.shortcutMatches(row, 'nothing'), false)
  })

  await hunt('ui-22 a canvas link card keeps mailto: and refuses script addresses', () => {
    needs(urlM, 'linkCardAddress')
    const f = urlM.linkCardAddress
    assert.equal(f('mailto:someone@example.com'), 'mailto:someone@example.com')
    assert.equal(f('javascript:alert(1)'), null)
    assert.equal(f('JavaScript://%0aalert(1)'), null)
    assert.equal(f('data:text/html,hi'), null)
    assert.equal(f('example.com/a'), 'https://example.com/a')
    assert.equal(f('http://example.com'), 'http://example.com')
    assert.equal(f('example.com:8080'), 'https://example.com:8080')
  })

  // a fake page world for the two preloads below
  const withGlobals = async (values, fn) => {
    const saved = {}
    for (const k of Object.keys(values)) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k)
    for (const [k, v] of Object.entries(values)) Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true })
    try {
      return await fn()
    } finally {
      for (const k of Object.keys(values)) {
        if (saved[k]) Object.defineProperty(globalThis, k, saved[k])
        else delete globalThis[k]
      }
    }
  }

  await hunt('ui-28 the capture mark comes back when a page returns from the back/forward cache', async () => {
    const cap = await load('../src/preload/capture.ts')
    needs(cap, 'watchCapture')
    const listeners = {}
    const track = { kind: 'video', readyState: 'live', addEventListener() {} }
    const MediaDevices = { prototype: { getUserMedia: async () => ({ getTracks: () => [track] }), getDisplayMedia: async () => ({ getTracks: () => [] }) } }
    const MediaStreamTrack = { prototype: { stop() {}, clone() { return this } } }
    const toString = Function.prototype.toString
    try {
      await withGlobals({ MediaDevices, MediaStreamTrack, addEventListener: (type, fn) => (listeners[type] = fn) }, async () => {
        const stub = globalThis.__swyrElectronStub
        stub.main.length = 0
        stub.sent.length = 0
        cap.watchCapture()
        const { func, args } = stub.main[0]
        func(...args)
        await MediaDevices.prototype.getUserMedia.call({}, { video: true })
        const reports = () => stub.sent.filter(([c]) => c === 'swyr:capture').map(([, m]) => m.camera)
        assert.deepEqual(reports(), [1])
        listeners.pagehide({ persisted: true })
        assert.deepEqual(reports(), [1, 0])
        listeners.pageshow?.({ persisted: true })
        assert.deepEqual(reports(), [1, 0, 1], 'the camera is still held after the page came back')
      })
    } finally {
      Object.defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false })
    }
  })

  await hunt('ui-29 a second quick swipe right after the first is forwarded, not dropped', async () => {
    const sw = await load('../src/preload/swipe.ts')
    needs(sw, 'watchSwipes')
    let clock = 0
    let seq = 0
    const timers = new Map()
    const setT = (fn, ms) => (timers.set(++seq, { due: clock + ms, fn }), seq)
    const clearT = (id) => timers.delete(id)
    const advance = (to) => {
      for (;;) {
        const next = [...timers.entries()].filter(([, x]) => x.due <= to).sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
        if (!next) break
        timers.delete(next[0])
        clock = next[1].due
        next[1].fn()
      }
      clock = to
    }
    let wheel = null
    await withGlobals(
      {
        addEventListener: (type, fn) => type === 'wheel' && (wheel = fn),
        getComputedStyle: () => ({}),
        document: {},
        setTimeout: setT,
        clearTimeout: clearT
      },
      async () => {
        const stub = globalThis.__swyrElectronStub
        stub.sent.length = 0
        sw.watchSwipes()
        assert.ok(wheel, 'the wheel listener')
        const ev = (t) => {
          advance(t)
          wheel({ isTrusted: true, defaultPrevented: false, deltaX: -10, deltaY: 0, deltaMode: 0, ctrlKey: false, shiftKey: false, timeStamp: t, composedPath: () => [] })
          advance(t)
        }
        for (let t = 0; t <= 80; t += 8) ev(t)
        advance(80 + 125) // the fingers lift: the sequence ends after 120 ms
        const kinds = () => stub.sent.filter(([c]) => c === 'swyr:swipe').map(([, m]) => m.k + (m.start ? '*' : ''))
        assert.equal(kinds().at(-1), 'e')
        const before = kinds().length
        // the next swipe starts 130 ms after the last sample of the first (under the 150 ms quiet gap)
        for (let t = 210; t <= 290; t += 8) ev(t)
        const second = kinds().slice(before)
        assert.ok(second.length >= 10, 'the second swipe is forwarded: ' + JSON.stringify(second))
        assert.equal(second[0], 's*', 'as a new sequence')
      }
    )
  })

  await hunt('ui9-706 a note link typed as host:port opens over http, and only web and mail links are inserted', () => {
    needs(linksM, 'noteLinkAddress')
    const f = linksM.noteLinkAddress
    assert.equal(f('localhost:3000'), 'http://localhost:3000')
    assert.equal(f('localhost:3000/a?b=1'), 'http://localhost:3000/a?b=1')
    assert.equal(f('127.0.0.1:8080'), 'http://127.0.0.1:8080')
    assert.equal(f('example.com:8443/x'), 'https://example.com:8443/x')
    assert.equal(f('example.com'), 'https://example.com')
    assert.equal(f(' https://a.example/x '), 'https://a.example/x')
    assert.equal(f('mailto:someone@example.com'), 'mailto:someone@example.com')
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/hosts', 'vbscript:x', 'tel:123', 'example.com:abc', 'https://', 'a b']) assert.equal(f(bad), null, bad)
  })

  await hunt('notelink220 a note or canvas page opens and goes to web addresses, and to no page of lathe but itself', () => {
    const docs = ['swyr://note/note_1', 'swyr://canvas/canvas_1', 'swyr://note/note_1/', 'swyr://note/note_1#a', 'swyr://canvas/']
    const web = ['https://example.com/', 'http://127.0.0.1:8080/a', 'HTTPS://example.com']
    // (the last two are the other kind of document page, and one of the same kind)
    const refused = ['swyr://settings/', 'swyr://history', ' SWYR://library/', 'about:blank', 'blob:swyr://note/1', 'data:image/png;base64,AA', 'data:text/html,x', 'file:///etc/hosts', 'ftp://example.com/', 'tel:123', 'sms:123', 'view-source:https://example.com/', 'chrome-extension://aaaa/a.html', 'x-swyr-test-app:a', 'javascript:1', '', 'swyr://canvas/other', 'swyr://note/other']
    for (const page of docs) {
      assert.equal(isDocumentPage(page), true, page)
      for (const u of web) assert.deepEqual([webContentMayOpen(u, page), webContentMayNavigate(u, page)], [true, true], `${u} from ${page}`)
      for (const u of refused) assert.deepEqual([webContentMayOpen(u, page), webContentMayNavigate(u, page)], [false, false], `${u} from ${page}`)
      // itself: a reload, and a move within the page
      assert.equal(webContentMayNavigate(page, page), true, page)
      assert.equal(webContentMayNavigate(page.replace(/#.*$/, '') + '#b', page), true, page)
      assert.equal(webContentMayOpen(page, page), false, page)
      // mail opens no window: a note's goes to the mail app, a canvas asks over IPC
      assert.equal(webContentMayOpen('mailto:someone@example.com', page), false, page)
      assert.equal(webContentMayNavigate('mailto:someone@example.com', page), true, page)
    }
    assert.equal(isNoteMailLink('mailto:someone@example.com', 'swyr://note/note_1'), true)
    // the origin alone, as the context menu judges a frame by
    assert.equal(webContentMayOpen('swyr://settings/', 'swyr://note'), false)
    // lathe's other pages, and a web page whose address only looks like a note's
    for (const page of ['swyr://settings/', 'swyr://library', 'swyr://history/', 'swyr://notes/a', 'https://note/a', 'https://example.com/swyr://note/a']) assert.equal(isDocumentPage(page), false, page)
    for (const page of ['swyr://settings/', 'swyr://library', 'swyr://history/']) {
      for (const u of ['swyr://history/', 'swyr://note/note_1', 'about:blank']) assert.equal(webContentMayOpen(u, page), true, `${u} from ${page}`)
      for (const u of ['swyr://history/', 'swyr://note/note_1', 'tel:123']) assert.equal(webContentMayNavigate(u, page), true, `${u} from ${page}`)
    }
  })

  await hunt('ui9-707 a swyr://styles path with a bad % sequence reads as no style, never an error', () => {
    needs(linksM, 'pathId')
    assert.equal(linksM.pathId('/'), '')
    assert.equal(linksM.pathId(''), '')
    assert.equal(linksM.pathId('/style_ab12/'), 'style_ab12')
    assert.equal(linksM.pathId('/a%20b'), 'a b')
    assert.equal(linksM.pathId('/%E0%A4%A'), null)
    assert.equal(linksM.pathId('/%'), null)
  })

  await hunt('cmd10 a command name registered twice is caught: test runs throw, a release build logs it', async () => {
    const { Commands } = await import('../src/main/commands/Commands.ts')
    const handler = () => 1
    const strict = new Commands({ test: true })
    strict.register('x.one', handler)
    assert.throws(() => strict.register('x.one', () => 2), /registered twice: x\.one/)
    assert.equal(strict.wrap('x.one', (prev) => () => prev() + 10), true, 'a deliberate wrap is allowed')
    assert.equal(strict.wrap('x.none', (prev) => prev), false)
    const env = process.env.SWYR_TEST
    delete process.env.SWYR_TEST
    const logged = []
    const err = console.error
    console.error = (...a) => logged.push(a.join(' '))
    try {
      const loose = new Commands({ test: false })
      loose.register('x.two', handler)
      loose.register('x.two', handler)
    } finally {
      console.error = err
      if (env !== undefined) process.env.SWYR_TEST = env
    }
    assert.ok(logged.some((l) => /registered twice: x\.two/.test(l)), 'logged: ' + JSON.stringify(logged))
  })

  await hunt('dl79 a long file name keeps its whole type, or has none', async () => {
    const { fitName, uniquePath } = await import('../src/main/downloads/fileNames.ts')
    const { extname } = pathMod
    const size = (s) => Buffer.byteLength(s)
    // the longest type that leaves eight bytes of name, and one byte more
    const fits = '.' + 't'.repeat(221)
    const over = fits + 't'
    for (const type of ['.pdf', '.' + 'x'.repeat(32), '.' + 'x'.repeat(100), '.\u6587\u4ef6'.padEnd(60, 'y'), fits])
      for (const start of ['n'.repeat(300), 'n'.repeat(222) + '.dmg', 'n'.repeat(4) + '.dmg' + 'n'.repeat(230)]) {
        const got = fitName(start + type)
        assert.equal(extname(got), type)
        assert.ok(size(got) <= 230 && size(got) >= size(type) + 4, 'length ' + size(got))
      }
    for (const start of ['n'.repeat(225) + '.dmg', 'setup.dmg', 'n'.repeat(226) + '.sh', '\u6587.app.zip'])
      for (const type of [over, '.' + 'x'.repeat(300), '.' + '\u6587'.repeat(100)]) {
        const got = fitName(start + type)
        assert.equal(extname(got), '', got)
        assert.ok(size(got) <= 230 && size(got) > 200, 'length ' + size(got))
        assert.equal(isDangerousDownload(got), isDangerousDownload(start + type), got)
        assert.equal(extname(uniquePath('/none', start + type, (p) => !p.includes('(2)'))), '')
      }
    for (const type of ['.dmg', '.app', '.mobileconfig']) assert.equal(isDangerousDownload(fitName('n'.repeat(226) + '.txt' + type)), true, type)
    assert.equal(fitName('short.name.tar.gz'), 'short.name.tar.gz')
  })

  await hunt('savepage185 the file name suggested for a page is not hidden, fits with the folder named after it, and splits no character', async () => {
    const { pageFileName } = await import('../src/main/downloads/fileNames.ts')
    for (const [title, name] of [
      ['.NET documentation', 'NET documentation'],
      [' .. .config', 'config'],
      ['Report 1.2', 'Report 1.2'],
      ['a/b|c?', 'a b c'],
      ['Tom & Co. ', 'Tom & Co'],
      ['x'.repeat(119) + '\u{1F600}y', 'x'.repeat(119) + '\u{1F600}'],
      ['x'.repeat(200), 'x'.repeat(120)],
      ['', 'page'],
      ['...', 'page'],
      ['???', 'page']
    ])
      assert.equal(pageFileName(title), name + '.html')
    const whole = {
      'a wide letter': '\u65e5',
      'an emoji': '\u{1F600}',
      'an accented letter': '\u00e9',
      'a flag': '\u{1F1F3}\u{1F1F1}',
      'a skin tone': '\u{1F44D}\u{1F3FD}',
      'a family': '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}\u200d\u{1F466}',
      'a letter and a combining accent': 'e\u0301',
      'a flag of a region, which ends in invisible characters': '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
    }
    const failed = []
    for (const [what, c] of Object.entries(whole)) {
      // the cut by the count of characters: the 120th stays whole, the 121st goes whole
      if (pageFileName('x'.repeat(119) + c + 'y') !== 'x'.repeat(119) + c + '.html') failed.push(what + ' as the 120th')
      if (pageFileName('x'.repeat(120) + c) !== 'x'.repeat(120) + '.html') failed.push(what + ' as the 121st')
      // the cut by the count of bytes, at each place in the character
      for (let n = 0; n < Buffer.byteLength(c); n++) {
        const base = pageFileName('x'.repeat(n) + c.repeat(150)).slice(0, -'.html'.length)
        const size = Buffer.byteLength(base)
        const times = Math.min(120 - n, Math.floor((225 - n) / Buffer.byteLength(c)))
        if (base !== 'x'.repeat(n) + c.repeat(times) || size > 225) failed.push(`${what} after ${n} letters, ${size} bytes`)
      }
    }
    assert.deepEqual(failed, [])
    // what is not seen at the end goes, also where it counts as a part of the last character, and a whole emoji stays
    const region = whole['a flag of a region, which ends in invisible characters']
    const ends = [
      ['Report\u200d', 'Report'],
      ['Report\u200c', 'Report'],
      ['Report\u{E0067}\u{E007F}', 'Report'],
      ['Report. \u200d\u200b.\u200d', 'Report'],
      ['e\u0301\u200d', 'e\u0301'],
      ['Report ' + region, 'Report ' + region],
      ['Report ' + region + '\u200d', 'Report ' + region],
      ['Report ' + whole['a family'], 'Report ' + whole['a family']],
      ['Report ' + whole['a family'] + '\u200d', 'Report ' + whole['a family']],
      ['Report \u2764\ufe0f', 'Report \u2764\ufe0f']
    ]
    assert.deepEqual(ends.map(([title]) => pageFileName(title)), ends.map(([, name]) => name + '.html'))
    assert.equal(pageFileName('Press *\ufe0f\u20e3 now'), 'Press   now.html', 'the marks of a key go with it')
  })

  await hunt('cmd10 a page script carries its deadline and address', async () => {
    const { guardedScript } = await import('../src/main/commands/pageRun.ts')
    const run = (code, deadline, href, at) => vm.runInNewContext(guardedScript(code, deadline, href), { Date: { now: () => at }, location: { href: 'https://a.test/' } })
    assert.equal(run('41 + 1', 1000, 'https://a.test/', 999), 42, 'in time, on its page: runs')
    assert.notEqual(run('41 + 1', 1000, 'https://a.test/', 1001), 42, 'late: changes nothing')
    assert.notEqual(run('41 + 1', 1000, 'https://b.test/', 999), 42, 'another page: changes nothing')
  })

  // ----- saved files whose content has another shape (BUGS.md row 2985)
  /** Store.ts or DocumentStore.ts, with a stand-in for the app framework */
  const withoutApp = async (file) => {
    const { registerHooks } = await import('node:module')
    const none = 'data:text/javascript,export const app = { getPath: () => "/nowhere", on: () => undefined }; export const safeStorage = { isEncryptionAvailable: () => false }; export const session = {}'
    const hooks = registerHooks({ resolve: (what, context, next) => (what === 'electron' && context.parentURL?.includes('/src/main/') ? { url: none, shortCircuit: true } : next(what, context)) })
    return import(file).finally(() => hooks.deregister())
  }
  /** fn(dir) with these files (a text, or JSON) in a folder of its own */
  const withFolder = async (files, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-shape89-'))
    try {
      for (const [name, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
        fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
      }
      return await fn(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  /** what stands for the added permissions that could not be read (shared/types.ts UNREAD_PERMISSIONS) */
  const UNREAD_LIST = 'permissions that could not be read'
  const SHAPE_ITEM = { id: 'tab_1', spaceId: 'space_1', profileId: 'profile_p', parentId: null, section: 'pinned', kind: 'tab', order: 0, customTitle: null, pinnedUrl: 'https://a.example/', url: 'https://a.example/', title: 'A', favicon: null, createdAt: 1, lastActiveAt: 2 }
  /** every setting there is, each as lathe writes it */
  const SHAPE_SETTINGS = {
    archiveAfter: '7d',
    sidebarWidth: 300,
    sidebarVisible: false,
    shortcuts: { 'tab.new': 'Cmd+Shift+Y' },
    searchEngine: 'https://search.test/?q=%s',
    siteSearch: [{ keyword: 'lo', name: 'Local', urlTemplate: 'http://127.0.0.1/?q=%s' }],
    linkRules: [{ id: 'rule_1', pattern: 'code.test', spaceId: 'space_1', profileId: 'profile_p' }, { id: 'rule_2', pattern: '', spaceId: 'space_1', profileId: 'profile_p', sourceApp: 'Example App' }],
    adblock: false,
    appearance: 'dark',
    pipAuto: true,
    onboarded: true,
    extensions: [
      { id: 'a'.repeat(32), path: '/x/extensions/profile_p/a/1_0', enabled: true, profileId: 'profile_p', source: 'store', version: '1', debugger: 'allow', granted: { permissions: ['tabs'], origins: ['https://a.example/*'] } },
      { id: 'b'.repeat(32), path: '/x/extensions/profile_p/b/2_0', enabled: false, profileId: 'profile_p', source: 'store', needsApproval: ['history'] },
      { id: 'c'.repeat(32), path: '/x/own', enabled: true, profileId: 'profile_p', source: 'unpacked', debugger: 'deny' }
    ],
    adblockAllow: ['a.example'],
    downloadDirectory: '/Volumes/a disk that is not there/Files',
    askDownloadLocation: true,
    wasDefaultBrowser: true,
    searchSuggest: 'https://search.test/ac/?q=%s&type=list',
    sitePermissions: { 'https://a.example': { camera: 'allow', microphone: 'deny' } },
    appLinks: { 'https://a.example': { appone: 'allow', apptwo: 'deny' } },
    secureDns: 'custom',
    secureDnsTemplate: 'https://dns.example/dns-query{?dns}',
    httpsFirst: false,
    doNotTrack: true,
    appsReadPages: true,
    addressBarInFullScreen: true,
    spacesEnabled: true,
    windowBounds: { x: 1, y: 2, width: 900, height: 700 },
    windows: [{ key: 'window_1', bounds: { x: 1, y: 2, width: 900, height: 700 }, spaceId: 'space_1', activeItemId: 'tab_1', maximized: true }],
    sidePanelWidth: 420,
    aSettingOfALaterVersion: { any: ['shape'] }
  }
  /** a search for words (as they are in an address) with the engine lathe has by default */
  const isDefaultSearch = (url, words) => {
    const [is, engine] = [new URL(url), new URL(urlM.DEFAULT_SEARCH)]
    assert.deepEqual([is.protocol, is.host, is.pathname, is.search, is.hash], ['https:', engine.host, '/search', '?q=' + words, ''])
  }
  const SHAPE_STYLES = [
    { id: 'style_1', hostPattern: 'a.example', enabled: true, colors: { bg: '#fff' }, css: 'p{}', js: 'x()', hiddenSelectors: ['.ad'], font: 'monospace', fontScale: 1.2 },
    { id: 'style_2', hostPattern: '*', enabled: false, colors: {}, css: '', js: '', hiddenSelectors: [] }
  ]
  const shapeState = (settings = {}, more = {}) => ({
    schemaVersion: 1,
    profiles: [{ id: 'profile_p', name: 'Personal', partition: 'persist:profile-profile_p', createdAt: 1 }],
    spaces: [{ id: 'space_1', name: 'Personal', icon: 'home', profileId: 'profile_p', theme: { colors: ['#ffffff'], angle: 150, noise: 0.18, appearance: 'auto' }, order: 0 }],
    items: [SHAPE_ITEM],
    archive: [],
    settings: { ...SHAPE_SETTINGS, ...settings },
    styles: SHAPE_STYLES,
    ...more
  })
  /** what is loaded from a file with these settings, and how much of it was damaged */
  const loadedWith = async (settings, more) => {
    const { migrate } = await withoutApp('../src/main/state/Store.ts')
    const report = { dropped: 0 }
    const state = migrate(JSON.parse(JSON.stringify(shapeState(settings, more))), report)
    return { state, settings: state.settings, dropped: report.dropped }
  }

  await hunt('stateshape89 a state file with every setting well-formed loads to the same settings, styles and tabs, with no damage counted', async () => {
    const { state, dropped } = await loadedWith()
    const given = shapeState()
    assert.deepEqual(state, given)
    assert.deepEqual(Object.keys(state.settings).sort(), Object.keys(given.settings).sort())
    assert.equal(dropped, 0)
    // a file of an earlier version, with few settings: the defaults for the others, and no damage either
    const { migrate } = await withoutApp('../src/main/state/Store.ts')
    const { defaultSettings } = await import('../src/main/state/defaults.ts')
    const report = { dropped: 0 }
    assert.deepEqual(migrate({ ...given, settings: { adblock: false } }, report).settings, { ...defaultSettings(), adblock: false })
    assert.deepEqual(migrate({ ...given, settings: undefined }, report).settings, defaultSettings())
    assert.equal(report.dropped, 0)
  })

  await hunt('stateshape89 saved windows that are no list load as none, and entries of the list that are no window are left out', async () => {
    for (const windows of [{}, 'x', 5, true]) {
      const { settings, dropped } = await loadedWith({ windows })
      assert.equal((settings.windows ?? []).filter((x) => x).length, 0)
      assert.equal(dropped, 1)
    }
    const { settings, dropped } = await loadedWith({ windows: [null, ...SHAPE_SETTINGS.windows, 7] })
    assert.deepEqual(settings.windows, SHAPE_SETTINGS.windows)
    assert.equal(dropped, 2)
  })

  await hunt('stateshape89 a state file whose settings had to be repaired is kept as a copy and does not replace the backup', async () => {
    const { Store } = await withoutApp('../src/main/state/Store.ts')
    const good = JSON.stringify(shapeState())
    const priv = { profiles: [...shapeState().profiles, { id: 'private_1', name: 'Private', partition: 'incognito-1', incognito: true, createdAt: 1 }] }
    for (const [what, bad] of [['windows', shapeState({ windows: {} })], ['a style', shapeState({}, { styles: [{ id: 'style_3' }] })], ['windows, with a private entry', shapeState({ windows: {} }, priv)]]) {
      await withFolder({ 'state.json': bad, 'state.json.backup': good }, (dir) => {
        const store = new Store(dir)
        store.flush()
        const names = fs.readdirSync(dir)
        assert.equal(fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8'), good, what + ': the backup was replaced')
        assert.equal(names.filter((f) => /^state\.json\.corrupt-\d+$/.test(f)).length, 1, what + ': no copy of the damaged file')
        assert.deepEqual(store.state.items, [SHAPE_ITEM])
      })
    }
    // a well-formed one is the next backup, with no copy
    await withFolder({ 'state.json': good, 'state.json.backup': '{}' }, (dir) => {
      new Store(dir).flush()
      assert.equal(fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8'), good)
      assert.deepEqual(fs.readdirSync(dir).sort(), ['state.json', 'state.json.backup'])
    })
  })

  await hunt('stateshape89 a changed shortcut that is no text is left out, and the others are kept', async () => {
    const { settings, dropped } = await loadedWith({ shortcuts: { 'tab.close': 5, 'find.open': { a: 1 }, ...SHAPE_SETTINGS.shortcuts } })
    assert.equal(resolveBindings(settings.shortcuts).find((b) => b.id === 'tab.new').accelerator, 'Cmd+Shift+Y')
    assert.deepEqual(settings.shortcuts, SHAPE_SETTINGS.shortcuts)
    assert.equal(dropped, 2)
    assert.deepEqual((await loadedWith({ shortcuts: 'x' })).settings.shortcuts, {})
  })

  await hunt('stateshape89 a saved style that names no site is left out, and one with parts missing or of another kind is filled in, never turned on', async () => {
    const { stylesFor, styleCss } = await import('../src/main/styles/match.ts')
    const { state, dropped } = await loadedWith({}, { styles: [{ id: 'x', enabled: true }, { hostPattern: 'a.example' }, null, ...SHAPE_STYLES] })
    assert.deepEqual(stylesFor(state.styles, 'https://a.example/').map((s) => s.id), ['style_1'])
    assert.deepEqual(state.styles, SHAPE_STYLES)
    assert.equal(dropped, 3)
    const some = (await loadedWith({}, { styles: [{ id: 's', hostPattern: 'a.example', enabled: true, css: 'p{}' }, { id: 't', hostPattern: 'a.example', enabled: 'no', colors: { bg: 5, fg: '#000' }, css: 1, js: {}, hiddenSelectors: [null, '.x'], font: 3, fontScale: 'x' }] })).state.styles
    assert.deepEqual(some, [
      { id: 's', hostPattern: 'a.example', enabled: true, colors: {}, css: 'p{}', js: '', hiddenSelectors: [] },
      { id: 't', hostPattern: 'a.example', enabled: false, colors: { fg: '#000' }, css: '', js: '', hiddenSelectors: ['.x'] }
    ])
    for (const s of some) styleCss(s)
  })

  await hunt('stateshape89 site searches that are no list or have an entry with no keyword leave typed text with a space searchable', async () => {
    needs(urlM, 'resolveWithSettings')
    for (const siteSearch of [null, {}, [null, { name: 'No keyword' }, ...SHAPE_SETTINGS.siteSearch], [{ keyword: 'lo', urlTemplate: 5 }]]) {
      const { settings, dropped } = await loadedWith({ siteSearch })
      assert.equal(urlM.resolveWithSettings('two words', settings).url, 'https://search.test/?q=two%20words')
      assert.ok(dropped > 0)
      if (siteSearch?.length === 3) assert.equal(urlM.resolveWithSettings('lo cats', settings).url, 'http://127.0.0.1/?q=cats')
    }
    isDefaultSearch(urlM.resolveWithSettings('two words', (await loadedWith({ searchEngine: 5 })).settings).url, 'two%20words')
  })

  await hunt('stateshape89 saved extensions that are no list or have an entry that is none load, and what cannot be read of an entry allows nothing', async () => {
    const [a, b, c] = SHAPE_SETTINGS.extensions
    for (const extensions of [{}, 'x', [null]]) assert.deepEqual(((await loadedWith({ extensions })).settings.extensions ?? []).filter((x) => x.profileId === 'profile_p'), [])
    assert.deepEqual((await loadedWith({ extensions: [null, a, { id: 5, profileId: 'profile_p' }, b, { id: 'x' }, c] })).settings.extensions, [a, b, c])
    const one = async (change) => (await loadedWith({ extensions: [{ ...a, ...change }] })).settings.extensions[0]
    assert.equal((await one({ enabled: 'no' })).enabled, false)
    // any damage: off, held, and nothing of what was granted is left
    for (const [change, gone] of [[{ path: 5 }, 'path'], [{ path: '' }, 'path'], [{ source: 5 }, 'source'], [{ source: null }, 'source'], [{ version: 5 }, 'version'], [{ granted: 'tabs' }, 'granted'], [{ debugger: true }, 'debugger'], [{ enabled: 1 }, 'none']]) {
      const { [gone]: _gone, granted: _granted, debugger: _debugger, ...rest } = a
      assert.deepEqual(await one(change), { ...rest, enabled: false, needsApproval: [UNREAD_LIST] }, JSON.stringify(change))
    }
    assert.equal((await one({ version: 5, debugger: 'deny' })).debugger, 'deny')
    // an unpacked one is off, with nothing to approve
    assert.deepEqual((await loadedWith({ extensions: [{ ...c, enabled: 5 }] })).settings.extensions, [{ ...c, enabled: false }])
    // an update held for approval stays held: with the names that can be read, and a mark for the rest
    for (const [needsApproval, left] of [['history', []], [['history', 5], ['history']], [[{}, 'tabs', null, 'https://a.example/*'], ['tabs', 'https://a.example/*']], [{ 0: 'history' }, []], [null, []], [[], []]]) {
      const x = await one({ needsApproval })
      assert.deepEqual([x.enabled, x.needsApproval], [false, [...left, UNREAD_LIST]], JSON.stringify(needsApproval))
      assert.deepEqual((await one({ ...x })).needsApproval, x.needsApproval, 'the next start')
    }
    for (const granted of ['tabs', { permissions: 'tabs', origins: [] }, { permissions: ['tabs', 5], origins: [] }, { permissions: ['tabs'] }]) assert.equal((await one({ granted })).granted, undefined)
  })

  await hunt('stateshape89 a state rebuilt from nothing archives no tab by itself and asks where to save, and a first start has the defaults', async () => {
    const { Store } = await withoutApp('../src/main/state/Store.ts')
    const seen = (dir) => {
      const error = console.error
      console.error = () => undefined
      try {
        const store = new Store(dir)
        store.flush()
        const { archiveAfter, askDownloadLocation, onboarded } = store.state.settings
        return { profiles: store.state.profiles.length, own: store.state.profiles[0].id === 'profile_p', archiveAfter, askDownloadLocation, onboarded }
      } finally {
        console.error = error
      }
    }
    await withFolder({ 'state.json': JSON.stringify(shapeState()).slice(0, -20) }, (dir) => assert.deepEqual(seen(dir), { profiles: 1, own: true, archiveAfter: 'never', askDownloadLocation: true, onboarded: false }))
    await withFolder({}, (dir) => assert.deepEqual(seen(dir), { profiles: 1, own: false, archiveAfter: '12h', askDownloadLocation: undefined, onboarded: false }))
  })

  await hunt('stateshape89 link rules: one that cannot be read whole is left out, as it would hold for more links without the part that cannot', async () => {
    const { matchRule } = await import('../src/main/linkrules/LinkRules.ts')
    const [rule] = SHAPE_SETTINGS.linkRules
    const { settings, dropped } = await loadedWith({ linkRules: [null, { id: 'x', pattern: 5, sourceApp: 'Example App', spaceId: 'space_1' }, { id: 'y', pattern: 'b.example', sourceApp: 7, spaceId: 'space_1' }, { id: 'z' }, rule] })
    assert.equal(matchRule(settings.linkRules, 'https://code.test/', 'Example App').id, 'rule_1')
    assert.deepEqual(settings.linkRules, [rule])
    assert.equal(dropped, 4)
    assert.deepEqual((await loadedWith({ linkRules: {} })).settings.linkRules, [])
  })

  await hunt('stateshape89 site permissions, app links and sites with ads: an answer that cannot be read is none', async () => {
    const site = 'https://a.example'
    const asked = (await loadedWith({ sitePermissions: { [site]: { camera: 'yes', microphone: true, location: 'deny' }, 'https://b.example': 'allow', 'https://c.example': { camera: 1 } }, appLinks: { [site]: { apptwo: {}, appone: 'deny' }, 'https://b.example': ['allow'] } })).settings
    assert.deepEqual(asked.sitePermissions, { [site]: { location: 'deny' } })
    assert.deepEqual(asked.appLinks, { [site]: { appone: 'deny' } })
    assert.equal((await loadedWith({ sitePermissions: 'allow' })).settings.sitePermissions, undefined)
    assert.deepEqual((await loadedWith({ adblockAllow: ['a.example', null, 5, ''] })).settings.adblockAllow, ['a.example'])
    assert.equal((await loadedWith({ adblockAllow: 'a.example' })).settings.adblockAllow, undefined)
  })

  await hunt('stateshape89 a single setting of another kind falls to the choice that does nothing by itself and allows nothing more', async () => {
    const wrong = { archiveAfter: 5, sidebarWidth: 'wide', sidebarVisible: 'no', searchEngine: {}, adblock: 'off', appearance: 1, pipAuto: 'yes', onboarded: 'yes', downloadDirectory: 5, askDownloadLocation: 'yes', wasDefaultBrowser: 1, searchSuggest: {}, secureDns: 5, secureDnsTemplate: 5, httpsFirst: 'off', doNotTrack: 1, appsReadPages: 'yes', addressBarInFullScreen: 1, spacesEnabled: 'yes', windowBounds: 5, sidePanelWidth: 'x' }
    const { settings, dropped } = await loadedWith(wrong)
    // (none for a setting that is unset until the person picks something)
    const repaired = { archiveAfter: 'never', sidebarWidth: 260, sidebarVisible: true, searchEngine: '', adblock: true, appearance: 'auto', pipAuto: false, onboarded: true, askDownloadLocation: true, doNotTrack: true, spacesEnabled: true }
    for (const key of Object.keys(wrong)) assert.deepEqual(settings[key], repaired[key], key)
    assert.equal(dropped, Object.keys(wrong).length)
    // settings that are none at all: the same for each
    const none = (await loadedWith({}, { settings: 'x' })).settings
    for (const key of Object.keys(wrong)) assert.deepEqual(none[key], repaired[key], key)
    assert.deepEqual([none.siteSearch, none.shortcuts, none.linkRules, none.extensions], [[], {}, [], undefined])
    assert.equal((await loadedWith({}, { settings: null })).dropped, 1)
    assert.deepEqual((await loadedWith({ siteSearch: 5 })).settings.siteSearch, [])
    // what was repaired is no damage at the next start
    assert.equal((await loadedWith(none)).dropped, 0)
  })

  await hunt('stateshape89 no tab is archived by itself after the time to archive tabs could not be read', async () => {
    for (const archiveAfter of [5, '13h', null, {}, ['24h']]) assert.equal((await loadedWith({ archiveAfter })).settings.archiveAfter, 'never', JSON.stringify(archiveAfter))
    for (const archiveAfter of ['12h', '24h', '7d', '30d', 'never']) assert.equal((await loadedWith({ archiveAfter })).settings.archiveAfter, archiveAfter)
  })

  await hunt('stateshape89 with a downloads folder that cannot be read, where to save is asked, and with one that can the answer stays', async () => {
    const asks = async (settings) => (await loadedWith(settings)).settings.askDownloadLocation
    assert.equal(await asks({ downloadDirectory: 5, askDownloadLocation: false }), true)
    assert.equal(await asks({ askDownloadLocation: false, downloadDirectory: 'Files' }), true)
    assert.equal(await asks({ askDownloadLocation: false }), false)
  })

  await hunt('stateshape89 with a search engine that cannot be read no typed text is sent for suggestions, and a search still works', async () => {
    const { settings } = await loadedWith({ searchEngine: 5 })
    const { endpointFor } = await withoutApp('../src/main/search/Suggest.ts')
    const was = process.env.SWYR_TEST
    delete process.env.SWYR_TEST
    try {
      assert.equal(endpointFor(settings), null)
      assert.match(endpointFor({ ...settings, searchEngine: SHAPE_SETTINGS.searchEngine }), /^https:\/\/search\.test\/ac\//)
      // (a built-in engine has suggestions of its own, whatever address was typed for another)
      const own = endpointFor({ ...settings, searchEngine: urlM.DEFAULT_SEARCH })
      assert.equal(own, suggestEndpoint(urlM.DEFAULT_SEARCH))
      assert.match(own, /^https:\/\/(?!search\.test\/).*\{query\}/)
    } finally {
      if (was !== undefined) process.env.SWYR_TEST = was
    }
    isDefaultSearch(urlM.searchUrl('a b', settings.searchEngine), 'a%20b')
  })

  /** fn with a store of these documents (their files, by id), and what tells the files there with their text */
  const withDocuments = async (docs, fn) => {
    const { DocumentStore } = await withoutApp('../src/main/documents/DocumentStore.ts')
    await withFolder(Object.fromEntries(Object.entries(docs).map(([id, body]) => [`${id}.json`, body])), async (dir) => {
      const store = new DocumentStore(dir)
      const texts = () => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]))
      try {
        await fn(store, texts)
      } finally {
        store.flush()
      }
    })
  }
  const copiesOf = (texts, id) => Object.entries(texts).filter(([f]) => f.startsWith(`${id}.json.corrupt-`)).map(([, text]) => text)

  await hunt('stateshape89 a note or canvas file that did not load whole is kept beside it before it is written over', async () => {
    const shape = { id: 'e1', type: 'rectangle', x: 1, y: 2 }
    const board = { id: 'd', kind: 'canvas', title: 'Board', elements: [shape], appState: {}, files: {}, updatedAt: 1 }
    const note = { id: 'd', kind: 'note', title: 'Note', markdown: 'words', updatedAt: 1 }
    const damaged = [{ ...board, elements: { 0: shape } }, { ...board, elements: 'x' }, { ...board, elements: undefined }, { ...board, elements: [shape, null] }, { ...board, files: ['x'] }, { ...board, appState: 5 }, { ...note, markdown: ['words'] }, { ...note, markdown: undefined }, { ...note, title: { a: 1 } }]
    for (const doc of damaged) {
      const text = JSON.stringify(doc)
      await withDocuments({ d: text }, (store, texts) => {
        const got = store.get('d')
        assert.equal(got.kind, doc.kind)
        store.put(got)
        store.flush()
        assert.deepEqual(copiesOf(texts(), 'd'), [text], text)
        // one copy: the file is whole from here on
        store.put(got)
        store.flush()
        assert.equal(copiesOf(texts(), 'd').length, 1)
        assert.deepEqual(store.list().map((x) => x.id), ['d'])
      })
    }
    // a file that is no document at all, or does not parse, written over by an import
    for (const text of ['{"kind":"canvas","elements":[', 'null', '{"kind":"list"}']) {
      await withDocuments({ d: text }, (store, texts) => {
        assert.equal(store.get('d'), undefined)
        store.put({ ...note })
        store.flush()
        assert.deepEqual(copiesOf(texts(), 'd'), [text], text)
      })
    }
    // a well-formed one is written as before, with no copy
    for (const doc of [board, note]) {
      await withDocuments({ d: doc }, (store, texts) => {
        assert.deepEqual(store.get('d'), doc)
        store.put(store.get('d'), { touch: false })
        store.flush()
        assert.deepEqual(texts(), { 'd.json': JSON.stringify(doc) })
      })
    }
  })

  await hunt('stateshape89 a damaged note file stays as it is while no copy of it can be made', async () => {
    const text = JSON.stringify({ id: 'd', kind: 'note', title: 'Note', markdown: 5, updatedAt: 1 })
    await withDocuments({ d: text }, (store, texts) => {
      const told = []
      store.onUnsaved = (id) => told.push(id)
      const copyFileSync = fs.copyFileSync
      const error = console.error
      try {
        console.error = () => undefined
        fs.copyFileSync = () => {
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
        }
        store.put({ ...store.get('d'), markdown: 'new' })
        store.flush()
        assert.deepEqual(texts(), { 'd.json': text })
        assert.deepEqual(told, ['d'], 'nobody is told that the change is not saved')
        // tried again: said once
        store.flush()
        assert.deepEqual([texts(), told], [{ 'd.json': text }, ['d']])
      } finally {
        fs.copyFileSync = copyFileSync
        console.error = error
      }
      store.flush()
      assert.deepEqual(copiesOf(texts(), 'd'), [text])
      assert.equal(JSON.parse(texts()['d.json']).markdown, 'new')
    })
  })

  await hunt('stateshape89 five copies of a damaged document file are kept at most, and deleting the document takes its own', async () => {
    const text = JSON.stringify({ id: 'd', kind: 'note', title: 'Note', markdown: 5, updatedAt: 1 })
    const old = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`d.json.corrupt-${n}`, `old ${n}`]))
    const { DocumentStore } = await withoutApp('../src/main/documents/DocumentStore.ts')
    await withFolder({ 'd.json': text, 'd2.json': text, 'd2.json.corrupt-1': 'other', ...old }, (dir) => {
      const store = new DocumentStore(dir)
      store.put(store.get('d'))
      store.flush()
      const names = () => fs.readdirSync(dir).sort()
      const left = names().filter((f) => f.startsWith('d.json.corrupt-'))
      assert.deepEqual(left.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).sort(), ['old 3', 'old 4', 'old 5', 'old 6', text].sort())
      store.remove('d')
      assert.deepEqual(names(), ['d2.json', 'd2.json.corrupt-1'])
    })
  })

  await hunt('docread90 a note or canvas file that does not parse, is empty or cannot be read is known as such, and stays as it is', async () => {
    const texts0 = { cut: '{"id":"cut","kind":"note","markdown":"wor', empty: '', none: 'null', list: '{"kind":"list"}', locked: '{"kind":"note","title":"Locked","markdown":"words"}', fine: '{"kind":"note","title":"Fine","markdown":"words"}' }
    await withDocuments(texts0, async (store, texts) => {
      const locked = path.join(store.dir, 'locked.json')
      fs.chmodSync(locked, 0o000)
      try {
        assert.deepEqual(store.list().map((d) => d.id), ['fine'])
        assert.deepEqual(store.unreadable().sort(), ['cut', 'empty', 'list', 'locked', 'none'])
        for (const id of Object.keys(texts0)) assert.equal(Boolean(store.get(id)), id === 'fine')
        store.put(store.get('fine'), { touch: false })
        store.flush()
      } finally {
        fs.chmodSync(locked, 0o600)
      }
      const { 'fine.json': _fine, ...rest } = texts()
      assert.deepEqual(rest, Object.fromEntries(Object.entries(texts0).filter(([id]) => id !== 'fine').map(([id, text]) => [`${id}.json`, text])))
      // one that can be read again is a document again, and one whose file is gone is none
      fs.unlinkSync(path.join(store.dir, 'cut.json'))
      assert.deepEqual(store.unreadable().sort(), ['empty', 'list', 'none'])
      assert.deepEqual(store.list().map((d) => d.id).sort(), ['fine', 'locked'])
      assert.deepEqual([store.isUnreadable('cut'), store.isUnreadable('empty'), store.isUnreadable('fine')], [false, true, false])
      // deleting it takes its file
      assert.equal(store.remove('empty'), true)
      assert.deepEqual([store.unreadable().sort(), fs.existsSync(path.join(store.dir, 'empty.json'))], [['list', 'none'], false])
    })
  })

  await hunt('notesave93 a document whose file cannot be removed is not deleted, and stays as it was', async () => {
    await withDocuments({ fine: '{"kind":"note","title":"Fine","markdown":"words"}', cut: '{"kind":"no' }, async (store, texts) => {
      const before = texts()
      fs.chmodSync(store.dir, 0o555)
      try {
        for (const id of ['fine', 'cut']) assert.equal((store.get(id), store.remove(id)), false, id)
        assert.deepEqual([store.list().map((d) => d.id), store.unreadable()], [['fine'], ['cut']])
      } finally {
        fs.chmodSync(store.dir, 0o755)
      }
      assert.deepEqual(texts(), before)
      for (const id of ['fine', 'cut']) assert.equal(store.remove(id), true, id)
      assert.deepEqual([texts(), store.list(), store.unreadable()], [{}, [], []])
      // one that was not read before, and one there is none of
      fs.writeFileSync(path.join(store.dir, 'later.json'), before['fine.json'])
      assert.deepEqual([store.remove('later'), texts(), store.remove('later')], [true, {}, false])
    })
  })

  await hunt('quit94 the temporary file of a write that failed goes with the next write and with the document, and is no document', async () => {
    const note = (id, markdown) => ({ id, kind: 'note', title: 'Note', markdown, updatedAt: 1 })
    await withDocuments({ d: note('d', 'old') }, (store, texts) => {
      const { renameSync, rmSync } = fs
      const error = console.error
      const names = () => Object.keys(texts())
      /** fn while no file can be given its name */
      const failing = (fn) => {
        fs.renameSync = () => {
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
        }
        console.error = () => undefined
        try {
          fn()
        } finally {
          fs.renameSync = renameSync
          console.error = error
        }
      }
      const failed = (markdown) =>
        failing(() => {
          store.put(note('d', markdown))
          store.flush()
        })
      failed('new')
      assert.deepEqual([names(), JSON.parse(texts()['d.json']).markdown], [['d.json', 'd.json.tmp'], 'old'])
      assert.deepEqual(new store.constructor(store.dir).list().map((d) => [d.id, d.markdown]), [['d', 'old']], 'it is taken for a document')
      store.flush()
      assert.deepEqual([names(), JSON.parse(texts()['d.json']).markdown], [['d.json'], 'new'])
      failed('newer')
      failing(() => store.setThumbnail('d', 'data:image/png;base64,AAAA'))
      assert.deepEqual(names(), ['d.json', 'd.json.tmp', 'd.thumb.png.tmp'])
      assert.equal(store.remove('d'), true)
      assert.deepEqual(names(), [], 'it stays when the document is deleted')
      // one whose first write failed has no other file
      failed('first')
      assert.deepEqual([names(), store.remove('d'), names()], [['d.json.tmp'], true, []])
      // one that cannot be removed is logged, and the document is deleted all the same
      failed('last')
      const logged = []
      try {
        fs.rmSync = (file, opts) => {
          if (String(file).endsWith('.json.tmp')) throw new Error('busy')
          return rmSync(file, opts)
        }
        console.error = (...args) => logged.push(args.join(' '))
        assert.equal(store.remove('d'), true)
      } finally {
        fs.rmSync = rmSync
        console.error = error
      }
      assert.deepEqual([store.list(), logged.length], [[], 1])
      assert.match(logged[0], /could not remove d\.json\.tmp/)
    })
  })

  await hunt('quit94 a documents folder that cannot be listed is known as such and tried again', async () => {
    await withDocuments({ fine: '{"kind":"note","title":"Fine","markdown":"words"}' }, async (store) => {
      fs.chmodSync(store.dir, 0o000)
      try {
        assert.deepEqual([store.list(), store.isFolderUnread()], [[], true])
      } finally {
        fs.chmodSync(store.dir, 0o755)
      }
      assert.deepEqual([store.list().map((d) => d.id), store.isFolderUnread()], [['fine'], false])
      const none = new store.constructor(path.join(store.dir, 'none'))
      assert.deepEqual([none.list(), none.isFolderUnread()], [[], false], 'no folder is no documents')
    })
  })

  if (fails.length) {
    console.log(`unit: ${fails.length} failed: ${fails.join(' | ')}`)
    process.exit(1)
  }
}

const rule = (pattern, url) => linkRules.ruleMatches(pattern, url)
test('link rules: the host of a rule is matched against the host alone, its path against the path', () => {
  const maps = '*.google.com/maps*'
  for (const url of ['https://www.google.com/maps', 'https://docs.google.com/maps/x', 'https://DOCS.Google.com/Maps?q=1', 'https://docs.google.com./maps', 'https://me:pw@docs.google.com/maps']) assert.ok(rule(maps, url), url)
  for (const url of [
    'https://evil.example/x.google.com/maps',
    'https://evil.example/www.google.com/maps/',
    'https://evil.example/?u=www.google.com/maps',
    'https://evil.example/#www.google.com/maps',
    'https://www.google.com@evil.example/maps',
    'https://www.google.com%2Fmaps@evil.example/maps',
    'https://www.google.com.evil.example/maps',
    'https://www.google.com.evil.example/x.google.com/maps',
    'https://evilgoogle.com/maps',
    'https://www.google.com/other/maps'
  ]) assert.ok(!rule(maps, url), url)
  assert.ok(rule('*.google.*/maps*', 'https://www.google.co.uk/maps'))
  assert.ok(!rule('*.google.*/maps*', 'https://www.google.example/x/maps'), 'the * of the host goes into the path')
  assert.ok(rule('github.com/*/issues', 'https://www.github.com/org/repo/issues'), 'a * of the path takes a /')
  assert.ok(!rule('github.com/*', 'https://evil.example/github.com/x'))
  assert.ok(rule('*/maps*', 'https://any.example/maps/1'))
  assert.ok(!rule('/maps*', 'https://any.example/maps/1'), 'a rule with no host')
})
test('link rules: capitals and the dot at the end of a host name', () => {
  assert.ok(rule('GitHub.com', 'https://GITHUB.com./x'))
  assert.ok(rule('github.com.', 'https://gist.github.com/'))
  assert.ok(rule('GitHub.com./Org', 'https://github.com/org/repo'))
  assert.ok(rule('*.github.com', 'https://github.com./'))
  assert.ok(!rule('github.com', 'https://github.com.evil.example/'))
})
test('link rules: a port', () => {
  assert.ok(rule('localhost:3000', 'http://localhost:3000/app'))
  assert.ok(rule('http://localhost:3000/', 'http://localhost:3000/'))
  assert.ok(!rule('localhost:3000', 'http://localhost:3001/'))
  assert.ok(!rule('localhost:3000', 'http://localhost/'))
  assert.ok(!rule('localhost:3000', 'http://evil.example:3000/localhost:3000'))
  assert.ok(!rule('localhost:3000', 'http://localhost:3000@evil.example/'))
  assert.ok(rule('localhost', 'http://localhost:3000/'), 'no port in the rule is any port')
  assert.ok(rule('example.com:443', 'https://www.example.com/') && !rule('example.com:443', 'http://example.com/'), 'the port an address leaves out')
  assert.ok(rule('example.com:80', 'http://example.com/'))
  assert.ok(rule('localhost:3000/app', 'http://localhost:3000/app/x') && !rule('localhost:3000/app', 'http://localhost:3000/apple'))
  assert.ok(rule('*.example.com:8443/a*', 'https://x.example.com:8443/abc') && !rule('*.example.com:8443/a*', 'https://x.example.com/abc'))
  const rules = [{ id: 'any', pattern: 'localhost' }, { id: 'port', pattern: 'localhost:3000' }]
  assert.equal(linkRules.matchRule(rules, 'http://localhost:3000/').id, 'port')
  assert.equal(linkRules.matchRule(rules, 'http://localhost:4000/').id, 'any')
})
test('link rules: an IPv6 host', () => {
  assert.ok(rule('[::1]', 'http://[::1]:3000/') && rule('::1', 'http://[::1]/'))
  assert.ok(rule('[::1]:3000', 'http://[::1]:3000/x') && !rule('[::1]:3000', 'http://[::1]:3001/x'))
  assert.ok(rule('[2001:DB8:0:0::1]/a', 'https://[2001:db8::1]/a/b') && !rule('[2001:db8::1]', 'https://[2001:db8::2]/'))
  assert.ok(!rule('[no address]', 'https://example.com/') && !rule('a:b:c', 'https://example.com/'))
})
test('link rules: a site with a ?, a #, a name, a password or a * for its port in it is no host, and matches nothing', () => {
  for (const [pattern, url] of [
    ['localhost:3000?x=1', 'http://localhost:3000/?x=1'],
    ['localhost:3000?x=1', 'http://localhost:4000/'],
    ['localhost:*', 'http://localhost:3000/'],
    ['localhost:*', 'http://localhost/'],
    ['localhost:3000#a', 'http://localhost:3000/#a'],
    ['localhost:3000#a', 'http://localhost/'],
    ['[::1]:3000?x=1', 'http://[::1]:4000/'],
    ['[::1]?x', 'http://[::1]/'],
    ['user:pw@example.com', 'https://example.com/'],
    ['user:pw@example.com', 'https://user:pw@example.com/'],
    ['user:pw@example.com:443/a', 'https://example.com/a'],
    ['https://user:pw@example.com/', 'https://www.example.com/'],
    ['user@example.com', 'https://example.com/']
  ]) assert.ok(!rule(pattern, url), `${pattern} matches ${url}`)
})
test('link rules: what a * in the host no longer takes', () => {
  assert.ok(rule('*/docs', 'https://any.example/docs') && !rule('*/docs', 'https://any.example/team/docs'))
  assert.ok(rule('github*/issues', 'https://github.com/issues') && !rule('github*/issues', 'https://github.com/org/repo/issues'))
})
test('link rules: where a * may stop', () => {
  const at = (glob, p) => rule('x.example/' + glob, 'https://x.example/' + p)
  assert.ok(at('*', '') && at('a*', 'a') && at('a*a', 'aa') && at('**a**', 'bab') && at('*ab*ab', 'abab') && at('a*b*c', 'a1b2b3c') && at('A*', 'Abc'))
  assert.ok(!at('a*a', 'a') && !at('*ab*ab', 'ab') && !at('*ab*ab', 'aab') && !at('a*b*c', 'acb') && !at('*b', 'bc') && !at('a.*', 'ab1'))
})
test('link rules: many stars and a very long address', () => {
  // (stopped after a second: matched by trying every place for every star, these take longer than anyone waits)
  const long = 'https://x.example/' + 'a'.repeat(100_000)
  const answer = (pattern) => vm.runInNewContext('f()', { f: () => rule(pattern, long) }, { timeout: 1000 })
  assert.equal(answer('x.example/' + '*a'.repeat(30) + '*b'), false)
  assert.equal(answer('x.example/' + '*a'.repeat(30) + '*'), true)
  assert.equal(answer('x.example/' + '*'.repeat(30) + 'b'), false)
})
test('link rules: Remove takes the rule with the id, and by pattern one that has no id', () => {
  const rules = [{ id: 'a', pattern: 'x.example' }, { id: 'b', pattern: 'x.example', sourceApp: 'Mail' }, { pattern: 'x.example' }, { pattern: 'y.example' }]
  const left = (id, pattern) => linkRules.withoutRule(rules, id, pattern).map((r) => rules.indexOf(r))
  assert.deepEqual(left('a', 'x.example'), [1, 2, 3])
  assert.deepEqual(left('none', 'x.example'), [0, 1, 2, 3])
  assert.deepEqual(left(undefined, 'x.example'), [0, 1, 3])
  assert.deepEqual(left(undefined, undefined), [0, 1, 2, 3])
})
test('why an import failed: a file that could not be read, and one that is not the right kind', () => {
  const says = { missing: 'missing', wrong: 'wrong' }
  const why = (code) => importer.importFailure(Object.assign(new Error(`${code}: open '/Users/someone/file'`), { code }), says)
  assert.equal(why('ENOENT'), 'missing')
  for (const code of ['EPERM', 'EACCES']) {
    assert.match(why(code), /^macOS blocked reading that file\. /)
    assert.equal(importer.importFailure({ code }, { ...says, blocked: 'blocked' }), 'blocked')
  }
  for (const code of ['EISDIR', 'EIO', 'EMFILE']) assert.equal(why(code), 'That file could not be read.')
  // (too large to be read as text, or at all)
  for (const code of ['ERR_STRING_TOO_LONG', 'ERR_FS_FILE_TOO_LARGE']) assert.equal(why(code), 'That file could not be read.')
  assert.equal(why('ERR_SQLITE_ERROR'), 'wrong')
  for (const err of [new SyntaxError('Unexpected token'), null, undefined, 'text']) assert.equal(importer.importFailure(err, says), 'wrong')
})
test('the message of an import of bookmarks', () => {
  assert.equal(importer.bookmarksImported(1), 'Imported 1 bookmark')
  assert.equal(importer.bookmarksImported(3, 0), 'Imported 3 bookmarks')
  assert.equal(importer.bookmarksImported(2000, 3000), 'Imported 2000 bookmarks. 3000 more were left out: one import takes 2000 at most')
})

// ----- the texts of an import (BUGS.md row 2987)
const { importableMarkdown } = await import('../src/main/state/ImportData.ts')
const { cleanNoteMarkdown, plainBrackets } = await import('../src/main/state/noteMarkdown.ts')
/** a text as an import cleans it. Each time the last pass must find nothing left to do, without the time limit for links */
const cleaned = (md) => {
  const text = importableMarkdown(md)
  cleanNoteMarkdown(md, Infinity, (before) => {
    assert.ok(plainBrackets(before) === before, JSON.stringify([md, before, plainBrackets(before)]).slice(0, 2000))
    return before
  })
  return text
}
test('note import: a note without a < that could begin HTML comes in as it was', () => {
  for (const md of [
    '# A\n\n- one\n- [ ] two\n\n> three\n\n```js\nif (a > b) run()\n```\n\n[a](https://a.example) **b** `c` \\[d\\]\n',
    '1<2, <3, x <- 1, a <= b, a <',
    'an entity &lt;b&gt; &amp;lt; &amp; &#60;i&#62; stays'
  ])
    assert.equal(cleaned(md), md)
})
test('note import: in a block of code each < that could begin HTML becomes &lt;, in text tags and comments go and the others become &lt;', () => {
  for (const [md, want] of [
    ['if (a<b) run()\n\nmore', 'if (a&lt;b) run()\n\nmore'],
    ['Use `if (a<b) run()` and `<div>` here', 'Use `if (a&lt;b) run()` and `` here'],
    ['    if (a<b) run()', '    if (a&lt;b) run()'],
    ['- a\n  ```\n  a<b\n  ```\n\nafter', '- a\n  ```\n  a&lt;b\n  ```\n\nafter'],
    ['```\na<b\n\nno end', '```\na&lt;b\n\nno end'],
    ['```js\nif (a<b) run()\n```', '```js\nif (a&lt;b) run()\n```'],
    ['```\nList<String> x\n```\nList<String> x', '```\nList&lt;String> x\n```\nList x'],
    ['~~~\n```\n<!-- c --> <b>d</b> <https://a.example>\n~~~', '~~~\n```\n&lt;!-- c --> &lt;b>d&lt;/b> &lt;https://a.example>\n~~~'],
    ['````\n```\n<i>\n```\n````\n<i>', '````\n```\n&lt;i>\n```\n````\n'],
    ['a <!-- b\n\n```\n<i>\n```\nc --> d', 'a &lt;!-- b\n\n```\n&lt;i>\n```\nc --> d'],
    ['a <u>word</u> b', 'a word b'],
    ['`a <` b', '`a &lt;` b'],
    ['text <!-- open\n\nand the rest', 'text &lt;!-- open\n\nand the rest'],
    ['a <!-- c -->\n\nb <!--> c <!---> d', 'a \n\nb  c  d'],
    ['<b>bold</b> <img src="https://far.example/x.png"> t<br/>', 'bold  t'],
    ['> ```\n> a<b\n> ```\nif a<b and c\n> d', '> ```\n> a&lt;b\n> ```\nif a&lt;b and c\n> d'],
    ['<img\n  src="https://far.example/x.png"\n> t', ' t'],
    ['<img src="https://far.example/x.png" onerror="run()"\n alt=x> t', ' t'],
    ["n<m with p='->'\n\nsecond paragraph of notes\n\nthird p='x' >\ntail", "n&lt;m with p='->'\n\nsecond paragraph of notes\n\nthird p='x' >\ntail"],
    ['if a<b title="x > y" then more > end', 'if a&lt;b title="x > y" then more > end'],
    ['a <b and c\n\nsecond paragraph\n\nd > e', 'a &lt;b and c\n\nsecond paragraph\n\nd > e'],
    ['<a title="1>0 `" href=\'https://a.example/\'>x</a>', '&lt;a title="1>0 `" href=\'https://a.example/\'>x'],
    ['<im<b>g src=x> t', '&lt;img src=x> t'],
    ['<<b>i>x', '&lt;i>x'],
    ['a <b && c> d', 'a &lt;b && c> d'],
    ['<https://a.example/x> on', 'https://a.example/x on'],
    ['<?a b?> <![CDATA[x]]> <!DOCTYPE x> </ <\\!--', '&lt;?a b?> &lt;[CDATA[x]]> &lt;!DOCTYPE x> &lt;/ &lt;\\!--'],
    ['[mail](mailto:me@a.example) a<b', '[mail] a&lt;b'],
    ['a<b\r\n```\ra<b\r```', 'a&lt;b\n```\na&lt;b\n```']
  ]) {
    assert.equal(cleaned(md), want, JSON.stringify(md))
    assert.equal(cleaned(want), want, JSON.stringify(want))
  }
})
/** the links, images and definitions of a text as the rules before these left them, to compare. (For a text without a <) */
const linksBefore = (md) => {
  const target = (s, from) => {
    let depth = 0
    for (let i = from; i < s.length && s[i] !== '\n'; i++) {
      if (s[i] === '\\') i++
      else if (s[i] === '(') depth++
      else if (s[i] === ')' && depth-- === 0) return { end: i + 1, address: s.slice(from, i).trim().split(/\s/)[0] }
    }
    return null
  }
  const once = (text) => {
    let out = ''
    let last = 0
    for (let at = text.indexOf(']('); at >= 0; at = text.indexOf('](', last)) {
      if (/(?<!\\)(?:\\\\)*\\$/.test(text.slice(Math.max(0, at - 50), at))) {
        out += text.slice(last, at + 2)
        last = at + 2
        continue
      }
      const found = target(text, at + 2)
      const web = found && WEB_ADDRESS.test(found.address)
      out += text.slice(last, at) + (web ? text.slice(at, found.end) : found ? ']' : '] (')
      last = found ? found.end : at + 2
    }
    return (out + text.slice(last)).replace(/^ {0,3}\[([^\]\n]+)\]:[ \t]*([^\s>]*)[^\n]*$/gm, (line, _label, address) => (WEB_ADDRESS.test(address) ? line : ''))
  }
  for (let i = 0; i < 8; i++) {
    const next = once(md)
    if (next === md) return md
    md = next
  }
  return md.replace(/\]([(:])/g, '] $1')
}
/** a character as it is or by its number, with any backslashes before it */
const either = (char) => {
  const code = char.charCodeAt(0)
  return String.raw`(?:\\*\x${code.toString(16)}|&#0*${code};|&#[xX]0*${code.toString(16)};)`
}
const PAIR = new RegExp(either(']') + either('('), 'g')
/** a line that begins like a link definition: what may be before it, its label, its address and its title */
const DEFINED = new RegExp(String.raw`(?<=^|\n)(?:[ \t>\u00a0]|(?:[-*+]|(?:\d+|[ivxlcdm]+|[a-z]{1,2})[.)])(?=\s)(?:[ \t]+\[[ x]\](?=\s))?)*\[(?=[^\]]*[^\]\s])(?:\\[^]|[^[\]\\])+\]:[ \t]*(?:\n[ \t]*(?:>+[ \t]+)*)?(<[^\n]*>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*(?=\n|$)`, 'gi')
const WEB_ADDRESS = /^https?:\/\/[^\s]+$/i
/** the address after a ( as the reader takes it: to the next space, or to the ) without its ( */
const addressAfter = (md, at) => {
  const text = md.slice(at, at + 500).trimStart()
  let depth = 0
  let end = 0
  for (; end < text.length && !/[ \t\n]/.test(text[end]); end++) {
    if (text[end] === '\\' && /\S/.test(text[end + 1] ?? ' ')) end++
    else if (text[end] === '(') depth++
    else if (text[end] === ')' && --depth < 0) break
  }
  return text.slice(0, end).trim().replace(/\\([\p{P}\p{S}])/gu, '$1')
}
/**
 * the places in a cleaned text where a link, an image or a definition without a web address could begin, by its characters
 * alone: a ]( with something else after it, a ![ that is not a pasted image, and a line in the form of a definition. A ](
 * with a backslash counts too where a backslash may not be enough: after another [, a bare address or the marks of code
 */
const looseEnds = (md) => {
  const found = []
  for (const m of md.matchAll(PAIR)) {
    const end = m.index + m[0].length
    if (WEB_ADDRESS.test(addressAfter(md, end))) continue
    const before = md.slice(0, m.index)
    if (/!\[[^[\]\\\n<>]*$/.test(before) && m[0] === '](' && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*\)/i.test(md.slice(end))) continue
    const near = before.split(/\n[ \t]*\n/).at(-1)
    if (m[0] !== '](' && !near.replace(/\\[^]/g, '').includes('[') && !/(?::\/\/|www\.)\S*$/i.test(near) && !/(?:^|[^\\`])(?:```|~~~)[^\n]*$/.test(near)) continue
    found.push(md.slice(m.index, end + 30))
  }
  for (const m of md.matchAll(/(?<!\\)(?:\\\\)*!\[(?![^[\]\\\n<>]*\]\(data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*\))/gi)) found.push(md.slice(m.index, m.index + 30))
  for (const m of md.matchAll(DEFINED)) if (!WEB_ADDRESS.test(addressAfter(`${m[1]} `, 0))) found.push(m[0])
  return found
}
test('note import: the words of a line or a link stay, and the address of a link that is not to the web goes', () => {
  const kept = [
    // a line that begins with a label and a colon
    '[Note]: call Sam tomorrow',
    'one\n[Note]: call Sam tomorrow\ntwo',
    '[Note]: see notes.txt and call Sam',
    '> [Note]: call Sam\n\n- [Note]: call Sam',
    '[^1]: a footnote',
    '[Note]:\ncall Sam',
    // links, images and definitions
    '[a](https://a.example) ![i](data:image/png;base64,AAAA) [b][r]\n\n[r]: https://a.example/b "B"',
    '[router](http://[::1]:8080/ "admin")',
    '[router]: http://[::1]:8080/ "admin"',
    '[list](https://a.example/?q=[x][y]&z=[1])',
    '[a](https://a.example/x?u=https://b.example/y&z=1#part) and [a](https://a.example/a_b*c~d)',
    '[a](https://a.example\u00a0) end',
    '- [page](https://a.example/x_\\(y\\))',
    'some `code`\n\n- [page](https://a.example/x_\\(y\\))',
    '[Smith\nvs. Jones](https://a.example)',
    '> [Smith\n> no. 2](https://a.example)',
    '[see `list[0]` and `b`](https://a.example/x_(y)) then `c`',
    '[r]:\nhttps://a.example\n"home"\n\n[word][r]',
    '[page](https://a.example/x_(y)) and [page](https://a.example/x_\\(y\\))',
    '[page](https://a.example "it\'s #1 > 2") and [page](https://a.example \'one\') and [page](https://a.example (two))',
    '[**a** `b`\nc](https://a.example)',
    '[![i](data:image/png;base64,AAAA)](https://a.example)',
    '[a]: https://a.example\n[b]: https://b.example\n\n[one][a] [two][b]',
    '`[list](https://a.example/?q=[x])`',
    '```\n[a](https://a.example) list[0]\n```',
    '\\[a\\](b) a [b] (c) [d] : e',
    'a list[0] (1) and [b]: see the list',
    'a [b](https://b.example):http:// [::1] :8080/',
    '[r]: https://a.example\n    \'one\' "two" [b](https://b.example)'
  ]
  for (const md of kept) {
    assert.equal(cleaned(md), md)
    assert.deepEqual(looseEnds(md), [], md)
  }
  for (const [md, want] of [
    ['[Todo]: milk', '\\[Todo\\]: milk'],
    ['a [d]: e', 'a \\[d\\]: e'],
    ['a [b]:\n>https://b.example', 'a \\[b\\]:\n>https://b.example'],
    ['a [b] [d]: e', 'a [b] [d] : e'],
    ['[x\n\n![](mailto:y)\n\n]: mailto:z\n\n[word][x ]', '\\[x\n\n\n\n\\]: \n\n[word][x ]'],
    ['[x\n\n![](https://a.example/y)\n\n]: mailto:z\n\n[word][x ]', '\\[x\n\n\n\n\\]: \n\n[word][x ]'],
    ['[Email]:\nmailto:sam@a.example\n    see [s](https://a.example)', '\\[Email\\]:\n    see [s](https://a.example)'],
    ['[Note]: call Sam\n[r]: https://a.example\n\n[word][r]', '[Note]: call Sam\n\n[r]: https://a.example\n\n[word][r]'],
    ['[Todo]: milk\n[r]: https://a.example "home"\n\n[word][r]', '\\[Todo\\]: milk\n\n[r]: https://a.example "home"\n\n[word][r]'],
    ['[r]: mailto:me@a.example "me"\n\n[word][r]', '\\[r\\]:  "me"\n\n[word][r]'],
    ['[r]: notes.txt\n[r]: https://a.example\n\n[word][r]', '\\[r\\]: notes.txt\n\n[r]: https://a.example\n\n[word][r]'],
    ['[draft](notes.txt) and more words', '[draft] and more words'],
    ['[draft](notes.txt "of May") and more words', '[draft] and more words'],
    ['[draft](the old one) and more words', '\\[draft\\](the old one) and more words'],
    ['[a](b (c) d) e', '\\[a\\](b (c) d) e'],
    ['[write me](mailto:me@a.example) today', '[write me] today'],
    ['[me@a.example](mailto:me@a.example) today', '[me @a.example] today'],
    ['![dog](https://far.example/dog.png "Rex") barks', '[dog] barks'],
    ['![dog](mailto:me@a.example) barks', '[dog] barks'],
    ['![dog][r] ![dog][] ![dog]\n\n[r]: https://a.example/dog', '\\[dog\\]\\[r\\] \\[dog\\]\\[\\] \\[dog\\]\n\n\\[r\\]: '],
    ['![r](data:image/png;base64,AAAA) [word][r] ![dog]\n\n[r]: https://a.example\n[dog]: https://a.example/dog "Rex"', '![r](data:image/png;base64,AAAA) [word][r] \\[dog\\]\n\n[r]: https://a.example\n\\[dog\\]:  "Rex"'],
    ['one\n\n![](dog.png)\n\ntwo', 'one\n\n\n\ntwo'],
    ['[a](b)[c](d)', '\\[a\\][c]'],
    ['ab[](https://a.example)cd', 'ab[](https://a.example) cd'],
    ['*[a _[b]_(notes.txt)](https://a.example)*', '*[a _[b]_ (notes.txt)](https://a.example)*'],
    ['[page](https://a.example/x[1]_(y))', '[page](https://a.example/x[1]%5F%28y%29)'],
    ['[Todo]:\nmilk\n[r]: https://a.example\n    and [b](https://b.example)', '\\[Todo\\]:\nmilk\n[r]: https://a.example\n    and [b](https://b.example)'],
    ['**a __ftp__://b.example/x**', '**a __ftp__: //b.example/x**'],
    ['https://a.example)c[\\[ d](https://b.example)', 'https://a.example)c [\\[ d](https://b.example)'],
    ['[draft](notes.txt)(final)', '[draft] (final)'],
    ['[Todo]:\nmilk\n[r]: https://a.example\n\n[word][r]', '\\[Todo\\]:\nmilk\n\n[r]: https://a.example\n\n[word][r]'],
    ['[Email]:\nsam@a.example\n\nmore', '\\[Email\\]:\nsam @a.example\n\nmore'],
    ['[Email]:\nmailto:sam@a.example "Sam"\nmore', '\\[Email\\]:\n "Sam"\nmore'],
    ['[Email]:\nmailto:sam@a.example\n[r]: https://a.example\n\n[word][r]', '\\[Email\\]:\n\n[r]: https://a.example\n\n[word][r]'],
    ['> [Email]:\n> mailto:sam@a.example\n> more', '> \\[Email\\]:\n> \n> more'],
    ['[Email]: mailto\\:sam@a.example', '\\[Email\\]: '],
    ['[Email]: m&#97;ilto:sam@a.example', '\\[Email\\]: '],
    ['one [two\n[Email]: mailto:sam@a.example\nthree', 'one [two\n\\[Email\\] : \nthree'],
    // what is in the address of a link to the web
    ['[list](https://a.example/?q=[x](y))', '[list](https://a.example/?q=[x]%28y%29)'],
    ['[list](https://a.example/?q=[x](mailto:me@a.example))', '[list](https://a.example/?q=[x]%28mailto:me%40a.example%29)'],
    ['_x [a_](https://[::1]/[c](mailto:me@a.example) "(")', '_x [a_](https://[::1]/[c]%28mailto:me%40a.example%29 "(")'],
    ['_x [a_](https://[::1]/![c](notes.txt) "(")', '_x [a_](https://[::1]/%21[c]%28notes.txt%29 "(")'],
    ['x | y\n--|--\n[a|b](https://[::1]/[c](mailto:me@a.example))', 'x | y\n--|--\n[a|b](https://[::1]/[c]%28mailto:me%40a.example%29)'],
    ['[r]: https://a.example/[c](mailto:me@a.example)\n\n[word][r]', '[r]: https://a.example/[c]%28mailto:me%40a.example%29\n\n[word][r]'],
    ['[page](https://a.example "x [c](mailto:me@a.example)")', '[page](https://a.example)'],
    ['[page](https://a.example/(x) end', '[page](https://a.example/%28x) end'],
    ['[page](https://a.example/`x`)', '[page](https://a.example/%60x%60)'],
    ['- [x](shop) milk', '- \\[x\\] milk'],
    ['ftp://a.example/x', 'ftp: //a.example/x'],
    ['```\nlist[0](1) [a](mailto:me@a.example)\n```', '```\nlist[0] (1) [a]\n```'],
    // a title that the editor would not write back as it is
    ['[page](https://a.example "one\ntwo") end', '[page](https://a.example) end'],
    ['[page](https://a.example "say \\"hi\\"") end', '[page](https://a.example) end'],
    ['[page](https://a.example "a [b] `c`") end', '[page](https://a.example) end'],
    ['[r]: https://a.example "a [b] c"\n\n[word][r]', '[r]: https://a.example\n\n[word][r]']
  ]) {
    assert.equal(cleaned(md), want, JSON.stringify(md))
    assert.equal(cleaned(want), want, JSON.stringify(want))
    assert.deepEqual(looseEnds(want), [], want)
  }
})
/** lines that begin with a label and a colon, with no address that has a scheme */
const LABELLED = [
  ["- [Plan]: v2.0 'til Friday\n- buy milk\n- see the Joneses'", "- \\[Plan\\]: v2.0 'til Friday\n- buy milk\n- see the Joneses'"],
  ['    [Version]: 1.5', '    \\[Version\\]: 1.5'],
  ['We checked it.\nno. [Sam]: see.txt', 'We checked it.\nno. \\[Sam\\]: see.txt'],
  ['[Plan]: v2.0 "one\ntwo\nthree" and\nfour"', '\\[Plan\\]: v2.0 "one\ntwo\nthree" and\nfour"'],
  ['> [Plan]: v2.0 (one\n> two)\n\nthree', '> \\[Plan\\]: v2.0 (one\n> two)\n\nthree'],
  ['[Price]: 5.00', '\\[Price\\]: 5.00'],
  ['[Lunch]: 12:30', '\\[Lunch\\]: 12:30'],
  ['[File]: /notes/plan.txt "of May"', '\\[File\\]: /notes/plan.txt "of May"'],
  ['- [ ] [Site]: www.a.example', '- [ ] \\[Site\\]: www.a.example'],
  ['1. one\n   [Sam]: see.txt\n2. two', '1. one\n   \\[Sam\\]: see.txt\n2. two'],
  ['    [Plan]:\n    v2.0\nmore', '    \\[Plan\\]:\n    v2.0\nmore'],
  ['```\n[version]: 1.5\n```', '```\n\\[version\\]: 1.5\n```']
]
test('note import: a line that begins with a label and a colon keeps each of its words, in a list, in code and in a paragraph too', () => {
  for (const [md, want] of LABELLED) {
    assert.equal(cleaned(md), want, JSON.stringify(md))
    assert.equal(cleaned(want), want, JSON.stringify(want))
    assert.equal(want.replaceAll('\\', ''), md)
    assert.deepEqual(looseEnds(want), [], want)
  }
})
{
  const { MarkdownManager } = await import('@tiptap/markdown')
  const kit = await Promise.all(['@tiptap/starter-kit', '@tiptap/extension-link', '@tiptap/extension-image', '@tiptap/extension-list'].map((m) => import(m)))
  // the Markdown reader of the note editor with the extensions of renderer/pages/note/main.tsx
  const manager = new MarkdownManager({
    extensions: [kit[0].default.configure({ link: false, heading: { levels: [1, 2, 3] } }), kit[1].default, kit[2].default.configure({ allowBase64: true }), kit[3].TaskList, kit[3].TaskItem.configure({ nested: true })]
  })
  let found = []
  // (what the editor would hand to the page's HTML parser, which is not there in this test)
  manager.parseHTMLToken = (token) => {
    found.push(`html ${token.raw}`)
    return { type: 'text', text: token.raw }
  }
  const lookAtTokens = (tokens) => {
    for (const token of tokens.flat()) {
      if (token.type === 'html') found.push(`token ${token.raw}`)
      for (const inner of [token.tokens, token.items, token.nestedTokens, token.header, token.rows]) if (inner) lookAtTokens(inner)
    }
  }
  const lookAtNode = (node) => {
    if (node.type === 'image' && !node.attrs.src.startsWith('data:image/')) found.push(`image ${node.attrs.src}`)
    // (a mail address in plain text becomes a link to itself)
    for (const { type, attrs } of node.marks ?? []) if (type === 'link' && !/^https?:\/\//i.test(attrs.href) && attrs.href !== `mailto:${node.text}`) found.push(`link ${attrs.href}`)
    for (const child of node.content ?? []) lookAtNode(child)
  }
  /** the HTML, far images and links to anything but the web that the note editor finds in a text, and in what it then writes, twice */
  const live = (md) => {
    found = []
    for (let i = 0; i < 3 && !found.length; i++) {
      lookAtTokens(manager.createLexer().lex(md))
      const doc = manager.parse(md)
      lookAtNode(doc)
      md = manager.serialize(doc)
    }
    return found
  }
  const far = 'src="https://far.example/x.png">'
  const img = `<img ${far}`
  const nb = '\u00a0\u00a0'
  const quoted = ['> <a href=\n> "mailto:me@a.example" title="`">mail</a>`', `1. a\n\n${nb}<div\n${nb}\`><img ${far}\``]
  /** a link with a title, and a block after it */
  const titled = (code) => ['[a](https://a.example "x)', '\\`\\`\\`")', '', '```', code, '```'].join('\n')
  const title = '[a](https://a.example "'
  const titles = [titled(img), titled('[m](mailto:me@a.example)'), `${title}y\\" \\\`") \`<\`[](https://a.example)\`img ${far}\``]
  const starts = ['<?', '<!x', '<![CDATA[', '<pre', '<script', '<style', '<textarea', '<svg', '</', '</div', '<x-y', '<DIV', '<!--', '<\\!--', '<a b="', '<img\n', '<img\t']
  const spaces = ['\u00a0', '\u200b', '\u2003', '\ufeff', '\u2028', '\t', '\f', '\v']
  const pieces = [
    ...quoted,
    ...titles,
    title,
    `${title}x)`,
    `${title}y\\" `,
    ...['\\`\\`\\`', '\\~\\~\\~', '\\`', '\\# ', '\\> ', '\\- ', '1\\. ', '\\[b\\]\\: https://a.example ', '\\<div', '\\'].flatMap((s) => [`${title}x)\n${s}")`, `${title}y\\" ${s}")`, `${s}")`]),
    '`<`', '`< `', '[](https://a.example)', `\`img ${far}\``,
    ...starts,
    ...starts.map((s) => `1. a\n\n${nb}${s}\n${nb}\`><img ${far}\``),
    ...spaces.flatMap((s) => [`${s}\`\`\``, `${s}${img}`, `<${s}img ${far}`]),
    ...['', '> ', '- ', '1. ', 'iv) ', '- [ ] ', '    ', '  ', '# ', '|'].flatMap((s) => [s + img, `${s}\`\`\`\n${s}${img}`, `${s}\`\`\``]),
    `\`${img}\``, `\`><img ${far}\``, `\`\`\`\n${img}\n\`\`\``, '```js\nif (a<b) run()\n```', `~~~\n${img}\n~~~`, `\`\`\`\`\n\`\`\`\n${img}\n\`\`\`\n\`\`\`\``, `~~~\n\`\`\`\n${img}\n~~~`,
    '`', '``', '```', '````', '~~~', '~~~ a<b `', '```a`b', '-->', '<!-->', ']]>', '?>', '>', '<', '"', '\\', '**', '~~', '===', '|-|-|', '', '', 'text',
    '<a title="1>0 `" href="mailto:me@a.example">x</a>', '<IMG SRC=https://far.example/x.png>', `<im<b>g ${far}`, `<<b>img ${far}`,
    `&lt;img ${far}`, `&#60;img ${far}`, `&#x3c;img ${far}`, '&#96;&#96;&#96;', '&#10;', '&#91;a&#93;: ',
    '[r]', '[r', '[r\\]', '[r]: https://a.example', '[r]: https://a.example "', '[r]: https://a.example "t\n\\`\\`\\`\n"', '[r]: https://a.example "t\n\\<\\!-- "', '[a](mailto:me@a.example)', '[a](https://a.example "\\<img>")', 'https://a.example/<', '![a](https://far.example/x.png)'
  ]
  const between = ['\n', '\n', '\n\n', '', ' ', '\n> ', '\n  ', '\r', '\r\n']
  test('note import: the note editor finds no HTML and no far image in what came in, also once it has written the note, and a second import changes nothing', () => {
    // (the controls)
    for (const md of [...quoted, ...titles, img, `1. a\n\n${nb}<pre\n${nb}\`><img ${far}\``, '![a](https://far.example/x.png)', '[a](mailto:me@a.example)', `  \`\`\`\n\`\`\`\n${img}`]) assert.ok(live(md).length, `the control: ${md}`)
    let examined = 0
    let stopped = 0
    const reads = (md) => {
      try {
        manager.parse(md)
        return true
      } catch {
        return false
      }
    }
    /** the tags and comments taken out as an import did it before */
    const without = (md) => md.replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/<(https?:\/\/[^\s<>]+)>/gi, '$1').replace(/<\/?[A-Za-z!?][^>]*>?/g, '')
    /** the cleaning as it was before */
    const before = (md) => {
      let out = md.replace(/\r\n?/g, '\n')
      for (let last = ''; out !== last; ) {
        last = out
        out = without(out)
      }
      return cleaned(out)
    }
    /** whether all of a is in b, in its order */
    const holds = (b, a) => {
      let i = 0
      for (const c of b) if (c === a[i]) i++
      return i === a.length
    }
    const plain = (s) => s.replaceAll('&lt;', '<')
    /** how many texts the reader does not take, and how many of them it took as they were cleaned before */
    let unread = 0
    let newly = 0
    /** (fixed: the text is no made one, and the reader has to get through it) */
    const check = (md, fixed = false) => {
      const out = cleaned(md)
      if (fixed) assert.ok(reads(out), JSON.stringify(out))
      // this holds whatever the reader makes of the text
      assert.doesNotMatch(out, /<(?:[A-Za-z/!?\\]|\s*`)/, JSON.stringify(md))
      assert.equal(cleaned(out), out, JSON.stringify(md))
      // what the import kept before when it took out tags and comments is kept now (without the brackets of links and images, which are cleaned apart from this)
      const bare = md.replace(/\r\n?/g, '\n').replace(/[[\]]/g, '|')
      assert.ok(holds(plain(cleaned(bare)), plain(without(bare))), JSON.stringify([bare, cleaned(bare), without(bare)]))
      try {
        assert.deepEqual(live(out), [], JSON.stringify([md, out]))
        examined++
      } catch (err) {
        // (texts the reader or the writer does not take are not counted)
        if (!(err instanceof TypeError)) throw err
        assert.deepEqual(found, [], JSON.stringify([md, out]))
        stopped++
      }
      if (!reads(out)) {
        unread++
        if (reads(before(md))) newly++
      }
    }
    for (const piece of pieces) check(piece, true)
    // the same texts each time
    let seed = 91
    const pick = (from) => from[(seed = (seed * 48271) % 2147483647) % from.length]
    const made = 8000
    for (let i = 0; i < made; i++) {
      let md = pick(pieces)
      for (let k = 0; k <= i % 8; k++) md += pick(between) + pick(pieces)
      check(md)
    }
    assert.equal(examined + stopped, pieces.length + made)
    assert.ok(examined > 7000, `${examined} texts were read whole`)
    console.log(`   ${examined} cleaned texts read and written, ${stopped} not counted; not read ${unread}, of them ${newly} read before`)
  })
  const WEB = WEB_ADDRESS
  /** the addresses of the links and images with a [text] (or of one type of them), and of the definitions, that the reader finds in a text */
  const addresses = (md, type) => {
    const links = []
    const walk = (tokens) => {
      for (const token of tokens.flat()) {
        if ((type ? token.type === type : token.type === 'link' || token.type === 'image') && /^[[!]/.test(token.raw)) links.push(token.href)
        for (const inner of [token.tokens, token.items, token.nestedTokens, token.header, token.rows]) if (Array.isArray(inner)) walk(inner)
      }
    }
    const tokens = manager.createLexer().lex(md)
    walk(tokens)
    return { links, definitions: Object.values(tokens.links ?? {}).map((x) => x.href) }
  }
  /** the web addresses of the links that the reader finds in a text. (A character by its number counts as that character) */
  const webIn = (md) => addresses(md, 'link').links.filter((x) => WEB.test(x)).map((x) => x.replace(/\\([\p{P}\p{S}])/gu, '$1').replace(/%(?:2[1689A]|3A|40|5[CF]|60|7E)/g, decodeURIComponent).replaceAll('\\', '/'))
  /** the links to the web of a text that the rules before these left too, and those of them that are gone */
  const compared = (md) => {
    const less = (from, other) => {
      const rest = [...other]
      return from.filter((x) => {
        const at = rest.indexOf(x)
        if (at >= 0) rest.splice(at, 1)
        return at < 0
      })
    }
    const before = webIn(linksBefore(md))
    const both = less(before, less(before, webIn(md)))
    return { both, gone: less(both, webIn(cleaned(md))) }
  }
  test('note import: the note editor finds no link, image or definition that is not to the web, but for a mail address in plain text and a pasted image, also once it has written the note three times, and the words stay', () => {
    /** the numbered mail addresses that are the address of a link, an image or a definition in a text */
    const mailsIn = (md) => {
      try {
        const { links, definitions } = addresses(md)
        return [...links, ...definitions].flatMap((href) => /^(?:mailto\\?:)?me@(m\d+\.example)$/.exec(href)?.[1] ?? [])
      } catch {
        // (a text the reader does not take)
        return []
      }
    }
    const nodes = (node) => [node, ...(node.content ?? []).flatMap(nodes)]
    /** the addresses in a note that are not to the web. (A mail address in plain text becomes a link to itself, but none of these) */
    const others = (doc, mails) =>
      nodes(doc).flatMap((node) => [
        ...(node.type === 'image' && !/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(node.attrs.src) ? [node.attrs.src] : []),
        ...(node.marks ?? [])
          .filter((mark) => mark.type === 'link')
          .map((mark) => mark.attrs.href)
          .filter((href) => !WEB.test(href) && !(href.startsWith('mailto:') && !node.text.replaceAll(href.slice(7), '') && !mails.some((x) => href.includes(x))))
      ])
    const BLOCK = String.raw`(?:<[A-Za-z][^<>]*>|[ \t>\u00a0]|[-*+](?=\s)|\w{1,4}[.)](?=\s)|\[[ x]\](?=\s))*`
    const DEFINITION = new RegExp(String.raw`(?<=^|\n)(?=(${BLOCK}\[(?:\\.|[^\]\\]|\](?!:))+\]:\s*(?:>\s*)*(?:<[^\n]*>|\S+)(?:\s+(?:>\s*)*(?:"[^]*?"|'[^]*?'|\([^]*?\)))?[^\S\n]*(?=\n|$)))`, 'g')
    /** what may go of such a definition: an address with a scheme, and the title after one to the web */
    const PART = /(?<=\]:\s*(?:>\s*)*)(?:[a-z][a-z\d+.-]*\\?:)\S*|(?<=\]:\s*(?:>\s*)*https?:\/\/\S+\s+(?:>\s*)*)(?:"[^]*?"|'[^]*?'|\([^]*?\))[^\S\n]*(?=\n|$)/gi
    /** whether this place is in an address or a title after a [text], in the part of a definition that may go, or in a tag */
    const mayGo = (md, at) => {
      for (let from = md.lastIndexOf('(', at); from >= 0; from = from ? md.lastIndexOf('(', from - 1) : -1) {
        const text = md.slice(from + 1, at)
        if (/\n[ \t]*\n/.test(text)) break
        if (/[\])]/.test(md[from - 1] ?? '') && /^\s*(?:<[^<>\n]*|[^ \t\n]*|(?:<[^<>\n]*>|[^ \t\n]+)\s+["'(][^]*)$/.test(text)) return true
      }
      const part = [...md.matchAll(PART)].some((m) => m.index <= at && at < m.index + m[0].length)
      for (const m of md.matchAll(DEFINITION)) if (part && m.index <= at && at < m.index + m[1].length) return true
      const tag = md.lastIndexOf('<', at)
      return tag >= 0 && /^<(?:[A-Za-z][^<>]*)?$/.test(md.slice(tag, at)) && md.indexOf('>', at) > 0
    }
    /** the numbered words of a text and where they are */
    const wordsOf = (md) => [...md.replace(/(?:&|%26)#x5d;/g, (x) => ' '.repeat(x.length)).matchAll(/[wtmx]\d+/g)].map((m) => [m[0], m.index])
    /** the blocks, the links and the definitions in a text that came in, each time it is read and written */
    const thrice = (md) => {
      let text = cleaned(md)
      const seen = new Set()
      for (let round = 0; round <= 3; round++) {
        const doc = manager.parse(text)
        const links = nodes(doc).flatMap((node) => (node.marks ?? []).filter((mark) => mark.type === 'link').map((mark) => `${node.text} ${mark.attrs.href}`))
        seen.add([doc.content.filter((block) => block.content?.length).map((block) => block.type).join(' '), ...links].join(' | '))
        assert.deepEqual(addresses(text).definitions.filter((x) => !WEB.test(x)), [], text)
        text = manager.serialize(doc)
      }
      return [...seen]
    }
    for (const [md, want] of [
      ['[Note]: call Sam\n[r]: https://a.example\n\n[word][r]', 'paragraph paragraph | word https://a.example'],
      ['[Todo]: milk\n[r]: https://a.example\n\n[word][r]', 'paragraph paragraph | word https://a.example'],
      ['[router](http://[::1]:8080/ "admin")', 'paragraph | router http://[::1]:8080/'],
      ['_x [a_](https://[::1]/[c](mailto:me@a.example) "(")', 'paragraph'],
      ['[Smith\nvs. Jones](https://a.example)', 'paragraph | Smith\nvs. Jones https://a.example'],
      ['[Todo]:\nmilk\n[r]: https://a.example\n\n[word][r]', 'paragraph paragraph | word https://a.example'],
      ['[list](https://a.example/?q=[x][y]&z=[1]) end', 'paragraph | list https://a.example/?q=[x][y]&z=[1]'],
      ['[page](https://a.example "one\n# two\n[r]: mailto:me@a.example") end', 'paragraph | page https://a.example'],
      ['[write me](mailto:me@a.example) today', 'paragraph'],
      ['[me@a.example](mailto:me@a.example) today', 'paragraph'],
      ['[word][r]\n\n[r]: mailto:me@a.example', 'paragraph paragraph'],
      ['![dog](https://far.example/dog.png) barks', 'paragraph'],
      ['[Email]:\nmailto:me@a.example "me"\n\n[word][Email]', 'paragraph paragraph'],
      ['[Email]: me@a.example\n\n[word][Email]', 'paragraph paragraph']
    ]) assert.deepEqual(thrice(md), [want], md)
    for (const [md] of LABELLED) assert.ok(thrice(md).every((x) => !/ \| (?!\S+ https?:)/.test(x)), md)
    // (the same texts each time)
    let seed = 92
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const pick = (from) => from[Math.floor(random() * from.length)]
    const mail = 'mailto:me@m#.example'
    const marks = ['[](https://a.example)', 'https://a.example)c', '[\\[ ](https://a.example)', '&#93;( )', '*[a ', '](https://a.example)*', '_[c]_(w#)', '_', ' _x ', 'a_ ', ' | ', 'x | y\n', '--|--\n', '\n--|--\n', '[', ']', '(', ')', '!', ':', '\\', '`', '``', '```', '~~~', '"', "'", '<', '>', '*', '**', '_', '~~', '#', '- ', '1. ', '> ', '- [ ] ', '|', '\n', '\n', '\n', '\n\n', ' ', ' ', '  ', '    ', '\t', '&#91;', '&#93;', '&#40;', '&#41;', '&#33;', '&#10;', '&#58;', '&#96;', '&#92;', '&#x5d;', '&#47;', '&amp;', '&lt;', '&', ';', '[]', '](', ']:', '][', '![', '\\[', '\\]', '\\(', '\\)', '\\`', '\\!', '\\\\', '\u00a0', '=', '---', '://', '@', '/', '.', '+']
    const words = ['w#', 'w# w#', 'Note w#', 'x#@plain.example', 'www.w#.example', 'ftp://w#.example', 'https://b.example/w#', 'https://b.example/?a[]=w#']
    const refused = [mail, 'javascript:w#', 'data:text/html,w#', 'notes#.txt', '#w#', 'me@m#.example', '/w#', 'ftp://w#.example', '', 'w#', `<${mail}>`, '<#a w#>', 'w#"y', 'mailto\\:me@m#.example', 'w#(b)c', 'w#\\)c']
    const web = [`https://[::1]/[w#](${mail})`, 'https://[::1]/[w#](javascript:w#)', `https://[::1]/![w#](${mail})`, 'https://[::1]/[w#](https://b.example)', `https://[::1]/[w#]\\(${mail}\\)`, `https://a.example/_[w#]_(${mail})`, 'https://a.example/|w#', 'https://a.example', 'https://a.example/w#', 'https://a.example/w#_(y)', 'http://[::1]:8080/', 'https://a.example/?q=[w#](y)', `https://a.example/?q=[w#](${mail})`, 'https://a.example/a\\)w#', `https://a.example/a\\)[w#](${mail})`, 'https://a.example/\\\\', 'https://a.example/(', 'https://a.example/)w#', 'https://a.example/`', 'https://a.example/?u=ftp://w#', 'https://a.example/%29&#93;&#40;w#', 'https://a.example/|w#', 'https://a.example/\u00a0w#']
    const titles = ['', '', '', ' "("', ' "_"', ` "[t#](${mail})"`, " '[t#](https://t.example)'", ' "t#"', " 't#'", ' (t#)', ' "t#', ' "t#\nt#"', ' "t#\n\nt#"', ` "t#) [b](${mail})"`, ` "t#\n[r]: ${mail}"`, ' "t#\\"b"', ` 't#"b'`, '\n"t#"', `\n  "t# [b](${mail})"`, ' "`"', ' w#', ' "t#" w#', ' "\\', ' "me@plain.example"']
    const labels = ['w#', 'w#|w#', '_w#', 'w#\nvs. w#', `_w# [w#_](https://[::1]/[w#](${mail}) "(")`, 'r', 'r', 'w# w#', '`w#`', '`', 'w# `', '` w#', `\\[w#\\](${mail})`, '\\[w#\\]', '!\\[r\\]', '\\![r]', `[w#](${mail})`, '[w#](https://a.example)', '', ' ', 'me@m#.example', 'w#\nw#', '*w#*', '**w#', 'w#_', 'www.w#.example', 'https://b.example/w#', '![w#](data:image/png;base64,AAAA)', '![w#`](data:image/png;base64,AAAA)', '[w#]', '[w# [w#]]', `&#91;w#&#93;(${mail})`, '\\\\', '\\', '`]`', '`[`', '^1', 'ftp://w#.example']
    const piece = (depth) => {
      const kind = random()
      if (kind < 0.42) return pick(marks)
      if (kind < 0.5) return pick(words)
      if (kind < 0.74) return `${pick(['!', '', '', ''])}[${depth && random() < 0.3 ? pieces(depth - 1, 4) : pick(labels)}](${pick(['', '', '', '', '', '', '', '', ' ', '\n'])}${pick(random() < 0.5 ? refused : web)}${pick(titles)}${random() < 0.93 ? ')' : ''}`
      if (kind < 0.86) return `${pick(['\n', '\n', ''])}${pick(['', '', '', '> ', '- ', '1. ', '   '])}[${pick(labels)}]:${pick([' ', ' ', ' ', '', '\n', '\n> ', '\n>'])}${pick(random() < 0.5 ? refused : web)}${pick(titles)}${pick(['\n', '\n', '\n\n', ' ', ''])}`
      if (kind < 0.93) return `${pick(['!', '', ''])}[${pick(labels)}]${pick(['[r]', '[]', '', '[w#]'])}`
      return pick(['`', '~~~ ', '```']) + pick(labels) + pick(['`', '\n~~~\n', '\n```\n', ''])
    }
    const pieces = (depth, most) => Array.from({ length: Math.floor(random() * most) + 1 }, () => piece(depth)).join('')
    const front = '[one](https://a.example/1 "t") [two][first]\n\n[first]: http://[::1]:8080/?q=[2] "t"\n\n'
    const back = '\n\n[three](https://a.example/3) and more'
    let examined = 0
    let webs = 0
    let gone = 0
    let stopped = 0
    let mailed = 0
    const made = 12000
    /** a text after the last pass alone. (A < is no matter for it) */
    const raw = (md) => {
      const text = md.replaceAll('<', '&lt;')
      const out = plainBrackets(text)
      assert.equal(plainBrackets(out), out, JSON.stringify(md))
      assert.deepEqual(looseEnds(out), [], JSON.stringify([md, out]))
      assert.equal(out.replaceAll(' ', ''), text.replaceAll(' ', ''))
      return out
    }
    /** a text cleaned without any time for its links */
    const hurried = (md) => {
      const out = cleanNoteMarkdown(md, 0)
      assert.equal(cleanNoteMarkdown(out, 0), out, JSON.stringify(md))
      assert.deepEqual(looseEnds(out), [], JSON.stringify([md, out]))
      const words = md.replaceAll('<', '')
      assert.deepEqual(wordsOf(cleanNoteMarkdown(words, 0)).map(([word]) => word), wordsOf(words).map(([word]) => word))
      return out
    }
    for (let i = 0; i < made; i++) {
      let number = 0
      const md = pieces(2, i % 5 ? 7 : 14).replace(/#(?!\d+;|x5d;)/g, () => `${++number}`)
      const out = cleaned(front + md)
      const shown = JSON.stringify([md, out])
      assert.ok(out.startsWith(front), shown)
      assert.equal(cleaned(out), out, shown)
      assert.deepEqual(looseEnds(out), [], shown)
      if (!/[`~]/.test(md)) assert.ok(cleaned(md + back).endsWith(back), shown)
      // the words that are there are in their order, and the others were where they may go
      const words = wordsOf(out)
      let k = 0
      for (const [word, at] of wordsOf(front + md)) if (word === words[k]?.[0]) k++
        else assert.ok(mayGo(front + md, at), `${word} ${shown}`)
      assert.equal(k, words.length, shown)
      const mails = mailsIn(md)
      const other = i % 2 ? raw(md) : hurried(md)
      const plain = md.replace(/[<!]/g, '')
      mailed += mails.length
      try {
        let text = out
        for (let round = 0; round <= 3; round++) {
          assert.deepEqual(addresses(text).definitions.filter((x) => !WEB.test(x)), [], shown)
          const doc = manager.parse(text)
          assert.deepEqual(others(doc, mails), [], `${shown} ${JSON.stringify(text)}`)
          const links = nodes(doc).flatMap((node) => (node.marks ?? []).map((mark) => mark.attrs?.href))
          for (const x of ['https://a.example/1', 'http://[::1]:8080/?q=[2]']) assert.ok(links.includes(x), shown)
          text = manager.serialize(doc)
        }
        examined++
        for (let round = 0, text = other; round <= 3; round++) {
          assert.deepEqual(addresses(text).definitions.filter((x) => !WEB.test(x)), [], `${shown} ${JSON.stringify(other)}`)
          const doc = manager.parse(text)
          assert.deepEqual(others(doc, mails), [], `${shown} ${JSON.stringify(other)}`)
          text = manager.serialize(doc)
        }
        const links = compared(plain)
        webs += links.both.length
        // (the title of a link to the web can go, with a link in it)
        gone += links.gone.filter((x) => !x.includes('t.example')).length
      } catch (err) {
        // (texts the reader or the writer does not take are not counted)
        if (!(err instanceof TypeError)) throw err
        stopped++
      }
    }
    assert.ok(examined > 11900, `${examined} texts were read whole`)
    // (in these texts some links to the web are in what is hardly text. In ordinary text none goes: see the last of these tests)
    assert.ok(webs > 3000 && gone < webs / 50, `${gone} of ${webs} links to the web are gone`)
    console.log(`   ${examined} made texts read and written, ${stopped} not taken, ${mailed} mail addresses of links in them, ${gone} of ${webs} links to the web gone`)
  })
  test('note import: what has the form of a link that is not to the web stays text, whatever is between its brackets or around it, also once the note editor has written it three times', () => {
    const to = '(https://a.example)'
    const nodes = (node) => [node, ...(node.content ?? []).flatMap(nodes)]
    const between = ['', '_', '*', '**', '__', '~~', '**_', '*_*', '****', `[]${to}`, `**[]${to}**`, '[][r]', '[]', '[](notes.txt)', '![](data:image/png;base64,AAAA)', '&#8203;', '\u00a0', '\\\n', '\n', '``', '`', '&#10;', '\\', '<!-- x -->']
    const around = [
      (x) => x, (x) => `*${x}*`, (x) => `**a ${x}**`, (x) => `[a ${x} b]${to}`, (x) => `*[${x}]${to}*`, (x) => `[*${x}*]${to}`, (x) => `**_[a ${x}]${to}_**`, (x) => `- [ ] ${x}`, (x) => `> ${x}`, (x) => `a | b\n--|--\n${x} | c`,
      (x) => `https://a.example)c${x}`, (x) => `https://a.example/?u=${x}`, (x) => `[\`]${to}${x}`, (x) => `](https://a.example)${x}`, (x) => `\`${x}`, (x) => `${x}\n\n[r]: https://a.example`
    ]
    const forms = (g, address) => [
      `[c]${g}(${address})`, `[c${g}](${address})`, `[c](${g}${address})`, `${g}[c]${g}(${address})`, `[${g}c]${g}(${address})`, `${g}\\[c\\]${g}(${address})`, `&#91;c&#93;${g}&#40;${address})`, `!${g}[c]${g}(${address})`, `${g}[c]: ${address}`, `[c]${g}: ${address}`, `[c]:${g}${address}`,
      `ftp${g}://b.example/x`, `__ftp__${g}://b.example/x`, `ftp:${g}//b.example/x`, `__ftp:${g}__//b.example/x`, `ftp:/${g}/b.example/x`, `[\\[ ${g}](https://b.example)](https://a.example)`, `[c](https://a.example/[d]${g}(${address}))`
    ]
    let links = 0
    for (const g of between) for (const address of ['mailto:me@m1.example', 'notes.txt']) for (const form of forms(g, address)) for (const put of around) {
      const md = put(form)
      const shown = JSON.stringify([md, cleaned(md)])
      let text = cleaned(md)
      assert.equal(cleaned(text), text, shown)
      assert.deepEqual(looseEnds(text), [], shown)
      for (let round = 0; round <= 3; round++) {
        assert.deepEqual(addresses(text).definitions.filter((x) => !WEB.test(x)), [], shown)
        const doc = manager.parse(text)
        for (const node of nodes(doc)) {
          if (node.type === 'image') assert.match(node.attrs.src, /^data:image\/png;base64,/, shown)
          for (const mark of node.marks ?? []) {
            if (mark.type !== 'link') continue
            // (a mail address in plain text becomes a link to itself)
            if (mark.attrs.href !== `mailto:${node.text}`) assert.match(mark.attrs.href, WEB, shown)
            links++
          }
        }
        text = manager.serialize(doc)
      }
    }
    assert.ok(links > 20000, `${links} links to the web`)
  })
  test('note import: what has the form of a link that is not to the web stays text, whatever part of it is in another link or in emphasis, also once the note editor has written it three times', () => {
    const nodes = (node) => [node, ...(node.content ?? []).flatMap(nodes)]
    const forms = ['[c](notes.txt)', '\\[c\\](x@m1.example)', '![c](notes.txt)', '\\![c](https://b.example)', '&#33;[`](https://b.example)', '!https://b.example', 'ftp://b.example/x', '[1]:http://[c]()']
    const parts = [(x) => `[${x}](https://a.example)`, (x) => `_${x}_`, (x) => `[**${x}**](https://a.example)`]
    const around = [(x) => x, (x) => `*[${x}](https://a.example)*`, (x) => `**a ${x} b**`, (x) => `[a](https://a.example/${x})`, (x) => `[1]: https://a.example/${x}`, (x) => `](https://a.example/${x} )`]
    let read = 0
    for (const form of forms) for (let from = 0; from <= form.length; from++) for (let to = from; to <= form.length; to++) for (const part of parts) for (const put of around) {
      const md = put(form.slice(0, from) + part(form.slice(from, to)) + form.slice(to))
      let text = cleaned(md)
      const shown = JSON.stringify([md, text])
      assert.equal(cleaned(text), text, shown)
      assert.deepEqual(looseEnds(text), [], shown)
      for (let round = 0; round <= 3; round++) {
        assert.deepEqual(addresses(text).definitions.filter((x) => !WEB.test(x)), [], shown)
        const doc = manager.parse(text)
        for (const node of nodes(doc)) {
          assert.notEqual(node.type, 'image', shown)
          // (a mail address in plain text becomes a link to itself)
          for (const mark of node.marks ?? []) if (mark.type === 'link' && mark.attrs.href !== `mailto:${node.text}`) assert.match(mark.attrs.href, WEB, shown)
        }
        text = manager.serialize(doc)
      }
      read++
    }
    assert.ok(read > 15000, `${read} texts`)
  })
  test('note import: in ordinary text each link to the web that the rules before these left is there, with the same address', () => {
    let seed = 921
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    const pick = (from) => from[Math.floor(random() * from.length)]
    const addresses = ['https://a.example', 'https://a.example/w#', 'https://a.example/w#', 'http://[::1]:8080/w#', 'HTTPS://a.example/w#', 'https://a.example/w#_(y)', 'https://a.example/w#_\\(y\\)', 'https://a.example/(w#)(x)', 'https://a.example/%28w#%29', 'https://a.example/?q=[w#]', 'https://a.example/?a=1&b=w#', 'https://a.example/w#?u=https://b.example/w#', 'https://a.example/#w#', 'https://a.example/@w#', 'https://a.example/w#*x~y_z', 'https://a.example/x\\_w#', 'https://a.example/w#`x`', 'https://a.example/w#"x"', 'https://a.example/w#\u00a0']
    const labels = ['w#', 'w# w#', '`w#`', 'w# `a` w#', '`w#[0]`', '*w#*', '**w# w#**', 'w#\nvs. w#', 'w#\nno. w#', 'w#\nw#', 'vs. w#', '1. w#', '# w#', 'w# [w#] w#', '[w#]', 'w#_', '_w#_', '~~w#~~', 'w#|x', 'w# \\[1\\]', 'w# \\`', "it's w#", 'w#: w#', 'w# (x)', 'w# & w#', 'https://b.example/w#', 'me@b.example', '![i](data:image/png;base64,AAAA)']
    const titles = ['', '', '', '', ' "t"', " 't'", ' (t)', ' "t t (t)"', ' "a\nb"', ' "a \\"b\\""', ' "a [b] c"', ` 'a"b'`, ' "`a`"', '\n"t"', ' "x [b](mailto:me@c.example)"', ' "("', ' ")"']
    const link = () => `[${pick(labels)}](${random() < 0.05 ? ' ' : ''}${pick(addresses)}${pick(titles)})`
    const others = ['w#', 'w# w#, w#.', '`code w#`', '`a[0](1)`', '``w# ` w#``', 'call[w#] w#', '(w#)', 'f(x)', 'a[1]', '[x]', '[^1]', '[w#](notes.txt)', '[w#](mailto:me@c.example)', '![w#](https://far.example/w#.png)', '[w#][r1]', '[r5] ', 'me@b.example', 'https://b.example/w# ', 'www.b.example ', '**w#**', '*w#', 'w#_', '~~w#~~', "'w#'", '"w# w#"', '5 > 3', 'w#!', 'a \\* b', '&amp;', 'w# | w#', '![i](data:image/png;base64,AAAA)']
    const line = () => Array.from({ length: 1 + Math.floor(random() * 5) }, () => (random() < 0.35 ? link() : pick(others))).reduce((a, b) => a + pick([' ', ' ', ' ', ' ', ', ', '\n', '; ', ' - ', '', '. ', '! ', ': ']) + b)
    const lines = (first, rest) => (text) => first + text.replaceAll('\n', `\n${rest}`)
    const one = (first) => (text) => first + text.replaceAll('\n', ' ')
    const blocks = [(text) => text, (text) => text, (text) => text, lines('- ', '  '), lines('  - ', '    '), lines('1. ', '   '), lines('> ', '> '), lines('- [ ] ', '  '), lines('    ', '    '), one('# '), one('x | y\n--|--\n'), (text) => `\`\`\`\n${text}\n\`\`\``, (text) => `~~~js\n${text}\n~~~`, ...['[w#]: w# w#', '[w#]: w#', '[w#]:\nw# w#', '[w#]:\nw#', '[r#]: https://a.example/w#', '[r#]: https://a.example/w# "t"'].map((text) => () => text)]
    let links = 0
    for (let i = 0; i < 8000; i++) {
      let number = 0
      const md = Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(blocks)(line()))
        .reduce((a, b) => a + pick(['\n', '\n\n', '\n\n']) + b)
        .replace(/([wr])#/g, (_m, letter) => `${letter}${++number}`)
      const { both, gone } = compared(md)
      assert.deepEqual(gone, [], JSON.stringify([md, cleaned(md)]))
      assert.deepEqual(looseEnds(cleaned(md)), [], md)
      links += both.length
    }
    assert.ok(links > 7000, `${links} links`)
    console.log(`   ${links} links to the web`)
  })
}
test('note import: a very long note with very many < is cleaned in a moment', () => {
  const limit = 2 * 1024 * 1024
  const long = (piece, start = '') => start + piece.repeat(Math.floor((limit / 8 - start.length) / piece.length))
  for (const md of [long('<'), long('<a'), long('/', '<a'), long(' ', '<a b'), long(' b', '<a'), long('<!--'), long('`'), long('~'), long('`', '~~~\n~~~'), long('<a b="'), long('<>'), long('<a b=" <a c=\''), long('```\na<b\n```\n'), long('[a\n'), long('\\')]) {
    // (stopped after five seconds)
    const out = vm.runInNewContext('f()', { f: () => cleaned(md) }, { timeout: 5000 })
    assert.equal(typeof out, 'string', md.slice(0, 20))
  }
  // (a note that is over the limit once it is cleaned is refused like one that comes with that size)
  for (const md of ['a'.repeat(limit + 1), '<!x '.repeat(limit / 4)]) assert.throws(() => cleaned(md), /That file has a note larger than lathe can import\./)
  assert.equal(cleaned('a'.repeat(limit)).length, limit)
})
test('note import: a very long note with very many [ or ( is cleaned in a moment', () => {
  const half = 1024 * 1024
  const long = (piece, start = '') => start + piece.repeat(Math.floor((half - start.length) / piece.length))
  for (const md of ['](', '![', '[a](', '[a]:', '[', ']', '\\[', '[a]: b\n', '[a]:\n', '[a](b "', '[a](b)(c)', '[a](https://a.example/[', '"\\"', 'a@', '[`', '[[a](https://a.example)'].map((piece) => long(piece)).concat(long('y ', '[a](b "'), long(']', '['.repeat(half / 2)), long('](https://a.example)', '['.repeat(half / 20)), long('` ](https://a.example)', '[`'.repeat(half / 30)), `${'>'.repeat(half / 2)}${'[![a'.repeat(half / 24)}\n${'y][x]]:\n'.repeat(half / 24)}`, `${'[a](https://a.example/[b](c) "'.repeat(half / 60)}")${' '.repeat(half / 2)}`, long('\u00a0', '[a](x'.repeat(half / 10)), long(' ', '[a](x'.repeat(half / 10)), long('[a](https://a.example/[b](c)) '), long('[a](https://a.example/`) '), long('[`](https://a.example)'), long('[_c]_('), long('ftp:*'), long('https://a.example)c[\\[ ](https://a.example)'), `${'['.repeat(half / 4)}${'`[`](https://a.example)'.repeat(half / 30)}`)) {
    // (stopped after five seconds)
    const out = vm.runInNewContext('f()', { f: () => cleaned(md) }, { timeout: 5000 })
    assert.equal(typeof out, 'string', md.slice(0, 20))
  }
})
test('note import: a last pass writes each ]( and ]: before an address that is not to the web as text, and a note whose links take too long has all its brackets written as text', () => {
  for (const [md, want] of [
    ['[x\n\n\n\n]: mailto:z\n\n[word][x ]', '[x\n\n\n\n] : mailto:z\n\n[word][x ]'],
    ['[a](notes.txt) [b](https://b.example "B") ![c](c.png) ![d](data:image/png;base64,AAAA)', '[a] (notes.txt) [b](https://b.example "B") ! [c] (c.png) ![d](data:image/png;base64,AAAA)'],
    ['[a]: me@a.example\n[b]: https://b.example', '[a] : me @a.example\n[b]: https://b.example'],
    ['[a]:\n> notes.txt "a"', '[a] :\n> notes.txt "a"'],
    ['[a]:\n>https://a.example\n\n[word][a]', '[a] :\n>https://a.example\n\n[word][a]'],
    ['[a](https://a.example/[b](notes.txt))', '[a] (https://a.example/[b] (notes.txt))'],
    ['[router](http://[::1]:8080/) at http://[::1]:8080/', '[router](http://[::1]:8080/) at http://[::1]:8080/']
  ]) {
    assert.equal(plainBrackets(md), want)
    assert.equal(plainBrackets(want), want)
    assert.deepEqual(looseEnds(want), [], want)
  }
  const md = '# One\n\n[a](https://a.example "A") and [b]: c, `list[0](1)`\n\n![i](data:image/png;base64,AAAA)\n\n- two (three)'
  const want = '# One\n\n[a] (https://a.example "A") and [b] : c, `list[0] (1)`\n\n! [i] (data:image/png;base64,AAAA)\n\n- two (three)'
  assert.equal(cleanNoteMarkdown(md, 0), want)
  assert.equal(cleanNoteMarkdown(want, 0), want)
  const long = '[[a](https://a.example/[b](c)) '.repeat(40000)
  const out = vm.runInNewContext('f()', { f: () => cleanNoteMarkdown(long, 5) }, { timeout: 5000 })
  assert.ok(out === cleanNoteMarkdown(long, 0) && out !== cleanNoteMarkdown(long, Infinity))
})
test('note import: a very long note with very many labels before a colon, or very many pasted images, is cleaned in a moment', () => {
  const half = 1024 * 1024
  const rests = ['', `${' '.repeat(half / 4)}x`, `\n${'>'.repeat(half / 4)}`, ` "${'\\"'.repeat(half / 8)}`, `>${' '.repeat(half / 4)}`, ' word']
  const labels = [']:b', ']:https://b', ']:<1', ']:b"', ']:b:'].flatMap((piece) => rests.map((rest) => `${'[\n'.repeat(half / 8)}[a]:b${piece.repeat(Math.floor(half / 4 / piece.length))}${rest}`))
  const lines = ['[a]: b:c\n', '[a]:\nb:c\n', '[a]: b "\n', "- [a]: b 'c\n"].map((line) => line.repeat(Math.floor(half / line.length)))
  // (stopped after five seconds)
  for (const md of [`${'[\n'.repeat(200000)}[a]:b${']:b'.repeat(200000)}`, ...labels, ...lines, `${'[\n'.repeat(half / 8)}[a]:b${']:b'.repeat(half / 8)} "${'x'.repeat(half / 2)}`, ...['www)', '](https://a.example)'].map((start) => start + '!'.repeat(1.9 * half)), `${'](https://a.example ('.repeat(half / 64)})${' '.repeat(half)}`]) assert.equal(typeof vm.runInNewContext('f()', { f: () => cleaned(md) }, { timeout: 5000 }), 'string')
  const images = `\u2026 ${'![](data:image/gif;base64,)'.repeat(Math.floor((2 * half) / 27) - 1)}`
  assert.equal(vm.runInNewContext('f()', { f: () => cleaned(images) }, { timeout: 5000 }), images)
  // (longer than an import takes, as a search from each image to the end of the text takes four times as long with twice the text)
  const more = images + images
  assert.ok(vm.runInNewContext('f()', { f: () => cleanNoteMarkdown(more, Infinity) }, { timeout: 3000 }) === more)
})
{
  const { iconFromEmoji, migrateSpaceIcon } = await import('../src/main/state/migrateIcons.ts')
  const { isSpaceIcon } = await import('../src/shared/spaceIcons.ts')
  test('the icon of a space: a saved or imported word that is no icon gives the default one', () => {
    const standard = iconFromEmoji('no such icon')
    assert.ok(isSpaceIcon(standard))
    for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
      assert.equal(iconFromEmoji(word), standard, word)
      const space = { emoji: word }
      migrateSpaceIcon(space)
      assert.deepEqual(space, { icon: standard }, word)
    }
  })
}
{
  const { parseSidebar, summarize } = await import('../src/main/import/ArcImport.ts')
  const { parseChromeBookmarks } = await import('../src/main/onboarding/ChromeBookmarks.ts')
  const { parseSafariBookmarks, readFirefoxBookmarks } = await import('../src/main/import/OtherBookmarks.ts')
  const WAYS = 100
  /** a folder in a folder and so on, each with one link: made(depth, inner) is the folder at that depth */
  const nested = (made, levels = WAYS) => {
    let inner = null
    for (let depth = levels; depth >= 1; depth--) inner = made(depth, inner)
    return inner
  }
  test('import: the tabs of a sidebar file in folders nested too deep are counted as left out', () => {
    const items = []
    for (let d = 0; d < WAYS; d++) {
      items.push({ id: `t${d}`, parentID: d ? `f${d}` : 'root', data: { tab: { savedURL: `https://a.example/${d}`, savedTitle: `${d}` } } })
      items.push({ id: `f${d + 1}`, parentID: d ? `f${d}` : 'root', title: `F${d + 1}`, data: { list: {} } })
    }
    const file = (list) => ({ sidebar: { containers: [{ global: {} }, { spaces: [{ id: 's', title: 'S', containerIDs: [{ pinned: {} }, 'root'] }], items: list }] } })
    const got = summarize(parseSidebar(file(items)))
    assert.equal(got.pinned, 13)
    assert.equal(got.skipped, WAYS - 13)
    // (one whose address may not open is counted once, and a file that comes in whole says nothing)
    items.find((x) => x.id === 't50').data.tab.savedURL = 'data:text/plain,x'
    assert.equal(summarize(parseSidebar(file(items))).skipped, WAYS - 13)
    assert.equal('skipped' in summarize(parseSidebar(file(items.slice(0, 20)))), false)
  })
  /** in: how many links came in; out: how many the count says did not */
  const both = (r) => [r.links, r.leftOut, r.tooDeep]
  test('import: the bookmarks of Chrome in folders nested too deep are counted as left out', () => {
    const link = (d) => ({ type: 'url', name: `${d}`, url: `https://a.example/${d}` })
    const bar = (levels) => ({ roots: { bookmark_bar: { type: 'folder', name: 'Bar', children: [nested((d, inner) => ({ type: 'folder', name: `F${d}`, children: [link(d), { type: 'url', url: 'javascript:1' }, ...(inner ? [inner] : [])] }), levels)] } } })
    assert.deepEqual(both(parseChromeBookmarks(bar(WAYS))), [23, WAYS - 23, WAYS - 23])
    assert.deepEqual(both(parseChromeBookmarks(bar(23))), [23, 0, 0])
    assert.deepEqual(both(parseChromeBookmarks(bar(50_000))), [23, 50_000 - 23, 50_000 - 23])
  })
  test('import: the bookmarks of Safari in folders nested too deep are counted as left out', () => {
    const link = (d) => ({ WebBookmarkType: 'WebBookmarkTypeLeaf', URLString: `https://a.example/${d}` })
    const root = { Children: [nested((d, inner) => ({ WebBookmarkType: 'WebBookmarkTypeList', Title: `F${d}`, Children: [link(d), ...(inner ? [inner] : [])] }))] }
    assert.deepEqual(both(parseSafariBookmarks(root)), [23, WAYS - 23, WAYS - 23])
  })
  test('import: the bookmarks of Firefox in folders nested too deep are counted as left out', () => {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-deep91-'))
    try {
      const file = path.join(dir, 'places.sqlite')
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT); CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, guid TEXT)')
      const add = db.prepare('INSERT INTO moz_bookmarks VALUES (?, ?, ?, ?, ?, ?, ?)')
      add.run(1, 2, null, 0, 0, 'toolbar', 'toolbar_____')
      for (let d = 1; d <= WAYS; d++) {
        db.prepare('INSERT INTO moz_places VALUES (?, ?)').run(d, `https://a.example/${d}`)
        add.run(1000 + d, 2, null, d === 1 ? 1 : 999 + d, 0, `F${d}`, `folder${d}`)
        add.run(5000 + d, 1, d, 1000 + d, 0, `${d}`, `link${d}`)
      }
      db.close()
      assert.deepEqual(both(readFirefoxBookmarks(file)), [23, WAYS - 23, WAYS - 23])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  test('the message of an import of bookmarks: what was left out for its depth', () => {
    assert.equal(importer.bookmarksImported(3, 1, 1), 'Imported 3 bookmarks. 1 more was left out: it is in a folder nested too deep')
    assert.equal(importer.bookmarksImported(3, 7, 7), 'Imported 3 bookmarks. 7 more were left out: they are in folders nested too deep')
    assert.equal(importer.bookmarksImported(2000, 9, 2), 'Imported 2000 bookmarks. 9 more were left out: one import takes 2000 at most, and 2 of them are in folders nested too deep')
    assert.equal(importer.noBookmarks(0), 'That file has no bookmarks to import.')
    assert.equal(importer.noBookmarks(4), 'The bookmarks in that file are in folders nested too deep to import.')
  })
}

console.log(`unit: ${n} passed`)
