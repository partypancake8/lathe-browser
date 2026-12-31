// Data loss and privacy faults in state, windows and tabs (BUGS.md rows 300 to 308), each checked in hidden launches
// with temporary profiles and local pages only.
//   K1  a note or canvas edit made just before Quit (inside the save delay) is kept, and so is the last page visited
//   K2  Quit, then Stay on a later page: every page asked before it is still open with what was typed in it
//   K3  closing a window asks its pages that want to stay, as closing a tab does; Stay keeps the window (also a page
//       that asks only on the engine's own trusted event, as libraries do)
//   K4  a damaged state.json loses only its bad entries: profile ids are kept, a leftover temp file or the backup of the
//       last good file is used when nothing can be read, and the damaged file is kept as .corrupt-<time>
//       (unless it holds private-window entries that cannot be taken out, row 1620)
//       Settings of another shape are left out, the app starts with a window and the good backup stays (row 2985)
//   K5  notes and canvases of a private window are seen only by that window, are gone when it closes and never on disk
//   K6  tabs closed in a private window are listed and changed only there; a private window's archive page lists and
//       clears only its own
//   K7  a history file that cannot be read or parsed is kept, never overwritten as if it were empty
//   K8  a steady stream of changes is still saved within a few seconds; a failed state write is tried again by itself
//   K9  a failed note write is tried again by itself
// CORE_ONLY=K1[,K4] runs only those items; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir as harnessTmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('core-dataloss', 14)
const only = (process.env.CORE_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('core-dataloss:', name)
  try {
    await fn()
    console.log('core-dataloss: PASS', name)
  } catch (err) {
    console.log('core-dataloss: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/hostile'))
    return res.end(`<!doctype html><title>Hostile</title><input id="f" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  // the usual library pattern: it asks only on the engine's own (trusted) event
  if (req.url.startsWith('/trusted'))
    return res.end(`<!doctype html><title>Trusted</title><input id="f" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { if (e.isTrusted) e.returnValue = 'unsaved' })</script>`)
  if (req.url.startsWith('/form'))
    return res.end(`<!doctype html><title>Form</title><input id="f" style="display:block;width:400px;height:80px">`)
  if (req.url.startsWith('/ticker'))
    return res.end(`<!doctype html><title>tick-0</title><script>let n = 0; setInterval(() => { document.title = 'tick-' + ++n }, 150)</script>`)
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const tmpDir = (tag) => harnessTmpDir(`swyr-core-${tag}-`)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

/** helpers bound to one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    dispatchIn: (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload }),
    /** the id of the first live webContents whose URL starts with prefix */
    find: (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix),
    async waitContents(prefix, ms = 15000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const id = await h.find(prefix)
        if (id) return id
        await sleep(150)
      }
      throw new Error('no page for ' + prefix)
    },
    js: (wcId, code) => ev(({ webContents }, [id, c]) => webContents.fromId(id)?.executeJavaScript(c, true) ?? null, [wcId, code]),
    alive: (wcId) => ev(({ webContents }, id) => Boolean(webContents.fromId(id) && !webContents.fromId(id).isDestroyed()), wcId),
    async until(fn, pred, label, ms = 10000) {
      const t0 = Date.now()
      let last
      while (Date.now() - t0 < ms) {
        last = await fn()
        if (pred(last)) return last
        await sleep(150)
      }
      throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
    },
    exited(ms) {
      return new Promise((resolve) => {
        const p = t.app.process()
        if (p.exitCode !== null || p.signalCode !== null) return resolve(true)
        const timer = setTimeout(() => resolve(false), ms)
        p.once('exit', () => {
          clearTimeout(timer)
          resolve(true)
        })
      })
    },
    /** a mouse click in a window's page (counts as the person acting in it) */
    click: (windowId, x = 60, y = 30) =>
      ev((_e, [w, cx, cy]) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 }]), [windowId, x, y])
  }
  return h
}

// ===================================================================================== K1: edits just before Quit
async function quitRightAfter(t, h, wcId, act) {
  // the edit and the quit in one go: the quit starts about 20 ms after the last input event
  const ms = await h.ev(async ({ app, webContents }, [id, action]) => {
    const wc = webContents.fromId(id)
    const t0 = Date.now()
    if (action === 'type') for (const c of 'zq7') wc.sendInputEvent({ type: 'char', keyCode: c })
    else {
      wc.sendInputEvent({ type: 'mouseDown', x: 300, y: 300, button: 'left', clickCount: 1 })
      for (let k = 1; k <= 10; k++) wc.sendInputEvent({ type: 'mouseMove', x: 300 + k * 15, y: 300 + k * 12, button: 'left', modifiers: ['leftButtonDown'] })
      wc.sendInputEvent({ type: 'mouseUp', x: 450, y: 420, button: 'left', clickCount: 1 })
    }
    await new Promise((r) => setTimeout(r, 20))
    setTimeout(() => app.quit(), 0)
    return Date.now() - t0
  }, [wcId, act])
  assert.ok(ms < 100, `the quit started ${ms} ms after the edit`)
  assert.equal(await h.exited(20000), true, 'the app did not quit')
}

if (want('K1')) {
  await part('K1 a note keystroke made right before Quit is kept after relaunch', async () => {
    const userData = tmpDir('k1n')
    let t = await launch({ userData })
    let h = bind(t)
    let gone = false
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const itemId = await t.dispatch('note.new', {})
      const url = (await t.state()).items.find((i) => i.id === itemId).url
      const docId = url.split('/').pop()
      const wcId = await h.waitContents(url)
      await h.until(() => h.js(wcId, '!!document.querySelector(".ProseMirror")'), Boolean, 'the editor')
      await h.js(wcId, 'document.querySelector(".ProseMirror").focus()')
      await h.ev(({ webContents }, id) => { for (const c of 'abc') webContents.fromId(id).sendInputEvent({ type: 'char', keyCode: c }) }, wcId)
      // the first keystrokes are saved the ordinary way (the page and the store wait a moment)
      await h.until(() => t.dispatch('note.get', { docId }), (d) => d?.markdown === 'abc', 'the first keystrokes saved')
      await sleep(800)
      await quitRightAfter(t, h, wcId, 'type')
      gone = true
      const disk = readJson(path.join(userData, 'documents', `${docId}.json`))
      t = await launch({ userData })
      gone = false
      h = bind(t)
      await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
      const after = await t.dispatch('note.get', { docId })
      console.log('note on disk after quit:', JSON.stringify(disk.markdown), 'after relaunch:', JSON.stringify(after?.markdown))
      assert.equal(after?.markdown, 'abczq7', 'the keystrokes typed right before Quit were lost')
    } finally {
      if (!gone) await t.close()
    }
  })

  await part('K1 a canvas stroke made right before Quit is kept after relaunch', async () => {
    const userData = tmpDir('k1c')
    let t = await launch({ userData })
    let h = bind(t)
    let gone = false
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const itemId = await t.dispatch('canvas.new', {})
      const url = (await t.state()).items.find((i) => i.id === itemId).url
      const docId = url.split('/').pop()
      const wcId = await h.waitContents(url)
      await h.until(() => h.js(wcId, '!!document.querySelector(".excalidraw canvas")'), Boolean, 'the board')
      await sleep(1500)
      // the board gets keyboard focus, then the rectangle tool
      await h.ev(({ webContents }, id) => {
        const wc = webContents.fromId(id)
        wc.sendInputEvent({ type: 'mouseDown', x: 600, y: 500, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'mouseUp', x: 600, y: 500, button: 'left', clickCount: 1 })
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'R' })
        wc.sendInputEvent({ type: 'char', keyCode: 'r' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'R' })
      }, wcId)
      await sleep(1200)
      assert.deepEqual(await t.dispatch('canvas.getElements', { docId }), [], 'the board starts empty')
      await quitRightAfter(t, h, wcId, 'draw')
      gone = true
      t = await launch({ userData })
      gone = false
      h = bind(t)
      await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
      const els = (await t.dispatch('canvas.getElements', { docId })) ?? []
      console.log('canvas after relaunch:', JSON.stringify(els.map((e) => e.type)))
      assert.ok(els.some((e) => e.type === 'rectangle' && !e.isDeleted), 'the rectangle drawn right before Quit was lost')
    } finally {
      if (!gone) await t.close()
    }
  })

  await part('K1 the page visited right before Quit is in the history after relaunch', async () => {
    const userData = tmpDir('k1h')
    const t = await launch({ userData })
    const h = bind(t)
    let gone = false
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const profileId = s0.profiles[0].id
      await t.dispatch('tab.new', { url: A('/k1-first') })
      await t.waitFor((s) => s.items.some((i) => i.url === A('/k1-first') && i.title === 'k1first'), 'first page')
      await sleep(1200)
      // a navigation, then Quit the moment it commits
      await h.ev(({ app, webContents }, url) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL().includes('/k1-first'))
        wc.once('did-navigate', () => setTimeout(() => app.quit(), 0))
        void wc.loadURL(url)
      }, A('/k1-last'))
      assert.equal(await h.exited(20000), true, 'the app did not quit')
      gone = true
      const visits = readJson(path.join(userData, 'history', `${profileId}.json`))
      console.log('history urls:', JSON.stringify(visits.map((v) => v.url.replace(/^.*\//, ''))))
      assert.ok(visits.some((v) => v.url === A('/k1-last')), 'the page visited right before Quit is not in the history')
    } finally {
      if (!gone) await t.close()
    }
  })
}

// ===================================================================================== K2: Quit, then Stay
if (want('K2')) {
  await part('K2 Stay on a later page during Quit leaves every page open with what was typed', async () => {
    const t = await launch({})
    const h = bind(t)
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const win = s0.windows[0].id
      // B asks to stay; A is a plain form the person typed into, the tab in front (asked first)
      await t.dispatch('tab.new', { url: A('/hostile?k2') })
      await t.waitFor((s) => s.items.some((i) => i.title === 'Hostile'), 'hostile page')
      await sleep(500)
      await h.click(win)
      await sleep(300)
      await t.dispatch('tab.new', { url: A('/form?k2') })
      const formItem = (await t.waitFor((s) => s.items.some((i) => i.title === 'Form'), 'form page')).items.find((i) => i.title === 'Form')
      await sleep(500)
      const formWc = await h.waitContents(A('/form?k2'))
      const hostileWc = await h.waitContents(A('/hostile?k2'))
      await h.click(win, 100, 40)
      await sleep(200)
      await h.js(formWc, 'document.getElementById("f").focus()')
      await h.ev(({ webContents }, id) => { for (const c of 'draft') webContents.fromId(id).sendInputEvent({ type: 'char', keyCode: c }) }, formWc)
      await h.until(() => h.js(formWc, 'document.getElementById("f").value'), (v) => v === 'draft', 'typed text')
      const n0 = (await h.ev(() => globalThis.__swyr.leaveLog())).length
      await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await h.ev(({ app }) => void setTimeout(() => app.quit(), 0))
      await h.until(() => h.ev(() => globalThis.__swyr.leaveLog()), (l) => l.slice(n0).some((x) => x.asked), 'the leave question')
      await sleep(2500)
      assert.equal(await h.exited(10), false, 'the app quit after Stay')
      assert.equal(await h.alive(hostileWc), true, 'the page that asked to stay is gone')
      assert.equal(await h.alive(formWc), true, 'the form page asked before the Stay was closed although the quit was called off')
      assert.equal(await h.js(formWc, 'document.getElementById("f").value'), 'draft', 'the typed text is gone')
      const s1 = await t.state()
      assert.ok(s1.items.some((i) => i.id === formItem.id), 'the form tab is gone')
      assert.ok(s1.windows[0].loaded.includes(formItem.id), 'the form tab is no longer loaded')
    } finally {
      await t.close()
    }
  })
}

// ===================================================================================== K3: closing a window asks
if (want('K3')) {
  await part('K3 closing a window asks its page that wants to stay; Stay keeps the window, Leave closes it', async () => {
    const t = await launch({})
    const h = bind(t)
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const first = s0.windows[0].id
      await t.dispatch('window.new')
      const second = (await t.waitFor((s) => s.windows.length === 2, 'two windows')).windows.find((w) => w.id !== first).id
      const tid = await h.dispatchIn(second, 'tab.new', { url: A('/hostile?k3') })
      await t.waitFor((s) => s.items.find((i) => i.id === tid)?.title === 'Hostile', 'hostile page')
      await sleep(600)
      await h.click(second, 50, 30)
      await sleep(300)
      const wc = await h.waitContents(A('/hostile?k3'))
      const log0 = (await h.ev(() => globalThis.__swyr.leaveLog())).length
      // the close-window command, Stay
      await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await h.dispatchIn(second, 'window.close')
      await sleep(1500)
      let s = await t.state()
      const asked = (await h.ev(() => globalThis.__swyr.leaveLog())).slice(log0)
      console.log('asked on window close:', JSON.stringify(asked.map((x) => ({ asked: x.asked, leave: x.leave, why: x.why }))))
      assert.equal(s.windows.length, 2, 'the window closed without asking its page')
      assert.equal(asked.filter((x) => x.asked).length, 1, 'the page was not asked once')
      assert.equal(await h.alive(wc), true, 'the page is gone after Stay')
      // the close button (BaseWindow.close), Stay again
      await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), second)
      await sleep(1500)
      s = await t.state()
      assert.equal(s.windows.length, 2, 'the close button closed the window without asking')
      // Leave: the window closes
      await h.ev(() => globalThis.__swyr.leaveAnswers(['leave']))
      await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), second)
      await t.waitFor((x) => x.windows.length === 1, 'the window closed after Leave', 8000)
      // a window with nothing to ask closes at once
      await t.dispatch('window.new')
      const third = (await t.waitFor((x) => x.windows.length === 2, 'third window')).windows.find((w) => w.id !== first).id
      await h.dispatchIn(third, 'window.close')
      await t.waitFor((x) => x.windows.length === 1, 'a window with nothing to ask closed', 5000)
    } finally {
      await t.close()
    }
  })
}

if (want('K3')) {
  await part('K3 a page that asks only on a trusted beforeunload is asked on window close and on Quit, and keeps its text', async () => {
    const t = await launch({})
    const h = bind(t)
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const first = s0.windows[0].id
      await t.dispatch('window.new')
      const second = (await t.waitFor((s) => s.windows.length === 2, 'two windows')).windows.find((w) => w.id !== first).id
      const tid = await h.dispatchIn(second, 'tab.new', { url: A('/trusted?k3') })
      await t.waitFor((s) => s.items.find((i) => i.id === tid)?.title === 'Trusted', 'trusted page')
      await sleep(600)
      const wc = await h.waitContents(A('/trusted?k3'))
      await h.click(second, 50, 30)
      await h.js(wc, 'document.getElementById("f").focus()')
      await h.ev(({ webContents }, id) => { for (const c of 'work') webContents.fromId(id).sendInputEvent({ type: 'char', keyCode: c }) }, wc)
      await h.until(() => h.js(wc, 'document.getElementById("f").value'), (v) => v === 'work', 'typed text')
      const log0 = (await h.ev(() => globalThis.__swyr.leaveLog())).length
      await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await h.dispatchIn(second, 'window.close')
      await sleep(1500)
      const asked = (await h.ev(() => globalThis.__swyr.leaveLog())).slice(log0).filter((x) => x.asked)
      assert.equal((await t.state()).windows.length, 2, 'the window closed without asking the page')
      assert.equal(asked.length, 1, 'the page was not asked once: ' + JSON.stringify(asked))
      assert.equal(await h.js(wc, 'document.getElementById("f").value'), 'work', 'the typed text is gone after Stay')
      // Quit, Stay: nothing closes
      await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
      await h.ev(({ app }) => void setTimeout(() => app.quit(), 0))
      await h.until(() => h.ev(() => globalThis.__swyr.leaveLog()), (l) => l.slice(log0).filter((x) => x.asked).length >= 2, 'the quit question')
      await sleep(2000)
      assert.equal(await h.exited(10), false, 'the app quit after Stay')
      assert.equal(await h.js(wc, 'document.getElementById("f").value'), 'work', 'the typed text is gone after the quit was called off')
      // the page was never unloaded or navigated by the checks
      assert.equal(await h.js(wc, 'location.href'), A('/trusted?k3'))
    } finally {
      await t.close()
    }
  })
}

// ===================================================================================== K4: damaged state.json
if (want('K4')) {
  // a good profile: one window, one tab, written by swyr itself
  const goodDir = tmpDir('k4good')
  let GOOD
  {
    const t = await launch({ userData: goodDir })
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      await t.dispatch('tab.new', { url: A('/k4-keep') })
      await t.waitFor((s) => s.items.some((i) => i.url === A('/k4-keep') && i.title === 'k4keep'), 'k4 tab')
      await sleep(1000)
    } finally {
      await t.close()
    }
    GOOD = readJson(path.join(goodDir, 'state.json'))
  }
  const P = GOOD.profiles[0].id
  const SPACE = GOOD.spaces[0].id
  const ITEM = GOOD.items.find((i) => i.url === A('/k4-keep')).id
  const corruptCopies = (dir) => fs.readdirSync(dir).filter((f) => f.startsWith('state.json.corrupt-'))
  /** launch on a profile folder holding these files; returns the state swyr loaded */
  async function loadWith(files) {
    const dir = tmpDir('k4')
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
    const t = await launch({ userData: dir })
    try {
      const s = await t.waitFor((x) => x.windows?.length >= 1, 'window', 20000)
      await sleep(500)
      return { s, dir }
    } finally {
      await t.close()
    }
  }
  const kept = (s, label) => {
    assert.ok(s.profiles.some((p) => p.id === P), `${label}: the profile id changed (logins orphaned): ${JSON.stringify(s.profiles.map((p) => p.id))}`)
    assert.ok(s.items.some((i) => i.id === ITEM), `${label}: the saved tab is gone`)
  }

  await part('K4 a state.json that is null: the leftover temp file is used and the damaged file kept', async () => {
    const { s, dir } = await loadWith({ 'state.json': 'null', 'state.json.tmp': GOOD })
    kept(s, 'null file')
    const copies = corruptCopies(dir)
    assert.ok(copies.length >= 1, 'no .corrupt copy of the damaged file')
    assert.ok(copies.some((f) => fs.readFileSync(path.join(dir, f), 'utf8') === 'null'), 'the .corrupt copy is not the damaged file')
  })

  await part('K4 null entries in profiles, spaces, items and archive: only those are dropped', async () => {
    const bad = { ...GOOD, profiles: [null, ...GOOD.profiles], spaces: [null, ...GOOD.spaces, 7], items: [null, ...GOOD.items, 'x'], archive: [null, { id: 'a1' }] }
    const { s, dir } = await loadWith({ 'state.json': bad })
    kept(s, 'null entries')
    assert.ok(s.spaces.some((x) => x.id === SPACE), 'the space is gone')
    assert.ok(s.profiles.every((p) => p && typeof p.id === 'string'), 'a bad profile entry is left')
    assert.ok(s.spaces.every((x) => x && typeof x.id === 'string'), 'a bad space entry is left')
    assert.ok(s.archive.every((a) => a && a.item && typeof a.item.id === 'string'), 'a bad archive entry is left')
    assert.ok(corruptCopies(dir).length >= 1, 'the file that needed repair is not kept as .corrupt')
  })

  await part('K4 a state.json with no profiles array keeps the profile id its spaces and tabs name', async () => {
    const bad = { ...GOOD }
    delete bad.profiles
    const { s } = await loadWith({ 'state.json': bad })
    kept(s, 'no profiles')
    assert.ok(s.spaces.some((x) => x.id === SPACE && x.profileId === P), 'the space lost its profile')
  })

  await part('K4 a state.json with no spaces array keeps the profile and its tabs', async () => {
    const bad = { ...GOOD }
    delete bad.spaces
    const { s } = await loadWith({ 'state.json': bad })
    kept(s, 'no spaces')
  })

  await part('K4 a truncated state.json: the backup of the last good file is used', async () => {
    const dir = tmpDir('k4bak')
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(GOOD))
    // a launch that loads the good file (and keeps a backup of it)
    let t = await launch({ userData: dir })
    try {
      await t.waitFor((x) => x.windows?.length >= 1, 'window', 20000)
      await sleep(500)
    } finally {
      await t.close()
    }
    const text = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
    const broken = text.slice(0, Math.floor(text.length / 2))
    fs.writeFileSync(path.join(dir, 'state.json'), broken)
    t = await launch({ userData: dir })
    let s
    try {
      s = await t.waitFor((x) => x.windows?.length >= 1, 'window', 20000)
    } finally {
      await t.close()
    }
    kept(s, 'truncated file')
    assert.ok(corruptCopies(dir).some((f) => fs.readFileSync(path.join(dir, f), 'utf8') === broken), 'the truncated file is not kept as .corrupt')
  })

  await part('K4 settings of another shape (windows, shortcuts, styles, site searches, extensions, secure DNS): swyr starts with a window and the good backup stays', async () => {
    const good = JSON.stringify(GOOD)
    const settings = { ...GOOD.settings, windows: {}, shortcuts: { 'tab.new': 5 }, siteSearch: null, extensions: [null], secureDns: 5 }
    // (windows alone first: that is what kept every window from opening)
    for (const [what, bad] of [['windows', { ...GOOD, settings: { ...GOOD.settings, windows: {} } }], ['all', { ...GOOD, settings, styles: [{ id: 'style_1', enabled: true }] }]]) {
      const { s, dir } = await loadWith({ 'state.json': bad, 'state.json.backup': good })
      kept(s, what)
      assert.equal(s.windows.length, 1, what)
      assert.equal(readJson(path.join(dir, 'state.json')).settings.windows.length, 1, what + ': the window is not saved for the next start')
      assert.equal(fs.readFileSync(path.join(dir, 'state.json.backup'), 'utf8'), good, what + ': the good backup was replaced')
      assert.ok(corruptCopies(dir).some((f) => fs.readFileSync(path.join(dir, f), 'utf8') === JSON.stringify(bad)), what + ': the damaged file is not kept as .corrupt')
    }
  })
}

// ===================================================================================== K5: private notes and canvases
if (want('K5')) {
  await part('K5 a private window\'s notes and canvases are listed only there, gone when it closes, never on disk', async () => {
    const userData = tmpDir('k5')
    const t = await launch({ userData })
    const h = bind(t)
    const MARK = 'privnote' + Math.random().toString(36).slice(2, 10)
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const normal = s0.windows[0].id
      const priv = await t.dispatch('window.newIncognito')
      await t.waitFor((s) => s.windows.length === 2, 'private window')
      const noteItem = await h.dispatchIn(priv, 'note.new', { title: MARK + ' title', markdown: MARK + ' body' })
      const canvasItem = await h.dispatchIn(priv, 'canvas.new', { title: MARK + ' board' })
      const s1 = await t.state()
      const noteId = s1.items.find((i) => i.id === noteItem).url.split('/').pop()
      const canvasId = s1.items.find((i) => i.id === canvasItem).url.split('/').pop()
      await sleep(1500)
      const listed = (list) => (list ?? []).filter((d) => d.id === noteId || d.id === canvasId).map((d) => d.id)
      const inPrivate = await h.dispatchIn(priv, 'documents.list', {})
      assert.equal(listed(inPrivate).length, 2, 'the private window does not list its own documents')
      const inNormal = await h.dispatchIn(normal, 'documents.list', {})
      console.log('listed in the normal window:', JSON.stringify(listed(inNormal)))
      assert.deepEqual(listed(inNormal), [], 'a normal window lists the private window\'s notes and canvases')
      assert.equal(await h.dispatchIn(normal, 'note.get', { docId: noteId }), null, 'a normal window reads the private note')
      // the normal window's Library page shows none of it
      await h.dispatchIn(normal, 'tab.new', { url: 'swyr://library/' })
      const lib = await h.waitContents('swyr://library')
      await sleep(1500)
      const libText = await h.js(lib, 'document.body.innerText')
      assert.ok(!libText.includes(MARK), 'the normal window\'s Library page shows a private document')
      // close the private window: the documents are gone from memory too
      await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), priv)
      await t.waitFor((s) => s.windows.length === 1, 'private window closed', 8000)
      await sleep(500)
      const priv2 = await t.dispatch('window.newIncognito')
      await t.waitFor((s) => s.windows.length === 2, 'second private window')
      assert.deepEqual(listed(await h.dispatchIn(priv2, 'documents.list', {})), [], 'a later private window lists the closed one\'s documents')
      assert.deepEqual(listed(await h.dispatchIn(normal, 'documents.list', {})), [], 'the documents are still listed after the private window closed')
      assert.equal(await h.dispatchIn(priv2, 'note.get', { docId: noteId }), null, 'the closed private window\'s note is still in memory')
      // nothing of them on disk: no document, no thumbnail, no file anywhere in the profile with the marker
      const hits = []
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const f = path.join(dir, e.name)
          if (e.isDirectory()) walk(f)
          else if (e.name.includes(noteId) || e.name.includes(canvasId)) hits.push(f)
          else if (e.isFile() && fs.statSync(f).size < 20_000_000 && fs.readFileSync(f).includes(MARK)) hits.push(f)
        }
      }
      walk(userData)
      assert.deepEqual(hits.map((f) => path.relative(userData, f)), [], 'files of the private documents are on disk')
    } finally {
      await t.close()
    }
  })
}

// ===================================================================================== K6: the archive across the private line
if (want('K6')) {
  await part('K6 each side lists, clears and deletes only its own closed tabs', async () => {
    const t = await launch({})
    const h = bind(t)
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      const normal = s0.windows[0].id
      const regularTab = await h.dispatchIn(normal, 'tab.new', { url: A('/k6-regular') })
      await t.waitFor((s) => s.items.find((i) => i.id === regularTab)?.title === 'k6regular', 'regular tab')
      await h.dispatchIn(normal, 'tab.close', { id: regularTab })
      const priv = await t.dispatch('window.newIncognito')
      await t.waitFor((s) => s.windows.length === 2, 'private window')
      const privateTab = await h.dispatchIn(priv, 'tab.new', { url: A('/k6-private') })
      await t.waitFor((s) => s.items.find((i) => i.id === privateTab)?.title === 'k6private', 'private tab')
      await h.dispatchIn(priv, 'tab.close', { id: privateTab })
      const s1 = await t.waitFor((s) => s.archive.some((a) => a.item.id === regularTab) && s.archive.some((a) => a.item.id === privateTab), 'both archived')
      const regularEntry = s1.archive.find((a) => a.item.id === regularTab).id
      const privateEntry = s1.archive.find((a) => a.item.id === privateTab).id
      // the archive page of each window
      const pageText = async (windowId, tag) => {
        await h.dispatchIn(windowId, 'tab.new', { url: 'swyr://archive/#' + tag })
        const wc = await h.waitContents('swyr://archive/#' + tag)
        await h.until(() => h.js(wc, 'document.readyState === "complete" && document.body.innerText.length > 50'), Boolean, 'archive page')
        await sleep(800)
        return h.js(wc, 'document.body.innerText')
      }
      const normalText = await pageText(normal, 'n')
      const privateText = await pageText(priv, 'p')
      console.log('normal archive lists private:', normalText.includes('k6private'), 'private archive lists regular:', privateText.includes('k6regular'))
      assert.ok(normalText.includes('k6regular'), 'the normal archive page misses its own closed tab')
      assert.ok(!normalText.includes('k6private'), 'the normal archive page lists a tab closed in a private window')
      assert.ok(privateText.includes('k6private'), 'the private archive page misses its own closed tab')
      assert.ok(!privateText.includes('k6regular'), 'the private archive page lists the regular archive')
      // delete and clear across the line change nothing
      assert.equal(await h.dispatchIn(priv, 'archive.delete', { id: regularEntry }), false, 'a private window deleted a regular archive entry')
      assert.equal(await h.dispatchIn(normal, 'archive.delete', { id: privateEntry }), false, 'a normal window deleted a private archive entry')
      await h.dispatchIn(priv, 'archive.clear', {})
      let s = await t.state()
      assert.ok(s.archive.some((a) => a.id === regularEntry), 'Clear archive in a private window erased the regular archive')
      assert.ok(!s.archive.some((a) => a.id === privateEntry), 'Clear archive in a private window left its own entry')
      // and the other way round: a normal window's clear leaves a private entry alone
      const privateTab2 = await h.dispatchIn(priv, 'tab.new', { url: A('/k6-private2') })
      await t.waitFor((x) => x.items.find((i) => i.id === privateTab2)?.title === 'k6private2', 'private tab 2')
      await h.dispatchIn(priv, 'tab.close', { id: privateTab2 })
      await t.waitFor((x) => x.archive.some((a) => a.item.id === privateTab2), 'private tab 2 archived')
      await h.dispatchIn(normal, 'archive.clear', {})
      s = await t.state()
      assert.ok(!s.archive.some((a) => a.id === regularEntry), 'Clear archive in the normal window left its own entry')
      assert.ok(s.archive.some((a) => a.item.id === privateTab2), 'Clear archive in the normal window erased the private window\'s entry')
      // the private window closes: its entries go
      await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.close(), priv)
      await t.waitFor((x) => x.windows.length === 1, 'private window closed', 8000)
      await sleep(300)
      assert.ok(!(await t.state()).archive.some((a) => a.item.id === privateTab2), 'a private entry outlived its window')
    } finally {
      await t.close()
    }
  })
}

// ===================================================================================== K7: unreadable history
if (want('K7')) {
  await part('K7 a history file that fails to parse is kept as .corrupt, one that cannot be read is never overwritten', async () => {
    const userData = tmpDir('k7')
    let t = await launch({ userData })
    let P
    try {
      P = (await t.waitFor((s) => s.windows?.length === 1, 'window')).profiles[0].id
    } finally {
      await t.close()
    }
    const histDir = path.join(userData, 'history')
    fs.mkdirSync(histDir, { recursive: true })
    const file = path.join(histDir, `${P}.json`)
    // 1: a truncated file
    const truncated = '[{"url":"http://old.example/k7","title":"old","visitedAt":1000},{"url":"http://old.example/k7b","ti'
    fs.writeFileSync(file, truncated)
    t = await launch({ userData })
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      await t.dispatch('tab.new', { url: A('/k7-one') })
      await t.waitFor((s) => s.items.some((i) => i.title === 'k7one'), 'k7 page')
      await sleep(2000)
    } finally {
      await t.close()
    }
    const copies = fs.readdirSync(histDir).filter((f) => f.startsWith(`${P}.json.corrupt-`))
    console.log('history folder:', JSON.stringify(fs.readdirSync(histDir)))
    assert.ok(copies.some((f) => fs.readFileSync(path.join(histDir, f), 'utf8') === truncated), 'the history file that failed to parse was overwritten without a .corrupt copy')
    // 2: a file that cannot be read (no permission)
    const original = JSON.stringify([{ url: 'http://old.example/k7c', title: 'kept', visitedAt: 2000 }])
    fs.writeFileSync(file, original)
    fs.chmodSync(file, 0o000)
    try {
      t = await launch({ userData })
      try {
        await t.waitFor((s) => s.windows?.length === 1, 'window')
        await t.dispatch('tab.new', { url: A('/k7-two') })
        await t.waitFor((s) => s.items.some((i) => i.title === 'k7two'), 'k7 page 2')
        await sleep(2000)
      } finally {
        await t.close()
      }
    } finally {
      fs.chmodSync(file, 0o644)
    }
    assert.equal(fs.readFileSync(file, 'utf8'), original, 'a history file that could not be read was overwritten as if it were empty')
  })
}

// ===================================================================================== K8: steady changes and failed writes
if (want('K8')) {
  await part('K8 a title that changes several times a second is still saved within a few seconds', async () => {
    const userData = tmpDir('k8a')
    const t = await launch({ userData })
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      await t.dispatch('tab.new', { url: A('/ticker') })
      await t.waitFor((s) => s.items.some((i) => /^tick-\d+$/.test(i.title) && i.title !== 'tick-0'), 'ticking title')
      const t0 = Date.now()
      let seen = null
      while (Date.now() - t0 < 5000) {
        await sleep(250)
        try {
          const disk = readJson(path.join(userData, 'state.json'))
          const it = disk.items.find((i) => i.url === A('/ticker'))
          if (it && /^tick-\d+$/.test(it.title) && it.title !== 'tick-0') seen = it.title
        } catch {
          /* mid-write */
        }
      }
      const live = (await t.state()).items.find((i) => i.url === A('/ticker')).title
      console.log('title on disk:', seen, 'live:', live)
      assert.ok(seen, 'state.json was never written while the title kept changing')
      assert.ok(Number(live.slice(5)) - Number(seen.slice(5)) < 30, `the title on disk is far behind: ${seen} vs ${live}`)
      // a reorder (what an extension's tabs.move does through the store) reaches the disk while the title keeps changing
      const other = await t.dispatch('tab.new', { url: A('/k8-other') })
      await t.waitFor((s) => s.items.find((i) => i.id === other)?.title === 'k8other', 'second tab')
      const ticker = (await t.state()).items.find((i) => i.url === A('/ticker'))
      await t.dispatch('tab.move', { itemId: ticker.id, section: 'today', index: 0 })
      const liveOrder = (s) => s.items.filter((i) => i.section === 'today' && i.spaceId === ticker.spaceId && !i.parentId).sort((a, b) => a.order - b.order).map((i) => i.id)
      const want = liveOrder(await t.state())
      assert.equal(want[0], ticker.id, 'the move did not happen')
      const t1 = Date.now()
      let onDisk = null
      while (Date.now() - t1 < 3500) {
        await sleep(250)
        try {
          onDisk = liveOrder(readJson(path.join(userData, 'state.json')))
          if (JSON.stringify(onDisk) === JSON.stringify(want)) break
        } catch {
          /* mid-write */
        }
      }
      assert.deepEqual(onDisk, want, 'the new tab order was not written within 3.5 s')
    } finally {
      await t.close()
    }
  })

  await part('K8 a failed state write is tried again by itself, with no further change', async () => {
    const userData = tmpDir('k8b')
    const t = await launch({ userData })
    const blocker = path.join(userData, 'state.json.tmp')
    try {
      const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
      await sleep(1500)
      // the next write fails: its temp file name is taken by a folder
      fs.mkdirSync(blocker)
      const mark = 'k8mark' + Date.now()
      await t.dispatch('settings.set', { siteSearch: [...s0.settings.siteSearch, { keyword: 'k8', name: mark, urlTemplate: 'https://example.com/?q=%s' }] })
      await sleep(1200)
      assert.ok(!fs.readFileSync(path.join(userData, 'state.json'), 'utf8').includes(mark), 'the write did not fail (the test is not set up)')
      fs.rmdirSync(blocker)
      const t0 = Date.now()
      let written = false
      while (!written && Date.now() - t0 < 8000) {
        await sleep(250)
        written = fs.readFileSync(path.join(userData, 'state.json'), 'utf8').includes(mark)
      }
      assert.ok(written, 'the failed write was never tried again')
    } finally {
      if (fs.existsSync(blocker)) fs.rmdirSync(blocker)
      await t.close()
    }
  })
}

// ===================================================================================== K9: failed note write
if (want('K9')) {
  await part('K9 a failed note write is tried again by itself, with no further edit', async () => {
    const userData = tmpDir('k9')
    const t = await launch({ userData })
    let blocker = null
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const itemId = await t.dispatch('note.new', { markdown: 'k9-one', activate: false })
      const docId = (await t.state()).items.find((i) => i.id === itemId).url.split('/').pop()
      const file = path.join(userData, 'documents', `${docId}.json`)
      const h = bind(t)
      await h.until(async () => fs.existsSync(file) && readJson(file).markdown, (m) => m === 'k9-one', 'first write')
      blocker = file + '.tmp'
      fs.mkdirSync(blocker)
      await t.dispatch('note.setContent', { docId, markdown: 'k9-two' })
      await sleep(1000)
      assert.equal(readJson(file).markdown, 'k9-one', 'the write did not fail (the test is not set up)')
      fs.rmdirSync(blocker)
      const t0 = Date.now()
      let m = ''
      while (m !== 'k9-two' && Date.now() - t0 < 8000) {
        await sleep(250)
        m = readJson(file).markdown
      }
      assert.equal(m, 'k9-two', 'the failed note write was never tried again')
    } finally {
      if (blocker && fs.existsSync(blocker)) fs.rmdirSync(blocker)
      await t.close()
    }
  })
}

server.close()
if (failures.length) {
  console.log(`core-dataloss: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('core-dataloss: passed')
