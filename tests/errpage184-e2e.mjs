// The error page of a load that failed (A, B), the message of Check for Updates (C) and the import step of the welcome
// guide (D). Hidden launches with a temporary profile; servers on this machine only, with made-up names mapped to it.
//   A1  a clicked link, a script and a redirect that end in a failure: the address bar, Copy URL, the bar of Cmd+L and
//       the saved tab have the address that failed
//   A2  the same for a certificate error; on the notice of a site without https it is the https address that was tried
//   A3  Back to a page that fails now, and Back to an error page that is in the history
//   A4  a frame that fails, a load that is stopped and one that another takes the place of leave no wrong address
//   A5  a pinned tab with a page in two windows: a failure in one does not change the address the other one shows
//   A6  a site on a port of its own without https: the https address is shown and kept, and after a restart and after an
//       unload https is tried again and the notice is there again; nothing is asked for over http
//   A7  the same where the https site sends the tab to an http address of its host
//   A8  a link to a download and one that gets no page (204) leave the address of the page that stays
//   B1  Cmd+R, the toolbar's Reload and Cmd+Shift+R on an error page load the address that failed; Back leaves the site
//   B2  Reload while the site is still down shows the error page again and adds nothing to the history
//   B3  Reload on a certificate error and on the notice of a site without https tries https again: the certificate is
//       not accepted and nothing is asked for over http
//   B4  Reload on the error page of a file that was not there opens the file
//   B5  Reload on the notice of a site on a port of its own tries https again and does not go to http
//   C1  Check for Updates during a check that runs already answers with the outcome of that check; one check is made
//   C2  the same when that check gets no answer
//   D1  the import step says what was imported after Continue and Back, and after a reload; it is not imported twice
// ERRPAGE_ONLY=A1[,B2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { pathToFileURL } from 'node:url'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('errpage184', 8)
const only = (process.env.ERRPAGE_ONLY || '').split(',').filter(Boolean)
const failed = []
const dir = tmpDir('swyr-errpage-')

function makeCert(name, hosts) {
  const key = path.join(dir, `${name}.key`)
  const crt = path.join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${hosts[0]}`, '-addext', `subjectAltName=${hosts.map((n) => 'DNS:' + n).join(',')}`], { stdio: 'ignore' })
  const cert = fs.readFileSync(crt, 'utf8')
  return { key: fs.readFileSync(key, 'utf8'), cert, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64') }
}
const HOST = 'certbad.example.com'
const HOSTS = [HOST, 'certbad2.example.com', 'away.example.com', 'reload.example.com']
const good = makeCert('good', HOSTS)
const bad = makeCert('bad', HOSTS)

const answer = (res, title, body = '') => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${title}</title><h1>${title}</h1>${body}`)
}
/** an http server that can go down and come back at the same port */
async function site(handle) {
  const s = { hits: [], port: 0, server: null }
  s.start = async () => {
    s.server = http.createServer((req, res) => {
      s.hits.push({ url: req.url, headers: req.headers })
      handle(req, res)
    })
    await new Promise((r, no) => s.server.once('error', no).listen(s.port, '127.0.0.1', r))
    s.port = s.server.address().port
  }
  s.stop = () => new Promise((r) => (s.server.close(r), s.server.closeAllConnections()))
  s.at = (p) => `http://127.0.0.1:${s.port}/${p}`
  await s.start()
  return s
}
const held = []
const home = await site((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/held') return void held.push(res)
  if (u.pathname === '/nothing') return void res.writeHead(204).end()
  if (u.pathname === '/file') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="errpage184.bin"' }).end('file')
  if (u.pathname === '/go') return void res.writeHead(302, { location: u.searchParams.get('to') }).end()
  const link = u.searchParams.get('link')
  const frame = u.searchParams.get('frame')
  answer(res, 'home ' + u.pathname.slice(1), (link ? `<a id="link" href="${link}">link</a>` : '') + (frame ? `<iframe src="${frame}"></iframe>` : ''))
})
const other = await site((req, res) => answer(res, 'other ' + req.url.slice(1)))
await other.stop()
/** requests for HOSTS over http (there must be none) and over https, and connections begun to the https port */
const plain = await site((req, res) => answer(res, 'plain'))
const secure = { mended: new Set(), hits: [], tries: 0 }
const server = https.createServer({ key: bad.key, cert: bad.cert, SNICallback: (name, cb) => cb(null, tls.createSecureContext({ key: (secure.mended.has(name) ? good : bad).key, cert: (secure.mended.has(name) ? good : bad).cert })) }, (req, res) => {
  secure.hits.push(req.url)
  answer(res, 'secure ' + req.url.slice(1))
})
server.on('connection', () => secure.tries++)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const SP = server.address().port
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${plain.port}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = good.fingerprint

// a site on a port of its own (no port the https try takes for 80 or 443): one port that takes both https and http, and
// notes which one a connection speaks. https works for the names in secure.mended
const both = { http: [], tries: 0 }
const inside = https.createServer({ key: bad.key, cert: bad.cert, SNICallback: (name, cb) => cb(null, tls.createSecureContext({ key: (secure.mended.has(name) ? good : bad).key, cert: (secure.mended.has(name) ? good : bad).cert })) }, (req, res) => {
  // (one connection for each request: `tries` counts connections)
  if (req.url === '/away') return void res.writeHead(302, { location: `http://${req.headers.host}/plain`, connection: 'close' }).end()
  answer(res, 'secure ' + req.url.slice(1))
})
const insecure = http.createServer((req, res) => {
  both.http.push(req.url)
  answer(res, 'plain ' + req.url.slice(1))
})
const front = net.createServer((socket) => {
  socket.on('error', () => undefined)
  socket.once('data', (first) => {
    // a TLS connection begins with byte 22
    const secured = first[0] === 22
    if (secured) both.tries++
    const on = net.connect((secured ? inside : insecure).address().port, '127.0.0.1')
    on.on('error', () => socket.destroy())
    on.on('close', () => socket.destroy())
    socket.on('close', () => on.destroy())
    on.write(first)
    socket.pipe(on).pipe(socket)
  })
})
for (const s of [inside, insecure, front]) await new Promise((r) => s.listen(0, '127.0.0.1', r))
const OP = front.address().port

const isError = (url, about, https = null) => url.startsWith('swyr://error') && new URL(url).searchParams.get('url') === about && new URL(url).searchParams.get('https') === https

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

async function start(options) {
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1', ...options })
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  // what is copied stays here: the clipboard of this Mac is not written
  await ev(({ clipboard }) => {
    globalThis.__copied = []
    clipboard.writeText = (text) => void globalThis.__copied.push(text)
  })
  const W = (await t.state()).windows[0].id
  const h = {
    t,
    ev,
    W,
    inWin: (w, command, payload = {}) => ev((_e, a) => globalThis.__swyr.dispatchIn(...a), [w, command, payload]),
    /** run code in the first page of a window whose address starts so */
    page: (prefix, code, w = W) =>
      ev(
        ({ BaseWindow }, [i, p, c]) => {
          const all = (v) => [...(v.webContents ? [v.webContents] : []), ...(v.children ?? []).flatMap(all)]
          const wc = all(BaseWindow.fromId(i).contentView).find((x) => !x.isDestroyed() && x.getURL().startsWith(p))
          return wc ? wc.mainFrame.executeJavaScript(c, true) : null
        },
        [w, prefix, code]
      ),
    /** the page of the tab in front: its address, title, history addresses and whether it loads */
    front: (w = W) =>
      ev(({ BaseWindow }, i) => {
        const wc = BaseWindow.fromId(i).contentView.children.map((v) => v.webContents).find((x) => x && !x.isDestroyed() && /^(https?:|swyr:..(newtab|error|onboarding))/.test(x.getURL()))
        return wc ? { url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), entries: wc.navigationHistory.getAllEntries().map((e) => e.url), index: wc.navigationHistory.getActiveIndex() } : { url: '', title: '', loading: true, entries: [] }
      }, w),
    settled: (pred, label, w = W, ms = 12000) =>
      until(async () => {
        const f = await h.front(w)
        return !f.loading && pred(f) ? f : null
      }, label, ms).catch(async (e) => {
        throw new Error(`${e.message}; the page is ${JSON.stringify(await h.front(w))}`)
      }),
    error: (about, https = null, w = W) => h.settled((f) => isError(f.url, about, https) && f.title, 'the error page for ' + about, w),
    /** a new tab at an address, loaded */
    async open(url, w = W) {
      const id = await h.inWin(w, 'tab.new', { url })
      await h.settled((f) => f.url === url && f.title, url, w)
      return id
    },
    async go(url, w = W) {
      await h.inWin(w, 'tab.navigate', { url })
      await h.settled((f) => f.url === url && f.title, url, w)
    },
    click: (w = W) => h.page('http', `document.getElementById('link').click()`, w),
    /** what each place says the address of the tab in front is */
    async address(w = W) {
      const field = await h.page('swyr://shell', `document.querySelector('[data-testid="url-field"]')?.title ?? null`, w)
      await h.inWin(w, 'page.copyUrl')
      const copied = await ev(() => globalThis.__copied.at(-1))
      await h.inWin(w, 'commandbar.open', { mode: 'current' })
      const bar = await until(() => h.page('swyr://overlay', `document.querySelector('[cmdk-input]')?.value ?? null`, w), 'the bar over the tab')
      await h.inWin(w, 'commandbar.close')
      await until(async () => (await t.state()).windows.find((x) => x.id === w).overlay?.kind !== 'command', 'the bar gone')
      const s = await t.state()
      const saved = s.items.find((i) => i.id === s.windows.find((x) => x.id === w).activeItemId).url
      return { field, copied, bar, saved }
    },
    async says(url, label, w = W) {
      const want = { field: url, copied: url, bar: url, saved: url }
      let got
      for (let i = 0; i < 5; i++) {
        got = await h.address(w)
        if (Object.values(got).every((x) => x === url)) return
        await sleep(300)
      }
      assert.deepEqual(got, want, label)
    },
    key: async (keyCode, modifiers = ['meta']) => {
      const events = ['keyDown', 'keyUp'].map((type) => ({ type, keyCode, modifiers }))
      assert.ok(await ev((_e, e) => globalThis.__swyr.sendInput('page', e), events), 'the page takes keys')
    }
  }
  return h
}

async function part(id, label, fn, options) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  let h
  try {
    h = await start(options?.())
    await fn(h)
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 24).join('\n    '))
  } finally {
    try {
      await h?.t.close()
    } catch (err) {
      failed.push(id)
      console.log('FAIL', id, 'close:', String(err))
    }
  }
}

const linkTo = (name, url) => home.at(`${name}?link=${encodeURIComponent(url)}`)

await part('A1', 'a link, a script and a redirect that fail: the address is the one that failed', async (h) => {
  const wrong = []
  const see = (url, label) => h.says(url, label).catch((e) => wrong.push(e.message))
  const B = other.at('gone')
  await h.open(linkTo('a1', B))
  await h.click()
  await h.error(B)
  await see(B, 'after a clicked link')
  const file = path.join(h.t.userData, 'state.json')
  const id = (await h.t.state()).windows[0].activeItemId
  await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).items.find((i) => i.id === id)?.url === B, 'the address in the file of the profile', 6000).catch((e) => wrong.push(e.message))
  const C = other.at('script')
  await h.go(home.at('a1-second'))
  await h.page('http', `setTimeout(() => (location.href = ${JSON.stringify(C)}), 0)`)
  await h.error(C)
  await see(C, 'after a script went there')
  const D = other.at('redirected')
  await h.go(linkTo('a1-third', home.at('go?to=' + encodeURIComponent(D))))
  await h.click()
  await h.error(D)
  await see(D, 'after a redirect that ended in a failure')
  assert.deepEqual(wrong, [])
})

await part('A2', 'a certificate error and a site without https: the address is that of the site', async (h) => {
  const wrong = []
  const B = `https://${HOST}:${SP}/secret`
  await h.open(linkTo('a2', B))
  await h.click()
  await h.error(B)
  await h.says(B, 'on the certificate error').catch((e) => wrong.push(e.message))
  const C = `http://${HOST}:${plain.port}/old`
  await h.go(linkTo('a2-second', C))
  await h.click()
  await h.error(C, '1')
  await h.says(`https://${HOST}:${SP}/old`, 'on the notice').catch((e) => wrong.push(e.message))
  assert.deepEqual(wrong, [])
})

await part('A3', 'Back to a page that fails now, and back to an error page', async (h) => {
  await other.start()
  const B = other.at('was-there')
  try {
    await h.open(B)
    await h.go(home.at('a3'))
  } finally {
    await other.stop()
  }
  await h.inWin(h.W, 'tab.back')
  await h.error(B)
  await h.says(B, 'after Back to a page that is down')
  await h.go(home.at('a3-second'))
  await h.says(home.at('a3-second'), 'at the next page')
  await h.inWin(h.W, 'tab.back')
  await h.error(B)
  await h.says(B, 'after Back to the error page')
})

await part('A4', 'a frame that fails, a stopped load and a replaced one leave the right address', async (h) => {
  const A = home.at('a4?frame=' + encodeURIComponent(other.at('frame')))
  await h.open(A)
  await sleep(600)
  await h.says(A, 'with a frame that failed')
  const B = linkTo('a4-second', home.at('held'))
  await h.go(B)
  await h.click()
  await until(() => held.length, 'the request that gets no answer')
  await h.inWin(h.W, 'tab.stop')
  await h.settled((f) => f.url === B, 'the page still there')
  await h.says(B, 'after Stop')
  await h.click()
  await until(() => held.length > 1, 'the second request that gets no answer')
  const C = home.at('a4-third')
  await h.page('http', `setTimeout(() => (location.href = ${JSON.stringify(C)}), 0)`)
  await h.settled((f) => f.url === C, 'the page that took its place')
  await sleep(300)
  await h.says(C, 'after another load took its place')
})

await part('A5', 'a pinned tab in two windows: the failure is in the address of one window', async (h) => {
  const B = other.at('pinned')
  const A = linkTo('a5', B)
  const id = await h.open(A)
  await h.inWin(h.W, 'tab.pin', { id })
  await h.t.dispatch('window.new')
  const s = await h.t.waitFor((x) => x.windows.length === 2, 'the second window')
  const W2 = s.windows.find((w) => w.id !== h.W).id
  await h.inWin(W2, 'tab.activate', { id })
  await h.settled((f) => f.url === A && f.title, 'the tab in the second window', W2)
  await h.click(W2)
  await h.error(B, null, W2)
  const field = (w) => h.page('swyr://shell', `document.querySelector('[data-testid="url-field"]')?.title ?? null`, w)
  await until(async () => (await field(W2)) === B, 'the address in the window of the failure')
  assert.equal(await field(h.W), A, 'the address in the other window')
  assert.equal((await h.front(h.W)).url, A, 'the page in the other window')
})

/** what is not so where the tab in front should be on the notice about `offered`, with `tried` as its address, and no use of http */
async function notOnNotice(h, offered, tried, label) {
  const wrong = []
  await h.error(offered, '1').catch(async () => wrong.push(`${label}: no notice, the page is ${(await h.front()).url}`))
  await h.says(tried, label).catch((e) => wrong.push(e.message))
  if (both.http.length) wrong.push(`${label}: asked for over http: ${both.http.splice(0).join(' ')}`)
  for (const w of wrong) console.log('   wrong:', w.split('\n')[0])
  return wrong
}
/** the tab `id` is unloaded because of the tabs opened after it, and selected again */
async function unloadAndBack(h, id) {
  const loaded = async () => Boolean((await h.t.state()).windows[0].tabs[id])
  for (let i = 0; i < 14 && (await loaded()); i++) await h.open(home.at('filler' + i))
  await until(async () => !(await loaded()), 'the tab unloaded')
  await h.inWin(h.W, 'tab.activate', { id })
}

for (const [step, label, asked, host, offered] of [
  ['A6', 'a site on a port of its own without https: https is tried again after a restart and an unload', 'x', HOSTS[0], 'x'],
  ['A7', 'the same where https sends the tab to http', 'away', 'away.example.com', 'plain']
]) {
  await part(step, label, async (h) => {
    if (step === 'A7') secure.mended.add(host)
    both.http.length = 0
    const O = `http://${host}:${OP}/${offered}`
    const T = `https://${host}:${OP}/${asked}`
    await h.open(home.at('before'))
    await h.inWin(h.W, 'tab.navigate', { url: `${host}:${OP}/${asked}` })
    const wrong = await notOnNotice(h, O, T, 'on the notice')
    await sleep(1200)
    const { userData } = h.t
    await h.t.close({ keepProfile: true })
    let tries = both.tries
    const again = await start({ userData })
    h.t = again.t
    wrong.push(...(await notOnNotice(again, O, T, 'after a restart')))
    if (both.tries === tries) wrong.push('https was not tried after the restart')
    tries = both.tries
    await unloadAndBack(again, (await again.t.state()).windows[0].activeItemId)
    wrong.push(...(await notOnNotice(again, O, T, 'after an unload')))
    if (both.tries === tries) wrong.push('https was not tried after the unload')
    assert.deepEqual(wrong, [])
  }, () => ({ userData: tmpDir('swyr-errpage-profile-') }))
}

await part('A8', 'a link to a download and one that gets no page leave the address', async (h) => {
  for (const name of ['nothing', 'file']) {
    const A = linkTo('a8-' + name, home.at(name))
    await h.open(A)
    const before = home.hits.length
    await h.click()
    await until(() => home.hits.slice(before).some((x) => x.url === '/' + name), 'the request for ' + name)
    await sleep(600)
    await h.settled((f) => f.url === A, 'the page that stays')
    await h.says(A, name)
  }
})

await part('B1', 'Cmd+R, the toolbar button and Cmd+Shift+R load the address that failed', async (h) => {
  const wrong = []
  const A = home.at('b1')
  await h.open(A)
  const ways = {
    'Cmd+R': () => h.key('r'),
    'the toolbar button': async () => assert.ok(await h.page('swyr://shell', `(() => { const b = document.querySelector('button[title^="Reload"]'); b?.click(); return Boolean(b) })()`), 'the button is there'),
    'Cmd+Shift+R': () => h.key('r', ['meta', 'shift'])
  }
  let n = 0
  for (const [name, reload] of Object.entries(ways)) {
    const B = other.at('back-' + ++n)
    await h.go(A)
    await h.inWin(h.W, 'tab.navigate', { url: B })
    await h.error(B)
    await other.start()
    try {
      const before = other.hits.length
      await reload()
      const f = await h.settled((x) => x.url === B && x.title === 'other back-' + n, `${name}: the page of the site`, h.W, 5000)
      const got = other.hits.slice(before).filter((x) => x.url === '/back-' + n)
      assert.equal(got.length, 1, `${name}: one request`)
      if (n === 3) assert.equal(got[0].headers['cache-control'], 'no-cache', `${name} asks past the cache`)
      assert.deepEqual(f.entries.slice(-2), [A, B], `${name}: the error page has left the history`)
      await h.says(B, name)
    } catch (e) {
      wrong.push(e.message)
    } finally {
      await other.stop()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('B2', 'Reload while the site is down: the error page again, nothing more in the history', async (h) => {
  const A = linkTo('b2', other.at('down'))
  const B = other.at('down')
  await h.open(A)
  await h.click()
  const { entries } = await h.error(B)
  assert.equal(entries.length, 2, entries.join(' '))
  for (const hard of [false, true]) {
    // the page is marked, so that the next one is told from it
    await h.page('swyr://error', 'window.__old = true')
    await h.inWin(h.W, 'tab.reload', { hard })
    await until(async () => (await h.page('swyr://error', 'window.__old !== true && document.querySelectorAll("button").length > 0')) === true, 'the next error page')
    const f = await h.error(B)
    assert.deepEqual(f.entries, entries, 'the history after a reload')
    assert.equal(f.index, 1)
  }
  await h.inWin(h.W, 'tab.back')
  await h.settled((f) => f.url === A, 'the page before the site')
  // (a retry the person leaves for another page takes nothing out of the history)
  await h.click()
  await h.error(B)
  await other.start()
  try {
    await h.inWin(h.W, 'tab.reload')
    const f = await h.settled((x) => x.url === B, 'the site', h.W, 5000)
    assert.deepEqual(f.entries, [A, B])
  } finally {
    await other.stop()
  }
})

await part('B3', 'Reload on a certificate error and on the notice tries https again and nothing else', async (h) => {
  const wrong = []
  for (const [name, host, url, https] of [
    ['certificate', HOSTS[0], `https://${HOSTS[0]}:${SP}/shut`, null],
    ['notice', HOSTS[1], `http://${HOSTS[1]}:${plain.port}/shut`, '1']
  ]) {
    try {
      const A = home.at('b3-' + name)
      await h.open(A)
      await h.inWin(h.W, 'tab.navigate', { url })
      await h.error(url, https)
      const before = { tries: secure.tries, http: plain.hits.length, hits: secure.hits.length }
      await h.inWin(h.W, 'tab.reload')
      await until(() => secure.tries > before.tries, `${name}: another try over https`, 4000)
      await sleep(500)
      const f = await h.error(url, https)
      assert.deepEqual([plain.hits.length, secure.hits.length], [before.http, before.hits], `${name}: no request over http, none past the certificate`)
      assert.ok(f.entries.filter((e) => e.startsWith('swyr://error')).length === 1, `${name}: one error page in the history: ${f.entries.join(' ')}`)
      secure.mended.add(host)
      await h.inWin(h.W, 'tab.reload')
      const at = `https://${host}:${SP}/shut`
      const now = await h.settled((x) => x.url === at && x.title === 'secure shut', `${name}: the page over https`, h.W, 6000)
      assert.equal(plain.hits.length, before.http, `${name}: still no request over http`)
      assert.ok(!now.entries.some((e) => e.startsWith('swyr://error')), `${name}: no error page left in the history: ${now.entries.join(' ')}`)
    } catch (e) {
      wrong.push(e.message)
    }
  }
  assert.deepEqual(wrong, [])
})

await part('B4', 'Reload on the error page of a file that was not there opens it', async (h) => {
  const file = path.join(dir, 'late.html')
  const url = pathToFileURL(file).href
  await h.inWin(h.W, 'tab.new', { url })
  await h.error(url)
  fs.writeFileSync(file, '<!doctype html><title>late file</title>')
  await h.inWin(h.W, 'tab.reload')
  await until(async () => (await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((x) => x.getURL() === u)?.getTitle(), url)) === 'late file', 'the file', 4000)
})

await part('B5', 'Reload on the notice of a site on a port of its own tries https again and does not go to http', async (h) => {
  both.http.length = 0
  const host = 'reload.example.com'
  const O = `http://${host}:${OP}/x`
  const T = `https://${host}:${OP}/x`
  await h.open(home.at('b5'))
  await h.inWin(h.W, 'tab.navigate', { url: `${host}:${OP}/x` })
  await h.error(O, '1')
  for (const hard of [false, true]) {
    const tries = both.tries
    await h.page('swyr://error', 'window.__old = true')
    await h.inWin(h.W, 'tab.reload', { hard })
    await until(async () => both.http.length || (await h.page('swyr://error', 'window.__old !== true && document.querySelectorAll("button").length > 0')) === true, 'the next page')
    assert.deepEqual(await notOnNotice(h, O, T, 'after Reload'), [])
    assert.ok(both.tries > tries, 'https was tried again')
    const { entries } = await h.front()
    assert.equal(entries.filter((e) => e.startsWith('swyr://error')).length, 1, 'one notice in the history: ' + entries.join(' '))
  }
  secure.mended.add(host)
  await h.inWin(h.W, 'tab.reload')
  await h.settled((x) => x.url === T && x.title === 'secure x', 'the page over https', h.W, 6000)
  assert.deepEqual(both.http, [], 'asked for over http')
})

// ----- C: a stand-in for the update server, which answers when the step says so
const feed = { waiting: [], asked: 0 }
const updates = http.createServer((req, res) => {
  if (!req.url.split('?')[0].endsWith('/latest-mac.yml')) return void res.writeHead(404).end()
  feed.asked++
  feed.waiting.push(() => {
    res.writeHead(200, { 'content-type': 'text/yaml' })
    res.end(['version: 9.9.9', 'files:', '  - url: x.zip', '    sha512: AAAA', '    size: 1', 'path: x.zip', 'sha512: AAAA', `releaseDate: '2026-01-01T00:00:00.000Z'`, ''].join('\n'))
  })
})
await new Promise((r) => updates.listen(0, '127.0.0.1', r))
const updating = (timeout) => () => {
  process.env.SWYR_UPDATE_FEED = `http://127.0.0.1:${updates.address().port}/feed`
  process.env.SWYR_UPDATE_NO_DOWNLOAD = '1'
  if (timeout) process.env.SWYR_UPDATE_CHECK_TIMEOUT_MS = String(timeout)
  feed.asked = 0
  feed.waiting.length = 0
}
/** a check the app starts by itself (it does so when it comes to the front, which is only said here), and one asked for during it */
async function askedDuringOne(h) {
  await h.ev(({ app }) => void app.emit('activate', {}, true))
  await until(() => feed.asked === 1, 'the check the app starts by itself')
  assert.equal((await h.t.state()).update.status, 'checking')
  await h.ev(({ app }, w) => {
    globalThis.__asked = { done: null }
    void app
    void globalThis.__swyr.dispatchIn(w, 'update.checkInteractive', {}).then((r) => (globalThis.__asked.done = r))
  }, h.W)
  await sleep(500)
  return h.ev(() => globalThis.__asked.done)
}

await part('C1', 'Check for Updates during a check answers with the outcome of that check', async (h) => {
  const early = await askedDuringOne(h)
  console.log('   answer before the server answered:', JSON.stringify(early))
  feed.waiting.forEach((send) => send())
  const r = await until(() => h.ev(() => globalThis.__asked.done), 'the answer')
  assert.deepEqual([early, r.status, r.version], [null, 'available', '9.9.9'])
  assert.equal(feed.asked, 1, 'one check')
  // the next one is a check of its own
  const next = h.inWin(h.W, 'update.checkInteractive')
  await until(() => feed.asked === 2, 'the next check')
  feed.waiting.at(-1)()
  assert.equal((await next).status, 'available')
}, updating())

await part('C2', 'the same when that check gets no answer', async (h) => {
  const early = await askedDuringOne(h)
  console.log('   answer before the time was over:', JSON.stringify(early))
  const r = await until(() => h.ev(() => globalThis.__asked.done), 'the answer')
  assert.deepEqual([early, r.status, r.error], [null, 'error', 'The update check did not finish. Try again later.'])
  assert.equal(feed.asked, 1, 'one check')
  // one that nobody asked about ends without a word, as before
  await h.ev(({ app }) => void app.emit('activate', {}, true))
  await until(() => feed.asked === 2, 'the next check the app starts by itself')
  const s = await h.t.waitFor((x) => x.update.status !== 'checking', 'its end', 8000)
  assert.deepEqual([s.update.status, s.update.error], ['idle', undefined])
}, updating(3000))

// ----- D: a home folder of the test's own, with bookmarks where another browser keeps them
await part('D1', 'what was imported stays marked in the welcome guide and is not imported twice', async (h) => {
  const G = 'swyr://onboarding'
  const button = (label) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`
  const press = (label) => until(() => h.page(G, `(() => { const b = ${button(label)}; if (!b || b.disabled) return false; b.click(); return true })()`), `the button "${label}"`)
  const text = async () => (await h.page(G, 'document.body.innerText')) ?? ''
  const folders = async () => (await h.t.state()).items.filter((i) => i.kind === 'folder' && i.title === 'Chrome Bookmarks').length
  /** what the step shows: the line with the outcome, and whether each button can be pressed */
  const shows = async () => ({
    line: /Imported \d+ bookmarks?/.exec(await text())?.[0] ?? null,
    chrome: await h.page(G, `(() => { const b = [...document.querySelectorAll('button')].find((x) => /Chrome/.test(x.textContent)); return b ? { text: b.textContent.trim(), disabled: b.disabled } : null })()`),
    safari: await h.page(G, `${button('From Safari')}?.disabled ?? null`)
  })
  // nothing below may look at the person's own browsers
  assert.equal(await h.ev(() => process.getBuiltinModule('node:os').homedir()), path.join(dir, 'home'), 'the home folder of the app')
  await h.settled((f) => f.url.startsWith(G), 'the welcome guide')
  await press('Get started')
  await press('From Chrome')
  await until(async () => (await shows()).line, 'the outcome')
  const first = await shows()
  assert.equal(await folders(), 1)
  await press('Continue')
  await until(async () => /Pick your colours/.test(await text()), 'the next step')
  await press('Back')
  await until(async () => /Bring your tabs/.test(await text()), 'the import step again')
  const again = await shows()
  console.log('   after Back:', JSON.stringify(again))
  await h.page(G, `[...document.querySelectorAll('button')].find((x) => /Chrome/.test(x.textContent)).click()`)
  await sleep(800)
  const count = await folders()
  console.log('   folders after a second press:', count)
  assert.deepEqual([again, count], [first, 1])
  assert.deepEqual(first.chrome, { text: 'Imported from Chrome', disabled: true })
  assert.equal(first.safari, false, 'the other sources can still be imported')
  // the page loaded again is the same first run
  await h.inWin(h.W, 'tab.reload')
  await until(async () => /This is lathe/.test(await text().catch(() => '')), 'the guide from its start')
  await press('Get started')
  assert.deepEqual(await shows(), first, 'after a reload')
}, () => {
  const mine = path.join(dir, 'home')
  const at = path.join(mine, 'Library', 'Application Support', 'Google', 'Chrome', 'Default')
  fs.mkdirSync(at, { recursive: true })
  fs.copyFileSync(path.join(repo, 'tests/fixtures/chrome/Bookmarks'), path.join(at, 'Bookmarks'))
  process.env.HOME = mine
  return { onboarding: true }
})

for (const s of [home, plain]) await s.stop()
for (const s of [server, updates]) {
  s.closeAllConnections()
  s.close()
}
for (const s of [inside, insecure, front]) {
  s.closeAllConnections?.()
  s.close()
}
if (failed.length) {
  console.log(`errpage184: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('errpage184: all passed')
process.exit(0)
