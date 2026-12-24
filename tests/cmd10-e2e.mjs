// Page commands always answer, menu entries take the IPC checks, extension tabs stay in their own profile, and a
// deleted profile's favorites merge cleanly (BUGS.md rows 740 to 746). Hidden launches with temporary profiles, local
// pages only; the time-limit parts use a page whose load never ends and one held until the test lets it finish.
//   C1  Jump to Selection answers at once in a tab with no page (its address became a download)
//   C2  Jump to Selection on a page still loading answers within its limit, and scrolls nothing when the load ends
//   C3  Reader, Capture and Save Page As answer in a tab with no page, on a page that never finishes loading, and
//       on a crashed page; Reader never changes a page late
//   C4  Save Page As answers false for a save that could not be written, and writes the page in the chosen format
//   C5  a menu.popup entry runs with the IPC checks: no local path, no local file address, no main-only command
//   C6  an extension's new tab never lands in a focused private window; Options in a private window opens nothing
//   C6b an extension whose profile has no space is refused a new window: nothing opens in another profile
//   C7  deleting a profile merges its favorites after the fallback's own, numbered, without the same page twice
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('cmd10', 10)
const failures = []
async function part(name, fn) {
  console.log('cmd10:', name)
  try {
    await fn()
    console.log('cmd10: PASS', name)
  } catch (err) {
    console.log('cmd10: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const hung = new Set()
const held = new Map()
const ARTICLE = `<!doctype html><title>Article</title><article><h1>Heading</h1><p>${'Words of the article go on here. '.repeat(40)}</p></article>`
const server = http.createServer((req, res) => {
  if (req.url === '/file.txt') {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="cmd10-file.txt"' })
    return res.end('a file')
  }
  if (req.url === '/hang') {
    hung.add(res)
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.write('<!doctype html><title>Hang</title><p>waiting')
  }
  if (req.url.startsWith('/hold')) {
    // a tall page whose selection is at its bottom at once, while its load only ends when the test says so
    held.set(req.url, res)
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.write(
      `<!doctype html><title>Hold</title>${ARTICLE}<div style="height:6000px"></div><p id="t">target</p><script>getSelection().selectAllChildren(document.getElementById('t'))</script>`
    )
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/article')) return res.end(ARTICLE)
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9/]/gi, '')}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

const activeUrl = (s, wi = 0) => s.items.find((i) => i.id === s.windows[wi].activeItemId)?.url || ''
const work = tmpDir('swyr-cmd10-work-')

const t = await launch({})
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const inTab = (js) => ev((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
/** runs a command and returns its answer (or the error) with how long it took; the harness gives up after 15 s */
async function timed(command, payload) {
  const t0 = Date.now()
  let v
  let error = null
  try {
    v = await t.dispatch(command, payload)
  } catch (err) {
    error = String(err?.message ?? err)
  }
  return { v, error, ms: Date.now() - t0 }
}
const openTab = async (url) => {
  const id = await t.dispatch('tab.new', { url, background: false })
  await t.waitFor((s) => activeUrl(s).startsWith(url), url)
  return id
}
const wcIdOf = (url) => ev(({ webContents }, u) => webContents.getAllWebContents().find((wc) => wc.getURL() === u)?.id ?? -1, url)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  await part('C1 Jump to Selection answers at once in a tab with no page', async () => {
    await openTab(A('/file.txt'))
    await sleep(1500)
    const r = await timed('page.jumpToSelection')
    assert.equal(r.error, null, 'answered')
    assert.equal(r.v, false)
    assert.ok(r.ms < 2000, `answered in ${r.ms} ms`)
  })

  await part('C2 Jump to Selection on a loading page answers in time and scrolls nothing later', async () => {
    const id = await t.dispatch('tab.new', { url: A('/hold-jump'), background: false })
    await t.waitFor((s) => activeUrl(s).startsWith(A('/hold-jump')), 'held page')
    await sleep(800)
    const r = await timed('page.jumpToSelection')
    assert.equal(r.error, null, 'answered: ' + r.error)
    assert.equal(r.v, false, 'nothing jumped while the page was loading')
    assert.ok(r.ms < 6000, `answered in ${r.ms} ms`)
    held.get('/hold-jump')?.end('</body>')
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Hold', 'load ended')
    await sleep(1200)
    assert.equal(await inTab('scrollY'), 0, 'the held script did not scroll the page after the answer')
  })

  await part('C3 Reader, Capture and Save Page As answer on a tab with no page, a hung page and a crashed page', async () => {
    const file = path.join(work, 'c3.html')
    const png = path.join(work, 'c3.png')
    // no page: its address became a download
    await openTab(A('/file.txt'))
    await sleep(1500)
    for (const [c, p] of [['page.readerMode', {}], ['page.capture', { path: png }], ['page.saveAs', { path: file }]]) {
      const r = await timed(c, p)
      // (the tab may keep the page it had before the download; either way the command answers at once)
      assert.equal(r.error, null, `${c} answered on a tab sent to a download: ${r.error}`)
      assert.ok(r.ms < 2000, `${c} answered in ${r.ms} ms`)
    }
    // a page whose load never ends
    await openTab(A('/hang'))
    await sleep(800)
    const r = await timed('page.readerMode')
    assert.equal(r.error, null, `Reader answered on a hung page: ${r.error}`)
    assert.equal(r.v, false)
    assert.ok(r.ms < 11000, `answered in ${r.ms} ms`)
    // a crashed page
    await openTab(A('/crash'))
    await t.waitIdle()
    const wcId = await wcIdOf(A('/crash'))
    assert.ok(wcId >= 0)
    await ev(({ webContents }, i) => webContents.fromId(i)?.forcefullyCrashRenderer(), wcId)
    // (swyr reloads a crashed tab at once, so the commands meet the crashed page or its reload: either way they answer)
    for (const [c, p] of [['page.readerMode', {}], ['page.capture', { path: png }], ['page.saveAs', { path: file }], ['page.jumpToSelection', {}]]) {
      const x = await timed(c, p)
      assert.equal(x.error, null, `${c} answered on a crashed page: ${x.error}`)
      assert.ok(x.ms < 11000, `${c} answered in ${x.ms} ms`)
    }
  })

  await part('C3b Reader asked while a page loads changes nothing when the load later ends', async () => {
    const id = await t.dispatch('tab.new', { url: A('/hold-reader'), background: false })
    await t.waitFor((s) => activeUrl(s).startsWith(A('/hold-reader')), 'held page')
    await sleep(800)
    const r = await timed('page.readerMode')
    assert.equal(r.error, null, 'answered: ' + r.error)
    assert.equal(r.v, false)
    held.get('/hold-reader')?.end('</body>')
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Hold', 'load ended')
    await sleep(1500)
    assert.equal(await inTab(`Boolean(document.getElementById('swyr-reader'))`), false, 'the page was not turned into Reader late')
    const s = await t.state()
    assert.notEqual(s.windows[0].tabs?.[id]?.reader, true)
  })

  await part('C4 Save Page As: a failed save answers false, a good one writes the page', async () => {
    await openTab(A('/save'))
    await t.waitIdle()
    await sleep(500)
    // a folder that cannot be made (a file is in the way): the save fails
    fs.writeFileSync(path.join(work, 'c4-in-the-way'), 'x')
    const bad = await timed('page.saveAs', { path: path.join(work, 'c4-in-the-way', 'x.html') })
    assert.equal(bad.error, null, 'a failed save is not an error thrown at the caller: ' + bad.error)
    assert.equal(bad.v, false)
    const good = path.join(work, 'c4.html')
    const ok = await timed('page.saveAs', { path: good, format: 'HTMLOnly' })
    assert.equal(ok.v, good)
    assert.ok(fs.readFileSync(good, 'utf8').includes('page'), 'the page was written')
    assert.ok(!fs.existsSync(path.join(work, 'c4_files')), 'HTML only: no resource folder')
  })

  await part('C5 a menu entry runs with the IPC checks', async () => {
    await openTab(A('/menu'))
    await t.waitIdle()
    const png = path.join(work, 'c5.png')
    const local = path.join(work, 'c5-local.html')
    fs.writeFileSync(local, '<!doctype html><title>Local</title>')
    const labels = await t.dispatch('menu.popup', {
      entries: [
        { label: 'Capture', command: 'page.capture', payload: { path: png } },
        { label: 'Local', command: 'tab.new', payload: { url: 'file://' + local } },
        { label: 'Main only', command: 'archive.runAuto', payload: {} },
        { label: 'Fine', command: 'tab.new', payload: { url: A('/menu-fine') } }
      ]
    })
    assert.equal(labels.length, 4)
    for (const l of ['Capture', 'Local', 'Main only', 'Fine']) assert.equal(await t.dispatch('menu.clickLast', { label: l }), true, l)
    await t.waitFor((s) => s.items.some((i) => i.url === A('/menu-fine')), 'the allowed entry opened its tab')
    await sleep(1500)
    const s = await t.state()
    assert.ok(!s.items.some((i) => i.url.startsWith('file:')), 'no local file tab')
    // a capture with no path saves to the captures folder: the path the entry carried is never written
    assert.ok(!fs.existsSync(png), 'the path from the menu entry was not written')
  })

  await part('C6 an extension tab never lands in a focused private window', async () => {
    const extDir = path.join(work, 'ext')
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'cmd10 test', version: '1.0', options_page: 'page.html' }))
    fs.writeFileSync(path.join(extDir, 'page.html'), '<!doctype html><title>ext</title>')
    let s = await t.state()
    const main = s.windows[0].id
    const profA = s.profiles.find((p) => !p.incognito)
    const ext = await t.dispatch('extensions.loadUnpacked', { path: extDir })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'loaded: ' + JSON.stringify(ext))
    const priv = await t.dispatch('window.newIncognito', {})
    s = await t.waitFor((x) => x.windows.length === 2, 'private window')
    const privSpace = s.windows.find((w) => w.id === priv).activeSpaceId
    await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), priv)
    await sleep(300)
    const partition = profA.partition || `persist:profile-${profA.id}`
    const page = await ev(
      async ({ session, BrowserWindow }, [p, i]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/page.html`)
        return w.webContents.id
      },
      [partition, ext.id]
    )
    const url = A('/from-extension')
    await ev(({ webContents }, [i, u]) => webContents.fromId(i).executeJavaScript(`chrome.tabs.create({ url: ${JSON.stringify(u)} }).then(() => true)`, true), [page, url]).catch((err) => console.log('cmd10: tabs.create', String(err)))
    s = await t.waitFor((x) => x.items.some((i) => i.url === url), 'the extension tab')
    const item = s.items.find((i) => i.url === url)
    assert.notEqual(item.spaceId, privSpace, 'not in the private window')
    assert.equal(s.spaces.find((x) => x.id === item.spaceId)?.incognito, undefined, 'in a regular space')
    assert.equal(item.profileId, profA.id, "in the extension's profile")
    // Options from the private window: refused, nothing opens there
    const before = (await t.state()).items.length
    assert.equal(await dispatchIn(priv, 'extensions.openOptions', { id: ext.id, profileId: profA.id }), false)
    await sleep(500)
    s = await t.state()
    assert.equal(s.items.length, before, 'no tab opened')
    assert.ok(!s.items.some((i) => i.spaceId === privSpace && i.url.startsWith('chrome-extension:')), 'no extension page in the private window')
    await ev(({ BrowserWindow, webContents }, i) => BrowserWindow.fromWebContents(webContents.fromId(i))?.destroy(), page)
    await dispatchIn(priv, 'window.close', {})
    await t.waitFor((x) => x.windows.length === 1, 'private window closed')
    await ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.emit('focus'), main)
  })

  await part('C6b an extension whose profile has no space cannot open a window in another profile', async () => {
    const extDir = path.join(work, 'ext-b')
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'cmd10 test b', version: '1.0' }))
    fs.writeFileSync(path.join(extDir, 'page.html'), '<!doctype html><title>ext b</title>')
    const lone = await t.dispatch('profile.new', { name: 'No Space' })
    let s = await t.state()
    assert.ok(!s.spaces.some((x) => x.profileId === lone), 'the new profile has no space')
    const prof = s.profiles.find((p) => p.id === lone)
    const ext = await t.dispatch('extensions.loadUnpacked', { path: extDir, profileId: lone })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'loaded: ' + JSON.stringify(ext))
    const windowsBefore = s.windows.length
    const page = await ev(
      async ({ session, BrowserWindow }, [p, i]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${i}/page.html`)
        return w.webContents.id
      },
      [prof.partition || `persist:profile-${lone}`, ext.id]
    )
    const url = A('/from-lone-extension')
    const answer = await ev(
      ({ webContents }, [i, u]) =>
        webContents.fromId(i).executeJavaScript(`chrome.windows.create({ url: ${JSON.stringify(u)} }).then(() => 'made', (e) => 'refused: ' + e.message)`, true),
      [page, url]
    ).catch((err) => 'refused: ' + String(err))
    await sleep(1500)
    s = await t.state()
    console.log('cmd10: C6b answer', answer)
    assert.match(String(answer), /^refused/, 'the call is refused')
    assert.equal(s.windows.length, windowsBefore, 'no window opened')
    assert.ok(!s.items.some((i) => i.url === url), 'no tab with its address anywhere')
    await ev(({ BrowserWindow, webContents }, i) => BrowserWindow.fromWebContents(webContents.fromId(i))?.destroy(), page)
  })

  await part('C7 deleting a profile merges its favorites after the fallback ones, numbered, without duplicates', async () => {
    let s = await t.state()
    const main = s.windows[0].id
    const p1 = s.profiles.find((p) => !p.incognito && s.spaces.some((x) => x.id === s.windows[0].activeSpaceId && x.profileId === p.id))
    const fav = async (u) => {
      const id = await t.dispatch('tab.new', { url: u })
      assert.equal(await t.dispatch('tab.favorite', { id }), true, 'favorited ' + u)
      return id
    }
    const own = [await fav(A('/fav-same')), await fav(A('/fav-one'))]
    const p2 = await t.dispatch('profile.new', { name: 'Second' })
    assert.ok(await dispatchIn(main, 'profile.switch', { id: p2 }))
    const theirs = [await fav(A('/fav-same')), await fav(A('/fav-two')), await fav(A('/fav-two'))]
    s = await t.state()
    assert.deepEqual(s.items.filter((i) => i.section === 'favorites' && i.profileId === p2).length, 3)
    assert.equal(await t.dispatch('profile.delete', { id: p2 }), p1.id)
    s = await t.state()
    const favs = s.items.filter((i) => i.section === 'favorites' && i.profileId === p1.id && !i.parentId).sort((a, b) => a.order - b.order)
    const orders = favs.map((i) => i.order)
    assert.deepEqual(orders, [...orders.keys()], 'numbered 0.. with no shared order: ' + JSON.stringify(orders))
    const urls = favs.map((i) => i.pinnedUrl ?? i.url)
    assert.equal(new Set(urls).size, urls.length, 'each page once: ' + JSON.stringify(urls))
    assert.ok(favs.some((i) => i.id === own[0]), "the fallback profile's own tile is kept")
    assert.ok(!s.items.some((i) => i.id === theirs[0]), 'the duplicate from the deleted profile is gone')
    assert.ok(urls.includes(A('/fav-two')), 'the new page came over')
    assert.deepEqual(urls.slice(0, 2), [A('/fav-same'), A('/fav-one')], "the fallback's own come first, in their order")
  })
} finally {
  for (const r of hung) r.destroy()
  for (const r of held.values()) r.destroy()
  await t.close()
}

server.close()
if (failures.length) {
  console.log(`cmd10: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('cmd10: all passed')
