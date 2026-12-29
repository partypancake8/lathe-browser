// An extension's sign-in (launchWebAuthFlow) whose page goes on to another address before its own load is over, and one
// whose page cannot be loaded. Hidden launches with a temporary profile, the safe23 fixture and local servers; the
// extension's callback address leads to this machine. Out of sight unless named otherwise:
//   E1  a script of the page goes straight to the callback address at once: that address is the answer
//   E2  a script goes at once to another page, which redirects to the callback address: the same
//   E3  the sign-in address refuses the connection, has a certificate that is not trusted, or answers with no page: the
//       sign-in ends with the load error within a few seconds
//   E4  a script goes on to an address that refuses the connection, at once or after the load, or to one with such a
//       certificate: the same; a frame that refuses the connection does not end the sign-in
//   E5  a page that goes on at once to one that stays there, with abortOnLoadForNonInteractive false: the sign-in ends at
//       its time limit
//   E6  a script goes on at once to a page that asks for a user name and password: the person is needed, none is sent
//   E7  E1 and E2 in a tab
// After each answer the sign-in page closes. EARLY_ONLY=E1[,E2] runs only those parts; the run fails at the end when a
// part failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { launch, repo, sleep, tmpDir, within } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('early201', 6)
process.env.SWYR_TEST_HOST_RULES = 'MAP *.chromiumapp.org 127.0.0.1'
const only = (process.env.EARLY_ONLY || '').split(',').filter(Boolean)
const failed = []
const NOT_LOADED = 'error: Authorization page could not be loaded.'
const NEEDS_PERSON = 'error: User interaction required.'
/** the load error comes well before the shortest time limit (11 s) */
const PROMPT_MS = 5000

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))

const certs = tmpDir('swyr-early201-')
execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=early201', '-keyout', path.join(certs, 'key.pem'), '-out', path.join(certs, 'cert.pem')], { stdio: 'ignore' })
const untrusted = https.createServer({ key: fs.readFileSync(path.join(certs, 'key.pem')), cert: fs.readFileSync(path.join(certs, 'cert.pem')) }, (_req, res) => res.end('a page'))
const untrustedUrl = `https://127.0.0.1:${await listen(untrusted)}/`

// a port nothing listens on
const gone = http.createServer()
const closedUrl = `http://127.0.0.1:${await listen(gone)}/`
await new Promise((r) => gone.close(r))

let callback = ''
/** the requests of the current sign-in: path, and whether credentials came with it */
let asked = []
const go = (to) => `<script>location.href = ${JSON.stringify(to)}</script>`
// the picture keeps the page's load from being over while its script goes on
const atOnce = (to) => `<img src="/slow">${go(to)}`
const pages = {
  '/straight': () => atOnce(`${callback}?code=straight`),
  '/other-page': () => atOnce('/done'),
  '/to-closed': () => atOnce(closedUrl),
  '/to-closed-later': () => `<script>onload = () => setTimeout(() => (location.href = ${JSON.stringify(closedUrl)}), 300)</script>`,
  '/to-untrusted': () => atOnce(untrustedUrl),
  '/frame-closed': () => `<iframe src="${closedUrl}"></iframe><script>onload = () => setTimeout(() => (location.href = '/done'), 500)</script>`,
  '/to-still': () => atOnce('/still'),
  '/still': () => 'a page',
  '/to-locked': () => atOnce('/locked')
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  asked.push({ path: p, credentials: req.headers.authorization !== undefined })
  if (p === '/slow') return setTimeout(() => res.writeHead(404).end(), 3000)
  if (p === '/done') return res.writeHead(302, { location: `${callback}?code=page` }).end()
  if (p === '/empty') return res.writeHead(204).end()
  if (p === '/locked') return res.writeHead(401, { 'www-authenticate': 'Basic realm="early201"' }).end('locked')
  if (!pages[p]) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${p.slice(1)}</title>${pages[p]()}`)
})
const port = await listen(server)
const at = (p) => `http://127.0.0.1:${port}/${p}`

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
    /**
     * one sign-in from a page of the extension: what the extension got back and after how long. The usual options keep the
     * page after its load, and its time limit is 11 s
     */
    signIn: async (url, options = { abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 1000 }) => {
      asked = []
      await ev(
        'the start of the sign-in',
        async ({ app, BrowserWindow }, { partition, id, details }) => {
          globalThis.__flow?.win.destroy()
          const win = new BrowserWindow({ show: false, webPreferences: { partition, sandbox: true, contextIsolation: true } })
          const flow = (globalThis.__flow = { win, answer: null, ms: 0, pages: [] })
          await win.loadURL(`chrome-extension://${id}/driver.html`)
          // the pages made from here on: the sign-in's
          app.on('web-contents-created', (_e, wc) => flow.pages.push(wc))
          const from = Date.now()
          const answered = (a) => {
            flow.answer = a
            flow.ms = Date.now() - from
          }
          void win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(details)}).then((u) => 'url: ' + u, (e) => 'error: ' + e.message)`, true).then(answered, (e) => answered('lost: ' + e.message))
        },
        { partition: h.partition, id: h.ext, details: { url, interactive: false, ...options } }
      )
      const seen = () => ev('the answer', () => ({ answer: globalThis.__flow.answer, ms: globalThis.__flow.ms, made: globalThis.__flow.pages.length, open: globalThis.__flow.pages.filter((p) => !p.isDestroyed()).length }))
      const got = await until(async () => ((await seen()).answer !== null ? seen() : null), 'the answer', 20000)
      console.log(`   ${url.replace(/:\d+/, '')}: ${got.answer.replace(/\/\/[a-p]{32}\./, '//')} after ${got.ms} ms`)
      assert.ok(got.made >= 1, 'a sign-in page was made')
      await until(async () => (await seen()).open === 0, 'the sign-in page to close')
      assert.deepEqual(asked.filter((a) => a.credentials), [], 'requests with credentials')
      return got
    },
    end: () => ev('the end of the driver', () => globalThis.__flow?.win.destroy())
  }
  return h
}

async function part(name, label, fn) {
  if (only.length && !only.includes(name)) return
  try {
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
    console.log('ok', name, label)
  } catch (err) {
    failed.push(name)
    console.log('FAIL', name, label, '-', err.message.slice(0, 600))
  }
}

/** each address has a sign-in of its own; all are run, and the ones that failed are named together */
async function each(h, cases, check) {
  const errors = []
  for (const [url, ...expect] of cases) {
    try {
      check(await h.signIn(url), ...expect)
    } catch (err) {
      errors.push(`${url}: ${err.message.replace(/\s+/g, ' ')}`)
    }
  }
  assert.equal(errors.length, 0, errors.join('; '))
}
const notLoaded = (got) => {
  assert.equal(got.answer, NOT_LOADED)
  assert.ok(got.ms < PROMPT_MS, `the error came after ${got.ms} ms`)
}

await part('E1', 'a script that goes straight to the callback address at once ends the sign-in well', async (h) => {
  assert.equal((await h.signIn(at('straight'))).answer, `url: ${callback}?code=straight`)
  assert.equal((await h.signIn(at('straight'), {})).answer, `url: ${callback}?code=straight`, 'with the options left out')
})

await part('E2', 'so does one that goes at once to a page that redirects there', async (h) => {
  assert.equal((await h.signIn(at('other-page'))).answer, `url: ${callback}?code=page`)
  assert.equal((await h.signIn(at('other-page'), {})).answer, `url: ${callback}?code=page`, 'with the options left out')
})

await part('E3', 'a sign-in address that cannot be loaded ends it with the load error', (h) => each(h, [[closedUrl], [untrustedUrl], [at('empty')]], notLoaded))

await part('E4', 'so does a page the sign-in page goes on to, and a frame does not', async (h) => {
  await each(h, [[at('to-closed')], [at('to-closed-later')], [at('to-untrusted')]], notLoaded)
  assert.equal((await h.signIn(at('frame-closed'))).answer, `url: ${callback}?code=page`, 'with a frame that cannot be loaded')
})

await part('E5', 'a page that goes on at once and then stays ends it at the time limit', async (h) => {
  const got = await h.signIn(at('to-still'))
  assert.ok(asked.some((a) => a.path === '/still'), 'the second page was asked for')
  assert.equal(got.answer, NEEDS_PERSON)
  assert.ok(got.ms >= 10500 && got.ms < 14000, `it ended after ${got.ms} ms`)
})

await part('E6', 'a page asked for a password after such a step needs the person', async (h) => {
  const got = await h.signIn(at('to-locked'))
  assert.ok(asked.some((a) => a.path === '/locked'), 'the locked page was asked for')
  assert.equal(got.answer, NEEDS_PERSON)
  assert.ok(got.ms < PROMPT_MS, `it ended after ${got.ms} ms`)
})

await part('E7', 'E1 and E2 in a tab', async (h) => {
  assert.equal((await h.signIn(at('straight'), { interactive: true })).answer, `url: ${callback}?code=straight`)
  assert.equal((await h.signIn(at('other-page'), { interactive: true })).answer, `url: ${callback}?code=page`)
})

for (const s of [server, untrusted]) {
  s.close()
  s.closeAllConnections()
}
if (failed.length) {
  console.log(`early201: failed: ${failed.join(', ')}`)
  process.exitCode = 1
} else console.log('early201: all ok')
