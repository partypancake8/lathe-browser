// Extension fixes (BUGS.md rows 1900 and on). Five hidden launches on one temporary profile folder; pages come from a
// local server on 127.0.0.1, and the store extensions are folders this run writes itself.
//   L1  a copy left in the extensions folder with the version of the installed one is not loaded in its place
//   L2  a newer copy that asks for more waits for approval, as an update does, and loads once approved
//   L3  a newer copy that asks for nothing more is loaded, as before
//   L4  an extension whose own copy is gone waits for approval, and then loads from the copy that is there
//   S1  a package folder in staging goes at launch when the record of it is cut off; other folders there stay
//   S2  a profile's staging folder that is a link: nothing in the folder it points at is removed
//   S3  the same when the folder that holds the staging folders is a link
//   H1  a held update whose saved list of added permissions is damaged stays held, and the Extensions page says so
//   H2  with a state.json that does not parse and no copy to use, an extension that was off and a held update stay off
//   Q1  a worker's permissions.request with no tab in the window in front is refused, and asks in no other window
// EXT54_ONLY=L1,Q1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext54', 6)
const only = (process.env.EXT54_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ext54: PASS', id, label)
  } catch (err) {
    console.log('ext54: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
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

const userData = tmpDir('swyr-ext54-')
const work = tmpDir('swyr-ext54-work-')

// ----- store extensions on disk: <extensions>/<id>/<folder>, each manifest with the key its id comes from
function storeExt() {
  const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' })
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)
  return { id: [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(''), key: der.toString('base64') }
}
const exts = { same: storeExt(), more: storeExt(), less: storeExt(), gone: storeExt(), wait: storeExt(), off: storeExt() }
let extensionsDir = ''
function writeCopy(x, folder, manifest) {
  const dir = path.join(extensionsDir, x.id, folder)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ext54', key: x.key, permissions: ['storage'], ...manifest }))
  return dir
}

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end('<!doctype html><title>page</title><p>page')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function start() {
  const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const pathOf = (id) => ev(({ session }, [p, id]) => session.fromPartition(p).extensions.getExtension(id)?.path ?? null, [partition, id])
  return { t, ev, s0, profile, partition, pathOf }
}

// ======================================================================= the first launch: six extensions installed
const own = {}
let second = ''
const A = await start()
try {
  const { t, ev, profile, partition } = A
  extensionsDir = path.join(userData, 'extensions', profile.id)
  own.same = writeCopy(exts.same, '1.0.0_1', { version: '1.0.0' })
  own.more = writeCopy(exts.more, '1.0.0_0', { version: '1.0.0' })
  own.less = writeCopy(exts.less, '1.0.0_0', { version: '1.0.0' })
  own.gone = writeCopy(exts.gone, '1.0.0_0', { version: '1.0.0' })
  own.wait = writeCopy(exts.wait, '1.0.0_0', { version: '1.0.0' })
  own.off = writeCopy(exts.off, '1.0.0_0', { version: '1.0.0' })
  for (const dir of Object.values(own)) await ev(({ session }, [p, dir]) => session.fromPartition(p).extensions.loadExtension(dir).then(() => true), [partition, dir])
  await t.waitFor((s) => Object.values(exts).every((x) => s.extensions?.some((e) => e.id === x.id && e.enabled && e.source === 'store')), 'six store extensions')
  second = await t.dispatch('profile.new', { name: 'second' })
} finally {
  await A.t.close({ keepProfile: true })
}

// ----- what an interrupted install or update can leave behind
const left = {
  same: writeCopy(exts.same, '1.0.0_0', { version: '1.0.0', permissions: ['storage', 'cookies'] }),
  more: writeCopy(exts.more, '2.0.0_0', { version: '2.0.0', permissions: ['storage', 'cookies'] }),
  less: writeCopy(exts.less, '2.0.0_0', { version: '2.0.0' }),
  gone: writeCopy(exts.gone, '2.0.0_0', { version: '2.0.0' }),
  wait: writeCopy(exts.wait, '2.0.0_0', { version: '2.0.0', permissions: ['storage', 'cookies'] })
}
fs.renameSync(own.gone, path.join(work, 'gone'))
const staging = path.join(userData, 'extension-staging', path.basename(extensionsDir))
const staged = path.join(staging, crypto.randomUUID())
const other = path.join(staging, 'not-a-package')
for (const dir of [staged, other]) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x')
}
// a record whose writing was cut off
fs.writeFileSync(path.join(staging, 'pending.json'), `["${path.basename(staged).slice(0, 9)}`)

/** a folder outside swyr's data that holds one with the kind of name swyr gives a staged package */
function outside(name) {
  const file = path.join(work, name, crypto.randomUUID(), 'file.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'x')
  return { dir: path.join(work, name), file }
}
const linked = outside('linked')
fs.symlinkSync(linked.dir, path.join(userData, 'extension-staging', second))

// ======================================================================= the second launch
const B = await start()
try {
  const { t, ev, s0, profile, partition, pathOf } = B
  const shown = async (x) => (await t.state()).extensions.find((e) => e.id === x.id)
  await until(() => pathOf(exts.less.id), Boolean, 'the extensions are loaded', 15000)
  await t.waitFor((s) => Object.values(exts).every((x) => s.extensions?.some((e) => e.id === x.id)), 'the extensions are listed')

  await part('L1', 'a copy with the version of the installed one is not loaded in its place', async () => {
    assert.equal(await pathOf(exts.same.id), own.same)
    assert.equal((await shown(exts.same)).enabled, true)
  })

  await part('L2', 'a newer copy that asks for more waits for approval', async () => {
    assert.equal(await pathOf(exts.more.id), null, 'the newer copy was loaded with no question')
    const e = await shown(exts.more)
    assert.deepEqual([e.enabled, e.version, e.needsApproval], [false, '2.0.0', ['cookies']])
    assert.equal(await t.dispatch('extensions.toggle', { id: exts.more.id, profileId: profile.id, enabled: true }), true)
    assert.equal(await pathOf(exts.more.id), left.more)
    const on = await shown(exts.more)
    assert.deepEqual([on.enabled, on.version, on.needsApproval], [true, '2.0.0', undefined])
  })

  await part('L3', 'a newer copy that asks for nothing more is loaded', async () => {
    assert.equal(await pathOf(exts.less.id), left.less)
  })

  await part('L4', 'an extension whose own copy is gone waits for approval, then loads from the copy that is there', async () => {
    assert.equal(await pathOf(exts.gone.id), null, 'another copy than the one the record names was loaded')
    const e = await shown(exts.gone)
    assert.deepEqual([e.enabled, e.needsApproval?.length], [false, 1])
    assert.equal(await t.dispatch('extensions.toggle', { id: exts.gone.id, profileId: profile.id, enabled: true }), true)
    assert.equal(await pathOf(exts.gone.id), left.gone)
  })

  await part('S1', 'a staged package goes at launch when its record is cut off', async () => {
    assert.equal(fs.existsSync(staged), false, 'the staged package is still there')
    assert.equal(fs.existsSync(path.join(other, 'file.txt')), true, 'a folder that is no staged package was removed')
  })

  await part('S2', "nothing is removed through a link in place of a profile's staging folder", async () => {
    const dir = path.join(work, 'plain')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ext54 plain', version: '1.0' }))
    // answered once the launch steps of the second profile are done
    assert.ok((await t.dispatch('extensions.loadUnpacked', { path: dir, profileId: second }))?.id)
    assert.equal(fs.existsSync(linked.file), true, "the link's target was emptied")
  })

  await part('Q1', "a worker's permissions.request asks in no window behind the one in front", async () => {
    const GATES = path.join(repo, 'tests/fixtures/ext-gates2/opt')
    const dir = path.join(work, 'ask')
    fs.mkdirSync(dir)
    for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(GATES, f), path.join(dir, f))
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ manifest_version: 3, name: 'ext54 ask', version: '1.0', optional_permissions: ['contextMenus'], action: {}, background: { service_worker: 'sw.js' } })
    )
    const { id } = await t.dispatch('extensions.loadUnpacked', { path: dir })
    await ev(
      async ({ session, BrowserWindow }, [p, id]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis.__e54 = w
      },
      [partition, id]
    )
    const run = (step, args, ms = 15000) =>
      within(ev((_e, m) => globalThis.__e54.webContents.executeJavaScript(`chrome.runtime.sendMessage(${m})`, true), JSON.stringify({ type: 'run', step, args: args ?? {} })), ms, () => ({ pending: true })).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
    await until(() => run('hello', {}, 2000), (v) => v === true, 'the worker answers', 15000)
    const dispatchIn = (w, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.w, a.command, a.payload), { w, command, payload })
    const W1 = s0.windows.find((w) => !w.incognito).id
    const url = at('/one')
    const itemId = await dispatchIn(W1, 'tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.title === 'page', 'the page')
    // a second window, the one the person is in, on a space of the same profile with no tab in front
    const W2 = await t.dispatch('window.new', {})
    await sleep(800)
    await dispatchIn(W2, 'space.new', { name: 'empty', profileId: profile.id })
    await sleep(500)
    const front = () => ev(({ BaseWindow }, i) => BaseWindow.fromId(i)?.emit('focus'), W2)
    const activeIn = async (w) => (await t.state()).windows.find((x) => x.id === w)?.activeItemId ?? null
    assert.deepEqual([await activeIn(W2), await activeIn(W1)], [null, itemId], 'precondition: a tab in the first window alone')
    // the user action: the extension's button in the first window
    assert.equal(await dispatchIn(W1, 'extensions.openPopup', { id }), true)
    await front()
    await sleep(150)
    const asked = run('call', { ns: 'permissions', fn: 'request', args: [{ permissions: ['contextMenus'] }] })
    const prompts = async () => (await t.state()).windows.filter((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === id)
    const up = await Promise.race([until(prompts, (p) => p.length > 0, 'a question', 6000).catch(() => []), asked.then(() => [])])
    for (const w of up) await dispatchIn(w.id, 'permission.respond', { allow: true, promptId: w.overlay.promptId })
    const r = await asked
    assert.deepEqual([up.map((w) => w.id), r], [[], { err: 'Could not find an active window.' }])
    await ev(() => globalThis.__e54.destroy())
  })
  // (for H1 and H2)
  await t.dispatch('extensions.toggle', { id: exts.off.id, profileId: profile.id, enabled: false })
} finally {
  await B.t.close({ keepProfile: true }).catch((e) => {
    console.log('ext54:', String(e?.message ?? e))
    failures.push('close')
  })
  server.close()
}

// ======================================================================= the third launch
const holder = path.join(userData, 'extension-staging')
fs.renameSync(holder, path.join(work, 'old-staging'))
const held = outside(path.join('holder', path.basename(extensionsDir)))
fs.symlinkSync(path.join(work, 'holder'), holder)
const C = await start()
try {
  await part('S3', 'nothing is removed through a link in place of the folder that holds the staging folders', async () => {
    await until(() => C.pathOf(exts.less.id), Boolean, 'the extensions are loaded', 15000)
    assert.equal(fs.existsSync(held.file), true, "the link's target was emptied")
  })
} finally {
  await C.t.close().catch((e) => {
    console.log('ext54:', String(e?.message ?? e))
    failures.push('close')
  })
}

// ======================================================================= damaged state files (BUGS.md row 2985)
const stateFile = path.join(userData, 'state.json')
await part('H1', 'a held update with a damaged list of added permissions stays held, and the page says so', async () => {
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const entry = saved.settings.extensions.find((x) => x.id === exts.wait.id)
  assert.deepEqual([entry.enabled, entry.needsApproval], [false, ['cookies']], 'precondition: held')
  entry.needsApproval.push(5)
  fs.writeFileSync(stateFile, JSON.stringify(saved))
  const D = await start()
  try {
    await until(() => D.pathOf(exts.less.id), Boolean, 'the extensions are loaded', 15000)
    assert.equal(await D.pathOf(exts.wait.id), null)
    await D.t.dispatch('tab.new', { url: 'swyr://extensions' })
    const said = () =>
      D.ev(({ webContents }) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://extensions'))
        return wc ? wc.executeJavaScript(`[...document.querySelectorAll('[data-testid=extension-needs-approval]')].map((x) => x.textContent)`) : []
      })
    assert.deepEqual(await until(said, (x) => x.length > 0, 'the notice'), ['Needs approval: it adds cookies. The list of what it adds could not be read in full.'])
  } finally {
    await D.t.close()
  }
})
await part('H2', 'with a state.json that does not parse, an extension that was off and a held update stay off', async () => {
  fs.writeFileSync(stateFile, fs.readFileSync(stateFile, 'utf8').slice(0, -20))
  for (const f of [stateFile + '.tmp', stateFile + '.backup']) fs.rmSync(f, { force: true })
  const D = await start()
  try {
    await D.t.waitFor((s) => s.extensions?.some((e) => e.id === exts.wait.id), 'the extensions are listed')
    // (answered once the launch steps are done)
    assert.equal(await D.t.dispatch('extensions.toggle', { id: 'none', profileId: D.profile.id, enabled: false }), false)
    assert.deepEqual([await D.pathOf(exts.off.id), await D.pathOf(exts.wait.id)], [null, null], 'loaded with no question')
    const s = await D.t.state()
    assert.deepEqual(Object.values(exts).map((x) => s.extensions.find((e) => e.id === x.id)).map((e) => [e.enabled, e.needsApproval?.length]), Object.values(exts).map(() => [false, 1]))
    // approved by the person: loaded
    assert.equal(await D.t.dispatch('extensions.toggle', { id: exts.wait.id, profileId: D.profile.id, enabled: true }), true)
    assert.equal(await D.pathOf(exts.wait.id), left.wait)
  } finally {
    await D.t.close()
  }
})

if (failures.length) {
  console.log(`ext54: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext54: all passed')
