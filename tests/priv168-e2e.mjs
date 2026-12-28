// What a private window sets for a site, and the zoom line of Site Settings (BUGS.md rows 2820 to 2823), in hidden
// launches with temporary profiles and local pages only. "In no file": after the private window closed, the files then in
// the profile folder are read for the site's name (for S1's first site, for the selector). A1 starts swyr a second time on
// the folder, which makes state.json.backup, and reads that too.
//   A1  ads allowed on two sites in a private window load there. On one, a regular window blocks them while the private
//       window is open and after it closed, and so does the next private window. The other, which no regular window opened,
//       is in no file, nor in state.json and its backup after a second start; a site allowed in a regular window is in both
//   A2  blocking ads again in a private window on a site saved as allowed holds there only: the saved list stays
//   A3  a site allowed on the Settings page of a private window is listed there, not on a regular window's Settings page
//       nor in its view, and is in no file
//   A4  settings.reset in a private window empties that window's list of sites ads are allowed on; the saved list stays
//       until a regular window resets
//   S1  Hide an Element on This Page, with a real pick, in a private window: gone in that window's pages of the site,
//       still shown in a regular window's, in no file, and shown again in the next private window
//   S2  style commands in a private window: a style made or installed there, and a saved one edited, turned off or
//       deleted there, show in that window's own lists of styles only; the saved styles stay as they were
//   P1  a permission and an app link answer set in a private window that shows no page is in no file
//   Z1  zoom goes by site, in the tabs of one profile; a private window's is its own; Site Settings says so
// PRIV168_ONLY=A1[,S1] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('priv168', 10)
const only = (process.env.PRIV168_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  console.log('priv168:', name)
  try {
    await fn()
    console.log('priv168: PASS', name)
  } catch (err) {
    console.log('priv168: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(name)
  }
}

// every site is a name of its own on this machine (*.localhost), so a file that names one can be found
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/adframe.js')) {
    res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
    return res.end('window.adRan = true')
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.headers.host.split('.')[0]}</title><body style="margin:0"><div id="target" style="width:300px;height:120px;background:#ccc">target</div><p id="rest">rest</p><script src="/adframe.js"></script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const host = (name) => `${name}.localhost`
const at = (name, p = '/') => `http://${host(name)}:${server.address().port}${p}`

const filters = path.join(tmpDir('swyr-priv168-filters-'), 'filters.txt')
fs.writeFileSync(filters, '/adframe.js\n')
process.env.SWYR_ADBLOCK_FILTERS = filters

const hook = (t, name, ...args) => t.app.evaluate((_e, [n, a]) => globalThis.__swyr[n](...a), [name, args])
const run = (t, w, command, payload) => hook(t, 'dispatchIn', w, command, payload)
async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await Promise.resolve(fn()).catch((err) => void (last = String(err)))
    if (last) return last
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

/** a script in the page a window shows, by its address (page.runJs is a command of test runs) */
const inPage = (t, w, js) => run(t, w, 'page.runJs', { js })
async function open(t, w, url, ready = `document.readyState === 'complete' && Boolean(document.getElementById('rest'))`) {
  const id = await run(t, w, 'tab.new', { url })
  await until(() => inPage(t, w, `location.href.startsWith(${JSON.stringify(url)}) && (${ready})`), url)
  return id
}
async function start(name) {
  const dir = tmpDir(`swyr-priv168-${name}-`)
  const logs = path.join(dir, 'logs-of-this-run')
  process.env.SWYR_ERROR_LOG_DIR = logs
  const t = await launch({ userData: dir })
  const s = await t.waitFor((s) => s.windows?.length >= 1, 'window')
  return { t, dir, regular: s.windows[0].id }
}
async function newPrivate(t) {
  const before = (await t.state()).windows.length
  const id = await t.dispatch('window.newIncognito')
  await t.waitFor((s) => s.windows.length === before + 1, 'the private window')
  return id
}
async function closeWindow(t, id) {
  await run(t, id, 'window.close').catch(() => undefined)
  await t.waitFor((s) => !s.windows.some((w) => w.id === id) && !s.profiles.some((p) => p.incognito), 'the private window closed')
}

/** the files under a folder that hold a text, as 8-bit or 16-bit characters */
function filesWith(dir, text) {
  const forms = [Buffer.from(text, 'latin1'), Buffer.from(text, 'utf16le')]
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const file = path.join(d, e.name)
      if (e.isDirectory()) walk(file)
      else if (e.isFile()) {
        let bytes
        try {
          bytes = fs.readFileSync(file)
        } catch {
          continue // gone since the folder was listed
        }
        if (forms.some((f) => bytes.includes(f))) out.push(path.relative(dir, file))
      }
    }
  }
  walk(dir)
  return out
}
const stateFile = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
/** a change made in a regular window now is in state.json, so what came before it was written too */
async function written(t, regular, dir) {
  const mark = `written-${Date.now()}.example`
  await run(t, regular, 'bookmark.add', { url: `https://${mark}/` })
  await until(() => fs.existsSync(path.join(dir, 'state.json')) && fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(mark), 'state.json to be written')
}
async function inNoFile(t, regular, dir, name) {
  await written(t, regular, dir)
  assert.deepEqual(filesWith(dir, host(name)), [], `files that name ${host(name)} with swyr open`)
}

const adRan = (t, w) => inPage(t, w, 'window.adRan === true')
const settingsHosts = `(() => { const heads = [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Remove'); return heads.map((b) => b.parentElement.parentElement.textContent) })()`
const viewOf = (t, w) => hook(t, 'overlayEvalIn', w, 'window.swyr.getState().then((v) => ({ styles: v.state.styles, ads: v.state.settings.adblockAllow }))')

// ===================================================================================== A1
await part('A1 ads allowed in a private window load there, not in a regular window during or after it, and one no regular window opened is in no file or backup', async () => {
  const { t, dir, regular } = await start('a1')
  try {
    await open(t, regular, at('ads-control'))
    await run(t, regular, 'siteSettings.setAdblock', { allow: true })
    const priv = await newPrivate(t)
    await open(t, priv, at('ads-private'))
    assert.equal(await adRan(t, priv), false, 'blocked before')
    await run(t, priv, 'siteSettings.setAdblock', { allow: true })
    assert.equal((await run(t, priv, 'siteSettings.info')).adblockAllowed, true, 'Site Settings in the private window')
    await open(t, priv, at('ads-private', '/again'))
    assert.equal(await adRan(t, priv), true, 'the ad script in the private window')
    await open(t, regular, at('ads-private', '/during'))
    assert.equal(await adRan(t, regular), false, 'the ad script in the regular window, with the private window open')
    // a second site, which no regular window opens: a regular window's own tabs and history would name it in the files
    await open(t, priv, at('ads-unopened'))
    await run(t, priv, 'siteSettings.setAdblock', { allow: true })
    await open(t, priv, at('ads-unopened', '/again'))
    assert.equal(await adRan(t, priv), true, 'the ad script on the second site')
    // a saved site holds there too
    await open(t, priv, at('ads-control', '/there'))
    assert.equal(await adRan(t, priv), true, 'a saved site in the private window')
    await open(t, regular, at('ads-control', '/here'))
    assert.equal(await adRan(t, regular), true, 'a saved site in the regular window')
    const own = (await viewOf(t, regular)).ads
    assert.deepEqual(own, [host('ads-control')], 'the list a regular window has')
    assert.deepEqual((await viewOf(t, priv)).ads, ['ads-control', 'ads-private', 'ads-unopened'].map(host), 'the list the private window has')
    await closeWindow(t, priv)
    await inNoFile(t, regular, dir, 'ads-unopened')
    assert.ok(filesWith(dir, host('ads-control')).includes('state.json'), 'the control is in state.json')
    // with the private window closed, the regular window and then the next private window block them
    await open(t, regular, at('ads-private', '/after'))
    assert.equal(await adRan(t, regular), false, 'the ad script in the regular window, after the private window closed')
    const next = await newPrivate(t)
    await open(t, next, at('ads-private'))
    assert.equal(await adRan(t, next), false, 'the next private window')
    await closeWindow(t, next)
    await t.close({ keepProfile: true })
    assert.deepEqual(filesWith(dir, host('ads-unopened')), [], 'files that name the second site after swyr quit')
    assert.deepEqual(stateFile(dir).settings.adblockAllow, [host('ads-control')])
  } finally {
    await t.close({ keepProfile: true })
  }
  // a start copies the last state.json that loaded to state.json.backup
  const again = await launch({ userData: dir })
  try {
    const backup = path.join(dir, 'state.json.backup')
    await until(() => fs.existsSync(backup), 'the backup')
    assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf8')).settings.adblockAllow, [host('ads-control')], 'the list in the backup')
    assert.deepEqual(filesWith(dir, host('ads-unopened')), [], 'files that name the second site after a second start')
  } finally {
    await again.close()
  }
})

// ===================================================================================== A2
await part('A2 blocking ads again in a private window leaves the saved list', async () => {
  const { t, dir, regular } = await start('a2')
  try {
    await open(t, regular, at('ads-saved'))
    await run(t, regular, 'siteSettings.setAdblock', { allow: true })
    const priv = await newPrivate(t)
    await open(t, priv, at('ads-saved'))
    assert.equal(await adRan(t, priv), true, 'allowed before')
    await run(t, priv, 'siteSettings.setAdblock', { allow: false })
    await open(t, priv, at('ads-saved', '/again'))
    assert.equal(await adRan(t, priv), false, 'blocked in the private window')
    await open(t, regular, at('ads-saved', '/again'))
    assert.equal(await adRan(t, regular), true, 'still allowed in the regular window')
    await closeWindow(t, priv)
    await written(t, regular, dir)
    assert.deepEqual(stateFile(dir).settings.adblockAllow, [host('ads-saved')])
  } finally {
    await t.close()
  }
})

// ===================================================================================== A3
await part('A3 a site allowed on the Settings page of a private window is listed in that window only', async () => {
  const { t, dir, regular } = await start('a3')
  try {
    await run(t, regular, 'settings.set', { adblockAllow: [host('set-control')] })
    const priv = await newPrivate(t)
    const page = `Boolean(document.querySelector('input[placeholder="example.com"]'))`
    for (const w of [regular, priv]) {
      await run(t, w, 'settings.open')
      await until(() => inPage(t, w, page), 'the Settings page')
    }
    // typed and added on the page itself
    await inPage(t, priv, `(() => { const f = document.querySelector('input[placeholder="example.com"]'); f.focus(); return document.execCommand('insertText', false, '${host('set-private')}') })()`)
    await inPage(t, priv, `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Allow'); b.click(); return true })()`)
    const listed = async (w) => (await inPage(t, w, settingsHosts)).join('|')
    await until(async () => (await listed(priv)).includes(host('set-private')), 'the site on the private window\'s page')
    assert.ok((await listed(priv)).includes(host('set-control')), 'the saved site on the private window\'s page')
    assert.ok((await listed(regular)).includes(host('set-control')), 'the saved site on the regular window\'s page')
    assert.ok(!(await listed(regular)).includes(host('set-private')), 'the private site on the regular window\'s page')
    assert.deepEqual((await viewOf(t, regular)).ads, [host('set-control')], 'the regular window\'s view')
    // Remove takes a saved site out for the private window only
    await run(t, priv, 'settings.set', { adblockAllow: [host('set-private')] })
    assert.deepEqual((await viewOf(t, priv)).ads, [host('set-private')])
    assert.deepEqual((await viewOf(t, regular)).ads, [host('set-control')])
    await closeWindow(t, priv)
    await inNoFile(t, regular, dir, 'set-private')
    assert.deepEqual(stateFile(dir).settings.adblockAllow, [host('set-control')])
  } finally {
    await t.close()
  }
})

// ===================================================================================== A4
await part('A4 settings.reset in a private window leaves the saved list of sites ads are allowed on', async () => {
  const { t, dir, regular } = await start('a4')
  try {
    await run(t, regular, 'settings.set', { adblockAllow: [host('reset-saved')] })
    const priv = await newPrivate(t)
    await open(t, priv, at('reset-private'))
    await run(t, priv, 'siteSettings.setAdblock', { allow: true })
    assert.deepEqual((await viewOf(t, priv)).ads, [host('reset-saved'), host('reset-private')])
    assert.deepEqual((await run(t, priv, 'settings.reset')).adblockAllow, [], 'what the command answers')
    assert.deepEqual((await viewOf(t, priv)).ads, [], 'the private window\'s list')
    assert.deepEqual((await viewOf(t, regular)).ads, [host('reset-saved')], 'the regular window\'s list')
    for (const name of ['reset-private', 'reset-saved']) {
      await open(t, priv, at(name, '/again'))
      assert.equal(await adRan(t, priv), false, `${name} in the private window`)
    }
    await open(t, regular, at('reset-saved'))
    assert.equal(await adRan(t, regular), true, 'the saved site in the regular window')
    await closeWindow(t, priv)
    await inNoFile(t, regular, dir, 'reset-private')
    assert.deepEqual(stateFile(dir).settings.adblockAllow, [host('reset-saved')])
    await run(t, regular, 'settings.reset')
    assert.deepEqual((await viewOf(t, regular)).ads, [], 'after a reset in the regular window')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S1
const shown = (t, w) => inPage(t, w, `getComputedStyle(document.getElementById('target')).display !== 'none'`)
/** Hide an Element on This Page, with a click on the element */
async function pick(t, w) {
  const picking = run(t, w, 'style.pickElement')
  await until(() => inPage(t, w, `Boolean(document.getElementById('__swyr_picker'))`), 'the picker')
  const p = { x: 100, y: 60 }
  await hook(t, 'sendInputIn', w, 'page', [
    { type: 'mouseMove', ...p },
    { wait: 150 },
    { type: 'mouseDown', ...p, button: 'left', clickCount: 1 },
    { type: 'mouseUp', ...p, button: 'left', clickCount: 1 }
  ])
  assert.equal(await picking, '#target')
  await until(async () => !(await shown(t, w)), 'the element to go')
}
await part('S1 an element hidden in a private window is hidden there only, and is in no file', async () => {
  const { t, dir, regular } = await start('s1')
  try {
    await open(t, regular, at('hide-private', '/regular'))
    const priv = await newPrivate(t)
    await open(t, priv, at('hide-private'))
    await pick(t, priv)
    // another tab of that window, on the same site
    await open(t, priv, at('hide-private', '/second'))
    await until(async () => !(await shown(t, priv)), 'the element to go in a second tab')
    await sleep(500)
    assert.equal(await shown(t, regular), true, 'the element in the regular window')
    await open(t, regular, at('hide-private', '/regular-again'))
    await sleep(500)
    assert.equal(await shown(t, regular), true, 'the element in a new tab of the regular window')
    await closeWindow(t, priv)
    // the regular window was on the site itself, so its tabs, icons and history name it: what is looked for is a style
    await written(t, regular, dir)
    assert.deepEqual(stateFile(dir).styles, [], 'the saved styles')
    assert.deepEqual(filesWith(dir, '#target'), [], 'files that hold the selector')
    const next = await newPrivate(t)
    await open(t, next, at('hide-private', '/next'))
    await sleep(500)
    assert.equal(await shown(t, next), true, 'the element in the next private window')
    // and on a site no regular window was on, no file names it
    await open(t, next, at('hide-only'))
    await pick(t, next)
    await closeWindow(t, next)
    await inNoFile(t, regular, dir, 'hide-only')
  } finally {
    await t.close()
  }
})

// ===================================================================================== S2
await part('S2 styles made, installed or changed in a private window show in that window only', async () => {
  const { t, dir, regular } = await start('s2')
  try {
    const save = (css) => run(t, regular, 'style.save', { hostPattern: host('style-saved'), css })
    const [edited, off, gone] = [await save('#a{color:red}'), await save('#b{color:red}'), await save('#c{color:red}')]
    const saved = [edited, off, gone]
    const priv = await newPrivate(t)
    const made = await run(t, priv, 'style.save', { hostPattern: host('style-made'), css: '#rest{color:rgb(1,2,3)}' })
    const code = 'swyr-style:' + Buffer.from(JSON.stringify({ v: 1, hostPattern: host('style-installed'), css: '#rest{color:rgb(4,5,6)}' })).toString('base64url')
    await hook(t, 'styleImportAnswers', ['install'])
    const installed = await run(t, priv, 'style.import', { code })
    assert.equal(installed.hostPattern, host('style-installed'), JSON.stringify(installed))
    await run(t, priv, 'style.save', { id: edited.id, css: '#a{color:blue}' })
    assert.equal(await run(t, priv, 'style.toggle', { id: off.id }), false)
    assert.equal(await run(t, priv, 'style.delete', { id: gone.id }), true)
    assert.equal(await run(t, priv, 'style.delete', { id: gone.id }), false, 'deleted once')
    // in the page
    await open(t, priv, at('style-made'))
    await until(() => inPage(t, priv, `getComputedStyle(document.getElementById('rest')).color === 'rgb(1, 2, 3)'`), 'the style in the page')
    // the command behind swyr://styles, and the view the Library reads
    const want = [{ ...edited, css: '#a{color:blue}' }, { ...off, enabled: false }, made, installed]
    assert.deepEqual(await run(t, priv, 'style.list'), want)
    assert.deepEqual((await viewOf(t, priv)).styles, want)
    assert.deepEqual(await run(t, regular, 'style.list'), saved)
    assert.deepEqual((await viewOf(t, regular)).styles, saved)
    // the pages themselves
    const text = (w) => inPage(t, w, 'document.body.innerText')
    for (const w of [regular, priv]) {
      await run(t, w, 'library.open', { section: 'styles' })
      await until(() => inPage(t, w, `document.querySelectorAll('[data-library="styles"] [data-style]').length > 0`), 'the Library\'s styles')
    }
    assert.ok((await text(priv)).includes(host('style-made')), 'the Library of the private window')
    assert.ok(!(await text(regular)).includes(host('style-made')), 'the Library of the regular window')
    await run(t, priv, 'style.open')
    await until(async () => (await text(priv)).includes(host('style-installed')), 'swyr://styles in the private window')
    await run(t, regular, 'style.open')
    await until(async () => (await text(regular)).includes(host('style-saved')), 'swyr://styles in the regular window')
    assert.ok(!(await text(regular)).includes(host('style-installed')), 'swyr://styles in the regular window')
    // one made there is deleted there
    assert.equal(await run(t, priv, 'style.delete', { id: made.id }), true)
    assert.ok(!(await run(t, priv, 'style.list')).some((s) => s.id === made.id))
    await closeWindow(t, priv)
    await inNoFile(t, regular, dir, 'style-made')
    await inNoFile(t, regular, dir, 'style-installed')
    assert.deepEqual(stateFile(dir).styles, saved, 'the saved styles')
  } finally {
    await t.close()
  }
})

// ===================================================================================== P1
await part('P1 answers set in a private window that shows no page are in no file', async () => {
  const { t, dir, regular } = await start('p1')
  try {
    const priv = await newPrivate(t)
    const window_ = async () => (await t.state()).windows.find((w) => w.id === priv)
    while ((await window_()).activeItemId) {
      const { activeItemId } = await window_()
      await run(t, priv, 'tab.close', { id: activeItemId })
      await until(async () => (await window_()).activeItemId !== activeItemId, 'the tab to close')
    }
    const origin = `https://${host('perm-private')}`
    assert.deepEqual(await run(t, priv, 'siteSettings.setPermission', { origin, permission: 'camera', value: 'allow' }), { camera: 'allow' })
    assert.deepEqual(await run(t, priv, 'siteSettings.setAppLink', { origin, scheme: 'mailto', value: 'allow' }), { mailto: 'allow' })
    const { settings } = await t.state()
    assert.ok(!JSON.stringify([settings.sitePermissions, settings.appLinks]).includes(host('perm-private')), 'the settings of regular windows')
    await closeWindow(t, priv)
    await inNoFile(t, regular, dir, 'perm-private')
  } finally {
    await t.close()
  }
})

// ===================================================================================== Z1
await part('Z1 Site Settings says that zoom goes by site', async () => {
  const { t, dir, regular } = await start('z1')
  try {
    const files = path.join(dir, 'pages')
    fs.mkdirSync(files)
    for (const n of ['one', 'two']) fs.writeFileSync(path.join(files, `${n}.html`), `<!doctype html><title>${n}</title><p id="rest">${n}</p>`)
    const priv = await newPrivate(t)
    const level = async (w) => (await run(t, w, 'siteSettings.info')).zoom
    const line = async (w) => {
      await run(t, w, 'siteSettings.open', { show: true })
      const text = await until(async () => /Zoomed for this \w+|Actual size/.exec(await hook(t, 'overlayEvalIn', w, 'document.body.innerText'))?.[0], 'the zoom line')
      await run(t, w, 'siteSettings.open', { show: false })
      return text
    }
    const first = await open(t, regular, at('zoomed', '/first'))
    await open(t, regular, at('zoomed', '/second'))
    await run(t, regular, 'zoom.in')
    assert.equal(await level(regular), 0.5)
    assert.equal(await line(regular), 'Zoomed for this site')
    await run(t, regular, 'tab.activate', { id: first })
    assert.equal(await level(regular), 0.5, 'the other tab on the site')
    // a private window has a zoom of its own for the site, which its tabs share
    const tab = await open(t, priv, at('zoomed', '/private'))
    assert.equal(await level(priv), 0, 'the site in a private window')
    await open(t, priv, at('zoomed', '/private-second'))
    await run(t, priv, 'zoom.out')
    assert.equal(await line(priv), 'Zoomed for this site')
    await run(t, priv, 'tab.activate', { id: tab })
    assert.equal(await level(priv), -0.5, 'the private window\'s other tab')
    assert.equal(await level(regular), 0.5, 'the regular window after it')
    // a local file is zoomed by itself
    const file = (n) => pathToFileURL(path.join(files, `${n}.html`)).href
    await open(t, regular, file('one'))
    await run(t, regular, 'zoom.in')
    assert.equal(await line(regular), 'Zoomed for this file')
    await open(t, regular, file('two'))
    assert.equal(await level(regular), 0, 'another file')
  } finally {
    await t.close()
  }
})

server.close()
if (failures.length) {
  console.log(`priv168: ${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('priv168: every part passed')
process.exit(0)
