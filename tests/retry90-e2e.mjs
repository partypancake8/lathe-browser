// Retry of a download, and a cut download that is started over (BUGS.md rows 1173, 1177 to 1180 and 1182). A hidden launch
// with a temporary profile and folder and a local server; a save panel is answered through the test hook.
//   T1  Retry answered with an error in plain text, JSON or XML: not saved, the row stays
//   T2  Retry answered with the file under another wording of its type: saved
//   T3  Retry answered with an error status under the file's own type: not saved
//   T4  a cut download started over and answered with an error in plain text or JSON: not saved
//   B1  a file cut before any of its bytes were seen, which the server sends again without calling it an attachment: saved
//   B2  a text file that starts like a web page, started over with other first bytes: saved
//   B3  a web page, JSON or text file cut before any of its bytes were seen, answered with a page or an error of its type: not saved
//   M1  while a Retry waits, another download of its address on the session gets its own answer, name and row
//   M2  while a Retry waits, Save Link As of its address asks where to save, and the Retry does not
//   M3  a Retry's row, and other listeners, see the address the download had, its #part included, also after a redirect
//   L1  an answer that comes long after the Retry gave up, or after Clear, is not saved
// RETRY90_ONLY=T1,T2 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('retry90', 5)
const only = (process.env.RETRY90_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let dir = ''
let t = null

// each address answers its requests in turn, as the part says; the last answer repeats
const HALF = 'x'.repeat(4096)
const FULL = 300 * 1024
const OCTET = 'application/octet-stream'
const attached = (name) => `attachment; filename="${name}"`
const script = new Map()
const hits = []
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  const turns = script.get(p)
  if (!turns) return void (res.writeHead(200, { 'content-type': 'text/html' }), res.end('<!doctype html><title>retry90</title>'))
  hits.push(p)
  ;(turns.length > 1 ? turns.shift() : turns[0])(req, res)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const head = (res, type, disposition, extra = {}) => res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...(disposition ? { 'content-disposition': disposition } : {}), ...extra })
/** the whole answer */
const sends = (type, disposition, body) => (_req, res) => (head(res, type, disposition), res.end(body))
/** the start of a file, and no more */
const starts = (type, disposition) => (_req, res) => (head(res, type, disposition), res.write(HALF))
/** the first 64 KB of a file, then the connection is cut after ms */
const cuts = (type, disposition, ms, fill = 7) => (req, res) => {
  head(res, type, disposition, { 'content-length': FULL })
  res.write(Buffer.alloc(64 * 1024, fill))
  setTimeout(() => req.socket.destroy(), ms)
}

async function until(fn, pred, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(50)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 600))
}
const files = () => fs.readdirSync(dir).sort()
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8')
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const list = async () => (await t.state()).downloads
const hitsOf = (p) => hits.filter((h) => h === p).length

async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    dir = tmpDir('swyr-retry90-')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  } finally {
    for (const d of await list()) if (d.state === 'progressing') await t.dispatch('downloads.cancel', { id: d.id })
    // a finished file is still progressing until it is marked: a cancel does nothing then, and a clear leaves its row
    await until(list, (l) => l.every((d) => d.state !== 'progressing'), 'nothing under way').catch((err) => {
      failed.push(id)
      console.log('FAIL', id, 'clean-up', err.message)
    })
    await t.dispatch('downloads.clear')
    server.closeAllConnections()
  }
}

try {
  t = await launch({ log: process.env.RETRY90_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'retry90' && !s.windows[0].tabs[tab]?.loading, 'the page')
  const wc = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, A('/page'))
  /** a page's own download of an address (what a link starts) */
  const get = (p) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, A(p)])

  /** a download of p that was cancelled and is retried: the row it had */
  const retried = async (p) => {
    const n = (await list()).length
    await get(p)
    const d = (await until(list, (l) => l.length === n + 1 && l[0].state === 'progressing', 'running'))[0]
    await t.dispatch('downloads.cancel', { id: d.id })
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    return d
  }

  await part('T1', 'an error in plain text, JSON or XML in answer to a Retry is not saved', async () => {
    const cases = [
      ['/a.bin', OCTET, '', 'text/plain', ''],
      ['/b.pdf', 'application/pdf', '', 'application/json', ''],
      ['/c.zip', 'application/zip', attached('c.zip'), 'text/plain', attached('error.txt')],
      ['/d.csv', 'text/csv', '', 'application/problem+json', ''],
      ['/e.mp4', 'video/mp4', '', 'application/xml', '']
    ]
    const saved = []
    for (const [p, type, disposition, thenType, thenDisposition] of cases) {
      script.set(p, [starts(type, disposition), sends(thenType, thenDisposition, 'not signed in')])
      const d = await retried(p)
      await until(() => hitsOf(p), (n) => n === 2, 'asked again')
      const l = await until(list, (l) => l[0] && l[0].state !== 'progressing', 'the end')
      if (files().length || l[0].id !== d.id || l[0].state !== 'interrupted') saved.push([p, files(), l[0].state])
      await t.dispatch('downloads.clear')
    }
    assert.deepEqual(saved, [], 'saved, or the row is gone')
  })

  await part('T2', 'the file under another wording of its type is saved by a Retry', async () => {
    const cases = [
      ['/f.log', OCTET, '', 'text/plain', ''],
      ['/g.zip', 'application/zip', '', 'application/x-zip-compressed', ''],
      ['/h.geojson', OCTET, '', 'application/geo+json', ''],
      ['/i.dat', OCTET, attached('i.dat'), 'text/plain', attached('i.dat')],
      ['/j.csv', 'text/csv', '', 'text/plain', ''],
      ['/k.zip', 'text/plain', '', 'application/zip', '']
    ]
    for (const [p, type, disposition, thenType, thenDisposition] of cases) {
      script.set(p, [starts(type, disposition), sends(thenType, thenDisposition, 'the file ' + p)])
      await retried(p)
      await until(() => hitsOf(p), (n) => n === 2, 'asked again')
      const l = await until(list, (l) => l[0]?.url.endsWith(p) && l[0].state === 'completed', p + ' saved', 5000)
      assert.equal(read(l[0].filename), 'the file ' + p)
      await t.dispatch('downloads.clear')
    }
  })

  await part('T3', 'an answer to a Retry with an error status is not saved, whatever its type', async () => {
    for (const status of [403, 404, 500, 503]) {
      const p = `/s${status}.bin`
      script.set(p, [starts(OCTET, attached('s.bin')), (_req, res) => (res.writeHead(status, { 'content-type': OCTET, 'content-disposition': attached('s.bin') }), res.end('error'))])
      await retried(p)
      const l = await until(list, (l) => l[0]?.state === 'interrupted', 'failed')
      assert.equal(l.length, 1)
      assert.ok(!files().some((f) => read(f) === 'error'), 'the error was saved: ' + files())
      await t.dispatch('downloads.clear')
    }
  })

  /** a cut download that is started over, by the engine or with Retry: the row at its end */
  const startedOver = async (p) => {
    await get(p)
    const d = (await until(list, (l) => l[0]?.url.endsWith(p), 'the download'))[0]
    const l = await until(list, (l) => l[0].state !== 'progressing' || hitsOf(p) > 1, 'cut', 20000)
    if (l[0].state === 'interrupted' && hitsOf(p) === 1) assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'resumed')
    await until(() => hitsOf(p), (n) => n > 1, 'the server asked again', 20000)
    await sleep(300)
    return (await until(list, (l) => l[0].state !== 'progressing', 'the end'))[0]
  }

  await part('T4', 'an error in plain text or JSON for a cut download that is started over is not saved', async () => {
    const saved = []
    for (const [p, type, disposition, thenType, thenDisposition] of [
      ['/l.bin', OCTET, '', 'text/plain', ''],
      ['/m.html', 'text/html', '', 'application/json', ''],
      ['/n.bin', OCTET, attached('n.bin'), 'text/plain', attached('error.txt')]
    ]) {
      script.set(p, [cuts(type, disposition, 1200), sends(thenType, thenDisposition, 'not signed in'.padEnd(FULL))])
      if (type === 'text/html') script.get(p)[0] = cuts(type, disposition, 1200, 60)
      const d = await startedOver(p)
      if (files().length || d.state !== 'interrupted') saved.push([p, files(), d.state])
      await t.dispatch('downloads.clear')
    }
    assert.deepEqual(saved, [])
  })

  /** the headers and none of the file, then the connection is cut */
  const nothing = (name, type = OCTET) => (req, res) => {
    head(res, type, attached(name), { 'content-length': FULL })
    res.flushHeaders()
    setTimeout(() => req.socket.destroy(), 100)
  }

  await part('B1', 'a file cut before its bytes were seen and sent on without its disposition is saved', async () => {
    for (const p of ['/early.bin', '/again.bin']) script.set(p, [nothing(p.slice(1)), sends(OCTET, '', Buffer.alloc(FULL, 7))])
    for (const p of ['/early.bin', '/again.bin']) {
      const d = await startedOver(p)
      assert.equal(d.state, 'completed', p + ' was refused')
      assert.ok(fs.readFileSync(path.join(dir, d.filename)).equals(Buffer.alloc(FULL, 7)), p)
    }
  })

  await part('B2', 'a text file that starts like a web page and is started over with other first bytes is saved', async () => {
    const text = (n) => (`<p>notes, version ${n}\n`).padEnd(FULL, '.')
    const first = (req, res) => {
      head(res, 'text/plain', attached('notes.txt'), { 'content-length': FULL })
      res.write(text(1).slice(0, 64 * 1024))
      setTimeout(() => req.socket.destroy(), 1200)
    }
    script.set('/notes.txt', [first, sends('text/plain', attached('notes.txt'), text(2))])
    const d = await startedOver('/notes.txt')
    assert.equal(d.state, 'completed')
    assert.equal(read(d.filename), text(2))
  })

  await part('B3', 'a page or an error of the same type for a file cut before its bytes were seen is not saved', async () => {
    const saved = []
    for (const [p, type, body] of [
      ['/report.html', 'text/html', '<!doctype html><title>Sign in</title>'],
      ['/export.json', 'application/json', '{"error":"not signed in"}'],
      ['/notes2.txt', 'text/plain', 'not signed in']
    ]) {
      script.set(p, [nothing(p.slice(1), type), sends(type, '', body.padEnd(FULL))])
      const d = await startedOver(p)
      if (files().length || d.state !== 'interrupted') saved.push([p, files(), d.state])
      await t.dispatch('downloads.clear')
    }
    assert.deepEqual(saved, [])
  })

  const partition = await ev(() => {
    const p = globalThis.__swyr.getState().profiles.find((x) => !x.incognito)
    return p.partition || `persist:profile-${p.id}`
  })
  /** an answer that waits until it is let go */
  const holds = (waiting, answer) => (req, res) => void waiting.push(() => answer(req, res))

  await part('M1', 'another download of the address of a waiting Retry is not taken for it', async () => {
    for (const asked of [true, false]) {
      const p = asked ? '/both.bin' : '/both2.bin'
      const waiting = []
      script.set(p, [starts(OCTET, attached('both.bin')), holds(waiting, sends(OCTET, attached('both.bin'), 'for the Retry')), sends(OCTET, attached('both.bin'), 'for the other')])
      const d = await retried(p)
      await until(() => waiting.length, (n) => n === 1, 'the Retry waits')
      await ev(
        ({ session }, [part, url, asked]) => {
          if (asked) globalThis.__swyr.requestDownload({ url, filename: 'ext-name.bin', partition: part })
          session.fromPartition(part).downloadURL(url)
        },
        [partition, A(p), asked]
      )
      const one = (await until(list, (l) => l[0]?.state === 'completed', 'the other download'))[0]
      assert.equal(read(one.filename), 'for the other')
      if (asked) assert.equal(one.filename, 'ext-name.bin')
      waiting[0]()
      const l = await until(list, (l) => l.length === 2 && l.every((x) => x.state === 'completed'), 'the Retry')
      assert.equal(read(l[0].filename), 'for the Retry')
      assert.ok(!l.some((x) => x.id === d.id))
      await t.dispatch('downloads.clear')
    }
  })

  await part('M2', 'Save Link As of the address of a waiting Retry asks, the Retry does not', async () => {
    const waiting = []
    script.set('/link.bin', [starts(OCTET, ''), holds(waiting, sends(OCTET, '', 'for the Retry')), holds(waiting, sends(OCTET, '', 'for the link'))])
    await retried('/link.bin')
    await until(() => waiting.length, (n) => n === 1, 'the Retry waits')
    await ev((_e, x) => globalThis.__swyr.savePanels(x), true)
    try {
      await ev(({ webContents }, [id, link]) => webContents.fromId(id).emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: link, srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} }), [wc, A('/link.bin')])
      assert.equal(await t.dispatch('contextMenu.click', { label: 'Save Link As…' }), true)
      await until(() => waiting.length, (n) => n === 2, 'Save Link As waits')
      waiting[0]()
      const first = (await until(list, (l) => l[0]?.receivedBytes > 0 || l[0]?.state === 'completed', 'the Retry'))[0]
      assert.equal(first.saveAs, undefined, 'the Retry asked where to save')
      await until(list, (l) => l[0].state === 'completed', 'the Retry saved')
      waiting[1]()
      const l = await until(list, (l) => l.length === 2, 'Save Link As')
      assert.equal(l[0].saveAs, true, 'Save Link As did not ask')
      await until(() => ev(() => globalThis.__swyr.answerSavePanel('save')), Boolean, 'the panel')
      await until(list, (l) => l[0].state === 'completed', 'the link saved')
    } finally {
      await ev((_e, x) => globalThis.__swyr.savePanels(x), false)
    }
  })

  await part('M3', 'the address of a Retry is the one the download had', async () => {
    await ev(({ session }, part) => {
      globalThis.__retry90 = []
      session.fromPartition(part).on('will-download', (_e, item) => globalThis.__retry90.push([item.getURL(), ...item.getURLChain()]))
    }, partition)
    const moved = (_req, res) => (res.writeHead(302, { location: '/there.bin' }), res.end())
    script.set('/moved.bin', [moved])
    script.set('/there.bin', [starts(OCTET, ''), sends(OCTET, '', 'the file')])
    await get('/moved.bin#part=1')
    const d = (await until(list, (l) => l[0]?.state === 'progressing', 'running'))[0]
    await t.dispatch('downloads.cancel', { id: d.id })
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    const l = await until(list, (l) => l[0]?.state === 'completed', 'saved')
    const seen = await ev(() => globalThis.__retry90)
    assert.equal(l[0].url, d.url)
    assert.deepEqual(seen, [seen[0], seen[0]])
    assert.deepEqual(seen[0], [A('/there.bin#part=1'), A('/moved.bin#part=1'), A('/there.bin#part=1')])
  })

  await part('L1', 'an answer that comes long after a Retry gave up, or after Clear, is not saved', async () => {
    const wait = (ms) => ev((_e, v) => void (v ? (process.env.SWYR_TEST_RETRY_WAIT_MS = v) : delete process.env.SWYR_TEST_RETRY_WAIT_MS), ms)
    await wait('300')
    try {
      for (const clear of [false, true]) {
        const p = clear ? '/cleared.bin' : '/late.bin'
        const waiting = []
        script.set(p, [starts(OCTET, attached('late.bin')), holds(waiting, sends(OCTET, attached('late.bin'), 'late'))])
        const d = await retried(p)
        await until(() => waiting.length, (n) => n === 1, 'the Retry waits')
        if (clear) await t.dispatch('downloads.clear')
        // several times as long as a Retry waits
        await sleep(2000)
        waiting[0]()
        await sleep(1000)
        assert.deepEqual((await list()).map((x) => [x.id, x.state]), clear ? [] : [[d.id, 'cancelled']], 'the late answer was listed')
        assert.deepEqual(files(), [], 'the late answer was saved')
        await t.dispatch('downloads.clear')
      }
    } finally {
      await wait('')
    }
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.closeAllConnections()
  server.close()
}
if (failed.length) {
  console.log(`\nretry90 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('retry90-e2e: all passed')
process.exit(0)
