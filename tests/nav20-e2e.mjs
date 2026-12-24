// Reloads in a tab's first load and loads swyr starts again after the engine lost them (BUGS.md rows 940 to 942).
// Hidden launches, temporary profiles, local pages on 127.0.0.1 only.
//   N1  a new tab whose server never answers its first request: a Reload 500 ms later reaches the server again within
//       2 s (it waited for the first load before, and was dropped after 15 s), and that answer shows the page.
//   N2  the same with a Hard Reload: the second request bypasses the cache.
//   N3  a Reload in such a tab, then the tab sent to another address before the reload is made: the first address is
//       not requested again.
//   N4  a form sent with POST into a new tab (target=_blank) whose answer is held, and a Reload: no request of any
//       kind is made again while the answer is held (a form is never sent again or loaded by address instead).
//   N5  a lost address load made again in a page whose beforeunload objects: the page's Leave question comes once,
//       and after Stay the page is not loaded again (it was asked up to three times before).
//   N6  a reload that waited for a first load which committed but never ended: when its wait runs out the page's
//       first-load watch lets go of the page (its listeners stayed until the page closed before).
// NAV20_ONLY=N1 runs one part alone; NAV20_LONG=1 makes N1 wait 17 s for the second request (to show the old drop).
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('nav20', 25)
const failures = []
async function part(name, fn) {
  if (process.env.NAV20_ONLY && !name.startsWith(process.env.NAV20_ONLY + ' ')) return
  console.log('nav20:', name)
  try {
    await fn()
    console.log('nav20: PASS', name)
  } catch (err) {
    console.log('nav20: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const page = (title, body) => `<!doctype html><title>${title}</title>${body}`
/** every request: path with query, method, cache headers, when */
const log = []
/** requests held without an answer (answered or dropped at the end) */
const hanging = new Set()
/** first request for each /hang/ address: never answered */
const seen = new Set()
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  if (p === '/favicon.ico') {
    res.writeHead(404)
    return res.end()
  }
  const e = { path: req.url, method: req.method, at: Date.now(), cc: req.headers['cache-control'] ?? '', pragma: req.headers.pragma ?? '' }
  log.push(e)
  const send = (title, body, extra = {}) => {
    if (res.destroyed) return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...extra })
    res.end(page(title, body))
  }
  const hang = () => {
    hanging.add(res)
    res.on('close', () => hanging.delete(res))
  }
  if (p.startsWith('/hang/')) {
    // the first request for the address gets no answer at all; later ones are answered at once
    if (!seen.has(req.url)) {
      seen.add(req.url)
      return hang()
    }
    return send('Answered', '<p>the page</p>')
  }
  if (p === '/pform')
    return send('Post form', '<form method="post" action="/posthang" target="_blank"><input name="i" value="1"><button id="b" style="position:fixed;left:0;top:0;width:300px;height:200px">send</button></form>')
  if (p === '/posthang') {
    req.resume()
    // the answer is held 4 s
    return req.on('end', () => setTimeout(() => send('Posted', '<p>thanks</p>'), 4000))
  }
  if (p === '/vform') return send('Form', `<form method="get" action="/vdone"><input name="i" value="${u.searchParams.get('i')}"><button id="b">get</button></form>`)
  // a page that objects to being left (once the person acted in it)
  if (p === '/vdone') return send('Done', `<p>dirty</p><script>onbeforeunload = (e) => { e.preventDefault(); e.returnValue = 'x'; return 'x' }; onmousedown = () => console.log('n20 clicked ' + location.search)</script>`)
  if (p === '/never.gif') return hang()
  if (p === '/stuck') {
    // the answer held 300 ms; the page then waits for ever on an image
    return setTimeout(() => send('Stuck', '<p>stuck</p><img src="/never.gif">'), 300)
  }
  send(p.slice(1) || 'Page', '<p>a plain page</p>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const requests = (path, method) => log.filter((e) => e.path === path && (!method || e.method === method))

async function waitUntil(fn, ms, step = 50) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(step)
  }
  return null
}

/** helpers on one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  /**
   * the page of the tab in front, once there is one and it is not `other`. Asked by its owner, never found as "the page
   * that was not there before": a question sent into the app can run in the middle of swyr making the blank page it keeps
   * for the next new tab, when that page is there and not yet known as such (bug 2620)
   */
  const inFront = () => ev(() => globalThis.__swyr.processInventory().contents.find((c) => c.attached && / tab /.test(c.owner))?.id ?? null)
  const pageInFront = (other) =>
    waitUntil(async () => {
      const id = await inFront()
      return id !== other ? id : null
    }, 3000)
  const look = (wcId) =>
    ev(({ webContents }, i) => {
      const c = webContents.fromId(i)
      return c && !c.isDestroyed() ? { url: c.getURL(), loading: c.isLoading(), crashed: c.isCrashed(), title: c.getTitle() } : null
    }, wcId)
  return {
    ev,
    look,
    inFront,
    pageInFront,
    async newTab(path) {
      const before = await inFront()
      await t.dispatch('tab.new', { url: A(path), background: false })
      const s = await t.state()
      const itemId = s.windows[0].activeItemId
      const wcId = await pageInFront(before)
      assert.ok(wcId, 'the new tab has a page')
      return { itemId, wcId }
    },
    async armGone() {
      await ev(({ app }) => {
        globalThis.__n20 = { gone: [] }
        app.on('render-process-gone', (_e, wc, d) => globalThis.__n20.gone.push({ url: wc.isDestroyed() ? '' : wc.getURL(), reason: d.reason }))
      })
    },
    takeGone: () => ev(() => globalThis.__n20.gone.splice(0))
  }
}

// ----- N1 to N4: one launch
{
  const t = await launch({ userData: tmpDir('swyr-nav20-a-') })
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.waitIdle()
    await h.armGone()

    for (const [name, hard] of [
      ['N1 a Reload in a first load that never gets an answer loads it afresh', false],
      ['N2 a Hard Reload in a first load that never gets an answer loads it afresh, bypassing the cache', true]
    ]) {
      await part(name, async () => {
        const path = `/hang/${hard ? 'hard' : 'plain'}`
        const made = Date.now()
        const { itemId, wcId } = await h.newTab(path)
        assert.ok(await waitUntil(() => requests(path).length === 1, 3000), 'the first request reached the server')
        await sleep(Math.max(0, made + 500 - Date.now()))
        const asked = Date.now()
        await t.dispatch('tab.reload', hard ? { hard: true } : {})
        const wait = process.env.NAV20_LONG ? 17000 : 2000
        const second = await waitUntil(() => requests(path)[1], wait)
        console.log(`nav20: ${name.slice(0, 2)} second request ${second ? `${second.at - asked} ms after the reload (cache-control "${second.cc}", pragma "${second.pragma}")` : `none within ${wait} ms`}; tab ${JSON.stringify(await h.look(wcId))}`)
        assert.ok(second, `the server got no second request within ${wait} ms of the reload`)
        if (hard) assert.ok(/no-cache/.test(second.cc + second.pragma), 'the second request bypasses the cache')
        const end = await waitUntil(async () => {
          const v = await h.look(wcId)
          return v && !v.loading && v.url === A(path) && v.title === 'Answered' ? v : null
        }, 5000)
        assert.ok(end, 'the tab shows the page its second request got: ' + JSON.stringify(await h.look(wcId)))
        await sleep(400)
        assert.equal(requests(path).length, 2, 'two requests in all')
        assert.deepEqual(await h.takeGone(), [], 'no renderer crash')
        await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
      })
    }

    await part('N3 a Reload in a first load with no answer is dropped when the tab goes elsewhere', async () => {
      const path = '/hang/left'
      const { itemId, wcId } = await h.newTab(path)
      assert.ok(await waitUntil(() => requests(path).length === 1, 3000), 'the first request reached the server')
      await sleep(300)
      const asked = Date.now()
      await t.dispatch('tab.reload', {})
      await sleep(100)
      await t.dispatch('tab.navigate', { url: A('/elsewhere') })
      await sleep(2500)
      const v = await h.look(wcId)
      console.log(`nav20: N3 requests ${log.filter((e) => e.path === path || e.path === '/elsewhere').map((e) => `${e.path} ${e.at - asked} ms`).join(', ')} (times from the reload)`)
      assert.equal(v?.url, A('/elsewhere'), 'the tab is on the other address')
      assert.equal(requests(path).length, 1, 'the first address is not requested again')
      assert.equal(requests('/elsewhere').length, 1, 'the other address is loaded once')
      await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
    })

    await part('N4 a form sent into a new tab, with its answer held, is not sent again on Reload', async () => {
      const { itemId, wcId } = await h.newTab('/pform')
      assert.ok(await waitUntil(async () => (await h.look(wcId))?.title === 'Post form', 5000), 'the form page loaded')
      await h.ev(async ({ webContents }, i) => {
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
      assert.ok(await waitUntil(() => requests('/posthang', 'POST').length === 1, 5000), 'the form reached the server')
      const popupItem = (await t.state()).windows[0].activeItemId
      assert.notEqual(popupItem, itemId, 'the form opened a new tab in front')
      const popupWc = await h.pageInFront(wcId)
      assert.ok(popupWc, 'the new tab has a page')
      // well past the time a first load swyr made itself would be loaded afresh
      await sleep(1200)
      await t.dispatch('tab.reload', {})
      await sleep(2000)
      const all = requests('/posthang')
      console.log(`nav20: N4 requests for the form's address while its answer was held: ${all.map((e) => e.method).join(' ')}; tab ${JSON.stringify(await h.look(popupWc))}`)
      assert.deepEqual(all.map((e) => e.method), ['POST'], 'the form reached the server once and nothing else was requested')
      assert.deepEqual(await h.takeGone(), [], 'no renderer crash')
      await t.dispatch('tab.close', { id: popupItem }).catch(() => undefined)
      await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
    })
  } finally {
    await t.close()
  }
}

// ----- N5: a lost address load made again in a page that objects
await part('N5 a lost load made again in a page that objects asks once, and Stay ends it', async () => {
  const t = await launch({ userData: tmpDir('swyr-nav20-b-') })
  const h = bind(t)
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/vform?i=0') })
    // the click comes before swyr calls the load lost (LOST_START_MS in PageDialogs.ts, 400 ms after the commit)
    const CLICK_MS = 300
    let lostCount = 0
    const wrong = []
    const counts = []
    for (let i = 0; i < 300 && lostCount < 3; i++) {
      if (i > 0) {
        // the page that objects is quietened first, so going back to the form asks nothing
        await h.ev(({ webContents }) => {
          for (const w of webContents.getAllWebContents()) if (/\/vdone\?/.test(w.getURL())) void w.executeJavaScript('onbeforeunload = null; 1').catch(() => undefined)
        })
        await sleep(30)
        await t.dispatch('tab.navigate', { itemId: id, url: A('/vform?i=' + i) })
      }
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Form', 'the form page', 10000)
      await h.ev(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      const target = A('/vframes?i=' + i)
      const asked0 = (await h.ev(() => globalThis.__swyr.leaveLog())).length
      // swyr's load `delay` ms after the page starts its own navigation; a real click in the page that comes in, so
      // it may object to being left
      await h.ev(({ webContents }, a) => {
        const wc = webContents.getAllWebContents().find((w) => /\/vform\?/.test(w.getURL()))
        const rec = (globalThis.__n20s = { asked: 0, sentAt: 0, arrivedAt: 0, events: [] })
        wc.once('will-navigate', () =>
          setTimeout(() => {
            rec.asked = Date.now()
            void globalThis.__swyr.dispatch('tab.navigate', { url: a.target })
          }, a.delay)
        )
        const onStart = (d) => d.isMainFrame && !d.isSameDocument && rec.events.push({ kind: 'start', at: Date.now(), url: d.url, byPage: Boolean(d.initiator) })
        const onCommit = (_e, url) => {
          rec.events.push({ kind: 'commit', at: Date.now(), url })
          if (url.includes('/vdone')) {
            // as soon as the page has drawn (a click sent before that can be lost), and within CLICK_MS of the commit or
            // not at all: later, swyr's second load may have put another page under the click
            const end = Date.now() + a.clickMs
            const click = async () => {
              while (!(await wc.mainFrame.executeJavaScript(`performance.getEntriesByType('paint').length`))) {
                if (Date.now() >= end) return
                await new Promise((r) => setTimeout(r, 5))
              }
              if (Date.now() >= end || wc.getURL() !== url) return
              rec.sentAt = Date.now()
              wc.sendInputEvent({ type: 'mouseDown', x: 50, y: 50, button: 'left', clickCount: 1 })
              wc.sendInputEvent({ type: 'mouseUp', x: 50, y: 50, button: 'left', clickCount: 1 })
            }
            click().catch(() => undefined) // the page went away before a click was sent: sentAt stays 0
          }
        }
        // the page says itself that the click came, so this holds when another page has taken its place since
        const onMessage = (d) => {
          if (!rec.arrivedAt && d.message.startsWith('n20 clicked ')) rec.arrivedAt = Date.now()
        }
        wc.on('did-start-navigation', onStart)
        wc.on('did-navigate', onCommit)
        wc.on('console-message', onMessage)
        setTimeout(() => {
          wc.off('console-message', onMessage)
          wc.off('did-start-navigation', onStart)
          wc.off('did-navigate', onCommit)
        }, 8000)
        void wc.executeJavaScript(`setTimeout(() => document.getElementById('b').click(), 0); 1`)
      }, { delay: i % 16, target, clickMs: CLICK_MS })
      await sleep(900)
      let rec = await h.ev(() => globalThis.__n20s)
      const commit = rec.events.find((e) => e.kind === 'commit' && e.url.includes('/vdone'))
      const raced = Boolean(rec.asked && commit && commit.at >= rec.asked)
      const begunEarly = rec.events.some((e) => e.kind === 'start' && !e.byPage && e.at >= rec.asked && e.at <= (commit?.at ?? 0) + CLICK_MS)
      if (raced && !begunEarly && !rec.sentAt) {
        // a click is sent within CLICK_MS of the commit or not at all: wait that out before saying there was none
        await sleep(Math.max(0, commit.at + CLICK_MS + 50 - Date.now()))
        rec = await h.ev(() => globalThis.__n20s)
        if (!rec.sentAt) console.log(`nav20: N5 attempt ${i}: the page had not drawn ${CLICK_MS} ms after it came in, so no click was sent; not counted`)
      }
      // an attempt is left out when nothing was lost, or when no click was sent (a page nobody clicked may not object).
      // A lost load whose click was sent counts, whatever became of the page
      if (!raced || begunEarly || !rec.sentAt) {
        await t.dispatch('tab.stop', { itemId: id }).catch(() => undefined)
        continue
      }
      // lost: the watch, its stop, and every load it may make again have had their time
      lostCount++
      await sleep(4500)
      const asked = (await h.ev(() => globalThis.__swyr.leaveLog())).slice(asked0).filter((x) => x.asked && x.url.includes('/vdone'))
      const v = await h.ev(({ webContents }) => {
        const w = webContents.getAllWebContents().find((x) => /\/vdone\?/.test(x.getURL()))
        return w ? { url: w.getURL(), loading: w.isLoading() } : null
      })
      const loads = requests('/vframes?i=' + i).length
      counts.push(`${asked.length} question(s), ${loads} request(s)`)
      if (!(await h.ev(() => globalThis.__n20s.arrivedAt))) wrong.push(`attempt ${i}: the click was sent and the page did not get it`)
      if (asked.length !== 1) wrong.push(`attempt ${i}: the page was asked ${asked.length} times`)
      if (loads !== 0) wrong.push(`attempt ${i}: the address was requested ${loads} times after Stay`)
      if (!v || !v.url.includes('/vdone?i=' + i)) wrong.push(`attempt ${i}: the tab left the page that asked to stay: ${JSON.stringify(v)}`)
      await t.dispatch('tab.stop', { itemId: id }).catch(() => undefined)
    }
    console.log(`nav20: N5 ${lostCount} lost load(s) in a page that objects: ${counts.join('; ')}`)
    assert.ok(lostCount >= 1, 'the sweep lost a load at least once')
    assert.deepEqual(wrong, [], 'one Leave question per lost load, and nothing loaded after Stay')
  } finally {
    await t.close()
  }
})

// ----- N6: the first-load watch lets go of a page when a waiting reload's time runs out after the commit
await part('N6 the first-load watch ends when a waiting reload runs out after the commit', async () => {
  const t = await launch({ userData: tmpDir('swyr-nav20-c-') })
  const h = bind(t)
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    await t.waitIdle()
    const counts = (wcId) =>
      h.ev(({ webContents }, i) => {
        const c = webContents.fromId(i)
        return ['did-start-navigation', 'did-navigate', 'did-stop-loading'].map((n) => c.listenerCount(n))
      }, wcId)
    const { itemId, wcId } = await h.newTab('/stuck')
    assert.ok(await waitUntil(() => requests('/stuck').length === 1, 3000), 'the first request reached the server')
    // asked before the commit (the answer is held 300 ms): the reload waits for the first load to end
    await t.dispatch('tab.reload', {})
    assert.ok(await waitUntil(async () => (await h.look(wcId))?.title === 'Stuck', 3000), 'the page committed')
    await sleep(300)
    const v = await h.look(wcId)
    assert.equal(v?.loading, true, 'the page still loads (its image never comes)')
    const during = await counts(wcId)
    // the reload's wait (15 s from the reload) runs out
    await sleep(15500)
    const after = await counts(wcId)
    console.log(`nav20: N6 listeners (start, commit, stop) while the reload waits ${during.join(' ')}, after its wait ran out ${after.join(' ')}`)
    assert.deepEqual(during.map((n, k) => n - after[k]), [1, 1, 1], 'one listener fewer for each event once the wait ran out')
    assert.equal(requests('/stuck').length, 1, 'the dropped reload made no request')
    await t.dispatch('tab.close', { id: itemId }).catch(() => undefined)
  } finally {
    await t.close()
  }
})

for (const res of hanging) res.destroy()
server.close()
if (failures.length) {
  console.log(`nav20: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('nav20: all passed')
process.exit(0)
