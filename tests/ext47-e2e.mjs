// Extension fixes (BUGS.md rows 1500 and on). One hidden launch on a temporary profile; pages come from a local server
// on 127.0.0.1 only, native hosts are small scripts in this run's temp folder (the real host folders are never searched).
//   N1  a one-shot native host that answers and exits at once: the answer arrives, also when its exit is seen first
//   N2  a native port: every message a host wrote before it exited arrives, then the disconnect
//   N3  a host still sending its answer is not cut at the time limit; one that never ends its answer is
//   N4  a host that closed its input still gets its answer through
//   N5  a native message from a page that is gone ends with an error, and starts nothing
//   G1  tabGroups.move moves the group's tabs together, and fires tabGroups.onMoved
//   G2  tabs.ungroup and tabGroups.update change nothing when a part of the call is refused
//   T1  tabs.move with one tab that cannot move leaves the others where they were
//   T2  tabs.detectLanguage reads the Content-Language header too, and no endless language tag
//   F1  local file access for extensions: a store extension reached by another path, and one loaded without it, get none
//   D1  a credential header's folded lines go with it in debugger events
//   H1  a library handler registered again after the gates is noted
//   A1  turning an extension off in one profile leaves its activeTab grants in another
//   P1  an extension asking for APIs swyr does not have installs, runs, and sees them as absent
// EXT47_ONLY=N1,G1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { debuggerPayloadWithoutCredentials as clean } from '../src/main/extensions/api/patterns.ts'

watchdog('ext47', 10)
const only = (process.env.EXT47_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ext47: PASS', id, label)
  } catch (err) {
    console.log('ext47: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(id)
  }
}
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

// ----- D1, the rule itself (the values are made here)
await part('D1', "a credential header's folded lines go with it", () => {
  const text = (lines) => clean('Network.requestWillBeSentExtraInfo', { requestHeadersText: lines.join('\r\n') + '\r\n' }).requestHeadersText
  const v = 'v'.repeat(6)
  assert.equal(text(['GET / HTTP/1.1', 'Host: a.test', `Cookie: a=${v}`, ` b=${v}`, `\tc=${v}`, 'Accept: x', ' y', '']), 'GET / HTTP/1.1\r\nHost: a.test\r\nAccept: x\r\n y\r\n\r\n')
  assert.equal(text([`AUTHORIZATION: ${v}`, `  ${v}: ${v}`, 'Accept: x']), 'Accept: x\r\n')
})

// ----- native hosts, each a script of this run that runs with this Node
const work = tmpDir('swyr-ext47-')
const hostsDir = path.join(work, 'hosts')
const pidDir = path.join(work, 'pids')
fs.mkdirSync(hostsDir)
fs.mkdirSync(pidDir)
process.env.SWYR_NATIVE_HOST_DIRS = hostsDir
// test-only: a one-shot native message waits 2 s for its answer
process.env.SWYR_NATIVE_REPLY_TIMEOUT_MS = '2000'
const logDir = tmpDir('swyr-ext47-log-')
process.env.SWYR_ERROR_LOG_DIR = logDir
process.env.SWYR_ERROR_LOG = '1'
const GATES = path.join(repo, 'tests/fixtures/ext-gates2/opt')
const nameOf = (label) => `swyr.ext47.${label}`
function makeHost(label, body) {
  const file = path.join(work, `${label}-host.mjs`)
  fs.writeFileSync(
    file,
    `#!${process.execPath}
import fs from 'node:fs'
import { spawn } from 'node:child_process'
if (process.argv[2] === 'warm') process.exit(0)
const frame = (v) => { const b = Buffer.from(JSON.stringify(v)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0); return Buffer.concat([h, b]) }
const put = (b) => { let at = 0; while (at < b.length) { try { at += fs.writeSync(1, b, at) } catch (e) { if (e.code !== 'EAGAIN') throw e } } }
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
// writes 1, 2 and 3, each a while after the one before
const LATE = "let n = 0; const t = setInterval(() => { n++; process.stdout.write(Buffer.from([1, 0, 0, 0, 48 + n])); if (n === 3) clearInterval(t) }, 300)"
void spawn, wait, LATE
fs.writeFileSync(${JSON.stringify(pidDir)} + '/' + process.pid + '.${label}', '')
${body}
`,
    { mode: 0o755 }
  )
  // the system checks a new program the first time it starts, which can take longer than the 2 s a message gets here
  execFileSync(file, ['warm'])
  return file
}
const hosts = {
  // answers and exits at once
  once: makeHost('once', `put(frame({ answer: 'once' })); process.exit(0)`),
  // answers with 900 KB and exits
  big: makeHost('big', `put(frame('x'.repeat(900 * 1024))); process.exit(0)`),
  // exits with half an answer, or none
  half: makeHost('half', `put(frame({ answer: 'half' }).subarray(0, 9)); process.exit(0)`),
  none: makeHost('none', `process.exit(3)`),
  // leaves a process behind that holds its output open
  child: makeHost('child', `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'] }).unref(); process.exit(0)`),
  // exits before the process it started has written the answers
  early: makeHost('early', `spawn(process.execPath, ['-e', LATE], { stdio: ['ignore', 'inherit', 'ignore'] }).unref(); process.exit(0)`),
  three: makeHost('three', `for (const n of [1, 2, 3]) put(frame({ n })); process.exit(0)`),
  // an answer in pieces over 3 s, past the limit of 2 s
  slow: makeHost('slow', `const b = frame({ answer: 'slow' }); for (let i = 0; i < 6; i++) { put(b.subarray(i * 4, i === 5 ? undefined : i * 4 + 4)); wait(600) } wait(20000)`),
  // an answer that never ends
  endless: makeHost('endless', `const h = Buffer.alloc(4); h.writeUInt32LE(1000000, 0); put(h); for (let i = 0; i < 150; i++) { put(Buffer.from('x')); wait(200) }`),
  // closes its input unread, answers a little later
  deaf: makeHost('deaf', `fs.closeSync(0); wait(300); put(frame({ answer: 'deaf' })); process.exit(0)`)
}
const hostPids = (label) =>
  fs
    .readdirSync(pidDir)
    .filter((f) => f.endsWith('.' + label))
    .map((f) => Number(f.split('.')[0]))

// ----- the extensions: the ext-gates2 driver (one chrome.* call per message) under manifests of their own
function makeExt(dir, manifest, more = '') {
  fs.mkdirSync(dir, { recursive: true })
  for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(GATES, f), path.join(dir, f))
  fs.appendFileSync(
    path.join(dir, 'sw.js'),
    `
listen('tabGroups', 'onMoved', (a) => seen.events.push({ event: 'tabGroups.onMoved', value: a[0] }))
listen('tabs', 'onMoved', (a) => seen.events.push({ event: 'tabs.onMoved', id: a[0] }))
${more}
`
  )
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0', background: { service_worker: 'sw.js' }, ...manifest }))
  return dir
}
const mainDir = makeExt(path.join(work, 'main'), { name: 'ext47 main', permissions: ['nativeMessaging', 'tabs', 'tabGroups'] })
const activeDir = makeExt(path.join(work, 'active'), { name: 'ext47 active', permissions: ['activeTab'], action: { default_title: 'ext47 active' } })
const ABSENT = ['tabCapture', 'desktopCapture', 'bookmarks', 'browsingData', 'readingList']
const wantsDir = makeExt(
  path.join(work, 'wants'),
  { name: 'ext47 wants', permissions: [...ABSENT, 'tabGroups', 'favicon', 'storage'] },
  `steps.kinds = ({ names }) => Object.fromEntries(names.map((n) => [n, typeof chrome[n]]))`
)

const server = http.createServer((req, res) => {
  const lang = { '/header': 'fr-ca, en', '/both': 'fr', '/junk': 'not a language' }[req.url]
  const html = { '/both': '<html lang="de">', '/long': `<html lang="en${'-abcdefgh'.repeat(40)}">` }[req.url] ?? '<html>'
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(lang ? { 'content-language': lang } : {}) })
  res.end(`<!doctype html>${html}<title>${req.url.replace(/[^a-z0-9-]/gi, '')}</title><p>page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1', require: [path.join(repo, 'tests/fixtures/ext-gates2/rename-handler.cjs')] })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
try {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partitionOf = (p) => p.partition || `persist:profile-${p.id}`
  const part1 = partitionOf(profile)
  const W1 = s0.windows[0].id
  const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
  const load = async (dir, profileId = profile.id) => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: dir, profileId })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, JSON.stringify(ext))
    return ext.id
  }
  /** a hidden page of the extension in a profile, which passes calls on to its worker */
  const driver = async (partition, id) => {
    const key = `d${partition}${id}`
    await ev(
      async ({ session, BrowserWindow }, [p, id, k]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis[k] = w
      },
      [partition, id, key]
    )
    const inPage = (js, ms = 20000) =>
      Promise.race([
        ev((_e, [k, j]) => globalThis[k].webContents.executeJavaScript(j, true), [key, js]),
        sleep(ms).then(() => ({ pending: true }))
      ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
    const run = (step, args, ms) => inPage(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step, args: args ?? {} })})`, ms)
    await until(() => run('hello', {}, 2000), (v) => v === true, 'the worker answers', 15000)
    return { key, run, inPage, call: (ns, fn, ...args) => run('call', { ns, fn, args }) }
  }
  const mainId = await load(mainDir)
  const d = await driver(part1, mainId)
  for (const [label, file] of Object.entries(hosts))
    fs.writeFileSync(path.join(hostsDir, `${nameOf(label)}.json`), JSON.stringify({ name: nameOf(label), description: 'test host', path: file, type: 'stdio', allowed_origins: [`chrome-extension://${mainId}/`] }))

  const sendJs = (label, message) => `chrome.runtime.sendNativeMessage(${JSON.stringify(nameOf(label))}, ${message}).then((r) => ({ reply: r }), (e) => ({ error: e.message }))`
  await part('N1', 'the answer of a host that exits right after it arrives', async () => {
    for (let i = 0; i < 10; i++) assert.deepEqual(await d.inPage(sendJs('once', '{ q: 1 }')), { reply: { answer: 'once' } })
    // the exit seen before the answer: the answer still counts
    for (let i = 0; i < 3; i++) assert.deepEqual(await d.inPage(sendJs('early', '1')), { reply: 1 })
    const big = await d.inPage(sendJs('big', '1').replace('reply: r', 'reply: r.length'))
    assert.deepEqual(big, { reply: 900 * 1024 })
    // no answer, or half of one, is still an error, soon
    const t0 = Date.now()
    assert.deepEqual(await d.inPage(sendJs('half', '1')), { error: 'Native host has exited.' })
    assert.deepEqual(await d.inPage(sendJs('none', '1')), { error: 'Native host has exited.' })
    // here the output stays open: the wait for more of it is bounded (this run's limit of 2 s may come first)
    assert.match((await d.inPage(sendJs('child', '1'))).error ?? '', /has exited|in time/)
    assert.ok(Date.now() - t0 < 6000, 'the wait is bounded')
    console.log('ext47: N1 three hosts without an answer', Date.now() - t0, 'ms')
  })

  await part('N2', 'a port gets every message its host wrote before it exited', async () => {
    const js = (label) => `new Promise((done) => {
      const log = []
      const port = chrome.runtime.connectNative(${JSON.stringify(nameOf(label))})
      port.onMessage.addListener((m) => log.push(m.n ?? m))
      port.onDisconnect.addListener(() => { log.push(chrome.runtime.lastError ? chrome.runtime.lastError.message : null); done(log) })
    })`
    for (const label of ['three', 'early']) assert.deepEqual(await d.inPage(js(label)), [1, 2, 3, 'Native host has exited.'], label)
  })

  await part('N3', 'an answer on its way is not cut at the limit; one that never ends is', async () => {
    assert.deepEqual(await d.inPage(sendJs('slow', '1')), { reply: { answer: 'slow' } })
    const t0 = Date.now()
    assert.deepEqual(await d.inPage(sendJs('endless', '1')), { error: 'Native host did not answer in time.' })
    const ms = Date.now() - t0
    // this run's limit is 2 s; a host part way through its answer gets the limit once more, looked at every 2 s, so it is
    // given up after 6 s at the latest. This host goes on for 30 s
    assert.ok(ms < 6000 + 1500, `an answer that never ends is given up 6 s after it was asked for at the latest, with 1.5 s for a busy machine (${ms} ms)`)
  })

  await part('N4', 'a host that does not read its message still answers', async () => {
    assert.deepEqual(await d.inPage(sendJs('deaf', `'x'.repeat(3 * 1024 * 1024)`)), { reply: { answer: 'deaf' } })
  })

  await part('N5', 'a message from a page that is gone starts nothing and ends with an error', async () => {
    const before = hostPids('none').length
    const r = await ev(
      async ({ session }, [p, id, name]) => {
        const ses = session.fromPartition(p)
        const router = globalThis.__gates2Library().ElectronChromeExtensions.fromSession(ses).ctx.router
        const sender = { id: 987654, getURL: () => `chrome-extension://${id}/driver.html`, isDestroyed: () => true, on() {}, off() {}, send() {} }
        try {
          return { value: await router.handlers.get('runtime.sendNativeMessage').callback({ type: 'frame', sender, extension: ses.extensions.getExtension(id) }, name, 1) }
        } catch (e) {
          return { thrown: String(e?.message ?? e) }
        }
      },
      [part1, mainId, nameOf('none')]
    )
    assert.deepEqual(r, { value: { __swyrNativeError: 'Native host has exited.' } })
    await sleep(500)
    assert.equal(hostPids('none').length, before, 'a host was started')
  })

  // ----- tabs
  const openIn = async (w, url) => {
    const itemId = await dispatchIn(w, 'tab.new', { url })
    const tabId = await until(
      () => ev(({ webContents }, u) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u && !x.isLoading())?.id ?? -1, url),
      (v) => v >= 0,
      'loaded ' + url
    )
    return { itemId, tabId }
  }
  const ok = (r) => {
    assert.ok(r && 'ok' in r, JSON.stringify(r))
    return r.ok
  }
  const tabs = []
  for (const n of ['one', 'two', 'three', 'four', 'five', 'six']) tabs.push(await openIn(W1, at('/' + n)))
  const ids = tabs.map((x) => x.tabId)
  const letter = Object.fromEntries(ids.map((id, i) => [id, 'abcdef'[i]]))
  const query = async () => ok(await d.call('tabs', 'query', {})).sort((a, b) => a.index - b.index)
  const order = async () => (await query()).map((x) => letter[x.id]).filter(Boolean).join('')
  /** the six tabs as a b c d e f, right after whatever is before them */
  const reset = async () => {
    for (const id of ids) ok(await d.call('tabs', 'move', id, { index: -1 }))
    assert.equal(await order(), 'abcdef')
    return Math.min(...(await query()).filter((x) => letter[x.id]).map((x) => x.index))
  }

  await part('G1', 'tabGroups.move moves the tabs of the group together', async () => {
    const base = await reset()
    const g = ok(await d.call('tabs', 'group', { tabIds: [ids[1], ids[3]] }))
    const move = async (props) => {
      await d.run('clear')
      const r = await d.call('tabGroups', 'move', g, props)
      await sleep(100)
      const events = (await d.run('seen')).events
      return { r, order: await order(), group: events.filter((e) => e.event === 'tabGroups.onMoved').map((e) => e.value?.id), tabs: events.filter((e) => e.event === 'tabs.onMoved').length }
    }
    const left = await move({ index: base })
    assert.equal(ok(left.r).id, g)
    assert.deepEqual([left.order, left.group], ['bdacef', [g]])
    assert.ok(left.tabs >= 2, 'the tabs say they moved')
    const right = await move({ index: base + 2 })
    assert.deepEqual([right.order, right.group], ['acbdef', [g]])
    assert.deepEqual(await move({ index: base + 2 }).then((x) => [x.order, x.group, x.tabs]), ['acbdef', [], 0], 'already there')
    assert.equal((await move({ index: -1 })).order, 'acefbd')
    for (const [props, want] of [
      [{ index: -2 }, /index/],
      [{}, /index/],
      [{ index: base, windowId: 987654 }, /No window with id: 987654/]
    ]) {
      const x = await move(props)
      assert.match(x.r.err ?? '', want)
      assert.deepEqual([x.order, x.group], ['acefbd', []])
    }
    assert.match((await d.call('tabGroups', 'move', 999999, { index: 0 })).err ?? '', /No group with id: 999999/)
    ok(await d.call('tabs', 'ungroup', [ids[1], ids[3]]))
  })

  await part('G2', 'a refused ungroup or group update changes nothing', async () => {
    const g = ok(await d.call('tabs', 'group', { tabIds: [ids[0], ids[1]] }))
    const groupOf = async (id) => ok(await d.call('tabs', 'get', id)).groupId
    assert.match((await d.call('tabs', 'ungroup', [ids[0], 999999])).err ?? '', /No tab with id: 999999/)
    assert.equal(await groupOf(ids[0]), g, 'the first tab left its group')
    assert.match((await d.call('tabGroups', 'update', g, { title: 'changed', collapsed: true, color: 'plaid' })).err ?? '', /color/i)
    const now = ok(await d.call('tabGroups', 'get', g))
    assert.deepEqual([now.title, now.collapsed], ['', false])
    ok(await d.call('tabs', 'ungroup', [ids[0], ids[1]]))
    assert.equal(await groupOf(ids[0]), -1)
  })

  await part('T1', 'a refused tabs.move moves no tab', async () => {
    await reset()
    const folder = await dispatchIn(W1, 'folder.new', { name: 'closed', itemIds: [tabs[4].itemId, tabs[5].itemId] })
    await dispatchIn(W1, 'tab.activate', { id: tabs[0].itemId })
    const item = async () => (await t.state()).items?.find((i) => i.id === folder)
    if ((await item())?.collapsed !== true) await dispatchIn(W1, 'folder.toggle', { itemId: folder })
    const before = await order()
    await d.run('clear')
    const r = await d.call('tabs', 'move', [ids[2], ids[5]], { index: 0 })
    assert.match(r.err ?? '', /cannot be moved/, JSON.stringify(r))
    assert.equal(await order(), before)
    await sleep(100)
    assert.deepEqual((await d.run('seen')).events.filter((e) => e.event === 'tabs.onMoved'), [])
    await dispatchIn(W1, 'folder.toggle', { itemId: folder })
  })

  await part('T2', 'detectLanguage reads the Content-Language header', async () => {
    const got = {}
    for (const p of ['/header', '/both', '/junk', '/long', '/plain']) got[p] = ok(await d.call('tabs', 'detectLanguage', (await openIn(W1, at(p))).tabId))
    assert.deepEqual(got, { '/header': 'fr-CA', '/both': 'de', '/junk': 'und', '/long': 'und', '/plain': 'und' })
  })

  await part('F1', 'only extensions loaded with file access open local files', async () => {
    const file = path.join(work, 'local.html')
    fs.writeFileSync(file, '<title>local</title>')
    const link = path.join(work, 'elsewhere')
    fs.symlinkSync(t.userData, link)
    const stored = makeExt(path.join(link, 'extensions', 'ext47-stored'), { name: 'ext47 stored' })
    const without = makeExt(path.join(work, 'without'), { name: 'ext47 without' })
    const loadWith = (dir, allowFileAccess) => ev(({ session }, [p, dir, allowFileAccess]) => session.fromPartition(p).extensions.loadExtension(dir, { allowFileAccess }).then((x) => x.id), [part1, dir, allowFileAccess])
    const open = async (drv) => {
      const r = await drv.call('tabs', 'create', { url: 'file://' + file, active: false })
      if (r.ok) await drv.call('tabs', 'remove', r.ok.id)
      return r.ok ? 'opened' : r.err
    }
    assert.equal(await open(d), 'opened', 'an unpacked extension')
    const results = { stored: await open(await driver(part1, await loadWith(stored, true))), without: await open(await driver(part1, await loadWith(without, false))) }
    console.log('ext47: F1', JSON.stringify(results))
    assert.ok(results.stored && results.stored !== 'opened', 'a store extension opened a local file')
    assert.ok(results.without && results.without !== 'opened', 'an extension loaded without file access opened a local file')
  })

  await part('A1', 'turning an extension off in one profile leaves its grants in another', async () => {
    const activeId = await load(activeDir)
    const a = await driver(part1, activeId)
    await dispatchIn(W1, 'tab.activate', { id: tabs[0].itemId })
    const seesUrl = async () => ok(await a.call('tabs', 'get', ids[0])).url
    assert.equal(await seesUrl(), undefined)
    assert.equal(await dispatchIn(W1, 'extensions.openPopup', { id: activeId }), true)
    assert.equal(await seesUrl(), at('/one'))
    const profile2 = await t.dispatch('profile.new', { name: 'second' })
    await dispatchIn(W1, 'space.new', { name: 'other', profileId: profile2 })
    assert.equal(await load(activeDir, profile2), activeId)
    assert.equal(await t.dispatch('extensions.toggle', { id: activeId, profileId: profile2, enabled: false }), true)
    assert.equal(await seesUrl(), at('/one'), 'the grant ended')
    // turned off where the grant is, it ends
    await t.dispatch('extensions.toggle', { id: activeId, profileId: profile.id, enabled: false })
    await t.dispatch('extensions.toggle', { id: activeId, profileId: profile.id, enabled: true })
    const again = await driver(part1, activeId)
    assert.equal(ok(await again.call('tabs', 'get', ids[0])).url, undefined)
  })

  await part('P1', 'an extension asking for APIs swyr does not have installs and sees them as absent', async () => {
    const id = await load(wantsDir)
    const w = await driver(part1, id)
    assert.equal((await t.state()).extensions.find((e) => e.id === id)?.enabled, true)
    const kinds = await w.run('kinds', { names: [...ABSENT, 'tabGroups', 'storage'] })
    assert.deepEqual(kinds, { ...Object.fromEntries(ABSENT.map((n) => [n, 'undefined'])), tabGroups: 'object', storage: 'object' })
    assert.ok((await w.call('bookmarks', 'getTree')).err, 'a call fails')
    assert.equal(await w.run('hello'), true, 'the worker goes on')
    assert.deepEqual(await w.call('tabGroups', 'query', {}), { ok: [] })
  })

  // last: it adds a line to the error log of this run
  await part('H1', 'a library handler registered again after the gates is noted', async () => {
    const lines = await ev(({ session }, p) => {
      const router = globalThis.__gates2Library().ElectronChromeExtensions.fromSession(session.fromPartition(p)).ctx.router
      const own = new Set(['runtime.sendNativeMessage', 'runtime.connectNative', 'runtime.disconnectNative'])
      const name = [...router.handlers.keys()].find((n) => n.startsWith('windows.') || n === 'runtime.openOptionsPage')
      const was = router.handlers.get(name)
      const out = []
      const error = console.error
      console.error = (...a) => out.push(a.join(' '))
      try {
        router.handle(name, was.callback, { permission: was.permission, extensionContext: was.extensionContext, allowRemote: was.allowRemote })
        // a stand-in that is not swyr's
        router.handle(name, (...a) => was.callback(...a), { permission: was.permission, extensionContext: was.extensionContext, allowRemote: was.allowRemote })
      } finally {
        console.error = error
      }
      return { name, own: own.has(name), notes: out.filter((l) => l.includes(name)).length, others: out.filter((l) => !l.includes(name)) }
    }, part1)
    assert.equal(lines.notes, 1, JSON.stringify(lines))
    const file = path.join(logDir, 'errors.jsonl')
    await until(() => fs.existsSync(file), Boolean, 'the error log', 3000)
    const names = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes('extension-gate')).map((l) => /extension API gate: (\S+)/.exec(l)?.[1])
    assert.deepEqual(names.filter((n) => n !== lines.name), [], "swyr's own handlers are not noted")
  })
} finally {
  await t.close().catch((e) => {
    console.log('ext47:', String(e?.message ?? e))
    failures.push('close')
  })
  server.close()
  // hosts of this run that are still there are stopped by their own numbers
  for (const f of fs.readdirSync(pidDir)) {
    const pid = Number(f.split('.')[0])
    try {
      if (execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(work)) process.kill(pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
}

if (failures.length) {
  console.log(`ext47: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext47: all passed')
