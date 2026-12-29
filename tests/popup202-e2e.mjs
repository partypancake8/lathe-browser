// An extension's sign-in without interaction (launchWebAuthFlow, the page out of sight) whose page, or a frame in it,
// asks for a new window with no click. Hidden launches with a temporary profile, the safe23 fixture and two local
// servers; the extension's callback address leads to this machine.
//   P1  a frame of another site asks, with window.open or a link: the window is refused, the sign-in goes on, and the
//       page's own step to the callback address half a second later is the answer
//   P2  the same for a frame of the page's site: on another port, and at another address of the page's own origin
//   P3  the page itself asks, with a frame in it or without: the sign-in ends with "User interaction required."
//   P4  a frame that cannot be told from the page (it sends no referrer or the page's origin alone, or is a srcdoc
//       frame): the same as P3
// In each no window and no page but the sign-in's is made, what was asked for is not loaded, and afterwards the app has
// the windows and pages it had before.
// POPUP_ONLY=P1[,P2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('popup202', 6)
process.env.SWYR_TEST_HOST_RULES = 'MAP *.chromiumapp.org 127.0.0.1'
const only = (process.env.POPUP_ONLY || '').split(',').filter(Boolean)
const failed = []
const NEEDS_PERSON = 'error: User interaction required.'
/** an ending over the window comes well before the shortest time limit (11 s) */
const PROMPT_MS = 5000

let callback = ''
/** the requests of the current sign-in: path and search */
let asked = []
/** asks for a window at `to`, then tells the page what it got */
const ask = (how, to) => {
  const url = JSON.stringify(to)
  if (how === 'link') return `const a = document.createElement('a'); a.href = ${url}; a.target = '_blank'; document.body.append(a); a.click(); top.postMessage('refused', '*')`
  return `const w = window.open(${url}); top.postMessage(w === null ? 'refused' : 'a window', '*')`
}
const answer = (req, res) => {
  const u = new URL(req.url, 'http://x')
  const q = u.searchParams
  asked.push(u.pathname)
  const send = (body, headers = {}) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end(`<!doctype html><title>${u.pathname.slice(1)}</title><body>${body}`)
  }
  if (u.pathname === '/done') return res.writeHead(302, { location: `${callback}?code=${q.get('code')}` }).end()
  // the page goes on half a second after the frame has asked
  const goOn = `<script>addEventListener('message', (e) => setTimeout(() => (location.href = '/done?code=' + encodeURIComponent(e.data)), 500))</script>`
  if (u.pathname === '/with-frame') return send(`${goOn}<iframe src="${q.get('frame').replaceAll('&', '&amp;')}"></iframe>`)
  if (u.pathname === '/with-srcdoc') return send(`${goOn}<iframe srcdoc="${`<body><script>${ask('open', '/window')}</script>`.replaceAll('"', '&quot;')}"></iframe>`)
  if (u.pathname === '/asks') return send(`${goOn}<iframe src="/still"></iframe><script>onload = () => { ${ask(q.get('how'), q.get('to'))} }</script>`)
  if (u.pathname === '/asks-alone') return send(`${goOn}<script>${ask('open', '/window')}</script>`)
  if (u.pathname === '/frame') return send(`<script>${ask(q.get('how'), q.get('to'))}</script>`, q.get('policy') ? { 'referrer-policy': q.get('policy') } : {})
  if (u.pathname === '/still' || u.pathname === '/window') return send('a page')
  res.writeHead(404).end()
}
const servers = [http.createServer(answer), http.createServer(answer)]
const [port, otherPort] = await Promise.all(servers.map((s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)))))
const page = `http://127.0.0.1:${port}`
const sameSite = `http://127.0.0.1:${otherPort}`
const otherSite = `http://localhost:${otherPort}`
const query = (o) => new URLSearchParams(o).toString()
const withFrame = (origin, o) => `${page}/with-frame?${query({ frame: `${origin}/frame?${query({ how: 'open', to: '/window', ...o })}` })}`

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
    /** one sign-in from a page of the extension: what the extension got back and after how long (time limit 11 s) */
    signIn: async (url) => {
      asked = []
      await ev(
        'the start of the sign-in',
        async ({ app, BrowserWindow, webContents }, { partition, id, details }) => {
          const flow = (globalThis.__flow ??= { win: null, made: [], windows: 0 })
          if (!flow.win) {
            flow.win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
            await flow.win.loadURL(`chrome-extension://${id}/driver.html`)
            app.on('web-contents-created', (_e, wc) => flow.made.push(wc))
            app.on('browser-window-created', () => flow.windows++)
          }
          flow.made.length = 0
          flow.windows = 0
          flow.answer = null
          flow.count = () => ({ windows: BrowserWindow.getAllWindows().length, pages: webContents.getAllWebContents().filter((w) => !w.isDestroyed()).length })
          flow.before = flow.count()
          const from = Date.now()
          const answered = (a) => {
            flow.answer = a
            flow.ms = Date.now() - from
          }
          void flow.win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(details)}).then((u) => 'url: ' + u, (e) => 'error: ' + e.message)`, true).then(answered, (e) => answered('lost: ' + e.message))
        },
        { partition: h.partition, id: h.ext, details: { url, interactive: false, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 1000 } }
      )
      const seen = () =>
        ev('the answer', () => {
          const f = globalThis.__flow
          return { answer: f.answer, ms: f.ms, made: f.made.length, open: f.made.filter((p) => !p.isDestroyed()).length, windows: f.windows, before: f.before, after: f.count() }
        })
      const got = await until(async () => ((await seen()).answer !== null ? seen() : null), 'the answer', 20000)
      console.log(`   ${decodeURIComponent(decodeURIComponent(url)).replace(/:\d+/g, '')}: ${got.answer.replace(/\/\/[a-p]{32}\./, '//')} after ${got.ms} ms`)
      await until(async () => (await seen()).open === 0, 'the sign-in page to close')
      // time for a window that comes late
      await sleep(300)
      const end = await seen()
      assert.deepEqual({ windows: end.windows, pages: end.made }, { windows: 0, pages: 1 }, 'made during the sign-in, its own page included')
      assert.deepEqual(end.after, end.before, 'the windows and pages of the app after the sign-in and before')
      assert.ok(!asked.includes('/window'), 'the address of the window was not asked for')
      return got
    },
    end: () => ev('the end of the driver', () => globalThis.__flow?.win?.destroy())
  }
  return h
}

async function part(name, label, cases, check) {
  if (only.length && !only.includes(name)) return
  const errors = []
  try {
    const t = await launch()
    const h = bind(t)
    try {
      const s = await t.waitFor((x) => x.windows?.length === 1, 'a window')
      const profile = s.profiles.find((p) => !p.incognito)
      h.partition = profile.partition || `persist:profile-${profile.id}`
      h.ext = (await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/safe23') })).id
      callback = `https://${h.ext}.chromiumapp.org/cb`
      // each has a sign-in of its own; all are run, and the ones that failed are named together
      for (const [what, url] of cases) {
        try {
          check(await h.signIn(url))
        } catch (err) {
          errors.push(`${what}: ${err.message.replace(/\s+/g, ' ')}`)
        }
      }
    } finally {
      await h.end().catch((err) => console.log('cleanup:', err.message))
      await t.close()
    }
    assert.equal(errors.length, 0, errors.join('; '))
    console.log('ok', name, label)
  } catch (err) {
    failed.push(name)
    console.log('FAIL', name, label, '-', err.message.slice(0, 1200))
  }
}

const goesOn = (got) => assert.equal(got.answer, `url: ${callback}?code=refused`)
const ends = (got) => {
  assert.equal(got.answer, NEEDS_PERSON)
  assert.ok(got.ms < PROMPT_MS, `it ended after ${got.ms} ms`)
}

await part(
  'P1',
  'a window a frame of another site asks for is refused and the sign-in goes on',
  [
    ['window.open', withFrame(otherSite, {})],
    ["window.open of an address of the page's origin", withFrame(otherSite, { to: `${page}/window` })],
    ['a link', withFrame(otherSite, { how: 'link' })]
  ],
  goesOn
)

await part(
  'P2',
  "so is one a frame of the page's site asks for",
  [
    ['on another port', withFrame(sameSite, {})],
    ["on the page's origin", withFrame(page, {})]
  ],
  goesOn
)

await part(
  'P3',
  'one the page itself asks for ends the sign-in',
  [
    ['with no frame', `${page}/asks-alone`],
    ['with a frame', `${page}/asks?${query({ how: 'open', to: '/window' })}`],
    ['with a frame, to another site', `${page}/asks?${query({ how: 'open', to: `${otherSite}/window` })}`],
    ['with a frame, by a link', `${page}/asks?${query({ how: 'link', to: '/window' })}`]
  ],
  ends
)

await part(
  'P4',
  'so does one of a frame that cannot be told from the page',
  [
    ['no referrer', withFrame(otherSite, { policy: 'no-referrer' })],
    ["on the page's origin, to another site", withFrame(page, { to: `${otherSite}/window` })],
    ['srcdoc', `${page}/with-srcdoc`]
  ],
  ends
)

for (const s of servers) {
  s.close()
  s.closeAllConnections()
}
if (failed.length) {
  console.log(`popup202: failed: ${failed.join(', ')}`)
  process.exitCode = 1
} else console.log('popup202: all ok')
