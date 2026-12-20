// Behaviour suite follow-up (BUGS row 960), hidden launches on one temporary profile and local pages only.
//   Q1  a quit that asks a page in a background tab whether it may go (its beforeunload handler objects, the person
//       answers Leave) brings that tab to the front for the question; the next launch still opens on the tab the
//       person had in front when they quit, not on the one the question showed
// BEHAVE21_ONLY=Q1 runs only that part; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('behave21', 4)
const only = (process.env.BEHAVE21_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}

const server = http.createServer((req, res) => {
  const url = req.url || '/'
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (url.startsWith('/unsaved')) {
    // a page with unsaved work: its beforeunload handler asks to stay
    return res.end(`<!doctype html><title>Unsaved</title><input id="f" autofocus><script>addEventListener('beforeunload', (e) => { e.preventDefault() })</script>`)
  }
  const name = url.slice(1).replace(/[^a-z0-9]/gi, '') || 'page'
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const win = (s) => s.windows[0]
async function open(t, url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === id)
    return it && it.title && !win(s).tabs[id]?.loading
  }, 'loaded ' + url)
  await t.waitIdle()
  return id
}

await part('Q1', 'a quit whose question shows another tab relaunches on the tab the person had in front', async () => {
  const dir = tmpDir('swyr-behave21-q1-')
  let t = await launch({ userData: dir })
  let front
  let unsaved
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    unsaved = await open(t, A('/unsaved'))
    // the person types in it, so the page may object to going (the engine lets no untouched page do that)
    const typed = await t.app.evaluate((_e, evs) => globalThis.__swyr.sendInput('page', evs), [
      { type: 'keyDown', keyCode: 'A' },
      { type: 'char', keyCode: 'a' },
      { type: 'keyUp', keyCode: 'A' }
    ])
    assert.ok(typed, 'typed into the page')
    await sleep(400)
    front = await open(t, A('/front'))
    await t.dispatch('tab.activate', { id: front })
    await t.waitFor((s) => win(s).activeItemId === front, 'the other tab is in front')
    await sleep(800)
  } finally {
    await t.close({ keepProfile: true })
  }
  t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((s) => s.windows?.length >= 1 && s.items.length > 0, 'relaunched')
    assert.ok(s.items.some((i) => i.id === unsaved), 'the page that asked is still there')
    assert.equal(win(s).activeItemId, front, `the window opens on the tab that was in front (the question's tab is ${unsaved})`)
  } finally {
    await t.close()
  }
})

server.close()
if (failed.length) {
  console.log('behave21: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('behave21: all parts passed')
