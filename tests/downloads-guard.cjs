// A net under the tests' downloads, not a wall. What keeps the downloads of a test run out of the real Downloads folder is
// the default folder set in src/main/index.ts; this file catches some mistakes on top of that.
//
// It is loaded with -r before the app's own code, in the unpackaged apps started by tests/harness.mjs launch() and by the
// files listed at guardArgs there. In the app's main process it judges, before they run:
//   - the fs calls listed at WRITES below and mkdtempDisposable, by the paths they are given, and files opened for
//     writing by path (fs.open, fs.createWriteStream)
//   - the path a download is given to be saved at, and the app's downloads folder at the start, with the one in the
//     saved settings
// Judged is the place the system goes to, links followed. For fs.cp, cpSync and promises.cp also a link at the path itself,
// and the place the text of the path names: the files of a copied folder can go there ("link/../x").
// A path is refused also when a name in it, where a link would be followed, cannot be looked up (it is too long, or in a
// folder with no access).
// A refused path ends the app (SIGKILL) and is written to stderr and to the file named in SWYR_TEST_REFUSED.
//
// Allowed for downloads, for a file moved out of these folders (Save As), and for a name that starts with
// .swyr-saving- (a Save As on its way to another disk):
//   - the temporary folder
//   - the data folder in SWYR_USER_DATA, which whoever starts the app chooses
// Allowed for the other listed calls: those, and
//   - this repository
//   - /dev
//   - the output folders in SWYR_TEST_OUT
// A path in the real Downloads folder is refused also when it is in one of these.
//
// Not judged:
//   - other processes, those the app starts (native messaging hosts) among them, and worker threads
//   - calls on a file that is already open (fchmod, fchown, futimes, the methods of a FileHandle)
//   - node:sqlite, v8.writeHeapSnapshot, process.report.writeReport
//   - fs.readFile called with a writing flag, and fs.readFileSync called with one and utf8 as its encoding
//   - links inside a folder that fs.cpSync copies into, when Node copies without the calls above (as it does with no filter)
//   - a path given as a plain Uint8Array, and what is read or copied from
//   - hard links: a file that has another name elsewhere is judged by the name used
//   - files the engine writes itself, other than a download at the path it is given
//   - packaged apps, which take no -r
/* eslint-disable @typescript-eslint/no-require-imports -- loaded with -r, so CommonJS */
/* global require, process, __dirname, URL, Buffer */
const { app } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { fileURLToPath } = require('node:url')

// as they were before the calls are wrapped below, and before a test replaces process.kill
const { closeSync, openSync, readlinkSync, writeSync } = fs
const kill = process.kill.bind(process)

/** macOS also names a folder by number, /.vol/<device>/<inode>: the folder's own path, when there is such a folder */
function named(full) {
  if (!/^\/\.vol\/\d+\/\d+$/i.test(full)) return full
  const cwd = process.cwd()
  try {
    process.chdir(full)
    return process.cwd()
  } catch {
    return full // no such folder
  } finally {
    process.chdir(cwd)
  }
}

const parts = (p) => p.split('/').filter((c) => c && c !== '.')
/** what reading a link says of a name that is no link, that is not there, or that is in something that is no folder */
const NO_LINK = ['EINVAL', 'ENOENT', 'ENOTDIR']
/**
 * the place a path names: from the root, one name at a time, each link followed before the next name, so ".." after a
 * link is the parent of where the link points. What is not there yet is added as it is written: a link to something not
 * made counts as where it points. `last` false: a link that is the last name is not followed, unless the path ends in
 * "/" or "/.". `unread`: the error for a name that could not be looked up (too long, in a folder with no access), so that
 * a link there would not have been seen; the name is then added as it is written
 */
function walk(p, last = true) {
  const todo = parts(p.startsWith('/') ? p : process.cwd() + '/' + p)
  if (/\/\.?$/.test(p)) last = true
  let at = '/'
  let unread
  for (let links = 0; todo.length; ) {
    const name = todo.shift()
    if (name === '..') {
      at = path.dirname(at)
      continue
    }
    const next = named(path.join(at, name))
    let to
    try {
      if (links < 64 && (todo.length || last)) to = readlinkSync(next)
    } catch (err) {
      if (!NO_LINK.includes(err.code)) unread ??= err.code ?? String(err)
    }
    if (to === undefined) at = next
    else {
      links++
      if (to.startsWith('/')) at = '/'
      todo.unshift(...parts(to))
    }
  }
  return { at, unread }
}
const real = (p, last) => walk(p, last).at
const inside = (p, dir) => (p + path.sep).toLowerCase().startsWith((dir + path.sep).toLowerCase())

// SWYR_TEST_STAND_IN: a folder treated as the real one is, next to it, for the guard's own test
const downloads = [path.join(os.userInfo().homedir, 'Downloads'), process.env.SWYR_TEST_STAND_IN].filter(Boolean).map((p) => real(p))
// read before the app runs: a test may take the data folder's name out of the environment
const own = [os.tmpdir(), process.env.SWYR_USER_DATA].filter(Boolean).map((p) => real(p))
const out = [path.join(__dirname, '..'), '/dev', ...(process.env.SWYR_TEST_OUT ?? '').split(path.delimiter)].filter(Boolean).map((p) => real(p))

if (process.env.SWYR_USER_DATA) app.setPath('downloads', path.resolve(process.env.SWYR_USER_DATA, 'downloads'))

/** ends the app, unless `p` may be written: each part could be looked up, in one of `allowed`, not in the real Downloads folder */
function check(what, p, allowed, last) {
  const { at, unread } = walk(p, last)
  const why = downloads.some((dir) => inside(at, dir)) ? 'is the real Downloads folder' : unread ? `has a part that cannot be looked up (${unread})` : allowed.some((dir) => inside(at, dir)) ? '' : "is outside this run's folders"
  if (!why) return
  const line = `refused: ${what} ${p} ${why}`
  try {
    if (process.env.SWYR_TEST_REFUSED) {
      const fd = openSync(process.env.SWYR_TEST_REFUSED, 'a')
      writeSync(fd, line + '\n')
      closeSync(fd)
    }
    writeSync(2, `[downloads guard] ${line}\n`)
  } finally {
    kill(process.pid, 'SIGKILL')
  }
  // should the signal not have ended the app yet: the judged call is not made
  throw new Error(`downloads guard ${line}`)
}

// ----- Node's fs, judged before the call
const everywhere = [...own, ...out]
const text = (p) => (p instanceof URL ? fileURLToPath(p) : Buffer.isBuffer(p) ? p.toString() : p)
function checkFs(name, p, last, allowed = everywhere) {
  p = text(p)
  if (typeof p !== 'string') return // an open file, or a kind of path that is not judged
  check(`fs.${name} at`, p, path.basename(p).startsWith('.swyr-saving-') ? own : allowed, last)
}
// (a function in their place: fs.open(path, callback))
const reads = (flags) => flags === undefined || flags === null || typeof flags === 'function' || flags === 'r' || flags === 'rs' || flags === 'sr' || (typeof flags === 'number' && !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)))
/** the arguments that name what a call makes, changes or removes */
const FIRST = { at: [0] }
const SECOND = { at: [1] }
/** the same, for calls that act on a link itself, not on what it points to */
const FIRST_LINK = { at: [0], last: false }
const SECOND_LINK = { at: [1], last: false }
/**
 * fs.cp: a link at the path given can be replaced or followed, and Node joins the names in a copied folder to the text of
 * the path, which takes "link/.." out, after it made the folder itself where the system goes
 */
const COPIED = { at: [1], copied: true }
const WRITES = {
  mkdir: FIRST,
  mkdtemp: FIRST,
  writeFile: FIRST,
  appendFile: FIRST,
  truncate: FIRST,
  chmod: FIRST,
  chown: FIRST,
  utimes: FIRST,
  lchmod: FIRST_LINK,
  lchown: FIRST_LINK,
  lutimes: FIRST_LINK,
  rm: FIRST_LINK,
  rmdir: FIRST_LINK,
  unlink: FIRST_LINK,
  rename: { at: [0, 1], last: false },
  copyFile: SECOND,
  cp: COPIED,
  link: SECOND_LINK,
  symlink: SECOND_LINK
}
function wrap(on, name, judge) {
  const call = on[name]
  if (typeof call !== 'function' && name.startsWith('lchmod')) return // not on every system
  if (typeof call !== 'function') throw new Error(`downloads guard: no fs.${name}`)
  on[name] = function (...args) {
    judge(args)
    return call.apply(this, args)
  }
}
for (const [name, { at, last, copied }] of Object.entries(WRITES)) {
  const judge = (args) => {
    // a file moved out of the run's own folders: Save As moves a finished download to the chosen place
    const out = name === 'rename' && typeof text(args[0]) === 'string' && own.some((dir) => inside(real(text(args[0]), false), dir))
    for (const i of at) {
      if (!copied) checkFs(name, args[i], last, out ? own : everywhere)
      else {
        const p = text(args[i])
        for (const to of typeof p === 'string' ? [p, path.normalize(p)] : []) for (const follow of [true, false]) checkFs(name, to, follow)
      }
    }
  }
  for (const [on, as] of [[fs, name], [fs, name + 'Sync'], [fs.promises, name]]) wrap(on, as, judge)
}
for (const [on, as] of [[fs, 'mkdtempDisposableSync'], [fs.promises, 'mkdtempDisposable']]) if (on[as]) wrap(on, as, (args) => checkFs(as, args[0]))
const opened = (args) => reads(args[1]) || checkFs('open', args[0])
for (const [on, as] of [[fs, 'open'], [fs, 'openSync'], [fs.promises, 'open']]) wrap(on, as, opened)
wrap(fs, 'createWriteStream', (args) => checkFs('createWriteStream', args[0]))

// ----- downloads
// the folder chosen in the settings of a profile that is started again
function chosen() {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'state.json'), 'utf8')).settings?.downloadDirectory
  } catch {
    return undefined // no saved state
  }
}

// added before the app's own listeners
app.once('ready', () => {
  const folder = app.getPath('downloads')
  check('the downloads folder', folder, own)
  const set = chosen()
  if (typeof set === 'string' && set) check('the downloads folder in the settings', set, own)
  globalThis.__downloadsGuard = { folder }
})

// a folder chosen while the app runs: making it is judged above (fs.mkdir), the path of a download here
app.on('session-created', (ses) =>
  ses.on('will-download', (_e, item) => {
    const save = item.setSavePath
    item.setSavePath = function (p) {
      check('a download to', p, own)
      return save.call(this, p)
    }
  })
)
