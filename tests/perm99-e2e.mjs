// Camera and microphone questions of pages whose own Permissions-Policy header keeps them from the page. One hidden
// launch, pages on 127.0.0.1 and localhost (two sites), fake camera and microphone.
//   L1 a page kept from what it asks for is refused without a question
//   L2 a page with no such header, or one that keeps only a part of what is asked for from it, puts the question up, and
//      a yes gives it what the engine lets it have
//   L3 a page that does not answer in time puts the question up
//   L4 a question held back while the page is looked at does not come up on the page the tab went to meanwhile
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm99-e2e', 4)
process.env.SWYR_WARM_TABS ??= '4'
process.env.SWYR_FAKE_MEDIA = '1'

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

const ASK = `<script>
window.r = 'none'
window.get = (what) => { r = 'pending'; navigator.mediaDevices.getUserMedia(what).then((s) => { r = 'ok ' + s.getTracks().map((t) => t.kind).sort(); s.getTracks().forEach((t) => t.stop()) }, (e) => { r = e.name }) }
</script>`
const stuck = `<script>Object.defineProperty(document, 'featurePolicy', { value: { allowsFeature: () => { const end = Date.now() + 2500; while (Date.now() < end); return false } } })</script>`
/** path: the page's Permissions-Policy header, and what else is in it */
const pages = {
  '/kept': ['camera=(), microphone=()', ''],
  '/nocamera': ['camera=()', ''],
  '/plain': [null, ''],
  '/stuck': [null, stuck],
  '/after': [null, '']
}
const server = http.createServer((req, res) => {
  const page = pages[new URL(req.url, 'http://x').pathname]
  res.writeHead(page ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store', ...(page?.[0] ? { 'permissions-policy': page[0] } : {}) })
  res.end(page ? `<!doctype html><title>page</title><body>${ASK}${page[1]}` : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p, host = '127.0.0.1') => `http://${host}:${server.address().port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const js = (path, code, url = at(path)) =>
  t.app.evaluate(({ webContents }, [url, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
    return wc ? wc.mainFrame.executeJavaScript(c, true) : '__gone__'
  }, [url, code])
async function until(get, ok, label, ms = 8000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch((e) => String(e))
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
let tabs = 0
/** the page in a new tab; its path with a query of its own, which tells it from other tabs of the same page */
const open = async (page) => {
  const path = `${page}?${++tabs}`
  await t.dispatch('tab.new', { url: at(path) })
  await until(() => js(path, 'document.readyState + typeof get'), (x) => x === 'completefunction', 'loaded ' + path)
  return path
}
const promptOf = (s) => (s.windows[0]?.overlay?.kind === 'permission' ? s.windows[0].overlay : null)
/** ask in this page: the question that comes up, or null once the page has its answer without one */
async function asks(path, what) {
  await js(path, `get(${JSON.stringify(what)}); 1`)
  let p = null
  await until(async () => (p = promptOf(await t.state())) || (await js(path, 'r')) !== 'pending', Boolean, 'a question or an answer')
  return p
}
const answer = (path) => until(() => js(path, 'r'), (x) => x !== 'pending', 'an answer')
const VIDEO = { video: true }
const AUDIO = { audio: true }
const BOTH = { ...VIDEO, ...AUDIO }

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  await check('L1 a page kept from what it asks for puts no question up', async () => {
    for (const [page, whats] of [['/kept', [VIDEO, AUDIO, BOTH]], ['/nocamera', [VIDEO]]]) {
      const p = await open(page)
      for (const what of whats) {
        const q = await asks(p, what)
        if (q) await t.dispatch('overlay.close', {})
        assert.equal(q, null, `${p} ${JSON.stringify(what)}`)
        assert.equal(await js(p, 'r'), 'NotAllowedError', p)
      }
    }
  })

  await check('L2 a page that may have what it asks for, or a part of it, puts the question up', async () => {
    for (const [page, what, perms, got] of [
      ['/nocamera', AUDIO, ['microphone'], 'ok audio'],
      ['/nocamera', BOTH, ['camera', 'microphone'], 'ok audio'],
      ['/plain', VIDEO, ['camera'], 'ok video'],
      ['/plain', BOTH, ['camera', 'microphone'], 'ok audio,video']
    ]) {
      const p = await open(page)
      const q = await asks(p, what)
      assert.deepEqual(q?.permissions, perms, p)
      await t.dispatch('permission.respond', { allow: true, remember: false, promptId: q.promptId })
      assert.equal(await answer(p), got, p)
    }
  })

  await check('L3 a page that does not answer in time puts the question up', async () => {
    const p = await open('/stuck')
    await js(p, `get(${JSON.stringify(VIDEO)}); 1`)
    assert.equal(promptOf(await t.waitFor(promptOf, 'a question', 5000)).permission, 'camera')
    await t.dispatch('overlay.close', {})
    assert.equal(await answer(p), 'NotAllowedError')
  })

  await check('L4 the question does not come up on the page the tab went to meanwhile', async () => {
    const p = await open('/stuck')
    const next = at('/after', 'localhost')
    await js(p, `get(${JSON.stringify(VIDEO)}); location.href = ${JSON.stringify(next)}; 1`)
    await until(() => js('', 'document.readyState', next), (x) => x === 'complete', 'the next page')
    for (const end = Date.now() + 2000; Date.now() < end; await sleep(100)) assert.equal(promptOf(await t.state()), null)
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm99-e2e: all passed')
