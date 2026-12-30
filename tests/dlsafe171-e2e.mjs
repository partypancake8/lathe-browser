// A finished download and the files around it (BUGS.md rows 2847 and 2848). Hidden launch with a temporary profile and
// folders, a local server whose files are held at their half, and save panels answered through the test hook.
//   A1  with a save panel: a file that comes to the chosen path while the download runs stays, the download gets a free name,
//       and the panel, the notice and Library > Downloads say so
//   A2  the same without a panel, for files that come early and late, and when the engine is about to make its own file
//   A3  two downloads that end at one path, reached by two spellings of the folder: both files are there
//   A4  the file the person chose to replace is replaced; a folder that is at the path by the end stays
//   A5  the same as A1 for a path on another disk (stood in for), with a file that comes while the copy is made
//   A6  the chosen folder takes no files: the download failed, its file is kept and the row says where, also on another disk
//   A7  a disk without second names (stood in for): a file that is there, or comes right before the move, stays
//   A8  a download cut and gone on with does not write into a file put at its path meanwhile
//   A9  a link that leads nowhere is there as the download starts: a file put in its place stays
//   A10 with a panel the path accepted is the path, also for an extension that asked to overwrite: the file of a download that
//       ended meanwhile at the name asked for stays
//   A11 the same when that other download is cancelled: the row does not call the name taken
//   A12 the choice to replace is for one file: another one at its path by the end stays, or the same one written to since;
//       when it is gone the download has the path
//   A13 the same for a file that comes right before the move, and what comes right after it was set aside: the older file
//       then has a free name, and the row and the notice say both new names
//   A14 the same for a file an extension asked to overwrite
//   A15 the older file could not be put back under any name: the row says under which hidden name it is; put back, it has the
//       letters of its own name, not those of the path asked for
//   A16 a folder on the accepted path is a file or a link that leads out by then: the row says where the file is and why
//   A17 Cancel, Clear and the close of its window while a file that replaced another one is being marked leave it there
//   B1  Open and Show in Finder in the panel on a file that is gone: the row says so, and nothing is asked of the system
//   B2  the same for the notice
//   B3  the same in Library > Downloads, by a click and as it opens
//   B4  a panel that opens looks for the files: gone, replaced by a later download, and back again; in a private window too
//   B5  a file that was moved away and is back at its path is found, also when a later download had the path meanwhile
//   B6  the row of a file that was moved away does not say that a download replaced it when that replaced another file
//   B7  a private download that replaces a file: the regular row says moved or deleted
//   B8  a file that was written to, or put anew in place of the old one as editors save, is still the download's file
// DLSAFE_ONLY=A1[,B2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dlsafe171', 12)
const only = (process.env.DLSAFE_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
let dir = ''

const HALF = 64 * 1024
const NEW = Buffer.alloc(HALF * 2, 7)
const OTHER = 'of another program'
const held = []
const hits = new Map()
let broken = true
const server = http.createServer((req, res) => {
  const [, kind, name = ''] = new URL(req.url, 'http://x').pathname.split('/')
  if (kind === 'page' || kind === 'private') return void (res.writeHead(200, { 'content-type': 'text/html' }), res.end(`<!doctype html><title>${kind}</title>`))
  if (kind === 'favicon.ico') return void (res.writeHead(404), res.end())
  hits.set(name, (hits.get(name) ?? 0) + 1)
  const head = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }
  if (kind === 'cut') {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    res.writeHead(from ? 206 : 200, { ...head, 'accept-ranges': 'bytes', etag: '"cut"', 'content-length': NEW.length - from, ...(from ? { 'content-range': `bytes ${from}-${NEW.length - 1}/${NEW.length}` } : {}) })
    if (!broken) return void res.end(NEW.subarray(from))
    res.write(NEW.subarray(from, from + (from ? 16 : HALF)))
    return void setTimeout(() => req.socket.destroy(), 100)
  }
  res.writeHead(200, { ...head, 'content-length': NEW.length })
  if (kind === 'small') return void res.end(NEW)
  res.write(NEW.subarray(0, HALF))
  held.push(() => res.end(NEW.subarray(HALF)))
})
const release = () => held.splice(0).forEach((end) => end())
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, pred, label, ms = 12000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(50)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last)?.slice(0, 700)}`)
}

const t = await launch({ log: process.env.DLSAFE_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const env = (k, v) => ev((_e, [k, v]) => void (v === null ? delete process.env[k] : (process.env[k] = v)), [k, v])
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
const list = async () => (await t.state()).downloads
const inWin = (id, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [id, command, payload])
const shell = (id, js) => ev((_e, [i, c]) => globalThis.__swyr.shellEvalIn(i, c), [id, js])
const inLibrary = (js) => ev(({ webContents }, c) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://library'))?.executeJavaScript(c, true), js)
/** what the system was asked to open or show since the last call */
const handedOver = () => ev(() => { const all = globalThis.__swyr.shellLog(); const n = globalThis.__dlsafeSeen ?? 0; globalThis.__dlsafeSeen = all.length; return all.slice(n) })
const get = (p, from = '/page') => ev(({ webContents }, [f, u]) => void webContents.getAllWebContents().find((w) => w.getURL() === f).downloadURL(u), [A(from), A(p)])
const read = (file) => fs.readFileSync(file, 'utf8')
const whole = (file) => fs.readFileSync(file).equals(NEW)
/** the same for a path that can be without a file for a moment, as while one is replaced */
const isWhole = (file) => {
  try {
    return whole(file)
  } catch {
    return false
  }
}
const shown = (folder) => fs.readdirSync(folder).filter((f) => !f.startsWith('.')).sort()
const nothingHidden = (folder) => assert.deepEqual(fs.readdirSync(folder).filter((f) => f.startsWith('.')), [], 'a hidden file was left')
const row = async (p) => (await list()).find((d) => d.url === A(p))
const ended = (p) => until(() => row(p), (d) => d && d.state !== 'progressing', p + ' to end')
const half = (p) => until(() => row(p), (d) => d?.receivedBytes >= HALF, p + ' at its half')
/** a download at its half, whose panel was answered with a path */
async function saveTo(p, target, from) {
  await t.dispatch('settings.set', { askDownloadLocation: true })
  await panels(true)
  await get(p, from)
  await until(() => panels(), (x) => x.open.length === 1, 'the panel of ' + p)
  await ev((_e, x) => globalThis.__swyr.answerSavePanel(x), target)
  await t.dispatch('settings.set', { askDownloadLocation: false })
  await half(p)
}
/** an extension's download, asked for by a name in the downloads folder */
const extGet = (p, request) =>
  ev(({ webContents }, [from, url, r]) => {
    const { session } = webContents.getAllWebContents().find((w) => w.getURL() === from)
    globalThis.__swyr.requestDownload({ url, ...r })
    session.downloadURL(url)
  }, [A('/page'), A(p), request])
/** an extension's download at its half that asked to overwrite a name and to have the person asked; the path its panel suggests */
async function extAsks(p, filename) {
  await panels(true)
  await extGet(p, { filename, conflict: 'overwrite', saveAs: true })
  const { open } = await until(() => panels(), (x) => x.open.length === 1, 'the panel of ' + p)
  await half(p)
  return open[0].suggested
}
/** lets the download end that was asked for first */
const releaseFirst = () => held.shift()?.()
const ROWS = (root) => `[...document.querySelectorAll('${root} [data-download]')].map((r) => ({ id: r.dataset.download, text: r.innerText.replace(/\\s+/g, ' '), open: Boolean(r.querySelector('[title="Open"]')), show: Boolean(r.querySelector('[title="Show in Finder"]')) }))`
const panelRow = async (win, id) => (await shell(win, ROWS(''))).find((r) => r.id === id)
const libraryRow = async (id) => ((await inLibrary(ROWS('[data-library="downloads"]'))) ?? []).find((r) => r.id === id)
const notice = (win) => shell(win, `(() => { const n = document.querySelector('[data-download-notice]'); return n && { name: n.querySelector('[data-download-notice-open]').title, text: n.querySelector('[data-download-text]').textContent, show: Boolean(n.querySelector('[data-download-reveal]')) } })()`)
const GONE = /The file was moved or deleted/
/** the panel of a window, once its sidebar has followed */
async function panel(win, show) {
  await inWin(win, 'downloads.open', { show })
  await until(() => shell(win, `Boolean(document.querySelector('[title="Change the downloads folder"]'))`), (x) => x === show, `the panel ${show ? 'open' : 'closed'}`)
}
async function library(fn) {
  await inWin(W, 'library.open', { section: 'downloads' })
  const tab = (await t.state()).windows[0].activeItemId
  try {
    await until(() => inLibrary(`document.querySelectorAll('[data-library="downloads"]').length`).catch(() => 0), (n) => n === 1, 'the Library')
    await fn()
  } finally {
    await inWin(W, 'tab.close', { id: tab })
  }
}

/** the downloads that never ended, by id, with the part that left each: that part has failed for them, no later one does */
const stuck = new Map()
/** ends what the part left under way */
async function settle(id) {
  release()
  await panels(false)
  const underWay = async () => (await list()).filter((d) => d.state === 'progressing' && !stuck.has(d.id))
  for (const d of await underWay()) await t.dispatch('downloads.cancel', { id: d.id })
  // a finished file is still progressing until it is marked: a cancel does nothing then, and a clear leaves its row
  try {
    await until(underWay, (l) => l.length === 0, `nothing of ${id} under way`)
  } catch (err) {
    for (const d of await underWay()) stuck.set(d.id, `${id} (${d.filename})`)
    throw err
  }
}

async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  const before = [...stuck.values()]
  let ok = true
  const step = async (run) => {
    try {
      await run()
    } catch (err) {
      if (ok) failed.push(id)
      ok = false
      console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 14).join('\n    '))
      if (before.length) console.log('    still under way from earlier parts:', before.join(', '))
    }
  }
  await step(async () => {
    dir = tmpDir('swyr-dlsafe171-dl-')
    await panels(false)
    await env('SWYR_TEST_OTHER_DISK', null)
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
    await panel(W, false)
    await t.dispatch('downloads.clear')
    await until(() => notice(W), (n) => !n, 'no notice')
    await handedOver()
    await fn()
  })
  // (here and not before the next part, so that a download that does not end fails the part that left it)
  await step(() => settle(id))
  if (ok) console.log('ok', id, label)
}

await t.waitFor((s) => s.windows?.length === 1, 'window')
const W = (await t.state()).windows[0].id
await inWin(W, 'tab.new', { url: A('/page') })
await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((w) => w.getURL() === u && w.getTitle() === 'page'), A('/page')), Boolean, 'the page')

try {
  await part('A1', 'a file that comes to the chosen path meanwhile stays, and the download says its new name', async () => {
    const folder = tmpDir('swyr-dlsafe171-chosen-')
    const target = path.join(folder, 'report.pdf')
    await saveTo('/slow/sent.pdf', target)
    fs.writeFileSync(target, OTHER, { flag: 'wx' })
    release()
    const d = await ended('/slow/sent.pdf')
    assert.equal(read(target), OTHER, 'the other file was replaced')
    assert.deepEqual(shown(folder), ['report (1).pdf', 'report.pdf'])
    assert.ok(whole(path.join(folder, 'report (1).pdf')))
    assert.deepEqual([d.state, d.path, d.filename, d.taken], ['completed', path.join(folder, 'report (1).pdf'), 'report (1).pdf', 'report.pdf'])
    const said = await until(() => notice(W), (n) => n && !/Downloading/.test(n.text), 'the notice of the end')
    assert.deepEqual([said.name, said.text], ['report (1).pdf', 'Saved under a new name'])
    await panel(W, true)
    const why = /Saved as report \(1\)\.pdf: report\.pdf was taken/
    await until(() => panelRow(W, d.id), (r) => r && why.test(r.text), 'its row to say so', 4000)
    await library(async () => until(() => libraryRow(d.id), (r) => r && why.test(r.text), 'its row in the Library to say so', 4000))
    assert.equal(await t.dispatch('downloads.reveal', { id: d.id }), true)
    assert.deepEqual(await handedOver(), [{ action: 'reveal', path: d.path }])
    nothingHidden(folder)
    nothingHidden(dir)
  })

  await part('A2', 'without a panel a file that comes to the path meanwhile stays', async () => {
    const at = path.join(dir, 'notes.txt')
    await get('/slow/notes.txt')
    await half('/slow/notes.txt')
    fs.writeFileSync(at, OTHER)
    release()
    const d = await ended('/slow/notes.txt')
    assert.equal(read(at), OTHER, 'the other file was written to')
    assert.deepEqual([d.state, d.filename, d.taken], ['completed', 'notes (1).txt', 'notes.txt'])
    assert.ok(whole(path.join(dir, 'notes (1).txt')))
    await panel(W, true)
    await until(() => panelRow(W, d.id), (r) => r && /Saved as notes \(1\)\.txt: notes\.txt was taken/.test(r.text), 'its row to say so', 4000)
    // right after the name was chosen, before the engine has made its file
    const early = path.join(dir, 'early.txt')
    await ev(({ webContents }, [from, file, text]) => {
      const ses = webContents.getAllWebContents().find((w) => w.getURL() === from).session
      ses.once('will-download', () => process.getBuiltinModule('node:fs').writeFileSync(file, text, { flag: 'wx' }))
    }, [A('/page'), early, OTHER])
    await get('/slow/early.txt')
    await half('/slow/early.txt')
    release()
    assert.equal((await ended('/slow/early.txt')).filename, 'early (1).txt')
    assert.equal(read(early), OTHER, 'the other file was replaced')
    assert.ok(whole(path.join(dir, 'early (1).txt')))
    // a link that leads nowhere counts as something
    await get('/slow/link.txt')
    await half('/slow/link.txt')
    fs.symlinkSync('nowhere', path.join(dir, 'link.txt'))
    release()
    assert.equal((await ended('/slow/link.txt')).filename, 'link (1).txt')
    assert.equal(fs.readlinkSync(path.join(dir, 'link.txt')), 'nowhere')
    // one that is cancelled leaves its own file nowhere, and the other one alone
    await get('/slow/stop.txt')
    await half('/slow/stop.txt')
    fs.writeFileSync(path.join(dir, 'stop.txt'), OTHER)
    await t.dispatch('downloads.cancel', { id: (await row('/slow/stop.txt')).id })
    assert.equal((await ended('/slow/stop.txt')).state, 'cancelled')
    assert.equal(read(path.join(dir, 'stop.txt')), OTHER)
    await until(() => fs.readdirSync(dir).filter((f) => f.startsWith('.')), (l) => l.length === 0, 'the hidden file of the cancelled download gone', 4000)
  })

  await part('A3', 'two downloads that end at one path are both there', async () => {
    const folder = tmpDir('swyr-dlsafe171-two-')
    const alias = path.join(tmpDir('swyr-dlsafe171-alias-'), 'link')
    fs.symlinkSync(folder, alias)
    await saveTo('/slow/one.bin', path.join(folder, 'same.bin'))
    await saveTo('/slow/two.bin', path.join(alias, 'same.bin'))
    release()
    const both = [await ended('/slow/one.bin'), await ended('/slow/two.bin')]
    assert.deepEqual(shown(folder), ['same (1).bin', 'same.bin'])
    assert.ok(shown(folder).every((f) => whole(path.join(folder, f))))
    assert.deepEqual(both.map((d) => d.state), ['completed', 'completed'])
    assert.deepEqual(both.map((d) => d.filename).sort(), ['same (1).bin', 'same.bin'])
    assert.equal(both.filter((d) => d.taken === 'same.bin').length, 1, 'one row says that its name was taken')
  })

  await part('A4', 'a file the person chose to replace is replaced, and a folder there by the end is not', async () => {
    const folder = tmpDir('swyr-dlsafe171-replace-')
    const older = path.join(folder, 'older.bin')
    fs.writeFileSync(older, 'older')
    await saveTo('/slow/new.bin', older)
    assert.equal(read(older), 'older', 'replaced before the download was whole')
    release()
    const d = await ended('/slow/new.bin')
    assert.deepEqual([d.state, d.path, d.taken], ['completed', older, undefined])
    assert.ok(whole(older))
    assert.deepEqual(shown(folder), ['older.bin'])
    await saveTo('/slow/newer.bin', older)
    fs.unlinkSync(older)
    fs.mkdirSync(older)
    fs.writeFileSync(path.join(older, 'inside.txt'), OTHER)
    release()
    const e = await ended('/slow/newer.bin')
    assert.deepEqual([e.state, e.filename, e.taken], ['completed', 'older (1).bin', 'older.bin'])
    assert.ok(whole(path.join(folder, 'older (1).bin')))
    assert.equal(read(path.join(older, 'inside.txt')), OTHER)
  })

  await part('A5', 'on another disk a file that comes while the copy is made stays', async () => {
    const folder = tmpDir('swyr-dlsafe171-disk-')
    const target = path.join(folder, 'far.bin')
    await env('SWYR_TEST_OTHER_DISK', '1')
    await saveTo('/slow/far.bin', target)
    // as the copy, under its hidden name, was made
    await ev((_e, [file, text]) => {
      const { promises, writeFileSync } = process.getBuiltinModule('node:fs')
      const open = promises.open
      promises.open = async (p, flags, ...rest) => {
        const f = await open(p, flags, ...rest)
        if (flags === 'wx' && String(p).includes('.swyr-saving-')) {
          promises.open = open
          writeFileSync(file, text, { flag: 'wx' })
        }
        return f
      }
    }, [target, OTHER])
    release()
    const d = await ended('/slow/far.bin')
    assert.equal(read(target), OTHER, 'the other file was replaced')
    assert.deepEqual([d.state, d.filename, d.taken], ['completed', 'far (1).bin', 'far.bin'])
    assert.ok(whole(path.join(folder, 'far (1).bin')))
    nothingHidden(folder)
    nothingHidden(dir)
  })

  await part('A6', 'a file that cannot be put in its place is kept, and its row says where', async () => {
    for (const disk of [null, '1']) {
      await env('SWYR_TEST_OTHER_DISK', disk)
      const name = disk ? 'far.bin' : 'near.bin'
      const folder = tmpDir('swyr-dlsafe171-closed-')
      await saveTo('/slow/' + name, path.join(folder, 'chosen-' + name))
      fs.chmodSync(folder, 0o555)
      try {
        release()
        const d = await ended('/slow/' + name)
        assert.equal(d.state, 'interrupted')
        assert.deepEqual(shown(folder), [])
        assert.ok(shown(dir).includes('chosen-' + name), 'the file is gone: ' + fs.readdirSync(dir))
        assert.ok(whole(path.join(dir, 'chosen-' + name)))
        nothingHidden(dir)
        await panel(W, true)
        const { text } = await until(() => panelRow(W, d.id), (r) => r && /Failed/.test(r.text), 'its row to say failed', 4000)
        assert.ok(text.includes(`The file was kept as ${path.basename(dir)}/chosen-${name}`), text)
        // cleared from the list, it is still there
        await t.dispatch('downloads.clear')
        assert.ok(whole(path.join(dir, 'chosen-' + name)))
      } finally {
        fs.chmodSync(folder, 0o755)
      }
    }
  })

  await part('A7', 'on a disk without second names a file at the path stays too', async () => {
    /** late: another program makes the file after the look and right before the name is taken */
    const without = (late) =>
      ev((_e, [late, text]) => {
        const m = process.getBuiltinModule('node:fs')
        const real = (globalThis.__dlsafeReal ??= { link: m.linkSync, open: m.openSync })
        m.linkSync = (from, to) => {
          throw Object.assign(new Error('not supported (test)'), { code: m.existsSync(to) ? 'EEXIST' : 'ENOTSUP' })
        }
        m.openSync = (p, flags, ...rest) => {
          if (late && flags === 'wx') {
            late = false
            m.writeFileSync(p, text)
          }
          return real.open(p, flags, ...rest)
        }
      }, [late, OTHER])
    try {
      for (const late of [false, true]) {
        const at = path.join(dir, `plain-${late}.bin`)
        await get('/slow/' + path.basename(at))
        await half('/slow/' + path.basename(at))
        await without(late)
        if (!late) fs.writeFileSync(at, OTHER)
        release()
        const d = await ended('/slow/' + path.basename(at))
        assert.ok(fs.existsSync(at), 'no file at the path')
        assert.equal(read(at), OTHER, 'the other file was replaced')
        assert.deepEqual([d.state, d.filename], ['completed', `plain-${late} (1).bin`])
        assert.ok(whole(path.join(dir, d.filename)))
      }
      nothingHidden(dir)
    } finally {
      await ev(() => {
        const m = process.getBuiltinModule('node:fs')
        const real = globalThis.__dlsafeReal
        if (real) Object.assign(m, { linkSync: real.link, openSync: real.open })
      })
    }
  })

  await part('A8', 'a download that goes on after a cut leaves a file put at its path alone', async () => {
    broken = true
    await get('/cut/cut.bin')
    const d = await until(() => row('/cut/cut.bin'), (x) => x?.state === 'interrupted', 'the cut download', 30000)
    // in place of whatever the engine has there
    const at = path.join(dir, 'cut.bin')
    const theirs = 'P'.repeat(NEW.length)
    fs.writeFileSync(at + '.new', theirs)
    fs.renameSync(at + '.new', at)
    broken = false
    assert.ok(await t.dispatch('downloads.retry', { id: d.id }))
    const e = await until(() => row('/cut/cut.bin'), (x) => x?.state === 'completed', 'its end', 20000)
    assert.ok(read(at) === theirs, 'the other file was written to')
    assert.equal(e.filename, 'cut (1).bin')
    assert.ok(whole(path.join(dir, 'cut (1).bin')))
    nothingHidden(dir)
  })

  await part('A9', 'a link that leads nowhere at the start: a file put in its place stays', async () => {
    const at = path.join(dir, 'report.pdf')
    fs.symlinkSync('nowhere', at)
    await get('/slow/report.pdf')
    await half('/slow/report.pdf')
    fs.unlinkSync(at)
    fs.writeFileSync(at, OTHER)
    release()
    const d = await ended('/slow/report.pdf')
    assert.equal(read(at), OTHER, 'the other file was replaced')
    assert.deepEqual([d.state, d.filename], ['completed', 'report (1).pdf'])
    assert.ok(whole(path.join(dir, 'report (1).pdf')))
    nothingHidden(dir)
  })

  await part('A10', 'the path accepted in the panel is the path: a download that ended at the name asked for stays', async () => {
    const at = path.join(dir, 'data.csv')
    await get('/slow/data.csv')
    await half('/slow/data.csv')
    assert.equal(await extAsks('/other/data.csv', 'data.csv'), path.join(dir, 'data (1).csv'))
    releaseFirst()
    assert.equal((await ended('/slow/data.csv')).path, at)
    const before = fs.lstatSync(at).ino
    await ev(() => globalThis.__swyr.answerSavePanel('save'))
    release()
    const d = await ended('/other/data.csv')
    assert.equal(fs.lstatSync(at).ino, before, 'the file of the first download was replaced')
    assert.deepEqual([d.state, d.path, d.taken], ['completed', path.join(dir, 'data (1).csv'), undefined])
    assert.deepEqual(shown(dir), ['data (1).csv', 'data.csv'])
    nothingHidden(dir)
  })

  await part('A11', 'a name that was free and accepted is not called taken', async () => {
    await get('/slow/sheet.csv')
    await half('/slow/sheet.csv')
    assert.equal(await extAsks('/other/sheet.csv', 'sheet.csv'), path.join(dir, 'sheet (1).csv'))
    await t.dispatch('downloads.cancel', { id: (await row('/slow/sheet.csv')).id })
    await ended('/slow/sheet.csv')
    await ev(() => globalThis.__swyr.answerSavePanel('save'))
    release()
    const d = await ended('/other/sheet.csv')
    assert.deepEqual([d.state, d.path, d.taken], ['completed', path.join(dir, 'sheet (1).csv'), undefined])
    await panel(W, true)
    assert.doesNotMatch((await until(() => panelRow(W, d.id), (r) => r?.show, 'its finished row', 4000)).text, /taken/)
    // the folders of a suggested path are made once it is accepted
    const deep = path.join(dir, 'new', 'deeper', 'deep.csv')
    assert.equal(await extAsks('/other/deep.csv', 'new/deeper/deep.csv'), deep)
    assert.ok(!fs.existsSync(path.join(dir, 'new')))
    await ev(() => globalThis.__swyr.answerSavePanel('save'))
    release()
    assert.equal((await ended('/other/deep.csv')).path, deep)
    assert.ok(whole(deep))
  })

  await part('A12', 'the choice to replace is for the file that was there, not for its path', async () => {
    const folder = tmpDir('swyr-dlsafe171-one-')
    const changes = {
      other: (at) => { fs.renameSync(at, at + '.away'); fs.writeFileSync(at, OTHER) },
      written: (at) => fs.writeFileSync(at, OTHER),
      link: (at) => { fs.renameSync(at, at + '.away'); fs.symlinkSync('nowhere', at) },
      gone: (at) => fs.renameSync(at, at + '.away')
    }
    const wrong = []
    for (const disk of [null, '1']) {
      await env('SWYR_TEST_OTHER_DISK', disk)
      for (const [how, change] of Object.entries(changes)) {
        const name = `${how}${disk ?? ''}.bin`
        const at = path.join(folder, name)
        fs.writeFileSync(at, 'older')
        await saveTo('/slow/' + name, at)
        change(at)
        release()
        const d = await ended('/slow/' + name)
        const free = path.join(folder, name.replace('.bin', ' (1).bin'))
        const now = how === 'gone' ? whole(at) : how === 'link' ? fs.lstatSync(at).isSymbolicLink() : read(at) === OTHER
        const said = how === 'gone' ? d.path === at && !d.taken : d.path === free && d.taken === name && whole(free)
        if (!now || !said || d.state !== 'completed') wrong.push(`${name}: ${d.state} ${d.filename} taken ${d.taken}, the file there ${now ? 'stays' : 'is lost'}`)
      }
    }
    assert.deepEqual(wrong, [])
    nothingHidden(folder)
    nothingHidden(dir)
  })

  await part('A13', 'a file that comes in the moments of the move itself stays', async () => {
    const folder = tmpDir('swyr-dlsafe171-moment-')
    /** another program puts its file at the path as the old one is set aside: right before that, or right after */
    const at = async (when, file) =>
      ev((_e, [when, file, text]) => {
        const m = process.getBuiltinModule('node:fs')
        const { renameSync, promises } = m
        const { rename } = promises
        const theirs = () => {
          m.renameSync = renameSync
          promises.rename = rename
          const made = file + '.made'
          m.writeFileSync(made, text)
          renameSync(made, file)
        }
        m.renameSync = (from, to) => {
          if (from !== file && to !== file) return renameSync(from, to)
          if (when === 'before') theirs()
          renameSync(from, to)
          if (when === 'after') theirs()
        }
        promises.rename = async (from, to) => m.renameSync(from, to)
      }, [when, file, OTHER])
    for (const when of ['before', 'after']) {
      const file = path.join(folder, when + '.bin')
      fs.writeFileSync(file, 'older')
      await saveTo(`/slow/${when}.bin`, file)
      await at(when, file)
      release()
      const d = await ended(`/slow/${when}.bin`)
      assert.ok(read(file) === OTHER, `the file that came right ${when} was replaced`)
      assert.equal(d.taken, when + '.bin')
      assert.ok(whole(d.path))
      if (when === 'before') {
        assert.deepEqual([d.filename, d.moved], ['before (1).bin', undefined])
        continue
      }
      // the older one is not lost either, and is named
      assert.equal(d.filename, 'after (2).bin')
      assert.equal(read(path.join(folder, 'after (1).bin')), 'older')
      const both = 'Saved as after (2).bin: after.bin was taken. The file that was after.bin is now after (1).bin'
      await until(() => notice(W), (n) => n?.text === 'Downloaded. ' + both, 'the notice of both downloads to say both', 4000)
      await panel(W, true)
      await until(() => panelRow(W, d.id), (r) => r?.text.includes(both), 'its row to say both', 4000)
      await library(() => until(() => libraryRow(d.id), (r) => r?.text.includes(both), 'its row in the Library to say both', 4000))
    }
    nothingHidden(folder)
  })

  await part('A14', 'the file an extension asked to overwrite is replaced, another one that came to its path stays', async () => {
    const wrong = []
    for (const how of ['same', 'other']) {
      const name = `ext-${how}.bin`
      const at = path.join(dir, name)
      fs.writeFileSync(at, 'older')
      await extGet('/slow/' + name, { filename: name, conflict: 'overwrite' })
      await half('/slow/' + name)
      if (how === 'other') {
        fs.unlinkSync(at)
        fs.writeFileSync(at, OTHER)
      }
      release()
      const d = await ended('/slow/' + name)
      const right = how === 'same' ? d.path === at && whole(at) && !d.taken : read(at) === OTHER && d.filename === 'ext-other (1).bin' && d.taken === name && whole(d.path)
      if (!right) wrong.push(`${how}: ${d.filename} taken ${d.taken}`)
    }
    assert.deepEqual(wrong, [])
    nothingHidden(dir)
  })

  await part('A15', 'an older file that could not get its name back is named by the row', async () => {
    const folder = tmpDir('swyr-dlsafe171-aside-')
    /** the download is refused its place once the older file is set aside; stuck: so is the older file its way back */
    const refuse = (file, stuck) =>
      ev((_e, [file, stuck, text]) => {
        const m = process.getBuiltinModule('node:fs')
        const real = (globalThis.__dlsafeReal2 ??= { renameSync: m.renameSync, linkSync: m.linkSync })
        Object.assign(m, real)
        let aside = ''
        m.renameSync = (from, to) => {
          real.renameSync(from, to)
          if (from === file) {
            aside = to
            m.writeFileSync(file, text, { flag: 'wx' })
          }
        }
        m.linkSync = (from, to) => {
          if (stuck && aside && from === aside) throw Object.assign(new Error('refused (test)'), { code: 'EXDEV' })
          real.linkSync(from, to)
        }
      }, [file, stuck, OTHER])
    try {
      const stuck = path.join(folder, 'stuck.bin')
      fs.writeFileSync(stuck, 'older')
      await saveTo('/slow/stuck.bin', stuck)
      await refuse(stuck, true)
      release()
      const d = await ended('/slow/stuck.bin')
      assert.deepEqual([d.state, d.filename, read(stuck)], ['completed', 'stuck (1).bin', OTHER])
      assert.ok(whole(d.path))
      const [hidden] = fs.readdirSync(folder).filter((f) => f.startsWith('.swyr-saving-'))
      assert.equal(read(path.join(folder, hidden)), 'older')
      const told = await until(() => notice(W), (n) => n && !/Downloading/.test(n.text), 'the notice of the end')
      await panel(W, true)
      const text = `Saved as stuck (1).bin: stuck.bin was taken. The file that was stuck.bin is now the hidden file ${path.basename(folder)}/${hidden}`
      // (the notice of this one alone)
      assert.equal(told.text, text)
      await until(() => panelRow(W, d.id), (r) => r?.text.includes(text), 'the row to name the hidden file', 4000)
      // asked for in small letters
      fs.writeFileSync(path.join(folder, 'Case.TXT'), 'older')
      const small = path.join(folder, 'case.txt')
      if (!fs.existsSync(small)) return void console.log('A15: this disk tells letter cases apart')
      await saveTo('/slow/case.txt', small)
      await refuse(small, false)
      release()
      const e = await ended('/slow/case.txt')
      assert.deepEqual(e.moved, { from: 'Case.TXT', to: 'Case (1).TXT' })
      assert.equal(read(path.join(folder, 'Case (1).TXT')), 'older')
      assert.ok(shown(folder).includes('Case (1).TXT'), 'the letters: ' + shown(folder))
    } finally {
      await ev(() => void Object.assign(process.getBuiltinModule('node:fs'), globalThis.__dlsafeReal2 ?? {}))
    }
  })

  await part('A16', 'a folder of the accepted path that cannot be used: the row says where the file is and why', async () => {
    const outside = tmpDir('swyr-dlsafe171-outside-')
    for (const [name, make] of [['plain', (at) => fs.writeFileSync(at, OTHER)], ['link', (at) => fs.symlinkSync(outside, at)]]) {
      const file = name + '.csv'
      assert.equal(await extAsks('/other/' + file, `${name}/${file}`), path.join(dir, name, file))
      make(path.join(dir, name))
      await ev(() => globalThis.__swyr.answerSavePanel('save'))
      release()
      const d = await ended('/other/' + file)
      assert.deepEqual([d.state, d.path], ['completed', path.join(dir, file)])
      assert.ok(whole(d.path))
      await panel(W, true)
      const text = `Saved as ${path.basename(dir)}/${file}: the folder ${name} could not be used`
      await until(() => panelRow(W, d.id), (r) => r?.text.includes(text), 'the row to say so', 4000)
      await panel(W, false)
    }
    assert.equal(read(path.join(dir, 'plain')), OTHER)
    assert.deepEqual(fs.readdirSync(outside), [])
  })

  await part('A17', 'a file that replaced another one stays when the download is cancelled or cleared, or its window closes', async () => {
    await env('SWYR_TEST_QUARANTINE', 'slow')
    try {
      const lost = []
      for (const how of ['cancel', 'ext', 'clear', 'close']) {
        const at = path.join(dir, how + '.bin')
        fs.writeFileSync(at, 'older')
        let w = W
        if (how === 'close') {
          await inWin(W, 'window.newIncognito')
          w = (await until(async () => (await t.state()).windows.find((x) => x.incognito), Boolean, 'the private window')).id
          await inWin(w, 'tab.new', { url: A('/private') })
          await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((x) => x.getURL() === u), A('/private')), Boolean, 'the private page')
          await sleep(300)
        }
        if (how === 'ext') {
          await extGet('/slow/ext.bin', { filename: 'ext.bin', conflict: 'overwrite' })
          await half('/slow/ext.bin')
        } else await saveTo(`/slow/${how}.bin`, at, how === 'close' ? '/private' : undefined)
        release()
        await until(() => isWhole(at), Boolean, 'the file in its place')
        // the engine's own end of it is told
        await sleep(200)
        const d = await row(`/slow/${how}.bin`)
        assert.equal(d.state, 'progressing', 'the test came too late')
        if (how === 'clear') await t.dispatch('downloads.clear')
        else if (how === 'close') await inWin(w, 'window.close')
        else {
          await panel(W, true)
          const cancelled = await t.dispatch('downloads.cancel', { id: d.id })
          const button = await shell(W, `Boolean(document.querySelector('[data-download="${d.id}"] [title="Cancel"]'))`)
          if (cancelled || button) lost.push(`${how}: cancel ${cancelled}, its button ${button}`)
        }
        await sleep(300)
        if (!isWhole(at)) lost.push(how + ': the file is gone')
        if (how !== 'close') {
          const end = (await ended(`/slow/${how}.bin`)).state
          if (end !== 'completed') lost.push(`${how}: ${end}`)
        }
        if (!fs.existsSync(at)) lost.push(how + ': the file is gone at the end')
      }
      assert.deepEqual(lost, [])
    } finally {
      await env('SWYR_TEST_QUARANTINE', null)
    }
  })

  await part('B1', 'Open and Show in Finder in the panel on a file that is gone', async () => {
    await panel(W, true)
    for (const [name, button] of [['open.bin', '[data-download-open]'], ['show.bin', '[title="Show in Finder"]']]) {
      await get('/small/' + name)
      const d = await ended('/small/' + name)
      const before = await until(() => panelRow(W, d.id), (r) => r?.show, 'its finished row')
      assert.ok(before.open)
      fs.unlinkSync(path.join(dir, name))
      await shell(W, `(document.querySelector('[data-download="${d.id}"] ${button}').click(), true)`)
      const after = await until(() => panelRow(W, d.id), (r) => GONE.test(r.text), 'the row to say so', 4000)
      assert.deepEqual([after.open, after.show], [false, false])
      assert.deepEqual(await handedOver(), [], 'the system was asked')
    }
  })

  await part('B2', 'Show in Finder in the notice on a file that is gone', async () => {
    await get('/small/told.bin')
    await ended('/small/told.bin')
    await until(() => notice(W), (n) => n?.show, 'the notice with its button')
    fs.unlinkSync(path.join(dir, 'told.bin'))
    await shell(W, `(document.querySelector('[data-download-reveal]').click(), true)`)
    const after = await until(() => notice(W), (n) => n && GONE.test(n.text), 'the notice to say so', 3000)
    assert.equal(after.show, false)
    assert.deepEqual(await handedOver(), [], 'the system was asked')
  })

  await part('B3', 'Library > Downloads on files that are gone', async () => {
    const all = []
    for (const name of ['first.bin', 'second.bin', 'third.bin']) {
      await get('/small/' + name)
      all.push(await ended('/small/' + name))
    }
    fs.unlinkSync(path.join(dir, 'first.bin'))
    await library(async () => {
      // looked for as it opened
      const first = await until(() => libraryRow(all[0].id), (r) => r && GONE.test(r.text), 'the first row to say so', 4000)
      assert.deepEqual([first.open, first.show], [false, false])
      for (const [d, title] of [[all[1], 'Open'], [all[2], 'Show in Finder']]) {
        assert.ok((await libraryRow(d.id)).open, 'a file that is there')
        fs.unlinkSync(d.path)
        await inLibrary(`(document.querySelector('[data-library="downloads"] [data-download="${d.id}"] [title="${title}"]').click(), true)`)
        const r = await until(() => libraryRow(d.id), (x) => GONE.test(x.text), 'the row to say so', 4000)
        assert.deepEqual([r.open, r.show], [false, false])
      }
      assert.deepEqual(await handedOver(), [], 'the system was asked')
    })
  })

  await part('B4', 'a panel that opens looks for the files of its rows', async () => {
    await get('/small/here.bin')
    const here = await ended('/small/here.bin')
    await get('/small/away.bin')
    const away = await ended('/small/away.bin')
    await get('/small/old.bin')
    const old = await ended('/small/old.bin')
    fs.renameSync(away.path, away.path + '.moved')
    await saveTo('/slow/over.bin', old.path)
    release()
    const over = await ended('/slow/over.bin')
    assert.equal(over.path, old.path)
    await panel(W, true)
    assert.match((await until(() => panelRow(W, away.id), (r) => r && !r.show, 'the row of the moved file', 4000)).text, GONE)
    assert.match((await until(() => panelRow(W, old.id), (r) => r && !r.show, 'the row of the replaced file', 4000)).text, /A later download replaced the file/)
    for (const d of [here, over]) await until(() => panelRow(W, d.id), (r) => r?.show, 'the row of a file that is there', 4000)
    // back at its path, it is found when the panel opens again
    fs.renameSync(away.path + '.moved', away.path)
    await panel(W, false)
    await panel(W, true)
    const back = await until(() => panelRow(W, away.id), (r) => r?.show, 'the row of the file that is back', 4000)
    assert.ok(back.open && !GONE.test(back.text))
    // a private window looks for its own files; the list of a regular window has none of them
    await inWin(W, 'window.newIncognito')
    const w = (await until(async () => (await t.state()).windows.find((x) => x.incognito), Boolean, 'the private window')).id
    await inWin(w, 'tab.new', { url: A('/private') })
    await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((x) => x.getURL() === u), A('/private')), Boolean, 'the private page')
    await sleep(300)
    await get('/small/secret.bin', '/private')
    const secret = await ended('/small/secret.bin')
    assert.equal(secret.incognito, true)
    fs.unlinkSync(secret.path)
    await inWin(W, 'downloads.seen', { ids: [], look: [secret.id] })
    assert.equal((await row('/small/secret.bin')).lost, undefined, 'a regular window looked for a private file')
    await panel(w, true)
    assert.match((await until(() => panelRow(w, secret.id), (r) => r && !r.show, 'the private row', 4000)).text, GONE)
    assert.equal(await panelRow(W, secret.id), undefined)
    await inWin(w, 'window.close')
  })

  /** the rows of the panel, opened anew */
  const reopened = async (id, pred, label) => {
    await panel(W, false)
    await panel(W, true)
    return until(() => panelRow(W, id), (r) => r && pred(r), label, 4000)
  }

  await part('B5', 'a file that is back at its path is found after a later download had the path', async () => {
    await get('/small/turn.bin')
    const a = await ended('/small/turn.bin')
    fs.renameSync(a.path, a.path + '.mine')
    await get('/slow/turn.bin')
    await half('/slow/turn.bin')
    release()
    const b = await ended('/slow/turn.bin')
    assert.equal(b.path, a.path)
    assert.match((await reopened(a.id, (r) => !r.show, 'the first row without its buttons')).text, GONE)
    fs.renameSync(b.path, b.path + '.second')
    fs.renameSync(a.path + '.mine', a.path)
    const back = await reopened(a.id, (r) => r.show, 'the first row with its buttons back')
    assert.ok(back.open && !GONE.test(back.text))
    assert.equal(await t.dispatch('downloads.reveal', { id: a.id }), true)
    assert.deepEqual(await handedOver(), [{ action: 'reveal', path: a.path }])
    // and the second one's file is not there
    assert.match((await reopened(b.id, (r) => !r.show, 'the second row')).text, GONE)
  })

  await part('B6', 'a file of another program that a download replaced is not told as the first row\'s', async () => {
    await get('/small/seat.bin')
    const a = await ended('/small/seat.bin')
    fs.renameSync(a.path, a.path + '.mine')
    fs.writeFileSync(a.path, OTHER)
    await saveTo('/slow/seat.bin', a.path)
    release()
    assert.equal((await ended('/slow/seat.bin')).path, a.path)
    const r = await reopened(a.id, (x) => !x.show, 'the row after the replace')
    assert.match(r.text, GONE)
    assert.doesNotMatch(r.text, /later download/)
  })

  await part('B7', 'a private download that replaces a file is not told of in the regular row', async () => {
    await get('/small/own.bin')
    const a = await ended('/small/own.bin')
    await inWin(W, 'window.newIncognito')
    const w = (await until(async () => (await t.state()).windows.find((x) => x.incognito), Boolean, 'the private window')).id
    try {
      await inWin(w, 'tab.new', { url: A('/private') })
      await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((x) => x.getURL() === u), A('/private')), Boolean, 'the private page')
      await sleep(300)
      await saveTo('/slow/own.bin', a.path, '/private')
      release()
      const b = await ended('/slow/own.bin')
      assert.deepEqual([b.incognito, b.path], [true, a.path])
      const r = await reopened(a.id, (x) => !x.show, 'the regular row')
      assert.match(r.text, GONE)
      assert.doesNotMatch(r.text, /later download/)
    } finally {
      await inWin(w, 'window.close')
    }
  })

  await part('B8', 'a file that was written to or saved anew keeps its buttons', async () => {
    await get('/small/draft.txt')
    const d = await ended('/small/draft.txt')
    fs.appendFileSync(d.path, 'more')
    await reopened(d.id, (r) => r.show && r.open, 'the row of the file written to')
    fs.writeFileSync(d.path + '.new', 'saved anew')
    fs.renameSync(d.path + '.new', d.path)
    await reopened(d.id, (r) => r.show && r.open, 'the row of the file saved anew')
    assert.equal((await row('/small/draft.txt')).lost, undefined)
  })
} finally {
  await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\ndlsafe171 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dlsafe171-e2e: all passed')
process.exit(0)
