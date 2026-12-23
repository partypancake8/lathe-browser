// Camera and microphone questions of frames the page keeps them from. One hidden launch, pages on 127.0.0.1 and
// localhost (two sites), fake camera and microphone.
//   K1 a frame its allow attribute keeps the camera or the microphone from is refused without a question: one of another
//      site, one of the page's own site, and one beside a frame of its site that is handed the camera
//   K2 a frame that is handed what it asks for, or a part of it, puts the question up, and a yes gives it
//   K3 a frame that says it may not have the camera is refused; one that does not answer in time puts the question up
//   K4 a question held back while the frame is looked at does not come up on the page the tab went to meanwhile
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm95-e2e', 4)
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

let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const B = (p) => `http://localhost:${port}${p}`
const ASK = `<script>
window.r = 'none'
window.get = (what) => { r = 'pending'; navigator.mediaDevices.getUserMedia(what).then((s) => { r = 'ok ' + s.getTracks().map((t) => t.kind).sort(); s.getTracks().forEach((t) => t.stop()) }, (e) => { r = e.name }) }
</script>`
const frame = (src, allow = '') => `<iframe src="${src}" allow="${allow}"></iframe>`
const stuck = `<script>Object.defineProperty(document, 'featurePolicy', { value: { allowsFeature: () => { const end = Date.now() + 2500; while (Date.now() < end); return false } } })</script>`
const pages = {
  '/top': () => frame(B('/plain')) + frame('/own', "camera 'none'; microphone 'none'") + frame(B('/handed'), 'camera') + frame(B('/liar'), 'camera'),
  '/plain': () => '',
  '/own': () => '',
  '/handed': () => '',
  '/liar': () => `<script>Object.defineProperty(document, 'featurePolicy', { value: { allowsFeature: () => false } })</script>`,
  '/stucktop': () => frame(B('/stuck'), 'camera'),
  '/stuck': () => stuck,
  '/after': () => ''
}
const server = http.createServer((req, res) => {
  const body = pages[new URL(req.url, 'http://x').pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(body ? `<!doctype html><title>page</title><body>${ASK}${body()}` : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
/** run in the page (no path) or in its frame at this path */
const js = (path, code, page = A('/top')) =>
  t.app.evaluate(({ webContents }, [top, p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === top)
    const f = p ? wc?.mainFrame.framesInSubtree.find((x) => x.url.endsWith(p)) : wc?.mainFrame
    return f ? f.executeJavaScript(c, true) : '__gone__'
  }, [page, path, code])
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
const promptOf = (s) => (s.windows[0]?.overlay?.kind === 'permission' ? s.windows[0].overlay : null)
/** ask in this frame: the question that comes up, or null once the frame has its answer without one */
async function asks(path, what, page) {
  await js(path, `get(${JSON.stringify(what)}); 1`, page)
  let p = null
  await until(async () => (p = promptOf(await t.state())) || (await js(path, 'r', page)) !== 'pending', Boolean, 'a question or an answer')
  return p
}
const yes = async (p) => {
  assert.equal(await t.dispatch('permission.respond', { allow: true, remember: false, promptId: p.promptId }).then(() => true), true)
}
const answer = (path, page) => until(() => js(path, 'r', page), (x) => x !== 'pending', 'an answer')
const VIDEO = { video: true }
const AUDIO = { audio: true }

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await t.dispatch('tab.new', { url: A('/top') })
  for (const p of ['/plain', '/own', '/handed', '/liar']) await until(() => js(p, 'document.readyState + typeof get'), (x) => x === 'completefunction', 'loaded ' + p)

  await check('K1 a frame kept from the camera or the microphone puts no question up', async () => {
    for (const [p, what] of [['/plain', VIDEO], ['/plain', AUDIO], ['/plain', { ...VIDEO, ...AUDIO }], ['/own', VIDEO], ['/own', AUDIO], ['/handed', AUDIO]]) {
      const q = await asks(p, what)
      if (q) await t.dispatch('overlay.close', {})
      assert.equal(q, null, `${p} ${JSON.stringify(what)}`)
      assert.equal(await js(p, 'r'), 'NotAllowedError', p)
    }
  })

  await check('K2 a frame that is handed what it asks for, or a part of it, puts the question up', async () => {
    for (const [p, what, perms] of [['/handed', VIDEO, ['camera']], ['/handed', { ...VIDEO, ...AUDIO }, ['camera', 'microphone']], ['', VIDEO, ['camera']]]) {
      const q = await asks(p, what)
      assert.deepEqual(q?.permissions, perms, p)
      await yes(q)
      assert.equal(await answer(p), 'ok video', p)
    }
  })

  await check('K3 a false no is refused; a frame that does not answer puts the question up', async () => {
    assert.equal(await asks('/liar', VIDEO), null)
    assert.equal(await js('/liar', 'r'), 'NotAllowedError')
    await t.dispatch('tab.new', { url: A('/stucktop') })
    await until(() => js('/stuck', 'document.readyState', A('/stucktop')), (x) => x === 'complete', 'loaded')
    await js('/stuck', `get(${JSON.stringify(VIDEO)}); 1`, A('/stucktop'))
    assert.equal(promptOf(await t.waitFor(promptOf, 'a question', 5000)).permission, 'camera')
    await t.dispatch('overlay.close', {})
    assert.equal(await answer('/stuck', A('/stucktop')), 'NotAllowedError')
  })

  await check('K4 the question does not come up on the page the tab went to meanwhile', async () => {
    await js('/stuck', `get(${JSON.stringify(VIDEO)}); 1`, A('/stucktop'))
    await js('', `location.href = '/after'; 1`, A('/stucktop'))
    await until(() => js('', 'document.readyState', A('/after')), (x) => x === 'complete', 'the next page')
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
console.log('perm95-e2e: all passed')
