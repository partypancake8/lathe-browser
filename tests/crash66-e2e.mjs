// Crashes of a page's process that send no event, headless, with a fixture extension only (bug 2200).
//   D1 a test run whose page crashes fails, though the run itself passed
//   D2 a page the test crashes on purpose fails nothing
//   D3 a dump that is moved or removed while the harness reads the folder, or that is made then, is judged like any other
//   P1 extensions.openOptions opens the options page in a tab with no page crash
//   P2 chrome.tabs.create does the same for an extension's page, in front and in the background
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch, newDumps, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

// ----- a small test run of its own, for D1 and D2: it ends without an error of its own
const mode = process.env.SWYR_CRASH66_RUN
if (mode) {
  const t = await launch({})
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  await t.app.evaluate(async ({ BrowserWindow }, how) => {
    const w = new BrowserWindow({ show: false })
    await w.loadURL('about:blank')
    const gone = new Promise((r) => w.webContents.once('render-process-gone', r))
    if (how === 'crash') w.webContents.loadURL('chrome://crash').catch(() => undefined)
    else w.webContents.forcefullyCrashRenderer()
    await gone
  }, mode)
  await t.close()
  console.log('run ended')
  process.exit(0)
}

watchdog('crash66-e2e', 5)

const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(`${label}: ${err.message.split('\n')[0]}`)
    console.log('FAIL', label, '-', err.message.split('\n')[0])
  }
}
const run = (how) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, SWYR_CRASH66_RUN: how }, encoding: 'utf8', timeout: 90000 })
  return { status: r.status, out: r.stdout + r.stderr }
}

await check('D1 a page crash fails the test run', () => {
  const r = run('crash')
  assert.match(r.out, /run ended/, r.out.replace(/\s+/g, ' '))
  assert.match(r.out, /\[harness\] FAIL a page's process crashed/, r.out.replace(/\s+/g, ' '))
  assert.equal(r.status, 1)
})
await check('D2 a page crashed on purpose fails nothing', () => {
  const r = run('asked')
  assert.match(r.out, /run ended/, r.out.replace(/\s+/g, ' '))
  assert.equal(r.status, 0, r.out.replace(/\s+/g, ' '))
})

/** a minimal crash dump of a renderer, with the fields the harness reads */
const dumpOf = (pid) => {
  const name = Buffer.from('Electron Helper (Renderer)', 'utf16le')
  const b = Buffer.alloc(300)
  b.writeUInt32LE(3, 8)
  b.writeUInt32LE(32, 12)
  for (const [i, [type, at]] of [[4, 80], [6, 120], [15, 170]].entries()) {
    b.writeUInt32LE(type, 32 + 12 * i)
    b.writeUInt32LE(at, 32 + 12 * i + 8)
  }
  b.writeUInt32LE(1, 80) // one module, its name at 200
  b.writeUInt32LE(200, 80 + 4 + 20)
  b.writeUInt32LE(name.length, 200)
  name.copy(b, 204)
  b.writeUInt32LE(11, 120 + 8)
  b.writeUInt32LE(pid, 170 + 8)
  return b
}
/** a dump folder with these dumps in pending; `during` runs once, before the harness's first call of fs[name] on a path that ends so */
const readWhile = (pids, name, end, during) => {
  const dir = tmpDir('swyr-dumps-')
  for (const sub of ['pending', 'completed']) fs.mkdirSync(path.join(dir, sub))
  const file = (sub, pid) => path.join(dir, sub, `${pid}.dmp`)
  for (const pid of pids) fs.writeFileSync(file('pending', pid), dumpOf(pid))
  const real = fs[name]
  let ran = false
  fs[name] = (p, ...rest) => {
    if (!ran && String(p).endsWith(end)) {
      ran = true
      during(file, dir)
    }
    return real(p, ...rest)
  }
  try {
    const lines = newDumps({ dir, appPid: 1, seen: new Set() })
    assert.ok(ran, 'nothing changed during the read')
    return lines.map((l) => /process crashed \(pid (\d+)/.exec(l)?.[1] ?? l)
  } finally {
    fs[name] = real
  }
}
await check('D3 a dump moved while the folder is read is reported once', () => {
  assert.deepEqual(readWhile([71, 72], 'readFileSync', '71.dmp', (file) => fs.renameSync(file('pending', 71), file('completed', 71))).sort(), ['71', '72'])
})
await check('D3 a dump removed while the folder is read is left out, and one still there is reported', () => {
  assert.deepEqual(readWhile([71, 72], 'readFileSync', '71.dmp', (file) => fs.unlinkSync(file('pending', 71))), ['72'])
})
await check('D3 a page crashed on purpose while the folder is read fails nothing', () => {
  const during = (file, dir) => {
    fs.writeFileSync(path.join(dir, 'asked.txt'), '73\n')
    fs.writeFileSync(file('pending', 73), dumpOf(73))
  }
  assert.deepEqual(readWhile([72], 'readdirSync', 'pending', during), ['72'])
})

const t = await launch({ log: process.env.SWYR_TEST_LOG === '1' })
try {
  const s0 = await t.waitFor((s) => s.windows?.length === 1, 'window')
  const { id } = await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-runtime') })
  assert.match(id ?? '', /^[a-p]{32}$/)
  const profile = s0.profiles.find((p) => !p.incognito)
  // a hidden page of the extension, to call its API from
  await t.app.evaluate(
    async ({ session, BrowserWindow }, [p, e]) => {
      const w = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition(p), sandbox: true, contextIsolation: true } })
      globalThis.__driver = w
      await w.loadURL(`chrome-extension://${e}/page.html`)
    },
    [profile.partition || `persist:profile-${profile.id}`, id]
  )
  const url = `chrome-extension://${id}/options.html`
  const create = (active) =>
    t.app.evaluate((_e, [u, a]) => globalThis.__driver.webContents.executeJavaScript(`chrome.tabs.create({ url: ${JSON.stringify(u)}, active: ${a} }).then((x) => x.id)`, true), [url, active])
  /** opens the page `times` times, each in a tab whose process has to start, and returns the crashes that made */
  const opens = async (times, front, open) => {
    const before = t.pageCrashes().length
    for (let i = 0; i < times; i++) {
      // takes the blank page swyr keeps ready, if there is one
      const other = await t.dispatch('tab.new', { url: 'swyr://newtab' })
      await open()
      const s = await t.waitFor((x) => x.items.some((it) => it.url === url && x.windows[0].tabs[it.id]?.loading === false), 'the page loaded', 10000)
      const item = s.items.find((it) => it.url === url)
      assert.equal(s.windows[0].activeItemId, front ? item.id : other, 'the tab in front')
      const shown = await t.app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getURL() === u && !w.isLoading()).length, url)
      assert.equal(shown, 1, 'the page is shown')
      for (const x of [item.id, other]) await t.dispatch('tab.close', { id: x })
    }
    await sleep(700)
    return t.pageCrashes().slice(before)
  }

  await check('P1 extensions.openOptions opens the page with no page crash', async () => {
    assert.deepEqual(await opens(4, true, () => t.dispatch('extensions.openOptions', { id })), [])
  })
  await check('P2 chrome.tabs.create opens an extension page in front with no page crash', async () => {
    assert.deepEqual(await opens(4, true, () => create(true)), [])
  })
  await check('P2 chrome.tabs.create opens an extension page in the background with no page crash', async () => {
    assert.deepEqual(await opens(4, false, () => create(false)), [])
  })
} finally {
  await t.close()
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ` + failures.join('\n  '))
  process.exit(1)
}
console.log('crash66-e2e: all passed')
