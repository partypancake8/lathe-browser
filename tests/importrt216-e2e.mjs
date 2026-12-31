// Export lathe Data, then Import lathe Data of that file: what does not come back is counted, and the person is told after
// the export and after the import. Headless; the files are written and changed in a temporary folder, and pages come from a
// local server.
//   R1  a note that the cleaning of the import changes is counted and told after the export, in the question and after the
//       import; the export file has the note as it was; a note it does not change is not counted
//   R2  the cleaning takes the images, links and HTML of these examples out of a note, and their text stays (with a control)
//   R3  a tab with a note in a split and a pinned local file do not come back, and the export and the import say so; the
//       note itself stays, and a web tab, a folder, a bookmark and a canvas come back
//   R4  tabs left out for their address are counted by kind
//   R6  a split's layout, the colours of a space, and other details that come in as something else are counted
//   R5  on a canvas SVG, AVIF, BMP and large images, a frame, a mail link and the data of another program do not come back,
//       and the export and the import say so
//   R7  a note, R10 a drawing and R11 a file over the limit: the person is told after the export, and the import refuses
//       the file whole; R11 a file of exactly 20 MB comes in
//   R8  an export that fails half way, or in a folder that takes no new file, leaves the file before it as it was, leaves
//       no other file there, and the person is told; one that works replaces it, also where the volume takes no modes
//   R9  a refused file changes nothing
//   R12 closed tabs that go with a left out entry, closed tabs over the limit of the archive, a second note with the same
//       id, texts cut short, and rules, shortcuts and spaces that are left out are counted
//   R13 the Import button in Settings, whose tab the import closes: the window says what was left out
//   R14 with no window open an export that fails says why in a box
//   R15 a file with more profiles, spaces, sidebar items or notes than an import takes is refused and changes nothing
//   R16 also one with very large settings; and a very deep value that an import does not take keeps no file from coming in
//   R17 an export that cannot be read back: the person is told that it was not checked, not that an import refuses it
//   R19 a < before a letter in a block of code, in code within a line and in text, and an open comment, come back with &lt;
//       and all the text after it, a tag in text goes, and the export counts the notes that change
//   R18 a file with a drawing over the limit, from the button in Settings: refused whole, and Settings says why
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('importrt216', 12)

const only = (process.env.IMPORTRT216_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('importrt216: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('importrt216: FAIL', id, label, '\n  ', String(err?.stack || err).slice(0, 1500).split('\n').slice(0, 20).join('\n   '))
  }
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout waiting for ' + label)
    await sleep(100)
  }
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' }).end(`<!doctype html><title>page ${pathname}</title><p>plain`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`

const work = fs.realpathSync(tmpDir('swyr-importrt216-'))
const inWork = (name) => path.join(work, name)
const b64 = (kind, bytes) => `data:image/${kind};base64,${Buffer.from(bytes).toString('base64')}`
const SVG = b64('svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="teal"/></svg>')
// a 1 x 1 bitmap
const BMP = b64('bmp', Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000130b0000130b000000000000000000000000ff00', 'hex'))

// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host; and a write into the
// folder named in __fail216 stops half way as on a full disk; __noModes216: no file takes a mode; the Import button in Settings, which opens a panel, runs the
// command with the file named in __file216 (a page may not name one)
const setup = inWork('setup.cjs')
fs.writeFileSync(
  setup,
  `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
const fs = require('node:fs')
const { writeFileSync } = fs
const { writeFile, open } = fs.promises
const fails = (p) => typeof p === 'string' && globalThis.__fail216 && p.startsWith(globalThis.__fail216)
const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
fs.writeFileSync = function (p, data, ...rest) {
  if (!fails(p)) return writeFileSync.call(this, p, data, ...rest)
  writeFileSync.call(this, p, data.slice(0, data.length / 2), ...rest)
  throw full()
}
fs.promises.writeFile = async function (p, data, ...rest) {
  if (!fails(p)) return writeFile.call(this, p, data, ...rest)
  await writeFile.call(this, p, data.slice(0, data.length / 2), ...rest)
  throw full()
}
fs.promises.open = async function (p, ...rest) {
  const handle = await open.call(this, p, ...rest)
  if (globalThis.__noModes216) handle.chmod = async () => Promise.reject(Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' }))
  if (fails(p)) {
    const write = handle.writeFile.bind(handle)
    handle.writeFile = async (data) => {
      await write(data.slice(0, data.length / 2))
      throw full()
    }
  }
  return handle
}
const { ipcMain } = require('electron')
const { handle } = ipcMain
ipcMain.handle = function (channel, fn) {
  if (channel !== 'swyr:invoke') return handle.call(this, channel, fn)
  return handle.call(this, channel, (event, command, payload) => (command === 'data.import' && globalThis.__file216 ? globalThis.__swyr.dispatch(command, { path: globalThis.__file216 }) : fn(event, command, payload)))
}
`
)
delete process.env.SWYR_TEST_HOST_RULES
const t = await launch({ require: [setup] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const item = (s, id) => s.items.find((i) => i.id === id)
const docOf = async (id) => item(await t.waitFor((s) => item(s, id), 'the item'), id).url.split('/').pop()
const id = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`
/** runs code in the page at an address */
const inPage = (url, code) =>
  ev(
    async ({ webContents }, [u, c]) => {
      const wc = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u)
      return wc ? wc.executeJavaScript(c) : null
    },
    [url, code]
  )
const exportTo = async (name) => {
  const file = inWork(name)
  assert.equal(await t.dispatch('data.export', { path: file }), file)
  return file
}
/** a copy of an export with changes */
const changed = (file, name, change) => {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'))
  change(d)
  fs.writeFileSync(inWork(name), JSON.stringify(d))
  return inWork(name)
}
const importFrom = async (file, more = {}) => {
  const r = await t.dispatch('data.import', { path: file, ...more })
  assert.ok(r && !r.error, 'the import was refused: ' + JSON.stringify(r))
  return r
}
const notice = async () => (await t.state()).windows[0].overlay?.message ?? ''
const newNote = async (markdown) => {
  const itemId = await t.dispatch('note.new', { activate: false })
  const docId = await docOf(itemId)
  await t.dispatch('note.setContent', { docId, markdown })
  return { itemId, docId, url: `swyr://note/${docId}` }
}
const newCanvas = async (elements, files = {}) => {
  const itemId = await t.dispatch('canvas.new', { activate: false })
  const docId = await docOf(itemId)
  await t.dispatch('canvas.save', { docId, elements, files, appState: {} })
  return { itemId, docId, url: `swyr://canvas/${docId}` }
}
const note = async (docId) => (await t.dispatch('note.get', { docId }))?.markdown
const shape = (type, more = {}) => ({ id: crypto.randomBytes(8).toString('hex'), type, x: 0, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 7, version: 3, versionNonce: 9, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...more })
const picture = (fileId, more = {}) => shape('image', { fileId, status: 'saved', scale: [1, 1], crop: null, ...more })
const files = (map) => Object.fromEntries(Object.entries(map).map(([k, dataURL]) => [k, { id: k, dataURL, mimeType: /^data:([^;]+)/.exec(dataURL)[1], created: 5 }]))
/** everything an import can change (the icon of a site can come at any time) */
const everything = async () => {
  const s = await t.state()
  const items = s.items.map((i) => ({ ...i, favicon: null, faviconHost: null }))
  return { items, spaces: s.spaces, profiles: s.profiles, archive: s.archive, bookmarks: s.bookmarks, settings: s.settings, documents: await t.dispatch('documents.list', {}) }
}
const short = (o) => JSON.stringify(o)?.slice(0, 300)
const NEVER = 'The file has no history or passwords, and an import leaves out page styles, site permissions, extensions and some settings.'
/** what is said after an export of which an import would leave that out */
const saved = (left) => (left ? `Saved. An import on this Mac would not bring all of it back. ${left} ${NEVER}` : `Saved. ${NEVER}`)
const REFUSED = 'Saved, but an import will refuse this file. '
const NOT = 'Left out (not allowed in an import): '
/** what the window says, which goes with that */
const told = async () => {
  const said = await notice()
  await t.dispatch('overlay.close')
  return said
}
/** nothing changes while a file is refused for that reason */
const refusedFor = async (file, reason) => {
  const before = await everything()
  const r = await t.dispatch('data.import', { path: file })
  assert.equal(r?.error, reason, short(r))
  assert.deepEqual(await everything(), before, path.basename(file))
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  // (a dark board draws an SVG in other colours)
  await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s`, appearance: 'light' })
  assert.equal((await t.state()).settings.searchEngine, `${web}/search?q=%s`)
  await t.dispatch('tab.new', { url: `${web}/start` })

  await part('R1', 'a note the cleaning changes is counted, and the person is told', async () => {
    const plain = '# Plain\n\n```js\nfor (let i = 0; i < n; i++) total += list[i]\n```\n\nInline `x[0] < y` and a [page](https://a.example/p)'
    const code = 'Before\n\n```js\nif (a<b) run()\n```\n\nand [mail](mailto:me@a.example) after'
    const o = await newNote(plain)
    await exportTo('r1-plain.json')
    assert.equal(await told(), saved(''))
    const n = await newNote(code)
    const file = await exportTo('r1.json')
    const said = await told()
    assert.equal(said, saved("Changed by the import's cleaning: 1 note."))
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).documents.documents.find((x) => x.id === n.docId).markdown, code)
    for (const x of [o, n]) await t.dispatch('note.setContent', { docId: x.docId, markdown: 'changed later' })
    const r = await importFrom(file)
    assert.equal(await note(o.docId), plain)
    const got = await note(n.docId)
    assert.ok(got.startsWith('Before') && !got.includes('a<b') && !got.includes('mailto:'), 'the note was not changed: ' + got)
    assert.equal(got, code.replace('(mailto:me@a.example)', '').replace('a<b', 'a&lt;b'))
    assert.equal(said, saved(r.leftOut))
    assert.ok(r.question.detail.includes(r.leftOut), 'the question before the import does not say it: ' + r.question.detail)
    assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${r.leftOut}`)
  })

  await part('R2', 'the images, links and HTML of these examples do not come in with a note, and the text stays', async () => {
    const far = (n) => `${web}/hostile-${n}.png`
    const hostile = [
      `kept1 <img src="${far(1)}" onerror="fetch('${web}/hostile-error')"> kept2`,
      '[kept3](javascript:fetch(1)) [kept4](data:text/html,x) [kept5](java&#115;cript:fetch(1))',
      `![kept6](${far(6)}) ![kept7][r] kept8`,
      `[r]: ${far(7)}`,
      `<script>fetch('${web}/hostile-script')</script>`,
      `- [ ] kept9\n\n  <a href="javascript:fetch(1)">kept10</a> ![a](${far(10)})`,
      `<a href="file:///etc/hosts">kept11</a> <iframe src="${web}/hostile-frame"></iframe> kept12`
    ].join('\n\n')
    const n = await newNote('')
    const file = changed(await exportTo('r2.json'), 'r2-hostile.json', (d) => (d.documents.documents.find((x) => x.id === n.docId).markdown = hostile))
    await importFrom(file)
    const look = `(() => { const p = document.querySelector('.ProseMirror'); return p && { text: p.innerText, images: [...p.querySelectorAll('img')].map((x) => x.getAttribute('src')), links: [...p.querySelectorAll('a')].map((x) => x.getAttribute('href')), other: p.querySelectorAll('script,iframe,[onerror],[onclick]').length } })()`
    await t.dispatch('tab.activate', { id: n.itemId })
    const got = await until(async () => {
      const v = await inPage(n.url, look).catch(() => null)
      return v?.text.includes('kept12') ? v : null
    }, 'the note')
    for (const i of [1, 2, 3, 4, 5, 8, 9, 10, 11, 12]) assert.ok(got.text.includes('kept' + i), `kept${i} is not in ${got.text}`)
    assert.deepEqual({ images: got.images.filter((x) => !x?.startsWith('data:image/')), links: got.links.filter((x) => !/^(https?|mailto):/.test(x ?? '')), other: got.other }, { images: [], links: [], other: 0 })
    // the control: the same text put into the note here has the far images
    await t.dispatch('note.setContent', { docId: n.docId, markdown: hostile })
    const control = await until(async () => {
      const v = await inPage(n.url, look).catch(() => null)
      return v?.images.length ? v : null
    }, 'the images of the control')
    assert.ok(control.images.some((x) => x?.startsWith(web)), short(control.images))
    await t.dispatch('note.setContent', { docId: n.docId, markdown: 'done' })
  })

  await part('R19', 'notes with a < in code and in text keep what is after it', async () => {
    const texts = {
      block: 'Before\n\n```js\nif (a<b) run()\n```\n\nafter the block',
      line: 'Before `a<b` and `<div>` after the code\n\nand the last line',
      text: 'Before a<b in a text\n\nand the last line',
      open: '<!-- never closed\n\nand the last line'
    }
    const notes = {}
    for (const [name, text] of Object.entries(texts)) notes[name] = await newNote(text)
    const file = await exportTo('r19.json')
    const said = await told()
    for (const n of Object.values(notes)) await t.dispatch('note.setContent', { docId: n.docId, markdown: 'changed later' })
    await importFrom(file)
    await t.dispatch('overlay.close')
    const got = {}
    for (const [name, n] of Object.entries(notes)) got[name] = await note(n.docId)
    assert.deepEqual(got, {
      block: 'Before\n\n```js\nif (a&lt;b) run()\n```\n\nafter the block',
      line: 'Before `a&lt;b` and `` after the code\n\nand the last line',
      text: 'Before a&lt;b in a text\n\nand the last line',
      open: '&lt;!-- never closed\n\nand the last line'
    })
    assert.equal(said, saved("Changed by the import's cleaning: 4 notes."))
    // an export of what came in has nothing left to change
    await exportTo('r19-again.json')
    assert.equal(await told(), saved(''))
  })

  await part('R3', 'a note in a split and a pinned local file do not come back, which is told', async () => {
    fs.writeFileSync(inWork('local page.html'), '<!doctype html><title>local</title><p>on the disk')
    const local = pathToFileURL(inWork('local page.html')).href
    const base = await t.dispatch('tab.new', { url: `${web}/beside` })
    await t.waitFor((s) => s.windows[0].activeItemId === base, 'the tab in front')
    const splitId = await t.dispatch('note.new', { split: true, title: 'In a pane' })
    let s = await t.waitFor((x) => item(x, splitId)?.kind === 'split', 'the split')
    const pane = item(s, item(s, splitId).panes.itemIds.find((i) => i !== base))
    const docId = pane.url.split('/').pop()
    await t.dispatch('note.setContent', { docId, markdown: 'in the pane' })
    const fileTab = await t.dispatch('tab.new', { url: local })
    await t.waitFor((x) => item(x, fileTab)?.url === local, 'the local file in a tab')
    await t.dispatch('tab.togglePin', { id: fileTab })
    await t.waitFor((x) => item(x, fileTab)?.section === 'pinned' && item(x, fileTab).pinnedUrl === local, 'pinned')
    const c = await newCanvas([shape('rectangle'), picture('png1')], files({ png1: b64('png', crypto.randomBytes(99)) }))
    const board = await t.dispatch('canvas.get', { docId: c.docId })
    const file = await exportTo('r3.json')
    const said = await told()
    for (const x of ['1 tab with a note or canvas', '1 tab with a local file', '1 split (its panes)']) assert.ok(said.includes(x), said)
    await t.dispatch('canvas.save', { docId: c.docId, elements: [], files: {}, appState: {} })
    const r = await importFrom(file)
    assert.equal(said, saved(r.leftOut))
    assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${r.leftOut}`)
    s = await t.state()
    assert.deepEqual([item(s, pane.id), item(s, fileTab), item(s, base)?.url], [undefined, undefined, `${web}/beside`])
    assert.equal(await note(docId), 'in the pane')
    const now = await t.dispatch('canvas.get', { docId: c.docId })
    assert.deepEqual([now.elements, Object.values(now.files).map((f) => f.dataURL)], [board.elements, Object.values(board.files).map((f) => f.dataURL)])
  })

  await part('R4', 'tabs left out for their address are counted by kind', async () => {
    const n = await newNote('a note')
    const added = ['javascript:alert(1)', 'data:text/html,x', 'made-up:thing', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html', 'file:///etc/hosts', 'swyr://settings/', n.url]
    const [folder, inFolder] = [id('folder'), id('tab')]
    const file = changed(await exportTo('r4.json'), 'r4-more.json', (d) => {
      const like = d.items.find((i) => i.kind === 'tab' && i.url === `${web}/start`)
      const tab = (url, more = {}) => ({ ...like, id: id('tab'), url, pinnedUrl: null, parentId: null, section: 'today', title: url.slice(0, 20), ...more })
      d.items = [like, ...[...added, `${web}/fine`, `${web}/${'x'.repeat(8192)}`].map((url) => tab(url)), { ...tab(''), id: folder, kind: 'folder', section: 'pinned', title: 'kept' }, tab(`${web}/in`, { id: inFolder, parentId: folder, section: 'pinned' }), tab(`${web}/moved`, { parentId: id('folder') })]
      d.archive = []
      d.bookmarks = [`${web}/saved`, 'file:///etc/hosts'].map((url) => ({ id: id('bookmark'), profileId: like.profileId, url, title: 'b', folder: '', createdAt: 1 }))
      d.documents.documents = d.documents.documents.filter((x) => x.id === n.docId)
    })
    await t.dispatch('overlay.close')
    const r = await importFrom(file)
    const s = await t.state()
    const urls = s.items.map((i) => i.url)
    assert.ok(urls.includes(`${web}/fine`) && item(s, inFolder)?.parentId === folder && s.bookmarks.length === 1)
    for (const url of added) assert.ok(!s.items.some((i) => i.kind === 'tab' && i.url.startsWith(url.slice(0, 14))), url + ' came in')
    const says = `${NOT}1 tab with a note or canvas, 1 tab with a local file, 1 tab with a page of lathe's own, 4 other tabs and 1 bookmark. Left out (too large or too many): 1 other tab. Changed by the import's cleaning: 1 item whose folder or split did not come in.`
    assert.equal(r.leftOut, says)
    assert.ok(r.cameIn.endsWith('5 sidebar items, 1 bookmark and 1 note or canvas'), r.cameIn)
    assert.ok(r.question.detail.includes(says), 'the question before the import says it: ' + r.question.detail)
    assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${says}`)
  })

  await part('R6', 'details that come in as something else are counted', async () => {
    const file = changed(await exportTo('r6.json'), 'r6-made.json', (d) => {
      const like = d.items.find((i) => i.kind === 'tab' && i.url === `${web}/start`)
      const tab = (more = {}) => ({ ...like, id: id('tab'), pinnedUrl: null, parentId: null, section: 'today', ...more })
      const panes = [tab(), tab()]
      const split = (more) => ({ ...tab(), id: id('split'), kind: 'split', url: '', panes: { itemIds: panes.map((i) => i.id), layout: 'vertical', ratios: [0.5, 0.5], focused: 1, ...more } })
      // two splits with something else than lathe writes and one without; an entry with a field lathe does not know
      d.items = [...panes, split({}), split({ layout: 'round' }), split({ focused: 9 }), tab({ madeUp: 'x' })]
      d.archive = [{ id: id('arch'), item: tab(), archivedAt: 1, reason: 'made-up' }, { id: 'made-up', item: tab(), archivedAt: 1, reason: 'manual' }, { id: id('arch'), item: tab(), archivedAt: 1, reason: 'manual', children: 'made-up' }]
      d.bookmarks = []
      d.documents.documents = []
      d.spaces = [{ ...d.spaces[0], theme: 'made-up' }]
      d.settings.linkRules = []
    })
    await t.dispatch('overlay.close')
    const r = await importFrom(file)
    // (with one space left lathe calls it the sidebar)
    assert.equal(r.leftOut, "Changed by the import's cleaning: 2 splits (their panes), 1 sidebar (icon or colors) and 4 entries (other details).")
    assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${r.leftOut}`)
  })

  await part('R5', 'what a canvas loses in an import is told', async () => {
    const frame = shape('frame', { name: 'My frame', width: 300 })
    const elements = [frame, picture('svg1', { frameId: frame.id }), picture('avif1'), picture('bmp1'), picture('large1'), picture('png1'), shape('rectangle', { link: 'mailto:me@a.example' }), shape('ellipse', { customData: { a: 1 } }), shape('embeddable', { link: `${web}/embedded` }), shape('text', { text: 'gone', isDeleted: true, link: 'mailto:me@a.example' })]
    const c = await newCanvas(elements, files({ svg1: SVG, avif1: b64('avif', crypto.randomBytes(200)), bmp1: BMP, large1: b64('png', crypto.randomBytes(8 * 1024 * 1024)), png1: b64('png', crypto.randomBytes(99)) }))
    try {
      const file = await exportTo('r5.json')
      const said = await told()
      const r = await importFrom(file)
      const got = await t.dispatch('canvas.get', { docId: c.docId })
      assert.deepEqual(got.elements.map((e) => [e.type, e.link ?? null, e.customData ?? null]), ['image', 'rectangle', 'ellipse', 'text'].map((type) => [type, null, null]))
      assert.deepEqual(Object.keys(got.files), ['png1'])
      for (const x of ['3 images on canvases', '2 frames and other elements on canvases', '1 link on a canvas element', "1 canvas element's data of another program", 'Left out (too large or too many): 1 image on a canvas.']) assert.ok(r.leftOut.includes(x), `${x} is not in ${r.leftOut}`)
      assert.equal(said, saved(r.leftOut))
      assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${r.leftOut}`)
    } finally {
      await t.dispatch('documents.delete', { docId: c.docId })
    }
  })

  await part('R7', 'a note over the limit is told after the export, and the file is refused whole', async () => {
    const n = await newNote(`a photo\n\n![photo](${b64('png', crypto.randomBytes(3 * 1024 * 1024))})`)
    const file = await exportTo('r7.json')
    const said = await told()
    await t.dispatch('note.setContent', { docId: n.docId, markdown: 'small again' })
    await refusedFor(file, 'That file has a note larger than lathe can import.')
    assert.equal(said, REFUSED + 'That file has a note larger than lathe can import.')
    assert.equal(await note(n.docId), 'small again')
  })

  await part('R10', 'a drawing over the limit is told after the export, and the file is refused whole', async () => {
    const c = await newCanvas([shape('freedraw', { points: Array.from({ length: 20000 }, (_, i) => [i / 3, Math.sin(i) * 40]), pressures: [], simulatePressure: true, lastCommittedPoint: null })])
    const file = await exportTo('r10.json')
    const said = await told()
    await t.dispatch('canvas.save', { docId: c.docId, elements: [], files: {}, appState: {} })
    await refusedFor(file, 'That file has a canvas larger than lathe can import.')
    assert.equal(said, REFUSED + 'That file has a canvas larger than lathe can import.')
  })

  await part('R11', 'an export over 20 MB is told, and refused; a file of exactly 20 MB comes in', async () => {
    const small = fs.readFileSync(await exportTo('r11-small.json'), 'utf8')
    const notes = []
    for (let i = 0; i < 16; i++) notes.push(await newNote(`![photo](${b64('png', crypto.randomBytes(1024 * 1024))})`))
    const file = await exportTo('r11.json')
    const said = await told()
    for (const n of notes) await t.dispatch('documents.delete', { docId: n.docId })
    assert.ok(fs.statSync(file).size > 20 * 1024 * 1024)
    const says = 'That file is too large to be a lathe data export.'
    await refusedFor(file, says)
    // (spaces after the JSON make the size)
    const padded = (size) => (fs.writeFileSync(inWork('r11-padded.json'), small + ' '.repeat(size - Buffer.byteLength(small))), inWork('r11-padded.json'))
    await refusedFor(padded(20 * 1024 * 1024 + 1), says)
    await importFrom(padded(20 * 1024 * 1024))
    assert.equal(said, REFUSED + says)
  })

  await part('R8', 'an export that fails leaves the file before it as it was', async () => {
    const folder = inWork('exports')
    fs.mkdirSync(folder)
    const wrong = []
    const check = (label, fn) => {
      try {
        fn()
      } catch (err) {
        wrong.push(`${label}: ${String(err.message).split('\n')[0]}`)
      }
    }
    for (const [command, name] of [['data.export', 'data.json'], ['bookmarks.exportHtml', 'bookmarks.html']]) {
      const target = path.join(folder, name)
      const old = Buffer.from(`the export of last week ${name}\n`.repeat(50))
      // (a mode the umask would take bits from)
      fs.writeFileSync(target, old)
      fs.chmodSync(target, 0o664)
      for (const how of ['full', 'folder']) {
        await t.dispatch('overlay.close')
        if (how === 'full') await ev((_e, f) => void (globalThis.__fail216 = f), folder)
        else fs.chmodSync(folder, 0o500)
        const r = await t.dispatch(command, { path: target }).catch((err) => ({ threw: err.message }))
        const told = await notice()
        if (how === 'full') await ev(() => void (globalThis.__fail216 = null))
        else fs.chmodSync(folder, 0o700)
        const label = `${command} ${how}`
        check(label, () => assert.ok(fs.readFileSync(target).equals(old), 'the old file changed'))
        check(label, () => assert.deepEqual(fs.readdirSync(folder).filter((f) => f !== 'data.json' && f !== 'bookmarks.html'), [], 'another file is left'))
        check(label, () => assert.match(r?.error ?? short(r), how === 'full' ? /not exported: the disk is full/ : /not exported: lathe may not write in that place/))
        check(label, () => assert.equal(told, r?.error, 'the person is not told'))
        fs.writeFileSync(target, old)
      }
      await t.dispatch('overlay.close')
      check(command, () => assert.equal(fs.statSync(target).mode & 0o777, 0o664))
      assert.equal(await t.dispatch(command, { path: target }), target)
      check(command, () => assert.ok(!fs.readFileSync(target).equals(old), 'the new export is not there'))
      check(command, () => assert.equal(fs.statSync(target).mode & 0o777, 0o664, 'the permissions changed'))
      fs.writeFileSync(target, old)
      await ev(() => void (globalThis.__noModes216 = true))
      const plain = await t.dispatch(command, { path: target })
      await ev(() => void (globalThis.__noModes216 = false))
      check(command, () => assert.ok(plain === target && !fs.readFileSync(target).equals(old), 'no export where the volume takes no modes: ' + short(plain)))
      // through a link: the link stays, and the file it leads to has the export
      const link = inWork('link to ' + name)
      fs.symlinkSync(target, link)
      fs.writeFileSync(target, old)
      assert.equal(await t.dispatch(command, { path: link }), link)
      check(command, () => assert.ok(fs.lstatSync(link).isSymbolicLink() && !fs.readFileSync(target).equals(old), 'the link was replaced'))
    }
    // a new file that cannot be finished is not left there
    await ev((_e, f) => void (globalThis.__fail216 = f), folder)
    await t.dispatch('data.export', { path: path.join(folder, 'new.json') }).catch(() => undefined)
    await ev(() => void (globalThis.__fail216 = null))
    check('a new file', () => assert.deepEqual(fs.readdirSync(folder).sort(), ['bookmarks.html', 'data.json']))
    assert.deepEqual(wrong, [])
  })

  await part('R9', 'a refused file changes nothing', async () => {
    const n = await newNote('as it is now')
    const good = await exportTo('r9.json')
    const other = (d) => {
      d.settings.archiveAfter = '30d'
      d.items = d.items.slice(0, 1)
      d.documents.documents.find((x) => x.id === n.docId).markdown = 'from the file'
      d.documents.documents.push({ id: 'note_fromthefile', kind: 'note', title: 'x', markdown: 'x', updatedAt: 1 })
    }
    const bad = changed(good, 'r9-profile.json', (d) => {
      other(d)
      d.profiles.push({ id: '../elsewhere', name: 'x', partition: 'x', createdAt: 1 })
    })
    const cut = changed(good, 'r9-cut.json', other)
    fs.writeFileSync(cut, fs.readFileSync(cut, 'utf8').slice(0, -40))
    const all = async () => ({ ...(await everything()), note: await note(n.docId) })
    const before = await all()
    for (const file of [bad, cut]) {
      const r = await t.dispatch('data.import', { path: file })
      assert.equal(typeof r?.error, 'string', short(r))
      assert.deepEqual(await all(), before, path.basename(file))
    }
  })

  await part('R12', 'every closed tab, note, rule, shortcut and space left out and every text cut short is counted', async () => {
    const file = changed(await exportTo('r12.json'), 'r12-made.json', (d) => {
      const like = d.items.find((i) => i.kind === 'tab' && i.url === `${web}/start`)
      const tab = (url) => ({ ...like, id: id('tab'), url, pinnedUrl: null, parentId: null, section: 'today' })
      const entry = (item, children) => ({ id: id('arch'), item, archivedAt: 1, reason: 'manual', ...(children ? { children } : {}) })
      d.items = [{ ...like, title: 'y'.repeat(1001) }]
      // one entry that is left out with the two closed with it, one whose child is left out, and 2,001 in all that may come in
      d.archive = [entry(tab('made-up:x'), [tab(`${web}/1`), tab(`${web}/2`)]), ...Array.from({ length: 2000 }, () => entry(tab(`${web}/closed`))), entry(tab(`${web}/with`), [tab(`${web}/3`), tab('file:///etc/hosts')])]
      d.bookmarks = []
      d.documents.documents = ['first', 'second'].map((markdown) => ({ id: 'note_r12twice', kind: 'note', title: 'x', markdown, updatedAt: 1 }))
      d.settings.siteSearch = [{ keyword: 'k'.repeat(33), name: 'n', urlTemplate: `${web}/s?q=%s` }, { keyword: 'two words', name: 'n', urlTemplate: `${web}/s?q=%s` }]
      d.settings.linkRules = [{ pattern: 'a.example/' + 'p'.repeat(500), sourceApp: 'a'.repeat(121), spaceId: d.spaces[0].id }, { pattern: 'b.example', spaceId: id('space') }]
      d.spaces.push({ ...d.spaces[0], id: id('space'), profileId: id('profile') })
      d.settings.shortcuts = Object.fromEntries(Array.from({ length: 510 }, (_, i) => [`none.${i}`, 'k']))
    })
    await t.dispatch('overlay.close')
    const r = await importFrom(file)
    const s = await t.state()
    assert.deepEqual([s.archive.length, s.archive.at(-1).children.length, await note('note_r12twice')], [2000, 1, 'second'])
    assert.equal(
      r.leftOut,
      `${NOT}1 other entry, 1 tab with a local file, 1 other tab, 2 closed tabs in the archive, 1 note or canvas, 1 search shortcut, 1 link rule and 500 keyboard shortcuts. ` +
        'Left out (too large or too many): 1 closed tab in the archive and 10 keyboard shortcuts. Cut short (too long): 4 titles, names and rules.'
    )
    assert.equal(r.cameIn, '1 sidebar item, 2001 closed tabs in the archive and 1 note or canvas')
    assert.equal(await told(), `lathe data imported: ${r.cameIn}. ${r.leftOut}`)
  })

  await part('R13', 'an import from the button in Settings says what was left out', async () => {
    const n = await newNote('a note here')
    const file = changed(await exportTo('r13.json'), 'r13-more.json', (d) => {
      const like = d.items.find((i) => i.kind === 'tab' && i.url === `${web}/start`)
      d.items = [like, ...['made-up:one', 'made-up:two'].map((url) => ({ ...like, id: id('tab'), url, pinnedUrl: null }))]
      d.archive = []
      d.bookmarks = []
      // a canvas with the id of a note here, and a shortcut without a modifier
      d.documents.documents = [{ id: n.docId, kind: 'canvas', title: 'x', elements: [], files: {}, appState: {}, updatedAt: 1 }]
      d.settings.shortcuts = { 'tab.close': 'k' }
      d.settings.linkRules = []
    })
    await t.dispatch('overlay.close')
    const settings = () => ev(({ webContents }) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL().startsWith('swyr://settings'))?.getURL() ?? null)
    await t.dispatch('settings.open')
    await until(settings, 'the Settings tab')
    await until(async () => inPage(await settings(), `(location.hash = 'advanced', [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Import…' && b.closest('[data-setting="importData"], section, div')))`).catch(() => false), 'the Import button')
    await ev((_e, f) => void (globalThis.__file216 = f), file)
    // (the button of the row Import lathe data: the last one with that name)
    await inPage(await settings(), `(() => { [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Import…').at(-1).click() })()`)
    const says = `lathe data imported: 1 sidebar item. ${NOT}2 other tabs, 1 note or canvas and 1 keyboard shortcut.`
    try {
      await until(async () => (await notice()) === says, 'the notice, which is ' + JSON.stringify(await notice()))
    } finally {
      await ev(() => void (globalThis.__file216 = null))
    }
    // (its page is taken down a moment after the tab has left the sidebar)
    assert.ok(!(await t.state()).items.some((i) => i.url?.startsWith('swyr://settings')), 'the Settings tab is still there')
    await until(async () => !(await settings()), 'the end of the Settings page')
    assert.equal(await note(n.docId), 'a note here')
    await t.dispatch('overlay.close')
  })

  await part('R15', 'a file with more than an import takes is refused and changes nothing', async () => {
    const good = await exportTo('r15.json')
    const more = (n, one) => Array.from({ length: n }, one)
    const made = {
      profiles: (d) => (d.profiles = more(51, () => ({ ...d.profiles[0], id: id('profile') }))),
      spaces: (d) => (d.spaces = more(201, () => ({ ...d.spaces[0], id: id('space') }))),
      items: (d) => (d.items = more(20_001, () => ({ ...d.items[0], id: id('tab') }))),
      notes: (d) => (d.documents.documents = more(5001, () => ({ id: id('note'), kind: 'note', title: 'x', markdown: 'x', updatedAt: 1 })))
    }
    for (const [name, make] of Object.entries(made)) await refusedFor(changed(good, `r15-${name}.json`, make), 'That file holds more than lathe can import.')
  })

  await part('R16', 'the size and depth of what an import does not take change nothing in what it refuses and takes', async () => {
    const good = await exportTo('r16.json')
    const large = changed(good, 'r16-large.json', (d) => {
      d.documents.documents = Array.from({ length: 5001 }, () => ({ id: id('note'), kind: 'note', title: 'x', markdown: 'x', updatedAt: 1 }))
      d.settings.madeUp = Array.from({ length: 500_000 }, (_, i) => ({ i }))
    })
    await refusedFor(large, 'That file holds more than lathe can import.')
    const deep = changed(good, 'r16-deep.json', (d) => {
      d.settings.madeUp = 'DEEP'
      d.styles = ['DEEP']
      d.items[0].madeUp = 'DEEP'
      d.spaces[0].theme.madeUp = 'DEEP'
    })
    fs.writeFileSync(deep, fs.readFileSync(deep, 'utf8').replaceAll('"DEEP"', '['.repeat(50_000) + ']'.repeat(50_000)))
    await importFrom(deep)
  })

  await part('R17', 'an export that cannot be read back is not called refused', async () => {
    const target = inWork('r17.json')
    fs.writeFileSync(target, 'the export of last week')
    // (the new file keeps the mode of the old one)
    fs.chmodSync(target, 0o200)
    await t.dispatch('overlay.close')
    const r = await t.dispatch('data.export', { path: target })
    const said = await told()
    fs.chmodSync(target, 0o600)
    assert.equal(r, target)
    assert.equal(said, `Saved, but lathe could not check whether an import takes this file. ${NEVER}`)
    await importFrom(target)
  })

  await part('R18', 'a file with a drawing over the limit is refused whole, and Settings says why', async () => {
    const n = await newNote('as it is now')
    const file = changed(await exportTo('r18.json'), 'r18-made.json', (d) => {
      d.items = d.items.slice(0, 1)
      d.documents.documents.find((x) => x.id === n.docId).markdown = 'from the file'
      const stroke = shape('freedraw', { points: Array.from({ length: 20_000 }, (_, i) => [i, 1000.25 + i]), pressures: [], simulatePressure: true })
      d.documents.documents.push({ id: 'canvas_r18toolarge', kind: 'canvas', title: 'x', elements: [stroke], files: {}, appState: {}, updatedAt: 1 })
    })
    const settings = () => ev(({ webContents }) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL().startsWith('swyr://settings'))?.getURL() ?? null)
    await t.dispatch('settings.open')
    await until(settings, 'the Settings tab')
    await until(async () => inPage(await settings(), `(location.hash = 'advanced', [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Import…'))`).catch(() => false), 'the button')
    await sleep(300)
    const before = { ...(await everything()), note: await note(n.docId) }
    await ev((_e, f) => void (globalThis.__file216 = f), file)
    try {
      await inPage(await settings(), `(() => { [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Import…').at(-1).click() })()`)
      await until(async () => inPage(await settings(), `document.body.innerText.includes('That file has a canvas larger than lathe can import.')`), 'the reason in Settings')
    } finally {
      await ev(() => void (globalThis.__file216 = null))
    }
    assert.deepEqual({ ...(await everything()), note: await note(n.docId) }, before)
  })

  await part('R14', 'with no window open an export that fails says why in a box', async () => {
    const folder = inWork('no window')
    fs.mkdirSync(folder)
    // (a test run quits with its last window)
    await ev(({ app, dialog, BaseWindow }) => {
      app.removeAllListeners('window-all-closed').on('window-all-closed', () => undefined)
      const { showMessageBox } = dialog
      globalThis.__boxes216 = []
      dialog.showMessageBox = (...args) => (globalThis.__boxes216.push(args.map((a) => [a?.message, a?.detail].filter(Boolean).join(' '))), showMessageBox(...args))
      for (const w of BaseWindow.getAllWindows()) w.close()
    })
    await t.waitFor((s) => s.windows.length === 0, 'no window')
    await ev((_e, f) => void (globalThis.__fail216 = f), folder)
    const wrong = []
    for (const [command, name] of [['bookmarks.exportHtml', 'bookmarks.html'], ['data.export', 'data.json']]) {
      const target = path.join(folder, name)
      fs.writeFileSync(target, 'the export of last week')
      await ev(() => void (globalThis.__boxes216 = []))
      const r = await t.dispatch(command, { path: target }).catch((err) => ({ threw: err.message }))
      const boxes = await ev(() => globalThis.__boxes216)
      if (!/not exported: the disk is full/.test(r?.error) || short(boxes) !== short([[r.error]])) wrong.push([command, r, boxes])
      if (fs.readFileSync(target, 'utf8') !== 'the export of last week') wrong.push([command, 'the old file changed'])
    }
    await ev(() => void (globalThis.__fail216 = null))
    assert.deepEqual(wrong, [])
  })
} finally {
  await t.close()
  server.closeAllConnections()
  server.close()
}
if (failed.length) {
  console.log('importrt216: FAILED ' + failed.join(', '))
  process.exit(1)
}
console.log('importrt216: passed')
