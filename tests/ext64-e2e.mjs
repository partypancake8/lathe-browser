// Extension fixes (BUGS.md rows 2140 and on). One hidden launch on a temporary profile folder. Nothing is fetched from
// the network: the store page and every other https page are answered by this run, and a package download fails.
//   T1  a store install does not write into the folder a link in place of the profile's staging folder points at
//   T2  the same when the folder that holds the staging folders is a link
//   T3  a link put in place of the staging folder during the download: nothing is removed through it
//   T4  a link put there while a profile's staging is cleared: nothing is removed through it
// EXT64_ONLY=T1,T4 runs only those parts; every part runs even when an earlier one failed, and the run fails at the end.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { launch, repo, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('ext64', 5)
const only = (process.env.EXT64_ONLY || '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const failures = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ext64: PASS', id, label)
  } catch (err) {
    console.log('ext64: FAIL', id, label, '\n  ', String(err?.stack || err).split('\n').slice(0, 14).join('\n   '))
    failures.push(id)
  }
}
async function until(get, ok, label, ms = 10000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await get()
    if (ok(v)) return v
    await sleep(100)
  }
  throw new Error(`timeout: ${label} (last ${JSON.stringify(v)?.slice(0, 300)})`)
}

const userData = tmpDir('swyr-ext64-')
const work = tmpDir('swyr-ext64-work-')
const storeLib = fs.readFileSync(path.join(repo, 'node_modules/electron-chrome-web-store/dist/cjs/browser/index.js'), 'utf8')
const STORE = /WEBSTORE_URL = "(https:\/\/[^"]+)"/.exec(storeLib)?.[1]
const PAGE = `<!doctype html><title>page</title><body style="margin:0;height:600px"><button id="add" style="position:fixed;left:20px;top:80px;width:200px;height:60px">Add</button>
<script>window.results = []
document.getElementById('add').onclick = () => {
  if (!window.chrome || !chrome.webstorePrivate) return void results.push('no store api')
  const m = JSON.stringify({ manifest_version: 3, name: 'ext64 store', version: '1.0.0' })
  chrome.webstorePrivate.beginInstallWithManifest3({ id: window.next, manifest: m, iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', localizedName: 'ext64 store' }, (r) => results.push(r))
}</script>`

/** a folder outside swyr's data with one file in a folder named `name` */
function outside(tag, name = crypto.randomUUID()) {
  const dir = path.join(work, tag)
  const file = path.join(dir, name, 'file.txt')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'x')
  return { dir, file, name }
}

const t = await launch({ userData, log: process.env.SWYR_TEST_LOG === '1' })
const ev = (fn, arg) => t.app.evaluate(fn, arg)
try {
  const s0 = await t.waitFor((s) => s.windows?.length >= 1 && s.profiles?.length >= 1, 'started')
  const profile = s0.profiles.find((p) => !p.incognito)
  const partition = profile.partition || `persist:profile-${profile.id}`
  const holder = path.join(userData, 'extension-staging')
  const staging = path.join(holder, profile.id)
  await ev(
    ({ session }, [p, html]) =>
      session.fromPartition(p).protocol.handle('https', (req) =>
        new URL(req.url).pathname.endsWith('.png') || req.url.includes('favicon') ? new Response(null, { status: 404 }) : new Response(html, { headers: { 'content-type': 'text/html' } })
      ),
    [partition, PAGE]
  )
  // the main process's fetch, which the store library downloads with, reaches nothing: each request is noted and fails
  await ev(async () => {
    await (await globalThis.fetch('data:,x')).text()
    const key = Symbol.for('undici.globalDispatcher.1')
    if (typeof globalThis[key]?.dispatch !== 'function') throw new Error('no global fetch dispatcher')
    globalThis.__downloads = []
    globalThis[key] = {
      dispatch(opts) {
        globalThis.__downloads.push(String(opts.origin) + opts.path)
        globalThis.__onDownload?.()
        throw new Error('no network in this run')
      }
    }
  })
  const open = async (url) => {
    const id = await t.dispatch('tab.new', { url })
    await t.waitFor((s) => s.items.find((i) => i.id === id)?.title === 'page', 'loaded ' + url)
    await sleep(300)
    return id
  }
  const inPage = (start, js) =>
    ev(({ webContents }, [p, c]) => webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))?.executeJavaScript(c, true) ?? null, [start, js])
  /** a click in the page at this address */
  const click = (start, x, y) =>
    ev(
      async ({ webContents }, [p, x, y]) => {
        const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(p))
        wc.debugger.attach('1.3')
        try {
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
            await new Promise((r) => setTimeout(r, 80))
          }
        } finally {
          wc.debugger.detach()
        }
      },
      [start, x, y]
    )

  // ======================================================================= staging
  /**
   * Add to Chrome, answered with Add; the download fails. `during`: { root, to } puts a link to `to` in place of the
   * folder `root` as the download starts, with a record and a folder there of the names in `root`
   */
  async function install(during) {
    await ev((_e, d) => {
      const fs = process.getBuiltinModule('node:fs')
      const path = process.getBuiltinModule('node:path')
      globalThis.__downloads.length = 0
      globalThis.__onDownload = d && (() => {
        globalThis.__onDownload = null
        const record = fs.readFileSync(path.join(d.root, 'pending.json'), 'utf8')
        for (const name of JSON.parse(record)) {
          fs.mkdirSync(path.join(d.to, name))
          fs.writeFileSync(path.join(d.to, name, 'file.txt'), 'x')
        }
        fs.writeFileSync(path.join(d.to, 'pending.json'), record)
        fs.renameSync(d.root, d.root + '-aside')
        fs.symlinkSync(d.to, d.root)
      })
    }, during ?? null)
    const id = [...crypto.randomBytes(32)].map((b) => String.fromCharCode(97 + (b % 16))).join('')
    await ev((_e, a) => globalThis.__swyr.storeInstallAnswers(a), ['add'])
    const before = await inPage(STORE, `window.next = '${id}'; results.length`)
    const logged = (await ev(() => globalThis.__swyr.storeInstallLog())).length
    await click(STORE, 120, 110)
    await until(() => inPage(STORE, 'results.length'), (n) => n > before, 'the store answered', 20000)
    return { log: (await ev(() => globalThis.__swyr.storeInstallLog())).slice(logged), downloads: await ev(() => globalThis.__downloads) }
  }
  const unlink = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && fs.unlinkSync(p)

  await open(`${STORE}/detail/ext64`)

  await part('T1', "a store install writes nothing through a link in place of the profile's staging folder", async () => {
    const o = outside('t1')
    fs.mkdirSync(holder, { recursive: true })
    if (fs.existsSync(staging)) fs.renameSync(staging, path.join(work, 't1-old'))
    fs.symlinkSync(o.dir, staging)
    try {
      const r = await install()
      assert.deepEqual(fs.readdirSync(o.dir), [o.name], 'something was written there')
      assert.deepEqual([r.log.at(-1)?.added, r.downloads], [false, []], JSON.stringify(r))
    } finally {
      unlink(staging)
    }
  })

  await part('T2', 'nor through a link in place of the folder that holds the staging folders', async () => {
    const o = outside('t2')
    if (fs.existsSync(holder)) fs.renameSync(holder, path.join(work, 't2-old'))
    fs.symlinkSync(o.dir, holder)
    try {
      await install()
      assert.deepEqual(fs.readdirSync(o.dir), [o.name], 'something was written there')
    } finally {
      unlink(holder)
    }
  })

  await part('T3', 'a link put in place of the staging folder during the download is not followed', async () => {
    const dir = path.join(work, 't3')
    fs.mkdirSync(dir)
    try {
      const r = await install({ root: staging, to: dir })
      assert.equal(r.downloads.length > 0, true, 'precondition: a download began')
      const [name] = JSON.parse(fs.readFileSync(path.join(dir, 'pending.json'), 'utf8'))
      assert.ok(name, 'the record there was changed')
      assert.equal(fs.existsSync(path.join(dir, name, 'file.txt')), true, 'the folder there was removed')
    } finally {
      unlink(staging)
    }
  })

  await part('T4', 'a link put there while staging is cleared is not followed', async () => {
    const o = outside('t4')
    // a new profile: its staging is cleared when it is first used
    const id = await t.dispatch('profile.new', { name: 'later' })
    const root = path.join(holder, id)
    const staged = path.join(root, o.name)
    fs.mkdirSync(staged, { recursive: true })
    fs.writeFileSync(path.join(root, 'pending.json'), JSON.stringify([o.name]))
    // the folder is replaced when its record is read, which is after it was found to be no link
    await ev(
      (_e, [root, to]) => {
        const fs = process.getBuiltinModule('node:fs')
        const read = fs.readFileSync
        globalThis.__swapped = false
        fs.readFileSync = function (p, ...a) {
          const r = read.call(fs, p, ...a)
          if (String(p).endsWith('pending.json')) {
            fs.readFileSync = read
            fs.renameSync(root, root + '-aside')
            fs.symlinkSync(to, root)
            globalThis.__swapped = true
          }
          return r
        }
      },
      [root, o.dir]
    )
    const plain = path.join(work, 'plain')
    fs.mkdirSync(plain)
    fs.writeFileSync(path.join(plain, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ext64 plain', version: '1.0' }))
    assert.ok((await t.dispatch('extensions.loadUnpacked', { path: plain, profileId: id }))?.id)
    assert.equal(await ev(() => globalThis.__swapped), true, 'precondition: the folder was replaced')
    assert.equal(fs.existsSync(o.file), true, "the link's target was emptied")
    assert.equal(fs.existsSync(path.join(root + '-aside', o.name)), false, 'the staged package is still there')
  })
} finally {
  await t.close().catch((e) => {
    console.log('ext64:', String(e?.message ?? e))
    failures.push('close')
  })
}

if (failures.length) {
  console.log(`ext64: ${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ext64: all passed')
