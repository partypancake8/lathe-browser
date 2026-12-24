// Import lathe Data and pages that ask to stay (beforeunload); hidden launch, local pages:
//   D1  the pages it closes are asked; Stay changes nothing and says why, Leave imports the file
//   D2  a blank window's page that has to load in another profile is asked too
// The run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('import101', 5)
const failed = []

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('beforeunload', (e) => { if (e.isTrusted) { e.preventDefault(); e.returnValue = '' } })</script>`)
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
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })

async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

/** a draft in a tab of a window; the person clicks in it, so it may object */
async function draft(windowId, url) {
  const id = await dispatchIn(windowId, 'tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Draft', 'the draft page')
  const wc = await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.id ?? null, url), 'the page ' + url)
  await js(wc, 'addEventListener("mousedown", () => { window.clicked = true }); 1')
  // a click sent before the page is drawn is lost
  await until(async () => {
    await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), windowId)
    await sleep(200)
    return js(wc, 'window.clicked === true')
  }, 'a click in the page')
  return { id, wc }
}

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

const refused = { error: 'Nothing was imported: a page with unsaved work is still open.' }
const file = path.join(tmpDir('swyr-import101-'), 'export.json')
const data = (s) => ({ profiles: s.profiles, spaces: s.spaces, items: s.items.map((i) => [i.id, i.profileId, i.spaceId, i.section, i.url]), archive: s.archive, settings: s.settings })
const first = await t.waitFor((s) => s.windows?.length === 1, 'window')
const main = first.windows[0].id

try {
  await part('D1', 'Import lathe Data asks the pages it closes', async () => {
    await t.dispatch('space.edit', { id: first.windows[0].activeSpaceId, name: 'In the file' })
    assert.equal(await t.dispatch('data.export', { path: file }), file)
    await t.dispatch('space.edit', { id: first.windows[0].activeSpaceId, name: 'Now' })
    const page = await draft(main, A('/d1'))
    const before = data(await t.state())
    const n0 = await asked()
    await answer('stay')
    assert.deepEqual(await t.dispatch('data.import', { path: file }), refused)
    assert.equal((await asked()) - n0, 1, 'the page was not asked once')
    assert.equal(await alive(page.wc), true, 'the page is gone after Stay')
    assert.equal(await js(page.wc, 'window.clicked'), true, 'the page loaded again after Stay')
    assert.deepEqual(data(await t.state()), before, 'something changed after Stay')
    await answer('leave')
    const r = await t.dispatch('data.import', { path: file })
    assert.ok(!r.error, r.error)
    const s = await t.state()
    assert.equal(s.spaces.find((x) => x.id === first.windows[0].activeSpaceId).name, 'In the file')
    assert.ok(!s.items.some((i) => i.id === page.id), 'the tab is still there after Leave')
    await until(async () => !(await alive(page.wc)), 'the page to close after Leave')
  })

  await part('D2', 'a page of a blank window that has to load in another profile is asked', async () => {
    const profile = await t.dispatch('profile.new', { name: 'Not in the file' })
    await dispatchIn(main, 'profile.switch', { id: profile })
    const blank = await dispatchIn(main, 'window.newBlank')
    await t.waitFor((s) => s.windows.length === 2, 'the blank window')
    const page = await draft(blank, A('/d2'))
    const item = async () => (await t.state()).items.find((i) => i.id === page.id)
    assert.equal((await item()).profileId, profile)
    const n0 = await asked()
    await answer('stay')
    assert.deepEqual(await t.dispatch('data.import', { path: file }), refused)
    assert.equal((await asked()) - n0, 1, 'the page was not asked once')
    assert.equal(await alive(page.wc), true, 'the page is gone after Stay')
    assert.equal((await item()).profileId, profile, 'the tab moved after Stay')
    await answer('leave')
    const r = await t.dispatch('data.import', { path: file })
    assert.ok(!r.error, r.error)
    assert.equal((await item()).profileId, first.profiles[0].id, 'the tab did not move after Leave')
    await until(async () => !(await alive(page.wc)), 'the page of the old profile to close')
  })
} finally {
  await t.close()
  server.close()
}

if (failed.length) {
  console.log(`import101: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('import101: all passed')
process.exit(0)
