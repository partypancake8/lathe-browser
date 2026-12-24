// Extension contexts, framed extension pages, tab list limits, clipboard rules, native hosts, sign-in answers and the
// saved version of unpacked extensions, headless, with made-up fixture extensions and local servers only:
//   X1 runtime.getContexts lists the extension's own tabs, popup, side panel, offscreen document and worker with their
//      tab, window and frame; extension.getViews returns the calling page for its own type (bug 520)
//   X2 a web page that frames an extension page gains no extension API itself (an extension page framed in a web page
//      gets no swyr API either: preloads run only in top documents, see bug 521)
//   X3 a context menu item with targetUrlPatterns shows only for a click on a matching link or media (bug 522)
//   X4 tabs.move and tabs.highlight take at most 200 ids or indices, highlight wakes no sleeping tab it only selects,
//      and a private window's or another profile's tab is answered exactly like a tab that does not exist (bug 523)
//   X5 clipboard read without a prompt only for a top-level page of an extension that declares clipboardRead; an
//      extension page framed in a web page follows the web page's permission; swyr's own pages only where used (524)
//   X6 native hosts: a small environment, a process group of their own ended as a whole, ended at quit, and a host
//      manifest with a relative path is refused (bug 525)
//   X7 two extensions answering a sign-in: an empty answer decides nothing, cancel wins over credentials (bug 526)
//   X8 loading an unpacked extension keeps its version in settings, so a later version fires onInstalled (bug 527)
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext4-e2e', 8)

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

const FIX = path.join(repo, 'tests/fixtures/ext4')
const work = tmpDir('swyr-ext4-')
const copyDir = (from, to) => {
  fs.mkdirSync(to, { recursive: true })
  for (const f of fs.readdirSync(from, { withFileTypes: true })) if (f.isFile()) fs.copyFileSync(path.join(from, f.name), path.join(to, f.name))
  return to
}
const framesDir = copyDir(path.join(FIX, 'frames'), path.join(work, 'frames'))

// ----- native hosts: the made-up host as an executable that runs with this Node, and its manifests (written once the
// extension's id is known)
const hostsDir = path.join(work, 'hosts')
fs.mkdirSync(hostsDir)
const wrapper = path.join(hostsDir, 'host.mjs')
fs.writeFileSync(wrapper, `#!${process.execPath}\n` + fs.readFileSync(path.join(FIX, 'native/host.mjs'), 'utf8'), { mode: 0o755 })
const writeHost = (name, hostPath, origin) => fs.writeFileSync(path.join(hostsDir, `${name}.json`), JSON.stringify({ name, description: 'test host', path: hostPath, type: 'stdio', allowed_origins: [origin] }))
process.env.SWYR_NATIVE_HOST_DIRS = hostsDir
/** every host and child pid the test learned of: any still running at the end is stopped by its number */
const hostPids = new Set()
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}
const pgidOf = (pid) => {
  try {
    return Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
  } catch {
    return -1
  }
}
const gone = async (pids, ms) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (pids.every((p) => !alive(p))) return true
    await sleep(200)
  }
  return pids.every((p) => !alive(p))
}

// ----- local servers: web pages, a page that frames an extension page, and Basic sign-in pages (one server per case)
const servers = []
const serve = (handler) =>
  new Promise((resolve) => {
    const s = http.createServer(handler)
    servers.push(s)
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`))
  })
let framesId = ''
const web = await serve((req, res) => {
  const u = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html' })
  if (u.pathname === '/host') return res.end(`<!doctype html><title>host</title><p>host</p><iframe allow="clipboard-read; clipboard-write" src="chrome-extension://${framesId}/framed.html"></iframe>`)
  res.end(`<!doctype html><title>page ${u.pathname}</title><p>page ${u.pathname}</p><a href="/linked">a link</a>`)
})
const authServer = (realm) =>
  serve((req, res) => {
    const got = /^Basic (.+)$/.exec(req.headers.authorization ?? '')
    const who = got ? Buffer.from(got[1], 'base64').toString('utf8') : ''
    if (who === 'ext4-a:pw' || who === 'ext4-b:pw') {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<!doctype html><title>in</title><body>user=${who.split(':')[0]}</body>`)
    }
    res.writeHead(401, { 'content-type': 'text/html', 'www-authenticate': `Basic realm="${realm}"` })
    res.end('<!doctype html><title>denied</title><body>denied</body>')
  })

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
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
const openTab = async (url, windowId) => {
  const itemId = windowId === undefined ? await t.dispatch('tab.new', { url }) : await ev((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
  return { itemId, wcId: await waitWc(url) }
}
const dispatchIn = (w, c, p) => ev((_e, [a, b, d]) => globalThis.__swyr.dispatchIn(a, b, d), [w, c, p ?? {}])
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
const send = (wcId, msg) => inWc(wcId, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`)
/** the page appears to have focus (DevTools focus emulation), so the clipboard can be asked without taking focus */
const emulateFocus = (wcId) =>
  ev(async ({ webContents }, i) => {
    const wc = webContents.fromId(i)
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    return true
  }, wcId)
const frameJs = (wcId, urlPrefix, js) =>
  ev(async ({ webContents }, [i, u, j]) => {
    const f = webContents.fromId(i)?.mainFrame.framesInSubtree.find((x) => x.url.startsWith(u))
    return f ? f.executeJavaScript(j, true) : 'no frame'
  }, [wcId, urlPrefix, js])
const win1 = (s) => s.windows[0]

let s0 = await t.waitFor((s) => s.windows?.length === 1, 'first window')
const profA = s0.profiles.find((p) => !p.incognito)
const part = profA.partition || `persist:profile-${profA.id}`
const W1 = win1(s0).id
let closed = false
try {
  const loaded = await t.dispatch('extensions.loadUnpacked', { path: framesDir })
  framesId = loaded?.id ?? ''
  assert.match(framesId, /^[a-p]{32}$/, 'frames loaded: ' + JSON.stringify(loaded))
  const plainId = (await t.dispatch('extensions.loadUnpacked', { path: path.join(FIX, 'plain') }))?.id
  const authA = (await t.dispatch('extensions.loadUnpacked', { path: path.join(FIX, 'auth-a') }))?.id
  const authB = (await t.dispatch('extensions.loadUnpacked', { path: path.join(FIX, 'auth-b') }))?.id
  const origin = `chrome-extension://${framesId}/`
  writeHost('swyr.ext4.host', wrapper, origin)
  writeHost('swyr.ext4.relative', 'host.mjs', origin)
  const drv = await hiddenPage(part, framesId, 'page.html')
  const plainDrv = await hiddenPage(part, plainId, 'page.html')
  const web1 = await openTab(`${web}/p/1`)

  // ===== X8 first: the setting saved when the unpacked extension loaded names its version
  await check('X8 loading an unpacked extension saves its version with its setting', async () => {
    const rec = (await t.state()).settings.extensions.find((x) => x.id === framesId)
    assert.equal(rec?.version, '1.0', JSON.stringify(rec))
  })

  // ===== X1 contexts and views
  assert.equal(await t.dispatch('extensions.openPopup', { id: framesId }), true, 'popup opened')
  const popupWc = await waitWc(`${origin}popup.html`)
  const tab = await send(drv, { type: 'open-tab' })
  // the tab itself, not the hidden page with the same address (which is already loaded, so waiting for the address
  // alone could return before the tab got there: a race lost on a busy machine)
  const tabWc = await (async () => {
    for (let i = 0; i < 75; i++) {
      const at = await ev(({ webContents }, [id, u]) => {
        const w = webContents.fromId(id)
        return Boolean(w && !w.isDestroyed() && w.getURL() === u)
      }, [tab?.id, `${origin}page.html`])
      if (at && (await inWc(tab.id, 'document.readyState').catch(() => '')) === 'complete') return tab.id
      await sleep(200)
    }
    return -1
  })()
  const panel = await send(drv, { type: 'open-panel' })
  const off = await send(drv, { type: 'open-offscreen' })
  await waitWc(`${origin}panel.html`).catch(() => -1)
  await sleep(1000)
  console.log('X1 surfaces', JSON.stringify({ tab, tabWc, panel, off, popupWc }))
  await check('X1 runtime.getContexts from a tab page lists the tab, popup, side panel, offscreen document and worker', async () => {
    const list = await inWc(tabWc, 'contexts()')
    const types = list.map((c) => c.type).sort()
    assert.equal(types.filter((x) => x === 'BACKGROUND').length, 1, JSON.stringify(list))
    for (const want of ['TAB', 'POPUP', 'SIDE_PANEL', 'OFFSCREEN_DOCUMENT']) assert.ok(types.includes(want), `${want} missing: ${JSON.stringify(list)}`)
    const tabCtx = list.find((c) => c.type === 'TAB' && c.tabId === tab.id)
    assert.ok(tabCtx, 'the tab itself: ' + JSON.stringify(list))
    assert.equal(tabCtx.url, 'page.html')
    assert.equal(tabCtx.windowId, W1)
    assert.equal(tabCtx.frameId, 0)
    const pop = list.find((c) => c.type === 'POPUP')
    assert.equal(pop.url, 'popup.html')
    assert.equal(pop.tabId, -1)
    assert.equal(pop.windowId, W1)
    assert.ok(list.every((c) => c.incognito === false), 'none incognito')
    assert.ok(list.filter((c) => c.type === 'TAB').every((c) => c.tabId > 0 && c.windowId > 0), 'every TAB names its tab and window')
  })
  await check('X1 runtime.getContexts filters by type and tab', async () => {
    const some = await inWc(tabWc, `contexts({ contextTypes: ['TAB', 'POPUP'] })`)
    assert.ok(some.length >= 2 && some.every((c) => c.type === 'TAB' || c.type === 'POPUP'), JSON.stringify(some))
    const one = await inWc(tabWc, `contexts({ tabIds: [${tab.id}] })`)
    assert.deepEqual(one.map((c) => [c.type, c.url]), [['TAB', 'page.html']])
  })
  await check('X1 the worker sees the same contexts', async () => {
    const list = await send(drv, { type: 'contexts' })
    const types = new Set(list.map((c) => c.type))
    for (const want of ['BACKGROUND', 'TAB', 'POPUP', 'SIDE_PANEL', 'OFFSCREEN_DOCUMENT']) assert.ok(types.has(want), `${want}: ${JSON.stringify(list)}`)
  })
  await check('X1 another extension sees only its own contexts', async () => {
    const list = await send(plainDrv, { type: 'contexts' })
    assert.ok(Array.isArray(list), JSON.stringify(list))
    assert.ok(list.every((c) => c.url === '' || !/page\.html|popup\.html|panel\.html|offscreen\.html/.test(c.url) || c.type === 'TAB'), JSON.stringify(list))
    assert.equal(list.filter((c) => ['POPUP', 'SIDE_PANEL', 'OFFSCREEN_DOCUMENT'].includes(c.type)).length, 0, JSON.stringify(list))
    assert.equal(list.filter((c) => c.type === 'TAB').length, 0, JSON.stringify(list))
  })
  await check('X1 extension.getViews returns the calling page for its own type, tab and window', async () => {
    const r = await inWc(tabWc, `JSON.stringify([views(), views({ type: 'tab' }), views({ type: 'popup' }), views({ tabId: ${tab.id} }), views({ windowId: ${W1} }), views({ tabId: 99999 })])`)
    const [all, tabs, pops, byTab, byWin, none] = JSON.parse(r)
    assert.ok(all.includes('/page.html'), 'all: ' + r)
    assert.ok(tabs.includes('/page.html'), 'tab: ' + r)
    assert.ok(!pops.includes('/page.html'), 'popup: ' + r)
    assert.ok(byTab.includes('/page.html'), 'tabId: ' + r)
    assert.ok(byWin.includes('/page.html'), 'windowId: ' + r)
    assert.ok(!none.includes('/page.html'), 'another tabId: ' + r)
    const p = JSON.parse(await inWc(popupWc, `JSON.stringify([views({ type: 'popup' }), views({ type: 'tab' })])`))
    assert.ok(p[0].includes('/popup.html') && !p[1].includes('/popup.html'), 'popup: ' + JSON.stringify(p))
  })

  // ===== X2 framed extension pages
  const host = await openTab(`${web}/host`)
  await sleep(800)
  const framed = await frameJs(host.wcId, origin, 'JSON.stringify([apis(), location.pathname])').catch((e) => 'error: ' + e.message)
  console.log('X2 an extension page framed in a web page sees', framed)
  await check('X2 the web page that frames an extension page gets no extension API', async () => {
    const r = await inWc(host.wcId, `JSON.stringify({ chrome: typeof chrome, runtime: typeof chrome?.runtime?.id, tabs: typeof chrome?.tabs, commands: typeof chrome?.commands, sidePanel: typeof chrome?.sidePanel })`)
    assert.deepEqual(JSON.parse(r), { chrome: JSON.parse(r).chrome, runtime: 'undefined', tabs: 'undefined', commands: 'undefined', sidePanel: 'undefined' })
  })

  // ===== X3 context menu targetUrlPatterns
  assert.deepEqual(await send(drv, { type: 'menu' }), { ok: true })
  const menuAt = (params) =>
    ev(({ webContents }, [i, p]) => {
      const wc = webContents.fromId(i)
      wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: wc.getURL(), frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, ...p })
    }, [web1.wcId, params])
  await check('X3 an item with targetUrlPatterns is not shown for a click with no link or media', async () => {
    await menuAt({})
    assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr ext4 frames > ext4 always' }), true, 'the plain item shows')
    await menuAt({})
    assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr ext4 frames > ext4 links only' }), false, 'the link item is hidden')
  })
  await check('X3 it shows for a click on a matching link', async () => {
    await menuAt({ linkURL: `${web}/linked` })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'swyr ext4 frames > ext4 links only' }), true)
  })

  // ===== X4 tabs.move and tabs.highlight
  await check('X4 tabs.move and tabs.highlight refuse more than 200 ids or indices', async () => {
    const move = await send(drv, { type: 'move', ids: Array(201).fill(web1.wcId) })
    assert.match(String(move?.error), /200/, JSON.stringify(move))
    const hl = await send(drv, { type: 'highlight', info: { windowId: W1, tabs: Array.from({ length: 201 }, (_x, i) => i) } })
    assert.match(String(hl?.error), /200/, JSON.stringify(hl))
  })
  await check('X4 tabs.highlight wakes no sleeping tab it only selects', async () => {
    const sleepers = []
    for (const n of [1, 2, 3, 4]) sleepers.push(await openTab(`${web}/sleep/${n}`))
    const index = []
    for (const s of sleepers) index.push((await send(drv, { type: 'get', id: s.wcId }))?.index)
    await t.dispatch('tab.activate', { id: web1.itemId })
    await sleep(300)
    for (const s of sleepers) await send(drv, { type: 'discard', id: s.wcId })
    await sleep(600)
    const loaded = () => ev(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u)).length, `${web}/sleep/`)
    assert.equal(await loaded(), 0, 'the four tabs sleep')
    const first = (await send(drv, { type: 'get', id: web1.wcId }))?.index
    const r = await send(drv, { type: 'highlight', info: { windowId: W1, tabs: [first, ...index] } })
    assert.equal(r?.window, W1, JSON.stringify({ r, index, first }))
    await sleep(800)
    assert.equal(await loaded(), 0, 'still asleep after highlight')
  })
  // a private window and a window of another profile, each with a tab
  const privWin = await t.dispatch('window.newIncognito', { url: `${web}/private` })
  const privWc = await waitWc(`${web}/private`)
  const profB = await t.dispatch('profile.new', { name: 'Second' })
  const W2 = await t.dispatch('window.new', {})
  await dispatchIn(W2, 'profile.switch', { id: profB })
  await sleep(500)
  await dispatchIn(W2, 'tab.new', { url: `${web}/other-profile` })
  const otherWc = await waitWc(`${web}/other-profile`)
  await check('X4 a private window tab or another profile tab is answered like a tab that does not exist', async () => {
    const nothing = 987654
    const mv = async (id) => (await send(drv, { type: 'move', ids: [id], index: 0 }))?.error
    assert.equal(await mv(nothing), `No tab with id: ${nothing}.`)
    assert.equal(await mv(privWc), `No tab with id: ${privWc}.`)
    assert.equal(await mv(otherWc), `No tab with id: ${otherWc}.`)
    const hl = async (windowId) => (await send(drv, { type: 'highlight', info: { windowId, tabs: [0] } }))?.error
    assert.equal(await hl(nothing), `No window with id: ${nothing}.`)
    assert.equal(await hl(privWin), `No window with id: ${privWin}.`)
    assert.equal(await hl(W2), `No window with id: ${W2}.`)
    const live = await ev(({ webContents }, ids) => ids.map((i) => Boolean(webContents.fromId(i)) && webContents.fromId(i).getURL()), [privWc, otherWc])
    assert.deepEqual(live, [`${web}/private`, `${web}/other-profile`], 'both tabs untouched')
  })

  // ===== X5 clipboard read
  const clip = async (wcId, js = 'clipboardRead()') => {
    await emulateFocus(wcId)
    return inWc(wcId, js)
  }
  await check('X5 a top-level page of an extension that declares clipboardRead reads without a prompt', async () => {
    assert.equal(await clip(tabWc), 'granted')
    assert.equal(await inWc(tabWc, 'clipboardState()'), 'granted')
  })
  await check('X5 a page of an extension without clipboardRead is refused', async () => {
    assert.match(String(await clip(plainDrv)), /^refused/)
    assert.notEqual(await inWc(plainDrv, 'clipboardState()'), 'granted')
  })
  await check('X5 an extension page framed in a web page follows the web page (a prompt, here refused)', async () => {
    // the page in front of its window, where its prompt shows
    await t.dispatch('tab.activate', { id: host.itemId })
    await sleep(300)
    await emulateFocus(host.wcId)
    // a click on the framed page (DevTools input, no focus taken) makes it the focused frame, which may read
    const r0 = JSON.parse(await inWc(host.wcId, `JSON.stringify(document.querySelector('iframe').getBoundingClientRect())`))
    await ev(async ({ webContents }, [i, x, y]) => {
      const d = webContents.fromId(i).debugger
      for (const type of ['mousePressed', 'mouseReleased']) await d.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }, [host.wcId, r0.x + 20, r0.y + 20])
    await frameJs(host.wcId, origin, 'window.clip = clipboardRead(); true')
    const t0 = Date.now()
    let prompt = null
    while (!prompt && Date.now() - t0 < 4000) {
      const w = (await t.state()).windows.find((x) => x.id === W1)
      if (w?.overlay?.kind === 'permission') prompt = w.overlay
      else await sleep(150)
    }
    if (prompt) await t.dispatch('permission.respond', { allow: false, promptId: prompt.promptId })
    const r = await frameJs(host.wcId, origin, 'window.clip')
    assert.ok(prompt, 'a prompt for the web page: ' + r)
    assert.match(String(r), /^refused/)
    assert.equal(await frameJs(host.wcId, origin, 'clipboardState()').then((x) => x === 'granted'), false, 'not granted')
  })
  await check('X5 swyr pages read the clipboard only where they use it', async () => {
    await t.dispatch('settings.open', {})
    const settings = await waitWc('swyr://settings/').catch(() => waitWc('swyr://settings'))
    assert.match(String(await clip(settings, `navigator.clipboard.readText().then(() => 'granted', (e) => 'refused: ' + e.name)`)), /^refused/, 'settings')
    await t.dispatch('canvas.new', {})
    await sleep(1500)
    const canvas = await ev(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://canvas/'))?.id ?? -1)
    assert.ok(canvas >= 0, 'a canvas page')
    assert.equal(await clip(canvas, `navigator.clipboard.readText().then(() => 'granted', (e) => 'refused: ' + e.name)`), 'granted', 'canvas')
  })

  // ===== X6 native hosts
  const openPort = async (wcId, name) => {
    await inWc(wcId, `nativeOpen(${JSON.stringify(name)})`)
    await inWc(wcId, `port.postMessage({ cmd: 'info' }); true`)
    const t0 = Date.now()
    while (Date.now() - t0 < 8000) {
      const log = await inWc(wcId, 'portLog')
      const info = log.find((m) => m && typeof m === 'object' && m.pid)
      if (info || log.some((m) => typeof m === 'string')) {
        if (info) {
          hostPids.add(info.pid)
          hostPids.add(info.child)
        }
        return { info, log }
      }
      await sleep(150)
    }
    return { info: null, log: await inWc(wcId, 'portLog') }
  }
  const port1 = await openPort(tabWc, 'swyr.ext4.host')
  console.log('X6 host', JSON.stringify({ pid: port1.info?.pid, child: port1.info?.child, variables: port1.info?.env?.length }))
  await check('X6 a native host gets a small environment', async () => {
    assert.ok(port1.info, JSON.stringify(port1.log))
    // macOS itself adds its text encoding variable to every process it starts
    const extra = port1.info.env.filter((k) => !['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', '__CF_USER_TEXT_ENCODING'].includes(k))
    assert.equal(extra.length, 0, `${extra.length} variables beyond the minimal set`)
  })
  await check('X6 a native host runs in a process group of its own', async () => {
    assert.equal(pgidOf(port1.info.pid), port1.info.pid)
    assert.equal(pgidOf(port1.info.child), port1.info.pid, 'its child is in the group')
  })
  await check('X6 disconnecting ends the host and every process of its group, also when they ignore SIGTERM', async () => {
    await inWc(tabWc, 'port.disconnect(); true')
    assert.equal(await gone([port1.info.pid, port1.info.child], 9000), true, `still running: ${[port1.info.pid, port1.info.child].filter(alive)}`)
  })
  await check('X6 a host manifest with a relative path is refused', async () => {
    const r = await openPort(tabWc, 'swyr.ext4.relative')
    assert.ok(!r.info, 'a host started: ' + JSON.stringify(r.info?.pid))
    assert.ok(r.log.includes('disconnected: Specified native messaging host not found.'), JSON.stringify(r.log))
  })

  // ===== X7 two extensions answer a sign-in
  const authDrvA = await hiddenPage(part, authA, 'page.html')
  const authDrvB = await hiddenPage(part, authB, 'page.html')
  const signIn = async (url) => {
    await t.dispatch('tab.new', { url })
    const t0 = Date.now()
    while (Date.now() - t0 < 12000) {
      const id = await wcByUrl(url)
      const body = id >= 0 ? await inWc(id, `document.readyState === 'complete' ? document.body?.innerText ?? '' : ''`).catch(() => '') : ''
      if (body) return body.trim()
      await sleep(200)
    }
    return 'no page'
  }
  await check('X7 an empty answer from one extension does not stop another one credentials', async () => {
    await send(authDrvA, { type: 'mode', mode: 'none' })
    await send(authDrvB, { type: 'mode', mode: 'creds', delay: 400 })
    assert.equal(await signIn(`${await authServer('ext4-one')}/one/page`), 'user=ext4-b')
  })
  await check('X7 cancel wins over credentials that came first', async () => {
    await send(authDrvA, { type: 'mode', mode: 'cancel', delay: 400 })
    await send(authDrvB, { type: 'mode', mode: 'creds', delay: 0 })
    assert.equal(await signIn(`${await authServer('ext4-two')}/two/page`), 'denied')
  })

  // ===== X8 a later version of the unpacked extension fires onInstalled with reason update
  await check('X8 a new version of an unpacked extension fires runtime.onInstalled with reason update', async () => {
    assert.equal(await t.dispatch('extensions.toggle', { id: framesId, enabled: false }), true)
    const m = JSON.parse(fs.readFileSync(path.join(framesDir, 'manifest.json'), 'utf8'))
    fs.writeFileSync(path.join(framesDir, 'manifest.json'), JSON.stringify({ ...m, version: '1.1' }))
    assert.equal(await t.dispatch('extensions.toggle', { id: framesId, enabled: true }), true)
    const page = await hiddenPage(part, framesId, 'page.html')
    let got = null
    for (let i = 0; i < 20 && !got?.installed; i++) {
      got = await send(page, { type: 'installed' })
      if (!got?.installed) await sleep(250)
    }
    assert.deepEqual(got?.installed, { reason: 'update', previousVersion: '1.0' }, JSON.stringify(got))
  })

  // ===== X6 at quit: a host still running ends with swyr
  // a hidden page of the extension (its tabs closed when it was turned off and on) opens a host that is still
  // running when swyr quits
  const quitPage = await hiddenPage(part, framesId, 'page.html')
  const port2 = await openPort(quitPage, 'swyr.ext4.host')
  await t.close()
  closed = true
  await check('X6 quitting swyr ends the native hosts it started and their groups', async () => {
    assert.ok(port2.info, JSON.stringify(port2.log))
    assert.equal(await gone([port2.info.pid, port2.info.child], 8000), true, `still running: ${[port2.info.pid, port2.info.child].filter(alive)}`)
  })
} catch (err) {
  failures.push(`setup: ${err.message.split('\n')[0]}`)
  console.log('FAIL setup -', err.message.split('\n')[0])
} finally {
  if (!closed) await t.close().catch(() => undefined)
  for (const s of servers) s.close()
  // hosts this run started that are still running are stopped by their own numbers
  for (const pid of hostPids) {
    try {
      if (alive(pid)) process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext4-e2e: all passed')
