// The first requests a web page makes from its own origin can be judged for ad blocking by its own address before the app
// is told that the page is there (BUGS.md rows 2951 and 2952). Hidden launch, a temporary profile, local pages.
//   V1  a site ads are allowed on, loaded first in a private window: its ad script runs
//   V2  from such a site to one ads are not allowed on, in the same private tab: that page's ad script is blocked, also
//       when the page is in a sandbox and so has no origin of its own
//   V3  from a site ads are not allowed on to one they are: its ad script runs
//   V4  a frame goes by the site of the tab's page: another site's ad script runs in a page ads are allowed on, and an
//       allowed site's is blocked in a page they are not
//   V5  V1, V2 and V3 in a regular window
//   V6  while the next page is on its way, and after an answer that brings no page, what the page still shown asks for goes
//       by its own site, in a private window; so does a frame in it of the site the tab is on its way to
//   V7  so does the last request of such a frame, made as it is taken out of the page. The blocker is asked about it only
//       once the engine names no frame, or one that has been removed; this wait too is made from here
// That order is rare, so V1 to V3 and V5 bring it about: from the moment a page is there until its ad script has run or
// was blocked, the tab's getURL() gives the address before and the events of the load are held back (tellLate). This is
// done from here; the app has no switch for it.
// PRIVAD204_ONLY=V1[,V2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('privad204', 5)
const only = (process.env.PRIVAD204_ONLY || '').split(',').filter(Boolean)
const failed = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  try {
    await fn()
    console.log('privad204: PASS', name)
  } catch (err) {
    console.log('privad204: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 12).join('\n   '))
    failed.push(name)
  }
}
async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await Promise.resolve(fn()).catch((err) => void (last = String(err)))
    if (last) return last
    await sleep(50)
  }
  throw new Error('timeout waiting for ' + label)
}

// ok.localhost is the site ads are allowed on. A page says in window.ad how its ad script ended
const waiting = new Map()
const server = http.createServer((req, res) => {
  const [p, query = ''] = req.url.split('?')
  if (p === '/adframe.js') {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
    return res.end("window.ad = 'ran'")
  }
  if (p === '/none') return res.writeHead(204).end()
  const page = () => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(p === '/sandbox' ? { 'content-security-policy': 'sandbox allow-scripts' } : {}) })
    const last = p === '/leaving' ? `<script>addEventListener('pagehide', () => navigator.sendBeacon('/adframe.js?gone'))</script>` : ''
    const frame = p === '/framed' ? `<iframe src="${decodeURIComponent(query.split('&')[1])}"></iframe>` : ''
    res.end(`<!doctype html><title>page</title><script src="/adframe.js" onerror="window.ad = 'blocked'"></script><p>page</p>${frame}${last}`)
  }
  if (p === '/slow') waiting.set(req.url, page)
  else page()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
let made = 0
const at = (name, p = '/', more = '') => `http://${name}.localhost:${server.address().port}${p}?${++made}${more && '&' + encodeURIComponent(more)}`

process.env.SWYR_ADBLOCK_FILTERS = path.join(tmpDir('swyr-privad204-filters-'), 'filters.txt')
fs.writeFileSync(process.env.SWYR_ADBLOCK_FILTERS, '/adframe.js\n')
const t = await launch({})
const run = (w, command, payload) => t.app.evaluate((_e, a) => globalThis.__swyr.dispatchIn(...a), [w, command, payload])

/** the app hears of each new web page only at release(): until then the tab has the address before, as in the rare order */
const tellLate = () =>
  t.app.evaluate(({ app, webContents }) => {
    const HELD = new Set(['did-frame-navigate', 'did-navigate', 'dom-ready', 'did-frame-finish-load', 'did-finish-load', 'did-stop-loading'])
    const late = (globalThis.__late = { on: false, held: new Map() })
    // the addresses of loads that are over, and what became of the last request of a frame that is gone (V6, V7)
    const ended = (globalThis.__ended = [])
    const gone = (globalThis.__gone = [])
    app.on('session-created', ({ webRequest }) => {
      const { onBeforeRequest } = webRequest
      webRequest.onBeforeRequest = function (filter, listener) {
        return onBeforeRequest.call(this, filter, (d, done) => {
          if (!d.url.endsWith('/adframe.js?gone')) return listener(d, done)
          // the app is asked once the frame is gone: its details then name none, or one that throws
          const state = () => {
            try {
              return d.frame ? (d.frame.detached ? 'detached' : `there, top: ${d.frame.parent === null}`) : 'none'
            } catch {
              return 'throws'
            }
          }
          const late = Date.now() + 5000
          const ask = () => {
            const frame = state()
            if (frame.startsWith('there') && Date.now() < late) return setTimeout(ask, 50)
            listener(d, (answer) => {
              gone.push({ frame, from: d.initiatorOrigin, blocked: answer.cancel === true })
              done(answer)
            })
          }
          ask()
        })
      }
    })
    const watch = (wc) => {
      const { emit, getURL, id } = wc
      let told = getURL.call(wc)
      let start = ''
      wc.on('did-start-navigation', (d) => void (d.isMainFrame && (start = d.url)))
      wc.on('did-stop-loading', () => void ended.push(start))
      wc.getURL = () => (late.held.has(id) ? told : (told = getURL.call(wc)))
      wc.emit = function (name, ...a) {
        if (late.on && name === 'did-frame-navigate' && a[4] && /^http:/.test(a[1]) && !late.held.has(id)) late.held.set(id, [])
        if (!late.held.has(id) || !HELD.has(name)) return emit.call(this, name, ...a)
        late.held.get(id).push([name, ...a])
        return true
      }
      late.release = () => {
        for (const [key, events] of [...late.held]) {
          late.held.delete(key)
          const c = webContents.fromId(key)
          for (const e of events) if (c && !c.isDestroyed()) c.emit(...e)
        }
      }
    }
    webContents.getAllWebContents().forEach(watch)
    app.on('web-contents-created', (_e, wc) => watch(wc))
  })
const late = (on) => t.app.evaluate((_e, v) => void (globalThis.__late.on = v), on)
const release = () => t.app.evaluate(() => globalThis.__late.release?.())

/** a script in the document with this address, a tab's page or a frame in one, and whether that tab's commit is held */
const inDocument = (url, js) =>
  t.app.evaluate(async ({ webContents }, [u, code]) => {
    for (const wc of webContents.getAllWebContents()) {
      const f = wc.isDestroyed() ? undefined : wc.mainFrame.framesInSubtree.find((x) => x.url === u)
      if (f) return { value: await f.executeJavaScript(code), held: globalThis.__late.held.has(wc.id) }
    }
    return null
  }, [url, js])
/** how the ad script of a document ended: 'ran' or 'blocked' */
async function adIn(url, held) {
  const r = await until(async () => ((await inDocument(url, 'window.ad')) ?? {}).value && inDocument(url, 'window.ad'), 'the ad script of ' + url)
  assert.equal(r.held, held, 'the page was there before the app was told')
  return r.value
}
/** load a page in a new tab, or from a page as a link would, and how its ad script ended */
async function load(url, { w, from }, held = true) {
  await late(held)
  try {
    const started = from ? inDocument(from, `setTimeout(() => { location.href = ${JSON.stringify(url)} }, 0); 1`) : run(w, 'tab.new', { url })
    const ad = await adIn(url, held)
    await release()
    await started
    return ad
  } finally {
    await late(false)
    await release()
  }
}
/** how a request for an ad address ends that the document asks for now */
const asks = async (url) => (await inDocument(url, `fetch('/adframe.js?now').then(() => 'reached', () => 'blocked')`)).value
/** a page starts for an address the server does not answer yet; the server's answer is given by the result */
async function setOut(from, url) {
  await inDocument(from, `setTimeout(() => { location.href = ${JSON.stringify(url)} }, 0); 1`)
  const u = new URL(url)
  return until(() => waiting.get(u.pathname + u.search), 'the request for ' + url)
}

let regular
async function privateWindow() {
  const n = (await t.state()).windows.length
  const w = await t.dispatch('window.newIncognito')
  await t.waitFor((s) => s.windows.length === n + 1, 'the private window')
  return w
}
async function firstLoad(w) {
  assert.equal(await load(at('ok'), { w }), 'ran', 'the first load')
  assert.equal(await load(at('ok'), { w }), 'ran', 'a load in a second tab')
}
async function toNotAllowed(w) {
  for (const p of ['/', '/sandbox']) {
    const from = at('ok')
    assert.equal(await load(from, { w }, false), 'ran')
    assert.equal(await load(at('no', p), { from }), 'blocked', 'on ' + p)
  }
}
async function toAllowed(w) {
  const from = at('no')
  assert.equal(await load(from, { w }, false), 'blocked')
  assert.equal(await load(at('ok'), { from }), 'ran')
}

try {
  regular = (await t.waitFor((s) => s.windows?.length >= 1, 'window')).windows[0].id
  await run(regular, 'settings.set', { adblockAllow: ['ok.localhost'] })
  await tellLate()

  await part('V1 the ad script of an allowed site runs on its first load in a private window', async () => firstLoad(await privateWindow()))
  await part('V2 from an allowed site to one that is not, in a private tab, the ad script is blocked', async () => toNotAllowed(await privateWindow()))
  await part('V3 from a site that is not allowed to one that is, in a private tab, the ad script runs', async () => toAllowed(await privateWindow()))
  await part("V4 a frame goes by the site of the tab's page", async () => {
    const w = await privateWindow()
    for (const [page, frame, ends] of [['ok', 'no', 'ran'], ['no', 'ok', 'blocked']]) {
      const inside = at(frame)
      assert.equal(await load(at(page, '/framed', inside), { w }, false), ends, `the page of ${page}`)
      assert.equal(await adIn(inside, false), ends, `the frame of ${frame} in a page of ${page}`)
    }
  })
  await part('V5 a regular window: an allowed site first; from one to a site that is not allowed; from a site that is not to one that is', async () => {
    const wrong = []
    for (const [name, fn] of Object.entries({ V1: firstLoad, V2: toNotAllowed, V3: toAllowed })) await fn(regular).catch((err) => wrong.push(`${name}: ${err.message.replace(/\s+/g, ' ')}`))
    assert.deepEqual(wrong, [])
  })
  await part('V6 what the page still shown asks for goes by its own site while the next page is on its way', async () => {
    const w = await privateWindow()
    for (const [page, next, ends] of [['no', 'ok', 'blocked'], ['ok', 'no', 'reached']]) {
      const inside = at(next)
      const from = at(page, '/framed', inside)
      await load(from, { w }, false)
      await adIn(inside, false)
      const empty = at(next, '/none')
      await inDocument(from, `setTimeout(() => { location.href = ${JSON.stringify(empty)} }, 0); 1`)
      await until(() => t.app.evaluate((_e, u) => globalThis.__ended.includes(u), empty), 'the end of the load of ' + empty)
      assert.equal(await asks(from), ends, `${page}, after an answer without a page from ${next}`)
      const to = at(next, '/slow')
      const answer = await setOut(from, to)
      assert.equal(await asks(from), ends, `${page}, on the way to ${next}`)
      assert.equal(await asks(inside), ends, `a frame of ${next} in ${page}, on the way to ${next}`)
      answer()
      assert.equal(await adIn(to, false), page === 'no' ? 'ran' : 'blocked', `${next}, once it is there`)
    }
  })
  await part('V7 the last request of a frame that is taken out goes by the page it was in', async () => {
    const w = await privateWindow()
    const inside = at('ok', '/leaving')
    const from = at('no', '/framed', inside)
    await load(from, { w }, false)
    await adIn(inside, false)
    const answer = await setOut(from, at('ok', '/slow'))
    await inDocument(from, `document.querySelector('iframe').remove(); 1`)
    const [r] = await until(() => t.app.evaluate(() => globalThis.__gone.length && globalThis.__gone), 'the last request of the frame')
    console.log('privad204: V7 the frame as the app sees it:', JSON.stringify(r))
    assert.ok(!r.frame.startsWith('there'), 'the frame was gone when the app was asked')
    assert.equal(r.blocked, true)
    answer()
  })
} finally {
  await t.close()
  server.closeAllConnections()
  server.close()
}
if (failed.length) {
  console.log(`privad204: ${failed.length} failed:\n  ${failed.join('\n  ')}`)
  process.exitCode = 1
} else console.log('privad204: all passed')
