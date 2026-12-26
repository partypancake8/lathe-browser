// More of the icon and title of a pinned tab two windows have loaded (see I1 to I8 of tests/window-own-tabs-e2e.mjs).
// Hidden launches, local pages and files in a temp folder:
//   S1  icon changes of a page that does not write the tab, in front and behind another tab, are sent to its own window,
//       whose row shows the last one, and not to the other window
//   S2  a page without an address host (about:blank, data:, another file) that named no icon shows the default icon, not
//       the one kept for a file: page, and takes the tab over without it; the same file at a #part shows the kept one
//   S3  the window that wrote the tab closes, then the other one before its page is there: a page without a title that the
//       next window loads leaves the kept title, as it does when one window had the tab
// WINICONS2_ONLY=S1[,S2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('win-icons2', 6)
const only = (process.env.WINICONS2_ONLY || '').split(',').filter(Boolean)
const failed = []
async function part(id, name, fn) {
  if (only.length && !only.includes(id)) return
  console.log(`step ${id} ${name}`)
  try {
    await fn()
    console.log(`ok ${id}`)
  } catch (err) {
    failed.push(id)
    console.log(`not ok ${id} ${err.stack ?? err}`)
  }
}

const svg = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="${colour}"/></svg>`
/** pages asked for while `hold` is set wait in `held`; with `untitled` set a page has no title */
let hold = false
let untitled = false
const held = []
const server = http.createServer((req, res) => {
  res.setHeader('cache-control', 'no-store')
  if (req.url.endsWith('.svg')) {
    res.setHeader('content-type', 'image/svg+xml')
    return void res.end(svg(req.url === '/icon.svg' ? 'red' : 'green'))
  }
  if (!req.url.startsWith('/page')) return void res.writeHead(404).end()
  if (hold) return void held.push(res)
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html>${untitled ? '' : '<title>named</title>'}<link rel="icon" href="/icon.svg"><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const site = `http://127.0.0.1:${server.address().port}`

async function until(fn, label, ms = 10000) {
  let last
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if ((last = await fn())) return last
  throw new Error('timeout waiting for ' + label)
}

/** one window (A) with a pinned tab on this address, and helpers */
async function start(url) {
  const t = await launch()
  try {
    const ev = (fn, arg) => t.app.evaluate(fn, arg)
    const A = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    const h = {
      t,
      ev,
      A,
      run: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
      item: async () => (await t.state()).items.find((i) => i.id === h.id),
      kept: async () => {
        const it = await h.item()
        return [it.url, it.favicon ?? null, it.faviconHost ?? null]
      },
      /** the address of the tab's page on screen in a window, and a script run in it (the first view is the shell) */
      page: (w) => ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children[1]?.webContents?.getURL() ?? '', w),
      js: (w, code) => ev(({ BaseWindow }, [i, c]) => BaseWindow.fromId(i).contentView.children[1].webContents.executeJavaScript(c), [w, code]),
      async shows(w, at) {
        let seen
        await until(async () => (seen = await h.page(w)) === at, 'the page').catch(() => {
          throw new Error(`the window shows ${seen}, not ${at}`)
        })
      },
      /** the icon in the tab's row: its address, 'default', or 'none' (no icon element) */
      row: (w) =>
        ev(
          (_e, [i, id]) =>
            globalThis.__swyr.shellEvalIn(
              i,
              `(() => {
                const icon = document.querySelector('[data-item-id="${id}"] [data-favicon-kind]')
                return !icon ? 'none' : icon.tagName === 'IMG' ? icon.src : 'default'
              })()`
            ),
          [w, h.id]
        ),
      async icon(w, want, why) {
        let seen
        await until(async () => (seen = await h.row(w)) === want, 'the icon', 5000).catch(() => {
          throw new Error(`${why}: the row shows ${seen.slice(0, 80)}, not ${want.slice(0, 80)}`)
        })
      },
      async newWindow() {
        const before = (await t.state()).windows.map((w) => w.id)
        await ev(({ Menu }) => Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.find((i) => i.label === 'New Window').click())
        const s = await t.waitFor((s) => s.windows.length === before.length + 1, 'the new window')
        return s.windows.find((w) => !before.includes(w.id)).id
      },
      async close(w) {
        const { length } = (await t.state()).windows
        await h.run(w, 'window.close')
        await until(async () => (await t.state()).windows.length === length - 1, 'the window to close')
      }
    }
    h.id = await h.run(A, 'tab.new', { url, section: 'pinned' })
    await h.shows(A, url)
    return h
  } catch (err) {
    await t.close()
    throw err
  }
}

await part('S1', 'icon changes of the page that does not write', async () => {
  const h = await start(`${site}/page`)
  try {
    const { A, id } = h
    const B = await h.newWindow()
    await h.run(B, 'tab.activate', { id })
    await h.shows(B, `${site}/page`)
    for (const w of [A, B]) await h.icon(w, `${site}/icon.svg`, 'at the start')
    // the page of A, by its id: it is off screen in the second round
    const wc = await h.ev(({ BaseWindow }, i) => BaseWindow.fromId(i).contentView.children[1].webContents.id, A)
    const setIcon = (href) => h.ev(({ webContents }, [i, x]) => webContents.fromId(i).executeJavaScript(`document.querySelector('link[rel=icon]').href = ${JSON.stringify(x)}; 1`), [wc, href])
    // how often each window's sidebar is sent the state
    await h.ev(({ BaseWindow }, ids) => {
      globalThis.__sent = {}
      for (const i of ids) {
        const shell = BaseWindow.fromId(i).contentView.children[0].webContents
        const send = shell.send
        globalThis.__sent[i] = 0
        shell.send = function (channel, ...args) {
          if (channel === 'swyr:state') globalThis.__sent[i]++
          return send.call(this, channel, ...args)
        }
      }
    }, [A, B])
    const sent = async () => {
      const all = await h.ev(() => globalThis.__sent)
      return [all[A], all[B]]
    }
    /** no window is sent anything for a second */
    const quiet = async () => {
      let last = await sent()
      await until(async () => {
        await sleep(1000)
        const now = await sent()
        const same = String(now) === String(last)
        last = now
        return same
      }, 'the windows to be quiet', 20000)
      return last
    }
    for (const place of ['in front', 'behind another tab']) {
      if (place !== 'in front') await h.run(A, 'tab.new', { url: 'swyr://newtab' })
      const before = await quiet()
      for (let i = 1; i <= 6; i++) {
        await setIcon(`/${place.length}-${i}.svg`)
        await sleep(250)
      }
      await h.icon(A, `${site}/${place.length}-6.svg`, place)
      const [a, b] = (await sent()).map((n, i) => n - before[i])
      console.log(`${place}: 6 changes, sent ${a} times to its window, ${b} to the other`)
      assert.ok(a >= 1, `${place}: its window was not told`)
      assert.equal(b, 0, `${place}: the other window was sent the state`)
      assert.deepEqual(await h.kept(), [`${site}/page`, `${site}/icon.svg`, new URL(site).host], `${place}: the icon was kept for the tab`)
    }
  } finally {
    await h.t.close()
  }
})

await part('S2', 'pages without a host', async () => {
  const dir = fs.realpathSync(tmpDir('swyr-winicons2-'))
  const [one, two] = ['one', 'two'].map((name) => {
    const file = path.join(dir, `${name}.html`)
    fs.writeFileSync(file, `<!doctype html><title>${name}</title><p>${name}</p>`)
    return pathToFileURL(file).href
  })
  const ICON = 'data:image/svg+xml,' + encodeURIComponent(svg('red'))
  const wrong = []
  for (const [at, want] of [['about:blank', 'default'], ['data:text/html,<title>inline</title>inline', 'default'], [two, 'default'], [`${one}#part`, ICON]]) {
    const name = at.replace(/.*\//, '')
    const h = await start(one)
    try {
      const { A, id } = h
      const B = await h.newWindow()
      await h.run(B, 'tab.activate', { id })
      await h.shows(B, one)
      await h.run(B, 'tab.navigate', { itemId: id, url: at })
      await h.shows(B, at)
      // the first window writes, and its page names an icon now
      await h.run(A, 'tab.activate', { id })
      await h.js(A, `document.head.insertAdjacentHTML('beforeend', '<link rel="icon">'); document.querySelector('link').href = ${JSON.stringify(ICON)}; 1`)
      await until(async () => String(await h.kept()) === String([one, ICON, '']), 'the kept icon')
      await h.icon(A, ICON, 'the first window')
      await h.icon(B, want, `${name} in the second window`).catch((err) => wrong.push(err.message))
      await h.close(A)
      const takes = want === 'default' ? [at, null, null] : [at, ICON, '']
      let seen
      await until(async () => String((seen = await h.kept())) === String(takes), 'the takeover', 5000).catch(() => wrong.push(`${name}: the tab keeps ${JSON.stringify(seen).slice(0, 200)}`))
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('S3', 'both windows close before the takeover', async () => {
  const titles = {}
  for (const how of ['one window', 'two windows']) {
    ;[hold, untitled] = [false, false]
    const h = await start(`${site}/page`)
    try {
      const { A, id } = h
      // the app of a test quits with its last window: a blank one, which never has the tab, stays open
      await h.run(A, 'window.newBlank')
      await h.t.waitFor((s) => s.windows.length === 2, 'the blank window')
      if (how === 'two windows') {
        const B = await h.newWindow()
        await h.run(B, 'tab.activate', { id })
        await h.shows(B, `${site}/page`)
        await h.run(B, 'tab.navigate', { itemId: id, url: `${site}/page?2` })
        await h.shows(B, `${site}/page?2`)
        await until(async () => (await h.item()).title === 'named', 'the title')
        // the page of the first window is on its way, with no answer yet
        hold = true
        await h.js(A, 'setTimeout(() => location.reload(), 0); 1')
        await until(() => held.length, 'the reload')
        await h.close(B)
      }
      await until(async () => (await h.item()).title === 'named', 'the title')
      await h.close(A)
      for (const r of held.splice(0)) r.destroy()
      ;[hold, untitled] = [false, true]
      const { url } = await h.item()
      const C = await h.newWindow()
      await h.run(C, 'tab.activate', { id })
      await h.shows(C, url)
      await until(() => h.js(C, `document.readyState === 'complete'`), 'the page')
      await sleep(1500)
      titles[how] = (await h.item()).title
    } finally {
      await h.t.close()
    }
  }
  console.log('the title kept:', JSON.stringify(titles))
  assert.deepEqual(titles, { 'one window': 'named', 'two windows': 'named' })
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`win-icons2: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('win-icons2: all parts passed')
