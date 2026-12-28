// Behaviour suite: end-to-end checks of what a person does in swyr, through the real input path where possible
// (key and mouse events sent into the shell, overlay and page contents, so before-input-event and the renderers see
// them as they would from the keyboard). One hidden launch against a temporary profile and local fixture servers
// (qa/behaviour-server.mjs: HTTP pages and a self-signed HTTPS server, no network), then relaunches of the same
// profile for the session checks. Writes qa/out/behaviour-results.json as {"checks":[{"name","group","pass","detail"}]}
// and exits 0 whenever the suite ran.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, sleep } from '../tests/harness.mjs'
import { watchdog } from './watchdog.mjs'
import { startServers } from './behaviour-server.mjs'

watchdog('behaviour', 25)

process.env.SWYR_WARM_TABS ??= '2'
const outDir = path.join(repo, 'qa/out')
fs.mkdirSync(outDir, { recursive: true })
const resultsFile = path.join(outDir, 'behaviour-results.json')

const S = await startServers()
const A = S.A
const B = S.B
const server = S

const checks = []
function save() {
  fs.writeFileSync(resultsFile, JSON.stringify({ checks }, null, 2) + '\n')
}

// An app that goes away mid-run (it crashed, or someone quit it) is reported as that, loudly, and the suite stops:
// otherwise the check that was running and every one after it would fail with misleading timeouts.
let unexpectedExit = null
const expectedExits = new WeakSet()
/** watch a launched app for an exit nobody asked for; its close() and expectExit() mark the exits that are fine */
function watchExit(handle, label) {
  const proc = handle.app.process()
  const close = handle.close
  handle.close = (opts) => (expectedExits.add(proc), close(opts))
  handle.expectExit = () => expectedExits.add(proc)
  proc.once('exit', (code, signal) => {
    if (!expectedExits.has(proc) && !unexpectedExit) unexpectedExit = { label, pid: proc.pid, code, signal }
  })
  return handle
}
/** when the app exited unexpectedly: record it against the check that was running, save and exit non-zero */
async function stopIfAppGone(during) {
  if (!unexpectedExit) await sleep(300) // the exit event can trail the failed call by a moment
  if (!unexpectedExit) return
  const u = unexpectedExit
  const detail = `app exited unexpectedly (${u.label} app, pid ${u.pid}, ${u.signal ? 'signal ' + u.signal : 'exit code ' + u.code}) during "${during}"; the remaining checks did not run`
  checks.push({ name: 'app exited unexpectedly', group: 'session', pass: false, detail })
  save()
  console.log(`behaviour: FAIL ${detail}`)
  server.close()
  process.exit(1)
}

let t
try {
  t = watchExit(await launch({ log: process.env.SWYR_TEST_LOG === '1' }), 'main')
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
} catch (err) {
  checks.push({ name: 'app launches', group: 'session', pass: false, detail: String(err?.message ?? err).slice(0, 400) })
  save()
  server.close()
  console.log('behaviour: the app did not launch')
  process.exit(0)
}

const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
const itemByUrl = (s, part) => s.items.find((i) => i.kind === 'tab' && (i.url || '').includes(part))

/** send input events to 'page' (the active tab or focused pane), 'shell' or 'overlay' of the first window */
const send = (target, events) => ev((_e, [target, evs]) => globalThis.__swyr.sendInput(target, evs), [target, events])

/** a key press; Option goes down first, as under a finger: the app then asks the page whether it is in a text field */
const key = (keyCode, modifiers = []) => {
  const press = [
    { type: 'keyDown', keyCode, modifiers },
    { type: 'keyUp', keyCode, modifiers }
  ]
  return modifiers.join() === 'alt' ? [{ type: 'keyDown', keyCode: 'Alt', modifiers }, { wait: 150 }, ...press, { type: 'keyUp', keyCode: 'Alt' }] : press
}
const typeText = (text) => [...text].map((ch) => ({ type: 'char', keyCode: ch }))
const enter = (modifiers = []) => [{ type: 'keyDown', keyCode: 'Return', modifiers }, { type: 'char', keyCode: '\r', modifiers }, { type: 'keyUp', keyCode: 'Return', modifiers }]
const escape = () => [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }]

/** press a key on the page until the state shows its effect (a key sent while a page swaps documents is lost) */
async function press(target, keyCode, modifiers, pred, label, ms = 4000) {
  for (let attempt = 1; ; attempt++) {
    assert.ok(await send(target, key(keyCode, modifiers)), target + ' ready for ' + label)
    try {
      return await t.waitFor(pred, label, ms)
    } catch (err) {
      if (attempt >= 2) throw err
    }
  }
}

const wcJs = (prefix, code) =>
  ev(async ({ webContents }, [p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, true) : '__no_contents__'
  }, [prefix, code])
const shellJs = (code) => wcJs('swyr://shell', code)
const overlayJs = (code) => wcJs('swyr://overlay', code)
async function tabEval(code) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ev((_e, c) => globalThis.__swyr.evalInActiveTab(c), code)
    } catch (err) {
      if (attempt >= 4 || !/disposed|Script failed|destroyed/i.test(String(err?.message))) throw err
      await sleep(500)
    }
  }
}
/** which contents has keyboard focus: 'page', 'overlay', 'shell' or null */
const focusOf = () => ev(() => globalThis.__swyr.focusedTarget())

async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === id)
    return it && it.title && !win(s).tabs[id]?.loading
  }, 'loaded ' + url)
  await t.waitIdle()
  return id
}
const loadedActive = (part) => (s) => active(s)?.url?.includes(part) && !win(s).tabs[win(s).activeItemId]?.loading

// SWYR_BEHAVIOUR_ONLY=<regex>: run only the checks whose "group name" matches (for working on a few checks)
const only = process.env.SWYR_BEHAVIOUR_ONLY ? new RegExp(process.env.SWYR_BEHAVIOUR_ONLY, 'i') : null

async function check(group, name, fn) {
  if (only && !only.test(`${group} ${name}`)) return
  const t0 = Date.now()
  try {
    const detail = await fn()
    checks.push({ name, group, pass: true, detail: (detail ? String(detail) + '; ' : '') + `${Date.now() - t0} ms` })
    console.log(`PASS ${name}`)
  } catch (err) {
    await stopIfAppGone(name)
    const detail = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 500)
    checks.push({ name, group, pass: false, detail })
    console.log(`FAIL ${name}: ${detail}`)
    // leave the window in a known state for the next check
    await t.dispatch('overlay.close').catch(() => null)
  }
  save()
}

let sessionBefore = null
let failedTab = null

try {
  let s = await t.waitFor((s) => s.windows?.length === 1 && s.spaces.length === 1, 'initial state')
  await t.dispatch('space.edit', { theme: { appearance: 'light' } })
  const home = s.spaces[0].id
  await open(A('/p/Start'))

  await check('tabs', 'new tab: Cmd+T, type a URL, Enter opens it in a new tab', async () => {
    s = await t.state()
    const before = s.items.filter((i) => i.kind === 'tab').length
    await press('page', 'T', ['meta'], (s) => win(s).overlay?.kind === 'commandbar' && win(s).overlay.mode === 'new', 'cmd+t opens the bar in new-tab mode')
    await sleep(400)
    assert.ok(await send('overlay', typeText(A('/p/Typed'))), 'overlay ready')
    await sleep(500)
    assert.ok(await send('overlay', enter()), 'overlay ready for Enter')
    s = await t.waitFor(loadedActive('/p/Typed'), 'typed URL loaded in the active tab', 8000)
    assert.equal(s.items.filter((i) => i.kind === 'tab').length, before + 1, 'one more tab')
    assert.equal(win(s).overlay, null, 'bar closed')
  })

  await check('tabs', 'close tab: Cmd+W closes the active tab', async () => {
    s = await t.state()
    const id = win(s).activeItemId
    await press('page', 'W', ['meta'], (s) => !s.items.some((i) => i.id === id), 'cmd+w closed it')
  })

  await check('tabs', 'reopen closed tab: Cmd+Shift+T brings it back', async () => {
    await press('page', 'T', ['meta', 'shift'], (s) => active(s)?.url?.includes('/p/Typed'), 'cmd+shift+t reopened the closed tab')
  })

  await check('tabs', 'reopen closed tab: the tab returns to its place in the list', async () => {
    const order = (s) => s.items.filter((i) => i.kind === 'tab' && i.section === 'today' && i.spaceId === home && !i.parentId).sort((a, b) => a.order - b.order).map((i) => i.url)
    const ids = [await open(A('/p/RA')), await open(A('/p/RB')), await open(A('/p/RC'))]
    await t.dispatch('tab.activate', { id: ids[1] })
    await t.waitFor(loadedActive('/p/RB'), 'middle tab active')
    s = await t.state()
    const before = order(s)
    await press('page', 'W', ['meta'], (s) => !s.items.some((i) => i.id === ids[1]), 'closed the middle tab')
    s = await press('page', 'T', ['meta', 'shift'], (s) => active(s)?.url?.includes('/p/RB'), 'reopened it')
    assert.deepEqual(order(s), before, 'same order as before the close')
  })

  await check('tabs', 'new tab: Cmd+T then Esc leaves the tabs as they were', async () => {
    s = await t.state()
    const before = s.items.filter((i) => i.kind === 'tab').length
    const was = win(s).activeItemId
    await press('page', 'T', ['meta'], (s) => win(s).overlay?.kind === 'commandbar', 'cmd+t opens the bar')
    await sleep(300)
    await send('overlay', typeText('abc'))
    await sleep(200)
    await send('overlay', escape())
    s = await t.waitFor((s) => win(s).overlay === null, 'esc closed the bar', 4000)
    assert.equal(s.items.filter((i) => i.kind === 'tab').length, before, 'no tab added')
    assert.equal(win(s).activeItemId, was, 'same tab active')
    await sleep(300)
    assert.equal(await focusOf(), 'page', 'focus back on the page')
  })

  let tabs
  await check('tabs', 'tab switching: Cmd+Alt+Down/Up and Cmd+N move between tabs', async () => {
    await open(A('/p/Two'))
    await open(A('/p/Three'))
    s = await t.state()
    const today = s.items.filter((i) => i.section === 'today' && i.spaceId === home && !i.parentId).sort((a, b) => a.order - b.order)
    tabs = today.map((i) => i.id)
    const cur = win(s).activeItemId
    const idx = tabs.indexOf(cur)
    assert.ok(idx >= 0, 'active tab is in Today')
    // previous then next
    s = await press('page', 'Up', ['meta', 'alt'], (s) => win(s).activeItemId !== cur, 'cmd+alt+up moved')
    const prev = win(s).activeItemId
    await press('page', 'Down', ['meta', 'alt'], (s) => win(s).activeItemId === cur, 'cmd+alt+down came back')
    // Cmd+1 goes to the first sidebar item
    s = await press('page', '1', ['meta'], (s) => win(s).activeItemId !== cur, 'cmd+1 moved')
    return `prev ${prev.slice(0, 6)}, cmd+1 ${win(s).activeItemId.slice(0, 6)}`
  })

  await check('keyboard', 'command bar: Cmd+L, type, Esc closes it and the page has focus again', async () => {
    const id = await open(A('/p/Focus'))
    await t.dispatch('tab.activate', { id })
    await t.waitIdle()
    // put focus in the page first, the way a click would
    await send('page', [{ type: 'mouseDown', x: 200, y: 200, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 200, y: 200, button: 'left', clickCount: 1 }])
    await sleep(200)
    await press('page', 'L', ['meta'], (s) => win(s).overlay?.kind === 'commandbar' && win(s).overlay.mode === 'current', 'cmd+l opens the bar on this tab')
    await sleep(400)
    assert.equal(await focusOf(), 'overlay', 'the bar has focus while open')
    await send('overlay', typeText('zzz'))
    await sleep(300)
    const typed = await overlayJs(`document.activeElement?.value ?? ''`)
    assert.ok(String(typed).includes('zzz'), 'typed text is in the bar: ' + typed)
    await send('overlay', escape())
    s = await t.waitFor((s) => win(s).overlay === null, 'esc closed the bar', 4000)
    assert.ok(active(s).url.includes('/p/Focus'), 'still on the same page')
    await sleep(300)
    const f = await focusOf()
    assert.equal(f, 'page', 'focus returned to the page')
    // and keys typed now reach the page
    await tabEval(`window.__keys = ''; document.addEventListener('keydown', (e) => (window.__keys += e.key)); true`)
    await send('page', key('X'))
    await sleep(300)
    assert.equal(await tabEval('window.__keys'), 'x', 'the page receives the next key')
  })

  await check('keyboard', 'find bar: typing keeps the text and Enter cycles matches', async () => {
    await open(A('/find'))
    // Cmd+F goes to the page first (pageFirst, as in other browsers, so a page with its own find keeps it); a press the page
    // leaves unhandled reaches the menu bar, whose Find… item opens swyr's bar. A synthetic press carries no NSEvent,
    // so it never reaches the menu bar: the press is sent to the page, then that last hop is run as the menu bar would
    // (tests/find-page-first.mjs does the same)
    await tabEval(`window.__findKeys = []; addEventListener('keydown', (e) => window.__findKeys.push(e.key + ':' + e.defaultPrevented)); true`)
    assert.ok(await send('page', key('F', ['meta'])), 'page ready for cmd+f')
    for (let i = 0; i < 40 && !(await tabEval('window.__findKeys.length')); i++) await sleep(100)
    assert.deepEqual(await tabEval('window.__findKeys'), ['f:false'], 'cmd+f reached the page and the page left it unhandled')
    const findItem = await ev(({ Menu }) => {
      const it = Menu.getApplicationMenu().items.find((m) => m.label === 'Edit').submenu.items.find((x) => x.label === 'Find…')
      return it && { accelerator: it.accelerator, registered: it.registerAccelerator !== false, enabled: it.enabled }
    })
    assert.deepEqual(findItem, { accelerator: 'Cmd+F', registered: true, enabled: true }, 'Find… holds Cmd+F as a live menu key')
    await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'Edit').submenu.items.find((x) => x.label === 'Find…').click())
    await t.waitFor((s) => win(s).overlay?.kind === 'find', 'cmd+f opens find', 4000)
    await sleep(400)
    // type one key at a time, like a person, with state pushes coming back between keys
    for (const ch of 'apple') {
      await send('overlay', typeText(ch))
      await sleep(120)
    }
    s = await t.waitFor((s) => win(s).overlay?.kind === 'find' && win(s).overlay.matches === 3, 'three matches', 5000)
    const value = await overlayJs(`document.querySelector('input[aria-label="Find"]').value`)
    assert.equal(value, 'apple', 'the field keeps every typed letter')
    const first = win(s).overlay.active
    await send('overlay', enter())
    s = await t.waitFor((s) => win(s).overlay?.active === (first % 3) + 1, 'enter goes to the next match', 4000)
    await send('overlay', enter())
    s = await t.waitFor((s) => win(s).overlay?.active === ((first + 1) % 3) + 1, 'enter again', 4000)
    await send('overlay', enter(['shift']))
    s = await t.waitFor((s) => win(s).overlay?.active === (first % 3) + 1, 'shift+enter goes back', 4000)
    assert.equal(await overlayJs(`document.querySelector('input[aria-label="Find"]').value`), 'apple', 'text kept after cycling')
    await send('overlay', escape())
    await t.waitFor((s) => win(s).overlay === null, 'esc closes find', 4000)
    await sleep(300)
    assert.equal(await focusOf(), 'page', 'focus back on the page after find')
  })

  await check('navigation', 'back and forward: Cmd+[ and Cmd+] walk the history', async () => {
    const id = await open(A('/p/HistOne'))
    await t.dispatch('tab.navigate', { itemId: id, url: A('/p/HistTwo') })
    await t.waitFor(loadedActive('/p/HistTwo'), 'second page')
    await t.waitIdle()
    await press('page', '[', ['meta'], loadedActive('/p/HistOne'), 'cmd+[ goes back', 6000)
    await t.waitIdle()
    await press('page', ']', ['meta'], loadedActive('/p/HistTwo'), 'cmd+] goes forward', 6000)
  })

  await check('tabs', 'pin and unpin: Cmd+D toggles the active tab into Pinned and back', async () => {
    const id = await open(A('/p/PinMe'))
    s = await press('page', 'D', ['meta'], (s) => s.items.find((i) => i.id === id)?.section === 'pinned', 'cmd+d pins')
    assert.ok(s.items.find((i) => i.id === id).pinnedUrl?.includes('/p/PinMe'), 'pinned URL recorded')
    await sleep(300)
    assert.equal(await shellJs(`Boolean(document.querySelector('[data-section="pinned"] [data-item="${id}"]'))`), true, 'row under Pinned')
    s = await press('page', 'D', ['meta'], (s) => s.items.find((i) => i.id === id)?.section === 'today', 'cmd+d again unpins')
    assert.equal(s.items.find((i) => i.id === id).pinnedUrl, null)
  })

  // drag helpers (real mouse events on the shell)
  const rectOf = async (selector) => {
    const r = await shellJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height } })()`)
    assert.ok(r && r !== '__no_contents__', 'no element for ' + selector)
    return r
  }
  async function drag(fromSel, toSel) {
    const a = await rectOf(fromSel)
    const sx = Math.round(a.x + a.w / 2)
    const sy = Math.round(a.y + a.h / 2)
    await send('shell', [
      { type: 'mouseMove', x: sx, y: sy },
      { type: 'mouseDown', x: sx, y: sy, button: 'left', clickCount: 1 },
      { wait: 60 },
      { type: 'mouseMove', x: sx + 3, y: sy + 3, modifiers: ['leftButtonDown'] },
      { wait: 30 },
      { type: 'mouseMove', x: sx + 8, y: sy + 8, modifiers: ['leftButtonDown'] },
      { wait: 120 }
    ])
    const b = await rectOf(toSel)
    const tx = Math.round(b.x + b.w / 2)
    const ty = Math.round(b.y + b.h / 2)
    const moves = []
    for (let i = 1; i <= 8; i++) moves.push({ type: 'mouseMove', x: Math.round(sx + ((tx - sx) * i) / 8), y: Math.round(sy + ((ty - sy) * i) / 8), modifiers: ['leftButtonDown'] }, { wait: 25 })
    await send('shell', [...moves, { wait: 120 }, { type: 'mouseMove', x: tx, y: ty, modifiers: ['leftButtonDown'] }, { wait: 120 }, { type: 'mouseUp', x: tx, y: ty, button: 'left', clickCount: 1 }])
    await sleep(400)
  }

  await check('tabs', 'move tab: drag a Today tab onto a folder, then move it to another space', async () => {
    const id = await open(A('/p/Mover'))
    const folder = await t.dispatch('folder.new', { name: 'Box', section: 'pinned' })
    await sleep(500)
    await drag(`[data-item="${id}"]`, `[data-item="${folder}"]`)
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.parentId === folder, 'dropped into the folder', 5000)
    assert.equal(s.items.find((i) => i.id === id).section, 'pinned')
    const other = await t.dispatch('space.new', { name: 'Other', icon: 'leaf', activate: false })
    await sleep(400)
    await drag(`[data-item="${id}"]`, `[data-space="${other}"]`)
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.spaceId === other, 'moved to the other space by drag', 5000)
    await t.dispatch('space.switch', { id: home })
    await t.waitFor((s) => win(s).activeSpaceId === home, 'home again')
  })

  await check('tabs', 'split view: Ctrl+Shift+= opens, Ctrl+Shift+] moves focus, Ctrl+Shift+- closes', async () => {
    const left = await open(A('/p/LeftPane'))
    await t.dispatch('tab.activate', { id: left })
    await t.waitIdle()
    s = await press('page', '=', ['control', 'shift'], (s) => active(s)?.kind === 'split', 'ctrl+shift+= made a split', 6000)
    const split = active(s)
    assert.equal(split.panes.itemIds.length, 2, 'two panes')
    await t.waitIdle()
    await sleep(500)
    const pane0 = win(s).focusedPane
    s = await press('page', ']', ['control', 'shift'], (s) => win(s).focusedPane !== pane0, 'ctrl+shift+] moved focus')
    await sleep(300)
    assert.equal(await focusOf(), 'page', 'keyboard focus is in the focused pane')
    const p1 = win(s).focusedPane
    s = await press('page', '[', ['control', 'shift'], (s) => win(s).focusedPane !== p1, 'ctrl+shift+[ moved focus back')
    s = await press('page', '-', ['control', 'shift'], (s) => active(s)?.kind !== 'split', 'ctrl+shift+- closed the split', 6000)
    assert.equal(win(s).paneRects.length, 1, 'one pane left')
  })

  await check('downloads', 'download: clicking a download link saves the file and lists it in Downloads', async () => {
    await t.dispatch('downloads.setDirectory', { path: path.join(t.userData, 'dl') })
    await open(A('/download'))
    const r = await tabEval(`(() => { const a = document.getElementById('dl').getBoundingClientRect(); return { x: a.x + a.width / 2, y: a.y + a.height / 2 } })()`)
    await send('page', [
      { type: 'mouseMove', x: Math.round(r.x), y: Math.round(r.y) },
      { type: 'mouseDown', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 }
    ])
    s = await t.waitFor((s) => (s.downloads || []).some((d) => d.filename === 'behaviour-file.txt' && d.state === 'completed'), 'download completed', 10000)
    assert.equal(fs.readFileSync(path.join(t.userData, 'dl', 'behaviour-file.txt'), 'utf8'), 'hello from the behaviour suite')
    await t.dispatch('downloads.open', { show: true })
    await sleep(600)
    const shown = await shellJs(`document.body.innerText.includes('behaviour-file.txt')`)
    await t.dispatch('downloads.open', { show: false })
    assert.equal(shown, true, 'the downloads panel lists the file')
  })

  await check('keyboard', 'rebound shortcut: a new key runs the command and the old key no longer does', async () => {
    const r = await t.dispatch('shortcuts.set', { id: 'tab.togglePin', accelerator: 'Cmd+Shift+Y' })
    assert.equal(r?.ok, true, 'rebound: ' + JSON.stringify(r))
    const id = await open(A('/p/Rebound'))
    await send('page', key('D', ['meta']))
    await sleep(800)
    assert.equal((await t.state()).items.find((i) => i.id === id).section, 'today', 'the old key does nothing')
    await press('page', 'Y', ['meta', 'shift'], (s) => s.items.find((i) => i.id === id)?.section === 'pinned', 'the new key pins')
    const menu = await ev(({ Menu }) => {
      const find = (items) => {
        for (const m of items) {
          if (m.label === 'Unpin Tab' || m.label === 'Pin Tab') return m.accelerator ?? null
          if (m.submenu) {
            const f = find(m.submenu.items)
            if (f !== undefined) return f
          }
        }
        return undefined
      }
      return find(Menu.getApplicationMenu().items)
    })
    await t.dispatch('shortcuts.reset', { id: 'tab.togglePin' })
    assert.equal(menu, 'Cmd+Shift+Y', 'the menu bar shows the new key')
    // a key another command owns is refused
    const clash = await t.dispatch('shortcuts.set', { id: 'tab.togglePin', accelerator: 'Cmd+W' })
    assert.equal(clash?.ok, false, 'a taken key is refused: ' + JSON.stringify(clash))
  })

  await check('navigation', 'target=_blank: clicking the link opens the page in a new foreground tab', async () => {
    const from = await open(A('/blank'))
    s = await t.state()
    const before = s.items.filter((i) => i.kind === 'tab').length
    const r = await tabEval(`(() => { const a = document.getElementById('nw').getBoundingClientRect(); return { x: a.x + a.width / 2, y: a.y + a.height / 2 } })()`)
    await send('page', [
      { type: 'mouseMove', x: Math.round(r.x), y: Math.round(r.y) },
      { type: 'mouseDown', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 }
    ])
    s = await t.waitFor((s) => itemByUrl(s, '/p/Opened'), 'a tab for the link', 6000)
    assert.equal(s.items.filter((i) => i.kind === 'tab').length, before + 1, 'exactly one new tab')
    s = await t.waitFor(loadedActive('/p/Opened'), 'the new tab is active and loaded', 6000)
    assert.ok(s.items.some((i) => i.id === from), 'the source tab stays')
  })

  await check('navigation', 'Cmd+click on a link opens it in a background tab', async () => {
    const from = await open(A('/blank'))
    await tabEval(`document.getElementById('nw').removeAttribute('target'); document.getElementById('nw').href = '/p/Background'; true`)
    const r = await tabEval(`(() => { const a = document.getElementById('nw').getBoundingClientRect(); return { x: a.x + a.width / 2, y: a.y + a.height / 2 } })()`)
    const x = Math.round(r.x)
    const y = Math.round(r.y)
    await send('page', [
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1, modifiers: ['meta'] },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1, modifiers: ['meta'] }
    ])
    s = await t.waitFor((s) => itemByUrl(s, '/p/Background'), 'a tab for the link', 6000)
    await sleep(500)
    s = await t.state()
    assert.equal(win(s).activeItemId, from, 'the source tab stays in front')
    assert.ok(active(s).url.includes('/blank'), 'the source page did not navigate')
  })

  await check('dialogs', 'permission prompt: clicking Allow grants it and the answer sticks', async () => {
    await open(B('/perm'))
    const ask = `Notification.requestPermission().then((p) => { document.title = 'perm:' + p })`
    await tabEval(ask)
    s = await t.waitFor((s) => win(s).overlay?.kind === 'permission', 'permission prompt', 8000)
    assert.equal(win(s).overlay.permission, 'notifications')
    await sleep(500)
    const clicked = await overlayJs(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === 'Allow'); if (!b) return false; b.click(); return true })()`)
    assert.equal(clicked, true, 'an Allow button')
    await t.waitFor((s) => win(s).overlay === null, 'prompt closed', 4000)
    await sleep(400)
    assert.equal(await tabEval('document.title'), 'perm:granted')
    s = await t.state()
    assert.equal(s.settings.sitePermissions?.[B('')]?.notifications, 'allow', 'remembered for the site')
    // asked again after a reload: no prompt, still granted
    await t.dispatch('tab.reload')
    await t.waitFor((s) => !win(s).tabs[win(s).activeItemId]?.loading, 'reloaded')
    await t.waitIdle()
    await tabEval(`document.title = 'again'; ${ask}`)
    await sleep(800)
    assert.notEqual((await t.state()).windows[0].overlay?.kind, 'permission', 'no second prompt')
    assert.equal(await tabEval('document.title'), 'perm:granted')
  })

  await check('tabs', 'favorites: Opt+1 and Opt+2 open the first and second favorite', async () => {
    const f1 = await open(A('/p/FavOne'))
    await t.dispatch('tab.favorite', { id: f1 })
    const f2 = await open(A('/p/FavTwo'))
    await t.dispatch('tab.favorite', { id: f2 })
    s = await t.waitFor((s) => [f1, f2].every((id) => s.items.find((i) => i.id === id)?.section === 'favorites'), 'two favorites')
    const favs = s.items.filter((i) => i.section === 'favorites').sort((a, b) => a.order - b.order).map((i) => i.id)
    await open(A('/p/NotFav'))
    await press('page', '1', ['alt'], (s) => win(s).activeItemId === favs[0], 'opt+1 opens the first favorite')
    await t.waitIdle()
    await press('page', '2', ['alt'], (s) => win(s).activeItemId === favs[1], 'opt+2 opens the second favorite')
  })

  await check('tabs', 'sidebar: a long Today list scrolls so the last tab can be reached', async () => {
    for (let i = 0; i < 12; i++) await t.dispatch('tab.new', { url: A('/p/Filler' + i), background: true })
    s = await t.waitFor((s) => s.items.filter((i) => (i.url || '').includes('/p/Filler')).length === 12, 'twelve more tabs')
    const last = s.items.filter((i) => i.section === 'today' && i.spaceId === home && !i.parentId).sort((a, b) => a.order - b.order).at(-1).id
    await sleep(500)
    const probe = await shellJs(`(() => {
      const row = document.querySelector('[data-item="${last}"]')
      row.scrollIntoView({ block: 'center' })
      const b = row.getBoundingClientRect()
      const e = document.elementFromPoint(b.x + 24, b.y + b.height / 2)
      return { y: Math.round(b.y), h: innerHeight, reached: Boolean(e && row.contains(e)) }
    })()`)
    assert.ok(probe.reached, 'the last row is on screen and takes the pointer: ' + JSON.stringify(probe))
  })

  await check('tabs', 'close tab: the close button on a sidebar row closes that tab', async () => {
    const id = await open(A('/p/CloseByMouse'))
    await sleep(400)
    // a long Today list scrolls; bring the row on screen the way a person would scroll to it
    await shellJs(`document.querySelector('[data-item="${id}"]')?.scrollIntoView({ block: 'center' }); true`)
    // the overlay scrollbar shown by the scroll sits over the row's right edge until it fades
    await sleep(2000)
    const r = await rectOf(`[data-item="${id}"]`)
    const cx = Math.round(r.x + r.w / 2)
    const cy = Math.round(r.y + r.h / 2)
    await send('shell', [{ type: 'mouseMove', x: cx, y: cy }])
    await sleep(300)
    const btn = await shellJs(`(() => { const b = document.querySelector('[data-item="${id}"] button[aria-label="Archive tab"]'); if (!b) return null; const x = b.getBoundingClientRect(); return { x: x.x + x.width / 2, y: x.y + x.height / 2 } })()`)
    assert.ok(btn, 'a close button on the hovered row')
    await send('shell', [
      { type: 'mouseMove', x: Math.round(btn.x), y: Math.round(btn.y) },
      { type: 'mouseDown', x: Math.round(btn.x), y: Math.round(btn.y), button: 'left', clickCount: 1 },
      { type: 'mouseUp', x: Math.round(btn.x), y: Math.round(btn.y), button: 'left', clickCount: 1 }
    ])
    const hit = await shellJs(`(() => { try { const e = document.elementFromPoint(${Math.round(btn.x)}, ${Math.round(btn.y)}); let n = document.querySelector('[data-item="${id}"]'); const row = n.getBoundingClientRect(); while (n && !(n.scrollHeight > n.clientHeight + 1)) n = n.parentElement; const cls = (x) => (x && x.getAttribute && x.getAttribute('class') || '').slice(0, 70); return 'H=' + innerHeight + ' rowY=' + Math.round(row.y) + ' scroller=' + (n ? cls(n) + ' sbw=' + (n.offsetWidth - n.clientWidth) + ' rowR=' + Math.round(row.right) + ' st=' + n.scrollTop + ' sh=' + n.scrollHeight + ' ch=' + n.clientHeight + ' ov=' + getComputedStyle(n).overflowY : 'none') + ' | hit=' + (e ? e.tagName + ' ' + cls(e) + ' / ' + cls(e.parentElement) : 'none') } catch (err) { return 'probe error ' + err.message } })()`)
    await t.waitFor((s) => !s.items.some((i) => i.id === id), `tab closed by its button (button at ${Math.round(btn.x)},${Math.round(btn.y)}: ${hit})`, 4000)
  })

  // ===================================================================== pass 2: what Chromium's own UI used to do

  /** centre of an element in the active page (iframe: a selector inside a same-origin frame) */
  const pageRect = async (sel, frameSel) => {
    const r = await tabEval(`(() => {
      let doc = document, ox = 0, oy = 0
      if (${JSON.stringify(frameSel ?? null)}) { const f = document.querySelector(${JSON.stringify(frameSel ?? '')}); const b = f.getBoundingClientRect(); ox = b.x + f.clientLeft; oy = b.y + f.clientTop; doc = f.contentDocument }
      const el = doc.querySelector(${JSON.stringify(sel)}); if (!el) return null
      const a = el.getBoundingClientRect(); return { x: Math.round(ox + a.x + a.width / 2), y: Math.round(oy + a.y + a.height / 2) }
    })()`)
    assert.ok(r && r !== '__no_contents__', 'no element ' + sel + ' in the page')
    return r
  }
  const clickAt = (target, { x, y }, modifiers = []) =>
    send(target, [
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1, modifiers },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1, modifiers }
    ])
  const clickPage = async (sel, frameSel) => clickAt('page', await pageRect(sel, frameSel))
  /** click a button of the overlay by its visible text, with the mouse */
  const clickOverlayButton = async (text) => {
    const r = await overlayJs(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === ${JSON.stringify(text)}); if (!b) return null; const a = b.getBoundingClientRect(); return { x: Math.round(a.x + a.width / 2), y: Math.round(a.y + a.height / 2) } })()`)
    assert.ok(r && r !== '__no_contents__', `an overlay button "${text}"`)
    await clickAt('overlay', r)
  }
  const dialogOn = (kind) => (s) => win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === kind
  const tabsCount = (s) => s.items.filter((i) => i.kind === 'tab').length
  const activeUrl = async () => String(await tabEval('location.href'))
  /** type a URL into the Command Bar on the current tab (Cmd+L) and press Enter, all with real keys */
  async function typeIntoBar(text) {
    await press('page', 'L', ['meta'], (s) => win(s).overlay?.kind === 'commandbar', 'cmd+l opens the bar')
    await sleep(400)
    await send('overlay', key('A', ['meta']))
    assert.ok(await send('overlay', typeText(text)), 'overlay ready')
    await sleep(500)
    await send('overlay', enter())
  }
  const dlDir = path.join(t.userData, 'dl')

  // ----- dialogs
  // the Leave question is a native sheet, answered inside Electron's will-prevent-unload; test runs never show it:
  // the answers come from the test hook (leaveAnswers, none left: Stay) and every objection is logged (leaveLog)
  const leaveAnswers = (list) => ev((_e, a) => globalThis.__swyr.leaveAnswers(a), list)
  const leaveLog = () => ev(() => globalThis.__swyr.leaveLog())
  let leaveMark = 0
  /** answers for the next questions; questions asked from here on are what `asked` waits for */
  const willAnswer = async (...list) => {
    leaveMark = (await leaveLog()).length
    await leaveAnswers(list)
  }
  /** wait until the person has been asked (once more since willAnswer), and return that objection */
  async function leaveAsked(label, ms = 6000) {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const got = (await leaveLog()).slice(leaveMark).filter((e) => e.asked)
      if (got.length) {
        leaveMark += (await leaveLog()).slice(leaveMark).indexOf(got[0]) + 1
        await sleep(300)
        return got[0]
      }
      await sleep(100)
    }
    throw new Error('timeout waiting for ' + label)
  }

  await check('dialogs', 'leave dialog: typing a URL over a page that asks to stay asks Leave or Stay, and Stay keeps it', async () => {
    const id = await open(A('/leave'))
    await clickPage('#f')
    await send('page', typeText('x'))
    await sleep(300)
    await willAnswer('stay')
    await typeIntoBar(A('/p/AfterLeave'))
    await leaveAsked('the leave question')
    await sleep(500)
    s = await t.state()
    assert.ok((await activeUrl()).endsWith('/leave'), 'still on the page')
    assert.ok(s.items.find((i) => i.id === id).url.endsWith('/leave'), 'the sidebar keeps the page URL, not the refused one')
    assert.equal(await tabEval(`document.getElementById('f').value`), 'draftx', 'the typed text is still there')
    await t.dispatch('overlay.close').catch(() => null)
  })

  await check('dialogs', 'leave dialog: Leave goes on to the typed URL', async () => {
    await willAnswer('leave')
    await typeIntoBar(A('/p/AfterLeave'))
    await leaveAsked('the leave question')
    await t.waitFor(loadedActive('/p/AfterLeave'), 'the typed URL loaded', 6000)
  })

  await check('dialogs', 'leave dialog: Cmd+W on a page that asks to stay asks first; Stay keeps it, Leave closes it', async () => {
    const id = await open(A('/leave'))
    await clickPage('#f')
    await send('page', typeText('y'))
    await sleep(300)
    await willAnswer('stay')
    await send('page', key('W', ['meta']))
    await leaveAsked('the leave question on close')
    await sleep(300)
    s = await t.state()
    assert.ok(s.items.some((i) => i.id === id), 'the tab stayed open')
    assert.equal(await tabEval(`document.getElementById('f').value`), 'drafty', 'its page and text are still there')
    await willAnswer('leave')
    await send('page', key('W', ['meta']))
    await leaveAsked('asked again')
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'Leave closed the tab', 6000)
  })

  await check('dialogs', 'sign-in dialog: a site behind basic auth asks, and the right name and password load it', async () => {
    await open(A('/p/BeforeAuth'))
    await t.dispatch('tab.navigate', { url: A('/auth') })
    s = await t.waitFor(dialogOn('httpAuth'), 'the sign-in dialog', 8000)
    assert.match(win(s).overlay.host, /127\.0\.0\.1/, 'names the site')
    assert.equal(win(s).overlay.realm, 'behaviour', 'shows the realm')
    await sleep(400)
    assert.equal(await focusOf(), 'overlay', 'the dialog has the keyboard')
    await send('overlay', typeText('alice'))
    await send('overlay', [{ type: 'keyDown', keyCode: 'Tab' }, { type: 'keyUp', keyCode: 'Tab' }])
    await send('overlay', typeText('secret'))
    await sleep(200)
    await send('overlay', enter())
    s = await t.waitFor((s) => win(s).overlay === null && active(s)?.title === 'Signed in', 'signed in', 8000)
  })

  await check('dialogs', 'sign-in dialog: Cancel shows the server\'s own 401 page', async () => {
    await open(B('/p/BeforeAuth'))
    await t.dispatch('tab.navigate', { url: B('/auth') })
    await t.waitFor(dialogOn('httpAuth'), 'the sign-in dialog', 8000)
    await sleep(400)
    await clickOverlayButton('Cancel')
    s = await t.waitFor((s) => win(s).overlay === null && active(s)?.title === 'Not signed in', "the server's 401 page", 8000)
    assert.ok((await tabEval('document.body.innerText')).includes('server 401 page'))
  })

  await check('dialogs', 'leave dialog: a Leave answer is used once and never lets a later page go without asking', async () => {
    await open(A('/leaveonce'))
    await clickPage('#f')
    await send('page', typeText('x'))
    await sleep(300)
    await willAnswer('leave')
    await typeIntoBar(A('/leaveonce?second'))
    await leaveAsked('the leave question')
    await t.waitFor(loadedActive('/leaveonce?second'), 'the typed URL loaded', 6000)
    await sleep(500)
    // the next page asks to stay too: the earlier Leave must not answer for it
    await clickPage('#f')
    await send('page', typeText('y'))
    await sleep(300)
    await willAnswer('stay')
    await typeIntoBar(A('/p/AfterLeaveOnce'))
    await leaveAsked('the next page is asked about too')
    await sleep(400)
    assert.ok((await activeUrl()).endsWith('/leaveonce?second'), 'still on the second page')
    assert.equal(await tabEval(`document.getElementById('f').value`), 'drafty', 'its text is still there')
    await t.dispatch('overlay.close').catch(() => null)
    await tabEval('window.__disarm(); true')
  })

  await check('dialogs', 'sign-in dialog: a sub-resource 401 never prompts (an image, a fetch and a cross-origin frame just fail)', async () => {
    await t.dispatch('tab.new', { url: A('/subauth') })
    s = await t.waitFor((s) => /^fetch/.test(active(s)?.title ?? '') || dialogOn('httpAuth')(s), 'the page and its fetch', 8000)
    await sleep(1500)
    s = await t.state()
    assert.equal(win(s).overlay, null, 'no dialog')
    assert.equal(active(s).title, 'fetch:401', 'the fetch got the 401')
    for (const realm of ['img', 'fetch', 'frame']) assert.ok(S.state.denied[realm] >= 1, `the ${realm} request reached the server`)
  })

  await check('dialogs', 'sign-in dialog: a background tab that gets a 401 waits for its tab and never switches tabs', async () => {
    const front = await open(A('/p/AuthFront'))
    const bg = await t.dispatch('tab.new', { url: A('/deny401?realm=bg'), background: true })
    const t0 = Date.now()
    while (!(S.state.denied.bg >= 1) && Date.now() - t0 < 8000) await sleep(100)
    assert.ok(S.state.denied.bg >= 1, 'the background tab asked the server')
    await sleep(1500)
    s = await t.state()
    assert.equal(win(s).activeItemId, front, 'the tab in front stayed in front')
    assert.equal(win(s).overlay, null, 'no dialog over another tab')
    await t.dispatch('tab.activate', { id: bg })
    s = await t.waitFor(dialogOn('httpAuth'), 'the dialog once its tab is selected', 6000)
    assert.equal(win(s).overlay.realm, 'bg')
    // leaving the tab takes the dialog along; coming back shows it again
    await t.dispatch('tab.activate', { id: front })
    await sleep(500)
    s = await t.state()
    assert.equal(win(s).overlay, null, 'the dialog left the screen with its tab')
    assert.equal(win(s).activeItemId, front)
    await t.dispatch('tab.activate', { id: bg })
    await t.waitFor(dialogOn('httpAuth'), 'the dialog again', 6000)
    await sleep(400)
    await clickOverlayButton('Cancel')
    await t.waitFor((s) => win(s).overlay === null && active(s)?.title === 'Denied bg', "the server's 401 page", 8000)
  })

  await check('dialogs', 'sign-in dialog: a page that reloads itself after Cancel is not asked again in a loop; Reload asks again', async () => {
    await open(A('/p/BeforeLoop'))
    await t.dispatch('tab.navigate', { url: A('/deny401?realm=loop&reload=1') })
    await t.waitFor(dialogOn('httpAuth'), 'the sign-in dialog', 8000)
    await sleep(400)
    await clickOverlayButton('Cancel')
    // the 401 page reloads itself three times; a dialog would hold a reload up, so "gave up" means none appeared
    s = await t.waitFor((s) => active(s)?.title === 'gave up', 'the page reloaded itself to the end', 12000)
    assert.equal(win(s).overlay, null, 'no dialog')
    assert.ok(S.state.denied.loop >= 4, `the reloads reached the server (${S.state.denied.loop} requests)`)
    await sleep(500)
    await t.dispatch('tab.reload')
    await t.waitFor(dialogOn('httpAuth'), 'asked again when the person reloads', 8000)
    await sleep(400)
    await clickOverlayButton('Cancel')
    await t.waitFor((s) => win(s).overlay === null, 'dialog closed', 4000)
  })

  await check('dialogs', 'sign-in dialog: a server that changes its realm after Cancel does not ask again', async () => {
    await open(A('/p/BeforeRotate'))
    await t.dispatch('tab.navigate', { url: A('/deny401?rotate=1&reload=1') })
    s = await t.waitFor(dialogOn('httpAuth'), 'the sign-in dialog', 8000)
    assert.equal(win(s).overlay.realm, 'rotate1')
    await sleep(400)
    await clickOverlayButton('Cancel')
    // each reload of the 401 page names a new realm; a dialog would hold a reload up
    s = await t.waitFor((s) => active(s)?.title === 'gave up', 'the page reloaded itself to the end', 12000)
    assert.equal(win(s).overlay, null, 'no dialog')
    assert.ok(S.state.denied.rotate >= 4, `the reloads reached the server (${S.state.denied.rotate} requests, a new realm each)`)
  })

  // ----- a page that asks to stay, left by every road swyr and the page have
  const n = async () => tabEval('window.__n()')
  /** open the vetoing page on top of another one (so Back has somewhere to go) and click its counter twice */
  async function vetoPage(q) {
    const id = await open(A('/p/VetoBefore' + q))
    await t.dispatch('tab.navigate', { url: A('/veto?' + q) })
    await t.waitFor(loadedActive('/veto?' + q), 'the vetoing page', 8000)
    await sleep(400)
    await clickPage('#inc')
    await clickPage('#inc')
    await sleep(200)
    assert.equal(await n(), 2, 'the page counted the two clicks')
    return id
  }
  const kept = async (q, what) => {
    assert.ok((await activeUrl()).endsWith('/veto?' + q), what + ': still on the page')
    assert.equal(await n(), 2, what + ': the count held in the script is intact')
  }
  /**
   * the mouse Back button: its mouse-down reaches the page as input (a left click on an empty spot stands in, since
   * test input cannot press the thumb buttons) and the page preload reports the button's mouse-up to main
   */
  const mouseBack = async (q) => {
    await clickAt('page', { x: 600, y: 20 })
    await sleep(100)
    return ev(({ ipcMain, webContents }, url) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.mainFrame.url === url)
      ipcMain.emit('swyr:mouseNav', { sender: wc, senderFrame: wc.mainFrame }, 'back')
      return true
    }, A('/veto?' + q))
  }
  const pageMenu = (q, label) =>
    ev(({ webContents }, url) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
      wc.emit('context-menu', { preventDefault() {} }, { linkURL: '', x: 10, y: 10, isEditable: false, selectionText: '', editFlags: {} })
    }, A('/veto?' + q)).then(() => t.dispatch('contextMenu.click', { label }))

  await check('dialogs', 'leave dialog: the mouse Back button on a page that asks to stay asks Leave or Stay', async () => {
    await vetoPage('mouse')
    await willAnswer('stay')
    await mouseBack('mouse')
    await leaveAsked('the leave question for the mouse button')
    await kept('mouse', 'Stay')
    await willAnswer('leave')
    await mouseBack('mouse')
    await leaveAsked('asked again')
    await t.waitFor(loadedActive('/p/VetoBeforemouse'), 'Leave went back', 6000)
  })

  await check('dialogs', 'leave dialog: a mouse Back button the page script makes up does nothing', async () => {
    await vetoPage('fakebutton')
    await willAnswer('leave')
    await tabEval(`window.dispatchEvent(new MouseEvent('mouseup', { button: 3, cancelable: true })); true`)
    await sleep(1500)
    assert.equal((await leaveLog()).slice(leaveMark).length, 0, 'nothing was even started')
    await kept('fakebutton', 'a made-up button')
    await leaveAnswers([])
  })

  await check('dialogs', 'leave dialog: context menu Reload on a page that asks to stay asks Leave or Stay', async () => {
    await vetoPage('menureload')
    await willAnswer('stay')
    assert.equal(await pageMenu('menureload', 'Reload'), true, 'the menu has Reload')
    await leaveAsked('the leave question for Reload')
    await kept('menureload', 'Stay')
    await willAnswer('leave')
    await pageMenu('menureload', 'Reload')
    await leaveAsked('asked again')
    await t.waitFor(loadedActive('/veto?menureload'), 'reloaded', 6000)
    await sleep(400)
    assert.equal(await n(), 0, 'Leave reloaded the page')
  })

  await check('dialogs', 'leave dialog: context menu Back on a page that asks to stay asks Leave or Stay', async () => {
    await vetoPage('menuback')
    await willAnswer('stay')
    assert.equal(await pageMenu('menuback', 'Back'), true, 'the menu has Back')
    await leaveAsked('the leave question for Back')
    await kept('menuback', 'Stay')
    await willAnswer('leave')
    await pageMenu('menuback', 'Back')
    await leaveAsked('asked again')
    await t.waitFor(loadedActive('/p/VetoBeforemenuback'), 'Leave went back', 6000)
  })

  await check('dialogs', 'leave dialog: Exit reader on a page that asks to stay asks Leave or Stay', async () => {
    await vetoPage('reader')
    assert.equal(await t.dispatch('page.readerMode', { enabled: true }), true, 'Reader is on')
    await sleep(500)
    await willAnswer('stay')
    await t.dispatch('page.readerMode', { enabled: false })
    await leaveAsked('the leave question for Exit reader')
    await kept('reader', 'Stay')
    await willAnswer('leave')
    await t.dispatch('page.readerMode', { enabled: false })
    await leaveAsked('asked again')
    await t.waitFor(loadedActive('/veto?reader'), 'reloaded', 6000)
    await sleep(400)
    assert.equal(await n(), 0, 'Leave reloaded the page out of Reader')
  })

  await check('dialogs', 'leave dialog: an unload swyr did not start is asked about like any other; after Stay the page cannot ask again by itself', async () => {
    await vetoPage('unknown')
    // a reload behind swyr's back: Leave or Stay is about the unload under way, whoever started it
    await willAnswer('stay')
    await ev(({ webContents }, url) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url).reload(), A('/veto?unknown'))
    await leaveAsked('the leave question for a reload nobody asked swyr for')
    await kept('unknown', 'an unknown unload')
    // the page's own script moves it now: no question until the person acts again, and the page stays
    await willAnswer('leave', 'leave')
    await tabEval('history.back(); location.reload(); true')
    await sleep(2000)
    assert.equal((await leaveLog()).slice(leaveMark).filter((e) => e.asked).length, 0, 'nothing is asked')
    await kept('unknown', 'a script history move and reload')
    await leaveAnswers([])
  })

  await check('dialogs', 'leave dialog: no stale replay: after a link click is refused, Leave on mouse Back goes back, not to the link', async () => {
    // the page's link was clicked and refused: Leave on the mouse Back button that follows goes back, nowhere else
    await vetoPage('stale')
    await willAnswer('stay')
    await clickPage('#go')
    await leaveAsked('the leave question for the link')
    await kept('stale', 'Stay')
    await willAnswer('leave')
    await mouseBack('stale')
    await leaveAsked('the leave question for the mouse button')
    s = await t.waitFor((s) => !win(s).tabs[win(s).activeItemId]?.loading && !active(s)?.url?.includes('/veto?stale'), 'left the page', 6000)
    await sleep(500)
    assert.ok((await activeUrl()).endsWith('/p/VetoBeforestale'), 'went back, landed on ' + (await activeUrl()))
  })

  await check('dialogs', 'leave dialog: a clicked link on a page that asks to stay asks Leave or Stay, and Leave lands on the link', async () => {
    await vetoPage('link')
    await willAnswer('leave')
    await clickPage('#go')
    await leaveAsked('the leave question for the link')
    await t.waitFor(loadedActive('/p/VetoLink'), 'Leave went to the link', 6000)
    // the page went there itself, so Back returns to the page it left
    s = await t.state()
    assert.equal(win(s).tabs[win(s).activeItemId]?.canGoBack, true)
  })

  await check('dialogs', 'leave dialog: Stay keeps the page and the state its script holds, for a link, a typed URL and Reload', async () => {
    await vetoPage('stay')
    await willAnswer('stay')
    await clickPage('#go')
    await leaveAsked('the leave question for the link')
    await kept('stay', 'Stay after a link')
    await willAnswer('stay')
    await typeIntoBar(A('/p/VetoTyped'))
    await leaveAsked('the leave question for a typed URL')
    await t.dispatch('overlay.close').catch(() => null)
    await kept('stay', 'Stay after a typed URL')
    await willAnswer('stay')
    await send('page', key('R', ['meta']))
    await leaveAsked('the leave question for Reload')
    await kept('stay', 'Stay after Reload')
    // the page reloading itself right after: not asked again, and it stays
    await willAnswer('leave')
    await tabEval('location.reload(); true')
    await sleep(1500)
    assert.equal((await leaveLog()).slice(leaveMark).filter((e) => e.asked).length, 0, 'not asked again')
    await kept('stay', 'the page reloading itself')
    await leaveAnswers([])
  })

  await check('dialogs', 'prompt(): a page asking for text gets an answer instead of an exception', async () => {
    await open(A('/prompt'))
    await clickPage('#go')
    // swyr asks on its own sheet (the page waits for the answer, as in other browsers): type into it and press OK
    s = await t.waitFor((s) => dialogOn('jsDialog')(s) && win(s).overlay.jsKind === 'prompt', 'the prompt sheet', 8000)
    assert.equal(win(s).overlay.message, 'Your name?')
    await sleep(700) // the sheet takes input once armed (a click meant for the page does not answer it)
    await send('overlay', typeText('Ada'))
    await sleep(200)
    assert.equal(await overlayJs(`document.querySelector('input[aria-label="Answer"]').value`), 'Ada', 'the answer field took the typing')
    await clickOverlayButton('OK')
    s = await t.waitFor((s) => /^prompt/.test(active(s)?.title ?? ''), 'the page got a result', 8000)
    assert.equal(active(s).title, 'prompt:Ada', 'the page got the typed answer')
    await t.waitFor((s) => win(s).overlay === null, 'the sheet closed', 4000)
  })

  await check('dialogs', 'permission prompt: clicking Block denies it and the answer sticks', async () => {
    await open(A('/perm'))
    const ask = `Notification.requestPermission().then((p) => { document.title = 'perm:' + p })`
    await tabEval(ask)
    await t.waitFor((s) => win(s).overlay?.kind === 'permission', 'permission prompt', 8000)
    await sleep(500)
    await clickOverlayButton('Block')
    await t.waitFor((s) => win(s).overlay === null, 'prompt closed', 4000)
    await sleep(400)
    assert.equal(await tabEval('document.title'), 'perm:denied')
    await t.dispatch('tab.reload')
    await t.waitFor((s) => !win(s).tabs[win(s).activeItemId]?.loading, 'reloaded')
    await t.waitIdle()
    await tabEval(`document.title = 'again'; ${ask}`)
    await sleep(800)
    assert.notEqual((await t.state()).windows[0].overlay?.kind, 'permission', 'no second prompt')
    assert.equal(await tabEval('document.title'), 'perm:denied')
  })

  // ----- error pages
  const errorOf = (s) => {
    const it = active(s)
    return it ? win(s).tabs[it.id] : null
  }
  async function errorPage(url, codeName) {
    const id = await open(A('/p/BeforeError'))
    await t.dispatch('tab.navigate', { url })
    await t.waitFor(() => true, 'x', 10)
    const t0 = Date.now()
    let href = ''
    while (Date.now() - t0 < 10000) {
      href = await activeUrl().catch(() => '')
      if (href.startsWith('swyr://error')) break
      await sleep(250)
    }
    assert.ok(href.startsWith('swyr://error'), 'the error page shows: ' + href)
    assert.ok(new URL(href).searchParams.get('name').includes(codeName), 'error ' + href)
    s = await t.state()
    assert.equal(s.items.find((i) => i.id === id).url, url, 'the tab keeps the URL that failed')
    void errorOf
    return id
  }

  await check('error-pages', 'connection refused shows the error page with Retry, and the tab keeps its URL', async () => {
    await errorPage(`http://127.0.0.1:${S.refusedPort}/gone`, 'CONNECTION_REFUSED')
    assert.equal(await tabEval(`[...document.querySelectorAll('button')].some((b) => b.innerText.includes('Retry'))`), true, 'a Retry button')
  })

  await check('error-pages', 'DNS failure shows the error page', async () => {
    await errorPage('http://swyr-behaviour-check.invalid/', 'NAME_NOT_RESOLVED')
  })

  await check('error-pages', 'self-signed certificate: the error page appears, the page never renders and Proceed is only behind Advanced', async () => {
    assert.ok(S.tlsPort, 'the TLS fixture started (openssl)')
    await errorPage(`https://127.0.0.1:${S.tlsPort}/secret`, 'CERT_AUTHORITY_INVALID')
    const text = await tabEval('document.body.innerText')
    assert.ok(!text.includes('this must never render'), 'the untrusted page is not shown')
    // as in Chrome: no proceed link on the page itself; Advanced explains the risk first (tests/p1-safety.mjs, SEC-05)
    assert.ok(!/proceed|continue|anyway/i.test(text), 'no proceed link before Advanced: ' + text.slice(0, 200))
    assert.ok(/Advanced/.test(text), 'Advanced is offered: ' + text.slice(0, 200))
    assert.equal(S.state.tlsRequests, 0, 'the server never got an HTTP request')
  })

  await check('error-pages', 'HTTP 404 and 500 show the server\'s own page', async () => {
    await open(A('/status/404'))
    assert.ok((await tabEval('document.body.innerText')).includes('custom not found body'), '404 body')
    assert.ok((await activeUrl()).endsWith('/status/404'))
    await open(A('/status/500'))
    assert.ok((await tabEval('document.body.innerText')).includes('custom error body'), '500 body')
  })

  await check('error-pages', 'renderer crash: the tab comes back on its own and Cmd+R works after it', async () => {
    const id = await open(A('/crash'))
    await tabEval('window.__marker = 1; true')
    await ev(({ webContents }, part) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes(part))?.forcefullyCrashRenderer(), '/crash')
    const t0 = Date.now()
    let back = false
    while (Date.now() - t0 < 10000 && !back) {
      await sleep(300)
      back = (await tabEval(`document.title === 'Crash me' && window.__marker === undefined`).catch(() => false)) === true
    }
    assert.ok(back, 'a fresh page after the crash')
    s = await t.state()
    assert.equal(win(s).activeItemId, id, 'the same tab')
    await tabEval('window.__marker = 2; true')
    await press('page', 'R', ['meta'], () => true, 'cmd+r')
    await sleep(1200)
    await t.waitIdle()
    assert.equal(await tabEval('window.__marker === undefined'), true, 'cmd+r reloaded the page')
  })

  await check('error-pages', 'server down, then back: Retry on the error page loads the page', async () => {
    const id = await open(A('/p/BeforeDown'))
    await S.flaky.down()
    try {
      await t.dispatch('tab.navigate', { url: S.flaky.url })
      const t0 = Date.now()
      while (Date.now() - t0 < 8000 && !(await activeUrl().catch(() => '')).startsWith('swyr://error')) await sleep(250)
      assert.ok((await activeUrl()).startsWith('swyr://error'), 'the error page while the server is down')
    } finally {
      await S.flaky.up()
    }
    await sleep(500)
    await clickPage('button')
    await t.waitFor((s) => active(s)?.id === id && active(s)?.title === 'Back again', 'Retry loaded it', 8000)
  })

  // ----- downloads
  const waitDownload = (pred, label, ms = 10000) => t.waitFor((s) => (s.downloads || []).some(pred), label, ms)
  await t.dispatch('downloads.setDirectory', { path: dlDir })

  await check('downloads', 'a large slow download can be cancelled and leaves no partial file', async () => {
    await open(A('/link?href=/slow.bin'))
    await clickPage('#l')
    s = await waitDownload((d) => d.filename === 'slow.bin' && d.state === 'progressing' && d.receivedBytes > 0, 'the download is under way')
    const d = s.downloads.find((x) => x.filename === 'slow.bin')
    await t.dispatch('downloads.cancel', { id: d.id })
    s = await waitDownload((x) => x.id === d.id && x.state === 'cancelled', 'cancelled')
    await sleep(500)
    const left = fs.readdirSync(dlDir).filter((f) => f.startsWith('slow') || f.includes('crdownload'))
    assert.deepEqual(left, [], 'no partial file left')
  })

  await check('downloads', 'the same file name twice gets a unique name and both keep their content', async () => {
    await open(A('/link?href=/same.txt%3Fn%3D1&second=/same.txt%3Fn%3D2'))
    await clickPage('#l')
    await waitDownload((d) => d.url.endsWith('n=1') && d.state === 'completed', 'first')
    await clickPage('#l2')
    s = await waitDownload((d) => d.url.endsWith('n=2') && d.state === 'completed', 'second')
    const names = s.downloads.filter((d) => d.url.includes('/same.txt')).map((d) => d.filename).sort()
    assert.deepEqual(names, ['same-name (1).txt', 'same-name.txt'])
    const got = names.map((n) => fs.readFileSync(path.join(dlDir, n), 'utf8')).sort()
    assert.deepEqual(got, ['same name 1', 'same name 2'])
  })

  await check('downloads', 'two downloads of the same name at once do not overwrite each other', async () => {
    await open(A('/link?href=/same.txt%3Fn%3D3%26delay%3D900&second=/same.txt%3Fn%3D4%26delay%3D900&download=same-name.txt'))
    await clickPage('#l')
    await sleep(80)
    await clickPage('#l2')
    s = await t.waitFor((s) => ['n=3', 'n=4'].every((n) => (s.downloads || []).some((d) => d.url.includes(n) && d.state !== 'progressing')), 'both finished', 12000)
    const mine = s.downloads.filter((d) => /n=[34]/.test(d.url))
    assert.ok(mine.every((d) => d.state === 'completed'), 'both completed: ' + mine.map((d) => d.state))
    const paths = new Set(mine.map((d) => d.path))
    assert.equal(paths.size, 2, 'two different files: ' + [...paths].map((p) => path.basename(p)))
    const got = [...paths].map((p) => fs.readFileSync(p, 'utf8')).sort()
    assert.deepEqual(got, ['same name 3', 'same name 4'], 'each file has its own content')
  })

  await check('downloads', 'a blob: download made by the page saves its content', async () => {
    await open(A('/blob'))
    await clickPage('#go')
    s = await waitDownload((d) => d.filename === 'blob-file.txt' && d.state === 'completed', 'blob download')
    assert.equal(fs.readFileSync(path.join(dlDir, 'blob-file.txt'), 'utf8'), 'made in the page')
  })

  // ----- windows
  await check('windows', 'window.open from a click opens exactly one new tab', async () => {
    await open(A('/popup'))
    const before = tabsCount(await t.state())
    await clickPage('#open')
    s = await t.waitFor((s) => itemByUrl(s, '/p/PopupChild'), 'the popup tab', 6000)
    await sleep(500)
    assert.equal(tabsCount(await t.state()), before + 1)
  })

  await check('windows', 'window.open without a click is blocked: a page opening five popups on load opens no tab', async () => {
    s = await t.state()
    const before = tabsCount(s)
    await t.dispatch('tab.new', { url: A('/autopopup') })
    await t.waitFor((s) => active(s)?.title === 'Auto popup', 'the page loaded')
    await sleep(1500)
    s = await t.state()
    assert.equal(s.items.filter((i) => (i.url || '').includes('/p/AutoPopup')).length, 0, 'no popup tabs')
    assert.equal(tabsCount(s), before + 1, 'only the page itself')
  })

  await check('windows', 'a popup can be closed by the page that opened it', async () => {
    const id = await open(A('/popup'))
    const children = (s) => s.items.filter((i) => (i.url || '').includes('/p/PopupChild')).map((i) => i.id)
    const earlier = new Set(children(await t.state()))
    await clickPage('#open')
    s = await t.waitFor((s) => children(s).some((c) => !earlier.has(c)), 'the popup', 6000)
    const popup = children(s).find((c) => !earlier.has(c))
    await t.dispatch('tab.activate', { id })
    await t.waitIdle()
    await sleep(300)
    assert.equal(await tabEval('document.title'), 'opened:true', 'window.open gave the opener a handle')
    await clickPage('#close')
    await t.waitFor((s) => !s.items.some((i) => i.id === popup), 'the popup tab closed', 6000)
  })

  const titled = (s, part) => s.items.filter((i) => i.kind === 'tab' && (i.url || '').includes(part))
  await check('windows', 'window.open: one click opens one popup at most, and so does one key press (Escape and Shift open none)', async () => {
    const id = await open(A('/twopop'))
    // a click as a hand makes it: the button comes up a moment after it went down
    const at = await pageRect('#b')
    await send('page', [{ type: 'mouseMove', ...at }, { type: 'mouseDown', ...at, button: 'left', clickCount: 1 }, { wait: 250 }, { type: 'mouseUp', ...at, button: 'left', clickCount: 1 }])
    await t.waitFor((s) => titled(s, '/p/PopMouse').length >= 1, 'a popup from the click', 6000)
    await sleep(1500)
    s = await t.state()
    assert.equal(titled(s, '/p/PopMouse').length, 1, 'one click opened ' + titled(s, '/p/PopMouse').map((i) => i.url.split('/p/')[1]).join(' and '))
    await t.dispatch('tab.close', { id, force: true })
    // keys: wait out the click above, so nothing but the key press can count
    const keys = await open(A('/keypop'))
    await sleep(5200)
    await send('page', [...key('Escape'), ...key('Shift')])
    await sleep(1200)
    assert.deepEqual(await tabEval('window.__keys'), ['Escape', 'Shift'], 'the page saw both keys')
    s = await t.state()
    assert.equal(titled(s, '/p/Key-').length, 0, 'Escape and Shift are not user actions')
    await send('page', [{ type: 'keyDown', keyCode: 'a' }, { wait: 150 }, { type: 'char', keyCode: 'a' }, { wait: 100 }, { type: 'keyUp', keyCode: 'a' }])
    await t.waitFor((s) => titled(s, '/p/Key-a').length >= 1, 'a popup from the key press', 6000)
    await sleep(1500)
    s = await t.state()
    assert.equal(titled(s, '/p/Key-a').length, 1, 'key down and character of one press opened ' + titled(s, '/p/Key-a').map((i) => i.url.split('/p/')[1]).join(' and '))
    await t.dispatch('tab.close', { id: keys, force: true })
  })

  await check('windows', 'window.open: a click in a cross-origin iframe does not let another frame open a popup', async () => {
    const id = await open(A('/frames'))
    await sleep(800)
    const fr = await tabEval(`(() => { const b = document.getElementById('x').getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y) } })()`)
    // a click on plain text inside frame x, then the other frame asks for windows (with and without a referrer)
    await clickAt('page', { x: fr.x + 100, y: fr.y + 30 })
    await sleep(300)
    await tabEval('window.__go(); true')
    await sleep(1500)
    s = await t.state()
    assert.deepEqual(titled(s, '/p/IframeSneak').map((i) => i.url.split('/p/')[1]), [], 'the frame nobody clicked in opened nothing')
    assert.equal(win(s).activeItemId, id)
    // the frame that is clicked can open its own window
    await sleep(5200)
    await clickAt('page', { x: fr.x + 100, y: fr.y + 90 })
    await t.waitFor((s) => titled(s, '/p/IframeOwn').length === 1, 'the clicked frame opened its popup', 6000)
  })

  let privateWin = null
  let secondWin = null
  await check('windows', 'Cmd+N opens a new window and Cmd+Shift+N a private one', async () => {
    await open(A('/p/WindowKeys'))
    s = await press('page', 'N', ['meta'], (s) => s.windows.filter((w) => w.kind === 'main').length === 2, 'cmd+n opened a window')
    secondWin = s.windows.filter((w) => w.kind === 'main').at(-1).id
    s = await press('page', 'N', ['meta', 'shift'], (s) => s.windows.some((w) => w.kind === 'main' && w.incognito), 'cmd+shift+n opened a private window')
    privateWin = s.windows.find((w) => w.incognito).id
    assert.equal(s.windows.filter((w) => w.kind === 'main').length, 3)
  })

  const inWin = (id, cmd, p) => ev((_e, [id, c, p]) => globalThis.__swyr.dispatchIn(id, c, p), [id, cmd, p])
  const sendIn = (id, target, events) => ev((_e, [id, tg, evs]) => globalThis.__swyr.sendInputIn(id, tg, evs), [id, target, events])

  await check('windows', 'a private window shares no cookies or storage with normal windows', async () => {
    assert.ok(privateWin, 'a private window')
    await open(A('/storage-set'))
    await t.waitFor((s) => active(s)?.title === 'set', 'stored in the normal window')
    await inWin(privateWin, 'tab.new', { url: A('/storage-get?w=private') })
    const title = await (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 8000) {
        const v = await wcJs(A('/storage-get?w=private'), 'document.title').catch(() => null)
        if (typeof v === 'string' && v.startsWith('get:')) return v
        await sleep(250)
      }
      return 'timeout'
    })()
    assert.equal(title, 'get:none:none', 'the private window sees nothing')
    await open(A('/storage-get?w=normal'))
    s = await t.waitFor((s) => (active(s)?.title || '').startsWith('get:'), 'normal read')
    assert.equal(active(s).title, 'get:who=normal:normal', 'a normal tab still sees its own')
    // and back: what the private window stores stays there
    assert.notEqual(await ev((_e, id) => globalThis.__swyr.partitionOf(id), privateWin), await ev(() => globalThis.__swyr.activePartition()), 'separate sessions')
  })

  await check('downloads', 'a download started in a private window is marked private and not listed in normal windows', async () => {
    assert.ok(privateWin, 'a private window')
    await inWin(privateWin, 'tab.new', { url: A('/link?href=/named%3Fname%3Dprivate-file.txt&w=p') })
    await sleep(1500)
    const r = await (async () => {
      for (let i = 0; i < 20; i++) {
        const v = await wcJs(A('/link?href=/named'), `(() => { const a = document.getElementById('l').getBoundingClientRect(); return { x: Math.round(a.x + a.width / 2), y: Math.round(a.y + a.height / 2) } })()`).catch(() => null)
        if (v && v.x) return v
        await sleep(250)
      }
      return null
    })()
    assert.ok(r, 'the link in the private window')
    await sendIn(privateWin, 'page', [{ type: 'mouseMove', ...r }, { type: 'mouseDown', ...r, button: 'left', clickCount: 1 }, { type: 'mouseUp', ...r, button: 'left', clickCount: 1 }])
    s = await waitDownload((d) => d.filename === 'private-file.txt' && d.state === 'completed', 'the private download')
    assert.equal(s.downloads.find((d) => d.filename === 'private-file.txt').incognito, true, 'marked private')
    await t.dispatch('downloads.open', { show: true })
    await sleep(600)
    const listed = await shellJs(`document.body.innerText.includes('private-file.txt')`)
    await t.dispatch('downloads.open', { show: false })
    assert.equal(listed, false, 'the normal window does not list it')
  })

  await check('windows', 'two windows keep separate active tabs', async () => {
    assert.ok(secondWin, 'a second window')
    s = await t.state()
    const firstActive = win(s).activeItemId
    const today = (x) => x.items.filter((i) => i.section === 'today' && !i.parentId && i.windowKey === win(x).windowKey).map((i) => i.id)
    const firstTabs = today(s)
    const own = await inWin(secondWin, 'tab.new', { url: A('/p/SecondWindow') })
    s = await t.waitFor((s) => s.windows.find((w) => w.id === secondWin)?.activeItemId === own, 'second window switched')
    assert.equal(win(s).activeItemId, firstActive, 'the first window kept its tab')
    assert.deepEqual(today(s), firstTabs, 'the first window kept its list')
    await inWin(secondWin, 'window.close')
    await inWin(privateWin, 'window.close')
    s = await t.waitFor((s) => s.windows.filter((w) => w.kind === 'main').length === 1, 'back to one window', 8000)
    assert.ok(!s.items.some((i) => (i.url || '').includes('w=private')), 'the private tabs went with their window')
    await sleep(800)
    s = await t.state()
    assert.deepEqual(today(s), firstTabs, 'the first window lost tabs with the other')
    assert.ok(s.archive.some((a) => a.item.id === own && a.reason === 'closed'), 'the tab of the closed window is not in the archive')
  })

  // ----- media
  await check('media', 'an audio page that plays shows up as playing for its tab', async () => {
    const id = await open(A('/audio'))
    await clickPage('#play')
    await sleep(1500)
    const audio = await tabEval(`(() => { const a = document.getElementById('a'); return { paused: a.paused, t: a.currentTime, err: a.error && a.error.code } })()`)
    s = await t.state()
    assert.ok(JSON.stringify(win(s).media).includes(id) && JSON.stringify(win(s).media).includes('"playing":true'), 'listed as playing: ' + JSON.stringify({ audio, media: win(s).media }))
  })

  await check('media', 'mute tab: a playing tab can be muted from swyr', async () => {
    // Tabs > Mute Tab (tab.toggleMute, also in the command bar and the tab row's menu; as in other browsers it has no default key,
    // so shortcuts.list, which lists key bindings, does not name it)
    const id = await open(A('/audio'))
    await clickPage('#play')
    await t.waitFor((s) => JSON.stringify(win(s).media ?? '').includes(id), 'the tab is playing', 6000)
    const tabsMenu = (label) =>
      ev(({ Menu }, l) => {
        const it = Menu.getApplicationMenu().items.find((m) => m.label === 'Tabs').submenu.items.find((x) => x.label === l)
        if (it?.enabled) it.click()
        return Boolean(it?.enabled)
      }, label)
    // test runs keep every page's sound off at the engine (SILENT_TEST in src/main/media/Media.ts), so the mute is read
    // from the tab's state, which drives the speaker mark in the sidebar and the menu label
    assert.notEqual(win(await t.state()).tabs[id]?.muted, true, 'not muted to begin with')
    assert.ok(await tabsMenu('Mute Tab'), 'swyr has a mute tab command (Tabs > Mute Tab)')
    await t.waitFor((s) => win(s).tabs[id]?.muted === true, 'the tab shows as muted', 4000)
    assert.equal(await tabEval(`document.getElementById('a').paused`), false, 'it keeps playing, silently')
    await sleep(300) // the menu is rebuilt with the new label
    assert.ok(await tabsMenu('Unmute Tab'), 'the item now reads Unmute Tab')
    await t.waitFor((s) => !win(s).tabs[id]?.muted, 'unmuted', 4000)
    await tabEval(`document.getElementById('a').pause(); true`)
  })

  await check('media', 'HTML fullscreen: a click enters it, Esc leaves it and the layout comes back', async () => {
    await open(A('/fullscreen'))
    s = await t.state()
    const before = JSON.stringify(win(s).paneRects)
    await clickPage('#fs')
    s = await t.waitFor((s) => win(s).fullscreen || /^fs:/.test(active(s)?.title ?? ''), 'the page asked for fullscreen', 6000)
    await sleep(500)
    s = await t.state()
    assert.ok(win(s).fullscreen, 'the window went fullscreen: ' + active(s)?.title)
    assert.equal(await tabEval('Boolean(document.fullscreenElement)'), true, 'the element is fullscreen')
    await sleep(800)
    await send('page', escape())
    s = await t.waitFor((s) => !win(s).fullscreen, 'Esc left fullscreen', 6000)
    await sleep(800)
    s = await t.state()
    assert.equal(await tabEval('Boolean(document.fullscreenElement)'), false, 'the page left fullscreen')
    assert.equal(win(s).sidebarVisible, true, 'the sidebar is back')
    assert.equal(JSON.stringify(win(s).paneRects), before, 'the page is back in its place')
  })

  await check('media', 'autoplay with sound: a page that autoplays is listed as playing (swyr has no autoplay block setting)', async () => {
    const id = await open(A('/autoplay'))
    await t.waitFor((s) => JSON.stringify(win(s).media).includes(id), 'autoplay is tracked', 8000)
  })

  // ----- forms
  await check('forms', 'select: typing a letter on a focused select picks the matching option', async () => {
    await open(A('/inputs'))
    // Tab from the file input moves focus to the select, as a person would
    await tabEval(`document.getElementById('file').focus(); true`)
    await send('page', [{ type: 'keyDown', keyCode: 'Tab' }, { type: 'keyUp', keyCode: 'Tab' }])
    await sleep(300)
    assert.equal(await tabEval('document.activeElement.id'), 'sel', 'Tab reached the select')
    await send('page', [...key('C'), { type: 'char', keyCode: 'c' }])
    await sleep(400)
    assert.equal(await tabEval(`document.getElementById('sel').value`), 'c', 'Charlie picked')
    assert.equal(await tabEval('window.__sel'), 'c', 'the page got a change event')
  })

  await check('forms', 'address field: typing, Left arrows and more typing keep the caret where it was', async () => {
    await open(A('/p/Caret'))
    await press('page', 'L', ['meta'], (s) => win(s).overlay?.kind === 'commandbar', 'cmd+l')
    await sleep(400)
    await send('overlay', key('A', ['meta']))
    await send('overlay', typeText('abcdef'))
    await sleep(200)
    for (let i = 0; i < 3; i++) await send('overlay', key('Left'))
    await send('overlay', typeText('X'))
    await sleep(400)
    const v = await overlayJs(`document.activeElement?.value ?? ''`)
    await send('overlay', escape())
    await t.waitFor((s) => win(s).overlay === null, 'closed', 4000)
    assert.equal(v, 'abcXdef')
  })

  await check('forms', 'zoom: Cmd+= and Cmd+- change it, the same site in another tab follows, Cmd+0 resets', async () => {
    const id1 = await open(A('/p/ZoomOne'))
    await press('page', '=', ['meta'], (s) => win(s).tabs[id1]?.zoom > 0, 'cmd+= zoomed in')
    s = await press('page', '=', ['meta'], (s) => win(s).tabs[id1]?.zoom >= 1, 'twice')
    const z = win(s).tabs[id1].zoom
    const id2 = await open(A('/p/ZoomTwo'))
    await sleep(500)
    const zoomOf = (part) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().includes(p))?.getZoomLevel(), part)
    assert.equal(await zoomOf('/p/ZoomTwo'), z, 'same site, same zoom')
    await open(B('/p/ZoomOther'))
    assert.equal(await zoomOf('/p/ZoomOther'), 0, 'another site keeps 100%')
    await t.dispatch('tab.activate', { id: id2 })
    await t.waitIdle()
    await press('page', '-', ['meta'], () => true, 'cmd+-')
    await sleep(400)
    assert.equal(await zoomOf('/p/ZoomTwo'), z - 0.5, 'cmd+- zoomed out')
    await press('page', '0', ['meta'], () => true, 'cmd+0')
    await sleep(400)
    assert.equal(await zoomOf('/p/ZoomTwo'), 0, 'cmd+0 reset')
    await t.dispatch('tab.activate', { id: id1 })
    await t.waitIdle()
    await sleep(400)
    assert.equal(await zoomOf('/p/ZoomOne'), 0, 'for the whole site')
  })

  // ----- navigation
  await check('navigation', 'redirects: 302 then 301 land on the final page and the tab shows its URL', async () => {
    const id = await open(A('/r302'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url.endsWith('/p/R301Done'), 'final URL', 6000)
    assert.equal(active(s).title, 'R301Done')
  })

  await check('navigation', 'redirects: a meta refresh and a script location.replace both arrive', async () => {
    const a = await open(A('/meta'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === a)?.title === 'MetaDone', 'meta refresh', 6000)
    const b = await open(A('/jsredirect'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === b)?.title === 'JsDone', 'js redirect', 6000)
    assert.ok(s.items.find((i) => i.id === b).url.endsWith('/p/JsDone'))
  })

  await check('navigation', 'target=_top: a link inside an iframe navigates the whole tab', async () => {
    const id = await open(A('/top'))
    await sleep(500)
    await clickPage('#t', '#fr')
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'TopDone', 'the tab navigated', 6000)
    assert.equal(win(s).activeItemId, id, 'in the same tab')
  })

  await check('navigation', 'hash links: clicking one adds one history entry and Cmd+[ returns to the page top', async () => {
    const id = await open(A('/hash'))
    const len0 = await tabEval('history.length')
    await clickPage('#h')
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.url.endsWith('#part2'), 'hash in the URL', 4000)
    assert.equal(await tabEval('history.length'), len0 + 1, 'one new entry')
    assert.ok((await tabEval('scrollY')) > 1000, 'scrolled to the anchor')
    await press('page', '[', ['meta'], (s) => s.items.find((i) => i.id === id)?.url.endsWith('/hash'), 'cmd+[ dropped the hash')
    await sleep(300)
    assert.equal(await tabEval('document.title'), 'Hash', 'same document')
  })

  await check('navigation', 'back after a form POST shows the posted page without sending the form again', async () => {
    await open(A('/form'))
    const posts = S.state.posts
    await clickPage('#go')
    await t.waitFor((s) => active(s)?.title === 'Posted', 'posted', 6000)
    await clickPage('#next')
    await t.waitFor(loadedActive('/p/AfterPost'), 'next page', 6000)
    await t.waitIdle()
    await press('page', '[', ['meta'], (s) => active(s)?.title === 'Posted' || /error/.test(active(s)?.url ?? ''), 'cmd+[ went back', 6000)
    await sleep(500)
    assert.equal(await tabEval(`document.getElementById('b')?.innerText`), 'q=hello', 'the posted page')
    assert.equal(S.state.posts, posts + 1, 'the form was sent once')
  })

  await check('navigation', 'a very long URL (60,000 characters) loads and the tab keeps it', async () => {
    const long = A('/echo-url?q=' + 'x'.repeat(60000))
    const id = await open(long)
    s = await t.state()
    assert.equal(s.items.find((i) => i.id === id).url.length, long.length, 'the item has the whole URL')
    assert.equal(Number(await tabEval(`document.getElementById('n').innerText`)), long.length - A('').length, 'the server got all of it')
  })

  await check('navigation', 'address field: view-source: opens the source; javascript: and data:text/html typed there never run', async () => {
    const id = await open(A('/p/Typing'))
    await typeIntoBar('view-source:' + A('/p/Typing'))
    await sleep(1500)
    s = await t.state()
    const src = await tabEval('location.href + " | " + document.body.innerText.slice(0, 80)').catch((e) => 'eval failed ' + e.message)
    assert.ok(String(src).includes('<title>Typing</title>'), 'the tab shows the page source: ' + JSON.stringify({ url: active(s)?.url, src }))
    await t.dispatch('tab.activate', { id })
    await t.waitIdle()
    await typeIntoBar("javascript:document.title='ran'")
    await sleep(1200)
    await t.dispatch('overlay.close')
    s = await t.state()
    assert.notEqual(await tabEval('document.title'), 'ran', 'javascript: did not run')
    await typeIntoBar('data:text/html,<title>datapage</title>')
    await sleep(1200)
    await t.dispatch('overlay.close')
    s = await t.state()
    assert.ok(!s.items.some((i) => i.title === 'datapage'), 'data:text/html did not load')
  })

  await check('navigation', 'mailto: link: a click hands it to the mail app path without leaving the page', async () => {
    await open(A('/mailto'))
    const before = (await ev(() => globalThis.__swyr.appLinks())).length
    await clickPage('#m')
    const t0 = Date.now()
    let links = []
    while (Date.now() - t0 < 5000) {
      links = await ev(() => globalThis.__swyr.appLinks())
      if (links.length > before) break
      await sleep(200)
    }
    assert.deepEqual(links.slice(before), ['mailto:someone@example.com?subject=hi'], 'handed to macOS once')
    assert.ok((await activeUrl()).endsWith('/mailto'), 'the page stayed')
    // without a click, a page cannot launch an app link
    await tabEval(`location.href = 'mailto:auto@example.com'; true`)
    await sleep(1000)
    assert.equal((await ev(() => globalThis.__swyr.appLinks())).length, before + 1, 'no hand-off without a click')
  })

  await check('navigation', 'app links: a page cannot open vscode or System Settings links, even with a click', async () => {
    await open(A('/link?href=' + encodeURIComponent('vscode://file/etc/hosts') + '&second=' + encodeURIComponent('x-apple.systempreferences:com.apple.preference.security')))
    const before = (await ev(() => globalThis.__swyr.appLinks())).length
    await clickPage('#l')
    await sleep(1200)
    await clickPage('#l2')
    await sleep(1500)
    assert.deepEqual((await ev(() => globalThis.__swyr.appLinks())).slice(before), [], 'nothing handed to macOS')
    assert.ok((await activeUrl()).includes('/link?href='), 'the page stayed')
  })

  // last of the in-app checks: page dialogs are swyr's own sheets now (no native alert), kept last all the same
  await check('dialogs', 'alert loop: a page that calls alert() 30 times after a click leaves swyr responsive', async () => {
    await open(A('/alertloop'))
    await clickPage('#go')
    const t0 = Date.now()
    // each alert() is a sheet swyr shows and the page waits on (as in other browsers); from the second one the sheet offers
    // "Don't let this page show more dialogs": a person answers OK once, ticks that box and answers OK, and the
    // page's remaining alerts are answered at once
    s = await t.waitFor((s) => dialogOn('jsDialog')(s) && win(s).overlay.jsKind === 'alert', 'the first alert sheet', 8000)
    assert.ok(!win(s).overlay.offerSuppress, 'the first sheet does not offer to stop dialogs yet')
    const firstId = win(s).overlay.promptId
    await sleep(700) // armed
    await clickOverlayButton('OK')
    s = await t.waitFor((s) => dialogOn('jsDialog')(s) && win(s).overlay.promptId !== firstId, 'the second alert sheet', 8000)
    assert.ok(win(s).overlay.offerSuppress, 'the second sheet offers to stop the page\'s dialogs')
    await sleep(700)
    const box = await overlayJs(`(() => { const a = document.querySelector('[data-js-suppress]').getBoundingClientRect(); return { x: Math.round(a.x + a.width / 2), y: Math.round(a.y + a.height / 2) } })()`)
    await clickAt('overlay', box)
    await sleep(200)
    assert.equal(await overlayJs(`document.querySelector('[data-js-suppress]').checked`), true, 'the box is ticked')
    await clickOverlayButton('OK')
    await t.waitFor((s) => active(s)?.title === 'loop done', 'the loop finished', 20000)
    assert.ok(!dialogOn('jsDialog')(await t.state()), 'no further alert sheet')
    // swyr still answers keys: Cmd+T opens the bar and Esc closes it
    await press('page', 'T', ['meta'], (s) => win(s).overlay?.kind === 'commandbar', 'cmd+t still works')
    await sleep(300)
    await send('overlay', escape())
    await t.waitFor((s) => win(s).overlay === null, 'esc closed it', 4000)
    return `loop took ${Date.now() - t0} ms with two sheets answered`
  })

  // ----- session: set up what a relaunch must bring back
  sessionBefore = await (async () => {
    await t.dispatch('space.switch', { id: home })
    const pinned = await open(A('/p/SessionPinned'))
    await t.dispatch('tab.pin', { id: pinned })
    const folder = await t.dispatch('folder.new', { name: 'Session box', section: 'pinned' })
    const inFolder = await open(A('/p/SessionInFolder'))
    await t.dispatch('tab.move', { id: inFolder, section: 'pinned', parentId: folder })
    const left = await open(A('/p/SessionLeft'))
    await t.dispatch('tab.activate', { id: left })
    await t.dispatch('split.add', { url: A('/p/SessionRight') }).catch(() => null)
    // a tab whose last load failed
    failedTab = await open(A('/p/SessionWillFail'))
    await t.dispatch('tab.navigate', { itemId: failedTab, url: `http://127.0.0.1:${S.refusedPort}/session-failed` })
    await sleep(1500)
    const last = await open(A('/p/SessionActive'))
    await t.dispatch('tab.activate', { id: last })
    await t.waitIdle()
    await sleep(800)
    return t.state()
  })().catch(async (err) => {
    await stopIfAppGone('session: setting up tabs for the relaunch')
    checks.push({ name: 'session: setting up tabs for the relaunch', group: 'session', pass: false, detail: String(err?.message ?? err).slice(0, 400) })
    return null
  })
} catch (err) {
  await stopIfAppGone('suite ran to the end')
  checks.push({ name: 'suite ran to the end', group: 'session', pass: false, detail: String(err?.stack ?? err).slice(0, 500) })
  save()
} finally {
  // the session checks relaunch this profile: keep it (the harness removes it when this script exits)
  await t.close({ keepProfile: true })
}

// ===================================================================== session: relaunch the same profile
const sessionView = (s) => {
  const priv = new Set(s.spaces.filter((x) => x.incognito).map((x) => x.id))
  const items = s.items
    .filter((i) => !priv.has(i.spaceId) && i.blankWindow === undefined)
    .map((i) => [i.id, i.kind, i.section, i.parentId ?? '', i.spaceId ?? '', i.kind === 'tab' ? i.url : '', i.panes ? i.panes.itemIds.join('+') : ''].join(' | '))
    .sort()
  return { spaces: s.spaces.filter((x) => !priv.has(x.id)).map((x) => x.id + ' ' + x.name).sort(), items }
}
function sameSession(before, after) {
  const a = sessionView(before)
  const b = sessionView(after)
  assert.deepEqual(b.spaces, a.spaces, 'spaces')
  const missing = a.items.filter((x) => !b.items.includes(x))
  const extra = b.items.filter((x) => !a.items.includes(x))
  assert.ok(!missing.length && !extra.length, `items differ: missing ${missing.slice(0, 3).join(' ; ')} extra ${extra.slice(0, 3).join(' ; ')}`)
  assert.ok(a.items.some((x) => / \| pinned \| /.test(x)) && a.items.some((x) => x.includes(' | folder | ')) && a.items.some((x) => / \| split \| /.test(x)), 'the profile had pinned tabs, a folder and a split')
}
async function relaunch(label) {
  const t2 = watchExit(await launch({ userData: t.userData }), label)
  const s = await t2.waitFor((s) => s.windows?.length >= 1 && s.items.length > 0, label + ': state after relaunch')
  return { t2, s }
}

if (sessionBefore) {
  const activeBefore = sessionBefore.windows[0].activeItemId
  await check('session', 'quit and relaunch restores tabs, pinned tabs, folders, spaces, split view and the active tab', async () => {
    const { t2, s } = await relaunch('clean')
    try {
      sameSession(sessionBefore, s)
      const desc = (st) => JSON.stringify(st.windows.map((w) => ({ id: w.id, kind: w.kind, space: w.activeSpaceId, active: w.activeItemId, url: st.items.find((i) => i.id === w.activeItemId)?.url })))
      assert.equal(s.windows[0].activeItemId, activeBefore, `the active tab: before ${desc(sessionBefore)} after ${desc(s)}`)
      // the split row comes back as a split that can be shown
      const split = s.items.find((i) => i.kind === 'split')
      await t2.dispatch('tab.activate', { id: split.id })
      const s2 = await t2.waitFor((x) => x.windows[0].paneRects.length === 2, 'the split shows two panes', 8000)
      assert.equal(s2.windows[0].activeItemId, split.id)
    } finally {
      await t2.close()
    }
  })

  await check('session', 'a tab whose last load failed restores to the URL it was trying to load', async () => {
    const { t2, s } = await relaunch('failed tab')
    try {
      const it = s.items.find((i) => i.id === failedTab)
      assert.ok(it, 'the tab is there')
      assert.equal(it.url, `http://127.0.0.1:${S.refusedPort}/session-failed`)
    } finally {
      await t2.close()
    }
  })

  await check('session', 'after an unclean exit (the app process killed mid-session) a relaunch recovers the tabs', async () => {
    const { t2, s } = await relaunch('before kill')
    const before = s
    // a change made in this session, then the process stopped by its PID without a chance to quit
    const id = await t2.dispatch('tab.new', { url: A('/p/BeforeKill') })
    await t2.waitFor((x) => x.items.find((i) => i.id === id)?.title === 'BeforeKill', 'loaded', 8000)
    await sleep(1200)
    const pid = t2.app.process().pid
    t2.expectExit()
    process.kill(pid, 'SIGKILL')
    await new Promise((r) => (t2.app.process().exitCode !== null ? r() : t2.app.process().once('exit', r)))
    const { t2: t3, s: after } = await relaunch('after kill')
    try {
      assert.ok(after.items.some((i) => i.id === id && i.url.endsWith('/p/BeforeKill')), 'the tab opened just before the kill')
      const want = sessionView(before).items
      const got = sessionView(after).items
      const lost = want.filter((x) => !got.includes(x))
      assert.deepEqual(lost, [], 'nothing from before was lost')
      assert.ok(!fs.existsSync(path.join(t.userData, 'state.json.tmp')) || JSON.parse(fs.readFileSync(path.join(t.userData, 'state.json'), 'utf8')), 'state.json readable')
    } finally {
      await t3.close()
    }
  })
}
server.close()
save()
const failing = checks.filter((c) => !c.pass)
console.log(`behaviour: ${checks.length} checks, ${checks.length - failing.length} passed, ${failing.length} failed; results in ${path.relative(repo, resultsFile)}`)
process.exit(0)
