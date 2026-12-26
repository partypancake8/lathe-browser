// Windows, dialogs and archiving (BUGS.md rows 420 to 425), each checked in hidden launches with temporary profiles
// and local pages only.
//   W1  a private window's space stays in the live state while state.json is written (only the file leaves it out)
//   W2  reading the state while a window closes (in its closed event, and in the same tick as the close) never throws
//       and never lists the closing window
//   W3  a page dialog: Escape and Cancel work at once; an Enter held down (auto-repeat) never answers it, a fresh
//       Enter does
//   W4  Archive All Today Tabs: a Stay keeps only that tab, the next tab is still asked and the rest are archived; a
//       second Archive All or Delete Space while one is asking does nothing
//   W9  Archive All Today Tabs with Stay answers (BUGS.md rows 560 to 562): only the tabs answered Stay are kept, in
//       their order, and every other tab goes in one archive step; all Stay archives nothing; a window closed while a
//       question is up archives nothing more than the answers given
//   W5  automatic archiving probes a tab with unsaved work at most once an hour, and never probes a tab playing media
//   W8  (in W3) a Space held down as a dialog appears never presses its button; a fresh Space does
//   W7  a permission prompt: Escape and Block deny at once; Allow, Enter and a held Enter's auto-repeat do nothing while
//       it is new, and Enter never allows
//   W6  qa/tmp.mjs removes the folders it made at exit, keeps them with SWYR_TEST_KEEP=1, and removes nothing else
// WIN2_ONLY=W3[,W4] runs only those parts; every part runs even when an earlier one failed, and the run fails at the
// end.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('win2', 12)
const only = (process.env.WIN2_ONLY || '').split(',').filter(Boolean)
const want = (id) => !only.length || only.includes(id)
const failures = []
async function part(name, fn) {
  const id = name.split(' ')[0]
  if (!want(id)) return
  console.log('win2:', name)
  try {
    await fn()
    console.log('win2: PASS', name)
  } catch (err) {
    console.log('win2: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

/** a short looping tone (8 kHz, 8-bit mono) for a page that plays audio */
function tone() {
  const n = 16000
  const b = Buffer.alloc(44 + n)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(8000, 28)
  b.writeUInt16LE(1, 32)
  b.writeUInt16LE(8, 34)
  b.write('data', 36)
  b.writeUInt32LE(n, 40)
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(60 * Math.sin((i / 8000) * 2 * Math.PI * 440))
  return b
}
const WAV = tone()
/** a beforeunload handler that counts how often it ran (window.__probes) and asks to stay */
const COUNTED = `<script>window.__probes = 0; addEventListener('beforeunload', (e) => { window.__probes++; e.preventDefault(); e.returnValue = '' })</script>`

const server = http.createServer((req, res) => {
  const url = req.url || '/'
  const name = url.replace(/[^a-z0-9]/gi, '')
  if (url.startsWith('/tone.wav')) {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': WAV.length })
    return res.end(WAV)
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (url.startsWith('/hostile'))
    return res.end(`<!doctype html><title>Hostile</title><input id="f" style="display:block;width:300px;height:60px"><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`)
  if (url.startsWith('/counted')) return res.end(`<!doctype html><title>Counted</title>${COUNTED}`)
  if (url.startsWith('/media')) return res.end(`<!doctype html><title>Media</title><audio id="a" src="/tone.wav" loop></audio>${COUNTED}`)
  res.end(`<!doctype html><title>${name}</title><p>page ${name}</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port
/** more origins for the permission prompt part (a site whose prompt was dismissed is not asked again straight away) */
const extra = []
for (let i = 0; i < 7; i++) {
  const x = http.createServer((req, res) => server.emit('request', req, res))
  await new Promise((r) => x.listen(0, '127.0.0.1', r))
  extra.push(x)
}
const ORIGIN = (i) => `http://127.0.0.1:${extra[i].address().port}`
const A = (p) => `http://127.0.0.1:${PORT}${p}`

/** how long a question holds back clicks and keys (ARM_MS in src/renderer/common/armGuard.ts) */
const GUARD_MS = 500
/**
 * Run in the overlay before a question is raised: notes in window.__sheet, on the overlay's own clock, when the question
 * is drawn, when its guard lifts (data-armed; the permission prompt has no such mark) and when it is gone, and each key
 * press that reaches it. `early` on a press or click: it came well inside the guard's time. window.__sheetReady resolves
 * once it is drawn and `ready` holds. sheet, ready: code for the question's element and for what must hold before the
 * input is sent. click: the label of a button pressed in the same moment the question is drawn.
 */
const recorder = ({ sheet, ready = 'true', click = null }) => `(() => {
  window.__sheetStop?.()
  const rec = (window.__sheet = { drawn: null, armed: null, gone: null, click: null, presses: [] })
  const now = () => performance.now()
  const early = () => rec.armed === null && now() - rec.drawn < ${GUARD_MS - 100}
  const look = () => {
    const el = ${sheet}
    if (!el) {
      if (rec.drawn !== null) rec.gone ??= now()
      return
    }
    if (rec.gone !== null) return
    const first = rec.drawn === null
    rec.drawn ??= now()
    if (el.matches('[data-armed]')) rec.armed ??= now()
    const label = ${JSON.stringify(click)}
    if (first && label) {
      rec.click = { early: early() }
      ;[...document.querySelectorAll('button')].find((b) => b.textContent === label).click()
    }
  }
  const press = (e) => {
    if (rec.drawn !== null && rec.gone === null) rec.presses.push({ key: e.key, repeat: e.repeat, at: now(), early: early() })
  }
  const seen = new MutationObserver(look)
  seen.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
  window.addEventListener('keydown', press, true)
  let timer
  window.__sheetStop = () => {
    seen.disconnect()
    window.removeEventListener('keydown', press, true)
    clearTimeout(timer)
  }
  window.__sheetReady = new Promise((resolve) => {
    const end = now() + 15000
    const tick = () => {
      if (rec.drawn !== null && (${ready})) resolve(true)
      else if (now() > end) resolve(false)
      else timer = setTimeout(tick, 5)
    }
    tick()
  })
  return true
})()`

/** helpers bound to one launch */
function bind(t) {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const h = {
    ev,
    find: (prefix) => ev(({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix),
    async waitContents(prefix, ms = 15000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const id = await h.find(prefix)
        if (id) return id
        await sleep(150)
      }
      throw new Error('no page for ' + prefix)
    },
    js: (wcId, code, gesture = true) => ev(({ webContents }, [id, c, g]) => webContents.fromId(id)?.executeJavaScript(c, g) ?? null, [wcId, code, gesture]),
    overlayJs: (code) =>
      ev(({ webContents }, c) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
        return wc ? wc.executeJavaScript(c, true) : null
      }, code),
    /** real key events into the first window's overlay, `gap` ms apart */
    overlayKeys: (events, gap = 30) =>
      ev(async ({ webContents }, [evs, g]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
        if (!wc) return false
        for (const e of evs) {
          wc.sendInputEvent(e)
          await new Promise((r) => setTimeout(r, g))
        }
        return true
      }, [events, gap]),
    /**
     * Raises a question with `code` (in page `page`, or the active tab) and sends `keys` to it as soon as it is drawn,
     * all in one call to the app: how long the test's own calls take does not matter. See recorder() above.
     */
    async atDraw({ page = null, code, keys = [], gap = 60, ...sheet }) {
      await h.until(() => h.overlayJs(`!(${sheet.sheet})`), Boolean, 'no question left from before')
      const drawn = await ev(async ({ webContents }, [script, id, c, evs, g]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://overlay'))
        await wc.executeJavaScript(script, true)
        const ready = wc.executeJavaScript('window.__sheetReady', true)
        const raised = id === null ? globalThis.__swyr.evalInActiveTab(c) : webContents.fromId(id).executeJavaScript(c, true)
        raised.catch(() => undefined)
        if (!(await ready)) return false
        for (const e of evs) {
          wc.sendInputEvent(e)
          await new Promise((r) => setTimeout(r, g))
        }
        return true
      }, [recorder(sheet), page, code, keys, gap])
      assert.ok(drawn, 'the question was not drawn')
      return h.sheet()
    },
    /** what recorder() noted so far */
    sheet: () => h.overlayJs('window.__sheet'),
    /** the question went away before its guard lifted */
    async goneEarly(label) {
      const rec = await h.until(h.sheet, (v) => v.gone !== null, label + ' to close it', 3000).catch(() => {
        throw new Error(`${label} did not close a question that had just appeared`)
      })
      assert.ok(rec.armed === null && rec.gone - rec.drawn < GUARD_MS, `${label} closed the question only after its guard lifted: ${JSON.stringify(rec)}`)
    },
    /** a key held down from before the guard lifted kept repeating after it lifted */
    heldPast(rec) {
      const lifted = rec.armed ?? rec.drawn + GUARD_MS
      assert.ok(rec.presses.filter((p) => p.repeat && p.at > lifted).length >= 3, 'the key was not held past the guard: ' + JSON.stringify(rec))
    },
    tabEval: (code) => ev((_e, c) => globalThis.__swyr.evalInActiveTab(c), code),
    async until(fn, pred, label, ms = 10000) {
      const t0 = Date.now()
      let last
      while (Date.now() - t0 < ms) {
        last = await fn()
        if (pred(last)) return last
        await sleep(100)
      }
      throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
    },
    click: (windowId, x = 100, y = 40) =>
      ev((_e, [w, cx, cy]) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 }]), [windowId, x, y]),
    /** open a tab and wait for its page title */
    async open(url, title) {
      const id = await t.dispatch('tab.new', { url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows[0].tabs[id]?.loading, 'page ' + title)
      return id
    },
    leaveLog: () => ev(() => globalThis.__swyr.leaveLog()),
    leaveAnswers: (a) => ev((_e, x) => globalThis.__swyr.leaveAnswers(x), a)
  }
  return h
}

// ===================================================================================== W1: private space while writing
await part('W1 a private window keeps its space in the live state while state.json is written', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const priv = await t.dispatch('window.newIncognito', { url: A('/p/w1') })
    await t.waitFor((s) => s.windows.some((w) => w.id === priv), 'the private window')
    // every write of state.json reads the state the way the test hook (or anything else that runs meanwhile) sees it
    await h.ev(() => {
      const fs = process.getBuiltinModule?.('fs') ?? process.mainModule.require('fs')
      const g = globalThis
      g.__w1 = []
      const original = fs.renameSync
      g.__w1Restore = () => (fs.renameSync = original)
      fs.renameSync = function (from, to) {
        if (String(to).endsWith('state.json')) {
          const s = g.__swyr.getState()
          const spaces = new Set(s.spaces.map((x) => x.id))
          g.__w1.push({ missing: s.windows.filter((w) => !spaces.has(w.activeSpaceId)).map((w) => w.id), privateSpaces: s.spaces.filter((x) => x.incognito).length })
        }
        return original.apply(this, arguments)
      }
    })
    try {
      for (let i = 0; i < 3; i++) {
        await t.dispatch('sidebar.setWidth', { width: 240 + i * 10 })
        await sleep(600)
      }
      const seen = await h.until(() => h.ev(() => globalThis.__w1), (v) => v.length >= 2, 'state.json writes')
      for (const x of seen) {
        assert.deepEqual(x.missing, [], 'while state.json was written a window showed a space missing from the state: ' + JSON.stringify(seen))
        assert.equal(x.privateSpaces, 1, 'the private space was missing from the live state during a write: ' + JSON.stringify(seen))
      }
    } finally {
      await h.ev(() => globalThis.__w1Restore?.())
    }
    // the file itself still holds nothing private
    const file = JSON.parse(fs.readFileSync(path.join(t.userData, 'state.json'), 'utf8'))
    assert.equal(file.spaces.filter((x) => x.incognito).length, 0, 'a private space was written to state.json')
    assert.equal(file.profiles.filter((p) => p.incognito).length, 0, 'a private profile was written to state.json')
    assert.ok(!file.items.some((i) => i.url?.includes('/p/w1')), 'a private tab was written to state.json')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W2: state reads while closing
await part('W2 reading the state while a window closes never throws and never lists the closing window', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.ev(() => (globalThis.__w2 = []))
    const kinds = ['window.new', 'window.newIncognito', 'window.newBlank']
    for (let i = 0; i < 18; i++) {
      const command = kinds[i % 3]
      const how = i % 2 ? 'destroy' : 'close'
      const id = await t.dispatch(command, {})
      await t.waitFor((s) => s.windows.some((w) => w.id === id), 'window ' + id)
      await h.ev(({ BaseWindow }, [wid, mode, label]) => {
        const g = globalThis
        const read = (when) => {
          const rec = { label, when, error: null, listed: null }
          try {
            const s = g.__swyr.getState()
            rec.listed = s.windows.some((w) => w.id === wid)
          } catch (e) {
            rec.error = String(e?.message ?? e)
          }
          g.__w2.push(rec)
        }
        const bw = BaseWindow.fromId(wid)
        bw.prependListener('closed', () => read('in its closed event'))
        if (mode === 'destroy') bw.destroy()
        else bw.close()
        read('in the same tick')
      }, [id, how, `${command} ${how}`])
      await t.waitFor((s) => !s.windows.some((w) => w.id === id), 'window gone ' + id)
    }
    const log = await h.ev(() => globalThis.__w2)
    const thrown = log.filter((x) => x.error)
    assert.deepEqual(thrown, [], 'a state read threw while a window closed')
    const listedClosing = log.filter((x) => x.when === 'in its closed event' && x.listed)
    assert.deepEqual(listedClosing, [], 'the state listed a window in its closed event')
    assert.ok(log.filter((x) => x.when === 'in its closed event').length >= 18, 'not every closed event was seen: ' + log.length)
    // the app still works: a state broadcast and a new window after all that
    const s = await t.state()
    assert.equal(s.windows.length, 1)
    const again = await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows.some((w) => w.id === again), 'a new window after the closes')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W3: dialog arm guard
await part('W3 a page dialog takes Escape and Cancel at once, never a held Enter, and a fresh Enter once armed', async () => {
  const t = await launch({})
  const h = bind(t)
  const jsDialog = (s) => (s.windows[0].overlay?.kind === 'dialog' && s.windows[0].overlay.dialog === 'jsDialog' ? s.windows[0].overlay : null)
  const armed = () => h.overlayJs(`Boolean(document.querySelector('[role="dialog"][data-armed]'))`)
  /** a dialog from the page, with a click or keys sent to it as it is drawn */
  const raise = (kind, label, input = {}) =>
    h.atDraw({
      code: `window.__r = 'pending'; setTimeout(() => { window.__r = ${kind}(${JSON.stringify(label)}) }, 0); 1`,
      sheet: `[...document.querySelectorAll('[role="dialog"]')].find((d) => d.querySelector('[data-js-message]')?.textContent === ${JSON.stringify(label)})`,
      ready: kind === 'prompt' ? `document.activeElement?.getAttribute('aria-label') === 'Answer'` : `document.activeElement?.textContent === 'OK'`,
      ...input
    })
  /** the same for keys whose first press must come while the guard is up; a dialog it reached later is raised again */
  const raiseEarly = async (kind, label, input) => {
    for (let i = 0; i < 5; i++) {
      const rec = await raise(kind, label, input)
      if (rec.presses[0]?.early) return rec
      await dismiss()
    }
    throw new Error('no key press reached a dialog while its guard was up, in 5 dialogs')
  }
  const dismiss = async () => {
    if (!jsDialog(await t.state())) return
    await h.until(armed, Boolean, 'armed').catch(() => undefined)
    await h.overlayJs(`${okButton}?.click()`)
    await closed(3000).catch(() => undefined)
  }
  const closed = (ms) => t.waitFor((s) => !jsDialog(s), 'the dialog closed', ms)
  const enter = (modifiers = []) => ({ type: 'keyDown', keyCode: 'Enter', modifiers })
  const okButton = `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === 'OK')`
  /** a check that leaves no dialog behind, failed or not; each is reported on its own */
  const wrong = []
  const check = async (label, fn) => {
    try {
      await fn()
    } catch (err) {
      wrong.push(`${label}: ${String(err?.message ?? err).split('\n')[0]}`)
    }
    await dismiss()
  }
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await h.open(A('/dlg'), 'dlg')
    await check('Escape', async () => {
      await raiseEarly('confirm', 'Escape early', { keys: [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }], gap: 10 })
      await h.goneEarly('Escape')
      await closed(3000)
      assert.equal(await h.tabEval('window.__r'), false, 'Escape answered the confirm with OK')
    })
    await check('Cancel', async () => {
      const { click } = await raise('confirm', 'Cancel early', { click: 'Cancel', ready: 'true' })
      assert.ok(click.early, 'Cancel was not pressed while the guard was up')
      await h.goneEarly('Cancel')
      await closed(3000)
      assert.equal(await h.tabEval('window.__r'), false, 'Cancel answered the confirm with OK')
    })
    await check('OK waits', async () => {
      const { click } = await raise('confirm', 'OK early', { click: 'OK', ready: 'true' })
      assert.ok(click.early, 'OK was not pressed while the guard was up')
      const rec = await h.until(h.sheet, (v) => v.armed !== null || v.gone !== null, 'armed')
      assert.equal(rec.gone, null, 'OK answered a dialog that had just appeared')
      assert.ok(jsDialog(await t.state()), 'OK answered a dialog that had just appeared')
      await h.overlayJs(`${okButton}.click()`)
      await closed(3000)
      assert.equal(await h.tabEval('window.__r'), true)
    })
    await check('held Enter', async () => {
      // Enter held down from before the dialog: a press while the guard is up, then its auto-repeat past the guard
      const rec = await raiseEarly('prompt', 'Held Enter', { keys: [enter(), ...Array.from({ length: 16 }, () => enter(['isAutoRepeat']))] })
      assert.ok(rec.gone === null && jsDialog(await t.state()), 'a held-down Enter answered the dialog')
      assert.notEqual(rec.armed, null, 'the guard did not lift during the held Enter')
      h.heldPast(rec)
    })
    await check('auto-repeat', async () => {
      // auto-repeat alone (the press itself went to the page) once the guard is down
      if (!jsDialog(await t.state())) await raise('prompt', 'Repeat only')
      await h.until(armed, Boolean, 'armed')
      await h.overlayKeys([{ type: 'keyUp', keyCode: 'Enter' }], 30)
      await h.overlayKeys(Array.from({ length: 5 }, () => enter(['isAutoRepeat'])), 40)
      await sleep(200)
      assert.ok(jsDialog(await t.state()), 'an auto-repeated Enter answered the dialog')
      // a fresh press answers it
      await h.overlayKeys([{ type: 'keyUp', keyCode: 'Enter' }, enter(), { type: 'keyUp', keyCode: 'Enter' }], 30)
      await closed(3000)
      assert.notEqual(await h.tabEval('window.__r'), 'pending', 'the fresh Enter did not answer the prompt')
      assert.notEqual(await h.tabEval('window.__r'), null, 'the fresh Enter cancelled the prompt')
    })
    await check('held Space', async () => {
      // OK has focus; a Space held down from before the dialog (press while new, auto-repeat past the guard, then its
      // keyup) does not press it; a fresh Space once armed does
      const space = (modifiers = []) => ({ type: 'keyDown', keyCode: 'Space', modifiers })
      await raiseEarly('confirm', 'Held Space', { keys: [space(), ...Array.from({ length: 14 }, () => space(['isAutoRepeat'])), { type: 'keyUp', keyCode: 'Space' }] })
      await sleep(200)
      const rec = await h.sheet()
      assert.ok(rec.gone === null && jsDialog(await t.state()), 'a held-down Space answered the dialog')
      assert.notEqual(rec.armed, null, 'the guard did not lift during the held Space')
      h.heldPast(rec)
      await h.overlayKeys([space(), { type: 'keyUp', keyCode: 'Space' }], 40)
      await closed(3000).catch(() => {
        throw new Error('a fresh Space once armed did not press OK')
      })
      assert.equal(await h.tabEval('window.__r'), true)
    })
    assert.deepEqual(wrong, [], 'dialog checks failed')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W4: archive asks once
await part('W4 Archive All Today Tabs keeps only a tab answered Stay, and a second archive while one asks does nothing', async () => {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length, 'window').then(() => t.dispatch('settings.set', { spacesEnabled: true }))
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const win = s0.windows[0].id
    const hostile = async (tag) => {
      const id = await h.open(A('/hostile?' + tag), 'Hostile')
      await sleep(400)
      await h.click(win)
      await sleep(200)
      return id
    }
    const h1 = await hostile('w4a')
    const h2 = await hostile('w4b')
    const h3 = await hostile('w4c')
    await h.open(A('/front4'), 'front4')
    let s = await t.state()
    const today = s.items.filter((i) => i.spaceId === s.windows[0].activeSpaceId && i.section === 'today' && !i.parentId).sort((a, b) => a.order - b.order)
    const order = today.map((i) => i.id).filter((id) => [h1, h2, h3].includes(id))
    // Leave for the first hostile page, Stay for the second, Leave for the third: only the second stays
    const log0 = (await h.leaveLog()).length
    await h.leaveAnswers(['leave', 'stay', 'leave'])
    await t.dispatch('tab.archiveAllToday')
    s = await t.state()
    const asked = (await h.leaveLog()).slice(log0).filter((x) => x.asked)
    assert.equal(asked.length, 3, 'not every page was asked after a Stay: ' + JSON.stringify(asked))
    assert.ok(!s.items.some((i) => i.id === order[0]), 'the tab answered Leave before the Stay was not archived')
    assert.ok(s.items.some((i) => i.id === order[1]), 'the tab answered Stay was archived')
    assert.ok(!s.items.some((i) => i.id === order[2]), 'the tab answered Leave after the Stay was not archived')
    // two at once: the second does nothing and nothing is asked twice
    const log1 = (await h.leaveLog()).length
    await h.leaveAnswers(['stay', 'stay', 'stay', 'stay'])
    const both = await h.ev(async () => Promise.all([globalThis.__swyr.dispatch('tab.archiveAllToday'), globalThis.__swyr.dispatch('tab.archiveAllToday')]))
    const asked2 = (await h.leaveLog()).slice(log1).filter((x) => x.asked)
    assert.equal(asked2.length, 1, 'two Archive All at once asked: ' + JSON.stringify(asked2))
    assert.deepEqual(both, [0, 0])
    // Delete Space twice at once
    const space = await t.dispatch('space.new', { name: 'Doomed' })
    await t.waitFor((s) => s.windows[0].activeSpaceId === space, 'the new space shown')
    await hostile('w4space')
    const log2 = (await h.leaveLog()).length
    await h.leaveAnswers(['stay', 'stay'])
    const del = await h.ev(async (_e, id) => Promise.all([globalThis.__swyr.dispatch('space.delete', { id }), globalThis.__swyr.dispatch('space.delete', { id })]), space)
    const asked3 = (await h.leaveLog()).slice(log2).filter((x) => x.asked)
    assert.equal(asked3.length, 1, 'two Delete Space at once asked: ' + JSON.stringify(asked3))
    assert.deepEqual(del, [false, false])
    assert.ok((await t.state()).spaces.some((x) => x.id === space), 'the space went after a Stay')
  } finally {
    // the Stay answers queued above and not used would answer the quit's own question about the pages still asking to
    // stay, and a Stay calls the quit off (as a person's Stay does): with nothing queued a test quit takes Leave
    await h.leaveAnswers([]).catch(() => undefined)
    await t.close()
  }
})

// ===================================================================================== W9: Stay keeps only that tab
await part('W9 Archive All Today Tabs keeps only the tabs answered Stay and archives the rest in one step', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const win = s0.windows[0].id
    const hostile = async (tag) => {
      const id = await h.open(A('/hostile?' + tag), 'Hostile')
      await sleep(400)
      await h.click(win)
      await sleep(200)
      return id
    }
    const plainA = await h.open(A('/w9a'), 'w9a')
    const hostA = await hostile('w9a')
    const plainB = await h.open(A('/w9b'), 'w9b')
    const hostB = await hostile('w9b')
    const plainC = await h.open(A('/w9c'), 'w9c')
    const todayOf = (s) => s.items.filter((i) => i.spaceId === s.windows[0].activeSpaceId && i.section === 'today' && !i.parentId).sort((a, b) => a.order - b.order)
    let s = await t.state()
    const before = todayOf(s).map((i) => i.id)
    const keptOrder = before.filter((id) => id === hostA || id === hostB)
    const archived0 = s.archive.length
    // Stay for both pages that ask: both stay, in their order, and every other Today tab goes in one step
    const log0 = (await h.leaveLog()).length
    await h.leaveAnswers(['stay', 'stay'])
    const n = await t.dispatch('tab.archiveAllToday')
    s = await t.state()
    const asked = (await h.leaveLog()).slice(log0).filter((x) => x.asked)
    assert.equal(asked.length, 2, 'pages asked: ' + JSON.stringify(asked))
    assert.deepEqual(todayOf(s).map((i) => i.id), keptOrder, 'the Today tabs left are not the two answered Stay, in order')
    for (const id of [plainA, plainB, plainC]) assert.ok(!s.items.some((i) => i.id === id), 'a tab with no question was kept after a Stay')
    const added = s.archive.slice(archived0)
    assert.equal(n, before.length - 2, 'Archive All did not report the tabs archived')
    assert.equal(added.length, before.length - 2, 'archive entries added: ' + added.length)
    assert.equal(new Set(added.map((a) => a.archivedAt)).size, 1, 'the tabs were not archived in one step')
    // every page that asks answered Stay and nothing else is left: nothing archived, no archive entry
    const log1 = (await h.leaveLog()).length
    await h.leaveAnswers(['stay', 'stay'])
    assert.equal(await t.dispatch('tab.archiveAllToday'), 0, 'all Stay still archived a tab')
    s = await t.state()
    assert.equal((await h.leaveLog()).slice(log1).filter((x) => x.asked).length, 2, 'all Stay: not both pages asked')
    assert.equal(s.archive.length, archived0 + added.length, 'all Stay added an archive entry')
    assert.deepEqual(todayOf(s).map((i) => i.id), keptOrder, 'all Stay moved or lost a kept tab')
  } finally {
    await t.close()
  }
})

await part('W9 a window closed while an archive question is up archives nothing more than the answers given', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const first = s0.windows[0].id
    await t.dispatch('window.new')
    const second = (await t.waitFor((s) => s.windows.length === 2, 'two windows')).windows.find((w) => w.id !== first).id
    // the only window: beside another, its tabs would go to the archive with it, whatever Archive All does
    await h.ev((_e, id) => globalThis.__swyr.dispatchIn(id, 'window.close'), first)
    await t.waitFor((s) => s.windows.length === 1, 'one window')
    const openIn = async (url, title) => {
      const id = await h.ev((_e, a) => globalThis.__swyr.dispatchIn(a.id, 'tab.new', { url: a.url }), { id: second, url })
      await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && !s.windows.find((w) => w.id === second)?.tabs[id]?.loading, 'page ' + title)
      return id
    }
    const hostile = async (tag) => {
      const id = await openIn(A('/hostile?' + tag), 'Hostile')
      await sleep(400)
      await h.click(second)
      await sleep(200)
      return id
    }
    const hostA = await hostile('w9x')
    const hostB = await hostile('w9y')
    const plain = await openIn(A('/w9z'), 'w9z')
    let s = await t.state()
    const space = s.windows.find((w) => w.id === second).activeSpaceId
    const order = s.items
      .filter((i) => i.spaceId === space && i.section === 'today' && !i.parentId)
      .sort((a, b) => a.order - b.order)
      .map((i) => i.id)
    const firstHost = order.find((id) => id === hostA || id === hostB)
    const lastHost = firstHost === hostA ? hostB : hostA
    // Leave for the first page that asks, no answer for the second: the window closes while that question is up
    const log0 = (await h.leaveLog()).length
    await h.leaveAnswers(['leave', 'none'])
    await h.ev((_e, id) => void (globalThis.__w9run = globalThis.__swyr.dispatchIn(id, 'tab.archiveAllToday', {})), second)
    await h.until(() => h.leaveLog().then((l) => l.slice(log0).filter((x) => x.asked).length), (c) => c >= 1, 'the first answer')
    await sleep(800)
    await h.ev(({ BaseWindow }, id) => BaseWindow.fromId(id)?.destroy(), second)
    const n = await h.ev(() => Promise.race([globalThis.__w9run.then((v) => v, (e) => 'threw ' + String(e)), new Promise((r) => setTimeout(() => r('still asking'), 8000))]))
    s = await t.state()
    assert.equal(s.windows.length, 0, 'the window did not close')
    const pos = (id) => order.indexOf(id)
    // the tabs before the unanswered question (the one answered Leave among them) go; it and every tab after it stay
    const go = order.filter((id) => pos(id) < pos(lastHost))
    const stay = order.filter((id) => pos(id) >= pos(lastHost))
    assert.ok(go.includes(firstHost) && stay.includes(lastHost) && order.includes(plain), 'test setup: ' + JSON.stringify(order))
    for (const id of go) assert.ok(!s.items.some((i) => i.id === id), 'a tab before the unanswered question was kept: ' + id)
    for (const id of stay) assert.ok(s.items.some((i) => i.id === id), 'a tab from the unanswered question on was archived: ' + id)
    assert.equal(n, go.length, 'Archive All result after the window closed: ' + JSON.stringify(n))
    // the app still answers, and a new Archive All may start
    await t.dispatch('window.new')
    assert.equal(typeof (await t.dispatch('tab.archiveAllToday')), 'number', 'a new Archive All after the window closed failed')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W5: auto archive probes
await part('W5 automatic archiving probes a tab with unsaved work at most once an hour and never one playing media', async () => {
  const t = await launch({})
  const h = bind(t)
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const counted = await h.open(A('/counted?w5'), 'Counted')
    const media = await h.open(A('/media?w5'), 'Media')
    await h.open(A('/front5'), 'front5')
    const countedWc = await h.waitContents(A('/counted?w5'))
    const mediaWc = await h.waitContents(A('/media?w5'))
    await h.js(mediaWc, 'document.getElementById("a").play().then(() => true, (e) => String(e))')
    await t.waitFor((s) => s.windows[0].tabs[media]?.audible === true, 'the media tab plays', 10000)
    const probes = async () => [await h.js(countedWc, 'window.__probes'), await h.js(mediaWc, 'window.__probes')]
    const base = Date.now()
    // not due yet: nothing is probed
    await t.dispatch('archive.runAuto', { now: base + 3600_000 })
    assert.deepEqual(await probes(), [0, 0], 'a tab not due to be archived was probed')
    // due: the tab with unsaved work is probed once and kept; the media tab is kept unprobed
    await t.dispatch('archive.runAuto', { now: base + 13 * 3600_000 })
    assert.deepEqual(await probes(), [1, 0], 'first run')
    // the next minutes: no new probe
    for (let m = 1; m <= 3; m++) await t.dispatch('archive.runAuto', { now: base + 13 * 3600_000 + m * 60_000 })
    assert.deepEqual(await probes(), [1, 0], 'a tab found holding unsaved work was probed again within the hour')
    // an hour later: probed again
    await t.dispatch('archive.runAuto', { now: base + 14 * 3600_000 + 120_000 })
    assert.deepEqual(await probes(), [2, 0], 'an hour later')
    const s = await t.state()
    assert.ok(s.items.some((i) => i.id === counted) && s.items.some((i) => i.id === media), 'a tab in use was archived')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W7: permission prompt guard
await part('W7 a permission prompt denies at once on Escape and Block, and Allow and Enter wait or never answer', async () => {
  const t = await launch({})
  const h = bind(t)
  const prompt = (s) => (s.windows[0].overlay?.kind === 'permission' ? s.windows[0].overlay : null)
  const wrong = []
  const check = async (label, fn) => {
    try {
      await fn()
    } catch (err) {
      wrong.push(`${label}: ${String(err?.message ?? err).split('\n')[0]}`)
    }
    await dismiss()
  }
  let asked = 0
  /** a notification request from a page of an origin not asked yet, with a click or keys sent to the prompt as it is drawn */
  const raise = async (input) => {
    const i = asked++
    const url = ORIGIN(i) + '/notify' + i
    await h.open(url, 'notify' + i)
    const wc = await h.waitContents(url)
    const rec = await h.atDraw({
      page: wc,
      code: `window.__perm = null; Notification.requestPermission().then((p) => (window.__perm = p)); 1`,
      sheet: `[...document.querySelectorAll('button')].find((b) => b.textContent === 'Allow')`,
      ...input
    })
    return { wc, rec }
  }
  /** the same for keys whose first press must come while the guard is up; a prompt it reached later is raised again */
  const raiseEarly = async (input) => {
    for (let i = 0; i < 3; i++) {
      const got = await raise(input)
      if (got.rec.presses[0]?.early || (input.click && got.rec.gone !== null)) return got
      await dismiss()
    }
    throw new Error('no key press reached a prompt while its guard was up, in 3 prompts')
  }
  const dismiss = async () => {
    if (!prompt(await t.state())) return
    await sleep(600)
    await h.overlayKeys([{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }], 10)
    await t.waitFor((s) => !prompt(s), 'the prompt closed', 3000).catch(() => undefined)
  }
  const enter = (modifiers = []) => ({ type: 'keyDown', keyCode: 'Enter', modifiers })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await check('Escape', async () => {
      const { wc } = await raiseEarly({ keys: [{ type: 'keyDown', keyCode: 'Escape' }, { type: 'keyUp', keyCode: 'Escape' }], gap: 10 })
      await h.goneEarly('Escape')
      await h.until(() => h.js(wc, 'window.__perm'), (v) => v !== null, 'the answer')
      assert.notEqual(await h.js(wc, 'window.__perm'), 'granted')
    })
    await check('Allow and Enter wait', async () => {
      // Allow and a short Enter while the guard is up, then a held Enter whose auto-repeat goes on well past the guard
      // (its own press can come before or after the guard lifts): the prompt does not take Enter, early or late
      const { wc } = await raiseEarly({ click: 'Allow', keys: [enter(), { type: 'keyUp', keyCode: 'Enter' }, enter(), ...Array.from({ length: 14 }, () => enter(['isAutoRepeat']))] })
      await sleep(200)
      const rec = await h.sheet()
      assert.ok(rec.click.early, 'Allow was not pressed while the guard was up')
      assert.ok(rec.gone === null && prompt(await t.state()), 'Allow or a held-down Enter answered a prompt that had just appeared')
      h.heldPast(rec)
      assert.equal(await h.js(wc, 'window.__perm'), null, 'the page got an answer')
      // a fresh Enter after the guard does not allow either
      await h.overlayKeys([{ type: 'keyUp', keyCode: 'Enter' }, enter(), { type: 'keyUp', keyCode: 'Enter' }], 30)
      await sleep(300)
      assert.ok(prompt(await t.state()), 'Enter answered the prompt')
    })
    await check('Block', async () => {
      const { wc, rec } = await raise({ click: 'Block' })
      assert.ok(rec.click.early, 'Block was not pressed while the guard was up')
      await h.goneEarly('Block')
      await h.until(() => h.js(wc, 'window.__perm'), (v) => v !== null, 'the answer')
      assert.equal(await h.js(wc, 'window.__perm'), 'denied')
    })
    assert.deepEqual(wrong, [], 'permission prompt checks failed')
  } finally {
    await t.close()
  }
})

// ===================================================================================== W6: qa temp folders
await part('W6 qa/tmp.mjs removes only the folders it made, at exit, and keeps them with SWYR_TEST_KEEP=1', async () => {
  const root = tmpDir('swyr-win2-qatmp-')
  const other = path.join(root, 'not-made-by-the-helper')
  fs.mkdirSync(other)
  const script = `import { tmpDir, dropTmpDir } from ${JSON.stringify(path.join(repo, 'qa/tmp.mjs'))}
import fs from 'node:fs'
const a = tmpDir('swyr-qa-a-')
const b = tmpDir('swyr-qa-b-', process.argv[1])
fs.writeFileSync(a + '/f', 'x')
dropTmpDir(process.argv[2])
console.log(JSON.stringify([a, b]))
if (process.argv[3] === 'throw') throw new Error('a failing script')`
  const run = (keep, mode) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, path.join(root, 'parent'), other, mode], { env: { ...process.env, TMPDIR: root, SWYR_TEST_KEEP: keep ? '1' : '' }, encoding: 'utf8' })
    const line = r.stdout.trim().split('\n').pop()
    return { made: JSON.parse(line), status: r.status }
  }
  const plain = run(false, 'ok')
  assert.equal(plain.status, 0)
  for (const d of plain.made) assert.equal(fs.existsSync(d), false, 'left behind: ' + d)
  const failed = run(false, 'throw')
  assert.notEqual(failed.status, 0)
  for (const d of failed.made) assert.equal(fs.existsSync(d), false, 'left behind by a failing script: ' + d)
  const kept = run(true, 'ok')
  for (const d of kept.made) assert.equal(fs.existsSync(d), true, 'removed with SWYR_TEST_KEEP=1: ' + d)
  assert.equal(fs.existsSync(other), true, 'a folder the helper did not make was removed')
  assert.equal(fs.existsSync(path.join(root, 'parent')), true, 'the parent folder given was removed')
  // every mkdtemp in qa/ goes through the helper, except profiles a finder makes inside the caller's --profiles folder
  const direct = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'out' && e.name !== 'node_modules') walk(p)
      } else if (/\.m?js$/.test(e.name) && e.name !== 'tmp.mjs') {
        fs.readFileSync(p, 'utf8')
          .split('\n')
          .forEach((l, i) => /mkdtemp/.test(l) && !/PROFILES/.test(l) && direct.push(`${path.relative(repo, p)}:${i + 1}`))
      }
    }
  }
  walk(path.join(repo, 'qa'))
  assert.deepEqual(direct, [], 'a direct mkdtemp in qa/')
})

server.close()
for (const x of extra) x.close()
if (failures.length) {
  console.log(`win2: ${failures.length} part(s) failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('win2: all parts passed')
