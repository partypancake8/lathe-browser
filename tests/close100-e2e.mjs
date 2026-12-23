// Closing a tab that is loaded in two windows, each with its own page that asks to stay (beforeunload); hidden launch,
// local pages:
//   D1  a tab: both pages are asked; a Stay in either window keeps the tab and both pages, Leave twice closes it
//   D2  the same for a pane of a split, by Close Split Pane and by closing the tab, and for a whole split row
//   D3  a tab loaded in one window, not the one the command runs in, asks its page there
//   D4  closing a tab that two windows show focuses a page in the window the person is in, not in the other
// CLOSE100_ONLY=D1[,D2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('close100', 8)
const only = (process.env.CLOSE100_ONLY || '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/draft'))
    return res.end(`<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({})
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (wc, code) => ev(({ webContents }, [id, c]) => webContents.fromId(id)?.executeJavaScript(c, true) ?? null, [wc, code])
const alive = (wc) => ev(({ webContents }, id) => Boolean(webContents.fromId(id) && !webContents.fromId(id).isDestroyed()), wc)
const asked = async () => (await ev(() => globalThis.__swyr.leaveLog())).filter((x) => x.asked).length
const answer = (...a) => ev((_e, list) => globalThis.__swyr.leaveAnswers(list), a)
const dispatchIn = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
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
/** the pages on this address, in the order they were made */
const contentsOf = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).map((w) => w.id).sort((a, b) => a - b), url)

/** the person clicks in the page in front of a window, so it may object */
async function touch(w, wc) {
  await until(() => js(wc, 'document.title === "Draft"'), 'the draft page')
  await js(wc, 'addEventListener("mousedown", () => { window.clicked = true }); 1')
  // a click sent before the page is drawn is lost
  await until(async () => {
    await ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), w)
    await sleep(200)
    return js(wc, 'window.clicked === true')
  }, 'a click in the page')
}
/** a new tab on a page that asks to stay, in window A */
async function draft(url) {
  const id = await dispatchIn(A, 'tab.new', { url })
  const [wc] = await until(async () => ((x) => x.length && x)(await contentsOf(url)), 'the page')
  await touch(A, wc)
  return { id, url, pages: [wc] }
}
/** the tab in window B too, on a page of its own the person clicked in */
async function alsoInB(tab) {
  await dispatchIn(B, 'tab.activate', { id: tab.id })
  const pages = await until(async () => ((x) => x.length === 2 && x)(await contentsOf(tab.url)), 'a page in each window')
  await touch(B, pages[1])
  tab.pages = pages
  return tab
}

/** the command in window A with these answers, a Stay last: each is one question, and everything is as it was */
async function stays(tab, answers, command, payload) {
  const n0 = await asked()
  const before = await item(tab.id)
  await answer(...answers)
  assert.equal(await dispatchIn(A, command, payload), false, `${command} went ahead after Stay`)
  assert.equal((await asked()) - n0, answers.length, 'questions asked')
  for (const wc of tab.pages) assert.equal(await alive(wc), true, 'a page is gone after Stay')
  const after = await item(tab.id)
  assert.deepEqual([after?.section, after?.parentId], [before.section, before.parentId], 'the tab moved after Stay')
}
/** the command in window A with Leave for every page: one question each, and the tab goes with its pages */
async function leaves(tab, command, payload) {
  const n0 = await asked()
  await answer(...tab.pages.map(() => 'leave'))
  assert.equal(await dispatchIn(A, command, payload), true, `${command} did nothing after Leave`)
  assert.equal((await asked()) - n0, tab.pages.length, 'questions asked')
  assert.equal(await item(tab.id), undefined, 'the tab is still listed')
  for (const wc of tab.pages) await until(async () => !(await alive(wc)), 'the page to go')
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

const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
const B = await t.dispatch('window.new')
await t.waitFor((s) => s.windows.length === 2, 'two windows')

await part('D1', 'closing a tab loaded in two windows asks both pages', async () => {
  const tab = await alsoInB(await draft(at('/draft?d1')))
  await stays(tab, ['stay'], 'tab.close', { id: tab.id })
  await stays(tab, ['leave', 'stay'], 'tab.close', { id: tab.id })
  await leaves(tab, 'tab.close', { id: tab.id })
})

await part('D2', 'closing a pane or a split loaded in two windows asks both pages', async () => {
  for (const [name, command, whole] of [['pane', 'split.remove', false], ['tab', 'tab.close', false], ['row', 'tab.close', true]]) {
    const tab = await draft(at('/draft?d2' + name))
    const split = await dispatchIn(A, 'split.add', { url: at('/side' + name) })
    await alsoInB(tab)
    const payload = { id: whole ? split : tab.id }
    await stays(tab, ['leave', 'stay'], command, payload)
    assert.equal((await item(split)).panes.itemIds.length, 2, 'the split changed after Stay')
    await leaves(tab, command, payload)
    assert.equal(await item(split), undefined, 'the split is still listed')
    assert.equal((await t.state()).items.some((i) => i.url === at('/side' + name)), !whole, 'the other pane')
  }
})

await part('D3', 'closing a tab loaded in another window asks its page there', async () => {
  const url = at('/draft?d3')
  const id = await dispatchIn(B, 'tab.new', { url })
  const pages = await until(async () => ((x) => x.length && x)(await contentsOf(url)), 'the page')
  await touch(B, pages[0])
  const tab = { id, url, pages }
  await stays(tab, ['stay'], 'tab.close', { id })
  await leaves(tab, 'tab.close', { id })
})

await part('D4', 'closing a tab two windows show focuses the window the person is in', async () => {
  await dispatchIn(A, 'tab.new', { url: at('/next') })
  // the hidden windows read as on screen, and the one named as focused
  await ev(({ BaseWindow, webContents }) => {
    globalThis.__focused = []
    for (const w of BaseWindow.getAllWindows()) {
      w.isFocused = () => globalThis.__front === w.id
      w.isVisible = () => true
    }
    const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0])
    const focus = proto.focus
    proto.focus = function () {
      globalThis.__focused.push(BaseWindow.getAllWindows().find((x) => x.contentView.children.some((v) => v.webContents === this))?.id ?? 0)
      return focus.call(this)
    }
  })
  const focusedBy = async (front, url, answers) => {
    const id = await dispatchIn(A, 'tab.new', { url })
    const [first] = await until(async () => ((x) => x.length && x)(await contentsOf(url)), 'the page')
    if (answers.length) await touch(A, first)
    const tab = { id, url, pages: [first] }
    if (answers.length) await alsoInB(tab)
    else {
      await dispatchIn(B, 'tab.activate', { id })
      await until(async () => (await contentsOf(url)).length === 2, 'a page in each window')
    }
    await sleep(300)
    await answer(...answers)
    await ev((_e, i) => {
      globalThis.__front = i
      globalThis.__focused = []
    }, front)
    assert.equal(await dispatchIn(A, 'tab.close', { id }), true)
    const s = await t.state()
    for (const w of s.windows) assert.ok(w.activeItemId && w.activeItemId !== id, 'a window shows no tab')
    await sleep(300)
    return [...new Set(await ev(() => globalThis.__focused))]
  }
  assert.deepEqual(await focusedBy(A, at('/plain'), []), [A], 'closed without a question')
  assert.deepEqual(await focusedBy(A, at('/draft?d4a'), ['leave', 'leave']), [A], 'closed after the questions')
  assert.deepEqual(await focusedBy(B, at('/draft?d4b'), ['leave', 'leave']), [B], 'the person went to the other window to answer')
})

await t.close()
server.close()
if (failed.length) {
  console.log('close100: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('close100: all parts passed')
process.exit(0)
