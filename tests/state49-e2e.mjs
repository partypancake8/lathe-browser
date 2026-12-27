// Saved state, documents, privacy and identity (BUGS.md rows 1600 to 1620), in hidden launches with temporary profiles
// and local pages only.
//   C1  Clear Browsing Data's history choice takes the closed tabs of the range out of the archive, and out of the backup
//       and the kept copies of the state, a deleted profile's too; another profile's, notes, Live Folders and everything saved stay
//   C2  history and cookies cleared together: a site only the history of an earlier run names loses its cookies
//   C3  what played in the range and the suggestions of typed words go too, each tab's under its own profile
//   C4  a private window's Clear takes its own closed tabs only
//   C5  a copy that cannot be cleaned is said so; nothing else is removed when state.json itself cannot be written
//   P1  a private window's canvas is never named to another window's Library, nor its playing tabs, nor its find words
//   P2  a link rule or bookmark of a private window's profile never reaches state.json
//   P3  a damaged state file that does not parse and marks private entries is not kept as a copy, and the older copies
//       lose such entries or go at the start; a regular window's Clear removes a copy that does not parse and marks them, a private window's none
//   P4  an error in a private window's own sidebar gives the log the kind of event only
//   P5  a private profile or space with a damaged id goes by its own mark; one that only looks like it stays
//   D1  a note that changes all the time is saved meanwhile; one not on disk yet is written when the watchdog ends a quit
//   D3  real typing and drawing in the pages that never pauses is on disk within 3 s when swyr is killed
//   D4  a canvas save still waiting for its picture never replaces a newer one
//   D2  only the page that was asked can answer that its last edit is saved; a page that dies meanwhile holds nothing up
//   I1  each internal page runs its own commands and no other page's; every command in the pages' code is listed
//   I2  an internal file asked for by nobody the engine names is refused; every internal page still loads
//   S1  keeping one more copy of a damaged state file leaves five: the new one and the newest others
//   S2  a damaged state.json that could not be copied at the start is copied later, no part of a copy is left, and saving goes on
//   S3  a partition no version of swyr wrote is the profile's own default; a deleted profile's cookie copy goes
//   T1  Function.prototype.toString's own error has the engine's stack
// STATE49_ONLY=C1[,P1] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import * as entries from '../src/main/state/privateEntries.ts'

watchdog('state49', 14)
const only = (process.env.STATE49_ONLY || '').split(',').filter(Boolean)
const failures = []
/** checks of one part that stand on their own: a failed one is kept and the part goes on to the next */
let missed = []
const check = (fn) => {
  try {
    fn()
  } catch (err) {
    missed.push(err)
  }
}
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  console.log('state49:', name)
  missed = []
  try {
    await fn()
    if (missed.length) throw Object.assign(new Error(), { stack: missed.map((e) => String(e.stack).split('\n')[0]).join('\n') })
    console.log('state49: PASS', name)
  } catch (err) {
    for (const e of missed) console.log('  missed:', String(e.message).split('\n')[0])
    console.log('state49: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

let asked = 0
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  if (url.startsWith('/ac')) {
    asked++
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify([new URL(url, 'http://x').searchParams.get('q'), ['one suggestion']]))
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(url.startsWith('/sets') ? { 'set-cookie': 'seen=1; Path=/; Max-Age=86400' } : {}) })
  const name = url.replace(/[^a-z0-9]/gi, '')
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>${url.startsWith('/frame') ? '<iframe id="f"></iframe>' : ''}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const HOUR = 3600_000
const ev = (t, fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (t, id, command, payload) => ev(t, (_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const tabJs = (t, code) => ev(t, (_e, c) => globalThis.__swyr.evalInActiveTab(c), code)
/** run code in the first live page whose address starts with prefix */
const pageJs = (t, prefix, code) =>
  ev(
    t,
    ({ webContents }, [p, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      return wc ? wc.executeJavaScript(c, true) : 'no page'
    },
    [prefix, code]
  )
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
const invoke = (command, payload) => `window.swyr.invoke(${JSON.stringify(command)}, ${JSON.stringify(payload ?? {})}).then((r) => r, (e) => 'refused: ' + e.message)`
const firstWindow = (t) => t.waitFor((s) => s.windows?.length >= 1, 'window')
const withEnv = async (env, fn) => {
  const saved = { ...process.env }
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    process.env = saved
  }
}

// ----- state files
const now = Date.now()
const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
const item = (id, over = {}) => ({
  id, kind: 'tab', profileId: 'main', spaceId: 'space-main', parentId: null, section: 'today', order: 0, url: A('/' + id), title: id, customTitle: null, pinnedUrl: null, favicon: null, createdAt: now - 90 * 24 * HOUR, lastActiveAt: now - 60 * 24 * HOUR, ...over
})
const closed = (id, ago, over = {}, entry = {}) => ({ id: 'arch-' + id, item: item(id, over), archivedAt: now - ago, reason: 'closed', ...entry })
const baseState = (over = {}) => ({
  schemaVersion: 1,
  profiles: ['main', 'other'].map((id) => ({ id, name: id, partition: `persist:profile-${id}`, createdAt: now })),
  spaces: ['main', 'other'].map((id, order) => ({ id: 'space-' + id, name: id, icon: 'home', profileId: id, order, theme })),
  items: [item('open-tab'), item('pinned-tab', { section: 'pinned', pinnedUrl: A('/pinned-tab') }), item('favorite', { section: 'favorites', spaceId: null, pinnedUrl: A('/favorite') })],
  archive: [],
  bookmarks: [{ id: 'bm', url: A('/bookmark'), profileId: 'main', title: 'bookmark', folder: '', createdAt: now - 60_000 }],
  settings: {},
  styles: [],
  ...over
})
const write = (dir, name, data) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
  fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data))
}
const readState = (dir, name = 'state.json') => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
const archiveIds = (s) => s.archive.map((a) => a.id).sort()

// ----- a stand-in that makes writes to the documents folder, or of a copy of state.json (or state.json itself), fail while told to
const failing = path.join(tmpDir('swyr-state49-pre-'), 'fail.cjs')
fs.writeFileSync(
  failing,
  `const fs = require('node:fs')
globalThis.__fail = { docs: false, corrupt: process.env.STATE49_FAIL_CORRUPT === '1', backup: false, state: false }
const bad = (f) => (globalThis.__fail.docs && String(f).includes('/documents/')) || (globalThis.__fail.corrupt && String(f).includes('.corrupt-')) || (globalThis.__fail.backup && String(f).includes('.json.backup')) || (globalThis.__fail.state && /state\\.json(\\.tmp)?$/.test(String(f)))
const wrap = (name, at) => { const own = fs[name]; fs[name] = (...a) => { if (bad(a[at])) throw Object.assign(new Error('read-only (test)'), { code: 'EROFS' }); return own(...a) } }
const { copyFileSync, rmSync } = fs
wrap('writeFileSync', 0); wrap('copyFileSync', 1); wrap('renameSync', 1); wrap('rmSync', 0)
// a full disk: the copy of the damaged file is cut off half way and a part of it is left, and files can still be removed
const isCopy = (f) => globalThis.__fail.corrupt && String(f).includes('.corrupt-')
const [copy, rm] = [fs.copyFileSync, fs.rmSync]
fs.copyFileSync = (...a) => { if (isCopy(a[1])) copyFileSync('/dev/null', a[1]); return copy(...a) }
fs.rmSync = (...a) => (isCopy(a[0]) ? rmSync : rm)(...a)
`
)

// ===================================================================================== C1
await part('C1 clearing history takes the closed tabs of the range out of the archive and every copy of it', async () => {
  const dir = tmpDir('swyr-state49-c1-')
  const min = 60_000
  const archive = [
    closed('recent', 10 * min),
    closed('old', 3 * HOUR),
    closed('other-recent', 10 * min, { profileId: 'other', spaceId: 'space-other' }),
    closed('deleted-profile', 10 * min, { profileId: 'gone', spaceId: 'space-gone' }),
    closed('deleted-profile-old', 3 * HOUR, { profileId: 'gone', spaceId: 'space-gone' }),
    // swyr archived these by itself minutes ago: one last used long before, one in the range, and a folder of both
    closed('auto-old', 5 * min, {}, { reason: 'auto' }),
    closed('auto-used', 5 * min, { lastActiveAt: now - 20 * min }, { reason: 'auto' }),
    {
      ...closed('auto-folder', 5 * min, { kind: 'folder', url: '' }, { reason: 'auto' }),
      children: [
        item('sub-folder', { parentId: 'auto-folder', kind: 'folder', url: '' }),
        item('kid-unused', { parentId: 'sub-folder' }),
        item('kid-used', { parentId: 'auto-folder', lastActiveAt: now - 20 * min })
      ]
    },
    // closed two months ago; one of their addresses was visited again in the range, in another tab
    closed('long-ago', 60 * 24 * HOUR, { url: A('/again') }),
    {
      ...closed('long-ago-folder', 60 * 24 * HOUR, { kind: 'folder', url: '' }),
      children: [item('again-kid', { parentId: 'long-ago-folder', url: A('/again') }), item('other-kid', { parentId: 'long-ago-folder' })]
    },
    closed('no-time', 0, {}, { archivedAt: undefined }),
    closed('secure', 10 * min, { url: 'https://example.com/secure' }),
    // no web pages: a local file, an extension's page, a page's source
    closed('file', 10 * min, { url: 'file:///example/page.html' }),
    closed('ext', 10 * min, { url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html' }),
    closed('source', 10 * min, { url: 'view-source:' + A('/source') }),
    // a pinned tab closed while it showed a local file: the address shown decides
    closed('pinned-file', 10 * min, { url: 'file:///example/other.html', pinnedUrl: 'https://example.com/pinned' }),
    closed('note', 10 * min, { kind: 'note', url: 'swyr://note/note_abc' }),
    {
      ...closed('folder', 10 * min, { kind: 'folder', url: '', section: 'pinned' }),
      children: [item('in-folder', { parentId: 'folder' }), item('note-in-folder', { parentId: 'folder', kind: 'note', url: 'swyr://note/note_def' })]
    },
    {
      ...closed('split', 10 * min, { kind: 'split', url: '', panes: { itemIds: ['pane', 'pane-note'], layout: 'horizontal', ratios: [0.5, 0.5] } }),
      children: [item('pane', { parentId: 'split' }), item('pane-note', { parentId: 'split', kind: 'canvas', url: 'swyr://canvas/canvas_abc' })]
    },
    {
      ...closed('live', 10 * min, { kind: 'liveFolder', url: '', section: 'pinned', live: { source: 'test', sourceConfig: {}, lastRefreshedAt: 0, error: null } }),
      children: [item('feed-page', { parentId: 'live' })]
    }
  ]
  const state = baseState({ archive })
  write(dir, 'state.json', state)
  write(dir, 'state.json.corrupt-1700000000000', { ...state, spaces: 'damaged' })
  write(dir, 'history/main.json', [
    { url: A('/visited-old'), title: '', visitedAt: now - 3 * HOUR },
    { url: A('/again'), title: '', visitedAt: now - 10 * min }
  ])
  write(dir, 'state.json.corrupt-1700000000001', '{"archive":[{"url":"' + A('/unreadable'))
  write(dir, 'history/main.json.corrupt-1700000000000', '[{"url":"' + A('/damaged-history'))
  write(dir, 'history/other.json.corrupt-1700000000000', '[{"url":"' + A('/damaged-history'))
  const t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const before = archiveIds(await t.state())
    assert.equal(before.length, archive.length, 'the whole archive was loaded')
    console.log('  archive before:', before.join(' '))
    const only = { cookies: false, cache: false, downloads: false }
    // another choice than history leaves the archive alone
    await t.dispatch('browsingData.clear', { range: 'all', history: false, cookies: false, cache: false, downloads: true })
    assert.deepEqual(archiveIds(await t.state()), before)
    const r = await t.dispatch('browsingData.clear', { range: 'hour', history: true, ...only })
    const s = await t.state()
    console.log('  archive after the last hour:', archiveIds(s).join(' '))
    const left = ['arch-auto-folder', 'arch-auto-old', 'arch-deleted-profile-old', 'arch-ext', 'arch-file', 'arch-folder', 'arch-live', 'arch-long-ago', 'arch-long-ago-folder', 'arch-no-time', 'arch-note', 'arch-old', 'arch-other-recent', 'arch-pinned-file', 'arch-source', 'arch-split']
    assert.deepEqual(archiveIds(s), left)
    assert.equal(r.archive, 8, 'entries reported: ' + JSON.stringify(r))
    assert.equal(r.failed, 0)
    const entry = (id) => s.archive.find((a) => a.id === id)
    assert.deepEqual(entry('arch-long-ago-folder').children.map((c) => c.id), ['again-kid', 'other-kid'], 'the old folder is whole')
    assert.deepEqual(entry('arch-auto-folder').children.map((c) => [c.id, c.parentId]), [['sub-folder', 'auto-folder'], ['kid-unused', 'sub-folder']], 'only the page used in the range left the folder')
    assert.deepEqual(entry('arch-folder').children.map((c) => c.id), ['note-in-folder'], 'the folder keeps its note')
    assert.equal(entry('arch-split').item.id, 'pane-note', 'the canvas of a split stands on its own')
    assert.deepEqual(entry('arch-live').children, [], 'the Live Folder stays without its feed\'s pages')
    // on disk at once, in the state and in every copy of it
    const gone = ['/recent', '/deleted-profile"', '/secure', '/auto-used', '/kid-used', '/in-folder', '/pane"', '/feed-page']
    for (const f of ['state.json', 'state.json.backup', 'state.json.corrupt-1700000000000']) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8')
      assert.deepEqual(gone.filter((g) => text.includes(g)), [], `${f} still names cleared pages`)
      for (const kept of ['/old', '/other-recent', '/deleted-profile-old', '/again', '/other-kid', '/kid-unused', '/no-time', '/bookmark', '/open-tab', '/pinned-tab', '/favorite', 'note_abc', 'note_def']) assert.ok(text.includes(kept), `${f} lost ${kept}`)
    }
    assert.ok(fs.existsSync(path.join(dir, 'history/main.json.corrupt-1700000000000')), 'a range leaves the damaged history file: its times are unknown')
    assert.ok(!fs.existsSync(path.join(dir, 'state.json.corrupt-1700000000001')), 'a state copy that does not parse went with the range: it can name any page')
    assert.equal(r.copies, 1)
    write(dir, 'state.json.corrupt-1700000000001', '{"archive":[{"url":"' + A('/unreadable'))
    // a private window's Clear leaves every file alone
    const priv = await t.dispatch('window.newIncognito')
    await t.waitFor((x) => x.windows.length === 2, 'the private window')
    await dispatchIn(t, priv, 'browsingData.clear', { range: 'all', history: true, ...only })
    assert.deepEqual(archiveIds(await t.state()), left, 'a private window took entries out of the archive')
    assert.ok(fs.existsSync(path.join(dir, 'state.json.corrupt-1700000000001')), 'a private window removed a copy')
    await dispatchIn(t, priv, 'window.close')
    await t.waitFor((x) => x.windows.length === 1, 'the private window closed')
    // all time
    await t.dispatch('browsingData.clear', { range: 'all', history: true, ...only })
    const all = await t.state()
    console.log('  archive after all time:', archiveIds(all).join(' '))
    assert.deepEqual(archiveIds(all), ['arch-ext', 'arch-file', 'arch-folder', 'arch-live', 'arch-note', 'arch-other-recent', 'arch-pinned-file', 'arch-source', 'arch-split'])
    assert.deepEqual(all.bookmarks.map((b) => b.id), ['bm'])
    for (const id of ['open-tab', 'pinned-tab', 'favorite']) assert.ok(all.items.some((i) => i.id === id), id + ' stays')
    assert.ok(!fs.existsSync(path.join(dir, 'state.json.corrupt-1700000000001')), 'the state copy nobody can read went')
    assert.ok(fs.existsSync(path.join(dir, 'state.json.corrupt-1700000000000')), 'the one that can be read stays, cleaned')
    assert.ok(!fs.existsSync(path.join(dir, 'history/main.json.corrupt-1700000000000')), 'the damaged history file of the profile went')
    assert.ok(fs.existsSync(path.join(dir, 'history/other.json.corrupt-1700000000000')), 'the other profile keeps its own')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C2
await part('C2 history and cookies cleared together: a site of an earlier run in the range loses its cookies', async () => {
  const dir = tmpDir('swyr-state49-c2-')
  const partition = 'persist:profile-main'
  const cookies = (t) => ev(t, async ({ session }, [p, u]) => (await session.fromPartition(p).cookies.get({ url: u })).map((c) => c.name), [partition, A('/')])
  write(dir, 'state.json', baseState({ items: [] }))
  let t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const id = await t.dispatch('tab.new', { url: A('/sets') })
    await until(() => cookies(t), (c) => c.includes('seen'), 'the cookie')
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'sets', 'the page')
    await t.dispatch('tab.close', { id, force: true })
    await ev(t, ({ session }, p) => session.fromPartition(p).cookies.flushStore(), partition)
  } finally {
    await t.close({ keepProfile: true })
  }
  t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    assert.deepEqual(await cookies(t), ['seen'], 'the cookie is there after the relaunch')
    await t.dispatch('browsingData.clear', { range: 'hour', history: true, cookies: true, cache: false, downloads: false })
    assert.deepEqual(await cookies(t), [], 'the site visited in the range keeps its cookie')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C3
await part('C3 what played and suggestions go with history, each tab\'s under its own profile', async () => {
  await withEnv({ SWYR_SUGGEST_URL: A('/ac?q={query}') }, async () => {
    const dir = tmpDir('swyr-state49-c3-')
    write(dir, 'state.json', baseState())
    const t = await launch({ userData: dir })
    await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
    try {
      await firstWindow(t)
      const uiCookies = () => ev(t, async ({ session }) => (await session.defaultSession.cookies.get({})).length)
      await ev(t, ({ session }) => session.defaultSession.cookies.set({ url: 'https://icons.example.com/', name: 'icon', value: '1', expirationDate: Date.now() / 1000 + 9999 }))
      assert.equal(await uiCookies(), 1)
      await t.dispatch('tab.new', { url: A('/plays') })
      await t.waitFor((s) => s.items.some((i) => i.url === A('/plays') && i.profileId === 'main'), 'the tab')
      const pageWc = await until(() => ev(t, ({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id, A('/plays')), Boolean, 'its page')
      assert.ok(pageWc)
      // the window shows a Space of the other profile when it starts to play
      await t.dispatch('space.switch', { id: 'space-other' })
      await t.waitFor((s) => s.windows[0].activeSpaceId === 'space-other', 'the other Space')
      const play = await until(
        () =>
          ev(t, ({ webContents }, p) => {
            const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
            return wc ? wc.emit('media-started-playing') : false
          }, A('/plays')),
        (v) => v === true,
        'the page that plays'
      )
      assert.equal(play, true)
      const recent = async () => (await t.dispatch('library.mediaRecent')).map((m) => m.url)
      assert.deepEqual(await recent(), [A('/plays')])
      const suggest = () => t.dispatch('search.suggest', { query: 'words typed' })
      asked = 0
      assert.deepEqual(await suggest(), ['one suggestion'])
      await suggest()
      assert.equal(asked, 1, 'the second answer came from memory')
      const none = { history: false, cookies: false, cache: false, downloads: false }
      await t.dispatch('browsingData.clear', { range: 'hour', ...none, history: true })
      const others = await recent()
      check(() => assert.deepEqual(others, [A('/plays')], 'clearing the other profile took this one\'s'))
      await suggest() // the words typed are shared: they went, and are in memory again
      asked = 1
      await t.dispatch('space.switch', { id: 'space-main' })
      await t.waitFor((s) => s.windows[0].activeSpaceId === 'space-main', 'the first Space')
      await t.dispatch('browsingData.clear', { range: 'hour', ...none, history: true })
      const played = await recent()
      check(() => assert.deepEqual(played, [], 'what played in the range is still listed'))
      await suggest()
      check(() => assert.equal(asked, 2, 'the typed words were still in memory'))
      assert.equal(await uiCookies(), 1, 'cookies stay when only history is cleared')
      // swyr's own session is shared by every profile: the cookies choice takes all of its cookies, for a range too
      await t.dispatch('browsingData.clear', { range: 'hour', ...none, cookies: true, cache: true })
      const icons = await uiCookies()
      check(() => assert.equal(icons, 0, 'an icon server\'s cookie is left in swyr\'s own session'))
    } finally {
      await t.close()
    }
  })
})

// ===================================================================================== C4
await part('C4 a private window\'s Clear takes its own closed tabs only', async () => {
  const dir = tmpDir('swyr-state49-c4-')
  write(dir, 'state.json', baseState({ archive: [closed('regular', 60_000)] }))
  const t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const priv = await t.dispatch('window.newIncognito', { url: A('/private-stays') })
    const tab = await dispatchIn(t, priv, 'tab.new', { url: A('/private-closed') })
    await dispatchIn(t, priv, 'tab.close', { id: tab, force: true })
    await t.waitFor((s) => s.archive.length === 2, 'both closed tabs')
    await dispatchIn(t, priv, 'browsingData.clear', { range: 'all' })
    assert.deepEqual(archiveIds(await t.state()), ['arch-regular'])
    assert.deepEqual(archiveIds(readState(dir)), ['arch-regular'])
  } finally {
    await t.close()
  }
})

// ===================================================================================== C5
await part('C5 a copy that cannot be cleaned is said so, and nothing is removed while state.json cannot be written', async () => {
  const dir = tmpDir('swyr-state49-c5-')
  const old = (id) => closed(id, 60_000)
  write(dir, 'state.json', baseState({ archive: [old('one'), old('two')] }))
  write(dir, 'state.json.corrupt-1700000000001', '{"archive":[{"url":"' + A('/unreadable'))
  const t = await launch({ userData: dir, require: [failing] })
  try {
    await firstWindow(t)
    const clear = () => t.dispatch('browsingData.clear', { range: 'all', history: true, cookies: false, cache: false, downloads: false })
    const toast = async () => (await t.state()).windows[0].overlay?.message ?? ''
    const fail = (which, on) => ev(t, (_e, [w, v]) => void (globalThis.__fail[w] = v), [which, on])
    await until(() => fs.existsSync(path.join(dir, 'state.json.backup')), Boolean, 'the backup')
    await fail('state', true)
    assert.equal((await clear()).failed, 1)
    assert.match(await toast(), /^Not everything was cleared/)
    assert.ok(fs.existsSync(path.join(dir, 'state.json.corrupt-1700000000001')), 'a recovery copy went while the state itself could not be saved')
    await fail('state', false)
    await fail('backup', true)
    assert.equal((await clear()).failed, 1)
    assert.match(await toast(), /^Not everything was cleared/)
    assert.match(await toast(), /visited pages; 1 damaged copy of lathe's saved data removed$/)
    assert.ok(fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8').includes('/one'), 'the backup is as it was')
    assert.ok(!fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes('/one'))
    await fail('backup', false)
    assert.equal((await clear()).failed, 0)
    assert.equal(await toast(), 'Browsing data cleared')
    await t.dispatch('tab.new', { url: A('/toast') })
    const last = (await t.waitFor((s) => s.items.some((i) => i.url === A('/toast')), 'a tab')).items.find((i) => i.url === A('/toast')).id
    await t.dispatch('tab.close', { id: last, force: true })
    await t.waitFor((s) => s.archive.length === 1, 'it in the Archive')
    await clear()
    assert.equal(await toast(), 'Browsing data cleared; 1 Archive entry removed or trimmed')
    assert.ok(!fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8').includes('/one'), 'cleaned the next time')
    // the dialog says what goes
    await t.dispatch('browsingData.open')
    const said = await until(() => ev(t, async ({ webContents }) => {
      for (const w of webContents.getAllWebContents()) {
        const x = await w.executeJavaScript('document.body.innerText').catch(() => '')
        if (x.includes('Browsing history')) return x
      }
      return ''
    }), Boolean, 'the dialog')
    assert.match(said, /Web pages that went to the Archive in that time are removed from it too and cannot be restored/)
  } finally {
    await t.close()
  }
})

// ===================================================================================== P1
await part('P1 a private window\'s canvas, playing tab and find words stay in it', async () => {
  const t = await launch({})
  try {
    const normal = (await firstWindow(t)).windows[0].id
    await t.dispatch('tab.new', { url: 'swyr://library/' })
    await until(() => pageJs(t, 'swyr://library', `document.querySelector('#root')?.children.length > 0`), (v) => v === true, 'the Library')
    await pageJs(t, 'swyr://library', `window.heard = []; addEventListener('doc-updated', (e) => window.heard.push(e.detail.docId)); true`)
    const heard = () => pageJs(t, 'swyr://library', 'window.heard')
    const PNG = 'data:image/png;base64,iVBORw0KGgo='
    const priv = await t.dispatch('window.newIncognito', { url: A('/private-plays') })
    const board = async (win) => {
      const id = await dispatchIn(t, win, 'canvas.new', { activate: false })
      const docId = (await t.state()).items.find((i) => i.id === id).url.split('/').pop()
      assert.equal((await dispatchIn(t, win, 'canvas.save', { docId, elements: [], thumbnail: PNG }))?.ok, true)
      return docId
    }
    const secret = await board(priv)
    const shown = await board(normal)
    await until(heard, (l) => l.includes(shown), 'the regular canvas')
    const ids = await heard()
    check(() => assert.ok(!ids.includes(secret), 'the regular window heard the private canvas\'s id'))
    // a playing tab
    await until(
      () =>
        ev(t, ({ webContents }, p) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
          return wc ? wc.emit('media-started-playing') : false
        }, A('/private-plays')),
      (v) => v === true,
      'the private page'
    )
    assert.deepEqual((await dispatchIn(t, priv, 'library.media')).map((m) => m.url), [A('/private-plays')], 'the private window lists its own')
    const playing = await dispatchIn(t, normal, 'library.media')
    check(() => assert.deepEqual(playing, [], 'the regular window lists the private tab'))
    // find words
    await dispatchIn(t, priv, 'find.update', { query: 'private words' })
    await dispatchIn(t, normal, 'tab.new', { url: A('/finds') })
    const query = async (win) => {
      await dispatchIn(t, win, 'find.open')
      const s = await t.waitFor((x) => x.windows.find((w) => w.id === win)?.overlay?.kind === 'find', 'the find bar')
      await dispatchIn(t, win, 'find.close')
      return s.windows.find((w) => w.id === win).overlay.query
    }
    const words = await query(normal)
    check(() => assert.equal(words, '', 'the regular find bar opened with the private window\'s words'))
    assert.equal(await query(priv), 'private words')
  } finally {
    await t.close()
  }
})

// ===================================================================================== P2
await part('P2 a link rule or bookmark of a private profile never reaches state.json', async () => {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    const s = await firstWindow(t)
    const priv = await t.dispatch('window.newIncognito')
    const profileId = (await t.waitFor((x) => x.profiles.some((p) => p.incognito), 'the private profile')).profiles.find((p) => p.incognito).id
    assert.ok(await t.dispatch('linkRules.add', { pattern: 'secret.example.com', spaceId: s.spaces[0].id, profileId }))
    assert.ok(await t.dispatch('linkRules.add', { pattern: 'regular.example.com', spaceId: s.spaces[0].id }))
    const file = () => (fs.existsSync(path.join(t.userData, 'state.json')) ? fs.readFileSync(path.join(t.userData, 'state.json'), 'utf8') : '')
    await until(file, (x) => x.includes('regular.example.com'), 'the regular rule on disk')
    assert.ok(!file().includes('secret.example.com'), 'the private profile\'s rule is on disk')
    await dispatchIn(t, priv, 'window.close')
    await t.waitFor((x) => x.windows.length === 1, 'the private window closed')
    await t.dispatch('linkRules.add', { pattern: 'later.example.com', spaceId: s.spaces[0].id })
    await until(file, (x) => x.includes('later.example.com'), 'the later rule on disk')
    assert.ok(!file().includes('secret.example.com'), 'the rule is on disk after the private window closed')
  } finally {
    await t.close()
  }
  const st = { ...baseState(), profiles: [{ id: 'main', partition: 'persist:profile-main' }, { id: 'priv', partition: 'incognito-3', incognito: true }] }
  st.bookmarks = [{ id: 'keep', profileId: 'main' }, { id: 'go', profileId: 'priv' }, { id: 'late', profileId: 'private_0123456789ab' }]
  st.settings = { linkRules: [{ id: 'keep', profileId: 'main', spaceId: 'space-main' }, { id: 'go', profileId: 'priv', spaceId: 'space-main' }, { id: 'late', profileId: 'private_0123456789ab', spaceId: 'space-main' }] }
  const text = JSON.stringify(st)
  entries.purgePrivateEntries(st)
  assert.deepEqual(st.settings.linkRules.map((r) => r.id), ['keep'])
  assert.deepEqual(st.bookmarks.map((b) => b.id), ['keep'])
  const orig = JSON.parse(text)
  const copy = entries.withoutPrivateEntries(orig)
  assert.equal(JSON.stringify(orig), text, 'the state given was changed')
  assert.equal(copy.profiles.length, 1)
})

// ===================================================================================== P3
await part('P3 no copy of a damaged state file holds private entries after the start; a regular window\'s Clear removes an unparseable one that marks them', async () => {
  const st = baseState({ archive: [closed('kept-archive', 60_000), closed('secret-archive', 60_000, { profileId: 'priv', spaceId: 'space-priv' }, { id: 'arch-2' })] })
  const clean = JSON.parse(JSON.stringify({ ...st, archive: st.archive.slice(0, 1) }))
  st.profiles.push({ id: 'priv', name: 'Private', partition: 'incognito-2', incognito: true })
  st.spaces.push({ id: 'space-priv', name: 'secret-space', icon: 'home', profileId: 'priv', order: 5, theme, incognito: true })
  st.items.splice(1, 0, item('secret-tab', { profileId: 'priv', spaceId: 'space-priv', title: 'a "quoted" } secret-title' }))
  st.bookmarks.push({ id: 'secret-bm', url: A('/secret'), profileId: 'private_0123456789ab', title: 'secret', folder: '', createdAt: now })
  const whole = JSON.stringify(st)
  const cut = whole.slice(0, -20)
  const regular = JSON.stringify(baseState()).slice(0, -5)
  const names = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-')).sort()
  const bytes = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8')
  const clear = (t, range) => t.dispatch('browsingData.clear', { range, history: true, cookies: false, cache: false, downloads: false })
  for (const backup of [true, false]) {
    const dir = tmpDir('swyr-state49-p3-')
    write(dir, 'state.json', cut)
    if (backup) write(dir, 'state.json.backup', whole)
    const [a, b, c] = [1, 2, 3].map((n) => 'state.json.corrupt-170000000000' + n)
    write(dir, a, cut)
    write(dir, b, regular)
    write(dir, c, { ...st, archive: 'damaged' }) // it parses, and is no state
    const [d, e] = [4, 5].map((n) => 'state.json.corrupt-170000000000' + n)
    write(dir, d, { ...st, profiles: { priv: st.profiles.at(-1) } }) // it parses, and its profiles are no list
    const t = await launch({ userData: dir })
    try {
      const s = await firstWindow(t)
      assert.equal(s.items.some((i) => i.id === 'open-tab'), backup, 'the backup is used when there is one')
      assert.deepEqual(names(dir), [b, c], 'the copies left at the start')
      assert.equal(bytes(dir, b), regular, 'a copy without private entries was changed')
      assert.deepEqual(JSON.parse(bytes(dir, c)), { ...clean, archive: 'damaged' }, 'the copy that parses did not lose just its private entries')
      await until(() => bytes(dir, 'state.json'), (x) => !/secret|incognito-2/.test(x), 'state.json without the private entries')
      // copies that mark private entries, there after the start
      write(dir, a, cut)
      write(dir, e, cut)
      if (backup) assert.ok(!/secret|incognito-2/.test(bytes(dir, 'state.json.backup')), 'the backup it was restored from still holds private entries')
      // a private window's Clear removes no copy
      const priv = await t.dispatch('window.newIncognito')
      await t.waitFor((x) => x.windows.length === 2, 'the private window')
      await dispatchIn(t, priv, 'browsingData.clear', { range: 'all', history: true, cookies: false, cache: false, downloads: false })
      assert.equal(names(dir).length, 4)
      await dispatchIn(t, priv, 'window.close')
      await t.waitFor((x) => x.windows.length === 1, 'the private window closed')
      // a time range: the three that do not parse go, and the message counts them
      const untouched = bytes(dir, c)
      const r = await clear(t, 'hour')
      assert.equal(r.copies, 3, JSON.stringify(r))
      assert.match((await t.state()).windows[0].overlay?.message ?? '', /^Browsing data cleared; .*3 damaged copies of lathe's saved data removed$/)
      assert.deepEqual(names(dir), [c])
      assert.equal(bytes(dir, c), untouched, 'the copy that parses, with nothing to clear, was changed')
      assert.equal((await clear(t, 'all')).copies, 1)
      assert.deepEqual(names(dir), [])
    } finally {
      await t.close()
    }
  }
  // what marks an entry private, each on its own, in text that does not parse
  for (const mark of ['"incognito":true', '"partition":"incognito-3"', '"id":"private_0123456789ab"', '"profileId":"private_0123456789ab"']) assert.equal(entries.marksPrivate(`{"items":[{${mark}`), true, mark)
  for (const text of [regular, '{"items":[{"id":"private","profileId":"main","incognito":false,"title":"\\"incognito\\":true"']) assert.equal(entries.marksPrivate(text), false, text.slice(0, 80))
  // the damage joined a regular profile and a private one: the text is marked private, and is not edited
  const joined = '{"profiles":[{"id":"main","name":"main","id":private_ab","partition":"incognito-1","incognito":true}],"items":[{"id":"a","profileId":"main"}]}'
  assert.equal(entries.marksPrivate(joined), true)
  assert.equal(entries.withoutPrivateText(joined), null)
  // text that parses loses its private entries and nothing else; text that does not is never edited
  assert.deepEqual(JSON.parse(entries.withoutPrivateText(whole)), clean)
  assert.equal(entries.withoutPrivateText(JSON.stringify(clean)), null)
  let seed = Number(process.env.STATE49_SEED) || 49
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n
  const seen = { cleaned: 0, nothingPrivate: 0, unread: 0 }
  for (let n = 0; n < 6000; n++) {
    let text = n % 2 ? whole : JSON.stringify(clean)
    for (let k = rnd(3); k >= 0; k--) {
      const marks = [...text.matchAll(/[{}[\]"]/g)]
      const at = rnd(2) ? marks[rnd(marks.length)].index : rnd(text.length)
      text = text.slice(0, at) + ['', '}', '{', '"', 'x'][rnd(5)] + text.slice(at + rnd(4))
    }
    if (rnd(4) === 0) text = text.slice(0, rnd(text.length))
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      raw = undefined
    }
    const out = entries.withoutPrivateText(text)
    if (raw === undefined) {
      assert.equal(out, null, `damage ${n}: text that does not parse was edited`)
      seen.unread++
    } else if (out === null) {
      seen.nothingPrivate++
    } else {
      // every entry left belongs to no private profile the damaged file still has
      const left = JSON.parse(out)
      const ids = new Set((raw.profiles ?? []).filter(entries.isPrivateProfile).map((p) => p.id).filter((x) => typeof x === 'string'))
      const all = ['profiles', 'spaces', 'items', 'bookmarks'].flatMap((k) => left[k] ?? []).concat((left.archive ?? []).map((x) => x.item ?? {}))
      assert.ok(!all.some((x) => ids.has(x.id) || ids.has(x.profileId)), `damage ${n}: private entries left`)
      seen.cleaned++
    }
  }
  console.log('  random damage:', JSON.stringify(seen))
  assert.ok(seen.cleaned > 20 && seen.nothingPrivate > 20 && seen.unread > 4000, JSON.stringify(seen))
})

// ===================================================================================== P4
await part('P4 an error in a private window\'s own sidebar is logged without its text', async () => {
  const logDir = tmpDir('swyr-state49-p4-')
  const t = await withEnv({ SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: logDir }, () => launch({}))
  try {
    const normal = (await firstWindow(t)).windows[0].id
    const priv = await t.dispatch('window.newIncognito')
    await t.waitFor((s) => s.windows.length === 2, 'the private window')
    const fail = (win, text) => ev(t, (_e, [w, x]) => globalThis.__swyr.shellEvalIn(w, `console.error(${JSON.stringify(x)}); true`), [win, text])
    await fail(priv, 'Secret Page Title')
    await fail(normal, 'Regular Page Title')
    const file = path.join(logDir, 'errors.jsonl')
    const text = await until(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''), (x) => x.includes('Regular Page Title'), 'the log')
    assert.ok(!text.includes('Secret'), 'the private window\'s text is in the log')
    assert.ok(text.split('\n').some((l) => l.includes('"private":true') && l.includes('renderer-console')), 'the private event is counted')
  } finally {
    await t.close()
  }
})

// ===================================================================================== P5
await part('P5 a private profile or space whose id is damaged is taken out by its own mark, a regular look-alike stays', () => {
  const st = baseState()
  const clean = JSON.parse(JSON.stringify(st))
  // regular ones with damaged ids, and values that are close to a private mark
  const profiles = [{ id: 7, partition: 'persist:profile-7' }, { partition: 'incognito-x' }, { id: null, partition: 'incognito-3-old', incognito: false }, { id: 8, partition: '', incognito: 'true' }]
  const spaces = [{ id: 7, profileId: 'main' }, { profileId: 'main', incognito: 'true' }, { id: null, profileId: 7, incognito: false }]
  clean.profiles.push(...profiles)
  clean.spaces.push(...spaces)
  st.profiles.push({ id: 9, partition: 'persist:profile-9', incognito: true }, ...profiles, { partition: 'incognito-4' }, { id: ['priv'], partition: 'incognito-5', incognito: true })
  st.spaces.push({ id: 9, profileId: 'main', incognito: true }, ...spaces, { profileId: 'main', incognito: true }, { id: 'space-priv', profileId: 'main', incognito: true })
  const text = JSON.stringify(st)
  assert.deepEqual(JSON.parse(entries.withoutPrivateText(text)), clean)
  assert.deepEqual(entries.withoutPrivateEntries(st), clean)
  assert.equal(JSON.stringify(st), text, 'the state given was changed')
  assert.equal(entries.withoutPrivateText(JSON.stringify(clean)), null)
})

// ===================================================================================== D1
await part('D1 a note that changes all the time is saved meanwhile, and one not on disk is written by a forced quit', async () => {
  const dir = tmpDir('swyr-state49-d1-')
  const t = await launch({ userData: dir, require: [failing] })
  try {
    await firstWindow(t)
    const docOf = async (id) => (await t.state()).items.find((i) => i.id === id).url.split('/').pop()
    const docId = await docOf(await t.dispatch('note.new', { activate: false }))
    const file = path.join(dir, 'documents', docId + '.json')
    await until(() => fs.existsSync(file), (v) => v, 'the new note')
    // a change every 100 ms for 5 s, and what the file holds 4 s in
    await ev(t, (_e, id) => {
      let n = 0
      globalThis.__typing = setInterval(() => void globalThis.__swyr.dispatch('note.setContent', { docId: id, markdown: 'typed ' + ++n }), 100)
    }, docId)
    await sleep(4000)
    const during = JSON.parse(fs.readFileSync(file, 'utf8')).markdown
    await ev(t, () => clearInterval(globalThis.__typing))
    check(() => assert.match(during, /^typed \d+$/, 'nothing was saved while the note kept changing'))
    // its writes fail (a full disk), often enough that the next try is far off; then the quit hangs until the watchdog
    await ev(t, async (_e, [id, out]) => {
      globalThis.__fail.docs = true
      await globalThis.__swyr.dispatch('note.setContent', { docId: id, markdown: 'the last words' })
      for (let i = 0; i < 8; i++) await globalThis.__swyr.dispatch('data.export', { path: out })
    }, [docId, path.join(dir, 'export.json')])
    t.expectExit('killed')
    await ev(t, ({ app }) => {
      const emit = app.emit
      app.emit = function (name, ...args) {
        if (name !== 'will-quit') return emit.call(this, name, ...args)
        args[0]?.preventDefault?.()
        setTimeout(() => (globalThis.__fail.docs = false), 500)
        return true
      }
      setTimeout(() => app.quit(), 0)
    }).catch(() => undefined)
    await until(() => t.exit !== null, (v) => v, 'the end of the quit', 20000)
    check(() => assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).markdown, 'the last words', 'the last edit was lost'))
  } finally {
    await t.close().catch(() => undefined)
  }
})

// ===================================================================================== D3
await part('D3 typing and drawing in the pages without a pause is on disk within 3 s when swyr is killed', async () => {
  const dir = tmpDir('swyr-state49-d3-')
  const send = (t, prefix, events) =>
    ev(t, ({ webContents }, [p, l]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      for (const e of l) wc.sendInputEvent(e)
    }, [prefix, events])
  for (const kind of ['note', 'canvas']) {
    const t = await launch({ userData: dir })
    try {
      await firstWindow(t)
      const id = await t.dispatch(kind + '.new', {})
      const url = (await t.state()).items.find((i) => i.id === id).url
      const file = path.join(dir, 'documents', url.split('/').pop() + '.json')
      await until(() => pageJs(t, url, `Boolean(document.querySelector('${kind === 'note' ? '.ProseMirror' : '.excalidraw canvas'}'))`), (v) => v === true, kind, 20000)
      await sleep(1500)
      const click = (x, y) => [{ type: 'mouseDown', x, y, button: 'left', clickCount: 1 }, { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }]
      if (kind === 'canvas') {
        // a shape, then the arrow key moves it again and again
        await send(t, url, [...click(600, 500), { type: 'keyDown', keyCode: 'R' }, { type: 'char', keyCode: 'r' }, { type: 'keyUp', keyCode: 'R' }])
        await sleep(500)
        await send(t, url, [{ type: 'mouseDown', x: 400, y: 400, button: 'left', clickCount: 1 }, ...[1, 2, 3, 4, 5].map((k) => ({ type: 'mouseMove', x: 400 + k * 20, y: 400 + k * 15, button: 'left', modifiers: ['leftButtonDown'] })), { type: 'mouseUp', x: 500, y: 475, button: 'left', clickCount: 1 }])
      } else await pageJs(t, url, `document.querySelector('.ProseMirror').focus(), true`)
      // one key every 150 ms, sent from the app itself: never the pause either page saves after. A busy computer can
      // hold the app up longer than that, which would be a pause: then it types on until 7 s went by without one
      const keys = kind === 'note' ? [{ type: 'char', keyCode: 'a' }] : [{ type: 'keyDown', keyCode: 'Right' }, { type: 'keyUp', keyCode: 'Right' }]
      const sent = await ev(t, ({ webContents }, [p, l]) => new Promise((resolve) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        const all = []
        const begun = Date.now()
        let from = begun
        const timer = setInterval(() => {
          const at = Date.now()
          if (all.length && at - all.at(-1) >= 350) from = at
          for (const e of l) wc.sendInputEvent(e)
          all.push(at)
          if (at - from < 7000 && at - begun < 40000) return
          clearInterval(timer)
          resolve(all)
        }, 150)
      }), [url, keys])
      const steady = sent.filter((x) => x >= sent.at(-1) - 6900)
      const gap = Math.max(...steady.slice(1).map((x, i) => x - steady[i]))
      t.expectExit('killed')
      const end = Date.now()
      t.app.process().kill('SIGKILL')
      await until(() => t.exit !== null, Boolean, 'the end')
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
      const due = sent.filter((x) => x <= end - 3000).length
      console.log(`  ${kind}: ${sent.length} keys, widest gap ${gap} ms, ${due} due`)
      assert.ok(gap < 350, 'this computer was too busy for 7 s of steady typing')
      if (kind === 'note') assert.ok(doc.markdown.trim().length >= due, `${doc.markdown.trim().length} of ${due} letters are on disk`)
      else {
        const shape = (doc.elements ?? []).find((e) => e.type === 'rectangle' && !e.isDeleted)
        // it was drawn well over 3 s ago, and had moved since
        assert.ok(shape, 'the shape is not on disk')
        assert.ok(shape.version > due, `version ${shape.version} after ${due} moves`)
      }
    } catch (err) {
      missed.push(err) // the other page is still tried
    } finally {
      await t.close().catch(() => undefined)
    }
  }
})

// ===================================================================================== D4
await part('D4 a canvas save still waiting for its picture never replaces a newer one', async () => {
  const t = await launch({})
  try {
    await firstWindow(t)
    const id = await t.dispatch('canvas.new', {})
    const url = (await t.state()).items.find((i) => i.id === id).url
    const docId = url.split('/').pop()
    await until(() => pageJs(t, url, `Boolean(document.querySelector('.excalidraw canvas'))`), (v) => v === true, 'the board', 20000)
    await sleep(1800)
    // pictures are held back until the test lets the first one go
    await pageJs(t, url, `(() => { window.held = []; const own = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (cb, ...a) { own.call(this, (b) => window.held.push(() => cb(b)), ...a) } })(), true`)
    const draw = (x) =>
      ev(t, ({ webContents }, [p, x0]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode: type === 'char' ? 'r' : 'R' })
        wc.sendInputEvent({ type: 'mouseDown', x: x0, y: 400, button: 'left', clickCount: 1 })
        for (let k = 1; k <= 5; k++) wc.sendInputEvent({ type: 'mouseMove', x: x0 + k * 12, y: 400 + k * 12, button: 'left', modifiers: ['leftButtonDown'] })
        wc.sendInputEvent({ type: 'mouseUp', x: x0 + 60, y: 460, button: 'left', clickCount: 1 })
      }, [url, x])
    const shapes = async () => (await t.dispatch('canvas.getElements', { docId })).filter((e) => e.type === 'rectangle').length
    await ev(t, ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      wc.sendInputEvent({ type: 'mouseDown', x: 600, y: 600, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: 600, y: 600, button: 'left', clickCount: 1 })
    }, url)
    await draw(300)
    await until(() => pageJs(t, url, 'window.held.length'), (n) => n >= 1, 'the first save waits for its picture')
    await draw(500)
    await sleep(150)
    // the page is asked to save at once, as when its window closes
    await pageJs(t, url, `window.dispatchEvent(new CustomEvent('doc-updated', { detail: { docId: ${JSON.stringify(docId)}, kind: 'canvas', flush: true } })), true`)
    await until(shapes, (n) => n === 2, 'both shapes saved')
    await pageJs(t, url, 'window.held.shift()(), true')
    await sleep(700)
    assert.equal(await shapes(), 2, 'the older save came last and took a shape away')
  } finally {
    await t.close()
  }
})

// ===================================================================================== D2
await part('D2 only the page asked can say its last edit is saved; a page that dies holds nothing up', async () => {
  const t = await launch({})
  try {
    await firstWindow(t)
    await t.dispatch('tab.new', { url: 'swyr://library/' })
    await until(() => pageJs(t, 'swyr://library', `document.querySelector('#root')?.children.length > 0`), (v) => v === true, 'the Library')
    const noteWindow = async () => {
      const win = await t.dispatch('window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === win), 'the window')
      const id = await dispatchIn(t, win, 'note.new', {})
      const url = (await t.state()).items.find((i) => i.id === id).url
      await until(() => pageJs(t, url, `Boolean(document.querySelector('.note-prose'))`), (v) => v === true, 'the note')
      return { win, url }
    }
    const open = async (win) => (await t.state()).windows.some((w) => w.id === win)
    const one = await noteWindow()
    // an answer without a question
    const docId = one.url.split('/').pop()
    const unasked = await pageJs(t, one.url, invoke('document.flushed', { docId }))
    check(() => assert.notEqual(unasked, true, 'an answer nobody asked for counts'))
    // the page is made silent, its window closes, and the Library answers in its place
    await ev(t, ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const send = wc.send.bind(wc)
      wc.send = (c, d) => (d?.flush ? (globalThis.__asked = (globalThis.__asked ?? 0) + 1) : send(c, d))
    }, one.url)
    await ev(t, ({ BaseWindow }, id) => void BaseWindow.fromId(id).close(), one.win)
    await until(() => ev(t, () => globalThis.__asked ?? 0), (n) => n > 0, 'the page was asked', 3000)
    const other = await pageJs(t, 'swyr://library', invoke('document.flushed', { docId }))
    check(() => assert.notEqual(other, true, 'another page ended the wait for the note\'s last edit'))
    await until(() => open(one.win), (v) => !v, 'the window closed')
    // a page that dies while it is asked
    const two = await noteWindow()
    const lines = []
    t.app.process().stderr?.on('data', (d) => lines.push(String(d)))
    await ev(t, ({ webContents, BaseWindow }, [p, id]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const send = wc.send.bind(wc)
      wc.send = (c, d) => {
        if (!d?.flush) return send(c, d)
        setImmediate(() => wc.close())
      }
      BaseWindow.fromId(id).close()
    }, [two.url, two.win])
    await until(() => open(two.win), (v) => !v, 'the window with the dead page closed')
    assert.ok(!/uncaught|unhandled|has been destroyed/i.test(lines.join('')), lines.join('').slice(0, 400))
  } finally {
    await t.close()
  }
})

// ===================================================================================== I1, I2
const PAGES = ['newtab', 'settings', 'archive', 'library', 'extensions', 'history', 'styles', 'note', 'canvas', 'onboarding', 'error']
await part('I1 each internal page runs its own commands and no other page\'s', async () => {
  // every command named in a page's code is on that page's list
  const read = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => /\.tsx?$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n')
  const known = new Set([...read(path.join(repo, 'src/main')).matchAll(/\bregister\('([a-zA-Z.]+)'/g)].map((m) => m[1]))
  assert.ok(known.size > 100, 'commands found: ' + known.size)
  const uses = /const PAGE_USES[\s\S]*?\n}\n/.exec(fs.readFileSync(path.join(repo, 'src/main/ipc.ts'), 'utf8'))?.[0]
  assert.ok(uses, 'pages have no list of their own commands')
  const shared = { library: ['archive/ArchiveView.tsx'], extensions: ['settings/usePlatformPage.ts'] }
  for (const p of PAGES) {
    const listed = new Set([...(new RegExp(`\\n  ${p}: new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(uses)?.[1] ?? '').matchAll(/'([a-zA-Z.]+)'/g)].map((m) => m[1]))
    const code = [read(path.join(repo, 'src/renderer/pages', p)), ...(shared[p] ?? []).map((f) => fs.readFileSync(path.join(repo, 'src/renderer/pages', f), 'utf8'))].join('\n')
    const calls = new Set([...code.matchAll(/(?:invoke|run)(?:<[^(]*>)?\(\s*'([a-zA-Z.]+)'|command: '([a-zA-Z.]+)'|\['(import\.[a-z]+)'/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter((c) => known.has(c)))
    const missing = [...calls].filter((c) => !listed.has(c) && c !== 'link.openExternal')
    assert.deepEqual(missing, [], `${p} sends commands it may not run`)
    assert.ok(listed.size > 0, p + ' has a list')
  }
  const t = await launch({})
  try {
    await firstWindow(t)
    const go = async (url) => {
      await t.dispatch('tab.new', { url })
      await until(() => tabJs(t, `location.href.startsWith(${JSON.stringify(url)}) && document.querySelector('#root')?.children.length > 0`).catch(() => false), (v) => v === true, url)
    }
    const setting = async () => (await t.state()).settings.appearance
    await go('swyr://library')
    const changed = await tabJs(t, invoke('settings.set', { appearance: 'dark' }))
    check(() => assert.match(String(changed), /^refused/, 'the Library changed a setting'))
    assert.equal(await setting(), 'auto')
    const exported = await tabJs(t, invoke('data.export'))
    check(() => assert.match(String(exported), /^refused/))
    assert.ok(Array.isArray(await tabJs(t, invoke('documents.list'))), 'the Library lists documents')
    await go('swyr://settings')
    assert.equal((await tabJs(t, invoke('settings.set', { appearance: 'dark' })))?.appearance, 'dark', 'Settings changes a setting')
    const visits = await tabJs(t, invoke('history.query'))
    check(() => assert.match(String(visits), /^refused/, 'Settings read the history'))
    assert.ok(Array.isArray(await tabJs(t, invoke('shortcuts.list'))))
    await go('swyr://history')
    assert.ok(Array.isArray(await tabJs(t, invoke('history.query', { query: '' }))))
    await go('swyr://styles')
    assert.ok(Array.isArray(await tabJs(t, invoke('style.list'))))
    await go('swyr://extensions')
    assert.ok((await tabJs(t, invoke('platform.state')))?.extensions, 'Extensions reads its list')
    await go('swyr://archive')
    assert.match(String(await tabJs(t, invoke('settings.reset'))), /^refused/)
    await go('swyr://newtab')
    assert.equal(await tabJs(t, invoke('commandbar.open', { mode: 'new' })), true)
  } finally {
    await t.close()
  }
})

await part('I2 an internal file asked for by nobody is refused, and every internal page still loads', async () => {
  const t = await launch({})
  try {
    await firstWindow(t)
    for (const p of PAGES.filter((x) => x !== 'note' && x !== 'canvas')) {
      const id = await t.dispatch('tab.new', { url: 'swyr://' + p })
      await until(() => tabJs(t, `location.hostname === ${JSON.stringify(p)} && document.querySelector('#root')?.children.length > 0`).catch(() => false), (v) => v === true, 'swyr://' + p)
      await t.dispatch('tab.close', { id, force: true })
    }
    for (const kind of ['note', 'canvas']) {
      await t.dispatch(kind + '.new', {})
      await until(() => tabJs(t, `location.hostname === '${kind}' && Boolean(document.querySelector('${kind === 'note' ? '.note-prose' : '.excalidraw canvas'}'))`).catch(() => false), (v) => v === true, kind, 20000)
    }
    const file = fs.readdirSync(path.join(repo, 'out/renderer/assets')).find((f) => /^newtab-.*\.js$/.test(f))
    const get = (url) => ev(t, ({ session }, [p, u]) => session.fromPartition(p).fetch(u).then((r) => r.status, (e) => 'error ' + e.message), [t.partition, url])
    t.partition = await ev(t, () => globalThis.__swyr.activePartition())
    assert.equal(await get('swyr://newtab/'), 200, 'swyr itself loads a page')
    assert.equal(await get(`swyr://newtab/assets/${file}`), 403, 'a file was served to nobody the engine names')
    assert.equal(await get('swyr://nosuchpage/'), 404)
  } finally {
    await t.close()
  }
})

// ===================================================================================== S1, S2, S3
await part('S1 keeping one more copy of a damaged state file leaves five, the new one and the newest others', async () => {
  const dir = tmpDir('swyr-state49-s1-')
  const damaged = JSON.stringify(baseState()).slice(0, -9)
  write(dir, 'state.json', damaged)
  write(dir, 'state.json.backup', baseState())
  for (let i = 1; i <= 8; i++) write(dir, `state.json.corrupt-170000000000${i}`, 'copy ' + i)
  // it holds private entries and goes at the start: it takes no other copy's place
  write(dir, 'state.json.corrupt-1700000000009', '{"profiles":[{"id":"private_0123456789ab"')
  // made while the clock was ahead: its name is newer than the new copy's
  write(dir, 'state.json.corrupt-9900000000000', 'copy ahead')
  const others = ['state.json.corrupt-mine', 'state.json.corrupt-1700000000001.old', 'history/main.json.corrupt-1700000000001']
  for (const f of others) write(dir, f, 'not one of them')
  const t = await launch({ userData: dir })
  try {
    await firstWindow(t)
    const copies = fs.readdirSync(dir).filter((f) => /^state\.json\.corrupt-\d+$/.test(f)).sort()
    const text = (f) => fs.readFileSync(path.join(dir, f), 'utf8')
    assert.deepEqual(copies.map(text), ['copy 6', 'copy 7', 'copy 8', damaged, 'copy ahead'], copies.join(' '))
    for (const f of others) assert.equal(text(f), 'not one of them', f)
    assert.deepEqual(readState(dir, 'state.json.backup'), baseState(), 'the backup was changed')
    assert.ok((await t.state()).items.some((i) => i.id === 'open-tab'), 'the state was not restored')
    await until(() => fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), (x) => x !== damaged && Boolean(JSON.parse(x)), 'state.json written again')
  } finally {
    await t.close()
  }
})

await part('S2 a damaged state.json that could not be copied at first is copied later, and saving goes on', async () => {
  const dir = tmpDir('swyr-state49-s2-')
  const damaged = JSON.stringify(baseState()).slice(0, -9)
  write(dir, 'state.json', damaged)
  const t = await withEnv({ STATE49_FAIL_CORRUPT: '1' }, () => launch({ userData: dir, require: [failing] }))
  try {
    await firstWindow(t)
    await sleep(1500)
    assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), damaged, 'the only copy was overwritten')
    check(() => assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-')), [], 'a copy cut off half way was left'))
    await ev(t, () => (globalThis.__fail.corrupt = false))
    await t.dispatch('settings.set', { spacesEnabled: true })
    await t.dispatch('space.new', { name: 'Made later' })
    await until(() => fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), (x) => x.includes('Made later'), 'the state is saved', 20000)
    const copies = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'))
    assert.deepEqual(copies.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), [damaged], 'the damaged file was kept')
  } finally {
    await t.close()
  }
})

await part('S3 an unknown partition is the profile\'s own default; a deleted profile\'s cookie copy goes', async () => {
  const dir = tmpDir('swyr-state49-s3-')
  const st = baseState()
  st.profiles.push({ id: 'odd', name: 'odd', partition: 'persist:../outside', createdAt: now }, { id: 'memory', name: 'memory', partition: 'custom-thing', createdAt: now }, { id: 'renamed', name: 'renamed', partition: 'persist:older-name', createdAt: now })
  write(dir, 'state.json', st)
  const copy = path.join(dir, 'Partitions/profile-other/swyr-session-cookies.bin')
  write(dir, 'Partitions/profile-other/swyr-session-cookies.bin', '{}')
  const t = await launch({ userData: dir })
  try {
    const s = await firstWindow(t)
    const part = Object.fromEntries(s.profiles.map((p) => [p.id, p.partition]))
    assert.deepEqual(part, { main: 'persist:profile-main', other: 'persist:profile-other', odd: 'persist:profile-odd', memory: 'persist:profile-memory', renamed: 'persist:older-name' })
    assert.ok(fs.existsSync(copy), 'the cookie copy is there: the profile was not opened')
    assert.equal(await t.dispatch('profile.delete', { id: 'other' }), 'main')
    await until(() => fs.existsSync(copy), (v) => !v, 'the deleted profile\'s cookie copy to go')
  } finally {
    await t.close()
  }
})

// ===================================================================================== T1
await part('T1 toString\'s own error has the engine\'s stack', async () => {
  const t = await launch({})
  try {
    await firstWindow(t)
    const id = await t.dispatch('tab.new', { url: A('/frame') })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'frame', 'the page')
    // a frame's own Function.prototype.toString is the engine's: the same calls through both, shallow and deep
    const r = await tabJs(t, `(() => {
      const probe = (W, x, depth) => { if (depth) return probe(W, x, depth - 1); try { W.Function.prototype.toString.call(x) } catch (e) { return [e.name, e.message, ...e.stack.split('\\n').slice(1)].map((l) => l.replace(/:\\d+:\\d+/, '')) } return null }
      const frame = document.getElementById('f').contentWindow
      const all = (W) => [{}, null, 1, 'x'].flatMap((x) => [0, 30].map((d) => probe(W, x, d)))
      const limit = Error.stackTraceLimit
      return { ours: all(window), engine: all(frame), limit, after: Error.stackTraceLimit, plain: Function.prototype.toString.call(Function.prototype.toString) }
    })()`)
    assert.deepEqual(r.ours, r.engine)
    assert.ok(r.engine[0], 'the engine throws')
    assert.equal(r.after, r.limit)
    assert.equal(r.plain, 'function toString() { [native code] }')
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log(`state49: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('state49 e2e passed')
process.exit(0)
