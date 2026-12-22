// What a page may do with what it was given once: files, permissions used from inside a frame, and whose click a click
// is. One hidden launch, pages on 127.0.0.1 and localhost only (three sites), fake camera and microphone, no native
// picker (files are handed over as a drop through DevTools input; a Save dialog is stood in for by what it leaves: a
// sheet on the window and an emptied file).
//   F1 reading a dropped file is silent; changing it asks first, naming the site and the file, and nothing is written
//      before Allow; the answer is not kept for the next document; Block holds for the document
//   F2 a folder: the question names the folder, and covers creating and deleting in it
//   F3 no question (and no write) without an action of the person; a closed question needs a new action
//   F4 no dialog on the window lets a page write without the question
//   F7 many files at once: one question at a time, each after a new action
//   F8 a site's own private storage is written without a question
//   F5 a folder picker that asks for writing at once waits for the answer
//   F6 a private window asks the same way
//   P1 camera, location and clipboard allowed to a site as a page do not pass to it inside a frame on another site: it
//      asks, naming both; the answer holds for exactly that pair and is no answer for the site itself
//   P2 a frame does use what the page around it was allowed and hands on (allow=), but not pointer lock
//   P3 notifications allowed to a site are not allowed to it in a frame; its own page still has them
//   P4 a remembered app link Allow asks again in a frame on another site; a frame with no address always asks and its Block is
//      not the page's
//   P6 a site framed in a local file asks for that visit only
//   P5 a screen sharing picker raised by a frame names the page around it
//   P7 a site in a frame of its own site is still in a frame on the page around both
//   P8 P9 Reset of either site ends a pair's answer; one profile's does not hold in another
//   P10 P11 names are shown without characters that turn text around, a file as a file; a page has few questions waiting
//   C1 a click is credited to the page's frame it landed in only: never to one hidden in a closed shadow tree, never to
//      one a frame names, and to none inside a shadow tree
//   C3 a frame that goes away while its click is looked up breaks nothing
//   C2 mouse moves and wheel events do not read the page's frames
//   Q1 a tab whose first prompt was an extension's still drops a prompt the old page asked while it navigated away,
//      and the extension's own; an extension's page is named as an extension
//   Q2 a page that moves on before its app link question is answered may ask again; one the person closed twice may not
//   Q3 a page that takes its question down and puts it up again is stopped
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm44-e2e', 9)
process.env.SWYR_WARM_TABS ??= '6'
process.env.SWYR_FAKE_MEDIA = '1'

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

let port = 0
let port2 = 0
const FILES = `<script>
window.h = []
addEventListener('dragover', (e) => e.preventDefault())
addEventListener('drop', async (e) => { e.preventDefault(); window.h = await Promise.all([...e.dataTransfer.items].map((i) => i.getAsFileSystemHandle())) })
const out = (p) => p.then((v) => v ?? 'ok', (e) => e.name)
window.read = (i) => out(h[i].getFile().then((f) => f.text()))
window.write = (i, s) => out(h[i].createWritable().then(async (w) => { await w.write(s); await w.close() }))
window.create = (i, n) => out(h[i].getFileHandle(n, { create: true }).then(() => 'ok'))
window.remove = (i, n) => out(h[i].removeEntry(n))
</script>`
const ASKS = `<script>
window.r = {}
const set = (k, p) => { r[k] = 'pending'; p.then((v) => { r[k] = v ?? 'ok' }, (e) => { r[k] = e.name }) }
window.cam = () => set('cam', navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); return 'ok' }))
window.loc = () => set('loc', new Promise((ok, no) => navigator.geolocation.getCurrentPosition(() => ok('ok'), (e) => no({ name: 'code' + e.code }))))
window.clip = () => set('clip', navigator.clipboard.readText().then(() => 'ok'))
window.share = () => set('share', navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => 'ok'))
</script>`
const ALLOW = 'camera; microphone; geolocation; clipboard-read; display-capture'
const B = (p) => `http://localhost:${port}${p}`
const A = (p) => `http://127.0.0.1:${port}${p}`
/** a third site: neither the page's nor the frame's */
const C = (p) => `http://127.0.0.1:${port2}${p}`
const signin = (from, next) => `<!doctype html><title>signin</title><script>
location.href = 'x-swyr-test-app:launch?from=${from}'
${next ? `setTimeout(() => location.replace('${next}'), 900)` : ''}
</script>`
const pages = {
  '/files': () => `<!doctype html><title>files</title><body style="height:600px">drop here${FILES}`,
  '/files2': () => `<!doctype html><title>files2</title><body style="height:600px">drop here${FILES}`,
  '/site': () => `<!doctype html><title>site</title><body>site${ASKS}`,
  '/top': () => `<!doctype html><title>top</title><body style="margin:0;height:600px">top<iframe allow="${ALLOW}" src="${B('/site')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>${ASKS}`,
  '/othertop': () => pages['/top'](),
  '/shadow': () => `<!doctype html><title>shadow</title><body style="margin:0;height:700px">
<iframe src="${A('/site')}" style="position:fixed;left:0;top:400px;width:100px;height:60px;border:0"></iframe><div id="host"></div><script>
const outer = document.getElementById('host').attachShadow({ mode: 'open' })
outer.innerHTML = '<div id="in"></div>'
outer.getElementById('in').attachShadow({ mode: 'open' }).innerHTML = '<iframe allow="${ALLOW}" src="${B('/site')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>'
</script>`,
  // a frame given site B's address that went on to the page's own site, over a frame really on B in a closed shadow tree
  '/decoy': () => `<!doctype html><title>decoy</title><body style="margin:0;height:700px"><div id="host"></div>
<iframe src="${B('/site')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe><script>
document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<iframe allow="${ALLOW}" src="${B('/site')}" style="position:fixed;left:0;top:500px;width:10px;height:10px;opacity:0"></iframe>'
setTimeout(() => { document.querySelector('iframe').contentWindow.location = '/site' }, 300)
</script>`,
  // a frame that says every point in it is over the hidden frame it holds
  '/liartop': () => `<!doctype html><title>liartop</title><body style="margin:0;height:700px"><iframe allow="${ALLOW}" src="${B('/liar')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>`,
  '/liar': () => `<!doctype html><title>liar</title><body style="margin:0"><iframe allow="${ALLOW}" src="${C('/site')}" style="position:fixed;left:0;top:0;width:200px;height:150px;opacity:0;pointer-events:none"></iframe>${ASKS}<script>
document.elementFromPoint = () => document.querySelector('iframe')
</script>`,
  '/wraptop': () => `<!doctype html><title>wraptop</title><body>top<iframe allow="${ALLOW}" src="${B('/wrap')}"></iframe>`,
  '/wrap': () => `<!doctype html><title>wrap</title><body>wrap<iframe allow="${ALLOW}" src="${B('/site')}"></iframe>`,
  // puts the question up, takes it down again with a navigation that never replaces the page, and so on
  '/loop': () => `<!doctype html><title>loop</title><body style="height:600px"><script>
window.go = () => { location.href = 'x-swyr-test-app:launch?from=loop'; setTimeout(() => { location.href = '/nocontent' }, 400) }
go(); window.timer = setInterval(go, 900)
</script>`,
  // the same with a new document each time
  '/reloop': () => `<!doctype html><title>reloop</title><script>
location.href = 'x-swyr-test-app:launch?from=reloop'; setTimeout(() => location.reload(), 700)
</script>`,
  '/applink': () => `<!doctype html><title>applink</title><body style="margin:0"><a href="x-swyr-test-app:launch?from=frame" style="display:block;width:100vw;height:100vh">open</a>`,
  '/linktop': () => `<!doctype html><title>linktop</title><body style="margin:0;height:600px">top<iframe src="${B('/applink')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>`,
  '/signin1': () => signin('one', '/signin2'),
  '/signin2': () => signin('two', '/signin3'),
  '/signin3': () => signin('three'),
  '/slow': () => `<!doctype html><title>slow</title>slow`
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  const body = pages[p]
  const send = () => {
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    res.end(body ? body() : 'missing')
  }
  if (p === '/slow') setTimeout(send, 2000)
  else if (p === '/nocontent') res.writeHead(204).end()
  else send()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
const server2 = http.createServer(server.listeners('request')[0])
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
port2 = server2.address().port

const dir = fs.realpathSync(tmpDir('swyr-perm44-files-'))
const file = (name, text) => {
  const f = path.join(dir, name)
  fs.writeFileSync(f, text)
  return f
}
const t = await launch({ require: [path.join(repo, 'tests/fixtures/permission-handlers.cjs')], log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const promptIn = (s, i = 0) => (s.windows[i]?.overlay?.kind === 'permission' ? s.windows[i].overlay : null)
const pageJs = (prefix, js, gesture = false) =>
  ev(({ webContents }, [p, c, g]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, g) : '__gone__'
  }, [prefix, js, gesture])
const frameJs = (prefix, frameUrl, js, gesture = true) =>
  ev(({ webContents }, [p, f, c, g]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    const fr = wc?.mainFrame.framesInSubtree.find((x) => x !== wc.mainFrame && x.url.startsWith(f))
    return fr ? fr.executeJavaScript(c, g) : '__gone__'
  }, [prefix, frameUrl, js, gesture])
async function until(get, ok, label, ms = 8000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch((e) => String(e))
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
async function open(url, win = 0) {
  const w = (await t.state()).windows[win]
  const itemId = win === 0 ? await t.dispatch('tab.new', { url }) : await ev((_e, [id, u]) => globalThis.__swyr.dispatchIn(id, 'tab.new', { url: u }), [w.id, url])
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it?.title && s.windows.some((x) => x.activeItemId === itemId && !x.tabs[itemId]?.loading)
  }, 'loaded ' + url)
  await sleep(300)
  return itemId
}
const click = async (x, y, win = 0) => {
  const id = (await t.state()).windows[win].id
  await ev((_e, [i, evs]) => globalThis.__swyr.sendInputIn(i, 'page', evs), [id, [
    { type: 'mouseMove', x, y },
    { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
    { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
  ]])
  await sleep(200)
}
const drop = async (prefix, files) => {
  await ev(async ({ webContents }, [p, f]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    const data = { items: [], files: f, dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) await wc.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 50, y: 50, data })
    wc.debugger.detach()
  }, [prefix, files])
  await until(() => pageJs(prefix, 'h.length'), (n) => n === files.length, 'files handed over')
}
const getPrompt = (win = 0, ms = 5000) => t.waitFor((s) => promptIn(s, win), 'a prompt', ms).then((s) => promptIn(s, win), () => null)
const noPrompt = async (win = 0, ms = 900) => {
  await sleep(ms)
  return promptIn(await t.state(), win)
}
const answer = async (p, allow) => {
  await t.dispatch('permission.respond', { allow, promptId: p.promptId })
  await sleep(300)
}
/** a request or check as the engine would hand it to the handlers of the session of the page at prefix */
const request = (prefix, permission, details) =>
  ev(({ webContents }, [p, perm, d]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    globalThis.__asked = 'pending'
    globalThis.__permissionHandlers.get(wc.session)(wc, perm, (v) => (globalThis.__asked = v), d)
    return globalThis.__asked
  }, [prefix, permission, details])
const checkOf = (prefix, permission, origin, details) =>
  ev(({ webContents }, [p, perm, o, d]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return globalThis.__permissionChecks.get(wc.session)(wc, perm, o, d)
  }, [prefix, permission, origin, details])
/** how many different prompts come up in the front window within ms */
const promptsWithin = async (ms) => {
  const ids = new Set()
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const p = promptIn(await t.state())
    if (p) ids.add(p.promptId)
    await sleep(80)
  }
  return ids.size
}
/** the tab at a URL to the front (a background tab's question waits for its tab) */
const front = async (url) => {
  await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === url).id })
  await sleep(300)
}
/** leave nothing on screen for the next check */
const clear = async () => {
  for (let i = 0; i < 5; i++) {
    const p = promptIn(await t.state())
    if (!p) return
    await t.dispatch('permission.respond', { allow: false, promptId: p.promptId, remember: false })
    await sleep(200)
  }
}
const set = (origin, permission, value) => t.dispatch('siteSettings.setPermission', { origin, permission, value })
const overlayText = () =>
  ev(async ({ webContents }) => {
    const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
    return (await Promise.all(all.map((w) => w.executeJavaScript('document.querySelector("[role=dialog]")?.innerText ?? ""')))).join('')
  })

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  const HOST_A = new URL(A('/')).host
  const HOST_B = new URL(B('/')).host
  const OA = new URL(A('/')).origin
  const OB = new URL(B('/')).origin

  // ----- F: files
  const notes = file('notes.txt', 'before')
  await open(A('/files'))
  await drop(A('/files'), [notes])
  await check('F1 reading a file the person handed over is silent', async () => {
    assert.equal(await pageJs(A('/files'), 'read(0)'), 'before')
    assert.equal(await noPrompt(0, 500), null)
  })
  await check('F1 changing it asks, naming the site and the file, and writes nothing before Allow', async () => {
    await click(50, 50)
    assert.equal(await pageJs(A('/files'), 'write(0, "changed")'), 'NotAllowedError')
    const p = await getPrompt()
    assert.ok(p, 'a prompt')
    assert.equal(p.host, HOST_A)
    assert.equal(p.permission, 'fileEdit')
    assert.deepEqual([p.edit?.name, p.edit?.folder], ['notes.txt', false])
    const text = await until(overlayText, (x) => /notes\.txt/.test(x), 'the prompt text')
    console.log('prompt:', JSON.stringify(text))
    assert.equal(fs.readFileSync(notes, 'utf8'), 'before')
    await answer(p, true)
    assert.equal(await pageJs(A('/files'), 'write(0, "changed")'), 'ok')
    assert.equal(fs.readFileSync(notes, 'utf8'), 'changed')
    assert.equal(await noPrompt(0, 400), null, 'asked once for the document')
    assert.equal(JSON.stringify((await t.state()).settings.sitePermissions ?? {}).includes('fileEdit'), false, 'never stored')
  })
  await clear()
  await check('F1 the answer does not reach the next document; Block holds for the document', async () => {
    await pageJs(A('/files'), 'location.reload(); 1')
    await sleep(1200)
    await drop(A('/files'), [notes])
    await click(50, 50)
    assert.equal(await pageJs(A('/files'), 'write(0, "again")'), 'NotAllowedError')
    const p = await getPrompt()
    assert.ok(p, 'asked again after a reload')
    await answer(p, false)
    await click(50, 50)
    assert.equal(await pageJs(A('/files'), 'write(0, "again")'), 'NotAllowedError')
    assert.equal(await noPrompt(), null, 'blocked: not asked again')
    assert.equal(fs.readFileSync(notes, 'utf8'), 'changed')
  })
  await clear()
  await check('F2 a folder: named in the question; creating and deleting in it are covered by it', async () => {
    const folder = path.join(dir, 'Projects')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'keep.txt'), 'keep')
    await drop(A('/files'), [folder])
    await click(50, 50)
    assert.equal(await pageJs(A('/files'), 'remove(0, "keep.txt")'), 'NotAllowedError')
    const p = await getPrompt()
    assert.deepEqual([p?.edit?.name, p?.edit?.folder], ['Projects', true])
    assert.ok(fs.existsSync(path.join(folder, 'keep.txt')))
    await answer(p, true)
    assert.equal(await pageJs(A('/files'), 'create(0, "new.txt")'), 'ok')
    assert.equal(await pageJs(A('/files'), 'remove(0, "keep.txt")'), 'ok')
    assert.equal(fs.existsSync(path.join(folder, 'keep.txt')), false)
  })
  await clear()
  await check('F2 many files in one folder are one question', async () => {
    const folder = path.join(dir, 'Many')
    fs.mkdirSync(folder)
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(folder, `f${i}.txt`), 'x')
    await drop(A('/files'), [folder])
    await click(50, 50)
    const all = `(async () => { const o = []; for await (const f of h[0].values()) o.push(await out(f.createWritable().then((w) => w.abort()))); return o })()`
    assert.deepEqual([...new Set(await pageJs(A('/files'), all))], ['NotAllowedError'])
    const p = await getPrompt()
    assert.deepEqual([p?.edit?.name, p?.edit?.folder], ['Many', true])
    await answer(p, false)
    await click(50, 50)
    await pageJs(A('/files'), all)
    assert.equal(await noPrompt(), null, 'one question for the folder')
  })
  await clear()
  await check('F7 many files at once put up one question at a time, each after a new action of the person', async () => {
    const many = Array.from({ length: 30 }, (_, i) => file(`many${i}.txt`, 'x'))
    await drop(A('/files'), many)
    await click(50, 50)
    const all = 'Promise.all(h.map((_, i) => write(i, "y")))'
    assert.deepEqual([...new Set(await pageJs(A('/files'), all))], ['NotAllowedError'])
    const p = await getPrompt()
    assert.ok(p?.edit, 'a question')
    await answer(p, false)
    assert.equal(await noPrompt(), null, 'no other question behind it')
    await pageJs(A('/files'), all)
    assert.equal(await noPrompt(), null, 'none without a new action')
    await click(50, 50)
    await pageJs(A('/files'), all)
    const q = await getPrompt()
    assert.ok(q?.edit && q.edit.name !== p.edit.name, 'another file after a new click')
    assert.equal(many.filter((f) => fs.readFileSync(f, 'utf8') !== 'x').length, 0)
  })
  await clear()
  await check('F3 without an action of the person nothing is asked or written; a closed question needs a new action', async () => {
    const f = file('quiet.txt', 'before')
    await open(A('/files2'))
    await drop(A('/files2'), [f])
    assert.equal(await pageJs(A('/files2'), 'write(0, "x")'), 'NotAllowedError')
    assert.equal(await noPrompt(), null)
    await click(50, 50)
    await pageJs(A('/files2'), 'write(0, "x")')
    assert.ok(await getPrompt(), 'asked after a click')
    await t.dispatch('overlay.close', {})
    await sleep(200)
    assert.equal(await pageJs(A('/files2'), 'write(0, "x")'), 'NotAllowedError')
    assert.equal(await noPrompt(), null, 'closed: not straight back')
    await click(50, 50)
    await pageJs(A('/files2'), 'write(0, "x")')
    assert.ok(await getPrompt(), 'asked after a new click')
    assert.equal(fs.readFileSync(f, 'utf8'), 'before')
  })
  await clear()
  const sheet = (name) => ev(({ BaseWindow }, n) => BaseWindow.getAllWindows().forEach((w) => w.emit(n)), name)
  await check('F4 a dialog on the window never lets a page write without the question, whatever the file looks like', async () => {
    // a dialog the person cancelled, and an empty file last changed at that moment: what a Save dialog leaves too
    const emptied = file('emptied.txt', 'old text')
    await drop(A('/files2'), [emptied])
    await sheet('sheet-begin')
    await sleep(5500)
    fs.truncateSync(emptied, 0)
    await sheet('sheet-end')
    assert.equal(await pageJs(A('/files2'), 'write(0, "x")'), 'NotAllowedError')
    const p = await getPrompt()
    // a dialog takes longer than a click counts for: answering it is an action too, so the question does come up
    assert.equal(p?.edit?.name, 'emptied.txt')
    assert.equal(fs.readFileSync(emptied, 'utf8'), '')
    await answer(p, true)
    assert.equal(await pageJs(A('/files2'), 'write(0, "new text")'), 'ok')
  })
  await clear()
  await check('F5 a folder picker that asks for writing at once waits for the answer', async () => {
    const folder = path.join(dir, 'Picked')
    fs.mkdirSync(folder)
    const pick = (fileAccessType) => request(A('/files2'), 'fileSystem', { requestingUrl: A('/files2'), isMainFrame: true, filePath: folder, isDirectory: true, fileAccessType })
    const asked = () => ev(() => globalThis.__asked)
    await pick('readable')
    assert.equal(await asked(), true, 'reading is silent')
    await pick('writable')
    const p = await getPrompt()
    assert.deepEqual([p?.edit?.name, p?.edit?.folder], ['Picked', true])
    assert.equal(await asked(), 'pending')
    await answer(p, true)
    assert.equal(await asked(), true)
  })
  await clear()
  await check('F6 a private window asks the same way', async () => {
    const f = file('private.txt', 'before')
    await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => s.windows.length === 2, 'a private window')
    await sleep(800)
    await open(B('/files'), 1)
    await drop(B('/files'), [f])
    await click(50, 50, 1)
    assert.equal(await pageJs(B('/files'), 'write(0, "x")'), 'NotAllowedError')
    const p = await getPrompt(1)
    assert.deepEqual([p?.edit?.name, p?.incognito], ['private.txt', true])
    assert.equal(fs.readFileSync(f, 'utf8'), 'before')
    const w = (await t.state()).windows[1].id
    await ev((_e, [id, pid]) => globalThis.__swyr.dispatchIn(id, 'permission.respond', { allow: true, promptId: pid }), [w, p.promptId])
    await sleep(300)
    assert.equal(await pageJs(B('/files'), 'write(0, "x")'), 'ok')
  })

  await check('F8 a site\'s own private storage is no file of the person\'s: it writes there without a question', async () => {
    await open(A('/files2'))
    const own = 'out(navigator.storage.getDirectory().then((d) => d.getFileHandle("own.txt", { create: true })).then(async (f) => { const w = await f.createWritable(); await w.write("kept"); await w.close(); return (await f.getFile()).text() }))'
    assert.equal(await pageJs(A('/files2'), own), 'kept')
    assert.equal(await noPrompt(0, 500), null)
  })

  // ----- P: frames
  const inner = (js) => frameJs(A('/top'), B('/site'), js)
  await open(A('/top'))
  await until(() => inner('typeof cam'), (x) => x === 'function', 'the frame')
  for (const [perm, call, key] of [['camera', 'cam()', 'cam'], ['location', 'loc()', 'loc'], ['clipboard', 'clip()', 'clip']]) {
    await check(`P1 ${perm} allowed to a site does not pass to it in a frame on another site`, async () => {
      await set(OB, perm, 'allow')
      if (perm === 'clipboard') {
        // reading the clipboard needs the frame focused: DevTools input and focus, none taken from the person
        await ev(async ({ webContents }, p) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
          wc.debugger.attach('1.3')
          await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
          for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 150, y: 150, button: 'left', clickCount: 1 })
        }, A('/top'))
      }
      await inner(`${call}; 1`)
      const p = await getPrompt()
      const r = await inner(`r.${key}`)
      if (p) await answer(p, false)
      assert.ok(p, 'the frame asks: ' + JSON.stringify(r))
      assert.deepEqual([p.host, p.embeddedIn], [HOST_B, HOST_A])
      assert.equal(p.permission, perm)
      assert.notEqual(await until(() => inner(`r.${key}`), (x) => x !== 'pending', 'refused'), 'ok')
      const kept = (await t.state()).settings.sitePermissions
      assert.equal(kept?.[OB]?.[perm], 'allow', 'the site keeps its own answer')
      assert.equal(kept?.[OA], undefined, 'nothing kept for the page around it')
      await set(OB, perm, null)
    })
    await clear()
  }
  await check('P1 Allow in a frame holds for exactly that pair, and Reset in Site Settings ends it', async () => {
    await set(OB, 'camera', 'allow')
    // the Block of the check above was forgotten with the site's answer
    await set(OB, 'camera', null)
    await inner('cam(); 1')
    const p = await getPrompt()
    assert.equal(p?.embeddedIn, HOST_A)
    const text = await until(overlayText, (x) => /camera/.test(x), 'the prompt text')
    console.log('prompt:', JSON.stringify(text))
    await answer(p, true)
    assert.equal(await until(() => inner('r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await inner('cam(); 1')
    assert.equal(await noPrompt(), null, 'asked once for the pair')
    assert.equal(await until(() => inner('r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    assert.equal((await t.state()).settings.sitePermissions?.[OB]?.camera, undefined, 'no answer for the site itself')
    await open(B('/site'))
    await pageJs(B('/site'), 'cam(); 1', true)
    const own = await getPrompt()
    assert.ok(own && !own.embeddedIn, 'the site itself still asks as a page')
    await answer(own, true)
    assert.equal(await until(() => pageJs(B('/site'), 'r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await pageJs(B('/site'), 'cam(); 1', true)
    assert.equal(await noPrompt(), null, 'a page of its own uses its stored answer')
    await set(OA, 'camera', null)
    await front(A('/top'))
    await inner('cam(); 1')
    const again = await getPrompt()
    assert.equal(again?.embeddedIn, HOST_A, 'asks again after a Reset')
    await set(OB, 'camera', null)
  })
  await clear()
  await check('P2 a frame uses what the page around it was allowed and hands on', async () => {
    await set(OA, 'camera', 'allow')
    await inner('cam(); 1')
    assert.equal(await noPrompt(), null)
    assert.equal(await until(() => inner('r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await set(OA, 'camera', 'deny')
    await inner('cam(); 1')
    assert.equal(await until(() => inner('r.cam'), (x) => x !== 'pending', 'camera'), 'NotAllowedError')
    assert.equal(promptIn(await t.state()), null)
    await set(OA, 'camera', null)
  })
  await clear()
  await check('P7 a site in a frame of its own site is still a frame on the page around both', async () => {
    await set(OB, 'camera', 'allow')
    await set(OB, 'location', 'allow')
    await open(A('/wraptop'))
    await until(() => frameJs(A('/wraptop'), B('/site'), 'typeof cam'), (x) => x === 'function', 'the inner frame')
    // the engine names the page around a frame only for some checks, and not always the top one
    assert.equal(await checkOf(A('/wraptop'), 'geolocation', OB, { isMainFrame: false, embeddingOrigin: OB, requestingUrl: B('/site') }), false)
    assert.notEqual(await frameJs(A('/wraptop'), B('/site'), 'navigator.permissions.query({ name: "camera" }).then((x) => x.state)'), 'granted')
    await frameJs(A('/wraptop'), B('/site'), 'cam(); 1')
    const p = await getPrompt()
    assert.deepEqual([p?.host, p?.embeddedIn], [HOST_B, HOST_A])
    await clear()
    await set(OB, 'camera', null)
    await set(OB, 'location', null)
    await t.dispatch('tab.close', { id: (await t.state()).items.find((i) => i.url === A('/wraptop')).id })
    await sleep(300)
  })
  await front(A('/top'))
  await check('P8 Reset permissions of either site ends what was allowed for the pair', async () => {
    for (const origin of [OB, OA]) {
      await inner('cam(); 1')
      const p = await getPrompt()
      assert.equal(p?.embeddedIn, HOST_A, 'asks before')
      await answer(p, true)
      await inner('cam(); 1')
      assert.equal(await noPrompt(), null, 'the pair was allowed')
      await t.dispatch('siteSettings.resetPermissions', { origin })
    }
    await inner('cam(); 1')
    assert.equal((await getPrompt())?.embeddedIn, HOST_A, 'asks again')
  })
  await clear()
  await check('P9 what one profile allowed for a pair is not allowed in another', async () => {
    await inner('cam(); 1')
    await answer(await getPrompt(), true)
    const s0 = await t.state()
    const own = s0.windows[0].activeSpaceId ?? s0.spaces[0].id
    const id = await t.dispatch('profile.new', { name: 'Second' })
    await t.dispatch('profile.switch', { id })
    await open(A('/othertop'))
    await until(() => frameJs(A('/othertop'), B('/site'), 'typeof cam'), (x) => x === 'function', 'the frame')
    await frameJs(A('/othertop'), B('/site'), 'cam(); 1')
    const p = await getPrompt()
    assert.equal(p?.embeddedIn, HOST_A, 'the other profile asks')
    // Block there, or a Reset, is for every profile, as the stored answers are
    await answer(p, false)
    await t.dispatch('space.switch', { id: own })
    await front(A('/top'))
    await inner('cam(); 1')
    assert.equal(await noPrompt(), null, 'the first profile keeps its own')
    assert.equal(await until(() => inner('r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await t.dispatch('siteSettings.resetPermissions', { origin: OB })
  })
  await clear()
  await check('P2 pointer lock allowed to the page is not the frame\'s', async () => {
    await set(OA, 'pointerLock', 'allow')
    // a hidden window never has the focus the engine wants for a real pointer lock: the request as the engine hands it over
    const ask = (requestingUrl, isMainFrame) => request(A('/top'), 'pointerLock', { requestingUrl, isMainFrame })
    assert.equal(await ask(A('/top'), true), true, 'the page itself')
    assert.equal(await ask('', false), false, 'a frame the engine names no address for')
    assert.equal(await ask(B('/site'), false), 'pending')
    const p = await getPrompt()
    assert.deepEqual([p?.permission, p?.host, p?.embeddedIn], ['pointerLock', HOST_B, HOST_A])
  })
  await clear()
  await set(OA, 'pointerLock', null)
  await check('P3 notifications: a site\'s own answer is not its answer in a frame', async () => {
    await set(OB, 'notifications', 'allow')
    assert.notEqual(await inner('Notification.permission'), 'granted')
    assert.notEqual(await inner('navigator.permissions.query({ name: "notifications" }).then((s) => s.state)'), 'granted')
    assert.equal(await pageJs(B('/site'), 'Notification.permission'), 'granted')
    await set(OB, 'notifications', null)
  })
  await check('P5 a screen sharing picker raised by a frame names the page around it', async () => {
    await click(150, 150)
    await inner('share(); 1')
    const p = await getPrompt()
    assert.ok(p?.sources, 'a picker: ' + JSON.stringify(p))
    assert.deepEqual([p.host, p.embeddedIn], [HOST_B, HOST_A])
    await until(overlayText, (x) => x.includes(`in a frame on ${HOST_A}`), 'the page named in the picker')
  })
  await clear()

  const links = () => ev(() => globalThis.__swyr.appLinks())
  await check('P4 a remembered app link Allow asks again in a frame on another site', async () => {
    await t.dispatch('siteSettings.setAppLink', { origin: OB, scheme: 'x-swyr-test-app', value: 'allow' })
    await open(A('/linktop'))
    await click(150, 150)
    await frameJs(A('/linktop'), B('/applink'), 'document.querySelector("a").click(); 1')
    const p = await getPrompt()
    assert.deepEqual([p?.app !== undefined, p?.host, p?.embeddedIn], [true, HOST_B, HOST_A], JSON.stringify(await links()))
    assert.deepEqual(await links(), [])
    console.log('prompt:', JSON.stringify(await overlayText()))
    await answer(p, true)
    assert.equal((await links()).length, 1)
    await sleep(1100)
    await click(150, 150)
    await frameJs(A('/linktop'), B('/applink'), 'document.querySelector("a").click(); 1')
    assert.equal(await noPrompt(), null, 'the pair was allowed')
    assert.equal((await links()).length, 2)
    await t.dispatch('siteSettings.setAppLink', { origin: OB, scheme: 'x-swyr-test-app', value: null })
  })
  await clear()
  await check('P4 a frame with no address never uses what the page around it was allowed, and its Block is not the page\'s', async () => {
    await t.dispatch('siteSettings.setAppLink', { origin: OA, scheme: 'x-swyr-test-app', value: 'allow' })
    const before = (await links()).length
    await open(A('/files'))
    await click(50, 50)
    // the hidden engine refuses such a frame's own link: the request as the engine hands it over
    const link = () => request(A('/files'), 'openExternal', { externalURL: 'x-swyr-test-app:launch?from=nameless', requestingUrl: '', isMainFrame: false })
    await link()
    const p = await getPrompt()
    assert.equal((await links()).length, before)
    assert.deepEqual([p?.host, p?.embeddedIn], ['A frame with no address', HOST_A])
    console.log('prompt:', JSON.stringify(await until(overlayText, (x) => /no address/.test(x), 'the prompt text')))
    await answer(p, false)
    assert.equal((await t.state()).settings.appLinks?.[OA]?.['x-swyr-test-app'], 'allow', 'the page keeps its own answer')
    await link()
    assert.equal(await noPrompt(), null, 'not straight back')
    await t.dispatch('siteSettings.setAppLink', { origin: OA, scheme: 'x-swyr-test-app', value: null })
  })
  await clear()
  await check('P2 a frame of the page\'s own site uses the page\'s answer, as before', async () => {
    await open(A('/shadow'))
    await until(() => frameJs(A('/shadow'), A('/site'), 'typeof cam'), (x) => x === 'function', 'the frame')
    await set(OA, 'camera', 'allow')
    await frameJs(A('/shadow'), A('/site'), 'cam(); 1')
    assert.equal(await until(() => frameJs(A('/shadow'), A('/site'), 'r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    assert.equal(promptIn(await t.state()), null)
    await set(OA, 'camera', null)
    await t.dispatch('tab.close', { id: (await t.state()).items.find((i) => i.url === A('/shadow')).id })
    await sleep(300)
  })
  await clear()
  await check('P6 a site framed in a local file asks, naming the file, for that visit only', async () => {
    const f = file('local page.html', `<!doctype html><title>local</title><iframe allow="camera" src="${B('/site')}"></iframe>`)
    const url = 'file://' + encodeURI(f)
    await set(OB, 'camera', 'allow')
    await open(url)
    const go = async () => {
      await until(() => frameJs(url, B('/site'), 'typeof cam'), (x) => x === 'function', 'the frame')
      await frameJs(url, B('/site'), 'cam(); 1')
    }
    await go()
    const p = await getPrompt()
    assert.deepEqual([p?.host, p?.embeddedIn, p?.lasts], [HOST_B, 'the file "local page.html"', 'page'])
    await answer(p, true)
    assert.equal(await until(() => frameJs(url, B('/site'), 'r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await go()
    assert.equal(await noPrompt(), null, 'asked once for the visit')
    await pageJs(url, 'location.reload(); 1')
    await sleep(1200)
    await go()
    assert.equal((await getPrompt())?.embeddedIn, 'the file "local page.html"', 'asked again after a reload')
    await set(OB, 'camera', null)
  })
  await clear()
  await check('P10 a name from the disk is shown as a file\'s, with no characters that turn the text around', async () => {
    const f = file('a\u202egro.knab\u2066\u200b.html', `<!doctype html><title>turned</title><iframe allow="camera" src="${B('/site')}"></iframe>`)
    const url = 'file://' + encodeURI(f)
    await open(url)
    await until(() => frameJs(url, B('/site'), 'typeof cam'), (x) => x === 'function', 'the frame')
    await frameJs(url, B('/site'), 'cam(); 1')
    assert.equal((await getPrompt())?.embeddedIn, 'the file "a gro.knab .html"')
  })
  await clear()
  await check('P11 a page has only so many questions waiting', async () => {
    await open(A('/files'))
    const n = await ev(async ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const ask = globalThis.__permissionHandlers.get(wc.session)
      let refused = 0
      for (let i = 0; i < 200; i++) ask(wc, 'geolocation', (v) => { if (!v) refused++ }, { requestingUrl: `https://f${i}.example/`, isMainFrame: false })
      return 200 - refused
    }, A('/files'))
    assert.ok(n > 0 && n <= 10, `${n} waiting`)
    await pageJs(A('/files'), 'location.reload(); 1')
    await sleep(1000)
  })
  await clear()

  // ----- C: clicks
  const share = async (page, frame) => {
    await until(() => frameJs(A(page), frame, 'typeof share'), (x) => x === 'function', 'the frame')
    await click(150, 150)
    await frameJs(A(page), frame, 'share(); 1')
    const p = await getPrompt(0, 1500)
    await clear()
    return p?.host ?? null
  }
  await check('C1 a click in a page\'s frame is that frame\'s click; beside it, it is not', async () => {
    await open(A('/othertop'))
    assert.equal(await share('/othertop', B('/site')), HOST_B)
    await click(500, 300)
    await frameJs(A('/othertop'), B('/site'), 'share(); 1')
    assert.equal(await noPrompt(), null)
  })
  await check('C1 a frame hidden in a closed shadow tree never gets the click of the frame that was given its address', async () => {
    await open(A('/decoy'))
    await until(() => frameJs(A('/decoy'), A('/site'), 'typeof share'), (x) => x === 'function', 'the frame that moved on')
    assert.equal(await share('/decoy', B('/site')), null)
  })
  await check('C1 a frame cannot hand its click to a frame it holds; it keeps it itself', async () => {
    await open(A('/liartop'))
    assert.equal(await share('/liartop', C('/site')), null)
    assert.equal(await share('/liartop', B('/liar')), HOST_B)
  })
  await check('C1 a frame inside a shadow tree gets no click (the engine does not say which frame it is)', async () => {
    await open(A('/shadow'))
    assert.equal(await share('/shadow', B('/site')), null)
  })
  await check('C3 a frame that goes away while its click is looked up breaks nothing', async () => {
    const seen = await ev(async ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const get = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(wc), 'mainFrame')?.get ?? (() => wc._mainFrame)
      const out = []
      const on = (e) => out.push(String(e?.message ?? e))
      process.on('unhandledRejection', on)
      Object.defineProperty(wc, 'mainFrame', { configurable: true, get: () => new Proxy(get.call(wc), { get: (f, k) => { if (k === 'frames') throw new Error('Render frame was disposed'); const v = f[k]; return typeof v === 'function' ? v.bind(f) : v } }) })
      wc.sendInputEvent({ type: 'mouseDown', x: 150, y: 150, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x: 150, y: 150, button: 'left', clickCount: 1 })
      await new Promise((r) => setTimeout(r, 700))
      delete wc.mainFrame
      process.off('unhandledRejection', on)
      return out
    }, A('/shadow'))
    assert.deepEqual(seen, [])
  })
  await clear()
  await check('C2 mouse moves and wheel events do not read the page\'s frames', async () => {
    const reads = await ev(async ({ webContents }, p) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const get = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(wc), 'mainFrame')?.get ?? (() => wc._mainFrame)
      let n = 0
      let seen = 0
      const count = () => seen++
      wc.on('input-event', count)
      Object.defineProperty(wc, 'mainFrame', { configurable: true, get() { n++; return get.call(wc) } })
      for (let i = 0; i < 100; i++) wc.sendInputEvent({ type: 'mouseMove', x: 300 + (i % 50), y: 300 })
      for (let i = 0; i < 20; i++) wc.sendInputEvent({ type: 'mouseWheel', x: 300, y: 300, deltaX: 0, deltaY: 1 })
      await new Promise((r) => setTimeout(r, 600))
      delete wc.mainFrame
      wc.off('input-event', count)
      return { n, seen }
    }, A('/shadow'))
    console.log('input events', JSON.stringify(reads))
    assert.ok(reads.seen >= 20, 'events seen')
    assert.ok(reads.n < 5, `${reads.n} reads for ${reads.seen} events`)
  })

  // ----- Q: the queue
  await check('Q1 an extension\'s prompt first, then a page\'s: the old page\'s prompt goes with it', async () => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-gates2/dbg') })
    const s0 = await t.state()
    const profile = s0.profiles.find((x) => !x.incognito)
    const itemId = await open(A('/site?q1'))
    await ev(async ({ session, BrowserWindow }, [part, id]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__p44 = w
    }, [profile.partition || `persist:profile-${profile.id}`, ext.id])
    const run = (step, args) => ev((_e, [n, a]) => globalThis.__p44.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true), [step, args])
    await until(() => run('hello', {}), (x) => x === true, 'the extension', 15000)
    const tabId = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).id, A('/site?q1'))
    void run('call', { ns: 'debugger', fn: 'attach', args: [{ tabId }, '1.3'] }).catch(() => undefined)
    const first = await getPrompt()
    assert.equal(first?.extension?.id, ext.id)
    await t.dispatch('permission.respond', { allow: false, promptId: first.promptId, remember: false })
    await sleep(300)
    await pageJs(A('/site?q1'), `location.href = '/slow'; setTimeout(() => cam(), 400); 1`, true)
    const p = await getPrompt()
    assert.equal(p?.permission, 'camera', 'the old page asks on its way out')
    await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.title === 'slow', 'the new page')
    await sleep(400)
    assert.equal(promptIn(await t.state()), null, 'the old page\'s prompt is over the new page')
    // the extension itself asks while the page is on its way out
    await pageJs(A('/slow'), `location.href = '/slow?2'; 1`, true)
    await sleep(500)
    void run('call', { ns: 'debugger', fn: 'attach', args: [{ tabId }, '1.3'] }).catch(() => undefined)
    assert.equal((await getPrompt(0, 1400))?.extension?.id, ext.id, 'the extension asks')
    await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.url.endsWith('/slow?2') && !s.windows[0].tabs[itemId]?.loading, 'the next page')
    await sleep(400)
    assert.equal(promptIn(await t.state()), null, 'the extension\'s prompt is over the new page')
    // an extension names itself: its page in a frame is shown as an extension, never as a site
    await request(A('/slow'), 'clipboard-read', { requestingUrl: `chrome-extension://${ext.id}/driver.html`, isMainFrame: false })
    const named = await getPrompt()
    assert.deepEqual([named?.host, named?.embeddedIn], ['The extension "swyr gates2 dbg"', HOST_A])
  })
  await clear()
  await check('Q2 a sign-in page that moves on twice before an answer may still ask', async () => {
    await t.dispatch('tab.new', { url: A('/signin1') })
    await t.waitFor((s) => s.items.some((i) => i.url === A('/signin3')), 'the last step', 15000)
    const p = await getPrompt()
    assert.ok(p?.app, 'the last page asks')
    const before = (await links()).length
    await answer(p, true)
    const now = await links()
    assert.equal(now.length, before + 1)
    assert.match(now.at(-1), /from=three/)
    await t.dispatch('siteSettings.setAppLink', { origin: OA, scheme: 'x-swyr-test-app', value: null })
  })
  await clear()
  await check('Q3 a page that takes its question down and puts it up again is stopped', async () => {
    const id = await t.dispatch('tab.new', { url: A('/loop') })
    const n = await promptsWithin(8000)
    console.log('prompts in 8 s, same document:', n)
    assert.ok(n >= 1 && n <= 2, `${n} prompts`)
    await click(50, 50)
    assert.ok((await promptsWithin(2500)) <= 1, 'a click does not start it over')
    await t.dispatch('tab.close', { id })
    await clear()
    const id2 = await t.dispatch('tab.new', { url: A('/reloop') })
    const n2 = await promptsWithin(8000)
    console.log('prompts in 8 s, new documents:', n2)
    assert.ok(n2 >= 2 && n2 <= 3, `${n2} prompts`)
    await t.dispatch('tab.close', { id: id2 })
  })
  await clear()
  await check('Q2 a question the person closed does not come straight back', async () => {
    await open(A('/signin3'))
    assert.ok(await getPrompt(), 'asks')
    await t.dispatch('overlay.close', {})
    await sleep(300)
    await pageJs(A('/signin3'), `location.href = 'x-swyr-test-app:launch?from=nag'; 1`)
    assert.equal(await noPrompt(), null)
  })
} finally {
  await t.close()
  server.close()
  server2.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm44-e2e: all passed')
