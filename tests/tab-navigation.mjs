// Pinned tabs and favorites navigate like any tab: a cross-site link, a redirect chain across two sites (the shape of a
// sign-in round trip, with a cookie set halfway) and a cross-site form POST all happen in that same tab and end on the
// final URL, with no overlay and no other window. A link from another app (the app's open-url path) opens a normal tab
// in the main window. One hidden launch; pages come from 127.0.0.1 and localhost (two sites), nothing needs the network.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('tab-navigation', 5)
process.env.SWYR_WARM_TABS ??= '2'

let pA = 0
let pB = 0
const A = (p) => `http://127.0.0.1:${pA}${p}`
const B = (p) => `http://localhost:${pB}${p}`
const seen = { posts: [], cookieAtR3: [] }
const page = (title, body = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${body}`

const handler = (side) => (req, res) => {
  const u = new URL(req.url, 'http://x')
  const html = (body, extra = {}) => {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store', ...extra })
    res.end(body)
  }
  const go = (to, extra = {}) => {
    res.writeHead(302, { location: to, ...extra })
    res.end()
  }
  if (side === 'A' && u.pathname === '/home') {
    return html(
      page(
        'Home ' + (u.searchParams.get('n') ?? ''),
        `<a id="link" href="${B('/landing')}">to the other site</a>
<a id="sso" href="${A('/r1')}">sign in</a>
<form id="form" method="post" action="${B('/post')}"><input name="who" value="sawyer"><input name="n" value="${u.searchParams.get('n') ?? ''}"></form>`
      )
    )
  }
  // the sign-in round trip: A/r1 -> B/r2 (sets a cookie) -> B/r3 (reads it) -> A/done
  if (side === 'A' && u.pathname === '/r1') return go(B('/r2'))
  if (side === 'B' && u.pathname === '/r2') return go(B('/r3'), { 'set-cookie': 'sso=yes; Path=/' })
  if (side === 'B' && u.pathname === '/r3') {
    seen.cookieAtR3.push(req.headers.cookie ?? '')
    return go(A('/done'))
  }
  if (side === 'B' && u.pathname === '/post' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      seen.posts.push({ body, referer: req.headers.referer ?? '' })
      html(page('Posted', `<p id="b">${body.replace(/[<&]/g, '')}</p>`))
    })
    return
  }
  return html(page(decodeURIComponent(u.pathname.slice(1)) || 'root'))
}
const listen = (h) => new Promise((r) => {
  const s = http.createServer(h)
  s.listen(0, '127.0.0.1', () => r(s))
})
const serverA = await listen(handler('A'))
pA = serverA.address().port
const serverB = await listen(handler('B'))
pB = serverB.address().port

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
let failures = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (err) {
    failures++
    console.log('FAIL ' + name + ': ' + String(err?.message ?? err).slice(0, 400))
  }
}
const item = (s, id) => s.items.find((i) => i.id === id)
/** every window the app has, of any kind (main windows are BaseWindows) */
const windowCount = () => ev(({ BaseWindow }) => BaseWindow.getAllWindows().length)
async function until(fn, label, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(200)
  }
  throw new Error('timeout waiting for ' + label)
}
const shellJs = (js) =>
  ev(async ({ webContents }, c) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://shell'))
    return wc ? wc.executeJavaScript(c, true) : null
  }, js)
/** run script in the tab whose page is at url, as a click would (a user gesture) */
const inTab = (url, js) =>
  ev(async ({ webContents }, [u, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    if (!wc) throw new Error('no page at ' + u)
    return wc.executeJavaScript(c, true)
  }, [url, js])

/** a tab on A/home?n=<n>, pinned or made a favorite, active and loaded */
async function keptTab(n, how) {
  const id = await t.dispatch('tab.new', { url: A('/home?n=' + n) })
  await t.waitFor((s) => item(s, id)?.title === 'Home ' + n, 'the home page ' + n, 10000)
  await t.dispatch(how === 'pinned' ? 'tab.pin' : 'tab.favorite', { id })
  await t.waitFor((s) => item(s, id)?.section === how, 'the tab is ' + how, 8000)
  await t.dispatch('tab.activate', { id })
  const s = await t.waitFor((s) => s.windows[0].activeItemId === id && !s.windows[0].tabs[id]?.loading, 'active', 8000)
  assert.equal(item(s, id).section, how)
  return id
}

/** the tab ended on `url` in the same tab, with no overlay, no other window and no extra tab */
async function stayedInTab(id, url, tabsBefore, label) {
  const s = await t.waitFor((s) => item(s, id)?.url === url && !s.windows[0].tabs[id]?.loading, label, 10000)
  assert.equal(s.windows[0].activeItemId, id, 'the same tab is active')
  assert.equal(s.windows[0].overlay, null, 'no overlay')
  assert.equal(s.windows.length, 1, 'one window in the state')
  assert.equal(await windowCount(), 1, 'one window in the app')
  assert.equal(s.items.filter((i) => i.kind === 'tab').length, tabsBefore, 'no extra tab')
  return s
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.waitIdle()

  for (const how of ['pinned', 'favorites']) {
    await check(`a ${how} tab follows a link to another site in the same tab`, async () => {
      const id = await keptTab(how + '-link', how)
      const before = (await t.state()).items.filter((i) => i.kind === 'tab').length
      await inTab(A('/home?n=' + how + '-link'), `document.getElementById('link').click(); true`)
      await stayedInTab(id, B('/landing'), before, 'the link loaded in the tab')
      // the sidebar shows the back-to-pinned-URL badge on the tab, and clicking it brings the tab home
      const badge = `document.querySelector('[data-item="${id}"] [aria-label="Back to pinned URL"]')`
      await until(async () => (await shellJs(`Boolean(${badge})`)) === true, 'the back-to-pinned-URL badge')
      await shellJs(`${badge}.click(); true`)
      await t.waitFor((s) => item(s, id)?.url === A('/home?n=' + how + '-link'), 'the badge took the tab home', 8000)
      await until(async () => (await shellJs(`Boolean(${badge})`)) === false, 'the badge is gone at home')
    })

    await check(`a ${how} tab completes a redirect chain across two sites in the same tab, cookies intact`, async () => {
      const id = await keptTab(how + '-sso', how)
      const before = (await t.state()).items.filter((i) => i.kind === 'tab').length
      const n0 = seen.cookieAtR3.length
      await inTab(A('/home?n=' + how + '-sso'), `document.getElementById('sso').click(); true`)
      await stayedInTab(id, A('/done'), before, 'the chain ended on its last page')
      assert.equal(seen.cookieAtR3.length, n0 + 1, 'each hop requested once')
      assert.match(seen.cookieAtR3.at(-1), /sso=yes/, 'the cookie set halfway was sent on the next hop')
      // history: the chain is one entry after the home page, so Back returns home
      await t.dispatch('tab.back')
      await t.waitFor((s) => item(s, id)?.url === A('/home?n=' + how + '-sso'), 'back to the home page', 8000)
    })

    await check(`a ${how} tab posts a form to another site in the same tab, body and referrer intact`, async () => {
      const id = await keptTab(how + '-post', how)
      const before = (await t.state()).items.filter((i) => i.kind === 'tab').length
      const n0 = seen.posts.length
      await inTab(A('/home?n=' + how + '-post'), `document.getElementById('form').submit(); true`)
      await stayedInTab(id, B('/post'), before, 'the post result in the tab')
      assert.equal(seen.posts.length, n0 + 1, 'posted once')
      assert.equal(seen.posts.at(-1).body, `who=sawyer&n=${how}-post`)
      assert.ok(seen.posts.at(-1).referer.startsWith(`http://127.0.0.1:${pA}/`), 'referrer: ' + seen.posts.at(-1).referer)
      assert.match(await inTab(B('/post'), `document.getElementById('b').textContent`), /who=sawyer/)
    })
  }

  await check('a link from another app opens a normal tab in the main window, and no second window exists', async () => {
    const before = await t.state()
    await ev(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), B('/from-another-app'))
    // the tab and its activation can land in different state snapshots: wait for both
    const s = await t.waitFor(
      (s) => s.items.some((i) => i.url === B('/from-another-app') && s.windows[0].activeItemId === i.id),
      'a focused tab for the link',
      10000
    )
    const tab = s.items.find((i) => i.url === B('/from-another-app'))
    assert.equal(tab.kind, 'tab')
    assert.equal(tab.section, 'today')
    assert.equal(tab.spaceId, before.windows[0].activeSpaceId, 'in the current space')
    assert.equal(s.windows[0].activeItemId, tab.id, 'focused')
    assert.equal(s.windows.length, 1)
    assert.equal(await windowCount(), 1, 'no second window')
    assert.equal(s.windows[0].overlay, null)
  })

} finally {
  await t.close()
  serverA.closeAllConnections?.()
  serverA.close()
  serverB.closeAllConnections?.()
  serverB.close()
}
// a profile saved by an older build, with the removed Mini Window setting and a mini-window site rule, loads without
// them and without an error
await check('a profile saved with the removed Mini Window setting and site rule loads without them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-oldstate-'))
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      schemaVersion: 1,
      settings: {
        openExternalLinksInMiniWindow: true,
        linkRules: [
          { id: 'r1', pattern: 'a.example', spaceId: 's', profileId: 'p', mini: true },
          { id: 'r2', pattern: 'b.example', spaceId: 's', profileId: 'p' }
        ]
      }
    })
  )
  const t2 = await launch({ userData: dir })
  try {
    const s = await t2.waitFor((s) => s.windows?.length === 1, 'the window of the old profile')
    assert.equal(s.settings.openExternalLinksInMiniWindow, undefined, 'the setting is gone')
    assert.deepEqual(s.settings.linkRules.map((r) => r.id), ['r2'], 'the mini-window rule is gone, the space rule stays')
  } finally {
    await t2.close()
  }
})
console.log(failures ? `tab-navigation: ${failures} failed` : 'tab-navigation: passed')
process.exit(failures ? 1 : 0)
