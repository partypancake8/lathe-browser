// Random action soak: drives the built app, hidden in test mode on a throwaway profile, through a seeded random
// sequence of real actions (the app's own command registry, read at run time, plus state actions: tabs, pins,
// favorites, spaces, folders, split view, command bar, find, navigation, zoom, mute, archive, sidebar, windows,
// private windows, internal pages, page clicks on local fixtures, and restarts with a session restore check).
// After every action it checks for errors and state invariants and records each fault once, with a count.
//
//   node qa/find/monkey.mjs [--seed N[,N...]] [--actions N] [--out DIR] [--profiles DIR] [--replays N] [--fresh]
//   node qa/find/monkey.mjs --replay <evidence.json> [--full]
//
// Output: <out>/monkey.tsv (id, severity, surface, summary, evidence), <out>/monkey/summary.json and one
// <out>/monkey/<id>.json per finding with the seed and the actions that led to it (replayable with --replay).
// It finds faults; it fixes nothing. Exits 0 when the soak ran, whatever it found.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensureBuilt, launch, repo, sleep } from '../lib.mjs'
import { tmpDir } from '../tmp.mjs'
import { startFocusGuard } from '../focus-guard.mjs'
import { FIXTURE_PATHS, startFixtures } from './monkey-fixtures.mjs'
import { SKIP, actionTable, denied, pick, view } from './monkey-actions.mjs'

// ---------- options
const argv = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const flag = (name) => argv.includes('--' + name)
const OUT = path.resolve(opt('out', path.join(repo, 'qa/out/find')))
const EVID = path.join(OUT, 'monkey')
// profiles go where --profiles says, and stay there (the caller's folder); with none, in temp folders removed at exit
const PROFILES = opt('profiles', null) === null ? null : path.resolve(opt('profiles', ''))
const SEEDS = String(opt('seed', String(Date.now() % 100000)))
  .split(',')
  .map((x) => Number(x.trim()))
  .filter((x) => Number.isFinite(x))
const ACTIONS = Number(opt('actions', '1000'))
const REPLAYS = Number(opt('replays', '15'))
const REPLAY_FILE = opt('replay', null)
const LIMIT_MIN = Number(opt('minutes', '150'))

const SLOW_ACTION_MS = 3000
const SLOW_IDLE_MS = 10000

// ---------- seeded random numbers (mulberry32)
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10)
const timed = (p, ms) =>
  Promise.race([Promise.resolve(p).then((v) => ({ v }), (e) => ({ e })), sleep(ms).then(() => ({ timeout: true }))])

/** strip what changes from run to run (ports, ids, numbers, fixture addresses) so one fault keeps one id */
function normalize(s) {
  return String(s ?? '')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/g, '<fixture>')
    .replace(/https?:\/\/([^/\s'")]+)[^\s'")]*/g, (_m, host) => `<url ${host}>`)
    .replace(/\b[0-9a-f]{12,}\b/g, '<hash>')
    .replace(/\b(tab|item|folder|split|space|note|canvas|bm|arch|entry|win|dl)[_-][A-Za-z0-9_-]{4,}/g, '<$1-id>')
    .replace(/\/(Users|private|var)\/[^\s'")]+/g, '<path>')
    .replace(/\b\d+(\.\d+)?\b/g, 'N')
    .slice(0, 300)
}
/** the first stack frame that is not Node or Electron internals */
function topFrame(stack) {
  const lines = String(stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '))
  const own = lines.find((l) => !/node:internal|electron\/js2c|node:events|<anonymous>/.test(l)) ?? lines[0] ?? ''
  return own.replace(/:\d+:\d+\)?$/, '').replace(/\(?\/.*\/(out|src)\//, '$1/')
}

// ---------- findings
const findings = new Map()
let current = null // the run that is going on: { seed, steps, label }

function record(f, ctx = current) {
  const key = f.key ?? f.kind
  const id = 'mnk-' + hash(f.kind + '|' + key)
  if (ctx?.seen) ctx.seen.add(id)
  if (ctx?.replay) return id
  const have = findings.get(id)
  if (have) {
    have.count++
    if (ctx && !have.seeds.includes(ctx.seed)) have.seeds.push(ctx.seed)
    if (f.surface && !have.surface.split(', ').includes(f.surface) && have.surface.length < 120) have.surface += ', ' + f.surface
    return id
  }
  const steps = ctx?.steps ?? []
  const evidence = {
    id,
    kind: f.kind,
    severity: f.severity,
    surface: f.surface,
    summary: f.summary,
    detail: f.detail ?? null,
    seed: ctx?.seed ?? null,
    step: steps.length - 1,
    lastActions: steps.slice(-25),
    prefix: steps.slice(),
    firstSeen: new Date().toISOString()
  }
  fs.mkdirSync(EVID, { recursive: true })
  const file = path.join(EVID, id + '.json')
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n')
  findings.set(id, { id, severity: f.severity, surface: f.surface, summary: f.summary, kind: f.kind, count: 1, seeds: ctx ? [ctx.seed] : [], evidence: file, replay: f.noReplay ? 'not replayed' : null })
  console.log(`  finding ${id} sev ${f.severity} [${f.surface}] ${f.summary}`)
  return id
}

const surfaceOf = (kind) => {
  const k = String(kind ?? '')
  if (/^(tab|favorite)/.test(k)) return 'tabs'
  if (/^space/.test(k)) return 'spaces'
  if (/^folder/.test(k)) return 'folders'
  if (/^split/.test(k)) return 'split view'
  if (/^window|other window/.test(k)) return 'windows'
  if (/^(commandbar|find|overlay)/.test(k)) return 'overlay'
  if (/^page/.test(k)) return 'web page'
  if (k === 'restart') return 'session restore'
  return k.split('.')[0] || 'app'
}
const surfaceOfUrl = (url) => {
  const m = /^swyr:\/\/([a-z-]+)/.exec(url ?? '')
  return m ? `swyr://${m[1]}` : url ? 'web page' : 'app'
}

// ---------- invariants over one state
function invariants(s) {
  const out = []
  const bad = (name, severity, surface, summary, detail) => out.push({ kind: 'invariant', key: name, severity, surface, summary, detail })
  const ids = new Map()
  for (const i of s.items) ids.set(i.id, (ids.get(i.id) ?? 0) + 1)
  const dups = [...ids].filter(([, n]) => n > 1).map(([id]) => id)
  if (dups.length) bad('item-id-unique', 1, 'state', 'two sidebar items share one id', { dups })
  const byId = new Map(s.items.map((i) => [i.id, i]))
  const spaces = new Map(s.spaces.map((x) => [x.id, x]))
  const profiles = new Set(s.profiles.map((p) => p.id))
  for (const i of s.items) {
    if (i.section !== 'favorites' && i.spaceId && !spaces.has(i.spaceId)) bad('item-space-exists', 2, 'state', 'an item belongs to a space that no longer exists', { item: i.id, kind: i.kind, section: i.section })
    if (i.section === 'favorites' && !profiles.has(i.profileId)) bad('favorite-profile-exists', 2, 'favorites', 'a favorite belongs to a profile that no longer exists', { item: i.id })
    if (i.parentId) {
      const p = byId.get(i.parentId)
      if (!p) bad('item-parent-exists', 2, 'folders', 'an item sits in a folder or split that no longer exists', { item: i.id, kind: i.kind, section: i.section })
      else if (!['folder', 'split', 'liveFolder'].includes(p.kind)) bad('item-parent-kind', 2, 'folders', `an item is parented to a ${p.kind}`, { item: i.id, parentKind: p.kind })
      else if (p.kind === 'split' && !p.panes?.itemIds?.includes(i.id)) bad('split-pane-listed', 2, 'split view', 'a tab is parented to a split that does not list it as a pane', { item: i.id })
      else if (p.kind === 'split' && (p.section !== i.section || p.spaceId !== i.spaceId)) bad('split-pane-placement', 3, 'split view', 'a split pane is in a different section or space from its split', { item: i.id })
    }
    if (i.kind === 'split') {
      const panes = i.panes?.itemIds ?? []
      const dead = panes.filter((id) => !byId.has(id))
      if (dead.length) bad('split-pane-exists', 2, 'split view', 'a split lists a pane tab that no longer exists', { split: i.id, dead: dead.length, panes: panes.length })
      if (panes.some((id) => byId.get(id) && byId.get(id).parentId !== i.id)) bad('split-pane-parent', 2, 'split view', 'a split lists a pane that belongs elsewhere', { split: i.id })
      if (panes.length < 2) bad('split-min-panes', 3, 'split view', `a split is left with ${panes.length} pane(s)`, { split: i.id, panes: panes.length })
      if (new Set(panes).size !== panes.length) bad('split-pane-dup', 2, 'split view', 'a split lists the same pane twice', { split: i.id })
    }
  }
  const winIds = new Set()
  for (const w of s.windows ?? []) {
    if (winIds.has(w.id)) bad('window-id-unique', 2, 'windows', 'two windows share one id', { window: w.id })
    winIds.add(w.id)
    const space = spaces.get(w.activeSpaceId)
    if (!space) {
      bad('window-space-exists', 2, 'windows', 'a window shows a space that no longer exists', { window: w.id })
      continue
    }
    if (Boolean(w.incognito) !== Boolean(space.incognito)) bad('private-space-window', 1, 'private windows', w.incognito ? 'a private window shows a regular space' : 'a regular window shows a private space', { window: w.id })
    if (w.activeItemId) {
      const it = byId.get(w.activeItemId)
      if (!it) bad('active-item-exists', 2, 'tabs', 'the active tab of a window no longer exists', { window: w.id })
      else if (it.blankWindow === undefined) {
        const visible = it.section === 'favorites' ? it.profileId === space.profileId : it.spaceId === space.id
        if (it.windowKey !== undefined && it.windowKey !== w.windowKey) bad('active-item-window', 2, 'tabs', 'the active tab of a window is in the list of another window', { window: w.id })
        if (!visible) bad('active-item-in-space', 2, 'tabs', 'the active tab of a window belongs to another space', { window: w.id, section: it.section, kind: it.kind })
        if (it.kind === 'folder') bad('active-item-folder', 3, 'tabs', 'a folder is the active item of a window', { window: w.id })
        const parent = it.parentId ? byId.get(it.parentId) : undefined
        if (parent?.kind === 'split') bad('active-item-pane', 3, 'split view', 'a window has a split pane as its active item instead of the split', { window: w.id })
      }
    }
    const orphanLoaded = (w.loaded ?? []).filter((id) => !byId.has(id))
    const orphanTabs = Object.keys(w.tabs ?? {}).filter((id) => !byId.has(id))
    if (orphanLoaded.length || orphanTabs.length) bad('orphan-view', 3, 'tabs', 'a window keeps a page view for a tab that no longer exists', { window: w.id, loaded: orphanLoaded.length, tabs: orphanTabs.length })
    if (w.overlay && w.overlay.kind === 'dialog' && w.overlay.itemId && !byId.has(w.overlay.itemId)) bad('overlay-item-exists', 3, 'overlay', 'a dialog is open for a tab that no longer exists', { window: w.id, dialog: w.overlay.dialog })
  }
  return out
}

/** state.json on disk: parses, and keeps nothing from private windows */
function checkStateFile(profile) {
  const file = path.join(profile, 'state.json')
  if (!fs.existsSync(file)) return []
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
    const d = JSON.parse(text)
    const out = []
    if (!Array.isArray(d.items) || !Array.isArray(d.spaces)) out.push({ kind: 'state-file', key: 'shape', severity: 1, surface: 'state', summary: 'state.json parses but has no items or spaces list' })
    const priv = (d.spaces ?? []).filter((x) => x.incognito)
    if (priv.length) out.push({ kind: 'state-file', key: 'private-space-saved', severity: 1, surface: 'private windows', summary: 'a private window space was written to state.json', detail: { count: priv.length } })
    return out
  } catch (err) {
    return [{ kind: 'state-file', key: 'parse', severity: 1, surface: 'state', summary: 'state.json does not parse', detail: { error: String(err.message).slice(0, 200), bytes: text.length } }]
  }
}

/**
 * tabs, spaces and pins as restore should bring them back (private spaces and blank windows excluded). Favorites have
 * no space, so a private window's favorites are told apart by their private profile: they are never saved, by design
 * (BUGS row 320). One window at least comes back: a launch with none saved opens one (row 323).
 */
function snapshot(s) {
  const priv = new Set(s.spaces.filter((x) => x.incognito).map((x) => x.id))
  const privProfiles = new Set(s.profiles.filter((p) => p.incognito).map((p) => p.id))
  const spaces = s.spaces.filter((x) => !x.incognito).map((x) => `${x.id}|${x.name}|${x.profileId}`)
  const items = s.items
    .filter((i) => !priv.has(i.spaceId) && !privProfiles.has(i.profileId) && i.blankWindow === undefined && ['tab', 'folder', 'split', 'note'].includes(i.kind))
    .map((i) => `${i.id}|${i.kind}|${i.section}|${i.spaceId}|${i.parentId}|${i.section === 'today' ? '' : (i.pinnedUrl ?? '')}|${i.kind === 'split' ? (i.panes?.itemIds ?? []).join(',') : ''}`)
  return { spaces: spaces.sort(), items: items.sort(), regularWindows: (s.windows ?? []).filter((w) => !w.incognito && !w.blank).length }
}
function diffSnap(a, b) {
  const d = {}
  for (const k of ['spaces', 'items']) {
    const A = new Set(a[k])
    const B = new Set(b[k])
    const missing = a[k].filter((x) => !B.has(x))
    const extra = b[k].filter((x) => !A.has(x))
    if (missing.length || extra.length) d[k] = { missing: missing.map(normalizeLine), extra: extra.map(normalizeLine) }
  }
  return d
}
const normalizeLine = (l) => l.split('|').map((x, i) => (i === 0 || i === 3 || i === 4 ? (x ? x.slice(0, 14) : x) : x.replace(/https?:\/\/127\.0\.0\.1:\d+/, '<fixture>'))).join('|')

// ---------- one app session on one profile
class Session {
  constructor(profile, ctx, guard) {
    this.profile = profile
    this.ctx = ctx
    this.guard = guard
    this.stderr = []
    this.expectedExit = false
    this.exited = null
  }

  async start() {
    const t0 = Date.now()
    this.t = await launch({ userData: this.profile })
    const proc = this.t.app.process()
    this.pid = proc.pid
    proc.once('exit', (code, signal) => {
      if (!this.expectedExit) this.exited = { code, signal }
    })
    proc.stderr?.on('data', (d) => {
      for (const line of String(d).split('\n')) {
        if (/Uncaught|UnhandledPromiseRejection|Unhandled rejection|TypeError|ReferenceError|RangeError|SyntaxError/.test(line) && !/^\[\d+:\d+\//.test(line)) this.stderr.push(line.trim().slice(0, 400))
      }
    })
    await this.t.waitFor((s) => s.windows?.length >= 1, 'first window', 45000)
    await this.installWatchers()
    // made first: the setting takes only a folder that exists
    fs.mkdirSync(path.join(this.profile, 'downloads'), { recursive: true })
    await this.call('settings.set', { spacesEnabled: true, downloadDirectory: path.join(this.profile, 'downloads'), askDownloadLocation: false })
    await this.leaveAnswers()
    await timed(this.t.waitIdle(), 20000)
    this.startedMs = Date.now() - t0
    // memory is measured from the 25th action of a session on, past the warm-up of a fresh launch
    this.actions = 0
    this.metricsStart = null
    return this
  }

  async installWatchers() {
    await this.t.app.evaluate(({ app, webContents }) => {
      const g = globalThis
      if (g.__mk) return
      g.__mk = { errors: [] }
      const push = (e) => {
        if (g.__mk.errors.length < 400) g.__mk.errors.push(e)
      }
      const err = (kind, e) => push({ kind, name: e?.name ?? typeof e, message: String(e?.message ?? e), stack: String(e?.stack ?? '') })
      process.on('uncaughtException', (e) => err('main-uncaught', e))
      process.on('unhandledRejection', (e) => err('main-rejection', e))
      app.on('child-process-gone', (_e, d) => {
        if (d.reason !== 'clean-exit') push({ kind: 'child-gone', name: d.type, message: `${d.type} ${d.reason} ${d.exitCode}`, stack: '' })
      })
      const hook = (wc) => {
        if (wc.__mkHooked) return
        wc.__mkHooked = true
        const url = () => (wc.isDestroyed() ? '' : wc.getURL())
        wc.on('render-process-gone', (_e, d) => {
          if (d.reason !== 'clean-exit') push({ kind: 'renderer-gone', name: d.reason, message: `renderer ${d.reason} (exit ${d.exitCode})`, url: url(), stack: '' })
        })
        wc.on('unresponsive', () => push({ kind: 'unresponsive', name: 'unresponsive', message: 'page stopped responding', url: url(), stack: '' }))
        wc.on('preload-error', (_e, p, e) => push({ kind: 'preload-error', name: e?.name, message: String(e?.message ?? e), url: url(), stack: String(e?.stack ?? p) }))
        wc.on('console-message', (e) => {
          const level = e.level ?? ''
          const u = url()
          if ((level === 'error' || level === 3) && u.startsWith('swyr://')) push({ kind: 'renderer-console', name: 'console.error', message: String(e.message), url: u, stack: `at ${e.sourceId ?? ''}:${e.lineNumber ?? ''}` })
        })
      }
      for (const wc of webContents.getAllWebContents()) hook(wc)
      // where each page was made (the main process code that made it), for a page nothing live keeps
      g.__mk.madeBy = new Map()
      app.on('web-contents-created', (_e, wc) => {
        hook(wc)
        g.__mk.madeBy.set(wc.id, String(new Error().stack).split('\n').slice(2, 9).map((l) => l.trim().replace(/\(.*[/\\]out[/\\]/, '(out/')).join(' | '))
      })
    })
  }

  call(command, payload) {
    return this.t.app.evaluate((_e, [c, p]) => globalThis.__swyr.dispatch(c, p), [command, payload ?? {}])
  }
  callIn(windowId, command, payload) {
    return this.t.app.evaluate((_e, [id, c, p]) => globalThis.__swyr.dispatchIn(id, c, p), [windowId, command, payload ?? {}])
  }
  leaveAnswers() {
    return this.t.app.evaluate(() => globalThis.__swyr.leaveAnswers?.(Array(40).fill('leave'))).catch(() => undefined)
  }
  async state() {
    const r = await timed(this.t.app.evaluate(() => globalThis.__swyr?.getState() ?? null), 10000)
    return r.timeout || r.e ? null : r.v
  }
  async metrics() {
    const r = await timed(this.t.app.evaluate(() => globalThis.__swyr.appMetrics?.() ?? []), 8000)
    const m = r.v ?? []
    const helpers = m.filter((x) => x.type !== 'Browser').length
    // each open window has two pages of its own (sidebar and overlay) and one per loaded tab
    const s = await this.state()
    const live = (s?.windows ?? []).reduce((a, w) => a + 2 + (w.loaded?.length ?? 0), 0)
    // unexplained: helper processes no open window, loaded tab or extension page holds and that are not one of the
    // engine's own services (GPU, network, audio, storage: started on first use, the audio one at the first sound).
    // Counted from the app's own list of pages and their processes, since helpers minus live was off both ways: a
    // tab just loading counts as live before its process shows up, and the services were left in (BUGS row 540)
    const inv = (await timed(this.t.app.evaluate(() => globalThis.__swyr.processInventory?.() ?? null), 8000)).v
    let unexplained = helpers - live
    if (inv) {
      const held = new Set(inv.contents.filter((c) => !c.destroyed && c.pid > 0 && (c.kind === 'extension' || (c.window !== null && !c.owner.includes(' closed') && !c.owner.endsWith('no-item')))).map((c) => c.pid))
      unexplained = inv.processes.filter((p) => p.type !== 'Browser' && p.type !== 'GPU' && p.type !== 'Utility' && !held.has(p.pid)).length
    }
    return { mainKb: m.find((x) => x.type === 'Browser')?.kb ?? 0, helpers, live, unexplained, totalKb: m.reduce((a, x) => a + x.kb, 0), unjustified: inv ? unjustifiedPages(inv) : [] }
  }
  /**
   * pages nothing live keeps, beside the process count above (which misses a leaked page sharing a process with a live
   * one, a leaked extension page, and a tab view still registered to a window): every page in the app's own list must
   * be a window's own page, a loaded tab of an open window with its item, an extension host of a loaded extension, an
   * open popup, the side panel a window shows, or developer tools of a live page. A page still unexplained a moment
   * later (not one closing right now) is returned with its kind, type and owner.
   */
  async leakedPages() {
    const read = async () => (await timed(this.t.app.evaluate(() => globalThis.__swyr.processInventory?.() ?? null), 8000)).v
    const first = await read()
    if (!first) return []
    const a = unjustifiedPages(first)
    if (!a.length) return []
    await sleep(1500)
    const second = await read()
    const still = new Set((second ? unjustifiedPages(second) : []).map((p) => p.id))
    const left = a.filter((p) => still.has(p.id))
    if (!left.length) return left
    const made = (await timed(this.t.app.evaluate((_e, ids) => ids.map((id) => globalThis.__mk?.madeBy?.get(id) ?? 'before the soak watched'), left.map((p) => p.id)), 8000)).v ?? []
    return left.map((p, i) => ({ ...p, madeBy: made[i] ?? '' }))
  }
  async drainErrors() {
    const r = await timed(this.t.app.evaluate(() => (globalThis.__mk ? globalThis.__mk.errors.splice(0) : [])), 8000)
    const list = r.v ?? []
    for (const line of this.stderr.splice(0)) list.push({ kind: 'main-stderr', name: 'stderr', message: line, stack: '' })
    return list
  }
  async commandNames() {
    // the registry is a private Map: catch it as the hook's dispatch looks up a name nobody registered
    return this.t.app.evaluate(async () => {
      const original = Map.prototype.get
      const seen = []
      Map.prototype.get = function (k) {
        if (k === '__monkey_probe__') seen.push(this)
        return original.call(this, k)
      }
      try {
        await globalThis.__swyr.dispatch('__monkey_probe__')
      } catch {
        /* unknown command, as intended */
      } finally {
        Map.prototype.get = original
      }
      return seen.length ? [...seen[0].keys()].filter((k) => typeof k === 'string') : []
    })
  }

  /** quit the way the menu does; true when the process went away within 15 s */
  async quit() {
    this.expectedExit = true
    let proc = null
    try {
      proc = this.t.app.process()
    } catch {
      // the app's handle is already gone (its launch failed or it was closed): nothing to quit
    }
    if (!proc || proc.exitCode !== null || this.exited) return { done: true, ms: 0 }
    const gone = new Promise((r) => proc.once('exit', r))
    await this.leaveAnswers()
    const t0 = Date.now()
    await this.t.app.evaluate(({ app }) => setTimeout(() => app.quit(), 10)).catch(() => undefined)
    const done = await Promise.race([gone.then(() => true), sleep(15000).then(() => false)])
    const ms = Date.now() - t0
    if (!done && proc.exitCode === null) {
      proc.kill('SIGKILL')
      await Promise.race([gone, sleep(3000)])
    }
    return { done, ms }
  }
}

/** the pages of an inventory that nothing live keeps (see Session.leakedPages); an older app without the field: none */
function unjustifiedPages(inv) {
  return inv.contents
    .filter((c) => !c.destroyed && c.justified === '')
    .map((c) => ({ id: c.id, kind: c.kind, type: c.type, page: c.page, owner: c.owner }))
}

// ---------- the driver
async function runSteps({ seed, profile, ctx, guard, fx, fixedSteps }) {
  const table = actionTable(fx)
  const byKind = new Map(table.map((a) => [a[0], a]))
  const total = table.reduce((a, x) => a + x[1], 0)
  const next = rng(seed)
  const draw = () => {
    let x = next() * total
    let kind = table[table.length - 1][0]
    for (const [k, w] of table) {
      if ((x -= w) < 0) {
        kind = k
        break
      }
    }
    return { kind, r: [next(), next(), next(), next()] }
  }
  let session = await new Session(profile, ctx, guard).start()
  const names = await session.commandNames().catch(() => [])
  const explicit = new Set(table.map((a) => a[0]))
  const registry = names.filter((n) => !denied(n) && !explicit.has(n))
  ctx.commands = { total: names.length, registry: registry.length, denied: names.filter(denied) }
  const stats = { executed: 0, skipped: 0, restarts: 0, byKind: {}, slowest: [], memory: [], startMs: session.startedMs }
  let focusSeen = guard ? guard.result.violations.length : 0
  let restartForced = false
  // states in a row the app did not give (a dead or stuck app is started again on the same profile)
  let noState = 0
  // the app lost (dead, or stuck past three states) and started again in this seed; past three the seed ends
  let lost = 0
  const half = Math.floor(ACTIONS / 2)
  const deadline = Date.now() + LIMIT_MIN * 60000

  const endSegment = async (s) => {
    // a page nothing live keeps: one finding per kind of page and owner (window numbers left out)
    for (const p of await s.leakedPages()) {
      console.log(`  page kept by nothing: ${p.kind} ${p.type} ${p.page} owner ${p.owner}; made by ${p.madeBy}`)
      record({ kind: 'memory', key: `leaked-page:${p.kind}:${p.type}:${p.page}:${p.owner.replace(/\d+/g, 'N')}`, severity: 3, surface: 'memory', summary: `a ${p.kind} page (${p.type}${p.page ? ' ' + p.page : ''}) is kept with nothing live holding it, owner: ${p.owner}`, detail: p }, ctx)
    }
    const a = s.metricsStart
    if (!a || s.actions - a.at < 100) return
    const m = await session.metrics()
    stats.memory.push({ start: a, end: m, actions: s.actions - a.at })
    if (a.mainKb && m.mainKb > 2 * a.mainKb) record({ kind: 'memory', key: 'main-rss', severity: 3, surface: 'memory', summary: `main process memory grew more than 2x over ${s.actions - a.at} actions in one session (${Math.round(a.mainKb / 1024)} to ${Math.round(m.mainKb / 1024)} MB)`, noReplay: true, detail: { start: a, end: m } }, ctx)
    // more windows and loaded tabs mean more processes (up to the warm cache of tabs per window): only processes no open
    // window, loaded tab or extension page holds, other than the engine's services, count (BUGS rows 324 and 540)
    if (a.helpers && m.unexplained > Math.max(2 * a.unexplained, a.unexplained + 3)) record({ kind: 'memory', key: 'helper-count', severity: 3, surface: 'memory', summary: `helper processes no open window, loaded tab or extension page holds grew over ${s.actions - a.at} actions in one session (${a.unexplained} to ${m.unexplained}; ${a.helpers} to ${m.helpers} in all)`, noReplay: true, detail: { start: a, end: m } }, ctx)
  }

  const c = {
    v: null,
    did: [],
    async cmd(name, payload) {
      c.did.push([name, payload])
      return session.call(name, payload)
    },
    async cmdIn(windowId, name, payload) {
      c.did.push(['in:' + name, payload])
      return session.callIn(windowId, name, payload)
    },
    onItem(name, item, payload) {
      if (!item) return SKIP
      return c.cmd(name, payload ?? { id: item.id })
    },
    input(target, events) {
      c.did.push(['input:' + target, events.length])
      return session.t.app.evaluate((_e, [t, ev]) => globalThis.__swyr.sendInput?.(t, ev), [target, events])
    },
    evalPage(js) {
      // a page with its alert or confirm on screen runs no script until it is answered
      const o = c.s?.windows?.[0]?.overlay
      if (o?.kind === 'dialog' && o.dialog === 'jsDialog') return SKIP
      c.did.push(['eval', js.slice(0, 40)])
      return session.t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab?.(code), js)
    },
    page(x) {
      const js = `(() => { if (!location.href.startsWith('http://127.0.0.1')) return 'not a fixture'; const els = [...document.querySelectorAll('[data-act]')]; if (!els.length) return 'nothing to click'; const e = els[Math.min(els.length - 1, Math.floor(${x} * els.length))]; setTimeout(() => e.click(), 0); return e.dataset.act })()`
      return c.evalPage(js)
    },
    registry(r) {
      if (!registry.length) return SKIP
      const name = pick(registry, r[0])
      const s = c.s
      const item = pick(s.items, r[2])
      const space = pick(s.spaces, r[2])
      const payloads = [{}, item ? { id: item.id, itemId: item.id } : {}, space ? { id: space.id, spaceId: space.id } : {}, { index: Math.floor(r[3] * 4) }]
      return c.cmd(name, pick(payloads, r[1]))
    },
    async restart() {
      c.did.push(['restart', null])
      await timed(session.t.waitIdle(), 15000)
      await sleep(600)
      const before = await session.state()
      if (!before) return 'no state before restart'
      await endSegment(session)
      const q = await session.quit()
      if (!q.done) record({ kind: 'quit', key: 'quit-hang', severity: 2, surface: 'quit', summary: `quit did not finish within 15 s (forced after ${q.ms} ms)` }, ctx)
      checkStateFile(profile).forEach((f) => record(f, ctx))
      try {
        session = await new Session(profile, ctx, guard).start()
      } catch (err) {
        // the app did not come up again on its profile: a finding, then one more launch a moment later, so the run
        // goes on (the restart below is still checked)
        record({ kind: 'restart', key: 'relaunch', severity: 2, surface: 'session restore', summary: `the app did not start again after a quit: ${String(err?.message ?? err).split('\n')[0].slice(0, 100)}` }, ctx)
        await sleep(5000)
        session = await new Session(profile, ctx, guard).start()
      }
      stats.restarts++
      const after = await session.state()
      if (!after) return 'no state after restart'
      const a = snapshot(before)
      const b = snapshot(after)
      const d = diffSnap(a, b)
      if (d.spaces) record({ kind: 'restore', key: 'spaces', severity: 1, surface: 'session restore', summary: `spaces differ after restart (${d.spaces.missing.length} missing, ${d.spaces.extra.length} extra)`, detail: d.spaces }, ctx)
      if (d.items) {
        const sections = (l) => [...new Set(l.map((x) => x.split('|')[1] + '/' + x.split('|')[2]))].sort().join(',')
        const key = 'items:' + sections(d.items.missing) + '>' + sections(d.items.extra)
        record({ kind: 'restore', key, severity: 1, surface: 'session restore', summary: `sidebar items differ after restart (${d.items.missing.length} lost or changed: ${sections(d.items.missing) || 'none'}; ${d.items.extra.length} new or changed: ${sections(d.items.extra) || 'none'})`, detail: d.items }, ctx)
      }
      // with no regular window open at the quit (only private or blank ones, or none, as macOS allows) the launch opens one
      if (Math.max(1, a.regularWindows) !== b.regularWindows) record({ kind: 'restore', key: 'windows', severity: 3, surface: 'session restore', summary: `${a.regularWindows} regular window(s) before restart, ${b.regularWindows} after`, detail: { before: a.regularWindows, after: b.regularWindows } }, ctx)
      return 'restarted'
    }
  }

  let stepIndex = 0
  while (true) {
    if (fixedSteps ? stepIndex >= fixedSteps.length : stats.executed >= ACTIONS) break
    if (Date.now() > deadline) {
      console.log('  time limit reached; stopping this run')
      break
    }
    let step
    if (fixedSteps) step = fixedSteps[stepIndex]
    else if (!restartForced && stats.executed === half && ACTIONS >= 20) {
      step = { kind: 'restart', r: [0, 0, 0, 0] }
      restartForced = true
    } else step = draw()
    stepIndex++
    const action = byKind.get(step.kind)
    if (!action) continue
    // a crashed app: record it, start the same profile again and carry on
    if (session.exited) {
      record({ kind: 'app-exit', key: 'exit', severity: 1, surface: 'app', summary: `the app process exited unexpectedly (${session.exited.signal ? 'signal ' + session.exited.signal : 'code ' + session.exited.code})`, detail: session.exited }, ctx)
      session = await new Session(profile, ctx, guard).start()
    }
    const s = await session.state()
    if (!s) {
      // one finding for each stretch the app gives no state, however many turns the stretch lasts
      if (noState === 0) record({ kind: 'hang', key: 'getState', severity: 2, surface: 'app', summary: 'the main process did not answer for 10 s' }, ctx)
      // an app that went away without saying (a restart that ran past its time) or stays stuck: started again, so the
      // run neither spins on a dead app nor ends early
      let proc = null
      try {
        proc = session.t.app.process()
      } catch {
        // the app's handle is gone with it (a launch that failed): nothing to stop
      }
      const gone = !proc || proc.exitCode !== null || proc.signalCode !== null
      if (gone || ++noState >= 3) {
        if (!gone) proc.kill('SIGKILL')
        noState = 0
        // an app that cannot be kept running ends this seed with one finding, never a loop of launches or states
        let started = null
        if (++lost <= 3) started = await new Session(profile, ctx, guard).start().catch((err) => ({ err }))
        if (!started || started.err) {
          record({ kind: 'hang', key: 'app-lost', severity: 2, surface: 'app', summary: started?.err ? `the app did not start again after it went away: ${String(started.err?.message ?? started.err).split('\n')[0].slice(0, 100)}` : 'the app went away or stopped answering more than 3 times; this seed ended early' }, ctx)
          break
        }
        session = started
      } else await sleep(1000)
      continue
    }
    noState = 0
    c.s = s
    c.v = view(s)
    c.did = []
    if (stats.executed % 10 === 0) await session.leaveAnswers()
    const entry = { kind: step.kind, r: step.r.map((x) => Math.round(x * 1e6) / 1e6) }
    ctx.steps.push(entry)
    const t0 = Date.now()
    // a restart quits (up to 15 s) and starts the app again (twice at most, each up to 60 s): it gets that long, so it never
    // goes on in the background after the next action started
    const res = await timed(action[2](c, step.r, s), step.kind === 'restart' ? 180000 : 20000)
    const ms = Date.now() - t0
    if (res.v === SKIP) {
      stats.skipped++
      entry.skipped = true
      continue
    }
    stats.executed++
    session.actions++
    if (session.actions === 25) session.metricsStart = { ...(await session.metrics()), at: 25 }
    stats.byKind[step.kind] = (stats.byKind[step.kind] ?? 0) + 1
    entry.did = c.did.map(([n, p]) => (p && typeof p === 'object' ? n + ' ' + normalize(JSON.stringify(p)).slice(0, 120) : n))
    entry.ms = ms
    const label = c.did[0]?.[0] ?? step.kind
    if (res.timeout) record({ kind: 'hang', key: 'action:' + label, severity: 2, surface: surfaceOf(step.kind), summary: `${label} did not return within ${step.kind === 'restart' ? 180 : 20} s` }, ctx)
    else if (res.e) {
      const msg = String(res.e?.message ?? res.e)
      if (/Target page, context or browser has been closed|has been closed|Process exited/i.test(msg) && session.exited) {
        /* the exit is recorded at the next step */
      } else if (/TypeError|ReferenceError|RangeError|Cannot read prop|is not a function|undefined is not|null is not/.test(msg)) {
        const top = msg.split('\n').find((l) => /^\s*at /.test(l)) ?? ''
        record({ kind: 'command-throws', key: label + '|' + normalize(msg.split('\n')[0]) + '|' + normalize(top), severity: step.kind === 'registry' ? 3 : 2, surface: surfaceOf(label), summary: `${label} throws: ${normalize(msg.split('\n')[0]).replace(/^Error: /, '').slice(0, 160)}`, detail: { message: normalize(msg).slice(0, 600) } }, ctx)
      } else entry.error = normalize(msg.split('\n')[0]).slice(0, 160)
    } else if (label === 'eval' && res.v === null && ms >= 4900) {
      // the hook gives up on a page script after 5 s: a page held by its own alert, not a slow app
      entry.note = 'page script held'
    } else if (step.kind !== 'restart' && ms > SLOW_ACTION_MS) record({ kind: 'slow', key: label, severity: 3, surface: surfaceOf(label), summary: `${label} took ${(ms / 1000).toFixed(1)} s (over 3 s)`, detail: { ms } }, ctx)
    if (step.kind !== 'restart' && !session.exited) {
      const t1 = Date.now()
      const idle = await timed(session.t.app.evaluate(() => globalThis.__swyr.waitIdle()), 15000)
      const idleMs = Date.now() - t1
      entry.idleMs = idleMs
      if (idle.timeout || idleMs > SLOW_IDLE_MS) record({ kind: 'idle', key: label, severity: 2, surface: surfaceOf(label), summary: `the app did not settle within 10 s after ${label}`, detail: { idleMs } }, ctx)
    }
    stats.slowest.push([ms, label])
    stats.slowest.sort((a, b) => b[0] - a[0])
    stats.slowest.length = Math.min(stats.slowest.length, 8)
    if (session.exited) continue
    for (const e of await session.drainErrors()) {
      const surface = e.url !== undefined ? surfaceOfUrl(e.url) : 'main process'
      const sev = e.kind === 'renderer-gone' ? (/^swyr:\/\/(shell|overlay)/.test(e.url ?? '') ? 1 : 2) : e.kind === 'renderer-console' ? 3 : 2
      const frame = topFrame(e.stack) || normalize(e.message).slice(0, 80)
      const key =
        e.kind === 'renderer-console'
          ? normalize(e.message).slice(0, 120)
          : e.kind === 'renderer-gone' || e.kind === 'child-gone' || e.kind === 'unresponsive'
            ? surface + '|' + e.name
            : frame + '|' + normalize(e.message).slice(0, 60)
      const where = e.kind === 'renderer-console' ? `in ${surface}` : `after ${label}`
      record({ kind: e.kind, key, severity: sev, surface, summary: `${e.kind} ${where}: ${normalize(e.message).slice(0, 160)}`, detail: { name: e.name, message: normalize(e.message), frame, surface } }, ctx)
    }
    const s2 = await session.state()
    // an invariant counts when it starts to fail, not again for every action while it stays failed
    if (s2) {
      const now = invariants(s2)
      const prev = ctx.failing ?? new Set()
      for (const f of now) if (!prev.has(f.key)) record({ ...f, summary: `${f.summary} (after ${label})` }, ctx)
      ctx.failing = new Set(now.map((f) => f.key))
    }
    for (const f of checkStateFile(profile)) record(f, ctx)
    if (guard && guard.result.violations.length > focusSeen) {
      const v = guard.result.violations.slice(focusSeen)
      focusSeen = guard.result.violations.length
      for (const x of v) record({ kind: 'focus', key: x.kind, severity: 2, surface: 'test mode', summary: `a test-mode app ${x.kind === 'frontmost' ? 'became the frontmost app' : x.kind === 'window' ? 'showed a window on screen' : x.kind} after ${label}`, detail: { detail: String(x.detail).slice(0, 200) } }, ctx)
    }
    if (!fixedSteps && stats.executed % 50 === 0) console.log(`  seed ${seed}: ${stats.executed} actions, ${stats.skipped} skipped, ${findings.size} distinct findings`)
  }
  if (!session.exited) {
    await endSegment(session)
    const q = await session.quit()
    if (!q.done) record({ kind: 'quit', key: 'quit-hang', severity: 2, surface: 'quit', summary: `quit did not finish within 15 s (forced after ${q.ms} ms)` }, ctx)
  }
  return stats
}

function profileDir(tag) {
  if (!PROFILES) return tmpDir(`swyr-monkey-${tag}-`)
  fs.mkdirSync(PROFILES, { recursive: true })
  return fs.mkdtempSync(path.join(PROFILES, `${tag}-`))
}

/** run a saved action list on a fresh profile; returns the finding ids it saw */
async function replay(evidence, { full = false, fx, guard }) {
  const steps = full ? evidence.prefix : evidence.lastActions
  const ctx = { seed: evidence.seed, steps: [], replay: true, seen: new Set() }
  const prev = current
  current = ctx
  try {
    await runSteps({ seed: evidence.seed ?? 1, profile: profileDir(`replay-${evidence.id}`), ctx, guard, fx, fixedSteps: steps })
  } catch (err) {
    console.log(`  replay of ${evidence.id} stopped: ${String(err?.message ?? err).split('\n')[0]}`)
  } finally {
    current = prev
  }
  return ctx.seen
}

function writeOutputs(runs, extra) {
  fs.mkdirSync(EVID, { recursive: true })
  const list = [...findings.values()].sort((a, b) => a.severity - b.severity || b.count - a.count)
  const clean = (x) => String(x).replace(/[\t\n\r]+/g, ' ')
  const rows = ['id\tseverity\tsurface\tsummary\tevidence']
  for (const f of list) {
    const tag = `seen ${f.count}x in seed${f.seeds.length > 1 ? 's' : ''} ${f.seeds.join(',')}${f.replay ? '; ' + f.replay : ''}`
    rows.push([f.id, f.severity, f.surface, `${f.summary} (${tag})`, f.evidence].map(clean).join('\t'))
  }
  fs.writeFileSync(path.join(OUT, 'monkey.tsv'), rows.join('\n') + '\n')
  const bySeverity = {}
  for (const f of list) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1
  fs.writeFileSync(path.join(EVID, 'summary.json'), JSON.stringify({ generated: new Date().toISOString(), runs, bySeverity, findings: list, ...extra }, null, 2) + '\n')
}

// ---------- main
ensureBuilt()
const fx = await startFixtures()
fx.paths = FIXTURE_PATHS
const guard = process.platform === 'darwin' ? startFocusGuard('monkey', { write: false, quiet: true }) : null
const hardStop = setTimeout(() => {
  console.log('monkey: overall time limit reached; exiting')
  process.exit(3)
}, (LIMIT_MIN + 30) * 60000)
hardStop.unref()

if (REPLAY_FILE) {
  const evidence = JSON.parse(fs.readFileSync(REPLAY_FILE, 'utf8'))
  const seen = await replay(evidence, { full: flag('full'), fx, guard })
  const hit = seen.has(evidence.id)
  console.log(`replay ${evidence.id} (${flag('full') ? 'full prefix, ' + evidence.prefix.length : 'last ' + evidence.lastActions.length} actions): ${hit ? 'reproduced' : 'not reproduced'}; seen: ${[...seen].join(' ') || 'nothing'}`)
  guard?.stop()
  fx.close()
  process.exit(hit ? 0 : 1)
}

fs.mkdirSync(OUT, { recursive: true })
if (!flag('fresh') && fs.existsSync(path.join(EVID, 'summary.json'))) {
  try {
    const old = JSON.parse(fs.readFileSync(path.join(EVID, 'summary.json'), 'utf8'))
    for (const f of old.findings ?? []) findings.set(f.id, f)
  } catch {
    /* start over */
  }
}

const runs = []
for (const seed of SEEDS) {
  console.log(`monkey: seed ${seed}, ${ACTIONS} actions`)
  const ctx = { seed, steps: [] }
  current = ctx
  const t0 = Date.now()
  let stats
  try {
    stats = await runSteps({ seed, profile: profileDir(`seed${seed}`), ctx, guard, fx })
  } catch (err) {
    console.log(`  run for seed ${seed} stopped: ${String(err?.stack ?? err).split('\n').slice(0, 3).join(' | ')}`)
    record({ kind: 'harness', key: 'run-stopped', severity: 4, surface: 'harness', summary: `the soak for one seed stopped early: ${normalize(String(err?.message ?? err).split('\n')[0]).slice(0, 120)}`, noReplay: true }, ctx)
    stats = { stopped: String(err?.message ?? err).split('\n')[0] }
  }
  runs.push({ seed, actions: ACTIONS, ms: Date.now() - t0, steps: ctx.steps.length, commands: ctx.commands, ...stats })
  writeOutputs(runs, {})
}

// replay each distinct finding of this run once: last 25 actions first, then the whole prefix from the seed
let replayed = 0
for (const f of [...findings.values()].sort((a, b) => a.severity - b.severity)) {
  if (f.replay || replayed >= REPLAYS) continue
  const evidence = JSON.parse(fs.readFileSync(f.evidence, 'utf8'))
  replayed++
  console.log(`monkey: replaying ${f.id} (${f.summary.slice(0, 80)})`)
  let seen = await replay(evidence, { fx, guard })
  if (seen.has(f.id)) f.replay = 'reproducible (last 25 actions)'
  else if (evidence.prefix.length <= 1200) {
    seen = await replay(evidence, { full: true, fx, guard })
    f.replay = seen.has(f.id) ? `reproducible (replay of all ${evidence.prefix.length} steps from the seed)` : 'flaky (did not repeat on replay)'
  } else f.replay = 'flaky (did not repeat in the last 25 actions)'
  writeOutputs(runs, {})
}
for (const f of findings.values()) if (!f.replay) f.replay = 'not replayed (replay budget)'
const focus = guard?.stop()
writeOutputs(runs, { focusGuard: focus ? { samples: focus.samples, violations: focus.violations.length } : null })
fx.close()
const total = runs.reduce((a, r) => a + (r.executed ?? 0), 0)
console.log(`monkey: ${total} actions over ${runs.length} seed(s); ${findings.size} distinct findings; ${path.join(OUT, 'monkey.tsv')}`)
process.exit(0)
