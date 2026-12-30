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

await atest('history import: the temporary copy goes when the database cannot be copied', async () => {
  const { readBrowserHistory } = await import('../src/main/import/BrowserHistory.ts')
  const mine = () => new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('swyr-history-')))
  const before = mine()
  assert.throws(() => readBrowserHistory(path.join(os.tmpdir(), `swyr-no-such-history-${process.pid}.db`)))
  const left = [...mine()].filter((f) => !before.has(f))
  assert.deepEqual(left, [], 'a temporary folder was left behind')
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

console.log(`unit: ${n} passed`)
