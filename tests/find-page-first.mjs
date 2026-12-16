// The find keys go to the page first, as in Chrome. A page that handles Cmd+F itself (its keydown handler calls
// preventDefault, as Google Docs does to open its own find box) keeps the key and swyr's find bar stays closed,
// also when the handler and the focus are inside an iframe; a page that leaves the key alone gets swyr's find bar,
// and a second press the page leaves unhandled falls through to it. The Edit menu item opens the bar whatever the
// page does, Cmd+K stays with the browser, and a case-insensitive search counts every match. One hidden launch;
// pages come from 127.0.0.1, nothing needs the network.
//
// What the harness can and cannot drive: the key presses are webContents.sendInputEvent, which enters Chromium where
// a real key press does (before-input-event, then the page in the focused frame). A key the page leaves unhandled
// then goes to the macOS menu bar only when it carries a real NSEvent, which a synthetic press does not, so that
// last hop is covered by checking the menu items hold live accelerators and running them as the menu bar would.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('find-page-first', 4)

// a keydown handler that takes Cmd+F (and Cmd+G) the way a page with its own find does; `limit` presses only
const GRAB = (limit) => `<script>
  window.__seen = []
  window.__prevented = 0
  let left = ${limit}
  document.addEventListener('keydown', (e) => {
    if (!e.metaKey || !/^[fg]$/i.test(e.key)) return
    window.__seen.push(e.key.toLowerCase() + (e.shiftKey ? '+shift' : ''))
    if (left > 0) { left--; e.preventDefault(); window.__prevented++ }
  })
</script>`

const pages = {
  plain: `<title>plain</title><h1>Units</h1><table><tr><td>Mass</td><td>kg</td></tr><tr><td>mass flow</td><td>kg/s</td></tr></table><p>Total MASS of the frame.</p>${GRAB(0)}`,
  grab: `<title>grab</title><p>Mass in a page with its own find</p>${GRAB(1000)}`,
  once: `<title>once</title><p>Mass in a page that takes only the first press</p>${GRAB(1)}`,
  inner: `<title>inner</title><textarea id="t">Mass</textarea>${GRAB(1000)}`,
  // Google Docs takes keys in a same-site iframe. (A frame from another site cannot be tested here: in a window that
  // is never focused, Chromium does not move key focus into a frame of another process, so the key reaches the
  // parent instead.)
  framed: `<title>framed</title><p>Mass outside the frame</p><iframe id="f" src="/inner"></iframe>`
}

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z]/gi, '')
  const body = pages[name]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><meta charset="utf-8">${body ?? 'missing'}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const P = (p) => `http://127.0.0.1:${server.address().port}${p}`

const step = (name) => console.log('step', name)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
const findOpen = (s) => win(s).overlay?.kind === 'find'

let t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  const tabJs = (prefix, code) =>
    t.app.evaluate(({ webContents }, [p, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      return wc ? wc.executeJavaScript(c, true) : null
    }, [prefix, code])
  /** a script in the first frame (of the tab at prefix) whose URL ends with suffix */
  const frameJs = (prefix, suffix, code) =>
    t.app.evaluate(({ webContents }, [p, sfx, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const f = wc?.mainFrame.framesInSubtree.find((x) => x.url.endsWith(sfx))
      return f ? f.executeJavaScript(c, true) : null
    }, [prefix, suffix, code])
  /** key events sent to the tab whose URL starts with prefix, the way a key press reaches it */
  const send = (prefix, events) =>
    t.app.evaluate(async ({ webContents }, [p, evs]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      if (!wc) return false
      for (const e of evs) {
        wc.sendInputEvent(e)
        await new Promise((r) => setTimeout(r, 30))
      }
      return true
    }, [prefix, events])
  const key = (keyCode, modifiers = []) => [
    { type: 'keyDown', keyCode, modifiers },
    { type: 'keyUp', keyCode, modifiers }
  ]
  const open = async (path) => {
    await t.dispatch('tab.new', { url: P(path) })
    const name = path.slice(1)
    await t.waitFor((s) => active(s)?.url === P(path) && active(s)?.title === name, `${name} loaded`)
    await t.waitIdle()
  }
  const closeFind = async () => {
    await t.dispatch('find.close')
    await t.waitFor((s) => !findOpen(s), 'find closed', 5000)
  }
  /** the bar stays closed for a while after a key press */
  const staysClosed = async (label) => {
    for (let i = 0; i < 8; i++) {
      await sleep(150)
      assert.ok(!findOpen(await t.state()), `swyr's find bar opened: ${label}`)
    }
  }

  const menuItem = (label) =>
    t.app.evaluate(({ Menu }, l) => {
      const item = Menu.getApplicationMenu().items.find((m) => m.label === 'Edit').submenu.items.find((x) => x.label === l)
      return item && { accelerator: item.accelerator ?? null, registered: item.registerAccelerator !== false, enabled: item.enabled }
    }, label)
  /** what a key press the page leaves unhandled runs: Chromium hands it to the menu bar, which runs the item */
  const clickMenu = (label) =>
    t.app.evaluate(({ Menu }, l) => {
      Menu.getApplicationMenu().items.find((m) => m.label === 'Edit').submenu.items.find((x) => x.label === l).click()
    }, label)

  step('the find items carry their keys as live menu accelerators (the route of a key the page leaves alone)')
  for (const [label, accel] of [['Find…', 'Cmd+F'], ['Find Next', 'Cmd+G'], ['Find Previous', 'Cmd+Shift+G']]) {
    assert.deepEqual(await menuItem(label), { accelerator: accel, registered: true, enabled: true }, label)
  }

  step('Cmd+F on a plain page reaches the page unhandled; the menu route opens swyr\'s bar; "mass" finds Mass, mass and MASS')
  await open('/plain')
  assert.ok(await send(P('/plain'), key('F', ['meta'])))
  for (let i = 0; i < 40 && !(await tabJs(P('/plain'), 'window.__seen.length')); i++) await sleep(100)
  assert.deepEqual(await tabJs(P('/plain'), 'window.__seen'), ['f'], 'swyr left Cmd+F to the page')
  assert.equal(await tabJs(P('/plain'), 'window.__prevented'), 0, 'the page did not handle it')
  await clickMenu('Find…')
  await t.waitFor((s) => findOpen(s), 'find bar via the Find menu item', 5000)
  await t.dispatch('find.update', { query: 'mass' })
  let s = await t.waitFor((s) => findOpen(s) && win(s).overlay.matches === 3, 'three matches', 5000)
  assert.equal(win(s).overlay.active, 1, 'counter on the first match')
  await clickMenu('Find Next')
  s = await t.waitFor((s) => win(s).overlay.active === 2, 'Find Next moves to the second match', 5000)
  await clickMenu('Find Previous')
  s = await t.waitFor((s) => win(s).overlay.active === 1, 'Find Previous moves back', 5000)
  assert.equal(win(s).overlay.matches, 3)
  await closeFind()

  step('outside page content (the shell) Cmd+F is still taken by swyr at once')
  assert.ok(await send('swyr://shell', key('F', ['meta'])))
  await t.waitFor((s) => findOpen(s), 'find bar via Cmd+F in the shell', 5000)
  await closeFind()

  step('a page that handles Cmd+F keeps it and swyr\'s bar stays closed')
  await open('/grab')
  assert.ok(await send(P('/grab'), key('F', ['meta'])))
  for (let i = 0; i < 40 && !(await tabJs(P('/grab'), 'window.__seen.length')); i++) await sleep(100)
  assert.deepEqual(await tabJs(P('/grab'), 'window.__seen'), ['f'], 'the page saw Cmd+F')
  await staysClosed('page handled Cmd+F')
  assert.ok(await send(P('/grab'), key('G', ['meta'])))
  for (let i = 0; i < 40 && (await tabJs(P('/grab'), 'window.__seen.length')) < 2; i++) await sleep(100)
  assert.deepEqual(await tabJs(P('/grab'), 'window.__seen'), ['f', 'g'], 'the page saw Cmd+G')
  await staysClosed('page handled Cmd+G')

  step('the Edit menu item still opens swyr\'s bar on that page')
  await clickMenu('Find…')
  await t.waitFor((s) => findOpen(s), 'find bar via the menu', 5000)
  await closeFind()

  step('Cmd+K stays with the browser even on a page that grabs keys')
  const before = await tabJs(P('/grab'), 'window.__seen.length')
  assert.ok(await send(P('/grab'), key('K', ['meta'])))
  await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'command bar via Cmd+K', 5000)
  await t.dispatch('commandbar.close')
  await t.waitFor((s) => !win(s).overlay, 'command bar closed', 5000)
  assert.equal(await tabJs(P('/grab'), 'window.__seen.length'), before)

  step('a second press the page leaves unhandled goes on to swyr (the menu route)')
  await open('/once')
  assert.ok(await send(P('/once'), key('F', ['meta'])))
  for (let i = 0; i < 40 && !(await tabJs(P('/once'), 'window.__seen.length')); i++) await sleep(100)
  await staysClosed('first press handled by the page')
  assert.ok(await send(P('/once'), key('F', ['meta'])))
  for (let i = 0; i < 40 && (await tabJs(P('/once'), 'window.__seen.length')) < 2; i++) await sleep(100)
  assert.deepEqual(await tabJs(P('/once'), 'window.__seen'), ['f', 'f'], 'the page saw both presses')
  assert.equal(await tabJs(P('/once'), 'window.__prevented'), 1, 'it left the second one unhandled')
  await clickMenu('Find…')
  await t.waitFor((s) => findOpen(s), 'find bar on the second press', 5000)
  await closeFind()

  for (const page of ['/framed']) {
    step('a handler inside an iframe with the focus in it keeps Cmd+F')
    await open(page)
    for (let i = 0; i < 50 && (await frameJs(P(page), '/inner', 'document.readyState')) !== 'complete'; i++) await sleep(100)
    await tabJs(P(page), 'document.getElementById("f").focus(); true')
    await frameJs(P(page), '/inner', 'window.focus(); document.getElementById("t").focus(); true')
    // the iframe is the parent's active element and the text area the iframe's
    for (let i = 0; i < 40 && (await tabJs(P(page), 'document.activeElement.id')) !== 'f'; i++) await sleep(100)
    assert.equal(await tabJs(P(page), 'document.activeElement.id'), 'f', 'the iframe has the focus')
    assert.equal(await frameJs(P(page), '/inner', 'document.activeElement.id'), 't', 'the text area in the iframe has the focus')
    assert.ok(await send(P(page), key('F', ['meta'])))
    for (let i = 0; i < 40 && !(await frameJs(P(page), '/inner', 'window.__seen.length')); i++) await sleep(100)
    assert.deepEqual(await frameJs(P(page), '/inner', 'window.__seen'), ['f'], 'the iframe saw Cmd+F')
    await staysClosed(`iframe handled Cmd+F (${page})`)
  }

  console.log('find-page-first: all checks passed')
} finally {
  await t.close()
  server.close()
}
process.exit(0)
