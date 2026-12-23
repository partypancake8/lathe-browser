// The backup of the state (state.json.backup) and private-window entries (BUGS.md rows 2470 and 2490), in hidden
// launches with temporary profiles only.
//   B1  a start on a damaged state.json takes the private entries out of a backup it did not load from; the rest stays
//   B2  a backup that does not parse and marks a private entry is removed at the start
//   B3  a backup without a private mark keeps its bytes, whether it parses or not
//   B4  a start without a state.json cleans the backup too
//   B5  a backup that parses is kept when a private mark is left in it, without the private entries found
//   L1  a tab on a private space whose entry lost its profile id does not come back when the state is loaded, from state.json or the backup
// STATE98_ONLY=B1[,B2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('state98', 8)
const only = (process.env.STATE98_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  try {
    await fn()
    console.log('state98: PASS', name)
  } catch (err) {
    console.log('state98: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const now = Date.now()
const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
const PRIV = 'private_0123456789ab'
const item = (id, over = {}) => ({
  id, kind: 'tab', profileId: 'main', spaceId: 'space-main', parentId: null, section: 'today', order: 0, url: `http://127.0.0.1:9/${id}`, title: id, customTitle: null, pinnedUrl: null, favicon: null, createdAt: now, lastActiveAt: now, ...over
})
const regular = (tab) => ({
  schemaVersion: 1,
  profiles: [{ id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }],
  spaces: [{ id: 'space-main', name: 'main', icon: 'home', profileId: 'main', order: 0, theme }],
  items: [item(tab), item('pinned-tab', { section: 'pinned', pinnedUrl: 'http://127.0.0.1:9/pinned-tab' })],
  archive: [{ id: 'arch-kept', item: item('closed-tab'), archivedAt: now, reason: 'closed' }],
  bookmarks: [{ id: 'bm', url: 'http://127.0.0.1:9/bookmark', profileId: 'main', title: 'bookmark', folder: '', createdAt: now }],
  settings: {},
  styles: []
})
/** the same state as an earlier version could write it, with a private window's entries */
const withPrivate = (tab) => {
  const s = regular(tab)
  const own = { profileId: PRIV, spaceId: 'space-priv' }
  s.profiles.push({ id: PRIV, name: 'Private', partition: 'incognito-2', incognito: true, createdAt: now })
  s.spaces.push({ id: 'space-priv', name: 'secret-space', icon: 'home', profileId: PRIV, order: 1, theme, incognito: true })
  s.items.push(item('secret-tab', own))
  s.archive.push({ id: 'arch-secret', item: item('secret-closed', own), archivedAt: now, reason: 'closed' })
  s.bookmarks.push({ id: 'secret-bm', url: 'http://127.0.0.1:9/secret', profileId: PRIV, title: 'secret', folder: '', createdAt: now })
  return s
}
const SECRET = /secret|incognito|private_/
/** a state.json that loads after one entry is dropped, so the start does not load the backup or make it again */
const repaired = () => {
  const s = regular('live-tab')
  s.items.push({ kind: 'tab', profileId: 'main', section: 'today' })
  return JSON.stringify(s)
}
const cut = (s) => JSON.stringify(s).slice(0, -9)
/** start on these files, and give what the start left: the live state and the backup's text (null: no such file) */
async function start(name, main, backup, fn) {
  const dir = tmpDir(`swyr-state98-${name}-`)
  const file = path.join(dir, 'state.json')
  if (main !== null) fs.writeFileSync(file, main)
  fs.writeFileSync(file + '.backup', backup)
  const t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((x) => x.windows?.length >= 1, 'window')
    await fn(s, fs.existsSync(file + '.backup') ? fs.readFileSync(file + '.backup', 'utf8') : null, dir)
  } finally {
    await t.close()
  }
}
const has = (s, id) => s.items.some((i) => i.id === id)

await part('B1 a repaired start takes the private entries out of the backup and nothing else', async () => {
  await start('b1', repaired(), JSON.stringify(withPrivate('backup-tab')), (s, backup, dir) => {
    assert.ok(has(s, 'live-tab') && !has(s, 'backup-tab'), 'the state is not the one of state.json')
    assert.deepEqual(JSON.parse(backup), regular('backup-tab'))
    assert.ok(!fs.existsSync(path.join(dir, 'state.json.backup.tmp')), 'a temp file was left')
  })
})

await part('B2 a backup that does not parse and marks a private entry is removed', async () => {
  const text = cut(withPrivate('backup-tab'))
  await start('b2', repaired(), text, (s, backup) => {
    assert.ok(has(s, 'live-tab'))
    assert.equal(backup, null, 'the backup is still there')
  })
  // state.json does not parse either
  await start('b2', cut(regular('live-tab')), text, (_s, backup) => assert.equal(backup, null, 'the backup is still there (state.json does not parse)'))
})

await part('B3 a backup without a private mark keeps its bytes', async () => {
  for (const text of [JSON.stringify(regular('backup-tab'), null, 2), cut(regular('backup-tab'))]) {
    await start('b3', repaired(), text, (_s, backup) => assert.equal(backup, text))
  }
})

await part('B4 a start without a state.json cleans the backup too', async () => {
  await start('b4', null, JSON.stringify(withPrivate('backup-tab')), (_s, backup) => assert.deepEqual(JSON.parse(backup), regular('backup-tab')))
})

await part('B5 a backup that parses is kept when a private mark is left in it', async () => {
  // its profiles are no list, so the private one there is not found; the entries with a private profile's id are
  const st = { ...withPrivate('backup-tab'), profiles: { [PRIV]: { id: PRIV, incognito: true } } }
  await start('b5', repaired(), JSON.stringify(st), (_s, backup) => assert.deepEqual(JSON.parse(backup), { ...regular('backup-tab'), profiles: st.profiles }))
})

await part('L1 a tab on a private space whose entry lost its profile id is not loaded', async () => {
  const st = withPrivate('backup-tab')
  // the space lost its profile, and a regular profile's tab was left on it
  delete st.spaces[1].profileId
  st.items.push(item('secret-on-space', { spaceId: 'space-priv' }))
  const text = JSON.stringify(st)
  for (const main of [text, cut(regular('live-tab'))]) await start('l1', main, text, (s, backup, dir) => {
    assert.ok(has(s, 'backup-tab') && has(s, 'pinned-tab'), 'the regular tabs were not loaded')
    assert.ok(!s.items.some((i) => SECRET.test(i.id)), 'private tabs came back: ' + s.items.map((i) => i.id))
    assert.ok(!s.spaces.some((x) => x.id === 'space-priv'), 'the private space came back')
    assert.ok(!SECRET.test(backup), 'the backup holds private entries')
    assert.ok(!SECRET.test(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), 'state.json holds private entries')
  })
})

if (failures.length) {
  console.log(`state98: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('state98 e2e passed')
process.exit(0)
