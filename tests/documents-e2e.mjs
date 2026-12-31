// Headless flows for notes, canvases and Live Folders (round 3b).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const step = (name) => console.log('step', name)
const docsDir = path.join(t.userData, 'documents')
const tmp = tmpDir('swyr-live-')

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')

  step('note.new defaults the title and writes a document file')
  const noteItem = await t.dispatch('note.new', {})
  let s = await t.waitFor((s) => s.items.some((i) => i.id === noteItem), 'note item')
  const note = s.items.find((i) => i.id === noteItem)
  assert.equal(note.kind, 'note')
  assert.equal(note.section, 'today')
  assert.match(note.url, /^swyr:\/\/note\/note_/)
  const docId = note.url.split('/').pop()
  await t.dispatch('note.setContent', { itemId: noteItem, markdown: '- [ ] task one\n- [x] done' })
  // the note's file is written a moment after a change (300 ms, 2 s at most while changes keep coming: DocumentStore.ts);
  // the third second is margin for a loaded machine
  const read = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(docsDir, docId + '.json'), 'utf8'))
    } catch {
      return null
    }
  }
  for (const end = Date.now() + 3000; !/task one/.test(read()?.markdown ?? '') && Date.now() < end; ) await sleep(50)
  const onDisk = read()
  assert.ok(onDisk, 'the note has a file')
  assert.equal(onDisk.kind, 'note')
  assert.equal(onDisk.title, 'Untitled note')
  assert.match(onDisk.markdown, /task one/)

  step('renaming the note renames its sidebar item')
  await t.dispatch('note.setTitle', { docId, title: 'Plans' })
  s = await t.waitFor((s) => s.items.find((i) => i.id === noteItem)?.title === 'Plans', 'renamed item')

  step('closing the note keeps its document; Library delete removes it')
  await t.dispatch('tab.close', { id: noteItem })
  await sleep(300)
  assert.equal((await t.dispatch('note.get', { docId }))?.title, 'Plans')
  const list = await t.dispatch('documents.list', { kind: 'note' })
  assert.ok(list.some((d) => d.id === docId))
  await t.dispatch('documents.delete', { docId })
  await sleep(300)
  assert.equal(await t.dispatch('note.get', { docId }), null)
  assert.ok(!fs.existsSync(path.join(docsDir, docId + '.json')))
  s = await t.state()
  assert.ok(!s.archive.some((a) => a.item.url.includes(docId)))

  step('canvas commands work without the page open')
  const canvasItem = await t.dispatch('canvas.new', { title: 'Board', activate: false })
  await t.dispatch('canvas.addText', { itemId: canvasItem, text: 'hi', x: 10, y: 10 })
  await t.dispatch('canvas.addLink', { itemId: canvasItem, url: 'https://example.com', title: 'Ex' })
  const els = await t.dispatch('canvas.getElements', { itemId: canvasItem })
  assert.equal(els.length, 2)
  assert.equal(els[1].link, 'https://example.com')
  assert.equal(await t.dispatch('canvas.addLink', { itemId: canvasItem, url: 'javascript:alert(1)' }), false)

  step('live folder refresh replaces children but keeps one the user opened')
  const fixture = path.join(tmp, 'items.json')
  fs.writeFileSync(fixture, JSON.stringify([{ title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/' }]))
  const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'test', sourceConfig: { fixture } })
  s = await t.waitFor((s) => s.items.filter((i) => i.parentId === lf).length === 2, 'two children')
  const b = s.items.find((i) => i.parentId === lf && i.title === 'B')
  assert.equal(b.section, 'pinned')
  assert.equal(b.pinnedUrl, 'https://b.example/')
  await t.dispatch('tab.activate', { id: b.id })
  fs.writeFileSync(fixture, JSON.stringify([{ title: 'C', url: 'https://c.example/' }, { title: 'A2', url: 'https://a.example/' }]))
  await t.dispatch('liveFolder.refresh', { itemId: lf })
  s = await t.state()
  const kids = s.items.filter((i) => i.parentId === lf).sort((x, y) => x.order - y.order)
  assert.deepEqual(kids.map((k) => k.title), ['C', 'A2', 'B'])
  assert.equal(s.items.find((i) => i.id === lf).live.error, null)

  step('a broken source reports its error on the folder')
  await t.dispatch('liveFolder.edit', { itemId: lf, sourceConfig: { fixture: path.join(tmp, 'missing.json') } })
  const r = await t.dispatch('liveFolder.refresh', { itemId: lf })
  assert.equal(r.ok, false)
  s = await t.state()
  assert.ok(s.items.find((i) => i.id === lf).live.error)

  step('the GitHub token goes to the encrypted secrets file, never onto the item or into settings')
  await t.dispatch('liveFolder.edit', { itemId: lf, name: 'PRs', source: 'github-prs', sourceConfig: { query: 'repo:a/b', token: 'tok123' } })
  s = await t.state()
  const folder = s.items.find((i) => i.id === lf)
  assert.equal(folder.title, 'PRs')
  assert.deepEqual(folder.live.sourceConfig, { query: 'repo:a/b' })
  assert.equal(s.settings.githubToken, undefined)
  assert.equal(await t.dispatch('liveFolder.hasToken'), true)

  step('moving a Live Folder to another space takes its children along, in order')
  const before = s.items.filter((i) => i.parentId === lf).sort((x, y) => x.order - y.order).map((k) => k.id)
  await t.dispatch('space.new', { name: 'Elsewhere' })
  s = await t.waitFor((s) => s.spaces.some((x) => x.name === 'Elsewhere'), 'second space')
  const elsewhere = s.spaces.find((x) => x.name === 'Elsewhere').id
  await t.dispatch('tab.move', { itemId: lf, spaceId: elsewhere, section: 'pinned' })
  s = await t.waitFor((s) => s.items.find((i) => i.id === lf)?.spaceId === elsewhere, 'live folder moved')
  const movedKids = s.items.filter((i) => i.parentId === lf).sort((x, y) => x.order - y.order)
  assert.deepEqual(movedKids.map((k) => k.id), before)
  assert.ok(movedKids.every((k) => k.spaceId === elsewhere && k.section === 'pinned'))

  step('liveFolder.delete removes the folder and its children')
  await t.dispatch('liveFolder.delete', { itemId: lf })
  s = await t.state()
  assert.ok(!s.items.some((i) => i.id === lf || i.parentId === lf))

} finally {
  await t.close()
}

// a board whose shapes are saved as something else than a list, and a note whose text is no text (BUGS.md row 2985)
{
  const userData = tmpDir('swyr-docs-damaged-')
  const dir = path.join(userData, 'documents')
  fs.mkdirSync(dir)
  const file = (id) => path.join(dir, id + '.json')
  const shape = { id: 'shape1', type: 'rectangle', x: 10, y: 10, width: 50, height: 50 }
  const board = JSON.stringify({ id: 'canvas_a', kind: 'canvas', title: 'Damaged', elements: { 0: shape }, appState: {}, files: {}, updatedAt: 1 })
  const note = JSON.stringify({ id: 'note_a', kind: 'note', title: 'Damaged note', markdown: ['the words'], updatedAt: 1 })
  fs.writeFileSync(file('canvas_a'), board)
  fs.writeFileSync(file('note_a'), note)
  /** the copies kept of a document's file */
  const copies = (id) => fs.readdirSync(dir).filter((f) => f.startsWith(id + '.json.corrupt-')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
  const start = async () => {
    const l = await launch({ userData })
    await l.waitFor((x) => x.windows?.length === 1, 'window')
    return l
  }
  /** whether the window says so within 5 s */
  const says = (l, what) => l.waitFor((x) => x.windows[0].overlay?.kind === 'toast' && x.windows[0].overlay.message.includes(what), 'the message', 5000).then(() => true, () => false)
  const told = {}

  step('a damaged board that is only panned is not written over')
  let d = await start()
  try {
    await d.dispatch('document.open', { docId: 'canvas_a' })
    told.canvas = await says(d, 'canvas could not be read')
    const pan = () =>
      d.app.evaluate(({ webContents }) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'swyr://canvas/canvas_a')
        wc?.sendInputEvent({ type: 'mouseWheel', x: 500, y: 450, deltaX: 0, deltaY: -120, canScroll: true })
      })
    const place = async () => (await d.dispatch('canvas.get', { docId: 'canvas_a' })).appState.scrollY
    const at = await place()
    for (const end = Date.now() + 15000; (await place()) === at; await sleep(300)) {
      assert.ok(Date.now() < end, 'the board was not panned')
      await pan()
    }
    // (longer than a change waits before it is written)
    await sleep(2500)
  } finally {
    await d.close()
  }
  assert.equal(fs.readFileSync(file('canvas_a'), 'utf8'), board, 'the damaged board was written over')
  assert.deepEqual(copies('canvas_a'), [])

  step('a damaged board or note that is changed is kept beside the new file')
  d = await start()
  try {
    assert.ok(await d.dispatch('canvas.addText', { docId: 'canvas_a', text: 'new' }))
    await d.dispatch('document.open', { docId: 'note_a' })
    told.note = await says(d, 'note could not be read')
    await d.dispatch('note.setContent', { docId: 'note_a', markdown: 'new words' })
  } finally {
    await d.close()
  }
  assert.deepEqual(copies('canvas_a'), [board])
  assert.deepEqual(copies('note_a'), [note])
  assert.equal(JSON.parse(fs.readFileSync(file('canvas_a'), 'utf8')).elements.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(file('note_a'), 'utf8')).markdown, 'new words')
  assert.deepEqual(told, { canvas: true, note: true }, 'the person was not told')

  step('a change that waits, as no copy of the damaged file can be made, is said and is saved once one can')
  fs.writeFileSync(file('note_b'), note.replace('note_a', 'note_b'))
  d = await start()
  try {
    await d.dispatch('document.open', { docId: 'note_b' })
    assert.ok(await says(d, 'note could not be read'))
    fs.chmodSync(dir, 0o555)
    await d.dispatch('note.setContent', { docId: 'note_b', markdown: 'new words' })
    assert.ok(await says(d, 'are not saved'), 'the person was not told that the change is not saved')
    assert.equal(fs.readFileSync(file('note_b'), 'utf8'), note.replace('note_a', 'note_b'))
  } finally {
    fs.chmodSync(dir, 0o755)
    await d.close()
  }
  assert.deepEqual(copies('note_b'), [note.replace('note_a', 'note_b')])
  assert.equal(JSON.parse(fs.readFileSync(file('note_b'), 'utf8')).markdown, 'new words')
}
// notes and canvases whose files do not parse, are empty or cannot be read (BUGS.md row 2986)
{
  const userData = tmpDir('swyr-docs-unread-')
  const dir = path.join(userData, 'documents')
  const file = (id) => path.join(dir, id + '.json')
  const start = async () => {
    const l = await launch({ userData })
    await l.waitFor((x) => x.windows?.length === 1, 'window')
    return l
  }
  /** what the code gives in the page at this address, which is waited for until it gives something */
  const inPage = async (l, address, code, label) => {
    for (const end = Date.now() + 15000; Date.now() < end; await sleep(100)) {
      const got = await l.app.evaluate(
        ({ webContents }, [a, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(a))?.executeJavaScript(c, true),
        [address, code]
      ).catch(() => null)
      if (got) return got
    }
    throw new Error('timeout waiting for ' + label)
  }
  const row = (id) => `document.querySelector('[data-doc="${id}"]')`
  const message = (l, what) => l.waitFor((x) => x.windows[0].overlay?.kind === 'toast' && x.windows[0].overlay.message.includes(what), `the message "${what}"`, 5000)

  step('documents are made, and then their files are damaged')
  let d = await start()
  const made = {}
  try {
    for (const [name, kind] of [['cut', 'note'], ['empty', 'note'], ['locked', 'note'], ['gone', 'note'], ['board', 'canvas']]) {
      const itemId = await d.dispatch(kind + '.new', { title: 'Plans ' + name, activate: false })
      made[name] = { itemId, kind, id: (await d.state()).items.find((i) => i.id === itemId).url.split('/').pop() }
    }
    await d.dispatch('note.setContent', { docId: made.cut.id, markdown: 'the words' })
  } finally {
    await d.close()
  }
  const cut = (id) => fs.readFileSync(file(id), 'utf8').slice(0, -12)
  const bytes = { cut: cut(made.cut.id), empty: '', locked: fs.readFileSync(file(made.locked.id), 'utf8'), board: cut(made.board.id) }
  for (const [name, text] of Object.entries(bytes)) fs.writeFileSync(file(made[name].id), text)
  fs.chmodSync(file(made.locked.id), 0o000)
  fs.unlinkSync(file(made.gone.id))
  const unread = Object.keys(bytes)
  const failures = []
  const check = (what, fn) => {
    try {
      fn()
    } catch (err) {
      failures.push(`${what}: ${err.message.split('\n')[0]}`)
    }
  }

  d = await start()
  try {
    step('the Library lists a document whose file could not be read, and says so')
    for (const kind of ['note', 'canvas']) {
      const listed = await d.dispatch('documents.list', { kind })
      check(`the list of kind ${kind}`, () => assert.deepEqual(listed.map((x) => x.title).sort(), unread.filter((n) => made[n].kind === kind).map((n) => 'Plans ' + n).sort()))
    }
    await d.dispatch('library.open', { section: 'notes' })
    const { id, itemId } = made.cut
    const text = await inPage(d, 'swyr://library', `${row(id)}?.innerText`, 'the row in the Library').catch((err) => err.message)
    check('the row', () => assert.match(text, /could not be read/))

    step('its page says that it could not be read; clicks and typing there change no file')
    if (failures.length) await d.dispatch('tab.activate', { id: itemId })
    else await inPage(d, 'swyr://library', `(() => { const b = [...(${row(id)}?.querySelectorAll('button') ?? [])].find((x) => x.innerText.trim() === 'Open'); b?.click(); return Boolean(b) })()`, 'Open')
    for (const name of [...unread, 'gone']) {
      const { kind, id: doc, itemId: item } = made[name]
      if (name !== 'cut') await d.dispatch('tab.activate', { id: item })
      const said = await inPage(d, `swyr://${kind}/${doc}`, `document.querySelector('h1')?.innerText && document.body.innerText`, `the page of ${name}`)
      check(`the page of ${name}`, () => {
        assert.equal(/could not be read/.test(said), name !== 'gone', said)
        assert.equal(/no longer exists|was deleted/.test(said), name === 'gone', said)
      })
      if (name !== 'gone') await message(d, 'could not be read').catch((err) => failures.push(`${name}: ${err.message}`))
      await d.app.evaluate(({ webContents }, address) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)
        for (const y of [80, 300, 400]) for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 400, y, button: 'left', clickCount: 1 })
        for (const keyCode of ['a', 'b', 'Enter']) for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode })
      }, `swyr://${kind}/${doc}`)
      const save = kind === 'note' ? ['note.setContent', { docId: doc, markdown: 'x', baseRev: 0 }] : ['canvas.save', { docId: doc, elements: [], appState: {}, files: {}, baseRev: 0 }]
      assert.equal(await d.dispatch(...save), false)
      await d.dispatch(kind + '.setTitle', { docId: doc, title: 'x' })
      if (name !== 'gone') {
        const title = (await d.state()).items.find((i) => i.id === item).title
        check(`the name of ${name} in the sidebar`, () => assert.equal(title, 'Plans ' + name))
      }
      await d.dispatch('overlay.close', {})
    }

    step('an export says that it holds none of them')
    const out = path.join(userData, 'export.json')
    assert.equal(await d.dispatch('data.export', { path: out }), out)
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).documents.documents, [])
    await message(d, '4 notes or canvases could not be read').catch((err) => failures.push(`the export: ${err.message}`))
    // (longer than a change waits before it is written)
    await sleep(2500)
  } finally {
    await d.close()
    fs.chmodSync(file(made.locked.id), 0o600)
  }
  for (const name of unread) assert.equal(fs.readFileSync(file(made[name].id), 'utf8'), bytes[name], `the file of ${name} was changed`)
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.json')).sort(), unread.map((n) => made[n].id + '.json').sort())
  assert.ok(!failures.length, failures.join('\n'))

  step('a file that can be read again is shown again; Delete in the Library takes one that cannot')
  d = await start()
  try {
    assert.equal((await d.dispatch('note.get', { docId: made.locked.id })).title, 'Plans locked')
    await d.dispatch('library.open', { section: 'notes' })
    const press = (label) => inPage(d, 'swyr://library', `(() => { const b = [...(${row(made.cut.id)}?.querySelectorAll('button') ?? [])].find((x) => x.innerText.trim() === '${label}'); b?.click(); return Boolean(b) })()`, label)
    await press('Delete')
    await press('Delete for good')
    await d.waitFor((x) => !x.items.some((i) => i.id === made.cut.itemId), 'its tab gone')
    assert.equal(fs.existsSync(file(made.cut.id)), false)
    assert.deepEqual((await d.dispatch('documents.list', { kind: 'note' })).map((x) => x.id).sort(), [made.empty.id, made.locked.id].sort())
  } finally {
    await d.close()
  }
}
// a note the editor cannot display (BUGS.md row 2988)
{
  const userData = tmpDir('swyr-docs-stored-')
  const dir = path.join(userData, 'documents')
  fs.mkdirSync(dir)
  const file = (id) => path.join(dir, id + '.json')
  const words = (id) => JSON.parse(fs.readFileSync(file(id), 'utf8')).markdown
  const stored = '\n<b>first</b> &amp; **second**\n\n> a) b\nc\n'
  const bytes = {}
  for (const [id, markdown] of [['note_stored', stored], ['note_fine', 'fine **words**'], ['note_later', 'later words']]) {
    bytes[id] = JSON.stringify({ id, kind: 'note', title: 'Plans', markdown, updatedAt: 1 })
    fs.writeFileSync(file(id), bytes[id])
  }
  const start = async () => {
    const l = await launch({ userData })
    await l.waitFor((x) => x.windows?.length === 1, 'window')
    return l
  }
  const inPage = (l, id, code) =>
    l.app.evaluate(
      ({ webContents }, [address, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)?.executeJavaScript(c, true),
      [`swyr://note/${id}`, code]
    )
  const until = async (fn, label, ms = 15000) => {
    for (const by = Date.now() + ms; Date.now() < by; await sleep(100)) {
      const got = await fn().catch(() => null)
      if (got) return got
    }
    throw new Error('timeout waiting for ' + label)
  }
  /** what the page shows: the text the person can see, the notice, and whether there is an editor to write in */
  const page = (l, id) =>
    inPage(l, id, `(() => {
      const seen = (e) => Boolean(e?.checkVisibility())
      const plain = document.querySelector('[data-note-stored]'), editor = document.querySelector('.note-prose')
      return {
        plain: seen(plain) ? plain.textContent : null,
        elements: plain?.childElementCount ?? null,
        editor: seen(editor) ? editor.innerText.trim() : null,
        editable: seen(editor) && editor.isContentEditable,
        toolbar: seen(document.querySelector('[role="toolbar"]')),
        notice: document.querySelector('[data-note-not-shown]')?.innerText ?? null,
        status: document.querySelector('[data-note-status]')?.innerText ?? null,
        unsaved: document.documentElement.hasAttribute('data-unsaved')
      }
    })()`)
  const open = async (l, id) => {
    await l.dispatch('document.open', { docId: id })
    await until(() => inPage(l, id, `document.querySelector('.note-title')?.value === 'Plans'`), 'the page of ' + id)
    await sleep(300)
  }
  /** a click in the text and a few keys, as the person types them */
  const type = (l, id, keys = ['z', 'Enter', 'y', 'Backspace']) =>
    l.app.evaluate(({ webContents }, [address, all]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)
      for (const kind of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type: kind, x: 400, y: 330, button: 'left', clickCount: 1 })
      for (const keyCode of all) for (const kind of keyCode.length > 1 ? ['keyDown', 'keyUp'] : ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type: kind, keyCode })
    }, [`swyr://note/${id}`, keys])
  const paste = (l, id, text) =>
    inPage(l, id, `(() => {
      const data = new DataTransfer()
      data.setData('text/plain', ${JSON.stringify(text)})
      document.querySelector('.note-prose').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      return true
    })()`)
  const failures = []
  const check = (what, fn) => {
    try {
      fn()
    } catch (err) {
      failures.push(`${what}: ${err.message}`)
    }
  }
  const plainly = { plain: stored, elements: 0, editor: null, editable: false, toolbar: false, status: '', unsaved: false }
  const shownAsStored = (what, got) =>
    check(what, () => {
      const { notice, ...rest } = got
      assert.deepEqual(rest, plainly)
      assert.match(notice ?? '', /^this note could not be displayed as formatted text/)
    })

  step('a note the editor cannot display is shown as stored, and typing there writes nothing')
  let d = await start()
  try {
    await open(d, 'note_stored')
    shownAsStored('the page', await page(d, 'note_stored'))
    await type(d, 'note_stored')
    // (longer than typing and a change wait before they are written)
    await sleep(3500)
    shownAsStored('the page after typing', await page(d, 'note_stored'))
    check('the file after typing', () => assert.equal(fs.readFileSync(file('note_stored'), 'utf8'), bytes.note_stored))
    await type(d, 'note_stored')
  } finally {
    await d.close()
  }
  check('the file after typing and quitting', () => assert.equal(fs.readFileSync(file('note_stored'), 'utf8'), bytes.note_stored))
  assert.ok(!failures.length, failures.join('\n'))

  step('its name can be changed, closing its tab writes nothing, and the Library lists it with its first line')
  d = await start()
  try {
    await open(d, 'note_stored')
    await inPage(d, 'note_stored', `(() => { const t = document.querySelector('.note-title'); t.focus(); t.select(); return true })()`)
    await d.app.evaluate(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'swyr://note/note_stored').insertText('Other name'))
    await until(async () => (await d.dispatch('note.get', { docId: 'note_stored' })).title === 'Other name', 'the new name')
    await type(d, 'note_stored')
    await d.dispatch('tab.close', { id: (await d.state()).items.find((i) => i.url === 'swyr://note/note_stored').id })
    await sleep(500)
    const listed = await d.dispatch('documents.list', { kind: 'note' })
    assert.equal(listed.length, 3)
    assert.match(listed.find((x) => x.id === 'note_stored').preview, /first/)

    step('a note that is displayed takes typing and a paste of such a text, and saves them')
    await open(d, 'note_fine')
    const { notice, ...fine } = await page(d, 'note_fine')
    assert.deepEqual([notice, fine.plain, fine.editor, fine.editable, fine.toolbar], [null, null, 'fine words', true, true])
    await type(d, 'note_fine', ['z'])
    await until(async () => words('note_fine').includes('z'), 'the typed text in the file')
    await paste(d, 'note_fine', stored)
    await until(async () => /first.*second/.test(words('note_fine')), 'the pasted text in the file')
    assert.match(words('note_fine'), /fine/)
    assert.match((await page(d, 'note_fine')).editor, /<b>first<\/b> &amp;/)

    step('a text that comes from elsewhere while the page is open follows the same rule, both ways')
    await open(d, 'note_later')
    await d.dispatch('note.setContent', { docId: 'note_later', markdown: stored })
    await until(async () => (await page(d, 'note_later')).plain !== null, 'the stored text')
    shownAsStored('the page after a change', await page(d, 'note_later'))
    await type(d, 'note_later')
    await sleep(3500)
    assert.equal(words('note_later'), stored)
    await d.dispatch('note.setContent', { docId: 'note_later', markdown: 'read again' })
    await until(async () => (await page(d, 'note_later')).editor === 'read again', 'the formatted text')
    assert.equal((await page(d, 'note_later')).notice, null)
    await type(d, 'note_later', ['z'])
    await until(async () => /z/.test(words('note_later')), 'the typed text in the file')

    step('such a text that is picked over what was typed here is not written over either')
    await type(d, 'note_later', ['q'])
    await d.dispatch('note.setContent', { docId: 'note_later', markdown: stored })
    await until(() => inPage(d, 'note_later', `(() => { const b = [...document.querySelectorAll('[data-note-conflict] button')].find((x) => x.innerText === 'Use Other Version'); b?.click(); return Boolean(b) })()`), 'the question')
    await until(async () => (await page(d, 'note_later')).plain !== null, 'the stored text')
    shownAsStored('the page after the choice', await page(d, 'note_later'))
    await type(d, 'note_later')
  } finally {
    await d.close()
  }
  assert.equal(words('note_later'), stored)
  assert.equal(words('note_stored'), stored)
  assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(bytes).map((id) => id + '.json').sort())
  assert.ok(!failures.length, failures.join('\n'))
}
console.log('documents e2e passed')
