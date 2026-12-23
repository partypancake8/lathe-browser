// A page load that fails while its tab is closed, headless, with the ext-hello fixture and local addresses (bug 2540).
// The crash of that row was seen once; R1 passing does not show that it is gone.
//   R1 40 starts, each on a fresh profile: the extension loads, a tab opens on an address that fails and is closed, and
//      the app is still there and quits cleanly
//   C1 the hidden view of an extension's service worker closes on a later turn than its client's detach callback
//   L1 a test run prints the start and the failure of a page load, without the query string
//   L2 the lines end at a limit
// SWYR_CRASH104_ROUNDS sets another number of starts for R1.
import assert from 'node:assert/strict'
import net from 'node:net'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('crash104-e2e', 18)

const ROUNDS = Number(process.env.SWYR_CRASH104_ROUNDS ?? 40)
const LOG = process.env.SWYR_TEST_LOG === '1'
const HELLO = path.join(repo, 'tests/fixtures/ext-hello')
const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

// a server that drops every connection, and a port nothing listens on
const dropping = net.createServer((s) => s.destroy())
await new Promise((r) => dropping.listen(0, '127.0.0.1', r))
const spare = net.createServer()
await new Promise((r) => spare.listen(0, '127.0.0.1', r))
const closedPort = spare.address().port
await new Promise((r) => spare.close(r))
const dropped = `http://127.0.0.1:${dropping.address().port}/dropped`
const refused = `http://127.0.0.1:${closedPort}/refused`

const manifestOf = (id) => `chrome-extension://${id}/manifest.json`
/** how many live pages show this address */
const pagesAt = (t, url) => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).length, url)
const until = async (fn, label, ms = 10000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(50)
  }
  throw new Error('timeout waiting for ' + label)
}

await check(`R1 the app survives ${ROUNDS} starts with a tab closed as its load fails`, async () => {
  const failed = []
  for (let i = 0; i < ROUNDS; i++) {
    const t = await launch({ log: LOG })
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      // every other round opens the tab while the extension is still loading; some close it a few ms later
      const r = await t.app.evaluate(
        async (_e, { dir, url, early, pause }) => {
          const run = globalThis.__swyr.dispatch
          const loading = run('extensions.loadUnpacked', { path: dir })
          if (!early) await loading
          const id = await run('tab.new', { url })
          if (pause) await new Promise((done) => setTimeout(done, pause))
          await run('tab.close', { id })
          return { id, ext: await loading }
        },
        { dir: HELLO, url: i % 4 < 2 ? refused : dropped, early: i % 2 === 1, pause: [0, 0, 2, 0, 10][i % 5] }
      )
      assert.match(r.ext?.id ?? '', /^[a-p]{32}$/, 'the extension loaded')
      await until(async () => (await pagesAt(t, manifestOf(r.ext.id))) === 1, 'the hidden view')
      await sleep(200)
      assert.ok(!(await t.state()).items.some((x) => x.id === r.id), 'the tab closed')
      await t.close()
    } catch (err) {
      failed.push(`round ${i + 1}: ${err.message.split('\n')[0]}`)
      await t.close().catch(() => undefined)
    }
  }
  console.log(`rounds: ${ROUNDS}, failed: ${failed.length}`)
  assert.equal(failed.length, 0, failed.join('; '))
})

const t = await launch({ log: LOG })
let out = ''
t.app.process().stdout?.on('data', (d) => (out += d))
const loads = () => out.split('\n').filter((l) => l.startsWith('[swyr test] load '))
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const ext = await t.dispatch('extensions.loadUnpacked', { path: HELLO })
  const manifest = manifestOf(ext.id)
  await until(async () => (await pagesAt(t, manifest)) === 1, 'the hidden view')

  await check('C1 the hidden view closes on a later turn than the detach callback, and is gone', async () => {
    const r = await t.app.evaluate(async ({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      const seen = { attached: wc.debugger.isAttached(), inside: 0, later: 0 }
      // on a turn of its own: code sent into the app can run in the middle of an engine call swyr is making, and a client
      // that lets go inside its own command ends the app
      await new Promise((done) => setTimeout(done, 0))
      let inside = true
      const close = wc.close
      wc.close = function (...a) {
        seen[inside ? 'inside' : 'later']++
        return close.apply(this, a)
      }
      const gone = new Promise((done) => wc.once('destroyed', () => done(true)))
      wc.debugger.detach()
      inside = false
      seen.gone = await Promise.race([gone, new Promise((done) => setTimeout(() => done(false), 5000))])
      return seen
    }, manifest)
    assert.deepEqual(r, { attached: true, inside: 0, later: 1, gone: true })
    assert.equal(await pagesAt(t, manifest), 0)
  })

  await check('L1 the start and the failure of a load are printed without the query string', async () => {
    const id = await t.dispatch('tab.new', { url: `${refused}?private=words#part` })
    const failure = () => loads().find((l) => l.startsWith('[swyr test] load failed ') && l.includes(refused))
    await until(failure, 'the failure line').catch((err) => assert.fail(`${err.message}; lines: ${loads().join(' | ')}`))
    const m = /^\[swyr test\] load failed contents (\d+) tab main frame (\S+) code (-?\d+)$/.exec(failure())
    assert.ok(m, failure())
    assert.deepEqual([m[2], m[3]], [refused, '-102'])
    assert.ok(loads().includes(`[swyr test] load start contents ${m[1]} tab main frame ${refused}`), 'the start line: ' + loads().join(' | '))
    assert.ok(loads().some((l) => /load start contents \d+ hidden extension view main frame /.test(l) && l.endsWith(` ${manifest}`)), 'the hidden view: ' + loads().join(' | '))
    assert.doesNotMatch(loads().join('\n'), /private=words|#part/)
    await t.dispatch('tab.close', { id })
  })

  await check('L2 the lines end at a limit', async () => {
    await t.app.evaluate(({ BrowserWindow }) => {
      const w = new BrowserWindow({ show: false })
      for (let i = 0; i < 6000; i++) w.webContents.emit('did-fail-provisional-load', {}, -3, '', 'http://127.0.0.1/' + 'x'.repeat(5000), true, 0, 0)
      w.destroy()
    })
    await until(() => loads().some((l) => l.endsWith('no more lines')), 'the last line')
    await sleep(300)
    // the lines printed before this test began to listen are not counted
    assert.ok(loads().length > 4000 && loads().length <= 5001, `${loads().length} lines`)
    assert.equal(loads().findIndex((l) => l.endsWith('no more lines')), loads().length - 1, 'nothing after the last line')
    assert.ok(loads().every((l) => l.length < 400), 'every line is short')
  })
} finally {
  await t.close().catch((err) => failures.push(err.message))
  dropping.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('crash104-e2e: all passed')
