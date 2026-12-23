// Trackpad swipe between pages, the main-process half: a synthetic two-finger gesture handed to the swipe handler
// (as the page's preload sends it) goes Back, then Forward, in the tab, with the arrow shown while the fingers move.
// The same samples with no real wheel input behind them do nothing, so a page cannot make up a swipe. Real trackpad
// feel (thresholds, momentum) needs hands on a trackpad; this proves the wiring. One hidden launch, local pages.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('swipe-nav', 4)
process.env.SWYR_WARM_TABS ??= '2'

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><h1>${req.url.slice(1)}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const P = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
let failures = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (err) {
    failures++
    console.log('FAIL ' + name + ': ' + String(err?.message ?? err).slice(0, 400))
  }
}
const FREE = { left: 'free', right: 'free' }
/** a steady sideways two-finger scroll: dx per sample (negative scrolls left), 8 ms apart */
const gesture = (dx, count = 14) => Array.from({ length: count }, (_, i) => ({ k: 's', dx, dy: 0, t: 1000 + i * 8, ...(i === 0 ? { start: FREE } : {}) }))

/**
 * real wheel input on the page (a small vertical scroll, which the swipe ignores), then the samples. swyr takes samples
 * only within 500 ms of wheel input reaching the page and goes back or forward only after a scroll the browser made
 * from it, so the samples are sent as soon as both were seen.
 */
const full = (urlPrefix, messages) =>
  ev(async ({ webContents }, [u, msgs]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    if (!wc) return ['no-page']
    const came = new Promise((resolve) => {
      const seen = { wheel: false, scroll: false }
      const done = (ok) => {
        clearTimeout(timer)
        wc.off('input-event', on)
        resolve(ok)
      }
      const on = (_e, input) => {
        if (input.type === 'mouseWheel') seen.wheel = true
        else if (/^gestureScroll(Begin|Update)$/.test(input.type)) seen.scroll = true
        if (seen.wheel && seen.scroll) done(true)
      }
      const timer = setTimeout(() => done(false), 5000)
      wc.on('input-event', on)
    })
    wc.sendInputEvent({ type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: -4, hasPreciseScrollingDeltas: true, canScroll: true })
    if (!(await came)) return ['no wheel input in 5 s']
    return globalThis.__swyr.swipeFeed(u, msgs)
  }, [urlPrefix, messages])
/** the gesture without its end */
const swipe = (urlPrefix, dx) => full(urlPrefix, gesture(dx))
const end = (urlPrefix) => ev((_e, u) => globalThis.__swyr.swipeFeed(u, [{ k: 'e' }]), urlPrefix)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await ev(() => globalThis.__swyr.swipePrefs({ enabled: true, natural: true }))
  const id = await t.dispatch('tab.new', { url: P('/first') })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'first', 'first page')
  await t.dispatch('tab.navigate', { url: P('/second') })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'second' && !s.windows[0].tabs[id]?.loading, 'second page')
  await sleep(600)

  await check('samples with no real wheel input behind them do nothing', async () => {
    const out = await ev((_e, [u, msgs]) => globalThis.__swyr.swipeFeed(u, msgs), [P('/second'), [...gesture(-12), { k: 'e' }]])
    assert.ok(out.slice(0, -1).every((r) => r === 'ignored'), out.join())
    await sleep(400)
    const s = await t.state()
    assert.equal(s.items.find((i) => i.id === id).url, P('/second'))
    assert.equal(s.windows[0].overlay, null, 'no arrow')
  })

  await check('a two-finger swipe goes back, with the arrow at the left edge while the fingers move', async () => {
    const out = await swipe(P('/second'), -12)
    assert.ok(out.includes('progress'), out.join())
    let s = await t.state()
    assert.equal(s.windows[0].overlay?.kind, 'swipe', 'the arrow is up')
    assert.equal(s.windows[0].overlay.dir, 'back')
    assert.equal(s.windows[0].overlay.armed, true, 'past the threshold')
    assert.deepEqual(await end(P('/second')), ['back'])
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url === P('/first'), 'went back', 8000)
    await t.waitFor((s) => s.windows[0].overlay === null, 'the arrow is gone', 3000)
    assert.equal(s.windows[0].activeItemId, id, 'in the same tab')
  })

  await check('the other way goes forward', async () => {
    await t.waitFor((s) => !s.windows[0].tabs[id]?.loading, 'loaded', 8000)
    await sleep(300)
    const out = await swipe(P('/first'), 12)
    assert.ok(out.includes('progress'), out.join())
    assert.equal((await t.state()).windows[0].overlay?.dir, 'forward')
    assert.deepEqual(await end(P('/first')), ['forward'])
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.url === P('/second'), 'went forward', 8000)
    await t.waitFor((s) => s.windows[0].overlay === null, 'the arrow is gone', 3000)
  })

  await check('a short swipe cancels and stays; with nothing behind, a back swipe shows nothing', async () => {
    await t.waitFor((s) => !s.windows[0].tabs[id]?.loading, 'loaded', 8000)
    await sleep(300)
    const short = await full(P('/second'), [...gesture(-12, 5), { k: 'e' }])
    assert.equal(short.at(-1), 'cancel', short.join())
    await sleep(400)
    let s = await t.state()
    assert.equal(s.items.find((i) => i.id === id).url, P('/second'), 'stayed')
    assert.equal(s.windows[0].overlay, null, 'the arrow went away')
    assert.equal((await full(P('/second'), [...gesture(-12), { k: 'e' }])).at(-1), 'back')
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.url === P('/first') && !s.windows[0].tabs[id]?.loading, 'back again', 8000)
    await sleep(300)
    const none = await full(P('/first'), [...gesture(-12), { k: 'e' }])
    assert.ok(none.every((r) => r === 'none'), none.join())
    s = await t.state()
    assert.equal(s.items.find((i) => i.id === id).url, P('/first'))
    assert.equal(s.windows[0].overlay, null)
  })
} finally {
  await t.close()
  server.closeAllConnections?.()
  server.close()
}
console.log(failures ? `swipe-nav: ${failures} failed` : 'swipe-nav: passed')
process.exit(failures ? 1 : 0)
