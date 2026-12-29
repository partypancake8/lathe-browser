// What happens in a frame of a page is not taken for something the page itself did. Hidden launch with a temporary
// profile, extensions made here and a local server, which is two sites: 127.0.0.1 and localhost.
//   A1  a web page framed in an extension's side panel follows a server's redirect, as it loads and when it navigates itself
//   A2  the panel's own page does not leave the extension's address, by a link of its own or by a redirect
//   B1  an extension asked for a user name and password is told sub_frame, with the frame's id and its parent's, when a
//       frame of the page asked
//   B2  it is still told main_frame and frame 0 for the tab's own page: opened, through a redirect, and when the page goes
//       to the address a frame of it had. (That was so before the fix too. The step failed then because the frame in its
//       last part had been signed in, where the step waits for it to be refused)
//   B3  with the page and a frame of it on their way to the same address, neither is told to be the main frame
//   B4  the same when the frame started for that address again while its first load of it was about to show
// A2 passed before the fixes too. FRAME_ONLY=A1,B1 runs those parts alone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('frame197', 6)
const only = (process.env.FRAME_ONLY || '').split(',').filter(Boolean)

const pages = {
  embeds: (q) => `<iframe src="${q.get('to')}"></iframe>`,
  plain: '<h1>page</h1>'
}
/** what the extension was told of each request, and the requests that came with a password, by path */
const asked = []
const signedIn = []
const held = new Map()
/** the addresses the server was asked for */
const requested = []
const server = http.createServer((req, res) => {
  requested.push(req.url)
  const u = new URL(req.url, 'http://x')
  const name = u.pathname.split('/')[1]
  if (name === 'redirect') return res.writeHead(302, { location: u.searchParams.get('to') }).end()
  if (name === 'asked') {
    asked.push(JSON.parse(u.searchParams.get('d')))
    return res.writeHead(200).end()
  }
  // (a password given for a folder and its realm is sent again without a question: each has its own)
  if (name.startsWith('locked')) {
    if (req.headers.authorization) {
      signedIn.push(name)
      return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>signed in</title>')
    }
    const refuse = () => res.writeHead(401, { 'www-authenticate': `Basic realm="${name}"`, 'content-type': 'text/html' }).end('<!doctype html><title>refused</title>')
    if (!name.startsWith('locked-')) return refuse()
    if (name === 'locked-again' && requested.filter((x) => x === req.url).length === 1) return res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end('<!doctype html><title>first</title>')
    // answered once both of them are here
    const wait = held.get(name) ?? []
    held.set(name, [...wait, refuse])
    if (wait.length === 1) for (const f of held.get(name)) f()
    return
  }
  const page = pages[name.replace(/\d+$/, '')] ?? pages.plain
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><body>${typeof page === 'function' ? page(u.searchParams) : page}`)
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

let provider = false
/** an extension that signs in the tab's own page, and leaves every other request alone */
async function loadProvider() {
  if (provider) return
  provider = true
  const dir = extension('auth197', { permissions: ['webRequest', 'webRequestAuthProvider'], host_permissions: ['<all_urls>'] }, {
    'sw.js': `chrome.webRequest.onAuthRequired.addListener((d, answer) => {
  const told = { path: new URL(d.url).pathname.split('/')[1], type: d.type, frameId: d.frameId, parentFrameId: d.parentFrameId, tabId: d.tabId }
  fetch('${at('asked')}?d=' + encodeURIComponent(JSON.stringify(told))).catch(() => undefined)
  answer(d.type === 'main_frame' && d.frameId === 0 ? { authCredentials: { username: 'u', password: 'p' } } : {})
}, { urls: ['<all_urls>'] }, ['asyncBlocking'])`
  })
  await t.dispatch('extensions.loadUnpacked', { path: dir })
  await sleep(1000)
}
const askedFor = (name, n = 1) => until(() => asked.filter((a) => a.path === name).map(({ path: _, ...a }) => a), (v) => v.length >= n, `asked for ${name}`)
/** the page goes where its frame is on its way to: the extension is told of both, and signs in neither */
async function pageToo(page, to, name) {
  const { id } = front(await t.state())
  // (without the header the engine's cache keeps the second request back until the first is over)
  await ev(({ webContents }, a) => void webContents.getAllWebContents().find((c) => c.getURL() === a.page).loadURL(a.to, { extraHeaders: 'pragma: no-cache\n' }).catch(() => undefined), { page, to })
  const told = await askedFor(name, 2)
  assert.deepEqual(told.map(({ tabId: _, ...a }) => a), [0, 1].map(() => ({ type: 'sub_frame', frameId: -1, parentFrameId: -1 })))
  assert.ok(!signedIn.includes(name), 'neither was signed in')
  const { overlay } = (await t.state()).windows[0]
  if (overlay?.dialog === 'httpAuth') await t.dispatch('auth.respond', { promptId: overlay.promptId, cancel: true })
  await t.dispatch('tab.close', { id })
}
const MAIN = { type: 'main_frame', frameId: 0, parentFrameId: -1 }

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
  },
  async B1() {
    await loadProvider()
    const page = at(`embeds1?to=${encodeURIComponent(away('locked1/in'))}`)
    await open(page)
    const told = await askedFor('locked1')
    const [main, frame] = await frames(page)
    assert.deepEqual(told, [{ type: 'sub_frame', frameId: frame.id, parentFrameId: 0, tabId: main.tab }], 'a frame of the page')
    // a frame in a frame, which gets there through a redirect
    const inner = away(via(at('locked2/in')))
    const outer = at(`embeds2?to=${encodeURIComponent(away(`embeds3?to=${encodeURIComponent(inner)}`))}`)
    await open(outer)
    const deep = await askedFor('locked2')
    const all = await frames(outer)
    assert.equal(all.length, 3, JSON.stringify(all))
    assert.deepEqual(deep, [{ type: 'sub_frame', frameId: all[2].id, parentFrameId: all[1].id, tabId: all[0].tab }], 'a frame in a frame')
    await sleep(500)
    assert.deepEqual(signedIn.filter((p) => /^locked[12]$/.test(p)), [], 'no frame was signed in')
  },
  async B2() {
    await loadProvider()
    const signed = (url) => until(() => js(url, 'document.title').catch(() => null), (v) => v === 'signed in', `${url} signed in`)
    const told = async (name, label) => assert.deepEqual((await askedFor(name)).map(({ tabId: _, ...a }) => a), [MAIN], label)
    await t.dispatch('tab.new', { url: at('locked3/in#part') })
    await signed(at('locked3/in'))
    await told('locked3', 'opened')
    await t.dispatch('tab.new', { url: at(via(away('locked4/in'))) })
    await signed(away('locked4/in'))
    await told('locked4', 'through a redirect')
    // the page goes where its frame is, which was asked about before
    const page = at(`embeds4?to=${encodeURIComponent(away('locked5/in'))}`)
    await open(page)
    await askedFor('locked5')
    await until(() => js(page, 'document.title', away('locked5/in')).catch(() => null), (v) => v === 'refused', 'the frame')
    await js(page, `location = ${JSON.stringify(away('locked5/in'))}; 1`)
    await signed(away('locked5/in'))
    const { tabId: _, ...last } = (await askedFor('locked5', 2)).at(-1)
    assert.deepEqual(last, MAIN, 'the page itself, after its frame')
  },
  async B3() {
    await loadProvider()
    const to = away('locked-both/in')
    const page = at(`embeds6?to=${encodeURIComponent(to)}`)
    await t.dispatch('tab.new', { url: page })
    await until(() => held.get('locked-both')?.length ?? 0, (n) => n === 1, 'the frame has asked')
    await pageToo(page, to, 'locked-both')
  },
  async B4() {
    await loadProvider()
    const to = away('locked-again/in')
    const page = at(`embeds7?to=${encodeURIComponent(away('plain7'))}`)
    await open(page)
    const load = () => js(page, `document.querySelector('iframe').src = ${JSON.stringify(to)}; 1`)
    const count = () => requested.filter((x) => x === '/locked-again/in').length
    // the frame's process is busy, so the first load is answered and cannot show yet
    await js(page, 'setTimeout(() => { const end = Date.now() + 2500; while (Date.now() < end); }, 0); 1', away('plain7'))
    await sleep(100)
    await load()
    await until(count, (n) => n === 1, 'the first load')
    await sleep(300)
    await load()
    await until(count, (n) => n === 2, 'the second load')
    assert.equal((await frames(page))[1].url, away('plain7'), 'the first load does not show yet')
    await until(() => frames(page), (f) => f[1].url === to, 'the first load shows')
    await pageToo(page, to, 'locked-again')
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
