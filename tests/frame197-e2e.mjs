// What happens in a frame of a page is not taken for something the page itself did. Hidden launch with a temporary
// profile, extensions made here and a local server, which is two sites: 127.0.0.1 and localhost.
//   A1  a web page framed in an extension's side panel follows a server's redirect, as it loads and when it navigates itself
//   A2  the panel's own page does not leave the extension's address, by a link of its own or by a redirect
// A2 passed before the fix too. FRAME_ONLY=A1 runs that part alone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('frame197', 6)
const only = (process.env.FRAME_ONLY || '').split(',').filter(Boolean)

/** the addresses the server was asked for */
const requested = []
const server = http.createServer((req, res) => {
  requested.push(req.url)
  const u = new URL(req.url, 'http://x')
  const name = u.pathname.slice(1)
  if (name === 'redirect') return res.writeHead(302, { location: u.searchParams.get('to') }).end()
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><h1>page</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`
/** the same server as another site */
const away = (p) => `http://localhost:${server.address().port}/${p}`
const via = (to) => `redirect?to=${encodeURIComponent(to)}`

const extensions = tmpDir('swyr-frame197-')
function extension(name, manifest, files) {
  const dir = path.join(extensions, name)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name, version: '1.0', background: { service_worker: 'sw.js' }, ...manifest }))
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text)
  return dir
}

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const front = (s) => s.items.find((i) => i.id === s.windows[0].activeItemId)
async function until(read, ok, label, ms = 8000) {
  let v
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    v = await read()
    if (ok(v)) return v
  }
  assert.fail(`${label}: ${JSON.stringify(v)}`)
}
/** the frames of the contents whose address starts with prefix, the main frame first */
const frames = (prefix) =>
  ev(({ webContents }, p) => {
    const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(p))
    return (wc?.mainFrame.framesInSubtree ?? []).map((f) => ({ url: f.url, id: f.frameTreeNodeId, parent: f.parent?.frameTreeNodeId ?? null, tab: wc.id }))
  }, prefix)
/** run code in the first frame of those contents whose address starts with `frame`, the main one if none is given */
const js = (prefix, code, frame = prefix) =>
  ev(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(a.prefix))
    return wc?.mainFrame.framesInSubtree.find((f) => f.url.startsWith(a.frame))?.executeJavaScript(a.code, true) ?? null
  }, { prefix, code, frame })
/** a new tab in front */
async function open(url, end = url) {
  await t.dispatch('tab.new', { url })
  const s = await t.waitFor((x) => front(x)?.url === end, end)
  await t.waitIdle()
  return front(s).id
}

let panel
/** the side panel of an extension, open beside a page */
async function openPanel() {
  if (panel) return
  const dir = extension('panel197', { permissions: ['sidePanel'], side_panel: { default_path: 'panel.html' }, action: {} }, {
    'sw.js': 'chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })',
    'panel.html': '<!doctype html><title>panel197</title><iframe id="web"></iframe>'
  })
  const { id } = await t.dispatch('extensions.loadUnpacked', { path: dir })
  await sleep(1500)
  await open(at('plain1'))
  assert.equal(await t.dispatch('extensions.openPopup', { id }), true)
  panel = `chrome-extension://${id}/`
  await until(() => js(panel, 'document.title').catch(String), (v) => v === 'panel197', 'the panel')
}

const parts = {
  async A1() {
    await openPanel()
    const framed = () => frames(panel).then((f) => f.slice(1).map((x) => x.url))
    const first = away('landed1')
    await js(panel, `document.getElementById('web').src = ${JSON.stringify(at(via(first)))}; 1`)
    await until(framed, (v) => v[0] === first, 'the frame after a redirect to another site')
    await until(() => js(panel, 'document.title', first).catch(String), (v) => v === 'landed1', 'the page in the frame')
    const next = at('landed2')
    await js(panel, `location = ${JSON.stringify(away(via(next)))}; 1`, first)
    await until(framed, (v) => v[0] === next, 'the frame after its page went through a redirect')
    assert.equal(front(await t.state()).url, at('plain1'), 'no tab was opened')
  },
  async A2() {
    await openPanel()
    const page = `${panel}panel.html`
    // a load started from outside the page, the way to a redirect of the panel itself
    await ev(({ webContents }, a) => webContents.getAllWebContents().find((c) => c.getURL() === a.page).loadURL(a.url).then(() => undefined, () => undefined), { page, url: at(via(at('landed3'))) })
    await sleep(500)
    assert.ok(requested.includes(`/${via(at('landed3'))}`), 'the load began')
    assert.ok(!requested.includes('/landed3'), 'the redirect was not followed')
    assert.equal((await frames(panel))[0]?.url, page, 'after a redirect')
    await js(panel, `location = ${JSON.stringify(at('landed4'))}; 1`)
    await t.waitFor((s) => front(s)?.url === at('landed4'), 'the link in a tab')
    assert.equal((await frames(panel))[0]?.url, page, 'after a link')
  }
}

let failed = 0
try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  // a first tab makes the profile session that the extensions load into
  await open(at('plain0'))
  for (const [name, run] of Object.entries(parts)) {
    if (only.length && !only.includes(name)) continue
    try {
      await run()
      console.log('PASS', name)
    } catch (err) {
      failed++
      console.log('FAIL', name, String(err?.stack ?? err).split('\n').slice(0, 14).join('\n  '))
    }
  }
} finally {
  await t.close()
  server.close()
}
console.log(failed ? `frame197: ${failed} failed` : 'frame197: all passed')
process.exit(failed ? 1 : 0)
