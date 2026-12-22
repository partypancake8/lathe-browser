// What swyr itself adds to the work of a web page (BUGS rows 1400 to 1402), in one hidden launch with a temporary
// profile, local pages and a test filter list only.
//   S1  other apps cannot switch the accessibility tree of pages on: the engine's own switch is off and the tree is off
//   S2  VoiceOver or another macOS feature that reads the screen turns it on at once, and off again after it
//   S3  the setting "Let other apps read web pages" turns it on and off
//   S4  the blocker still hides by class, id and link: what is there at the start, what comes later, a class set later,
//       an element taken out and put back, and an ad that is in the page for moments only, which is hidden the next time it comes
//   S5  changes that bring nothing new ask main nothing, and many elements that come and go cost one question
//   S6  a page the lists exempt from general hiding, and one with the blocker off for its site, is not watched; one that
//       leaves such an address without a new document is
//   S7  each document gets the no-drag sheet once
// The scores themselves are measured by qa/find/speed.mjs, which is too slow and too load-sensitive for npm test.
// SPEED40_ONLY=S1,S2 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('speed40', 4)
const only = (process.env.SPEED40_ONLY ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  console.log('--', id, label)
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 8).join('\n    '))
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><p>A plain local test page.</p>
<div class="ad-first">first</div><div id="later" class="plain">later</div><div id="host"></div>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const dir = tmpDir('swyr-speed40-')
process.env.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')
fs.writeFileSync(
  process.env.SWYR_ADBLOCK_FILTERS,
  ['##.ad-first', '##.ad-late', '##.ad-toggled', '##.ad-back', '###ad-by-id', '##a[href^="https://ads.example/"]', '@@||localhost^$generichide', '##.ad-glimpse', '@@||127.0.0.1^*/quiet$generichide'].join('\n') + '\n'
)

const t = await launch({})
/** open a page in a new tab and run code in the active tab */
const page = (js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
async function open(url, title) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading, title)
  await sleep(1500)
}
async function until(js, label) {
  for (let i = 0; i < 40; i++) {
    if (await page(js)) return
    await sleep(150)
  }
  assert.fail(`${label}: ${js}`)
}
const hidden = (sel) => `getComputedStyle(document.querySelector(${JSON.stringify(sel)})).display === 'none'`
/** how often a page asked main for hiding rules since the last call */
const asked = () => t.app.evaluate(() => {
  const n = globalThis.__asked
  globalThis.__asked = 0
  return n
})

try {
  await t.waitFor((s) => s.windows?.length, 'the window')
  await t.app.evaluate(({ app, ipcMain }) => {
    globalThis.__asked = 0
    const channel = '@ghostery/adblocker/inject-cosmetic-filters'
    const fn = ipcMain._invokeHandlers.get(channel)
    ipcMain._invokeHandlers.set(channel, (...a) => (globalThis.__asked++, fn(...a)))
    globalThis.__sheets = []
    app.on('web-contents-created', (_e, wc) => {
      const insert = wc.insertCSS
      wc.insertCSS = function (css, o) {
        if (css.includes('app-region')) globalThis.__sheets.push(this.getURL())
        return insert.call(this, css, o)
      }
    })
  })
  const features = () => t.app.evaluate(({ app }) => app.getAccessibilitySupportFeatures())
  const assistive = (s) => t.app.evaluate((_e, v) => globalThis.__swyrAssistive(v), s)

  await part('S1', 'other apps cannot switch the accessibility tree on', async () => {
    assert.equal(await t.app.evaluate(({ app }) => app.commandLine.hasSwitch('disable-platform-accessibility-integration')), true)
    assert.deepEqual(await features(), [])
  })
  await part('S2', 'VoiceOver and the other macOS features turn it on, and off again', async () => {
    const reader = await assistive({ reader: true, other: false })
    for (const f of ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties', 'screenReader']) assert.ok(reader.includes(f), `${f} with a screen reader: ${reader}`)
    const other = await assistive({ reader: false, other: true })
    assert.ok(other.includes('webContents') && other.includes('extendedProperties') && !other.includes('screenReader'), String(other))
    assert.deepEqual(await assistive({ reader: false, other: false }), [])
  })
  await part('S3', 'the setting turns it on and off', async () => {
    await t.dispatch('settings.set', { appsReadPages: true })
    assert.ok((await features()).includes('webContents'))
    await t.dispatch('settings.set', { appsReadPages: false })
    assert.deepEqual(await features(), [])
  })

  await open(`http://127.0.0.1:${port}/watched`, 'watched')
  await part('S4', 'hiding by class, id and link, now and later', async () => {
    await until(hidden('.ad-first'), 'there at the start')
    await page(`(() => {
      const host = document.getElementById('host')
      host.innerHTML = '<section><div class="box ad-late">a</div><div id="ad-by-id">b</div><p><a href="https://ads.example/x">c</a></p><i class="fine">d</i></section>'
      document.getElementById('later').classList.add('ad-toggled')
      return true
    })()`)
    for (const s of ['.ad-late', '#ad-by-id', 'a[href]', '#later']) await until(hidden(s), 'added later')
    assert.equal(await page(hidden('.fine')), false, 'nothing else is hidden')
    // taken out before it was read, put back afterwards
    await page(`(() => { const d = globalThis.back = document.createElement('div'); d.className = 'ad-back'; document.body.append(d); d.remove(); return true })()`)
    await sleep(1500)
    await page(`(() => { document.body.append(globalThis.back); return true })()`)
    await until(hidden('.ad-back'), 'put back')
    // an ad that is never in the page when it is idle: each time a new element, gone within the same step
    await page(`(() => { for (let i = 0; i < 3; i++) { const d = document.createElement('div'); d.innerHTML = '<p class="ad-glimpse">e</p>'; document.body.append(d); d.remove() } return true })()`)
    await sleep(1500)
    assert.equal(await page(`(() => { const d = document.createElement('p'); d.className = 'ad-glimpse'; document.body.append(d); const h = getComputedStyle(d).display === 'none'; d.remove(); return h })()`), true, 'hidden at once the next time')
  })
  await part('S5', 'changes that bring nothing new ask main nothing', async () => {
    await sleep(1500)
    await asked()
    await page(`(() => {
      for (let i = 0; i < 50; i++) document.getElementById('later').classList.toggle('plain')
      for (let i = 0; i < 300; i++) { const d = document.createElement('div'); d.className = 'plain'; document.body.append(d); d.remove() }
      return true
    })()`)
    await sleep(2500)
    assert.equal(await asked(), 0)
    await page(`(() => {
      for (let i = 0; i < 300; i++) { const d = document.createElement('div'); d.id = 'gone-' + i; d.className = 'gone-' + i; document.body.append(d); d.remove() }
      return true
    })()`)
    await sleep(2500)
    const n = await asked()
    assert.ok(n >= 1 && n <= 6, `${n} questions for 300 elements`)
  })
  await part('S6', 'pages without general hiding rules are not watched', async () => {
    const add = `(() => { const d = document.createElement('div'); d.className = 'brand-new-' + Date.now(); document.body.append(d); return true })()`
    await page(add)
    await sleep(2500)
    assert.equal(await asked(), 1, 'a watched page asks about a new class')
    await open(`http://localhost:${port}/exempt`, 'exempt')
    await asked()
    await page(add)
    await sleep(2500)
    assert.equal(await asked(), 0, 'exempt by the lists')
    assert.equal(await page(hidden('.ad-first')), false)
    await open(`http://127.0.0.1:${port}/quiet`, 'quiet')
    assert.equal(await page(hidden('.ad-first')), false, 'exempt by the lists for this address')
    await page(`(() => { history.pushState(1, '', '/loud'); return true })()`)
    await until(hidden('.ad-first'), 'the new address is not exempt')
    await page(`(() => { document.getElementById('later').classList.add('ad-toggled'); return true })()`)
    await until(hidden('#later'), 'and is watched')
    await t.dispatch('settings.set', { adblockAllow: ['127.0.0.1'] })
    await open(`http://127.0.0.1:${port}/allowed`, 'allowed')
    await asked()
    await page(add)
    await sleep(2500)
    assert.equal(await asked(), 0, 'the blocker is off for the site')
    await t.dispatch('settings.set', { adblockAllow: [] })
  })
  await part('S7', 'one no-drag sheet per document', async () => {
    const sheets = () => t.app.evaluate((_e, part) => globalThis.__sheets.filter((u) => u.includes(part)).length, '/sheet')
    await open(`http://127.0.0.1:${port}/sheet`, 'sheet')
    assert.equal(await sheets(), 1)
    await page('(() => { setTimeout(() => location.reload(), 0); return true })()')
    await sleep(2500)
    assert.equal(await sheets(), 2, 'a reload is a new document')
    assert.equal(await page(`getComputedStyle(document.body).getPropertyValue('app-region')`), 'no-drag')
  })
} catch (err) {
  failed.push('run')
  console.log('FAIL run', err?.stack ?? err)
} finally {
  await t.close()
  server.close()
}
console.log(failed.length ? `speed40: FAILED ${failed.join(', ')}` : 'speed40: all passed')
process.exit(failed.length ? 1 : 0)
