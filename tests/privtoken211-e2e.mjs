// A GitHub token given for a Live Folder in a private window is that window's own (BUGS.md rows 2957 and 2958). Hidden
// launches with temporary profiles, made-up tokens and a local server that stands in for GitHub's search.
//   T1  a token typed in New Live Folder in a private window leaves the stored one as it is, while the window is open and
//       after it closed, and is in no file and in nothing the app printed
//   T2  a regular window's folder still sends the stored token, also when every folder is refreshed at once
//   T3  the private window's own folder sends the token given there while the window is open
//   T4  with no token stored, one given in a private window makes no secrets file, and neither another private window nor
//       the next one after it closed has or sends it (each has a profile of its own, so this does not show that the
//       token is dropped from memory at the close)
//   T5  a token given in a regular window is stored, for a new folder, an edited one and by itself, and can be cleared
//   T6  a token given in Edit Live Folder in a private window: the same as T1 to T3
//   T7  liveFolder.setToken in a private window: the stored token is neither replaced nor cleared, and once cleared there
//       that window's folder sends none
// PRIVTOKEN211_ONLY=T1[,T4] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('privtoken211', 8)
const only = (process.env.PRIVTOKEN211_ONLY || '').split(',').filter(Boolean)
const failures = []

const STORED = 'made-up-token-of-the-regular-window'
const PRIVATE = 'made-up-token-of-the-private-window'
/** failures name whose token it was, not its text */
const whose = (header) => (header === undefined ? 'none' : header === `Bearer ${STORED}` ? 'stored' : header === `Bearer ${PRIVATE}` ? 'private' : 'another')

/** what the server was asked: the folder's query, and whose token came with it */
let asked = []
const server = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x')
  if (pathname === '/search/issues') asked.push({ q: searchParams.get('q'), sent: whose(req.headers.authorization) })
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const local = `http://127.0.0.1:${server.address().port}`

// the app asks api.github.com by its fixed address: its own fetch goes to the local server instead, and to nowhere else.
// Neither the page engine nor the main process resolves a name of another host
const preload = path.join(tmpDir('swyr-privtoken211-'), 'local-only.cjs')
fs.writeFileSync(
  preload,
  `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
const dns = require('node:dns')
const lookup = dns.lookup
const refused = (globalThis.__refusedHosts = [])
const no = (host) => {
  refused.push(host)
  return Object.assign(new Error('no other host in this test'), { code: 'ENOTFOUND' })
}
dns.lookup = (host, ...rest) => (host === '127.0.0.1' || host === 'localhost' ? lookup(host, ...rest) : void process.nextTick(rest.at(-1), no(host)))
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url))
  if (u.origin !== 'https://api.github.com') throw no(u.host)
  return real(${JSON.stringify(local)} + u.pathname + u.search, init)
}
`
)
delete process.env.SWYR_TEST_HOST_RULES

const hook = (t, name, ...args) => t.app.evaluate((_e, [n, a]) => globalThis.__swyr[n](...a), [name, args])
const run = (t, w, command, payload) => hook(t, 'dispatchIn', w, command, payload)
async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await Promise.resolve(fn()).catch(() => null)
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  asked = []
  const dir = tmpDir(`swyr-privtoken211-${id}-`)
  let printed = ''
  let t
  try {
    t = await launch({ userData: dir, require: [preload] })
    for (const s of [t.app.process().stdout, t.app.process().stderr]) s?.on('data', (d) => (printed += d))
    const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
    await fn({ t, dir, regular: s.windows[0].id, printed: () => printed })
    assert.deepEqual(await t.app.evaluate(() => globalThis.__refusedHosts), [], 'other hosts the main process asked for')
    console.log('privtoken211: PASS', id, label)
  } catch (err) {
    console.log('privtoken211: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(id)
  } finally {
    await t?.close()
  }
}

async function newPrivate(t) {
  const before = (await t.state()).windows.length
  const id = await t.dispatch('window.newIncognito')
  await t.waitFor((s) => s.windows.length === before + 1, 'the private window')
  return id
}
async function closePrivate(t, id) {
  const profiles = (await t.state()).profiles.filter((p) => p.incognito).length
  await run(t, id, 'window.close').catch(() => undefined)
  await t.waitFor((s) => !s.windows.some((w) => w.id === id) && s.profiles.filter((p) => p.incognito).length === profiles - 1, 'the private window closed')
}

const secretsFile = (dir) => path.join(dir, 'secrets.bin')
const bytes = (dir) => (fs.existsSync(secretsFile(dir)) ? fs.readFileSync(secretsFile(dir), 'base64') : null)
/** the token in the secrets file, read as the next launch would: 'stored', 'private', 'none' or 'another' */
async function onDisk(t, dir) {
  const stored = await hook(t, 'secretsReadFresh', dir, 'githubToken', STORED)
  if (!stored.has) return 'none'
  if (stored.same) return 'stored'
  return (await hook(t, 'secretsReadFresh', dir, 'githubToken', PRIVATE)).same ? 'private' : 'another'
}
/** what a window is told: whether a token is set */
const told = (t, w) => hook(t, 'overlayEvalIn', w, 'window.swyr.getState().then((v) => v.secrets.githubToken)')

/** a new folder of a window, with the query that names it; what its first fetch sent */
async function newFolder(t, w, name, token) {
  const id = await run(t, w, 'liveFolder.new', { name, source: 'github-prs', sourceConfig: { query: name, ...(token ? { token } : {}) } })
  const first = await until(() => asked.find((a) => a.q.includes(name)), `the first fetch of ${name}`)
  return { id, name, first: first.sent }
}
/** refreshes a folder: whose token went with it (an edit just before starts a refresh of its own, which counts too) */
async function sends(t, w, folder) {
  const from = asked.length
  assert.deepEqual(await run(t, w, 'liveFolder.refresh', { itemId: folder.id }), { ok: true, count: 0 }, `the refresh of ${folder.name}`)
  return [...new Set(asked.slice(from).filter((a) => a.q.includes(folder.name)).map((a) => a.sent))]
}
async function withStored(t, dir, regular) {
  assert.equal(await run(t, regular, 'liveFolder.setToken', { token: STORED }), true)
  assert.equal(await onDisk(t, dir), 'stored', 'the regular window\'s token is stored')
  return bytes(dir)
}

/** New Live Folder in a window, filled in as a person does */
async function typeNewFolder(t, w, query, token) {
  await run(t, w, 'liveFolder.editor')
  await until(() => hook(t, 'overlayEvalIn', w, `Boolean(document.querySelector('[aria-label="GitHub token"]'))`), 'the dialog')
  await hook(
    t,
    'overlayEvalIn',
    w,
    `(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      for (const [label, text] of ${JSON.stringify([['Name', query], ['Search query', query], ['GitHub token', token]])}) {
        const field = document.querySelector('input[aria-label="' + label + '"]')
        set.call(field, text)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })()`
  )
  await sleep(200)
  await hook(t, 'overlayEvalIn', w, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Create').click()`)
  return (await t.waitFor((s) => s.items.some((i) => i.kind === 'liveFolder' && i.title === query), 'the folder')).items.find((i) => i.title === query).id
}

function filesWith(dir, text) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue
    const file = path.join(e.parentPath, e.name)
    try {
      if (fs.readFileSync(file).includes(text)) out.push(path.relative(dir, file))
    } catch {
      /* gone since the folder was listed */
    }
  }
  return out
}

await part('T1', 'a token typed in New Live Folder in a private window leaves the stored one as it is', async ({ t, dir, regular, printed }) => {
  const before = await withStored(t, dir, regular)
  const priv = await newPrivate(t)
  await typeNewFolder(t, priv, 'repo:made-up/typed', PRIVATE)
  await until(() => asked.some((a) => a.q.includes('repo:made-up/typed')), 'the first fetch')
  const during = [await onDisk(t, dir), bytes(dir) === before]
  await closePrivate(t, priv)
  const after = [await onDisk(t, dir), bytes(dir) === before]
  assert.deepEqual({ during, after }, { during: ['stored', true], after: ['stored', true] }, 'the token in the secrets file, and whether the file is as it was')
  assert.deepEqual(filesWith(dir, PRIVATE), [], 'files with the token in them')
  assert.ok(!printed().includes(PRIVATE), 'the app printed the token')
})

await part('T2', 'a regular window\'s folder still sends the stored token', async ({ t, dir, regular }) => {
  await withStored(t, dir, regular)
  const mine = await newFolder(t, regular, 'repo:made-up/regular')
  assert.equal(mine.first, 'stored', 'before')
  const priv = await newPrivate(t)
  await newFolder(t, priv, 'repo:made-up/private', PRIVATE)
  const during = await sends(t, regular, mine)
  asked = []
  assert.equal(await run(t, regular, 'liveFolder.refreshAll'), 2, 'the folders refreshed')
  const all = asked.filter((a) => a.q.includes(mine.name)).map((a) => a.sent)
  await closePrivate(t, priv)
  assert.deepEqual({ during, all, after: await sends(t, regular, mine) }, { during: ['stored'], all: ['stored'], after: ['stored'] })
})

await part('T3', 'the private window\'s own folder sends the token given there', async ({ t, dir, regular }) => {
  await withStored(t, dir, regular)
  const priv = await newPrivate(t)
  const own = await newFolder(t, priv, 'repo:made-up/private', PRIVATE)
  assert.equal(own.first, 'private', 'its first fetch')
  assert.deepEqual(await sends(t, priv, own), ['private'], 'a refresh')
  assert.equal(await told(t, priv), true, 'the private window is told that a token is set')
})

await part('T4', 'no other private window has the token, nor the next one, and no secrets file is made', async ({ t, dir, regular }) => {
  const priv = await newPrivate(t)
  const own = await newFolder(t, priv, 'repo:made-up/private', PRIVATE)
  assert.equal(own.first, 'private', 'its first fetch')
  const seen = {}
  const look = async (when, w) => {
    const folder = await newFolder(t, w, `repo:made-up/${when}`)
    seen[when] = { has: await run(t, w, 'liveFolder.hasToken'), told: await told(t, w), sends: folder.first }
  }
  const other = await newPrivate(t)
  await look('other', other)
  await closePrivate(t, other)
  assert.deepEqual(await sends(t, priv, own), ['private'], 'the first private window, after the other one closed')
  await closePrivate(t, priv)
  await look('next', await newPrivate(t))
  await look('regular', regular)
  const none = { has: false, told: false, sends: 'none' }
  assert.deepEqual({ ...seen, file: bytes(dir) !== null }, { other: none, next: none, regular: none, file: false })
})

await part('T5', 'a token given in a regular window is stored, and can be cleared', async ({ t, dir, regular }) => {
  const folder = await newFolder(t, regular, 'repo:made-up/regular', STORED)
  assert.equal(folder.first, 'stored', 'the first fetch')
  assert.equal(await onDisk(t, dir), 'stored', 'a new folder')
  assert.equal(await run(t, regular, 'liveFolder.setToken', { token: '' }), false)
  assert.equal(await onDisk(t, dir), 'none', 'cleared')
  assert.deepEqual(await sends(t, regular, folder), ['none'], 'cleared')
  assert.equal(await run(t, regular, 'liveFolder.edit', { itemId: folder.id, source: 'github-prs', sourceConfig: { query: folder.name, token: STORED } }), true)
  assert.equal(await onDisk(t, dir), 'stored', 'an edited folder')
  assert.deepEqual(await sends(t, regular, folder), ['stored'], 'an edited folder')
  assert.equal(await told(t, regular), true, 'the window is told that a token is set')
})

await part('T6', 'a token given in Edit Live Folder in a private window leaves the stored one as it is', async ({ t, dir, regular }) => {
  const before = await withStored(t, dir, regular)
  const mine = await newFolder(t, regular, 'repo:made-up/regular')
  const priv = await newPrivate(t)
  const own = await newFolder(t, priv, 'repo:made-up/private')
  const edit = (token) => run(t, priv, 'liveFolder.edit', { itemId: own.id, source: 'github-prs', sourceConfig: { query: own.name, token } })
  assert.equal(await edit(PRIVATE), true)
  assert.deepEqual(await sends(t, priv, own), ['private'], 'the private window\'s folder')
  const given = [await onDisk(t, dir), bytes(dir) === before, await sends(t, regular, mine)]
  assert.equal(await edit(''), true)
  const cleared = [await onDisk(t, dir), bytes(dir) === before, await sends(t, regular, mine)]
  assert.deepEqual({ given, cleared }, { given: ['stored', true, ['stored']], cleared: ['stored', true, ['stored']] })
})

await part('T7', 'liveFolder.setToken in a private window neither replaces nor clears the stored token', async ({ t, dir, regular }) => {
  const before = await withStored(t, dir, regular)
  const mine = await newFolder(t, regular, 'repo:made-up/regular')
  const priv = await newPrivate(t)
  const own = await newFolder(t, priv, 'repo:made-up/private')
  const look = async () => ({ file: await onDisk(t, dir), same: bytes(dir) === before, regular: await sends(t, regular, mine), private: await sends(t, priv, own), has: [await run(t, regular, 'liveFolder.hasToken'), await run(t, priv, 'liveFolder.hasToken')] })
  assert.equal(await run(t, priv, 'liveFolder.setToken', { token: PRIVATE }), true)
  const given = await look()
  assert.equal(await run(t, priv, 'liveFolder.setToken', { token: '' }), false)
  const cleared = await look()
  assert.deepEqual({ given, cleared }, {
    given: { file: 'stored', same: true, regular: ['stored'], private: ['private'], has: [true, true] },
    cleared: { file: 'stored', same: true, regular: ['stored'], private: ['none'], has: [true, false] }
  })
})

server.close()
if (failures.length) {
  console.log('privtoken211: FAILED', failures.join(', '))
  process.exit(1)
}
console.log('privtoken211: all passed')
process.exit(0)
