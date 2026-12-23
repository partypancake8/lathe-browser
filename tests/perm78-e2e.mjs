// What a frame at an address of the page's own origin reads when it looks at a permission before it asks. One hidden launch, pages on
// 127.0.0.1 and localhost (two sites), and on a made-up name for this machine (not a secure context), fake camera.
//   F1 it reads what the page reads, and asking then puts the question up
//   F2 a frame the page keeps the camera and the location from reads "denied" for both, and asking for the location puts
//      no question up; one sandboxed without allow-same-origin reads "denied"
//   F3 it follows Allow, Block and Reset, in a status it kept and in a new look
//   F4 a frame of another site is told nothing; one of the page's own site inside it reads "denied" for what is not
//      handed on to it
//   F5 a srcdoc and a blank frame read "denied" after load and after Allow then Reset, and asking for the location puts
//      no question up
//   F6 a page gone back to, and its frame, read "prompt" after a Reset made while the tab showed another site
//   F7 on a plain http page that is not this machine by name, a frame reads "prompt" for notifications, which put a
//      question up there, and "denied" for the rest, also after Allow then Reset
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('perm78-e2e', 4)
process.env.SWYR_WARM_TABS ??= '4'
process.env.SWYR_FAKE_MEDIA = '1'
process.env.SWYR_TEST_HOST_RULES = 'MAP plain.swyr.test 127.0.0.1'

const failures = []
async function check(label, fn) {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    const line = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 400)
    failures.push(`${label}: ${line}`)
    console.log('FAIL', label, '-', line)
  }
}

let port = 0
const NAMES = ['notifications', 'camera', 'microphone', 'geolocation', 'clipboard-read', 'midi', 'idle-detection', 'window-management', 'local-fonts', 'local-network-access', 'local-network', 'loopback-network']
const A = (p) => `http://127.0.0.1:${port}${p}`
const B = (p) => `http://localhost:${port}${p}`
const C = (p) => `http://plain.swyr.test:${port}${p}`
const LOOK = `<script>
window.look = async () => {
  const out = { Notification: Notification.permission }
  for (const name of ${JSON.stringify(NAMES)}) out[name] = (await navigator.permissions.query({ name })).state
  return out
}
window.one = async (name) => (await navigator.permissions.query({ name })).state
navigator.permissions.query({ name: 'camera' }).then((s) => { window.first = s.state; window.kept = s })
window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }
</script>`
const frame = (src, attrs = '') => `<iframe src="${src}" ${attrs}></iframe>`
const pages = {
  '/top': () => frame('/own') + frame('/without', `allow="camera 'none'; geolocation 'none'"`) + frame('/boxed', 'sandbox="allow-scripts"') + frame(B('/other')) + frame(B('/handed'), 'allow="camera"') + '<iframe srcdoc="<p>text</p>"></iframe>' + frame('about:blank'),
  '/own': () => '',
  '/without': () => '',
  '/boxed': () => '',
  '/other': () => frame(A('/inner')),
  '/inner': () => '',
  '/handed': () => '',
  '/back': () => frame('/backframe'),
  '/backframe': () => '',
  '/away': () => ''
}
const server = http.createServer((req, res) => {
  const body = pages[new URL(req.url, 'http://x').pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(body ? `<!doctype html><title>page</title><body>${LOOK}${body()}` : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
/** run in the page (no path) or in its frame at this path */
const js = (path, code, page = A('/top')) =>
  t.app.evaluate(({ webContents }, [top, p, c]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === top)
    const f = p ? wc?.mainFrame.framesInSubtree.find((x) => x.url.endsWith(p)) : wc?.mainFrame
    return f ? f.executeJavaScript(c, true) : '__gone__'
  }, [page, path, code])
async function until(get, ok, label, ms = 8000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get().catch((e) => String(e))
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)})`)
}
const promptOf = (s) => (s.windows[0]?.overlay?.kind === 'permission' ? s.windows[0].overlay : null)
const setCamera = (value) => t.dispatch('siteSettings.setPermission', { origin: A(''), permission: 'camera', value })

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await t.dispatch('tab.new', { url: A('/top') })
  for (const p of ['', '/own', '/without', '/boxed', '/other', '/inner', '/handed']) await until(() => js(p, 'typeof first'), (x) => x === 'string', 'loaded ' + (p || 'the page'))

  await check('F1 a frame of the page\'s own site reads what the page reads, and asking puts the question up', async () => {
    const page = await js('', 'look()')
    assert.deepEqual([page.camera, page.Notification], ['prompt', 'default'])
    await until(() => js('/own', 'one("camera")'), (x) => x === 'prompt', 'told the states')
    assert.deepEqual(await js('/own', 'look()'), page)
    await js('/own', 'cam(); 1')
    const p = promptOf(await t.waitFor(promptOf, 'a question', 5000))
    assert.equal(p.permission, 'camera')
    await t.dispatch('overlay.close', {})
    assert.equal(await until(() => js('/own', 'r'), (x) => x !== 'pending', 'an answer'), 'NotAllowedError')
  })

  await check('F2 a frame the page keeps the camera and the location from, and one sandboxed without allow-same-origin, read "denied"', async () => {
    const without = await js('/without', 'look()')
    assert.deepEqual([without.camera, without.geolocation, without.microphone], ['denied', 'denied', 'prompt'])
    await js('/without', `r = 'pending'; navigator.geolocation.getCurrentPosition(() => { r = 'ok' }, (e) => { r = e.code }); 1`)
    assert.equal(await until(() => js('/without', 'r'), (x) => x !== 'pending', 'an answer'), 1)
    assert.equal(promptOf(await t.state()), null, 'no question')
    const boxed = await js('/boxed', 'look()')
    assert.deepEqual(Object.entries(boxed).filter(([, v]) => v !== 'denied'), [])
  })

  await check('F3 the frame follows Allow, Block and Reset', async () => {
    for (const [value, state] of [['allow', 'granted'], ['deny', 'denied'], [null, 'prompt']]) {
      await setCamera(value)
      await until(() => js('/own', 'kept.state'), (x) => x === state, `the kept status reads ${state}`, 3000)
      assert.deepEqual([await js('', 'one("camera")'), await js('/own', 'one("camera")')], [state, state])
      assert.equal(await js('/without', 'one("camera")'), 'denied', 'kept from the camera: ' + value)
    }
  })

  await check('F4 a frame of another site is told nothing, nor does one inside it read what is not handed on', async () => {
    for (const value of ['allow', 'deny', null]) {
      await setCamera(value)
      for (const p of ['/other', '/inner']) assert.equal(await js(p, 'one("camera")'), 'denied', `${p} ${value}`)
      assert.equal(await js('/handed', 'one("camera")'), value === 'allow' ? 'granted' : 'denied', '/handed ' + value)
    }
    for (const p of ['/other', '/handed']) assert.equal(await js(p, `Object.getOwnPropertyDescriptor(PermissionStatus.prototype, 'state').get.toString()`), 'function get state() { [native code] }', p)
  })
  await check('F5 a srcdoc and a blank frame read "denied", as what they ask is refused without a question', async () => {
    const look = `navigator.permissions.query({ name: 'camera' }).then((s) => [origin, s.state, Notification.permission])`
    const paths = ['about:srcdoc', 'about:blank']
    for (const p of paths) assert.deepEqual(await js(p, look), [A(''), 'denied', 'denied'], p)
    await setCamera('allow')
    await until(() => js('/own', 'one("camera")'), (x) => x === 'granted', 'allowed', 3000)
    await setCamera(null)
    await until(() => js('/own', 'one("camera")'), (x) => x === 'prompt', 'reset', 3000)
    for (const p of paths) {
      assert.deepEqual(await js(p, look), [A(''), 'denied', 'denied'], p + ' after Allow and Reset')
      const asked = 'new Promise((r) => navigator.geolocation.getCurrentPosition(() => r("ok"), (e) => r(e.code)))'
      assert.equal(await until(() => js(p, asked), () => true, 'an answer'), 1, p)
      assert.equal(promptOf(await t.state()), null, 'no question')
    }
  })

  await check('F6 a page gone back to and its frame read a Reset made while the tab showed another site', async () => {
    await setCamera('allow')
    await t.dispatch('tab.new', { url: A('/back') })
    const both = ['', '/backframe']
    const at = (p, code) => js(p, code, A('/back'))
    for (const p of both) await until(() => at(p, 'kept.state'), (x) => x === 'granted', 'allowed ' + p)
    const move = (from, to) =>
      t.app.evaluate(({ webContents }, [f, u]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === f)
        if (u) void wc.loadURL(u).catch(() => undefined)
        else wc.navigationHistory.goBack()
      }, [from, to])
    await move(A('/back'), B('/away'))
    await until(() => js('', 'document.readyState', B('/away')), (x) => x === 'complete', 'away')
    await setCamera(null)
    // Electron 45.8.2 has no back/forward cache (Page.backForwardCacheNotUsed: BackForwardCacheDisabledForDelegate), so
    // Back loads the page and its frame again
    await move(B('/away'), null)
    for (const p of both) {
      await until(() => at(p, 'kept.state'), (x) => x === 'prompt', 'the kept status ' + p)
      assert.equal(await at(p, 'one("camera")'), 'prompt', 'a new look ' + p)
    }
  })

  await check('F7 on a page that is not a secure context a frame reads "prompt" for what can put a question up there', async () => {
    await t.dispatch('tab.new', { url: C('/back') })
    const at = (p, code) => js(p, code, C('/back'))
    await until(() => at('/backframe', 'Notification.permission'), (x) => x === 'default', 'told the states')
    assert.deepEqual([await at('', 'isSecureContext'), await at('/backframe', 'isSecureContext')], [false, false])
    const page = await at('', 'look()')
    assert.deepEqual([page.camera, page.notifications], ['prompt', 'prompt'], 'the page itself')
    const expected = { Notification: 'default', ...Object.fromEntries(NAMES.map((n) => [n, n === 'notifications' ? 'prompt' : 'denied'])) }
    assert.deepEqual(await at('/backframe', 'look()'), expected)

    await at('/backframe', `r = 'pending'; navigator.geolocation.getCurrentPosition(() => { r = 'ok' }, (e) => { r = e.code }); 1`)
    assert.equal(await until(() => at('/backframe', 'r'), (x) => x !== 'pending', 'an answer'), 1)
    assert.equal(promptOf(await t.state()), null, 'no question for the location')
    await at('/backframe', 'Notification.requestPermission(); 1')
    assert.equal(promptOf(await t.waitFor(promptOf, 'a question', 5000)).permission, 'notifications')
    await t.dispatch('overlay.close', {})

    const set = (value) => t.dispatch('siteSettings.setPermission', { origin: C(''), permission: 'camera', value })
    await set('allow')
    await until(() => at('/backframe', 'one("camera")'), (x) => x === 'granted', 'allowed', 3000)
    await set(null)
    await until(() => at('/backframe', 'one("camera")'), (x) => x !== 'granted', 'reset', 3000)
    assert.deepEqual(await at('/backframe', 'look()'), expected, 'after Allow and Reset')
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm78-e2e: all passed')
