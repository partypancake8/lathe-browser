// Extension APIs a compatibility run of popular store extensions found missing or answered "not implemented", headless,
// with three local fixture extensions (tests/fixtures/ext-api-gaps: mv3 with fontSettings, privacy, an action, an
// omnibox keyword and commands; mv2, an event page with a browser action; bare, with no permissions at all):
//   G1  tabs.move: one tab and several, index -1 for the end, a pinned tab keeps its section, tabs.onMoved fires, and a
//       move into a private window or another profile's window is refused as for an id that names no window
//   G2  tabs.detectLanguage from the document's lang, then its content-language, else "und"
//   G3  tabs.highlight activates the (first) tab, returns the window and fires tabs.onHighlighted
//   G4  action.setIcon and browserAction.setIcon with imageData (one ImageData or a dictionary of sizes), global and per
//       tab, and absurd sizes refused
//   G5  extension.isAllowedFileSchemeAccess and isAllowedIncognitoAccess answer the truth, without "not implemented"
//   G6  browserAction and action enable / disable, per tab and global: the toolbar button shows it and clicks are
//       ignored; action.isEnabled agrees
//   G7  action.onUserSettingsChanged exists, and action.getUserSettings says the button is on the toolbar
//   G8  extension.getBackgroundPage and runtime.getBackgroundPage: the event page's window, null for a service worker
//   G9  commands.getAll with _execute_action, _execute_browser_action, a command with no key and one with platform keys
//   G10 chrome.omnibox for an extension with a keyword: the four input events and setDefaultSuggestion
//   G11 privacy.services.alternateErrorPagesEnabled and privacy.websites adMeasurementEnabled, fledgeEnabled and
//       topicsEnabled: off and not controllable, set refused
//   G12 fontSettings.getFontList, only with the "fontSettings" permission
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext-api-gaps-e2e', 6)
// every tab this test opens stays loaded
process.env.SWYR_WARM_TABS = '12'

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

const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  const head = (h) => res.writeHead(200, { 'content-type': 'text/html', ...h })
  if (p === '/fr') {
    head()
    return res.end('<!doctype html><html lang="fr-CA"><title>fr</title>Bonjour</html>')
  }
  if (p === '/meta') {
    head()
    return res.end('<!doctype html><html><head><meta http-equiv="content-language" content="de"><title>meta</title></head>Hallo</html>')
  }
  if (p === '/embed') {
    head()
    const id = new URL(req.url, 'http://x').searchParams.get('id')
    return res.end(`<!doctype html><html><title>embed</title><iframe src="chrome-extension://${id}/driver.html"></iframe></html>`)
  }
  head()
  res.end(`<!doctype html><html><title>page ${p}</title>page ${p}</html>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

const t = await launch()
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const run = (driver, step, args) =>
  t.app.evaluate(
    (_e, [d, n, a]) => globalThis[d].webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step: n, args: a })})`, true),
    [driver, step, args ?? {}]
  )
/** a step run in the driver page itself (an extension page) */
const inPage = (driver, step, args) =>
  t.app.evaluate((_e, [d, n, a]) => globalThis[d].webContents.executeJavaScript(`Promise.resolve(__gapsSteps[${JSON.stringify(n)}](${JSON.stringify(a)}))`, true), [driver, step, args ?? {}])
const tabIdOf = (prefix) =>
  t.app.evaluate(({ webContents }, u) => {
    const all = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    return all.length ? all[all.length - 1].id : -1
  }, prefix)
const inTab = (tabId, js) => t.app.evaluate(({ webContents }, [i, j]) => webContents.fromId(i)?.executeJavaScript(j, true), [tabId, js])
async function openTab(url) {
  const itemId = await t.dispatch('tab.new', { url })
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const id = await tabIdOf(url)
    if (id >= 0 && (await inTab(id, 'document.readyState').catch(() => '')) === 'complete') return { itemId, tabId: id }
    await sleep(200)
  }
  throw new Error('tab did not load: ' + url)
}
const ok = (r, what) => {
  assert.ok(r && typeof r === 'object' && 'ok' in r, `${what}: ${JSON.stringify(r)}`)
  return r.ok
}
const err = (r, what) => {
  assert.ok(r && typeof r === 'object' && typeof r.err === 'string' && !('ok' in r), `${what} should be refused: ${JSON.stringify(r)}`)
  return r.err
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  const s0 = await t.state()
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const winId = s0.windows[0].id

  const exts = {}
  const load = async (key, dir, driver) => {
    const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-api-gaps', dir) })
    assert.match(ext?.id ?? '', /^[a-p]{32}$/, `${dir} loaded: ${JSON.stringify(ext)}`)
    exts[key] = ext
    await t.app.evaluate(
      async ({ session, BrowserWindow }, [part, id, g]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(part), sandbox: true, contextIsolation: true } })
        globalThis[g + 'Console'] = []
        w.webContents.on('console-message', (e) => globalThis[g + 'Console'].push(String(e.message)))
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis[g] = w
      },
      [partition, ext.id, driver]
    )
    const t0 = Date.now()
    while ((await run(driver, 'hello').catch(() => false)) !== true) {
      if (Date.now() - t0 > 15000) throw new Error(`${dir} background did not answer`)
      await sleep(250)
    }
    return ext
  }
  await load('mv3', 'mv3', '__gapsMv3')
  await load('mv2', 'mv2', '__gapsMv2')
  await load('bare', 'bare', '__gapsBare')
  const mv3 = (s, a) => run('__gapsMv3', s, a)
  const mv2 = (s, a) => run('__gapsMv2', s, a)
  const bare = (s, a) => run('__gapsBare', s, a)
  const call = (who, p, ...args) => who('call', { path: p, args })
  const consoleOf = (driver) => t.app.evaluate((_e, g) => globalThis[g + 'Console'], driver)
  const extState = async (id) => (await t.state()).extensions.find((e) => e.id === id)

  // ----- tabs used by G1 to G3
  const a = await openTab(at('/a'))
  const b = await openTab(at('/b'))
  const c = await openTab(at('/c'))
  const d = await openTab(at('/d'))
  const tabOf = async (tabId) => ok(await call(mv3, 'tabs.get', tabId), `tabs.get ${tabId}`)
  const indexOf = async (tabId) => (await tabOf(tabId)).index

  // ----- G1 tabs.move
  console.log('--- G1 tabs.move')
  await mv3('clear')
  const beforeA = await indexOf(a.tabId)
  const moveEnd = await call(mv3, 'tabs.move', a.tabId, { index: -1 })
  const afterA = await indexOf(a.tabId)
  const lastIndex = Math.max(...(await Promise.all([a, b, c, d].map((x) => indexOf(x.tabId)))))
  await sleep(300)
  const movedSeen = (await mv3('seen')).moved
  const moveMany = await call(bare, 'tabs.move', [c.tabId, d.tabId], { index: 1, windowId: winId })
  const cIndex = await indexOf(c.tabId)
  const dIndex = await indexOf(d.tabId)
  console.log('move', JSON.stringify({ beforeA, moveEnd, afterA, lastIndex, movedSeen, moveMany, cIndex, dIndex }))
  await check('G1 tabs.move one tab to the end (-1), without the "tabs" permission', () => {
    const tab = ok(moveEnd, 'tabs.move')
    assert.equal(tab?.id, a.tabId, JSON.stringify(tab))
    assert.equal(afterA, lastIndex, `index ${afterA}, last ${lastIndex}`)
    assert.equal(tab.index, afterA)
  })
  await check('G1 tabs.onMoved fires with fromIndex and toIndex', () => {
    const m = movedSeen.find((x) => x.tabId === a.tabId)
    assert.ok(m, JSON.stringify(movedSeen))
    assert.equal(m.info.fromIndex, beforeA)
    assert.equal(m.info.toIndex, afterA)
    assert.equal(m.info.windowId, winId)
  })
  await check('G1 tabs.move several tabs: they land in order at the index and come back as an array', () => {
    const list = ok(moveMany, 'tabs.move array')
    assert.ok(Array.isArray(list) && list.length === 2, JSON.stringify(list))
    assert.deepEqual(list.map((x) => x.id), [c.tabId, d.tabId])
    assert.equal(cIndex, 1)
    assert.equal(dIndex, 2)
  })
  // a pinned tab stays pinned however far it is asked to move
  const pin = await openTab(at('/pinned'))
  await t.dispatch('tab.pin', { itemId: pin.itemId })
  await sleep(300)
  const pinBefore = await tabOf(pin.tabId)
  const pinMove = await call(mv3, 'tabs.move', pin.tabId, { index: -1 })
  const pinAfter = await tabOf(pin.tabId)
  const unpinnedFirst = Math.min(...(await Promise.all([a, b, c, d].map((x) => indexOf(x.tabId)))))
  const pinnedItem = (await t.state()).items.find((i) => i.id === pin.itemId)
  console.log('pinned move', JSON.stringify({ pinBefore: pinBefore.index, pinMove, pinAfter: pinAfter.index, unpinnedFirst, section: pinnedItem?.section }))
  await check('G1 a pinned tab keeps its section (moved to the end of the pinned tabs)', () => {
    ok(pinMove, 'tabs.move pinned')
    assert.equal(pinnedItem?.section, 'pinned')
    assert.equal(pinAfter.pinned, true)
    assert.ok(pinAfter.index < unpinnedFirst, `pinned at ${pinAfter.index}, first unpinned ${unpinnedFirst}`)
  })
  // another profile's window, a private window, a tab that does not exist
  const otherProfile = await t.dispatch('profile.new', { name: 'Other' })
  const otherWin = await t.dispatch('window.new', {})
  await t.app.evaluate((_e, [w, p]) => globalThis.__swyr.dispatchIn(w, 'profile.switch', { id: p }), [otherWin, otherProfile])
  const privWin = await t.dispatch('window.newIncognito', {})
  await sleep(500)
  const toOther = await call(mv3, 'tabs.move', b.tabId, { index: 0, windowId: otherWin })
  const toPrivate = await call(mv3, 'tabs.move', b.tabId, { index: 0, windowId: privWin })
  const noTab = await call(mv3, 'tabs.move', 987654, { index: 0 })
  console.log('refused moves', JSON.stringify({ otherWin, privWin, toOther, toPrivate, noTab }))
  await check('G1 a move into another profile window is refused', () => assert.match(err(toOther, 'other profile'), new RegExp(`^No window with id: ${otherWin}\\.$`)))
  await check('G1 a move into a private window is refused', () => assert.match(err(toPrivate, 'private window'), new RegExp(`^No window with id: ${privWin}\\.$`)))
  await check('G1 a tab that does not exist', () => assert.match(err(noTab, 'no tab'), /No tab with id: 987654/))
  for (const w of [otherWin, privWin]) await t.app.evaluate((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close', {}), w).catch(() => undefined)
  await sleep(500)

  // ----- G2 tabs.detectLanguage
  console.log('--- G2 tabs.detectLanguage')
  const fr = await openTab(at('/fr'))
  const meta = await openTab(at('/meta'))
  const plain = await openTab(at('/plain'))
  const langs = {
    fr: await call(mv3, 'tabs.detectLanguage', fr.tabId),
    meta: await call(mv3, 'tabs.detectLanguage', meta.tabId),
    plain: await call(bare, 'tabs.detectLanguage', plain.tabId),
    current: await call(mv3, 'tabs.detectLanguage'),
    cb: await mv3('callback', { path: 'tabs.detectLanguage', args: [fr.tabId] })
  }
  console.log('languages', JSON.stringify(langs))
  await check('G2 the lang attribute', () => assert.equal(ok(langs.fr, 'fr'), 'fr-CA'))
  await check('G2 the content-language meta when there is no lang attribute', () => assert.equal(ok(langs.meta, 'meta'), 'de'))
  await check('G2 nothing declared: "und"', () => assert.equal(ok(langs.plain, 'plain'), 'und'))
  await check('G2 no tab id means the active tab; the callback form works', () => {
    assert.equal(ok(langs.current, 'current'), 'und')
    assert.equal(langs.cb.cb, 'fr-CA', JSON.stringify(langs.cb))
  })

  // ----- G3 tabs.highlight
  console.log('--- G3 tabs.highlight')
  await mv3('clear')
  const bIndex = await indexOf(b.tabId)
  const hl1 = await call(mv3, 'tabs.highlight', { tabs: bIndex })
  const activeAfter1 = (await tabOf(b.tabId)).active
  const aIndex = await indexOf(a.tabId)
  const cIndex2 = await indexOf(c.tabId)
  const hl2 = await call(bare, 'tabs.highlight', { windowId: winId, tabs: [cIndex2, aIndex] })
  const activeAfter2 = (await tabOf(c.tabId)).active
  const hlBad = await call(mv3, 'tabs.highlight', { tabs: 9999 })
  await sleep(300)
  const hlSeen = (await mv3('seen')).highlighted
  console.log('highlight', JSON.stringify({ bIndex, hl1, activeAfter1, hl2, activeAfter2, hlBad, hlSeen }))
  await check('G3 highlight one tab: it becomes active and the window comes back', () => {
    assert.equal(ok(hl1, 'highlight one')?.id, winId)
    assert.equal(activeAfter1, true)
  })
  await check('G3 highlight several tabs: the first one becomes active', () => {
    assert.equal(ok(hl2, 'highlight several')?.id, winId)
    assert.equal(activeAfter2, true)
  })
  await check('G3 tabs.onHighlighted fires', () => assert.ok(hlSeen.some((h) => h.windowId === winId && Array.isArray(h.tabIds) && h.tabIds.includes(b.tabId)), JSON.stringify(hlSeen)))
  await check('G3 an index with no tab is refused', () => assert.match(err(hlBad, 'bad index'), /No tab at index/))

  // ----- G4 setIcon with imageData
  console.log('--- G4 setIcon imageData')
  const iconBefore = (await extState(exts.mv3.id))?.iconDataUrl ?? null
  const one = await mv3('setIconData', { ns: 'action', size: 16 })
  const iconGlobal = (await extState(exts.mv3.id))?.iconDataUrl ?? null
  const dict = await mv3('setIconData', { ns: 'action', sizes: [16, 32], tabId: b.tabId, rgba: [0, 0, 255, 255] })
  const tabIcon = (await t.state()).windows[0].tabs[b.itemId]?.extensionActions?.[exts.mv3.id]?.iconDataUrl ?? null
  const huge = await mv3('setIconData', { ns: 'action', size: 2048 })
  const forged = await mv3('setIconForged', { ns: 'action' })
  const mv2Icon = await inPage('__gapsMv2', 'setIconData', { ns: 'browserAction', size: 32, rgba: [0, 255, 0, 255] })
  const mv2IconState = (await extState(exts.mv2.id))?.iconDataUrl ?? null
  const iconLog = (x) => (typeof x === 'string' ? x.slice(0, 40) + '...' : x)
  console.log('setIcon', JSON.stringify({ iconBefore: iconLog(iconBefore), one, iconGlobal: iconLog(iconGlobal), dict, tabIcon: iconLog(tabIcon), huge, forged, mv2Icon, mv2IconState: iconLog(mv2IconState) }))
  await check('G4 action.setIcon with one ImageData (global): the toolbar button shows it', () => {
    ok(one, 'setIcon one')
    assert.match(iconGlobal ?? '', /^data:image\/png;base64,/)
    assert.notEqual(iconGlobal, iconBefore)
  })
  await check('G4 action.setIcon with a dictionary of sizes for one tab', () => {
    ok(dict, 'setIcon dictionary')
    assert.match(tabIcon ?? '', /^data:image\/png;base64,/)
    assert.notEqual(tabIcon, iconGlobal)
  })
  await check('G4 absurd sizes are refused', () => {
    err(huge, 'a 2048 px icon')
    err(forged, 'a forged ImageData')
  })
  await check('G4 browserAction.setIcon with imageData (event page)', () => {
    ok(mv2Icon, 'browserAction.setIcon')
    assert.match(mv2IconState ?? '', /^data:image\/png;base64,/)
  })

  // ----- G5 extension.isAllowed*
  console.log('--- G5 extension.isAllowed*')
  const g5 = {
    file: await inPage('__gapsMv3', 'call', { path: 'extension.isAllowedFileSchemeAccess' }),
    fileCb: await inPage('__gapsMv3', 'callback', { path: 'extension.isAllowedFileSchemeAccess' }),
    incognito: await inPage('__gapsMv3', 'call', { path: 'extension.isAllowedIncognitoAccess' }),
    incognitoCb: await inPage('__gapsMv3', 'callback', { path: 'extension.isAllowedIncognitoAccess' })
  }
  await sleep(200)
  const stubWarnings = (await consoleOf('__gapsMv3')).filter((m) => /not yet implemented/i.test(m))
  console.log('isAllowed', JSON.stringify({ g5, stubWarnings }))
  await check('G5 isAllowedFileSchemeAccess: an unpacked extension has file access in swyr', () => {
    assert.equal(ok(g5.file, 'file access'), true)
    assert.equal(g5.fileCb.cb, true, JSON.stringify(g5.fileCb))
  })
  await check('G5 isAllowedIncognitoAccess: extensions never run in private windows', () => {
    assert.equal(ok(g5.incognito, 'incognito access'), false)
    assert.equal(g5.incognitoCb.cb, false, JSON.stringify(g5.incognitoCb))
  })
  await check('G5 neither answer is a "not implemented" stub', () => assert.deepEqual(stubWarnings.filter((m) => /isAllowed/.test(m)), []))

  // ----- G6 enable / disable
  console.log('--- G6 enable / disable')
  await t.dispatch('tab.activate', { id: b.itemId })
  await sleep(300)
  const clicks = () => t.app.evaluate((_e, g) => globalThis[g].webContents.executeJavaScript('window.__gapsClicks || 0', true), '__gapsMv2')
  await t.app.evaluate((_e, g) => globalThis[g].webContents.executeJavaScript('window.__gapsClicks = 0; chrome.browserAction.onClicked.addListener(() => { window.__gapsClicks++ }); true', true), '__gapsMv2')
  const mv2Disable = await inPage('__gapsMv2', 'call', { path: 'browserAction.disable' })
  const mv2Shown = (await extState(exts.mv2.id))?.actionDisabled
  const clickWhileOff = await t.dispatch('extensions.openPopup', { id: exts.mv2.id })
  await sleep(400)
  const clicksOff = await clicks()
  const mv2EnableTab = await inPage('__gapsMv2', 'call', { path: 'browserAction.enable', args: [b.tabId] })
  const tabOn = (await t.state()).windows[0].tabs[b.itemId]?.extensionActions?.[exts.mv2.id]?.enabled
  const clickTabOn = await t.dispatch('extensions.openPopup', { id: exts.mv2.id })
  await sleep(400)
  const clicksOn = await clicks()
  await inPage('__gapsMv2', 'call', { path: 'browserAction.enable' })
  const mv3DisableTab = await call(mv3, 'action.disable', b.tabId)
  const mv3IsTab = await call(mv3, 'action.isEnabled', b.tabId)
  const mv3IsOther = await call(mv3, 'action.isEnabled', a.tabId)
  const mv3IsGlobal = await call(mv3, 'action.isEnabled')
  const mv3TabShown = (await t.state()).windows[0].tabs[b.itemId]?.extensionActions?.[exts.mv3.id]?.enabled
  const mv3Click = await t.dispatch('extensions.openPopup', { id: exts.mv3.id })
  await call(mv3, 'action.enable', b.tabId)
  const mv3IsTabAgain = await call(mv3, 'action.isEnabled', b.tabId)
  const g6Warnings = (await consoleOf('__gapsMv2')).filter((m) => /not yet implemented/i.test(m))
  console.log('enable/disable', JSON.stringify({ mv2Disable, mv2Shown, clickWhileOff, clicksOff, mv2EnableTab, tabOn, clickTabOn, clicksOn, mv3DisableTab, mv3IsTab, mv3IsOther, mv3IsGlobal, mv3TabShown, mv3Click, mv3IsTabAgain, g6Warnings }))
  await check('G6 browserAction.disable (global): the button shows disabled and a click does nothing', () => {
    ok(mv2Disable, 'disable')
    assert.equal(mv2Shown, true)
    assert.equal(clickWhileOff, false)
    assert.equal(clicksOff, 0)
    assert.deepEqual(g6Warnings, [])
  })
  await check('G6 browserAction.enable for one tab overrides the global state there', () => {
    ok(mv2EnableTab, 'enable tab')
    assert.equal(tabOn, true)
    assert.equal(clickTabOn, true)
    assert.equal(clicksOn, 1)
  })
  await check('G6 action.disable for one tab; action.isEnabled agrees', () => {
    ok(mv3DisableTab, 'action.disable')
    assert.equal(ok(mv3IsTab, 'isEnabled tab'), false)
    assert.equal(ok(mv3IsOther, 'isEnabled other tab'), true)
    assert.equal(ok(mv3IsGlobal, 'isEnabled global'), true)
    assert.equal(mv3TabShown, false)
    assert.equal(mv3Click, false)
    assert.equal(ok(mv3IsTabAgain, 'isEnabled after enable'), true)
  })

  // ----- G7 action user settings
  console.log('--- G7 action user settings')
  const g7 = { event: await mv3('event', { path: 'action.onUserSettingsChanged' }), settings: await call(mv3, 'action.getUserSettings') }
  console.log('user settings', JSON.stringify(g7))
  await check('G7 action.onUserSettingsChanged has addListener, hasListener and removeListener', () => assert.deepEqual(g7.event, { has: true, after: false }))
  await check('G7 action.getUserSettings: the button is on the toolbar', () => assert.deepEqual(ok(g7.settings, 'getUserSettings'), { isOnToolbar: true }))

  // ----- G8 getBackgroundPage
  console.log('--- G8 getBackgroundPage')
  const g8 = {
    mv2: await inPage('__gapsMv2', 'background'),
    mv3: await inPage('__gapsMv3', 'background'),
    worker: await call(mv3, 'extension.getBackgroundPage'),
    workerRuntime: await mv3('callback', { path: 'runtime.getBackgroundPage' })
  }
  console.log('background page', JSON.stringify(g8))
  await check('G8 an event page: extension.getBackgroundPage and runtime.getBackgroundPage give its window', () => {
    const r = ok(g8.mv2, 'mv2')
    const want = { href: `chrome-extension://${exts.mv2.id}/bg.html`, marker: `background-${exts.mv2.id}` }
    assert.equal(r.type, 'function')
    assert.deepEqual(r.direct, want)
    assert.deepEqual(r.viaCb, want)
    assert.deepEqual(r.viaPromise, want)
  })
  await check('G8 a service worker extension: extension.getBackgroundPage is there and gives null', () => {
    const r = ok(g8.mv3, 'mv3')
    assert.equal(r.type, 'function')
    assert.equal(r.direct, null)
  })
  // the worker has no runtime.getBackgroundPage (as in Chrome, where it is for pages only); recorded
  await check('G8 the service worker itself: extension.getBackgroundPage gives null', () => assert.equal(ok(g8.worker, 'worker'), null))
  await check('G8 a service worker extension: runtime.getBackgroundPage reports no background page, as Chrome documents', () => {
    const r = ok(g8.mv3, 'mv3')
    assert.deepEqual(r.viaCb, { error: 'You do not have a background page.' })
    assert.deepEqual(r.viaPromise, { error: 'You do not have a background page.' })
  })

  // ----- G9 commands.getAll
  console.log('--- G9 commands.getAll')
  // the extension's own page in a frame of a web page (an in-page wallet panel, say)
  const embed = await openTab(at(`/embed?id=${exts.mv3.id}`))
  await sleep(500)
  const inFrame = (js) =>
    t.app.evaluate(({ webContents }, [i, j]) => {
      const f = webContents.fromId(i)?.mainFrame.framesInSubtree.find((x) => x.url.startsWith('chrome-extension://'))
      return f ? f.executeJavaScript(j, true) : { err: 'no extension frame' }
    }, [embed.tabId, js])
  const g9 = {
    mv3: await call(mv3, 'commands.getAll'),
    mv3Page: await inPage('__gapsMv3', 'call', { path: 'commands.getAll' }),
    mv3Frame: await inFrame(`__gapsSteps.call({ path: 'commands.getAll' })`),
    frameApis: await inFrame('Object.keys(chrome).sort()'),
    mv2: await call(mv2, 'commands.getAll')
  }
  console.log('commands', JSON.stringify(g9))
  await check('G9 every declared command comes back with name, description and shortcut', () => {
    const list = ok(g9.mv3, 'mv3 getAll')
    const by = Object.fromEntries(list.map((c) => [c.name, c]))
    assert.deepEqual(Object.keys(by).sort(), ['_execute_action', 'no-key', 'platform-keys'])
    for (const c of list) for (const k of ['name', 'description', 'shortcut']) assert.equal(typeof c[k], 'string', `${c.name}.${k}`)
    assert.equal(by['no-key'].shortcut, '')
    assert.equal(by['no-key'].description, 'A command with no key')
    assert.equal(by['platform-keys'].shortcut, '⌃⇧9', 'the mac key wins over default')
    assert.equal(by._execute_action.shortcut, '⇧⌘8')
    assert.deepEqual(ok(g9.mv3Page, 'from a page'), list)
  })
  // recorded, not checked: an extension page framed in a web page gets only the engine's own chrome.* (the API
  // preloads run in top-level documents), so it has no chrome.commands at all
  console.log('G9 (recorded) commands.getAll from the extension page framed in a web page:', JSON.stringify(g9.mv3Frame))
  await check('G9 _execute_browser_action (Manifest V2)', () => {
    const list = ok(g9.mv2, 'mv2 getAll')
    assert.deepEqual(list.map((c) => c.name), ['_execute_browser_action'])
    assert.equal(list[0].shortcut, '⇧⌘7')
  })

  // ----- G10 omnibox
  console.log('--- G10 omnibox')
  const g10 = {
    type: await mv3('type', { path: 'omnibox' }),
    events: Object.fromEntries(await Promise.all(['onInputStarted', 'onInputChanged', 'onInputEntered', 'onInputCancelled'].map(async (n) => [n, await mv3('event', { path: `omnibox.${n}` })]))),
    suggestion: await call(mv3, 'omnibox.setDefaultSuggestion', { description: 'Search the gaps' }),
    badSuggestion: await call(mv3, 'omnibox.setDefaultSuggestion', {}),
    bare: await bare('type', { path: 'omnibox' })
  }
  console.log('omnibox', JSON.stringify(g10))
  await check('G10 an extension with an omnibox keyword gets chrome.omnibox with its four input events', () => {
    assert.equal(g10.type, 'object')
    for (const [n, r] of Object.entries(g10.events)) assert.deepEqual(r, { has: true, after: false }, n)
  })
  await check('G10 setDefaultSuggestion takes a description and refuses none', () => {
    ok(g10.suggestion, 'setDefaultSuggestion')
    err(g10.badSuggestion, 'no description')
  })
  await check('G10 an extension without a keyword has no chrome.omnibox', () => assert.equal(g10.bare, 'undefined'))

  // ----- G11 privacy
  console.log('--- G11 privacy')
  const names = ['services.alternateErrorPagesEnabled', 'websites.adMeasurementEnabled', 'websites.fledgeEnabled', 'websites.topicsEnabled']
  const g11 = {}
  for (const n of names) {
    g11[n] = {
      get: await call(mv3, `privacy.${n}.get`, {}),
      getCb: await mv3('callback', { path: `privacy.${n}.get`, args: [{}] }),
      set: await call(mv3, `privacy.${n}.set`, { value: true }),
      clear: await call(mv3, `privacy.${n}.clear`, {}),
      onChange: await mv3('event', { path: `privacy.${n}.onChange` })
    }
  }
  g11.bare = await bare('keys', { path: 'privacy' })
  console.log('privacy', JSON.stringify(g11))
  for (const n of names) {
    await check(`G11 privacy.${n}: off and not controllable, set refused`, () => {
      const want = { value: false, levelOfControl: 'not_controllable' }
      assert.deepEqual(ok(g11[n].get, 'get'), want)
      assert.deepEqual(g11[n].getCb.cb, want, JSON.stringify(g11[n].getCb))
      err(g11[n].set, 'set')
      err(g11[n].clear, 'clear')
      assert.deepEqual(g11[n].onChange, { has: true, after: false })
    })
  }
  await check('G11 without the "privacy" permission chrome.privacy holds no settings', () => assert.ok(g11.bare === null || (Array.isArray(g11.bare) && g11.bare.length === 0), JSON.stringify(g11.bare)))

  // ----- G12 fontSettings
  console.log('--- G12 fontSettings')
  const g12 = { list: await call(mv3, 'fontSettings.getFontList'), cb: await mv3('callback', { path: 'fontSettings.getFontList' }), bare: await bare('type', { path: 'fontSettings' }) }
  console.log('fonts', JSON.stringify({ list: g12.list.ok ? g12.list.ok.slice(0, 5) : g12.list, count: g12.list.ok?.length, cb: Array.isArray(g12.cb.cb) ? g12.cb.cb.length : g12.cb, bare: g12.bare }))
  await check('G12 fontSettings.getFontList gives fonts as { fontId, displayName }', () => {
    const list = ok(g12.list, 'getFontList')
    assert.ok(Array.isArray(list) && list.length > 0, JSON.stringify(list))
    for (const f of list) assert.ok(typeof f.fontId === 'string' && f.fontId && typeof f.displayName === 'string' && f.displayName, JSON.stringify(f))
    assert.deepEqual(g12.cb.cb, list)
  })
  await check('G12 without the "fontSettings" permission there is no chrome.fontSettings', () => assert.equal(g12.bare, 'undefined'))
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('ext-api-gaps-e2e: all passed')
