// Navigation that feels instant (BUGS rows 1200 and 1201), in hidden launches with temporary profiles against a local
// https server (every name resolves to this Mac; the one test certificate is trusted by its key).
//   P1  a site already visited is connected to while its address is typed: a TLS connection and no request
//   P2  nothing is opened for an address never visited, an http one, a site the blocker stops or a private window
//   P3  a favorite never visited is connected to; a visit removed from history no longer counts
//   P4  neither a web page nor one of swyr's own pages in a tab can ask for a connection
//   P5  nothing is opened to this Mac, a name of the local network, an IP address or a port other than 443, even one
//       visited before
//   P6  only typing connects: the top row and the row the arrow keys reach, never a row the mouse is over nor the address
//       the bar opens with; each accepted site once per opening, 4 at most, refused ones not counted
//   P7  a page that takes another title while the bar is open, which puts another row on top, connects to nothing
//   L1  no page can bring about a connection: a link to a visited site opens none when it is pointed at, focused by
//       script, pressed by script or really pressed (left or middle button), nor does a press on blank space while the
//       page has an unseen link focused
//   S1  one blank page is kept ready, in the profile's own session; the next new tab uses it and its process
//   S2  a tab made from it is like any other: sandboxed, no Node, one history entry, no way Back to the blank page
//   S3  a private tab never gets it, and none is made for a private window; another profile's tab does not get it
//   S4  a spare page whose process died is not used; the tab opens all the same
//   S5  a tab from it whose address turns into a download shows the new tab page, never about:blank
//   S6  a reload and a new address asked for before its first page came load the right page
//   S7  a tab that was unloaded still comes back with its history
//   S8  a tab whose first load ends without a page (stopped, answered 204, sent on to another app) keeps its address, and
//       a reload loads that address, in a tab made from the spare page as in one made on the spot; the blank document
//       reloaded behind swyr's back changes nothing
//   S9  to swyr's commands such a tab shows nothing: no page to ask, its own address to copy, no history to keep
//   S10 a page that goes back in its very first script never reaches the blank page
//   S11 an extension's button gives it nothing (activeTab) on a tab whose first page has not come
// FEEL41_ONLY=P1,S1 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('feel41', 6)
const only = (process.env.FEEL41_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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

// ----- the server: every TLS connection by the name it asked for, every request by name and path
const names = ['one.example.com', 'two.example.com', 'three.example.com', 'four.example.com', 'fave.example.com', 'gone.example.com', 'new.example.com', 'ads.example.com', 'plain.example.com', 'r1.example.com', 'r2.example.com', 'r3.example.com', 'r4.example.com', 'r5.example.com', 'r6.example.com']
const dir = tmpDir('swyr-feel41-')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c'), '-days', '2', '-subj', '/CN=one.example.com', '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
const cert = fs.readFileSync(path.join(dir, 'c'), 'utf8')
process.env.SWYR_FEEL_SPKI = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
process.env.SWYR_WARM_TABS = '4'
process.env.SWYR_RENDERER_LIMIT = '16'
fs.writeFileSync(path.join(dir, 'filters.txt'), '||ads.example.com^\n')
process.env.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')

const lines = []
const requests = []
const held = []
const handler = (req, res) => {
  const host = String(req.headers.host).replace(/:\d+$/, '')
  const url = new URL(req.url, 'https://' + req.headers.host)
  if (url.pathname === '/favicon.ico') return res.writeHead(404, { connection: 'close' }).end()
  requests.push(host + url.pathname)
  if (url.pathname === '/file') return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="a.bin"', connection: 'close' }).end('x')
  const send = () => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', connection: 'close' })
    const to = (url.searchParams.get('to') ?? '').replace(/[&"<]/g, '')
    res.end(`<!doctype html><title>${host}${url.pathname}</title><link rel="icon" href="data:,"><style>a{position:fixed;inset:0}</style><a id="a" href="${to || '#'}">link</a><script>window.early = [history.length, typeof process, typeof require, document.referrer]${url.pathname === '/goback' ? '; history.back(); history.go(-1)' : ''}</script>`)
  }
  // no page the first time each address is asked for, one after that
  const first = requests.filter((r) => r === host + url.pathname).length === 1
  if (first && url.pathname.startsWith('/stop')) return
  if (first && url.pathname.startsWith('/empty')) return res.writeHead(204, { connection: 'close' }).end()
  if (first && url.pathname.startsWith('/app')) return res.writeHead(302, { location: 'x-swyr-test-feel://open', connection: 'close' }).end()
  if (url.pathname === '/slow') held.push(send)
  else send()
}
const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k')), cert }, handler)
server.on('secureConnection', (s) => lines.push(s.servername))
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const plain = http.createServer(handler)
plain.on('connection', () => lines.push('http'))
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
// default ports, as every address a connection may be made ahead to; https://one.example.com:PORT works as well
const port = server.address().port
const plainPort = plain.address().port
process.env.SWYR_FEEL_RULES = `MAP plain.example.com 127.0.0.1:${plainPort}, MAP *.example.com 127.0.0.1:${port}, MAP * 127.0.0.1:9`
const at = (host, p = '/') => `https://${host}${p}`
const httpAt = (p = '/') => `http://plain.example.com:${plainPort}${p}`

const start = () => launch({ require: [path.join(repo, 'qa/find/feel-probe.cjs')] })
const until = async (fn, label, ms = 15000) => {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + label)
    await sleep(50)
  }
}
const hook = (t, name, ...args) => t.app.evaluate((_e, [n, a]) => globalThis.__swyr[n](...a), [name, args])
const js = (t, url, code) => t.app.evaluate(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.executeJavaScript(c), [url, code])
const titled = (t, title) => t.waitFor((s) => s.items.some((i) => i.title === title), title)
async function visit(t, url, title) {
  const id = await t.dispatch('tab.new', { url })
  await titled(t, title)
  return id
}
const spare = (t) => until(() => hook(t, 'sparePage'), 'a spare page')
const contentsOf = (t, url) => t.app.evaluate(({ webContents }, u) => {
  const w = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u)
  return w ? { id: w.id, pid: w.getOSProcessId(), entries: w.navigationHistory.length(), back: w.navigationHistory.canGoBack(), prefs: w.getLastWebPreferences?.() ?? null } : null
}, url)

/** types into the command bar of a window and leaves it open; returns what happened since */
async function type(t, windowId, text) {
  await hook(t, 'dispatchIn', windowId, 'commandbar.open', { mode: 'new' })
  await until(() => hook(t, 'overlayEvalIn', windowId, `document.activeElement?.tagName === 'INPUT'`), 'the bar')
  const from = { lines: lines.length, requests: requests.length, log: (await hook(t, 'preconnects')).length }
  await hook(t, 'overlayEvalIn', windowId, `document.execCommand('insertText', false, ${JSON.stringify(text)})`)
  await until(() => hook(t, 'overlayEvalIn', windowId, `Boolean(document.querySelector('[data-cmd-row]'))`), 'a row')
  await sleep(700)
  const seen = { lines: lines.slice(from.lines), requests: requests.slice(from.requests), log: (await hook(t, 'preconnects')).slice(from.log) }
  await hook(t, 'dispatchIn', windowId, 'commandbar.close', {})
  await sleep(200)
  return seen
}

/** the link page at `from`: the pointer on it, then the button down, then up elsewhere (no click) */
async function press(t, from, button, before) {
  const input = (events) => t.app.evaluate(async ({ webContents }, [u, evs]) => {
    const w = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u)
    for (const e of evs) w.sendInputEvent(e)
  }, [from, events])
  const n = lines.length
  const r = requests.length
  const l = (await hook(t, 'preconnects')).length
  await input([{ type: 'mouseMove', x: 60, y: 60 }])
  await sleep(500)
  await before?.()
  const hovered = lines.slice(n)
  await input([{ type: 'mouseDown', x: 60, y: 60, button, clickCount: 1 }])
  await sleep(500)
  const pressed = lines.slice(n + hovered.length)
  const asked = requests.slice(r)
  const log = (await hook(t, 'preconnects')).slice(l)
  await input([{ type: 'mouseUp', x: 5000, y: 5000, button, clickCount: 1 }])
  await sleep(200)
  return { hovered, pressed, asked, log }
}

if (!only.length || only.some((x) => /^[PL]/.test(x))) {
  const t = await start()
  try {
    const main = (await t.state()).windows[0].id
    await visit(t, at('one.example.com'), 'one.example.com/')
    await visit(t, at('gone.example.com'), 'gone.example.com/')
    await visit(t, at('ads.example.com'), 'ads.example.com/')
    await visit(t, httpAt(), 'plain.example.com/')
    await sleep(2200)

    await part('P1', 'a visited site is connected to while typed, with no request', async () => {
      const r = await type(t, main, at('one.example.com', '/private/path?q=typed'))
      assert.deepEqual(r.lines, ['one.example.com'])
      assert.deepEqual(r.requests, [])
      assert.deepEqual(r.log, [{ origin: 'https://one.example.com' }])
    })
    await part('P2', 'nothing for a new, http or blocked address, nor in a private window', async () => {
      let r = await type(t, main, at('new.example.com'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['unknown'])
      r = await type(t, main, httpAt())
      assert.deepEqual([r.lines, r.log], [[], []])
      r = await type(t, main, at('ads.example.com'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['blocked'])
      await t.dispatch('window.newIncognito', {})
      const priv = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
      r = await type(t, priv, at('one.example.com'))
      assert.deepEqual([r.lines, r.log], [[], []])
      // main refuses it too, should the bar ever ask
      assert.equal(await hook(t, 'dispatchIn', priv, 'address.preconnect', { url: at('one.example.com') }), false)
      assert.equal((await hook(t, 'preconnects')).at(-1).refused, 'private')
      await hook(t, 'dispatchIn', priv, 'window.close', {})
      await sleep(500)
    })
    await part('P3', 'a favorite counts, a visit removed from history does not', async () => {
      const id = await t.dispatch('tab.new', { url: at('fave.example.com'), section: 'favorites' })
      await titled(t, 'fave.example.com/')
      await t.dispatch('history.remove', { url: at('fave.example.com') })
      await t.dispatch('history.remove', { url: at('gone.example.com') })
      await sleep(2200)
      let r = await type(t, main, at('fave.example.com'))
      assert.deepEqual(r.lines, ['fave.example.com'])
      r = await type(t, main, at('gone.example.com'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['unknown'])
      await t.dispatch('tab.close', { id, force: true })
    })
    await part('P4', 'no page in a tab can ask for a connection', async () => {
      const n = (await hook(t, 'preconnects')).length
      await t.dispatch('tab.new', {})
      await until(() => contentsOf(t, 'swyr://newtab/').then((x) => x ?? contentsOf(t, 'swyr://newtab')), 'the new tab page')
      const said = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://newtab')).executeJavaScript(`window.swyr.invoke('address.preconnect', { url: ${JSON.stringify(u)} }).then((v) => 'ran ' + v, (e) => 'refused')`), at('one.example.com'))
      assert.equal(said, 'refused')
      assert.equal(await js(t, at('one.example.com'), 'typeof window.swyr'), 'undefined')
      assert.equal((await hook(t, 'preconnects')).length, n)
    })
    await part('P5', 'nothing for this Mac, the local network, an IP address or another port, visited or not', async () => {
      const visited = `https://one.example.com:${port}/ported`
      await visit(t, visited, 'one.example.com/ported')
      await sleep(2200)
      const n = lines.length
      const from = (await hook(t, 'preconnects')).length
      const urls = [visited, 'https://localhost/', 'https://localhost./', 'https://a.localhost/', 'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://10.0.0.1/', 'https://192.168.1.1/', 'https://8.8.8.8/', 'https://8.8.8.8./', 'https://[2606:4700::1111]/', 'https://router/', 'https://printer.local/', 'https://nas.lan/', 'https://box.home.arpa/', 'https://x.internal/', 'https://user:pass@one.example.com/']
      for (const url of urls) assert.equal(await hook(t, 'dispatchIn', main, 'address.preconnect', { url }), false, url)
      const log = (await hook(t, 'preconnects')).slice(from)
      assert.deepEqual(log.map((x) => x.refused), urls.map(() => 'address'))
      await sleep(500)
      assert.deepEqual(lines.slice(n), [])
    })
    await part('P6', 'only the row chosen by typing, each site once, 4 at most', async () => {
      const sites = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'].map((x) => `${x}.example.com`)
      // (an open tab's address is listed as the tab, not as a visit)
      for (const x of sites) await t.dispatch('tab.close', { id: await visit(t, at(x, '/zebra'), x + '/zebra'), force: true })
      await sleep(2200)
      const over = (code) => hook(t, 'overlayEvalIn', main, code)
      const bar = async (payload) => {
        await hook(t, 'dispatchIn', main, 'commandbar.open', payload)
        await until(() => over(`document.activeElement?.tagName === 'INPUT'`), 'the bar')
        return (await hook(t, 'preconnects')).length
      }
      const put = (text) => over(`document.querySelector('input').select(); document.execCommand('insertText', false, ${JSON.stringify(text)})`)
      const key = (k) => over(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true })), 1`)
      const since = async (n) => {
        await sleep(400)
        return (await hook(t, 'preconnects')).slice(n).filter((x) => !x.refused).map((x) => x.origin)
      }
      const rows = `[...document.querySelectorAll('[data-cmd-row][data-kind="history"]')]`
      const chosen = () => over(`document.querySelector('[data-cmd-row][data-selected="true"]')?.innerText ?? ''`)
      const shut = async () => {
        await hook(t, 'dispatchIn', main, 'commandbar.close', {})
        await sleep(2200)
      }
      // the mouse passes over every row: each is selected, none is connected to; an arrow key from there is typing again
      let n = await bar({ mode: 'new' })
      await put('zebra')
      await until(() => over(`${rows}.length === 5`), 'the history rows')
      await since(n)
      n = (await hook(t, 'preconnects')).length
      const count = await over(`${rows}.length`)
      for (let i = 0; i < count; i++) {
        const text = await over(`(() => { const r = ${rows}[${i}]; r.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return r.innerText })()`)
        await until(async () => (await chosen()) === text, 'the row under the mouse chosen')
        await sleep(120)
      }
      assert.deepEqual(await since(n), [], 'the mouse')
      await key('ArrowUp')
      const byKey = await since(n)
      assert.equal(byKey.length, 1, 'an arrow key')
      assert.ok((await chosen()).includes(new URL(byKey[0]).host))
      await key('ArrowDown')
      await key('ArrowUp')
      await sleep(2200)
      await key('ArrowDown')
      await key('ArrowUp')
      const all = await since(n)
      assert.equal(all.length, new Set(all).size, 'a site twice in one opening')
      await shut()
      // 4 sites per opening
      n = await bar({ mode: 'new' })
      const asked = []
      // (sites main refuses take none of the 4 places)
      for (const x of ['u1', 'u2', 'u3', 'u4', 'u5']) {
        await put(at(x + '.example.com'))
        assert.deepEqual(await since(n), [])
      }
      assert.deepEqual((await hook(t, 'preconnects')).slice(n).map((x) => x.refused), Array(5).fill('unknown'))
      for (const x of sites) {
        await put(at(x, '/zebra'))
        asked.push((await since(n)).length)
      }
      assert.deepEqual(asked, [1, 2, 3, 4, 4, 4])
      await shut()
      // the next opening starts over; the address the bar opens with is not typed
      n = await bar({ mode: 'new', query: at(sites[0], '/zebra') })
      assert.deepEqual(await since(n), [], 'the address the bar opened with')
      await put(at(sites[5], '/zebra'))
      assert.deepEqual(await since(n), ['https://' + sites[5]])
      await shut()
    })
    await part('P7', 'a row that comes to the top by itself connects to nothing', async () => {
      const url = at('three.example.com', '/quokka')
      const id = await visit(t, url, 'three.example.com/quokka')
      await js(t, url, `document.title = 'quokka wombat'; 1`)
      await titled(t, 'quokka wombat')
      await visit(t, at('one.example.com', '/front'), 'one.example.com/front')
      const over = (code) => hook(t, 'overlayEvalIn', main, code)
      const top = () => over(`document.querySelector('[data-cmd-row][data-selected="true"]')?.dataset.kind ?? ''`)
      const put = (text) => over(`document.querySelector('input').select(); document.execCommand('insertText', false, ${JSON.stringify(text)})`)
      await hook(t, 'dispatchIn', main, 'commandbar.open', { mode: 'new' })
      await until(() => over(`document.activeElement?.tagName === 'INPUT'`), 'the bar')
      const n = (await hook(t, 'preconnects')).length
      const asks = async () => (await hook(t, 'preconnects')).slice(n)
      await put('wombat')
      await until(async () => (await top()) === 'tab', 'the tab on top')
      await sleep(400)
      assert.deepEqual(await asks(), [])
      await js(t, url, `document.title = 'nothing'; 1`)
      await until(async () => (await top()) === 'search', 'the web search on top')
      await sleep(500)
      // (asks a rule on the address refused are listed too; those refused by the 2 s limit are not)
      assert.deepEqual(await asks(), [], 'the page changed the top row')
      // the same row on top because of a key asks
      await put('wombats')
      await until(async () => (await asks()).length === 1, 'an ask for the typed search')
      await hook(t, 'dispatchIn', main, 'commandbar.close', {})
      await t.dispatch('tab.close', { id, force: true })
    })
    await part('L1', 'pressing a link connects to nothing ahead of the click', async () => {
      // the link's site is one the person has been to: the only kind a connection could ever be made to
      await visit(t, at('two.example.com'), 'two.example.com/')
      const from = at('three.example.com', '/from?to=' + at('two.example.com'))
      await visit(t, from, 'three.example.com/from')
      await sleep(2200)
      for (const button of ['left', 'middle']) {
        const r = await press(t, from, button, async () => {
          await js(t, from, `(() => { const a = document.getElementById('a'); a.focus(); for (const type of ['pointerdown', 'mousedown']) a.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 60, clientY: 60 })) })()`)
          await sleep(400)
        })
        assert.deepEqual(r, { hovered: [], pressed: [], asked: [], log: [] }, button)
      }
      // the page focuses an unseen link and the person presses blank space
      await js(t, from, `(() => { const a = document.getElementById('a'); a.blur(); a.style.cssText = 'inset:auto;left:-900px;top:0;width:9px;height:9px'; a.focus() })()`)
      await sleep(300)
      assert.deepEqual(await press(t, from, 'left'), { hovered: [], pressed: [], asked: [], log: [] }, 'blank space')
    })
  } finally {
    await t.close()
  }
}

if (!only.length || only.some((x) => /^S/.test(x))) {
  const t = await start()
  try {
    const main = (await t.state()).windows[0].id
    await visit(t, at('one.example.com'), 'one.example.com/')
    await part('S1', 'one blank page is kept ready and the next new tab uses it', async () => {
      const s = await spare(t)
      assert.equal(s.url, 'about:blank')
      assert.equal(s.partition, await hook(t, 'partitionOf', main))
      const st = await t.state()
      assert.ok(!st.items.some((i) => i.url === 'about:blank'), 'no tab lists it')
      await visit(t, at('two.example.com'), 'two.example.com/')
      const c = await contentsOf(t, at('two.example.com'))
      assert.deepEqual([c.id, c.pid], [s.id, s.pid])
      // the next one is another page in another process
      const n = await spare(t)
      assert.ok(n.id !== s.id && n.pid !== s.pid)
    })
    await part('S2', 'a tab made from it is like any other', async () => {
      const c = await contentsOf(t, at('two.example.com'))
      assert.deepEqual([c.entries, c.back], [1, false])
      assert.deepEqual((await js(t, at('two.example.com'), 'window.early')).slice(1), ['undefined', 'undefined', ''])
      assert.equal(await js(t, at('two.example.com'), 'history.length'), 1)
      const st = await t.state()
      const id = st.windows[0].activeItemId
      assert.equal(st.windows[0].tabs[id].canGoBack, false)
      // the same preferences and process flags as a tab made on the spot (the first one)
      const flags = (pid) => execFileSync('ps', ['-o', 'args=', '-p', String(pid)]).toString().split(' --').slice(1).map((x) => x.trim()).filter((x) => !/^(renderer-client-id|launch-time-ticks|trace-process-track-uuid|seatbelt-client|field-trial-handle|time-ticks-at-unix-epoch)/.test(x)).sort()
      const first = await contentsOf(t, at('one.example.com'))
      assert.deepEqual(c.prefs, first.prefs)
      assert.deepEqual(flags(c.pid), flags(first.pid))
      await t.dispatch('tab.navigate', { url: at('two.example.com', '/next') })
      await titled(t, 'two.example.com/next')
      await t.dispatch('tab.back', {})
      await until(() => contentsOf(t, at('two.example.com')), 'Back')
      assert.equal(await js(t, at('two.example.com'), 'history.length'), 2)
      assert.equal((await contentsOf(t, at('two.example.com'))).back, false)
    })
    await part('S3', 'never for a private window or another profile', async () => {
      const s = await spare(t)
      await t.dispatch('window.newIncognito', {})
      const priv = (await t.waitFor((x) => x.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
      const url = at('three.example.com', '/private')
      await hook(t, 'dispatchIn', priv, 'tab.new', { url })
      const c = await until(() => contentsOf(t, url), 'the private page')
      assert.notEqual(c.id, s.id)
      // nothing is kept ready for the private window's own session
      await sleep(1500)
      const now = await hook(t, 'sparePage')
      assert.ok(!now || now.partition === s.partition)
      await hook(t, 'dispatchIn', priv, 'window.close', {})
      await t.waitFor((x) => !x.windows.some((w) => w.incognito), 'the private window closed')
      await t.dispatch('profile.new', { name: 'Other' })
      const other = (await t.waitFor((x) => x.profiles.some((p) => p.name === 'Other'), 'a second profile')).profiles.find((p) => p.name === 'Other').id
      const home = (await t.state()).windows[0].activeSpaceId
      await t.dispatch('settings.set', { spacesEnabled: true })
      const space = await t.dispatch('space.new', { name: 'Other', profileId: other, activate: false })
      const before = await spare(t)
      await t.dispatch('tab.new', { url: at('four.example.com', '/other'), spaceId: space })
      const o = await until(() => contentsOf(t, at('four.example.com', '/other')), 'the other profile’s page')
      assert.notEqual(o.id, before.id)
      // the one kept from here on is for the profile in front, and it goes with that profile
      const own = await until(async () => {
        const x = await hook(t, 'sparePage')
        return x && x.partition !== s.partition ? x : null
      }, 'a spare page of the other profile')
      assert.equal(own.partition, await hook(t, 'partitionOf', main))
      await t.dispatch('space.switch', { id: home })
      await t.dispatch('profile.delete', { id: other })
      await t.waitFor((x) => !x.profiles.some((p) => p.id === other), 'the profile deleted')
      const left = await hook(t, 'sparePage')
      assert.ok(!left || left.partition !== own.partition)
    })
    await part('S4', 'one whose process died is not used', async () => {
      await visit(t, at('one.example.com', '/four'), 'one.example.com/four')
      const s = await spare(t)
      process.kill(s.pid, 'SIGKILL')
      // a tab opened in the very moment it dies, and one opened once swyr knows
      await visit(t, at('one.example.com', '/during'), 'one.example.com/during')
      const n = await spare(t)
      process.kill(n.pid, 'SIGKILL')
      await until(async () => (await hook(t, 'sparePage'))?.id !== n.id, 'the dead spare page gone')
      await visit(t, at('one.example.com', '/after'), 'one.example.com/after')
      assert.notEqual((await contentsOf(t, at('one.example.com', '/after'))).id, n.id)
    })
    await part('S5', 'a download as its first address leaves the new tab page', async () => {
      const s = await spare(t)
      const id = await t.dispatch('tab.new', { url: at('one.example.com', '/file') })
      const st = await t.waitFor((x) => x.items.find((i) => i.id === id)?.url.startsWith('swyr://newtab'), 'the new tab page')
      assert.ok(!st.items.some((i) => i.url === 'about:blank'))
      assert.equal((await until(() => contentsOf(t, 'swyr://newtab/').then((x) => x ?? contentsOf(t, 'swyr://newtab')), 'its page')).id, s.id)
    })
    await part('S6', 'a reload or a new address before its first page', async () => {
      await spare(t)
      await t.dispatch('tab.new', { url: at('one.example.com', '/slow') })
      await until(() => held.length, 'the slow request')
      await t.dispatch('tab.reload', {})
      await sleep(300)
      for (const send of held.splice(0)) send()
      await until(async () => {
        for (const send of held.splice(0)) send()
        return (await contentsOf(t, at('one.example.com', '/slow')))?.entries === 1
      }, 'the slow page')
      await titled(t, 'one.example.com/slow')
      await spare(t)
      await t.dispatch('tab.new', { url: at('two.example.com', '/slow') })
      await until(() => held.length, 'the slow request')
      await t.dispatch('tab.navigate', { url: at('two.example.com', '/instead') })
      await titled(t, 'two.example.com/instead')
      const c = await contentsOf(t, at('two.example.com', '/instead'))
      assert.deepEqual([c.entries, c.back], [1, false])
      for (const send of held.splice(0)) send()
    })
    await part('S7', 'an unloaded tab comes back with its history', async () => {
      const id = await visit(t, at('three.example.com', '/a'), 'three.example.com/a')
      await t.dispatch('tab.navigate', { url: at('three.example.com', '/b') })
      await titled(t, 'three.example.com/b')
      for (let i = 0; i < 6; i++) await visit(t, at('four.example.com', '/n' + i), 'four.example.com/n' + i)
      await t.waitFor((s) => !s.windows[0].loaded.includes(id), 'the tab unloaded')
      await spare(t)
      await t.dispatch('tab.activate', { id })
      const c = await until(() => contentsOf(t, at('three.example.com', '/b')), 'the tab again')
      assert.deepEqual([c.entries, c.back], [2, true])
    })
    /** a tab sent to url, made from the spare page or on the spot; its item and page ids */
    const openAs = async (kind, url) => {
      const s = await spare(t)
      if (kind === 'spare') return { item: await t.dispatch('tab.new', { url }), wc: s.id }
      // the spare page goes to another tab, and the next one is not ready yet
      await t.dispatch('tab.new', { url: at('four.example.com', '/filler') })
      const ids = () => t.app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.id))
      const before = await ids()
      const item = await t.dispatch('tab.new', { url })
      const made = (await ids()).filter((x) => !before.includes(x))
      assert.equal(made.length, 1, 'one page made for the tab')
      return { item, wc: made[0] }
    }
    const urlOf = async (item) => (await t.state()).items.find((i) => i.id === item)?.url
    const count = (u) => requests.filter((r) => r === u).length
    await part('S8', 'a first load without a page keeps the address, and a reload loads it', async () => {
      for (const kind of ['spare', 'fresh']) {
        for (const [how, reload] of [['stop', 'tab.reload'], ['stophard', 'tab.hardReload'], ['empty', 'tab.reload'], ['app', 'tab.reload']]) {
          const label = `${kind} ${how}`
          const path_ = `/${how}-${kind}`
          const url = at('three.example.com', path_)
          const { item, wc } = await openAs(kind, url)
          await until(() => count('three.example.com' + path_) === 1, label + ': the first request')
          if (how.startsWith('stop')) await t.dispatch('tab.stop', {})
          const page = () => t.app.evaluate(({ webContents }, i) => ({ loading: webContents.fromId(i).isLoading(), url: webContents.fromId(i).getURL() }), wc)
          await until(async () => !(await page()).loading, label + ': the load ended')
          await sleep(300)
          assert.equal((await page()).url, kind === 'spare' ? 'about:blank' : '', label)
          assert.equal(await urlOf(item), url, label + ': the address after the load ended')
          // what an extension's debugger may do: the engine's own reload, not swyr's
          await t.app.evaluate(({ webContents }, i) => webContents.fromId(i).reload(), wc)
          await sleep(300)
          assert.equal(await urlOf(item), url, label + ': the address after the blank page reloaded')
          const n = count('three.example.com' + path_)
          await t.dispatch(reload, {})
          await titled(t, 'three.example.com' + path_)
          assert.equal(count('three.example.com' + path_), n + 1, label + ': one request for the reload')
          assert.equal(await urlOf(item), url, label + ': the address after the reload')
          const c = await contentsOf(t, url)
          assert.deepEqual([c.id, c.entries, c.back], [wc, 1, false], label)
          assert.ok(!(await t.state()).items.some((i) => i.url === 'about:blank'), label)
        }
      }
    })
    await part('S9', 'a tab that has shown nothing answers as an empty one', async () => {
      // the copied address is read from the command's answer: the Mac's own clipboard is left alone
      await t.app.evaluate(({ clipboard }) => void (clipboard.writeText = () => undefined))
      const said = {}
      for (const kind of ['spare', 'fresh']) {
        const url = at('three.example.com', '/stop-ask-' + kind)
        const { item } = await openAs(kind, url)
        await until(() => count('three.example.com/stop-ask-' + kind) === 1, 'the request')
        await t.dispatch('tab.stop', {})
        await sleep(300)
        said[kind] = {
          source: await t.dispatch('page.viewSource', {}),
          replaced: await t.dispatch('find.replace', { query: 'a', replacement: 'b' }),
          jumped: await t.dispatch('page.jumpToSelection', {}),
          markdown: (await t.dispatch('page.copyUrlMarkdown', {})).endsWith(`](${url})`)
        }
        // unloaded and selected again it loads its address: no history of a blank page was kept for it
        for (let i = 0; i < 6; i++) await visit(t, at('four.example.com', `/${kind}${i}`), `four.example.com/${kind}${i}`)
        await t.waitFor((s) => !s.windows[0].loaded.includes(item), 'the tab unloaded')
        assert.equal(await urlOf(item), url)
        await t.dispatch('tab.activate', { id: item })
        const c = await until(() => contentsOf(t, url), 'the tab again')
        assert.deepEqual([c.entries, c.back], [1, false])
      }
      assert.deepEqual(said.spare, said.fresh)
      assert.deepEqual(said.spare, { source: false, replaced: 0, jumped: false, markdown: true })
    })
    await part('S10', 'going back at once never reaches the blank page', async () => {
      for (const kind of ['spare', 'fresh']) {
        const url = at(kind === 'spare' ? 'one.example.com' : 'two.example.com', '/goback')
        const { item, wc } = await openAs(kind, url)
        await titled(t, `${kind === 'spare' ? 'one' : 'two'}.example.com/goback`)
        await sleep(500)
        const c = await contentsOf(t, url)
        assert.deepEqual([c.id, c.entries, c.back], [wc, 1, false], kind)
        assert.equal(await js(t, url, 'history.length'), 1, kind)
        assert.equal(await urlOf(item), url)
      }
    })
    await part('S11', 'the button of an extension grants nothing before the first page came', async () => {
      const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-activetab') })
      await t.app.evaluate(async ({ session, BrowserWindow }, [part, id]) => {
        const win = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await win.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis.__feelDriver = win
      }, [await hook(t, 'partitionOf', main), ext.id])
      const capture = () => t.app.evaluate(() => globalThis.__feelDriver.webContents.executeJavaScript(`chrome.runtime.sendMessage({ type: 'capture' })`, true))
      try {
        await visit(t, at('one.example.com', '/granted'), 'one.example.com/granted')
        assert.equal(await t.dispatch('extensions.openPopup', { id: ext.id }), true)
        assert.deepEqual(await capture(), { ok: true }, 'a page that came: the button grants it')
        for (const kind of ['spare', 'fresh']) {
          await openAs(kind, at('three.example.com', '/stop-grant-' + kind))
          await until(() => count('three.example.com/stop-grant-' + kind) === 1, 'the request')
          assert.equal(await t.dispatch('extensions.openPopup', { id: ext.id }), true, kind)
          assert.match((await capture()).error ?? '', /Cannot access contents/, kind)
          await t.dispatch('tab.stop', {})
        }
      } finally {
        await t.app.evaluate(() => globalThis.__feelDriver.destroy())
        await t.dispatch('extensions.remove', { id: ext.id }).catch(() => {})
      }
    })
  } finally {
    await t.close()
  }
}
server.closeAllConnections()
server.close()
plain.closeAllConnections()
plain.close()
if (failed.length) {
  console.log('feel41 FAILED:', failed.join(', '))
  process.exit(1)
}
console.log('feel41 passed')
process.exit(process.exitCode ?? 0)
