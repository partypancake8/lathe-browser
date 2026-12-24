// Headless checks:
//   S1  a packaged app drops the test switches its own tests do not use
//   I1  importing the same sidebar file again adds nothing that is there and keeps what the person changed
//   I2  the same for a sidebar an older version imported, which kept no ids of the file
//   I3  importing it into a second profile gives that profile its own and changes nothing of the first
//   I4  a space without an id in the file is found again by another import
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, tmpDir } from './harness.mjs'

const failed = []
async function part(id, name, fn) {
  console.log(`step ${id} ${name}`)
  try {
    await fn()
    console.log(`ok ${id}`)
  } catch (err) {
    failed.push(id)
    console.log(`not ok ${id} ${err.stack ?? err}`)
  }
}

await part('S1', 'a packaged app drops test switches at start', async () => {
  const dir = tmpDir('swyr-sec77-')
  const logs = path.join(dir, 'logs')
  const userData = tmpDir('swyr-sec77-data-')
  const packaged = path.join(dir, 'packaged.cjs')
  // its own data folder and no activation whatever swyr makes of the switches
  fs.writeFileSync(
    packaged,
    `const { app } = require('electron')
Object.defineProperty(app, 'isPackaged', { value: true })
app.setPath('userData', ${JSON.stringify(userData)})
app.setActivationPolicy('prohibited')
`
  )
  const extra = { SWYR_RENDERER_LIMIT: '7', SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: logs, SWYR_UPDATE_FEED: 'http://127.0.0.1:9/', SWYR_SITECHECK_NOTE: '1' }
  Object.assign(process.env, extra)
  let t
  try {
    t = await launch({ userData, require: [packaged] })
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const got = await t.app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      names: Object.keys(process.env).filter((k) => k.startsWith('SWYR_')).sort(),
      limit: app.commandLine.getSwitchValue('renderer-process-limit')
    }))
    assert.equal(got.packaged, true)
    assert.deepEqual(got.names, ['SWYR_TEST', 'SWYR_USER_DATA'])
    assert.equal(got.limit, '4', 'the switch was read before it was dropped')
    assert.equal(fs.existsSync(logs), false, 'the error log went to the folder the environment names')
  } finally {
    for (const k of Object.keys(extra)) delete process.env[k]
    await t?.close()
  }
})

const sample = path.join(repo, 'tests/fixtures/sidebar-sample.json')
// what an import could change; a page's title and icon may arrive while the test runs
const row = ({ id, importId, kind, spaceId, profileId, parentId, section, order, url, pinnedUrl, customTitle }) => ({ id, importId, kind, spaceId, profileId, parentId, section, order, url, pinnedUrl, customTitle })
const lists = (s) => ({ spaces: s.spaces, items: s.items.map(row) })
const nothing = { spaces: 0, folders: 0, pinned: 0, today: 0, favorites: 0, spaceIds: [] }
const ofFile = (s, importId) => s.items.find((i) => i.importId === importId)

await part('I1', 'the same sidebar file imported again', async () => {
  const t = await launch()
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const first = await t.dispatch('import.arc', { path: sample })
    assert.deepEqual({ ...first, spaceIds: first.spaceIds.length }, { spaces: 2, folders: 1, pinned: 2, today: 2, favorites: 0, spaceIds: 2 })
    let before = lists(await t.state())
    assert.deepEqual(await t.dispatch('import.arc', { path: sample }), nothing)
    assert.deepEqual(lists(await t.state()), before, 'unchanged file, unchanged sidebar')

    // the person renames a space, moves a tab to the other one, closes a tab and removes the folder
    const [a, b] = first.spaceIds
    await t.dispatch('space.edit', { id: a, name: 'Mine', theme: { colors: ['#112233', '#445566'] } })
    await t.dispatch('tab.move', { itemId: ofFile(before, 'tab-2').id, section: 'pinned', spaceId: b })
    await t.dispatch('folder.delete', { itemId: ofFile(before, 'folder-1').id })
    await t.dispatch('space.switch', { id: a })
    await t.dispatch('tab.close', { id: ofFile(before, 'tab-3').id })
    const s = await t.waitFor((x) => !ofFile(x, 'tab-3') && !ofFile(x, 'folder-1'), 'the changes')
    assert.ok(s.archive.some((x) => x.item.importId === 'tab-3'), 'the closed tab is in the archive')
    before = lists(s)
    assert.deepEqual(await t.dispatch('import.arc', { path: sample }), nothing)
    assert.deepEqual(lists(await t.state()), before, 'the changes stay')

    // a newer file with one more tab, in the space the person renamed
    const raw = JSON.parse(fs.readFileSync(sample, 'utf8'))
    const { items } = raw.sidebar.containers[1]
    items.find((x) => x.id === 'cont-a-pinned').childrenIds.push('tab-new')
    items.push('tab-new', { id: 'tab-new', parentID: 'cont-a-pinned', title: null, childrenIds: [], data: { tab: { savedTitle: 'New', savedURL: 'https://imported-new.example/' } } })
    const file = path.join(tmpDir('swyr-sec77-file-'), 'sidebar.json')
    fs.writeFileSync(file, JSON.stringify(raw))
    assert.deepEqual(await t.dispatch('import.arc', { path: file }), { ...nothing, pinned: 1 })
    const after = await t.state()
    assert.deepEqual(lists(after).items.filter((i) => i.importId !== 'tab-new'), before.items)
    assert.equal(ofFile(after, 'tab-new').spaceId, a)
  } finally {
    await t.close()
  }
})

await part('I2', 'a sidebar imported by an older version', async () => {
  const userData = tmpDir('swyr-sec77-old-')
  let t = await launch({ userData })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('import.arc', { path: sample })
    await t.close()
    const file = path.join(userData, 'state.json')
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, JSON.stringify(JSON.parse(text, (k, v) => (k === 'importId' ? undefined : v))))
    t = await launch({ userData })
    const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
    assert.ok(![...s.spaces, ...s.items].some((x) => x.importId))
    assert.deepEqual(await t.dispatch('import.arc', { path: sample }), nothing)
    const after = await t.state()
    assert.deepEqual([after.spaces.length, after.items.length], [s.spaces.length, s.items.length])
    assert.equal(ofFile(after, 'tab-1').parentId, ofFile(after, 'folder-1').id, 'found from now on by the ids of the file')
  } finally {
    await t.close()
  }
})

const withFile = (name, change) => {
  const raw = JSON.parse(fs.readFileSync(sample, 'utf8'))
  change(raw.sidebar.containers[1])
  const file = path.join(tmpDir('swyr-sec77-file-'), name)
  fs.writeFileSync(file, JSON.stringify(raw))
  return file
}
const fileTab = (id, parentID, url) => [id, { id, parentID, title: null, childrenIds: [], data: { tab: { savedTitle: id, savedURL: url } } }]

await part('I3', 'the same sidebar file imported into a second profile', async () => {
  const withFavorite = (c) => {
    c.topAppsContainerIDs = [{ default: true }, 'cont-top']
    c.items.push('cont-top', { id: 'cont-top', parentID: null, childrenIds: ['fav-1'] }, ...fileTab('fav-1', 'cont-top', 'https://imported-favorite.example/'))
  }
  const file = withFile('sidebar.json', withFavorite)
  const newer = withFile('newer.json', (c) => {
    withFavorite(c)
    c.items.find((x) => x.id === 'cont-a-pinned').childrenIds.push('tab-new')
    c.items.push(...fileTab('tab-new', 'cont-a-pinned', 'https://imported-new.example/'))
  })
  const all = { spaces: 2, folders: 1, pinned: 2, today: 2, favorites: 1, spaceIds: 2 }
  const load = async (path) => {
    const got = await t.dispatch('import.arc', { path })
    assert.ok(!got.error, got.error)
    return { ...got, spaceIds: got.spaceIds.length }
  }
  const none = { ...nothing, spaceIds: 0 }
  const of = (s, profileId) => ({ spaces: s.spaces.filter((x) => x.profileId === profileId), items: s.items.filter((i) => i.profileId === profileId).map(row) })
  const inProfile = (s, profileId, importId) => s.items.find((i) => i.profileId === profileId && i.importId === importId)
  const closeToday = async (profileId) => {
    const tab = inProfile(await t.state(), profileId, 'tab-3')
    await t.dispatch('space.switch', { id: tab.spaceId })
    await t.dispatch('tab.close', { id: tab.id })
    await t.waitFor((s) => !inProfile(s, profileId, 'tab-3') && s.archive.some((x) => x.item.id === tab.id), 'the closed tab in the archive')
  }
  const t = await launch()
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    const a = (await t.waitFor((s) => s.windows?.length === 1, 'window')).profiles[0].id
    assert.deepEqual(await load(file), all)
    await closeToday(a)
    const first = of(await t.state(), a)

    const b = await t.dispatch('profile.new', { name: 'Second' })
    await t.dispatch('profile.switch', { id: b })
    assert.deepEqual(await load(file), all, 'the second profile gets everything in the file')
    let s = await t.state()
    assert.deepEqual(of(s, a), first, 'the first profile is as it was')
    const spaces = new Set(of(s, b).spaces.map((x) => x.id))
    for (const id of ['folder-1', 'tab-1', 'tab-2', 'tab-3', 'tab-4']) assert.ok(spaces.has(inProfile(s, b, id)?.spaceId), `${id} is in a space of the second profile`)
    assert.equal(inProfile(s, b, 'tab-1').parentId, inProfile(s, b, 'folder-1').id)
    assert.equal(inProfile(s, b, 'fav-1').section, 'favorites')
    const second = of(s, b)
    assert.deepEqual(await load(file), none, 'again into the second profile')
    assert.deepEqual(of(await t.state(), b), second)

    assert.deepEqual(await load(newer), { ...none, pinned: 1 })
    s = await t.state()
    assert.equal(inProfile(s, b, 'tab-new').spaceId, inProfile(s, b, 'tab-2').spaceId)
    assert.deepEqual(of(s, a), first)
    await t.dispatch('profile.switch', { id: a })
    assert.deepEqual(await load(file), none, 'again into the first profile, the closed tab included')

    // a space moved to a third profile takes the tabs closed in it along
    await closeToday(b)
    const c = await t.dispatch('profile.new', { name: 'Third' })
    await t.dispatch('space.edit', { id: inProfile(s, b, 'tab-2').spaceId, profileId: c })
    await t.dispatch('profile.switch', { id: c })
    assert.deepEqual(await load(newer), { ...none, spaces: 1, today: 1, favorites: 1, spaceIds: 1 })
    assert.deepEqual(of(await t.state(), a), first)
  } finally {
    await t.close()
  }
})

await part('I4', 'spaces without an id in the file imported again', async () => {
  const file = withFile('sidebar.json', (c) => {
    for (const sp of c.spaces) if (typeof sp === 'object') Object.assign(sp, { id: undefined, title: 'Same name' })
    c.spaces.push({ title: 'Same name' }, { title: 'Same name' })
  })
  const t = await launch()
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const first = await t.dispatch('import.arc', { path: file })
    assert.deepEqual({ ...first, spaceIds: first.spaceIds.length }, { spaces: 4, folders: 1, pinned: 2, today: 2, favorites: 0, spaceIds: 4 })
    let before = lists(await t.state())
    assert.notEqual(ofFile(before, 'tab-3').spaceId, ofFile(before, 'tab-4').spaceId, 'two spaces of one name stay two')
    assert.deepEqual(await t.dispatch('import.arc', { path: file }), nothing)
    assert.deepEqual(lists(await t.state()), before)
    for (const id of first.spaceIds) await t.dispatch('space.edit', { id, name: 'Mine' })
    before = lists(await t.state())
    assert.deepEqual(await t.dispatch('import.arc', { path: file }), nothing, 'after the person renamed them')
    assert.deepEqual(lists(await t.state()), before)
  } finally {
    await t.close()
  }
})

if (failed.length) {
  console.log(`sec77: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('sec77: all passed')
