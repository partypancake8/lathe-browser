// What extensions are told about downloads, and removeFile (BUGS.md rows 1950 to 1953, 2120 to 2123 and 2240 to 2242). A hidden launch with a temporary
// profile and folders and a local server; a save panel is answered through the test hook. The marking of a finished
// file is slowed with SWYR_TEST_QUARANTINE=slow, which holds a download between "done" and "in its place".
//   A1  removeFile while an answered download is being marked, then again while it is copied as to another disk: refused,
//       the older file the person chose to replace stays; once the new file is in its place removeFile removes it
//   A2  removeFile while a download saved straight into the folder is being marked: works at once
//   A3  Cancel in the panel after the file finished: removeFile is refused and removes nothing
//   A4  the mark tool of a finished download throws: the download ends as one that could not be marked
//   A5  the same with a save panel: the file is still put in its place
//   A6  removeFile on an earlier download leaves a newer file at the same path alone
//   A7  a download with a save panel: once its file is in its place an onChanged event comes, and removeFile works
//   S1  a finished download that waits for its panel, or is being marked, is in_progress in search and in its state
//       filter, with no end time; it is complete, with an event, once its file is in its place
//   S2  Cancel in the panel of a finished download: interrupted with USER_CANCELED, in search and in an event
//   S3  a finished download that waits for its panel keeps its record when the list is at its cap
//   S4  chrome.downloads.cancel on a finished download that waits for its panel: interrupted with USER_CANCELED, in search
//       and in one event, its hidden file is gone; the panel's later answer saves nothing and the next panel comes
//   S5  the same for one whose panel waits behind another: its panel is not shown
//   S6  S4 and S5 with Cancel in swyr's own downloads list
//   S7  a cancel after the panel's answer, while the file is being marked or copied as to another disk, by the extension and
//       in the list: cancelled, the older file at the path answered stays and no hidden file is left
//   D1  the folder of an answered panel cannot be looked at: the file goes in the downloads folder, the next panel comes
//   B1  a finished download that cannot be moved to its place: onChanged says interrupted
//   C1  a Retry refused as it starts: onChanged and search give a server error, not a cancel by the person
//   N1  no onChanged event of these parts, nor of a panel answered early, late or with Cancel, has the hidden saving
//       name (onCreated is not looked at)
// DL55_ONLY=A1,N1 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dl55', 5)
const only = (process.env.DL55_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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
  } finally {
    await reset()
  }
}

// /as/NAME sends the file; /slow/NAME sends half, and the rest when letGo() is called; /export is a form post's file, cut
// (a GET of it answers with a page)
const slow = []
const letGo = () => slow.splice(0).forEach((f) => f())
const HALF = 'x'.repeat(4096)
const server = http.createServer((req, res) => {
  const [, kind, name = ''] = new URL(req.url, 'http://x').pathname.split('/')
  const attached = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name || 'export.csv'}"`, 'cache-control': 'no-store' }
  if (kind === 'as') return void (res.writeHead(200, attached), res.end('new ' + name))
  if (kind === 'slow') {
    res.writeHead(200, attached)
    res.write(HALF)
    return void slow.push(() => res.end(HALF))
  }
  if (kind === 'export' && req.method === 'POST') {
    res.writeHead(200, { ...attached, 'content-length': 300 * 1024 })
    res.write(Buffer.alloc(64 * 1024, 55))
    return void setTimeout(() => req.socket.destroy(), 50)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<!doctype html><title>dl55</title><form method="post" action="/export"><button>go</button></form>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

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
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)

const dir = tmpDir('swyr-dl55-dl-')
let t = null
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const env = (k, v) => ev((_e, [k, v]) => void (v === null ? delete process.env[k] : (process.env[k] = v)), [k, v])
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const answer = (a) => ev((_e, x) => globalThis.__swyr.answerSavePanel(x), a)
const list = async () => (await t.state()).downloads
async function reset() {
  letGo()
  await env('SWYR_TEST_QUARANTINE', null)
  await env('SWYR_TEST_OTHER_DISK', null)
  await env('SWYR_TEST_EXT_DOWNLOAD_CAP', null)
  while ((await panels(false)).open.length) await answer(null)
  await t.dispatch('settings.set', { askDownloadLocation: false })
}

try {
  t = await launch({ log: process.env.DL55_LOG === '1' })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { downloadDirectory: dir })
  const tab = await t.dispatch('tab.new', { url: A('/page') })
  await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'dl55' && !s.windows[0].tabs[tab]?.loading, 'the page')
  const wc = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).id, A('/page'))
  const get = (p) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, A(p)])
  const partition = await ev(() => {
    const p = globalThis.__swyr.getState().profiles.find((x) => !x.incognito)
    return p.partition || `persist:profile-${p.id}`
  })
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/dl25') })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the test extension loaded')
  await ev(
    async ({ session, BrowserWindow }, [p, i]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${i}/driver.html`)
      globalThis.__dl55Driver = w
    },
    [partition, ext.id]
  )
  // each download of the profile as the engine has it, newest first
  await ev(({ session }, p) => {
    globalThis.__dl55Items = []
    session.fromPartition(p).on('will-download', (_e, item) => globalThis.__dl55Items.unshift({ url: item.getURL(), item }))
  }, partition)
  const run = (step, args) => ev((_e, m) => globalThis.__dl55Driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), { type: 'run', step, args: args ?? {} })
  await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker')
  const call = (fn, ...args) => run('call', { ns: 'downloads', fn, args })
  const events = async (id) => (await run('events')).filter((e) => e.type === 'changed' && e.id === id)
  const records = async (p) => (await call('search', {})).ok.filter((d) => d.url.endsWith(p)).sort((a, b) => b.id - a.id)
  const refusal = /Download must be complete/

  /** a download that asks; its panel is open */
  const ask = async (p) => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await panels(true)
    await get(p)
    await until(() => panels(), (x) => x.open.length === 1, 'the panel')
  }
  /** the engine is done with the newest download of that path; gives its records */
  const engineDone = async (p) => {
    const state = () => ev((_e, u) => globalThis.__dl55Items.find((d) => d.url === u)?.item.getState(), A(p))
    await until(state, (s) => s === 'completed', 'the engine done with ' + p)
    return records(p)
  }

  await part('A1', 'removeFile leaves the older file alone until the new one is in its place', async () => {
    for (const otherDisk of [false, true]) {
      const name = otherDisk ? 'copied.bin' : 'moved.bin'
      const old = path.join(tmpDir('swyr-dl55-other-'), 'old.bin')
      fs.writeFileSync(old, 'older')
      await env('SWYR_TEST_QUARANTINE', 'slow')
      await env('SWYR_TEST_OTHER_DISK', otherDisk ? '1' : null)
      await ask('/as/' + name)
      const [rec] = await engineDone('/as/' + name)
      await answer(old)
      if (otherDisk) await until(() => fs.readdirSync(path.dirname(old)), (f) => f.some((x) => x.startsWith('.swyr-saving-')), 'the copy')
      assert.equal((await list())[0].state, 'progressing', 'the test came too late')
      const r = await call('removeFile', rec.id)
      assert.equal((await list())[0].state, 'progressing', 'the test came too late')
      assert.equal(read(old), 'older', 'the older file was removed')
      assert.match(r.err ?? '', refusal)
      await until(list, (l) => l[0].state === 'completed', 'the new file in its place')
      assert.equal(read(old), 'new ' + name)
      assert.equal((await call('removeFile', rec.id)).err, undefined)
      assert.equal(read(old), null)
    }
  })

  await part('A2', 'removeFile works while a download without a panel is being marked', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await get('/as/plain.bin')
    const [rec] = await engineDone('/as/plain.bin')
    assert.equal(read(path.join(dir, 'plain.bin')), 'new plain.bin')
    const r = await call('removeFile', rec.id)
    assert.equal((await list())[0].state, 'progressing', 'the test came too late')
    assert.equal(r.err, undefined)
    assert.equal(read(path.join(dir, 'plain.bin')), null)
    await until(list, (l) => l[0].state === 'completed', 'the marking over')
  })

  await part('A3', 'after Cancel in the panel of a finished download removeFile is refused', async () => {
    await ask('/as/cancelled.bin')
    const [rec] = await engineDone('/as/cancelled.bin')
    assert.match((await call('removeFile', rec.id)).err ?? '', refusal)
    const before = fs.readdirSync(dir).filter((f) => !f.startsWith('.'))
    await answer(null)
    await until(list, (l) => l[0].state === 'cancelled', 'cancelled')
    assert.match((await call('removeFile', rec.id)).err ?? '', refusal)
    assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.startsWith('.')), before)
  })

  /** runs fn while the mark tool cannot start; gives how often it threw */
  const withoutTool = async (fn) => {
    await ev(() => {
      const cp = process.getBuiltinModule('node:child_process')
      const real = cp.execFile
      globalThis.__dl55Threw = 0
      cp.execFile = (tool, ...rest) => {
        if (String(tool).endsWith('/xattr')) {
          globalThis.__dl55Threw++
          throw new Error('dl55 the tool cannot start')
        }
        return real(tool, ...rest)
      }
      globalThis.__dl55Back = () => void (cp.execFile = real)
    })
    try {
      await fn(() => ev(() => globalThis.__dl55Threw))
    } finally {
      await ev(() => globalThis.__dl55Back())
    }
  }

  await part('A4', 'a mark tool that throws leaves a finished download that is not marked', async () => {
    await withoutTool(async (threw) => {
      await get('/as/thrown.bin')
      const [rec] = await engineDone('/as/thrown.bin')
      await until(threw, (n) => n > 0, 'the mark tool to throw')
      const [row] = await until(list, (l) => l[0].state === 'completed', 'the row finished', 3000)
      assert.equal(row.unmarked, true)
      assert.equal((await call('removeFile', rec.id)).err, undefined)
      assert.equal(read(path.join(dir, 'thrown.bin')), null)
    })
  })

  await part('A5', 'a mark tool that throws does not lose a file with a save panel', async () => {
    const target = path.join(tmpDir('swyr-dl55-thrown-'), 'kept.bin')
    await withoutTool(async (threw) => {
      await ask('/as/kept.bin')
      await engineDone('/as/kept.bin')
      await answer(target)
      await until(threw, (n) => n > 0, 'the mark tool to throw')
      const [row] = await until(list, (l) => l[0].state !== 'progressing', 'the row ended')
      assert.equal(row.state, 'completed')
      assert.equal(row.unmarked, true)
      assert.equal(read(target), 'new kept.bin')
    })
  })

  await part('A6', 'removeFile on an earlier download leaves a newer file at its path alone', async () => {
    const target = path.join(tmpDir('swyr-dl55-same-'), 'same.bin')
    const save = async (name) => {
      await ask('/as/' + name)
      const [rec] = await engineDone('/as/' + name)
      await answer(target)
      await until(list, (l) => l[0].state === 'completed', name)
      return rec
    }
    const first = await save('first.bin')
    const second = await save('second.bin')
    assert.match((await call('removeFile', first.id)).err ?? '', refusal)
    assert.equal(read(target), 'new second.bin', 'the newer file was removed')
    assert.equal((await call('removeFile', second.id)).err, undefined)
    assert.equal(read(target), null)
    // nothing there: nothing to refuse
    assert.equal((await call('removeFile', first.id)).err, undefined)
    // the same without a panel: another file put at the path of a finished download
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await get('/as/direct.bin')
    const [rec] = await engineDone('/as/direct.bin')
    await until(list, (l) => l[0].state === 'completed', 'direct.bin')
    const at = path.join(dir, 'direct.bin')
    fs.writeFileSync(at + '.new', 'put there later')
    fs.renameSync(at + '.new', at)
    assert.match((await call('removeFile', rec.id)).err ?? '', refusal)
    assert.equal(read(at), 'put there later', 'the newer file was removed')
  })

  await part('A7', 'an onChanged event says that the file of a save panel is in its place', async () => {
    for (const [early, older] of [[false, false], [false, true], [true, false], [true, true]]) {
      const name = `told-${early ? 'early' : 'late'}-${older ? 'over' : 'new'}.bin`
      const p = (early ? '/slow/' : '/as/') + name
      const target = path.join(tmpDir('swyr-dl55-told-'), name)
      if (older) fs.writeFileSync(target, 'older')
      await env('SWYR_TEST_QUARANTINE', 'slow')
      await ask(p)
      if (!early) await engineDone(p)
      await answer(target)
      letGo()
      const [rec] = await engineDone(p)
      assert.match((await call('removeFile', rec.id)).err ?? '', refusal)
      const before = await events(rec.id)
      assert.ok(!before.some((e) => e.state), name + ': its state changed before its file was in its place')
      assert.equal((await list())[0].state, 'progressing', 'the test came too late')
      const seen = await until(() => events(rec.id), (l) => l.length > before.length, name + ': an event once it is there')
      console.log('A7', name, JSON.stringify(seen.at(-1)))
      assert.equal(seen.at(-1).exists?.current, true, name)
      assert.deepEqual(seen.at(-1).state, { previous: 'in_progress', current: 'complete' }, name)
      assert.equal((await records(p))[0].filename, target)
      assert.equal((await call('removeFile', rec.id)).err, undefined, name)
      assert.equal(read(target), null)
    }
  })

  /** the states whose filter finds the download */
  const foundAs = async (id) => {
    const out = []
    for (const state of ['in_progress', 'complete', 'interrupted']) if ((await call('search', { id, state })).ok.length) out.push(state)
    return out
  }

  await part('S1', 'a finished download is in_progress until its file is in its place', async () => {
    const target = path.join(tmpDir('swyr-dl55-state-'), 'state.bin')
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await ask('/as/state.bin')
    const [waiting] = await engineDone('/as/state.bin')
    assert.equal(waiting.state, 'in_progress')
    assert.equal(waiting.endTime, undefined)
    assert.equal(waiting.filename, '')
    assert.deepEqual(await foundAs(waiting.id), ['in_progress'])
    await answer(target)
    const [marking] = await records('/as/state.bin')
    const filter = await foundAs(waiting.id)
    assert.equal((await list())[0].state, 'progressing', 'the test came too late')
    assert.equal(marking.state, 'in_progress')
    assert.deepEqual(filter, ['in_progress'])
    const seen = await until(() => events(waiting.id), (l) => l.some((e) => e.state), 'the extension told')
    assert.deepEqual(seen.filter((e) => e.state).map((e) => e.state), [{ previous: 'in_progress', current: 'complete' }])
    assert.equal(read(target), 'new state.bin')
    assert.ok(seen.at(-1).endTime?.current, 'no end time')
    assert.deepEqual(await foundAs(waiting.id), ['complete'])
  })

  await part('S2', 'Cancel in the panel of a finished download is told as cancelled by the person', async () => {
    await ask('/as/dropped.bin')
    const [rec] = await engineDone('/as/dropped.bin')
    await answer(null)
    const seen = await until(() => events(rec.id), (l) => l.some((e) => e.state?.current === 'interrupted'), 'the extension told', 3000)
    console.log('S2', JSON.stringify(seen))
    assert.deepEqual(seen.filter((e) => e.state).map((e) => e.state), [{ previous: 'in_progress', current: 'interrupted' }])
    assert.equal(seen.at(-1).error?.current, 'USER_CANCELED')
    const [now] = await records('/as/dropped.bin')
    assert.deepEqual([now.state, now.error, now.filename, now.exists], ['interrupted', 'USER_CANCELED', '', false])
    assert.deepEqual(await foundAs(rec.id), ['interrupted'])
  })

  await part('S3', 'a finished download that waits for its panel stays in the list at its cap', async () => {
    await env('SWYR_TEST_EXT_DOWNLOAD_CAP', '1')
    await ask('/as/held.bin')
    const [rec] = await engineDone('/as/held.bin')
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await get('/as/newer.bin')
    await engineDone('/as/newer.bin')
    assert.equal((await records('/as/held.bin'))[0]?.id, rec.id, 'its record was dropped')
    await answer(null)
    await until(() => events(rec.id), (l) => l.some((e) => e.state?.current === 'interrupted'), 'the extension told', 3000)
  })

  const hiddenFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith('.swyr-saving-'))
  /** what the Cancel button of its row in swyr's downloads list sends */
  const cancelInList = async (p) => t.dispatch('downloads.cancel', { id: (await list()).find((d) => d.url === A(p)).id })
  /** a finished download is cancelled, by the extension or in swyr's list; its record, its events and its row say so */
  const cancelWaiting = async (p, id, inList = false) => {
    if (inList) assert.equal(await cancelInList(p), true, 'Cancel in the list did nothing')
    else assert.equal((await call('cancel', id)).err, undefined)
    const seen = await until(() => events(id), (l) => l.some((e) => e.state), 'the extension told', 3000)
    assert.deepEqual(seen.at(-1).state, { previous: 'in_progress', current: 'interrupted' })
    assert.equal(seen.at(-1).error?.current, 'USER_CANCELED')
    const [now] = await records(p)
    assert.deepEqual([now.state, now.error, now.filename, now.exists], ['interrupted', 'USER_CANCELED', '', false])
    assert.equal((await list()).find((d) => d.url === A(p)).state, 'cancelled')
  }

  await part('S4', 'chrome.downloads.cancel on a finished download that waits for its panel', async () => {
    const target = path.join(tmpDir('swyr-dl55-late-'), 'late.bin')
    await ask('/as/waiting.bin')
    const [rec] = await engineDone('/as/waiting.bin')
    assert.equal(hiddenFiles().length, 1)
    await get('/as/behind.bin')
    await engineDone('/as/behind.bin')
    await cancelWaiting('/as/waiting.bin', rec.id)
    await until(hiddenFiles, (f) => f.length === 1, 'its hidden file removed', 3000)
    assert.equal((await panels()).open[0].suggested, path.join(dir, 'waiting.bin'), 'its panel was not left open')
    await answer(target)
    await until(() => panels(), (x) => x.open[0]?.suggested === path.join(dir, 'behind.bin'), 'the next panel', 3000)
    assert.equal(read(target), null, 'the late answer saved the file')
    assert.equal((await events(rec.id)).filter((e) => e.state).length, 1)
    assert.equal((await records('/as/waiting.bin'))[0].state, 'interrupted')
    // cancelled again: nothing more to tell
    const told = (await events(rec.id)).length
    assert.equal((await call('cancel', rec.id)).err, undefined)
    assert.equal((await events(rec.id)).length, told)
    await answer('save')
    await until(list, (l) => l.find((d) => d.url === A('/as/behind.bin')).state === 'completed', 'the next one saved')
    assert.equal(read(path.join(dir, 'behind.bin')), 'new behind.bin')
  })

  await part('S5', 'chrome.downloads.cancel on a finished download whose panel waits behind another', async () => {
    await ask('/as/front.bin')
    await engineDone('/as/front.bin')
    await get('/as/queued.bin')
    const [rec] = await engineDone('/as/queued.bin')
    assert.equal(hiddenFiles().length, 2)
    await cancelWaiting('/as/queued.bin', rec.id)
    await until(hiddenFiles, (f) => f.length === 1, 'its hidden file removed', 3000)
    await get('/as/third.bin')
    await engineDone('/as/third.bin')
    await answer('save')
    await until(() => panels(), (x) => x.open[0]?.suggested === path.join(dir, 'third.bin'), 'the third panel', 3000)
    assert.ok(!(await panels()).log.some((x) => x.suggested === path.join(dir, 'queued.bin') && x.answer !== undefined))
    await until(() => read(path.join(dir, 'front.bin')), (x) => x === 'new front.bin', 'the first one saved')
  })

  await part('S6', "Cancel in swyr's list on finished downloads that wait for their panels", async () => {
    const target = path.join(tmpDir('swyr-dl55-list-'), 'late.bin')
    await ask('/as/shown.bin')
    const [shown] = await engineDone('/as/shown.bin')
    await get('/as/hidden.bin')
    const [queued] = await engineDone('/as/hidden.bin')
    await get('/as/last.bin')
    await engineDone('/as/last.bin')
    assert.equal(hiddenFiles().length, 3)
    await cancelWaiting('/as/hidden.bin', queued.id, true)
    await cancelWaiting('/as/shown.bin', shown.id, true)
    await until(hiddenFiles, (f) => f.length === 1, 'their hidden files removed', 3000)
    assert.equal((await panels()).open[0].suggested, path.join(dir, 'shown.bin'), 'its panel was not left open')
    await answer(target)
    await until(() => panels(), (x) => x.open[0]?.suggested === path.join(dir, 'last.bin'), 'the last panel', 3000)
    assert.equal(read(target), null, 'the late answer saved the file')
    assert.equal((await list()).find((d) => d.url === A('/as/shown.bin')).state, 'cancelled')
    assert.equal(await cancelInList('/as/shown.bin'), false, 'cancelled twice')
    assert.equal((await events(shown.id)).filter((e) => e.state).length, 1)
    await answer('save')
    await until(() => read(path.join(dir, 'last.bin')), (x) => x === 'new last.bin', 'the last one saved')
  })

  await part('S7', 'a cancel while an answered download is being marked or copied', async () => {
    for (const [inList, otherDisk] of [[false, false], [true, false], [false, true], [true, true]]) {
      const name = `after-${inList ? 'list' : 'ext'}-${otherDisk ? 'copy' : 'mark'}.bin`
      const folder = tmpDir('swyr-dl55-after-')
      const target = path.join(folder, name)
      fs.writeFileSync(target, 'older')
      await env('SWYR_TEST_QUARANTINE', 'slow')
      await env('SWYR_TEST_OTHER_DISK', otherDisk ? '1' : null)
      await ask('/as/' + name)
      const [rec] = await engineDone('/as/' + name)
      await answer(target)
      if (otherDisk) await until(() => fs.readdirSync(folder), (f) => f.length === 2, 'the copy')
      assert.equal((await list())[0].state, 'progressing', 'the test came too late')
      await cancelWaiting('/as/' + name, rec.id, inList)
      // longer than the marking and the copy still take
      await sleep(3500)
      assert.equal(read(target), 'older', name + ': the older file was replaced')
      assert.deepEqual(fs.readdirSync(folder), [name], name + ': a hidden copy was left')
      assert.deepEqual(hiddenFiles(), [], name + ': its hidden file was left')
      assert.equal((await list())[0].state, 'cancelled', name)
      assert.equal((await events(rec.id)).filter((e) => e.state).length, 1, name)
      // the path answered is free again
      await env('SWYR_TEST_QUARANTINE', null)
      await ask('/as/' + name)
      await answer(target)
      await until(list, (l) => l[0].state === 'completed', name + ' saved again')
      assert.equal(read(target), 'new ' + name)
      await env('SWYR_TEST_OTHER_DISK', null)
    }
  })

  await part('D1', 'an answered folder that cannot be looked at does not hold up the save panels', async () => {
    fs.mkdirSync(path.join(dir, 'real'))
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'))
    await panels(true)
    const r = await call('download', { url: A('/as/linked.bin'), filename: 'link/linked.bin', saveAs: true })
    assert.equal(r.err, undefined)
    await until(() => panels(), (x) => x.open.length === 1, 'the panel')
    await engineDone('/as/linked.bin')
    await ev((_e, real) => {
      const m = process.getBuiltinModule('node:fs')
      const stat = m.statSync
      globalThis.__dl55Stat = 0
      m.statSync = (p, ...rest) => {
        if (String(p) === real) {
          globalThis.__dl55Stat++
          throw new Error('dl55 cannot be looked at')
        }
        return stat(p, ...rest)
      }
      globalThis.__dl55Back = () => void (m.statSync = stat)
    }, fs.realpathSync(path.join(dir, 'real')))
    try {
      await answer('save')
      await until(() => ev(() => globalThis.__dl55Stat), (n) => n > 0, 'the look to throw')
      await until(list, (l) => l[0].state === 'completed', 'the file saved', 3000)
    } finally {
      await ev(() => globalThis.__dl55Back())
    }
    assert.equal(read(path.join(dir, 'linked.bin')), 'new linked.bin')
    await call('download', { url: A('/as/after.bin'), saveAs: true })
    await until(() => panels(), (x) => x.open.length === 1, 'the next panel', 3000)
  })

  await part('B1', 'a finished download that cannot be moved to its place is interrupted to extensions', async () => {
    const locked = tmpDir('swyr-dl55-locked-')
    await env('SWYR_TEST_QUARANTINE', 'slow')
    await ask('/as/stuck.bin')
    const [rec] = await engineDone('/as/stuck.bin')
    fs.chmodSync(locked, 0o555)
    try {
      await answer(path.join(locked, 'stuck.bin'))
      await until(list, (l) => l[0].state === 'interrupted', 'the move failed')
      const seen = await until(() => events(rec.id), (l) => l.some((e) => e.state?.current === 'interrupted'), 'the extension told', 3000)
      const last = seen.at(-1)
      console.log('B1', JSON.stringify(last))
      assert.equal(last.state.previous, 'in_progress')
      assert.equal(last.error.current, 'FILE_FAILED')
      assert.equal((await records('/as/stuck.bin'))[0].error, 'FILE_FAILED')
    } finally {
      fs.chmodSync(locked, 0o755)
    }
  })

  await part('C1', 'a Retry refused as it starts is not told as cancelled by the person', async () => {
    await ev(({ webContents }, id) => webContents.fromId(id).executeJavaScript('document.forms[0].submit()', true), wc)
    const d = (await until(list, (l) => l[0]?.filename === 'export.csv' && l[0].state === 'interrupted', 'the export failed', 30000))[0]
    const [before] = await records('/export')
    assert.equal(await t.dispatch('downloads.retry', { id: d.id }), 'restarted')
    const [rec] = await until(() => records('/export'), (r) => r[0].id !== before.id && r[0].state === 'interrupted', 'the Retry refused')
    const seen = await until(() => events(rec.id), (l) => l.some((e) => e.state?.current === 'interrupted'), 'the extension told', 3000)
    console.log('C1', JSON.stringify(seen))
    assert.equal(seen.at(-1).error.current, 'SERVER_BAD_CONTENT')
    assert.equal(rec.error, 'SERVER_BAD_CONTENT')
  })

  await part('N1', 'the hidden saving name is in no onChanged event', async () => {
    const inFolder = async (name, target, early) => {
      await ask((early ? '/slow/' : '/as/') + name)
      if (!early) await engineDone('/as/' + name)
      await answer(target)
      letGo()
      await until(list, (l) => l[0].state === (target ? 'completed' : 'cancelled'), name)
    }
    await inFolder('early.bin', path.join(dir, 'early-chosen.bin'), true)
    await inFolder('late.bin', path.join(dir, 'late-chosen.bin'), false)
    await inFolder('early-no.bin', null, true)
    await inFolder('late-no.bin', null, false)
    await sleep(300)
    const seen = (await run('events')).filter((e) => e.type === 'changed')
    console.log('N1', JSON.stringify(seen.filter((e) => e.filename).map((e) => e.filename)))
    assert.ok(seen.some((e) => e.filename), 'no event had a name')
    assert.ok(!JSON.stringify(seen).includes('.swyr-saving'), 'a hidden name reached an extension')
  })
} finally {
  if (t) await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndl55 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dl55-e2e: all passed')
process.exit(0)
