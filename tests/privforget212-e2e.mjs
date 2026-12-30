// What a private window was told, once it has closed (BUGS.md rows 2959 to 2961). One hidden launch with a temporary
// profile and folder, local servers only (their names are mapped to this Mac), a stand-in client certificate request.
// Each of the nine kinds of answer below is given for a site of its own, in a regular window and in a private one:
//   certificate (a warning passed)   client (a client certificate chosen)   http (Continue on the "no secure connection"
//   notice)   permission (the camera)   frame (the camera in a frame of another site)   quiet (a question that ran out of
//   time)   appLink   ads (allowed on the site)   style
//   G1  an open private window keeps its own answers
//   A1 to A9  one kind each: once the private window has closed, nothing kept for its session names the site. The app
//       still holds that session: had it been collected, its answers would be gone without being dropped
//   G2  the next private window asks for all of them again
//   G3  with two windows on one private space, closing one leaves the other its answers
//   G7  with two private windows opened on their own, each with a session of its own, closing one leaves the other its
//       answers
//   G4  the regular window's answers still hold after the private windows closed
//   B1  Save Link As in a private window, not answered yet: a regular download of the address does not ask where to save
//   B2  and the private window's own download still does
//   B3  after the private window closed, its address is not kept
//   B4  and a regular download of it does not ask
//   B5  the address of a Save Link As whose download did not start within a minute is not kept
//   G5  Save Link As asks, and its address is not kept once the download has started
//   C1  outside of test runs the log of save panels, which is for tests, stays empty: for a panel shown and for one refused
//   G6  in a test run the log has them
// "Kept" is read by a module loaded before the app (probe.cjs below): it notes the maps the app fills by session, and
// those with the test's link addresses in them. For B5 it shortens the wait of a minute and moves the clock. For C1 the
// app's own handler of a download runs as outside of a test run, with a stand-in for the system's save panel.
// PRIVFORGET212_ONLY=A,B,C runs only those groups; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('privforget212', 6)
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_TEST_HOST_RULES = 'MAP *.swyr.test 127.0.0.1,MAP *.example.com 127.0.0.1'
process.env.SWYR_PROMPT_TIMEOUT_MS = '2500'
delete process.env.SWYR_TEST_TRUST_CERT

const only = (process.env.PRIVFORGET212_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const group = (g) => !only.length || only.includes(g)
const failed = []
async function part(name, fn) {
  try {
    await fn()
    console.log('privforget212: PASS', name)
  } catch (err) {
    console.log('privforget212: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failed.push(name)
  }
}
async function until(get, ok, label, ms = 12000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(60)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

const work = tmpDir('swyr-privforget212-')
const files = path.join(work, 'files')
fs.mkdirSync(files)
const [key, crt] = [path.join(work, 'a.key'), path.join(work, 'a.crt')]
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=bad.swyr.test', '-addext', 'subjectAltName=DNS:bad.swyr.test'], { stdio: 'ignore' })

const probe = path.join(work, 'probe.cjs')
fs.writeFileSync(
  probe,
  `const bySession = new Set(), links = new Set()
const weakSet = WeakMap.prototype.set, mapSet = Map.prototype.set, timer = globalThis.setTimeout, now = Date.now
WeakMap.prototype.set = function (k, v) {
  if (k?.constructor?.name === 'Session') bySession.add(this)
  return weakSet.call(this, k, v)
}
Map.prototype.set = function (k, v) {
  if (typeof k === 'string' && typeof v === 'number' && k.includes('/link-')) links.add(new WeakRef(this))
  return mapSet.call(this, k, v)
}
const texts = (v, depth = 0) => {
  if (typeof v === 'string') return [v]
  if (!v || typeof v !== 'object' || depth > 6) return []
  const inner = v instanceof Map ? [...v].flat() : v instanceof Set ? [...v] : Array.isArray(v) ? v : Object.getPrototypeOf(v) === Object.prototype ? Object.entries(v).flat() : []
  return inner.flatMap((x) => texts(x, depth + 1))
}
// the record of the sites seen in a session (privacy/BrowsingData.ts) is none of the answers: told apart by its shape
const isSeen = (v) => v?.origins instanceof Map && v.cookies instanceof Map
const holding = (ses, site, seen) => [...bySession].map((m) => m.get(ses)).filter((v) => isSeen(v) === seen && texts(v).some((x) => x.includes(site))).length
require('node:v8').setFlagsFromString('--expose-gc')
const gc = require('node:vm').runInNewContext('gc')
const collect = async () => {
  for (let i = 0; i < 4; i++) {
    gc()
    await new Promise((r) => timer(r, 20))
  }
}
globalThis.setTimeout = Object.assign((fn, ms, ...a) => timer(fn, globalThis.__probe.short && ms >= 60000 && ms <= 61000 ? 300 : ms, ...a), timer)
Date.now = () => now() + globalThis.__probe.later
globalThis.__probe = {
  short: false,
  later: 0,
  kept: (ses, site) => holding(ses, site, false),
  seen: (ses, site) => holding(ses, site, true),
  collect,
  async links(name) {
    await collect()
    return [...new Set([...links].map((r) => r.deref()))].flatMap((m) => [...(m?.keys() ?? [])]).filter((k) => typeof k === 'string' && k.includes(name)).length
  }
}
`
)

const waiting = []
const server = http.createServer((req, res) => {
  const [, kind, name = ''] = new URL(req.url, 'http://x').pathname.split('/')
  const file = () => {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` })
    res.end('all of ' + name)
  }
  if (kind === 'file') return file()
  // nothing until the test lets it go
  if (kind === 'wait') return void waiting.push(file)
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  if (kind === 'top') return res.end(`<!doctype html><title>top</title><iframe allow="camera" src="${at('framed.localhost', '/cam')}"></iframe>`)
  res.end(`<!doctype html><title>${kind}</title><script>window.cam = () => { window.r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); window.r = 'ok' }, (e) => { window.r = e.name }) }</script>`)
})
const secure = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (_q, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>secret</title>')
})
for (const s of [server, secure]) await new Promise((r) => s.listen(0, '127.0.0.1', r))
const { port } = server.address()
const at = (host, p) => `http://${host}:${port}${p}`
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${port}:${secure.address().port}`

const t = await launch({ require: [probe] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const run = (w, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(...a), [w, command, payload])
const windowOf = async (w) => (await t.state()).windows.find((x) => x.id === w)
const titleOf = async (id) => (await t.state()).items.find((i) => i.id === id)?.title
async function open(w, url, title) {
  const id = await run(w, 'tab.new', { url })
  if (title) await until(async () => (await titleOf(id)) === title && !(await windowOf(w)).tabs[id]?.loading, Boolean, `${title} at ${url}`)
  return id
}
const closeTab = (w, id) => run(w, 'tab.close', { id, force: true })
const newPrivate = async () => {
  const id = await t.dispatch('window.newIncognito')
  await until(() => windowOf(id), Boolean, 'the private window')
  return id
}
const closeWindow = async (w) => {
  await run(w, 'window.close').catch(() => undefined)
  await until(() => windowOf(w), (x) => !x, 'the window closed')
}
const noPrivate = () => until(async () => (await t.state()).profiles.some((p) => p.incognito), (x) => !x, 'the private profile is gone')
const partitionOf = (w) => ev((_e, id) => globalThis.__swyr.partitionOf(id), w)
/** a script in the page whose address starts with url (one such page is open at a time), or in the frame at `frame` in it */
const inPage = (url, js, frame) =>
  ev(({ webContents }, [u, c, f]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    return (f ? wc?.mainFrame.framesInSubtree.find((x) => x.url === f) : wc)?.executeJavaScript(c, true) ?? null
  }, [url, js, frame])
const ERROR = 'swyr://error'

/** the camera asked for in the page at url (or its frame): whether the window asked, and it is allowed */
async function camera(w, url, title, frame) {
  const id = await open(w, url, title)
  await until(() => inPage(url, 'typeof cam', frame), (x) => x === 'function', 'the page')
  await inPage(url, 'cam(); 1', frame)
  const p = await until(async () => {
    const o = (await windowOf(w)).overlay
    return o?.kind === 'permission' ? o : (await inPage(url, 'r', frame)) === 'ok' ? 'ok' : null
  }, Boolean, 'the camera or its question')
  if (p !== 'ok') {
    assert.equal(p.permission, 'camera')
    await run(w, 'permission.respond', { allow: true, promptId: p.promptId })
    await until(() => inPage(url, 'r', frame), (x) => x === 'ok', 'the camera')
  }
  await closeTab(w, id)
  return p !== 'ok'
}
/** a page that stands behind a warning: passes it when it comes, by the buttons in turn; whether it came */
async function warned(w, url, title, buttons) {
  const id = await open(w, url)
  const find = (name) => `document.querySelector('[data-testid="${name}"]')`
  const how = await until(async () => ((await titleOf(id)) === title ? 'loaded' : inPage(ERROR, `${find(buttons[0])} ? 'asked' : null`)), Boolean, 'the page or its warning')
  if (how === 'asked') {
    for (const b of buttons) {
      await until(() => inPage(ERROR, `Boolean(${find(b)})`), Boolean, b)
      await inPage(ERROR, `${find(b)}.click(); 1`)
    }
    await until(() => titleOf(id), (x) => x === title, 'the page after the warning')
  }
  await closeTab(w, id)
  return how === 'asked'
}
/** each: whether the window asked (or did not have the answer), and it is answered now; the site the answer is for */
const kinds = {
  certificate: ['bad.swyr.test', (w) => warned(w, `https://bad.swyr.test:${secure.address().port}/secret`, 'secret', ['cert-advanced', 'cert-proceed'])],
  client: ['client.swyr.test', async (w, site) => {
    // the request as the engine hands it over: a real one needs a certificate in the keychain
    const id = await open(w, at(site, '/client'), 'client')
    const how = await ev(async ({ app, webContents }, [page, url]) => {
      globalThis.__swyr.clientCertAnswers([0])
      const wc = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === page)
      const who = { commonName: 'Ann', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
      const cert = { data: '', fingerprint: 'sha256/privforget212', serialNumber: '1', subjectName: 'Ann', issuerName: 'Test CA', validStart: 0, validExpiry: 2000000000, subject: who, issuer: who }
      const picked = await new Promise((done) => app.emit('select-client-certificate', { preventDefault() {} }, wc, url, [cert], done))
      return picked ? globalThis.__swyr.clientCertLog().at(-1).how : 'none'
    }, [at(site, '/client'), `https://${site}:1/`])
    assert.match(how, /^(asked|remembered)$/)
    await closeTab(w, id)
    return how === 'asked'
  }],
  http: ['plain.example.com', (w, site) => warned(w, at(site, '/plain'), 'plain', ['https-first-continue'])],
  permission: ['perm.localhost', (w, site) => camera(w, at(site, '/camera'), 'camera')],
  frame: ['framed.localhost', (w, site) => camera(w, at('127.0.0.1', '/top'), 'top', at(site, '/cam'))],
  quiet: ['quiet.localhost', async (w, site) => {
    const url = at(site, '/notify')
    const id = await open(w, url, 'notify')
    await inPage(url, `window.r = 'pending'; Notification.requestPermission().then((x) => (window.r = x)); 1`)
    let asked = false
    const end = await until(async () => {
      asked ||= (await windowOf(w)).overlay?.kind === 'permission'
      const r = await inPage(url, 'window.r')
      return r === 'pending' ? null : r
    }, Boolean, 'the end of the question')
    assert.notEqual(end, 'granted')
    await closeTab(w, id)
    return asked
  }],
  // the last three are set by the command behind the switch, not asked for by the page
  appLink: ['app.localhost', async (w, site) => {
    const [origin, scheme] = [at(site, ''), 'mailto']
    const had = await run(w, 'siteSettings.setAppLink', { origin, scheme: 'tel', value: null })
    await run(w, 'siteSettings.setAppLink', { origin, scheme, value: 'allow' })
    return had[scheme] !== 'allow'
  }],
  ads: ['ads.localhost', async (w, site) => {
    const id = await open(w, at(site, '/ads'), 'ads')
    const had = (await run(w, 'siteSettings.info')).adblockAllowed
    if (!had) await run(w, 'siteSettings.setAdblock', { allow: true })
    await closeTab(w, id)
    return !had
  }],
  style: ['style.localhost', async (w, site) => {
    const had = (await run(w, 'style.list')).some((s) => s.hostPattern === site)
    if (!had) await run(w, 'style.save', { hostPattern: site, css: 'p{color:red}' })
    return !had
  }]
}
const names = Object.keys(kinds)
/** a regular window's list of sites ads are allowed on and its styles hold in private windows too: it has sites of its own */
const askAll = async (w) => {
  const own = (await windowOf(w)).incognito ? '' : 'saved-'
  const out = {}
  for (const k of names) out[k] = await kinds[k][1](w, k === 'ads' || k === 'style' ? own + kinds[k][0] : kinds[k][0]).catch((err) => String(err.message))
  return out
}
const all = (asked) => Object.fromEntries(names.map((k) => [k, asked]))
const kept = (partition, what = 'kept') =>
  ev(({ session }, [p, sites, name]) => {
    const ses = session.fromPartition(p)
    return Object.fromEntries(sites.map(([k, site]) => [k, globalThis.__probe[name](ses, site)]))
  }, [partition, names.map((k) => [k, kinds[k][0]]), what])

const rows = async () => (await t.state()).downloads
const rowOf = (name, private_) => until(async () => (await rows()).find((d) => d.url.endsWith(name) && Boolean(d.incognito) === private_), (d) => d?.state === 'completed', `${name} downloaded`)
const links = (name) => ev((_e, n) => globalThis.__probe.links(n), name)
const page = (w) => ev((_e, u) => _e.webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u).id, at('127.0.0.1', `/from${w}`))
/** Save Link As in the menu of a link on the window's page */
async function saveLinkAs(w, url) {
  await ev(({ webContents }, [id, link]) => webContents.fromId(id).emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: link, srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} }), [await page(w), url])
  assert.equal(await run(w, 'contextMenu.click', { label: 'Save Link As…' }), true)
}
const download = async (w, url) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [await page(w), url])
const asksServer = (n) => until(() => waiting.length, (x) => x === n, `${n} requests wait`)
const letGo = () => waiting.splice(0).forEach((f) => f())

try {
  const regular = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
  await t.dispatch('settings.set', { downloadDirectory: files, askDownloadLocation: false })

  if (group('A')) {
    assert.deepEqual(await askAll(regular), all(true), 'the regular window is asked at first')
    const first = await newPrivate()
    await part('G1 an open private window keeps its own answers', async () => {
      assert.deepEqual([await askAll(first), await askAll(first)], [all(true), all(false)])
    })
    await open(first, at('127.0.0.1', '/last'), 'last')
    const partition = await partitionOf(first)
    // the app holds the session itself: a mark on it is still there after a collection. A session made anew for the name
    // would have no mark and nothing kept, and the A steps would pass for no reason
    await ev(({ session }, p) => void (session.fromPartition(p).marked = true), partition)
    const before = await kept(partition)
    await closeWindow(first)
    await noPrivate()
    await sleep(500)
    await ev(() => globalThis.__probe.collect())
    const after = await kept(partition)
    const held = await ev(({ session }, p) => session.fromPartition(p).marked === true, partition)
    console.log('privforget212: kept before and after the close:', JSON.stringify(before), JSON.stringify(after))
    console.log('privforget212: in the record of the sites seen, after the close:', JSON.stringify(await kept(partition, 'seen')))
    for (const [i, k] of names.entries()) {
      await part(`A${i + 1} ${k}: nothing kept for a closed private window names the site`, async () => {
        assert.equal(held, true, 'the closed session was collected: this step shows nothing')
        assert.ok(before[k] > 0, 'the answer was not kept while the window was open')
        assert.equal(after[k], 0, 'places that still name the site')
      })
    }
    const second = await newPrivate()
    await part('G2 the next private window asks again', async () => {
      await open(second, at('127.0.0.1', '/last'), 'last')
      assert.notEqual(await partitionOf(second), partition, 'a session of its own')
      assert.deepEqual(await askAll(second), all(true))
    })
    await part('G3 closing one of two windows on a private space leaves the other its answers', async () => {
      const other = await run(second, 'window.new', {})
      await until(() => windowOf(other), (w) => w?.incognito === true, 'a second private window')
      await open(other, at('127.0.0.1', '/last'), 'last')
      assert.equal(await partitionOf(other), await partitionOf(second), 'they share a session')
      await closeWindow(second)
      assert.deepEqual(await askAll(other), all(false))
      await closeWindow(other)
      await noPrivate()
    })
    await part('G7 closing one of two private windows with sessions of their own leaves the other its answers', async () => {
      const [one, two] = [await newPrivate(), await newPrivate()]
      for (const w of [one, two]) await open(w, at('127.0.0.1', '/last'), 'last')
      assert.notEqual(await partitionOf(one), await partitionOf(two), 'a session each')
      assert.deepEqual([await askAll(one), await askAll(two)], [all(true), all(true)])
      await closeWindow(one)
      await until(async () => (await t.state()).profiles.filter((p) => p.incognito).length, (n) => n === 1, 'one private profile is left')
      await sleep(500)
      assert.deepEqual(await askAll(two), all(false))
      await closeWindow(two)
      await noPrivate()
    })
    await part('G4 the answers of the regular window still hold', async () => {
      assert.deepEqual(await askAll(regular), all(false))
    })
  }

  await open(regular, at('127.0.0.1', `/from${regular}`), `from${regular}`)

  if (group('B')) {
    const priv = await newPrivate()
    await open(priv, at('127.0.0.1', `/from${priv}`), `from${priv}`)
    const one = at('127.0.0.1', '/wait/link-one.bin')
    await saveLinkAs(priv, one)
    await asksServer(1)
    await download(regular, one)
    await asksServer(2)
    await part('B1 a regular download does not ask because of a Save Link As in a private window', async () => {
      waiting.pop()()
      assert.equal((await rowOf('link-one.bin', false)).saveAs, undefined)
    })
    await part('B2 the download of the private window still asks', async () => {
      letGo()
      assert.equal((await rowOf('link-one.bin', true)).saveAs, true)
    })
    letGo()
    const two = at('127.0.0.1', '/wait/link-two.bin')
    await saveLinkAs(priv, two)
    await asksServer(1)
    const had = await links('link-two')
    await closeWindow(priv)
    await noPrivate()
    await sleep(500)
    await part('B3 the address of a Save Link As is not kept once its private window has closed', async () => {
      assert.equal(had, 1, 'it was kept while the window was open')
      assert.equal(await links('link-two'), 0)
    })
    await part('B4 a regular download of it does not ask', async () => {
      letGo()
      await download(regular, two)
      await asksServer(1)
      letGo()
      assert.equal((await rowOf('link-two.bin', false)).saveAs, undefined)
    })
    await part('B5 the address of a Save Link As that did not start within a minute is not kept', async () => {
      await ev(() => void (globalThis.__probe.short = true))
      try {
        await saveLinkAs(regular, at('127.0.0.1', '/wait/link-three.bin'))
        await asksServer(1)
        assert.equal(await links('link-three'), 1)
        await ev(() => void (globalThis.__probe.later = 61_000))
        await saveLinkAs(regular, at('127.0.0.1', '/wait/link-four.bin'))
        await asksServer(2)
        await sleep(800)
        assert.deepEqual([await links('link-three'), await links('link-four')], [0, 1])
        letGo()
        assert.equal((await rowOf('link-three.bin', false)).saveAs, undefined, 'one that starts later does not ask, as before')
      } finally {
        await ev(() => void Object.assign(globalThis.__probe, { short: false, later: 0 }))
        letGo()
      }
    })
    await part('G5 Save Link As asks, and its address goes as the download starts', async () => {
      await saveLinkAs(regular, at('127.0.0.1', '/wait/link-five.bin'))
      await asksServer(1)
      letGo()
      assert.equal((await rowOf('link-five.bin', false)).saveAs, true)
      assert.equal(await links('link-five'), 0)
    })
  }

  if (group('C')) {
    const log = async (hold) => (await ev((_e, h) => globalThis.__swyr.savePanels(h), hold)).log
    await t.dispatch('settings.set', { askDownloadLocation: true })
    const idle = () => until(async () => {
      await ev(() => globalThis.__swyr.answerSavePanel(null))
      return (await rows()).filter((d) => d.state === 'progressing').length
    }, (n) => n === 0, 'nothing under way')
    const five = async (name) => {
      for (let i = 1; i <= 5; i++) {
        const seen = await ev(() => globalThis.__asked ?? 0)
        await download(regular, at('127.0.0.1', `/file/${name}-${i}.bin`))
        await until(() => ev(() => globalThis.__asked ?? 0), (n) => n === seen + 1, `${name}-${i} answered`)
      }
    }
    await ev(({ dialog, session }, partition) => {
      const ses = session.fromPartition(partition)
      const panel = (globalThis.__panel = { shown: 0, on: false, close: null })
      const standIn = () => {
        panel.shown++
        return new Promise((r) => (panel.close = () => r({ canceled: true, filePath: '' })))
      }
      dialog.showSaveDialog = standIn
      // only while the app's own listener runs, and only with the stand-in there: the system's panel is never shown
      ses.prependListener('will-download', () => {
        if (panel.on && dialog.showSaveDialog === standIn) delete process.env.SWYR_TEST
      })
      ses.on('will-download', () => {
        process.env.SWYR_TEST = '1'
        globalThis.__asked = (globalThis.__asked ?? 0) + 1
      })
    }, await partitionOf(regular))
    await part('C1 outside of test runs the log of save panels stays empty', async () => {
      const before = (await log()).length
      await ev(() => void (globalThis.__panel.on = true))
      await five('real')
      const made = (await rows()).filter((d) => /real-\d/.test(d.url)).length
      const shown = await ev(() => {
        globalThis.__panel.on = false
        return globalThis.__panel.shown
      })
      assert.deepEqual([shown, made], [1, 4], 'one panel is shown, three wait, the fifth is refused')
      const after = (await log()).slice(before)
      assert.deepEqual(after, [])
    })
    await ev(() => {
      globalThis.__panel.on = false
      globalThis.__panel.close?.()
    })
    await idle()
    await part('G6 in a test run the log has the panels and the refusal', async () => {
      const before = (await log(true)).length
      await five('test')
      const after = (await log()).slice(before)
      assert.deepEqual(after.map((x) => [path.basename(x.suggested), x.refused === true]), [1, 2, 3, 4, 5].map((i) => [`test-${i}.bin`, i === 5]))
      await idle()
      await log(false)
    })
  }
} catch (err) {
  console.log('privforget212: stopped:', String(err?.stack || err))
  failed.push('stopped: ' + err.message)
} finally {
  letGo()
  await t.close().catch((err) => failed.push(String(err.message)))
  for (const s of [server, secure]) {
    s.close()
    s.closeAllConnections()
  }
}
if (failed.length) {
  console.log(`privforget212: ${failed.length} failed`)
  for (const f of failed) console.log('  ' + f)
  process.exit(1)
}
console.log('privforget212: all passed')
