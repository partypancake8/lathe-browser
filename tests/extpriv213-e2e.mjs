// What an extension of a regular window gets for private windows, and for the windows of another profile: the answer an
// id that names nothing gets. One hidden launch, a local server, and three made-up extensions (an mv3 one with
// permissions and sites, called through its service worker; one with neither; an mv2 one with an event page).
//   E1  windows.create with incognito: true opens the address in a private window: no regular window or tab more, and
//       nothing in the history
//   E2  that call is answered with null, and the events and queries checked after it do not name the window or its page,
//       its close included; the same listeners hear of a regular window made after it
//   E3  an address refused without incognito is refused with it, and opens nothing; so are two addresses, an address of
//       the extension itself, which a private window cannot load, and an incognito that is a word
//   E4  tabs.move to a private window or another profile's
//   E5  tabGroups.move to them
//   E6  tabs.captureVisibleTab of them, with and without the permission for the page
//   E7  tabs.sendMessage, scripting.executeScript and tabs.executeScript to a private tab, and none runs in its page
//   E8  an extension whose profile has no space opens no private window, as it opens no regular one
//   E9  sidePanel.open for a window it does not see
// A call that names no window or tab, or the current or last focused window, means the window used last of those the
// extension can see. F1 to F6 compare which window is meant: each call is made with a private window in front and with
// another profile's, and answers as with the extension's own window in front. No window has the real focus here, so what
// a call does or answers according to whether that window has the focus (the background tab of tabs.create, a change of
// state by windows.update, the focused field of a window) is not compared.
//   F1  tabs.captureVisibleTab
//   F2  tabs.highlight, tabs.move, tabGroups.move, tabGroups.query, tabs.detectLanguage
//   F3  tabs.query
//   F4  the zoom calls
//   F5  windows.getCurrent, getLastFocused, get and update, and tabs.getCurrent, update and getAllInWindow
//   F6  tabs.create, the tabs.query after it, and the window in use after windows.create
//   F7  windows.onFocusChanged and tabs.onActivated
//   G1  windows.create without incognito, and with false, still opens a regular window
//   G2  tabs.move and tabGroups.move in the extension's own window still work, by its id and as the current one
//   G3  a move to another window of the same profile still says that a tab stays in its window
//   G4  tabs.captureVisibleTab of its own window still gives a picture, by its id and as the current one
//   G5  the three calls of E7 still work on a regular tab
// Which window is in use is set by the window's own focus event, sent by the test: no window takes the real focus.
// EXTPRIV213_ONLY=E1,G2 runs only those steps; every step runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('extpriv213', 5)

const only = (process.env.EXTPRIV213_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('extpriv213: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('extpriv213: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
  }
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout waiting for ' + label)
    await sleep(100)
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>page ${pathname}</title><body>page ${pathname}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`

// ----- the extensions: a background that makes the call it is sent and keeps the events it hears
const work = tmpDir('swyr-extpriv213-')
const BACKGROUND = `
const heard = []
for (const [ns, names] of Object.entries({
  windows: ['onCreated', 'onRemoved', 'onFocusChanged', 'onBoundsChanged'],
  tabs: ['onCreated', 'onUpdated', 'onActivated', 'onRemoved', 'onMoved', 'onHighlighted'],
  webNavigation: ['onBeforeNavigate', 'onCommitted', 'onCompleted', 'onCreatedNavigationTarget']
})) for (const n of names) chrome[ns]?.[n]?.addListener((...a) => void heard.push([ns + '.' + n, ...a]))
const mark = () => { document.documentElement.dataset.ran = 'yes'; return document.title }
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (m.type !== 'run') return false
  const answer = (v) => reply(JSON.stringify(v))
  if (m.path === 'heard') return answer({ ok: heard })
  if (m.path === 'hello') return answer({ ok: true })
  const args = m.path === 'scripting.executeScript' ? [{ ...m.args[0], func: mark }] : m.args
  const [ns, name] = m.path.split('.')
  if (chrome.runtime.getManifest().manifest_version === 2) {
    chrome[ns][name](...args, (r) => answer(chrome.runtime.lastError ? { err: chrome.runtime.lastError.message } : { ok: r === undefined ? 'nothing' : r }))
    return true
  }
  Promise.resolve().then(() => chrome[ns][name](...args)).then((r) => answer({ ok: r === undefined ? 'nothing' : r }), (e) => answer({ err: String(e?.message ?? e) }))
  return true
})
`
const CONTENT = `chrome.runtime.onMessage.addListener((m, _s, reply) => { document.documentElement.dataset.told = 'yes'; reply('told ' + document.title) })`
const SITES = ['http://127.0.0.1/*']
const scripts = [{ matches: SITES, js: ['content.js'] }]
for (const [dir, manifest] of Object.entries({
  main: { manifest_version: 3, permissions: ['tabs', 'tabGroups', 'scripting', 'webNavigation', 'sidePanel'], host_permissions: ['<all_urls>'], background: { service_worker: 'bg.js' }, content_scripts: scripts },
  bare: { manifest_version: 3, background: { service_worker: 'bg.js' } },
  old: { manifest_version: 2, permissions: ['tabs', '<all_urls>'], background: { scripts: ['bg.js'], persistent: false } }
})) {
  fs.mkdirSync(path.join(work, dir))
  const write = (name, text) => fs.writeFileSync(path.join(work, dir, name), text)
  write('manifest.json', JSON.stringify({ name: `extpriv213 ${dir}`, version: '1.0', ...manifest }))
  write('bg.js', BACKGROUND)
  write('content.js', CONTENT)
  write('driver.html', '<!doctype html><title>driver</title>')
}

// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host
const names = path.join(work, 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\n`)
delete process.env.SWYR_TEST_HOST_RULES
const t = await launch({ require: [names] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inWindow = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
/** the window counts as the one in use, by its focus event alone */
const use = (id) => ev(({ BaseWindow }, i) => void BaseWindow.fromId(i).emit('focus'), id)

/** a call made by an extension's background: { ok } or { err } */
const call = async (ext, name, ...args) =>
  JSON.parse(await ev((_e, [x, m]) => globalThis.__drivers[x].webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`), [ext, { type: 'run', path: name, args }]))
const ok = (r, what) => {
  assert.ok('ok' in r, `${what}: ${JSON.stringify(r)}`)
  return r.ok
}
/** the error with its numbers masked: one id cannot be told from another */
const masked = (r, what) => {
  assert.equal(typeof r.err, 'string', `${what} should be refused: ${JSON.stringify(r).slice(0, 200)}`)
  return r.err.replace(/-?\d+/g, 'N')
}
const MISSING = 987654
const tabAt = (url) => until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading())?.id, url), url)
const inPage = (id, js) => ev(({ webContents }, [i, code]) => webContents.fromId(i).executeJavaScript(code), [id, js])
async function openTab(w, url) {
  await inWindow(w, 'tab.new', { url })
  return tabAt(url)
}

/** a hidden page of an extension in a profile's session, which passes the calls on to its background */
async function drive(name, profile, id) {
  await ev(
    async ({ session, BrowserWindow }, [p, n, i]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/driver.html`)
      ;(globalThis.__drivers ??= {})[n] = w
    },
    [profile.partition || `persist:profile-${profile.id}`, name, id]
  )
  await until(() => call(name, 'hello').then((r) => r.ok === true, () => false), `the background of ${name}`)
}

/** what the app has: its windows, and the tabs of regular spaces */
async function have() {
  const s = await t.state()
  const priv = new Set(s.spaces.filter((x) => x.incognito).map((x) => x.id))
  const of = (p) => s.windows.filter((w) => priv.has(w.activeSpaceId) === p).map((w) => w.id)
  return { regular: of(false), private: of(true), regularTabs: s.items.filter((i) => !priv.has(i.spaceId)).map((i) => i.url), privateTabs: s.items.filter((i) => priv.has(i.spaceId)).map((i) => i.url) }
}
const visited = async (w, url) => (await inWindow(w, 'history.query', { limit: 5000 })).some((v) => v.url === url)
const closeNew = async (before) => {
  for (const id of [...(await have()).regular, ...(await have()).private]) {
    if (![...before.regular, ...before.private].includes(id)) await inWindow(id, 'window.close').catch(() => undefined)
  }
  await until(async () => (await t.state()).windows.length === before.regular.length + before.private.length, 'the new windows closed')
}

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'the window')
  // (words are searched for on this machine)
  await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s`, spacesEnabled: true })
  assert.equal((await t.state()).settings.searchEngine, `${web}/search?q=%s`)
  const own = s0.windows[0].id
  const profile = s0.profiles.find((p) => !p.incognito)
  const a = await openTab(own, `${web}/a`)
  const ids = {}
  for (const x of ['main', 'bare', 'old']) {
    ids[x] = (await t.dispatch('extensions.loadUnpacked', { path: path.join(work, x) }))?.id ?? ''
    assert.match(ids[x], /^[a-p]{32}$/, x)
    await drive(x, profile, ids[x])
  }
  // (opened once the extension is there, so its content script runs in it)
  const b = await openTab(own, `${web}/b`)

  // another profile's window, a private one, and a second window of the extension's own profile
  const otherProfile = await t.dispatch('profile.new', { name: 'Other' })
  const second = await t.dispatch('window.new', {})
  const other = await t.dispatch('window.new', {})
  await inWindow(other, 'profile.switch', { id: otherProfile })
  const otherTab = await openTab(other, `${web}/other`)
  const priv = await t.dispatch('window.newIncognito', { url: `${web}/priv` })
  const privTab = await tabAt(`${web}/priv`)
  await use(own)
  const hidden = { private: priv, other }
  const group = ok(await call('main', 'tabs.group', { tabIds: [b] }), 'tabs.group')

  await part('E1', 'incognito: true opens a private window and no regular one', async () => {
    const before = await have()
    const url = `${web}/asked-private`
    ok(await call('main', 'windows.create', { url, incognito: true }), 'windows.create')
    await tabAt(url)
    await sleep(500)
    const after = await have()
    // (a page loaded after it is in the history by now)
    await openTab(own, `${web}/after-private`)
    await until(() => visited(own, `${web}/after-private`), 'the later page in the history')
    assert.deepEqual(
      { regularWindows: after.regular.length - before.regular.length, regularTab: after.regularTabs.includes(url), inHistory: await visited(own, url), privateWindows: after.private.length - before.private.length, privateTab: after.privateTabs.includes(url) },
      { regularWindows: 0, regularTab: false, inHistory: false, privateWindows: 1, privateTab: true }
    )
    await closeNew(before)
    ok(await call('main', 'windows.create', { incognito: true }), 'windows.create with no address')
    const empty = await have()
    assert.deepEqual([empty.regular, empty.private.length], [before.regular, before.private.length + 1], 'with no address')
    await closeNew(before)
  })

  await part('E2', 'the answer and what follows do not tell of it', async () => {
    const before = await have()
    const url = `${web}/asked-quiet`
    const heardBefore = ok(await call('main', 'heard'), 'heard').length
    const answer = ok(await call('main', 'windows.create', { url, incognito: true }), 'windows.create')
    const page = await tabAt(url)
    const now = await have()
    const made = [...now.private, ...now.regular].find((w) => ![...before.private, ...before.regular].includes(w))
    assert.ok(made, 'a window was opened')
    const told = { answer }
    const ask = async () => ({
      windows: ok(await call('main', 'windows.getAll', { populate: true }), 'windows.getAll'),
      last: ok(await call('main', 'windows.getLastFocused', {}), 'windows.getLastFocused'),
      current: ok(await call('main', 'windows.getCurrent', {}), 'windows.getCurrent'),
      tabs: ok(await call('main', 'tabs.query', {}), 'tabs.query')
    })
    told.first = await ask()
    // (made with no user action, it does not become the window in use)
    ok(await call('main', 'tabs.highlight', { windowId: -2, tabs: 0 }), 'tabs.highlight in the window in use')
    await use(made)
    await sleep(300)
    told.inUse = await ask()
    await use(own)
    await closeNew(before)
    // the control: the same listeners hear of a regular window, its tab and its page, made after all of the above (what
    // they were told of the private one would have come first)
    const plain = `${web}/asked-regular`
    const control = ok(await call('main', 'windows.create', { url: plain }), 'windows.create, regular')
    const plainTab = await tabAt(plain)
    const hears = {
      'windows.onCreated': (x) => x?.id === control.id,
      'tabs.onCreated': (x) => x?.id === plainTab,
      'webNavigation.onCompleted': (x) => x?.tabId === plainTab && x.url === plain
    }
    told.heard = await until(async () => {
      const all = ok(await call('main', 'heard'), 'heard').slice(heardBefore)
      return Object.entries(hears).every(([name, is]) => all.some(([n, x]) => n === name && is(x))) && all
    }, 'the events of the regular window')
    told.closed = await ask()
    await closeNew(before)
    await use(own)
    const text = JSON.stringify(told)
    assert.ok(!text.includes(url), 'the address is told: ' + text.slice(0, 600))
    for (const w of [told.first, told.inUse, told.closed]) {
      assert.ok(![...w.windows, w.last, w.current].some((x) => x?.id === made), 'the window is listed')
      assert.ok(!w.tabs.some((x) => x.id === page || x.windowId === made), 'the tab is listed')
    }
    assert.ok(!told.heard.some(([name, x]) => (name.startsWith('windows.') ? x === made || x?.id === made : x === page || x?.id === page || x?.tabId === page || x?.windowId === made)), 'an event: ' + JSON.stringify(told.heard).slice(0, 600))
    assert.equal(answer, null, 'the answer')
  })

  await part('E3', 'a refused address is refused with incognito too', async () => {
    const before = await have()
    for (const url of ['swyr://settings/', 'chrome://version/', 'data:text/html,x', 'javascript:1', 'about:version', `chrome-extension://${ids.bare}/driver.html`, [`${web}/one`, 'swyr://settings/']]) {
      const plain = await call('main', 'windows.create', { url })
      assert.equal(typeof plain.err, 'string', `refused without incognito: ${url}`)
      assert.deepEqual(await call('main', 'windows.create', { url, incognito: true }), plain, String(url))
    }
    for (const details of [{ url: [`${web}/one`, `${web}/two`], incognito: true }, { url: 'driver.html', incognito: true }, { url: `chrome-extension://${ids.main}/driver.html`, incognito: true }, { url: `${web}/one`, incognito: 'yes' }]) {
      const r = await call('main', 'windows.create', details)
      assert.equal(typeof r.err, 'string', `${JSON.stringify(details)}: ${JSON.stringify(r).slice(0, 200)}`)
    }
    await sleep(500)
    const after = await have()
    assert.deepEqual([after.regular, after.private], [before.regular, before.private], 'no window was opened')
  })
  await closeNew({ regular: [own, second, other], private: [priv] })
  await use(own)

  /** a move to each window by its id, against the answer for a missing one */
  async function movesTo(name, id) {
    const missing = masked(await call('main', name, id, { index: 0, windowId: MISSING }), 'a missing id')
    const wrong = []
    for (const [what, windowId] of Object.entries(hidden)) {
      const got = await call('main', name, id, { index: 0, windowId })
      if (got.err?.replace(/-?\d+/g, 'N') !== missing) wrong.push(`${name}, ${what}: ${JSON.stringify(got).slice(0, 160)}`)
    }
    return wrong
  }
  await part('E4', 'tabs.move to a window it does not see', async () => assert.deepEqual(await movesTo('tabs.move', a), []))

  await part('E5', 'tabGroups.move to a window it does not see', async () => assert.deepEqual(await movesTo('tabGroups.move', group), []))

  await part('E6', 'tabs.captureVisibleTab of a window it does not see', async () => {
    const wrong = []
    for (const ext of ['main', 'bare']) {
      const missing = masked(await call(ext, 'tabs.captureVisibleTab', MISSING, {}), 'a missing id')
      for (const [what, id] of Object.entries(hidden)) {
        const got = await call(ext, 'tabs.captureVisibleTab', id, {})
        if (got.err?.replace(/-?\d+/g, 'N') !== missing) wrong.push(`${ext}, ${what}: ${JSON.stringify(got).slice(0, 120)}`)
      }
    }
    assert.deepEqual(wrong, [])
  })

  const MARKS = `JSON.stringify([document.documentElement.dataset.ran ?? 'no', document.documentElement.dataset.told ?? 'no'])`
  const REACH = {
    'tabs.sendMessage': (tab) => call('main', 'tabs.sendMessage', tab, 'hello'),
    'scripting.executeScript': (tab) => call('main', 'scripting.executeScript', { target: { tabId: tab } }),
    'tabs.executeScript': (tab) => call('old', 'tabs.executeScript', tab, { code: `document.documentElement.dataset.ran = 'yes'; document.title` })
  }
  await part('E7', 'nothing runs in a private page', async () => {
    const wrong = []
    for (const [name, reach] of Object.entries(REACH)) {
      const missing = masked(await reach(MISSING), `${name}, a missing id`)
      for (const [what, tab] of [['private', privTab], ['other', otherTab]]) {
        const got = await reach(tab)
        console.log('extpriv213: E7', name, what, JSON.stringify(got), '| missing:', missing)
        if (got.err?.replace(/-?\d+/g, 'N') !== missing) wrong.push(`${name}, ${what}: ${JSON.stringify(got)}, missing: ${missing}`)
      }
    }
    for (const tab of [privTab, otherTab]) if ((await inPage(tab, MARKS)) !== '["no","no"]') wrong.push(`ran in the page of ${tab === privTab ? 'the private window' : 'the other profile'}`)
    assert.deepEqual(wrong, [])
  })

  await part('E8', 'a profile with no space', async () => {
    const lone = await t.dispatch('profile.new', { name: 'No Space' })
    const s = await t.state()
    assert.ok(!s.spaces.some((x) => x.profileId === lone), 'the new profile has no space')
    const { id } = await t.dispatch('extensions.loadUnpacked', { path: path.join(work, 'main'), profileId: lone })
    await drive('lone', s.profiles.find((p) => p.id === lone), id)
    const before = await have()
    const plain = await call('lone', 'windows.create', { url: `${web}/lone` })
    assert.equal(typeof plain.err, 'string', 'refused without incognito')
    assert.deepEqual(await call('lone', 'windows.create', { url: `${web}/lone`, incognito: true }), plain)
    await sleep(500)
    const after = await have()
    assert.deepEqual([after.regular, after.private], [before.regular, before.private], 'no window was opened')
  })

  await part('E9', 'sidePanel.open for a window it does not see', async () => {
    const missing = masked(await call('main', 'sidePanel.open', { windowId: MISSING }), 'a missing id')
    const got = {}
    for (const [what, windowId] of Object.entries(hidden)) got[what] = masked(await call('main', 'sidePanel.open', { windowId }), what)
    assert.deepEqual(got, { private: missing, other: missing })
  })

  /** the calls ([label, fn]) mean the same window with each hidden one in front as with the extension's own one */
  async function sameInFront(calls) {
    const ask = async () => {
      const out = {}
      for (const [label, fn] of calls) out[label] = JSON.stringify(await fn())
      return out
    }
    await use(own)
    // (once for nothing: the first of the moves changes the order of the tabs)
    await ask()
    const mine = await ask()
    const wrong = []
    for (const [label, got] of Object.entries(mine)) if (got.startsWith('{"err"') && !label.includes('(refused)')) wrong.push(`${label}: ${got}`)
    try {
      for (const [what, id] of Object.entries(hidden)) {
        await use(id)
        for (const [label, got] of Object.entries(await ask())) if (got !== mine[label]) wrong.push(`${label}, ${what} in front: ${got.slice(0, 160)}, own: ${mine[label].slice(0, 160)}`)
        await use(own)
      }
    } finally {
      await use(own)
    }
    console.log('extpriv213:', Object.keys(mine).length, 'calls compared')
    assert.deepEqual(wrong, [])
  }
  const plainly = (name, ...args) => [`${name} ${JSON.stringify(args)}`, () => call('main', name, ...args)]

  await part('F1', 'which window tabs.captureVisibleTab means', () =>
    sameInFront([
      plainly('tabs.captureVisibleTab'),
      plainly('tabs.captureVisibleTab', { format: 'png' }),
      plainly('tabs.captureVisibleTab', -2, { format: 'png' }),
      ['without the permission (refused)', () => call('bare', 'tabs.captureVisibleTab')]
    ])
  )

  await part('F2', 'which window moves, highlights, groups and languages mean', () =>
    sameInFront([
      plainly('tabs.move', a, { index: 0, windowId: -2 }),
      plainly('tabGroups.move', group, { index: 0, windowId: -2 }),
      plainly('tabs.highlight', { windowId: -2, tabs: 0 }),
      plainly('tabs.highlight', { tabs: 0 }),
      plainly('tabGroups.query', { windowId: -2 }),
      plainly('tabs.detectLanguage')
    ])
  )

  await part('F3', 'which window tabs.query means', () =>
    sameInFront([{ currentWindow: true }, { currentWindow: false }, { lastFocusedWindow: true }, { lastFocusedWindow: false }, { windowId: -2 }, { active: true, currentWindow: true }, { active: true, lastFocusedWindow: true }].map((q) => plainly('tabs.query', q)))
  )

  await part('F4', 'which window the zoom calls mean', () => sameInFront([plainly('tabs.getZoom'), plainly('tabs.getZoomSettings'), plainly('tabs.setZoomSettings', {}), plainly('tabs.setZoom', 1)]))

  await part('F5', 'which window the window calls mean', () =>
    sameInFront([
      plainly('windows.getCurrent', { populate: true }),
      plainly('windows.getLastFocused', { populate: true }),
      plainly('windows.get', -2, { populate: true }),
      plainly('windows.update', -2, {}),
      plainly('tabs.getCurrent'),
      plainly('tabs.update', { muted: false }),
      plainly('tabs.getAllInWindow')
    ])
  )

  await part('F6', 'which window is meant when a tab or a window is opened', () =>
    sameInFront([
      ...[{}, { windowId: -2 }, { active: false }].map((more) => [
        `tabs.create ${JSON.stringify(more)}`,
        async () => {
          const made = ok(await call('main', 'tabs.create', { url: `${web}/made`, ...more }), 'tabs.create')
          const active = ok(await call('main', 'tabs.query', { active: true, currentWindow: true }), 'tabs.query').map((x) => (x.id === made.id ? 'the new tab' : x.id))
          await call('main', 'tabs.remove', made.id)
          await call('main', 'tabs.update', a, { active: true })
          return { windowId: made.windowId, active: made.active, then: active }
        }
      ]),
      [
        'windows.create',
        async () => {
          const before = await have()
          const made = ok(await call('main', 'windows.create', { url: `${web}/made-window` }), 'windows.create').id
          const after = await Promise.all(['windows.getCurrent', 'windows.getLastFocused'].map((n) => call('main', n)))
          const current = after.map((r) => (r.ok?.id === made ? 'the new window' : r.ok?.id))
          await closeNew(before)
          return current
        }
      ]
    ])
  )

  await part('F7', 'events of windows it does not see', async () => {
    await use(own)
    const from = ok(await call('main', 'heard'), 'heard').length
    for (const id of [priv, own, other, own]) {
      await use(id)
      await sleep(100)
    }
    // the control: its own second window, last
    await use(second)
    const heard = await until(async () => {
      const all = ok(await call('main', 'heard'), 'heard').slice(from)
      return all.some(([n, x]) => n === 'windows.onFocusChanged' && x === second) && all
    }, 'the focus of the second window')
    await use(own)
    assert.deepEqual(heard.filter(([n]) => n === 'windows.onFocusChanged' || n === 'tabs.onActivated'), [['windows.onFocusChanged', second]])
  })

  await part('G1', 'a regular windows.create', async () => {
    const before = await have()
    for (const [i, more] of [{}, { incognito: false }].entries()) {
      const url = `${web}/regular-${i}`
      const made = ok(await call('main', 'windows.create', { url, ...more }), 'windows.create')
      await tabAt(url)
      const after = await have()
      assert.deepEqual([after.regular.length, after.private], [before.regular.length + 1, before.private])
      assert.ok(after.regular.includes(made.id) && after.regularTabs.includes(url))
      await closeNew(before)
    }
    await use(own)
  })

  await part('G2', 'moves in its own window', async () => {
    for (const windowId of [own, -2]) {
      assert.equal(ok(await call('main', 'tabs.move', a, { index: -1, windowId }), 'tabs.move to the end').id, a)
      const last = ok(await call('main', 'tabs.get', a), 'tabs.get').index
      assert.equal(ok(await call('main', 'tabs.move', a, { index: 0, windowId }), 'tabs.move to the start').index, 0)
      assert.ok(last > 0)
      assert.equal(ok(await call('main', 'tabGroups.move', group, { index: 0, windowId }), 'tabGroups.move').id, group)
      assert.equal(ok(await call('main', 'tabs.get', b), 'tabs.get').index, 0)
    }
  })

  await part('G3', 'a move to another window of its profile', async () => {
    assert.match(masked(await call('main', 'tabs.move', a, { index: 0, windowId: second }), 'tabs.move'), /a tab stays in the window it was opened in/)
    assert.match(masked(await call('main', 'tabGroups.move', group, { index: 0, windowId: second }), 'tabGroups.move'), /a tab stays in the window it was opened in/)
  })

  await part('G4', 'a picture of its own window', async () => {
    for (const args of [[own, { format: 'png' }], [-2, { format: 'png' }], []]) {
      const got = ok(await call('main', 'tabs.captureVisibleTab', ...args), 'tabs.captureVisibleTab')
      assert.match(got, /^data:image\/(png|jpeg);base64,.{100}/)
    }
    assert.match(masked(await call('bare', 'tabs.captureVisibleTab', own, {}), 'without the permission'), /must request permission/)
  })

  await part('G5', 'a regular tab is reached', async () => {
    assert.equal(ok(await REACH['tabs.sendMessage'](b), 'tabs.sendMessage'), 'told page /b')
    assert.equal(ok(await REACH['scripting.executeScript'](b), 'scripting.executeScript')[0].result, 'page /b')
    assert.deepEqual(ok(await REACH['tabs.executeScript'](b), 'tabs.executeScript'), ['page /b'])
    assert.equal(await inPage(b, MARKS), '["yes","yes"]')
  })
} catch (err) {
  failed.push('set-up')
  console.log('extpriv213: FAIL the set-up\n  ', String(err?.stack || err))
} finally {
  await t.close()
  server.close()
}
if (failed.length) {
  console.log('extpriv213: failed', failed.join(', '))
  process.exitCode = 1
} else console.log('extpriv213: all passed')
