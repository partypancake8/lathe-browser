// A quit the watchdog ends (BUGS.md rows 1140 to 1142). Hidden launches with temporary profiles, local pages on
// 127.0.0.1 only, a local test extension (tests/fixtures/ext-misc/full) and a local native host in a temp folder
// (SWYR_NATIVE_HOST_DIRS: the real host folders are never searched).
// How the quit is made to run to the watchdog, from the test side only: the test wraps the app's own event emitter in
// the main process so the quit's will-quit never reaches swyr and the quit is held (its default prevented), as when
// something keeps a quit from finishing; the watchdog (QUIT_WATCHDOG_MS) then ends the process with code 0.
//   Q0  the test's hold works: the watchdog ends the process with code 0; the forced exit prints no error
//   Q1  history: the address a page moved to in place before the quit, not written yet, is in history at the next
//       launch (the forced exit writes history as will-quit does). History is also written at every before-quit, which
//       leaves next to nothing for the last write: the test takes that one listener away first
//   Q2  a download cut off while its save panel waits leaves no hidden partial file after the forced exit
//   Q3  a Save Page As stage folder that could not be removed as its page closed (the test keeps it busy for 2.5 s,
//       as while a file in it is held) is gone after the forced exit
//   Q4  a native host an extension's worker holds open (one that never reads its input) is asked to stop (SIGTERM) and
//       gets its moment to end on its own before the forced exit, as at a normal quit (the process exit's SIGKILL of
//       every host group, which ran before too, gives it none); it is not left running
//   Q5  a cleanup step that throws (the test makes a download's state read throw) does not hold the exit: the process
//       still ends within the watchdog time plus 1 s, with code 0, and the later steps still run
//   Q6  a teardown in which one window's destroy throws still destroys the other windows, and the window left over
//       prints no error as the process exit closes it (its pages were already closed)
//   U   the cleanup runner and the teardown helper on their own: order, a throwing step, the time cap, the steps only
//       a normal quit runs, a watchdog whose cleanup throws still exits
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('quit30', 10)
const WATCHDOG_MS = 4000
const failures = []
async function part(name, fn) {
  console.log('quit30:', name)
  try {
    await fn()
    console.log('quit30: PASS', name)
  } catch (err) {
    console.log('quit30: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}
async function until(fn, pred, label, ms = 15000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (pred(last)) return last
    await sleep(150)
  }
  throw new Error('timeout waiting for ' + label + ': ' + JSON.stringify(last)?.slice(0, 300))
}

// ----------------------------------------------------------------------------------------------- folders, host
const work = tmpDir('swyr-quit30-')
const hostDir = path.join(work, 'hosts')
const pidDir = path.join(work, 'pids')
const saves = path.join(work, 'saves')
const downloads = path.join(work, 'downloads')
for (const d of [hostDir, pidDir, saves, downloads]) fs.mkdirSync(d)
process.env.SWYR_NATIVE_HOST_DIRS = hostDir
// a host that never reads its input (it does not notice swyr going away); on SIGTERM it does its own last work (it
// writes <pid>.term) and ends; on its own after 60 s, so a failed run leaves nothing behind
const hostFile = path.join(work, 'stubborn-host.mjs')
fs.writeFileSync(
  hostFile,
  `#!${process.execPath}
import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(pidDir)} + '/' + process.pid + '.host', '')
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(pidDir)} + '/' + process.pid + '.term', '')
  process.exit(0)
})
setInterval(() => {}, 1000)
setTimeout(() => process.exit(0), 60000)
`,
  { mode: 0o755 }
)
const HOST = 'org.swyr.quit30_host'
const hostPids = () =>
  fs
    .readdirSync(pidDir)
    .filter((f) => f.endsWith('.host'))
    .map((f) => Number(f.split('.')[0]))
/** whether a host this run started is still running (checked against the host script, never a reused pid) */
const alive = (pid) => {
  if (!(pid > 0)) return false
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes(work)
  } catch {
    return false
  }
}
const stopHost = (pid) => {
  if (alive(pid)) process.kill(pid, 'SIGKILL')
}
const hidden = () => fs.readdirSync(downloads).filter((f) => f.startsWith('.swyr-saving-'))
const stages = () => fs.readdirSync(saves).filter((n) => n.startsWith('.swyr-saving-'))

// ----------------------------------------------------------------------------------------------- local pages
const server = http.createServer((req, res) => {
  const url = req.url || '/'
  // a download the server could resume (ranges, a validator) whose connection is cut halfway, every time
  if (url.startsWith('/cut/')) {
    const head = { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="cut30.bin"', 'accept-ranges': 'bytes', etag: '"quit30-cut"', 'last-modified': 'Mon, 01 Jun 2026 00:00:00 GMT', 'cache-control': 'no-store' }
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? '')
    if (range) res.writeHead(206, { ...head, 'content-range': `bytes ${range[1]}-1999999/2000000`, 'content-length': String(2000000 - Number(range[1])) })
    else res.writeHead(200, { ...head, 'content-length': '2000000' })
    let sent = 0
    const tick = setInterval(() => {
      if (sent++ < 4) return void res.write(Buffer.alloc(32 * 1024, 7))
      clearInterval(tick)
      res.destroy()
    }, 150)
    return
  }
  // an image that never comes: a Save Page As of this page stays at work (its stage folder exists) until the quit
  if (url.startsWith('/never')) return
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  if (url.startsWith('/moving')) {
    // a page that keeps moving its address in place (a player's position, a map): one history entry, replaced
    return res.end(`<!doctype html><title>moving</title><p>moving<script>let n = 0; setInterval(() => history.replaceState(null, '', '#at' + ++n), 100)</script>`)
  }
  if (url.startsWith('/slow-save')) return res.end(`<!doctype html><title>slow save</title><p>slow save page</p><img src="/never.png">`)
  const name = url.replace(/[^a-z0-9]/gi, '') || 'page'
  res.end(`<!doctype html><title>${name}</title><p>${name}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const A = (p) => `http://127.0.0.1:${server.address().port}${p}`

// ----------------------------------------------------------------------------------------------- helpers
const ev = (t, fn, arg) => t.app.evaluate(fn, arg)
async function open(t, url, title, { loaded = true } = {}) {
  const id = await t.dispatch('tab.new', { url })
  await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === title && (!loaded || !s.windows[0].tabs[id]?.loading), 'page ' + title)
  return id
}
const wcIdOf = (t, prefix) => ev(t, ({ webContents }, p) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.id ?? null, prefix)

/** what the app prints, line by line (test marks on its output, swyr's own warnings on its error output) */
function collect(t) {
  const lines = []
  for (const [name, stream] of [['out', t.app.process().stdout], ['err', t.app.process().stderr]]) {
    let rest = ''
    stream?.on('data', (d) => {
      const parts = (rest + d).split('\n')
      rest = parts.pop()
      for (const l of parts) lines.push({ at: Date.now(), stream: name, line: l })
    })
  }
  return lines
}

/**
 * the test side holds the quit: the main process's app.emit is wrapped so a will-quit never reaches swyr's listeners
 * and the quit is called off there (its default prevented); the watchdog has to end the process. Every before-quit
 * still reaches swyr, and the time each one's listeners finished is printed.
 */
const holdQuit = (t) =>
  ev(t, ({ app }) => {
    const emit = app.emit
    app.emit = function (name, ...args) {
      if (name === 'will-quit') {
        args[0]?.preventDefault?.()
        process.stdout.write(`quit30 will-quit held ${Date.now()}\n`)
        return true
      }
      const r = emit.call(this, name, ...args)
      if (name === 'before-quit') process.stdout.write(`quit30 before-quit done ${Date.now()}\n`)
      return r
    }
    return true
  })

/** the test quits the app (held as above) and waits for its end: how long it took from the quit request, and how */
async function quitAndWait(t, lines, hostPid = 0) {
  const t0 = Date.now()
  await ev(t, ({ app }) => void setTimeout(() => app.quit(), 0)).catch(() => undefined)
  let hostGone = null
  let ended = null
  while (Date.now() - t0 < 14000) {
    if (t.exit !== null && ended === null) ended = Date.now()
    if (hostPid && hostGone === null && !alive(hostPid)) hostGone = Date.now()
    if (ended !== null && (!hostPid || hostGone !== null || Date.now() - ended > 1500)) break
    await sleep(50)
  }
  await sleep(300) // the last of its output
  const marks = (re) => lines.filter((l) => re.test(l.line)).map((l) => Number(/(\d{13})/.exec(l.line)?.[1] ?? l.at))
  return { ms: (ended ?? Date.now()) - t0, t0, ended, hostGone, exit: t.exit, firstBeforeQuit: marks(/^quit30 before-quit done/)[0], lastBeforeQuit: marks(/^quit30 before-quit done/).at(-1), held: marks(/^quit30 will-quit held/)[0] }
}

/** the local test extension with nativeMessaging: its worker opens a port to the host; the host's pid */
async function startHost(t) {
  const s = await t.state()
  const prof = s.profiles.find((p) => !p.incognito)
  const part = prof.partition || `persist:profile-${prof.id}`
  const ext = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-misc/full') })
  assert.match(ext?.id ?? '', /^[a-p]{32}$/, 'the test extension loaded: ' + JSON.stringify(ext))
  fs.writeFileSync(path.join(hostDir, `${HOST}.json`), JSON.stringify({ name: HOST, description: 'test host', path: hostFile, type: 'stdio', allowed_origins: [`chrome-extension://${ext.id}/`] }))
  // a hidden page of the extension asks its worker to connect; the worker holds the port, the page goes again
  const before = hostPids()
  const r = await ev(
    t,
    async ({ session, BrowserWindow }, [p, id, host]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      try {
        await w.loadURL(`chrome-extension://${id}/driver.html`)
        const run = (step, args) => w.webContents.executeJavaScript(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'run', step, args })})`, true)
        const t0 = Date.now()
        let hello = false
        while (!hello && Date.now() - t0 < 15000) {
          hello = await run('hello', {}).catch(() => false)
          if (!hello) await new Promise((r) => setTimeout(r, 250))
        }
        return hello ? await run('connect', { key: 'q', host }) : 'the worker never answered'
      } finally {
        w.destroy()
      }
    },
    [part, ext.id, HOST]
  )
  assert.equal(r, true, 'the worker connected: ' + JSON.stringify(r))
  const pid = (await until(() => hostPids().filter((p) => !before.includes(p)), (l) => l.length === 1, 'the host started'))[0]
  assert.ok(alive(pid), 'the host runs')
  return pid
}

/** a download from the page cut off while its save panel waits (held): its hidden partial file, and the page's wc id */
async function cutDownload(t, name) {
  await t.dispatch('settings.set', { downloadDirectory: downloads, askDownloadLocation: true })
  await open(t, A('/dlpage'), 'dlpage')
  const wc = await wcIdOf(t, A('/dlpage'))
  await ev(t, (_e, x) => globalThis.__swyr.savePanels?.(x) ?? null, true)
  const n0 = (await t.state()).downloads.length
  const before = hidden()
  await ev(t, ({ webContents }, [id, x]) => void webContents.fromId(id).downloadURL(x), [wc, A('/cut/' + name)])
  await t.waitFor((s) => s.downloads.length > n0 && s.downloads[0].state === 'interrupted', 'the stopped download', 30000)
  const mine = hidden().filter((f) => !before.includes(f))
  assert.equal(mine.length, 1, 'its hidden part while it can be resumed: ' + JSON.stringify(fs.readdirSync(downloads)))
  return { file: mine[0], wc }
}

// ================================================================== launch 1: Q1 to Q4, one quit the watchdog ends
const profile1 = path.join(work, 'profile1')
const hostPidsToStop = []
let r1 = null
let lines1 = []
const facts1 = {}
{
  const t = await launch({ userData: profile1 })
  try {
    lines1 = collect(t)
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    const W = (await t.state()).windows[0].id
    // Q4: the host, held by the extension's worker
    facts1.host = await startHost(t)
    hostPidsToStop.push(facts1.host)
    // Q2: a cut download waiting for its save panel
    facts1.hidden = (await cutDownload(t, 'one')).file
    // Q3: a Save Page As still at work
    await open(t, A('/slow-save'), 'slow save', { loaded: false }) // its image never comes
    await sleep(800)
    await ev(t, (_e, [w, target]) => void globalThis.__swyr.dispatchIn(w, 'page.saveAs', { path: target }).catch(() => undefined), [W, path.join(saves, 'slow.html')])
    facts1.stages = await until(() => stages(), (l) => l.length === 1, 'the stage folder', 10000).catch(() => stages())
    // Q1: a page moving its address in place, written once before the quit
    await open(t, A('/moving'), 'moving')
    await sleep(1500)
    // history is written at every before-quit too, which leaves next to nothing for the last write to catch: the test
    // takes that one listener away (found by its body), so the page's latest address waits for the quit's last write
    facts1.historyBeforeQuit = await ev(t, ({ app }) => {
      const mine = app.listeners('before-quit').filter((f) => /^\(\)\s*=>\s*this\.flush\(\)$/.test(String(f)))
      for (const f of mine) app.removeListener('before-quit', f)
      return mine.length
    })
    // the save's own end (its page closes at the quit) removes its stage folder too, unless the engine still holds a
    // file in it then: for the next 2.5 s the stage folder cannot be removed (as while a file in it is held), so only
    // the quit's last work can remove it
    facts1.stageHeld = await ev(
      t,
      (_e, dir) => {
        const fs = process.getBuiltinModule('node:fs')
        const rm = fs.rmSync
        const until = Date.now() + 2500
        fs.rmSync = function (p, ...rest) {
          if (Date.now() < until && typeof p === 'string' && p.startsWith(dir + '/')) {
            const err = new Error('EBUSY: resource busy or locked, rmdir ' + p)
            err.code = 'EBUSY'
            throw err
          }
          return rm.call(this, p, ...rest)
        }
        return true
      },
      saves
    )
    await holdQuit(t)
    r1 = await quitAndWait(t, lines1, facts1.host)
    facts1.hostAliveAfter = alive(facts1.host)
    await sleep(1200)
    facts1.hostAliveLater = alive(facts1.host)
    facts1.hostTermed = fs.existsSync(path.join(pidDir, `${facts1.host}.term`))
    facts1.hiddenAfter = hidden()
    facts1.stagesAfter = stages()
  } finally {
    await t.close({ keepProfile: true }).catch((e) => console.log('quit30: launch 1 close:', String(e?.message ?? e)))
  }
  fs.writeFileSync(path.join(work, 'launch1.log'), lines1.map((l) => `${l.at} ${l.stream} ${l.line}`).join('\n'))
  console.log('quit30: launch 1', JSON.stringify({ r1, facts1 }))
  console.log(
    lines1
      .filter((l) => /^\[swyr\]|^quit30 |Error|^\s+at /.test(l.line))
      .map((l) => `   | ${l.stream} ${l.line}`)
      .slice(0, 60)
      .join('\n')
  )
}

await part('Q0 the test held the quit and the watchdog ended it with code 0', async () => {
  assert.ok(r1, 'launch 1 quit')
  assert.ok(r1.held, 'the held will-quit came: ' + JSON.stringify(r1))
  assert.deepEqual(r1.exit, { code: 0, signal: null })
  assert.ok(r1.ms < WATCHDOG_MS + 3000, `ended in ${r1.ms} ms`)
  assert.ok(lines1.some((l) => l.line.includes('[swyr] quit did not finish in time; exiting')), 'the watchdog ended it')
})

await part('Q0e the forced exit prints no error from a window listener', async () => {
  const errs = lines1.filter((l) => l.stream === 'err' && /Error|TypeError|Object has been destroyed|^\s+at /.test(l.line) && !/^\[swyr\] quit cleanup/.test(l.line))
  assert.deepEqual(
    errs.map((l) => l.line),
    [],
    'error output at the quit'
  )
})

await part('Q1 an address a page moved to before the quit, not written yet, is in history at the next launch', async () => {
  assert.equal(facts1.historyBeforeQuit, 1, 'the test found history\'s before-quit write')
  const relaunched = Date.now()
  const t = await launch({ userData: profile1 })
  try {
    await t.waitFor((s) => s.windows?.length >= 1, 'window')
    const got = (await t.dispatch('history.query', { query: '/moving', limit: 20, dedupe: false })) ?? []
    // (the page shown again at this launch adds visits of its own: only those of the first launch count)
    const mine = got.filter((v) => v.url.startsWith(A('/moving#')) && v.visitedAt < relaunched)
    console.log('quit30: Q1', JSON.stringify({ mine, quitAsked: r1?.t0, firstBeforeQuit: r1?.firstBeforeQuit }))
    assert.equal(mine.length, 1, 'one entry for the page as it moved: ' + JSON.stringify(got))
    // the page moved its address every 100 ms until the quit closed it; written only when history was written last
    // (800 ms after its first move, on its own), the entry is about a second older than the quit
    assert.ok(mine[0].visitedAt > r1.t0 - 300, `the entry is as of ${r1.t0 - mine[0].visitedAt} ms before the quit`)
  } finally {
    await t.close().catch(() => undefined)
  }
})

await part('Q2 a cut download\'s hidden partial file is gone after the forced exit', async () => {
  assert.ok(facts1.hidden, 'there was a hidden partial file while swyr ran')
  assert.deepEqual(facts1.hiddenAfter, [], 'hidden files left in the downloads folder')
})

await part('Q3 a Save Page As stage folder is gone after the forced exit', async () => {
  assert.equal(facts1.stages?.length, 1, 'the save made a stage folder: ' + JSON.stringify(facts1.stages))
  assert.deepEqual(facts1.stagesAfter, [], 'stage folders left')
})

await part('Q4 a native host still running at the forced exit gets SIGTERM and ends on its own', async () => {
  assert.ok(facts1.host, 'the host started')
  assert.equal(facts1.hostTermed, true, `the host (pid ${facts1.host}) was never asked to stop: only killed`)
  assert.equal(facts1.hostAliveLater, false, `the host (pid ${facts1.host}) runs on after swyr ended`)
})

// ================================================================== launch 2: Q5, a cleanup step throws
{
  const profile2 = path.join(work, 'profile2')
  let r2 = null
  let lines2 = []
  const facts2 = {}
  const t = await launch({ userData: profile2 })
  try {
    lines2 = collect(t)
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    // the download step reads each waiting download's state: the test makes that read throw for its download
    const s = await t.state()
    const prof = s.profiles.find((p) => !p.incognito)
    const part = prof.partition || `persist:profile-${prof.id}`
    await ev(t, ({ session }, p) => {
      session.fromPartition(p).once('will-download', (_e, item) => (globalThis.__quit30Item = item))
    }, part)
    facts2.hidden = (await cutDownload(t, 'two')).file
    facts2.host = await startHost(t)
    hostPidsToStop.push(facts2.host)
    const armed = await ev(t, () => {
      const item = globalThis.__quit30Item
      if (!item) return false
      item.getState = () => {
        throw new Error('quit30 a cleanup step throws')
      }
      return true
    })
    assert.equal(armed, true, 'the test reached the download')
    await holdQuit(t)
    r2 = await quitAndWait(t, lines2, facts2.host)
    await sleep(1200)
    facts2.hostAliveLater = alive(facts2.host)
  } finally {
    await t.close().catch((e) => console.log('quit30: launch 2 close:', String(e?.message ?? e)))
  }
  fs.writeFileSync(path.join(work, 'launch2.log'), lines2.map((l) => `${l.at} ${l.stream} ${l.line}`).join('\n'))
  console.log('quit30: launch 2', JSON.stringify({ r2, facts2 }))
  console.log(
    lines2
      .filter((l) => /^\[swyr\]|^quit30 /.test(l.line))
      .map((l) => `   | ${l.stream} ${l.line}`)
      .join('\n')
  )
  await part('Q5 a cleanup step that throws does not hold the exit, and the later steps still run', async () => {
    assert.ok(r2?.firstBeforeQuit, 'the quit started')
    assert.deepEqual(r2.exit, { code: 0, signal: null })
    const end = r2.ended
    assert.ok(end - r2.firstBeforeQuit < WATCHDOG_MS + 1000 + 300, `ended ${end - r2.firstBeforeQuit} ms after the quit started`)
    assert.ok(lines2.some((l) => /\[swyr\] quit cleanup step downloads failed: quit30 a cleanup step throws/.test(l.line)), 'the throwing step was logged')
    assert.equal(facts2.hostAliveLater, false, `the host (pid ${facts2.host}) runs on: the steps after the throwing one did not run`)
  })
}

// ================================================================== launch 3: Q6, one window's destroy throws
{
  const profile3 = path.join(work, 'profile3')
  let r3 = null
  let lines3 = []
  let ids = null
  const t = await launch({ userData: profile3 })
  try {
    lines3 = collect(t)
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('window.new', {})
    await t.dispatch('window.new', {})
    await t.waitFor((s) => s.windows?.length === 3, 'three windows')
    // every window refuses its close (the teardown has to destroy them); the first one's destroy throws; the others
    // say when they are gone
    ids = await ev(t, ({ BaseWindow }) => {
      const wins = BaseWindow.getAllWindows().filter((w) => !w.isDestroyed())
      wins.forEach((w, i) => {
        w.on('close', (e) => e.preventDefault())
        if (i === 0) {
          w.destroy = () => {
            throw new Error('quit30 a window cannot be destroyed')
          }
        } else w.once('closed', () => process.stdout.write(`quit30 closed ${i} ${Date.now()}\n`))
      })
      return wins.map((_w, i) => i)
    })
    r3 = await quitAndWait(t, lines3)
  } finally {
    await t.close().catch((e) => console.log('quit30: launch 3 close:', String(e?.message ?? e)))
  }
  fs.writeFileSync(path.join(work, 'launch3.log'), lines3.map((l) => `${l.at} ${l.stream} ${l.line}`).join('\n'))
  console.log('quit30: launch 3', JSON.stringify({ r3, ids }))
  console.log(
    lines3
      .filter((l) => /^\[swyr\]|^quit30 |Error|^\s+at /.test(l.line))
      .map((l) => `   | ${l.stream} ${l.line}`)
      .join('\n')
  )
  await part('Q6 one window whose destroy throws does not keep the other windows open', async () => {
    assert.equal(ids?.length, 3, 'three windows')
    assert.deepEqual(r3?.exit, { code: 0, signal: null })
    // destroyed by the teardown, right after the windows refused to close: not by the process exit 4 s later
    const closed = lines3.filter((l) => /^quit30 closed \d/.test(l.line)).map((l) => ({ i: Number(l.line.split(' ')[2]), after: Number(l.line.split(' ')[3]) - r3.t0 }))
    console.log('quit30: Q6', JSON.stringify(closed))
    assert.deepEqual(
      closed.filter((c) => c.after < 2000).map((c) => c.i).sort(),
      [1, 2],
      'the other windows were destroyed by the teardown: ' + JSON.stringify(closed)
    )
    const errs = lines3.filter((l) => l.stream === 'err' && /TypeError|Object has been destroyed/.test(l.line)).map((l) => l.line)
    assert.deepEqual(errs, [], 'errors from window listeners at the exit')
  })
}

// ================================================================== U: the cleanup runner and the teardown helper
await part('U the cleanup runner and the teardown helper on their own', async () => {
  const C = await import('../src/main/util/QuitCleanup.ts')
  const G = await import('../src/main/util/QuitGuard.ts')
  const ran = []
  const logs = []
  const step = (name, forced = true, fn) => ({ name, forced, run: fn ?? (() => ran.push(name)) })
  // order, a throwing step, the steps only a normal quit runs
  const steps = [
    step('a'),
    step('throws', true, () => {
      throw new Error('boom')
    }),
    step('normal only', false),
    step('b')
  ]
  assert.deepEqual(C.runQuitCleanup({ forced: true, steps, log: (m) => logs.push(m) }), ['a', 'b'])
  assert.deepEqual(ran, ['a', 'b'])
  assert.ok(logs.some((m) => m.includes('throws failed: boom')), JSON.stringify(logs))
  ran.length = 0
  assert.deepEqual(C.runQuitCleanup({ forced: false, steps }), ['a', 'normal only', 'b'])
  // the cap: past it no further step starts
  let clock = 0
  const slow = [step('first', true, () => (clock += 600)), step('second')]
  ran.length = 0
  assert.deepEqual(C.runQuitCleanup({ forced: true, steps: slow, now: () => clock, log: (m) => logs.push(m) }), ['first'])
  assert.ok(logs.some((m) => m.includes('second and later steps skipped')))
  assert.equal(C.FORCED_CLEANUP_MS, 500)
  // every step throws, and so does the log: nothing escapes
  const bad = [1, 2, 3].map((i) =>
    step('bad' + i, true, () => {
      throw new Error('x')
    })
  )
  assert.deepEqual(
    C.runQuitCleanup({
      forced: true,
      steps: bad,
      log: () => {
        throw new Error('log')
      }
    }),
    []
  )
  // the watchdog: its cleanup throws, the exit happens all the same
  const timers = []
  const exits = []
  const listeners = {}
  const app = { on: (ev, fn) => (listeners[ev] = fn), exit: (c) => exits.push(c), quit: () => undefined }
  G.installQuitGuard(app, {
    teardown: () => 0,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    forcedExit: () => {
      throw new Error('cleanup throws')
    },
    log: () => undefined
  })
  listeners['before-quit']({ preventDefault() {} })
  const wd = timers.find((x) => x.ms === 4000)
  assert.ok(wd, 'the watchdog is armed')
  wd.fn()
  assert.deepEqual(exits, [0], 'the forced exit happened')
  // the teardown helper: one item whose destroy throws, the rest destroyed
  const destroyed = []
  const item = (name, throws) => ({ isDestroyed: () => destroyed.includes(name), destroy: () => (throws ? (() => { throw new Error('no') })() : destroyed.push(name)) })
  const left = G.destroyEach([item('x', true), item('y'), item('z')], () => undefined)
  assert.equal(left, 3)
  assert.deepEqual(destroyed, ['y', 'z'])
})

for (const pid of hostPidsToStop) stopHost(pid)
server.closeAllConnections?.()
server.close()
if (failures.length) {
  console.log(`quit30: ${failures.length} part(s) failed: ${failures.join('; ')}`)
  process.exit(1)
}
console.log('quit30: all parts passed')
process.exit(0)
