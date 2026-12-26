// npm run perf: headless performance measurements of the built app (out/) through the SWYR_TEST hook.
// Writes qa/out/perf-results.json. With --compare, exits 1 when a metric is more than 25 percent worse
// than qa/perf-baseline.json (its "after" block when present, else its "metrics").
// Options: --runs N (default 3), --compare, --save-baseline before|after (writes the medians into the baseline file).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { guardArgs, repo, sleep, testElectron } from '../tests/harness.mjs'
import { watchdog } from './watchdog.mjs'
import { tmpDir } from './tmp.mjs'

watchdog('perf', 35)

const { _electron } = createRequire(path.join(repo, 'package.json'))('playwright')

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, def) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def
}
const RUNS = Math.max(1, Number(opt('--runs', '3')) || 3)
const outDir = path.join(repo, 'qa/out')
const baselineFile = path.join(repo, 'qa/perf-baseline.json')
fs.mkdirSync(outDir, { recursive: true })

// production-like settings: the default warm cache (no SWYR_WARM_TABS) and no tight renderer process cap
delete process.env.SWYR_WARM_TABS
process.env.SWYR_RENDERER_LIMIT = process.env.SWYR_PERF_RENDERER_LIMIT || '64'
const SETTINGS = {
  build: 'production (electron-vite build, out/)',
  window: 'hidden (SWYR_TEST=1), except the *_shown metrics: shown off screen (SWYR_TEST_SHOWN=1), no Playwright',
  warmTabs: 'app default (SWYR_WARM_TABS unset)',
  rendererProcessLimit: process.env.SWYR_RENDERER_LIMIT,
  userData: 'fresh temp dir per run, seeded with the ad blocker cache of a warm-up launch (a returning user)',
  switches: 'Playwright automation switches that stop background throttling removed (qa/perf-switches.cjs)',
  pages: 'qa/fixtures/perf/page.html over 127.0.0.1 (timers + CSS animation)'
}

const withTimeout = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: ' + label)), ms))])

/** the built app under the test hook, like tests/harness.mjs, with throttling left as it is in a normal launch */
async function launch({ userData }) {
  const app = await _electron.launch({
    executablePath: testElectron(),
    args: [...guardArgs, '-r', path.join(repo, 'qa/perf-switches.cjs'), path.join(repo, 'out/main/index.js')],
    env: { ...process.env, SWYR_TEST: '1', SWYR_USER_DATA: userData, SWYR_SKIP_ONBOARDING: '1' },
    timeout: 60000
  })
  const t = {
    app,
    state: () => withTimeout(app.evaluate(() => globalThis.__swyr?.getState() ?? null), 10000, 'getState'),
    dispatch: (command, payload) => withTimeout(app.evaluate((_e, [c, p]) => globalThis.__swyr.dispatch(c, p), [command, payload]), 15000, command),
    async waitFor(pred, label, ms = 30000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const s = await t.state()
        if (s && pred(s)) return s
        await sleep(250)
      }
      throw new Error('timeout waiting for ' + label)
    },
    close: () => withTimeout(app.close(), 15000, 'close').catch(() => app.process().kill('SIGKILL'))
  }
  return t
}

// warm-up launch: fills the disk cache and fetches the ad blocker lists once, as a returning user has them
const seedDir = tmpDir('swyr-perf-seed-')
let adblockLists = 'bundled'
{
  const t = await launch({ userData: seedDir })
  for (let i = 0; i < 40 && adblockLists !== 'full'; i++) {
    await sleep(250)
    adblockLists = (await t.dispatch('platform.state', {}).catch(() => null))?.adblockLists ?? adblockLists
  }
  await t.close()
}
SETTINGS.adblockLists = adblockLists
const seed = (dir) => {
  const src = path.join(seedDir, 'adblock')
  if (fs.existsSync(src)) fs.cpSync(src, path.join(dir, 'adblock'), { recursive: true })
}

// fixture server: local files only, no network
const fixture = fs.readFileSync(path.join(repo, 'qa/fixtures/perf/page.html'))
const server = http.createServer((req, res) => {
  if (req.url?.startsWith('/page')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(fixture)
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const pageUrl = (n) => `http://127.0.0.1:${port}/page?n=${n}`

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d

/**
 * CPU metrics depend on what else the Mac is doing: on a busy machine swyr's processes share cores and land on
 * efficiency cores, and the same idle work costs more CPU time. Every CPU window therefore also measures the CPU
 * used outside the app at the same moment (all cores' busy time from os.cpus() minus the app's own CPU time). A
 * window with more than BUSY_CORES cores of outside load is measured again, up to 3 times; a CPU metric with no quiet
 * window in any run is reported "noisy" and does not fail --compare. A regression measured on a quiet machine still
 * fails it. The load-independent counters (hidden tabs, frames and timer callbacks per second, loaded views, RSS,
 * state writes) are gated as before.
 */
// a quiet desktop (window server, terminal, a browser, menu bar apps) already keeps about two cores busy
const BUSY_CORES = Number(process.env.SWYR_PERF_BUSY_CORES) || 3
const BUSY_RETRIES = 3
const busyCoreSeconds = () => os.cpus().reduce((a, c) => a + (c.times.user + c.times.nice + c.times.sys + c.times.irq) / 1000, 0)
const cpuDelta = (m0, m1) => {
  const byPid = new Map(m0.map((m) => [m.pid, m.cpu]))
  // cumulative CPU seconds used by processes alive at both samples
  return m1.reduce((a, m) => (byPid.has(m.pid) ? a + Math.max(0, m.cpu - byPid.get(m.pid)) : a), 0)
}
/** the app's CPU (percent of one core) over a window, with the load outside the app; measured again while busy */
async function cpuWindow(sample, seconds, label) {
  for (let attempt = 1; ; attempt++) {
    const m0 = await sample()
    const c0 = busyCoreSeconds()
    const w0 = performance.now()
    await sleep(seconds * 1000)
    const m1 = await sample()
    const c1 = busyCoreSeconds()
    const elapsed = (performance.now() - w0) / 1000
    const appSec = cpuDelta(m0, m1)
    const outside = Math.max(0, c1 - c0 - appSec) / elapsed
    const quiet = outside <= BUSY_CORES
    if (quiet || attempt > BUSY_RETRIES) {
      if (!quiet) console.log(`${label}: the machine stayed busy (${round(outside, 2)} cores outside the app); reported as noisy`)
      return { pct: (appSec / elapsed) * 100, outside, quiet }
    }
    console.log(`${label}: busy machine, ${round(outside, 2)} cores used outside the app; measuring again (${attempt}/${BUSY_RETRIES})`)
  }
}
/** outside load over a stretch that cannot be repeated (tab opens): measured, and noisy when busy */
function loadMeter() {
  const c0 = busyCoreSeconds()
  const w0 = performance.now()
  return (appSec) => {
    const outside = Math.max(0, busyCoreSeconds() - c0 - appSec) / ((performance.now() - w0) / 1000)
    return { outside, quiet: outside <= BUSY_CORES }
  }
}

async function metrics(t) {
  return t.app.evaluate(({ app }) =>
    app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, kb: m.memory.workingSetSize, cpu: m.cpu.cumulativeCPUUsage ?? 0 }))
  )
}
const totalMB = (ms) => ms.reduce((a, m) => a + m.kb, 0) / 1024

async function waitLoaded(t, ms = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const busy = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.isLoading()))
    if (!busy) return
    await sleep(100)
  }
}

async function openTabs(t, from, to) {
  for (let i = from; i < to; i++) await t.dispatch('tab.new', { url: pageUrl(i) })
  await t.waitFor((s) => s.items.filter((i) => /Perf fixture/.test(i.title)).length >= Math.min(to, 8) || s.items.length >= to, 'titles')
  await waitLoaded(t)
}

/** median of 20 switches among the 4 most recent tabs, until the sidebar shows the new active row */
async function switchLatency(t) {
  const ids = (await t.state()).windows[0].loaded.slice(0, 4)
  const switches = []
  for (let i = 0; i < 20; i++) {
    const id = ids[(i + 1) % ids.length]
    switches.push(
      await t.app.evaluate(async ({ webContents }, id) => {
        const shell = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell'))
        const start = performance.now()
        await globalThis.__swyr.dispatch('tab.activate', { id })
        const probe = `(() => { const el = document.querySelector('[data-item-id="${id}"]'); return Boolean(el && el.className.includes('row-active')) })()`
        while (!(await shell.executeJavaScript(probe))) await new Promise((r) => setTimeout(r, 1))
        return performance.now() - start
      }, id)
    )
    await sleep(150)
  }
  return median(switches)
}

async function waitReady(t) {
  for (;;) {
    const ready = await t.app.evaluate(({ webContents }) => {
      const all = webContents.getAllWebContents()
      const shell = all.find((w) => w.getURL().startsWith('swyr://shell'))
      return Boolean(globalThis.__swyr?.getState()?.windows?.length && shell && !all.some((w) => w.isLoading()))
    })
    if (ready) return
    await sleep(10)
  }
}

/** cumulative CPU seconds of the main process, the shell and the overlay */
async function cpuByRole(t) {
  return t.app.evaluate(({ app, webContents }) => {
    const role = new Map()
    for (const w of webContents.getAllWebContents()) {
      const u = w.getURL()
      role.set(w.getOSProcessId(), u.startsWith('swyr://shell') ? 'shell' : u.startsWith('swyr://overlay') ? 'overlay' : 'page')
    }
    const out = { main: 0, shell: 0, overlay: 0 }
    for (const m of app.getAppMetrics()) {
      const k = m.type === 'Browser' ? 'main' : role.get(m.pid)
      if (k in out) out[k] += m.cpu.cumulativeCPUUsage ?? 0
    }
    return out
  })
}

/**
 * a returning user's profile: 60 pinned tabs and a full archive (2000 entries), every item with a small data: favicon,
 * the shape a few months of use leave in state.json
 */
function writeHeavyState(dir) {
  const st = JSON.parse(fs.readFileSync(path.join(seedDir, 'state.json'), 'utf8'))
  const space = st.spaces[0]
  const icon = 'data:image/png;base64,' + Buffer.alloc(900, 7).toString('base64')
  const now = Date.now()
  const mk = (i, section) => ({
    id: 'perf' + i,
    spaceId: space.id,
    profileId: space.profileId,
    parentId: null,
    section,
    kind: 'tab',
    order: i,
    customTitle: null,
    pinnedUrl: section === 'pinned' ? `https://site${i}.example/` : null,
    url: `https://site${i}.example/some/long/path/${i}?q=${'x'.repeat(40)}`,
    title: `Some page title number ${i} - Example site`,
    favicon: icon,
    createdAt: now - 1e8,
    lastActiveAt: now - 1e7
  })
  st.items.push(...Array.from({ length: 60 }, (_, i) => mk(i, 'pinned')))
  st.archive = Array.from({ length: 2000 }, (_, i) => ({ id: 'perfa' + i, item: mk(1000 + i, 'today'), archivedAt: now - i * 1e5, reason: 'auto' }))
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(st))
}

async function heavyRun(r) {
  const userData = tmpDir('swyr-perf-heavy-')
  seed(userData)
  writeHeavyState(userData)
  const t = await launch({ userData })
  try {
    await waitReady(t)
    await sleep(2000)
    const all0 = await metrics(t)
    const c0 = await cpuByRole(t)
    const load = loadMeter()
    await openTabs(t, 100, 110)
    await sleep(3000)
    const c1 = await cpuByRole(t)
    const { outside, quiet } = load(cpuDelta(all0, await metrics(t)))
    r.heavyMainCpu = c1.main - c0.main
    r.heavyUiCpu = c1.shell - c0.shell + (c1.overlay - c0.overlay)
    r.load ??= {}
    r.load.heavyMainCpu = r.load.heavyUiCpu = { outside, quiet }
    r.heavyTabSwitch = await switchLatency(t)
    r.heavyStateSize = fs.statSync(path.join(userData, 'state.json')).size / 1024
  } finally {
    await t.close()
    fs.rmSync(userData, { recursive: true, force: true })
  }
}

/**
 * The app started without Playwright, driven over the test hook's stdin channel (SWYR_TEST_STDIO). Playwright turns on
 * focus emulation for every page it attaches to, which counts as a capture: every webContents then reports
 * isBeingCaptured() and stays "visible", so no page is ever hidden or throttled under it. Background tab behaviour
 * can only be measured without it.
 */
async function launchStdio({ userData, env = {}, args = [] }) {
  // the test copy of Electron (tests/harness.mjs): no Dock icon and no activation from the first instant
  const proc = spawn(testElectron(), [...guardArgs, ...args, path.join(repo, 'out/main/index.js')], {
    env: { ...process.env, SWYR_TEST: '1', SWYR_TEST_STDIO: '1', SWYR_USER_DATA: userData, SWYR_SKIP_ONBOARDING: '1', ...env },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const waiting = new Map()
  let seq = 0
  let buf = ''
  proc.stdout.setEncoding('utf8')
  proc.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.startsWith('SWYR-TEST-REPLY ')) continue
      const m = JSON.parse(line.slice(16))
      waiting.get(m.id)?.(m)
      waiting.delete(m.id)
    }
  })
  const call = (method, ...a) =>
    withTimeout(
      new Promise((res, rej) => {
        const id = ++seq
        waiting.set(id, (m) => (m.error ? rej(new Error(m.error)) : res(m.value)))
        proc.stdin.write(JSON.stringify({ id, method, args: a }) + '\n')
      }),
      20000,
      method
    )
  const t = {
    proc,
    call,
    state: () => call('getState'),
    dispatch: (c, p) => call('dispatch', c, p),
    async waitFor(pred, label, ms = 30000) {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) {
        const s = await t.state().catch(() => null)
        if (s && pred(s)) return s
        await sleep(250)
      }
      throw new Error('timeout waiting for ' + label)
    },
    async close() {
      const gone = new Promise((r) => proc.once('exit', r))
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      await Promise.race([gone, sleep(5000)])
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    }
  }
  return t
}

/** what a page does over 3 s: its visibility, animation frames per second and 10 ms timer callbacks per second */
const RATE_PROBE = `new Promise((res) => {
  let raf = 0, tm = 0
  const t0 = performance.now()
  const f = () => { raf++; requestAnimationFrame(f) }
  requestAnimationFrame(f)
  const iv = setInterval(() => tm++, 10)
  setTimeout(() => {
    clearInterval(iv)
    const s = (performance.now() - t0) / 1000
    res({ vis: document.visibilityState, raf: raf / s, timers: tm / s })
  }, 3000)
})`

/**
 * Background tabs in a window that is really shown: the window sits outside every display (SWYR_TEST_SHOWN), never
 * focused. macOS counts a window off every screen as occluded and Chromium then hides all of its pages, the tab on
 * screen too, which no real window on a screen does; --disable-backgrounding-occluded-windows turns that one rule off,
 * so the window behaves like one on a screen. The control is the active tab, which must stay visible.
 */
async function shownRun(r) {
  const userData = tmpDir('swyr-perf-shown-')
  seed(userData)
  const t = await launchStdio({
    userData,
    // every one of the 10 background tabs stays loaded, so each one can be asked how it runs
    env: { SWYR_TEST_SHOWN: '1', SWYR_WARM_TABS: '16', SWYR_RENDERER_LIMIT: process.env.SWYR_RENDERER_LIMIT },
    args: ['--disable-backgrounding-occluded-windows']
  })
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'shown window')
    await sleep(2000)
    for (let i = 0; i < 11; i++) await t.dispatch('tab.new', { url: pageUrl(200 + i) })
    await t.waitFor((s) => Object.values(s.windows[0].tabs).every((x) => !x.loading) && s.windows[0].loaded.length >= 11, 'shown tabs loaded')
    await sleep(3000)
    const s = await t.state()
    const active = s.windows[0].activeItemId
    const bg = s.windows[0].loaded.filter((id) => id !== active)
    const probes = await Promise.all([active, ...bg].map((id) => t.dispatch('page.runJs', { itemId: id, js: RATE_PROBE }).catch(() => null)))
    const [fg, ...rest] = probes
    r.shownFgVisible = fg?.vis === 'visible' ? 1 : 0
    r.shownFgRaf = fg?.raf ?? 0
    r.shownBgCount = rest.length
    r.shownBgHidden = rest.filter((p) => p?.vis === 'hidden').length
    r.shownBgRaf = median(rest.map((p) => p?.raf ?? 0))
    r.shownBgTimers = median(rest.map((p) => p?.timers ?? 0))
    if (!r.shownFgVisible) console.log('shown run: the active tab did not report visible; the window was not treated as shown', JSON.stringify(fg))
    // idle CPU over 30 s, 1 active + 10 background fixture tabs
    await sleep(2000)
    const w = await cpuWindow(() => t.call('appMetrics'), 30, 'shown idle CPU')
    r.shownIdleCpu = w.pct
    r.load ??= {}
    r.load.shownIdleCpu = { outside: w.outside, quiet: w.quiet }
    // a tab opened in the background (Cmd+click) that was never on screen
    const before = new Set((await t.state()).items.map((i) => i.id))
    await t.dispatch('tab.new', { url: pageUrl(300), background: true })
    const s2 = await t.waitFor((x) => x.items.some((i) => !before.has(i.id) && /Perf fixture 300/.test(i.title)), 'background-opened tab')
    const fresh = s2.items.find((i) => !before.has(i.id)).id
    await sleep(1000)
    const p = await t.dispatch('page.runJs', { itemId: fresh, js: RATE_PROBE }).catch(() => null)
    r.shownBgOpenedHidden = p?.vis === 'hidden' ? 1 : 0
  } finally {
    await t.close()
    fs.rmSync(userData, { recursive: true, force: true })
  }
}

/** 20 tabs opened, then left alone past the unload time (SWYR_TAB_UNLOAD_MS): what the app holds afterwards */
async function unloadRun(r) {
  const userData = tmpDir('swyr-perf-unload-')
  seed(userData)
  process.env.SWYR_TAB_UNLOAD_MS = '8000'
  const t = await launch({ userData })
  delete process.env.SWYR_TAB_UNLOAD_MS
  try {
    await waitReady(t)
    await openTabs(t, 400, 420)
    const s = await t.waitFor((x) => x.windows[0].loaded.length <= 1, 'background tabs unloaded', 40000)
    r.loadedAfterUnload = s.windows[0].loaded.length
    await sleep(3000)
    r.rssAfterUnload = totalMB(await metrics(t))
  } finally {
    await t.close()
    fs.rmSync(userData, { recursive: true, force: true })
  }
}

async function oneRun(run) {
  const userData = tmpDir('swyr-perf-')
  seed(userData)
  const r = {}
  const t0 = performance.now()
  const t = await launch({ userData })
  try {
    // cold start: process spawn until the window's shell and overlay finished loading and nothing is loading
    await waitReady(t)
    r.coldStart = performance.now() - t0
    await sleep(2000)

    await openTabs(t, 0, 1)
    await sleep(3000)
    r.rss1 = totalMB(await metrics(t))

    await openTabs(t, 1, 10)
    await sleep(3000)
    r.rss10 = totalMB(await metrics(t))

    // one more active tab, so 10 tabs sit in the background; idle CPU over 30 s and state writes over 60 s
    await openTabs(t, 10, 11)
    await sleep(3000)
    const stateFile = path.join(userData, 'state.json')
    const sig = () => {
      try {
        const st = fs.statSync(stateFile)
        return `${st.ino}:${st.mtimeMs}:${st.size}`
      } catch {
        return ''
      }
    }
    let last = sig()
    let writes = 0
    let size = 0
    // writes are counted over exactly 60 s, however long the CPU window takes on a busy machine
    const p0 = performance.now()
    const poll = setInterval(() => {
      const s = sig()
      if (s !== last && performance.now() - p0 <= 60000) {
        writes++
        last = s
        size = Number(s.split(':')[2]) || size
      }
    }, 20)
    const w = await cpuWindow(() => metrics(t), 30, 'idle CPU')
    r.idleCpu = w.pct
    r.load ??= {}
    r.load.idleCpu = { outside: w.outside, quiet: w.quiet }
    r.loadedAtIdle = (await t.state()).windows[0].loaded.length
    await sleep(Math.max(0, 60000 - (performance.now() - p0)) + 100)
    clearInterval(poll)
    r.stateWrites = writes
    try {
      r.stateSize = fs.statSync(stateFile).size / 1024
    } catch {
      r.stateSize = size / 1024
    }

    await openTabs(t, 11, 20)
    await sleep(3000)
    r.rss20 = totalMB(await metrics(t))
    r.loadedAt20 = (await t.state()).windows[0].loaded.length

    // tab switch latency: command until the sidebar shows the new active row, over the 4 most recent (warm) tabs
    r.tabSwitch = await switchLatency(t)

    // command bar open latency: command until the overlay renders a focused command input
    const opens = []
    for (let i = 0; i < 10; i++) {
      opens.push(
        await t.app.evaluate(async ({ webContents }) => {
          const ov = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://overlay'))
          const start = performance.now()
          await globalThis.__swyr.dispatch('commandbar.open', {})
          const probe = `(() => { const el = document.querySelector('[cmdk-input]'); return Boolean(el && document.activeElement === el) })()`
          while (!(await ov.executeJavaScript(probe))) await new Promise((r) => setTimeout(r, 1))
          return performance.now() - start
        })
      )
      await t.dispatch('commandbar.close', {})
      await sleep(250)
    }
    r.commandBar = median(opens)

    // leaks on tab close: close 19 of the 20 tabs, then count what is still alive
    const keepId = (await t.state()).windows[0].activeItemId
    for (const item of (await t.state()).items.filter((i) => i.kind === 'tab' && i.id !== keepId)) await t.dispatch('tab.close', { id: item.id })
    await sleep(3000)
    r.liveAfterClose = await t.app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).length)
    r.rssAfterClose = totalMB(await metrics(t))

    // quit time: app.quit() until the main process exits
    const proc = t.app.process()
    const exited = new Promise((res) => proc.once('exit', res))
    // the quit path's own steps, stamped inside the app (P-008): what is left after "exit" is process teardown
    const phases = []
    const onOut = (d) => {
      for (const m of String(d).matchAll(/\[perf-quit\] (\S+) (\d+)/g)) phases.push([m[1], Number(m[2])])
    }
    proc.stdout?.on('data', onOut)
    await t.app.evaluate(({ app }) => {
      const stamp = (name) => process.stdout.write(`[perf-quit] ${name} ${Date.now()}\n`)
      for (const ev of ['before-quit', 'window-all-closed', 'will-quit', 'quit']) app.on(ev, () => stamp(ev))
      process.on('exit', () => stamp('exit'))
    })
    const q0 = performance.now()
    const d0 = Date.now()
    await t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 0)).catch(() => undefined)
    await Promise.race([exited, sleep(20000)])
    r.quit = performance.now() - q0
    r.quitInApp = (phases.find(([n]) => n === 'exit')?.[1] ?? d0) - d0
    console.log(`quit ${round(r.quit)} ms: ` + phases.map(([n, ts]) => `${n} +${ts - d0}`).join(', '))
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
  } catch (err) {
    try {
      t.app.process().kill('SIGKILL')
    } catch {
      /* already gone */
    }
    throw err
  } finally {
    fs.rmSync(userData, { recursive: true, force: true })
  }
  await heavyRun(r)
  await shownRun(r)
  await unloadRun(r)
  console.log(`run ${run}:`, JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'load').map(([k, v]) => [k, round(v)]))))
  return r
}

const DEFS = [
  ['cold_start_ms', 'coldStart', 'ms', 'spawn until shell and overlay loaded and idle'],
  ['rss_1_tab_mb', 'rss1', 'MB', 'sum of working set over app.getAppMetrics(), 1 fixture tab'],
  ['rss_10_tabs_mb', 'rss10', 'MB', 'same, 10 fixture tabs opened'],
  ['rss_20_tabs_mb', 'rss20', 'MB', 'same, 20 fixture tabs opened'],
  [
    'idle_cpu_10_bg_tabs_pct',
    'idleCpu',
    '% of one core',
    '30 s idle, 1 active + 10 background fixture tabs, hidden window under Playwright. HARNESS ARTIFACT for background tabs: Playwright focus emulation keeps every page captured and visible, so nothing is throttled here; real use is idle_cpu_10_bg_tabs_shown_pct'
  ],
  ['idle_cpu_10_bg_tabs_shown_pct', 'shownIdleCpu', '% of one core', '30 s idle, 1 active + 10 loaded background fixture tabs, window shown off screen, no Playwright (P-001)'],
  ['bg_tab_visibility_hidden_count', 'shownBgHidden', 'tabs', 'of 10 loaded background tabs in the shown window, how many report document.visibilityState "hidden"', 'higher'],
  ['fg_tab_visible_shown', 'shownFgVisible', 'tabs', 'control: 1 when the active tab of the shown window reports "visible"', 'higher'],
  ['bg_opened_tab_hidden_shown', 'shownBgOpenedHidden', 'tabs', '1 when a tab opened in the background (never on screen) reports "hidden" in the shown window', 'higher'],
  ['fg_tab_raf_per_s_shown', 'shownFgRaf', 'frames/s', 'requestAnimationFrame callbacks per second in the active tab of the shown window (control)', 'info'],
  ['bg_tab_raf_per_s_shown', 'shownBgRaf', 'frames/s', 'median requestAnimationFrame callbacks per second over the 10 background tabs of the shown window'],
  ['bg_tab_timer_hz_shown', 'shownBgTimers', 'callbacks/s', 'median 10 ms setInterval callbacks per second over the 10 background tabs of the shown window (100 unthrottled)'],
  ['rss_after_idle_unload_mb', 'rssAfterUnload', 'MB', 'total working set with 20 fixture tabs opened, after the background tabs passed the unload time (SWYR_TAB_UNLOAD_MS=8000)'],
  ['loaded_views_after_unload', 'loadedAfterUnload', 'views', 'tab views still loaded after the unload time, of 20 tabs (the active one expected)'],
  ['tab_switch_ms', 'tabSwitch', 'ms', 'median of 20 switches among 4 warm tabs, until the sidebar row is active'],
  ['command_bar_open_ms', 'commandBar', 'ms', 'median of 10 opens, until the command input has focus'],
  ['live_webcontents_after_close', 'liveAfterClose', 'webContents', 'live webContents after closing 19 of 20 tabs (shell, overlay, 1 tab expected)'],
  ['rss_after_close_mb', 'rssAfterClose', 'MB', 'total working set 3 s after closing 19 of 20 tabs'],
  ['quit_ms', 'quit', 'ms', 'app.quit() until the main process exits, 1 tab left open'],
  ['quit_in_app_ms', 'quitInApp', 'ms', 'app.quit() until the main process runs its exit handlers (the rest of quit_ms is process teardown)', 'info'],
  ['heavy_tab_switch_ms','heavyTabSwitch', 'ms', 'tab switch as above, returning-user profile (60 pinned tabs, 2000 archive entries)'],
  ['heavy_main_cpu_10_opens_s', 'heavyMainCpu', 'CPU s', 'main process CPU seconds while 10 tabs open and load, returning-user profile'],
  ['heavy_ui_cpu_10_opens_s', 'heavyUiCpu', 'CPU s', 'shell + overlay renderer CPU seconds while 10 tabs open and load, returning-user profile'],
  ['heavy_state_json_kb', 'heavyStateSize', 'KB', 'state.json size, returning-user profile'],
  ['state_writes_60s_idle', 'stateWrites', 'writes', 'state.json replacements during 60 s idle, 11 tabs'],
  ['state_json_kb', 'stateSize', 'KB', 'state.json size after the idle window, 11 tabs'],
  ['loaded_views_at_idle', 'loadedAtIdle', 'views', 'tab views kept loaded during the idle window (of 11 tabs)'],
  ['loaded_views_at_20', 'loadedAt20', 'views', 'tab views kept loaded with 20 tabs open']
]

const runs = []
try {
  for (let i = 1; i <= RUNS; i++) runs.push(await oneRun(i))
} finally {
  server.close()
  fs.rmSync(seedDir, { recursive: true, force: true })
}

const result = {
  date: new Date().toISOString(),
  runs: RUNS,
  aggregate: 'median of runs',
  busyCores: BUSY_CORES,
  metrics: DEFS.map(([name, key, unit, how, better = 'lower']) => {
    const samples = runs.map((r) => round(r[key]))
    const loads = runs.map((r) => r.load?.[key])
    if (!loads.some(Boolean)) return { name, value: round(median(runs.map((r) => r[key]))), unit, better, settings: { ...SETTINGS, how }, samples }
    // a CPU metric: the median of the windows measured on a quiet machine, or "noisy" when there were none
    const quiet = runs.filter((r) => r.load?.[key]?.quiet).map((r) => r[key])
    return {
      name,
      value: round(median(quiet.length ? quiet : runs.map((r) => r[key]))),
      unit,
      better,
      settings: { ...SETTINGS, how },
      samples,
      status: quiet.length ? 'measured' : 'noisy',
      outsideLoadCores: loads.map((l) => round(l?.outside ?? 0, 2)),
      quietSamples: quiet.length
    }
  })
}
fs.writeFileSync(path.join(outDir, 'perf-results.json'), JSON.stringify(result, null, 2) + '\n')
for (const m of result.metrics) {
  const load = m.outsideLoadCores ? `  outside load ${m.outsideLoadCores.join(', ')} cores${m.status === 'noisy' ? ', NOISY' : ''}` : ''
  console.log(`${m.name.padEnd(26)} ${String(m.value).padStart(9)} ${m.unit}   [${m.samples.join(', ')}]${load}`)
}

const save = opt('--save-baseline', '')
if (save === 'before' || save === 'after') {
  const base = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : {}
  const label = opt('--label', '')
  const block = { date: result.date, runs: RUNS, ...(label ? { label } : {}), metrics: result.metrics.map(({ name, value, unit, better, settings }) => ({ name, value, unit, better, settings })) }
  // a baseline must come from a quiet machine
  const noisy = result.metrics.filter((m) => m.status === 'noisy').map((m) => m.name)
  if (noisy.length) {
    console.error(`not saving a baseline: ${noisy.join(', ')} measured only on a busy machine`)
    process.exit(1)
  }
  if (save === 'before') {
    base.note = 'medians of npm run perf; "metrics" is the code before the performance fixes, "after" once they landed'
    base.date = block.date
    base.runs = RUNS
    base.metrics = block.metrics
  } else {
    // the previous "after" block stays as history
    if (base.after) (base.history ??= []).push(base.after)
    base.after = block
  }
  fs.writeFileSync(baselineFile, JSON.stringify(base, null, 2) + '\n')
  console.log('baseline', save, 'written')
}

if (flag('--compare')) {
  const base = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  const ref = base.after?.metrics ?? base.metrics
  // lower is better unless a metric says otherwise; small absolute slack keeps near-zero values from tripping on noise
  const SLACK = { ms: 15, MB: 40, '% of one core': 2, writes: 1, KB: 1, views: 0, webContents: 0, 'CPU s': 0.05, tabs: 0, 'frames/s': 2, 'callbacks/s': 2 }
  // quit has rare slow exits (P-008 in bugs/performance.md): one in a few runs takes 150 to 900 ms
  const SLACK_BY_NAME = { quit_ms: 150 }
  let worse = 0
  for (const m of result.metrics) {
    const b = ref.find((x) => x.name === m.name)
    if (!b) continue
    if (m.better === 'info') continue
    if (m.status === 'noisy') {
      console.log(`noisy ${m.name}: ${m.value} vs ${b.value} (busy machine in every run: ${m.outsideLoadCores.join(', ')} cores outside the app; not gated)`)
      continue
    }
    const slack = SLACK_BY_NAME[m.name] ?? SLACK[m.unit] ?? 0
    const limit = m.better === 'higher' ? b.value * 0.75 - slack : b.value * 1.25 + slack
    const bad = m.better === 'higher' ? m.value < limit : m.value > limit
    if (bad) worse++
    console.log(`${bad ? 'WORSE' : 'ok   '} ${m.name}: ${m.value} vs ${b.value} (limit ${round(limit)})`)
  }
  if (worse) {
    console.error(`${worse} metric(s) more than 25 percent worse than the baseline`)
    process.exit(1)
  }
}
