// Closes that take several pages at once and pages that ask to stay (beforeunload); hidden launch, local pages:
//   U1  moving a space to another profile asks its pages; Stay keeps the profile and the page, Leave moves the space
//   U2  the same for deleting a profile
//   U3  the same for deleting a Live Folder
//   U4  automatic archiving asks nobody and keeps a tab whose page objects to a real unload, or holds an unsaved style
// UNLOAD91_ONLY=U1[,U2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('unload91', 8)
const only = (process.env.UNLOAD91_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  // it objects to a real unload, not to an event a script made
  if (req.url.startsWith('/draft'))
    return res.end(`<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('beforeunload', (e) => { if (e.isTrusted) { e.preventDefault(); e.returnValue = '' } })</script>`)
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

/** the page in front is a draft: the person clicks in it, so it may object */
async function touch(url, id) {
  await t.waitFor((s) => s.windows[0].activeItemId === id && s.items.find((i) => i.id === id)?.title === 'Draft', 'the draft page')
  const wc = await contentsOf(url)
  await js(wc, 'addEventListener("mousedown", () => { window.clicked = true }); 1')
  // a click sent before the page is drawn is lost
  await until(async () => {
    await ev(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]))
    await sleep(200)
    return js(wc, 'window.clicked === true')
  }, 'a click in the page')
  return wc
}
async function draft(url) {
  const id = await t.dispatch('tab.new', { url })
  return { id, wc: await touch(url, id) }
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

await part('U1', 'moving a space to another profile asks its pages', async () => {
  const other = await t.dispatch('profile.new', { name: 'Other' })
  const space = await t.dispatch('space.new', { name: 'Moving' })
  const page = await draft(A('/draft?u1'))
  const spaceNow = async () => (await t.state()).spaces.find((x) => x.id === space)
  const first = (await spaceNow()).profileId
  const n0 = await asked()
  await answer('stay')
  await t.dispatch('space.edit', { id: space, name: 'Renamed', profileId: other })
  assert.equal(await alive(page.wc), true, 'the page is gone after Stay')
  assert.equal((await asked()) - n0, 1, 'the page was not asked once')
  assert.equal((await spaceNow()).profileId, first, 'the space moved after Stay')
  assert.equal((await spaceNow()).name, 'Renamed', 'the new name was dropped with the move')
  await answer('leave')
  assert.equal(await t.dispatch('space.edit', { id: space, profileId: other }), true)
  assert.equal((await spaceNow()).profileId, other, 'the space did not move after Leave')
  // the engine ends a closed page a little after the command has answered (row 2642)
  await until(async () => !(await alive(page.wc)), 'the page of the old profile to go (it is still there)', 5000)
  assert.equal((await t.state()).items.find((i) => i.id === page.id)?.profileId, other, 'the tab did not go with its space')
  await t.dispatch('space.switch', { id: home })
})

await part('U2', 'deleting a profile asks its pages', async () => {
  const profile = await t.dispatch('profile.new', { name: 'Doomed' })
  const space = await t.dispatch('space.new', { name: 'Doomed', profileId: profile })
  const page = await draft(A('/draft?u2'))
  const has = async () => (await t.state()).profiles.some((x) => x.id === profile)
  const n0 = await asked()
  await answer('stay')
  assert.equal(await t.dispatch('profile.delete', { id: profile }), false, 'the profile was deleted after Stay')
  assert.equal((await asked()) - n0, 1, 'the page was not asked once')
  assert.equal(await alive(page.wc), true, 'the page is gone after Stay')
  assert.equal(await has(), true)
  await answer('leave')
  assert.ok(await t.dispatch('profile.delete', { id: profile }), 'the profile stayed after Leave')
  assert.equal(await has(), false)
  assert.notEqual((await t.state()).spaces.find((x) => x.id === space).profileId, profile)
  await t.dispatch('space.switch', { id: home })
})

await part('U3', 'deleting a Live Folder asks its pages', async () => {
  const fixture = path.join(tmpDir('swyr-unload91-'), 'items.json')
  fs.writeFileSync(fixture, JSON.stringify([{ title: 'One', url: A('/draft?u3') }, { title: 'Two', url: A('/two') }]))
  const folder = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'test', sourceConfig: { fixture } })
  const kids = (s) => s.items.filter((i) => i.parentId === folder)
  const id = kids(await t.waitFor((s) => kids(s).length === 2, 'two pages')).find((i) => i.url === A('/draft?u3')).id
  await t.dispatch('tab.activate', { id })
  const wc = await touch(A('/draft?u3'), id)
  const n0 = await asked()
  await answer('stay')
  assert.equal(await t.dispatch('liveFolder.delete', { itemId: folder }), false, 'the folder was deleted after Stay')
  assert.equal((await asked()) - n0, 1, 'the page was not asked once')
  assert.equal(await alive(wc), true, 'the page is gone after Stay')
  assert.equal(kids(await t.state()).length, 2)
  await answer('leave')
  assert.equal(await t.dispatch('liveFolder.delete', { itemId: folder }), true, 'the folder stayed after Leave')
  const s = await t.state()
  assert.ok(!s.items.some((i) => i.id === folder || i.parentId === folder))
})

await part('U4', 'automatic archiving keeps a page that would object, and asks nobody', async () => {
  const page = await draft(A('/draft?u4'))
  const style = await t.dispatch('style.save', { hostPattern: 'u4.swyr.test', css: 'p { color: red; }', enabled: true })
  const url = `swyr://styles/${encodeURIComponent(style.id)}`
  const editor = await t.dispatch('tab.new', { url })
  const wc = await contentsOf(url)
  const css = `document.querySelector('textarea[aria-label="CSS"]')`
  await until(() => js(wc, `Boolean(${css})`), 'the CSS field')
  await js(wc, `${css}.focus(); document.execCommand('insertText', false, 'x'); 1`)
  await until(() => js(wc, `${css}.value !== 'p { color: red; }'`), 'typed CSS')
  const plain = await t.dispatch('tab.new', { url: A('/plain') })
  await t.waitFor((s) => s.items.find((i) => i.id === plain)?.title === 'plain', 'the plain page')
  const front = await t.dispatch('tab.new', { url: A('/front') })
  await t.waitFor((s) => s.items.find((i) => i.id === front)?.title === 'front', 'the page in front')
  const n0 = await asked()
  await t.dispatch('archive.runAuto', { now: Date.now() + 13 * 3600_000 })
  const s = await t.state()
  const left = (id) => s.items.some((i) => i.id === id)
  assert.equal(left(plain), false, 'the idle tab was not archived')
  assert.equal(left(page.id), true, 'the tab whose page objects was archived')
  assert.equal(await alive(page.wc), true, 'the page that objects is gone')
  assert.equal(left(editor), true, 'the unsaved style was archived')
  assert.equal(await asked(), n0, 'a question was asked')
  assert.equal(s.windows[0].activeItemId, front, 'another tab came to the front')
})

await t.close()
server.close()
if (failed.length) {
  console.log('unload91: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('unload91: all parts passed')
process.exit(0)
