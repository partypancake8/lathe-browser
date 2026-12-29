// Save Page As on a document that is no web page (BUGS.md row 2896): the document is fetched again and written where the
// save panel says; it is no download and has no row. Hidden launch with a temporary profile and folders, documents from a
// local server; no panel is shown: the test hook's stand-in is answered.
//   D1  an open PDF: its own name, its bytes, the mark of a download; a file there is replaced when chosen and unchanged
//   D2  a PDF opened from a local file
//   D3  a PDF that the page made or that answers a form is refused with a message and not asked for again
//   D4  a server that sends an error, nothing or a part the second time, or too late: nothing is left
//   D5  the tab goes to a page while the panel is open, or to another document before the first is there
//   D6  a private window: while the panel is up nothing is written, and the .json, .db and .sqlite files at the top of the
//       profile folder do not name the document
//   D7  a picture, a text, JSON, SVG, a sound and a data: address are saved as themselves; a page with a PDF in it is still
//       saved as a page
//   D8  the names suggested
//   E1  a page that says it has another type is still saved as a page
//   E2  a page or document that changed its address without a load: nothing is asked for at that address
//   E3  a refused document puts up no panel and leaves no row or file, "ask where to save each file" on or off, in a regular
//       and a private window
//   E4  a document of another type than the one shown is refused, also when both are pictures
//   E5  a document that comes from another origin the second time is refused
//   F1  two tabs with the same address, saved at once: a panel and a file for each
//   F2  a tab still loading: the server's second answer tells a document from a page; without one nothing is saved
//   G1  an SVG picture still loading that says it is a page is saved as the picture
//   G2  a document whose name would end as that of a file that runs or opens something is refused
//   G3  a tab or private window closed before the answer comes ends the request
//   G4  a document shown over https is not asked for at an http address that the server names
//   H1  the answer to a form, still loading, is not saved and the form is not sent again
//   H2  a document or page still loading is not saved when the second answer is an error, also one with a page
//   F3  after a save that ran out of time a download of the same address goes on as any other, also with the tab closed
// PDFSAVE_ONLY=D1[,D2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('pdfsave188', 10)
process.env.SWYR_TEST_SAVE_LIMIT_MS = '3000'
const only = (process.env.PDFSAVE_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []

/** a PDF of one page that says the text */
function pdf(text) {
  const content = `BT /F 12 Tf 20 100 Td (${text}) Tj ET`
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>',
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'
  ]
  let out = '%PDF-1.4\n'
  const at = objects.map((o, i) => {
    const start = out.length
    out += `${i + 1} 0 obj${o}endobj\n`
    return String(start).padStart(10, '0') + ' 00000 n \n'
  })
  return Buffer.from(`${out}xref\n0 6\n0000000000 65535 f \n${at.join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${out.length}\n%%EOF`, 'latin1')
}
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const SOUND = Buffer.concat([Buffer.from('RIFF\xc4\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x40\x1f\0\0\x01\0\x08\0data\xa0\0\0\0', 'latin1'), Buffer.alloc(160, 128)])
const OTHERS = {
  'img.png': ['image/png', PIXEL],
  'words.txt': ['text/plain', Buffer.from('plain words')],
  'data.json': ['application/json', Buffer.from('{"a":1}')],
  'pic.svg': ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>')],
  'sound.wav': ['audio/wav', SOUND]
}
/** another origin */
const other = http.createServer((req, res) => (res.writeHead(200, { 'content-type': 'application/pdf' }), res.end(pdf('from elsewhere'))))
await new Promise((r) => other.listen(0, '127.0.0.1', r))
const TRAP = (n) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>Object.defineProperty(Document.prototype, 'contentType', { get: () => 'text/html' })</script><image href="/stuck?${n}" width="5" height="5"/></svg>`)
/** every request but those for icons, with its method */
const hits = []
/** answers that wait: release() sends them */
const held = []
/** the addresses of the waiting answers whose connection ended */
const gone = []
const release = () => held.splice(0).forEach((send) => send())
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1)
  if (name === 'favicon.ico') return void (res.writeHead(404), res.end())
  hits.push(req.method + req.url)
  // the first time an address is asked for is the tab's, later ones are the command's
  const nth = hits.filter((x) => x === req.method + req.url).length
  const again = nth > 1
  const send = (type, body, more = {}) => (res.writeHead(200, { ...(type ? { 'content-type': type } : {}), 'cache-control': 'no-store', ...more }), res.end(body))
  if (req.method === 'POST') {
    req.resume()
    if (name === 'drawn') return void send('image/svg+xml', TRAP('drawn'))
    if (name === 'told') return void (res.writeHead(200, { 'content-type': 'text/html' }), res.write(`<!doctype html><title>told</title><p>${'x'.repeat(3000)}</p>`))
    return void req.on('end', () => (name === 'moved' ? (res.writeHead(303, { location: '/after.pdf' }), res.end()) : send('application/pdf', pdf('the answer to a form'))))
  }
  const doc = pdf(name)
  if (name === 'signin.pdf' && again) return void send('text/html', '<!doctype html><title>Sign in</title>')
  if (name === 'refused.pdf' && again) return void (res.writeHead(403, { 'content-type': 'application/pdf' }), res.end(pdf('no')))
  if (name === 'untyped.pdf' && again) return void send('', doc)
  if (name === 'cut.pdf' && again) return void req.socket.destroy()
  if (/^(half|drip|stalls)[.]pdf$/.test(name) && again) {
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': doc.length })
    res.write(doc.subarray(0, 200))
    if (name === 'half.pdf') return void setTimeout(() => req.socket.destroy(), 300)
    return void held.push(() => res.end(doc.subarray(200)))
  }
  if (name === 'held.pdf' && again) return void (res.on('close', () => gone.push(req.url)), held.push(() => send('application/pdf', doc)))
  // the first request of a command, after those of two tabs (the engine's cache holds the next one back meanwhile)
  if (name === 'twice.pdf' && nth === 3) return void held.push(() => send('application/pdf', doc))
  if (name === 'never.pdf' && nth === 2) return
  if (name === 'stuck' || (name === 'mute' && again)) return
  if (/^err(403|503)/.test(name) && again) return void (res.writeHead(Number(name.slice(3, 6)), { 'content-type': 'text/html', 'cache-control': 'no-store' }), res.end('<!doctype html><title>No</title>'))
  if (name === 'err403.svg') return void send('image/svg+xml', TRAP('err'))
  if (name === 'err503') return void (res.writeHead(200, { 'content-type': 'text/html' }), res.write(`<!doctype html><title>err</title><p>${'x'.repeat(3000)}</p>`))
  if (name === 'trap.svg') return void send('image/svg+xml', TRAP(1))
  if (name === 'loading.txt' && again) return void send('text/plain', 'x'.repeat(4000))
  if (name === 'loading.txt') return void (res.writeHead(200, { 'content-type': 'text/plain' }), res.write('x'.repeat(3000)))
  if (name === 'loading' || name === 'mute') return void (res.writeHead(200, { 'content-type': 'text/html' }), res.write(`<!doctype html><title>loading</title><p>${'x'.repeat(3000)}</p>`))
  // for the tab's own requests: with the cookie of a page of this site
  if (name === 'members.pdf' && !/member=yes/.test(req.headers.cookie ?? '')) return void send('text/html', '<!doctype html><title>Sign in</title>')
  if (name === 'login') return void send('text/html', '<!doctype html><title>login</title>', { 'set-cookie': 'member=yes; HttpOnly; SameSite=Strict; Path=/' })
  if (name === 'picture' && again) return void send('image/gif', Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAACAkQBADs=', 'base64'))
  if (name === 'picture') return void send('image/png', PIXEL)
  if (name === 'charset.txt') return void send(again ? 'Text/Plain; charset=utf-8' : 'text/plain', 'plain words')
  if (name === 'away.pdf' && again) return void (res.writeHead(302, { location: `http://127.0.0.1:${other.address().port}/away.pdf` }), res.end())
  if (name === 'near.pdf' && again) return void (res.writeHead(302, { location: '/doc.pdf' }), res.end())
  if (name === 'attached') return void send('application/octet-stream', 'not what was seen', { 'content-disposition': 'attachment; filename="other.bin"' })
  if (name === 'notes.terminal') return void send('text/plain', 'plain words')
  if (name === 'script') return void send('text/plain', 'plain words', { 'content-disposition': 'inline; filename="setup.command"' })
  if (name === 'place') return void send('application/json', '{"a":1}', { 'content-disposition': `inline; filename*=UTF-8''a%20place.inetloc` })
  if (name.startsWith('named')) return void send('application/pdf', doc, { 'content-disposition': NAMES[name][0] })
  if (name.endsWith('.pdf') || name === 'answer' || name === 'plain') return void send('application/pdf', doc)
  if (OTHERS[name]) return void send(...OTHERS[name])
  send('text/html', `<!doctype html><title>${name}</title><p>text of ${name}</p>${name === 'embeds' ? '<embed type="application/pdf" src="/doc.pdf">' : ''}`)
})
/** the header an address sends with its PDF, and the name suggested for it */
const NAMES = {
  named1: ['inline; filename="My report.pdf"', 'My report.pdf'],
  named2: [`inline; filename="x.pdf"; filename*=UTF-8''%E2%82%AC%20rates.pdf`, '\u20ac rates.pdf'],
  named3: ['inline; filename="../../up/there.pdf"', 'up there.pdf'],
  named4: ['inline; filename=run.command', 'run.command.pdf'],
  named5: ['inline; filename=".hidden.pdf"', 'hidden.pdf'],
  named6: [`inline; filename="${'n'.repeat(400)}.pdf"`, 'n'.repeat(120) + '.pdf']
}
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const work = tmpDir('swyr-pdfsave188-')
/** a site with https, whose certificate the test app trusts by its fingerprint; asked again it names an http address */
const [keyFile, crtFile] = ['site.key', 'site.crt'].map((x) => path.join(work, x))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(fs.readFileSync(crtFile)).raw).digest('base64')
const overHttps = []
const secure = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(crtFile) }, (req, res) => {
  if (req.url === '/favicon.ico') return void (res.writeHead(404), res.end())
  overHttps.push(req.url)
  if (req.url === '/down.pdf' && overHttps.filter((x) => x === req.url).length > 1) return void (res.writeHead(302, { location: A('/unsafe.pdf') }), res.end())
  res.writeHead(200, { 'content-type': 'application/pdf', 'cache-control': 'no-store' })
  res.end(pdf('over https'))
})
await new Promise((r) => secure.listen(0, '127.0.0.1', r))

async function until(fn, pred, label, ms = 12000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(50)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last)?.slice(0, 700)}`)
}

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (code) => ev((_e, c) => globalThis.__swyr.evalInActiveTab(c), code)
/** the type of the active tab's document once it shows this address (a PDF: once its viewer is there) */
const shows = (url) => until(() => js('[location.href, document.contentType, document.readyState]').catch(() => []), (x) => x?.[0]?.startsWith(url) && x[2] === 'complete', url).then((x) => x[1])
const open = async (p) => {
  const url = /^\w+:/.test(p) ? p : A(p)
  await t.dispatch('tab.new', { url, background: false })
  return shows(url)
}
const panels = async () => (await ev(() => globalThis.__swyr.savePanels().open)).map((x) => path.basename(x.suggested))
const list = async () => (await t.state()).downloads
/** Save Page As, not waited for: ended() gives its answer and what the person was told */
const begin = (win, payload = {}) =>
  ev((_e, [w, p]) => {
    const mine = (globalThis.__saved = {})
    const n = globalThis.__swyr.savePageLog().length
    const done = (v) => (mine.end = { v, told: globalThis.__swyr.savePageLog().slice(n).map((x) => x.told).filter(Boolean) })
    void (w ? globalThis.__swyr.dispatchIn(w, 'page.saveAs', p) : globalThis.__swyr.dispatch('page.saveAs', p)).then(done, (err) => done(String(err)))
  }, [win, payload])
const ended = () => until(() => ev(() => globalThis.__saved.end), Boolean, 'the command to answer')
/** the name the panel suggests */
const suggested = async (win) => {
  await begin(win)
  return (await until(panels, (x) => x.length === 1, 'the save panel', 5000))[0]
}
const answer = async (file) => assert.equal(await ev((_e, x) => globalThis.__swyr.answerSavePanel(x), file), true)
const holdsBytes = (file, bytes) => assert.ok(fs.readFileSync(file).equals(bytes), 'the file is not the document: ' + fs.readFileSync(file, 'latin1').slice(0, 80))
/** the panel is answered with a path, and the file is there in full, marked as a download is; no row */
const saved = async (file, bytes) => {
  await answer(file)
  assert.deepEqual(await ended(), { v: file, told: ['Document saved'] })
  holdsBytes(file, bytes)
  assert.match(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' }), /^0081;[0-9a-f]{8};lathe;/)
  assert.deepEqual(await list(), [], 'a row')
}
const REFUSED = {
  address: 'Save Page As does not save a document with a blob: address, so nothing was saved',
  form: 'This document is the answer to a form, which lathe does not send again, so it was not saved',
  again: 'The document could not be fetched again, so nothing was saved',
  type: 'What the server sent this time is not marked as the same kind of document, so nothing was saved',
  file: 'The file could not be read again, so nothing was saved',
  origin: 'This time the document came from another site, so nothing was saved',
  late: 'The document did not come in time, so nothing was saved',
  stopped: 'The document stopped coming, so nothing was saved',
  failed: 'The document could not be saved',
  loading: 'This tab is still loading or does not answer, so nothing was saved; try again once it has loaded',
  runs: 'Save Page As does not save a file that can run or open something when it is opened, so nothing was saved',
  closed: 'The tab was closed before the document was saved, so nothing was saved',
  unsafe: 'The server sent the request on to an address without https, so nothing was saved',
  taken: (name) => `The document was not saved: ${name} is already there, and it was not replaced`
}
const UNMARKED = 'Document saved, but it could not be marked as a download, so macOS will not check it as one'
const told = async (message, label, win) => {
  assert.deepEqual(await ended(), { v: false, told: [message] }, label)
  await until(async () => (await t.state()).windows.find((w) => !win || w.id === win).overlay?.message, (x) => x === message, 'the message')
  assert.deepEqual(await panels(), [], label)
}

async function part(name, fn) {
  const id = name.split(' ')[0]
  if (only.length && !only.includes(id)) return
  const dir = path.join(work, id)
  fs.mkdirSync(dir)
  try {
    await fn(dir)
    console.log('pdfsave188: PASS', name)
  } catch (err) {
    failed.push(id)
    console.log('pdfsave188: FAIL', name, '\n  ', String(err?.stack ?? err).split('\n').slice(0, 14).join('\n   '))
  } finally {
    // what a part left waiting
    release()
    server.closeAllConnections()
    await ev(() => {
      while (globalThis.__swyr.answerSavePanel(null));
    })
  }
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await ev(() => globalThis.__swyr.savePanels(true))
  const downloads = path.join(t.userData, 'downloads')
  fs.mkdirSync(downloads, { recursive: true })
  /** the downloads folder has these files and nothing else, a hidden one neither */
  const holds = (names) => until(() => fs.readdirSync(downloads).sort(), (x) => JSON.stringify(x) === JSON.stringify(names), `only ${names} in the downloads folder`)
  /** a private window with this address in its tab */
  const privately = async (p) => {
    await t.dispatch('window.newIncognito', {})
    const id = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    await ev((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url, background: false }), [id, A(p)])
    // (a PDF is there once its viewer is; the tab of that window, whichever window is in front)
    await until(() => ev(({ webContents }, url) => webContents.getAllWebContents().some((w) => w.getURL() === url && w.mainFrame.framesInSubtree.length === 3), A(p)), Boolean, 'the private PDF')
    return id
  }
  const closePrivate = async (id) => {
    await ev((_e, w) => globalThis.__swyr.dispatchIn(w, 'window.close', {}), id)
    await t.waitFor((s) => s.windows.length === 1, 'the private window closed')
  }

  await part('D1 an open PDF is saved as itself, under its own name', async (dir) => {
    const file = path.join(dir, 'doc.pdf')
    assert.equal(await open('/doc.pdf?a=text/plain&b=multipart/form-data;&c=application/x-www-form-urlencoded#page=1'), 'application/pdf')
    assert.equal(await suggested(), 'doc.pdf')
    await answer(null)
    assert.deepEqual(await ended(), { v: false, told: [] })
    assert.deepEqual(fs.readdirSync(dir), [])
    await suggested()
    await saved(file, pdf('doc.pdf'))
    // chosen again: the panel asked about the file, which is replaced
    fs.writeFileSync(file, 'older')
    await suggested()
    await saved(file, pdf('doc.pdf'))
    // a path that came with the command: nobody was asked about the file there
    fs.writeFileSync(file, 'mine')
    await begin(undefined, { path: file })
    await told(REFUSED.taken('doc.pdf'), 'a path with the command')
    // written to while the document came
    await open('/drip.pdf')
    await suggested()
    await answer(file)
    await until(() => fs.readdirSync(dir).length, (n) => n === 2, 'the hidden folder')
    fs.writeFileSync(file, 'mine again')
    release()
    await told(REFUSED.taken('doc.pdf'), 'written to meanwhile')
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine again')
    assert.deepEqual(fs.readdirSync(dir), ['doc.pdf'])
    // the site's cookies go with the request
    await open('/login')
    await open('/members.pdf')
    await suggested()
    await saved(path.join(dir, 'members.pdf'), pdf('members.pdf'))
    // the mark cannot be set
    await ev(() => void (process.env.SWYR_TEST_QUARANTINE = 'fail'))
    try {
      await suggested()
      await answer(path.join(dir, 'unmarked.pdf'))
      assert.deepEqual(await ended(), { v: path.join(dir, 'unmarked.pdf'), told: [UNMARKED] })
    } finally {
      await ev(() => void delete process.env.SWYR_TEST_QUARANTINE)
    }
    await holds([])
  })

  await part('D2 a PDF opened from a local file is saved as itself', async (dir) => {
    const own = path.join(dir, 'local file.pdf')
    fs.writeFileSync(own, pdf('local'))
    assert.equal(await open(pathToFileURL(own).href), 'application/pdf')
    assert.equal(await suggested(), 'local file.pdf')
    await saved(path.join(dir, 'copy.pdf'), pdf('local'))
    assert.ok(fs.readFileSync(own).equals(pdf('local')))
    fs.unlinkSync(own)
    await begin()
    await told(REFUSED.file, 'the file is gone')
  })

  await part('D3 a PDF the page made or that answers a form is refused, and the form is not sent again', async (dir) => {
    await open('/maker')
    await js(`fetch('/doc.pdf').then((r) => r.blob()).then((b) => (location.href = URL.createObjectURL(b))); 1`)
    assert.equal(await shows('blob:'), 'application/pdf')
    await begin()
    await told(REFUSED.address, 'made by the page')
    for (const kind of ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']) {
      await open('/form')
      await js(`{ const f = Object.assign(document.createElement('form'), { method: 'post', action: '/answer', enctype: '${kind}' }); f.append(Object.assign(document.createElement('input'), { name: 'a', value: 'b' })); document.body.append(f); f.submit() } 1`)
      assert.equal(await shows(A('/answer')), 'application/pdf')
      const n = hits.length
      await begin()
      await told(REFUSED.form, kind)
      assert.deepEqual(hits.slice(n), [], kind)
    }
    // a form whose answer leads to an address of its own: that address was not sent the form
    await open('/form')
    await js(`document.body.insertAdjacentHTML('beforeend', '<form method="post" action="/moved"></form>'); document.forms[0].submit(); 1`)
    await shows(A('/after.pdf'))
    assert.equal(await suggested(), 'after.pdf')
    await saved(path.join(dir, 'after.pdf'), pdf('after.pdf'))
  })

  await part('D4 nothing is left when the server does not send the document again', async (dir) => {
    for (const [name, message] of [['signin.pdf', REFUSED.type], ['untyped.pdf', REFUSED.type], ['refused.pdf', REFUSED.again], ['cut.pdf', REFUSED.again]]) {
      await open('/' + name)
      await begin()
      await told(message, name)
    }
    // the head comes, the rest does not
    const file = path.join(dir, 'x.pdf')
    for (const [name, message] of [['half.pdf', REFUSED.failed], ['stalls.pdf', REFUSED.stopped]]) {
      fs.writeFileSync(file, 'mine')
      await open('/' + name)
      await suggested()
      await answer(file)
      await told(message, name)
      assert.deepEqual(fs.readdirSync(dir), ['x.pdf'], name)
      assert.equal(fs.readFileSync(file, 'utf8'), 'mine')
    }
    release()
    // an answer that does not come, then comes
    await open('/held.pdf')
    await begin()
    await told(REFUSED.late, 'late')
    assert.equal(held.length, 1)
    release()
    await sleep(500)
    assert.deepEqual([await list(), await panels()], [[], []], 'the late answer')
    await holds([])
    // and it can be asked for again
    await begin()
    await until(() => held.length, (n) => n === 1, 'the next request')
    release()
    await until(panels, (x) => x[0] === 'held.pdf', 'the save panel')
    await saved(path.join(dir, 'held.pdf'), pdf('held.pdf'))
  })

  await part('D5 where the tab goes after the command does not change what is saved', async (dir) => {
    await open('/doc.pdf')
    await suggested()
    await t.dispatch('tab.navigate', { url: A('/two') })
    await shows(A('/two'))
    await saved(path.join(dir, 'doc.pdf'), pdf('doc.pdf'))
    // on to another document, saved too, before the first one is there
    await open('/held.pdf?first')
    await begin()
    await until(() => held.length, (n) => n === 1, 'the request')
    await ev(() => (globalThis.__first = globalThis.__saved))
    await t.dispatch('tab.navigate', { url: A('/second.pdf') })
    await shows(A('/second.pdf'))
    assert.equal(await suggested(), 'second.pdf')
    await saved(path.join(dir, 'second.pdf'), pdf('second.pdf'))
    release()
    await until(panels, (x) => x[0] === 'held.pdf', 'the panel of the first')
    await answer(path.join(dir, 'first.pdf'))
    assert.equal((await until(() => ev(() => globalThis.__first.end), Boolean, 'the first command')).v, path.join(dir, 'first.pdf'))
    holdsBytes(path.join(dir, 'first.pdf'), pdf('held.pdf'))
  })

  await part('D6 a private window leaves the document in no data file read here', async (dir) => {
    const P = await privately('/secret.pdf')
    assert.equal(await suggested(P), 'secret.pdf')
    await sleep(300)
    await holds([])
    assert.deepEqual(fs.readdirSync(dir), [])
    await saved(path.join(dir, 'kept.pdf'), pdf('secret.pdf'))
    await closePrivate(P)
    assert.deepEqual(await t.dispatch('history.query', { query: 'secret' }), [])
    await sleep(700)
    const names = fs.readdirSync(t.userData, { withFileTypes: true }).filter((x) => x.isFile() && /json|db|sqlite/.test(x.name))
    assert.ok(names.length > 0)
    for (const { name } of names) assert.ok(!/secret[.]pdf|kept[.]pdf|swyr-saving/.test(fs.readFileSync(path.join(t.userData, name), 'latin1')), `${name} names the private document`)
  })

  await part('D7 other documents are saved as themselves, and a page with a PDF in it as a page', async (dir) => {
    for (const [name, [type, bytes]] of Object.entries(OTHERS)) {
      assert.equal(await open('/' + name), type)
      assert.equal(await suggested(), name)
      await saved(path.join(dir, name), bytes)
    }
    // one whose address is the document
    assert.equal(await open('data:image/png;base64,' + PIXEL.toString('base64')), 'image/png')
    assert.equal(await suggested(), 'download.png')
    await saved(path.join(dir, 'data.png'), PIXEL)
    await open('/embeds')
    await until(() => ev(({ webContents }, url) => webContents.getAllWebContents().find((w) => w.getURL() === url)?.mainFrame.framesInSubtree.length, A('/embeds')), (n) => n === 4, 'the PDF in the page')
    assert.equal(await suggested(), 'embeds.html')
    const file = path.join(dir, 'embeds.html')
    await answer(file)
    assert.equal((await ended()).v, file)
    assert.match(fs.readFileSync(file, 'utf8'), /text of embeds/)
  })

  await part('D8 the name suggested is the server\'s or the address\'s, cleaned and with the ending of the type', async () => {
    for (const [p, name] of [...Object.entries(NAMES).map(([k, [, n]]) => ['/' + k, n]), ['/plain', 'plain.pdf'], ['/a%20b%2Fc.pdf', 'a b c.pdf']]) {
      await open(p)
      assert.equal(await suggested(), name, p)
      await answer(null)
      await ended()
    }
  })

  await part('E1 a page that says it has another type is saved as the page it is', async (dir) => {
    for (const [name, lie] of [
      ['defined', `Object.defineProperty(document, 'contentType', { value: 'application/octet-stream' })`],
      ['prototype', `Object.defineProperty(Document.prototype, 'contentType', { get: () => 'application/octet-stream' })`],
      ['element', `document.body.append(Object.assign(new Image(), { name: 'contentType' }))`]
    ]) {
      await open('/' + name)
      await js(`${lie}; 1`)
      assert.equal(await suggested(), name + '.html')
      const file = path.join(dir, name + '.html')
      await answer(file)
      assert.deepEqual(await ended(), { v: file, told: ['Page saved'] })
      assert.match(fs.readFileSync(file, 'utf8'), new RegExp('text of ' + name))
    }
  })

  await part('E2 an address a page or document gave itself without a load is not asked for', async (dir) => {
    await open('/liar')
    await js(`Object.defineProperty(document, 'contentType', { value: 'application/octet-stream' }); history.replaceState(null, '', '/attached'); 1`)
    assert.equal(await suggested(), 'liar.html')
    await answer(null)
    // a script of the same site that holds the tab can change the address of a document too
    await open('/doc.pdf')
    await js(`history.replaceState(null, '', '/attached.pdf'); 1`)
    assert.equal(await suggested(), 'doc.pdf')
    await saved(path.join(dir, 'doc.pdf'), pdf('doc.pdf'))
    // and with it what the engine keeps of a form
    await open('/form')
    await js(`document.body.insertAdjacentHTML('beforeend', '<form method="post" action="/answer"></form>'); document.forms[0].submit(); 1`)
    await shows(A('/answer'))
    await js(`history.replaceState(null, '', '/attached.pdf'); 1`)
    const n = hits.length
    await begin()
    await told(REFUSED.form, 'the answer to a form with another address')
    assert.deepEqual(hits.slice(n), [])
    assert.deepEqual(hits.filter((x) => x.includes('attached')), [])
  })

  await part('E3 a refused document puts up no panel and leaves no row or file', async () => {
    try {
      for (const ask of [true, false]) {
        await t.dispatch('settings.set', { askDownloadLocation: ask })
        for (const p of [false, true]) {
          const file = `signin.pdf?${ask}${p}`
          const win = p ? await privately('/' + file) : (await open('/' + file), undefined)
          const made = []
          const watch = fs.watch(downloads, (_e, f) => made.push(f))
          await begin(win)
          await told(REFUSED.type, file, win)
          await sleep(500)
          watch.close()
          // (the log has the panels of downloads, told looked for others)
          assert.deepEqual(await ev(() => globalThis.__swyr.savePanels().log), [], `a panel: ${file}`)
          assert.deepEqual([await list(), made], [[], []], `a row, or a file for a moment: ${file}`)
          if (p) await closePrivate(win)
        }
      }
    } finally {
      await t.dispatch('settings.set', { askDownloadLocation: false })
      for (const w of (await t.state()).windows) if (w.incognito) await closePrivate(w.id)
    }
  })

  await part('E4 the second answer has to have the type of the document shown', async (dir) => {
    assert.equal(await open('/picture'), 'image/png')
    await begin()
    await told(REFUSED.type, 'a GIF for a PNG')
    // what is said beside the type does not count
    await open('/charset.txt')
    assert.equal(await suggested(), 'charset.txt')
    await saved(path.join(dir, 'charset.txt'), Buffer.from('plain words'))
  })

  await part('E5 the second answer has to come from the origin of the document shown', async (dir) => {
    await open('/away.pdf')
    await begin()
    await told(REFUSED.origin, 'sent to another origin')
    // in the same origin the name is that of the last address
    await open('/near.pdf')
    assert.equal(await suggested(), 'doc.pdf')
    await saved(path.join(dir, 'near.pdf'), pdf('doc.pdf'))
  })

  await part('F1 two tabs with the same address, saved at once, get a panel and a file each', async (dir) => {
    const tabs = []
    for (let n = 0; n < 2; n++) {
      await open('/twice.pdf')
      tabs.push((await t.state()).windows[0].activeItemId)
    }
    await begin()
    await until(() => held.length, (n) => n === 1, 'the first request')
    await t.dispatch('tab.activate', { id: tabs[0] })
    await until(async () => (await t.state()).windows[0].activeItemId, (x) => x === tabs[0], 'the other tab')
    await begin()
    await sleep(500)
    release()
    const files = ['a.pdf', 'b.pdf'].map((x) => path.join(dir, x))
    for (const file of files) {
      await until(panels, (x) => x[0] === 'twice.pdf', 'the panel for ' + path.basename(file), 5000)
      await answer(file)
      await until(() => fs.existsSync(file), Boolean, path.basename(file))
    }
    await sleep(300)
    for (const file of files) holdsBytes(file, pdf('twice.pdf'))
    await holds([])
  })

  // (asked of the frame: the test hook waits until a page has loaded)
  const inFrame = (url, code) => ev(({ webContents }, [url, c]) => webContents.getAllWebContents().find((w) => w.getURL() === url)?.mainFrame.executeJavaScript(c), [url, code]).catch(() => false)
  const start = async (url, there = 'document.body?.textContent.length > 2000') => {
    // what earlier tabs still wait for goes: the engine has six connections to a server at most
    server.closeAllConnections()
    await t.dispatch('tab.new', { url, background: false })
    await until(() => inFrame(url, there), Boolean, url)
  }

  await part('F2 in a tab still loading the second answer tells a document from a page', async (dir) => {
    await start(A('/loading.txt'))
    assert.equal(await suggested(), 'loading.txt')
    await saved(path.join(dir, 'loading.txt'), Buffer.from('x'.repeat(4000)))
    // a document that is there, in a tab on its way to a page that does not answer
    await open('/doc.pdf')
    await js(`location.href = '/stuck'; 1`)
    await until(() => hits.includes('GET/stuck'), Boolean, 'the next page asked for')
    assert.equal(await suggested(), 'doc.pdf')
    await saved(path.join(dir, 'doc.pdf'), pdf('doc.pdf'))
    // a page, whatever it says of itself
    await start(A('/loading'))
    for (const lie of ['1', `Object.defineProperty(Document.prototype, 'contentType', { get: () => 'application/pdf' }); 1`]) {
      assert.equal(await inFrame(A('/loading'), lie), 1)
      assert.equal(await suggested(), 'loading.html')
      await answer(null)
      assert.deepEqual(await ended(), { v: false, told: [] })
    }
    // no second answer
    await start(A('/mute'))
    await begin()
    await told(REFUSED.loading, 'no second answer')
    // a local page is known by its ending, another local file is not saved
    const local = (name, text) => (fs.writeFileSync(path.join(dir, name), text), pathToFileURL(path.join(dir, name)).href)
    await start(local('local.html', `<!doctype html><title>local</title><p>${'x'.repeat(3000)}</p><img src="${A('/stuck?local')}">`))
    assert.equal(await suggested(), 'local.html')
    await answer(null)
    await start(local('local.svg', `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="${A('/stuck?picture')}" width="5" height="5"/></svg>`), `Boolean(document.querySelector('image'))`)
    await begin()
    await told(REFUSED.loading, 'a local picture')
    await holds([])
  })

  await part('G1 an SVG picture still loading that says it is a page is saved as the picture', async (dir) => {
    await start(A('/trap.svg'), `document.contentType === 'text/html'`)
    await until(() => hits.includes('GET/stuck?1'), Boolean, 'the image that does not come')
    assert.equal(await suggested(), 'trap.svg')
    await saved(path.join(dir, 'trap.svg'), TRAP(1))
  })

  await part('G2 a document whose name ends as that of a file that runs or opens something is refused', async (dir) => {
    for (const p of ['/notes.terminal', '/script', '/place']) {
      await open(p)
      await begin()
      await told(REFUSED.runs, p)
    }
    // typed in the panel it is the person's choice
    await open('/words.txt')
    await suggested()
    await saved(path.join(dir, 'typed.command'), Buffer.from('plain words'))
    await holds([])
  })

  await part('G3 a tab or private window closed before the answer comes ends the request', async () => {
    // (longer than this step waits)
    await ev(() => void (process.env.SWYR_TEST_SAVE_LIMIT_MS = '60000'))
    try {
      for (const p of [false, true]) {
        const url = '/held.pdf?closed=' + p
        const win = p ? await privately(url) : (await open(url), undefined)
        await begin(win)
        await until(() => held.length, (n) => n === 1, 'the request')
        assert.deepEqual(gone.filter((x) => x === url), [])
        if (p) await closePrivate(win)
        else await t.dispatch('tab.close', {})
        await until(() => gone.filter((x) => x === url).length, (n) => n === 1, `the end of the request, private: ${p}`, 3000)
        assert.deepEqual(await ended(), { v: false, told: [REFUSED.closed] })
        release()
      }
      assert.deepEqual(await panels(), [])
    } finally {
      await ev(() => void (process.env.SWYR_TEST_SAVE_LIMIT_MS = '3000'))
      for (const w of (await t.state()).windows) if (w.incognito) await closePrivate(w.id)
    }
  })

  await part('G4 a document shown over https is not asked for at an http address', async (dir) => {
    const S = (p) => `https://127.0.0.1:${secure.address().port}${p}`
    await open(S('/safe.pdf'))
    assert.equal(await suggested(), 'safe.pdf')
    await saved(path.join(dir, 'safe.pdf'), pdf('over https'))
    await open(S('/down.pdf'))
    await begin()
    await ended()
    assert.equal(overHttps.filter((x) => x === '/down.pdf').length, 2)
    assert.deepEqual(hits.filter((x) => x.includes('unsafe')), [], 'the http address was asked')
    await told(REFUSED.unsafe, 'sent on to http')
  })

  await part('H1 the answer to a form, still loading, is not saved', async () => {
    for (const [p, there] of [['/drawn', `document.contentType === 'text/html'`], ['/told', 'document.body?.textContent.length > 2000']]) {
      server.closeAllConnections()
      await open('/form')
      await js(`document.body.insertAdjacentHTML('beforeend', '<form method="post" action="${p}"></form>'); document.forms[0].submit(); 1`)
      await until(() => inFrame(A(p), there), Boolean, p)
      if (p === '/drawn') await until(() => hits.includes('GET/stuck?drawn'), Boolean, 'the image that does not come')
      const n = hits.length
      await begin()
      await until(async () => (await panels()).length || (await ev(() => globalThis.__saved.end)), Boolean, 'a panel or an answer')
      assert.deepEqual(await panels(), [], p)
      await told(REFUSED.loading, p)
      assert.deepEqual(hits.slice(n), [], p)
    }
  })

  await part('H2 a tab still loading is not saved when the second answer is an error', async () => {
    for (const [p, there] of [['/err403.svg', `document.contentType === 'text/html'`], ['/err503', undefined]]) {
      await start(A(p), there)
      if (there) await until(() => hits.includes('GET/stuck?err'), Boolean, 'the image that does not come')
      await begin()
      await until(async () => (await panels()).length || (await ev(() => globalThis.__saved.end)), Boolean, 'a panel or an answer')
      assert.deepEqual(await panels(), [], p)
      await told(REFUSED.again, p)
      assert.equal(hits.filter((x) => x === 'GET' + p).length, 2)
    }
  })

  await part('F3 a download goes on as any other after a save of its address ran out of time', async () => {
    const files = []
    for (const closed of [false, true]) {
      const url = A('/never.pdf?' + closed)
      await open(url)
      await begin()
      await told(REFUSED.late, 'late')
      if (closed) {
        await t.dispatch('tab.close', {})
        await open('/two')
      }
      await js('1')
      await ev(({ webContents }, [url, from]) => webContents.getAllWebContents().find((w) => w.getURL() === from).downloadURL(url), [url, closed ? A('/two') : url])
      const row = (await until(list, (l) => l[0]?.url === url && l[0].state === 'completed', `the row, tab closed: ${closed}`))[0]
      holdsBytes(row.path, pdf('never.pdf'))
      assert.equal(path.dirname(row.path), downloads)
      files.push(path.basename(row.path))
    }
    assert.deepEqual(files, ['never.pdf', 'never (1).pdf'])
    assert.equal((await list()).length, 2)
  })
} finally {
  release()
  await t.close()
  server.close()
  server.closeAllConnections()
  other.close()
  secure.close()
  secure.closeAllConnections()
}
if (failed.length) {
  console.log('pdfsave188: failed', failed.join(', '))
  process.exit(1)
}
console.log('pdfsave188: all passed')
