// A site that asks for a client certificate (A), and an error page for an address with a user name and password in it (B).
// A hidden launch with a temporary profile; servers on this machine only,
// with made-up names mapped to it. The certificate requests of A are stand-ins for the engine's event, with made-up
// certificates: a real one needs a certificate in the keychain. They name the server as host:port, or as an address.
//   A1  a server of the site the tab shows asks: the sheet is there, with that host and port and the page shown, and what
//       is chosen there is sent and kept for the host; Cancel sends none
//   A2  the host and port a tab is on its way to asks before its page is there: the sheet says that a page from it is
//       loading and which page the tab still shows; another host or port of that site gets no sheet and no certificate
//   A3  another site, the site of a frame, text that is no address of a server, and a page of lathe's own: no sheet, none sent
//   A4  a page of another site sends the tab to a site that answers without a page (204) and asks in its name: no sheet
//       and no certificate, with and without an answer kept for the host, also while the page still loads a frame
//   A5  the same with an answer that is a download
//   A6  the same with a load that the page stops and a link to another app; after a load that fails, the error page gets
//       none either
//   A7  a request of a tab in the background waits, and gets none when the navigation it came with is over by then
//   A8  a second navigation takes the place of one that waits: the host of the first gets no sheet and no certificate, the
//       host of the second gets the sheet
//   B1  the error page of a site that is down shows no user name or password, and Retry still signs in with them
//   B2  the same for a certificate error, with Advanced open
//   B3  the same for an address that does not parse
// SAFE192_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('safe192', 5)
const only = (process.env.SAFE192_ONLY || '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 24).join('\n    '))
  }
}
async function until(fn, label, ms = 12000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

// a certificate for the made-up names, made for the run and accepted by the app under test alone
const certDir = tmpDir('swyr-safe192-site-')
const [siteKey, siteCert] = ['key', 'crt'].map((x) => path.join(certDir, 'site.' + x))
const NAMES = ['evil.example', 'bank.example', '*.bank.example']
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', siteKey, '-out', siteCert, '-days', '2', '-subj', '/CN=bank.example', '-addext', `subjectAltName=${NAMES.map((n) => 'DNS:' + n).join(',')}`], { stdio: 'ignore' })
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(fs.readFileSync(siteCert)).raw).digest('base64')
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example 127.0.0.1, MAP *.example.com 127.0.0.1'

const held = []
/** requests for /held and the paths that answer without a page, as host and path */
const asked = []
const handle = (req, res) => {
  const u = new URL(req.url, 'http://x')
  if (/^\/(held|none|file|cut)$/.test(u.pathname)) asked.push(req.headers.host + u.pathname)
  if (u.pathname === '/held') return void held.push(res)
  if (u.pathname === '/none') return void res.writeHead(204).end()
  if (u.pathname === '/file') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="safe192.bin"' }).end('file')
  if (u.pathname === '/cut') return void req.socket.destroy()
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  const frame = u.searchParams.get('frame')
  res.end(`<!doctype html><title>page ${u.pathname.slice(1)}</title><h1>page</h1>${frame ? `<iframe src="${frame}"></iframe>` : ''}`)
}
const server = http.createServer(handle)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const at = (p, host = '127.0.0.1') => `http://${host}:${PORT}/${p}`
const sites = https.createServer({ key: fs.readFileSync(siteKey), cert: fs.readFileSync(siteCert) }, handle)
sites.on('tlsClientError', () => undefined)
await new Promise((r) => sites.listen(0, '127.0.0.1', r))
const SP = sites.address().port
const secureAt = (host, p) => `https://${host}:${SP}/${p}`

/** a site that asks for a sign-in; it can be down. signIns: what came with each request for its page */
const signIns = []
const site = http.createServer((req, res) => {
  // (the page, not its icon, which is asked for without them)
  if (req.url.startsWith('/a@b')) signIns.push(req.headers.authorization ?? '')
  if (!req.headers.authorization) return void res.writeHead(401, { 'www-authenticate': 'Basic realm="site"', 'content-type': 'text/html' }).end('<title>no sign-in</title>')
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>signed in</title>')
})
await new Promise((r) => site.listen(0, '127.0.0.1', r))
const SITE = site.address().port
await new Promise((r) => site.close(r))

// a certificate this Mac does not trust, made for the run
const dir = tmpDir('swyr-safe192-')
const [key, cert] = ['key', 'crt'].map((x) => path.join(dir, 'bad.' + x))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=certbad.example.com', '-addext', 'subjectAltName=DNS:certbad.example.com'], { stdio: 'ignore' })
const secure = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => res.end('secure'))
secure.on('tlsClientError', () => undefined)
await new Promise((r) => secure.listen(0, '127.0.0.1', r))

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const pages = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.mainFrame.url, title: w.getTitle(), loading: w.isLoadingMainFrame() })))
/** a tab with a page. busy: it still loads a frame, so only the title tells that it is there */
const open = async (url, busy = false) => {
  const tab = await t.dispatch('tab.new', { url })
  const title = 'page ' + new URL(url).pathname.slice(1)
  const p = await until(async () => (await pages()).find((x) => x.url === url && x.title === title && (busy || !x.loading)), url)
  return { id: p.id, tab }
}
/** the engine's event for a page, with `count` made-up certificates. The slot has what was sent (null: none) once answered */
async function ask(id, server, { answer = null, count = 2 } = {}) {
  return ev(
    ({ app, webContents }, a) => {
      const person = (n) => ({ commonName: n, organizations: [], organizationUnits: [], locality: '', state: '', country: '' })
      const list = Array.from({ length: a.count }, (_x, i) => ({ subjectName: `Person ${i + 1}`, issuerName: 'Test CA', serialNumber: String(i + 1), validStart: 1700000000, validExpiry: 2000000000, fingerprint: `sha256/person${i + 1}`, data: '', subject: person(`Person ${i + 1}`), issuer: person('Test CA') }))
      globalThis.__swyr.clientCertAnswers([a.answer])
      const slots = (globalThis.__safe192 ??= [])
      const slot = { done: false, sent: null }
      slots.push(slot)
      app.emit('select-client-certificate', { preventDefault() {} }, webContents.fromId(a.id), a.server, list, (c) => {
        slot.done = true
        slot.sent = c ? c.fingerprint : null
      })
      return slots.length - 1
    },
    { id, server, answer, count }
  )
}
const slotOf = (n) => ev((_e, i) => globalThis.__safe192[i], n)
const log = () => ev(() => globalThis.__swyr.clientCertLog())
/** the same, answered: what was sent and what was asked */
async function certificate(id, server, options) {
  const before = (await log()).length
  const n = await ask(id, server, options)
  await until(async () => (await slotOf(n)).done, 'an answer to ' + server, 5000)
  const entries = (await log()).slice(before)
  assert.equal(entries.length, 1, 'one request, one entry: ' + JSON.stringify(entries))
  return { sent: (await slotOf(n)).sent, how: entries[0].how, host: entries[0].host, detail: entries[0].sheet?.detail ?? null }
}
const run = (id, js) => ev(({ webContents }, [i, code]) => webContents.fromId(i).mainFrame.executeJavaScript(code, true), [id, js])
/** no sheet and no certificate, although the first one would be the answer */
const refusedAll = async (id, servers, wrong, label = '') => {
  for (const s of servers) {
    const r = await certificate(id, s, { answer: 0 })
    if (r.sent !== null || r.how !== 'refused' || r.detail) wrong.push(`${label}${s}: ${JSON.stringify(r)}`)
  }
}
const letGo = () => {
  for (const res of held.splice(0)) res.destroy()
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'the window')

  await part('A1', 'a server of the site a tab shows asks for a certificate: the person chooses, and Cancel sends none', async () => {
    const { id } = await open(at('a1'))
    const none = await certificate(id, '127.0.0.1:9443')
    assert.deepEqual([none.sent, none.how, none.host], [null, 'asked', '127.0.0.1:9443'])
    assert.equal(none.detail, `127.0.0.1:9443 asks for a certificate to identify you, from the tab showing 127.0.0.1:${PORT}. Cancel sends none.`)
    const second = await certificate(id, '127.0.0.1:9443', { answer: 1 })
    assert.deepEqual([second.sent, second.how], ['sha256/person2', 'asked'], 'Cancel is not kept')
    const again = await certificate(id, '127.0.0.1:9443')
    assert.deepEqual([again.sent, again.how], ['sha256/person2', 'remembered'])
    // the usual port is left out, as in an address; another port is another host to ask about
    const usual = await certificate(id, '127.0.0.1:443', { answer: 0 })
    assert.deepEqual([usual.sent, usual.how, usual.host], ['sha256/person1', 'asked', '127.0.0.1'])
    const address = await certificate(id, 'https://127.0.0.1/x')
    assert.deepEqual([address.sent, address.how, address.host], ['sha256/person1', 'remembered', '127.0.0.1'], 'a whole address is taken too')
    // another host of the site shown
    const bank = await open(secureAt('www.bank.example', 'a1'))
    const other = await certificate(bank.id, `login.bank.example:${SP}`)
    assert.equal(other.detail, `login.bank.example:${SP} asks for a certificate to identify you, from the tab showing www.bank.example:${SP}. Cancel sends none.`)
  })

  await part('A2', 'the host and port a tab is on its way to asks for a certificate: the sheet tells it from the page shown', async () => {
    const { id } = await open(secureAt('evil.example', 'a2'))
    await run(id, `location.href = ${JSON.stringify(secureAt('login.bank.example', 'held'))}; 1`)
    await until(() => held.length, 'the request of the page to come')
    const wrong = []
    await refusedAll(id, [`www.bank.example:${SP}`, `bank.example:${SP}`, 'login.bank.example:443', `login.bank.example:${SP + 1}`], wrong)
    assert.deepEqual(wrong, [], 'another host or port of the site to come')
    const r = await certificate(id, `login.bank.example:${SP}`, { answer: 0 })
    assert.deepEqual([r.sent, r.how], ['sha256/person1', 'asked'])
    assert.equal(r.detail, `login.bank.example:${SP} asks for a certificate to identify you while a page from it is loading in the tab. The tab still shows evil.example:${SP}. Cancel sends none.`)
    const again = await certificate(id, `login.bank.example:${SP}`)
    assert.deepEqual([again.sent, again.how], ['sha256/person1', 'remembered'])
    held.shift().end('<!doctype html><title>came</title>')
    await until(async () => (await pages()).find((p) => p.id === id && p.title === 'came'), 'the page')
    const there = await certificate(id, `www.bank.example:${SP}`)
    assert.deepEqual([there.how, there.detail?.includes(`from the tab showing login.bank.example:${SP}`)], ['asked', true], JSON.stringify(there))
  })

  await part('A3', 'another site, a frame, a text that names no server, and a page of lathe get no sheet and no certificate', async () => {
    const { id } = await open(at(`a3?frame=${encodeURIComponent(at('in', 'localhost'))}`))
    const wrong = []
    await refusedAll(id, ['other.example.com:443', 'localhost:9444', '127.0.0.2:9444', '[::1]:9444'], wrong)
    await refusedAll(id, ['', '127.0.0.1', '127.0.0.1:', '127.0.0.1:99999', '127.0.0.1:9444/x', 'ann@127.0.0.1:9444', '127.0.0.1:9444@other.example.com', ' 127.0.0.1:9444', '127.0.0.1:9444\n', '//127.0.0.1:9444', 'http://127.0.0.1:9444'], wrong)
    const own = (await pages()).find((p) => p.url.startsWith('swyr://shell'))
    await refusedAll(own.id, ['127.0.0.1:9444'], wrong)
    assert.deepEqual(wrong, [])
  })

  /** a tab on another site, with an answer kept for kept.bank.example in the session */
  const evil = async (name, busy) => (await open(secureAt('evil.example', name + (busy ? `?frame=${encodeURIComponent(secureAt('evil.example', 'held'))}` : '')), busy)).id
  const keep = async () => {
    const bank = await open(secureAt('kept.bank.example', 'bank'))
    const r = await certificate(bank.id, `kept.bank.example:${SP}`, { answer: 0 })
    assert.equal(r.sent, 'sha256/person1')
    await t.dispatch('tab.close', { id: bank.tab })
  }
  /** the page sends the tab to `to`, which shows no page; `over` waits until that is done. Then the bank's servers ask */
  const afterwards = async (label, to, over) => {
    const wrong = []
    for (const busy of [false, true]) {
      const id = await evil(label, busy)
      const n = asked.length
      await run(id, `location.href = ${JSON.stringify(to)}; 1`)
      await over(id, n)
      const p = (await pages()).find((x) => x.id === id)
      assert.ok(p.url.startsWith(secureAt('evil.example', label)), 'the other site is still shown: ' + p.url)
      const { host } = new URL(to)
      await refusedAll(id, [`kept.bank.example:${SP}`, `login.bank.example:${SP}`, ...(host.endsWith(`.bank.example:${SP}`) ? [host] : [])], wrong, busy ? 'while it loads a frame, ' : '')
      letGo()
    }
    assert.deepEqual(wrong, [])
  }
  const came = async (host, p, n) => {
    await until(() => asked.slice(n).includes(`${host}:${SP}/${p}`), 'the request')
    await sleep(700)
  }

  await part('A4', 'after an answer without a page, the page still shown gets no certificate in the name of the other site', async () => {
    await keep()
    await afterwards('a4', secureAt('kept.bank.example', 'none'), (_id, n) => came('kept.bank.example', 'none', n))
    await afterwards('a4b', secureAt('static.bank.example', 'none'), (_id, n) => came('static.bank.example', 'none', n))
  })

  await part('A5', 'after a download, the page still shown gets no certificate in the name of the other site', async () => {
    await keep()
    await afterwards('a5', secureAt('kept.bank.example', 'file'), (_id, n) => came('kept.bank.example', 'file', n))
    await afterwards('a5b', secureAt('static.bank.example', 'file'), (_id, n) => came('static.bank.example', 'file', n))
  })

  await part('A6', 'after a load that was stopped or failed and a link to another app, the tab gets no certificate either', async () => {
    await keep()
    await afterwards('a6', secureAt('kept.bank.example', 'held'), async (id, n) => {
      await came('kept.bank.example', 'held', n)
      await run(id, 'window.stop(); 1')
      await sleep(500)
    })
    await afterwards('a6b', 'mailto:ann@bank.example', () => sleep(700))
    // a load that fails puts lathe's error page in the tab
    const wrong = []
    for (const busy of [false, true]) {
      const id = await evil('a6c', busy)
      const n = asked.length
      await run(id, `location.href = ${JSON.stringify(secureAt('kept.bank.example', 'cut'))}; 1`)
      await until(() => asked.slice(n).includes(`kept.bank.example:${SP}/cut`), 'the request')
      await until(async () => (await pages()).find((p) => p.id === id && p.url.startsWith('swyr://error') && !p.loading), 'the error page')
      await refusedAll(id, [`kept.bank.example:${SP}`, `login.bank.example:${SP}`], wrong, busy ? 'after a page that loads a frame, ' : '')
      letGo()
    }
    assert.deepEqual(wrong, [])
  })

  await part('A7', 'a request of a tab in the background waits for the tab, and gets none when its navigation is over', async () => {
    const { id, tab } = await open(secureAt('evil.example', 'a7'))
    const front = await open(at('front'))
    const go = async (js) => {
      await run(id, js)
      await until(() => held.length, 'the request of the page to come')
      const before = (await log()).length
      const n = await ask(id, `slow.bank.example:${SP}`, { answer: 0 })
      await sleep(500)
      assert.deepEqual([(await slotOf(n)).done, (await log()).length], [false, before], 'it waits')
      return { n, before }
    }
    // the navigation ends while the request waits
    const gone = await go(`location.href = ${JSON.stringify(secureAt('slow.bank.example', 'held'))}; 1`)
    await run(id, 'window.stop(); 1')
    letGo()
    await sleep(500)
    await t.dispatch('tab.activate', { id: tab })
    await until(async () => (await slotOf(gone.n)).done, 'an answer')
    const over = (await log()).slice(gone.before)
    assert.deepEqual([(await slotOf(gone.n)).sent, over.length, over[0].how, over[0].sheet ?? null], [null, 1, 'refused', null], JSON.stringify(over))
    // it is still under way: the sheet comes with the tab
    await t.dispatch('tab.activate', { id: front.tab })
    const still = await go(`location.href = ${JSON.stringify(secureAt('slow.bank.example', 'held'))}; 1`)
    await t.dispatch('tab.activate', { id: tab })
    await until(async () => (await slotOf(still.n)).done, 'an answer')
    const then = (await log()).slice(still.before)
    assert.deepEqual([(await slotOf(still.n)).sent, then.length, then[0].how], ['sha256/person1', 1, 'asked'], JSON.stringify(then))
    assert.match(then[0].sheet.detail, /while a page from it is loading in the tab\. The tab still shows evil\.example:/)
    letGo()
  })

  await part('A8', 'a navigation that another one took the place of counts no more', async () => {
    await keep()
    const wrong = []
    for (const [busy, newer] of [[false, 'newer.bank.example'], [true, 'newest.bank.example']]) {
      const id = await evil('a8', busy)
      for (const host of ['kept.bank.example', newer]) {
        const n = asked.length
        await run(id, `location.href = ${JSON.stringify(secureAt(host, 'held'))}; 1`)
        await came(host, 'held', n)
      }
      await refusedAll(id, [`kept.bank.example:${SP}`, `login.bank.example:${SP}`], wrong, busy ? 'while it loads a frame, ' : '')
      const r = await certificate(id, `${newer}:${SP}`, { answer: 0 })
      assert.deepEqual([r.sent, r.how], ['sha256/person1', 'asked'])
      assert.equal(r.detail, `${newer}:${SP} asks for a certificate to identify you while a page from it is loading in the tab. The tab still shows evil.example:${SP}. Cancel sends none.`)
      letGo()
    }
    assert.deepEqual(wrong, [])
  })
  const inPage = (id, js) => ev(({ webContents }, [i, code]) => webContents.fromId(i).executeJavaScript(code, true), [id, js])
  /** the error page about an address, once it is drawn */
  const errorPage = async (about) => {
    const p = await until(async () => (await pages()).find((x) => x.url.startsWith('swyr://error') && new URL(x.url).searchParams.get('url') === about && !x.loading), 'the error page about ' + about)
    await until(() => inPage(p.id, `document.querySelectorAll('button').length > 1`), 'its buttons')
    return p.id
  }
  /** what the page shows and says, in its text, title and attributes */
  const shows = (id) => inPage(id, `document.title + ' ' + document.body.innerText + ' ' + document.body.innerHTML`)
  const press = (id, label) => inPage(id, `[...document.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)}).click(); 1`)
  const SECRET = /ann192|word192/

  await part('B1', 'the error page of a site that is down shows no user name or password, and Retry signs in with them', async () => {
    const about = `http://ann192:word192@127.0.0.1:${SITE}/a@b?to=c@d`
    await t.dispatch('tab.new', { url: about })
    const id = await errorPage(about)
    const text = await shows(id)
    assert.ok(!SECRET.test(text), 'it shows them: ' + text)
    assert.ok(text.includes(`http://127.0.0.1:${SITE}/a@b?to=c@d`), 'the rest of the address is there: ' + text)
    await new Promise((r, no) => site.once('error', no).listen(SITE, '127.0.0.1', r))
    await press(id, 'Retry')
    await until(async () => (await pages()).find((p) => p.id === id && p.title === 'signed in'), 'the page after Retry')
    assert.equal(signIns.at(-1), 'Basic ' + Buffer.from('ann192:word192').toString('base64'))
  })

  await part('B2', 'the page of a certificate error shows no user name or password, with Advanced open too', async () => {
    const about = `https://ann192:word192@certbad.example.com:${secure.address().port}/x`
    await t.dispatch('tab.new', { url: about })
    const id = await errorPage(about)
    await press(id, 'Advanced')
    await until(() => inPage(id, `Boolean(document.querySelector('[data-testid="cert-proceed"], [data-testid="cert-no-proceed"]'))`), 'what Advanced says')
    const text = await shows(id)
    assert.ok(!SECRET.test(text), 'it shows them: ' + text)
    assert.ok(text.includes(`https://certbad.example.com:${secure.address().port}/x`), text)
  })

  await part('B3', 'the error page about an address that does not parse shows no user name or password', async () => {
    const about = 'http://ann192:word192@[x/y'
    assert.ok(!URL.canParse(about))
    await t.dispatch('tab.new', { url: `swyr://error?${new URLSearchParams({ code: '-105', name: 'ERR_NAME_NOT_RESOLVED', url: about })}` })
    const text = await shows(await errorPage(about))
    assert.ok(!SECRET.test(text), 'it shows them: ' + text)
    assert.ok(text.includes('http://[x/y'), text)
  })
} finally {
  await t.close()
  letGo()
  for (const s of [server, sites, site, secure]) {
    s.closeAllConnections()
    s.close()
  }
}
console.log(failed.length ? `safe192: failed ${failed.join(', ')}` : 'safe192: passed')
process.exitCode = failed.length ? 1 : 0
