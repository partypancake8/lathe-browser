// Local fixture servers for the behaviour suite: one HTTP server with every test page, and one HTTPS server on a
// self-signed certificate made for this run (the app must refuse it: nothing here teaches swyr to trust it).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { tmpDir } from './tmp.mjs'

export const html = (title, body = '', head = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<h1>${title}</h1>${body}`

/** a short mono WAV tone (16-bit PCM), long enough to keep playing through a check */
function tone(seconds = 30, rate = 8000) {
  const n = seconds * rate
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n * 2, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000), 44 + i * 2)
  return b
}
const WAV = tone()

const pages = {
  '/find': html('Find', '<p>apple one</p><p>apple two</p><p>apple three</p>'),
  '/blank': html('Blank links', '<a id="nw" href="/p/Opened" target="_blank">open in new</a>'),
  '/download': html('Download', '<a id="dl" href="/file.txt">get the file</a>'),
  '/perm': html('Permission'),
  // dialogs
  '/leave': html('Leave', '<input id="f" value="draft"><a id="away" href="/p/Away">away</a>', '<script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "" })</script>'),
  '/print': html('Print', '<button id="b" onclick="window.print(); document.title = \'printed\'">print</button>'),
  // windows
  '/popup': html(
    'Popup',
    '<button id="open" style="width:200px;height:60px" onclick="window.__w = window.open(\'/p/PopupChild\', \'child\', \'popup,width=400,height=300\'); document.title = \'opened:\' + Boolean(window.__w)">open</button>' +
      '<button id="close" style="width:200px;height:60px" onclick="if (window.__w) window.__w.close(); document.title = \'closed\'">close</button>'
  ),
  '/storage': html('Storage', '<p id="v"></p>', '<script>document.cookie; </script>'),
  // media
  '/audio': html('Audio', '<audio id="a" src="/tone.wav" loop></audio><button id="play" style="width:200px;height:60px" onclick="document.getElementById(\'a\').play()">play</button>'),
  '/autoplay': html('Autoplay', '<audio id="a" src="/tone.wav" loop autoplay></audio>'),
  '/fullscreen': html('Fullscreen', '<div id="box" style="background:#36c;width:300px;height:200px"></div><button id="fs" style="width:200px;height:60px" onclick="document.getElementById(\'box\').requestFullscreen().then(() => (document.title = \'fs:ok\'), (e) => (document.title = \'fs:\' + e.message))">full</button>'),
  '/video': html(
    'Video',
    '<canvas id="c" width="160" height="90"></canvas><video id="v" muted playsinline style="width:320px;height:180px"></video><button id="pip" style="width:200px;height:60px">pip</button>',
    `<script>addEventListener('DOMContentLoaded', () => {
      const c = document.getElementById('c'), g = c.getContext('2d'); let i = 0
      setInterval(() => { g.fillStyle = 'hsl(' + (i++ * 7 % 360) + ',80%,50%)'; g.fillRect(0, 0, 160, 90) }, 50)
      const v = document.getElementById('v'); v.srcObject = c.captureStream(20); v.play()
      document.getElementById('pip').onclick = () => v.requestPictureInPicture().then(() => (document.title = 'pip:ok'), (e) => (document.title = 'pip:' + e.name))
    })</script>`
  ),
  // forms
  '/inputs': html(
    'Inputs',
    '<input id="file" type="file" style="width:300px;height:40px"><br>' +
      '<select id="sel" style="width:300px;height:40px"><option value="a">Alpha</option><option value="b">Bravo</option><option value="c">Charlie</option></select><br>' +
      '<input id="date" type="date" style="width:300px;height:40px"><br><input id="color" type="color" style="width:300px;height:40px"><br>' +
      '<input id="src" value="copy me please" style="width:300px;height:40px"><br><input id="dst" style="width:300px;height:40px">',
    `<script>addEventListener('DOMContentLoaded', () => {
      const f = document.getElementById('file'); f.addEventListener('cancel', () => (window.__fileCancel = true)); f.addEventListener('change', () => (window.__fileChange = f.files.length))
      document.getElementById('sel').addEventListener('change', (e) => (window.__sel = e.target.value))
    })</script>`
  ),
  // navigation
  '/meta': html('Meta', '', '<meta http-equiv="refresh" content="0;url=/p/MetaDone">'),
  '/jsredirect': html('JS', '', '<script>location.replace("/p/JsDone")</script>'),
  '/top': html('Top', '<iframe id="fr" src="/frame" style="width:400px;height:120px"></iframe>'),
  '/frame': html('Frame', '<a id="t" target="_top" href="/p/TopDone" style="display:block;width:300px;height:60px">to top</a>'),
  '/hash': html('Hash', '<a id="h" href="#part2">part 2</a><div style="height:3000px"></div><p id="part2">two</p>'),
  '/form': html('Form', '<form method="post" action="/posted"><input name="q" id="q" value="hello"><button id="go" style="width:200px;height:60px">send</button></form>'),
  '/mailto': html('Mailto', '<a id="m" href="mailto:someone@example.com?subject=hi" style="display:block;width:300px;height:60px">mail</a>'),
  '/crash': html('Crash me'),
  // a page that asks to stay, and can stop asking (window.__disarm)
  '/leaveonce': html(
    'Leave once',
    '<input id="f" value="draft">',
    '<script>const stay = (e) => { e.preventDefault(); e.returnValue = "" }; addEventListener("beforeunload", stay); window.__disarm = () => removeEventListener("beforeunload", stay)</script>'
  ),
  // a page that asks to stay (a beforeunload listener) and holds its work in a script variable: a counter the
  // #inc button raises; with a link to leave by and enough text for Reader
  '/veto': html(
    'Veto',
    '<button id="inc" style="display:block;width:300px;height:50px">count</button><a id="go" href="/p/VetoLink" style="display:block;width:300px;height:50px">link</a>' +
      '<article><h2>An article</h2>' + '<p>This paragraph is here so that Reader has an article to show. It says nothing of interest, at some length, several times over, in plain words.</p>'.repeat(8) + '</article>',
    `<script>{ let n = 0; window.__n = () => n
      addEventListener('DOMContentLoaded', () => (document.getElementById('inc').onclick = () => { n++ }))
      addEventListener('beforeunload', (e) => { e.preventDefault() }) }</script>`
  ),
  // one click, three requests for a window: on mouse down, again a moment later (by then the mouse is up), and on click
  '/twopop': html(
    'Two popups',
    '<button id="b" style="width:200px;height:60px" onmousedown="window.open(\'/p/PopMouseDown\'); setTimeout(() => window.open(\'/p/PopMouseLater\'), 400)" onclick="window.open(\'/p/PopMouseClick\')">two</button>'
  ),
  // every key asks for a window when it goes down and again when its character arrives
  '/keypop': html(
    'Key popups',
    '<p>press a key</p>',
    `<script>window.__keys = []
      addEventListener('keydown', (e) => { window.__keys.push(e.key); window.open('/p/Key-' + e.key + '-down') })
      addEventListener('keypress', (e) => window.open('/p/Key-' + e.key + '-press'))</script>`
  ),
  // inside a frame: a pad to click, and a button that opens a window of the frame's own
  '/frame-clicked': html('Clicked frame', '<button id="own" style="display:block;width:300px;height:60px" onclick="window.open(\'/p/IframeOwn\')">own</button>', '<style>body{margin:0}h1{margin:0;height:60px;font-size:20px}</style>'),
  // inside another frame: asks for windows when told to, with and without a referrer; nobody ever clicks in it
  '/frame-sneak': html('Sneak frame', '', `<script>addEventListener('message', () => { window.open('/p/IframeSneak'); window.open('/p/IframeSneakHidden', '_blank', 'noreferrer') })</script>`),
  '/autopopup': html('Auto popup', '', '<script>for (let i = 0; i < 5; i++) window.open("/p/AutoPopup" + i)</script>'),
  '/alertloop': html('Alert loop', '<button id="go" style="width:200px;height:60px" onclick="for (let i = 0; i < 30; i++) alert(\'again \' + i); document.title = \'loop done\'">go</button>'),
  '/prompt': html('Prompt', '<button id="go" style="width:200px;height:60px" onclick="try { document.title = \'prompt:\' + prompt(\'Your name?\', \'\') } catch (e) { document.title = \'prompt threw: \' + e.message }">ask</button>'),
  '/blob': html(
    'Blob',
    '<button id="go" style="width:200px;height:60px">save</button>',
    `<script>addEventListener('DOMContentLoaded', () => document.getElementById('go').onclick = () => {
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['made in the page'], { type: 'text/plain' })); a.download = 'blob-file.txt'; document.body.append(a); a.click()
    })</script>`
  )
}

/** a page with one big link (and an optional second): /link?href=...&second=...&download=name */
function linkPage(u) {
  const dl = u.searchParams.get('download')
  const esc = (x) => x.replace(/[&"<>]/g, (c) => '&#' + c.charCodeAt(0) + ';')
  const a = (id, href) => `<a id="${id}" href="${esc(href)}"${dl !== null ? ` download="${esc(dl)}"` : ''} style="display:block;width:300px;height:60px">${id}</a>`
  const second = u.searchParams.get('second')
  return html('Link', a('l', u.searchParams.get('href') || '/') + (second ? a('l2', second) : ''))
}

export async function startServers() {
  const state = { authAsked: 0, posts: 0, tlsRequests: 0, denied: {} }
  let port = 0
  let port2 = 0
  // a large header limit: the long-URL check sends a 60,000 character request line
  const handler = (req, res) => {
    const u = new URL(req.url, 'http://x')
    const p = u.pathname
    const send = (code, body, type = 'text/html', extra = {}) => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra })
      res.end(body)
    }
    if (p === '/file.txt') return send(200, 'hello from the behaviour suite', 'text/plain', { 'content-disposition': 'attachment; filename="behaviour-file.txt"' })
    if (p === '/same.txt') {
      const reply = () => send(200, 'same name ' + u.searchParams.get('n'), 'text/plain', { 'content-disposition': 'attachment; filename="same-name.txt"' })
      return u.searchParams.get('delay') ? setTimeout(reply, Number(u.searchParams.get('delay'))) : reply()
    }
    if (p === '/named') return send(200, 'named file', 'text/plain', { 'content-disposition': `attachment; filename="${(u.searchParams.get('name') || 'named.txt').replace(/[^\w.-]/g, '_')}"` })
    if (p === '/link') return send(200, linkPage(u))
    if (p === '/slow.bin') {
      // 64 MB announced, trickled out so the check can cancel it half way
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(64 * 1024 * 1024), 'content-disposition': 'attachment; filename="slow.bin"' })
      const chunk = Buffer.alloc(64 * 1024, 7)
      const timer = setInterval(() => {
        if (res.destroyed || !res.write(chunk)) return
      }, 40)
      res.on('close', () => clearInterval(timer))
      return
    }
    if (p === '/tone.wav') return send(200, WAV, 'audio/wav')
    if (p === '/auth') {
      state.authAsked++
      const ok = req.headers.authorization === 'Basic ' + Buffer.from('alice:secret').toString('base64')
      if (ok) return send(200, html('Signed in', '<p>welcome alice</p>'))
      return send(401, html('Not signed in', '<p>server 401 page</p>'), 'text/html', { 'www-authenticate': 'Basic realm="behaviour"' })
    }
    if (p === '/deny401') {
      // never lets anyone in: 401 for a realm of the caller's choosing; reload=1: the 401 page reloads itself three times
      // rotate=1: a new realm name on every request, counted under "rotate"
      const rotate = Boolean(u.searchParams.get('rotate'))
      const realm = rotate ? 'rotate' + ((state.denied.rotate ?? 0) + 1) : (u.searchParams.get('realm') || 'denied').replace(/[^\w-]/g, '')
      const counted = rotate ? 'rotate' : realm
      state.denied[counted] = (state.denied[counted] ?? 0) + 1
      const again = u.searchParams.get('reload')
        ? `<script>const n = Number(sessionStorage.getItem('again') || 0); if (n < 3) { sessionStorage.setItem('again', n + 1); setTimeout(() => location.reload(), 300) } else document.title = 'gave up'</script>`
        : ''
      return send(401, html('Denied ' + realm, '<p>server 401 page</p>' + again), 'text/html', { 'www-authenticate': `Basic realm="${realm}"` })
    }
    if (p === '/subauth') {
      // a page whose image, fetch and cross-origin frame all answer 401
      return send(200, html('Sub auth', `<img src="/deny401?realm=img"><iframe src="http://localhost:${port}/deny401?realm=frame"></iframe>`, `<script>fetch('/deny401?realm=fetch').then((r) => (document.title = 'fetch:' + r.status), () => (document.title = 'fetch failed'))</script>`))
    }
    if (p === '/frames') {
      // two cross-origin frames: #x on another port of this host (same process, so test clicks reach it), #y on another site
      const frame = (id, src) => `<iframe id="${id}" src="${src}" style="display:block;width:320px;height:130px;border:0"></iframe>`
      return send(200, html('Frames', frame('x', `http://127.0.0.1:${port2}/frame-clicked`) + frame('y', `http://localhost:${port}/frame-sneak`), `<script>window.__go = () => document.getElementById('y').contentWindow.postMessage('go', '*')</script>`))
    }
    if (p === '/status/404') return send(404, html('Server 404', '<p>custom not found body</p>'))
    if (p === '/status/500') return send(500, html('Server 500', '<p>custom error body</p>'))
    if (p === '/r301') return send(301, '', 'text/html', { location: '/p/R301Done' })
    if (p === '/r302') return send(302, '', 'text/html', { location: '/r301' })
    if (p === '/posted' && req.method === 'POST') {
      let body = ''
      req.on('data', (d) => (body += d))
      req.on('end', () => {
        state.posts++
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(html('Posted', `<p id="b">${body.replace(/[<&]/g, '')}</p><a id="next" href="/p/AfterPost" style="display:block;width:300px;height:60px">next</a>`))
      })
      return
    }
    if (p === '/storage-set') return send(200, html('Set', '<script>localStorage.setItem("k", "normal"); document.title = "set"</script>'), 'text/html', { 'set-cookie': 'who=normal; Path=/' })
    if (p === '/storage-get') return send(200, html('Get', '<script>document.title = "get:" + (document.cookie || "none") + ":" + (localStorage.getItem("k") || "none")</script>'))
    if (p === '/echo-url') return send(200, html('Long', `<p id="n">${req.url.length}</p>`))
    if (p.startsWith('/p/')) {
      const name = decodeURIComponent(p.slice(3))
      return send(200, html(name, `<p>page ${name}</p>`))
    }
    const body = pages[p]
    send(body ? 200 : 404, body ?? 'no')
  }
  const server = http.createServer({ maxHeaderSize: 256 * 1024 }, handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  port = server.address().port
  // the same pages on a second port: another origin on the same site
  const server2 = http.createServer(handler)
  await new Promise((r) => server2.listen(0, '127.0.0.1', r))
  port2 = server2.address().port

  // a self-signed certificate made for this run only
  let tlsServer = null
  let tlsPort = 0
  const dir = tmpDir('swyr-qa-tls-')
  const key = path.join(dir, 'key.pem')
  const cert = path.join(dir, 'cert.pem')
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
  if (r.status === 0) {
    tlsServer = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => {
      state.tlsRequests++
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(html('Untrusted page', '<p>this must never render</p>'))
    })
    await new Promise((r) => tlsServer.listen(0, '127.0.0.1', r))
    tlsPort = tlsServer.address().port
  }
  fs.rmSync(dir, { recursive: true, force: true })

  // a port that refuses connections: bind it, then close it
  const probe = http.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const refusedPort = probe.address().port
  await new Promise((r) => probe.close(r))

  // a server that can go away and come back on the same port (the Retry check)
  const flakyServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(html('Back again'))
  })
  await new Promise((r) => flakyServer.listen(0, '127.0.0.1', r))
  const flakyPort = flakyServer.address().port
  const flaky = {
    url: `http://127.0.0.1:${flakyPort}/flaky`,
    down: () => new Promise((r) => (flakyServer.closeAllConnections?.(), flakyServer.close(() => r()))),
    up: () => new Promise((r) => flakyServer.listen(flakyPort, '127.0.0.1', r))
  }

  return {
    state,
    flaky,
    port,
    tlsPort,
    refusedPort,
    A: (p) => `http://127.0.0.1:${port}${p}`,
    B: (p) => `http://localhost:${port}${p}`,
    C: (p) => `http://127.0.0.1:${port2}${p}`,
    close() {
      server.closeAllConnections?.()
      server.close()
      server2.closeAllConnections?.()
      server2.close()
      tlsServer?.close()
      if (flakyServer.listening) flakyServer.close()
    }
  }
}
