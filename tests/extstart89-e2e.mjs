// Which extensions of the store library a start loads (BUGS.md row 2985; the rule is startOf in extensions/Extensions.ts).
// A first profile is made by lathe itself: one store extension that is on, one turned off, one whose update is held for
// approval. Each row then starts lathe hidden on a copy of it, with one thing changed in state.json, reads which
// extensions are loaded, quits, and reads the saved records.
//   W1 to W3  records as lathe writes them: on, off, a held update
//   D1 to D12 records that do not say, well-formed, that the extension is on: not loaded, off, waiting for approval
//   P1 to P6  a folder of the library named by a record that says "unpacked", or given to Load Unpacked: not loaded
//   P10 to P13 a link whose target has a '..' behind another link, and a path that is not there behind a link
//   P9        a path with a '..' in it that leads into the library: not loaded
//   P7, P8    an unpacked extension from a folder of its own: loaded as before, unless the folder is a store extension's
//   L1, L2    an unpacked extension with no key, reached through a link: its id, record and stored values stay
//   O1        a folder the rule did not choose, loaded all the same: unloaded, the record keeps its folder
//   Q1, Q2    two records of one id, one or both unpacked: the same outcome in either order
//   M1 to M3  the data folder is somewhere else than when the records were saved
//   F1        a first start, with no state file and an empty library
// EXTSTART89_ONLY=W1,D3 runs only those rows. The start after an install by the person is tests/ext17-e2e.mjs E8 and E9.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { launch, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('extstart89', 10)
const only = (process.env.EXTSTART89_ONLY || '').split(',').map((x) => x.trim()).filter(Boolean)
const failures = []
async function step(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('extstart89: PASS', id, label)
  } catch (err) {
    console.log('extstart89: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
    failures.push(id)
  }
}

function storeExt() {
  const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' })
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)
  return { id: [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(''), key: der.toString('base64') }
}
const exts = { on: storeExt(), off: storeExt(), held: storeExt(), dev: storeExt() }
/** the three in the library (dev: an unpacked one) */
const names = ['on', 'off', 'held']
const nameOf = (id) => Object.keys(exts).find((k) => exts[k].id === id) ?? id
const UNREAD = 'permissions that could not be read'

// every load the engine is asked for, also of one that is unloaded at once: [key, version, file access]
const engineLog = path.join(tmpDir('swyr-extstart89-log-'), 'engine.cjs')
fs.writeFileSync(
  engineLog,
  `const fs = require('node:fs')
const path = require('node:path')
globalThis.__engineLoads = []
require('electron').app.on('session-created', (ses) => {
  const load = ses.extensions.loadExtension.bind(ses.extensions)
  ses.extensions.loadExtension = (dir, opts) => {
    // (the path as it was given, as the engine reads it)
    const m = JSON.parse(fs.readFileSync(dir + '/manifest.json', 'utf8'))
    globalThis.__engineLoads.push([m.key, m.version, opts?.allowFileAccess === true])
    return load(dir, opts)
  }
})
`
)

async function start(userData) {
  const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1', require: [engineLog] })
  const s = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s.profiles.find((p) => !p.incognito)
  // answered once the profile's extensions had their turn
  await t.dispatch('extensions.toggle', { id: 'none', profileId: profile.id, enabled: false })
  const partition = profile.partition || `persist:profile-${profile.id}`
  /** the store extensions that are loaded, with their versions */
  const loaded = async () => {
    const all = await t.app.evaluate(({ session }, p) => session.fromPartition(p).extensions.getAllExtensions().map((x) => [x.id, x.version]), partition)
    return Object.fromEntries(all.filter(([id]) => names.includes(nameOf(id))).map(([id, v]) => [nameOf(id), v]))
  }
  /** what the engine was asked to load of them (and of the unpacked one) */
  const engine = async () => (await t.app.evaluate(() => globalThis.__engineLoads)).map(([key, ...rest]) => [Object.keys(exts).find((k) => exts[k].key === key), ...rest]).filter(([k]) => k)
  const toggle = (k, enabled) => t.dispatch('extensions.toggle', { id: exts[k].id, profileId: profile.id, enabled })
  return { t, profile, partition, loaded, engine, toggle }
}
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
/** the saved records, by name */
const records = (dir) => {
  const all = stateOf(dir).settings.extensions ?? []
  assert.equal(new Set(all.map((x) => x.id)).size, all.length, 'one record each')
  return Object.fromEntries(all.map((x) => [nameOf(x.id), x]))
}

// ----- the first profile
const base = tmpDir('swyr-extstart89-')
let profileId = ''
const folder = (dir, k, version) => path.join(dir, 'extensions', profileId, exts[k].id, `${version}_0`)
const copy = (k, version, permissions, dir = folder(base, k, version)) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: `extstart89 ${k}`, version, key: exts[k].key, permissions, optional_permissions: ['bookmarks'] }))
  return dir
}
{
  let a = await start(base)
  profileId = a.profile.id
  for (const k of names) {
    // (loaded from its folder in the library, as an install does)
    const dir = copy(k, '1.0.0', ['storage'])
    await a.t.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d).then(() => true), [a.partition, dir])
  }
  await a.t.waitFor((s) => names.every((k) => s.extensions?.some((e) => e.id === exts[k].id && e.enabled)), 'three extensions')
  assert.equal(await a.toggle('off', false), true)
  await a.t.close({ keepProfile: true })
  // an update that asks for more, held; the older copy goes, as after an update check
  copy('held', '2.0.0', ['storage', 'cookies'])
  a = await start(base)
  assert.deepEqual(await a.loaded(), { on: '1.0.0' })
  await a.t.close({ keepProfile: true })
  fs.renameSync(folder(base, 'held', '1.0.0'), path.join(tmpDir('swyr-extstart89-old-'), 'held'))
  // something the person had granted each of them
  const st = stateOf(base)
  for (const x of st.settings.extensions) Object.assign(x, { granted: { permissions: ['bookmarks'], origins: [] }, debugger: 'allow' })
  fs.writeFileSync(path.join(base, 'state.json'), JSON.stringify(st))
}

/**
 * lathe started on a copy of the first profile after change(state, dir) (a text back: that is the file); look: at the
 * running app; savedIn: the data folder the records were saved in, if not this one
 */
async function row(change, look = async () => undefined, savedIn = undefined) {
  const dir = tmpDir('swyr-extstart89-row-')
  for (const f of ['state.json', 'extensions']) fs.cpSync(path.join(base, f), path.join(dir, f), { recursive: true })
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').split(base).join(savedIn ?? dir))
  const rec = Object.fromEntries(st.settings.extensions.map((x) => [nameOf(x.id), x]))
  const text = change?.(rec, st, dir)
  fs.writeFileSync(path.join(dir, 'state.json'), typeof text === 'string' ? text : JSON.stringify(st))
  const a = await start(dir)
  let loaded
  let listed
  let engine
  try {
    loaded = await a.loaded()
    engine = await a.engine()
    listed = Object.fromEntries((await a.t.state()).extensions.filter((e) => names.includes(nameOf(e.id))).map((e) => [nameOf(e.id), [e.enabled, e.needsApproval ?? null]]))
    await look(a, dir)
  } finally {
    await a.t.close({ keepProfile: true })
  }
  return { dir, loaded, engine, listed, saved: records(dir) }
}
/** what is saved of an extension the start held */
const isHeld = (r, k, version, added) => {
  const x = r.saved[k]
  assert.deepEqual([x?.enabled, x?.source, x?.path, x?.needsApproval, x?.granted, x?.debugger], [false, 'store', folder(r.dir, k, version), added, undefined, undefined], `the record of "${k}"`)
  assert.deepEqual(r.listed[k], [false, added], `"${k}" in Extensions`)
}
/** the other two are as in W1 to W3 */
const asBefore = (r, ...which) => {
  const well = { on: [[true, null], '1.0.0'], off: [[false, null], '1.0.0'], held: [[false, ['cookies']], '2.0.0'] }
  for (const k of which) {
    assert.deepEqual(r.listed[k], well[k][0], `"${k}"`)
    assert.deepEqual([r.saved[k].enabled, r.saved[k].needsApproval ?? null, r.saved[k].path, r.saved[k].granted?.permissions], [...well[k][0], folder(r.dir, k, well[k][1]), ['bookmarks']], `the record of "${k}"`)
  }
}

// ======================================================================= records as lathe writes them
let well
const wellFormed = async () => (well ??= await row())
await step('W1', 'a well-formed record that says it is on: loaded', async () => {
  const r = await wellFormed()
  assert.deepEqual(r.loaded, { on: '1.0.0' })
  asBefore(r, 'on')
})
await step('W2', 'a well-formed record that says it is off: not loaded, stays off', async () => {
  const r = await wellFormed()
  assert.equal(r.loaded.off, undefined)
  asBefore(r, 'off')
})
await step('W3', 'a held update: the new copy is not loaded, and Extensions says what it adds', async () => {
  const r = await row(null, async (a) => {
    await a.t.dispatch('tab.new', { url: 'swyr://extensions' })
    let said = []
    for (const end = Date.now() + 10000; !said.length && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      said = await a.t.app.evaluate(({ webContents }) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://extensions'))
        return wc ? wc.executeJavaScript(`[...document.querySelectorAll('[data-testid=extension-needs-approval]')].map((x) => x.textContent)`) : []
      })
    }
    assert.deepEqual(said, ['Update needs approval: it adds cookies'])
  })
  assert.equal(r.loaded.held, undefined)
  asBefore(r, 'held')
})

// ======================================================================= records that do not say, well-formed, that it is on
await step('D1', 'a source that is not readable, on one that was on', async () => {
  const r = await row((rec) => void (rec.on.source = 5))
  assert.deepEqual(r.loaded, {})
  isHeld(r, 'on', '1.0.0', [UNREAD])
  asBefore(r, 'off', 'held')
})
await step('D2', 'a source that is not readable, on a held update', async () => {
  const r = await row((rec) => void (rec.held.source = ['store']))
  assert.deepEqual(r.loaded, { on: '1.0.0' }, 'the new copy was loaded')
  isHeld(r, 'held', '2.0.0', ['cookies', UNREAD])
  asBefore(r, 'on', 'off')
})
await step('D3', 'an empty approval list on a held update: Approve is still needed, and then it loads and stays on', async () => {
  const r = await row((rec) => void (rec.held.needsApproval = []))
  assert.deepEqual(r.loaded, { on: '1.0.0' }, 'the new copy was loaded')
  isHeld(r, 'held', '2.0.0', [UNREAD])
  asBefore(r, 'on', 'off')
  let a = await start(r.dir)
  try {
    assert.deepEqual(await a.loaded(), { on: '1.0.0' })
    assert.equal(await a.toggle('held', true), true)
    assert.deepEqual(await a.loaded(), { on: '1.0.0', held: '2.0.0' })
  } finally {
    await a.t.close({ keepProfile: true })
  }
  const saved = records(r.dir).held
  assert.deepEqual([saved.enabled, 'needsApproval' in saved], [true, false])
  a = await start(r.dir)
  try {
    assert.deepEqual(await a.loaded(), { on: '1.0.0', held: '2.0.0' }, 'after the next start')
  } finally {
    await a.t.close({ keepProfile: true })
  }
})
await step('D4', 'an approval list with an entry that is no text, on a held update', async () => {
  const r = await row((rec) => void rec.held.needsApproval.push(5))
  assert.deepEqual(r.loaded, { on: '1.0.0' }, 'the new copy was loaded')
  isHeld(r, 'held', '2.0.0', ['cookies', UNREAD])
  asBefore(r, 'on', 'off')
})
const noneLoads = (r) => {
  assert.deepEqual(r.loaded, {}, 'loaded with no record that says so')
  for (const [k, v] of [['on', '1.0.0'], ['off', '1.0.0'], ['held', '2.0.0']]) isHeld(r, k, v, [UNREAD])
}
await step('D5', 'records that are null: nothing of the library loads', async () => noneLoads(await row((_rec, st) => void (st.settings.extensions = [null, null, null]))))
await step('D6', 'extensions that are no list: nothing of the library loads', async () => noneLoads(await row((_rec, st) => void (st.settings.extensions = {}))))
await step('D7', 'a state rebuilt from nothing: nothing of the library loads', async () => noneLoads(await row((_rec, st) => JSON.stringify(st).slice(0, -20))))
await step('D8', 'a list with no record of an extension that is in the library', async () => {
  const r = await row((rec, st) => void (st.settings.extensions = [rec.off, rec.held]))
  assert.deepEqual(r.loaded, {})
  isHeld(r, 'on', '1.0.0', [UNREAD])
  asBefore(r, 'off', 'held')
})
await step('D9', 'the folder the record names is gone, and another copy is there', async () => {
  const r = await row((_rec, _st, dir) => fs.renameSync(folder(dir, 'on', '1.0.0'), folder(dir, 'on', '3.0.0')))
  assert.deepEqual(r.loaded, {})
  isHeld(r, 'on', '3.0.0', [UNREAD])
  asBefore(r, 'off', 'held')
})
await step('D10', 'the folder the record names is not in the library', async () => {
  const r = await row((rec, _st, dir) => {
    rec.on.path = path.join(dir, 'elsewhere', exts.on.id, '1.0.0_0')
    fs.cpSync(folder(dir, 'on', '1.0.0'), rec.on.path, { recursive: true })
  })
  assert.deepEqual(r.loaded, {})
  isHeld(r, 'on', '1.0.0', [UNREAD])
  asBefore(r, 'off', 'held')
})
await step('D11', 'a record that says it is on and has an update to approve', async () => {
  const r = await row((rec) => void (rec.held.enabled = true))
  assert.deepEqual(r.loaded, { on: '1.0.0' }, 'the new copy was loaded')
  isHeld(r, 'held', '2.0.0', ['cookies'])
  asBefore(r, 'on', 'off')
})
await step('D12', 'two records of one extension, one of them on', async () => {
  const r = await row((rec, st) => void st.settings.extensions.push({ ...rec.held, enabled: true, needsApproval: undefined }))
  assert.deepEqual(r.loaded, { on: '1.0.0' }, 'the new copy was loaded')
  isHeld(r, 'held', '2.0.0', ['cookies', UNREAD])
  asBefore(r, 'on', 'off')
})

// ======================================================================= a folder of the library that is called unpacked
const other = (n) => String.fromCharCode(97 + n).repeat(32)
/** a record of another id that says "unpacked" and names a folder */
const names1 = (st, n, dir) => void st.settings.extensions.push({ id: other(n), path: dir, enabled: true, profileId, source: 'unpacked', version: '1.0.0' })
/** a start on these loads what W1 to W3 load and nothing else, for however short a time, and the extra records are off */
const onlyWell = (r, ...extra) => {
  assert.deepEqual(r.engine, [['on', '1.0.0', false]], 'what the engine was asked to load')
  assert.deepEqual(r.loaded, { on: '1.0.0' })
  asBefore(r, 'on', 'off', 'held')
  for (const n of extra) assert.deepEqual([r.saved[other(n)]?.enabled, r.saved[other(n)]?.needsApproval], [false, [UNREAD]], 'the record that names it')
}
/** a copy of "on" beside the one its record names, that asks for more */
const sibling = (dir) => copy('on', '0.9.0', ['storage', 'cookies'], folder(dir, 'on', '0.9.0'))
await step('P1', 'a record of another id names the folder of one that is on', async () => onlyWell(await row((_rec, st, dir) => names1(st, 0, folder(dir, 'on', '1.0.0'))), 0))
await step('P2', 'it names a copy beside that folder, which asks for more', async () => onlyWell(await row((_rec, st, dir) => names1(st, 0, sibling(dir))), 0))
await step('P3', 'it names the new copy of a held update', async () => onlyWell(await row((_rec, st, dir) => names1(st, 0, folder(dir, 'held', '2.0.0'))), 0))
await step('P4', 'the same three with the path in other letter case', async () => {
  const r = await row((_rec, st, dir) => {
    const upper = (p) => path.join(dir, path.relative(dir, p).toUpperCase())
    if (!fs.existsSync(upper(folder(dir, 'on', '1.0.0')))) return // (a volume where letter case matters has no such folder)
    names1(st, 0, upper(folder(dir, 'on', '1.0.0')))
    names1(st, 1, upper(sibling(dir)))
    names1(st, 2, upper(folder(dir, 'held', '2.0.0')))
  })
  onlyWell(r, ...[0, 1, 2].filter((n) => r.saved[other(n)]))
})
await step('P5', 'the same three through a link outside the library', async () => {
  const r = await row((_rec, st, dir) => {
    const link = path.join(tmpDir('swyr-extstart89-link-'), 'link')
    fs.symlinkSync(path.join(dir, 'extensions'), link)
    const through = (p) => path.join(link, path.relative(path.join(dir, 'extensions'), p))
    names1(st, 0, through(folder(dir, 'on', '1.0.0')))
    names1(st, 1, through(sibling(dir)))
    names1(st, 2, through(folder(dir, 'held', '2.0.0')))
  })
  onlyWell(r, 0, 1, 2)
})
await step('P6', 'Load Unpacked with a folder of the library is refused, and the records stay', async () => {
  const r = await row(null, async (a, dir) => {
    for (const p of [folder(dir, 'on', '1.0.0'), folder(dir, 'held', '2.0.0')]) {
      assert.deepEqual(await a.t.dispatch('extensions.loadUnpacked', { path: p }), { error: 'That folder belongs to an extension from the store.' })
    }
    assert.deepEqual(await a.engine(), [['on', '1.0.0', false]])
  })
  onlyWell(r)
  assert.equal(r.saved.on.source, 'store')
})
/** the unpacked one, in a folder of its own */
const devFolder = () => copy('dev', '1.0.0', ['storage'], path.join(tmpDir('swyr-extstart89-dev-'), 'dev'))
const devRecord = (dir, more = {}) => ({ id: exts.dev.id, path: dir, enabled: true, profileId, source: 'unpacked', version: '1.0.0', ...more })
await step('P7', 'an unpacked extension from a folder of its own: loaded with file access, off and on again', async () => {
  const own = devFolder()
  const r = await row((_rec, st) => void st.settings.extensions.push(devRecord(own)), async (a) => {
    assert.equal(await a.toggle('dev', false), true)
    assert.equal(await a.toggle('dev', true), true)
  })
  assert.deepEqual(r.engine.sort(), [['dev', '1.0.0', true], ['on', '1.0.0', false]])
  assert.deepEqual([r.saved.dev.enabled, r.saved.dev.source, r.saved.dev.path, r.saved.dev.needsApproval], [true, 'unpacked', fs.realpathSync(own), undefined])
  asBefore(r, 'on', 'off', 'held')
})

await step('P8', 'a record of another id names a folder outside the library with the id of a store extension that is off: that one stays off', async () => {
  const away = copy('off', '1.0.0', ['storage', 'cookies'], path.join(tmpDir('swyr-extstart89-dev-'), 'off'))
  const r = await row((_rec, st) => names1(st, 0, away))
  onlyWell(r)
  assert.equal(r.saved.off.source, 'store')
})
await step('P9', "a path with a '..' in it that leads to the folder of one that is on, as text or by way of a link", async () => {
  const r = await row((_rec, st, dir) => {
    const own = tmpDir('swyr-extstart89-dots-')
    names1(st, 0, [own, '..', path.basename(dir), path.relative(dir, folder(dir, 'on', '1.0.0'))].join('/'))
    // (as text this one is <own>/1.0.0_0, which is not there; followed through the link it is the library's)
    fs.symlinkSync(folder(dir, 'on', '1.0.0'), path.join(own, 'link'))
    names1(st, 1, [own, 'link', '..', '1.0.0_0'].join('/'))
    assert.ok(st.settings.extensions.slice(-2).every((x) => fs.realpathSync.native(x.path) === folder(dir, 'on', '1.0.0')))
  })
  onlyWell(r, 0)
})
/**
 * a link, outside the library, that the system resolves to the new copy of the held update, and that read as text leads to
 * the link's own folder: pick -> hop/.., hop -> a folder in that copy
 */
const pick = (dir) => {
  const own = tmpDir('swyr-extstart89-hop-')
  const at = folder(dir, 'held', '2.0.0')
  fs.mkdirSync(path.join(at, 'sub'))
  fs.symlinkSync(path.join(at, 'sub'), path.join(own, 'hop'))
  fs.symlinkSync('hop/..', path.join(own, 'pick'))
  assert.deepEqual([fs.realpathSync.native(path.join(own, 'pick')), fs.realpathSync(path.join(own, 'pick'))], [at, own])
  return path.join(own, 'pick')
}
await step('P10', "Load Unpacked with a link to 'hop/..', which leads to a held update: refused, and the update stays held", async () => {
  let at
  const r = await row((_rec, _st, dir) => void (at = pick(dir)), async (a) => {
    assert.deepEqual(await a.t.dispatch('extensions.loadUnpacked', { path: at }), { error: 'That folder belongs to an extension from the store.' })
    assert.deepEqual(await a.engine(), [['on', '1.0.0', false]])
  })
  onlyWell(r)
})
/** the record of the held update, as one of an unpacked extension that names the link */
const calledUnpacked = (rec, dir, enabled) => {
  Object.assign(rec.held, { path: pick(dir), source: 'unpacked', enabled })
  delete rec.held.needsApproval
}
await step('P11', 'a saved record that says "unpacked" and names that link: not loaded, held', async () => {
  const r = await row((rec, _st, dir) => calledUnpacked(rec, dir, true))
  assert.deepEqual([r.engine, r.loaded], [[['on', '1.0.0', false]], { on: '1.0.0' }])
  isHeld(r, 'held', '2.0.0', [UNREAD])
  asBefore(r, 'on', 'off')
})
await step('P12', 'such a record that is off, turned on, off and on: loaded as the store extension it is, with no file access', async () => {
  const r = await row((rec, _st, dir) => calledUnpacked(rec, dir, false), async (a) => {
    for (const enabled of [true, false, true]) assert.equal(await a.toggle('held', enabled), true)
    assert.deepEqual(await a.loaded(), { on: '1.0.0', held: '2.0.0' })
    assert.deepEqual(await a.engine(), [['on', '1.0.0', false], ['held', '2.0.0', false], ['held', '2.0.0', false]])
  })
  assert.deepEqual([r.saved.held.source, r.saved.held.path, r.saved.held.enabled], ['store', folder(r.dir, 'held', '2.0.0'), true])
  asBefore(r, 'on', 'off')
})
await step('P13', 'a saved record that says "unpacked" and names a folder that is not there, behind a link into the library', async () => {
  const r = await row((_rec, st, dir) => {
    const link = path.join(tmpDir('swyr-extstart89-link-'), 'link')
    fs.symlinkSync(path.dirname(folder(dir, 'on', '1.0.0')), link)
    names1(st, 0, path.join(link, '9.0.0_0'))
  })
  onlyWell(r, 0)
})
/** an unpacked extension with no key: its id comes from the path the engine is given */
const keyless = (dir) => {
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'extstart89 keyless', version: '1.0.0', permissions: ['storage'] }))
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><title>keyless</title>')
}
const idOfPath = (p) => [...crypto.createHash('sha256').update(p).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
/** runs code in a page of the extension */
const inPage = (a, id, code) =>
  a.t.app.evaluate(async ({ session, BrowserWindow }, [p, i, js]) => {
    const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
    try {
      await w.loadURL(`chrome-extension://${i}/page.html`)
      return await w.webContents.executeJavaScript(js, true)
    } finally {
      w.destroy()
    }
  }, [a.partition, id, code])
const keylessLoaded = (a) => a.t.app.evaluate(({ session }, p) => session.fromPartition(p).extensions.getAllExtensions().filter((x) => x.name === 'extstart89 keyless').map((x) => x.id), a.partition)
/**
 * loaded with Load Unpacked from the path at; between() while lathe is not running; then two more starts, and off and on
 * in each way: one id, one record that names the path, the stored value still there
 */
const staysOne = async (at, between = () => undefined) => {
  const dir = tmpDir('swyr-extstart89-link-data-')
  const id = idOfPath(at)
  const one = (enabled) => assert.deepEqual(stateOf(dir).settings.extensions.map((x) => [x.id, x.path, x.enabled]), [[id, at, enabled]], 'the saved records')
  const running = async (fn) => {
    const a = await start(dir)
    try {
      await fn(a, (enabled) => a.t.dispatch('extensions.toggle', { id, profileId: a.profile.id, enabled }))
    } finally {
      await a.t.close({ keepProfile: true })
    }
  }
  await running(async (a) => {
    assert.equal((await a.t.dispatch('extensions.loadUnpacked', { path: at })).id, id)
    await inPage(a, id, "chrome.storage.local.set({ kept: 'yes' })")
  })
  one(true)
  between()
  await running(async (a, turn) => {
    assert.deepEqual(await keylessLoaded(a), [id], 'after a new start')
    assert.deepEqual(await inPage(a, id, "chrome.storage.local.get('kept')"), { kept: 'yes' })
    // (Load Unpacked with a folder that is loaded finds it)
    assert.equal((await a.t.dispatch('extensions.loadUnpacked', { path: at })).id, id)
    assert.equal(await turn(false), true)
    assert.deepEqual(await keylessLoaded(a), [])
    assert.equal(await turn(true), true)
    assert.deepEqual(await keylessLoaded(a), [id])
    assert.equal(await turn(false), true)
  })
  one(false)
  await running(async (a, turn) => {
    assert.deepEqual(await keylessLoaded(a), [], 'off after a new start')
    assert.equal(await turn(true), true)
    assert.deepEqual(await keylessLoaded(a), [id])
    assert.deepEqual(await inPage(a, id, "chrome.storage.local.get('kept')"), { kept: 'yes' })
  })
  one(true)
}
await step('L1', 'an unpacked extension with no key, loaded through a link', async () => {
  const own = tmpDir('swyr-extstart89-link-')
  keyless(path.join(own, 'project'))
  fs.symlinkSync(path.join(own, 'project'), path.join(own, 'link'))
  await staysOne(path.join(own, 'link'))
})
await step('L2', 'an unpacked extension with no key whose folder was moved, with a link left in its place', async () => {
  const own = tmpDir('swyr-extstart89-link-')
  const at = path.join(own, 'project')
  keyless(at)
  await staysOne(at, () => {
    fs.renameSync(at, path.join(own, 'moved'))
    fs.symlinkSync(path.join(own, 'moved'), at)
  })
})
await step('O1', 'a copy that asks for more, loaded without the person asking for it: unloaded, and the record keeps its folder', async () => {
  const r = await row((_rec, _st, dir) => void sibling(dir), async (a, dir) => {
    await a.t.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d).then(() => true), [a.partition, folder(dir, 'on', '0.9.0')])
    let left = await a.loaded()
    for (const end = Date.now() + 5000; left.on && Date.now() < end; await new Promise((r) => setTimeout(r, 50))) left = await a.loaded()
    assert.deepEqual(left, {})
  })
  asBefore(r, 'on', 'off', 'held')
  assert.equal(r.saved.on.version, '1.0.0')
})

// ======================================================================= two records of one id
await step('Q1', 'one is unpacked from a folder of its own, one is from the store: held, in either order', async () => {
  const own = copy('on', '1.0.0', ['storage', 'cookies'], path.join(tmpDir('swyr-extstart89-dev-'), 'on'))
  const both = []
  for (const flip of [false, true]) {
    const r = await row((rec, st) => {
      const two = [{ ...rec.on, path: own, source: 'unpacked' }, rec.on]
      st.settings.extensions = [...(flip ? two.reverse() : two), rec.off, rec.held]
    })
    assert.deepEqual([r.engine, r.loaded], [[], {}], flip ? 'store first' : 'unpacked first')
    isHeld(r, 'on', '1.0.0', [UNREAD])
    asBefore(r, 'off', 'held')
    both.push({ ...r.saved.on, path: path.relative(r.dir, r.saved.on.path) })
  }
  assert.deepEqual(both[0], both[1])
})
await step('Q2', 'both are unpacked from one folder, one says it is off: off, in either order', async () => {
  const own = devFolder()
  const both = []
  for (const flip of [false, true]) {
    const r = await row((_rec, st) => {
      const two = [devRecord(own), devRecord(own, { enabled: false })]
      st.settings.extensions.push(...(flip ? two.reverse() : two))
    })
    assert.deepEqual(r.engine, [['on', '1.0.0', false]], flip ? 'off first' : 'on first')
    assert.deepEqual([r.saved.dev.enabled, r.saved.dev.source, r.saved.dev.path], [false, 'unpacked', own])
    both.push(r.saved.dev)
  }
  assert.deepEqual(both[0], both[1])
})

// ======================================================================= a data folder that is somewhere else now
/** as W1 to W3, with the folders as they are called now, and one that is off can be turned on */
const moved = async (savedIn) => {
  const r = await row(null, undefined, savedIn)
  onlyWell(r)
  const a = await start(r.dir)
  try {
    assert.equal(await a.toggle('off', true), true)
    assert.deepEqual(await a.loaded(), { on: '1.0.0', off: '1.0.0' })
  } finally {
    await a.t.close({ keepProfile: true })
  }
}
await step('M1', 'a data folder copied to another place, the first one still there', () => moved(base))
await step('M2', 'a data folder moved to another place', () => moved(path.join(base, 'gone')))
await step('M3', 'a moved data folder whose library has a link to a folder outside in place of the one that is named', async () => {
  const r = await row((_rec, _st, dir) => {
    const at = folder(dir, 'on', '1.0.0')
    const away = path.join(tmpDir('swyr-extstart89-away-'), exts.on.id, '1.0.0_0')
    fs.mkdirSync(path.dirname(away))
    fs.renameSync(at, away)
    fs.symlinkSync(away, at)
  }, undefined, path.join(base, 'gone'))
  assert.deepEqual([r.engine, r.loaded], [[], {}])
  assert.deepEqual([r.saved.on.enabled, r.saved.on.needsApproval], [false, [UNREAD]])
  asBefore(r, 'off', 'held')
})

await step('F1', 'a first start, with no state file and an empty library: no extension and no record', async () => {
  const dir = tmpDir('swyr-extstart89-first-')
  const a = await start(dir)
  try {
    assert.deepEqual([await a.loaded(), (await a.t.state()).extensions], [{}, []])
  } finally {
    await a.t.close({ keepProfile: true })
  }
  assert.deepEqual(records(dir), {})
})

if (failures.length) {
  console.log(`extstart89: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('extstart89: all passed')
