// The name and the logo the person sees (BUGS.md row 2570), in hidden launches with temporary data folders only.
//   N1  the naming step of the packaging gives a bundle the shown name lathe and leaves its internal names as they were
//   N2  a launch under another app name opens the data folder in use before and finds what is in it; the window title
//       and the About panel say lathe
//   L1  a loading tab shows the turning mark in its row, the address field the turning screw, then the mark at a stop
//   L2  with Reduce Motion on the mark of a loading tab takes the slower form of its file and still moves
// BRAND107_ONLY=N1[,L1] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'
import * as pack from '../scripts/after-pack.mjs'

watchdog('brand107', 6)
const only = (process.env.BRAND107_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  try {
    await fn()
    console.log('brand107: PASS', name)
  } catch (err) {
    console.log('brand107: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

await part('N1 the naming step gives a bundle the shown name lathe and keeps its internal names', async () => {
  const { build } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
  assert.equal(build.appId, 'com.swyr.browser')
  assert.equal(build.productName, 'swyr', 'the app file, its helpers and the update files are named by this')
  for (const k of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription']) assert.match(build.mac.extendInfo[k], / in lathe wants /)
  const app = path.join(tmpDir('swyr-brand107-'), 'swyr.app')
  const contents = path.join(app, 'Contents')
  fs.mkdirSync(path.join(contents, 'Resources', 'fr.lproj'), { recursive: true })
  const plist = path.join(contents, 'Info.plist')
  fs.writeFileSync(plist, JSON.stringify({ CFBundleName: 'swyr', CFBundleDisplayName: 'swyr' }))
  execFileSync('plutil', ['-convert', 'xml1', plist])
  pack.nameBundle(app)
  const read = (file) => JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))
  for (const l of ['en', 'fr']) assert.deepEqual(read(path.join(contents, 'Resources', `${l}.lproj`, 'InfoPlist.strings')), { CFBundleDisplayName: 'lathe', CFBundleName: 'lathe' }, l)
  assert.deepEqual(read(plist), { CFBundleName: 'swyr', CFBundleDisplayName: 'swyr', LSHasLocalizedDisplayName: true })
})

const now = Date.now()
const kept = {
  schemaVersion: 1,
  profiles: [{ id: 'main', name: 'main', partition: 'persist:profile-main', createdAt: now }],
  spaces: [{ id: 'space-main', name: 'kept space', icon: 'home', profileId: 'main', order: 0, theme: { colors: ['#222222', '#333333'], angle: 160, noise: 0, appearance: 'dark' } }],
  items: [{ id: 'kept-tab', kind: 'tab', profileId: 'main', spaceId: 'space-main', parentId: null, section: 'pinned', order: 0, url: 'http://127.0.0.1:9/kept', title: 'kept', customTitle: null, pinnedUrl: 'http://127.0.0.1:9/kept', favicon: null, createdAt: now, lastActiveAt: now }],
  archive: [],
  bookmarks: [],
  settings: {},
  styles: []
}

await part('N2 a launch under another app name finds the data of the folder in use before', async () => {
  const dir = tmpDir('swyr-brand107-')
  const support = path.join(dir, 'support')
  fs.mkdirSync(path.join(support, 'swyr'), { recursive: true })
  fs.writeFileSync(path.join(support, 'swyr', 'state.json'), JSON.stringify(kept))
  const before = path.join(dir, 'before.cjs')
  // Application Support is a temporary folder here and the data folder is not named to the app; it ends at once if it
  // would still open another place
  fs.writeFileSync(
    before,
    `const { app } = require('electron')
app.commandLine.appendSwitch('use-mock-keychain')
app.setPath('appData', ${JSON.stringify(support)})
delete process.env.SWYR_USER_DATA
app.setName('another name')
app.setName = () => undefined
if (!app.getPath('userData').startsWith(${JSON.stringify(support)})) process.exit(3)
`
  )
  const t = await launch({ require: [before] })
  try {
    const s = await t.waitFor((s) => s.windows?.length === 1, 'window')
    const got = await t.app.evaluate(({ app, BaseWindow }) => ({ data: app.getPath('userData'), session: app.getPath('sessionData'), titles: BaseWindow.getAllWindows().map((w) => w.getTitle()) }))
    assert.equal(got.data, path.join(support, 'swyr'))
    assert.equal(got.session, path.join(support, 'swyr'))
    assert.deepEqual(s.spaces.map((x) => x.name), ['kept space'])
    assert.ok(s.items.some((i) => i.id === 'kept-tab'), 'the pinned tab is not there')
    assert.ok(got.titles.includes('lathe'), 'window titles: ' + JSON.stringify(got.titles))
    assert.equal((await t.dispatch('app.about')).applicationName, 'lathe')
  } finally {
    await t.close()
  }
  // Electron makes the folder it is asked for the path of; nothing may be in it
  for (const f of fs.readdirSync(support)) if (f !== 'swyr') assert.deepEqual(fs.readdirSync(path.join(support, f)), [], `${f} was written to`)
})

// a page whose answer waits until it is let go
const held = []
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html')
  if (!req.url.startsWith('/slow')) return res.end('<title>ready</title>ready')
  res.write('<title>slow</title><p>slow</p>' + ' '.repeat(2048))
  held.push(res)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const site = `http://127.0.0.1:${server.address().port}`
const letGo = () => held.splice(0).forEach((r) => r.end())

async function withSlowTab(fn) {
  const t = await launch()
  try {
    await t.waitFor((s) => s.windows?.length === 1, 'window')
    await t.dispatch('tab.new', { url: `${site}/slow` })
    const s = await t.waitFor((s) => s.items.some((i) => i.url.endsWith('/slow') && s.windows[0].tabs[i.id]?.loading), 'the tab loading')
    const id = s.items.find((i) => i.url.endsWith('/slow')).id
    // the tab counts as loading before its request arrives, and letGo ends the answers that wait
    for (const end = Date.now() + 10000; !held.length; await sleep(50)) assert.ok(Date.now() < end, 'the page was not asked for')
    const shell = (js) => t.app.evaluate(({ webContents }, code) => webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell')).executeJavaScript(code), js)
    /** the marks drawn in an element: which art, how its moving part is animated, and whether the site's icon shows */
    const marks = (selector) =>
      shell(`(() => {
        const at = document.querySelector(${JSON.stringify(selector)})
        if (!at) return null
        const icon = at.querySelector('[data-favicon-kind]')
        return {
          icon: icon ? getComputedStyle(icon).visibility : null,
          marks: [...at.querySelectorAll('[data-lathe-mark]')].map((m) => {
            const part = m.querySelector('svg .a')
            const c = getComputedStyle(part)
            const fill = getComputedStyle(m.querySelector('path')).fill
            return { kind: m.dataset.latheMark, art: m.querySelector('svg').getAttribute('class'), name: c.animationName, seconds: parseFloat(c.animationDuration), times: c.animationIterationCount, textColour: fill === getComputedStyle(m).color }
          })
        }
      })()`)
    const until = async (selector, ok, label) => {
      let got
      for (const end = Date.now() + 10000; Date.now() < end; await sleep(100)) if (ok((got = await marks(selector)))) return got
      throw new Error(`${label}: ${JSON.stringify(got)}`)
    }
    await fn({ t, id, shell, until, row: `[data-item-id="${id}"]`, field: '[data-testid="url-field"]' })
  } finally {
    letGo()
    await t.close()
  }
}
const shows = (kind) => (m) => m?.marks.length === 1 && m.marks[0].kind === kind

await part('L1 a loading tab shows the moving mark, and its icon again after', () =>
  withSlowTab(async ({ row, field, until }) => {
    const inRow = await until(row, shows('turn'), 'the row of the loading tab')
    assert.deepEqual(inRow, { icon: 'hidden', marks: [{ kind: 'turn', art: 'lathe-turn-16', name: 'lathe-turn-16-1', seconds: 2, times: 'infinite', textColour: true }] })
    const inField = await until(field, shows('screw'), 'the address field')
    assert.equal(inField.marks[0].art, 'lathe-screw-16')
    assert.equal(inField.marks[0].name, 'lathe-screw-16-1')
    letGo()
    const ended = await until(field, shows('done'), 'the address field after the load')
    assert.equal(ended.marks[0].times, '1')
    const after = await until(row, (m) => m?.marks.length === 0, 'the row after the load')
    assert.equal(after.icon, 'visible')
  })
)

await part('L2 with Reduce Motion on the mark of a loading tab still moves, slower', () =>
  withSlowTab(async ({ t, row, until }) => {
    await until(row, shows('turn'), 'the row of the loading tab')
    await t.app.evaluate(async ({ webContents }) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith('swyr://shell'))
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    })
    const m = (await until(row, (x) => shows('turn')(x) && x.marks[0].seconds !== 2, 'the calmer form')).marks[0]
    assert.deepEqual([m.name, m.seconds, m.times], ['lathe-turn-16-1', 4, 'infinite'])
  })
)

server.closeAllConnections()
server.close()
console.log(failures.length ? `brand107: ${failures.length} FAILED: ${failures.join('; ')}` : 'brand107: all passed')
process.exit(failures.length ? 1 : 0)
