// A tab closed on an address that fails, headless, with the ext-hello fixture and local addresses (bug 2540).
// T1 is the crash of that row; R1 has no page made ahead and passed without the change too.
//   R1 40 starts, each on a fresh profile: the extension loads, a tab opens on an address that fails and is closed, and
//      the app is still there and quits cleanly
//   T1 a test's tab.close sent while the engine handles that tab's failed load begins on a turn of its own, and the app is
//      still there (3 starts; the page is one made ahead, as in tests/parity.mjs row 39)
//   W1 the sign-in page of an extension's launchWebAuthFlow in a tab closes on a later turn than the redirect that ends
//      it
//   W2 the same for a sign-in page out of sight, which also stays through a garbage collection in the app while its
//      answer is awaited (5 sign-ins; bug 2611)
//   W3 a sign-in under way, out of sight or in a tab, ends when its extension is turned off, removed or reloaded
//   W4 one out of sight ends when its profile is deleted, before the profile's cookies are cleared (one in a tab: its
//      page closes with the profile's other tab pages, before its sign-ins are ended: src/main/commands/platform.ts,
//      profile.delete)
//   W5 one out of sight lasts a minute at most
//   W6 the hidden view that stops an extension's worker stays through a garbage collection
//      (a guard: this passed before swyr held that view too)
//   W7 a profile deleted and imported back in the same run can sign in again
//   W8 a deleted profile's cookies are cleared even when ending its sign-in fails
//   D1 deleting a profile unloads its extensions before its data is cleared (bug 2616): a worker that writes cookies is
//      stopped, and no cookie or request comes after
//   D2 the same for a background page (manifest version 2)
//   D3 a page of its own in a tab goes with the extension, not to another profile; a web tab still moves
//   D4 a store copy in the profile's folder loads again when the profile is imported back in the same run
//   D5 deleted and imported back in the same run: a store extension that was off stays off, and an update that waits for
//      approval still waits; neither is listed while the profile is gone
//   D6 the same with a relaunch between the deletion and the import
//      In both, the extension commands sent with the id of the deleted profile are refused: nothing loads in any session,
//      and the saved rows stay as they are
//   D7 a tab pinned to a page of the extension goes when it shows a web page, and one pinned to a web page goes when it
//      shows a page of the extension
//   W9 an extension that could not be unloaded from a deleted profile starts no sign-in there
//   S1 the tab of a sign-in goes when its profile is deleted, and its address is not loaded again (bug 2617); a web tab
//      still moves
//   S2 the same for one in a split: the other pane stays as a tab
//   C1 the detach callback of the hidden view's client closes the view on a later turn
//   L1 a test run prints the start and the failure of a page load, without the query string
//   L2 the lines end at a limit
// SWYR_CRASH104_ROUNDS sets another number of starts for R1.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('crash104-e2e', 20)

const ROUNDS = Number(process.env.SWYR_CRASH104_ROUNDS ?? 40)
const LOG = process.env.SWYR_TEST_LOG === '1'
const HELLO = path.join(repo, 'tests/fixtures/ext-hello')
const IDENTITY = path.join(repo, 'tests/fixtures/safe23')
const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

// a server that drops every connection, and a port nothing listens on
const dropping = net.createServer((s) => s.destroy())
await new Promise((r) => dropping.listen(0, '127.0.0.1', r))
const spare = net.createServer()
await new Promise((r) => spare.listen(0, '127.0.0.1', r))
const closedPort = spare.address().port
await new Promise((r) => spare.close(r))
const dropped = `http://127.0.0.1:${dropping.address().port}/dropped`
const refused = `http://127.0.0.1:${closedPort}/refused`

const manifestOf = (id) => `chrome-extension://${id}/manifest.json`
/** an answer of the app, which fails after 20 s with the name of the step: a call without an answer would hold up the whole file */
const timed = (label, p) =>
  within(p, 20000, () => {
    throw new Error(`no answer within 20 s: ${label}`)
  })
/** how many live pages show this address */
const pagesAt = (t, url) =>
  timed(`the number of pages at ${url}`, t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).length, url))
/** runs every step of a cleanup, prints what fails in it, and then throws the first failure: that of the test itself if it had one */
const cleanUp = async (failure, steps) => {
  let first = failure
  for (const [label, fn] of steps) {
    try {
      await fn()
    } catch (err) {
      console.log(`cleanup, ${label}: ${err.message.split('\n')[0]}`)
      first ??= err
    }
  }
  if (first) throw first
}
const until = async (fn, label, ms = 10000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return
    await sleep(50)
  }
  throw new Error('timeout waiting for ' + label)
}

await check(`R1 the app survives ${ROUNDS} starts with a tab closed on an address that fails`, async () => {
  const failed = []
  for (let i = 0; i < ROUNDS; i++) {
    const t = await launch({ log: LOG })
    try {
      await t.waitFor((s) => s.windows?.length === 1, 'window')
      // every other round opens the tab while the extension is still loading; some close it a few ms later
      const r = await t.app.evaluate(
        async (_e, { dir, url, early, pause }) => {
          const run = globalThis.__swyr.dispatch
          const loading = run('extensions.loadUnpacked', { path: dir })
          if (!early) await loading
          const id = await run('tab.new', { url })
          if (pause) await new Promise((done) => setTimeout(done, pause))
          await run('tab.close', { id })
          return { id, ext: await loading }
        },
        { dir: HELLO, url: i % 4 < 2 ? refused : dropped, early: i % 2 === 1, pause: [0, 0, 2, 0, 10][i % 5] }
      )
      assert.match(r.ext?.id ?? '', /^[a-p]{32}$/, 'the extension loaded')
      await until(async () => (await pagesAt(t, manifestOf(r.ext.id))) === 1, 'the hidden view')
      await sleep(200)
      assert.ok(!(await t.state()).items.some((x) => x.id === r.id), 'the tab closed')
      await t.close()
    } catch (err) {
      failed.push(`round ${i + 1}: ${err.message.split('\n')[0]}`)
      await t.close().catch(() => undefined)
    }
  }
  console.log(`rounds: ${ROUNDS}, failed: ${failed.length}`)
  assert.equal(failed.length, 0, failed.join('; '))
})

await check('T1 a tab closed by a test inside the failure of its load does not end the app', async () => {
  const pages = http.createServer((_q, r) => {
    r.writeHead(200, { 'content-type': 'text/html' })
    r.end('<!doctype html><title>One</title><h1>One</h1>')
  })
  await new Promise((r) => pages.listen(0, '127.0.0.1', r))
  try {
    for (let i = 0; i < 3; i++) {
      const t = await launch({ log: LOG })
      try {
        await t.waitFor((s) => s.windows?.length === 1, 'window')
        await t.dispatch('tab.new', { url: `http://127.0.0.1:${pages.address().port}/one` })
        await until(() => t.app.evaluate(() => Boolean(globalThis.__swyr.sparePage())), 'the page made ahead')
        const r = await t.app.evaluate(async ({ webContents }, url) => {
          const run = globalThis.__swyr.dispatch
          const wc = webContents.fromId(globalThis.__swyr.sparePage().id)
          const seen = { inside: 0, inEvent: false }
          const close = wc.close
          wc.close = function (...a) {
            if (seen.inEvent) seen.inside++
            return close.apply(this, a)
          }
          // the engine sends this as it drops the frame it had prepared for the load that failed
          const sent = new Promise((done) =>
            wc.once('render-view-deleted', () => {
              seen.inEvent = true
              // the event's own turn is over once an immediate runs
              setImmediate(() => (seen.inEvent = false))
              done(run('tab.close', { id: globalThis.__swyr.getState().items.find((x) => x.url === url).id }))
            })
          )
          const id = await run('tab.new', { url })
          const closed = await Promise.race([sent, new Promise((done) => setTimeout(() => done('no event'), 5000))])
          return { closed, inside: seen.inside, id }
        }, refused)
        assert.equal(r.closed, true, 'the tab closed: ' + JSON.stringify(r))
        assert.equal(r.inside, 0, 'the close began after the event')
        await sleep(200)
        assert.ok(!(await t.state()).items.some((x) => x.id === r.id), 'the tab is gone')
      } finally {
        await t.close()
      }
    }
  } finally {
    pages.close()
  }
})

const t = await launch({ log: LOG })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
let out = ''
t.app.process().stdout?.on('data', (d) => (out += d))
const loads = () => out.split('\n').filter((l) => l.startsWith('[swyr test] load '))
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const ext = await t.dispatch('extensions.loadUnpacked', { path: HELLO })
  const manifest = manifestOf(ext.id)
  await until(async () => (await pagesAt(t, manifest)) === 1, 'the hidden view')

  await check('C1 the detach callback closes the hidden view on a later turn, and the view is gone', async () => {
    const r = await t.app.evaluate(async ({ webContents }, u) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
      const seen = { attached: wc.debugger.isAttached(), inside: 0, later: 0 }
      // on a turn of its own: code sent into the app can apparently run in the middle of an engine call swyr is making, and
      // a client that lets go inside its own command can end the app
      await new Promise((done) => setTimeout(done, 0))
      let inside = true
      const close = wc.close
      wc.close = function (...a) {
        seen[inside ? 'inside' : 'later']++
        return close.apply(this, a)
      }
      const gone = new Promise((done) => wc.once('destroyed', () => done(true)))
      wc.debugger.detach()
      inside = false
      seen.gone = await Promise.race([gone, new Promise((done) => setTimeout(() => done(false), 5000))])
      return seen
    }, manifest)
    assert.deepEqual(r, { attached: true, inside: 0, later: 1, gone: true })
    assert.equal(await pagesAt(t, manifest), 0)
  })

  const signInFlow = async (interactive) => {
    const signIn = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY })
    const profile = (await t.state()).profiles.find((p) => !p.incognito)
    const partition = profile.partition || `persist:profile-${profile.id}`
    const back = `https://${signIn.id}.chromiumapp.org/cb`
    let collected = 0
    const server = http.createServer(async (_q, r) => {
      // the page waits for this answer while everything nothing refers to is collected
      if (!interactive) await collect().then(() => collected++, () => undefined)
      r.writeHead(302, { location: back })
      r.end()
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    try {
      const r = await t.app.evaluate(
        async ({ app, BrowserWindow, webContents }, { id, partition, url, interactive }) => {
          const seen = { inside: 0, later: 0, redirects: 0 }
          let gone
          const closed = new Promise((done) => (gone = done))
          const watch = (_e, wc) => {
            let inEvent = false
            const { emit, close } = wc
            wc.emit = function (name, ...a) {
              if (name === 'will-redirect') {
                seen.redirects++
                inEvent = true
                // queued before anything the event's listeners queue: the event's own turn is over once it runs
                setImmediate(() => (inEvent = false))
                wc.once('destroyed', () => gone(true))
              }
              return emit.call(this, name, ...a)
            }
            wc.close = function (...a) {
              if (seen.redirects) seen[inEvent ? 'inside' : 'later']++
              return close.apply(this, a)
            }
          }
          const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
          await win.loadURL(`chrome-extension://${id}/driver.html`)
          app.on('web-contents-created', watch)
          // the tab may take the page made ahead, which was there before this began to watch
          for (const wc of webContents.getAllWebContents()) if (wc.id === globalThis.__swyr.sparePage()?.id) watch(null, wc)
          try {
            seen.url = await win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify({ url, interactive })}).catch((e) => 'error: ' + e.message)`, true)
            seen.gone = await Promise.race([closed, new Promise((done) => setTimeout(() => done(false), 5000))])
          } finally {
            app.off('web-contents-created', watch)
            win.destroy()
          }
          return seen
        },
        { id: signIn.id, partition, url: `http://127.0.0.1:${server.address().port}/auth`, interactive }
      )
      assert.equal(collected, interactive ? 0 : 1, 'the collection ran while the page waited')
      assert.equal(r.url, back, JSON.stringify(r))
      assert.equal(r.inside, 0, `the close began after the event: ${JSON.stringify(r)}`)
      assert.ok(r.later > 0 && r.gone, `the page is gone: ${JSON.stringify(r)}`)
    } finally {
      server.close()
    }
  }

  /** a full garbage collection in the app's main process, on a turn of its own */
  const collect = () =>
    t.app.evaluate(async () => {
      await new Promise((done) => setTimeout(done, 0))
      process.getBuiltinModule('v8').setFlagsFromString('--expose-gc')
      process.getBuiltinModule('vm').runInNewContext('gc')()
      await new Promise((done) => setTimeout(done, 50))
    })

  await check('W1 a sign-in page in a tab closes on a later turn than the redirect that ends it', () => signInFlow(true))
  await check('W2 a sign-in page out of sight outlives a garbage collection, then closes on a later turn than the redirect', async () => {
    for (let i = 0; i < 5; i++) await signInFlow(false)
  })

  // ----- sign-ins still under way (bug 2611): a page that stays and asks the server for a cookie every 40 ms
  let ticks = 0
  let signIns = 0
  const held = http.createServer((q, r) => {
    if (q.url.startsWith('/tick')) {
      ticks++
      r.writeHead(200, { 'set-cookie': `tick${ticks}=1; Max-Age=3600; Path=/` })
      return r.end()
    }
    r.writeHead(200, { 'content-type': 'text/html' })
    if (!q.url.startsWith('/held')) return r.end('<!doctype html><title>web</title>')
    signIns++
    r.end('<!doctype html><title>sign in</title><script>setInterval(() => fetch("/tick").catch(() => {}), 40)</script>')
  })
  await new Promise((r) => held.listen(0, '127.0.0.1', r))
  const signInPage = `http://127.0.0.1:${held.address().port}/held`
  /** starts a sign-in from a page of the extension that does not close with it, so the answer can still be read */
  const startSignIn = (partition, id, details) =>
    timed(
      "the start of a sign-in (the extension's page loads)",
      t.app.evaluate(
        async ({ BrowserWindow }, { partition, id, details }) => {
          const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
          win.on('close', (e) => e.preventDefault())
          // known before the page loads: endDriver takes the window away also when the load hangs
          const flow = { win, answer: null }
          globalThis.__flow = flow
          await win.loadURL(`chrome-extension://${id}/driver.html`)
          void win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(details)}).then((u) => 'url: ' + u, (e) => 'error: ' + e.message)`, true).then(
            (a) => (flow.answer = a),
            (e) => (flow.answer = 'lost: ' + e.message)
          )
        },
        { partition, id, details }
      )
    )
  const answer = () => timed('the answer of the sign-in', t.app.evaluate(() => globalThis.__flow.answer))
  const endDriver = () => timed("the end of the extension's page", t.app.evaluate(() => globalThis.__flow?.win.destroy()))
  const partitionOf = (p) => p.partition || `persist:profile-${p.id}`
  const LONG = { url: signInPage, interactive: false, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 45000 }

  /** whether a page of the extension opens there (the extension is loaded) */
  const opens = (partition, id) =>
    t.app.evaluate(async ({ BrowserWindow }, { partition, id }) => {
      const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
      try {
        return await win.loadURL(`chrome-extension://${id}/driver.html`).then(() => true, () => false)
      } finally {
        win.destroy()
      }
    }, { partition, id })

  const WAYS = { toggle: 'turned off', remove: 'removed', reload: 'reloaded' }
  for (const [how, interactive] of [false, true].flatMap((i) => Object.keys(WAYS).map((h) => [h, i]))) {
    await check(`W3 a sign-in ${interactive ? 'in a tab' : 'out of sight'} ends when its extension is ${WAYS[how]}: the page closes, the call fails`, async () => {
      const ext = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY })
      const partition = partitionOf((await t.state()).profiles.find((p) => !p.incognito))
      let failure
      try {
        await startSignIn(partition, ext.id, { ...LONG, interactive })
        await until(async () => (await pagesAt(t, signInPage)) === 1, 'the sign-in page')
        assert.equal(await answer(), null, 'the sign-in is under way')
        if (how === 'reload') {
          // by the extension itself; the engine tells the session of an unload and a load
          await timed('the reload asked for', t.app.evaluate(({ session }, partition) => {
            const seen = (globalThis.__reload = [])
            const exts = session.fromPartition(partition).extensions
            for (const ev of ['extension-unloaded', 'extension-loaded']) exts.once(ev, (_e, x) => seen.push(`${ev} ${x.id}`))
            void globalThis.__flow.win.webContents.executeJavaScript('setTimeout(() => chrome.runtime.reload(), 0), 0').catch(() => undefined)
          }, partition))
          await until(() => timed('the events of the reload', t.app.evaluate(() => globalThis.__reload.length === 2)), 'the reload')
          assert.deepEqual(await timed('the names of the events of the reload', t.app.evaluate(() => globalThis.__reload)), [`extension-unloaded ${ext.id}`, `extension-loaded ${ext.id}`])
        } else assert.equal(await t.dispatch(`extensions.${how}`, how === 'toggle' ? { id: ext.id, enabled: false } : { id: ext.id }), true)
        await until(async () => (await pagesAt(t, signInPage)) === 0, 'the sign-in page to close', 3000)
        await until(async () => (await answer()) !== null, 'the answer', 3000)
        assert.match(await answer(), /^error: The extension was turned off, removed or reloaded/)
      } catch (err) {
        failure = err
      }
      await cleanUp(failure, [
        ["the extension's page", endDriver],
        [
          'the pages a failed step left open',
          () =>
            timed('the close of the sign-in pages', t.app.evaluate(async ({ webContents }, u) => {
              await new Promise((done) => setTimeout(done, 0))
              for (const wc of webContents.getAllWebContents()) if (!wc.isDestroyed() && wc.getURL() === u) wc.close()
            }, signInPage))
        ],
        ['the extension on again', () => how === 'toggle' && t.dispatch('extensions.toggle', { id: ext.id, enabled: true })]
      ])
    })
  }

  await check('W4 a sign-in out of sight ends when its profile is deleted: the page is gone before the clearing, no cookie comes after, no new one starts', async () => {
    const home = (await t.state()).windows[0].activeSpaceId
    const id = await t.dispatch('profile.new', { name: 'Gone' })
    await t.dispatch('space.new', { name: 'Gone', profileId: id })
    await t.dispatch('space.switch', { id: home })
    const ext = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY, profileId: id })
    const partition = partitionOf((await t.state()).profiles.find((p) => p.id === id))
    const cookies = () => t.app.evaluate(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).length, partition)
    try {
      await startSignIn(partition, ext.id, LONG)
      await until(async () => (await cookies()) > 0, 'a cookie of the sign-in page')
      await t.app.evaluate(({ session, webContents }, { partition, u }) => {
        const ses = session.fromPartition(partition)
        const clear = ses.clearStorageData
        ses.clearStorageData = async function (...a) {
          globalThis.__clearing = { open: webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u).length, done: false }
          await clear.apply(this, a)
          globalThis.__clearing.done = true
        }
      }, { partition, u: signInPage })
      assert.ok(await t.dispatch('profile.delete', { id }))
      await until(() => t.app.evaluate(() => globalThis.__clearing?.done === true), 'the clearing')
      const before = ticks
      await sleep(1500)
      const after = { openAtClearing: await t.app.evaluate(() => globalThis.__clearing.open), pages: await pagesAt(t, signInPage), cookies: await cookies(), requests: ticks - before }
      assert.deepEqual(after, { openAtClearing: 0, pages: 0, cookies: 0, requests: 0 }, JSON.stringify(after))
      assert.match((await answer()) ?? 'none', /^error: The profile was deleted/)
      await endDriver()
      assert.equal(await opens(partition, ext.id), false, 'a page of the extension opens after the deletion')
      assert.equal(ticks, before, 'nothing was asked of the server')
    } finally {
      await endDriver()
      await t.app.evaluate(async ({ webContents }, u) => {
        await new Promise((done) => setTimeout(done, 0))
        for (const wc of webContents.getAllWebContents()) if (!wc.isDestroyed() && wc.getURL() === u) wc.close()
      }, signInPage)
    }
  })

  /** a second profile with a space of its own and the extension, away from the window in front */
  const otherProfile = async (name) => {
    const home = (await t.state()).windows[0].activeSpaceId
    const id = await t.dispatch('profile.new', { name })
    const space = await t.dispatch('space.new', { name, profileId: id })
    await t.dispatch('space.switch', { id: home })
    const ext = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY, profileId: id })
    return { id, ext, space, partition: partitionOf((await t.state()).profiles.find((p) => p.id === id)) }
  }

  await check('W7 a profile deleted and then imported back in the same run can sign in again', async () => {
    const { id, ext, partition } = await otherProfile('Back')
    const file = path.join(tmpDir('swyr-crash104-'), 'export.json')
    assert.equal(await t.dispatch('data.export', { path: file }), file)
    // the end of the clearing, so the import comes after the whole deletion
    await t.app.evaluate(({ session }, partition) => {
      const ses = session.fromPartition(partition)
      const clear = ses.clearCache
      globalThis.__cleared = false
      ses.clearCache = async function (...a) {
        await clear.apply(this, a)
        ses.clearCache = clear
        globalThis.__cleared = true
      }
    }, partition)
    assert.ok(await t.dispatch('profile.delete', { id }))
    await until(() => t.app.evaluate(() => globalThis.__cleared), 'the clearing')
    assert.equal(await opens(partition, ext.id), false, 'a page of the extension opens while the profile is gone')
    const r = await t.dispatch('data.import', { path: file })
    assert.ok(!r.error, r.error)
    assert.ok((await t.state()).profiles.some((p) => p.id === id), 'the profile is back')
    // the person adds the extension there again (an import brings none)
    assert.equal((await t.dispatch('extensions.loadUnpacked', { path: IDENTITY, profileId: id })).id, ext.id)
    const back = `https://${ext.id}.chromiumapp.org/cb`
    const server = http.createServer((_q, res) => {
      res.writeHead(302, { location: back })
      res.end()
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    try {
      await startSignIn(partition, ext.id, { url: `http://127.0.0.1:${server.address().port}/auth`, interactive: false })
      await until(async () => (await answer()) !== null, 'the answer after the import')
      const a = await answer()
      assert.equal(a, `url: ${back}`, `the answer: ${a}`)
    } finally {
      await endDriver()
      server.close()
      // the steps after this one mean the extension of the first profile
      await t.dispatch('profile.delete', { id })
    }
  })

  await check('W8 a deleted profile\'s cookies are cleared even when ending its sign-in fails', async () => {
    const { id, ext, partition } = await otherProfile('Fails')
    const cookies = () => t.app.evaluate(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).length, partition)
    try {
      await startSignIn(partition, ext.id, LONG)
      await until(async () => (await cookies()) > 0, 'a cookie of the sign-in page')
      // the first look at the page, made as the sign-in is ended, throws
      await t.app.evaluate(({ session, webContents }, { partition, u }) => {
        const ses = session.fromPartition(partition)
        const wc = webContents.getAllWebContents().find((w) => w.session === ses && w.getURL() === u)
        globalThis.__thrown = 0
        wc.isDestroyed = () => {
          delete wc.isDestroyed
          globalThis.__thrown++
          throw new Error('made to fail')
        }
      }, { partition, u: signInPage })
      assert.ok(await t.dispatch('profile.delete', { id }))
      assert.equal(await t.app.evaluate(() => globalThis.__thrown), 1, 'the ending failed')
      await until(async () => (await cookies()) === 0, 'the cookies to be cleared', 5000)
    } finally {
      await endDriver()
    }
  })

  // ----- a deleted profile's extensions (bugs 2616 and 2617)
  /** an extension whose background sets a cookie and asks the server every 50 ms; key: a manifest key gives it its id */
  const writer = (dir, version, key) => {
    fs.mkdirSync(dir, { recursive: true })
    const site = `http://127.0.0.1:${held.address().port}`
    const sites = ['http://127.0.0.1/*']
    const manifest = {
      manifest_version: version,
      name: 'swyr writer',
      version: '1.0.0',
      options_ui: { page: 'driver.html', open_in_tab: true },
      ...(key ? { key } : {}),
      ...(version === 3 ? { permissions: ['cookies'], host_permissions: sites, background: { service_worker: 'bg.js' } } : { permissions: ['cookies', ...sites], background: { scripts: ['bg.js'], persistent: true } })
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(dir, 'driver.html'), '<!doctype html><title>own page</title>')
    fs.writeFileSync(
      path.join(dir, 'bg.js'),
      `let n = 0
setInterval(() => {
  fetch('${site}/tick').catch(() => {})
  chrome.cookies.set({ url: '${site}/', name: 'bg' + ++n, value: '1', expirationDate: Date.now() / 1000 + 3600 }, () => void chrome.runtime.lastError)
}, 50)`
    )
    return dir
  }
  const cookiesOf = (partition) => t.app.evaluate(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).length, partition)
  /** what runs of the extension as the profile's clearing starts, and when the whole clearing is done */
  const watchClearing = (partition, id) =>
    t.app.evaluate(({ session, webContents }, { partition, id }) => {
      const ses = session.fromPartition(partition)
      const { clearStorageData, clearCache } = ses
      const origin = `chrome-extension://${id}/`
      const c = (globalThis.__clearing = { done: false })
      ses.clearStorageData = async function (...a) {
        c.loaded = ses.extensions.getExtension(id) !== null
        c.workers = Object.values(ses.serviceWorkers.getAllRunning()).filter((w) => w.scope.startsWith(origin)).length
        c.pages = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.session === ses && w.getURL().startsWith(origin)).length
        await clearStorageData.apply(this, a)
      }
      ses.clearCache = async function (...a) {
        await clearCache.apply(this, a)
        delete ses.clearStorageData
        delete ses.clearCache
        c.done = true
      }
    }, { partition, id })
  const cleared = () => until(() => t.app.evaluate(() => globalThis.__clearing.done), 'the clearing')
  const clearing = () => t.app.evaluate(() => globalThis.__clearing)

  for (const [step, version, what] of [['D1', 3, 'worker'], ['D2', 2, 'background page']]) {
    await check(`${step} deleting a profile stops an extension's ${what} before the clearing: no cookie and no request comes after`, async () => {
      const { id, partition } = await otherProfile('Writes')
      const ext = await t.dispatch('extensions.loadUnpacked', { path: writer(tmpDir('swyr-crash104-'), version), profileId: id })
      await until(async () => (await cookiesOf(partition)) > 3, `cookies of the ${what}`)
      await watchClearing(partition, ext.id)
      assert.ok(await t.dispatch('profile.delete', { id }))
      await cleared()
      const before = ticks
      await sleep(1500)
      const seen = { ...(await clearing()), cookies: await cookiesOf(partition), requests: ticks - before }
      assert.deepEqual(seen, { done: true, loaded: false, workers: 0, pages: 0, cookies: 0, requests: 0 }, JSON.stringify(seen))
    })
  }

  const tabsAt = async (url) => (await t.state()).items.filter((i) => i.url === url)
  await check('D3 a tab with a page of the extension goes when its profile is deleted; a web tab moves to another profile', async () => {
    const { id, space } = await otherProfile('Pages')
    const ext = await t.dispatch('extensions.loadUnpacked', { path: writer(tmpDir('swyr-crash104-'), 3), profileId: id })
    const own = `chrome-extension://${ext.id}/driver.html`
    const web = `http://127.0.0.1:${held.address().port}/web`
    await t.dispatch('space.switch', { id: space })
    await t.dispatch('tab.new', { url: web })
    await t.dispatch('extensions.openOptions', { id: ext.id, profileId: id })
    await until(async () => (await pagesAt(t, own)) === 1 && (await pagesAt(t, web)) === 1, 'both pages')
    assert.deepEqual((await tabsAt(own)).map((i) => i.profileId), [id], 'the tab of the extension before')
    const other = await t.dispatch('profile.delete', { id })
    assert.deepEqual((await tabsAt(web)).map((i) => i.profileId), [other], 'the web tab')
    assert.deepEqual(await tabsAt(own), [], 'the tab of the extension')
    assert.ok(!(await t.state()).archive?.some((a) => a.item.url === own), 'it is not in the archive')
    await until(async () => (await pagesAt(t, own)) === 0, 'the page to close', 3000)
    for (const i of await tabsAt(web)) await t.dispatch('tab.close', { id: i.id })
  })

  await check('D4 a store copy in the folder of a deleted profile loads again when the profile is imported back', async () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const der = publicKey.export({ type: 'spki', format: 'der' })
    const extId = [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
    const id = await t.dispatch('profile.new', { name: 'Store' })
    const partition = partitionOf((await t.state()).profiles.find((p) => p.id === id))
    const userData = await t.app.evaluate(({ app }) => app.getPath('userData'))
    const home = (await t.state()).windows[0].activeSpaceId
    const open = async () => {
      const space = (await t.state()).spaces.find((x) => x.profileId === id)?.id ?? (await t.dispatch('space.new', { name: 'Store', profileId: id }))
      await t.dispatch('space.switch', { id: space })
      await t.dispatch('tab.new', { url: `http://127.0.0.1:${held.address().port}/store` })
      await t.dispatch('space.switch', { id: home })
    }
    const loaded = () => t.app.evaluate(({ session }, [p, id]) => session.fromPartition(p).extensions.getExtension(id) !== null, [partition, extId])
    const rows = async () => ((await t.state()).settings.extensions ?? []).filter((x) => x.id === extId).map((x) => [x.profileId, x.source, x.enabled])
    await open()
    // (answered once the profile's extensions had their turn, then loaded from its folder as an install does)
    await t.dispatch('extensions.toggle', { id: 'none', profileId: id, enabled: false })
    const dir = writer(path.join(userData, 'extensions', id, extId, '1.0.0_0'), 3, der.toString('base64'))
    await t.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d).then(() => true), [partition, dir])
    await until(loaded, 'the store copy')
    const file = path.join(tmpDir('swyr-crash104-'), 'export.json')
    await t.dispatch('data.export', { path: file })
    await watchClearing(partition, extId)
    assert.ok(await t.dispatch('profile.delete', { id }))
    await cleared()
    assert.equal((await clearing()).loaded, false, 'unloaded before the clearing')
    assert.deepEqual(await rows(), [[id, 'store', true]], 'its record stays while the profile is gone')
    const r = await t.dispatch('data.import', { path: file })
    assert.ok(!r.error, r.error)
    await open()
    await until(loaded, 'the store copy after the import')
    await until(async () => (await cookiesOf(partition)) > 0, 'its worker to run')
    assert.deepEqual(await rows(), [[id, 'store', true]])
    await t.dispatch('profile.delete', { id })
  })

  await check('D7 a pinned tab goes with its profile when its pinned or its current address is a page of the extension', async () => {
    const { id, space } = await otherProfile('Pins')
    const ext = await t.dispatch('extensions.loadUnpacked', { path: writer(tmpDir('swyr-crash104-'), 3), profileId: id })
    const own = `chrome-extension://${ext.id}/driver.html`
    const site = `http://127.0.0.1:${held.address().port}`
    await t.dispatch('space.switch', { id: space })
    const item = async (id) => (await t.state()).items.find((i) => i.id === id)
    const go = async (id, from, to) => {
      await until(async () => (await pagesAt(t, from)) === 1, 'the first page')
      await t.dispatch('tab.pin', { itemId: id })
      await t.app.evaluate(({ webContents }, [from, to]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === from).loadURL(to), [from, to])
      await until(async () => (await item(id)).url === to, 'the second page')
      assert.deepEqual([(await item(id)).pinnedUrl, (await item(id)).section], [from, 'pinned'])
    }
    await t.dispatch('extensions.openOptions', { id: ext.id, profileId: id })
    const ownPin = (await tabsAt(own))[0].id
    await go(ownPin, own, `${site}/from-own`)
    const webPin = await t.dispatch('tab.new', { url: `${site}/pinned` })
    await go(webPin, `${site}/pinned`, own)
    const plain = await t.dispatch('tab.new', { url: `${site}/plain-pin` })
    await go(plain, `${site}/plain-pin`, `${site}/plain-now`)
    const other = await t.dispatch('profile.delete', { id })
    const left = { ownPin: Boolean(await item(ownPin)), webPin: Boolean(await item(webPin)), plain: (await item(plain))?.profileId }
    assert.deepEqual(left, { ownPin: false, webPin: false, plain: other }, JSON.stringify(left))
    await t.app.evaluate((_e, id) => globalThis.__swyr.dispatch('tab.close', { id, force: true }), plain)
  })

  await check('W9 an extension that could not be unloaded from a deleted profile starts no sign-in there', async () => {
    const { id, ext, partition } = await otherProfile('Stays')
    await t.app.evaluate(({ session }, partition) => {
      const exts = session.fromPartition(partition).extensions
      const remove = exts.removeExtension
      globalThis.__refusals = 0
      globalThis.__removeAgain = () => (exts.removeExtension = remove)
      exts.removeExtension = () => {
        globalThis.__refusals++
        throw new Error('made to fail')
      }
    }, partition)
    try {
      assert.ok(await t.dispatch('profile.delete', { id }))
      assert.ok((await t.app.evaluate(() => globalThis.__refusals)) > 0, 'the unload failed')
      const asked = signIns
      await startSignIn(partition, ext.id, LONG)
      await until(async () => (await answer()) !== null, 'the answer', 3000)
      assert.match(await answer(), /^error: The profile was deleted/)
      assert.equal(signIns, asked, 'nothing was asked of the server')
    } finally {
      await endDriver()
      await t.app.evaluate(({ session }, [partition, id]) => {
        globalThis.__removeAgain()
        session.fromPartition(partition).extensions.removeExtension(id)
      }, [partition, ext.id])
    }
  })

  for (const split of [false, true]) {
    await check(`${split ? 'S2 the tab of a sign-in in a split' : 'S1 the tab of a sign-in'} goes when its profile is deleted; its address is not loaded again, and a web tab moves`, async () => {
      const { id, ext, partition, space } = await otherProfile('Signs in')
      const web = `http://127.0.0.1:${held.address().port}/${split ? 'pane' : 'plain'}`
      await t.dispatch('space.switch', { id: space })
      const plain = await t.dispatch('tab.new', { url: web })
      try {
        await startSignIn(partition, ext.id, { ...LONG, interactive: true })
        await until(async () => (await pagesAt(t, signInPage)) === 1, 'the sign-in page')
        const [tab] = await tabsAt(signInPage)
        assert.equal(tab?.profileId, id, 'the tab of the sign-in')
        if (split) {
          await t.dispatch('split.add', { itemId: plain })
          await until(async () => (await t.state()).items.some((i) => i.kind === 'split' && i.panes.itemIds.length === 2 && i.panes.itemIds.includes(tab.id)), 'the split')
        }
        const asked = signIns
        const other = await t.dispatch('profile.delete', { id })
        await sleep(1500)
        const s = await t.state()
        // as a person who comes back to it: every tab that came over is shown
        for (const i of s.items.filter((x) => x.kind === 'tab' && x.spaceId === space)) await t.dispatch('tab.activate', { id: i.id })
        await sleep(500)
        const seen = { tabs: (await tabsAt(signInPage)).length, pages: await pagesAt(t, signInPage), loads: signIns - asked, archived: (s.archive ?? []).filter((a) => a.item.url === signInPage && a.item.profileId === id).length }
        assert.deepEqual(seen, { tabs: 0, pages: 0, loads: 0, archived: 0 }, JSON.stringify(seen))
        assert.deepEqual((await tabsAt(web)).map((i) => [i.id, i.kind, i.profileId, i.parentId ?? null]), [[plain, 'tab', other, null]], 'the web tab')
        assert.match((await answer()) ?? 'none', /^error: /)
      } finally {
        await endDriver()
        for (const i of [...(await tabsAt(web)), ...(await tabsAt(signInPage))]) await t.dispatch('tab.close', { id: i.id, force: true })
      }
    })
  }

  await check('W5 a sign-in out of sight lasts a minute at most, whatever time the extension asks for', async () => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY })
    const partition = partitionOf((await t.state()).profiles.find((p) => !p.incognito))
    for (const asked of [30 * 60000, 2 ** 40]) {
      // the app's timers of 50 s or more are noted and run after 1.5 s instead
      await t.app.evaluate(() => {
        const real = globalThis.setTimeout
        globalThis.__long = []
        globalThis.__realTimeout = real
        globalThis.setTimeout = (fn, ms, ...a) => {
          if (!(ms >= 50000)) return real(fn, ms, ...a)
          globalThis.__long.push(ms)
          return real(fn, 1500, ...a)
        }
      })
      try {
        await startSignIn(partition, ext.id, { ...LONG, timeoutMsForNonInteractive: asked })
        await until(async () => (await pagesAt(t, signInPage)) === 1, 'the sign-in page')
        await until(async () => (await answer()) !== null, 'the answer', 5000)
        assert.match(await answer(), /^error: User interaction required/)
        const long = await t.app.evaluate(() => globalThis.__long)
        assert.deepEqual(long, [60000], `asked for ${asked}, waits ${JSON.stringify(long)}`)
        await until(async () => (await pagesAt(t, signInPage)) === 0, 'the page to close', 3000)
      } finally {
        await t.app.evaluate(() => (globalThis.setTimeout = globalThis.__realTimeout))
        await endDriver()
      }
    }
  })
  held.close()

  await check('W6 the hidden view that stops a worker outlives a garbage collection', async () => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: IDENTITY })
    const partition = partitionOf((await t.state()).profiles.find((p) => !p.incognito))
    await t.app.evaluate(
      async ({ app, session }, { partition, id }) => {
        const sw = session.fromPartition(partition).serviceWorkers
        const scope = `chrome-extension://${id}/`
        await sw.startWorkerForScope(scope)
        // the worker as one that does not end by itself: it is still listed after the extension is turned off, so swyr stops it
        const real = sw.getAllRunning
        const mine = Object.entries(real.call(sw)).filter(([, v]) => v.scope === scope)
        sw.getAllRunning = () => ({ ...real.call(sw), ...Object.fromEntries(mine) })
        const seen = { listed: mine.length, collected: 0, goneAfter: 0, stopped: 0, failed: 0 }
        process.getBuiltinModule('v8').setFlagsFromString('--expose-gc')
        const gc = process.getBuiltinModule('vm').runInNewContext('gc')
        const watch = (_e, wc) => {
          const d = wc.debugger
          const send = d.sendCommand
          d.sendCommand = async function (name, ...a) {
            if (name === 'ServiceWorker.stopWorker') {
              try {
                await send.call(this, name, ...a)
                seen.stopped++
              } catch (e) {
                seen.failed++
                seen.error = e.message
                throw e
              }
              return
            }
            const r = await send.call(this, name, ...a)
            if (name === 'ServiceWorker.enable') {
              await new Promise((done) => setTimeout(done, 0))
              gc()
              await new Promise((done) => setTimeout(done, 50))
              seen.collected++
              if (wc.isDestroyed()) seen.goneAfter++
            }
            return r
          }
        }
        app.on('web-contents-created', watch)
        globalThis.__stops = seen
        globalThis.__endStops = () => {
          sw.getAllRunning = real
          app.off('web-contents-created', watch)
        }
      },
      { partition, id: ext.id }
    )
    try {
      assert.equal(await t.dispatch('extensions.toggle', { id: ext.id, enabled: false }), true)
      await until(() => t.app.evaluate(() => globalThis.__stops.stopped + globalThis.__stops.failed > 0), 'the stop of the worker', 5000).catch(() => undefined)
      const seen = await t.app.evaluate(() => globalThis.__stops)
      assert.deepEqual(seen, { listed: 1, collected: 1, goneAfter: 0, stopped: 1, failed: 0 }, JSON.stringify(seen))
    } finally {
      await t.app.evaluate(() => globalThis.__endStops())
      await t.dispatch('extensions.toggle', { id: ext.id, enabled: true })
    }
  })

  await check('L1 the start and the failure of a load are printed without the query string', async () => {
    const id = await t.dispatch('tab.new', { url: `${refused}?private=words#part` })
    const failure = () => loads().find((l) => l.startsWith('[swyr test] load failed ') && l.includes(refused))
    await until(failure, 'the failure line').catch((err) => assert.fail(`${err.message}; lines: ${loads().join(' | ')}`))
    const m = /^\[swyr test\] load failed contents (\d+) tab main frame (\S+) code (-?\d+)$/.exec(failure())
    assert.ok(m, failure())
    assert.deepEqual([m[2], m[3]], [refused, '-102'])
    assert.ok(loads().includes(`[swyr test] load start contents ${m[1]} tab main frame ${refused}`), 'the start line: ' + loads().join(' | '))
    assert.ok(loads().some((l) => /load start contents \d+ hidden extension view main frame /.test(l) && l.endsWith(` ${manifest}`)), 'the hidden view: ' + loads().join(' | '))
    assert.doesNotMatch(loads().join('\n'), /private=words|#part/)
    await t.dispatch('tab.close', { id })
  })

  await check('L2 the lines end at a limit', async () => {
    await t.app.evaluate(({ BrowserWindow }) => {
      const w = new BrowserWindow({ show: false })
      for (let i = 0; i < 6000; i++) w.webContents.emit('did-fail-provisional-load', {}, -3, '', 'http://127.0.0.1/' + 'x'.repeat(5000), true, 0, 0)
      w.destroy()
    })
    await until(() => loads().some((l) => l.endsWith('no more lines')), 'the last line')
    await sleep(300)
    // the lines printed before this test began to listen are not counted
    assert.ok(loads().length > 4000 && loads().length <= 5001, `${loads().length} lines`)
    assert.equal(loads().findIndex((l) => l.endsWith('no more lines')), loads().length - 1, 'nothing after the last line')
    assert.ok(loads().every((l) => l.length < 400), 'every line is short')
  })
} finally {
  await t.close().catch((err) => failures.push(err.message))
  dropping.close()
}

// ----- store extensions that are off or held when their profile is deleted: runs of their own, each step on its own folder of data
const offAndHeld = async (relaunch) => {
  const userData = tmpDir('swyr-crash104-')
  const away = tmpDir('swyr-crash104-')
  const storeExt = () => {
    const der = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' })
    return { key: der.toString('base64'), id: [...crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('') }
  }
  const exts = { on: storeExt(), off: storeExt(), held: storeExt() }
  let profile = ''
  let partition = ''
  const dirOf = (x, version) => path.join(userData, 'extensions', profile, x.id, `${version}_0`)
  const copy = (x, version, permissions) => {
    fs.mkdirSync(dirOf(x, version), { recursive: true })
    fs.writeFileSync(path.join(dirOf(x, version), 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'swyr store', version, key: x.key, permissions, background: { service_worker: 'sw.js' } }))
    fs.writeFileSync(path.join(dirOf(x, version), 'sw.js'), 'chrome.runtime.onInstalled.addListener(() => {})')
  }
  const loadedIn = (a) => a.app.evaluate(({ session }, [p, ids]) => ids.map((id) => session.fromPartition(p).extensions.getExtension(id)?.version ?? null), [partition, [exts.on.id, exts.off.id, exts.held.id]])
  const listed = async (a) => {
    const l = (await a.state()).extensions
    return Object.fromEntries(Object.entries(exts).map(([k, x]) => [k, l.filter((e) => e.id === x.id).map((e) => [e.profileId === profile, e.enabled, e.version, e.needsApproval ?? null])]))
  }
  /** the profile's session opens with a tab in a space of its own */
  const open = async (a, first = false) => {
    const s = await a.state()
    const space = s.spaces.find((x) => x.profileId === profile)?.id ?? (await a.dispatch('space.new', { name: 'Store', profileId: profile }))
    await a.dispatch('space.switch', { id: space })
    await a.dispatch('tab.new', { url: refused })
    await a.dispatch('extensions.toggle', { id: 'none', profileId: profile, enabled: false })
    if (first) return
    await until(async () => (await loadedIn(a))[0] === '1.0.0', 'the extension that is on')
    // the ones after it in the folder had their turn too
    await sleep(1500)
  }
  const start = async () => {
    const a = await launch({ userData, log: LOG })
    await a.waitFor((s) => s.windows?.length, 'window').then(() => a.dispatch('settings.set', { spacesEnabled: true }))
    await a.waitFor((s) => s.windows?.length === 1, 'window')
    return a
  }
  const file = path.join(away, 'export.json')
  const remove = async (a) => {
    await a.app.evaluate(({ session }, p) => {
      const ses = session.fromPartition(p)
      const { clearCache } = ses
      globalThis.__done = false
      ses.clearCache = async function (...x) {
        await clearCache.apply(this, x)
        delete ses.clearCache
        globalThis.__done = true
      }
    }, partition)
    assert.ok(await a.dispatch('profile.delete', { id: profile }))
    await until(() => a.app.evaluate(() => globalThis.__done), 'the clearing')
    assert.deepEqual(await loadedIn(a), [null, null, null], 'all unloaded')
    assert.deepEqual(await listed(a), { on: [], off: [], held: [] }, 'none is listed while the profile is gone')
  }
  /** extension commands with the id of the deleted profile, as from a click that races the deletion */
  const refusedNow = async (a) => {
    const rows = async () => (await a.state()).settings.extensions
    const loadedAnywhere = () =>
      a.app.evaluate(({ session, webContents }, [p, ids]) => {
        const all = new Set([session.defaultSession, session.fromPartition(p), ...webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => w.session)])
        return [...all].flatMap((s) => ids.filter((id) => s.extensions.getExtension(id)))
      }, [partition, [exts.off.id, exts.held.id]])
    const before = await rows()
    assert.deepEqual(before.filter((x) => x.profileId === profile).map((x) => [x.id, x.enabled]).sort(), [[exts.on.id, true], [exts.off.id, false], [exts.held.id, false]].sort(), 'the kept rows')
    const answers = []
    for (const x of [exts.off, exts.held]) {
      const p = { id: x.id, profileId: profile }
      answers.push(await a.dispatch('extensions.toggle', { ...p, enabled: true }), await a.dispatch('extensions.toggle', p))
      answers.push(await a.dispatch('extensions.openOptions', p), await a.dispatch('extensions.revokeDebugger', p), await a.dispatch('extensions.remove', p))
    }
    const unpacked = await a.dispatch('extensions.loadUnpacked', { path: HELLO, profileId: profile })
    const seen = { answers, unpacked: unpacked?.error ?? 'loaded', loaded: await loadedAnywhere(), same: JSON.stringify(await rows()) === JSON.stringify(before) }
    assert.deepEqual(seen, { answers: Array(10).fill(false), unpacked: 'That profile is gone.', loaded: [], same: true }, 'commands for a deleted profile: ' + JSON.stringify(seen))
  }
  const back = async (a) => {
    const r = await a.dispatch('data.import', { path: file })
    assert.ok(!r.error, r.error)
    await open(a)
    const seen = { loaded: await loadedIn(a), listed: await listed(a) }
    assert.deepEqual(seen, { loaded: ['1.0.0', null, null], listed: { on: [[true, true, '1.0.0', null]], off: [[true, false, '1.0.0', null]], held: [[true, false, '2.0.0', ['bookmarks']]] } }, JSON.stringify(seen))
  }
  let a = await start()
  try {
    profile = await a.dispatch('profile.new', { name: 'Store' })
    partition = `persist:profile-${profile}`
    await open(a, true)
    // (each loaded from its folder as an install does)
    for (const x of Object.values(exts)) {
      copy(x, '1.0.0', ['storage'])
      await a.app.evaluate(({ session }, [p, d]) => session.fromPartition(p).extensions.loadExtension(d).then(() => true), [partition, dirOf(x, '1.0.0')])
    }
    await until(async () => (await loadedIn(a)).every((v) => v === '1.0.0'), 'all three')
    assert.equal(await a.dispatch('extensions.toggle', { id: exts.off.id, profileId: profile, enabled: false }), true)
    await a.close({ keepProfile: true })
    // an update that asks for more, held at the next launch; the older copy goes, as after an update check
    copy(exts.held, '2.0.0', ['storage', 'bookmarks'])
    a = await start()
    await open(a)
    fs.renameSync(dirOf(exts.held, '1.0.0'), path.join(away, 'held-1.0.0'))
    assert.deepEqual((await listed(a)).held, [[true, false, '2.0.0', ['bookmarks']]], 'the update waits for approval')
    assert.equal(await a.dispatch('data.export', { path: file }), file)
    await remove(a)
    if (relaunch) {
      await a.close({ keepProfile: true })
      a = await start()
      assert.deepEqual(await listed(a), { on: [], off: [], held: [] }, 'none is listed after the relaunch')
    }
    await refusedNow(a)
    await back(a)
    assert.equal(await a.dispatch('extensions.toggle', { id: exts.held.id, profileId: profile, enabled: true }), true)
    assert.deepEqual([(await loadedIn(a))[2], (await listed(a)).held], ['2.0.0', [[true, true, '2.0.0', null]]], 'approved, it loads')
  } finally {
    await a.close()
  }
}
await check('D5 an extension that is off stays off, and a held update stays held, when a deleted profile is imported back in the same run', () => offAndHeld(false))
await check('D6 the same with a relaunch between the deletion and the import', () => offAndHeld(true))

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('crash104-e2e: all passed')
