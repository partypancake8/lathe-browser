// A page nobody can see (one with no tab that is in no window) gets no dialog box of the engine's own. A hidden launch with
// a temporary profile, a local server and an extension made here. A test run keeps every such box off the screen, so a
// stand-in takes the place of the engine's own dialog handler in each page made after the start: it notes the page and
// answers as someone who presses OK would.
//   A1  alert() and confirm() of an extension's sign-in page out of sight: the engine's handler is not asked, confirm() is
//       false, and the sign-in goes on to its end
//   A2  the same asked by a frame of another origin in that page, and its prompt() is null
//   A3  a beforeunload handler of such a page does not hold the page (a guard: this passed before too)
//   B1  a sign-in page in a tab still asks on lathe's own sheet, and the answers given there reach the page
//   C1  the side panel of a tab: while it is on screen its confirm() goes to the engine's handler, as before; once another
//       tab is in front it does not, and is false; back on screen it does again
//   D1  a page with a window of its own still goes to the engine's handler
// HIDALERT_ONLY=A1[,A2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('hidalert196', 5)
const only = (process.env.HIDALERT_ONLY || '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 24).join('\n    '))
  }
}
async function until(fn, label, ms = 12000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

let back = ''
/** goes to the redirect address with what came back, once the page has loaded */
const go = () => `const go = (said) => { const on = () => setTimeout(() => { location.href = ${JSON.stringify(back)} + said }, 50); document.readyState === 'complete' ? on() : addEventListener('load', on) }`
const PAGES = {
  '/two': () => `<script>${go()}; alert('one'); go('?c=' + confirm('two'))</script>`,
  '/three': () => `<script>${go()}; alert('one'); const c = confirm('two'); go('?c=' + c + '&p=' + prompt('three', 'text'))</script>`,
  '/framed': () => `<script>${go()}; onmessage = (e) => go(e.data)</script><iframe src="http://localhost:${port}/frame"></iframe>`,
  '/frame': () => `<script>alert('one'); const c = confirm('two'); parent.postMessage('?c=' + c + '&p=' + prompt('three', 'text'), '*')</script>`,
  '/hold': () => `<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'stay' }); setTimeout(() => { location.href = '/after' }, 50)</script>`,
  '/after': () => `<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'stay' }); location.href = ${JSON.stringify(back)} + '?after'</script>`
}
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(`<!doctype html><title>page ${p.slice(1)}</title><p>page</p>${PAGES[p]?.() ?? ''}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const { port } = server.address()
const at = (p) => `http://127.0.0.1:${port}/${p}`

const extDir = path.join(tmpDir('swyr-hidalert196-'), 'ext')
fs.mkdirSync(extDir)
for (const [name, text] of Object.entries({
  'manifest.json': JSON.stringify({ manifest_version: 3, name: 'hidalert196', version: '1.0', background: { service_worker: 'sw.js' }, permissions: ['sidePanel', 'tabs', 'identity'], action: {} }),
  'sw.js': `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
chrome.tabs.onUpdated.addListener((tabId, _c, tab) => {
  if (/\\/own/.test(tab.url ?? '')) chrome.sidePanel.setOptions({ tabId, path: 'panel.html', enabled: true })
})`,
  'panel.html': '<!doctype html><title>panel</title><p>panel</p>',
  'driver.html': '<!doctype html><title>driver</title>'
})) fs.writeFileSync(path.join(extDir, name), text)

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
try {
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  // first in line, so that lathe finds the stand-in where it would find the engine's handler
  await ev(({ app }) => {
    globalThis.__asked = []
    app.prependListener('web-contents-created', (_e, wc) => {
      if (!wc.listenerCount('-run-dialog')) return
      wc.removeAllListeners('-run-dialog')
      wc.on('-run-dialog', (info, answer) => {
        globalThis.__asked.push({ page: wc.getURL(), kind: info.dialogType, text: info.messageText })
        answer(true, 'typed')
      })
    })
  })
  /** what reached the engine's handler since the last call */
  const asked = () => ev(() => globalThis.__asked.splice(0))
  const ext = await t.dispatch('extensions.loadUnpacked', { path: extDir })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the extension loaded')
  back = `https://${ext.id}.chromiumapp.org/cb`
  const profile = (await t.state()).profiles.find((p) => !p.incognito)
  const signIn = (url, interactive) =>
    ev(
      async ({ BrowserWindow }, a) => {
        const win = new BrowserWindow({ show: false, webPreferences: { partition: a.partition, sandbox: true, contextIsolation: true } })
        try {
          await win.loadURL(`chrome-extension://${a.id}/driver.html`)
          return await win.webContents.executeJavaScript(`chrome.identity.launchWebAuthFlow(${JSON.stringify(a.details)}).catch((e) => 'error: ' + e.message)`, true)
        } finally {
          win.destroy()
        }
      },
      { id: ext.id, partition: profile.partition || `persist:profile-${profile.id}`, details: { url, interactive } }
    )

  for (const [id, page, said, label] of [
    ['A1', 'two', '?c=false', 'a sign-in page out of sight that asks is answered at once, without the engine'],
    ['A2', 'framed', '?c=false&p=null', 'the same for a frame of another origin in it']
  ]) {
    await part(id, label, async () => {
      await asked()
      const url = await signIn(at(page), false)
      const seen = await asked()
      console.log(id, JSON.stringify({ url, seen }))
      assert.deepEqual(seen, [], 'the engine was asked for a dialog box')
      assert.equal(url, back + said)
    })
  }

  await part('A3', 'a beforeunload handler does not hold a sign-in page out of sight', async () => {
    await asked()
    const before = (await ev(() => globalThis.__swyr.leaveLog())).length
    const url = await signIn(at('hold'), false)
    console.log('A3', JSON.stringify({ url, objections: (await ev(() => globalThis.__swyr.leaveLog())).slice(before) }))
    assert.equal(url, `${back}?after`)
    assert.deepEqual(await asked(), [])
  })

  await part('B1', "a sign-in page in a tab asks on lathe's own sheet", async () => {
    await asked()
    const flow = signIn(at('three'), true)
    const kinds = []
    for (const kind of ['alert', 'confirm', 'prompt']) {
      const sheet = await until(async () => {
        const o = (await t.state()).windows[0].overlay
        return o?.kind === 'dialog' && o.dialog === 'jsDialog' && o.jsKind === kind && o
      }, `the ${kind} sheet`)
      kinds.push(sheet.jsKind)
      await until(() => t.dispatch('page.dialogRespond', { promptId: sheet.promptId, ok: true, text: 'mine' }), `${kind} answered`)
    }
    assert.equal(await flow, `${back}?c=true&p=mine`)
    assert.deepEqual(kinds, ['alert', 'confirm', 'prompt'])
    assert.deepEqual(await asked(), [], 'the engine was asked for a dialog box')
  })

  await part('C1', 'a side panel asks through the engine while it is on screen, and not while another tab is in front', async () => {
    const own = await t.dispatch('tab.new', { url: at('own') })
    await t.waitFor((s) => s.items.find((i) => i.id === own)?.title === 'page own', 'the tab')
    const shown = () => ev((_e, j) => globalThis.__swyr.sidePanelEval(j), 'document.title').catch(() => null)
    // its worker has set the panel of this tab
    await sleep(1500)
    assert.equal(await t.dispatch('extensions.openPopup', { id: ext.id }), true)
    await until(async () => (await shown()) === 'panel', 'the panel')
    const panelAsks = () =>
      ev(async ({ webContents }, u) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
        return wc ? wc.executeJavaScript("confirm('sure?')") : 'no panel page'
      }, `chrome-extension://${ext.id}/panel.html`)
    await asked()
    assert.equal(await panelAsks(), true, 'on screen')
    assert.equal((await asked()).length, 1, 'on screen the engine is asked')
    await t.dispatch('tab.new', { url: at('other') })
    await until(async () => (await shown()) !== 'panel', 'the panel out of sight')
    const answer = await panelAsks()
    const seen = await asked()
    console.log('C1', JSON.stringify({ answer, seen }))
    assert.deepEqual(seen, [], 'the engine was asked for a dialog box')
    assert.equal(answer, false)
    await t.dispatch('tab.activate', { id: own })
    await until(async () => (await shown()) === 'panel', 'the panel again')
    assert.equal(await panelAsks(), true, 'on screen again')
    assert.equal((await asked()).length, 1)
  })

  await part('D1', 'a page with a window of its own asks through the engine, as before', async () => {
    await asked()
    const answer = await ev(async ({ BrowserWindow }, url) => {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
      try {
        await win.loadURL(url)
        return await win.webContents.executeJavaScript("confirm('sure?')")
      } finally {
        win.destroy()
      }
    }, at('window'))
    assert.equal(answer, true)
    assert.equal((await asked()).length, 1)
  })
} finally {
  await t.close().catch(() => undefined)
  server.close()
}
if (failed.length) {
  console.log(`\nhidalert196 failed parts: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('hidalert196-e2e: all passed')
