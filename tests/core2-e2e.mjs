// Main-process faults in archive, history, import, settings, tabs, media and updates (BUGS.md rows 400 to 416), each
// checked in hidden launches with temporary profiles and local pages only.
//   C07  Archive All Today Tabs and Delete Space ask a page with unsaved work first; Stay keeps it (and the space)
//   C08  automatic archiving skips a tab that plays media or holds unsaved work, and archives the rest
//   C10  a page that changes its address all the time leaves one history entry for the run, not one per change
//   C11  deleting a profile removes its history file and its visits
//   C13  settings.set refuses values of the wrong type, shape or range (the downloads folder must exist)
//   C14  Import lathe Data leaves a private window's pages loaded and a blank window's tabs in place
//   C15  an inline favicon over 200 KB is not kept in the state
//   C17  a pop-up whose window closed before its tab was made is closed, not left running
//   C19  a tab whose unload timed out and that is selected before the page finishes closing loads again
//   C19B the same when the wait for the unload ends a few ms short of its time by the clock
//   C20  a live folder feed that never ends is cut off after a few MB
//   C22  a page whose renderer keeps crashing ends on the error page instead of a dead pane
//   C23  an update check that never finishes leaves "checking" and the next check runs again
//   C24  a session cookie copy is kept when the live cookies cannot be read
//   C27  a muted tab that closed is not muted again when it comes back from the archive
//   C28  a second shortcut recording while one listens is refused
//   C29  a muted tab is muted after a restart from before its page loads, in front and out of sight; a favorite only in
//        the window it was muted in, before and after the last window closes, and after a quit with no window open; closing
//        or unmuting a tab takes its mute out of state.json, a private window's tab is not in it, and a file without the field, or with a damaged one, loads
//   C30  a muted tab is muted again after an unload and after its page crashed
// CORE2_ONLY=C07[,C10] runs only those items; every part runs even when an earlier one failed, and the run fails at
// the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir as harnessTmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('core2', 16)
const only = (process.env.CORE2_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('core2:', name)
  try {
    await fn()
    console.log('core2: PASS', name)
  } catch (err) {
    console.log('core2: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

/** a short looping tone (8 kHz, 8-bit mono) for a page that plays audio */
function tone() {
  const n = 16000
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
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(60 * Math.sin((i / 8000) * 2 * Math.PI * 440))
  return b
}
const WAV = tone()
/** the same with no sound in it: a page plays it without anything to hear */
const STILL = Buffer.from(WAV).fill(128, 44)
const BIG_ICON = 'data:image/png;base64,iVBORw0KGgo' + 'A'.repeat(300_000)
const SMALL_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const began = []
/** the endless feed: bytes sent over every connection, and connections still open */
const feed = { bytes: 0, open: 0, stop: false }
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const name = url.replace(/[^a-z0-9]/gi, '')
  if (url.startsWith('/tone.wav')) {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': WAV.length })
    return res.end(WAV)
  }
  if (url.startsWith('/still.wav')) {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': STILL.length })
    return res.end(STILL)
  }
  if (url.startsWith('/began')) {
    began.push(url)
    res.writeHead(204)
    return res.end()
  }
  if (url.startsWith('/endless-feed')) {
    // an RSS answer that never ends
    res.writeHead(200, { 'content-type': 'application/rss+xml' })
    res.write('<rss><channel><title>t</title>')
    const chunk = Buffer.from('<item><title>x</title><link>https://e.example/x</link></item>'.repeat(4000))
    let sent = 0
    feed.open++
    const pump = () => {
      if (res.destroyed || feed.stop) return res.destroyed ? undefined : res.end()
      feed.bytes += chunk.length
      sent += chunk.length
      if (sent > 400 * 1024 * 1024) return res.end()
      if (res.write(chunk)) setImmediate(pump)
      else res.once('drain', pump)
    }
    res.on('close', () => feed.open--)
    return pump()
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(url.startsWith('/cookie') ? { 'set-cookie': 'keep=1; Max-Age=3600; Path=/' } : {}) })
  if (url.startsWith('/hostile'))
    return res.end(`<!doctype html><title>Hostile</title><input id="f" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  if (url.startsWith('/form')) return res.end(`<!doctype html><title>Form</title><input id="f" style="display:block;width:400px;height:80px">`)
  if (url.startsWith('/still')) return res.end(`<!doctype html><title>${name}</title><audio src="/still.wav" loop autoplay></audio>`)
  if (url.startsWith('/media')) return res.end(`<!doctype html><title>Media</title><audio id="a" src="/tone.wav" loop></audio>`)
  if (url.startsWith('/spa'))
    return res.end(`<!doctype html><title>Spa</title><script>let n = 0; setInterval(() => { n++; history.replaceState(null, '', '/spa/view' + n + '?t=' + n) }, 100); setInterval(() => history.pushState(null, '', '/spa/step' + n), 450)</script>`)
  if (url.startsWith('/bigicon')) return res.end(`<!doctype html><title>Big icon</title><link rel="icon" href="${BIG_ICON}">`)
  if (url.startsWith('/smallicon')) return res.end(`<!doctype html><title>Small icon</title><link rel="icon" href="${SMALL_ICON}">`)
  if (url.startsWith('/slow'))
    return res.end(`<!doctype html><title>Slow</title><script>addEventListener('beforeunload', (e) => { if (!e.isTrusted) return; navigator.sendBeacon('/began'); const t = Date.now(); while (Date.now() - t < 4500) {} })</script>`)
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const A = (p) => `http://127.0.0.1:${PORT}${p}`
const tmpDir = (tag) => harnessTmpDir(`swyr-core2-${tag}-`)

/** helpers bound to one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    dispatchIn: (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload }),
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
    js: (wcId, code, gesture = true) => ev(({ webContents }, [id, c, g]) => webContents.fromId(id)?.executeJavaScript(c, g) ?? null, [wcId, code, gesture]),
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
    click: (windowId, x = 60, y = 30) =>
      ev((_e, [w, cx, cy]) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 }]), [windowId, x, y]),
    /** open a tab and wait for its page title */
    async open(url, title, windowId) {
      const id = windowId === undefined ? await t.dispatch('tab.new', { url }) : await h.dispatchIn(windowId, 'tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title, 'page ' + title)
      return id
    }
  }
  return h
}

// ===================================================================================== C07: archiving by hand asks
await part('C07 Archive All Today Tabs and Delete Space ask a page with unsaved work; Stay keeps it', async () => {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const win = s0.windows[0].id
    const plain = await h.open(A('/plain7'), 'plain7')
    const hostile = await h.open(A('/hostile?c7'), 'Hostile')
    await sleep(500)
    await h.click(win, 100, 40)
    await sleep(300)
    const wc = await h.waitContents(A('/hostile?c7'))
    const log0 = (await h.ev(() => globalThis.__swyr.leaveLog())).length
    await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
    await t.dispatch('tab.archiveAllToday')
    let s = await t.state()
    const asked = (await h.ev(() => globalThis.__swyr.leaveLog())).slice(log0)
    assert.ok(!s.items.some((i) => i.id === plain), 'the plain tab was not archived')
    assert.ok(s.items.some((i) => i.id === hostile), 'Archive All Today Tabs archived the page that asked to stay')
    assert.equal(asked.filter((x) => x.asked).length, 1, 'the page was not asked: ' + JSON.stringify(asked))
    assert.equal(await h.alive(wc), true, 'the page is gone after Stay')
    // Delete Space: a Stay keeps the space and the tab; with Leave the space goes
    const space = await t.dispatch('space.new', { name: 'Doomed' })
    await t.waitFor((s) => s.windows[0].activeSpaceId === space, 'the new space shown')
    const inSpace = await h.open(A('/hostile?c7space'), 'Hostile')
    await sleep(500)
    await h.click(win, 100, 40)
    await sleep(300)
    const wc2 = await h.waitContents(A('/hostile?c7space'))
    await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
    assert.equal(await t.dispatch('space.delete', { id: space }), false, 'Delete Space went ahead after Stay')
    s = await t.state()
    assert.ok(s.spaces.some((x) => x.id === space), 'the space was deleted after Stay')
    assert.ok(s.items.some((i) => i.id === inSpace), 'the tab was archived after Stay')
    assert.equal(await h.alive(wc2), true, 'the page is gone after Stay')
    await h.ev(() => globalThis.__swyr.leaveAnswers(['leave']))
    assert.equal(await t.dispatch('space.delete', { id: space }), true, 'Delete Space did not go ahead after Leave')
    s = await t.state()
    assert.ok(!s.spaces.some((x) => x.id === space), 'the space stayed after Leave')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C08: auto archive skips busy tabs
await part('C08 automatic archiving skips a tab playing media or holding unsaved work', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const form = await h.open(A('/form?c8'), 'Form')
    const media = await h.open(A('/media?c8'), 'Media')
    const plain = await h.open(A('/plain8'), 'plain8')
    await h.open(A('/front8'), 'front8')
    const formWc = await h.waitContents(A('/form?c8'))
    await h.js(formWc, 'document.getElementById("f").value = "half-written"; true')
    const mediaWc = await h.waitContents(A('/media?c8'))
    await h.js(mediaWc, 'document.getElementById("a").play().then(() => true, (e) => String(e))')
    await t.waitFor((s) => s.windows[0].tabs[media]?.audible === true, 'the media tab plays', 10000)
    const n = await t.dispatch('archive.runAuto', { now: Date.now() + 13 * 3600_000 })
    const s = await t.state()
    assert.ok(!s.items.some((i) => i.id === plain), 'the idle tab was not archived')
    assert.ok(s.items.some((i) => i.id === media), 'the tab playing media was archived')
    assert.ok(s.items.some((i) => i.id === form), 'the tab with unsaved work was archived')
    assert.equal(n, 1)
  } finally {
    await t.close()
  }
})

// ===================================================================================== C10: in-page history
await part('C10 a page that changes its address all the time leaves one history entry, not one per change', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.open(A('/spa'), 'Spa')
    await sleep(4000)
    const visits = await t.dispatch('history.query', { query: '/spa', limit: 5000, dedupe: false })
    const spa = visits.filter((v) => v.url.includes(`127.0.0.1:${PORT}/spa`))
    console.log('core2: spa history entries', spa.length)
    assert.ok(spa.length >= 1 && spa.length <= 3, `${spa.length} history entries for one page that changed its address for 4 s`)
  } finally {
    await t.close()
  }
})

// ===================================================================================== C11: profile delete
await part('C11 deleting a profile removes its history file and visits', async () => {
  const userData = tmpDir('c11')
  const t = await launch({ userData })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const home = s0.windows[0].activeSpaceId
    const profile = await t.dispatch('profile.new', { name: 'Gone' })
    const space = await t.dispatch('space.new', { name: 'Gone', profileId: profile })
    await t.waitFor((s) => s.windows[0].activeSpaceId === space, 'the new space shown')
    await h.open(A('/p11visit'), 'p11visit')
    const file = path.join(userData, 'history', `${profile}.json`)
    await h.until(() => fs.existsSync(file), Boolean, 'the profile history file')
    // (a window has the history of the profile it shows)
    assert.ok((await t.dispatch('history.query', { query: 'p11visit', dedupe: false })).length >= 1, 'the visit is in history')
    await t.dispatch('space.switch', { id: home })
    assert.ok(await t.dispatch('profile.delete', { id: profile }))
    await sleep(1500)
    assert.equal(fs.existsSync(file), false, 'the deleted profile\'s history file is still on disk')
    const left = await t.dispatch('history.query', { query: 'p11visit', dedupe: false })
    assert.equal(left.length, 0, 'the deleted profile\'s visits are still listed: ' + JSON.stringify(left))
  } finally {
    await t.close()
  }
})

// ===================================================================================== C13: settings validation
await part('C13 settings.set refuses values of the wrong type, shape or range', async () => {
  const t = await launch({})
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const before = s0.settings
    const dir = tmpDir('c13dl')
    await t.dispatch('settings.set', { downloadDirectory: 5 })
    await t.dispatch('settings.set', { downloadDirectory: 'relative/folder' })
    await t.dispatch('settings.set', { downloadDirectory: path.join(dir, 'missing') })
    await t.dispatch('settings.set', { siteSearch: 1 })
    await t.dispatch('settings.set', { siteSearch: [{ keyword: 'x' }] })
    await t.dispatch('settings.set', { archiveAfter: '3 weeks', appearance: 'purple', adblock: 'no', pipAuto: 1, shortcuts: 7 })
    let s = await t.state()
    assert.equal(s.settings.downloadDirectory, before.downloadDirectory, 'a bad downloads folder was stored: ' + s.settings.downloadDirectory)
    assert.deepEqual(s.settings.siteSearch, before.siteSearch, 'a bad site search list was stored')
    assert.equal(s.settings.archiveAfter, before.archiveAfter, 'archiveAfter')
    assert.equal(s.settings.appearance, before.appearance, 'appearance')
    assert.equal(s.settings.adblock, before.adblock, 'adblock')
    assert.equal(s.settings.pipAuto, before.pipAuto, 'pipAuto')
    assert.deepEqual(s.settings.shortcuts, before.shortcuts, 'shortcuts')
    // a typed address still resolves with the site search list as it was
    assert.ok(Array.isArray(s.settings.siteSearch))
    // good values still go through
    await t.dispatch('settings.set', { downloadDirectory: dir, archiveAfter: '7d', siteSearch: [{ keyword: 'lo', name: 'Local', urlTemplate: A('/search?q=%s') }] })
    s = await t.state()
    assert.equal(s.settings.downloadDirectory, path.resolve(dir))
    assert.equal(s.settings.archiveAfter, '7d')
    assert.deepEqual(s.settings.siteSearch, [{ keyword: 'lo', name: 'Local', urlTemplate: A('/search?q=%s') }])
  } finally {
    await t.close()
  }
})

// ===================================================================================== C14: import keeps private and blank
await part('C14 Import lathe Data leaves private pages loaded and blank-window tabs in place', async () => {
  const work = tmpDir('c14')
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.open(A('/regular14'), 'regular14')
    const file = path.join(work, 'export.json')
    assert.equal(await t.dispatch('data.export', { path: file }), file)
    const priv = await t.dispatch('window.newIncognito')
    await t.waitFor((s) => s.windows.length === 2, 'private window')
    await h.open(A('/private14'), 'private14', priv)
    const blank = await t.dispatch('window.newBlank')
    await t.waitFor((s) => s.windows.length === 3, 'blank window')
    const blankTab = await h.open(A('/blank14'), 'blank14', blank)
    const privWc = await h.waitContents(A('/private14'))
    const blankWc = await h.waitContents(A('/blank14'))
    await h.js(privWc, 'window.__mark = "still here"; true')
    const r = await t.dispatch('data.import', { path: file })
    assert.ok(!r?.error, JSON.stringify(r))
    await sleep(1500)
    assert.equal(await h.alive(privWc), true, 'the private window\'s page was closed by the import')
    assert.equal(await h.js(privWc, 'window.__mark'), 'still here', 'the private window\'s page reloaded')
    const s = await t.state()
    assert.ok(s.items.some((i) => i.id === blankTab), 'the blank window\'s tab was dropped by the import')
    assert.equal(await h.alive(blankWc), true, 'the blank window\'s page was closed')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C15: favicon cap
await part('C15 an inline favicon over 200 KB is not kept in the state', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const small = await h.open(A('/smallicon'), 'Small icon')
    await t.waitFor((s) => s.items.find((i) => i.id === small)?.favicon === SMALL_ICON, 'the small icon', 8000)
    const big = await h.open(A('/bigicon'), 'Big icon')
    await sleep(2000)
    const fav = (await t.state()).items.find((i) => i.id === big)?.favicon
    assert.ok(fav === null || fav.length <= 200_000, `a ${fav?.length}-character favicon was stored`)
  } finally {
    await t.close()
  }
})

// ===================================================================================== C17: popup to a closed window
await part('C17 a pop-up whose window closed before its tab was made is closed', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const first = s0.windows[0].id
    await t.dispatch('window.new')
    const second = (await t.waitFor((s) => s.windows.length === 2, 'two windows')).windows.find((w) => w.id !== first).id
    await h.open(A('/opener17'), 'opener17', second)
    await h.dispatchIn(second, 'siteSettings.setPermission', { origin: A(''), permission: 'popups', value: 'allow' })
    const opener = await h.waitContents(A('/opener17'))
    // the window closes in the moment between the page's request and the tab for the pop-up (as when a page opens one
    // from a timer just as its window is closed): as the engine delivers the pop-up's contents, before swyr judges them
    await h.ev(({ webContents, BaseWindow }, [id, winId]) => {
      webContents.fromId(id).prependListener('-add-new-contents', () => BaseWindow.fromId(winId)?.destroy())
    }, [opener, second])
    // the opener goes with its window, so the call may not come back
    await h.js(opener, `window.open(${JSON.stringify(A('/popup17'))}); true`).catch(() => null)
    await t.waitFor((s) => s.windows.length === 1, 'the window closed', 8000)
    await sleep(2500)
    const left = await h.find(A('/popup17'))
    assert.equal(left, null, 'the pop-up page is still running with no window')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C19: late unload
/** early: the app's 3 s timers end 10 ms short, as a real one now and then ends 1 ms short by the clock */
const lateUnload = async (early) => {
  const saved = process.env.SWYR_TAB_UNLOAD_MS
  process.env.SWYR_TAB_UNLOAD_MS = '1500'
  const t = await launch({})
  if (saved === undefined) delete process.env.SWYR_TAB_UNLOAD_MS
  else process.env.SWYR_TAB_UNLOAD_MS = saved
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    if (early)
      await h.ev(() => {
        const real = globalThis.setTimeout
        globalThis.__short = 0
        globalThis.setTimeout = Object.assign((fn, ms, ...a) => real(fn, ms === 3000 ? (globalThis.__short++, 2990) : ms, ...a), real)
      })
    began.length = 0
    const slow = await h.open(A('/slow'), 'Slow')
    const first = await h.waitContents(A('/slow'))
    await h.open(A('/front19'), 'front19')
    await h.until(async () => began.length, (n) => n > 0, 'the unload of the slow page', 15000)
    // past the unload's 3 s wait, before the page finishes closing (4.5 s)
    await sleep(3400)
    assert.equal(await h.alive(first), true, 'the slow page closed before it was selected')
    await t.dispatch('tab.activate', { id: slow })
    await sleep(3500)
    assert.equal(await h.alive(first), false, 'the slow page did not close')
    const again = await h.until(() => h.find(A('/slow')), (id) => id !== null, 'the tab loaded again', 6000).catch(() => null)
    const s = await t.state()
    assert.equal(s.windows[0].activeItemId, slow)
    assert.ok(again !== null && s.windows[0].loaded.includes(slow), 'the selected tab was left with no page')
    if (early) assert.ok((await h.ev(() => globalThis.__short)) > 0, 'no wait was made short')
  } finally {
    await t.close()
  }
}
await part('C19 a tab selected while its timed-out unload finishes loads again', () => lateUnload(false))
await part('C19B a tab selected while its timed-out unload finishes loads again when the wait ended a little early', () => lateUnload(true))

// ===================================================================================== C20: endless feed
await part('C20 a live folder feed that never ends is cut off after a few MB', async () => {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    feed.bytes = 0
    feed.stop = false
    const t0 = Date.now()
    const id = await t.dispatch('liveFolder.new', { name: 'Endless', source: 'rss', sourceConfig: { url: A('/endless-feed') } })
    const r = await t.dispatch('liveFolder.refresh', { id }).catch((e) => ({ error: String(e) }))
    const ms = Date.now() - t0
    await sleep(500)
    console.log('core2: endless feed', JSON.stringify(r).slice(0, 200), 'after', ms, 'ms,', Math.round(feed.bytes / 1048576), 'MB sent,', feed.open, 'connections open')
    assert.equal(feed.open, 0, 'a feed connection is still open')
    assert.ok(feed.bytes < 40 * 1024 * 1024, `${Math.round(feed.bytes / 1048576)} MB of the feed were read`)
    assert.ok(r && r.ok !== true && !String(r.error).includes('timeout: liveFolder.refresh'), 'the endless feed refreshed as if it were fine, or did not end: ' + JSON.stringify(r).slice(0, 200))
  } finally {
    feed.stop = true
    await t.close()
  }
})

// ===================================================================================== C22: crash loop
await part('C22 a page whose renderer keeps crashing ends on the error page', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const id = await h.open(A('/crash22'), 'crash22')
    let wc = await h.waitContents(A('/crash22'))
    for (let i = 0; i < 4; i++) {
      await h.ev(({ webContents }, w) => webContents.fromId(w)?.forcefullyCrashRenderer(), wc)
      await sleep(1500)
    }
    const url = await h.until(
      () => h.ev(({ webContents }, w) => { const c = webContents.fromId(w); return c && !c.isDestroyed() ? (c.isCrashed() ? 'crashed' : c.getURL()) : 'gone' }, wc),
      (u) => typeof u === 'string' && u.startsWith('swyr://error'),
      'the error page',
      8000
    ).catch((e) => String(e.message))
    assert.ok(String(url).startsWith('swyr://error'), 'the tab after repeated crashes: ' + url)
    assert.equal((await t.state()).items.find((i) => i.id === id)?.url, A('/crash22'), 'the tab keeps its address')
  } finally {
    await t.close()
  }
})

// ===================================================================================== C23: stalled update check
await part('C23 an update check that never finishes leaves "checking" and the next check runs again', async () => {
  let asked = 0
  const stall = http.createServer((req, res) => {
    asked++
    res.writeHead(200, { 'content-type': 'text/yaml' })
    res.write('version: 9.9.9\n')
    const timer = setInterval(() => (res.destroyed ? clearInterval(timer) : res.write('#\n')), 1000)
    res.on('close', () => clearInterval(timer))
  })
  await new Promise((r) => stall.listen(0, '127.0.0.1', r))
  const keep = { feed: process.env.SWYR_UPDATE_FEED, nd: process.env.SWYR_UPDATE_NO_DOWNLOAD, to: process.env.SWYR_UPDATE_CHECK_TIMEOUT_MS }
  process.env.SWYR_UPDATE_FEED = `http://127.0.0.1:${stall.address().port}/feed`
  process.env.SWYR_UPDATE_NO_DOWNLOAD = '1'
  process.env.SWYR_UPDATE_CHECK_TIMEOUT_MS = '3000'
  const t = await launch({})
  for (const [k, v] of [['SWYR_UPDATE_FEED', keep.feed], ['SWYR_UPDATE_NO_DOWNLOAD', keep.nd], ['SWYR_UPDATE_CHECK_TIMEOUT_MS', keep.to]]) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1 && s.update, 'window')
    await h.ev(() => void globalThis.__swyr.dispatch('update.check').catch(() => undefined))
    await t.waitFor((s) => s.update?.status === 'checking', 'checking', 8000)
    const s = await t.waitFor((s) => s.update?.status !== 'checking', 'the check to end', 12000).catch(() => null)
    assert.ok(s, 'the update check is still "checking"')
    const n = asked
    await h.ev(() => void globalThis.__swyr.dispatch('update.check').catch(() => undefined))
    await h.until(async () => asked, (a) => a > n, 'a second request to the feed', 8000)
  } finally {
    await t.close()
    stall.close()
  }
})

// ===================================================================================== C24: session cookie copy
await part('C24 the session cookie copy is kept when the live cookies cannot be read', async () => {
  const userData = tmpDir('c24')
  const key = 'ab'.repeat(32)
  const keepKey = process.env.SWYR_TEST_COOKIE_KEY
  process.env.SWYR_TEST_COOKIE_KEY = key
  const t = await launch({ userData })
  if (keepKey === undefined) delete process.env.SWYR_TEST_COOKIE_KEY
  else process.env.SWYR_TEST_COOKIE_KEY = keepKey
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.open(A('/c24page'), 'c24page')
    const wc = await h.waitContents(A('/c24page'))
    const storage = await h.ev(({ webContents }, id) => webContents.fromId(id).session.getStoragePath(), wc)
    const file = path.join(storage, 'swyr-session-cookies.bin')
    await h.ev(({ webContents }, [id, url]) => webContents.fromId(id).session.cookies.set({ url, name: 'sess', value: 'one' }), [wc, A('/')])
    await h.until(() => fs.existsSync(file), Boolean, 'the session cookie copy', 8000)
    const good = fs.readFileSync(file)
    // the page-less view that reads the cookies cannot reach them now
    const patched = await h.ev(({ webContents }, id) => {
      const ses = webContents.fromId(id).session
      const views = webContents.getAllWebContents().filter((w) => w.session === ses && w.getType() === 'window' && w.getURL() === '' && !w.isDestroyed())
      for (const w of views) w.debugger.sendCommand = () => Promise.reject(new Error('busy'))
      return views.length
    }, wc)
    assert.ok(patched >= 1, 'no page-less cookie view found')
    await h.ev(({ webContents }, [id, url]) => webContents.fromId(id).session.cookies.set({ url, name: 'sess', value: 'two' }), [wc, A('/')])
    await sleep(3000)
    assert.equal(fs.existsSync(file), true, 'the last good copy was deleted when the cookies could not be read')
    assert.deepEqual(fs.readFileSync(file), good)
  } finally {
    await t.close()
  }
})

// ===================================================================================== C27: muted ids
await part('C27 a muted tab that closed is not muted again when it comes back from the archive', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const id = await h.open(A('/mute27'), 'mute27')
    assert.equal(await t.dispatch('tab.toggleMute', { id }), true)
    await t.waitFor((s) => s.windows[0].tabs[id]?.muted === true, 'muted')
    await t.dispatch('tab.close', { id, force: true })
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'closed')
    await t.dispatch('archive.restore', { itemId: id })
    const s = await t.waitFor((s) => s.items.some((i) => i.id === id) && s.windows[0].tabs[id], 'restored and loaded')
    assert.notEqual(s.windows[0].tabs[id]?.muted, true, 'the closed tab\'s mute mark was kept after it closed')
  } finally {
    await t.close()
  }
})

/**
 * a launch in which pages are not kept muted by test mode, so what is read is the tab's own mute. Its pages play a file
 * with no sound in it, and the engine's sound output is off as well. For each page of this test it notes whether it was
 * muted as its load began and as it began to play
 */
async function launchUnmuted(userData, warm) {
  const hook = path.join(tmpDir('hook'), 'marks.cjs')
  fs.writeFileSync(
    hook,
    `const { app } = require('electron')
app.commandLine.appendSwitch('mute-audio')
globalThis.__muteMarks = []
app.on('web-contents-created', (_e, wc) => {
  const note = (at, url) => /\\/still/.test(url) && globalThis.__muteMarks.push({ at, page: new URL(url).pathname.slice(1), muted: wc.isAudioMuted() })
  wc.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && note('load', d.url))
  wc.on('media-started-playing', () => note('play', wc.getURL()))
})
`
  )
  const env = { SWYR_AUDIO: '1', ...(warm ? { SWYR_WARM_TABS: String(warm) } : {}) }
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  Object.assign(process.env, env)
  try {
    const t = await launch({ userData, require: [hook] })
    const h = bind(t)
    await t.waitFor((s) => s.windows?.length, 'window')
    return Object.assign(h, {
      t,
      /** what was noted of a page since the last call, once it played */
      async played(page) {
        await h.until(() => h.ev((_e, p) => globalThis.__muteMarks.filter((m) => m.page === p).map((m) => m.at), page), (at) => at.includes('load') && at.lastIndexOf('play') > at.lastIndexOf('load'), page + ' plays')
        return h.ev((_e, p) => {
          const mine = globalThis.__muteMarks.filter((m) => m.page === p)
          globalThis.__muteMarks = globalThis.__muteMarks.filter((m) => m.page !== p)
          return mine
        }, page)
      },
      /** whether the pages at an address are muted now */
      mutedNow: (page) => h.ev(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).map((w) => w.isAudioMuted()), A('/' + page))
    })
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
const allMuted = (marks, muted, label) => assert.ok(marks.length >= 2 && marks.every((m) => m.muted === muted), label + ': ' + JSON.stringify(marks))

// ===================================================================================== C29: muted after a restart
await part('C29 a muted tab is muted after a restart, from before its page loads', async () => {
  const dir = tmpDir('mute29')
  const file = path.join(dir, 'state.json')
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'))
  let h = await launchUnmuted(dir)
  try {
    const again = async () => {
      await sleep(600)
      await h.t.close({ keepProfile: true })
      h = await launchUnmuted(dir)
    }
    const winOf = async (key) => (await h.t.waitFor((s) => s.windows.some((w) => w.windowKey === key), 'the window')).windows.find((w) => w.windowKey === key)
    const show = async (key, id) => h.dispatchIn((await winOf(key)).id, 'tab.activate', { id })

    const s0 = await h.t.state()
    const a = s0.windows[0].windowKey
    const loud = await h.open(A('/stillloud'), 'stillloud')
    const back = await h.open(A('/stillback'), 'stillback')
    const gone = await h.open(A('/stillgone'), 'stillgone')
    const front = await h.open(A('/stillfront'), 'stillfront')
    for (const p of ['stillloud', 'stillback', 'stillgone', 'stillfront']) allMuted(await h.played(p), false, p + ' before Mute Tab')
    for (const id of [back, gone, front]) assert.equal(await h.t.dispatch('tab.toggleMute', { id }), true)
    assert.deepEqual([await h.mutedNow('stillfront'), await h.mutedNow('stillback'), await h.mutedNow('stillloud')], [[true], [true], [false]])
    await h.t.dispatch('tab.close', { id: gone, force: true })

    await again()
    allMuted(await h.played('stillfront'), true, 'the tab in front, after the restart')
    assert.deepEqual(await h.mutedNow('stillfront'), [true])
    await show(a, back)
    allMuted(await h.played('stillback'), true, 'the tab out of sight, after the restart')
    await show(a, loud)
    allMuted(await h.played('stillloud'), false, 'a tab that was not muted')
    let w = await winOf(a)
    assert.deepEqual([w.tabs[front]?.muted, w.tabs[back]?.muted, w.tabs[loud]?.muted ?? false], [true, true, false])
    assert.ok(!JSON.stringify(saved().mutedTabs).includes(gone), 'a closed tab leaves its mute in the file')

    // reopened after it closed, it is not muted; unmuted, a tab stays so
    await h.t.dispatch('archive.restore', { itemId: gone })
    allMuted(await h.played('stillgone'), false, 'the closed tab, back from the archive')
    assert.equal(await h.t.dispatch('tab.toggleMute', { id: back }), false)
    await sleep(600)
    assert.deepEqual(Object.keys(saved().mutedTabs), [front], 'the muted tabs in the file after one was unmuted')

    // a favorite in two windows, muted in the second
    const fav = await h.dispatchIn(w.id, 'tab.new', { url: A('/stillfav'), section: 'favorites' })
    allMuted(await h.played('stillfav'), false, 'the favorite')
    const second = await h.dispatchIn(w.id, 'window.new')
    const b = (await h.t.waitFor((s) => s.windows.length === 2, 'the second window')).windows.find((x) => x.id === second).windowKey
    await show(b, fav)
    allMuted(await h.played('stillfav'), false, 'the favorite in the second window')
    assert.equal(await h.dispatchIn(second, 'tab.toggleMute', { id: fav }), true)
    // a private window's tab
    const priv = await h.t.dispatch('window.newIncognito', {})
    const secret = await h.dispatchIn(priv, 'tab.new', { url: A('/stillprivate') })
    await h.played('stillprivate')
    assert.equal(await h.dispatchIn(priv, 'tab.toggleMute', { id: secret }), true)
    assert.deepEqual(await h.mutedNow('stillprivate'), [true])
    await sleep(600)
    assert.ok(!fs.readFileSync(file, 'utf8').includes(secret), 'a private tab is in the file')

    // (each window's page of the favorite loads on its own after the restart: only the second has it in front)
    await show(a, loud)
    await again()
    allMuted(await h.played('stillfav'), true, 'the favorite in the window it was muted in')
    await show(a, fav)
    allMuted(await h.played('stillfav'), false, 'the favorite in the other window')
    await show(a, back)
    allMuted(await h.played('stillback'), false, 'the tab unmuted before the restart')

    // the last window that closes leaves its mutes to the next one
    // (a test run quits with its last window)
    await h.ev(({ app }) => void app.removeAllListeners('window-all-closed').on('window-all-closed', () => undefined))
    await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id).close(), (await winOf(a)).id)
    await h.t.waitFor((s) => s.windows.length === 1, 'the first window closed')
    await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id).close(), (await winOf(b)).id)
    await h.t.waitFor((s) => s.windows.length === 0, 'no window')
    await h.t.dispatch('window.new')
    const c = (await h.t.waitFor((s) => s.windows.length === 1, 'a new window')).windows[0].windowKey
    await show(c, fav)
    allMuted(await h.played('stillfav'), true, 'the favorite in the window after the last one closed')

    // every window closed, then a quit: the window of the next start has the mutes of the last one
    const last = await h.dispatchIn((await winOf(c)).id, 'tab.new', { url: A('/stilllast') })
    allMuted(await h.played('stilllast'), false, 'a tab of the last window')
    assert.equal(await h.t.dispatch('tab.toggleMute', { id: last }), true)
    await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id).close(), (await winOf(c)).id)
    await h.t.waitFor((s) => s.windows.length === 0, 'no window before the quit')
    await again()
    const d = (await h.t.state()).windows[0].windowKey
    await show(d, last)
    allMuted(await h.played('stilllast'), true, 'the tab after a quit with no window')
    await show(d, fav)
    allMuted(await h.played('stillfav'), true, 'the favorite after a quit with no window')

    // a file of an older version, and a field that is no such thing
    for (const mutedTabs of [undefined, 'x', { [fav]: 'x', [back]: [1, null, {}], nothing: ['x'] }]) {
      await sleep(600)
      await h.t.close({ keepProfile: true })
      const s = saved()
      assert.ok(s.items.some((i) => i.id === fav))
      fs.writeFileSync(file, JSON.stringify({ ...s, mutedTabs }))
      h = await launchUnmuted(dir)
      const key = (await h.t.state()).windows[0].windowKey
      await show(key, fav)
      allMuted(await h.played('stillfav'), false, 'the favorite with mutedTabs ' + JSON.stringify(mutedTabs))
    }
  } finally {
    await h.t.close()
  }
})

// ===================================================================================== C30: muted after an unload or a crash
await part('C30 a muted tab is muted again after an unload and after its page crashed', async () => {
  const h = await launchUnmuted(undefined, 1)
  try {
    const id = await h.open(A('/stillunload'), 'stillunload')
    allMuted(await h.played('stillunload'), false, 'before Mute Tab')
    assert.equal(await h.t.dispatch('tab.toggleMute', { id }), true)
    // a tab in the media bar is not unloaded
    await h.t.dispatch('media.close', { itemId: id })
    await h.open(A('/other30a'), 'other30a')
    await h.open(A('/other30b'), 'other30b')
    await h.t.waitFor((s) => !s.windows[0].loaded.includes(id), 'the muted tab is unloaded')
    assert.deepEqual(await h.mutedNow('stillunload'), [])
    await h.t.dispatch('tab.activate', { id })
    allMuted(await h.played('stillunload'), true, 'after the unload')
    await h.ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).forcefullyCrashRenderer(), A('/stillunload'))
    allMuted(await h.played('stillunload'), true, 'after the crash')
    assert.deepEqual(await h.mutedNow('stillunload'), [true])
  } finally {
    await h.t.close()
  }
})

// ===================================================================================== C28: overlapping record
await part('C28 a second shortcut recording while one listens is refused', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.open(A('/rec28'), 'rec28')
    const ids = await h.ev(() => globalThis.__swyr.dispatch('shortcuts.list').then((l) => l.slice(0, 2).map((b) => b.id)))
    const second = await h.ev(async (_e, [a, b]) => {
      void globalThis.__swyr.dispatch('shortcuts.record', { id: a }).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 100))
      return Promise.race([globalThis.__swyr.dispatch('shortcuts.record', { id: b }), new Promise((r) => setTimeout(() => r('still listening'), 1500))])
    }, ids)
    assert.notEqual(second, 'still listening', 'a second recording started while the first listened')
    assert.equal(second?.ok, false, JSON.stringify(second))
    // the first one still ends with Escape
    await h.ev(() => globalThis.__swyr.sendInput('page', [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }]))
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log('core2: FAILED', failures.length, 'part(s):', failures.join('; '))
  process.exit(1)
}
console.log('core2: all parts passed')
process.exit(0)
