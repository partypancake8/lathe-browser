// Notes and canvases that must not lose what was written (BUGS rows 2873 to 2878). Hidden launch with a temporary profile, no
// site is loaded.
// A1: a note shown in two windows: what is typed in one is in the other at once, and typing there keeps both.
// A2: a page that did not hear of a change (its events are held back) is refused: the text stays with the question, the note
//     keeps the other text, and Keep Mine and Use Other Version both work.
// A3: a canvas shown in two windows: a shape drawn in one is on the other, panning the other writes no shapes, and a board
//     drawn on an old state is refused with the same question, which both answers end.
// A4: a private window with a note in two tabs follows the same rule, and nothing of it is on disk.
// A5: a window that closes with text typed on an old state keeps that text as a new note, and a canvas its board.
// A6: a shape drawn while the save before it waits for its picture is not given up for a change made elsewhere.
// A7: Undo in a window that got its text from another one does not take that text away, and undoes what was typed there. Undo
//     in a note just opened does not empty it.
// A8: as A6, where the save that waits holds a text a command added, and no edit of the page.
// A9: as A7, for a text on a canvas that one window made and the other made longer.
// A10: Undo in the title of a note does not take away what the other window typed there.
// B1: a note and a canvas closed right after an edit keep it, the title too, and a page that does not answer holds up its
//     close for a moment only.
// B2: Archive All Today Tabs, and a close that asks nothing, right after typing keep the text.
// B3: a tab whose page asks which version to keep stays with the question: on Close Tab, on Archive All Today Tabs, and on
//     Close Tab in another window that shows it; after an answer it closes.
// B4: such a tab that is closed without asking leaves its text as a new note; one that is only out of sight stays loaded.
// B5: a window closed while the page of a tab closed just before still has to save waits for that page.
// B6: swyr quit right after typing in two notes, one of them closed just before: both have the text after the next start.
// B7: automatic archiving of a tab that shows a note keeps what was typed right before, and leaves a tab that asks which
//     version to keep.
// B8: a note and a canvas made on an old state, closed without asking right before their window closes, leave one copy each.
// C1: a note over the limit is not written and not cut: the page says so, keeps everything, saves again once the last image
//     is out, keeps its tab open, and leaves a whole copy when it is closed without asking.
// C2: of two images pasted at once, the one that would take the note over the limit is not added, and the page says so.
// C3: of three images pasted at once, the file of one cannot be read: the page says so, and the other two are
//     added, one after the other.
// D1: a mail link added with the Link button goes to the mail app when it is clicked, once a click, and other app links do not,
//     each tried right after a click of its own. Test runs write the hand-off down and open no app.
// N179_ONLY=A[,B1] runs only the steps whose name starts so. A step that fails does not end the run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const only = (process.env.N179_ONLY || '').split(',').filter(Boolean)
const failed = []
let ran = 0
async function part(name, fn) {
  if (only.length && !only.some((o) => name.startsWith(o))) return
  ran++
  console.log('--', name)
  try {
    await fn()
    console.log('   ok')
  } catch (e) {
    failed.push(name)
    console.log('   FAILED', String(e?.message ?? e).slice(0, 700))
  }
}
async function until(fn, ok, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (ok(last)) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)?.slice(0, 200)})`)
}

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
const js = (wc, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i)?.executeJavaScript(c, true) ?? null, [wc, code])
const pagesAt = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).map((w) => w.id), url)
const send = (wc, events) => ev(({ webContents }, [i, l]) => l.forEach((e) => webContents.fromId(i).sendInputEvent(e)), [wc, events])
const clickText = (wc, text) => js(wc, `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(text)}); b?.click(); return Boolean(b) })()`)
const urlOf = async (itemId) => (await t.waitFor((s) => s.items.some((i) => i.id === itemId), 'the item')).items.find((i) => i.id === itemId).url
const docOf = (url) => url.split('/').pop()
const stored = (docId) => t.dispatch('note.get', { docId }).then((d) => d?.markdown)

/** the page of a document that was opened last: the one that is not in `known` */
async function pageOf(url, known = []) {
  const wc = (await until(() => pagesAt(url), (l) => l.some((x) => !known.includes(x)), 'a page at ' + url, 20000)).find((x) => !known.includes(x))
  await until(() => js(wc, `Boolean(document.querySelector('.ProseMirror, .excalidraw canvas'))`), Boolean, 'the editor', 20000)
  await sleep(url.includes('/canvas/') ? 1800 : 500)
  return wc
}
/** the keyboard goes to the end of the text, then types */
const type = async (wc, text) => {
  await js(wc, `(() => { const e = document.querySelector('.ProseMirror'); e.focus(); const s = getSelection(); s.selectAllChildren(e.lastElementChild ?? e); s.collapseToEnd() })(), true`)
  await sleep(50)
  await send(wc, [...text].map((c) => ({ type: 'char', keyCode: c })))
}
const text = (wc) => js(wc, `document.querySelector('.ProseMirror').textContent`)
/** whether the page asks which version to keep */
const asked = (wc) => js(wc, `Boolean(document.querySelector('[data-note-conflict], [data-canvas-conflict]'))`)
/** the page hears of no change made elsewhere from now on (or again), as while such a change is still on its way */
const deaf = (wc, on = true) =>
  ev(({ webContents }, [i, v]) => {
    const w = webContents.fromId(i)
    const own = (w.__send ??= w.send.bind(w))
    w.send = v ? (channel, d) => (channel === 'swyr:doc-updated' && !d.flush ? undefined : own(channel, d)) : own
  }, [wc, on])
const canvas = (docId) => t.dispatch('canvas.get', { docId })
const live = async (docId, kind = 'rectangle') => (await canvas(docId)).elements.filter((e) => e.type === kind && !e.isDeleted)
const shapes = async (docId) => (await live(docId)).length
const draw = async (wc, x) => {
  await send(wc, [{ type: 'mouseDown', x: 600, y: 620, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 600, y: 620, button: 'left', clickCount: 1 }])
  await send(wc, ['keyDown', 'char', 'keyUp'].map((type) => ({ type, keyCode: type === 'char' ? 'r' : 'R' })))
  await sleep(150)
  await send(wc, [
    { type: 'mouseDown', x, y: 400, button: 'left', clickCount: 1 },
    ...[1, 2, 3, 4, 5].map((k) => ({ type: 'mouseMove', x: x + k * 12, y: 400 + k * 12, button: 'left', modifiers: ['leftButtonDown'] })),
    { type: 'mouseUp', x: x + 60, y: 460, button: 'left', clickCount: 1 }
  ])
}
const pan = (wc) => send(wc, [{ type: 'mouseWheel', x: 500, y: 450, deltaX: 0, deltaY: -120, canScroll: true }])
const newWindow = async (command = 'window.new') => {
  const id = await t.dispatch(command, {})
  await t.waitFor((s) => s.windows.some((w) => w.id === id), 'the window')
  return id
}
const closeWindow = async (id) => {
  await ev(({ BaseWindow }, i) => void BaseWindow.fromId(i).close(), id)
  await t.waitFor((s) => !s.windows.some((w) => w.id === id), 'the window closed')
}
/** a note or canvas in a tab of the first window, in front */
async function inTab(kind) {
  const itemId = await t.dispatch(kind + '.new', {})
  const url = await urlOf(itemId)
  return { itemId, url, docId: docOf(url), wc: await pageOf(url) }
}
const gone = (itemId) => t.waitFor((s) => !s.items.some((i) => i.id === itemId), 'the tab gone', 6000)
const there = async (itemId) => (await t.state()).items.some((i) => i.id === itemId)
/** typed, and in the editor, but not saved yet */
const typeNow = async (wc, words) => {
  await type(wc, words)
  await until(() => text(wc), (v) => v.endsWith(words), 'the typed text')
}
const copiesOf = async (kind) => (await t.dispatch('documents.list', { kind })).filter((d) => /\(your copy\)$/.test(d.title))
/** the page of a note asks which version to keep: `mine` was typed while the note became `theirs` */
async function inQuestion(n, mine, theirs) {
  await deaf(n.wc)
  await t.dispatch('note.setContent', { docId: n.docId, markdown: theirs })
  await type(n.wc, mine)
  await until(() => asked(n.wc), Boolean, 'the question')
  await deaf(n.wc, false)
}

/** a pinned note or canvas shown in the first window and in a second one */
async function inTwoWindows(kind) {
  const itemId = await t.dispatch(kind + '.new', { section: 'pinned' })
  const url = await urlOf(itemId)
  const one = await pageOf(url)
  const win = await newWindow()
  await dispatchIn(win, 'tab.activate', { id: itemId })
  const two = await pageOf(url, [one])
  return { itemId, url, docId: docOf(url), one, two, win }
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  await part('A1 a note shown in two windows keeps what is typed in both', async () => {
    const n = await inTwoWindows('note')
    await type(n.one, 'written in the first')
    await until(() => stored(n.docId), (m) => m === 'written in the first', 'the first text saved')
    await sleep(700)
    // the second window's page goes on from there
    await type(n.two, '!')
    await until(() => stored(n.docId), (m) => m?.includes('!'), 'the second text saved')
    assert.equal(await stored(n.docId), 'written in the first!', 'the second window saved over the first')
    await until(() => text(n.one), (v) => v === 'written in the first!', 'the change in the first window', 3000)
    assert.equal(await asked(n.one), false)
    assert.equal(await asked(n.two), false)
    // a title too, and typing on in the first one is no conflict with its own saves
    await js(n.two, `(() => { const i = document.querySelector('.note-title'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'A title'); i.dispatchEvent(new Event('input', { bubbles: true })) })(), true`)
    await until(() => js(n.one, `document.querySelector('.note-title').value`), (v) => v === 'A title', 'the title in the first window', 3000)
    for (let k = 0; k < 12; k++) {
      await type(n.one, 'x')
      await sleep(230)
    }
    await until(() => stored(n.docId), (m) => (m?.match(/x/g) ?? []).length === 12, 'the typing saved')
    assert.equal(await asked(n.one), false, 'a page was refused for its own saves')
    await until(() => text(n.two), (v) => (v.match(/x/g) ?? []).length === 12, 'the typing in the second window', 3000)
    await closeWindow(n.win)
  })

  await part('A2 a note page that missed a change is refused, and its text stays with the question', async () => {
    const n = await inTwoWindows('note')
    await deaf(n.two)
    await type(n.one, 'first text')
    await until(() => stored(n.docId), (m) => m === 'first text', 'the first text saved')
    await type(n.two, 'second text')
    await sleep(1500)
    assert.equal(await stored(n.docId), 'first text', 'the old page wrote over the note')
    assert.equal(await asked(n.two), true, 'no question')
    assert.equal(await js(n.two, `document.querySelector('[data-note-status]').textContent`), 'Not saved')
    assert.equal(await text(n.two), 'second text')
    assert.equal(await clickText(n.two, 'Keep Mine'), true)
    await until(() => stored(n.docId), (m) => m === 'second text', 'Keep Mine')
    await until(() => text(n.one), (v) => v === 'second text', 'the kept text in the first window', 3000)
    // again, with the other answer
    await type(n.one, ' more')
    const other = await until(() => stored(n.docId), (m) => m?.includes('more'), 'the second change')
    await type(n.two, ' mine')
    await until(() => asked(n.two), Boolean, 'the question')
    assert.equal(await clickText(n.two, 'Use Other Version'), true)
    await until(() => text(n.two), (v) => v === other, 'the other version')
    await sleep(900)
    assert.equal(await stored(n.docId), other)
    await closeWindow(n.win)
  })

  await part('A3 a canvas shown in two windows keeps what is drawn in both', async () => {
    const n = await inTwoWindows('canvas')
    // the second page hears of nothing, and is only looked around in
    await deaf(n.two)
    await draw(n.one, 300)
    await until(() => shapes(n.docId), (v) => v === 1, 'the first shape saved')
    const at = (await canvas(n.docId)).appState.scrollY
    await pan(n.two)
    await until(async () => (await canvas(n.docId)).appState.scrollY, (y) => y !== at, 'the place saved')
    assert.equal(await shapes(n.docId), 1, 'looking around in the old page wrote its board over the canvas')
    assert.equal(await asked(n.two), false)
    // drawn on, it is refused
    const [{ id: kept }] = await live(n.docId)
    await draw(n.two, 450)
    await until(() => asked(n.two), Boolean, 'the question')
    assert.deepEqual((await live(n.docId)).map((e) => e.id), [kept])
    assert.equal(await clickText(n.two, 'Use Other Version'), true)
    await until(() => asked(n.two), (v) => !v, 'the question gone')
    await deaf(n.two, false)
    // now it has the shape of the first: another one drawn there makes two, in both windows
    await draw(n.two, 600)
    await until(() => shapes(n.docId), (v) => v === 2, 'both shapes')
    assert.ok((await live(n.docId)).some((e) => e.id === kept), 'the first shape is gone')
    await sleep(700)
    await draw(n.one, 750)
    await until(() => shapes(n.docId), (v) => v === 3, 'a third shape, from the first window')
    assert.equal(await asked(n.one), false)
    // Keep Mine
    await sleep(700)
    await deaf(n.two)
    await draw(n.one, 380)
    await until(() => shapes(n.docId), (v) => v === 4, 'a fourth shape')
    const theirs = (await live(n.docId)).at(-1).id
    await draw(n.two, 850)
    await until(() => asked(n.two), Boolean, 'the question again')
    assert.equal(await clickText(n.two, 'Keep Mine'), true)
    await until(() => live(n.docId), (l) => l.length === 4 && !l.some((e) => e.id === theirs), 'the kept board')
    await until(() => asked(n.two), (v) => !v, 'the question gone again')
    // what a command adds goes to both pages, and is no conflict
    await deaf(n.two, false)
    await sleep(600)
    await t.dispatch('canvas.addText', { docId: n.docId, text: 'added' })
    await sleep(2500)
    assert.deepEqual([await asked(n.one), await asked(n.two)], [false, false], 'an added text made a conflict')
    assert.equal((await live(n.docId, 'text')).length, 1)
    assert.equal(await shapes(n.docId), 4)
    // left alone, neither page saves again and again because of the other
    const quiet = (await canvas(n.docId)).rev
    await sleep(2500)
    assert.equal((await canvas(n.docId)).rev, quiet, 'the two pages go on saving')
    await closeWindow(n.win)
  })

  await part('A4 a note in two tabs of a private window keeps both texts, in memory only', async () => {
    const win = await newWindow('window.newIncognito')
    const itemId = await dispatchIn(win, 'note.new', {})
    const url = await urlOf(itemId)
    const docId = docOf(url)
    const one = await pageOf(url)
    await dispatchIn(win, 'tab.new', { url })
    const two = await pageOf(url, [one])
    const get = () => dispatchIn(win, 'note.get', { docId }).then((d) => d?.markdown)
    await type(one, 'private words')
    await until(get, (m) => m === 'private words', 'the first text')
    await until(() => text(two), (v) => v === 'private words', 'the first text in the second tab', 3000)
    await deaf(two)
    await type(one, ' and')
    await until(get, (m) => m?.includes('and'), 'the second text')
    await type(two, ' late')
    await until(() => asked(two), Boolean, 'the question')
    assert.equal(await get(), 'private words and')
    assert.equal(await stored(docId), undefined, 'another window reads it')
    const disk = path.join(t.userData, 'documents')
    await sleep(500)
    assert.ok(!fs.existsSync(disk) || !fs.readdirSync(disk).some((f) => f.startsWith(docId)), 'the private note is on disk')
    await closeWindow(win)
  })

  await part('A5 a window that closes keeps what was made on an old state as a copy', async () => {
    const n = await inTwoWindows('note')
    await deaf(n.two)
    await type(n.one, 'the note')
    await until(() => stored(n.docId), (m) => m === 'the note', 'the first text saved')
    await type(n.two, 'the late text')
    await sleep(100)
    await closeWindow(n.win)
    assert.equal(await stored(n.docId), 'the note')
    const notes = await copiesOf('note')
    assert.equal(notes.length, 1, 'the late text is gone')
    assert.equal(await stored(notes[0].id), 'the late text')
    const c = await inTwoWindows('canvas')
    await deaf(c.two)
    await draw(c.one, 300)
    await until(() => shapes(c.docId), (v) => v === 1, 'the first shape saved')
    await draw(c.two, 400)
    await until(() => asked(c.two), Boolean, 'the question')
    await draw(c.two, 550)
    await sleep(200)
    await closeWindow(c.win)
    assert.equal(await shapes(c.docId), 1)
    const boards = await copiesOf('canvas')
    assert.equal(boards.length, 1, 'the late board is gone')
    assert.equal(await shapes(boards[0].id), 2)
  })

  await part('A6 a shape drawn while a save waits for its picture is not lost to a change made elsewhere', async () => {
    const itemId = await t.dispatch('canvas.new', {})
    const url = await urlOf(itemId)
    const docId = docOf(url)
    const wc = await pageOf(url)
    // pictures are held back until the test lets one go
    await js(wc, `(() => { window.held = []; const own = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (cb, ...a) { own.call(this, (b) => window.held.push(() => cb(b)), ...a) } })(), true`)
    await draw(wc, 350)
    await until(() => js(wc, 'window.held.length'), (n) => n >= 1, 'the first save waits for its picture')
    await draw(wc, 500)
    await until(() => js(wc, 'window.held.length'), (n) => n >= 2, 'the second save waits too')
    await js(wc, 'window.held.splice(0, 1)[0](), true')
    await sleep(500)
    await t.dispatch('canvas.save', { docId, elements: [] })
    await until(() => asked(wc), Boolean, 'the question', 4000)
    await js(wc, 'window.held.splice(0).forEach((f) => f()), true')
    assert.equal(await clickText(wc, 'Keep Mine'), true)
    await until(() => js(wc, 'window.held.length'), (n) => n >= 1, 'the kept save')
    await js(wc, 'window.held.splice(0).forEach((f) => f()), true')
    await until(() => shapes(docId), (v) => v === 2, 'both shapes')
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('A7 Undo does not take away a text that came from another window', async () => {
    const undo = (wc) => js(wc, `(() => { const e = document.querySelector('.ProseMirror'); e.focus(); e.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, metaKey: true, bubbles: true, cancelable: true })) })(), true`)
    const n = await inTwoWindows('note')
    await type(n.one, 'hello')
    await until(() => stored(n.docId), (m) => m === 'hello', 'the first text saved')
    await until(() => text(n.two), (v) => v === 'hello', 'the first text in the second window', 3000)
    await undo(n.two)
    await sleep(1500)
    assert.deepEqual([await text(n.one), await text(n.two), await stored(n.docId)], ['hello', 'hello', 'hello'], 'Undo took the text of the other window')
    // what was typed there is undone, and that alone
    await type(n.two, ' there')
    await until(() => stored(n.docId), (m) => m === 'hello there', 'the second text saved')
    await undo(n.two)
    await until(() => stored(n.docId), (m) => m === 'hello', 'the undone text saved', 4000)
    await until(() => text(n.one), (v) => v === 'hello', 'the undone text in the first window', 3000)
    // own older steps do not take away what came after them
    await type(n.two, ' again')
    await until(() => text(n.one), (v) => v === 'hello again', 'the text in the first window', 4000)
    await type(n.one, ' and more')
    await until(() => text(n.two), (v) => v === 'hello again and more', 'the longer text in the second window', 4000)
    await undo(n.two)
    await undo(n.two)
    await sleep(1500)
    assert.deepEqual([await text(n.one), await stored(n.docId)], ['hello again and more', 'hello again and more'], 'an older step took the text of the other window')
    await closeWindow(n.win)
    // a note opened again
    await t.dispatch('tab.new', { url: n.url })
    const wc = await pageOf(n.url, [n.one, n.two])
    await until(() => text(wc), (v) => v === 'hello again and more', 'the note opened again')
    await undo(wc)
    await sleep(1200)
    assert.deepEqual([await text(wc), await stored(n.docId)], ['hello again and more', 'hello again and more'], 'Undo emptied the note')
  })

  await part('A8 a shape drawn while an added text waits for its picture is not lost to a change made elsewhere', async () => {
    const itemId = await t.dispatch('canvas.new', {})
    const url = await urlOf(itemId)
    const docId = docOf(url)
    const wc = await pageOf(url)
    await js(wc, `(() => { window.held = []; const own = HTMLCanvasElement.prototype.toBlob; HTMLCanvasElement.prototype.toBlob = function (cb, ...a) { own.call(this, (b) => window.held.push(() => cb(b)), ...a) } })(), true`)
    await t.dispatch('canvas.addText', { docId, text: 'added' })
    await until(() => js(wc, 'window.held.length'), (n) => n === 1, 'the save waits for its picture')
    // the page has not heard of the other change when its save is refused, and a shape was drawn meanwhile
    await deaf(wc)
    await t.dispatch('canvas.save', { docId, elements: [] })
    await draw(wc, 500)
    await sleep(100)
    await js(wc, 'window.held.splice(0, 1)[0](), true')
    await until(() => asked(wc), Boolean, 'the question', 4000)
    await deaf(wc, false)
    await js(wc, 'window.held.splice(0).forEach((f) => f()), true')
    assert.equal(await clickText(wc, 'Keep Mine'), true)
    await until(() => js(wc, 'window.held.length'), (n) => n >= 1, 'the kept save')
    await js(wc, 'window.held.splice(0).forEach((f) => f()), true')
    await until(() => shapes(docId), (v) => v === 1, 'the shape')
    await t.dispatch('tab.close', { id: itemId })
  })

  await part('A9 Undo on a canvas does not take away what came from another window', async () => {
    const undo = (wc) => js(wc, `document.querySelector('.excalidraw-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, metaKey: true, bubbles: true, cancelable: true })), true`)
    const key = (wc, k, char) => send(wc, [{ type: 'keyDown', keyCode: k }, ...(char ? [{ type: 'char', keyCode: char }] : []), { type: 'keyUp', keyCode: k }])
    const press = (wc, x, y, clickCount = 1) => send(wc, [{ type: 'mouseDown', x, y, button: 'left', clickCount }, { type: 'mouseUp', x, y, button: 'left', clickCount }])
    const texts = async (docId) => (await live(docId, 'text')).map((e) => e.text)
    const writing = (wc) => until(() => js(wc, `Boolean(document.querySelector('textarea.excalidraw-wysiwyg'))`), Boolean, 'the text field', 3000)
    const n = await inTwoWindows('canvas')
    // the second window writes a text, the first makes it longer
    await press(n.two, 600, 620)
    await key(n.two, 'T', 't')
    await press(n.two, 500, 400)
    await writing(n.two)
    await send(n.two, [{ type: 'char', keyCode: 'a' }])
    await key(n.two, 'Escape')
    await until(() => texts(n.docId), (l) => l.join() === 'a', 'the first text saved')
    await sleep(900)
    await press(n.one, 505, 400)
    await press(n.one, 505, 400, 2)
    await writing(n.one)
    await js(n.one, `(() => { const e = document.querySelector('textarea.excalidraw-wysiwyg'); e.setSelectionRange(e.value.length, e.value.length) })(), true`)
    await send(n.one, [...' long paragraph'].map((c) => ({ type: 'char', keyCode: c })))
    await key(n.one, 'Escape')
    await until(() => texts(n.docId), (l) => l.join() === 'a long paragraph', 'the longer text saved')
    await sleep(900)
    await undo(n.two)
    await sleep(1500)
    assert.deepEqual(await texts(n.docId), ['a long paragraph'], 'Undo took the text of the other window')
    // what is drawn there after that is undone, and that alone
    await draw(n.two, 700)
    await until(() => shapes(n.docId), (v) => v === 1, 'the shape saved')
    await undo(n.two)
    await until(() => shapes(n.docId), (v) => v === 0, 'the undone shape', 4000)
    assert.deepEqual(await texts(n.docId), ['a long paragraph'])
    await closeWindow(n.win)
  })

  await part('A10 Undo in the title of a note does not take away a title from another window', async () => {
    const write = async (wc, words) => {
      await js(wc, `(() => { const i = document.querySelector('.note-title'); i.focus(); i.setSelectionRange(99, 99) })(), true`)
      await send(wc, [...words].map((c) => ({ type: 'char', keyCode: c })))
    }
    const n = await inTwoWindows('note')
    const all = async () => [...(await Promise.all([n.one, n.two].map((wc) => js(wc, `document.querySelector('.note-title').value`)))), (await t.dispatch('note.get', { docId: n.docId })).title]
    const same = (end) => until(all, (l) => l.every((v) => v === l[0] && v.endsWith(end)), 'the title ending ' + end, 4000)
    const undo = async () => {
      for (let k = 0; k < 3; k++) await ev(({ webContents }, i) => webContents.fromId(i).undo(), n.two)
      await sleep(900)
    }
    await write(n.one, ' plans')
    const [first] = await same(' plans')
    await write(n.two, '')
    await undo()
    assert.deepEqual(await all(), [first, first, first])
    // nor when the second window has typed in it before
    await write(n.two, ' x')
    await same(' x')
    await write(n.one, ' again')
    const [last] = await same(' again')
    await write(n.two, '')
    await undo()
    assert.deepEqual(await all(), [last, last, last])
    await closeWindow(n.win)
  })

  await part('B1 a note and a canvas closed right after an edit keep it', async () => {
    const n = await inTab('note')
    await js(n.wc, `(() => { const i = document.querySelector('.note-title'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Last title'); i.dispatchEvent(new Event('input', { bubbles: true })) })(), true`)
    await typeNow(n.wc, 'the last words')
    // Cmd+W
    await t.dispatch('tab.close', {})
    await gone(n.itemId)
    await until(() => stored(n.docId), (m) => m === 'the last words', 'the last words', 2000)
    assert.equal((await t.dispatch('note.get', { docId: n.docId })).title, 'Last title')
    await until(() => pagesAt(n.url), (l) => l.length === 0, 'the page closed', 3000)
    const c = await inTab('canvas')
    await draw(c.wc, 400)
    await sleep(150)
    await t.dispatch('tab.close', { id: c.itemId })
    await gone(c.itemId)
    await until(() => shapes(c.docId), (v) => v === 1, 'the last shape', 2000)
    // a page that does not answer
    const h = await inTab('note')
    await js(h.wc, `setTimeout(() => { const end = Date.now() + 8000; while (Date.now() < end); }, 0), true`)
    await sleep(100)
    const t0 = Date.now()
    await t.dispatch('tab.close', { id: h.itemId })
    await gone(h.itemId)
    const ms = Date.now() - t0
    console.log(`   a page that does not answer: its tab was gone after ${ms} ms`)
    assert.ok(ms < 4000, `the close took ${ms} ms`)
  })

  await part('B2 tabs archived or closed without a question right after typing keep the text', async () => {
    const [a, b] = [await inTab('note'), await inTab('note')]
    await typeNow(a.wc, 'one')
    await typeNow(b.wc, 'two')
    await t.dispatch('tab.archiveAllToday', {})
    await gone(a.itemId)
    await gone(b.itemId)
    await sleep(300)
    assert.deepEqual([await stored(a.docId), await stored(b.docId)], ['one', 'two'])
    const f = await inTab('note')
    await typeNow(f.wc, 'three')
    await t.dispatch('tab.close', { id: f.itemId, force: true })
    await until(() => stored(f.docId), (m) => m === 'three', 'the text of a tab closed without asking', 2000)
    await until(() => pagesAt(f.url), (l) => l.length === 0, 'its page closed', 3000)
    // a note that is deleted right after typing stays deleted, and leaves no copy
    const d = await inTab('note')
    await inQuestion(d, 'mine', 'theirs')
    const before = (await copiesOf('note')).length
    await t.dispatch('documents.delete', { docId: d.docId })
    await gone(d.itemId)
    await sleep(1200)
    assert.equal(await stored(d.docId), undefined)
    assert.ok(!fs.existsSync(path.join(t.userData, 'documents', d.docId + '.json')), 'the deleted note is on disk again')
    assert.equal((await copiesOf('note')).length, before)
  })

  await part('B3 a tab that asks which version to keep stays with its question', async () => {
    const n = await inTab('note')
    await inQuestion(n, 'mine', 'theirs')
    const other = await inTab('note')
    // not in front: closed from the sidebar, it comes to the front with its question
    assert.equal(await t.dispatch('tab.close', { id: n.itemId }), false)
    assert.equal(await there(n.itemId), true, 'the tab closed with the text in it')
    assert.equal(await asked(n.wc), true)
    assert.equal(await text(n.wc), 'mine')
    assert.equal((await t.state()).windows[0].activeItemId, n.itemId)
    await t.dispatch('tab.archiveAllToday', {})
    await gone(other.itemId)
    assert.equal(await there(n.itemId), true, 'Archive All Today Tabs took it')
    assert.equal(await stored(n.docId), 'theirs')
    assert.equal(await clickText(n.wc, 'Keep Mine'), true)
    await t.dispatch('tab.close', { id: n.itemId })
    await gone(n.itemId)
    assert.equal(await stored(n.docId), 'mine')
    // the question comes up as the tab closes: the page had not heard of the change
    const late = await inTab('note')
    await deaf(late.wc)
    await t.dispatch('note.setContent', { docId: late.docId, markdown: 'theirs' })
    await typeNow(late.wc, 'late')
    await t.dispatch('tab.close', { id: late.itemId })
    assert.equal(await there(late.itemId), true, 'the tab closed with the text in it')
    assert.deepEqual([await asked(late.wc), await text(late.wc), await stored(late.docId)], [true, 'late', 'theirs'])
    assert.equal(await clickText(late.wc, 'Use Other Version'), true)
    await t.dispatch('tab.close', { id: late.itemId })
    await gone(late.itemId)
    // the question is in another window
    const p = await inTwoWindows('note')
    await inQuestion({ ...p, wc: p.two }, 'mine', 'theirs')
    const shown = (await t.state()).windows.find((w) => w.id === p.win).activeItemId
    assert.equal(await t.dispatch('tab.close', { id: p.itemId }), false)
    assert.equal(await there(p.itemId), true, 'the tab closed with the text in the other window')
    assert.equal(await asked(p.two), true)
    assert.equal((await t.state()).windows.find((w) => w.id === p.win).activeItemId, shown)
    assert.equal(await clickText(p.two, 'Use Other Version'), true)
    await t.dispatch('tab.close', { id: p.itemId })
    await gone(p.itemId)
    await closeWindow(p.win)
  })

  await part('B4 a tab that asks and is closed without asking leaves a copy, and one out of sight stays loaded', async () => {
    const n = await inTab('note')
    await inQuestion(n, 'kept beside', 'theirs')
    const before = new Set((await copiesOf('note')).map((d) => d.id))
    await t.dispatch('tab.close', { id: n.itemId, force: true })
    const copies = await until(async () => (await copiesOf('note')).filter((d) => !before.has(d.id)), (l) => l.length > 0, 'the copy', 3000)
    assert.equal(await stored(copies[0].id), 'kept beside')
    assert.equal(await stored(n.docId), 'theirs')
    const c = await inTab('canvas')
    await deaf(c.wc)
    await t.dispatch('canvas.save', { docId: c.docId, elements: [] })
    await draw(c.wc, 400)
    await until(() => asked(c.wc), Boolean, 'the question')
    const tabs = []
    for (let k = 0; k < 11; k++) {
      tabs.push(await t.dispatch('tab.new', { url: 'swyr://history/?' + k }))
      await sleep(250)
    }
    await sleep(1500)
    assert.deepEqual(await pagesAt(c.url), [c.wc], 'the page was unloaded with its question')
    assert.equal(await asked(c.wc), true)
    for (const id of tabs) await t.dispatch('tab.close', { id })
    await clickText(c.wc, 'Keep Mine')
    await until(() => shapes(c.docId), (v) => v === 1, 'Keep Mine')
    await t.dispatch('tab.close', { id: c.itemId })
    await gone(c.itemId)
  })

  /** the page answers nothing for so long, from now on */
  const busy = async (wc, ms) => {
    await js(wc, `setTimeout(() => { const end = Date.now() + ${ms}; while (Date.now() < end); }, 0), true`)
    await sleep(100)
  }

  await part('B5 a window closed while the note of a closed tab still has to save waits for it', async () => {
    const win = await newWindow()
    const itemId = await dispatchIn(win, 'note.new', {})
    const url = await urlOf(itemId)
    const wc = await pageOf(url)
    await typeNow(wc, 'the last words')
    // its tab goes after a second without an answer, and the page can save half a second after that
    await busy(wc, 1500)
    await dispatchIn(win, 'tab.close', {})
    await gone(itemId)
    assert.deepEqual(await pagesAt(url), [wc], 'the page went before the window was closed')
    await closeWindow(win)
    await until(() => stored(docOf(url)), (m) => m === 'the last words', 'the last words', 2000)
  })

  await part('B6 what was typed right before Quit is kept, also in a note closed just before', async () => {
    const userData = tmpDir('n179-quit')
    const q = await launch({ userData })
    let docs
    try {
      await q.waitFor((s) => s.windows?.length === 1, 'started')
      const qjs = (wc, code) => q.app.evaluate(({ webContents }, [i, c]) => webContents.fromId(i)?.executeJavaScript(c, true) ?? null, [wc, code])
      docs = []
      for (const words of ['open', 'closed']) {
        const id = await q.dispatch('note.new', {})
        const url = (await q.waitFor((s) => s.items.some((i) => i.id === id), 'the note')).items.find((i) => i.id === id).url
        const wc = await until(() => q.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.id ?? null, url), Boolean, 'the page')
        await until(() => qjs(wc, `Boolean(document.querySelector('.ProseMirror'))`), Boolean, 'the editor')
        await sleep(500)
        docs.push({ id, wc, words, docId: docOf(url) })
      }
      // typed, the second tab closed, and quit, in one go: nothing had the time to save by itself
      const end = q.app.waitForEvent('close', { timeout: 20000 })
      const late = await q.app.evaluate(async ({ app, webContents }, list) => {
        for (const d of list) await webContents.fromId(d.wc).executeJavaScript(`document.querySelector('.ProseMirror').focus()`, true)
        const t0 = Date.now()
        for (const d of list) for (const c of d.words) webContents.fromId(d.wc).sendInputEvent({ type: 'char', keyCode: c })
        await new Promise((r) => setTimeout(r, 100))
        const texts = await Promise.all(list.map((d) => webContents.fromId(d.wc).executeJavaScript(`document.querySelector('.ProseMirror').textContent`)))
        await globalThis.__swyr.dispatch('tab.close', { id: list[1].id, force: true })
        setTimeout(() => app.quit(), 0)
        return { ms: Date.now() - t0, texts }
      }, docs)
      assert.deepEqual(late.texts, ['open', 'closed'], 'the typed text')
      assert.ok(late.ms < 450, `the quit came ${late.ms} ms after the typing`)
      await end
    } finally {
      await q.close({ keepProfile: true }).catch(() => undefined)
    }
    const again = await launch({ userData })
    try {
      await again.waitFor((s) => s.windows?.length >= 1, 'started again')
      const texts = []
      for (const d of docs) texts.push((await again.dispatch('note.get', { docId: d.docId }))?.markdown)
      assert.deepEqual(texts, ['open', 'closed'])
    } finally {
      await again.close()
    }
  })

  await part('B7 a tab with a note archived automatically right after typing keeps the text', async () => {
    // the item New Note makes is not archived by itself; a tab that shows a note is, for example one opened at its address
    const asTab = async () => {
      const n = await inTab('note')
      await t.dispatch('tab.close', { id: n.itemId })
      await gone(n.itemId)
      const itemId = await t.dispatch('tab.new', { url: n.url })
      return { ...n, itemId, wc: await pageOf(n.url, [n.wc]) }
    }
    const n = await asTab()
    const q = await asTab()
    await inQuestion(q, 'mine', 'theirs')
    const front = await t.dispatch('tab.new', { url: 'swyr://history/' })
    await t.waitFor((s) => s.windows[0].activeItemId === front, 'another tab in front')
    await typeNow(n.wc, 'typed at the end')
    // a run as it is 40 days later
    await t.dispatch('archive.runAuto', { now: Date.now() + 40 * 86400_000 })
    await gone(n.itemId)
    await until(() => stored(n.docId), (m) => m === 'typed at the end', 'the text of the archived note', 2000)
    assert.equal(await there(q.itemId), true, 'the tab with the question was archived')
    assert.deepEqual([await asked(q.wc), await text(q.wc), await stored(q.docId)], [true, 'mine', 'theirs'])
    assert.equal(await clickText(q.wc, 'Use Other Version'), true)
    for (const id of [q.itemId, front]) await t.dispatch('tab.close', { id })
  })

  /** how long the stored text is, how it ends, and whether it still has all of an image of `size` characters */
  const sizeOf = (docId, size) =>
    ev(async (_e, [id, n]) => {
      const m = (await globalThis.__swyr.dispatch('note.get', { docId: id }))?.markdown ?? ''
      return { length: m.length, end: m.slice(-12), images: m.match(/data:image\/png;base64,A+(?=\))/g)?.filter((x) => x.length === n).length ?? 0 }
    }, [docId, size])
  /** pastes into the editor, at the end of the text: what `fill` puts into the clipboard of the event */
  const paste = (wc, fill) =>
    js(wc, `(() => { const e = document.querySelector('.ProseMirror'); e.focus(); const s = getSelection(); s.selectAllChildren(e.lastElementChild ?? e); s.collapseToEnd()
      const d = new DataTransfer(); (${fill})(d); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })(), true`)

  await part('B8 a tab closed without asking just before its window leaves one copy', async () => {
    const made = {}
    for (const kind of ['note', 'canvas']) {
      const win = await newWindow()
      const itemId = await dispatchIn(win, kind + '.new', {})
      const url = await urlOf(itemId)
      const docId = docOf(url)
      const wc = await pageOf(url)
      const before = new Set((await copiesOf(kind)).map((d) => d.id))
      await deaf(wc)
      await t.dispatch(kind === 'note' ? 'note.setContent' : 'canvas.save', { docId, markdown: 'theirs', elements: [] })
      // (a long note: main takes a moment to answer its save)
      if (kind === 'note') await paste(wc, `(d) => d.setData('text/html', '<p>mine</p><img src="data:image/png;base64,' + 'A'.repeat(12000000) + '">')`)
      else {
        await draw(wc, 500)
        await sleep(100)
      }
      // both in one go: the page is asked by the tab and by the window before the answer to its first save
      await ev(async ({ BaseWindow }, [w, id]) => {
        await globalThis.__swyr.dispatchIn(w, 'tab.close', { id, force: true })
        BaseWindow.fromId(w).close()
      }, [win, itemId])
      await t.waitFor((s) => !s.windows.some((w) => w.id === win), 'the window closed')
      await sleep(1000)
      const copies = (await copiesOf(kind)).filter((d) => !before.has(d.id))
      made[kind] = copies.length
      if (!copies.length) continue
      if (kind === 'note') assert.deepEqual([/^mine\s/.test(await stored(copies[0].id)), await stored(docId)], [true, 'theirs'])
      else assert.deepEqual([await shapes(copies[0].id), await shapes(docId)], [1, 0])
    }
    assert.deepEqual(made, { note: 1, canvas: 1 }, 'copies made')
  })

  const HEAD = 'data:image/png;base64,'.length

  await part('C1 a note over the limit is refused whole, and says so', async () => {
    const n = await inTab('note')
    const big = 12_000_000
    const image = `(d) => d.setData('text/html', '<p>next</p><img src="data:image/png;base64,' + 'A'.repeat(${big}) + '"><p>the end</p>')`
    await paste(n.wc, image)
    const one = await until(() => sizeOf(n.docId, big + HEAD), (v) => v.length > big, 'the first image saved', 15000)
    assert.equal(one.images, 1)
    assert.match(one.end, /the end\s*$/)
    await paste(n.wc, image)
    await until(() => js(n.wc, `document.querySelectorAll('.ProseMirror img').length`), (v) => v === 2, 'the second image in the editor')
    await sleep(4000)
    assert.deepEqual(await sizeOf(n.docId, big + HEAD), one, 'what is stored changed')
    assert.equal(await js(n.wc, `document.querySelector('[data-note-status]').textContent`), 'Not saved')
    assert.match(await js(n.wc, `document.querySelector('[data-note-too-large]')?.textContent ?? ''`), /too large to save/)
    assert.equal(await js(n.wc, `document.querySelectorAll('.ProseMirror img').length`), 2)
    // its tab stays
    assert.equal(await t.dispatch('tab.close', { id: n.itemId }), false)
    assert.equal(await there(n.itemId), true)
    // the last image taken out (Undo), it saves again
    await js(n.wc, `document.querySelector('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', keyCode: 90, metaKey: true, bubbles: true, cancelable: true }))`)
    await until(() => js(n.wc, `document.querySelectorAll('.ProseMirror img').length`), (v) => v === 1, 'the last paste undone')
    await type(n.wc, ' typed after')
    await until(() => sizeOf(n.docId, big + HEAD), (v) => v.end.endsWith('typed after'), 'the note saved again', 15000)
    await until(() => js(n.wc, `document.querySelector('[data-note-status]').textContent + Boolean(document.querySelector('[data-note-too-large]'))`), (v) => v === 'Savedfalse', 'the message gone')
    const now = await sizeOf(n.docId, big + HEAD)
    assert.equal(now.images, 1)
    // over the limit again, and closed without asking: all of it is in a new note
    await paste(n.wc, image)
    await until(() => js(n.wc, `Boolean(document.querySelector('[data-note-too-large]'))`), Boolean, 'the message again', 15000)
    const before = new Set((await copiesOf('note')).map((d) => d.id))
    await t.dispatch('tab.close', { id: n.itemId, force: true })
    const [copy] = await until(async () => (await copiesOf('note')).filter((d) => !before.has(d.id)), (l) => l.length > 0, 'the copy', 5000)
    assert.equal((await sizeOf(copy.id, big + HEAD)).images, 2)
    assert.deepEqual(await sizeOf(n.docId, big + HEAD), now)
    // a command is refused the same way
    const r = await ev((_e, id) => globalThis.__swyr.dispatch('note.setContent', { docId: id, markdown: 'b'.repeat(20_000_001) }), n.docId)
    assert.equal(r.ok, false)
    assert.deepEqual(await sizeOf(n.docId, big + HEAD), now)
  })

  await part('C2 an image that would take the note over the limit is not added', async () => {
    const n = await inTab('note')
    const bytes = 9_000_000
    await paste(n.wc, `(d) => { for (const name of ['first.png', 'second.png']) d.items.add(new File([new Uint8Array(${bytes})], name, { type: 'image/png' })) }`)
    await until(() => sizeOf(n.docId, (bytes / 3) * 4 + HEAD), (v) => v.length > bytes, 'a saved image', 15000)
    await sleep(2500)
    assert.equal((await sizeOf(n.docId, (bytes / 3) * 4 + HEAD)).images, 1)
    assert.equal(await js(n.wc, `document.querySelectorAll('.ProseMirror img').length`), 1, 'both images are in the editor')
    assert.match(await js(n.wc, `document.querySelector('[data-note-image-refused]')?.textContent ?? ''`), /second\.png was not added/)
    assert.equal(await js(n.wc, `document.querySelector('[data-note-status]').textContent`), 'Saved')
    await type(n.wc, 'typed after')
    await until(() => sizeOf(n.docId, (bytes / 3) * 4 + HEAD), (v) => v.end.includes('typed after') && v.images === 1, 'the text after it', 8000)
    assert.equal(await clickText(n.wc, 'OK'), true)
    assert.equal(await js(n.wc, `Boolean(document.querySelector('[data-note-image-refused]'))`), false)
    await t.dispatch('tab.close', { id: n.itemId })
    await gone(n.itemId)
  })

  await part('C3 an image whose file cannot be read does not keep the ones after it out', async () => {
    const n = await inTab('note')
    await js(n.wc, `(() => { const own = FileReader.prototype.readAsDataURL; FileReader.prototype.readAsDataURL = function (f) { if (f.name !== 'broken.png') return own.call(this, f); setTimeout(() => this.onerror?.(new ProgressEvent('error')), 20) } })(), true`)
    await paste(n.wc, `(d) => { for (const name of ['one.png', 'broken.png', 'three.png']) d.items.add(new File([new Uint8Array(300)], name, { type: 'image/png' })) }`)
    await until(() => js(n.wc, `[...document.querySelectorAll('.ProseMirror img')].map((i) => i.alt).join()`), (v) => v === 'one.png,three.png', 'the two images, in their order', 3000)
    assert.match(await js(n.wc, `document.querySelector('[data-note-image-refused]')?.textContent ?? ''`), /^broken\.png was not added: the file could not be read/)
    await until(() => stored(n.docId), (m) => /one\.png/.test(m) && /three\.png/.test(m), 'both saved')
  })

  await part('D1 a mail link clicked in a note goes to the mail app', async () => {
    const links = () => ev(() => globalThis.__swyr.appLinks())
    const n = await inTab('note')
    await js(n.wc, `document.querySelector('button[title="Link"]').click(), true`)
    await until(() => js(n.wc, `Boolean(document.querySelector('input[aria-label="Link address"]'))`), Boolean, 'the link field')
    await js(n.wc, `(() => { const i = document.querySelector('input[aria-label="Link address"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'mailto:someone@example.com'); i.dispatchEvent(new Event('input', { bubbles: true })) })(), true`)
    await sleep(100)
    assert.equal(await clickText(n.wc, 'Apply'), true)
    const spot = await until(() => js(n.wc, `(() => { const r = document.querySelector('.ProseMirror a[href="mailto:someone@example.com"]')?.getBoundingClientRect(); return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null })()`), Boolean, 'the link')
    const before = (await links()).length
    const windows = (await t.state()).windows.length
    const tabs = (await t.state()).items.length
    // nothing goes out without a click
    await js(n.wc, `window.open('mailto:early@example.com'), true`)
    const click = () => send(n.wc, [{ type: 'mouseDown', ...spot, button: 'left', clickCount: 1 }, { type: 'mouseUp', ...spot, button: 'left', clickCount: 1 }])
    await click()
    await until(async () => (await links()).slice(before), (l) => l.length > 0, 'the hand-off', 3000)
    // the same click opens no second one
    await js(n.wc, `window.open('mailto:second@example.com'), true`)
    // (a second press within 500 ms at the same spot is a double click to the editor, which opens no link)
    await sleep(1200)
    assert.deepEqual((await links()).slice(before), ['mailto:someone@example.com'])
    await click()
    await until(async () => (await links()).slice(before), (l) => l.length === 2, 'a second click', 3000)
    // another kind of app link opens nothing, each with an unused click on the title of the note
    const title = await js(n.wc, `(() => { const r = document.querySelector('.note-title').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
    const fresh = async (u) => {
      await send(n.wc, [{ type: 'mouseDown', ...title, button: 'left', clickCount: 1 }, { type: 'mouseUp', ...title, button: 'left', clickCount: 1 }])
      await sleep(100)
      await js(n.wc, `window.open(${JSON.stringify(u)}), true`)
      await sleep(300)
      return (await links()).slice(before + 2)
    }
    for (const u of ['tel:123', 'facetime:someone@example.com', 'sms:123', 'vscode://file/x', 'javascript:alert(1)', 'file:///etc/hosts']) assert.deepEqual(await fresh(u), [], u + ' went out')
    // (such a click does open a mail link)
    assert.deepEqual(await fresh('mailto:third@example.com'), ['mailto:third@example.com'])
    // an old click opens nothing
    await sleep(2200)
    await js(n.wc, `window.open('mailto:late@example.com'), true`)
    await sleep(300)
    assert.deepEqual((await links()).slice(before), ['mailto:someone@example.com', 'mailto:someone@example.com', 'mailto:third@example.com'])
    const s = await t.state()
    assert.deepEqual([s.windows.length, s.items.length], [windows, tabs])
    await t.dispatch('tab.close', { id: n.itemId })
    await gone(n.itemId)
  })
} finally {
  await t.close()
}
if (!ran) throw new Error('no step is named so: ' + only.join(','))
if (failed.length) {
  console.log(`notes179: FAILED ${failed.length}:\n  ${failed.join('\n  ')}`)
  process.exit(1)
}
console.log('notes179: passed')
