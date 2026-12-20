// A note's conflict question, a canvas mail link, and page commands that run past their limit (BUGS.md rows 840 to
// 846). Hidden launch with a temporary profile, local pages only.
//   840  Use Other Version: a save still waiting never writes the text let go over the other version
//   841  the copy made when the page goes with the question open: if the page stays, the question is gone and the
//        page edits the note's own version
//   842  the copy cannot be made: the text stays with the question, and the page says the copy failed
//   843  one click on a canvas opens one mail link
//   844  Reader whose script finishes after the command answered changes nothing in the page
//   845  Save Page As past its limit leaves no file, not even once the save would have ended, and says so once
//   846  thirty waits at once on one tab share one set of listeners, gone when the last wait ends, with no warning
// N15_ONLY=840[,843] runs only those items; every part runs even when an earlier one failed, and the run fails at the end.
process.env.SWYR_TEST_SAVE_LIMIT_MS = '3000'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('notes15', 10)
const only = (process.env.N15_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('notes15:', name)
  try {
    await fn()
    console.log('notes15: PASS', name)
  } catch (err) {
    console.log('notes15: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const heldImages = new Set()
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
// a custom element whose constructor holds the page's thread for 9.5 s once armed: Reader's script clones the body
// (the page has no article) and so runs past its limit before it would change the page
const SLOW_READER = `<!doctype html><title>Slow</title><body><x-slow></x-slow><script>
customElements.define('x-slow', class extends HTMLElement { constructor() { super(); if (window.__armed) { window.__armed = false; const end = Date.now() + 9500; while (Date.now() < end) {} } } })
window.__armed = true
</script></body>`
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/never.png')) {
    // an image whose answer never ends until the test lets it
    heldImages.add(res)
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
    return res.write(PIXEL.subarray(0, 8))
  }
  if (req.url.startsWith('/pixel.png')) {
    res.writeHead(200, { 'content-type': 'image/png' })
    return res.end(PIXEL)
  }
  if (req.url === '/hang') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.write('<!doctype html><title>Hang</title><p>waiting')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/slow-reader')) return res.end(SLOW_READER)
  if (req.url.startsWith('/slow-save')) return res.end('<!doctype html><title>Slow save</title><p>slow save page</p><img src="/never.png?a">')
  if (req.url.startsWith('/good-save')) return res.end('<!doctype html><title>Good save</title><p>good save page</p><img src="/pixel.png">')
  res.end(`<!doctype html><title>Page</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const work = tmpDir('swyr-notes15-work-')

/** in a page: click the button whose text is exactly t */
const clickText = (t) => `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(t)}); if (!b) return false; b.click(); return true })()`

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const find = (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix)
const js = (id, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i)?.executeJavaScript(c, true) ?? null, [id, code])
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}
const waitContents = (prefix) => until(() => find(prefix), Boolean, 'a page at ' + prefix, 15000)
const typeIn = (wc, text) => ev(({ webContents }, [i, s]) => { for (const c of s) webContents.fromId(i).sendInputEvent({ type: 'char', keyCode: c }) }, [wc, text])
const clickIn = (wc, x, y) =>
  ev(({ webContents }, [i, px, py]) => {
    const w = webContents.fromId(i)
    w.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 })
    w.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 })
  }, [wc, x, y])
const activeUrl = (s) => s.items.find((i) => i.id === s.windows[0].activeItemId)?.url || ''
const openTab = async (url) => {
  const id = await t.dispatch('tab.new', { url, background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url), url)
  return id
}
async function timed(command, payload) {
  const t0 = Date.now()
  let v
  let error = null
  try {
    v = await t.dispatch(command, payload)
  } catch (err) {
    error = String(err?.message ?? err)
  }
  return { v, error, ms: Date.now() - t0 }
}

/** a note page with the conflict question up: the text typed here, the other version set from outside */
async function noteInConflict(mine, theirs) {
  const itemId = await t.dispatch('note.new', {})
  const url = (await t.state()).items.find((i) => i.id === itemId).url
  const docId = url.split('/').pop()
  const wc = await waitContents(url)
  await until(() => js(wc, '!!document.querySelector(".ProseMirror")'), Boolean, 'the note page')
  await sleep(400)
  await js(wc, 'document.querySelector(".ProseMirror").focus(); 1')
  await typeIn(wc, mine)
  await t.dispatch('note.setContent', { docId, markdown: theirs })
  await until(() => js(wc, '!!document.querySelector("[data-note-conflict]")'), Boolean, 'the conflict', 6000)
  const page = {
    itemId,
    docId,
    wc,
    text: () => js(wc, 'document.querySelector(".ProseMirror").textContent'),
    status: () => js(wc, 'document.querySelector("[data-note-status]")?.textContent ?? ""'),
    conflictShown: () => js(wc, '!!document.querySelector("[data-note-conflict]")'),
    stored: async () => (await t.dispatch('note.get', { docId }))?.markdown,
    // the page is asked to save before it goes (a window closing, a quit) and then stays
    askFlush: () => js(wc, `window.dispatchEvent(new CustomEvent('doc-updated', { detail: { docId: ${JSON.stringify(docId)}, kind: 'note', flush: true } })); 1`)
  }
  return page
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  await part('840 Use Other Version cancels the save still waiting', async () => {
    const n = await noteInConflict('mine a', 'other a')
    // typed while the question is up (a save is scheduled), then Use Other Version before it goes out
    await js(n.wc, 'document.querySelector(".ProseMirror").focus(); 1')
    await typeIn(n.wc, ' more')
    assert.equal(await js(n.wc, clickText('Use Other Version')), true, 'no Use Other Version button')
    await sleep(1500)
    assert.equal(await n.stored(), 'other a', 'the text let go was written over the other version')
    assert.equal(await n.text(), 'other a')
    assert.equal(await n.conflictShown(), false)
    await t.dispatch('tab.close', { id: n.itemId })
  })

  await part('841 after the copy is made the question is gone and the page edits the note', async () => {
    const n = await noteInConflict('mine b', 'other b')
    const before = new Set((await t.state()).items.map((i) => i.id))
    await n.askFlush()
    const s = await t.waitFor((st) => st.items.some((i) => !before.has(i.id) && /your copy/.test(i.title)), 'the copy note', 8000)
    const copy = s.items.find((i) => !before.has(i.id) && /your copy/.test(i.title))
    assert.match((await t.dispatch('note.get', { docId: copy.url.split('/').pop() }))?.markdown ?? '', /mine b/, 'the copy holds the typed text')
    await until(n.conflictShown, (v) => v === false, 'the question gone after the copy', 4000)
    assert.equal(await n.text(), 'other b', 'the page shows the note as it is now')
    assert.equal(await n.stored(), 'other b')
    // a plain editor again: typing saves to the note
    await js(n.wc, 'document.querySelector(".ProseMirror").focus(); 1')
    await typeIn(n.wc, ' typed')
    await until(n.stored, (v) => /other b typed/.test(v ?? ''), 'the edit saved to the note', 5000)
    await until(n.status, (v) => v === 'Saved', 'Saved')
    assert.equal(await n.conflictShown(), false)
    await t.dispatch('tab.close', { id: n.itemId })
    await t.dispatch('tab.close', { id: copy.id })
  })

  await part('842 a copy that cannot be made keeps the text and the question, and says so', async () => {
    const n = await noteInConflict('mine c', 'other c')
    // the page's request for the copy fails: main's answer to note.new from a page is an error for now
    const patched = await ev(({ ipcMain }) => {
      const handlers = ipcMain._invokeHandlers
      const real = handlers?.get('swyr:invoke')
      if (!real) return false
      globalThis.__n15RealInvoke = real
      // (a stored handler answers through the event, not by its return value)
      handlers.set('swyr:invoke', (e, command, ...rest) => (command === 'note.new' ? e._throw(new Error('refused')) : real(e, command, ...rest)))
      return true
    })
    assert.equal(patched, true, 'the test could not stand in for the copy request')
    const before = new Set((await t.state()).items.map((i) => i.id))
    try {
      await n.askFlush()
      await sleep(1500)
    } finally {
      await ev(({ ipcMain }) => ipcMain._invokeHandlers.set('swyr:invoke', globalThis.__n15RealInvoke))
    }
    assert.ok(!(await t.state()).items.some((i) => !before.has(i.id) && /your copy/.test(i.title)), 'a copy was made')
    assert.equal(await n.text(), 'mine c', 'the typed text left the editor')
    assert.equal(await n.conflictShown(), true, 'the question went away')
    assert.equal(await js(n.wc, '!!document.querySelector("[data-note-copy-failed]")'), true, 'no word that the copy failed')
    assert.equal(await n.stored(), 'other c')
    // the question still works
    assert.equal(await js(n.wc, clickText('Keep Mine')), true)
    await until(n.stored, (v) => v === 'mine c', 'Keep Mine saved the text', 5000)
    assert.equal(await js(n.wc, '!!document.querySelector("[data-note-copy-failed]")'), false)
    await t.dispatch('tab.close', { id: n.itemId })
  })

  await part('843 one click on a canvas opens one mail link', async () => {
    const itemId = await t.dispatch('canvas.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector(".excalidraw")'), Boolean, 'the board')
    await sleep(1500)
    const links0 = (await ev(() => globalThis.__swyr.appLinks())).length
    const ask = (u) => js(wc, `window.swyr.invoke('link.openExternal', { url: ${JSON.stringify(u)} }).catch((e) => 'error: ' + e.message)`)
    await clickIn(wc, 400, 300)
    await sleep(100)
    assert.equal(await ask('mailto:one@example.com'), true, 'the first mail link was refused')
    assert.notEqual(await ask('mailto:two@example.com'), true, 'a second mail link went out on the same click')
    assert.notEqual(await ask('mailto:three@example.com'), true, 'a third mail link went out on the same click')
    await clickIn(wc, 420, 320)
    await sleep(100)
    assert.equal(await ask('mailto:four@example.com'), true, 'a new click opens a new mail link')
    assert.deepEqual((await ev(() => globalThis.__swyr.appLinks())).slice(links0), ['mailto:one@example.com', 'mailto:four@example.com'])
    await sleep(2100)
    assert.notEqual(await ask('mailto:five@example.com'), true, 'an old click still opened a mail link')
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('844 Reader whose script finishes after the answer changes nothing', async () => {
    const id = await openTab(A('/slow-reader'))
    await t.waitIdle()
    await sleep(500)
    const r = await timed('page.readerMode')
    assert.equal(r.error, null, 'answered: ' + r.error)
    assert.equal(r.v, false, 'Reader turned on')
    // the page's thread is free again once the held constructor returns
    await until(() => ev(() => globalThis.__swyr.evalInActiveTab('1')), (v) => v === 1, 'the page answers again', 15000)
    await sleep(500)
    assert.equal(await ev(() => globalThis.__swyr.evalInActiveTab(`Boolean(document.getElementById('swyr-reader'))`)), false, 'the page was turned into Reader after the command answered')
    assert.equal(await ev(() => globalThis.__swyr.evalInActiveTab(`document.title`)), 'Slow')
    const s = await t.state()
    assert.notEqual(s.windows[0].tabs?.[id]?.reader, true)
    await t.dispatch('tab.close', { id })
  })

  await part('845 Save Page As past its limit leaves no file and says so once', async () => {
    // a save that ends in time still writes the page and its resource folder in place, with nothing else left
    await openTab(A('/good-save'))
    await t.waitIdle()
    const good = path.join(work, 'good.html')
    const ok = await timed('page.saveAs', { path: good })
    assert.equal(ok.v, good, 'the good save: ' + JSON.stringify(ok))
    assert.match(fs.readFileSync(good, 'utf8'), /good save page/)
    assert.ok(fs.existsSync(path.join(work, 'good_files')), 'no resource folder: ' + fs.readdirSync(work).join(', '))
    assert.match(fs.readFileSync(good, 'utf8'), /good_files\//, 'the page does not point at its resource folder')
    assert.deepEqual(fs.readdirSync(work).sort(), ['good.html', 'good_files'], 'something else was left in the folder')
    // a save held by a resource that never arrives
    await openTab(A('/slow-save'))
    await sleep(1200)
    const target = path.join(work, 'slow.html')
    const r = await timed('page.saveAs', { path: target })
    assert.equal(r.error, null, 'answered: ' + r.error)
    assert.equal(r.v, false, 'a late save claimed the page saved')
    assert.ok(r.ms < 8000, `answered in ${r.ms} ms`)
    // the held resource arrives now: the save that was given up writes nothing
    for (const res of heldImages) res.end(PIXEL.subarray(8))
    heldImages.clear()
    await sleep(4000)
    const left = fs.readdirSync(work).filter((n) => !n.startsWith('good'))
    assert.deepEqual(left, [], 'the given-up save left files: ' + left.join(', '))
    const log = (await ev(() => globalThis.__swyr.savePageLog())).filter((x) => x.target === target)
    const told = log.filter((x) => x.told)
    assert.equal(told.length, 1, 'told ' + JSON.stringify(log))
    assert.equal(told[0].result, 'late')
    assert.match(told[0].told, /did not finish/)
    assert.ok(!log.some((x) => x.folderLeft), 'the save folder was left: ' + JSON.stringify(log))
  })

  await part('846 thirty waits on one tab share one set of listeners', async () => {
    await ev(() => {
      globalThis.__n15warnings = []
      process.on('warning', (w) => globalThis.__n15warnings.push(`${w.name}: ${w.message}`))
    })
    await openTab(A('/hang'))
    await sleep(800)
    const counts = () => ev(() => globalThis.__swyr.pageWaits?.() ?? null)
    const raw = () =>
      ev(({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
        return wc ? { didNavigate: wc.listenerCount('did-navigate'), processGone: wc.listenerCount('render-process-gone'), destroyed: wc.listenerCount('destroyed') } : null
      }, A('/hang'))
    const base = await raw()
    const waits = Array.from({ length: 30 }, () => timed('page.jumpToSelection'))
    await sleep(800)
    const during = await raw()
    const hook = await counts()
    assert.equal(during.didNavigate, base.didNavigate + 1, `did-navigate listeners during 30 waits: ${base.didNavigate} -> ${during.didNavigate}`)
    assert.equal(during.processGone, base.processGone + 1, `render-process-gone listeners: ${base.processGone} -> ${during.processGone}`)
    assert.equal(during.destroyed, base.destroyed + 1, `destroyed listeners: ${base.destroyed} -> ${during.destroyed}`)
    assert.equal(hook?.waits, 30, 'the test hook counts the waits: ' + JSON.stringify(hook))
    assert.equal(hook?.didNavigate, during.didNavigate)
    const answers = await Promise.all(waits)
    for (const a of answers) assert.equal(a.error, null, 'a wait did not answer: ' + a.error)
    await sleep(300)
    const after = await raw()
    assert.deepEqual(after, base, 'listeners left after the waits ended')
    assert.equal((await counts())?.waits, 0)
    const warnings = (await ev(() => globalThis.__n15warnings)).filter((w) => /MaxListeners/.test(w))
    assert.deepEqual(warnings, [], 'listener count warning')
  })
} finally {
  for (const res of heldImages) res.destroy()
  await t.close()
  fs.rmSync(work, { recursive: true, force: true })
}

server.close()
if (failures.length) {
  console.log(`notes15: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('notes15: passed')
