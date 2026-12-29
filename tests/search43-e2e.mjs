// Search suggestions and link rules (BUGS rows 790 to 793), in hidden launches with a temporary profile and local
// stand-ins for the engine's suggest address only.
//   L1  a link rule with a path matches whatever the case of either side, and only at a path boundary
//   P1  the rule for what may be sent: search phrases yes; addresses, credentials, local paths and tokens no
//   P2  typed into the command bar and asked through the command, none of those reach the stand-in, a phrase does
//   P3  a private window sends nothing at all
//   E1  answers in ISO-8859-1 and in UTF-8 both read right, and the built-in service is asked for UTF-8
//   N1  the request goes through the engine's network stack (the proxy gets it), with no cookies or credentials
// SEARCH43_ONLY=P1,E1 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { matchRule, ruleMatches } from '../src/main/linkrules/LinkRules.ts'
import { suggestEndpoint } from '../src/shared/commandbarRank.ts'
import * as urls from '../src/shared/url.ts'

watchdog('search43', 5)
const only = (process.env.SEARCH43_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 12).join('\n    '))
  }
}

// ----- the stand-in suggest service; as a proxy it gets absolute addresses
const hits = []
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://standin.invalid')
  if (!u.pathname.startsWith('/ac')) {
    res.writeHead(404)
    return res.end()
  }
  const q = u.searchParams.get('q') ?? ''
  hits.push({ q, proxied: /^http:/i.test(req.url), headers: req.headers })
  if (q === 'needs sign in') {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="standin"' })
    return res.end('[]')
  }
  if (q === 'moved away') {
    res.writeHead(302, { location: '/ac?q=followed' })
    return res.end()
  }
  const latin = q.startsWith('latin')
  const body = JSON.stringify([q, [`${q} café`, `${q} two`]])
  res.writeHead(200, {
    'content-type': latin ? 'text/javascript; charset=ISO-8859-1' : 'text/javascript; charset=UTF-8',
    'set-cookie': 'track=1; Path=/; Max-Age=3600'
  })
  res.end(Buffer.from(body, latin ? 'latin1' : 'utf8'))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const sent = () => hits.map((h) => h.q)

// long, letters mixed with digits, and plainly made up
const FAKE_KEY = 'fake' + '0a1b'.repeat(6)
const PHRASES = [
  'alpaca', 'what is pumpking', 'node.js tutorial', 'and/or', 'TCP/IP basics', '24/7 gym', 'Star Wars: Andor', 'note: buy milk', 'recipe:', 'Blade Runner 2049: review', '"Alien": the ending', 'Vitamin C: benefits', 'café: menu', '10/12/2026 moon', 'time 12:30', '16:9 monitor',
  'site:example.com cats', 'C++ vs C#', 'is example.com down', 'café près de moi', "what's 5 + 5 = ?", '12*7=', 'phone 555-010-9999', 'version 10.15.7', '\u201cAlien\u201d: the ending',
  'Donaudampfschifffahrtsgesellschaft', '100% wool'
]
const SECRETS = [
  // (one word with a colon inside it, a wide one too)
  '映画：予告編', 'define:word', 'admin：hunter2',
  'admin:hunter2@192.168.1.1', 'admin:hunter2', 'admin:hunter2@192.168.1.1 notes', 'user: pass@host', 'user: pass @host', 'note:buy milk', 'https:', 'smb:', 'open ftp:', 'https: //example.com/a', '192.168.1.1: admin', 'nas.local:', '1234 5678 9012 3456', 'admin:hunter2@nas', 'my login admin:hunter2@nas now', 'someone@mail.example',
  'ftp://user:pass@host', 'ftp:', 'ftp:/', 'smb://nas/share', 'https://example.com/reset?token=abc', 'see https://example.com/a?b=c', 'javascript:alert(1)',
  'ssh://root@box', 'example.com', 'example.com/private/page', 'localhost:3000', 'nas:8080/admin', 'nas/admin/users', 'nas/page?id=4', '192.168.1.1',
  '/Users/someone/Documents/plan.txt', '/Users/someone/My Documents/plan.txt', '/', '~/notes', '~', './run.sh', '../up', 'open /etc/hosts', '"/etc/hosts"',
  '\\\\server\\share', 'C:\\Users\\someone', 'C:/Users/someone', 'site:/etc/hosts', 'site:nas/admin/x', FAKE_KEY, `key ${FAKE_KEY}`,
  // the same inside quotes and punctuation of any script
  `\u201c${FAKE_KEY}\u201d`, `\u300c${FAKE_KEY}\u300d`, `${FAKE_KEY}\u2026`, `key ${FAKE_KEY}\u3002`, `\u00ab${FAKE_KEY}\u00bb,`,
  'password=hunter2', 'token=abc123', 'my password=hunter2 now', 'password="hunter2"', 'y=mx',
  '1234.5678.9012.3456', '1234\u00a05678\u00a09012\u00a03456', '1234\u202f5678\u202f9012\u202f3456', '1234-5678-9012-3456', '1234567890123456',
 
  'session?key=abc', 'word '.repeat(60).trim()
]

await part('L1', 'a link rule with a path ignores case and stops at a path boundary', () => {
  assert.ok(ruleMatches('github.com/Microsoft', 'https://github.com/Microsoft/vscode'), 'capitals in both')
  assert.ok(ruleMatches('github.com/microsoft', 'https://github.com/Microsoft'), 'capitals in the link')
  assert.ok(ruleMatches('github.com/Microsoft', 'https://www.github.com/microsoft/'), 'capitals in the rule, www. in the link')
  assert.ok(ruleMatches('github.com/org', 'https://github.com/org?tab=repositories'))
  assert.ok(ruleMatches('github.com/org/', 'https://github.com/org/repo'))
  assert.ok(!ruleMatches('github.com/org', 'https://github.com/organisation-x'), 'a longer name is another path')
  assert.ok(!ruleMatches('github.com/org', 'https://www.github.com/org-two/repo'))
  assert.ok(ruleMatches('github.com/org*', 'https://github.com/organisation-x'), 'a * still says so')
  const rules = [
    { id: 'site', pattern: 'github.com', spaceId: 'a', profileId: 'p' },
    { id: 'org', pattern: 'github.com/microsoft', spaceId: 'b', profileId: 'p' }
  ]
  assert.equal(matchRule(rules, 'https://github.com/Microsoft/vscode').id, 'org')
  assert.equal(matchRule(rules, 'https://github.com/microsoft-tools').id, 'site')
})

await part('P1', 'only plain search phrases may be sent', () => {
  const plain = urls.isPlainSearchPhrase
  assert.equal(typeof plain, 'function', 'the rule exists')
  assert.deepEqual(PHRASES.filter((q) => !plain(q)), [], 'phrases held back')
  assert.deepEqual(SECRETS.filter((q) => plain(q)), [], 'let through')
  assert.equal(plain(''), false)
})

const until = async (get, ok, label, ms = 10000) => {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}

async function withApp(env, options, fn) {
  const before = {}
  for (const k of Object.keys(env)) before[k] = process.env[k]
  Object.assign(process.env, env)
  let t
  try {
    t = await launch(options)
    await t.waitIdle()
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    await t.dispatch('settings.set', { searchEngine: 'https://duckduckgo.com/?q=%s' })
    await fn(t)
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    await t?.close()
  }
}
const ask = (t, windowId, query) => t.app.evaluate((_e, [w, q]) => globalThis.__swyr.dispatchIn(w, 'search.suggest', { query: q }), [windowId, query])

/** put text into the open command bar of the window whose bar is showing, as a person's paste does */
const typeInBar = (t, text) =>
  t.app.evaluate(async ({ webContents }, txt) => {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || !wc.getURL().startsWith('swyr://overlay')) continue
      const ready = await wc.executeJavaScript(`(() => { const i = document.querySelector('[cmdk-input]'); if (!i) return false; i.focus(); i.select(); return true })()`, true)
      if (!ready) continue
      await wc.insertText(txt)
      return wc.executeJavaScript(`document.querySelector('[cmdk-input]').value`, true)
    }
    return null
  }, text)
const openBar = async (t, windowId) => {
  await t.app.evaluate((_e, w) => globalThis.__swyr.dispatchIn(w, 'commandbar.open', { mode: 'new' }), windowId)
  await t.waitFor((s) => s.windows.find((w) => w.id === windowId)?.overlay?.kind === 'commandbar', 'bar open')
}

if (!only.length || ['P2', 'P3', 'E1'].some((x) => only.includes(x))) {
  await withApp({ SWYR_SUGGEST_URL: `http://127.0.0.1:${port}/ac?q={query}` }, {}, async (t) => {
    const main = (await t.state()).windows[0].id

    await part('P2', 'addresses, credentials, paths and tokens never reach the suggestion service', async () => {
      hits.length = 0
      for (const q of SECRETS) assert.deepEqual(await ask(t, main, q), [], q)
      assert.deepEqual(sent(), [], 'sent to the service')
      assert.deepEqual(await ask(t, main, 'plain phrase'), ['plain phrase café', 'plain phrase two'])
      assert.deepEqual(await ask(t, main, 'yt cats'), [], 'words for a site search')
      assert.deepEqual(sent(), ['plain phrase'])
      assert.deepEqual(await ask(t, main, 'Star Wars: Andor'), ['Star Wars: Andor café', 'Star Wars: Andor two'], 'a title with a colon')
      // the same through the bar itself
      await openBar(t, main)
      for (const q of ['admin:hunter2@192.168.1.1', 'ftp://user:pass@host', '/Users/someone/plan.txt']) {
        assert.equal(await until(() => typeInBar(t, q), (v) => v === q, 'typed'), q)
        await sleep(400)
      }
      assert.equal(await until(() => typeInBar(t, 'badger'), (v) => v === 'badger', 'typed'), 'badger')
      await until(sent, (l) => l.includes('badger'), 'the phrase typed after them')
      assert.deepEqual(sent(), ['plain phrase', 'Star Wars: Andor', 'badger'])
      await t.dispatch('overlay.close', {})
    })

    await part('E1', 'accented suggestions read right in either encoding', async () => {
      assert.deepEqual(await ask(t, main, 'latin menu'), ['latin menu café', 'latin menu two'], 'ISO-8859-1')
      assert.deepEqual(await ask(t, main, 'utf menu'), ['utf menu café', 'utf menu two'], 'UTF-8')
      const built = new URL(suggestEndpoint('https://www.google.com/search?q=%s'))
      assert.equal(built.searchParams.get('ie'), 'utf-8')
      assert.equal(built.searchParams.get('oe'), 'utf-8')
    })

    await part('P3', 'a private window sends nothing', async () => {
      hits.length = 0
      const priv = await t.dispatch('window.newIncognito', {})
      await t.waitFor((s) => s.windows.length === 2, 'private window')
      assert.deepEqual(await ask(t, priv, 'quiet phrase'), [])
      await openBar(t, priv)
      assert.equal(await until(() => typeInBar(t, 'quiet words'), (v) => v === 'quiet words', 'typed'), 'quiet words')
      await sleep(1000)
      assert.deepEqual(sent(), [], 'sent from the private window')
    })
  })
}

await part('N1', "the request uses the engine's network stack, without cookies or credentials", async () => {
  // the suggest host exists only behind the proxy, which the engine is told about the way a system setting would
  const preload = path.join(tmpDir('swyr-search43-'), 'proxy.cjs')
  fs.writeFileSync(preload, `require('electron').app.commandLine.appendSwitch('proxy-server', 'http://127.0.0.1:${port}')\n`)
  await withApp({ SWYR_SUGGEST_URL: 'http://suggest.invalid/ac?q={query}' }, { require: [preload] }, async (t) => {
    const main = (await t.state()).windows[0].id
    hits.length = 0
    await t.app.evaluate(({ session }) => session.defaultSession.cookies.set({ url: 'http://suggest.invalid/', name: 'mine', value: '1' }))
    assert.deepEqual(await ask(t, main, 'proxied words'), ['proxied words café', 'proxied words two'])
    assert.deepEqual(await ask(t, main, 'proxied again'), ['proxied again café', 'proxied again two'])
    assert.deepEqual(await ask(t, main, 'needs sign in'), [])
    assert.deepEqual(await ask(t, main, 'moved away'), [])
    assert.deepEqual(sent(), ['proxied words', 'proxied again', 'needs sign in', 'moved away'], 'no retry, no redirect followed')
    for (const h of hits) {
      assert.equal(h.proxied, true, 'through the proxy')
      for (const name of ['cookie', 'authorization', 'referer', 'origin']) assert.equal(h.headers[name], undefined, `${name} sent: ${h.headers[name]}`)
      assert.doesNotMatch(h.headers['user-agent'] ?? '', /electron|swyr/i)
    }
  })
})

server.close()
if (failed.length) {
  console.log(`search43: ${failed.length} part(s) failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('search43: all parts passed')
