// Privacy and safety checks (BUGS.md rows 480 to 487), in hidden launches with temporary profiles and local pages only.
//   S1  a state.json holding a private window's entries: the backup made at load and the file itself are free of them
//   S1b only entries marked private are taken out: an empty, missing or unknown partition is a regular profile
//   S1c a damaged state.json holding private entries is kept as a copy without them, and the backup is refreshed
//   S2  an IPC handler failing on a private window's page logs the handler and the kind of error only; a regular
//       window's page is logged as before
//   S3  macOS files that run code ask first, whatever the case and with dots or spaces at the end of the name
//   S4  two downloads of the same name started together get two files
//   S5  a certificate request that waited for its tab is dropped when the tab went to another origin meanwhile
//   S6  closing a window whose page asks to stay: a second close after 3 s closes it; a question that never appears
//       lets it close after 5 s
//   S7  closing a window with three hung pages waits for them together (under 6 s)
//   S8  a sidebar import counts the tabs it leaves out for their address
// SAFE3_ONLY=S1[,S2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { isDangerousDownload } from '../src/main/security/urlPolicy.ts'
import { parseSidebar, summarize } from '../src/main/import/ArcImport.ts'
import { isPrivateProfile, purgePrivateEntries } from '../src/main/state/privateEntries.ts'

watchdog('safe3', 12)
const only = (process.env.SAFE3_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('safe3:', name)
  try {
    await fn()
    console.log('safe3: PASS', name)
  } catch (err) {
    console.log('safe3: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

// ----- local pages
/** downloads of /dl/same.bin wait until two have started, then each gets its own body */
const held = []
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  if (url.startsWith('/dl/same.bin')) {
    const body = /n=(\w+)/.exec(url)?.[1] ?? 'x'
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="same.bin"', 'content-length': String(body.length + 1) })
    res.write(body[0])
    held.push(() => res.end(body.slice(1) + '\n'))
    if (held.length >= 2) setTimeout(() => held.splice(0).forEach((f) => f()), 800)
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (url.startsWith('/hostile')) return res.end(`<!doctype html><title>Hostile</title><p>stay</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  // a page that stops answering when told to (window.hang()), with a frame of its own site
  if (url.startsWith('/hang')) return res.end(`<!doctype html><title>Hang</title><p>hang</p><iframe src="/plain"></iframe><script>window.hang = () => setTimeout(() => { for (;;) {} }, 300)</script>`)
  const name = url.replace(/[^a-z0-9]/gi, '')
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
// both address families: the pages of S7 are on three origins (127.0.0.1, localhost, [::1])
await new Promise((r) => server.listen(0, '::', r))
const port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`
const L = (p) => `http://localhost:${port}${p}`

const ev = (t, fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (t, id, command, payload) => ev(t, (_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const click = (t, id) =>
  ev(t, (_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), id)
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
/** a new window showing url, with a click in its page; resolves its id */
async function windowWith(t, url, title) {
  const id = await t.dispatch('window.new', {})
  await t.waitFor((s) => s.windows.some((w) => w.id === id), 'window ' + id)
  const tab = await dispatchIn(t, id, 'tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === title, 'page ' + title, 15000)
  await sleep(500)
  await click(t, id)
  await sleep(300)
  return { id, tab }
}
const windowOpen = async (t, id) => (await t.state()).windows.some((w) => w.id === id)
const closeWindow = (t, id) => ev(t, ({ BaseWindow }, w) => void BaseWindow.fromId(w)?.close(), id)

// ===================================================================================== S1
await part('S1 the backup made at load and state.json hold nothing of a private window', async () => {
  const dir = tmpDir('swyr-safe3-s1-')
  const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
  const now = Date.now()
  const tab = (id, profileId, spaceId, url) => ({ id, kind: 'tab', profileId, spaceId, parentId: null, section: 'today', order: 0, url, title: url, customTitle: null, pinnedUrl: null, favicon: null, createdAt: now, lastActiveAt: now })
  const state = {
    schemaVersion: 1,
    profiles: [
      { id: 'prof-main', name: 'Personal', partition: 'persist:profile-prof-main', createdAt: now },
      { id: 'private-old', name: 'Private', partition: 'incognito-1', createdAt: now, incognito: true },
      // an older build's private profile with its flag lost: its partition is never on disk
      { id: 'private-flagless', name: 'Private', partition: 'incognito-2', createdAt: now }
    ],
    spaces: [
      { id: 'space-main', name: 'Personal', icon: 'home', profileId: 'prof-main', order: 0, theme },
      { id: 'space-private', name: 'Private', icon: 'home', profileId: 'private-old', order: 1, theme, incognito: true },
      { id: 'space-flagless', name: 'Private', icon: 'home', profileId: 'private-flagless', order: 2, theme }
    ],
    items: [
      tab('tab-main', 'prof-main', 'space-main', A('/regular-page')),
      tab('tab-private', 'private-old', 'space-private', A('/secret-private-tab')),
      tab('tab-flagless', 'private-flagless', 'space-flagless', A('/secret-flagless-tab')),
      // a regular profile's tab left on a private space
      tab('tab-on-private-space', 'prof-main', 'space-private', A('/secret-on-private-space'))
    ],
    archive: [{ id: 'arch-private', item: tab('arch-tab', 'private-old', 'space-private', A('/secret-archived')), archivedAt: now, reason: 'closed' }],
    settings: {},
    styles: []
  }
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
  const t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length >= 1, 'window')
    const backup = fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8')
    assert.ok(!/secret|private-old|private-flagless|space-private|incognito/.test(backup), 'the backup kept private entries: ' + backup.slice(0, 600))
    assert.match(backup, /regular-page/, 'the backup lost the regular tab')
    const file = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
    assert.ok(!/secret|private-old|private-flagless|incognito-/.test(file), 'state.json kept private entries: ' + file.slice(0, 600))
    const s = await t.state()
    assert.ok(s.items.some((i) => i.id === 'tab-main'), 'the regular tab was lost')
    assert.ok(!s.items.some((i) => /secret/.test(i.url)), 'a private tab was loaded: ' + JSON.stringify(s.items.map((i) => i.url)))
    assert.ok(!s.spaces.some((x) => x.id === 'space-private' || x.id === 'space-flagless'), 'a private space was loaded')
  } finally {
    await t.close()
  }
})

/** a state file: a regular profile for each given partition (undefined: none), each with a space, tab, archive entry and bookmark */
function regularProfiles(parts) {
  const theme = { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' }
  const now = Date.now()
  const tab = (id, profileId, spaceId, url) => ({ id, kind: 'tab', profileId, spaceId, parentId: null, section: 'today', order: 0, url, title: url, customTitle: null, pinnedUrl: null, favicon: null, createdAt: now, lastActiveAt: now })
  const s = { schemaVersion: 1, profiles: [], spaces: [], items: [], archive: [], bookmarks: [], settings: {}, styles: [] }
  parts.forEach((part, i) => {
    const id = `reg${i}`
    s.profiles.push({ id, name: `Regular ${i}`, ...(part === undefined ? {} : { partition: part }), createdAt: now })
    s.spaces.push({ id: `space-${id}`, name: `Space ${i}`, icon: 'home', profileId: id, order: i, theme })
    s.items.push(tab(`tab-${id}`, id, `space-${id}`, A(`/keep-${id}`)))
    s.archive.push({ id: `arch-${id}`, item: tab(`archtab-${id}`, id, `space-${id}`, A(`/keep-arch-${id}`)), archivedAt: now, reason: 'closed' })
    s.bookmarks.push({ id: `bm-${id}`, url: A(`/keep-bm-${id}`), profileId: id, title: 'bm', folder: '' })
  })
  return s
}

await part('S1b only entries marked private go: an empty, missing or unknown partition is a regular profile', async () => {
  // the rule itself
  for (const p of [{ id: 'a', partition: '' }, { id: 'b' }, { id: 'c', partition: 'custom-thing' }, { id: 'd', partition: 'incognito-' }, { id: 'e', partition: 'xincognito-1' }, { id: 'f', incognito: 'yes' }])
    assert.equal(isPrivateProfile(p), false, JSON.stringify(p))
  for (const p of [{ id: 'g', incognito: true, partition: 'persist:profile-g' }, { id: 'h', partition: 'incognito-12' }]) assert.equal(isPrivateProfile(p), true, JSON.stringify(p))
  // a wider rule asked for at the point of deletion still takes only entries marked private
  const st = regularProfiles(['', undefined, 'custom-thing'])
  st.profiles.push({ id: 'priv', name: 'Private', partition: 'incognito-4', incognito: true })
  st.spaces.push({ id: 'space-priv', name: 'Private', profileId: 'priv', incognito: true })
  st.items.push({ id: 'tab-priv', profileId: 'priv', spaceId: 'space-priv' })
  const n = purgePrivateEntries(st, () => true)
  assert.equal(n, 3, 'removed: ' + n)
  assert.deepEqual(st.profiles.map((p) => p.id), ['reg0', 'reg1', 'reg2'])
  assert.equal(st.items.length, 3)
  assert.equal(st.archive.length, 3)
  assert.equal(st.bookmarks.length, 3)
  // a launch on such a file keeps everything, and the backup is the file as it was
  const dir = tmpDir('swyr-safe3-s1b-')
  const text = JSON.stringify(regularProfiles(['', undefined, 'custom-thing']))
  fs.writeFileSync(path.join(dir, 'state.json'), text)
  const t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((s) => s.windows?.length >= 1, 'window')
    assert.deepEqual(s.profiles.map((p) => p.id).sort(), ['reg0', 'reg1', 'reg2'], 'a regular profile was taken out')
    for (const i of [0, 1, 2]) {
      assert.ok(s.spaces.some((x) => x.id === `space-reg${i}`), `space of reg${i}`)
      assert.ok(s.items.some((x) => x.id === `tab-reg${i}`), `tab of reg${i}`)
      assert.ok(s.archive.some((x) => x.id === `arch-reg${i}`), `archive entry of reg${i}`)
      assert.ok((s.bookmarks ?? []).some((x) => x.id === `bm-reg${i}`), `bookmark of reg${i}`)
    }
    assert.equal(s.profiles.find((p) => p.id === 'reg0').partition, 'persist:profile-reg0', 'an empty partition is the default one')
    assert.equal(fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8'), text, 'the backup is not the file as it was')
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt')).length, 0)
  } finally {
    await t.close()
  }
})

await part('S1c a damaged file with private entries: the kept copy and the backup hold none of them', async () => {
  const dir = tmpDir('swyr-safe3-s1c-')
  const st = regularProfiles(['persist:profile-reg0'])
  st.profiles.push({ id: 'priv', name: 'Private', partition: 'incognito-2', incognito: true })
  st.spaces.push({ id: 'space-priv', name: 'Private', icon: 'home', profileId: 'priv', order: 5, theme: st.spaces[0].theme, incognito: true })
  st.items.push({ ...st.items[0], id: 'tab-priv', profileId: 'priv', spaceId: 'space-priv', url: A('/secret-damaged-private') })
  // a damaged entry: a tab with no id
  st.items.push({ kind: 'tab', profileId: 'reg0', section: 'today' })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st))
  fs.writeFileSync(path.join(dir, 'state.json.backup'), JSON.stringify(st))
  const t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((s) => s.windows?.length >= 1, 'window')
    assert.ok(s.items.some((i) => i.id === 'tab-reg0'), 'the regular tab was lost')
    const corrupt = fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt'))
    assert.equal(corrupt.length, 1, 'the damaged file was not kept: ' + fs.readdirSync(dir))
    const kept = fs.readFileSync(path.join(dir, corrupt[0]), 'utf8')
    assert.ok(!/secret|incognito-2|space-priv/.test(kept), 'the kept copy holds private entries: ' + kept.slice(0, 400))
    assert.match(kept, /keep-reg0/, 'the kept copy lost the regular tab')
    assert.ok(kept.includes('"section":"today"}') || /"profileId":"reg0","section":"today"/.test(kept), 'the kept copy lost the damaged entry')
    const backup = fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8')
    assert.ok(!/secret|incognito-2|space-priv/.test(backup), 'the backup holds private entries')
    assert.ok(!/secret|incognito-2/.test(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), 'state.json holds private entries')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S2
await part('S2 an IPC handler failing for a private page logs no message; a regular page as before', async () => {
  const logDir = tmpDir('swyr-safe3-s2log-')
  const saved = { ...process.env }
  Object.assign(process.env, { SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: logDir })
  const t = await launch({})
  process.env = saved
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const priv = await t.dispatch('window.newIncognito', { url: A('/s2-private') })
    await t.waitFor((s) => s.windows.some((w) => w.id === priv), 'the private window')
    await t.dispatch('tab.new', { url: A('/s2-regular') })
    const fail = (prefix, secret) =>
      ev(
        t,
        ({ ipcMain, webContents }, [p, text]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
          if (!wc) return false
          const bad = {
            get camera() {
              throw new TypeError(text)
            }
          }
          ipcMain.emit('swyr:capture', { sender: wc, senderFrame: wc.mainFrame }, bad)
          return true
        },
        [prefix, secret]
      )
    await until(() => fail(A('/s2-private'), 'Secret Private Title at private-page.example.com'), (x) => x === true, 'the private page')
    await until(() => fail(A('/s2-regular'), 'Regular Title failed'), (x) => x === true, 'the regular page')
    const file = path.join(logDir, 'errors.jsonl')
    const lines = await until(
      () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
      (l) => l.filter((x) => x.reason === 'IPC handler for swyr:capture').length >= 2,
      'two log lines'
    )
    const ipc = lines.filter((x) => x.reason === 'IPC handler for swyr:capture')
    const p = ipc.find((x) => x.private)
    assert.ok(p, 'no private line: ' + JSON.stringify(ipc))
    assert.ok(!JSON.stringify(p).includes('Secret') && !('message' in p) && !('stack' in p), 'the private line kept the error text: ' + JSON.stringify(p))
    assert.equal(p.name, 'TypeError', 'the kind of error')
    const r = ipc.find((x) => !x.private)
    assert.ok(r, 'no regular line: ' + JSON.stringify(ipc))
    assert.equal(r.message, 'Regular Title failed', 'a regular page keeps its message: ' + JSON.stringify(r))
    assert.ok(r.stack, 'a regular page keeps its stack')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S3
await part('S3 macOS files that run code ask first, whatever the case and the dots or spaces after the name', async () => {
  const kinds = ['shortcut', 'service', 'xip', 'saver', 'plugin', 'dylib', 'workflow', 'action', 'prefPane', 'qlgenerator', 'mdimporter', 'scpt', 'scptd', 'applescript', 'jxa', 'command', 'tool', 'terminal', 'inetloc', 'fileloc', 'pkg', 'mpkg', 'dmg', 'app', 'jar', 'sh']
  for (const k of kinds) {
    assert.equal(isDangerousDownload(`thing.${k}`), true, k)
    assert.equal(isDangerousDownload(`THING.${k.toUpperCase()}`), true, k + ' upper case')
    assert.equal(isDangerousDownload(`thing.${k}.`), true, k + ' with a dot after')
    assert.equal(isDangerousDownload(`thing.${k} . . `), true, k + ' with dots and spaces after')
  }
  for (const f of ['report.pdf', 'photo.png', 'notes.txt', 'archive.zip', 'servicenotes.txt', 'apple.dmgx', 'plugin.txt.', 'mydylib']) assert.equal(isDangerousDownload(f), false, f)
})

// ===================================================================================== S4
await part('S4 two downloads of the same name started together get two files', async () => {
  const dir = tmpDir('swyr-safe3-s4dl-')
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir })
    await t.waitFor((s) => s.settings.downloadDirectory === dir, 'the downloads folder')
    await t.dispatch('tab.new', { url: A('/s4') })
    await sleep(800)
    held.length = 0
    const started = await ev(
      t,
      ({ webContents }, [p, a, b]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        if (!wc) return false
        wc.downloadURL(a)
        wc.downloadURL(b)
        return true
      },
      [A('/s4'), A('/dl/same.bin?n=one'), A('/dl/same.bin?n=two')]
    )
    assert.equal(started, true)
    const s = await t.waitFor((s) => (s.downloads ?? []).filter((d) => d.url.includes('/dl/same.bin') && d.state === 'completed').length === 2, 'both downloads', 20000)
    const dl = s.downloads.filter((d) => d.url.includes('/dl/same.bin'))
    assert.notEqual(dl[0].path, dl[1].path, 'both downloads were given the same file: ' + JSON.stringify(dl.map((d) => d.path)))
    const bodies = dl.map((d) => fs.readFileSync(d.path, 'utf8').trim()).sort()
    assert.deepEqual(bodies, ['one', 'two'], 'one download replaced the other')
    assert.ok(dl.every((d) => path.dirname(d.path) === dir), 'a file left the downloads folder')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S5
await part('S5 a waiting certificate request is dropped when its tab went to another origin', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const emit = (a) =>
      ev(
        t,
        ({ app, webContents }, x) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(x.prefix))
          if (!wc) return false
          const cert = (i) => ({
            data: '',
            fingerprint: `sha256/safe3-${i}`,
            serialNumber: String(i),
            subjectName: `Person ${i}`,
            issuerName: 'Test CA',
            validStart: 0,
            validExpiry: 2000000000,
            subject: { commonName: `Person ${i}`, organizations: [], organizationUnits: [], locality: '', state: '', country: '' },
            issuer: { commonName: 'Test CA', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
          })
          globalThis.__safe3Certs ??= {}
          globalThis.__safe3Tabs ??= {}
          globalThis.__safe3Tabs[x.key] = wc.id
          const slot = (globalThis.__safe3Certs[x.key] = { called: false, picked: null })
          app.emit('select-client-certificate', { preventDefault() {} }, wc, x.url, [cert(1), cert(2)], (c) => {
            slot.called = true
            slot.picked = c ? c.fingerprint : null
          })
          return true
        },
        a
      )
    const result = (key) => ev(t, (_e, k) => globalThis.__safe3Certs[k], key)
    const log = () => ev(t, () => globalThis.__swyr.clientCertLog())
    const answers = (l) => ev(t, (_e, x) => globalThis.__swyr.clientCertAnswers(x), l)
    const open = async (url, title) => {
      const id = await t.dispatch('tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title, title)
      return id
    }
    // control: the tab still on its site when it comes to the front is asked
    const keep = await open(L('/certkeep'), 'certkeep')
    await open(A('/front1'), 'front1')
    await answers([0])
    assert.ok(await emit({ key: 'keep', prefix: L('/certkeep'), url: `https://localhost:${port}/` }))
    await sleep(800)
    assert.equal((await result('keep')).called, false, 'a background tab was asked over the tab in front')
    await t.dispatch('tab.activate', { id: keep })
    assert.deepEqual(await until(() => result('keep'), (r) => r.called, 'the kept request'), { called: true, picked: 'sha256/safe3-1' })
    // the tab goes to another origin while its request waits: nothing is asked or sent
    const moved = await open(L('/certmove'), 'certmove')
    await open(A('/front2'), 'front2')
    await answers([0])
    const n0 = (await log()).length
    // another host of the same site (the first host's answer is remembered and would be sent without waiting)
    assert.ok(await emit({ key: 'move', prefix: L('/certmove'), url: 'https://localhost:1/' }))
    await sleep(500)
    await ev(t, ({ webContents }, [k, u]) => void webContents.fromId(globalThis.__safe3Tabs[k]).loadURL(u).catch(() => undefined), ['move', A('/elsewhere')])
    await t.waitFor((s) => s.items.find((i) => i.id === moved)?.title === 'elsewhere', 'the tab on another origin')
    assert.equal((await result('move')).called, false)
    await t.dispatch('tab.activate', { id: moved })
    const r = await until(() => result('move'), (x) => x.called, 'the moved request')
    assert.deepEqual(r, { called: true, picked: null }, 'a certificate was sent for the site the tab left')
    const l = (await log()).slice(n0)
    assert.ok(l.length === 1 && l[0].how === 'refused' && !l[0].sheet, 'a sheet was shown for the site the tab left: ' + JSON.stringify(l))
  } finally {
    await t.close()
  }
})

// ===================================================================================== S6
await part('S6 closing again after 3 s closes a window whose page asks to stay; an unshown question lets it close', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // a question that stays unanswered
    let w = await windowWith(t, A('/hostile?s6a'), 'Hostile')
    await ev(t, () => globalThis.__swyr.leaveAnswers(['none']))
    const n0 = (await ev(t, () => globalThis.__swyr.leaveLog())).length
    await closeWindow(t, w.id)
    await sleep(1200)
    assert.equal(await windowOpen(t, w.id), true, 'the window closed without an answer')
    await closeWindow(t, w.id)
    await sleep(800)
    assert.equal(await windowOpen(t, w.id), true, 'a second close within 3 s of the question closed the window')
    await sleep(2500)
    const t0 = Date.now()
    await closeWindow(t, w.id)
    await t.waitFor((s) => !s.windows.some((x) => x.id === w.id), 'the window closed by the close after 3 s', 4000)
    console.log('safe3: the close after 3 s took', Date.now() - t0, 'ms')
    const log = (await ev(t, () => globalThis.__swyr.leaveLog())).slice(n0)
    assert.ok(log.some((x) => x.why === 'closed again while asking'), 'log: ' + JSON.stringify(log))
    // a question that never reaches the screen
    w = await windowWith(t, A('/hostile?s6b'), 'Hostile')
    await ev(t, () => {
      globalThis.__swyr.leaveAnswers(['none'])
      globalThis.__swyrLeaveTest.unshown = 1
    })
    const t1 = Date.now()
    await closeWindow(t, w.id)
    await t.waitFor((s) => !s.windows.some((x) => x.id === w.id), 'the window closed when its question never appeared', 12000)
    const took = Date.now() - t1
    console.log('safe3: the unshown question let the window close after', took, 'ms')
    assert.ok(took >= 4500, 'the window closed before the 5 s limit: ' + took)
  } finally {
    await t.close()
  }
})

// ===================================================================================== S7
await part('S7 closing a window with three hung pages waits for them together', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const id = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.some((w) => w.id === id), 'window')
    const urls = [A('/hang?a'), L('/hang?b'), `http://[::1]:${port}/hang?c`]
    const ids = []
    for (const url of urls) {
      const tab = await dispatchIn(t, id, 'tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'Hang', 'hang page ' + url, 15000)
      await sleep(400)
      await click(t, id)
      await sleep(200)
      ids.push(tab)
    }
    // all three stop answering
    await ev(
      t,
      ({ webContents }, list) => {
        for (const u of list) {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
          void wc?.executeJavaScript('window.hang(); 1').catch(() => undefined)
        }
      },
      urls
    )
    await sleep(1000)
    const t0 = Date.now()
    await closeWindow(t, id)
    await t.waitFor((s) => !s.windows.some((w) => w.id === id), 'the window closed', 30000)
    const took = Date.now() - t0
    console.log('safe3: closing the window with three hung pages took', took, 'ms')
    assert.ok(took < 6000, 'closing waited for the hung pages one after another: ' + took + ' ms')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S8
await part('S8 a sidebar import counts the tabs it leaves out for their address', async () => {
  const tabItem = (id, parentID, url) => [id, { id, parentID, title: id, data: { tab: { savedTitle: id, savedURL: url } } }]
  const raw = {
    sidebar: {
      containers: [
        { global: {} },
        {
          spaces: ['s', { id: 's', title: 'Work', newContainerIDs: [{ pinned: {} }, 'p', { unpinned: {} }, 'u'] }],
          items: [
            'p',
            { id: 'p', childrenIds: ['ok1', 'bad1', 'bad2'] },
            'u',
            { id: 'u', childrenIds: ['ok2', 'bad3'] },
            ...tabItem('ok1', 'p', 'https://example.com/a'),
            ...tabItem('bad1', 'p', 'javascript:alert(1)'),
            ...tabItem('bad2', 'p', 'data:text/html,hi'),
            ...tabItem('ok2', 'u', 'https://example.com/b'),
            ...tabItem('bad3', 'u', 'chrome://settings')
          ]
        }
      ]
    }
  }
  const sb = parseSidebar(raw)
  const sum = summarize(sb)
  assert.equal(sum.pinned, 1)
  assert.equal(sum.today, 1)
  assert.equal(sum.skipped, 3, 'skipped tabs are counted: ' + JSON.stringify(sum))
  // nothing left out: no count at all
  const clean = summarize(parseSidebar({ sidebar: { containers: [{ global: {} }, { spaces: ['s', { id: 's', newContainerIDs: [{ pinned: {} }, 'p'] }], items: ['p', { id: 'p', childrenIds: ['ok'] }, ...tabItem('ok', 'p', 'https://example.com/')] }] } }))
  assert.equal('skipped' in clean, false)
  // the import result the settings page shows
  const dir = tmpDir('swyr-safe3-s8-')
  const file = path.join(dir, 'sidebar.json')
  fs.writeFileSync(file, JSON.stringify(raw))
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const dry = await t.dispatch('import.arc', { path: file, dryRun: true })
    assert.equal(dry.skipped, 3, 'the import result: ' + JSON.stringify(dry))
    const real = await t.dispatch('import.arc', { path: file })
    assert.equal(real.skipped, 3)
    const s = await t.state()
    assert.ok(!s.items.some((i) => /^(javascript|data|chrome):/.test(i.url ?? '')), 'a refused address was imported')
  } finally {
    await t.close()
  }
  // the settings page's text for it
  const pane = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../src/renderer/pages/settings/ImportPane.tsx'), 'utf8')
  assert.match(pane, /could not be imported/, 'the settings page does not show the count')
})

server.close()
if (failures.length) {
  console.log(`safe3: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('safe3: all passed')
