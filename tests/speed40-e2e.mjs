// What swyr itself adds to the work of a web page (BUGS rows 1400 to 1402), in hidden launches with a temporary
// profile, local pages and a test filter list only. No assistive feature of the Mac is started or looked at.
//   S1  another app asks for the accessibility tree the way such apps do: the tree stays off, and that app cannot read
//       the text of a web page
//   S2  VoiceOver or another macOS feature that reads the screen turns it on at once, another app can then read the
//       text of the page through the accessibility API, and it goes off again after it
//   S3  the setting "Let other apps read web pages" does the same, from Settings and from the swyr menu
//   S8  every macOS feature that needs the tree is found while swyr runs, by stand-ins for the tools that are asked;
//       a change during a check is not lost; an answer that is refused changes nothing
//   S9  at launch: a feature that is on, or settings that cannot be read, leave the engine's own switch as it was, so
//       another app's request works; settings that say nothing do not. Unreadable settings never turn the tree on
//   S15 at launch, a tool that does not answer in time does not lose what the others say
//   S4  the blocker still hides by class, id and link: what is there at the start, what comes later, a class set later,
//       an element taken out and put back, and an ad that is in the page for moments only, which is hidden the next time it comes
//   S5  changes that bring nothing new ask main nothing, and many elements that come and go cost one question
//   S6  a page the lists exempt from general hiding, and one with the blocker off for its site, is not watched; one that
//       leaves such an address without a new document is
//   S7  each new document gets the no-drag sheet
//   S10 a page of which html or body has a class with a general hiding rule stays visible
//   S11 with 25000 ids, classes or links, more than are remembered, reading the page again is quick and inserts no rule
//       a second time
//   S12 a page that never has enough idle time is still read: an ad added after more work than fits is hidden in time
//   S13 a class html shares with another element: the general rule hides both, and so the page
//   S14 the record of rules a document has is never the one of the document before it, also where the frame keeps its id
//       (a javascript: address does, a reload does not). A document the blocker was off for, or whose site was allowed,
//       gets the general rules for its names once that ends and its address changes
//   S16 names a page sent while main refused them (its address was too long, or the blocker was off or its site allowed)
//       are sent again without a reload: when the address changes, when the page changes, and when it is shown again.
//       A name that first comes after a page without names shortened its long hash is hidden too
//   S17 a page that makes many focus events while its names are refused causes few questions, a question after a refusal
//       carries a part of the names, and all of them are sent once main takes them
// The scores themselves are measured by qa/find/speed.mjs, which is too slow and too load-sensitive for npm test.
// SPEED40_ONLY=S1,S2 runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('speed40', 6)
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
  res.end(`<!doctype html>${req.url === '/shared' ? '<html class="ad-first">' : req.url === '/rooted' ? '<html class="ad-root"><body class="ad-root" id="ad-root-id">' : ''}<title>${req.url.slice(1)}</title><p>A plain local test page.</p>
${req.url === '/bare' ? '' : '<div class="ad-first">first</div><div id="later" class="plain">later</div><div id="host"></div>'}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const dir = tmpDir('swyr-speed40-')
process.env.SWYR_ADBLOCK_FILTERS = path.join(dir, 'filters.txt')
fs.writeFileSync(
  process.env.SWYR_ADBLOCK_FILTERS,
  ['##.ad-first', '##.ad-late', '##.ad-toggled', '##.ad-back', '###ad-by-id', '##a[href^="https://ads.example/"]', '@@||localhost^$generichide', '##.ad-glimpse', '##.ad-root', '###ad-root-id', '##.ad-busy', '##.lot-class-10', '##.lot-class-24000', '###lot-id-10', '###lot-id-24000', '@@||127.0.0.1^*/quiet$generichide'].join('\n') + '\n'
)

/** another process that uses the accessibility API on a swyr this test started (tests/fixtures/ax-client.swift) */
const client = path.join(dir, 'ax-client')
execFileSync('swiftc', ['-O', '-o', client, fileURLToPath(new URL('./fixtures/ax-client.swift', import.meta.url))])
const TEXT = 'the quartz zebra reads this sentence'
const pidOf = (t) => t.app.evaluate(() => process.pid)
async function ask(t) {
  let code
  // -25204: the app was too busy to answer
  for (let i = 0; i < 10 && (code === undefined || code === '-25204'); i++) code = execFileSync(client, [String(await pidOf(t)), 'ask'], { encoding: 'utf8' }).trim()
  assert.notEqual(code, '-25211', 'this terminal may not use accessibility (System Settings, Privacy & Security, Accessibility)')
  // the engine acts on such a request two seconds later (S9 shows it has by then)
  await sleep(5000)
  return code
}
/** what that process can read of the web page */
async function readsPage(t) {
  await sleep(1000)
  const [code, ...text] = execFileSync(client, [String(await pidOf(t)), 'read', 'readable'], { encoding: 'utf8' }).trim().split('\n')
  assert.equal(code, '0', 'the app answers')
  return text.join(' ')
}
/** the page is in a hidden window of its own inside swyr: the engine keeps no tree for a tab whose window was never on screen */
const openReadable = (t) => t.app.evaluate(async ({ BrowserWindow }, text) => {
  const w = new BrowserWindow({ show: false, width: 800, height: 600 })
  await w.loadURL('data:text/html,' + encodeURIComponent(`<title>readable</title><h1>${text}</h1>`))
}, TEXT)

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
    globalThis.__hides = []
    app.on('web-contents-created', (_e, wc) => {
      const insert = wc.insertCSS
      wc.insertCSS = function (css, o) {
        if (css.includes('app-region')) globalThis.__sheets.push(this.getURL())
        else globalThis.__hides.push(css)
        return insert.call(this, css, o)
      }
    })
  })
  const features = () => t.app.evaluate(({ app }) => app.getAccessibilitySupportFeatures())
  const assistive = (s) => t.app.evaluate((_e, v) => globalThis.__swyrAssistive(v), s)

  await openReadable(t)
  await part('S1', 'other apps cannot switch the accessibility tree on', async () => {
    assert.equal(await t.app.evaluate(({ app }) => app.commandLine.hasSwitch('disable-platform-accessibility-integration')), true)
    assert.deepEqual(await features(), [])
    assert.equal(await ask(t), '0', 'the request was taken')
    assert.deepEqual(await features(), [], 'after the request')
    assert.equal(await readsPage(t), '', 'the page after the request')
  })
  await part('S2', 'VoiceOver and the other macOS features turn it on, and off again', async () => {
    const reader = await assistive({ reader: true, other: false })
    for (const f of ['nativeAPIs', 'webContents', 'inlineTextBoxes', 'extendedProperties', 'screenReader']) assert.ok(reader.includes(f), `${f} with a screen reader: ${reader}`)
    assert.equal(await readsPage(t), TEXT, 'the page with a screen reader')
    const other = await assistive({ reader: false, other: true })
    assert.ok(other.includes('webContents') && other.includes('extendedProperties') && !other.includes('screenReader'), String(other))
    assert.equal(await readsPage(t), TEXT, 'the page with another feature')
    assert.deepEqual(await assistive({ reader: false, other: false }), [])
    assert.equal(await readsPage(t), '', 'the page after them')
  })
  await part('S3', 'the setting turns it on and off, from the menu too', async () => {
    await t.dispatch('settings.set', { appsReadPages: true })
    assert.ok((await features()).includes('webContents'))
    assert.equal(await readsPage(t), TEXT)
    // a person who depends on it could not read the page they reset the settings on
    await t.dispatch('settings.reset')
    assert.equal((await t.state()).settings.appsReadPages, true, 'Reset settings leaves it alone')
    assert.ok((await features()).includes('webContents'))
    await t.dispatch('settings.set', { appsReadPages: false })
    assert.deepEqual(await features(), [])
    const item = (click) => t.app.evaluate(({ Menu }, click) => {
      const i = Menu.getApplicationMenu().items[0].submenu.items.find((x) => x.label === 'Let Other Apps Read Web Pages')
      if (click) i.click()
      return { type: i.type, checked: i.checked, enabled: i.enabled }
    }, click)
    assert.deepEqual(await item(false), { type: 'checkbox', checked: false, enabled: true })
    await item(true)
    await sleep(500)
    assert.equal((await item(false)).checked, true)
    assert.ok((await features()).includes('webContents'), 'on from the menu')
    await item(true)
    await sleep(500)
    assert.equal((await item(false)).checked, false)
    assert.deepEqual(await features(), [], 'off from the menu')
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
  await part('S7', 'a no-drag sheet in every document', async () => {
    const sheets = () => t.app.evaluate((_e, part) => globalThis.__sheets.filter((u) => u.includes(part)).length, '/sheet')
    await open(`http://127.0.0.1:${port}/sheet`, 'sheet')
    const first = await sheets()
    assert.ok(first >= 1)
    await page('(() => { setTimeout(() => location.reload(), 0); return true })()')
    await sleep(2500)
    assert.ok((await sheets()) > first, 'a reload is a new document')
    assert.equal(await page(`getComputedStyle(document.body).getPropertyValue('app-region')`), 'no-drag')
  })
  await part('S10', 'html and body are never hidden', async () => {
    await open(`http://127.0.0.1:${port}/rooted`, 'rooted')
    const shown = `[document.documentElement, document.body].every((e) => e.classList.contains('ad-root') && getComputedStyle(e).display !== 'none')`
    assert.equal(await page(shown), true, 'their classes at the start')
    await page(`(() => { for (const e of [document.documentElement, document.body]) { e.className = ''; e.className = 'ad-root x' } return true })()`)
    await sleep(2000)
    assert.equal(await page(shown), true, 'their classes set later')
    await page(`(() => { document.getElementById('later').className = 'ad-toggled'; return true })()`)
    await until(hidden('#later'), 'the page is watched')
  })
  await part('S11', 'a page with more names than are remembered', async () => {
    const LOTS = 25_000
    for (const kind of ['id', 'class', 'href']) {
      await open(`http://127.0.0.1:${port}/lots-${kind}`, `lots-${kind}`)
      await page(`(() => { let h = ''; for (let i = 0; i < ${LOTS}; i++) h += '<i ${kind}="lot-${kind}-' + i + '"></i>'; const host = document.getElementById('host'); host.hidden = true; host.innerHTML = h; return true })()`)
      await sleep(3000)
      assert.ok((await asked()) >= 1, `${kind}: they were read`)
      const inserted = () => t.app.evaluate((_e, part) => globalThis.__hides.filter((css) => css.includes(part)).length, `lot-${kind}-`)
      const first = await inserted()
      // the filter list has a rule for one that is remembered and for one that is not
      if (kind !== 'href') assert.ok(first >= 1, `${kind}: their rules came in`)
      // every element is touched, so the whole page is read again; the longest time the page could do nothing else
      const longest = await page(`new Promise((done) => {
        for (const e of document.getElementById('host').children) e.setAttribute('${kind}', e.getAttribute('${kind}'))
        let last = performance.now(), most = 0
        const end = last + 3000
        const tick = () => { const now = performance.now(); most = Math.max(most, now - last); last = now; now < end ? setTimeout(tick, 0) : done(most) }
        setTimeout(tick, 0)
      })`)
      console.log(`   ${kind}: a second read of ${LOTS} held the page for ${Math.round(longest)} ms, ${first} sheets before, ${await inserted()} after`)
      assert.ok(longest < 500, `${kind}: ${longest} ms`)
      const again = await asked()
      assert.ok(again >= 1 && again <= 3, `${kind}: those that are not remembered were asked again, in ${again} questions`)
      assert.equal(await inserted(), first, `${kind}: no rule goes in twice`)
      if (kind !== 'class') continue
      await page(`(() => { const d = document.createElement('p'); d.className = 'ad-toggled past'; document.body.append(d); return true })()`)
      await until(hidden('.past'), 'a new class on a full page')
    }
  })
  await part('S13', 'html and another element share a class', async () => {
    // what happens, not what one would wish for: the element brings the rule in, and the rule is for html too
    await open(`http://127.0.0.1:${port}/shared`, 'shared')
    await until(hidden('.ad-first'), 'the element')
    assert.equal(await page(hidden('html')), true)
  })
  await part('S14', 'a document never goes without rules because the one before it had them', async () => {
    const frame = () => t.app.evaluate(({ webContents }, part) => {
      const f = webContents.getAllWebContents().find((w) => w.getURL().includes(part)).mainFrame
      return `${f.processId}:${f.routingId}`
    }, '/again')
    const reload = async () => {
      await page('(() => { globalThis.old = true; setTimeout(() => location.reload(), 0); return true })()')
      await until('globalThis.old === undefined && document.readyState === "complete"', 'the reload')
      await sleep(800)
    }
    // a new document in the same frame, which keeps its id
    const rewrite = async () => {
      await page(`(() => { globalThis.old = true; setTimeout(() => { location.href = 'javascript:' + encodeURIComponent(JSON.stringify('<title>again</title><div class="ad-first">first</div>')) }, 0); return true })()`)
      await until('globalThis.old === undefined && document.querySelector(".ad-first") !== null', 'the document of the javascript: address')
      await sleep(800)
    }
    // an address without a rule of its own for .ad-first: the page's names bring it in
    const refusals = {
      'the blocker off, then on': [{ adblock: false }, { adblock: true }, reload],
      'the site allowed, then not': [{ adblockAllow: ['127.0.0.1'] }, { adblockAllow: [] }, reload],
      'the blocker off, then on, in one frame': [{ adblock: false }, { adblock: true }, rewrite],
      'the site allowed, then not, in one frame': [{ adblockAllow: ['127.0.0.1'] }, { adblockAllow: [] }, rewrite]
    }
    for (const [label, [refuse, allow, renew]] of Object.entries(refusals)) {
      await open(`http://127.0.0.1:${port}/again`, 'again')
      await until(hidden('.ad-first'), `${label}: the first document`)
      const before = await frame()
      await t.dispatch('settings.set', refuse)
      await renew()
      assert.equal(await page(hidden('.ad-first')), false, `${label}: refused`)
      assert.equal(before === (await frame()), renew === rewrite, `${label}: whether the frame kept its id`)
      await t.dispatch('settings.set', allow)
      // the page script of a document the blocker was off for starts to watch when the address changes
      await page(`(() => { history.pushState(1, '', '/again?2'); return true })()`)
      await until(hidden('.ad-first'), `${label}: the second document`)
    }
  })
  await part('S16', 'names that were refused are sent again', async () => {
    const add = (c) => page(`(() => { const d = document.createElement('p'); d.className = '${c}'; document.body.append(d); return true })()`)
    const moveOn = {
      'the address changes': () => page(`(() => { history.pushState(1, '', '/refused?' + Math.random()); return true })()`),
      'the page changes': () => add('plain'),
      'the page is shown again': () => page(`(() => { document.dispatchEvent(new Event('visibilitychange')); return true })()`),
      'the page gets the focus': () => page(`(() => { dispatchEvent(new Event('focus')); return true })()`)
    }
    // an address that is too long, which the page then shortens
    await open(`http://127.0.0.1:${port}/again`, 'again')
    await page(`(() => { setTimeout(() => location.assign('/again?' + 'x'.repeat(9000)), 0); return true })()`)
    await until('location.search.length > 9000 && document.readyState === "complete"', 'the long address')
    await sleep(800)
    assert.equal(await page(hidden('.ad-first')), false, 'a long address is refused')
    await page(`(() => { history.replaceState(1, '', '/again'); return true })()`)
    await until(hidden('.ad-first'), 'a name it was refused for')
    await add('ad-late')
    await until(hidden('.ad-late'), 'a name that comes later')
    // a page without any names, whose address is too long because of its hash
    await open(`http://127.0.0.1:${port}/bare#${'x'.repeat(9000)}`, 'bare')
    assert.equal(await page('location.hash.length > 9000 && !document.querySelector("[id],[class],[href]")'), true, 'a long hash and no names')
    await page(`(() => { history.replaceState(1, '', '/bare'); return true })()`)
    await add('ad-late')
    await until(hidden('.ad-late'), 'the first name of a page whose long hash is gone')
    // a watched page that sends a name while the blocker is off, or its site allowed
    const settings = { 'the blocker off': [{ adblock: false }, { adblock: true }], 'the site allowed': [{ adblockAllow: ['127.0.0.1'] }, { adblockAllow: [] }] }
    for (const [how, [refuse, allow]] of Object.entries(settings)) {
      for (const [when, move] of Object.entries(moveOn)) {
        const label = `${how}, then ${when}`
        await open(`http://127.0.0.1:${port}/refused`, 'refused')
        await until(hidden('.ad-first'), `${label}: the page is watched`)
        await t.dispatch('settings.set', refuse)
        await add('ad-late')
        await sleep(2000)
        assert.equal(await page(hidden('.ad-late')), false, `${label}: refused`)
        await t.dispatch('settings.set', allow)
        await move()
        await until(hidden('.ad-late'), label)
      }
    }
  })
  await part('S17', 'a page cannot make the script ask main without a limit', async () => {
    await t.app.evaluate(({ ipcMain }) => {
      globalThis.__msgs = []
      for (const channel of ['@ghostery/adblocker/inject-cosmetic-filters', '@ghostery/adblocker/is-mutation-observer-enabled']) {
        const fn = ipcMain._invokeHandlers.get(channel)
        ipcMain._invokeHandlers.set(channel, (...a) => {
          const m = { question: channel.endsWith('enabled'), classes: a[2]?.classes ?? [], taken: false }
          globalThis.__msgs.push(m)
          const answer = fn(...a)
          void Promise.resolve(answer).then((v) => (m.taken = v === true), () => undefined)
          return answer
        })
      }
    })
    const msgs = () => t.app.evaluate(() => globalThis.__msgs.splice(0))
    /** the number of classes in each message */
    const counts = async () => (await msgs()).map((m) => m.classes.length)
    // 100 events at once, then 100 more in half a second
    const burst = () => page(`new Promise((done) => {
      const fire = () => { dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')) }
      for (let i = 0; i < 50; i++) fire()
      let n = 0
      const more = setInterval(() => { fire(); if (++n === 50) { clearInterval(more); done(true) } }, 10)
    })`)
    // names refused for a long address, 3000 classes with the one that has a rule last
    await open(`http://127.0.0.1:${port}/again`, 'again')
    await msgs()
    await page(`(() => { history.replaceState(1, '', '/again?' + 'x'.repeat(9000)); let h = ''; for (let i = 0; i < 3000; i++) h += '<i class="part-' + i + '"></i>'; document.getElementById('host').innerHTML = h + '<b class="ad-late">x</b>'; return true })()`)
    await sleep(2500)
    // The script reads new elements in idle time and sends what it has read when an idle period ends: all names in one
    // message, or in a few when an idle period is short. A message of names that were all sent before repeats refused ones
    const sent = await msgs()
    const named = new Set()
    const first = []
    const repeats = []
    for (const m of sent.filter((x) => !x.question)) {
      ;(m.classes.some((c) => !named.has(c)) ? first : repeats).push(m)
      for (const c of m.classes) named.add(c)
    }
    const questions = sent.filter((m) => m.question).length
    const sizes = (list) => list.map((m) => m.classes.length).join('+') || 'none'
    console.log(`   names sent: ${sizes(first)}, sent again: ${sizes(repeats)}, questions: ${questions}`)
    const missing = [...Array.from({ length: 3000 }, (_, i) => `part-${i}`), 'ad-late'].filter((c) => !named.has(c))
    assert.equal(missing.length, 0, `names that were not sent: ${missing.slice(0, 5)}`)
    assert.equal(first.reduce((n, m) => n + m.classes.length, 0), 3001, 'the messages with new names hold each name once, and no other')
    // with timers that cut every idle period to 1 or 2 ms there were 4 at most
    assert.ok(first.length <= 8, `${first.length} messages with new names for one change`)
    // a question a second at most, and after each at most one part of the refused names
    assert.ok(questions <= 3 && repeats.length <= questions, `${questions} questions and ${repeats.length} repeats without an event`)
    assert.ok(repeats.every((m) => m.classes.length <= 1000), `sent again: ${sizes(repeats)}`)
    assert.ok([...first, ...repeats].every((m) => !m.taken), 'main refused the names')
    assert.equal(await page(hidden('.ad-late')), false, 'the ad stays visible while its name is refused')
    await burst()
    await sleep(2500)
    const long = await counts()
    console.log(`   long address: ${long.length} messages, classes in each: ${long.slice(0, 8)}`)
    assert.ok(long.length >= 2 && long.length <= 6, `${long.length} messages for 200 events`)
    assert.ok(Math.max(...long) <= 1000, `${Math.max(...long)} classes in one message`)
    assert.equal(await page(hidden('.ad-late')), false, 'refused')
    await page(`(() => { history.replaceState(1, '', '/again'); return true })()`)
    await until(hidden('.ad-late'), 'every part is sent once the address is short')
    // the blocker turned on right after a question: the event inside the limit still counts
    await open(`http://127.0.0.1:${port}/refused`, 'refused')
    await until(hidden('.ad-first'), 'the page is watched')
    await t.dispatch('settings.set', { adblock: false })
    await page(`(() => { const d = document.createElement('p'); d.className = 'ad-late'; document.body.append(d); return true })()`)
    await sleep(2500)
    await msgs()
    await burst()
    await t.dispatch('settings.set', { adblock: true })
    await page(`(() => { dispatchEvent(new Event('focus')); return true })()`)
    await until(hidden('.ad-late'), 'the names after the burst')
    const off = await counts()
    console.log(`   blocker off, then on: ${off.length} messages`)
    assert.ok(off.length <= 6, `${off.length} messages for 201 events`)
  })
} catch (err) {
  failed.push('run')
  console.log('FAIL run', err?.stack ?? err)
} finally {
  await t.close()
  server.close()
}

await part('S12', 'a page that never has enough idle time is still read', async () => {
  // idle time only comes in whole frames where pages paint: they do so off screen, the window stays hidden
  process.env.SWYR_TEST_VISIBLE_PAGES = '1'
  const busy = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html')
    // every frame: more new elements than its idle rest is enough for, and work until shortly before the next one
    res.end(`<!doctype html><title>busy</title><div id="heap" hidden></div><p id="ad">x</p><script>
      let n = 0
      globalThis.took = 0
      const work = () => {
        const t0 = performance.now()
        for (let i = 0; i < 6; i++) {
          const d = document.createElement('div')
          let h = ''
          for (let j = 0; j < 1000; j++) h += '<i class="w' + (n++ % 15000) + ' w' + j + '"></i>'
          d.innerHTML = h
          heap.append(d)
        }
        while (performance.now() - t0 < 14);
        if (!globalThis.stopped) requestAnimationFrame(work)
      }
      requestAnimationFrame(work)
      setTimeout(() => {
        const t0 = performance.now()
        ad.className = 'ad-busy'
        const look = () => {
          if (getComputedStyle(ad).display === 'none') globalThis.took = performance.now() - t0
          else if (performance.now() - t0 < 8000) return void setTimeout(look, 20)
          else globalThis.took = -1
          globalThis.stopped = true
        }
        look()
      }, 2000)
    </script>`)
  })
  await new Promise((r) => busy.listen(0, '127.0.0.1', r))
  const u = await launch({})
  delete process.env.SWYR_TEST_VISIBLE_PAGES
  try {
    await u.waitFor((s) => s.windows?.length, 'the window')
    await u.dispatch('tab.new', { url: `http://127.0.0.1:${busy.address().port}/busy` })
    let took = 0
    for (let i = 0; i < 100 && !took; i++) {
      await sleep(200)
      took = await u.app.evaluate(() => globalThis.__swyr.evalInActiveTab('globalThis.took')).catch(() => 0)
    }
    console.log(`   hidden after ${Math.round(took)} ms`)
    // a second at most until it is read, then the answer of main
    assert.ok(took > 0 && took < 2500, `the ad was hidden after ${took} ms`)
  } finally {
    await u.close()
    busy.close()
  }
})

// stand-ins for the two tools swyr asks: each prints a file of this folder and notes when it ran
const tools = path.join(dir, 'tools')
fs.mkdirSync(tools)
const UA = 'com.apple.universalaccess'
const AX = 'com.apple.Accessibility'
const SPEECH = 'com.apple.speech.synthesis.general.prefs'
const set = (domain, keys) => fs.writeFileSync(path.join(tools, domain), `{\n    alwaysThere = 1;\n${Object.entries(keys).map(([k, v]) => `    ${k} = ${v};\n`).join('')}    nested =     {\n        voiceOverOnOffKey = 1;\n    };\n}\n`)
const nothing = () => {
  set(UA, { voiceOverOnOffKey: 0, hoverTextEnabled: 0 })
  set(AX, { VoiceOverTouchEnabled: 0, CommandAndControlEnabled: 0 })
  // this one is not there on a Mac where nothing was set in it
  fs.rmSync(path.join(tools, SPEECH), { force: true })
  fs.writeFileSync(path.join(tools, 'code'), '0')
  fs.writeFileSync(path.join(tools, 'processes'), '')
  fs.writeFileSync(path.join(tools, 'pgrepcode'), '')
  fs.writeFileSync(path.join(tools, 'slow'), '0')
}
fs.writeFileSync(path.join(tools, 'defaults'), `#!/bin/sh
cd "${tools}"
c=$(cat code); s=$(cat slow)
[ -e "slow-$2" ] && s=6
[ -e "$2" ] || { echo "Domain $2 does not exist" >&2; exit 1; }
text=$(cat "$2")
echo "start $2" >> log
[ "$s" = 0 ] || sleep "$s"
echo "end $2" >> log
[ "$c" = 0 ] && echo "$text"
exit $c
`, { mode: 0o755 })
fs.writeFileSync(path.join(tools, 'pgrep'), `#!/bin/sh
cd "${tools}"
[ "$1" = -lx ] || exit 2
[ -s pgrepcode ] && exit $(cat pgrepcode)
[ -s processes ] || exit 1
cat processes
`, { mode: 0o755 })
async function withTools(fn) {
  process.env.SWYR_TEST_ASSISTIVE_TOOLS = tools
  const u = await launch({})
  delete process.env.SWYR_TEST_ASSISTIVE_TOOLS
  try {
    await u.waitFor((s) => s.windows?.length, 'the window')
    await fn(u, {
      limited: () => u.app.evaluate(({ app }) => app.commandLine.hasSwitch('disable-platform-accessibility-integration')),
      features: () => u.app.evaluate(({ app }) => app.getAccessibilitySupportFeatures()),
      // as when swyr comes to the front
      look: () => u.app.evaluate(({ app }) => void app.emit('did-become-active'))
    })
  } finally {
    await u.close()
  }
}

await part('S8', 'every macOS feature is found while swyr runs', async () => {
  nothing()
  await withTools(async (u, { features, look }) => {
    const settles = async (on, label, ms = 4000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if ((await features()).includes('webContents') === on) return
      assert.fail(`${label}: ${on ? 'not turned on' : 'still on'}`)
    }
    await settles(false, 'nothing set')
    const keys = {
      [UA]: ['voiceOverOnOffKey', 'speakSelectionEnabled', 'speakItemUnderMouseEnabled', 'typingEchoEnabled', 'AccessibilityReaderEnabled', 'liveSpeechEnabled', 'hoverTextEnabled', 'hoverTypingEnabled', 'switchOnOffKey', 'keyboardAccessEnabled', 'virtualKeyboardOnOff', 'dwellEnabled', 'dwellOnOff', 'headMouseEnabled'],
      [AX]: ['VoiceOverTouchEnabled', 'BrailleInputDeviceConnected', 'CommandAndControlEnabled', 'FullKeyboardAccessEnabled', 'SpeakThisEnabled', 'QuickSpeak', 'LiveSpeechEnabled', 'AXDwellEnabled', 'HoverTextEnabled', 'AssistiveTouchScannerEnabled'],
      [SPEECH]: ['SpokenUIUseSpeakingHotKeyFlag']
    }
    for (const [domain, list] of Object.entries(keys)) {
      for (const k of list) {
        nothing()
        set(domain, { [k]: 1 })
        await look()
        await settles(true, k)
        assert.equal((await features()).includes('screenReader'), ['voiceOverOnOffKey', 'VoiceOverTouchEnabled', 'BrailleInputDeviceConnected'].includes(k), `${k} as a screen reader`)
        nothing()
        await look()
        await settles(false, k)
      }
    }
    // the second sign, for a feature whose setting has another name than swyr knows
    for (const name of ['VoiceOver', 'Assistive Contro', 'KeyboardAccessA', 'AXVisualSupport', 'LiveSpeech']) {
      nothing()
      fs.writeFileSync(path.join(tools, 'processes'), `123 ${name}\n`)
      await look()
      await settles(true, `the process ${name}`)
      assert.equal((await features()).includes('screenReader'), name === 'VoiceOver', name)
      nothing()
      await look()
      await settles(false, name)
    }
    fs.writeFileSync(path.join(tools, 'processes'), '123 VoiceOver\n')
    await look()
    await settles(true, 'the VoiceOver process')
    nothing()
    await settles(false, 'without being asked to look', 8000)
    // Voice Control and Switch Control turned on while swyr stays in front: nothing tells swyr
    for (const [domain, k] of [[AX, 'CommandAndControlEnabled'], [UA, 'switchOnOffKey']]) {
      set(domain, { [k]: 1 })
      await settles(true, `${k} without being asked to look`, 8000)
      nothing()
      await look()
      await settles(false, k)
    }
    // the tools answer slowly, and a feature is turned on while they do
    fs.writeFileSync(path.join(tools, 'slow'), '1.2')
    fs.writeFileSync(path.join(tools, 'log'), '')
    await look()
    for (let i = 0; i < 50 && !/start/.test(fs.readFileSync(path.join(tools, 'log'), 'utf8')); i++) await sleep(50)
    await sleep(300)
    set(UA, { speakItemUnderMouseEnabled: 1 })
    await look()
    await sleep(1600)
    assert.ok((fs.readFileSync(path.join(tools, 'log'), 'utf8').match(/start/g) ?? []).length >= 4, 'looked again right after')
    await settles(true, 'a change during a check')
    nothing()
    await look()
    await settles(false, 'nothing set', 6000)
    // refused, or empty: nothing is known, so nothing changes, whether the tree is off or on
    const refusals = {
      'the settings are refused': () => fs.writeFileSync(path.join(tools, 'code'), '1'),
      'an empty answer': () => fs.writeFileSync(path.join(tools, AX), ''),
      'pgrep cannot tell': () => fs.writeFileSync(path.join(tools, 'pgrepcode'), '3')
    }
    for (const [label, refuse] of Object.entries(refusals)) {
      for (const on of [false, true]) {
        nothing()
        if (on) set(UA, { hoverTextEnabled: 1 })
        await look()
        await settles(on, `${label}, before`)
        refuse()
        await look()
        await sleep(1200)
        assert.equal((await features()).includes('webContents'), on, `${label} while it is ${on ? 'on' : 'off'}`)
      }
    }
    // what one tool says is on counts though another could not tell
    const partly = {
      'a process, the settings refused': () => {
        fs.writeFileSync(path.join(tools, 'processes'), '123 KeyboardAccessA\n')
        fs.writeFileSync(path.join(tools, 'code'), '1')
      },
      'a setting, no word about processes': () => {
        set(UA, { typingEchoEnabled: 1 })
        fs.writeFileSync(path.join(tools, 'pgrepcode'), '3')
      },
      'a setting, the other settings empty': () => {
        set(UA, { typingEchoEnabled: 1 })
        fs.writeFileSync(path.join(tools, AX), '')
      }
    }
    for (const [label, say] of Object.entries(partly)) {
      nothing()
      await look()
      await settles(false, `${label}, before`)
      say()
      await look()
      await settles(true, label)
    }
    // a Mac that never used Voice Control has no word about it
    nothing()
    set(AX, { VoiceOverTouchEnabled: 0 })
    await look()
    await settles(false, 'no word about Voice Control')
    // its process is the one of plain dictation too, so it only counts where the setting says nothing
    fs.writeFileSync(path.join(tools, 'processes'), '123 DictationIM\n')
    await look()
    await settles(true, 'no word about Voice Control, and its process runs')
    set(AX, { VoiceOverTouchEnabled: 0, CommandAndControlEnabled: 0 })
    await look()
    await settles(false, 'dictation')
  })
})
await part('S9', 'what the settings say at launch', async () => {
  nothing()
  await withTools(async (u, { limited, features }) => {
    assert.equal(await limited(), true, 'nothing is set')
    await ask(u)
    assert.deepEqual(await features(), [])
  })
  set(UA, { speakItemUnderMouseEnabled: 1 })
  await withTools(async (u, { limited, features }) => {
    assert.equal(await limited(), false, 'a feature is on')
    assert.ok((await features()).includes('webContents'))
    await openReadable(u)
    assert.equal(await readsPage(u), TEXT)
  })
  nothing()
  fs.writeFileSync(path.join(tools, 'code'), '1')
  await withTools(async (u, { limited, features }) => {
    assert.equal(await limited(), false, 'the settings cannot be read')
    await sleep(1000)
    assert.deepEqual(await features(), [], 'swyr turns nothing on by itself')
    assert.equal(await ask(u), '0', 'the request was taken')
    assert.ok((await features()).includes('webContents'), 'the request of another app works as in plain Electron')
  })
})
await part('S15', 'one tool that does not answer in time at launch does not lose what the others say', async () => {
  for (const [label, say, features] of [
    ['a process', () => fs.writeFileSync(path.join(tools, 'processes'), '123 VoiceOver\n'), ['webContents', 'screenReader']],
    ['a setting', () => set(UA, { switchOnOffKey: 1 }), ['webContents']],
    ['nothing', () => undefined, []]
  ]) {
    nothing()
    say()
    // swyr's own launch asks once, before the app is ready; the check while it runs would answer the same after 5 s
    fs.writeFileSync(path.join(tools, `slow-${AX}`), '')
    try {
      await withTools(async (u, tool) => {
        const got = await tool.features()
        assert.equal(await tool.limited(), false, `${label}: the engine's own switch stays`)
        for (const f of ['webContents', 'screenReader']) assert.equal(got.includes(f), features.includes(f), `${label}: ${f}`)
      })
    } finally {
      fs.rmSync(path.join(tools, `slow-${AX}`))
    }
  }
})
console.log(failed.length ? `speed40: FAILED ${failed.join(', ')}` : 'speed40: all passed')
process.exit(failed.length ? 1 : 0)
