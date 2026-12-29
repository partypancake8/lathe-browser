// What a window shows of a download while its downloads panel is closed (BUGS.md row 2836). Hidden launch with a temporary
// profile and folder, and a local server: a file that is there at once, one that is held open, one whose connection is cut.
//   D1  a small file: at the start the button moves once and shows a ring, the notice names the file; it says "Downloaded",
//       offers the folder, and goes about 4 s after the end; the dot and "1 new" stay until the panel is opened
//   D2  a held file: the ring and the notice show how far it is, or that it is not known; a real click on the notice opens
//       the panel, which takes the notice's place
//   D3  a failed and a cancelled download say so
//   D4  three clicks on one link: three files, one notice, their progress as one
//   D5  another window shows the ring and the dot (the list is shared) and no notice; a private window has a notice of its own
//   D6  with the sidebar hidden the toolbar has the button and the notice, and a click there opens the panel over the page
//   D7  a page in full screen: a message over the page at the start and at the end
//   D8  with a save panel nothing shows until it is answered; cancelled there, nothing shows
//   D9  the notice stays while the pointer is over it
//   D10 with Reduce Motion the button does not move, the ring and the dot show
//   D11 the news region is polite and says the start and the end, not the progress
//   D12 a download retried in another window is that window's from then on: its end shows there, and nothing over the full
//       screen page of the first window; one cancelled in another window's panel says so in its own window
//   D13 the notice's folder button shows that file in its folder, and the dot goes, unless an older one was not looked at;
//       it goes too when Library > Downloads is on
//       screen, not while that tab is in the background
//   D14 with the find bar open and the sidebar hidden, a click on the toolbar's button or notice opens the panel
//   D15 the sidebar a click in the toolbar opened goes with a click on the page, with Escape, and when the pointer leaves it
//   D16 a download that is cut while its save panel is up shows as failed, with a dot
//   D17 a name with characters that turn the reading direction is shown without them, its ending at its end, in the notice,
//       the panel and the Library; the file keeps its name
//   D18 a download that ends right after the panel was closed, so that the window hears of both at once, still gets its notice
// In D1 to D4, D9 and D11 nothing asks for the keyboard's focus and the page has the same bounds after as before; in D5 this is
// looked at from the click on the link to the end of the download, in both windows.
// DLIND_ONLY=D3 runs only that part; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('dlind170', 8)
const only = (process.env.DLIND_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await clean()
    await asked()
    await fn()
    if (QUIET.includes(id)) await still(W)
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 14).join('\n    '))
  }
}

/** the steps in which nothing may ask for the focus, or move the page */
const QUIET = ['D1', 'D2', 'D3', 'D4', 'D9', 'D11']

const HALF = 64 * 1024
const held = []
/** the answers of /flip after its first, and whether /mend still cuts its downloads */
const later = []
let broken = true
const hits = new Map()
const server = http.createServer((req, res) => {
  const [, kind, name = ''] = new URL(req.url, 'http://x').pathname.split('/')
  if (kind === 'page') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>links</title><div id="film">film</div><a id="a">file</a>')
  }
  if (kind === 'favicon.ico') return void (res.writeHead(404), res.end())
  const head = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"` }
  if (kind === 'small') return void (res.writeHead(200, { ...head, 'content-length': 2000 }), res.end(Buffer.alloc(2000, 1)))
  if (kind === 'cut') {
    res.writeHead(200, { ...head, 'content-length': HALF * 2 })
    res.write(Buffer.alloc(HALF, 1))
    return void setTimeout(() => req.socket.destroy(), 100)
  }
  hits.set(req.url, (hits.get(req.url) ?? 0) + 1)
  // a page in place of the file from the second time on
  if (kind === 'flip' && hits.get(req.url) > 1) return void later.push(() => (res.writeHead(200, { 'content-type': 'text/html' }), res.end('<!doctype html><title>Sign in</title>')))
  if (kind === 'mend') {
    // the engine can go on with it where it stopped
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0)
    res.writeHead(from ? 206 : 200, { ...head, 'accept-ranges': 'bytes', etag: '"mend"', 'content-length': HALF * 2 - from, ...(from ? { 'content-range': `bytes ${from}-${HALF * 2 - 1}/${HALF * 2}` } : {}) })
    if (!broken) return void held.push(() => res.end(Buffer.alloc(HALF * 2 - from, 1)))
    res.write(Buffer.alloc(from ? 16 : HALF, 1))
    return void setTimeout(() => req.socket.destroy(), 100)
  }
  // held at its half until release()
  res.writeHead(200, { ...head, ...(kind === 'unknown' ? {} : { 'content-length': HALF * 2 }) })
  res.write(Buffer.alloc(HALF, 1))
  held.push(() => res.end(Buffer.alloc(HALF, 1)))
})
const release = () => held.splice(0).forEach((end) => end())
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

async function until(fn, pred, label, ms = 8000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(40)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last)?.slice(0, 700)}`)
}

const dir = tmpDir('swyr-dlind170-dl-')
const t = await launch({ log: process.env.DLIND_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inWin = (id, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [id, command, payload])
const shell = (id, js) => ev((_e, [i, c]) => globalThis.__swyr.shellEvalIn(i, c), [id, js])
const overlay = (id, js) => ev((_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [id, js])
const list = async () => (await t.state()).downloads

/** what a sidebar (or the toolbar of a window without one) shows of its downloads */
const LOOK = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom } }
  const b = document.querySelector('button[title^="Downloads"]'), n = document.querySelector('[data-download-notice]')
  const ring = b?.querySelector('[data-download-ring]'), icon = b?.querySelector('[data-download-moving]')
  return {
    label: b?.getAttribute('aria-label') ?? b?.title ?? null, title: b?.title ?? null, button: b ? box(b) : null,
    ring: ring?.getAttribute('data-download-ring') ?? null, dot: Boolean(b?.querySelector('[data-download-dot]')),
    moves: icon ? getComputedStyle(icon).animationName : null,
    notice: n ? { state: n.dataset.downloadNotice, name: n.querySelector('[data-download-notice-open]').title, text: n.querySelector('[data-download-text]').textContent, reveal: Boolean(n.querySelector('[data-download-reveal]')), box: box(n), toolbar: Boolean(n.closest('[data-toolbar]')) } : null,
    news: document.querySelector('[data-download-news]')?.textContent ?? null,
    panel: [...document.querySelectorAll('[data-download]')].length,
    kept: document.activeElement === document.body
  }
})()`
const look = (id) => shell(id, LOOK)
/** from here on every different look of a window is kept: a small file's start is over sooner than a test could ask */
const record = (id) =>
  shell(id, `(() => {
    window.__stop?.()
    const seen = (window.__seen = [])
    const take = () => { const s = ${LOOK}; const k = JSON.stringify({ ...s, button: 0, notice: s.notice && { ...s.notice, box: 0 } }); if (seen.at(-1)?.k !== k) seen.push({ k, at: Date.now(), ...s }) }
    const o = new MutationObserver(take)
    o.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    window.__stop = () => o.disconnect()
    take()
    return true
  })()`)
const seen = (id) => shell(id, 'window.__seen')

await t.waitFor((s) => s.windows?.length === 1, 'window')
await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
const W = (await t.state()).windows[0].id
/** opens the page with the link in a window */
async function openPage(id) {
  await inWin(id, 'tab.new', { url: A('/page') })
  await until(() => inPage(id, 'document.title'), (x) => x === 'links', 'the page')
}
/** runs a script in the page a window shows, as after a click */
const inPage = (id, js) =>
  ev(({ BaseWindow }, [i, u, c]) => {
    const v = BaseWindow.fromId(i).contentView.children.find((x) => x.webContents?.getURL() === u)
    return v ? v.webContents.executeJavaScript(c, true) : null
  }, [id, A('/page'), js])
const click = (id, p) => inPage(id, `(() => { const a = document.getElementById('a'); a.href = ${JSON.stringify(p)}; a.click(); return true })()`)
const pageBounds = (id) => ev(({ BaseWindow }, [i, u]) => BaseWindow.fromId(i).contentView.children.find((x) => x.webContents?.getURL() === u)?.getBounds(), [id, A('/page')])
/** a real click (or a move) of the pointer at the middle of an element of the sidebar's page */
async function pointer(id, selector, how = 'click') {
  const r = await shell(id, `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })()`)
  const at = { x: r.x, y: r.y }
  const events = [{ type: 'mouseMove', ...at }]
  if (how === 'click') events.push({ type: 'mouseDown', button: 'left', clickCount: 1, ...at }, { type: 'mouseUp', button: 'left', clickCount: 1, ...at })
  await ev((_e, [i, e]) => globalThis.__swyr.sendInputIn(i, 'shell', e), [id, events])
}
const away = (id) => ev((_e, i) => globalThis.__swyr.sendInputIn(i, 'shell', [{ type: 'mouseMove', x: 500, y: 300 }]), id)

/** nothing under way, the list empty, no panel, no notice */
async function clean() {
  release()
  for (const d of await list()) if (d.state === 'progressing') await t.dispatch('downloads.cancel', { id: d.id })
  // a finished file is still progressing until it is marked: without a save panel a cancel does nothing then, and a clear leaves its row
  await until(list, (l) => l.every((d) => d.state !== 'progressing'), 'nothing under way')
  for (const w of (await t.state()).windows) {
    await inWin(w.id, 'downloads.open', { show: false })
    await inWin(w.id, 'downloads.clear')
    await away(w.id)
  }
  await until(list, (l) => l.length === 0, 'an empty list')
  for (const w of (await t.state()).windows) await until(() => look(w.id), (s) => !s.notice && !s.ring && !s.dot, 'an idle button')
}

await openPage(W)
await ev(({ app, webContents }) => {
  // each call that asks for the keyboard's focus, by the page it is for
  globalThis.__asked = []
  const watch = (wc) => {
    const focus = wc.focus.bind(wc)
    wc.focus = () => (globalThis.__asked.push(wc.getURL()), focus())
  }
  webContents.getAllWebContents().forEach(watch)
  app.on('web-contents-created', (_e, wc) => watch(wc))
})
const asked = () => ev(() => globalThis.__asked.splice(0))
const page0 = await pageBounds(W)
/** since the last look nothing asked for the focus, and the page is where it was */
async function still(id) {
  assert.deepEqual(await asked(), [], 'something asked for the focus')
  if (id === W) assert.deepEqual(await pageBounds(W), page0, 'the page moved')
}
/** a second window; its sidebar is up */
async function second() {
  await inWin(W, 'window.new')
  const id = (await t.waitFor((s) => s.windows.length === 2, 'a second window')).windows.find((w) => w.id !== W).id
  await until(() => look(id).catch(() => null), (s) => s?.label === 'Downloads', 'its sidebar')
  return id
}
/** the message over a window's page, or null */
const message = async (id) => {
  const o = (await t.state()).windows.find((w) => w.id === id).overlay
  return o?.kind === 'toast' ? o.message : null
}
const over = async () => (await t.state()).windows[0].overlay?.kind ?? null
const fullScreen = async (id, on) => {
  await inPage(id, on ? `document.getElementById('film').requestFullscreen().then(() => true)` : 'document.exitFullscreen().then(() => true, () => false)')
  await until(async () => (await t.state()).windows.find((w) => w.id === id).fullscreen, (x) => x === on, `full screen ${on}`)
  await sleep(300)
}
async function hiddenSidebar(fn) {
  await inWin(W, 'sidebar.toggle')
  try {
    await until(() => shell(W, `!document.querySelector('[data-sidebar-root]')`), Boolean, 'no sidebar')
    await fn()
  } finally {
    await inWin(W, 'overlay.close')
    await inWin(W, 'downloads.open', { show: false })
    await inWin(W, 'sidebar.toggle')
    await until(() => shell(W, `Boolean(document.querySelector('[data-sidebar-root]'))`), Boolean, 'the sidebar')
  }
}

try {
  await part('D1', 'a small file: start, end, and the dot until the panel is opened', async () => {
    const idle = await look(W)
    assert.equal(idle.label, 'Downloads')
    await record(W)
    await click(W, '/small/report.pdf')
    const done = await until(() => look(W), (s) => s.notice?.state === 'completed', 'the notice of the finished file')
    assert.deepEqual([done.notice.name, done.notice.text, done.notice.reveal, done.notice.toolbar], ['report.pdf', 'Downloaded', true, false])
    assert.ok(done.notice.box.bottom <= done.button.y + 4, 'the notice is not above the button')
    assert.ok(done.button.y - done.notice.box.bottom <= 16, 'the notice is not near the button')
    const at = (await list())[0]
    const early = await seen(W)
    assert.ok(early.some((s) => s.moves === 'swyr-download-start' && s.ring !== null), 'the button did not move and show a ring: ' + JSON.stringify(early.map((s) => [s.moves, s.ring])))
    await sleep(Math.max(0, at.endedAt + 3300 - Date.now()))
    assert.ok((await look(W)).notice, 'the notice went before its time')
    const later = await until(() => look(W), (s) => !s.notice, 'the notice to go', 3000)
    assert.ok(Date.now() - at.endedAt < 5500, 'the notice stayed too long')
    assert.deepEqual([later.label, later.title, later.dot, later.ring], ['Downloads, 1 new', 'Downloads, 1 new', true, null])
    assert.equal((await seen(W)).filter((s, i, all) => s.moves && !all[i - 1]?.moves).length, 1, 'the button moved more than once')
    await pointer(W, '[data-download-button]')
    const open = await until(() => look(W), (s) => s.panel === 1, 'the panel')
    assert.equal(open.notice, null)
    await until(() => look(W), (s) => !s.dot && s.label === 'Downloads', 'no dot once the panel lists it')
    await pointer(W, '[data-download-button]')
    const closed = await until(() => look(W), (s) => s.panel === 0, 'the panel to close')
    assert.deepEqual([closed.label, closed.dot, closed.notice], ['Downloads', false, null])
  })

  await part('D2', 'a held file: how far it is, and a click on the notice opens the panel', async () => {
    await click(W, '/held/slides.zip')
    const s = await until(() => look(W), (x) => x.ring === '50', 'half of the ring')
    assert.equal(s.label, 'Downloads, 1 in progress')
    assert.deepEqual([s.notice.state, s.notice.name, s.notice.text, s.notice.reveal, s.dot], ['progressing', 'slides.zip', 'Downloading… 50%', false, false])
    await sleep(4500)
    assert.equal((await look(W)).notice?.text, 'Downloading… 50%', 'the notice did not stay while the download runs')
    await pointer(W, '[data-download-notice-open]')
    const open = await until(() => look(W), (x) => x.panel === 1, 'the panel')
    assert.deepEqual([open.notice, open.ring], [null, '50'])
    await inWin(W, 'downloads.open', { show: false })
    await until(() => look(W), (x) => x.notice?.state === 'progressing', 'the notice of the running file again')
    release()
    const end = await until(() => look(W), (x) => x.notice?.state === 'completed', 'the end')
    assert.deepEqual([end.label, end.ring, end.dot], ['Downloads, 1 new', null, true])
    await click(W, '/unknown/stream.bin')
    const u = await until(() => look(W), (x) => x.ring === 'unknown' && /KB/.test(x.notice?.text ?? ''), 'a ring without an end')
    assert.equal(u.label, 'Downloads, 1 in progress, 1 new')
  })

  await part('D3', 'a failed and a cancelled download say so', async () => {
    await click(W, '/cut/broken.zip')
    const s = await until(() => look(W), (x) => x.notice?.state === 'failed', 'the failure', 40000)
    assert.deepEqual([s.notice.name, s.notice.text, s.notice.reveal, s.label, s.dot], ['broken.zip', 'Download failed', false, 'Downloads, 1 new', true])
    await clean()
    await click(W, '/held/stopped.zip')
    await until(() => look(W), (x) => x.ring === '50', 'the running file')
    await inWin(W, 'downloads.cancel', { id: (await list())[0].id })
    const c = await until(() => look(W), (x) => x.notice?.state === 'cancelled', 'the cancel')
    assert.equal(c.notice.text, 'Download cancelled')
  })

  await part('D4', 'three clicks on one link: three files and one notice', async () => {
    for (let i = 1; i <= 3; i++) {
      await click(W, '/held/report.pdf')
      await until(list, (l) => l.length === i && l[0].receivedBytes === HALF, 'download ' + i)
    }
    const s = await until(() => look(W), (x) => x.notice?.name === '3 downloads' && x.ring === '50', 'the notice of three')
    assert.deepEqual([s.notice.text, s.ring, s.label], ['Downloading… 50%', '50', 'Downloads, 3 in progress'])
    held.shift()()
    const one = await until(() => look(W), (x) => x.label === 'Downloads, 2 in progress, 1 new' && x.ring === '66', 'the first end')
    assert.deepEqual([one.notice.name, one.notice.text], ['3 downloads', 'Downloading… 66%'])
    release()
    const end = await until(() => look(W), (x) => x.notice?.state === 'completed', 'the end of all')
    assert.deepEqual([end.notice.name, end.notice.text, end.label], ['3 downloads', 'Downloaded', 'Downloads, 3 new'])
    assert.deepEqual(fs.readdirSync(dir).filter((f) => /^report \(\d\)|^report\.pdf/.test(f) && fs.statSync(`${dir}/${f}`).size === HALF * 2).length, 3)
  })

  await part('D5', 'another window shows no notice; a private one has its own', async () => {
    const B = await second()
    await openPage(B)
    await record(B)
    await asked()
    const theirs = await pageBounds(B)
    const front = async () => (await t.state()).windows.find((w) => w.id === B).activeItemId
    const before = await front()
    await click(W, '/held/one.zip')
    await until(() => look(W), (s) => s.notice?.name === 'one.zip', 'the notice')
    const b = await until(() => look(B), (s) => s.ring === '50', 'the ring in the other window')
    assert.equal(b.label, 'Downloads, 1 in progress')
    release()
    await until(() => look(W), (s) => s.notice?.state === 'completed', 'the end')
    await until(() => look(B), (s) => s.dot, 'the dot in the other window')
    const all = await seen(B)
    assert.ok(all.every((s) => !s.notice && !s.moves && !s.news), 'the other window showed a notice or moved')
    assert.equal(await front(), before)
    await still(W)
    assert.deepEqual(await pageBounds(B), theirs, 'the page of the other window moved')
    await inWin(B, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'one window')
    // a private window: its own notice and dot, nothing of either in the regular one
    await clean()
    await record(W)
    await inWin(W, 'window.newIncognito')
    const P = (await t.waitFor((s) => s.windows.some((w) => w.incognito), 'a private window')).windows.find((w) => w.incognito).id
    await openPage(P)
    await asked()
    const own = await pageBounds(P)
    await click(P, '/small/secret.pdf')
    await until(() => look(P), (s) => s.notice?.name === 'secret.pdf' && s.notice.state === 'completed' && s.dot, 'the notice of the private window')
    assert.ok((await seen(W)).every((s) => !s.notice && !s.ring && !s.dot && s.label === 'Downloads'), 'the regular window showed a private download')
    await still(P)
    assert.deepEqual(await pageBounds(P), own, 'the page of the private window moved')
    assert.deepEqual(await pageBounds(W), page0, 'the page of the regular window moved')
    await sleep(700)
    for (const f of ['state.json', 'state.json.backup']) {
      const file = `${t.userData}/${f}`
      assert.ok(!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('secret.pdf'), `${f} names the private download`)
    }
    await inWin(P, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'one window')
  })

  await part('D11', 'polite news without the progress', async () => {
    await record(W)
    await click(W, '/held/news.zip')
    await until(() => look(W), (s) => s.ring === '50', 'the running file')
    release()
    await until(() => look(W), (s) => s.notice?.state === 'completed', 'the end')
    const all = await seen(W)
    const news = all.map((s) => s.news).filter((n, i, x) => n && n !== x[i - 1])
    assert.deepEqual(news, ['Downloading news.zip', 'news.zip: Downloaded'])
    assert.deepEqual(await shell(W, `(() => { const n = document.querySelector('[data-download-news]'); return [n.getAttribute('role'), n.getAttribute('aria-live'), document.querySelectorAll('[role=alert]').length] })()`), ['status', 'polite', 0])
    assert.ok(all.every((s) => s.kept), 'an element of the sidebar took the focus')
  })

  await part('D9', 'the notice stays while the pointer is over it', async () => {
    await click(W, '/small/hover.pdf')
    await until(() => look(W), (s) => s.notice?.state === 'completed', 'the end')
    await pointer(W, '[data-download-text]', 'move')
    await sleep(5500)
    assert.equal((await look(W)).notice?.name, 'hover.pdf', 'the notice went under the pointer')
    await away(W)
    await until(() => look(W), (s) => !s.notice, 'the notice to go after the pointer', 3000)
  })

  await part('D8', 'a save panel: nothing before its answer, nothing after a cancel', async () => {
    await ev(() => globalThis.__swyr.savePanels(true))
    try {
      await t.dispatch('settings.set', { askDownloadLocation: true })
      await record(W)
      await click(W, '/small/asked.pdf')
      await until(() => ev(() => globalThis.__swyr.savePanels().open.length), (n) => n === 1, 'the save panel')
      await sleep(600)
      const waiting = await look(W)
      assert.deepEqual([waiting.label, waiting.notice, waiting.ring], ['Downloads', null, null])
      await ev(() => globalThis.__swyr.answerSavePanel('save'))
      const s = await until(() => look(W), (x) => x.notice?.state === 'completed', 'the notice after the answer')
      assert.deepEqual([s.notice.name, s.label], ['asked.pdf', 'Downloads, 1 new'])
      assert.ok((await seen(W)).some((x) => x.moves), 'the button did not move')
      await clean()
      await record(W)
      await click(W, '/small/asked.pdf')
      await until(() => ev(() => globalThis.__swyr.savePanels().open.length), (n) => n === 1, 'the second save panel')
      await ev(() => globalThis.__swyr.answerSavePanel(null))
      await until(list, (l) => l[0]?.state === 'cancelled', 'the cancelled row')
      await sleep(400)
      assert.ok((await seen(W)).every((x) => !x.notice && !x.ring && !x.dot), 'a download cancelled in its save panel showed')
    } finally {
      await t.dispatch('settings.set', { askDownloadLocation: false })
      await ev(() => globalThis.__swyr.savePanels(false))
    }
  })

  await part('D6', 'with the sidebar hidden the toolbar has the button and the notice', async () => {
    await inWin(W, 'sidebar.toggle')
    try {
      await until(() => shell(W, `!document.querySelector('[data-sidebar-root]')`), Boolean, 'no sidebar')
      assert.equal((await look(W)).button, null, 'a button with nothing to say')
      const before = await pageBounds(W)
      await click(W, '/held/bar.zip')
      const s = await until(() => look(W), (x) => x.ring === '50' && x.notice, 'the ring in the toolbar')
      assert.deepEqual([s.notice.toolbar, s.notice.name, s.notice.text, s.label], [true, 'bar.zip', 'Downloading… 50%', 'Downloads, 1 in progress'])
      const field = await shell(W, `(() => { const r = document.querySelector('[data-testid="url-field"]').getBoundingClientRect(); return { right: r.right, width: r.width } })()`)
      assert.ok(field.right <= s.notice.box.x && field.width > 200, 'the notice covers the address field: ' + JSON.stringify([field, s.notice.box]))
      assert.ok(s.notice.box.bottom <= 40, 'the notice is not inside the toolbar')
      assert.deepEqual(await pageBounds(W), before, 'the page moved')
      release()
      await until(() => look(W), (x) => x.notice?.state === 'completed', 'the end')
      const late = await until(() => look(W), (x) => !x.notice, 'the notice to go', 6000)
      assert.deepEqual([late.dot, late.label], [true, 'Downloads, 1 new'])
      await pointer(W, '[data-download-button]')
      await until(() => overlay(W, `document.querySelectorAll('[data-download]').length`), (n) => n === 1, 'the panel in the sidebar over the page')
      await until(() => look(W), (x) => x.button === null, 'nothing new once the panel lists it')
      await sleep(500)
      assert.equal((await t.state()).windows[0].overlay?.kind, 'sidebar', 'the sidebar over the page went')
    } finally {
      await inWin(W, 'sidebar.peek', { show: false })
      await inWin(W, 'sidebar.toggle')
      await until(() => shell(W, `Boolean(document.querySelector('[data-sidebar-root]'))`), Boolean, 'the sidebar')
    }
  })

  await part('D7', 'a page in full screen: a message at the start and at the end', async () => {
    await inPage(W, `document.getElementById('film').requestFullscreen().then(() => true)`)
    try {
      await until(async () => (await t.state()).windows[0].fullscreen, Boolean, 'full screen')
      await sleep(300)
      await asked()
      await click(W, '/held/film-with-a-very-long-name-that-does-not-fit-here.zip')
      const start = await until(() => message(W), Boolean, 'the message at the start')
      assert.equal(start, 'Downloading film-with-a-very-lo…oes-not-fit-here.zip')
      release()
      await until(() => message(W), (m) => m === 'Downloaded film-with-a-very-lo…oes-not-fit-here.zip', 'the message at the end')
      assert.equal(await inPage(W, 'Boolean(document.fullscreenElement)'), true, 'the page left full screen')
      assert.deepEqual(await asked(), [], 'something asked for the focus')
      await until(() => message(W), (m) => m === null, 'the message to go', 6000)
    } finally {
      await inPage(W, 'document.exitFullscreen().then(() => true, () => false)')
      await until(async () => (await t.state()).windows[0].fullscreen, (x) => !x, 'no full screen')
    }
    await until(() => look(W), (s) => s.dot, 'the dot once the sidebar is back')
  })

  await part('D12', 'a retried download is of the window where Retry was clicked', async () => {
    const B = await second()
    try {
      await click(W, '/flip/moved.zip')
      await until(() => look(W), (s) => s.ring === '50', 'the running file')
      await inWin(B, 'downloads.open', { show: true })
      await until(() => look(B), (s) => s.panel === 1, 'the panel of the other window')
      await pointer(B, '[title="Cancel"]')
      const c = await until(() => look(W), (s) => s.notice?.state === 'cancelled', 'the cancel in its own window')
      assert.equal(c.notice.name, 'moved.zip')
      await until(() => look(W), (s) => !s.notice, 'the notice to go', 6000)
      await fullScreen(W, true)
      /** Retry in the other window, its panel closed after it, and what `end` does; every message over the first window's page */
      const retry = async (end) => {
        await inWin(B, 'downloads.open', { show: true })
        await until(() => shell(B, `document.querySelectorAll('[data-download-retry]').length`), (n) => n === 1, 'Retry')
        // (what is left of the first request is not counted)
        held.length = 0
        await pointer(B, '[data-download-retry]')
        await until(() => later.length + held.length, (n) => n === 1, 'the second request')
        await inWin(B, 'downloads.open', { show: false })
        await until(() => look(B), (s) => s.panel === 0, 'its panel closed')
        await end()
        const told = []
        for (const t0 = Date.now(); Date.now() - t0 < 2000; await sleep(60)) told.push(await message(W))
        return told.filter(Boolean)
      }
      assert.deepEqual(await retry(() => later.shift()()), [], 'the first window showed a message')
      const f = await look(B)
      assert.deepEqual([f.notice?.name, f.notice?.text], ['moved.zip', 'Download failed'])
      // one the engine goes on with
      await inWin(B, 'downloads.clear')
      broken = true
      await click(W, '/mend/mended.zip')
      await until(() => message(W), (m) => m === 'Download failed: mended.zip', 'the message of its own window', 40000)
      await until(() => message(W), (m) => m === null, 'the message to go', 6000)
      broken = false
      assert.deepEqual(await retry(release), [], 'the first window showed a message')
      const g = await look(B)
      assert.deepEqual([g.notice?.name, g.notice?.text], ['mended.zip', 'Downloaded'])
      await fullScreen(W, false)
      // what the first window said of a download goes with that Retry, though the pointer is over it
      for (const [path, state] of [['/flip/again.zip', 'cancelled'], ['/mend/on.zip', 'failed']]) {
        await inWin(B, 'downloads.clear')
        broken = true
        await click(W, path)
        if (state === 'cancelled') {
          await until(() => look(W), (s) => s.ring === '50', 'the running file')
          await t.dispatch('downloads.cancel', { id: (await list())[0].id })
        }
        await until(() => look(W), (s) => s.notice?.state === state, `${state} in its own window`, 40000)
        await pointer(W, '[data-download-text]', 'move')
        broken = false
        await retry(async () => {
          await until(() => look(W), (s) => !s.notice, 'the notice of the first window to go', 1500)
          later.splice(0).forEach((end) => end())
          release()
        })
        await away(W)
        await until(async () => (await list()).every((d) => d.state !== 'progressing'), Boolean, 'the end')
      }
    } finally {
      broken = true
      await fullScreen(W, false)
      await inWin(B, 'window.close')
      await t.waitFor((s) => s.windows.length === 1, 'one window')
    }
  })

  await part('D18', 'a download that ends right after the panel was closed still gets its notice', async () => {
    await click(W, '/held/late.zip')
    await until(() => look(W), (s) => s.ring === '50', 'the running file')
    await inWin(W, 'downloads.open', { show: true })
    await until(() => look(W), (s) => s.panel === 1 && !s.notice, 'the panel')
    const id = (await list())[0].id
    // both in one step of the app: the windows are told of changes in batches, and these two are in one
    await ev((_e, [w, d]) => {
      void globalThis.__swyr.dispatchIn(w, 'downloads.open', { show: false })
      void globalThis.__swyr.dispatchIn(w, 'downloads.cancel', { id: d })
    }, [W, id])
    const s = await until(() => look(W), (x) => x.panel === 0 && x.notice, 'the notice', 3000)
    assert.deepEqual([s.notice.name, s.notice.text], ['late.zip', 'Download cancelled'])
  })

  await part('D13', 'the folder button of the notice, and the Library, clear the dot', async () => {
    await click(W, '/small/shown.pdf')
    const s = await until(() => look(W), (x) => x.notice?.state === 'completed' && x.dot, 'the end')
    assert.equal(s.label, 'Downloads, 1 new')
    assert.equal(await shell(W, `document.querySelector('[data-download-reveal]').title`), 'Show in Finder')
    const log = () => ev(() => globalThis.__swyr.shellLog())
    const before = (await log()).length
    await pointer(W, '[data-download-reveal]')
    const now = await until(log, (l) => l.length > before, 'the file to be shown')
    assert.deepEqual(now.slice(before), [{ action: 'reveal', path: (await list()).find((d) => d.filename.startsWith('shown')).path }])
    await until(() => look(W), (x) => !x.dot && x.label === 'Downloads', 'no dot')
    await clean()
    // with an older one that was not looked at: that one stays new
    await click(W, '/small/older.pdf')
    await until(() => look(W), (x) => x.dot && !x.notice, 'the notice of the older one to go')
    await click(W, '/small/newer.pdf')
    await until(() => look(W), (x) => x.notice?.name === 'newer.pdf' && x.notice.state === 'completed' && x.label === 'Downloads, 2 new', 'two new')
    await pointer(W, '[data-download-reveal]')
    await until(() => look(W), (x) => x.dot && x.label === 'Downloads, 1 new', 'the older one still new')
    await clean()
    // the Library in a tab in the background, then in front
    const page = (await t.state()).windows[0].activeItemId
    await inWin(W, 'library.open', { section: 'downloads' })
    await until(async () => (await t.state()).windows[0].activeItemId, (x) => x !== page, 'the Library')
    const library = (await t.state()).windows[0].activeItemId
    const inLibrary = () => ev(async ({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://library'))
      return wc ? wc.executeJavaScript(`document.querySelectorAll('[data-library="downloads"] [data-download]').length`) : 0
    })
    try {
      await inWin(W, 'tab.activate', { id: page })
      await until(async () => (await t.state()).windows[0].activeItemId, (x) => x === page, 'the page')
      await click(W, '/small/listed.pdf')
      await until(() => look(W), (x) => x.dot, 'the dot')
      await until(inLibrary, (n) => n === 1, 'its row in the Library')
      await sleep(1500)
      assert.equal((await look(W)).dot, true, 'a tab in the background cleared the dot')
      await inWin(W, 'tab.activate', { id: library })
      await until(() => look(W), (x) => !x.dot, 'no dot once the Library is on screen')
    } finally {
      await inWin(W, 'tab.activate', { id: page })
      await inWin(W, 'tab.close', { id: library })
    }
  })

  await part('D14', 'the toolbar opens the panel with the find bar open', () =>
    hiddenSidebar(async () => {
      for (const what of ['[data-download-notice-open]', '[data-download-button]']) {
        await clean()
        await click(W, '/small/found.pdf')
        await until(() => look(W), (s) => s.notice?.state === 'completed', 'the notice')
        await inWin(W, 'find.open')
        await until(over, (k) => k === 'find', 'the find bar')
        await pointer(W, what)
        await until(over, (k) => k === 'sidebar', `the sidebar after a click on ${what}`)
        await until(() => overlay(W, `document.querySelectorAll('[data-download]').length`), (n) => n === 1, 'the panel')
        await inWin(W, 'overlay.close')
      }
    })
  )

  await part('D15', 'the sidebar opened from the toolbar goes with a click on the page, Escape, or the pointer', () =>
    hiddenSidebar(async () => {
      const open = async () => {
        await clean()
        await click(W, '/small/away.pdf')
        await until(() => look(W), (s) => s.notice?.state === 'completed', 'the notice')
        await pointer(W, '[data-download-button]')
        await until(() => overlay(W, `document.querySelectorAll('[data-download]').length`), (n) => n === 1, 'the panel')
        await until(() => look(W), (s) => s.button === null, 'no button in the toolbar')
        await sleep(400)
        assert.equal(await over(), 'sidebar', 'it did not stay')
      }
      const send = (which, events) => ev((_e, [i, w, e]) => globalThis.__swyr.sendInputIn(i, w, e), [W, which, events])
      const at = { x: 600, y: 400 }
      await open()
      await send('page', [{ type: 'mouseDown', button: 'left', clickCount: 1, ...at }, { type: 'mouseUp', button: 'left', clickCount: 1, ...at }])
      await until(over, (k) => k === null, 'it to go with a click on the page', 3000)
      for (const which of ['page', 'shell']) {
        await open()
        await send(which, [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }])
        await until(over, (k) => k === null, `it to go with Escape in the ${which}`, 3000)
      }
      await open()
      await overlay(W, `document.documentElement.dispatchEvent(new MouseEvent('mousemove')), document.documentElement.dispatchEvent(new MouseEvent('mouseleave')), true`)
      await until(over, (k) => k === null, 'it to go when the pointer left it', 3000)
    })
  )

  await part('D16', 'cut while its save panel is up: failed, and a dot', async () => {
    await ev(() => globalThis.__swyr.savePanels(true))
    try {
      await t.dispatch('settings.set', { askDownloadLocation: true })
      broken = true
      await click(W, '/mend/waiting.zip')
      await until(() => ev(() => globalThis.__swyr.savePanels().open.length), (n) => n === 1, 'the save panel')
      const s = await until(() => look(W), (x) => x.dot && x.notice?.state === 'failed', 'the dot', 40000)
      assert.deepEqual([s.label, s.notice.name], ['Downloads, 1 new', 'waiting.zip'])
      assert.equal(await ev(() => globalThis.__swyr.savePanels().open.length), 1, 'the save panel went')
      await ev(() => globalThis.__swyr.answerSavePanel(null))
      await until(() => look(W), (x) => !x.dot, 'no dot after the cancel')
    } finally {
      if (await ev(() => globalThis.__swyr.savePanels().open.length)) await ev(() => globalThis.__swyr.answerSavePanel(null))
      await t.dispatch('settings.set', { askDownloadLocation: false })
      await ev(() => globalThis.__swyr.savePanels(false))
    }
  })

  await part('D17', 'a name that turns the reading direction keeps its ending at its end', async () => {
    /** the characters of a text as they are seen, from left to right */
    const read = (selector) => `(() => {
        const out = [], walk = document.createTreeWalker(document.querySelector(${JSON.stringify(selector)}), NodeFilter.SHOW_TEXT)
        for (let n; (n = walk.nextNode()); ) for (let i = 0; i < n.length; i++) {
          const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 1)
          const b = r.getBoundingClientRect(); if (b.width > 0.5) out.push([b.x, n.data[i]])
        }
        return out.sort((a, b) => a[0] - b[0]).map((x) => x[1]).join('')
      })()`
    const inLibrary = (code) => ev(({ webContents }, c) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://library'))?.executeJavaScript(c), code)
    const row = '[data-library="downloads"] [data-download] .truncate'
    const page = (await t.state()).windows[0].activeItemId
    const wrong = []
    await ev(() => globalThis.__swyr.savePanels(true))
    try {
      await t.dispatch('settings.set', { askDownloadLocation: true })
      // one that turns; one that first closes an isolation that is not its own; every character of the kind
      const turns = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061c'
      for (const name of ['report\u202efdp.command', 'report\u2069\u202efdp.command', `report${turns}\u2069\u202efdp.comm\u202eand`]) {
        await click(W, '/small/turned.bin')
        await until(() => ev(() => globalThis.__swyr.savePanels().open.length), (n) => n === 1, 'the save panel')
        await ev((_e, p) => globalThis.__swyr.answerSavePanel(p), `${dir}/${name}`)
        await until(() => look(W), (s) => s.notice?.state === 'completed', 'the notice')
        // the file and the list keep the name as it is
        assert.equal((await list())[0].filename, name)
        assert.ok(fs.readdirSync(dir).includes(name), 'the file has another name')
        const s = await look(W)
        const got = { notice: await shell(W, read('[data-download-notice-open] > span')), tooltip: s.notice.name, news: s.news }
        await inWin(W, 'downloads.open', { show: true })
        await until(() => look(W), (x) => x.panel === 1, 'the panel')
        got.panel = await shell(W, read('[data-download-open] > div'))
        // in the Library, where the name is one line of text too
        await inWin(W, 'library.open', { section: 'downloads' })
        const library = await until(async () => (await t.state()).windows[0].activeItemId, (x) => x !== page, 'the Library')
        try {
          await until(() => inLibrary(`document.querySelectorAll('${row}').length`), (n) => n > 0, 'its row in the Library')
          got.library = await inLibrary(read(row))
          got.text = await inLibrary(`document.querySelector('${row}').innerText`)
        } finally {
          await inWin(W, 'tab.activate', { id: page })
          await inWin(W, 'tab.close', { id: library })
        }
        const plain = 'reportfdp.command'
        for (const [where, is] of Object.entries(got)) if (is !== (where === 'news' ? `${plain}: Downloaded` : plain)) wrong.push(`${JSON.stringify(escape(name))} in the ${where}: ${JSON.stringify(escape(is))}`)
        await clean()
      }
      assert.deepEqual(wrong, [])
    } finally {
      await t.dispatch('settings.set', { askDownloadLocation: false })
      await ev(() => globalThis.__swyr.savePanels(false))
    }
  })

  await part('D10', 'with Reduce Motion the button does not move', async () => {
    await ev(async ({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell'))
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    })
    await record(W)
    await click(W, '/held/calm.zip')
    const s = await until(() => look(W), (x) => x.ring === '50' && x.notice, 'the ring')
    assert.equal(s.label, 'Downloads, 1 in progress')
    release()
    await until(() => look(W), (x) => x.dot && x.notice?.state === 'completed', 'the dot')
    const moves = (await seen(W)).map((x) => x.moves).filter(Boolean)
    assert.ok(moves.length > 0 && moves.every((m) => m === 'none'), 'the button moved: ' + JSON.stringify(moves))
  })
} finally {
  release()
  await t.close().catch((err) => {
    failed.push('close')
    console.log(String(err))
  })
  server.closeAllConnections()
  server.close()
}
if (failed.length) {
  console.log(`\ndlind170 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('dlind170-e2e: all passed')
process.exit(0)
