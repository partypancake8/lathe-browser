// Extension fixes (BUGS.md rows 2140 and on). One hidden launch on a temporary profile folder. Nothing is fetched from
// the network: the store page and every other https page are answered by this run, and a package download fails.
//   T1  a store install does not write into the folder a link in place of the profile's staging folder points at
//   T2  the same when the folder that holds the staging folders is a link
//   T3  a link put in place of the staging folder during the download: nothing is removed through it
//   T4  a link put there while a profile's staging is cleared: nothing is removed through it
//   P1  an extension's popup the person opened in the window they are in is shown with the keyboard, as before
//   P2  one whose window the person has left before it is ready is not shown, and is closed
//   P3  one the extension opens itself is shown without the keyboard, and a press in the page closes it
//   P4  one the extension opens in a window the person is not in is not shown, and is closed
//   P5  a popup the extension opened itself closes when the person changes tabs
//   W1  windows.update changes the state of no window when swyr has recorded no user action on the extension
//   W2  after one it changes the window the person is in, once, and no other window
//   D1  a click in a page an extension is debugging is no user action, from the extension or the person; later one is
//   D2  nor is a key there, the one of the extension's keyboard command sent by it included; the person's press of that is
//   D3  Page.bringToFront is answered and not sent to the page
//   D4  a tap an extension started through the debugger before it detached is no user action either
//   D5  nor a tap it sends as a mouse event, which can arrive after the command was answered
//   D6  a key it sends, of any type and with a native key code, reaches no shortcut of swyr's
//   D7  a page the person clicked in while an extension is debugging it still asks before it goes
//   F1  tabs.update({ active }) selects a tab in a window the person is not in without focusing it, and focuses it in theirs
//   C1  tabs.create with no recent user action opens in the background in a window the person is not in, and says so
//   C2  after one it opens in front there, as in the window the person is in
//   C3  windows.create with no recent user action focuses nothing and shows its window behind the window of swyr the person is in
//   C4  after one the window is shown as before
//   C5  tabs.create with no recent user action and no window its tab fits in: the window made for it takes no focus
// Hidden windows never get the focus: from the P parts on the test says which window reads as focused, and that all of
// them read as visible (it replaces isFocused and isVisible on the window objects).
// EXT64_ONLY=T1,T4 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext64', 5)
const only = (process.env.EXT64_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ext64: PASS', id, label)
  } catch (err) {
    console.log('ext64: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(id)
  }
}
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

const userData = tmpDir('swyr-ext64-')
const work = tmpDir('swyr-ext64-work-')
const storeLib = fs.readFileSync(path.join(repo, 'node_modules/electron-chrome-web-store/dist/cjs/browser/index.js'), 'utf8')
const STORE = /WEBSTORE_URL = "(https:\/\/[^"]+)"/.exec(storeLib)?.[1]
const PAGE = `<!doctype html><title>page</title><body style="margin:0;height:600px"><button id="add" style="position:fixed;left:20px;top:80px;width:200px;height:60px">Add</button>
<script>window.results = []
document.getElementById('add').onclick = () => {
  if (!window.chrome || !chrome.webstorePrivate) return void results.push('no store api')
  const m = JSON.stringify({ manifest_version: 3, name: 'ext64 store', version: '1.0.0' })
  chrome.webstorePrivate.beginInstallWithManifest3({ id: window.next, manifest: m, iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', localizedName: 'ext64 store' }, (r) => results.push(r))
}</script>`

/** a folder outside swyr's data with one file in a folder named `name` */
function outside(tag, name = crypto.randomUUID()) {
  const dir = path.join(work, tag)
  const file = path.join(dir, name, 'file.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'x')
  return { dir, file, name }
}

const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
try {
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const holder = path.join(userData, 'extension-staging')
  const staging = path.join(holder, profile.id)
  await ev(
    ({ session }, [p, html]) =>
      session.fromPartition(p).protocol.handle('https', (req) =>
        new URL(req.url).pathname.endsWith('.png') || req.url.includes('favicon') ? new Response(null, { status: 404 }) : new Response(html, { headers: { 'content-type': 'text/html' } })
      ),
    [partition, PAGE]
  )
  // the main process's fetch, which the store library downloads with, reaches nothing: each request is noted and fails
  await ev(async () => {
    await (await globalThis.fetch('data:,x')).text()
    const key = Symbol.for('undici.globalDispatcher.1')
    if (typeof globalThis[key]?.dispatch !== 'function') throw new Error('no global fetch dispatcher')
    globalThis.__downloads = []
    globalThis[key] = {
      dispatch(opts) {
        globalThis.__downloads.push(String(opts.origin) + opts.path)
        globalThis.__onDownload?.()
        throw new Error('no network in this run')
      }
    }
  })
  const open = async (url) => {
    const id = await t.dispatch('tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'page', 'loaded ' + url)
    await sleep(300)
    return id
  }
  const inPage = (start, js) =>
    ev(({ webContents }, [p, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.executeJavaScript(c, true) ?? null, [start, js])
  /** a click in the page at this address */
  const click = (start, x, y) =>
    ev(
      async ({ webContents }, [p, x, y]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        wc.debugger.attach('1.3')
        try {
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
            await new Promise((r) => setTimeout(r, 80))
          }
        } finally {
          wc.debugger.detach()
        }
      },
      [start, x, y]
    )

  // ======================================================================= staging
  /**
   * Add to Chrome, answered with Add; the download fails. `during`: { root, to } puts a link to `to` in place of the
   * folder `root` as the download starts, with a record and a folder there of the names in `root`
   */
  async function install(during) {
    await ev((_e, d) => {
      const fs = process.getBuiltinModule('node:fs')
      const path = process.getBuiltinModule('node:path')
      globalThis.__downloads.length = 0
      globalThis.__onDownload = d && (() => {
        globalThis.__onDownload = null
        const record = fs.readFileSync(path.join(d.root, 'pending.json'), 'utf8')
        for (const name of JSON.parse(record)) {
          fs.mkdirSync(path.join(d.to, name))
          fs.writeFileSync(path.join(d.to, name, 'file.txt'), 'x')
        }
        fs.writeFileSync(path.join(d.to, 'pending.json'), record)
        fs.renameSync(d.root, d.root + '-aside')
        fs.symlinkSync(d.to, d.root)
      })
    }, during ?? null)
    const id = [...crypto.randomBytes(32)].map((b) => String.fromCharCode(97 + (b % 16))).join('')
    await ev((_e, a) => globalThis.__swyr.storeInstallAnswers(a), ['add'])
    const before = await inPage(STORE, `window.next = '${id}'; results.length`)
    const logged = (await ev(() => globalThis.__swyr.storeInstallLog())).length
    await click(STORE, 120, 110)
    await until(() => inPage(STORE, 'results.length'), (n) => n > before, 'the store answered', 20000)
    return { log: (await ev(() => globalThis.__swyr.storeInstallLog())).slice(logged), downloads: await ev(() => globalThis.__downloads) }
  }
  const unlink = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && fs.unlinkSync(p)

  await open(`${STORE}/detail/ext64`)

  await part('T1', "a store install writes nothing through a link in place of the profile's staging folder", async () => {
    const o = outside('t1')
    fs.mkdirSync(holder, { recursive: true })
    if (fs.existsSync(staging)) fs.renameSync(staging, path.join(work, 't1-old'))
    fs.symlinkSync(o.dir, staging)
    try {
      const r = await install()
      assert.deepEqual(fs.readdirSync(o.dir), [o.name], 'something was written there')
      assert.deepEqual([r.log.at(-1)?.added, r.downloads], [false, []], JSON.stringify(r))
    } finally {
      unlink(staging)
    }
  })

  await part('T2', 'nor through a link in place of the folder that holds the staging folders', async () => {
    const o = outside('t2')
    if (fs.existsSync(holder)) fs.renameSync(holder, path.join(work, 't2-old'))
    fs.symlinkSync(o.dir, holder)
    try {
      await install()
      assert.deepEqual(fs.readdirSync(o.dir), [o.name], 'something was written there')
    } finally {
      unlink(holder)
    }
  })

  await part('T3', 'nothing is removed through a link put in place of the staging folder during the download', async () => {
    const dir = path.join(work, 't3')
    fs.mkdirSync(dir)
    try {
      const r = await install({ root: staging, to: dir })
      assert.equal(r.downloads.length > 0, true, 'precondition: a download began')
      const [name] = JSON.parse(fs.readFileSync(path.join(dir, 'pending.json'), 'utf8'))
      assert.ok(name, 'the record there was changed')
      assert.equal(fs.existsSync(path.join(dir, name, 'file.txt')), true, 'the folder there was removed')
    } finally {
      unlink(staging)
    }
  })

  await part('T4', 'nothing is removed through a link put there while staging is cleared', async () => {
    const o = outside('t4')
    // a new profile: its staging is cleared when it is first used
    const id = await t.dispatch('profile.new', { name: 'later' })
    const root = path.join(holder, id)
    const staged = path.join(root, o.name)
    fs.mkdirSync(staged, { recursive: true })
    fs.writeFileSync(path.join(root, 'pending.json'), JSON.stringify([o.name]))
    // the folder is replaced when its record is read, which is after it was found to be no link
    await ev(
      (_e, [root, to]) => {
        const fs = process.getBuiltinModule('node:fs')
        const read = fs.readFileSync
        globalThis.__swapped = false
        fs.readFileSync = function (p, ...a) {
          const r = read.call(fs, p, ...a)
          if (String(p).endsWith('pending.json')) {
            fs.readFileSync = read
            fs.renameSync(root, root + '-aside')
            fs.symlinkSync(to, root)
            globalThis.__swapped = true
          }
          return r
        }
      },
      [root, o.dir]
    )
    const plain = path.join(work, 'plain')
    fs.mkdirSync(plain)
    fs.writeFileSync(path.join(plain, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ext64 plain', version: '1.0' }))
    assert.ok((await t.dispatch('extensions.loadUnpacked', { path: plain, profileId: id }))?.id)
    assert.equal(await ev(() => globalThis.__swapped), true, 'precondition: the folder was replaced')
    assert.equal(fs.existsSync(o.file), true, "the link's target was emptied")
    assert.equal(fs.existsSync(path.join(root + '-aside', o.name)), false, 'the staged package is still there')
  })

  // ======================================================================= windows and popups
  const GATES = path.join(repo, 'tests/fixtures/ext-gates2/opt')
  const extDir = path.join(work, 'driven')
  fs.mkdirSync(extDir)
  for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(GATES, f), path.join(extDir, f))
  fs.writeFileSync(path.join(extDir, 'popup.html'), '<!doctype html><title>popup</title><body style="width:200px;height:100px">popup')
  fs.writeFileSync(
    path.join(extDir, 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'ext64 driven', version: '1.0', action: { default_popup: 'popup.html' }, background: { service_worker: 'sw.js' } })
  )
  const { id: extId } = await t.dispatch('extensions.loadUnpacked', { path: extDir })
  await ev(
    async ({ session, BrowserWindow }, [p, id]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      await w.loadURL(`chrome-extension://${id}/driver.html`)
      globalThis.__driver = w
    },
    [partition, extId]
  )
  const run = (step, args, ms = 15000) =>
    Promise.race([
      ev((_e, m) => globalThis.__driver.webContents.executeJavaScript(`chrome.runtime.sendMessage(${m})`), JSON.stringify({ type: 'run', step, args: args ?? {} })),
      sleep(ms).then(() => ({ pending: true }))
    ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
  const call = (ns, fn, ...args) => run('call', { ns, fn, args })
  await until(() => run('hello', {}, 2000), (v) => v === true, 'the worker answers', 15000)
  const dispatchIn = (w, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.w, a.command, a.payload), { w, command, payload: payload ?? {} })

  const A = s0.windows.find((w) => !w.incognito).id
  const openIn = async (w, url) => {
    const id = await dispatchIn(w, 'tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'page' && s.windows.find((x) => x.id === w)?.activeItemId === id, 'loaded ' + url)
    await sleep(300)
    return id
  }
  await openIn(A, 'https://ext64-a.test/')
  const B = await t.dispatch('window.new', {})
  await t.waitFor((s) => s.windows.some((w) => w.id === B), 'a second window')
  await openIn(B, 'https://ext64-b.test/')
  await ev(({ app, BaseWindow }) => {
    globalThis.__front = 0
    globalThis.__shown = []
    globalThis.__popups = []
    const read = (w) => {
      w.isFocused = () => globalThis.__front === w.id
      w.isVisible = () => true
    }
    BaseWindow.getAllWindows().forEach(read)
    app.on('browser-window-created', (_e, w) => {
      read(w)
      globalThis.__popups.push(w)
      // which of the two swyr or the library calls; what they do is not run
      for (const how of ['show', 'showInactive']) Object.defineProperty(w, how, { get: () => () => globalThis.__shown.push(how), set() {} })
    })
  })
  /** the window that reads as focused from here on (0: none); it hears of it as from the system */
  const setFront = (id) =>
    ev(({ BaseWindow }, i) => {
      globalThis.__front = i
      BaseWindow.fromId(i)?.emit('focus')
    }, id)
  /** how the popup made since the last call was shown, and whether it is still there, once `ms` have gone by */
  const popup = async (ms = 1500) => {
    await until(() => ev(() => globalThis.__popups.length), (n) => n === 1, 'a popup was made')
    await sleep(ms)
    return ev(() => ({ shown: globalThis.__shown.slice(), there: !globalThis.__popups[0].isDestroyed() }))
  }
  const reset = () =>
    ev(() => {
      for (const w of globalThis.__popups.splice(0)) if (!w.isDestroyed()) w.destroy()
      globalThis.__shown.length = 0
    })

  await part('P1', 'a popup the person opened where they are is shown with the keyboard', async () => {
    await reset()
    await setFront(A)
    assert.equal(await dispatchIn(A, 'extensions.openPopup', { id: extId }), true)
    assert.deepEqual(await popup(), { shown: ['show'], there: true })
  })

  await part('P2', 'a popup whose window the person has left is not shown', async () => {
    await reset()
    await setFront(A)
    // the person goes to the other window in the same moment, before the popup's page is ready
    await ev((_e, [a, b, id]) => {
      const r = globalThis.__swyr.dispatchIn(a, 'extensions.openPopup', { id })
      globalThis.__front = b
      return r
    }, [A, B, extId])
    assert.deepEqual(await popup(), { shown: [], there: false })
  })

  await part('P3', 'a popup the extension opens itself is shown without the keyboard', async () => {
    await reset()
    await setFront(A)
    const r = await call('action', 'openPopup')
    assert.equal(r.err, undefined, JSON.stringify(r))
    assert.deepEqual(await popup(), { shown: ['showInactive'], there: true })
    await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [
      { type: 'mouseDown', x: 300, y: 400, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 300, y: 400, button: 'left', clickCount: 1 }
    ]), A)
    assert.equal((await popup(300)).there, false, 'a press in the page left it open')
  })

  await part('P4', 'a popup the extension opens in another window is not shown', async () => {
    await reset()
    await setFront(A)
    const r = await call('action', 'openPopup', { windowId: B })
    assert.equal(r.err, undefined, JSON.stringify(r))
    assert.deepEqual(await popup(), { shown: [], there: false })
  })

  await part('P5', 'a popup the extension opened itself closes when the person changes tabs', async () => {
    await reset()
    await setFront(A)
    const front = () => t.state().then((s) => s.windows.find((w) => w.id === A).activeItemId)
    const first = await front()
    const second = await openIn(A, 'https://ext64-a3.test/')
    const r = await call('action', 'openPopup')
    assert.equal(r.err, undefined, JSON.stringify(r))
    assert.deepEqual(await popup(), { shown: ['showInactive'], there: true })
    await dispatchIn(A, 'tab.activate', { id: first })
    await until(front, (id) => id === first, 'the other tab is in front')
    assert.equal((await popup(500)).there, false, 'the change of tabs left it open')
    await dispatchIn(A, 'tab.close', { id: second })
  })
  await reset()

  // what windows.update does to a window, noted and not run
  await ev(({ BaseWindow }) => {
    globalThis.__did = []
    for (const w of BaseWindow.getAllWindows()) for (const how of ['minimize', 'maximize', 'restore', 'show', 'showInactive', 'focus', 'moveTop']) w[how] = () => void globalThis.__did.push(`${how} ${w.id}`)
  })
  const did = () => ev(() => globalThis.__did.splice(0))
  const update = async (id, props) => {
    const r = await call('windows', 'update', id, props)
    return { refused: Boolean(r.err), id: r.ok?.id, did: await did() }
  }
  const minimizedIn = (id, on) => ev(({ BaseWindow }, [i, on]) => void (BaseWindow.fromId(i).isMinimized = () => on), [id, on])

  await part('W1', 'windows.update changes no window with no recorded user action', async () => {
    await setFront(A)
    // five seconds after the last action on the extension it no longer counts
    await sleep(5200)
    const refused = { refused: true, id: undefined, did: [] }
    assert.deepEqual(await update(A, { state: 'minimized' }), refused, 'the window in use')
    assert.deepEqual(await update(-2, { state: 'maximized' }), refused, 'the current window')
    assert.deepEqual(await update(B, { state: 'minimized' }), refused, 'another window')
    await minimizedIn(B, true)
    assert.deepEqual(await update(B, { state: 'normal' }), refused, 'a minimized window')
    await minimizedIn(B, false)
    // what changes nothing is answered
    assert.deepEqual(await update(B, { focused: true, state: 'normal' }), { refused: false, id: B, did: [] })
  })

  await part('W2', 'after one it changes the window in use, once, and no other', async () => {
    await setFront(A)
    // the button's popup is closed by the test: only the click counts
    await dispatchIn(A, 'extensions.openPopup', { id: extId })
    await popup(300)
    await reset()
    assert.equal((await update(B, { state: 'minimized' })).refused, true, 'another window')
    assert.deepEqual(await update(A, { state: 'minimized' }), { refused: false, id: A, did: [`minimize ${A}`] })
    assert.equal((await update(A, { state: 'minimized' })).refused, true, 'a second change')
  })

  // an extension the person allowed to debug tabs, with a page of its own in the tab in front of A
  const dbgDir = path.join(work, 'debugging')
  fs.mkdirSync(dbgDir)
  for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(GATES, f), path.join(dbgDir, f))
  fs.appendFileSync(
    path.join(dbgDir, 'sw.js'),
    `
chrome.runtime.onMessage.addListener((m, _s, answer) => {
  if (!m.tapLater) return
  answer(true)
  setTimeout(async () => {
    for (const type of ['mousePressed', 'mouseReleased']) await chrome.debugger.sendCommand({ tabId: m.tapLater }, 'Input.emulateTouchFromMouseEvent', { type, x: 300, y: 300, button: 'left', clickCount: 1 })
    chrome.runtime.sendMessage({ tapAnswered: Date.now() })
  }, 500)
})
`
  )
  fs.writeFileSync(
    path.join(dbgDir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'ext64 debugging',
      version: '1.0',
      permissions: ['debugger'],
      commands: { note: { suggested_key: { default: 'MacCtrl+Shift+Y' }, description: 'note' } },
      background: { service_worker: 'sw.js' }
    })
  )
  const own = { page: '', tabId: 0 }
  /** one chrome.* call made by the extension's page itself, with no engine activation handed to it */
  const pageCall = (ns, fn, ...args) =>
    Promise.race([
      ev(
        ({ webContents }, [i, ns, fn, args]) =>
          webContents.fromId(i).executeJavaScript(`chrome.${ns}.${fn}(...${JSON.stringify(args)}).then((r) => (r?.__swyrApiError ? { err: r.__swyrApiError } : { ok: r ?? null }), (e) => ({ err: String(e?.message ?? e) }))`),
        [own.tabId, ns, fn, args]
      ),
      sleep(15000).then(() => ({ pending: true }))
    ])
  const send = (method, params) => pageCall('debugger', 'sendCommand', { tabId: own.tabId }, method, params ?? {})
  const attach = async () => {
    const asked = pageCall('debugger', 'attach', { tabId: own.tabId }, '1.3')
    const prompt = () => t.state().then((s) => s.windows.find((w) => w.id === A)?.overlay)
    const r = await Promise.race([asked, until(prompt, (o) => o?.kind === 'permission', 'the question').then((o) => ({ ask: o.promptId }), () => ({ pending: true }))])
    if (r.ask) await dispatchIn(A, 'permission.respond', { allow: true, promptId: r.ask })
    assert.deepEqual(await asked, { ok: null }, 'attach')
  }
  /** what a change of A's state by the extension's page comes to */
  const change = async () => {
    const r = await pageCall('windows', 'update', A, { state: 'minimized' })
    return { refused: Boolean(r.err), did: await did() }
  }
  const REFUSED = { refused: true, did: [] }
  const CHANGED = { refused: false, did: [`minimize ${A}`] }
  /** how many events of this type the page's document got */
  const heard = (type) => ev(({ webContents }, [i, k]) => webContents.fromId(i).executeJavaScript(`window.heard?.[${JSON.stringify(k)}] ?? 0`), [own.tabId, type])
  const debugging = async (fn) => {
    await setFront(A)
    if (!own.page) {
      const { id } = await t.dispatch('extensions.loadUnpacked', { path: dbgDir })
      own.page = `chrome-extension://${id}/driver.html`
      await openIn(A, 'https://ext64-own.test/')
      own.tabId = await ev(async ({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'https://ext64-own.test/')
        await wc.loadURL(u)
        return wc.id
      }, own.page)
      await ev(
        ({ webContents }, i) =>
          webContents.fromId(i).executeJavaScript(`window.heard = {}; for (const k of ['mousedown', 'keydown', 'touchend']) addEventListener(k, () => (heard[k] = (heard[k] ?? 0) + 1), true); 0`),
        own.tabId
      )
      await sleep(500)
    }
    await attach()
    try {
      await fn()
    } finally {
      await pageCall('debugger', 'detach', { tabId: own.tabId })
    }
  }
  const personClicks = () =>
    ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [
      { type: 'mouseDown', x: 300, y: 300, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: 300, y: 300, button: 'left', clickCount: 1 }
    ]), A)

  await part('D1', 'a click in a page an extension is debugging is no user action', async () => {
    await debugging(async () => {
      const before = await heard('mousedown')
      for (const type of ['mousePressed', 'mouseReleased']) assert.equal((await send('Input.dispatchMouseEvent', { type, x: 300, y: 300, button: 'left', clickCount: 1 })).err, undefined)
      await until(() => heard('mousedown'), (n) => n > before, 'precondition: the click reached the page')
      assert.deepEqual(await change(), REFUSED, 'after the click it sent')
      // still attached, whoever clicks
      await sleep(1000)
      await personClicks()
      await sleep(200)
      assert.deepEqual(await change(), REFUSED, "after the person's click")
    })
    await personClicks()
    await sleep(200)
    assert.deepEqual(await change(), REFUSED, 'after a click just after the session ended')
    await sleep(2500)
    await personClicks()
    await sleep(200)
    assert.deepEqual(await change(), CHANGED, 'after a click later')
  })

  await part('D2', 'nor is a key there', () =>
    debugging(async () => {
      const key = { type: 'rawKeyDown', key: 'Y', code: 'KeyY', windowsVirtualKeyCode: 89, nativeVirtualKeyCode: 16, modifiers: 2 | 8 }
      const before = await heard('keydown')
      const r = await send('Input.dispatchKeyEvent', key)
      assert.equal(r.err, undefined, JSON.stringify(r))
      await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
      await until(() => heard('keydown'), (n) => n > before, 'precondition: the key reached the page')
      await sleep(200)
      assert.deepEqual(await change(), REFUSED, 'after the key it sent')
      await sleep(1000)
      await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'keyDown', keyCode: 'Y', modifiers: ['control', 'shift'] }]), A)
      await sleep(200)
      assert.deepEqual(await change(), CHANGED, "after the person's press of the command's key")
      await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'keyDown', keyCode: 'A' }]), A)
      await sleep(200)
      assert.deepEqual(await change(), REFUSED, "after the person's press of another key")
    })
  )

  await part('D3', 'Page.bringToFront through the debugger is answered and not sent on', () =>
    debugging(async () => {
      await ev(({ webContents }, i) => {
        const d = webContents.fromId(i).debugger
        const real = d.sendCommand
        globalThis.__sent = []
        d.sendCommand = function (method, ...rest) {
          globalThis.__sent.push(method)
          return real.call(this, method, ...rest)
        }
        globalThis.__sendBack = () => void (d.sendCommand = real)
      }, own.tabId)
      try {
        assert.deepEqual(await send('Page.bringToFront'), { ok: {} })
        assert.equal((await send('Page.getFrameTree')).err, undefined)
        assert.deepEqual(await ev(() => globalThis.__sent), ['Page.getFrameTree'])
      } finally {
        await ev(() => globalThis.__sendBack())
      }
    })
  )

  await part('D5', 'nor is a tap it sends as a mouse event', () =>
    debugging(async () => {
      // sent by the worker while the page is busy: the engine answers at once and hands the input over once it is free
      const before = await heard('mousedown')
      await ev(
        ({ webContents }, i) =>
          webContents.fromId(i).executeJavaScript(`chrome.runtime.sendMessage({ tapLater: ${i} }).then(() => {
            window.answered = -1
            chrome.runtime.onMessage.addListener((m) => void (m.tapAnswered && (window.answered = m.tapAnswered)))
            setTimeout(() => { const t = Date.now(); while (Date.now() - t < 2500); window.free = Date.now() }, 100)
          })`),
        own.tabId
      )
      await until(() => heard('mousedown'), (n) => n > before, 'precondition: the input reached the page')
      const [answered, free] = await until(
        () => ev(({ webContents }, i) => webContents.fromId(i).executeJavaScript('[window.answered, window.free]'), own.tabId),
        ([at]) => at > 0,
        'the commands were answered'
      )
      assert.ok(answered < free - 1000, 'precondition: they were answered while the page was busy')
      assert.deepEqual(await change(), REFUSED)
    })
  )

  await part('D6', "a key it sends reaches no shortcut of swyr's", () =>
    debugging(async () => {
      await ev(({ webContents }, i) => {
        globalThis.__keys = []
        webContents.fromId(i).on('before-input-event', (_e, input) => globalThis.__keys.push(input.type))
      }, own.tabId)
      const tabs = () => t.state().then((s) => s.items.length)
      const before = await tabs()
      const key = { key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, nativeVirtualKeyCode: 17, modifiers: 4, isSystemKey: true }
      for (const type of ['keyDown', 'rawKeyDown', 'char', 'keyUp']) {
        const r = await send('Input.dispatchKeyEvent', { type, ...key, ...(type === 'char' ? { text: 't' } : {}) })
        assert.equal(r.err, undefined, type + JSON.stringify(r))
      }
      await sleep(500)
      assert.deepEqual(await ev(() => globalThis.__keys), [], 'the browser took a key')
      assert.equal(await tabs(), before)
      // the same listener hears the person's key
      await ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'keyDown', keyCode: 'A' }]), A)
      await until(() => ev(() => globalThis.__keys.length), (n) => n > 0, "the browser saw the person's key")
    })
  )

  await part('D7', 'a page the person clicked in while an extension is debugging it still asks before it goes', () =>
    debugging(async () => {
      // a new document, so that no earlier click counts
      const run = (code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c), [own.tabId, code])
      await ev(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u), [own.tabId, own.page])
      await run(`window.heard = {}; for (const k of ['mousedown', 'keydown', 'touchend']) addEventListener(k, () => (heard[k] = (heard[k] ?? 0) + 1), true)
        window.stay = (e) => { e.preventDefault(); e.returnValue = '' }; addEventListener('beforeunload', stay); 0`)
      await sleep(500)
      await personClicks()
      await until(() => heard('mousedown'), (n) => n > 0, 'precondition: the click reached the page')
      const from = await ev(() => (globalThis.__swyr.leaveAnswers(['stay']), globalThis.__swyr.leaveLog().length))
      await run('setTimeout(() => location.reload(), 0); 0')
      const log = await until(() => ev((_e, n) => globalThis.__swyr.leaveLog().slice(n), from), (l) => l.length > 0, 'the page objected')
      await run(`removeEventListener('beforeunload', stay); 0`)
      await ev(() => globalThis.__swyr.leaveAnswers([]))
      assert.deepEqual(log.map((x) => ({ asked: x.asked, leave: x.leave })), [{ asked: true, leave: false }], JSON.stringify(log))
      assert.deepEqual(await change(), REFUSED, 'the click is still no user action')
    })
  )

  // last on this page: no click or key press there is the page's user action from now on
  await part('D4', 'nor is a tap still going on when the extension detaches', async () => {
    let tap
    let before
    await debugging(async () => {
      before = await heard('touchend')
      // long enough to end after DEBUGGED_TAIL_MS (UserGesture.ts)
      tap = send('Input.synthesizeTapGesture', { x: 300, y: 300, duration: 4000, gestureSourceType: 'touch' })
      await sleep(300)
    })
    assert.match((await tap).err ?? 'done', /closed/, 'precondition: the session ended before the tap')
    await until(() => heard('touchend'), (n) => n > before, 'precondition: the tap reached the page')
    assert.deepEqual(await change(), REFUSED)
  })

  await part('F1', 'a tab an extension selects in another window is not focused', async () => {
    await setFront(A)
    const other = { [A]: 'https://ext64-a2.test/', [B]: 'https://ext64-b2.test/' }
    for (const w of [A, B]) await openIn(w, other[w])
    await ev(({ webContents }) => {
      globalThis.__focused = []
      const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0])
      proto.focus = function () {
        globalThis.__focused.push(this.getURL())
      }
    })
    const select = async (w, url) => {
      // two windows can each hold a page of the same tab: the one in this window
      const ids = (await call('tabs', 'query', { windowId: w })).ok.map((x) => x.id)
      const tabId = await ev(({ webContents }, [ids, u]) => ids.find((id) => webContents.fromId(id)?.getURL() === u), [ids, url])
      await ev(() => void globalThis.__focused.splice(0))
      const r = await call('tabs', 'update', tabId, { active: true })
      assert.equal(r.err, undefined, JSON.stringify(r))
      await t.waitFor((s) => s.items.find((i) => i.id === s.windows.find((x) => x.id === w).activeItemId)?.url === url, 'selected ' + url)
      await sleep(300)
      return ev(() => globalThis.__focused.splice(0))
    }
    assert.deepEqual(await select(B, 'https://ext64-b.test/'), [], 'in the other window')
    assert.deepEqual(await select(A, 'https://ext64-a.test/'), ['https://ext64-a.test/'], 'in the window in use')
  })

  /** which pages are focused from here on, noted and not run */
  const noteFocus = () =>
    ev(({ webContents }) => {
      globalThis.__focused = []
      Object.getPrototypeOf(webContents.getAllWebContents()[0]).focus = function () {
        globalThis.__focused.push(this.getURL())
      }
    })
  const activeIn = (w) => t.state().then((s) => s.windows.find((x) => x.id === w).activeItemId)
  /** a click on the extension's button, its popup closed by the test: only the action counts */
  const action = async () => {
    await setFront(A)
    await dispatchIn(A, 'extensions.openPopup', { id: extId })
    await popup(300)
    await reset()
  }
  /** a tab the extension opens: what the call says of it, and what became of it */
  const create = async (w, props) => {
    const before = await activeIn(w)
    const r = await call('tabs', 'create', { url: 'https://ext64-new.test/', windowId: w, ...props })
    assert.equal(r.err, undefined, JSON.stringify(r))
    await sleep(500)
    const active = (await call('tabs', 'query', { windowId: w, active: true })).ok.map((x) => x.id)
    const focused = await ev(() => globalThis.__focused.splice(0))
    return { says: r.ok.active, listed: active.includes(r.ok.id), selected: (await activeIn(w)) !== before, focused: focused.length > 0 }
  }
  const BACK = { says: false, listed: false, selected: false, focused: false }
  const FRONT = { says: true, listed: true, selected: true, focused: true }

  await part('C1', 'a tab an extension opens in another window with no user action is in the background', async () => {
    await noteFocus()
    await setFront(A)
    await sleep(5200)
    assert.deepEqual(await create(B), BACK, 'in the other window')
    assert.deepEqual(await create(B, { active: true }), BACK, 'asked for in front')
    assert.deepEqual(await create(A), FRONT, 'in the window in use')
    await setFront(0)
    assert.deepEqual(await create(A), BACK, 'with the person in another app')
  })

  await part('C2', 'after a user action it opens in front there', async () => {
    await noteFocus()
    await action()
    assert.deepEqual(await create(B), FRONT)
    assert.deepEqual(await create(B), FRONT, 'a second one')
  })

  /** a window the extension opens, shown the way SwyrWindow shows it; the calls that show or raise a window are noted, not run */
  const createWindow = async (ns = 'windows', props = {}, url = 'https://ext64-win.test/') => {
    await ev(({ BaseWindow }) => {
      globalThis.__did = []
      for (const how of ['show', 'showInactive', 'focus', 'moveTop']) {
        const note = function () {
          globalThis.__did.push(`${how} ${this.id}`)
        }
        BaseWindow.prototype[how] = note
        for (const w of BaseWindow.getAllWindows()) w[how] = note
      }
      globalThis.__focused?.splice(0)
    })
    const before = (await t.state()).windows.map((w) => w.id)
    const r = await call(ns, 'create', { url, ...props })
    assert.equal(r.err, undefined, JSON.stringify(r))
    const s = await t.waitFor((s) => s.windows.length === before.length + 1 && s.items.some((i) => i.url === url && i.title === 'page'), 'the new window')
    const id = s.windows.find((w) => !before.includes(w.id)).id
    const out = await ev(({ BaseWindow }, id) => {
      const w = BaseWindow.fromId(id)
      if (!String(w.showInactive).includes('__did')) throw new Error('the window would really be shown')
      w.show()
      return { did: globalThis.__did.splice(0), focused: globalThis.__focused.splice(0) }
    }, id)
    const selected = s.items.find((i) => i.id === s.windows.find((w) => w.id === id).activeItemId)?.url
    // where a tab opens that names no window
    const next = (await call('tabs', 'create', { active: false })).ok.windowId
    await dispatchIn(id, 'window.close')
    return { id, selected, next, ...out }
  }

  await part('C3', 'a window an extension opens with no user action takes no focus', async () => {
    await noteFocus()
    await setFront(A)
    await sleep(5200)
    const { id, ...r } = await createWindow()
    assert.deepEqual(r, { selected: 'https://ext64-win.test/', next: A, did: [`showInactive ${id}`, `moveTop ${A}`], focused: [] })
  })

  await part('C4', 'after a user action the window is shown as before', async () => {
    await noteFocus()
    await action()
    const { id, ...r } = await createWindow()
    assert.deepEqual([r.selected, r.next, r.did, r.focused.length > 0], ['https://ext64-win.test/', id, [`show ${id}`], true])
  })

  await part('C5', 'a window made for a tab with no user action takes no focus', async () => {
    await noteFocus()
    // every open window goes to a space of another profile
    const profileId = await t.dispatch('profile.new', { name: 'another' })
    const spaceId = await dispatchIn(A, 'space.new', { name: 'another', profileId })
    for (const w of (await t.state()).windows) await dispatchIn(w.id, 'space.switch', { id: spaceId })
    await t.waitFor((s) => s.windows.every((w) => w.activeSpaceId === spaceId), 'no window of the profile')
    await setFront(A)
    await sleep(5200)
    for (const [props, url, front] of [[{ active: false }, 'https://ext64-back.test/', false], [{}, 'https://ext64-front.test/', true]]) {
      const { id, selected, did, focused } = await createWindow('tabs', props, url)
      assert.deepEqual([selected === url, did, focused], [front, [`showInactive ${id}`, `moveTop ${A}`], []], url)
    }
  })
  await ev(() => globalThis.__driver.destroy())
} finally {
  await t.close().catch((e) => {
    console.log('ext64:', String(e?.message ?? e))
    failures.push('close')
  })
}

if (failures.length) {
  console.log(`ext64: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext64: all passed')
