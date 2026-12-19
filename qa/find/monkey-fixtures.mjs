// Local fixture pages for the random action soak (qa/find/monkey.mjs): forms, a page that asks to stay, pop-ups,
// a download, silent media, long text, frames, a slow page and an alert. One HTTP server on 127.0.0.1, no network.
import http from 'node:http'

const html = (title, body = '', head = '') => `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<h1>${title}</h1>${body}`
const btn = (act, label, onclick) => `<button data-act="${act}" style="display:block;width:220px;height:40px" onclick="${onclick}">${label}</button>`

/** a mono WAV of silence: media rows and mute work on it, and nothing is ever heard */
function silence(seconds = 20, rate = 8000) {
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
  return b
}
const WAV = silence()

const words = 'apple river stone cloud lantern meadow copper violet harbor ember willow quartz'.split(' ')
const longText = Array.from({ length: 400 }, (_, i) => `<p id="p${i}">${words[i % words.length]} ${i} ${words[(i * 7) % words.length]} paragraph of plain text for find and scroll.</p>`).join('')

const pages = {
  '/form': html(
    'Form',
    '<form method="post" action="/posted"><input name="q" value="hello"><textarea name="t">draft text</textarea>' +
      '<select name="s"><option>one</option><option>two</option></select><button data-act="submit" style="width:200px;height:40px">send</button></form>' +
      '<form method="get" action="/p/GetDone"><input name="g" value="x"><button data-act="get" style="width:200px;height:40px">get</button></form>'
  ),
  '/leave': html(
    'Leave',
    '<input value="unsaved"><a data-act="away" href="/p/LeftLeave">away</a>',
    '<script>addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "" })</script>'
  ),
  '/popup': html(
    'Popup',
    btn('popup', 'pop-up', "window.__w = window.open('/p/PopupChild', 'child', 'popup,width=400,height=300')") +
      btn('tab', 'new tab', "window.open('/p/PopupTab')") +
      btn('close', 'close it', 'if (window.__w) window.__w.close()') +
      '<a data-act="blank" target="_blank" href="/p/BlankTarget">blank target</a>'
  ),
  '/download': html('Download', '<a data-act="download" href="/file.txt">get the file</a><a data-act="download2" href="/data.bin" download="monkey-data.bin">get data</a>'),
  '/media': html(
    'Media',
    '<audio id="a" src="/silence.wav" loop></audio>' + btn('play', 'play', "document.getElementById('a').play()") + btn('pause', 'pause', "document.getElementById('a').pause()"),
    ''
  ),
  '/autoplay': html('Autoplay', '<audio src="/silence.wav" loop autoplay></audio>'),
  '/long': html('Long text', longText + '<a data-act="hash" href="#p300">jump</a>'),
  '/frames': html(
    'Frames',
    '<iframe src="/p/FrameOne" style="width:300px;height:120px"></iframe><iframe src="/frameform" style="width:300px;height:160px"></iframe>' +
      '<iframe src="/long" style="width:300px;height:160px"></iframe>'
  ),
  '/frameform': html('Frame form', '<form action="/p/FrameSent"><input name="f" value="1"><button>go</button></form>'),
  '/alert': html('Alert', btn('alert', 'alert', "alert('hello from the soak')") + btn('confirm', 'confirm', "document.title = 'confirm:' + confirm('sure?')")),
  '/redirect': html('Redirect', '', '<script>setTimeout(() => location.replace("/p/Redirected"), 50)</script>'),
  '/storage': html('Storage', '<p>local storage</p>', '<script>localStorage.setItem("k", String(Date.now())); document.cookie = "monkey=1; path=/"</script>'),
  '/history': html('History push', btn('push', 'push', "history.pushState({}, '', '/history?n=' + Math.random().toString(36).slice(2, 6))"))
}

export const FIXTURE_PATHS = [...Object.keys(pages), '/p/One', '/p/Two', '/p/Three', '/slow', '/status/404', '/file.txt']

export async function startFixtures() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x')
    const p = u.pathname
    const send = (code, body, type = 'text/html', extra = {}) => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra })
      res.end(body)
    }
    if (pages[p]) return send(200, pages[p])
    if (p.startsWith('/p/')) return send(200, html(decodeURIComponent(p.slice(3)) || 'Page', '<p>a plain page</p><a data-act="next" href="/p/Next">next</a>'))
    if (p === '/posted') {
      req.resume()
      return req.on('end', () => send(200, html('Posted', '<p>thanks</p>')))
    }
    if (p === '/slow') return setTimeout(() => send(200, html('Slow', '<p>late</p>')), 2500)
    if (p === '/status/404') return send(404, html('Not here'))
    if (p === '/file.txt') return send(200, 'soak file', 'text/plain', { 'content-disposition': 'attachment; filename="monkey-file.txt"' })
    if (p === '/data.bin') return send(200, Buffer.alloc(2048, 1), 'application/octet-stream')
    if (p === '/silence.wav') return send(200, WAV, 'audio/wav')
    if (p === '/favicon.ico') return send(404, '')
    return send(200, html('Fallback ' + p))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, url: (p) => `http://127.0.0.1:${port}${p}`, close: () => server.close() }
}
