// Headless flows for Split View, pinned tab navigation and media (round 2a). Captures land in SWYR_TEST_OUT.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { serveExampleSites } from './example-sites.mjs'
import { launch, sleep, tmpDir } from './harness.mjs'

const out = process.env.SWYR_TEST_OUT || tmpDir('swyr-views-')
fs.mkdirSync(out, { recursive: true })
const frame = (name) => path.join(out, name + '.png')

// example.com, .org and .net come from this process, so no step waits on the live sites
const site = await serveExampleSites()
const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
const step = (name) => console.log('step', name)
const split = (s) => s.items.find((i) => i.kind === 'split')
const tabJs = (itemId, code) =>
  t.app.evaluate(({ webContents }, [url, js]) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(url))
    return wc ? wc.executeJavaScript(js, true) : 'no-contents'
  }, [itemId, code])
const key = (urlPrefix, keyCode, modifiers) =>
  t.app.evaluate(({ webContents }, [u, k, m]) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))
    wc.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers: m })
    wc.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers: m })
  }, [urlPrefix, keyCode, modifiers])

try {
  let s = await t.waitFor((s) => s.windows?.length === 1, 'initial state')
  await t.dispatch('space.edit', { theme: { appearance: 'light' } })

  step('split.add without an item adds a new tab pane')
  await t.dispatch('tab.new', { url: site.com })
  s = await t.waitFor((s) => s.items.some((i) => /Example/.test(i.title)), 'tab 1')
  const first = s.items[0]
  await t.dispatch('split.add')
  s = await t.waitFor((s) => split(s)?.panes.itemIds.length === 2, 'split of 2')
  assert.equal(s.windows[0].activeItemId, split(s).id)
  assert.equal(s.windows[0].focusedPane, 1)
  assert.equal(split(s).section, 'today')
  assert.equal(s.windows[0].paneRects.length, 2)
  assert.equal(s.windows[0].dividers.length, 1)
  const [r0, r1] = s.windows[0].paneRects
  assert.equal(r1.x - (r0.x + r0.width), 6, '6 px gap')

  step('navigate the focused pane, focus by shortcut, swap, ratios')
  await t.dispatch('tab.navigate', { input: `example.org:${site.port}` })
  s = await t.waitFor((s) => s.items.some((i) => /example\.org/.test(i.url) && i.parentId === split(s).id), 'pane navigated')
  await key('swyr://shell', '1', ['control', 'shift'])
  s = await t.waitFor((s) => s.windows[0].focusedPane === 0, 'ctrl+shift+1')
  assert.match(split(s).url, /example\.com/, 'split mirrors the focused pane url')
  await key('swyr://shell', ']', ['control', 'shift'])
  s = await t.waitFor((s) => s.windows[0].focusedPane === 1, 'ctrl+shift+]')
  await t.dispatch('split.swap', { from: 1, to: 2 })
  s = await t.state()
  assert.equal(split(s).panes.itemIds[1], first.id)
  assert.equal(s.windows[0].focusedPane, 0)
  const ratios = await t.dispatch('split.setRatios', { ratios: [0.95, 0.05] })
  assert.ok(Math.abs(ratios[0] - 0.8) < 1e-6 && Math.abs(ratios[1] - 0.2) < 1e-6, 'clamped to 80/20: ' + ratios)
  const dragged = await t.dispatch('split.setRatios', { divider: 0, pos: 600, layout: 'horizontal' })
  assert.ok(dragged[0] > 0.2 && dragged[0] < 0.5, 'divider drag ' + dragged)

  step('ctrl+shift+= adds a third pane, four is the max')
  await key('swyr://shell', '=', ['control', 'shift'])
  s = await t.waitFor((s) => split(s)?.panes.itemIds.length === 3, 'ctrl+shift+=')
  assert.ok(await t.dispatch('split.add'))
  assert.equal(await t.dispatch('split.add'), false, 'max 4 panes')
  s = await t.state()
  assert.equal(split(s).panes.itemIds.length, 4)
  await t.dispatch('split.setLayout', { layout: 'vertical' })
  await sleep(600)
  await t.capture(frame('v01-split4-vertical'))

  step('cmd+w closes the focused pane only; closing to one pane dissolves the split')
  await t.dispatch('split.setLayout', { layout: 'horizontal' })
  await t.dispatch('tab.close')
  s = await t.waitFor((s) => split(s)?.panes.itemIds.length === 3, 'cmd+w closed a pane')
  assert.equal(s.archive.at(-1).reason, 'closed')
  await t.dispatch('split.remove')
  await t.dispatch('split.remove', { keep: true })
  s = await t.waitFor((s) => !split(s), 'dissolved')
  assert.ok(s.items.every((i) => !i.parentId), 'no orphans')
  assert.equal(s.windows[0].paneRects.length, 1)

  step('drag-to-split drop and pane activation')
  const ids = s.items.filter((i) => i.section === 'today').map((i) => i.id)
  await t.dispatch('tab.activate', { id: ids[0] })
  await t.waitIdle()
  await t.dispatch('split.dropZones', { show: true })
  s = await t.state()
  assert.equal(s.windows[0].overlay?.kind, 'splitDrop')
  await sleep(400)
  await t.capture(frame('v02-drop-zones'))
  await t.dispatch('split.drop', { itemId: ids[1], edge: 'left' })
  s = await t.waitFor((s) => split(s)?.panes.itemIds[0] === ids[1], 'dropped on the left')
  assert.equal(s.windows[0].overlay, null)
  await t.dispatch('tab.new', { url: 'swyr://newtab' })
  await t.dispatch('tab.activate', { id: ids[0] })
  s = await t.state()
  assert.equal(s.windows[0].activeItemId, split(s).id, 'activating a pane activates its split')
  assert.equal(s.windows[0].focusedPane, 1)

  step('pinning the split pins its panes; closing the split row archives everything')
  await t.dispatch('tab.pin')
  s = await t.waitFor((s) => split(s)?.section === 'pinned' && s.items.filter((i) => i.parentId === split(s).id).every((i) => i.section === 'pinned'), 'pinned split')
  await t.dispatch('tab.unpin')
  s = await t.waitFor((s) => split(s)?.section === 'today', 'unpinned split')
  const sp = split(s)
  await t.dispatch('tab.close', { id: sp.id })
  s = await t.waitFor((s) => !split(s) && !s.items.some((i) => i.parentId === sp.id), 'split archived')
  s = await t.waitFor((s) => sp.panes.itemIds.every((id) => !s.windows[0].loaded.includes(id)), 'pane views released')

  step('a cross-site link in a pinned tab navigates the pinned tab itself; its window.open opens a tab')
  await t.dispatch('tab.new', { url: site.com + '/pinned' })
  s = await t.waitFor((s) => s.items.some((i) => /example\.com:\d+\/pinned/.test(i.url) && /Example/.test(i.title)), 'pinned page')
  const pin = s.items.find((i) => /example\.com:\d+\/pinned/.test(i.url))
  await t.dispatch('tab.pin', { id: pin.id })
  await tabJs(site.com + '/pinned', `location.href = '${site.org}/from-pinned'; 1`)
  s = await t.waitFor((s) => /example\.org:\d+\/from-pinned/.test(s.items.find((i) => i.id === pin.id)?.url ?? ''), 'the pinned tab followed the link')
  assert.equal(s.windows[0].overlay, null, 'no overlay')
  assert.equal(s.windows.length, 1, 'no other window')
  // a click in the page first: swyr's popup blocker lets a page open a window only right after a person acts in it
  await t.app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 5, y: 5, button: 'left', clickCount: 1 })
  }, site.org + '/from-pinned')
  await tabJs(site.org + '/from-pinned', `window.open('${site.net}/popup'); 1`)
  s = await t.waitFor((s) => s.items.some((i) => /example\.net:\d+\/popup/.test(i.url) && i.section === 'today'), 'a tab from window.open')
  assert.equal(s.windows[0].overlay, null, 'no overlay')

  step('media: playing tab shows in the sidebar from another tab; toggle pauses it')
  await t.dispatch('tab.new', { url: site.com + '/media' })
  await t.waitFor((s) => s.items.some((i) => /example\.com:\d+\/media/.test(i.url) && /Example/.test(i.title)), 'media page')
  const played = await tabJs(
    site.com + '/media',
    `(() => {
      const rate = 8000, n = rate * 3, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf)
      const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
      w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true)
      v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true)
      v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true)
      for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(i / 4) * 300, true)
      const a = document.createElement('audio')
      a.src = URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))
      a.loop = true
      document.body.appendChild(a)
      return a.play().then(() => 'playing', (e) => String(e))
    })()`
  )
  assert.equal(played, 'playing')
  s = await t.waitFor((s) => s.windows[0].media?.playing, 'media runtime')
  const mediaId = s.windows[0].media.itemId
  await t.dispatch('settings.set', { pipAuto: true })
  await t.dispatch('tab.activate', { id: s.items.find((i) => /example\.net:\d+\/popup/.test(i.url)).id })
  s = await t.state()
  assert.notEqual(s.windows[0].activeItemId, mediaId)
  assert.ok(s.windows[0].loaded.includes(mediaId), 'playing tab stays loaded')
  await sleep(700)
  await t.capture(frame('v04-media-bar'))
  assert.equal(await t.dispatch('media.toggle'), 'paused')
  s = await t.waitFor((s) => s.windows[0].media && !s.windows[0].media.playing, 'paused')
  await t.dispatch('media.close')
  s = await t.waitFor((s) => !s.windows[0].media, 'media cleared')

  console.log(`views: passed, frames in ${out}`)
} finally {
  await t.close()
  site.close()
}
