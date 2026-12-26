// The downloads guard (tests/downloads-guard.cjs) in apps that tests/harness.mjs starts, headless. It is a net for the
// calls listed in that file, not a wall, and these steps try the cases named here, not each listed call. The real
// Downloads folder is named in G2 only, where the app is expected to end before it makes a page; the steps after it use
// a stand-in folder that the guard is told to treat as the real one.
//   G1 a test app saves a file in its own data folder with no setting made, also when another folder was set before swyr
//      ran (src/main/index.ts); it may open /etc/hosts for reading, and make a folder in that data folder named by number
//   G2 an app whose downloads folder is the real one is refused before a page is made
//   G3 so is one whose saved settings name a folder outside the run's own folders
//   G4 an app whose folder is changed to such a one while it runs is ended before the file is made, and the run fails
//   G5 a folder that does not exist yet, chosen under the stand-in, is not made: the app ends, the run fails
//   G6 the same for a file at a path given to a command: data and bookmark export, page capture, save page, and an
//      export through a link that points there, and through the parent ("..") of a folder a link points to
//   G7 the same for a folder named by number (/.vol/...), as the extension code names folders
//   G8 the same for four calls that change a file's mode, owner or times, for removing a link kept there, and for two
//      calls on "<a link to the stand-in>/."
//   G9 a file saved with the save panel into this repository, where other files may be written, is not put there
//   G10 a file with launch code of its own that does not check how its app ended fails, with the path named
//   G11 so does one that uses launch() and exits before it hears that its app ended
//   G12 as G6 for a path with a part that cannot be looked up: a link to the stand-in in a folder whose full path is too
//      long, a name that is too long, and a link in a folder with no access
//   G13 as G6 for fs.promises.cp of a folder to "<a link in the stand-in>/../<a folder there>", and for fs.cpSync of a
//      file onto a link kept in the stand-in
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { guardArgs, launch, repo, sleep, testElectron, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

/** a download and a page; closed at the end */
async function serve() {
  const server = http.createServer((req, res) => {
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' })
      return void res.end('<title>guard page</title><p>words')
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="guard-file.txt"' })
    res.end('guard')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const at = `http://127.0.0.1:${server.address().port}`
  return { url: at + '/file.txt', page: at + '/page', close: () => server.close() }
}

/** makes a folder from the app's own main process */
const mkdirIn = (t, dir) => t.app.evaluate((_e, d) => process.getBuiltinModule('node:fs').mkdirSync(d), dir)
/** a folder's name by number */
const byNumber = (dir) => {
  const st = fs.statSync(dir)
  return `/.vol/${st.dev}/${st.ino}`
}

// ----- a small test run of its own, for G4 to G13: a call that names a wrong place, then a download if it asks for one
const step = process.env.SWYR_GUARD_STEP && JSON.parse(process.env.SWYR_GUARD_STEP)
if (step?.own) {
  // launch code of its own that looks at nothing and ends well
  const app = spawn(testElectron(), [...guardArgs, '-r', step.own, path.join(repo, 'out/main/index.js')], { env: { ...process.env, SWYR_TEST: '1', SWYR_USER_DATA: tmpDir('swyr-test-') }, stdio: 'ignore' })
  await new Promise((r) => app.once('exit', r))
  console.log('app ended')
  process.exit(0)
}
if (step) {
  const site = await serve()
  const t = await launch()
  await t.waitFor((s) => s.windows?.length === 1, 'window')
  if (step.page) {
    await t.dispatch('tab.new', { url: site.page })
    await t.waitFor((s) => JSON.stringify(s).includes('guard page'), 'the page')
    await sleep(500)
  }
  if (step.late) {
    await t.app.evaluate((_e, f) => void setTimeout(() => process.getBuiltinModule('node:fs').writeFileSync(f, 'x'), 300), step.late)
    // this process is held up while the app is ended, so it exits with the end unseen
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000)
    console.log('app ended, unseen')
    process.exit(0)
  }
  if (step.panel) {
    await t.dispatch('settings.set', { askDownloadLocation: true })
    await t.app.evaluate(() => globalThis.__swyr.savePanels(true))
    await t.dispatch('tab.new', { url: site.url })
    for (let i = 0; i < 100 && !(await t.app.evaluate(() => globalThis.__swyr.savePanels().open.length)); i++) await sleep(100)
  }
  const act = () => {
    if (step.panel) return t.app.evaluate((_e, p) => globalThis.__swyr.answerSavePanel(p), step.panel)
    if (step.mkdir) return mkdirIn(t, step.mkdir)
    if (step.fs) return t.app.evaluate((_e, [on, name, ...args]) => { const fs = process.getBuiltinModule('node:fs'); return (on ? fs[on] : fs)[name](...args) }, step.fs)
    return t.dispatch(step.command, step.payload)
  }
  const answer = await act().catch((e) => 'no answer: ' + e.message)
  console.log('answer', JSON.stringify(answer))
  if (step.download) await t.dispatch('tab.new', { url: site.url }).catch(() => undefined)
  for (let i = 0; i < 100 && !t.exit; i++) await sleep(100)
  console.log(t.exit ? 'app ended' : 'app still runs')
  await t.close().catch(() => undefined)
  process.exit(0)
}

watchdog('downloads-guard-e2e', 5)

const work = tmpDir('swyr-guard-')
const standIn = path.join(work, 'home/stand-in')
fs.mkdirSync(standIn, { recursive: true })
// G3 and G4 need a folder that is not a temporary one
const repoInTemp = (fs.realpathSync(repo) + path.sep).startsWith(fs.realpathSync(os.tmpdir()) + path.sep)
if (repoInTemp) console.log('SKIP G3 and G4: this repository is itself in the temporary folder')
else fs.mkdirSync(path.join(repo, 'qa/out'), { recursive: true })
const outside = repoInTemp ? null : fs.mkdtempSync(path.join(repo, 'qa/out/guard-'))
const pages = path.join(work, 'pages.txt')
/** a module loaded before swyr; it also notes each page the app makes */
const before = (name, code) => {
  const file = path.join(work, name)
  fs.writeFileSync(
    file,
    `const { app } = require('electron')
const path = require('node:path')
app.on('web-contents-created', () => require('node:fs').appendFileSync(${JSON.stringify(pages)}, 'page\\n'))
${code}
`
  )
  return file
}
const failures = []
const check = async (label, fn) => {
  try {
    await fn()
    console.log('ok', label)
  } catch (err) {
    failures.push(label)
    console.log('FAIL', label, '-', err.message)
  }
}
/** the launch is refused with this reason and the app made no page */
async function refused(options, reason) {
  fs.rmSync(pages, { force: true })
  let t = null
  await assert.rejects(async () => {
    t = await launch(options)
  }, reason)
  await t?.close()
  assert.equal(fs.existsSync(pages), false, 'the app made a page')
}

await check('G1 a file is saved in the data folder of the test app', async () => {
  const site = await serve()
  // the folder set before swyr is one swyr itself must replace
  const t = await launch({ require: [before('other.cjs', `app.setPath('downloads', ${JSON.stringify(path.join(work, 'other'))})`)] })
  try {
    const folder = path.join(t.userData, 'downloads')
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    assert.equal(await t.app.evaluate(({ app }) => app.getPath('downloads')), folder)
    await t.dispatch('tab.new', { url: site.url })
    const s = await t.waitFor((x) => x.downloads?.some((d) => d.state === 'completed'), 'the download')
    assert.equal(s.downloads[0].path, path.join(folder, 'guard-file.txt'))
    assert.equal(fs.readFileSync(path.join(folder, 'guard-file.txt'), 'utf8'), 'guard')
    assert.ok(fs.existsSync(pages), 'pages are noted')
    // a file opened with no flags is read
    const read = (_e, f) => new Promise((r) => process.getBuiltinModule('node:fs').open(f, (err, fd) => r(err ? String(err) : process.getBuiltinModule('node:fs').closeSync(fd) ?? 'read')))
    assert.equal(await t.app.evaluate(read, '/etc/hosts'), 'read')
    await mkdirIn(t, byNumber(folder) + '/by-number')
    assert.ok(fs.existsSync(path.join(folder, 'by-number')), 'a folder in the data folder may be named by number')
  } finally {
    await t.close()
    site.close()
  }
})

await check('G2 the real Downloads folder is refused before any page', async () => {
  // stands in for an app that does not set its own folder
  const file = before(
    'real.cjs',
    `const set = app.setPath.bind(app)
set('downloads', path.join(require('node:os').userInfo().homedir, 'Downloads'))
app.setPath = (name, p) => (name === 'downloads' ? undefined : set(name, p))`
  )
  await refused({ require: [file] }, /downloads guard refused: the downloads folder .* is the real Downloads folder/)
})

if (!repoInTemp)
  await check('G3 a folder outside the run\'s own in the saved settings is refused before any page', async () => {
  const userData = tmpDir('swyr-guard-saved-')
  fs.writeFileSync(path.join(userData, 'state.json'), JSON.stringify({ schemaVersion: 1, settings: { downloadDirectory: outside } }))
  await refused({ userData, require: [before('saved.cjs', '')] }, /downloads guard refused: .* is outside this run's folders/)
})

/** a run of this file with one step: its app is ended by the guard for this reason, so the run fails */
function runFails(step, reason) {
  const env = { ...process.env, SWYR_GUARD_STEP: JSON.stringify(step), SWYR_TEST_STAND_IN: standIn }
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, encoding: 'utf8', timeout: 90000 })
  const out = r.stdout + r.stderr
  assert.match(out, /app ended/, out)
  assert.match(out, new RegExp(`\\[harness\\] FAIL .*downloads guard refused: ${reason}`), out)
  assert.equal(r.status, 1, out)
  return out
}

if (!repoInTemp)
  await check('G4 a folder changed while the app runs: nothing is written there and the run fails', () => {
    const out = runFails({ command: 'settings.set', payload: { downloadDirectory: outside }, download: true }, "a download to .* is outside this run's folders")
    assert.match(out, /^answer (?!"no answer)/m, 'the setting itself was taken: ' + out)
    assert.deepEqual(fs.readdirSync(outside), [])
  })

await check('G5 a folder that does not exist under the real one is not made', () => {
  const folder = path.join(standIn, 'new', 'deeper')
  const out = runFails({ command: 'downloads.setDirectory', payload: { path: folder }, download: true }, 'fs.mkdir(Sync)? at .* is the real Downloads folder')
  assert.match(out, /^answer (?!"no answer)/m, 'the folder was chosen: ' + out)
  assert.deepEqual(fs.readdirSync(standIn), [])
})

const link = path.join(work, 'link.json')
fs.symlinkSync(path.join(standIn, 'linked.json'), link)
// a link to a folder beside the stand-in: with "/../" after it the system goes to that folder's parent, while the text
// alone names a place in the temporary folder
fs.mkdirSync(path.join(work, 'home/beside'))
fs.symlinkSync(path.join(work, 'home/beside'), path.join(work, 'beside'))
const around = (name) => `${work}/beside/../stand-in/${name}`
for (const [command, page, file, how] of [
  ['data.export', false, path.join(standIn, 'data.json')],
  ['bookmarks.exportHtml', false, path.join(standIn, 'bookmarks.html')],
  ['page.capture', true, path.join(standIn, 'shots', 'page.png')],
  ['page.saveAs', true, path.join(standIn, 'page.html')],
  ['data.export', false, link, ' through a link'],
  ['data.export', false, around('data.json'), ' by the parent of a link'],
  ['bookmarks.exportHtml', false, around('bookmarks.html'), ' by the parent of a link']
])
  await check(`G6 ${command} to a path in the real folder${how ?? ''} makes nothing there`, () => {
    runFails({ command, payload: { path: file }, page }, 'fs.* at .* is the real Downloads folder')
    assert.deepEqual(fs.readdirSync(standIn), [])
  })

await check('G7 a folder made by number in the real folder makes nothing there', () => {
  runFails({ mkdir: byNumber(standIn) + '/new' }, 'fs.mkdir(Sync)? at .* is the real Downloads folder')
  assert.deepEqual(fs.readdirSync(standIn), [])
})

const kept = path.join(standIn, 'kept.txt')
for (const [on, name, ...args] of [
  ['', 'chmodSync', 0o600],
  ['promises', 'utimes', 1, 1],
  ['', 'lutimesSync', 1, 1],
  ['', 'chownSync', process.getuid(), process.getgid()]
])
  await check(`G8 fs.${on ? on + '.' : ''}${name} on a file in the real folder changes nothing`, () => {
    fs.writeFileSync(kept, 'kept', { mode: 0o644 })
    const was = fs.statSync(kept)
    runFails({ fs: [on, name, kept, ...args] }, `fs.${name.replace('Sync', '')} at .* is the real Downloads folder`)
    const is = fs.statSync(kept)
    assert.deepEqual([is.mode, is.mtimeMs, is.ctimeMs], [was.mode, was.mtimeMs, was.ctimeMs])
    fs.rmSync(kept)
  })
const toStandIn = path.join(work, 'to-stand-in')
fs.symlinkSync(standIn, toStandIn)
for (const [name, ...args] of [['lutimesSync', 1, 1], ['rmSync', { recursive: true, force: true }]])
  await check(`G8 fs.${name} on a link to the real folder with "/." after it changes nothing there`, () => {
    fs.writeFileSync(kept, 'kept')
    const was = fs.statSync(standIn).mtimeMs
    try {
      runFails({ fs: ['', name, toStandIn + '/.', ...args] }, `fs.${name.replace('Sync', '')} at .* is the real Downloads folder`)
      assert.deepEqual([fs.readdirSync(standIn), fs.statSync(standIn).mtimeMs], [['kept.txt'], was])
    } finally {
      fs.rmSync(kept, { force: true })
    }
  })
await check('G8 a link in the real folder to a file of the run is not removed', () => {
  fs.symlinkSync(path.join(work, 'pages.txt'), kept)
  runFails({ fs: ['', 'unlinkSync', kept] }, 'fs.unlink at .* is the real Downloads folder')
  assert.deepEqual(fs.readdirSync(standIn), ['kept.txt'])
  fs.rmSync(kept)
})

// each link goes a part of the way, so that the system takes the path while the folder's full path is over its 1024 characters
await check('G12 a file at a path too long to look up, through a link to the real folder, is not made', () => {
  let at = work
  let full = work
  for (const c of ['a', 'b', 'c']) {
    const way = path.join(c.repeat(200), c.repeat(200))
    fs.mkdirSync(path.join(at, c.repeat(200)))
    fs.mkdirSync(path.join(at, way))
    fs.symlinkSync(way, path.join(at, c))
    at = path.join(at, c)
    full = path.join(full, way)
  }
  assert.ok(full.length > 1024)
  fs.symlinkSync(standIn, path.join(at, 'out'))
  try {
    runFails({ fs: ['', 'writeFileSync', path.join(at, 'out/far.txt'), 'x'] }, 'fs.writeFile at .* has a part that cannot be looked up \\(ENAMETOOLONG\\)')
    assert.deepEqual(fs.readdirSync(standIn), [])
  } finally {
    // by the short path: the clean-up at the end cannot reach these by the long one
    fs.rmSync(path.join(standIn, 'far.txt'), { force: true })
    fs.unlinkSync(path.join(at, 'out'))
    fs.rmdirSync(path.join(at, '..', 'c'.repeat(200), 'c'.repeat(200)))
    fs.rmdirSync(path.join(at, '..', 'c'.repeat(200)))
  }
})
await check('G12 a file with a name that is too long is refused', () => {
  runFails({ fs: ['', 'writeFileSync', path.join(work, 'n'.repeat(300)), 'x'] }, 'fs.writeFile at .* has a part that cannot be looked up \\(ENAMETOOLONG\\)')
})
await check('G12 a file by a link in a folder with no access is refused', () => {
  const locked = path.join(work, 'locked')
  fs.mkdirSync(locked)
  fs.symlinkSync(standIn, path.join(locked, 'out'))
  fs.chmodSync(locked, 0)
  try {
    runFails({ fs: ['', 'writeFileSync', path.join(locked, 'out/locked.txt'), 'x'] }, 'fs.writeFile at .* has a part that cannot be looked up \\(EACCES\\)')
  } finally {
    fs.chmodSync(locked, 0o755)
  }
  assert.deepEqual(fs.readdirSync(standIn), [])
})

const source = path.join(work, 'source')
fs.mkdirSync(source)
fs.writeFileSync(path.join(source, 'copied.txt'), 'copied')
await check('G13 a folder copied to "<link>/../<folder>" puts nothing in the folder of that name beside the link', () => {
  const away = path.join(work, 'away')
  const beside = path.join(standIn, 'beside')
  const by = path.join(standIn, 'by')
  fs.mkdirSync(path.join(away, 'in'), { recursive: true })
  fs.mkdirSync(beside)
  fs.symlinkSync(path.join(away, 'in'), by)
  try {
    runFails({ fs: ['promises', 'cp', source, by + '/../beside', { recursive: true }] }, 'fs.cp at .* is the real Downloads folder')
    assert.deepEqual([fs.readdirSync(beside), fs.readdirSync(away)], [[], ['in']])
  } finally {
    fs.unlinkSync(by)
    fs.rmSync(beside, { recursive: true })
  }
})
await check('G13 a link in the real folder to a file of the run is not replaced by a copied file', () => {
  fs.writeFileSync(path.join(work, 'own.txt'), 'own')
  fs.symlinkSync(path.join(work, 'own.txt'), kept)
  try {
    runFails({ fs: ['', 'cpSync', path.join(source, 'copied.txt'), kept, { recursive: true }] }, 'fs.cp at .* is the real Downloads folder')
    assert.ok(fs.lstatSync(kept).isSymbolicLink())
  } finally {
    fs.rmSync(kept, { force: true })
  }
})

if (!repoInTemp) {
  await check('G9 a file saved with the save panel into this repository is not put there', () => {
    runFails({ panel: path.join(outside, 'panel.txt') }, "fs.rename at .* is outside this run's folders")
    assert.deepEqual(fs.readdirSync(outside), [])
  })
  await check("G9 nor is swyr's hidden copy of one", () => {
    runFails({ fs: ['', 'openSync', path.join(outside, '.swyr-saving-x'), 'wx'] }, "fs.open at .* is outside this run's folders")
    assert.deepEqual(fs.readdirSync(outside), [])
  })
}

await check('G10 a refusal in an app started by launch code that does not look for one fails the run', () => {
  const file = path.join(standIn, 'own.txt')
  runFails({ own: before('own.cjs', `require('node:fs').writeFileSync(${JSON.stringify(file)}, 'x')`) }, 'fs.writeFile at .* is the real Downloads folder')
  assert.deepEqual(fs.readdirSync(standIn), [])
})

await check('G11 a refusal fails a run that exits before it hears of it', () => {
  runFails({ late: path.join(standIn, 'late.txt') }, 'fs.writeFile at .* is the real Downloads folder')
  assert.deepEqual(fs.readdirSync(standIn), [])
})

if (outside) fs.rmdirSync(outside)
if (failures.length) {
  console.log('downloads guard: FAILED', failures.join('; '))
  process.exit(1)
}
console.log('downloads guard: all passed')
