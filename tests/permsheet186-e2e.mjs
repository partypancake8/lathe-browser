// A permission question and swyr's own sheets. One hidden launch, pages on 127.0.0.1 and localhost, a fake camera, a
// time limit of 5 seconds for questions, a search engine of the test's own (so what is typed goes nowhere).
//   S1 a question asked from a timer leaves the command bar, the text in it and the keyboard alone, counts as no answer
//      while it waits, and comes up when the bar closes
//   S2 the same for the space editor, Rename, Clear Browsing Data, Site Settings, the page style panel and the sidebar
//      shown over the page
//   S3 the same for a page's confirm and for the sign-in sheet
//   S4 the find bar: the question waits for it too, but comes up for a page the person clicked in after the last use of
//      the bar: a key typed in it and Find Next chosen from the menu are uses of it
//   S5 an extension's question waits like a page's, also the one about its optional permissions
//   S6 the command bar opened over a question: the question is not answered by it, comes back when the bar closes and
//      has its whole time limit again, which still ends it. The same after the find bar, and after another tab was in front
//   S7 a question that waits goes when its page navigates, and does not come up for a moment as an address typed in the
//      bar opens; in a new tab it waits for its own tab
//   S8 in a window the person is not in, a question waits for the bar of that window and takes no focus; the bar of the
//      window in front stays as it is
//   S9 a question does not come up behind the save panel of a download or "Leave this page?" (stand-ins, nothing is
//      shown) but after it, and one with a save panel over it does not run out under it
//   S10 a question that waits is refused when its site is set to Block, and stays when it is set to Allow; one about an
//      app link is refused when its site is set to Block for such links, and a frame's when the same question was
//      answered with Block in another tab
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('permsheet186-e2e', 8)
const LIMIT_MS = 5000
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_PROMPT_TIMEOUT_MS = String(LIMIT_MS)
process.env.SWYR_WARM_TABS ??= '8'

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

const PAGE = `<script>window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }
window.later = (ms = 100) => { r = 'timer'; setTimeout(cam, ms) }</script>`
const STAY = `<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`
let port = 0
const answerRequest = (req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/auth') {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="r"', 'content-type': 'text/html' })
    return res.end('<!doctype html><title>refused</title>refused')
  }
  if (p.startsWith('/file')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment' })
    return res.end('file')
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  const frame = p === '/framed' ? `<iframe allow="camera" src="http://localhost:${port}/inner"></iframe>` : ''
  res.end(`<!doctype html><title>site</title><body style="height:600px">site words${PAGE}${frame}${p === '/asks-to-stay' ? STAY : ''}`)
}
const servers = []
/** a site of its own (a port): a question that ran out its time keeps its site quiet, and no other */
async function site() {
  const s = http.createServer(answerRequest)
  servers.push(s)
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  return (p, host = '127.0.0.1') => `http://${host}:${s.address().port}${p}`
}
await site()
port = servers[0].address().port
const at = (p, host = '127.0.0.1') => `http://${host}:${port}${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (w, command, payload) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload ?? {}])
const overlayJs = (w, js) => ev((_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [w, js])
const pageJs = (url, js, frame) =>
  ev(({ webContents }, [u, c, f]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    const target = f ? wc?.mainFrame.framesInSubtree.find((x) => x.url === f) : wc?.mainFrame
    return target ? target.executeJavaScript(c, true) : '__gone__'
  }, [url, js, frame])
const result = (url, frame) => pageJs(url, 'r', frame)
const overlayIn = (s, w) => s.windows.find((x) => x.id === w)?.overlay ?? null
const overlayOf = async (w) => overlayIn(await t.state(), w)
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
const question = (w, label) => until(() => overlayOf(w), (o) => o?.kind === 'permission', label)
async function open(w, url) {
  const id = await dispatchIn(w, 'tab.new', { url })
  await t.waitFor((s) => {
    const x = s.windows.find((v) => v.id === w)
    return x.activeItemId === id && !x.tabs[id]?.loading
  }, 'loaded ' + url)
  await until(() => pageJs(url, 'document.readyState + typeof cam'), (x) => x === 'completefunction', 'the page ' + url)
  return id
}
const no = (w, q) => dispatchIn(w, 'permission.respond', { allow: false, remember: false, promptId: q.promptId })
const yes = (w, q) => dispatchIn(w, 'permission.respond', { allow: true, remember: false, promptId: q.promptId })
/** nothing is left open in the window, or waiting for it to be free */
async function clear(w) {
  for (let i = 0; i < 12; i++) {
    const o = await overlayOf(w)
    if (o) await dispatchIn(w, 'overlay.close')
    else {
      await sleep(400)
      if (!(await overlayOf(w))) return
    }
    await sleep(100)
  }
}
/** text typed into the field of the overlay that has the keyboard */
const FIELD = `(document.activeElement?.matches('input, textarea') ? document.activeElement.value : null)`
async function type(w, text) {
  await until(() => overlayJs(w, `${FIELD} !== null`), (v) => v === true, 'a field to type in')
  await ev(async (_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [w, `document.activeElement.select(); document.execCommand('insertText', false, ${JSON.stringify(text)}); 1`])
  await until(() => overlayJs(w, FIELD), (v) => v === text, 'the text is in the field')
}
const enter = (w) => ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'overlay', [{ type: 'keyDown', keyCode: 'Enter' }, { type: 'keyUp', keyCode: 'Enter' }]), w)
/** the sheet that was open is still the one on screen, not one opened anew */
async function stays(w, was, label) {
  const o = await overlayOf(w)
  assert.deepEqual([o?.kind, o?.seq], [was.kind, was.seq], `${label}: on screen is ${o?.kind} ${o?.permission ?? ''}`)
}
const opened = async (w, kind) => {
  const o = await until(() => overlayOf(w), (x) => x?.kind === kind, kind + ' open')
  await sleep(200)
  return o
}
/** the page asks from a timer; time enough for its question to come up */
async function asksLater(url, frame) {
  await pageJs(url, 'later(); 1', frame)
  await until(() => result(url, frame), (r) => r !== 'timer', 'the timer')
  await sleep(1200)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await t.dispatch('settings.set', { searchEngine: at('/find?q=%s'), spacesEnabled: true })
  const A = (await t.state()).windows[0].id
  const P = at('/a')
  const tab = await open(A, P)

  await check('S1 a question asked while the person types in the command bar waits until the bar closes', async () => {
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    const bar = await opened(A, 'commandbar')
    await type(A, 'half a tho')
    await asksLater(P)
    await stays(A, bar, 'the command bar')
    assert.equal(await overlayJs(A, FIELD), 'half a tho', 'the text')
    assert.equal(await result(P), 'pending', 'no answer yet')
    assert.equal(await dispatchIn(A, 'permission.respond', { allow: true }), false, 'a yes with no question on screen')
    assert.equal(await result(P), 'pending', 'still no answer')
    await dispatchIn(A, 'commandbar.close')
    const q = await question(A, 'the question after the bar closed')
    assert.deepEqual([q.permission, q.host], ['camera', `127.0.0.1:${port}`])
    await yes(A, q)
    assert.equal(await until(() => result(P), (r) => r !== 'pending', 'an answer'), 'ok')
  })
  await clear(A)

  const sheets = [
    ['the space editor', 'spaceEdit', 'space.edit', {}, 'Halfway'],
    ['Rename', 'dialog', 'dialog.open', { dialog: 'rename', itemId: tab }, 'Half a name'],
    ['Clear Browsing Data', 'dialog', 'browsingData.open', {}],
    ['Site Settings', 'siteSettings', 'siteSettings.open', { show: true }],
    ['the style panel', 'stylePanel', 'style.panel', { show: true }],
    ['the sidebar over the page', 'sidebar', 'sidebar.peek', { show: true }]
  ]
  for (const [name, kind, command, payload, text] of sheets) {
    await check(`S2 a question waits until this closes: ${name}`, async () => {
      if (kind === 'sidebar') await dispatchIn(A, 'sidebar.toggle')
      try {
        await dispatchIn(A, command, payload)
        const sheet = await opened(A, kind)
        if (text) await type(A, text)
        await asksLater(P)
        await stays(A, sheet, name)
        if (text) assert.equal(await overlayJs(A, FIELD), text, 'the text')
        assert.equal(await result(P), 'pending', 'no answer yet')
        await dispatchIn(A, 'overlay.close')
        await no(A, await question(A, 'the question after it closed'))
        assert.equal(await until(() => result(P), (r) => r !== 'pending', 'an answer'), 'NotAllowedError')
      } finally {
        await clear(A)
        if (kind === 'sidebar') await dispatchIn(A, 'sidebar.toggle')
      }
    })
  }

  await check('S3 a question waits until a confirm of the page is answered', async () => {
    const url = at('/framed')
    const frame = at('/inner', 'localhost')
    await open(A, url)
    await until(() => pageJs(url, 'typeof cam', frame), (x) => x === 'function', 'the frame')
    await pageJs(url, `setTimeout(() => { r = String(confirm('Sure?')) }, 50); 1`)
    const sheet = await opened(A, 'dialog')
    await asksLater(url, frame)
    await stays(A, sheet, 'the confirm')
    assert.equal(await result(url, frame), 'pending', 'no answer yet')
    await dispatchIn(A, 'page.dialogRespond', { promptId: sheet.promptId, ok: true })
    const q = await question(A, 'the question after the confirm')
    assert.equal(await result(url), 'true', 'the confirm was answered')
    await no(A, q)
  })
  await clear(A)

  await check('S3 a question of the page left behind does not take the place of the sign-in sheet', async () => {
    const url = at('/signs-in')
    await open(A, url)
    // the page goes to an address that asks for a name and password, and its timer runs on until the new page is there
    await pageJs(url, `later(1500); location.href = '/auth'; 1`)
    const sheet = await opened(A, 'dialog')
    assert.equal(sheet.dialog, 'httpAuth')
    await type(A, 'ada')
    await until(() => result(url), (r) => r !== 'timer', 'the timer')
    await sleep(1200)
    await stays(A, sheet, 'the sign-in sheet')
    assert.equal(await overlayJs(A, FIELD), 'ada', 'the name typed')
    await dispatchIn(A, 'auth.respond', { promptId: sheet.promptId })
    await until(() => pageJs(at('/auth'), 'document.title'), (x) => x === 'refused', 'the next page')
    await sleep(600)
    assert.equal(await overlayOf(A), null, 'the question went with its page')
  })
  await clear(A)

  const clickPage = async () => {
    await ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'page', [
      { type: 'mouseMove', x: 60, y: 200 },
      { type: 'mouseDown', x: 60, y: 200, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 60, y: 200, button: 'left', clickCount: 1 }
    ]), A)
    await sleep(200)
  }
  /** keys pressed in the overlay, as from the keyboard */
  const keys = (text) => ev((_e, [i, t]) => globalThis.__swyr.sendInputIn(i, 'overlay', [...t].flatMap((c) => [
    { type: 'keyDown', keyCode: c },
    { type: 'char', keyCode: c },
    { type: 'keyUp', keyCode: c }
  ])), [A, text])
  const findBar = async () => {
    await dispatchIn(A, 'find.open')
    const bar = await opened(A, 'find')
    await until(() => overlayJs(A, `${FIELD} !== null`), (v) => v === true, 'the field of the find bar')
    return bar
  }
  const findPage = await site()

  await check('S4 a question waits for the find bar, and comes up for a page that was clicked in since', async () => {
    const url = findPage('/find-in')
    await open(A, url)
    // the shortcut is a key pressed in the page too, before the bar opens
    await ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'page', [{ type: 'keyDown', keyCode: 'F', modifiers: ['meta'] }, { type: 'keyUp', keyCode: 'F', modifiers: ['meta'] }]), A)
    const bar = await findBar()
    await keys('words')
    await until(() => overlayJs(A, FIELD), (v) => v === 'words', 'the words')
    await asksLater(url)
    await stays(A, bar, 'the find bar')
    assert.equal(await overlayJs(A, FIELD), 'words', 'the words')
    await dispatchIn(A, 'find.close')
    await no(A, await question(A, 'the question after the find bar closed'))
    await until(() => result(url), (r) => r !== 'pending', 'an answer')
    // the person goes on in the page with the bar open
    await findBar()
    await clickPage()
    await pageJs(url, 'cam(); 1')
    await no(A, await question(A, 'the question of a page clicked in'))
    await clear(A)
    assert.equal((await findBar()).query, 'words', 'the words looked for are still there')
  })
  await clear(A)

  await check('S4 a key typed in the find bar after a click in the page: the question waits', async () => {
    const url = findPage('/find-typed')
    await open(A, url)
    const bar = await findBar()
    await clickPage()
    await keys('si')
    await until(() => overlayJs(A, FIELD), (v) => v === 'si', 'the words')
    await asksLater(url)
    await stays(A, bar, 'the find bar')
    await dispatchIn(A, 'find.close')
    await no(A, await question(A, 'the question after the find bar closed'))
  })
  await clear(A)

  await check('S4 Find Next from the menu after a click in the page: the question waits', async () => {
    const url = findPage('/find-next')
    await open(A, url)
    const bar = await findBar()
    await keys('si')
    await until(() => overlayJs(A, FIELD), (v) => v === 'si', 'the words')
    await clickPage()
    await dispatchIn(A, 'find.next')
    await asksLater(url)
    await stays(A, bar, 'the find bar')
    await dispatchIn(A, 'find.close')
    await no(A, await question(A, 'the question after the find bar closed'))
  })
  await clear(A)

  await check('S5 an extension\'s question about a tab waits until the command bar closes', async () => {
    const url = at('/debugged')
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-gates2/dbg') })
    const profile = (await t.state()).profiles.find((x) => !x.incognito)
    await open(A, url)
    await ev(async ({ session, BrowserWindow }, [part, id]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__driver = w
    }, [profile.partition || `persist:profile-${profile.id}`, ext.id])
    try {
      const run = (step, args) => ev((_e, m) => globalThis.__driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${m})`, true), JSON.stringify({ type: 'run', step, args }))
      await until(() => run('hello', {}), (x) => x === true, 'the extension', 15000)
      const tabId = await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).id, url)
      await dispatchIn(A, 'commandbar.open', { mode: 'new' })
      const bar = await opened(A, 'commandbar')
      await type(A, 'half a tho')
      let done = null
      void run('call', { ns: 'debugger', fn: 'attach', args: [{ tabId }, '1.3'] }).then((x) => (done = x), (e) => (done = String(e)))
      await sleep(1500)
      await stays(A, bar, 'the command bar')
      assert.equal(await overlayJs(A, FIELD), 'half a tho', 'the text')
      assert.equal(done, null, 'no answer yet')
      await dispatchIn(A, 'commandbar.close')
      const q = await question(A, 'the question after the bar closed')
      assert.equal(q.extension?.id, ext.id)
      await no(A, q)
      await until(async () => done, Boolean, 'the extension is told')
      assert.match(done.err ?? '', /not allowed/)
    } finally {
      await ev(() => globalThis.__driver.destroy())
    }
  })
  await clear(A)

  await check('S5 an extension\'s question about its optional permissions does not run out behind the command bar', async () => {
    const dir = tmpDir('swyr-permsheet186-ext-')
    for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(repo, 'tests/fixtures/ext-gates2/dbg', f), path.join(dir, f))
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'asks later', version: '1.0', optional_permissions: ['contextMenus'], action: {}, background: { service_worker: 'sw.js' } }))
    const ext = await t.dispatch('extensions.loadUnpacked', { path: dir })
    const profile = (await t.state()).profiles.find((x) => !x.incognito)
    await open(A, at('/optional'))
    await ev(async ({ session, BrowserWindow }, [part, id]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__driver = w
    }, [profile.partition || `persist:profile-${profile.id}`, ext.id])
    try {
      const run = (step, args) => ev((_e, m) => globalThis.__driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${m})`, true), JSON.stringify({ type: 'run', step, args }))
      await until(() => run('hello', {}), (x) => x === true, 'the extension', 15000)
      // a click on its toolbar button lets it ask
      await dispatchIn(A, 'extensions.openPopup', { id: ext.id })
      await sleep(150)
      let done = null
      void run('call', { ns: 'permissions', fn: 'request', args: [{ permissions: ['contextMenus'] }] }).then((x) => (done = x), (e) => (done = String(e)))
      const q = await question(A, 'the question')
      assert.equal(q.extension?.id, ext.id)
      await dispatchIn(A, 'commandbar.open', { mode: 'new' })
      const bar = await opened(A, 'commandbar')
      await sleep(LIMIT_MS + 500)
      await stays(A, bar, 'the command bar')
      assert.equal(done, null, 'answered behind the bar')
      await dispatchIn(A, 'commandbar.close')
      assert.equal((await question(A, 'the question is back')).promptId, q.promptId)
      await sleep(LIMIT_MS - 1500)
      assert.equal(done, null, 'ended before its time')
      await no(A, q)
      await until(async () => done, Boolean, 'the extension is told')
      assert.equal(done.ok, false, JSON.stringify(done))
    } finally {
      await ev(() => globalThis.__driver.destroy())
    }
  })
  await clear(A)

  await check('S6 a question the command bar was opened over is not answered by it and comes back with its whole time', async () => {
    const url = at('/covered', 'localhost')
    await open(A, url)
    await pageJs(url, 'cam(); 1')
    const first = await question(A, 'a question')
    await sleep(1000)
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    const bar = await opened(A, 'commandbar')
    await type(A, 'half a tho')
    await sleep(LIMIT_MS)
    await stays(A, bar, 'the command bar')
    assert.equal(await result(url), 'pending', 'the time ran out behind the bar')
    await dispatchIn(A, 'commandbar.close')
    const back = await question(A, 'the question is back')
    const since = Date.now()
    assert.equal(back.promptId, first.promptId, 'the same question')
    // opened again shortly before its time is up, and closed again: the time starts over
    await sleep(LIMIT_MS - 1500)
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    await opened(A, 'commandbar')
    await dispatchIn(A, 'commandbar.close')
    await question(A, 'the question is back again')
    const again = Date.now()
    await sleep(2500)
    assert.equal(await result(url), 'pending', `ended ${Date.now() - since} ms after it first came back`)
    // nobody answers
    await until(() => result(url), (r) => r === 'NotAllowedError', 'the time limit', LIMIT_MS + 3000)
    assert.ok(Date.now() - again > LIMIT_MS - 1000, `ended after ${Date.now() - again} ms`)
    assert.equal(await overlayOf(A), null)
  })
  await clear(A)

  await check('S6 a question the find bar was opened over has its whole time again when its page, clicked in, asks again', async () => {
    const url = (await site())('/found')
    await open(A, url)
    await pageJs(url, 'cam(); 1')
    const first = await question(A, 'a question')
    await sleep(LIMIT_MS - 1500)
    await findBar()
    await clickPage()
    // (the engine holds a second request for the camera back while the first is open)
    await pageJs(url, 'void Notification.requestPermission(); 1')
    assert.equal((await question(A, 'the question is back')).promptId, first.promptId, 'the same question')
    await sleep(3000)
    assert.equal(await result(url), 'pending', 'ended before its time')
    assert.equal((await overlayOf(A))?.promptId, first.promptId, 'still on screen')
    await no(A, first)
  })
  await clear(A)

  await check('S6 the time limit of a question does not end it while another tab is in front, and starts anew with its own tab', async () => {
    const url = (await site())('/left')
    const own = await open(A, url)
    await pageJs(url, 'cam(); 1')
    const first = await question(A, 'a question')
    await sleep(1000)
    await open(A, at('/in-front'))
    await sleep(LIMIT_MS)
    assert.equal(await result(url), 'pending', 'ended in the background')
    await dispatchIn(A, 'tab.activate', { id: own })
    assert.equal((await question(A, 'the question with its tab')).promptId, first.promptId, 'the same question')
    await sleep(LIMIT_MS - 1500)
    assert.equal(await result(url), 'pending', 'ended before its time')
    await no(A, first)
  })
  await clear(A)

  // a save panel is stood in for (hold): it counts as up on its window until the test answers it, and nothing is shown
  const panels = (hold) => ev((_e, x) => globalThis.__swyr.savePanels(x), hold)
  const savePanel = async (url, name) => {
    await ev(({ webContents }, [u, f]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).downloadURL(f), [url, new URL(name, url).href])
    await until(panels, (p) => p.open.some((x) => x.window === A), 'the save panel')
  }
  const cancelPanel = () => ev(() => globalThis.__swyr.answerSavePanel(null))
  const downloads = tmpDir('swyr-permsheet186-')
  await dispatchIn(A, 'settings.set', { downloadDirectory: downloads, askDownloadLocation: true })
  await panels(true)

  await check('S9 a question asked while a save panel is up waits until the panel is gone', async () => {
    const url = (await site())('/saves')
    await open(A, url)
    await savePanel(url, '/file-1')
    await asksLater(url)
    assert.notEqual((await overlayOf(A))?.kind, 'permission', 'the question is behind the panel')
    await sleep(LIMIT_MS)
    assert.equal(await result(url), 'pending', 'ended behind the panel')
    await cancelPanel()
    const q = await question(A, 'the question after the panel')
    await sleep(LIMIT_MS - 1500)
    assert.equal(await result(url), 'pending', 'ended before its time')
    await no(A, q)
  })
  if ((await panels()).open.length) await cancelPanel()
  await clear(A)

  await check('S9 a question with a save panel over it does not run out under it', async () => {
    const url = (await site())('/saves-over')
    await open(A, url)
    await pageJs(url, 'cam(); 1')
    const q = await question(A, 'a question')
    await savePanel(url, '/file-2')
    await sleep(LIMIT_MS + 500)
    assert.equal(await result(url), 'pending', 'ended under the panel')
    await cancelPanel()
    await sleep(LIMIT_MS - 1500)
    assert.equal(await result(url), 'pending', 'ended before its time')
    assert.equal((await overlayOf(A))?.promptId, q.promptId, 'still on screen')
    // it still has a time limit
    await until(() => result(url), (r) => r === 'NotAllowedError', 'the time limit', 4000)
  })
  if ((await panels()).open.length) await cancelPanel()
  await panels(false)
  await dispatchIn(A, 'settings.set', { askDownloadLocation: false })
  await clear(A)

  await check('S9 a question asked while "Leave this page?" is up on its window does not come up behind it', async () => {
    const W = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.length === 2, 'a second window')
    try {
      const url = (await site())('/asks-to-stay')
      await open(W, url)
      await ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'page', [
        { type: 'mouseDown', x: 60, y: 200, button: 'left', clickCount: 1 },
        { type: 'mouseUp', x: 60, y: 200, button: 'left', clickCount: 1 }
      ]), W)
      await sleep(300)
      // a question that is up and not answered (a stand-in: nothing is shown)
      await ev(() => globalThis.__swyr.leaveAnswers(['none']))
      void dispatchIn(W, 'tab.archiveAllToday').catch(() => undefined)
      await until(() => ev(() => globalThis.__swyr.leaveAsking()), (u) => u === url, 'the Leave question')
      await asksLater(url)
      assert.notEqual((await overlayOf(W))?.kind, 'permission', 'the question is behind the sheet')
      assert.equal(await result(url), 'pending', 'no answer yet')
      // the stand-in goes when it is told that its window closed (the listener it added last), which it is not
      await ev(({ BaseWindow }, i) => BaseWindow.fromId(i).listeners('closed').at(-1)(), W)
      await until(() => ev(() => globalThis.__swyr.leaveAsking()), (u) => u === null, 'the Leave question gone')
      await no(W, await question(W, 'the question after the sheet'))
      assert.equal(await until(() => result(url), (r) => r !== 'pending', 'an answer'), 'NotAllowedError')
    } finally {
      await ev(() => globalThis.__swyr.leaveAnswers(['leave', 'leave']))
      await dispatchIn(W, 'window.close').catch(() => undefined)
      await t.waitFor((s) => s.windows.length === 1, 'one window')
      await ev(() => globalThis.__swyr.leaveAnswers([]))
    }
  })

  await check('S10 a question that waits is refused when its site is set to Block, and stays when it is set to Allow', async () => {
    const here = await site()
    const url = here('/decided')
    await open(A, url)
    const set = (value) => dispatchIn(A, 'siteSettings.setPermission', { origin: new URL(url).origin, permission: 'camera', value })
    for (const value of ['allow', 'deny']) {
      await dispatchIn(A, 'siteSettings.open', { show: true })
      const sheet = await opened(A, 'siteSettings')
      await asksLater(url)
      await stays(A, sheet, 'Site Settings')
      await set(value)
      await sleep(300)
      assert.equal(await result(url), value === 'deny' ? 'NotAllowedError' : 'pending', value)
      await stays(A, sheet, 'Site Settings')
      await dispatchIn(A, 'overlay.close')
      if (value === 'allow') {
        // the question is still put, though the site is allowed by now
        await no(A, await question(A, 'the question after Site Settings'))
        await until(() => result(url), (r) => r !== 'pending', 'an answer')
        await set(null)
      } else {
        await sleep(600)
        assert.equal(await overlayOf(A), null, 'a question of a blocked site')
      }
    }
  })
  await clear(A)

  await check('S10 a question about an app link is refused when its site is set to Block for such links, waiting or on screen', async () => {
    const SCHEME = 'x-swyr-test-app'
    const opened0 = await ev(() => globalThis.__swyr.appLinks().length)
    for (const waits of [true, false]) {
      const url = (await site())('/signs-in-app')
      const { origin } = new URL(url)
      const set = (value) => dispatchIn(A, 'siteSettings.setAppLink', { origin, scheme: SCHEME, value })
      await open(A, url)
      // allowed before: without a click in the page such a link asks all the same
      await set('allow')
      if (waits) {
        await dispatchIn(A, 'siteSettings.open', { show: true })
        const sheet = await opened(A, 'siteSettings')
        await pageJs(url, `location.href = '${SCHEME}:launch'; 1`)
        await sleep(800)
        await stays(A, sheet, 'Site Settings')
        await set('deny')
        await dispatchIn(A, 'overlay.close')
        await sleep(800)
      } else {
        await pageJs(url, `location.href = '${SCHEME}:launch'; 1`)
        assert.ok((await question(A, 'the question')).app, 'it is about an app')
        await set('deny')
        await sleep(300)
      }
      assert.equal(await overlayOf(A), null, waits ? 'the question came up after Block' : 'the question stayed after Block')
      assert.equal((await t.state()).settings.appLinks?.[origin]?.[SCHEME], 'deny', 'the Block')
    }
    assert.equal(await ev(() => globalThis.__swyr.appLinks().length), opened0, 'an app was opened')
  })
  await clear(A)

  await check('S10 the question of a frame is refused when the same one is answered with Block in another tab', async () => {
    const frame = at('/inner', 'localhost')
    // two tabs of one site with the same frame, and one of another site with it
    const urls = [at('/framed?one'), (await site())('/framed?other-site'), at('/framed?two')]
    const tabs = []
    for (const url of urls) {
      tabs.push(await open(A, url))
      await until(() => pageJs(url, 'typeof cam', frame), (x) => x === 'function', 'the frame')
      await pageJs(url, 'cam(); 1', frame)
      const q = await question(A, 'the question of the frame')
      assert.ok(q.embeddedIn, 'it names the page around the frame')
    }
    // Block, remembered, on the last one
    await dispatchIn(A, 'permission.respond', { allow: false, promptId: (await overlayOf(A)).promptId })
    await until(() => result(urls[2], frame), (r) => r === 'NotAllowedError', 'the answer')
    await sleep(500)
    assert.equal(await result(urls[0], frame), 'NotAllowedError', 'the same question in the other tab')
    assert.equal(await result(urls[1], frame), 'pending', 'the question on the page of another site')
    await dispatchIn(A, 'tab.activate', { id: tabs[0] })
    await sleep(500)
    assert.equal(await overlayOf(A), null, 'the question came up after Block')
    await dispatchIn(A, 'tab.activate', { id: tabs[1] })
    await no(A, await question(A, 'the question on the page of another site'))
  })
  await clear(A)

  /** every kind of overlay the window shows from here on, looked at each time the app has nothing else to do */
  const record = () => ev((_e, i) => {
    globalThis.__kinds = []
    clearInterval(globalThis.__look)
    const look = () => {
      const k = globalThis.__swyr.getState().windows.find((w) => w.id === i)?.overlay?.kind ?? 'none'
      if (globalThis.__kinds.at(-1) !== k) globalThis.__kinds.push(k)
    }
    look()
    globalThis.__look = setInterval(look, 1)
  }, A)
  const recorded = () => ev(() => (clearInterval(globalThis.__look), globalThis.__kinds))

  await check('S7 a question that waits goes when its page navigates', async () => {
    const url = at('/leaves')
    await open(A, url)
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    const bar = await opened(A, 'commandbar')
    await asksLater(url)
    await stays(A, bar, 'the command bar')
    await pageJs(url, `location.href = '/next'; 1`)
    await until(() => pageJs(at('/next'), 'document.readyState'), (x) => x === 'complete', 'the next page')
    await stays(A, bar, 'the command bar after the navigation')
    await dispatchIn(A, 'commandbar.close')
    for (const end = Date.now() + 1000; Date.now() < end; await sleep(50)) assert.equal(await overlayOf(A), null, 'over the next page')
  })
  await clear(A)

  await check('S7 an address opened from the bar in the same tab takes the waiting question with it, unseen', async () => {
    const url = at('/typed-over')
    await open(A, url)
    await dispatchIn(A, 'commandbar.open', { mode: 'current' })
    const bar = await opened(A, 'commandbar')
    await type(A, at('/typed'))
    await asksLater(url)
    await stays(A, bar, 'the command bar')
    await record()
    await enter(A)
    await until(() => pageJs(at('/typed'), 'document.readyState'), (x) => x === 'complete', 'the address typed')
    await sleep(500)
    assert.deepEqual(await recorded(), ['commandbar', 'none'])
  })
  await clear(A)

  await check('S7 an address opened from the bar in a new tab leaves the question waiting for its own tab, unseen and unanswered', async () => {
    const url = at('/kept')
    const own = await open(A, url)
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    const bar = await opened(A, 'commandbar')
    await type(A, at('/new-tab'))
    await asksLater(url)
    await stays(A, bar, 'the command bar')
    await record()
    await enter(A)
    await until(() => pageJs(at('/new-tab'), 'document.readyState'), (x) => x === 'complete', 'the address typed')
    await sleep(LIMIT_MS + 1000)
    assert.deepEqual(await recorded(), ['commandbar', 'none'])
    assert.equal(await result(url), 'pending', 'answered though nobody saw it')
    await dispatchIn(A, 'tab.activate', { id: own })
    await no(A, await question(A, 'the question with its tab'))
  })
  await clear(A)

  await check('S8 in a window behind, a question waits for the bar there and takes no focus', async () => {
    const urlA = at('/front')
    const urlB = at('/behind')
    await open(A, urlA)
    const B = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.length === 2, 'a second window')
    await open(B, urlB)
    // hidden windows are never in front: the test says that A is, and notes what swyr asks to focus
    await ev(({ BaseWindow, webContents }, front) => {
      globalThis.__focused = []
      for (const w of BaseWindow.getAllWindows()) w.isFocused = () => w.id === front
      const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0])
      const focus = proto.focus
      proto.focus = function () {
        const w = BaseWindow.getAllWindows().find((x) => x.contentView?.children.some((v) => v.webContents === this))
        globalThis.__focused.push(`${w?.id ?? '?'} ${this.getURL().includes('/overlay') ? 'overlay' : 'page'}`)
        return focus.call(this)
      }
    }, A)
    const focused = () => ev(() => globalThis.__focused.splice(0))
    await dispatchIn(B, 'commandbar.open', { mode: 'new' })
    const barB = await opened(B, 'commandbar')
    await dispatchIn(A, 'commandbar.open', { mode: 'new' })
    const barA = await opened(A, 'commandbar')
    await type(A, 'in front')
    await focused()
    await asksLater(urlB)
    await stays(B, barB, 'the bar of the window behind')
    await asksLater(urlA)
    await stays(A, barA, 'the bar of the window in front')
    assert.deepEqual(await focused(), [], 'something was given the keyboard')
    await dispatchIn(B, 'commandbar.close')
    const q = await question(B, 'the question behind')
    await sleep(300)
    assert.equal((await focused()).includes(`${B} overlay`), false, 'the question behind took the focus')
    await stays(A, barA, 'the bar of the window in front')
    assert.equal(await overlayJs(A, FIELD), 'in front', 'the text')
    await no(B, q)
    await sleep(300)
    await stays(A, barA, 'the bar of the window in front')
    await dispatchIn(A, 'commandbar.close')
    await no(A, await question(A, 'the question in front'))
    assert.ok((await focused()).includes(`${A} overlay`), 'the question in front has the keyboard')
  })
} finally {
  await t.close()
  for (const s of servers) s.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('permsheet186-e2e: all passed')
