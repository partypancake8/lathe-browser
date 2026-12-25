// Private tab icons, blank-window moves, sidebar drags and the command bar (BUGS.md rows 780 to 786). Hidden launches
// with temporary profiles and local pages only; drags are real mouse input sent to the hidden shell.
//   S1  a private tab's icon is read through its own session: no cookie sent or kept, nothing left in the shared
//       default session (cookies or disk) after the private window closes, and the icon still shows
//   S2  Move to Space from a blank window lists the tab in that space and keeps it when the blank window closes;
//       Pin, Favorites and a folder do the same, the blank window moves on, and a split stays the window's own
//   S3  hiding the sidebar mid-drag ends the drag: no drop zones, none when the pointer crosses the toolbar, no
//       drop on release; Escape and the window losing focus end a drag's zones too
//   S4  a tab dragged up in a blank window's list lands where it was dropped
//   S5  the command bar offers a blank window's tab only in that window, and main refuses to show it elsewhere
//   S6  a Live Folder dragged over a Today row shows no drop line
//   S7  Edit Space shows Delete… only when main would delete the space
//   S8  a private tab's icon read stops at its size limit (with or without a content-length) and the tab shows the
//       default icon; it asks nothing on this machine but the page's own host, after redirects too
//   S9  a private session reads at most two icons at once, however often its pages change their icon
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('shell12', 12)
const failures = []
async function part(name, fn) {
  console.log('shell12:', name)
  try {
    await fn()
    console.log('shell12: PASS', name)
  } catch (err) {
    console.log('shell12: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

// a 16 x 16 PNG (one colour)
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDdHu2ZgAAAABJRU5ErkJggg==',
  'base64'
)
const MARK = 'icon-s1-' + Math.random().toString(36).slice(2, 10)
const iconHits = []
const endless = {}
let s9open = 0
let s9max = 0
const s9hits = []
const localHits = []
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/s8-endless') || req.url.startsWith('/s8-declared')) {
    // an "icon" that never ends, with no length or a length far over the limit
    const rec = (endless[req.url] = { start: Date.now(), bytes: 0, closedAt: 0 })
    res.writeHead(200, { 'content-type': 'image/png', ...(req.url.startsWith('/s8-declared') ? { 'content-length': String(50_000_000) } : {}) })
    const chunk = Buffer.alloc(16384, 7)
    PNG.copy(chunk)
    const timer = setInterval(() => {
      if (res.destroyed) return
      res.write(chunk)
      rec.bytes += chunk.length
    }, 10)
    res.on('close', () => {
      clearInterval(timer)
      rec.closedAt = Date.now()
    })
    return
  }
  if (req.url.startsWith('/s8-redir-same')) {
    res.writeHead(302, { location: '/s8-ok-icon.png' })
    return res.end()
  }
  if (req.url.startsWith('/s8-redir-away')) {
    res.writeHead(302, { location: `http://localhost:${server.address().port}/s8-local-icon-b.png` })
    return res.end()
  }
  if (req.url.startsWith('/s8-local-icon')) {
    localHits.push({ url: req.url, host: req.headers.host })
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(PNG)
  }
  if (req.url.startsWith('/s8-ok-icon')) {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(PNG)
  }
  if (req.url.startsWith('/s9-icon')) {
    // held a while, so reads overlap if they may
    s9hits.push(req.url)
    s9open++
    s9max = Math.max(s9max, s9open)
    let open = true
    res.on('close', () => {
      if (open) s9open--
      open = false
    })
    setTimeout(() => {
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG)
    }, 1200)
    return
  }
  if (req.url.startsWith('/s8-page') || req.url.startsWith('/s9-page')) {
    const q = new URL(req.url, 'http://x').searchParams
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    if (req.url.startsWith('/s9-page')) {
      const k = q.get('k')
      return res.end(
        `<!doctype html><title>s9 ${k}</title><link rel="icon" href="/s9-icon-${k}-start.png"><p>icons<script>let i = 0; const t = setInterval(() => { document.querySelector('link[rel=icon]')?.remove(); const l = document.createElement('link'); l.rel = 'icon'; l.href = '/s9-icon-${k}-' + i++ + '.png'; document.head.append(l); if (i >= 30) clearInterval(t) }, 40)</script>`
      )
    }
    const icon = q.get('icon').replace('LOCALHOST', `http://localhost:${server.address().port}`)
    return res.end(`<!doctype html><title>s8 page</title><link rel="icon" href="${icon}"><p>page`)
  }
  if (req.url.startsWith('/' + MARK)) {
    iconHits.push({ cookie: req.headers.cookie ?? '', dest: req.headers['sec-fetch-dest'] ?? '' })
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=3600', 'set-cookie': 'iconid=linked; Max-Age=3600; Path=/' })
    return res.end(PNG)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(req.url.startsWith('/s1') ? { 'set-cookie': 'pagecookie=private; Path=/' } : {}) })
  const title = req.url.replace(/[^a-z0-9]/gi, '')
  if (req.url.startsWith('/s1')) return res.end(`<!doctype html><title>${title}</title><link rel="icon" href="/${MARK}.png"><p>private page`)
  res.end(`<!doctype html><title>${title}</title><p>page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`
const A = (p) => origin + p

const t = await launch({})
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const shellJs = (w, code) => ev((_e, [id, c]) => globalThis.__swyr.shellEvalIn(id, c), [w, code])
const input = (w, events) => ev((_e, [id, e]) => globalThis.__swyr.sendInputIn(id, 'shell', e), [w, events])
// (the overlay hook is newer than the base build: there the overlay is found by its window's position in the list)
const overlayJs = (w, code) =>
  ev(async ({ webContents }, [id, c]) => {
    const h = globalThis.__swyr
    if (h.overlayEvalIn) return h.overlayEvalIn(id, c)
    const inv = h.processInventory().contents.filter((x) => x.owner.endsWith(' overlay') && !x.destroyed)
    const own = inv.find((x) => x.window === id) ?? null
    return own ? webContents.fromId(own.id).executeJavaScript(c, true) : null
  }, [w, code])
const winOf = (s, id) => s.windows.find((w) => w.id === id)
const blankOf = (s, id) => s.items.filter((i) => i.blankWindow === id && !i.parentId).sort((a, b) => a.order - b.order).map((i) => i.id)
const todayOf = (s, spaceId) => s.items.filter((i) => i.spaceId === spaceId && i.section === 'today' && !i.parentId && i.blankWindow === undefined).map((i) => i.id)
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}
const openIn = async (w, url) => {
  const id = await dispatchIn(w, 'tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.url?.startsWith(url) && winOf(s, w)?.activeItemId === id, 'loaded ' + url)
  return id
}
/** the centre of a sidebar row (window coordinates), or null when it is not shown */
const rowAt = (w, id, fy = 0.5) =>
  shellJs(w, `(() => { const el = document.querySelector('[data-item-id="${id}"]'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * ${fy}), right: Math.round(document.querySelector('[data-sidebar-root]')?.getBoundingClientRect().right ?? 0) } })()`)
const down = (x, y) => ({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
const move = (x, y) => ({ type: 'mouseMove', x, y, button: 'left', modifiers: ['leftButtonDown'] })
const up = (x, y) => ({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
/** press a row and drag 12 px down (past the 5 px start), then step to (x, y) */
async function startDrag(w, from, x, y) {
  await input(w, [down(from.x, from.y), { wait: 60 }, move(from.x, from.y + 4), { wait: 40 }, move(from.x, from.y + 12), { wait: 80 }])
  const n = 6
  for (let k = 1; k <= n; k++) await input(w, [move(Math.round(from.x + ((x - from.x) * k) / n), Math.round(from.y + 12 + ((y - from.y - 12) * k) / n)), { wait: 40 }])
  await sleep(250)
}
/** during a drag: move onto a row where it is drawn now (rows above can change height once a drag starts) */
async function dragOnto(w, id, fy) {
  const at = await until(() => rowAt(w, id, fy), Boolean, 'the row during the drag')
  for (const dy of [0, 1, 2]) await input(w, [move(at.x, at.y + dy), { wait: 150 }])
  await sleep(200)
  return at
}

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s.windows[0].id
  const spaceA = winOf(s, W).activeSpaceId

  await part('S7 Edit Space offers Delete… only where main would delete', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    s = await t.waitFor((s) => winOf(s, P)?.activeSpaceId, 'the private window')
    const pspace = winOf(s, P).activeSpaceId
    try {
      const shows = async (w, id) => {
        await dispatchIn(w, 'space.edit', { id })
        await t.waitFor((s) => winOf(s, w)?.overlay?.kind === 'spaceEdit', 'the space editor')
        const v = await until(() => overlayJs(w, `document.querySelector('input') ? [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Delete…') : null`), (v) => v !== null, 'the editor drawn')
        await dispatchIn(w, 'overlay.close', {})
        return v
      }
      const deleted = await dispatchIn(W, 'space.delete', { id: spaceA })
      assert.equal(deleted, false, 'main keeps the only regular space')
      assert.equal(await shows(W, spaceA), false, 'one regular space and a private window: no Delete…')
      assert.equal(await shows(P, pspace), false, 'a private window\'s space: no Delete…')
    } finally {
      await dispatchIn(P, 'window.close', {})
      await t.waitFor((s) => !winOf(s, P), 'the private window closed')
    }
  })

  await part('S1 a private tab\'s icon comes through its own session and leaves nothing in the shared one', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => winOf(s, P)?.activeSpaceId, 'the private window')
    const id1 = await openIn(P, A('/s1-one'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === id1)?.favicon, 'the icon')
    const fav = s.items.find((i) => i.id === id1).favicon
    // the sidebar shows it
    const shown = await until(
      () => shellJs(P, `(() => { const img = document.querySelector('[data-item-id="${id1}"] img[data-favicon-kind="site"]'); return img ? { src: img.src.slice(0, 40), ok: img.complete && img.naturalWidth > 0 } : null })()`),
      (v) => v?.ok,
      'the icon drawn in the sidebar'
    )
    // a second private tab on the same site, and the command bar listing both
    const id2 = await openIn(P, A('/s1-two'))
    await t.waitFor((s) => s.items.find((i) => i.id === id2)?.favicon, 'the second icon')
    await dispatchIn(P, 'commandbar.open', { mode: 'tabs' })
    await t.waitFor((s) => winOf(s, P)?.overlay?.kind === 'commandbar', 'the command bar')
    const barIcons = await until(() => overlayJs(P, `[...document.querySelectorAll('[data-cmd-row] img[data-favicon-kind="site"]')].map((i) => i.src.slice(0, 30))`), (v) => v?.length >= 2, 'the bar icons')
    await dispatchIn(P, 'commandbar.close', {})
    await sleep(500)
    const privateCookies = await ev(async ({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(u))
      return wc ? (await wc.session.cookies.get({})).map((c) => c.name) : null
    }, A('/s1-one'))
    await dispatchIn(P, 'window.close', {})
    await t.waitFor((s) => !winOf(s, P), 'the private window closed')
    await sleep(1500)
    const shared = await ev(async ({ session }) => {
      await session.defaultSession.flushStorageData()
      return (await session.defaultSession.cookies.get({})).map((c) => `${c.domain}:${c.name}`)
    })
    // the shared session's files: nothing names the private icon's address
    const onDisk = []
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name)
        if (e.isDirectory()) walk(f)
        else if (e.isFile() && fs.statSync(f).size < 50_000_000 && fs.readFileSync(f).includes(MARK)) onDisk.push(path.relative(t.userData, f))
      }
    }
    walk(t.userData)
    const measured = { fav: fav.slice(0, 30), shown, barIcons, iconHits, privateCookies, shared, onDisk }
    console.log('shell12: S1 measured', JSON.stringify(measured))
    assert.ok(fav.startsWith('data:image/'), 'the private tab\'s icon is handed to the sidebar inline, not as a web address: ' + fav.slice(0, 60))
    assert.ok(shown.src.startsWith('data:'), 'the sidebar draws the inline icon')
    assert.ok(barIcons.every((x) => x.startsWith('data:')), 'the command bar draws inline icons only')
    assert.ok(iconHits.length >= 1, 'the icon was read')
    assert.deepEqual(iconHits.filter((h) => h.cookie), [], 'an icon request carried cookies')
    assert.ok(!privateCookies?.includes('iconid'), 'the icon\'s cookie was kept by the private session: ' + privateCookies)
    assert.deepEqual(shared.filter((c) => c.startsWith('127.0.0.1')), [], 'the shared session kept a cookie of the private site')
    assert.deepEqual(onDisk, [], 'the private icon\'s address was written to disk')
  })

  await part('S8 a private icon read stops at its limit and asks nothing local but the page\'s own host', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => winOf(s, P)?.activeSpaceId, 'the private window')
    try {
      const iconOf = async (icon, ms = 1500) => {
        const id = await openIn(P, A('/s8-page?icon=' + encodeURIComponent(icon)))
        await sleep(ms)
        const fav = (await t.state()).items.find((i) => i.id === id)?.favicon ?? null
        const drawn = await shellJs(P, `document.querySelector('[data-item-id="${id}"] [data-favicon-kind="site"]')?.tagName ?? null`)
        return { fav, drawn }
      }
      // an endless body: no length, then a declared length far over the limit
      const a = await iconOf('/s8-endless.png', 3000)
      const b = await iconOf('/s8-declared.png', 3000)
      const e1 = endless['/s8-endless.png']
      const e2 = endless['/s8-declared.png']
      const cut = (e) => (e ? { bytes: e.bytes, closedAfterMs: e.closedAt ? e.closedAt - e.start : null } : null)
      // a redirect on the page's own host is followed; local hosts that are not the page's own are never asked
      const same = await iconOf('/s8-redir-same.png', 2500)
      const local = await iconOf('LOCALHOST/s8-local-icon-a.png', 2500)
      const away = await iconOf('/s8-redir-away.png', 2500)
      console.log('shell12: S8 measured', JSON.stringify({ endless: cut(e1), declared: cut(e2), a, b, same: same.fav?.slice(0, 22) ?? null, local, away, localHits }))
      for (const [name, e, r] of [['no length', e1, a], ['declared length', e2, b]]) {
        assert.ok(e, `the ${name} icon was asked for`)
        assert.ok(e.closedAt && e.closedAt - e.start < 3000, `the ${name} read was not cut off: ${JSON.stringify(cut(e))}`)
        assert.equal(r.fav, null, `the ${name} icon was kept`)
        assert.equal(String(r.drawn).toLowerCase(), 'svg', `the ${name} tab does not show the default icon`)
      }
      assert.ok(same.fav?.startsWith('data:image/png'), 'a redirect on the page\'s own host was not followed')
      assert.deepEqual(localHits, [], 'a local host other than the page\'s own was asked for an icon')
      assert.equal(local.fav, null)
      assert.equal(away.fav, null)
    } finally {
      await dispatchIn(P, 'window.close', {})
      await t.waitFor((s) => !winOf(s, P), 'the private window closed')
    }
  })

  await part('S9 a private session reads at most two icons at once, however often its pages change them', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => winOf(s, P)?.activeSpaceId, 'the private window')
    try {
      const ids = []
      for (const k of ['a', 'b', 'c']) ids.push(await dispatchIn(P, 'tab.new', { url: A('/s9-page?k=' + k) }))
      await sleep(4000)
      // the newest icon of each tab arrives in the end
      s = await t.waitFor((s) => ids.every((id) => s.items.find((i) => i.id === id)?.favicon), 'the last icons', 20000).catch(() => null)
      const favs = ids.map((id) => ((s ?? {}).items ?? []).find((i) => i.id === id)?.favicon?.slice(0, 15) ?? null)
      console.log('shell12: S9 measured', JSON.stringify({ requests: s9hits.length, mostAtOnce: s9max, favs }))
      assert.ok(s9max <= 2, `${s9max} icon reads at once`)
      assert.ok(favs.every((f) => f?.startsWith('data:image')), 'a tab never got its newest icon')
    } finally {
      await dispatchIn(P, 'window.close', {})
      await t.waitFor((s) => !winOf(s, P), 'the private window closed')
    }
  })

  const spaceB = await t.dispatch('space.new', { name: 'Other', activate: false })

  await part('S2 a blank window\'s tab moved to a space, Pinned, Favorites or a folder stays when the window closes', async () => {
    const BW = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => winOf(s, BW)?.activeItemId, 'the blank window')
    const b0 = winOf(s, BW).activeItemId
    await dispatchIn(BW, 'tab.navigate', { url: A('/s2-zero') })
    const b1 = await openIn(BW, A('/s2-one'))
    // Move to Space, as the row menu sends it
    assert.equal(await dispatchIn(BW, 'tab.move', { itemId: b1, section: 'today', parentId: null, spaceId: spaceB }), true)
    s = await t.waitFor((s) => s.items.find((i) => i.id === b1)?.spaceId === spaceB, 'moved')
    const it1 = s.items.find((i) => i.id === b1)
    assert.equal(it1.blankWindow, undefined, 'the moved tab is no longer the blank window\'s')
    assert.ok(todayOf(s, spaceB).includes(b1), 'listed in the other space\'s Today')
    assert.deepEqual(blankOf(s, BW), [b0], 'gone from the blank window\'s list')
    assert.equal(winOf(s, BW).activeItemId, b0, 'the blank window shows its next tab')
    // Pin, Favorites and a folder from the blank window
    const b2 = await openIn(BW, A('/s2-two'))
    await dispatchIn(BW, 'tab.pin', { itemId: b2 })
    s = await t.waitFor((s) => s.items.find((i) => i.id === b2)?.section === 'pinned', 'pinned')
    assert.equal(s.items.find((i) => i.id === b2).blankWindow, undefined)
    assert.notEqual(winOf(s, BW).activeItemId, b2, 'the blank window moved on from the pinned tab')
    const b3 = await openIn(BW, A('/s2-three'))
    await dispatchIn(BW, 'tab.favorite', { itemId: b3 })
    s = await t.waitFor((s) => s.items.find((i) => i.id === b3)?.section === 'favorites', 'a favorite')
    assert.notEqual(winOf(s, BW).activeItemId, b3, 'the blank window moved on from the favorite')
    const folder = await dispatchIn(W, 'folder.new', { name: 'S2' })
    const b4 = await openIn(BW, A('/s2-four'))
    await dispatchIn(BW, 'tab.move', { itemId: b4, section: 'pinned', parentId: folder })
    s = await t.waitFor((s) => s.items.find((i) => i.id === b4)?.parentId === folder, 'in the folder')
    assert.notEqual(winOf(s, BW).activeItemId, b4, 'the blank window moved on from the folder tab')
    // a split made in the blank window stays its own (listed there)
    const b5 = await openIn(BW, A('/s2-five'))
    const b6 = await openIn(BW, A('/s2-six'))
    await dispatchIn(BW, 'tab.activate', { id: b5 })
    await dispatchIn(BW, 'split.drop', { itemId: b6, edge: 'right' })
    s = await t.waitFor((s) => s.items.some((i) => i.kind === 'split' && i.blankWindow === BW), 'the split')
    const split = s.items.find((i) => i.kind === 'split' && i.blankWindow === BW)
    assert.ok(blankOf(s, BW).includes(split.id), 'the split is listed in the blank window')
    assert.ok(!todayOf(s, winOf(s, BW).activeSpaceId).includes(split.id), 'and not in the space\'s Today')
    await dispatchIn(BW, 'window.close', {})
    s = await t.waitFor((s) => !winOf(s, BW), 'the blank window closed')
    for (const id of [b1, b2, b3, b4]) assert.ok(s.items.some((i) => i.id === id), `tab ${id} kept after the blank window closed`)
    assert.ok(todayOf(s, spaceB).includes(b1), 'still listed in the other space')
  })

  await part('S3 hiding the sidebar mid-drag ends the drag; Escape and losing focus end its drop zones', async () => {
    const x = await openIn(W, A('/s3-x'))
    const y = await openIn(W, A('/s3-y'))
    const before = (await t.state()).items.filter((i) => i.spaceId === spaceA).map((i) => `${i.id}:${i.section}:${i.order}:${i.parentId}`).sort()
    const from = await until(() => rowAt(W, x), Boolean, 'the row')
    await startDrag(W, from, from.right + 200, 300)
    s = await t.waitFor((s) => winOf(s, W).overlay?.kind === 'splitDrop', 'the drop zones', 5000)
    await t.dispatch('sidebar.toggle', {})
    await t.waitFor((s) => !s.settings.sidebarVisible, 'the sidebar hidden')
    await sleep(500)
    const after1 = winOf(await t.state(), W).overlay?.kind ?? null
    // the pointer, still pressed, crosses the toolbar and the page
    for (const [px, py] of [[300, 20], [400, 300], [250, 15], [500, 400]]) await input(W, [move(px, py), { wait: 120 }])
    await sleep(400)
    const after2 = winOf(await t.state(), W).overlay?.kind ?? null
    // released on the page's left edge, where a live drag would split
    await input(W, [move(40, 400), { wait: 150 }, up(40, 400)])
    await sleep(800)
    s = await t.state()
    const after3 = winOf(s, W).overlay?.kind ?? null
    const now = s.items.filter((i) => i.spaceId === spaceA).map((i) => `${i.id}:${i.section}:${i.order}:${i.parentId}`).sort()
    await t.dispatch('sidebar.toggle', {})
    await t.waitFor((s) => s.settings.sidebarVisible, 'the sidebar back')
    await sleep(300)
    console.log('shell12: S3 overlay after hide / crossing / release', after1, after2, after3, '| split made on release:', s.items.some((i) => i.kind === 'split'), '| items moved on release:', JSON.stringify(now) !== JSON.stringify(before))
    assert.notEqual(after1, 'splitDrop', 'the drop zones stayed after the sidebar was hidden')
    assert.notEqual(after2, 'splitDrop', 'the drop zones came back when the pointer crossed the toolbar')
    assert.notEqual(after3, 'splitDrop', 'the drop zones stayed after the release')
    assert.ok(!s.items.some((i) => i.kind === 'split'), 'the release after the hide made a split')
    assert.deepEqual(now, before, 'the release after the hide moved something')
    // Escape during a drag
    const from2 = await until(() => rowAt(W, x), Boolean, 'the row')
    await startDrag(W, from2, from2.right + 200, 300)
    await t.waitFor((s) => winOf(s, W).overlay?.kind === 'splitDrop', 'the drop zones again', 5000)
    await input(W, [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }])
    await t.waitFor((s) => winOf(s, W).overlay?.kind !== 'splitDrop', 'Escape took the zones away', 3000)
    await input(W, [move(from2.right + 260, 320), { wait: 300 }, up(from2.right + 260, 320)])
    await sleep(500)
    s = await t.state()
    assert.notEqual(winOf(s, W).overlay?.kind, 'splitDrop', 'the zones came back after Escape')
    assert.ok(!s.items.some((i) => i.kind === 'split'), 'Escape, then a release over the page made a split')
    // the window losing focus during a drag
    const from3 = await until(() => rowAt(W, x), Boolean, 'the row')
    await startDrag(W, from3, from3.right + 200, 300)
    await t.waitFor((s) => winOf(s, W).overlay?.kind === 'splitDrop', 'the drop zones a third time', 5000)
    await shellJs(W, `window.dispatchEvent(new Event('blur')); 1`)
    await t.waitFor((s) => winOf(s, W).overlay?.kind !== 'splitDrop', 'losing focus took the zones away', 3000)
    await input(W, [move(from3.right + 260, 320), { wait: 300 }, up(from3.right + 260, 320)])
    await sleep(500)
    s = await t.state()
    assert.notEqual(winOf(s, W).overlay?.kind, 'splitDrop', 'the zones came back after the focus left')
    assert.ok(!s.items.some((i) => i.kind === 'split'), 'a release after the focus left made a split')
    for (const id of [x, y]) await t.dispatch('tab.close', { id, remove: true })
  })

  await part('S4 a tab dragged up in a blank window\'s list lands where it was dropped', async () => {
    const BW = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => winOf(s, BW)?.activeItemId, 'the blank window')
    const a = winOf(s, BW).activeItemId
    await dispatchIn(BW, 'tab.navigate', { url: A('/s4-a') })
    const b = await openIn(BW, A('/s4-b'))
    const c = await openIn(BW, A('/s4-c'))
    // the space's own Today gets five tabs after them (the blank window's tabs are counted apart from these)
    for (let k = 0; k < 5; k++) await openIn(W, A('/s4-regular-' + k))
    s = await t.state()
    assert.deepEqual(blankOf(s, BW), [a, b, c])
    const from = await until(() => rowAt(BW, c), Boolean, 'row c')
    const to0 = await until(() => rowAt(BW, a, 0.2), Boolean, 'row a')
    await startDrag(BW, from, to0.x, to0.y)
    const to = await dragOnto(BW, a, 0.2)
    const line = await shellJs(BW, `document.querySelectorAll('[data-item-id="${a}"] .drop-line').length`)
    await input(BW, [up(to.x, to.y)])
    await sleep(800)
    s = await t.state()
    const order = blankOf(s, BW)
    await dispatchIn(BW, 'window.close', {})
    await t.waitFor((s) => !winOf(s, BW), 'the blank window closed')
    assert.equal(line, 1, 'a drop line above the first tab')
    assert.deepEqual(order, [c, a, b], 'the dragged tab is first')
  })

  await part('S5 a blank window\'s tab is offered and shown only in that window', async () => {
    const BW = await t.dispatch('window.newBlank', {})
    s = await t.waitFor((s) => winOf(s, BW)?.activeItemId, 'the blank window')
    const bt = winOf(s, BW).activeItemId
    await dispatchIn(BW, 'tab.navigate', { url: A('/s5blankonly') })
    await t.waitFor((s) => s.items.find((i) => i.id === bt)?.title === 's5blankonly', 'the blank tab loaded')
    const rows = async (w, mode) => {
      await dispatchIn(w, 'commandbar.open', { mode, query: 's5blankonly' })
      await t.waitFor((s) => winOf(s, w)?.overlay?.kind === 'commandbar', 'the command bar')
      await sleep(700)
      const r = await overlayJs(w, `[...document.querySelectorAll('[data-cmd-row][data-kind="tab"]')].map((r) => r.textContent)`)
      await dispatchIn(w, 'commandbar.close', {})
      await sleep(200)
      return r
    }
    const own = await rows(BW, 'tabs')
    const inNew = await rows(W, 'new')
    const inCurrent = await rows(W, 'current')
    const activeBefore = winOf(await t.state(), W).activeItemId
    const r = await dispatchIn(W, 'tab.activate', { id: bt })
    s = await t.state()
    const shownHere = winOf(s, W).activeItemId
    await dispatchIn(BW, 'window.close', {})
    await t.waitFor((s) => !winOf(s, BW), 'the blank window closed')
    assert.equal(own.length, 1, 'its own window offers it')
    assert.deepEqual(inNew, [], 'another window\'s New Tab bar offered the blank window\'s tab')
    assert.deepEqual(inCurrent, [], 'another window\'s current-tab bar offered the blank window\'s tab')
    assert.equal(r, false, 'tab.activate of another blank window\'s tab answered true')
    assert.equal(shownHere, activeBefore, 'another blank window\'s tab was shown in this window')
  })

  await part('S6 a Live Folder dragged over a Today row shows no drop line', async () => {
    const dir = tmpDir('swyr-shell12-s6-')
    const fixture = path.join(dir, 'items.json')
    fs.writeFileSync(fixture, JSON.stringify([{ title: 'L1', url: A('/s6-l1') }]))
    const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'test', sourceConfig: { fixture }, spaceId: spaceA })
    await t.waitFor((s) => s.items.some((i) => i.parentId === lf), 'the Live Folder page')
    const tab = await openIn(W, A('/s6-today'))
    const from = await until(() => rowAt(W, lf), Boolean, 'the Live Folder row')
    const to = await until(() => rowAt(W, tab, 0.3), Boolean, 'the Today row')
    await startDrag(W, from, to.x, to.y)
    await dragOnto(W, tab, 0.3)
    const live = await shellJs(W, `[...document.querySelectorAll('[id^="DndLiveRegion"]')].map((e) => e.textContent).join(' ')`)
    const lines = await shellJs(W, `document.querySelectorAll('[data-item-id="${tab}"] .drop-line').length`)
    console.log('shell12: S6 during the drag:', live, '| drop lines on the Today row:', lines)
    assert.ok(live.includes('item:' + tab), 'the drag is over the Today row: ' + live)
    await input(W, [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }, { wait: 100 }, up(to.x, to.y)])
    await sleep(400)
    s = await t.state()
    assert.equal(s.items.find((i) => i.id === lf).section, 'pinned', 'the Live Folder stayed in Pinned')
    assert.equal(lines, 0, 'a drop line was drawn where main refuses the drop')
  })
} finally {
  await t.close()
  server.close()
}

if (failures.length) {
  console.log(`shell12: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('shell12: all passed')
process.exit(0)
