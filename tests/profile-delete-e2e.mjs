// What a deleted profile leaves behind. Hidden launches with a temporary profile, local servers only (their names are
// mapped to this Mac), a stand-in client certificate request.
//   A1 its closed tabs leave the archive, the backup of the state too, and cannot be reopened; another profile's stay
//   A2 older copies of the state that cannot be read stay as they are, byte for byte; one that can be read loses the
//      deleted profile's closed pages only
//   D1 its download rows go, a Retry is refused and writes no cookie; its finished file and other profiles' rows stay
//   D2 a download under way there is stopped and its part removed; one of another profile finishes
//   D3 a Retry that waits for its server's answer: the answer writes no cookie and no file, and no row comes back
//   D4 the same for a first download that waits for its server's answer
//   D5 a profile imported back can download again
//   M1 what played there leaves the Library's media list; what played in another profile stays
//   deleted and imported back in the same run, it asks again (its own answers held before the deletion):
//   K1 the certificate warning a person passed   K2 the client certificate chosen
//   K3 the camera allowed to a frame of another site   K4 the name and password of an HTTP sign-in
//   K6 the site opened over http from the "no secure connection" page   K7 a question that ran out of time
//   K5 another profile's answers of those six kinds still hold
//   R1 a step of the clearing that fails does not keep the profile's cookies
// Every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('profile-delete-e2e', 6)
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_WARM_TABS ??= '8'
process.env.SWYR_TEST_HOST_RULES = 'MAP *.swyr.test 127.0.0.1,MAP *.example.com 127.0.0.1'
process.env.SWYR_PROMPT_TIMEOUT_MS = '2500'
delete process.env.SWYR_TEST_TRUST_CERT

const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

const work = tmpDir('swyr-profdel-')
const key = path.join(work, 'a.key')
const crt = path.join(work, 'a.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=bad.swyr.test', '-addext', 'subjectAltName=DNS:bad.swyr.test'], { stdio: 'ignore' })

// /ok/N a file; /slow/N half a file, the rest when letGo() runs; /fail/N cut, then (once `mended`) a file; /wait/N as
// /slow/N at first, then (once `mended`) nothing at all until letGo() runs; /never/N nothing until letGo() runs. Each
// answer sets a cookie.
const hits = []
let held = []
let mended = false
const letGo = () => held.splice(0).forEach((f) => f())
const count = (p) => hits.filter((h) => h === p).length
const SIGNED = 'Basic ' + Buffer.from('ann:secret').toString('base64')
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x')
  const [, kind, name = ''] = pathname.split('/')
  hits.push(pathname)
  const attached = { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"`, 'set-cookie': `dl_${kind}=1; Max-Age=9999; Path=/` }
  const file = () => {
    res.writeHead(200, attached)
    res.end('all of ' + name)
  }
  const cut = () => {
    res.writeHead(200, { ...attached, 'content-length': 5000 })
    res.write('part')
    setTimeout(() => req.socket.destroy(), 50)
  }
  if (kind === 'ok') return file()
  if (kind === 'wait' && mended) return void held.push(file)
  if (kind === 'slow' || kind === 'wait') {
    res.writeHead(200, { ...attached, 'content-length': 2000 })
    res.write(Buffer.alloc(1000, 7))
    return void held.push(() => res.end(Buffer.alloc(1000, 7)))
  }
  if (kind === 'fail') return mended ? file() : cut()
  if (kind === 'never') return void held.push(file)
  if (kind === 'private' && req.headers.authorization !== SIGNED) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="r"', 'content-type': 'text/html' })
    return res.end('<!doctype html><title>refused</title>')
  }
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  if (kind === 'top') return res.end(`<!doctype html><title>top</title><iframe allow="camera" src="${B('/frame')}"></iframe>`)
  const cam = `<script>window.cam = () => { window.r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); window.r = 'ok' }, (e) => { window.r = e.name }) }</script>`
  res.end(`<!doctype html><title>${kind}</title>${kind === 'frame' ? cam : ''}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const secure = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (_q, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>secret</title>')
})
await new Promise((r) => secure.listen(0, '127.0.0.1', r))
const port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`
const B = (p) => `http://localhost:${port}${p}`
// a public looking name, which HTTPS-first tries over https first
const H = (p) => `http://plain.example.com:${port}${p}`
process.env.SWYR_TEST_HTTPS_FIRST_PORTS = `${port}:${secure.address().port}`
const S = (p) => `https://bad.swyr.test:${secure.address().port}${p}`

let t
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const until = async (get, ok, label, ms = 10000) => {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(80)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}
const partitionOf = (id) => `persist:profile-${id}`
/** a profile with a space of its own; the window stays where it is */
const profile = async (name) => {
  const home = (await t.state()).windows[0].activeSpaceId
  const id = await t.dispatch('profile.new', { name })
  const space = await t.dispatch('space.new', { name, profileId: id })
  await t.dispatch('space.switch', { id: home })
  return { id, space, partition: partitionOf(id) }
}
const open = async (space, url, title) => {
  await t.dispatch('space.switch', { id: space })
  const id = await t.dispatch('tab.new', { url })
  if (title) await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading, `${title} at ${url}`, 12000)
  return id
}
const closeTab = (id) => t.dispatch('tab.close', { id, force: true })
const cookies = (partition) => ev(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).map((c) => c.name).sort(), partition)
/** delete a profile and wait for the end of its clearing (the last step is the cache) */
const remove = async (p) => {
  await ev(({ session }, part) => {
    const ses = session.fromPartition(part)
    const clear = ses.clearCache
    globalThis.__cleared = false
    ses.clearCache = async function (...a) {
      await clear.apply(this, a)
      delete ses.clearCache
      globalThis.__cleared = true
    }
  }, p.partition)
  assert.ok(await t.dispatch('profile.delete', { id: p.id }), 'the profile was deleted')
  await until(() => ev(() => globalThis.__cleared), Boolean, 'the clearing')
}
const rows = async (name) => (await t.state()).downloads.filter((d) => !name || d.url.endsWith(name)).map((d) => ({ id: d.id, state: d.state, profileId: d.profileId, path: d.path }))
/** a download from the page of a tab (Save Link As goes this way) */
const download = (page, p) => ev(({ webContents }, [from, url]) => void webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === from).downloadURL(url), [page, A(p)])
const rowIs = (name, state) => until(() => rows(name), (l) => l[0]?.state === state, `${name} ${state}`, 20000).then((l) => l[0])

try {
  // ----- A: a relaunch first, so the backup of the state holds the closed tabs too
  const userData = tmpDir('swyr-profdel-user-')
  t = await launch({ userData })
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.dispatch('settings.set', { httpsFirst: false })
  let s = await t.state()
  const main = { id: s.spaces.find((x) => x.id === s.windows[0].activeSpaceId).profileId, space: s.windows[0].activeSpaceId }
  main.partition = s.profiles.find((p) => p.id === main.id).partition || partitionOf(main.id)
  const old = await profile('Old')
  await closeTab(await open(main.space, A('/mine'), 'mine'))
  await closeTab(await open(old.space, A('/gone'), 'gone'))
  const [one, two] = [await open(old.space, A('/pane-one'), 'pane-one'), await open(old.space, A('/pane-two'), 'pane-two')]
  await t.dispatch('split.add', { itemId: one })
  const split = await until(async () => (await t.state()).items.find((i) => i.kind === 'split' && i.panes.itemIds.includes(two)), Boolean, 'the split')
  await closeTab(split.id)
  await t.dispatch('space.switch', { id: main.space })
  await until(async () => (await t.state()).archive.length, (n) => n === 3, 'three archive entries')
  await t.close({ keepProfile: true })
  t = await launch({ userData })
  await t.waitFor((x) => x.windows?.length === 1, 'window')

  await check('A1 the closed tabs of a deleted profile leave the archive and the backup, and cannot be reopened; others stay', async () => {
    const GONE = /\/gone|\/pane-/
    const text = (f) => fs.readFileSync(path.join(userData, f), 'utf8')
    assert.match(text('state.json.backup'), GONE, 'the backup has them before')
    const doomed = (await t.state()).archive.filter((a) => a.item.profileId === old.id).map((a) => a.id)
    assert.equal(doomed.length, 2)
    assert.ok(await t.dispatch('profile.delete', { id: old.id }))
    const left = (await t.state()).archive
    const restored = []
    for (const id of doomed) restored.push(await t.dispatch('archive.restore', { entryId: id }))
    assert.deepEqual([left.map((a) => a.item.url), restored], [[A('/mine')], [false, false]])
    await until(async () => text('state.json'), (x) => !GONE.test(x), 'state.json without them')
    assert.doesNotMatch(text('state.json.backup'), GONE, 'the backup still has them')
    assert.match(text('state.json.backup'), /\/mine/, 'the other profile\'s closed tab left the backup')
    // Reopen Closed Tab takes the other profile's
    assert.ok(await t.dispatch('archive.restore', {}))
    assert.ok((await t.state()).items.some((i) => i.url === A('/mine')), 'the other profile\'s tab is back')
  })

  await check('A2 a copy of the state that cannot be read stays byte for byte; one that can loses the deleted profile\'s pages only', async () => {
    const p = await profile('Empty')
    const f = (name) => path.join(userData, name)
    const page = (id, profileId) => ({ kind: 'tab', id, profileId, section: 'today', title: id, url: A('/' + id) })
    const entry = (id, profileId) => ({ id: 'e-' + id, archivedAt: 1, reason: 'closed', item: page(id, profileId) })
    const theirs = { ...entry('x', main.id), item: { ...page('x', main.id), title: 'kept too', url: 'file:///x.txt' } }
    const copy = (gone) => ({ version: 1, note: 'an older copy', items: [page('open-mine', main.id), ...gone.map((id) => page('open-' + id, p.id))], archive: [entry('mine', main.id), ...gone.map((id) => entry(id, p.id)), theirs] })
    const unreadable = {
      'state.json.corrupt-1000': `{"items":[{"url":"${A('/only-copy')}"`,
      'state.json.corrupt-1001': JSON.stringify({ items: [page('only-copy', main.id)], archive: { 0: entry('only-copy', main.id) } }, null, 1),
      'state.json.corrupt-1002': JSON.stringify([page('only-copy', main.id)]),
      'state.json.backup': 'not a state\u0000'
    }
    for (const [name, text] of Object.entries(unreadable)) fs.writeFileSync(f(name), text)
    fs.writeFileSync(f('state.json.corrupt-1003'), JSON.stringify(copy(['theirs-1', 'theirs-2'])))
    assert.ok(await t.dispatch('profile.delete', { id: p.id }))
    const now = Object.fromEntries(Object.keys(unreadable).map((name) => [name, fs.existsSync(f(name)) ? fs.readFileSync(f(name), 'utf8') : 'removed']))
    assert.deepEqual(now, unreadable, JSON.stringify(now))
    assert.deepEqual(JSON.parse(fs.readFileSync(f('state.json.corrupt-1003'), 'utf8')), copy([]))
  })

  // ----- D: downloads
  const dir = path.join(work, 'downloads')
  fs.mkdirSync(dir)
  await t.dispatch('settings.set', { downloadDirectory: dir, askDownloadLocation: false })
  const cancelled = async (name) => {
    const row = await rowIs(name, 'progressing')
    assert.ok(await t.dispatch('downloads.cancel', { id: row.id }))
    return rowIs(name, 'cancelled')
  }
  await open(main.space, A('/mainpage'), 'mainpage')

  await check('D1 the download rows of a deleted profile go and a Retry writes nothing; its finished file and other rows stay', async () => {
    const p = await profile('Loads')
    await open(p.space, A('/d1page'), 'd1page')
    await download(A('/mainpage'), '/ok/main.bin')
    await rowIs('main.bin', 'completed')
    await download(A('/d1page'), '/ok/done.bin')
    const done = await rowIs('done.bin', 'completed')
    await download(A('/d1page'), '/fail/cut.bin')
    const bad = await rowIs('cut.bin', 'interrupted')
    assert.equal(bad.profileId, p.id)
    // one the engine cannot go on with: a Retry asks for its address anew
    await download(A('/d1page'), '/wait/off.bin')
    const off = await cancelled('off.bin')
    letGo()
    mended = true
    await remove(p)
    assert.deepEqual(await cookies(p.partition), [], 'cleared')
    const asked = () => count('/fail/cut.bin') + count('/wait/off.bin')
    const before = asked()
    const retried = [await t.dispatch('downloads.retry', { id: bad.id }), await t.dispatch('downloads.retry', { id: off.id })]
    await sleep(1200)
    letGo()
    await sleep(800)
    const seen = { retried, cookies: await cookies(p.partition), asked: asked() - before, rows: (await rows()).map((d) => path.basename(d.path)) }
    assert.deepEqual(seen, { retried: [false, false], cookies: [], asked: 0, rows: ['main.bin'] }, JSON.stringify(seen))
    assert.equal(fs.readFileSync(done.path, 'utf8'), 'all of done.bin', 'the finished file stays')
  })

  await check('D2 a download under way in a deleted profile is stopped and its part removed; another profile\'s finishes', async () => {
    const p = await profile('Runs')
    await open(p.space, A('/d2page'), 'd2page')
    await download(A('/mainpage'), '/slow/keep.bin')
    await download(A('/d2page'), '/slow/stop.bin')
    await rowIs('keep.bin', 'progressing')
    await rowIs('stop.bin', 'progressing')
    // written under hidden names until they are whole
    const parts = () => fs.readdirSync(dir).filter((f) => f.startsWith('.swyr-saving-'))
    await until(async () => parts().length, (n) => n === 2, 'the two partial files')
    await remove(p)
    letGo()
    await rowIs('keep.bin', 'completed')
    await sleep(500)
    const seen = { rows: (await rows('stop.bin')).length, files: [...parts(), ...fs.readdirSync(dir).filter((f) => f.startsWith('stop'))], cookies: await cookies(p.partition) }
    assert.deepEqual(seen, { rows: 0, files: [], cookies: [] }, JSON.stringify(seen))
    assert.equal(fs.statSync(path.join(dir, 'keep.bin')).size, 2000)
  })

  mended = false
  for (const [step, what, kind] of [['D3', 'a Retry', 'wait'], ['D4', 'a first download', 'never']]) {
    await check(`${step} ${what} that waits for its server when its profile is deleted leaves no cookie, file or row`, async () => {
      const p = await profile('Waits ' + step)
      const page = A(`/${step.toLowerCase()}page`)
      const name = `${kind}.bin`
      await open(p.space, page, `${step.toLowerCase()}page`)
      const before = count(`/${kind}/${name}`)
      await download(page, `/${kind}/${name}`)
      if (kind === 'wait') {
        const row = await cancelled(name)
        letGo()
        mended = true
        assert.equal(await t.dispatch('downloads.retry', { id: row.id }), 'restarted')
      }
      await until(async () => held.length, (n) => n === 1, 'the server is asked')
      assert.ok(count(`/${kind}/${name}`) > before)
      await remove(p)
      letGo()
      await sleep(1200)
      const seen = { rows: (await rows(name)).length, cookies: await cookies(p.partition), files: fs.readdirSync(dir).filter((f) => f.startsWith(kind) || f.startsWith('.swyr-saving-')) }
      assert.deepEqual(seen, { rows: 0, cookies: [], files: [] }, JSON.stringify(seen))
    })
    held = []
    mended = false
  }

  // ----- M: media
  await check('M1 what a deleted profile played leaves the media list; another profile\'s stays', async () => {
    const p = await profile('Plays')
    await open(p.space, A('/played-there'), 'played-there')
    for (const u of [A('/mainpage'), A('/played-there')]) await ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u).emit('media-started-playing'), u)
    const recent = async () => (await t.dispatch('library.mediaRecent')).map((m) => m.url)
    assert.deepEqual((await recent()).sort(), [A('/mainpage'), A('/played-there')])
    await remove(p)
    assert.deepEqual(await recent(), [A('/mainpage')])
  })

  // ----- K: answers kept in memory. Each returns whether the person was asked, answers the question, and closes its tab
  const inTab = (url, js) => ev(({ webContents }, [u, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))?.executeJavaScript(c, true) ?? null, [url, js])
  const overlay = async () => (await t.state()).windows[0].overlay
  const ERROR = 'swyr://error'
  const asks = {
    async certificate(space) {
      const id = await open(space, S('/secret'))
      const how = await until(async () => {
        const x = await t.state()
        return x.items.find((i) => i.id === id)?.title === 'secret' ? 'loaded' : (await inTab(ERROR, `document.querySelector('[data-testid="cert-advanced"]') ? 'asked' : null`))
      }, Boolean, 'the page or its warning')
      if (how === 'asked') {
        await inTab(ERROR, `document.querySelector('[data-testid="cert-advanced"]').click(); 1`)
        await until(() => inTab(ERROR, `Boolean(document.querySelector('[data-testid="cert-proceed"]'))`), Boolean, 'Proceed')
        await inTab(ERROR, `document.querySelector('[data-testid="cert-proceed"]').click(); 1`)
        await t.waitFor((x) => x.items.find((i) => i.id === id)?.title === 'secret', 'the page after Proceed', 10000)
      }
      await closeTab(id)
      return how === 'asked'
    },
    async client(space) {
      // the request as the engine hands it over: a real one needs a certificate in the keychain
      const id = await open(space, B('/client'), 'client')
      const how = await ev(async ({ app, webContents }, [page, url]) => {
        globalThis.__swyr.clientCertAnswers([0])
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === page)
        const who = { commonName: 'Ann', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
        const cert = { data: '', fingerprint: 'sha256/profdel', serialNumber: '1', subjectName: 'Ann', issuerName: 'Test CA', validStart: 0, validExpiry: 2000000000, subject: who, issuer: who }
        const picked = await new Promise((done) => app.emit('select-client-certificate', { preventDefault() {} }, wc, url, [cert], done))
        return picked ? globalThis.__swyr.clientCertLog().at(-1).how : 'none'
      }, [B('/client'), 'https://localhost:1/'])
      assert.match(how, /^(asked|remembered)$/)
      await closeTab(id)
      return how === 'asked'
    },
    async frame(space) {
      const id = await open(space, A('/top'), 'top')
      const inFrame = (js) =>
        ev(({ webContents }, [u, f, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.mainFrame.framesInSubtree.find((x) => x.url === f)?.executeJavaScript(c, true) ?? null, [A('/top'), B('/frame'), js])
      await until(() => inFrame('typeof cam'), (x) => x === 'function', 'the frame')
      await inFrame('cam(); 1')
      const p = await until(async () => {
        const o = await overlay()
        return o?.kind === 'permission' ? o : (await inFrame('r')) === 'ok' ? 'ok' : null
      }, Boolean, 'the camera or its question')
      if (p !== 'ok') {
        assert.equal(p.permission, 'camera')
        await t.dispatch('permission.respond', { allow: true, promptId: p.promptId })
        await until(() => inFrame('r'), (x) => x === 'ok', 'the camera')
      }
      await closeTab(id)
      return p !== 'ok'
    },
    async signIn(space) {
      const id = await open(space, A('/private'))
      const p = await until(async () => {
        const x = await t.state()
        return x.windows[0].overlay?.dialog === 'httpAuth' ? x.windows[0].overlay : x.items.find((i) => i.id === id)?.title === 'private' ? 'loaded' : null
      }, Boolean, 'the page or its sign-in')
      if (p !== 'loaded') {
        await until(() => t.dispatch('auth.respond', { promptId: p.promptId, username: 'ann', password: 'secret' }), Boolean, 'the sign-in is taken')
        await t.waitFor((x) => x.items.find((i) => i.id === id)?.title === 'private', 'signed in', 10000)
      }
      await closeTab(id)
      return p !== 'loaded'
    },
    async http(space) {
      await t.dispatch('settings.set', { httpsFirst: true })
      const id = await open(space, H('/plain'))
      const how = await until(async () => {
        const x = await t.state()
        return x.items.find((i) => i.id === id)?.title === 'plain' ? 'loaded' : (await inTab(ERROR, `document.querySelector('[data-testid=https-first-continue]') ? 'asked' : null`))
      }, Boolean, 'the page or the notice')
      if (how === 'asked') {
        await inTab(ERROR, `document.querySelector('[data-testid=https-first-continue]').click(); 1`)
        await t.waitFor((x) => x.items.find((i) => i.id === id)?.title === 'plain', 'the page after Continue', 10000)
      }
      await closeTab(id)
      await t.dispatch('settings.set', { httpsFirst: false })
      return how === 'asked'
    },
    async unanswered(space) {
      const id = await open(space, A('/notify'), 'notify')
      await inTab(A('/notify'), `window.r = 'pending'; Notification.requestPermission().then((x) => (window.r = x)); 1`)
      let asked = false
      const end = await until(async () => {
        asked ||= (await overlay())?.kind === 'permission'
        const x = await inTab(A('/notify'), 'window.r')
        return x === 'pending' ? null : x
      }, Boolean, 'the end of the question')
      assert.notEqual(end, 'granted')
      await closeTab(id)
      return asked
    }
  }
  const labels = { certificate: 'K1 the certificate warning', client: 'K2 the client certificate', frame: 'K3 the camera in a frame', signIn: 'K4 the HTTP sign-in', http: 'K6 the site opened over http', unanswered: 'K7 the unanswered question' }
  const back = await profile('Back')
  const ready = {}
  for (const [kind, ask] of Object.entries(asks)) {
    await check(`${labels[kind]}: asked once in each profile`, async () => {
      for (const space of [main.space, back.space]) assert.deepEqual([await ask(space), await ask(space)], [true, false])
      ready[kind] = true
    })
  }
  await t.dispatch('space.switch', { id: main.space })
  const file = path.join(work, 'export.json')
  assert.equal(await t.dispatch('data.export', { path: file }), file)
  await remove(back)
  const r = await t.dispatch('data.import', { path: file })
  assert.ok(!r.error, r.error)
  await t.waitFor((x) => x.profiles.some((p) => p.id === back.id) && x.spaces.some((y) => y.id === back.space), 'the profile is back')
  for (const [kind, ask] of Object.entries(asks)) {
    await check(`${labels[kind]}: asked again after the profile was deleted and imported back in the same run`, async () => {
      assert.ok(ready[kind], 'the step before failed')
      assert.equal(await ask(back.space), true)
    })
  }
  await check('K5 another profile\'s answers still hold', async () => {
    const asked = {}
    for (const [kind, ask] of Object.entries(asks)) asked[kind] = await ask(main.space)
    assert.deepEqual(asked, { certificate: false, client: false, frame: false, signIn: false, http: false, unanswered: false }, JSON.stringify(asked))
  })
  await check('D5 a profile imported back can download again', async () => {
    const id = await open(back.space, A('/d5page'), 'd5page')
    await download(A('/d5page'), '/ok/again.bin')
    assert.equal((await rowIs('again.bin', 'completed')).profileId, back.id)
    await closeTab(id)
  })

  await check('R1 the cookies go even when the steps before them fail', async () => {
    const p = await profile('Fails')
    await open(p.space, A('/r1page'), 'r1page')
    await ev(async ({ session }, [part, url]) => {
      const ses = session.fromPartition(part)
      await ses.cookies.set({ url, name: 'kept', value: '1', expirationDate: Date.now() / 1000 + 9999 })
      globalThis.__failed = []
      for (const name of ['closeAllConnections', 'clearAuthCache']) {
        ses[name] = () => {
          delete ses[name]
          globalThis.__failed.push(name)
          throw new Error('made to fail')
        }
      }
    }, [p.partition, A('/')])
    assert.deepEqual(await cookies(p.partition), ['kept'])
    await remove(p)
    assert.deepEqual([await cookies(p.partition), (await ev(() => globalThis.__failed)).sort()], [[], ['clearAuthCache', 'closeAllConnections']])
  })
} catch (err) {
  failures.push(`stopped: ${err.stack}`)
} finally {
  letGo()
  await t?.close().catch((e) => failures.push(String(e.message)))
  server.close()
  secure.close()
  server.closeAllConnections()
  secure.closeAllConnections()
}
if (failures.length) {
  console.log('\nprofile-delete-e2e: ' + failures.length + ' failed')
  for (const f of failures) console.log('  ' + f)
  process.exit(1)
}
console.log('profile-delete-e2e: all passed')
