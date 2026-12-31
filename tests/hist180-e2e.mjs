// What a window offers of history and closed tabs when there is more than one profile (A), and what is done with a user
// name and password typed in front of a host (B). Hidden launches with a temporary profile folder; local pages only, with
// a stand-in on this machine for the search engine and for its suggestions.
//   A1  the command bar lists the history and the closed tabs of the profile its window shows, and of no other one, also
//       once the window goes to a space of another profile; a private window lists the regular history as before, and
//       the tabs closed in it alone
//   A2  the command bar and the history page get no other profile's rows by naming it
//   A3  the history page: its rows, Clear History and Delete are for the window's profile, and it does not open a local
//       file that only another profile visited
//   A4  the Archive page, the Library and Clear archive: the same
//   A5  Reopen Closed Tab brings back the last tab closed in the window's profile, and nothing when it has none
//   A6  a closed tab whose space went to another profile comes back in a space of its own profile
//   A7  the history and the closed tabs of a profile that is gone are offered, so that they can be cleared
//   A8  the history page shows its rows, also in a search, when the history file has an entry whose title is no text
//   A9  an entry of that file whose time is no date is shown as the oldest, and Remove on its row leaves that page's
//       visits of other days
//   A10 Clear Browsing Data for all time, in its sheet, leaves no address in the files of a history that has entries the
//       app can use, which were on disk until then, and entries it cannot
//   A11 Clear History for all time, on the history page, leaves none in them either, nor in an unfinished write and a
//       damaged copy beside the history file
//   A12 a clear of a time range says that not everything was cleared when the history file could not be read, and one for
//       all time empties that file
//   A13 the history page has its Clear History button on, with no row, for a history that does not parse of a profile that
//       is gone, and it clears it
//   B1  user:password@host typed into the command bar, also in quotes or with punctuation after it: Enter opens the host
//       without them and says so, nothing goes to the search engine or the suggestions, and they are in no page, file of
//       the profile or log
//   B2  the same in the bar over the current tab, with Cmd+Enter and in the field of the New Tab page; as an address from
//       another app such text is refused
//   B3  one word that may hold a password but is no certain sign-in, also one with ftp:// in front, is not opened and not searched for: a row in the bar,
//       and a message elsewhere (the New Tab page, the menu of a selection), say so, also where the text would open as an
//       address by itself. Email addresses, @name, sentences and
//       searches within a site are searched for as typed; an address typed with http opens, in quotes too, and has no
//       Search row
//   B4  such text typed key by key: no request while it is typed has anything of what follows the colon
// HIST_ONLY=A1[,A4] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('hist180', 8)
const only = (process.env.HIST_ONLY || '').split(',').filter(Boolean)
const failed = []

const requests = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  requests.push({ path: u.pathname, url: req.url, q: u.searchParams.get('q'), auth: req.headers.authorization ?? null })
  if (u.pathname === '/suggest') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify([u.searchParams.get('q'), []]))
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Page ${u.pathname.slice(1)}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
const at = (p) => `http://127.0.0.1:${PORT}/${p}`

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  let t
  let log = ''
  try {
    t = await launch()
    for (const out of [t.app.process().stdout, t.app.process().stderr]) out?.on('data', (d) => (log += d))
    await t.waitIdle()
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await fn({ ...helpers(t), log: () => log })
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 14).join('\n    '))
  } finally {
    try {
      await t?.close()
    } catch (err) {
      failed.push(id)
      console.log('FAIL', id, 'close:', String(err))
    }
  }
}

function helpers(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    t,
    ev,
    state: () => t.state(),
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    /** run code in the page of swyr whose address starts so and where `ready` holds: null when there is none */
    page: (prefix, code, ready = 'true') =>
      ev(
        async ({ webContents }, [p, c, r]) => {
          for (const wc of webContents.getAllWebContents()) {
            if (wc.isDestroyed() || !wc.getURL().startsWith(p) || !(await wc.executeJavaScript(r, true).catch(() => false))) continue
            return wc.executeJavaScript(c, true)
          }
          return null
        },
        [prefix, code, ready]
      ),
    bar: (code) => h.page('swyr://overlay', code, `Boolean(document.querySelector('[cmdk-input]'))`),
    /** a tab at an address, loaded, in the space the window shows */
    async visit(w, url) {
      const id = await h.inWin(w, 'tab.new', { url })
      await t.waitFor((s) => /^Page |^File /.test(s.items.find((i) => i.id === id)?.title ?? ''), url + ' loaded')
      return id
    },
    async openBar(w, mode = 'new') {
      await h.inWin(w, 'overlay.close').catch(() => undefined)
      await until(async () => !(await h.bar('true')), 'the bar gone')
      await h.inWin(w, 'commandbar.open', { mode })
      await until(() => h.bar('true'), 'the bar')
    },
    /** put text into the open bar, as a paste does */
    async type(text) {
      await until(
        () =>
          ev(async ({ webContents }, txt) => {
            for (const wc of webContents.getAllWebContents()) {
              if (wc.isDestroyed() || !wc.getURL().startsWith('swyr://overlay')) continue
              if (!(await wc.executeJavaScript(`(() => { const i = document.querySelector('[cmdk-input]'); if (!i) return false; i.focus(); i.select(); return true })()`, true))) continue
              await wc.insertText(txt)
              return (await wc.executeJavaScript(`document.querySelector('[cmdk-input]').value`, true)) === txt
            }
            return false
          }, text),
        'the text in the bar'
      )
    },
    /** the rows of the open bar, as [kind, text] */
    rows: () => h.bar(`[...document.querySelectorAll('[data-cmd-row]')].map((r) => [r.dataset.kind, r.innerText.replace(/\\s+/g, ' ')])`),
    /** the names of this test's pages (xx-name) in the bar's rows of a kind, once they have settled */
    async offered(kind) {
      await sleep(700)
      return [...new Set((await h.rows()).filter(([k]) => k === kind).flatMap(([, text]) => text.match(/zebra-[a-z0-9]+/g) ?? []))].sort()
    },
    /** what a page of swyr answers to a command it sends itself */
    invokeIn: (prefix, command, payload = {}) => h.page(prefix, `window.swyr.invoke(${JSON.stringify(command)}, ${JSON.stringify(payload)}).then((r) => r ?? null, (e) => 'refused: ' + e.message)`),
    /** a page of swyr in a new tab, with its text once it has some */
    async open(w, address) {
      await h.inWin(w, 'tab.new', { url: address })
      return until(() => h.page(address, 'document.body.innerText.length > 40 && document.body.innerText'), address)
    },
    text: (address) => h.page(address, 'document.body.innerText')
  }
  return h
}

/** a second profile with a space of its own: the window is in the first one again afterwards */
async function twoProfiles(h) {
  const s = await h.state()
  const w = s.windows[0].id
  const home = { id: s.windows[0].activeSpaceId }
  home.profile = s.spaces.find((x) => x.id === home.id).profileId
  const work = { profile: await h.t.dispatch('profile.new', { name: 'Work' }) }
  work.id = await h.inWin(w, 'profile.switch', { id: work.profile })
  await h.t.waitFor((x) => x.windows[0].activeSpaceId === work.id && x.spaces.find((y) => y.id === work.id)?.profileId === work.profile, 'the second profile')
  const go = async (space) => {
    await h.inWin(w, 'space.switch', { id: space.id })
    await h.t.waitFor((x) => x.windows[0].activeSpaceId === space.id, 'the space')
  }
  /** in Work: a page visited and left open, one visited and closed; in the first profile the same */
  const browse = async () => {
    await go(work)
    await h.visit(w, at('zebra-workopen'))
    await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-workshut')) })
    await go(home)
    await h.visit(w, at('zebra-homeopen'))
    await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-homeshut')) })
    await h.t.waitFor((x) => x.archive.length === 2, 'both closed tabs')
  }
  await go(home)
  return { w, home, work, go, browse }
}
const visited = async (h, profileId) => {
  // (what the app itself has, read from the files it writes)
  await sleep(1100)
  const f = path.join(h.t.userData, 'history', `${profileId}.json`)
  return fs.existsSync(f) ? [...new Set(JSON.parse(fs.readFileSync(f, 'utf8')).map((v) => v.url.split('/').pop()))].sort() : []
}
const urlsOf = (r) => (Array.isArray(r) ? r.map((x) => x.url.split('/').pop()).sort() : r)

await part('A1', 'the command bar offers the history and the closed tabs of its window\'s profile', async (h) => {
  const { w, home, work, go, browse } = await twoProfiles(h)
  await browse()
  for (const [space, name, other] of [[home, 'home', 'work'], [work, 'work', 'home'], [home, 'home', 'work']]) {
    await go(space)
    await h.openBar(w)
    await h.type('zebra')
    // (an open tab is listed as a tab and not in history; one of another profile's space is offered as a tab, as before)
    assert.deepEqual(await h.offered('history'), [`zebra-${name}shut`], `history in ${name}`)
    assert.deepEqual(await h.offered('archive'), [`zebra-${name}shut`], `closed tabs in ${name}`)
    await h.type(`zebra-${other}`)
    assert.deepEqual([await h.offered('history'), await h.offered('archive')], [[], []], `${other} in ${name}`)
    // Search Open Tabs has open tabs and nothing else
    await h.openBar(w, 'tabs')
    await h.type('zebra')
    await sleep(500)
    assert.deepEqual([...new Set((await h.rows()).map(([k]) => k))], ['tab'])
    await h.inWin(w, 'overlay.close')
  }
  const priv = await h.t.dispatch('window.newIncognito', {})
  await h.t.waitFor((s) => s.windows.length === 2, 'the private window')
  await h.inWin(priv, 'tab.close', { id: await h.visit(priv, at('zebra-private')) })
  await h.openBar(priv)
  await h.type('zebra')
  assert.deepEqual(await h.offered('archive'), ['zebra-private'], 'closed tabs in a private window')
  const rows = await h.offered('history')
  assert.ok(rows.includes('zebra-homeshut') && !rows.includes('zebra-private'), 'history in a private window: ' + rows.join())
})

await part('A2', 'a page of swyr gets no other profile\'s history by naming it', async (h) => {
  const { w, work, browse } = await twoProfiles(h)
  await browse()
  await h.openBar(w)
  const mine = ['zebra-homeopen', 'zebra-homeshut']
  for (const payload of [{ query: 'zebra' }, { query: 'zebra', profileId: work.profile }, { query: 'zebra', profileId: 'nobody' }])
    assert.deepEqual(urlsOf(await h.invokeIn('swyr://overlay', 'history.query', payload)), mine, 'the bar: ' + JSON.stringify(payload))
  await h.inWin(w, 'overlay.close')
  await h.open(w, 'swyr://history/')
  assert.deepEqual(urlsOf(await h.invokeIn('swyr://history', 'history.query', { query: 'zebra', profileId: work.profile })), mine, 'the history page')
  // nor does it take anything from it
  assert.equal(await h.invokeIn('swyr://history', 'history.remove', { url: at('zebra-workshut'), profileId: work.profile }), 0)
  await h.invokeIn('swyr://history', 'history.clear', { profileId: work.profile })
  assert.deepEqual(await visited(h, work.profile), ['zebra-workopen', 'zebra-workshut'])
})

await part('A3', 'the history page is for the profile of its window', async (h) => {
  const { w, home, work, go, browse } = await twoProfiles(h)
  const file = path.join(tmpDir('swyr-hist180-'), 'zebra-file.html')
  fs.writeFileSync(file, '<!doctype html><title>File zebra-file</title><p>file</p>')
  const local = pathToFileURL(file).href
  await go(work)
  await h.visit(w, local)
  await browse()
  const text = await h.open(w, 'swyr://history/')
  const shown = await until(async () => ((await h.text('swyr://history')) ?? text).includes('zebra-homeshut') && h.text('swyr://history'), 'the rows')
  assert.ok(shown.includes('zebra-homeopen'), shown)
  assert.doesNotMatch(shown, /zebra-(work|file)/, 'rows of the other profile')
  const tabs = (await h.state()).items.length
  assert.match(String(await h.invokeIn('swyr://history', 'history.visit', { url: local })), /^(refused|false)/, 'a file the other profile visited')
  assert.equal((await h.state()).items.length, tabs, 'a tab opened')
  // Delete on a row and Clear History, as a click does
  await h.page('swyr://history', `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Clear History')).click()`)
  await sleep(200)
  await h.page('swyr://history', `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Clear History').click()`)
  await until(async () => !(await h.text('swyr://history')).includes('zebra-homeshut'), 'the rows gone')
  assert.deepEqual(await visited(h, home.profile), [])
  assert.deepEqual(await visited(h, work.profile), ['zebra-file.html', 'zebra-workopen', 'zebra-workshut'], 'Clear History took from the other profile')
  // the tabs of the other profile keep the pages they can go back to, and the file opens there
  await go(work)
  await h.open(w, 'swyr://history/')
  const id = await until(async () => {
    const r = await h.page('swyr://history', `window.swyr.invoke('history.visit', { url: ${JSON.stringify(local)} }).catch(() => null)`, `document.body.innerText.includes('zebra-work')`)
    return typeof r === 'string' && r
  }, 'the file from its own history')
  await h.t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'File zebra-file', 'the file')
})

await part('A4', 'the Archive, the Library and Clear archive are for the profile of the window', async (h) => {
  const { w, work, go, browse } = await twoProfiles(h)
  await browse()
  const entries = Object.fromEntries((await h.state()).archive.map((a) => [a.item.url.split('/').pop(), a.id]))
  for (const address of ['swyr://archive/', 'swyr://library/#archive']) {
    await h.open(w, address)
    const shown = await until(async () => ((await h.text(address)) ?? '').includes('zebra-homeshut') && h.text(address), address)
    assert.doesNotMatch(shown, /zebra-work/, address)
  }
  const theirs = entries['zebra-workshut']
  for (const command of ['archive.restore', 'archive.delete']) assert.equal(await h.invokeIn('swyr://archive', command, { id: theirs }), false, command)
  assert.equal(await h.invokeIn('swyr://archive', 'archive.clear'), 1, 'cleared')
  assert.deepEqual((await h.state()).archive.map((a) => a.id), [theirs], 'Clear archive')
  await go(work)
  await h.open(w, 'swyr://archive/')
  await until(async () => h.page('swyr://archive', 'true', `document.body.innerText.includes('zebra-workshut')`), 'the entry in its own profile')
})

await part('A5', 'Reopen Closed Tab stays in the profile of the window', async (h) => {
  const { w, home, work, go } = await twoProfiles(h)
  await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-homeshut')) })
  await go(work)
  await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-workone')) })
  await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-worktwo')) })
  await go(home)
  await h.inWin(w, 'tab.new', { url: at('zebra-here') })
  const back = await h.inWin(w, 'tab.reopen')
  let s = await h.state()
  const item = s.items.find((i) => i.id === back)
  assert.deepEqual([item?.url, item?.profileId, s.windows[0].activeSpaceId], [at('zebra-homeshut'), home.profile, home.id])
  assert.equal(await h.inWin(w, 'tab.reopen'), false, 'there is none left in this profile')
  s = await h.state()
  assert.deepEqual([s.windows[0].activeSpaceId, s.archive.length], [home.id, 2])
  await go(work)
  const theirs = await h.inWin(w, 'tab.reopen')
  s = await h.state()
  assert.deepEqual([s.items.find((i) => i.id === theirs)?.url, s.items.find((i) => i.id === theirs)?.profileId], [at('zebra-worktwo'), work.profile])
})

await part('A6', 'a closed tab whose space went to another profile comes back in its own', async (h) => {
  const { w, home, work, go } = await twoProfiles(h)
  const second = await h.inWin(w, 'space.new', { name: 'Second', profileId: home.profile })
  await go({ id: second })
  await h.inWin(w, 'tab.close', { id: await h.visit(w, at('zebra-moved')) })
  await go(home)
  await h.t.dispatch('space.edit', { id: second, profileId: work.profile })
  await h.t.waitFor((s) => s.spaces.find((x) => x.id === second).profileId === work.profile, 'the space moved')
  await go({ id: second })
  assert.equal(await h.inWin(w, 'tab.reopen'), false, 'offered in the other profile')
  await go(home)
  const id = await h.inWin(w, 'tab.reopen')
  const it = (await h.state()).items.find((i) => i.id === id)
  assert.deepEqual([it?.url, it?.profileId, it?.spaceId], [at('zebra-moved'), home.profile, home.id])
})

await part('A7', 'what a profile that is gone left is offered and can be cleared', async (h) => {
  const { browse, home } = await twoProfiles(h)
  await browse()
  const userData = h.t.userData
  await h.t.close({ keepProfile: true })
  const file = path.join(userData, 'state.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  const old = saved.archive.find((a) => a.item.url.endsWith('zebra-homeshut'))
  saved.archive.push({ ...old, id: 'arch_gone', item: { ...old.item, id: 'tab_gone', url: at('zebra-goneshut'), profileId: 'profile_gone' } })
  fs.writeFileSync(file, JSON.stringify(saved))
  const left = path.join(userData, 'history', 'profile_gone.json')
  fs.writeFileSync(left, JSON.stringify([{ url: at('zebra-goneopen'), title: 'Page zebra-goneopen', visitedAt: Date.now() - 1000 }]))
  const t = await launch({ userData })
  try {
    const g = helpers(t)
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    const w = (await t.state()).windows[0].id
    await g.openBar(w)
    await g.type('zebra')
    assert.deepEqual([await g.offered('history'), await g.offered('archive')], [['zebra-goneopen', 'zebra-homeshut'], ['zebra-goneshut', 'zebra-homeshut']])
    const back = await g.inWin(w, 'archive.restore', { id: 'arch_gone' })
    assert.equal((await t.state()).items.find((i) => i.id === back)?.profileId, home.profile)
    await g.inWin(w, 'history.clear', {})
    await sleep(1100)
    assert.deepEqual(JSON.parse(fs.readFileSync(left, 'utf8')), [], 'Clear History')
  } finally {
    await t.close()
  }
})

/**
 * a launch on a profile whose history file has these visits, with the history page in a tab of its window. beside: what
 * other files there have, by the end of their names; after: is given the files of the history once the app has quit; mode:
 * of the history file while the app runs
 */
async function damagedHistory(h, visits, fn, beside = {}, after = () => undefined, mode = 0o600) {
  const s = await h.state()
  const { profileId } = s.spaces.find((x) => x.id === s.windows[0].activeSpaceId)
  const userData = h.t.userData
  await h.t.close({ keepProfile: true })
  const file = path.join(userData, 'history', `${profileId}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(visits))
  for (const [end, text] of Object.entries(beside)) fs.writeFileSync(file + end, text)
  fs.chmodSync(file, mode)
  const t = await launch({ userData })
  try {
    const g = helpers(t)
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    await g.inWin((await t.state()).windows[0].id, 'tab.new', { url: 'swyr://history/' })
    const rows = () => g.page('swyr://history', `[...document.querySelectorAll('[data-history-entry]')].map((r) => r.dataset.url.split('/').pop())`)
    await fn(g, async (want, label) => {
      let last
      for (const end = Date.now() + 8000; Date.now() < end; await sleep(100)) if (JSON.stringify((last = await rows())) === JSON.stringify(want)) return
      assert.deepEqual(last, want, `${label}; the page has: ${await g.page('swyr://history', 'document.body.innerText')}`)
    })
    await t.close({ keepProfile: true })
    fs.chmodSync(file, 0o600)
    const dir = path.dirname(file)
    after(Object.fromEntries(fs.readdirSync(dir).map((f) => [f.replace(profileId, 'profile'), fs.readFileSync(path.join(dir, f), 'utf8')])))
  } finally {
    await t.close()
    fs.chmodSync(file, 0o600)
  }
}
const DAY = 24 * 60 * 60 * 1000

await part('A8', 'the history page shows a history that has an entry whose title is no text, also in a search', async (h) => {
  const visits = [
    { url: at('zebra-title'), title: { text: 'Page' }, visitedAt: Date.now() - 3 * DAY },
    { url: at('zebra-other'), title: 'Page zebra-other', visitedAt: Date.now() - 2000 },
    { url: at('zebra-title'), title: 'Page zebra-title', visitedAt: Date.now() - 1000 }
  ]
  await damagedHistory(h, visits, async (g, shown) => {
    const search = (q) =>
      g.page('swyr://history', `(() => { const i = document.querySelector('input[aria-label="Search history"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(q)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    await shown(['zebra-title', 'zebra-other', 'zebra-title'], 'the rows')
    await search('zebra-title')
    await shown(['zebra-title', 'zebra-title'], 'the rows of a search')
    await search('')
    await shown(['zebra-title', 'zebra-other', 'zebra-title'], 'the rows again')
  })
})

await part('A9', 'the history page shows an entry whose time is no date as the oldest, and removes it alone', async (h) => {
  const visits = [
    { url: at('zebra-time'), title: 'Page zebra-time', visitedAt: Date.now() - 2000 },
    { url: at('zebra-time'), title: 'Page zebra-time', visitedAt: 1e300 },
    { url: at('zebra-other'), title: 'Page zebra-other', visitedAt: Date.now() - 1000 }
  ]
  await damagedHistory(h, visits, async (g, shown) => {
    await until(async () => /zebra-other/.test((await g.text('swyr://history')) ?? ''), 'the rows')
    const text = await g.text('swyr://history')
    const damaged = await g.page('swyr://history', `(() => { const of = [...document.querySelectorAll('[data-history-entry]')].filter((r) => r.dataset.url.endsWith('zebra-time')); const r = of.find((x) => /invalid/i.test(x.innerText)) ?? of.at(-1); r.querySelector('button').click(); return true })()`)
    assert.equal(damaged, true)
    await shown(['zebra-other', 'zebra-time'], 'the rows after Remove on the damaged one')
    assert.doesNotMatch(text, /invalid/i)
  })
})

/** entries of a history file that the app cannot use: no address, or a time that is no number */
const unusable = () => [
  { url: at('zebra-text'), title: 'Page zebra-text', visitedAt: 'yesterday' },
  { url: at('zebra-none'), title: 'Page zebra-none' },
  { url: [at('zebra-list')], title: 'Page zebra-list', visitedAt: Date.now() },
  { title: at('zebra-title'), visitedAt: Date.now() }
]
const allTime = (root) => `(() => { const s = document.querySelector('${root} [aria-label="Time range"]'); if (!s) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'all'); s.dispatchEvent(new Event('change', { bubbles: true })); return true })()`
const press = (label) => `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === '${label}' && !x.disabled); b?.click(); return Boolean(b) })()`
/** the files that still name a page of the fixture */
const naming = (files) => Object.keys(files).filter((f) => files[f].includes('zebra'))

await part('A10', 'Clear Browsing Data for all time leaves no address of a history with entries the app can use and entries it cannot', async (h) => {
  await damagedHistory(
    h,
    [...unusable(), { url: at('zebra-row'), title: 'Page zebra-row', visitedAt: Date.now() - 1000 }],
    async (g, shown) => {
      const w = (await g.state()).windows[0].id
      await shown(['zebra-row'], 'the row')
      // (the file is written once more without what the app cannot use: what is in it after that goes by the clear)
      const dir = path.join(g.t.userData, 'history')
      const onDisk = () => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
      await until(() => !onDisk().includes('zebra-text'), 'the file without the entries that cannot be used')
      await sleep(500)
      assert.ok(onDisk().includes(at('zebra-row')), 'the row is on disk before the clear')
      await g.inWin(w, 'browsingData.open')
      const sheet = (code) => g.page('swyr://overlay', code, `Boolean(document.querySelector('[role="dialog"] [aria-label="Time range"]'))`)
      await until(() => sheet(allTime('[role="dialog"]')), 'the sheet')
      await until(() => sheet(`document.querySelector('[role="dialog"] [aria-label="Time range"]').value === 'all'`), 'All time')
      assert.equal(await sheet(press('Clear Data')), true)
      await g.t.waitFor((s) => s.windows[0].overlay?.kind !== 'dialog', 'the sheet closed')
    },
    {},
    (files) => assert.deepEqual([naming(files), files['profile.json']], [[], '[]'])
  )
})

await part('A11', 'Clear History for all time on the history page leaves no address in any file of the history', async (h) => {
  const text = `[${JSON.stringify({ url: at('zebra-copy'), title: 'Page zebra-copy', visitedAt: Date.now() })}`
  await damagedHistory(
    h,
    [...unusable(), { url: at('zebra-row'), title: 'Page zebra-row', visitedAt: Date.now() - 1000 }],
    async (g, shown) => {
      await shown(['zebra-row'], 'the row')
      const page = (code) => g.page('swyr://history', code)
      await until(() => page(press('Clear History…')), 'the button')
      await until(() => page(allTime('')), 'the time range')
      await until(() => page(press('Clear History')), 'the second button')
      await shown([], 'no rows')
    },
    { '.tmp': text, '.corrupt-1700000000000': text },
    (files) => assert.deepEqual([naming(files), files['profile.json']], [[], '[]'])
  )
})

await part('A12', 'a clear of a time range says that not everything was cleared when the history file could not be read', async (h) => {
  const visits = [{ url: at('zebra-row'), title: 'Page zebra-row', visitedAt: Date.now() - 1000 }]
  await damagedHistory(
    h,
    visits,
    async (g, shown) => {
      const w = (await g.state()).windows[0].id
      await shown([], 'no row')
      const message = async (command, payload) => {
        await g.inWin(w, command, payload)
        const { message } = (await g.t.waitFor((s) => s.windows[0].overlay?.kind === 'toast', 'the message')).windows[0].overlay
        await g.inWin(w, 'overlay.close')
        return message
      }
      const kinds = { cookies: false, cache: false, downloads: false }
      const said = [await message('history.clear', { from: Date.now() - DAY }), await message('browsingData.clear', { range: 'day', ...kinds })]
      assert.deepEqual(said.map((x) => x.startsWith('Not everything was cleared')), [true, true], said.join(' | '))
      const file = fs.readdirSync(path.join(g.t.userData, 'history')).find((f) => f.endsWith('.json'))
      const kept = path.join(g.t.userData, 'history', file)
      fs.chmodSync(kept, 0o600)
      assert.deepEqual(JSON.parse(fs.readFileSync(kept, 'utf8')), visits, 'the file stays as it is')
      fs.chmodSync(kept, 0o000)
      assert.equal(await message('browsingData.clear', { range: 'all', ...kinds }), 'Browsing data cleared')
    },
    {},
    (files) => assert.deepEqual([naming(files), files['profile.json']], [[], '[]']),
    0o000
  )
})

await part('A13', 'the history page clears a history that shows no row there', async (h) => {
  const userData = h.t.userData
  await h.t.close({ keepProfile: true })
  const dir = path.join(userData, 'history')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'profile_gone.json'), `[${JSON.stringify({ url: at('zebra-gone'), title: 'Page zebra-gone', visitedAt: Date.now() })}`)
  const left = () => fs.readdirSync(dir).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('zebra'))
  const t = await launch({ userData })
  try {
    const g = helpers(t)
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    await g.inWin((await t.state()).windows[0].id, 'tab.new', { url: 'swyr://history/' })
    const page = (code) => g.page('swyr://history', code)
    await until(async () => /No history yet/.test((await g.text('swyr://history')) ?? ''), 'the empty history page')
    assert.equal(left().length, 2, 'the file and the copy made of it')
    await until(() => page(press('Clear History…')), 'the button')
    await until(() => page(allTime('')), 'the time range')
    await until(() => page(press('Clear History')), 'the second button')
    await until(() => left().length === 0, 'nothing left of it')
    await until(() => page(`[...document.querySelectorAll('button')].some((x) => x.textContent.trim() === 'Clear History…' && x.disabled)`), 'the button off, as there is nothing to clear')
  } finally {
    await t.close()
  }
})

// ----- a user name and password in front of a host
const SECRET = 'hunter2'
/** the files of the profile folder that hold the password, in any case and form it can be written in */
const filesWith = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true, recursive: true }).flatMap((e) => {
    const f = path.join(e.parentPath, e.name)
    try {
      return e.isFile() && fs.readFileSync(f).includes(SECRET) ? [path.relative(dir, f)] : []
    } catch {
      return []
    }
  })
const searches = () => requests.filter((r) => r.path === '/find' || r.path === '/suggest').map((r) => r.q)

async function signIns(h) {
  await h.t.dispatch('settings.set', { searchEngine: at('find?q=%s'), searchSuggest: at('suggest?q=%s') })
  const w = (await h.state()).windows[0].id
  requests.length = 0
  return {
    w,
    /** Enter in the open bar */
    enter: (modifiers = []) =>
      h.ev(async ({ webContents }, mods) => {
        for (const wc of webContents.getAllWebContents()) {
          if (wc.isDestroyed() || !wc.getURL().startsWith('swyr://overlay')) continue
          if (!(await wc.executeJavaScript(`Boolean(document.querySelector('[cmdk-input]'))`, true))) continue
          for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Enter', modifiers: mods })
        }
      }, modifiers),
    /** the page at a path of this test's server is the selected tab, with the notice, which is closed again: a later one is new */
    async opened(name, host = `127.0.0.1:${PORT}`) {
      const s = await h.t.waitFor((x) => x.items.find((i) => i.id === x.windows[0].activeItemId)?.title === 'Page ' + name, name, 8000)
      const it = s.items.find((i) => i.id === s.windows[0].activeItemId)
      assert.equal(it.url, `http://${host}/${name}`)
      await until(async () => (await h.state()).windows[0].overlay?.message === 'The user name and password were left out', 'the notice', 4000)
      await h.t.dispatch('overlay.close', {})
      await until(async () => !(await h.state()).windows[0].overlay, 'the notice closed', 4000)
      assert.deepEqual(requests.filter((r) => r.path === '/' + name).map((r) => r.auth), [null], 'one request, without them')
      assert.deepEqual(searches(), [], 'searched for')
      return it.id
    },
    /** nothing the app keeps or says has the password */
    async clean() {
      const s = JSON.stringify(await h.state())
      assert.ok(!s.includes(SECRET), 'in the state')
      const shown = await h.ev(async ({ webContents }) => (await Promise.all(webContents.getAllWebContents().map(async (x) => [x.getURL(), x.getTitle(), await x.executeJavaScript('document.documentElement.outerHTML', true).catch(() => '')]))).flat().join(' '))
      assert.ok(!shown.includes(SECRET), 'in a page, its address or its title')
      assert.ok(!requests.some((r) => r.url.includes(SECRET)), 'in a request')
      await sleep(1500)
      assert.deepEqual(filesWith(h.t.userData), [], 'files')
      assert.ok(!h.log().includes(SECRET), 'in the log')
    }
  }
}

await part('B1', 'user:password@host in the command bar opens the host without them', async (h) => {
  const b = await signIns(h)
  let n = 0
  const host = `127.0.0.1:${PORT}`
  for (const typed of [`admin:${SECRET}@${host}/sign1`, `"admin:${SECRET}@${host}/sign2".`, `admin\uff1a${SECRET}\uff20${host}/sign3`]) {
    await h.openBar(b.w)
    await h.type(typed)
    await sleep(400)
    const rows = await h.rows()
    assert.ok(rows[0][0] === 'url' && rows[0][1].startsWith(`127.0.0.1:${PORT}/sign${++n}`), JSON.stringify(rows[0]))
    assert.deepEqual(rows.filter(([k, text]) => k === 'search' || text.includes(SECRET)), [], 'a row that searches for it')
    await b.enter()
    await b.opened('sign' + n)
  }
  await b.clean()
})

await part('B2', 'the same over the current tab, with Cmd+Enter and on the New Tab page', async (h) => {
  const b = await signIns(h)
  await h.openBar(b.w, 'current')
  await h.type(`admin:${SECRET}@localhost:${PORT}/here`)
  await b.enter()
  const id = await b.opened('here', `localhost:${PORT}`)
  await h.openBar(b.w, 'current')
  await h.type(`admin:${SECRET}@127.0.0.1:${PORT}/there`)
  await b.enter(['meta'])
  assert.notEqual(await b.opened('there'), id, 'Cmd+Enter opens a tab')
  await h.inWin(b.w, 'tab.new', {})
  const field = `document.querySelector('input[aria-label="Search or enter an address"]')`
  await until(() => h.page('swyr://newtab', `Boolean(${field})`), 'the New Tab page')
  await h.ev(
    async ({ webContents }, [f, text]) => {
      const wc = webContents.getAllWebContents().find((x) => x.getURL().startsWith('swyr://newtab'))
      await wc.executeJavaScript(`${f}.focus()`, true)
      await wc.insertText(text)
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Enter' })
    },
    [field, `admin:${SECRET}@127.0.0.1:${PORT}/newtab`]
  )
  await b.opened('newtab')
  const tabs = (await h.state()).items.length
  assert.equal(await h.t.dispatch('link.openExternal', { url: `admin:${SECRET}@127.0.0.1:${PORT}/app` }), false)
  assert.equal((await h.state()).items.length, tabs)
  assert.deepEqual(searches(), [])
  await b.clean()
})

const HELD = 'This may hold a password, so it is not opened or searched.'

await part('B3', 'text that may hold a password is held, ordinary searches are not', async (h) => {
  const b = await signIns(h)
  const tabs = async () => (await h.state()).items.map((i) => [i.id, i.url])
  const before = await tabs()
  // the message, once, after nothing was showing: it is closed again, so that a later one is a new one
  const told = async (act) => {
    await until(async () => !(await h.state()).windows[0].overlay, 'no message before', 8000)
    const answer = await act()
    await until(async () => (await h.state()).windows[0].overlay?.message === HELD, 'the message', 4000)
    await h.t.dispatch('overlay.close', {})
    return answer
  }
  for (const mode of ['new', 'current']) {
    await h.openBar(b.w, mode)
    for (const typed of [`admin:${SECRET}@nas`, `admin:p@${SECRET}.example?@nas`, `admin:1234#${SECRET}@127.0.0.1:${PORT}`, `admin:${SECRET}@1.2.3`, `ftp://admin:${SECRET}@files.example`, `jane.doe:2024?${SECRET}@nas`]) {
      await h.type(typed)
      await sleep(300)
      assert.deepEqual((await h.rows()).filter(([k]) => k === 'url' || k === 'search' || k === 'suggestion').map(([k, text]) => [k, text.trim()]), [['url', HELD]], typed)
      for (const mods of [[], ['meta']]) {
        await b.enter(mods)
        await sleep(200)
      }
      assert.ok(await h.bar(`(() => { const x = document.querySelector('[data-kind="url"] span'); return x.scrollWidth <= x.clientWidth && x.innerText.length > 50 })()`), 'the whole message shows')
      // the bar stays, with the text in it
      assert.equal(await h.bar(`document.querySelector('[cmdk-input]').value`), typed)
    }
    await h.t.dispatch('overlay.close', {})
  }
  // a single name after the @ is no certain host, with a full stop at its end or without
  assert.equal(await told(() => h.inWin(b.w, 'tab.navigate', { input: `admin:${SECRET}@nas.` })), false)
  // the menu of a selection
  assert.deepEqual(await tabs(), before)
  assert.deepEqual(requests, [])
  const id = await h.inWin(b.w, 'tab.new', { url: at('words') })
  await h.t.waitFor((x) => x.items.find((i) => i.id === id)?.title === 'Page words', 'words', 8000)
  const pick = async (text) => {
    await h.ev(({ webContents }, [u, x]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: x, linkURL: '', srcURL: '', pageURL: u, frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, titleText: '', linkText: '', frame: null })
    }, [at('words'), text])
    assert.equal(await h.t.dispatch('contextMenu.click', { label: `Search for "${text.length > 24 ? text.slice(0, 24) + '…' : text}"` }), true, 'the menu has it')
  }
  const listed = await tabs()
  await told(() => pick(`admin:${SECRET}@nas`))
  assert.deepEqual(await tabs(), listed)
  await pick(`admin:${SECRET}@127.0.0.1:${PORT}/picked`)
  await b.opened('picked')
  // the New Tab page
  await h.inWin(b.w, 'tab.new', {})
  const field = `document.querySelector('input[aria-label="Search or enter an address"]')`
  await until(() => h.page('swyr://newtab', `Boolean(${field})`), 'the New Tab page')
  await h.t.dispatch('overlay.close', {})
  await told(() =>
    h.ev(
      async ({ webContents }, [f, text]) => {
        const wc = webContents.getAllWebContents().find((x) => x.getURL().startsWith('swyr://newtab'))
        await wc.executeJavaScript(`${f}.focus()`, true)
        await wc.insertText(text)
        for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Enter' })
      },
      [field, `admin:${SECRET}@nas`]
    )
  )
  assert.ok(await h.page('swyr://newtab', `Boolean(${field})`), 'the New Tab page stays')
  assert.deepEqual(searches(), [])
  await h.inWin(b.w, 'tab.navigate', { url: at('words') })
  await b.clean()
  for (const text of ['someone@example.com', '@someone', 'a @ b', 'what is a:b@c', 'site:host.example/@name', 'inurl:/@a/b']) {
    await h.openBar(b.w)
    await h.type(text)
    await sleep(300)
    const rows = (await h.rows()).filter(([k]) => k === 'url' || k === 'search')
    assert.deepEqual(rows.map(([, words]) => words.replace(/ ?Open $| ?Open$/, '').trim()), [`Search for "${text}"`])
    const from = requests.length
    await b.enter()
    const hit = await until(() => requests.slice(from).find((x) => x.path === '/find'), text)
    assert.equal(hit.q, text)
  }
  for (const [typed, page] of [[`http://admin:${SECRET}@127.0.0.1:${PORT}/typed`, 'typed'], [`"http://admin:${SECRET}@127.0.0.1:${PORT}/quoted".`, 'quoted']]) {
    await h.openBar(b.w)
    await h.type(typed)
    await sleep(300)
    assert.deepEqual((await h.rows()).map(([k]) => k).filter((k) => k === 'url' || k === 'search'), ['url'])
    const from = requests.length
    await b.enter()
    await until(() => requests.slice(from).some((x) => x.path === '/' + page), typed)
    assert.deepEqual(requests.slice(from).filter((x) => x.path === '/find' || x.path === '/suggest'), [])
  }
})

await part('B4', 'typed key by key, nothing after the colon is sent', async (h) => {
  const b = await signIns(h)
  const keyed = async (text) => {
    await h.openBar(b.w)
    await h.type('')
    let so = ''
    for (const key of text) {
      so += key
      await h.ev(async ({ webContents }, c) => {
        for (const wc of webContents.getAllWebContents()) {
          if (wc.isDestroyed() || !wc.getURL().startsWith('swyr://overlay')) continue
          if (!(await wc.executeJavaScript(`Boolean(document.querySelector('[cmdk-input]'))`, true))) continue
          if (c > '~') await wc.insertText(c)
          else wc.sendInputEvent({ type: 'char', keyCode: c })
        }
      }, key)
      await until(async () => (await h.bar(`document.querySelector('[cmdk-input]').value`)) === so, 'typed ' + so, 4000)
      // (longer than the bar waits before it asks for suggestions)
      await sleep(170)
    }
  }
  const asked = () => requests.filter((x) => x.path !== '/favicon.ico').map((x) => x.q ?? x.path)
  // (another user name each time: an answer for the same words is not asked for again)
  for (const [user, rest, page] of [['admin', `:${SECRET}@127.0.0.1:${PORT}/keys1`, 'keys1'], ['boss', `\uff1a${SECRET}\uff20127.0.0.1:${PORT}/keys2`, 'keys2'], ['carl', `:p@${SECRET}.example?@nas`, null]]) {
    requests.length = 0
    await keyed(user + rest)
    assert.ok(asked().includes(user), 'the stand-in hears what is typed before the colon: ' + JSON.stringify(asked()))
    assert.deepEqual(asked().filter((q) => !(user + rest[0]).startsWith(q)), [], user + rest)
    requests.length = 0
    await b.enter()
    if (page) await b.opened(page)
    else await sleep(500)
    assert.deepEqual(asked(), page ? ['/' + page] : [], 'after Enter')
  }
  await h.t.dispatch('overlay.close', {})
  await b.clean()
})

server.close()
if (failed.length) {
  console.log(`hist180: failed: ${[...new Set(failed)].join(', ')}`)
  process.exit(1)
}
console.log('hist180: all parts passed')
