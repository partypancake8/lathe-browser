// Navigation that feels instant (BUGS rows 1200 and 1201), in hidden launches with temporary profiles against a local
// https server (every name resolves to this Mac; the one test certificate is trusted by its key).
//   P1  a site already visited is connected to while its address is typed: a TLS connection and no request
//   P2  nothing is opened for an address never visited, an http one, a site the blocker stops or a private window
//   P3  a favorite never visited is connected to; a visit removed from history no longer counts
//   P4  neither a web page nor one of swyr's own pages in a tab can ask for a connection
//   L1  a link is connected to at the press of the button on it, before the release; pointing at it, focusing it by
//       script and a press made by script open nothing
//   L2  nothing is opened for a pressed link to a site never visited, over http, blocked, or in a private window
//   S1  one blank page is kept ready, in the profile's own session; the next new tab uses it and its process
//   S2  a tab made from it is like any other: sandboxed, no Node, one history entry, no way Back to the blank page
//   S3  a private tab never gets it, and none is made for a private window; another profile's tab does not get it
//   S4  a spare page whose process died is not used; the tab opens all the same
//   S5  a tab from it whose address turns into a download shows the new tab page, never about:blank
//   S6  a reload and a new address asked for before its first page came load the right page
//   S7  a tab that was unloaded still comes back with its history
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
const names = ['one.test', 'two.test', 'three.test', 'four.test', 'fave.test', 'gone.test', 'new.test', 'ads.test', 'plain.test']
const dir = tmpDir('swyr-feel41-')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c'), '-days', '2', '-subj', '/CN=one.test', '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
const cert = fs.readFileSync(path.join(dir, 'c'), 'utf8')
process.env.SWYR_FEEL_SPKI = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
process.env.SWYR_TEST_HOST_RULES = 'MAP * 127.0.0.1'
process.env.SWYR_WARM_TABS = '4'
process.env.SWYR_RENDERER_LIMIT = '16'
fs.writeFileSync(path.join(dir, 'filters.txt'), '||ads.test^\n')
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
    res.end(`<!doctype html><title>${host}${url.pathname}</title><link rel="icon" href="data:,"><style>a{position:fixed;inset:0}</style><a id="a" href="${to || '#'}">link</a><script>window.early = [history.length, typeof process, typeof require, document.referrer]</script>`)
  }
  if (url.pathname === '/slow') held.push(send)
  else send()
}
const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k')), cert }, handler)
server.on('secureConnection', (s) => lines.push(s.servername))
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const plain = http.createServer(handler)
plain.on('connection', () => lines.push('http'))
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
const port = server.address().port
const at = (host, p = '/') => `https://${host}:${port}${p}`
const httpAt = (p = '/') => `http://plain.test:${plain.address().port}${p}`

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
async function press(t, from, before) {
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
  await input([{ type: 'mouseDown', x: 60, y: 60, button: 'left', clickCount: 1 }])
  await sleep(500)
  const pressed = lines.slice(n + hovered.length)
  const asked = requests.slice(r)
  const log = (await hook(t, 'preconnects')).slice(l)
  await input([{ type: 'mouseUp', x: 5000, y: 5000, button: 'left', clickCount: 1 }])
  await sleep(200)
  return { hovered, pressed, asked, log }
}

if (!only.length || only.some((x) => /^[PL]/.test(x))) {
  const t = await start()
  try {
    const main = (await t.state()).windows[0].id
    await visit(t, at('one.test'), 'one.test/')
    await visit(t, at('gone.test'), 'gone.test/')
    await visit(t, at('ads.test'), 'ads.test/')
    await visit(t, httpAt(), 'plain.test/')
    await sleep(2200)

    await part('P1', 'a visited site is connected to while typed, with no request', async () => {
      const r = await type(t, main, `https://one.test:${port}/private/path?q=typed`)
      assert.deepEqual(r.lines, ['one.test'])
      assert.deepEqual(r.requests, [])
      assert.deepEqual(r.log, [{ origin: `https://one.test:${port}`, from: 'address' }])
    })
    await part('P2', 'nothing for a new, http or blocked address, nor in a private window', async () => {
      let r = await type(t, main, at('new.test'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['unknown'])
      r = await type(t, main, httpAt())
      assert.deepEqual([r.lines, r.log], [[], []])
      r = await type(t, main, at('ads.test'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['blocked'])
      // a visited https address whose port was never visited is another origin
      r = await type(t, main, `https://one.test:${port + 1}/`)
      assert.deepEqual(r.log.map((x) => x.refused), ['unknown'])
      await t.dispatch('window.newIncognito', {})
      const priv = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
      r = await type(t, priv, at('one.test'))
      assert.deepEqual([r.lines, r.log], [[], []])
      // main refuses it too, should the bar ever ask
      assert.equal(await hook(t, 'dispatchIn', priv, 'address.preconnect', { url: at('one.test') }), false)
      assert.equal((await hook(t, 'preconnects')).at(-1).refused, 'private')
      await hook(t, 'dispatchIn', priv, 'window.close', {})
      await sleep(500)
    })
    await part('P3', 'a favorite counts, a visit removed from history does not', async () => {
      const id = await t.dispatch('tab.new', { url: at('fave.test'), section: 'favorites' })
      await titled(t, 'fave.test/')
      await t.dispatch('history.remove', { url: at('fave.test') })
      await t.dispatch('history.remove', { url: at('gone.test') })
      await sleep(2200)
      let r = await type(t, main, at('fave.test'))
      assert.deepEqual(r.lines, ['fave.test'])
      r = await type(t, main, at('gone.test'))
      assert.deepEqual(r.lines, [])
      assert.deepEqual(r.log.map((x) => x.refused), ['unknown'])
      await t.dispatch('tab.close', { id, force: true })
    })
    await part('P4', 'no page in a tab can ask for a connection', async () => {
      const n = (await hook(t, 'preconnects')).length
      await t.dispatch('tab.new', {})
      await until(() => contentsOf(t, 'swyr://newtab/').then((x) => x ?? contentsOf(t, 'swyr://newtab')), 'the new tab page')
      const said = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://newtab')).executeJavaScript(`window.swyr.invoke('address.preconnect', { url: ${JSON.stringify(u)} }).then((v) => 'ran ' + v, (e) => 'refused')`), at('one.test'))
      assert.equal(said, 'refused')
      assert.equal(await js(t, at('one.test'), 'typeof window.swyr'), 'undefined')
      assert.equal((await hook(t, 'preconnects')).length, n)
    })
    await part('L1', 'a link is connected to at the press, not before', async () => {
      await visit(t, at('two.test'), 'two.test/')
      const from = at('three.test', '/from?to=' + at('two.test'))
      await visit(t, from, 'three.test/from')
      await sleep(2200)
      const r = await press(t, from, async () => {
        await js(t, from, `(() => { const a = document.getElementById('a'); a.focus(); for (const type of ['pointerdown', 'mousedown']) a.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 60, clientY: 60 })) })()`)
        await sleep(400)
      })
      assert.deepEqual(r.hovered, [])
      assert.deepEqual(r.pressed, ['two.test'])
      assert.deepEqual(r.asked, [])
      assert.deepEqual(r.log, [{ origin: `https://two.test:${port}`, from: 'link' }])
    })
    await part('L2', 'nothing for a link to a new, http or blocked site, nor in a private window', async () => {
      for (const [to, why] of [[at('new.test'), 'unknown'], [httpAt(), 'scheme'], [at('ads.test'), 'blocked']]) {
        const from = at('three.test', `/${why}?to=${to}`)
        await visit(t, from, `three.test/${why}`)
        const r = await press(t, from)
        assert.deepEqual([r.hovered, r.pressed], [[], []], why)
        assert.deepEqual(r.log.map((x) => x.refused), [why])
      }
      await t.dispatch('window.newIncognito', {})
      const priv = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
      const from = at('three.test', '/priv?to=' + at('one.test'))
      await hook(t, 'dispatchIn', priv, 'tab.new', { url: from })
      await until(() => js(t, from, 'document.readyState === "complete"'), 'the private page')
      const r = await press(t, from)
      assert.deepEqual([r.hovered, r.pressed], [[], []])
      assert.deepEqual(r.log.map((x) => x.refused), ['private'])
      await hook(t, 'dispatchIn', priv, 'window.close', {})
    })
  } finally {
    await t.close()
  }
}

if (!only.length || only.some((x) => /^S/.test(x))) {
  const t = await start()
  try {
    const main = (await t.state()).windows[0].id
    await visit(t, at('one.test'), 'one.test/')
    await part('S1', 'one blank page is kept ready and the next new tab uses it', async () => {
      const s = await spare(t)
      assert.equal(s.url, 'about:blank')
      assert.equal(s.partition, await hook(t, 'partitionOf', main))
      const st = await t.state()
      assert.ok(!st.items.some((i) => i.url === 'about:blank'), 'no tab lists it')
      await visit(t, at('two.test'), 'two.test/')
      const c = await contentsOf(t, at('two.test'))
      assert.deepEqual([c.id, c.pid], [s.id, s.pid])
      // the next one is another page in another process
      const n = await spare(t)
      assert.ok(n.id !== s.id && n.pid !== s.pid)
    })
    await part('S2', 'a tab made from it is like any other', async () => {
      const c = await contentsOf(t, at('two.test'))
      assert.deepEqual([c.entries, c.back], [1, false])
      assert.deepEqual((await js(t, at('two.test'), 'window.early')).slice(1), ['undefined', 'undefined', ''])
      assert.equal(await js(t, at('two.test'), 'history.length'), 1)
      const st = await t.state()
      const id = st.windows[0].activeItemId
      assert.equal(st.windows[0].tabs[id].canGoBack, false)
      // the same preferences and process flags as a tab made on the spot (the first one)
      const flags = (pid) => execFileSync('ps', ['-o', 'args=', '-p', String(pid)]).toString().split(' --').slice(1).map((x) => x.trim()).filter((x) => !/^(renderer-client-id|launch-time-ticks|trace-process-track-uuid|seatbelt-client|field-trial-handle|time-ticks-at-unix-epoch)/.test(x)).sort()
      const first = await contentsOf(t, at('one.test'))
      assert.deepEqual(c.prefs, first.prefs)
      assert.deepEqual(flags(c.pid), flags(first.pid))
      await t.dispatch('tab.navigate', { url: at('two.test', '/next') })
      await titled(t, 'two.test/next')
      await t.dispatch('tab.back', {})
      await until(() => contentsOf(t, at('two.test')), 'Back')
      assert.equal(await js(t, at('two.test'), 'history.length'), 2)
      assert.equal((await contentsOf(t, at('two.test'))).back, false)
    })
    await part('S3', 'never for a private window or another profile', async () => {
      const s = await spare(t)
      await t.dispatch('window.newIncognito', {})
      const priv = (await t.waitFor((x) => x.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
      const url = at('three.test', '/private')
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
      const space = await t.dispatch('space.new', { name: 'Other', profileId: other, activate: false })
      const before = await spare(t)
      await t.dispatch('tab.new', { url: at('four.test', '/other'), spaceId: space })
      const o = await until(() => contentsOf(t, at('four.test', '/other')), 'the other profile’s page')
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
      await visit(t, at('one.test', '/four'), 'one.test/four')
      const s = await spare(t)
      process.kill(s.pid, 'SIGKILL')
      // a tab opened in the very moment it dies, and one opened once swyr knows
      await visit(t, at('one.test', '/during'), 'one.test/during')
      const n = await spare(t)
      process.kill(n.pid, 'SIGKILL')
      await until(async () => (await hook(t, 'sparePage'))?.id !== n.id, 'the dead spare page gone')
      await visit(t, at('one.test', '/after'), 'one.test/after')
      assert.notEqual((await contentsOf(t, at('one.test', '/after'))).id, n.id)
    })
    await part('S5', 'a download as its first address leaves the new tab page', async () => {
      const s = await spare(t)
      const id = await t.dispatch('tab.new', { url: at('one.test', '/file') })
      const st = await t.waitFor((x) => x.items.find((i) => i.id === id)?.url.startsWith('swyr://newtab'), 'the new tab page')
      assert.ok(!st.items.some((i) => i.url === 'about:blank'))
      assert.equal((await until(() => contentsOf(t, 'swyr://newtab/').then((x) => x ?? contentsOf(t, 'swyr://newtab')), 'its page')).id, s.id)
    })
    await part('S6', 'a reload or a new address before its first page', async () => {
      await spare(t)
      await t.dispatch('tab.new', { url: at('one.test', '/slow') })
      await until(() => held.length, 'the slow request')
      await t.dispatch('tab.reload', {})
      await sleep(300)
      for (const send of held.splice(0)) send()
      await until(async () => {
        for (const send of held.splice(0)) send()
        return (await contentsOf(t, at('one.test', '/slow')))?.entries === 1
      }, 'the slow page')
      await titled(t, 'one.test/slow')
      await spare(t)
      await t.dispatch('tab.new', { url: at('two.test', '/slow') })
      await until(() => held.length, 'the slow request')
      await t.dispatch('tab.navigate', { url: at('two.test', '/instead') })
      await titled(t, 'two.test/instead')
      const c = await contentsOf(t, at('two.test', '/instead'))
      assert.deepEqual([c.entries, c.back], [1, false])
      for (const send of held.splice(0)) send()
    })
    await part('S7', 'an unloaded tab comes back with its history', async () => {
      const id = await visit(t, at('three.test', '/a'), 'three.test/a')
      await t.dispatch('tab.navigate', { url: at('three.test', '/b') })
      await titled(t, 'three.test/b')
      for (let i = 0; i < 6; i++) await visit(t, at('four.test', '/n' + i), 'four.test/n' + i)
      await t.waitFor((s) => !s.windows[0].loaded.includes(id), 'the tab unloaded')
      await spare(t)
      await t.dispatch('tab.activate', { id })
      const c = await until(() => contentsOf(t, at('three.test', '/b')), 'the tab again')
      assert.deepEqual([c.entries, c.back], [2, true])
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
