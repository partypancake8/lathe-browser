// Commands that close or reload pages, and pages that ask to stay (beforeunload); hidden launch, local pages:
//   C1  Close Split Pane asks the pane's page; Stay keeps the pane and its page, Leave closes it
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
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (wc, code) => ev(({ webContents }, [id, c]) => webContents.fromId(id)?.executeJavaScript(c, true) ?? null, [wc, code])
const alive = (wc) => ev(({ webContents }, id) => Boolean(webContents.fromId(id) && !webContents.fromId(id).isDestroyed()), wc)
const asked = async () => (await ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.asked).length
const answer = (...a) => ev((_e, list) => globalThis.__swyr.leaveAnswers(list), a)
const item = async (id) => (await t.state()).items.find((i) => i.id === id)
const active = async () => (await t.state()).windows[0].activeItemId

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
  assert.equal(await alive(page.wc), false, 'the old page is still there after Leave')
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

await t.waitFor((s) => s.windows?.length === 1, 'window')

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

await t.close()
server.close()
if (failed.length) {
  console.log('close97: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('close97: all parts passed')
process.exit(0)
