// The Electron side of the speed finder (qa/find/speed.mjs). Two uses, both started by it and never by a person:
//  - as the main script (SPEED_PLAIN=1): one bare hidden window of plain Electron with nothing of swyr's in it;
//  - loaded with -r before swyr's own main script: watches the tab the benchmark runs in from inside the process
//    (no remote debugging, no automation switches), and turns single parts of swyr off for an on/off measurement
//    (SPEED_OFF, see `parts`).
// Pages render off screen (Chromium's offscreen rendering), so they are visible to themselves and get animation
// frames while no window is ever shown. The score goes to stdout as one "SPEED {json}" line; then the app quits.
/* eslint-disable @typescript-eslint/no-require-imports -- loaded with -r, so CommonJS */
/* global require, process, setTimeout, setInterval, clearInterval */
const { app, BrowserWindow, ipcMain, session } = require('electron')

const url = process.env.SPEED_URL
const read = process.env.SPEED_READ
const plain = process.env.SPEED_PLAIN === '1'
const off = new Set((process.env.SPEED_OFF ?? '').split('+').filter(Boolean))

for (const s of (process.env.SPEED_SWITCHES ?? '').split(' ').filter(Boolean)) {
  const [name, ...v] = s.replace(/^--/, '').split('=')
  if (v.length) app.commandLine.appendSwitch(name, v.join('='))
  else app.commandLine.appendSwitch(name)
}

// "a11y": the accessibility tree is on, as macOS assistive apps (and many window and text tools) switch it on
if (off.has('a11y')) app.whenReady().then(() => app.setAccessibilitySupportEnabled(true))
// "ax=nativeAPIs/webContents": only these parts of it
const ax = [...off].find((o) => o.startsWith('ax='))
if (ax) app.whenReady().then(() => app.setAccessibilitySupportFeatures(ax.slice(3).split('/').filter(Boolean)))

const count = {}
const bump = (k) => (count[k] = (count[k] ?? 0) + 1)

/** follow the page until its score is in, then report it and quit */
function watch(wc) {
  if (wc.speedWatched) return
  wc.speedWatched = true
  // off screen pages draw 60 times a second unless told otherwise; "fps120" matches a 120 Hz display
  if (off.has('fps120')) wc.setFrameRate(120)
  const cpu0 = process.getCPUUsage().cumulativeCPUUsage ?? 0
  const t0 = Date.now()
  let busy = false
  const timer = setInterval(async () => {
    if (busy || wc.isDestroyed()) return
    busy = true
    // a call into a document that goes away may never answer: each one has its own time limit
    const late = new Promise((resolve) => setTimeout(resolve, 3000, null))
    const r = await Promise.race([wc.mainFrame.executeJavaScript(read).catch(() => null), late])
    busy = false
    if (!r) return
    clearInterval(timer)
    const metrics = app.getAppMetrics().map((m) => ({ type: m.type, name: m.name, cpu: m.cpu.cumulativeCPUUsage }))
    r.accessibility = app.getAccessibilitySupportFeatures()
    r.app = { seconds: (Date.now() - t0) / 1000, mainCpu: (process.getCPUUsage().cumulativeCPUUsage ?? 0) - cpu0, metrics, count }
    process.stdout.write('\nSPEED ' + JSON.stringify(r) + '\n')
    setTimeout(() => app.quit(), 300)
    setTimeout(() => app.exit(0), 6000)
  }, 4000)
}

if (plain) {
  app.setActivationPolicy('prohibited')
  if (process.env.SPEED_USER_DATA) app.setPath('userData', process.env.SPEED_USER_DATA)
  if (off.has('nosandbox') === false) app.enableSandbox()
  app.whenReady().then(() => {
    // the page is a stranger's: it may ask for nothing and open nothing (a window it opens would be on screen)
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, answer) => answer(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    session.defaultSession.setDevicePermissionHandler(() => false)
    session.defaultSession.on('will-download', (e) => e.preventDefault())
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 820,
      webPreferences: { sandbox: true, contextIsolation: true, disableDialogs: true, offscreen: { deviceScaleFactor: 2 } }
    })
    win.webContents.setAudioMuted(true)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    void win.loadURL(url)
    watch(win.webContents)
  })
} else {
  /** parts of swyr an experiment can leave out: each patches the engine call the part goes through */
  const wrap = (proto, name, make) => {
    const original = proto[name]
    proto[name] = make(original)
  }
  // "observer": the blocker's page script never watches the page for new classes, ids and links
  wrap(ipcMain, 'handle', (f) => function (channel, fn) {
    if (off.has('observer') && channel.endsWith('/is-mutation-observer-enabled')) return f.call(this, channel, async () => false)
    if (!channel.endsWith('/inject-cosmetic-filters')) return f.call(this, channel, fn)
    return f.call(this, channel, (...a) => (bump('cosmetic questions'), fn(...a)))
  })
  let patched = false
  app.on('web-contents-created', (_e, wc) => {
    if (!patched) {
      patched = true
      const proto = Object.getPrototypeOf(wc)
      wrap(proto, 'insertCSS', (f) => function (css, o) {
        const drag = css.includes('app-region')
        bump(drag ? 'insertCSS drag' : 'insertCSS other')
        // "drag=<value>": the same rule with another value; "dragplain": without the pseudo-elements
        const value = [...off].find((x) => x.startsWith('drag='))
        if (drag && value) css = css.replace(/(app-region: )[\w-]+/g, '$1' + value.slice(5))
        if (drag && off.has('dragplain')) css = css.replace('*, *::before, *::after', '*')
        if ((drag && off.has('drag')) || (!drag && off.has('cosmetics'))) return Promise.resolve('')
        return f.call(this, css, o)
      })
    }
    wc.on('did-frame-navigate', (_ev, u, _c, _s, main, pid, rid) => {
      bump('frame navigations')
      if (main && u.startsWith(url.split('?')[0])) watch(wc)
      if (main) return
      const { webFrameMain } = require('electron')
      const frame = webFrameMain.fromId(pid, rid)
      if (!frame) return
      const proto = Object.getPrototypeOf(frame)
      if (proto.speedPatched) return
      proto.speedPatched = true
      wrap(proto, 'executeJavaScript', (f) => function (code, ...rest) {
        const cosmetic = code.includes('data-swyr-cosmetic')
        if (cosmetic) {
          bump('frame cosmetic style')
          count['frame cosmetic bytes'] = code.length
        }
        if (cosmetic && off.has('framecss')) return Promise.resolve(undefined)
        return f.call(this, code, ...rest)
      })
    })
  })
  app.on('session-created', (ses) => {
    const f = ses.registerPreloadScript
    ses.registerPreloadScript = function (o) {
      bump('preload ' + o.id)
      if (off.has('adblockpreload') && /adblock/.test(o.id ?? '')) return ''
      if (off.has('preloads')) return ''
      return f.call(this, o)
    }
  })
}
