// Downloads and Archive All (BUGS.md rows 600 to 605), in hidden launches with temporary profiles and local pages only.
//   D1  an extension's download request is matched to the download it starts (on the profile session, with no page),
//       never to a page's download of the same address
//   D2  one save panel at a time per window: later ones wait, past the limit they are refused; Cancel leaves no file;
//       an extension's folders are made only once its path is the answer
//   D3  a finished download still waiting for its save panel leaves no hidden file behind when swyr quits
//   A1  Archive All with several hung pages checks them together: about one time limit, not one per page
//   A2  a quit while an Archive All question is up, then Stay at the quit: the archive question is asked again
//   P1  a click in a frame from another site whose page is slow to take the focus still lets that frame open a pop-up
//   P2  a click in the top page, then a script focusing a frame from another site: that frame's pop-up is blocked
//   P3  a click in frame A, then a script focusing frame B (another site again): B's pop-up is blocked
//   F1  the page list the soak finder reads names a page nothing live keeps, even one sharing a live tab's process
// MISC5_ONLY=D1[,A2] runs only those parts; every part runs even when an earlier one failed, and the run fails at the
// end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('misc5', 8)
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

const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const m = /^\/file\/([a-z0-9]+)/.exec(url)
  if (m) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="served-${m[1]}.txt"`, 'cache-control': 'no-store' })
    return res.end('file ' + m[1] + '\n')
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
    const archived = await Promise.race([h.ev(() => globalThis.__misc5Archive), sleep(10000).then(() => 'still asking')])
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
