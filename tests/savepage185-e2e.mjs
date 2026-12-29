// Save Page As with its panel and the files beside the chosen one (BUGS.md row 2893). Hidden launch with a
// temporary profile and folders, pages from a local server; no panel is shown: the test hook's stand-in is answered.
//   A1  the page goes to another one by itself while the panel is open: nothing is saved and a message says why, while
//       a frame in the page that does so does not matter
//   A2  the same when the person opens another page or reloads, and when the new page fails to load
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
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1)
  if (name.endsWith('.png')) return void (res.writeHead(200, { 'content-type': 'image/png' }), res.end(PIXEL))
  if (name === 'favicon.ico') return void (res.writeHead(404), res.end())
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  const more = { framed: '<iframe src="/inner"></iframe>' }
  res.end(`<!doctype html><title>${name}</title><p>text of ${name}</p><img src="/pic.png">${more[name] ?? ''}`)
})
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
    const url = () => ev(() => globalThis.__swyr.evalInActiveTab('location.href'))
    for (const [how, command, payload, there] of [
      ['another page', 'tab.navigate', { url: A('/two') }, async () => (await title()) === 'two'],
      ['a reload', 'tab.reload', {}, async () => (await js('window.kept ?? "gone"')) === 'gone' && (await title()) === 'one'],
      // (a port nothing listens on)
      ['a failed load', 'tab.navigate', { url: 'http://127.0.0.1:1/' }, async () => /error/.test(await url())]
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
} finally {
  await t.close()
  server.close()
}
if (failed.length) {
  console.log('savepage185: failed', failed.join(', '))
  process.exit(1)
}
console.log('savepage185: all passed')
