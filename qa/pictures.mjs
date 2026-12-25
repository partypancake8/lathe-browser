// Makes the pictures in README.md (docs/media) from the built app: hidden windows, a temporary profile and placeholder
// sites served by this process (qa/pictures/sites.mjs). Every address, the search suggestions included, is answered
// here, so nothing is asked of the network. Not part of npm test.
//   npx electron-vite build && node qa/pictures.mjs            all pictures
//   node qa/pictures.mjs hero split                            only those
// Needs ffmpeg for the moving picture and openssl for the local certificate. PICTURES_OUT=<folder> writes elsewhere.
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import sharp from 'sharp'
import { launch, repo, sleep, tmpDir } from '../tests/harness.mjs'
import { ICONS, sitePage, tone } from './pictures/sites.mjs'
import { watchdog } from './watchdog.mjs'

watchdog('pictures', 10)
const out = path.resolve(process.env.PICTURES_OUT || path.join(repo, 'docs/media'))
const only = process.argv.slice(2)
const work = tmpDir('swyr-pictures-')
fs.mkdirSync(out, { recursive: true })

// ----- the sites
const iconFiles = {}
for (const [name, svg] of Object.entries(ICONS)) iconFiles[name] = await sharp(Buffer.from(svg)).resize(64).png().toBuffer()
const iconUrl = (name) => 'data:image/png;base64,' + iconFiles[name].toString('base64')

const key = path.join(work, 'site.key')
const crt = path.join(work, 'site.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=site.example', '-addext', 'subjectAltName=DNS:*.example'], { stdio: 'ignore' })
const cert = fs.readFileSync(crt, 'utf8')
const wav = tone()
const server = https.createServer({ key: fs.readFileSync(key, 'utf8'), cert }, (req, res) => {
  const host = String(req.headers.host).split(':')[0]
  const url = new URL(req.url, 'https://' + host)
  if (host === 'search.example' && url.pathname === '/suggest') {
    const q = url.searchParams.get('q') ?? ''
    const all = ['lantern ridge weather', 'lantern ridge hut booking', 'lantern repair']
    res.writeHead(200, { 'content-type': 'application/json' })
    return void res.end(JSON.stringify([q, all.filter((s) => s.startsWith(q.toLowerCase()))]))
  }
  if (url.pathname === '/tone.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length })
    return void res.end(wav)
  }
  if (!host.endsWith('.example')) return void res.writeHead(404).end()
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(sitePage(host, iconUrl))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')
// before the app's own code: every name leads to the server above, and pictures have two pixels per point on any display
const before = path.join(work, 'before.cjs')
fs.writeFileSync(
  before,
  `const { app } = require('electron')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * 127.0.0.1:${server.address().port}')
app.commandLine.appendSwitch('force-device-scale-factor', '2')
app.commandLine.appendSwitch('use-mock-keychain')
`
)

// ----- two small extensions, for the toolbar buttons and the side panel
async function extension(folder, manifest, files, svg) {
  const dir = path.join(work, folder)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'icon.png'), await sharp(Buffer.from(svg)).resize(64).png().toBuffer())
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, version: '1.0', icons: { 64: 'icon.png' }, ...manifest }))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  return dir
}
const tile = (color, art) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="4" y="4" width="56" height="56" rx="14" fill="${color}"/>${art}</svg>`
const notes = await extension(
  'notes',
  { name: 'Margin Notes', permissions: ['sidePanel'], action: { default_title: 'Margin Notes', default_icon: 'icon.png' }, side_panel: { default_path: 'panel.html' }, background: { service_worker: 'worker.js' } },
  {
    'worker.js': 'chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })',
    'panel.html': `<!doctype html><meta charset="utf-8"><title>Margin Notes</title><style>*{box-sizing:border-box;margin:0}body{background:#1b1c20;color:#eceae6;font:14px/1.5 -apple-system,system-ui;padding:18px 16px}h1{font-size:17px}h1+p{color:#aaa8a4;margin-bottom:16px}blockquote{background:#27282d;border-radius:10px;padding:12px 14px;margin-bottom:10px}blockquote b{display:block;font-weight:600;margin-bottom:4px}blockquote p{color:#c9c6c0}textarea{width:100%;height:92px;border:1px solid #45464d;border-radius:10px;background:none;padding:10px 12px;font:inherit;color:inherit;resize:none}textarea::placeholder{color:#aaa8a4}</style><h1>Margin notes</h1><p>3 on this page</p><blockquote><b>Wall thickness</b><p>A tenth of the width: 3 cm for a 30 cm bowl.</p></blockquote><blockquote><b>Drying</b><p>Pack in shavings, weigh it monthly. Done when the weight stops falling.</p></blockquote><blockquote><b>Shopping</b><p>Bowl gouge, end grain sealer, calipers.</p></blockquote><textarea placeholder="Add a note"></textarea>`
  },
  tile('#e0a83a', '<path d="M18 24h28M18 34h28M18 44h16" stroke="#fff" stroke-width="6" stroke-linecap="round"/>')
)
const words = await extension('words', { name: 'Word Count', action: { default_title: 'Word Count', default_icon: 'icon.png' } }, {}, tile('#4a9d7c', '<path d="M16 20l7 25 9-20 9 20 7-25" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>'))

// ----- the profile: Favorites, two folders of pinned tabs, Today tabs. One profile and one space, so the app shows
// nothing of spaces, as for anyone who starts with it
const now = Date.now()
const items = []
let order = 0
function add(id, title, host, icon, more = {}) {
  const url = `https://${host}/`
  const section = more.section ?? 'pinned'
  items.push({ id, kind: 'tab', profileId: 'main', spaceId: section === 'favorites' ? null : 'space', parentId: null, section, order: order++, url, title, customTitle: null, pinnedUrl: section === 'today' ? null : url, favicon: iconUrl(icon), createdAt: now, lastActiveAt: now - order * 60000, ...more })
}
const folder = (id, title, collapsed = false) => add(id, title, 'folder.example', 'halden', { kind: 'folder', url: '', pinnedUrl: null, favicon: null, collapsed })
add('fav-planner', 'Planner', 'planner.example', 'planner', { section: 'favorites' })
add('fav-tideline', 'Tideline', 'tideline.example', 'tideline', { section: 'favorites' })
add('fav-library', 'City Library', 'library.example', 'library', { section: 'favorites' })
add('fav-radio', 'Low Tide Radio', 'lowtide.example', 'radio', { section: 'favorites' })
folder('trip', 'Autumn walk')
add('halden', 'Halden Trails', 'haldentrails.example', 'halden', { parentId: 'trip' })
add('map', 'Lantern Ridge map', 'contour.example', 'contour', { parentId: 'trip' })
add('weather', 'Hill forecast', 'almanac.example', 'almanac', { parentId: 'trip' })
folder('shop', 'Workshop')
add('bowl', 'Turning a bowl from green ash', 'slowgrain.example', 'grain', { parentId: 'shop' })
add('kiln', 'Kiln Street glazes', 'kilnstreet.example', 'kiln', { parentId: 'shop' })
add('docs', 'Drawing a chart - Purlombe', 'purlombe.example', 'purlombe')
add('t1', 'Packing list for three days', 'planner.example', 'planner', { section: 'today', url: 'https://planner.example/packing' })
add('t2', 'Tide times this week', 'tideline.example', 'tideline', { section: 'today', url: 'https://tideline.example/week' })
add('t3', 'Books on hold', 'library.example', 'library', { section: 'today', url: 'https://library.example/holds' })
const profileState = {
  schemaVersion: 1,
  profiles: [{ id: 'main', name: 'Personal', partition: 'persist:profile-main', createdAt: now }],
  spaces: [{ id: 'space', name: 'Personal', icon: 'home', profileId: 'main', order: 0, theme: { colors: ['#8d929c', '#5c616b'], angle: 160, noise: 0.1, appearance: 'dark' } }],
  items,
  archive: [],
  bookmarks: [{ id: 'bm1', profileId: 'main', url: 'https://haldentrails.example/huts/lantern', title: 'Lantern Hut, opening times', folder: 'Huts', createdAt: now }],
  settings: { appearance: 'dark', onboarded: true, searchEngine: 'https://search.example/?q=%s', searchSuggest: 'https://search.example/suggest?q=%s', sidebarWidth: 260 },
  styles: []
}

// ----- the pictures
async function open({ width, height, tab }) {
  const userData = tmpDir('swyr-pictures-profile-')
  fs.writeFileSync(path.join(userData, 'state.json'), JSON.stringify(profileState))
  const t = await launch({ userData, require: [before] })
  await t.waitFor((s) => s.windows?.length === 1, 'the window')
  await t.dispatch('window.setBounds', { x: 0, y: 40, width, height })
  if (tab) await t.dispatch('tab.activate', { id: tab })
  await t.waitIdle()
  return t
}

const kb = (file) => Math.round(fs.statSync(file).size / 1024)

/** fails when the sidebar shows a space's name or the space switcher */
async function noSpaces(t) {
  const n = await t.app.evaluate(() => globalThis.__swyr.shellEvalIn(globalThis.__swyr.getState().windows[0].id, `document.querySelectorAll('[data-space], [data-space-header], [aria-label="Spaces"], [title="New space"]').length`))
  if (n !== 0) throw new Error(`the sidebar shows ${n} parts of spaces`)
}

/** the window as it is drawn, scaled down and saved with a palette of 256 colours */
async function still(t, name, width) {
  await t.waitIdle()
  await sleep(2500) // the loading mark in the address field gives way to the site's icon
  await noSpaces(t)
  const raw = path.join(work, name + '.png')
  if (!(await t.capture(raw))) throw new Error('no picture of ' + name)
  const meta = await sharp(raw).metadata()
  if (meta.width !== width * 2) throw new Error(`${name} is ${meta.width} wide, not ${width * 2}`)
  const file = path.join(out, name + '.png')
  // twice the width a README column has; a window about that wide already is left as it is, which also packs better
  const image = meta.width > 2000 ? sharp(raw).resize({ width: 1700 }) : sharp(raw)
  await image.png({ palette: true, colours: 256, effort: 10, compressionLevel: 9, dither: 0.6 }).toFile(file)
  console.log(`pictures: ${name}.png ${kb(file)} KB`)
}

const shots = {
  async hero() {
    const t = await open({ width: 1440, height: 900, tab: 'halden' })
    try {
      await still(t, 'hero', 1440)
    } finally {
      await t.close()
    }
  },

  async sidebar() {
    const t = await open({ width: 1000, height: 800, tab: 'fav-radio' })
    try {
      await t.waitFor((s) => s.windows[0].media?.playing, 'the radio playing')
      await t.dispatch('tab.activate', { id: 'map' })
      await still(t, 'sidebar', 1000)
    } finally {
      await t.close()
    }
  },

  async split() {
    const t = await open({ width: 1440, height: 900, tab: 'halden' })
    try {
      await t.dispatch('split.add', { itemId: 'map' })
      await t.waitFor((s) => s.windows[0].paneRects.length === 2, 'two panes')
      await still(t, 'split', 1440)
    } finally {
      await t.close()
    }
  },

  async styles() {
    const t = await open({ width: 1440, height: 900, tab: 'docs' })
    try {
      await t.dispatch('style.save', { hostPattern: 'purlombe.example', enabled: true, colors: { bg: '#1d2a2b', fg: '#e8e4d8', accent: '#f0b567' }, font: "'Iowan Old Style', Georgia, serif", fontScale: 1.1 })
      await t.dispatch('style.panel')
      await still(t, 'styles', 1440)
    } finally {
      await t.close()
    }
  },

  async extensions() {
    const t = await open({ width: 1200, height: 750, tab: 'bowl' })
    try {
      const ids = []
      for (const dir of [words, notes]) {
        const got = await t.dispatch('extensions.loadUnpacked', { path: dir })
        if (!got?.id) throw new Error('extension not loaded: ' + JSON.stringify(got))
        ids.push(got.id)
      }
      await sleep(1500)
      await t.dispatch('extensions.openPopup', { id: ids[1] })
      await sleep(1000)
      await still(t, 'extensions', 1200)
    } finally {
      await t.close()
    }
  },

  // The command bar: open it, type, move to an open tab, go there. One capture per key; each is shown for its time below.
  async 'command-bar'() {
    const t = await open({ width: 1100, height: 688, tab: 'bowl' })
    try {
      const frames = []
      const frame = async (seconds) => {
        const file = path.join(work, `cb-${String(frames.length).padStart(3, '0')}.png`)
        if (!(await t.capture(file))) throw new Error('no frame')
        frames.push({ file, seconds })
      }
      const overlay = (events) => t.app.evaluate((_e, ev) => globalThis.__swyr.sendInput('overlay', ev), events)
      await t.dispatch('tab.activate', { id: 'map' })
      await t.waitIdle()
      await t.dispatch('tab.activate', { id: 'bowl' })
      await t.waitIdle()
      await sleep(900)
      await frame(0.9)
      await t.dispatch('commandbar.open', { mode: 'new' })
      await sleep(900)
      await frame(0.7)
      for (const c of 'lantern') {
        await overlay([{ type: 'keyDown', keyCode: c }, { type: 'char', keyCode: c }, { type: 'keyUp', keyCode: c }])
        await sleep(600)
        await frame(0.13)
      }
      frames.at(-1).seconds = 0.9
      const picked = () => t.app.evaluate(() => globalThis.__swyr.overlayEvalIn(globalThis.__swyr.getState().windows[0].id, `document.querySelector('[data-cmd-row][data-selected=true]')?.dataset.kind + ' ' + document.querySelector('[data-cmd-row][data-selected=true]')?.textContent`))
      for (let i = 0; i < 12 && !String(await picked()).startsWith('tab '); i++) {
        await overlay([{ type: 'keyDown', keyCode: 'Down' }, { type: 'keyUp', keyCode: 'Down' }])
        await sleep(300)
        await frame(0.18)
      }
      if (!String(await picked()).includes('Lantern Ridge map')) throw new Error('the row picked is ' + (await picked()))
      frames.at(-1).seconds = 0.8
      await overlay([{ type: 'keyDown', keyCode: 'Return' }, { type: 'char', keyCode: '\r' }, { type: 'keyUp', keyCode: 'Return' }])
      await t.waitFor((s) => s.windows[0].activeItemId === 'map' && !s.windows[0].overlay, 'the picked tab in front')
      await t.waitIdle()
      await sleep(900)
      await noSpaces(t)
      await frame(1.6)
      const list = path.join(work, 'frames.txt')
      fs.writeFileSync(list, frames.map((x) => `file '${x.file}'\nduration ${x.seconds}\n`).join('') + `file '${frames.at(-1).file}'\n`)
      const file = path.join(out, 'command-bar.gif')
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=20,scale=1000:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=200:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle', '-loop', '0', file])
      console.log(`pictures: command-bar.gif ${kb(file)} KB, ${frames.length} captures, ${frames.reduce((n, x) => n + x.seconds, 0).toFixed(1)} s`)
    } finally {
      await t.close()
    }
  }
}

for (const name of only) if (!shots[name]) throw new Error(`no picture named ${name}; there are ${Object.keys(shots).join(', ')}`)
for (const [name, make] of Object.entries(shots)) if (!only.length || only.includes(name)) await make()
server.close()
server.closeAllConnections()
process.exit(process.exitCode ?? 0)
