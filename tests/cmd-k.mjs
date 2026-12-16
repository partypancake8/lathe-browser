// Cmd+K edits the current tab's URL: pressed inside page content it opens the in-shell command bar (no popup or new
// window) on the tab's URL with all of it selected; typing replaces it and Enter loads the result in the same tab;
// Escape closes it and changes nothing. A blank tab or a swyr:// page opens the bar empty. Cmd+L still opens it, and
// the File menu lists the key. One hidden launch; pages come from 127.0.0.1, nothing needs the network.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('cmd-k', 4)

const server = http.createServer((req, res) => {
  const name = req.url.replace(/[^a-z]/gi, '') || 'root'
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
  res.end(`<!doctype html><meta charset="utf-8"><title>${name}</title><h1>${name}</h1>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const P = (p) => `http://127.0.0.1:${server.address().port}${p}`

const step = (name) => console.log('step', name)
const win = (s) => s.windows[0]
const active = (s) => s.items.find((i) => i.id === win(s).activeItemId)
const barOpen = (s) => win(s).overlay?.kind === 'commandbar'

let t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  /** key events sent to the first contents whose URL starts with prefix (a page, the shell or the overlay) */
  const send = (prefix, events) =>
    t.app.evaluate(async ({ webContents }, [p, evs]) => {
      for (let i = 0; i < 100; i++) {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p) && !w.isLoading())
        if (wc) {
          for (const e of evs) {
            if (e.text) wc.insertText(e.text)
            else wc.sendInputEvent(e)
            await new Promise((r) => setTimeout(r, 30))
          }
          return true
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      return false
    }, [prefix, events])
  const key = (keyCode, modifiers = []) => [
    { type: 'keyDown', keyCode, modifiers },
    { type: 'keyUp', keyCode, modifiers }
  ]
  const overlayJs = (code) =>
    t.app.evaluate(({ webContents }, c) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
      return wc ? wc.executeJavaScript(c, true) : null
    }, code)
  const inputState = () =>
    overlayJs(`(() => { const el = document.querySelector('[cmdk-input]'); return el && { focused: document.activeElement === el, value: el.value, start: el.selectionStart, end: el.selectionEnd } })()`)
  const windowCount = () => t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)

  step('the key table and the File menu carry Cmd+K')
  const table = await t.dispatch('shortcuts.list')
  const k = table.find((b) => b.id === 'commandbar.editUrl')
  assert.equal(k.accelerator, 'Cmd+K')
  assert.equal(k.command, 'commandbar.open')
  assert.equal(table.find((b) => b.id === 'commandbar.current').accelerator, 'Cmd+L')
  const fileItems = await t.app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().items.find((m) => m.label === 'File').submenu.items.map((x) => ({ label: x.label, accelerator: x.accelerator ?? null }))
  )
  assert.deepEqual(fileItems.find((x) => x.label === 'Edit Current URL'), { label: 'Edit Current URL', accelerator: 'Cmd+K' })
  assert.deepEqual(fileItems.find((x) => x.label === 'Open Location'), { label: 'Open Location', accelerator: 'Cmd+L' })

  step('Cmd+K from inside the page opens the bar on the URL, all selected')
  await t.dispatch('tab.new', { url: P('/alpha') })
  let s = await t.waitFor((s) => active(s)?.url === P('/alpha') && active(s)?.title === 'alpha', 'alpha loaded')
  await t.waitIdle()
  const tabId = win(s).activeItemId
  const itemCount = s.items.length
  const windows = await windowCount()
  assert.ok(await send(P('/alpha'), key('K', ['meta'])))
  s = await t.waitFor((s) => barOpen(s), 'bar open via Cmd+K', 5000)
  assert.equal(win(s).overlay.mode, 'current')
  assert.equal(win(s).overlay.query, P('/alpha'))
  let input = null
  for (let i = 0; i < 40 && !(input?.focused && input.value); i++) {
    await sleep(100)
    input = await inputState()
  }
  assert.deepEqual(input, { focused: true, value: P('/alpha'), start: 0, end: P('/alpha').length }, 'URL in the field, fully selected')
  assert.equal(await windowCount(), windows, 'no new window')

  step('Escape closes it and changes nothing')
  assert.ok(await send('swyr://overlay', key('Escape')))
  s = await t.waitFor((s) => !barOpen(s), 'bar closed by Escape', 5000)
  assert.equal(win(s).activeItemId, tabId)
  assert.equal(active(s).url, P('/alpha'))
  assert.equal(s.items.length, itemCount)

  step('typing over the selection and Enter loads it in the same tab')
  assert.ok(await send(P('/alpha'), key('K', ['meta'])))
  await t.waitFor((s) => barOpen(s), 'bar open again', 5000)
  for (let i = 0; i < 40 && !(await inputState())?.focused; i++) await sleep(100)
  assert.ok(await send('swyr://overlay', [{ text: P('/beta') }]))
  for (let i = 0; i < 40 && (await inputState())?.value !== P('/beta'); i++) await sleep(100)
  assert.equal((await inputState()).value, P('/beta'), 'typed text replaced the whole URL')
  await sleep(300)
  assert.ok(await send('swyr://overlay', key('Return')))
  s = await t.waitFor((s) => !barOpen(s) && s.items.find((i) => i.id === tabId)?.url === P('/beta'), 'beta loaded in place', 10000)
  assert.equal(win(s).activeItemId, tabId, 'same tab')
  assert.equal(s.items.length, itemCount, 'no new tab')
  assert.equal(await windowCount(), windows, 'no new window')

  step('Cmd+L still opens the bar on this tab')
  await t.waitIdle()
  assert.ok(await send(P('/beta'), key('L', ['meta'])))
  s = await t.waitFor((s) => barOpen(s), 'bar open via Cmd+L', 5000)
  assert.equal(win(s).overlay.mode, 'current')
  assert.equal(win(s).overlay.query, P('/beta'))
  await t.dispatch('commandbar.close')
  await t.waitFor((s) => !barOpen(s), 'closed', 5000)

  step('a swyr:// page and a blank new tab open the bar empty')
  await t.dispatch('tab.navigate', { url: 'swyr://settings' })
  await t.waitFor((s) => /^swyr:\/\/settings/.test(active(s)?.url || ''), 'settings')
  await t.waitIdle()
  assert.ok(await send('swyr://settings', key('K', ['meta'])))
  s = await t.waitFor((s) => barOpen(s), 'bar open on settings', 5000)
  assert.equal(win(s).overlay.query, '')
  await t.dispatch('commandbar.close')
  await t.waitFor((s) => !barOpen(s), 'closed', 5000)
  await t.dispatch('tab.new')
  await t.waitFor((s) => /^swyr:\/\/newtab/.test(active(s)?.url || ''), 'new tab')
  await t.waitIdle()
  assert.ok(await send('swyr://newtab', key('K', ['meta'])))
  s = await t.waitFor((s) => barOpen(s), 'bar open on a new tab', 5000)
  assert.equal(win(s).overlay.query, '')
  await t.dispatch('commandbar.close')

  console.log('cmd-k: all checks passed')
} finally {
  await t.close()
  server.close()
}
process.exit(0)
