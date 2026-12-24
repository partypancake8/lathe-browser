// Extension API fixes (BUGS.md rows 747 to 755; row 748, the store install, is part E7 of tests/ext17-e2e.mjs).
// One hidden launch on a temporary profile; pages come from a local server on 127.0.0.1 only.
//   X2   a platform push and the extension labels read no extension file again; a changed language file, a reload with
//        a new version, and turning an extension off and on all show at once or at the next look; the login item is
//        asked for once, not on every push
//   X4   two update checks at once leave the session's loadExtension as it was
//   X5   the same extension in two profiles: notifications and badge text colours never mix
//   X6   a context menu item for "page" (the default) shows only when no link, media, selection or field is under it
//   X7   tabs.create opens in the window it names, and refuses one that is not the extension's to use
//   X8   what an extension set for one tab ends when the tab commits another page (not before, not for a hash change)
//   X9   permissions.request takes a narrower wildcard than the optional pattern, never a wider one
//   X10  typing and unbound keys never rebuild the extension key table, and a command key still runs
// EXT45_ONLY=X2,X5 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { originPatternCovered as covered } from '../src/main/extensions/api/patterns.ts'

watchdog('ext45', 10)
const only = (process.env.EXT45_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ext45: PASS', id, label)
  } catch (err) {
    console.log('ext45: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 10).join('\n   '))
    failures.push(id)
  }
}
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

// ----- X9, the rule itself
await part('X9', 'the subset rule for site patterns', () => {
  const yes = [
    ['https://*.a.test/*', ['*://*.a.test/*']],
    ['https://*.b.a.test/*', ['https://*.a.test/*']],
    ['https://*.a.test/*', ['https://*/*']],
    ['https://*/*', ['*://*/*']],
    ['*://a.test/*', ['*://*.a.test/*']],
    ['*://*.a.test/*', ['*://*/*']],
    ['*://*.a.test/*', ['<all_urls>']],
    ['https://*.a.test/x/*', ['https://*.a.test/*']],
    ['https://*.a.test/x/y/*', ['https://*.a.test/x/*']],
    ['https://*.a.test:8443/*', ['https://*.a.test/*']],
    ['https://a.test/*', ['*://*.a.test/*']],
    ['https://a.test:8443/*', ['https://a.test/*']],
    ['HTTPS://*.A.test/*', ['https://*.a.test/*']],
    ['https://*.xn--bcher-kva.de/*', ['https://*.bücher.de/*']],
    ['file:///tmp/x/*', ['file:///tmp/*']],
    // an exact host counts whole, whatever the paths, as before
    ['https://a.test/*', ['https://a.test/']]
  ]
  const no = [
    // a wider or another scheme
    ['*://*.a.test/*', ['https://*.a.test/*']],
    ['*://a.test/*', ['https://a.test/*']],
    ['http://*.a.test/*', ['https://*.a.test/*']],
    ['ftp://*.a.test/*', ['*://*.a.test/*']],
    ['ftp://*/*', ['*://*/*']],
    ['file:///*', ['*://*/*']],
    ['file://*/*', ['*://*/*']],
    ['<all_urls>', ['*://*/*']],
    // a wider or another host
    ['https://*/*', ['https://*.a.test/*']],
    ['https://*.test/*', ['https://*.a.test/*']],
    ['https://*.a.test/*', ['https://a.test/*']],
    ['https://*.a.test/*', ['https://*.b.a.test/*']],
    ['https://*.xa.test/*', ['https://*.a.test/*']],
    ['https://*.a.test.evil.test/*', ['https://*.a.test/*']],
    ['https://*a.test/*', ['https://*.a.test/*']],
    ['https://b.*.a.test/*', ['https://*.a.test/*']],
    ['https://*./*', ['https://*.a.test/*']],
    ['https://*.evil.test#.a.test/*', ['https://*.a.test/*']],
    ['https://*.evil.test?.a.test/*', ['https://*.a.test/*']],
    // a wider port (no port in a pattern is every port)
    ['https://*.a.test/*', ['https://*.a.test:8443/*']],
    ['http://a.test/*', ['http://a.test:80/*']],
    ['http://a.test:*/*', ['http://a.test:80/*']],
    // a wider or another path
    ['https://*.a.test/*', ['https://*.a.test/x/*']],
    ['https://*.a.test/y/*', ['https://*.a.test/x/*']],
    ['https://*.a.test/x*', ['https://*.a.test/x/*']],
    ['https://*.a.test/*', ['https://*.a.test/']],
    ['file:///*', ['file:///tmp/*']],
    ['file:///*', ['file:///']],
    ['https://*.a.test/*', []]
  ]
  const wrong = [...yes.filter(([w, h]) => !covered(w, h)).map((x) => ['should be covered', ...x]), ...no.filter(([w, h]) => covered(w, h)).map((x) => ['must not be covered', ...x])]
  assert.deepEqual(wrong, [])
})

// ----- the extensions: the ext-gates2 driver (one chrome.* call per message) under manifests of their own
const work = tmpDir('swyr-ext45-')
const GATES = path.join(repo, 'tests/fixtures/ext-gates2/opt')
const icon = fs.readFileSync(path.join(repo, 'resources/icon.png'))
function makeExt(name, manifest, texts) {
  const dir = path.join(work, name)
  fs.mkdirSync(path.join(dir, '_locales/en'), { recursive: true })
  for (const f of ['driver.html', 'sw.js']) fs.copyFileSync(path.join(GATES, f), path.join(dir, f))
  fs.appendFileSync(path.join(dir, 'sw.js'), "\nlisten('commands', 'onCommand', (a) => seen.events.push({ event: 'commands.onCommand', name: a[0] }))\n")
  fs.writeFileSync(path.join(dir, 'icon.png'), icon)
  writeTexts(dir, texts)
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0', default_locale: 'en', name: '__MSG_name__', description: '__MSG_text__', icons: { 128: 'icon.png' }, background: { service_worker: 'sw.js' }, ...manifest }))
  return dir
}
function writeTexts(dir, texts) {
  fs.writeFileSync(path.join(dir, '_locales/en/messages.json'), JSON.stringify(Object.fromEntries(Object.entries(texts).map(([k, message]) => [k, { message }]))))
}
const mainDir = makeExt(
  'main',
  {
    permissions: ['contextMenus', 'notifications', 'tabs'],
    optional_host_permissions: ['*://*.ext45.test/*'],
    action: { default_title: '__MSG_title__' },
    commands: { go: { suggested_key: { default: 'Ctrl+Shift+9' }, description: 'go' } }
  },
  { name: 'ext45 main', text: 'main text', title: 'main title' }
)
const offDir = makeExt('off', {}, { name: 'ext45 off', text: 'off text' })

const server = http.createServer((req, res) => {
  const done = () => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><title>${req.url.replace(/[^a-z0-9-]/gi, '')}</title><p>page`)
  }
  if (req.url.startsWith('/slow')) setTimeout(done, 2500)
  else done()
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://127.0.0.1:${server.address().port}${p}`

process.env.SWYR_TEST_LOGIN_QUERY = '1'
const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
delete process.env.SWYR_TEST_LOGIN_QUERY
try {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partitionOf = (p) => p.partition || `persist:profile-${p.id}`
  const part1 = partitionOf(profile)
  const W1 = s0.windows[0].id
  const dispatchIn = (id, command, payload) => ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, a.command, a.payload), { id, command, payload })
  const main = await t.dispatch('extensions.loadUnpacked', { path: mainDir, profileId: profile.id })
  const off = await t.dispatch('extensions.loadUnpacked', { path: offDir, profileId: profile.id })
  assert.match(main?.id ?? '', /^[a-p]{32}$/, JSON.stringify(main))
  assert.match(off?.id ?? '', /^[a-p]{32}$/, JSON.stringify(off))

  /** a hidden page of the extension in a profile, which passes calls on to its worker */
  const driver = async (partition) => {
    const key = `d${partition}`
    await ev(
      async ({ session, BrowserWindow }, [p, id, k]) => {
        const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        globalThis[k] = w
      },
      [partition, main.id, key]
    )
    const run = (step, args, ms = 20000) =>
      Promise.race([
        ev((_e, [k, m]) => globalThis[k].webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`, true), [key, { type: 'run', step, args: args ?? {} }]),
        sleep(ms).then(() => ({ pending: true }))
      ]).catch((e) => ({ error: String(e?.message ?? e).split('\n')[0] }))
    await until(() => run('hello', {}, 2000), (v) => v === true, 'the worker answers', 15000)
    return { run, call: (ns, fn, ...args) => run('call', { ns, fn, args }) }
  }
  const d1 = await driver(part1)
  const openIn = async (w, url) => {
    const itemId = await dispatchIn(w, 'tab.new', { url })
    const tabId = await until(
      () => ev(({ webContents }, u) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL() === u && !x.isLoading())?.id ?? -1, url),
      (v) => v >= 0,
      'loaded ' + url
    )
    return { itemId, tabId }
  }
  const load = (tabId, url) => ev(({ webContents }, [id, u]) => webContents.fromId(id).loadURL(u).then(() => true, (e) => String(e)), [tabId, url])
  const extNow = async (id, p = profile.id) => (await t.state()).extensions.find((e) => e.id === id && e.profileId === p)
  const home = await openIn(W1, at('/home'))

  await part('X2', 'pushes read no extension file again, and every change of an extension still shows', async () => {
    await t.dispatch('extensions.toggle', { id: off.id, profileId: profile.id, enabled: false })
    await until(() => extNow(off.id), (e) => e?.enabled === false, 'turned off')
    const measure = (n) =>
      ev(({ app, nativeImage }, n) => {
        const fsm = process.getBuiltinModule('node:fs')
        const count = { read: 0, stat: 0, image: 0, login: 0 }
        const undo = []
        const wrap = (o, k, tag, instead) => {
          const own = Object.prototype.hasOwnProperty.call(o, k)
          const orig = o[k]
          o[k] = function (...a) {
            count[tag]++
            return instead ? instead(...a) : orig.apply(this, a)
          }
          undo.push(() => (own ? (o[k] = orig) : delete o[k]))
        }
        wrap(fsm, 'readFileSync', 'read')
        wrap(fsm, 'statSync', 'stat')
        wrap(nativeImage, 'createFromPath', 'image')
        wrap(app, 'getLoginItemSettings', 'login', () => ({ openAtLogin: false }))
        const t0 = performance.now()
        try {
          for (let i = 0; i < n; i++) globalThis.__swyr.getState()
        } finally {
          for (const u of undo) u()
        }
        return { pushes: n, ms: Math.round((performance.now() - t0) * 10) / 10, ...count }
      }, n)
    await measure(1)
    const cost = await measure(100)
    console.log('ext45: X2 measured', JSON.stringify(cost))
    const problems = []
    if (cost.read > 0) problems.push(`${cost.read} file reads in 100 pushes`)
    if (cost.image > 0) problems.push(`${cost.image} icons decoded in 100 pushes`)
    if (cost.login > 0) problems.push(`${cost.login} login item queries in 100 pushes`)
    if (cost.stat > 40) problems.push(`${cost.stat} file checks in 100 pushes`)
    const m0 = await extNow(main.id)
    const o0 = await extNow(off.id)
    assert.deepEqual([m0.name, m0.description, m0.actionTitle, Boolean(m0.iconDataUrl)], ['ext45 main', 'main text', 'main title', true])
    assert.deepEqual([o0.name, o0.description, o0.version, Boolean(o0.iconDataUrl)], ['ext45 off', 'off text', '1.0', true])
    // the language strings of an extension that is off change on disk
    writeTexts(offDir, { name: 'ext45 off renamed', text: 'off text two' })
    await until(() => extNow(off.id), (e) => e.name === 'ext45 off renamed' && e.description === 'off text two', 'the new language strings', 5000)
    // turned on, it shows at once; an update (new version and strings) shows when it loads
    const m = JSON.parse(fs.readFileSync(path.join(offDir, 'manifest.json'), 'utf8'))
    fs.writeFileSync(path.join(offDir, 'manifest.json'), JSON.stringify({ ...m, version: '2.0', options_page: 'driver.html' }))
    writeTexts(offDir, { name: 'ext45 off three', text: 'off text three' })
    await t.dispatch('extensions.toggle', { id: off.id, profileId: profile.id, enabled: true })
    const on = await extNow(off.id)
    assert.deepEqual([on.enabled, on.name, on.description, on.version, on.hasOptions], [true, 'ext45 off three', 'off text three', '2.0', true])
    // loaded again in place, as an update is
    writeTexts(offDir, { name: 'ext45 off four', text: 'off text four' })
    await ev(({ session }, [p, dir]) => session.fromPartition(p).extensions.loadExtension(dir, { allowFileAccess: true }).then(() => true), [part1, offDir])
    assert.equal((await extNow(off.id)).name, 'ext45 off four')
    await t.dispatch('extensions.toggle', { id: off.id, profileId: profile.id, enabled: false })
    const o1 = await extNow(off.id)
    assert.deepEqual([o1.enabled, o1.name, o1.version], [false, 'ext45 off four', '2.0'])
    await t.dispatch('extensions.remove', { id: off.id, profileId: profile.id })
    assert.equal(await extNow(off.id), undefined, 'removed')
    // the login item is asked for again when swyr comes back to the front
    const asked = await ev(({ app }) => {
      let n = 0
      app.getLoginItemSettings = () => (n++, { openAtLogin: true })
      app.emit('did-become-active')
      for (let i = 0; i < 20; i++) globalThis.__swyr.getState()
      delete app.getLoginItemSettings
      return n
    })
    if (asked !== 1) problems.push(`the login item was asked for ${asked} times after swyr came to the front (once expected)`)
    const shown = await t.dispatch('platform.state')
    if (shown.openAtLogin !== true) problems.push('the login item turned on in the system is not shown')
    assert.deepEqual(problems, [])
  })

  await part('X4', 'two update checks at once leave loadExtension as it was', async () => {
    const r = await ev(
      async ({ session }, p) => {
        const exts = session.fromPartition(p).extensions
        const before = exts.loadExtension
        await Promise.all([globalThis.__swyr.dispatch('extensions.checkUpdates'), globalThis.__swyr.dispatch('extensions.checkUpdates')])
        const same = exts.loadExtension === before
        exts.loadExtension = before
        // a later check runs again (the first one is over)
        await globalThis.__swyr.dispatch('extensions.checkUpdates')
        return { same, after: exts.loadExtension === before }
      },
      part1
    )
    assert.deepEqual(r, { same: true, after: true })
  })

  await part('X6', 'a "page" item shows only when nothing more specific is under the pointer', async () => {
    for (const p of [{ id: 'plain', title: 'plain' }, { id: 'link', title: 'link', contexts: ['link'] }, { id: 'all', title: 'all', contexts: ['all'] }, { id: 'frame', title: 'frame', contexts: ['frame'] }]) {
      const r = await d1.call('contextMenus', 'create', p)
      assert.equal(r.err, undefined, JSON.stringify(r))
    }
    const shows = async (params, label) => {
      await ev(
        ({ webContents }, [id, p]) => {
          const wc = webContents.fromId(id)
          wc.emit('context-menu', { preventDefault() {} }, { x: 10, y: 10, isEditable: false, selectionText: '', linkURL: '', srcURL: '', pageURL: wc.getURL(), frameURL: '', mediaType: 'none', misspelledWord: '', dictionarySuggestions: [], editFlags: {}, ...p })
        },
        [home.tabId, params]
      )
      return t.dispatch('contextMenu.click', { label: `ext45 main > ${label}` })
    }
    const got = {}
    const cases = {
      page: {},
      frame: { frameURL: at('/frame') },
      link: { linkURL: at('/l') },
      image: { mediaType: 'image', srcURL: at('/i.png') },
      canvas: { mediaType: 'canvas' },
      selection: { selectionText: 'words' },
      field: { isEditable: true }
    }
    for (const [k, p] of Object.entries(cases)) got[k] = [await shows(p, 'plain'), await shows(p, 'all')]
    assert.deepEqual(got, { page: [true, true], frame: [true, true], link: [false, true], image: [false, true], canvas: [false, true], selection: [false, true], field: [false, true] })
    assert.equal(await shows(cases.link, 'link'), true)
    assert.equal(await shows(cases.frame, 'frame'), true)
    await d1.call('contextMenus', 'removeAll')
  })

  await part('X8', "what an extension set for one tab ends with the tab's page", async () => {
    const { tabId, itemId } = await openIn(W1, at('/state1'))
    const read = async () => ({
      enabled: (await d1.call('action', 'isEnabled', tabId)).ok,
      text: (await d1.call('action', 'getBadgeText', { tabId })).ok,
      title: (await d1.call('action', 'getTitle', { tabId })).ok,
      popup: ((await d1.call('action', 'getPopup', { tabId })).ok ?? '').replace(/^chrome-extension:\/\/[^/]*\//, ''),
      color: (await d1.call('action', 'getBadgeTextColor', { tabId })).ok,
      shell: (await t.state()).windows.find((w) => w.id === W1).tabs[itemId]?.extensionActions?.[main.id] ?? null
    })
    const set = async (i) => {
      const rs = [
        await d1.call('action', 'disable', tabId),
        await d1.call('action', 'setIcon', { tabId, path: 'icon.png' }),
        await d1.call('action', 'setBadgeText', { tabId, text: `b${i}` }),
        await d1.call('action', 'setTitle', { tabId, title: `t${i}` }),
        await d1.call('action', 'setPopup', { tabId, popup: `p${i}.html` }),
        await d1.call('action', 'setBadgeTextColor', { tabId, color: [1, 2, 3, 255] })
      ]
      assert.deepEqual(rs.filter((r) => 'err' in r), [])
    }
    const clean = await read()
    assert.equal(clean.enabled, true)
    assert.equal(clean.shell, null)
    // what it set for every tab stays
    await d1.call('action', 'setBadgeText', { text: 'all' })
    await set(1)
    const one = await read()
    const isSet = (r, i) => r.enabled === false && r.text === `b${i}` && r.title === `t${i}` && r.popup === `p${i}.html` && r.color[0] === 1 && r.shell?.enabled === false && Boolean(r.shell?.iconDataUrl)
    assert.ok(isSet(one, 1), JSON.stringify({ ...one, shell: Object.keys(one.shell ?? {}) }))
    await ev(({ webContents }, id) => webContents.fromId(id).executeJavaScript("location.hash = 'x'; history.pushState(1, '', '/state1b'); true"), tabId)
    await sleep(300)
    assert.ok(isSet(await read(), 1), 'a change of the address inside the page ended it')
    assert.equal(await load(tabId, at('/state2')), true)
    await sleep(200)
    assert.deepEqual(await read(), { ...clean, text: 'all' }, 'it survived the next page')
    // set while the next page is on its way (an extension answering tabs.onUpdated): meant for that page, kept
    await set(2)
    const going = load(tabId, at('/slow'))
    await sleep(500)
    assert.ok(isSet(await read(), 2), 'it ended before the next page was there')
    await set(3)
    assert.equal(await going, true)
    await sleep(200)
    assert.ok(isSet(await read(), 3), 'what was set for the page on its way was lost')
    assert.equal(await load(tabId, at('/state3')), true)
    await sleep(200)
    assert.deepEqual(await read(), { ...clean, text: 'all' })
    await d1.call('action', 'setBadgeText', { text: '' })
  })

  await part('X10', 'typing never rebuilds the extension key table', async () => {
    await dispatchIn(W1, 'tab.activate', { id: home.itemId })
    const press = (keyCode, modifiers, n) =>
      ev(
        async ({ webContents, session, Menu }, [id, p, keyCode, modifiers, n]) => {
          const wc = webContents.fromId(id)
          const exts = session.fromPartition(p).extensions
          const all = exts.getAllExtensions
          const menu = Menu.getApplicationMenu
          const c = { lists: 0, menus: 0 }
          exts.getAllExtensions = (...a) => (c.lists++, all.apply(exts, a))
          Menu.getApplicationMenu = (...a) => (c.menus++, menu.apply(Menu, a))
          let ms = 0
          try {
            for (let i = 0; i < n; i++) {
              const t0 = performance.now()
              wc.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: keyCode, code: `Key${keyCode.toUpperCase()}`, isAutoRepeat: false, isComposing: false, shift: false, control: modifiers.includes('control'), alt: modifiers.includes('alt'), meta: modifiers.includes('meta'), location: 0, modifiers })
              ms += performance.now() - t0
            }
          } finally {
            exts.getAllExtensions = all
            Menu.getApplicationMenu = menu
          }
          return { ...c, ms: Math.round(ms * 10) / 10 }
        },
        [home.tabId, part1, keyCode, modifiers, n]
      )
    const plain = await press('a', [], 200)
    await press('j', ['control', 'alt'], 1)
    const chord = await press('j', ['control', 'alt'], 200)
    console.log('ext45: X10 measured', JSON.stringify({ plain, chord }))
    // the command's own key still runs it
    await d1.run('clear')
    const go = () =>
      ev(async ({ webContents }, id) => {
        for (const type of ['keyDown', 'keyUp']) webContents.fromId(id).sendInputEvent({ type, keyCode: '9', modifiers: ['meta', 'shift'] })
      }, home.tabId)
    const ran = async () => (await d1.run('seen')).events.filter((e) => e.event === 'commands.onCommand' && e.name === 'go').length
    await go()
    await until(ran, (n) => n === 1, 'the command ran', 5000)
    // turned off, its key does nothing; turned on again, it runs again
    await t.dispatch('extensions.toggle', { id: main.id, profileId: profile.id, enabled: false })
    await go()
    await t.dispatch('extensions.toggle', { id: main.id, profileId: profile.id, enabled: true })
    const again = await driver(part1)
    Object.assign(d1, again)
    assert.equal(await ran(), 0)
    await go()
    await until(ran, (n) => n === 1, 'the command ran after it was turned on again', 5000)
    assert.deepEqual({ lists: plain.lists, menus: plain.menus }, { lists: 0, menus: 0 })
    assert.deepEqual({ lists: chord.lists, menus: chord.menus }, { lists: 0, menus: 0 })
  })

  await part('X9', 'permissions.request with a narrower wildcard asks and is granted; a wider one is refused', async () => {
    const want = { origins: ['https://*.sub.ext45.test/*'] }
    const wider = await d1.call('permissions', 'request', { origins: ['*://*.test/*'] })
    assert.match(wider.err ?? '', /Only permissions specified in the manifest/)
    await dispatchIn(W1, 'extensions.openPopup', { id: main.id })
    await sleep(200)
    const asked = d1.call('permissions', 'request', want)
    const p = await until(
      async () => (await t.state()).windows.find((w) => w.overlay?.kind === 'permission' && w.overlay.extension?.id === main.id)?.overlay ?? null,
      Boolean,
      'the question',
      4000
    ).catch(() => null)
    if (p) await dispatchIn(W1, 'permission.respond', { allow: true, promptId: p.promptId })
    assert.deepEqual(await asked, { ok: true })
    assert.deepEqual(await d1.call('permissions', 'contains', want), { ok: true })
    assert.deepEqual(await d1.call('permissions', 'contains', { origins: ['https://*.ext45.test/*'] }), { ok: false }, 'only what was granted')
  })

  // ----- a second window and a second profile
  const W2 = await t.dispatch('window.new', {})
  await sleep(600)
  const profile2 = await t.dispatch('profile.new', { name: 'second' })
  const focus = (id) => ev(({ BaseWindow }, i) => BaseWindow.fromId(i)?.emit('focus'), id)

  await part('X7', 'tabs.create opens in the window it names', async () => {
    const windowOf = async (tabId) => (await d1.call('tabs', 'get', tabId)).ok?.windowId
    const make = async (props) => {
      const r = await d1.call('tabs', 'create', props)
      return r.ok ? { win: await windowOf(r.ok.id) } : { err: r.err }
    }
    await openIn(W2, at('/second'))
    await focus(W1)
    await sleep(200)
    assert.deepEqual(await make({ url: at('/n1'), windowId: W2 }), { win: W2 })
    assert.deepEqual(await make({ url: at('/n2'), windowId: W2, active: false }), { win: W2 })
    assert.deepEqual(await make({ url: at('/n3') }), { win: W1 })
    assert.deepEqual(await make({ url: at('/n4'), windowId: -2 }), { win: W1 })
    assert.deepEqual(await make({ url: at('/n5'), windowId: 987654 }), { err: 'No window with id: 987654.' })
    // a private window answers like one that does not exist, and an extension cannot name a window past the check
    const priv = await t.dispatch('window.newIncognito', {})
    await sleep(600)
    await focus(W1)
    assert.deepEqual(await make({ url: at('/n6'), windowId: priv }), { err: `No window with id: ${priv}.` })
    assert.deepEqual(await make({ url: at('/n7'), swyrWindowId: W2 }), { win: W1 })
    await dispatchIn(priv, 'window.close', {}).catch(() => undefined)
    // a window that has the extension's tabs but shows another profile's space now: the tab opens beside, not there
    const home2 = (await t.state()).windows.find((w) => w.id === W2).activeSpaceId
    await dispatchIn(W2, 'space.new', { name: 'other', profileId: profile2 })
    await sleep(300)
    assert.deepEqual(await make({ url: at('/n8'), windowId: W2 }), { win: W1 })
    await dispatchIn(W2, 'space.switch', { id: home2 }).catch(() => undefined)
  })

  await part('X5', 'the same extension in two profiles keeps two sets of notifications and badge text colours', async () => {
    const space2 = (await t.state()).spaces.find((x) => x.profileId === profile2)?.id
    if (!space2) await dispatchIn(W2, 'space.new', { name: 'other', profileId: profile2 })
    const loaded = await t.dispatch('extensions.loadUnpacked', { path: mainDir, profileId: profile2 })
    assert.equal(loaded?.id, main.id, JSON.stringify(loaded))
    const s = await t.state()
    const d2 = await driver(partitionOf(s.profiles.find((p) => p.id === profile2)))
    const note = (title) => ['n', { type: 'basic', iconUrl: 'icon.png', title, message: 'm' }]
    const all = async (d) => Object.keys((await d.call('notifications', 'getAll')).ok ?? {})
    assert.deepEqual(await d1.call('notifications', 'create', ...note('one')), { ok: 'n' })
    assert.deepEqual(await all(d2), [], 'the other profile lists it')
    assert.deepEqual(await d2.call('notifications', 'update', 'n', { title: 'x' }), { ok: false })
    assert.deepEqual(await d2.call('notifications', 'clear', 'n'), { ok: false }, 'the other profile cleared it')
    assert.deepEqual(await d2.call('notifications', 'create', ...note('two')), { ok: 'n' })
    assert.deepEqual(await d2.call('notifications', 'clear', 'n'), { ok: true })
    assert.deepEqual(await all(d1), ['n'])
    await d1.call('action', 'setBadgeTextColor', { color: [9, 8, 7, 255] })
    assert.deepEqual((await d2.call('action', 'getBadgeTextColor', {})).ok, [255, 255, 255, 255])
    // turned off in one profile, the other one keeps its own
    await d2.call('notifications', 'create', ...note('two'))
    await t.dispatch('extensions.toggle', { id: main.id, profileId: profile2, enabled: false })
    assert.deepEqual(await all(d1), ['n'])
    assert.deepEqual((await d1.call('action', 'getBadgeTextColor', {})).ok, [9, 8, 7, 255])
    // and each profile's entry in the extensions list is its own
    const list = (await t.state()).extensions.filter((e) => e.id === main.id)
    assert.deepEqual(list.map((e) => [e.profileId, e.enabled, e.name]).sort(), [[profile.id, true, 'ext45 main'], [profile2, false, 'ext45 main']].sort())
  })
} finally {
  await t.close().catch((e) => {
    console.log('ext45:', String(e?.message ?? e))
    failures.push('close')
  })
  server.close()
}

if (failures.length) {
  console.log(`ext45: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext45: all passed')
