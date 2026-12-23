// Windows, tabs, navigation and the command bar (BUGS.md rows 1715, 1801 to 1810 and 1814). Hidden launches, temporary profiles, local
// pages on 127.0.0.1 only; a stand-in answers for the suggestion service.
//   P1  text with a line break put into the command bar asks for no suggestions until the bar closes
//   P2  text shaped like a labelled secret, a script address, a card number or an IP address is held back
//   P3  a suggestion answer that never ends is cut off once 100,000 bytes were read
//   H1  an in-page change to the address just loaded, then one to a new address, leaves both in history
//   D1  a tab opened on an address typed without its last slash that turns out to be a file goes to the new tab page
//   D2  the same for a file address with a #part
//   R1  a Reload just after an address was entered in a tab whose first load hangs does not load the old address again
//   R2  the same after two addresses were entered, once the first of them loads
//   S1  after a trackpad swipe Back the page that loads may ask for the camera again
//   M1  Search for a selection that reads like a local file, a data: address or a swyr page searches for the text
//   K1  releasing a key held from before a page dialog does not answer it
//   X1  an extension that closes a window: its pages are asked, a Stay keeps it, a second call never skips the question
//   U1  a pop-up that refused a background unload late still closes when it closes itself
//   F1  an urgent quit while the Leave question is up keeps the window and the tab that were in front
// WIN52_ONLY=P1,H1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { isPlainSearchPhrase } from '../src/shared/url.ts'

watchdog('win52', 8)
const only = (process.env.WIN52_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
const wants = (...ids) => !only.length || ids.some((id) => only.includes(id))
async function part(id, label, fn) {
  if (!wants(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}
async function until(fn, ms, label) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + label)
    await sleep(80)
  }
}

// ----- the stand-in suggestion service
const asked = []
const endless = { bytes: 0, closedAfter: null }
const suggest = http.createServer((req, res) => {
  const q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
  asked.push(q)
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  if (q !== 'endless answer') return res.end(JSON.stringify([q, [`${q} one`, `${q} two`]]))
  const t0 = Date.now()
  const chunk = Buffer.alloc(20_000, 32)
  const timer = setInterval(() => {
    endless.bytes += chunk.length
    res.write(chunk)
  }, 20)
  res.on('close', () => {
    clearInterval(timer)
    endless.closedAfter = Date.now() - t0
  })
})
await new Promise((r) => suggest.listen(0, '127.0.0.1', r))
process.env.SWYR_SUGGEST_URL = `http://127.0.0.1:${suggest.address().port}/ac?q={query}`
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_WARM_TABS ??= '12'

// ----- pages
const log = []
const hanging = new Set()
const CAM = `window.cam = () => { navigator.mediaDevices.getUserMedia({ video: true }).then((s) => s.getTracks().forEach((t) => t.stop()), () => 0) }`
const pages = {
  // asks for the camera as it loads, from its second load in the tab on
  '/asks': `<!doctype html><title>asks</title><body style="height:600px"><script>${CAM}
if (sessionStorage.asks) cam(); sessionStorage.asks = '1'</script>`,
  // puts its question up, takes it down with a navigation that never replaces the page, and so on
  '/loop': `<!doctype html><title>loop</title><body style="height:600px"><script>${CAM}
const go = () => { cam(); setTimeout(() => { location.href = '/nocontent' }, 400) }
go(); window.timer = setInterval(go, 900)</script>`,
  '/unsaved': `<!doctype html><title>unsaved</title><input id="f" autofocus><script>addEventListener('beforeunload', (e) => { e.preventDefault() })</script>`,
  '/opener': `<!doctype html><title>opener</title><body style="height:600px"><script>onclick = () => { window.open('/late', '_blank', 'width=500,height=400') }</script>`,
  // answers a real unload only after 4.5 s, and then asks to stay, once
  '/late': `<!doctype html><title>late</title><body style="height:600px"><script>let once = true
addEventListener('beforeunload', (e) => { if (!e.isTrusted || !once) return; once = false; navigator.sendBeacon('/began')
  const t0 = Date.now(); while (Date.now() - t0 < 4500); e.preventDefault() })</script>`
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  log.push(p)
  if (p === '/favicon.ico') return void res.writeHead(404).end()
  if (p === '/nocontent') return void res.writeHead(204).end()
  if (p === '/hang') {
    hanging.add(res)
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(pages[p] ?? `<!doctype html><title>${p.slice(1)}</title><body style="height:600px"><p>${p.slice(1)}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
/** a server whose root is a file to download */
const files = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="win52.bin"' })
  res.end('win52')
})
await new Promise((r) => files.listen(0, '127.0.0.1', r))

/** helpers on one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    js: (prefix, code, gesture = false) =>
      ev(({ webContents }, [p, c, g]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        return wc ? wc.executeJavaScript(c, g) : '__gone__'
      }, [prefix, code, gesture]),
    keys: (prefix, events) =>
      ev(async ({ webContents }, [p, evs]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        for (const e of evs) {
          wc.sendInputEvent(e)
          await new Promise((r) => setTimeout(r, 40))
        }
      }, [prefix, events]),
    click: (prefix) => h.keys(prefix, [{ type: 'mouseDown', x: 60, y: 60, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 60, button: 'left', clickCount: 1 }]),
    type: (prefix) => h.keys(prefix, [{ type: 'keyDown', keyCode: 'A' }, { type: 'char', keyCode: 'a' }, { type: 'keyUp', keyCode: 'A' }]),
    in: (windowId, command, payload) => ev((_e, [w, c, p]) => globalThis.__swyr.dispatchIn(w, c, p), [windowId, command, payload ?? {}]),
    async open(url, windowId) {
      const id = windowId ? await h.in(windowId, 'tab.new', { url }) : await t.dispatch('tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title && !s.windows.find((w) => w.tabs[id])?.tabs[id].loading, 'loaded ' + url)
      await sleep(200)
      return id
    },
    answers: (list) => ev((_e, l) => void (globalThis.__swyrLeaveTest.answers = l), list),
    asking: () => ev(() => globalThis.__swyrLeaveTest.asking())
  }
  return h
}
const prompt = (s) => (s.windows[0]?.overlay?.kind === 'permission' ? s.windows[0].overlay : null)

await part('P2', 'text shaped like a secret or an address is held back, ordinary phrases are not', () => {
  const held = [
    'password: hunter2', 'my password : hunter2', '"password": hunter2', 'PIN: 1234', 'username: someone', 'api key: abc',
    'password = hunter2', 'password= hunter2', 'db_password = x', 'javascript: alert(1)', 'open file: a', '10.0.0.1 admin', 'ssh to 192.168.1.1',
    '1234  5678  9012  3456', '1234, 5678, 9012, 3456', '1234 - 5678 - 9012 - 3456', '1234_5678_9012_3456'
  ]
  const sent = ["what's 5 + 5 = ?", '12*7=', '2x + 3 = 7', 'version 10.15.7', 'difference between == and ===', 'phone 555-010-9999', 'Star Wars: Andor', 'monkey: facts', 'password manager', 'pin badge']
  assert.deepEqual(held.filter((q) => isPlainSearchPhrase(q)), [], 'let through')
  assert.deepEqual(sent.filter((q) => !isPlainSearchPhrase(q)), [], 'held back')
})

if (wants('P1', 'P3', 'H1', 'D1', 'D2', 'R1', 'R2', 'S1', 'M1', 'K1', 'X1')) {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.waitIdle()
    await t.dispatch('settings.set', { searchEngine: 'https://duckduckgo.com/?q=%s', downloadDirectory: tmpDir('swyr-win52-dl-') })
    const W1 = (await t.state()).windows[0].id

    await part('P1', 'text with a line break asks for no suggestions until the bar closes', async () => {
      const overlay = (code, text) =>
        h.ev(async ({ webContents }, [c, x]) => {
          for (const wc of webContents.getAllWebContents()) {
            if (wc.isDestroyed() || !wc.getURL().startsWith('swyr://overlay')) continue
            if (!(await wc.executeJavaScript(`(() => { const i = document.querySelector('[cmdk-input]'); if (!i) return false; i.focus(); i.select(); return true })()`, true))) continue
            if (c) await wc.executeJavaScript(c, true)
            if (x) await wc.insertText(x)
            return wc.executeJavaScript(`document.querySelector('[cmdk-input]').value`, true)
          }
          return null
        }, [code, text])
      const bar = async () => {
        await t.dispatch('commandbar.open', { mode: 'new' })
        await t.waitFor((s) => s.windows[0].overlay?.kind === 'commandbar', 'bar open')
        await until(() => overlay('', ''), 200, 'x').catch(() => undefined)
        await sleep(200)
      }
      const shut = async () => {
        await t.dispatch('overlay.close', {})
        await t.waitFor((s) => !s.windows[0].overlay, 'bar closed')
      }
      const transfer = (kind) => `(() => { const d = new DataTransfer(); d.setData('text/plain', 'copper\\nkettle'); const i = document.querySelector('[cmdk-input]')
        i.dispatchEvent(${kind === 'paste' ? `new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })` : `new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })`}) })()`
      for (const [how, code, text] of [
        ['inserted', '', 'copper\nkettle'],
        ['pasted', transfer('paste'), 'copper kettle'],
        ['dropped', transfer('drop'), 'copper kettle']
      ]) {
        await bar()
        asked.length = 0
        const shown = await overlay(code, text)
        assert.match(shown ?? '', /^copper ?kettle$/, how)
        await sleep(500)
        await overlay('', 'copper kettle shop')
        await sleep(500)
        assert.deepEqual(asked, [], `${how}: asked for suggestions`)
        await shut()
      }
      await bar()
      await overlay('', 'copper kettle')
      await until(() => asked.includes('copper kettle'), 4000, 'suggestions in a bar opened afresh')
      await shut()
    })

    await part('P3', 'an answer that never ends is cut off early', async () => {
      const r = await h.in(W1, 'search.suggest', { query: 'endless answer' })
      assert.deepEqual(r, [])
      await until(() => endless.closedAfter !== null, 6000, 'the connection closed')
      console.log(`win52: P3 closed after ${endless.closedAfter} ms, ${endless.bytes} bytes written`)
      assert.ok(endless.closedAfter < 2000, `closed only after ${endless.closedAfter} ms`)
      assert.ok(endless.bytes < 1_500_000, `${endless.bytes} bytes written`)
    })

    await part('H1', 'the page that was loaded stays in history beside the in-page address after it', async () => {
      const id = await h.open(A('/h1'))
      await h.js(A('/h1'), `history.replaceState(1, '', '/h1'); 1`)
      await sleep(300)
      await h.js(A('/h1'), `history.pushState(2, '', '/h1-next'); 1`)
      await sleep(500)
      const r = await t.dispatch('history.query', { query: 'h1' })
      const urls = (Array.isArray(r) ? r : (r?.entries ?? r?.items ?? [])).map((x) => x.url)
      assert.ok(urls.includes(A('/h1-next')), 'the in-page address: ' + JSON.stringify(r).slice(0, 300))
      assert.ok(urls.includes(A('/h1')), 'the page that was loaded: ' + JSON.stringify(urls))
      await t.dispatch('tab.close', { id })
    })

    await part('D1', 'a new tab whose address is a file goes to the new tab page', async () => {
      const typed = `http://127.0.0.1:${files.address().port}`
      const id = await t.dispatch('tab.new', { url: typed })
      const got = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url.startsWith('swyr://newtab'), 'the new tab page', 6000).then(() => true, () => false)
      const url = (await t.state()).items.find((i) => i.id === id)?.url
      await t.dispatch('tab.close', { id })
      assert.ok(got, 'the tab kept ' + url)
    })

    await part('D2', 'the same for a file address with a #part', async () => {
      const id = await t.dispatch('tab.new', { url: `http://127.0.0.1:${files.address().port}/f.bin#a` })
      const got = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url.startsWith('swyr://newtab'), 'the new tab page', 6000).then(() => true, () => false)
      const url = (await t.state()).items.find((i) => i.id === id)?.url
      await t.dispatch('tab.close', { id })
      assert.ok(got, 'the tab kept ' + url)
    })

    await part('R1', 'a Reload just after a new address was entered does not load the old one again', async () => {
      const id = await t.dispatch('tab.new', { url: A('/hang') })
      await until(() => log.includes('/hang'), 5000, 'the first request')
      await sleep(1200)
      await t.dispatch('tab.navigate', { itemId: id, url: A('/r1-typed') })
      await sleep(60)
      await t.dispatch('tab.reload', {})
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'r1-typed', 'the typed page', 8000)
      await sleep(500)
      assert.equal(log.filter((p) => p === '/hang').length, 1, 'requests for the old address')
      assert.equal(log.filter((p) => p === '/r1-typed').length, 1, 'requests for the typed address')
      await t.dispatch('tab.close', { id })
    })

    await part('R2', 'the same after two addresses were entered, once the first of them loads', async () => {
      const id = await t.dispatch('tab.new', { url: A('/hang?r2') })
      await until(() => log.filter((p) => p === '/hang').length >= 2, 5000, 'the first request')
      await sleep(300)
      log.length = 0
      // the first address loads 1.5 s after it was entered, the second 1.5 s after that one was; a Reload in between
      await h.ev(async (_e, [item, first, second]) => {
        const run = (c, p) => void globalThis.__swyr.dispatch(c, p)
        const wait = (ms) => new Promise((r) => setTimeout(r, ms))
        run('tab.navigate', { itemId: item, url: first })
        await wait(1400)
        run('tab.navigate', { itemId: item, url: second })
        await wait(250)
        run('tab.reload', {})
      }, [id, A('/hang?r2-first'), A('/r2-second')])
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'r2-second', 'the second address', 8000)
      await sleep(500)
      console.log('win52: R2 requests', log.join(' '))
      assert.ok(log.filter((p) => p === '/hang').length <= 1, 'the first address was requested again')
      assert.equal(log.filter((p) => p === '/r2-second').length, 1, 'requests for the second address')
      await t.dispatch('tab.close', { id })
    })

    await part('S1', 'after a trackpad swipe Back the page that loads may ask again', async () => {
      const id = await h.open(A('/asks'))
      await t.dispatch('tab.navigate', { itemId: id, url: A('/loop') })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'loop', 'the page that keeps asking')
      const ids = new Set()
      const t0 = Date.now()
      while (Date.now() - t0 < 6000) {
        const p = prompt(await t.state())
        if (p) ids.add(p.promptId)
        await sleep(60)
      }
      assert.ok(ids.size >= 1 && ids.size <= 3, `${ids.size} questions`)
      await h.js(A('/loop'), 'clearInterval(timer); 1')
      await sleep(700)
      await h.js(A('/loop'), 'cam(); 1')
      await sleep(700)
      assert.equal(prompt(await t.state()), null, 'the page is not stopped: the check would prove nothing')
      const out = await h.ev(async ({ webContents }, u) => {
        globalThis.__swyr.swipePrefs({ enabled: true, natural: true })
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
        wc.sendInputEvent({ type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: -4, hasPreciseScrollingDeltas: true, canScroll: true })
        await new Promise((r) => setTimeout(r, 150))
        const free = { left: 'free', right: 'free' }
        return globalThis.__swyr.swipeFeed(u, [...Array.from({ length: 14 }, (_, i) => ({ k: 's', dx: -12, dy: 0, t: 1000 + i * 8, ...(i ? {} : { start: free }) })), { k: 'e' }])
      }, A('/loop'))
      assert.equal(out.at(-1), 'back', out.join())
      const p = await t.waitFor((s) => prompt(s), 'the question of the page gone back to', 5000).then(prompt, () => null)
      assert.equal((await t.state()).items.find((i) => i.id === id)?.url, A('/asks'), 'went back')
      assert.ok(p, 'its question was refused without being shown')
      await t.dispatch('permission.respond', { allow: false, promptId: p.promptId, remember: false })
      await t.dispatch('tab.close', { id })
    })

    await part('M1', 'Search for a selection opens web addresses only', async () => {
      const engine = (await t.state()).settings.searchEngine
      await t.dispatch('settings.set', { searchEngine: A('/find?q=%s') })
      const id = await h.open(A('/m1'))
      const search = async (text) => {
        await h.ev(({ webContents }, [u, x]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
          wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: x, linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
        }, [A('/m1'), text])
        const before = new Set((await t.state()).items.map((i) => i.id))
        assert.equal(await t.dispatch('contextMenu.click', { label: `Search for "${text.length > 24 ? text.slice(0, 24) + '…' : text}"` }), true, 'the menu has it: ' + text)
        const made = await until(async () => (await t.state()).items.find((i) => !before.has(i.id)), 4000, 'the new tab')
        await t.dispatch('tab.close', { id: made.id })
        await t.dispatch('tab.activate', { id })
        return made.url
      }
      for (const text of ['file:///m1', 'data:text/html,m1', 'swyr://settings', 'view-source:swyr://a']) {
        const url = await search(text)
        assert.ok(url.startsWith(A('/find?q=')), `${text} opened ${url}`)
      }
      assert.equal(await search(A('/m1b')), A('/m1b'), 'a web address is opened')
      await t.dispatch('settings.set', { searchEngine: engine })
      await t.dispatch('tab.close', { id })
    })

    await part('K1', 'releasing a key held from before a page dialog does not answer it', async () => {
      const id = await h.open(A('/k1'))
      const up = () => t.state().then((s) => (s.windows[0].overlay?.dialog === 'jsDialog' ? s.windows[0].overlay : null))
      for (const keyCode of ['Enter', 'Space']) {
        await h.js(A('/k1'), `setTimeout(() => { window.r = confirm('k1') }, 0); 1`)
        await until(up, 5000, 'the dialog')
        await until(() => h.js('swyr://overlay', `Boolean(document.querySelector('[role="dialog"][data-armed]')) && document.activeElement?.textContent === 'OK'`), 5000, 'the dialog takes input, OK has focus')
        await h.keys('swyr://overlay', [{ type: 'keyUp', keyCode }])
        await sleep(300)
        assert.ok(await up(), `${keyCode} answered it`)
        await h.keys('swyr://overlay', [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }])
        await until(async () => !(await up()), 4000, 'the dialog gone')
      }
      await t.dispatch('tab.close', { id })
    })

    await part('X1', 'an extension that closes a window: its pages are asked first', async () => {
      const s0 = await t.state()
      const profile = s0.profiles.find((p) => !p.incognito)
      const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-api-gaps/mv3') })
      await h.ev(async ({ session, BrowserWindow }, [part, id]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis.__win52 = w
      }, [profile.partition || `persist:profile-${profile.id}`, ext.id])
      const call = (p, ...args) => h.ev((_e, m) => globalThis.__win52.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), { type: 'run', step: 'call', args: { path: p, args } })
      await until(() => call('windows.getAll').then((r) => Array.isArray(r?.ok), () => false), 15000, 'the extension')
      const W2 = await t.dispatch('window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === W2), 'the second window')
      await h.open(A('/unsaved?x1'), W2)
      await h.type(A('/unsaved?x1'))
      const open = async () => (await t.state()).windows.some((w) => w.id === W2)
      await h.ev((_e, w) => globalThis.__win52.webContents.executeJavaScript(`window.gone = []; chrome.windows.onRemoved.addListener((id) => { if (id === ${w}) window.gone.push(id) }); 1`), W2)
      const gone = () => h.ev(() => globalThis.__win52.webContents.executeJavaScript('window.gone.length'))
      const listed = async () => (await call('windows.getAll')).ok.some((w) => w.id === W2)
      await until(listed, 5000, 'the extension sees the window')
      await h.answers(['stay'])
      const stay = await call('windows.remove', W2)
      assert.ok(await open(), 'the window closed though the page asked to stay')
      assert.equal(await gone(), 0, 'the extension was told the window is gone: ' + JSON.stringify(stay))
      assert.equal(await h.js(A('/unsaved?x1'), `document.getElementById('f').value`), 'a', 'what was typed is still there')
      assert.ok(await listed(), 'the extension still sees the window')
      // the question is up for more than the 3 s after which the person's second close goes on without the answer
      await h.answers(['none'])
      const first = call('windows.remove', W2)
      await until(h.asking, 5000, 'the question')
      await sleep(3400)
      const second = call('windows.remove', W2)
      await sleep(700)
      assert.ok(await open(), 'a second call closed the window without an answer')
      assert.ok(await h.asking(), 'the question is still up')
      // the person closes it again: that one goes on
      await h.in(W2, 'window.close')
      await until(async () => !(await open()), 5000, 'the window closed')
      assert.deepEqual([(await first).ok, (await second).ok], [null, null])
      assert.equal(await listed(), false, 'the extension no longer sees it')
      assert.ok((await gone()) >= 1, 'the extension was not told the window is gone')
      // nothing to ask: closed at once
      const W3 = await t.dispatch('window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === W3), 'a third window')
      await until(async () => (await call('windows.getAll')).ok.some((w) => w.id === W3), 5000, 'the extension sees it')
      assert.equal((await call('windows.remove', W3)).ok, null)
      assert.ok(!(await t.state()).windows.some((w) => w.id === W3), 'the third window closed')
      await h.ev(() => globalThis.__win52.destroy())
    })
  } finally {
    await t.close()
  }
}

await part('U1', 'a pop-up that refused a background unload late still closes when it closes itself', async () => {
  const saved = process.env.SWYR_TAB_UNLOAD_MS
  process.env.SWYR_TAB_UNLOAD_MS = '1500'
  const t = await launch({}).finally(() => {
    if (saved === undefined) delete process.env.SWYR_TAB_UNLOAD_MS
    else process.env.SWYR_TAB_UNLOAD_MS = saved
  })
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const opener = await h.open(A('/opener'))
    await until(async () => {
      await h.click(A('/opener'))
      await sleep(600)
      return (await t.state()).items.some((i) => i.url === A('/late'))
    }, 10000, 'the pop-up to open')
    const s = await t.waitFor((x) => x.items.find((i) => i.url === A('/late'))?.title === 'late', 'the pop-up')
    const id = s.items.find((i) => i.url === A('/late')).id
    // clicked, so it may object
    await sleep(300)
    await h.click(A('/late'))
    await t.dispatch('tab.activate', { id: opener })
    // unloaded in the background: it answers after the 3 s swyr waits, and stays (selected meanwhile, so that it is not
    // unloaded again)
    await until(() => log.includes('/began'), 20000, 'the unload')
    await sleep(3400)
    await t.dispatch('tab.activate', { id })
    await until(() => h.ev(() => globalThis.__swyrLeaveTest.log.some((x) => x.url.endsWith('/late'))), 20000, 'its late objection')
    await sleep(300)
    assert.equal(await h.js(A('/late'), 'once'), false, 'the page is still there')
    await h.js(A('/late'), 'setTimeout(() => window.close(), 0); 1', true)
    await until(() => h.js(A('/late'), '1').then((v) => v === '__gone__', () => false), 6000, 'the page closed')
    await sleep(700)
    assert.ok(!(await t.state()).items.some((i) => i.id === id), 'its tab is still in the sidebar')
  } finally {
    await t.close()
  }
})

await part('F1', 'an urgent quit while the question is up keeps the front window and its tab', async () => {
  const dir = tmpDir('swyr-win52-f1-')
  const t = await launch({ userData: dir })
  const h = bind(t)
  let front
  let unsaved
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const W1 = (await t.state()).windows[0].id
    unsaved = await h.open(A('/unsaved?f1'), W1)
    await h.type(A('/unsaved?f1'))
    const other = await h.open(A('/f1-other'), W1)
    const W2 = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.some((w) => w.id === W2), 'the second window')
    front = await h.open(A('/f1-front'), W2)
    // (a hidden window never takes focus: its event stands in for the person switching to it)
    const focus = (id) => h.ev(({ BaseWindow }, w) => void BaseWindow.fromId(w).emit('focus'), id)
    await focus(W2)
    await h.answers(['none'])
    await h.ev(({ app }) => void setTimeout(() => app.quit(), 0))
    await until(h.asking, 6000, 'the question')
    await focus(W1)
    assert.equal((await t.state()).windows.find((w) => w.id === W1).activeItemId, unsaved, 'the question shows its tab')
    await h.ev(({ powerMonitor }) => void setTimeout(() => powerMonitor.emit('shutdown'), 0))
    await until(() => t.exit, 14000, 'the app to end')
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).settings.windows
    assert.deepEqual(saved.map((w) => w.activeItemId), [front, other], `saved front window first (the page that asked is ${unsaved})`)
  } finally {
    await t.close()
  }
})

for (const res of hanging) res.destroy()
for (const s of [server, files, suggest]) {
  s.close()
  s.closeAllConnections()
}
if (failed.length) {
  console.log('win52: FAILED', failed.join(', '))
  process.exit(1)
}
console.log('win52: all parts passed')
process.exit(0)
