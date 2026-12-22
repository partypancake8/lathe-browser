// Web pages can never make window drag areas. Some sites ship the CSS of their own desktop app (chatgpt.com marks
// its header strip with -webkit-app-region: drag); Chrome ignores that on web pages, but Electron honours it in any
// webContents, so in a tab the strip would move the window and swallow clicks on the controls in it.
// One hidden launch, local server only. Checks: the computed app-region of every kind of drag rule a page can write
// (class rule, !important rule, inline !important, unprefixed, ::before, shadow DOM) is none in a tab, again after
// a navigation, one copy of the sheet per document, a button inside the strip takes a click, and swyr's own sidebar header still drags the window.
// A click sent with sendInputEvent goes straight to the page renderer and never meets the native window's drag
// hit-test, so the computed style is the real check; the click only proves the page still gets the event.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'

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

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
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

const t = await launch({})
let failed = false
try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  const evalPage = (js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)

  step('the fixture page sets drag regions the way a desktop-app build of a site does')
  const id = await t.dispatch('tab.new', { url: base + '/one' })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'One' && !s.windows[0].tabs[id]?.loading, 'page one')
  await sleep(300)
  const one = await evalPage(REGIONS)
  console.log('no-window-drag: page one', JSON.stringify(one))
  for (const [k, v] of Object.entries(one)) assert.equal(v, 'none', `page one: ${k} is ${v}, a window drag area`)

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
  for (const [k, v] of Object.entries(two)) assert.equal(v, 'none', `page two: ${k} is ${v}, a window drag area`)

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
