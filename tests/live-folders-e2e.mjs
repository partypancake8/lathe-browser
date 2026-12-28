// Live Folders: splits made from their pages, and answers that are no list; hidden launches, local pages and feeds:
//   L1  a split made from an entry's page stays, just after the folder, when the entry drops off the list
//   L2  the same when the page went elsewhere before a Today tab was dragged in, with the entry still listed
//   L3  Delete Live Folder leaves such a split, with both of its panes
//   L4  a state file with a split inside a Live Folder, or with panes whose split is gone, loads with each of them listed
//   L5  a Live Folder restored from the archive with a split inside has the split after it
//   L6  an ordinary page, also one that holds elements named like a feed, or a feed that is cut off, in answer to the feed's address keeps
//       the entries and shows an error; an empty feed empties the folder
//   L7  the same for a GitHub search that answers without a list of results
//   L8  a feed with a warning of its server printed ahead of it is read
//   L9  a feed cut off after an entry whose text names the feed's end tag keeps the entries and shows an error
//   L10 a split in a folder inside a restored Live Folder comes out too
// LIVEFOLDERS_ONLY=L1[,L2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('live-folders', 8)
const only = (process.env.LIVEFOLDERS_ONLY || '').split(',').filter(Boolean)
const failed = []

/** what the feed's address answers with */
let answer = { type: 'application/rss+xml', body: '' }
const server = http.createServer((req, res) => {
  if (req.url === '/feed') {
    res.writeHead(200, { 'content-type': answer.type, 'cache-control': 'no-store' })
    return res.end(answer.body)
  }
  const name = req.url.replace(/[^a-z0-9]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${name}</title><p>${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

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

async function until(fn, label, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

const byId = (s, id) => s.items.find((i) => i.id === id)
const kidsOf = (s, id) => s.items.filter((i) => i.parentId === id).sort((a, b) => a.order - b.order)
const pinnedOf = (s) => s.items.filter((i) => i.section === 'pinned' && !i.parentId).sort((a, b) => a.order - b.order).map((i) => i.id)
const shellJs = async (t, code) => t.app.evaluate((_e, [id, c]) => globalThis.__swyr.shellEvalIn(id, c), [(await t.state()).windows[0].id, code])
/** the ids of the rows the sidebar's Pinned list draws, top to bottom */
const rows = async (t) => shellJs(t, `[...document.querySelectorAll('[data-section="pinned"] [data-item-id]')].map((e) => e.dataset.itemId)`)
const rowsAre = (t, ids, label) => until(async () => JSON.stringify(await rows(t)) === JSON.stringify(ids), label, 5000).catch(async () => assert.deepEqual(await rows(t), ids, label))
const drawn = (t, id) => until(async () => (await rows(t)).includes(id), 'the row in the sidebar', 5000)
/** no item names a parent that is not there */
const noLostParents = (s) => assert.deepEqual(s.items.filter((i) => i.parentId && !byId(s, i.parentId)).map((i) => i.id), [], 'items inside something that is gone')

function lists(t, dir) {
  const fixture = path.join(dir, `items-${Date.now()}.json`)
  const list = (...names) => fs.writeFileSync(fixture, JSON.stringify(names.map((n) => ({ title: n, url: A(`/${n}`) }))))
  const make = async (...names) => {
    list(...names)
    const id = await t.dispatch('liveFolder.new', { name: 'List', source: 'test', sourceConfig: { fixture } })
    await t.waitFor((s) => kidsOf(s, id).length === names.length, 'the entries')
    return id
  }
  return { list, make }
}

/** a split stands just after a folder in the Pinned list, holds these addresses and is drawn there */
async function standsAfter(t, folder, split, urls) {
  const s = await t.state()
  noLostParents(s)
  assert.ok(byId(s, split), 'the split is gone; its panes: ' + JSON.stringify(s.items.filter((i) => urls.includes(i.url)).map((i) => [i.url, i.parentId])))
  assert.equal(byId(s, split).parentId, null, 'the split is still inside the folder')
  assert.deepEqual(byId(s, split).panes.itemIds.map((id) => byId(s, id)?.url), urls, 'its panes')
  const top = pinnedOf(s)
  assert.equal(top.indexOf(split), top.indexOf(folder) + 1, 'just after the folder')
  await drawn(t, split)
}

if (['L1', 'L2', 'L3', 'L6', 'L7', 'L8', 'L9'].some((x) => !only.length || only.includes(x))) {
  const t = await launch({})
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const { list, make } = lists(t, tmpDir('swyr-live-folders-'))
    const other = await t.dispatch('tab.new', { url: A('/other') })
    // a row after the folders, so that "just after the folder" is not the end of the list
    const last = await t.dispatch('tab.new', { url: A('/last'), background: true })
    const lastStays = async () => {
      await t.dispatch('tab.pin', { itemId: last })
      const n = pinnedOf(await t.state()).length
      await t.dispatch('tab.move', { itemId: last, section: 'pinned', parentId: null, index: n })
    }

    await part('L1', 'a split made from an entry stays when the entry drops off the list', async () => {
      const lf = await make('one', 'two')
      await lastStays()
      const one = kidsOf(await t.state(), lf)[0].id
      await t.dispatch('tab.activate', { id: one })
      const split = await t.dispatch('split.add', { url: A('/mine1') })
      await t.dispatch('tab.activate', { id: other })
      list('two')
      assert.equal((await t.dispatch('liveFolder.refresh', { itemId: lf })).ok, true)
      await standsAfter(t, lf, split, [A('/one'), A('/mine1')])
      assert.deepEqual(kidsOf(await t.state(), lf).map((i) => i.title), ['two'])
      await t.dispatch('tab.activate', { id: split })
      await t.waitFor((s) => s.windows[0].activeItemId === split, 'the split in front')
    })

    await part('L2', 'a split of an entry whose page went elsewhere stays, with the Today tab dragged into it', async () => {
      const lf = await make('three', 'four')
      await lastStays()
      const mine = await t.dispatch('tab.new', { url: A('/mine2') })
      const three = kidsOf(await t.state(), lf)[0].id
      await t.dispatch('tab.activate', { id: three })
      await t.dispatch('tab.navigate', { itemId: three, url: A('/three-next') })
      await t.waitFor((s) => byId(s, three).url === A('/three-next'), 'the next page')
      const split = await t.dispatch('split.drop', { itemId: mine, edge: 'right' })
      assert.ok(split, 'no split')
      await t.dispatch('tab.activate', { id: other })
      assert.equal((await t.dispatch('liveFolder.refresh', { itemId: lf })).ok, true)
      await standsAfter(t, lf, split, [A('/three-next'), A('/mine2')])
      // the entry is still listed, so the folder has a row of it again
      assert.deepEqual(kidsOf(await t.state(), lf).map((i) => i.title), ['three', 'four'])
      // unsplit, the page stays outside the folder
      await t.dispatch('split.remove', { itemId: three, keep: true })
      const s = await t.waitFor((s) => !byId(s, split), 'no split')
      assert.deepEqual([byId(s, three)?.parentId, byId(s, mine)?.parentId], [null, null])
    })

    await part('L3', 'Delete Live Folder leaves a split made from one of its pages', async () => {
      const lf = await make('five', 'six')
      await lastStays()
      const five = kidsOf(await t.state(), lf)[0].id
      await t.dispatch('tab.activate', { id: five })
      const split = await t.dispatch('split.add', { url: A('/mine3') })
      await t.dispatch('tab.activate', { id: other })
      assert.equal(await t.dispatch('liveFolder.delete', { itemId: lf }), true)
      const s = await t.state()
      noLostParents(s)
      assert.ok(!byId(s, lf) && !s.items.some((i) => i.title === 'six'), 'the folder and its own entries went')
      assert.deepEqual(byId(s, split)?.panes.itemIds.map((id) => byId(s, id)?.url), [A('/five'), A('/mine3')])
      await drawn(t, split)
    })

    const item = (n) => `<item><title>${n}</title><link>${A(`/${n}`)}</link></item>`
    const rss = (...names) => `<?xml version="1.0"?>\n<!-- a comment with <html> in it -->\n<rss version="2.0"><channel><title>F</title>${names.map(item).join('')}</channel></rss>`
    await part('L6', 'an answer that is no feed keeps the entries and shows an error', async () => {
      answer = { type: 'application/rss+xml', body: rss('seven', 'eight') }
      const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'rss', sourceConfig: { url: A('/feed') } })
      let s = await t.waitFor((s) => kidsOf(s, lf).length === 2, 'the entries')
      const before = kidsOf(s, lf).map((i) => i.id)
      const at = byId(s, lf).live.lastRefreshedAt
      const refused = async (what, type, body) => {
        answer = { type, body }
        const r = await t.dispatch('liveFolder.refresh', { itemId: lf })
        s = await t.state()
        assert.deepEqual(kidsOf(s, lf).map((i) => i.id), before, `${what}: the entries`)
        assert.equal(r.ok, false, `${what}: the refresh passed`)
        assert.ok(byId(s, lf).live.error, `${what}: no error on the folder`)
        assert.equal(byId(s, lf).live.lastRefreshedAt, at, `${what}: counted as refreshed`)
      }
      await refused('a sign-in page', 'text/html', '<!doctype html><html><head><title>Sign in</title></head><body><p>Sign in to go on</p></body></html>')
      await refused('a page that holds feed elements', 'text/html', '<html><head><script>const none = "<rss></rss>"</script></head><body><fb:feed></fb:feed></body></html>')
      await refused('an empty answer', 'text/plain', '')
      await refused('a feed cut off in the middle', 'application/rss+xml', rss('seven', 'eight').slice(0, 130))
      await until(
        () => shellJs(t, `document.querySelector('[data-item-id="${lf}"]')?.outerHTML.includes(${JSON.stringify(byId(s, lf).live.error)}) ?? false`),
        'the error on the row',
        5000
      )
      answer = { type: 'application/rss+xml', body: rss() }
      assert.deepEqual(await t.dispatch('liveFolder.refresh', { itemId: lf }), { ok: true, count: 0 })
      s = await t.state()
      assert.deepEqual(kidsOf(s, lf), [], 'a feed with no entries empties the folder')
      assert.equal(byId(s, lf).live.error, null)
    })

    await part('L8', 'a feed with a warning printed ahead of it is read', async () => {
      const warning = '<br />\n<b>Warning</b>:  something is old in <b>feed.php</b> on line <b>3</b><br />\n'
      answer = { type: 'text/html', body: warning + rss('nine') }
      const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'rss', sourceConfig: { url: A('/feed') } })
      assert.deepEqual(await t.dispatch('liveFolder.refresh', { itemId: lf }), { ok: true, count: 1 })
      answer.body = warning + rss('ten', 'nine')
      assert.deepEqual(await t.dispatch('liveFolder.refresh', { itemId: lf }), { ok: true, count: 2 })
      const s = await t.state()
      assert.deepEqual(kidsOf(s, lf).map((i) => i.title), ['ten', 'nine'])
      assert.equal(byId(s, lf).live.error, null)
    })

    await part('L9', "a feed cut off after an entry that names the feed's end tag keeps the entries and shows an error", async () => {
      const whole = rss('eleven', 'twelve').replace('</item>', '<description><![CDATA[close with </rss>]]></description></item>') + '\n<!-- made in 0.2 s -->\n'
      answer = { type: 'application/rss+xml', body: whole }
      const lf = await t.dispatch('liveFolder.new', { name: 'Feed', source: 'rss', sourceConfig: { url: A('/feed') } })
      assert.deepEqual(await t.dispatch('liveFolder.refresh', { itemId: lf }), { ok: true, count: 2 })
      const before = kidsOf(await t.state(), lf).map((i) => i.id)
      answer.body = whole.slice(0, whole.indexOf('twelve'))
      const r = await t.dispatch('liveFolder.refresh', { itemId: lf })
      const s = await t.state()
      assert.deepEqual(kidsOf(s, lf).map((i) => i.id), before)
      assert.equal(r.ok, false)
      assert.ok(byId(s, lf).live.error)
    })

    await part('L7', 'a GitHub search that answers without a list of results keeps the entries and shows an error', async () => {
      // the app's own fetch answers in place of the network
      const answers = (body) =>
        t.app.evaluate((_e, b) => {
          globalThis.fetch = async () => new Response(b, { status: 200 })
        }, body)
      await answers(JSON.stringify({ total_count: 1, incomplete_results: false, items: [{ title: 'Fix it', html_url: A('/pull/9'), number: 9, repository_url: 'x/a/b' }] }))
      const lf = await t.dispatch('liveFolder.new', { name: 'PRs', source: 'github-prs', sourceConfig: { query: 'repo:a/b' } })
      let s = await t.waitFor((s) => kidsOf(s, lf).length === 1, 'the entry')
      const before = kidsOf(s, lf).map((i) => i.id)
      for (const [what, body] of [
        ['no list', { message: 'Sign in' }],
        ['a search that ran out of time', { total_count: 0, incomplete_results: true, items: [] }]
      ]) {
        await answers(JSON.stringify(body))
        const r = await t.dispatch('liveFolder.refresh', { itemId: lf })
        s = await t.state()
        assert.deepEqual(kidsOf(s, lf).map((i) => i.id), before, `${what}: the entries`)
        assert.equal(r.ok, false, `${what}: the refresh passed`)
        assert.ok(byId(s, lf).live.error, `${what}: no error on the folder`)
      }
      await answers(JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }))
      assert.deepEqual(await t.dispatch('liveFolder.refresh', { itemId: lf }), { ok: true, count: 0 })
      assert.deepEqual(kidsOf(await t.state(), lf), [], 'a search with no results empties the folder')
    })
  } finally {
    await t.close()
  }
}

if (['L4', 'L5', 'L10'].some((x) => !only.length || only.includes(x))) {
  const now = Date.now()
  const item = (id, order, more = {}) => ({
    id, order, spaceId: 'space', profileId: 'main', parentId: null, section: 'pinned', kind: 'tab', customTitle: null, pinnedUrl: A(`/${id}`), url: A(`/${id}`), title: id, favicon: null, createdAt: now, lastActiveAt: now, ...more
  })
  const live = { source: 'test', sourceConfig: {}, lastRefreshedAt: now, error: null }
  const folder = (id, order) => item(id, order, { kind: 'liveFolder', url: '', pinnedUrl: null, collapsed: false, live })
  const split = (id, order, parentId, panes) => item(id, order, { kind: 'split', parentId, pinnedUrl: null, panes: { itemIds: panes, layout: 'horizontal', ratios: [0.5, 0.5], focused: 0 } })
  const state = {
    schemaVersion: 1,
    profiles: [{ id: 'main', name: 'Personal', partition: 'persist:profile-main', createdAt: now }],
    spaces: [{ id: 'space', name: 'Personal', icon: 'circle', profileId: 'main', theme: { colors: ['#8e9aaf', '#cbc0d3'], angle: 150, noise: 0.1, appearance: 'light' }, order: 0 }],
    items: [
      folder('lf', 0),
      item('entry', 0, { parentId: 'lf' }),
      split('sp', 1, 'lf', ['p1', 'p2']),
      item('p1', 0, { parentId: 'sp' }),
      item('p2', 1, { parentId: 'sp' }),
      item('after', 1),
      // the panes of a split an earlier refresh took away
      item('lost1', 0, { parentId: 'gone' }),
      item('lost2', 1, { parentId: 'gone' })
    ],
    archive: [
      {
        id: 'arch', archivedAt: now, reason: 'manual', item: folder('old', 5),
        children: [item('oe', 0, { parentId: 'old' }), split('os', 1, 'old', ['o1', 'o2']), item('o1', 0, { parentId: 'os' }), item('o2', 1, { parentId: 'os' })]
      },
      {
        id: 'arch2', archivedAt: now, reason: 'manual', item: folder('old2', 6),
        children: [
          item('plain', 0, { parentId: 'old2', kind: 'folder', url: '', pinnedUrl: null, collapsed: false }), item('pe', 0, { parentId: 'plain' }),
          split('ps', 1, 'plain', ['q1', 'q2']), item('q1', 0, { parentId: 'ps' }), item('q2', 1, { parentId: 'ps' })
        ]
      }
    ],
    settings: {}
  }
  const dir = tmpDir('swyr-live-folders-state-')
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state))
  const t = await launch({ userData: dir })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')

    await part('L4', 'a state file with a split inside a Live Folder, or with panes whose split is gone, loads with each listed', async () => {
      const s = await t.state()
      noLostParents(s)
      for (const id of ['lost1', 'lost2']) assert.deepEqual([byId(s, id)?.kind, byId(s, id)?.section, byId(s, id)?.parentId], ['tab', 'pinned', null], id)
      assert.deepEqual(kidsOf(s, 'lf').map((i) => i.id), ['entry'])
      assert.deepEqual(pinnedOf(s), ['lf', 'sp', 'after', 'lost1', 'lost2'])
      assert.deepEqual(byId(s, 'sp').panes.itemIds, ['p1', 'p2'])
      await rowsAre(t, ['lf', 'entry', 'sp', 'after', 'lost1', 'lost2'], 'the rows of the sidebar')
    })

    await part('L5', 'a Live Folder restored from the archive with a split inside has the split after it', async () => {
      const id = await t.dispatch('archive.restore', { id: 'arch' })
      const s = await t.waitFor((s) => byId(s, id), 'the folder')
      assert.deepEqual(kidsOf(s, id).map((i) => i.id), ['oe'])
      await standsAfter(t, id, 'os', [A('/o1'), A('/o2')])
    })

    await part('L10', 'a split in a folder inside a restored Live Folder comes out too', async () => {
      const id = await t.dispatch('archive.restore', { id: 'arch2' })
      const s = await t.waitFor((s) => byId(s, id), 'the folder')
      assert.deepEqual(kidsOf(s, 'plain').map((i) => i.id), ['pe'])
      await standsAfter(t, id, 'ps', [A('/q1'), A('/q2')])
    })
  } finally {
    await t.close()
  }
}

server.close()
if (failed.length) {
  console.log(`live-folders: failed ${failed.join(', ')}`)
  process.exit(1)
}
console.log('live-folders e2e passed')
process.exit(0)
