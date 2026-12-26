// Small checks (BUGS rows 661 to 665), in one hidden launch with a temporary profile and local pages only.
//   D2  a download cut off before its save panel is answered, which could still be resumed, leaves no hidden file in
//       the downloads folder once it leaves the list, nor (D2q) once swyr quits
//   E3  an extension's download of an address a page downloads at the same moment stays the extension's own, and a
//       download still waiting for its save panel never shows the extension its hidden file name
//   B4  another browser's places database whose copy fails leaves no temporary folder (with a copy of the database) behind
//   B5  a top folder named constructor in another browser's bookmarks list keeps its name, and a key named __proto__ in the file adds no bookmark
//   C5  an imported canvas keeps no image whose file is named like a built-in property (constructor, toString)
//   M6  a tab closed while swyr sends it to picture-in-picture keeps no picture-in-picture mark
// SMALL7_ONLY=D2,E3 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('small7', 8)
const only = (process.env.SMALL7_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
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

// ----- local pages
let firstSame = true
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  // D2: a download the server could resume (ranges, a validator) whose connection is cut halfway, every time
  if (url.startsWith('/cut/')) {
    const head = { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="cut.bin"', 'accept-ranges': 'bytes', etag: '"small7-cut"', 'last-modified': 'Mon, 01 Jun 2026 00:00:00 GMT', 'cache-control': 'no-store' }
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? '')
    if (range) res.writeHead(206, { ...head, 'content-range': `bytes ${range[1]}-1999999/2000000`, 'content-length': String(2000000 - Number(range[1])) })
    else res.writeHead(200, { ...head, 'content-length': '2000000' })
    let sent = 0
    const tick = setInterval(() => {
      if (sent++ < 4) return void res.write(Buffer.alloc(32 * 1024, 7))
      clearInterval(tick)
      res.destroy()
    }, 150)
    return
  }
  // E3: the same address; the first request (the extension's) answers late, the page's at once
  if (url.startsWith('/same7')) {
    const send = () => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="served-same7.txt"', 'cache-control': 'no-store' })
      res.end('same7\n')
    }
    if (firstSame) {
      firstSame = false
      return void setTimeout(send, 2500)
    }
    return send()
  }
  if (url.startsWith('/file/')) {
    const name = url.slice(6).replace(/[^a-z0-9]/gi, '')
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="served-${name}.txt"`, 'cache-control': 'no-store' })
    return res.end('file ' + name + '\n')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  // M6: a playing video (drawn from a canvas, no media file) whose picture-in-picture request answers yes after 1.5 s
  // (without a window: what matters is when the answer reaches swyr)
  if (url.startsWith('/video'))
    return res.end(`<!doctype html><title>video7</title><canvas id="c" width="64" height="64"></canvas><video id="v" muted playsinline width="64" height="64"></video><script>
const c = document.getElementById('c'), x = c.getContext('2d'); let n = 0
setInterval(() => { x.fillStyle = n++ % 2 ? 'red' : 'blue'; x.fillRect(0, 0, 64, 64) }, 50)
const v = document.getElementById('v'); v.srcObject = c.captureStream(20); v.play()
HTMLVideoElement.prototype.requestPictureInPicture = function () { return new Promise((r) => setTimeout(r, 1500)) }
</script>`)
  const name = url.replace(/[^a-z0-9]/gi, '')
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const A = (p) => `http://127.0.0.1:${PORT}${p}`

// ----- fixture files (made up here, in temporary folders)
// the app's own temp folder. What the app writes for this test goes in it: the downloads guard, which runs in the app, takes
// that folder, not this process's, for the temporary one
const appTmp = tmpDir('swyr-small7-apptmp-')
const fx = path.join(appTmp, 'fx')
fs.mkdirSync(fx)
// B4: a places database (another browser's) whose -wal sidecar cannot be copied (a folder in its place)
const places = path.join(fx, 'places.sqlite')
{
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(places)
  d.exec(`CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT);
    CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, guid TEXT);
    INSERT INTO moz_places (id, url) VALUES (1, '${A('/b4')}');
    INSERT INTO moz_bookmarks VALUES (1, 2, NULL, 0, 0, '', 'root________');
    INSERT INTO moz_bookmarks VALUES (2, 2, NULL, 1, 0, 'toolbar', 'toolbar_____');
    INSERT INTO moz_bookmarks VALUES (3, 1, 1, 2, 0, 'b4', 'bookmark4___');`)
  d.close()
  fs.mkdirSync(places + '-wal')
}
// B5: a bookmarks list file of another browser (XML property list, with a date so it takes swyr's own reader)
const plist = path.join(fx, 'Bookmarks.plist')
const leaf = (u, t) => `<dict><key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string><key>URLString</key><string>${u}</string><key>URIDictionary</key><dict><key>title</key><string>${t}</string></dict></dict>`
const list = (title, kids, extra = '') => `<dict><key>WebBookmarkType</key><string>WebBookmarkTypeList</string><key>Title</key><string>${title}</string>${extra}<key>Children</key><array>${kids.join('')}</array></dict>`
fs.writeFileSync(
  plist,
  `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">` +
    list('', [
      list('constructor', [leaf(A('/b5-a'), 'b5 a')]),
      list('BookmarksBar', [leaf(A('/b5-bar'), 'b5 bar')]),
      list('toString', [leaf(A('/b5-c'), 'b5 c'), `<dict><key>__proto__</key>${leaf(A('/b5-proto'), 'b5 proto')}</dict>`], '<key>Added</key><date>2026-01-01T00:00:00Z</date>')
    ]) +
    '</plist>'
)

// ================================================================ the launch
const downloads = path.join(appTmp, 'downloads')
fs.mkdirSync(downloads)
const savedTmp = process.env.TMPDIR
process.env.TMPDIR = appTmp
let t
try {
  t = await launch({})
} finally {
  if (savedTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = savedTmp
}
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const wcIdOf = (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix)
const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels?.(x) ?? null, hold)
const answer = (a) => ev((_e, x) => globalThis.__swyr.answerSavePanel?.(x) ?? false, a)
async function until(fn, pred, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(150)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
}
async function open(url, title) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading, 'page ' + title)
  return id
}
const hidden = () => fs.readdirSync(downloads).filter((f) => f.startsWith('.swyr-saving-'))
let d2Hidden = null

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { downloadDirectory: downloads })

  // ----- E3: the real extension API (chrome.downloads) of a local test extension
  const profile = (await t.state()).profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-gates2/dl') })
  const run = (step, args) =>
    Promise.race([
      ev((_e, [n, a]) => globalThis.__small7Driver?.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [step, args ?? {}]),
      sleep(20000).then(() => ({ error: 'no answer' }))
    ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const call = (ns, fn, ...args) => run('call', { ns, fn, args })

  await part('E3', 'an extension download stays its own beside a page download of the same address, and never shows a hidden name', async () => {
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the test extension loaded: ' + JSON.stringify(ext))
    await ev(
      async ({ session, BrowserWindow }, [part, i]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/driver.html`)
        globalThis.__small7Driver = w
      },
      [partition, ext.id]
    )
    await until(() => run('hello').catch(() => false), (v) => v === true, 'the extension worker', 15000)
    await open(A('/e3page'), 'e3page')
    const wc = await wcIdOf(A('/e3page'))
    const U = A('/same7')
    // the extension asks first (its answer comes late); the page downloads the same address meanwhile
    const asked = call('downloads', 'download', { url: U, filename: 'ext-chosen7.txt' })
    await sleep(700)
    await ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wc, U])
    const r = await asked
    assert.equal(typeof r?.ok, 'number', 'the extension download did not start: ' + JSON.stringify(r))
    let found
    for (let i = 0; i < 60; i++) {
      found = (await call('downloads', 'search', { id: r.ok })).ok?.[0]
      if (found && found.state !== 'in_progress') break
      await sleep(250)
    }
    console.log('E3', JSON.stringify(found))
    assert.equal(path.basename(found?.filename ?? ''), 'ext-chosen7.txt', 'the id the extension got is not its own download: ' + JSON.stringify(found))
    const s = await t.state()
    assert.ok(s.downloads.some((d) => d.filename === 'served-same7.txt'), 'the page download lost its name: ' + JSON.stringify(s.downloads.map((d) => d.filename)))
    // a download waiting for its save panel: the extension sees no file name yet, never the hidden one
    await panels(true)
    try {
      const sa = await call('downloads', 'download', { url: A('/file/sa7'), filename: 'sa7.txt', saveAs: true })
      assert.equal(typeof sa?.ok, 'number', JSON.stringify(sa))
      await until(() => panels(), (p) => p?.open.length === 1, 'the save panel')
      await sleep(800)
      const waiting = (await call('downloads', 'search', { id: sa.ok })).ok?.[0]
      assert.ok(waiting && !String(waiting.filename).includes('.swyr-saving-'), 'the extension was shown the hidden name: ' + JSON.stringify(waiting))
      assert.equal(await answer('save'), true)
      const saved = await until(async () => (await call('downloads', 'search', { id: sa.ok })).ok?.[0], (d) => d && d.exists === true, 'the saved file', 15000)
      assert.equal(saved.filename, path.join(downloads, 'sa7.txt'), 'the extension is not shown the answered path: ' + JSON.stringify(saved))
    } finally {
      await panels(false)
    }
  })

  await part('B4', 'a places database whose copy fails leaves no temporary folder behind', async () => {
    const before = fs.readdirSync(appTmp).filter((f) => f.startsWith('swyr-bookmarks-'))
    const r = await t.dispatch('import.firefox', { path: places })
    console.log('B4', JSON.stringify(r))
    assert.ok(r?.error, 'the import did not fail: ' + JSON.stringify(r))
    const left = fs.readdirSync(appTmp).filter((f) => f.startsWith('swyr-bookmarks-') && !before.includes(f))
    assert.deepEqual(left, [], 'temporary folders left: ' + JSON.stringify(left.map((d) => fs.readdirSync(path.join(appTmp, d)))))
  })

  await part('B5', 'a top folder named constructor keeps its name; a __proto__ key adds no bookmark', async () => {
    const r = await t.dispatch('import.safari', { path: plist })
    console.log('B5', JSON.stringify(r))
    assert.ok(r && !r.error, JSON.stringify(r))
    assert.equal(r.bookmarks, 3, 'bookmarks imported (a, bar, c; never the __proto__ entry): ' + JSON.stringify(r))
    const s = await t.state()
    const titles = s.items.filter((i) => i.parentId === r.folderId).map((i) => i.title ?? i.customTitle ?? null)
    console.log('B5 titles', JSON.stringify(titles))
    assert.ok(titles.includes('constructor'), 'the folder named constructor lost its name: ' + JSON.stringify(titles))
    assert.ok(titles.includes('toString'), 'the folder named toString lost its name: ' + JSON.stringify(titles))
  })

  await part('C5', 'an imported canvas keeps no image whose file is named like a built-in property', async () => {
    const out1 = path.join(fx, 'export1.json')
    assert.equal(await t.dispatch('data.export', { path: out1 }), out1)
    const data = JSON.parse(fs.readFileSync(out1, 'utf8'))
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    data.documents = data.documents ?? { documents: [] }
    data.documents.documents = [
      ...(data.documents.documents ?? []),
      {
        id: 'small7canvas',
        kind: 'canvas',
        title: 'small7',
        updatedAt: Date.now(),
        elements: [
          { id: 'r1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 },
          { id: 'i1', type: 'image', fileId: 'constructor', x: 0, y: 0, width: 10, height: 10 },
          { id: 'i2', type: 'image', fileId: 'toString', x: 0, y: 0, width: 10, height: 10 },
          { id: 'i3', type: 'image', fileId: 'own7', x: 0, y: 0, width: 10, height: 10 }
        ],
        files: { own7: { id: 'own7', mimeType: 'image/png', dataURL: png, created: 1 } }
      }
    ]
    const in1 = path.join(fx, 'import1.json')
    fs.writeFileSync(in1, JSON.stringify(data))
    const r = await t.dispatch('data.import', { path: in1 })
    assert.ok(!r?.error, JSON.stringify(r))
    const out2 = path.join(fx, 'export2.json')
    assert.equal(await t.dispatch('data.export', { path: out2 }), out2)
    const doc = JSON.parse(fs.readFileSync(out2, 'utf8')).documents?.documents?.find((d) => d.id === 'small7canvas')
    assert.ok(doc, 'the canvas was not imported')
    const ids = doc.elements.map((e) => e.id)
    console.log('C5', JSON.stringify(ids))
    assert.deepEqual(ids, ['r1', 'i3'], 'images without a file of their own were kept')
  })

  await part('M6', 'a tab closed while it goes to picture-in-picture keeps no mark', async () => {
    const id = await open(A('/video7'), 'video7')
    await t.waitFor((s) => s.windows[0].media?.itemId === id && s.windows[0].media.playing === true, 'the tab playing')
    // swyr asks for picture-in-picture (the page answers after 1.5 s); swyr is busy as that answer arrives and closes
    // the tab right after, before it reads the answer: the answer comes for a tab that is gone
    const asked = t.dispatch('media.pip', { itemId: id }).catch((e) => String(e))
    await sleep(900)
    await ev((_e, i) => {
      const t0 = Date.now()
      while (Date.now() - t0 < 1500) {
        // busy: the page's answer waits in the queue
      }
      return globalThis.__swyr.dispatch('tab.close', { id: i, force: true })
    }, id)
    const r = await asked
    await sleep(300)
    const marks = await ev(() => globalThis.__swyrPipMarks?.() ?? 'no hook')
    console.log('M6', JSON.stringify({ r, marks }))
    assert.notEqual(marks, 'no hook', 'no test hook')
    assert.ok(!marks.includes(id), 'the closed tab keeps its picture-in-picture mark: ' + JSON.stringify({ r, marks }))
  })

  // last before the quit: its first download stays stopped, its save panel unanswered, until the quit (D2q)
  await part('D2', 'a download cut off before its save panel is answered, which could be resumed, leaves its hidden part only while listed', async () => {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await open(A('/d2page'), 'd2page')
    const wc = await wcIdOf(A('/d2page'))
    await panels(true)
    try {
      const stopped = async (u) => {
        const n0 = (await t.state()).downloads.length
        const before = hidden()
        await ev(({ webContents }, [id, x]) => void webContents.fromId(id).downloadURL(x), [wc, u])
        // its panel is up or waiting, unanswered, while the connection is cut (each time it is tried again)
        const s = await t.waitFor((s) => s.downloads.length > n0 && s.downloads[0].state === 'interrupted', 'the stopped download', 30000)
        const mine = hidden().filter((f) => !before.includes(f))
        console.log('D2', JSON.stringify({ entry: s.downloads[0], mine }))
        assert.equal(mine.length, 1, 'its hidden part while it can be resumed: ' + JSON.stringify(fs.readdirSync(downloads)))
        return mine[0]
      }
      // the first stays listed until the quit (D2q); the second leaves the list
      d2Hidden = await stopped(A('/cut/one'))
      await sleep(50)
      const from = Date.now()
      const second = await stopped(A('/cut/two'))
      assert.equal(await t.dispatch('downloads.clear', { from }), 1, 'the second download left the list')
      await until(() => hidden(), (l) => !l.includes(second), 'the hidden part of the download no longer listed gone', 5000)
      assert.ok(hidden().includes(d2Hidden), 'the part of the download still listed went too')
    } finally {
      await t.dispatch('settings.set', { askDownloadLocation: false })
    }
  })
} finally {
  await t.close()
  server.closeAllConnections?.()
  server.close()
}
await part('D2q', 'the stopped download waiting for its save panel leaves no hidden file once swyr quit', async () => {
  assert.ok(d2Hidden, 'D2 left no hidden part to check while swyr ran')
  assert.deepEqual(hidden(), [], 'hidden files left in the downloads folder after the quit')
})
if (failed.length) {
  console.log(`small7: ${failed.length} failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('small7: passed')
process.exit(0)
