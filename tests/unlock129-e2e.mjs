// An extension with a desktop app (a password manager) asks that app to show its unlock prompt when its popup opens.
// Hidden launches on temporary profiles, a stand-in extension (tests/fixtures/ext-unlock) and a stand-in native host
// in this run's temp folder; nothing here reaches a real app.
//   U1  a popup that opens on a sleeping or new worker asks for the prompt
//   U2  a popup that opens on a running, connected worker asks for the prompt
//   U3  a worker whose host ended goes idle and ends, as in Chrome, and the first popup asks for the prompt; one that
//       has work goes on and names the same browser as before
//   U4  a worker whose host ended goes on for as long as it waits for another host's answer, debugs a tab or waits for a
//       chrome.windows.remove call (the person is asked first), each of them open before the host ends, then ends; a call
//       left open by the extension before it was turned off and on counts no more; a second host that ends within 10
//       minutes lets the worker go after them; a host that cannot be started does not, for the worker after one that lost
//       its connection and rested, and for an extension that never had one; a worker woken after the 40 s has the
//       browser's identity
//   U5  with the library's method that swyr counts calls at gone, native messaging works and no worker is let go
// UNLOCK129_ONLY=U3,U4 runs only those parts.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { guardArgs, launch, repo, sleep, testElectron, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('unlock129', 25)
const only = (process.env.UNLOCK129_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('unlock129: PASS', id, label)
  } catch (err) {
    console.log('unlock129: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(id)
  }
}
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(50)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 600)})`)
}

const work = tmpDir('swyr-unlock129-')
const hostsDir = path.join(work, 'hosts')
fs.mkdirSync(hostsDir)
process.env.SWYR_NATIVE_HOST_DIRS = hostsDir
const EXT = path.join(repo, 'tests/fixtures/ext-unlock')
const NAME = 'swyr.unlock.host'
/** the extension's id, which follows from its folder */
const idOf = (dir) => [...createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
/** a stand-in host for the extension in `ext`, in place before a worker first asks for it: its program and what it notes */
function makeHost(name, ext) {
  const log = path.join(work, name + '.log')
  const host = path.join(work, name + '.mjs')
  fs.writeFileSync(log, '')
  fs.writeFileSync(
    host,
    `#!${process.execPath}
import fs from 'node:fs'
if (process.argv[2] === 'warm') process.exit(0)
const note = (what) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ at: Date.now(), pid: process.pid, what }) + '\\n')
note('started')
let buf = Buffer.alloc(0)
process.stdin.on('data', async (c) => {
  buf = Buffer.concat([buf, c])
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const n = buf.readUInt32LE(0)
    const m = JSON.parse(buf.subarray(4, 4 + n).toString())
    buf = buf.subarray(4 + n)
    note(m.type)
    if (m.type === 'slow') await new Promise((r) => setTimeout(r, 45000))
    const b = Buffer.from(JSON.stringify({ id: m.id, locked: true }))
    const h = Buffer.alloc(4)
    h.writeUInt32LE(b.length, 0)
    process.stdout.write(Buffer.concat([h, b]))
  }
})
process.stdin.on('end', () => { note('input closed'); process.exit(0) })
`,
    { mode: 0o755 }
  )
  execFileSync(host, ['warm'])
  fs.writeFileSync(path.join(hostsDir, name + '.json'), JSON.stringify({ name, description: 'test host', path: host, type: 'stdio', allowed_origins: [`chrome-extension://${idOf(ext)}/`] }))
  return { ext, host, log }
}
let copies = 0
/** a copy of the extension that asks for a host of its own */
function standIn() {
  const name = `${NAME}${++copies}`
  const ext = path.join(work, 'ext' + copies)
  fs.cpSync(EXT, ext, { recursive: true })
  const worker = path.join(ext, 'sw.js')
  const text = fs.readFileSync(worker, 'utf8')
  assert.ok(text.includes(`'${NAME}'`), 'the name of the host in the extension')
  fs.writeFileSync(worker, text.replace(`'${NAME}'`, `'${name}'`))
  return makeHost(name, ext)
}
const hostLog = makeHost(NAME, EXT).log
const lines = () =>
  fs
    .readFileSync(hostLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  await t.dispatch('tab.new', { url: 'swyr://newtab' }).catch(() => undefined)
  const { id } = await t.dispatch('extensions.loadUnpacked', { path: EXT, profileId: profile.id })
  assert.match(id ?? '', /^[a-p]{32}$/)

  const popup = () => ev(({ webContents }, u) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL() === u)?.id ?? null, `chrome-extension://${id}/popup.html`)
  const inPopup = async (js) => ev(({ webContents }, [wc, code]) => webContents.fromId(wc)?.executeJavaScript(code, true) ?? null, [await popup(), js])
  const workerLog = () => inPopup(`chrome.runtime.sendMessage({ name: 'log' })`)
  const openPopup = async () => {
    // left open by a part that failed
    if (await popup()) await closePopup()
    const at = Date.now()
    assert.equal(await t.dispatch('extensions.openPopup', { id }), true)
    await until(popup, Boolean, 'the popup')
    return at
  }
  const closePopup = async () => {
    await ev(({ webContents, BrowserWindow }, wc) => BrowserWindow.fromWebContents(webContents.fromId(wc))?.destroy(), await popup())
    await until(popup, (v) => v === null, 'the popup closed')
  }
  const prompts = (since) => lines().filter((l) => l.what === 'prompt' && l.at >= since)
  const running = () => ev(({ session }, [p, i]) => Object.values(session.fromPartition(p).serviceWorkers.getAllRunning()).filter((w) => w.scope.includes(i)).length, [partition, id])
  /** stops the worker the way the engine stops an idle one */
  const stopWorker = () =>
    ev(
      async ({ session, WebContentsView }, [p, i]) => {
        const ses = session.fromPartition(p)
        const v = new WebContentsView({ webPreferences: { session: ses, sandbox: true, javascript: false } })
        const d = v.webContents.debugger
        d.attach('1.3')
        try {
          await d.sendCommand('ServiceWorker.enable')
          const all = ses.serviceWorkers.getAllRunning()
          for (const k of Object.keys(all)) if (all[k].scope.includes(i)) await d.sendCommand('ServiceWorker.stopWorker', { versionId: String(k) })
        } finally {
          d.detach()
          v.webContents.close()
        }
      },
      [partition, id]
    )
  const asked = (since, label) => until(() => prompts(since), (l) => l.length >= 1, label, 6000)

  await part('U1', 'a popup that opens on a sleeping worker asks for the prompt', async () => {
    await until(() => lines().length, (n) => n >= 2, 'the worker connected as it started')
    for (let i = 0; i < 3; i++) {
      await stopWorker()
      await until(running, (n) => n === 0, 'the worker stopped')
      const at = await openPopup()
      const [l] = await asked(at, 'no prompt was asked for')
      console.log('unlock129: U1 worker asleep: the app was asked', l.at - at, 'ms after the button; events', JSON.stringify((await workerLog()).log))
      await closePopup()
    }
  })

  await part('U2', 'a popup that opens on a connected worker asks for the prompt', async () => {
    for (let i = 0; i < 3; i++) {
      const at = await openPopup()
      const [l] = await asked(at, 'no prompt was asked for')
      console.log('unlock129: U2 worker connected: the app was asked', l.at - at, 'ms after the button')
      await closePopup()
    }
  })
} finally {
  await t.close().catch((e) => {
    console.log('unlock129:', String(e?.message ?? e))
    failures.push('close')
  })
}
/** runs one part in an app without the test tool, with that many stand-ins; what the app saw, by step */
async function direct(id, extensions = 1) {
  const out = path.join(work, id + '.jsonl')
  fs.writeFileSync(out, '')
  const app = spawn(testElectron(), [...guardArgs, '-r', path.join(repo, 'tests/fixtures/ext-unlock-main.cjs'), path.join(repo, 'out/main/index.js')], {
    stdio: 'ignore',
    env: { ...process.env, SWYR_TEST: '1', SWYR_SKIP_ONBOARDING: '1', SWYR_USER_DATA: tmpDir('swyr-unlock129-ud-'), UNLOCK_PART: id, UNLOCK_OUT: out, UNLOCK_STAND_INS: JSON.stringify(Array.from({ length: extensions }, standIn)) }
  })
  const stop = setTimeout(() => app.kill('SIGKILL'), 600000)
  const end = await new Promise((r) => app.once('exit', (code, signal) => r({ code, signal })))
  clearTimeout(stop)
  const saw = fs
    .readFileSync(out, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  console.log('unlock129:', id, JSON.stringify({ end, saw }))
  assert.deepEqual(end, { code: 0, signal: null })
  const of = (step) => saw.find((x) => x.step === step)
  assert.equal(of('error'), undefined)
  return of
}
await part('U3', 'a worker whose host ended goes idle, and the first popup asks for the prompt', async () => {
  const of = await direct('U3')
  assert.equal(of('popup')?.prompts, 1, 'the first popup asked for no prompt')
  assert.equal(of('idle')?.running, false, 'the worker went on running')
  assert.equal(of('busy')?.same, true, 'the worker in use was ended')
  assert.deepEqual(of('busy').holds, [[true], [false], [true]], 'the view that gives the worker its identity lets go of it, and takes it back')
  assert.equal(of('new')?.another, true, 'the popup reached a new worker')
  assert.ok(of('new').brands.includes('Google Chrome'), 'the identity of the new worker')
  assert.deepEqual(of('busy').after, of('busy').before, 'the identity after')
})
await part('U4', 'a worker whose host ended goes on while it waits for something', async () => {
  const of = await direct('U4', 5)
  const { ms, ...slow } = of('slow')
  const { idleAfter, ...debug } = of('debug')
  assert.deepEqual({ slow, debug }, { slow: { step: 'slow', answered: true, reply: 'slow', byTheSame: true, thenIdle: true }, debug: { step: 'debug', how: 'attached', ran: true, same: true } })
  assert.deepEqual(of('close'), { step: 'close', waits: true, wentOn: true, thenIdle: true })
  assert.deepEqual(of('late'), { step: 'late', letGo: true, reply: 'slow', byTheSame: true })
  assert.equal(of('woken later').asleep, true)
  assert.ok(of('woken later').brands.includes('Google Chrome'), 'the identity of a worker woken after the 40 s')
  assert.deepEqual(of('no start'), { step: 'no start', next: true, started: false, running: true })
  assert.deepEqual(of('never started'), { step: 'never started', started: false, running: true })
  assert.deepEqual(of('reload'), { step: 'reload', stillAsking: true, idle: true })
  assert.deepEqual(of('again'), { step: 'again', same: true, idle: true })
  assert.ok(ms < 50000 && idleAfter < 50000, 'the worker ended once it had nothing to wait for')
})
await part('U5', 'without the method calls are counted at, native messaging works and the worker is kept', async () => {
  const of = await direct('U5')
  assert.ok(of('uncounted').renamed >= 2, 'the name was changed')
  assert.equal(of('uncounted').running, true, 'the worker was let go')
})
if (failures.length) {
  console.log(`unlock129: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('unlock129: all passed')
