// Spaces are off unless Settings.spacesEnabled says so. Hidden launches, local pages:
//   S1  a new profile: no menu, list, page or command bar row names a space, the shortcuts and commands of spaces do
//       nothing, and the colours are edited without them
//   S2  pinned tabs, favorites and each window's unpinned tabs work in the one space, in two windows; closed tabs come back
//   S3  tabs in two spaces turn spaces on: from a state file, a sidebar file and a data file; a sidebar file with one space
//       goes into the space there is
//   S4  one used and one empty space: spaces stay off, every window shows the used one, the empty one stays in the file
//   S5  settings.set turns every entry back on, and off again only while no other space holds a tab or a closed one
//   S7  a state with a second profile, or a closed tab in a second space, opens with spaces on and nothing moved: a closed tab
//       goes back to its own space and profile (also when nothing but the profile ids of the file can be read), an extension's options open in its profile, the profile has its space
//   S6  a second profile, made in Settings or brought by a data file, turns spaces on for good and has a space to go to
// NOSPACES_ONLY=S3[,S4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('no-spaces', 10)
const only = (process.env.NOSPACES_ONLY || '').split(',').filter(Boolean)
const failed = []
const NAMES_SPACE = /\bspaces?\b/i

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9]/gi, '')}</title><p>page</p>`)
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

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    shell: (w, js) => ev((_e, [i, j]) => globalThis.__swyr.shellEvalIn(i, j), [w, js]),
    overlay: (w, js) => ev((_e, [i, j]) => globalThis.__swyr.overlayEvalIn(i, j), [w, js]),
    page: (js) => ev((_e, j) => globalThis.__swyr.evalInActiveTab(j), js),
    /** every label of the app menu, "Menu > Item" */
    appMenu: () =>
      ev(({ Menu }) => {
        const out = []
        const walk = (items, at) => {
          for (const i of items) {
            if (i.type !== 'separator') out.push(at + i.label)
            if (i.submenu) walk(i.submenu.items, at + i.label + ' > ')
          }
        }
        walk(Menu.getApplicationMenu().items, '')
        return out
      }),
    /** what a right click on an element of the sidebar offers */
    async contextMenu(w, selector) {
      const n = await ev(() => globalThis.__swyr.menuLog().length)
      await h.shell(w, `document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 200 }))`)
      return until(() => ev((_e, k) => globalThis.__swyr.menuLog()[k], n), 'the menu of ' + selector)
    },
    /** the command bar's rows for a query */
    async commandBar(w, query) {
      await h.inWin(w, 'commandbar.open', { mode: 'new', query })
      const rows = await until(async () => {
        const r = JSON.parse(await h.overlay(w, `JSON.stringify([...document.querySelectorAll('[cmdk-item]')].map((e) => e.textContent))`))
        return r.length && r
      }, 'the command bar')
      await h.inWin(w, 'commandbar.close')
      return rows
    },
    /** the sidebar: whether anything of spaces is in it, and what it lists */
    bar: async (w) =>
      JSON.parse(
        await h.shell(
          w,
          `JSON.stringify({
            spaces: document.querySelectorAll('[data-space], [data-space-header], [aria-label="Spaces"], [title="New space"]').length,
            text: document.querySelector('[data-sidebar-root]')?.innerText ?? '',
            today: [...document.querySelectorAll('[data-section="today"] [data-item-id]')].map((e) => e.dataset.itemId),
            pinned: [...document.querySelectorAll('[data-section="pinned"] [data-item-id]')].map((e) => e.dataset.itemId),
            all: [...document.querySelectorAll('[data-item-id]')].map((e) => e.dataset.itemId)
          })`
        )
      ),
    /** the keys of spaces, pressed in a window's sidebar */
    async spaceKeys() {
      for (const [keyCode, modifiers] of [['2', ['control']], ['Right', ['meta', 'alt']], ['Left', ['meta', 'alt']]]) {
        await ev((_e, evs) => globalThis.__swyr.sendInput('shell', evs), [{ type: 'keyDown', keyCode, modifiers }, { type: 'keyUp', keyCode, modifiers }])
        await sleep(150)
      }
    },
    /** open an internal page in the window's tab and give its text once it says `ready` */
    async pageText(url, ready) {
      await t.dispatch('tab.new', { url })
      return until(async () => {
        const [at, text] = JSON.parse((await h.page('JSON.stringify([location.href, document.body.innerText])').catch(() => null)) ?? '["",""]')
        return at.startsWith(url.split(/[?#]/)[0].replace(/\/$/, '')) && ready.test(text) && text
      }, url)
    },
    async noSpaces(w, why) {
      const b = await until(() => h.bar(w).then((x) => x.text && x), 'the sidebar')
      assert.equal(b.spaces, 0, `${why}: the sidebar shows spaces`)
      assert.ok(!NAMES_SPACE.test(b.text), `${why}: the sidebar says ${JSON.stringify(b.text)}`)
      return b
    }
  }
  return h
}
const SPACE_COMMANDS = ['space.new', 'space.next', 'space.prev', 'space.switch', 'space.reorder', 'space.edit', 'space.delete', 'space.contextMenu']
const enabled = (s) => s.settings.spacesEnabled === true
const noNames = (list, why) => assert.deepEqual(list.filter((x) => NAMES_SPACE.test(x)), [], why)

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
async function start(opts = {}) {
  const t = await launch(opts)
  const s = await t.waitFor((x) => x.windows?.length >= 1, 'window')
  return { t, h: bind(t), A: s.windows[0].id }
}
/** a finished run's state file, changed by `edit`: what the next launch opens */
async function stateFile(edit) {
  const userData = tmpDir('swyr-nospaces-')
  const { t, h, A } = await start({ userData })
  const ids = {}
  try {
    ids.one = await h.inWin(A, 'tab.new', { url: at('/one') })
    ids.pin = await h.inWin(A, 'tab.new', { url: at('/pin') })
    await h.inWin(A, 'tab.pin', { id: ids.pin })
  } finally {
    await t.close({ keepProfile: true })
  }
  const file = path.join(userData, 'state.json')
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete state.settings.spacesEnabled
  ids.home = state.spaces[0].id
  ids.other = 'space_0123456789ab'
  // the other one comes first
  state.spaces = [{ ...state.spaces[0], id: ids.other, name: 'Elsewhere', order: 0 }, { ...state.spaces[0], order: 1 }]
  edit(state, ids)
  fs.writeFileSync(file, JSON.stringify(state))
  return { userData, file, ids }
}

await part('S1', 'a new profile offers no spaces', async () => {
  const { t, h, A } = await start()
  try {
    const tab = await h.inWin(A, 'tab.new', { url: at('/one') })
    const folder = await h.inWin(A, 'folder.new', { name: 'Box' })
    await until(async () => (await h.bar(A)).all.includes(folder), 'the rows')
    await h.noSpaces(A, 'a new profile')
    noNames(await h.appMenu(), 'the app menu')
    // (the row that searches the web for the typed word has the word in it)
    noNames((await h.commandBar(A, 'space')).filter((r) => !r.startsWith('Search for "space"')), 'the command bar for "space"')
    noNames(await h.commandBar(A, 'new'), 'the command bar for "new"')
    noNames(await h.contextMenu(A, `[data-item-id="${tab}"]`), 'the menu of a tab')
    noNames(await h.contextMenu(A, `[data-item-id="${folder}"]`), 'the menu of a folder')
    const side = await h.contextMenu(A, '[data-divider]')
    noNames(side, 'the menu of the sidebar')
    assert.ok(side.includes('Edit Colours…'), 'the menu of the sidebar has no colours')
    const keys = await t.dispatch('shortcuts.list')
    assert.deepEqual(keys.filter((k) => k.command.startsWith('space.')), [], 'the shortcut list')
    // the shortcuts and the commands do nothing
    const before = await t.state()
    await h.spaceKeys()
    for (const c of SPACE_COMMANDS) assert.equal(await h.inWin(A, c, { index: 0, name: 'Other' }), false, c)
    assert.equal(await h.inWin(A, 'dialog.open', { dialog: 'confirmDeleteSpace', spaceId: before.spaces[0].id }), false)
    const after = await t.state()
    assert.deepEqual(after.spaces, before.spaces)
    assert.equal(after.windows[0].overlay, null, 'something opened')
    // the pages
    for (const [url, ready] of [
      ['swyr://settings/#general', /Sidebar width/],
      ['swyr://settings/#profiles', /New profile/],
      ['swyr://settings/#linkrules', /Sidebar width/],
      ['swyr://settings/#shortcuts', /Next Tab/],
      ['swyr://settings/#advanced', /Reset settings/],
      ['swyr://library/#spaces', /Search|Nothing archived/],
      ['swyr://extensions', /Extensions belong/],
      ['swyr://newtab', /lathe/],
      ['swyr://onboarding?step=0', /Command Bar/],
      ['swyr://onboarding?step=1', /Bookmarks/],
      ['swyr://onboarding?step=2', /Pick your colours/],
      ['swyr://onboarding?step=3', /web apps/],
      ['swyr://onboarding?step=4', /You're ready/]
    ]) {
      const text = await h.pageText(url, ready)
      noNames(text.split('\n'), url)
      assert.ok(!text.split('\n').includes('Personal') || /settings/.test(url), `${url} names the space`)
    }
    await h.pageText('swyr://settings/', /Sidebar width/)
    const found = await h.page(`(async () => {
      const i = document.querySelector('[data-settings-search]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'space')
      i.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 300))
      return JSON.stringify([...document.querySelectorAll('[data-settings-result]')].map((e) => e.textContent))
    })()`)
    assert.deepEqual(JSON.parse(found), [], 'settings search for "space"')
    // colours: the editor has them and nothing of spaces, and what it saves is kept
    assert.equal(await h.inWin(A, 'theme.edit'), true)
    const editor = await until(() => h.overlay(A, `document.querySelector('[role="dialog"]')?.innerText ?? ''`), 'the colours')
    noNames(editor.split('\n'), 'the colours')
    assert.match(editor, /^Edit Colours/)
    await h.overlay(A, `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.title === 'Colour preset 3').click()`)
    await sleep(200)
    await h.overlay(A, `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Save').click()`)
    const s = await t.waitFor((x) => JSON.stringify(x.spaces[0].theme.colors) !== JSON.stringify(before.spaces[0].theme.colors), 'the new colours')
    assert.equal(s.spaces[0].name, before.spaces[0].name)
    assert.ok(!enabled(s))
  } finally {
    await t.close()
  }
})

await part('S2', 'tabs work in the one space, in two windows', async () => {
  const { t, h, A } = await start()
  try {
    const one = await h.inWin(A, 'tab.new', { url: at('/one') })
    const pin = await h.inWin(A, 'tab.new', { url: at('/pin') })
    await h.inWin(A, 'tab.pin', { id: pin })
    const fav = await h.inWin(A, 'tab.new', { url: at('/fav') })
    await h.inWin(A, 'tab.favorite', { id: fav })
    const B = await h.inWin(A, 'window.new').then(async () => (await t.waitFor((s) => s.windows.length === 2, 'two windows')).windows.find((w) => w.id !== A).id)
    const two = await h.inWin(B, 'tab.new', { url: at('/two') })
    const lists = async (w, has, not) => {
      await until(async () => {
        const b = await h.bar(w)
        return b.today.includes(has) && !b.today.includes(not) && b.pinned.includes(pin) && b.all.includes(fav)
      }, 'the lists of a window')
      await h.noSpaces(w, 'one of two windows')
    }
    await lists(A, one, two)
    await lists(B, two, one)
    const s = await t.state()
    assert.equal(new Set(s.windows.map((w) => w.activeSpaceId)).size, 1)
    await h.inWin(B, 'tab.close', { id: two })
    const back = await h.inWin(B, 'tab.reopen')
    await lists(B, back, one)
    // its page is open in the first window: the second one says why it stays pinned, without a word of spaces
    assert.equal(await h.inWin(B, 'tab.unpin', { id: pin }), false)
    const said = await until(async () => (await t.state()).windows.find((w) => w.id === B).overlay?.message, 'the notice')
    assert.match(said, /open elsewhere/)
    noNames([said], 'the notice')
    await h.inWin(A, 'tab.unpin', { id: pin })
    await until(async () => (await h.bar(A)).today.includes(pin) && !(await h.bar(B)).all.includes(pin), 'the unpinned tab in its window')
  } finally {
    await t.close()
  }
})

await part('S3', 'tabs in two spaces turn spaces on', async () => {
  const { userData, file, ids } = await stateFile((s, i) => {
    s.items.push({ ...s.items.find((x) => x.id === i.pin), id: 'tab_0123456789ab', spaceId: i.other, order: 0 })
  })
  {
    const { t, h, A } = await start({ userData })
    try {
      let s = await t.state()
      assert.ok(enabled(s), 'the setting is off')
      assert.equal((await until(() => h.bar(A).then((x) => x.text && x), 'the sidebar')).spaces > 0, true, 'no switcher')
      for (const [space, item] of [[ids.other, 'tab_0123456789ab'], [ids.home, ids.pin]]) {
        assert.ok(await h.inWin(A, 'space.switch', { id: space }))
        await until(async () => (await h.bar(A)).all.includes(item), 'the tab of a space')
      }
      // settings.set and Reset Settings do not put a tab out of reach
      await t.dispatch('settings.set', { spacesEnabled: false })
      await t.dispatch('settings.reset')
      s = await t.state()
      assert.ok(enabled(s), 'the setting went off')
      await t.close({ keepProfile: true })
      assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).settings.spacesEnabled, 'the setting was not kept')
    } finally {
      await t.close()
    }
  }
  const sample = JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/sidebar-sample.json'), 'utf8'))
  const { t, h, A } = await start()
  try {
    await h.inWin(A, 'tab.new', { url: at('/one') })
    // one space with tabs, one without: into the space there is
    const single = structuredClone(sample)
    const main = single.sidebar.containers.find((c) => c.items)
    main.items.find((i) => i?.id === 'cont-b-unpinned').childrenIds = []
    main.items = main.items.filter((i) => i !== 'tab-4' && i?.id !== 'tab-4')
    const dir = tmpDir('swyr-nospaces-files-')
    const oneFile = path.join(dir, 'one.json')
    fs.writeFileSync(oneFile, JSON.stringify(single))
    const r = await h.inWin(A, 'import.arc', { path: oneFile })
    assert.ok(r.pinned > 0 && r.spaces === 0, JSON.stringify(r))
    let s = await t.state()
    assert.equal(s.spaces.length, 1, 'a space was made')
    assert.ok(!enabled(s) && s.items.every((i) => i.spaceId === s.spaces[0].id || i.section === 'favorites'))
    const n = s.items.length
    assert.equal((await h.inWin(A, 'import.arc', { path: oneFile })).pinned, 0, 'a second import added tabs again')
    assert.equal((await t.state()).items.length, n)
    // a data file with tabs in two spaces
    const dataFile = path.join(dir, 'data.json')
    await t.dispatch('data.export', { path: dataFile })
    const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
    // (first as it is, with a key for a command of spaces that another command has: that key is left out)
    data.settings.shortcuts = { 'space.next': 'Cmd+T', 'space.prev': 'Ctrl+Alt+Cmd+9' }
    fs.writeFileSync(dataFile, JSON.stringify(data))
    assert.deepEqual((await t.dispatch('data.import', { path: dataFile })).dropped.shortcuts, ['space.next'], 'the shortcuts left out')
    s = await t.state()
    assert.ok(!enabled(s) && s.settings.shortcuts['space.prev'] === 'Ctrl+Alt+Cmd+9')
    data.spaces.push({ ...data.spaces[0], id: 'space_0123456789ab', name: 'Elsewhere', order: 1 })
    data.items.push({ ...data.items.find((i) => i.kind === 'tab' && i.spaceId && !i.parentId), id: 'tab_0123456789ab', spaceId: 'space_0123456789ab' })
    fs.writeFileSync(dataFile, JSON.stringify(data))
    const got = await t.dispatch('data.import', { path: dataFile })
    assert.ok(!got.error, got.error)
    s = await t.waitFor((x) => x.spaces.length === 2, 'two spaces')
    assert.ok(enabled(s), 'the data file left the setting off')
  } finally {
    await t.close()
  }
  const last = await start()
  try {
    await last.h.inWin(last.A, 'import.arc', { path: path.join(repo, 'tests/fixtures/sidebar-sample.json') })
    await last.t.waitFor(enabled, 'spaces on after a sidebar file with two spaces', 5000)
    await until(async () => (await last.h.bar(last.A)).spaces > 0, 'the switcher')
  } finally {
    await last.t.close()
  }
})

await part('S4', 'an empty extra space stays out of the way', async () => {
  const { userData, file, ids } = await stateFile((s, i) => {
    // a second window was left on the empty one, and a link rule names it
    const w = s.settings.windows[0]
    s.settings.windows = [{ ...w, key: 'window_other', spaceId: i.other, activeItemId: undefined }, w]
    s.settings.linkRules = [{ id: 'rule_1', pattern: '127.0.0.1', spaceId: i.other, profileId: s.profiles[0].id }]
    s.archive.push({ id: 'arch_1', archivedAt: Date.now(), reason: 'closed', item: { ...s.items.find((x) => x.id === i.one), id: 'tab_0123456789ab', url: at('/old') } })
  })
  const { t, h } = await start({ userData })
  try {
    let s = await t.waitFor((x) => x.windows.length === 2, 'two windows')
    assert.ok(!enabled(s), 'the setting is on')
    for (const w of s.windows) {
      assert.equal(w.activeSpaceId, ids.home, 'a window shows the empty space')
      await h.noSpaces(w.id, 'a window')
      await until(async () => (await h.bar(w.id)).pinned.includes(ids.pin), 'the pinned tab')
    }
    await h.spaceKeys()
    for (const c of ['space.next', 'space.prev']) assert.equal(await t.dispatch(c), false)
    assert.equal(await t.dispatch('space.switch', { id: ids.other }), false)
    const tab = `[data-item-id="${ids.pin}"]`
    noNames(await h.contextMenu(s.windows[0].id, tab), 'the menu of a tab')
    // a closed tab comes back, and a link another app sends does not go to the hidden one
    const back = await t.dispatch('archive.restore', { id: 'arch_1' })
    const link = await t.dispatch('link.openExternal', { url: at('/link') })
    s = await t.state()
    for (const id of [back, link]) assert.equal(s.items.find((i) => i.id === id)?.spaceId, ids.home)
    assert.ok(s.windows.every((w) => w.activeSpaceId === ids.home) && !enabled(s))
    s = await t.state()
    assert.ok(s.spaces.length === 2 && !enabled(s), 'a space was made')
  } finally {
    await t.close({ keepProfile: true })
  }
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(kept.spaces.map((x) => [x.id, x.name]), [[ids.other, 'Elsewhere'], [ids.home, 'Personal']])
  assert.equal(kept.settings.linkRules.length, 1)
  assert.ok(!kept.settings.spacesEnabled)
})

await part('S5', 'settings.set brings spaces back', async () => {
  const { t, h, A } = await start()
  try {
    const tab = await h.inWin(A, 'tab.new', { url: at('/one') })
    await until(async () => (await h.bar(A)).all.includes(tab), 'the row')
    await h.noSpaces(A, 'before')
    // nothing is above the unpinned tabs: no line
    const line = () => h.shell(A, `document.querySelector('[data-divider]').firstElementChild.className.includes('--divider')`)
    assert.equal(await line(), false, 'a line under nothing')
    await h.inWin(A, 'tab.pin', { id: tab })
    await until(line, 'the line under a pinned tab')
    await h.inWin(A, 'tab.unpin', { id: tab })
    await t.dispatch('settings.set', { spacesEnabled: true })
    const home = (await t.state()).spaces[0].id
    const other = await h.inWin(A, 'space.new', { name: 'Elsewhere', activate: false })
    assert.match(String(other), /^space_/)
    await until(async () => {
      const b = await h.bar(A)
      return b.spaces >= 4 && b.text.includes('Personal')
    }, 'the switcher with two spaces, New Space and the name')
    const menu = await h.appMenu()
    for (const x of ['New Space', 'Edit Space…', 'Next Space', 'Previous Space', 'Personal', 'Elsewhere']) assert.ok(menu.includes('Spaces > ' + x), x)
    assert.ok(!menu.some((x) => /Colours/.test(x)))
    const rows = (await h.commandBar(A, 'space')).join('\n')
    for (const x of ['New Space', 'Next Space', 'Previous Space', 'Edit Space']) assert.ok(rows.includes(x), 'the command bar has no ' + x)
    assert.ok((await h.contextMenu(A, `[data-item-id="${tab}"]`)).includes('Move to Space'))
    const side = await h.contextMenu(A, '[data-divider]')
    assert.ok(side.includes('New Space') && side.includes('Edit Space…') && !side.includes('Edit Colours…'))
    assert.ok((await h.contextMenu(A, `[data-space="${other}"]`)).includes('Delete Space…'))
    assert.equal((await t.dispatch('shortcuts.list')).filter((k) => k.command.startsWith('space.')).length, 11)
    await h.ev((_e, evs) => globalThis.__swyr.sendInput('shell', evs), [{ type: 'keyDown', keyCode: '2', modifiers: ['control'] }, { type: 'keyUp', keyCode: '2', modifiers: ['control'] }])
    await t.waitFor((s) => s.windows[0].activeSpaceId === other, 'Ctrl+2')
    assert.match(await h.pageText('swyr://settings/#linkrules', /New rule/), /Elsewhere/)
    // that tab is in the other space: off is refused; without it, off goes back to the one space
    await t.dispatch('settings.set', { spacesEnabled: false })
    assert.ok(enabled(await t.state()))
    await h.inWin(A, 'tab.close')
    await t.waitFor((s) => !s.items.some((i) => i.spaceId === other), 'the other space empty')
    // the closed one belongs to that space too
    await t.dispatch('settings.set', { spacesEnabled: false })
    assert.ok(enabled(await t.state()), 'off with a closed tab of the other space')
    for (const a of (await t.state()).archive) await t.dispatch('archive.delete', { id: a.id })
    await t.dispatch('settings.set', { spacesEnabled: false })
    const s = await t.state()
    assert.ok(!enabled(s) && s.windows[0].activeSpaceId === home && s.spaces.length === 2)
    await until(async () => (await h.bar(A)).all.includes(tab), 'the tab')
    await h.noSpaces(A, 'after')
  } finally {
    await t.close()
  }
})

const WORK = 'profile_0123456789ab'
/** as `stateFile`, with a second profile that has the space without tabs */
const twoProfiles = (edit = () => {}) =>
  stateFile((s, i) => {
    s.profiles.push({ ...s.profiles[0], id: WORK, name: 'Work' })
    s.spaces.find((x) => x.id === i.other).profileId = WORK
    edit(s, i)
  })
const closedAt = Date.now()
/** `ago`: seconds before `closedAt`, so that the order of several does not depend on when each was made */
const closedTab = (s, i, id, profileId, ago = 0) => ({ id, archivedAt: closedAt - ago * 1000, reason: 'closed', item: { ...s.items.find((x) => x.id === i.one), id: `tab_${id}`, url: at('/' + id), spaceId: i.other, profileId } })
const owner = (s, id) => {
  const i = s.items.find((x) => x.id === id)
  return i && [i.spaceId, i.profileId]
}

await part('S7a', 'a closed tab of a second profile goes back to its space and profile', async () => {
  const { userData, ids } = await twoProfiles((s, i) => s.archive.push(closedTab(s, i, 'arch1', WORK), closedTab(s, i, 'arch2', WORK, 10), closedTab(s, i, 'arch3', WORK, 20), closedTab(s, i, 'arch4', WORK, 30)))
  const { t, h, A } = await start({ userData })
  try {
    // a window offers the closed tabs of the profile it shows
    await h.inWin(A, 'space.switch', { id: ids.home })
    assert.equal(await h.inWin(A, 'tab.reopen', {}), false, 'from the other profile')
    await h.inWin(A, 'space.switch', { id: ids.other })
    for (const [command, payload, tab] of [['archive.restore', { id: 'arch1' }, 'tab_arch1'], ['tab.reopen', {}, 'tab_arch2']]) {
      const id = await h.inWin(A, command, payload)
      assert.equal(id, tab, `${command} brought back another tab`)
      assert.deepEqual(owner(await t.state(), id), [ids.other, WORK], command)
    }
    // from another space of the same profile the window goes back to the space the tab was in
    const second = await h.inWin(A, 'space.new', { name: 'Second', profileId: WORK })
    for (const [command, payload, tab] of [['archive.restore', { id: 'arch3' }, 'tab_arch3'], ['tab.reopen', {}, 'tab_arch4']]) {
      await h.inWin(A, 'space.switch', { id: second })
      assert.equal((await t.state()).windows[0].activeSpaceId, second)
      const id = await h.inWin(A, command, payload)
      assert.equal(id, tab, `${command} brought back another tab`)
      const s = await t.waitFor((x) => x.windows[0].activeItemId === id, command)
      assert.deepEqual([owner(s, id), s.windows[0].activeSpaceId], [[ids.other, WORK], ids.other], command)
    }
    assert.ok(enabled(await t.state()))
  } finally {
    await t.close()
  }
})

await part('S7b', "an extension's options open in a space of its profile", async () => {
  const { userData, ids } = await twoProfiles()
  const { t, h, A } = await start({ userData })
  try {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-runtime'), profileId: WORK })
    assert.ok(ext.id, JSON.stringify(ext))
    await h.inWin(A, 'space.switch', { id: ids.home })
    const id = await h.inWin(A, 'extensions.openOptions', { id: ext.id, profileId: WORK })
    assert.deepEqual(owner(await t.state(), id), [ids.other, WORK])
    assert.ok(enabled(await t.state()))
  } finally {
    await t.close()
  }
})

await part('S7c', 'a second profile from before keeps its space, and nothing is moved', async () => {
  const { userData, ids } = await twoProfiles((s, i) => {
    s.items.push({ ...s.items.find((x) => x.id === i.pin), id: 'tab_0123456789ab', section: 'favorites', spaceId: null, profileId: WORK, url: at('/fav') })
  })
  const { t, h, A } = await start({ userData })
  try {
    const first = (await t.state()).profiles[0].id
    // to the other profile: its space is shown, the tabs of this one stay in theirs
    await h.inWin(A, 'space.switch', { id: ids.home })
    assert.equal(await h.inWin(A, 'profile.switch', { id: WORK }), ids.other)
    let s = await t.state()
    for (const id of [ids.pin, ids.one]) assert.deepEqual(owner(s, id), [ids.home, first])
    assert.deepEqual(s.spaces.map((x) => [x.id, x.name, x.profileId]), [[ids.other, 'Elsewhere', WORK], [ids.home, 'Personal', first]])
    assert.ok(enabled(s) && s.windows[0].activeSpaceId === ids.other)
    await until(async () => {
      const b = await h.bar(A)
      return b.spaces > 0 && b.all.includes('tab_0123456789ab') && !b.all.includes(ids.pin)
    }, 'the favorite of the other profile')
    // and it does not go off while there are two
    await t.dispatch('settings.set', { spacesEnabled: false })
    s = await t.state()
    assert.ok(enabled(s), 'off with two profiles')
    assert.match(await h.pageText('swyr://settings/#profiles', /New profile/), /Elsewhere/)
    assert.equal(await h.page(`document.querySelectorAll('[aria-label="Profile in use"]').length`), 0)
  } finally {
    await t.close()
  }
})

await part('S7d', 'a closed tab in a second space of the one profile goes back to it', async () => {
  const { userData, ids } = await stateFile((s, i) => s.archive.push(closedTab(s, i, 'arch1', s.profiles[0].id)))
  const { t, h, A } = await start({ userData })
  try {
    const id = await h.inWin(A, 'archive.restore', { id: 'arch1' })
    const s = await t.state()
    assert.deepEqual(owner(s, id), [ids.other, s.profiles[0].id])
    assert.ok(enabled(s))
  } finally {
    await t.close()
  }
})

await part('S7e', 'two profiles saved from a file nothing else can be read from', async () => {
  const userData = tmpDir('swyr-nospaces-')
  fs.writeFileSync(path.join(userData, 'state.json'), '{"profiles":[{"partition":"persist:profile-one"},{"partition":"persist:profile-two"}')
  const { t } = await start({ userData })
  try {
    const s = await t.state()
    assert.deepEqual(s.profiles.map((p) => p.id), ['one', 'two'])
    assert.ok(enabled(s), 'the setting is off')
  } finally {
    await t.close()
  }
})

await part('S8', 'a blank window made from a private one takes the space the other windows show', async () => {
  const { userData, ids } = await stateFile((s) => {
    s.items = []
    s.archive = []
  })
  const { t, h, A } = await start({ userData })
  try {
    assert.equal((await t.state()).windows.find((w) => w.id === A).activeSpaceId, ids.home)
    const P = await t.dispatch('window.newIncognito')
    const B = await h.inWin(P, 'window.newBlank')
    const s = await t.state()
    assert.ok(!enabled(s))
    assert.equal(s.windows.find((w) => w.id === B).activeSpaceId, ids.home)
  } finally {
    await t.close()
  }
})

await part('S6', 'a second profile turns spaces on and has a space', async () => {
  const dir = tmpDir('swyr-nospaces-files-')
  const file = path.join(dir, 'data.json')
  const userData = tmpDir('swyr-nospaces-')
  const { t, h, A } = await start({ userData })
  let work
  let space
  try {
    await h.inWin(A, 'tab.new', { url: at('/one') })
    await h.noSpaces(A, 'one profile')
    assert.ok((await h.commandBar(A, 'New Profile')).some((r) => r.startsWith('New Profile')), 'the command bar has no New Profile')
    const home = (await t.state()).spaces[0].id
    // typed and added in Settings
    await h.pageText('swyr://settings/#profiles', /New profile/)
    await h.page(`(async () => {
      const row = document.querySelector('[data-setting="profileNew"]')
      const i = row.querySelector('input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Work')
      i.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 200))
      ;[...row.querySelectorAll('button')].find((b) => b.textContent === 'Add').click()
    })()`)
    let s = await t.waitFor((x) => x.profiles.some((p) => p.name === 'Work'), 'the profile')
    work = s.profiles.find((p) => p.name === 'Work').id
    assert.ok(enabled(s), 'the setting is off')
    space = s.spaces.find((x) => x.profileId === work)?.id
    assert.ok(space && s.spaces.length === 2, 'the profile has no space')
    assert.equal(s.windows[0].activeSpaceId, home, 'the window went to another space')
    // its space is in the switcher, a click shows it, and a tab there is in the profile
    await until(() => h.shell(A, `Boolean(document.querySelector('[data-space="${space}"]'))`), 'its icon')
    await h.shell(A, `document.querySelector('[data-space="${space}"]').click()`)
    await t.waitFor((x) => x.windows[0].activeSpaceId === space, 'its space')
    const tab = await h.inWin(A, 'tab.new', { url: at('/work') })
    assert.equal((await t.state()).items.find((i) => i.id === tab).profileId, work)
    await t.dispatch('data.export', { path: file })
    await h.inWin(A, 'tab.close', { id: tab })
    // without the profile they stay on, also after a restart
    assert.ok(await t.dispatch('profile.delete', { id: work }))
    s = await t.state()
    assert.ok(enabled(s) && !s.profiles.some((p) => p.id === work))
    await t.close({ keepProfile: true })
  } finally {
    await t.close()
  }
  const again = await start({ userData })
  try {
    assert.ok(enabled(await again.t.state()), 'off after a restart')
  } finally {
    await again.t.close()
  }
  // a data file brings the profile, without a space of its own
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  data.spaces = data.spaces.filter((x) => x.id !== space)
  data.items = data.items.filter((i) => i.spaceId !== space)
  data.archive = []
  fs.writeFileSync(file, JSON.stringify(data))
  const other = await start()
  try {
    assert.ok(!enabled(await other.t.state()))
    const got = await other.t.dispatch('data.import', { path: file })
    assert.ok(!got.error, got.error)
    const s = await other.t.state()
    assert.ok(enabled(s) && s.profiles.some((p) => p.id === work), 'the import left the setting off')
    const its = s.spaces.find((x) => x.profileId === work)
    assert.ok(its, 'the imported profile has no space')
    assert.equal(await other.h.inWin(other.A, 'space.switch', { id: its.id }), true)
  } finally {
    await other.t.close()
  }
})

server.close()
if (failed.length) {
  console.log(`no-spaces: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('no-spaces: all parts passed')
