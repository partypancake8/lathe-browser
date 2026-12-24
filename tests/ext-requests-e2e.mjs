// Extensions get the request path Chrome gives them while swyr's ad blocker and Chrome client hint headers stay on,
// headless, against a local test server, with a test filter list (SWYR_ADBLOCK_FILTERS):
//   1. declarativeNetRequest: static, dynamic and session block rules block; a redirect rule redirects; a
//      modifyHeaders rule changes the request and response headers
//   2. chrome.webRequest onBeforeRequest / onBeforeSendHeaders / onHeadersReceived see a page's requests
//   3. a blocking webRequest listener of a Manifest V3 extension is refused, as in Chrome without install policy
//   4. swyr's own blocker still blocks (and counts), its $csp rules still apply, its allow list still lets a site through, the client hint
//      headers still name Google Chrome, and its hiding rules now apply inside frames too
//   5. Chrome's limits: no host access, no effect; another extension's requests, swyr's own main-process requests
//      and swyr:// pages are never touched; redirects to file: or swyr: never load them; swyr's built-in request
//      extension is never listed
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'

const failures = []
const check = (label, fn) => {
  try {
    fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}

/** request headers the server got, by path (with query) */
const got = new Map()
const TOP = (port) => `<!doctype html><title>request page</title>
<div id="frameRuleHere" class="frame-only-ad">a rule for the frame's site must not hide this</div>
<div id="topRuleHere" class="top-only-ad">the top page's own rule hides this</div>
<iframe id="f" src="http://localhost:${port}/frame" width="400" height="200"></iframe>`
const FRAME = `<!doctype html><title>frame</title>
<div id="frameRuleHere" class="frame-only-ad">the frame's own rule hides this</div>
<div id="topRuleHere" class="top-only-ad">a rule for the top page's site must not hide this</div>`
const server = http.createServer((req, res) => {
  got.set(req.url, { hint: req.headers['sec-ch-ua'] ?? null, dnr: req.headers['x-dnr-req'] ?? null })
  const p = req.url.split('?')[0]
  const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-dnr-resp' }
  if (p === '/page') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(TOP(server.address().port))
  }
  if (p === '/frame') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(FRAME)
  }
  if (p === '/swyr-csp-page') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>csp</title><script>document.title = "ran"</script>')
  }
  if (p === '/redirected') {
    res.writeHead(200, { 'content-type': 'text/plain', ...cors })
    return res.end('redirected')
  }
  if (p === '/dnr-headers') {
    res.writeHead(200, { 'content-type': 'text/plain', ...cors })
    return res.end('x-dnr-req=' + (req.headers['x-dnr-req'] ?? 'none'))
  }
  res.writeHead(200, { 'content-type': p.startsWith('/dnr-') ? 'text/html' : 'text/plain', ...cors })
  res.end(p.startsWith('/dnr-') ? '<!doctype html><title>reached</title>reached' : 'reached')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const at = (p) => `http://127.0.0.1:${port}${p}`

// the blocker's test list: one network rule, one hiding rule per site
const listDir = tmpDir('swyr-ext-requests-')
const filters = path.join(listDir, 'filters.txt')
fs.writeFileSync(filters, ['/swyr-ad-banner.js', "/swyr-csp-page$csp=script-src 'none'", 'localhost##.frame-only-ad', '127.0.0.1##.top-only-ad', ''].join('\n'))
process.env.SWYR_ADBLOCK_FILTERS = filters

const t = await launch()
const inPage = (url, js) =>
  t.app.evaluate(
    async ({ webContents }, [u, j]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      if (!wc) return { error: 'no contents for ' + u }
      return wc.executeJavaScript(j, true)
    },
    [url, js]
  )
const run = (driver, name, args) =>
  t.app.evaluate(
    (_e, [d, n, a]) => globalThis[d].webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true),
    [driver, name, args ?? {}]
  )
const req = (name, args) => run('__reqDriver', name, args)
const limited = (name, args) => run('__limDriver', name, args)
async function waitPage(url, js, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if ((await inPage(url, js).catch(() => false)) === true) return
    await sleep(200)
  }
  throw new Error('page not ready: ' + url)
}
const pageUrl = at('/page')
const fetched = (p) => inPage(pageUrl, `fetch(${JSON.stringify(at(p))}).then((r) => r.text(), (e) => 'blocked: ' + e.message)`)
/** where a tab ends up after loading a URL: its address and the start of its text */
async function landing(url) {
  const item = await t.dispatch('tab.new', { url })
  await sleep(1500)
  const r = await t.app.evaluate(async ({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && (w.getURL() === u || w.getURL().startsWith('file:') || w.getURL().startsWith('swyr://settings')))
    if (!wc) return { url: '', text: '' }
    const text = await wc.executeJavaScript('document.body ? document.body.innerText.slice(0, 200) : ""', true).catch(() => '')
    return { url: wc.getURL(), text }
  }, url)
  await t.dispatch('tab.close', { id: item })
  return r
}

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  check('0 the ad blocker is on', () => assert.equal(s.settings.adblock, true))
  const profile = s.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const loadExt = async (dir, global) => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-apis', dir) })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'extension loaded: ' + JSON.stringify(ext))
    await t.app.evaluate(
      async ({ session, BrowserWindow }, [part, id, g]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis[g] = w
      },
      [partition, ext.id, global]
    )
    return ext
  }
  await loadExt('requests', '__reqDriver')
  await loadExt('requests-limited', '__limDriver')
  const listening = await req('listening')
  const rules = await req('rules')
  const limRules = await limited('rules')
  console.log('listening', JSON.stringify(listening), 'rules', JSON.stringify(rules), JSON.stringify(limRules))

  const item = await t.dispatch('tab.new', { url: pageUrl })
  await waitPage(pageUrl, 'document.readyState === "complete"')
  const tabWc = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.id ?? -1, pageUrl)

  // ----- 1 declarativeNetRequest
  const r1 = {
    static: await fetched('/static-block'),
    dynamic: await fetched('/dynamic-block'),
    session: await fetched('/session-block'),
    redirect: await fetched('/dnr-redirect'),
    plain: await fetched('/plain-ok')
  }
  const headers = await inPage(pageUrl, `fetch(${JSON.stringify(at('/dnr-headers'))}).then(async (r) => ({ body: await r.text(), resp: r.headers.get('x-dnr-resp') }), (e) => ({ error: e.message }))`)
  console.log('dnr', JSON.stringify(r1), JSON.stringify(headers))
  check('1 rules are in place', () => {
    assert.deepEqual(rules.enabled, ['static_rules'])
    assert.deepEqual(rules.dynamic, [11])
    assert.deepEqual([...rules.session].sort((a, b) => a - b), [12, 13, 14, 15, 16, 17])
  })
  check('1 a static ruleset block rule blocks a page request', () => assert.match(r1.static, /^blocked/))
  check('1 a dynamic block rule blocks a page request', () => assert.match(r1.dynamic, /^blocked/))
  check('1 a session block rule blocks a page request', () => assert.match(r1.session, /^blocked/))
  check('1 a redirect rule redirects', () => assert.equal(r1.redirect, 'redirected'))
  check('1 a modifyHeaders rule sets a request header and a response header', () => {
    assert.equal(headers.body, 'x-dnr-req=on')
    assert.equal(headers.resp, 'on')
  })
  check('1 a request no rule matches goes through', () => assert.equal(r1.plain, 'reached'))

  // ----- 2 webRequest events
  await fetched('/observed')
  await sleep(300)
  const seen = await req('seen')
  const obs = seen.filter((e) => e.url === at('/observed'))
  console.log('observed', JSON.stringify(obs))
  check('2 webRequest.onBeforeRequest / onBeforeSendHeaders / onHeadersReceived see a page request', () => {
    assert.deepEqual(listening, { beforeRequest: true, beforeSendHeaders: true, headersReceived: true, blocking: true })
    for (const ev of ['beforeRequest', 'beforeSendHeaders', 'headersReceived']) assert.ok(obs.some((e) => e.event === ev), ev + ' saw nothing: ' + JSON.stringify(obs))
    const b = obs.find((e) => e.event === 'beforeRequest')
    assert.equal(b.type, 'xmlhttprequest')
    assert.equal(b.tabId, tabWc, 'tabId is the tab')
    assert.equal(b.initiator, `http://127.0.0.1:${port}`)
    assert.equal(obs.find((e) => e.event === 'headersReceived').statusCode, 200)
  })
  check('2 the page\'s own navigation is seen as main_frame', () => assert.ok(seen.some((e) => e.event === 'beforeRequest' && e.url === pageUrl && e.type === 'main_frame' && e.tabId === tabWc), 'no main_frame event'))

  // ----- 3 blocking webRequest in Manifest V3
  const wr = await fetched('/wr-block')
  check('3 a Manifest V3 blocking listener is refused as in Chrome (only install policy grants it)', () => assert.equal(wr, 'reached'))

  // ----- 4 swyr's blocker and headers
  const ad = await fetched('/swyr-ad-banner.js')
  s = await t.waitFor((st) => (st.adblockStats?.perTab?.[item] ?? 0) >= 1, 'the blocker counted', 5000).catch(() => t.state())
  check('4 swyr\'s ad blocker still blocks a listed request and counts it for the tab', () => {
    assert.match(ad, /^blocked/)
    assert.ok((s.adblockStats?.perTab?.[item] ?? 0) >= 1, JSON.stringify(s.adblockStats))
  })
  check('4 swyr\'s client hint headers still name Google Chrome', () => assert.match(got.get('/observed')?.hint ?? '', /"Google Chrome";v="\d+"/, JSON.stringify(got.get('/observed'))))
  await t.dispatch('settings.set', { adblockAllow: ['127.0.0.1'] })
  const allowed = await fetched('/swyr-ad-banner.js?allowed')
  await t.dispatch('settings.set', { adblockAllow: [] })
  check('4 the blocker\'s allow list lets a site through', () => assert.equal(allowed, 'reached'))
  const cspItem = await t.dispatch('tab.new', { url: at('/swyr-csp-page') })
  await waitPage(at('/swyr-csp-page'), 'document.readyState === "complete"')
  const cspTitle = await inPage(at('/swyr-csp-page'), 'document.title')
  await t.dispatch('tab.close', { id: cspItem })
  check('4 the blocker\'s $csp rules still reach the page', () => assert.equal(cspTitle, 'csp', 'the inline script ran'))
  const PROBE = `(() => { const d = (id) => getComputedStyle(document.getElementById(id)).display; return { frameRule: d('frameRuleHere'), topRule: d('topRuleHere') } })()`
  let cos = null
  for (let i = 0; i < 40; i++) {
    cos = await t.app
      .evaluate(
        async ({ webContents }, [u, p, code]) => {
          const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)
          const frame = wc?.mainFrame.framesInSubtree.find((f) => f.url.startsWith(`http://localhost:${p}/frame`))
          if (!frame) return null
          return { top: await wc.executeJavaScript(code, true), frame: await frame.executeJavaScript(code, true) }
        },
        [pageUrl, port, PROBE]
      )
      .catch(() => null)
    if (cos && cos.top.topRule === 'none' && cos.frame.frameRule === 'none') break
    await sleep(250)
  }
  console.log('cosmetic', JSON.stringify(cos))
  check('4 the blocker\'s hiding rules apply in the page and inside a frame, each for its own site', () => {
    assert.ok(cos, 'page and frame found')
    assert.equal(cos.top.topRule, 'none', "the top page's own hiding rule")
    assert.equal(cos.top.frameRule, 'block', "the frame's rule does not leak into the page")
    assert.equal(cos.frame.frameRule, 'none', "the frame's own hiding rule applies inside the frame")
    assert.equal(cos.frame.topRule, 'block', "the page's rule does not apply inside the frame")
  })

  // ----- 5 Chrome's limits
  const lim = await fetched('/limited-block')
  // positive control: the same extension's listener and rule act on localhost, which it has access to. These requests
  // come after the 127.0.0.1 ones, so once they are seen an earlier event would be in the list too
  const granted = `http://localhost:${port}`
  const ctlItem = await t.dispatch('tab.new', { url: `${granted}/limited-control` })
  await waitPage(`${granted}/limited-control`, 'document.readyState === "complete"')
  const ctlFetch = (p) => inPage(`${granted}/limited-control`, `fetch(${JSON.stringify(granted + p)}).then((r) => r.text(), (e) => 'blocked: ' + e.message)`)
  const ctlBlocked = await ctlFetch('/limited-block')
  const ctlPlain = await ctlFetch('/limited-seen')
  let limSeen = await limited('seen')
  for (let i = 0; i < 50 && !limSeen.some((e) => e.url === `${granted}/limited-seen`); i++) {
    await sleep(100)
    limSeen = await limited('seen')
  }
  await t.dispatch('tab.close', { id: ctlItem })
  check('5 control: that extension sees and blocks requests of a host it has access to', () => {
    assert.equal(ctlPlain, 'reached')
    assert.ok(limSeen.some((e) => e.url === `${granted}/limited-seen`), 'its listener saw nothing: ' + JSON.stringify(limSeen))
    assert.match(ctlBlocked, /^blocked/)
  })
  check('5 an extension without access to the page\'s host neither blocks nor sees its requests', () => {
    assert.deepEqual(limRules, [21])
    assert.equal(lim, 'reached')
    assert.deepEqual(limSeen.filter((e) => e.url.includes(`127.0.0.1:${port}`)), [])
  })
  const fromExt = await limited('fetch', { url: at('/session-block?from=ext') })
  const fromMain = await t.app.evaluate(async ({ session }, [part, u]) => (await session.fromPartition(part).fetch(u)).text(), [partition, at('/session-block?from=main')])
  await sleep(300)
  const seen5 = await req('seen')
  check('5 another extension\'s own request is not blocked or seen by the rules of this one', () => {
    assert.equal(fromExt, 'reached')
    assert.ok(!seen5.some((e) => e.url.includes('from=ext')), 'seen')
  })
  check('5 swyr\'s own main-process requests (update and store checks) are not blocked or seen', () => {
    assert.equal(fromMain, 'reached')
    assert.ok(!seen5.some((e) => e.url.includes('from=main')), 'seen')
  })
  const fileXhr = await fetched('/dnr-file')
  const fileNav = await landing(at('/dnr-file'))
  const swyrXhr = await fetched('/dnr-swyr')
  const swyrNav = await landing(at('/dnr-swyr'))
  console.log('redirects', JSON.stringify({ fileXhr: fileXhr.slice(0, 80), fileNav, swyrXhr: swyrXhr.slice(0, 80), swyrNav }))
  check('5 a redirect rule to a local file never loads it', () => {
    assert.doesNotMatch(fileXhr, /localhost/)
    assert.doesNotMatch(fileNav.url, /^file:/)
    assert.doesNotMatch(fileNav.text, /localhost/)
  })
  check('5 a redirect rule to a swyr page never loads it', () => {
    assert.doesNotMatch(swyrXhr, /swyr/i)
    assert.doesNotMatch(swyrNav.url, /^swyr:/)
  })
  const settingsItem = await t.dispatch('tab.new', { url: 'swyr://settings' })
  await sleep(1500)
  const settingsUrl = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://settings'))?.getURL() ?? '')
  const seenSwyr = (await req('seen')).filter((e) => /^swyr:/.test(e.url) || /^swyr:/.test(e.initiator) || /^swyr:/.test(e.documentUrl))
  await t.dispatch('tab.close', { id: settingsItem })
  console.log('swyr page', settingsUrl, JSON.stringify(seenSwyr))
  check('5 swyr:// pages are never blocked or seen, whatever a rule matches', () => {
    assert.match(settingsUrl, /^swyr:\/\/settings\/?$/)
    assert.deepEqual(seenSwyr, [])
  })
  s = await t.state()
  check('5 swyr\'s built-in request extension is never listed or saved', () => {
    assert.ok(!(s.extensions ?? []).some((e) => /swyr requests/.test(e.name)), JSON.stringify((s.extensions ?? []).map((e) => e.name)))
    const names = (s.extensions ?? []).map((e) => e.name)
    assert.ok(names.includes('swyr request rules test'), JSON.stringify(names))
    assert.equal((s.settings.extensions ?? []).length, 2, JSON.stringify(s.settings.extensions))
  })

  if (failures.length) {
    console.log('\nFAILED CHECKS (' + failures.length + ')')
    for (const f of failures) console.log(' - ' + f)
    process.exitCode = 1
  } else console.log('EXT REQUESTS E2E OK')
} finally {
  await t.app
    .evaluate(() => {
      globalThis.__reqDriver?.destroy()
      globalThis.__limDriver?.destroy()
    })
    .catch(() => undefined)
  await t.close()
  server.close()
  fs.rmSync(filters, { force: true })
  fs.rmdirSync(listDir)
}
