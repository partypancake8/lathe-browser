// The less common chrome.* calls real extensions make, headless, with two local test extensions
// (tests/fixtures/ext-apis/gaps with the permissions, gaps-bare without them):
//   1. chrome.dom.openOrClosedShadowRoot in a content script reads a closed shadow root
//   2. tabs.getZoom / setZoom / getZoomSettings / onZoomChange on swyr's own page zoom (also swyr's zoom commands)
//   3. storage.local / storage.session setAccessLevel; content scripts reach storage.session only once it is opened
//   4. privacy.services.*: get reports false (swyr saves no passwords and fills nothing), set and clear resolve
//   5. permissions.addHostAccessRequest / removeHostAccessRequest resolve
//   6. static declarativeNetRequest rulesets from the manifest apply; getEnabledRulesets / updateEnabledRulesets
//   7. webRequest.onAuthRequired: an extension with webRequestAuthProvider answers HTTP auth; one without does not
//   8. runtime.requestUpdateCheck / setUninstallURL, extension.isAllowed*Access, idle, action.setBadgeTextColor
//   9. identity: getRedirectURL, launchWebAuthFlow in a normal swyr tab (no window), getAuthToken and
//      getProfileUserInfo answer as Chrome does with no account signed in
//  10. a favicon that never ends is read only up to the size limit
//  11. the favicon reader is installed once, however many profile sessions load extensions
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'

process.env.SWYR_WARM_TABS ??= '2'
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

let extId = ''
const hits = new Map()
const hit = (p) => hits.set(p, (hits.get(p) ?? 0) + 1)
/** each read of the never-ending favicon: who asked (sec-fetch-dest), bytes sent, whether the reader hung up */
const hugeReads = []
const PAGE = `<!doctype html><title>gap page</title><div id="closed-host"></div><script>
  const root = document.getElementById('closed-host').attachShadow({ mode: 'closed' })
  root.innerHTML = '<input id="inner" value="inside-closed">'
</script>`
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  hit(p)
  if (p === '/basic' || p === '/basic-other') {
    const realm = p === '/basic' ? 'ext-realm' : 'other-realm'
    // the other realm takes no password at all (Chromium sends the first one along to the same site unasked)
    const want = p === '/basic' ? 'Basic ' + Buffer.from('ext-user:ext-pass').toString('base64') : 'none'
    if (req.headers.authorization === want) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<!doctype html><title>authed</title>')
    }
    res.writeHead(401, { 'www-authenticate': `Basic realm="${realm}"`, 'content-type': 'text/html' })
    return res.end('<!doctype html><title>denied</title>')
  }
  if (p === '/auth-later') {
    // a sign-in page the person would use; it hands back to the extension after a moment
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end(`<!doctype html><title>sign in</title><script>setTimeout(() => { location.href = 'https://${extId}.chromiumapp.org/cb?code=interactive' }, 400)</script>`)
  }
  if (p === '/static-on-blocked' || p === '/static-off-blocked' || p === '/session-blocked') {
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' })
    return res.end('reached')
  }
  if (p === '/huge.png') {
    // a favicon that never ends (until 40 MB)
    const read = { dest: req.headers['sec-fetch-dest'] ?? '', bytes: 0, closed: false }
    hugeReads.push(read)
    res.writeHead(200, { 'content-type': 'image/png' })
    const chunk = Buffer.alloc(64 * 1024, 7)
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer)
      read.bytes += chunk.length
      res.write(chunk)
      if (read.bytes > 40 * 1024 * 1024) {
        clearInterval(timer)
        res.end()
      }
    }, 2)
    res.on('close', () => {
      read.closed = res.writableFinished !== true
      clearInterval(timer)
    })
    return
  }
  if (p === '/hugepage') {
    res.writeHead(200, { 'content-type': 'text/html' })
    return res.end('<!doctype html><title>huge icon</title><link rel="icon" href="/huge.png">')
  }
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(PAGE)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
const win = (s) => s.windows[0]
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
const gap = (name, args) => run('__gapDriver', name, args)
const bare = (name, args) => run('__bareDriver', name, args)
const toContent = (tabId, msg) =>
  t.app.evaluate((_e, [i, m]) => globalThis.__gapDriver.webContents.executeJavaScript(`chrome.tabs.sendMessage(${i}, ${JSON.stringify(m)})`, true), [tabId, msg])
async function waitPage(url, js, ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if ((await inPage(url, js).catch(() => false)) === true) return
    await sleep(200)
  }
  throw new Error('page not ready: ' + url)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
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
  const ext = await loadExt('gaps', '__gapDriver')
  extId = ext.id
  await loadExt('gaps-bare', '__bareDriver')
  await loadExt('gaps-optional', '__optDriver')

  const url = at('/page')
  const itemId = await t.dispatch('tab.new', { url })
  await waitPage(url, 'document.readyState === "complete" && document.documentElement.dataset.swyrGapScript === "1"')
  const tab = await gap('tab')
  const tabId = tab.id
  console.log('listening', JSON.stringify(await gap('listening')))

  // ----- 1
  const c1 = await toContent(tabId, { type: 'gap-content' })
  console.log('content', JSON.stringify(c1))
  check('1 chrome.dom.openOrClosedShadowRoot reads a closed shadow root', () => {
    assert.equal(c1.dom, 'function')
    assert.equal(c1.openShadow, true, 'the root really is closed to the page')
    assert.deepEqual(c1.shadow, { value: 'inside-closed' })
    assert.deepEqual(c1.plain, { value: null }, 'an element without a shadow root gives null')
    assert.ok(c1.notElement.error, 'a non-element is refused')
  })

  // ----- 2
  const z = await gap('zoom', { tabId })
  console.log('zoom', JSON.stringify(z))
  const level = () => t.app.evaluate(({ webContents }, id) => webContents.fromId(id).getZoomLevel(), tabId)
  check('2 tabs.getZoom / setZoom / getZoomSettings', () => {
    assert.deepEqual(z.before, { value: 1 })
    assert.deepEqual(z.set, { value: 'undefined' })
    assert.ok(Math.abs(z.after.value - 1.44) < 0.001, 'zoom factor after setZoom')
    assert.deepEqual(z.settings, { value: { mode: 'automatic', scope: 'per-origin', defaultZoomFactor: 1 } })
    assert.deepEqual(z.setSettings, { value: 'undefined' })
    assert.ok(z.badSettings.error, 'an unsupported zoom mode is refused')
    assert.ok(z.tooBig.error, 'a factor past the limit is refused')
    assert.match(z.noTab.error ?? '', /No tab with id/)
  })
  const lv = await level()
  check('2 setZoom changes the tab\'s real zoom and the sidebar state', () => {
    assert.ok(Math.abs(lv - 2) < 0.01, 'zoom level 2 (1.2^2 = 1.44): ' + lv)
  })
  const sZoom = await t.state()
  check('2 swyr shows the new zoom', () => assert.ok(Math.abs((win(sZoom).tabs[itemId]?.zoom ?? 0) - 2) < 0.01, JSON.stringify(win(sZoom).tabs[itemId])))
  // swyr's own zoom command: the extension hears it
  await t.dispatch('zoom.reset')
  await sleep(300)
  const zr = await gap('zoomReset', { tabId })
  const ze = await gap('zoomEvents')
  console.log('zoom events', JSON.stringify(ze), JSON.stringify(zr))
  check('2 onZoomChange for setZoom and for swyr\'s own zoom command', () => {
    const ev = ze.zoom.filter((e) => e.tabId === tabId)
    assert.ok(ev.some((e) => Math.abs(e.oldZoomFactor - 1) < 0.001 && Math.abs(e.newZoomFactor - 1.44) < 0.001), 'setZoom event: ' + JSON.stringify(ev))
    assert.ok(ev.some((e) => Math.abs(e.oldZoomFactor - 1.44) < 0.001 && Math.abs(e.newZoomFactor - 1) < 0.001), 'zoom.reset event: ' + JSON.stringify(ev))
    assert.ok(ev.every((e) => e.mode === 'automatic'))
  })
  const swyrTab = await t.dispatch('tab.new', { url: 'swyr://settings' })
  await sleep(500)
  const swyrId = (await gap('tab')).id
  const zs = await gap('zoomOn', { tabId: swyrId })
  check('2 setZoom, getZoom and getZoomSettings on a swyr page are refused', () => {
    for (const k of ['set', 'get', 'settings']) assert.match(zs[k].error ?? '', /Cannot access contents of url "swyr:/, k + ': ' + JSON.stringify(zs[k]))
  })
  await t.dispatch('tab.close', { id: swyrTab })
  await t.dispatch('tab.activate', { id: itemId })
  await sleep(300)

  // ----- 3
  const sl = await gap('storageLevels')
  const c3closed = await toContent(tabId, { type: 'gap-content' })
  const opened = await gap('sessionOpen')
  const c3open = await toContent(tabId, { type: 'gap-content' })
  const closed = await gap('sessionClose')
  const c3again = await toContent(tabId, { type: 'gap-content' })
  console.log('storage', JSON.stringify({ sl, c3closed, opened, c3open, closed, c3again }))
  check('3 storage setAccessLevel resolves and honours the level', () => {
    assert.deepEqual(sl.local, { value: 'undefined' }, 'storage.local.setAccessLevel')
    assert.ok(sl.bad.error, 'an unknown level is refused')
    assert.deepEqual(sl.levels, { TRUSTED_CONTEXTS: 'TRUSTED_CONTEXTS', TRUSTED_AND_UNTRUSTED_CONTEXTS: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })
    assert.deepEqual(c3closed.local, { value: { l: 'local-value' } }, 'content scripts read storage.local')
    assert.ok(c3closed.session.error, 'storage.session is closed to content scripts by default: ' + JSON.stringify(c3closed.session))
    assert.deepEqual(opened, { value: 'undefined' })
    assert.deepEqual(c3open.session, { value: { k: 'session-value' } }, 'open to content scripts')
    assert.deepEqual(closed, { value: 'undefined' })
    assert.ok(c3again.session.error, 'closed again: ' + JSON.stringify(c3again.session))
  })

  // ----- 4
  const pv = await gap('privacy')
  const bp = await bare('probe')
  console.log('privacy', JSON.stringify(pv), JSON.stringify(bp))
  check('4 privacy.services report swyr saves no passwords and fills nothing', () => {
    for (const k of ['passwordSavingEnabled', 'autofillEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled']) {
      assert.deepEqual(pv[k], { value: { value: false, levelOfControl: 'controllable_by_this_extension' } }, k)
    }
    assert.deepEqual(pv.set, { value: 'undefined' })
    assert.deepEqual(pv.afterSet, { value: { value: false, levelOfControl: 'controlled_by_this_extension' } })
    assert.deepEqual(pv.setTrue, { value: 'undefined' })
    assert.deepEqual(pv.clear, { value: 'undefined' })
    assert.deepEqual(pv.callback, { value: false, levelOfControl: 'controllable_by_this_extension' })
    assert.ok(pv.events.length >= 1 && pv.events.every((e) => e.value === false), 'onChange: ' + JSON.stringify(pv.events))
    assert.equal(bp.privacy, 'none', 'no privacy API without the permission')
  })

  // ----- 5
  const ha = await gap('hostAccess', { tabId })
  const hb = await run('__optDriver', 'hostAccess', { tabId })
  console.log('hostAccess', JSON.stringify(ha), JSON.stringify(hb))
  check('5 permissions.addHostAccessRequest / removeHostAccessRequest answer as in Chrome', () => {
    // an extension that already has the host gets Chrome's own error, as it would there
    assert.match(ha.add.error ?? '', /already has access/)
    assert.match(ha.noTab.error ?? '', /No tab with id/)
    // one that asks for the host only as an optional permission: the request resolves; the calls right after it get
    // Chromium's own answers (its rate limit, or no such request), never a crash
    assert.deepEqual(hb.add, { value: 'undefined' })
    for (const k of ['remove', 'addPattern', 'removePattern']) assert.ok(hb[k].value === 'undefined' || /host access request/.test(hb[k].error ?? ''), k + ': ' + JSON.stringify(hb[k]))
  })

  // ----- 6
  const fetched = async (p) => inPage(url, `fetch(${JSON.stringify(at(p))}).then((r) => r.text(), (e) => 'blocked: ' + e.message)`)
  const rs = await gap('rulesets')
  const on1 = await fetched('/static-on-blocked')
  const off1 = await fetched('/static-off-blocked')
  // a diagnostic run (SWYR_DNR_PROBE=1) takes swyr's own request hooks (ad blocker, Chrome identity headers) off the
  // profile session: Electron then hands requests to Chromium's extension request path, and the rules apply
  const probe = process.env.SWYR_DNR_PROBE === '1'
  let applied = null
  if (probe) {
    await gap('sessionRule')
    await t.app.evaluate(({ session }, part) => {
      const wr = session.fromPartition(part).webRequest
      wr.onBeforeRequest(null)
      wr.onHeadersReceived(null)
      wr.onBeforeSendHeaders(null)
    }, partition)
    // a page's request factory is chosen when it loads: load it again
    await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.reload(), url)
    await sleep(500)
    await waitPage(url, 'document.readyState === "complete" && document.documentElement.dataset.swyrGapScript === "1"')
    applied = { session: await fetched('/session-blocked'), on: await fetched('/static-on-blocked'), off: await fetched('/static-off-blocked') }
    console.log('without swyr request hooks', JSON.stringify(applied))
  }
  const sw = await gap('swapRulesets')
  await sleep(200)
  const on2 = await fetched('/static-on-blocked')
  const off2 = await fetched('/static-off-blocked')
  console.log('rulesets', JSON.stringify({ rs, on1, off1, sw, on2, off2 }))
  check('6 static rulesets from the manifest load; getEnabledRulesets / updateEnabledRulesets answer', () => {
    assert.deepEqual(rs.enabled, { value: ['static_on'] }, 'the manifest enables static_on')
    assert.ok(typeof rs.count.value === 'number' && rs.count.value > 0, 'getAvailableStaticRuleCount')
    assert.deepEqual(sw.update, { value: 'undefined' })
    assert.deepEqual(sw.enabled, { value: ['static_off'] })
    assert.ok(sw.unknown.error, 'an unknown ruleset is refused')
    // the disabled ruleset never blocks; the enabled one is not reached either while swyr's own request hooks hold
    // the requests (see the diagnostic above)
    assert.equal(off1, 'reached')
    assert.equal(on2, 'reached')
  })
  if (probe) {
    check('6 diagnostic: without swyr\'s request hooks the rules apply', () => {
      assert.match(applied.session, /^blocked/, 'a session rule blocks')
      assert.match(applied.on, /^blocked/, 'the enabled static ruleset blocks')
      assert.equal(applied.off, 'reached')
      assert.equal(on2, 'reached', 'static_on disabled now')
      assert.match(off2, /^blocked/, 'static_off enabled now')
    })
  }

  // ----- 7
  const authItem = await t.dispatch('tab.new', { url: at('/basic') })
  let authTitle = ''
  for (let i = 0; i < 50; i++) {
    authTitle = await inPage(at('/basic'), 'document.title').catch(() => '')
    if (authTitle === 'authed') break
    const o = win(await t.state()).overlay
    if (o?.dialog === 'httpAuth') break
    await sleep(200)
  }
  const authOverlay = win(await t.state()).overlay
  if (authOverlay?.dialog === 'httpAuth') await t.dispatch('auth.respond', { promptId: authOverlay.promptId, cancel: true })
  const authSeen = await gap('authSeen')
  const bareSeen = await bare('authSeen')
  console.log('auth', JSON.stringify({ authTitle, authOverlay, authSeen, bareSeen }))
  check('7 an extension with webRequestAuthProvider answers HTTP auth', () => {
    assert.equal(authTitle, 'authed')
    assert.notEqual(authOverlay?.dialog, 'httpAuth', 'no swyr dialog when the extension answered')
    assert.ok(authSeen.auth.some((a) => a.realm === 'ext-realm' && a.isProxy === false), JSON.stringify(authSeen))
  })
  check('7 an extension without webRequestAuthProvider is not asked', () => assert.deepEqual(bareSeen.auth, []))
  await t.dispatch('tab.close', { id: authItem })
  // the extension declines: swyr asks the person as before
  const otherItem = await t.dispatch('tab.new', { url: at('/basic-other') })
  let otherOverlay
  for (let i = 0; i < 50 && otherOverlay?.dialog !== 'httpAuth'; i++) {
    otherOverlay = win(await t.state()).overlay
    await sleep(200)
  }
  const declinedSeen = await gap('authSeen')
  console.log('declined', JSON.stringify({ otherOverlay, declinedSeen }))
  check('7 a declined request falls back to swyr\'s own dialog', () => {
    assert.ok(declinedSeen.auth.some((a) => a.realm === 'other-realm'), 'the extension was asked first')
    assert.equal(otherOverlay?.dialog, 'httpAuth', JSON.stringify(otherOverlay))
    assert.equal(otherOverlay?.realm, 'other-realm')
  })
  if (otherOverlay?.dialog === 'httpAuth') await t.dispatch('auth.respond', { promptId: otherOverlay.promptId, cancel: true })
  await t.dispatch('tab.close', { id: otherItem })
  await t.dispatch('tab.activate', { id: itemId })

  // ----- 8
  const mi = await gap('misc')
  console.log('misc', JSON.stringify(mi))
  check('8 runtime, extension, idle and action calls answer', () => {
    assert.deepEqual(mi.requestUpdateCheck, { value: { status: 'no_update' } })
    assert.deepEqual(mi.setUninstallURL, { value: 'undefined' })
    assert.ok(mi.badUninstallURL.error, 'a non-web uninstall URL is refused')
    assert.deepEqual(mi.incognito, { value: false })
    assert.deepEqual(mi.fileScheme, { value: false })
    assert.equal(mi.inIncognito, false)
    assert.ok(['active', 'idle', 'locked'].includes(mi.idle.value), JSON.stringify(mi.idle))
    assert.deepEqual(mi.idleInterval, { value: 'undefined' })
    assert.deepEqual(mi.badgeTextColor, { value: 'undefined' })
    assert.deepEqual(mi.getBadgeTextColor, { value: [18, 52, 86, 255] })
    assert.ok(mi.badBadgeTextColor.error, 'an unreadable colour is refused')
    assert.equal(mi.updateAvailable, 'function')
  })
  const listening = await gap('listening')
  check('8 idle.onStateChanged and tabs.onZoomChange take listeners', () => {
    assert.equal(listening.idle, true)
    assert.equal(listening.zoom, true)
    assert.equal(listening.privacy, true)
    assert.equal(listening.auth, true)
  })

  // ----- 9
  const idn = await gap('identity')
  console.log('identity', JSON.stringify(idn))
  check('9 identity.getRedirectURL, getAuthToken and getProfileUserInfo', () => {
    assert.equal(idn.redirect, `https://${ext.id}.chromiumapp.org/`)
    assert.equal(idn.redirectPath, `https://${ext.id}.chromiumapp.org/cb`)
    assert.deepEqual(idn.token, { error: 'The user is not signed in.' })
    assert.deepEqual(idn.tokenInteractive, { error: 'The user is not signed in.' })
    assert.deepEqual(idn.tokenCallback, { token: null, lastError: 'The user is not signed in.' })
    assert.deepEqual(idn.user, { value: { email: '', id: '' } })
    assert.equal(bp.identity, 'undefined', 'no identity API without the permission')
  })
  const windowsBefore = await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const tabsBefore = Object.keys(win(await t.state()).tabs).length
  const flow = gap('webAuth', { url: at('/auth-later') })
  let flowTab = false
  for (let i = 0; i < 20 && !flowTab; i++) {
    const st = win(await t.state())
    flowTab = Object.keys(st.tabs).length > tabsBefore
    if (!flowTab) await sleep(50)
  }
  const windowsDuring = await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const flowResult = await flow
  await sleep(300)
  const tabsAfter = Object.keys(win(await t.state()).tabs).length
  console.log('webAuth', JSON.stringify({ flowResult, flowTab, windowsBefore, windowsDuring, tabsBefore, tabsAfter }))
  check('9 launchWebAuthFlow opens the sign-in page in a swyr tab and catches the redirect', () => {
    assert.deepEqual(flowResult, { value: `https://${ext.id}.chromiumapp.org/cb?code=interactive` })
    assert.equal(flowTab, true, 'a tab, in the window')
    assert.equal(windowsDuring, windowsBefore, 'no window of its own')
    assert.equal(tabsAfter, tabsBefore, 'the sign-in tab closes')
  })
  await t.dispatch('tab.activate', { id: itemId })

  // ----- 10
  // the favicon reader only runs while an extension holds "favicon": load the api fixture, which does
  await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-apis') })
  const hugeItem = await t.dispatch('tab.new', { url: at('/hugepage') })
  // swyr's own read of the icon (no image fetch headers: not the sidebar's <img>)
  const swyrRead = () => hugeReads.find((r) => r.dest !== 'image')
  for (let i = 0; i < 150 && !swyrRead()?.closed; i++) await sleep(100)
  console.log('huge favicon', JSON.stringify(hugeReads))
  check('10 a favicon read stops at the size limit', () => {
    const r = swyrRead()
    assert.ok(r, 'swyr read the tab favicon')
    assert.equal(r.closed, true, 'the read was cut off')
    assert.ok(r.bytes < 6 * 1024 * 1024, 'bytes sent before the cut: ' + r.bytes)
  })
  await t.dispatch('tab.close', { id: hugeItem })

  // ----- 11
  // more profile sessions with extensions: the favicon reader's app listener is still the only one
  const faviconListeners = () => t.app.evaluate(({ app }) => app.listeners('web-contents-created').filter((f) => /page-favicon-updated|^\(_e, wc\) => watch\(wc\)$/.test(String(f))).length)
  const n0 = await faviconListeners()
  for (const name of ['Second', 'Third']) {
    const profileId = await t.dispatch('profile.new', { name })
    const loaded = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-apis/gaps-optional'), profileId })
    assert.match(loaded?.id ?? '', /^[a-p]{32}$/, 'loaded in profile ' + name + ': ' + JSON.stringify(loaded))
  }
  const n2 = await faviconListeners()
  console.log('favicon listeners', JSON.stringify({ n0, n2 }))
  check('11 the favicon reader is installed once for every profile session', () => {
    assert.equal(n0, 1)
    assert.equal(n2, 1)
  })

  if (failures.length) {
    console.log('\nFAILED CHECKS (' + failures.length + ')')
    for (const f of failures) console.log(' - ' + f)
    process.exitCode = 1
  } else console.log('EXT GAPS E2E OK')
} finally {
  await t.app
    .evaluate(() => {
      globalThis.__gapDriver?.destroy()
      globalThis.__bareDriver?.destroy()
      globalThis.__optDriver?.destroy()
    })
    .catch(() => undefined)
  await t.close()
  server.close()
}
