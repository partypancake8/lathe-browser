// Window UI and built-in pages (BUGS.md rows 360 on), each checked in hidden launches with temporary profiles and
// local pages only.
//   U01  a rename left as it was writes nothing: the tab keeps following its page title (sidebar field and tab.rename)
//   U02  a note title typed just before the page goes (reload, close) is kept
//   U04  Retry on an error page address made by hand that names a javascript: address or swyr://settings does nothing
//   U05  a page dialog (alert, sign in) ignores a click or key in the moment it appears
//   U12  a link rule never saves a space deleted while the editor was open
//   U18  an emptied sidebar width does not reset the sidebar
//   U22  turning the canvas grid on alone is saved
//   U24  the command bar never shows the last query's history rows, and a private window's tabs do not hide history
//   U25  Escape in a bookmark's folder field puts it back and writes nothing
//   U26  a split edge lit during a drag goes out when the drag comes back over the sidebar
//   U19  a space's profile menu lists no private profile, and space.edit says no to one
//   U30  onboarding gives Start browsing back with a message when finishing fails
// UI_ONLY=U01[,U04] runs only those items; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ui-hunt', 12)
const only = (process.env.UI_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('ui-hunt:', name)
  try {
    await fn()
    console.log('ui-hunt: PASS', name)
  } catch (err) {
    console.log('ui-hunt: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/auth')) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="ui-hunt"', 'content-type': 'text/html' })
    return res.end('<!doctype html><title>Auth</title>no')
  }
  const name = req.url.replace(/[^a-z0-9-]/gi, '')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>Page ${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

/** in a page: set a React-controlled field's value as typing would */
const SET_VALUE = `(el, v) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })) }`

let t = await launch()
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows.find((w) => w.id === W) ?? s.windows[0]
let W = 0
const find = (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix)
const js = (id, code) => ev(({ webContents }, [i, c]) => webContents.fromId(i)?.executeJavaScript(c, true) ?? null, [id, code])
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(150)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}
const waitContents = (prefix) => until(() => find(prefix), Boolean, 'a page at ' + prefix, 15000)
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading && it.url
  }, 'loaded ' + url)
  await sleep(200)
  return itemId
}
// the first window's overlay, found while it is the only window (a private window later has its own)
let overlayW = 0
const overlayJs = async (code) => js(overlayW || (overlayW = await until(() => find('swyr://overlay'), Boolean, 'the overlay')), code)
const shellJs = (code) => ev((_e, [w, c]) => globalThis.__swyr.shellEvalIn(w, c), [W, code])

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'started')
  W = s.windows[0].id
  await overlayJs('1')

  await part('U01 a rename left as it was writes nothing; an emptied one clears the custom name', async () => {
    const id = await open(A('/titled'))
    s = await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'Page titled', 'the page title')
    // the sidebar's rename field, opened and confirmed with Enter as it was
    await t.dispatch('tab.rename', { itemId: id })
    const sel = `[data-item-id="${id}"] input[aria-label="Name"]`
    await until(() => shellJs(`!!document.querySelector(${JSON.stringify(sel)})`), Boolean, 'the rename field')
    await shellJs(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1 })()`)
    await sleep(400)
    assert.equal((await t.state()).items.find((i) => i.id === id).customTitle, null, 'Enter on the unchanged name set a custom title')
    // tab.rename itself: the page's own title, with or without spaces around it, is no custom name
    await t.dispatch('tab.rename', { itemId: id, title: ' Page titled ' })
    assert.equal((await t.state()).items.find((i) => i.id === id).customTitle, null, 'the page title became a custom title')
    await t.dispatch('tab.rename', { itemId: id, title: 'Mine' })
    assert.equal((await t.state()).items.find((i) => i.id === id).customTitle, 'Mine')
    await t.dispatch('tab.rename', { itemId: id, title: 'Mine' })
    assert.equal((await t.state()).items.find((i) => i.id === id).customTitle, 'Mine')
    await t.dispatch('tab.rename', { itemId: id, title: '' })
    assert.equal((await t.state()).items.find((i) => i.id === id).customTitle, null, 'an emptied name clears the custom title')
  })

  await part('U02 a note title typed just before the page reloads is kept', async () => {
    const itemId = await t.dispatch('note.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const docId = url.split('/').pop()
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector("input.note-title") && !!document.querySelector(".ProseMirror")'), Boolean, 'the note page')
    await sleep(300)
    // the title and the reload in one go: the reload starts well inside the title's 300 ms save delay
    await js(wc, `(() => { const el = document.querySelector('input.note-title'); (${SET_VALUE})(el, 'Kept title'); setTimeout(() => location.reload(), 20); return 1 })()`)
    await sleep(1500)
    const doc = await t.dispatch('note.get', { docId })
    assert.equal(doc?.title, 'Kept title')
  })

  await part('U04 Retry on an error page address made by hand that names a javascript: address or swyr://settings does nothing', async () => {
    const id = await open(A('/errorhost'))
    const wc = await find(A('/errorhost'))
    for (const target of ["javascript:document.title='retry-ran-script'", 'swyr://settings']) {
      const page = `swyr://error?code=-105&name=ERR_NAME_NOT_RESOLVED&url=${encodeURIComponent(target)}`
      await ev(({ webContents }, [i, u]) => webContents.fromId(i).loadURL(u).catch(() => undefined), [wc, page])
      await until(() => js(wc, 'location.href.startsWith("swyr://error") && document.querySelectorAll("button").length > 0'), Boolean, 'the error page')
      await js(wc, `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Retry')).click(); 1`)
      await sleep(800)
      const now = await js(wc, '({ url: location.href, title: document.title })')
      assert.ok(now.url.startsWith('swyr://error'), `Retry left the page for ${target}: ${now.url}`)
      assert.notEqual(now.title, 'retry-ran-script', 'Retry ran the script address')
    }
    await t.dispatch('tab.close', { id })
  })

  await part('U05 a page dialog ignores a click that lands as it appears, and answers once armed', async () => {
    const jsDialog = (s) => (win(s).overlay?.kind === 'dialog' && win(s).overlay.dialog === 'jsDialog' ? win(s).overlay : null)
    await open(A('/dialogs'))
    const wc = await find(A('/dialogs'))
    await js(wc, `setTimeout(() => alert('Arm check'), 0); 1`)
    await t.waitFor((s) => jsDialog(s)?.message === 'Arm check', 'the alert', 8000)
    // the click that was meant for the page arrives as the dialog is drawn
    const clicked = await overlayJs(`new Promise((resolve) => { const t0 = performance.now(); const tick = () => { const ok = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'OK'); if (ok && document.querySelector('[data-js-message]')) { ok.click(); resolve(true) } else if (performance.now() - t0 > 4000) resolve(false); else setTimeout(tick, 5) }; tick() })`)
    assert.equal(clicked, true, 'the dialog was drawn')
    await sleep(250)
    assert.ok(jsDialog(await t.state()), 'a click in the first moment answered the alert')
    await sleep(500)
    await overlayJs(`[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === 'OK').click(); 1`)
    await t.waitFor((s) => !jsDialog(s), 'OK answers once armed', 5000)
    // the sign-in sheet: Sign In clicked as it appears does nothing
    const auth = (s) => (win(s).overlay?.dialog === 'httpAuth' ? win(s).overlay : null)
    await t.dispatch('tab.new', { url: A('/auth') })
    await t.waitFor((s) => auth(s), 'the sign-in sheet', 15000)
    const signed = await overlayJs(`new Promise((resolve) => { const t0 = performance.now(); const tick = () => { const b = [...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.trim() === 'Sign In'); if (b) { b.click(); resolve(true) } else if (performance.now() - t0 > 4000) resolve(false); else setTimeout(tick, 5) }; tick() })`)
    assert.equal(signed, true, 'the sheet was drawn')
    await sleep(250)
    const still = auth(await t.state())
    assert.ok(still, 'a click in the first moment sent the empty sign-in')
    await t.dispatch('auth.respond', { promptId: still.promptId, cancel: true })
  })

  await part('U25 Escape in a bookmark folder field puts the folder back and writes nothing', async () => {
    await t.dispatch('bookmark.add', { url: A('/bk'), title: 'Bk page', folder: 'Old' })
    await open('swyr://library#bookmarks')
    const wc = await find('swyr://library')
    const sel = 'input[aria-label="Folder for Bk page"]'
    await until(() => js(wc, `!!document.querySelector(${JSON.stringify(sel)})`), Boolean, 'the folder field')
    await js(wc, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); (${SET_VALUE})(el, 'New'); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); el.blur(); return 1 })()`)
    await sleep(500)
    const b = (await t.state()).bookmarks.find((x) => x.url === A('/bk'))
    assert.equal(b.folder, 'Old', 'Escape then leaving the field wrote the typed folder')
    assert.equal(await js(wc, `document.querySelector(${JSON.stringify(sel)}).value`), 'Old')
  })

  await part('U18 an emptied sidebar width leaves the sidebar as it was', async () => {
    await t.dispatch('settings.set', { sidebarWidth: 300 })
    const tab = await open('swyr://settings#general')
    const wc = await find('swyr://settings')
    const width = '[data-setting="sidebarWidth"] input'
    await until(() => js(wc, `!!document.querySelector(${JSON.stringify(width)})`), Boolean, 'the width field')
    await js(wc, `(() => { const el = document.querySelector(${JSON.stringify(width)}); el.focus(); (${SET_VALUE})(el, ''); el.blur(); return 1 })()`)
    await sleep(500)
    const width2 = (await t.state()).settings.sidebarWidth
    await t.dispatch('tab.close', { id: tab })
    await until(() => find('swyr://settings'), (x) => !x, 'the settings page closed')
    assert.equal(width2, 300, 'an empty width reset the sidebar')
  })

  await part('U12 a link rule added after its space was deleted goes to a space that exists', async () => {
    s = await t.state()
    const first = [...s.spaces].filter((x) => !x.incognito).sort((a, b) => a.order - b.order)[0]
    const second = await t.dispatch('space.new', { name: 'Second', activate: true })
    await t.waitFor((s) => win(s).activeSpaceId === second, 'on the second space')
    await open('swyr://settings#linkrules')
    const wc = await find('swyr://settings')
    const row = '[data-setting="linkRuleNew"]'
    await until(() => js(wc, `!!document.querySelector('${row} input[aria-label="Site"]')`), Boolean, 'the new rule row')
    // the space the editor started with goes while the page is open
    await t.dispatch('space.delete', { id: first.id })
    await t.waitFor((s) => !s.spaces.some((x) => x.id === first.id), 'the first space deleted')
    await sleep(500)
    await js(wc, `(() => { const el = document.querySelector('${row} input[aria-label="Site"]'); (${SET_VALUE})(el, 'rule.example'); [...document.querySelectorAll('${row} button')].find((b) => b.textContent.trim() === 'Add').click(); return 1 })()`)
    await sleep(600)
    const rule = (await t.state()).settings.linkRules.find((r) => r.pattern === 'rule.example')
    assert.ok(rule, 'Add saved no rule (it was sent the deleted space)')
    assert.equal(rule.spaceId, second)
  })

  await part('U22 turning the canvas grid on, and nothing else, is saved', async () => {
    const itemId = await t.dispatch('canvas.new', {})
    const url = (await t.state()).items.find((i) => i.id === itemId).url
    const docId = url.split('/').pop()
    const wc = await waitContents(url)
    await until(() => js(wc, '!!document.querySelector(".excalidraw")'), Boolean, 'the board')
    await sleep(2500)
    const before = await t.dispatch('canvas.get', { docId })
    assert.notEqual(before?.appState?.gridModeEnabled, true, 'the grid starts off')
    await js(wc, `document.querySelector('.excalidraw').dispatchEvent(new KeyboardEvent('keydown', { key: "'", code: 'Quote', metaKey: true, bubbles: true, cancelable: true })); 1`)
    await until(() => js(wc, '!!document.querySelector(".excalidraw") && getComputedStyle(document.querySelector(".excalidraw")).length > 0'), Boolean, 'the board after the key')
    await sleep(1500)
    const after = await t.dispatch('canvas.get', { docId })
    assert.equal(after?.appState?.gridModeEnabled, true, 'the grid change was not saved')
  })

  await part('U26 a split edge lit during a sidebar drag goes out when the drag comes back over the sidebar', async () => {
    const id = await open(A('/splitbase'))
    const other = await t.dispatch('tab.new', { url: A('/splitdrag'), activate: false })
    await t.dispatch('tab.activate', { id })
    await t.waitFor((s) => win(s).activeItemId === id, 'the base tab active')
    const geo = await shellJs(`(() => { const r = document.querySelector('[data-sidebar-root]').getBoundingClientRect(); return { right: r.right, h: innerHeight } })()`)
    await shellJs(`window.dispatchEvent(new CustomEvent('swyr:item-drag', { detail: { itemId: ${JSON.stringify(other)} } })); 1`)
    await t.waitFor((s) => win(s).overlay?.kind === 'splitDrop', 'the drop zones')
    const move = (x, y) => shellJs(`document.dispatchEvent(new PointerEvent('pointermove', { clientX: ${x}, clientY: ${y}, bubbles: true })); 1`)
    await move(Math.round(geo.right + 30), Math.round(geo.h / 2))
    await t.waitFor((s) => win(s).overlay?.edge === 'left', 'the left edge lit', 5000)
    await move(Math.round(geo.right / 2), Math.round(geo.h / 2))
    await sleep(600)
    const o = win(await t.state()).overlay
    await t.dispatch('split.dropZones', { show: false })
    assert.equal(o?.edge ?? null, null, 'the edge stayed lit over the sidebar')
  })

  const histPage = A('/histpage-zq')
  const barRows = () => overlayJs(`[...document.querySelectorAll('[data-kind="history"]')].map((r) => r.textContent)`)
  const openBar = async (query) => {
    await ev((_e, [w, q]) => globalThis.__swyr.dispatchIn(w, 'commandbar.open', { mode: 'new', query: q }), [W, query])
    await t.waitFor((s) => win(s).overlay?.kind === 'commandbar', 'the command bar')
  }
  await part('U24 the command bar never shows the history rows of the query before', async () => {
    const id = await open(histPage)
    await until(async () => ((await t.dispatch('history.query', { query: 'histpage', limit: 20 })) ?? []).some((h) => h.url === histPage), Boolean, 'the visit in history')
    await t.dispatch('tab.close', { id })
    await t.waitFor((s) => !s.items.some((i) => i.id === id), 'the tab closed')
    await openBar('histpage')
    await until(barRows, (r) => r?.some((x) => x.includes('histpage-zq')), 'the history row', 6000)
    // a new query: the old query's rows are gone at once, before its own answer comes
    const stale = await overlayJs(`new Promise((resolve) => { const el = document.querySelector('[cmdk-input]'); (${SET_VALUE})(el, 'zzqq-nothing'); setTimeout(() => resolve(document.querySelectorAll('[data-kind="history"]').length), 20) })`)
    await ev((_e, w) => globalThis.__swyr.dispatchIn(w, 'commandbar.close', {}), W)
    assert.equal(stale, 0, 'history rows of the earlier query shown for the new one')
  })

  await part('U24 a page open only in a private window still shows in a regular window\'s history rows', async () => {
    const P = await t.dispatch('window.newIncognito', {})
    await t.waitFor((s) => s.windows.some((w) => w.id === P), 'the private window')
    await ev((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [P, histPage])
    await t.waitFor((s) => s.items.some((i) => i.url === histPage), 'the private tab')
    await sleep(300)
    await openBar('histpage')
    try {
      await until(barRows, (r) => r?.some((x) => x.includes('histpage-zq')), 'the history row in the regular window', 6000)
    } finally {
      await ev((_e, w) => globalThis.__swyr.dispatchIn(w, 'commandbar.close', {}), W)
    }
  })

  await part('U19 the space editor offers no private profile, and space.edit refuses one out loud', async () => {
    s = await t.state()
    const priv = s.profiles.find((p) => p.incognito)
    assert.ok(priv, 'a private window is open (U24)')
    await t.dispatch('profile.new', { name: 'Work' })
    const space = win(await t.state()).activeSpaceId
    const r = await ev((_e, [w, sp, pr]) => globalThis.__swyr.dispatchIn(w, 'space.edit', { id: sp, profileId: pr }), [W, space, priv.id])
    assert.ok(r && typeof r === 'object' && typeof r.error === 'string', 'space.edit took a private profile in silence: ' + JSON.stringify(r))
    assert.notEqual((await t.state()).spaces.find((x) => x.id === space).profileId, priv.id)
    await ev((_e, [w, sp]) => globalThis.__swyr.dispatchIn(w, 'space.edit', { id: sp }), [W, space])
    await t.waitFor((s) => win(s).overlay?.kind === 'spaceEdit', 'the space editor')
    const options = await until(() => overlayJs(`[...document.querySelectorAll('select[aria-label="Profile"] option')].map((o) => o.value)`), (o) => Array.isArray(o) && o.length > 0, 'the profile menu')
    assert.ok(!options.includes(priv.id), 'the menu lists the private profile')
    await ev((_e, w) => globalThis.__swyr.dispatchIn(w, 'overlay.close', {}), W)
  })
} finally {
  await t.close()
}

await part('U30 Start browsing comes back with a message when finishing onboarding fails', async () => {
  t = await launch({ onboarding: true })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'started')
    const wc = await waitContents('swyr://onboarding')
    // finishing fails in main (a store that cannot be written, say): the page gets an error back
    const patched = await ev(({ ipcMain }) => {
      const map = ipcMain._invokeHandlers
      const orig = map?.get('swyr:invoke')
      if (!orig) return false
      map.set('swyr:invoke', (e, command, payload) => (command === 'onboarding.complete' ? e._throw(new Error('the store could not be written')) : orig(e, command, payload)))
      return true
    })
    assert.equal(patched, true, 'the invoke handler could not be wrapped')
    await js(wc, `location.replace(location.pathname + '?step=4'); 1`)
    await until(() => js(wc, `[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Start browsing'))`), Boolean, 'the last step')
    await js(wc, `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Start browsing')).click(); 1`)
    await sleep(800)
    const st = await js(wc, `({ disabled: [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Start browsing')).disabled, message: document.querySelector('[data-onboarding-error]')?.textContent ?? null })`)
    assert.equal(st.disabled, false, 'Start browsing stayed disabled')
    assert.ok(st.message, 'no message said what happened')
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log(`ui-hunt: FAILED ${failures.length}:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ui-hunt: passed')
