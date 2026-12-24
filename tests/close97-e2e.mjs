// Commands that close or reload pages, and pages that ask to stay (beforeunload); hidden launch, local pages:
//   C1  Close Split Pane asks the pane's page; Stay keeps the pane and its page, Leave closes it
//   C2  moving a tab to a space of another profile asks its page; Stay leaves the tab where it was, Leave moves it
//   C3  the same for a folder and for a split
//   C4  adding a tab of another profile to a split asks its page; after Leave the split is in front
// CLOSE97_ONLY=C1[,C2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('close97', 8)
const only = (process.env.CLOSE97_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/draft'))
    return res.end(`<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({})
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (wc, code) => ev(({ webContents }, [id, c]) => webContents.fromId(id)?.executeJavaScript(c, true) ?? null, [wc, code])
const alive = (wc) => ev(({ webContents }, id) => Boolean(webContents.fromId(id) && !webContents.fromId(id).isDestroyed()), wc)
const asked = async () => (await ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.asked).length
const answer = (...a) => ev((_e, list) => globalThis.__swyr.leaveAnswers(list), a)
const item = async (id) => (await t.state()).items.find((i) => i.id === id)

async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}
const contentsOf = (url) => until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))?.id ?? null, url), 'the page ' + url)

/** a new tab on a page that asks to stay, once the person has clicked in it */
async function draft(url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.windows[0].activeItemId === id && s.items.find((i) => i.id === id)?.title === 'Draft', 'the draft page')
  const wc = await contentsOf(url)
  await js(wc, 'addEventListener("mousedown", () => { window.clicked = true }); 1')
  // a click sent before the page is drawn is lost
  await until(async () => {
    await ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]))
    await sleep(200)
    return js(wc, 'window.clicked === true')
  }, 'a click in the page')
  return { id, wc }
}

/** the command with Stay: one question, the page stays as it is, and the state of `kept` does not change */
async function stays(page, command, payload, kept) {
  const n0 = await asked()
  const before = await kept()
  await answer('stay')
  assert.equal(await t.dispatch(command, payload), false, `${command} went ahead after Stay`)
  assert.equal((await asked()) - n0, 1, 'the page was not asked once')
  assert.equal(await alive(page.wc), true, 'the page is gone after Stay')
  assert.deepEqual(await kept(), before, 'something moved after Stay')
}

/** the command with Leave: one question, and the old page goes */
async function leaves(page, command, payload) {
  const n0 = await asked()
  await answer('leave')
  const result = await t.dispatch(command, payload)
  assert.ok(result, `${command} did nothing after Leave`)
  assert.equal((await asked()) - n0, 1, 'the page was not asked once')
  await until(async () => !(await alive(page.wc)), 'the old page to go')
  return result
}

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

const home = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].activeSpaceId
const other = await t.dispatch('profile.new', { name: 'Other' })
const away = await t.dispatch('space.new', { name: 'Away', profileId: other, activate: false })
/** where an item is listed */
const place = async (id) => {
  const i = await item(id)
  return { spaceId: i.spaceId, profileId: i.profileId, section: i.section, parentId: i.parentId ?? null, order: i.order, pinnedUrl: i.pinnedUrl ?? null }
}
const isAway = async (id) => {
  const p = await place(id)
  assert.deepEqual([p.spaceId, p.profileId], [away, other], 'the item did not move after Leave')
}

await part('C1', 'Close Split Pane asks the page of the pane', async () => {
  const page = await draft(A('/draft?c1'))
  const split = await t.dispatch('split.add', { url: A('/side') })
  await t.dispatch('split.focus', { itemId: page.id })
  const panes = async () => (await item(split))?.panes?.itemIds
  assert.equal((await panes()).length, 2)
  await stays(page, 'split.remove', {}, panes)
  await leaves(page, 'split.remove', {})
  const s = await t.state()
  assert.ok(!s.items.some((i) => i.id === page.id || i.id === split), 'the pane or its split is still listed')
  assert.ok(s.items.some((i) => i.url === A('/side')), 'the other pane went too')
})

await part('C2', 'moving a tab to a space of another profile asks its page', async () => {
  const page = await draft(A('/draft?c2'))
  const move = { itemId: page.id, section: 'today', parentId: null, spaceId: away }
  await stays(page, 'tab.move', move, () => place(page.id))
  await leaves(page, 'tab.move', move)
  await isAway(page.id)
  assert.equal((await t.state()).windows[0].activeSpaceId, home, 'the window went to the other space')
})

await part('C3', 'moving a folder or a split to a space of another profile asks the pages in it', async () => {
  const inFolder = await draft(A('/draft?c3folder'))
  const folder = await t.dispatch('folder.new', { name: 'Work', itemIds: [inFolder.id] })
  const moveFolder = { itemId: folder, section: 'pinned', parentId: null, spaceId: away }
  await stays(inFolder, 'tab.move', moveFolder, async () => [await place(folder), await place(inFolder.id)])
  await leaves(inFolder, 'tab.move', moveFolder)
  await isAway(folder)
  await isAway(inFolder.id)
  const inSplit = await draft(A('/draft?c3split'))
  const split = await t.dispatch('split.add', { url: A('/beside') })
  const moveSplit = { itemId: split, section: 'today', parentId: null, spaceId: away }
  await stays(inSplit, 'tab.move', moveSplit, async () => [await place(split), await place(inSplit.id)])
  await leaves(inSplit, 'tab.move', moveSplit)
  await isAway(split)
  await isAway(inSplit.id)
})

await part('C4', 'adding a tab of another profile to a split asks its page', async () => {
  await t.dispatch('space.switch', { id: away })
  const page = await draft(A('/draft?c4'))
  assert.equal((await item(page.id)).profileId, other)
  await t.dispatch('space.switch', { id: home })
  const base = await t.dispatch('tab.new', { url: A('/base') })
  await t.waitFor((s) => s.items.find((i) => i.id === base)?.title === 'base', 'the tab in front')
  await stays(page, 'split.add', { itemId: page.id }, () => place(page.id))
  assert.equal((await item(base)).parentId ?? null, null, 'a split was made after Stay')
  await t.dispatch('tab.activate', { id: base })
  await stays(page, 'split.drop', { itemId: page.id, edge: 'right' }, () => place(page.id))
  await t.dispatch('tab.activate', { id: base })
  const split = await leaves(page, 'split.drop', { itemId: page.id, edge: 'right' })
  assert.deepEqual((await item(split)).panes.itemIds, [base, page.id])
  const w = (await t.state()).windows[0]
  assert.deepEqual([w.activeItemId, w.activeSpaceId], [split, home], 'the split is not in front')
  assert.equal((await item(page.id)).profileId, (await item(split)).profileId)
})

await t.close()
server.close()
if (failed.length) {
  console.log('close97: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('close97: all parts passed')
process.exit(0)
