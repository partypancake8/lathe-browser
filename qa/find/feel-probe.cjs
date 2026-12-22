// Loaded with -r before the built app by qa/find/feel.mjs (test runs only): times everyday navigation from inside the
// main process, with no debugger attached (one attached to every page holds each new page process up).
/* global require, process, performance, setTimeout, setImmediate, setInterval, clearInterval */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded with -r, so CommonJS
const { app, webContents } = require('electron')

if (process.env.SWYR_TEST === '1') {
  // the fixture's one certificate counts as valid for every name: a connection made ahead of a page has no
  // certificate-error event to be trusted by
  if (process.env.SWYR_FEEL_SPKI) app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', process.env.SWYR_FEEL_SPKI)
  // the names and ports a run points at this Mac, default ports included (the app's own test switch maps no ports)
  if (/^(MAP [a-z0-9.*-]+ 127\.0\.0\.1:\d+(, ?|$))+$/.test(process.env.SWYR_FEEL_RULES ?? '')) app.commandLine.appendSwitch('host-resolver-rules', process.env.SWYR_FEEL_RULES)
  const now = () => performance.now()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  /** every main-frame step of every page: { t, ev, id, url } */
  const log = []
  app.on('web-contents-created', (_e, wc) => {
    const note = (ev, url) => log.push({ t: now(), ev, id: wc.id, url, pid: wc.isDestroyed() ? 0 : wc.getOSProcessId() })
    wc.on('did-start-navigation', (d) => d.isMainFrame && !d.isSameDocument && note('start', d.url))
    wc.on('did-navigate', (_e2, url) => note('commit', url))
    wc.on('dom-ready', () => note('dom', wc.getURL()))
  })
  const until = async (fn, label, ms = 15000) => {
    const t0 = now()
    for (;;) {
      const v = await fn()
      if (v) return v
      if (now() - t0 > ms) throw new Error('timeout: ' + label)
      await new Promise((r) => setImmediate(r))
    }
  }
  const bare = (url) => url.replace(/\/$/, '')
  const after = (t0, ev, url) => log.find((x) => x.t >= t0 && x.ev === ev && bare(x.url) === bare(url))
  /** the three steps of a load, from t0 */
  const load = async (t0, url) => {
    const dom = await until(() => after(t0, 'dom', url), 'load of ' + url)
    const commit = after(t0, 'commit', url)
    const start = log.filter((x) => x.t >= t0 && x.ev === 'start' && x.id === dom.id)[0]
    return { start: start ? start.t - t0 : 0, commit: commit.t - t0, dom: dom.t - t0 }
  }
  const page = (url) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === url)
  const view = (host) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(`swyr://${host}`))
  const actions = {
    /** an address opened in a new tab */
    async open(url) {
      const t0 = now()
      const id = await globalThis.__swyr.dispatch('tab.new', { url })
      return { ...(await load(t0, url)), id }
    },
    /** an address opened in the tab in front */
    async navigate(url) {
      const t0 = now()
      await globalThis.__swyr.dispatch('tab.navigate', { url })
      return load(t0, url)
    },
    /** Back or Forward, to the page at url */
    async go(command, url) {
      const t0 = now()
      await globalThis.__swyr.dispatch(command, {})
      return load(t0, url)
    },
    /** a click on the link that fills the page: the button is held `held` ms, and the time runs from its press */
    async click(from, to, held) {
      const wc = page(from)
      wc.sendInputEvent({ type: 'mouseMove', x: 60, y: 60 })
      await sleep(150)
      const t0 = now()
      wc.sendInputEvent({ type: 'mouseDown', x: 60, y: 60, button: 'left', clickCount: 1 })
      await sleep(held)
      wc.sendInputEvent({ type: 'mouseUp', x: 60, y: 60, button: 'left', clickCount: 1 })
      return load(t0, to)
    },
    /** Cmd+T: until the bar's field is there with the focus; then it closes */
    async bar() {
      const overlay = view('overlay')
      const t0 = now()
      await globalThis.__swyr.dispatch('commandbar.open', {})
      await until(() => overlay.executeJavaScript(`document.activeElement?.tagName === 'INPUT'`), 'the bar')
      const t = now() - t0
      await globalThis.__swyr.dispatch('commandbar.close', {})
      return { bar: t }
    },
    /** an address typed in the bar and opened with Enter, `pause` ms after the last letter; the time runs from Enter */
    async type(text, url, pause) {
      const overlay = view('overlay')
      await globalThis.__swyr.dispatch('commandbar.open', {})
      await until(() => overlay.executeJavaScript(`document.activeElement?.tagName === 'INPUT'`), 'the bar')
      overlay.focus()
      await overlay.insertText(text)
      await sleep(pause)
      const t0 = now()
      overlay.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      overlay.sendInputEvent({ type: 'char', keyCode: 'Return' })
      overlay.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      return load(t0, url)
    },
    /** a tab chosen in the sidebar: until its row is drawn as the active one */
    async activate(id) {
      const shell = view('shell')
      const t0 = now()
      await globalThis.__swyr.dispatch('tab.activate', { id })
      const done = now() - t0
      await until(() => shell.executeJavaScript(`Boolean(document.querySelector('[data-item-id="${id}"]')?.className.includes('row-active'))`), 'the active row')
      return { switched: done, row: now() - t0 }
    },
    async close(id) {
      await globalThis.__swyr.dispatch('tab.close', { id, force: true })
      return {}
    }
  }
  const timer = setInterval(() => {
    if (!globalThis.__swyr) return
    clearInterval(timer)
    globalThis.__swyr.feel = (name, ...args) => actions[name](...args)
  }, 20)
}
