// What Clear Browsing Data left behind (BUGS.md row 1614), in hidden launches with temporary
// profiles and local pages only.
//   K1  the cookies and cached icons of swyr's own session go with the cookies and cache choices, for a time range too
// PRIV74_ONLY=K1[,A1] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import http from 'node:http'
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

server.close()
if (failures.length) {
  console.log(`priv74: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('priv74 e2e passed')
process.exit(0)
