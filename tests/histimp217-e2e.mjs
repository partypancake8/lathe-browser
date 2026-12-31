// Importing history when it does not all fit under the 50,000 entries a profile keeps (HISTORY_LIMIT in
// src/main/history/History.ts). Hidden launches with a temporary profile folder and made-up history databases; no page of
// them is opened.
//   H1  own visits, older than all of the file's, are still there after an import that goes past the limit, and what was
//       added are the newest of the file
//   H2  the numbers returned and shown are the visits really added and those of the file left out, also when the file
//       alone has more than the limit, and when it is imported again; the own visits are newer than the file's
//   H3  own history at the limit: nothing is imported, the message says so, and the own visits are as they were
//   H4  a small import adds every visit of the file
//   H5  the same small file again adds nothing, and nothing is there twice
//   H6  the message of a small import names what was added and nothing left out (before the change this fails only
//       because test runs did not show the message, not because its text differed)
//   H7  a file with a million pages, three of its oldest in the history already: the own visits stay, the numbers are
//       right, and no more rows are loaded than are added (`loaded`, which import.history returns in test runs only)
//   H8  entries of the file whose time is no date, imported before, take no room from new ones when the history is nearly full
// HISTIMP217_ONLY=H1[,H3] runs only those steps.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('histimp217', 6)

const LIMIT = 50000
const only = (process.env.HISTIMP217_ONLY ?? '').split(',').filter(Boolean)
const failed = []

const server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>page</title>'))
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`

const work = tmpDir('swyr-histimp217-')
// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host
const names = path.join(work, 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\n`)
delete process.env.SWYR_TEST_HOST_RULES

const DAY = 86_400_000
const start = Date.now() - 100 * DAY
/** n own visits, a second apart, all older than every visit of a file */
const ownVisits = (n) => Array.from({ length: n }, (_, i) => ({ url: `${web}/own/${i}`, title: `own ${i}`, visitedAt: start + i * 1000 }))
/** a Chromium history database of n pages, a second apart, page 0 the oldest */
function historyFile(name, n) {
  const file = path.join(work, name)
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER); BEGIN')
  const add = db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, 1, ?)')
  for (let i = 0; i < n; i++) add.run(`${web}/file/${i}`, `file ${i}`, (BigInt(start + 50 * DAY + i * 1000) + 11644473600000n) * 1000n)
  db.exec('COMMIT')
  db.close()
  return file
}
const key = (v) => `${v.url} ${v.visitedAt}`

/** a launch on a profile that already has `own` visits */
async function part(id, label, own, fn) {
  if (only.length && !only.includes(id)) return
  let t
  try {
    t = await launch({ require: [names] })
    await t.waitIdle()
    const s = await t.waitFor((x) => x.windows?.length === 1, 'started')
    const profileId = s.spaces.find((x) => x.id === s.windows[0].activeSpaceId).profileId
    await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s` })
    const userData = t.userData
    await t.close({ keepProfile: true })
    const file = path.join(userData, 'history', `${profileId}.json`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(own))
    t = await launch({ userData, require: [names] })
    await t.waitIdle()
    assert.equal((await t.state()).settings.searchEngine, `${web}/search?q=%s`)
    await fn({
      run: (from) => t.dispatch('import.history', { browser: 'chrome', path: from }),
      /** the visits in the profile's file, which an import writes before it answers */
      kept: () => JSON.parse(fs.readFileSync(file, 'utf8')),
      async told() {
        for (const end = Date.now() + 3000; Date.now() < end; await sleep(50)) {
          const o = (await t.state()).windows[0].overlay
          if (o?.kind === 'toast') return o.message
        }
        return null
      }
    })
    console.log('histimp217: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('histimp217: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 16).join('\n   '))
  } finally {
    try {
      await t?.close()
    } catch (err) {
      failed.push(id)
      console.log('histimp217: FAIL', id, 'close', String(err))
    }
  }
}
/** how many of `own` are missing in the list */
const missing = (own, list) => {
  const there = new Set(list.map(key))
  return own.filter((v) => !there.has(key(v))).length
}
const fromFile = (list) => list.filter((v) => v.url.startsWith(`${web}/file/`))

const hundred = ownVisits(100)

await part('H1', 'no own visit goes for an import past the limit', hundred, async ({ run, kept }) => {
  await run(historyFile('h1', LIMIT))
  const list = kept()
  assert.equal(missing(hundred, list), 0, 'own visits that are gone')
  assert.equal(list.length, LIMIT)
  assert.deepEqual([fromFile(list)[0].title, fromFile(list).at(-1).title], ['file 100', `file ${LIMIT - 1}`], 'the newest of the file')
})

// (newer than the file's, so that a list cut to its newest entries loses some of the file's)
const newer = hundred.map((v) => ({ ...v, visitedAt: v.visitedAt + 90 * DAY }))
await part('H2', 'the numbers are the visits added and left out', newer, async ({ run, kept, told }) => {
  const file = historyFile('h2', LIMIT + 50)
  const r = await run(file)
  const message = await told()
  assert.equal(r.added, fromFile(kept()).length, 'the number returned is what was added')
  assert.deepEqual([r.added, r.leftOut], [LIMIT - 100, 150])
  assert.equal(message, 'Imported 49,900 history entries; 150 older ones were left out, as history holds 50,000')
  const again = await run(file)
  assert.deepEqual([again.added, again.leftOut, kept().length], [0, 150, LIMIT], 'the same file again')
})

const full = ownVisits(LIMIT)
await part('H3', 'nothing is imported into a full history', full, async ({ run, kept, told }) => {
  const r = await run(historyFile('h3', 30))
  const message = await told()
  assert.equal(missing(full, kept()), 0, 'own visits that are gone')
  assert.equal(kept().length, LIMIT)
  assert.deepEqual([r.added, r.leftOut], [0, 30])
  assert.equal(message, 'Nothing was imported: history is full at 50,000 entries, and 30 of the file were left out')
})

const small = historyFile('small', 300)
await part('H4', 'a small import adds everything', hundred, async ({ run, kept }) => {
  assert.equal((await run(small)).added, 300)
  assert.deepEqual([missing(hundred, kept()), fromFile(kept()).length, kept().length], [0, 300, 400])
})

await part('H5', 'the same file twice adds nothing twice', hundred, async ({ run, kept }) => {
  assert.equal((await run(small)).added, 300)
  assert.equal((await run(small)).added, 0)
  assert.equal(kept().length, 400)
  assert.equal(new Set(kept().map(key)).size, 400)
})

await part('H6', 'the message of a small import', hundred, async ({ run, told }) => {
  await run(small)
  assert.equal(await told(), 'Imported 300 history entries')
})

const MANY = 1_000_000
await part('H7', 'a file far larger than the limit', [...hundred, ...[0, 1, 2].map((i) => ({ url: `${web}/file/${i}`, title: `file ${i}`, visitedAt: start + 50 * DAY + i }))], async ({ run, kept, told }) => {
  const file = path.join(work, 'h7')
  const db = new DatabaseSync(file)
  // (a millisecond apart, page 0 the oldest)
  db.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${MANY})
    INSERT INTO urls (url, title, visit_count, last_visit_time)
      SELECT '${web}/file/' || i, 'file ' || i, 1, (${start + 50 * DAY} + 11644473600000 + i) * 1000 FROM n`)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM urls').get().n, MANY)
  db.close()
  const r = await run(file)
  const message = await told()
  const list = kept()
  assert.equal(missing(hundred, list), 0, 'own visits that are gone')
  const got = fromFile(list)
  assert.deepEqual([list.length, new Set(list.map(key)).size], [LIMIT, LIMIT])
  assert.deepEqual([0, 2, 3, -1].map((i) => got.at(i).title), ['file 0', 'file 2', `file ${MANY - (LIMIT - 103)}`, `file ${MANY - 1}`], 'the newest of the file')
  assert.deepEqual([r.visits, r.added, r.leftOut], [MANY, LIMIT - 103, MANY - 3 - (LIMIT - 103)])
  assert.equal(message, 'Imported 49,897 history entries; 950,100 older ones were left out, as history holds 50,000')
  assert.equal(r.loaded, r.added, 'the rows loaded from the file')
})

const undated = [0, 1].map((i) => ({ url: `${web}/undated/${i}`, title: `undated ${i}`, visitedAt: 0 }))
await part('H8', 'entries with no date that are there already take no room', [...undated, ...ownVisits(LIMIT - 4)], async ({ run, kept, told }) => {
  const file = historyFile('h8', 2)
  const db = new DatabaseSync(file)
  for (const v of undated) db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, 1, ?)').run(v.url, v.title, 9_200_000_000_000_000_000n)
  db.close()
  const r = await run(file)
  const message = await told()
  assert.deepEqual([r.visits, r.added, r.leftOut], [4, 2, 0])
  assert.equal(message, 'Imported 2 history entries')
  assert.deepEqual([fromFile(kept()).length, kept().length], [2, LIMIT])
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log('histimp217: FAILED ' + [...new Set(failed)].join(', '))
  process.exit(1)
}
console.log('histimp217: passed')
