// What the links of a note or a canvas can open: web addresses in a tab, mail addresses in the mail app, and nothing else
// (BUGS rows 2979 and 2980). Hidden launch with a temporary profile and a local server; the engine resolves nothing but
// 127.0.0.1. Clicks are real input to the page. Test runs write a hand-off to the mail app down and open no app.
// The targets that must open nothing are one table (REFUSED), and every one of them is checked in the same way.
//   For a note (N) and a canvas (C), each step with a document of its own:
//   N1 C1   a web link opens a tab
//   N2 C2   a mail link goes to the mail app and opens no tab; in a note one that names its own tab does nothing
//   N3 C3   a link to anything but a web or mail address opens nothing on a click
//   N4 C4   nor on a middle click
//   N5 C5   nor on a click with Command
//           (in each the clicks are seen to land on the links, and the same kind of click on a web link opens a tab; a
//           middle click on a link in the text of a note opens nothing, a web link's included)
//   N6 C6   nor does its menu offer to open it; the menu of a web link has all of that
//   N7      nor does it take the note's tab when it names that tab as its target
//   N8 C8   the page's own script does not take the tab to one of these addresses either, but for those of N14, and still takes
//           it to a web address
//   N9 C9   a web page the document opened has no opener and cannot send the document's tab elsewhere, and the document's
//           page gets no window with an opener, no handle to one, and does not reach one by name
//   N10 C10 the page can reload itself
//   N11 C11 a web page is asked for as one that another site links to: not with the cookies it keeps to itself
//   N12 C12 a link of the page itself that names a window and says nothing of an opener opens a tab, with none; in a canvas a
//           window its code asks for does too
//   C13     the link to more libraries in the library of the board opens a tab for its address, with no opener (nothing is
//           loaded: the engine finds no such host here)
//   N14 C14 the page's own script can take the tab to a blank page (BUGS row 2980), and from there to a web address and to no
//           page of lathe's own or local file
//   S1      the settings page still opens and goes to other pages of lathe's own
// After what must open nothing, the web link of the same document is clicked: its tab is the only new one, so nothing
// that was still on its way is missed.
// NOTELINK220_ONLY=N3[,C4] runs only those steps. A step that fails does not end the run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('notelink220', 10)

const only = (process.env.NOTELINK220_ONLY ?? '').split(',').filter(Boolean)
const failed = []
let ran = 0
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  ran++
  try {
    await fn()
    console.log('notelink220: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('notelink220: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
  }
}
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error('timeout waiting for ' + label)
    await sleep(100)
  }
}

/** how each page was asked for: the site that asked as the engine names it, and the cookies sent along */
const asked = new Map()
const server = http.createServer((req, res) => {
  asked.set(req.url, { site: req.headers['sec-fetch-site'] ?? null, cookies: (req.headers.cookie ?? '').split('; ').filter(Boolean).sort() })
  res.writeHead(200, { 'content-type': 'text/html', ...(req.url === '/cookies' ? { 'set-cookie': ['own=1; SameSite=Strict; Path=/', 'any=1; SameSite=Lax; Path=/'] } : {}) })
  res.end(`<!doctype html><title>page ${req.url}</title><body>plain`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`
let pages = 0
/** a web address no step used before */
const fresh = () => `${web}/page-${++pages}`
/** targets that are no web or mail address */
const PAGES = ['settings', 'history', 'library', 'note', 'canvas']
const REFUSED = [
  ...['swyr://', '//', '/', './', '../', '', '?', 'SWYR:'].flatMap((form, i) => [PAGES[i % PAGES.length], PAGES[(i + 2) % PAGES.length]].map((page) => `${form}${page}/`)),
  ...['about:blank', 'about:srcdoc', 'blob:null/a', 'data:text/html,a', 'data:image/png;base64,AA', 'file:///etc/hosts', '///etc/hosts', 'ftp://127.0.0.1/a'],
  ...['tel:5550100', 'sms:5550100', 'view-source:about:blank', 'chrome://version/', 'x-swyr-test-app:a', 'javascript:1']
]
/** those a page's own script is kept from; the others are blank pages (N14, BUGS row 2980) */
const NOT_BY_SCRIPT = REFUSED.filter((href) => !href.startsWith('about:'))
const MAIL = 'mailto:someone@example.com'
const OPENS = ['Open Link in New Tab', 'Open Link in New Window', 'Open Link in Private Window', 'Open Link in Split View']

const names = path.join(tmpDir('swyr-notelink220-'), 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\n`)
delete process.env.SWYR_TEST_HOST_RULES
const t = await launch({ require: [names] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (wc, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i)?.executeJavaScript(c, true) ?? null, [wc, code])
const urlOf = (wc) => ev(({ webContents }, i) => webContents.fromId(i)?.getURL() ?? null, wc)
const contents = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL() })))
/** whether the page has an opener, as the engine says */
const openerOf = (wc) => ev(({ webContents }, i) => webContents.fromId(i).opener !== null, wc)
const appLinks = () => ev(() => globalThis.__swyr.appLinks())
const click = (wc, { x, y }, button = 'left', modifiers = []) =>
  ev(({ webContents }, [i, at]) => {
    for (const type of ['mouseDown', 'mouseUp']) webContents.fromId(i).sendInputEvent({ type, clickCount: 1, ...at })
  }, [wc, { x, y, button, modifiers }])
/** the tabs, the windows, and how many pages of lathe's own there are in tabs */
async function tabs() {
  const s = await t.state()
  return { items: s.items.map((i) => ({ id: i.id, url: i.url })), windows: s.windows.length, own: (await contents()).filter((c) => /^swyr:\/\/(?!(shell|overlay|newtab)\b)/.test(c.url)).length }
}

// ----- documents: the links to try are named "row-0-" and so on, the web link after them "control"

const named = (i) => `row-${i}-`
/** the middle of the page's element that `find` (code) gives, once it is there */
const middle = (wc, find, label) =>
  until(() => js(wc, `(() => { const r = (${find})?.getBoundingClientRect(); return r && r.width ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null })()`), label)

async function opened(itemId, editor) {
  const url = (await t.waitFor((s) => s.items.some((i) => i.id === itemId), 'the item')).items.find((i) => i.id === itemId).url
  const { id: wc } = await until(async () => (await contents()).find((c) => c.url === url), 'the page of ' + url, 20000)
  await until(() => js(wc, `Boolean(document.querySelector(${JSON.stringify(editor)}))`), 'the editor of ' + url, 20000)
  // (a page made anew does not have this) the link the last click of any button landed on is noted in it too
  await js(wc, `(() => { window.__same = true
    for (const type of ['click', 'auxclick']) window.addEventListener(type, (e) => { window.__hit = { text: e.target.closest?.('a, p')?.textContent ?? null, button: e.button, meta: e.metaKey } }, true) })(), true`)
  return { itemId, url, docId: url.split('/').pop(), wc }
}

/** a note with links to `hrefs` and the web link; target: the links to try are pasted and name that as their target */
async function note(hrefs, control, target) {
  const doc = await opened(await t.dispatch('note.new', {}), '.ProseMirror')
  const { wc } = doc
  const rows = target ? [] : hrefs.map((href, i) => `[${named(i)}](<${href}>)`)
  await t.dispatch('note.setContent', { docId: doc.docId, markdown: [...rows, `[control](${control})`, 'end'].join('\n\n') })
  // (the text is there also where the note keeps a target out and shows no link)
  const row = (name) => `[...document.querySelectorAll('.ProseMirror p')].find((p) => p.textContent.includes(${JSON.stringify(name)}))`
  await middle(wc, row('control'), 'the web link in the note')
  if (target) {
    const html = hrefs.map((href, i) => `<p><a href="${href}" target="${target}">${named(i)}</a></p>`).join('')
    await js(wc, `(() => { const e = document.querySelector('.ProseMirror'); e.focus(); const s = getSelection(); s.selectAllChildren(e.lastElementChild); s.collapseToEnd()
      const d = new DataTransfer(); d.setData('text/html', ${JSON.stringify(html)}); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })(), true`)
  }
  const at = async (name) => {
    const text = `((p) => { if (!p) return null; p.scrollIntoView({ block: 'center' }); const a = p.querySelector('a'); if (a) return a; const g = document.createRange(); g.selectNodeContents(p); return g })(${row(name)})`
    return middle(wc, text, `"${name}" in the note`)
  }
  return { ...doc, at, text: (name) => name }
}

/** a canvas with a link card for each of `hrefs` and one for the web link; a card is clicked first, and its link shows above it */
async function canvas(hrefs, control) {
  const itemId = await t.dispatch('canvas.new', { activate: false })
  const url = (await t.waitFor((s) => s.items.some((i) => i.id === itemId), 'the item')).items.find((i) => i.id === itemId).url
  const docId = url.split('/').pop()
  // four cards in a row, at half their size: a link that shows covers cards of the rows above only
  const all = [...hrefs, control]
  const spots = all.map((_, i) => ({ x: 300 + (i % 4) * 130, y: 150 + Math.floor(i / 4) * 48 }))
  for (const [i, { x, y }] of spots.entries()) assert.ok(await t.dispatch('canvas.addLink', { docId, url: control, title: 'card', x: x * 2, y: y * 2 }), 'card ' + i)
  const elements = await t.dispatch('canvas.getElements', { docId })
  assert.equal(elements.length, all.length)
  for (const [i, e] of elements.entries()) e.link = all[i]
  // (a board saved with a view opens there: a card is as far from the corner of the board as its spot says)
  assert.equal((await t.dispatch('canvas.save', { docId, elements, appState: { scrollX: 0, scrollY: 0, zoom: { value: 0.5 } } })).ok, true)
  await t.dispatch('tab.activate', { id: itemId })
  const doc = await opened(itemId, '.excalidraw canvas')
  const { wc } = doc
  await until(async () => (await t.dispatch('canvas.getElements', { docId })).every((e) => !e.swyrSkeleton), 'the board took the cards')
  const shown = `document.querySelector('a.excalidraw-hyperlinkContainer-link')`
  const index = (name) => (name === 'control' ? hrefs.length : hrefs.findIndex((_, i) => named(i) === name))
  // (the board writes some targets in another way when it takes the cards)
  const links = (await t.dispatch('canvas.getElements', { docId })).filter((e) => e.type === 'rectangle').map((e) => e.link)
  assert.equal(links.length, all.length)
  const text = (name) => links[index(name)]
  const at = async (name) => {
    const board = await js(wc, `(() => { const r = document.querySelector('.excalidraw').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y) } })()`)
    const spot = spots[index(name)]
    // (a click that comes before the board takes input selects nothing: it is made again)
    await until(async () => {
      // (the link that shows is this card's when it is 85 px above it, in the middle)
      const its = `(() => { const r = ${shown}?.parentElement.getBoundingClientRect(); return Boolean(r) && ${shown}.textContent === ${JSON.stringify(text(name))}
        && Math.abs(r.x + r.width / 2 - ${board.x + spot.x + 55}) < 40 && Math.abs(r.y + 85 - ${board.y + spot.y}) < 20 })()`
      if (await js(wc, its)) return true
      await click(wc, { x: board.x + spot.x + 8, y: board.y + spot.y + 8 })
      await sleep(250)
      return false
    }, 'the link of card ' + index(name))
    return middle(wc, shown, 'the link of card ' + index(name))
  }
  return { ...doc, at, text }
}

/** runs `fn` with a new document of the kind, then closes what is there besides the first tab */
async function withDoc(make, hrefs, fn, target) {
  const control = fresh()
  try {
    const doc = await make(hrefs, control, target)
    await fn({ ...doc, control })
  } finally {
    for (const w of (await t.state()).windows.slice(1)) await ev(({ BaseWindow }, i) => void BaseWindow.fromId(i)?.close(), w.id)
    for (const i of (await tabs()).items) if (i.id !== first) await t.dispatch('tab.close', { id: i.id, force: true })
    await until(async () => (await tabs()).own === 0, "the pages of lathe's own gone")
  }
}

/** a click of the kind on "name", seen to land there */
async function lands(doc, name, [button = 'left', modifiers = []] = []) {
  const spot = await doc.at(name)
  await js(doc.wc, 'window.__hit = null, true')
  await click(doc.wc, spot, button, modifiers)
  await until(() => js(doc.wc, 'Boolean(window.__hit)'), 'the click in the page')
  const hit = await js(doc.wc, 'window.__hit')
  assert.ok(hit?.text?.includes(doc.text(name)), 'the click landed elsewhere')
  assert.deepEqual([hit.button, hit.meta], [button === 'middle' ? 1 : 0, modifiers.includes('meta')])
}

/** a click on the document's web link opens it in a tab: the item */
async function controlOpens(doc, how = []) {
  await click(doc.wc, await doc.at('control'), ...how)
  const item = await until(async () => (await t.state()).items.find((i) => i.url === doc.control), 'the tab of the web link')
  await until(async () => (await contents()).some((c) => c.url === doc.control), 'the page of the web link')
  return item
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** `act` opens nothing and leaves the document where it is; how: the click that opens the web link after it */
async function opensNothing(doc, act, how = []) {
  const before = await tabs()
  await act()
  // what does open is there soon: then this ends here, and says what it was
  const end = Date.now() + 2500
  while (Date.now() < end) {
    assert.ok(same(await tabs(), before), 'something opened')
    assert.equal(await urlOf(doc.wc), doc.url, 'the tab of the document went elsewhere')
    await sleep(100)
  }
  const { id } = await controlOpens(doc, how)
  const after = await tabs()
  assert.ok(same({ ...after, items: after.items.filter((i) => i.id !== id) }, before), 'something besides the web link opened')
  assert.equal(await urlOf(doc.wc), doc.url, 'the tab of the document went elsewhere')
  assert.equal(await js(doc.wc, 'window.__same === true'), true, 'the page of the document was made anew')
}

/** right-clicks a link of the document: the address the engine names, and the menu */
async function menuOf(doc, name) {
  const spot = await doc.at(name)
  const linkURL = await ev(
    async ({ webContents }, [i, at]) => {
      const wc = webContents.fromId(i)
      // (another menu first, so that one left from before is told from the one of this click)
      wc.emit('context-menu', { preventDefault() {} }, { x: 1, y: 1, isEditable: false, selectionText: 'stale', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
      const told = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 5000)
        wc.once('context-menu', (_e, p) => {
          clearTimeout(timer)
          resolve(p.linkURL)
        })
      })
      wc.debugger.attach('1.3')
      try {
        for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...at, button: 'right', clickCount: 1 })
        return await told
      } finally {
        wc.debugger.detach()
      }
    },
    [doc.wc, spot]
  )
  const menu = await t.dispatch('contextMenu.last')
  assert.ok(menu.includes('Reload') && !menu.includes('Search for "stale"'), 'the menu is the one of this click: ' + menu)
  return { linkURL, opens: menu.filter((l) => l.startsWith('Open ')), copy: menu.includes('Copy Link') }
}

let first = ''
try {
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  // (words are searched for on this machine)
  await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s` })
  first = await t.dispatch('tab.new', { url: fresh() })

  for (const [K, kind, make] of [['N', 'note', note], ['C', 'canvas', canvas]]) {
    const rows = REFUSED.map((_, i) => named(i))

    await part(K + '1', `a web link in a ${kind} opens a tab`, async () => {
      const page = fresh()
      await withDoc(make, [page], async (doc) => {
        const before = (await tabs()).items.length
        await lands(doc, named(0))
        await until(async () => (await contents()).some((c) => c.url === page), 'the page of the web link')
        assert.equal((await tabs()).items.length, before + 1)
      })
    })

    await part(K + '2', `a mail link in a ${kind} goes to the mail app`, async () => {
      const had = (await appLinks()).length
      await withDoc(make, [MAIL], (doc) => opensNothing(doc, async () => {
        await lands(doc, named(0))
        await until(async () => (await appLinks()).length > had, 'the hand-off')
      }))
      if (K === 'N') await withDoc(make, [MAIL], (doc) => opensNothing(doc, () => lands(doc, named(0))), '_self')
      assert.deepEqual((await appLinks()).slice(had), [MAIL])
    })

    for (const [n, words, how] of [['3', 'a click', ['left']], ['4', 'a middle click', ['middle']], ['5', 'a click with Command', ['left', ['meta']]]]) {
      await part(K + n, `a link of a ${kind} to anything but a web or mail address opens nothing on ${words}`, () =>
        withDoc(make, REFUSED, async (doc) => {
          // (links in text that can be edited are not followed on a middle click, whatever their address)
          const none = K === 'N' && how[0] === 'middle'
          await opensNothing(doc, async () => {
            for (const name of none ? [...rows, 'control'] : rows) await lands(doc, name, how)
          }, none ? [] : how)
        })
      )
    }

    await part(K + '6', `the menu of a link of a ${kind} to anything but a web or mail address does not offer to open it`, () =>
      withDoc(make, REFUSED, async (doc) => {
        for (const name of rows) {
          const { linkURL, opens, copy } = await menuOf(doc, name)
          assert.deepEqual({ opens, copy }, { opens: [], copy: Boolean(linkURL) }, 'the menu offers to open it')
        }
        assert.deepEqual(await menuOf(doc, 'control'), { linkURL: doc.control, opens: OPENS, copy: true })
      })
    )

    if (K === 'N')
      await part('N7', 'a link to anything but a web or mail address that names its own tab leaves the note there', () =>
        withDoc(make, REFUSED, (doc) => opensNothing(doc, async () => {
          for (const name of rows) await lands(doc, name)
        }), '_self')
      )

    await part(K + '8', `the script of a ${kind}'s page takes its tab to a web address and to nothing else but a blank page`, () =>
      withDoc(make, [MAIL], async (doc) => {
        await opensNothing(doc, async () => {
          for (const href of NOT_BY_SCRIPT) {
            await js(doc.wc, `(() => { try { location.href = ${JSON.stringify(href)} } catch {} })(), true`)
            await sleep(100)
          }
        })
        const to = fresh()
        await js(doc.wc, `location.href = ${JSON.stringify(to)}, true`)
        await until(async () => (await urlOf(doc.wc)) === to, 'the web page in the tab of the document')
      })
    )

    await part(K + '9', `a web page a ${kind} opened and the ${kind} do not reach each other`, () =>
      withDoc(make, [MAIL], async (doc) => {
        const pageAt = async (url) => (await until(async () => (await contents()).find((c) => c.url === url), 'the web page')).id
        /** the opened page has no opener, and trying to send that elsewhere leaves the document where it is */
        const apart = async (wc) => {
          const alone = await until(() => js(wc, `document.readyState === 'complete' && [window.opener === null]`), 'the web page')
          await js(wc, `(() => { try { window.opener.location = ${JSON.stringify(fresh())} } catch {} })(), true`)
          const end = Date.now() + 1500
          while (Date.now() < end) {
            assert.equal(await urlOf(doc.wc), doc.url, 'the web page sent the tab of the document elsewhere')
            await sleep(100)
          }
          assert.deepEqual(alone, [true], 'the web page has an opener')
        }
        // a link of the document
        await controlOpens(doc)
        await apart(await pageAt(doc.control))
        // the document's page itself, with a name for the window (each one asked for needs a click of its own)
        const ask = async (url, features) => {
          await t.dispatch('tab.activate', { id: doc.itemId })
          await click(doc.wc, { x: 5, y: 5 })
          // (by way of an empty frame: the page may have an open() of its own)
          return js(doc.wc, `(() => { const f = (window.__frame ??= document.body.appendChild(document.createElement('iframe'))); f.style.display = 'none'
            window.__asked = f.contentWindow.open(${JSON.stringify(url)}, 'notelink220', ${JSON.stringify(features)}); return window.__asked === null })()`)
        }
        const [none, one, two] = [fresh(), fresh(), fresh()]
        const before = (await tabs()).items.length
        // one that would have an opener is not made
        await ask(none, '')
        await until(() => js(doc.wc, 'window.__asked === null || window.__asked.closed'), 'the window with an opener gone')
        assert.equal(await ask(one, 'noopener'), true, 'the document has a handle to the web page')
        const opened = await pageAt(one)
        await apart(opened)
        assert.equal(await ask('about:blank', 'noopener'), true)
        // the same name again opens a tab of its own
        assert.equal(await ask(two, 'noopener'), true, 'the document has a handle to the web page')
        await pageAt(two)
        assert.equal(await urlOf(opened), one, 'the document took the web page elsewhere')
        assert.equal((await tabs()).items.length, before + 2)
        assert.equal(asked.has(new URL(none).pathname), false, 'the page of the window with an opener was asked for')
        assert.equal(await js(doc.wc, 'window.__same === true'), true, 'the page of the document was made anew')
      })
    )

    await part(K + '10', `the page of a ${kind} can reload itself`, () =>
      withDoc(make, [MAIL], async (doc) => {
        await js(doc.wc, 'setTimeout(() => location.reload(), 0), true')
        await until(() => js(doc.wc, `window.__same !== true && Boolean(document.querySelector('.ProseMirror, .excalidraw canvas'))`).catch(() => false), 'the page made anew', 20000)
        assert.equal(await urlOf(doc.wc), doc.url)
      })
    )

    await part(K + '11', `a web page opened from a ${kind} is asked for as one that another site links to`, async () => {
      const how = (url) => until(() => asked.get(new URL(url).pathname), 'the request')
      const byPerson = fresh()
      await t.dispatch('tab.new', { url: `${web}/cookies` })
      await until(async () => (await contents()).some((c) => c.url === `${web}/cookies`), 'the page that sets the cookies')
      await t.dispatch('tab.new', { url: byPerson })
      // the person's own request has both cookies
      assert.deepEqual(await how(byPerson), { site: 'none', cookies: ['any=1', 'own=1'] })
      const got = []
      for (const click of [['left'], ['left', ['meta']], ...(K === 'C' ? [['middle']] : [])])
        await withDoc(make, [MAIL], async (doc) => {
          await controlOpens(doc, click)
          got.push(await how(doc.control))
        })
      assert.deepEqual(got, got.map(() => ({ site: 'cross-site', cookies: ['any=1'] })))
    })

    await part(K + '12', `a link of a ${kind}'s page that names a window opens a tab with no opener`, () =>
      withDoc(make, [MAIL], async (doc) => {
        const [page, byCode] = [fresh(), fresh()]
        const before = (await tabs()).items.length
        /** the tab of the address is there, was asked for as by another site, and has no opener */
        const opens = async (url, count) => {
          const { id } = await until(async () => (await contents()).find((c) => c.url === url), 'the page of the link')
          assert.equal((await tabs()).items.length, before + count)
          assert.equal(asked.get(new URL(url).pathname).site, 'cross-site')
          assert.equal(await urlOf(doc.wc), doc.url, 'the tab of the document went elsewhere')
          assert.equal(await openerOf(id), false, 'the web page has an opener')
        }
        await js(doc.wc, `(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(page)}; a.target = 'notelink220_window'; a.textContent = 'page link'; a.id = 'n220'
          a.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:40px;z-index:99999;background:#fff'; document.body.append(a) })(), true`)
        await click(doc.wc, await middle(doc.wc, `document.getElementById('n220')`, 'the link'))
        await opens(page, 1)
        if (K === 'N') return
        await t.dispatch('tab.activate', { id: doc.itemId })
        await click(doc.wc, { x: 400, y: 5 })
        await js(doc.wc, `window.open(${JSON.stringify(byCode)}, 'notelink220_window'), true`)
        await opens(byCode, 2)
      })
    )

    if (K === 'C')
      await part('C13', 'the link to more libraries opens a tab with no opener', () =>
        withDoc(make, [MAIL], async (doc) => {
          const link = `document.querySelector('a.library-menu-browse-button')`
          const had = (await contents()).map((c) => c.id)
          const before = (await tabs()).items.map((i) => i.id)
          await click(doc.wc, await middle(doc.wc, `document.querySelector('.sidebar-trigger')`, 'the button of the library'))
          const spot = await middle(doc.wc, link, 'the link in the library')
          const { host } = new URL(await js(doc.wc, `${link}.href`))
          await click(doc.wc, spot)
          await until(async () => (await tabs()).items.some((i) => !before.includes(i.id) && i.url.includes(host)), 'the tab of the link')
          const made = (await contents()).filter((c) => !had.includes(c.id))
          assert.ok(made.length > 0)
          for (const { id } of made) assert.equal(await openerOf(id), false, 'the web page has an opener')
          assert.equal(await urlOf(doc.wc), doc.url, 'the tab of the document went elsewhere')
        })
      )

    await part(K + '14', `the script of a ${kind}'s page can take its tab to a blank page, and from there to no page of lathe's own`, () =>
      withDoc(make, [MAIL], async (doc) => {
        await js(doc.wc, `setTimeout(() => { location.href = 'about:blank' }, 0), true`)
        await until(async () => (await urlOf(doc.wc)) === 'about:blank', 'the blank page')
        for (const href of [...PAGES.map((page) => `swyr://${page}/`), 'file:///etc/hosts']) {
          await js(doc.wc, `(() => { try { location.href = ${JSON.stringify(href)} } catch {} })(), true`)
          const end = Date.now() + 700
          while (Date.now() < end) {
            assert.equal(await urlOf(doc.wc), 'about:blank', 'the tab went on from the blank page')
            await sleep(100)
          }
        }
        const to = fresh()
        await js(doc.wc, `location.href = ${JSON.stringify(to)}, true`)
        await until(async () => (await urlOf(doc.wc)) === to, 'the web page in the tab')
      })
    )
  }

  await part('S1', "the settings page opens and goes to other pages of lathe's own", async () => {
    const at = async (url) => until(async () => (await contents()).find((c) => c.url.startsWith(url)), 'the page ' + url)
    const id = await t.dispatch('tab.new', { url: 'swyr://settings/' })
    try {
      const { id: wc } = await at('swyr://settings/')
      await until(() => js(wc, `document.readyState === 'complete' && document.body.innerText.length > 50`), 'the settings page')
      await js(wc, `(() => { const a = document.createElement('a'); a.href = 'swyr://library/'; a.target = '_blank'; a.textContent = 'library'; a.id = 'n220'
        a.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:60px;z-index:99999;background:#fff'; document.body.append(a) })(), true`)
      await click(wc, await middle(wc, `document.getElementById('n220')`, 'the link'))
      // (the tab is what is checked, not that its page has loaded)
      await until(async () => (await t.state()).items.some((i) => i.url.startsWith('swyr://library')), 'the tab of the library')
      await js(wc, `location.href = 'swyr://history/', true`)
      await until(async () => (await urlOf(wc)).startsWith('swyr://history'), 'the history page in the same tab')
    } finally {
      for (const i of (await t.state()).items) if (i.id === id || i.url.startsWith('swyr://library')) await t.dispatch('tab.close', { id: i.id })
    }
  })
} finally {
  await t.close()
  server.closeAllConnections()
  server.close()
}
if (!ran) throw new Error('no step is named so: ' + only.join(','))
if (failed.length) {
  console.log('notelink220: FAILED ' + failed.join(', '))
  process.exit(1)
}
console.log('notelink220: passed')
