// The menu of a right-click on a link or an image inside a frame goes by the address of that frame as well as of the page
// around it: what opens the link is there when both may open it. Headless, with two made-up extensions and a local
// server; the clicks go to the page through the debugger, so the engine itself says what was clicked.
//   M1  a web page framed in an extension's page: a link to a page of that extension that web pages may not open, and
//       one to a page of lathe's own, get Copy Link and nothing that opens them
//   M2  the same links in the same web page in a tab of its own (the control)
//   M3  an ordinary link and an image in that frame still open in a new tab, and the image has the entries it has in M2's tab
//   M4  the extension's own page, and a frame in it with a document it wrote itself, still offer the extension's page
//   M5  a page of the extension framed in a web page: Copy Link alone for a link to the extension's page
//   M6  a sandboxed frame in the extension's page, with a document written there: the same
//   M7  a sandboxed frame loaded from the extension's address, in a web page and in the extension's page: the same
//   M8  a page of the second extension framed in a page of the first, with a link to the second's page: the same
//   M9  a frame that is gone, or that cannot be read, in the extension's page: the same (made-up events)
//   M10 an image of this Mac's disk, in a web page framed in a web page and in a file: no entries for the image, which the
//       file itself has for it
// What picking an offered link to an extension's page opens is not checked: the tab searches for its address.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('framemenu206', 5)

const only = (process.env.FRAMEMENU206_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('framemenu206: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('framemenu206: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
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

// ----- the pages: what can be clicked is 50 px high, one below the other from the top left corner
let extId = ''
const ROW = { ext: 0, own: 1, web: 2, image: 3 }
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const links = (base, id) => {
  const at = (n) => `style="position:absolute;left:0;top:${n * 50}px;width:300px;height:50px;display:block"`
  return `<a ${at(0)} href="chrome-extension://${id}/private.html">ext</a><a ${at(1)} href="swyr://settings/">own</a><a ${at(2)} href="${base}/plain">web</a><img ${at(3)} src="${base}/dot.png">`
}
const FRAME = 'style="position:absolute;left:0;top:0;width:500px;height:300px;border:0"'
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  if (pathname === '/dot.png') return void res.writeHead(200, { 'content-type': 'image/png' }).end(PNG)
  const body = {
    '/disk-image': () => diskImage,
    '/frames-disk-image': () => `<iframe ${FRAME} src="${web}/disk-image"></iframe>`,
    '/links': () => links(web, extId),
    '/frames-ext': () => `<iframe ${FRAME} src="chrome-extension://${extId}/open.html"></iframe>`,
    '/frames-sandboxed': () => `<iframe ${FRAME} sandbox src="chrome-extension://${extId}/open.html"></iframe>`
  }[pathname]
  res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>page ${pathname}</title><body>${body ? body() : 'plain'}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`

const work = tmpDir('swyr-framemenu206-')
const ext = path.join(work, 'ext')
const second = path.join(work, 'second')
const write = (name, text, to = ext) => fs.writeFileSync(path.join(to, name), text)
for (const [to, name, resources] of [[ext, 'framemenu206', ['open.html', 'page.html', 'written.html', 'sandboxed.html', 'sandboxed-src.html', 'frames-second.html']], [second, 'framemenu206 second', ['open.html']]]) {
  fs.mkdirSync(to)
  write('manifest.json', JSON.stringify({ manifest_version: 3, name, version: '1.0', web_accessible_resources: [{ resources, matches: ['<all_urls>'], extension_ids: ['*'] }] }), to)
}
const html = (title, body) => `<!doctype html><title>${title}</title><body>${body}`
write('private.html', html('private', 'private page'))

// an image on the disk, and two pages there: one with it, one with the web page that names it in a frame
fs.writeFileSync(path.join(work, 'dot.png'), PNG)
const DISK = pathToFileURL(path.join(fs.realpathSync(work), 'dot.png')).href
const diskImage = `<img style="position:absolute;left:0;top:0;width:300px;height:50px;display:block" src="${DISK}">`
write('image.html', html('image', diskImage), work)
write('frames-image.html', html('frames-image', `<iframe ${FRAME} src="${web}/disk-image"></iframe>`), work)
const onDisk = (name) => new URL(name, DISK).href

// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host
const names = path.join(work, 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\n`)
delete process.env.SWYR_TEST_HOST_RULES
const t = await launch({ require: [names] })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const contents = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.getURL(), title: w.getTitle(), loading: w.isLoading() })))
/** (a page made ahead of time can become the next tab's: a page is new by its address too) */
const key = (c) => `${c.id} ${c.url}`

/** opens `url` in a tab and right-clicks a row of it (or of the frame that covers it): what the engine said, and the menu */
async function rightClick(url, row) {
  const had = (await contents()).map(key)
  // (tab.new searches for the words of an extension's address: a web page goes there itself, as by a link)
  const first = `${web}/start?${had.length}-${Date.now()}`
  await t.dispatch('tab.new', { url: first })
  const { id } = await until(async () => (await contents()).find((c) => c.url === first && !c.loading), first)
  // (a web page may not go to a file: the tab is sent there)
  await ev(({ webContents }, [i, u]) => void (u.startsWith('file:') ? webContents.fromId(i).loadURL(u) : webContents.fromId(i).executeJavaScript(`location.href = ${JSON.stringify(u)}; 1`, true)), [id, url])
  await until(async () => (await contents()).find((c) => c.id === id && c.url === url && !c.loading), url)
  await sleep(500)
  const clicked = () =>
    ev(
      async ({ webContents }, [i, y]) => {
        const wc = webContents.fromId(i)
        // (another menu first, so that one left from before is told from the one of this click)
        wc.emit('context-menu', { preventDefault() {} }, { x: 1, y: 1, isEditable: false, selectionText: 'stale', linkURL: '', srcURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} })
        const told = new Promise((resolve) => {
          const timer = setTimeout(() => resolve(null), 1500)
          wc.once('context-menu', (_e, p) => {
            clearTimeout(timer)
            resolve({ linkURL: p.linkURL, srcURL: p.srcURL, mediaType: p.mediaType, pageURL: p.pageURL, frameURL: p.frameURL, origin: p.frame?.origin ?? null, inFrame: Boolean(p.frame?.parent) })
          })
        })
        wc.debugger.attach('1.3')
        try {
          for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 40, y, button: 'right', clickCount: 1 })
          return await told
        } finally {
          wc.debugger.detach()
        }
      },
      [id, row * 50 + 25]
    )
  // (a frame of another process takes no click until it was drawn)
  const params = await until(async () => {
    const p = await clicked()
    return p && (p.linkURL || p.srcURL) ? p : null
  }, `a menu on row ${row} of ${url}`)
  const menu = await t.dispatch('contextMenu.last')
  assert.ok(menu.includes('Reload') && !menu.includes('Search for "stale"'), 'the menu is the one of this click: ' + menu)
  if (process.env.FRAMEMENU206_LOG === '1') console.log(JSON.stringify({ url, row, params, menu: menu.slice(0, 8) }))
  return { params, menu }
}
const OPENS = ['Open Link in New Tab', 'Open Link in New Window', 'Open Link in Private Window', 'Open Link in Split View']
/** Copy Link and nothing that opens the link */
const copyAlone = ({ params, menu }, link, inFrame = true) => {
  assert.equal(params.linkURL, link)
  assert.equal(params.inFrame, inFrame)
  assert.deepEqual({ opens: opens(menu), copy: menu.includes('Copy Link') }, { opens: [], copy: true }, link)
}
/** the entries for an image */
const images = (menu) => menu.filter((l) => /\bImage\b/.test(l))
const opens = (menu) => menu.filter((l) => l.startsWith('Open '))
/** picks an entry of the last menu: the pages that opened by it (null when the menu does not have it) */
async function pick(label) {
  const had = (await contents()).map(key)
  if (!(await t.dispatch('contextMenu.click', { label }))) return null
  await sleep(2500)
  // (nor the blank page made ahead of time for the next tab)
  const own = /^(swyr:\/\/(shell|overlay|newtab)\b|about:blank$)/
  return (await contents()).filter((c) => !had.includes(key(c)) && c.url && !own.test(c.url)).map((c) => `${c.url} ${c.title}`)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  // (words are searched for on this machine)
  await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s` })
  assert.equal((await t.state()).settings.searchEngine, `${web}/search?q=%s`)
  // a first tab makes the profile session the extension loads into
  await t.dispatch('tab.new', { url: 'about:blank' })
  write('page.html', html('page', `<iframe ${FRAME} src="${web}/links"></iframe>`))
  extId = (await t.dispatch('extensions.loadUnpacked', { path: ext }))?.id ?? ''
  assert.match(extId, /^[a-p]{32}$/)
  write('open.html', html('open', links(web, extId)))
  write('written.html', html('written', `<iframe ${FRAME} srcdoc='${links(web, extId)}'></iframe>`))
  write('sandboxed.html', html('sandboxed', `<iframe ${FRAME} sandbox srcdoc='${links(web, extId)}'></iframe>`))
  write('sandboxed-src.html', html('sandboxed-src', `<iframe ${FRAME} sandbox src="open.html"></iframe>`))
  const secondId = (await t.dispatch('extensions.loadUnpacked', { path: second }))?.id ?? ''
  assert.match(secondId, /^[a-p]{32}$/)
  write('open.html', html('open', links(web, secondId)), second)
  write('frames-second.html', html('frames-second', `<iframe ${FRAME} src="chrome-extension://${secondId}/open.html"></iframe>`))
  const E = (page) => `chrome-extension://${extId}/${page}`
  const PRIVATE = E('private.html')

  const refused = async (url, inFrame) => {
    const got = []
    for (const [row, link] of [[ROW.ext, PRIVATE], [ROW.own, 'swyr://settings/']]) {
      const clicked = await rightClick(url, row)
      const opened = {}
      for (const label of OPENS) opened[label] = await pick(label)
      got.push({ clicked, link, opened })
    }
    if (process.env.FRAMEMENU206_LOG === '1') console.log(JSON.stringify(got.map((g) => g.opened)))
    for (const g of got) {
      copyAlone(g.clicked, g.link, inFrame)
      assert.deepEqual(g.opened, Object.fromEntries(OPENS.map((l) => [l, null])), g.link)
    }
  }

  await part('M1', 'a web page framed in an extension page is offered none of its pages', () => refused(E('page.html'), true))
  await part('M2', 'nor does the same page in a tab of its own', () => refused(`${web}/links`, false))

  await part('M3', 'an ordinary link and an image in the frame open in a new tab', async () => {
    const link = await rightClick(E('page.html'), ROW.web)
    assert.ok(link.params.inFrame)
    assert.deepEqual(opens(link.menu), OPENS)
    assert.deepEqual(await pick('Open Link in New Tab'), [`${web}/plain page /plain`])
    const alone = await rightClick(`${web}/links`, ROW.image)
    assert.equal(alone.params.inFrame, false)
    for (const label of ['Open Image in New Tab', 'Save Image', 'Copy Image', 'Copy Image Address']) assert.ok(alone.menu.includes(label), label)
    const image = await rightClick(E('page.html'), ROW.image)
    assert.ok(image.params.inFrame)
    assert.deepEqual(opens(image.menu), ['Open Image in New Tab'])
    assert.deepEqual(images(image.menu), images(alone.menu), 'the entries of the image in a tab of its own')
    assert.equal(image.params.srcURL, `${web}/dot.png`)
    const opened = await pick('Open Image in New Tab')
    assert.ok(opened.length === 1 && opened[0].startsWith(`${web}/dot.png `), 'the image opened: ' + opened)
  })

  await part('M4', 'the extension page and a document it wrote into a frame offer the extension page', async () => {
    for (const [page, inFrame] of [['open.html', false], ['written.html', true]]) {
      const { params, menu } = await rightClick(E(page), ROW.ext)
      assert.equal(params.inFrame, inFrame)
      assert.deepEqual(opens(menu), OPENS, page)
    }
  })

  await part('M5', 'an extension page framed in a web page does not', async () => copyAlone(await rightClick(`${web}/frames-ext`, ROW.ext), PRIVATE))
  await part('M6', 'nor does a sandboxed frame written in the extension page', async () => copyAlone(await rightClick(E('sandboxed.html'), ROW.ext), PRIVATE))

  await part('M7', 'nor does a sandboxed frame loaded from the extension address', async () => {
    const got = []
    for (const url of [`${web}/frames-sandboxed`, E('sandboxed-src.html')]) {
      const clicked = await rightClick(url, ROW.ext)
      assert.deepEqual([clicked.params.frameURL, clicked.params.origin], [E('open.html'), 'null'], url)
      got.push(clicked)
    }
    if (process.env.FRAMEMENU206_LOG === '1') console.log('M7 opens', JSON.stringify(got.map((g) => opens(g.menu).length)))
    for (const g of got) copyAlone(g, PRIVATE)
  })

  await part('M8', 'nor does a page of another extension framed in an extension page', async () => {
    const clicked = await rightClick(E('frames-second.html'), ROW.ext)
    assert.equal(clicked.params.frameURL, `chrome-extension://${secondId}/open.html`)
    copyAlone(clicked, `chrome-extension://${secondId}/private.html`)
  })

  await part('M9', 'nor does a frame that is gone or cannot be read', async () => {
    const { params } = await rightClick(E('open.html'), ROW.ext)
    const id = (await contents()).findLast((c) => c.url === E('open.html')).id
    const got = {}
    for (const kind of ['gone', 'throws', 'origin throws', 'no origin']) {
      await ev(
        ({ webContents }, [i, k, frameURL, linkURL]) => {
          const p = { x: 1, y: 1, isEditable: false, selectionText: '', linkURL, srcURL: '', pageURL: frameURL, frameURL, mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {} }
          const fail = () => {
            throw new Error('Render frame was disposed')
          }
          if (k === 'throws') Object.defineProperty(p, 'frame', { get: fail })
          else p.frame = k === 'gone' ? null : k === 'no origin' ? { parent: {}, origin: '' } : Object.defineProperty({ parent: {} }, 'origin', { get: fail })
          webContents.fromId(i).emit('context-menu', { preventDefault() {} }, p)
        },
        [id, kind, params.frameURL, PRIVATE]
      )
      const menu = await t.dispatch('contextMenu.last')
      got[kind] = { opens: opens(menu), copy: menu.includes('Copy Link') }
    }
    for (const [kind, g] of Object.entries(got)) assert.deepEqual(g, { opens: [], copy: true }, kind)
  })

  await part('M10', 'an image of the disk in a framed web page has no entries of its own', async () => {
    const got = []
    for (const [url, inFrame] of [[`${web}/frames-disk-image`, true], [onDisk('frames-image.html'), true], [onDisk('image.html'), false]]) {
      const { params, menu } = await rightClick(url, 0)
      assert.deepEqual([params.srcURL, params.mediaType, params.inFrame], [DISK, 'image', inFrame], url)
      got.push(images(menu))
    }
    assert.deepEqual(got.slice(0, 2), [[], []])
    assert.ok(got[2].includes('Save Image') && got[2].includes('Copy Image'), 'the file has them: ' + got[2])
  })
} finally {
  await t.close()
  server.closeAllConnections()
  server.close()
}
if (failed.length) {
  console.log('framemenu206: FAILED ' + failed.join(', '))
  process.exit(1)
}
console.log('framemenu206: passed')
