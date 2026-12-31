// Extension API guards outside the permission gates, headless, with local test extensions (tests/fixtures/ext-misc:
// full with nativeMessaging, sidePanel, identity and favicon; bare with no permissions; stored, copied into a profile's
// store folder), local native hosts in a temp folder (SWYR_NATIVE_HOST_DIRS: the real host folders are never searched)
// and local servers only (test names map to 127.0.0.1 through SWYR_TEST_HOST_RULES):
//   M1 native messaging checks the caller like every other API: a caller naming another extension's id cannot send or
//      connect; a port answers only the context that opened it (disconnect or a reused id from elsewhere is ignored)
//   M2 native hosts end with their owner: one-shot messages time out, ports end when the page navigates or closes or the
//      extension unloads, a host that ignores its closed input is stopped, and writes to a host that never reads
//      are capped
//   M3 side panels are kept per window and profile: one profile's extension cannot close or take over another
//      profile's panel, and switching the window to another profile's space hides the panel and brings it back
//   M4 the favicon reader requests nothing on this machine or the local network: names that resolve there, single
//      label and local suffix names, other IPv4 notations, for the first request and for every redirect
//   M5 favicons above the byte, pixel or data: URL limits are refused
//   M6 a favicon that failed to load is tried again after a while
//   M7 identity.launchWebAuthFlow signs in with the calling extension's profile, never another profile or a
//      private window
//   M8 an extension in the store folder whose saved settings name no source gets no file access at startup
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import * as P from '../src/main/extensions/api/patterns.ts'

watchdog('ext-misc-e2e', 12)
process.env.SWYR_WARM_TABS = '8'
const work = tmpDir('swyr-ext-misc-')
const hostDir = path.join(work, 'hosts')
const pidDir = path.join(work, 'pids')
fs.mkdirSync(hostDir)
fs.mkdirSync(pidDir)
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
// test-only timings: a one-shot native message waits 2 s for its answer, a failed favicon is tried again after 1.5 s
process.env.SWYR_NATIVE_REPLY_TIMEOUT_MS = '2000'
process.env.SWYR_FAVICON_RETRY_MS = '1500'
process.env.SWYR_TEST_HOST_RULES = 'MAP public-a.test 127.0.0.1,MAP intranet 127.0.0.1,MAP printer.lan 127.0.0.1,MAP rebind.test 127.0.0.1'
// the favicon reader's own lookups of rebind.test: a public-looking documentation address first, this machine after
// (a name that changes its answer between the check and the request); a connection to the documentation range is
// refused before it leaves the machine in test runs
process.env.SWYR_TEST_FAVICON_DNS = JSON.stringify({ 'rebind.test': ['192.0.2.10', '127.0.0.1'] })

const failures = []
const check = (label, fn) => {
  try {
    fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

// ----- native hosts: echo answers every message and exits when its input closes; silent never reads, never answers
// and ignores SIGTERM (it exits on its own after 90 s, so a failed run leaves nothing behind)
const hostScript = (label, body) => {
  const file = path.join(work, `${label}-host.mjs`)
  fs.writeFileSync(
    file,
    `#!${process.execPath}
import fs from 'node:fs'
if (process.argv[2] === 'warm') process.exit(0)
fs.writeFileSync(${JSON.stringify(pidDir)} + '/' + process.pid + '.${label}', process.argv[2] || '')
${body}
`,
    { mode: 0o755 }
  )
  // the system checks a new program the first time it starts, which can take longer than the 2 s a message gets here
  execFileSync(file, ['warm'])
  return file
}
const echoHost = hostScript(
  'echo',
  `let buf = Buffer.alloc(0)
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d])
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const len = buf.readUInt32LE(0)
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString())
    buf = buf.subarray(4 + len)
    const out = Buffer.from(JSON.stringify({ echo: msg }))
    const head = Buffer.alloc(4)
    head.writeUInt32LE(out.length, 0)
    process.stdout.write(Buffer.concat([head, out]))
  }
})
process.stdin.on('end', () => process.exit(0))`
)
const silentHost = hostScript(
  'silent',
  `process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
setTimeout(() => process.exit(0), 90000)`
)
const writeHost = (name, file, origins) =>
  fs.writeFileSync(path.join(hostDir, `${name}.json`), JSON.stringify({ name, description: 'test host', path: file, type: 'stdio', allowed_origins: origins }))
const ECHO = 'org.swyr.misc_echo'
const SILENT = 'org.swyr.misc_silent'
const OTHERS = 'org.swyr.misc_others'
const pids = (label) =>
  fs
    .readdirSync(pidDir)
    .filter((f) => f.endsWith('.' + label))
    .map((f) => Number(f.split('.')[0]))
/** whether a host this run started is still running (the pid is checked against the host script, never reused) */
const alive = (pid) => {
  if (!(pid > 0)) return false
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(work)
  } catch {
    return false
  }
}
const stopHost = (pid) => {
  if (alive(pid)) process.kill(pid, 'SIGKILL')
}
const newPids = (label, before) => pids(label).filter((p) => !before.includes(p))
async function waitFor(fn, ms = 8000, step = 200) {
  const t0 = Date.now()
  let v = await fn()
  while (!v && Date.now() - t0 < ms) {
    await sleep(step)
    v = await fn()
  }
  return v
}

// ----- PNGs
function png(w, h, rgb, extra) {
  const crc = (buf) => {
    let c = ~0
    for (const b of buf) {
      c ^= b
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    }
    return ~c >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const row = Buffer.from([0, ...Array.from({ length: w }, () => rgb).flat()])
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    ...(extra ? [chunk('swYz', extra)] : []),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
const RED = png(4, 4, [220, 30, 40])
const RED_WIDE = png(2000, 2000, [220, 30, 40])
const RED_HEAVY = png(4, 4, [220, 30, 40], Buffer.alloc(1_300_000, 7))
const RED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#dc1e28"/></svg>'

// ----- servers: one per favicon case, so every case is its own site
const servers = []
/** every request a server saw: path with query, Host header, sec-fetch-dest, accept */
function serve(handler) {
  const seen = []
  const s = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host, dest: req.headers['sec-fetch-dest'] ?? '', accept: req.headers.accept ?? '' })
    handler(req, res, s)
  })
  servers.push(s)
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ port: s.address().port, seen, at: (p, h = '127.0.0.1') => `http://${h}:${s.address().port}${p}` })))
}
const page = (res, iconHref, title = 'page') => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>${title}</title><link rel="icon" href="${iconHref}"><p>${title}</p>`)
}
const icon = (res, buf, type = 'image/png') => {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(buf)
}

// the main server: favicons for M4, the sign-in pages for M7, plain pages
let fullId = ''
const main = await serve((req, res, s) => {
  const u = new URL(req.url, 'http://x')
  const port = s.address().port
  if (u.pathname === '/fav.png') return icon(res, RED)
  if (u.pathname === '/redir') {
    res.writeHead(302, { location: u.searchParams.get('to') })
    return res.end()
  }
  if (u.pathname === '/icon-page') return page(res, u.searchParams.get('icon'), 'icon ' + u.searchParams.get('case'))
  if (u.pathname === '/auth') {
    const who = /(?:^|;\s*)who=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? 'none'
    res.writeHead(302, { location: `https://${fullId}.chromiumapp.org/cb?who=${who}` })
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>misc ${u.pathname}</title>misc page on ${port}`)
})
const at = (p) => main.at(p)

// ----- the pure parts
check('M4 names and addresses on this machine or the local network count as internal', () => {
  for (const h of ['intranet', 'printer.lan', 'nas.home', 'wiki.corp', 'db.internal', 'router.home.arpa', 'box.local', '0177.0.0.1', '0x7f.0.0.1', '0x7f000001', '2130706433', '127.1', '10.1', '::ffff:7f00:1', '::ffff:a00:1', 'fe80::1', 'fd12::1', '100.64.1.1', '0.0.0.0', '::']) {
    assert.equal(P.isInternalHost(h), true, h)
  }
  for (const h of ['example.com', 'cdn.example.org', '93.184.216.34', '2606:4700::1111', 'public-a.test']) assert.equal(P.isInternalHost(h), false, h)
})
check('M4 resolved addresses: loopback, private, link-local, unique-local, CGNAT and unspecified are refused (v4 and v6)', () => {
  const f = P.isInternalAddress
  assert.equal(typeof f, 'function', 'isInternalAddress exists')
  for (const a of ['127.0.0.1', '10.2.3.4', '172.20.1.1', '192.168.0.1', '169.254.1.1', '100.100.1.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fc00::1', 'fd00::5', '::ffff:127.0.0.1', '::ffff:c0a8:1']) assert.equal(f(a), true, a)
  for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:5db8:d822']) assert.equal(f(a), false, a)
})

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const tabIdOf = (prefix) =>
  ev(({ webContents }, u) => {
    const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    return all.length ? all[all.length - 1].id : -1
  }, prefix)
const inWc = (id, js) => ev(({ webContents }, [i, j]) => webContents.fromId(i)?.executeJavaScript(j, true), [id, js])
async function openTab(url, windowId) {
  const itemId = windowId === undefined ? await t.dispatch('tab.new', { url }) : await ev((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const id = await tabIdOf(url)
    if (id >= 0 && (await inWc(id, 'document.readyState').catch(() => '')) === 'complete') return { itemId, tabId: id }
    await sleep(200)
  }
  throw new Error('tab did not load: ' + url)
}
/** a hidden window showing an extension page in a profile: its webContents id */
const extPage = (partition, id, file = 'driver.html') =>
  ev(
    async ({ session, BrowserWindow }, [part, i, f]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/${f}`)
      return w.webContents.id
    },
    [partition, id, file]
  )
const closePage = (wcId) =>
  ev(({ BrowserWindow, webContents }, i) => {
    const wc = webContents.fromId(i)
    const w = wc && BrowserWindow.fromWebContents(wc)
    if (w && !w.isDestroyed()) w.destroy()
  }, wcId)
/** what a caller that names `claimed` as its extension gets from the extension router (as the IPC message arrives) */
const forged = (senderWcId, claimed, name, ...args) =>
  ev(
    ({ ipcMain, webContents }, [i, c, n, a]) =>
      new Promise((resolve) => {
        const h = ipcMain._invokeHandlers?.get('crx-msg')
        if (!h) return resolve({ noHandler: true })
        const wc = webContents.fromId(i)
        const reply = (v) => resolve({ reply: v ?? null })
        const thrown = (e) => resolve({ thrown: String(e?.message ?? e) })
        try {
          Promise.resolve(h({ type: 'frame', sender: wc, senderFrame: wc.mainFrame, processId: wc.getProcessId(), frameId: wc.mainFrame.routingId, _reply: reply, _throw: thrown }, c, n, ...a)).then(reply, thrown)
        } catch (e) {
          thrown(e)
        }
      }),
    [senderWcId, claimed, name, args]
  )
const panelEval = (js, windowId) => ev((_e, [j, w]) => globalThis.__swyr.sidePanelEval(j, w), [js, windowId])
const panelWho = (windowId) => panelEval('window.__mark ||= String(Math.random()).slice(2, 10), [localStorage.getItem("who"), window.__mark]', windowId).catch(() => null)
const dispatchIn = (w, c, p) => ev((_e, [a, b, d]) => globalThis.__swyr.dispatchIn(a, b, d), [w, c, p ?? {}])

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const W1 = s0.windows[0].id
  const profA = s0.profiles.find((p) => !p.incognito)
  const partA = profA.partition || `persist:profile-${profA.id}`
  const load = async (dir, profileId) => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-misc', dir), ...(profileId ? { profileId } : {}) })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${dir} loaded: ${JSON.stringify(ext)}`)
    return ext.id
  }
  fullId = await load('full')
  const bareId = await load('bare')
  const fullPage = await extPage(partA, fullId)
  const barePage = await extPage(partA, bareId)
  const run = (wcId, step, args) => inWc(wcId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step, args: args ?? {} })})`)
  for (const w of [fullPage, barePage]) assert.equal(await waitFor(() => run(w, 'hello').catch(() => false), 15000, 250), true, 'worker answers')
  writeHost(ECHO, echoHost, [`chrome-extension://${fullId}/`])
  writeHost(SILENT, silentHost, [`chrome-extension://${fullId}/`])
  writeHost(OTHERS, echoHost, [`chrome-extension://${bareId}/`])

  // ===== M4 / M5 / M6 favicons (an extension of the profile holds "favicon", so swyr reads tab favicons)
  console.log('--- M4 favicon requests')
  const favicon = (pageUrl) =>
    inWc(
      fullPage,
      `(async () => {
        const u = chrome.runtime.getURL('_favicon/?pageUrl=' + encodeURIComponent(${JSON.stringify(pageUrl)}) + '&size=32')
        let r
        try { r = await Promise.race([fetch(u), new Promise((res) => setTimeout(() => res({ ok: false, status: 'no answer' }), 4000))]) } catch (e) { return { error: String(e.message || e) } }
        if (!r.ok) return { status: r.status }
        const bm = await createImageBitmap(await r.blob())
        const c = new OffscreenCanvas(bm.width, bm.height)
        const x = c.getContext('2d')
        x.drawImage(bm, 0, 0)
        const d = x.getImageData(16, 16, 1, 1).data
        return { status: r.status, rgb: [d[0], d[1], d[2]] }
      })()`
    )
  const isRed = (f) => Boolean(f?.rgb && f.rgb[0] > 150 && f.rgb[1] < 100 && f.rgb[2] < 100)
  /** swyr's own reads of a path on a server (not the page's image loads, which ask for images and say so) */
  const reads = (srv, needle) => srv.seen.filter((r) => r.url.includes(needle) && r.dest !== 'image' && !r.accept.startsWith('image/'))
  const iconPage = (srv, c, iconHref, host) => srv.at(`/icon-page?case=${c}&icon=${encodeURIComponent(iconHref)}`, host)
  const m4 = [
    { c: '4a', label: 'a public-looking name that resolves to this machine', icon: main.at('/fav.png?c=4a', 'public-a.test') },
    { c: '4b', label: 'a redirect from the page host to a name that resolves to this machine', icon: main.at('/redir?c=4b&to=' + encodeURIComponent(main.at('/fav.png?c=4b', 'public-a.test'))) },
    { c: '4c', label: 'a single-label name', icon: main.at('/fav.png?c=4c', 'intranet') },
    { c: '4d', label: 'a .lan name', icon: main.at('/fav.png?c=4d', 'printer.lan') },
    { c: '4e', label: 'a loopback address on another host than the page', icon: main.at('/fav.png?c=4e'), pageHost: 'localhost' },
    { c: '4g', label: 'a name whose answer changes after the check (the request goes to the checked address)', icon: main.at('/fav.png?c=4g', 'rebind.test') }
  ]
  const m4Tabs = []
  for (const k of m4) m4Tabs.push(await openTab(iconPage(main, k.c, k.icon, k.pageHost)))
  await sleep(2500)
  for (const k of m4) {
    const r = reads(main, `c=${k.c}`).filter((x) => x.url.startsWith('/fav.png'))
    console.log('M4', k.c, JSON.stringify(reads(main, `c=${k.c}`)))
    check(`M4 ${k.label}: swyr does not request it`, () => assert.deepEqual(r, []))
  }
  const dns = await ev(() => globalThis.__swyrFaviconDns ?? null)
  console.log('M4 rebind lookups', JSON.stringify(dns))
  check('M4 the changing name is looked up once and the connection goes to the checked address', () => {
    assert.deepEqual(dns?.lookups, ['rebind.test'])
    assert.deepEqual(dns?.connects, ['192.0.2.10'])
  })
  // the page's own host stays readable (the tab shows that site already)
  const own = await openTab(iconPage(main, '4f', main.at('/fav.png?c=4f')))
  await waitFor(() => reads(main, 'c=4f').length > 0, 4000)
  const ownIcon = await waitFor(async () => {
    const f = await favicon(iconPage(main, '4f', main.at('/fav.png?c=4f')))
    return isRed(f) ? f : null
  }, 4000)
  check('M4 a favicon on the page own host is still read', () => assert.ok(ownIcon, JSON.stringify(reads(main, 'c=4f'))))
  for (const x of [...m4Tabs, own]) await t.dispatch('tab.close', { id: x.itemId })

  console.log('--- M5 favicon limits')
  const m5 = [
    { c: '5a', label: 'a 2000 x 2000 pixel favicon', body: RED_WIDE },
    { c: '5b', label: 'a favicon over 1 MB', body: RED_HEAVY },
    { c: '5c', label: 'a data: favicon over 1 MB', data: true, body: RED_HEAVY },
    { c: '5d', label: 'an SVG favicon (never decoded)', body: Buffer.from(RED_SVG), type: 'image/svg+xml', regression: true }
  ]
  const m5Tabs = []
  for (const k of m5) {
    k.srv = await serve((req, res) => {
      if (req.url.startsWith('/icon')) return icon(res, k.body, k.type)
      page(res, k.data ? `data:image/png;base64,${k.body.toString('base64')}` : '/icon', k.c)
    })
    k.url = k.srv.at('/p')
    m5Tabs.push(await openTab(k.url))
  }
  // a small red favicon on its own site: the reader works (precondition)
  const okSrv = await serve((req, res) => (req.url.startsWith('/icon') ? icon(res, RED) : page(res, '/icon', 'ok')))
  m5Tabs.push(await openTab(okSrv.at('/p')))
  const okIcon = await waitFor(async () => isRed(await favicon(okSrv.at('/p'))), 6000)
  check('M5 precondition: a small favicon on its own site is read', () => assert.ok(okIcon))
  await sleep(1500)
  for (const k of m5) {
    const f = await favicon(k.url)
    console.log('M5', k.c, JSON.stringify(f), 'reads', reads(k.srv, '/icon').length)
    check(`M5 ${k.label} is refused (the extension gets the default icon)`, () => {
      assert.equal(f?.status, 200, JSON.stringify(f))
      assert.ok(!isRed(f), 'got the red icon: ' + JSON.stringify(f))
    })
  }
  for (const x of m5Tabs) await t.dispatch('tab.close', { id: x.itemId })

  console.log('--- M6 failed favicons are tried again')
  let flakyServed = 0
  const flaky = await serve((req, res) => {
    if (req.url.startsWith('/icon')) {
      if (req.headers['sec-fetch-dest'] !== 'image' && !String(req.headers.accept).startsWith('image/') && flakyServed++ === 0) {
        res.writeHead(500)
        return res.end()
      }
      return icon(res, RED)
    }
    page(res, '/icon', 'flaky')
  })
  const fl = await openTab(flaky.at('/p'))
  await waitFor(() => reads(flaky, '/icon').length >= 1, 6000)
  const firstTry = await favicon(flaky.at('/p'))
  await sleep(2500)
  // a tab shows the icon again (the engine tells a tab its favicon once per page, not on every reload)
  await t.dispatch('tab.close', { id: fl.itemId })
  const fl2 = await openTab(flaky.at('/p'))
  const second = await waitFor(async () => {
    const f = await favicon(flaky.at('/p'))
    return isRed(f) ? f : null
  }, 5000)
  console.log('M6', JSON.stringify({ reads: reads(flaky, '/icon').length, firstTry, second }))
  check('M6 precondition: the first read failed', () => assert.ok(!isRed(firstTry), JSON.stringify(firstTry)))
  check('M6 a favicon whose read failed is read again after a while', () => {
    assert.ok(reads(flaky, '/icon').length >= 2, 'reads: ' + reads(flaky, '/icon').length)
    assert.ok(second, 'the extension gets the icon')
  })
  await t.dispatch('tab.close', { id: fl2.itemId })

  // ===== M3 side panels per window and profile
  console.log('--- M3 side panels')
  const webA = await openTab(at('/m3-a'))
  await inWc(fullPage, `localStorage.setItem('who', 'A'); chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).then(() => true)`)
  const profB = await t.dispatch('profile.new', { name: 'Second' })
  const partB = `persist:profile-${profB}`
  await load('full', profB)
  const statePartB = (await t.state()).profiles.find((p) => p.id === profB)?.partition
  const partB2 = statePartB || partB
  const fullPageB = await extPage(partB2, fullId)
  await inWc(fullPageB, `localStorage.setItem('who', 'B'); chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).then(() => true)`)
  assert.equal(await t.dispatch('extensions.openPopup', { id: fullId }), true, 'toolbar button in profile A')
  const a1 = await waitFor(() => panelWho(W1), 5000)
  console.log('M3 A panel', JSON.stringify(a1))
  check('M3 precondition: profile A panel shows', () => assert.equal(a1?.[0], 'A'))
  const closeFromB = await inWc(fullPageB, `chrome.sidePanel.close({ windowId: ${W1} }).then(() => 'closed', (e) => 'error: ' + e.message)`)
  await sleep(600)
  const a2 = await panelWho(W1)
  console.log('M3 close from B', JSON.stringify({ closeFromB, a2 }))
  check('M3 another profile extension cannot close the panel', () => {
    assert.match(String(closeFromB), /^error/, String(closeFromB))
    assert.deepEqual(a2, a1)
  })
  let markA = a1?.[1]
  if (!a2) {
    await t.dispatch('extensions.openPopup', { id: fullId })
    markA = (await waitFor(() => panelWho(W1), 5000))?.[1]
  }
  await t.dispatch('profile.switch', { id: profB })
  await sleep(500)
  await openTab(at('/m3-b'), W1)
  await sleep(500)
  const b0 = await panelWho(W1)
  assert.equal(await t.dispatch('extensions.openPopup', { id: fullId }), true, 'toolbar button in profile B')
  const b1 = await waitFor(async () => {
    const v = await panelWho(W1)
    return v && v[0] === 'B' ? v : null
  }, 4000)
  const b1Any = b1 ?? (await panelWho(W1))
  console.log('M3 B panel', JSON.stringify({ b0, b1: b1Any }))
  check('M3 profile B space shows no profile A panel', () => assert.equal(b0, null))
  check('M3 profile B opens its own panel, not profile A one', () => assert.equal(b1Any?.[0], 'B', JSON.stringify(b1Any)))
  await t.dispatch('profile.switch', { id: profA.id })
  const a3 = await waitFor(() => panelWho(W1), 3000)
  console.log('M3 back in A', JSON.stringify(a3))
  check('M3 back in profile A, its panel shows again (the same page, hidden not closed)', () => assert.deepEqual(a3, ['A', markA]))
  await t.dispatch('profile.switch', { id: profB })
  const b2 = await waitFor(() => panelWho(W1), 3000)
  check('M3 back in profile B, its panel shows again', () => assert.deepEqual(b2, b1Any))
  await t.dispatch('profile.switch', { id: profA.id })
  await sleep(500)
  void webA

  // ===== M7 identity.launchWebAuthFlow profile
  console.log('--- M7 launchWebAuthFlow')
  const setCookie = (part, value) => ev(({ session }, [p, u, v]) => session.fromPartition(p).cookies.set({ url: u, name: 'who', value: v }).then(() => true), [part, at('/'), value])
  await setCookie(partA, 'A')
  await setCookie(partB2, 'B')
  const W2 = await t.dispatch('window.new', {})
  await dispatchIn(W2, 'profile.switch', { id: profB })
  await sleep(800)
  // the window in front is profile A's
  await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), W1)
  await sleep(300)
  const flow = (wcId) => inWc(wcId, `chrome.identity.launchWebAuthFlow({ url: ${JSON.stringify(at('/auth'))}, interactive: true }).then((u) => u, (e) => 'error: ' + e.message)`)
  const fromB = await within(flow(fullPageB), 10000, () => 'no answer')
  console.log('M7 from B with A window current', JSON.stringify(fromB))
  check('M7 the sign-in runs in the calling extension profile (not the current window profile)', () => assert.match(String(fromB), /who=B$/))
  const W3 = await t.dispatch('window.newIncognito', {})
  await sleep(800)
  await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), W3)
  await sleep(300)
  const fromA = await within(flow(fullPage), 10000, () => 'no answer')
  console.log('M7 from A with a private window current', JSON.stringify(fromA))
  check('M7 the sign-in never runs in a private window', () => assert.match(String(fromA), /who=A$/))
  // a second window on the same private space (New Window from the private window) is just as private
  const W4 = await dispatchIn(W3, 'window.new', {})
  await sleep(800)
  const w4 = (await t.state()).windows.find((w) => w.id === W4)
  await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), W4)
  await sleep(300)
  const fromA2 = await within(flow(fullPage), 10000, () => 'no answer')
  const panelInPrivate = await inWc(fullPage, `chrome.sidePanel.open({ windowId: ${W4} }).then(() => 'opened', (e) => 'error: ' + e.message)`)
  console.log('M7 second private window', JSON.stringify({ W4, incognito: w4?.incognito, fromA2, panelInPrivate }))
  check('M7 a second window on the private space is private too: no sign-in there, no side panel there', () => {
    assert.equal(w4?.incognito, true, JSON.stringify(w4))
    assert.match(String(fromA2), /who=A$/)
    assert.match(String(panelInPrivate), /^error: No window with id/)
  })
  await dispatchIn(W4, 'window.close', {}).catch(() => undefined)
  await dispatchIn(W3, 'window.close', {}).catch(() => undefined)
  await dispatchIn(W2, 'window.close', {}).catch(() => undefined)
  await sleep(500)

  // ===== M1 native messaging callers
  console.log('--- M1 native messaging callers')
  const echo0 = pids('echo')
  const forgedSend = await forged(barePage, fullId, 'runtime.sendNativeMessage', ECHO, { hi: 1 })
  const forgedConnect = await forged(barePage, fullId, 'runtime.connectNative', 'forged-conn-1', ECHO)
  await sleep(1500)
  const forgedHosts = newPids('echo', echo0)
  console.log('M1 forged', JSON.stringify({ forgedSend, forgedConnect, forgedHosts }))
  check('M1 precondition: the router answered', () => assert.ok(!forgedSend.noHandler))
  check('M1 a caller naming another extension cannot send it a native message', () => assert.ok(!JSON.stringify(forgedSend).includes('"echo"'), JSON.stringify(forgedSend)))
  check('M1 a caller naming another extension cannot start its native host', () => assert.deepEqual(forgedHosts, []))
  for (const p of forgedHosts) stopHost(p)
  const legit = await inWc(fullPage, `chrome.runtime.sendNativeMessage(${JSON.stringify(ECHO)}, { hi: 2 }).then((r) => r, (e) => 'error: ' + e.message)`)
  const forbidden = await inWc(fullPage, `chrome.runtime.sendNativeMessage(${JSON.stringify(OTHERS)}, { hi: 3 }).then((r) => r, (e) => 'error: ' + e.message)`)
  check('M1 the extension itself still talks to its host', () => assert.deepEqual(legit, { echo: { hi: 2 } }))
  check('M1 a host that does not list the extension is forbidden', () => assert.match(String(forbidden), /forbidden/))

  // a port belongs to the context that opened it
  const openPort = (wcId, host, key) =>
    inWc(
      wcId,
      `(() => {
        const seen = { messages: [], disconnected: false, error: null }
        const port = chrome.runtime.connectNative(${JSON.stringify(host)})
        port.onMessage.addListener((m) => seen.messages.push(m))
        port.onDisconnect.addListener(() => { seen.disconnected = true; seen.error = chrome.runtime.lastError ? chrome.runtime.lastError.message : null })
        globalThis.__ports = globalThis.__ports || {}
        globalThis.__ports[${JSON.stringify(key)}] = { port, seen }
        return port.connectionId || null
      })()`
    )
  const portSeen = (wcId, key) => inWc(wcId, `globalThis.__ports[${JSON.stringify(key)}].seen`)
  const postPort = (wcId, key, m) => inWc(wcId, `(globalThis.__ports[${JSON.stringify(key)}].port.postMessage(${JSON.stringify(m)}), true)`)
  const secondPage = await extPage(partA, fullId)
  let before = pids('echo')
  const connId = await openPort(fullPage, ECHO, 'p1')
  const p1Pid = (await waitFor(() => newPids('echo', before)[0], 5000)) ?? -1
  const otherDisc = await forged(secondPage, fullId, 'runtime.disconnectNative', connId)
  await sleep(800)
  await postPort(fullPage, 'p1', { n: 1 })
  await sleep(800)
  const p1After = await portSeen(fullPage, 'p1')
  console.log('M1 port', JSON.stringify({ connId, p1Pid, otherDisc, p1After, alive: alive(p1Pid) }))
  check('M1 precondition: the port has an id and a host', () => assert.ok(connId && p1Pid > 0, JSON.stringify({ connId, p1Pid })))
  check('M1 another context of the same extension cannot disconnect the port', () => {
    assert.equal(p1After.disconnected, false)
    assert.ok(alive(p1Pid), 'host alive')
    assert.deepEqual(p1After.messages, [{ echo: { n: 1 } }])
  })
  before = pids('echo')
  const reuse = await forged(secondPage, fullId, 'runtime.connectNative', connId, ECHO)
  await sleep(1500)
  const reusePids = newPids('echo', before)
  await inWc(fullPage, `globalThis.__ports.p1.port.disconnect(), true`)
  const p1Gone = await waitFor(() => !alive(p1Pid), 8000)
  console.log('M1 reused id', JSON.stringify({ reuse, reusePids, p1Gone }))
  check('M1 a port id already in use is refused to another context', () => assert.deepEqual(reusePids, []))
  check('M1 the opener disconnect still ends its own host', () => assert.ok(p1Gone))
  for (const p of reusePids) stopHost(p)

  // ===== M2 native hosts end with their owner
  console.log('--- M2 native host lifetimes')
  let silent0 = pids('silent')
  const t0 = Date.now()
  const oneShot = await within(inWc(fullPage, `chrome.runtime.sendNativeMessage(${JSON.stringify(SILENT)}, { q: 1 }).then((r) => ({ reply: r }), (e) => ({ error: e.message }))`), 9000, () => 'no answer')
  const oneShotMs = Date.now() - t0
  const oneShotPid = newPids('silent', silent0)[0] ?? -1
  const oneShotGone = await waitFor(() => !alive(oneShotPid), 10000)
  console.log('M2 one-shot', JSON.stringify({ oneShot, oneShotMs, oneShotPid, oneShotGone }))
  check('M2 a one-shot message to a host that never answers ends with an error', () => assert.ok(oneShot?.error, JSON.stringify(oneShot)))
  check('M2 a host that ignores its closed input and SIGTERM is stopped', () => assert.ok(oneShotGone))

  // the page navigates: its port and host end
  const navPage = await extPage(partA, fullId)
  before = pids('echo')
  await openPort(navPage, ECHO, 'nav')
  const navPid = (await waitFor(() => newPids('echo', before)[0], 5000)) ?? -1
  await ev(({ webContents }, i) => webContents.fromId(i).loadURL(webContents.fromId(i).getURL() + '?again'), navPage).catch(() => undefined)
  const navGone = await waitFor(() => !alive(navPid), 8000)
  console.log('M2 navigate', JSON.stringify({ navPid, navGone }))
  check('M2 the page navigates: its host ends', () => assert.ok(navPid > 0 && navGone))

  // the page closes with a host that ignores its input closing
  const closePageId = await extPage(partA, fullId)
  silent0 = pids('silent')
  await openPort(closePageId, SILENT, 'close')
  const closePid = (await waitFor(() => newPids('silent', silent0)[0], 5000)) ?? -1
  await closePage(closePageId)
  const closeGone = await waitFor(() => !alive(closePid), 10000)
  console.log('M2 close', JSON.stringify({ closePid, closeGone }))
  check('M2 the page closes: a host that ignores it is still stopped', () => assert.ok(closePid > 0 && closeGone))

  // writes to a host that never reads are capped
  const flood = await extPage(partA, fullId)
  silent0 = pids('silent')
  await openPort(flood, SILENT, 'flood')
  const floodPid = (await waitFor(() => newPids('silent', silent0)[0], 5000)) ?? -1
  for (let i = 0; i < 3; i++) await inWc(flood, `(globalThis.__ports.flood.port.postMessage('x'.repeat(30 * 1024 * 1024)), true)`).catch(() => undefined)
  const floodSeen = await waitFor(async () => {
    const s = await portSeen(flood, 'flood').catch(() => null)
    return s?.disconnected ? s : null
  }, 5000)
  const floodGone = await waitFor(() => !alive(floodPid), 10000)
  console.log('M2 flood', JSON.stringify({ floodPid, floodSeen, floodGone }))
  check('M2 a host that never reads its input is disconnected before the writes pile up', () => {
    assert.ok(floodSeen, 'the port disconnected')
    assert.ok(floodGone, 'the host was stopped')
  })
  await closePage(flood)

  // a window close the page cancels (Stay) leaves the page, its port and its host; Leave then ends them
  const W5 = await t.dispatch('window.new', {})
  await sleep(600)
  const extTabUrl = `chrome-extension://${fullId}/driver.html?stay`
  await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), W5)
  await sleep(300)
  // the extension opens its own page as a tab (a typed extension address does not open)
  await inWc(fullPage, `chrome.tabs.create({ url: 'driver.html?stay' }).then(() => true)`)
  const extTab = { tabId: await waitFor(async () => {
    const id = await tabIdOf(extTabUrl)
    return id >= 0 && (await inWc(id, 'document.readyState').catch(() => '')) === 'complete' ? id : null
  }, 10000) }
  const extTabWin = await ev(({ webContents, BaseWindow }, i) => {
    const wc = webContents.fromId(i)
    return BaseWindow.getAllWindows().find((w) => w.contentView.children.some((v) => v.webContents === wc))?.id ?? null
  }, extTab.tabId)
  console.log('M2 extension tab', JSON.stringify({ extTab, extTabWin, W5 }))
  await inWc(extTab.tabId, `addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' }), true`)
  before = pids('echo')
  await openPort(extTab.tabId, ECHO, 'stay')
  const stayPid = (await waitFor(() => newPids('echo', before)[0], 5000)) ?? -1
  await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), W5)
  await sleep(300)
  await ev(() => globalThis.__swyr.leaveAnswers(['stay']))
  await dispatchIn(W5, 'window.close', {})
  await sleep(1500)
  const stayed = (await t.state()).windows.some((w) => w.id === W5)
  await postPort(extTab.tabId, 'stay', { n: 2 }).catch(() => undefined)
  await sleep(600)
  const staySeen = await portSeen(extTab.tabId, 'stay').catch(() => null)
  const stayAlive = alive(stayPid)
  await ev(() => globalThis.__swyr.leaveAnswers(['leave']))
  await dispatchIn(W5, 'window.close', {})
  const leaveGone = await waitFor(() => !alive(stayPid), 8000)
  console.log('M2 cancelled close', JSON.stringify({ stayPid, stayed, staySeen, stayAlive, leaveGone }))
  check('M2 precondition: Stay kept the window', () => assert.ok(stayed))
  check('M2 a cancelled window close keeps the page port and host', () => {
    assert.ok(stayAlive, 'host alive after Stay')
    assert.equal(staySeen?.disconnected, false, JSON.stringify(staySeen))
    assert.deepEqual(staySeen?.messages, [{ echo: { n: 2 } }])
  })
  check('M2 the window really closing ends the host', () => assert.ok(stayPid > 0 && leaveGone))

  // the extension unloads while its worker holds a port
  before = pids('echo')
  assert.equal(await run(fullPage, 'connect', { key: 'w', host: ECHO }), true)
  const wPid = (await waitFor(() => newPids('echo', before)[0], 5000)) ?? -1
  await t.dispatch('extensions.toggle', { id: fullId, profileId: profA.id, enabled: false })
  const wGone = await waitFor(() => !alive(wPid), 8000)
  console.log('M2 unload', JSON.stringify({ wPid, wGone }))
  check('M2 the extension unloads: the host its worker held ends', () => assert.ok(wPid > 0 && wGone))
} finally {
  await t.close()
}

// ===== M8 a store-folder extension without a saved source gets no file access at startup
console.log('--- M8 startup file access')
const u8 = path.join(work, 'm8-profile')
{
  const t1 = await launch({ userData: u8 })
  try {
    await t1.waitFor((s) => s.windows?.length === 1, 'm8 started')
    const s = await t1.state()
    const prof = s.profiles.find((p) => !p.incognito)
    // (with a key, in the folder an install gives it)
    const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' })
    const keyId = [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
    const dest = path.join(u8, 'extensions', prof.id, keyId, '1.0.0_0')
    fs.mkdirSync(dest, { recursive: true })
    for (const f of fs.readdirSync(path.join(repo, 'tests/fixtures/ext-misc/stored'))) fs.copyFileSync(path.join(repo, 'tests/fixtures/ext-misc/stored', f), path.join(dest, f))
    const manifest = path.join(dest, 'manifest.json')
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), key: der.toString('base64') }))
    // (loaded from there as an install does: Load Unpacked refuses it)
    const id = await t1.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d).then((x) => x.id), [prof.partition || `persist:profile-${prof.id}`, dest])
    assert.equal(id, keyId, 'stored loaded')
    await sleep(1500)
  } finally {
    await t1.close()
  }
  const stateFile = path.join(u8, 'state.json')
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  for (const x of st.settings.extensions ?? []) delete x.source
  fs.writeFileSync(stateFile, JSON.stringify(st))
  process.env.SWYR_TEST_STORE_SETUP_FAIL = 'once'
  const t2 = await launch({ userData: u8 })
  delete process.env.SWYR_TEST_STORE_SETUP_FAIL
  try {
    await t2.waitFor((s) => s.windows?.length === 1, 'm8 restarted')
    await sleep(2500)
    const s = await t2.state()
    const prof = s.profiles.find((p) => !p.incognito)
    const part = prof.partition || `persist:profile-${prof.id}`
    const id = st.settings.extensions[0]?.id
    const isLoaded = () => t2.app.evaluate(({ session }, [p, i]) => Boolean(session.fromPartition(p).extensions.getExtension(i)), [part, id])
    const atStart = await isLoaded()
    // the person approves it, so that there is an extension to ask
    const approved = await t2.dispatch('extensions.toggle', { id, profileId: prof.id, enabled: true })
    const access = await t2.app.evaluate(
      async ({ session, BrowserWindow }, [p, i]) => {
        const ses = session.fromPartition(p)
        if (!ses.extensions.getExtension(i)) return { loaded: false }
        const w = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true } })
        try {
          await w.loadURL(`chrome-extension://${i}/driver.html`)
          const fileAccess = await w.webContents.executeJavaScript('new Promise((r) => chrome.extension.isAllowedFileSchemeAccess(r))', true)
          return { loaded: true, fileAccess }
        } finally {
          w.destroy()
        }
      },
      [part, id]
    )
    console.log('M8', JSON.stringify({ id, atStart, approved, access }))
    check('M8 an extension in the store folder with no saved source is not loaded at startup, and gets no file access once it is approved', () => {
      assert.equal(atStart, false, 'loaded at startup')
      assert.deepEqual([approved, access], [true, { loaded: true, fileAccess: false }])
    })
  } finally {
    await t2.close()
  }
}

// silent hosts this run started and that are still there (none when every check passed)
for (const p of [...pids('silent'), ...pids('echo')]) stopHost(p)
for (const s of servers) s.close()
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-misc-e2e: all passed')
