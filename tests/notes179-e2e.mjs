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
// N179_ONLY=A[,B1] runs only the steps whose name starts so. A step that fails does not end the run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'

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
    const copiesOf = async (kind) => (await t.dispatch('documents.list', { kind })).filter((d) => /\(your copy\)$/.test(d.title))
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
} finally {
  await t.close()
}
if (!ran) throw new Error('no step is named so: ' + only.join(','))
if (failed.length) {
  console.log(`notes179: FAILED ${failed.length}:\n  ${failed.join('\n  ')}`)
  process.exit(1)
}
console.log('notes179: passed')
