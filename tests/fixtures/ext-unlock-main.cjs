// Loaded with -r by tests/unlock129-e2e.mjs (U3, U4, U5) into an app it starts by itself: the test tool's own DevTools connection
// keeps every service worker running, so what an idle worker does is only seen without it. Writes what it saw to
// UNLOCK_OUT, one JSON line each, and quits. UNLOCK_PART: which of the parts to run.
/* global performance, process, require, setTimeout */
/* eslint-disable @typescript-eslint/no-require-imports */
const { app, BrowserWindow, session, webContents } = require('electron')
const fs = require('node:fs')
const Module = require('node:module')
const { UNLOCK_OUT, UNLOCK_HOST_LOG, UNLOCK_EXT, UNLOCK_HOST, UNLOCK_PART } = process.env
const say = (step, more) => fs.appendFileSync(UNLOCK_OUT, JSON.stringify({ step, ...more }) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const host = () =>
  fs
    .readFileSync(UNLOCK_HOST_LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
const until = async (get, ms = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    const v = get()
    if (v) return v
  }
  throw new Error('timeout: ' + get)
}
/** U5: the extensions library is read with this name changed throughout, as if an update had renamed it */
let renamed = 0
if (UNLOCK_PART === 'U5') {
  const load = Module._extensions['.js']
  Module._extensions['.js'] = (mod, file) => {
    if (!/electron-chrome-extensions[\\/]dist[\\/]cjs[\\/]index\.js$/.test(file)) return load(mod, file)
    const parts = fs.readFileSync(file, 'utf8').split('onExtensionMessage')
    renamed = parts.length - 1
    mod._compile(parts.join('onRenamedMessage'), file)
  }
}
/** from here on a wait of 7 to 10 minutes takes 3 s, and swyr's clock (performance.now) goes on by the whole of it */
const shortenWaits = () => {
  const set = globalThis.setTimeout
  const now = performance.now.bind(performance)
  let ahead = 0
  performance.now = () => now() + ahead
  globalThis.setTimeout = (fn, ms, ...args) =>
    ms > 420000 && ms <= 600000
      ? set(() => {
          ahead += ms
          fn(...args)
        }, 3000)
      : set(fn, ms, ...args)
}
app.whenReady().then(async () => {
  try {
    const s = await until(() => {
      const x = globalThis.__swyr?.getState?.()
      return x?.windows?.length && x.profiles?.length ? x : null
    }, 30000)
    const profile = s.profiles.find((p) => !p.incognito)
    const ses = session.fromPartition(profile.partition || `persist:profile-${profile.id}`)
    await globalThis.__swyr.dispatch('tab.new', { url: 'data:text/html,one' })
    const { id } = await globalThis.__swyr.dispatch('extensions.loadUnpacked', { path: UNLOCK_EXT, profileId: profile.id })
    const running = () => Object.values(ses.serviceWorkers.getAllRunning()).some((w) => w.scope.includes(id))
    const page = () => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/popup.html`)
    const open = async (step = 'popup') => {
      const at = Date.now()
      await globalThis.__swyr.dispatch('extensions.openPopup', { id })
      await sleep(2500)
      const view = await page().executeJavaScript("document.getElementById('view').textContent")
      say(step, { view, prompts: host().filter((l) => l.what === 'prompt' && l.at >= at).length })
    }
    const endHost = () => {
      try {
        process.kill(host().findLast((l) => l.what === 'started').pid, 'SIGKILL')
      } catch {
        /* gone: the extension did not connect again */
      }
    }
    // whether swyr's hidden view, which gives the worker its identity, holds the worker now
    const view = () => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/manifest.json`)
    const held = async () => (await view().debugger.sendCommand('Target.getTargets')).targetInfos.filter((x) => x.type === 'service_worker' && x.url.includes(id)).map((x) => x.attached)
    /** a worker whose host ended while something it waits for in swyr is open */
    const work = async () => {
      const ask = (m) => page().executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify(m)})`)
      const close = () => BrowserWindow.fromWebContents(page()).destroy()
      const show = async () => {
        await globalThis.__swyr.dispatch('extensions.openPopup', { id })
        await until(page)
        await sleep(1500)
        return (await ask({ name: 'log' })).instance
      }
      const idle = async (ms) => {
        const t0 = Date.now()
        while (running() && Date.now() - t0 < ms) await sleep(500)
        return Date.now() - t0
      }
      // a message to a host that answers after 45 s, sent 1 s after the port's host ended
      const first = await show()
      await ask({ name: 'slow-next', ms: 1000 })
      close()
      endHost()
      await until(() => host().some((l) => l.what === 'slow'))
      // a running worker with nothing to do has 30 s: past that and the answer
      await sleep(48000)
      const answered = running()
      const ms = await idle(50000)
      const next = await show()
      const { slow } = await page().executeJavaScript("chrome.storage.local.get('slow')")
      say('slow', { answered, reply: slow?.id ?? null, byTheSame: slow?.instance === first, thenIdle: ms < 50000 && next !== first, ms })
      // a tab the worker debugs
      const x = globalThis.__swyr.getState()
      const tabId = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'data:text/html,one').id
      const attached = ask({ name: 'debug', tabId })
      const prompt = await until(() => globalThis.__swyr.getState().windows.find((w) => w.id === x.windows[0].id).overlay?.promptId)
      await globalThis.__swyr.dispatch('permission.respond', { allow: true, promptId: prompt })
      const how = await attached
      close()
      endHost()
      await sleep(48000)
      const ran = running()
      const same = (await show()) === next
      await page().executeJavaScript(`chrome.debugger.detach({ tabId: ${tabId} })`)
      close()
      say('debug', { how, ran, same, idleAfter: await idle(50000) })
      // the next worker starts only after the 40 s for which the one before it was let go
      await sleep(18000)
      const asleep = !running()
      await show()
      say('woken later', { asleep, brands: (await ask({ name: 'log' })).brands })
      close()
      // chrome.windows.remove, which the extensions library answers itself, on a window whose page asks the person first
      const askingWindow = async () => {
        const w = await globalThis.__swyr.dispatch('window.new', {})
        const title = 'unsaved' + w
        const unsaved = 'data:text/html,' + encodeURIComponent('<title>' + title + '</title><input id="f" autofocus><script>addEventListener("beforeunload", (e) => { e.preventDefault() })</script>')
        await globalThis.__swyr.dispatchIn(w, 'tab.new', { url: unsaved })
        const form = await until(() => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getTitle() === title && !x.isLoading()))
        for (const e of [{ type: 'keyDown', keyCode: 'A' }, { type: 'char', keyCode: 'a' }, { type: 'keyUp', keyCode: 'A' }]) form.sendInputEvent(e)
        globalThis.__swyrLeaveTest.answers = ['none']
        return w
      }
      const W2 = await askingWindow()
      const fourth = await show()
      await ask({ name: 'close-next', windowId: W2 })
      close()
      endHost()
      await until(() => globalThis.__swyrLeaveTest.asking())
      await sleep(48000)
      const waits = running()
      // the person closes the window without an answer to the question: the extension's call is over
      await globalThis.__swyr.dispatchIn(W2, 'window.close', {})
      await sleep(1500)
      const closeIdle = await idle(50000)
      await show()
      const { closed } = await page().executeJavaScript("chrome.storage.local.get('closed')")
      say('close', { waits, wentOn: closed?.instance === fourth, thenIdle: closeIdle < 50000 })
      close()
      // the extension is turned off and on while its call is open: the call no longer counts for the new worker
      const W3 = await askingWindow()
      await show()
      await ask({ name: 'close-next', windowId: W3 })
      close()
      endHost()
      await until(() => globalThis.__swyrLeaveTest.asking())
      await sleep(1500)
      const started = host().filter((l) => l.what === 'started').length
      for (const enabled of [false, true]) await globalThis.__swyr.dispatch('extensions.toggle', { id, profileId: profile.id, enabled })
      await until(() => host().filter((l) => l.what === 'started').length > started)
      await sleep(1000)
      const stillAsking = Boolean(globalThis.__swyrLeaveTest.asking())
      endHost()
      say('reload', { stillAsking, idle: (await idle(50000)) < 50000 })
      await globalThis.__swyr.dispatchIn(W3, 'window.close', {})
      // the message goes out 6 s after the port ended, when the hidden view has let go of the worker already
      const third = await show()
      await ask({ name: 'slow-next', ms: 6000 })
      await page().executeJavaScript("chrome.storage.local.remove('slow')")
      close()
      endHost()
      const n = host().length
      await until(() => host().slice(n).some((l) => l.what === 'slow'))
      const letGo = (await held()).some((x) => !x)
      await sleep(48000)
      await show()
      const late = (await page().executeJavaScript("chrome.storage.local.get('slow')")).slow
      say('late', { letGo, reply: late?.id ?? null, byTheSame: late?.instance === third })
      close()
      // the same worker connects again (its second popup) and loses its host once more, less than 10 minutes after its rest
      const same2 = (await show()) === third
      close()
      shortenWaits()
      endHost()
      say('again', { same: same2, idle: (await idle(50000)) < 50000 })
      // a host that cannot be started: the new worker had no connection to lose, and is not let go
      fs.chmodSync(UNLOCK_HOST, 0o644)
      const before = host().length
      await show()
      close()
      await sleep(45000)
      say('no start', { started: host().length > before, running: running() })
      fs.chmodSync(UNLOCK_HOST, 0o755)
    }
    await until(() => host().length >= 2)
    if (UNLOCK_PART === 'U4') return await work()
    if (UNLOCK_PART === 'U5') {
      endHost()
      await sleep(45000)
      return say('uncounted', { renamed, running: running() })
    }
    const getLog = () => page().executeJavaScript("chrome.runtime.sendMessage({ name: 'log' }).then((r) => ({ instance: r.instance, brands: r.brands }))")
    await globalThis.__swyr.dispatch('extensions.openPopup', { id })
    await until(page)
    await sleep(1500)
    const first = (await getLog()).instance
    BrowserWindow.fromWebContents(page()).destroy()
    endHost()
    const t0 = Date.now()
    while (running() && Date.now() - t0 < 50000) await sleep(500)
    say('idle', { running: running(), ms: Date.now() - t0 })
    await open()
    // the popup stays open and keeps its worker busy: the worker goes on, and has its identity again afterwards
    const log = getLog
    const before = await log()
    say('new', { another: before.instance !== first, brands: before.brands })
    const holds = [await held()]
    let during
    endHost()
    for (let i = 0; i < 12; i++) {
      await sleep(4000)
      const now = await log()
      if (i !== 3) continue
      holds.push(await held())
      during = now.brands
    }
    holds.push(await held())
    const after = await log()
    say('busy', { during, holds, same: before.instance === after.instance, before: before.brands, after: after.brands })
    const shut = () => BrowserWindow.fromWebContents(page()).destroy()
    shut()
    // for the log alone: a popup 5 s after the host ended, when the worker that lost it still runs (in Chrome too)
    for (const step of ['found out', 'connected again']) {
      await open(step)
      shut()
    }
    endHost()
    await sleep(5000)
    await open('early')
  } catch (e) {
    say('error', { error: String(e?.stack || e) })
  } finally {
    app.quit()
  }
})
