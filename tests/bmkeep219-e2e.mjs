// What the start drops from state.json is kept: a file with damaged bookmarks, or with another damaged part, is copied
// as state.json.corrupt-<time> before it is written again (src/main/state/Store.ts load and keepCorrupt). Hidden
// launches with temporary profile folders; the addresses are on 127.0.0.1, and K4 opens one of them in a tab.
//   K1  damaged bookmarks of several kinds: the copy has the file's bytes, after a second start too; the sound bookmarks
//       load, one with a very long title and one with an unknown field among them, and no damaged one does
//   K2  a sound file: no copy at two starts
//   K3  two damaged files one after the other, with five copies there: five are left, the two new ones among them
//   K4  a bookmark with a script address is not opened, not listed and not exported (the load check, as before the change)
//   K5  bookmarks, tabs, spaces, styles, archive or settings of the wrong shape, and a closed folder with a damaged tab: a copy each
//   K6  while no copy can be written, state.json stays as it is; once one can, the copy is made and saving goes on
//   K7  what a copy cut off half way left is gone after a start, and other files stay
//   K8  copying fails and renaming works, with state.json writable and not (a full disk): state.json has its name and its
//       bytes after the quit, and the next start loads the sound entries and makes the copy
// BMKEEP219_ONLY=K1[,K3] runs only those steps.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('bmkeep219', 6)

const only = (process.env.BMKEEP219_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('bmkeep219: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('bmkeep219: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
  }
}

const now = Date.now()
const item = (id, over = {}) => ({ id, kind: 'tab', section: 'pinned', profileId: 'main', spaceId: 'home', parentId: null, order: 0, customTitle: null, pinnedUrl: null, url: `http://127.0.0.1:9/${id}`, title: id, favicon: null, createdAt: now, lastActiveAt: now, ...over })
const bookmark = (id, over = {}) => ({ id, profileId: 'main', url: `http://127.0.0.1:9/${id}`, title: id, folder: '', createdAt: now, ...over })
const good = [bookmark('good-1'), bookmark('good-2', { folder: 'Work' }), bookmark('long-title', { title: 'x'.repeat(100_000) }), bookmark('extra-field', { colour: 'red' })]
const state = (over = {}) => ({
  schemaVersion: 1,
  profiles: [{ id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }],
  spaces: [{ id: 'home', name: 'Home', icon: 'home', profileId: 'main', order: 0, theme: { colors: ['#888888'], mode: 'light' } }],
  items: [item('folder', { kind: 'folder', url: '' }), item('in-folder', { parentId: 'folder' })],
  archive: [],
  settings: {},
  styles: [],
  bookmarks: good,
  ...over
})
const script = bookmark('script', { url: 'javascript:void 0' })
/** the bookmarks of `good` with damaged ones between them */
const damagedList = [7, good[0], 'text', null, bookmark('no-address', { url: undefined }), good[1], bookmark('title-number', { title: 5 }), bookmark('no-folder', { folder: undefined }), good[2], script, bookmark('no-profile', { profileId: null }), good[3], [good[0]]]
const damaged = () => JSON.stringify(state({ bookmarks: damagedList }))

const read = (dir, name = 'state.json') => fs.readFileSync(path.join(dir, name), 'utf8')
const copies = (dir) => fs.readdirSync(dir).filter((f) => /^state\.json\.corrupt-\d+$/.test(f)).sort()
const texts = (dir) => copies(dir).map((f) => read(dir, f))
async function until(get, ok, label, ms = 15000) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const v = await get()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`)
  }
}
/** a profile folder with these files */
function folder(files) {
  const dir = tmpDir('swyr-bmkeep219-')
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  return dir
}
/** starts on the folder, waits until state.json was written again, runs fn, quits */
async function start(dir, fn = async () => undefined) {
  const before = fs.statSync(path.join(dir, 'state.json')).ino
  const t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((x) => x.windows?.length >= 1, 'the window')
    await until(() => fs.statSync(path.join(dir, 'state.json')).ino, (ino) => ino !== before, 'state.json written again')
    await fn(t, s)
  } finally {
    await t.close()
  }
}

await part('K1', 'the file with damaged bookmarks is kept, and only the sound ones load', async () => {
  const text = damaged()
  const dir = folder({ 'state.json': text })
  fs.chmodSync(path.join(dir, 'state.json'), 0o600)
  await start(dir, async (_t, s) => {
    assert.deepEqual(s.bookmarks, good, 'the bookmarks that load')
    assert.deepEqual(s.items.map((i) => i.id), ['folder', 'in-folder'])
  })
  assert.deepEqual(JSON.parse(read(dir)).bookmarks, good, 'the bookmarks in state.json')
  assert.ok(texts(dir).length === 1 && texts(dir)[0] === text, `the copies after the first start: ${copies(dir).length}, or not the bytes of the file`)
  assert.equal(fs.statSync(path.join(dir, copies(dir)[0])).mode & 0o777, 0o600, 'who may read the copy')
  await start(dir)
  assert.ok(texts(dir).length === 1 && texts(dir)[0] === text, 'the copy after the second start')
})

await part('K2', 'a sound file makes no copy', async () => {
  const dir = folder({ 'state.json': JSON.stringify(state()) })
  for (const _ of [1, 2]) {
    await start(dir, async (_t, s) => assert.deepEqual(s.bookmarks, good))
    assert.deepEqual(copies(dir), [])
  }
})

await part('K3', 'no more than five copies are left', async () => {
  const old = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`state.json.corrupt-170000000000${n}`, `copy ${n}`]))
  const first = damaged()
  const dir = folder({ 'state.json': first, ...old })
  await start(dir)
  assert.ok(texts(dir).includes(first), 'the first damaged file is not kept')
  assert.equal(copies(dir).length, 5)
  const second = JSON.stringify(state({ bookmarks: [...good, bookmark('second', { url: 9 })] }))
  fs.writeFileSync(path.join(dir, 'state.json'), second)
  await start(dir)
  assert.ok(texts(dir).join('\n') === ['copy 3', 'copy 4', 'copy 5', first, second].join('\n'), `the copies after two damaged files: ${copies(dir).join(' ')}`)
})

await part('K4', 'a bookmark with a script address is not opened, listed or exported', async () => {
  const dir = folder({ 'state.json': damaged() })
  await start(dir, async (t, s) => {
    assert.ok(!s.bookmarks.some((b) => b.id === script.id), 'it is in the running state')
    const tabs = s.items.length
    assert.equal(await t.dispatch('bookmark.open', { id: script.id, background: true }), false)
    const file = path.join(dir, 'export.html')
    assert.equal(await t.dispatch('bookmarks.exportHtml', { path: file }), file)
    const html = fs.readFileSync(file, 'utf8')
    assert.ok(html.includes('/good-1"') && !/script/i.test(html), 'the exported bookmarks')
    assert.equal((await t.state()).items.length, tabs, 'a tab was opened')
    // the same command opens a sound one
    assert.ok(await t.dispatch('bookmark.open', { id: 'good-1', background: true }))
    await t.waitFor((x) => x.items.length === tabs + 1, 'the tab of the sound bookmark')
  })
})

await part('K5', 'a file with another damaged part is kept', async () => {
  const closed = { id: 'closed', archivedAt: now, reason: 'closed', item: item('closed-folder', { kind: 'folder', url: '' }) }
  const kids = [item('kid', { parentId: 'closed-folder' }), item('kid-damaged', { parentId: 'closed-folder', kind: 4 })]
  const cases = {
    bookmarks: { bookmarks: { a: good[0] } },
    items: { items: { a: item('a') } },
    spaces: { spaces: { a: state().spaces[0] } },
    styles: { styles: { a: { id: 'a' } } },
    archive: { archive: { a: { ...closed, children: [] } } },
    settings: { settings: 'text' },
    'a tab in a closed folder': { archive: [{ ...closed, children: kids }] }
  }
  const lost = []
  for (const [name, over] of Object.entries(cases)) {
    const text = JSON.stringify(state(over))
    const dir = folder({ 'state.json': text })
    await start(dir, async (_t, s) => {
      if (name !== 'bookmarks') assert.deepEqual(s.bookmarks, good, name)
      if (name.startsWith('a tab')) assert.deepEqual(s.archive[0].children.map((c) => c.id), ['kid'])
    })
    if (!(texts(dir).length === 1 && texts(dir)[0] === text)) lost.push(name)
  }
  assert.deepEqual(lost, [], 'no copy of the file was kept')
})

await part('K6', 'state.json is not written over before the copy is made', async () => {
  // a stand-in: writes, copies and renames to a copy's name fail while told to, and are counted
  const failing = path.join(tmpDir('swyr-bmkeep219-pre-'), 'fail.cjs')
  fs.writeFileSync(
    failing,
    `const fs = require('node:fs')
globalThis.__copies = { fail: true, tries: 0 }
for (const [name, at] of [['writeFileSync', 0], ['copyFileSync', 1], ['renameSync', 1]]) {
  const own = fs[name]
  fs[name] = (...a) => {
    if (globalThis.__copies.fail && String(a[at]).includes('.corrupt-')) {
      globalThis.__copies.tries++
      throw Object.assign(new Error('read-only (test)'), { code: 'EROFS' })
    }
    return own(...a)
  }
}
`
  )
  const text = damaged()
  const dir = folder({ 'state.json': text })
  const t = await launch({ userData: dir, require: [failing] })
  try {
    await t.waitFor((x) => x.windows?.length >= 1, 'the window')
    await t.dispatch('settings.set', { spacesEnabled: true })
    await t.dispatch('space.new', { name: 'Made later' })
    const tries = () => t.app.evaluate(() => globalThis.__copies.tries)
    // (state.json loads, so each try is one failed copy and no move: this waits for six of them)
    await until(async () => read(dir) !== text || (await tries()) >= 6, Boolean, 'the third try of a copy')
    assert.ok(read(dir) === text, 'state.json was written over without a copy')
    assert.deepEqual(copies(dir), [])
    await t.app.evaluate(() => void (globalThis.__copies.fail = false))
    await until(() => read(dir), (x) => x.includes('Made later'), 'the state is saved', 40000)
    assert.ok(texts(dir).length === 1 && texts(dir)[0] === text, 'the copy made later')
  } finally {
    await t.close()
  }
})

await part('K7', 'the part of a copy that a kill left is removed at the start', async () => {
  const others = ['state.json.corrupt-mine.tmp', 'state.json.corrupt-1700000000001.old']
  const dir = folder({ 'state.json': JSON.stringify(state()), 'state.json.corrupt-1700000000001': 'whole', 'state.json.corrupt-1700000000002.tmp': 'par', ...Object.fromEntries(others.map((f) => [f, 'other'])) })
  await start(dir)
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.corrupt-')).sort(), ['state.json.corrupt-1700000000001', ...others].sort())
})

await part('K8', 'a state.json that loads is not moved away when it cannot be copied', async () => {
  const failing = path.join(tmpDir('swyr-bmkeep219-pre-'), 'full.cjs')
  fs.writeFileSync(
    failing,
    `const fs = require('node:fs')
globalThis.__tries = 0
const { copyFileSync, writeFileSync } = fs
const full = () => { throw Object.assign(new Error('no space left (test)'), { code: 'ENOSPC' }) }
fs.copyFileSync = (...a) => (String(a[1]).includes('.corrupt-') ? (globalThis.__tries++, full()) : copyFileSync(...a))
fs.writeFileSync = (...a) => (process.env.BMKEEP219_FULL === '1' && String(a[0]).includes('state.json') ? full() : writeFileSync(...a))
`
  )
  const wrong = []
  for (const full of ['0', '1']) {
    const text = damaged()
    const dir = folder({ 'state.json': text })
    const current = () => (fs.existsSync(path.join(dir, 'state.json')) ? read(dir) : 'no file')
    process.env.BMKEEP219_FULL = full
    const t = await launch({ userData: dir, require: [failing] }).finally(() => delete process.env.BMKEEP219_FULL)
    try {
      await t.waitFor((x) => x.windows?.length >= 1, 'the window')
      await until(async () => current() !== text || (await t.app.evaluate(() => globalThis.__tries)) >= 3, Boolean, 'the third try of a copy')
    } finally {
      await t.close()
    }
    if (current() !== text) wrong.push(`${full === '1' ? 'nothing can be written' : 'only copies fail'}: ${current() === 'no file' ? 'state.json is gone' : 'state.json was written over'}`)
    else {
      await start(dir, async (_t, s) => {
        assert.deepEqual(s.bookmarks, good, 'the bookmarks at the next start')
        assert.deepEqual(s.items.map((i) => i.id), ['folder', 'in-folder'])
      })
      assert.ok(texts(dir).length === 1 && texts(dir)[0] === text, 'the copy the next start made')
    }
  }
  assert.deepEqual(wrong, [])
})

if (failed.length) {
  console.log('bmkeep219: FAILED ' + failed.join(', '))
  process.exit(1)
}
console.log('bmkeep219: passed')
