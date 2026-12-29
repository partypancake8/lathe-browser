// Automatic archiving, Reader on a page that moves by itself, the media bar with several tabs playing, and automatic
// picture-in-picture (BUGS rows 2867 to 2870). Headless against a local server; test runs keep every page muted, and
// picture-in-picture is a stand-in in the page, so no floating window opens. Time is moved by the app's own clock.
// A1: a tab in front for 13 hours and then left is kept, still 11 hours later, and archived 13 hours after it was left.
// A2: with two windows, a tab left in one is kept, what the other shows and has in front stays, and a tab nobody opened is archived.
// A3: a split counts from when it was left, and a pane taken out of the split in front from when it was taken out.
// A4: the tab a window showed as it closed, the last regular one, counts from then.
// A5: a tab in front as swyr quits is written with the time of the quit, comes back in front, and counts from when it is left.
// A6: a private window's tab counts from when it was left, and nothing on disk names it.
// A7: a tab left by another window, or shown in one that closed, keeps its place among the recent tabs.
// A8: a tab left while the clock was ahead counts from the next look, once the clock is right again.
// B1: Back and Forward within a page, and a move by the page itself, turn Reader off; the page is there at the address shown without
//     a load, with its style sheets, the person's own style and what it kept in memory, and its own Back works.
// B2: a jump to a part of the article keeps Reader and goes there; an address whose part the article has not (#nowhere,
//     #/two) turns it off.
// B3: a move within the page while Reader is being made leaves the page out of Reader.
// B4: a page that changes its address all the time leaves Reader, without a load.
// B5: Back twice in a row ends on the page at the address shown, out of Reader.
// B6: the same as B1 on a page that asks to stay when it is left.
// B7: the same with a server that has stopped answering; Exit reader, whose load then fails, ends Reader too.
// B8: a link to a footnote, in an article at #/two, scrolls in Reader and leaves the address.
// B9: a click on a link in the article that the site answers within the page turns Reader off.
// B10: Back within a sandboxed page, which the engine gives no event for its moves, turns Reader off, and the page is there.
// B11: Reader pressed twice at once is made once, and a move after that shows the page.
// B12: a page that comes back from Reader was not loaded again and has its words where they were; a frame in it was loaded
//      again without what was typed, a style sheet in the body was fetched again, one a script filled there has its rules,
//      and the sound it played stopped.
// B13: a site that keeps its pages in the part of its address without a slash (#two) turns Reader off with each.
// B14: a modal dialog of the page, and one in an open shadow root, are modal again when the page comes back.
// B15: while Reader shows, the head holds a character set and a title, as before, and Save Page As writes the article
//      without the style, the script and the base address of the page's head; the head is as it was when the page comes back.
// B16: the rules a script put in style elements, one of them with an @namespace rule and one in an open shadow root, are
//      there when the page comes back, and so are a modal dialog and the place on the page.
// C1: closing the media bar stops the tab it shows and brings the other tab that plays, and nothing in another window changes.
// C2: when the tab in the bar pauses, the bar goes to the one that started last of those heard; the last one stays in it.
// C3: closing the tab in the bar goes to the one that started last too.
// C4: the bar passes over a tab whose sound is muted, by its page or in the sidebar, until it is unmuted.
// C5: a tab heard through an audio object that is not in the page, through Web Audio or from a shadow tree is brought
//     when the tab in the bar is stopped, and when it closes.
// C6: a tab that has just started, and that the engine has said nothing of, is brought; one silent since a while is not,
//     until it is heard.
// C7: a tab that Stop could not silence comes back when the next one is stopped.
// D1: a tab left and shown again at once does not go to picture-in-picture; one that stays away does, until it is back.
// D2: a tab shown again while its video enters picture-in-picture leaves it.
// D3: a video muted by its page, or with a volume of 0, does not go by itself; a muted one does when asked for (D1 has a
//     muted one beside the one that goes).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const failed = []
async function part(name, fn) {
  console.log('--', name)
  try {
    await fn()
    console.log('   ok')
  } catch (e) {
    failed.push(name)
    console.log('   FAILED', String(e?.message ?? e).slice(0, 700))
  }
}
async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}`)
}

/** a second of sound (8 kHz, 8-bit mono), a tone or, with a height of 0, nothing to hear */
const wav = (height) => {
  const n = 8000
  const b = Buffer.alloc(44 + n)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(8000, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(height * Math.sin((i / 8000) * 2 * Math.PI * 440))
  return b
}
const TONE = wav(60)
const STILL = wav(0)

const text = (word) => `<p>${`The ${word} article goes on for a while, with a sentence and another one. `.repeat(12)}</p>`
/**
 * a site of one page: every address under /site or /stay is made by its script, which looks its root element up each
 * time, follows links to itself within the page, and puts the color of the headings in its style sheet by script. The
 * one under /stay asks to stay when it is left
 */
const site = (stay) => `<!doctype html><title>Site</title><style id="sheet"></style><body class="site"><div id="root"></div><script>
  const base = location.pathname.split('/')[1]
  document.getElementById('sheet').sheet.insertRule('.site h1 { color: rgb(1, 2, 3) }')
  const link = (n) => '<p>The article after this one is about something else, and <a href="/' + base + '/' + n + '">the next article</a> says what it is, at some length.</p>'
  const words = { one: ${JSON.stringify(text('first'))} + link('two'), two: ${JSON.stringify(text('second'))}, three: ${JSON.stringify(text('third'))} }
  const draw = () => { const n = location.pathname.split('/')[2]; document.getElementById('root').innerHTML = '<article><h1>Article ' + n + '</h1>' + (words[n] || '') + '</article>'; document.title = 'Article ' + n }
  window.go = (n) => { history.pushState({ n }, '', '/' + base + '/' + n); draw() }
  addEventListener('popstate', draw)
  document.addEventListener('click', (e) => { const a = e.target.closest('a'); if (a) { e.preventDefault(); go(a.pathname.split('/')[2]) } })
  ${stay ? `addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'stay' })` : ''}
  draw()
</script>`
/** a site that keeps the article in the part of its address: #/two; a part it does not know has nothing */
const notes = `<!doctype html><title>Notes</title><div id="root"></div><script>
  const draw = () => { const n = location.hash.slice(2); document.getElementById('root').innerHTML = location.hash.startsWith('#/') ? '<article><h1>Notes ' + n + '</h1><p>As the first note says<a href="#fn1">1</a>, and so on, for a while and a little longer.</p>' + ${JSON.stringify(text('first').repeat(4))} + '<ol><li id="fn1">The note itself, which has a sentence and another one.</li></ol></article>' : '<h1>Nothing here</h1>'; document.title = 'Notes ' + n }
  addEventListener('hashchange', draw)
  draw()
</script>`
const parts = `<!doctype html><title>Parts</title><article><h1>Parts</h1><p>There is <a href="#more">more</a> further on, after a good many sentences that say little.</p>${text('first').repeat(4)}<h2 id="more">More</h2>${text('second').repeat(4)}</article>`
/** an article with a frame in it, and in its body a style sheet a script fills and one from the server */
const framed = `<!doctype html><title>Framed</title><body><style id="own"></style><link rel="stylesheet" href="/body.css"><article><h1>Framed</h1>${text('first')}</article>
  <iframe src="/inner"></iframe><audio src="/tone.wav" loop></audio>loose words<script>
  window.sound = document.querySelector('audio')
  document.getElementById('own').sheet.insertRule('h1 { color: rgb(1, 2, 3) }')
  window.go = (n) => { history.pushState(null, '', '/framed/' + n) }
</script>`
const inner = '<!doctype html><title>Inner</title><input>'
/** a site that keeps its pages in the part of its address, without a slash */
const plain = `<!doctype html><title>Plain</title><div id="root"></div><script>
  const draw = () => { const n = location.hash.slice(1) || 'one'; document.getElementById('root').innerHTML = '<article><h1>Plain ' + n + '</h1><p>There is <a href="#two">another page</a> as well, which says about as much as this one does.</p>' + ${JSON.stringify(text('first'))} + '</article>'; document.title = 'Plain ' + n }
  addEventListener('hashchange', draw)
  draw()
</script>`
/** an article whose head has a style, a script, a style sheet of the server and a base address */
const headed = `<!doctype html><title>Headed</title><base target="_blank"><style>/* head style */ article { padding-left: 33px }</style><link rel="stylesheet" href="/body.css"><script>/* head script */ window.runs = (window.runs || 0) + 1
  window.go = (n) => { history.pushState(null, '', '/headed/' + n) }</script><body><article><h1>Headed</h1>${text('first')}</article>`
/** a long article with rules a script put in style elements: one with an @namespace rule, one after it, and one each in an open and a closed shadow root */
const spaced = `<!doctype html><title>Spaced</title><style id="a">@namespace svg url(http://www.w3.org/2000/svg); article { padding-left: 5px }</style><style id="b">article { padding-right: 6px }</style>
  <article><h1>Spaced</h1>${text('first').repeat(12)}</article><div id="open"></div><div id="shut"></div><dialog><button>Yes</button></dialog><script>
  const add = (el, rule) => el.sheet.insertRule(rule, el.sheet.cssRules.length)
  add(document.getElementById('a'), 'h1 { color: rgb(1, 2, 3) }')
  add(document.getElementById('b'), 'h1 { outline: 7px solid }')
  window.shaded = ['open', 'closed'].map((mode) => {
    const root = document.getElementById(mode === 'open' ? 'open' : 'shut').attachShadow({ mode })
    root.innerHTML = '<style></style><p>shaded</p>'
    add(root.querySelector('style'), 'p { outline: 9px solid }')
    return root.querySelector('p')
  })
  window.dialog = document.querySelector('dialog'); dialog.showModal()
  window.go = (n) => { history.pushState(null, '', '/spaced/' + n) }
</script>`
/** an article under modal dialogs: its own, and one each in an open and a closed shadow root */
const asks = `<!doctype html><title>Asks</title><article><h1>Asks</h1>${text('first')}</article><dialog><button>Yes</button></dialog><div id="open"></div><div id="shut"></div><script>
  window.dialogs = [document.querySelector('dialog')]
  for (const mode of ['open', 'closed']) {
    const root = document.getElementById(mode === 'open' ? 'open' : 'shut').attachShadow({ mode })
    root.innerHTML = '<div><dialog><button>Yes</button></dialog></div>'
    dialogs.push(root.querySelector('dialog'))
  }
  window.closes = 0
  for (const d of dialogs) { d.showModal(); d.addEventListener('close', () => closes++) }
  window.go = (n) => { history.pushState(null, '', '/asks/' + n) }
</script>`
const restless = `<!doctype html><title>Restless</title><article><h1>Restless</h1>${text('first')}</article><script>
  window.stir = () => { let n = 0; setInterval(() => history.replaceState(null, '', '/restless?at=' + ++n), 60) }</script>`
/** drawn from a canvas; what it asks for is noted: __asked holds the ids of the videos that asked, __in the one in it */
const video = (loud, slow, volume = 1) => `<!doctype html><title>Video</title><canvas id="c" width="64" height="64"></canvas>
  <video id="quiet" muted playsinline width="64" height="64"></video>${loud ? '<video id="loud" playsinline width="64" height="64"></video>' : ''}<script>
  const x = document.getElementById('c').getContext('2d'); let n = 0
  setInterval(() => { x.fillStyle = n++ % 2 ? 'red' : 'blue'; x.fillRect(0, 0, 64, 64) }, 50)
  window.__asked = []; window.__in = null
  Object.defineProperty(document, 'pictureInPictureElement', { get: () => window.__in })
  document.exitPictureInPicture = async () => { window.__in = null }
  HTMLVideoElement.prototype.requestPictureInPicture = async function () { __asked.push(this.id); await new Promise((r) => setTimeout(r, ${slow})); window.__in = this; return {} }
  for (const v of document.querySelectorAll('video')) { v.srcObject = document.getElementById('c').captureStream(20); v.volume = ${volume}; v.play() }
</script>`
/** ways a page makes a sound that no search of the page for players finds */
const SOUNDS = {
  loose: `window.player = new Audio('/tone.wav'); player.loop = true; await player.play()`,
  synth: `const c = new AudioContext(); window.tone = c.createOscillator(); const g = c.createGain(); g.gain.value = 0.3; tone.connect(g).connect(c.destination); tone.start(); await c.resume()`,
  shade: `const box = document.body.appendChild(document.createElement('div')); const a = box.attachShadow({ mode: 'closed' }).appendChild(new Audio('/tone.wav')); a.loop = true; await a.play()`
}
/** the addresses asked for */
const asked = []
const times = (p) => asked.filter((x) => x === p).length
/** while it is set, the server answers no page */
let down = false
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  asked.push(url.split('?')[0])
  if (url === '/tone.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': TONE.length })
    return res.end(TONE)
  }
  if (url === '/still.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': STILL.length })
    return res.end(STILL)
  }
  const send = (body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  if (down) return void req.socket.destroy()
  if (url.startsWith('/site/')) return send(site(false))
  if (url.startsWith('/stay/')) return send(site(true))
  if (url.startsWith('/boxed/')) {
    res.setHeader('content-security-policy', 'sandbox allow-scripts')
    return send(site(false))
  }
  if (url.startsWith('/notes')) return send(notes)
  if (url.startsWith('/parts')) return send(parts)
  if (url === '/body.css') {
    res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' })
    return res.end('article { padding-left: 11px }')
  }
  if (url.startsWith('/framed/')) return send(framed)
  if (url === '/inner') return send(inner)
  if (url.startsWith('/plain')) return send(plain)
  if (url.startsWith('/asks/')) return send(asks)
  if (url.startsWith('/headed/')) return send(headed)
  if (url.startsWith('/spaced/')) return send(spaced)
  if (url.startsWith('/restless')) return send(restless)
  if (url.startsWith('/loud')) return send(video(true, 0))
  if (url.startsWith('/slow')) return send(video(true, 700))
  if (url.startsWith('/quiet')) return send(video(false, 0))
  if (url.startsWith('/zero')) return send(video(true, 0, 0))
  const name = url.slice(1)
  if (url.startsWith('/song')) return send(`<!doctype html><title>${name}</title><audio src="/tone.wav" loop></audio>`)
  if (url.startsWith('/still')) return send(`<!doctype html><title>${name}</title><audio src="/still.wav" loop></audio>`)
  if (SOUNDS[name]) return send(`<!doctype html><title>${name}</title><script>window.start = async () => { ${SOUNDS[name]} }</script>`)
  send(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const HOUR = 3600_000
const clockDir = tmpDir('swyr-media178-clock-')
/** launched with it, the app's clock is that many hours ahead from the start */
const ahead = (hours) => {
  const file = path.join(clockDir, `ahead${hours}.cjs`)
  fs.writeFileSync(file, `const real = Date.now.bind(Date)\nglobalThis.__realNow = real\nDate.now = () => real() + ${hours * HOUR}\n`)
  return file
}

function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    in: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    win: async (id) => (await t.state()).windows.find((w) => w.id === id),
    first: async () => (await t.waitFor((s) => s.windows?.length, 'a window')).windows[0].id,
    /** a new tab of a window with the page there, loaded; a: more of the command's payload */
    async open(w, p, a = {}) {
      const id = await h.in(w, 'tab.new', { url: A(p), ...a })
      await until(() => h.wc(p), 'the page ' + p)
      return id
    },
    /** the page at an address, once it has loaded */
    wc: (p) => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading())?.id, A(p)),
    async js(p, code) {
      const id = await until(() => h.wc(p), 'the page ' + p)
      return ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c), [id, code])
    },
    /** the app's clock, so many hours ahead of the time it is */
    clock: (hours) =>
      ev((_e, ms) => {
        globalThis.__realNow ??= Date.now.bind(Date)
        Date.now = () => globalThis.__realNow() + ms
      }, hours * HOUR),
    archiveRun: (w) => h.in(w, 'archive.runAuto'),
    /** which of these tabs are still tabs */
    async kept(...ids) {
      const { items } = await t.state()
      return ids.map((id) => items.some((i) => i.id === id))
    }
  }
  return h
}
/** one launch with a window and its helpers, closed whatever happens */
async function run(fn, opts = {}) {
  const t = await launch(opts)
  try {
    const h = bind(t)
    await fn(t, h, await h.first())
  } finally {
    await t.close()
  }
}

await part('A1 a tab in front for 13 hours counts from when it was left', () =>
  run(async (t, h, W) => {
    const read = await h.open(W, '/read')
    const other = await h.open(W, '/other', { background: true })
    await h.clock(13)
    await h.in(W, 'tab.activate', { id: other })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [true, true], 'right after it was left')
    await h.clock(24)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [true, true], '11 hours later')
    await h.clock(26.5)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, other), [false, true], '13 and a half hours later')
    assert.equal((await t.state()).archive.find((a) => a.item.id === read)?.reason, 'auto')
  })
)

await part('A2 with two windows a tab left in one is kept, and the other window stays as it is', () =>
  run(async (t, h, W) => {
    const left = await h.open(W, '/left')
    const idle = await h.open(W, '/idle', { background: true })
    const next = await h.open(W, '/next', { background: true })
    await h.in(W, 'window.new')
    const X = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
    const shown = await h.open(X, '/shown')
    // (not what it has loaded: a tab out of sight for that long is unloaded)
    const other = async () => {
      const w = await h.win(X)
      return [w.activeItemId, w.overlay?.kind ?? null, w.loaded.includes(shown), await h.js('/shown', 'document.visibilityState')]
    }
    const before = await other()
    await h.clock(13)
    await h.in(W, 'tab.activate', { id: next })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(left, next, shown, idle), [true, true, true, false])
    assert.deepEqual(await other(), before, 'the other window')
  })
)

await part('A3 a split counts from when it was left, and a pane taken out of the one in front from then', () =>
  run(async (t, h, W) => {
    const one = await h.open(W, '/one')
    const split = await h.in(W, 'split.add', { url: A('/two') })
    await until(() => h.wc('/two'), 'the second pane')
    await h.in(W, 'split.add', { url: A('/three') })
    await until(() => h.wc('/three'), 'the third pane')
    const other = await h.open(W, '/other', { background: true })
    await h.clock(13)
    // the first pane, which has not had the focus since the others came
    assert.equal(await h.in(W, 'split.remove', { itemId: one, keep: true }), true)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(one, split, other), [true, true, false], 'the pane taken out')
    await h.clock(26)
    await h.in(W, 'tab.activate', { id: one })
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(one, split), [true, true], 'the split left')
    const { items } = await t.state()
    assert.equal(items.filter((i) => i.parentId === split).length, 2, 'its panes')
  })
)

await part('A4 the tab the last regular window showed as it closed counts from then', () =>
  run(async (t, h, W) => {
    const shown = await h.open(W, '/shown')
    const idle = await h.open(W, '/idle', { background: true })
    await h.in(W, 'window.newIncognito')
    const P = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    await h.clock(13)
    await h.in(W, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'the window closed')
    await h.archiveRun(P)
    assert.deepEqual(await h.kept(shown, idle), [true, false])
  })
)

await part('A5 a tab in front at the quit is written with that time, and counts from when it is left after the restart', async () => {
  const dir = tmpDir('swyr-media178-quit-')
  let shown, other
  const t = await launch({ userData: dir })
  try {
    const h = bind(t)
    const W = await h.first()
    // (in this order: a window that comes back selects the tab selected or made last, before the one it showed)
    other = await h.open(W, '/other', { background: true })
    shown = await h.open(W, '/shown')
    await h.clock(13)
  } finally {
    await t.close({ keepProfile: true })
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).items.find((i) => i.id === shown)
  const ahead13 = Math.max(saved.lastFrontAt ?? 0, saved.lastActiveAt) - Date.now()
  assert.ok(ahead13 > 12 * HOUR, `written ${Math.round(ahead13 / HOUR)} hours ahead, not 13`)
  await run(
    async (_t, h, W) => {
      assert.equal((await h.win(W)).activeItemId, shown, 'the tab is not in front again')
      await h.clock(53)
      // (the other one goes at the start)
      await until(async () => !(await h.kept(other))[0], 'the other tab archived')
      assert.deepEqual(await h.kept(shown), [true])
      await h.open(W, '/next')
      await h.archiveRun(W)
      assert.deepEqual(await h.kept(shown), [true], 'left after the restart')
    },
    { userData: dir, require: [ahead(40)] }
  )
})

await part("A6 a private window's tab counts from when it was left, and is written nowhere", () =>
  run(async (t, h, W) => {
    await h.in(W, 'window.newIncognito')
    const P = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    const secret = await h.open(P, '/hushhush')
    await h.clock(13)
    await h.open(P, '/hushnext')
    await h.archiveRun(P)
    assert.deepEqual(await h.kept(secret), [true])
    await sleep(2500)
    for (const f of fs.readdirSync(t.userData).filter((x) => x.startsWith('state'))) {
      const file = path.join(t.userData, f)
      if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes('hush'), `${f} names the private tab`)
    }
  })
)

await part('A7 a tab another window leaves keeps its place among the recent tabs', () =>
  run(async (t, h, W) => {
    const P = await h.open(W, '/pinned')
    await h.in(W, 'tab.move', { itemId: P, section: 'pinned' })
    const U = await h.open(W, '/under')
    const T = await h.open(W, '/top')
    await h.in(W, 'window.new')
    const X = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
    const chosen = async () => (await t.state()).items.filter((i) => [P, U, T].includes(i.id)).sort((a, b) => b.lastActiveAt - a.lastActiveAt).map((i) => i.id)
    /** P in front in X, then U and T selected in W; leave: how X stops showing P; then Ctrl+Tab in W */
    const round = async (leave, why) => {
      for (const [w, id] of [[X, P], [W, U], [W, T]]) {
        await h.in(w, 'tab.activate', { id })
        await sleep(30)
      }
      assert.equal((await h.win(X)).activeItemId, P)
      await leave()
      assert.deepEqual(await chosen(), [T, U, P], `${why}: the recent tabs`)
      // (a Ctrl+Tab soon after the last one goes on with its list)
      await sleep(1700)
      await h.in(W, 'tab.cycleRecent')
      assert.equal((await h.win(W)).activeItemId, U, `${why}: Ctrl+Tab`)
    }
    await round(() => h.open(X, '/else'), 'left')
    await round(async () => {
      await h.in(X, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'the window closed')
    }, 'closed')
  })
)

await part('A8 a tab left while the clock was ahead counts from the next look at the right time', () =>
  run(async (_t, h, W) => {
    const read = await h.open(W, '/read')
    const mid = await h.open(W, '/mid', { background: true })
    const other = await h.open(W, '/other', { background: true })
    await h.clock(100)
    await h.in(W, 'tab.activate', { id: mid })
    await h.in(W, 'tab.activate', { id: other })
    await h.clock(0)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, mid), [true, true])
    await h.clock(13)
    await h.archiveRun(W)
    assert.deepEqual(await h.kept(read, mid), [false, false])
  })
)

/** what a window's tab in front shows: whether it is marked as in Reader, its address, and the page itself */
const reading = async (h, W) => {
  const w = await h.win(W)
  const page = await h.ev((_e) => globalThis.__swyr.evalInActiveTab(`({ at: location.pathname + location.hash, reader: Boolean(document.getElementById('swyr-reader')), h1: (document.getElementById('swyr-reader') ?? document).querySelector('h1')?.textContent, shown: [...document.querySelectorAll('h1')].filter((e) => e.getClientRects().length).length, title: document.title })`))
  // (one heading to see at a time: the article's in Reader, else the page's own)
  return { marked: w.tabs[w.activeItemId]?.reader === true, ...page }
}
const reads = (h, W, want, why) =>
  until(async () => {
    const r = await reading(h, W).catch(() => null)
    return r && Object.entries(want).every(([k, v]) => r[k] === v) && r
  }, why, 6000).catch(async () => {
    throw new Error(`${why}: ${JSON.stringify(await reading(h, W))}`)
  })
const readerOn = async (h, W, h1) => {
  await until(async () => (await h.in(W, 'page.readerMode', { enabled: true })) === true, 'Reader')
  await reads(h, W, { marked: true, reader: true, h1, shown: 1 }, 'Reader on')
}
const out = { marked: false, reader: false, shown: 1 }
/** a click on a link of the article in Reader */
const follow = (h, p, href) => h.js(p, `(() => { const a = document.querySelector('#swyr-reader a[href$="${href}"]'); if (!a) return 'no link'; a.click(); return 'clicked' })()`)

await part('B1 a move within the page turns Reader off, and the page is there at the address shown', () =>
  run(async (t, h, W) => {
    const id = await h.open(W, '/site/one')
    const address = async () => (await t.state()).items.find((i) => i.id === id).url
    // the person's own style, which Reader lifts, and something the page keeps in memory
    await t.dispatch('style.save', { hostPattern: '127.0.0.1', css: 'h1 { outline: 7px solid rgb(1, 2, 3) !important; }' })
    const look = (p) => h.js(p, `(() => { const c = getComputedStyle((document.getElementById('swyr-reader') ?? document).querySelector('h1')); return [window.kept, document.body.className, c.color, c.outlineWidth].join() })()`)
    await h.js('/site/one', `window.kept = 'kept'; go('two')`)
    await until(async () => (await look('/site/two')).endsWith('7px'), "the person's style")
    await readerOn(h, W, 'Article two')
    await until(async () => !(await look('/site/two')).endsWith('7px'), 'the style lifted')
    assert.notEqual((await look('/site/two')).split(',').slice(2, 5).join(), 'rgb(1, 2, 3)', "the site's color in Reader")
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/site/one', h1: 'Article one' }, 'after Back')
    assert.equal(await address(), A('/site/one'))
    await until(async () => (await look('/site/one')).endsWith('7px'), "the person's style again")
    assert.equal(await look('/site/one'), 'kept,site,rgb(1, 2, 3),7px', 'the page as it was')
    // the site's own Forward and Back, which load nothing
    await h.js('/site/one', `history.forward()`)
    await reads(h, W, { ...out, at: '/site/two', h1: 'Article two' }, "the site's Forward")
    await h.js('/site/two', `history.back()`)
    await reads(h, W, { ...out, at: '/site/one', h1: 'Article one' }, "the site's Back")
    await readerOn(h, W, 'Article one')
    await h.in(W, 'tab.forward')
    await reads(h, W, { ...out, at: '/site/two', h1: 'Article two' }, 'after Forward')
    // the page goes on by itself
    await readerOn(h, W, 'Article two')
    await h.js('/site/two', `go('three')`)
    await reads(h, W, { ...out, at: '/site/three', h1: 'Article three' }, 'after a move of the page')
    assert.equal(await address(), A('/site/three'))
    assert.equal((await h.win(W)).activeItemId, id)
  })
)

await part('B2 a jump to a part of the article keeps Reader, and #/two turns it off', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/parts')
    await readerOn(h, W, 'Parts')
    assert.equal(await follow(h, '/parts', '#more'), 'clicked')
    await sleep(1500)
    await reads(h, W, { marked: true, reader: true, at: '/parts#more', h1: 'Parts' }, 'after the jump')
    const top = await h.ev(() => globalThis.__swyr.evalInActiveTab(`document.querySelector('#swyr-reader [id=more]').getBoundingClientRect().top`))
    assert.ok(Math.abs(top) < 5 || (await h.ev(() => globalThis.__swyr.evalInActiveTab('scrollY > 100'))), `it did not go there (${top})`)
    // read on, a page that notes something under the same address leaves the place; the link once more goes there again
    const place = () => h.ev(() => globalThis.__swyr.evalInActiveTab('Math.round(scrollY)'))
    const there = await place()
    await h.js('/parts#more', `scrollTo(0, 0); history.replaceState({ read: 1 }, '')`)
    await sleep(500)
    assert.equal(await place(), 0, 'the place moved by itself')
    assert.equal(await follow(h, '/parts#more', '#more'), 'clicked')
    await until(async () => (await place()) === there, 'there once more')
    await h.in(W, 'tab.back')
    await reads(h, W, { marked: true, reader: true, at: '/parts' }, 'back at the article')
    // the article has no such part: the page is there, and Back from it stays on the page
    await h.js('/parts', `location.hash = 'nowhere'; 1`)
    await reads(h, W, { ...out, at: '/parts#nowhere', h1: 'Parts' }, 'after #nowhere')
    await readerOn(h, W, 'Parts')
    await h.js('/parts#nowhere', `location.hash = 'more'; 1`)
    await sleep(800)
    await reads(h, W, { marked: true, reader: true, at: '/parts#more', h1: 'Parts' }, 'after #more once more')
    await h.in(W, 'tab.back')
    await sleep(1500)
    await reads(h, W, { marked: true, reader: true, at: '/parts#nowhere' }, 'after Back from it')
    await h.js('/parts#nowhere', `location.hash = '/two'; 1`)
    await reads(h, W, { ...out, at: '/parts#/two' }, 'after #/two')
  })
)

await part('B3 a move within the page while Reader is being made leaves it out of Reader', async () => {
  process.env.SWYR_TEST_READER_WAIT_MS = '1500'
  try {
    await run(async (_t, h, W) => {
      await h.open(W, '/site/one')
      const pressed = h.in(W, 'page.readerMode')
      await until(async () => (await reading(h, W)).reader, 'the article shown')
      await h.js('/site/one', `go('two')`)
      await pressed
      await reads(h, W, { ...out, at: '/site/two', h1: 'Article two' }, 'after the move')
    })
  } finally {
    delete process.env.SWYR_TEST_READER_WAIT_MS
  }
})

await part('B4 a page that changes its address all the time leaves Reader without a load', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/restless')
    await readerOn(h, W, 'Restless')
    const loads = times('/restless')
    await h.js('/restless', `stir(); 1`)
    await reads(h, W, out, 'after the moves')
    await sleep(1500)
    assert.equal(times('/restless') - loads, 0, 'loads of the page')
  })
)

await part('B5 Back twice in a row ends on the page at the address shown', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/site/one')
    await h.js('/site/one', `go('two'); go('three')`)
    await readerOn(h, W, 'Article three')
    await h.in(W, 'tab.back')
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/site/one', h1: 'Article one' }, 'after Back twice')
  })
)

await part('B6 a move within a page that asks to stay turns Reader off, and the page is there', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/stay/one')
    await h.js('/stay/one', `go('two')`)
    await readerOn(h, W, 'Article two')
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/stay/one', h1: 'Article one' }, 'after Back')
  })
)

await part('B7 a move within the page ends Reader with the server gone, and so does Exit reader', async () => {
  try {
    await run(async (_t, h, W) => {
      await h.open(W, '/site/one')
      await h.js('/site/one', `go('two')`)
      await readerOn(h, W, 'Article two')
      down = true
      await h.in(W, 'tab.back')
      await reads(h, W, { ...out, at: '/site/one', h1: 'Article one' }, 'after Back')
      await readerOn(h, W, 'Article one')
      await h.in(W, 'page.readerMode', { enabled: false })
      await reads(h, W, out, 'after Exit reader')
    })
  } finally {
    down = false
  }
})

await part('B8 a link to a footnote scrolls in Reader where the address is a part itself', () =>
  run(async (t, h, W) => {
    const id = await h.open(W, '/notes#/two')
    await readerOn(h, W, 'Notes two')
    assert.equal(await h.js('/notes#/two', 'scrollY'), 0)
    assert.equal(await follow(h, '/notes#/two', '#fn1'), 'clicked')
    await sleep(1500)
    await reads(h, W, { marked: true, reader: true, at: '/notes#/two', h1: 'Notes two' }, 'after the footnote')
    assert.ok((await h.js('/notes#/two', 'scrollY')) > 0, 'it did not scroll')
    assert.equal((await t.state()).items.find((i) => i.id === id).url, A('/notes#/two'))
    await h.js('/notes#/two', `location.hash = '/three'; 1`)
    await reads(h, W, { ...out, at: '/notes#/three', h1: 'Notes three' }, 'after #/three')
  })
)

await part('B9 a click on a link the site answers within the page turns Reader off', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/site/one')
    await readerOn(h, W, 'Article one')
    assert.equal(await follow(h, '/site/one', '/site/two'), 'clicked')
    await reads(h, W, { ...out, at: '/site/two', h1: 'Article two' }, 'after the link')
  })
)

await part('B10 Back within a sandboxed page turns Reader off, and the page is there', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/boxed/one')
    await h.js('/boxed/one', `go('two')`)
    await readerOn(h, W, 'Article two')
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/boxed/one', h1: 'Article one' }, 'after Back')
  })
)

await part('B11 Reader pressed twice at once is made once', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/site/one')
    await h.js('/site/one', `go('two')`)
    const press = () => h.ev((_e, w) => Promise.all([1, 2].map(() => globalThis.__swyr.dispatchIn(w, 'page.readerMode'))), W)
    assert.deepEqual(await press(), [true, true])
    await reads(h, W, { marked: true, reader: true, h1: 'Article two', shown: 1 }, 'Reader on')
    assert.equal(await h.js('/site/two', `document.querySelectorAll('[id=swyr-reader], .swyr-reader-bar').length`), 2, 'one reader view with one bar')
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/site/one', h1: 'Article one' }, 'after Back')
  })
)

await part('B12 a page that comes back from Reader was not loaded again, and what Reader took out is as row 2868 says', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/framed/one')
    const loads = () => [times('/framed/one'), times('/inner'), times('/body.css')]
    assert.deepEqual(loads(), [1, 1, 1])
    const look = (p) => h.js(p, `[frames[0]?.document.querySelector('input')?.value, getComputedStyle(document.querySelector('h1')).color === 'rgb(1, 2, 3)', getComputedStyle(document.querySelector('article')).paddingLeft]`)
    await h.js('/framed/one', `frames[0].document.querySelector('input').value = 'typed'; window.kept = 'kept'; sound.play().then(() => 1)`)
    assert.deepEqual(await look('/framed/one'), ['typed', true, '11px'])
    await readerOn(h, W, 'Framed')
    const words = `document.body.innerText.includes('loose words')`
    assert.equal(await h.js('/framed/one', words), false, 'words of the page beside the article')
    await until(() => h.js('/framed/one', 'sound.paused'), 'its sound stopped')
    await h.js('/framed/one', `go('two'); 1`)
    await reads(h, W, { ...out, at: '/framed/two', h1: 'Framed' }, 'after the move')
    await until(async () => String(await look('/framed/two')) === String(['', true, '11px']), 'the frame and the style sheets')
    assert.deepEqual(await h.js('/framed/two', `[window.kept, ${words}, sound.paused]`), ['kept', true, true])
    assert.deepEqual(loads(), [1, 2, 2], 'loads of the page, its frame and its style sheet')
  })
)

await part('B13 a site whose pages are parts of its address without a slash turns Reader off with each', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/plain')
    await readerOn(h, W, 'Plain one')
    assert.equal(await follow(h, '/plain', '#two'), 'clicked')
    await reads(h, W, { ...out, at: '/plain#two', h1: 'Plain two' }, 'after the link')
    await readerOn(h, W, 'Plain two')
    await h.in(W, 'tab.back')
    await reads(h, W, { ...out, at: '/plain', h1: 'Plain one' }, 'after Back')
  })
)

await part('B14 modal dialogs of the page are modal again when the page comes back', () =>
  run(async (_t, h, W) => {
    const state = `dialogs.map((d) => [d.open, d.matches(':modal')].join())`
    await h.open(W, '/asks/one')
    assert.deepEqual(await h.js('/asks/one', state), ['true,true', 'true,true', 'true,true'])
    await readerOn(h, W, 'Asks')
    await h.js('/asks/one', `go('two')`)
    await reads(h, W, { ...out, at: '/asks/two', h1: 'Asks' }, 'after the move')
    // (the closed shadow root cannot be reached: row 2871)
    assert.deepEqual(await h.js('/asks/two', state), ['true,true', 'true,true', 'true,false'])
    assert.equal(await h.js('/asks/two', 'closes'), 0)
    assert.deepEqual(await h.js('/asks/two', `for (const d of dialogs) { d.close(); d.showModal() } ${state}`), ['true,true', 'true,true', 'true,true'])
  })
)

await part('B15 Save Page As in Reader writes the article without what the head of the page has', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/headed/one')
    const head = () => h.ev(() => globalThis.__swyr.evalInActiveTab('document.head.innerHTML'))
    const before = await head()
    for (const x of ['head style', 'head script', '<base', '/body.css']) assert.ok(before.includes(x), x)
    await readerOn(h, W, 'Headed')
    assert.equal(await head(), '<meta charset="utf-8"><title>Headed</title>')
    const file = path.join(tmpDir('swyr-media178-save-'), 'headed.html')
    assert.equal(await h.in(W, 'page.saveAs', { path: file }), file)
    const saved = fs.readFileSync(file, 'utf8')
    assert.ok(saved.includes('swyr-reader-article') && saved.includes('Headed'), 'the article is in it')
    for (const x of ['head style', 'head script', '<script', '<base', 'body.css']) assert.ok(!saved.includes(x), x + ' was saved')
    await h.js('/headed/one', `go('two')`)
    await reads(h, W, { ...out, at: '/headed/two', h1: 'Headed' }, 'after the move')
    assert.equal(await head(), before)
    assert.equal(await h.js('/headed/two', 'runs'), 1, 'the script of the head did not run again')
    await until(async () => (await h.js('/headed/two', `getComputedStyle(document.querySelector('article')).paddingLeft`)) === '11px', 'the style sheets')
  })
)

await part('B16 rules a script put in style elements are there when the page comes back, one with an @namespace rule too', () =>
  run(async (_t, h, W) => {
    const look = `(() => {
      const h1 = getComputedStyle(document.querySelector('h1')); const article = getComputedStyle(document.querySelector('article'))
      return [h1.color, h1.outlineWidth, article.paddingLeft, article.paddingRight, ...shaded.map((p) => getComputedStyle(p).outlineWidth), document.getElementById('a').sheet.cssRules.length, dialog.matches(':modal'), Math.round(scrollY)]
    })()`
    await h.open(W, '/spaced/one')
    await h.js('/spaced/one', 'scrollTo(0, 400)')
    const before = ['rgb(1, 2, 3)', '7px', '5px', '6px', '9px', '9px', 3, true, 400]
    assert.deepEqual(await h.js('/spaced/one', look), before)
    await readerOn(h, W, 'Spaced')
    await h.js('/spaced/one', `go('two')`)
    await reads(h, W, { ...out, at: '/spaced/two', h1: 'Spaced' }, 'after the move')
    const after = await h.js('/spaced/two', look)
    // (the closed shadow root cannot be reached: row 2871)
    assert.notEqual(after[5], '9px')
    assert.deepEqual(after.toSpliced(5, 1), before.toSpliced(5, 1))
  })
)

const media = async (h, w) => (await h.win(w)).media
const bar = (h, w, itemId, playing, why) =>
  until(async () => {
    const m = await media(h, w)
    return itemId === null ? !m : m?.itemId === itemId && m.playing === playing
  }, why, 5000).catch(async () => {
    throw new Error(`${why}: the bar has ${JSON.stringify(await media(h, w))}, not ${itemId}`)
  })
/** the engine says that sound comes from the page */
const heard = (h, p) => until(async () => h.ev(({ webContents }, i) => webContents.fromId(i).isCurrentlyAudible(), await h.wc(p)), `the sound of ${p}`)
/** songs in tabs of a window, started one after the other; the tab in front plays nothing */
async function songs(h, w, ...names) {
  const ids = []
  for (const n of names) {
    const id = await h.open(w, '/song' + n, { background: true })
    assert.equal(await h.js('/song' + n, `document.querySelector('audio').play().then(() => 1, (e) => String(e))`), 1)
    await bar(h, w, id, true, `${n} plays`)
    await heard(h, '/song' + n)
    ids.push(id)
  }
  return ids
}
const paused = (h, ...names) => Promise.all(names.map((n) => h.js('/song' + n, `document.querySelector('audio').paused`)))

await part('C1 closing the media bar brings the other tab that plays, and leaves another window alone', () =>
  run(async (t, h, W) => {
    await h.open(W, '/front')
    const [a, b] = await songs(h, W, 'a', 'b')
    await h.in(W, 'window.new')
    const X = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
    const [c] = await songs(h, X, 'c')
    const other = async () => {
      const w = await h.win(X)
      return [w.activeItemId, w.media]
    }
    const before = [await other(), (await h.win(W)).activeItemId]
    await h.in(W, 'media.close')
    await bar(h, W, a, true, 'after closing the bar on b')
    assert.equal(await h.ev((_e, i) => globalThis.__swyr.shellEvalIn(i, `document.querySelector('[data-media]')?.dataset.media`), W), a, 'the bar on screen')
    await until(async () => (await paused(h, 'a', 'b', 'c')).join() === 'false,true,false', 'only b stopped')
    await h.in(W, 'media.close')
    await bar(h, W, null, false, 'after closing the bar on a')
    await until(async () => (await paused(h, 'a', 'b', 'c')).join() === 'true,true,false', 'a stopped too')
    assert.deepEqual([await other(), (await h.win(W)).activeItemId], before, 'what the windows show')
    assert.equal((await media(h, X)).itemId, c)
    // b again, by itself
    await h.js('/songb', `document.querySelector('audio').play().then(() => 1)`)
    await bar(h, W, b, true, 'b plays again')
  })
)

await part('C2 when the tab in the bar pauses, the bar goes to the one that started last of those that play', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/front')
    const [a, b, c] = await songs(h, W, 'a', 'b', 'c')
    const pause = (n) => h.js('/song' + n, `document.querySelector('audio').pause(); 1`)
    // a begins anew: it is the last that started now, then c
    await pause('a')
    await until(async () => !(await h.win(W)).tabs[a]?.audible, 'a paused')
    await bar(h, W, c, true, 'a paused, which the bar did not show')
    await h.js('/songa', `document.querySelector('audio').play().then(() => 1)`)
    await bar(h, W, a, true, 'a plays again')
    assert.equal(await h.in(W, 'media.toggle'), 'paused')
    await bar(h, W, c, true, 'a paused from the bar')
    await pause('c')
    await bar(h, W, b, true, 'c paused')
    await pause('b')
    await bar(h, W, b, false, 'b paused, with nothing else playing')
    // the engine says late that b was heard
    await h.ev(({ webContents }, i) => void webContents.fromId(i).emit('audio-state-changed', { audible: true }), await h.wc('/songb'))
    await sleep(1500)
    await bar(h, W, b, false, 'and it stays paused')
    assert.equal(await h.in(W, 'media.toggle'), 'playing')
    await bar(h, W, b, true, 'b plays on')
  })
)

await part('C3 closing the tab in the bar goes to the one that started last', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/front')
    const [, b, c] = await songs(h, W, 'a', 'b', 'c')
    await h.in(W, 'tab.close', { id: c })
    await bar(h, W, b, true, 'c closed')
  })
)

await part('C4 the bar passes over a tab whose sound is muted', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/front')
    const [a] = await songs(h, W, 'a')
    const m = await h.open(W, '/quiet', { background: true })
    await bar(h, W, m, true, 'the muted video plays')
    const [b] = await songs(h, W, 'b')
    const tabs = async () => (await h.win(W)).tabs
    await h.in(W, 'media.toggle')
    await bar(h, W, a, true, 'b paused')
    // the muted video plays for more than a while, and a is muted in the sidebar: nothing is left to hear
    await sleep(3000)
    assert.equal(await h.in(W, 'tab.toggleMute', { id: a }), true)
    await h.js('/songb', `document.querySelector('audio').play().then(() => 1)`)
    await bar(h, W, b, true, 'b plays again')
    await h.in(W, 'media.toggle')
    await bar(h, W, b, false, 'b paused, with only muted tabs playing')
    await sleep(800)
    await bar(h, W, b, false, 'and it stays')
    assert.deepEqual([(await tabs())[a].audible, (await tabs())[m].audible], [true, true], 'the others play on')
    assert.equal(await h.in(W, 'tab.toggleMute', { id: a }), false)
    await bar(h, W, a, true, 'a unmuted')
  })
)

for (const kind of Object.keys(SOUNDS)) {
  await part(`C5 a tab heard without a player in the page is brought (${kind})`, () =>
    run(async (_t, h, W) => {
      await h.open(W, '/front')
      const a = await h.open(W, '/' + kind, { background: true })
      await h.js('/' + kind, 'start().then(() => 1)')
      await heard(h, '/' + kind)
      await bar(h, W, a, true, 'its sound')
      const [b] = await songs(h, W, 'b')
      await h.in(W, 'media.close')
      await bar(h, W, a, true, 'after Stop on b')
      const again = `document.querySelector('audio').play().then(() => 1)`
      await h.js('/songb', again)
      await bar(h, W, b, true, 'b plays again')
      await heard(h, '/songb')
      await h.in(W, 'tab.close', { id: b })
      await bar(h, W, a, true, 'after b closed')
      await sleep(1500)
      await bar(h, W, a, true, 'and later')
    })
  )
}

await part('C6 a tab the engine has said nothing of yet is brought, and a silent one is not', () =>
  run(async (_t, h, W) => {
    const play = (p) => h.js(p, `document.querySelector('audio').play().then(() => 1)`)
    await h.open(W, '/front')
    const a = await h.open(W, '/still', { background: true })
    const [b] = await songs(h, W, 'b')
    // the clock stands still: what starts now has just started
    await h.ev(() => {
      const at = Date.now()
      globalThis.__moved = 0
      Date.now = () => at + globalThis.__moved
    })
    await play('/still')
    await bar(h, W, a, true, 'a starts')
    await h.js('/songb', `document.querySelector('audio').pause(); 1`)
    await until(async () => !(await h.win(W)).tabs[b]?.audible, 'b paused')
    await play('/songb')
    await bar(h, W, b, true, 'b plays again')
    await h.in(W, 'media.close')
    await bar(h, W, a, true, 'a has just started')
    await play('/songb')
    await bar(h, W, b, true, 'b once more')
    await h.ev(() => (globalThis.__moved = 60_000))
    await h.in(W, 'media.close')
    await bar(h, W, null, false, 'a has been silent for a minute')
    // it is heard
    await h.js('/still', `(async () => { const e = document.querySelector('audio'); const a = new Audio('/tone.wav'); a.loop = true; e.after(a); await a.play(); return 1 })()`)
    await bar(h, W, a, true, 'a is heard')
  })
)

await part('C7 a tab that Stop could not silence comes back when the next one is stopped', () =>
  run(async (_t, h, W) => {
    await h.open(W, '/front')
    const a = await h.open(W, '/loose', { background: true })
    const [b] = await songs(h, W, 'b')
    await h.js('/loose', 'start().then(() => 1)')
    await heard(h, '/loose')
    await bar(h, W, a, true, 'its sound')
    await h.in(W, 'media.close')
    await bar(h, W, b, true, 'after Stop on a')
    await h.in(W, 'media.close')
    await bar(h, W, a, true, 'after Stop on b')
    assert.equal(await h.js('/loose', 'player.paused'), false)
  })
)

const marks = (h) => h.ev(() => globalThis.__swyrPipMarks())
const pip = (h, p) => h.js(p, `({ asked: __asked, in: __in && __in.id })`)
/** a tab with a video that plays, in front, with picture-in-picture by itself on; other: a tab to go to */
async function videoTab(t, h, W, p) {
  await h.in(W, 'settings.set', { pipAuto: true })
  const other = await h.open(W, '/other')
  const id = await h.open(W, p)
  await until(async () => (await h.win(W)).tabs[id]?.audible, 'the video plays')
  await until(() => h.js(p, `[...document.querySelectorAll('video')].every((v) => !v.paused && v.readyState > 2)`), 'the frames')
  await sleep(300)
  return { id, other }
}
/** to another tab and back in one go: the page's answer to the first cannot come between */
const thereAndBack = (h, W, other, id) =>
  h.ev((_e, [w, o, i]) => Promise.all([globalThis.__swyr.dispatchIn(w, 'tab.activate', { id: o }), globalThis.__swyr.dispatchIn(w, 'tab.activate', { id: i })]), [W, other, id])

await part('D1 a tab left and shown again at once does not go to picture-in-picture', () =>
  run(async (t, h, W) => {
    const { id, other } = await videoTab(t, h, W, '/loud')
    await thereAndBack(h, W, other, id)
    await sleep(1000)
    assert.equal((await h.win(W)).activeItemId, id)
    assert.deepEqual([await pip(h, '/loud'), await marks(h)], [{ asked: [], in: null }, []], 'back at once')
    await h.in(W, 'tab.activate', { id: other })
    await until(async () => (await marks(h)).includes(id), 'the mark')
    assert.deepEqual(await pip(h, '/loud'), { asked: ['loud'], in: 'loud' }, 'away')
    await h.in(W, 'tab.activate', { id })
    await until(async () => (await pip(h, '/loud')).in === null, 'out of it again')
    assert.deepEqual(await marks(h), [])
  })
)

await part('D2 a tab shown again while its video enters picture-in-picture leaves it', () =>
  run(async (t, h, W) => {
    const { id, other } = await videoTab(t, h, W, '/slow')
    await h.in(W, 'tab.activate', { id: other })
    await until(async () => (await pip(h, '/slow')).asked.length, 'the request')
    await h.in(W, 'tab.activate', { id })
    await sleep(1500)
    assert.deepEqual([await pip(h, '/slow'), await marks(h)], [{ asked: ['loud'], in: null }, []])
  })
)

await part('D3 a muted video, or one with a volume of 0, does not go to picture-in-picture by itself', () =>
  run(async (t, h, W) => {
    const zero = await videoTab(t, h, W, '/zero')
    await h.in(W, 'tab.activate', { id: zero.other })
    await sleep(1200)
    assert.deepEqual([await pip(h, '/zero'), await marks(h)], [{ asked: [], in: null }, []], 'volume 0')
    const { id, other } = await videoTab(t, h, W, '/quiet')
    await h.in(W, 'tab.activate', { id: other })
    await sleep(1200)
    assert.deepEqual([await pip(h, '/quiet'), await marks(h)], [{ asked: [], in: null }, []], 'by itself')
    assert.equal(await h.in(W, 'media.pip', { itemId: id }), true, 'asked for')
    assert.deepEqual([await pip(h, '/quiet'), await marks(h)], [{ asked: ['quiet'], in: 'quiet' }, [id]])
  })
)

server.closeAllConnections?.()
server.close()
assert.deepEqual(failed, [], 'failed steps')
console.log('media178-e2e: all passed')
