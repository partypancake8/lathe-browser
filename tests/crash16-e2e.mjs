// swyr's own pages whose renderer dies (BUGS.md row 860). Hidden launches with temporary profiles, no network.
//   K1  a new tab page on screen whose renderer crashes once comes back by itself
//   K2  one that crashes again and again is never left blank: each time it comes back by itself, and swyr reloads it
//       at most once in 10 s (no reload loop)
//   K3  a hidden one that crashed again soon after a reload comes back once it is shown again
import assert from 'node:assert/strict'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('crash16', 6)
const failures = []
async function part(name, fn) {
  console.log('crash16:', name)
  try {
    await fn()
    console.log('crash16: PASS', name)
  } catch (err) {
    console.log('crash16: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const t = await launch({})
const ev = (fn, arg) => t.app.evaluate(fn, arg)
/** what a page shows: its address ('loading' while it loads), 'crashed' or 'gone' */
const look = (id) =>
  ev(({ webContents }, i) => {
    const c = webContents.fromId(i)
    return c && !c.isDestroyed() ? (c.isCrashed() ? 'crashed' : c.isLoading() ? 'loading' : c.getURL()) : 'gone'
  }, id)
const crash = (id) => ev(({ webContents }, i) => webContents.fromId(i)?.forcefullyCrashRenderer(), id)
async function until(fn, ok, label, ms) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await fn()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`${label} within ${ms} ms (last: ${v})`)
}
const isNewTab = (u) => String(u).startsWith('swyr://newtab')

/** a new tab in front, loaded; its page id, and from now on a record of every page load started in it */
async function newTabInFront() {
  // (the blank page swyr keeps ready for the next new tab is no tab yet: it counts once a tab uses it)
  const pages = () => ev(({ webContents }) => webContents.getAllWebContents().filter((wc) => !wc.isDestroyed() && wc.getType() === 'window' && wc.id !== globalThis.__swyr.processInventory().contents.find((c) => c.owner === 'spare page')?.id).map((wc) => wc.id))
  const before = new Set(await pages())
  await t.dispatch('tab.new', {})
  const s = await t.state()
  const itemId = s.windows[0].activeItemId
  // the page the new tab made
  const wcId = await until(async () => (await pages()).find((id) => !before.has(id)) ?? -1, (id) => id >= 0, 'the new tab page', 8000)
  await until(() => look(wcId), isNewTab, 'the new tab page loaded', 8000)
  await ev(({ webContents }, i) => {
    globalThis.__crash16 = globalThis.__crash16 || {}
    const log = (globalThis.__crash16[i] = [])
    webContents.fromId(i).on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && log.push(Date.now()))
  }, wcId)
  return { itemId, wcId }
}
const loads = (wcId) => ev((_e, i) => globalThis.__crash16[i].slice(), wcId)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')

  await part('K1 a new tab page that crashes once comes back by itself', async () => {
    const { wcId } = await newTabInFront()
    await crash(wcId)
    await until(() => look(wcId), isNewTab, 'the page back after a crash', 5000)
  })

  await part('K2 a new tab page that keeps crashing is never left blank, and is reloaded at most once in 10 s', async () => {
    const { wcId } = await newTabInFront()
    const t0 = Date.now()
    const back = []
    for (let i = 0; i < 4; i++) {
      await crash(wcId)
      const at = Date.now()
      // swyr reloads it by itself: at once the first time, then no sooner than 10 s after its last reload
      const u = await until(() => look(wcId), isNewTab, `the page back after crash ${i + 1}`, 12500).catch((e) => String(e.message))
      back.push(Date.now() - at)
      if (!isNewTab(u)) {
        console.log('crash16: K2 back after', back.join(', '), 'ms')
        assert.fail('the new tab page stayed blank: ' + u)
      }
      await sleep(1000)
    }
    const at = await loads(wcId)
    const gaps = at.slice(1).map((x, i) => x - at[i])
    console.log('crash16: K2 back after', back.join(', '), 'ms; reloads at', at.map((x) => x - t0).join(', '), 'ms')
    assert.equal(at.length, 4, 'one reload per crash')
    assert.ok(gaps.every((g) => g >= 9500), 'reloaded twice within 10 s: gaps ' + gaps.join(', '))
  })

  await part('K3 a hidden new tab page that crashed again soon after a reload comes back when shown', async () => {
    const { itemId, wcId } = await newTabInFront()
    await crash(wcId)
    await until(() => look(wcId), isNewTab, 'the page back after a crash', 5000)
    await t.dispatch('tab.new', { url: 'about:blank' })
    await sleep(800)
    await crash(wcId)
    await sleep(800)
    assert.equal(await look(wcId), 'crashed', 'a hidden page is not reloaded while hidden')
    await t.dispatch('tab.activate', { id: itemId })
    const back = await until(() => look(wcId), isNewTab, 'the page back once shown', 12500).catch((e) => String(e.message))
    assert.ok(isNewTab(back), 'the shown page stayed blank: ' + back)
  })
} finally {
  await t.close()
}

if (failures.length) {
  console.log(`crash16: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('crash16: all passed')
process.exit(0)
