// Find and Replace always answers, headless against a local server (BUGS row 600).
// FR1: replace still works on a page with an editable field.
// FR2: a tab whose address became a download (no page ever loaded in it) answers "nothing replaced" at once; the
//      replace used to wait for that tab to finish a load that never came, and never answered.
// FR3: a page still loading that never finishes answers "nothing replaced" within a few seconds.
// FR4: the other find commands answer on both tabs too.
// FR5: a replace asked while the page is still loading answers "nothing replaced", and when the page then finishes
//      loading the held replace changes nothing (it used to run then, editing the field after the answer).
// FR6: the same, when the tab instead goes on to another page with a matching field: that page is left alone.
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
  if (req.url === '/form2') return res.end('<!doctype html><title>Form 2</title><input id="f" value="zz two">')
  res.end('<!doctype html><title>Form</title><input id="f" value="zz one zz">')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
const inTab = (js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const activeUrl = (s) => s.items.find((i) => i.id === s.windows[0].activeItemId)?.url || ''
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
  for (const c of ['find.update', 'find.next', 'find.prev', 'find.close']) {
    r = await timedRun(c, c === 'find.update' ? { query: 'zz' } : {})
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
} finally {
  for (const res of hung) res.destroy()
  for (const res of held.values()) res.destroy()
  await t.close()
  server.closeAllConnections?.()
  server.close()
}
console.log('find2-e2e: all passed')
