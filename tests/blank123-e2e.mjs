// Tabs on pages that are not web pages (swyr:// and chrome-extension://) end on a page that says what happened, with a
// working button to load them again, instead of staying blank. Hidden launch with a temporary profile, local pages only.
//   B1  a swyr page (a note) that hangs and gets Close Page
//   B2  an extension page that hangs and gets Close Page
//   B3  an extension page that crashes again and again; and its error page, when that crashes too, is loaded again no
//       sooner than 10 s after the last time
//   B4  a new tab page whose load fails (the test answers swyr:// itself meanwhile, with a failure for that page)
//   B5  an extension page whose load fails (its file is away)
//   B6  a web page gets no such page: not for an extension page it may not open (nor when that entry is reloaded, or
//       gone forward to, by the page or by the person), and not by naming swyr's error page; and an error page address made by hand loads nothing: in a
//       fresh tab, in one that has an error page for another address, and after the tab's own error page is gone
//   B7  Go back on the HTTPS-first notice of a tab with no history opens the new tab page
//   B8  another window that holds a handle to the tab loads nothing by sending it to the address its error page is about
//       (the real handle reaches nothing, as the engine cuts it; the request itself is SIMULATED: the test emits the
//       will-navigate event such a request would make)
//   B9  an error page that hangs and gets Close Page ends on an error page for the same address
//   B11 the button of a page made by hand does nothing when it names a swyr or extension page in another spelling
//       (swyr://SETTINGS, swyr://%73ettings, an extension address in capitals); and the error page itself goes to no such
//       page by address
//   B10 the wait of a crashed error page is over when the tab went on to another page
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('blank123', 9)
const failures = []
const opened = []
async function part(name, fn) {
  console.log('blank123:', name)
  try {
    await fn()
    console.log('blank123: PASS', name)
  } catch (err) {
    console.log('blank123: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
  // each part begins with no page of another one: a page left hung or dead is ended first, so its tab closes at once
  for (const { itemId, wcId } of opened.splice(0)) {
    await ev(({ webContents }, i) => void webContents.fromId(i)?.forcefullyCrashRenderer(), wcId)
    await t.dispatch('tab.close', { id: itemId, force: true })
  }
}

// nothing leaves this machine: every name is 127.0.0.1 for this app, and words in the address field search a local page
process.env.SWYR_TEST_HOST_RULES = 'MAP * 127.0.0.1'
const extDir = path.join(tmpDir('swyr-blank123-'), 'ext')
fs.cpSync(path.join(repo, 'tests/fixtures/ext4/plain'), extDir, { recursive: true })
// its page is its options page: swyr opens that one in a tab (tab.new takes an extension address for words to search for)
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'))
fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ ...manifest, options_ui: { page: 'page.html', open_in_tab: true } }))
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>web</title><p>web page</p>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
// stands in for port 443 and speaks no TLS, so the HTTPS-first try of a public name fails there
const noTls = http.createServer((_req, res) => res.end())
await new Promise((r) => noTls.listen(0, '127.0.0.1', r))
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${server.address().port}:${noTls.address().port}`
const WEB = `http://127.0.0.1:${server.address().port}/`

const t = await launch({})
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const js = (id, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i).executeJavaScript(c, true), [id, code])
/** what a page shows: its address ('loading' while it loads), 'crashed' or 'gone' */
const look = (id) =>
  ev(({ webContents }, i) => {
    const c = webContents.fromId(i)
    return c && !c.isDestroyed() ? (c.isCrashed() ? 'crashed' : c.isLoading() ? 'loading' : c.getURL()) : 'gone'
  }, id)
async function until(fn, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await fn()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`${label} within ${ms} ms (last: ${JSON.stringify(v)})`)
}
const bare = (u) => String(u).replace(/\/$/, '')
const shows = (id, url, label, ms) => until(() => look(id), (u) => bare(u) === bare(url), label, ms)
const itemUrl = async (id) => (await t.state()).items.find((i) => i.id === id)?.url
/** the page of the tab in front, -1 while there is none */
const inFront = () => ev(() => globalThis.__swyr.processInventory().contents.find((c) => c.attached && / tab /.test(c.owner))?.id ?? -1)
/** opens an address (a local web page, a swyr page or the extension's page) in a new tab in front; `loaded`: waits until it shows it */
async function open(url, loaded = true) {
  assert.match(url, /^(http:\/\/127\.0\.0\.1|swyr:|chrome-extension:)/)
  const before = await inFront()
  if (url.startsWith('chrome-extension:')) {
    const now = (await t.state()).windows[0].activeItemId
    await t.dispatch('extensions.openOptions', { id: new URL(url).host })
    await t.waitFor((s) => s.windows[0].activeItemId !== now, 'the tab of the extension page')
  } else await t.dispatch('tab.new', { url })
  const itemId = (await t.state()).windows[0].activeItemId
  const wcId = await until(inFront, (id) => id >= 0 && id !== before, 'the page of the new tab')
  opened.push({ itemId, wcId })
  if (loaded) await shows(wcId, url, url + ' loaded')
  return { itemId, wcId }
}
/** the error page for `url` is on screen in the tab, says `text`, and the tab keeps the address `url` */
async function errorShown({ itemId, wcId }, url, text) {
  const at = await until(() => look(wcId), (u) => u.startsWith('swyr://error'), 'a page that says what happened', 8000)
  assert.equal(bare(new URL(at).searchParams.get('url')), bare(url), 'the address the error page is about')
  await until(() => js(wcId, 'document.body.innerText').catch(() => ''), (s) => text.test(s), 'the words ' + text)
  assert.equal(bare(await itemUrl(itemId)), bare(url), 'the address the tab keeps')
}
const press = (wcId) => js(wcId, `(() => { const b = [...document.querySelectorAll('button')].find((x) => /Reload|Retry/.test(x.textContent)); b.click(); return b.textContent.trim() })()`)
/** the error page's button loads the page again, and the error page leaves the tab's history */
async function buttonLoads({ itemId, wcId }, url, label) {
  assert.equal(await press(wcId), label, 'the words on the button')
  await shows(wcId, url, 'the page back after the button')
  await sleep(200)
  const entries = await ev(({ webContents }, i) => webContents.fromId(i).navigationHistory.getAllEntries().map((e) => e.url), wcId)
  assert.ok(!entries.some((u) => u.startsWith('swyr://error')), 'the error page stayed in the history: ' + entries.join(' '))
  assert.equal(bare(await itemUrl(itemId)), bare(url), 'the address the tab keeps after the button')
}
/** ends a page's process and answers once the app was told of it */
const crash = (id) =>
  ev(({ webContents }, i) => {
    const wc = webContents.fromId(i)
    return new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error('no word of the crash within 10 s')), 10000)
      wc.once('render-process-gone', () => {
        clearTimeout(limit)
        resolve(true)
      })
      wc.forcefullyCrashRenderer()
    })
  }, id)
const overlay = (code) => ev(({ webContents }, c) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://overlay')).executeJavaScript(c, true), code)
/** makes a page loop for good, reports the hang as the engine's hang monitor does (it watches only pages on screen), and presses Close Page */
async function hangAndClose(wcId) {
  await js(wcId, 'setTimeout(() => { for (;;); }, 50); 1')
  await sleep(300)
  await ev(({ webContents }, i) => webContents.fromId(i).emit('unresponsive'), wcId)
  const dialog = async () => (await t.state()).windows[0].overlay?.dialog
  await until(dialog, (d) => d === 'pageHung', 'the not responding sheet')
  assert.match(await overlay(`document.querySelector('[role="dialog"]').innerText`), /This page is not responding/)
  await sleep(800)
  await until(async () => {
    await overlay(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'Close Page')?.click(); 1`)
    return dialog()
  }, (d) => d !== 'pageHung', 'Close Page closed the sheet')
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { searchEngine: WEB + 'search?q=%s' })
  assert.equal((await t.state()).settings.searchEngine, WEB + 'search?q=%s')
  await t.dispatch('tab.new', { url: WEB })
  const extId = (await t.dispatch('extensions.loadUnpacked', { path: extDir }))?.id
  assert.match(String(extId), /^[a-p]{32}$/, 'the extension loaded')
  const PAGE = `chrome-extension://${extId}/page.html`

  await part('B1 a note page that hangs and gets Close Page says so, and Reload brings it back', async () => {
    const before = await inFront()
    const itemId = await t.dispatch('note.new', {})
    const wcId = await until(inFront, (id) => id >= 0 && id !== before, 'the page of the note')
    opened.push({ itemId, wcId })
    const url = await itemUrl(itemId)
    assert.match(url, /^swyr:\/\/note\//)
    await shows(wcId, url, 'the note loaded')
    await hangAndClose(wcId)
    await errorShown({ itemId, wcId }, url, /stopped responding/)
    await buttonLoads({ itemId, wcId }, url, 'Reload')
    // a crash later on is a crash: the page comes back by itself
    await crash(wcId)
    await until(() => look(wcId), (u) => bare(u) === bare(url) || u.startsWith('swyr://error'), 'the tab after a later crash')
    await sleep(500)
    assert.equal(bare(await look(wcId)), bare(url), 'the note did not come back by itself after a later crash')
  })

  await part('B2 an extension page that hangs and gets Close Page says so, and Reload brings it back', async () => {
    const tab = await open(PAGE)
    await hangAndClose(tab.wcId)
    await errorShown(tab, PAGE, /stopped responding/)
    await buttonLoads(tab, PAGE, 'Reload')
  })

  await part('B3 an extension page that keeps crashing says so, without a reload loop, and Reload brings it back', async () => {
    const tab = await open(PAGE)
    for (let i = 0; i < 3; i++) {
      await crash(tab.wcId)
      await shows(tab.wcId, PAGE, `the page back after crash ${i + 1}`)
    }
    await crash(tab.wcId)
    await errorShown(tab, PAGE, /keeps crashing/)
    const shownAt = Date.now()
    // its error page crashes too: it comes back, but not at once
    await crash(tab.wcId)
    await sleep(3000)
    assert.equal(await look(tab.wcId), 'crashed', 'the crashed error page was loaded again at once')
    await until(() => look(tab.wcId), (u) => u.startsWith('swyr://error') || u === PAGE, 'the tab back after its error page crashed', 15000)
    console.log('blank123: B3 back', Date.now() - shownAt, 'ms after the error page was first there')
    await errorShown(tab, PAGE, /keeps crashing/)
    await buttonLoads(tab, PAGE, 'Reload')
  })

  await part('B4 a new tab page whose load fails says so, and the button loads it once it can', async () => {
    const itemUrlWanted = 'swyr://newtab'
    const before = await inFront()
    // the app's own pages answered from the built files, as the app does, except the new tab page
    await ev(({ webContents, net }, [i, root]) => {
      const ses = webContents.fromId(i).session
      // the query of the new tab page that fails; null: none does
      globalThis.__blank123 = { fail: '' }
      ses.protocol.unhandle('swyr')
      ses.protocol.handle('swyr', async (req) => {
        const u = new URL(req.url)
        const page = u.pathname === '/' || u.pathname === ''
        if (page && u.host === 'newtab' && u.search === globalThis.__blank123.fail) throw new Error('no page')
        const res = await net.fetch('file://' + encodeURI(root + (page ? `/pages/${u.host}/index.html` : u.pathname)))
        return page ? new Response(res.body, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : res
      })
    }, [before, path.join(repo, 'out/renderer')])
    // the first one uses the blank page kept ready; its load fails like any other
    const tab = await open(itemUrlWanted, false)
    await errorShown(tab, itemUrlWanted, /can't open this page/)
    await press(tab.wcId)
    await sleep(500)
    await errorShown(tab, itemUrlWanted, /can't open this page/)
    await ev(() => void (globalThis.__blank123.fail = null))
    await buttonLoads(tab, itemUrlWanted, 'Retry')
  })

  await part('B5 an extension page whose load fails says so, and the button loads it once it can', async () => {
    const file = path.join(extDir, 'page.html')
    fs.renameSync(file, file + '.away')
    let tab
    try {
      tab = await open(PAGE, false)
      await errorShown(tab, PAGE, /extension/)
    } finally {
      fs.renameSync(file + '.away', file)
    }
    await buttonLoads(tab, PAGE, 'Retry')
  })

  await part('B6 a web page reaches no error page of this kind, and a named address is not loaded from one', async () => {
    const tab = await open(WEB)
    const failed = () => ev(() => globalThis.__blank123fails)
    await ev(({ webContents }, i) => {
      globalThis.__blank123fails = []
      webContents.fromId(i).on('did-fail-load', (_e, code, _d, url) => globalThis.__blank123fails.push([code, url]))
    }, tab.wcId)
    await js(tab.wcId, `location.href = ${JSON.stringify(PAGE)}; 1`)
    await until(failed, (l) => l.some(([, u]) => u === PAGE), 'the engine refused the extension page')
    await sleep(1000)
    const now = await look(tab.wcId)
    console.log('blank123: B6 after the refused extension page:', now, JSON.stringify(await failed()))
    assert.ok(!now.startsWith('swyr://error'), 'a web page brought up the error page: ' + now)

    const tab2 = await open(WEB + 'two')
    await js(tab2.wcId, `location.href = ${JSON.stringify('swyr://error?code=2&name=x&url=' + encodeURIComponent(PAGE))}; 1`)
    await sleep(800)
    assert.equal(await look(tab2.wcId), WEB + 'two', 'a web page opened the error page')

    for (const target of [PAGE, 'swyr://settings']) {
      await ev(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u).catch(() => undefined), [tab2.wcId, 'swyr://error?code=2&name=x&url=' + encodeURIComponent(target)])
      await until(() => js(tab2.wcId, 'document.querySelectorAll("button").length').catch(() => 0), (n) => n > 0, 'the error page')
      await press(tab2.wcId)
      await sleep(800)
      assert.ok((await look(tab2.wcId)).startsWith('swyr://error'), `the button loaded ${target}, which is not the tab's address`)
    }
  })

  /** a web tab whose page sent it to an extension address the engine refused; that address stays as the tab's last entry */
  const REFUSED = PAGE + '?from=web'
  async function refusedTab() {
    const tab = await open(WEB)
    await js(tab.wcId, `location.href = ${JSON.stringify(REFUSED)}; 1`)
    await until(() => ev(({ webContents }, i) => webContents.fromId(i).navigationHistory.getAllEntries().map((e) => e.url), tab.wcId), (l) => l.at(-1) === REFUSED, 'the entry of the refused address')
    await sleep(500)
    return tab
  }
  /** neither an error page nor the extension's page is there; an error page's button is pressed first, to say what it does */
  async function nothingCame({ itemId, wcId }) {
    await sleep(1500)
    const at = await look(wcId)
    let after = ''
    if (at.startsWith('swyr://error')) {
      await until(() => js(wcId, 'document.querySelectorAll("button").length').catch(() => 0), (n) => n > 0, 'the error page')
      await press(wcId)
      await sleep(1000)
      after = `; its button led to ${await look(wcId)}`
    }
    assert.ok(!at.startsWith('swyr://error'), `the refused address got an error page: ${at}${after}`)
    const origin = await js(wcId, 'location.href').catch(() => 'no script runs')
    console.log('blank123: tab at', at, 'document', origin)
    assert.ok(!origin.startsWith('chrome-extension:'), 'the refused page loaded: ' + origin)
    assert.notEqual(await itemUrl(itemId), REFUSED, 'the tab keeps the refused address as its own')
  }

  await part('B6a Reload on the entry of a refused extension page brings no error page and loads nothing', async () => {
    const tab = await refusedTab()
    await t.dispatch('tab.reload', { id: tab.itemId })
    await nothingCame(tab)
  })

  await part('B6b history.forward onto the entry of a refused extension page brings no error page and loads nothing', async () => {
    const tab = await refusedTab()
    await ev(({ webContents }, i) => webContents.fromId(i).navigationHistory.goBack(), tab.wcId)
    await shows(tab.wcId, WEB, 'back on the web page')
    await js(tab.wcId, 'history.forward(); 1')
    await nothingCame(tab)
  })

  await part('B6e Forward, pressed by the person, onto that entry brings no error page and loads nothing', async () => {
    const tab = await refusedTab()
    await t.dispatch('tab.back', { id: tab.itemId })
    await shows(tab.wcId, WEB, 'back on the web page')
    await t.dispatch('tab.forward', { id: tab.itemId })
    await nothingCame(tab)
  })

  /** an error page address made by hand, loaded in the tab, and its button pressed */
  async function byHand({ wcId }, target) {
    await ev(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u).catch(() => undefined), [wcId, 'swyr://error?code=2&name=hand&url=' + encodeURIComponent(target)])
    await until(() => js(wcId, `location.search.includes('name=hand') ? document.querySelectorAll('button').length : 0`).catch(() => 0), (n) => n > 0, 'the page made by hand')
    await press(wcId)
    await sleep(1000)
    const at = await look(wcId)
    assert.ok(at.startsWith('swyr://error') && at.includes('name=hand'), `the button of the page made by hand led to ${at}`)
  }
  const file = path.join(extDir, 'page.html')

  await part('B6c a tab with an error page for one address loads no other one from a page made by hand', async () => {
    fs.renameSync(file, file + '.away')
    let tab
    try {
      tab = await open(PAGE, false)
      await errorShown(tab, PAGE, /extension/)
    } finally {
      fs.renameSync(file + '.away', file)
    }
    for (const other of [PAGE + '?other', 'swyr://settings']) await byHand(tab, other)
    // the tab gets an error page for a second address: the first one is no longer the one its button may load
    const second = 'swyr://newtab/?second'
    await ev(() => void (globalThis.__blank123.fail = '?second'))
    await t.dispatch('tab.navigate', { url: second })
    await errorShown(tab, second, /can't open this page/)
    await ev(() => void (globalThis.__blank123.fail = null))
    await byHand(tab, PAGE)
  })

  await part('B6d once the page is back, an error page address made by hand loads it no more', async () => {
    fs.renameSync(file, file + '.away')
    let tab
    try {
      tab = await open(PAGE, false)
      await errorShown(tab, PAGE, /extension/)
    } finally {
      fs.renameSync(file + '.away', file)
    }
    await buttonLoads(tab, PAGE, 'Retry')
    await byHand(tab, PAGE)
  })

  for (const [step, target] of [
    ['B11a', 'swyr://SETTINGS'],
    ['B11b', 'swyr://%73ettings'],
    ['B11c', PAGE.replace(extId, extId.toUpperCase())]
  ]) {
    await part(`${step} the button of a page made by hand naming ${target.startsWith('swyr') ? target : 'an extension address in capitals'} does nothing`, async () => {
      const tab = await open(WEB)
      await byHand(tab, target)
    })
  }

  await part('B11d the error page itself goes to no swyr page by address', async () => {
    const tab = await open(WEB)
    await byHand(tab, WEB)
      .catch((err) => assert.match(String(err), /led to http/, 'the button of a page about a web address loads it'))
    for (const target of ['swyr://settings', 'swyr://newtab', PAGE]) {
      await ev(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u).catch(() => undefined), [tab.wcId, 'swyr://error?code=2&name=hand&url=' + encodeURIComponent(WEB)])
      await until(() => js(tab.wcId, `location.search.includes('name=hand') ? document.querySelectorAll('button').length : 0`).catch(() => 0), (n) => n > 0, 'the page made by hand')
      await js(tab.wcId, `location.href = ${JSON.stringify(target)}; 1`)
      await sleep(800)
      assert.ok((await look(tab.wcId)).startsWith('swyr://error'), `the error page went to ${await look(tab.wcId)}`)
    }
  })

  await part('B7 Go back on the HTTPS-first notice with no history opens the new tab page', async () => {
    const before = await inFront()
    await t.dispatch('tab.new', { url: `http://notls.example.com:${server.address().port}/` })
    const itemId = (await t.state()).windows[0].activeItemId
    const wcId = await until(inFront, (id) => id >= 0 && id !== before, 'the page of the new tab')
    opened.push({ itemId, wcId })
    await until(() => js(wcId, `document.querySelectorAll('[data-testid=https-first-back]').length`).catch(() => 0), (n) => n === 1, 'the notice')
    // the notice as a tab's only page: the entries behind it are taken away, and it loads once more to count them anew
    await ev(({ webContents }, i) => {
      webContents.fromId(i).navigationHistory.clear()
      webContents.fromId(i).reload()
    }, wcId)
    await until(() => js(wcId, `document.querySelector('[data-testid=https-first-back]') ? history.length : 0`).catch(() => 0), (n) => n === 1, 'the notice with no history')
    await js(wcId, `document.querySelector('[data-testid=https-first-back]').click(); 1`)
    await shows(wcId, 'swyr://newtab', 'the new tab page after Go back', 5000)
    await sleep(200)
    const entries = await ev(({ webContents }, i) => webContents.fromId(i).navigationHistory.getAllEntries().map((e) => e.url), wcId)
    assert.deepEqual(entries.map(bare), ['swyr://newtab'], 'the notice left the history')
  })

  await part('B8 a window with a handle to the tab cannot use the button of its error page', async () => {
    const target = 'swyr://newtab/?child'
    const opener = await open(WEB)
    await t.dispatch('siteSettings.setPermission', { origin: WEB.slice(0, -1), permission: 'popups', value: 'allow' })
    await js(opener.wcId, `window.child = window.open(${JSON.stringify(WEB + 'child')}); 1`)
    const wcId = await until(inFront, (id) => id >= 0 && id !== opener.wcId, 'the child tab')
    const tab = { itemId: (await t.state()).windows[0].activeItemId, wcId }
    opened.push(tab)
    await shows(wcId, WEB + 'child', 'the child loaded')
    await ev(() => void (globalThis.__blank123.fail = '?child'))
    await t.dispatch('tab.navigate', { url: target })
    await errorShown(tab, target, /can't open this page/)
    await ev(({ webContents }, i) => {
      globalThis.__blank123.fail = null
      globalThis.__blank123.begun = []
      webContents.fromId(i).on('did-start-navigation', (d) => globalThis.__blank123.begun.push(d.url))
    }, wcId)
    const nothingLoaded = async (label) => {
      await sleep(1200)
      const begun = await ev(() => globalThis.__blank123.begun)
      const at = await look(wcId)
      console.log('blank123: B8', label, 'begun in the tab:', JSON.stringify(begun), 'at', at)
      assert.ok(at.startsWith('swyr://error'), `${label} loaded ${at}`)
    }
    await js(opener.wcId, `window.child.location.href = ${JSON.stringify(target)}; 1`)
    await nothingLoaded('the handle')
    // this engine cuts the handle when the error page comes (nothing begins above), so the request a handle would make is
    // SIMULATED: the test emits will-navigate itself, from the other window's frame, and from a frame that is gone
    // both for the address and for what the button itself asks for
    for (const [from, asked] of [[opener.wcId, target], [null, target], [opener.wcId, 'swyr://error/reload'], [null, 'swyr://error/reload']]) {
      const prevented = await ev(({ webContents }, [i, by, url]) => {
        const wc = webContents.fromId(i)
        const e = { url, isMainFrame: true, isSameDocument: false, frame: wc.mainFrame, initiator: by === null ? null : webContents.fromId(by).mainFrame, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
        wc.emit('will-navigate', e, url)
        return e.defaultPrevented
      }, [wcId, from, asked])
      // this holds whoever asked. What tests the rule about the sender is the check after it that nothing loaded, for
      // swyr://error/reload: asked by the error page's own frame, main would load the page now
      assert.ok(prevented, 'the request goes nowhere by itself')
      await nothingLoaded(from === null ? 'a simulated request from a frame that is gone' : 'a simulated request from the frame of another window')
    }
    await buttonLoads(tab, target, 'Retry')
  })

  await part('B9 an error page that hangs and gets Close Page ends on an error page for the same address', async () => {
    fs.renameSync(file, file + '.away')
    let tab
    try {
      tab = await open(PAGE, false)
      await errorShown(tab, PAGE, /extension/)
    } finally {
      fs.renameSync(file + '.away', file)
    }
    await hangAndClose(tab.wcId)
    await errorShown(tab, PAGE, /stopped responding/)
    await ev(({ webContents }, i) => {
      globalThis.__blank123.commits = 0
      webContents.fromId(i).on('did-navigate', () => globalThis.__blank123.commits++)
    }, tab.wcId)
    await sleep(2000)
    assert.equal(await ev(() => globalThis.__blank123.commits), 0, 'the error page loaded again by itself')
    await buttonLoads(tab, PAGE, 'Reload')
  })

  await part('B10 a crashed error page left behind does not come back over another page of the tab; web tabs name their buttons alike', async () => {
    const tab = await open(PAGE)
    for (let i = 0; i < 3; i++) {
      await crash(tab.wcId)
      await shows(tab.wcId, PAGE, `the page back after crash ${i + 1}`)
    }
    await crash(tab.wcId)
    await errorShown(tab, PAGE, /keeps crashing/)
    await crash(tab.wcId)
    const crashedAt = Date.now()
    // the app looks at a crashed tab a moment after the crash, and sets its wait then
    await sleep(500)
    assert.equal(await look(tab.wcId), 'crashed')
    const next = WEB + 'next'
    await t.dispatch('tab.navigate', { url: next })
    await shows(tab.wcId, next, 'the next page')
    await ev(({ webContents }, i) => {
      globalThis.__blank123.begun = []
      webContents.fromId(i).on('did-start-navigation', (d) => globalThis.__blank123.begun.push(d.url))
    }, tab.wcId)
    // that page crashes too, in a tab that is not on screen: nothing loads there until the tab is shown again
    await open(WEB + 'front')
    await crash(tab.wcId)
    await sleep(Math.max(0, crashedAt + 11000 - Date.now()))
    const begun = await ev(() => globalThis.__blank123.begun)
    assert.deepEqual(begun, [], 'the page left behind came back: ' + begun.join(' '))
    assert.equal(await look(tab.wcId), 'crashed')
    await t.dispatch('tab.activate', { id: tab.itemId })
    // the crashes of the last 30 s count, whatever page crashed
    await errorShown(tab, next, /keeps crashing/)
    assert.equal(await press(tab.wcId), 'Reload')
    await shows(tab.wcId, next, 'the web page back after the button')
    // a web page that fails to load
    await t.dispatch('tab.navigate', { url: 'http://127.0.0.1:9/' })
    await errorShown(tab, 'http://127.0.0.1:9/', /./)
    assert.equal(await press(tab.wcId), 'Retry')
  })
} finally {
  await t.close()
  server.close()
  noTls.close()
}

if (failures.length) {
  console.log(`blank123: ${failures.length} failed: ${failures.join(' | ')}`)
  process.exit(1)
}
console.log('blank123: all passed')
process.exit(0)
