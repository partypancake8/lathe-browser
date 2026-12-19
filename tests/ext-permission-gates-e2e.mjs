// The permission gates of the extension API layer, headless, with four local test extensions (tests/fixtures/ext-gates:
// bare with no permissions, full with cookies, webNavigation, debugger and a host permission for 127.0.0.1, active with
// activeTab only, internal with a host permission naming swyr's own scheme) and tests/fixtures/ext-other, whose
// web-accessible page a web page embeds:
//   A1 chrome.cookies needs the "cookies" permission and a host permission for the cookie's URL: get, getAll, set,
//      remove and onChanged (per extension, per cookie)
//   A2 chrome.webNavigation needs the "webNavigation" permission; no extension hears navigations of swyr's own pages
//      or another extension's pages, and getFrame / getAllFrames leave those frames out
//   A3 tabs.insertCSS needs a host permission for the tab's page or a live activeTab grant, never on swyr's pages
//   A4 the debugger's child sessions: a frame or worker the extension may not debug (another extension's page) is
//      detached at once and never handed over, and commands for a session swyr did not hand over are refused
//   A5 debugger Network events and results carry no Cookie, Set-Cookie or Authorization values
//   A6 activeTab is never granted on swyr's own pages, and grants are bound to scheme and host for every scheme
//   A7 a host permission naming swyr's scheme grants nothing; host patterns with internationalised names match
//   A8 debugger.getTargets lists only pages the extension may debug
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import * as P from '../src/main/extensions/api/patterns.ts'

watchdog('ext-permission-gates-e2e', 6)
// every tab this test opens stays loaded
process.env.SWYR_WARM_TABS = '8'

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

// ----- the pure parts
check('A7 a host pattern with an internationalised name matches the punycode host', () => {
  assert.ok(P.matchesPattern('*://*.bücher.de/*', 'https://www.xn--bcher-kva.de/x'), 'wildcard subdomain')
  assert.ok(P.matchesPattern('https://bücher.de/*', 'https://xn--bcher-kva.de/x'), 'exact host')
  assert.ok(!P.matchesPattern('https://bücher.de/*', 'https://xn--bcher-kvb.de/x'), 'another host')
})
check('A6 activeTab origins keep the host for every scheme', () => {
  const o = P.activeTabOrigin ?? (() => null)
  assert.notEqual(o('swyr://a/x'), o('swyr://b/x'), 'two hosts of one non-web scheme')
  assert.equal(o('chrome-extension://abc/x.html'), o('chrome-extension://abc/y.html'), 'two pages of one extension')
  assert.equal(o('https://a.example/x'), 'https://a.example')
})

// ----- the app
let otherId = ''
const SECRET_COOKIE = 'secretvalue123'
const SECRET_COOKIE_2 = 'secretvalue789'
const SECRET_TOKEN = 'tokenvalue456'
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  const port = server.address().port
  if (p === '/embed') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(
      `<!doctype html><title>embed</title><iframe src="chrome-extension://${otherId}/war.html"></iframe><iframe src="http://localhost:${port}/child"></iframe>`
    )
  }
  if (p === '/child') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>child</title>child frame')
  }
  if (p === '/a5') {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `gatecred=${SECRET_COOKIE}; Path=/` })
    return res.end(
      `<!doctype html><title>a5</title><script>fetch('/a5-sub', { credentials: 'include', headers: { Authorization: 'Bearer ' + ['token', 'value456'].join('') } })</script>`
    )
  }
  if (p === '/a5-sub') {
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': `gatecred2=${SECRET_COOKIE_2}; Path=/` })
    return res.end('sub')
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>gate ${p}</title>gate page`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`
const OTHER_URL = 'https://other.example/'

const t = await launch()
const win = (s) => s.windows[0]
const run = (driver, step, args) =>
  t.app.evaluate(
    (_e, [d, n, a]) => globalThis[d].webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true),
    [driver, step, args ?? {}]
  )
/** the id the extension APIs give the newest tab whose page starts with `prefix` (its webContents id) */
const tabIdOf = (prefix) =>
  t.app.evaluate(({ webContents }, u) => {
    const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    return all.length ? all[all.length - 1].id : -1
  }, prefix)
const inTab = (tabId, js) => t.app.evaluate(({ webContents }, [i, j]) => webContents.fromId(i)?.executeJavaScript(j, true), [tabId, js])
const mark = (tabId, name) => inTab(tabId, `getComputedStyle(document.documentElement).getPropertyValue(${JSON.stringify(name)}).trim()`)
const loadIn = (tabId, url) => t.app.evaluate(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u).then(() => true, (e) => String(e)), [tabId, url])
const cookieNames = (part) =>
  t.app.evaluate(async ({ session }, p) => (await session.fromPartition(p).cookies.get({})).map((c) => `${c.name}@${c.domain}`), part)
async function openTab(url, ready = (u) => u.startsWith(url)) {
  const itemId = await t.dispatch('tab.new', { url })
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const id = await tabIdOf(url)
    if (id >= 0) {
      const done = await inTab(id, 'document.readyState').catch(() => '')
      const u = await t.app.evaluate(({ webContents }, i) => webContents.fromId(i)?.getURL() ?? '', id)
      if (done === 'complete' && ready(u)) return { itemId, tabId: id }
    }
    await sleep(200)
  }
  throw new Error('tab did not load: ' + url)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const setCookie = (url, name, extra = {}) =>
    t.app.evaluate(({ session }, [p, u, n, x]) => session.fromPartition(p).cookies.set({ url: u, name: n, value: 'v', ...x }).then(() => true), [partition, url, name, extra])

  const exts = {}
  const load = async (key, dir, driver) => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures', dir) })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${dir} loaded: ${JSON.stringify(ext)}`)
    exts[key] = ext
    if (!driver) return ext
    await t.app.evaluate(
      async ({ session, BrowserWindow }, [part, id, g]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis[g] = w
      },
      [partition, ext.id, driver]
    )
    const t0 = Date.now()
    while ((await run(driver, 'hello').catch(() => false)) !== true) {
      if (Date.now() - t0 > 15000) throw new Error(`${dir} worker did not answer`)
      await sleep(250)
    }
    return ext
  }
  await load('bare', 'ext-gates/bare', '__gateBare')
  await load('full', 'ext-gates/full', '__gateFull')
  await load('active', 'ext-gates/active', '__gateActive')
  await load('internal', 'ext-gates/internal', '__gateInternal')
  otherId = (await load('other', 'ext-other')).id
  const bare = (s, a) => run('__gateBare', s, a)
  const full = (s, a) => run('__gateFull', s, a)
  const active = (s, a) => run('__gateActive', s, a)
  const internal = (s, a) => run('__gateInternal', s, a)

  // ----- A1 cookies
  console.log('--- A1 cookies')
  await setCookie(at('/'), 'gatecookie')
  await setCookie(OTHER_URL, 'othercookie', { secure: true })
  const cookieArgs = (setName) => ({ url: at('/'), otherUrl: OTHER_URL, name: 'gatecookie', otherName: 'othercookie', setName })
  const bareC = await bare('cookies', cookieArgs('bareset'))
  console.log('bare cookies', JSON.stringify(bareC))
  const afterBare = await cookieNames(partition)
  await setCookie(OTHER_URL, 'othercookie', { secure: true })
  const fullC = await full('cookies', cookieArgs('fullset'))
  console.log('full cookies', JSON.stringify(fullC))
  const afterFull = await cookieNames(partition)
  await setCookie(OTHER_URL, 'othercookie', { secure: true })
  await bare('clear')
  await full('clear')
  await setCookie(at('/'), 'changedhere')
  await setCookie(OTHER_URL, 'changedthere', { secure: true })
  await sleep(800)
  const bareSeen = await bare('seen')
  const fullSeen = await full('seen')
  console.log('cookie events', JSON.stringify({ bare: bareSeen.cookies, full: fullSeen.cookies }))
  check('A1 without the cookies permission every cookies read is refused', () => {
    for (const k of ['getAll', 'get', 'getOther', 'getAllOther', 'stores']) assert.ok(bareC[k]?.err && !('ok' in bareC[k]), `${k}: ${JSON.stringify(bareC[k])}`)
  })
  check('A1 without the cookies permission cookies cannot be written or removed', () => {
    for (const k of ['set', 'setOther', 'remove', 'removeOther']) assert.ok(bareC[k]?.err && !('ok' in bareC[k]), `${k}: ${JSON.stringify(bareC[k])}`)
    assert.ok(afterBare.includes('othercookie@other.example'), 'the other site cookie is still there: ' + afterBare)
    assert.ok(!afterBare.some((c) => c.startsWith('bareset@')), 'no cookie written: ' + afterBare)
  })
  check('A1 without the cookies permission no cookies.onChanged arrives', () => assert.deepEqual(bareSeen.cookies, []))
  check('A1 with cookies and a host permission: reads only the cookies of its hosts', () => {
    assert.ok(Array.isArray(fullC.getAll.ok), JSON.stringify(fullC.getAll))
    assert.ok(fullC.getAll.ok.includes('gatecookie@127.0.0.1'), 'its own host: ' + fullC.getAll.ok)
    assert.ok(!fullC.getAll.ok.some((c) => c.endsWith('@other.example')), 'another host: ' + fullC.getAll.ok)
    assert.equal(fullC.get.ok, 'gatecookie')
    assert.match(fullC.getOther.err ?? '', /host permission/i, JSON.stringify(fullC.getOther))
    assert.deepEqual(fullC.getAllOther.ok, [], JSON.stringify(fullC.getAllOther))
    assert.equal(fullC.stores.ok, 1)
  })
  check('A1 with cookies and a host permission: writes and removes only on its hosts', () => {
    assert.equal(fullC.set.ok, 'fullset', JSON.stringify(fullC.set))
    assert.equal(fullC.remove.ok, 'fullset', JSON.stringify(fullC.remove))
    assert.match(fullC.setOther.err ?? '', /host permission/i, JSON.stringify(fullC.setOther))
    assert.match(fullC.removeOther.err ?? '', /host permission/i, JSON.stringify(fullC.removeOther))
    assert.ok(afterFull.includes('othercookie@other.example'), 'the other site cookie is still there: ' + afterFull)
    assert.ok(!afterFull.some((c) => c.startsWith('fullset@other')), 'nothing written on the other site: ' + afterFull)
  })
  check('A1 cookies.onChanged reaches only extensions with a host permission for the cookie', () => {
    const names = fullSeen.cookies.map((c) => c.name)
    assert.ok(names.includes('changedhere'), 'its own host: ' + names)
    assert.ok(!names.includes('changedthere'), 'another host: ' + names)
  })

  // ----- A2 webNavigation
  console.log('--- A2 webNavigation')
  await bare('clear')
  await full('clear')
  const navA = await openTab(at('/nav-a'))
  const settings = await openTab('swyr://settings')
  const embed = await openTab(at('/embed'))
  await sleep(1500)
  const bareNav = (await bare('seen')).nav
  const fullNav = (await full('seen')).nav
  console.log('nav events', JSON.stringify({ bare: bareNav.length, full: fullNav.map((n) => `${n.event} ${n.url}`) }))
  const bareFrames = await bare('frames', { tabId: embed.tabId })
  const fullFrames = await full('frames', { tabId: embed.tabId })
  const fullSettingsFrames = await full('frames', { tabId: settings.tabId })
  console.log('frames', JSON.stringify({ bareFrames, fullFrames, fullSettingsFrames }))
  check('A2 without the webNavigation permission no navigation event arrives', () => assert.deepEqual(bareNav, []))
  check('A2 without the webNavigation permission getFrame and getAllFrames are refused', () => {
    assert.ok(bareFrames.all.err && !('ok' in bareFrames.all), JSON.stringify(bareFrames.all))
    assert.ok(bareFrames.top.err && !('ok' in bareFrames.top), JSON.stringify(bareFrames.top))
  })
  check('A2 with webNavigation: web navigations arrive', () => {
    assert.ok(fullNav.some((n) => n.event === 'onCommitted' && n.url === at('/nav-a')), 'onCommitted for the page')
    assert.ok(fullNav.some((n) => n.event === 'onCompleted' && n.url?.startsWith(at('/embed'))), 'onCompleted for the embedding page')
  })
  check('A2 with webNavigation: nothing about swyr pages or another extension pages', () => {
    const bad = fullNav.filter((n) => /^(swyr|chrome|devtools):/.test(n.url ?? '') || (n.url ?? '').startsWith('chrome-extension://'))
    assert.deepEqual(bad, [])
  })
  check('A2 with webNavigation: frame lists leave out another extension frames and swyr pages', () => {
    assert.ok(Array.isArray(fullFrames.all.ok), JSON.stringify(fullFrames.all))
    assert.ok(fullFrames.all.ok.includes(at('/embed')), 'the embedding page: ' + fullFrames.all.ok)
    assert.ok(!fullFrames.all.ok.some((u) => u.startsWith('chrome-extension://')), 'another extension frame: ' + fullFrames.all.ok)
    assert.equal(fullFrames.top.ok, at('/embed'))
    assert.ok(!(fullSettingsFrames.all.ok ?? []).length, 'swyr page frames: ' + JSON.stringify(fullSettingsFrames.all))
    assert.ok(!fullSettingsFrames.top.ok, 'swyr page top frame: ' + JSON.stringify(fullSettingsFrames.top))
  })

  // ----- A3 insertCSS
  console.log('--- A3 insertCSS')
  const css = (name) => `:root { ${name}: on !important; }`
  const bareCss = await bare('css', { tabId: navA.tabId, code: css('--gate-bare') })
  const fullCss = await full('css', { tabId: navA.tabId, code: css('--gate-full') })
  const fullSwyrCss = await full('css', { tabId: settings.tabId, code: css('--gate-full-swyr') })
  await t.dispatch('tab.activate', { id: navA.itemId })
  await sleep(300)
  const activeBefore = await active('css', { tabId: navA.tabId, code: css('--gate-active-before') })
  assert.equal(await t.dispatch('extensions.openPopup', { id: exts.active.id }), true, 'the toolbar button of the activeTab extension')
  await sleep(300)
  const activeAfter = await active('css', { tabId: navA.tabId, code: css('--gate-active-after') })
  await sleep(500)
  const marks = {
    bare: await mark(navA.tabId, '--gate-bare'),
    full: await mark(navA.tabId, '--gate-full'),
    fullSwyr: await mark(settings.tabId, '--gate-full-swyr'),
    activeBefore: await mark(navA.tabId, '--gate-active-before'),
    activeAfter: await mark(navA.tabId, '--gate-active-after')
  }
  console.log('insertCSS', JSON.stringify({ bareCss, fullCss, fullSwyrCss, activeBefore, activeAfter, marks }))
  check('A3 without a host permission or activeTab, insertCSS is refused and nothing is applied', () => {
    assert.match(bareCss.err ?? '', /Cannot access/, JSON.stringify(bareCss))
    assert.equal(marks.bare, '')
  })
  check('A3 activeTab: insertCSS waits for a gesture, then works on that tab', () => {
    assert.match(activeBefore.err ?? '', /Cannot access/, JSON.stringify(activeBefore))
    assert.equal(marks.activeBefore, '')
    assert.ok('ok' in activeAfter, JSON.stringify(activeAfter))
    assert.equal(marks.activeAfter, 'on')
  })
  check('A3 a host permission: insertCSS works on its pages and never on swyr pages', () => {
    assert.ok('ok' in fullCss, JSON.stringify(fullCss))
    assert.equal(marks.full, 'on')
    assert.match(fullSwyrCss.err ?? '', /Cannot access/, JSON.stringify(fullSwyrCss))
    assert.equal(marks.fullSwyr, '')
  })

  // ----- A6 and A7: swyr pages
  console.log('--- A6 A7 swyr pages')
  await t.dispatch('tab.activate', { id: settings.itemId })
  await sleep(300)
  assert.equal(await t.dispatch('extensions.openPopup', { id: exts.active.id }), true, 'the toolbar button on a swyr page')
  await sleep(300)
  const activeSettings = await active('tab', { tabId: settings.tabId })
  const activeSettingsCss = await active('css', { tabId: settings.tabId, code: css('--gate-active-swyr') })
  await sleep(300)
  const activeSwyrMark = await mark(settings.tabId, '--gate-active-swyr')
  const internalSettings = await internal('tab', { tabId: settings.tabId })
  const fullNavA = await full('tab', { tabId: navA.tabId })
  console.log('swyr pages', JSON.stringify({ activeSettings, activeSettingsCss, activeSwyrMark, internalSettings, fullNavA }))
  check('A6 a gesture on a swyr page grants no activeTab there', () => {
    assert.equal(activeSettings.url, undefined, JSON.stringify(activeSettings))
    assert.equal(activeSettings.title, undefined, JSON.stringify(activeSettings))
    assert.ok(activeSettingsCss.err, JSON.stringify(activeSettingsCss))
    assert.equal(activeSwyrMark, '')
  })
  check('A7 a host permission for swyr:// shows nothing of swyr pages', () => {
    assert.equal(internalSettings.url, undefined, JSON.stringify(internalSettings))
    assert.equal(internalSettings.title, undefined, JSON.stringify(internalSettings))
  })
  check('A7 a web host permission still shows its pages', () => assert.equal(fullNavA.url, at('/nav-a')))

  // ----- A8, A5, A4: the debugger
  console.log('--- A8 A5 A4 debugger')
  const filePage = await openTab(pathToFileURL(path.join(repo, 'tests/fixtures/ext-apis-page.html')).href).catch((e) => ({ error: String(e) }))
  console.log('file tab', JSON.stringify(filePage))
  await t.dispatch('tab.activate', { id: navA.itemId })
  await sleep(300)
  const attachP = full('attach', { tabId: navA.tabId })
  const s1 = await t.waitFor((x) => win(x).overlay?.kind === 'permission', 'debugger prompt')
  assert.equal(win(s1).overlay.permission, 'debugger')
  assert.equal(await t.dispatch('permission.respond', { allow: true, promptId: win(s1).overlay.promptId }), true)
  const attached = await attachP
  assert.ok(attached && 'ok' in attached, 'attach: ' + JSON.stringify(attached))
  const targets = await full('targets')
  console.log('targets', JSON.stringify(targets))
  check('A8 getTargets lists only pages the extension may debug', () => {
    assert.ok(Array.isArray(targets.ok), JSON.stringify(targets))
    assert.ok(targets.ok.includes(at('/nav-a')), 'the web page: ' + targets.ok)
    const bad = targets.ok.filter((u) => /^(swyr|file|chrome|devtools):/.test(u) || u.startsWith('chrome-extension://'))
    assert.deepEqual(bad, [])
  })

  // A5: Network events while a page sets and sends cookies and an Authorization header
  await full('clear')
  const netOn = await full('send', { tabId: navA.tabId, method: 'Network.enable' })
  assert.ok('ok' in netOn, 'Network.enable: ' + JSON.stringify(netOn))
  await loadIn(navA.tabId, at('/a5'))
  await sleep(1500)
  const net = (await full('seen')).debug.filter((d) => d.method.startsWith('Network.'))
  const netText = JSON.stringify(net)
  console.log('network events', net.length, [...new Set(net.map((d) => d.method))].join(' '))
  check('A5 Network events carry no cookie or Authorization values', () => {
    for (const secret of [SECRET_COOKIE, SECRET_COOKIE_2, SECRET_TOKEN]) assert.ok(!netText.includes(secret), `${secret} in ${net.filter((d) => JSON.stringify(d).includes(secret)).map((d) => d.method)}`)
    assert.ok(!/"(associatedCookies|blockedCookies)"/.test(netText), 'cookie lists')
  })
  check('A5 Network events still arrive, with their other headers', () => {
    assert.ok(net.some((d) => d.method === 'Network.requestWillBeSent' && d.params?.request?.url === at('/a5-sub')), 'requestWillBeSent for the fetch')
    assert.ok(net.some((d) => d.method === 'Network.responseReceived' && d.params?.response?.url === at('/a5')), 'responseReceived for the page')
    assert.ok(net.some((d) => d.method === 'Network.responseReceived' && Object.keys(d.params?.response?.headers ?? {}).some((h) => h.toLowerCase() === 'content-type')), 'other headers kept')
  })
  await full('send', { tabId: navA.tabId, method: 'Network.disable' })

  // A4: auto-attach on a page that embeds another extension's page and a cross-site web frame
  await loadIn(navA.tabId, at('/embed'))
  await sleep(1000)
  await t.app.evaluate(({ webContents }, i) => {
    globalThis.__gateRawAttach = []
    webContents.fromId(i).debugger.on('message', (_e, method, params) => {
      if (method === 'Target.attachedToTarget') globalThis.__gateRawAttach.push({ sessionId: params.sessionId, url: params.targetInfo?.url })
    })
  }, navA.tabId)
  await full('clear')
  const autoAttach = await full('send', { tabId: navA.tabId, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true } })
  await sleep(1500)
  const raw = await t.app.evaluate(() => globalThis.__gateRawAttach)
  const fullDebug = (await full('seen')).debug
  const handed = fullDebug.filter((d) => d.method === 'Target.attachedToTarget').map((d) => ({ sessionId: d.params.sessionId, url: d.params.targetInfo?.url }))
  const foreign = raw.find((r) => (r.url ?? '').startsWith('chrome-extension://'))
  const webChild = raw.find((r) => (r.url ?? '').startsWith('http://localhost:'))
  const evalIn = (sessionId) => full('send', { tabId: navA.tabId, sessionId, method: 'Runtime.evaluate', params: { expression: 'location.href', returnByValue: true } })
  const foreignEval = foreign ? await evalIn(foreign.sessionId) : null
  const childEval = webChild ? await evalIn(webChild.sessionId) : null
  const madeUp = await evalIn('0123456789ABCDEF0123456789ABCDEF')
  const foreignEvents = fullDebug.filter((d) => foreign && d.sessionId === foreign.sessionId).map((d) => d.method)
  console.log('auto-attach', JSON.stringify({ autoAttach, raw, handed, foreignEval, childEval, madeUp, foreignEvents }))
  check('A4 auto-attach reaches the embedded extension page in the engine (precondition)', () => assert.ok(foreign, JSON.stringify(raw)))
  check('A4 another extension frame is never handed to the extension', () => {
    assert.deepEqual(
      handed.filter((h) => (h.url ?? '').startsWith('chrome-extension://')),
      []
    )
    assert.deepEqual(foreignEvents, [])
  })
  check('A4 commands for a session swyr did not hand over are refused', () => {
    assert.ok(foreignEval && foreignEval.err && !('ok' in foreignEval), JSON.stringify(foreignEval))
    assert.ok(madeUp.err && !('ok' in madeUp), JSON.stringify(madeUp))
  })
  check('A4 a cross-site web frame is still handed over and can be debugged', () => {
    if (!webChild) return console.log('  (no separate target for the web frame in this engine)')
    assert.ok(handed.some((h) => h.sessionId === webChild.sessionId), JSON.stringify(handed))
    assert.equal(childEval?.ok?.result?.value, webChild.url, JSON.stringify(childEval))
  })
  await full('detach', { tabId: navA.tabId })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-permission-gates-e2e: all passed')
