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
console.log('documents e2e passed')
