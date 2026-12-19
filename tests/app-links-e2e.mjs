// A page that opens an app by its own link scheme (a sign-in app's "open the app" step), headless, with a made-up
// scheme whose hand-off is recorded instead of opening anything (test runs never open another app):
//   1. a script navigation, a frame and a clicked link to the app scheme never take the page away: no error page, no
//      reload, the page keeps its address and its state
//   2. swyr asks in the window's prompt ("open <app>") before the hand-off, with or without a click, as Chrome does,
//      and the same request again while the prompt is up does not stack a second prompt
//   3. Allow hands the link to the app once; the answer is remembered for the site and that scheme: a clicked link
//      then goes through without a prompt, a link without a click asks again; Block is remembered and nothing is
//      handed off
//   4. navigator.permissions reads "prompt" (not "denied") for the local network permissions of a site nobody decided
//      about, while its request to this Mac goes through
//   5. a prompt is bound to the link it names: links asking while it is up (same scheme or another) are dropped, and
//      Allow opens exactly the first link
//   6. one Allow is for one scheme: the same site asks again for another app's scheme; Site Settings lists each
//      remembered site and scheme pair and can forget one
//   7. schemes that run commands, mount volumes or open a terminal or an editor are never handed off, even with an
//      app installed for them
//   8. a frame of another site that asks names both sites in the prompt, and the answer is kept for the frame's site
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { appForLink } from '../src/main/security/urlPolicy.ts'

watchdog('app-links-e2e', 3)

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

const loads = new Map()
const server = http.createServer((req, res) => {
  const p = req.url.split('?')[0]
  loads.set(p, (loads.get(p) ?? 0) + 1)
  res.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' })
  if (p === '/probe') return res.end('probe ok')
  if (p === '/xframe') return res.end(`<!doctype html><title>frame</title><script>location.href = 'x-swyr-test-other:launch?from=xframe'</script>`)
  res.end(`<!doctype html><title>sign in</title><a id="l" href="x-swyr-test-app:launch?from=click" style="display:block;width:100vw;height:100vh">open the app</a><script>window.state = 'kept'</script>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const A = `http://127.0.0.1:${port}`
const B = `http://localhost:${port}`

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
/** run script in a tab without a user gesture */
const pageJs = (url, js) =>
  ev(({ webContents }, [u, code]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
    return wc ? wc.executeJavaScript(code, false) : '__gone__'
  }, [url, js])
const tabUrls = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => w.getURL()))
const appLinks = () => ev(() => globalThis.__swyr.appLinks())
const prompt = (s) => (s.windows[0].overlay?.kind === 'permission' ? s.windows[0].overlay : null)
async function open(url) {
  await t.dispatch('tab.new', { url })
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    if ((await pageJs(url, 'window.state').catch(() => null)) === 'kept') return
    await sleep(150)
  }
  throw new Error('page did not load: ' + url)
}

try {
  // ----- 7 the never list (no app is opened: the system's answer is stood in for)
  const never = ['vbscript', 'ms-msdt', 'search-ms', 'ssh', 'telnet', 'smb', 'afp', 'nfs', 'vnc', 'x-man-page', 'prefs', 'vscode-insiders', 'cursor', 'idea', 'subl', 'txmt', 'cifs', 'rdp', 'webdav']
  const handed = never.filter((sc) => appForLink(`${sc}://host/path`, () => 'Some App.app', false) !== null)
  check('7 schemes that run commands, mount volumes or open a terminal or an editor are never handed off', () => assert.deepEqual(handed, []))
  check('7 an unknown scheme with an app for it still asks', () => assert.equal(appForLink('x-some-sign-in://go', () => 'Sign In.app', false), 'Sign In'))

  await t.waitFor((s) => s.windows?.length === 1, 'window')
  const page = A + '/signin'
  await open(page)

  // ----- 4 local network permission state
  const perm = await pageJs(page, `Promise.all(['local-network-access', 'local-network', 'loopback-network'].map((n) => navigator.permissions.query({ name: n }).then((s) => s.state, (e) => 'error ' + e.message)))`)
  const probe = await pageJs(page, `fetch(${JSON.stringify(B + '/probe')}).then((r) => r.text(), (e) => 'error ' + e.message)`)
  console.log('local network', JSON.stringify({ perm, probe }))
  check('4 local network permissions read "prompt" for an undecided site while the request goes through', () => {
    assert.deepEqual(perm, ['prompt', 'prompt', 'prompt'])
    assert.equal(probe, 'probe ok')
  })

  // ----- 1 and 2: a script navigation without a click, twice
  await pageJs(page, `location.href = 'x-swyr-test-app:launch?from=script'`)
  await sleep(300)
  await pageJs(page, `location.href = 'x-swyr-test-app:launch?from=script'`)
  let s = await t.waitFor((st) => prompt(st), 'the app prompt', 5000).catch(() => t.state())
  const p1 = prompt(s)
  console.log('prompt', JSON.stringify(p1))
  check('2 a script navigation to an app link asks first, naming the app', () => {
    assert.equal(p1?.permission, 'apps', JSON.stringify(p1))
    assert.equal(p1?.app, 'swyr Test App')
  })
  await sleep(500)
  const urls1 = await tabUrls()
  const state1 = await pageJs(page, 'window.state')
  check('1 after a script navigation to an app link the page is still there, not reloaded or replaced', () => {
    assert.ok(urls1.includes(page), JSON.stringify(urls1))
    assert.ok(!urls1.some((u) => u.startsWith('swyr://error')), JSON.stringify(urls1))
    assert.equal(state1, 'kept')
    assert.equal(loads.get('/signin'), 1)
  })
  const before = await appLinks()
  check('3 nothing is handed off before the answer', () => assert.deepEqual(before, []))

  // ----- the page's own dialog while the app prompt is up: it waits behind the prompt and does not replace it
  await pageJs(page, `setTimeout(() => { window.answered = confirm('Still there?') }, 0); 1`)
  await sleep(800)
  const during = (await t.state()).windows[0].overlay
  check('2 a page dialog does not replace the app prompt', () => assert.equal(during?.promptId, p1?.promptId, JSON.stringify(during)))

  // ----- 3 Allow: one hand-off, remembered for the site and this scheme
  if (p1) await t.dispatch('permission.respond', { allow: true, promptId: p1.promptId })
  // the page dialog that waited comes up once the prompt is answered; answer it so the page goes on
  const jsSheet = (st) => (st?.windows?.[0]?.overlay?.kind === 'dialog' && st.windows[0].overlay.dialog === 'jsDialog' ? st.windows[0].overlay : null)
  const waited = jsSheet(await t.waitFor((st) => jsSheet(st), 'the page dialog after the prompt', 5000).catch(() => null))
  check('2 the page dialog that waited behind the app prompt shows after it', () => assert.ok(waited?.promptId, 'no page dialog'))
  if (waited) await t.dispatch('page.dialogRespond', { promptId: waited.promptId, ok: true })
  await sleep(500)
  s = await t.state()
  check('2 the same request again while the prompt was up did not stack a second prompt', () => assert.equal(prompt(s), null, JSON.stringify(prompt(s))))
  const afterAllow = await appLinks()
  check('3 Allow hands the link to the app once', () => assert.deepEqual(afterAllow, ['x-swyr-test-app:launch?from=script']))
  // a clicked link now goes straight through (a tab hands off at most one app link a second)
  await sleep(1100)
  await ev((_e) => globalThis.__swyr.sendInput('page', [{ type: 'mouseDown', x: 100, y: 100, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 100, y: 100, button: 'left', clickCount: 1 }]))
  await sleep(1500)
  s = await t.state()
  const afterClick = await appLinks()
  console.log('remembered', JSON.stringify({ afterClick, overlay: prompt(s)?.permission ?? null }))
  check('3 the answer is remembered: a clicked link opens the app without a prompt', () => {
    assert.equal(prompt(s), null)
    assert.deepEqual(afterClick, ['x-swyr-test-app:launch?from=script', 'x-swyr-test-app:launch?from=click'])
  })
  // a frame without a click: asks again
  await sleep(1100)
  await pageJs(page, `document.body.insertAdjacentHTML('beforeend', '<iframe src="x-swyr-test-app:launch?from=frame"></iframe>')`)
  s = await t.waitFor((st) => prompt(st), 'the prompt for a link without a click', 4000).catch(() => t.state())
  const p3 = prompt(s)
  const afterFrame = await appLinks()
  console.log('no click after allow', JSON.stringify({ p3: p3?.app ?? null, afterFrame }))
  check('3 a remembered Allow without a click asks again and opens nothing until answered', () => {
    assert.equal(p3?.app, 'swyr Test App', JSON.stringify(p3))
    assert.ok(!afterFrame.includes('x-swyr-test-app:launch?from=frame'), JSON.stringify(afterFrame))
  })
  if (p3) await t.dispatch('permission.respond', { allow: false, promptId: p3.promptId, remember: false })
  await sleep(300)
  const urls2 = await tabUrls()
  const state2 = await pageJs(page, 'window.state')
  check('1 a frame and a clicked app link leave the page in place', () => {
    assert.ok(urls2.includes(page), JSON.stringify(urls2))
    assert.ok(!urls2.some((u) => u.startsWith('swyr://error')), JSON.stringify(urls2))
    assert.equal(state2, 'kept')
    assert.equal(loads.get('/signin'), 1)
  })

  // ----- 6 one Allow is for one scheme: another app's link from the same site still asks
  await sleep(1100)
  const n6 = (await appLinks()).length
  await pageJs(page, `location.href = 'x-swyr-test-other:launch?from=other'`)
  s = await t.waitFor((st) => prompt(st), 'the prompt for another scheme', 4000).catch(() => t.state())
  const p6 = prompt(s)
  const after6 = (await appLinks()).slice(n6)
  console.log('other scheme', JSON.stringify({ p6: p6?.app ?? null, after6 }))
  check('6 after Allow for one scheme, another scheme from the same site still asks', () => {
    assert.equal(p6?.app, 'swyr Other App', JSON.stringify(p6))
    assert.ok(!after6.includes('x-swyr-test-other:launch?from=other'), JSON.stringify(after6))
  })
  if (p6) await t.dispatch('permission.respond', { allow: false, promptId: p6.promptId })
  await sleep(300)
  const info = await t.dispatch('siteSettings.info')
  console.log('site settings', JSON.stringify({ appLinks: info?.appLinks, apps: info?.permissions?.apps ?? null }))
  check('6 Site Settings lists each remembered site and scheme pair', () => {
    assert.deepEqual(info?.appLinks, [
      { scheme: 'x-swyr-test-app', decision: 'allow' },
      { scheme: 'x-swyr-test-other', decision: 'deny' }
    ])
    assert.equal(info?.permissions?.apps, undefined)
  })
  await t.dispatch('siteSettings.setAppLink', { origin: A, scheme: 'x-swyr-test-app', value: null }).catch((e) => console.log('setAppLink failed', e.message.split('\n')[0]))
  const info2 = await t.dispatch('siteSettings.info').catch(() => null)
  check('6 Site Settings forgets one pair and keeps the other', () => assert.deepEqual(info2?.appLinks, [{ scheme: 'x-swyr-test-other', decision: 'deny' }]))

  // ----- 5 a prompt is bound to its link
  const other = B + '/signin'
  await open(other)
  const n5 = (await appLinks()).length
  await pageJs(other, `location.href = 'x-swyr-test-app:launch?from=first'`)
  s = await t.waitFor((st) => prompt(st), 'the prompt on the second site', 5000).catch(() => t.state())
  const p5 = prompt(s)
  await pageJs(other, `location.href = 'x-swyr-test-app:launch?from=second'`)
  await sleep(200)
  await pageJs(other, `location.href = 'x-swyr-test-other:launch?from=third'`)
  await sleep(500)
  s = await t.state()
  const p5b = prompt(s)
  if (p5) await t.dispatch('permission.respond', { allow: true, promptId: p5.promptId })
  await sleep(600)
  s = await t.state()
  const after5 = (await appLinks()).slice(n5)
  console.log('bound', JSON.stringify({ p5: p5?.app ?? null, still: p5b?.promptId === p5?.promptId, after5, left: prompt(s)?.app ?? null }))
  check('5 Allow opens exactly the link the prompt was shown for; links asking while it was up are dropped', () => {
    assert.ok(p5, 'no prompt')
    assert.equal(p5b?.promptId, p5.promptId, 'the prompt on screen changed')
    assert.deepEqual(after5, ['x-swyr-test-app:launch?from=first'])
    assert.equal(prompt(s), null, 'a dropped link came back as a prompt')
  })

  // ----- 3 Block on the second site: remembered, nothing handed off
  await sleep(1100)
  await pageJs(other, `location.href = 'x-swyr-test-other:launch?from=blocked'`)
  s = await t.waitFor((st) => prompt(st), 'the second site prompt', 5000).catch(() => t.state())
  const p2 = prompt(s)
  if (p2) await t.dispatch('permission.respond', { allow: false, promptId: p2.promptId })
  await sleep(300)
  await pageJs(other, `location.href = 'x-swyr-test-other:launch?from=blocked-again'`)
  await sleep(800)
  s = await t.state()
  const afterBlock = await appLinks()
  check('3 Block hands nothing off and is remembered (no second prompt)', () => {
    assert.ok(p2, 'no prompt on the second site')
    assert.equal(prompt(s), null)
    assert.ok(!afterBlock.some((u) => u.includes('blocked')), JSON.stringify(afterBlock))
  })

  // ----- 6 Site Settings takes only a web origin in its exact form, and never an Allow for a never-handed-off scheme
  const bad = []
  for (const origin of ['file://', 'swyr://settings', 'chrome-extension://abc', `${A}/path`, `${A.toUpperCase()}`, 'not a url', `${A}/`]) {
    const r = await t.dispatch('siteSettings.setAppLink', { origin, scheme: 'x-swyr-test-app', value: 'allow' }).catch(() => false)
    if (r !== false) bad.push(origin)
  }
  const neverAllow = await t.dispatch('siteSettings.setAppLink', { origin: A, scheme: 'ssh', value: 'allow' }).catch(() => false)
  const neverBlock = await t.dispatch('siteSettings.setAppLink', { origin: A, scheme: 'ssh', value: 'deny' }).catch(() => false)
  await t.dispatch('siteSettings.setAppLink', { origin: A, scheme: 'ssh', value: null }).catch(() => false)
  console.log('setAppLink validation', JSON.stringify({ bad, neverAllow, neverBlock: Boolean(neverBlock) }))
  check('6 Site Settings refuses an origin that is not an http or https origin in its exact form', () => assert.deepEqual(bad, []))
  check('6 Site Settings refuses to store Allow for a scheme that is never handed off (Block is kept)', () => {
    assert.equal(neverAllow, false)
    assert.ok(neverBlock && neverBlock.ssh === 'deny', JSON.stringify(neverBlock))
  })

  // ----- 8 a frame of another site: the prompt names both, the answer is the frame's site's (in the first site's
  // tab, brought to the front: a background tab's prompt waits for its tab)
  await t.dispatch('tab.activate', { id: (await t.state()).items.find((i) => i.url?.startsWith(page))?.id })
  await sleep(300)
  await t.dispatch('siteSettings.setAppLink', { origin: B, scheme: 'x-swyr-test-other', value: null }).catch((e) => console.log('setAppLink failed', e.message.split('\n')[0]))
  await pageJs(page, `document.body.insertAdjacentHTML('beforeend', '<iframe src="${B}/xframe"></iframe>')`)
  s = await t.waitFor((st) => prompt(st), 'the prompt for a frame of another site', 5000).catch(() => t.state())
  const p8 = prompt(s)
  console.log('cross-site frame', JSON.stringify(p8 ? { origin: p8.origin, host: p8.host, embeddedIn: p8.embeddedIn ?? null, app: p8.app } : null))
  check('8 a frame of another site asking names the frame\'s site and the site it is embedded in', () => {
    assert.equal(p8?.origin, B, JSON.stringify(p8))
    assert.equal(p8?.embeddedIn, new URL(A).host)
  })
  if (p8) await t.dispatch('permission.respond', { allow: false, promptId: p8.promptId })
  await sleep(300)
  const settings = (await t.dispatch('settings.set', {}))?.appLinks ?? null
  console.log('kept for', JSON.stringify(Object.keys(settings ?? {}).map((o) => [o === A ? 'A' : o === B ? 'B' : 'other', settings[o]])))
  check('8 the answer is kept for the frame\'s site, not the page around it', () => {
    assert.equal(settings?.[B]?.['x-swyr-test-other'], 'deny', JSON.stringify(settings))
    assert.equal(settings?.[A]?.['x-swyr-test-other'], 'deny')
    assert.equal(Object.keys(settings?.[A] ?? {}).length, 1)
  })
} finally {
  await t.close()
  server.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('app-links-e2e: all passed')
