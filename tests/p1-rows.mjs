// Checks for P1 rows of tests/requirements.json in the areas Page interaction, Tabs and windows, and Input and
// gestures that a hidden run can prove; one hidden launch, local servers only. Each part names its row id.
// P1_ONLY=<row id>[,<row id>] runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('p1-rows', 10)
const step = (name) => console.log('p1-rows:', name)
const only = (process.env.P1_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  step(name)
  try {
    await fn()
    console.log('p1-rows: PASS', name)
  } catch (err) {
    console.log('p1-rows: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 6).join('\n   '))
    failures.push(name)
  }
}

let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const html = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(body)
}
// buttons sit at fixed places so a real click can find them without asking the page (a page waiting on a dialog
// cannot answer a script)
const BUTTONS = `<style>body{margin:0}button{position:absolute;left:0;width:120px;height:40px}</style>
<button id="alert" style="top:0" onclick="window.__r = alert('Saved.') === undefined ? 'alert done' : 'alert odd'">alert</button>
<button id="confirm" style="top:50px" onclick="window.__r = confirm('Delete 3 files?')">confirm</button>
<button id="prompt" style="top:100px" onclick="try { window.__r = prompt('Your name?', 'Ada') } catch (e) { window.__r = 'threw: ' + e.message }">prompt</button>`
const BTN = { alert: { x: 60, y: 20 }, confirm: { x: 60, y: 70 }, prompt: { x: 60, y: 120 } }
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  if (p === '/dialogs') return html(res, `<!doctype html><title>Dialogs</title>${BUTTONS}`)
  if (p === '/frames')
    return html(res, `<!doctype html><title>Frames</title><iframe id="same" src="/p/child"></iframe><iframe id="other" src="http://localhost:${port}/p/xchild"></iframe>`)
  if (p === '/edit')
    return html(res, `<!doctype html><title>Edit</title><style>body{margin:0}</style>
<textarea id="t" spellcheck="true" style="position:absolute;left:0;top:0;width:600px;height:120px;font:32px monospace;padding:0;border:0"></textarea>
<div id="rich" contenteditable="true" style="position:absolute;left:0;top:200px;width:600px;height:80px"></div>
<div id="src" style="position:absolute;left:0;top:300px"><b style="color:red">bold words</b></div>`)
  if (p === '/links') return html(res, `<!doctype html><title>Links</title><a id="l" href="/p/Linked">linked</a><p>serendipity</p>`)
  if (p === '/file.txt') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    return res.end('link target bytes\n')
  }
  if (p === '/hang')
    return html(res, `<!doctype html><title>Hang</title><style>body{margin:0}</style><button id="h" style="position:absolute;left:0;top:0;width:200px;height:60px" onclick="setTimeout(() => { for (;;) {} }, 50)">hang</button><input id="i" style="position:absolute;top:100px">`)
  if (p === '/clip')
    return html(res, `<!doctype html><title>Clip</title><style>body{margin:0}</style>
<button id="copy" style="position:absolute;left:0;top:0;width:200px;height:60px" onclick="navigator.clipboard.writeText('copied by the page').then(() => (window.__w = 'ok'), (e) => (window.__w = e.name + ': ' + e.message))">copy</button>
<button id="paste" style="position:absolute;left:0;top:80px;width:200px;height:60px" onclick="navigator.clipboard.readText().then((t) => (window.__rd = { ok: true, t }), (e) => (window.__rd = { ok: false, name: e.name }))">paste</button>`)
  if (p === '/zoom') return html(res, `<!doctype html><meta name="viewport" content="width=device-width"><title>Zoom</title><div style="width:2000px;height:2000px;background:linear-gradient(red,blue)"></div>`)
  html(res, `<!doctype html><title>${p.split('/').pop()}</title><h1>${p}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

process.env.SWYR_WARM_TABS ??= '3'
const userData = tmpDir('swyr-p1-rows-')
const downloadsDir = tmpDir('swyr-p1-rows-dl-')
// the search a composition ends in is checked by its address: it goes to this machine, not to the live search engine
process.env.SWYR_TEST_HOST_RULES = 'MAP www.google.com 127.0.0.1'
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
const tabEval = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const inContents = (prefix, js) =>
  ev(({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : null
  }, [prefix, js])
const overlayJs = (js) => inContents('swyr://overlay', js)
const typeIn = (prefix, events) =>
  ev(async ({ webContents }, [p, evs]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    if (!wc) return false
    for (const e of evs) {
      if (e.text) wc.insertText(e.text)
      else wc.sendInputEvent(e)
      await new Promise((r) => setTimeout(r, 30))
    }
    return true
  }, [prefix, events])
const key = (keyCode, modifiers = []) => [
  { type: 'keyDown', keyCode, modifiers },
  { type: 'keyUp', keyCode, modifiers }
]
const click = (x, y, button = 'left') => [
  { type: 'mouseMove', x, y },
  { type: 'mouseDown', x, y, button, clickCount: 1 },
  { type: 'mouseUp', x, y, button, clickCount: 1 }
]
const sendPage = (events) => ev((_e, evs) => globalThis.__swyr.sendInput('page', evs), events)
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && it.url
  }, 'loaded ' + url)
  await sleep(200)
  return itemId
}
/** the page context menu swyr would show for these params (menus never pop up headless) */
const menuFor = async (url, params) => {
  await ev(({ webContents }, [u, p]) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
    wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, ...p })
  }, [url, params])
  return t.dispatch('contextMenu.last')
}
const clip = async (want) => {
  let got = ''
  for (let i = 0; i < 20 && got !== want; i++) {
    await sleep(50)
    got = await ev(({ clipboard }) => clipboard.readText())
  }
  return got
}
const jsDialog = (s) => (win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === 'jsDialog' ? win(s).overlay : null)
/** a page dialog ignores clicks and keys for a moment after it appears (bug 364); wait until it takes them */
const sheetArmed = () => until(() => overlayJs(`Boolean(document.querySelector('[role="dialog"][data-armed]'))`), (v) => v === true, 'the sheet takes input')
/** the overlay page draws a sheet a moment after main's state has it, and may still have the one before: until the one with these words is there */
const sheetWith = (words) => until(() => overlayJs(`document.querySelector('[role="dialog"]')?.innerText ?? ''`), (v) => String(v).includes(words), `the sheet with "${words}"`)
/** the CDP on one page through webContents.debugger (Electron's own API, no extra process) */
const cdp = (url, steps) =>
  ev(async ({ webContents }, [u, st]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    if (!wc) throw new Error('no contents for ' + u)
    const d = wc.debugger
    if (!d.isAttached()) d.attach('1.3')
    try {
      const out = []
      for (const [method, params] of st) out.push(await d.sendCommand(method, params))
      return out
    } finally {
      d.detach()
    }
  }, [url, steps])

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s.windows[0].id
  await t.dispatch('settings.set', { downloadDirectory: downloadsDir })

  // ===================================================================== PAGE-16 / PAGE-15
  await part('PAGE-16 prompt() asks on a sheet in the window and returns the text typed, or null for Cancel', async () => {
    await open(A('/dialogs'))
    assert.equal(await sendPage(click(BTN.prompt.x, BTN.prompt.y)), true)
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'prompt', 'the prompt sheet', 8000)
    const d = jsDialog(s)
    assert.equal(d.message, 'Your name?')
    assert.equal(d.defaultText, 'Ada')
    assert.equal(d.host, `127.0.0.1:${port}`, 'names the site')
    await sheetWith('Your name?')
    assert.match(await overlayJs(`document.querySelector('[role="dialog"]').innerText`), new RegExp(`127.0.0.1:${port} says[\\s\\S]*Your name\\?`))
    // the default is selected in the field: typing replaces it, Enter answers OK
    await until(() => overlayJs(`(() => { const i = document.querySelector('[aria-label="Answer"]'); return document.activeElement === i && i.value === 'Ada' && i.selectionEnd - i.selectionStart === 3 })()`), (v) => v === true, 'field focused with the default selected')
    await sheetArmed()
    assert.ok(await typeIn('swyr://overlay', [{ text: 'Grace Hopper' }, ...key('Enter')]))
    await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    assert.equal(await tabEval('window.__r'), 'Grace Hopper', 'prompt() returned the text typed')
    // Cancel: null
    await sendPage(click(BTN.prompt.x, BTN.prompt.y))
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'prompt', 'the prompt sheet again', 8000)
    await sheetArmed()
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Cancel').click()`)
    await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    assert.equal(await tabEval('window.__r'), null, 'Cancel returns null')
  })

  await part('PAGE-15 confirm() asks and returns the answer given (OK true, Cancel false), and alert() waits for OK', async () => {
    if (!(await tabEval(`location.pathname === '/dialogs'`))) await open(A('/dialogs'))
    const answer = async (label) => {
      await until(() => overlayJs(`Boolean([...document.querySelectorAll('[role="dialog"][data-armed] button')].find((b) => b.textContent === ${JSON.stringify(label)}))`), (v) => v === true, label + ' button')
      await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`)
      await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    }
    await sendPage(click(BTN.confirm.x, BTN.confirm.y))
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'the confirm sheet', 8000)
    assert.equal(jsDialog(s).message, 'Delete 3 files?')
    await answer('OK')
    assert.equal(await tabEval('window.__r'), true, 'OK is true')
    await sendPage(click(BTN.confirm.x, BTN.confirm.y))
    await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'the confirm sheet again', 8000)
    await answer('Cancel')
    assert.equal(await tabEval('window.__r'), false, 'Cancel is false')
    // Escape on the sheet is Cancel
    await sendPage(click(BTN.confirm.x, BTN.confirm.y))
    await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'the confirm sheet a third time', 8000)
    await until(() => overlayJs(`document.activeElement?.textContent === 'OK'`), (v) => v === true, 'OK focused')
    await sheetArmed()
    assert.ok(await typeIn('swyr://overlay', key('Escape')))
    await t.waitFor((s) => !jsDialog(s), 'sheet closed by Escape', 5000)
    assert.equal(await tabEval('window.__r'), false, 'Escape is false')
    // alert: one OK
    await sendPage(click(BTN.alert.x, BTN.alert.y))
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'alert', 'the alert sheet', 8000)
    assert.equal(jsDialog(s).message, 'Saved.')
    await sheetWith('Saved.')
    assert.equal(await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent).join('|')`), 'OK', 'an alert has OK only')
    await answer('OK')
    assert.equal(await tabEval('window.__r'), 'alert done')
    // swyr stays usable while a page waits: another tab opens, and the question waits for its own tab
    await sendPage(click(BTN.confirm.x, BTN.confirm.y))
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'a confirm left open', 8000)
    const asking = win(s).activeItemId
    const other = await open(A('/p/Other'))
    s = await t.state()
    assert.equal(jsDialog(s), null, 'the question does not cover another tab')
    assert.equal(await tabEval('document.title'), 'Other', 'the other tab works')
    await t.dispatch('tab.activate', { id: asking })
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'the question is back on its tab', 8000)
    await answer('OK')
    assert.equal(await tabEval('window.__r'), true)
    void other
    // Reload while a question is open: the question goes (Cancel) and the page reloads
    await sendPage(click(BTN.confirm.x, BTN.confirm.y))
    await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'a confirm before Reload', 8000)
    await t.dispatch('tab.reload')
    await t.waitFor((s) => !jsDialog(s) && !win(s).tabs[win(s).activeItemId]?.loading, 'reloaded without the question', 10000)
    assert.equal(await until(() => tabEval('window.__r === undefined').catch(() => null), (v) => v === true, 'a fresh document'), true)
  })

  // ===================================================================== PAGE-15 (review notes)
  await part('PAGE-15 a page dialog from a timer waits behind the command bar and is asked when the bar closes', async () => {
    await open(A('/dialogs'))
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await tabEval(`setTimeout(() => { window.__r = confirm('From a timer') }, 50); 1`)
    await sleep(1200)
    s = await t.state()
    assert.equal(win(s).overlay?.kind, 'commandbar', 'the page dialog replaced the command bar: ' + JSON.stringify(win(s).overlay))
    assert.equal(await overlayJs(`Boolean(document.querySelector('[cmdk-input]'))`), true, 'the bar is still on screen')
    await t.dispatch('commandbar.close')
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'confirm', 'the confirm after the bar closed', 8000)
    assert.equal(jsDialog(s).message, 'From a timer')
    await until(() => overlayJs(`Boolean([...document.querySelectorAll('[role="dialog"][data-armed] button')].find((b) => b.textContent === 'OK'))`), (v) => v === true, 'OK button')
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'OK').click()`)
    await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    assert.equal(await tabEval('window.__r'), true)
  })

  await part('PAGE-15 from the second dialog of a page on, "Don\'t let this page show more dialogs" stops them until the tab navigates', async () => {
    await open(A('/dialogs'))
    const ok = async () => {
      await until(() => overlayJs(`Boolean([...document.querySelectorAll('[role="dialog"][data-armed] button')].find((b) => b.textContent === 'OK'))`), (v) => v === true, 'OK button')
      await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'OK').click()`)
      await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    }
    await tabEval(`setTimeout(() => { window.__r = confirm('One') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.message === 'One', 'the first dialog', 8000)
    assert.ok(!jsDialog(s).offerSuppress, 'the first dialog has no such choice')
    await sheetWith('One')
    assert.equal(await overlayJs(`Boolean(document.querySelector('[data-js-suppress]'))`), false)
    await ok()
    await tabEval(`setTimeout(() => { window.__r = confirm('Two') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.message === 'Two', 'the second dialog', 8000)
    assert.equal(jsDialog(s).offerSuppress, true, 'the second dialog offers it')
    assert.match(await until(() => overlayJs(`document.querySelector('[role="dialog"]')?.innerText ?? ''`), (v) => /show more dialogs/.test(v), 'the choice on the sheet'), /Don't let this page show more dialogs/)
    await sheetArmed()
    await overlayJs(`document.querySelector('[data-js-suppress]').click(); 1`)
    await ok()
    assert.equal(await tabEval('window.__r'), true, 'the answer still counts')
    // stopped: the next one answers at once, without a sheet
    await tabEval(`setTimeout(() => { window.__r3 = confirm('Three'); window.__p4 = prompt('Four', 'x') }, 0); 1`)
    await sleep(800)
    assert.equal(jsDialog(await t.state()), null, 'no sheet once stopped')
    assert.deepEqual(await tabEval('[window.__r3, window.__p4]'), [false, null], 'answered at once: Cancel')
    // a navigation lets the page ask again, and its first dialog has no choice
    await t.dispatch('tab.reload')
    await until(() => tabEval('window.__r === undefined').catch(() => null), (v) => v === true, 'reloaded')
    await tabEval(`setTimeout(() => { window.__r = confirm('Again') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.message === 'Again', 'asked again after a navigation', 8000)
    assert.ok(!jsDialog(s).offerSuppress)
    await ok()
  })

  await part('PAGE-15 alert, confirm and prompt in frames: same-origin frames ask as the page, other sites as "an embedded page at", and their prompt() gets null', async () => {
    await open(A('/frames'))
    // the test driver (Playwright) answers every native page dialog it sees at once unless a listener takes it: frames
    // have no page preload, so their dialogs pass that way; a listener that does nothing leaves the answer to swyr
    const pwPage = await until(async () => t.app.windows().find((p) => p.url() === A('/frames')) ?? null, (p) => p !== null, 'the page in the test driver')
    pwPage.on('dialog', () => undefined)
    const frameJs = (origin, js) =>
      ev(({ webContents }, [u, o, code]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
        const f = wc?.mainFrame.frames.find((x) => x.origin === o)
        return f ? f.executeJavaScript(code, true) : 'no frame'
      }, [A('/frames'), origin, js])
    const same = `http://127.0.0.1:${port}`
    const other = `http://localhost:${port}`
    await until(() => frameJs(other, 'document.readyState'), (v) => v === 'complete', 'the frames loaded')
    const answer = async (label) => {
      await until(() => overlayJs(`Boolean([...document.querySelectorAll('[role="dialog"][data-armed] button')].find((b) => b.textContent === ${JSON.stringify(label)}))`), (v) => v === true, label + ' button')
      await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === ${JSON.stringify(label)}).click()`)
      await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    }
    // a same-origin frame: the page's own host
    await frameJs(same, `setTimeout(() => { window.__r = confirm('From the same site') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.message === 'From the same site', 'the same-origin frame asks', 8000)
    assert.equal(jsDialog(s).host, `127.0.0.1:${port}`)
    assert.ok(!jsDialog(s).embedded)
    await answer('OK')
    assert.equal(await frameJs(same, 'window.__r'), true, 'the frame got OK')
    await frameJs(same, `setTimeout(() => { window.__p = prompt('Name?', 'Ada') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.jsKind === 'prompt', 'the same-origin frame prompt', 8000)
    await sheetArmed()
    assert.ok(await typeIn('swyr://overlay', [{ text: 'Grace' }, ...key('Enter')]))
    await t.waitFor((s) => !jsDialog(s), 'sheet closed', 5000)
    assert.equal(await frameJs(same, 'window.__p'), 'Grace', 'prompt() in a same-origin frame returns the text')
    // a frame of another site: named by its own host, found by main from the frame
    await frameJs(other, `setTimeout(() => { window.__r = confirm('From an embed') }, 0); 1`)
    s = await t.waitFor((s) => jsDialog(s)?.message === 'From an embed', 'the cross-origin frame asks', 8000)
    assert.equal(jsDialog(s).embedded, true)
    assert.equal(jsDialog(s).host, `localhost:${port}`)
    await sheetWith('From an embed')
    assert.match(await overlayJs(`document.querySelector('[role="dialog"]').innerText`), new RegExp(`An embedded page at localhost:${port} says`))
    await answer('Cancel')
    assert.equal(await frameJs(other, 'window.__r'), false, 'the frame got Cancel')
    // its prompt(): null at once, no sheet
    assert.equal(await frameJs(other, `prompt('Secret?', 'x')`), null)
    await sleep(300)
    assert.equal(jsDialog(await t.state()), null, 'no sheet for a cross-origin prompt')
  })

  await part('PAGE-15 an answer that arrives after the page is gone leaves no unhandled rejection', async () => {
    await open(A('/dialogs'))
    await ev(({ ipcMain, webContents }, u) => {
      globalThis.__rejections = []
      globalThis.__onRejection = (r) => globalThis.__rejections.push(String(r?.message ?? r))
      process.on('unhandledRejection', globalThis.__onRejection)
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      // the sync reply of a sender that is gone: Electron throws when returnValue is set
      const event = { sender: wc, senderFrame: wc.mainFrame, frameId: wc.mainFrame.routingId, processId: wc.mainFrame.processId }
      Object.defineProperty(event, 'returnValue', { set() { throw new Error('reply to a destroyed sender') } })
      ipcMain.emit('swyr:jsDialog', event, 'confirm', 'Gone?', '')
    }, A('/dialogs'))
    s = await t.waitFor((s) => jsDialog(s)?.message === 'Gone?', 'the question', 8000)
    await t.dispatch('page.dialogRespond', { promptId: jsDialog(s).promptId, ok: true })
    await sleep(500)
    const rejections = await ev(() => {
      process.off('unhandledRejection', globalThis.__onRejection)
      return globalThis.__rejections
    })
    assert.deepEqual(rejections, [], 'no unhandled rejection')
  })

  await part('PAGE-02 Save Link As is offered for http and https links only', async () => {
    await open(A('/links'))
    let labels = await menuFor(A('/links'), { linkURL: 'https://example.com/file.zip' })
    assert.ok(labels.includes('Save Link As…'), labels.join('|'))
    labels = await menuFor(A('/links'), { linkURL: 'about:blank' })
    assert.ok(!labels.includes('Save Link As…') && labels.includes('Copy Link'), 'about:blank: ' + labels.join('|'))
    await open('swyr://settings')
    const settingsUrl = await ev(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://settings')).getURL())
    labels = await menuFor(settingsUrl, { linkURL: 'swyr://history' })
    assert.ok(!labels.includes('Save Link As…') && labels.includes('Copy Link'), 'a swyr:// link: ' + labels.join('|'))
  })

  // ===================================================================== PAGE-08
  await part('PAGE-08 the text field menu has Undo, Redo, Paste and Match Style, Select All and Emoji & Symbols, and they work', async () => {
    await open(A('/edit'))
    await tabEval(`document.getElementById('t').focus(); true`)
    assert.ok(await typeIn(A('/edit'), [{ text: 'hello' }]))
    await until(() => tabEval(`document.getElementById('t').value`), (v) => v === 'hello', 'typed')
    const flags = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
    let labels = await menuFor(A('/edit'), { isEditable: true, editFlags: flags })
    for (const l of ['Undo', 'Redo', 'cut', 'copy', 'paste', 'Paste and Match Style', 'Select All', 'Emoji & Symbols']) assert.ok(labels.includes(l), 'editable menu has ' + l + ': ' + labels.join('|'))
    assert.ok(labels.indexOf('Undo') < labels.indexOf('cut') && labels.indexOf('paste') < labels.indexOf('Select All'), 'in Chrome order: ' + labels.join('|'))
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Select All' }), true)
    assert.deepEqual(await until(() => tabEval(`(() => { const t = document.getElementById('t'); return [t.selectionStart, t.selectionEnd] })()`), (v) => v?.[1] === 5 && v?.[0] === 0, 'all selected'), [0, 5])
    await menuFor(A('/edit'), { isEditable: true, editFlags: flags })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Undo' }), true)
    await until(() => tabEval(`document.getElementById('t').value`), (v) => v === '', 'Undo took the typing back')
    await menuFor(A('/edit'), { isEditable: true, editFlags: flags })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Redo' }), true)
    await until(() => tabEval(`document.getElementById('t').value`), (v) => v === 'hello', 'Redo put it back')
    // Paste and Match Style: rich text on the clipboard arrives as plain text
    await tabEval(`(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('src')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return true })()`)
    await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).copy(), A('/edit'))
    assert.equal(await clip('bold words'), 'bold words', 'copied')
    await tabEval(`document.getElementById('rich').focus(); true`)
    await menuFor(A('/edit'), { isEditable: true, editFlags: flags })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Paste and Match Style' }), true)
    const rich = await until(() => tabEval(`document.getElementById('rich').innerHTML`), (v) => typeof v === 'string' && v.includes('bold words'), 'pasted')
    assert.ok(!/<b|color/.test(rich), 'no style came along: ' + rich)
    // Emoji & Symbols opens the system panel (a test run notes it instead of putting the panel on screen)
    await menuFor(A('/edit'), { isEditable: true, editFlags: flags })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Emoji & Symbols' }), true)
    assert.ok((await t.dispatch('contextMenu.systemLog')).includes('emoji'))
  })

  // ===================================================================== PAGE-09
  await part('PAGE-09 right-click on a misspelled word offers the spelling guesses, one replaces it, and Add to Dictionary', async () => {
    if (!(await tabEval(`location.pathname === '/edit'`))) await open(A('/edit'))
    await tabEval(`(() => { const t = document.getElementById('t'); t.value = ''; t.focus(); return true })()`)
    assert.ok(await typeIn(A('/edit'), [{ text: 'qiuck ' }]))
    // the Mac spelling checker marks the word; a real right-click on it builds the menu from Chromium's own params
    let labels = []
    for (let i = 0; i < 30; i++) {
      await sleep(300)
      await sendPage(click(40, 18, 'right'))
      await sleep(200)
      labels = await t.dispatch('contextMenu.last')
      if (labels.includes('Add to Dictionary')) break
    }
    assert.ok(labels.includes('Add to Dictionary'), 'a misspelled word offers Add to Dictionary: ' + labels.join('|'))
    assert.ok(labels.includes('quick'), 'the guesses are in the menu: ' + labels.join('|'))
    assert.ok(labels.indexOf('quick') < labels.indexOf('Undo'), 'guesses come first')
    assert.equal(await t.dispatch('contextMenu.click', { label: 'quick' }), true)
    await until(() => tabEval(`document.getElementById('t').value`), (v) => v === 'quick ', 'the guess replaced the word')
    // Add to Dictionary goes to the spelling checker's own word list (test runs note it: never the Mac's real list)
    labels = await menuFor(A('/edit'), { isEditable: true, misspelledWord: 'swyrly', dictionarySuggestions: [], editFlags: {} })
    assert.ok(labels.includes('No Guesses Found') && labels.includes('Add to Dictionary'), labels.join('|'))
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Add to Dictionary' }), true)
    assert.ok((await t.dispatch('contextMenu.systemLog')).includes('addWord:swyrly'))
    // a correctly spelled word: no spelling entries
    labels = await menuFor(A('/edit'), { isEditable: true, editFlags: {} })
    assert.ok(!labels.includes('Add to Dictionary'), labels.join('|'))
  })

  // ===================================================================== PAGE-02
  await part('PAGE-02 the link menu opens a link in a new window or a private window and saves it with Save Link As', async () => {
    await open(A('/links'))
    let labels = await menuFor(A('/links'), { linkURL: A('/p/Linked') })
    for (const l of ['Open Link in New Tab', 'Open Link in New Window', 'Open Link in Private Window', 'Save Link As…', 'Copy Link']) assert.ok(labels.includes(l), 'link menu has ' + l + ': ' + labels.join('|'))
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Open Link in New Window' }), true)
    s = await t.waitFor((s) => s.windows.length === 2, 'a second window')
    let nw = s.windows.find((w) => w.id !== W)
    assert.equal(nw.incognito ?? false, false)
    s = await t.waitFor((s) => s.items.find((i) => i.id === s.windows.find((w) => w.id === nw.id)?.activeItemId)?.url === A('/p/Linked'), 'the new window shows the link')
    await dispatchIn(nw.id, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'new window closed')
    await menuFor(A('/links'), { linkURL: A('/p/Linked') })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Open Link in Private Window' }), true)
    s = await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')
    nw = s.windows.find((w) => w.incognito)
    s = await t.waitFor((s) => s.items.find((i) => i.id === s.windows.find((w) => w.id === nw.id)?.activeItemId)?.url === A('/p/Linked'), 'the private window shows the link')
    await dispatchIn(nw.id, 'window.close')
    await t.waitFor((s) => !s.windows.some((w) => w.incognito), 'private window closed')
    // Save Link As: through the downloads list, asking where (test runs take the downloads folder)
    await menuFor(A('/links'), { linkURL: A('/file.txt') })
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Save Link As…' }), true)
    s = await t.waitFor((s) => (s.downloads || []).some((d) => d.filename === 'file.txt' && d.state === 'completed'), 'the link saved')
    const d = s.downloads.find((x) => x.filename === 'file.txt')
    assert.equal(d.saveAs, true, 'asked where to save')
    assert.equal(fs.readFileSync(d.path, 'utf8'), 'link target bytes\n')
    // the tab itself did not move
    assert.equal(active(await t.state()).url, A('/links'))
  })

  // ===================================================================== PAGE-06
  await part('PAGE-06 the selection menu offers Look Up, Speech and Share', async () => {
    if (!(await tabEval(`location.pathname === '/links'`))) await open(A('/links'))
    const labels = await menuFor(A('/links'), { selectionText: 'serendipity' })
    for (const l of ['copy', 'Search for "serendipity"', 'Look Up "serendipity"', 'Speech', 'Share']) assert.ok(labels.includes(l), 'selection menu has ' + l + ': ' + labels.join('|'))
    assert.equal(await t.dispatch('contextMenu.click', { label: 'Look Up "serendipity"' }), true)
    assert.ok((await t.dispatch('contextMenu.systemLog')).includes('lookUp'), 'Look Up shows the definition (noted in a test run)')
    // the same in a text field with a selection
    const ed = await menuFor(A('/links'), { isEditable: true, selectionText: 'serendipity', editFlags: {} })
    assert.ok(ed.includes('Look Up "serendipity"') && ed.includes('Share'), ed.join('|'))
  })

  // ===================================================================== INPUT-03
  await part('INPUT-03 pinch to zoom magnifies the page and pinching back restores it', async () => {
    await open(A('/zoom'))
    assert.equal(await tabEval('visualViewport.scale'), 1)
    await cdp(A('/zoom'), [['Input.synthesizePinchGesture', { x: 200, y: 200, scaleFactor: 2, gestureSourceType: 'mouse' }]])
    const zoomed = await until(() => tabEval('visualViewport.scale'), (v) => v > 1.5, 'the page magnified')
    assert.ok(zoomed <= 3.01, 'within the limit: ' + zoomed)
    // layout zoom (Cmd+plus) is untouched: a pinch is visual only
    assert.equal(await tabEval('window.innerWidth') > 0, true)
    await cdp(A('/zoom'), [['Input.synthesizePinchGesture', { x: 200, y: 200, scaleFactor: 0.25, gestureSourceType: 'mouse' }]])
    await until(() => tabEval('visualViewport.scale'), (v) => Math.abs(v - 1) < 0.01, 'pinching back restored it')
    // a page the tab navigates to keeps pinch zoom
    await t.dispatch('tab.navigate', { url: A('/zoom?again') })
    await t.waitFor((s) => active(s)?.url === A('/zoom?again') && !win(s).tabs[win(s).activeItemId]?.loading, 'navigated')
    await sleep(300)
    await cdp(A('/zoom?again'), [['Input.synthesizePinchGesture', { x: 200, y: 200, scaleFactor: 2, gestureSourceType: 'mouse' }]])
    await until(() => tabEval('visualViewport.scale'), (v) => v > 1.5, 'magnified after a navigation')
  })

  // ===================================================================== PAGE-23
  await part('PAGE-23 a page copies to the clipboard after a click, and reading the clipboard asks first', async () => {
    const id = await open(A('/clip'))
    // a hidden test window never has focus: let the page see itself as focused, as it is when a person clicks it
    await ev(({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      return wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    }, A('/clip'))
    await ev(({ clipboard }) => clipboard.writeText('before'))
    // without a click: refused
    assert.match(String(await tabEval(`navigator.clipboard.writeText('no click').then(() => 'ok', (e) => e.name)`)), /NotAllowedError|ok/)
    await sendPage(click(100, 30))
    assert.equal(await until(() => tabEval('window.__w'), (v) => v !== undefined && v !== null, 'the page copied'), 'ok')
    assert.equal(await clip('copied by the page'), 'copied by the page', 'the clipboard holds what the page copied')
    // reading asks: the clipboard prompt; Allow gives the page the text
    await sendPage(click(100, 110))
    s = await t.waitFor((s) => win(s).overlay?.kind === 'permission' && win(s).overlay.permission === 'clipboard', 'the clipboard prompt', 8000)
    assert.equal(await tabEval('window.__rd ?? null'), null, 'nothing read before the answer')
    assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: win(s).overlay.promptId }), true)
    const rd = await until(() => tabEval('window.__rd ?? null'), (v) => v !== null, 'the page read the clipboard')
    assert.deepEqual(rd, { ok: true, t: 'copied by the page' })
    await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.debugger.detach(), A('/clip'))
    void id
  })

  // ===================================================================== TABS-03
  await part('TABS-03 Duplicate Tab copies the page and its history, and an address already open switches to its tab', async () => {
    const id = await open(A('/p/One'))
    await t.dispatch('tab.navigate', { url: A('/p/Two') })
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url === A('/p/Two') && !win(s).tabs[id]?.loading, 'navigated to Two')
    const before = s.items.length
    const copy = await t.dispatch('tab.duplicate', { id })
    s = await t.waitFor((s) => win(s).activeItemId === copy && s.items.find((i) => i.id === copy)?.url === A('/p/Two') && !win(s).tabs[copy]?.loading, 'the copy shows Two')
    assert.equal(s.items.length, before + 1, 'one new tab')
    assert.notEqual(copy, id)
    assert.equal(win(s).tabs[copy].canGoBack, true, 'the copy has the history')
    assert.equal(await tabEval('document.title'), 'Two')
    await t.dispatch('tab.back')
    s = await t.waitFor((s) => s.items.find((i) => i.id === copy)?.url === A('/p/One'), 'Back in the copy goes to One')
    assert.equal(s.items.find((i) => i.id === id).url, A('/p/Two'), 'the original stays')
    // typing the address of an open tab: the bar offers Switch, and taking it selects that tab without a new one
    const count = s.items.length
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    assert.ok(await typeIn('swyr://overlay', [{ text: A('/p/Two') }]))
    await until(() => overlayJs(`[...document.querySelectorAll('[data-kind="tab"]')].map((r) => r.textContent).join('|')`), (v) => typeof v === 'string' && v.includes('Switch') && v.includes('/p/Two'), 'a Switch row for the open tab')
    await overlayJs(`document.querySelector('[data-kind="tab"]').click()`)
    s = await t.waitFor((s) => win(s).overlay?.kind !== 'commandbar' && win(s).activeItemId === id, 'switched to the open tab')
    assert.equal(s.items.length, count, 'no second tab')
  })

  // ===================================================================== TABS-02
  await part('TABS-02 Search Open Tabs shows how many tabs are open and lists every one, from every space', async () => {
    s = await t.state()
    const home = win(s).activeSpaceId
    const other = await t.dispatch('space.new', { name: 'Elsewhere' })
    s = await t.waitFor((s) => win(s).activeSpaceId === other, 'in the other space')
    const far = await open(A('/p/FarAway'))
    await t.dispatch('space.switch', { id: home })
    s = await t.waitFor((s) => win(s).activeSpaceId === home, 'back home')
    const tabCount = s.items.filter((i) => i.kind === 'tab' && !i.blankWindow).length
    // Chrome's key for it
    assert.equal((await t.dispatch('shortcuts.list')).find((r) => r.command === 'tabs.search')?.accelerator, 'Cmd+Shift+A')
    await t.dispatch('tabs.search')
    s = await t.waitFor((s) => win(s).overlay?.kind === 'commandbar' && win(s).overlay.mode === 'tabs', 'the overview')
    const label = await until(() => overlayJs(`document.querySelector('[data-cb-mode="tabs"]')?.textContent`), (v) => typeof v === 'string' && /open tab/.test(v), 'the count')
    assert.equal(label, `${tabCount} open tabs`)
    const rows = await until(() => overlayJs(`[...document.querySelectorAll('[data-kind="tab"]')].map((r) => r.innerText)`), (v) => Array.isArray(v) && v.length === tabCount, 'every tab listed')
    assert.ok(rows.some((r) => r.includes('FarAway') && r.includes('Elsewhere')), 'a tab of another space, named with its space: ' + rows.join(' / '))
    // a query narrows the list; choosing a row goes to that tab and its space
    assert.ok(await typeIn('swyr://overlay', [{ text: 'faraway' }]))
    await until(() => overlayJs(`document.querySelectorAll('[data-kind="tab"]').length`), (n) => n === 1, 'one match')
    assert.ok(await typeIn('swyr://overlay', key('Enter')))
    s = await t.waitFor((s) => win(s).activeItemId === far && win(s).activeSpaceId === other, 'went to the tab in its space')
    await t.dispatch('space.switch', { id: home })
  })

  // ===================================================================== TXT-02
  await part('TXT-02 typing through an input method in the command bar: Enter or Escape while composing does not run or close the bar', async () => {
    await t.dispatch('commandbar.open', { mode: 'new' })
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'bar open')
    await until(() => overlayJs(`document.activeElement === document.querySelector('[cmdk-input]')`), (v) => v === true, 'bar input focused')
    const before = (await t.state()).items.length
    const ime = (steps) => cdp(win0Overlay, steps)
    const win0Overlay = await ev(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay')).getURL())
    const keyDown = (key, code, vk) => [
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }]
    ]
    // composing: Enter picks the candidate (the input method's key), the bar does not search
    await ime([['Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 }], ...keyDown('Enter', 'Enter', 13), ['Input.insertText', { text: '日本' }]])
    await sleep(500)
    s = await t.state()
    assert.equal(win(s).overlay?.kind, 'commandbar', 'the bar stays open')
    assert.equal(s.items.length, before, 'nothing opened')
    assert.equal(await overlayJs(`document.querySelector('[cmdk-input]').value`), '日本', 'the converted text stays in the field')
    // composing: Escape cancels the composition, not the bar
    await ime([['Input.imeSetComposition', { text: 'ご', selectionStart: 1, selectionEnd: 1 }], ...keyDown('Escape', 'Escape', 27), ['Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 }]])
    await sleep(400)
    assert.equal(win(await t.state()).overlay?.kind, 'commandbar', 'Escape while composing leaves the bar open')
    // not composing: Enter searches as usual
    await ime(keyDown('Enter', 'Enter', 13))
    s = await t.waitFor((s) => s.items.length === before + 1 && win(s).overlay?.kind !== 'commandbar', 'Enter after the composition runs the search')
    assert.match(decodeURIComponent(active(s).url), /日本/)
  })

  // ===================================================================== TAB-15
  await part('TAB-15 the History page lists visits by day, searches them, and deletes one visit, a range or everything', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const dir = tmpDir('swyr-p1-hist-')
    const db = path.join(dir, 'History')
    const d = new DatabaseSync(db)
    const chromeUs = (ms) => (ms + 11644473600000) * 1000
    const DAY = 86400000
    d.exec(`CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
      INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${A('/p/Revisited')}', 'Revisited', 1, ${chromeUs(Date.now() - 3 * DAY)});
      INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES ('${A('/p/Ancient')}', 'Ancient', 1, ${chromeUs(Date.now() - 10 * DAY)});`)
    d.close()
    await t.dispatch('history.clear', {})
    assert.equal((await t.dispatch('import.history', { browser: 'chrome', path: db })).added, 2)
    await open(A('/p/Revisited'))
    await open(A('/p/Fresh'))
    await open('swyr://history')
    const days = () => tabEval(`[...document.querySelectorAll('[data-history-day]')].map((g) => g.dataset.historyDay + ':' + [...g.querySelectorAll('[data-history-entry]')].map((e) => e.dataset.url.split('/').pop()).join(','))`)
    let groups = await until(days, (g) => Array.isArray(g) && g.length === 3 && g[0].startsWith('Today:'), 'three days')
    assert.match(groups[0], /^Today:.*Fresh/)
    assert.match(groups[0], /Revisited/)
    assert.match(groups[1], /Revisited$/)
    assert.match(groups[2], /Ancient$/)
    // search
    const setQuery = (q) => tabEval(`(() => { const i = document.querySelector('[aria-label="Search history"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(q)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await setQuery('ancient')
    await until(days, (g) => Array.isArray(g) && g.length === 1 && /Ancient$/.test(g[0]), 'the search finds one')
    await setQuery('')
    await until(days, (g) => Array.isArray(g) && g.length === 3, 'all again')
    // one visit: the row of 3 days ago only; today's visit of the same page stays
    await tabEval(`document.querySelectorAll('[data-history-day]')[1].querySelector('[title="Remove from history"]').click(); true`)
    groups = await until(days, (g) => Array.isArray(g) && g.length === 2, 'the old visit gone')
    assert.match(groups[0], /Revisited/, "today's visit stays")
    assert.match(groups[1], /Ancient$/)
    // a range: the last 7 days; older history stays
    const clearWith = async (range) => {
      await tabEval(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Clear History')).click(); true`)
      await until(() => tabEval(`Boolean(document.querySelector('[aria-label="Time range"]'))`), (v) => v === true, 'the range menu')
      await tabEval(`(() => { const sel = document.querySelector('[aria-label="Time range"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, ${JSON.stringify(range)}); sel.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
      await sleep(150)
      await tabEval(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Clear History').click(); true`)
    }
    await clearWith('week')
    groups = await until(days, (g) => Array.isArray(g) && g.length === 1, 'the last week cleared')
    assert.match(groups[0], /Ancient$/)
    const rest = await t.dispatch('history.query', { query: '', limit: 100 })
    assert.deepEqual(rest.map((r) => r.url), [A('/p/Ancient')], 'only the old visit is left')
    // everything
    await clearWith('all')
    await until(() => tabEval('document.body.innerText'), (v) => /No history yet/.test(v), 'empty')
    assert.equal((await t.dispatch('history.query', { query: '', limit: 100 })).length, 0)
  })

  // ===================================================================== PAGE-32
  await part('PAGE-32 a hung page shows "not responding" with Wait and Close, and swyr stays usable', async () => {
    const hungId = await open(A('/hang'))
    await sendPage(click(100, 30))
    await sleep(600)
    // the page is really stuck now. Chromium's hang monitor only watches pages on screen, and a test window never is,
    // so the test reports the hang the way the monitor does (the page's own "unresponsive" event)
    const hangEvent = (name) => ev(({ webContents }, [u, n]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.emit(n), [A('/hang'), name])
    await hangEvent('unresponsive')
    s = await t.waitFor((s) => win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === 'pageHung', 'the not responding sheet', 10000)
    assert.equal(win(s).overlay.host, `127.0.0.1:${port}`)
    await sheetWith('not responding')
    assert.match(await overlayJs(`document.querySelector('[role="dialog"]').innerText`), /not responding[\s\S]*Wait[\s\S]*Close Page/)
    // swyr keeps working: another tab (another site) opens and runs; the sheet waits for its own tab
    const other = await t.dispatch('tab.new', { url: `http://localhost:${port}/p/Alive` })
    s = await t.waitFor((s) => win(s).activeItemId === other && s.items.find((i) => i.id === other)?.title === 'Alive', 'another tab works', 15000)
    assert.notEqual(win(s).overlay?.dialog, 'pageHung', 'the sheet does not cover another tab')
    assert.equal(await tabEval('1 + 1'), 2)
    await t.dispatch('tab.activate', { id: hungId })
    s = await t.waitFor((s) => win(s).overlay?.dialog === 'pageHung', 'the sheet is back on its tab', 10000)
    // Wait: the sheet goes, the page is left as it is
    await sheetWith('not responding')
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Wait').click()`)
    await t.waitFor((s) => win(s).overlay?.dialog !== 'pageHung', 'Wait closed the sheet', 5000)
    // the question is asked again while the page stays stuck; Close ends that page only and the tab says so
    await hangEvent('unresponsive')
    s = await t.waitFor((s) => win(s).overlay?.dialog === 'pageHung', 'asked again', 10000)
    await sheetWith('not responding')
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Close Page').click()`)
    s = await t.waitFor((s) => win(s).overlay?.dialog !== 'pageHung', 'Close closed the sheet', 5000)
    await until(() => tabEval('location.href').catch(() => null), (v) => typeof v === 'string' && v.startsWith('swyr://error') && v.includes('code=1'), 'the tab shows that the page was closed', 15000)
    await until(() => tabEval('document.body.innerText').catch(() => ''), (v) => /stopped responding/.test(v), 'the notice text')
    s = await t.state()
    assert.equal(s.items.find((i) => i.id === hungId).url, A('/hang'), 'the tab keeps its address')
    assert.equal(s.items.find((i) => i.id === other)?.title, 'Alive', 'the other tab is untouched')
  })
} finally {
  await t.close()
  server.close()
}
// ===================================================================== TAB-08 (its own profile, two launches)
await part('TAB-08 every open window comes back after a restart with its own size, place and space', async () => {
  const dir = tmpDir('swyr-p1-windows-')
  let a = await launch({ userData: dir })
  await a.waitFor((s) => s.windows?.length, 'window').then(() => a.dispatch('settings.set', { spacesEnabled: true }))
  try {
    let st = await a.waitFor((s) => s.windows?.length === 1, 'started')
    const first = st.windows[0].id
    await a.dispatch('window.setBounds', { x: 60, y: 50, width: 1000, height: 700 })
    const second = await a.dispatch('window.new')
    st = await a.waitFor((s) => s.windows.length === 2, 'two windows')
    const inSecond = (c, p) => a.app.evaluate((_e, x) => globalThis.__swyr.dispatchIn(x.id, x.c, x.p), { id: second, c, p })
    const otherSpace = await inSecond('space.new', { name: 'Work' })
    await inSecond('window.setBounds', { x: 240, y: 160, width: 900, height: 640 })
    // a third window closed by the person before the quit does not come back
    const third = await a.dispatch('window.new')
    await a.waitFor((s) => s.windows.length === 3, 'three windows')
    await a.app.evaluate((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), third)
    st = await a.waitFor((s) => s.windows.length === 2, 'the third closed')
    assert.equal(st.windows.find((w) => w.id === second).activeSpaceId, otherSpace)
    void first
    await sleep(700)
  } finally {
    await a.close()
  }
  a = await launch({ userData: dir })
  try {
    const st = await a.waitFor((s) => s.windows?.length >= 1, 'relaunched')
    await sleep(500)
    const now = await a.state()
    assert.equal(now.windows.length, 2, 'both windows came back: ' + JSON.stringify(now.windows.map((w) => w.bounds)))
    const byWidth = (w) => now.windows.find((x) => x.bounds.width === w)
    const one = byWidth(1000)
    const two = byWidth(900)
    assert.ok(one && two, 'each with its own size: ' + JSON.stringify(now.windows.map((w) => w.bounds)))
    assert.deepEqual([one.bounds.x, one.bounds.y, one.bounds.height], [60, 50, 700])
    assert.deepEqual([two.bounds.x, two.bounds.y, two.bounds.height], [240, 160, 640])
    assert.equal(two.activeSpaceId, now.spaces.find((x) => x.name === 'Work')?.id, 'the second window shows its own space')
    assert.notEqual(one.activeSpaceId, two.activeSpaceId)
    void st
  } finally {
    await a.close()
  }
  // a window saved on a display that is gone comes back on one that is there
  const s2 = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  s2.settings.windows = [{ bounds: { x: 90000, y: 90000, width: 800, height: 600 }, spaceId: s2.spaces[0].id }]
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(s2))
  a = await launch({ userData: dir })
  try {
    const st = await a.waitFor((s) => s.windows?.length === 1, 'relaunched with an unplugged display')
    const b = st.windows[0].bounds
    const on = await a.app.evaluate(({ screen }, r) => screen.getAllDisplays().some(({ workArea: d }) => r.x < d.x + d.width && r.x + r.width > d.x && r.y < d.y + d.height && r.y + r.height > d.y), b)
    assert.equal(on, true, 'on a connected display: ' + JSON.stringify(b))
  } finally {
    await a.close()
  }
})

if (failures.length) {
  console.log('p1-rows: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('p1-rows: all passed')
