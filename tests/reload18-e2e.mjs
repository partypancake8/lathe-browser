// A reload asked for while a tab's first page is still on its way (BUGS.md row 900). The engine crashes a page's new
// renderer when a reload is asked for between the response of its very first navigation and that navigation's
// commit; swyr now waits for the first load to end and then reloads. Hidden launch, temporary profile, local pages.
// That moment comes only while the tab's new renderer is still starting: a page answered at once, with the reload
// command asked for 10, 20, 40 and 80 ms after the tab was made (a page whose answer is held gives the renderer time
// to start, and the reload then never crashes). Other parts hold the first answer for each address 300 ms.
//   R1  Reload in the first load, 40 times: no renderer crash, and the tab ends on its address, loaded, with exactly two
//       requests for it (the first load and the reload).
//   R2  Hard Reload in the first load, 20 times: the same, and the second request bypasses the cache.
//   R3  a Reload and a Hard Reload long after the first load finished are made at once, as before.
//   R4  two reloads (a plain one, then a hard one) while the first load waits for its answer make one reload, a hard
//       one: two requests in all.
//   R5  a reload asked for while the first load waits, then the tab sent to another address: the reload is dropped,
//       the tab stays on the other address and nothing is requested again.
//   R6  a form sent with POST into a new tab (target=_blank) and a Reload before its answer: the form reaches the server
//       exactly once, and no GET of its address is made.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('reload18', 15)
const failures = []
async function part(name, fn) {
  // RELOAD18_ONLY=R1 runs one part alone
  if (process.env.RELOAD18_ONLY && !name.startsWith(process.env.RELOAD18_ONLY + ' ')) return
  console.log('reload18:', name)
  try {
    await fn()
    console.log('reload18: PASS', name)
  } catch (err) {
    console.log('reload18: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const HOLD = 300
/** every request: path with query, method, cache headers, when */
const log = []
/** address path -> callback for its first request arriving */
const onArrive = new Map()
const held = new Set()
const page = (title, body) => `<!doctype html><title>${title}</title>${body}`
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/favicon.ico') {
    res.writeHead(404)
    return res.end()
  }
  const e = { path: req.url, method: req.method, at: Date.now(), cc: req.headers['cache-control'] ?? '', pragma: req.headers.pragma ?? '' }
  log.push(e)
  const send = (title, body) => {
    // the first answer for an address is held HOLD ms (not under /now/); later ones go at once
    const first = !held.has(req.method + req.url) && !p.startsWith('/now/')
    held.add(req.method + req.url)
    onArrive.get(req.url)?.()
    onArrive.delete(req.url)
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page(title, body))
    }, first ? HOLD : 0)
  }
  if (p === '/form')
    return send('Form', '<form method="post" action="/posted" target="_blank"><input name="i" value="1"><button id="b" style="position:fixed;left:0;top:0;width:300px;height:200px">send</button></form>')
  if (p === '/posted') {
    req.resume()
    return req.on('end', () => send('Posted', '<p>thanks</p>'))
  }
  send(p.slice(1) || 'Page', '<p>a plain page</p>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const arrived = (path) => new Promise((r) => onArrive.set(path, r))
const requests = (path, method = 'GET') => log.filter((e) => e.path === path && e.method === method)

const t = await launch({ userData: tmpDir('swyr-reload18-') })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
/** renderer crashes since the last call */
const takeGone = () => ev(() => globalThis.__r18.gone.splice(0))
/** the page of a tab: its address, whether it loads, whether it crashed */
const look = (wcId) =>
  ev(({ webContents }, i) => {
    const c = webContents.fromId(i)
    return c && !c.isDestroyed() ? { url: c.getURL(), loading: c.isLoading(), crashed: c.isCrashed() } : null
  }, wcId)
const inFront = () => ev(() => globalThis.__swyr.processInventory().contents.find((c) => c.attached && / tab /.test(c.owner))?.id ?? null)
/**
 * the page of the tab in front, once there is one and it is not `other`. Asked by its owner, never found as "the page
 * that was not there before": a question sent into the app can run in the middle of swyr making the blank page it keeps
 * for the next new tab, when that page is there and not yet known as such (bug 2620)
 */
async function pageInFront(other) {
  const t0 = Date.now()
  while (Date.now() - t0 < 3000) {
    const id = await inFront()
    if (id !== null && id !== other) return id
    await sleep(50)
  }
  return null
}

/** a new tab in front sent to `path`; its item and page ids */
async function newTab(path) {
  const before = await inFront()
  await t.dispatch('tab.new', { url: A(path), background: false })
  const s = await t.state()
  const itemId = s.windows[0].activeItemId
  const wcId = await pageInFront(before)
  assert.ok(wcId, 'the new tab has a page')
  return { itemId, wcId }
}

/** waits until the page is loaded on `url` and nothing more is requested for 400 ms (6 s at most) */
async function settledOn(wcId, url) {
  const t0 = Date.now()
  let v = null
  while (Date.now() - t0 < 6000) {
    await sleep(100)
    v = await look(wcId)
    const quiet = Date.now() - (log.at(-1)?.at ?? 0) > 400
    if (v && !v.loading && v.url === url && quiet) return v
  }
  return v
}

/** one new tab to `path` (answered at once) with a reload `offset` ms after the tab was made */
async function reloadInFirstLoad(path, offset, hard) {
  const before = await inFront()
  await t.dispatch('tab.new', { url: A(path), background: false })
  await sleep(offset)
  await t.dispatch('tab.reload', hard ? { hard: true } : {})
  const itemId = (await t.state()).windows[0].activeItemId
  const wcId = await pageInFront(before)
  assert.ok(wcId, 'the new tab has a page')
  const end = await settledOn(wcId, A(path))
  const gone = await takeGone()
  await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
  return { gone, end, reqs: requests(path) }
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.waitIdle()
  await ev(({ app }) => {
    globalThis.__r18 = { gone: [] }
    app.on('render-process-gone', (_e, wc, d) => globalThis.__r18.gone.push({ url: wc.isDestroyed() ? '' : wc.getURL(), reason: d.reason }))
  })

  for (const [name, hard, n] of [
    ['R1 a Reload in the first load', false, 40],
    ['R2 a Hard Reload in the first load', true, 20]
  ]) {
    await part(name, async () => {
      const offsets = (process.env.RELOAD18_OFFSETS ?? '10,20,40,80').split(',').map(Number)
      let crashes = 0
      const wrong = []
      for (let i = 0; i < n; i++) {
        const offset = offsets[i % offsets.length]
        const path = `/now/${hard ? 'h' : 'r'}${i}?o=${offset}`
        const r = await reloadInFirstLoad(path, offset, hard)
        if (r.gone.length) {
          crashes++
          console.log(`reload18: ${name.slice(0, 2)} attempt ${i + 1} (${offset} ms): renderer gone`, JSON.stringify(r.gone))
          continue
        }
        if (!r.end || r.end.loading || r.end.url !== A(path)) wrong.push(`${i + 1}: ended ${JSON.stringify(r.end)}`)
        else if (r.reqs.length !== 2) wrong.push(`${i + 1}: ${r.reqs.length} requests`)
        else if (hard && !/no-cache/.test(r.reqs[1].cc + r.reqs[1].pragma)) wrong.push(`${i + 1}: the second request used the cache (${r.reqs[1].cc}|${r.reqs[1].pragma})`)
      }
      console.log(`reload18: ${name.slice(0, 2)} ${crashes} of ${n} attempts crashed the renderer; ${wrong.length} ended wrong`)
      assert.equal(crashes, 0, `${crashes} of ${n} reloads crashed the page`)
      assert.deepEqual(wrong, [], 'every tab ends on its address, loaded, after exactly two requests')
    })
  }

  await part('R3 a reload long after the first load is made at once', async () => {
    const path = '/late'
    const { itemId, wcId } = await newTab(path)
    assert.ok((await settledOn(wcId, A(path)))?.url === A(path), 'the page loaded')
    await sleep(500)
    for (const [hard, count] of [
      [false, 2],
      [true, 3]
    ]) {
      const asked = Date.now()
      await t.dispatch('tab.reload', hard ? { hard: true } : {})
      await settledOn(wcId, A(path))
      const reqs = requests(path)
      assert.equal(reqs.length, count, 'one request per reload')
      assert.ok(reqs.at(-1).at - asked < 300, `the reload went out at once (${reqs.at(-1).at - asked} ms)`)
      assert.equal(/no-cache/.test(reqs.at(-1).cc + reqs.at(-1).pragma), hard, 'only the hard reload bypasses the cache')
    }
    assert.deepEqual(await takeGone(), [])
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('R4 two reloads in the first load make one', async () => {
    const path = '/twice'
    const arrive = arrived(path)
    const { itemId, wcId } = await newTab(path)
    await arrive
    await t.dispatch('tab.reload', {})
    await t.dispatch('tab.reload', { hard: true })
    const end = await settledOn(wcId, A(path))
    await sleep(500)
    const reqs = requests(path)
    assert.equal(end?.url, A(path), 'the tab ends on its address')
    assert.equal(reqs.length, 2, `the first load and one reload (${reqs.length} requests)`)
    assert.ok(/no-cache/.test(reqs[1].cc + reqs[1].pragma), 'the one reload is a hard one')
    assert.deepEqual(await takeGone(), [])
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('R5 a reload waiting for the first load is dropped when the tab goes elsewhere', async () => {
    const path = '/left'
    const arrive = arrived(path)
    const { itemId, wcId } = await newTab(path)
    await arrive
    await t.dispatch('tab.reload', {})
    await t.dispatch('tab.navigate', { url: A('/elsewhere') })
    const end = await settledOn(wcId, A('/elsewhere'))
    await sleep(1500)
    assert.equal(end?.url, A('/elsewhere'), 'the tab is on the other address')
    assert.equal((await look(wcId))?.url, A('/elsewhere'), 'and stays there')
    assert.equal(requests(path).length, 1, 'the first address is not requested again')
    assert.equal(requests('/elsewhere').length, 1, 'the other address is loaded once')
    assert.deepEqual(await takeGone(), [])
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('R6 a form sent into a new tab, reloaded in its first load, is sent once', async () => {
    const formAt = '/form'
    const { itemId, wcId } = await newTab(formAt)
    assert.equal((await settledOn(wcId, A(formAt)))?.url, A(formAt), 'the form page loaded')
    const arrive = arrived('/posted')
    // a real click on the button (a pop-up needs one)
    await ev(async ({ webContents }, i) => {
      const wc = webContents.fromId(i)
      wc.debugger.attach()
      try {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 100, y: 80 })
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 100, y: 80, button: 'left', clickCount: 1 })
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 100, y: 80, button: 'left', clickCount: 1 })
      } finally {
        wc.debugger.detach()
      }
    }, wcId)
    // the form has reached the server, which holds its answer: the new tab has shown nothing yet
    await arrive
    const s = await t.state()
    const popupItem = s.windows[0].activeItemId
    assert.notEqual(popupItem, itemId, 'the form opened a new tab in front')
    const popupWc = await pageInFront(wcId)
    assert.ok(popupWc, 'the new tab has a page')
    // what the tab does from the reload on (main-frame navigations begun, reload or not)
    await ev(({ webContents }, i) => {
      const rec = (globalThis.__r18.popup = [])
      webContents.fromId(i)?.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && rec.push(new URL(d.url).pathname))
    }, popupWc)
    await t.dispatch('tab.reload', {})
    await sleep(2500)
    const posts = requests('/posted', 'POST')
    const gets = requests('/posted', 'GET')
    const gone = await takeGone()
    const begun = await ev(() => globalThis.__r18.popup)
    console.log(`reload18: R6 ${posts.length} POST, ${gets.length} GET of the form's address, ${gone.length} crashes; tab ${JSON.stringify(await look(popupWc))}; navigations begun after the reload ${JSON.stringify(begun)}`)
    assert.equal(posts.length, 1, 'the form reaches the server exactly once')
    assert.equal(gets.length, 0, 'no GET of the form address')
    assert.deepEqual(gone, [], 'no crash')
    await t.dispatch('tab.close', { id: popupItem }).catch(() => undefined)
    await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
  })
} finally {
  await t.close()
  server.close()
}

if (failures.length) {
  console.log(`reload18: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('reload18: all passed')
process.exit(0)
