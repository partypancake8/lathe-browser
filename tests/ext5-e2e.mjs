// Start-up and page errors seen in common extensions, headless, with a made-up fixture extension and a local server:
//   S1 windows.getCurrent and windows.getLastFocused from a service worker that just started answer the window in
//      front (they answered null, so code reading its id or tabs threw) (bug 580)
//   S2 action.setIcon takes paths as Chrome resolves them: a full address of the extension's own files, or a path
//      relative to the calling worker or page (one that climbs above the root stays at the root); a file that is
//      missing, another extension's file or a web address is still refused (bug 581)
//   S3 webNavigation events and getFrame / getAllFrames carry a documentId per document (and the parent frame's as
//      parentDocumentId), the same in every event of that document and new after a navigation (bug 582)
//   S4 a popup's tabs.query({ currentWindow: true, active: true }) and windows.getCurrent answer the window it opened
//      from (bug 583)
//   S5 a message sent to an offscreen document as soon as createDocument resolves is answered
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext5-e2e', 5)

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

const FIX = path.join(repo, 'tests/fixtures/ext5')
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html' })
  if (u.pathname === '/framed') return res.end('<!doctype html><title>framed</title><p>inner</p>')
  if (u.pathname.startsWith('/outer')) return res.end(`<!doctype html><title>outer</title><p>outer</p><iframe src="/framed"></iframe>`)
  res.end(`<!doctype html><title>page ${u.pathname}</title><p>page ${u.pathname}</p>`)
})
const web = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)))

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inWc = (id, js) => ev(({ webContents }, [i, j]) => webContents.fromId(i)?.executeJavaScript(j, true), [id, js])
const wcByUrl = (url) =>
  ev(({ webContents }, u) => {
    const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u && w.getType() !== 'remote')
    return all.length ? all[all.length - 1].id : -1
  }, url)
const waitWc = async (url, ms = 15000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const id = await wcByUrl(url)
    if (id >= 0 && (await inWc(id, 'document.readyState').catch(() => '')) === 'complete') return id
    await sleep(200)
  }
  throw new Error('page did not load: ' + url)
}
const openTab = async (url) => {
  const itemId = await t.dispatch('tab.new', { url })
  return { itemId, wcId: await waitWc(url) }
}
/** a hidden window showing an extension page (as an open extension page would): its webContents id */
const hiddenPage = (part, id, file) =>
  ev(
    async ({ session, BrowserWindow }, [p, i, f]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/${f}`)
      return w.webContents.id
    },
    [part, id, file]
  )
const DOC_ID = /^[0-9A-F]{32}$/

const s0 = await t.waitFor((s) => s.windows?.length === 1, 'first window')
const profA = s0.profiles.find((p) => !p.incognito)
const part = profA.partition || `persist:profile-${profA.id}`
const W1 = s0.windows[0].id
try {
  const id = (await t.dispatch('extensions.loadUnpacked', { path: path.join(FIX, 'start') }))?.id
  assert.match(String(id), /^[a-p]{32}$/, 'loaded')
  const origin = `chrome-extension://${id}/`
  const drv = await hiddenPage(part, id, 'page.html')
  const send = (msg) => inWc(drv, `send(${JSON.stringify(msg)})`)

  // ===== S1 the window in front, asked by a worker that just started
  const start = await send({ type: 'start' })
  console.log('S1 at start', JSON.stringify(start))
  await check('S1 windows.getCurrent from a worker at start answers the window in front', async () => {
    assert.equal(start?.value?.current?.value?.id, W1, JSON.stringify(start))
  })
  await check('S1 windows.getLastFocused({ populate }) from a worker at start answers the window with its tabs', async () => {
    const last = start?.value?.last?.value
    assert.equal(last?.id, W1, JSON.stringify(start))
    assert.equal(typeof last?.tabs, 'number', JSON.stringify(start))
  })

  // ===== S2 setIcon paths
  const icons = (await send({ type: 'icons' }))?.value ?? {}
  console.log('S2 icons', JSON.stringify(icons))
  await check('S2 setIcon takes a full address, a path relative to the worker, one from the root and a dictionary of them', async () => {
    for (const k of ['fullUrl', 'relativeToWorker', 'clampedAtRoot', 'fromRoot', 'sizes']) assert.ok(icons[k] && !('error' in icons[k]), `${k}: ${JSON.stringify(icons[k])}`)
  })
  await check('S2 setIcon still refuses a missing file, another extension file and a web address', async () => {
    for (const k of ['missing', 'otherExtension', 'webAddress']) assert.ok(typeof icons[k]?.error === 'string', `${k}: ${JSON.stringify(icons[k])}`)
  })
  await check('S2 setIcon from a page resolves the path against the page', async () => {
    assert.equal(await inWc(drv, 'pageIcon()'), 'ok')
  })

  // ===== S3 document ids
  const outer = await openTab(`${web}/outer/1`)
  await sleep(1200)
  const events = (await send({ type: 'nav', tabId: outer.wcId }))?.value ?? []
  const frames = (await send({ type: 'frames', tabId: outer.wcId }))?.value ?? []
  console.log('S3 events', JSON.stringify(events.map((e) => [e.type, e.frameId, e.documentId, e.parentDocumentId])), 'frames', JSON.stringify(frames))
  const mainDoc = events.find((e) => e.type === 'committed' && e.frameId === 0)?.documentId
  await check('S3 every committed, DOMContentLoaded and completed event names its document', async () => {
    assert.ok(events.length >= 4, JSON.stringify(events))
    for (const e of events) assert.match(String(e.documentId), DOC_ID, JSON.stringify(e))
  })
  await check('S3 a document keeps one id across its events, and a frame names its parent document', async () => {
    for (const e of events) {
      const committed = events.find((x) => x.type === 'committed' && x.frameId === e.frameId)
      assert.equal(e.documentId, committed?.documentId, JSON.stringify(e))
    }
    const sub = events.find((e) => e.frameId !== 0)
    assert.ok(sub, 'a frame event')
    assert.notEqual(sub.documentId, mainDoc)
    assert.equal(sub.parentDocumentId, mainDoc, JSON.stringify(sub))
  })
  await check('S3 getAllFrames and getFrame answer the same document ids', async () => {
    assert.equal(frames.length, 2, JSON.stringify(frames))
    for (const f of frames) assert.equal(f.documentId, events.find((e) => e.type === 'committed' && e.frameId === f.frameId)?.documentId, JSON.stringify(f))
    assert.equal(frames.find((f) => f.frameId !== 0)?.parentDocumentId, mainDoc)
    const one = (await send({ type: 'frame', tabId: outer.wcId, frameId: 0 }))?.value
    assert.equal(one?.documentId, mainDoc, JSON.stringify(one))
  })
  await check('S3 a navigation makes a new document id', async () => {
    await inWc(outer.wcId, `location.href = ${JSON.stringify(`${web}/outer/2`)}; true`)
    await waitWc(`${web}/outer/2`)
    await sleep(800)
    const after = (await send({ type: 'nav', tabId: outer.wcId }))?.value ?? []
    const next = after.filter((e) => e.type === 'committed' && e.frameId === 0 && e.url.endsWith('/outer/2'))
    assert.equal(next.length, 1, JSON.stringify(after))
    assert.match(String(next[0].documentId), DOC_ID)
    assert.notEqual(next[0].documentId, mainDoc)
  })

  // ===== S4 the popup's window
  await t.dispatch('tab.activate', { id: outer.itemId })
  await sleep(300)
  assert.equal(await t.dispatch('extensions.openPopup', { id }), true, 'popup opened')
  const popupWc = await waitWc(`${origin}popup.html`)
  const pop = await inWc(popupWc, 'window.result')
  console.log('S4 popup', JSON.stringify(pop))
  await check('S4 a popup finds the active tab of the window it opened from', async () => {
    assert.ok(Array.isArray(pop?.tabs), JSON.stringify(pop))
    assert.deepEqual(pop.tabs.map((x) => [x.id, x.windowId]), [[outer.wcId, W1]], JSON.stringify(pop))
  })
  await check('S4 windows.getCurrent in a popup answers the window it opened from', async () => {
    assert.equal(pop?.windowId, W1, JSON.stringify(pop))
  })

  // ===== S5 offscreen document messaged at once
  await check('S5 a message sent as soon as createDocument resolves reaches the offscreen document', async () => {
    const r = await send({ type: 'offscreen' })
    assert.deepEqual(r?.value, { answered: 'hello' }, JSON.stringify(r))
  })

  await check('S1 the worker still finds the window in front later', async () => {
    const now = (await send({ type: 'now' }))?.value
    assert.equal(now?.current?.id, W1, JSON.stringify(now))
    assert.equal(now?.last?.id, W1, JSON.stringify(now))
  })
} catch (err) {
  failures.push(`setup: ${err.message.split('\n')[0]}`)
  console.log('FAIL setup -', err.message.split('\n')[0])
} finally {
  await t.close().catch(() => undefined)
  server.close()
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext5-e2e: all passed')
