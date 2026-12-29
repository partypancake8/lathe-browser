// Automatic archiving, and automatic picture-in-picture (BUGS rows 2867 and 2870). Headless against a local server;
// picture-in-picture is a stand-in in the page, so no floating window opens. Time is moved by the app's own clock.
// A1: a tab in front for 13 hours and then left is kept, still 11 hours later, and archived 13 hours after it was left.
// A2: with two windows, a tab left in one is kept, what the other shows and has in front stays, and a tab nobody opened is archived.
// A3: a split counts from when it was left, and a pane taken out of the split in front from when it was taken out.
// A4: the tab a window showed as it closed, the last regular one, counts from then.
// A5: a tab in front as swyr quits is written with the time of the quit, comes back in front, and counts from when it is left.
// A6: a private window's tab counts from when it was left, and nothing on disk names it.
// A7: a tab left by another window, or shown in one that closed, keeps its place among the recent tabs.
// A8: a tab left while the clock was ahead counts from the next look, once the clock is right again.
// D1: a tab left and shown again at once does not go to picture-in-picture; one that stays away does, until it is back.
// D2: a tab shown again while its video enters picture-in-picture leaves it.
// D3: a video muted by its page, or with a volume of 0, does not go by itself; a muted one does when asked for (D1 has a
//     muted one beside the one that goes).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const failed = []
async function part(name, fn) {
  console.log('--', name)
  try {
    await fn()
    console.log('   ok')
  } catch (e) {
    failed.push(name)
    console.log('   FAILED', String(e?.message ?? e).slice(0, 700))
  }
}
async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}

/** drawn from a canvas; what it asks for is noted: __asked holds the ids of the videos that asked, __in the one in it */
const video = (loud, slow, volume = 1) => `<!doctype html><title>Video</title><canvas id="c" width="64" height="64"></canvas>
  <video id="quiet" muted playsinline width="64" height="64"></video>${loud ? '<video id="loud" playsinline width="64" height="64"></video>' : ''}<script>
  const x = document.getElementById('c').getContext('2d'); let n = 0
  setInterval(() => { x.fillStyle = n++ % 2 ? 'red' : 'blue'; x.fillRect(0, 0, 64, 64) }, 50)
  window.__asked = []; window.__in = null
  Object.defineProperty(document, 'pictureInPictureElement', { get: () => window.__in })
  document.exitPictureInPicture = async () => { window.__in = null }
  HTMLVideoElement.prototype.requestPictureInPicture = async function () { __asked.push(this.id); await new Promise((r) => setTimeout(r, ${slow})); window.__in = this; return {} }
  for (const v of document.querySelectorAll('video')) { v.srcObject = document.getElementById('c').captureStream(20); v.volume = ${volume}; v.play() }
</script>`
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const send = (body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  if (url.startsWith('/loud')) return send(video(true, 0))
  if (url.startsWith('/slow')) return send(video(true, 700))
  if (url.startsWith('/quiet')) return send(video(false, 0))
  if (url.startsWith('/zero')) return send(video(true, 0, 0))
  const name = url.slice(1)
  send(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const HOUR = 3600_000
const clockDir = tmpDir('swyr-media178-clock-')
/** launched with it, the app's clock is that many hours ahead from the start */
const ahead = (hours) => {
  const file = path.join(clockDir, `ahead${hours}.cjs`)
  fs.writeFileSync(file, `const real = Date.now.bind(Date)\nglobalThis.__realNow = real\nDate.now = () => real() + ${hours * HOUR}\n`)
  return file
}

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    in: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (id) => (await t.state()).windows.find((w) => w.id === id),
    first: async () => (await t.waitFor((s) => s.windows?.length, 'a window')).windows[0].id,
    /** a new tab of a window with the page there, loaded; a: more of the command's payload */
    async open(w, p, a = {}) {
      const id = await h.in(w, 'tab.new', { url: A(p), ...a })
      await until(() => h.wc(p), 'the page ' + p)
      return id
    },
    /** the page at an address, once it has loaded */
    wc: (p) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading())?.id, A(p)),
    async js(p, code) {
      const id = await until(() => h.wc(p), 'the page ' + p)
      return ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c), [id, code])
    },
    /** the app's clock, so many hours ahead of the time it is */
    clock: (hours) =>
      ev((_e, ms) => {
        globalThis.__realNow ??= Date.now.bind(Date)
        Date.now = () => globalThis.__realNow() + ms
      }, hours * HOUR),
    archiveRun: (w) => h.in(w, 'archive.runAuto'),
    /** which of these tabs are still tabs */
    async kept(...ids) {
      const { items } = await t.state()
      return ids.map((id) => items.some((i) => i.id === id))
    }
  }
  return h
}
/** one launch with a window and its helpers, closed whatever happens */
async function run(fn, opts = {}) {
  const t = await launch(opts)
  try {
    const h = bind(t)
    await fn(t, h, await h.first())
  } finally {
    await t.close()
  }
}

await part('A1 a tab in front for 13 hours counts from when it was left', () =>
  run(async (t, h, W) => {
    const read = await h.open(W, '/read')
    const other = await h.open(W, '/other', { background: true })
    await h.clock(13)
    await h.in(W, 'tab.activate', { id: other })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [true, true], 'right after it was left')
    await h.clock(24)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [true, true], '11 hours later')
    await h.clock(26.5)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [false, true], '13 and a half hours later')
    assert.equal((await t.state()).archive.find((a) => a.item.id === read)?.reason, 'auto')
  })
)

await part('A2 with two windows a tab left in one is kept, and the other window stays as it is', () =>
  run(async (t, h, W) => {
    const left = await h.open(W, '/left')
    const idle = await h.open(W, '/idle', { background: true })
    const next = await h.open(W, '/next', { background: true })
    await h.in(W, 'window.new')
    const X = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
    const shown = await h.open(X, '/shown')
    // (not what it has loaded: a tab out of sight for that long is unloaded)
    const other = async () => {
      const w = await h.win(X)
      return [w.activeItemId, w.overlay?.kind ?? null, w.loaded.includes(shown), await h.js('/shown', 'document.visibilityState')]
    }
    const before = await other()
    await h.clock(13)
    await h.in(W, 'tab.activate', { id: next })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(left, next, shown, idle), [true, true, true, false])
    assert.deepEqual(await other(), before, 'the other window')
  })
)

await part('A3 a split counts from when it was left, and a pane taken out of the one in front from then', () =>
  run(async (t, h, W) => {
    const one = await h.open(W, '/one')
    const split = await h.in(W, 'split.add', { url: A('/two') })
    await until(() => h.wc('/two'), 'the second pane')
    await h.in(W, 'split.add', { url: A('/three') })
    await until(() => h.wc('/three'), 'the third pane')
    const other = await h.open(W, '/other', { background: true })
    await h.clock(13)
    // the first pane, which has not had the focus since the others came
    assert.equal(await h.in(W, 'split.remove', { itemId: one, keep: true }), true)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(one, split, other), [true, true, false], 'the pane taken out')
    await h.clock(26)
    await h.in(W, 'tab.activate', { id: one })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(one, split), [true, true], 'the split left')
    const { items } = await t.state()
    assert.equal(items.filter((i) => i.parentId === split).length, 2, 'its panes')
  })
)

await part('A4 the tab the last regular window showed as it closed counts from then', () =>
  run(async (t, h, W) => {
    const shown = await h.open(W, '/shown')
    const idle = await h.open(W, '/idle', { background: true })
    await h.in(W, 'window.newIncognito')
    const P = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    await h.clock(13)
    await h.in(W, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'the window closed')
    await h.archiveRun(P)
    assert.deepEqual(await h.kept(shown, idle), [true, false])
  })
)

await part('A5 a tab in front at the quit is written with that time, and counts from when it is left after the restart', async () => {
  const dir = tmpDir('swyr-media178-quit-')
  let shown, other
  const t = await launch({ userData: dir })
  try {
    const h = bind(t)
    const W = await h.first()
    // (in this order: a window that comes back selects the tab selected or made last, before the one it showed)
    other = await h.open(W, '/other', { background: true })
    shown = await h.open(W, '/shown')
    await h.clock(13)
  } finally {
    await t.close({ keepProfile: true })
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).items.find((i) => i.id === shown)
  const ahead13 = Math.max(saved.lastFrontAt ?? 0, saved.lastActiveAt) - Date.now()
  assert.ok(ahead13 > 12 * HOUR, `written ${Math.round(ahead13 / HOUR)} hours ahead, not 13`)
  await run(
    async (_t, h, W) => {
      assert.equal((await h.win(W)).activeItemId, shown, 'the tab is not in front again')
      await h.clock(53)
      // (the other one goes at the start)
      await until(async () => !(await h.kept(other))[0], 'the other tab archived')
      assert.deepEqual(await h.kept(shown), [true])
      await h.open(W, '/next')
      await h.archiveRun(W)
      assert.deepEqual(await h.kept(shown), [true], 'left after the restart')
    },
    { userData: dir, require: [ahead(40)] }
  )
})

await part("A6 a private window's tab counts from when it was left, and is written nowhere", () =>
  run(async (t, h, W) => {
    await h.in(W, 'window.newIncognito')
    const P = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    const secret = await h.open(P, '/hushhush')
    await h.clock(13)
    await h.open(P, '/hushnext')
    await h.archiveRun(P)
    assert.deepEqual(await h.kept(secret), [true])
    await sleep(2500)
    for (const f of fs.readdirSync(t.userData).filter((x) => x.startsWith('state'))) {
      const file = path.join(t.userData, f)
      if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes('hush'), `${f} names the private tab`)
    }
  })
)

await part('A7 a tab another window leaves keeps its place among the recent tabs', () =>
  run(async (t, h, W) => {
    const P = await h.open(W, '/pinned')
    await h.in(W, 'tab.move', { itemId: P, section: 'pinned' })
    const U = await h.open(W, '/under')
    const T = await h.open(W, '/top')
    await h.in(W, 'window.new')
    const X = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
    const chosen = async () => (await t.state()).items.filter((i) => [P, U, T].includes(i.id)).sort((a, b) => b.lastActiveAt - a.lastActiveAt).map((i) => i.id)
    /** P in front in X, then U and T selected in W; leave: how X stops showing P; then Ctrl+Tab in W */
    const round = async (leave, why) => {
      for (const [w, id] of [[X, P], [W, U], [W, T]]) {
        await h.in(w, 'tab.activate', { id })
        await sleep(30)
      }
      assert.equal((await h.win(X)).activeItemId, P)
      await leave()
      assert.deepEqual(await chosen(), [T, U, P], `${why}: the recent tabs`)
      // (a Ctrl+Tab soon after the last one goes on with its list)
      await sleep(1700)
      await h.in(W, 'tab.cycleRecent')
      assert.equal((await h.win(W)).activeItemId, U, `${why}: Ctrl+Tab`)
    }
    await round(() => h.open(X, '/else'), 'left')
    await round(async () => {
      await h.in(X, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'the window closed')
    }, 'closed')
  })
)

await part('A8 a tab left while the clock was ahead counts from the next look at the right time', () =>
  run(async (_t, h, W) => {
    const read = await h.open(W, '/read')
    const mid = await h.open(W, '/mid', { background: true })
    const other = await h.open(W, '/other', { background: true })
    await h.clock(100)
    await h.in(W, 'tab.activate', { id: mid })
    await h.in(W, 'tab.activate', { id: other })
    await h.clock(0)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, mid), [true, true])
    await h.clock(13)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, mid), [false, false])
  })
)

const marks = (h) => h.ev(() => globalThis.__swyrPipMarks())
const pip = (h, p) => h.js(p, `({ asked: __asked, in: __in && __in.id })`)
/** a tab with a video that plays, in front, with picture-in-picture by itself on; other: a tab to go to */
async function videoTab(t, h, W, p) {
  await h.in(W, 'settings.set', { pipAuto: true })
  const other = await h.open(W, '/other')
  const id = await h.open(W, p)
  await until(async () => (await h.win(W)).tabs[id]?.audible, 'the video plays')
  await until(() => h.js(p, `[...document.querySelectorAll('video')].every((v) => !v.paused && v.readyState > 2)`), 'the frames')
  await sleep(300)
  return { id, other }
}
/** to another tab and back in one go: the page's answer to the first cannot come between */
const thereAndBack = (h, W, other, id) =>
  h.ev((_e, [w, o, i]) => Promise.all([globalThis.__swyr.dispatchIn(w, 'tab.activate', { id: o }), globalThis.__swyr.dispatchIn(w, 'tab.activate', { id: i })]), [W, other, id])

await part('D1 a tab left and shown again at once does not go to picture-in-picture', () =>
  run(async (t, h, W) => {
    const { id, other } = await videoTab(t, h, W, '/loud')
    await thereAndBack(h, W, other, id)
    await sleep(1000)
    assert.equal((await h.win(W)).activeItemId, id)
    assert.deepEqual([await pip(h, '/loud'), await marks(h)], [{ asked: [], in: null }, []], 'back at once')
    await h.in(W, 'tab.activate', { id: other })
    await until(async () => (await marks(h)).includes(id), 'the mark')
    assert.deepEqual(await pip(h, '/loud'), { asked: ['loud'], in: 'loud' }, 'away')
    await h.in(W, 'tab.activate', { id })
    await until(async () => (await pip(h, '/loud')).in === null, 'out of it again')
    assert.deepEqual(await marks(h), [])
  })
)

await part('D2 a tab shown again while its video enters picture-in-picture leaves it', () =>
  run(async (t, h, W) => {
    const { id, other } = await videoTab(t, h, W, '/slow')
    await h.in(W, 'tab.activate', { id: other })
    await until(async () => (await pip(h, '/slow')).asked.length, 'the request')
    await h.in(W, 'tab.activate', { id })
    await sleep(1500)
    assert.deepEqual([await pip(h, '/slow'), await marks(h)], [{ asked: ['loud'], in: null }, []])
  })
)

await part('D3 a muted video, or one with a volume of 0, does not go to picture-in-picture by itself', () =>
  run(async (t, h, W) => {
    const zero = await videoTab(t, h, W, '/zero')
    await h.in(W, 'tab.activate', { id: zero.other })
    await sleep(1200)
    assert.deepEqual([await pip(h, '/zero'), await marks(h)], [{ asked: [], in: null }, []], 'volume 0')
    const { id, other } = await videoTab(t, h, W, '/quiet')
    await h.in(W, 'tab.activate', { id: other })
    await sleep(1200)
    assert.deepEqual([await pip(h, '/quiet'), await marks(h)], [{ asked: [], in: null }, []], 'by itself')
    assert.equal(await h.in(W, 'media.pip', { itemId: id }), true, 'asked for')
    assert.deepEqual([await pip(h, '/quiet'), await marks(h)], [{ asked: ['quiet'], in: 'quiet' }, [id]])
  })
)

server.closeAllConnections?.()
server.close()
assert.deepEqual(failed, [], 'failed steps')
console.log('media178-e2e: all passed')
