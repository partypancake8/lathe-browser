// Window UI and built-in pages (BUGS.md rows 700 on), each checked in a hidden launch with a temporary profile and
// local pages only.
//   700  the Rename dialog saves nothing when the page title changed while it was open and the name was left as it was
//   701  the style editor asks before unsaved CSS or JavaScript is left (All styles, closing the tab)
//   702  the Library's Styles list asks before a style is deleted
//   703  a note never loses text typed since its last save to a change made elsewhere
//   704  a mailto: link card on a canvas goes to the mail app; nothing else gets out that way
//   705  history rows open with Enter and are removed with Delete; the remove button shows on focus
//   706  a note link typed as host:port gets http://, and other schemes are refused
//   707  a bad % sequence in a swyr://styles address shows the list
// UI9_ONLY=700[,703] runs only those items; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ui9', 12)
const only = (process.env.UI9_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('ui9:', name)
  try {
    await fn()
    console.log('ui9: PASS', name)
  } catch (err) {
    console.log('ui9: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9-]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Page ${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

/** in a page: set a React-controlled field's value as typing would */
const SET_VALUE = `(el, v) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }`
/** in a page: click the button whose text is exactly t (within the scope selector) */
const clickText = (t, scope = 'body') => `(() => { const b = [...document.querySelectorAll(${JSON.stringify(scope)} + ' button')].find((x) => x.textContent.trim() === ${JSON.stringify(t)}); if (!b) return false; b.click(); return true })()`

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows.find((w) => w.id === W) ?? s.windows[0]
let W = 0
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
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && it.url
  }, 'loaded ' + url)
  await sleep(200)
  return itemId
}
let overlayW = 0
const overlayJs = async (code) => js(overlayW || (overlayW = await until(() => find('swyr://overlay'), Boolean, 'the overlay')), code)
/** real key presses in a page (the page counts them as the person acting): characters typed, or named keys */
const typeIn = (wc, text) => ev(({ webContents }, [i, s]) => { for (const c of s) webContents.fromId(i).sendInputEvent({ type: 'char', keyCode: c }) }, [wc, text])
const pressIn = (wc, key) =>
  ev(({ webContents }, [i, k]) => {
    const w = webContents.fromId(i)
    w.sendInputEvent({ type: 'keyDown', keyCode: k })
    w.sendInputEvent({ type: 'keyUp', keyCode: k })
  }, [wc, key])
const clickIn = (wc, x, y) =>
  ev(({ webContents }, [i, px, py]) => {
    const w = webContents.fromId(i)
    w.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 })
    w.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 })
  }, [wc, x, y])
const leaveLog = () => ev(() => globalThis.__swyr.leaveLog())

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'started')
  W = s0.windows[0].id
  await overlayJs('1')

  await part('700 Save in the Rename dialog writes nothing when the page title changed while it was open', async () => {
    const id = await open(A('/renamed'))
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Page renamed', 'the page title')
    await t.dispatch('tab.favorite', { id })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.section === 'favorites', 'a favorite')
    await t.dispatch('tab.rename', { itemId: id })
    await t.waitFor((s) => win(s).overlay?.dialog === 'rename', 'the Rename dialog')
    await until(() => overlayJs(`document.querySelector('[role="dialog"] input[aria-label="Name"]')?.value ?? null`), (v) => v === 'Page renamed', 'the field')
    // the page changes its title while the dialog is open; the field still shows the old one
    const wc = await find(A('/renamed'))
    await js(wc, `document.title = 'Page title later'; 1`)
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Page title later', 'the new page title')
    await sleep(300)
    assert.equal(await overlayJs(clickText('Save', '[role="dialog"]')), true, 'no Save button')
    await t.waitFor((s) => win(s).overlay?.dialog !== 'rename', 'the dialog closed')
    await sleep(300)
    const it = (await t.state()).items.find((i) => i.id === id)
    assert.equal(it.customTitle ?? null, null, `Save wrote the old title as a custom name: ${it.customTitle}`)
    await t.dispatch('tab.unfavorite', { id }).catch(() => undefined)
    await t.dispatch('tab.close', { id }).catch(() => undefined)
  })

  await part('701 the style editor asks before unsaved changes are left, from All styles and from closing the tab', async () => {
    const style = await t.dispatch('style.save', { hostPattern: 'u701.swyr.test', css: 'p { color: red; }', enabled: true })
    const url = `swyr://styles/${encodeURIComponent(style.id)}`
    const openEditor = async () => {
      const id = await open(url)
      const wc = await waitContents(url)
      await until(() => js(wc, `!!document.querySelector('textarea[aria-label="CSS"]')`), Boolean, 'the CSS field')
      await js(wc, `(() => { const el = document.querySelector('textarea[aria-label="CSS"]'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); return 1 })()`)
      await typeIn(wc, ' x')
      await until(() => js(wc, `document.querySelector('textarea[aria-label="CSS"]').value`), (v) => v?.endsWith(' x'), 'typed CSS')
      return { id, wc }
    }
    // All styles: asked in the page; Keep Editing stays, Leave Without Saving goes
    let { id, wc } = await openEditor()
    assert.equal(await js(wc, clickText('All styles')), true, 'no All styles button')
    await sleep(500)
    assert.ok((await js(wc, 'location.href')).startsWith(url), 'All styles left the unsaved draft without asking')
    assert.equal(await js(wc, `!!document.querySelector('[data-styles-leave]')`), true, 'no question shown')
    await js(wc, clickText('Keep Editing'))
    await sleep(300)
    assert.equal(await js(wc, `document.querySelector('textarea[aria-label="CSS"]').value.endsWith(' x')`), true, 'the draft is gone after Keep Editing')
    await js(wc, clickText('All styles'))
    await until(() => js(wc, `!!document.querySelector('[data-styles-leave]')`), Boolean, 'the question again')
    await js(wc, clickText('Leave Without Saving'))
    await until(() => js(wc, 'location.href'), (h) => h === 'swyr://styles/' || h === 'swyr://styles', 'the list')
    assert.equal(await js(wc, `document.querySelector('h1')?.textContent`), 'Styles')
    await t.dispatch('tab.close', { id })
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'closed')
    // closing the tab: swyr asks; Stay keeps the tab and the draft, Leave closes it
    ;({ id, wc } = await openEditor())
    const n0 = (await leaveLog()).length
    await ev(() => globalThis.__swyr.leaveAnswers(['stay']))
    await t.dispatch('tab.close', { id })
    await until(leaveLog, (l) => l.slice(n0).some((x) => x.asked && x.url.startsWith('swyr://styles/')), 'the leave question', 8000)
    await sleep(800)
    assert.ok((await t.state()).items.some((i) => i.id === id), 'the tab closed after Stay')
    assert.equal(await js(wc, `document.querySelector('textarea[aria-label="CSS"]').value.endsWith(' x')`), true, 'the draft is gone after Stay')
    await ev(() => globalThis.__swyr.leaveAnswers(['leave']))
    await t.dispatch('tab.close', { id })
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'closed after Leave', 8000)
    // saved: nothing asks, the tab closes at once
    ;({ id, wc } = await openEditor())
    await js(wc, clickText('Save'))
    await until(() => t.dispatch('style.list', {}), (l) => l?.find((x) => x.id === style.id)?.css.endsWith(' x'), 'saved')
    await sleep(300)
    const n1 = (await leaveLog()).length
    await t.dispatch('tab.close', { id })
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'a saved editor closes without a question', 5000)
    assert.equal((await leaveLog()).slice(n1).filter((x) => x.asked).length, 0, 'a saved editor asked')
    await t.dispatch('style.delete', { id: style.id })
  })

  await part('702 the Library Styles list asks before it deletes a style', async () => {
    const style = await t.dispatch('style.save', { hostPattern: 'u702.swyr.test', css: 'p { color: blue; }', js: 'void 0', enabled: true })
    const id = await open('swyr://library#styles')
    const wc = await find('swyr://library')
    const row = `[data-style="${style.id}"]`
    await until(() => js(wc, `!!document.querySelector('${row} button[title="Delete style"]')`), Boolean, 'the style row')
    await js(wc, `document.querySelector('${row} button[title="Delete style"]').click(); 1`)
    await sleep(600)
    assert.ok((await t.state()).styles.some((x) => x.id === style.id), 'one click deleted the style')
    assert.equal(await js(wc, clickText('Keep', row)), true, 'no Keep button')
    await sleep(300)
    assert.ok((await t.state()).styles.some((x) => x.id === style.id), 'Keep deleted the style')
    await js(wc, `document.querySelector('${row} button[title="Delete style"]').click(); 1`)
    await until(() => js(wc, clickText('Delete', row)), Boolean, 'the Delete button')
    await t.waitFor((s) => !s.styles.some((x) => x.id === style.id), 'deleted after Delete', 5000)
    await t.dispatch('tab.close', { id })
  })

  await part('703 a note keeps text typed since its last save when the note changes elsewhere', async () => {
    const itemId = await t.dispatch('note.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const docId = url.split('/').pop()
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector(".ProseMirror")'), Boolean, 'the note page')
    await sleep(400)
    const text = () => js(wc, 'document.querySelector(".ProseMirror").textContent')
    const status = () => js(wc, 'document.querySelector("[data-note-status]")?.textContent ?? ""')
    const conflictShown = () => js(wc, '!!document.querySelector("[data-note-conflict]")')
    // a: the change arrives while the typing waits to be saved
    await js(wc, 'document.querySelector(".ProseMirror").focus(); 1')
    await typeIn(wc, 'mine one')
    await t.dispatch('note.setContent', { docId, markdown: 'other one' })
    await sleep(1200)
    assert.match(await text(), /mine one/, 'the typed text was replaced by the other version')
    assert.equal(await conflictShown(), true, 'no conflict shown')
    assert.notEqual(await status(), 'Saved', 'the status says Saved')
    assert.equal((await t.dispatch('note.get', { docId })).markdown, 'other one', 'autosave overwrote the other version without asking')
    await js(wc, clickText('Keep Mine'))
    await until(() => t.dispatch('note.get', { docId }), (d) => /mine one/.test(d?.markdown ?? ''), 'Keep Mine saved the text')
    await until(status, (v) => v === 'Saved', 'Saved after Keep Mine')
    assert.equal(await conflictShown(), false)
    // b: the page did not hear of the change, so its save is refused
    await js(wc, `window.__u703 = true; window.addEventListener('doc-updated', (e) => { if (window.__u703) e.stopImmediatePropagation() }, true); 1`)
    await js(wc, 'document.querySelector(".ProseMirror").focus(); 1')
    await typeIn(wc, ' two')
    await t.dispatch('note.setContent', { docId, markdown: 'other two' })
    await sleep(1800)
    assert.match(await text(), /mine one two/, 'the refused save replaced the typed text')
    assert.equal(await conflictShown(), true, 'no conflict shown after a refused save')
    assert.notEqual(await status(), 'Saved', 'a refused save says Saved')
    await js(wc, clickText('Use Other Version'))
    await until(text, (v) => v === 'other two', 'the other version shown')
    assert.equal(await status(), 'Saved')
    // c: the page goes with the question still open: the typed text is kept as a new note
    await js(wc, 'document.querySelector(".ProseMirror").focus(); 1')
    await typeIn(wc, ' three')
    await t.dispatch('note.setContent', { docId, markdown: 'other three' })
    await until(conflictShown, Boolean, 'the conflict', 6000)
    const before = new Set((await t.state()).items.map((i) => i.id))
    await js(wc, 'location.reload(); 1')
    const copy = (await t.waitFor((s) => s.items.some((i) => !before.has(i.id) && /your copy/.test(i.title)), 'the copy note', 8000)).items.find((i) => !before.has(i.id) && /your copy/.test(i.title))
    const copyDoc = await t.dispatch('note.get', { docId: copy.url.split('/').pop() })
    assert.match(copyDoc?.markdown ?? '', /other two three/, 'the copy does not hold the typed text')
    assert.equal((await t.dispatch('note.get', { docId })).markdown, 'other three', 'the note lost the other version')
  })

  await part('704 a mailto: link card on a canvas goes to the mail app, and only that', async () => {
    const itemId = await t.dispatch('canvas.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector(".excalidraw")'), Boolean, 'the board')
    await sleep(1500)
    const links0 = (await ev(() => globalThis.__swyr.appLinks())).length
    const ask = (u) => js(wc, `window.swyr.invoke('link.openExternal', { url: ${JSON.stringify(u)} }).catch((e) => 'error: ' + e.message)`)
    // no click in the page yet: nothing goes out
    assert.notEqual(await ask('mailto:early@example.com'), true, 'a mail link went out with no click in the page')
    await clickIn(wc, 400, 300)
    await sleep(100)
    assert.equal(await ask('mailto:someone@example.com'), true, 'the mail link was refused')
    for (const other of ['tel:123', 'https://example.com/', 'vscode://file/x', 'javascript:alert(1)']) assert.notEqual(await ask(other), true, other + ' went out from a canvas')
    const links = (await ev(() => globalThis.__swyr.appLinks())).slice(links0)
    assert.deepEqual(links, ['mailto:someone@example.com'])
    // another swyr page cannot use it
    const hid = await open('swyr://history')
    const hwc = await find('swyr://history')
    await clickIn(hwc, 400, 300)
    const r = await js(hwc, `window.swyr.invoke('link.openExternal', { url: 'mailto:history@example.com' }).catch((e) => 'error: ' + e.message)`)
    assert.notEqual(r, true, 'the history page sent a mail link')
    await t.dispatch('tab.close', { id: hid })
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('705 history rows open with Enter, go with Delete, and show their remove button on focus', async () => {
    const page = A('/hist-u705')
    const pid = await open(page)
    await until(async () => ((await t.dispatch('history.query', { query: 'hist-u705', limit: 20 })) ?? []).some((h) => h.url === page), Boolean, 'the visit in history')
    await t.dispatch('tab.close', { id: pid })
    await t.waitFor((s) => !s.items.some((i) => i.url === page), 'the page tab closed')
    const hid = await open('swyr://history')
    const wc = await find('swyr://history')
    const row = `[data-history-entry][data-url="${page}"]`
    await until(() => js(wc, `!!document.querySelector('${row}')`), Boolean, 'the row')
    assert.equal(await js(wc, `document.querySelector('${row}').tabIndex`), 0, 'the row cannot be reached with Tab')
    await js(wc, `document.querySelector('${row}').focus(); 1`)
    assert.equal(await js(wc, `getComputedStyle(document.querySelector('${row} button[title="Remove from history"]')).opacity`), '1', 'the remove button is invisible on a focused row')
    await pressIn(wc, 'Enter')
    await t.waitFor((s) => s.items.some((i) => i.url === page && win(s).activeItemId === i.id), 'Enter opened the page', 8000)
    await t.dispatch('tab.activate', { id: hid })
    await t.waitFor((s) => win(s).activeItemId === hid, 'back on history')
    await sleep(300)
    await js(wc, `document.querySelector('${row}').focus(); 1`)
    await pressIn(wc, 'Delete')
    await until(async () => ((await t.dispatch('history.query', { query: 'hist-u705', limit: 20 })) ?? []).length, (n) => n === 0, 'Delete removed the row')
    await t.dispatch('tab.close', { id: hid })
  })

  await part('706 a note link typed as host:port gets http://, and a script address is refused', async () => {
    const itemId = await t.dispatch('note.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const docId = url.split('/').pop()
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector(".ProseMirror") && !!document.querySelector("button[aria-label=Link]")'), Boolean, 'the note page')
    await sleep(300)
    const link = async (v) => {
      await js(wc, 'document.querySelector(".ProseMirror").focus(); 1')
      await js(wc, `document.querySelector('button[aria-label="Link"]').click(); 1`)
      await until(() => js(wc, `!!document.querySelector('input[aria-label="Link address"]')`), Boolean, 'the link field')
      await js(wc, `(() => { const el = document.querySelector('input[aria-label="Link address"]'); (${SET_VALUE})(el, ${JSON.stringify(v)}); return 1 })()`)
      await js(wc, clickText('Apply'))
      await sleep(300)
    }
    await link('localhost:3000')
    await until(() => t.dispatch('note.get', { docId }), (d) => (d?.markdown ?? '').includes('(http://localhost:3000)'), 'the http link saved', 5000)
    await js(wc, 'document.querySelector(".ProseMirror").focus(); document.getSelection().collapse(document.querySelector(".ProseMirror"), document.querySelector(".ProseMirror").childNodes.length); 1')
    await link('javascript:alert(1)')
    assert.equal(await js(wc, `!!document.querySelector('[data-link-refused]')`), true, 'no message for a refused address')
    await sleep(800)
    assert.ok(!(await t.dispatch('note.get', { docId })).markdown.includes('javascript:'), 'a script link was inserted')
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('707 a swyr://styles address with a bad % sequence shows the list', async () => {
    const bad = 'swyr://styles/%E0%A4%A'
    const id = await t.dispatch('tab.new', { url: bad })
    const wc = await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.id ?? null, bad), Boolean, 'the page', 15000)
    await until(() => js(wc, `document.readyState`), (v) => v === 'complete', 'the page loaded')
    await until(() => js(wc, `document.querySelector('h1')?.textContent ?? null`), (v) => v === 'Styles', 'the list', 12000)
    await t.dispatch('tab.close', { id })
  })
} finally {
  await t.close()
}

server.close()
if (failures.length) {
  console.log(`ui9: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ui9: passed')
