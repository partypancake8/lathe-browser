// The rules of web pages make no window drag areas (two gaps: animations, BUGS row 1403, and scroll buttons, row 1404).
// Some sites ship the CSS of their own desktop app (chatgpt.com marks its header strip with -webkit-app-region: drag);
// Chrome ignores that on web pages, but Electron honours it in any webContents, so in a tab the strip would move the
// window and swallow clicks on the controls in it.
// Hidden launches, local server only. Checks: the drag areas the window really received from the page (Electron prints
// them with ELECTRON_DEBUG_DRAGGABLE_REGIONS) for elements and pseudo-elements a page can style, each beside a run
// without the sheet that shows the case makes a drag area; the document types, a document
// written by a javascript: address and one made by XSLT among them; navigations, history and popups; a button inside a
// strip takes a click; and swyr's own sidebar header still drags the window.
// A click sent with sendInputEvent goes straight to the page renderer and never meets the native window's drag
// hit-test, so the click only proves the page still gets the event.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'

process.env.ELECTRON_DEBUG_DRAGGABLE_REGIONS = '1'
process.env.ELECTRON_ENABLE_LOGGING = '1'
// a page that is not painted sends no areas; the window stays hidden
process.env.SWYR_TEST_VISIBLE_PAGES = '1'

const step = (name) => console.log('no-window-drag:', name)

const PAGE = (title) => `<!doctype html><title>${title}</title>
<style>
  body { margin: 0 }
  .draggable { -webkit-app-region: drag }
  .strong { -webkit-app-region: drag !important }
  .plain { app-region: drag }
  .pseudo::before { content: ''; display: block; height: 10px; -webkit-app-region: drag }
</style>
<header id="bar" class="draggable" style="height:56px;display:flex;align-items:center;gap:8px;padding:0 12px">
  <span id="picker" class="strong" role="button" style="padding:6px">ChatGPT</span>
  <button id="toggle" style="-webkit-app-region: drag !important">toggle</button>
</header>
<div id="plain" class="plain" style="height:20px"></div>
<div id="pseudo" class="pseudo"></div>
<div id="host"></div>
<script>
  window.__clicks = 0
  document.getElementById('toggle').addEventListener('click', () => window.__clicks++)
  const root = document.getElementById('host').attachShadow({ mode: 'open' })
  root.innerHTML = '<style>.d { -webkit-app-region: drag !important }</style><div class="d" id="inner" style="height:20px"></div>'
</script>`

const D = 'app-region: drag !important; -webkit-app-region: drag !important;'
const B = 'display: block; width: 200px; height: 40px;'
const SELECT = 'select, ::picker(select) { appearance: base-select }'
const SCROLLER = '#c { overflow: auto; width: 300px; height: 100px; scroll-marker-group: after }'
const WIDE = '<div id="c"><div style="width: 2000px; height: 20px">x</div></div>'
const SLOW = '::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 60s }'
const SHADOW = (css, html) => `host.attachShadow({ mode: 'closed' }).innerHTML = ${JSON.stringify(`<style>${css}</style>${html}`)}`
/** name: [css, html, script, what to do once it is there] */
const CASES = {
  'an element': [`#a { ${D} ${B} }`, '<div id="a">x</div>'],
  'html and body': [`html, body { ${D} }`, 'x'],
  '::before and ::after': [`#a::before, #a::after { content: ''; ${D} ${B} }`, '<div id="a">x</div>'],
  '::placeholder': [`input::placeholder { ${D} }`, '<input placeholder="hello there">'],
  '::file-selector-button': [`input::file-selector-button { ${D} }`, '<input type="file">'],
  '::details-content': [`details::details-content { ${D} ${B} }`, '<details open><summary>s</summary>x</details>'],
  '::backdrop of a dialog': [`dialog::backdrop { ${D} }`, '<dialog id="d">x</dialog>', 'd.showModal()'],
  '::backdrop of a popover': [`#d::backdrop { ${D} }`, '<div popover id="d">x</div>', 'd.showPopover()'],
  '::picker-icon': [`${SELECT} select::picker-icon { ${D} ${B} }`, '<select><option>a</select>'],
  '::picker(select)': [`${SELECT} ::picker(select) { ${D} ${B} }`, '<select><option>a<option>b</select>', '', 'pick'],
  '::checkmark': [`${SELECT} option::checkmark { ${D} ${B} }`, '<select><option selected>a<option>b</select>', '', 'pick'],
  '::scroll-marker': [`${SCROLLER} #c > div::scroll-marker { content: 'o'; ${D} ${B} }`, WIDE],
  '::scroll-marker-group': [`${SCROLLER} #c > div::scroll-marker { content: 'o' } #c::scroll-marker-group { ${D} ${B} }`, WIDE],
  '::column::scroll-marker': [`#c { columns: 100px; overflow: auto; width: 300px; height: 60px; scroll-marker-group: after } #c::column::scroll-marker { content: 'o'; ${D} ${B} }`, `<div id="c">${'word '.repeat(200)}</div>`],
  '::view-transition': [`::view-transition { ${D} } ${SLOW}`, 'x', '', 'transition'],
  '::view-transition-group': [`::view-transition-group(*) { ${D} } ${SLOW}`, 'x', '', 'transition'],
  '::view-transition-group-children': [`#a { view-transition-name: a; view-transition-group: contain } #b { view-transition-name: b } ::view-transition-group-children(a) { ${D} ${B} } ${SLOW}`, '<div id="a">x<div id="b">y</div></div>', '', 'transition'],
  '::view-transition-image-pair': [`::view-transition-image-pair(root) { ${D} } ${SLOW}`, 'x', '', 'transition'],
  '::view-transition-old': [`::view-transition-old(root) { ${D} } ${SLOW}`, 'x', '', 'transition'],
  '::view-transition-new': [`::view-transition-new(root) { ${D} } ${SLOW}`, 'x', '', 'transition'],
  '::view-transition of one element': [`#a { contain: layout; ${B} } #a::view-transition, #a::view-transition-group(*), #a::view-transition-image-pair(*), #a::view-transition-old(*), #a::view-transition-new(*) { ${D} } ${SLOW.replaceAll('::view', '#a::view')}`, '<div id="a">x</div>', '', 'element transition'],
  'parts of form controls': [`input::-webkit-slider-thumb, input::-webkit-slider-runnable-track { ${D} } input::-webkit-datetime-edit, input::-webkit-calendar-picker-indicator { ${D} }`, '<input type="range"><input type="date">'],
  'media controls': [`video::-webkit-media-controls, video::-webkit-media-controls-panel { ${D} }`, '<video controls width="300" height="150"></video>'],
  '::part': [`#host::part(p) { ${D} ${B} }`, '<div id="host"></div>', 'host.attachShadow({ mode: "open" }).innerHTML = "<b part=p>x</b>"'],
  'a closed shadow tree': ['', '<div id="host"><b>x</b></div>', SHADOW(`:host, slot, ::slotted(b), i, i::before, details::details-content { content: ''; ${D} ${B} }`, '<slot></slot><i>x</i><details open><summary>s</summary>y</details>')],
  'a sheet made by script': ['', '<div id="a">x</div>', `const s = new CSSStyleSheet(); s.replaceSync('#a { ${D} ${B} }'); document.adoptedStyleSheets = [s]`],
  'the window-drag property': [`#a, details::details-content { window-drag: move !important; ${B} }`, '<div id="a">x</div><details open><summary>s</summary>x</details>'],
  'an svg': [`svg, foreignObject, p { ${D} }`, '<svg width="200" height="60"><foreignObject width="50" height="50"><p>x</p></foreignObject></svg>'],
  'frame elements': [`iframe, object { ${D} }`, '<iframe srcdoc="x" width="300" height="100"></iframe>'],
  'document.open': ['', '<div>x</div>', `setTimeout(() => { const n = document.title; document.open(); document.write('<title>' + n + '</title><style>#a { ${D} ${B} }</style><div id="a">x</div>'); document.close() }, 50)`],
  // a new document in the frame of the old one, with no navigation the browser hears of
  'a javascript: address': ['', '<div>x</div>', `setTimeout(() => { location.href = 'javascript:' + encodeURIComponent(JSON.stringify('<title>' + document.title + '</title><style>#a { ${D} ${B} }</style><div id="a">written</div>')) }, 300)`, 'written'],
  'an XML page made by XSLT': ['', '', '', 'xslt']
}
/** cases that make no drag area even without the sheet: only the sheet's own no-drag list may show up */
const FRAMES = {
  'a srcdoc frame': ['', `<iframe srcdoc="<style>html, body { ${D} height: 100% }</style>x" width="300" height="100"></iframe>`],
  'a sandboxed frame': ['', `<iframe sandbox srcdoc="<style>html, body { ${D} height: 100% }</style>x" width="300" height="100"></iframe>`]
}
/** known gaps, open in BUGS.md: the sheet does not stop these. Printed, not judged, so an engine that closes one shows */
const GAPS = {
  // the change to the sheet's value takes as long as the page says, if the page was styled before the sheet arrived. It
  // mostly was not, so the sheet comes late here (sweep)
  'a transition of app-region (row 1403)': [`#a { ${D} ${B} transition: -webkit-app-region 1000000s allow-discrete }`, '<div id="a">x</div>', 'getComputedStyle(a).height'],
  'a transition of everything (row 1403)': [`#a { ${D} ${B} transition: all 1000000s allow-discrete }`, '<div id="a">x</div>', 'getComputedStyle(a).height'],
  '::scroll-button (row 1404)': [`${SCROLLER} #c::scroll-button(right) { content: '>'; ${D} ${B} }`, WIDE]
}
const ALL = { ...CASES, ...FRAMES, ...GAPS }

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html')
  const name = new URL(req.url, 'http://x').searchParams.get('case')
  if (name) {
    const [css, html, script, how] = ALL[name]
    if (how === 'xslt') {
      const part = new URL(req.url, 'http://x').searchParams.get('part')
      res.setHeader('content-type', 'text/xml')
      if (!part) return res.end(`<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="/?case=${encodeURIComponent(name)}&amp;part=sheet"?><r/>`)
      return res.end(`<?xml version="1.0"?><xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><html><head><title>${name}</title><style>#a { ${D} ${B} }</style></head><body><div id="a">x</div></body></html></xsl:template></xsl:stylesheet>`)
    }
    return res.end(`<!doctype html><title>${name}</title><style>${css}</style><body>${html}<script>${script ?? ''}</script>`)
  }
  if (req.url === '/animated') return res.end(`<!doctype html><title>Animated</title><style>@keyframes k { from { app-region: drag; width: 200px } to { app-region: drag; width: 300px } } #a { ${B} animation: k 2s infinite }</style><div id="a">x</div>`)
  if (req.url === '/plain') return res.end('<!doctype html><title>Plain</title><p>x</p>')
  res.end(PAGE(req.url === '/two' ? 'Two' : 'One'))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

const REGIONS = `(() => {
  const v = (el, pseudo) => { const cs = getComputedStyle(el, pseudo); return cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region') }
  const inner = document.getElementById('host').shadowRoot.getElementById('inner')
  return {
    bar: v(document.getElementById('bar')),
    picker: v(document.getElementById('picker')),
    toggle: v(document.getElementById('toggle')),
    plain: v(document.getElementById('plain')),
    pseudo: v(document.getElementById('pseudo'), '::before'),
    shadow: v(inner)
  }
})()`

/** opens every case in one tab of a hidden swyr; the drag and no-drag counts of the last list the window got */
async function sweep(sheet) {
  const t = await launch({})
  let log = ''
  t.app.process().stderr.on('data', (d) => (log += d))
  const got = {}
  try {
    await t.waitFor((s) => s.windows?.length, 'the window')
    if (!sheet) {
      await t.app.evaluate(({ app }) => {
        app.on('web-contents-created', (_e, wc) => {
          const real = wc.insertCSS
          wc.insertCSS = function (css, o) { return css.includes('app-region') ? Promise.resolve('') : real.call(this, css, o) }
        })
      })
    }
    else {
      await t.app.evaluate(({ app }) => {
        app.on('web-contents-created', (_e, wc) => {
          const real = wc.insertCSS
          wc.insertCSS = function (css, o) {
            if (!css.includes('app-region') || !this.getURL().includes('a%20transition%20of')) return real.call(this, css, o)
            return new Promise((resolve) => setTimeout(() => resolve(real.call(this, css, o)), 800))
          }
        })
      })
    }
    const id = await t.dispatch('tab.new', { url: 'about:blank' })
    const own = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => w.getURL().startsWith('swyr://')).map((w) => w.id))
    for (const [name, spec] of Object.entries(ALL)) {
      log = ''
      await t.dispatch('tab.navigate', { itemId: id, url: `${base}/?case=${encodeURIComponent(name)}` })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === name && !s.windows[0].tabs[id]?.loading, name)
      if (spec[3] === 'pick') {
        await sleep(250)
        await t.app.evaluate(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 }]))
      }
      if (spec[3] === 'transition') await t.app.evaluate(() => globalThis.__swyr.evalInActiveTab('document.startViewTransition(() => document.body.append("new")).ready.then(() => 1)'))
      if (spec[3] === 'element transition') await t.app.evaluate(() => globalThis.__swyr.evalInActiveTab('document.getElementById("a").startViewTransition(() => document.getElementById("a").append("new")).ready.then(() => 1)'))
      if (spec[3] === 'written') {
        const there = () => t.app.evaluate(() => globalThis.__swyr.evalInActiveTab('document.getElementById("a")?.textContent === "written"')).catch(() => false)
        let written = false
        for (let i = 0; i < 30 && !(written = await there()); i++) await sleep(100)
        assert.ok(written, 'the address wrote its document')
        await sleep(300)
      }
      const last = () => regions(log).filter((r) => !own.includes(r.id)).at(-1)
      const want = sheet ? (r) => r && r.drag === 0 && r.not > 0 : (r) => r?.drag > 0
      for (let i = 0; i < 20 && !want(last()); i++) await sleep(100)
      // a late list would show a drag area the first one did not have
      if (sheet) await sleep(200)
      got[name] = last() ?? null
    }
  } finally {
    await t.close()
  }
  return got
}

/** the lists Electron says it received, in order */
function regions(log) {
  return [...log.matchAll(/webContents (\d+): [^\n]*?(\d+) region\(s\) \((\d+) drag, (\d+) no-drag\)/g)].map((m) => ({ id: Number(m[1]), drag: Number(m[3]), not: Number(m[4]) }))
}

let failed = false
try {
  step('without the sheet every case makes a drag area, so the cases are real')
  const open = await sweep(false)
  const dead = Object.keys(CASES).filter((n) => !open[n]?.drag)
  assert.deepEqual(dead, [], 'cases that make no drag area by themselves')
  assert.deepEqual(Object.keys(FRAMES).filter((n) => open[n]?.drag), [], 'the areas of a frame inside a page never reach the window')

  step('with the sheet none of them makes one')
  const shut = await sweep(true)
  for (const n of Object.keys(GAPS)) step(`known gap ${n}: ${shut[n]?.drag ? 'still makes a drag area' : 'makes none now, so its row can be looked at again'}`)
  const left = Object.keys({ ...CASES, ...FRAMES }).filter((n) => !shut[n] || shut[n].drag > 0)
  assert.deepEqual(left, [], `cases that still make a drag area: ${left.map((n) => `${n} ${JSON.stringify(shut[n])}`).join(', ')}`)
} catch (err) {
  failed = true
  console.error('no-window-drag: FAIL', err?.message ?? err)
}

const t = await launch({})
let log = ''
t.app.process().stderr.on('data', (d) => (log += d))
try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  const evalPage = (js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)

  step('the fixture page sets drag regions the way a desktop-app build of a site does')
  const id = await t.dispatch('tab.new', { url: base + '/one' })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'One' && !s.windows[0].tabs[id]?.loading, 'page one')
  await sleep(300)
  const one = await evalPage(REGIONS)
  console.log('no-window-drag: page one', JSON.stringify(one))
  for (const [k, v] of Object.entries(one)) assert.equal(v, 'no-drag', `page one: ${k} is ${v}, a window drag area`)

  step('a button inside the strip takes a click')
  const r = await evalPage(`(() => { const b = document.getElementById('toggle').getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) } })()`)
  const sent = await t.app.evaluate((_e, { x, y }) =>
    globalThis.__swyr.sendInput('page', [
      { type: 'mouseMove', x, y },
      { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
      { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
    ]), r)
  assert.ok(sent, 'the page was ready for input')
  await sleep(200)
  assert.equal(await evalPage('window.__clicks'), 1, 'the button saw the click')

  step('a new document in the same tab is covered too')
  await t.dispatch('tab.navigate', { url: base + '/two' })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Two' && !s.windows[0].tabs[id]?.loading, 'page two')
  await sleep(300)
  const two = await evalPage(REGIONS)
  console.log('no-window-drag: page two', JSON.stringify(two))
  for (const [k, v] of Object.entries(two)) assert.equal(v, 'no-drag', `page two: ${k} is ${v}, a window drag area`)

  step('each document tells the window its own areas, so none stays over the next page')
  const last = async (what, title, go) => {
    log = ''
    await go()
    await t.waitFor((s) => title === null || (s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading), what)
    await sleep(800)
    const list = regions(log).filter((r) => r.id !== shellId && r.id !== overlayId)
    assert.ok(list.length, `${what}: the page sent a list`)
    return list.at(-1)
  }
  const [shellId, overlayId] = await t.app.evaluate(({ webContents }) => ['swyr://shell/', 'swyr://overlay/'].map((u) => webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))?.id ?? -1))
  const nav = (path) => () => t.dispatch('tab.navigate', { itemId: id, url: path.startsWith('/') ? base + path : path })
  const hist = (d) => () => evalPage(`history.go(${d})`)
  // an animation still makes an area (see NoWindowDrag.ts), which makes it the page to leave
  assert.equal((await last('the animated page', 'Animated', nav('/animated'))).drag, 1, 'the page before has an area')
  assert.equal((await last('the next page', 'Plain', nav('/plain'))).drag, 0, 'the next page clears it')
  assert.equal((await last('back', 'Animated', hist(-1))).drag, 1)
  assert.equal((await last('forward', 'Plain', hist(1))).drag, 0, 'a page reached through history clears it')
  await last('back again', 'Animated', hist(-1))
  assert.equal((await last('a blank page', null, nav('about:blank'))).drag, 0, 'about:blank clears it')

  step('a change of address inside a document leaves the sheet in place')
  await last('a page', 'Plain', nav('/plain'))
  await evalPage(`history.pushState(1, '', '/plain?x'); location.hash = 'y'; document.body.insertAdjacentHTML('beforeend', '<p style="-webkit-app-region: drag !important; height: 40px">z</p>')`)
  await sleep(600)
  assert.equal(regions(log).filter((r) => r.id !== shellId && r.id !== overlayId).at(-1)?.drag, 0)

  step('a popup that never leaves about:blank is covered')
  log = ''
  const before = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.id))
  await evalPage(`document.body.innerHTML = '<button style="position: fixed; inset: 0; width: 100%; height: 100%">open</button>'; document.querySelector('button').onclick = () => { const w = window.open(''); w.document.write('<title>pop</title><div style="-webkit-app-region: drag !important; height: 40px">x</div>'); w.document.close() }; 0`)
  await sleep(200)
  await t.app.evaluate(() => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 200, y: 200, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 200, y: 200, button: 'left', clickCount: 1 }]))
  await sleep(1500)
  const pop = await t.app.evaluate(({ webContents }, ids) => webContents.getAllWebContents().filter((w) => !ids.includes(w.id)).map((w) => w.id), before)
  assert.ok(pop.length, 'the popup is there')
  const popup = regions(log).filter((r) => pop.includes(r.id))
  console.log('no-window-drag: popup', JSON.stringify(popup))
  assert.equal(popup.at(-1)?.drag, 0, 'no drag area from the popup')

  step("swyr's own sidebar header still drags the window")
  const shell = await t.app.evaluate(({ webContents }) => {
    const wc = webContents.getAllWebContents().find((w) => /^swyr:\/\/shell\//.test(w.getURL()))
    return wc?.executeJavaScript(`(() => { const el = document.querySelector('.drag'); if (!el) return null; const cs = getComputedStyle(el); return cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region') })()`)
  })
  assert.equal(shell, 'drag', 'the shell keeps its drag strip')
  console.log('no-window-drag: all passed')
} catch (err) {
  failed = true
  console.error('no-window-drag: FAIL', err?.message ?? err)
} finally {
  await t.close()
  server.close()
}
process.exit(failed ? 1 : 0)
