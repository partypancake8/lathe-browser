// A navigation swyr starts while the page's own navigation is about to commit (BUGS.md rows 720 and 721). Hidden
// launches with temporary profiles and local pages only. Each part sweeps the moment swyr's navigation is asked for
// (0 to 15 ms after the page starts its own), so that some land between the page's response and its commit, the
// moment the engine loses a navigation swyr starts: it never begins, and the tab stays loading for ever.
//   S1  a plain address load lost that way is started again: the tab ends on the address it was sent to and stops
//       loading.
//   S2  a Reload lost that way after a form was sent with POST is not started again: the form reaches the server
//       exactly once (a reload of the page that came in its place would send it again) and the tab stops loading.
//   S3  a Back lost that way is not started again: the tab ends on the page the page itself went to, not on an
//       earlier entry, and no request follows.
//   S4  a link the person clicks right after the page's commit, while a lost address load is being watched, and
//       whose server answers only after 1 s, is not stopped: the tab ends on the link and its request completes.
//   S5  an address whose server answers 204 (no page: nothing commits, fails or downloads) is requested exactly once
//       for each lost load, over 20 lost loads: a load made again is never made a third time once it began.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('settle', 25)
const failures = []
async function part(name, fn) {
  // SETTLE_ONLY=S4 runs one part alone
  if (process.env.SETTLE_ONLY && !name.startsWith(process.env.SETTLE_ONLY + ' ')) return
  console.log('settle:', name)
  try {
    await fn()
    console.log('settle: PASS', name)
  } catch (err) {
    console.log('settle: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const page = (title, body) => `<!doctype html><title>${title}</title>${body}`
/** every request the server got: path with query, method, the attempt it names, when, and whether it was answered */
const log = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  const e = { path: req.url, method: req.method, at: Date.now(), answered: false, aborted: false, body: '' }
  log.push(e)
  res.on('finish', () => (e.answered = true))
  res.on('close', () => (e.aborted = !e.answered))
  const send = (title, body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(page(title, body))
  }
  if (p === '/favicon.ico') {
    res.writeHead(404)
    return res.end()
  }
  if (p === '/form') return send('Form', `<form method="get" action="/done"><input name="i" value="${u.searchParams.get('i')}"><button id="b">get</button></form>`)
  if (p === '/postform') return send('Post form', `<form method="post" action="/posted"><input name="i" value="${u.searchParams.get('i')}"><button id="b">send</button></form>`)
  if (p === '/posted') {
    req.setEncoding('utf8')
    req.on('data', (d) => (e.body += d))
    return req.on('end', () => send('Posted', '<p>thanks</p>'))
  }
  if (p === '/done') return send('Done', `<a id="slow" href="/slowlink?i=${u.searchParams.get('i')}">slow link</a>`)
  if (p === '/slowlink') return setTimeout(() => send('Slow link', '<p>late</p>'), 1000)
  if (p === '/nocontent') {
    res.writeHead(204)
    return res.end()
  }
  if (p === '/frames') return send('Frames', '<iframe src="/one"></iframe><iframe src="/two"></iframe>')
  send(p.slice(1) || 'Page', '<p>a plain page</p>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`
const ATTEMPTS = Number(process.env.SETTLE_ATTEMPTS) || 64

/** the tab's page, its address and whether it is loading */
const tabState = (t) =>
  t.app.evaluate(({ webContents }) => {
    const w = webContents.getAllWebContents().find((x) => /^http:\/\/127\.0\.0\.1:\d+\//.test(x.getURL()))
    return w ? { url: w.getURL(), loading: w.isLoading() } : null
  })

/** waits until the tab stops loading, on `url` when one is given (5 s at most), and gives its state */
async function settled(t, url) {
  const t0 = Date.now()
  let end = null
  while (Date.now() - t0 < 5000) {
    await sleep(100)
    end = await tabState(t)
    if (end && !end.loading && (!url || end.url === url)) break
  }
  return end
}

/**
 * one attempt: arms the main process to run `command` (a swyr command) `delay` ms after the page starts its own
 * navigation, clicks the page's button, and records the main frame's navigation starts and commits from then on
 */
async function attempt(t, { delay, command, payload, onCommitOf, click }) {
  await t.app.evaluate(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((w) => /^http:\/\/127\.0\.0\.1:\d+\//.test(w.getURL()))
    if (!wc) throw new Error('no page')
    const g = globalThis
    const rec = (g.__settle = { asked: 0, events: [] })
    wc.once('will-navigate', () =>
      setTimeout(() => {
        rec.asked = Date.now()
        void g.__swyr.dispatch(a.command, a.payload)
      }, a.delay)
    )
    const onStart = (d) => d.isMainFrame && rec.events.push({ kind: 'start', at: Date.now(), url: d.url, byPage: Boolean(d.initiator), same: d.isSameDocument })
    const onCommit = (_e, url) => {
      rec.events.push({ kind: 'commit', at: Date.now(), url })
      // a link the person clicks in the page that just came in
      if (a.onCommitOf && url.includes(a.onCommitOf) && !rec.clicked) {
        rec.clicked = true
        setTimeout(() => {
          rec.events.push({ kind: 'click', at: Date.now() })
          wc.mainFrame.executeJavaScript(a.click, true).catch(() => undefined)
        }, 30)
      }
    }
    wc.on('did-start-navigation', onStart)
    wc.on('did-navigate', onCommit)
    setTimeout(() => {
      wc.off('did-start-navigation', onStart)
      wc.off('did-navigate', onCommit)
    }, 6000)
  }, { delay, command, payload, onCommitOf, click })
  await t.app.evaluate(() => globalThis.__swyr.evalInActiveTab(`setTimeout(() => document.getElementById('b').click(), 0); 1`))
}

/**
 * what became of swyr's navigation in an attempt: 'raced' when the page's navigation (to `pageUrl`) committed after
 * swyr's was asked for, and 'lost' when, besides, nothing swyr started began in the main frame up to `until` ms after
 * that commit (or up to the click, when one was made)
 */
async function verdict(t, pageUrl, until) {
  const rec = await t.app.evaluate(() => globalThis.__settle)
  const commit = rec.events.find((e) => e.kind === 'commit' && e.url.includes(pageUrl))
  const raced = Boolean(rec.asked && commit && commit.at >= rec.asked)
  const click = rec.events.find((e) => e.kind === 'click')
  const limit = click ? click.at : commit ? commit.at + until : 0
  const begun = rec.events.filter((e) => e.kind === 'start' && !e.byPage && !e.same && e.at >= rec.asked)
  const lost = raced && !begun.some((e) => e.at <= limit)
  return { raced, lost, commit, rec, begun }
}

await part('S1 a lost address load is started again', async () => {
  const t = await launch({ userData: tmpDir('swyr-settle-s1-') })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/form?i=0') })
    let raced = 0
    const lost = []
    for (let i = 0; i < ATTEMPTS; i++) {
      if (i > 0) await t.dispatch('tab.navigate', { itemId: id, url: A('/form?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Form', 'the form page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      const target = A('/frames?i=' + i)
      await attempt(t, { delay: i % 16, command: 'tab.navigate', payload: { url: target } })
      const end = await settled(t, target)
      const v = await verdict(t, '/done', 300)
      if (v.raced) raced++
      if (!end || end.url !== target || end.loading) {
        const seen = v.rec.events.map((e) => `${e.kind} ${e.at - v.rec.asked}${e.url ? ' ' + new URL(e.url).pathname : ''}${e.byPage ? ' by the page' : ''}`).join(', ')
        lost.push(`attempt ${i} (delay ${i % 16} ms): ${JSON.stringify(end)}; ${seen}`)
        await t.dispatch('tab.stop', { itemId: id })
        await sleep(300)
      }
    }
    console.log(`settle: S1 ${raced} of ${ATTEMPTS} attempts had the page commit after the tab navigation was asked for; ${lost.length} lost`)
    assert.deepEqual(lost, [], 'every tab navigation ends on its address and stops loading within 5 s')
    assert.ok(raced >= 1, 'the sweep reached the moment the page commits its own navigation at least once')
  } finally {
    await t.close()
  }
})

await part('S2 a lost Reload after a form sent with POST is not started again', async () => {
  const t = await launch({ userData: tmpDir('swyr-settle-s2-') })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/postform?i=0') })
    let raced = 0
    let lostCount = 0
    const wrong = []
    for (let i = 0; i < ATTEMPTS; i++) {
      if (i > 0) await t.dispatch('tab.navigate', { itemId: id, url: A('/postform?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Post form', 'the form page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      await attempt(t, { delay: i % 16, command: 'tab.reload', payload: { itemId: id } })
      const end = await settled(t)
      await sleep(700)
      const v = await verdict(t, '/posted', 300)
      if (v.raced) raced++
      if (v.lost) lostCount++
      const posts = log.filter((e) => e.method === 'POST' && e.body === 'i=' + i).length
      if (!end || end.loading) wrong.push(`attempt ${i}: the tab is still loading ${JSON.stringify(end)}`)
      if (posts > 1) wrong.push(`attempt ${i}: the form reached the server ${posts} times`)
      // a Reload that begins well after the page's commit is one started again: it acts on the page that came in
      if (v.commit && v.begun.some((e) => e.at > v.commit.at + 300)) wrong.push(`attempt ${i}: a Reload began ${v.begun.at(-1).at - v.commit.at} ms after the page's commit`)
      if (v.raced && posts !== 1) wrong.push(`attempt ${i}: the page sent its form after the reload was asked for, and it arrived ${posts} times`)
      if (!end || end.loading) {
        await t.dispatch('tab.stop', { itemId: id })
        await sleep(300)
      }
    }
    console.log(`settle: S2 ${raced} of ${ATTEMPTS} attempts had the posted page commit after the reload was asked for, ${lostCount} with the reload lost`)
    assert.deepEqual(wrong, [], 'the form reaches the server once and the tab stops loading')
    assert.ok(raced >= 1, 'the sweep reached the moment the page commits its own navigation at least once')
  } finally {
    await t.close()
  }
})

await part('S3 a lost Back is not started again', async () => {
  const t = await launch({ userData: tmpDir('swyr-settle-s3-') })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/before?i=0') })
    let raced = 0
    let lostCount = 0
    const wrong = []
    for (let i = 0; i < ATTEMPTS; i++) {
      if (i > 0) await t.dispatch('tab.navigate', { itemId: id, url: A('/before?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.url === A('/before?i=' + i), 'the first page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await t.dispatch('tab.navigate', { itemId: id, url: A('/form?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Form', 'the form page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      await attempt(t, { delay: i % 16, command: 'tab.back', payload: { itemId: id } })
      const end = await settled(t)
      await sleep(600)
      const v = await verdict(t, '/done', 300)
      if (v.raced) raced++
      if (!end || end.loading) wrong.push(`attempt ${i}: the tab is still loading ${JSON.stringify(end)}`)
      // a Back that begins well after the page's commit is one started again: it acts from the page that came in
      if (v.commit && v.begun.some((e) => e.at > v.commit.at + 300)) wrong.push(`attempt ${i}: a Back began ${v.begun.at(-1).at - v.commit.at} ms after the page's commit`)
      if (v.lost) {
        lostCount++
        if (!end?.url.includes('/done?i=' + i)) wrong.push(`attempt ${i}: the Back was lost, yet the tab is on ${end?.url}`)
        const after = log.filter((e) => e.at > v.commit.at && !e.path.startsWith('/favicon'))
        if (after.length) wrong.push(`attempt ${i}: requests after the page's commit: ${after.map((e) => e.path).join(' ')}`)
      }
      if (!end || end.loading) {
        await t.dispatch('tab.stop', { itemId: id })
        await sleep(300)
      }
    }
    console.log(`settle: S3 ${raced} of ${ATTEMPTS} attempts had the page commit after Back was asked for, ${lostCount} with Back lost`)
    assert.deepEqual(wrong, [], 'a lost Back leaves the tab on the page the page went to, with no request after')
    assert.ok(raced >= 1, 'the sweep reached the moment the page commits its own navigation at least once')
  } finally {
    await t.close()
  }
})

await part('S4 a slow link clicked while a lost load is watched is not stopped', async () => {
  const t = await launch({ userData: tmpDir('swyr-settle-s4-') })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/form?i=0') })
    let lostCount = 0
    const wrong = []
    for (let i = 0; i < ATTEMPTS * 1.5 && lostCount < 4; i++) {
      if (i > 0) await t.dispatch('tab.navigate', { itemId: id, url: A('/form?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Form', 'the form page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      await attempt(t, { delay: i % 16, command: 'tab.navigate', payload: { url: A('/frames?i=' + i) }, onCommitOf: '/done', click: "document.getElementById('slow').click()" })
      await sleep(1200)
      const end = await settled(t)
      const v = await verdict(t, '/done', 0)
      if (!end || end.loading) wrong.push(`attempt ${i}: the tab is still loading ${JSON.stringify(end)}`)
      // swyr starts a lost load again LOST_START_MS (0.4 s) after the page's commit: none may begin that late
      const late = v.commit ? v.begun.filter((e) => e.at >= v.commit.at + 350) : []
      if (late.length) wrong.push(`attempt ${i}: a load swyr started began ${late[0].at - v.commit.at} ms after the page's commit, over the link`)
      // the address load never began at all: the link alone decides where the tab goes
      if (v.raced && !v.begun.length) {
        lostCount++
        const link = log.filter((e) => e.path === '/slowlink?i=' + i && e.at >= v.rec.asked - 50)
        if (!end?.url.endsWith('/slowlink?i=' + i)) wrong.push(`attempt ${i}: the link was clicked while a lost load was watched, yet the tab is on ${end?.url}`)
        if (link.length !== 1 || !link[0].answered || link[0].aborted) wrong.push(`attempt ${i}: the link request was ${JSON.stringify(link)}`)
        if (log.some((e) => e.path === '/frames?i=' + i && e.at >= v.rec.asked - 50)) wrong.push(`attempt ${i}: the lost load was started again over the link`)
      }
      if (!end || end.loading) {
        await t.dispatch('tab.stop', { itemId: id })
        await sleep(300)
      }
    }
    console.log(`settle: S4 ${lostCount} attempt(s) had the address load lost before the link was clicked`)
    assert.deepEqual(wrong, [], 'the link the person clicked is not stopped and the tab ends on it')
    assert.ok(lostCount >= 1, 'the sweep lost an address load before the click at least once')
  } finally {
    await t.close()
  }
})

await part('S5 a lost load whose server answers 204 reaches the server once', async () => {
  const t = await launch({ userData: tmpDir('swyr-settle-s5-') })
  try {
    await t.waitFor((x) => x.windows?.length === 1, 'started')
    const id = await t.dispatch('tab.new', { url: A('/form?i=0') })
    let lostCount = 0
    const perLost = []
    const wrong = []
    for (let i = 0; i < 400 && lostCount < 20; i++) {
      if (i > 0) await t.dispatch('tab.navigate', { itemId: id, url: A('/form?i=' + i) })
      await t.waitFor((x) => x.items.find((it) => it.id === id)?.title === 'Form', 'the form page', 10000)
      await t.app.evaluate(() => globalThis.__swyr.waitIdle())
      await sleep(30)
      await attempt(t, { delay: i % 16, command: 'tab.navigate', payload: { url: A('/nocontent?i=' + i) } })
      // the watch, its stop, a load made again and any further one have all had their time
      await sleep(3500)
      const end = await settled(t)
      const v = await verdict(t, '/done', 300)
      const hits = log.filter((e) => e.path === '/nocontent?i=' + i).length
      if (hits > 1) wrong.push(`attempt ${i}: the server got ${hits} requests for one load`)
      if (!end || end.loading) wrong.push(`attempt ${i}: the tab is still loading ${JSON.stringify(end)}`)
      if (v.lost) {
        lostCount++
        perLost.push(hits)
        if (hits !== 1) wrong.push(`attempt ${i}: the load was lost and the server got ${hits} requests for it`)
      }
      if (!end || end.loading) {
        await t.dispatch('tab.stop', { itemId: id })
        await sleep(300)
      }
    }
    console.log(`settle: S5 ${lostCount} lost load(s) of an address answered with 204; requests per lost load: ${perLost.join(' ')}`)
    assert.deepEqual(wrong, [], 'one request reaches the server for each load')
    assert.ok(lostCount >= 20, 'the sweep lost 20 loads')
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log('settle: FAILED', failures.length, 'part(s):\n  ' + failures.join('\n  '))
  process.exit(1)
}
console.log('settle: all passed')
