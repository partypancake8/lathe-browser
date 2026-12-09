// The two-finger swipe state machine (src/shared/swipe.ts) and the page-side edge check, with no app running.
import assert from 'node:assert/strict'
import { SwipeTracker, THRESHOLD_PX, edgesAt, navForSide } from '../src/shared/swipe.ts'

let n = 0
const test = (name, fn) => {
  fn()
  n++
  console.log('ok', name)
}

const FREE = { left: 'free', right: 'free' }
/** a tracker whose history can go both ways (or as given), with the setting on (or as given) */
const tracker = ({ enabled = true, can = { left: true, right: true } } = {}) => new SwipeTracker({ enabled: () => enabled, canGo: (side) => can[side] })
/** feed samples ({ dx, dy }) 8 ms apart from t0, the first marked as a start; returns every output */
function run(tr, samples, { edges = FREE, t0 = 1000, end = true } = {}) {
  const outs = samples.map((s, i) => tr.feed({ dx: s.dx, dy: s.dy ?? 0, t: t0 + i * 8, ...(i === 0 ? { start: edges } : {}), ...(s.prevented ? { prevented: true } : {}) }))
  if (end) outs.push(tr.end())
  return outs
}
const steady = (dx, count, dy = 0) => Array.from({ length: count }, () => ({ dx, dy }))
/** a finger that speeds up, holds, then the momentum macOS sends after it lifts (a smooth decay) */
const flick = (sign, peak = 14, hold = 10) => [
  ...[3, 6, 10].map((v) => ({ dx: sign * v })),
  ...Array.from({ length: hold }, (_, i) => ({ dx: sign * (peak + (i % 2)) })),
  ...Array.from({ length: 20 }, (_, i) => ({ dx: sign * peak * 0.92 ** (i + 1) }))
]
const types = (outs) => outs.map((o) => o.type)
const commits = (outs) => outs.filter((o) => o.type === 'commit')

test('clean back: a steady sideways scroll past the threshold commits once on release', () => {
  const outs = run(tracker(), steady(-12, 14))
  assert.deepEqual(commits(outs), [{ type: 'commit', side: 'left' }])
  assert.equal(outs.at(-1).type, 'commit', 'commits on release, not before')
  assert.ok(outs.some((o) => o.type === 'progress' && o.armed), 'armed past the threshold')
  assert.equal(navForSide('left', true), 'back')
})

test('clean forward: the other way commits forward', () => {
  const outs = run(tracker(), steady(12, 14))
  assert.deepEqual(commits(outs), [{ type: 'commit', side: 'right' }])
  assert.equal(navForSide('right', true), 'forward')
  // natural scrolling off flips which side is Back
  assert.equal(navForSide('right', false), 'back')
})

test('early release: letting go before the threshold cancels', () => {
  const outs = run(tracker(), steady(-12, 5))
  assert.equal(outs.at(-1).type, 'cancel')
  assert.equal(commits(outs).length, 0)
  assert.ok(12 * 5 < THRESHOLD_PX)
})

test('reversal: pulling back from the furthest point cancels, and the rest of the run does nothing', () => {
  const outs = run(tracker(), [...steady(-12, 12), ...steady(12, 4), ...steady(-12, 12)])
  assert.ok(types(outs).includes('cancel'))
  assert.equal(commits(outs).length, 0)
})

test('vertical-dominant: a scroll that starts mostly down never swipes, even when it turns sideways', () => {
  const outs = run(tracker(), [...steady(-3, 3, 12), ...steady(-20, 12)])
  assert.ok(outs.every((o) => o.type === 'none'), types(outs).join())
})

test('momentum tail: a run that starts already decaying (the end of an earlier flick) never swipes', () => {
  const tail = Array.from({ length: 30 }, (_, i) => ({ dx: -30 * 0.93 ** i }))
  const outs = run(tracker(), tail)
  assert.ok(outs.every((o) => o.type === 'none'), types(outs).join())
})

test('momentum after the fingers lift: the decay releases, commits once, and the rest is ignored', () => {
  const outs = run(tracker(), flick(-1), { end: false })
  assert.equal(commits(outs).length, 1)
  const at = outs.findIndex((o) => o.type === 'commit')
  assert.ok(at < outs.length - 1, 'committed at the start of the momentum, before it ran out')
  assert.ok(outs.slice(at + 1).every((o) => o.type === 'none'))
  assert.equal(tracker().end().type, 'none')
})

test('horizontally scrollable element: when the page can still scroll that way it keeps the scroll', () => {
  const outs = run(tracker(), steady(-12, 14), { edges: { left: 'page', right: 'free' } })
  assert.ok(outs.every((o) => o.type === 'none'))
  // at that element's right edge the other way is free
  assert.equal(commits(run(tracker(), steady(12, 14), { edges: { left: 'page', right: 'free' } })).length, 1)
  // overscroll-behavior-x on the way stops it too
  assert.ok(run(tracker(), steady(-12, 14), { edges: { left: 'blocked', right: 'blocked' } }).every((o) => o.type === 'none'))
})

test('nothing to go back to: no swipe and no arrow', () => {
  const outs = run(tracker({ can: { left: false, right: true } }), steady(-12, 14))
  assert.ok(outs.every((o) => o.type === 'none'))
})

test('setting off: Swipe between pages off in System Settings turns it off', () => {
  const outs = run(tracker({ enabled: false }), steady(-12, 14))
  assert.ok(outs.every((o) => o.type === 'none'))
})

test('a page that cancels the wheel event keeps the gesture', () => {
  const samples = steady(-12, 14)
  samples[6].prevented = true
  const outs = run(tracker(), samples)
  assert.ok(types(outs).includes('cancel'))
  assert.equal(commits(outs).length, 0)
})

test('a new run starts clean after a committed one', () => {
  const tr = tracker()
  assert.equal(commits(run(tr, steady(-12, 14))).length, 1)
  assert.equal(commits(run(tr, steady(12, 14), { t0: 5000 })).length, 1)
})

// ----- the edge check on a made-up page
const el = (o) => ({ nodeType: 1, scrollLeft: 0, scrollWidth: 100, clientWidth: 100, style: {}, ...o })
const page = (root, extra = {}) => ({
  document: { scrollingElement: root, documentElement: root, body: extra.body ?? null },
  getComputedStyle: (e) => ({ overflowX: 'visible', overscrollBehaviorX: 'auto', direction: 'ltr', ...e.style })
})

test('edges: a plain page is free both ways; a carousel at its left end keeps only the right', () => {
  const root = el({})
  assert.deepEqual(edgesAt([el({}), root], page(root)), FREE)
  const carousel = el({ scrollWidth: 400, clientWidth: 100, scrollLeft: 0, style: { overflowX: 'auto' } })
  assert.deepEqual(edgesAt([el({}), carousel, root], page(root)), { left: 'free', right: 'page' })
  carousel.scrollLeft = 300
  assert.deepEqual(edgesAt([carousel, root], page(root)), { left: 'page', right: 'free' })
})

test('edges: a right-to-left scroller counts from its right end; the scrolled page itself counts', () => {
  const root = el({})
  const rtl = el({ scrollWidth: 400, clientWidth: 100, scrollLeft: 0, style: { overflowX: 'scroll', direction: 'rtl' } })
  assert.deepEqual(edgesAt([rtl, root], page(root)), { left: 'page', right: 'free' })
  const wide = el({ scrollWidth: 2000, clientWidth: 1000, scrollLeft: 50 })
  assert.deepEqual(edgesAt([wide], page(wide)), { left: 'page', right: 'page' })
})

test('edges: overscroll-behavior-x on the page or on a scroller at its end blocks the swipe', () => {
  const root = el({ style: { overscrollBehaviorX: 'none' } })
  assert.deepEqual(edgesAt([el({}), root], page(root)), { left: 'blocked', right: 'blocked' })
  const body = el({ style: { overscrollBehaviorX: 'contain' } })
  const root2 = el({})
  assert.deepEqual(edgesAt([body, root2], page(root2, { body })), { left: 'blocked', right: 'blocked' })
  const contained = el({ scrollWidth: 400, clientWidth: 100, scrollLeft: 0, style: { overflowX: 'auto', overscrollBehaviorX: 'contain' } })
  assert.deepEqual(edgesAt([contained, root2], page(root2)), { left: 'blocked', right: 'page' })
})

console.log(`swipe-unit: ${n} passed`)
