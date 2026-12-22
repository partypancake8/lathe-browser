// What a page may do with what it was given once: files, permissions used from inside a frame, and whose click a click
// is. One hidden launch, pages on 127.0.0.1 and localhost only (two sites), fake camera and microphone, no native
// picker (files are handed over as a drop through DevTools input; a Save dialog is stood in for by what it leaves: a
// sheet on the window and an emptied file).
//   F1 reading a dropped file is silent; changing it asks first, naming the site and the file, and nothing is written
//      before Allow; the answer is not kept for the next document; Block holds for the document
//   F2 a folder: the question names the folder, and covers creating and deleting in it
//   F3 no question (and no write) without an action of the person; a closed question needs a new action
//   F4 the file named in a Save dialog is written without a question, that one file only; an empty file with no dialog,
//      or a file with something in it, asks
//   F5 a folder picker that asks for writing at once waits for the answer
//   F6 a private window asks the same way
//   P1 camera, location and clipboard allowed to a site as a page do not pass to it inside a frame on another site: it
//      asks, naming both; the answer holds for exactly that pair and is no answer for the site itself
//   P2 a frame does use what the page around it was allowed and hands on (allow=), but not pointer lock
//   P3 notifications allowed to a site are not allowed to it in a frame; its own page still has them
//   P4 a remembered app link Allow asks again in a frame on another site; a frame with no address always asks
//   P6 a site framed in a local file asks for that visit only
//   P5 a screen sharing picker raised by a frame names the page around it
//   C1 a click in a frame inside a shadow tree is that frame's click, also with other frames on the page
//   C2 mouse moves and wheel events do not read the page's frames
//   Q1 a tab whose first prompt was an extension's still drops a prompt the old page asked while it navigated away
//   Q2 a page that moves on before its app link question is answered may ask again; one the person closed twice may not
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm44-e2e', 6)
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
const signin = (from, next) => `<!doctype html><title>signin</title><script>
location.href = 'x-swyr-test-app:launch?from=${from}'
${next ? `setTimeout(() => location.replace('${next}'), 900)` : ''}
</script>`
const pages = {
  '/files': () => `<!doctype html><title>files</title><body style="height:600px">drop here${FILES}`,
  '/files2': () => `<!doctype html><title>files2</title><body style="height:600px">drop here${FILES}`,
  '/site': () => `<!doctype html><title>site</title><body>site${ASKS}`,
  '/top': () => `<!doctype html><title>top</title><body style="margin:0;height:600px">top<iframe allow="${ALLOW}" src="${B('/site')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>${ASKS}`,
  '/shadow': () => `<!doctype html><title>shadow</title><body style="margin:0;height:700px">
<iframe src="${A('/site')}" style="position:fixed;left:0;top:400px;width:100px;height:60px;border:0"></iframe><div id="host"></div><script>
const outer = document.getElementById('host').attachShadow({ mode: 'open' })
outer.innerHTML = '<div id="in"></div>'
outer.getElementById('in').attachShadow({ mode: 'open' }).innerHTML = '<iframe allow="${ALLOW}" src="${B('/site')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>'
</script>`,
  '/applink': () => `<!doctype html><title>applink</title><body style="margin:0"><a href="x-swyr-test-app:launch?from=frame" style="display:block;width:100vw;height:100vh">open</a>`,
  '/linktop': () => `<!doctype html><title>linktop</title><body style="margin:0;height:600px">top<iframe src="${B('/applink')}" style="position:fixed;left:100px;top:100px;width:200px;height:150px;border:0"></iframe>`,
  '/nameless': () => `<!doctype html><title>nameless</title><body>top<iframe sandbox="allow-scripts allow-popups allow-top-navigation-to-custom-protocols" src="data:text/html,<script>setTimeout(()=>{location.href='x-swyr-test-app:launch?from=nameless'},300)</script>"></iframe>`,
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
  else send()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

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
  await check('F4 the file named in a Save dialog is written without a question, that one only', async () => {
    const [saved, full, empty] = [file('saved.txt', 'old text'), file('full.txt', 'something'), file('empty.txt', '')]
    await drop(A('/files2'), [saved, full, empty])
    await click(50, 50)
    // no dialog: an empty file asks like any other
    fs.writeFileSync(empty, '')
    assert.equal(await pageJs(A('/files2'), 'write(2, "x")'), 'NotAllowedError')
    const p0 = await getPrompt()
    assert.equal(p0?.edit?.name, 'empty.txt')
    await clear()
    // the dialog closes and the engine empties the file it named
    await sheet('sheet-begin')
    await sleep(2500)
    fs.truncateSync(saved, 0)
    await sheet('sheet-end')
    await click(50, 50)
    assert.equal(await pageJs(A('/files2'), 'write(1, "x")'), 'NotAllowedError', 'a file with something in it')
    const p1 = await getPrompt()
    assert.equal(p1?.edit?.name, 'full.txt')
    await clear()
    assert.equal(await pageJs(A('/files2'), 'write(0, "new text")'), 'ok')
    assert.equal(fs.readFileSync(saved, 'utf8'), 'new text')
    assert.equal(await noPrompt(0, 400), null)
    // the dialog is used up
    fs.writeFileSync(empty, 'a')
    fs.truncateSync(empty, 0)
    assert.equal(await pageJs(A('/files2'), 'write(2, "x")'), 'NotAllowedError')
    assert.equal(fs.readFileSync(full, 'utf8') + fs.readFileSync(empty, 'utf8'), 'something')
  })
  await clear()
  await check('F5 a folder picker that asks for writing at once waits for the answer', async () => {
    const folder = path.join(dir, 'Picked')
    fs.mkdirSync(folder)
    const request = (fileAccessType) =>
      ev(({ webContents }, [p, f, type]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        globalThis.__asked = 'pending'
        globalThis.__permissionHandlers.get(wc.session)(wc, 'fileSystem', (v) => (globalThis.__asked = v), { requestingUrl: wc.getURL(), isMainFrame: true, filePath: f, isDirectory: true, fileAccessType: type })
      }, [A('/files2'), folder, fileAccessType])
    const asked = () => ev(() => globalThis.__asked)
    await request('readable')
    assert.equal(await asked(), true, 'reading is silent')
    await request('writable')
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
    await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === A('/top')).id })
    await sleep(300)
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
  await check('P2 pointer lock allowed to the page is not the frame\'s', async () => {
    await set(OA, 'pointerLock', 'allow')
    // a hidden window never has the focus the engine wants for a real pointer lock: the request as the engine hands it over
    const ask = (requestingUrl, isMainFrame) =>
      ev(({ webContents }, [p, url, main]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        globalThis.__asked = 'pending'
        globalThis.__permissionHandlers.get(wc.session)(wc, 'pointerLock', (v) => (globalThis.__asked = v), { requestingUrl: url, isMainFrame: main })
        return globalThis.__asked
      }, [A('/top'), requestingUrl, isMainFrame])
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
  await check('P4 a frame with no address never uses what the page around it was allowed', async () => {
    await t.dispatch('siteSettings.setAppLink', { origin: OA, scheme: 'x-swyr-test-app', value: 'allow' })
    const before = (await links()).length
    await open(A('/nameless'))
    await click(5, 5)
    const p = await getPrompt()
    assert.equal((await links()).length, before)
    if (p) assert.deepEqual([p.host, p.embeddedIn], ['A frame with no address', HOST_A])
    console.log('nameless frame:', p ? 'asked' : 'refused by the engine')
    await clear()
    await t.dispatch('siteSettings.setAppLink', { origin: OA, scheme: 'x-swyr-test-app', value: null })
  })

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
    assert.deepEqual([p?.host, p?.embeddedIn, p?.lasts], [HOST_B, 'local page.html', 'page'])
    await answer(p, true)
    assert.equal(await until(() => frameJs(url, B('/site'), 'r.cam'), (x) => x !== 'pending', 'camera'), 'ok')
    await go()
    assert.equal(await noPrompt(), null, 'asked once for the visit')
    await pageJs(url, 'location.reload(); 1')
    await sleep(1200)
    await go()
    assert.equal((await getPrompt())?.embeddedIn, 'local page.html', 'asked again after a reload')
    await set(OB, 'camera', null)
  })
  await clear()

  // ----- C: clicks
  await check('C1 a click in a frame inside a shadow tree is that frame\'s click', async () => {
    await open(A('/shadow'))
    await until(() => frameJs(A('/shadow'), B('/site'), 'typeof share'), (x) => x === 'function', 'the frame')
    await click(150, 150)
    await frameJs(A('/shadow'), B('/site'), 'share(); 1')
    const p = await getPrompt()
    assert.ok(p?.sources, 'a picker: ' + JSON.stringify(await frameJs(A('/shadow'), B('/site'), 'r.share')))
    await clear()
    await sleep(300)
    // a click beside it is still not its click
    await click(500, 300)
    await frameJs(A('/shadow'), B('/site'), 'share(); 1')
    assert.equal(await noPrompt(), null)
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
    await answer(first, false)
    await pageJs(A('/site?q1'), `location.href = '/slow'; setTimeout(() => cam(), 400); 1`, true)
    const p = await getPrompt()
    assert.equal(p?.permission, 'camera', 'the old page asks on its way out')
    await t.waitFor((s) => s.items.find((i) => i.id === itemId)?.title === 'slow', 'the new page')
    await sleep(400)
    assert.equal(promptIn(await t.state()), null, 'the old page\'s prompt is over the new page')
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
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm44-e2e: all passed')
