// Headless checks:
//   S1  a packaged app drops the test switches its own tests do not use, before any module reads one
//   I1  importing the same sidebar file again adds nothing that is there and keeps what the person changed
//   I2  the same for a sidebar an older version imported, which kept no ids of the file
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
  // a switch read while modules load (SWYR_RENDERER_LIMIT) and one read as the error log starts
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

if (failed.length) {
  console.log(`sec77: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('sec77: all passed')
