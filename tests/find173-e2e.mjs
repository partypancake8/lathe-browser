// Find and Replace edits a field the way typing does, and the find count belongs to the page shown (BUGS rows 2856 to
// 2861). Headless against a local server; the page that keeps its own state of a field is imitated by a fixture here.
// R1: Replace All in a field whose page keeps track of the value set by its own scripts: the page's state and the form it sends have the new text.
// R2: fields the engine reports as not rendered (display none, visibility hidden, opacity 0, content-visibility hidden), and disabled, read-only, inert and password fields, are left alone and not counted; one further down or in a box that scrolls is replaced.
// R3: a match that is not changed is not counted: past the field's limit, already the new text, or put back by the page.
// R4: an editable element gets the events of typing, a match in a nested one counts once, hidden text stays.
// R5: Undo brings back the old text of a field, a text area and an editable element.
// R6: change is sent when the page does not have the keyboard, and the focus stays where it was.
// R7: Replace does nothing in Settings, and works in a note.
// R8: a field or an editable element the page changes at the focus or at an edit is looked at again before each edit: no password field, hidden text or closed field is written.
// R9: what a page writes into a field as it gets the focus is what is replaced in.
// R10: a limit (row 2860): a field that is rendered but cannot be seen for another reason is replaced.
// R11: a replace that would take too long stops, says after how many, and changes nothing after the answer; so does one with too many matches.
// R12: text a page turns into something else is not counted.
// R13: controls and images named like the properties the script reads change nothing.
// R14: new text that has the words in it: one replace that stops early changed the first matches, each once, and the bar gives no advice.
// R15: the replace itself does not scroll the page or a box in it (here no match is left; with one left the bar's new search can move to it).
// R16: an email field is typed over as a whole and its matches count by the value the engine keeps; a url field is edited where the match is.
// R17: a replace sent with no find bar leaves no highlights.
// R18: an editable element whose page writes to it at every edit: with the same text again, or less white space, all matches are changed, each once; with more than white space changed Replace stops there and that edit is not counted.
// R19: text laid out with line breaks, and new text that differs from the words only in white space: all matches are changed and counted.
// R20: an edit the page answers with another text is not counted, and Replace stops in that element.
// R21: an email field whose value is the same after the edit is not counted.
// R22: words and new text that are white space or differ only in it: each match is changed once and counted; one the page puts back exactly as it was is not counted.
// F1: a link, a reload and Back to a page whose picture is still loading: no count until the page can be searched, then its count and highlights.
// F2: content replaced by a move within the page, at once and later, also after Back: no count and no highlights, then Enter gives the count of what is there. A move that changes no content keeps the place.
// F3: the same in a private window, and nothing on disk has the words.
// F4: in a split the bar closes when the other pane gets the focus, and the highlights go.
// F5: another overlay in place of the find bar ends the highlights too.
// F6: content added at the end after a move within the page: no count, and the page is not scrolled at any time, read inside each frame; then Enter goes to a match.
// F9: two moves in a row leave no old count; a count asked for with Enter after a move stays.
// F10: content that came before a move is not the move's: the count and the highlights stay.
// F11: content replaced in an open shadow tree by a move within the page leaves no old count.
// F12: a limit (row 2859): new content written before the move, in the same run of script, keeps the old count.
// F13: a limit (row 2859): content past the first 2,000,000 characters of a page, which a look does not read, keeps the old count.
// F8: a pane taken out of a split and kept as a tab has no highlights, in a split of three and of two (row 2746).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'

const failed = []
async function part(name, fn) {
  console.log('--', name)
  try {
    await fn()
    console.log('   ok')
  } catch (e) {
    failed.push(name)
    console.log('   FAILED', String(e?.message ?? e).slice(0, 700))
  }
}

const LOOK = 'background:#fff;color:#000;font:30px sans-serif'
const words = (n, word = 'zz') => `<p>${word}</p>`.repeat(n)
const page = (title, body) => `<!doctype html><title>${title}</title><body style="${LOOK}">${body}`
/** what the page hears of an edit */
const LISTEN = `<script>window.heard = []; for (const n of ['input', 'change']) document.addEventListener(n, (e) => heard.push([n, e.target.id, e.isTrusted, e.inputType || '']), true)</script>`
const pages = {
  // remembers the value scripts set through the element's own property, and takes an input event only when the real value differs
  '/tracked': page('Tracked', `<form action="/send"><input id="f" name="f" value="zz one zz"><textarea id="t" name="t">zz two</textarea><input type="hidden" id="state" name="state"></form><p id="shows"></p>
    <script>
      const state = {}
      for (const el of document.querySelectorAll('#f, #t')) {
        const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')
        let last = state[el.id] = real.get.call(el)
        Object.defineProperty(el, 'value', { configurable: true, get() { return real.get.call(this) }, set(v) { last = String(v); real.set.call(this, v) } })
        el.addEventListener('input', () => {
          const now = real.get.call(el)
          if (now === last) return
          state[el.id] = last = now
          show()
        })
      }
      const show = () => { document.getElementById('shows').textContent = document.getElementById('state').value = JSON.stringify(state) }
      show()
    </script>`),
  '/skip': page('Skip', `<style>#none{display:none} #vis{visibility:hidden} #clear{opacity:0} #skipped{content-visibility:hidden} #scroll{height:80px;overflow:auto} #bar{position:fixed;right:0;bottom:0}
      #later{content-visibility:auto;contain-intrinsic-size:auto 100px}</style>
    ${['none', 'vis', 'clear'].map((id) => `<input id="${id}" value="zz">`).join('')}<div id="skipped"><input id="inskipped" value="zz"></div><div style="opacity:0"><input id="inclear" value="zz"></div>
    <input id="dis" disabled value="zz"><fieldset disabled><input id="set" value="zz"></fieldset><input id="ro" readonly value="zz"><input id="pw" type="password" value="zz"><div inert><input id="inert" value="zz"></div>
    <input id="ok1" value="zz"><div id="scroll"><p style="height:400px"></p><input id="ok2" value="zz"></div><input id="bar" value="zz"><p style="height:3000px"></p><input id="ok4" type="email" value="zz@a.b">
    <div id="later"><input id="ok5" value="zz"></div><script>document.getElementById('scroll').scrollTop = 999</script>`),
  // rendered, and not to be seen
  '/unseen': page('Unseen', `<style>input{display:block} #tiny{width:1px;height:1px;padding:0;border:0} #left{position:absolute;left:-9999px} #clip{clip-path:inset(50%)} #under{position:absolute;left:0;top:300px} #over{position:absolute;left:0;top:280px;width:600px;height:100px;background:#fff}</style>
    ${['tiny', 'left', 'clip', 'under'].map((id) => `<input id="${id}" value="zz">`).join('')}<div style="height:0;contain:paint"><input id="inzero" value="zz"></div><div style="height:0;overflow:hidden"><input id="inshut" value="zz"></div><div id="over"></div>`),
  '/refuse': page('Refuse', `<input id="max" maxlength="5" value="zz zz"><input id="same" value="LONGER"><input id="back" value="zz"><script>document.getElementById('back').addEventListener('input', (e) => { e.target.value = 'zz' })</script>`),
  '/edit': page('Edit', `${LISTEN}<div id="e" contenteditable="true">zz <b>bold zz</b> <i contenteditable="true">zz</i><span style="display:none">zz</span></div>`),
  '/undo': page('Undo', `<input id="a" value="zz one zz"><textarea id="b">zz\nzz two</textarea><div id="c" contenteditable>zz three</div>`),
  '/change': page('Change', `${LISTEN}<input id="first" value="here"><input id="f" value="zz"><script>document.getElementById('first').focus()</script>`),
  // (ids say what the page does with the field)
  '/moves': page('Moves', `${['pass', 'hide', 'lock', 'dead', 'gone', 'later'].map((id) => `<input id="${id}" value="zz zz">`).join('')}<div id="e" contenteditable>zz one <b id="b">zz two</b> zz three</div>
    <div id="k" contenteditable>zz four</div><input id="ok" value="zz zz">
    <script>
      const at = (id) => document.getElementById(id)
      const kept = { gone: at('gone') }
      at('pass').addEventListener('focus', (e) => { e.target.type = 'password' })
      at('hide').addEventListener('focus', (e) => { e.target.style.visibility = 'hidden' })
      at('lock').addEventListener('focus', (e) => { e.target.readOnly = true })
      at('dead').addEventListener('focus', (e) => { e.target.disabled = true })
      at('gone').addEventListener('focus', (e) => { e.target.remove() })
      at('later').addEventListener('input', (e) => { e.target.type = 'password' }, { once: true })
      at('e').addEventListener('input', () => { at('b').style.display = 'none' })
      at('k').addEventListener('focus', () => { at('k').contentEditable = 'false' })
    </script>`),
  '/anew': page('Anew', `<input id="clear" value="zz old"><input id="form" value="zz1zz2"><input id="ok" value="a zz"><script>
      document.getElementById('clear').addEventListener('focus', (e) => { e.target.value = '' })
      document.getElementById('form').addEventListener('focus', (e) => { e.target.value = 'no. 1 zz 2' })
    </script>`),
  '/slowedit': page('Slow edit', `<div id="e" contenteditable>${'<p>zz</p>'.repeat(100)}</div><script>document.getElementById('e').addEventListener('input', () => { const t = Date.now(); while (Date.now() - t < 100); })</script>`),
  '/many': page('Many', `<textarea id="t" rows="4">${'zz '.repeat(2500)}</textarea>`),
  '/words': page('Words', `<textarea id="t" rows="4">${'zz '.repeat(2500)}</textarea>`),
  // (ids say what the page does at every edit: makes the nodes anew, takes the spaces at the end out, puts the old text back, writes another text)
  '/again': page('Again', `<div id="e" contenteditable>zz zz <b>zz</b> zz zz</div><div id="r" contenteditable>zz zz <b>zz</b> zz</div><script>document.getElementById('r').addEventListener('input', (e) => { e.target.innerHTML = String(e.target.innerHTML) })</script>`),
  '/rewrites': page('Rewrites', `<div id="anew" contenteditable>zz zz <b>zz</b> zz</div><div id="trims" contenteditable>zz zz   </div><div id="back" contenteditable>zz zz</div><div id="other" contenteditable>zz zz</div>
    <div id="plain" contenteditable>
      <p>
        zz one
        zz   two zz
      </p>
      <p>zz</p>
    </div>
    <script>
      const on = (id, write) => document.getElementById(id).addEventListener('input', (e) => write(e.target))
      on('anew', (e) => { e.innerHTML = String(e.innerHTML) })
      on('trims', (e) => { e.textContent = e.textContent.trimEnd() })
      on('back', (e) => { e.textContent = 'zz zz' })
      on('other', (e) => { e.textContent = 'so zz' })
    </script>`),
  '/place': page('Place', `<p style="height:2000px">top</p><div id="box" style="height:120px;overflow:auto"><p style="height:900px">box</p><input id="inbox" value="zz"></div><p style="height:2000px">more</p><textarea id="t" style="height:60px">${'line\n'.repeat(40)}zz</textarea><div id="e" contenteditable>zz</div>`),
  '/laid': page('Laid out', `<div contenteditable>
      <p id="p">
        ,a,b,c
      </p>
      <p id="lines">
        d,
        e,
        f
      </p>
    </div><div id="q" contenteditable>one two</div>`),
  '/stops': page('Stops', `<div id="e" contenteditable>colours</div><div id="two" contenteditable>colours, colours</div><script>
      document.getElementById('e').addEventListener('input', (e) => { e.target.textContent = 'colours.' })
      document.getElementById('two').addEventListener('input', (e) => { e.target.textContent += '.' })
    </script>`),
  '/same': page('Same', `<input id="mail" type="email" value="a@b.com">`),
  '/blanks': page('Blanks', `<div id="e" style="white-space:pre-wrap" contenteditable>x y z</div>`),
  '/putback': page('Put back', `<div id="e" contenteditable>one two</div><script>document.getElementById('e').addEventListener('input', (e) => { e.target.textContent = 'one two' })</script>`),
  '/kinds': page('Kinds', `<input id="mail" type="email" multiple value="zz@a.b,b@zz.c"><input id="spaced" type="email"><input id="link" type="url" value="zz a zz"><input id="many" type="email" multiple value="zz,zz,zz">`),
  '/digits': page('Digits', `<input id="d" value="zz1"><script>document.getElementById('d').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\\D/g, '') })</script>`),
  '/named': page('Named', `${['querySelectorAll', 'body', 'documentElement', 'activeElement', 'createTreeWalker', 'execCommand', 'scrollingElement'].map((n) => `<img name="${n}">`).join('')}<form>
    ${['parentElement', 'isConnected', 'closest', 'contains', 'getBoundingClientRect', 'checkVisibility', 'clientWidth', 'scrollLeft', 'isContentEditable', 'focus'].map((n) => `<input name="${n}" type="hidden">`).join('')}
    <input id="f" value="zz"></form><form contenteditable id="e">zz too<input name="parentElement" type="hidden"><input name="focus" type="hidden"></form>`),
  '/feed': page('Feed', Array.from({ length: 20 }, (_, i) => `<p style="height:200px">zz ${i}</p>`).join('')),
  '/three': page('Three', `${words(3)}<a id="slow" href="/slow">go</a>`),
  '/slow': page('Slow', `${words(4)}<a id="other" href="/slow2">go</a><img src="/never.png">`),
  '/slow2': page('Slow 2', `${words(2)}<img src="/never.png">`),
  '/app': page('App', `<div id="main">${words(3)}</div><p id="part" style="margin-top:2000px">a part</p>`),
  '/long': page('Long', `<div id="main">${words(3)}</div><pre style="height:50px;overflow:hidden">${'filler text '.repeat(200_000)}</pre><div id="end">${words(2)}</div>`),
  '/shadow': page('Shadow', `<div id="host"></div><script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p>zz</p><p>zz</p><p>zz</p>'</script>`),
  '/left': page('Left', words(3)),
  '/right': page('Right', words(2))
}
const sent = []
const held = new Set()
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/never.png') return held.add(res)
  if (u.pathname === '/send') sent.push(Object.fromEntries(u.searchParams))
  res.writeHead(200, { 'content-type': 'text/html' })
  // (the start of a page first: the rest, and so its end, comes a second later)
  if (u.pathname.startsWith('/slow')) {
    res.write(' '.repeat(2048) + pages[u.pathname].slice(0, 60))
    return void setTimeout(() => res.end(pages[u.pathname].slice(60)), 1000)
  }
  res.end(pages[u.pathname] ?? page('Other', 'nothing'))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`

const userData = tmpDir('swyr-find173-')
const t = await launch({ userData })
let W
const on = (id, command, payload = {}) => t.app.evaluate((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [id, command, payload])
const winOf = (s, id) => s.windows.find((w) => w.id === id)
/** runs in the one page on this address (its path), also while it loads */
const inPage = (p, js) =>
  t.app.evaluate(({ webContents }, [u, code]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).mainFrame.executeJavaScript(code, true), [url(p), js])
const value = (p, id) => inPage(p, `document.getElementById(${JSON.stringify(id)}).value`)
const pictured = (p) =>
  t.app.evaluate(async ({ webContents }, address) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === address)
    if (!wc) return { orange: 0, black: 0 }
    const b = (await wc.capturePage(undefined, { stayHidden: true })).toBitmap()
    let [orange, black] = [0, 0]
    // (blue, green, red, alpha): the match find is at, and the page's text
    for (let i = 0; i < b.length; i += 4) {
      if (b[i] < 90 && b[i + 1] > 120 && b[i + 1] < 190 && b[i + 2] > 220) orange++
      else if (b[i] < 40 && b[i + 1] < 40 && b[i + 2] < 40 && b[i + 3] === 255) black++
    }
    return { orange, black }
  }, url(p))
/** toTop: the search did not move the page, so the first match is looked for at the top */
async function highlighted(p, some, toTop = false) {
  let seen
  if (toTop) await sleep(500)
  for (const t0 = Date.now(); Date.now() - t0 < 8000; await sleep(100)) if (toTop && (await inPage(p, 'scrollTo(0, 0)')), (seen = await pictured(p)).black > 0 && seen.orange > 0 === some) return
  assert.fail(`${some ? 'no highlight' : 'a highlight'} in ${p}: ${JSON.stringify(seen)}`)
}
async function open(p, id = W) {
  const tab = await on(id, 'tab.new', { url: p.includes(':') ? p : url(p) })
  await t.waitFor((s) => winOf(s, id).activeItemId === tab, p)
  if (!p.includes(':')) await t.waitFor((s) => s.items.find((i) => i.id === tab).title === /<title>(.*?)<\/title>/.exec(pages[p])[1], `${p} is there`)
  await t.waitIdle()
  return tab
}
async function bar(query, id = W, replace = false) {
  await on(id, 'find.open', { replace })
  // typed over the words the bar opens with, once it is there and has asked for those
  const type = `(() => { const i = document.querySelector('input[aria-label="Find"]'); if (!i || document.activeElement !== i) return false; i.select(); return document.execCommand('insertText', false, ${JSON.stringify(query)}) && i.value })()`
  let typed
  for (const t0 = Date.now(); Date.now() - t0 < 8000 && typed !== query; await sleep(50)) typed = await inBar(id, type)
  assert.equal(typed, query, 'typed in the bar')
}
const inBar = (id, js) => t.app.evaluate((_e, [i, code]) => globalThis.__swyr.overlayEvalIn(i, code), [id, js])
/** the count the find bar shows, as text */
const shows = (id = W) => inBar(id, `document.querySelector('input[aria-label="Find"]')?.parentElement.querySelector('span')?.textContent ?? null`)
async function counts(text, what, id = W, ms = 6000) {
  let seen
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if ((seen = await shows(id)) === text) return
  assert.fail(`${what}: the bar shows ${JSON.stringify(seen)}, not ${text}`)
}
/** Enter in the find bar */
const enter = (id = W) => inBar(id, `document.querySelector('input[aria-label="Find"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))`)
const all = (query, replacement, id = W) => on(id, 'find.replace', { query, replacement, all: true })
const undo = (p) => t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).undo(), url(p))

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  W = (await t.state()).windows[0].id

  await part('R1 a page that keeps track of its fields has the new text in its own state and in what it sends', async () => {
    await open('/tracked')
    await bar('zz', W, true)
    assert.equal(await all('zz', 'new'), 3)
    assert.deepEqual([await value('/tracked', 'f'), await value('/tracked', 't')], ['new one new', 'new two'], 'what the fields show')
    assert.deepEqual(JSON.parse(await inPage('/tracked', `document.getElementById('shows').textContent`)), { f: 'new one new', t: 'new two' }, 'the state of the page')
    await inPage('/tracked', `document.forms[0].submit()`)
    await t.waitFor(() => sent.length > 0, 'the form was sent')
    assert.deepEqual(JSON.parse(sent[0].state), { f: 'new one new', t: 'new two' }, 'what was sent')
  })

  await part('R2 fields the engine reports as not rendered, and fields that cannot be edited, are left alone and not counted', async () => {
    await open('/skip')
    await bar('zz', W, true)
    const n = await all('zz', 'yy')
    const got = await inPage('/skip', `Object.fromEntries([...document.querySelectorAll('input')].map((i) => [i.id, i.value]))`)
    const kept = Object.fromEntries(['none', 'vis', 'clear', 'inskipped', 'inclear', 'dis', 'set', 'ro', 'pw', 'inert'].map((id) => [id, 'zz']))
    assert.deepEqual(got, { ...kept, ok1: 'yy', ok2: 'yy', bar: 'yy', ok4: 'yy@a.b', ok5: 'yy' })
    assert.equal(n, 5, 'the number answered')
  })

  await part('R3 the number answered is of matches that changed', async () => {
    await open('/refuse')
    await bar('zz', W, true)
    assert.equal(await all('zz', 'yyy'), 0, 'over the limit of the field, and put back by the page')
    assert.deepEqual([await value('/refuse', 'max'), await value('/refuse', 'back')], ['zz zz', 'zz'])
    assert.equal(await all('longer', 'LONGER'), 0, 'already the new text')
  })

  await part('R4 an editable element gets the events of typing, and each match counts once', async () => {
    await open('/edit')
    await bar('zz', W, true)
    assert.equal(await all('zz', 'zz!'), 3)
    assert.equal(await inPage('/edit', `document.getElementById('e').textContent`), 'zz! bold zz! zz!zz')
    const heard = await inPage('/edit', 'heard')
    assert.deepEqual(heard, Array(3).fill(['input', 'e', true, 'insertText']))
    assert.equal(await all('!', ''), 3, 'nothing in place of a match')
    // (a space at the end of a piece of text turns into a fixed one, as in typing)
    assert.equal((await inPage('/edit', `document.getElementById('e').textContent`)).replace(/\u00a0/g, ' '), 'zz bold zz zzzz')
  })

  await part('R5 Undo brings the old text back', async () => {
    await open('/undo')
    await bar('zz', W, true)
    const now = () => inPage('/undo', `[a.value, b.value, c.textContent]`)
    assert.equal(await all('zz', 'yy'), 5)
    assert.deepEqual(await now(), ['yy one yy', 'yy\nyy two', 'yy three'])
    // (one match at a time, the last edit first)
    for (const left of [['yy one yy', 'yy\nyy two', 'zz three'], ['yy one yy', 'yy\nzz two', 'zz three'], ['yy one yy', 'zz\nzz two', 'zz three'], ['yy one zz', 'zz\nzz two', 'zz three'], ['zz one zz', 'zz\nzz two', 'zz three']]) {
      await undo('/undo')
      for (let i = 0; i < 40 && JSON.stringify(await now()) !== JSON.stringify(left); i++) await sleep(50)
      assert.deepEqual(await now(), left)
    }
  })

  await part('R6 change is sent with the keyboard in the find bar, and the focus stays where it was', async () => {
    await open('/change')
    await t.app.evaluate(async ({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      wc.debugger.attach()
      await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
    }, url('/change'))
    await bar('zz', W, true)
    assert.equal(await inPage('/change', 'document.hasFocus()'), false, 'the page has the keyboard')
    assert.equal(await all('zz', 'yy'), 1)
    const heard = await inPage('/change', 'heard')
    assert.deepEqual(heard.map((h) => h.slice(0, 2)), [['input', 'f'], ['change', 'f']])
    assert.equal(await inPage('/change', 'document.activeElement.id'), 'first')
  })

  await part('R7 Replace does nothing in Settings, and works in a note', async () => {
    const S = await open('swyr://settings')
    const settings = (js) => t.app.evaluate(({ webContents }, code) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://settings')).executeJavaScript(code), js)
    for (let i = 0; i < 100 && !(await settings(`Boolean(document.querySelector('input'))`)); i++) await sleep(50)
    const field = `[...document.querySelectorAll('input')].find((i) => /^(text|search)$/.test(i.type))`
    await settings(`(() => { const f = ${field}; f.focus(); document.execCommand('insertText', false, 'qqzz') })()`)
    assert.equal(await settings(`${field}.value`), 'qqzz')
    await bar('qqzz', W, true)
    assert.equal(await all('qqzz', 'yy'), 0, 'in Settings')
    assert.equal(await settings(`${field}.value`), 'qqzz')
    await on(W, 'tab.close', { id: S })
    const note = await on(W, 'note.new')
    await t.waitFor((s) => winOf(s, W).activeItemId === note, 'the note')
    const inNote = (js) => t.app.evaluate(({ webContents }, code) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://note'))?.executeJavaScript(code), js)
    const text = `document.querySelector('[contenteditable=true]')?.textContent`
    for (let i = 0; i < 100 && (await inNote(text)) === undefined; i++) await sleep(50)
    await inNote(`(() => { document.querySelector('[contenteditable=true]').focus(); document.execCommand('insertText', false, 'zz of a note') })()`)
    await bar('zz', W, true)
    assert.equal(await all('zz', 'yy'), 1, 'in a note')
    assert.equal(await inNote(text), 'yy of a note')
    const doc = async () => JSON.stringify(await on(W, 'note.get', { id: note }))
    for (let i = 0; i < 100 && !(await doc()).includes('yy of a note'); i++) await sleep(50)
    assert.ok((await doc()).includes('yy of a note'), 'the note that is kept')
  })

  await part('R8 what a page changes at the focus or at an edit is looked at again before each edit', async () => {
    await open('/moves')
    await bar('zz', W, true)
    const n = await all('zz', 'yy')
    const got = await inPage('/moves', `({ ...Object.fromEntries([...document.querySelectorAll('input')].map((i) => [i.id, i.value])), gone: kept.gone.value, e: at('e').textContent, k: at('k').textContent })`)
    // later: its first match was typed over, then it became a password field; e: the text hidden by the first edit stays
    assert.deepEqual(got, { pass: 'zz zz', hide: 'zz zz', lock: 'zz zz', dead: 'zz zz', gone: 'zz zz', later: 'yy zz', e: 'yy one zz two yy three', k: 'zz four', ok: 'yy yy' })
    assert.equal(n, 4, 'two of e, two of ok')
  })

  await part('R9 what a page writes into a field as it gets the focus is what is replaced in', async () => {
    await open('/anew')
    await bar('zz', W, true)
    assert.equal(await all('zz', 'yy'), 2)
    assert.deepEqual([await value('/anew', 'clear'), await value('/anew', 'form'), await value('/anew', 'ok')], ['', 'no. 1 yy 2', 'a yy'])
  })

  await part('R10 (a limit, row 2860) a field that is rendered but cannot be seen for another reason is replaced', async () => {
    await open('/unseen')
    await bar('zz', W, true)
    const n = await all('zz', 'yy')
    const got = await inPage('/unseen', `[...document.querySelectorAll('input')].filter((i) => i.value === 'yy').map((i) => i.id)`)
    assert.deepEqual([n, ...got], [6, 'tiny', 'left', 'clip', 'under', 'inzero', 'inshut'])
  })

  await part('R11 a replace that would take too long, or has too many matches, stops and says so', async () => {
    const said = () => inBar(W, `document.querySelector('[role=status]')?.textContent ?? null`)
    const done = () => inPage('/slowedit', `document.getElementById('e').textContent.split('yy').length - 1`)
    await open('/slowedit')
    await bar('zz', W, true)
    const t0 = Date.now()
    const n = await all('zz', 'yy')
    const took = Date.now() - t0
    const then = await done()
    await sleep(1500)
    assert.equal(await done(), then, 'edits after the answer')
    assert.ok(n > 0 && n < 100 && n === then, `answered ${n}, changed ${then}`)
    assert.ok(took < 6000, `${took} ms`)
    assert.equal(await said(), `Replaced ${n}, stopped early`)
    await open('/many')
    await bar('zz', W, true)
    const first = await all('zz', 'yy')
    const left = async () => (await value('/many', 't')).split('zz').length - 1
    assert.equal(await left(), 2500 - first)
    assert.ok(first > 0 && first <= 2000, `${first} at once`)
    assert.equal(await said(), `Replaced ${first}, stopped early`)
    for (let i = 0; i < 20 && (await left()) > 0; i++) await all('zz', 'yy')
    assert.equal(await left(), 0, 'the rest, when asked again')
    assert.equal(await said(), null, 'nothing said of one that did all')
  })

  await part('R12 text the page turns into something else is not counted', async () => {
    await open('/digits')
    await bar('zz', W, true)
    assert.equal(await all('zz', 'yy'), 0)
    assert.equal(await value('/digits', 'd'), '1')
  })

  await part('R13 controls and images named like the properties the script reads change nothing', async () => {
    await open('/named')
    await bar('zz', W, true)
    await sleep(500)
    assert.equal(await all('zz', 'yy'), 2)
    assert.deepEqual(await inPage('/named', `[document.getElementById('f').value, document.getElementById('e').textContent]`), ['yy', 'yy too'])
  })

  await part('R14 new text that has the words in it: the first matches are changed, each once, and the bar gives no advice', async () => {
    await open('/words')
    await bar('zz', W, true)
    const n = await all('zz', 'zzs')
    assert.ok(n > 0 && n <= 2000, `${n} at once`)
    assert.equal(await value('/words', 't'), 'zzs '.repeat(n) + 'zz '.repeat(2500 - n), 'the text after one replace')
    assert.equal(await inBar(W, `document.querySelector('[role=status]')?.textContent ?? null`), `Replaced ${n}, stopped early`)
    assert.deepEqual(await inBar(W, `(() => { const s = document.querySelector('[role=status]'); return [s.title, s.getAttribute('aria-label') ?? ''] })()`), ['', ''], 'the bar says more')
    await open('/again')
    await bar('zz', W, true)
    const read = async (id) => (await inPage('/again', `document.getElementById('${id}').textContent`)).replace(/\u00a0/g, ' ')
    assert.equal(await all('zz', 'a zz b'), 9, 'the number answered')
    assert.deepEqual([await read('e'), await read('r')], [Array(5).fill('a zz b').join(' '), Array(4).fill('a zz b').join(' ')], 'editable text')
  })

  await part('R18 in an editable element whose page rewrites it at an edit, no match is changed twice and the number answered is of the matches that changed', async () => {
    const first = await open('/rewrites')
    const read = async () => Object.fromEntries(await inPage('/rewrites', `['anew', 'trims', 'back', 'other', 'plain'].map((id) => [id, document.getElementById(id).textContent.replace(/\\s+/g, ' ').trim()])`))
    const kept = { back: 'zz zz', other: 'so zz' }
    await bar('zz', W, true)
    // four of the first, two of the second, four of the last
    assert.deepEqual([await all('zz', 'yzz'), await read()], [10, { ...kept, anew: 'yzz yzz yzz yzz', trims: 'yzz yzz', plain: 'yzz one yzz two yzz yzz' }])
    await on(W, 'tab.close', { id: first })
    await open('/rewrites')
    assert.deepEqual([await all('zz', 'a zz b'), await read()], [10, { ...kept, anew: Array(4).fill('a zz b').join(' '), trims: 'a zz b a zz b', plain: 'a zz b one a zz b two a zz b a zz b' }], 'with spaces')
  })

  await part('R19 in text laid out with line breaks, new text that differs only in white space changes and counts all matches', async () => {
    await open('/laid')
    await bar(',', W, true)
    const read = (id) => inPage('/laid', `document.getElementById('${id}').textContent`)
    const shown = async (id) => (await read(id)).replace(/\s+/g, ' ').trim()
    assert.deepEqual([await all(',', ', '), await shown('p'), await shown('lines')], [5, ', a, b, c', 'd, e, f'])
    assert.deepEqual([await all('one two', 'one\u00a0two'), await read('q')], [1, 'one\u00a0two'], 'a fixed space')
  })

  await part('R20 an edit the page answers with another text is not counted, and Replace stops in that element', async () => {
    await open('/stops')
    await bar('colours', W, true)
    assert.equal(await all('colours', 'colour'), 0)
    assert.deepEqual(await inPage('/stops', `['e', 'two'].map((id) => document.getElementById(id).textContent)`), ['colours.', 'colour, colours.'])
  })

  await part('R21 an email field whose value is the same after the edit is not counted', async () => {
    await open('/same')
    await bar('a@b.com', W, true)
    assert.equal(await all('a@b.com', ' a@b.com'), 0)
    assert.equal(await value('/same', 'mail'), 'a@b.com')
    assert.equal(await all('a@b.com', ' c@b.com'), 1)
    assert.equal(await value('/same', 'mail'), 'c@b.com')
  })

  await part('R22 with white space for the words or the new text each match is changed once, and one the page puts back exactly as it was is not counted', async () => {
    await open('/blanks')
    await bar('x', W, true)
    const got = []
    for (const [words, text] of [[' ', ', '], [', ', ' '], [' ', '  '], ['  ', ' '], [' ', '']]) got.push([await all(words, text), (await inPage('/blanks', `document.getElementById('e').textContent`)).replace(/\u00a0/g, ' ')])
    assert.deepEqual(got, [[2, 'x, y, z'], [2, 'x y z'], [2, 'x  y  z'], [2, 'x y z'], [2, 'xyz']])
    await open('/putback')
    assert.equal(await all('one two', 'one\u00a0two'), 0, 'put back')
  })

  await part('R15 the replace itself does not scroll the page or a box in it', async () => {
    await open('/place')
    await bar('zz', W, true)
    await sleep(500)
    await inPage('/place', `scrollTo(0, 700); box.scrollTop = 0; t.scrollTop = 0; window.places = new Set(); addEventListener('scroll', () => places.add('scrolled'), true)`)
    await sleep(300)
    const at = () => inPage('/place', `[scrollY, box.scrollTop, t.scrollTop]`)
    await inPage('/place', `places.clear()`)
    assert.deepEqual(await at(), [700, 0, 0])
    assert.equal(await all('zz', 'yy'), 3)
    await sleep(500)
    assert.deepEqual([await at(), await inPage('/place', '[...places]')], [[700, 0, 0], []])
  })

  await part('R16 matches in email and url fields count by the value the engine keeps', async () => {
    await open('/kinds')
    // (typed with a space before it, which the field shows and its value does not have)
    await inPage('/kinds', `spaced.focus(); document.execCommand('insertText', false, ' zz one zz'); spaced.value`).then((v) => assert.equal(v, 'zz one zz'))
    await bar('zz', W, true)
    assert.equal(await all('zz', '  y'), 9)
    assert.deepEqual([await value('/kinds', 'mail'), await value('/kinds', 'spaced'), await value('/kinds', 'link'), await value('/kinds', 'many')], ['y@a.b,b@  y.c', 'y one   y', '  y a   y', 'y,y,y'])
  })

  await part('R17 a replace sent with no find bar leaves no highlights', async () => {
    await open('/undo')
    assert.equal(await on(W, 'find.replace', { query: 'zz', replacement: 'yy zz', all: false }), 1)
    await sleep(1000)
    await highlighted('/undo', false)
    await sleep(500)
    await highlighted('/undo', false)
  })

  await part('F1 a page whose picture still loads has its own count and highlights', async () => {
    const tab = await open('/three')
    await bar('zz')
    await counts('1/3', 'the first page')
    await highlighted('/three', true)
    const at = (p) => t.waitFor((s) => s.items.find((i) => i.id === tab).url === url(p), `at ${p}`)
    await inPage('/three', `document.getElementById('slow').click()`)
    await counts('', 'a page not searched yet')
    await at('/slow')
    await counts('1/4', 'after a link')
    await highlighted('/slow', true)
    await inPage('/slow', 'location.reload()')
    await counts('', 'while it reloads')
    await counts('1/4', 'after a reload')
    await inPage('/slow', `document.getElementById('other').click()`)
    await at('/slow2')
    await counts('1/2', 'after the next link')
    await inPage('/slow2', 'history.back()')
    await at('/slow')
    await counts('1/4', 'after Back')
    await highlighted('/slow', true)
    await on(W, 'find.close')
  })

  const appPart = async (id, word) => {
    const main = (n) => `document.getElementById('main').innerHTML = ${JSON.stringify(words(n, word))}`
    const tab = await open('/app', id)
    const at = (p) => t.waitFor((s) => winOf(s, id).activeItemId === tab && s.items.find((i) => i.id === tab).url === url(p), `at ${p}`)
    const gone = async (p, what) => {
      await counts('', what, id)
      await highlighted(p, false)
      assert.equal(await inBar(id, `document.querySelector('input[aria-label="Find"]').value`), word, 'the words stay in the bar')
    }
    await inPage('/app', main(3))
    await bar(word, id)
    await counts('1/3', 'the first content', id)
    await sleep(500)
    await on(id, 'find.next')
    await counts('2/3', 'the next match', id)
    // a move to a part of the page, and an entry written over: the same words, so the place stays
    await inPage('/app', `location.hash = 'part'`)
    await at('/app#part')
    await inPage('/app#part', `history.replaceState({}, '', '/app?x')`)
    await at('/app?x')
    await sleep(1500)
    assert.equal(await shows(id), '2/3', 'the place after a move that changed nothing')
    assert.ok((await inPage('/app?x', 'scrollY')) > 500, 'the page stays at the part')
    await inPage('/app?x', `history.pushState({}, '', '/app2'); addEventListener('popstate', () => { ${main(5)} }); ${main(2)}`)
    await at('/app2')
    await gone('/app2', 'content replaced at once')
    await enter(id)
    await counts('1/2', 'content replaced at once, then Enter', id)
    await highlighted('/app2', true, true)
    await inPage('/app2', `history.pushState({}, '', '/app3'); document.getElementById('main').textContent = 'wait'; setTimeout(() => { ${main(6)} }, 700)`)
    await at('/app3')
    await gone('/app3', 'content that comes later')
    await sleep(1500)
    await gone('/app3', 'once it is there')
    await enter(id)
    await counts('1/6', 'content that comes later, then Enter', id)
    await highlighted('/app3', true, true)
    await inPage('/app3', 'history.back()')
    await at('/app2')
    await gone('/app2', 'after Back')
    await enter(id)
    await counts('1/5', 'after Back, then Enter', id)
    await highlighted('/app2', true, true)
    await on(id, 'find.close')
  }
  await part('F2 content replaced by a move within the page has no count or highlights until Enter, and a move that changes nothing keeps the place', () => appPart(W, 'zz'))

  await part('F3 so it is in a private window, and nothing on disk has the words', async () => {
    const before = (await t.state()).windows.map((w) => w.id)
    await on(W, 'window.newIncognito')
    const s = await t.waitFor((x) => x.windows.length === before.length + 1 && x, 'the private window')
    const P = (s.windows ?? (await t.state()).windows).find((w) => !before.includes(w.id)).id
    await appPart(P, 'quizzacious')
    await sleep(1500)
    const has = []
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name)
        if (e.isDirectory()) walk(f)
        else if (e.isFile()) {
          try {
            const b = fs.readFileSync(f)
            if (b.includes('quizzacious') || b.includes(Buffer.from('quizzacious', 'utf16le'))) has.push(f)
          } catch {
            // gone meanwhile
          }
        }
      }
    }
    walk(userData)
    assert.deepEqual(has, [])
    await on(P, 'window.close')
    await t.waitFor((x) => x.windows.length === before.length, 'the private window is gone')
  })

  await part('F4 in a split the bar closes when the other pane gets the focus, and the highlights go', async () => {
    await open('/left')
    const split = await on(W, 'split.add', { url: url('/right') })
    const s = await t.waitFor((x) => winOf(x, W).activeItemId === split && x.items.filter((i) => i.parentId === split && ['Left', 'Right'].includes(i.title)).length === 2 && x, 'the split')
    const [left, right] = ['Left', 'Right'].map((title) => (s.items ?? []).find((i) => i.parentId === split && i.title === title).id)
    await t.waitIdle()
    const focused = async () => {
      const x = await t.state()
      return x.items.find((i) => i.id === split).panes.itemIds[winOf(x, W).focusedPane]
    }
    const other = { [left]: ['/left', 3, right], [right]: ['/right', 2, left] }
    for (const how of ['the page gets the focus', 'the split command']) {
      const [p, n, next] = other[await focused()]
      await bar('zz')
      await counts(`1/${n}`, `the pane ${p}`)
      await highlighted(p, true)
      if (how === 'the split command') await on(W, 'split.focus', { itemId: next })
      else await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u).emit('focus'), url(other[next][0]))
      await t.waitFor((x) => !winOf(x, W).overlay, `the bar closed (${how})`)
      assert.equal(await focused(), next, how)
      await highlighted(p, false)
    }
  })

  await part('F5 another overlay in place of the find bar ends the highlights', async () => {
    await open('/left')
    await bar('zz')
    await counts('1/3', 'the page')
    await highlighted('/left', true)
    await on(W, 'commandbar.open')
    await on(W, 'commandbar.close')
    await highlighted('/left', false)
  })

  await part('F6 content added at the end after a move within the page: no count, and the page is not scrolled', async () => {
    const tab = await open('/feed')
    await bar('zz')
    await counts('1/20', 'the page')
    await sleep(500)
    for (let i = 2; i <= 4; i++) {
      await on(W, 'find.next')
      await counts(`${i}/20`, 'the next match')
    }
    // (every place the page is at from here on, read inside each frame and when its scroll listeners are called)
    await inPage('/feed', `scrollTo(0, 2500); window.places = new Set(); window.frames173 = 0; (function look() { places.add(scrollY); frames173++; requestAnimationFrame(look) })(); addEventListener('scroll', () => places.add(scrollY))`)
    await sleep(300)
    await inPage('/feed', `places.clear(); frames173 = 0; history.pushState({}, '', '/feed2'); setTimeout(() => { document.body.insertAdjacentHTML('beforeend', '<p style="height:200px">zz more</p>'.repeat(10)) }, 200)`)
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/feed2'), 'the move')
    await counts('', 'more content')
    await highlighted('/feed2', false)
    await sleep(3500)
    assert.equal(await shows(), '', 'still no count')
    assert.deepEqual(await inPage('/feed2', '[...places]'), [2500], 'where the page was meanwhile')
    assert.ok((await inPage('/feed2', 'frames173')) > 20, 'frames were read')
    await enter()
    for (const t0 = Date.now(); Date.now() - t0 < 6000 && !/^\d+\/30$/.test(await shows()); await sleep(50));
    assert.match(await shows(), /^[1-9]\d*\/30$/, 'the count after Enter')
    await highlighted('/feed2', true)
    await on(W, 'find.close')
  })

  await part('F9 after two moves in a row there is no old count, and a count asked for after a move stays', async () => {
    const tab = await open('/app')
    await bar('zz')
    await counts('1/3', 'the page')
    await sleep(500)
    await inPage('/app', `history.pushState({}, '', '/app2'); document.getElementById('main').innerHTML = '<p>zz</p><p>zz</p>'; setTimeout(() => history.pushState({}, '', '/app3'), 5)`)
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/app3'), 'the second move')
    await counts('', 'after two moves')
    await enter()
    await counts('1/2', 'Enter')
    await sleep(500)
    // (the content comes 400 ms after the move, Enter 200 ms later, and the page is looked at again after that)
    await inPage('/app3', `history.pushState({}, '', '/app4'); setTimeout(() => { document.getElementById('main').innerHTML = '<p>zz</p>'.repeat(4) }, 400)`)
    await sleep(600)
    await enter()
    await sleep(3500)
    assert.match(await shows(), /^[1-4]\/4$/, 'the count asked for')
    await on(W, 'find.close')
  })

  await part('F10 content that came before a move is not the move\'s: the count and the highlights stay', async () => {
    const tab = await open('/app')
    await bar('zz')
    await counts('1/3', 'the page')
    await sleep(1000)
    await inPage('/app', `document.getElementById('main').insertAdjacentHTML('beforeend', '<p>zz</p><p>zz</p>')`)
    await sleep(300)
    await inPage('/app', `location.hash = 'part'`)
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/app#part'), 'the part')
    await sleep(3500)
    assert.equal(await shows(), '1/3', 'after the move')
    await inPage('/app#part', 'history.back()')
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/app'), 'Back')
    await sleep(3500)
    assert.equal(await shows(), '1/3', 'after Back')
    await highlighted('/app', true, true)
    await on(W, 'find.close')
  })

  await part('F11 content replaced in an open shadow tree by a move within the page leaves no old count', async () => {
    const tab = await open('/shadow')
    await bar('zz')
    await counts('1/3', 'the page')
    await sleep(500)
    await inPage('/shadow', `history.pushState({}, '', '/shadow2'); document.getElementById('host').shadowRoot.innerHTML = '<p>zz</p><p>zz</p>'`)
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/shadow2'), 'the move')
    await counts('', 'after the move')
    await highlighted('/shadow2', false)
    await enter()
    await counts('1/2', 'Enter')
    await on(W, 'find.close')
  })

  await part('F12 (a limit, row 2859) new content written before the move, in the same run of script, keeps the old count', async () => {
    const tab = await open('/app')
    await bar('zz')
    await counts('1/3', 'the page')
    await sleep(500)
    await inPage('/app', `document.getElementById('main').innerHTML = '<p>zz</p><p>zz</p>'; history.pushState({}, '', '/app2')`)
    await t.waitFor((s) => s.items.find((i) => i.id === tab).url === url('/app2'), 'the move')
    await sleep(3500)
    assert.equal(await shows(), '1/3')
    await on(W, 'find.close')
  })

  await part('F13 (a limit, row 2859) content past the first 2,000,000 characters of a page keeps the old count, and content before them does not', async () => {
    const tab = await open('/long')
    await bar('zz')
    await counts('1/5', 'the page')
    await sleep(500)
    const at = (p) => t.waitFor((s) => s.items.find((i) => i.id === tab).url === url(p), `at ${p}`)
    await inPage('/long', `history.pushState({}, '', '/long2'); document.getElementById('end').innerHTML = '<p>zz</p>'`)
    await at('/long2')
    await sleep(3500)
    assert.equal(await shows(), '1/5', 'content at the end')
    await inPage('/long2', `history.pushState({}, '', '/long3'); document.getElementById('main').innerHTML = '<p>zz</p>'`)
    await at('/long3')
    await counts('', 'content at the start')
    await on(W, 'find.close')
  })

  await part('F8 a pane taken out of a split and kept as a tab has no highlights', async () => {
    await open('/left')
    const split = await on(W, 'split.add', { url: url('/right') })
    await on(W, 'split.add', { url: url('/three') })
    const s = await t.waitFor((x) => x.items.filter((i) => i.parentId === split && ['Left', 'Right', 'Three'].includes(i.title)).length === 3, 'a split of three')
    const pane = (title) => s.items.find((i) => i.parentId === split && i.title === title).id
    await t.waitIdle()
    for (const [title, p, n] of [['Left', '/left', 3], ['Right', '/right', 2]]) {
      await on(W, 'split.focus', { itemId: pane(title) })
      await bar('zz')
      await counts(`1/${n}`, title)
      await highlighted(p, true)
      assert.equal(await on(W, 'split.remove', { itemId: pane(title), keep: true }), true)
      await t.waitFor((x) => !winOf(x, W).overlay, `the bar closed (${title})`)
      await highlighted(p, false)
    }
  })
} finally {
  for (const res of held) res.destroy()
  await t.close()
  server.closeAllConnections?.()
  server.close()
}
assert.deepEqual(failed, [], 'failed steps')
console.log('find173-e2e: all passed')
