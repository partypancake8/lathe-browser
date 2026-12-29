// HTTPS-first and what a person is asked or sends on the way, hidden, against local servers only. Public-looking names
// (*.example.com) point at 127.0.0.1 inside the test app, a local http and https server stand in for ports 80 and 443,
// and the https server's certificate is trusted by its fingerprint, as in https-first-e2e.mjs.
//   A1  a sign-in the https site asks for stays past 3 s, with no notice, and its answer opens the page over https
//   A2  the same for an address typed without a scheme
//   A3  the same in a private window
//   A4  the connection breaks after a slow sign-in: the ordinary error page for the https address, no way to http there
//   A5  after a slow sign-in the https site sends the tab back to http: the notice, and no http request before it
//   A6  a certificate question (a stand-in for the engine's event) stops the 3 s too
//   A7  a link to a download on the https site: the page with the link stays
//   A8  a link the https site answers with no content: the page with the link stays (a regular and a private window)
//   A9  the https site's headers come in time, with no content type, and its text later: the page opens
//   A10 the same in a private window, and a download there whose data comes slowly leaves the page
//   A11 with the request blocker failed to start: the sign-in stays, and a download leaves the page
//   B1  a form sent by POST to a site with no working https arrives over http with its data, and no notice comes,
//       also with Block ads and trackers turned off
//   B2  the same in a private window
//   B3  a form sent by POST to a site that has https goes over http, as the page asks (the cost of B1)
//   B4  a form sent to an https address that hands it on (307, 308) to http: its data goes over https there, or, with no
//       working https, nowhere (a regular and a private window)
//   B5  the same when an http address the form was sent to hands it on to http on another site
//   B6  a form with nothing in it is still tried over https first (a regular and a private window)
//   B7  a form with a file, and a form that opens a new tab, arrive over http with their data
// HTTPS183_ONLY=<step>[,...] runs only those steps.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('https183', 9)
/** longer than HTTPS-first waits for an answer (3 s) */
const PAST_LIMIT_MS = 4500
const only = (process.env.HTTPS183_ONLY || '').split(',').filter(Boolean)
const failed = []
let ran = 0
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  ran++
  try {
    await fn()
    console.log('https183: PASS', name)
  } catch (err) {
    console.log('https183: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 12).join('\n   '))
    failed.push(name)
  }
}
async function until(get, ok, label, ms = 15000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}

const dir = tmpDir('swyr-https183-')
const keyFile = path.join(dir, 'site.key')
const crtFile = path.join(dir, 'site.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '2', '-subj', '/CN=example.com', '-addext', 'subjectAltName=DNS:*.example.com'], { stdio: 'ignore' })
const cert = fs.readFileSync(crtFile, 'utf8')
const key = fs.readFileSync(keyFile, 'utf8')
const fingerprint = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')

/** every request either server saw, with the body it came with */
const seen = []
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
const page = (title, body = '') => `<!doctype html><title>${title}</title>${body}`
const bodyOf = async (req) => {
  let b = ''
  for await (const c of req) b += c
  return b
}
/** hosts with no working https: the handshake fails */
const noHttps = (host) => /^only/.test(host)
let HP = 0
let SP = 0
const held = []
const plain = http.createServer(async (req, res) => {
  const host = hostOnly(req.headers.host)
  seen.push({ scheme: 'http', host, path: req.url, method: req.method, body: await bodyOf(req) })
  if (req.url.startsWith('/hand')) return res.writeHead(307, { location: `http://${new URL(req.url, 'http://x').searchParams.get('to')}:${HP}/send` }).end()
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(page(`plain ${req.method} ${host}`))
})
const secure = https.createServer(
  { key, cert, SNICallback: (name, cb) => (noHttps(name) ? cb(new Error('no https here')) : cb(null, tls.createSecureContext({ key, cert }))) },
  async (req, res) => {
    const host = hostOnly(req.headers.host)
    seen.push({ scheme: 'https', host, path: req.url, method: req.method, body: await bodyOf(req) })
    if (/^silent/.test(host)) return void held.push(res)
    if (/^auth/.test(host) && !req.headers.authorization) {
      res.writeHead(401, { 'www-authenticate': `Basic realm="${host}"`, 'content-type': 'text/html' })
      return res.end(page('no sign-in'))
    }
    if (/^authbreak/.test(host)) return req.socket.destroy()
    if (/^authback/.test(host)) {
      res.writeHead(302, { location: `http://${host}:${HP}/back` })
      return res.end()
    }
    // hands a form on to an http address: ?to=<host>
    if (req.url.startsWith('/hand')) {
      const u = new URL(req.url, 'https://x')
      return res.writeHead(Number(u.searchParams.get('with')), { location: `http://${u.searchParams.get('to')}:${HP}/send` }).end()
    }
    if (/^file/.test(host)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${host}.bin"` })
      return res.end('file')
    }
    if (/^slowfile/.test(host)) {
      // (the engine reads the first of the data to tell the type)
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${host}.bin"` })
      res.write('f')
      await sleep(PAST_LIMIT_MS + 2500)
      return res.end('ile')
    }
    if (/^empty/.test(host)) return res.writeHead(204).end()
    if (/^late/.test(host)) {
      // (no content type: the engine waits for the text to tell what it is)
      res.writeHead(200, { 'cache-control': 'no-store' })
      res.flushHeaders()
      await sleep(PAST_LIMIT_MS)
      return res.end(page(`secure ${req.method} ${host}`))
    }
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    res.end(page(`secure ${req.method} ${host}`))
  }
)
secure.on('tlsClientError', () => undefined)
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
HP = plain.address().port
SP = secure.address().port
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example.com 127.0.0.1'
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = fingerprint

let t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const seenFor = (scheme, host) => seen.filter((r) => r.scheme === scheme && r.host === host)
const urls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL(), title: w.getTitle() })))
const waitPage = (pred, label) => until(async () => (await urls()).find(pred), Boolean, label)
/** the swyr://error page about an address of this host: 'notice' (Continue to http), 'error' (the ordinary one) or none */
const errorAbout = async (host) => {
  for (const { url } of await urls()) {
    if (!URL.canParse(url)) continue
    const u = new URL(url)
    if (u.protocol !== 'swyr:' || u.host !== 'error' || !u.searchParams.get('url')?.includes(`//${host}:`)) continue
    return { kind: u.searchParams.get('https') === '1' ? 'notice' : 'error', about: u.searchParams.get('url'), name: u.searchParams.get('name') }
  }
  return null
}
const dispatchIn = (P, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.P, a.command, a.payload), { P, command, payload })
const sheetIn = async (P) => {
  const o = (await t.state()).windows.find((w) => w.id === P)?.overlay
  return o?.dialog === 'httpAuth' ? o : null
}
/** opens an address whose https site asks for a sign-in, waits past the limit, and answers: the sheet must be the same one */
async function slowSignIn(P, url, host) {
  await dispatchIn(P, 'tab.new', { url })
  const sheet = await until(() => sheetIn(P), Boolean, 'the sign-in')
  await sleep(PAST_LIMIT_MS)
  assert.equal(await errorAbout(host), null, 'the tab gave up on https while the sign-in was up')
  assert.equal((await sheetIn(P))?.promptId, sheet.promptId, 'the sign-in is gone')
  assert.equal(await dispatchIn(P, 'auth.respond', { promptId: sheet.promptId, username: 'ann', password: 'secret' }), true)
}
const signedIn = async (P, url, host) => {
  await slowSignIn(P, url, host)
  await waitPage((p) => p.url.startsWith(`https://${host}:${SP}/`) && p.title === `secure GET ${host}`, 'the page over https')
  assert.deepEqual(seenFor('http', host), [], 'something went out over http')
}

const inPrivate = async (from, fn) => {
  await dispatchIn(from, 'window.newIncognito')
  const s = await t.waitFor((x) => x.windows.some((w) => w.incognito === true), 'private window')
  const P = s.windows.find((w) => w.incognito).id
  try {
    await fn(P)
  } finally {
    await dispatchIn(P, 'window.close')
    await t.waitFor((x) => !x.windows.some((w) => w.incognito), 'private window closed')
  }
}
const inPage = (id, js) => ev(({ webContents }, [i, code]) => webContents.fromId(i).executeJavaScript(code, true), [id, js])
/** follows a link from a page on this machine to a host whose https answer shows no page: the page must stay */
async function linkStays(P, host) {
  const from = `http://127.0.0.1:${HP}/to-${host}`
  await dispatchIn(P, 'tab.new', { url: from })
  const p = await waitPage((x) => x.url === from && x.title === 'plain GET 127.0.0.1', 'the page with the link')
  await inPage(p.id, `location.href = 'http://${host}:${HP}/x'; 1`)
  await until(() => seenFor('https', host).length, (n) => n === 1, 'the https request')
  await sleep(PAST_LIMIT_MS)
  assert.equal(await errorAbout(host), null, 'the page was replaced by an error page')
  assert.equal((await urls()).find((x) => x.id === p.id)?.title, 'plain GET 127.0.0.1')
  assert.deepEqual(seenFor('http', host), [])
}
const downloaded = async (host) => until(async () => (await t.state()).downloads.find((d) => JSON.stringify(d).includes(host))?.state, (v) => v === 'completed', 'the download')

try {
  const first = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id

  await part('A1 a sign-in of the https site stays past the limit, and its answer opens the page over https', async () => {
    await signedIn(first, `http://auth1.example.com:${HP}/`, 'auth1.example.com')
  })
  await part('A2 the same for an address typed without a scheme', async () => {
    await signedIn(first, `auth2.example.com:${SP}/x`, 'auth2.example.com')
  })
  await part('A3 the same in a private window', async () => {
    await inPrivate(first, (P) => signedIn(P, `http://auth3.example.com:${HP}/`, 'auth3.example.com'))
  })
  await part('A4 the connection breaks after a slow sign-in: the ordinary error page, with no way to http', async () => {
    const host = 'authbreak.example.com'
    await slowSignIn(first, `http://${host}:${HP}/`, host)
    const e = await until(() => errorAbout(host), Boolean, 'the error page')
    assert.deepEqual([e.kind, e.about], ['error', `https://${host}:${SP}/`])
    assert.deepEqual(seenFor('http', host), [])
  })
  await part('A5 the https site sends the tab back to http after a slow sign-in: the notice, before any http request', async () => {
    const host = 'authback.example.com'
    await slowSignIn(first, `http://${host}:${HP}/`, host)
    const e = await until(() => errorAbout(host), Boolean, 'the notice')
    assert.deepEqual([e.kind, e.about, e.name], ['notice', `http://${host}:${HP}/back`, 'ERR_REDIRECTED_TO_HTTP'])
    assert.deepEqual(seenFor('http', host), [])
  })
  await part('A6 a certificate question stops the limit too', async () => {
    // a real question needs a certificate in the keychain, so the event is made here, with the text the engine puts in
    // it (host:port); the site itself gives no answer, as while a question is up
    const host = 'silent1.example.com'
    const id = await dispatchIn(first, 'tab.new', { url: `http://${host}:${HP}/` })
    await until(() => seenFor('https', host).length, (n) => n === 1, 'the https request')
    const emitted = await ev(({ app, webContents }, at) => {
      const tabs = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.isLoadingMainFrame())
      if (tabs.length === 1) app.emit('select-client-certificate', { preventDefault() {} }, tabs[0], at, [], () => undefined)
      return tabs.length
    }, `${host}:${SP}`)
    assert.equal(emitted, 1, 'one tab is on its way')
    await sleep(PAST_LIMIT_MS)
    assert.equal(await errorAbout(host), null, 'the tab gave up on https while the question was up')
    await dispatchIn(first, 'tab.close', { id })
  })
  await part('A7 a link to a download on the https site leaves the page as it is', async () => {
    await linkStays(first, 'file1.example.com')
    await downloaded('file1.example.com')
  })
  await part('A8 a link the https site answers with no content leaves the page as it is, in a regular and a private window', async () => {
    const wrong = []
    await linkStays(first, 'empty1.example.com').catch((e) => wrong.push('regular: ' + e.message))
    await inPrivate(first, (P) => linkStays(P, 'empty2.example.com')).catch((e) => wrong.push('private: ' + e.message))
    assert.deepEqual(wrong, [])
  })
  const opensLate = async (P, host) => {
    await dispatchIn(P, 'tab.new', { url: `http://${host}:${HP}/` })
    const end = await until(async () => (await errorAbout(host)) ?? (await urls()).find((p) => p.title === `secure GET ${host}`), Boolean, 'the page')
    assert.equal(end.kind, undefined, 'the tab gave up on https')
  }
  await part('A9 an answer whose text comes after the limit opens', async () => {
    await opensLate(first, 'late1.example.com')
  })
  await part('A10 the same in a private window, and a slow download there leaves the page as it is', async () => {
    const wrong = []
    await inPrivate(first, async (P) => {
      await opensLate(P, 'late2.example.com').catch((e) => wrong.push('page: ' + e.message))
      await linkStays(P, 'slowfile1.example.com').catch((e) => wrong.push('download: ' + e.message))
      for (const d of (await t.state()).downloads) if (d.state === 'progressing') await t.dispatch('downloads.cancel', { id: d.id })
    })
    assert.deepEqual(wrong, [])
  })
  /** sends a form from a page on this machine and gives the page it was sent from */
  const sendForm = async (P, host, method, { action = `http://${host}:${HP}/send`, fields = '<input name="who" value="ann">', more = '' } = {}) => {
    const from = `http://127.0.0.1:${HP}/form-${host}`
    await dispatchIn(P, 'tab.new', { url: from })
    const p = await waitPage((x) => x.url === from && x.title === 'plain GET 127.0.0.1', 'the page with the form')
    await inPage(p.id, `(() => {
      const f = document.createElement('form')
      f.method = '${method}'
      f.action = '${action}'
      f.innerHTML = '${fields}'
      document.body.append(f)
      ${more}
      f.submit()
    })()`)
    return p.id
  }
  const requests = (scheme, host) => seenFor(scheme, host).filter((r) => r.path.startsWith('/send')).map((r) => [r.method, r.path, r.body])
  /** a form sent by POST: it arrives once, over http, with its data, and the tab shows the answer */
  const posts = async (P, host) => {
    const id = await sendForm(P, host, 'post')
    const end = await until(async () => (await errorAbout(host)) ?? (await urls()).find((p) => p.id === id && /^(plain|secure) \S+ (only|both)/.test(p.title)), Boolean, 'the answer')
    assert.equal(end.kind, undefined, 'the notice came: ' + JSON.stringify(end))
    assert.equal(end.title, `plain POST ${host}`)
    assert.deepEqual(requests('http', host), [['POST', '/send', 'who=ann']])
    assert.deepEqual(requests('https', host), [])
  }
  await part('B1 a form sent by POST to a site with no working https arrives with its data', async () => {
    await posts(first, 'only1.example.com')
    // (what decides this runs with the ad blocker turned off too)
    await t.dispatch('settings.set', { adblock: false })
    await posts(first, 'only3.example.com').finally(() => t.dispatch('settings.set', { adblock: true }))
  })
  await part('B2 the same in a private window', async () => {
    await inPrivate(first, (P) => posts(P, 'only2.example.com'))
  })
  await part('B3 a form sent by POST to a site that has https goes over http, as the page asks', async () => {
    await posts(first, 'both1.example.com')
  })
  const bothWindows = async (fn) => {
    const wrong = []
    await fn(first, 'a').catch((e) => wrong.push('regular: ' + e.message))
    await inPrivate(first, (P) => fn(P, 'b')).catch((e) => wrong.push('private: ' + e.message))
    assert.deepEqual(wrong, [])
  }
  /** a form was handed on to http on this host, which has https: its data came there over https, and not over http */
  const overHttps = async (host) => {
    await waitPage((p) => p.title === `secure POST ${host}`, 'the answer over https').catch(() => undefined)
    assert.deepEqual(requests('http', host), [], 'the data went over http')
    assert.deepEqual(requests('https', host), [['POST', '/send', 'who=ann']])
  }
  /** the same for a host with no working https: the notice, and nothing sent over http */
  const nowhere = async (host) => {
    await until(async () => (await errorAbout(host)) ?? (requests('http', host).length ? 'sent' : null), Boolean, 'the notice').catch(() => undefined)
    assert.deepEqual(requests('http', host), [], 'the data went over http')
    assert.equal((await errorAbout(host))?.kind, 'notice')
  }
  await part('B4 a form sent to https and handed on to http does not send its data over http', async () => {
    await bothWindows(async (P, n) => {
      const same = `handsame${n}.example.com`
      await sendForm(P, same, 'post', { action: `https://${same}:${SP}/hand?with=308&to=${same}` })
      await overHttps(same)
      const none = `onlyhand${n}.example.com`
      await sendForm(P, none, 'post', { action: `https://${same}:${SP}/hand?with=307&to=${none}` })
      await nowhere(none)
    })
  })
  await part('B5 a form sent to http and handed on to http elsewhere is tried over https there', async () => {
    await bothWindows(async (P, n) => {
      const to = `next${n}.example.com`
      // (the engine takes the test's certificate for a host once a page of it has loaded)
      await dispatchIn(P, 'tab.new', { url: `https://${to}:${SP}/` })
      await waitPage((p) => p.title === `secure GET ${to}`, 'the site over https')
      await sendForm(P, to, 'post', { action: `http://start${n}.example.com:${HP}/hand?to=${to}` })
      await overHttps(to)
      assert.deepEqual(seenFor('http', `start${n}.example.com`).filter((r) => r.path.startsWith('/hand')).map((r) => [r.method, r.body]), [['POST', 'who=ann']], 'the first address')
    })
  })
  await part('B6 a form sent by POST with nothing in it is still tried over https first', async () => {
    await bothWindows(async (P, n) => {
      const host = `bothempty${n}.example.com`
      await sendForm(P, host, 'post', { fields: '' })
      await until(() => requests('http', host).length + requests('https', host).length, (x) => x > 0, 'the form')
      assert.deepEqual([requests('http', host), requests('https', host)], [[], [['POST', '/send', '']]])
    })
  })
  await part('B7 a form with a file, and one that opens a new tab, arrive over http with their data', async () => {
    await bothWindows(async (P, n) => {
      const file = `onlyfile${n}.example.com`
      await sendForm(P, file, 'post', { fields: '<input type="file" name="doc">', more: `f.enctype = 'multipart/form-data'; const d = new DataTransfer(); d.items.add(new File(['the text of the file'], 'a.txt')); f.elements.doc.files = d.files` })
      await until(() => requests('http', file).length, (x) => x > 0, 'the file')
      assert.equal(requests('http', file).length, 1)
      assert.match(requests('http', file)[0][2], /the text of the file/)
      const tab = `onlytab${n}.example.com`
      const from = `http://127.0.0.1:${HP}/tab-${tab}`
      await dispatchIn(P, 'tab.new', { url: from })
      const p = await waitPage((x) => x.url === from && x.title === 'plain GET 127.0.0.1', 'the page with the form')
      await inPage(p.id, `document.body.innerHTML = '<form method="post" target="_blank" action="http://${tab}:${HP}/send"><input type="hidden" name="who" value="ann"><button style="position:fixed;inset:0;width:100vw;height:100vh">send</button></form>'; 1`)
      // (a new tab needs a click, and a page takes none in its first moment)
      await sleep(1200)
      await ev(({ webContents }, id) => {
        const wc = webContents.fromId(id)
        for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 100, y: 100, button: 'left', clickCount: 1 })
      }, p.id)
      await until(() => requests('http', tab).length, (x) => x > 0, 'the form in the new tab')
      assert.deepEqual(requests('http', tab), [['POST', '/send', 'who=ann']])
    })
  })
  await part('A11 with the request blocker failed to start the sign-in stays and a download leaves the page', async () => {
    await t.close()
    process.env.SWYR_TEST_REQUESTS_FAIL = '1'
    try {
      t = await launch()
    } finally {
      delete process.env.SWYR_TEST_REQUESTS_FAIL
    }
    const s = await t.waitFor((x) => x.windows?.length === 1, 'window')
    const profile = s.profiles.find((p) => !p.incognito)
    await until(() => ev(({ session }, p) => globalThis.__swyrRequestState?.(session.fromPartition(p)), profile.partition || `persist:profile-${profile.id}`), (v) => v === 'failed', 'the blocker failed to start', 20000)
    const wrong = []
    await signedIn(s.windows[0].id, `http://auth4.example.com:${HP}/`, 'auth4.example.com').catch((e) => wrong.push('sign-in: ' + e.message))
    await linkStays(s.windows[0].id, 'file2.example.com').catch((e) => wrong.push('download: ' + e.message))
    assert.deepEqual(wrong, [])
  })

  if (process.env.HTTPS183_LOG) console.log('log', JSON.stringify(await t.dispatch('httpsFirst.testLog')))
} finally {
  for (const r of held) r.destroy()
  await t.close()
  for (const s of [plain, secure]) {
    s.close()
    s.closeAllConnections?.()
  }
}
if (!ran) throw new Error('no step is named so: ' + only.join(','))
if (failed.length) {
  console.log(`https183: FAILED ${failed.length}:\n  ${failed.join('\n  ')}`)
  process.exit(1)
}
console.log('https183: passed')
