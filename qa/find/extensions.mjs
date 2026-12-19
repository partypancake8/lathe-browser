// Extension compatibility finder: installs store extensions one at a time into throwaway swyr profiles (hidden test
// mode) and reports what breaks. It finds problems; it fixes nothing.
//
//   node qa/find/extensions.mjs --list <file> [--only <id>] [--limit N] [--out <dir>] [--jobs 1|2]
//
// The list file has one extension per line, "<32-letter id><TAB><category>", with # comment lines. For each one, in a
// fresh profile: the store package is downloaded (cached) and unpacked and loaded the way the store library installs
// it; its service worker or background page must start and stay alive for 20 s; the standard extension APIs its code
// references are checked against what exists in its own contexts (and in a stock Chromium, when Playwright has one);
// its action popup, options page and side panel are opened hidden; two local fixture pages (a sign-in form and an
// article) show whether its content scripts run and whether a content blocker stops known ad requests; its keyboard
// commands are compared with what swyr registered; then it is turned off and removed. Signed out throughout: nothing
// is typed into any page, and pages it opens by itself are only recorded and closed.
//
// Output in --out: extensions.tsv (one row per distinct fault: id, severity, surface, summary, evidence) and
// extensions/ (one JSON per extension, one per finding, and summary.json).
import fs from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ensureBuilt, launch, sleep } from '../lib.mjs'
import {
  AD_URLS, ARTICLE_PAGE, Cdp, DESKTOP_NAMESPACES, LOGIN_PAGE, NESTED, SURFACE_JS, cdpEval, chromiumReference, fetchCrx, gatesFor, localized,
  presenceJs, scanRefs, unpackCrx
} from './extensions-lib.mjs'

// ----- options

const argv = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt
}
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
if (!opt('list', '')) {
  console.error('usage: node qa/find/extensions.mjs --list <file> [--only <id>] [--limit N] [--out <dir>] [--work <dir>] [--cache <dir>] [--jobs 1|2]')
  process.exit(2)
}
const LIST = path.resolve(opt('list', ''))
const OUT = path.resolve(opt('out', path.join(repo, 'qa/out/find')))
const ONLY = opt('only', '')
const LIMIT = Number(opt('limit', '0')) || 0
const JOBS = Math.min(2, Math.max(1, Number(opt('jobs', '2')) || 2))
const WORK = path.resolve(opt('work', path.join(repo, 'qa/out/find/extensions-work')))
const CACHE = path.resolve(opt('cache', path.join(repo, 'qa/out/find/extensions-cache')))
const EVIDENCE = path.join(OUT, 'extensions')
const ALIVE_MS = 20000
/** --no-hold: workers are not held at start for the error collector (to tell its effect apart) */
const NO_HOLD = argv.includes('--no-hold')

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

function readList(file) {
  const out = []
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [id, category = 'uncategorised'] = line.split('\t').map((s) => s.trim())
    if (!/^[a-p]{32}$/.test(id)) {
      log('skipping a malformed list line:', line.slice(0, 60))
      continue
    }
    if (!out.some((e) => e.id === id)) out.push({ id, category })
  }
  return out
}

// ----- the local fixture server

const fixtures = http.createServer((req, res) => {
  const p = (req.url ?? '/').split('?')[0]
  const page = p === '/login' ? LOGIN_PAGE : p === '/article' ? ARTICLE_PAGE : p === '/signed-in' ? '<!doctype html><title>done</title>' : p === '/blank' ? '<!doctype html><title>blank</title>' : null
  res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
  res.end(page ?? 'not found')
})
await new Promise((r) => fixtures.listen(0, '127.0.0.1', r))
const FIX = `http://127.0.0.1:${fixtures.address().port}`

// ----- the main-process probe: console messages, crashes, loads and created contents, from launch on

async function installProbe(t) {
  await t.app.evaluate(({ app, webContents }) => {
    const p = (globalThis.__extFinder = { console: [], gone: [], loads: [], created: [], childGone: [] })
    const levels = ['verbose', 'info', 'warning', 'error']
    const watch = (wc) => {
      const url = () => (wc.isDestroyed() ? '' : wc.getURL())
      p.created.push({ id: wc.id, type: wc.getType(), at: Date.now(), url: url() })
      wc.on('console-message', (ev, lvl, msg, line, src) => {
        const level = ev?.level ?? (typeof lvl === 'number' ? levels[lvl] : 'info')
        if (level !== 'error' && level !== 'warning') return
        if (p.console.length > 4000) return
        p.console.push({ wc: wc.id, url: url(), level, message: String(ev?.message ?? msg).slice(0, 600), source: String(ev?.sourceId ?? src ?? ''), line: ev?.lineNumber ?? line })
      })
      wc.on('render-process-gone', (_e, d) => p.gone.push({ wc: wc.id, url: url(), reason: d.reason, exitCode: d.exitCode, at: Date.now() }))
      wc.on('did-fail-load', (_e, code, desc, u, isMain) => isMain && p.loads.push({ wc: wc.id, url: u, ok: false, code, desc, at: Date.now() }))
      wc.on('did-finish-load', () => p.loads.push({ wc: wc.id, url: url(), ok: true, at: Date.now() }))
    }
    for (const wc of webContents.getAllWebContents()) watch(wc)
    app.on('web-contents-created', (_e, wc) => watch(wc))
    app.on('child-process-gone', (_e, d) => p.childGone.push({ type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name ?? '', at: Date.now() }))
  })
}
const probe = (t) => t.app.evaluate(() => JSON.parse(JSON.stringify(globalThis.__extFinder ?? {})))

// ----- one extension

/**
 * The standard extension API an error is about, for "X is not a function", "Cannot read properties of undefined
 * (reading 'Y')" and "chrome.Z is undefined": from the message itself, else from the extension's own code at the
 * place the error points to (a pristine copy of its files in src.dir). Null when the error is not about one.
 */
function apiInMessage(msg, src) {
  const s = String(msg)
  const notFn = /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*) is not a function/.exec(s)
  const undef = /((?:chrome|browser)(?:\??\.[A-Za-z_$][\w$]*)+) is (?:undefined|not defined)/.exec(s)
  const reading = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '([^']+)'\)/.exec(s)
  const kind = notFn ? 'not a function' : undef ? 'undefined' : reading ? `reading '${reading[1]}'` : null
  if (!kind) return null
  const chain = (notFn ?? undef)?.[1]
  const named = chain ? tidyApi(chain) : null
  if (named) return { kind, api: named }
  const at = src ? apiAtSource(s, src) : null
  return at ? { kind, api: at } : null
}
/** ns.member from a dotted chain that goes through a standard namespace (chrome.tabs.discard, e.sidePanel.open) */
function tidyApi(chain) {
  const parts = chain.replace(/\?\./g, '.').split('.')
  // the namespace must follow chrome, browser or a minified alias of one (one or two letters)
  const i = parts.findIndex((p, k) => k > 0 && DESKTOP_NAMESPACES.has(p) && /^(chrome|browser|[a-zA-Z_$][\w$]?)$/.test(parts[k - 1]))
  if (i < 0 || i === parts.length - 1) return null
  const take = NESTED.has(parts[i]) ? 3 : 2
  return parts.slice(i, i + take).join('.')
}
/** the chrome.<ns>.<member> written at the code location the error's stack points to, if any */
function apiAtSource(msg, src) {
  const m = new RegExp(`chrome-extension://${src.id}/([^\\s:)]+):(\\d+):(\\d+)`).exec(msg)
  if (!m) return null
  try {
    const file = path.join(src.dir, decodeURIComponent(m[1]))
    if (!file.startsWith(src.dir + path.sep)) return null
    const line = fs.readFileSync(file, 'latin1').split('\n')[Number(m[2]) - 1] ?? ''
    const col = Number(m[3]) - 1
    const from = Math.max(0, col - 160)
    const win = line.slice(from, col + 40)
    let best = null
    for (const x of win.matchAll(/\b(?:chrome|browser)\s*\??\.\s*([A-Za-z]\w*)(?:\s*\??\.\s*([A-Za-z_$][\w$]*))?/g)) {
      if (from + x.index > col + 2) break
      if (DESKTOP_NAMESPACES.has(x[1])) best = x[2] ? `${x[1]}.${x[2]}` : x[1]
    }
    return best
  } catch {
    return null
  }
}

async function runOne(entry, ctx) {
  const { id, category } = entry
  const rec = {
    id,
    category,
    prefix: id.slice(0, 8),
    stage: 'fetch',
    startedAt: new Date().toISOString(),
    fetch: {},
    install: {},
    start: {},
    api: {},
    ui: {},
    content: {},
    commands: {},
    onboarding: {},
    teardown: {},
    crashes: [],
    harness: []
  }
  const ud = path.join(WORK, 'profiles', `${id.slice(0, 8)}-${Date.now()}`)
  const scratch = path.join(WORK, 'scratch')
  // ----- fetch (cached)
  const got = await fetchCrx(id, CACHE, ctx.chromeVersion)
  rec.fetch = got
  if (got.error) {
    rec.fetch.ok = false
    return rec
  }
  rec.fetch.ok = true
  // ----- a fresh profile from the template, with the package unpacked where the store library puts it
  fs.mkdirSync(path.dirname(ud), { recursive: true })
  execFileSync('cp', ['-c', '-R', ctx.template, ud])
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.unlinkSync(path.join(ud, f))
    } catch {
      /* not there */
    }
  }
  const extRoot = path.join(ud, 'extensions', ctx.profileId)
  const unpacked = unpackCrx(got.file, extRoot, id, scratch)
  if (unpacked.error) {
    rec.stage = 'install'
    rec.install = { ok: false, error: unpacked.error }
    return rec
  }
  const manifest = unpacked.manifest
  const extDir = unpacked.dir
  rec.manifest = {
    name: localized(extDir, manifest, manifest.name),
    version: manifest.version,
    manifestVersion: manifest.manifest_version,
    permissions: manifest.permissions ?? [],
    optionalPermissions: manifest.optional_permissions ?? [],
    hostPermissions: manifest.host_permissions ?? [],
    background: manifest.background ?? null,
    action: Boolean(manifest.action ?? manifest.browser_action),
    popup: (manifest.action ?? manifest.browser_action)?.default_popup ?? null,
    options: manifest.options_ui?.page ?? manifest.options_page ?? null,
    sidePanel: manifest.side_panel?.default_path ?? null,
    contentScripts: (manifest.content_scripts ?? []).map((c) => ({ matches: c.matches ?? [], js: (c.js ?? []).length, css: (c.css ?? []).length, world: c.world ?? 'ISOLATED', allFrames: !!c.all_frames })),
    commands: manifest.commands ?? {},
    keys: Object.keys(manifest)
  }
  // a pristine copy of its files (removal deletes the installed ones): the static scan and error locations use it
  const srcDir = path.join(scratch, 'src', `${id}-${manifest.version}`)
  if (!fs.existsSync(path.join(srcDir, 'manifest.json'))) {
    fs.mkdirSync(path.dirname(srcDir), { recursive: true })
    execFileSync('cp', ['-c', '-R', extDir, srcDir])
  }
  rec.srcDir = srcDir
  const scan = scanRefs(srcDir)
  rec.api.static = { files: scan.files, bytes: scan.bytes, refs: Object.keys(scan.refs).length }

  // ----- launch
  rec.stage = 'install'
  const stderr = []
  let t
  let cdp
  try {
    t = await launch({ userData: ud })
  } catch (err) {
    rec.install = { ok: false, error: 'swyr did not launch: ' + err.message }
    rec.harness.push('launch failed')
    return rec
  }
  const proc = t.app.process()
  rec.pid = proc.pid
  const onErr = (d) => {
    for (const line of String(d).split('\n')) if (line.trim()) stderr.push({ at: Date.now(), line: line.slice(0, 500) })
    // the newest lines matter most (what a crash leaves behind): the oldest go first
    if (stderr.length > 6000) stderr.splice(0, 2000)
  }
  proc.stderr?.on('data', onErr)
  proc.stdout?.on('data', onErr)
  let exitInfo = null
  proc.on('exit', (code, signal) => (exitInfo = { code, signal, at: Date.now() }))
  const workers = new Map() // sessionId -> { targetId, url, events: [] }
  const targets = new Map() // targetId -> info
  const workerLog = []
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'first window', 45000)
    await installProbe(t)
    const s0 = await t.state()
    const profile = s0.profiles.find((p) => p.id === ctx.profileId) ?? s0.profiles.find((p) => !p.incognito)
    const partition = profile.partition || `persist:profile-${profile.id}`
    if (profile.id !== ctx.profileId) rec.harness.push(`profile id changed: ${profile.id}`)
    // swyr's own ad blocker off, so a content blocker's work is its own
    await t.dispatch('adblock.toggle', { enabled: false }).catch((e) => rec.harness.push('adblock off failed: ' + e.message))

    // ----- devtools: every service worker of the extension is held at start until its errors are being collected
    let port = ''
    for (let i = 0; i < 100 && !port; i++) {
      try {
        port = fs.readFileSync(path.join(ud, 'DevToolsActivePort'), 'utf8')
      } catch {
        await sleep(100)
      }
    }
    const [portNo, wsPath] = port.trim().split('\n')
    cdp = await Cdp.connect(`ws://127.0.0.1:${portNo}${wsPath}`)
    const extOrigin = `chrome-extension://${id}/`
    cdp.on((method, p, sessionId) => {
      if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') targets.set(p.targetInfo.targetId, { ...p.targetInfo, seen: Date.now() })
      else if (method === 'Target.targetDestroyed') {
        const x = targets.get(p.targetId)
        if (x) x.destroyedAt = Date.now()
      } else if (method === 'Target.attachedToTarget') {
        const info = p.targetInfo
        const mine = String(info.url).startsWith(extOrigin)
        if (mine && info.type === 'service_worker') {
          workers.set(p.sessionId, { targetId: info.targetId, url: info.url, type: info.type, attachedAt: Date.now() })
          workerLog.push({ at: Date.now(), event: 'worker attached', url: info.url, type: info.type })
          void (async () => {
            await cdp.send('Runtime.enable', {}, p.sessionId).catch(() => undefined)
            await cdp.send('Log.enable', {}, p.sessionId).catch(() => undefined)
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId).catch(() => undefined)
          })()
        } else if (p.waitingForDebugger) {
          // another worker held by the auto-attach: let it go on, untouched
          void cdp.send('Runtime.runIfWaitingForDebugger', {}, p.sessionId).catch(() => undefined)
          void cdp.send('Target.detachFromTarget', { sessionId: p.sessionId }).catch(() => undefined)
        }
      } else if (method === 'Target.detachedFromTarget') {
        const w = workers.get(p.sessionId)
        if (w) {
          w.detachedAt = Date.now()
          workerLog.push({ at: Date.now(), event: 'worker detached', url: w.url })
        }
      } else if (sessionId && workers.has(sessionId)) {
        const w = workers.get(sessionId)
        if (method === 'Runtime.exceptionThrown') {
          const d = p.exceptionDetails ?? {}
          workerLog.push({ at: Date.now(), event: 'exception', from: w.url, text: d.text, message: (d.exception?.description ?? d.text ?? '').slice(0, 800), url: d.url ?? '', line: d.lineNumber })
        } else if (method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning' || p.type === 'assert')) {
          const text = (p.args ?? []).map((a) => a.value ?? a.description ?? a.unserializableValue ?? '').join(' ').slice(0, 800)
          workerLog.push({ at: Date.now(), event: 'console-' + p.type, from: w.url, message: text })
        } else if (method === 'Log.entryAdded' && (p.entry?.level === 'error' || p.entry?.level === 'warning')) {
          workerLog.push({ at: Date.now(), event: 'log-' + p.entry.level, from: w.url, message: String(p.entry.text).slice(0, 800), source: p.entry.source, url: p.entry.url ?? '' })
        }
      }
    })
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: !NO_HOLD, flatten: true, filter: [{ type: 'service_worker', exclude: false }, { exclude: true }] })

    // the tabs there before the install, and the ones this run opens itself
    const itemsBefore = new Set(((await t.state()).items ?? []).map((it) => it.id))
    const ownItems = new Set()
    // ----- install: loaded as the store library loads a downloaded package (then its worker started)
    const loadT0 = Date.now()
    const loaded = await t.app.evaluate(
      async ({ session }, [part, dir]) => {
        const ses = session.fromPartition(part)
        try {
          const ext = await ses.extensions.loadExtension(dir)
          return { ok: true, id: ext.id, version: ext.version, name: ext.name, manifestVersion: ext.manifest.manifest_version }
        } catch (e) {
          return { ok: false, error: String(e.message) }
        }
      },
      [partition, extDir]
    )
    rec.install = { ...loaded, ms: Date.now() - loadT0 }
    await sleep(1500)
    const s1 = await t.state()
    const listed = s1.extensions?.find((e) => e.id === id)
    rec.install.listed = listed ? { enabled: listed.enabled, source: listed.source, hasAction: listed.hasAction, hasOptions: !!listed.hasOptions } : null
    // what Electron and Chromium logged while loading it (permissions, manifest keys, policies, bindings)
    rec.install.warnings = [
      ...new Set(
        stderr
          .filter((l) => l.at >= loadT0 - 200 && l.at <= loadT0 + 5000)
          .map((l) => l.line.replace(/^\[[^\]]*\]\s*/, '').replace(/^Message:\s*/, '').trim())
          .filter((l) => l && !/^(Extension Error:|\(node:\d+\) ExtensionLoadWarning|DevTools listening|Context:|Stack Trace:|Warnings loading)/.test(l))
          .filter((l) => /manifest|permission|unrecognized|unknown|not supported|unsupported|Content-Security-Policy|Failed to create API/i.test(l))
      )
    ]
    if (!loaded.ok) return rec
    rec.stage = 'start'

    // ----- start: the worker (or background page) starts and stays alive
    const bgKind = manifest.background?.service_worker ? 'worker' : manifest.background?.page || manifest.background?.scripts ? 'page' : 'none'
    rec.start.kind = bgKind
    const running = () =>
      t.app.evaluate(
        ({ session, webContents }, [part, ext]) => {
          const ses = session.fromPartition(part)
          const sw = Object.entries(ses.serviceWorkers.getAllRunning())
            .filter(([, w]) => String(w.scope).startsWith(`chrome-extension://${ext}`))
            .map(([versionId, w]) => ({ ...w, versionId }))
          const bg = webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getType() === 'backgroundPage' && w.getURL().startsWith(`chrome-extension://${ext}/`))
          return { workers: sw.length, pages: bg.length, renderers: sw.map((w) => w.renderProcessId), versions: sw.map((w) => w.versionId) }
        },
        [partition, id]
      )
    const samples = []
    const t0 = Date.now()
    let up = null
    let asked = false
    while (Date.now() - t0 < 12000) {
      const r = await running()
      if (r.workers || r.pages) {
        up = Date.now() - t0
        break
      }
      // a worker that did not start by itself is started the way swyr starts store workers at launch
      if (!asked && bgKind === 'worker' && Date.now() - t0 > 3000) {
        asked = true
        rec.start.askedToStart = await t.app
          .evaluate(({ session }, [part, ext]) => session.fromPartition(part).serviceWorkers.startWorkerForScope(`chrome-extension://${ext}`).then(() => 'started', (e) => 'start failed: ' + e.message), [partition, id])
          .catch((e) => 'start failed: ' + e.message)
      }
      await sleep(250)
    }
    rec.start.startedMs = up
    if (bgKind !== 'none' && up !== null) {
      const tw = Date.now()
      while (Date.now() - tw < ALIVE_MS) {
        const r = await running()
        samples.push({ at: Date.now() - tw, ...r })
        await sleep(2000)
      }
      const last = await running()
      rec.start.alive = !!(last.workers || last.pages)
      rec.start.stoppedAt = samples.find((x) => !x.workers && !x.pages)?.at ?? null
    }
    rec.start.samples = samples
    if (bgKind === 'none' || up !== null) rec.stage = 'api'

    // the worker session for evaluations (the newest one attached and not detached)
    const workerSession = async () => {
      for (let i = 0; i < 2; i++) {
        const live = [...workers].filter(([, w]) => w.type === 'service_worker' && !w.detachedAt).pop()
        if (live) return live[0]
        await t.app.evaluate(({ session }, [part, ext]) => session.fromPartition(part).serviceWorkers.startWorkerForScope(`chrome-extension://${ext}`).catch(() => undefined), [partition, id]).catch(() => undefined)
        await sleep(1500)
      }
      return null
    }
    const inBackground = async (js) => {
      if (bgKind === 'worker') {
        const sid = await workerSession()
        return sid ? cdpEval(cdp, sid, js) : { error: 'no worker' }
      }
      return t.app
        .evaluate(
          async ({ webContents }, [ext, code]) => {
            const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getType() === 'backgroundPage' && w.getURL().startsWith(`chrome-extension://${ext}/`))
            if (!wc) return { error: 'no background page' }
            try {
              return { value: await wc.executeJavaScript(code, true) }
            } catch (e) {
              return { error: String(e.message) }
            }
          },
          [id, js]
        )
        .catch((e) => ({ error: e.message }))
    }

    // ----- API surface: names the code references, checked in its own contexts
    const names = Object.keys(scan.refs)
    // the namespaces its code uses and the ones its permissions name (system.cpu stays dotted)
    const nsNames = [...new Set([...names.map((n) => n.split('.')[0]), ...(manifest.permissions ?? []).filter((p) => typeof p === 'string' && /^[a-zA-Z.]+$/.test(p))])]
    const bgSurface = bgKind === 'none' ? null : await inBackground(presenceJs([...nsNames, ...names]))
    const bgFull = bgKind === 'none' ? null : await inBackground(SURFACE_JS)
    rec.api.background = { checked: !!bgSurface?.value, error: bgSurface?.error ?? null, namespaces: bgFull?.value ? Object.keys(bgFull.value).filter((k) => !k.includes('.')).sort() : [] }
    rec.api._bgPresence = bgSurface?.value ?? {}
    // a first answer from the background alone (kept if a later stage stops the run); extension pages add to it
    rec.api.presence = bgSurface?.value ? Object.fromEntries([...nsNames, ...names].map((n) => [n, !!rec.api._bgPresence[n]])) : {}
    rec.api.checkedIn = bgSurface?.value ? ['background'] : []
    rec.api.refs = scan.refs

    // request rules an extension that filters requests has in force (evidence for the content blocker check)
    if ((manifest.permissions ?? []).some((x) => String(x).startsWith('declarativeNetRequest')) && bgKind !== 'none') {
      const dnr = await inBackground(
          'Promise.all([chrome.declarativeNetRequest.getEnabledRulesets(), chrome.declarativeNetRequest.getDynamicRules(), chrome.declarativeNetRequest.getSessionRules()]).then(([a, b, c]) => ({ enabledRulesets: a, dynamicRules: b.length, sessionRules: c.length }))'
      )
      rec.api.requestRules = dnr.value ?? { error: dnr.error }
    }

    // ----- commands (from the extension's own chrome.commands.getAll)
    const declared = Object.entries(manifest.commands ?? {}).map(([name, d]) => ({ name, key: typeof d?.suggested_key === 'string' ? d.suggested_key : (d?.suggested_key?.mac ?? d?.suggested_key?.default ?? '') }))
    rec.commands.declared = declared
    if (declared.length && bgKind !== 'none') {
      const got = await inBackground('new Promise((r) => chrome.commands.getAll((c) => r(c)))')
      rec.commands.registered = got.value ?? null
      rec.commands.error = got.error ?? null
    }

    // ----- content scripts: the article and the sign-in page
    rec.stage = 'content'
    const inspectPage = async (urlPrefix, extra = '') => {
      const tg = (await cdp.send('Target.getTargets')).targetInfos.find((x) => x.url.startsWith(urlPrefix))
      if (!tg) return { error: 'no target for ' + urlPrefix }
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: tg.targetId, flatten: true })
      const contexts = []
      const errors = []
      const off = cdp.on((method, p, sid) => {
        if (sid !== sessionId) return
        if (method === 'Runtime.executionContextCreated') contexts.push({ origin: p.context.origin, name: p.context.name, type: p.context.auxData?.type ?? '' })
        if (method === 'Runtime.exceptionThrown') {
          const d = p.exceptionDetails ?? {}
          errors.push({ kind: 'exception', message: (d.exception?.description ?? d.text ?? '').slice(0, 600), url: d.url ?? d.stackTrace?.callFrames?.[0]?.url ?? '', contextId: d.executionContextId })
        }
        if (method === 'Runtime.consoleAPICalled' && p.type === 'error') errors.push({ kind: 'console', message: (p.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 600), url: p.stackTrace?.callFrames?.[0]?.url ?? '' })
        if (method === 'Log.entryAdded' && p.entry?.level === 'error') errors.push({ kind: 'log', message: String(p.entry.text).slice(0, 600), url: p.entry.url ?? '', source: p.entry.source })
      })
      try {
        await cdp.send('Runtime.enable', {}, sessionId)
        await cdp.send('Log.enable', {}, sessionId).catch(() => undefined)
        await sleep(600)
        const r = await cdpEval(
          cdp,
          sessionId,
          `(async () => ({ title: document.title, text: (document.body?.innerText ?? '').trim().length, elements: document.querySelectorAll('*').length, frameText: [...document.querySelectorAll('iframe')].reduce((n, f) => { try { return n + (f.contentDocument?.body?.innerText ?? '').trim().length } catch { return n } }, 0), frames: document.querySelectorAll('iframe').length, shadowRoots: [...document.querySelectorAll('*')].filter((e) => e.shadowRoot).length, canvases: document.querySelectorAll('canvas, svg, img, video').length, mutations: window.__mutations ?? null,
            width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
            viewport: [innerWidth, innerHeight], ready: document.readyState ${extra} }))()`,
          15000
        )
        return { url: tg.url, contexts, errors, page: r.value ?? null, evalError: r.error ?? null }
      } finally {
        off()
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
      }
    }
    const openTab = async (url) => {
      const itemId = await t.dispatch('tab.new', { url })
      ownItems.add(itemId)
      const t1 = Date.now()
      while (Date.now() - t1 < 15000) {
        const ok = await t.app
          .evaluate(({ webContents }, u) => webContents.getAllWebContents().some((w) => !w.isDestroyed() && w.getURL().startsWith(u) && !w.isLoading()), url)
          .catch(() => false)
        if (ok) break
        await sleep(250)
      }
      return itemId
    }
    const expectsOn = (u) =>
      (manifest.content_scripts ?? []).some((c) =>
        (c.matches ?? []).some((m) => m === '<all_urls>' || /^(\*|http):\/\/(\*|127\.0\.0\.1)(:\*)?\/.*$/.test(m) || m === 'http://*/*' || m === '*://*/*') &&
        !(c.exclude_matches ?? []).some((m) => m === '<all_urls>' || m.includes('127.0.0.1'))
      ) && u
    // each fixture: a blank page of the fixture server first, watched from before the real page loads (network,
    // script contexts, errors), then the fixture itself
    for (const [name, p] of [['article', '/article'], ['login', '/login']]) {
      const url = FIX + p
      const blank = `${FIX}/blank?for=${name}-${Date.now()}`
      const itemId = await openTab(blank)
      const tg = (await cdp.send('Target.getTargets')).targetInfos.find((x) => x.url === blank)
      const watch = { requests: new Map(), contexts: [], errors: [] }
      let sessionId = null
      let off = () => undefined
      if (tg) {
        sessionId = (await cdp.send('Target.attachToTarget', { targetId: tg.targetId, flatten: true })).sessionId
        off = cdp.on((method, q, sid) => {
          if (sid !== sessionId) return
          if (method === 'Network.requestWillBeSent') {
            const x = watch.requests.get(q.requestId)
            // a redirect keeps the first address; one to the extension's own stub or a data: address neutralises it
            if (x && q.redirectResponse) {
              x.redirectedTo = q.request.url.slice(0, 160)
              x.result = /^(chrome-extension|data):/.test(q.request.url) ? 'neutralised' : 'redirected'
            } else watch.requests.set(q.requestId, { url: q.request.url, type: q.type ?? '', result: 'pending' })
          }
          else if (method === 'Network.responseReceived') {
            const x = watch.requests.get(q.requestId)
            if (x && x.result !== 'neutralised') x.result = `reached ${q.response.status}`
          } else if (method === 'Network.loadingFailed') {
            const x = watch.requests.get(q.requestId)
            if (x) x.result = q.blockedReason || /BLOCKED_BY_CLIENT/.test(q.errorText) ? 'blocked' : `failed ${q.errorText}`
          } else if (method === 'Runtime.executionContextCreated') watch.contexts.push({ origin: q.context.origin, name: q.context.name, type: q.context.auxData?.type ?? '' })
          else if (method === 'Runtime.exceptionThrown') {
            const d = q.exceptionDetails ?? {}
            watch.errors.push({ kind: 'exception', message: (d.exception?.description ?? d.text ?? '').slice(0, 600), url: d.url ?? d.stackTrace?.callFrames?.[0]?.url ?? '' })
          } else if (method === 'Runtime.consoleAPICalled' && q.type === 'error') watch.errors.push({ kind: 'console', message: (q.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 600), url: q.stackTrace?.callFrames?.[0]?.url ?? '' })
          else if (method === 'Log.entryAdded' && q.entry?.level === 'error') watch.errors.push({ kind: 'log', message: String(q.entry.text).slice(0, 600), url: q.entry.url ?? '', source: q.entry.source })
        })
        await cdp.send('Network.enable', {}, sessionId).catch((e) => rec.harness.push('network watch failed: ' + e.message))
        await cdp.send('Runtime.enable', {}, sessionId).catch(() => undefined)
        await cdp.send('Log.enable', {}, sessionId).catch(() => undefined)
        watch.contexts.length = 0
        await cdp.send('Page.navigate', { url }, sessionId).catch((e) => rec.harness.push('navigate failed: ' + e.message))
      } else rec.harness.push(`no target for the ${name} fixture`)
      await sleep(3500)
      let page = null
      let evalError = null
      if (sessionId) {
        const r = await cdpEval(
          cdp,
          sessionId,
          `(async () => ({ title: document.title, text: (document.body?.innerText ?? '').trim().length, elements: document.querySelectorAll('*').length, mutations: window.__mutations ?? null,
            width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
            url: location.href, ready: document.readyState${name === 'article' ? ', fetches: await window.__adProbe' : ''} }))()`,
          15000
        )
        page = r.value ?? null
        evalError = r.error ?? null
        off()
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined)
      }
      const ctxs = watch.contexts.filter((c) => !String(c.origin).startsWith(blank))
      rec.content[name] = {
        itemId,
        expected: !!expectsOn(url),
        injected: ctxs.some((c) => String(c.origin).startsWith(`chrome-extension://${id}`) || (c.type === 'isolated' && c.name === rec.manifest.name)),
        contexts: ctxs,
        requests: [...watch.requests.values()].map((x) => `${x.type} ${x.result} ${x.url.slice(0, 120)}${x.redirectedTo ? ' -> ' + x.redirectedTo : ''}`).slice(0, 40),
        pageErrors: watch.errors,
        page,
        error: evalError
      }
      if (name === 'article') {
        // each known ad address: blocked if any request to it was stopped by the client, reached if any got a response
        rec.content.ads = AD_URLS.map((u) => {
          const reqs = [...watch.requests.values()].filter((x) => x.url === u)
          const stopped = reqs.find((x) => x.result === 'blocked' || x.result === 'neutralised')
          const result = stopped ? stopped.result : reqs.some((x) => x.result.startsWith('reached')) ? 'reached' : reqs.length ? reqs[0].result : 'not requested'
          return { url: u, result, requests: reqs.map((x) => `${x.type}:${x.result}${x.redirectedTo ? ' -> ' + x.redirectedTo : ''}`) }
        })
      }
    }

    // ----- UI: the action popup, the side panel and the options page, all hidden
    rec.stage = 'ui'
    const extPage = async (prefix, ms = 12000) => {
      const t1 = Date.now()
      let last = null
      while (Date.now() - t1 < ms) {
        const f = await t.app
          .evaluate(({ webContents }, u) => {
            const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
            return wc ? { id: wc.id, url: wc.getURL(), loading: wc.isLoading(), type: wc.getType() } : null
          }, prefix)
          .catch(() => null)
        if (f && !f.loading) return f
        if (f) last = f
        await sleep(250)
      }
      return last ? { ...last, stillLoading: true } : null
    }
    // the extension's own pages hosted in windows of their own (action popups), by contents id
    const popupWindows = () =>
      t.app
        .evaluate(({ webContents, BrowserWindow }, o) =>
          webContents
            .getAllWebContents()
            .filter((w) => !w.isDestroyed() && w.getURL().startsWith(o) && BrowserWindow.fromWebContents(w))
            .map((w) => ({ id: w.id, url: w.getURL(), loading: w.isLoading(), type: w.getType() })), extOrigin)
        .catch(() => [])
    const uiMetrics = async (wcInfo) => {
      await sleep(4000)
      const r = await inspectPage(wcInfo.url).catch((e) => ({ error: e.message }))
      const size = await t.app
        .evaluate(({ webContents, BrowserWindow }, wid) => {
          const wc = webContents.fromId(wid)
          if (!wc || wc.isDestroyed()) return null
          const bw = BrowserWindow.fromWebContents(wc)
          return bw ? bw.getContentBounds() : null
        }, wcInfo.id)
        .catch(() => null)
      const surface = await t.app
        .evaluate(async ({ webContents }, [wid, js]) => {
          const wc = webContents.fromId(wid)
          return wc && !wc.isDestroyed() ? wc.executeJavaScript(js, true).catch(() => null) : null
        }, [wcInfo.id, presenceJs([...nsNames, ...names])])
        .catch(() => null)
      if (surface && typeof surface === 'object') {
        rec.api._pageChecked = true
        for (const [k, v] of Object.entries(surface)) if (v) rec.api._pagePresence[k] = true
      }
      return { url: wcInfo.url, type: wcInfo.type, stillLoading: !!wcInfo.stillLoading, page: r.page ?? null, errors: r.errors ?? [], windowSize: size, error: r.error ?? r.evalError ?? null }
    }
    rec.api._pagePresence = {}
    const article = rec.content.article?.itemId
    if (article) await t.dispatch('tab.activate', { id: article }).catch(() => undefined)
    // closes an extension page by its contents id: a popup's own window is closed; a page shown as a tab lives in
    // the main window (fromWebContents answers that window), so it is closed as a tab and the main window stays
    const closePopup = async (wid) => {
      const r = await t.app
        .evaluate(({ webContents, BrowserWindow }, w) => {
          const wc = webContents.fromId(w)
          if (!wc || wc.isDestroyed()) return null
          const bw = BrowserWindow.fromWebContents(wc)
          if (bw && !bw.isDestroyed() && bw.webContents === wc) {
            bw.close()
            return { closed: 'window' }
          }
          return { tabUrl: wc.getURL() }
        }, wid)
        .catch(() => null)
      if (!r?.tabUrl) return
      const items = ((await t.state().catch(() => null))?.items ?? []).filter((it) => it.kind === 'tab' && it.url === r.tabUrl && !itemsBefore.has(it.id))
      for (const it of items) await t.dispatch('tab.close', { id: it.id }).catch(() => undefined)
    }
    const shownPanel = async () => (await t.state()).windows[0]?.sidePanel ?? null
    if (rec.manifest.action) {
      // the popup the action has now (an extension may set it or clear it at run time)
      const ns = manifest.action ? 'action' : 'browserAction'
      const now = bgKind === 'none' ? null : await inBackground(`chrome.${ns}.getPopup({})`)
      rec.ui.popupNow = now?.value ?? null
      const popupPath = now && typeof now.value === 'string' ? now.value.replace(/^chrome-extension:\/\/[a-p]{32}\//, '') : (rec.manifest.popup ?? '')
      const before = (await shownPanel())?.extensionId ?? null
      const popupsBefore = new Set((await popupWindows()).map((w) => w.id))
      const opened = await t.dispatch('extensions.openPopup', { id }).catch((e) => ({ error: e.message }))
      rec.ui.actionClick = opened
      await sleep(800)
      const panelNow = await shownPanel()
      if (panelNow?.extensionId === id && before !== id) {
        rec.ui.actionOpens = 'side panel'
      } else if (popupPath) {
        rec.ui.actionOpens = 'popup'
        // whichever page of the extension the click opened in a window of its own (a popup set for this tab may
        // differ from the default one)
        let wcInfo = null
        const t1 = Date.now()
        while (!wcInfo && Date.now() - t1 < 12000) {
          const fresh = (await popupWindows()).filter((w) => !popupsBefore.has(w.id))
          wcInfo = fresh.find((w) => !w.loading) ?? (Date.now() - t1 > 10000 ? (fresh[0] ? { ...fresh[0], stillLoading: true } : null) : null)
          if (!wcInfo) await sleep(250)
        }
        if (wcInfo) rec.ui.popup = await uiMetrics(wcInfo)
        else {
          // a popup that loaded and closed again before it could be read, or one that never loaded at all
          const loads = ((await probe(t)).loads ?? []).filter((l) => String(l.url).startsWith(extOrigin + popupPath.replace(/^\//, '')))
          rec.ui.popup = loads.some((l) => l.ok) ? { closedItself: true, path: popupPath } : { error: 'no popup appeared', path: popupPath, loads }
        }
        if (wcInfo) await closePopup(wcInfo.id)
      } else rec.ui.actionOpens = 'the click event only (no popup set)'
    }
    // the side panel: through the action when it opens on click; else as a person would pick it, which is one
    // sidePanel.open call after a click on the extension's button (the popup closed again)
    if (rec.manifest.sidePanel || rec.ui.actionOpens === 'side panel') {
      let shown = await shownPanel()
      let how = rec.ui.actionOpens === 'side panel' ? 'action' : ''
      if (shown?.extensionId !== id && bgKind !== 'none') {
        const opts = await inBackground('chrome.sidePanel.getOptions({}).then((o) => ({ enabled: o?.enabled, path: o?.path, keys: Object.keys(o ?? {}) }))')
        rec.ui.sidePanelOptions = opts.value ?? opts.error
        if (opts.value && opts.value.enabled === false) how = 'disabled by the extension'
        else {
          await t.dispatch('extensions.openPopup', { id }).catch(() => undefined)
          await sleep(500)
          const pop = await t.app
            .evaluate(({ webContents }, o) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getType() === 'window' && w.getURL().startsWith(o)).map((w) => w.id), extOrigin)
            .catch(() => [])
          const r = await inBackground(
            'chrome.windows.getLastFocused().then((w) => chrome.sidePanel.open({ windowId: w.id })).then(() => "opened", (e) => "refused: " + e.message)'
          )
          for (const wid of pop) await closePopup(wid)
          rec.ui.sidePanelOpenCall = r.value ?? r.error
          await sleep(800)
          shown = await shownPanel()
          how = 'sidePanel.open after a click on the button'
        }
      }
      if (shown?.extensionId === id) {
        const panelUrl = await t.app.evaluate(() => globalThis.__swyr.sidePanelEval('location.href')).catch(() => null)
        const wcInfo = panelUrl ? await extPage(panelUrl) : null
        rec.ui.sidePanel = wcInfo ? { how, ...(await uiMetrics(wcInfo)) } : { how, error: 'panel shown but its page was not found' }
        await t.dispatch('sidePanel.close').catch(() => undefined)
      } else if (how !== 'disabled by the extension') rec.ui.sidePanel = { how, error: 'the side panel did not open', call: rec.ui.sidePanelOpenCall ?? null, state: shown }
      else rec.ui.sidePanelSkipped = how
    }
    if (rec.manifest.options) {
      const r = await t.dispatch('extensions.openOptions', { id }).catch((e) => ({ error: e.message }))
      if (typeof r === 'string') ownItems.add(r)
      const wcInfo = r && !r.error ? await extPage(`${extOrigin}${String(rec.manifest.options).replace(/^\//, '')}`) : null
      rec.ui.options = wcInfo ? await uiMetrics(wcInfo) : { error: r?.error ?? (r === false ? 'swyr found no options page' : 'the options page did not load') }
      if (typeof r === 'string') await t.dispatch('tab.close', { id: r }).catch(() => undefined)
    }

    // presence of each referenced name: in the background context, else in an extension page
    rec.api.checkedIn = [bgSurface?.value ? 'background' : null, rec.api._pageChecked ? 'page' : null].filter(Boolean)
    // unknown (left out) when no context of the extension could be read
    rec.api.presence = rec.api.checkedIn.length ? Object.fromEntries([...nsNames, ...names].map((n) => [n, !!(rec.api._bgPresence[n] || rec.api._pagePresence[n])])) : {}
    delete rec.api._pageChecked
    delete rec.api._bgPresence
    delete rec.api._pagePresence

    // ----- tabs the extension opened by itself (onboarding and the like): recorded, never used; they stay open
    // through teardown (removal should close an extension's own pages) and are closed after it
    const pr = await probe(t)
    const st = await t.state()
    const optionsUrl = rec.manifest.options ? `${extOrigin}${String(rec.manifest.options).replace(/^\//, '')}` : '\0'
    const extraTabs = (st.items ?? []).filter((it) => it.kind === 'tab' && !itemsBefore.has(it.id) && !ownItems.has(it.id) && !String(it.url).startsWith(optionsUrl))
    const runtimeTabs = Object.assign({}, ...(st.windows ?? []).map((w) => w.tabs ?? {}))
    rec.onboarding = {
      tabs: extraTabs.map((it) => {
        const loads = (pr.loads ?? []).filter((l) => l.url && (l.url === it.url || l.url.split('#')[0] === String(it.url).split('#')[0]))
        const failed = loads.find((l) => !l.ok)
        return { itemId: it.id, url: String(it.url).slice(0, 200), title: String(it.title ?? '').slice(0, 120), loading: !!runtimeTabs[it.id]?.loading, loaded: loads.some((l) => l.ok), failed: failed ? `${failed.code} ${failed.desc}` : null, extensionPage: String(it.url).startsWith(extOrigin) }
      })
    }

    // ----- teardown: turned off, then removed
    rec.stage = 'teardown'
    const extPages = () =>
      t.app.evaluate(({ webContents }, ext) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL().startsWith(`chrome-extension://${ext}/`)).map((w) => ({ type: w.getType(), url: w.getURL().slice(0, 160), pid: w.getOSProcessId() })), id)
    const before = { running: await running(), pages: await extPages() }
    const off = await t.dispatch('extensions.toggle', { id, enabled: false }).catch((e) => ({ error: e.message }))
    await sleep(4000)
    const afterOff = { running: await running(), pages: await extPages(), listed: (await t.state()).extensions?.find((e) => e.id === id) ?? null }
    const removed = await t.dispatch('extensions.remove', { id }).catch((e) => ({ error: e.message }))
    await sleep(2500)
    const afterRemove = { running: await running(), pages: await extPages(), listed: (await t.state()).extensions?.find((e) => e.id === id) ?? null, filesLeft: fs.existsSync(path.join(extRoot, id)) }
    rec.teardown = {
      before,
      disable: off,
      afterOff: { ...afterOff, listed: afterOff.listed ? { enabled: afterOff.listed.enabled } : null },
      remove: removed,
      afterRemove: { ...afterRemove, listed: afterRemove.listed ? { enabled: afterRemove.listed.enabled } : null }
    }
    for (const it of extraTabs) await t.dispatch('tab.close', { id: it.id }).catch(() => undefined)
    rec.stage = 'done'
  } catch (err) {
    rec.harness.push(`stopped at ${rec.stage}: ${err.message.split('\n')[0]}`)
  } finally {
    const pr = await probe(t).catch(() => null)
    if (pr) {
      rec.crashes = [...(pr.gone ?? []), ...(pr.childGone ?? []).filter((c) => c.reason !== 'clean-exit')]
      rec.console = (pr.console ?? []).filter((m) => m.url.startsWith(`chrome-extension://${id}/`) || m.source.startsWith(`chrome-extension://${id}/`) || m.url.startsWith(FIX))
    }
    delete rec.api?._bgPresence
    delete rec.api?._pagePresence
    rec.worker = workerLog
    rec.workerSessions = [...workers.values()]
    cdp?.close()
    await t.close()
    await sleep(500)
    rec.exit = exitInfo
    rec.stderrTail = stderr.slice(-80).map((l) => l.line)
    // engine assertions (NOTREACHED, CHECK) are what a crash leaves behind
    rec.fatal = stderr.filter((l) => /NOTREACHED|FATAL|Check failed|DUMP_WITHOUT_CRASHING/.test(l.line)).slice(-20).map((l) => l.line)
    let alive = false
    try {
      process.kill(rec.pid, 0)
      alive = true
    } catch {
      /* gone */
    }
    rec.processLeft = alive
    rec.finishedAt = new Date().toISOString()
  }
  return rec
}

// ----- findings

/** one finding row per distinct fault, gathered across extensions */
class Findings {
  constructor() {
    this.map = new Map()
  }
  add(id, severity, surface, what, rec, detail) {
    const f = this.map.get(id) ?? { id, severity, surface, what, exts: new Map() }
    f.severity = Math.min(f.severity, severity)
    const label = `${rec.category} ${rec.prefix}`
    const list = f.exts.get(rec.id) ?? { label, details: [] }
    if (detail !== undefined && list.details.length < 8) list.details.push(detail)
    f.exts.set(rec.id, list)
    this.map.set(id, f)
  }
}

const slug = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)

function analyse(recs, reference) {
  const F = new Findings()
  const refAll = reference ? { ...reference.full.worker, ...reference.full.page } : null
  const refBare = reference ? { ...reference.bare.worker, ...reference.bare.page } : null
  const missingTable = new Map()
  // a harness sanity check: if no extension at all let the ad requests through, the network (not the extensions)
  // decided the blocker check, and it is left out
  const adsReachable = recs.some((r) => (r.content?.ads ?? []).some((a) => a.result === 'reached'))
  for (const r of recs) {
    if (!r.fetch?.ok) continue
    const perms = new Set([...(r.manifest?.permissions ?? []), ...(r.manifest?.keys ?? []).map((k) => 'key:' + k)])
    if (r.manifest?.keys?.includes('browser_action')) perms.add('key:action')
    const optional = new Set(r.manifest?.optionalPermissions ?? [])
    // install
    if (r.install && r.install.ok === false) F.add('ext-install-load', 2, 'install', 'the package did not load', r, r.install.error)
    for (const w of r.install?.warnings ?? []) {
      let m
      if ((m = /Permission '([^']+)' is unknown/i.exec(w))) {
        // swyr's own API layer often provides what the engine calls unknown: only an unknown permission whose API is
        // also absent is a fault of its own
        const absent = (r.api?.checkedIn ?? []).length > 0 && r.api?.presence?.[m[1]] === false
        if (absent) F.add(`ext-install-permission-${slug(m[1])}`, 3, 'install', `the permission ${m[1]} is unknown to swyr's engine and its API is absent`, r, w.slice(0, 300))
        else F.add('ext-install-permission-unknown', 4, 'install', `the engine logs a provided permission as unknown at load (cosmetic)`, r, m[1])
      }
      else if ((m = /Unrecognized manifest key '([^']+)'/i.exec(w))) F.add(`ext-install-key-${slug(m[1])}`, 4, 'install', `swyr's engine does not recognise the manifest key ${m[1]}`, r, w.slice(0, 300))
      else if ((m = /Content-Security-Policy directive '([^']+)'/i.exec(w))) F.add(`ext-install-csp-${slug(m[1])}`, 4, 'install', `unrecognised Content-Security-Policy directive ${m[1]}`, r, w.slice(0, 300))
      else if (/Failed to create API on Chrome object/.test(w)) F.add('ext-install-bindings', 4, 'install', 'Chromium failed to create a standard API object for the extension', r, w.slice(0, 300))
      else F.add('ext-install-warning', 4, 'install', 'other load warnings', r, w.slice(0, 300))
    }
    if (r.install?.ok && r.install?.listed === null) F.add('ext-install-unlisted', 3, 'install', 'loaded but missing from the extensions list', r)
    if (r.install?.ok && r.install?.listed && r.install.listed.source !== 'store') F.add('ext-install-source', 4, 'install', 'a store package is listed as unpacked', r, r.install.listed.source)
    if (r.start?.askedToStart && r.start.askedToStart !== 'started') F.add('ext-start-worker-start', 2, 'start', 'the worker did not start when asked', r, r.start.askedToStart)
    if (!r.install?.ok) continue
    // start
    if (r.start?.kind !== 'none' && r.start?.startedMs === null) F.add(`ext-start-${r.start.kind}`, 2, 'start', `the background ${r.start.kind} never started`, r)
    else if (r.start?.kind !== 'none' && r.start?.alive === false) F.add(`ext-start-${r.start.kind}-died`, 2, 'start', `the background ${r.start.kind} stopped within ${ALIVE_MS / 1000} s`, r, r.start.stoppedAt)
    const src = r.srcDir ? { id: r.id, dir: r.srcDir } : null
    const twice = (r.start?.samples ?? []).filter((x) => x.workers > 1).length
    if (twice >= 3) F.add('ext-start-worker-twice', 3, 'start', 'after a fresh install, two versions of the service worker run at once', r, `${twice} of ${r.start.samples.length} samples`)
    for (const e of r.worker ?? []) {
      const msg = e.message || e.text || ''
      // the extension library's own note for a call it answers with nothing
      const stub = /([\w.]+)( with \w+)? is not (?:yet )?(?:implemented|supported)/i.exec(msg)
      if (stub && (e.event.startsWith('console-') || e.event.startsWith('log-'))) {
        const what = `chrome.${stub[1]}${stub[2] ?? ''}`
        F.add(`ext-api-stub-${slug(stub[1] + (stub[2] ?? '').replace(' with ', '-'))}`, 3, 'api', `${what} is answered as not implemented`, r, msg.slice(0, 200))
        continue
      }
      if (!['exception', 'console-error', 'log-error'].includes(e.event)) continue
      if (e.event === 'log-error' && /Failed to load resource|net::ERR_/.test(msg)) {
        F.add('ext-start-network-error', 4, 'start', 'the worker logged failed network loads', r, msg.slice(0, 200))
        continue
      }
      if (/Content-Security-Policy directive/.test(msg)) continue // reported at install
      if (/^Error: No SW\b/.test(msg)) {
        F.add('ext-start-no-sw', 2, 'start', `the worker's own extension messages fail with "No SW"`, r, msg.slice(0, 200))
        continue
      }
      const api = apiInMessage(msg, src)
      const rejection = /Uncaught \(in promise\)/.test(e.text ?? '') || /in promise/.test(msg)
      if (api) F.add(`ext-error-${slug(api.api)}`, 2, 'start', `the worker threw on chrome.${api.api} (${api.kind})`, r, msg.slice(0, 300))
      else if (e.event === 'exception' || /^(Error handling response|Error in event handler)/.test(msg))
        F.add(rejection ? 'ext-start-unhandled-rejection' : 'ext-start-uncaught-error', 3, 'start', rejection ? 'unhandled promise rejections in the worker' : 'uncaught errors in the worker', r, msg.slice(0, 300))
      else if (/lastError/.test(msg)) {
        const text = msg.replace(/^.*?lastError:\s*/, '').split('\n')[0]
        if (/^No SW\b/.test(text)) F.add('ext-start-no-sw', 2, 'start', `the worker's own extension messages fail with "No SW"`, r, msg.slice(0, 200))
        else if (/Receiving end does not exist/.test(text)) F.add('ext-start-lasterror-no-receiver', 4, 'start', 'messages with no listener (runtime.lastError "Receiving end does not exist")', r, msg.slice(0, 200))
        else F.add(`ext-start-lasterror-${slug(text.slice(0, 40))}`, 3, 'start', `runtime.lastError "${text.slice(0, 80)}" in the worker`, r, msg.slice(0, 300))
      }
      else F.add('ext-start-console-error', 4, 'start', 'the worker logged errors', r, msg.slice(0, 300))
    }
    // API surface
    const pres = r.api?.presence ?? {}
    const checked = (r.api?.checkedIn ?? []).length > 0
    if (!checked && r.start?.kind !== 'none') F.add('ext-api-unchecked', 4, 'api', 'no context of the extension could be checked for API presence', r)
    for (const name of Object.keys(r.api?.refs ?? {})) {
      const [ns] = name.split('.')
      if (!checked || pres[name] !== false) continue
      // in a stock Chromium: the name exists, and the extension's permissions would turn it on there
      if (refAll) {
        if (!(name in refAll)) continue
        const gated = !(name in refBare)
        if (gated) {
          const gates = gatesFor(name)
          if (!gates.some((g) => perms.has(g))) continue
          if (gates.every((g) => !perms.has(g) && optional.has(g))) continue
        }
      } else if (!DESKTOP_NAMESPACES.has(ns) || ns === 'devtools') continue
      const row = missingTable.get(name) ?? { name, extensions: [] }
      row.extensions.push(`${r.category} ${r.prefix}`)
      missingTable.set(name, row)
    }
    // commands
    for (const c of r.commands?.declared ?? []) {
      const got = (r.commands.registered ?? []).find((x) => x.name === c.name)
      if (!r.commands.registered) {
        if (r.commands.error) F.add('ext-commands-getall', 3, 'commands', 'chrome.commands.getAll failed', r, r.commands.error)
        break
      }
      if (!got) F.add('ext-commands-missing', 3, 'commands', 'a declared keyboard command is not registered', r, c.name)
      else if (c.key && !got.shortcut) F.add('ext-commands-key-dropped', 4, 'commands', 'a suggested key was not given to its command (swyr holds or refuses it)', r, `${c.name} ${c.key}`)
    }
    // UI
    for (const [what, u] of [['popup', r.ui?.popup], ['options', r.ui?.options], ['side panel', r.ui?.sidePanel]]) {
      if (!u) continue
      const key = slug(what)
      if (u.closedItself) {
        F.add(`ext-ui-${key}-closed`, 3, 'ui', `the ${what} loaded and closed itself at once on the fixture article`, r, u.path)
        continue
      }
      if (u.error && !u.page) {
        F.add(`ext-ui-${key}-open`, 2, 'ui', `the ${what} did not open`, r, u.error)
        continue
      }
      const pg = u.page ?? {}
      const nothing = (pg.text ?? 0) === 0 && !pg.frameText && !pg.shadowRoots && !pg.canvases && (pg.elements ?? 0) < 12
      if (nothing) F.add(`ext-ui-${key}-empty`, 2, 'ui', `the ${what} rendered empty`, r, { page: pg, stillLoading: u.stillLoading, errors: (u.errors ?? []).slice(0, 3).map((e) => e.message.slice(0, 200)) })
      if (what === 'popup' && u.windowSize && (u.windowSize.width <= 30 || u.windowSize.height <= 30)) F.add('ext-ui-popup-size', 3, 'ui', 'the popup stayed at the minimum size', r, u.windowSize)
      for (const e of u.errors ?? []) {
        const msg = e.message ?? ''
        if (/Failed to load resource|net::ERR_/.test(msg)) continue
        const api = apiInMessage(msg, src)
        if (api) F.add(`ext-error-${slug(api.api)}`, 2, 'ui', `the ${what} threw on chrome.${api.api} (${api.kind})`, r, msg.slice(0, 300))
        else F.add(`ext-ui-${key}-error`, 3, 'ui', `errors in the ${what}`, r, msg.slice(0, 300))
      }
    }
    // content scripts
    for (const name of ['article', 'login']) {
      const c = r.content?.[name]
      if (!c) continue
      if (c.expected && !c.injected) F.add('ext-content-not-injected', 2, 'content', 'content scripts that match the page did not run', r, name)
      for (const e of c.pageErrors ?? []) {
        if (/Failed to load resource|net::ERR_BLOCKED_BY_CLIENT/.test(e.message)) continue
        const api = apiInMessage(e.message, src)
        if (api) F.add(`ext-error-${slug(api.api)}`, 2, 'content', `a content script threw on chrome.${api.api} (${api.kind})`, r, e.message.slice(0, 300))
        else F.add('ext-content-page-error', 3, 'content', 'page errors after the extension ran', r, `${name}: ${e.message.slice(0, 260)}`)
      }
    }
    const blocker = /blocker/.test(r.category)
    if (blocker && adsReachable && r.content?.ads) {
      const through = r.content.ads.filter((a) => a.result === 'reached').map((a) => new URL(a.url).hostname)
      const blocked = r.content.ads.filter((a) => a.result === 'blocked' || a.result === 'neutralised').length
      if (!blocked && through.length) F.add('ext-content-block', 2, 'content', 'a content blocker let every known ad request through', r, { through, requestRules: r.api?.requestRules ?? null })
    }
    if (blocker && !r.content?.ads) F.add('ext-content-block-unchecked', 4, 'content', 'the ad request check did not run', r)
    // pages it opened
    for (const tb of r.onboarding?.tabs ?? []) {
      F.add('ext-onboarding-opened', 4, 'onboarding', 'opened a tab of its own after install (recorded, not used)', r, tb.url)
      if (tb.failed && !/ERR_ABORTED|-3 /.test(tb.failed)) F.add('ext-onboarding-load', 3, 'onboarding', 'a tab the extension opened failed to load', r, `${tb.url} ${tb.failed}`)
      else if (!tb.loaded && !tb.loading) F.add('ext-onboarding-blank', 3, 'onboarding', 'a tab the extension opened never loaded', r, tb.url)
    }
    // teardown
    const td = r.teardown ?? {}
    if (td.disable?.error || td.disable === false) F.add('ext-teardown-disable', 2, 'teardown', 'turning the extension off failed', r, td.disable)
    if (td.afterOff && (td.afterOff.running?.workers || td.afterOff.running?.pages)) F.add('ext-teardown-off-running', 3, 'teardown', 'background still running 4 s after the extension was turned off', r, td.afterOff.running)
    if (td.remove?.error || td.remove === false) F.add('ext-teardown-remove', 2, 'teardown', 'removing the extension failed', r, td.remove)
    if (td.afterRemove?.listed) F.add('ext-teardown-listed', 3, 'teardown', 'still listed after removal', r)
    if (td.afterRemove?.filesLeft) F.add('ext-teardown-files', 3, 'teardown', 'package files left after removal', r)
    if ((td.afterRemove?.pages ?? []).length) F.add('ext-teardown-pages', 3, 'teardown', 'extension pages still open after removal', r, td.afterRemove.pages)
    if (r.processLeft) F.add('ext-teardown-process', 3, 'teardown', 'the swyr process outlived its quit', r)
    // crashes
    for (const c of r.crashes ?? []) {
      if (c.reason === 'killed' && r.exit) continue
      F.add(`ext-crash-${slug(c.type ?? 'renderer')}`, 1, 'crash', `a ${c.type ?? 'renderer'} process crashed (${c.reason})`, r, c)
    }
    if (r.exit && r.exit.signal && r.exit.signal !== 'SIGKILL' && r.stage !== 'done')
      F.add(
        'ext-crash-app',
        1,
        'crash',
        `swyr's main process crashed (${r.exit.signal}) while the extension ran${(r.fatal ?? []).some((l) => /runtime_api.*Unexpected view type/.test(l)) ? ', right after the engine assertion "Unexpected view type" in its runtime API (an extension window of a kind the engine does not know)' : ''}`,
        r,
        { exit: r.exit, stage: r.stage, fatal: (r.fatal ?? []).slice(-4) }
      )
  }
  for (const row of missingTable.values()) {
    for (const label of row.extensions) {
      const rec = recs.find((x) => `${x.category} ${x.prefix}` === label)
      F.add(`ext-api-${slug(row.name)}`, 3, 'api', `chrome.${row.name} is missing`, rec)
    }
  }
  // a missing name some extension also threw on is a broken feature
  for (const f of F.map.values()) {
    if (!f.id.startsWith('ext-api-')) continue
    if (F.map.has(`ext-error-${f.id.slice(8)}`)) f.severity = Math.min(f.severity, 2)
  }
  const ranked = [...missingTable.values()].sort((a, b) => b.extensions.length - a.extensions.length || a.name.localeCompare(b.name)).map((x) => ({ member: `chrome.${x.name}`, count: x.extensions.length, extensions: x.extensions }))
  return { findings: [...F.map.values()].sort((a, b) => a.severity - b.severity || b.exts.size - a.exts.size || a.id.localeCompare(b.id)), missing: ranked }
}

function writeOutputs(recs, analysis, meta) {
  fs.mkdirSync(EVIDENCE, { recursive: true })
  const rows = ['id\tseverity\tsurface\tsummary\tevidence']
  for (const f of analysis.findings) {
    const labels = [...f.exts.values()].map((x) => x.label)
    const n = labels.length
    const who = labels.slice(0, 6).join(', ') + (n > 6 ? ` and ${n - 6} more` : '')
    const summary = `${f.what} in ${n} extension${n === 1 ? '' : 's'} (${who})`.replace(/[\t\n]/g, ' ')
    const file = path.join(EVIDENCE, `finding-${f.id}.json`)
    fs.writeFileSync(file, JSON.stringify({ id: f.id, severity: f.severity, surface: f.surface, what: f.what, extensions: [...f.exts].map(([id, x]) => ({ id, label: x.label, record: path.join(EVIDENCE, `${id}.json`), details: x.details })) }, null, 2) + '\n')
    rows.push([f.id, f.severity, f.surface, summary, file].join('\t'))
  }
  fs.writeFileSync(path.join(OUT, 'extensions.tsv'), rows.join('\n') + '\n')
  // finding files of an earlier run that this one did not find again are moved aside, not deleted
  const current = new Set(analysis.findings.map((f) => `finding-${f.id}.json`))
  for (const name of fs.readdirSync(EVIDENCE)) {
    if (!name.startsWith('finding-') || current.has(name)) continue
    fs.mkdirSync(path.join(EVIDENCE, 'old'), { recursive: true })
    fs.renameSync(path.join(EVIDENCE, name), path.join(EVIDENCE, 'old', name))
  }
  const perExt = recs.map((r) => ({
    id: r.id,
    label: `${r.category} ${r.prefix}`,
    stage: r.stage,
    fetched: !!r.fetch?.ok,
    fetchError: r.fetch?.error ?? null,
    manifestVersion: r.manifest?.manifestVersion ?? null,
    installed: !!r.install?.ok,
    workerAlive: r.start?.alive ?? null,
    errors: (r.worker ?? []).filter((e) => e.event === 'exception' || e.event === 'console-error' || e.event === 'log-error').length + (r.console ?? []).filter((m) => m.level === 'error').length,
    harness: r.harness ?? []
  }))
  const bySeverity = {}
  for (const f of analysis.findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1
  fs.writeFileSync(path.join(EVIDENCE, 'summary.json'), JSON.stringify({ ...meta, bySeverity, extensions: perExt, missingApis: analysis.missing }, null, 2) + '\n')
  return { bySeverity }
}

// ----- main

const list = readList(LIST).filter((e) => !ONLY || e.id === ONLY)
const todo = LIMIT ? list.slice(0, LIMIT) : list
if (!todo.length) {
  console.error('nothing to run: the list is empty or --only matched nothing')
  process.exit(2)
}
fs.mkdirSync(WORK, { recursive: true })
fs.mkdirSync(EVIDENCE, { recursive: true })
// native messaging hosts: none reachable (an empty folder), so no extension talks to an app on the development machine
const hostDir = path.join(WORK, 'no-native-hosts')
fs.mkdirSync(hostDir, { recursive: true })
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
const ANALYSE_ONLY = argv.includes('--analyse-only')
let chromeVersion
const recs = []
if (ANALYSE_ONLY) {
  // findings again from the records of an earlier run in --out (no swyr launched)
  for (const e of todo) {
    const f = path.join(EVIDENCE, `${e.id}.json`)
    if (fs.existsSync(f)) recs.push({ ...JSON.parse(fs.readFileSync(f, 'utf8')), category: e.category })
  }
  chromeVersion = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'summary.json'), 'utf8')).engine ?? ''
} else {
  ensureBuilt()
  // a template profile, launched once and quit, cloned for every extension
  const template = path.join(WORK, `template-${Date.now()}`)
  const tt = await launch({ userData: template })
  let profileId
  try {
    await tt.waitFor((s) => s.windows?.length === 1, 'template window', 45000)
    chromeVersion = await tt.app.evaluate(() => process.versions.chrome)
    profileId = (await tt.state()).profiles.find((p) => !p.incognito).id
    await tt.waitIdle().catch(() => undefined)
  } finally {
    await tt.close()
  }
  log(`swyr engine ${chromeVersion}, ${todo.length} extensions, ${JOBS} at a time`)
  const ctx = { template, profileId, chromeVersion }
  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const e = todo[next++]
      const t0 = Date.now()
      let rec
      try {
        rec = await runOne(e, ctx)
      } catch (err) {
        rec = { id: e.id, category: e.category, prefix: e.id.slice(0, 8), stage: 'harness', harness: [err.stack ?? err.message] }
      }
      fs.writeFileSync(path.join(EVIDENCE, `${e.id}.json`), JSON.stringify(rec, null, 2) + '\n')
      recs.push(rec)
      log(`${e.category} ${e.id.slice(0, 8)}: ${rec.stage}${rec.fetch?.error ? ' (' + rec.fetch.error + ')' : ''}${rec.harness?.length ? ' [' + rec.harness.join('; ').slice(0, 160) + ']' : ''} in ${Math.round((Date.now() - t0) / 1000)} s`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(JOBS, todo.length) }, worker))
}
const reference = await chromiumReference(CACHE, path.join(WORK, 'scratch')).catch((err) => {
  log('no reference Chromium:', err.message.split('\n')[0])
  return null
})
log(reference ? `reference Chromium ${reference.browser}` : 'no reference Chromium: API checks use the namespace list only')
fixtures.close()
recs.sort((a, b) => todo.findIndex((x) => x.id === a.id) - todo.findIndex((x) => x.id === b.id))
const analysis = analyse(recs, reference)
const { bySeverity } = writeOutputs(recs, analysis, {
  ranAt: new Date().toISOString(),
  engine: chromeVersion,
  reference: reference?.browser ?? null,
  listed: todo.length,
  completed: recs.filter((r) => r.stage === 'done').length,
  notFetched: recs.filter((r) => !r.fetch?.ok).map((r) => ({ label: `${r.category} ${r.prefix}`, error: r.fetch?.error ?? 'unknown' }))
})
log(`done: ${recs.filter((r) => r.stage === 'done').length}/${todo.length} completed, findings by severity ${JSON.stringify(bySeverity)}`)
log(`wrote ${path.join(OUT, 'extensions.tsv')}`)
