// Shortcuts whose keys also type or edit text (Option+digit, Ctrl+N, Ctrl+Shift+E) are left to a text field that has the
// keyboard, and a shortcut goes by the character the keyboard layout types, not by the place of the key.
// One hidden launch, local pages on 127.0.0.1 only. A key is sent with its place (code), its character (key), the text it
// types and what the system's text keys do (commands), so a layout is imitated; no real layout was used. A key with Option
// or Control that the page leaves alone goes on to the real menu bar here, also in a hidden window.
//   F1  a textarea      F2  a contenteditable      F3  a field in a frame      F4  the address bar
//   F5  the field that renames a tab      F6  a note
//   F7  what counts as a field: closed and open shadow roots, custom elements, elements with a tabindex, design mode
//   F8  a page that does not answer in time: it gets the key, and nothing runs for that press
//   F9  a shortcut set by hand to Option and a letter
//   F10 an answer holds while Option is held, and is thrown away as Option goes up, on Tab, on a mouse button and on navigation
//   F11 the menu bar: a key given to the page runs nothing there, choosing the item does
//   F12 a key given to a busy page runs nothing late: not after the focus went and came back, nor after keys elsewhere. The
//       focus is moved by the app, as no window is shown; for another app coming in front the two events are sent by hand
//   F13 a key held down: what its first press got holds for its repeats
//   L1  letters with Cmd      L2  with Option too, once the key was seen      L3  punctuation at a letter's place, and digits
//   L4  the recorder of Settings names the letter typed
// KEYS_ONLY=F1,L1 runs those parts alone.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('keys172', 12)
const only = (process.env.KEYS_ONLY || '').split(',').filter(Boolean)

const LINES = 'one\ntwo\nthree'
const pages = {
  area: `<textarea id="f" rows="5">${LINES}</textarea>`,
  rich: `<div id="f" contenteditable style="white-space:pre">${LINES}</div>`,
  frame: '<iframe id="frame" src="/inner"></iframe>',
  inner: '<input id="f">',
  kinds: `<textarea id="f"></textarea><select id="select"><option>a</select><input id="check" type="checkbox"><button id="button">b</button>
    <div id="text" tabindex="0">text</div><div id="box" tabindex="0"><p>a</p></div>
    <x-field id="closed"></x-field><div id="plain"></div><span id="inline"></span><div id="tab" tabindex="0"></div>
    <x-bare id="bare" tabindex="0">bare</x-bare><div id="open"></div><x-open id="openButton"></x-open>
    <iframe id="design"></iframe><script>
    const at = (id) => document.getElementById(id)
    const root = (host, mode, html, more) => { const r = host.attachShadow({ mode, ...more }); r.innerHTML = html; return r }
    const inner = {}
    for (const id of ['closed', 'plain', 'inline']) inner[id] = root(at(id), 'closed', '<input>').firstChild
    inner.tab = root(at('tab'), 'closed', '<input>', { delegatesFocus: true }).firstChild
    inner.open = root(root(at('open'), 'open', '<x-in></x-in>').firstChild, 'open', '<input>').firstChild
    inner.openButton = root(at('openButton'), 'open', '<button>b</button>').firstChild
    window.put = (id) => { window.focus(); (inner[id] ?? at(id)).focus(); return document.activeElement.id }
    design.contentDocument.designMode = 'on'
    </script>`
}
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.slice(1)
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(`<!doctype html><title>${name}</title><body>${pages[name.replace(/\d+$/, '')] ?? '<h1>page</h1>'}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}/${p}`

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const front = (s) => s.items.find((i) => i.id === win(s).activeItemId)

/** run code in the contents whose address starts with prefix */
const js = (prefix, code) =>
  ev(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(a.prefix))
    return wc ? wc.executeJavaScript(a.code, true) : null
  }, { prefix, code })
async function until(read, ok, label) {
  let v
  for (let i = 0; i < 80; i++) {
    v = await read()
    if (ok(v)) return v
    await sleep(100)
  }
  assert.fail(`${label}: ${JSON.stringify(v)}`)
}

const CDP = { alt: 1, control: 2, meta: 4, shift: 8 }
/** a place's number in the engine and on the system. Without the second one the browser passes the key on unseen */
const PLACES = {
  KeyE: [69, 14], KeyF: [70, 3], KeyK: [75, 40], KeyL: [76, 37], KeyN: [78, 45], KeyS: [83, 1], KeyW: [87, 13], KeyX: [88, 7], KeyY: [89, 16], KeyZ: [90, 6],
  ShiftLeft: [16, 56], Tab: [9, 48], Digit1: [49, 18], Digit8: [56, 28], Minus: [189, 27], Escape: [27, 53]
}
/**
 * a key press in the contents whose address starts with prefix. mods: "alt shift"; text: what it types; does: what the
 * system's text keys make of it. Option or Control goes down first and up last, as under a finger, unless down or up is
 * false. repeats: how often the key repeats, every 50 ms, before it goes up. plain: what it types without Option or Control
 */
async function press(prefix, code, key, mods = '', { text, does, down = true, up = true, repeats = 0, plain = code.slice(-1) } = {}) {
  const names = mods.split(' ').filter(Boolean)
  const ok = await ev(
    async ({ webContents }, a) => {
      const wc = webContents.getAllWebContents().find((c) => !c.isDestroyed() && c.getURL().startsWith(a.prefix))
      if (!wc) return false
      if (!wc.debugger.isAttached()) wc.debugger.attach()
      const seen = new Promise((r) => {
        const on = (_e, i) => i.type === 'keyDown' && i.code === a.code && (wc.off('before-input-event', on), r(true))
        wc.on('before-input-event', on)
        setTimeout(r, 3000, false)
      })
      const send = (e) => wc.debugger.sendCommand('Input.dispatchKeyEvent', e).catch(() => undefined)
      const [mkey, mcode, mvk, mnative] = a.modifier ?? []
      const modifier = { key: mkey, code: mcode, windowsVirtualKeyCode: mvk, nativeVirtualKeyCode: mnative }
      // nothing sent is waited for: a page that is busy answers later
      if (a.modifier && a.down) {
        void send({ ...modifier, type: 'rawKeyDown', modifiers: a.modifiers })
        await new Promise((r) => setTimeout(r, 80))
      }
      const e = { key: a.key, code: a.code, windowsVirtualKeyCode: a.place[0], nativeVirtualKeyCode: a.place[1], modifiers: a.modifiers }
      // (the menu bar knows a key by its character without Option or Control)
      const plain = a.modifier ? { text: a.text ?? a.plain, unmodifiedText: a.plain } : {}
      void send({ ...e, ...plain, type: 'rawKeyDown', ...(a.does ? { commands: [a.does] } : {}) })
      // (as from a keyboard, the engine drops the character of a key that the browser took)
      if (a.text) void send({ ...e, type: 'char', text: a.text })
      for (let i = 0; i < a.repeats; i++) {
        await new Promise((r) => setTimeout(r, 50))
        void send({ ...e, ...plain, type: 'rawKeyDown', autoRepeat: true })
      }
      void send({ ...e, type: 'keyUp' })
      if (a.modifier && a.up) void send({ ...modifier, type: 'keyUp', modifiers: 0 })
      return seen
    },
    { prefix, key, code, text, does, place: PLACES[code], modifiers: names.reduce((n, m) => n | CDP[m], 0), down, up, repeats, plain: names.includes('shift') ? plain : plain.toLowerCase(), modifier: names.includes('meta') ? null : names.includes('alt') ? ['Alt', 'AltLeft', 18, 58] : names.includes('control') ? ['Control', 'ControlLeft', 17, 59] : null }
  )
  assert.ok(ok, `${prefix} takes keys`)
}

const docs = (s) => s.items.filter((i) => /^swyr:\/\/(note|canvas)\//.test(i.url)).length
const FAV = at('favorite')
/** a new tab in front */
async function open(url) {
  await t.dispatch('tab.new', { url })
  const s = await t.waitFor((s) => front(s)?.url === url, url)
  await t.waitIdle()
  return front(s).id
}
/** nothing ran: the same tab is in front, and no note or canvas was made */
async function still(before, label) {
  await sleep(400)
  const s = await t.state()
  assert.equal(front(s)?.url, front(before)?.url, `${label}: the tab in front`)
  assert.equal(docs(s), docs(before), `${label}: notes and canvases`)
}
/**
 * the keys in a field: Option+1 (a favorite is there) and Option+8 (none is) type, Ctrl+N and Ctrl+Shift+E are the
 * field's. value reads the field's text; start puts the keyboard in the field, on its first line
 */
async function inField(prefix, start, value) {
  await start()
  const s = await t.state()
  const count = async (c) => (await value()).split(c).length - 1
  const had = [await count('¡'), await count('{')]
  await press(prefix, 'Digit1', '¡', 'alt', { text: '¡' })
  await until(() => count('¡'), (n) => n === had[0] + 1, 'Option+1 types its character')
  await press(prefix, 'Digit8', '{', 'alt', { text: '{' })
  await until(() => count('{'), (n) => n === had[1] + 1, 'Option+8 types its character')
  await press(prefix, 'KeyN', 'n', 'control', { does: 'moveDown' })
  await press(prefix, 'KeyE', 'E', 'control shift', { does: 'moveToEndOfParagraphAndModifySelection' })
  await still(s, 'in the field')
}
/** to an open tab again */
async function back(url) {
  await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url === url).id })
  await t.waitFor((s) => front(s)?.url === url, 'the page again')
  await t.waitIdle()
}
/** Ctrl+N makes one note, not two */
async function oneNote(url) {
  const n = docs(await t.state())
  await press(url, 'KeyN', 'n', 'control')
  await t.waitFor((s) => docs(s) > n && front(s)?.url.startsWith('swyr://note/'), 'Ctrl+N on the page makes a note')
  await sleep(500)
  assert.equal(docs(await t.state()), n + 1, 'one note')
}
/** the same keys with the keyboard on the page itself run their commands */
async function onPage(url, blur) {
  await blur()
  await press(url, 'Digit1', '¡', 'alt', { text: '¡' })
  await t.waitFor((s) => front(s)?.url === FAV, 'Option+1 on the page goes to the favorite')
  await back(url)
  await blur()
  await oneNote(url)
  await back(url)
}
/** a click on an empty place of the contents */
const click = (prefix) =>
  ev(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((c) => c.getURL().startsWith(u))
    if (!wc.debugger.isAttached()) wc.debugger.attach()
    for (const type of ['mousePressed', 'mouseReleased']) void wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 300, y: 300, button: 'left', clickCount: 1 }).catch(() => undefined)
  }, prefix)
/** the page is busy for a while, from now on */
async function busy(url, ms) {
  await js(url, `setTimeout(() => { const end = Date.now() + ${ms}; while (Date.now() < end); }, 0); 1`)
  await sleep(60)
}
const free = (url) => js(url, 'new Promise((r) => setTimeout(r, 50, 1))')
const sidebar = async () => (await t.state()).settings.sidebarVisible
/** whether a press shows or hides the sidebar */
async function toggles(prefix, code, key, mods, want, label) {
  const before = await sidebar()
  await press(prefix, code, key, mods)
  if (want) await until(sidebar, (v) => v !== before, label)
  else {
    await sleep(400)
    assert.equal(await sidebar(), before, label)
  }
}

const parts = {
  async F1() {
    const url = at('area1')
    await open(url)
    const start = () => js(url, 'f.focus(); f.setSelectionRange(1, 1)')
    await inField(url, start, () => js(url, 'f.value'))
    await start()
    await press(url, 'KeyN', 'n', 'control', { does: 'moveDown' })
    await until(() => js(url, "f.value.slice(0, f.selectionStart).split('\\n').length"), (n) => n === 2, 'Ctrl+N goes to the next line')
    // a key with Cmd is swyr's in a field too
    await toggles(url, 'KeyS', 's', 'meta', true, 'Cmd+S in the field')
    await onPage(url, () => js(url, 'f.blur()'))
  },
  async F2() {
    const url = at('rich1')
    await open(url)
    const start = () => js(url, 'f.focus(); getSelection().collapse(f.firstChild, 1)')
    await inField(url, start, () => js(url, 'f.textContent'))
    await onPage(url, () => js(url, 'f.blur()'))
  },
  async F3() {
    const url = at('frame1')
    await open(url)
    const inner = "document.getElementById('frame').contentWindow"
    await until(() => js(url, `Boolean(${inner}.f)`), (v) => v === true, 'the frame')
    await inField(url, () => js(url, `${inner}.focus(); ${inner}.f.focus()`), () => js(url, `${inner}.f.value`))
    await onPage(url, () => js(url, `${inner}.f.blur(); ${inner}.focus()`))
  },
  async F4() {
    await open(at('page1'))
    const start = async () => {
      if (!win(await t.state()).overlay) await t.dispatch('commandbar.open', { mode: 'current' })
      await until(() => js('swyr://overlay', "Boolean(document.activeElement) && document.activeElement === document.querySelector('[cmdk-input]')"), (v) => v === true, 'the address bar has the keyboard')
    }
    await inField('swyr://overlay', start, () => js('swyr://overlay', "document.querySelector('[cmdk-input]').value"))
    await t.dispatch('commandbar.close')
  },
  async F5() {
    const id = await open(at('page2'))
    await t.dispatch('tab.rename', { id })
    await until(() => js('swyr://shell', 'document.activeElement?.tagName'), (v) => v === 'INPUT', 'the rename field has the keyboard')
    await inField('swyr://shell', async () => undefined, () => js('swyr://shell', 'document.activeElement.value'))
    await press('swyr://shell', 'Escape', 'Escape')
  },
  async F6() {
    await t.dispatch('note.new')
    const s = await t.waitFor((s) => front(s)?.url.startsWith('swyr://note/'), 'a note')
    await t.waitIdle()
    const url = front(s).url
    const start = async () => {
      await until(() => js(url, "(() => { const f = document.querySelector('[contenteditable=true]'); f?.focus(); return Boolean(f) && document.activeElement === f })()"), (v) => v === true, 'the note has the keyboard')
    }
    await inField(url, start, () => js(url, "document.querySelector('[contenteditable=true]').textContent"))
  },
  async F7() {
    const url = at('kinds1')
    await open(url)
    const wrong = []
    const told = async (what, id, field) => {
      if (id) assert.equal(await js(url, `put('${id}')`), id, what)
      else await js(url, 'design.contentWindow.focus()')
      const s = await t.state()
      await press(url, 'Digit1', '¡', 'alt', { text: '¡' })
      await sleep(400)
      const went = front(await t.state())?.url === FAV
      if (went === field) wrong.push(what)
      if (went) await back(url)
      else await still(s, what)
    }
    for (const [what, id] of [
      ['a text field', 'f'],
      ['a list', 'select'],
      ['a field in a closed root of a custom element', 'closed'],
      ['a field in a closed root of a div', 'plain'],
      ['a field in a closed root of a span', 'inline'],
      ['a field in a closed root of a div with a tabindex', 'tab'],
      ['a field in an open root in an open root', 'open'],
      ['a custom element with no root', 'bare'],
      ['a frame in design mode', null]
    ]) await told(what, id, true)
    for (const [what, id] of [
      ['a checkbox', 'check'],
      ['a button', 'button'],
      ['a div with a tabindex and text', 'text'],
      ['a div with a tabindex and a paragraph', 'box'],
      ['a button in an open root of a custom element', 'openButton']
    ]) await told(what, id, false)
    assert.deepEqual(wrong, [], 'told wrongly')
  },
  async F8() {
    const url = at('area2')
    await open(url)
    await js(url, 'f.focus(); 1')
    let s = await t.state()
    await busy(url, 500)
    await press(url, 'Digit1', '¡', 'alt', { text: '¡' })
    await until(() => js(url, "f.value.includes('¡')"), (v) => v === true, 'typed once the page is free')
    await still(s, 'in a field of a busy page')
    // no field: the page gets the key, and nothing runs, neither once the page is free nor from the menu bar
    await js(url, 'f.blur(); window.keys = []; addEventListener("keydown", (e) => keys.push(e.code)); 1')
    for (const ms of [500, 1600]) {
      s = await t.state()
      await busy(url, ms)
      await press(url, 'KeyN', 'n', 'control')
      await press(url, 'ShiftLeft', 'Shift', 'shift')
      await free(url)
      await still(s, `Ctrl+N, then Shift, in a page busy for ${ms} ms`)
      await busy(url, ms)
      await press(url, 'Digit1', '¡', 'alt', { text: '¡' })
      await press(url, 'ShiftLeft', 'Shift', 'shift')
      await free(url)
      await still(s, `Option+1, then Shift, in a page busy for ${ms} ms`)
      assert.deepEqual(await js(url, "keys.splice(0).filter((k) => /N|1/.test(k))"), ['KeyN', 'Digit1'], 'the page got both keys')
    }
    await oneNote(url)
    await back(url)
    await press(url, 'Digit1', '¡', 'alt', { text: '¡' })
    await t.waitFor((x) => front(x)?.url === FAV, 'pressed again, Option+1 goes to the favorite')
  },
  async F9() {
    const url = at('area3')
    await open(url)
    assert.equal((await t.dispatch('shortcuts.set', { id: 'sidebar.toggle', accelerator: 'Alt+K' })).ok, true)
    try {
      await js(url, 'f.focus(); 1')
      const before = await sidebar()
      await press(url, 'KeyK', '˚', 'alt', { text: '˚' })
      await until(() => js(url, "f.value.includes('˚')"), (v) => v === true, 'Option+K types its character')
      await sleep(300)
      assert.equal(await sidebar(), before)
      await js(url, 'f.blur(); 1')
      await toggles(url, 'KeyK', '˚', 'alt', true, 'Option+K on the page')
    } finally {
      await t.dispatch('shortcuts.reset', { id: 'sidebar.toggle' })
    }
  },
  async F10() {
    const url = at('area4')
    await open(url)
    const alt = (code, key, more) => press(url, code, key, 'alt', { text: key, ...more })
    // (Option+8 has no favorite to go to; the page is busy as the next key comes, so what is known already decides)
    await js(url, 'f.blur(); 1')
    await alt('Digit8', '{', { up: false })
    await busy(url, 1500)
    await alt('Digit1', '¡', { down: false })
    await t.waitFor((s) => front(s)?.url === FAV, 'a second digit while Option is held')
    for (const [what, moves] of [
      ['Option went up', () => press(url, 'ShiftLeft', 'Shift', 'shift')],
      ['Tab', () => press(url, 'Tab', 'Tab', 'alt', { down: false, up: false })],
      ['a mouse button', () => click(url)]
    ]) {
      await back(url)
      await js(url, 'document.activeElement.blur(); 1')
      const s = await t.state()
      await alt('Digit8', '{', { up: what === 'Option went up' })
      await busy(url, 1000)
      await moves()
      await alt('Digit1', '¡', { down: false })
      await free(url)
      await still(s, `${what}: the answer is thrown away`)
    }
    // on a page with nothing else to do the next key has an answer again
    const plain = at('page7')
    await open(plain)
    for (const [what, moves] of [
      ['Tab', () => press(plain, 'Tab', 'Tab', 'alt', { down: false, up: false })],
      ['a mouse button', () => click(plain)],
      ['a long while', () => sleep(5300)]
    ]) {
      await press(plain, 'Digit8', '{', 'alt', { text: '{', up: false })
      await moves()
      await sleep(150)
      await press(plain, 'Digit1', '¡', 'alt', { text: '¡', down: false })
      await t.waitFor((s) => front(s)?.url === FAV, `Option still held after ${what}`)
      await back(plain)
    }
    await back(url)
    // another page in the tab, with a field that has the keyboard
    await js(url, 'document.activeElement.blur(); 1')
    await alt('Digit8', '{', { up: false })
    const next = at('area6')
    await t.dispatch('tab.navigate', { url: next })
    await t.waitFor((s) => front(s)?.url === next, 'the other page')
    await t.waitIdle()
    await js(next, 'f.focus(); 1')
    const s = await t.state()
    await busy(next, 1000)
    await press(next, 'Digit1', '¡', 'alt', { text: '¡', down: false })
    await until(() => js(next, 'f.value'), (v) => v.includes('¡'), 'typed in the other page')
    await still(s, 'after a navigation')
  },
  async F11() {
    const url = at('area5')
    await open(url)
    /** the items of the menu bar with a key, [shown, runs] */
    const items = (accelerator, choose = '') =>
      ev(({ Menu }, a) => {
        const out = []
        const walk = (list) => list.forEach((i) => (i.accelerator === a.accelerator && out.push(i), i.submenu && walk(i.submenu.items)))
        walk(Menu.getApplicationMenu().items)
        if (a.choose) out.find((i) => i.visible === (a.choose === 'shown')).click()
        return out.map((i) => i.visible)
      }, { accelerator, choose })
    // the item that takes the key comes first, and is not shown
    for (const k of ['Ctrl+N', 'Ctrl+Alt+N', 'Ctrl+Shift+E', 'Alt+1']) assert.deepEqual(await items(k), [false, true], k)
    await js(url, 'f.focus(); 1')
    let s = await t.state()
    await press(url, 'KeyN', 'n', 'control', { does: 'moveDown' })
    await still(s, 'Ctrl+N in the field')
    await items('Ctrl+N', 'key')
    await still(s, 'a key that comes back to the menu bar later')
    await items('Ctrl+N', 'shown')
    s = await t.waitFor((x) => docs(x) === docs(s) + 1, 'New Note chosen in the menu')
    // with the contents gone that were given the key, a key is the menu bar's again
    await t.dispatch('tab.close', { id: s.items.find((i) => i.url === url).id })
    await until(() => ev(({ webContents }, u) => webContents.getAllWebContents().some((c) => c.getURL() === u), url), (v) => !v, 'the tab closed')
    await items('Ctrl+N', 'key')
    await t.waitFor((x) => docs(x) === docs(s) + 1, 'the key makes a note')
  },
  async F12() {
    const url = at('page8')
    await open(url)
    await js(url, 'window.keys = []; addEventListener("keydown", (e) => keys.push(e.code)); 1')
    const focus = (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((c) => c.getURL().startsWith(p)).focus(), prefix)
    const sidebar = async () => {
      await focus('swyr://shell')
      await sleep(80)
      await focus(url)
      await sleep(80)
    }
    const shift = (prefix) => press(prefix, 'ShiftLeft', 'Shift', 'shift')
    const late = []
    for (const [what, then] of [
      ['the sidebar and back', sidebar],
      ['Shift, the sidebar and back', async () => (await shift(url), sidebar())],
      ['Shift, a key in the sidebar', async () => (await shift(url), await focus('swyr://shell'), shift('swyr://shell'))],
      ['a key in the sidebar, and back', async () => (await focus('swyr://shell'), await shift('swyr://shell'), focus(url))],
      ['Cmd+L, then Esc', async () => {
        await press(url, 'KeyL', 'l', 'meta')
        await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'the address bar')
        await press('swyr://overlay', 'Escape', 'Escape')
        await t.waitFor((s) => !win(s).overlay, 'the address bar closed')
        await focus(url)
      }],
      ['another app and back', () => ev(({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((c) => c.getURL() === u)
        wc.emit('blur', {})
        wc.emit('focus', {})
      }, url)]
    ])
      for (const [code, key, mods, more] of [['KeyN', 'n', 'control', {}], ['Digit1', '¡', 'alt', { text: '¡' }]]) {
        const s = await t.state()
        await busy(url, 1500)
        await press(url, code, key, mods, more)
        await then()
        await free(url)
        await sleep(400)
        assert.ok((await js(url, 'keys.splice(0)')).includes(code), `${what}: the page got ${code}`)
        const now = await t.state()
        if (docs(now) !== docs(s) || front(now)?.url !== url) late.push(`${code}, ${what}: ${docs(now) - docs(s)} notes`)
        if (front(now)?.url !== url) await back(url)
      }
    // Ctrl+Option+N where K is, before N was typed: only the menu bar knows it, and it leaves it alone, now or later
    for (const ms of [0, 1000]) {
      const s = await t.state()
      if (ms) await busy(url, ms)
      await press(url, 'KeyK', 'Dead', 'control alt', { plain: 'n' })
      await press(url, 'ShiftLeft', 'Shift', 'shift')
      await free(url)
      await sleep(400)
      if (docs(await t.state()) !== docs(s)) late.push(`Ctrl+Option+N, busy for ${ms} ms`)
      if (front(await t.state())?.url !== url) await back(url)
    }
    assert.deepEqual(late, [], 'run late')
    await focus(url)
    await oneNote(url)
  },
  async F13() {
    const url = at('page9')
    await open(url)
    const s = await t.state()
    await busy(url, 500)
    await press(url, 'KeyN', 'n', 'control', { repeats: 24 })
    await free(url)
    await still(s, 'Ctrl+N held on a page that answers meanwhile')
    await oneNote(url)
    await back(url)
    // a press that runs its command goes on with it, as before
    const n = docs(await t.state())
    await press(url, 'KeyN', 'n', 'control', { repeats: 2 })
    await t.waitFor((x) => docs(x) === n + 3, 'three notes')
    // and one that types goes on typing
    const field = at('area7')
    await open(field)
    await js(field, 'f.focus(); f.onkeydown = (e) => e.code === "Digit1" && setTimeout(() => f.blur(), 100); 1')
    const typing = await t.state()
    await press(field, 'Digit1', '¡', 'alt', { text: '¡', repeats: 10 })
    await until(() => js(field, "f.value.includes('¡') && document.activeElement !== f"), (v) => v === true, 'typed, and then the field lost the keyboard')
    await still(typing, 'Option+1 held in a field')
  },
  async L1() {
    const url = at('page3')
    await open(url)
    // X and S have changed places
    await toggles(url, 'KeyS', 'x', 'meta', false, 'Cmd+X at the place of S does not hide the sidebar')
    await toggles(url, 'KeyX', 's', 'meta', true, 'Cmd+S at the place of X does')
    // W and Z have too: undo is not Close Tab
    await press(url, 'KeyW', 'z', 'meta')
    await still({ ...(await t.state()) }, 'Cmd+Z at the place of W')
    assert.equal(front(await t.state())?.url, url)
    // a layout of another script goes by the place
    await toggles(url, 'KeyS', 'ы', 'meta', true, 'Cmd+S on a layout with no Latin letter there')
    await press(url, 'KeyZ', 'w', 'meta')
    await t.waitFor((s) => !s.items.some((i) => i.url === url && i.section === 'today'), 'Cmd+W at the place of Z closes the tab')
  },
  async L2() {
    const url = at('page4')
    await open(url)
    assert.equal((await t.dispatch('shortcuts.set', { id: 'sidebar.toggle', accelerator: 'Cmd+Alt+Y' })).ok, true)
    try {
      // Y and Z have changed places, seen as they are typed
      await press(url, 'KeyZ', 'y', '', { text: 'y' })
      await press(url, 'KeyY', 'z', '', { text: 'z' })
      await toggles(url, 'KeyZ', '¥', 'meta alt', true, 'Cmd+Option+Y at the place of Z')
      await toggles(url, 'KeyY', 'Ω', 'meta alt', false, 'Cmd+Option+Z at the place of Y')
    } finally {
      await t.dispatch('shortcuts.reset', { id: 'sidebar.toggle' })
      for (const c of ['Y', 'Z']) await press(url, 'Key' + c, c.toLowerCase(), '', { text: c.toLowerCase() })
    }
  },
  async L3() {
    const url = at('page5')
    const id = await open(url)
    await t.dispatch('tab.navigate', { url: at('page6') })
    await t.waitFor((s) => front(s)?.url === at('page6'), 'a second page')
    await t.waitIdle()
    // a layout with a comma where S is, and [ where - is
    await toggles(at('page6'), 'KeyS', ';', 'meta', false, 'Cmd+; at the place of S')
    await press(at('page6'), 'Minus', '[', 'meta')
    await t.waitFor((s) => front(s)?.url === url, 'Cmd+[ at the place of - goes back')
    await t.waitIdle()
    // digits that need Shift: the place counts
    await press(url, 'Digit1', '&', 'meta')
    await t.waitFor((s) => front(s)?.id !== id, 'Cmd+1 where the key types & without Shift')
  },
  async L4() {
    await t.dispatch('shortcuts.open')
    await t.waitFor((s) => front(s)?.url.startsWith('swyr://settings'), 'Settings')
    await t.waitIdle()
    const url = 'swyr://settings'
    const recorded = t.dispatch('shortcuts.record', { id: 'sidebar.toggle' })
    await sleep(300)
    try {
      // (a press the browser does not see fails first: the recorder then ends by itself)
      const [, r] = await Promise.all([press(url, 'KeyF', 'U', 'meta shift'), recorded])
      assert.deepEqual(r, { ok: true, accelerator: 'Shift+Cmd+U' })
      await toggles(url, 'KeyF', 'U', 'meta shift', true, 'the key recorded')
    } finally {
      await t.dispatch('shortcuts.reset', { id: 'sidebar.toggle' })
    }
  }
}

let failed = 0
try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  await open(FAV)
  await t.dispatch('tab.favorite')
  await t.waitFor((s) => front(s)?.section === 'favorites', 'a favorite')
  for (const [name, run] of Object.entries(parts)) {
    if (only.length && !only.includes(name)) continue
    try {
      await run()
      console.log('PASS', name)
    } catch (err) {
      failed++
      console.log('FAIL', name, String(err?.stack ?? err).split('\n').slice(0, 8).join('\n  '))
    }
    if (win(await t.state()).overlay) await t.dispatch('commandbar.close')
  }
} finally {
  await t.close()
  server.close()
}
console.log(failed ? `keys172: ${failed} failed` : 'keys172: all passed')
process.exit(failed ? 1 : 0)
