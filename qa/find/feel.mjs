// How fast everyday navigation feels, timed on the built app: node qa/find/feel.mjs [--app label=dir ...] [--runs N]
// [--launches N] [--rtt ms] [--heavy]. --heavy: a long-used profile (60 pinned tabs, 2000 archived ones, 50,000
// visits). Each dir holds a built app (out/, package.json, node_modules); with more than one, their
// launches take turns, so a busy machine slows them alike. Pages come from an https server on this Mac behind a proxy
// that adds the round trips of a real connection (one for TCP, one for TLS, one per request); every name resolves to
// it, so nothing reaches a live site. The app runs hidden on a temporary profile, driven over the test hook's stdin.
// Writes qa/out/feel-results.json and prints the medians.
import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { guardArgs, repo, sleep, testElectron, tmpDir } from '../../tests/harness.mjs'

const argv = process.argv.slice(2)
const opt = (name, def) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : def)
const apps = argv.flatMap((a, i) => (argv[i - 1] === '--app' ? [a.split('=')] : []))
if (!apps.length) apps.push(['swyr', repo])
const RUNS = Number(opt('--runs', 6))
const LAUNCHES = Number(opt('--launches', 2))
const RTT = Number(opt('--rtt', 40))
const HEAVY = argv.includes('--heavy')
const HELD = 80
const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), 'feel-probe.cjs')

// ----- the fixture: one https server for every site, and the slow line in front of it
const dir = tmpDir('swyr-feel-')
const sites = Array.from({ length: RUNS + 4 }, (_, i) => `feel${i}.example.com`)
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c'), '-days', '2', '-subj', '/CN=feel.example.com', '-addext', `subjectAltName=${sites.map((s) => `DNS:${s}`).join(',')}`], { stdio: 'ignore' })
const cert = fs.readFileSync(path.join(dir, 'c'), 'utf8')
const spki = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k')), cert }, (req, res) => {
  const url = new URL(req.url, 'https://' + req.headers.host)
  if (url.pathname === '/favicon.ico') return res.writeHead(404, { connection: 'close' }).end()
  const to = url.searchParams.get('to')
  // every request on a connection of its own, and nothing kept: each load pays for the line in full
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', connection: 'close' })
  res.end(`<!doctype html><title>${url.host}</title><link rel="icon" href="data:,"><style>a{position:fixed;inset:0;font:20px sans-serif}</style><a href="${to ? to.replace(/[&"<]/g, '') : '#'}">${url.pathname}</a>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const line = net.createServer((a) => {
  const b = net.connect(server.address().port, '127.0.0.1')
  // the first bytes also wait for the round trip that opens a connection
  const openAt = Date.now() + RTT
  const pass = (from, to) => {
    from.on('data', (d) => setTimeout(() => !to.destroyed && to.write(d), Math.max(0, openAt - Date.now()) + RTT / 2))
    from.on('end', () => setTimeout(() => to.end(), RTT / 2 + RTT))
    from.on('error', () => to.destroy())
  }
  pass(a, b)
  pass(b, a)
})
await new Promise((r) => line.listen(0, '127.0.0.1', r))
const at = (i, p = '/', to) => `https://${sites[i]}${p}${to ? '?to=' + to : ''}`

// ----- one launch of one app
async function launchApp(root, profile) {
  const env = { ...process.env, SWYR_TEST: '1', SWYR_TEST_STDIO: '1', SWYR_TEST_VISIBLE_PAGES: '1', SWYR_USER_DATA: profile, SWYR_SKIP_ONBOARDING: '1', SWYR_FEEL_RULES: `MAP *.example.com 127.0.0.1:${line.address().port}, MAP * 127.0.0.1:9`, SWYR_FEEL_SPKI: spki, SWYR_RENDERER_LIMIT: '64' }
  delete env.SWYR_WARM_TABS
  const proc = spawn(testElectron(), [...guardArgs, '-r', probe, path.join(root, 'out/main/index.js')], { env, stdio: ['pipe', 'pipe', process.env.SWYR_DEBUG === '1' ? 'inherit' : 'ignore'] })
  const waiting = new Map()
  let seq = 0
  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const text = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!text.startsWith('SWYR-TEST-REPLY ')) continue
      const m = JSON.parse(text.slice(16))
      waiting.get(m.id)?.(m)
      waiting.delete(m.id)
    }
  })
  const call = (method, ...args) =>
    new Promise((res, rej) => {
      const id = ++seq
      const timer = setTimeout(() => rej(new Error('timeout: ' + method + ' ' + args[0])), 20000)
      waiting.set(id, (m) => {
        clearTimeout(timer)
        if (m.error) rej(new Error(m.error))
        else res(m.value)
      })
      proc.stdin.write(JSON.stringify({ id, method, args }) + '\n')
    })
  for (let i = 0; ; i++) {
    const s = await call('getState').catch(() => null)
    if (s?.windows?.length) break
    if (i > 100) throw new Error('the app did not start')
    await sleep(100)
  }
  await sleep(2500)
  return {
    call,
    feel: (...a) => call('feel', ...a),
    async close() {
      const gone = new Promise((r) => proc.once('exit', r))
      if (proc.exitCode === null) proc.kill('SIGTERM')
      await Promise.race([gone, sleep(8000)])
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    }
  }
}

const results = Object.fromEntries(apps.map(([label]) => [label, {}]))
/** a profile as months of use leave it: made by a first launch, then filled */
async function heavyProfile(root) {
  const profile = tmpDir('swyr-feel-profile-')
  await (await launchApp(root, profile)).close()
  const file = path.join(profile, 'state.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  const space = st.spaces[0]
  const now = Date.now()
  const favicon = 'data:image/png;base64,' + Buffer.alloc(900, 7).toString('base64')
  const item = (i, section) => ({ id: 'feel' + i, spaceId: space.id, profileId: space.profileId, parentId: null, section, kind: 'tab', order: i, customTitle: null, pinnedUrl: section === 'pinned' ? `https://site${i}.example/` : null, url: `https://site${i}.example/some/path/${i}?q=${'x'.repeat(40)}`, title: `Some page title number ${i}`, favicon, createdAt: now - 1e8, lastActiveAt: now - 1e7 })
  st.items.push(...Array.from({ length: 60 }, (_, i) => item(i, 'pinned')))
  st.archive = Array.from({ length: 2000 }, (_, i) => ({ id: 'feela' + i, item: item(1000 + i, 'today'), archivedAt: now - i * 1e5, reason: 'auto' }))
  fs.writeFileSync(file, JSON.stringify(st))
  fs.mkdirSync(path.join(profile, 'history'), { recursive: true })
  fs.writeFileSync(path.join(profile, 'history', space.profileId.replace(/[^a-zA-Z0-9_-]/g, '_') + '.json'), JSON.stringify(Array.from({ length: 49000 }, (_, i) => ({ url: `https://site${i % 900}.example/page/${i}`, title: `Visited page ${i}`, visitedAt: now - (50000 - i) * 60000 }))))
  return profile
}

async function round(label, root) {
  const t = await launchApp(root, HEAVY ? await heavyProfile(root) : tmpDir('swyr-feel-profile-'))
  const put = (metric, ms) => (results[label][metric] ??= []).push(ms)
  try {
    // every site is one the person has been to
    const { id } = await t.feel('open', at(0))
    for (let i = 1; i < sites.length; i++) await t.feel('navigate', at(i))
    const rest = () => sleep(1200)
    const open = []
    for (let i = 0; i < RUNS; i++) {
      await rest()
      put('command bar (Cmd+T)', (await t.feel('bar')).bar)
      await rest()
      let r = await t.feel('open', 'swyr://newtab')
      put('new tab page: request begins', r.start)
      put('new tab page: loaded', r.dom)
      await t.feel('close', r.id)
      await rest()
      r = await t.feel('open', at(i, '/new'))
      put('address in a new tab: request begins', r.start)
      put('address in a new tab: loaded', r.dom)
      open.push(r.id)
      if (open.length > 4) await t.feel('close', open.shift())
      await t.feel('activate', id)
      await rest()
      const other = at(i + 1, '/other')
      const same = at(i, '/same', other)
      await t.feel('navigate', at(i, '/from', same))
      await rest()
      r = await t.feel('click', at(i, '/from', same), same, HELD)
      put('link, same site: loaded', r.dom)
      await rest()
      r = await t.feel('click', same, other, HELD)
      put('link, other site: loaded', r.dom)
      await rest()
      r = await t.feel('go', 'tab.back', same)
      put('back: request begins', r.start)
      put('back: loaded', r.dom)
      await rest()
      r = await t.feel('go', 'tab.forward', other)
      put('forward: loaded', r.dom)
      await rest()
      r = await t.feel('type', `${sites[i + 2]}/typed`, at(i + 2, '/typed'), 250)
      put('typed address: loaded', r.dom)
      const typed = (await t.call('getState')).windows[0].activeItemId
      await rest()
      r = await t.feel('activate', id)
      put('tab switch: page in front', r.switched)
      put('tab switch: sidebar row', r.row)
      await t.feel('close', typed)
    }
  } finally {
    await t.close()
  }
}

for (let n = 0; n < LAUNCHES; n++) for (const [label, root] of n % 2 ? [...apps].reverse() : apps) await round(label, path.resolve(root))
server.closeAllConnections()
server.close()
line.close()

const median = (a) => {
  const s = [...a].sort((x, y) => x - y)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const labels = apps.map(([l]) => l)
fs.mkdirSync(path.join(repo, 'qa/out'), { recursive: true })
fs.writeFileSync(path.join(repo, 'qa/out/feel-results.json'), JSON.stringify({ rtt: RTT, held: HELD, results }, null, 2) + '\n')
console.log(`medians in ms, ${LAUNCHES * RUNS} runs each, ${RTT} ms round trips${HEAVY ? ', a long-used profile' : ''}, links held ${HELD} ms`)
console.log(['step'.padEnd(40), ...labels.map((l) => l.padStart(10))].join(' '))
for (const m of Object.keys(results[labels[0]])) console.log([m.padEnd(40), ...labels.map((l) => median(results[l][m]).toFixed(1).padStart(10))].join(' '))
process.exit(0)
