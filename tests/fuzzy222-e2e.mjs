// Finding pages by a loose match in the command bar and on the History page (src/shared/pageMatch.ts). A hidden launch on
// a temporary profile folder with the made-up history of tests/fixtures/pages222.mjs; the pages that are opened are on
// this machine's own server, those on example domains are only listed.
//   F1  each kind of query of the fixture brings its page as the first of the pages in the bar, in rows of no page twice
//   F2  open tabs, bookmarks and history come before the search engine's suggestions
//   F3  choosing a history row opens that page, and an open tab's row switches to the tab
//   F4  three queries with other pages each, typed one over the other key by key while the main process is busy: no row of
//       an earlier one is there with a later one's text, and the rows end as the last one's, and stay
//   F5  a query nothing matches brings no page, also not one of the query before
//   F6  the History page finds two words in another order and a word with a wrong letter, newest first
//   F7  an address typed into the bar and a page picked in it are marked in the history; where a page goes by itself is not,
//       also right after an address of its host was typed that brought no page, and to the very address typed while that is
//       still on its way. The navigation of a typed address done, wherever it led, also to another # of the page shown, or
//       the history cleared, no later one to it is marked
//   F8  what a private window visited is in no history row of it, nor in anything the regular window offers after
//   F9  a scheme alone finds no page; two letters in order find a bookmark, in a section after the rest; www finds what it
//       did on the History page
//   F10 the Library's bookmarks and the Archive are filtered by two words in another order; two bookmarks of one page, by
//       http and by https, both have a row in the bar
//   F11 fifteen pages of one site that match, and no other page, fill the five history rows
//   F12 with 20,000 bookmarks the oldest is found, as typed and by a wrong letter
// The time from a key to its rows is printed, not checked. FUZZY222_ONLY=F1[,F3] runs only those steps.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { BOOKMARKS, QUERIES, visits } from './fixtures/pages222.mjs'

watchdog('fuzzy222', 6)

const only = (process.env.FUZZY222_ONLY ?? '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('fuzzy222: PASS', id, label)
  } catch (err) {
    failed.push(id)
    console.log('fuzzy222: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 24).join('\n   '))
  }
}
async function until(fn, label, ms = 10000) {
  const end = Date.now() + ms
  let last
  for (;;) {
    last = await fn()
    if (last) return last
    if (Date.now() > end) throw new Error('timeout waiting for ' + label)
    await sleep(40)
  }
}

const TITLES = { '/rooms/turbine-team': 'Turbine team room', '/bench/torque-table': 'Torque table', '/bench/gauge-blocks': 'Gauge blocks', '/typed/anvil': 'Anvil', '/typed/landed': 'Landed', '/typed/moved': 'Moved', '/hidden/quokka': 'Quokka diary', '/closed/heron': 'Heron ledger' }
const asked = []
let slow = null
let elsewhere = ''
const server = http.createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x')
  asked.push(pathname)
  if (pathname === '/suggest') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([searchParams.get('q'), [1, 2, 3, 4, 5, 6].map((n) => `${searchParams.get('q')} idea ${n}`)]))
  if (pathname === '/typed/nothing') return void res.writeHead(204).end()
  // the first time to another host (a port counts), then a page
  if (pathname === '/typed/away' && asked.filter((x) => x === pathname).length === 1) return void res.writeHead(302, { location: `${elsewhere}/typed/abroad` }).end()
  // the first one waits for the test
  if ((pathname === '/typed/slow' || pathname === '/typed/cleared') && !slow) return void (slow = () => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Slow</title>'))
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>${TITLES[pathname] ?? 'page'}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const web = `http://127.0.0.1:${server.address().port}`
const other = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Abroad</title>'))
await new Promise((r) => other.listen(0, '127.0.0.1', r))
elsewhere = `http://127.0.0.1:${other.address().port}`

// the page engine resolves nothing but 127.0.0.1, so no page opened here reaches another host (and with no cache two
// requests for one address do not wait for each other)
const names = path.join(tmpDir('swyr-fuzzy222-'), 'names.cjs')
fs.writeFileSync(names, `require('electron').app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')\nrequire('electron').app.commandLine.appendSwitch('disable-http-cache')\n`)
delete process.env.SWYR_TEST_HOST_RULES

// ----- a first launch makes the profile, whose history file is then written
let t = await launch({ require: [names] })
await t.waitIdle()
let s = await t.waitFor((x) => x.windows?.length === 1, 'started')
const profileId = s.spaces.find((x) => x.id === s.windows[0].activeSpaceId).profileId
await t.dispatch('settings.set', { searchEngine: `${web}/search?q=%s`, searchSuggest: `${web}/suggest?q=%s` })
for (const b of BOOKMARKS) assert.equal(typeof (await t.dispatch('bookmark.add', { url: `https://${b.host}${b.path}`, title: b.title, folder: b.folder })), 'string')
const userData = t.userData
await t.close({ keepProfile: true })
const now = Date.now()
const file = path.join(userData, 'history', `${profileId}.json`)
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify([...visits(now), { url: `${web}/bench/torque-table`, title: 'Torque table', visitedAt: now - 60_000 }, { url: `${web}/bench/gauge-blocks`, title: 'Gauge blocks', visitedAt: now - 50_000 }]))

t = await launch({ userData, require: [names] })
await t.waitIdle()
s = await t.waitFor((x) => x.windows?.length === 1, 'started again')
const W = s.windows[0].id
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const run = (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload])
const bar = (w, code) => ev((_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [w, code])
const win = (x, w) => x.windows.find((y) => y.id === w)

async function openBar(w = W, mode = 'new') {
  await run(w, 'commandbar.close').catch(() => undefined)
  await t.waitFor((x) => !win(x, w).overlay, 'the bar closed')
  await run(w, 'commandbar.open', { mode })
  await until(() => bar(w, `Boolean(document.querySelector('[cmdk-input]') && document.activeElement === document.querySelector('[cmdk-input]'))`).catch(() => false), 'the bar')
}
const type = (text, w = W) => bar(w, `(() => { const i = document.querySelector('[cmdk-input]'); i.select(); document.execCommand('insertText', false, ${JSON.stringify(text)}); return i.value })()`)
/** the rows of the bar: [kind, value] */
const rows = (w = W) => bar(w, `[...document.querySelectorAll('[data-cmd-row]')].map((r) => [r.dataset.kind, r.dataset.value])`)
const PAGE_KINDS = ['tab', 'bookmark', 'history']
/** the pages among them, in the order shown, as [kind, address] */
async function pages(w = W) {
  const st = await t.state()
  const all = (await rows(w)).filter(([k]) => PAGE_KINDS.includes(k))
  return all.map(([kind, value]) => {
    const rest = value.slice(value.indexOf(':') + 1)
    if (kind === 'history') return [kind, rest.slice(rest.indexOf(':') + 1)]
    return [kind, (kind === 'tab' ? st.items : st.bookmarks).find((x) => x.id === rest)?.url ?? rest]
  })
}
async function visit(w, url, title) {
  const id = await run(w, 'tab.new', { url })
  await t.waitFor((x) => x.items.some((i) => i.id === id && i.title === title), title)
  return id
}
const plain = (url) => url.replace(/^https?:\/\/(www\.)?/, '')
const team = await visit(W, `${web}/rooms/turbine-team`, 'Turbine team room')

await part('F1', 'each kind of query brings its page first', async () => {
  const wrong = []
  await openBar()
  for (const [kind, query, first] of QUERIES) {
    const want = kind === 'an open tab' ? `${web}/rooms/turbine-team` : `https://${first}`
    await type(query)
    let got = []
    // (the rows of the whole query, or what is there after 3 s)
    const ok = await until(async () => {
      got = await pages()
      return got.length > 0 && plain(got[0][1]) === plain(want)
    }, query, 3000).catch(() => false)
    if (kind === 'an open tab' && got[0]?.[0] !== 'tab') wrong.push(`${query}: no Switch row`)
    if (new Set(got.map(([, u]) => plain(u).replace(/\/$/, ''))).size !== got.length) wrong.push(`${query}: a page twice`)
    if (!ok) wrong.push(`${kind} "${query}": ${got.slice(0, 3).map((x) => x.join(' ')).join(', ') || 'nothing'}`)
  }
  assert.deepEqual(wrong, [])
  // the old page, visited once, comes after the new one visited often
  await type('bearing')
  const order = await until(async () => {
    const p = (await pages()).map(([, u]) => plain(u))
    return p.length === 2 && p
  }, 'the two bearing pages')
  assert.deepEqual(order, ['machinist.example/bearing/press-fits', 'oldforum.example/thread/bearing-press'])
})

await part('F2', 'the person\'s own pages come before the suggestions', async () => {
  await openBar()
  await type('lasagna')
  const kinds = await until(async () => {
    const k = (await rows()).map(([x]) => x)
    return k.includes('suggestion') && k.includes('history') && k
  }, 'suggestions and history')
  assert.equal(kinds[0], 'search', 'Enter still searches')
  assert.ok(kinds.indexOf('history') < kinds.indexOf('suggestion'), kinds.join())
})

await part('F3', 'a history row opens its page, an open tab\'s row switches to it', async () => {
  await openBar()
  await type('table torq')
  const value = `hist:${profileId}:${web}/bench/torque-table`
  await until(async () => (await rows()).some(([, v]) => v === value), 'the row of the page')
  const before = (await t.state()).items.length
  await bar(W, `document.querySelector('[data-cmd-row][data-value="${value}"]').click()`)
  const st = await t.waitFor((x) => x.items.some((i) => i.id === win(x, W).activeItemId && i.url === `${web}/bench/torque-table` && i.title === 'Torque table'), 'the page opened')
  assert.equal(st.items.length, before + 1)
  await openBar()
  await type('room turb')
  await until(async () => (await rows()).some(([, v]) => v === `tab:${team}`), 'the row of the tab')
  await bar(W, `document.querySelector('[data-cmd-row][data-value="tab:${team}"]').click()`)
  const after = await t.waitFor((x) => win(x, W).activeItemId === team, 'the tab shown')
  assert.equal(after.items.length, before + 1, 'no second tab')
})

await part('F4', 'three queries typed one over the other', async () => {
  await openBar()
  const typed = [
    ['checkout', ['https://shop.example/cart/checkout']],
    ['lasagna', ['https://www.ferndollop-kitchen.example/recipes/lasagna']],
    ['press bearing', ['https://machinist.example/bearing/press-fits', 'https://oldforum.example/thread/bearing-press']]
  ]
  const wanted = typed.at(-1)[1]
  // each key is put in without waiting for what the one before brings; what the bar shows is noted all the while
  const seen = bar(
    W,
    `(async () => {
      const i = document.querySelector('[cmdk-input]')
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const shown = () => [...document.querySelectorAll('[data-kind="history"]')].map((r) => r.dataset.value.split(':').slice(2).join(':'))
      const notes = []
      const note = () => {
        const n = JSON.stringify([i.value, shown()])
        if (notes.at(-1) !== n) notes.push(n)
      }
      for (const q of ${JSON.stringify(typed.map(([q]) => q))}) {
        i.select()
        for (const c of q) { document.execCommand('insertText', false, c); await wait(15); note() }
        // (time for an answer to come for some of them)
        await wait(60)
        note()
      }
      const from = performance.now()
      let ms = null
      while (performance.now() - from < 5000 && (ms === null || performance.now() - from < ms + 1000)) {
        await wait(5)
        note()
        if (ms === null && shown().join() === ${JSON.stringify(wanted.join())}) ms = performance.now() - from
      }
      return { ms, value: i.value, notes: notes.map((n) => JSON.parse(n)) }
    })()`
  )
  // the answers come late: the main process does nothing else for a while, some keys in
  await sleep(100)
  await ev(() => {
    for (const end = Date.now() + 250; Date.now() < end; );
  })
  const { ms, value, notes } = await seen
  assert.equal(value, 'press bearing')
  const early = notes.filter(([text, urls]) => typed.some(([q, own], n) => typed.slice(n + 1).some(([later]) => text === later) && text !== q && urls.some((u) => own.includes(u))))
  assert.deepEqual(early, [], 'rows of an earlier query')
  // the same while the text is the start of a later one: an own page of an earlier one is there if its address has the text
  const stale = notes.filter(([text, urls]) => text && typed.some(([q, own], n) => typed.slice(n + 1).some(([later]) => later !== text && later.startsWith(text)) && !q.startsWith(text) && urls.some((u) => own.includes(u) && !text.trim().split(' ').every((w) => u.includes(w)))))
  assert.deepEqual(stale, [], 'rows of an earlier query with the start of a later one')
  assert.notEqual(ms, null, 'the rows of the last query: ' + JSON.stringify(notes.at(-1)))
  console.log(`   rows ${ms.toFixed(0)} ms after the last key and a pause of 60 ms`)
  assert.deepEqual(notes.at(-1), ['press bearing', wanted], 'the rows at the end')
  assert.deepEqual((await pages()).map(([, u]) => u), wanted)
})

await part('F5', 'nothing matches', async () => {
  await openBar()
  await type('lasagna')
  await until(async () => (await pages()).length > 0, 'rows')
  await type('zzqq xvvj')
  await until(async () => (await rows()).some(([k]) => k === 'suggestion'), 'the answer of the suggestions')
  assert.deepEqual(await pages(), [])
})

await part('F6', 'the History page', async () => {
  await run(W, 'commandbar.close')
  await run(W, 'history.open')
  const inPage = (code) =>
    ev(async ({ webContents }, c) => {
      const wc = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL().startsWith('swyr://history'))
      return wc ? wc.executeJavaScript(c, true) : null
    }, code)
  await until(() => inPage(`Boolean(document.querySelector('[data-history-entry]'))`).catch(() => false), 'the History page')
  for (const [query, want] of [['press bearing', ['machinist.example/bearing/press-fits', 'oldforum.example/thread/bearing-press']], ['lasogna', ['ferndollop-kitchen.example/recipes/lasagna']]]) {
    await inPage(`(() => { const i = document.querySelector('[aria-label="Search history"]'); i.focus(); i.select(); document.execCommand('insertText', false, ${JSON.stringify(query)}) })()`)
    const got = async () => [...new Set(((await inPage(`[...document.querySelectorAll('[data-history-entry]')].map((r) => r.dataset.url)`)) ?? []).map(plain))]
    let last = []
    await until(async () => (last = await got()).join() === want.join(), query, 6000).catch(() => assert.deepEqual(last, want, query))
  }
})

await part('F7', 'a typed address and a picked page are marked in the history, no other', async () => {
  const saved = (url) => JSON.parse(fs.readFileSync(file, 'utf8')).filter((v) => v.url === url)
  await openBar()
  await type(`${web}/typed/anvil`)
  await until(async () => (await rows()).some(([k]) => k === 'url'), 'the address row')
  await bar(W, `document.querySelector('[data-cmd-row][data-kind="url"]').click()`)
  await t.waitFor((x) => x.items.some((i) => i.title === 'Anvil'), 'the typed page')
  // (a page no other step opens)
  await openBar()
  await type('blocks gau')
  const value = `hist:${profileId}:${web}/bench/gauge-blocks`
  await until(async () => (await rows()).some(([, v]) => v === value), 'the row of the page')
  await bar(W, `document.querySelector('[data-cmd-row][data-value="${value}"]').click()`)
  await until(() => saved(`${web}/bench/gauge-blocks`).length === 2 && saved(`${web}/typed/anvil`).length === 1, 'both visits in the file')
  assert.deepEqual([saved(`${web}/typed/anvil`)[0].typed, saved(`${web}/bench/gauge-blocks`).map((v) => v.typed)], [true, [undefined, true]])
  // a page goes on by script, to another address and by pushState, and once more after an address was typed that has no page
  const script = (code, on = '/typed/') => ev(async ({ webContents }, [at, c]) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && !x.isLoadingMainFrame() && x.getURL().startsWith(at) && !x.getURL().endsWith('/nothing'))?.executeJavaScript(c, true), [web + on, code])
  const typeIn = async (url, mode = 'new') => {
    await openBar(W, mode)
    await type(url)
    await until(async () => (await rows()).some(([k]) => k === 'url'), 'the address row')
    await bar(W, `document.querySelector('[data-cmd-row][data-kind="url"]').click()`)
  }
  await typeIn(`${web}/typed/nothing`)
  await until(() => asked.includes('/typed/nothing'), 'the address with no page asked for')
  await script(`setTimeout(() => location.assign('/typed/landed')); 1`)
  await until(() => saved(`${web}/typed/landed`).length === 1, 'the page the script went to')
  await script(`history.pushState(null, '', '/typed/pushed'); setTimeout(() => location.assign('/typed/moved')); 1`)
  await until(() => saved(`${web}/typed/moved`).length === 1, 'the next one')
  const marked = () => JSON.parse(fs.readFileSync(file, 'utf8')).filter((v) => v.typed && v.url.includes('/typed/')).map((v) => v.url)
  assert.deepEqual(marked(), [`${web}/typed/anvil`])
  // the page goes to the very address typed while that is on its way (then on, as two visits in a row would be one)
  await typeIn(`${web}/typed/slow`)
  await until(() => slow, 'the typed address asked for')
  await script(`setTimeout(() => location.assign('/typed/slow')); 1`, '/typed/moved')
  await until(() => saved(`${web}/typed/slow`).length === 1, 'the page there first')
  await script(`setTimeout(() => location.assign('/typed/landed')); 1`, '/typed/slow')
  await until(() => saved(`${web}/typed/landed`).length === 2, 'the page gone on')
  slow()
  await until(() => saved(`${web}/typed/slow`).length === 2, 'the typed one there')
  assert.deepEqual(saved(`${web}/typed/slow`).map((v) => v.typed), [undefined, true])
  // led to another host: that page is not marked, nor is the address when it is opened again
  await typeIn(`${web}/typed/away`)
  await until(() => saved(`${elsewhere}/typed/abroad`).length === 1, 'the page elsewhere')
  await run(W, 'tab.new', { url: `${web}/typed/away` })
  await until(() => saved(`${web}/typed/away`).length === 1, 'the address opened again')
  // another # of the page shown, then a reload (and on, to know that the reload was noted)
  await run(W, 'tab.new', { url: `${web}/typed/parts` })
  await until(() => saved(`${web}/typed/parts`).length === 1, 'the page with parts')
  await typeIn(`${web}/typed/parts#one`, 'current')
  await until(() => saved(`${web}/typed/parts#one`).length === 1, 'its part')
  assert.equal(asked.filter((x) => x === '/typed/parts').length, 1, 'the page was not loaded again')
  await ev(({ webContents }, at) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === at).reload(), `${web}/typed/parts#one`)
  await until(() => asked.filter((x) => x === '/typed/parts').length === 2, 'the reload')
  await sleep(100)
  await script(`setTimeout(() => location.assign('/typed/moved')); 1`, '/typed/parts')
  await until(() => saved(`${web}/typed/moved`).length === 2, 'the page after it')
  assert.deepEqual(marked(), [`${web}/typed/anvil`, `${web}/typed/slow`])
  // the history cleared while a typed address is on its way (the last hour of a profile with nothing newer than now)
  slow = null
  await typeIn(`${web}/typed/cleared`)
  await until(() => slow, 'the typed address asked for')
  await run(W, 'history.clear', { from: Date.now() + 3_600_000 })
  slow()
  await until(() => saved(`${web}/typed/cleared`).length === 1, 'its page')
  assert.deepEqual(marked(), [`${web}/typed/anvil`, `${web}/typed/slow`])
})

await part('F8', 'a private window', async () => {
  const P = await t.dispatch('window.newIncognito', {})
  await t.waitFor((x) => x.windows.length === 2, 'the private window')
  await openBar(P)
  await type(`${web}/hidden/quokka`, P)
  await until(async () => (await rows(P)).some(([k]) => k === 'url'), 'the address row')
  await bar(P, `document.querySelector('[data-cmd-row][data-kind="url"]').click()`)
  const st = await t.waitFor((x) => x.items.some((i) => i.title === 'Quokka diary'), 'the private page')
  await run(P, 'tab.close', { id: st.items.find((i) => i.title === 'Quokka diary').id })
  await t.waitFor((x) => !x.items.some((i) => i.title === 'Quokka diary'), 'its tab closed')
  // (a query with an answer first and after, so that an empty list is one that was answered)
  const none = async (w, query, kinds) => {
    await openBar(w)
    await type(query, w)
    await sleep(100)
    await type('lasagna', w)
    await until(async () => (await pages(w)).length > 0, 'the history answers')
    await type(query, w)
    for (const end = Date.now() + 1000; Date.now() < end; await sleep(50)) assert.deepEqual((await rows(w)).filter(([k, v]) => kinds.includes(k) && !v.startsWith('cmd:')), [], query)
  }
  await none(P, 'quokka', PAGE_KINDS)
  await run(P, 'commandbar.close')
  await run(P, 'window.close')
  await t.waitFor((x) => x.windows.length === 1, 'the private window closed')
  for (const query of ['quokka', 'quoka', 'diary quok']) await none(W, query, [...PAGE_KINDS, 'archive'])
  assert.ok(!fs.readFileSync(file, 'utf8').includes('quokka'), 'the history file')
})

await part('F9', 'a scheme alone, two letters, and www on the History page', async () => {
  await openBar()
  for (const query of ['https://', 'www.']) {
    // (rows first, so that none after is an answer)
    await type('lasagna')
    await until(async () => (await pages()).some(([k]) => k === 'history'), 'rows')
    await type(query)
    await until(async () => (await pages()).length === 0, 'no page for ' + query, 3000)
    for (const end = Date.now() + 700; Date.now() < end; await sleep(50)) assert.deepEqual(await pages(), [], query)
  }
  await type('fs')
  const chart = `https://${BOOKMARKS[1].host}${BOOKMARKS[1].path}`
  const got = await until(async () => {
    const p = await pages()
    return p.some(([k, u]) => k === 'bookmark' && u === chart) && p
  }, 'the bookmark by two letters')
  assert.ok(got.findLastIndex(([k]) => k === 'history') < got.findIndex(([, u]) => u === chart), got.join(' '))
  const visited = async (query) => (await run(W, 'history.query', { query, limit: 5000, dedupe: false })).map((v) => v.url)
  assert.equal((await visited('www')).length, visits(now).filter((v) => v.url.includes('www')).length)
  assert.ok((await visited('https')).length > 200)
})

await part('F10', 'the Library and the Archive; two bookmarks of one page', async () => {
  const [kiln, chart] = BOOKMARKS
  assert.equal(typeof (await t.dispatch('bookmark.add', { url: `http://${kiln.host}${kiln.path}`, title: kiln.title, folder: kiln.folder })), 'string')
  await openBar()
  await type('kiln setup')
  await until(async () => (await pages()).filter(([k]) => k === 'bookmark').length === 2, 'both bookmarks')
  await run(W, 'commandbar.close')
  const old = await visit(W, `${web}/closed/heron`, 'Heron ledger')
  await run(W, 'tab.close', { id: old, force: true })
  await t.waitFor((x) => x.archive.some((a) => a.item.id === old), 'the closed tab in the archive')
  const inPage = (at, code) =>
    ev(async ({ webContents }, [start, c]) => {
      const wc = webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL().startsWith(start))
      return wc ? wc.executeJavaScript(c, true) : null
    }, [at, code])
  const filtered = async ([command, payload], at, label, attr, query, want) => {
    await run(W, command, payload)
    await until(() => inPage(at, `document.querySelectorAll('[${attr}]').length >= 1 && Boolean(document.querySelector('[aria-label="${label}"]'))`).catch(() => false), at)
    await inPage(at, `(() => { const i = document.querySelector('[aria-label="${label}"]'); i.focus(); i.select(); document.execCommand('insertText', false, ${JSON.stringify(query)}) })()`)
    let got = []
    await until(async () => (got = (await inPage(at, `[...document.querySelectorAll('[${attr}]')].map((r) => r.textContent)`)) ?? []) && got.length === want.length && got.every((x, i) => x.includes(want[i])), at, 6000).catch(() => assert.deepEqual(got, want, at))
  }
  await filtered(['library.open', { section: 'bookmarks' }], 'swyr://library', 'Find bookmarks', 'data-bookmark', 'chart feeds', [chart.title])
  await filtered(['archive.open', {}], 'swyr://archive', 'Search the archive', 'data-archive', 'ledger closed heron', ['Heron ledger'])
  await filtered(['archive.open', {}], 'swyr://archive', 'Search the archive', 'data-archive', 'lehrgx', [])
})

await part('F11', 'pages of one site alone fill the history rows', async () => {
  await openBar()
  // (fifteen pages on hosts under one domain)
  await type('com notes')
  await until(async () => (await pages()).some(([k]) => k === 'history'), 'rows')
  for (const end = Date.now() + 700; Date.now() < end; await sleep(50)) assert.equal((await pages()).filter(([k]) => k === 'history').length, 5)
})

await part('F12', 'the oldest of 20,000 bookmarks', async () => {
  await t.close({ keepProfile: true })
  const state = path.join(userData, 'state.json')
  const kept = JSON.parse(fs.readFileSync(state, 'utf8'))
  const one = (i, title) => ({ id: `many-${i}`, profileId, url: `https://many.example/${i}`, title, folder: '', createdAt: now - 1_000_000 + i })
  fs.writeFileSync(state, JSON.stringify({ ...kept, bookmarks: [one(0, 'Zircon spindle'), ...Array.from({ length: 20_000 }, (_, i) => one(i + 1, `Entry ${i} of the long list, with a few more words in its title`))] }))
  t = await launch({ userData, require: [names] })
  await t.waitIdle()
  const w = (await t.waitFor((x) => x.windows?.length >= 1 && x.bookmarks?.length > 20_000, 'started with the bookmarks')).windows[0].id
  await openBar(w)
  for (const query of ['spindle zirc', 'zorcon']) {
    await type(query, w)
    await until(async () => (await rows(w)).some(([k, v]) => k === 'bookmark' && v === 'bkm:many-0'), query)
  }
})

await t.close()
server.closeAllConnections()
server.close()
other.closeAllConnections()
other.close()
if (failed.length) {
  console.log('fuzzy222: FAILED ' + failed.join(', '))
  process.exit(1)
}
console.log('fuzzy222: passed')
