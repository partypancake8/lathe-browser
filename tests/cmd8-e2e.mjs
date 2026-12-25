// Commands that close, archive, restore and make items against the window they run in, and the private window's
// refusals (BUGS.md rows 680 to 687). Hidden launches with temporary profiles and local pages only.
//   K1  Close Tab given a folder's id deletes the folder as the sidebar does and keeps its tabs
//   K2  Reopen Closed Tab: the restored tab belongs to the window it is restored into (blank or regular) and is listed
//   K3  Archive All Today Tabs in a blank window archives that window's own tabs only
//   K4  a Live Folder archived with its space comes back as a Live Folder in Pinned, with its pages inside, unselected
//   K5  Delete Space keeps one archive entry per split (and per folder, with its tabs); restoring all gives each page once
//   K6  New Note, New Canvas and opening a document in a blank window make the blank window's own item
//   K7  tab.new with a section no list shows makes a Today tab; a saved item with one is listed again after a restart
//   K8  a private window never makes, renames, deletes or replaces regular profiles or their data
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('cmd8', 8)
const failures = []
async function part(name, fn) {
  console.log('cmd8:', name)
  try {
    await fn()
    console.log('cmd8: PASS', name)
  } catch (err) {
    console.log('cmd8: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9/]/gi, '')}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

const dispatchIn = (t, id, command, payload) => t.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })

/** the ids a regular window lists in a space's Today (blank windows' own tabs left out), in order */
const todayOf = (s, spaceId) =>
  s.items.filter((i) => i.spaceId === spaceId && i.section === 'today' && !i.parentId && i.blankWindow === undefined).sort((a, b) => a.order - b.order).map((i) => i.id)
/** the ids a blank window lists */
const blankOf = (s, winId) => s.items.filter((i) => i.blankWindow === winId && !i.parentId).map((i) => i.id)
const urlOf = (s, id) => s.items.find((i) => i.id === id)?.url

const t = await launch({})
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const main = s.windows[0].id
  const home = s.windows[0].activeSpaceId

  await part('K1 Close Tab on a folder id deletes the folder and keeps its tabs', async () => {
    const a = await t.dispatch('tab.new', { url: A('/k1-a') })
    const b = await t.dispatch('tab.new', { url: A('/k1-b') })
    const folder = await t.dispatch('folder.new', { name: 'K1', itemIds: [a, b] })
    s = await t.state()
    assert.deepEqual(s.items.filter((i) => i.parentId === folder).map((i) => i.id).sort(), [a, b].sort(), 'both tabs are in the folder')
    const archived = s.archive.length
    await t.dispatch('tab.close', { id: folder, remove: true })
    await sleep(200)
    s = await t.state()
    assert.ok(!s.items.some((i) => i.id === folder), 'the folder is gone')
    for (const id of [a, b]) {
      const it = s.items.find((i) => i.id === id)
      assert.ok(it, `the tab ${id} was dropped with its folder`)
      assert.equal(it.parentId, null, 'the tab moved up to where the folder was')
      assert.equal(it.section, 'pinned')
    }
    assert.equal(s.archive.length, archived, 'nothing went to the archive (the sidebar Delete Folder keeps the tabs)')
    for (const id of [a, b]) await t.dispatch('tab.close', { id, remove: true })
  })

  await part('K2 a restored tab belongs to the window it is restored into', async () => {
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank && w.activeItemId), 'blank window')
    const bt = s.windows.find((w) => w.id === blank).activeItemId
    await dispatchIn(t, blank, 'tab.navigate', { url: A('/k2-blank') })
    await dispatchIn(t, blank, 'tab.new', { url: A('/k2-blank-2') })
    await dispatchIn(t, blank, 'tab.close', { id: bt })
    await sleep(200)
    // reopened from the regular window: a regular Today tab of that window's space, listed and shown there
    const r1 = await dispatchIn(t, main, 'tab.reopen', {})
    assert.ok(r1, 'reopened')
    await sleep(200)
    s = await t.state()
    const it1 = s.items.find((i) => i.id === r1)
    assert.ok(it1, 'the restored tab exists')
    assert.equal(it1.blankWindow, undefined, 'it no longer carries the blank window mark')
    assert.ok(todayOf(s, s.windows.find((w) => w.id === main).activeSpaceId).includes(r1), 'it is listed in the regular Today')
    assert.equal(s.windows.find((w) => w.id === main).activeItemId, r1, 'and shown')
    // a regular tab reopened in the blank window: the blank window's own
    const reg = await dispatchIn(t, main, 'tab.new', { url: A('/k2-regular') })
    await dispatchIn(t, main, 'tab.close', { id: reg })
    await sleep(200)
    const r2 = await dispatchIn(t, blank, 'tab.reopen', {})
    await sleep(200)
    s = await t.state()
    const it2 = s.items.find((i) => i.id === r2)
    assert.ok(it2, 'the restored tab exists')
    assert.equal(it2.url, A('/k2-regular'))
    assert.equal(it2.blankWindow, blank, 'it carries the blank window mark')
    assert.ok(blankOf(s, blank).includes(r2), 'it is listed in the blank window')
    assert.ok(!todayOf(s, home).includes(r2), 'and not in the regular Today')
    await dispatchIn(t, main, 'tab.close', { id: r1, remove: true })
    await dispatchIn(t, blank, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.id === blank), 'blank window closed')
  })

  await part('K3 Archive All Today Tabs in a blank window archives only its own tabs', async () => {
    const x = await t.dispatch('tab.new', { url: A('/k3-x') })
    const y = await t.dispatch('tab.new', { url: A('/k3-y') })
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank && w.activeItemId), 'blank window')
    await dispatchIn(t, blank, 'tab.navigate', { url: A('/k3-blank') })
    await dispatchIn(t, blank, 'tab.new', { url: A('/k3-blank-2') })
    s = await t.state()
    const own = blankOf(s, blank)
    assert.equal(own.length, 2)
    const n = await dispatchIn(t, blank, 'tab.archiveAllToday', {})
    await sleep(200)
    s = await t.state()
    assert.ok(s.items.some((i) => i.id === x) && s.items.some((i) => i.id === y), 'the space Today tabs under the blank window were archived')
    assert.equal(n, 2, 'the blank window archived its own two tabs')
    assert.deepEqual(blankOf(s, blank), [], 'its own tabs are archived')
    await dispatchIn(t, blank, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.id === blank), 'blank window closed')
    await t.dispatch('tab.close', { id: x, remove: true })
    await t.dispatch('tab.close', { id: y, remove: true })
  })

  await part('K4 a Live Folder archived with its space comes back whole, in Pinned, unselected', async () => {
    const dir = tmpDir('swyr-cmd8-k4-')
    const fixture = path.join(dir, 'items.json')
    fs.writeFileSync(fixture, JSON.stringify([{ title: 'L1', url: A('/k4-l1') }, { title: 'L2', url: A('/k4-l2') }]))
    const space = await t.dispatch('space.new', { name: 'K4', activate: false })
    const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'test', sourceConfig: { fixture }, spaceId: space })
    s = await t.waitFor((s) => s.items.filter((i) => i.parentId === lf).length === 2, 'two pages')
    const pageUrls = s.items.filter((i) => i.parentId === lf).map((i) => i.url).sort()
    assert.equal(s.items.find((i) => i.id === lf).spaceId, space)
    const before = s.archive.length
    assert.equal(await t.dispatch('space.delete', { id: space }), true)
    s = await t.state()
    const added = s.archive.slice(before)
    assert.equal(added.length, 1, 'one archive entry, not one per page: ' + JSON.stringify(added.map((a) => a.item.url || a.item.kind)))
    const entry = added[0]
    assert.equal(entry.item.id, lf)
    const activeBefore = s.windows.find((w) => w.id === main).activeItemId
    const r = await t.dispatch('archive.restore', { id: entry.id })
    await sleep(200)
    s = await t.state()
    const folder = s.items.find((i) => i.id === r)
    assert.ok(folder, 'restored')
    assert.equal(folder.kind, 'liveFolder')
    assert.equal(folder.section, 'pinned', 'a Live Folder is never in Today')
    assert.equal(folder.parentId, null)
    assert.notEqual(s.windows.find((w) => w.id === main).activeItemId, r, 'it is not selected as a tab')
    assert.equal(s.windows.find((w) => w.id === main).activeItemId, activeBefore)
    const kids = s.items.filter((i) => i.parentId === r)
    assert.deepEqual(kids.map((i) => i.url).sort(), pageUrls, 'its pages are back inside it')
    assert.ok(kids.every((k) => k.section === 'pinned' && k.spaceId === folder.spaceId), 'in its place')
    const today = todayOf(s, folder.spaceId).map((id) => urlOf(s, id))
    assert.ok(!pageUrls.some((u) => today.includes(u)), 'no page came back as a Today tab')
    await t.dispatch('liveFolder.delete', { itemId: r })
  })

  await part('K5 Delete Space keeps one entry per split and per folder; restoring all gives each page once', async () => {
    const space = await t.dispatch('space.new', { name: 'K5' })
    await t.waitFor((s) => s.windows[0].activeSpaceId === space, 'in K5')
    await t.dispatch('tab.new', { url: A('/k5-a') })
    const split = await t.dispatch('split.add', { url: A('/k5-b') })
    assert.ok(split, 'a split')
    const f1 = await t.dispatch('tab.new', { url: A('/k5-f1') })
    const f2 = await t.dispatch('tab.new', { url: A('/k5-f2') })
    const folder = await t.dispatch('folder.new', { name: 'K5 folder', itemIds: [f1, f2] })
    await t.dispatch('space.switch', { id: home })
    s = await t.state()
    const before = s.archive.length
    assert.equal(await t.dispatch('space.delete', { id: space }), true)
    s = await t.state()
    const added = s.archive.slice(before)
    assert.deepEqual(added.map((a) => a.item.kind).sort(), ['folder', 'split'], 'one entry for the split, one for the folder: ' + JSON.stringify(added.map((a) => [a.item.kind, a.item.url])))
    for (const a of added) await t.dispatch('archive.restore', { id: a.id })
    await sleep(200)
    s = await t.state()
    for (const u of ['/k5-a', '/k5-b', '/k5-f1', '/k5-f2']) {
      assert.equal(s.items.filter((i) => i.kind === 'tab' && i.url === A(u)).length, 1, `${u} once`)
    }
    const f = s.items.find((i) => i.kind === 'folder' && i.title === 'K5 folder')
    assert.ok(f, 'the folder is back')
    assert.deepEqual(s.items.filter((i) => i.parentId === f.id).map((i) => i.url).sort(), [A('/k5-f1'), A('/k5-f2')], 'with its tabs inside')
    const sp = s.items.find((i) => i.kind === 'split' && i.spaceId === home && i.panes?.itemIds.some((id) => urlOf(s, id) === A('/k5-b')))
    assert.ok(sp, 'the split is back as a split')
    assert.equal(sp.panes.itemIds.length, 2)
    await t.dispatch('folder.delete', { itemId: f.id })
    for (const id of s.items.filter((i) => [A('/k5-f1'), A('/k5-f2')].includes(i.url)).map((i) => i.id)) await t.dispatch('tab.close', { id, remove: true, force: true })
    await t.dispatch('tab.close', { id: sp.id, remove: true, force: true })
    void folder
  })

  await part('K6 notes, canvases and documents opened in a blank window are its own items', async () => {
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank && w.activeItemId), 'blank window')
    const note = await dispatchIn(t, blank, 'note.new', {})
    const canvas = await dispatchIn(t, blank, 'canvas.new', {})
    // a document whose item sits in the regular space, opened from the blank window
    const regular = await t.dispatch('note.new', {})
    s = await t.state()
    const docId = urlOf(s, regular).split('/').pop()
    const opened = await dispatchIn(t, blank, 'document.open', { docId })
    await sleep(200)
    s = await t.state()
    for (const [what, id] of [['note', note], ['canvas', canvas], ['opened document', opened]]) {
      const it = s.items.find((i) => i.id === id)
      assert.ok(it, `${what} item`)
      assert.equal(it.blankWindow, blank, `the ${what} belongs to the blank window`)
      assert.equal(it.section, 'today')
      assert.ok(blankOf(s, blank).includes(id), `the ${what} is listed in the blank window`)
      assert.ok(!todayOf(s, home).includes(id), `the ${what} is not in the regular Today`)
    }
    assert.notEqual(opened, regular, 'the regular item is not shown in the blank window')
    assert.equal(s.windows.find((w) => w.id === blank).activeItemId, opened)
    await dispatchIn(t, blank, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.id === blank), 'blank window closed')
    await t.waitFor((s) => ![note, canvas, opened].some((id) => s.items.some((i) => i.id === id)), 'they go with the blank window', 5000)
    await t.dispatch('tab.close', { id: regular, remove: true })
  })

  await part('K7 tab.new with an unknown section makes a Today tab', async () => {
    const id = await t.dispatch('tab.new', { url: A('/k7'), section: 'bogus' })
    s = await t.state()
    const it = s.items.find((i) => i.id === id)
    assert.equal(it.section, 'today')
    assert.ok(todayOf(s, home).includes(id), 'listed in Today')
    await t.dispatch('tab.close', { id, remove: true })
  })

  await part('K8 a private window never makes, renames, deletes or replaces regular profiles or their data', async () => {
    const other = await t.dispatch('profile.new', { name: 'K8 other' })
    assert.ok(other)
    const P = await t.dispatch('window.newIncognito', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === P), 'a private window')
    const profiles = JSON.stringify(s.profiles.filter((p) => !p.incognito))
    const spaces = JSON.stringify(s.spaces.filter((x) => !x.incognito).map((x) => x.id))
    const dir = tmpDir('swyr-cmd8-k8-')
    const exported = path.join(dir, 'export.json')
    assert.equal(await t.dispatch('data.export', { path: exported }), exported)
    const asks = [
      ['profile.new', { name: 'from private' }],
      ['profile.rename', { id: other, name: 'renamed from private' }],
      ['profile.delete', { id: other }],
      ['data.import', { path: exported }],
      ['import.arc', { path: path.join(repo, 'tests/fixtures/sidebar-sample.json') }]
    ]
    const answers = {}
    for (const [command, payload] of asks) answers[command] = await dispatchIn(t, P, command, payload)
    await sleep(200)
    s = await t.state()
    assert.deepEqual(answers, Object.fromEntries(asks.map(([c]) => [c, false])), 'each one was refused')
    assert.equal(JSON.stringify(s.profiles.filter((p) => !p.incognito)), profiles, 'the regular profiles are as they were')
    assert.equal(JSON.stringify(s.spaces.filter((x) => !x.incognito).map((x) => x.id)), spaces, 'the regular spaces are as they were')
    // the same commands still run from a regular window
    assert.equal(await dispatchIn(t, main, 'profile.rename', { id: other, name: 'K8 renamed' }), true)
    assert.ok(await dispatchIn(t, main, 'profile.delete', { id: other }))
    await dispatchIn(t, P, 'window.close', {})
    await t.waitFor((s) => !s.windows.some((w) => w.incognito), 'private window closed')
  })
} finally {
  await t.close()
}

await part('K7b an item saved with an unknown section is listed again after a restart', async () => {
  const dir = tmpDir('swyr-cmd8-k7b-')
  let t1 = await launch({ userData: dir })
  let spaceId
  try {
    const s1 = await t1.waitFor((s) => s.windows?.length === 1, 'started')
    spaceId = s1.windows[0].activeSpaceId
    await t1.dispatch('tab.new', { url: A('/k7b-good') })
    await sleep(1500)
  } finally {
    await t1.close({ keepProfile: true })
  }
  const file = path.join(dir, 'state.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  const good = st.items.find((i) => i.url === A('/k7b-good'))
  assert.ok(good, 'the saved tab')
  st.items.push({ ...good, id: 'tab_k7bbogus01', url: A('/k7b-bad'), section: 'nowhere', order: 0 })
  fs.writeFileSync(file, JSON.stringify(st))
  t1 = await launch({ userData: dir })
  try {
    const s2 = await t1.waitFor((s) => s.windows?.length === 1, 'relaunched')
    const it = s2.items.find((i) => i.id === 'tab_k7bbogus01')
    assert.ok(it, 'the item is kept')
    assert.equal(it.section, 'today', 'it went to the default section')
    assert.ok(todayOf(s2, spaceId).includes(it.id), 'and is listed')
  } finally {
    await t1.close()
  }
})

server.close()
if (failures.length) {
  console.log(`cmd8: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('cmd8: all passed')
