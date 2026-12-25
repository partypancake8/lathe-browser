// A split made in a blank window, and the other ways a split, folder or tab can end up between a blank window's own
// list and a space's lists, against what a restart brings back (BUGS.md rows 500 to 502). Hidden launches with
// temporary profiles and local pages only.
//   S1  Split View in a blank window with a regular tab: the split belongs to the blank window, the regular tab stays
//       in its space, and the regular sidebar is the same after a restart (the soak's shortest sequence)
//   S2  Split View in a regular window with a blank window's tab: the blank tab stays in its window
//   S3  every split keeps its panes on one side, splits and folders left with one child or none settle at once, a
//       pane moved to another space, Pinned or Favorites leaves its split, and a blank window's tab pinned or made a
//       favorite joins the space; the regular sidebar is the same after a restart
//   S4  a pane never crosses the private line, either way
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('restore2', 8)
const failures = []
async function part(name, fn) {
  console.log('restore2:', name)
  try {
    await fn()
    console.log('restore2: PASS', name)
  } catch (err) {
    console.log('restore2: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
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

async function quit(t) {
  const proc = t.app.process()
  if (proc.exitCode !== null) return
  const gone = new Promise((r) => proc.once('exit', r))
  await t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 10)).catch(() => undefined)
  const done = await Promise.race([gone.then(() => true), sleep(15000).then(() => false)])
  if (!done) {
    proc.kill('SIGKILL')
    throw new Error('quit did not finish within 15 s')
  }
}

/** the regular sidebar as restore must bring it back (private profiles and blank windows' own tabs left out) */
function sidebar(s) {
  const priv = new Set(s.profiles.filter((p) => p.incognito).map((p) => p.id))
  const items = s.items.filter((i) => !priv.has(i.profileId) && i.blankWindow === undefined)
  const lists = {}
  for (const i of [...items].sort((a, b) => a.order - b.order)) {
    const key = `${i.section}|${i.section === 'favorites' ? i.profileId : i.spaceId}|${i.parentId ?? ''}`
    ;(lists[key] ??= []).push(i.id)
  }
  const each = Object.fromEntries(
    items.map((i) => [i.id, { kind: i.kind, section: i.section, spaceId: i.spaceId, profileId: i.profileId, parentId: i.parentId, pinnedUrl: i.section === 'today' ? null : i.pinnedUrl, panes: i.panes?.itemIds ?? null }])
  )
  return { lists, each }
}

/** what the running app shows that a restart could not bring back the same way: splits and folders out of shape */
function inconsistent(s) {
  const byId = new Map(s.items.map((i) => [i.id, i]))
  const out = []
  for (const i of s.items) {
    if (i.kind === 'split') {
      const panes = i.panes?.itemIds ?? []
      if (panes.length < 2) out.push(`${i.id} has ${panes.length} pane(s)`)
      for (const id of panes) {
        const p = byId.get(id)
        if (!p) out.push(`${i.id} lists a missing pane`)
        else if (p.parentId !== i.id) out.push(`${i.id} lists a pane that belongs elsewhere`)
        else if (p.blankWindow !== i.blankWindow) out.push(`${i.id} (${i.blankWindow === undefined ? 'space list' : 'blank window'}) has a pane of ${p.blankWindow === undefined ? 'a space list' : 'a blank window'}`)
        else if (p.spaceId !== i.spaceId || p.section !== i.section || p.profileId !== i.profileId) out.push(`${i.id} has a pane in another place`)
      }
    }
    if (i.parentId) {
      const parent = byId.get(i.parentId)
      if (!parent) out.push(`${i.id} sits in a missing parent`)
      else if (parent.blankWindow !== i.blankWindow) out.push(`${i.id} and its parent are on different sides of a blank window`)
    }
  }
  return out
}

/** a restart on the same profile; returns the state before and after */
async function restart(dir, t) {
  await sleep(500)
  const before = await t.state()
  await quit(t)
  const t2 = await launch({ userData: dir })
  await t2.waitFor((s) => s.windows?.length >= 1, 'relaunched')
  await sleep(500)
  return { before, after: await t2.state(), t: t2 }
}

// ---------------------------------------------------------------- S1, S2 (own profile, two launches)
await part('S1 Split View in a blank window keeps its split there; the regular sidebar is the same after a restart', async () => {
  const dir = tmpDir('swyr-restore2-s1-')
  let t = await launch({ userData: dir })
  try {
    let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const regular = await t.dispatch('tab.new', { url: A('/regular') })
    await t.dispatch('tab.new', { url: A('/other') })
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank), 'blank window')
    const blankTab = s.windows.find((w) => w.id === blank).activeItemId
    await dispatchIn(t, blank, 'tab.navigate', { url: A('/blank-tab') })
    // the soak's step: Add Split View in the blank window with a regular tab
    const splitId = await dispatchIn(t, blank, 'split.add', { itemId: regular })
    assert.ok(splitId, 'the split is made')
    await sleep(400)
    s = await t.state()
    assert.deepEqual(inconsistent(s), [], 'every split and folder is in shape while the app runs')
    const split = s.items.find((i) => i.id === splitId)
    assert.equal(split.blankWindow, blank, 'the split belongs to the blank window it was made in')
    assert.ok(split.panes.itemIds.includes(blankTab), 'the blank tab is a pane')
    const reg = s.items.find((i) => i.id === regular)
    assert.ok(reg && !reg.parentId && reg.blankWindow === undefined, 'the regular tab stays in its space list; its page joins as a copy')
    const r = await restart(dir, t)
    t = r.t
    assert.deepEqual(sidebar(r.after), sidebar(r.before), 'the regular sidebar is the same after the restart')
    assert.deepEqual(inconsistent(r.after), [])
  } finally {
    await t.close()
  }
})

await part('S2 Split View in a regular window with a blank window tab leaves that tab in its window', async () => {
  const dir = tmpDir('swyr-restore2-s2-')
  let t = await launch({ userData: dir })
  try {
    let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const main = s.windows[0].id
    await t.dispatch('tab.new', { url: A('/base') })
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank), 'blank window')
    const blankTab = s.windows.find((w) => w.id === blank).activeItemId
    const splitId = await dispatchIn(t, main, 'split.add', { itemId: blankTab })
    assert.ok(splitId, 'the split is made')
    await sleep(400)
    s = await t.state()
    assert.deepEqual(inconsistent(s), [])
    const split = s.items.find((i) => i.id === splitId)
    assert.equal(split.blankWindow, undefined, 'a regular window split is a space item')
    const bt = s.items.find((i) => i.id === blankTab)
    assert.ok(bt && !bt.parentId && bt.blankWindow === blank, 'the blank tab stays in its blank window')
    const r = await restart(dir, t)
    t = r.t
    assert.deepEqual(sidebar(r.after), sidebar(r.before), 'the regular sidebar is the same after the restart')
  } finally {
    await t.close()
  }
})

// ---------------------------------------------------------------- S3 (own profile, two launches)
await part('S3 splits and folders stay in shape through closes, moves, pins and favorites, and come back the same', async () => {
  const dir = tmpDir('swyr-restore2-s3-')
  let t = await launch({ userData: dir })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const home = s.windows[0].activeSpaceId
    const check = async (what) => {
      await sleep(250)
      s = await t.state()
      assert.deepEqual(inconsistent(s), [], what)
      return s
    }
    const splitPanes = async (n) => {
      await t.dispatch('tab.new', { url: A(`/s${n}-a`) })
      const id = await t.dispatch('split.add', { url: A(`/s${n}-b`) })
      s = await t.state()
      return { id, panes: s.items.find((i) => i.id === id).panes.itemIds.slice() }
    }
    // a pane closed: the split dissolves into the other tab at once
    let sp = await splitPanes(1)
    await t.dispatch('tab.close', { id: sp.panes[1] })
    s = await check('after a pane closed')
    assert.ok(!s.items.some((i) => i.id === sp.id), 'a split left with one pane is dissolved at once')
    // a pane moved to another space, to Pinned and to Favorites: it leaves the split, which dissolves
    const work = await t.dispatch('space.new', { name: 'Work', activate: false })
    sp = await splitPanes(2)
    await t.dispatch('tab.move', { itemId: sp.panes[0], section: 'today', spaceId: work })
    s = await check('after a pane moved to another space')
    assert.ok(!s.items.some((i) => i.id === sp.id), 'split dissolved after a move to another space')
    sp = await splitPanes(3)
    await t.dispatch('tab.pin', { itemId: sp.panes[1] })
    s = await check('after a pane pinned')
    sp = await splitPanes(4)
    await t.dispatch('tab.favorite', { itemId: sp.panes[0] })
    s = await check('after a pane made a favorite')
    // the whole split pinned keeps both panes with it
    sp = await splitPanes(5)
    await t.dispatch('tab.pin', { itemId: sp.id })
    s = await check('after a split pinned')
    assert.deepEqual(s.items.find((i) => i.id === sp.id)?.panes.itemIds, sp.panes, 'a pinned split keeps its panes')
    // folders with one child and with none
    const f1 = await t.dispatch('tab.new', { url: A('/folder-child'), section: 'pinned' })
    const folder = await t.dispatch('folder.new', { name: 'One', itemIds: [f1] })
    await t.dispatch('tab.move', { itemId: f1, section: 'pinned', parentId: folder, index: 0 })
    await t.dispatch('folder.new', { name: 'Empty' })
    await check('after folders with one child and none')
    // a blank window's own tab pinned, and another made a favorite, join the space for good
    const blank = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => s.windows.some((w) => w.id === blank), 'blank window')
    const b1 = s.windows.find((w) => w.id === blank).activeItemId
    const b2 = await dispatchIn(t, blank, 'tab.new', { url: A('/blank-2') })
    const b3 = await dispatchIn(t, blank, 'tab.new', { url: A('/blank-3') })
    await dispatchIn(t, blank, 'tab.pin', { itemId: b1 })
    await dispatchIn(t, blank, 'tab.favorite', { itemId: b2 })
    // and a blank window split dragged to Pinned takes both its panes with it
    const bs = await dispatchIn(t, blank, 'split.add', { url: A('/blank-3-pane') })
    await dispatchIn(t, blank, 'tab.pin', { itemId: bs })
    s = await check('after blank window tabs pinned and made favorites')
    for (const id of [b1, b2, bs]) assert.equal(s.items.find((i) => i.id === id)?.blankWindow, undefined, `${id} moved out of the blank window joins the space`)
    assert.ok(s.items.find((i) => i.id === bs).panes.itemIds.includes(b3), 'the blank split took its pane along')
    await t.dispatch('space.switch', { id: home })
    const r = await restart(dir, t)
    t = r.t
    assert.deepEqual(sidebar(r.after), sidebar(r.before), 'the regular sidebar is the same after the restart')
    assert.deepEqual(inconsistent(r.after), [])
  } finally {
    await t.close()
  }
})

// ---------------------------------------------------------------- S4 (one launch)
await part('S4 a pane never crosses the private line', async () => {
  const t = await launch()
  try {
    let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const main = s.windows[0].id
    const regular = await t.dispatch('tab.new', { url: A('/regular') })
    const priv = await t.dispatch('window.newIncognito', {})
    const privTab = await dispatchIn(t, priv, 'tab.new', { url: A('/private') })
    assert.equal(await dispatchIn(t, priv, 'split.add', { itemId: regular }), false, 'a regular tab never joins a private split')
    assert.equal(await dispatchIn(t, main, 'split.add', { itemId: privTab }), false, 'a private tab never joins a regular split')
    await sleep(300)
    s = await t.state()
    assert.deepEqual(inconsistent(s), [])
    const privProfiles = new Set(s.profiles.filter((p) => p.incognito).map((p) => p.id))
    for (const sp of s.items.filter((i) => i.kind === 'split')) {
      const sides = new Set(sp.panes.itemIds.map((id) => privProfiles.has(s.items.find((i) => i.id === id)?.profileId)))
      assert.ok(sides.size <= 1 && sides.has(privProfiles.has(sp.profileId)) !== false, 'a split and its panes are on one side')
    }
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log('restore2: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('restore2: all passed')
