// Helper processes, the custom Secure DNS server and the network sign-in tab, headless against local servers.
// PR1: every helper process is held by an open window's page, a loaded tab or an extension page, or is one of the
//      engine's services; opening and closing tabs, windows, private windows, the command bar and find 20 times each
//      leaves as many pages and helper processes as before (BUGS row 540).
// PR2: a custom DNS-over-HTTPS address that is refused says why next to the field, and the saved one stays (row 541).
// PR3: the sign-in tab's http exemption ends when https works for the host there, when the tab goes to another site,
//      and when the check finds the network open (row 542).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'
import { launch, sleep, tmpDir } from './harness.mjs'

const step = (s) => console.log('--', s)
const dir = tmpDir('swyr-procs-')
function makeCert(name, names) {
  const key = path.join(dir, `${name}.key`)
  const crt = path.join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', `/CN=${names[0]}`, '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' })
  const pem = fs.readFileSync(crt, 'utf8')
  return { key: fs.readFileSync(key, 'utf8'), cert: pem, fingerprint: 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(pem).raw).digest('base64') }
}
// one portal host per step, so no connection or TLS session of an earlier step is reused
const PORTALS = ['portal1.example.com', 'portal2.example.com', 'portal3.example.com']
const good = makeCert('good', [...PORTALS, 'other.example.com'])
const bad = makeCert('bad', PORTALS)

/** the portal host's https: broken (a certificate nobody trusts) until a test step makes it work */
let portalHttps = false
let portal = PORTALS[0]
let probeOpen = false
const seen = []
const hostOnly = (h) => String(h ?? '').replace(/:\d+$/, '')
const page = (title) => `<!doctype html><title>${title}</title><p>${title}</p>`
const plain = http.createServer((req, res) => {
  const host = hostOnly(req.headers.host)
  seen.push(['http', host, req.url])
  if (req.url === '/probe') {
    if (probeOpen) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<html><body>Success</body></html>')
    }
    res.writeHead(302, { location: `http://${portal}:${HP}/login` })
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/html', connection: 'close' })
  res.end(page(`plain ${host} ${req.url}`))
})
const secure = https.createServer(
  {
    key: good.key,
    cert: good.cert,
    SNICallback: (name, cb) => cb(null, tls.createSecureContext(PORTALS.includes(name) && (name !== portal || !portalHttps) ? { key: bad.key, cert: bad.cert } : { key: good.key, cert: good.cert }))
  },
  (req, res) => {
    const host = hostOnly(req.headers.host)
    seen.push(['https', host, req.url])
    // no connection is kept: the portal's https may stop working again between steps
    res.writeHead(200, { 'content-type': 'text/html', connection: 'close' })
    res.end(page(`secure ${host} ${req.url}`))
  }
)
await new Promise((r) => plain.listen(0, '127.0.0.1', r))
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const HP = plain.address().port
const SP = secure.address().port

process.env.SWYR_TEST_HOST_RULES = ['*.example.com'].map((h) => `MAP ${h} 127.0.0.1`).join(',')
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${HP}:${SP}`
process.env.SWYR_TEST_TRUST_CERT = good.fingerprint

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inventory = () => ev(() => globalThis.__swyr.processInventory?.() ?? null)
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const urls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL(), title: w.getTitle() })))
async function waitPage(pred, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const hit = (await urls()).find(pred)
    if (hit) return hit
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify((await urls()).map((u) => u.url))}`)
}

/**
 * pages and helper processes, the engine's services (GPU, network, audio...) left out; and the helpers nothing holds.
 * The one blank page kept ready for the next new tab, and its process, are left out too; a second one would count.
 */
function count(inv) {
  const spare = inv.contents.find((c) => !c.destroyed && c.owner === 'spare page' && c.kind === 'blank')
  const live = inv.contents.filter((c) => !c.destroyed && c !== spare)
  const held = new Set(live.filter((c) => c.pid > 0 && (c.kind === 'extension' || (c.window !== null && !c.owner.includes(' closed') && !c.owner.endsWith('no-item')))).map((c) => c.pid))
  const helpers = inv.processes.filter((p) => p.type !== 'Browser' && p.type !== 'GPU' && p.type !== 'Utility' && (!spare || p.pid !== spare.pid || live.some((c) => c.pid === p.pid)))
  return {
    pages: live.length,
    helpers: helpers.length,
    unheld: helpers.filter((p) => !held.has(p.pid)).map((p) => ({ ...p, pages: live.filter((c) => c.pid === p.pid).map((c) => `${c.type} ${c.kind} ${c.owner}`) })),
    orphans: live.filter((c) => c.owner === 'none' && c.pid > 0 && c.kind !== 'extension').map((c) => `${c.type} ${c.kind} ${c.page}`)
  }
}
async function settledCount(baseline, label) {
  let c
  for (let i = 0; i < 60; i++) {
    c = count(await inventory())
    if (c.pages <= baseline.pages && c.helpers <= baseline.helpers && !c.unheld.length) return c
    await sleep(250)
  }
  throw new Error(`${label}: pages ${baseline.pages} -> ${c.pages}, helpers ${baseline.helpers} -> ${c.helpers}, unheld ${JSON.stringify(c.unheld)}, orphans ${JSON.stringify(c.orphans)}`)
}

try {
  // ================= PR1
  step('PR1 every helper process is held by a page of an open window, a loaded tab or an extension page')
  let s = await t.waitFor((s) => s.windows.length >= 1, 'a window')
  const W = s.windows[0].id
  assert.equal(typeof (await inventory())?.processes, 'object', 'the test hook lists processes and pages')
  await t.waitIdle()
  await sleep(1500)
  const base = count(await inventory())
  assert.deepEqual(base.unheld, [], 'no helper process at launch is held by nothing')
  assert.deepEqual(base.orphans, [], 'no page with a process at launch is owned by nothing')

  const action = {
    async tab(i) {
      const id = await t.dispatch('tab.new', { url: `http://127.0.0.1:${HP}/tab${i}` })
      await t.waitFor((s) => s.items.some((x) => x.id === id && x.title.includes(`/tab${i}`)), `tab ${i} loaded`)
      await t.dispatch('tab.close', { id })
    },
    async window(i) {
      const before = (await t.state()).windows.map((w) => w.id)
      await t.dispatch('window.new')
      const s = await t.waitFor((s) => s.windows.some((w) => !before.includes(w.id)), 'a new window')
      const id = s.windows.find((w) => !before.includes(w.id)).id
      await dispatchIn(id, 'tab.new', { url: `http://127.0.0.1:${HP}/win${i}` })
      await sleep(300)
      await dispatchIn(id, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === id), 'the window closed')
    },
    async private(i) {
      const before = (await t.state()).windows.map((w) => w.id)
      await t.dispatch('window.newIncognito')
      const s = await t.waitFor((s) => s.windows.some((w) => !before.includes(w.id)), 'a private window')
      const id = s.windows.find((w) => !before.includes(w.id)).id
      await dispatchIn(id, 'tab.new', { url: `http://127.0.0.1:${HP}/private${i}` })
      await sleep(300)
      await dispatchIn(id, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === id), 'the private window closed')
    },
    async commandbar(i) {
      await dispatchIn(W, 'commandbar.open', { mode: 'new', query: `river ${i}` })
      await sleep(50)
      await dispatchIn(W, 'commandbar.close')
    },
    async find(i) {
      await dispatchIn(W, 'find.open', { replace: false })
      await dispatchIn(W, 'find.update', { query: `p${i}` })
      await dispatchIn(W, 'find.close')
    }
  }
  for (const [name, run] of Object.entries(action)) {
    for (let i = 0; i < 20; i++) await run(i)
    await t.waitIdle()
    const c = await settledCount(base, `${name} x20`)
    console.log(`ok ${name} x20: pages ${base.pages} -> ${c.pages}, helpers ${base.helpers} -> ${c.helpers}`)
  }

  // ================= PR2
  step('PR2 a refused custom DNS server says why next to the field, and the saved one stays')
  const DOH = `https://127.0.0.1:${SP}/dns-query`
  await t.dispatch('settings.set', { secureDns: 'custom', secureDnsTemplate: DOH })
  const settingsId = await t.dispatch('tab.new', { url: 'swyr://settings' })
  await t.waitFor((s) => s.windows[0].activeItemId === settingsId && s.items.some((i) => i.id === settingsId && i.title), 'settings open')
  const field = 'input[aria-label="Custom DNS server"]'
  const row = `(() => { const i = document.querySelector('${field}'); const r = i && i.closest('[class*="border-b"]'); return r ? r.textContent : null })()`
  for (let i = 0; i < 40 && !(await tabEval(`Boolean(document.querySelector('${field}'))`)); i++) await sleep(100)
  const tryValue = async (value) => {
    await tabEval(`(() => { const i = document.querySelector('${field}'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(value)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); return true })()`)
    await sleep(400)
    return tabEval(row)
  }
  for (const [value, why] of [
    [`https://user:secret@127.0.0.1:${SP}/dns-query`, /user name and password/],
    [`https://127.0.0.1:${SP}/dns-query{?name}`, /only variable allowed is \{\?dns\}/],
    [`https://127.0.0.1:${SP}/dns-query?x=1{?dns}`, /leave out the \? part/],
    [`https://127.0.0.1:${SP}/dns-query#frag`, /# part/],
    [`http://127.0.0.1:${SP}/dns-query`, /https/]
  ]) {
    const text = await tryValue(value)
    assert.match(String(text), why, `the reason shows next to the field for ${value}: ${text}`)
    assert.match(String(text), /saved server is kept/, 'the row says the saved server stays')
    assert.equal((await t.state()).settings.secureDnsTemplate, DOH, `${value} is refused and the saved server stays`)
    assert.deepEqual((await t.dispatch('network.dnsState')).applied, { secureDnsMode: 'secure', secureDnsServers: [DOH] }, 'lookups still go to the saved server')
  }
  // refused by main as well, whatever the page checks
  await t.dispatch('settings.set', { secureDnsTemplate: `https://a:b@127.0.0.1:${SP}/q` })
  await t.dispatch('settings.set', { secureDnsTemplate: `https://127.0.0.1:${SP}/q{?other}` })
  assert.equal((await t.state()).settings.secureDnsTemplate, DOH, 'settings.set refuses them too')
  const ok2 = `https://127.0.0.1:${SP}/dns-query{?dns}`
  const text = await tryValue(ok2)
  await t.waitFor((s) => s.settings.secureDnsTemplate === ok2, 'a good template with {?dns} is saved')
  assert.doesNotMatch(String(text), /kept|refused/, 'no reason shows for a good address')
  await t.dispatch('settings.set', { secureDns: 'automatic' })
  await t.dispatch('tab.close', { id: settingsId })
  console.log('ok refused DNS servers say why and keep the saved one')

  // ================= PR3
  step('PR3 the sign-in tab falls back to http once, and the exemption ends with the sign-in')
  const portalUrl = (p, scheme = 'http') => (scheme === 'http' ? `http://${portal}:${HP}${p}` : `https://${portal}:${SP}${p}`)
  const signIn = async (n) => {
    portal = PORTALS[n]
    portalHttps = false
    probeOpen = false
    assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: `http://127.0.0.1:${HP}/probe` }), 'portal')
    const id = await t.dispatch('network.captiveSignIn')
    await waitPage((p) => p.url === portalUrl('/login') && p.title.startsWith(`plain ${portal}`), 'the portal page over http')
    // exempt now: another http page of the portal host loads over http in that tab
    await t.dispatch('tab.navigate', { itemId: id, url: portalUrl('/again') })
    await waitPage((p) => p.url === portalUrl('/again'), 'the portal host stays on http in the sign-in tab')
    portalHttps = true
    return id
  }
  const go = (id, url) => t.dispatch('tab.navigate', { itemId: id, url })

  // https works for the host in that tab: the exemption ends
  let id = await signIn(0)
  await go(id, portalUrl('/secure', 'https'))
  await waitPage((p) => p.url === portalUrl('/secure', 'https') && p.title.startsWith(`secure ${portal}`), 'the portal over https')
  await go(id, portalUrl('/after-https'))
  await waitPage((p) => p.url === portalUrl('/after-https', 'https'), 'after https worked there, the host is tried over https again')
  await t.dispatch('tab.close', { id })
  console.log('ok https working in the sign-in tab ends the exemption')

  // the tab goes to another site: the exemption ends
  id = await signIn(1)
  await go(id, `http://other.example.com:${HP}/elsewhere`)
  await waitPage((p) => p.url === `https://other.example.com:${SP}/elsewhere`, 'another site, over https')
  await go(id, portalUrl('/back'))
  await waitPage((p) => p.url === portalUrl('/back', 'https'), 'back on the portal host after another site: tried over https')
  await t.dispatch('tab.close', { id })
  console.log('ok another site in the sign-in tab ends the exemption')

  // the check finds the network open: the exemption ends
  id = await signIn(2)
  probeOpen = true
  assert.equal(await t.dispatch('network.captiveCheck', { probeUrl: `http://127.0.0.1:${HP}/probe` }), 'open')
  await go(id, portalUrl('/open'))
  await waitPage((p) => p.url === portalUrl('/open', 'https'), 'network open: the portal host is tried over https')
  await t.dispatch('tab.close', { id })
  console.log('ok the network found open ends the exemption')
  console.log('procs: passed')
} finally {
  await t.close()
  plain.close()
  secure.close()
  plain.closeAllConnections?.()
  secure.closeAllConnections?.()
}
