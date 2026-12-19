// Helpers for the extension compatibility finder (qa/find/extensions.mjs): a small DevTools protocol client, store
// package download and unpacking, a static scan of extension code for standard extension API references, the API
// surface of a reference Chromium, and the local fixture pages.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { repo } from '../lib.mjs'
import { tmpDir } from '../tmp.mjs'

const require = createRequire(path.join(repo, 'package.json'))

// ----- DevTools protocol over the browser's own endpoint (flat sessions)

export class Cdp {
  constructor(ws) {
    this.ws = ws
    this.next = 1
    this.pending = new Map()
    this.listeners = new Set()
    ws.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'))
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        clearTimeout(timer)
        if (msg.error) reject(new Error(`${msg.error.message}${msg.error.data ? ': ' + msg.error.data : ''}`))
        else resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners) {
          try {
            fn(msg.method, msg.params ?? {}, msg.sessionId)
          } catch {
            /* a listener's own problem */
          }
        }
      }
    })
    ws.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('devtools connection closed'))
      }
      this.pending.clear()
    })
  }

  static async connect(url, ms = 10000) {
    const ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('devtools connect timeout')), ms)
      ws.addEventListener('open', () => (clearTimeout(timer), resolve()))
      ws.addEventListener('error', (e) => (clearTimeout(timer), reject(new Error('devtools connect failed: ' + (e.message ?? 'error')))))
    })
    return new Cdp(ws)
  }

  send(method, params = {}, sessionId, ms = 15000) {
    if (this.ws.readyState !== 1) return Promise.reject(new Error('devtools connection closed'))
    const id = this.next++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('devtools timeout: ' + method))
      }, ms)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  on(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* already closed */
    }
  }
}

/** an evaluation in a DevTools session: { value } or { error } */
export async function cdpEval(cdp, sessionId, expression, ms = 10000) {
  try {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true }, sessionId, ms)
    if (r.exceptionDetails) return { error: r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text }
    return { value: r.result?.value }
  } catch (err) {
    return { error: err.message }
  }
}

// ----- store packages

const ID_ALPHABET = 'abcdefghijklmnop'
export const idFromKey = (der) =>
  [...crypto.createHash('sha256').update(der).digest().subarray(0, 16).toString('hex')].map((c) => ID_ALPHABET[parseInt(c, 16)]).join('')

/** protobuf fields of a buffer: [field number, wire type, value] (varints and length-delimited only) */
function fields(buf) {
  const out = []
  let i = 0
  const varint = () => {
    let v = 0n
    let shift = 0n
    for (;;) {
      if (i >= buf.length) throw new Error('truncated varint')
      const b = buf[i++]
      v |= BigInt(b & 0x7f) << shift
      if (!(b & 0x80)) return v
      shift += 7n
    }
  }
  while (i < buf.length) {
    const key = Number(varint())
    const no = key >>> 3
    const wt = key & 7
    if (wt === 0) out.push([no, wt, varint()])
    else if (wt === 2) {
      const len = Number(varint())
      out.push([no, wt, buf.subarray(i, i + len)])
      i += len
    } else if (wt === 5) i += 4
    else if (wt === 1) i += 8
    else throw new Error('unsupported wire type ' + wt)
  }
  return out
}

/** a CRX3 (or CRX2) package: its id, public key (base64) and zip contents */
export function parseCrx(buf) {
  if (buf.toString('utf8', 0, 4) !== 'Cr24') throw new Error('not a CRX package')
  const version = buf.readUInt32LE(4)
  if (version === 2) {
    const keyLen = buf.readUInt32LE(8)
    const sigLen = buf.readUInt32LE(12)
    const key = buf.subarray(16, 16 + keyLen)
    return { id: idFromKey(key), key: key.toString('base64'), zip: buf.subarray(16 + keyLen + sigLen) }
  }
  const headerSize = buf.readUInt32LE(8)
  const header = buf.subarray(12, 12 + headerSize)
  const zip = buf.subarray(12 + headerSize)
  const f = fields(header)
  const signed = f.find(([n]) => n === 10000)?.[2]
  const crxId = signed ? fields(signed).find(([n]) => n === 1)?.[2] : null
  if (!crxId) throw new Error('CRX without signed data')
  const declared = [...crxId.toString('hex')].map((c) => ID_ALPHABET[parseInt(c, 16)]).join('')
  for (const [n, , proof] of f) {
    if (n !== 2 && n !== 3) continue
    const key = fields(proof).find(([k]) => k === 1)?.[2]
    if (key && idFromKey(key) === declared) return { id: declared, key: key.toString('base64'), zip }
  }
  throw new Error('CRX key does not match its id')
}

/** the store package of an extension, downloaded once into the cache folder; { crx } or { error } */
export async function fetchCrx(id, cacheDir, chromeVersion) {
  fs.mkdirSync(cacheDir, { recursive: true })
  const file = path.join(cacheDir, `${id}.crx`)
  if (fs.existsSync(file) && fs.statSync(file).size > 0) return { file, cached: true }
  const url = new URL('https://clients2.google.com/service/update2/crx')
  url.searchParams.append('response', 'redirect')
  url.searchParams.append('acceptformat', 'crx2,crx3')
  url.searchParams.append('x', new URLSearchParams({ id, uc: '' }).toString())
  url.searchParams.append('prodversion', chromeVersion)
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000) })
    if (!res.ok) return { error: `download answered ${res.status}` }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0) return { error: 'download was empty (no package for this browser version)' }
    if (buf.toString('utf8', 0, 4) !== 'Cr24') return { error: 'download was not a CRX package' }
    fs.writeFileSync(file + '.part', buf)
    fs.renameSync(file + '.part', file)
    return { file, cached: false }
  } catch (err) {
    return { error: 'download failed: ' + err.message }
  }
}

/**
 * Unpacks a cached package the way the store library does: the zip into <extensionsDir>/<id>/<version>_0 with the
 * public key written into the manifest. Returns { dir, manifest } or { error }.
 */
export function unpackCrx(crxFile, extensionsDir, expectedId, scratch) {
  let crx
  try {
    crx = parseCrx(fs.readFileSync(crxFile))
  } catch (err) {
    return { error: 'unreadable package: ' + err.message }
  }
  if (crx.id !== expectedId) return { error: `package id ${crx.id} is not the listed id` }
  const zipFile = path.join(scratch, `${crx.id}.zip`)
  fs.mkdirSync(scratch, { recursive: true })
  if (!fs.existsSync(zipFile)) fs.writeFileSync(zipFile, crx.zip)
  const tmp = path.join(extensionsDir, crx.id, 'unpacking')
  fs.mkdirSync(tmp, { recursive: true })
  try {
    execFileSync('unzip', ['-q', '-o', zipFile, '-d', tmp], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (err) {
    // unzip exits 1 for warnings (extra bytes before the archive) with everything extracted
    if (!fs.existsSync(path.join(tmp, 'manifest.json'))) return { error: 'unzip failed: ' + String(err.stderr ?? err.message).slice(0, 200) }
  }
  // some packages store files without read permission; the browser reads them as their owner
  execFileSync('chmod', ['-R', 'u+rwX', tmp])
  let manifest
  try {
    manifest = JSON.parse(stripBom(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8')))
  } catch (err) {
    return { error: 'manifest unreadable: ' + err.message }
  }
  manifest.key = crx.key
  fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2))
  const dir = path.join(extensionsDir, crx.id, `${manifest.version}_0`)
  fs.renameSync(tmp, dir)
  return { dir, manifest }
}

const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** the extension's messages.json value for a __MSG_x__ string */
export function localized(dir, manifest, value) {
  const m = typeof value === 'string' ? /^__MSG_(\w+)__$/.exec(value) : null
  if (!m) return value
  for (const loc of [manifest.default_locale, 'en', 'en_US'].filter(Boolean)) {
    try {
      const messages = JSON.parse(stripBom(fs.readFileSync(path.join(dir, '_locales', loc, 'messages.json'), 'utf8')))
      const key = Object.keys(messages).find((k) => k.toLowerCase() === m[1].toLowerCase())
      if (key) return messages[key].message
    } catch {
      /* next locale */
    }
  }
  return value
}

// ----- static scan

const REF = /(?:(?<![\w$.])|(?<=(?:window|globalThis|self)\.))(chrome|browser)\s*\??\.\s*([A-Za-z]\w*)\s*\??\.\s*([A-Za-z_$][\w$]*)(?:\s*\??\.\s*([A-Za-z_$][\w$]*))?/g
/** namespaces whose members are themselves namespaces (chrome.system.cpu.getInfo) */
export const NESTED = new Set(['system', 'privacy', 'devtools', 'enterprise', 'input'])

/** every chrome.<ns>.<member> and browser.<ns>.<member> reference in the extension's JavaScript, with the files using it */
export function scanRefs(dir) {
  const refs = new Map()
  const files = []
  const walk = (d, depth) => {
    if (depth > 12) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        if (e.name !== '_metadata') walk(p, depth + 1)
      } else if (/\.(m?js|html?)$/i.test(e.name)) files.push(p)
    }
  }
  walk(dir, 0)
  let bytes = 0
  for (const f of files) {
    const size = fs.statSync(f).size
    if (size > 40 * 1024 * 1024) continue
    bytes += size
    const text = fs.readFileSync(f, 'latin1')
    for (const m of text.matchAll(REF)) {
      const [, root, ns, member, sub] = m
      const key = NESTED.has(ns) && sub ? `${ns}.${member}.${sub}` : `${ns}.${member}`
      const r = refs.get(key) ?? { roots: new Set(), files: new Set() }
      r.roots.add(root)
      r.files.add(path.relative(dir, f))
      refs.set(key, r)
    }
  }
  return {
    files: files.length,
    bytes,
    refs: Object.fromEntries([...refs].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, { roots: [...v.roots], files: [...v.files].slice(0, 5) }]))
  }
}

/** an expression listing every name on chrome (namespaces, their members and nested members) with its type */
export const SURFACE_JS = `(() => {
  const out = {}
  if (typeof chrome !== 'object' || !chrome) return out
  const keys = (o) => {
    const s = new Set()
    let p = o
    while (p && p !== Object.prototype && p !== Function.prototype) {
      for (const k of Object.getOwnPropertyNames(p)) s.add(k)
      p = Object.getPrototypeOf(p)
    }
    return [...s]
  }
  const walk = (o, pre, depth) => {
    for (const k of keys(o)) {
      let v
      try { v = o[k] } catch { continue }
      if (v === undefined) continue
      const name = pre ? pre + '.' + k : k
      out[name] = v === null ? 'null' : typeof v
      if (depth < 2 && v && typeof v === 'object' && !/^on[A-Z]/.test(k)) walk(v, name, depth + 1)
    }
  }
  walk(chrome, '', 0)
  return out
})()`

/** an expression: which of the given dotted names exist on chrome in this context */
/**
 * What an extension page shows, evaluated in the page: text, elements, frames, shadow roots and pictures. A shadow
 * root counts whether it is open or closed (chrome.dom.openOrClosedShadowRoot, in extension pages), and so does its
 * text: a page that draws everything inside a closed shadow root on body is not empty. extra: more fields, as
 * ", key: expression".
 */
export const pageMetricsJs = (extra = '') => `(async () => {
  const roots = []
  for (const e of document.querySelectorAll('*')) {
    let r = e.shadowRoot
    if (!r) try { r = globalThis.chrome?.dom?.openOrClosedShadowRoot?.(e) ?? null } catch { r = null }
    if (r) roots.push(r)
  }
  const shadowText = roots.reduce((n, r) => n + [...r.children].reduce((m, c) => m + (c.innerText ?? '').trim().length, 0), 0)
  return { title: document.title, text: (document.body?.innerText ?? '').trim().length + shadowText, shadowText, elements: document.querySelectorAll('*').length, frameText: [...document.querySelectorAll('iframe')].reduce((n, f) => { try { return n + (f.contentDocument?.body?.innerText ?? '').trim().length } catch { return n } }, 0), frames: document.querySelectorAll('iframe').length, shadowRoots: roots.length, canvases: document.querySelectorAll('canvas, svg, img, video').length, mutations: window.__mutations ?? null,
    width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    viewport: [innerWidth, innerHeight], ready: document.readyState ${extra} }
})()`

/**
 * An extension page that loaded after `since` (its URL starts with urlPrefix) in contents that are gone again: a page
 * that closed itself (window.close() once it opened a tab of its own, say). From the main-process probe's loads and
 * destroyed lists; null when there was none.
 */
export function closedItself(probe, urlPrefix, since) {
  for (const load of probe?.loads ?? []) {
    if (!load.ok || load.at < since || !String(load.url).startsWith(urlPrefix)) continue
    const gone = (probe.destroyed ?? []).find((d) => d.wc === load.wc && d.at >= load.at)
    if (gone) return { url: load.url, loadedAt: load.at, closedAt: gone.at }
  }
  return null
}

export const presenceJs = (names) => `(() => {
  const out = {}
  for (const n of ${JSON.stringify(names)}) {
    let v = typeof chrome === 'object' ? chrome : undefined
    for (const part of n.split('.')) { try { v = v == null ? undefined : v[part] } catch { v = undefined } }
    out[n] = v !== undefined
  }
  return out
})()`

// ----- reference surface: the same standard extension APIs in a stock Chromium (headless), cached per build

const ALL_PERMISSIONS = [
  'activeTab', 'alarms', 'background', 'bookmarks', 'browsingData', 'clipboardRead', 'clipboardWrite', 'contentSettings', 'contextMenus',
  'cookies', 'debugger', 'declarativeContent', 'declarativeNetRequest', 'declarativeNetRequestFeedback', 'declarativeNetRequestWithHostAccess',
  'desktopCapture', 'downloads', 'downloads.open', 'downloads.ui', 'favicon', 'fontSettings', 'gcm', 'geolocation', 'history', 'identity',
  'identity.email', 'idle', 'management', 'nativeMessaging', 'notifications', 'offscreen', 'pageCapture', 'power', 'printerProvider', 'privacy',
  'proxy', 'readingList', 'scripting', 'search', 'sessions', 'sidePanel', 'storage', 'system.cpu', 'system.display', 'system.memory',
  'system.storage', 'tabCapture', 'tabGroups', 'tabs', 'topSites', 'tts', 'ttsEngine', 'unlimitedStorage', 'userScripts', 'webNavigation',
  'webRequest', 'webRequestAuthProvider'
]

function writeRefExtension(dir, full) {
  fs.mkdirSync(dir, { recursive: true })
  const manifest = full
    ? {
        manifest_version: 3,
        name: 'reference full',
        version: '1',
        background: { service_worker: 'sw.js' },
        permissions: ALL_PERMISSIONS,
        host_permissions: ['<all_urls>'],
        action: {},
        omnibox: { keyword: 'refx' },
        side_panel: { default_path: 'page.html' },
        commands: { a: { description: 'a' } },
        tts_engine: { voices: [{ voice_name: 'ref', event_types: ['start', 'end'] }] }
      }
    : { manifest_version: 3, name: 'reference bare', version: '1', background: { service_worker: 'sw.js' } }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(dir, 'sw.js'), 'self.ready = true\n')
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><title>ref</title>')
}

/**
 * The standard extension API surface of a stock Chromium, for a worker and a page, with every permission (full) and
 * with none (bare). Null when no Chromium build is available to Playwright. Cached in cacheDir per build.
 */
export async function chromiumReference(cacheDir, scratch) {
  let chromium
  try {
    chromium = require('playwright').chromium
  } catch {
    return null
  }
  const exe = chromium.executablePath()
  if (!exe || !fs.existsSync(exe)) return null
  const tag = crypto.createHash('sha1').update(exe).digest('hex').slice(0, 10)
  const cached = path.join(cacheDir, `reference-${tag}.json`)
  if (fs.existsSync(cached)) return JSON.parse(fs.readFileSync(cached, 'utf8'))
  const out = { browser: '', full: {}, bare: {} }
  for (const kind of ['full', 'bare']) {
    const extDir = path.join(scratch, 'reference', kind)
    writeRefExtension(extDir, kind === 'full')
    // a throwaway profile in the system temp folder (removed at exit); the caller's scratch folder only gets the
    // reference extension
    const ud = tmpDir(`swyr-ext-reference-${kind}-`)
    // the new headless mode runs extensions and shows nothing
    const ctx = await chromium.launchPersistentContext(ud, { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`] })
    try {
      let [sw] = ctx.serviceWorkers()
      if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 })
      const worker = await sw.evaluate(SURFACE_JS)
      const id = new URL(sw.url()).host
      const page = await ctx.newPage()
      await page.goto(`chrome-extension://${id}/page.html`)
      const pageSurface = await page.evaluate(SURFACE_JS)
      out.browser = ctx.browser()?.version() ?? out.browser
      out[kind] = { worker, page: pageSurface }
    } finally {
      await ctx.close()
    }
  }
  fs.writeFileSync(cached, JSON.stringify(out))
  return out
}

/** standard namespaces of desktop Chrome (used when no reference build is available) */
export const DESKTOP_NAMESPACES = new Set([
  'action', 'alarms', 'bookmarks', 'browsingData', 'commands', 'contentSettings', 'contextMenus', 'cookies', 'debugger', 'declarativeContent',
  'declarativeNetRequest', 'desktopCapture', 'devtools', 'dom', 'downloads', 'events', 'extension', 'extensionTypes', 'fontSettings', 'gcm',
  'history', 'i18n', 'identity', 'idle', 'instanceID', 'management', 'notifications', 'offscreen', 'omnibox', 'pageCapture', 'permissions',
  'power', 'printerProvider', 'privacy', 'proxy', 'readingList', 'runtime', 'scripting', 'search', 'sessions', 'sidePanel', 'storage', 'system',
  'tabCapture', 'tabGroups', 'tabs', 'topSites', 'tts', 'ttsEngine', 'types', 'userScripts', 'webAuthenticationProxy', 'webNavigation',
  'webRequest', 'windows', 'browserAction', 'pageAction'
])

/** the permissions (or manifest keys) that turn on a gated name; empty when unknown */
export function gatesFor(name) {
  const [ns, member] = name.split('.')
  const special = {
    declarativeNetRequest: ['declarativeNetRequest', 'declarativeNetRequestWithHostAccess', 'declarativeNetRequestFeedback'],
    action: ['key:action'],
    omnibox: ['key:omnibox'],
    sidePanel: ['sidePanel'],
    instanceID: ['gcm'],
    ttsEngine: ['ttsEngine'],
    webRequest: ['webRequest'],
    'runtime.connectNative': ['nativeMessaging'],
    'runtime.sendNativeMessage': ['nativeMessaging'],
    'downloads.open': ['downloads.open'],
    'downloads.setUiOptions': ['downloads.ui'],
    'downloads.setShelfEnabled': ['downloads.shelf']
  }
  if (special[`${ns}.${member}`]) return special[`${ns}.${member}`]
  if (ns === 'system' && member) return [`system.${member}`]
  if (special[ns]) return special[ns]
  return [ns]
}

// ----- fixture pages

export const LOGIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in to Fixture</title>
<script>window.__mutations = 0; new MutationObserver((l) => { window.__mutations += l.length }).observe(document, { subtree: true, childList: true, attributes: true })</script>
</head><body><main><h1>Sign in</h1>
<form id="login" action="/signed-in" method="post" autocomplete="on">
<label>Email <input type="email" name="email" id="email" autocomplete="username"></label>
<label>Password <input type="password" name="password" id="password" autocomplete="current-password"></label>
<button type="submit">Sign in</button></form>
<p><textarea id="notes" rows="4" cols="40">This sentence have a error in it.</textarea></p></main></body></html>`

/** an article with a short video element and three requests a content blocker is expected to stop */
export const AD_URLS = [
  'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
  'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
  'https://www.google-analytics.com/analytics.js'
]
export const ARTICLE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A Fixture Article About Rivers</title>
<script>window.__mutations = 0; new MutationObserver((l) => { window.__mutations += l.length }).observe(document, { subtree: true, childList: true, attributes: true })</script>
${AD_URLS.map((u) => `<link rel="preload" as="script" href="${u}">`).join('\n')}
</head><body><article><h1>A Fixture Article About Rivers</h1>
<p>Rivers carry water from high ground to the sea. They shape valleys, feed farms and move sediment over long distances.</p>
<p>Most large rivers begin as small streams fed by rain and melting snow. Over many years they cut channels into rock.</p>
<p>Wenn das Wasser steigt, tritt der Fluss über die Ufer. Ce paragraphe est écrit dans une autre langue.</p>
<video id="clip" width="320" height="180" controls muted></video>
<div class="ad-banner adsbygoogle" id="ad-slot" style="width:300px;height:250px;background:#eee">ad slot</div>
</article>
<script>
window.__adProbe = Promise.all(${JSON.stringify(AD_URLS)}.map((u) =>
  fetch(u, { mode: 'no-cors', cache: 'no-store' }).then(() => ({ url: u, result: 'reached' }), (e) => ({ url: u, result: 'blocked', error: String(e.message) }))))
</script></body></html>`
