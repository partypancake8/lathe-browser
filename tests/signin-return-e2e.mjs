// A sign-in that goes to another site and back: the app's site answers a form POST with a redirect to the sign-in
// site and a state cookie (Secure, HttpOnly, session-only, no SameSite), and checks the cookie when the tab returns.
// Hidden launch, local https servers under two names of different sites, a temporary profile, no real sites. Every way
// back is tried in a normal tab, a pinned tab and a pop-up, with the ad blocker on and off. Then the start address is
// handed over by another app (the app's own open-url and second-instance handlers, and as swyr starts): it is asked for
// exactly once, unchanged, in one tab of a regular window whose session every step uses, and the cookie comes back.
// SIGNIN_RETURN_ONLY=<text> runs only the cases whose name holds it; the run fails at the end when a case failed.
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('signin-return', 12)
const only = process.env.SIGNIN_RETURN_ONLY || ''
const APP = 'login.example.com'
const IDP = 'idp.example.org'
const dir = tmpDir('swyr-signin-return-')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', `/CN=${APP}`, '-addext', `subjectAltName=DNS:${APP},DNS:${IDP}`], { stdio: 'ignore' })
const pem = fs.readFileSync(path.join(dir, 'c.pem'), 'utf8')

let SP = 0
const U = (host, p) => `https://${host}:${SP}${p}`
/** by case: how often each step was asked for, and what the return leg brought */
const runs = new Map()
const run = (c) => runs.get(c) ?? runs.set(c, { starts: 0, returns: [] }).get(c)
const big = 'style="position:fixed;inset:0;width:100%;height:100%;font-size:30px"'
const page = (title, body = '') => `<!doctype html><title>${title}</title><body>${body}`
const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: pem }, async (req, res) => {
  const u = new URL(req.url, 'https://x')
  const host = (req.headers.host ?? '').split(':')[0]
  let body = ''
  for await (const d of req) body += d
  const q = new URLSearchParams([...u.searchParams, ...new URLSearchParams(body)])
  const c = q.get('case') ?? ''
  const way = q.get('way') ?? ''
  const send = (status, headers, text = '') => {
    // both sites ask for the opt-in client hints, as large sign-in sites do
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'accept-ch': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version', ...headers })
    res.end(text)
  }
  const cb = `${U(APP, '/callback')}?${new URLSearchParams({ case: c, way, code: 'abc', state: q.get('state') ?? '' })}`
  if (host === APP && u.pathname === '/opener') {
    const start = `/login?case=${c}&way=${way}`
    return send(200, {}, page('opener', way.includes('blank') ? `<a href="${start}" target="_blank" rel="opener" ${big}>go</a>` : `<button ${big} onclick="window.p = open('${start}', 'signin', 'width=500,height=600')">go</button>`))
  }
  if (host === APP && u.pathname === '/login' && req.method === 'GET')
    return send(200, {}, page('login ' + c, `<form method="POST"><input type="hidden" name="case" value="${c}"><input type="hidden" name="way" value="${way}"><button ${big}>go</button></form>`))
  if (host === APP && u.pathname === '/login') {
    const state = crypto.randomBytes(12).toString('hex')
    run(c).starts++
    return send(302, {
      location: `${U(IDP, '/authorize')}?${new URLSearchParams({ case: c, way, state })}`,
      'set-cookie': ['visits=1; Path=/; Domain=example.com; Max-Age=3600; Secure; SameSite=Lax', `signin-state-${crypto.randomBytes(8).toString('hex')}=${state}; Path=/; HttpOnly; Secure`]
    })
  }
  // the address another app hands over: it sets the cookie, always of one name, and goes on at once. A second request
  // for it would replace the cookie of the first
  if (host === APP && u.pathname === '/start') {
    const state = crypto.randomBytes(12).toString('hex')
    run(c).starts++
    run(c).asked = req.url
    run(c).old = /signin-state-one=/.test(req.headers.cookie ?? '')
    return send(302, { location: `${U(IDP, '/authorize')}?${new URLSearchParams({ case: c, way, state })}`, 'set-cookie': [`signin-state-one=${state}; Path=/; HttpOnly; Secure`] })
  }
  if (host === APP && u.pathname === '/callback') {
    const cookies = (req.headers.cookie ?? '').split(/;\s*/)
    const own = cookies.find((x) => x.startsWith('signin-state-') && x.split('=')[1] === q.get('state'))
    run(c).returns.push({ method: req.method, ok: Boolean(own), cookies: cookies.filter((x) => x.startsWith('signin-state-')).length, state: Boolean(q.get('state')) })
    if (!own) return send(400, {}, page('bad state cookie ' + c))
    // good for one use, as on real sites
    return send(302, { location: `/home?case=${c}`, 'set-cookie': `${own.split('=')[0]}=; Path=/; Max-Age=0; HttpOnly; Secure` })
  }
  if (host === IDP && u.pathname === '/authorize') {
    // a site takes a moment to answer
    if (run(c).asked) await sleep(600)
    if (way.includes('302')) return send(302, { location: cb })
    if (way.includes('post')) return send(200, {}, page('back', `<form method="POST" action="${U(APP, '/callback')}">${['case', 'way', 'state'].map((n) => `<input type="hidden" name="${n}" value="${q.get(n) ?? ''}">`).join('')}</form><script>document.forms[0].submit()</script>`))
    if (way.includes('meta')) return send(200, {}, page('back', `<meta http-equiv="refresh" content="0;url=${cb.replaceAll('&', '&amp;')}">`))
    if (way.includes('script')) return send(200, {}, page('back', `<script>location.href = ${JSON.stringify(cb)}</script>`))
    if (way.includes('consent')) return send(200, {}, page('consent ' + c, `<form method="POST" action="/approve"><input type="hidden" name="case" value="${c}"><input type="hidden" name="way" value="${way}"><input type="hidden" name="state" value="${q.get('state')}"><button ${big}>go</button></form>`))
    return send(200, {}, page('consent ' + c, `<a href="${cb.replaceAll('&', '&amp;')}" ${big}>go</a>`))
  }
  if (host === IDP && u.pathname === '/approve') return send(302, { location: cb })
  send(200, {}, page((u.pathname === '/home' ? 'home ' : 'page ') + c))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
SP = server.address().port
process.env.SWYR_TEST_HOST_RULES = `MAP ${APP} 127.0.0.1,MAP ${IDP} 127.0.0.1`
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64')
// a list with a policy rule for both sites, so that their documents pass the blocker's response header step too
fs.writeFileSync(path.join(dir, 'filters.txt'), `||example.com^$csp=worker-src 'none'\n||example.org^$csp=worker-src 'none'\n||ads.example.net^\n`)
process.env.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')

process.env.SWYR_TEST_COOKIE_KEY = crypto.randomBytes(32).toString('hex')

let t = await launch({ log: process.env.SIGNIN_RETURN_LOG === '1' })
const titles = () => t.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => w.getTitle()))
/** a click on the page in the window whose tab in front shows one of the sites */
const click = () => t.app.evaluate(() => {
  const s = globalThis.__swyr.getState()
  const w = s.windows.find((x) => s.items.some((i) => i.id === x.activeItemId && /example\./.test(i.url))) ?? s.windows[0]
  return globalThis.__swyr.sendInputIn(w.id, 'page', [{ type: 'mouseDown', x: 200, y: 200, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 200, y: 200, button: 'left', clickCount: 1 }])
})
async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(120)
  }
  throw new Error(`timeout: ${label}; pages ${JSON.stringify(await titles())}`)
}
/** a click on the page in front, sent again while it has not been taken (one sent before the page is drawn is lost) */
async function press(title, taken, label) {
  await until(async () => (await titles()).includes(title), label + ' shown')
  for (let i = 0; i < 8; i++) {
    await click()
    for (let j = 0; j < 8; j++) {
      if (await taken()) return
      await sleep(120)
    }
  }
  throw new Error('the click was not taken: ' + label)
}

const failed = []
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  let n = 0
  for (const blocker of [true, false]) {
    await t.dispatch('adblock.toggle', { enabled: blocker })
    for (const where of ['normal', 'pinned', 'popup', 'popup-blank']) {
      for (const way of ['302', 'link', 'consent', 'meta', 'script', 'post']) {
        const name = `${way} back, ${where}, blocker ${blocker ? 'on' : 'off'}`
        if (only && !name.includes(only)) continue
        const c = `c${++n}`
        try {
          const popup = where.startsWith('popup')
          const q = `?case=${c}&way=${way}${where === 'popup-blank' ? '-blank' : ''}`
          const id = await t.dispatch('tab.new', { url: U(APP, (popup ? '/opener' : '/login') + q) })
          if (where === 'pinned') await t.dispatch('tab.pin', { itemId: id })
          if (popup) await press('opener', async () => (await titles()).includes('login ' + c), 'opener')
          await press('login ' + c, async () => run(c).starts > 0, 'login')
          if (way === 'link' || way === 'consent') await press('consent ' + c, async () => run(c).returns.length > 0, 'consent')
          await until(async () => run(c).returns.length > 0, 'the return')
          await sleep(400)
          const r = run(c)
          const good = r.starts === 1 && r.returns.length === 1 && r.returns[0].ok && (await titles()).includes('home ' + c)
          console.log(good ? 'ok  ' : 'FAIL', name, JSON.stringify(r))
          if (!good) failed.push(name)
        } catch (err) {
          console.log('FAIL', name, err.message, JSON.stringify(run(c)))
          failed.push(name)
        }
        for (const item of (await t.state()).items.filter((i) => i.url?.includes('example.'))) await t.dispatch('tab.close', { id: item.id, force: true }).catch(() => undefined)
      }
    }
  }

  // ----- the start address comes from another app
  const outside = (c, way) => `/start?case=${c}&way=${way}&next=%2Fadmin%3Fa%3D1%2520b&plus=a+b&utm_source=app&empty=&enc=%7E%c3%a9`
  /** the page of a case: its tab, window, session, and how many tabs and pages show either site */
  const places = () =>
    t.app.evaluate(({ webContents }, hosts) => {
      const s = globalThis.__swyr.getState()
      const on = (url) => hosts.some((h) => String(url).includes(h))
      return {
        tabs: s.items.filter((i) => on(i.url)).map((i) => i.profileId),
        pages: webContents.getAllWebContents().filter((w) => !w.isDestroyed() && on(w.getURL())).map((w) => ({ id: w.id, persistent: w.session.isPersistent(), path: w.session.getStoragePath() })),
        windows: s.windows.length
      }
    }, [APP, IDP])
  const closeAll = async () => {
    for (const item of (await t.state()).items.filter((i) => i.url?.includes('example.'))) await t.dispatch('tab.close', { id: item.id, force: true }).catch(() => undefined)
  }
  async function handedOver(entry, way, open, windows) {
    const name = `${way} back, ${entry}`
    if (only && !name.includes(only)) return
    const c = `c${++n}`
    try {
      await open(outside(c, way))
      await until(async () => run(c).starts > 0, 'the start address', 20000)
      let there = null
      if (way === 'link' || way === 'consent') {
        await until(async () => (await titles()).includes('consent ' + c), 'consent shown')
        there = await places()
        await sleep(1500)
        await press('consent ' + c, async () => run(c).returns.length > 0, 'consent')
      }
      await until(async () => run(c).returns.length > 0, 'the return')
      await sleep(1500)
      const r = run(c)
      const p = await places()
      const same = !there || (there.pages.length === 1 && p.pages.length === 1 && there.pages[0].id === p.pages[0].id && there.pages[0].path === p.pages[0].path)
      const asGiven = r.asked === outside(c, way)
      const good = r.starts === 1 && asGiven && r.returns.length === 1 && r.returns[0].ok && p.tabs.length === 1 && p.pages.length === 1 && p.pages[0].persistent && same && (!windows || p.windows === windows) && (await titles()).includes('home ' + c)
      console.log(good ? 'ok  ' : 'FAIL', name, JSON.stringify({ ...r, asked: asGiven ? 'as given' : r.asked, tabs: p.tabs.length, pages: p.pages.length, regular: p.pages[0]?.persistent, windows: p.windows, same }))
      if (!good) failed.push(name)
    } catch (err) {
      console.log('FAIL', name, err.message, JSON.stringify(run(c)))
      failed.push(name)
    }
    await closeAll()
  }
  const openUrl = (p) => t.app.evaluate(({ app }, url) => void app.emit('open-url', { preventDefault: () => undefined }, url), U(APP, p))
  const secondStart = (p) => t.app.evaluate(({ app }, url) => void app.emit('second-instance', {}, ['swyr', url], '/'), U(APP, p))
  await t.dispatch('adblock.toggle', { enabled: true })
  for (const way of ['302', 'link', 'consent', 'meta', 'script', 'post']) await handedOver('handed over by another app', way, openUrl)
  await handedOver('handed over by a second start', 'consent', secondStart)
  await handedOver('handed over with a page made ahead waiting', 'consent', async (p) => {
    await until(() => t.app.evaluate(() => Boolean(globalThis.__swyr.sparePage())), 'a page made ahead')
    await openUrl(p)
  })
  await t.dispatch('window.new', {})
  await handedOver('handed over with two windows', 'consent', openUrl)
  await t.dispatch('window.newIncognito', {})
  await t.waitFor((s) => s.windows.some((w) => w.incognito), 'private window')
  for (const way of ['302', 'post']) await handedOver('handed over with a private window in front', way, openUrl)
  if (!only || 'consent back, handed over with only a private window open'.includes(only)) {
    for (const w of (await t.state()).windows.filter((x) => !x.incognito)) await t.app.evaluate((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close', {}), w.id)
    await t.waitFor((s) => s.windows.every((w) => w.incognito), 'only the private window')
    await handedOver('handed over with only a private window open', 'consent', openUrl)
  }

  // ----- the address comes as swyr starts, on a profile that keeps the state cookie of a sign-in given up half way:
  // before the app is ready, on the command line, and while the session-only cookies of the last run are being read
  // (the windows of the last run are not back yet). As many windows are open again as were open at the quit
  const userData = tmpDir('swyr-signin-return-profile-')
  const EARLY = {
    'as swyr starts': (url) => `app.once('will-finish-launching', () => setImmediate(() => app.emit('open-url', { preventDefault() {} }, ${url})))`,
    'on the command line': (url) => `process.argv.push(${url})`,
    'before the last windows are back': (url) => `const fs = require('node:fs')
const read = fs.promises.readFile
let sent = false
fs.promises.readFile = async function (file, ...rest) {
  if (!sent && String(file).endsWith('swyr-session-cookies.bin')) {
    sent = true
    app.emit('open-url', { preventDefault() {} }, ${url})
    await new Promise((r) => setTimeout(r, 300))
  }
  return read.call(this, file, ...rest)
}`
  }
  let made = false
  for (const [entry, code] of Object.entries(EARLY)) {
    for (const way of ['302', 'post', 'consent']) {
      const name = `handed over ${entry}`
      if (only && !`${way} back, ${name}`.includes(only)) continue
      if (!made) {
        await t.close()
        t = await launch({ userData })
        made = true
      }
      await t.waitFor((s) => s.windows?.length, 'window')
      const left = `left${n}`
      await t.dispatch('tab.new', { url: U(APP, `/start?case=${left}&way=link`) })
      await until(async () => (await titles()).includes(`consent ${left}`), 'the sign-in left behind')
      await sleep(1200)
      await closeAll()
      const open = (await t.state()).windows.length
      await t.close({ keepProfile: true })
      const early = path.join(dir, `early-${n}.cjs`)
      fs.writeFileSync(early, `const { app } = require('electron')\n${code(JSON.stringify(U(APP, outside(`c${n + 1}`, way))))}\n`)
      t = await launch({ userData, require: [early], log: process.env.SIGNIN_RETURN_LOG === '1' })
      await handedOver(name, way, async () => undefined, open)
    }
  }
} finally {
  await t.close()
  server.close()
}
if (failed.length) {
  console.log(`\nsignin-return: ${failed.length} failed:\n  ` + failed.join('\n  '))
  process.exit(1)
}
console.log('signin-return: passed')
