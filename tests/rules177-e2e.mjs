// Link Rules, and what an import says when it fails or leaves something out. Hidden launches with a temporary home folder:
// what an import reads by itself there is a file this test made, or none. Local pages.
//   A1  Remove in Settings takes away that rule, and not another one for the same site
//   A2  a saved rule without an id gets one at the start, and Remove takes away that one alone
//   B1  a link from another app with the words of a wildcard rule in its path stays where it is; one the rule is for, and
//       one to the host and port of a rule, go to the rule's space
//   C1  File > Import: each import that fails says why in the window
//   C2  the command bar: the same, in the window it was opened in
//   C3  with no window open, the window that opens for the import says it
//   C4  Settings shows the reason itself, and there is no second message
//   C5  Import lathe Data with a page that stays, and Safari bookmarks the system does not let it read; a long reason is
//       in view
//   C6  each import with a file the system does not let it read: Chrome bookmarks, the sidebar and Chrome history from the
//       menu bar, Firefox bookmarks and lathe data as the menu asks for them
//   C7  each import with a folder and with a text file: a fixed message without a path or system text. A folder could not
//       be read and the text file is of another kind, but Import lathe Data has one message for both
//   C8  an error nobody expected, while lathe data is checked and while bookmarks or history are added, says that the
//       import could not check the file or stopped, without the error's text
//   C9  a sidebar file too large to be read as text: the same
//   D1  bookmarks past the limit of one import: the message says how many were left out, for each browser
//   D2  the welcome guide says it too
// A test run shows no file panel: an import that would ask for a file fails with a message for tests.
// RULES_ONLY=A1[,C2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('rules177', 8)
const only = (process.env.RULES_ONLY || '').split(',').filter(Boolean)
const failed = []

const DRAFT = `<!doctype html><title>Draft</title><p>text kept in script</p><script>addEventListener('beforeunload', (e) => { if (e.isTrusted) { e.preventDefault(); e.returnValue = '' } })</script>`
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(req.url === '/draft' ? DRAFT : `<!doctype html><title>${req.url}</title><p>page</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const PORT = server.address().port

// ----- the home folder of every launch, and the files to import
const home = tmpDir('swyr-rules177-home-')
const files = tmpDir('swyr-rules177-files-')
const inHome = (...p) => {
  const f = path.join(home, 'Library', ...p)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  return f
}
const locked = (f) => {
  fs.writeFileSync(f, 'x')
  fs.chmodSync(f, 0o000)
  return f
}
const count = (n, make) => Array.from({ length: n }, (_, i) => make(`https://kept.example/${i}`, `Page ${i}`))
const chromeFile = (f, n) => {
  // some in a folder, and one that is no web address, which is not counted
  const url = (u, name) => ({ type: 'url', url: u, name })
  const all = [...count(n, url)]
  const children = [{ type: 'folder', name: 'Work', children: all.slice(0, 10) }, { type: 'url', url: 'javascript:void 0', name: 'Script' }, ...all.slice(10)]
  fs.writeFileSync(f, JSON.stringify({ roots: { bookmark_bar: { type: 'folder', children } } }))
  return f
}
function safariFile(f, n) {
  const leaf = (URLString, title) => ({ WebBookmarkType: 'WebBookmarkTypeLeaf', URLString, URIDictionary: { title } })
  fs.writeFileSync(f + '.json', JSON.stringify({ WebBookmarkType: 'WebBookmarkTypeList', Children: [{ WebBookmarkType: 'WebBookmarkTypeList', Title: 'BookmarksBar', Children: count(n, leaf) }] }))
  execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', f, f + '.json'])
  return f
}
function firefoxFile(f, n) {
  const db = new DatabaseSync(f)
  db.exec(`CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_date INTEGER);
    CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, guid TEXT);
    INSERT INTO moz_bookmarks VALUES (1, 2, NULL, 0, 0, 'toolbar', 'toolbar_____'); BEGIN;`)
  const place = db.prepare('INSERT INTO moz_places (id, url, title) VALUES (?, ?, ?)')
  const mark = db.prepare('INSERT INTO moz_bookmarks VALUES (?, 1, ?, 1, ?, ?, ?)')
  count(n, (url, title) => [url, title]).forEach(([url, title], i) => {
    place.run(i + 1, url, title)
    mark.run(i + 2, i + 1, i, title, `guid${i}`)
  })
  db.exec('COMMIT')
  db.close()
  return f
}
function historyFile(f) {
  const db = new DatabaseSync(f)
  db.exec("CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_time INTEGER); INSERT INTO urls VALUES (1, 'https://visited.example/', 'Visited', 13400000000000000)")
  db.close()
  return f
}

async function until(fn, label, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  throw new Error('timeout waiting for ' + label)
}

async function start(options = {}) {
  const real = process.env.HOME
  process.env.HOME = home
  let t
  try {
    t = await launch(options)
  } finally {
    process.env.HOME = real
  }
  const ev = (fn, arg) => t.app.evaluate(fn, arg)
  // nothing below may look at the person's own browsers
  assert.equal(await ev(() => process.getBuiltinModule('node:os').homedir()), home, 'the home folder of the app')
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await ev(({ app }) => {
    // (a test run quits with its last window)
    app.removeAllListeners('window-all-closed').on('window-all-closed', () => undefined)
    globalThis.__swyr.setSourceApp(null)
  })
  const h = {
    t,
    ev,
    state: () => t.state(),
    inWin: (w, command, payload = {}) => ev((_e, [i, c, p]) => globalThis.__swyr.dispatchIn(i, c, p), [w, command, payload]),
    overlay: async (w) => (await t.state()).windows.find((x) => x.id === w)?.overlay ?? null,
    /** run code in the page at an address */
    page: (prefix, code) =>
      ev(({ webContents }, [p, c]) => webContents.getAllWebContents().find((x) => !x.isDestroyed() && x.getURL().startsWith(p))?.executeJavaScript(c, true) ?? null, [prefix, code]),
    /** choose an item of the menu bar */
    choose: (name) =>
      ev(({ Menu }, n) => {
        let menu = Menu.getApplicationMenu()
        let it
        for (const s of n.split(' > ')) {
          it = menu.items.find((m) => m.label === s && m.visible)
          if (!it) throw new Error('no item ' + n)
          menu = it.submenu
        }
        if (!it.enabled) throw new Error('disabled: ' + n)
        it.click()
      }, name),
    /** the message a window shows, taken away once read */
    said: async (w, what) => {
      const o = await until(async () => {
        const x = await h.overlay(w)
        return x?.kind === 'toast' ? x : null
      }, `a message: ${what}`, 5000)
      await h.inWin(w, 'overlay.close')
      return o.message
    },
    /** no message comes in any window */
    silent: async (what) => {
      for (let i = 0; i < 15; i++) {
        for (const w of (await h.state()).windows) assert.notEqual(w.overlay?.kind, 'toast', `${what}: ${w.overlay?.message}`)
        await sleep(100)
      }
    },
    link: (url) => ev(({ app }, u) => void app.emit('open-url', { preventDefault: () => undefined }, u), url)
  }
  h.W = (await t.state()).windows[0].id
  return h
}

async function part(name, title, fn, options) {
  if (only.length && !only.includes(name)) return
  console.log(`step ${name} ${title}`)
  let h
  try {
    h = await start(options?.())
    await fn(h)
    console.log(`ok ${name}`)
  } catch (e) {
    failed.push(name)
    console.log(`FAILED ${name} ${title}: ${e.stack ?? e}`)
  } finally {
    await h?.t.close()
  }
}

/** a second space beside the first; both ids */
async function twoSpaces(h) {
  await h.t.dispatch('settings.set', { spacesEnabled: true })
  const s = await h.state()
  const home = s.windows[0].activeSpaceId
  const side = await h.t.dispatch('space.new', { name: 'Side', activate: false })
  assert.ok(side && side !== home)
  return { home, side }
}

const rulesPage = async (h) => {
  await h.inWin(h.W, 'tab.new', { url: 'swyr://settings/#linkrules' })
  await until(() => h.page('swyr://settings', `!!document.querySelector('[data-setting="linkRuleNew"]')`), 'the rules in Settings')
}
/** press Remove in the row of a rule */
const remove = (h, label) =>
  until(
    () =>
      h.page('swyr://settings', `(() => {
        const name = [...document.querySelectorAll('*')].find((e) => !e.children.length && e.textContent === ${JSON.stringify(label)})
        for (let e = name; e; e = e.parentElement) {
          const b = [...e.querySelectorAll('button')].filter((x) => x.textContent.trim() === 'Remove')
          if (b.length) return b.length === 1 && (b[0].click(), true)
        }
        return false
      })()`),
    'Remove of ' + label
  )
const names = async (h) => (await h.state()).settings.linkRules.map((r) => [r.pattern, r.sourceApp ?? ''].join(' '))

await part('A1', 'Remove takes away one rule of two for the same site', async (h) => {
  const { home, side } = await twoSpaces(h)
  const add = (sourceApp, spaceId) => h.t.dispatch('linkRules.add', { pattern: 'shared.example', sourceApp, spaceId })
  const slack = await add('Slack', side)
  const mail = await add('Mail', home)
  await add('', side)
  assert.ok(slack && mail)
  await rulesPage(h)
  await remove(h, 'shared.example from Slack')
  await until(async () => !(await h.state()).settings.linkRules.some((r) => r.id === slack), 'the rule to go')
  assert.deepEqual(await names(h), ['shared.example Mail', 'shared.example '], 'the other rules')
  assert.equal((await h.state()).settings.linkRules[0].id, mail)
  assert.equal(await h.t.dispatch('linkRules.remove', { id: 'rule_none', pattern: 'shared.example' }), false, 'an id that is not there')
  assert.equal((await names(h)).length, 2)
})

const old = tmpDir('swyr-rules177-old-')
await part('A2', 'a saved rule without an id', async (h) => {
  const { side } = await twoSpaces(h)
  await h.t.dispatch('linkRules.add', { pattern: 'old.example', spaceId: side })
  await h.t.dispatch('linkRules.add', { pattern: 'old.example', sourceApp: 'Mail', spaceId: side })
  await h.t.close()
  const file = path.join(old, 'state.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  const list = (saved.state ?? saved).settings.linkRules
  assert.equal(list.length, 2)
  for (const r of list) delete r.id
  fs.writeFileSync(file, JSON.stringify(saved))
  const again = await start({ userData: old })
  try {
    const ids = (await again.state()).settings.linkRules.map((r) => r.id)
    assert.ok(ids.length === 2 && ids.every(Boolean) && ids[0] !== ids[1], JSON.stringify(ids))
    await rulesPage(again)
    await remove(again, 'old.example')
    await until(async () => !(await again.state()).settings.linkRules.some((r) => r.id === ids[0]), 'the rule to go')
    assert.deepEqual(await names(again), ['old.example Mail'])
  } finally {
    await again.t.close()
  }
}, () => ({ userData: old }))

await part('B1', 'where a link from another app goes', async (h) => {
  const { home, side } = await twoSpaces(h)
  const goes = async (url) => {
    await h.t.dispatch('space.switch', { id: home })
    await h.link(url)
    return (await until(async () => (await h.state()).items.find((i) => i.url === url), 'the tab of ' + url)).spaceId === side ? 'side' : 'home'
  }
  const rule = async (pattern) => {
    for (const r of (await h.state()).settings.linkRules) await h.t.dispatch('linkRules.remove', { id: r.id })
    assert.ok(await h.t.dispatch('linkRules.add', { pattern, spaceId: side }), pattern)
  }
  await rule('*.allowed.example/maps*')
  assert.equal(await goes(`http://127.0.0.1:${PORT}/x.allowed.example/maps`), 'home', 'the words of the rule in the path of another site')
  await rule('127.0.*/maps*')
  assert.equal(await goes(`http://127.0.0.1:${PORT}/maps/one`), 'side', 'a * in the host and in the path')
  assert.equal(await goes(`http://127.0.0.1:${PORT}/other/maps`), 'home', 'another path')
  await rule(`localhost:${PORT}`)
  assert.equal(await goes(`http://localhost:${PORT}/port`), 'side', 'the host and port of the rule')
  assert.equal(await goes(`http://127.0.0.1:${PORT}/port`), 'home', 'the port at another host')
  await rule(`localhost:${PORT + 1}`)
  assert.equal(await goes(`http://localhost:${PORT}/port2`), 'home', 'another port')
})

const NO_CHROME = 'No Chrome bookmarks file was found. Is Chrome installed with a Default profile?'
const BLOCKED = 'macOS blocked reading that file. Give lathe Full Disk Access in System Settings, or choose a copy of the file.'

await part('C1', 'an import from the menu bar that fails says why', async (h) => {
  locked(inHome('Safari', 'History.db'))
  const says = {
    'File > Import from Arc…': 'No sidebar file was found at that path.',
    'File > Import Bookmarks > From Chrome…': NO_CHROME,
    'File > Import Bookmarks > From Safari…': 'Pass a Safari bookmarks file path in test mode.',
    'File > Import Bookmarks > From Firefox…': 'Pass a Firefox bookmarks file path in test mode.',
    'File > Import History > From Chrome': 'No history file was found at that path.',
    'File > Import History > From Firefox': 'No history file was found for that browser.',
    'File > Import History > From Safari': BLOCKED,
    'File > Import lathe Data…': 'a path is required in test mode'
  }
  const got = {}
  for (const item of Object.keys(says)) {
    await h.choose(item)
    got[item] = await h.said(h.W, item).catch((e) => e.message)
  }
  assert.deepEqual(got, says)
})

await part('C2', 'an import from the command bar that fails says why, in its own window', async (h) => {
  const second = await h.inWin(h.W, 'window.new').then(() => h.t.waitFor((s) => s.windows.length === 2, 'a second window')).then((s) => s.windows.find((w) => w.id !== h.W).id)
  for (const [w, other] of [[second, h.W], [h.W, second]]) {
    await h.inWin(w, 'commandbar.open', { mode: 'new' })
    const inBar = (code) => h.ev((_e, [i, c]) => globalThis.__swyr.overlayEvalIn(i, c), [w, code])
    await until(() => inBar(`!!document.querySelector('[cmdk-input], input')`), 'the command bar')
    await inBar(`(() => { const i = document.querySelector('[cmdk-input], input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'import bookmarks from chrome'); i.dispatchEvent(new Event('input', { bubbles: true })); return 1 })()`)
    await until(() => inBar(`(() => { const r = [...document.querySelectorAll('[cmdk-item]')].find((x) => x.textContent.includes('Import Bookmarks from Chrome')); r?.click(); return !!r })()`), 'the command in the bar')
    const message = await until(async () => {
      const o = await h.overlay(w)
      return o?.kind === 'toast' ? o.message : null
    }, 'a message', 5000)
    assert.equal(message, NO_CHROME)
    assert.notEqual((await h.overlay(other))?.kind, 'toast', 'the message is in the other window too')
    await h.inWin(w, 'overlay.close')
  }
})

await part('C3', 'an import chosen with no window open says why in the window that opens', async (h) => {
  await h.ev(({ BaseWindow }) => BaseWindow.getAllWindows().forEach((w) => w.close()))
  await h.t.waitFor((s) => s.windows.length === 0, 'no window')
  await sleep(200)
  await h.choose('File > Import Bookmarks > From Chrome…')
  const s = await h.t.waitFor((x) => x.windows.length > 0, 'a window')
  assert.equal(s.windows.length, 1)
  assert.equal(await h.said(s.windows[0].id, 'no window'), NO_CHROME)
})

await part('C4', 'Settings shows the reason itself, with no second message', async (h) => {
  await h.inWin(h.W, 'tab.new', { url: 'swyr://settings/#advanced' })
  await until(() => h.page('swyr://settings', `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Choose File…'); b?.click(); return !!b })()`), 'the button')
  await until(() => h.page('swyr://settings', `document.body.innerText.includes('No sidebar file was found at that path.')`), 'the reason in Settings')
  await h.silent('from Settings')
})

await part('C5', 'a page that stays, a file that may not be read, and a long message', async (h) => {
  const file = path.join(files, 'export.json')
  assert.equal(await h.t.dispatch('data.export', { path: file }), file)
  const url = `http://127.0.0.1:${PORT}/draft`
  await h.inWin(h.W, 'tab.new', { url })
  await until(() => h.page(url, 'document.title === "Draft"'), 'the draft')
  await h.page(url, 'addEventListener("mousedown", () => { window.clicked = true }); 1')
  await until(async () => {
    await h.ev((_e, w) => globalThis.__swyr.sendInputIn(w, 'page', [{ type: 'mouseDown', x: 60, y: 30, button: 'left', clickCount: 1 }, { type: 'mouseUp', x: 60, y: 30, button: 'left', clickCount: 1 }]), h.W)
    await sleep(200)
    return h.page(url, 'window.clicked === true')
  }, 'a click in the draft')
  await h.ev(() => globalThis.__swyr.leaveAnswers(['stay']))
  // (as the menu asks for it, with the file a panel would give)
  const stays = 'Nothing was imported: a page with unsaved work is still open.'
  assert.deepEqual(await h.inWin(h.W, 'data.import', { path: file, tell: true }), { error: stays })
  assert.equal(await h.said(h.W, 'the page that stays'), stays)

  const r = await h.inWin(h.W, 'import.safari', { path: locked(path.join(files, 'Locked.plist')), tell: true })
  assert.match(r.error, /^macOS blocked reading the Safari bookmarks\. Give lathe Full Disk Access/)
  const at = await until(
    () =>
      h.ev((_e, [i, m]) => globalThis.__swyr.overlayEvalIn(i, `(() => {
        const e = [...document.querySelectorAll('div')].find((x) => !x.children.length && x.textContent === ${JSON.stringify(m)})
        if (!e) return null
        const r = document.createRange()
        r.selectNodeContents(e)
        const b = r.getBoundingClientRect()
        return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: innerWidth, h: innerHeight }
      })()`), [h.W, r.error]),
    'the message on its view'
  )
  assert.ok(at.top >= 0 && at.left >= 0 && at.bottom <= at.h && at.right <= at.w, 'part of the text is cut off: ' + JSON.stringify(at))
  assert.equal(await h.said(h.W, 'the locked file'), r.error)
})

/** the answer of an import asked for as the menu does, which the window must show too */
const refused = async (h, command, payload) => {
  const r = await h.inWin(h.W, command, { ...payload, tell: true }).catch((e) => ({ error: 'threw: ' + e.message }))
  const message = await h.said(h.W, command).catch((e) => e.message)
  return message === r?.error ? message : `answer ${JSON.stringify(r)}, message ${message}`
}

await part('C6', 'a file the system does not let lathe read', async (h) => {
  const support = (...p) => inHome('Application Support', ...p)
  const kept = [support('Arc', 'StorableSidebar.json'), support('Google', 'Chrome', 'Default', 'Bookmarks'), support('Google', 'Chrome', 'Default', 'History')]
  kept.forEach(locked)
  try {
    const got = {}
    for (const item of ['File > Import from Arc…', 'File > Import Bookmarks > From Chrome…', 'File > Import History > From Chrome']) {
      await h.choose(item)
      got[item] = await h.said(h.W, item).catch((e) => e.message)
    }
    got.data = await refused(h, 'data.import', { path: locked(path.join(files, 'Locked.json')) })
    got.firefox = await refused(h, 'import.firefox', { path: locked(path.join(files, 'Locked.sqlite')) })
    assert.deepEqual(got, {
      'File > Import from Arc…': BLOCKED,
      'File > Import Bookmarks > From Chrome…': BLOCKED,
      'File > Import History > From Chrome': BLOCKED,
      data: BLOCKED,
      firefox: 'macOS blocked reading the Firefox bookmarks. Give lathe Full Disk Access in System Settings, Privacy & Security, then try again.'
    })
  } finally {
    for (const f of kept) fs.rmSync(f, { force: true })
  }
})

const COMMANDS = ['import.arc', 'import.chrome', 'import.safari', 'import.firefox', 'import.history', 'data.import']
await part('C7', 'a folder, and a file of another kind', async (h) => {
  const text = path.join(files, 'notes.txt')
  fs.writeFileSync(text, 'some text, nothing to import')
  const got = { folder: {}, text: {} }
  for (const command of COMMANDS) {
    got.folder[command] = await refused(h, command, { path: files })
    got.text[command] = await refused(h, command, { path: text })
  }
  const unread = 'That file could not be read.'
  assert.deepEqual(got, {
    folder: { 'import.arc': unread, 'import.chrome': unread, 'import.safari': unread, 'import.firefox': unread, 'import.history': unread, 'data.import': 'That file is not a lathe data export.' },
    text: {
      'import.arc': 'That file is not a sidebar export.',
      'import.chrome': 'That file is not a Chrome bookmarks file.',
      'import.safari': 'That file is not a Safari bookmarks file.',
      'import.firefox': 'That file is not a Firefox bookmarks file.',
      'import.history': 'That file is not a browser history database.',
      'data.import': 'That file is not a lathe data export.'
    }
  })
})

await part('C8', 'an import that meets an error nobody expected', async (h) => {
  // (making an id fails: a link rule in the file gets one while the file is checked, a bookmark while it is added)
  const { home } = await twoSpaces(h)
  assert.ok(await h.t.dispatch('linkRules.add', { pattern: 'kept.example', spaceId: home }))
  const file = path.join(files, 'rule.json')
  assert.equal(await h.t.dispatch('data.export', { path: file }), file)
  const bookmarks = chromeFile(path.join(files, 'Few'), 20)
  const before = (await h.state()).items.length
  await h.ev(() => {
    const crypto = process.getBuiltinModule('node:crypto')
    globalThis.realUUID = crypto.randomUUID
    crypto.randomUUID = () => {
      throw new Error("EIO: open '/private/secret'")
    }
  })
  let got
  try {
    got = [await refused(h, 'data.import', { path: file }), await refused(h, 'import.chrome', { path: bookmarks })]
  } finally {
    await h.ev(() => void (process.getBuiltinModule('node:crypto').randomUUID = globalThis.realUUID))
  }
  // (history makes no ids: looking for a visit that is there already fails, which comes after the file was read)
  const visits = historyFile(path.join(files, 'History'))
  for (const code of ['', 'EIO']) {
    await h.ev((_e, c) => {
      globalThis.realHas = Set.prototype.has
      Set.prototype.has = function (x) {
        if (typeof x === 'string' && x.startsWith('https://visited.example/') && x.includes('\u0000')) throw Object.assign(new Error("EIO: open '/private/secret'"), c ? { code: c } : {})
        return globalThis.realHas.call(this, x)
      }
    }, code)
    try {
      got.push(await refused(h, 'import.history', { path: visits }))
    } finally {
      await h.ev(() => void (Set.prototype.has = globalThis.realHas))
    }
  }
  const stopped = 'The import stopped before it was done.'
  assert.deepEqual(got, ['Nothing was imported: lathe could not check that file.', stopped, stopped, stopped])
  assert.equal((await h.state()).items.length, before)
  assert.equal((await h.inWin(h.W, 'import.history', { path: visits })).added, 1, 'the same file with nothing in the way')
})

await part('C9', 'a sidebar file too large to be read as text', async (h) => {
  // (all of it a hole: it takes no room on the disk)
  const big = path.join(files, 'Big.json')
  fs.writeFileSync(big, '')
  fs.truncateSync(big, 600 * 1024 * 1024)
  try {
    assert.equal(await refused(h, 'import.arc', { path: big }), 'That file could not be read.')
  } finally {
    fs.rmSync(big)
  }
})

await part('D1', 'an import of more bookmarks than it takes says how many were left out', async (h) => {
  const sources = { chrome: chromeFile(path.join(files, 'Bookmarks'), 2500), safari: safariFile(path.join(files, 'Bookmarks.plist'), 2300), firefox: firefoxFile(path.join(files, 'places.sqlite'), 2001) }
  const got = {}
  for (const [name, file] of Object.entries(sources)) {
    const r = await h.inWin(h.W, 'import.' + name, { path: file })
    assert.equal(r.bookmarks, 2000, name + ' ' + JSON.stringify(r))
    got[name] = [r.leftOut, await h.said(h.W, name).catch((e) => e.message)]
  }
  assert.deepEqual(got, {
    chrome: [500, 'Imported 2000 bookmarks. 500 more were left out: one import takes 2000 at most'],
    safari: [300, 'Imported 2000 bookmarks. 300 more were left out: one import takes 2000 at most'],
    firefox: [1, 'Imported 2000 bookmarks. 1 more was left out: one import takes 2000 at most']
  })
  const r = await h.inWin(h.W, 'import.chrome', { path: chromeFile(path.join(files, 'Whole'), 2000) })
  assert.deepEqual([r.bookmarks, r.leftOut], [2000, 0], 'a file with as many as one import takes')
})

await part('D2', 'the welcome guide says how many bookmarks were left out', async (h) => {
  chromeFile(inHome('Application Support', 'Google', 'Chrome', 'Default', 'Bookmarks'), 2345)
  await h.t.dispatch('onboarding.open')
  const press = (label) => until(() => h.page('swyr://onboarding', `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)} && !x.disabled); b?.click(); return !!b })()`), label)
  const text = () => h.page('swyr://onboarding', 'document.body.innerText')
  for (let i = 0; i < 3 && !(await text().catch(() => ''))?.includes('Bring your tabs'); i++) {
    await press((await until(() => h.page('swyr://onboarding', `[...document.querySelectorAll('button')].map((b) => b.textContent.trim()).find((x) => /^(Continue|Next|Get started)/i.test(x)) ?? null`), 'the next step')))
    await sleep(400)
  }
  await press('From Chrome')
  const line = await until(async () => /Imported \d+ bookmarks.*/.exec((await text()) ?? '')?.[0], 'the result')
  assert.equal(line, 'Imported 2000 bookmarks. 345 more were left out: one import takes 2000 at most.')
})

server.close()
if (failed.length) {
  console.log(`rules177: failed: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('rules177: all passed')
process.exit(0)
