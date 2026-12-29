// Find and Replace always answers, headless against a local server (BUGS row 600).
// FR1: replace still works on a page with an editable field.
// FR2: a tab whose address became a download (no page ever loaded in it) answers "nothing replaced" at once; the
//      replace used to wait for that tab to finish a load that never came, and never answered.
// FR3: a page still loading that never finishes answers "nothing replaced" within a few seconds.
// FR4: the other find commands answer on both tabs too.
// FR5: a replace asked while the page is still loading answers "nothing replaced", and when the page then finishes
//      loading the held replace changes nothing (it used to run then, editing the field after the answer).
// FR6: the same, when the tab instead goes on to another page with a matching field: that page is left alone.
// FR7: a tab selected while the find bar is open: the bar closes and the page left behind has no highlights any more.
// FR8: the same when the window goes to another space, one with no tab.
// FR9: the same when the tab in front leaves the window's list: pinned from a blank window, or moved to another space.
// FR10: words that come from the find bar once it is closed are kept for the next time, and nothing is searched.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'

const step = (s) => console.log('--', s)
const hung = new Set()
const held = new Map()
const server = http.createServer((req, res) => {
  if (req.url === '/file.txt') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="find2-file.txt"' })
    return res.end('a file')
  }
  if (req.url === '/hang') {
    // headers and the start of a page, then nothing: the load never ends
    hung.add(res)
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.write('<!doctype html><title>Hang</title><p>zz waiting')
  }
  if (req.url.startsWith('/hold')) {
    // a page whose field is there at once but whose load only ends when the test says so
    held.set(req.url, res)
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.write(`<!doctype html><title>Hold</title><input id="f" value="zz ${req.url.slice(1)}">`)
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  if (req.url.startsWith('/words')) return res.end('<!doctype html><title>Words</title><body style="background:#fff;color:#000;font:30px sans-serif">zz and zz and zz')
  if (req.url === '/form2') return res.end('<!doctype html><title>Form 2</title><input id="f" value="zz two">')
  res.end('<!doctype html><title>Form</title><input id="f" value="zz one zz">')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
const inTab = (js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const activeUrl = (s) => s.items.find((i) => i.id === s.windows[0].activeItemId)?.url || ''
/** a picture of the page on this address, shown or not: how many pixels have the orange of the match find is at, how many its text's black, and how many the pale blue of afterRepaint */
const pictured = (u) =>
  t.app.evaluate(async ({ webContents }, address) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)
    const b = (await wc.capturePage(undefined, { stayHidden: true })).toBitmap()
    let [orange, black, blue] = [0, 0, 0]
    // (blue, green, red, alpha)
    for (let i = 0; i < b.length; i += 4) {
      if (b[i] < 90 && b[i + 1] > 120 && b[i + 1] < 190 && b[i + 2] > 220) orange++
      else if (b[i] < 40 && b[i + 1] < 40 && b[i + 2] < 40 && b[i + 3] === 255) black++
      else if (b[i] > 240 && b[i + 1] > 225 && b[i + 1] < 248 && b[i + 2] > 205 && b[i + 2] < 235) blue++
    }
    return { orange, black, blue }
  }, u)
/** until the page has highlights (or has none); the last count. A picture without the page's text counts for neither */
async function highlights(u, some) {
  let seen
  for (const t0 = Date.now(); Date.now() - t0 < 8000; await sleep(100)) if ((seen = await pictured(u)).black > 0 && seen.orange > 0 === some) break
  assert.ok(seen.black > 0, 'the picture of the page does not show its text')
  return seen.orange
}
const inWin = (id, command, payload = {}) => t.app.evaluate((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [id, command, payload])
const winOf = (s, id) => s.windows.find((w) => w.id === id)
/**
 * for a failure only: the highlights of a tab's page once it is in front of the window again and drawn anew, which its
 * background made pale blue shows. Above 0: the page still has them. 0: they were gone by then, so the pictures before
 * were of an old frame or the page cleared them late
 */
async function afterRepaint(id, tab, u) {
  try {
    await inWin(id, 'tab.activate', { id: tab })
    await t.waitFor((s) => winOf(s, id).activeItemId === tab, 'the tab in front again', 8000)
    await t.app.evaluate(({ webContents }, address) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)
      void wc.executeJavaScript(`document.body.style.background = '#def'; 1`).catch(() => undefined)
    }, u)
    for (const t0 = Date.now(); Date.now() - t0 < 8000; await sleep(100)) {
      const seen = await pictured(u)
      if (seen.blue > 0 && seen.black > 0) return seen.orange
    }
    return 'no new picture'
  } catch (err) {
    return `not known (${err.message})`
  }
}
/** opens the find bar of a window on the tab in front, on this address, and finds its three words */
async function findWords(id, u) {
  await inWin(id, 'find.open')
  await inWin(id, 'find.update', { query: 'zz' })
  await t.waitFor((s) => winOf(s, id).overlay?.kind === 'find' && winOf(s, id).overlay.matches === 3, 'three matches')
  assert.ok((await highlights(u, true)) > 0, 'no highlight in the page with the find bar open')
}
/** runs a command and returns its answer with how long it took; a command that does not answer fails the test */
async function timedRun(command, payload) {
  const t0 = Date.now()
  const v = await t.dispatch(command, payload)
  return { v, ms: Date.now() - t0 }
}
try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  step('FR1 replace works on a page with an editable field')
  await t.dispatch('tab.new', { url: url('/form') })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/form')), 'form page')
  await t.waitIdle()
  await sleep(300)
  assert.equal(await t.dispatch('find.open', { replace: true }), true)
  await t.dispatch('find.update', { query: 'zz' })
  assert.equal((await timedRun('find.replace', { query: 'zz', replacement: 'yy' })).v, 1, 'one match replaced')
  assert.equal(await inTab(`document.getElementById('f').value`), 'yy one zz')
  assert.equal((await timedRun('find.replace', { query: 'zz', replacement: 'yy', all: true })).v, 1, 'the rest replaced')
  assert.equal(await inTab(`document.getElementById('f').value`), 'yy one yy')
  await t.dispatch('find.close')

  step('FR2 a tab whose address became a download answers at once')
  await t.dispatch('tab.new', { url: url('/file.txt'), background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/file.txt')), 'download tab active')
  await sleep(1500)
  assert.equal(await t.dispatch('find.open', { replace: false }), true)
  assert.equal(await t.dispatch('find.update', { query: 'zz' }), true)
  let r = await timedRun('find.replace', { index: 0 })
  assert.equal(r.v, 0, 'nothing replaced in a tab with no page')
  assert.ok(r.ms < 2000, `answered in ${r.ms} ms`)
  r = await timedRun('find.replace', { query: 'zz', replacement: 'q', all: true })
  assert.equal(r.v, 0)
  assert.ok(r.ms < 2000, `replace all answered in ${r.ms} ms`)

  step('FR4 the other find commands answer in that tab')
  for (const c of ['find.next', 'find.prev', 'find.open', 'find.close']) {
    r = await timedRun(c, {})
    assert.ok(r.ms < 2000, `${c} answered in ${r.ms} ms`)
  }

  step('FR3 a page that never finishes loading answers within a few seconds')
  await t.dispatch('tab.new', { url: url('/hang'), background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/hang')), 'hanging tab active')
  await t.waitFor(() => hung.size > 0, 'hanging request seen')
  await sleep(500)
  r = await timedRun('find.replace', { query: 'zz', replacement: 'q' })
  assert.equal(typeof r.v, 'number')
  assert.ok(r.ms < 6000, `answered in ${r.ms} ms`)
  // (with no find bar open the words would not reach the page)
  assert.equal(await t.dispatch('find.open'), true)
  await t.waitFor((s) => s.windows[0].overlay?.kind === 'find', 'the find bar on the hanging tab')
  for (const c of ['find.update', 'find.next', 'find.prev', 'find.close']) {
    r = await timedRun(c, c === 'find.update' ? { query: 'zz' } : {})
    if (c === 'find.update') assert.equal(r.v, true, 'the search was sent to the page')
    assert.ok(r.ms < 2000, `${c} answered in ${r.ms} ms`)
  }

  step('FR5 a replace held while the page loads changes nothing once the load ends')
  await t.dispatch('tab.new', { url: url('/hold1'), background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/hold1')), 'held tab active')
  await t.waitFor(() => held.has('/hold1'), 'held request seen')
  await sleep(500)
  r = await timedRun('find.replace', { query: 'zz', replacement: 'yy', all: true })
  assert.equal(r.v, 0, 'nothing replaced while the page loads')
  assert.ok(r.ms < 6000, `answered in ${r.ms} ms`)
  held.get('/hold1').end('<p>done</p>')
  await t.waitIdle()
  await sleep(2000)
  assert.equal(await inTab(`document.getElementById('f').value`), 'zz hold1', 'the field is unchanged after the load ends')

  step('FR6 a held replace changes nothing in the next page either')
  await t.dispatch('tab.new', { url: url('/hold2'), background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/hold2')), 'second held tab active')
  await t.waitFor(() => held.has('/hold2'), 'second held request seen')
  await sleep(500)
  r = await timedRun('find.replace', { query: 'zz', replacement: 'yy', all: true })
  assert.equal(r.v, 0)
  assert.ok(r.ms < 6000, `answered in ${r.ms} ms`)
  await t.dispatch('tab.navigate', { url: url('/form2') })
  await t.waitFor((s) => activeUrl(s).startsWith(url('/form2')), 'went on to the next page')
  for (let i = 0; i < 40 && (await inTab('document.title').catch(() => '')) !== 'Form 2'; i++) await sleep(250)
  await t.waitIdle()
  await sleep(2000)
  assert.equal(await inTab(`document.title + ' ' + document.getElementById('f').value`), 'Form 2 zz two', 'the next page is unchanged')

  step('FR7 a tab selected with the find bar open ends the find of the page left behind')
  const main = (await t.state()).windows[0].id
  const other = await t.dispatch('tab.new', { url: url('/words-b') })
  const words = await t.dispatch('tab.new', { url: url('/words-a') })
  await t.waitFor((s) => activeUrl(s) === url('/words-a'), 'the page with the words')
  await t.waitIdle()
  await findWords(main, url('/words-a'))
  await t.dispatch('tab.activate', { id: other })
  await t.waitFor((s) => s.windows[0].activeItemId === other && !s.windows[0].overlay, 'the other tab, with no find bar')
  assert.equal(await highlights(url('/words-a'), false), 0, 'highlights stay in the page left behind')

  step('FR8 so does going to another space')
  await t.dispatch('settings.set', { spacesEnabled: true })
  const away = await t.dispatch('space.new', { name: 'Away', activate: false })
  await t.dispatch('tab.activate', { id: words })
  await t.waitFor((s) => s.windows[0].activeItemId === words, 'the page with the words again')
  await findWords(main, url('/words-a'))
  await t.dispatch('space.switch', { id: away })
  await t.waitFor((s) => s.windows[0].activeSpaceId === away && !s.windows[0].overlay, 'the other space, with no find bar')
  assert.equal(await highlights(url('/words-a'), false), 0, 'highlights stay in the page of the space left behind')

  step('FR9 so does a tab in front that leaves the list of the window')
  const left = {}
  let message = 'highlights stay in the page of the tab that left'
  await t.dispatch('tab.activate', { id: words })
  await t.waitFor((s) => s.windows[0].activeItemId === words, 'the page with the words once more')
  await findWords(main, url('/words-a'))
  assert.equal(await inWin(main, 'tab.move', { itemId: words, spaceId: away }), true)
  await t.waitFor((s) => winOf(s, main).activeItemId !== words && !winOf(s, main).overlay, 'another tab, with no find bar')
  left.moved = await highlights(url('/words-a'), false)
  if (left.moved) message += `; moved, after repaint: ${await afterRepaint(main, words, url('/words-a'))}`
  const blank = await inWin(main, 'window.newBlank')
  const stays = await inWin(blank, 'tab.new', { url: url('/words-c') })
  const pinned = await inWin(blank, 'tab.new', { url: url('/words-d') })
  await t.waitFor((s) => winOf(s, blank).activeItemId === pinned && s.items.find((i) => i.id === pinned).title === 'Words', 'the page in the blank window')
  await findWords(blank, url('/words-d'))
  assert.equal(await inWin(blank, 'tab.pin', { id: pinned }), true)
  await t.waitFor((s) => winOf(s, blank).activeItemId === stays && !winOf(s, blank).overlay, 'the other tab of the blank window, with no find bar')
  left.pinned = await highlights(url('/words-d'), false)
  if (left.pinned) message += `; pinned, after repaint: ${await afterRepaint(blank, pinned, url('/words-d'))}`
  assert.deepEqual(left, { moved: 0, pinned: 0 }, message)

  step('FR10 words that come once the find bar is closed search nothing')
  const late = await inWin(main, 'tab.new', { url: url('/words-e') })
  await t.waitFor((s) => winOf(s, main).activeItemId === late && s.items.find((i) => i.id === late).title === 'Words', 'one more page with the words')
  await findWords(main, url('/words-e'))
  await inWin(main, 'find.close')
  await t.waitFor((s) => !winOf(s, main).overlay, 'no find bar')
  assert.equal(await highlights(url('/words-e'), false), 0, 'highlights stay once the find bar is closed')
  await t.app.evaluate(({ webContents }, address) => {
    globalThis.__found = 0
    webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address).on('found-in-page', () => globalThis.__found++)
  }, url('/words-e'))
  const began = await inWin(main, 'find.update', { query: 'and' })
  // (the answer tells at once whether a search began; one that did shows in the page a moment later, and that nothing comes cannot be waited for)
  await sleep(500)
  assert.deepEqual(
    { began, found: await t.app.evaluate(() => globalThis.__found), highlights: await highlights(url('/words-e'), false) },
    { began: false, found: 0, highlights: 0 },
    'the page was searched with no find bar open'
  )
  assert.ok(!winOf(await t.state(), main).overlay, 'still no find bar')
  await inWin(main, 'find.open')
  const reopened = await t.waitFor((s) => winOf(s, main).overlay?.kind === 'find' && winOf(s, main).overlay.matches === 2, 'the find bar with the words that came late')
  assert.equal(winOf(reopened, main).overlay.query, 'and')
} finally {
  for (const res of hung) res.destroy()
  for (const res of held.values()) res.destroy()
  await t.close()
  server.closeAllConnections?.()
  server.close()
}
console.log('find2-e2e: all passed')
