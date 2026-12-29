// Refreshing the content blocker's filter lists when some of their files do not come (BUGS rows 1753, 1765, 2270 and 2713), in
// hidden launches with temporary profiles. The lists are a few lines of text served from 127.0.0.1 by this file: the
// app's requests for the live list servers are sent there instead.
//   R1  a list, or the resources file, that gets an error status or no answer keeps its previous copy in a refresh,
//       the files that came are used, and the set stays due, so the failed one is asked for again
//   R2  a first fetch without one list (404, 500): a later refresh takes new versions of the others while that list
//       still fails the same way
//   R3  an empty body or an HTML page in place of a list, and a resources file that is {} or a page, count as failed;
//       a list of one rule and one of comments are taken
//   R4  a first fetch in which every list is an HTML page leaves no set of lists; they come at a later look
//   R5  lists without a copy of each file, as older versions left them: a refresh goes on without a list that is gone
//       (404, 410), and with the scriptlets in hand when the resources file is; without any list it changes nothing
//   R6  the same lists, and a file that does not come for another reason: the engine and the cache are left as they
//       are, the files that came are kept as copies, and the set stays due
//   R7  the engine is not parsed or serialized in the main process, on the first fetch and in a refresh
//   R8  a later launch reads the cache and asks for no file; a damaged cache, or one of another version of the package,
//       is made again and its rules block
//   R9  the lists are used all the same when the worker thread that parses them does not start, or ends without an answer
//   R10 the same when that worker hangs: it is ended after a time limit, and a later refresh works
//   R11 when the main process parses the lists, the app's error log gets one entry a launch for each kind of reason
//   R12 it gets none when the worker thread parsed them, on the first fetch and in a refresh
// BLOCKER75_ONLY=R1,R2 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('blocker75', 8)
const only = (process.env.BLOCKER75_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}
async function until(fn, ok, label, ms = 20000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    // (a throw of fn itself counts as not yet too, such as a look at a file that is not there)
    last = await Promise.resolve().then(fn).catch((err) => 'error: ' + err.message)
    if (ok(last)) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}; last: ${JSON.stringify(last)}`)
}

// ----- the list server: every list has one rule that names the list and `version`, and one scriptlet marks a page
let version = 1
/** what a file is answered with instead, by name: a status, 'cut' for no answer, a body sent with status 200, or a function that gives one of these */
const bad = new Map()
/** the same for every list, the resources file excepted */
let everyList
/** how often each file was asked for */
const asks = new Map()
const resources = () =>
  JSON.stringify({ redirects: [], scriptlets: [{ name: 'b-mark.js', aliases: [], dependencies: [], body: `function bMark() { window.marked = ${version} }` }] })
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  if (!p.startsWith('/lists/')) {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    return res.end('<!doctype html><title>page</title>ok')
  }
  const name = p.split('/').pop()
  asks.set(name, (asks.get(name) ?? 0) + 1)
  const set = bad.get(name) ?? (name === 'resources.json' ? undefined : everyList)
  const how = typeof set === 'function' ? set() : set
  if (how === 'cut') return res.destroy()
  res.writeHead(typeof how === 'number' ? how : 200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
  if (typeof how === 'number') return res.end('/ad-error-page.js')
  if (how) return res.end(how.body)
  if (name === 'resources.json') return res.end(resources())
  res.end(`! Title: ${name}\n/ad-${name.replace('.txt', '')}-v${version}.js\n${name === 'serverlist.txt' ? '127.0.0.1##+js(b-mark)\n' : ''}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const stand = path.join(tmpDir('swyr-blocker75-'), 'lists.cjs')
fs.writeFileSync(
  stand,
  `const { net } = require('electron')
// what the main process does with the text of the lists (each holds "! Title:"; the small bundled list does not)
const { FiltersEngine } = require('node:module').createRequire(${JSON.stringify(path.join(repo, 'package.json'))})('@ghostery/adblocker')
const calls = (globalThis.__engineCalls = { parse: 0, serialize: 0, deserialize: 0 })
const { parse, deserialize } = FiltersEngine
const { serialize } = FiltersEngine.prototype
FiltersEngine.parse = function (text, ...rest) {
  if (text.includes('! Title:')) calls.parse += 1
  return parse.call(this, text, ...rest)
}
FiltersEngine.deserialize = function (...args) {
  const engine = deserialize.apply(this, args)
  calls.deserialize += 1
  return engine
}
FiltersEngine.prototype.serialize = function (...args) {
  calls.serialize += 1
  return serialize.apply(this, args)
}
const threads = require('node:worker_threads')
globalThis.__workerBreaks = process.env.BLOCKER75_WORKER
if (globalThis.__workerBreaks) {
  const { Worker } = threads
  threads.Worker = function () {
    const broken = globalThis.__workerBreaks
    if (broken === 'throws') throw new Error('no worker')
    if (broken === 'no file') return new Worker(__filename + '.not-there.js')
    const code = { garbage: 'require("node:worker_threads").parentPort.postMessage(new Uint8Array(64))', ends: 'process.exit(0)', fails: 'throw new Error("broken")', hangs: 'for (;;);' }[broken]
    const worker = new Worker(code, { eval: true })
    globalThis.__worker = 'running'
    worker.once('exit', () => (globalThis.__worker = 'ended'))
    return worker
  }
}
const ask = net.fetch.bind(net)
net.fetch = (url, init) => ask(/^https:\\/\\/raw\\.githubusercontent\\.com\\//.test(String(url)) ? ${JSON.stringify(at('/lists/'))} + String(url).split('/').pop() : url, init)
`
)
// a look at the lists every 50 ms, so a due set is fetched again at the earliest 1.2 s after the last time. That has to be
// longer than a refresh takes with a file that is asked for four times: a refresh that began late would end after setDue
Object.assign(process.env, { SWYR_ADBLOCK_REFRESH_MS: '100', SWYR_ADBLOCK_CHECK_MS: '50', SWYR_ADBLOCK_RETRY_MS: '100' })
delete process.env.SWYR_ADBLOCK_FILTERS
delete process.env.SWYR_ADBLOCK_RESOURCES

let t
let cache
const DAY = 24 * 3600 * 1000
const PAGE = at('/page')
const inPage = (url, js) =>
  t.app.evaluate(({ webContents }, [u, code]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.executeJavaScript(code, false) ?? 'no page', [url, js])
async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await until(() => inPage(url, 'document.readyState'), (v) => v === 'complete', 'the page ' + url)
  return id
}
async function start() {
  await t?.close()
  bad.clear()
  asks.clear()
  version = 1
  const userData = tmpDir('swyr-blocker75-')
  cache = path.join(userData, 'adblock', 'engine-ads-tracking.bin')
  return async () => {
    t = await launch({ userData, require: [stand] })
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await open(PAGE)
  }
}
/** whether this version of a list is in use */
async function has(list, v) {
  const got = await inPage(PAGE, `fetch('/ad-${list}-v${v}.js').then(() => 'reached', () => 'blocked')`)
  assert.ok(got === 'reached' || got === 'blocked', 'the page to ask from: ' + got)
  return got === 'blocked'
}
let loads = 0
/** the version of the scriptlet a new page gets */
async function marked() {
  const url = `${PAGE}?${++loads}`
  const id = await open(url)
  const got = await inPage(url, 'window.marked ?? 0')
  // many open tabs would unload the page `has` asks from
  await t.dispatch('tab.close', { id })
  return got
}
const due = () => Date.now() - fs.statSync(cache).mtimeMs > 7 * DAY
const setDue = () => fs.utimesSync(cache, new Date(), new Date(Date.now() - 8 * DAY))
const settled = () => until(due, (v) => v === false, 'a whole set of lists')

/** with whole lists in hand, a refresh in which `name` is answered with `how`: the others are taken, `name` stays */
async function refreshWithout(name, how) {
  const old = version
  version += 1
  bad.set(name, how)
  setDue()
  const other = name === 'easyprivacy.txt' ? 'easylist' : 'easyprivacy'
  await until(() => has(other, version), (v) => v === true, `the new version of a list that came (${name}: ${JSON.stringify(how)})`)
  if (name === 'resources.json') assert.equal(await marked(), old, 'the previous scriptlet')
  else {
    assert.equal(await has(name.replace('.txt', ''), old), true, `the previous copy of ${name} was lost`)
    assert.equal(await marked(), version, 'the new scriptlet')
  }
  assert.equal(due(), true, 'a set with an old file counted as fresh')
  const n = asks.get(name)
  await until(() => asks.get(name), (v) => v > n + 4, 'the failed file being asked for in a later refresh')
  // it comes again
  bad.clear()
  await settled()
  if (name === 'resources.json') assert.equal(await marked(), version)
  else assert.equal(await has(name.replace('.txt', ''), version), true, `the new version of ${name}`)
}

try {
  await part('R1', 'a refresh keeps the previous copy of a file that failed and takes the others', async () => {
    await (await start())()
    await settled()
    assert.equal(await has('easylist', 1), true)
    assert.equal(await marked(), 1)
    for (const how of [404, 500, 'cut']) await refreshWithout('easylist.txt', how)
    for (const how of [404, 'cut']) await refreshWithout('resources.json', how)
  })

  await part('R2', 'a list that failed from the first fetch on does not keep the others from being refreshed', async () => {
    for (const how of [404, 500]) {
      const run = await start()
      bad.set('easylist.txt', how)
      await run()
      await until(() => has('easyprivacy', 1), (v) => v === true, `the lists that came (${how})`)
      version = 2
      await until(() => has('easyprivacy', 2), (v) => v === true, `their new version (${how})`)
      assert.equal(await marked(), 2, 'the new scriptlet')
      assert.equal(due(), true)
      bad.clear()
      await until(() => has('easylist', 2), (v) => v === true, `the missing list (${how})`)
      await settled()
    }
  })

  const HTML = '\n<!DOCTYPE html>\n<html><head><title>Sign in</title></head><body>Sign in to this network</body></html>\n'
  await part('R3', 'a body that is plainly not the file counts as a failed fetch', async () => {
    await (await start())()
    await settled()
    assert.equal(await marked(), 1)
    for (const body of ['', ' \n', HTML]) await refreshWithout('easylist.txt', { body })
    for (const body of ['{}', HTML]) await refreshWithout('resources.json', { body })
    // small but valid
    bad.set('easylist.txt', { body: '/ad-small-v1.js' })
    setDue()
    await until(() => has('small', 1), (v) => v === true, 'a list of one rule')
    await settled()
    bad.set('easylist.txt', { body: '! Title: nothing now\n' })
    setDue()
    await until(() => has('small', 1), (v) => v === false, 'a list of comments')
    await settled()
  })

  await part('R4', 'pages in place of all lists are not kept as a set of lists', async () => {
    const run = await start()
    everyList = { body: HTML }
    await run()
    await until(() => asks.get('easylist.txt'), (v) => v > 4, 'the second fetch')
    assert.equal(fs.existsSync(cache), false, 'pages were kept as lists')
    everyList = undefined
    await until(() => has('easylist', 1), (v) => v === true, 'the lists')
    await settled()
  })

  const copyOf = (name) => path.join(path.dirname(cache), 'lists', name)
  /** the files are answered with `how` from the next version on, and there is no copy of any file */
  const without = (names, how) => {
    fs.rmSync(path.dirname(copyOf('x')), { recursive: true })
    version += 1
    for (const name of names) bad.set(name, how)
    setDue()
  }
  const askedAgain = async (name) => {
    const n = asks.get(name)
    await until(() => asks.get(name), (v) => v > n + 4, 'the missing file being asked for in a later refresh')
  }
  const comes = async () => {
    bad.clear()
    everyList = undefined
    await settled()
    for (const list of ['easylist', 'easyprivacy']) assert.equal(await has(list, version), true, `the new version of ${list}`)
    assert.equal(await marked(), version, 'the new scriptlet')
  }

  await part('R5', 'a refresh goes on without a file that is gone and has no copy', async () => {
    await (await start())()
    await settled()
    for (const how of [404, 410]) {
      without(['easylist.txt'], how)
      await until(() => has('easyprivacy', version), (v) => v === true, `the lists that came (${how})`)
      assert.equal(await marked(), version, 'the scriptlet that came')
      assert.equal(due(), true, 'a set without a list counted as fresh')
      await askedAgain('easylist.txt')
      await comes()
      without(['resources.json'], how)
      await until(() => has('easyprivacy', version), (v) => v === true, `the lists without the resources file (${how})`)
      assert.equal(await marked(), version - 1, 'the scriptlet in hand')
      assert.equal(due(), true, 'a set without the resources file counted as fresh')
      await askedAgain('resources.json')
      await comes()
      // no list comes: with the resources file, and without it
      for (const names of [[], ['resources.json']]) {
        everyList = how
        without(names, how)
        await askedAgain('easylist.txt')
        for (const list of ['easylist', 'easyprivacy']) assert.equal(await has(list, version - 1), true, `${list} was lost`)
        assert.equal(await marked(), version - 1, 'the scriptlet of the lists in hand')
        assert.equal(due(), true)
        await comes()
      }
    }
  })

  await part('R6', 'a passing failure of a file that has no copy leaves the lists in hand', async () => {
    await (await start())()
    await settled()
    // a refresh asks four times: one 500 among them is not a file that is gone
    let turn = 0
    const once500 = () => (turn++ % 4 === 1 ? 500 : 404)
    for (const [name, how, label] of [
      ['easylist.txt', 500, 'status 500'],
      ['easylist.txt', 'cut', 'no answer'],
      ['easylist.txt', { body: HTML }, 'a page'],
      ['easylist.txt', once500, 'status 404 and once 500'],
      ['resources.json', 500, 'status 500'],
      ['resources.json', 'cut', 'no answer']
    ]) {
      const what = `${name}, ${label}: `
      const before = fs.readFileSync(cache)
      without([name], how)
      await askedAgain(name)
      for (const list of ['easylist', 'easyprivacy']) {
        assert.equal(await has(list, version - 1), true, `${what}${list} in hand was lost`)
        assert.equal(await has(list, version), false, `${what}${list} was replaced`)
      }
      assert.equal(await marked(), version - 1, what + 'the scriptlet in hand')
      assert.equal(before.equals(fs.readFileSync(cache)), true, what + 'the cache was replaced')
      assert.equal(due(), true, what + 'the set counted as fresh')
      assert.equal(fs.existsSync(copyOf(name)), false, what + 'a copy of the file that did not come')
      assert.match(fs.readFileSync(copyOf('easyprivacy.txt'), 'utf8'), new RegExp(`-v${version}\\.js`), what + 'the copy of a list that came')
      await comes()
    }
  })
  const engineCalls = () => t.app.evaluate(() => globalThis.__engineCalls)
  await part('R7', 'the lists are not parsed in the main process', async () => {
    await (await start())()
    await settled()
    assert.equal(await has('easylist', 1), true)
    assert.deepEqual(await engineCalls(), { parse: 0, serialize: 0, deserialize: 1 }, 'the first fetch')
    version = 2
    setDue()
    await until(() => has('easylist', 2), (v) => v === true, 'the refreshed lists')
    assert.equal(await marked(), 2)
    const after = await engineCalls()
    assert.equal(after.parse + after.serialize, 0, 'the refresh: ' + JSON.stringify(after))
  })

  await part('R8', 'a later launch uses the cache, and a bad cache is made again', async () => {
    const run = await start()
    await run()
    await settled()
    const good = fs.readFileSync(cache)
    await t.close()
    asks.clear()
    await run()
    await until(() => has('easylist', 1), (v) => v === true, 'the lists of the cache')
    assert.deepEqual(await engineCalls(), { parse: 0, serialize: 0, deserialize: 1 })
    assert.equal(asks.size, 0, 'files were asked for: ' + [...asks.keys()])
    const changed = Buffer.from(good)
    changed[good.length >> 1] ^= 0xff
    const otherVersion = Buffer.from(good)
    otherVersion[1] ^= 0xff
    for (const [what, bytes] of Object.entries({ 'a changed byte': changed, 'another version': otherVersion, 'cut short': good.subarray(0, good.length >> 1), empty: Buffer.alloc(0) })) {
      await t.close()
      fs.writeFileSync(cache, bytes)
      version += 1
      await run()
      await until(() => has('easylist', version), (v) => v === true, 'the lists after a cache with ' + what)
      assert.equal(await marked(), version, what)
      await until(() => fs.readFileSync(cache), (now) => now.length === good.length && !now.equals(bytes), 'a whole cache after ' + what)
      // the servers do not answer either: the kept copies of the files are used
      await t.close()
      fs.writeFileSync(cache, bytes)
      everyList = 'cut'
      bad.set('resources.json', 'cut')
      await run()
      await until(() => has('easylist', version), (v) => v === true, 'the kept copies after a cache with ' + what)
      everyList = undefined
      bad.clear()
    }
  })

  await part('R9', 'the lists are used without the worker thread', async () => {
    for (const how of ['throws', 'ends', 'fails']) {
      process.env.BLOCKER75_WORKER = how
      try {
        await (await start())()
        await settled()
        assert.equal(await has('easylist', 1), true, how)
        assert.equal(await marked(), 1, how)
        assert.equal((await engineCalls()).parse, 1, how)
      } finally {
        delete process.env.BLOCKER75_WORKER
      }
    }
  })

  await part('R10', 'a worker thread that hangs is ended and the lists are used', async () => {
    Object.assign(process.env, { BLOCKER75_WORKER: 'hangs', SWYR_ADBLOCK_WORKER_MS: '400' })
    try {
      await (await start())()
      await until(() => has('easylist', 1), (v) => v === true, 'the lists')
      assert.equal(await marked(), 1)
      assert.equal((await engineCalls()).parse, 1)
      await until(() => t.app.evaluate(() => globalThis.__worker), (v) => v === 'ended', 'the end of the worker')
      await settled()
      version = 2
      setDue()
      await until(() => has('easylist', 2), (v) => v === true, 'the refreshed lists')
      assert.equal((await engineCalls()).parse, 2)
    } finally {
      delete process.env.BLOCKER75_WORKER
      delete process.env.SWYR_ADBLOCK_WORKER_MS
    }
  })

  /** runs `fn` with the app's error log on; it gets a function that reads the entries, and the folder is this run's own */
  async function withLog(env, fn) {
    const dir = tmpDir('swyr-blocker75-log-')
    const set = { SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: dir, ...env }
    Object.assign(process.env, set)
    try {
      await (await start())()
      assert.equal(await t.app.evaluate(() => typeof globalThis.__swyrErrorLog), 'object', 'the log is on')
      const file = path.join(dir, 'errors.jsonl')
      await fn(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []))
    } finally {
      for (const key of Object.keys(set)) delete process.env[key]
    }
  }
  const refreshed = async (what) => {
    version += 1
    setDue()
    await until(() => has('easylist', version), (v) => v === true, 'the refreshed lists: ' + what)
    await settled()
  }

  await part('R11', 'the error log says that the main process parsed the lists, once for each reason', async () => {
    const check = (cases) => async (entries) => {
      // there is no cache to look at before
      await until(() => has('easylist', 1), (v) => v === true, 'the lists')
      await settled()
      const reasons = []
      for (const [how, reason] of cases) {
        await t.app.evaluate((_e, x) => void (globalThis.__workerBreaks = x), how)
        const { parse } = await engineCalls()
        for (const turn of [1, 2]) await refreshed(`${how} ${turn}`)
        assert.ok((await engineCalls()).parse >= parse + 2, how + ': parsed in the main process')
        if (!reasons.includes(reason)) reasons.push(reason)
        assert.deepEqual(entries().map((e) => e.reason), reasons, how)
      }
      for (const { time, version: app, build, ...rest } of entries()) {
        assert.ok(time && app && build, 'the fields of each entry')
        assert.deepEqual(rest, { kind: 'adblock-fallback', reason: rest.reason, name: 'string', message: 'the ad blocker lists are parsed in the main process' })
      }
    }
    // the app's own limit of a minute, so that a slow start of a worker is not taken for a hang
    await withLog({ BLOCKER75_WORKER: 'no file' }, check([['no file', 'missing'], ['throws', 'missing'], ['fails', 'error'], ['ends', 'error'], ['garbage', 'bad engine']]))
    // below the 1.2 s after which a set that is still due is fetched once more
    await withLog({ BLOCKER75_WORKER: 'hangs', SWYR_ADBLOCK_WORKER_MS: '400' }, check([['hangs', 'time limit']]))
  })

  await part('R12', 'the error log has no entry when the worker thread parsed the lists', async () => {
    await withLog({}, async (entries) => {
      // there is no cache to look at before
      await until(() => has('easylist', 1), (v) => v === true, 'the lists')
      await settled()
      await refreshed('with the worker')
      assert.equal((await engineCalls()).parse, 0)
      await t.close()
      assert.deepEqual(entries(), [])
    })
  })
} finally {
  await t?.close().catch((err) => failed.push('close: ' + err.message))
  server.close()
  server.closeAllConnections()
}

if (failed.length) {
  console.log(`blocker75: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('blocker75: all passed')
