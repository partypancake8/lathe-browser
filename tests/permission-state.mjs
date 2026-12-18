// What a page is told about its permissions, one hidden launch, pages from 127.0.0.1 and localhost only:
//   1. a site the person has not decided about reads "prompt" (Notification.permission "default"), as in Chrome, for
//      everything swyr asks about; what swyr always refuses still reads "denied"; nothing reads "granted" that is not
//   2. asking raises swyr's prompt; Allow flips the state to "granted" (with a change event), Block to "denied"
//      (with a change event), closing the prompt without an answer leaves it at "prompt"
//   3. a change in Site Settings reaches an open page as a change event; Reset reads "prompt" again
//   4. a frame from another site does not learn the top site's answers
//   5. navigator.share exists, needs a click in the page, and hands only text, title and a web URL to the share menu
// Nothing is granted by any of this: the request itself still goes through the prompt (step 2).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('permission-state', 4)

const step = (name) => console.log('permission-state:', name)
process.env.SWYR_WARM_TABS ??= '4'

let port = 0
const pages = {
  '/p': () =>
    `<!doctype html><title>Perm</title><button id="go" style="position:fixed;inset:0;width:100%;height:100%" onclick="share()">share</button>` +
    `<script>window.__shared = []; window.share = () => { const i = window.__shared.push('pending') - 1; ` +
    `navigator.share({ title: 'T', text: 'hello', url: '/shared?x=1' }).then(() => { window.__shared[i] = 'ok' }, (e) => { window.__shared[i] = e.name }) }</script>`,
  '/framed': () =>
    `<!doctype html><title>Framed</title><p>top</p><iframe id="f" src="http://localhost:${port}/inner"></iframe><iframe id="g" allow="camera; geolocation" src="http://localhost:${port}/inner"></iframe>`,
  '/inner': () => `<!doctype html><title>inner</title><p>inner</p>`
}
const server = http.createServer((req, res) => {
  const body = pages[new URL(req.url, 'http://x').pathname]
  res.writeHead(body ? 200 : 404, {
    'content-type': 'text/html',
    'cache-control': 'no-store'
  })
  res.end(body ? body() : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
const A = (p) => `http://127.0.0.1:${port}${p}`
const ORIGIN = A('')

const userData = fs.mkdtempSync(`${os.tmpdir()}/swyr-permission-state-`)
const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const win = (s) => s.windows[0]
const prompt = (s) => (win(s).overlay?.kind === 'permission' ? win(s).overlay : null)
const tabJs = (prefix, js, gesture = false) =>
  ev(
    ({ webContents }, [p, c, g]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      return wc ? wc.executeJavaScript(c, g) : null
    },
    [prefix, js, gesture]
  )
const frameJs = (prefix, n, js) =>
  ev(
    ({ webContents }, [p, i, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const fr = wc?.mainFrame.frames[i]
      return fr ? fr.executeJavaScript(c, false) : null
    },
    [prefix, n, js]
  )
const clickIn = (W, x, y) =>
  ev(
    (_e, [i, evs]) => globalThis.__swyr.sendInputIn(i, 'page', evs),
    [
      W,
      [
        { type: 'mouseMove', x, y },
        { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
        { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
      ]
    ]
  )
async function open(url) {
  const itemId = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => {
    const it = s.items.find((i) => i.id === itemId)
    return it && it.title && win(s).activeItemId === itemId && !win(s).tabs[itemId]?.loading
  }, 'loaded ' + url)
  await sleep(250)
  return itemId
}
async function until(get, ok, label, ms = 8000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(v)}`)
}

const NAMES = ['notifications', 'camera', 'microphone', 'geolocation', 'clipboard-read', 'midi', 'idle-detection', 'window-management', 'local-fonts']
// read every state, and keep the status objects so their change events are recorded
const WATCH = `(async () => {
  window.__ev = window.__ev || []
  window.__st = window.__st || {}
  const out = {}
  for (const name of ${JSON.stringify([...NAMES, 'screen-wake-lock', 'payment-handler'])}) {
    try {
      const s = window.__st[name] || (window.__st[name] = await navigator.permissions.query({ name }))
      if (!s.__watched) { s.__watched = true; s.addEventListener('change', () => window.__ev.push(name + ':' + s.state)) }
      out[name] = s.state
      // a fresh query must agree with the kept object
      const fresh = (await navigator.permissions.query({ name })).state
      if (fresh !== s.state) out[name] += '/fresh:' + fresh
    } catch (e) { out[name] = 'error:' + e.name }
  }
  out.Notification = Notification.permission
  return out
})()`
const states = () => tabJs(A('/p'), WATCH)
const events = () => tabJs(A('/p'), 'window.__ev.slice()')

try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'started')
  const W = s0.windows[0].id
  await open(A('/p'))

  // where the second language comes from (reported, not asserted)
  const langs = await tabJs(A('/p'), 'navigator.languages.join(",")')
  const sys = await ev(({ app }) => ({
    locale: app.getLocale(),
    system: app.getPreferredSystemLanguages(),
    localeCountry: app.getLocaleCountryCode()
  }))
  console.log('permission-state: languages page=' + langs + ' app=' + JSON.stringify(sys))

  // PERMISSION_STATE_STEP=5 runs the share step alone
  const only = process.env.PERMISSION_STATE_STEP
  if (!only) {
    step('1 undecided reads prompt; refused by policy reads denied; nothing granted that is not')
    let st = await states()
    console.log('permission-state: fresh ' + JSON.stringify(st))
    for (const name of NAMES) assert.equal(st[name], 'prompt', `${name} undecided reads prompt: ${JSON.stringify(st)}`)
    assert.equal(st.Notification, 'default', 'Notification.permission undecided reads default')
    assert.equal(st['screen-wake-lock'], 'granted', 'screen wake lock is granted without asking, as in Chrome')
    assert.equal(st['payment-handler'], 'denied', 'a permission swyr never gives reads denied')

    step('2 a request raises the prompt; Allow reads granted, Block reads denied, a dismissed prompt stays prompt')
    await tabJs(A('/p'), `window.__perm = null; Notification.requestPermission().then((p) => { window.__perm = p }); 1`)
    let s = await t.waitFor((s) => prompt(s)?.permission === 'notifications', 'notification prompt', 8000)
    assert.equal(
      await t.dispatch('permission.respond', {
        allow: true,
        promptId: prompt(s).promptId
      }),
      true
    )
    assert.equal(
      await until(
        () => tabJs(A('/p'), 'window.__perm'),
        (v) => v !== null,
        'requestPermission'
      ),
      'granted'
    )
    st = await states()
    assert.equal(st.notifications, 'granted', 'allowed: granted ' + JSON.stringify(st))
    assert.equal(st.Notification, 'granted')
    await until(events, (e) => e.includes('notifications:granted'), 'change event for Allow')

    // geolocation: Block
    await tabJs(A('/p'), `window.__geo = null; navigator.geolocation.getCurrentPosition(() => { window.__geo = 'ok' }, (e) => { window.__geo = e.code }); 1`)
    s = await t.waitFor((s) => prompt(s)?.permission === 'location', 'location prompt', 8000)
    assert.equal(
      await t.dispatch('permission.respond', {
        allow: false,
        promptId: prompt(s).promptId
      }),
      true
    )
    assert.equal(
      await until(
        () => tabJs(A('/p'), 'window.__geo'),
        (v) => v !== null,
        'geolocation answer'
      ),
      1,
      'blocked: PERMISSION_DENIED'
    )
    await until(events, (e) => e.includes('geolocation:denied'), 'change event for Block')
    st = await states()
    assert.equal(st.geolocation, 'denied', 'blocked: denied ' + JSON.stringify(st))

    // clipboard-read: the prompt closed without an answer denies once and leaves the question open
    await tabJs(A('/p'), `window.__clip = null; navigator.clipboard.readText().then(() => { window.__clip = 'ok' }, (e) => { window.__clip = e.name }); 1`, true)
    s = await t.waitFor((s) => prompt(s)?.permission === 'clipboard', 'clipboard prompt', 8000)
    await t.dispatch('overlay.close', {})
    assert.equal(
      await until(
        () => tabJs(A('/p'), 'window.__clip'),
        (v) => v !== null,
        'clipboard answer'
      ),
      'NotAllowedError'
    )
    st = await states()
    assert.equal(st['clipboard-read'], 'prompt', 'dismissed: still prompt ' + JSON.stringify(st))
    // a dismissed notification request answers "default", as in Chrome
    await t.dispatch('siteSettings.resetPermissions', { origin: ORIGIN })
    await until(states, (v) => v.Notification === 'default', 'reset to default')
    await tabJs(A('/p'), `window.__perm = null; Notification.requestPermission().then((p) => { window.__perm = p }); 1`)
    await t.waitFor((s) => prompt(s)?.permission === 'notifications', 'notification prompt again', 8000)
    await t.dispatch('overlay.close', {})
    assert.equal(
      await until(
        () => tabJs(A('/p'), 'window.__perm'),
        (v) => v !== null,
        'dismissed requestPermission'
      ),
      'default'
    )

    step('3 Site Settings changes reach an open page')
    await t.dispatch('siteSettings.setPermission', {
      origin: ORIGIN,
      permission: 'camera',
      value: 'deny'
    })
    await until(events, (e) => e.includes('camera:denied'), 'change event for camera Block in Site Settings')
    assert.equal((await states()).camera, 'denied')
    await t.dispatch('siteSettings.setPermission', {
      origin: ORIGIN,
      permission: 'camera',
      value: null
    })
    await until(events, (e) => e.includes('camera:prompt'), 'change event for camera reset')
    // a stored Block is never asked again: the request is refused with no prompt
    await t.dispatch('siteSettings.setPermission', {
      origin: ORIGIN,
      permission: 'midi',
      value: 'deny'
    })
    await tabJs(A('/p'), `window.__midi = null; navigator.requestMIDIAccess().then(() => { window.__midi = 'ok' }, (e) => { window.__midi = e.name }); 1`)
    assert.equal(
      await until(
        () => tabJs(A('/p'), 'window.__midi'),
        (v) => v !== null,
        'midi answer'
      ),
      'NotAllowedError'
    )
    assert.equal(prompt(await t.state()), null, 'no prompt for a blocked site')
    assert.equal((await states()).midi, 'denied')

    step('4 a frame from another site does not learn the top site answers')
    await t.dispatch('siteSettings.setPermission', {
      origin: ORIGIN,
      permission: 'notifications',
      value: 'allow'
    })
    await t.dispatch('siteSettings.setPermission', {
      origin: ORIGIN,
      permission: 'location',
      value: 'deny'
    })
    await open(A('/framed'))
    await until(
      () => frameJs(A('/framed'), 1, 'document.readyState'),
      (v) => v === 'complete',
      'frames loaded'
    )
    const FRAME = `(async () => { const o = { Notification: Notification.permission }; for (const name of ['notifications', 'camera', 'geolocation']) o[name] = (await navigator.permissions.query({ name })).state; return o })()`
    const plain = await frameJs(A('/framed'), 0, FRAME)
    const allowed = await frameJs(A('/framed'), 1, FRAME)
    console.log('permission-state: frames ' + JSON.stringify({ plain, allowed }))
    assert.notEqual(plain.Notification, 'granted', 'a frame from another site is not told the top site allowed notifications')
    assert.notEqual(plain.notifications, 'granted')
    assert.notEqual(allowed.notifications, 'granted')
    for (const name of ['camera', 'geolocation']) assert.equal(plain[name], 'denied', `${name}: a frame without allow= is denied, as in Chrome`)
  }

  step('5 navigator.share: needs a click, shares text, title and a web URL only')
  await t.dispatch('tab.activate', {
    id: (await t.state()).items.find((i) => i.url?.startsWith(A('/p')))?.id
  })
  await sleep(400)
  assert.equal(await tabJs(A('/p'), 'typeof navigator.share + "," + typeof navigator.canShare'), 'function,function')
  assert.equal(
    await tabJs(A('/p'), `navigator.canShare({ url: 'https://example.com/' }) + ',' + navigator.canShare({}) + ',' + navigator.canShare({ url: 'javascript:alert(1)' })`),
    'true,false,false'
  )
  // no click: refused
  await tabJs(A('/p'), 'window.share(); 1')
  assert.deepEqual(
    await until(
      () => tabJs(A('/p'), 'window.__shared'),
      (v) => v[0] !== 'pending',
      'share without click'
    ),
    ['NotAllowedError']
  )
  // a click in the page
  await clickIn(W, 200, 200)
  assert.deepEqual(
    await until(
      () => tabJs(A('/p'), 'window.__shared'),
      (v) => v.length > 1 && v[1] !== 'pending',
      'share after click'
    ),
    ['NotAllowedError', 'ok']
  )
  const log = await ev(() => globalThis.__swyrShareLog ?? null)
  assert.deepEqual(log, [{ texts: ['hello'], urls: [A('/shared?x=1')] }], 'the share menu got the text and resolved URL: ' + JSON.stringify(log))
  console.log('PERMISSION STATE OK')
} finally {
  await t.close()
  server.close()
}
