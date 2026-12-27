// Cmd+[ goes back one entry and Cmd+] forward one entry in the page in front, wherever the keyboard is.
// One hidden launch, local pages on 127.0.0.1 only. The keys are sent as input events to the contents
// that has the keyboard; the last hop from the macOS menu bar cannot be made here, so K1 reads the menu instead.
//   K1  the Tabs menu shows the keys beside Back and Forward, and no other command has them
//   K2  focus in the page: 1, 2, 3, then back, back, forward; at either end of the history nothing happens
//   K3  focus in a text field of a page that takes every key for itself; plain [ and ] are typed into it
//   K4  focus in the address row, and in the address field it opens
//   K5  focus in the sidebar, and in the field that renames a tab there
//   K6  a split: the focused pane moves, the other stays
//   K7  two presses in a row, with no wait for the first page
// BACKKEYS_ONLY=K1,K2 runs those parts alone.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('backkeys155', 12)
const only = (process.env.BACKKEYS_ONLY || '').split(',').filter(Boolean)

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  const greedy = p.startsWith('/greedy')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><title>${p.slice(1)}</title><h1>${p}</h1><textarea id="field"></textarea>${
    greedy ? `<script>window.keys = []; addEventListener('keydown', (e) => { keys.push(e.code); if (e.metaKey) { e.preventDefault(); e.stopImmediatePropagation() } }, true)</script>` : ''
  }`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)

/** the address of the page in front (in a split, the focused pane) */
const front = () =>
  ev(async () => {
    const s = await globalThis.__swyr.getState()
    const w = s.windows[0]
    const item = s.items.find((i) => i.id === w.activeItemId)
    return item?.panes ? s.items.find((i) => i.id === item.panes.itemIds[item.panes.focused ?? 0])?.url : item?.url
  })
async function shows(url, label) {
  let last
  for (let i = 0; i < 80; i++) {
    last = await front()
    if (last === url) {
      await t.waitIdle()
      return
    }
    await sleep(100)
  }
  assert.equal(last, url, label)
}
const send = async (target, keyCode, modifiers = []) => {
  const events = [{ type: 'keyDown', keyCode, modifiers }, ...(modifiers.length ? [] : [{ type: 'char', keyCode }]), { type: 'keyUp', keyCode, modifiers }]
  assert.ok(await ev((_e, a) => globalThis.__swyr.sendInput(a.target, a.events), { target, events }), `${target} takes keys`)
}
const back = (target) => send(target, '[', ['meta'])
const forward = (target) => send(target, ']', ['meta'])
/** run code in the contents whose address starts with prefix */
const js = (prefix, code) =>
  ev(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(a.prefix))
    return wc ? wc.executeJavaScript(a.code, true) : null
  }, { prefix, code })
async function until(prefix, code, label) {
  for (let i = 0; i < 60; i++) {
    if (await js(prefix, code)) return
    await sleep(100)
  }
  assert.fail(label)
}
/** a new tab that went to name1, name2 and name3 */
async function three(name) {
  await t.dispatch('tab.new', { url: at(name + 1) })
  await shows(at(name + 1), 'the first page')
  for (const n of [2, 3]) {
    await t.dispatch('tab.navigate', { url: at(name + n) })
    await shows(at(name + n), `page ${n}`)
  }
  return (await t.state()).windows[0].activeItemId
}
/** back, back, forward with the keyboard in a contents; ready puts it there again after each page */
async function walk(name, target, ready = async () => {}) {
  for (const [press, n, what] of [[back, 2, 'Cmd+[ once'], [back, 1, 'Cmd+[ twice'], [forward, 2, 'Cmd+] once']]) {
    await ready()
    await press(target)
    await shows(at(name + n), `${what}, keyboard in the ${target}`)
  }
}

const parts = {
  async K1() {
    const table = await t.dispatch('shortcuts.list')
    const on = (key) => table.filter((b) => b.accelerator === key).map((b) => b.command)
    assert.deepEqual([on('Cmd+['), on('Cmd+]')], [['tab.back'], ['tab.forward']])
    const items = await ev(({ Menu }) =>
      Menu.getApplicationMenu().items.find((m) => m.label === 'Tabs').submenu.items.filter((i) => /^(Back|Forward)$/.test(i.label)).map((i) => [i.label, i.accelerator, i.enabled, i.registerAccelerator]))
    assert.deepEqual(items, [['Back', 'Cmd+[', true, true], ['Forward', 'Cmd+]', true, true]])
  },
  async K2() {
    await three('page')
    await forward('page')
    await sleep(500)
    assert.equal(await front(), at('page3'), 'Cmd+] at the end')
    await walk('page', 'page')
    await back('page')
    await shows(at('page1'), 'back at the first page')
    const before = (await t.state()).items.length
    for (let i = 0; i < 2; i++) await back('page')
    await sleep(700)
    // a new tab page may come before the first address
    const url = await front()
    assert.ok(url === at('page1') || url.startsWith('swyr://newtab'), url)
    assert.equal((await t.state()).items.length, before, 'no tab opened or closed')
  },
  async K3() {
    await three('greedy')
    const focus = async () => assert.equal(await js(await front(), `(() => { const f = document.getElementById('field'); f.focus(); return document.activeElement === f })()`), true)
    await focus()
    await send('page', '[')
    await send('page', ']')
    await until(at('greedy3'), `document.getElementById('field').value === '[]'`, 'plain [ and ] are typed')
    await walk('greedy', 'page', focus)
  },
  async K4() {
    await three('address')
    await walk('address', 'shell', () => js('swyr://shell', `document.querySelector('[data-testid="url-field"]').focus()`))
    await t.dispatch('tab.navigate', { url: at('address3') })
    await shows(at('address3'), 'page 3 again')
    await back('page')
    await shows(at('address2'), 'page 2 again')
    const open = async () => {
      if (!(await t.state()).windows[0].overlay) await t.dispatch('commandbar.open', { mode: 'current' })
      await until('swyr://overlay', `document.activeElement === document.querySelector('[cmdk-input]') && Boolean(document.activeElement)`, 'the address field has the keyboard')
    }
    await open()
    await back('overlay')
    await shows(at('address1'), 'Cmd+[ in the address field')
    await open()
    await forward('overlay')
    await shows(at('address2'), 'Cmd+] in the address field')
    if ((await t.state()).windows[0].overlay) await t.dispatch('commandbar.close')
  },
  async K5() {
    const id = await three('side')
    await walk('side', 'shell', () => js('swyr://shell', `(() => { const r = document.querySelector('[data-item="${id}"]'); r.tabIndex = r.tabIndex; r.focus() })()`))
    await t.dispatch('tab.rename', { id })
    await until('swyr://shell', `document.activeElement?.tagName === 'INPUT'`, 'the rename field has the keyboard')
    await back('shell')
    await shows(at('side1'), 'Cmd+[ in the rename field')
    await send('shell', 'Escape')
  },
  async K6() {
    const other = await three('left')
    const mine = await three('right')
    await t.dispatch('split.add', { itemId: other })
    const s = await t.waitFor((x) => x.items.some((i) => i.panes?.itemIds.includes(mine) && i.panes.itemIds.includes(other)), 'the split')
    const split = s.items.find((i) => i.panes?.itemIds.includes(mine))
    const url = async (id) => (await t.state()).items.find((i) => i.id === id).url
    const names = { [mine]: 'right', [other]: 'left' }
    for (const [i, id] of split.panes.itemIds.entries()) {
      await t.dispatch('split.focus', { pane: i + 1 })
      await shows(at(names[id] + 3), 'the focused pane')
      const rest = split.panes.itemIds.find((x) => x !== id)
      const still = await url(rest)
      await walk(names[id], 'page')
      assert.equal(await url(rest), still, 'the other pane stays')
    }
  },
  async K7() {
    await three('fast')
    await back('page')
    await back('page')
    await shows(at('fast1'), 'two quick presses')
  }
}

let failed = 0
try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  for (const [name, run] of Object.entries(parts)) {
    if (only.length && !only.includes(name)) continue
    try {
      await run()
      console.log('PASS', name)
    } catch (err) {
      failed++
      console.log('FAIL', name, String(err?.stack ?? err).split('\n').slice(0, 12).join('\n  '))
    }
  }
} finally {
  await t.close()
  server.close()
}
console.log(failed ? `backkeys155: ${failed} failed` : 'backkeys155: all passed')
process.exit(failed ? 1 : 0)
