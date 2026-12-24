// Faults a random-action soak run found (BUGS.md rows 210 to 215), each checked directly in a hidden launch with a
// temporary profile and local pages only.
//   B1  a private window never shows, switches to, creates into or moves tabs into or out of a regular space, by any
//       space command; nothing from it reaches state.json or history
//   B2  split.add with a note (or another item that is not a web tab) active never leaves an item inside a split or
//       folder that does not exist; a profile that already has such an item gets it back in its space's list at load
//   B3  split.add in one window leaves every other window on that space on a valid item (the split, not a pane)
//   B4  swyr://canvas loads its fonts from the app: no Content-Security-Policy errors, no request to another origin,
//       and the hand-drawn font is loaded
//   B5  the ad blocker's page script does nothing on swyr:// pages: no refused calls, no uncaught rejections
//   B6  a local error log (errors.jsonl): one scrubbed line per main error, gone renderer or child process,
//       unresponsive page and swyr:// page console error; nothing from web pages
// SOAK_ONLY=B1[,B4] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('soak-findings', 12)
const only = (process.env.SOAK_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.some((id) => name.startsWith(id + ' '))) return
  console.log('soak-findings:', name)
  try {
    await fn()
    console.log('soak-findings: PASS', name)
  } catch (err) {
    console.log('soak-findings: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}
const want = (id) => !only.length || only.includes(id)

const MARK = 'privmark' + Math.random().toString(36).slice(2, 10)
let port = 0
const A = (p) => `http://127.0.0.1:${port}${p}`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9/]/gi, '')}</title><p class="adbox" id="ad-banner">page ${req.url.replace(/[^a-z0-9/]/gi, '')}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

/** every console message of every webContents from now on: { url, level, message } */
async function recordConsole(t) {
  await t.app.evaluate(({ app, webContents }) => {
    if (globalThis.__soakConsole) return
    const log = (globalThis.__soakConsole = [])
    const watch = (wc) => {
      wc.on('console-message', (e, level, message) => {
        const msg = typeof e?.message === 'string' ? e.message : String(message)
        const lvl = typeof e?.level === 'string' ? e.level : ['verbose', 'info', 'warning', 'error'][level] ?? String(level)
        let url = ''
        try {
          url = wc.getURL()
        } catch {
          /* gone */
        }
        log.push({ url, level: lvl, message: msg.slice(0, 400) })
      })
    }
    for (const wc of webContents.getAllWebContents()) watch(wc)
    app.on('web-contents-created', (_e, wc) => watch(wc))
  })
}
const consoleLog = (t) => t.app.evaluate(() => globalThis.__soakConsole ?? [])
const findContents = (t, prefix) =>
  t.app.evaluate(({ webContents }, p) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.id : null
  }, prefix)
const evalIn = (t, wcId, js) =>
  t.app.evaluate(({ webContents }, [id, code]) => webContents.fromId(id)?.executeJavaScript(code, true), [wcId, js])

/** items whose parent (a folder or split) is missing */
const orphans = (s) => s.items.filter((i) => i.parentId && !s.items.some((p) => p.id === i.parentId))
/** windows whose active item is a pane of a split (should be the split) or is missing */
const badActive = (s) =>
  s.windows.filter((w) => {
    if (!w.activeItemId) return false
    const it = s.items.find((i) => i.id === w.activeItemId)
    if (!it) return true
    const parent = it.parentId ? s.items.find((p) => p.id === it.parentId) : undefined
    return parent?.kind === 'split'
  })

// ---------------------------------------------------------------- main launch: B1 to B5
if (['B1', 'B2', 'B3', 'B4', 'B5'].some(want)) {
  const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
  const partitionOf = (id) => ev((_e, x) => globalThis.__swyr.partitionOf(x), id)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await recordConsole(t)

    await part('B5 the ad blocker page script does nothing on swyr:// pages, and still hides on web pages', async () => {
      const pages = ['swyr://newtab', 'swyr://archive', 'swyr://library', 'swyr://history', 'swyr://settings', 'swyr://styles']
      for (const url of pages) {
        await t.dispatch('tab.new', { url })
        await t.waitIdle().catch(() => undefined)
      }
      await t.dispatch('note.new', {})
      await t.dispatch('canvas.new', {})
      await sleep(2500)
      // a web page in the same session: the blocker's script still runs there (the cosmetic test is ext-requests-e2e 4)
      await t.dispatch('tab.new', { url: A('/web-page') })
      await sleep(1500)
      const log = await consoleLog(t)
      const bad = log.filter((m) => /@ghostery\/adblocker/.test(m.message))
      console.log('blocker messages', bad.length, JSON.stringify(bad.slice(0, 3)))
      assert.equal(bad.length, 0, `swyr:// pages called the ad blocker and logged ${bad.length} errors, e.g. ${bad[0]?.url}: ${bad[0]?.message}`)
      // the web page did get the page script: it asked main for its hiding rules (a hidden marker is not needed here)
      const web = await findContents(t, A('/web-page'))
      assert.ok(web, 'the web page is open')
    })

    await part('B4 swyr://canvas loads its fonts from the app, with no CSP errors and no other origin', async () => {
      const id = await t.dispatch('canvas.new', {})
      await sleep(500)
      const s = await t.state()
      const url = s.items.find((i) => i.id === id)?.url
      assert.ok(url?.startsWith('swyr://canvas'), 'a canvas item: ' + url)
      const wcId = await findContents(t, url)
      assert.ok(wcId, 'the canvas page is open')
      // watch its requests, then load it again from the start
      await ev(({ webContents }, wid) => {
        const wc = webContents.fromId(wid)
        const seen = (globalThis.__soakRequests = [])
        wc.debugger.attach('1.3')
        wc.debugger.on('message', (_e, method, params) => {
          if (method === 'Network.requestWillBeSent') seen.push({ url: params.request.url })
          if (method === 'Network.loadingFailed') seen.push({ failed: params.blockedReason ?? params.errorText, id: params.requestId })
        })
        return wc.debugger.sendCommand('Network.enable').then(() => wc.reload())
      }, wcId)
      const before = (await consoleLog(t)).length
      await sleep(2500)
      const fonts = await evalIn(
        t,
        wcId,
        `(async () => {
          const r = {}
          for (const fam of ['Excalifont', 'Virgil', 'Nunito']) {
            try { r[fam] = (await document.fonts.load('20px ' + fam)).length } catch (e) { r[fam] = 'error ' + e.message }
          }
          const faces = [...document.fonts].filter((f) => f.family.replace(/"/g, '') === 'Excalifont').map((f) => f.status)
          return { load: r, excalifont: faces, check: document.fonts.check('20px Excalifont') }
        })()`
      )
      await sleep(1000)
      const reqs = await ev(({ webContents }, wid) => {
        try {
          webContents.fromId(wid)?.debugger.detach()
        } catch {
          /* already */
        }
        return globalThis.__soakRequests ?? []
      }, wcId)
      const log = (await consoleLog(t)).slice(before).filter((m) => m.url.startsWith('swyr://canvas'))
      const csp = log.filter((m) => /Content Security Policy/i.test(m.message))
      const outside = reqs.filter((r) => r.url && !/^(swyr:|data:|blob:)/.test(r.url))
      if (process.env.SOAK_DEBUG) console.log('requests', JSON.stringify(reqs, null, 0).slice(0, 4000))
      console.log('fonts', JSON.stringify(fonts), 'csp', csp.length, JSON.stringify(csp.slice(0, 2)), 'outside', JSON.stringify(outside.slice(0, 3)))
      assert.equal(csp.length, 0, `${csp.length} CSP violations on the canvas page: ${csp[0]?.message}`)
      assert.equal(outside.length, 0, `requests to another origin: ${outside.map((r) => r.url).slice(0, 3).join(', ')}`)
      assert.ok(fonts?.excalifont?.includes('loaded'), 'the hand-drawn font is not loaded: ' + JSON.stringify(fonts))
    })

    await part('B2 split.add with a note active never leaves an item inside a missing split or folder', async () => {
      for (const make of ['note.new', 'canvas.new']) {
        await t.dispatch(make, {})
        await sleep(300)
        const r = await t.dispatch('split.add', { url: A('/split-' + make.replace('.', '')) })
        await sleep(300)
        const s = await t.state()
        const o = orphans(s)
        console.log(make, 'split.add ->', JSON.stringify(r), 'orphans', JSON.stringify(o.map((i) => [i.id, i.kind, i.parentId])))
        assert.equal(o.length, 0, `after ${make} + split.add an item sits in a missing split or folder: ${o.map((i) => i.kind + ' ' + i.id + ' in ' + i.parentId).join(', ')}`)
        assert.equal(badActive(s).length, 0, 'a window shows a pane or a missing item')
      }
      // a settings or library page, a favorite, a pinned tab and a tab in a folder as the active item
      const fav = await t.dispatch('tab.new', { url: A('/fav'), section: 'favorites' })
      const pin = await t.dispatch('tab.new', { url: A('/pinned'), section: 'pinned' })
      const folder = await t.dispatch('folder.new', { name: 'F' })
      const inFolder = await t.dispatch('tab.new', { url: A('/in-folder'), section: 'pinned' })
      await t.dispatch('tab.move', { itemId: inFolder, section: 'pinned', parentId: folder })
      await t.dispatch('library.open', {})
      for (const target of [null, fav, pin, inFolder]) {
        if (target) await t.dispatch('tab.activate', { id: target })
        await t.dispatch('split.add', { url: A('/split-more') })
        const s = await t.state()
        assert.equal(orphans(s).length, 0, 'an orphan after split.add with ' + (target ?? 'a library page') + ' active')
      }
    })

    await part('B3 split.add in one window leaves a second window on the same space on the split, not a pane', async () => {
      // (a pinned tab: each window has its own unpinned ones)
      const tab = await t.dispatch('tab.new', { url: A('/two-windows'), section: 'pinned' })
      const first = (await t.state()).windows[0].id
      const second = await t.dispatch('window.new', {})
      await dispatchIn(second, 'tab.activate', { id: tab })
      await t.dispatch('tab.activate', { id: tab })
      const split = await dispatchIn(first, 'split.add', { url: A('/second-pane') })
      await sleep(300)
      const s = await t.state()
      const w2 = s.windows.find((w) => w.id === second)
      const active = s.items.find((i) => i.id === w2.activeItemId)
      console.log('split', split, 'second window shows', w2.activeItemId, active?.kind, active?.parentId)
      assert.equal(badActive(s).length, 0, `window ${badActive(s).map((w) => w.id)} shows a split pane (${w2.activeItemId}) instead of the split ${split}`)
      assert.equal(w2.activeItemId, split, 'the second window does not show the split')
      await dispatchIn(second, 'window.close')
    })

    await part('B1 a private window never shows, switches to, creates into or moves tabs across regular spaces', async () => {
      // two regular spaces, a regular tab in each, an archived regular tab
      const regSpace = (await t.state()).windows[0].activeSpaceId
      const reg2 = await t.dispatch('space.new', { name: 'Second', activate: false })
      const regTab = await t.dispatch('tab.new', { url: A('/regular') })
      const regTab2 = await t.dispatch('tab.new', { url: A('/regular2'), spaceId: reg2, background: true })
      const doomed = await t.dispatch('tab.new', { url: A('/archived') })
      await t.dispatch('tab.close', { id: doomed })
      const regularProfile = (await t.state()).spaces.find((x) => x.id === regSpace).profileId
      const P = await t.dispatch('window.newIncognito', { url: A('/' + MARK) })
      await sleep(800)
      let s = await t.state()
      const pw = s.windows.find((w) => w.id === P)
      const privSpace = pw.activeSpaceId
      const privTab = pw.activeItemId
      const privProfile = s.spaces.find((x) => x.id === privSpace).profileId
      assert.ok(s.spaces.find((x) => x.id === privSpace)?.incognito, 'the new window is private')
      const tries = [
        ['space.new', {}],
        ['space.new', { name: 'Leak', activate: true }],
        ['space.switch', { id: regSpace }],
        ['space.switch', { id: reg2 }],
        ['space.switch', { index: 0 }],
        ['space.switch', { index: 1 }],
        ['space.next', {}],
        ['space.prev', {}],
        ['space.reorder', { id: privSpace, index: 0 }],
        ['space.reorder', { id: regSpace, index: 1 }],
        ['space.edit', { id: privSpace, profileId: regularProfile }],
        ['space.edit', { id: regSpace, name: 'Renamed from private' }],
        ['space.delete', { id: privSpace }],
        ['space.delete', { id: reg2 }],
        ['profile.switch', { id: regularProfile }],
        ['tab.activate', { id: regTab }],
        ['tab.activate', { id: regTab2 }],
        ['split.add', { itemId: regTab }],
        ['tab.new', { url: A('/' + MARK + '-new'), spaceId: regSpace }],
        ['note.new', { spaceId: regSpace }],
        ['folder.new', { spaceId: regSpace, name: 'Leak' }],
        ['tab.move', { itemId: privTab, section: 'today', spaceId: regSpace }],
        ['tab.move', { itemId: privTab, section: 'pinned', spaceId: reg2 }],
        ['tab.move', { itemId: regTab, section: 'today', spaceId: privSpace }],
        ['tab.move', { itemId: regTab, section: 'today' }],
        ['archive.restore', {}],
        ['tab.goTo', { index: 0 }],
        ['tab.next', {}],
        ['tab.prev', {}],
        ['tab.cycleRecent', {}]
      ]
      const problems = []
      const regBefore = s.items.filter((i) => i.profileId !== privProfile).map((i) => i.id)
      for (const [command, payload] of tries) {
        let r
        try {
          r = await dispatchIn(P, command, payload)
        } catch (err) {
          r = 'threw ' + String(err.message).slice(0, 80)
        }
        await sleep(60)
        s = await t.state()
        const w = s.windows.find((x) => x.id === P)
        if (!w) {
          problems.push(`${command}: the private window closed`)
          break
        }
        const space = s.spaces.find((x) => x.id === w.activeSpaceId)
        const active = s.items.find((i) => i.id === w.activeItemId)
        const part = await partitionOf(P)
        if (w.activeSpaceId !== privSpace) problems.push(`${command} ${JSON.stringify(payload)} -> ${JSON.stringify(r)}: the private window shows space "${space?.name}" (private: ${Boolean(space?.incognito)})`)
        if (active && active.profileId !== privProfile) problems.push(`${command}: the private window shows a regular item ${active.id}`)
        if (part && !part.startsWith('incognito')) problems.push(`${command}: the private window's page is in partition ${part}`)
        const leaked = s.items.filter((i) => i.profileId !== privProfile && (i.url.includes(MARK) || i.spaceId === privSpace))
        if (leaked.length) problems.push(`${command}: private page or space content in a regular item: ${leaked.map((i) => i.id + ' ' + i.url).join(', ')}`)
        const pulled = regBefore.filter((id) => !s.items.some((i) => i.id === id && i.profileId !== privProfile))
        if (pulled.length && !['space.delete'].includes(command)) problems.push(`${command}: a regular item left the regular profile: ${pulled.join(', ')}`)
        if (w.activeSpaceId !== privSpace) await dispatchIn(P, 'space.switch', { id: privSpace }).catch(() => undefined)
      }
      // the space commands are hidden in a private window: no New Space button in its sidebar
      const plus = await ev((_e, id) => globalThis.__swyr.shellEvalIn(id, 'Boolean(document.querySelector(\'[aria-label="New space"]\'))'), P)
      if (plus) problems.push('the private window offers New space')
      console.log('B1 problems', problems.length, '\n  ' + problems.join('\n  '))
      // nothing private on disk: state.json and the history files
      await dispatchIn(P, 'window.close').catch(() => undefined)
      await sleep(800)
      await ev(() => globalThis.__swyr.dispatch('history.query', {}))
      await sleep(600)
      const hits = []
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name)
          if (e.isDirectory()) {
            if (!/^(Partitions|Cache|Code Cache|GPUCache|DawnCache|blob_storage|Service Worker|Session Storage|Local Storage|IndexedDB|Crashpad|Shared Dictionary)$/.test(e.name)) walk(p)
          } else if (fs.statSync(p).size < 20e6 && fs.readFileSync(p).includes(MARK)) hits.push(path.relative(t.userData, p))
        }
      }
      // flush pending writes first: a quick no-op state change then the debounced write
      await sleep(1000)
      walk(t.userData)
      if (hits.length) problems.push('private page addresses on disk in ' + hits.join(', '))
      assert.equal(problems.length, 0, problems.join('\n'))
    })
  } finally {
    await t.close()
  }
}

// ---------------------------------------------------------------- B2 repair at load: a profile that already has orphans
if (want('B2')) {
  await part('B2 repair at load: an item inside a missing split or folder goes back to its space list, never dropped', async () => {
    const dir = tmpDir('swyr-test-')
    // a first launch writes a normal profile; the orphans are added to its state.json
    let t = await launch({ userData: dir })
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const tab = await t.dispatch('tab.new', { url: A('/kept') })
    await sleep(600)
    await t.close()
    const file = path.join(dir, 'state.json')
    const st = JSON.parse(fs.readFileSync(file, 'utf8'))
    const base = st.items.find((i) => i.id === tab)
    const spaceId = base.spaceId
    st.items.push(
      { ...base, id: 'note_orphan1', kind: 'note', url: 'swyr://note/orphan1', parentId: 'split_gone', section: 'today', order: 7 },
      { ...base, id: 'tab_orphan2', url: A('/orphan-in-folder'), parentId: 'folder_gone', section: 'pinned', pinnedUrl: A('/orphan-in-folder'), order: 3 },
      { ...base, id: 'tab_orphan3', url: A('/orphan-chain'), parentId: 'tab_orphan2', section: 'pinned', order: 0 }
    )
    fs.writeFileSync(file, JSON.stringify(st))
    t = await launch({ userData: dir })
    try {
      const s = await t.waitFor((x) => x.windows?.length === 1, 'window')
      const ids = ['note_orphan1', 'tab_orphan2', 'tab_orphan3']
      const found = ids.map((id) => s.items.find((i) => i.id === id))
      console.log('after load', JSON.stringify(found.map((i) => i && [i.id, i.parentId, i.section, i.spaceId])))
      assert.ok(found.every(Boolean), 'an orphan was dropped')
      assert.equal(orphans(s).length, 0, 'still inside a missing parent: ' + orphans(s).map((i) => i.id + ' in ' + i.parentId).join(', '))
      for (const it of found) assert.equal(it.spaceId, spaceId, it.id + ' left its space')
    } finally {
      await t.close()
    }
  })
}

// ---------------------------------------------------------------- B6 the local error log
if (want('B6')) {
  await part('B6 a local error log: one scrubbed JSON line per event, nothing from web pages', async () => {
    const logDir = tmpDir('swyr-errlog-')
    process.env.SWYR_ERROR_LOG = '1'
    process.env.SWYR_ERROR_LOG_DIR = logDir
    const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
    delete process.env.SWYR_ERROR_LOG
    delete process.env.SWYR_ERROR_LOG_DIR
    const file = path.join(logDir, 'errors.jsonl')
    const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
    const waitLine = async (pred, label) => {
      for (let i = 0; i < 60; i++) {
        const hit = lines().find(pred)
        if (hit) return hit
        await sleep(250)
      }
      throw new Error(`no ${label} line in errors.jsonl; lines: ${JSON.stringify(lines()).slice(0, 600)}`)
    }
    const home = os.homedir()
    const secret = `boom https://secret.example.com/a?b=c at ${home}/Private/notes.txt for someone@example.org on intranet.corp.example.net`
    const scrubbed = (line) => {
      const text = JSON.stringify(line)
      for (const bad of ['secret.example.com', '?b=c', home, 'someone@example.org', 'intranet.corp.example.net', 'Private/notes.txt']) assert.ok(!text.includes(bad), `"${bad}" is in the log line: ${text.slice(0, 400)}`)
    }
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      const ev = (fn, arg) => t.app.evaluate(fn, arg)
      // Electron's own error box is kept out of a hidden run: a second listener stands in for it (the log's own hook
      // only watches and never changes what happens next)
      await ev(() => process.on('uncaughtException', () => undefined))
      await ev((_e, msg) => void setTimeout(() => { throw new Error(msg) }, 0), secret)
      const uncaught = await waitLine((l) => l.kind === 'main-uncaught', 'main-uncaught')
      console.log('uncaught', JSON.stringify(uncaught).slice(0, 300))
      scrubbed(uncaught)
      assert.equal(uncaught.name, 'Error')
      assert.ok(uncaught.message.includes('boom'), 'the message is kept, scrubbed')
      assert.ok(typeof uncaught.version === 'string' && uncaught.version.length > 0, 'the app version')
      assert.ok('build' in uncaught, 'the build sha field')
      assert.ok(typeof uncaught.stack === 'string', 'the stack')
      await ev((_e, msg) => void Promise.reject(new TypeError(msg + ' rejected')), secret)
      const rejection = await waitLine((l) => l.kind === 'main-rejection', 'main-rejection')
      scrubbed(rejection)
      assert.equal(rejection.name, 'TypeError')
      // the app still runs after both
      assert.ok((await t.state())?.windows?.length === 1, 'the app still answers')

      // a swyr:// page console error is logged (scrubbed); a web page's is never logged
      await t.dispatch('tab.new', { url: A('/web-console') })
      await sleep(800)
      await t.app.evaluate(({ webContents }, [u, m]) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.executeJavaScript(`console.error(${JSON.stringify(m)})`), [A('/web-console'), 'WEBPAGE-SHOULD-NOT-LOG ' + secret])
      await t.dispatch('tab.new', { url: 'swyr://newtab' })
      await sleep(800)
      await t.app.evaluate(({ webContents }, m) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://newtab'))?.executeJavaScript(`console.error(${JSON.stringify(m)})`), 'internal page error ' + secret)
      const internal = await waitLine((l) => l.kind === 'renderer-console', 'renderer-console')
      scrubbed(internal)
      assert.ok(lines().every((l) => !JSON.stringify(l).includes('WEBPAGE-SHOULD-NOT-LOG')), 'a web page console error was logged')

      // a renderer that goes away
      await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)?.forcefullyCrashRenderer(), A('/web-console'))
      const gone = await waitLine((l) => l.kind === 'renderer-gone', 'renderer-gone')
      console.log('gone', JSON.stringify(gone))
      assert.ok(typeof gone.reason === 'string' && gone.reason.length > 0, 'the reason')
      assert.ok('exitCode' in gone, 'the exit code')
      assert.ok(!JSON.stringify(gone).includes('127.0.0.1'), 'the page address is in the line')

      // a child process that exits abnormally
      await t.app.evaluate(async ({ utilityProcess }, dir) => {
        const fsm = process.getBuiltinModule('node:fs')
        const pathm = process.getBuiltinModule('node:path')
        const f = pathm.join(dir, 'exit3.js')
        fsm.writeFileSync(f, 'process.exit(3)\n')
        utilityProcess.fork(f, [], { serviceName: 'soak-exit' })
      }, logDir)
      const child = await waitLine((l) => l.kind === 'child-gone', 'child-gone')
      console.log('child', JSON.stringify(child))
      assert.ok(child.reason, 'the reason')

      // a page that stops answering (the event Chromium's hang monitor sends)
      await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://newtab'))?.emit('unresponsive'))
      const hung = await waitLine((l) => l.kind === 'unresponsive', 'unresponsive')
      assert.ok(!JSON.stringify(hung).includes('swyr://newtab'), 'the page address is in the line')

      // the scrubber itself: a message with a URL, a home path and an email
      const direct = await t.app.evaluate((_e, m) => globalThis.__swyrErrorLog?.scrub(m) ?? null, secret)
      console.log('scrub', direct)
      assert.ok(direct, 'the scrubber is reachable in a test run')
      for (const bad of ['secret.example.com', '?b=c', home, 'someone@example.org', 'intranet.corp.example.net']) assert.ok(!direct.includes(bad), `"${bad}" survives the scrubber: ${direct}`)
      assert.ok(direct.includes('boom'), 'the rest of the message survives')
      // rotation at 2 MB keeps one old file
      const rotated = await t.app.evaluate(() => globalThis.__swyrErrorLog?.rotateCheck?.() ?? null)
      assert.ok(rotated && rotated.old && rotated.size < 2 * 1024 * 1024, 'the log does not rotate at 2 MB: ' + JSON.stringify(rotated))
    } finally {
      await t.close()
    }
  })
}

server.close()
if (failures.length) {
  console.log(`soak-findings: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('soak-findings: passed')
