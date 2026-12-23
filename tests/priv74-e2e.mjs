// What Clear Browsing Data left behind (BUGS.md rows 1614 and 1617), in hidden launches with temporary
// profiles and local pages only.
//   K1  the cookies and cached icons of swyr's own session go with the cookies and cache choices, for a time range too
//   I1  an imported archive entry without a time is not taken for one just closed; all time takes it
// PRIV74_ONLY=K1[,I1] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('priv74', 10)
const only = (process.env.PRIV74_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  console.log('priv74:', name)
  try {
    await fn()
    console.log('priv74: PASS', name)
  } catch (err) {
    console.log('priv74: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(name)
  }
}

// a 1 x 1 PNG with bytes after its end, so that the cached icon has a size that shows
const ICON = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), Buffer.alloc(200_000)])
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/icon')) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', 'set-cookie': 'icon_seen=1; Path=/; Max-Age=86400; SameSite=None; Secure' })
    return res.end(ICON)
  }
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><link rel="icon" href="/icon.png"><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const ev = (t, fn, arg) => t.app.evaluate(fn, arg)
const firstWindow = (t) => t.waitFor((s) => s.windows?.length >= 1, 'window')
async function until(fn, pred, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
}
const NONE = { history: false, cookies: false, cache: false, downloads: false }
const clear = (t, range, what) => t.dispatch('browsingData.clear', { range, ...NONE, ...what })

// ===================================================================================== K1
await part('K1 the cookies and cached icons of swyr\'s own session go with the cookies and cache choices', async () => {
  const t = await launch({ userData: tmpDir('swyr-priv74-k1-') })
  try {
    await firstWindow(t)
    const cookies = () => ev(t, async ({ session }) => (await session.defaultSession.cookies.get({})).map((c) => c.name))
    const cached = () => ev(t, ({ session }) => session.defaultSession.getCacheSize())
    for (const range of ['hour', 'all']) {
      // the sidebar shows the tab's icon, so swyr's own session loads it (a new address each time)
      await t.dispatch('tab.new', { url: A('/page' + range) })
      await t.waitFor((s) => s.items.some((i) => i.title === 'page' + range && i.favicon), 'the page and its icon')
      await ev(t, async ({ session }, u) => void (await (await session.defaultSession.fetch(u)).arrayBuffer()), A('/icon-' + range))
      await until(cached, (n) => n > 150_000, 'the icon in the cache')
      await until(cookies, (c) => c.includes('icon_seen'), 'the icon server\'s cookie')
      // a private window's Clear leaves them
      const priv = await t.dispatch('window.newIncognito')
      await t.waitFor((s) => s.windows.length === 2, 'the private window')
      await ev(t, (_e, id) => globalThis.__swyr.dispatchIn(id, 'browsingData.clear', { range: 'all' }), priv)
      assert.ok((await cookies()).includes('icon_seen') && (await cached()) > 150_000, 'a private window cleared them')
      await ev(t, (_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), priv)
      await t.waitFor((s) => s.windows.length === 1, 'the private window closed')
      await clear(t, range, { cookies: true })
      assert.deepEqual(await cookies(), [], range + ': the cookies choice left a cookie')
      assert.ok((await cached()) > 150_000, range + ': the cookies choice took the cache')
      await clear(t, range, { cache: true })
      assert.ok((await cached()) < 100_000, range + ': the cache choice left the icon')
    }
  } finally {
    await t.close()
  }
})

// ===================================================================================== I1
await part('I1 an imported archive entry without a time is not taken for one just closed', async () => {
  const file = path.join(tmpDir('swyr-priv74-i1-'), 'export.json')
  const now = Date.now()
  const [profileId, spaceId] = ['profile_0123456789ab', 'space_0123456789ab']
  const entry = (n, over) => {
    const id = 'tab_00000000000' + n
    const item = { id, kind: 'tab', profileId, spaceId, parentId: null, section: 'today', order: 0, url: A('/' + id), title: id, createdAt: now, lastActiveAt: now }
    return { id: 'arch_00000000000' + n, item, reason: 'closed', ...over }
  }
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 1,
      profiles: [{ id: profileId, name: 'Personal', createdAt: now }],
      spaces: [{ id: spaceId, name: 'Personal', icon: 'home', profileId, order: 0, theme: { colors: ['#222222'] } }],
      items: [],
      archive: [entry(1, {}), entry(2, { archivedAt: 'yesterday' }), entry(3, { archivedAt: now - 60_000 })],
      settings: {}
    })
  )
  const t = await launch({ userData: tmpDir('swyr-priv74-i1-') })
  try {
    await firstWindow(t)
    const ids = async () => (await t.state()).archive.map((a) => a.id.slice(-1)).sort()
    const r = await t.dispatch('data.import', { path: file })
    assert.equal(r.error, undefined, JSON.stringify(r))
    assert.deepEqual(await ids(), ['1', '2', '3'], 'the import')
    await clear(t, 'hour', { history: true })
    assert.deepEqual(await ids(), ['1', '2'], 'the last hour')
    await clear(t, 'all', { history: true })
    assert.deepEqual(await ids(), [], 'all time')
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log(`priv74: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('priv74 e2e passed')
process.exit(0)
