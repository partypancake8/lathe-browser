// npm run reliability: launch, crash, quit and restore checks against the built app, hidden, on temp profiles only.
// Results: qa/out/reliability-results.json as {"checks":[{"name","pass","detail"}]}. Exits 0 only if every check passes.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { ensureBuilt, jsIn, launch, sleep, tempProfile, waitForJs, writeJson } from './lib.mjs'
import { watchdog } from './watchdog.mjs'

watchdog('reliability', 10)

ensureBuilt()
const checks = []
const record = (name, pass, detail) => {
  checks.push({ name, pass: Boolean(pass), detail: String(detail ?? '') })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${detail ?? ''}`)
}
async function check(name, fn) {
  try {
    const r = await fn()
    record(name, r.pass, r.detail)
  } catch (err) {
    record(name, false, 'threw: ' + String(err?.stack ?? err).split('\n').slice(0, 3).join(' | '))
  }
}

// local pages, so nothing here needs the network
/** how many times each page was asked for: by a tab going to it, and by anything else */
const hits = {}
const strays = {}
const server = http.createServer((req, res) => {
  const n = decodeURIComponent((req.url || '/').slice(1)) || 'root'
  if (req.headers['sec-fetch-dest'] === 'document') hits[n] = (hits[n] ?? 0) + 1
  else strays[n] = (strays[n] ?? 0) + 1
  // the burst pages answer slowly, so a tab is still on its first load when the next ones open
  const delay = n.startsWith('burst') ? 400 + Math.floor(Math.random() * 400) : 0
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<!doctype html><title>Page ${n}</title><h1>Page ${n}</h1>`)
  }, delay)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const P = (n) => `http://127.0.0.1:${server.address().port}/${n}`

/** collect uncaught errors in main and console errors from swyr's own renderers (swyr:// pages) */
async function watchErrors(t) {
  const main = []
  t.app.process().stderr?.on('data', (d) => {
    const s = String(d)
    if (/Uncaught|Unhandled|UnhandledPromiseRejection|TypeError|ReferenceError/i.test(s)) main.push(s.trim().slice(0, 300))
  })
  await t.app.evaluate(({ app, webContents }) => {
    const g = globalThis
    g.__qaErrors = []
    process.on('uncaughtException', (e) => g.__qaErrors.push('main uncaught: ' + (e?.stack || e)))
    process.on('unhandledRejection', (e) => g.__qaErrors.push('main unhandled rejection: ' + (e?.stack || e)))
    const hook = (wc) => {
      if (wc.__qaHooked) return
      wc.__qaHooked = true
      wc.on('console-message', (e) => {
        const level = e.level ?? ''
        const url = wc.isDestroyed() ? '' : wc.getURL()
        if ((level === 'error' || level === 3) && url.startsWith('swyr://')) g.__qaErrors.push(`renderer ${url}: ${e.message}`)
      })
      wc.on('render-process-gone', (_e, d) => g.__qaErrors.push(`renderer gone ${wc.isDestroyed() ? '' : wc.getURL()}: ${d.reason}`))
    }
    for (const wc of webContents.getAllWebContents()) hook(wc)
    app.on('web-contents-created', (_e, wc) => hook(wc))
  })
  return async () => [...main, ...(await t.app.evaluate(() => globalThis.__qaErrors ?? []))]
}

/** quit the app the way the menu does, and time how long until the process is gone */
async function quitTimed(t) {
  const proc = t.app.process()
  const t0 = Date.now()
  const gone = new Promise((r) => proc.once('exit', r))
  await t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 10)).catch(() => undefined)
  const done = await Promise.race([gone.then(() => true), sleep(10000).then(() => false)])
  const ms = Date.now() - t0
  if (!done && proc.exitCode === null) proc.kill('SIGKILL')
  return { done, ms }
}

// (a) cold start to idle with no uncaught errors
let a = null
await check('cold start to idle with no uncaught errors', async () => {
  const t0 = Date.now()
  a = await launch({ userData: tempProfile('rel-cold') })
  const errors = await watchErrors(a)
  await a.waitFor((s) => s.windows?.length === 1, 'first window')
  await a.waitIdle()
  await waitForJs(a, 'swyr://shell', `Boolean(document.querySelector('[data-section="today"]'))`, 'sidebar rendered')
  await sleep(1500)
  const errs = await errors()
  return { pass: errs.length === 0, detail: `idle in ${Date.now() - t0} ms; errors: ${errs.length ? errs.join(' || ').slice(0, 600) : 'none'}` }
})

// (b) twelve tabs open and close without a renderer crash
await check('open and close 12 tabs with no renderer crash', async () => {
  const t = a
  const errors = await watchErrors(t)
  for (let i = 1; i <= 12; i++) await t.dispatch('tab.new', { url: P('tab' + i) })
  const mine = (i) => /\/tab\d+$/.test(i.url || '')
  const s = await t.waitFor((s) => s.items.filter(mine).length === 12, '12 tabs open')
  await t.waitIdle()
  for (const it of s.items.filter(mine)) await t.dispatch('tab.close', { id: it.id })
  await t.waitFor((s) => !s.items.some((i) => mine(i) && i.section === 'today'), 'tabs closed')
  await sleep(800)
  const errs = (await errors()).filter((e) => /gone|crash/i.test(e))
  const shellAlive = await jsIn(t, 'swyr://shell', '1 + 1')
  return { pass: errs.length === 0 && shellAlive === 2, detail: errs.length ? errs.join(' || ') : `12 opened and closed, shell responsive` }
})

// (c) quit finishes within 10 s
await check('quit completes within 10 s', async () => {
  const { done, ms } = await quitTimed(a)
  return { pass: done && ms <= 10000, detail: done ? `exited in ${ms} ms` : 'still running after 10 s' }
})

// (d) session restore round trip on a temp profile
await check('session restore round trip (tabs, pinned, spaces)', async () => {
  const dir = tempProfile('rel-restore')
  let t = await launch({ userData: dir })
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'first window')
    const space = await t.dispatch('space.new', { name: 'Restore space', icon: 'briefcase', activate: false })
    for (const n of ['keep1', 'keep2', 'pinme']) await t.dispatch('tab.new', { url: P(n) })
    // matched by URL: titles of tabs opened in a quick burst are bug 4 in BUGS.md, not what this check is about
    let s = await t.waitFor((s) => ['keep1', 'keep2', 'pinme'].every((n) => s.items.some((i) => (i.url || '').endsWith('/' + n))), 'three tabs')
    await t.dispatch('tab.pin', { itemId: s.items.find((i) => (i.url || '').endsWith('/pinme')).id })
    await sleep(300)
    const { done, ms } = await quitTimed(t)
    if (!done) return { pass: false, detail: `first quit hung (${ms} ms)` }
    t = await launch({ userData: dir })
    s = await t.waitFor((s) => s.windows?.length === 1, 'restored window')
    const titles = ['keep1', 'keep2', 'pinme'].map((n) => 'Page ' + n)
    const missing = titles.filter((x) => !s.items.some((i) => (i.url || '').endsWith('/' + x.slice(5))))
    const pinned = s.items.find((i) => (i.url || '').endsWith('/pinme'))?.section
    const spaceBack = s.spaces.some((sp) => sp.id === space && sp.name === 'Restore space')
    const pass = missing.length === 0 && pinned === 'pinned' && spaceBack
    return { pass, detail: `missing tabs: ${missing.join(', ') || 'none'}; pinme section: ${pinned}; space restored: ${spaceBack}` }
  } finally {
    await t.close()
  }
})

// (e) a corrupt state.json does not stop launch (several kinds of damage)
await check('corrupt state.json does not prevent launch', async () => {
  const cases = { garbage: '\u0000ÿ{{{ not json', truncated: '{"version": 3, "spaces": [{"id": "s', nullDoc: 'null', wrongShape: '{"spaces": "x", "items": 7, "windows": {}}' }
  const results = []
  for (const [name, body] of Object.entries(cases)) {
    const dir = tempProfile('rel-corrupt')
    fs.writeFileSync(path.join(dir, 'state.json'), body)
    const t = await launch({ userData: dir })
    try {
      const s = await t.waitFor((s) => s.windows?.length === 1 && s.spaces?.length >= 1, 'window after corrupt state', 20000)
      await t.dispatch('tab.new', { url: P('after-' + name) })
      await t.waitFor((s) => s.items.some((i) => i.title === 'Page after-' + name), 'usable after corrupt state', 15000)
      results.push(`${name}: ok (${s.spaces.length} space)`)
    } catch (err) {
      results.push(`${name}: FAILED ${String(err?.message ?? err).slice(0, 120)}`)
    } finally {
      await t.close()
    }
  }
  return { pass: results.every((r) => r.includes(': ok')), detail: results.join('; ') }
})

// (f) a build without update config stays quiet about updates
await check('local build: update check stays quiet', async () => {
  const prev = process.env.SWYR_UPDATE_LOCAL
  process.env.SWYR_UPDATE_LOCAL = '1'
  const t = await launch({ userData: tempProfile('rel-update') })
  try {
    await t.waitFor((s) => s.windows?.length === 1 && s.update, 'update state')
    const r = await t.dispatch('update.check')
    await t.dispatch('settings.open')
    // the row renders before the update state arrives; give it a few seconds to say something about updates
    const rowJs = `(() => { const r = document.querySelector('[data-setting="updates"]'); return r ? r.innerText : null })()`
    const text = await waitForJs(t, 'swyr://settings', `(() => { const x = ${rowJs}; return x && /installed locally|last checked|not checked/i.test(x) ? x : null })()`, 'updates row').catch(() => jsIn(t, 'swyr://settings', rowJs))
    const quiet = r.status === 'local' && !r.error
    const says = /installed locally/i.test(text)
    return { pass: quiet && says, detail: `status ${r.status}, error ${r.error ?? 'none'}; settings row: ${String(text).replace(/\s+/g, ' ').slice(0, 160)}` }
  } finally {
    await t.close()
    if (prev === undefined) delete process.env.SWYR_UPDATE_LOCAL
    else process.env.SWYR_UPDATE_LOCAL = prev
  }
})

// (g) a crashed tab renderer comes back when the tab is used again, and the window survives
await check('tab renderer crash leaves the window usable', async () => {
  const t = await launch({ userData: tempProfile('rel-crash') })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'first window')
    await t.dispatch('tab.new', { url: P('crashme') })
    await t.waitFor((s) => s.items.some((i) => i.title === 'Page crashme'), 'crash tab')
    await t.waitIdle()
    await t.app.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith('/crashme'))
      wc?.forcefullyCrashRenderer()
    })
    await sleep(1000)
    await t.dispatch('tab.new', { url: P('aftercrash') })
    await t.waitFor((s) => s.items.some((i) => i.title === 'Page aftercrash'), 'tab after crash', 15000)
    const shell = await jsIn(t, 'swyr://shell', '1 + 1')
    return { pass: shell === 2, detail: 'renderer killed, new tab loads, shell responsive' }
  } finally {
    await t.close()
  }
})

// (h) bug 4: tabs opened in a quick burst all have a readable title (the page's own, or one made from the address
// for a tab the warm cache unloaded before its page arrived), the warm cache stays within its cap, and no page is
// asked for twice: a second request could use up a one-time link the tab was still loading
await check('burst of 12 tabs: every row has a readable title, at most 8 views are loaded, and no page gets a second request', async () => {
  const t = await launch({ userData: tempProfile('rel-burst') })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'first window')
    await t.waitIdle()
    const ids = []
    let maxLoaded = 0
    for (let i = 1; i <= 12; i++) {
      ids.push(await t.dispatch('tab.new', { url: P('burst' + i) }))
      maxLoaded = Math.max(maxLoaded, (await t.state()).windows[0].loaded.length)
    }
    const own = (i) => 'Page burst' + (i + 1)
    const made = (i) => `127.0.0.1:${server.address().port} / burst${i + 1}`
    const readable = (title, i) => title === own(i) || title === made(i)
    let s
    try {
      s = await t.waitFor((s) => ids.every((id, i) => readable(s.items.find((x) => x.id === id)?.title, i)), 'burst titles', 20000)
    } catch {
      s = await t.state()
    }
    await t.waitIdle()
    await sleep(1500)
    s = await t.state()
    const wrong = ids.map((id, i) => [i, s.items.find((x) => x.id === id)]).filter(([i, it]) => !readable(it?.title, i))
    const fromAddress = ids.filter((id, i) => s.items.find((x) => x.id === id)?.title === made(i))
    // the rows on screen say the same, and none shows a raw URL
    const rows = await jsIn(t, 'swyr://shell', `${JSON.stringify(ids)}.map((id) => document.querySelector('[data-item-id="' + id + '"]')?.innerText.trim() ?? null)`)
    const badRows = Array.isArray(rows) ? rows.filter((r, i) => !r || r.includes('://') || !(r.includes(own(i)) || r.includes(made(i)))) : ['no shell']
    maxLoaded = Math.max(maxLoaded, s.windows[0].loaded.length)
    // each page was asked for by its tab's own load and by nothing else (a tab unloaded before its request left
    // has asked for nothing yet)
    const requests = ids.map((_, i) => hits['burst' + (i + 1)] ?? 0)
    const others = ids.map((_, i) => strays['burst' + (i + 1)] ?? 0)
    const once = requests.every((n) => n <= 1) && others.every((n) => n === 0)
    // a tab named after its address gets its page's title when it is selected and loads
    let later = 'no tab was unloaded before its page arrived'
    let laterOk = true
    if (fromAddress.length) {
      const id = fromAddress[0]
      const i = ids.indexOf(id)
      await t.dispatch('tab.activate', { id })
      laterOk = await t.waitFor((s) => s.items.find((x) => x.id === id)?.title === own(i), 'real title after selecting', 15000).then(() => true, () => false)
      // and that load is the one request selecting it makes
      const loads = (hits['burst' + (i + 1)] ?? 0) - requests[i]
      later = `${fromAddress.length} named after their address; tab ${i + 1} got its page title once selected: ${laterOk}, with ${loads} request for its load`
      laterOk &&= loads === 1 && (strays['burst' + (i + 1)] ?? 0) === 0
    }
    const pass = wrong.length === 0 && badRows.length === 0 && maxLoaded <= 8 && once && laterOk
    return {
      pass,
      detail: `${12 - wrong.length}/12 readable titles${wrong.length ? ' (wrong: ' + wrong.map(([i, it]) => `${i + 1}=${JSON.stringify(it?.title ?? null)}`).join(', ') + ')' : ''}; rows wrong: ${badRows.length ? JSON.stringify(badRows).slice(0, 200) : 'none'}; most views loaded at once: ${maxLoaded} (cap 8); requests per page before any is selected: ${requests.join(',')} by their tabs, ${others.reduce((a, b) => a + b, 0)} by anything else; ${later}`
    }
  } finally {
    await t.close()
  }
})

// (h, i) background tab unloading, with the unload time shortened to 3 s: an unloaded tab comes back in place, and
// tabs that must stay (playing audio, pinned) stay loaded
{
  // one second of a quiet tone, so a page can play audio without the network
  const rate = 8000
  const pcm = Buffer.alloc(rate * 2)
  for (let i = 0; i < rate; i++) pcm.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 3000), i * 2)
  const wavHeader = Buffer.alloc(44)
  wavHeader.write('RIFF', 0)
  wavHeader.writeUInt32LE(36 + pcm.length, 4)
  wavHeader.write('WAVEfmt ', 8)
  wavHeader.writeUInt32LE(16, 16)
  wavHeader.writeUInt16LE(1, 20)
  wavHeader.writeUInt16LE(1, 22)
  wavHeader.writeUInt32LE(rate, 24)
  wavHeader.writeUInt32LE(rate * 2, 28)
  wavHeader.writeUInt16LE(2, 32)
  wavHeader.writeUInt16LE(16, 34)
  wavHeader.write('data', 36)
  wavHeader.writeUInt32LE(pcm.length, 40)
  const wav = Buffer.concat([wavHeader, pcm])
  const srv = http.createServer((req, res) => {
    const n = (req.url || '/').slice(1)
    if (n === 'tone.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav' })
      return res.end(wav)
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    const audio = n.startsWith('audio') ? '<audio id="a" src="/tone.wav" loop></audio>' : ''
    // pages that hold work only in a script variable and ask to stay with a beforeunload listener: keep-plain
    // objects to any beforeunload, keep-trusted only to a real one (what Chromium sends when the page is closing),
    // keep-frame holds it in a frame from another site
    const keep =
      n === 'keep-plain' || n === 'keep-inner'
        ? `<script>{ const draft = 'draft ' + Math.random(); window.__read = () => draft; addEventListener('beforeunload', (e) => { e.preventDefault() }) }</script>`
        : n === 'keep-trusted'
          ? `<script>{ const draft = 'draft ' + Math.random(); window.__read = () => draft; window.__asked = []; addEventListener('beforeunload', (e) => { if (e.isTrusted) { window.__asked.push(Date.now()); e.preventDefault() } }) }</script>`
          : n === 'keep-frame'
            ? `<script>{ const draft = 'draft ' + Math.random(); window.__read = () => draft }</script><iframe src="http://localhost:${srv.address().port}/keep-inner"></iframe>`
            : ''
    res.end(`<!doctype html><title>Page ${n}</title><h1>Page ${n}</h1>${audio}${keep}<div style="height:6000px"></div>`)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const U = (n) => `http://127.0.0.1:${srv.address().port}/${n}`
  // the app's own warm cache size, so only the unload timer (not the small test cache) takes tabs away here
  const warm = process.env.SWYR_WARM_TABS
  process.env.SWYR_TAB_UNLOAD_MS = '3000'
  process.env.SWYR_WARM_TABS = '8'
  const t = await launch({ userData: tempProfile('rel-unload') })
  delete process.env.SWYR_TAB_UNLOAD_MS
  if (warm === undefined) delete process.env.SWYR_WARM_TABS
  else process.env.SWYR_WARM_TABS = warm
  const byUrl = (s, n) => s.items.find((i) => (i.url || '').endsWith('/' + n))
  const runJs = (itemId, js) => t.dispatch('page.runJs', { itemId, js })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'first window')
    await check('unloaded background tab comes back with its URL, history and scroll position', async () => {
      await t.dispatch('tab.new', { url: U('first') })
      let s = await t.waitFor((s) => byUrl(s, 'first')?.title === 'Page first', 'first page')
      const id = byUrl(s, 'first').id
      await runJs(id, `location.href = ${JSON.stringify(U('second'))}`)
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Page second', 'second page')
      await t.waitIdle()
      await runJs(id, 'window.scrollTo(0, 1500), window.scrollY')
      await sleep(1500)
      await t.dispatch('tab.new', { url: U('other') })
      await t.waitFor((s) => s.windows[0].activeItemId !== id && byUrl(s, 'other')?.title === 'Page other', 'other tab active')
      s = await t.waitFor((s) => !s.windows[0].loaded.includes(id), 'first tab unloaded', 20000)
      const row = s.items.find((i) => i.id === id)
      const kept = row && row.title === 'Page second' && row.url === U('second')
      await t.dispatch('tab.activate', { id })
      s = await t.waitFor((s) => s.windows[0].loaded.includes(id) && s.windows[0].tabs[id] && !s.windows[0].tabs[id].loading, 'reloaded', 15000)
      const url = await runJs(id, 'location.href')
      let scrollY = 0
      for (let i = 0; i < 20 && scrollY < 1000; i++) {
        scrollY = await runJs(id, 'window.scrollY')
        await sleep(100)
      }
      const canGoBack = s.windows[0].tabs[id].canGoBack
      await t.dispatch('tab.back')
      let back = ''
      for (let i = 0; i < 50 && !back.endsWith('/first'); i++) {
        await sleep(100)
        back = String(await runJs(id, 'location.href').catch(() => ''))
      }
      const pass = kept && url === U('second') && canGoBack && back.endsWith('/first') && scrollY >= 1000
      return { pass, detail: `row kept while unloaded: ${kept}; reloaded at ${url}; scrollY ${scrollY}; canGoBack ${canGoBack}; back went to ${back}` }
    })
    await check('tabs playing audio and pinned tabs are not unloaded', async () => {
      await t.dispatch('tab.new', { url: U('audio1') })
      let s = await t.waitFor((s) => byUrl(s, 'audio1')?.title === 'Page audio1', 'audio page')
      const audioId = byUrl(s, 'audio1').id
      await runJs(audioId, `document.getElementById('a').play().then(() => true)`)
      await t.dispatch('tab.new', { url: U('pinme') })
      s = await t.waitFor((s) => byUrl(s, 'pinme')?.title === 'Page pinme', 'pinned page')
      const pinId = byUrl(s, 'pinme').id
      await t.dispatch('tab.pin', { itemId: pinId })
      await t.dispatch('tab.new', { url: U('plain') })
      s = await t.waitFor((s) => byUrl(s, 'plain')?.title === 'Page plain', 'plain page')
      const plainId = byUrl(s, 'plain').id
      await t.dispatch('tab.new', { url: U('front') })
      await t.waitFor((s) => byUrl(s, 'front')?.title === 'Page front', 'front page')
      // the plain background tab unloading shows the unload time has passed for the others too
      await t.waitFor((s) => !s.windows[0].loaded.includes(plainId), 'plain tab unloaded', 20000)
      await sleep(4000)
      s = await t.state()
      const loaded = s.windows[0].loaded
      const playing = await runJs(audioId, `!document.getElementById('a').paused`).catch(() => false)
      const pass = loaded.includes(audioId) && loaded.includes(pinId) && playing === true
      return { pass, detail: `audio tab loaded ${loaded.includes(audioId)} (playing ${playing}); pinned tab loaded ${loaded.includes(pinId)}; plain tab unloaded` }
    })
    await check('idle unload: a page with a beforeunload listener is never unloaded (state in a script variable, any frame)', async () => {
      const names = ['keep-plain', 'keep-trusted', 'keep-frame']
      /** read the page's variable with no user gesture attached */
      const quietRead = (url) =>
        t.app.evaluate(async ({ webContents }, u) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
          return wc ? wc.executeJavaScript('window.__read()', false) : null
        }, url)
      const tabs = {}
      for (const n of names) {
        await t.dispatch('tab.new', { url: U(n) })
        const s = await t.waitFor((s) => byUrl(s, n)?.title === 'Page ' + n && !s.windows[0].tabs[byUrl(s, n).id]?.loading, n + ' page')
        tabs[n] = { id: byUrl(s, n).id }
        // only keep-trusted is touched the way a person would (page.runJs counts as acting in the page, which is
        // what lets a page hold up a real unload); the other two are read without that
        tabs[n].read = n === 'keep-trusted' ? () => runJs(tabs[n].id, 'window.__read()') : () => quietRead(U(n))
        tabs[n].draft = await tabs[n].read()
      }
      await t.dispatch('tab.new', { url: U('control') })
      let s = await t.waitFor((s) => byUrl(s, 'control')?.title === 'Page control', 'control page')
      const controlId = byUrl(s, 'control').id
      await t.dispatch('tab.new', { url: U('front2') })
      await t.waitFor((s) => byUrl(s, 'front2')?.title === 'Page front2', 'front page')
      // a plain tab opened after them unloading shows the unload time has passed for all of them; then two more periods
      await t.waitFor((s) => !s.windows[0].loaded.includes(controlId), 'control tab unloaded', 20000)
      await sleep(7000)
      s = await t.state()
      const loaded = s.windows[0].loaded
      const out = []
      let pass = true
      for (const n of names) {
        const kept = loaded.includes(tabs[n].id)
        const draft = kept ? await tabs[n].read().catch(() => null) : null
        const intact = kept && typeof draft === 'string' && draft === tabs[n].draft
        pass &&= intact
        out.push(`${n}: loaded ${kept}, variable intact ${intact}`)
      }
      // a tab that refused is asked again no more often than once per unload period (3 s here)
      const asked = loaded.includes(tabs['keep-trusted'].id) ? await runJs(tabs['keep-trusted'].id, 'window.__asked').catch(() => []) : []
      const gaps = asked.slice(1).map((at, i) => at - asked[i])
      const paced = asked.length >= 1 && gaps.every((g) => g >= 2900)
      pass &&= paced
      return { pass, detail: `${out.join('; ')}; the page was really asked ${asked.length} time(s), gaps ${gaps.join(',') || 'none'} ms (unload period 3000 ms)` }
    })
  } finally {
    await t.close()
    srv.close()
  }
}

server.close()
const file = writeJson('reliability-results.json', { checks })
const failed = checks.filter((c) => !c.pass)
console.log(`reliability: ${checks.length - failed.length}/${checks.length} passed -> ${file}`)
process.exit(failed.length ? 1 : 0)
