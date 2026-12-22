// Permission questions, app links and the frames around a frame that asks. One hidden launch, pages on 127.0.0.1 and the
// three example sites of tests/example-sites.mjs, fake camera and microphone.
//   L1 L2 a page that puts its question up and takes it down by itself is stopped after three until a click; one whose
//      questions are on screen as the person clicks its links is not
//   A1 an answered prompt leaves the screen while another tab's question waits in the background
//   V1 view-source: of a page a web page may not go to is refused like the page itself
//   H1 sftp, scp and the like, schemes carried over ssh and an editor's remote links are not handed to an app
//   K1 after three app link questions were closed or blocked in a tab, the next does not come up by itself but does after a click
//   T1 what a page was allowed does not hold for a third site inside one of its frames
// Every failed check is listed at the end, not only the first.
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'
import { serveExampleSites } from './example-sites.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import { appForLink, isCodeUrl, isScriptUrl, neverAppScheme, webContentMayNavigate } from '../src/main/security/urlPolicy.ts'

watchdog('perm50-e2e', 6)
process.env.SWYR_WARM_TABS ??= '6'
process.env.SWYR_FAKE_MEDIA = '1'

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
const A = (p) => `http://127.0.0.1:${port}${p}`
const CAM = `window.r = 'none'
window.cam = () => { r = 'pending'; navigator.mediaDevices.getUserMedia({ video: true }).then((s) => { s.getTracks().forEach((t) => t.stop()); r = 'ok' }, (e) => { r = e.name }) }`
const pages = {
  '/site': () => `<!doctype html><title>site</title><body style="height:600px">site<script>${CAM}</script>`,
  // puts a question up, takes it down again with a navigation that never replaces the page, and so on
  '/loop': () => `<!doctype html><title>loop</title><body style="height:600px"><script>${CAM}
window.go = () => { cam(); setTimeout(() => { location.href = '/nocontent' }, 400) }
go(); window.timer = setInterval(go, 900)
</script>`,
  // asks as it loads; the whole page is a link to the next one
  '/walk': (q) => `<!doctype html><title>walk${q}</title><body style="margin:0"><a href="/walk?${Number(q.slice(1) || 0) + 1}" style="display:block;height:600px">next</a><script>${CAM}
cam()</script>`
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  if (u.pathname === '/nocontent') return void res.writeHead(204).end()
  const body = pages[u.pathname]
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(body ? body(u.search) : 'missing')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
port = server.address().port
const sites = await serveExampleSites()

const t = await launch({ require: [path.join(repo, 'tests/fixtures/permission-handlers.cjs')], log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const promptIn = (s, i = 0) => (s.windows[i]?.overlay?.kind === 'permission' ? s.windows[i].overlay : null)
const pageJs = (prefix, js, gesture = false) =>
  ev(({ webContents }, [p, c, g]) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
    return wc ? wc.executeJavaScript(c, g) : '__gone__'
  }, [prefix, js, gesture])
async function open(url) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title && s.windows[0].activeItemId === id && !s.windows[0].tabs[id]?.loading, 'loaded ' + url)
  await sleep(300)
  return id
}
const click = async (x, y) => {
  const id = (await t.state()).windows[0].id
  await ev((_e, [i, evs]) => globalThis.__swyr.sendInputIn(i, 'page', evs), [id, [
    { type: 'mouseMove', x, y },
    { type: 'mouseDown', x, y, button: 'left', clickCount: 1 },
    { type: 'mouseUp', x, y, button: 'left', clickCount: 1 }
  ]])
  await sleep(200)
}
const getPrompt = (win = 0, ms = 5000) => t.waitFor((s) => promptIn(s, win), 'a prompt', ms).then((s) => promptIn(s, win), () => null)
const noPrompt = async (win = 0, ms = 900) => {
  await sleep(ms)
  return promptIn(await t.state(), win)
}
/** how many different prompts come up in the front window within ms */
const promptsWithin = async (ms) => {
  const ids = new Set()
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const p = promptIn(await t.state())
    if (p) ids.add(p.promptId)
    await sleep(60)
  }
  return ids.size
}
/** leave nothing on screen for the next check */
const clear = async () => {
  for (let i = 0; i < 5; i++) {
    const p = promptIn(await t.state())
    if (!p) return
    await t.dispatch('permission.respond', { allow: false, promptId: p.promptId, remember: false })
    await sleep(200)
  }
}
const close = async (...ids) => {
  for (const id of ids) await t.dispatch('tab.close', { id })
  await sleep(200)
}

try {
  await t.waitFor((s) => s.windows?.length === 1, 'started')

  await check('L1 a page that puts its question up and takes it down again and again is stopped until the person clicks', async () => {
    const id = await open(A('/loop'))
    const n = await promptsWithin(7000)
    console.log('prompts in 7 s:', n)
    assert.ok(n >= 1 && n <= 3, `${n} prompts`)
    assert.equal(await promptsWithin(2500), 0, 'stopped')
    await click(50, 50)
    assert.equal(await promptsWithin(3500), 1, 'one more after a click')
    await pageJs(A('/loop'), 'clearInterval(timer); 1')
    await sleep(600)
    await pageJs(A('/loop'), 'cam(); 1')
    assert.equal(await noPrompt(), null, 'still stopped')
    await t.dispatch('tab.reload', {})
    assert.ok(await getPrompt(), 'a Reload by the person starts it over')
    await close(id)
  })
  await clear()
  await check('L2 a site whose pages ask as they load still asks when the person goes on by its links', async () => {
    const id = await open(A('/walk'))
    for (let i = 1; i <= 5; i++) {
      assert.ok(await getPrompt(), `page ${i} asks`)
      await click(50, 300)
      await t.waitFor((s) => s.items.find((x) => x.id === id)?.url.endsWith(`?${i}`), `page ${i + 1}`)
      await sleep(300)
    }
    assert.ok(await getPrompt(), 'the last page asks')
    await close(id)
  })
  await clear()

  await check('A1 an answered prompt leaves the screen while another tab\'s question waits in the background', async () => {
    const one = await open(A('/site?one'))
    await pageJs(A('/site?one'), 'cam(); 1', true)
    const waits = await getPrompt()
    assert.ok(waits, 'the first tab asks')
    const two = await open(sites.com + '/two')
    assert.equal(promptIn(await t.state()), null, 'its question waits')
    await pageJs(sites.com + '/two', `navigator.geolocation.getCurrentPosition(() => 0, () => 0); 1`, true)
    const p = await getPrompt()
    assert.equal(p?.permission, 'location')
    await t.dispatch('permission.respond', { allow: false, promptId: p.promptId })
    assert.equal(await noPrompt(), null, 'nothing is left on screen')
    assert.equal(await pageJs(A('/site?one'), 'r'), 'pending', 'the other question still waits')
    await t.dispatch('tab.activate', { id: one })
    assert.equal((await getPrompt())?.promptId, waits.promptId, 'and comes back with its tab')
    await close(one, two)
  })
  await clear()

  await check('V1 a page is refused view-source: of what it may not go to', async () => {
    const web = 'https://example.com/'
    for (const inner of ['swyr://settings/', 'file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,x', 'view-source:swyr://settings/', ' SWYR://settings/']) assert.equal(webContentMayNavigate('view-source:' + inner, web), false, inner)
    assert.equal(webContentMayNavigate('view-source:https://example.org/', web), true, 'a web page')
    assert.equal(webContentMayNavigate('view-source:file:///tmp/b.html', 'view-source:file:///tmp/a.html'), true, 'a local file from one')
    assert.equal(webContentMayNavigate('view-source:'.repeat(4) + web, web), true, 'four in a row')
    for (const n of [5, 20000]) assert.equal(webContentMayNavigate('view-source:'.repeat(n) + web, web), false, `${n} in a row`)
    for (const is of [isCodeUrl, isScriptUrl]) {
      assert.equal(is('view-source:'.repeat(4) + web), false, `${is.name}: four in a row`)
      assert.equal(is('view-source:'.repeat(4) + 'javascript:alert(1)'), true, `${is.name}: a script behind four`)
      for (const n of [5, 20000]) assert.equal(is('view-source:'.repeat(n) + web), true, `${is.name}: ${n} in a row`)
    }
  })

  await check('H1 sftp, scp and the like, schemes carried over ssh and an editor\'s remote links are not handed to an app', async () => {
    const never = ['sftp', 'SFTP', 'ftps', 'scp', 'rsh', 'mosh', 'rsync', 'git+ssh', 'svn+ssh', 'ssh+custom', 'sftp-x', 'vscode-remote', 'cursor-remote', 'vnc-x']
    assert.deepEqual(never.filter((s) => appForLink(`${s}://host/path`, () => 'Some App.app') !== null || !neverAppScheme(s)), [])
    for (const s of ['x-some-sign-in', 'sshow', 'cursory', 'ideas']) assert.equal(appForLink(`${s}://go`, () => 'Sign In.app'), 'Sign In', s)
  })

  const frameJs = (prefix, frameUrl, js) =>
    ev(({ webContents }, [p, f, c]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
      const fr = wc?.mainFrame.framesInSubtree.find((x) => x !== wc.mainFrame && x.url.startsWith(f))
      return fr ? fr.executeJavaScript(c, true) : '__gone__'
    }, [prefix, frameUrl, js])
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
  await check('K1 after three app link questions closed or blocked in a tab the next asks only after a click', async () => {
    const page = A('/site?k')
    const frame = sites.com + '/k'
    const id = await open(page)
    await pageJs(page, `{ const f = document.createElement('iframe'); f.src = ${JSON.stringify(frame)}; document.body.append(f) } 1`)
    await until(() => frameJs(page, frame, '1'), (x) => x === 1, 'the frame')
    const go = (scheme) => `location.href = '${scheme}:launch?x'; 1`
    const refuse = async (what, how) => {
      const p = await getPrompt()
      assert.ok(p?.app, what + ' asks')
      if (how === 'close') await t.dispatch('overlay.close', {})
      else await t.dispatch('permission.respond', { allow: false, promptId: p.promptId })
      await sleep(300)
    }
    await pageJs(page, go('x-swyr-test-app'))
    await refuse('the first', 'close')
    await pageJs(page, go('x-swyr-test-other'))
    await refuse('the second', 'block')
    await frameJs(page, frame, go('x-swyr-test-app'))
    await refuse('the third', 'close')
    await frameJs(page, frame, go('x-swyr-test-other'))
    assert.equal(await noPrompt(), null, 'no fourth without a click')
    await click(400, 400)
    await frameJs(page, frame, go('x-swyr-test-other'))
    assert.equal((await getPrompt())?.app, 'swyr Other App', 'it asks after a click')
    await clear()
    await t.dispatch('siteSettings.setAppLink', { origin: new URL(page).origin, scheme: 'x-swyr-test-other', value: null })
    await close(id)
  })
  await clear()

  /** a frame with the camera handed to it, added in the page or in one of its frames; ready once it can ask */
  const addFrame = `((u) => { const f = document.createElement('iframe'); f.allow = 'camera'; f.src = u; document.body.append(f) })`
  const ready = (page, frame) => until(() => frameJs(page, frame, `${CAM}; typeof cam`), (x) => x === 'function', 'the frame ' + frame)
  await check('T1 what the page was allowed holds in a frame of its own, not in a third site\'s inside that frame', async () => {
    const page = sites.com + '/t1'
    const hostOf = (o) => new URL(o).host
    const id = await open(page)
    await t.dispatch('siteSettings.setPermission', { origin: sites.com, permission: 'camera', value: 'allow' })
    await pageJs(page, `${addFrame}(${JSON.stringify(sites.org + '/mid')}); 1`)
    await ready(page, sites.org)
    await frameJs(page, sites.org, 'cam(); 1')
    assert.equal(await until(() => frameJs(page, sites.org, 'r'), (x) => x !== 'pending', 'the camera'), 'ok', 'the frame of the page')
    await frameJs(page, sites.org, `${addFrame}(${JSON.stringify(sites.net + '/deep')}); 1`)
    await ready(page, sites.net)
    await frameJs(page, sites.net, 'cam(); 1')
    const p = await getPrompt()
    assert.deepEqual([p?.host, p?.embeddedIn], [hostOf(sites.net), hostOf(sites.com)], 'the third site asks: ' + (await frameJs(page, sites.net, 'r')))
    await clear()
    // the same site in a frame of the page itself
    await close(id)
    const again = await open(page)
    await pageJs(page, `${addFrame}(${JSON.stringify(sites.net + '/direct')}); 1`)
    await ready(page, sites.net)
    await frameJs(page, sites.net, 'cam(); 1')
    assert.equal(await until(() => frameJs(page, sites.net, 'r'), (x) => x !== 'pending', 'the camera'), 'ok', 'handed on by the page itself')
    await t.dispatch('siteSettings.setPermission', { origin: sites.com, permission: 'camera', value: null })
    await close(again)
  })
  await clear()
} finally {
  await t.close()
  server.close()
  sites.close()
}
if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('perm50-e2e: all passed')
