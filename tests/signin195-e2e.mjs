// An extension's sign-in (launchWebAuthFlow) whose page holds a frame. Hidden launches with a temporary profile, the
// safe23 fixture and a local server; the extension's callback address leads to this machine.
//   A1  a frame does not end the sign-in; the page's own redirect does: a frame that is redirected to the callback
//       address is stopped, and the page's redirect after it is the answer (page out of sight)
//   A2  the same in a tab, which stays open until then
//   A3  the same for a frame that goes there by a script
// SIGNIN_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('signin195', 10)
process.env.SWYR_TEST_HOST_RULES = 'MAP *.chromiumapp.org 127.0.0.1'
const only = (process.env.SIGNIN_ONLY || '').split(',').filter(Boolean)
const failed = []

let callback = ''
const asked = { redirected: 0, scripted: 0 }
const server = http.createServer((req, res) => {
  const to = (code) => `${callback}?code=${code}`
  if (req.url === '/done' || req.url === '/redirected') {
    if (req.url === '/redirected') asked.redirected++
    res.writeHead(302, { location: to(req.url === '/done' ? 'page' : 'frame') })
    return res.end()
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (req.url !== '/scripted') return res.end(`<!doctype html><title>${req.url.slice(1)}</title>a page`)
  asked.scripted++
  res.end(`<!doctype html><title>frame</title><script>location.href = ${JSON.stringify(to('frame'))}</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const at = (p) => `http://127.0.0.1:${port}/${p}`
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
    win: async () => (await t.state()).windows[0],
    /** starts a sign-in from a page of the extension and waits for the sign-in page */
    start: async (interactive) => {
      await ev(
        'the start of the sign-in',
        async ({ BrowserWindow }, { partition, id, details }) => {
          globalThis.__flow?.win.destroy()
          const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
          const flow = (globalThis.__flow = { win, answer: null })
          await win.loadURL(`chrome-extension://${id}/driver.html`)
          void win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(details)}).then((u) => 'url: ' + u, (e) => 'error: ' + e.message)`, true).then(
            (a) => (flow.answer = a),
            (e) => (flow.answer = 'lost: ' + e.message)
          )
        },
        { partition: h.partition, id: h.ext, details: { url: signInPage, interactive, ...(interactive ? {} : { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 45000 }) } }
      )
      await until(() => h.page('document.title').then((v) => v === 'sign-in'), 'the sign-in page')
    },
    /** what the extension got back, null while the sign-in is under way */
    answer: () => ev('the answer', () => globalThis.__flow.answer),
    end: () => ev('the end of the driver', () => globalThis.__flow?.win.destroy()),
    /** a script in the sign-in page, null when there is no such page */
    page: (js) =>
      ev(
        'a script in the sign-in page',
        ({ webContents }, [u, j]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
          return wc && !wc.isLoadingMainFrame() ? wc.executeJavaScript(j).catch(() => null) : null
        },
        [signInPage, js]
      ),
    /** the sign-in page goes on by itself and is redirected to the callback address */
    finish: async () => {
      await h.page("setTimeout(() => (location.href = '/done'), 0), true")
      await until(async () => (await h.answer()) !== null, 'the answer after the page went on')
      return h.answer()
    }
  }
  return h
}

/** runs with a launch of its own and the extension loaded; env: set for that launch */
async function withApp(fn, env = {}) {
  Object.assign(process.env, env)
  let t
  try {
    t = await launch()
  } finally {
    for (const k of Object.keys(env)) delete process.env[k]
  }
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
    await fn()
    console.log('ok', name, label)
  } catch (err) {
    failed.push(name)
    console.log('FAIL', name, label, '-', err.message.slice(0, 600))
  }
}

// ===================================================================================== A: a frame in the sign-in page
/** a frame of another site is put in the page and goes to the callback address; then the page goes there */
async function frameFirst(h, interactive, how) {
  await h.start(interactive)
  // the loads of that address that got as far as the network, and the pages shown from there
  await h.t.app.evaluate(({ webContents }, [u, cb]) => {
    const tried = (globalThis.__tried = [])
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
    const stopped = [-3, -20]
    wc.on('did-fail-provisional-load', (_e, code, _d, url) => url.startsWith(cb) && !stopped.includes(code) && tried.push(`failed ${code}`))
    wc.on('did-frame-navigate', (_e, url) => url.startsWith(cb) && tried.push('shown'))
  }, [signInPage, callback])
  const before = asked[how]
  await h.page(`(() => { const f = document.createElement('iframe'); f.src = 'http://localhost:${port}/${how}'; document.body.append(f); return true })()`)
  await until(() => asked[how] > before, 'the frame to be asked for')
  await sleep(1000)
  const early = await h.answer()
  const open = (await h.page('true')) === true
  const tried = await h.t.app.evaluate(() => globalThis.__tried)
  assert.deepEqual({ early, open, tried }, { early: null, open: true, tried: [] }, `after the frame: answer ${early}, sign-in page ${open ? 'open' : 'closed'}, loads ${JSON.stringify(tried)}`)
  assert.equal(await h.finish(), `url: ${callback}?code=page`)
  await until(async () => (await h.page('true')) === null, 'the sign-in page to close')
}

await part('A1', "a frame's redirect does not end a sign-in out of sight; the page's own does", () => withApp((h) => frameFirst(h, false, 'redirected')))
await part('A2', "a frame's redirect does not end a sign-in in a tab; the page's own does", () => withApp((h) => frameFirst(h, true, 'redirected')))
await part('A3', 'nor does a frame that goes there by a script, and nothing is loaded from there', () =>
  withApp(async (h) => {
    await frameFirst(h, false, 'scripted')
    await frameFirst(h, true, 'scripted')
  }))

server.close()
server.closeAllConnections()
if (failed.length) {
  console.log(`signin195: failed: ${failed.join(', ')}`)
  process.exitCode = 1
} else console.log('signin195: all ok')
