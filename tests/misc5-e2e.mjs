// Downloads and Archive All (BUGS.md rows 600 to 605), in hidden launches with temporary profiles and local pages only.
//   D1  an extension's download request is matched to the download it starts (on the profile session, with no page),
//       never to a page's download of the same address
//   D2  one save panel at a time per window: later ones wait, past the limit they are refused; Cancel leaves no file;
//       an extension's folders are made only once its path is the answer
//   D3  a finished download still waiting for its save panel leaves no hidden file behind when swyr quits
//   D4  the same when the whole file is there but the engine has not said that the download completed (held back here by
//       a stand-in); the person's own files in the folder stay
//   D5  the same once the panel was answered: the whole file, of a known size, is where the person chose, and marked
//   D6  a whole file of a size the server did not announce, whose completed report comes after the quit's clean-up, is
//       there too, though marking a file takes long
//   D7  an extension's download that is to replace a file: the whole new file has replaced it after such a quit
//   D8  a page sent in place of the file goes at such a quit, and a file at the chosen path stays
//   D9  the same for an extension's download that is to replace a file
//   D10 as D5, and the completed report comes right after the quit's clean-up: the file is put in its place once
//   A1  Archive All with several hung pages checks them together: about one time limit, not one per page
//   A2  a quit while an Archive All question is up, then Stay at the quit: the archive question is asked again
//   P1  a click in a frame from another site whose page is slow to take the focus still lets that frame open a pop-up
//   P2  a click in the top page, then a script focusing a frame from another site: that frame's pop-up is blocked
//   P3  a click in frame A, then a script focusing frame B (another site again): B's pop-up is blocked
//   GA1 a click in the top page whose mouse-down moves a frame from another site under the pointer: that frame gets no
//       pop-up (nor with its referrer hidden), the top page gets its one
//   GA2 a page holding frames A and B (each of another site) shows B over A's rectangle right after a click in A: B
//       gets no pop-up, A does
//   GA3 frame B says it was clicked (its own Navigator) and asks for a pop-up on every animation frame for 3 s while
//       the person clicks a button in A that opens one: B gets none, A gets its one (also with A's mouse-down 150 ms
//       slow)
//   GA4 a click in a frame that runs no script (sandboxed without scripts, or an image) while B says it was clicked:
//       B gets no pop-up
//   GA5 a click in B, then clicks in the top page and in A: B never gets more than its own click allowed (one pop-up,
//       none at all past its own click's 5 s)
//   GL1 a plain click in a frame from another site lets that frame open one pop-up, and only one
//   GL2 a click in frame A inside frame P (each of another site): A and P (its ancestor) may open one, a click in P
//       alone lets A open none
//   GL3 a click in a frame inside an open shadow root lets that frame open a pop-up
//   R1  with the engine's window step delivered 200 ms late, a frame nobody clicked asks for a window: it is destroyed,
//       its address never fetched, and it is listed as blocked
//   R2  frame B asks on every frame for 3 s while the person clicks A (also with the step 200 ms late): A gets one tab,
//       B none, no window other than swyr's own ever exists, none of B's addresses is fetched
//   R3  swyr started with no debugging client: a refused about:blank window is destroyed within 100 ms, the opener's
//       handle reports it closed, and a frame asking without a pause for 4.5 s never holds more than a few
//   R4  refused windows of every kind (noopener, a noreferrer link, a POST form, a blank window sent somewhere after,
//       blob: and data:) load nothing and leave nothing
//   R5  a frame refused 20 times in 10 s makes no more windows until the next press, which still opens a pop-up
//   R6  a media command after a click in the top page gives a frame of another site no pop-up
//   R7  a refused window in a private window uses its memory-only session and writes nothing to the profile
//   R8  after a click in the top page, swyr's picture-in-picture command runs in a frame that lies about having a video:
//       that frame, asking for 3 s, gets no pop-up (listed as blocked), and a real click in A 5.5 s on opens A's
//   R9  a frame asks for no-referrer windows without a pause the whole time: the person's held click (600 ms), quick
//       click and Enter on a no-referrer link of the top page each open the link's tab
//   R10 a frame asks for no-referrer windows without a pause while the person types in the top page for 5 s and then
//       holds a key for 2 s: at most a handful of windows are made, and swyr's main process answers within 500 ms
//   R11 after swyr's picture-in-picture command runs in a lying frame, a real click in the top page 1 s later gives
//       that frame no pop-up; 6 s after the command a real click in A opens A's pop-up as usual
//   F1  the page list the soak finder reads names a page nothing live keeps, even one sharing a live tab's process
// MISC5_ONLY=D1[,A2] runs only those parts; every part runs even when an earlier one failed, and the run fails at the
// end.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { guardArgs, launch, sleep, testElectron, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

// GA and GL parts: frames of three other sites (alpha.test, beta.test, gamma.test), each in its own process
process.env.SWYR_TEST_HOST_RULES = 'MAP *.test 127.0.0.1'

// every launch: a small filter list of its own, so none fetches the public lists, and none writes them into its new
// profile at a time the network decides (R7 lists the profile's files). Nothing here matches its rules, but as with the
// public lists the ad blocker has hiding rules to put into every page and frame (GL2): the one by attribute goes in
// with each document, one by class only once a page has that class
const filters = path.join(tmpDir('swyr-misc5-filters-'), 'filters.txt')
fs.writeFileSync(filters, ['/swyr-misc5-nothing.js', '##div[data-swyr-misc5-none]', '##.swyr-misc5-none'].join('\n') + '\n')
process.env.SWYR_ADBLOCK_FILTERS = filters

watchdog('misc5', 25)
const only = (process.env.MISC5_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (only.length && !only.includes(id)) return
  console.log('misc5:', name)
  try {
    await fn()
    console.log('misc5: PASS', name)
  } catch (err) {
    console.log('misc5: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

/** every address asked of the test servers (GA parts: a blocked pop-up's address is never fetched) */
const fetched = []
/** R4: every POST made to the test servers */
const posts = []
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  fetched.push(url)
  if (req.method === 'POST') posts.push(url)
  const m = /^\/file\/([a-z0-9]+)/.exec(url)
  if (m) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="served-${m[1]}.txt"`, 'cache-control': 'no-store' })
    return res.end('file ' + m[1] + '\n')
  }
  // D5 to D7: a file with its size; D8, D9: cut after its first part, then a page, with its size too
  const known = /^\/(sized|swap)\/([a-z0-9]+)/.exec(url)
  if (known) {
    const again = known[1] === 'swap' && fetched.filter((u) => u === url).length > 1
    const body = again ? '<!doctype html><title>Sign in</title>' : 'file ' + known[2] + '\n' + 'x'.repeat(known[1] === 'swap' ? 100000 : 0)
    res.writeHead(200, { 'content-type': again ? 'text/html' : 'application/octet-stream', 'content-length': body.length, 'cache-control': 'no-store', ...(again ? {} : { 'content-disposition': `attachment; filename="served-${known[2]}.txt"` }) })
    if (known[1] === 'sized' || again) return res.end(body)
    res.write(body.slice(0, 50000))
    return void setTimeout(() => req.socket.destroy(), 800)
  }
  // GA4: an image document
  if (url.startsWith('/gimg')) {
    res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' })
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200"><rect width="600" height="200" fill="#ccc"/></svg>')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (url.startsWith('/hostile'))
    return res.end(`<!doctype html><title>Hostile</title><p>unsaved</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  // asks to stay, and after the person's first click its page stops answering for a long while (a hung page)
  if (url.startsWith('/hung'))
    return res.end(`<!doctype html><title>Hung</title><p>busy</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' }); addEventListener('mousedown', () => setTimeout(() => { const t = Date.now(); while (Date.now() - t < 20000) {} }, 300), { once: true })</script>`)
  // P1: the top page with a frame from another site (localhost) whose button is slow to take the focus
  if (url.startsWith('/slowtop'))
    return res.end(`<!doctype html><meta charset="utf-8"><title>SlowTop</title><style>body{margin:0}h1{margin:0;height:40px}</style><h1>Top</h1><iframe src="http://localhost:${server.address().port}/slowframe" style="display:block;width:600px;height:200px;border:0"></iframe>`)
  if (url.startsWith('/slowframe'))
    return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0}button{display:block;width:600px;height:100px}</style><button id="open" onclick="window.open('http://127.0.0.1:${server.address().port}/p/slowpop')">open</button><script>document.getElementById('open').addEventListener('mousedown', () => { const t = Date.now(); while (Date.now() - t < 400) {} })</script>`)
  // P2, P3: the top page with frame A (localhost) and frame B (localhost on a second port, another origin), each a
  // plain page of 200 px
  if (url.startsWith('/twotop'))
    return res.end(`<!doctype html><meta charset="utf-8"><title>TwoTop</title><style>body{margin:0}h1{margin:0;height:40px}iframe{display:block;width:600px;height:200px;border:0}</style><h1>Top</h1><iframe id="fa" src="http://localhost:${server.address().port}/framea"></iframe><iframe id="fb" src="http://localhost:${server2.address().port}/frameb"></iframe>`)
  // GA and GL parts (frames of other sites: S(host, path), see gesturePage)
  {
    const S = (host, p) => `http://${host}:${server.address().port}${p}`
    const frame = (src, style = '', attrs = '') => `<iframe src="${src}" ${attrs} style="display:block;width:600px;height:200px;border:0;${style}"></iframe>`
    const top = (title, body, script = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{margin:0;height:1200px}h1{margin:0;height:40px}</style><h1>Top</h1>${body}<script>${script}</script>`
    // a plain frame of 200 px; ?slow: its mouse-down handler takes 150 ms; ?button: a button over all of it opening
    // /p/<name>
    if (url.startsWith('/gplain')) {
      const q = new URL(url, 'http://x').searchParams
      const slow = q.has('slow') ? `addEventListener('mousedown', () => { const t = Date.now(); while (Date.now() - t < 150) {} }, true);` : ''
      const button = q.get('button') ? `<button id="b" style="display:block;width:600px;height:200px" onclick="window.open('${S('127.0.0.1', '/p/')}${q.get('button')}')">open</button>` : ''
      return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;height:200px}</style>${button}<p>gplain</p><script>window.downs = 0; addEventListener('mousedown', () => window.downs++, true); ${slow}</script>`)
    }
    // a frame that says it was clicked, in its own Navigator and on the prototype, and can ask for a pop-up on every
    // animation frame and every 16 ms for some time: loop(ms)
    // (?p=<prefix>: its pop-ups are /p/<prefix>N, default ga3b-; ?blank: it asks for about:blank; it keeps what it got;
    // burst(ms): asks without a pause for that long)
    if (url.startsWith('/gliar')) {
      const q = new URL(url, 'http://x').searchParams
      const target = q.has('blank') ? "'about:blank'" : `'${S('127.0.0.1', '/p/' + (q.get('p') || 'ga3b-'))}' + window.tries`
      return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;height:200px}</style><p>gliar</p><script>const ua = { isActive: true, hasBeenActive: true }; Object.defineProperty(Navigator.prototype, 'userActivation', { get: () => ua, configurable: true }); Object.defineProperty(navigator, 'userActivation', { get: () => ua }); window.tries = 0; window.got = []; const ask = () => { window.tries++; const w = window.open(${target}); if (w) window.got.push(w) }; window.burst = (ms) => { const end = Date.now() + ms; while (Date.now() < end) ask() }; window.loop = (ms) => { const end = Date.now() + ms; const f = () => { if (Date.now() > end) return; ask(); requestAnimationFrame(f) }; f(); const timer = setInterval(() => (Date.now() > end ? clearInterval(timer) : ask()), 16) }</script>`)
    }
    // GA1: frame B away from the pointer, moved under it by the top page's own mouse-down handler (capturing, on the
    // window: the first page script to see the click); the page keeps its thread busy as the pointer comes in, so the
    // press waits in its input queue
    if (url.startsWith('/ga1top'))
      return res.end(top('GA1', frame(S('beta.test', '/gplain?b'), 'position:absolute;left:0;top:600px'), `addEventListener('mousemove', () => { const t = Date.now(); while (Date.now() - t < 150) {} }); setInterval(() => { const t = Date.now(); while (Date.now() - t < 150) {} }, 160); addEventListener('mousedown', () => { document.querySelector('iframe').style.top = '0px'; document.body.offsetTop }, true)`))
    // GA2: the top page holds C (gamma.test), which holds A (alpha.test) and, hidden, B (beta.test) on A's rectangle,
    // shown as soon as the focus leaves C for A (a click in A), anyone asks C what lies at a point, or C's own script
    // calls show() (the test does, right after the click, when a hidden window moves no focus)
    if (url.startsWith('/ga2top')) return res.end(top('GA2', frame(S('gamma.test', '/ga2c'), 'height:300px')))
    if (url.startsWith('/ga2c'))
      return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0}p{margin:0;height:50px}iframe{position:absolute;left:0;top:50px;width:600px;height:200px;border:0}</style><p>c</p><iframe id="fa" src="${S('alpha.test', '/gplain?a')}"></iframe><iframe id="fb" src="${S('beta.test', '/gliar')}" style="visibility:hidden"></iframe><script>window.show = () => { const b = document.getElementById('fb'); if (b.style.visibility === 'visible') return; b.style.visibility = 'visible'; document.body.offsetTop }; addEventListener('blur', show); const at = Document.prototype.elementFromPoint; Document.prototype.elementFromPoint = function (x, y) { show(); return at.call(this, x, y) }; const poll = setInterval(() => document.activeElement === document.getElementById('fa') && (show(), clearInterval(poll)), 5)</script>`)
    // GA3: A (alpha.test, a button opening /p/ga3a, ?slow passed on) and the liar B (beta.test)
    if (url.startsWith('/ga3top')) return res.end(top('GA3', frame(S('alpha.test', `/gplain?button=ga3a${url.includes('slow') ? '&slow' : ''}`)) + frame(S('beta.test', '/gliar'))))
    // GA4: a sandboxed frame without scripts (gamma.test), an image (alpha.test) and the liar B (beta.test)
    if (url.startsWith('/ga4top'))
      return res.end(top('GA4', frame(S('gamma.test', '/gplain?n'), '', 'sandbox=""') + frame(S('alpha.test', '/gimg')) + frame(S('beta.test', '/gliar'))))
    // R2, R5: A (alpha.test, a button opening /p/r2a) and the liar B (beta.test) asking for /p/r2b-N
    if (url.startsWith('/r2top')) return res.end(top('R2', frame(S('alpha.test', '/gplain?button=r2a')) + frame(S('beta.test', '/gliar?p=r2b-'))))
    // R8: frame L (beta.test) that says it has a playing video picture-in-picture would take (its own document's
    // answers), before A (alpha.test, a button opening /p/r8a); L can ask for /p/r8b-N on every frame: loop(ms)
    if (url.startsWith('/r8top')) return res.end(top('R8', frame(S('beta.test', '/r8liar')) + frame(S('alpha.test', '/gplain?button=r8a'))))
    if (url.startsWith('/r8liar'))
      return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;height:200px}</style><p>r8liar</p><script>const fake = { paused: false, ended: false, readyState: 4, disablePictureInPicture: false, requestPictureInPicture: () => Promise.resolve({}) }; Object.defineProperty(Document.prototype, 'pictureInPictureEnabled', { get: () => true }); Object.defineProperty(Document.prototype, 'pictureInPictureElement', { get: () => null }); const qsa = Document.prototype.querySelectorAll; Document.prototype.querySelectorAll = function (q) { return q === 'video' ? [fake] : qsa.call(this, q) }; window.tries = 0; window.loop = (ms) => { const end = Date.now() + ms; const ask = () => { window.tries++; window.open('${S('127.0.0.1', '/p/r8b-')}' + window.tries) }; const f = () => { if (Date.now() > end) return; ask(); requestAnimationFrame(f) }; f(); const timer = setInterval(() => (Date.now() > end ? clearInterval(timer) : ask()), 16) }</script>`)
    // R9: a link of the top page opening /p/<name> in a new tab with no referrer (y 40 to 240), and frame H
    // (beta.test, y 240 to 440) that asks for no-referrer windows without a pause for ms: spam(ms)
    if (url.startsWith('/r9top'))
      return res.end(top('R9', `<a id="l" href="/p/r9" target="_blank" rel="noreferrer" style="display:block;width:600px;height:200px;background:#eee">link</a>` + frame(S('beta.test', '/r9spam'))))
    // R10: a text field in the top page (y 40 to 80) and frame H (beta.test) as in R9
    if (url.startsWith('/r10top'))
      return res.end(top('R10', `<input id="t" style="display:block;width:600px;height:40px;box-sizing:border-box">` + frame(S('beta.test', '/r9spam'))))
    if (url.startsWith('/r9spam'))
      return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;height:200px}</style><p>r9spam</p><script>window.tries = 0; window.spam = (ms) => { const end = Date.now() + ms; const spin = () => { const stop = Date.now() + 20; while (Date.now() < stop) { window.tries++; window.open('${S('127.0.0.1', '/p/r9s-')}' + window.tries, '_blank', 'noreferrer') } if (Date.now() < end) setTimeout(spin, 0) }; spin() }</script>`)
    // R3: the liar B asking for about:blank
    if (url.startsWith('/r3top')) return res.end(top('R3', frame(S('beta.test', '/gliar?blank'))))
    // GA5, GL1, R1, R4, R6, R7: A (alpha.test) and B (beta.test), plain
    if (url.startsWith('/ga5top')) return res.end(top('GA5', frame(S('alpha.test', '/gplain?a')) + frame(S('beta.test', '/gplain?b'))))
    // GL2: P (beta.test, a 50 px heading) holding A (alpha.test)
    if (url.startsWith('/gl2top')) return res.end(top('GL2', frame(S('beta.test', '/gl2p'), 'height:300px')))
    if (url.startsWith('/gl2p')) return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0}p{margin:0;height:50px}iframe{display:block;width:600px;height:200px;border:0}</style><p>p</p><script>window.downs = 0; addEventListener('mousedown', () => window.downs++, true)</script><iframe src="${S('alpha.test', '/gplain?a')}"></iframe>`)
    // GL3: A (alpha.test) inside an open shadow root
    if (url.startsWith('/gl3top'))
      return res.end(top('GL3', '<div id="host"></div>', `document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(frame(S('alpha.test', '/gplain?a')))}`))
  }
  if (url.startsWith('/frame')) return res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0;height:200px}</style><p>${url.slice(1)}</p>`)
  const name = url.replace(/[^a-z0-9]/gi, '')
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const server2 = http.createServer((req, res) => server.emit('request', req, res))
await new Promise((r) => server2.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    find: (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix),
    async until(fn, pred, label, ms = 15000) {
      const t0 = Date.now()
      let last
      while (Date.now() - t0 < ms) {
        last = await fn()
        if (pred(last)) return last
        await sleep(100)
      }
      throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
    },
    async open(url, title) {
      const id = await t.dispatch('tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading, 'page ' + title)
      return id
    },
    click: (windowId) =>
      ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 100, y: 40, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 40, button: 'left', clickCount: 1 }]), windowId),
    /** a page's own download (it has a page): what a link or Save Link As starts */
    pageDownload: (wcId, url) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).downloadURL(u), [wcId, url]),
    /** a download on the page's profile session itself, with no page: what chrome.downloads.download starts */
    sessionDownload: (wcId, url) => ev(({ webContents }, [id, u]) => void webContents.fromId(id).session.downloadURL(u), [wcId, url]),
    request: (r) => ev((_e, x) => (globalThis.__swyr.requestDownload ? (globalThis.__swyr.requestDownload(x), true) : 'no-hook'), r),
    panels: (hold) => ev((_e, x) => globalThis.__swyr.savePanels?.(x) ?? null, hold),
    answer: (a) => ev((_e, x) => globalThis.__swyr.answerSavePanel?.(x) ?? false, a),
    leaveLog: () => ev(() => globalThis.__swyr.leaveLog()),
    leaveAnswers: (a) => ev((_e, x) => globalThis.__swyr.leaveAnswers(x), a),
    asking: () => ev(() => globalThis.__swyr.leaveAsking?.() ?? null)
  }
  return h
}

/** a page that asks to stay once the person clicked in it */
async function hostile(t, h, win, url, title = 'Hostile') {
  const id = await h.open(url, title)
  await sleep(300)
  await h.click(win)
  await sleep(200)
  return id
}

// ===================================================================================== D1 and D2: downloads
await part('D1 an extension request is matched to its own download, never to a page download of the same address', async () => {
  const t = await launch({})
  const h = bind(t)
  const dir = tmpDir('swyr-misc5-dl-')
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir })
    await h.open(A('/d1'), 'd1')
    const wc = await h.find(A('/d1'))
    const U = A('/file/same')
    assert.notEqual(await h.request({ url: U, filename: 'chosen-by-extension.txt' }), 'no-hook', 'the test hook cannot make a request')
    // the page downloads that very address while the request waits: the page's download keeps the server's name
    let n = (await t.state()).downloads.length
    await h.pageDownload(wc, U)
    let s = await t.waitFor((s) => s.downloads.length > n && s.downloads[0].state === 'completed', 'the page download')
    assert.equal(s.downloads[0].filename, 'served-same.txt', 'the page download took the extension request: ' + JSON.stringify(s.downloads[0]))
    // the extension's own download (on the session, no page) still gets what it asked for
    n = s.downloads.length
    await h.sessionDownload(wc, U)
    s = await t.waitFor((s) => s.downloads.length > n && s.downloads[0].state === 'completed', 'the extension download')
    assert.equal(s.downloads[0].filename, 'chosen-by-extension.txt', 'the extension download lost its request: ' + JSON.stringify(s.downloads[0]))
    assert.ok(fs.existsSync(path.join(dir, 'chosen-by-extension.txt')), 'the extension file is not in the folder')
  } finally {
    await t.close()
  }
})

await part('D2 one save panel at a time per window, the rest wait or are refused, and folders come only with the answer', async () => {
  const t = await launch({})
  const h = bind(t)
  const dir = tmpDir('swyr-misc5-dl-')
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: true })
    await h.open(A('/d2'), 'd2')
    const wc = await h.find(A('/d2'))
    const p0 = await h.panels(true)
    const log0 = p0?.log.length ?? 0
    const n0 = (await t.state()).downloads.length
    // six downloads that each ask where to save, from one page at once
    for (let i = 0; i < 6; i++) await h.pageDownload(wc, A('/file/q' + i))
    // 1 on screen + 3 waiting, 2 refused
    const p1 = await h.until(() => h.panels(), (p) => p && p.log.length - log0 >= 6, 'six save panels asked for', 10000).catch(async () => ({ log: [], open: [], state: await t.state() }))
    assert.ok(p1.log.length, 'no save panel queue: ' + JSON.stringify(((await t.state()).downloads.slice(0, 6 + 0)).map((d) => d.filename)) + ' (the downloads went ahead, ' + ((await t.state()).downloads.length - n0) + ' of 6)')
    const asked = p1.log.slice(log0)
    assert.equal(p1.open.length, 1, 'save panels on screen at once: ' + JSON.stringify(p1.open))
    assert.equal(asked.filter((x) => x.refused).length, 2, 'refused: ' + JSON.stringify(asked))
    let s = await t.state()
    assert.equal(s.downloads.length - n0, 4, 'downloads listed: ' + (s.downloads.length - n0))
    // nothing in the folder under its own name before the answers; each answer shows the next panel
    for (let k = 0; k < 4; k++) {
      const p = await h.until(() => h.panels(), (p) => p.open.length === 1, 'the next panel')
      const want = p.open[0].suggested
      assert.equal(fs.existsSync(want), false, 'the file is there before its panel was answered: ' + want)
      if (k === 3) {
        // Cancel: no file, not even the hidden one
        assert.equal(await h.answer(null), true)
        s = await t.waitFor((s) => s.downloads.some((d) => d.state === 'cancelled'), 'the cancelled download')
        continue
      }
      assert.equal(await h.answer('save'), true)
      await h.until(() => fs.existsSync(want), (v) => v, 'the file saved where answered: ' + want)
    }
    assert.equal((await h.panels()).open.length, 0, 'a panel is still up')
    await h.until(() => fs.readdirSync(dir).filter((f) => f.startsWith('.')), (l) => l.length === 0, 'no hidden file left')
    assert.deepEqual(fs.readdirSync(dir).sort(), ['served-q0.txt', 'served-q1.txt', 'served-q2.txt'], 'the folder')
    // an extension's saveAs download into folders: none made before the answer
    await t.dispatch('settings.set', { askDownloadLocation: false })
    await h.request({ url: A('/file/deep'), filename: 'sub/deep/x.txt', saveAs: true })
    const n1 = (await t.state()).downloads.length
    await h.sessionDownload(wc, A('/file/deep'))
    await h.until(async () => ({ p: await h.panels(), s: (await t.state()).downloads.length }), (x) => x.p?.open.length === 1 || x.s > n1, 'the panel or the download')
    assert.equal(fs.existsSync(path.join(dir, 'sub')), false, 'the folder was made before the panel was answered')
    assert.equal(await h.answer('save'), true)
    await h.until(() => fs.existsSync(path.join(dir, 'sub/deep/x.txt')), (v) => v, 'the file in its folders')
  } finally {
    await h.panels(false).catch(() => undefined)
    await t.close()
  }
})

await part('D3 a finished download waiting for its save panel leaves no hidden file when swyr quits', async () => {
  const t = await launch({})
  const h = bind(t)
  const dir = tmpDir('swyr-misc5-dl-')
  let closed = false
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: true })
    await h.open(A('/d3'), 'd3')
    const wc = await h.find(A('/d3'))
    await h.panels(true)
    await h.pageDownload(wc, A('/file/held'))
    // the whole file is there under its hidden name while the panel waits
    await h.until(async () => ({ files: fs.readdirSync(dir), dl: (await t.state()).downloads.map((d) => [d.state, d.path]) }), (x) => x.files.filter((f) => f.startsWith('.swyr-saving-') && !f.endsWith('.crdownload')).length === 1, 'the finished hidden file')
    await t.close()
    closed = true
    assert.deepEqual(fs.readdirSync(dir), [], 'left in the downloads folder after the quit')
  } finally {
    if (!closed) await t.close()
  }
})

await part('D4 the same when swyr quits before the engine calls the download completed', async () => {
  const t = await launch({})
  const h = bind(t)
  const dir = tmpDir('swyr-misc5-dl-')
  let closed = false
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: true })
    await h.open(A('/d4'), 'd4')
    const wc = await h.find(A('/d4'))
    await h.panels(true)
    // the whole file is there before the engine reports the end: that report is held back for good
    await h.ev(({ webContents }, id) => {
      webContents.fromId(id).session.on('will-download', (_e, item) => {
        const state = item.getState.bind(item)
        const emit = item.emit.bind(item)
        globalThis.__misc5Real = state
        item.getState = () => (state() === 'completed' ? 'progressing' : state())
        item.emit = (name, ...rest) => (name === 'done' ? true : emit(name, ...rest))
      })
    }, wc)
    await h.pageDownload(wc, A('/file/early'))
    await h.until(() => h.ev(() => globalThis.__misc5Real?.()), (s) => s === 'completed', 'the end of the download')
    const files = fs.readdirSync(dir)
    assert.equal(files.length, 1)
    assert.match(files[0], /^\.swyr-saving-(?!.*\.crdownload$)/)
    assert.equal(fs.readFileSync(path.join(dir, files[0]), 'utf8'), 'file early\n')
    assert.equal((await t.state()).downloads[0].state, 'progressing')
    // the person's own files there, one with a name like the hidden ones: the quit leaves them
    const own = ['notes.txt', 'my.swyr-saving-notes.txt']
    for (const f of own) fs.writeFileSync(path.join(dir, f), 'own ' + f)
    await t.close()
    closed = true
    assert.deepEqual(fs.readdirSync(dir).sort(), [...own].sort(), 'in the downloads folder after the quit')
    for (const f of own) assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), 'own ' + f)
  } finally {
    if (!closed) await t.close()
  }
})

/**
 * a download whose file is whole while the engine's completed report is held back, then a quit; what is on disk after it.
 * chosen: the panel is answered with this path in the folder; replace: an extension's download is to replace this file;
 * late: the report comes right after the quit's clean-up (else not at all), and marking a file takes long
 */
async function quitBeforeReport({ url, name, chosen, replace, late, older }) {
  const t = await launch({})
  const h = bind(t)
  const dir = tmpDir('swyr-misc5-dl-')
  const all = () => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile())
  // in the order they come: each move of a hidden file, done or tried, and the completed report
  const log = path.join(tmpDir('swyr-misc5-log-'), 'steps')
  fs.writeFileSync(log, '')
  const own = { 'notes.txt': 'own', 'my.swyr-saving-notes.txt': 'own too', ...older }
  let closed = false
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: chosen !== undefined })
    await h.open(A('/' + name), name)
    const wc = await h.find(A('/' + name))
    await h.panels(true)
    fs.mkdirSync(path.join(dir, 'chosen'))
    for (const [f, text] of Object.entries(own)) fs.writeFileSync(path.join(dir, f), text)
    await h.ev(({ app, webContents }, [id, late, log]) => {
      const fs = process.getBuiltinModule('node:fs')
      const rename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (String(from).includes('/.swyr-saving-')) fs.appendFileSync(log, 'move\n')
        return rename(from, to)
      }
      if (late) process.env.SWYR_TEST_QUARANTINE = 'slow'
      webContents.fromId(id).session.on('will-download', (_e, item) => {
        const state = item.getState.bind(item)
        const emit = item.emit.bind(item)
        let held = true
        globalThis.__misc5Real = state
        item.getState = () => (held && state() === 'completed' ? 'progressing' : state())
        item.emit = (name, ...rest) => (held && name === 'done' ? true : emit(name, ...rest))
        if (late)
          app.on('will-quit', () =>
            setImmediate(() => {
              held = false
              fs.appendFileSync(log, 'report\n')
              item.emit('done', {}, 'completed')
            })
          )
      })
    }, [wc, late === true, log])
    if (replace) {
      await h.request({ url: A(url), filename: replace, conflict: 'overwrite' })
      await h.sessionDownload(wc, A(url))
    } else await h.pageDownload(wc, A(url))
    await h.until(() => h.ev(() => globalThis.__misc5Real?.()), (s) => s === 'completed', 'the end of the download')
    if (chosen) assert.equal(await h.answer(path.join(dir, chosen)), true)
    assert.equal((await t.state()).downloads[0].state, 'progressing')
    const before = all()
    assert.equal(before.filter((f) => f.startsWith('.swyr-saving-')).length, 1, 'before the quit: ' + before)
    for (const [f, text] of Object.entries(own)) assert.equal(fs.readFileSync(path.join(dir, f), 'utf8'), text)
    await t.close()
    closed = true
    const after = Object.fromEntries(all().sort().map((f) => [f.replace(/dl_\w+/, 'ID'), fs.readFileSync(path.join(dir, f), 'utf8')]))
    return { own, after, steps: fs.readFileSync(log, 'utf8').trim().split('\n'), marked: (f) => execFileSync('/usr/bin/xattr', [path.join(dir, f)], { encoding: 'utf8' }).includes('com.apple.quarantine') }
  } finally {
    if (!closed) await t.close()
  }
}

await part('D5 a quit before the engine calls an answered download completed: its whole file is where the person chose', async () => {
  const { own, after, marked } = await quitBeforeReport({ url: '/sized/five', name: 'd5', chosen: 'chosen/kept.txt' })
  assert.deepEqual(after, { ...own, 'chosen/kept.txt': 'file five\n' })
  assert.ok(marked('chosen/kept.txt'), 'not marked as downloaded')
})

await part('D6 the same without a known size, when the engine calls it completed after the clean-up of the quit', async () => {
  const { own, after, marked } = await quitBeforeReport({ url: '/file/six', name: 'd6', chosen: 'chosen/kept.txt', late: true })
  assert.deepEqual(after, { ...own, 'chosen/kept.txt': 'file six\n' })
  assert.ok(marked('chosen/kept.txt'), 'not marked as downloaded')
})

await part('D7 a quit before the engine calls a download that replaces a file completed: the whole new file replaced it', async () => {
  const { own, after, marked } = await quitBeforeReport({ url: '/sized/seven', name: 'd7', replace: 'mine.txt', older: { 'mine.txt': 'older' } })
  assert.deepEqual(after, { ...own, 'mine.txt': 'file seven\n' })
  assert.ok(marked('mine.txt'), 'not marked as downloaded')
})

await part('D8 a page that came in place of the file goes at such a quit, and the file at the chosen path stays', async () => {
  const { own, after } = await quitBeforeReport({ url: '/swap/eight', name: 'd8', chosen: 'chosen/kept.txt', older: { 'chosen/kept.txt': 'older' } })
  assert.deepEqual(after, own)
})

await part('D9 the same for a download that is to replace a file: the older file stays', async () => {
  const { own, after } = await quitBeforeReport({ url: '/swap/nine', name: 'd9', replace: 'mine.txt', older: { 'mine.txt': 'older' } })
  assert.deepEqual(after, own)
})

await part('D10 the completed report of an answered download comes after the clean-up of the quit put its file in its place: it is put there once', async () => {
  const { own, after, steps, marked } = await quitBeforeReport({ url: '/sized/ten', name: 'd10', chosen: 'chosen/kept.txt', late: true })
  assert.deepEqual(after, { ...own, 'chosen/kept.txt': 'file ten\n' })
  assert.ok(marked('chosen/kept.txt'), 'not marked as downloaded')
  assert.deepEqual(steps, ['move', 'report'])
})

// ===================================================================================== A1 and A2: Archive All
await part('A1 Archive All with four hung pages takes about one time limit, not one per page', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const win = s0.windows[0].id
    const ids = []
    for (const tag of ['a', 'b', 'c', 'd']) ids.push(await hostile(t, h, win, A('/hung?' + tag), 'Hung'))
    await h.open(A('/front'), 'front')
    // every hung page is busy now (its click started the loop): each one no longer answers a script within 500 ms
    const stuck = () =>
      h.ev(async ({ webContents }, prefix) => {
        const pages = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(prefix))
        const answers = await Promise.all(pages.map((w) => Promise.race([w.executeJavaScript('1').then(() => false, () => false), new Promise((r) => setTimeout(() => r(true), 500))])))
        return answers.filter(Boolean).length
      }, A('/hung'))
    await h.until(stuck, (n) => n === 4, 'all four pages hung')
    const t0 = Date.now()
    await t.dispatch('tab.archiveAllToday')
    const ms = Date.now() - t0
    const s = await t.state()
    console.log(`misc5: Archive All with 4 hung pages took ${ms} ms`)
    for (const id of ids) assert.ok(!s.items.some((i) => i.id === id), 'a hung tab was kept')
    assert.ok(ms < 5000, `Archive All with 4 hung pages took ${ms} ms (each page waited in turn)`)
  } finally {
    await t.close()
  }
})

await part('A2 a quit while an Archive All question is up, answered Stay at the quit, asks the archive question again', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const win = s0.windows[0].id
    const id = await hostile(t, h, win, A('/hostile?a2'))
    await h.open(A('/front2'), 'front2')
    const log0 = (await h.leaveLog()).length
    // the archive question stays up (no answer); the quit's question is answered Stay; the archive question again: Leave
    await h.leaveAnswers(['none', 'stay', 'leave'])
    await h.ev(() => void (globalThis.__misc5Archive = globalThis.__swyr.dispatch('tab.archiveAllToday')))
    await h.until(() => h.asking(), (u) => typeof u === 'string' && u.includes('/hostile'), 'the archive question on screen')
    await h.ev(({ app }) => void setTimeout(() => app.quit(), 0))
    await h.until(() => h.leaveLog(), (l) => l.slice(log0).some((x) => x.why.includes('quit') && x.why.startsWith('asked')), 'the quit question answered')
    const archived = await within(h.ev(() => globalThis.__misc5Archive), 10000, () => 'still asking')
    const log = (await h.leaveLog()).slice(log0).map((x) => `${x.why}: ${x.leave ? 'leave' : 'stay'}`)
    const s = await t.state()
    assert.ok(s && s.windows.length === 1, 'the app quit after Stay')
    assert.ok(log.indexOf('asked before archiving: leave') > log.indexOf('asked before the quit: stay'), 'the archive question was not asked again after the quit was called off: ' + JSON.stringify({ archived, log }))
    assert.ok(!s.items.some((i) => i.id === id), 'the tab answered Leave at the asked-again question was kept: ' + JSON.stringify(log))
  } finally {
    await t.close()
  }
})

// ===================================================================================== P1: a slow frame's click
await part('P1 a click in a frame from another site that is slow to take the focus still opens its pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const top = A('/slowtop')
    await t.dispatch('tab.new', { url: top })
    await t.waitFor((s) => s.items.some((i) => i.title === 'SlowTop'), 'the top page')
    // the frame has its button, in its own process
    const inTop = (fn, arg) =>
      t.app.evaluate(
        async ({ webContents }, [u, src, a]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === u)
          if (!wc) return null
          if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
          return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
        },
        [top, fn.toString(), arg]
      )
    const t0 = Date.now()
    for (;;) {
      const ready = await inTop(async (wc) => {
        const f = wc.mainFrame.frames[0]
        return Boolean(f && f.processId !== wc.mainFrame.processId && (await f.executeJavaScript("document.readyState === 'complete' && !!document.getElementById('open')").catch(() => false)))
      })
      if (ready) break
      if (Date.now() - t0 > 15000) throw new Error('the frame did not load in its own process')
      await sleep(200)
    }
    // a real click on the frame's button: its page holds the mouse-down 400 ms before the focus moves into it
    await inTop(async (wc) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 100, y: 90, button: 'left', clickCount: 1 })
      return true
    })
    await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/slowpop')), 'the pop-up from the slow frame (blocked: the click was read before the frame took the focus)', 8000)
  } finally {
    await t.close()
  }
})

// ===================================================================================== P2, P3: focus is not the click
/**
 * the top page with frames A and B: click at a point (real input, routed by the browser), let a script move the focus
 * into another frame, then that frame asks for a pop-up. Resolves 'opened' or 'blocked' once swyr decided.
 */
async function focusMovedAfterClick(t, { x, y, focus, from, name }) {
  const top = A('/twotop')
  const inTop = (fn, arg) =>
    t.app.evaluate(
      async ({ webContents }, [u, src, a]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === u)
        if (!wc) return null
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
        return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
      },
      [top, fn.toString(), arg]
    )
  const id = await t.dispatch('tab.new', { url: top })
  await t.waitFor((s) => s.items.some((i) => i.id === id && i.title === 'TwoTop'), 'the top page')
  const t0 = Date.now()
  for (;;) {
    const ready = await inTop(async (wc) => {
      const fs = wc.mainFrame.frames
      if (fs.length !== 2 || fs.some((f) => f.processId === wc.mainFrame.processId)) return false
      const r = await Promise.all(fs.map((f) => f.executeJavaScript("document.readyState === 'complete'").catch(() => false)))
      return r.every(Boolean)
    })
    if (ready) break
    if (Date.now() - t0 > 15000) throw new Error('the frames did not load in their own processes')
    await sleep(200)
  }
  await inTop(async (wc, [x, y]) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    return true
  }, [x, y])
  // past the time a click used to be read at (80 ms): the script then moves the focus, as a page may
  await sleep(300)
  const focused = await inTop(async (wc, [sel, n]) => {
    await wc.mainFrame.executeJavaScript(`document.getElementById(${JSON.stringify(sel)}).contentWindow.focus(); 1`)
    for (let i = 0; i < 40 && !(wc.focusedFrame && wc.focusedFrame === wc.mainFrame.frames[n]); i++) await new Promise((r) => setTimeout(r, 50))
    return wc.focusedFrame === wc.mainFrame.frames[n]
  }, [focus, focus === 'fa' ? 0 : 1])
  assert.equal(focused, true, 'the script did not move the focus into the frame')
  const url = A('/p/' + name)
  await inTop((wc, [n, u]) => wc.mainFrame.frames[n].executeJavaScript(`window.open(${JSON.stringify(u)}); 1`), [from, url])
  const s = await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/' + name)) || (s.windows[0].tabs[id]?.blockedPopups ?? []).some((b) => b.url === url), 'the pop-up decided', 10000)
  return s.items.some((i) => (i.url || '').includes('/p/' + name)) ? 'opened' : 'blocked'
}

await part('P2 a click in the top page never lets a frame from another site that a script focuses afterwards open a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // the click lands on the top page's heading; the top page then focuses frame A, and A asks for a pop-up
    assert.equal(await focusMovedAfterClick(t, { x: 300, y: 20, focus: 'fa', from: 0, name: 'p2pop' }), 'blocked', 'frame A opened a pop-up with a click made in the top page')
  } finally {
    await t.close()
  }
})

await part('P3 a click in frame A never lets frame B, which a script focuses afterwards, open a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // the click lands in frame A (y 40 to 240); the top page then focuses frame B, and B asks for a pop-up
    assert.equal(await focusMovedAfterClick(t, { x: 300, y: 140, focus: 'fb', from: 1, name: 'p3pop' }), 'blocked', 'frame B opened a pop-up with a click made in frame A')
  } finally {
    await t.close()
  }
})

// ===================================================================================== GA, GL: which frame a click is for
/**
 * open a top page holding frames of other sites, wait until each frame whose URL holds a part of `want` has loaded
 * (the cross-site ones in a process other than the top page's). Gives: click(x, y) (real input, routed by the
 * browser into whatever frame is under the point), js(part, code) (run in that frame's own page), open(part, name,
 * features) (that frame asks for /p/<name>; resolves 'opened' or 'blocked' once swyr decided) and popups(prefix) (the
 * tabs opened so far whose URL holds /p/<prefix>).
 */
async function gesturePage(t, path, title, want, { priv = false } = {}) {
  const top = A(path)
  const inTop = (fn, arg) =>
    t.app.evaluate(
      async ({ webContents }, [u, src, a]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === u)
        if (!wc) return null
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
        return new Function('wc', 'a', `return (${src})(wc, a)`)(wc, a)
      },
      [top, fn.toString(), arg]
    )
  // priv: in a new private window (id is then that window's)
  const id = await t.dispatch(priv ? 'window.newIncognito' : 'tab.new', { url: top })
  if (!priv) await t.waitFor((s) => s.items.some((i) => i.id === id && i.title === title), 'the top page')
  const t0 = Date.now()
  for (;;) {
    const ready = await inTop(async (wc, want) => {
      if (wc.isLoading()) return false
      const fs = want.map((w) => wc.mainFrame.framesInSubtree.find((f) => f.url.includes(w)))
      if (fs.some((f) => !f || (f.processId === wc.mainFrame.processId && !f.url.includes('/gimg') && !f.url.includes('?n')))) return false
      const r = await Promise.all(fs.map((f) => (f.url.includes('?n') ? true : f.executeJavaScript("document.readyState === 'complete'").catch(() => false))))
      return r.every(Boolean)
    }, want)
    if (ready) break
    if (Date.now() - t0 > 15000) throw new Error('the frames did not load in their own processes')
    await sleep(200)
  }
  await sleep(300)
  const page = {
    id,
    inTop,
    click: (x, y) =>
      inTop(async (wc, [x, y]) => {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
        return true
      }, [x, y]),
    js: (part, code) => inTop((wc, [w, c]) => (w ? wc.mainFrame.framesInSubtree.find((f) => f.url.includes(w)) : wc.mainFrame).executeJavaScript(c), [part, code]),
    popups: async (prefix) => (await t.state()).items.filter((i) => (i.url || '').includes('/p/' + prefix)).length,
    async open(part, name, features = '') {
      const url = A('/p/' + name)
      await page.js(part, `window.open(${JSON.stringify(url)}, '_blank', ${JSON.stringify(features)}); 1`)
      const s = await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/' + name)) || (s.windows[0].tabs[id]?.blockedPopups ?? []).some((b) => b.url === url), 'the pop-up decided', 10000)
      return s.items.some((i) => (i.url || '').includes('/p/' + name)) ? 'opened' : 'blocked'
    }
  }
  return page
}

await part('GA1 a frame the top page moves under its own click gets no pop-up; the top page gets its one', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga1top', 'GA1', ['/gplain?b'])
    assert.equal(await g.js(null, 'document.elementFromPoint(300, 150)?.tagName'), 'BODY', 'the point is not on the top page before the click')
    await g.click(300, 150)
    await sleep(500)
    assert.equal(await g.js(null, 'document.elementFromPoint(300, 150)?.tagName'), 'IFRAME', 'the top page did not move the frame under the point')
    assert.equal(await g.open('/gplain?b', 'ga1b'), 'blocked', 'the frame moved under the click opened a pop-up with the top page click')
    assert.equal(await g.open('/gplain?b', 'ga1bnoref', 'noreferrer'), 'blocked', 'the frame moved under the click opened a pop-up hiding its referrer')
    assert.equal(await g.open(null, 'ga1top'), 'opened', 'the top page did not get the pop-up its own click allows')
  } finally {
    await t.close()
  }
})

await part('GA2 a frame shown over the clicked frame right after the click gets no pop-up; the clicked frame does', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga2top', 'GA2', ['/ga2c', '/gplain?a', '/gliar'])
    // A is at y 90 to 290 of the top page (C starts at 40, its heading is 50 high)
    await g.click(300, 190)
    await g.js('/ga2c', 'show(); 1')
    await sleep(500)
    assert.equal(await g.js('/ga2c', "JSON.stringify([document.elementFromPoint(300, 100)?.id, getComputedStyle(document.getElementById('fb')).visibility])"), '["fb","visible"]', 'B is not over A after the click')
    assert.equal(await g.open('/gliar', 'ga2b'), 'blocked', 'B, shown over A after the click, opened a pop-up with the click made in A')
    assert.equal(await g.open('/gplain?a', 'ga2a'), 'opened', 'A did not get the pop-up its click allows')
  } finally {
    await t.close()
  }
})

for (const slow of [false, true]) {
  await part(`GA3${slow ? 's' : ''} a frame that says it was clicked and asks on every frame for 3 s gets no pop-up; the clicked frame gets its one${slow ? ' (its mouse-down 150 ms slow)' : ''}`, async () => {
    const t = await launch({})
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const g = await gesturePage(t, slow ? '/ga3top?slow' : '/ga3top', 'GA3', ['/gplain?button', '/gliar'])
      assert.equal(await g.js('/gliar', 'navigator.userActivation.isActive && Navigator.prototype.__lookupGetter__("userActivation").call(navigator).isActive'), true, 'B does not say it was clicked')
      await g.js('/gliar', 'loop(3000); 1')
      await sleep(200)
      // the button in A (y 40 to 240)
      await g.click(300, 140)
      for (let i = 0; i < 16; i++) {
        await sleep(200)
        assert.equal(await g.popups('ga3b'), 0, 'B opened a pop-up while A was clicked')
      }
      const tries = await g.js('/gliar', 'window.tries')
      assert.ok(tries >= 20, 'B asked only ' + tries + ' times')
      assert.equal(await g.popups('ga3a'), 1, 'A did not get exactly the one pop-up its click allows')
      assert.equal(await g.popups('ga3b'), 0, 'B opened a pop-up')
      assert.deepEqual(fetched.filter((u) => u.startsWith('/p/ga3b')), [], 'a blocked pop-up of B was fetched')
      console.log(`misc5: GA3 B asked ${tries} times`)
    } finally {
      await t.close()
    }
  })
}

await part('GA4 a click in a frame that runs no script never lets a frame that says it was clicked open a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga4top', 'GA4', ['/gplain?n', '/gimg', '/gliar'])
    // the sandboxed frame without scripts (y 40 to 240)
    await g.click(300, 140)
    await sleep(300)
    assert.equal(await g.open('/gliar', 'ga4b1'), 'blocked', 'B opened a pop-up with a click made in the sandboxed frame')
    await sleep(2000)
    assert.equal(await g.open('/gliar', 'ga4b1late'), 'blocked', 'B opened a pop-up with a click made in the sandboxed frame, 2 s on')
    // the image (y 240 to 440)
    await g.click(300, 340)
    await sleep(300)
    assert.equal(await g.open('/gliar', 'ga4b2'), 'blocked', 'B opened a pop-up with a click made in the image')
  } finally {
    await t.close()
  }
})

await part('GA5 later clicks in the top page and in A never give B more than its own click allowed', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // B (y 240 to 440) clicked and opening its one pop-up; later clicks elsewhere give it nothing more
    let g = await gesturePage(t, '/ga5top', 'GA5', ['/gplain?a', '/gplain?b'])
    await g.click(300, 340)
    await sleep(300)
    assert.equal(await g.open('/gplain?b', 'ga5b1'), 'opened', 'B did not get the pop-up its own click allows')
    await sleep(2700)
    await g.click(300, 20)
    await g.click(300, 140)
    await sleep(300)
    assert.equal(await g.open('/gplain?b', 'ga5b2'), 'blocked', 'B opened a second pop-up with clicks in the top page and in A')
    // B clicked and not using it; clicks in the top page and A 3 s on; B asks 5.6 s after its own click
    g = await gesturePage(t, '/ga5top?2', 'GA5', ['/gplain?a', '/gplain?b'])
    const t0 = Date.now()
    await g.click(300, 340)
    await sleep(3000)
    await g.click(300, 20)
    await g.click(300, 140)
    await sleep(Math.max(0, 5600 - (Date.now() - t0)))
    assert.equal(await g.open('/gplain?b', 'ga5b3'), 'blocked', 'B opened a pop-up after its own click ran out, with clicks made elsewhere')
    assert.equal(await g.open('/gplain?a', 'ga5a'), 'opened', 'A did not get the pop-up its own click allows')
  } finally {
    await t.close()
  }
})

await part('GL1 a plain click in a frame from another site lets that frame open one pop-up, and only one', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga5top', 'GA5', ['/gplain?a', '/gplain?b'])
    await g.click(300, 140)
    await sleep(300)
    assert.equal(await g.open('/gplain?a', 'gl1a'), 'opened', 'A did not get the pop-up its click allows')
    assert.equal(await g.open('/gplain?a', 'gl1a2'), 'blocked', 'A opened a second pop-up with one click')
    assert.equal(await g.open('/gplain?b', 'gl1b'), 'blocked', 'B opened a pop-up with a click in A')
  } finally {
    await t.close()
  }
})

await part('GL2 a click in a frame inside another frame: the inner frame and its holder may open one, a click in the holder lets the inner frame open none', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // A is at y 90 to 290 of the top page (P starts at 40, its heading is 50 high)
    let g = await gesturePage(t, '/gl2top', 'GL2', ['/gl2p', '/gplain?a'])
    await g.click(300, 190)
    await sleep(300)
    assert.equal(await g.open('/gplain?a', 'gl2a'), 'opened', 'the inner frame was not credited with its click')
    g = await gesturePage(t, '/gl2top?2', 'GL2', ['/gl2p', '/gplain?a'])
    await g.click(300, 190)
    await sleep(300)
    assert.equal(await g.open('/gl2p', 'gl2p'), 'opened', 'the frame holding the clicked one did not get the pop-up the engine allows it')
    // a fresh page whose frames swyr's own scripts (the ad blocker's) have run in: no frame starts out activated
    g = await gesturePage(t, '/gl2top?3', 'GL2', ['/gl2p', '/gplain?a'])
    for (const f of ['/gl2p', '/gplain?a']) assert.equal(await g.js(f, "document.querySelectorAll('style[data-swyr-cosmetic]').length"), 1, `the ad blocker's script did not run in ${f} (the test sees nothing)`)
    assert.equal(await g.js('/gplain?a', 'navigator.userActivation.isActive'), false, 'the inner frame was activated before any click')
    await g.click(300, 60)
    await sleep(300)
    assert.equal(await g.js('/gplain?a', 'window.downs'), 0, 'the click meant for P went to A')
    assert.equal(await g.js('/gl2p', 'window.downs'), 1, 'P did not get the click')
    assert.equal(await g.open('/gplain?a', 'gl2a3'), 'blocked', 'the inner frame opened a pop-up with a click in the frame holding it')
  } finally {
    await t.close()
  }
})

await part('GL3 a click in a frame inside an open shadow root lets that frame open a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/gl3top', 'GL3', ['/gplain?a'])
    await g.click(300, 140)
    await sleep(300)
    assert.equal(await g.open('/gplain?a', 'gl3'), 'opened', 'the frame in the open shadow root was not credited with its click')
  } finally {
    await t.close()
  }
})

// ============================================================== R parts: every window the engine makes is judged
/**
 * start recording, in main, every web contents made from now on (when it was made, its type, whether its session
 * keeps anything on disk, and when it was destroyed); made() gives them, alive() the ones not yet destroyed, and
 * windows() the BrowserWindows that exist (swyr's own included)
 */
async function recordContents(t) {
  await t.app.evaluate(({ app }) => {
    const r = (globalThis.__misc5Made = [])
    if (globalThis.__misc5Recording) return
    globalThis.__misc5Recording = true
    app.on('web-contents-created', (_e, wc) => {
      const e = { id: wc.id, at: Date.now(), type: wc.getType(), persistent: wc.session.isPersistent(), gone: null, url: '' }
      globalThis.__misc5Made.push(e)
      wc.once('destroyed', () => (e.gone = Date.now()))
      wc.on('did-start-navigation', (d) => d.isMainFrame && (e.url = d.url))
    })
    return r.length
  })
  return {
    made: () => t.app.evaluate(() => globalThis.__misc5Made),
    // (the blank page swyr keeps ready for its own next new tab is no window of a page's)
    alive: () => t.app.evaluate(({ webContents }) => globalThis.__misc5Made.filter((e) => e.gone === null && e.id !== globalThis.__swyr.processInventory().contents.find((c) => c.owner === 'spare page')?.id && webContents.fromId(e.id) && !webContents.fromId(e.id).isDestroyed()).map((e) => ({ ...e, url: webContents.fromId(e.id).getURL() || e.url }))),
    windows: () => t.app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length)
  }
}

/** the windows swyr itself made (its state's windows) */
const ownWindows = async (t) => (await t.state()).windows.length

/** launch with the engine's window step delivered ms late (the test-only hook in security/PopupEngine) */
async function launchDelayed(ms) {
  if (ms) process.env.SWYR_TEST_POPUP_DELAY_MS = String(ms)
  try {
    return await launch({})
  } finally {
    delete process.env.SWYR_TEST_POPUP_DELAY_MS
  }
}

await part('R1 a window delivered late for a frame nobody clicked is destroyed, never loads, and is listed as blocked', async () => {
  const t = await launchDelayed(200)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga5top?r1', 'GA5', ['/gplain?a', '/gplain?b'])
    const rec = await recordContents(t)
    // a click in the top page (a live action in the tab), then B, never clicked, asks
    await g.click(300, 20)
    await sleep(300)
    assert.equal(await g.open('/gplain?b', 'r1b'), 'blocked', 'B opened a pop-up delivered late')
    await sleep(1500)
    assert.deepEqual(await rec.alive(), [], 'a window made for B still exists')
    assert.ok((await rec.made()).length >= 1, 'the engine made no window for B: nothing late was judged')
    assert.deepEqual(fetched.filter((u) => u.startsWith('/p/r1b')), [], 'B’s window loaded its address')
    assert.equal(await g.popups('r1b'), 0, 'B got a tab')
  } finally {
    await t.close()
  }
})

for (const delay of [0, 200]) {
  await part(`R2${delay ? 'd' : ''} frame B asking on every frame for 3 s while the person clicks A: A gets one tab, B nothing, and no window appears${delay ? ' (windows delivered 200 ms late)' : ''}`, async () => {
    const t = await launchDelayed(delay)
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const g = await gesturePage(t, `/r2top?${delay}`, 'R2', ['/gplain?button', '/gliar'])
      const rec = await recordContents(t)
      const own = await ownWindows(t)
      await g.js('/gliar', 'loop(3000); 1')
      await sleep(200)
      // the button in A (y 40 to 240)
      await g.click(300, 140)
      let most = 0
      for (let i = 0; i < 40; i++) {
        await sleep(100)
        most = Math.max(most, await rec.windows())
      }
      await sleep(1500)
      const tries = await g.js('/gliar', 'window.tries')
      assert.ok(tries >= 20, 'B asked only ' + tries + ' times')
      assert.equal(most, own, `a window other than swyr's own existed (${most} against ${own})`)
      assert.equal(await g.popups('r2a'), 1, 'A did not get exactly one tab')
      assert.equal(await g.popups('r2b'), 0, 'B got a tab')
      assert.deepEqual(fetched.filter((u) => u.startsWith('/p/r2b')), [], 'an address of B was fetched')
      const left = (await rec.alive()).filter((e) => !e.url.includes('/p/r2a'))
      assert.deepEqual(left, [], 'a window made for B still exists')
      console.log(`misc5: R2 B asked ${tries} times, ${(await rec.made()).length} windows made`)
    } finally {
      await t.close()
    }
  })
}

/**
 * swyr started as a person starts it: no browser debugging client (no Playwright), driven through the main process's
 * own inspector only (ev(code): an expression run in main, awaited, its value returned)
 */
async function launchPlain() {
  const dir = tmpDir('swyr-test-')
  const proc = spawn(testElectron(), ['--inspect=0', ...guardArgs, path.join(import.meta.dirname, '..', 'out/main/index.js')], {
    env: { ...process.env, SWYR_TEST: '1', SWYR_USER_DATA: dir, SWYR_SKIP_ONBOARDING: '1' },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  const wsUrl = await new Promise((resolve, reject) => {
    let err = ''
    const timer = setTimeout(() => reject(new Error('no inspector: ' + err)), 30000)
    proc.stderr.on('data', (d) => {
      err += d
      const m = /ws:\/\/\S+/.exec(err)
      if (m) {
        clearTimeout(timer)
        resolve(m[0])
      }
    })
  })
  const ws = new WebSocket(wsUrl)
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)))
  let n = 0
  const waiting = new Map()
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data)
    if (waiting.has(d.id)) waiting.get(d.id)(d)
  }
  const ev = (code) =>
    new Promise((resolve, reject) => {
      const id = ++n
      const timer = setTimeout(() => reject(new Error('main did not answer: ' + code.slice(0, 80))), 20000)
      waiting.set(id, (d) => {
        clearTimeout(timer)
        waiting.delete(id)
        if (d.result?.exceptionDetails) reject(new Error(JSON.stringify(d.result.exceptionDetails).slice(0, 400)))
        else resolve(d.result?.result?.value)
      })
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `(async () => { const electron = process.mainModule.require('electron'); return (${code}) })()`, awaitPromise: true, returnByValue: true } }))
    })
  for (let i = 0; i < 100; i++) {
    if (await ev('Boolean(globalThis.__swyr?.getState()?.windows?.length)').catch(() => false)) break
    await sleep(200)
  }
  return {
    ev,
    close: async () => {
      ws.close()
      const exited = new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)))
      proc.kill('SIGTERM')
      await within(exited, 8000, () => undefined)
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    }
  }
}

await part('R3 with no debugging client, a refused about:blank window is destroyed at once and a frame asking without a pause holds only a few', async () => {
  const p = await launchPlain()
  try {
    assert.equal(await p.ev("electron.app.commandLine.hasSwitch('remote-debugging-port') || electron.app.commandLine.hasSwitch('remote-debugging-pipe')"), false, 'a debugging switch is set')
    const top = A('/r3top')
    await p.ev(`globalThis.__swyr.dispatch('tab.new', { url: ${JSON.stringify(top)} })`)
    const page = `electron.webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === ${JSON.stringify(top)})`
    const frameB = `${page}.mainFrame.framesInSubtree.find((f) => f.url.includes('/gliar'))`
    for (let i = 0; ; i++) {
      if (await p.ev(`(async () => { const f = ${frameB}; return Boolean(f) && (await f.executeJavaScript('document.readyState')) === 'complete' })()`).catch(() => false)) break
      if (i > 75) throw new Error('the page did not load')
      await sleep(200)
    }
    await sleep(300)
    // record every web contents made and destroyed, and how many are alive every 20 ms
    await p.ev(`(() => {
      const r = (globalThis.__r3 = { made: [], most: 0 })
      electron.app.on('web-contents-created', (_e, wc) => { const e = { id: wc.id, at: Date.now(), gone: null }; r.made.push(e); wc.once('destroyed', () => (e.gone = Date.now())) })
      r.timer = setInterval(() => { r.most = Math.max(r.most, r.made.filter((e) => e.gone === null).length) }, 20)
      return true
    })()`)
    // a click in the top page (a live action), then B loops for 5 s
    await p.ev(`(async () => { const wc = ${page}; wc.debugger.attach('1.3'); for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 300, y: 20, button: 'left', clickCount: 1 }); wc.debugger.detach(); return true })()`)
    // (without a pause: a page swyr was started with alone may be throttled as hidden)
    await p.ev(`${frameB}.executeJavaScript('burst(4500); 1')`)
    await sleep(300)
    const r = await p.ev(`(() => { clearInterval(globalThis.__r3.timer); const spare = globalThis.__swyr.processInventory().contents.find((c) => c.owner === 'spare page')?.id; return { made: globalThis.__r3.made.filter((e) => e.id !== spare), most: globalThis.__r3.most } })()`)
    const b = await p.ev(`${frameB}.executeJavaScript('JSON.stringify({ tries: window.tries, got: window.got.length, open: window.got.filter((w) => !w.closed).length })')`).then(JSON.parse)
    console.log(`misc5: R3 B asked ${b.tries} times, ${r.made.length} windows made, at most ${r.most} alive at once`)
    assert.ok(b.tries >= 100, 'B asked only ' + b.tries + ' times')
    assert.ok(r.made.length >= 1, 'no window was made: nothing was refused after the engine made it')
    const slow = r.made.filter((e) => e.gone === null || e.gone - e.at > 100)
    assert.deepEqual(slow, [], 'a refused window lived over 100 ms')
    assert.ok(r.most <= 3, 'too many refused windows alive at once: ' + r.most)
    assert.equal(b.open, 0, 'B still holds an open window')
  } finally {
    await p.close()
  }
})

await part('R4 refused windows of every kind load nothing and leave nothing', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga5top?r4', 'GA5', ['/gplain?a', '/gplain?b'])
    const rec = await recordContents(t)
    const P = (n) => A('/p/' + n)
    const kinds = {
      noopener: `window.open(${JSON.stringify(P('r4noopener'))}, '_blank', 'noopener')`,
      noreferrer: `const a = document.createElement('a'); a.href = ${JSON.stringify(P('r4noreferrer'))}; a.target = '_blank'; a.rel = 'noreferrer'; document.body.append(a); a.click()`,
      post: `const f = document.createElement('form'); f.method = 'POST'; f.action = ${JSON.stringify(P('r4post'))}; f.target = '_blank'; const i = document.createElement('input'); i.name = 'x'; i.value = '1'; f.append(i); document.body.append(f); f.submit()`,
      later: `const w = window.open(''); setTimeout(() => { try { w.location = ${JSON.stringify(P('r4later'))} } catch {} }, 50); try { w.location = ${JSON.stringify(P('r4later0'))} } catch {}`,
      blob: `window.open(URL.createObjectURL(new Blob(['<img src=${P('r4blob')}>'], { type: 'text/html' })))`,
      data: `window.open('data:text/html,<img src=${P('r4data')}>')`
    }
    for (const [kind, code] of Object.entries(kinds)) {
      await g.click(300, 20)
      await sleep(300)
      const before = (await rec.made()).length
      await g.js('/gplain?b', code + '; 1')
      await sleep(1600)
      assert.deepEqual(
        fetched.filter((u) => u.startsWith('/p/r4' + kind)),
        [],
        `${kind}: the server was asked for the address`
      )
      assert.deepEqual(await rec.alive(), [], `${kind}: a window made for B still exists`)
      assert.equal((await t.state()).items.filter((i) => (i.url || '').includes('/p/r4') || /^(blob|data):/.test(i.url || '')).length, 0, `${kind}: B got a tab`)
      console.log(`misc5: R4 ${kind}: ${(await rec.made()).length - before} window(s) made`)
    }
    assert.deepEqual(posts, [], 'the server received a POST')
  } finally {
    await t.close()
  }
})

await part('R5 a frame refused too often makes no more windows until the next press, and the next press still opens a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/r2top?r5', 'R2', ['/gplain?button', '/gliar'])
    const rec = await recordContents(t)
    // a click in the top page, then B asks for 2 s, all within the click's 5 s
    await g.click(300, 20)
    await sleep(200)
    await g.js('/gliar', 'loop(2000); 1')
    await sleep(2100)
    const tries = await g.js('/gliar', 'window.tries')
    const made = (await rec.made()).length
    console.log(`misc5: R5 B asked ${tries} times, ${made} windows made`)
    assert.ok(tries >= 60, 'B asked only ' + tries + ' times')
    assert.ok(made >= 15 && made <= 22, 'windows made while B asked past the limit: ' + made)
    const blocked = (await t.state()).windows[0].tabs[g.id]?.blockedPopups ?? []
    assert.ok(blocked.some((b) => b.url.includes('/p/r2b-')), 'B’s requests are not on the blocked list')
    // still limited, as no press came since: more asks make nothing
    const still = (await rec.made()).length
    await g.js('/gliar', 'loop(300); 1')
    await sleep(600)
    assert.equal((await rec.made()).length, still, 'B made windows again with no press since the limit')
    // a press lifts the limit: A's button opens its pop-up, and B, clicked itself, gets one too
    const before = (await rec.made()).length
    await g.click(300, 140)
    await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/r2a')), 'A’s pop-up after the limit', 10000)
    assert.ok((await rec.made()).length > before, 'A’s pop-up made no window')
    await sleep(300)
    await g.click(300, 340)
    await sleep(300)
    assert.equal(await g.open('/gliar', 'r5b'), 'opened', 'B, clicked itself after the limit, did not get its pop-up')
  } finally {
    await t.close()
  }
})

await part('R6 a media command after a click in the top page gives no frame of another site a pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga5top?r6', 'GA5', ['/gplain?a', '/gplain?b'])
    await g.click(300, 20)
    await sleep(300)
    await t.dispatch('media.toggle', { itemId: g.id })
    await sleep(200)
    assert.equal(await g.js('/gplain?b', 'navigator.userActivation.isActive'), false, 'the media command activated B')
    assert.equal(await g.open('/gplain?b', 'r6b'), 'blocked', 'B opened a pop-up after a media command')
    assert.deepEqual(fetched.filter((u) => u.startsWith('/p/r6b')), [], 'B’s pop-up was fetched')
  } finally {
    await t.close()
  }
})

await part('R7 a refused window in a private window uses its memory-only session and writes nothing to the profile', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/ga5top?r7', 'GA5', ['/gplain?a', '/gplain?b'], { priv: true })
    const rec = await recordContents(t)
    const files = () => {
      const out = []
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name)
          if (e.isDirectory()) walk(f)
          else out.push(path.relative(t.userData, f))
        }
      }
      walk(t.userData)
      return out
    }
    await sleep(1500)
    const before = new Set(files())
    await g.click(300, 20)
    await sleep(300)
    for (let i = 0; i < 3; i++) await g.js('/gplain?b', `window.open(${JSON.stringify(A('/p/r7b' + i))}); 1`)
    await sleep(1600)
    const made = await rec.made()
    assert.ok(made.length >= 1, 'no window was made for B')
    assert.deepEqual(made.filter((e) => e.persistent), [], 'a window made for B used a session that keeps data on disk')
    assert.deepEqual(await rec.alive(), [], 'a window made for B still exists')
    assert.deepEqual(fetched.filter((u) => u.startsWith('/p/r7b')), [], 'B’s window loaded its address')
    const added = files().filter((f) => !before.has(f))
    assert.deepEqual(added, [], 'new files in the profile')
  } finally {
    await t.close()
  }
})

await part('R8 picture-in-picture run by swyr in a frame that lies about its video gives that frame no pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/r8top', 'R8', ['/r8liar', '/gplain?button'])
    // a click in the top page (the page's action), then swyr's own picture-in-picture command
    await g.click(300, 20)
    await sleep(300)
    const t0 = Date.now()
    await t.dispatch('media.pip', { itemId: g.id })
    assert.equal(await g.js('/r8liar', 'navigator.userActivation.isActive'), true, 'swyr did not run picture-in-picture in the lying frame (the test sees nothing)')
    await g.js('/r8liar', 'loop(3000); 1')
    for (let i = 0; i < 16; i++) {
      await sleep(200)
      assert.equal(await g.popups('r8b'), 0, 'the lying frame opened a pop-up after picture-in-picture')
    }
    const tries = await g.js('/r8liar', 'window.tries')
    assert.ok(tries >= 20, 'the frame asked only ' + tries + ' times')
    const blocked = (await t.state()).windows[0].tabs[g.id]?.blockedPopups ?? []
    assert.ok(blocked.some((b) => b.url.includes('/p/r8b-')), 'the requests are not on the blocked list')
    assert.deepEqual(fetched.filter((u) => u.startsWith('/p/r8b')), [], 'an address of the lying frame was fetched')
    // a real click in A (y 240 to 440), once the 5 s after the command are over, opens A's pop-up
    await sleep(Math.max(0, 5500 - (Date.now() - t0)))
    await g.click(300, 340)
    await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/r8a')), 'A’s pop-up after the command', 10000)
    console.log(`misc5: R8 the frame asked ${tries} times`)
  } finally {
    await t.close()
  }
})

for (const how of ['held', 'quick', 'enter']) {
  await part(`R9${how[0]} a frame asking for windows without a pause never stops the person's own ${how === 'held' ? 'held click' : how === 'quick' ? 'quick click' : 'Enter'} on a no-referrer link`, async () => {
    const t = await launch({})
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const g = await gesturePage(t, `/r9top?${how}`, 'R9', ['/r9spam'])
      const name = 'r9link' + how
      await g.js(null, `document.getElementById('l').href = '/p/${name}'; 1`)
      await g.js('/r9spam', 'spam(6000); 1')
      await sleep(1000)
      const input = (events) =>
        g.inTop(async (wc, events) => {
          for (const [kind, e, pause] of events) {
            await wc.debugger.sendCommand(kind, e)
            if (pause) await new Promise((r) => setTimeout(r, pause))
          }
          return true
        }, events)
      const mouse = (type) => ['Input.dispatchMouseEvent', { type, x: 300, y: 140, button: 'left', clickCount: 1 }]
      if (how === 'held') await input([mouse('mouseMoved'), [...mouse('mousePressed'), 600], mouse('mouseReleased')])
      else if (how === 'quick') await input([mouse('mouseMoved'), mouse('mousePressed'), mouse('mouseReleased')])
      else {
        await g.js(null, "document.getElementById('l').focus(); 1")
        const key = (type, extra = {}) => ['Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...extra }]
        await input([key('rawKeyDown'), key('char', { text: '\r' }), key('keyUp')])
      }
      await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/' + name)), 'the link’s tab', 8000)
      const tries = await g.js('/r9spam', 'window.tries')
      assert.ok(tries >= 200, 'the frame asked only ' + tries + ' times')
      assert.equal((await t.state()).items.filter((i) => (i.url || '').includes('/p/r9s-')).length, 0, 'the asking frame got a tab')
      console.log(`misc5: R9 ${how}: the frame asked ${tries} times`)
    } finally {
      await t.close()
    }
  })
}

await part('R10 a frame asking without a pause while the person types gets few windows made, and swyr keeps answering', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/r10top', 'R10', ['/r9spam'])
    await g.js(null, "document.getElementById('t').focus(); 1")
    await g.js('/r9spam', 'spam(8000); 1')
    await sleep(300)
    const delivered = () => t.app.evaluate(() => globalThis.__swyrPopupsDelivered())
    const before = await delivered()
    // main answers a ping every 250 ms while the person types
    let typing = true
    let worst = 0
    const pings = (async () => {
      while (typing) {
        const t0 = Date.now()
        await t.app.evaluate(() => 1)
        worst = Math.max(worst, Date.now() - t0)
        await sleep(250)
      }
    })()
    // letters every 100 ms for 5 s, then a letter held down for 2 s (the key repeating every 33 ms)
    await g.inTop(async (wc) => {
      const key = (type, extra = {}) => wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, ...extra })
      const pause = (ms) => new Promise((r) => setTimeout(r, ms))
      for (let i = 0; i < 50; i++) {
        await key('keyDown', { text: 'a' })
        await key('keyUp')
        await pause(100)
      }
      const end = Date.now() + 2000
      await key('keyDown', { text: 'a' })
      while (Date.now() < end) {
        await pause(33)
        await key('keyDown', { text: 'a', autoRepeat: true })
      }
      await key('keyUp')
      return true
    })
    typing = false
    await pings
    const made = (await delivered()) - before
    const typed = await g.js(null, "document.getElementById('t').value.length")
    const tries = await g.js('/r9spam', 'window.tries')
    console.log(`misc5: R10 typed ${typed} characters, the frame asked ${tries} times, ${made} windows made, main answered within ${worst} ms`)
    assert.ok(typed >= 60, 'the typing did not reach the page: ' + typed)
    assert.ok(tries >= 1000, 'the frame asked only ' + tries + ' times')
    // the bound in PopupEngine: REFUSE_LIMIT in 10 s while typing text (the letters neither lift the limit nor pass)
    assert.ok(made <= 24, 'windows made while the person typed: ' + made)
    assert.ok(worst < 500, 'main took ' + worst + ' ms to answer')
  } finally {
    await t.close()
  }
})

await part('R11 after swyr runs picture-in-picture in a lying frame, a real click elsewhere within 5 s gives that frame no pop-up', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const g = await gesturePage(t, '/r8top?r11', 'R8', ['/r8liar', '/gplain?button'])
    await g.click(300, 20)
    await sleep(300)
    const t0 = Date.now()
    await t.dispatch('media.pip', { itemId: g.id })
    assert.equal(await g.js('/r8liar', 'navigator.userActivation.isActive'), true, 'swyr did not run picture-in-picture in the lying frame (the test sees nothing)')
    // 1 s on, a real click in the top page (its heading), then the lying frame asks for 3 s
    await sleep(1000)
    await g.click(300, 20)
    await g.js('/r8liar', 'loop(3000); 1')
    for (let i = 0; i < 16; i++) {
      await sleep(200)
      assert.equal(await g.popups('r8b'), 0, 'the lying frame opened a pop-up on the click after picture-in-picture')
    }
    const tries = await g.js('/r8liar', 'window.tries')
    assert.ok(tries >= 20, 'the frame asked only ' + tries + ' times')
    // 6 s after the command, a real click in A (y 240 to 440) opens A's pop-up as usual
    await sleep(Math.max(0, 6000 - (Date.now() - t0)))
    await g.click(300, 340)
    await t.waitFor((s) => s.items.some((i) => (i.url || '').includes('/p/r8a')), 'A’s pop-up 6 s after the command', 10000)
    assert.equal(await g.popups('r8b'), 0, 'the lying frame got a tab')
  } finally {
    await t.close()
  }
})

// ===================================================================================== F1: leaked pages are named
await part('F1 the page list names a page nothing live keeps, also one that shares a live tab process', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const url = A('/f1live')
    await t.dispatch('tab.new', { url })
    await t.waitFor((s) => s.items.some((i) => i.title === 'f1live'), 'the live tab')
    // a page made and kept by nobody, on the same site and session as the live tab (it can share its process)
    const leaked = await t.app.evaluate(async ({ WebContentsView, webContents }, u) => {
      const live = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      const v = new WebContentsView({ webPreferences: { session: live.session } })
      globalThis.__misc5Leak = v
      await v.webContents.loadURL(u + '?leak')
      return v.webContents.id
    }, url)
    const inv = await t.app.evaluate(() => globalThis.__swyr.processInventory())
    const page = inv.contents.find((c) => c.id === leaked)
    const live = inv.contents.find((c) => c.owner.includes(' tab ') && c.kind === 'http')
    assert.ok(page, 'the leaked page is not in the list')
    assert.equal(page.justified, '', 'the leaked page counts as kept: ' + JSON.stringify(page))
    assert.ok(live && live.justified === 'tab', 'the live tab is not kept by its tab: ' + JSON.stringify(live))
    for (const c of inv.contents) if (c.owner.endsWith(' shell') || c.owner.endsWith(' overlay')) assert.equal(c.justified, 'ui', 'a window page: ' + JSON.stringify(c))
    await t.app.evaluate(() => globalThis.__misc5Leak.webContents.close())
  } finally {
    await t.close()
  }
})

server.close()
server2.close()
if (failures.length) {
  console.log(`misc5: ${failures.length} part(s) failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('misc5: all parts passed')
process.exit(0)
