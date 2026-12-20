// Quit path and canvas thumbnails (pure parts, no Electron): src/main/util/QuitGuard.ts, src/main/documents/BoardThumb.ts
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { installQuitGuard, QUIT_WATCHDOG_MS, QUIT_GRACE_MS, QUIT_PREPARE_MS } from '../src/main/util/QuitGuard.ts'
import { blankBoardPng, blankBoardDataUrl, BOARD_W, BOARD_H } from '../src/main/documents/BoardThumb.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

function fakeApp() {
  const handlers = {}
  const timers = []
  const calls = { exit: 0, quit: 0 }
  return {
    handlers,
    timers,
    calls,
    app: {
      on: (ev, fn) => (handlers[ev] ??= []).push(fn),
      exit: () => calls.exit++,
      quit: () => calls.quit++
    },
    emit: (ev, e) => (handlers[ev] ?? []).forEach((fn) => fn(e)),
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    fire: (ms) => timers.filter((t) => t.ms === ms).forEach((t) => t.fn())
  }
}

test('quit guard: before-quit arms an exit watchdog and a teardown after the grace period', () => {
  const f = fakeApp()
  let torn = 0
  const g = installQuitGuard(f.app, { teardown: () => (torn++, 0), setTimer: f.setTimer })
  assert.equal(g.quitting, false)
  f.emit('before-quit')
  assert.equal(g.quitting, true)
  assert.deepEqual(f.timers.map((t) => t.ms).sort((a, b) => a - b), [QUIT_GRACE_MS, QUIT_WATCHDOG_MS])
  assert.ok(QUIT_WATCHDOG_MS <= 5000 && QUIT_GRACE_MS < QUIT_WATCHDOG_MS)
  f.fire(QUIT_GRACE_MS)
  assert.equal(torn, 1)
  assert.equal(f.calls.quit, 0, 'no windows were left, so the quit is not restarted')
  f.fire(QUIT_WATCHDOG_MS)
  assert.equal(f.calls.exit, 1)
})

test('quit guard: a window that vetoed its close is destroyed and the quit restarted', () => {
  const f = fakeApp()
  installQuitGuard(f.app, { teardown: () => 2, setTimer: f.setTimer })
  f.emit('before-quit')
  f.fire(QUIT_GRACE_MS)
  assert.equal(f.calls.quit, 1)
})

test('quit guard: a second before-quit does not arm a second watchdog; teardown runs once', () => {
  const f = fakeApp()
  let torn = 0
  installQuitGuard(f.app, { teardown: () => (torn++, 0), setTimer: f.setTimer })
  f.emit('before-quit')
  f.emit('before-quit')
  assert.equal(f.timers.length, 2)
  f.emit('will-quit')
  f.fire(QUIT_GRACE_MS)
  assert.equal(torn, 1)
})

test('quit guard: a throwing teardown still leaves the watchdog in place', () => {
  const f = fakeApp()
  const logs = []
  installQuitGuard(f.app, { teardown: () => { throw new Error('boom') }, setTimer: f.setTimer, log: (m) => logs.push(m) })
  f.emit('will-quit')
  assert.ok(logs.some((m) => /boom/.test(m)))
  f.fire(QUIT_WATCHDOG_MS)
  assert.equal(f.calls.exit, 1)
})

// the last-moment work (session cookies written) runs before any window closes or page is torn down
{
  const f = fakeApp()
  const order = []
  let finish
  let prevented = 0
  installQuitGuard(f.app, { teardown: () => (order.push('teardown'), 0), setTimer: f.setTimer, prepare: () => (order.push('prepare'), new Promise((r) => (finish = r))) })
  f.emit('before-quit', { preventDefault: () => prevented++ })
  assert.equal(prevented, 1, 'the first quit request waits for the work')
  assert.deepEqual(f.timers.map((t) => t.ms).sort((a, b) => a - b), [QUIT_PREPARE_MS, QUIT_WATCHDOG_MS], 'no grace period (and no teardown) while it runs')
  assert.ok(QUIT_PREPARE_MS + QUIT_GRACE_MS < QUIT_WATCHDOG_MS)
  finish()
  await new Promise((r) => setImmediate(r))
  assert.equal(f.calls.quit, 1, 'the quit is made again once the work is done')
  f.emit('before-quit', { preventDefault: () => prevented++ })
  assert.equal(prevented, 1, 'the second request goes through')
  f.fire(QUIT_PREPARE_MS)
  assert.equal(f.calls.quit, 1, 'the time limit does not quit a second time')
  f.fire(QUIT_GRACE_MS)
  assert.deepEqual(order, ['prepare', 'teardown'])
  n++
  console.log('ok quit guard: the work before quitting finishes before the teardown, then the quit goes on')
}
{
  const f = fakeApp()
  installQuitGuard(f.app, { teardown: () => 0, setTimer: f.setTimer, prepare: () => new Promise(() => {}) })
  f.emit('before-quit', { preventDefault: () => {} })
  f.fire(QUIT_PREPARE_MS)
  assert.equal(f.calls.quit, 1, 'work that never ends holds the quit up only until its time limit')
  n++
  console.log('ok quit guard: work that hangs is cut off at its time limit')
}
for (const refusing of [true, false]) {
  // a window still open right after the quit closed the windows refused its close: torn down at once, quit made again
  const f = fakeApp()
  const order = []
  installQuitGuard(f.app, { teardown: () => (order.push('teardown'), refusing ? 1 : 0), setTimer: f.setTimer, prepare: () => Promise.resolve(), refused: () => refusing })
  f.emit('before-quit', { preventDefault: () => {} })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, refusing ? ['teardown'] : [], refusing ? 'torn down without waiting out the grace period' : 'nothing refused: the grace period stands')
  assert.equal(f.calls.quit, refusing ? 2 : 1, 'the quit is made again after the teardown')
  f.fire(QUIT_GRACE_MS)
  assert.deepEqual(order, ['teardown'], 'the teardown runs once')
  n++
  console.log(`ok quit guard: a refused close ${refusing ? 'tears everything down at once' : 'is not assumed when nothing refused'}`)
}

test('board thumbnail: a valid RGB PNG of the board size, big enough to be real image data', () => {
  const png = blankBoardPng()
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(png.toString('ascii', 12, 16), 'IHDR')
  assert.equal(png.readUInt32BE(16), BOARD_W)
  assert.equal(png.readUInt32BE(20), BOARD_H)
  const idatLen = png.readUInt32BE(33)
  assert.equal(png.toString('ascii', 37, 41), 'IDAT')
  const raw = zlib.inflateSync(png.subarray(41, 41 + idatLen))
  assert.equal(raw.length, (BOARD_W * 3 + 1) * BOARD_H)
  const url = blankBoardDataUrl()
  assert.match(url, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/)
  assert.ok(url.length > 200 && url.length < 1_500_000)
  assert.equal(blankBoardDataUrl(), url)
})

console.log(`quit-unit: ${n} checks passed`)
