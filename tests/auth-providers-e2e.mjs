// Two webRequestAuthProvider extensions (tests/fixtures/auth-providers): "slow" never answers and is loaded first,
// "fast" answers its realm at once and declines the rest. They are asked together, so
//   1. the fast one's credentials sign the page in at once (not after the slow one's wait)
//   2. when nobody gives credentials, swyr's own dialog comes after one overall cap (about 10 s), not one per extension
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'

const asked = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/asked') {
    asked.push({ who: u.searchParams.get('who'), realm: u.searchParams.get('realm'), at: Date.now() })
    res.writeHead(200, { 'content-type': 'text/plain' })
    return res.end('ok')
  }
  const realm = u.pathname === '/basic' ? 'ext-realm' : 'other-realm'
  if (req.headers.authorization === 'Basic ' + Buffer.from('ext-user:ext-pass').toString('base64') && realm === 'ext-realm') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>authed</title>')
  }
  res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/html' })
  res.end('<!doctype html><title>denied</title>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
const win = (s) => s.windows[0]
const title = (u) =>
  t.app.evaluate(async ({ webContents }, x) => (await webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === x)?.executeJavaScript('document.title', true)) ?? '', u)
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // a first tab makes the profile session the extensions load into
  await t.dispatch('tab.new', { url: 'about:blank' })
  for (const dir of ['slow', 'fast']) {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/auth-providers', dir) })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, dir + ' loaded: ' + JSON.stringify(ext))
  }
  await sleep(1000)

  // ----- 1
  const t1 = Date.now()
  const item = await t.dispatch('tab.new', { url: at('/basic') })
  let got = ''
  for (let i = 0; i < 60 && got !== 'authed'; i++) {
    got = await title(at('/basic')).catch(() => '')
    if (got !== 'authed') await sleep(100)
  }
  const took = Date.now() - t1
  console.log('signed in', got, 'in', took, 'ms; asked', JSON.stringify(asked))
  assert.equal(got, 'authed', 'the fast extension signed the page in')
  assert.ok(took < 5000, 'not held back by the slow extension: ' + took + ' ms')
  assert.ok(asked.some((a) => a.who === 'slow' && a.realm === 'ext-realm'), 'the slow extension was asked too')
  assert.notEqual(win(await t.state()).overlay?.dialog, 'httpAuth', 'no swyr dialog')
  console.log('ok the first extension to give credentials wins, asked together')
  await t.dispatch('tab.close', { id: item })

  // ----- 2
  const t2 = Date.now()
  const other = await t.dispatch('tab.new', { url: at('/basic-other') })
  const s = await t.waitFor((s) => win(s).overlay?.dialog === 'httpAuth', 'swyr dialog', 20000)
  const waited = Date.now() - t2
  console.log('dialog after', waited, 'ms')
  assert.equal(win(s).overlay.realm, 'other-realm')
  assert.ok(waited >= 8000 && waited < 13000, 'one overall cap: ' + waited + ' ms')
  assert.ok(asked.some((a) => a.who === 'fast' && a.realm === 'other-realm') && asked.some((a) => a.who === 'slow' && a.realm === 'other-realm'), 'both asked')
  await t.dispatch('auth.respond', { promptId: win(s).overlay.promptId, cancel: true })
  await t.dispatch('tab.close', { id: other })
  console.log('ok with no credentials, swyr\'s dialog comes after one overall cap')
  console.log('auth-providers: passed')
} finally {
  await t.close()
  server.close()
}
