// Restore and window state faults a random-action soak reported (BUGS.md rows 320 to 324), each as the shortest
// sequence that shows it, in hidden launches with temporary profiles and local pages only.
//   R1  tabs and favorites come back after a restart exactly (items, order, section, folder, split, space, pinned
//       address); a private window's favorites never do
//   R2  a private window stays on its own space when another window on that space closes, and a tab it opens then
//       is private
//   R3  every window shows a space that exists: a private space shared by two windows outlives the first one closed,
//       and a blank window on a deleted space moves to one that exists
//   R4  with only a private window open at the quit, the next launch opens exactly one regular window
//   R2/R3 also, with closing a window asking its pages: two windows on one private space share its notes, canvases and
//       closed tabs until the last closes; Stay on a private window keeps its space and profile; a private window
//       whose space is gone closes without asking or hanging; saved windows on missing spaces come back on valid ones
//   R2 also: an error in one step of closing the last private window does not keep its entries, downloads or session
//       (row 2614)
//   R2 also, with the error log on: a page of a closed window whose closing fails keeps none of the window's other pages,
//       and a private window's sidebar or overlay left that way is still logged as private (rows 2614 and 2615)
//   R5  every helper process belongs to an open window's own pages, a loaded tab or an extension page, and closing
//       windows and tabs gives the processes back
// RESTORE_ONLY=R2[,R3] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('restore-state', 12)
const only = (process.env.RESTORE_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('restore-state:', name)
  try {
    await fn()
    console.log('restore-state: PASS', name)
  } catch (err) {
    console.log('restore-state: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const server = http.createServer((req, res) => {
  // a download that goes on until it is stopped
  if (req.url.startsWith('/r2-held.bin')) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=r2-held.bin', 'cache-control': 'no-store' })
    return void res.write('x'.repeat(4096))
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url.startsWith('/hostile')) return res.end(`<!doctype html><title>Hostile</title><p>stay</p><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9/]/gi, '')}</title><p>page ${req.url.replace(/[^a-z0-9/]/gi, '')}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

const tmpProfile = (tag) => tmpDir(`swyr-restore-${tag}-`)
const dispatchIn = (t, id, command, payload) => t.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })

/**
 * the state once a window is gone, read on a turn of its own. A plain t.state() can run in the middle of the engine closing
 * the window: the window is destroyed there, and swyr's 'closed' handler, which clears a private space with the last
 * window on it, has not finished (row 2612). On a turn of its own the handler is done, so what is still there stayed
 */
async function stateAfterClose(t, id, label) {
  await t.waitFor((s) => !s.windows.some((w) => w.id === id), label, 10000)
  return t.app.evaluate(() => new Promise((resolve) => setImmediate(() => resolve(globalThis.__swyr.getState()))))
}

/** a mouse click in a window's page (counts as the person acting in it, so its beforeunload may ask) */
const click = (t, id) =>
  t.app.evaluate((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), id)
/** the app core, caught through the command registry (test only): for states no command can reach */
const withCore = (t, fn, arg) =>
  t.app.evaluate(
    async (_e, [code, a]) => {
      if (!globalThis.__restoreCore) {
        const original = Map.prototype.get
        const seen = []
        Map.prototype.get = function (k) {
          if (k === '__restore_probe__') seen.push(this)
          return original.call(this, k)
        }
        try {
          await globalThis.__swyr.dispatch('__restore_probe__')
        } catch {
          /* unknown command, as intended */
        } finally {
          Map.prototype.get = original
        }
        seen[0].set('__restore_core__', ({ core }) => (globalThis.__restoreCore = core))
        await globalThis.__swyr.dispatch('__restore_core__')
      }
      return new Function('core', 'a', code)(globalThis.__restoreCore, a)
    },
    [fn, arg]
  )

/** quit the way the app menu does and wait for the process to end */
async function quit(t) {
  const proc = t.app.process()
  if (proc.exitCode !== null) return
  const gone = new Promise((r) => proc.once('exit', r))
  await t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 10)).catch(() => undefined)
  const done = await Promise.race([gone.then(() => true), sleep(15000).then(() => false)])
  if (!done) {
    proc.kill('SIGKILL')
    throw new Error('quit did not finish within 15 s')
  }
}

/** windows that show a space that is missing, or one on the wrong side of the private line */
const badWindows = (s) =>
  s.windows.filter((w) => {
    const sp = s.spaces.find((x) => x.id === w.activeSpaceId)
    return !sp || Boolean(sp.incognito) !== Boolean(w.incognito)
  })

/** the regular sidebar as restore must bring it back: each list in order, and each item's place and pinned address */
function sidebar(s) {
  const priv = new Set(s.profiles.filter((p) => p.incognito).map((p) => p.id))
  const items = s.items.filter((i) => !priv.has(i.profileId) && i.blankWindow === undefined)
  const lists = {}
  for (const i of [...items].sort((a, b) => a.order - b.order)) {
    const key = `${i.section}|${i.section === 'favorites' ? i.profileId : i.spaceId}|${i.parentId ?? ''}`
    ;(lists[key] ??= []).push(i.id)
  }
  const each = Object.fromEntries(
    items.map((i) => [i.id, { kind: i.kind, section: i.section, spaceId: i.spaceId, profileId: i.profileId, parentId: i.parentId, pinnedUrl: i.section === 'today' ? null : i.pinnedUrl, panes: i.panes?.itemIds ?? null }])
  )
  const spaces = s.spaces.filter((x) => !x.incognito).sort((a, b) => a.order - b.order).map((x) => `${x.id}|${x.name}|${x.profileId}`)
  return { lists, each, spaces }
}

// ---------------------------------------------------------------- R1 (own profile, two launches)
await part('R1 tabs and favorites come back exactly after a restart; a private window favorite never does', async () => {
  const dir = tmpProfile('r1')
  let t = await launch({ userData: dir })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  let before
  let privFav
  try {
    let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const main = s.windows[0].id
    const home = s.windows[0].activeSpaceId
    const f1 = await t.dispatch('tab.new', { url: A('/f1'), section: 'favorites' })
    await t.dispatch('tab.new', { url: A('/f2'), section: 'favorites' })
    const f3 = await t.dispatch('tab.new', { url: A('/f3'), section: 'favorites' })
    await t.dispatch('tab.move', { itemId: f3, section: 'favorites', index: 0 })
    await t.dispatch('tab.new', { url: A('/p1'), section: 'pinned' })
    const p2 = await t.dispatch('tab.new', { url: A('/p2'), section: 'pinned' })
    const folder = await t.dispatch('folder.new', { name: 'Folder', itemIds: [p2] })
    await t.dispatch('tab.move', { itemId: p2, section: 'pinned', parentId: folder, index: 0 })
    await t.dispatch('tab.new', { url: A('/t1') })
    await t.dispatch('tab.new', { url: A('/t2') })
    await t.dispatch('split.add', { url: A('/t2-pane') })
    await t.dispatch('tab.new', { url: A('/t3') })
    // a favorite navigated away from its pinned address keeps the pinned one
    await t.dispatch('tab.activate', { id: f1 })
    await t.dispatch('tab.navigate', { url: A('/f1-away') })
    const work = await t.dispatch('space.new', { name: 'Work' })
    await t.dispatch('tab.new', { url: A('/w1'), section: 'pinned' })
    await t.dispatch('tab.new', { url: A('/w2') })
    await t.dispatch('space.switch', { id: home })
    // a private window with a favorite of its own and a tab
    const priv = await t.dispatch('window.newIncognito', {})
    privFav = await dispatchIn(t, priv, 'tab.new', { url: A('/private-fav'), section: 'favorites' })
    await dispatchIn(t, priv, 'tab.new', { url: A('/private-tab') })
    await sleep(800)
    s = await t.state()
    assert.ok(s.items.some((i) => i.id === privFav), 'the private favorite exists while its window is open')
    assert.ok(s.spaces.some((x) => x.id === work))
    void main
    before = sidebar(s)
    assert.ok(Object.keys(before.each).length >= 12, 'the sidebar holds what was made: ' + Object.keys(before.each).length)
  } finally {
    await quit(t).catch(() => t.close())
  }
  t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
    await sleep(500)
    const s = await t.state()
    const after = sidebar(s)
    assert.deepEqual(after.spaces, before.spaces, 'the same spaces in the same order')
    assert.deepEqual(after.each, before.each, 'every item in the same section, folder, split and space, with its pinned address')
    assert.deepEqual(after.lists, before.lists, 'every list in the same order')
    assert.ok(!s.items.some((i) => i.id === privFav), 'the private window favorite is not back')
    assert.ok(!s.profiles.some((p) => p.incognito) && !s.spaces.some((x) => x.incognito), 'no private profile or space is back')
    const file = fs.readFileSync(path.join(dir, 'state.json'), 'utf8')
    assert.ok(!file.includes('/private-fav') && !file.includes('/private-tab'), 'nothing of the private window in state.json')
  } finally {
    await t.close()
  }
})

// ---------------------------------------------------------------- R2 (one launch)
{
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')

    await part('R2 a private window stays private when another window on its space closes; its next tab is private', async () => {
      // the shortest soak sequence: New Private Window, New Window from it, close the first, New Tab in the second
      const p1 = await t.dispatch('window.newIncognito', {})
      const p2 = await dispatchIn(t, p1, 'window.new', {})
      let s = await t.waitFor((s) => s.windows.some((w) => w.id === p2), 'the second private window')
      const privSpace = s.windows.find((w) => w.id === p1).activeSpaceId
      assert.equal(s.windows.find((w) => w.id === p2).incognito, true, 'New Window from a private window is private')
      assert.equal(s.windows.find((w) => w.id === p2).activeSpaceId, privSpace, 'on the same private space')
      await dispatchIn(t, p1, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === p1), 'the first private window closed')
      const tab = await dispatchIn(t, p2, 'tab.new', { url: A('/r2-after-close') })
      await sleep(300)
      s = await t.state()
      const win = s.windows.find((w) => w.id === p2)
      const space = s.spaces.find((x) => x.id === win.activeSpaceId)
      assert.ok(space?.incognito, `the private window shows ${space ? 'a regular space' : 'a space that no longer exists'}`)
      assert.equal(win.activeSpaceId, privSpace, 'still its own space')
      const item = s.items.find((i) => i.id === tab)
      if (item) {
        assert.equal(item.spaceId, privSpace, 'the new tab is in the private space')
        assert.ok(s.profiles.some((p) => p.id === item.profileId && p.incognito), 'the new tab is in the private profile')
      }
      const regular = s.items.filter((i) => i.url === A('/r2-after-close') && !s.profiles.some((p) => p.id === i.profileId && p.incognito))
      assert.equal(regular.length, 0, 'the private window opened a regular tab')
      // a space or another window's space asked for from the private window changes nothing
      const home = s.spaces.find((x) => !x.incognito).id
      await dispatchIn(t, p2, 'tab.new', { url: A('/r2-asked-regular'), spaceId: home })
      await dispatchIn(t, p2, 'space.switch', { id: home })
      s = await t.state()
      assert.equal(s.windows.find((w) => w.id === p2).activeSpaceId, privSpace, 'a command asking for a regular space leaves it alone')
      assert.equal(badWindows(s).length, 0, 'every window on a valid space')
      await dispatchIn(t, p2, 'window.close')
      s = await stateAfterClose(t, p2, 'the last private window closed')
      assert.ok(!s.spaces.some((x) => x.id === privSpace), 'the private space goes with the last window on it')
      assert.ok(!s.profiles.some((p) => p.incognito), 'and so does its profile')
    })

    await part('R2 two windows on one private space share its notes, canvases and closed tabs until the last one closes', async () => {
      const p1 = await t.dispatch('window.newIncognito', {})
      const noteItem = await dispatchIn(t, p1, 'note.new', { title: 'r2 private note', markdown: 'r2 body' })
      const canvasItem = await dispatchIn(t, p1, 'canvas.new', { title: 'r2 private board' })
      const closedTab = await dispatchIn(t, p1, 'tab.new', { url: A('/r2-closed') })
      await t.waitFor((s) => s.items.find((i) => i.id === closedTab)?.title, 'the tab to close')
      await dispatchIn(t, p1, 'tab.close', { id: closedTab })
      let s = await t.waitFor((s) => s.archive.some((a) => a.item.id === closedTab), 'the closed tab archived')
      const docId = (id) => s.items.find((i) => i.id === id).url.split('/').pop()
      const noteId = docId(noteItem)
      const canvasId = docId(canvasItem)
      const p2 = await dispatchIn(t, p1, 'window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === p2), 'the second private window')
      await sleep(800)
      // the first closes (through the asking close: its note and canvas pages save first)
      await dispatchIn(t, p1, 'window.close')
      s = await t.waitFor((s) => !s.windows.some((w) => w.id === p1), 'the first private window closed', 10000)
      const listed = async (id) => ((await dispatchIn(t, id, 'documents.list', {})) ?? []).map((d) => d.id).filter((x) => x === noteId || x === canvasId)
      assert.equal((await listed(p2)).length, 2, 'the second window lost the notes and canvases of their shared space')
      assert.ok(await dispatchIn(t, p2, 'note.get', { docId: noteId }), 'the second window can no longer read the note')
      assert.ok(s.archive.some((a) => a.item.id === closedTab), 'the closed tab entry went with the first window')
      // the last one closes: all of it goes
      // read right behind swyr's own 'closed' handler too, in the same event: the clearing is not left for later
      await t.app.evaluate(({ BaseWindow }, id) => {
        BaseWindow.fromId(id).once('closed', () => (globalThis.__r2AtClose = globalThis.__swyr.getState()))
      }, p2)
      await dispatchIn(t, p2, 'window.close')
      s = await stateAfterClose(t, p2, 'the last private window closed')
      const atClose = await t.app.evaluate(() => globalThis.__r2AtClose)
      assert.ok(atClose && !atClose.windows.some((w) => w.id === p2), 'the state was read as the window closed')
      assert.ok(!atClose.archive.some((a) => a.item.id === closedTab), 'the closed tab entry was not cleared as the last window closed')
      assert.ok(!atClose.profiles.some((p) => p.incognito) && !atClose.spaces.some((x) => x.incognito), 'the private profile and space were not cleared as the last window closed')
      assert.ok(!s.archive.some((a) => a.item.id === closedTab), 'the closed tab entry outlived the last window')
      assert.ok(!s.profiles.some((p) => p.incognito) && !s.spaces.some((x) => x.incognito), 'the private profile and space outlived the last window')
      const p3 = await t.dispatch('window.newIncognito', {})
      assert.deepEqual(await listed(p3), [], 'a later private window lists the closed ones\' documents')
      assert.equal(await dispatchIn(t, p3, 'note.get', { docId: noteId }), null, 'the note outlived the last window')
      await dispatchIn(t, p3, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === p3), 'the later private window closed', 10000)
    })

    await part('R2 Stay on closing a private window keeps its space and profile; Leave then closes only that window', async () => {
      const p1 = await t.dispatch('window.newIncognito', {})
      const tab = await dispatchIn(t, p1, 'tab.new', { url: A('/hostile?r2') })
      await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'Hostile', 'the page that asks')
      await sleep(600)
      await click(t, p1)
      await sleep(300)
      let s = await t.state()
      const privSpace = s.windows.find((w) => w.id === p1).activeSpaceId
      const privProfile = s.spaces.find((x) => x.id === privSpace).profileId
      await t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['stay']))
      await dispatchIn(t, p1, 'window.close')
      await sleep(1500)
      s = await t.state()
      assert.ok(s.windows.some((w) => w.id === p1), 'the window closed after Stay')
      assert.ok(s.spaces.some((x) => x.id === privSpace && x.incognito), 'Stay lost the private space')
      assert.ok(s.profiles.some((p) => p.id === privProfile), 'Stay lost the private profile')
      assert.ok(s.items.some((i) => i.id === tab), 'Stay lost the tab')
      assert.equal(badWindows(s).length, 0)
      // a second window on the space, then Leave on the first: the second keeps the space
      const p2 = await dispatchIn(t, p1, 'window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === p2), 'the second private window')
      await t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['leave']))
      await dispatchIn(t, p1, 'window.close')
      s = await t.waitFor((s) => !s.windows.some((w) => w.id === p1), 'the window closed after Leave', 10000)
      assert.equal(s.windows.find((w) => w.id === p2)?.activeSpaceId, privSpace, 'the second window left its space')
      assert.ok(s.spaces.some((x) => x.id === privSpace), 'the space went with the first window')
      await dispatchIn(t, p2, 'window.close')
      s = await stateAfterClose(t, p2, 'the last private window closed')
      assert.ok(!s.spaces.some((x) => x.id === privSpace) && !s.profiles.some((p) => p.id === privProfile), 'the private space outlived its last window')
    })

    await part('R2 an error in one step of closing the last private window does not keep its entries, downloads or session', async () => {
      await t.dispatch('settings.set', { downloadDirectory: tmpProfile('r2-downloads'), askDownloadLocation: false })
      // each breaks one step of the closing (or of forgetting the private profile after it) until __r2Break.undo().
      // replace() puts something in the place of a method; boomIn() makes a built-in throw for the one function named
      const breaks = {
        'telling who waits for the close': { code: `core.windows.find((x) => x.id === a.id).closeHeard.add(boom)` },
        'noting the open windows': { code: `replace(core, 'rememberWindows', boom)` },
        'closing the pages of its tabs': { code: `replace(core, 'destroyItemViews', boom)` },
        // broken as a whole, at its start: its rows stay then
        'forgetting its downloads': { code: `boomIn(Array.prototype, 'filter', 'Downloads.forgetProfile')`, rowsStay: true },
        // the newest, which is the first one stopped; the other must stop
        'stopping one of its downloads': { code: `replace(globalThis.__r2Downloads.at(-1).item, 'cancel', boom)`, oneRuns: true },
        'forgetting its history': { code: `boomIn(Map.prototype, 'delete', 'History.forgetProfile')` },
        'dropping its tab icons': { code: `boomIn(WeakMap.prototype, 'get', 'disposePrivateIcons')` },
        // reported on the console: the clearing of a session goes on after the window has closed
        'forgetting its kept cookies': { code: `replace(ses, 'getStoragePath', boom)` }
      }
      const ERROR_WAIT_MS = 5000
      const kept = []
      for (const [step, { code, rowsStay = false, oneRuns = false }] of Object.entries(breaks)) {
        // the maps that hold a private profile's session and the profile (Profiles.ts), seen as they are filled
        await t.app.evaluate(() => {
          const set = Map.prototype.set
          const seen = (globalThis.__r2Maps = { session: null, profile: null })
          globalThis.__r2MapSet = set
          Map.prototype.set = function (k, v) {
            if (typeof k === 'string' && k.startsWith('private_') && v) {
              if (typeof v.clearStorageData === 'function') seen.session ??= this
              else if (v.id === k && v.incognito === true) seen.profile ??= this
            }
            return set.call(this, k, v)
          }
        })
        let p1
        let closedTab
        let openTab
        try {
          p1 = await t.dispatch('window.newIncognito', {})
          closedTab = await dispatchIn(t, p1, 'tab.new', { url: A('/r2-error-closed') })
          openTab = await dispatchIn(t, p1, 'tab.new', { url: A('/r2-error-open') })
          await t.waitFor((s) => [closedTab, openTab].every((id) => s.items.find((i) => i.id === id)?.title), 'the private tabs')
        } finally {
          await t.app.evaluate(() => void (Map.prototype.set = globalThis.__r2MapSet))
        }
        await dispatchIn(t, p1, 'tab.close', { id: closedTab })
        let s = await t.waitFor((s) => s.archive.some((a) => a.item.id === closedTab), 'the closed tab archived')
        const privSpace = s.windows.find((w) => w.id === p1).activeSpaceId
        const privProfile = s.spaces.find((x) => x.id === privSpace).profileId
        const partition = s.profiles.find((p) => p.id === privProfile).partition
        const inMaps = () => t.app.evaluate((_e, id) => Object.entries(globalThis.__r2Maps).map(([what, m]) => `${what} ${m ? m.has(id) : 'not seen'}`), privProfile)
        assert.deepEqual(await inMaps(), ['session true', 'profile true'], `${step}: the private session is in the maps to begin with`)
        // a cookie, and two downloads that go on
        await t.app.evaluate(
          async ({ session, webContents }, [part, page, url]) => {
            const ses = session.fromPartition(part)
            await ses.cookies.set({ url, name: 'r2', value: 'kept' })
            const list = (globalThis.__r2Downloads = [])
            ses.on('will-download', (_e, item) => {
              const d = { item, ended: null }
              item.once('done', (_e2, state) => (d.ended = state))
              list.push(d)
            })
            const wc = webContents.getAllWebContents().find((x) => x.getURL() === page)
            for (const n of [1, 2]) wc.downloadURL(`${url}?${n}`)
          },
          [partition, A('/r2-error-open'), A('/r2-held.bin')]
        )
        const rows = (s) => s.downloads.filter((d) => d.profileId === privProfile)
        await t.waitFor((s) => rows(s).length === 2 && rows(s).every((d) => d.state === 'progressing'), 'the private downloads')
        let result
        try {
          await withCore(
            t,
            `const errors = []
            const undos = []
            const seen = { flushed: false, atClose: false }
            // first, so that a throw further down leaves nothing replaced
            globalThis.__r2Break = {
              reported: () => errors.length > 0,
              undo() {
                for (const f of undos.splice(0).reverse()) f()
                return { errors, written: seen.atClose }
              }
            }
            const replace = (o, key, value) => {
              const own = Object.getOwnPropertyDescriptor(o, key)
              undos.push(() => (own ? Object.defineProperty(o, key, own) : delete o[key]))
              o[key] = value
            }
            const boom = () => { throw new Error('r2 broken step') }
            const boomIn = (proto, key, caller) => {
              const real = proto[key]
              let looking = false
              replace(proto, key, function (...args) {
                if (!looking) {
                  looking = true
                  let from
                  try {
                    from = new Error().stack.split('\\n')[2] ?? ''
                  } finally {
                    looking = false
                  }
                  if (from.includes('at ' + caller + ' ')) boom()
                }
                return real.apply(this, args)
              })
            }
            // the errors are uncaught ones (with no listener the engine shows them in a dialog), or on the console
            const onError = (err) => errors.push(String(err?.message ?? err))
            undos.push(() => process.off('uncaughtException', onError))
            process.on('uncaughtException', onError)
            const log = console.error
            replace(console, 'error', (...args) => {
              const err = args.find((x) => x?.message === 'r2 broken step')
              if (err) errors.push(err.message)
              else log.apply(console, args)
            })
            // whether the state was written after the entries went, still in the event of the closing
            replace(core.store, 'flush', function () {
              seen.flushed = !this.state.profiles.some((p) => p.id === a.profile)
              return Object.getPrototypeOf(this).flush.call(this)
            })
            core.windows.find((x) => x.id === a.id).win.once('closed', () => (seen.atClose = seen.flushed))
            const ses = globalThis.__r2Maps.session.get(a.profile)
            ${code}`,
            { id: p1, profile: privProfile }
          )
          await dispatchIn(t, p1, 'window.close')
          s = await stateAfterClose(t, p1, 'the last private window closed')
          // the session is cleared a few awaited steps after the window has gone (forgetProfileSession): what is broken
          // stays broken until its error has come, or it could be whole again before swyr gets to it (row 2672)
          const end = Date.now() + ERROR_WAIT_MS
          while (!(await t.app.evaluate(() => globalThis.__r2Break.reported())) && Date.now() < end) await sleep(20)
        } finally {
          result = await t.app.evaluate(() => globalThis.__r2Break?.undo())
        }
        const maps = await inMaps()
        const ended = await t.app.evaluate(() => globalThis.__r2Downloads.map((d) => d.ended))
        // the clearing of the session's data goes on after the close
        const cookies = () => t.app.evaluate(async ({ session }, part) => (await session.fromPartition(part).cookies.get({ name: 'r2' })).length, partition)
        let cookie = await cookies()
        for (let i = 0; i < 20 && cookie; i++) {
          await sleep(100)
          cookie = await cookies()
        }
        // what a broken step left running is stopped here
        await t.app.evaluate(() => globalThis.__r2Downloads.forEach((d) => d.ended || d.item.cancel()))
        const file = fs.readFileSync(path.join(t.userData, 'state.json'), 'utf8')
        assert.ok(!file.includes('/r2-error-') && !file.includes(privProfile), `${step}: a private entry is in state.json`)
        const left = [
          s.archive.some((a) => a.item.id === closedTab) && 'the closed tab entry',
          s.items.some((i) => i.id === openTab) && 'the open tab',
          s.spaces.some((x) => x.id === privSpace) && 'the space',
          s.profiles.some((p) => p.id === privProfile) && 'the profile',
          !result.written && 'no write after the clearing',
          maps.includes('session true') && 'the session',
          maps.includes('profile true') && 'the profile of the session',
          cookie && 'a cookie',
          !rowsStay && rows(s).length && 'the download rows',
          !rowsStay && ended.slice(0, oneRuns ? -1 : undefined).some((x) => x !== 'cancelled') && 'a running download',
          !(result.errors.length && result.errors.every((m) => m === 'r2 broken step')) && `the error not reported within ${ERROR_WAIT_MS} ms of the close (${JSON.stringify(result.errors)})`
        ].filter(Boolean)
        if (!left.length) continue
        kept.push(`${step}: ${left.join(', ')}`)
        console.log('restore-state: kept after an error in', kept.at(-1))
      }
      assert.deepEqual(kept, [], 'an error while the last private window closed kept its entries')
    })
  } finally {
    await t.close()
  }
}

// ---------------------------------------------------------------- R2 with the error log on (one launch, one part)
await part('R2 one page of a closed window that fails to close keeps no other page, and stays private in the error log', async () => {
  const logDir = tmpProfile('r2-log')
  const saved = { ...process.env }
  Object.assign(process.env, { SWYR_ERROR_LOG: '1', SWYR_ERROR_LOG_DIR: logDir })
  let t
  try {
    t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  } finally {
    process.env = saved
  }
  const file = path.join(logDir, 'errors.jsonl')
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  /** the lines of this kind after the first `from` lines, once there is one (none after 5 s) */
  const linesOf = async (from, kind) => {
    for (let i = 0; i < 50; i++) {
      const got = lines().slice(from).filter((l) => l.kind === kind)
      if (got.length) return got
      await sleep(100)
    }
    return []
  }
  const wrong = []
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    for (const [priv, broken] of [[true, 'first tab'], [true, 'sidebar'], [true, 'overlay'], [false, 'sidebar'], [false, 'overlay']]) {
      const step = `${priv ? 'private' : 'regular'} window, ${broken}`
      const bad = (what) => {
        wrong.push(`${step}: ${what}`)
        console.log('restore-state: wrong after a failed close,', wrong.at(-1))
      }
      const win = await t.dispatch(priv ? 'window.newIncognito' : 'window.new', {})
      const urls = [1, 2].map((n) => A(`/r2-close-${n}`))
      const tabs = []
      for (const url of urls) tabs.push(await dispatchIn(t, win, 'tab.new', { url }))
      await t.waitFor((s) => tabs.every((id) => s.items.find((i) => i.id === id)?.title), 'the tabs')
      let gone
      let errors
      let from
      try {
        await withCore(
          t,
          `const undos = []
          const errors = []
          // first, so that a throw further down leaves nothing replaced
          const held = (globalThis.__r2Close = { pages: {}, errors, undo() { for (const f of undos.splice(0).reverse()) f() } })
          const w = core.windows.find((x) => x.id === a.win)
          const [first, second] = a.tabs.map((id) => w.tabs.get(id).webContents)
          held.pages = { 'first tab': first, 'second tab': second, sidebar: w.shell.webContents, overlay: w.overlay.webContents }
          // the errors are uncaught ones (with no listener the engine shows them in a dialog), or on the console
          const onError = (err) => errors.push(String(err?.message ?? err))
          undos.push(() => process.off('uncaughtException', onError))
          process.on('uncaughtException', onError)
          const log = console.error
          undos.push(() => (console.error = log))
          console.error = (...args) => {
            const err = args.find((x) => x?.message === 'r2 broken close')
            if (err) errors.push(err.message)
            else log.apply(console, args)
          }
          const page = held.pages[a.broken]
          // what is still there of the broken page goes with the undo
          undos.push(() => {
            delete page.close
            if (!page.isDestroyed()) page.close()
          })
          page.close = () => { throw new Error('r2 broken close') }`,
          { win, tabs, broken }
        )
        await dispatchIn(t, win, 'window.close')
        await stateAfterClose(t, win, 'the window closed')
        const left = () => t.app.evaluate(() => Object.entries(globalThis.__r2Close.pages).filter(([, wc]) => !wc.isDestroyed()).map(([name]) => name))
        gone = await left()
        for (let i = 0; i < 30 && gone.length > 1; i++) {
          await sleep(100)
          gone = await left()
        }
        if (gone.join() !== broken) bad(`still there: ${gone.join(', ')}`)
        errors = await t.app.evaluate(() => globalThis.__r2Close.errors)
        if (errors.join() !== 'r2 broken close') bad(`reported: ${JSON.stringify(errors)}`)
        if (!lines().some((l) => l.kind === 'main-uncaught' && l.message === 'r2 broken close')) bad('the error is not in the error log')

        // the page that is still there: a console error (built-in pages only), a hang and a crash
        from = lines().length
        const kinds = ['unresponsive', 'renderer-gone']
        if (broken !== 'first tab') {
          kinds.unshift('renderer-console')
          await t.app.evaluate((_e, name) => globalThis.__r2Close.pages[name].executeJavaScript(`console.error('Closed Window Title'); true`), broken)
          await linesOf(from, 'renderer-console')
        }
        await t.app.evaluate((_e, name) => {
          const wc = globalThis.__r2Close.pages[name]
          wc.emit('unresponsive')
          wc.forcefullyCrashRenderer()
        }, broken)
        for (const kind of kinds) {
          const got = await linesOf(from, kind)
          if (!got.length) bad(`no ${kind} line`)
          for (const l of got) {
            const { time, version, build, ...rest } = l
            assert.ok(time && version && build, 'a line without its time, version or build')
            if (priv && JSON.stringify(rest) !== JSON.stringify({ kind, private: true })) bad(`logged as a regular page: ${JSON.stringify(rest)}`)
            // a regular window's page stays logged in full
            if (!priv && rest.private) bad(`a regular page logged as private: ${JSON.stringify(rest)}`)
            if (!priv && kind === 'renderer-console' && rest.message !== 'Closed Window Title') bad(`the message is missing: ${JSON.stringify(rest)}`)
            if (!priv && kind === 'renderer-gone' && !rest.reason) bad(`the reason is missing: ${JSON.stringify(rest)}`)
          }
        }
      } finally {
        await t.app.evaluate(() => globalThis.__r2Close?.undo())
      }
    }
    assert.deepEqual(wrong, [], 'a failed close of one page kept others, or its page was not judged by its window')
  } finally {
    await t.close()
  }
})

// ---------------------------------------------------------------- R3 (one launch, two parts)
{
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')

    await part('R3 a private space open in two windows outlives the first one closed', async () => {
      // the shortest soak sequence: New Private Window, New Window from it, close the first
      const p1 = await t.dispatch('window.newIncognito', {})
      const p2 = await dispatchIn(t, p1, 'window.new', {})
      await t.waitFor((s) => s.windows.some((w) => w.id === p2), 'the second private window')
      await dispatchIn(t, p1, 'window.close')
      let s = await t.waitFor((s) => !s.windows.some((w) => w.id === p1), 'the first private window closed')
      assert.equal(badWindows(s).length, 0, 'a window shows a missing or wrong space: ' + JSON.stringify(badWindows(s).map((w) => ({ id: w.id, incognito: w.incognito }))))
      await dispatchIn(t, p2, 'window.close')
      s = await t.waitFor((s) => !s.windows.some((w) => w.id === p2), 'the second private window closed')
      assert.equal(badWindows(s).length, 0)
    })

    await part('R3 a blank window on a deleted space moves to one that exists', async () => {
      // a blank window takes the space of the window it was opened from; that space is then deleted
      let s = await t.state()
      const main = s.windows.find((w) => !w.incognito && !w.blank).id
      const home = s.windows.find((w) => w.id === main).activeSpaceId
      const doomed = await dispatchIn(t, main, 'space.new', { name: 'Doomed' })
      const blank = await dispatchIn(t, main, 'window.newBlank', {})
      s = await t.waitFor((s) => s.windows.some((w) => w.id === blank), 'the blank window')
      assert.equal(s.windows.find((w) => w.id === blank).activeSpaceId, doomed, 'the blank window took the space it came from')
      await dispatchIn(t, main, 'space.switch', { id: home })
      assert.equal(await dispatchIn(t, main, 'space.delete', { id: doomed }), true, 'the space was deleted')
      await sleep(200)
      s = await t.state()
      assert.ok(!s.spaces.some((x) => x.id === doomed))
      const shown = s.windows.find((w) => w.id === blank).activeSpaceId
      assert.ok(s.spaces.some((x) => x.id === shown && !x.incognito), 'the blank window shows a deleted space')
      assert.equal(badWindows(s).filter((w) => !w.incognito).length, 0, 'a window shows a deleted space')
      // the blank window still opens tabs, in a space that exists
      const tab = await dispatchIn(t, blank, 'tab.new', { url: A('/r3-blank') })
      s = await t.state()
      const item = s.items.find((i) => i.id === tab)
      assert.ok(item && s.spaces.some((x) => x.id === item.spaceId), 'the blank window tab sits in an existing space')
      await dispatchIn(t, blank, 'window.close')
      await t.waitFor((s) => !s.windows.some((w) => w.id === blank), 'the blank window closed')
    })

    await part('R3 a private window whose space is gone closes at once, without asking or hanging, and makes nothing', async () => {
      // no command removes a private space while a window shows it; the space is taken away directly here
      const p1 = await t.dispatch('window.newIncognito', {})
      const tab = await dispatchIn(t, p1, 'tab.new', { url: A('/hostile?r3') })
      await t.waitFor((s) => s.items.find((i) => i.id === tab)?.title === 'Hostile', 'the page that asks')
      await sleep(600)
      await click(t, p1)
      await sleep(300)
      await t.app.evaluate(() => globalThis.__swyr.leaveAnswers(['stay']))
      const t0 = Date.now()
      const made = await withCore(
        t,
        `const w = core.windows.find((x) => x.id === a)
        core.store.update((st) => (st.spaces = st.spaces.filter((x) => x.id !== w.privateSpaceId)))
        // a command in the same moment, before the window goes
        return core.commands.run('tab.new', { url: 'about:blank#r3-orphan' }, w)`,
        p1
      )
      assert.equal(made, false, 'the private window with no space made a tab')
      const s = await t.waitFor((s) => !s.windows.some((w) => w.id === p1), 'the orphaned private window closed', 5000)
      console.log('orphaned private window closed in', Date.now() - t0, 'ms')
      assert.equal(badWindows(s).length, 0)
      assert.ok(!s.items.some((i) => i.url === 'about:blank#r3-orphan'), 'a tab from the orphaned window landed somewhere')
      await t.app.evaluate(() => globalThis.__swyr.leaveAnswers([]))
    })
  } finally {
    await t.close()
  }
}

// ---------------------------------------------------------------- R4 (own profile, two launches)
await part('R4 with only a private window open at the quit, the next launch opens one regular window', async () => {
  const dir = tmpProfile('r4')
  let t = await launch({ userData: dir })
  try {
    const s = await t.waitFor((s) => s.windows?.length === 1, 'started')
    const main = s.windows[0].id
    const priv = await t.dispatch('window.newIncognito', { url: A('/r4-private') })
    await dispatchIn(t, main, 'window.close')
    const left = await t.waitFor((s) => s.windows.length === 1 && s.windows[0].id === priv, 'only the private window left')
    assert.equal(left.windows[0].incognito, true)
    await sleep(500)
  } finally {
    await quit(t).catch(() => t.close())
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  assert.deepEqual(saved.settings.windows ?? [], [], 'no window is saved to come back (the person closed the regular one)')
  assert.ok(!saved.spaces.some((x) => x.incognito), 'no private space saved')
  t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
    await sleep(500)
    const s = await t.state()
    assert.equal(s.windows.length, 1, 'one window at launch')
    assert.equal(s.windows[0].incognito, false, 'a regular one')
    assert.equal(s.windows[0].blank, false)
    assert.equal(badWindows(s).length, 0)
  } finally {
    await t.close()
  }
})

await part('R4 saved windows on a missing or damaged space come back on an existing regular space', async () => {
  const dir = tmpProfile('r4b')
  let t = await launch({ userData: dir })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await t.dispatch('space.new', { name: 'Kept' })
    await sleep(700)
  } finally {
    await quit(t).catch(() => t.close())
  }
  const file = path.join(dir, 'state.json')
  const st = JSON.parse(fs.readFileSync(file, 'utf8'))
  const good = st.spaces.map((x) => x.id)
  // a space entry the load check drops (no usable id), and windows saved on it, on an unknown id and on a good space
  st.spaces.push({ id: 42, name: 'Damaged', profileId: st.profiles[0].id, order: 9 })
  const bounds = (x) => ({ x, y: 60, width: 900, height: 640 })
  st.settings.windows = [
    { bounds: bounds(40), spaceId: 42 },
    { bounds: bounds(120), spaceId: 'space_not_there' },
    { bounds: bounds(200), spaceId: good[1] }
  ]
  fs.writeFileSync(file, JSON.stringify(st))
  t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length >= 1, 'relaunched')
    await sleep(500)
    const s = await t.state()
    assert.equal(s.windows.length, 3, 'every saved window came back')
    assert.equal(badWindows(s).length, 0, 'a window came back on a missing space')
    assert.ok(s.windows.every((w) => good.includes(w.activeSpaceId) && !w.incognito), 'each on one of the good spaces')
    assert.ok(s.windows.some((w) => w.activeSpaceId === good[1]), 'the window saved on a good space kept it')
  } finally {
    await t.close()
  }
})

// ---------------------------------------------------------------- R5 (one launch)
await part('R5 every helper process belongs to an open window, a loaded tab or an extension page', async () => {
  const t = await launch({})
  /** helper processes, and what accounts for them: each window's own two pages, its loaded tabs, extension pages */
  const census = () =>
    t.app.evaluate(({ app, webContents }) => {
      const m = app.getAppMetrics()
      const helpers = m.filter((x) => x.type !== 'Browser')
      const renderers = new Set(m.filter((x) => x.type === 'Tab').map((x) => x.pid))
      const live = webContents.getAllWebContents().filter((wc) => !wc.isDestroyed())
      const used = new Map()
      for (const wc of live) {
        let pid = 0
        try {
          pid = wc.getOSProcessId()
        } catch {
          /* no process */
        }
        if (pid) used.set(pid, [...(used.get(pid) ?? []), wc.getType()])
      }
      return { helpers: helpers.length, renderers: renderers.size, stray: [...renderers].filter((pid) => !used.has(pid)), contents: live.filter((wc) => wc.getType() === 'window').map((wc) => wc.id) }
    })
  const owned = () =>
    t.app.evaluate(() => {
      const s = globalThis.__swyr.getState()
      return { windows: s.windows.length, loaded: s.windows.reduce((a, w) => a + w.loaded.length, 0) }
    })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await sleep(1500)
    const start = await census()
    const startOwned = await owned()
    // windows of every kind, tabs, a split, closes, the archive, a popup page
    const priv = await t.dispatch('window.newIncognito', { url: A('/r5-private') })
    const blank = await t.dispatch('window.newBlank', {})
    for (let i = 0; i < 6; i++) await t.dispatch('tab.new', { url: A('/r5-' + i) })
    await t.dispatch('split.add', { url: A('/r5-pane') })
    await t.dispatch('split.remove', { keep: false })
    for (let i = 0; i < 3; i++) await dispatchIn(t, priv, 'tab.new', { url: A('/r5-p' + i) })
    await t.dispatch('tab.archiveAllToday', {})
    for (let i = 0; i < 3; i++) await t.dispatch('tab.new', { url: A('/r5-again-' + i) })
    const mid = await census()
    assert.equal(mid.stray.length, 0, 'renderer processes no live page uses: ' + mid.stray.join(','))
    await dispatchIn(t, priv, 'window.close')
    await dispatchIn(t, blank, 'window.close')
    await t.waitFor((s) => s.windows.length === 1, 'back to one window')
    const s = await t.state()
    for (const it of s.items.filter((i) => i.kind === 'tab' && i.section === 'today')) await t.dispatch('tab.close', { id: it.id, force: true })
    await t.dispatch('tab.new', { url: A('/r5-last') })
    await sleep(2500)
    const end = await census()
    const endOwned = await owned()
    console.log('helpers', start.helpers, '->', mid.helpers, '->', end.helpers, 'windows/loaded', JSON.stringify(startOwned), JSON.stringify(endOwned))
    assert.equal(end.stray.length, 0, 'renderer processes no live page uses: ' + end.stray.join(','))
    // what is not a window's own page or a loaded tab (GPU, network, extension pages) stays as it was, give or take one
    const baseStart = start.helpers - 2 * startOwned.windows - startOwned.loaded
    const baseEnd = end.helpers - 2 * endOwned.windows - endOwned.loaded
    assert.ok(baseEnd <= baseStart + 1, `processes beyond windows and loaded tabs grew from ${baseStart} to ${baseEnd}`)
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log('restore-state: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('restore-state: all passed')
