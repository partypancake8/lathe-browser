// An extension's sign-in without interaction (launchWebAuthFlow, the page out of sight) and a server that asks for a
// user name and password. Hidden launches with a temporary profile, the safe23 fixture and a local server; the
// extension's callback address leads to this machine.
//   S1  asked for a picture or a fetch of the page: that request gets the server's 401, the sign-in goes on and the
//       page's own redirect is the answer
//   S2  the same for a frame of the page's site, a frame of another site, and a frame redirected to such an address
//   S3  asked for the page itself (at the start, after a redirect, where a script of the page sends it): the sign-in ends
//       with "User interaction required."
//   S4  S3, and S2's frame of another site, with an extension that answers such questions (the auth-providers fixture)
//   S5  S1's picture with the options left out: the page goes on right after its load, before the sign-in's short wait is over
// In each no user name or password reaches the server and no dialog of lathe's opens.
// SILENT_ONLY=S1[,S2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('silent199', 6)
process.env.SWYR_TEST_HOST_RULES = 'MAP *.chromiumapp.org 127.0.0.1'
const only = (process.env.SILENT_ONLY || '').split(',').filter(Boolean)
const failed = []
const NEEDS_PERSON = 'error: User interaction required.'

let callback = ''
/** the requests of the current sign-in: path, and whether credentials came with it */
let asked = []
/** the questions of the current sign-in that the answering extension was given: the host it reports to */
let toExtension = []
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  // the fixture extension's own report, sent to the host that asked
  if (p === '/asked') {
    toExtension.push(req.headers.host)
    return res.end('ok')
  }
  asked.push({ path: p, credentials: req.headers.authorization !== undefined })
  const cors = { 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-credentials': 'true', 'cache-control': 'no-store' }
  if (p === '/done' || p.startsWith('/to-locked')) {
    res.writeHead(302, { ...cors, location: p === '/done' ? `${callback}?code=page` : '/locked-after-redirect' })
    return res.end()
  }
  const locked = p.startsWith('/locked')
  const body = p === '/with-picture' ? `<img src="/locked-picture"><script>onload = () => setTimeout(() => (location.href = '/done'), 100)</script>` : 'a page'
  res.writeHead(locked ? 401 : 200, { ...cors, 'content-type': 'text/html; charset=utf-8', ...(locked ? { 'www-authenticate': 'Basic realm="ext-realm"' } : {}) })
  res.end(`<!doctype html><title>${p.slice(1)}</title>${body}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const at = (p, host = '127.0.0.1') => `http://${host}:${port}/${p}`
const signInPage = at('sign-in')

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

function bind(t) {
  const ev = (label, fn, arg) =>
    within(t.app.evaluate(fn, arg), 20000, () => {
      throw new Error(`no answer within 20 s: ${label}`)
    })
  const h = {
    t,
    /** starts a sign-in out of sight from a page of the extension; the usual options keep the page long after its load */
    start: async (url, options = { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 45000 }) => {
      asked = []
      toExtension = []
      await ev(
        'the start of the sign-in',
        async ({ app, BrowserWindow }, { partition, id, details }) => {
          globalThis.__flow?.win.destroy()
          if (!globalThis.__logins) {
            globalThis.__logins = []
            app.on('login', (_e, _wc, d) => globalThis.__logins.push(`${new URL(d.url).pathname} isMainFrame=${d.isMainFrame}`))
          }
          globalThis.__logins.length = 0
          const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
          const flow = (globalThis.__flow = { win, answer: null })
          await win.loadURL(`chrome-extension://${id}/driver.html`)
          void win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(details)}).then((u) => 'url: ' + u, (e) => 'error: ' + e.message)`, true).then(
            (a) => (flow.answer = a),
            (e) => (flow.answer = 'lost: ' + e.message)
          )
        },
        { partition: h.partition, id: h.ext, details: { url, interactive: false, ...options } }
      )
    },
    /** the same, up to the loaded sign-in page */
    startPage: async () => {
      await h.start(signInPage)
      await until(() => h.page('document.title').then((v) => v === 'sign-in'), 'the sign-in page')
    },
    /** what the extension got back, null while the sign-in is under way */
    answer: () => ev('the answer', () => globalThis.__flow.answer),
    ended: async () => {
      await until(async () => (await h.answer()) !== null, 'the answer')
      return h.answer()
    },
    end: () => ev('the end of the driver', () => globalThis.__flow?.win.destroy()),
    /** a script in the sign-in page, null when there is no such page (or it goes away meanwhile) */
    page: (js) =>
      ev(
        'a script in the sign-in page',
        ({ webContents }, [u, j]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
          if (!wc || wc.isLoadingMainFrame()) return null
          return Promise.race([wc.executeJavaScript(j).catch(() => null), new Promise((r) => wc.once('destroyed', () => r(null)))])
        },
        [signInPage, js]
      ),
    /** the server was asked for these, no credentials came with any request, and no dialog is open */
    quiet: async (paths) => {
      for (const p of paths) assert.ok(asked.some((a) => a.path === p), `${p} was asked for: ${JSON.stringify(asked)}`)
      assert.deepEqual(asked.filter((a) => a.credentials), [], 'requests with credentials')
      const logins = await ev('the questions', () => globalThis.__logins)
      console.log('   questions:', logins.join(', '))
      for (const p of paths.filter((x) => x.startsWith('/locked'))) assert.ok(logins.some((l) => l.startsWith(p + ' ')), `a question for ${p}`)
      assert.equal((await t.state()).windows[0].overlay?.dialog ?? null, null, 'an open dialog')
    },
    /** the answering extension was given the question of this host */
    extensionAsked: async (host) => {
      await until(() => toExtension.includes(`${host}:${port}`), `the extension to be asked for ${host}, asked: ${JSON.stringify(toExtension)}`)
      // time for its answer, which must not reach the server (see quiet)
      await sleep(300)
    },
    /** the sign-in is still under way, and the page's own redirect is its answer */
    goesOn: async (label) => {
      // the end of the sign-in reaches the extension a moment after its page is asked for a password
      await sleep(700)
      const seen = { answer: await h.answer(), page: (await h.page('true')) === true }
      assert.deepEqual(seen, { answer: null, page: true }, `${label}: ${JSON.stringify(seen)}`)
      await h.page("setTimeout(() => (location.href = '/done'), 0), true")
      assert.equal(await h.ended(), `url: ${callback}?code=page`)
    }
  }
  return h
}

async function withApp(fn) {
  const t = await launch()
  const h = bind(t)
  try {
    const s = await t.waitFor((x) => x.windows?.length === 1, 'a window')
    const profile = s.profiles.find((p) => !p.incognito)
    h.partition = profile.partition || `persist:profile-${profile.id}`
    h.ext = (await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/safe23') })).id
    callback = `https://${h.ext}.chromiumapp.org/cb`
    await fn(h)
  } finally {
    await h.end().catch((err) => console.log('cleanup:', err.message))
    await t.close()
  }
}

async function part(name, label, fn) {
  if (only.length && !only.includes(name)) return
  try {
    await withApp(fn)
    console.log('ok', name, label)
  } catch (err) {
    failed.push(name)
    console.log('FAIL', name, label, '-', err.message.slice(0, 600))
  }
}

/** one part of the page is asked for a password: js adds it and resolves when it is done */
async function partAsked(h, label, js, locked, expect, extensionHost) {
  await h.startPage()
  const got = await h.page(js)
  await until(() => asked.some((a) => a.path === locked), `${label} to be asked for`)
  if (extensionHost) await h.extensionAsked(extensionHost)
  await h.goesOn(label)
  assert.equal(got, expect, label)
  await h.quiet([locked])
}
const addFrame = (url) => `new Promise((r) => { const f = document.createElement('iframe'); f.onload = () => r('loaded'); f.src = ${JSON.stringify(url)}; document.body.append(f) })`

/** the page itself is asked for a password */
async function pageAsked(h, extensionHost) {
  await h.start(at('locked-start'))
  assert.equal(await h.ended(), NEEDS_PERSON, 'at the start')
  if (extensionHost) await h.extensionAsked(extensionHost)
  await h.quiet(['/locked-start'])
  await h.start(at('to-locked'))
  assert.equal(await h.ended(), NEEDS_PERSON, 'after a redirect')
  if (extensionHost) await h.extensionAsked(extensionHost)
  await h.quiet(['/to-locked', '/locked-after-redirect'])
  await h.startPage()
  await h.page("setTimeout(() => (location.href = '/locked-later'), 0), true")
  assert.equal(await h.ended(), NEEDS_PERSON, 'where a script of the page sends it')
  if (extensionHost) await h.extensionAsked(extensionHost)
  await h.quiet(['/locked-later'])
  await until(async () => (await h.page('true')) === null, 'the sign-in page to close')
}

/** each case has a sign-in of its own; all are run, and the ones that failed are named together */
async function each(h, cases) {
  const errors = []
  for (const c of cases) await partAsked(h, ...c).catch((err) => errors.push(err.message.split('\n')[0]))
  assert.equal(errors.length, 0, errors.join('; '))
}

await part('S1', 'a password asked for a picture or a fetch of the page does not end the sign-in', (h) =>
  each(h, [
    ['a picture', `new Promise((r) => { const i = new Image(); i.onload = i.onerror = (e) => r(e.type); i.src = '/locked-picture' })`, '/locked-picture', 'error'],
    ['a fetch', `fetch('/locked-fetch').then((r) => r.status)`, '/locked-fetch', 401],
    ['a fetch from another site', `fetch(${JSON.stringify(at('locked-fetch-other', 'localhost'))}, { credentials: 'include' }).then((r) => r.status)`, '/locked-fetch-other', 401]
  ]))

await part('S2', 'nor does one asked for a frame in it', (h) =>
  each(h, [
    ["a frame of the page's site", addFrame('/locked-frame'), '/locked-frame', 'loaded'],
    ['a frame of another site', addFrame(at('locked-frame-other', 'localhost')), '/locked-frame-other', 'loaded'],
    ['a redirected frame', addFrame(at('to-locked', 'localhost')), '/locked-after-redirect', 'loaded']
  ]))

await part('S3', 'one asked for the page itself ends it: the person is needed', (h) => pageAsked(h))

await part('S4', 'the same with an extension that answers such questions', async (h) => {
  const { id } = await h.t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/auth-providers/fast') })
  assert.match(id ?? '', /^[a-p]{32}$/, 'the answering extension loaded')
  // its worker's listener is in place
  await sleep(1000)
  await pageAsked(h, '127.0.0.1')
  await partAsked(h, 'a frame of another site', addFrame(at('locked-frame-other', 'localhost')), '/locked-frame-other', 'loaded', 'localhost')
})

await part('S5', 'nor does a picture end one with the options left out', async (h) => {
  await h.start(at('with-picture'), {})
  assert.equal(await h.ended(), `url: ${callback}?code=page`)
  await h.quiet(['/locked-picture'])
})

server.close()
server.closeAllConnections()
if (failed.length) {
  console.log(`silent199: failed: ${failed.join(', ')}`)
  process.exitCode = 1
} else console.log('silent199: all ok')
