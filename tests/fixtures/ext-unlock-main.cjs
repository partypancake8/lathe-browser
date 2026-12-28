// Loaded with -r by tests/unlock129-e2e.mjs (U3, U4, U5) into an app it starts by itself: the test tool's own DevTools connection
// keeps every service worker running, so what an idle worker does is only seen without it. Writes what it saw to
// UNLOCK_OUT, one JSON line each, and quits. UNLOCK_PART: which of the parts to run. UNLOCK_STAND_INS: the extensions to
// load, each { ext, host, log } a copy of its own with a host of its own: what one worker does while it is left alone for
// most of a minute is watched beside the others.
/* global performance, process, require, setTimeout */
/* eslint-disable @typescript-eslint/no-require-imports */
const { app, BrowserWindow, session, webContents } = require('electron')
const fs = require('node:fs')
const Module = require('node:module')
const { UNLOCK_OUT, UNLOCK_PART } = process.env
const standIns = JSON.parse(process.env.UNLOCK_STAND_INS)
const say = (step, more) => fs.appendFileSync(UNLOCK_OUT, JSON.stringify({ step, ...more }) + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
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
    /** loads one of the extensions; what the parts do with it, its worker, its popup and its host */
    const load = async ({ ext, log }) => {
      const host = () =>
        fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      const { id } = await globalThis.__swyr.dispatch('extensions.loadUnpacked', { path: ext, profileId: profile.id })
      const running = () => Object.values(ses.serviceWorkers.getAllRunning()).some((w) => w.scope.includes(id))
      const page = () => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/popup.html`)
      const lastHost = () => host().findLast((l) => l.what === 'started')?.pid
      /** ends the host of the worker's port: the one started last, or this one when a single message started another since */
      const endHost = (pid = lastHost()) => {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* gone: the extension did not connect again */
        }
      }
      // whether swyr's hidden view, which gives the worker its identity, holds the worker now
      const view = () => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === `chrome-extension://${id}/manifest.json`)
      const held = async () => (await view().debugger.sendCommand('Target.getTargets')).targetInfos.filter((x) => x.type === 'service_worker' && x.url.includes(id)).map((x) => x.attached)
      const inPage = (js) => page().executeJavaScript(js)
      const ask = (m) => inPage(`chrome.runtime.sendMessage(${JSON.stringify(m)})`)
      const stored = async (key) => (await inPage(`chrome.storage.local.get(${JSON.stringify(key)})`))[key]
      const idle = async (ms) => {
        const t0 = Date.now()
        while (running() && Date.now() - t0 < ms) await sleep(500)
        return Date.now() - t0
      }
      return { id, host, running, page, lastHost, endHost, held, inPage, ask, stored, idle }
    }
    let popup = Promise.resolve()
    /** opens the popup, runs fn with the worker's instance and closes the popup; a profile has one popup, so one at a time */
    const inPopup = (x, fn) => {
      const mine = popup.then(async () => {
        await globalThis.__swyr.dispatch('extensions.openPopup', { id: x.id })
        await until(x.page)
        await sleep(1500)
        const got = await fn((await x.ask({ name: 'log' })).instance)
        BrowserWindow.fromWebContents(x.page()).destroy()
        return got
      })
      popup = mine.catch(() => undefined)
      return mine
    }
    const connected = async (standIn) => {
      const x = await load(standIn)
      await until(() => x.host().length >= 2)
      return x
    }
    /**
     * workers whose host ended while something they wait for in swyr is open, each of another extension. swyr looks for
     * such work 3 s after the host ended. What it must find is open before the host is ended: a call made after that can
     * reach swyr too late on a busy machine, and the worker is then let go at once and not after its call (as in 'late')
     */
    const work = async () => {
      const [forSlow, forDebug, forClose, forLate, forNeverStarted] = standIns
      const slow = async () => {
        const x = await connected(forSlow)
        // a message to a host that answers after 45 s; the port's host ends while that answer is waited for
        const portHost = x.lastHost()
        const first = await inPopup(x, async (instance) => {
          await x.ask({ name: 'slow-now' })
          return instance
        })
        await until(() => x.host().some((l) => l.what === 'slow'))
        x.endHost(portHost)
        // a running worker with nothing to do has 30 s: past that and the answer
        await sleep(48000)
        const answered = x.running()
        const ms = await x.idle(50000)
        const [next, kept] = await inPopup(x, async (instance) => [instance, await x.stored('slow')])
        say('slow', { answered, reply: kept?.id ?? null, byTheSame: kept?.instance === first, thenIdle: ms < 50000 && next !== first, ms })
      }
      const debug = async () => {
        const x = await connected(forDebug)
        // a tab the worker debugs
        const first = globalThis.__swyr.getState().windows[0].id
        const tabId = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === 'data:text/html,one').id
        const [worker, how] = await inPopup(x, async (instance) => {
          const attached = x.ask({ name: 'debug', tabId })
          const prompt = await until(() => globalThis.__swyr.getState().windows.find((w) => w.id === first).overlay?.promptId)
          await globalThis.__swyr.dispatch('permission.respond', { allow: true, promptId: prompt })
          return [instance, await attached]
        })
        x.endHost()
        await sleep(48000)
        const ran = x.running()
        const same = await inPopup(x, async (instance) => {
          await x.inPage(`chrome.debugger.detach({ tabId: ${tabId} })`)
          return instance === worker
        })
        say('debug', { how, ran, same, idleAfter: await x.idle(50000) })
        // the next worker starts only after the 40 s for which the one before it was let go
        await sleep(18000)
        const asleep = !x.running()
        say('woken later', { asleep, brands: await inPopup(x, async () => (await x.ask({ name: 'log' })).brands) })
      }
      const close = async () => {
        const x = await connected(forClose)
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
        const worker = await inPopup(x, async (instance) => {
          await x.ask({ name: 'close-now', windowId: W2 })
          return instance
        })
        await until(() => globalThis.__swyrLeaveTest.asking())
        // swyr counts a call once it has been open for 1 s
        await sleep(1500)
        x.endHost()
        await sleep(48000)
        const waits = x.running()
        // the person closes the window without an answer to the question: the extension's call is over
        await globalThis.__swyr.dispatchIn(W2, 'window.close', {})
        await sleep(1500)
        const closeIdle = await x.idle(50000)
        const closed = await inPopup(x, () => x.stored('closed'))
        say('close', { waits, wentOn: closed?.instance === worker, thenIdle: closeIdle < 50000 })
        // the extension is turned off and on while its call is open: the call no longer counts for the new worker
        const W3 = await askingWindow()
        await inPopup(x, () => x.ask({ name: 'close-now', windowId: W3 }))
        await until(() => globalThis.__swyrLeaveTest.asking())
        x.endHost()
        await sleep(1500)
        const starts = () => x.host().filter((l) => l.what === 'started').length
        const started = starts()
        for (const enabled of [false, true]) await globalThis.__swyr.dispatch('extensions.toggle', { id: x.id, profileId: profile.id, enabled })
        await until(() => starts() > started)
        await sleep(1000)
        const stillAsking = Boolean(globalThis.__swyrLeaveTest.asking())
        x.endHost()
        say('reload', { stillAsking, idle: (await x.idle(50000)) < 50000 })
        await globalThis.__swyr.dispatchIn(W3, 'window.close', {})
      }
      const late = async () => {
        const x = await connected(forLate)
        // the message goes out 6 s after the port ended, when the hidden view has let go of the worker already
        const worker = await inPopup(x, async (instance) => {
          await x.ask({ name: 'slow-next', ms: 6000 })
          return instance
        })
        x.endHost()
        await until(() => x.host().some((l) => l.what === 'slow'))
        const letGo = (await x.held()).some((h) => !h)
        await sleep(48000)
        const kept = await inPopup(x, () => x.stored('slow'))
        say('late', { letGo, reply: kept?.id ?? null, byTheSame: kept?.instance === worker })
        return [x, worker]
      }
      const neverStarted = async () => {
        // a host that never could be started: the extension has no connection to lose, and its worker is not let go
        fs.chmodSync(forNeverStarted.host, 0o644)
        const x = await load(forNeverStarted)
        await inPopup(x, () => undefined)
        await sleep(45000)
        say('never started', { started: x.host().length > 0, running: x.running() })
      }
      const [[x, worker]] = await Promise.all([late(), slow(), debug(), close(), neverStarted()])
      // the same worker connects again (its second popup) and loses its host once more, less than 10 minutes after its
      // rest. Last, as the shorter waits are the whole app's
      const same = await inPopup(x, (instance) => instance === worker)
      shortenWaits()
      x.endHost()
      say('again', { same, idle: (await x.idle(50000)) < 50000 })
      // the host of this same extension can no longer be started: its next worker had no connection to lose, and is not let
      // go, whatever is left of the lost connections and the rests of the one before it
      fs.chmodSync(forLate.host, 0o644)
      const before = x.host().length
      const next = await inPopup(x, (instance) => instance !== worker)
      await sleep(45000)
      say('no start', { next, started: x.host().length > before, running: x.running() })
    }
    if (UNLOCK_PART === 'U4') return await work()
    const { id, host, running, page, endHost, held } = await connected(standIns[0])
    if (UNLOCK_PART === 'U5') {
      endHost()
      await sleep(45000)
      return say('uncounted', { renamed, running: running() })
    }
    const open = async (step = 'popup') => {
      const at = Date.now()
      await globalThis.__swyr.dispatch('extensions.openPopup', { id })
      await sleep(2500)
      const view = await page().executeJavaScript("document.getElementById('view').textContent")
      say(step, { view, prompts: host().filter((l) => l.what === 'prompt' && l.at >= at).length })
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
