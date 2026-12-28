// More of the icon and title of a pinned tab two windows have loaded (see I1 to I8 of tests/window-own-tabs-e2e.mjs).
// Hidden launches, local pages and files in a temp folder:
//   S1  icon changes of a page that does not write the tab, in front and behind another tab, are sent to its own window,
//       whose row shows the last one, and not to the other window
//   S2  a page without an address host (about:blank, data:, another file) that named no icon shows the default icon, not
//       the one kept for a file: page, and takes the tab over without it; the same file at a #part shows the kept one
//   S3  the window that wrote the tab closes, then the other one before its page is there: a page without a title that the
//       next window loads leaves the kept title, as it does when one window had the tab
//   S4  the pages of a tab go while the windows stay (a favorite unloaded, or a pinned tab unloaded by the limit of loaded
//       tabs): a page without a title that the other window loads next leaves the kept title
//   S5  the first window names the icon at a file: page and moves to another address without a host: a second window on
//       that file goes on showing the icon and takes the tab over with it, and a new window at the other address shows
//       the default icon
//   S6  many icon changes at once of a page that does not write the tab make few sends to its window, and one that fails
//       reaches neither the page's event nor the sends after it
//   S7  the file: page that writes the tab names an icon and changes its query with pushState: a new window at the new
//       address, whose page names no icon, shows the kept icon and keeps it for the tab
//   S8  a page that does not write the tab names an icon and moves to another address without a host that names none: its
//       window shows the default icon there, and the icon of the tab again back at the file: page it came from
//   S9  window 2's page never finishes loading (an image without an answer): with window 1 on another page of the tab, and
//       window 2 selected again, window 2's address bar, row, command bar and copied address are its own page's, not
//       window 1's; so are those of window 1, whose page does not finish either, after window 2 closes
//   S10 a page on its way: the address window 2's page was sent to shows there from the start, before it has shown
//       anything too, and after a stop the address of the page that is there, wherever window 1's page is
// WINICONS2_ONLY=S1[,S2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('win-icons2', 10)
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
/** pages at /slow hold an image that is never answered */
const endless = []
const server = http.createServer((req, res) => {
  res.setHeader('cache-control', 'no-store')
  if (req.url.endsWith('.svg')) {
    res.setHeader('content-type', 'image/svg+xml')
    return void res.end(svg(req.url === '/icon.svg' ? 'red' : 'green'))
  }
  if (req.url.startsWith('/never')) return void endless.push(res)
  if (req.url.startsWith('/slow')) {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    return void res.end(`<!doctype html><title>${req.url}</title><link rel="icon" href="/slow.svg"><p>page</p><img src="/never">`)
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

/** one window (A) with a pinned tab, or a favorite, on this address, and helpers */
async function start(url, section = 'pinned') {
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
      /**
       * a takeover due in this window, whose page is on its way, was made: swyr makes it just before it sends the state
       * to the windows, so a send with the page loaded comes after it. Sends are asked for with the event of a changed
       * appearance until there is one
       */
      settled: (w) =>
        ev(async ({ BaseWindow, nativeTheme }, i) => {
          const [shell, page] = BaseWindow.fromId(i).contentView.children.map((v) => v.webContents)
          const send = shell.send
          let told = false
          shell.send = function (channel, ...args) {
            if (channel === 'swyr:state' && !page.isLoading()) told = true
            return send.call(this, channel, ...args)
          }
          for (const end = Date.now() + 10000; !told && Date.now() < end; await new Promise((r) => setTimeout(r, 50))) nativeTheme.emit('updated')
          shell.send = send
          if (!told) throw new Error('the state was not sent with the page loaded')
        }, w),
      /** counts from here on how often the sidebar of each of these windows is sent the state */
      async sends(ids) {
        await ev(({ BaseWindow }, list) => {
          globalThis.__sent = {}
          for (const i of list) {
            const shell = BaseWindow.fromId(i).contentView.children[0].webContents
            const send = shell.send
            globalThis.__sent[i] = 0
            shell.send = function (channel, ...args) {
              if (channel === 'swyr:state') globalThis.__sent[i]++
              return send.call(this, channel, ...args)
            }
          }
        }, ids)
        const sent = async () => {
          const all = await ev(() => globalThis.__sent)
          return ids.map((i) => all[i])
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
        return { sent, quiet }
      },
      async close(w) {
        const { length } = (await t.state()).windows
        await h.run(w, 'window.close')
        await until(async () => (await t.state()).windows.length === length - 1, 'the window to close')
      }
    }
    h.id = await h.run(A, 'tab.new', { url, section })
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
    const { sent, quiet } = await h.sends([A, B])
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
      await h.settled(C)
      titles[how] = (await h.item()).title
    } finally {
      await h.t.close()
    }
  }
  console.log('the title kept:', JSON.stringify(titles))
  assert.deepEqual(titles, { 'one window': 'named', 'two windows': 'named' })
})

await part('S4', 'the pages of a tab go, the windows stay', async () => {
  const titles = {}
  // (the limit of loaded tabs of each window, for the last one)
  for (const [how, section, limit] of [['one window', 'favorites'], ['unloaded', 'favorites'], ['over the limit', 'pinned', '2']]) {
    ;[hold, untitled] = [false, false]
    if (limit) process.env.SWYR_WARM_TABS = limit
    const h = await start(`${site}/page`, section).finally(() => delete process.env.SWYR_WARM_TABS)
    try {
      const { A, id } = h
      const B = await h.newWindow()
      // the page that writes the tab is in `last`, and the next one is loaded in the other window
      const [last, next] = how === 'one window' ? [A, B] : [B, A]
      if (last === B) {
        await h.run(B, 'tab.activate', { id })
        await h.shows(B, `${site}/page`)
        await h.run(B, 'tab.navigate', { itemId: id, url: `${site}/page?2` })
        await h.shows(B, `${site}/page?2`)
        await until(async () => (await h.item()).url === `${site}/page?2`, 'the address kept')
      }
      await until(async () => (await h.item()).title === 'named', 'the title')
      if (limit) for (const w of [A, B]) for (let i = 0; i < 3; i++) await h.run(w, 'tab.new', { url: `${site}/page?other${i}` })
      else await h.run(last, 'tab.close', { id })
      await until(async () => (await h.t.state()).windows.every((w) => !w.loaded.includes(id)), 'the pages to go')
      assert.equal((await h.item()).title, 'named')
      untitled = true
      const { url } = await h.item()
      await h.run(next, 'tab.activate', { id })
      await h.shows(next, url)
      await h.settled(next)
      titles[how] = (await h.item()).title
    } finally {
      await h.t.close()
    }
  }
  console.log('the title kept:', JSON.stringify(titles))
  assert.deepEqual(titles, { 'one window': 'named', unloaded: 'named', 'over the limit': 'named' })
})

await part('S5', 'the window that writes leaves the page the icon came from', async () => {
  const dir = fs.realpathSync(tmpDir('swyr-winicons2-'))
  const [one, two] = ['one', 'two'].map((name) => {
    const file = path.join(dir, `${name}.html`)
    fs.writeFileSync(file, `<!doctype html><title>${name}</title><p>${name}</p>`)
    return pathToFileURL(file).href
  })
  const ICON = 'data:image/svg+xml,' + encodeURIComponent(svg('red'))
  const wrong = []
  for (const [to, then] of [['about:blank', 'the first window closes'], [two, 'the first window closes'], [two, 'a new window']]) {
    const name = `${to.replace(/.*\//, '')}, ${then}`
    untitled = false
    const h = await start(one)
    try {
      const { A, id } = h
      const B = await h.newWindow()
      await h.run(B, 'tab.activate', { id })
      await h.shows(B, one)
      await h.run(A, 'tab.activate', { id })
      await h.js(A, `document.head.insertAdjacentHTML('beforeend', '<link rel="icon">'); document.querySelector('link').href = ${JSON.stringify(ICON)}; 1`)
      await until(async () => String(await h.kept()) === String([one, ICON, '']), 'the kept icon')
      await h.icon(B, ICON, 'the second window at the start')
      await h.run(A, 'tab.navigate', { itemId: id, url: to })
      await h.shows(A, to)
      await until(async () => (await h.item()).url === to, 'the address kept')
      await h.settled(B)
      await h.icon(B, ICON, `${name}: the second window`).catch((err) => wrong.push(err.message))
      if (then === 'a new window') {
        const C = await h.newWindow()
        await h.run(C, 'tab.activate', { id })
        await h.shows(C, to)
        await h.settled(C)
        await h.icon(C, 'default', `${name}: that window`).catch((err) => wrong.push(err.message))
      } else {
        await h.close(A)
        let seen
        await until(async () => String((seen = await h.kept())) === String([one, ICON, '']), 'the takeover', 5000).catch(() => wrong.push(`${name}: the tab keeps ${JSON.stringify(seen).slice(0, 200)}`))
        await h.icon(B, ICON, `${name}: the second window, writing`).catch((err) => wrong.push(err.message))
      }
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('S6', 'many icon changes at once', async () => {
  untitled = false
  const h = await start(`${site}/page`)
  try {
    const { A, id } = h
    const B = await h.newWindow()
    await h.run(B, 'tab.activate', { id })
    await h.shows(B, `${site}/page`)
    for (const w of [A, B]) await h.icon(w, `${site}/icon.svg`, 'at the start')
    const { sent, quiet } = await h.sends([A, B])
    const before = await quiet()
    // the engine's event, sent by the test; the answer is the error it met
    const icons = (names) =>
      h.ev(({ BaseWindow }, [i, urls]) => {
        const page = BaseWindow.fromId(i).contentView.children[1].webContents
        try {
          for (const url of urls) page.emit('page-favicon-updated', {}, [url])
        } catch (err) {
          return err.message
        }
        return null
      }, [A, names.map((n) => `${site}/${n}.svg`)])
    const wrong = []
    assert.equal(await icons(Array.from({ length: 50 }, (_, i) => `many${i}`)), null)
    await h.icon(A, `${site}/many49.svg`, 'after many changes')
    const [a, b] = (await quiet()).map((n, i) => n - before[i])
    console.log(`50 changes, sent ${a} times to its window, ${b} to the other`)
    if (a > 5) wrong.push(`50 changes were sent ${a} times`)
    if (b) wrong.push(`the other window was sent the state ${b} times`)
    // the next send of the state to that window fails
    await h.ev(({ BaseWindow }, i) => {
      const shell = BaseWindow.fromId(i).contentView.children[0].webContents
      const send = shell.send
      globalThis.__failed = 0
      shell.send = function (channel, ...args) {
        if (channel === 'swyr:state' && !globalThis.__failed++) throw new Error('a send that fails')
        return send.call(this, channel, ...args)
      }
    }, A)
    const met = await icons(['fails'])
    if (met) wrong.push(`the page's event met: ${met}`)
    await until(() => h.ev(() => globalThis.__failed), 'the send that fails')
    await icons(['last'])
    await h.icon(A, `${site}/last.svg`, 'after a send that failed')
    assert.deepEqual(wrong, [])
    assert.equal((await sent())[1], before[1])
    assert.deepEqual(await h.kept(), [`${site}/page`, `${site}/icon.svg`, new URL(site).host], 'an icon was kept for the tab')
  } finally {
    await h.t.close()
  }
})

await part('S7', 'the file: page that names the icon changes its query', async () => {
  const file = path.join(fs.realpathSync(tmpDir('swyr-winicons2-')), 'one.html')
  fs.writeFileSync(file, '<!doctype html><title>one</title><p>one</p>')
  const one = pathToFileURL(file).href
  const ICON = 'data:image/svg+xml,' + encodeURIComponent(svg('red'))
  const h = await start(one)
  try {
    const { A, id } = h
    await h.js(A, `document.head.insertAdjacentHTML('beforeend', '<link rel="icon">'); document.querySelector('link').href = ${JSON.stringify(ICON)}; 1`)
    await until(async () => String(await h.kept()) === String([one, ICON, '']), 'the kept icon')
    await h.js(A, `history.pushState(null, '', '?q'); 1`)
    await until(async () => String(await h.kept()) === String([`${one}?q`, ICON, '']), 'the address kept')
    const wrong = []
    const B = await h.newWindow()
    await h.run(B, 'tab.activate', { id })
    await h.shows(B, `${one}?q`)
    await h.settled(B)
    await h.icon(B, ICON, 'the second window').catch((err) => wrong.push(err.message))
    const seen = await h.kept()
    if (String(seen) !== String([`${one}?q`, ICON, ''])) wrong.push(`the tab keeps ${JSON.stringify(seen).slice(0, 200)}`)
    assert.deepEqual(wrong, [])
  } finally {
    await h.t.close()
  }
})

await part('S8', 'a page that does not write moves on from the page that named its icon', async () => {
  const dir = fs.realpathSync(tmpDir('swyr-winicons2-'))
  const [one, two] = ['one', 'two'].map((name) => {
    const file = path.join(dir, `${name}.html`)
    fs.writeFileSync(file, `<!doctype html><title>${name}</title><p>${name}</p>`)
    return pathToFileURL(file).href
  })
  const [RED, GREEN] = ['red', 'green'].map((c) => 'data:image/svg+xml,' + encodeURIComponent(svg(c)))
  const name = (icon) => `document.head.insertAdjacentHTML('beforeend', '<link rel="icon">'); document.querySelector('link').href = ${JSON.stringify(icon)}; 1`
  const wrong = []
  for (const to of [two, 'about:blank']) {
    const at = to.replace(/.*\//, '')
    const h = await start(one)
    try {
      const { A, id } = h
      const B = await h.newWindow()
      await h.run(B, 'tab.activate', { id })
      await h.shows(B, one)
      // the first window writes the tab from here on
      await h.run(A, 'tab.activate', { id })
      await h.js(A, name(RED))
      await until(async () => String(await h.kept()) === String([one, RED, '']), 'the kept icon')
      await h.js(B, name(GREEN))
      await h.icon(B, GREEN, 'the second window at the start')
      const go = async (url) => {
        await h.js(B, `setTimeout(() => (location.href = ${JSON.stringify(url)}), 0); 1`)
        await h.shows(B, url)
        await h.settled(B)
      }
      // the same file with another query, loaded anew, keeps the icon it named
      await go(`${one}?2`)
      await h.icon(B, GREEN, 'the same file').catch((err) => wrong.push(err.message))
      await go(to)
      await h.icon(B, 'default', at).catch((err) => wrong.push(err.message))
      assert.deepEqual(await h.kept(), [one, RED, ''], 'the second window wrote the tab')
      if (to === two) {
        await go(one)
        await h.icon(B, RED, 'back at the first file').catch((err) => wrong.push(err.message))
        await go(two)
      }
      await h.close(A)
      let seen
      await until(async () => String((seen = await h.kept())) === String([to, null, null]), 'the takeover', 5000).catch(() => wrong.push(`${at}: the tab keeps ${JSON.stringify(seen).slice(0, 200)}`))
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

/** what a window shows for the tab in front: the address bar, the row's name and icon, Cmd+L's address, Copy URL's */
const shownIn = async (h, w) => {
  const bar = () => h.ev((_e, i) => globalThis.__swyr.shellEvalIn(i, `document.querySelector('[data-testid=url-field]')?.title ?? ''`), w)
  const name = () => h.ev((_e, [i, id]) => globalThis.__swyr.shellEvalIn(i, `document.querySelector('[data-item-id="${id}"] [data-row-label]')?.textContent ?? ''`), [w, h.id])
  // (the clipboard is the whole Mac's: the text stays in the app)
  const copied = async (command, payload) => {
    await h.ev(({ clipboard }) => {
      globalThis.__copied = null
      clipboard.writeText = (text) => void (globalThis.__copied = text)
    })
    await h.run(w, command, payload)
    return h.ev(() => globalThis.__copied)
  }
  const out = { bar: await bar(), name: await name(), icon: await h.row(w), copy: await copied('page.copyUrl'), rowCopy: await copied('item.copyUrl', { itemId: h.id }) }
  await h.run(w, 'commandbar.open', { mode: 'current' })
  out.edit = (await h.t.state()).windows.find((x) => x.id === w).overlay.query
  await h.run(w, 'commandbar.close')
  return out
}
/** the page on screen in a window: what it shows, and whether it loads */
const pageIn = (h, w) =>
  h.ev(({ BaseWindow }, i) => {
    const wc = BaseWindow.fromId(i).contentView.children[1].webContents
    return { at: wc.mainFrame.url, loading: wc.isLoading() }
  }, w)

await part('S9', 'a page that never finishes loading', async () => {
  ;[hold, untitled] = [false, false]
  const other = site.replace('127.0.0.1', 'localhost')
  const wrong = []
  const check = async (h, w, at, why) => {
    const { icon, name, ...addresses } = await shownIn(h, w)
    for (const [what, seen] of Object.entries(addresses)) if (seen !== at) wrong.push(`${why}: ${what} is ${seen}, not ${at}`)
    if (!name.startsWith(new URL(at).pathname)) wrong.push(`${why}: the row is named ${name}`)
    // (the icon of a page is told once it is loaded)
    if (icon !== 'default' && !icon.startsWith(new URL(at).origin)) wrong.push(`${why}: the row's icon is ${icon}`)
  }
  for (const first of ['page', 'slow1']) {
    const h = await start(`${site}/${first}`)
    try {
      const { A, id } = h
      const B = await h.newWindow()
      await h.run(B, 'tab.activate', { id })
      await h.shows(B, `${site}/${first}`)
      if (first === 'page') {
        await h.js(B, `setTimeout(() => (location.href = ${JSON.stringify(`${other}/slow2`)}), 0); 1`)
        await until(async () => (await pageIn(h, B)).at === `${other}/slow2`, 'the page of window 2')
        await h.run(A, 'tab.activate', { id })
        await until(async () => String(await h.kept()) === String([`${site}/page`, `${site}/icon.svg`, new URL(site).host]), 'the tab to follow window 1')
        await h.run(B, 'tab.activate', { id })
        await sleep(500)
        assert.deepEqual(await pageIn(h, B), { at: `${other}/slow2`, loading: true })
        await check(h, B, `${other}/slow2`, 'window 2, selected again')
        assert.deepEqual((await h.kept())[0], `${site}/page`, 'the address kept for the tab')
      } else {
        // (the engine holds a script for a page that loads, so window 2 is sent on by its command)
        await h.run(B, 'tab.navigate', { itemId: id, url: `${other}/slow2` })
        await until(async () => (await pageIn(h, B)).at === `${other}/slow2`, 'the next page of window 2')
        await until(async () => (await h.item()).title === '/slow2', 'the title kept')
        await h.close(B)
        await sleep(500)
        assert.deepEqual(await pageIn(h, A), { at: `${site}/slow1`, loading: true })
        await check(h, A, `${site}/slow1`, 'window 1, after window 2 closed')
      }
    } finally {
      await h.t.close()
    }
  }
  assert.deepEqual(wrong, [])
})

await part('S10', 'a page on its way', async () => {
  ;[hold, untitled] = [false, false]
  const wrong = []
  const h = await start(`${site}/page?one`)
  try {
    const { A, id } = h
    const check = async (w, at, why) => {
      const { bar, copy, rowCopy, edit } = await shownIn(h, w)
      for (const [what, seen] of Object.entries({ bar, copy, rowCopy, edit })) if (seen !== at) wrong.push(`${why}: ${what} is ${seen}, not ${at}`)
    }
    const B = await h.newWindow()
    // window 2 asks for the tab's page, and window 1 moves on before the answer
    hold = true
    await h.run(B, 'tab.activate', { id })
    await until(() => held.length === 1, 'the request of window 2')
    hold = false
    await h.run(A, 'tab.navigate', { itemId: id, url: `${site}/page?two` })
    await h.shows(A, `${site}/page?two`)
    await until(async () => (await h.item()).url === `${site}/page?two`, 'the address kept')
    await sleep(300)
    await check(B, `${site}/page?one`, 'window 2 before its first page')
    await check(A, `${site}/page?two`, 'window 1')
    held.shift().end('<!doctype html><title>first</title>first')
    await until(async () => (await pageIn(h, B)).loading === false, 'the first page of window 2')
    await check(B, `${site}/page?one`, 'window 2 at its first page')
    // window 2 is sent on, and window 1 selected before the answer
    hold = true
    await h.run(B, 'tab.navigate', { itemId: id, url: `${site}/page?three` })
    await until(() => held.length === 1, 'the next request of window 2')
    await check(B, `${site}/page?three`, 'window 2 on its way')
    await h.run(A, 'tab.activate', { id })
    await until(async () => (await h.item()).url === `${site}/page?two`, 'the tab to follow window 1')
    await check(B, `${site}/page?three`, 'window 2 on its way, window 1 selected')
    await check(A, `${site}/page?two`, 'window 1, selected')
    await h.run(B, 'tab.stop')
    await until(async () => (await pageIn(h, B)).loading === false, 'the stop')
    await sleep(300)
    await check(B, `${site}/page?one`, 'window 2 after a stop')
  } finally {
    hold = false
    for (const r of held.splice(0)) r.destroy()
    await h.t.close()
  }
  assert.deepEqual(wrong, [])
})

server.closeAllConnections()
server.close()
if (failed.length) {
  console.log(`win-icons2: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('win-icons2: all parts passed')
