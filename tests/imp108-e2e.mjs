// Importing a sidebar file again after the person deleted folders; hidden launch, no pages of the web needed:
//   F1  an empty folder that was deleted is not added again, also after a restart; one new in the file is, and so is
//       the deleted one in another profile
//   F2  a deleted folder that held a tab and a folder is not added again when the file has a new tab in it
//   F3  a nested folder that was deleted is not added again to the folder it was in
//   F4  folders moved to another space that was then deleted are not added again
//   F5  a folder moved to another space and deleted there is not added again once that space is deleted too
// The run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('imp108', 5)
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

const dir = tmpDir('swyr-imp108-')
const folder = (id, children) => ({ id, title: id, children })
const tab = (id) => ({ id })

/** a sidebar file: the test's sample with these folders and tabs as the pinned list of its first space */
function sidebar(name, pinned) {
  const raw = JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/sidebar-sample.json'), 'utf8'))
  const { items } = raw.sidebar.containers[1]
  const put = (nodes, parentID) =>
    nodes.map((n) => {
      const data = n.children ? { list: {} } : { tab: { savedTitle: n.id, savedURL: `https://imported.example/${n.id}` } }
      items.push(n.id, { id: n.id, parentID, title: n.title ?? null, childrenIds: n.children ? put(n.children, n.id) : [], data })
      return n.id
    })
  const list = items.find((x) => x.id === 'cont-a-pinned')
  list.childrenIds = put(pinned, 'cont-a-pinned')
  const file = path.join(dir, name)
  fs.writeFileSync(file, JSON.stringify(raw))
  return file
}

const userData = tmpDir('swyr-imp108-data-')
let t = await launch({ userData })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const nothing = { spaces: 0, folders: 0, pinned: 0, today: 0, favorites: 0, spaceIds: [] }
const load = (file) => t.dispatch('import.arc', { path: file })
const profileA = (await t.waitFor((s) => s.windows?.length === 1, 'window')).profiles[0].id
const find = (s, importId, profileId = profileA) => s.items.find((i) => i.importId === importId && i.profileId === profileId)
async function remove(importId) {
  assert.equal(await t.dispatch('folder.delete', { itemId: find(await t.state(), importId).id }), true)
  assert.equal(find(await t.state(), importId), undefined)
}

const base = [folder('empty', []), folder('full', [tab('in-full'), folder('in-full-folder', [])]), folder('outer', [folder('inner', []), tab('in-outer')])]

try {
  const first = await load(sidebar('first.json', base))
  assert.equal(first.folders, 5, JSON.stringify(first))

  await part('F1', 'a deleted empty folder is not added again', async () => {
    const archive = (await t.state()).archive.length
    await remove('empty')
    assert.equal((await t.state()).archive.length, archive, 'the deleted folder is in the archive')
    assert.deepEqual(await load(path.join(dir, 'first.json')), nothing)
    await t.close()
    t = await launch({ userData })
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const newer = sidebar('newer.json', [...base, folder('empty-2', [])])
    assert.deepEqual(await load(newer), { ...nothing, folders: 1 }, 'the new folder and nothing else, after a restart')
    const s = await t.state()
    assert.equal(find(s, 'empty'), undefined)
    assert.ok(find(s, 'empty-2'))

    const profileB = await t.dispatch('profile.new', { name: 'Second' })
    await t.dispatch('profile.switch', { id: profileB })
    assert.equal((await load(newer)).folders, 6, 'the second profile gets every folder')
    assert.ok(find(await t.state(), 'empty', profileB))
    await t.dispatch('profile.switch', { id: profileA })
  })

  await part('F2', 'a deleted folder that held something is not added again with a new tab', async () => {
    await remove('full')
    assert.equal(find(await t.state(), 'in-full').parentId, null, 'its tab stays')
    const got = await load(sidebar('full.json', [folder('full', [tab('in-full'), folder('in-full-folder', []), tab('late')])]))
    assert.deepEqual(got, { ...nothing, pinned: 1 })
    const s = await t.state()
    assert.equal(find(s, 'full'), undefined)
    assert.equal(find(s, 'late').parentId, null)
    assert.equal(find(s, 'late').spaceId, find(s, 'in-full').spaceId)
    assert.ok(find(s, 'in-full-folder'), 'the folder that was in it stays')
  })

  await part('F3', 'a deleted nested folder is not added again', async () => {
    await remove('inner')
    assert.deepEqual(await load(path.join(dir, 'first.json')), nothing)
    const s = await t.state()
    assert.equal(find(s, 'inner'), undefined)
    assert.equal(find(s, 'in-outer').parentId, find(s, 'outer').id)
  })

  await part('F4', 'folders that went to the archive with their space are not added again', async () => {
    const file = sidebar('moved.json', [...base, folder('moved', []), folder('moved-outer', [folder('moved-inner', [])])])
    assert.deepEqual(await load(file), { ...nothing, folders: 3 })
    const spaceId = await t.dispatch('space.new', { name: 'Other', profileId: profileA, activate: false })
    for (const id of ['moved', 'moved-outer']) {
      await t.dispatch('tab.move', { itemId: find(await t.state(), id).id, section: 'pinned', spaceId, parentId: null })
      assert.equal(find(await t.state(), id).spaceId, spaceId)
    }
    assert.equal(await t.dispatch('space.delete', { id: spaceId }), true)
    assert.equal(find(await t.state(), 'moved'), undefined)
    assert.deepEqual(await load(file), nothing)
  })

  await part('F5', 'a folder deleted in another space that was then deleted is not added again', async () => {
    const file = sidebar('gone.json', [...base, folder('gone', [])])
    assert.deepEqual(await load(file), { ...nothing, folders: 1 })
    const spaceId = await t.dispatch('space.new', { name: 'Other', profileId: profileA, activate: false })
    await t.dispatch('tab.move', { itemId: find(await t.state(), 'gone').id, section: 'pinned', spaceId, parentId: null })
    assert.equal(find(await t.state(), 'gone').spaceId, spaceId)
    await remove('gone')
    assert.equal(await t.dispatch('space.delete', { id: spaceId }), true)
    assert.deepEqual(await load(file), nothing)
    assert.equal(find(await t.state(), 'gone'), undefined)
  })
} finally {
  await t.close()
}

if (failed.length) {
  console.log(`imp108: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('imp108: all passed')
process.exit(0)
