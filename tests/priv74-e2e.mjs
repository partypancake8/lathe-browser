// What Clear Browsing Data left behind (BUGS.md rows 1614, 1617, 1618 and 2360 to 2362), in hidden launches with temporary
// profiles and local pages only.
//   K1  the cookies and cached icons of swyr's own session go with the cookies and cache choices, for a time range too
//   I1  an imported archive entry without a time is not taken for one just closed; all time takes it
//   B1  a tab open at the last start, then closed and cleared, leaves the list of open tabs of the backup and of a
//       damaged copy that can be read; tabs still open, and those of another profile, stay in it
//   B2  a pinned tab or Favorite of the window's own profile that only an older copy of the state still holds is not taken
//       out of it by all time; an ordinary tab, a Live Folder's page and a pinned tab cleared from the Archive are
//   B3  all time takes a private window's pinned tab and Favorite, and those of a profile that no longer exists, out of
//       the older copies; the window's own profile's stay
//   B4  the last hour takes a private window's entries out of the older copies, also of one that lists neither its profile
//       nor its space, and of one that lists its space only; the others stay
//   L1  a state file with private entries but no private profile entry loses them when it is loaded, and the ordinary
//       profile's stay; the ids swyr gives private and ordinary profiles differ in form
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

// ===================================================================================== B1
await part('B1 a tab open at the last start, then closed and cleared, leaves the open tabs of the backup', async () => {
  const dir = tmpDir('swyr-priv74-b1-')
  const now = Date.now()
  const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
  const item = (id, over = {}) => ({
    id, kind: 'tab', profileId: 'main', spaceId: 'space-main', parentId: null, section: 'today', order: 0, url: A('/' + id), title: 'title ' + id, customTitle: null, pinnedUrl: null, favicon: null, createdAt: now - 1000, lastActiveAt: now - 1000, ...over
  })
  const state = {
    schemaVersion: 1,
    profiles: ['main', 'other'].map((id) => ({ id, name: id, partition: `persist:profile-${id}`, createdAt: now })),
    spaces: ['main', 'other'].map((id, order) => ({ id: 'space-' + id, name: id, icon: 'home', profileId: id, order, theme })),
    items: [
      item('stays-open'),
      item('closed-tab', { order: 1 }),
      item('split', { order: 2, kind: 'split', url: A('/pane-closed'), panes: { itemIds: ['pane-closed', 'pane-open'], layout: 'horizontal', ratios: [0.5, 0.5] } }),
      item('pane-closed', { parentId: 'split' }),
      item('pane-open', { parentId: 'split', order: 1 }),
      item('unarchived', { order: 3 }),
      item('other-closed', { profileId: 'other', spaceId: 'space-other' })
    ],
    archive: [],
    settings: {},
    styles: []
  }
  const copies = ['state.json.backup', 'state.json.corrupt-1700000000000']
  for (const f of ['state.json', copies[1]]) fs.writeFileSync(path.join(dir, f), JSON.stringify(state))
  const t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const text = (f) => fs.readFileSync(path.join(dir, f), 'utf8')
    const items = (f) => JSON.parse(text(f)).items
    const ids = (f) => items(f).map((i) => i.id).sort()
    for (const f of copies) assert.deepEqual(ids(f), state.items.map((i) => i.id).sort(), f + ' at the start')
    for (const id of ['closed-tab', 'pane-closed', 'unarchived', 'other-closed']) {
      await t.dispatch('tab.close', { id, force: true })
      await t.waitFor((s) => !s.items.some((i) => i.id === id) && s.archive.some((a) => a.item.id === id), id + ' in the Archive')
    }
    // one leaves the Archive by hand before the Clear
    const entry = (await t.state()).archive.find((a) => a.item.id === 'unarchived').id
    await t.dispatch('archive.delete', { id: entry })
    await t.waitFor((s) => !s.archive.some((a) => a.id === entry), 'the entry deleted')
    await clear(t, 'hour', { history: true })
    for (const f of copies) {
      assert.ok(!/closed-tab|pane-closed/.test(text(f)), f + ' still names a cleared tab')
      assert.deepEqual(ids(f), ['other-closed', 'pane-open', 'stays-open', 'unarchived'], f)
      assert.equal(items(f).find((i) => i.id === 'pane-open').parentId, null, f + ': the other pane stands on its own')
    }
    await clear(t, 'all', { history: true })
    for (const f of copies) assert.deepEqual(ids(f), ['other-closed', 'pane-open', 'stays-open'], f + ' after all time')
  } finally {
    await t.close()
  }
})

// ===================================================================================== B2
await part('B2 a pinned tab or Favorite of the window\'s own profile that only an older copy of the state holds stays in it', async () => {
  const dir = tmpDir('swyr-priv74-b2-')
  const now = Date.now()
  const item = (id, over = {}) => ({
    id, kind: 'tab', profileId: 'main', spaceId: 'space-main', parentId: null, section: 'pinned', order: 0, url: A('/' + id), title: 'title ' + id, customTitle: null, pinnedUrl: A('/' + id), favicon: null, createdAt: now - 1000, lastActiveAt: now - 1000, ...over
  })
  const base = {
    schemaVersion: 1,
    profiles: [{ id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }],
    spaces: [{ id: 'space-main', name: 'main', icon: 'home', profileId: 'main', order: 0, theme: { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' } }],
    archive: [],
    settings: {},
    styles: []
  }
  const today = { section: 'today', pinnedUrl: null }
  const live = [item('open-tab', today), item('closed-pin', { order: 1 })]
  const lost = [
    item('lost-pin', { order: 2 }),
    item('lost-favorite', { section: 'favorites', spaceId: null }),
    item('lost-folder', { order: 3, kind: 'folder', url: '', pinnedUrl: null }),
    item('lost-in-folder', { parentId: 'lost-folder' }),
    item('lost-split', { order: 4, kind: 'split', panes: { itemIds: ['lost-pane-1', 'lost-pane-2'], layout: 'horizontal', ratios: [0.5, 0.5] } }),
    item('lost-pane-1', { parentId: 'lost-split' }),
    item('lost-pane-2', { parentId: 'lost-split', order: 1 })
  ]
  const feed = item('lost-live', { order: 5, kind: 'liveFolder', url: '', pinnedUrl: null, live: { source: 'test', sourceConfig: {}, lastRefreshedAt: 0, error: null } })
  const cleared = [item('lost-today', { ...today, order: 1 }), item('feed-page', { parentId: 'lost-live' })]
  const whole = { ...base, items: [...live, ...lost, feed, ...cleared], archive: [{ id: 'arch-pin', item: item('archived-pin'), archivedAt: now - 3 * 3600_000, reason: 'closed' }] }
  const copies = ['state.json.backup', 'state.json.corrupt-1700000000000']
  for (const f of copies) fs.writeFileSync(path.join(dir, f), JSON.stringify(whole))
  // an entry that cannot be used: the backup is then not made again from this file at the start
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ ...base, items: [...live, { id: 'unusable' }] }))
  const t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const text = (f) => fs.readFileSync(path.join(dir, f), 'utf8')
    const items = (f) => JSON.parse(text(f)).items
    const names = (list) => list.map((i) => i.id).sort()
    for (const f of copies) assert.deepEqual(names(items(f)), names(whole.items), f + ' at the start')
    assert.ok(!(await t.state()).items.some((i) => i.id.startsWith('lost-')), 'the live state has none of them')
    await t.dispatch('tab.close', { id: 'closed-pin', force: true })
    await t.waitFor((s) => s.archive.some((a) => a.item.id === 'closed-pin'), 'the closed pinned tab in the Archive')
    await clear(t, 'hour', { history: true })
    for (const f of copies) assert.deepEqual(names(items(f)), names([live[0], ...lost, feed, ...cleared]), f + ' after the last hour')
    await clear(t, 'all', { history: true })
    for (const f of copies) {
      assert.deepEqual(items(f), [live[0], ...lost, feed], f + ' after all time')
      assert.ok(!/closed-pin|archived-pin|lost-today|feed-page/.test(text(f)), f + ' still names a cleared page')
    }
  } finally {
    await t.close()
  }
})

// ===================================================================================== B3, B4
for (const [name, range] of [
  ['B3 all time takes a private window\'s pinned tab and Favorite out of the older copies', 'all'],
  ['B4 the last hour takes a private window\'s entries out of the older copies', 'hour']
]) {
  await part(name, async () => {
    const dir = tmpDir('swyr-priv74-b34-')
    const now = Date.now()
    const PRIV = 'private_0123456789ab'
    const item = (id, profileId, over = {}) => ({
      id, kind: 'tab', profileId, spaceId: 'space-' + profileId, parentId: null, section: 'pinned', order: 0, url: A('/' + id), title: 'title ' + id, customTitle: null, pinnedUrl: A('/' + id), favicon: null, createdAt: now - 1000, lastActiveAt: now - 1000, ...over
    })
    const pair = (id, profileId) => [item(id + '-pin', profileId), item(id + '-favorite', profileId, { section: 'favorites', spaceId: null })]
    const space = (id, over = {}) => ({ id: 'space-' + id, name: id, icon: 'home', profileId: id, order: 0, theme: { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }, ...over })
    const base = {
      schemaVersion: 1,
      profiles: [{ id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }],
      spaces: [space('main')],
      items: [item('open-tab', 'main', { section: 'today', pinnedUrl: null })],
      archive: [],
      settings: {},
      styles: []
    }
    const ordinary = [...base.items, ...pair('lost', 'main')]
    const note = (id, profileId) => item(id, profileId, { kind: 'note', url: '', pinnedUrl: null })
    const secret = [...pair('secret', PRIV), note('secret-note', PRIV)]
    // closed three hours ago
    const closed = (it, over = {}) => ({ id: 'arch-' + it.id, item: it, archivedAt: now - 3 * 3600_000, reason: 'closed', ...over })
    const kept = closed(note('kept-note', 'main'))
    const folder = closed(item('kept-folder', 'main', { kind: 'folder', url: '', pinnedUrl: null }), { children: [note('kept-child', 'main')] })
    const archive = [kept, closed(item('secret-closed', PRIV)), { ...folder, children: [...folder.children, item('secret-child', PRIV)] }]
    const marked = {
      ...base,
      profiles: [...base.profiles, { id: PRIV, name: 'Private', partition: 'incognito-2', incognito: true, createdAt: now }],
      spaces: [...base.spaces, space(PRIV, { incognito: true })],
      items: [...ordinary, ...secret]
    }
    const [backup, copy, noProfile, noArchive, spaceOnly] = ['state.json.backup', ...[0, 1, 2, 3].map((n) => 'state.json.corrupt-170000000000' + n)]
    const write = (f, state) => fs.writeFileSync(path.join(dir, f), JSON.stringify(state))
    // an entry that cannot be used: the backup is then not made again from this file at the start
    write('state.json', { ...base, items: [...base.items, { id: 'unusable' }] })
    const t = await launch({ userData: dir })
    try {
      await firstWindow(t)
      // written after the start, which cleans or removes such copies itself (tests/state49-e2e.mjs P3, tests/state98-e2e.mjs)
      write(backup, marked)
      write(copy, marked)
      // the damage took the profile and space entries: only the ids tell that these were private
      write(noProfile, { ...base, items: [...ordinary, ...secret, ...pair('deleted', 'gone')], archive })
      // the damage took the profile entry only
      write(spaceOnly, { ...marked, profiles: base.profiles, archive })
      // it parses, and its archive is no list
      write(noArchive, { ...marked, archive: 'damaged' })
      const text = (f) => fs.readFileSync(path.join(dir, f), 'utf8')
      for (const f of [backup, copy, noProfile, noArchive, spaceOnly]) assert.ok(/secret-pin/.test(text(f)) && /secret-favorite/.test(text(f)), f + ' before the Clear')
      const r = await clear(t, range, { history: true })
      assert.equal(r.failed, 0, JSON.stringify(r))
      const checked = [backup, copy, noProfile, spaceOnly, ...(range === 'all' ? [] : [noArchive])]
      for (const f of checked) {
        const left = JSON.parse(text(f))
        // a profile that no longer exists and is not marked private loses its listed tabs here for all time only
        assert.deepEqual(left.items, f === noProfile && range !== 'all' ? [...ordinary, ...pair('deleted', 'gone')] : ordinary, f)
        assert.deepEqual([left.profiles, left.spaces], [base.profiles, base.spaces], f)
        if (f === noProfile || f === spaceOnly) assert.deepEqual(left.archive, [kept, folder], f)
        assert.ok(!/secret|incognito|private_/.test(text(f)), f + ' still holds private entries')
      }
      assert.equal(fs.existsSync(path.join(dir, noArchive)), range !== 'all', 'the copy that is no state')
    } finally {
      await t.close()
    }
  })
}

// ===================================================================================== L1
await part('L1 a state file with private entries but no private profile entry loses them when it is loaded', async () => {
  const now = Date.now()
  const PRIV = 'private_0123456789ab'
  const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
  const item = (id, profileId, over = {}) => ({
    id, kind: 'tab', profileId, spaceId: 'space-' + profileId, parentId: null, section: 'pinned', order: 0, url: A('/' + id), title: 'title ' + id, customTitle: null, pinnedUrl: A('/' + id), favicon: null, createdAt: now - 1000, lastActiveAt: now - 1000, ...over
  })
  const entries = (id, profileId) => ({
    items: [item(id + '-pin', profileId), item(id + '-favorite', profileId, { section: 'favorites', spaceId: null }), item(id + '-today', profileId, { section: 'today', pinnedUrl: null })],
    archive: [{ id: 'arch-' + id, item: item(id + '-closed', profileId), archivedAt: now - 1000, reason: 'closed' }]
  })
  const [own, secret] = [entries('own', 'main'), entries('secret', PRIV)]
  const main = { id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }
  const space = (id, over = {}) => ({ id: 'space-' + id, name: id, icon: 'home', profileId: id, order: 0, theme, ...over })
  const base = { schemaVersion: 1, settings: {}, styles: [] }
  const both = { items: [...own.items, ...secret.items], archive: [...own.archive, ...secret.archive] }
  const files = {
    'neither entry': { ...base, ...both, profiles: [main], spaces: [space('main')] },
    'the space entry only': { ...base, ...both, profiles: [main], spaces: [space('main'), space(PRIV, { incognito: true })] },
    'the space entry without its mark': { ...base, ...both, profiles: [main], spaces: [space('main'), space(PRIV)] },
    'no profiles list': { ...base, ...both, spaces: [space('main'), space(PRIV)] },
    'private entries only': { ...base, ...secret, profiles: [], spaces: [] }
  }
  for (const [name, state] of Object.entries(files)) {
    const dir = tmpDir('swyr-priv74-l1-')
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
    const t = await launch({ userData: dir })
    try {
      await firstWindow(t)
      const s = await t.state()
      const ordinary = state.items.some((i) => i.profileId === 'main')
      const saved = ordinary ? own : { items: [], archive: [] }
      const ids = (list) => list.map((i) => i.id).sort()
      assert.ok(!/secret|private_/.test(JSON.stringify([s.profiles, s.spaces, s.items, s.archive])), name + ': a private entry was loaded')
      for (const id of ids(saved.items)) assert.ok(ids(s.items).includes(id), `${name}: ${id} was lost`)
      assert.deepEqual(ids(s.archive), ids(saved.archive), name)
      if (ordinary) assert.deepEqual(ids(s.profiles), ['main'], name)
      for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('state.json'))) assert.ok(!/secret|private_/.test(fs.readFileSync(path.join(dir, f), 'utf8')), `${name}: ${f} holds a private entry`)
      if (ordinary) continue
      // the ids swyr itself gives: the first profile's, a new one's and a private window's
      const added = await t.dispatch('profile.new', { name: 'Second' })
      await t.dispatch('window.newIncognito')
      const { profiles } = await t.waitFor((x) => x.windows.length === 2, 'the private window')
      assert.equal(profiles.length, 3)
      assert.ok(profiles.some((p) => p.id === added), 'the new profile')
      for (const p of profiles) assert.match(p.id, p.incognito ? /^private_[0-9a-f]{12}$/ : /^profile_[0-9a-f]{12}$/)
    } finally {
      await t.close()
    }
  }
})

server.close()
if (failures.length) {
  console.log(`priv74: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('priv74 e2e passed')
process.exit(0)
