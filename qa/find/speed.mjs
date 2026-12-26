// Speed finder: Speedometer 3.1 (https://browserbench.org/Speedometer3.1/) in several browsers in turn, hidden, one at
// a time, so each round compares them under the same load on this Mac.
//   node qa/find/speed.mjs [--rounds 3] [--iterations 10] [--suites 'A;B'] [--page dom|/folder] [--configs chromium,electron,swyr] [--out file.json [--more]]
// Configurations:
//   chromium          the newest stock Chromium of the Playwright cache, headless (nothing attached while it runs)
//   chromium-same     the stock Chromium in that cache with Electron's own major version, when there is one
//   electron          plain Electron, a bare window with nothing of swyr's in it
//   swyr              the built app (out/) on a new temp profile, the page in a normal tab
//   swyr=<out/main/index.js of another build>   the same for that build (a before/after pair)
// Each may carry experiments after ":", joined by "+": swyr:drag+cosmetics leaves those parts out (speed-app.cjs),
// --switch=value adds a command line switch (electron:--js-flags=--no-maglev), bin=<path> runs another Electron binary, axtool has
// another app ask the browser for its accessibility tree while it runs, as many Mac tools do (speed-axset.swift).
// --page <folder>: a copy of the site (the release/3.1 branch of its source) served from this Mac, for an unsteady network.
// No window is ever shown. Not part of npm test: it takes minutes and its scores move with the load of the Mac.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { ensureBuilt, repo, sleep, tempProfile } from '../lib.mjs'
import { guardArgs, testElectron } from '../../tests/harness.mjs'
import { watchdog } from '../watchdog.mjs'

const arg = (name, d) => {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 ? process.argv[i + 1] : d
}
const rounds = Number(arg('rounds', 3))
const iterations = Number(arg('iterations', 10))
const suites = arg('suites', '')
const configs = arg('configs', 'chromium,electron,swyr').split(',')
let page = arg('page', 'https://browserbench.org/Speedometer3.1/')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }
if (page === 'dom' || path.isAbsolute(page)) {
  // from a local server: the finder's own page (speed-page.html), or a folder with a copy of the benchmark's site
  const root = page === 'dom' ? null : fs.realpathSync(page)
  const server = http.createServer((q, res) => {
    let file = path.join(repo, 'qa/find/speed-page.html')
    try {
      if (root) file = path.join(root, path.normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/\/$/, '/index.html'))
    } catch {
      // an address that is no address, or a malformed % escape
      return res.writeHead(400).end()
    }
    fs.readFile(file, (err, body) => {
      if (err) return res.writeHead(404).end()
      res.writeHead(200, { 'content-type': `${TYPES[path.extname(file)] ?? 'application/octet-stream'}; charset=utf-8` }).end(body)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  page = `http://127.0.0.1:${server.address().port}/`
}
const url = `${page}?startAutomatically=true&iterationCount=${iterations}${suites ? `&suites=${suites.replaceAll(';', ',')}` : ''}`
/** the helper, built by this run in its own new folder: one left in a shared place could be anybody's */
let axBuilt = ''
function axHelper() {
  if (axBuilt) return axBuilt
  const bin = path.join(tempProfile('speed-axset'), 'speed-axset')
  execFileSync('swiftc', ['-O', '-o', bin, path.join(repo, 'qa/find/speed-axset.swift')])
  return (axBuilt = bin)
}
/** "axtool" in a configuration: another app asks the browser for its accessibility tree ("axtool=<attribute>" which way) */
async function askForTree(child, opts) {
  const opt = opts.find((o) => /^axtool(=|$)/.test(o))
  if (!opt) return
  const bin = axHelper()
  await sleep(2000)
  const ask = () => execFileSync(bin, [String(child.pid), opt.split('=')[1] ?? 'AXManualAccessibility'], { encoding: 'utf8' }).trim()
  let code = ask()
  // -25204: the app was too busy to answer
  for (let i = 0; i < 20 && code === '-25204' && child.exitCode === null; i++) {
    await sleep(500)
    code = ask()
  }
  if (code === '-25211') throw new Error('this terminal may not use accessibility (System Settings, Privacy & Security, Accessibility)')
  // 0: asked; -25205: the app has no such attribute. After anything else nobody asked, and the score would be mislabelled
  if (code !== '0' && code !== '-25205') throw new Error(`the accessibility tree could not be asked for: result ${code}`)
  console.log(`  (accessibility asked for: result ${code})`)
}
const RUN_LIMIT_MS = 90_000 + iterations * 45_000

/** reads the finished result from the page's own benchmark object; null while it runs */
const READ = `(() => {
  const c = globalThis.benchmarkClient
  if (!c || !c._hasResults) return null
  const m = c.metrics
  const tests = {}
  for (const x of Object.values(m)) if (!x.parent && x.children.length) tests[x.name] = x.mean
  return { score: m.Score ? m.Score.mean : NaN, values: m.Score ? m.Score.values : [], shown: document.getElementById('result-number').textContent + ' ' + document.getElementById('confidence-number').textContent, tests, ua: navigator.userAgent, size: innerWidth + 'x' + innerHeight + '@' + devicePixelRatio, visibility: document.visibilityState }
})()`

/** the stock headless builds, newest first; the full app beside each says its version (it would show a Dock icon) */
function chromiums() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.HOME ?? '', 'Library/Caches/ms-playwright')
  const one = (dir, test) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(test).map((x) => path.join(dir, x))[0] : undefined)
  return fs
    .readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .map((d) => {
      const full = one(one(path.join(cache, d), (x) => x.startsWith('chrome-')) ?? '', (x) => x.endsWith('.app'))
      const shell = one(path.join(cache, d.replace('chromium-', 'chromium_headless_shell-')), (x) => x.startsWith('chrome-headless-shell-'))
      if (!full || !shell) return null
      const plist = fs.readFileSync(path.join(full, 'Contents/Info.plist'), 'utf8')
      return { version: /CFBundleShortVersionString<\/key>\s*<string>([^<]+)/.exec(plist)?.[1] ?? '0', bin: path.join(shell, 'chrome-headless-shell') }
    })
    .filter(Boolean)
    .sort((a, b) => Number(b.version.split('.')[0]) - Number(a.version.split('.')[0]))
}
const electronMajor = () => {
  const f = path.join(repo, 'node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework')
  return /Chrome\/(\d+)\.\d+\.\d+\.\d+/.exec(fs.readFileSync(f).toString('latin1'))?.[1]
}

/** stop our own child by PID when it outlives its limit */
function run(bin, args, env) {
  // Electron answers an app or main script that is not there with an error box on screen, so this is asked every time
  for (const file of [bin, ...args.filter((a) => path.isAbsolute(a))]) if (!fs.existsSync(file)) throw new Error(`no such file, nothing started: ${file}`)
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const add = (d) => (out += d)
  child.stdout.on('data', add)
  child.stderr.on('data', add)
  const done = new Promise((resolve) => {
    const timer = setTimeout(() => process.kill(child.pid, 'SIGKILL'), RUN_LIMIT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(out)
    })
  })
  return { child, done }
}

async function runChromium(bin, extra) {
  const profile = tempProfile('speed-chromium')
  const args = ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--use-mock-keychain', '--mute-audio', '--window-size=1280,900', '--force-device-scale-factor=2', ...extra, url]
  const { child, done } = run(bin, args, process.env)
  const portFile = path.join(profile, 'DevToolsActivePort')
  const t0 = Date.now()
  try {
    while (Date.now() - t0 < RUN_LIMIT_MS) {
      await sleep(4000)
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('chromium exited early')
      if (!fs.existsSync(portFile)) continue
      const port = fs.readFileSync(portFile, 'utf8').split('\n')[0]
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()).catch(() => [])
      const target = list.find((x) => x.type === 'page' && x.url.startsWith(page))
      // the page's address says when it is done (#summary), so nothing attaches to it while it measures
      if (!target || !/#(summary|details)$/.test(target.url)) continue
      const ws = new WebSocket(target.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)))
      const value = await new Promise((resolve) => {
        ws.onmessage = (m) => resolve(JSON.parse(m.data).result?.result?.value)
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: READ, returnByValue: true } }))
      })
      ws.close()
      if (value) return value
    }
    throw new Error('no score in time')
  } finally {
    if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGTERM')
    await done
  }
}

/**
 * the content blocker's downloaded lists, as every launch after the first finds them on disk: fetched once per run of
 * this finder by a hidden run of the app, then put in each new profile (a first launch has only the small bundled
 * list until the download ends, which is not what a person measures)
 */
let lists = ''
async function fullLists() {
  if (lists) return lists
  const profile = tempProfile('speed-lists')
  const env = { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: profile }
  const { child, done } = run(testElectron(), [...guardArgs, path.join(repo, 'out/main/index.js')], env)
  const file = path.join(profile, 'adblock', 'engine-ads-tracking.bin')
  for (let i = 0; i < 60 && !fs.existsSync(file); i++) await sleep(1000)
  if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGTERM')
  await done
  if (!fs.existsSync(file)) throw new Error('the blocker lists could not be fetched')
  return (lists = file)
}

async function runElectron(kind, main, opts) {
  const switches = opts.filter((o) => o.startsWith('--'))
  const off = opts.filter((o) => !/^(--|bin=)/.test(o))
  // another copy of the same Electron (one signed as a release is, say)
  const bin = opts.find((o) => o.startsWith('bin='))?.slice(4) ?? testElectron()
  const profile = tempProfile('speed-' + kind)
  const hook = path.join(repo, 'qa/find/speed-app.cjs')
  const env = { ...process.env, SPEED_URL: url, SPEED_READ: READ, SPEED_OFF: off.join('+'), SPEED_SWITCHES: switches.join(' ') }
  let args
  if (kind === 'electron') {
    // SWYR_USER_DATA: for the guard, which gives plain Electron a downloads folder in this profile too
    Object.assign(env, { SPEED_PLAIN: '1', SPEED_USER_DATA: profile, SWYR_USER_DATA: profile })
    args = [...guardArgs, hook, '--use-mock-keychain']
  } else {
    Object.assign(env, { SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: profile, SWYR_TEST_VISIBLE_PAGES: '1' })
    fs.mkdirSync(path.join(profile, 'adblock'), { recursive: true })
    fs.copyFileSync(await fullLists(), path.join(profile, 'adblock', 'engine-ads-tracking.bin'))
    args = [...guardArgs, '-r', hook, main, url]
  }
  const { child, done } = run(bin, args, env)
  try {
    await askForTree(child, off)
  } catch (err) {
    // a run that was never asked would be scored under the wrong name
    if (child.exitCode === null && child.signalCode === null) process.kill(child.pid, 'SIGKILL')
    await done
    throw err
  }
  const out = await done
  const line = /^SPEED (\{.*\})$/m.exec(out)
  if (!line) throw new Error(`no score from ${kind}: ${out.slice(-1500)}`)
  return JSON.parse(line[1])
}

async function runConfig(config) {
  const [name, ...rest] = config.split(':')
  const opts = rest.join(':').split('+').filter(Boolean)
  if (name === 'chromium' || name === 'chromium-same') {
    const all = chromiums()
    const found = name === 'chromium' ? all[0] : all.find((c) => c.version.startsWith(electronMajor() + '.'))
    if (!found) throw new Error(`no ${name} in the Playwright cache`)
    return runChromium(found.bin, opts)
  }
  if (name === 'electron') return runElectron('electron', '', opts)
  const main = name.startsWith('swyr=') ? path.resolve(name.slice(5)) : path.join(repo, 'out/main/index.js')
  return runElectron('swyr', main, opts)
}

// Electron answers an app or binary path that is not there with an error box on screen, so every path is checked first
for (const c of configs) {
  const [name, ...rest] = c.split(':')
  const known = /^(chromium|chromium-same|electron|swyr)$/.test(name) || (name.startsWith('swyr=') && /\/out\/main\/index\.js$/.test(name) && fs.existsSync(name.slice(5)))
  const bin = rest.join(':').split('+').find((o) => o.startsWith('bin='))?.slice(4)
  if (known && (!bin || fs.existsSync(bin))) continue
  console.error(`speed: no such configuration or file: ${c}`)
  process.exit(2)
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const sd = (a) => (a.length < 2 ? 0 : Math.sqrt(a.reduce((s, x) => s + (x - mean(a)) ** 2, 0) / (a.length - 1)))

watchdog('speed', Math.ceil((rounds * configs.length * RUN_LIMIT_MS) / 60000) + 2)
if (configs.some((c) => /^swyr(:|$)/.test(c))) ensureBuilt()
const results = Object.fromEntries(configs.map((c) => [c, []]))
// --more: this run's rounds are added to the ones already in --out (long comparisons made in parts)
if (process.argv.includes('--more') && fs.existsSync(arg('out', ''))) Object.assign(results, JSON.parse(fs.readFileSync(arg('out'), 'utf8')).results)
for (let r = 0; r < rounds; r++) {
  for (const c of configs) {
    try {
      const v = await runConfig(c)
      results[c].push(v)
      console.log(`round ${r + 1} ${c.padEnd(28)} ${v.score.toFixed(2)}  (page shows ${v.shown.trim()}; ${v.size} ${v.visibility})`)
    } catch (e) {
      console.log(`round ${r + 1} ${c}: ${e.message}`)
      results[c].push(null)
    }
    if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify({ url, results }, null, 1) + '\n')
  }
}
// each configuration against the first, round by round: the Mac's load moves both scores of a round together
const base = results[configs[0]]
console.log(`\n${'configuration'.padEnd(34)} runs  mean    sd     min     max    vs ${configs[0]} (mean of per-round ratios, sd)`)
for (const c of configs) {
  const s = results[c].filter(Boolean).map((v) => v.score)
  if (!s.length) continue
  const q = results[c].map((v, i) => (v && base[i] ? v.score / base[i].score : NaN)).filter(Number.isFinite)
  console.log(`${c.padEnd(34)} ${String(s.length).padEnd(5)} ${mean(s).toFixed(2).padEnd(7)} ${sd(s).toFixed(2).padEnd(6)} ${Math.min(...s).toFixed(2).padEnd(7)} ${Math.max(...s).toFixed(2).padEnd(6)} ${((mean(q) - 1) * 100).toFixed(1)}% (${(sd(q) * 100).toFixed(1)})`)
}
process.exit(0)
