// Save Page As with its panel and the files beside the chosen one (BUGS.md rows 2893 to 2895). Hidden launch with a
// temporary profile and folders, pages from a local server; no panel is shown: the test hook's stand-in is answered.
//   A1  the page goes to another one by itself while the panel is open: nothing is saved and a message says why, while
//       a frame in the page that does so does not matter
//   A2  the same when the person opens another page or reloads, and when the new page fails to load
//   B1  a folder with the name of the page's folder is there and the page is not: nothing in it changes, and the page's
//       files are in a folder with a free name that the page's links say
//   B2  the same when a file has that name, or the person agreed to replace the page and its older folder is there
//   B3  a file is at the path and nobody was asked about it, or it came or was written to while the page was saved: it
//       stays and nothing is saved
//   B4  the folder's name is taken while the page is saved, or the last move fails: nothing of the save is left
//   C1  the name the panel suggests is not hidden, splits no character, and it and the folder's name fit in 255 bytes
// SAVEPAGE_ONLY=A1[,B2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('savepage185', 10)
const only = (process.env.SAVEPAGE_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const held = []
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1)
  // an image that comes when release() is called
  if (name === 'held.png') return void held.push(() => (res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }), res.end(PIXEL)))
  if (name.endsWith('.png')) return void (res.writeHead(200, { 'content-type': 'image/png' }), res.end(PIXEL))
  if (name === 'favicon.ico') return void (res.writeHead(404), res.end())
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  const more = { framed: '<iframe src="/inner"></iframe>', slow: `<script>addEventListener('load', () => document.body.append(Object.assign(new Image(), { src: '/held.png' })))</script>` }
  res.end(`<!doctype html><title>${name}</title><p>text of ${name}</p><img src="/pic.png">${more[name] ?? ''}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const release = () => held.splice(0).forEach((send) => send())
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

const work = tmpDir('swyr-savepage185-')
const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (code) => ev((_e, c) => globalThis.__swyr.evalInActiveTab(c), code)
const title = () => js('document.readyState === "complete" ? document.title : ""')
const open = async (name) => {
  await t.dispatch('tab.new', { url: A('/' + name), background: false })
  await until(title, (x) => x === name, name)
}
/** Save Page As, not waited for: end() gives its answer and what the person was told */
const begin = (payload = {}) =>
  ev((_e, p) => {
    globalThis.__saved = null
    const n = globalThis.__swyr.savePageLog().length
    const done = (v) => (globalThis.__saved = { v, told: globalThis.__swyr.savePageLog().slice(n).map((x) => x.told).filter(Boolean) })
    void globalThis.__swyr.dispatch('page.saveAs', p).then(done, (err) => done(String(err)))
  }, payload)
const end = () => until(() => ev(() => globalThis.__saved), Boolean, 'the save to end', 20000)
const panel = async () => {
  await begin()
  return path.basename((await until(() => ev(() => globalThis.__swyr.savePanels().open), (x) => x.length === 1, 'the save panel', 3000))[0].suggested)
}
const answer = async (file) => {
  assert.equal(await ev((_e, x) => globalThis.__swyr.answerSavePanel(x), file), true)
  return end()
}
/** every file under a folder with what is in it */
const files = (dir) =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((x) => path.join(x.parentPath, x.name))
      .sort()
      .map((f) => [path.relative(dir, f), fs.lstatSync(f).isDirectory() ? 'folder' : fs.readFileSync(f, 'latin1')])
  )

async function part(name, fn) {
  const id = name.split(' ')[0]
  if (only.length && !only.includes(id)) return
  const dir = path.join(work, id)
  fs.mkdirSync(dir)
  try {
    await fn(dir)
    console.log('savepage185: PASS', name)
  } catch (err) {
    failed.push(id)
    console.log('savepage185: FAIL', name, '\n  ', String(err?.stack ?? err).split('\n').slice(0, 12).join('\n   '))
  } finally {
    // a panel left open by a failed part
    await ev(() => {
      while (globalThis.__swyr.answerSavePanel(null));
    })
  }
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await ev(() => globalThis.__swyr.savePanels(true))
  const CHANGED = { v: false, told: ['The page changed while the save panel was open, so it was not saved'] }

  await part('A1 a page that goes to another one while the panel is open is not saved', async (dir) => {
    await open('one')
    assert.equal(await panel(), 'one.html')
    await js(`location.href = '/framed'; 1`)
    await until(title, (x) => x === 'framed', 'the other page')
    assert.deepEqual(await answer(path.join(dir, 'one.html')), CHANGED)
    await until(async () => (await t.state()).windows[0].overlay?.message, (x) => x === CHANGED.told[0], 'the message')
    assert.deepEqual(files(dir), {})
    assert.equal(await panel(), 'framed.html')
    await js(`document.querySelector('iframe').src = '/inner2'; 1`)
    await until(() => js(`document.querySelector('iframe').contentDocument?.title ?? ''`), (x) => x === 'inner2', 'the frame')
    assert.deepEqual(await answer(path.join(dir, 'framed.html')), { v: path.join(dir, 'framed.html'), told: ['Page saved'] })
    assert.match(files(dir)['framed.html'], /text of framed/)
  })

  await part('A2 the same for a page the person opens or loads again, and for one that fails to load', async (dir) => {
    // a port of this machine that nothing listens on any more
    const gone = http.createServer()
    await new Promise((r) => gone.listen(0, '127.0.0.1', r))
    const { port } = gone.address()
    await new Promise((r) => gone.close(r))
    const url = () => ev(() => globalThis.__swyr.evalInActiveTab('location.href'))
    for (const [how, command, payload, there] of [
      ['another page', 'tab.navigate', { url: A('/two') }, async () => (await title()) === 'two'],
      ['a reload', 'tab.reload', {}, async () => (await js('window.kept ?? "gone"')) === 'gone' && (await title()) === 'one'],
      ['a failed load', 'tab.navigate', { url: `http://127.0.0.1:${port}/` }, async () => /error/.test(await url())]
    ]) {
      await open('one')
      await js('window.kept = "kept"; 1')
      await panel()
      await t.dispatch(command, payload)
      await until(there, Boolean, how)
      assert.deepEqual(await answer(path.join(dir, 'one.html')), CHANGED, how)
      assert.deepEqual(files(dir), {}, how)
    }
  })

  const picture = PIXEL.toString('latin1')
  /** the saved page: its own text, and each address of a picture or frame in it */
  const page = (html) => [/text of (\w+)/.exec(html)?.[1], ...[...html.matchAll(/src="([^"]*)"/g)].map((m) => m[1])]
  const saved = (file, folder) => ({ v: file, told: [folder ? `Page saved, with its files in the folder ${folder}` : 'Page saved'] })
  const refused = (name) => ({ v: false, told: [`The page was not saved: ${name} is already there, and it was not replaced`] })

  await part('B1 what is in a folder with the name of the page folder stays as it is', async (dir) => {
    const file = path.join(dir, 'Report.html')
    fs.mkdirSync(path.join(dir, 'Report_files'))
    fs.writeFileSync(path.join(dir, 'Report_files/pic.png'), 'mine')
    fs.writeFileSync(path.join(dir, 'Report_files/notes.txt'), 'mine')
    const before = files(dir)
    await open('framed')
    await panel()
    assert.deepEqual(await answer(file), saved(file, 'Report 2_files'))
    const { 'Report.html': html, 'Report 2_files/inner.html': frame, ...rest } = files(dir)
    assert.deepEqual(rest, { ...before, 'Report 2_files': 'folder', 'Report 2_files/pic.png': picture })
    assert.deepEqual(page(html), ['framed', './Report 2_files/pic.png', './Report 2_files/inner.html'])
    assert.deepEqual(page(frame), ['inner', './pic.png'])
  })

  await part('B2 the same for a file with that name, and for the older folder of a page the person agreed to replace', async (dir) => {
    const file = path.join(dir, 'Report.html')
    fs.writeFileSync(path.join(dir, 'Report_files'), 'mine')
    // (the page of that name would be taken for the owner of "Report 2_files")
    fs.writeFileSync(path.join(dir, 'Report 2.html'), 'mine')
    fs.writeFileSync(file, 'older')
    const { 'Report.html': _older, ...before } = files(dir)
    await open('one')
    await panel()
    assert.deepEqual(await answer(file), saved(file, 'Report 3_files'))
    const { 'Report.html': html, ...rest } = files(dir)
    assert.deepEqual(rest, { ...before, 'Report 3_files': 'folder', 'Report 3_files/pic.png': picture })
    assert.deepEqual(page(html), ['one', './Report 3_files/pic.png'])
    // a page saved again over itself
    const again = path.join(dir, 'Again.html')
    await panel()
    assert.deepEqual(await answer(again), saved(again))
    fs.writeFileSync(path.join(dir, 'Again_files/pic.png'), 'mine')
    await panel()
    assert.deepEqual(await answer(again), saved(again, 'Again 2_files'))
    const now = files(dir)
    assert.deepEqual([now['Again_files/pic.png'], now['Again 2_files/pic.png']], ['mine', picture])
    assert.deepEqual(page(now['Again.html']), ['one', './Again 2_files/pic.png'])
  })

  /** a save held by a picture of its page, with what happens meanwhile */
  const heldSave = async (file, meanwhile) => {
    await open('slow')
    // the page's own request for the picture; the save makes another one
    await until(() => held.length, (n) => n === 1, 'the picture of the page')
    release()
    await until(() => js('document.images[1].complete'), Boolean, 'the picture in the page')
    await panel()
    assert.equal(await ev((_e, x) => globalThis.__swyr.answerSavePanel(x), file), true)
    await until(() => held.length, (n) => n === 1, 'the held picture')
    await meanwhile()
    release()
    return end()
  }

  await part('B3 a file at the path that nobody agreed to replace stays', async (dir) => {
    const file = path.join(dir, 'Report.html')
    const mine = { 'Report.html': 'mine' }
    fs.writeFileSync(file, 'mine')
    await open('one')
    await begin({ path: file })
    assert.deepEqual(await end(), refused('Report.html'), 'a path that came with the command')
    assert.deepEqual(files(dir), mine)
    // the file agreed on was written to since
    assert.deepEqual(await heldSave(file, () => fs.writeFileSync(file, 'mine again')), refused('Report.html'), 'written to since')
    assert.deepEqual(files(dir), { 'Report.html': 'mine again' })
    const other = path.join(dir, 'Other.html')
    assert.deepEqual(await heldSave(other, () => fs.writeFileSync(other, 'mine')), refused('Other.html'), 'came while the page was saved')
    assert.deepEqual(files(dir), { 'Report.html': 'mine again', 'Other.html': 'mine' })
  })

  await part('B4 a save that cannot be put in place leaves nothing of itself', async (dir) => {
    const file = path.join(dir, 'Report.html')
    fs.writeFileSync(file, 'older')
    const taken = await heldSave(file, () => fs.mkdirSync(path.join(dir, 'Report_files')))
    assert.deepEqual(taken, refused('Report_files'), 'a folder came while the page was saved')
    assert.deepEqual(files(dir), { 'Report.html': 'older', Report_files: 'folder' })
    // the page itself cannot be moved, once its folder is in place
    await open('one')
    await ev((_e, to) => {
      const fs = process.getBuiltinModule('node:fs')
      const real = (globalThis.__realRename = fs.renameSync)
      fs.renameSync = (a, b) => {
        if (b === to) throw Object.assign(new Error('stand-in'), { code: 'EPERM' })
        return real(a, b)
      }
    }, file)
    try {
      await panel()
      assert.deepEqual(await answer(file), { v: false, told: ['The page could not be saved'] })
    } finally {
      await ev(() => void (process.getBuiltinModule('node:fs').renameSync = globalThis.__realRename))
    }
    assert.deepEqual(files(dir), { 'Report.html': 'older', Report_files: 'folder' })
  })

  await part('C1 the name the panel suggests for titles with a dot in front or with many bytes', async (dir) => {
    await open('one')
    const suggested = async (text) => {
      await js(`document.title = ${JSON.stringify(text)}; 1`)
      await until(async () => (await t.state()).items.some((i) => i.title === text), Boolean, 'the title in the tab')
      const name = await panel()
      await answer(null)
      return name
    }
    assert.equal(await suggested('.NET documentation'), 'NET documentation.html')
    assert.equal(await suggested('x'.repeat(119) + '\u{1F600}y'), 'x'.repeat(119) + '\u{1F600}.html')
    const long = await suggested('\u65e5'.repeat(100))
    assert.ok(Buffer.byteLength(long) <= 255, 'length ' + Buffer.byteLength(long))
    const file = path.join(dir, long)
    const folder = long.replace(/\.html$/, '_files')
    await panel()
    assert.deepEqual(await answer(file), saved(file))
    assert.ok(Buffer.byteLength(folder) <= 255, 'length ' + Buffer.byteLength(folder))
    assert.deepEqual(Object.keys(files(dir)).sort(), [long, folder, folder + '/pic.png'].sort())
  })
} finally {
  release()
  await t.close()
  server.close()
}
if (failed.length) {
  console.log('savepage185: failed', failed.join(', '))
  process.exit(1)
}
console.log('savepage185: all passed')
