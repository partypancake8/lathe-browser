// The site's icon in the tab row and the address field stays while a long-lived page works, in hidden launches with
// temporary data folders and pages served from this machine.
//   K1  frames a finished page adds, and its own address changes, leave the icon in view: no loading mark, no Stop
//   K2  a page that swaps its icon (another address, a data: address, a slow one, one that fails, the link taken out
//       and put back) never has the default icon in its place
//   K3  a load of the page itself still shows the loading mark, also when one of its frames was loading already
//   K4  another site without an icon shows the default icon, not the icon of the site before, and going back shows
//       the first site's icon again
//   K5  a private tab keeps its icon when the page's newer icon fails
// ICONKEEP_ONLY=K1[,K2] runs only those parts; every part runs even when an earlier one failed.
import assert from 'node:assert/strict'
import http from 'node:http'
import { launch, sleep } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('icon-keep', 6)
const only = (process.env.ICONKEEP_ONLY || '').split(',').filter(Boolean)
const failures = []
async function part(name, fn) {
  if (only.length && !only.includes(name.split(' ')[0])) return
  try {
    await fn()
    console.log('icon-keep: PASS', name)
  } catch (err) {
    console.log('icon-keep: FAIL', name, '\n  ', String(err?.stack || err).split('\n').slice(0, 8).join('\n   '))
    failures.push(name)
  }
}

const svg = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="${colour}"/></svg>`
const DATA_ICON = 'data:image/svg+xml,' + encodeURIComponent(svg('green'))
const held = []
const hits = []
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  hits.push(p)
  res.setHeader('cache-control', 'no-store')
  if (p === '/favicon.ico' || p === '/bad.svg') return void res.writeHead(404).end()
  if (p.endsWith('.svg')) {
    res.setHeader('content-type', 'image/svg+xml')
    return void setTimeout(() => res.end(svg(p === '/a.svg' ? 'red' : 'blue')), p === '/slow.svg' ? 700 : 0)
  }
  res.setHeader('content-type', 'text/html')
  if (p.startsWith('/held')) {
    res.write('<title>held</title>' + ' '.repeat(2048))
    return void held.push(res)
  }
  if (p === '/frame') return void setTimeout(() => res.end('frame'), 150)
  if (p === '/plain') return void res.end('<title>plain</title>plain')
  res.end(`<title>app</title><link rel="icon" href="/a.svg"><p>app</p>`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
const site = `http://127.0.0.1:${port}`
const other = `http://localhost:${port}`
const letGo = () => held.splice(0).forEach((r) => r.end())

async function withApp(fn, { inPrivate = false } = {}) {
  const t = await launch()
  try {
    let win = (await t.waitFor((s) => s.windows?.length === 1, 'window')).windows[0].id
    if (inPrivate) {
      win = await t.dispatch('window.newIncognito', {})
      await t.waitFor((s) => s.windows.find((w) => w.id === win)?.activeSpaceId, 'the private window')
    }
    await t.app.evaluate((_e, [w, url]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url }), [win, `${site}/app`])
    const find = (s) => s.items.find((i) => i.url === `${site}/app`)
    const s = await t.waitFor((s) => s.windows.some((w) => find(s) && w.tabs[find(s).id]?.loading === false) && find(s).favicon, 'the page and its icon')
    const id = find(s).id
    const shell = (js) => t.app.evaluate((_e, [w, code]) => globalThis.__swyr.shellEvalIn(w, code), [win, js])
    const page = (js) =>
      t.app.evaluate(({ webContents }, [p, code]) => webContents.getAllWebContents().find((w) => p.some((x) => w.getURL().startsWith(x))).executeJavaScript(code, true), [[site, other], js])
    const look = `(() => {
      const at = (el) => {
        if (!el) return 'absent'
        const mark = el.querySelector('[data-lathe-mark]')
        const icon = el.querySelector('[data-favicon-kind]')
        return mark ? 'mark ' + mark.dataset.latheMark : !icon ? 'none' : icon.tagName === 'IMG' ? 'icon ' + icon.src : 'default'
      }
      return { row: at(document.querySelector('[data-item-id="${id}"]')), field: at(document.querySelector('[data-testid="url-field"]')), button: [...document.querySelectorAll('[data-testid="history-buttons"] button')].at(-1)?.title }
    })()`
    const until = async (ok, label) => {
      let got
      for (const end = Date.now() + 10000; Date.now() < end; await sleep(50)) if (ok((got = await shell(look)))) return got
      throw new Error(`${label}: ${JSON.stringify(got)}`)
    }
    /** every look the row and the field take while fn runs, written down at each change of the shell's page */
    const watch = async (during) => {
      await shell(`(() => {
        const seen = (window.__seen = [])
        const note = () => { const v = JSON.stringify(${look}); if (seen.at(-1) !== v) seen.push(v) }
        note()
        window.__watch?.disconnect()
        window.__watch = new MutationObserver(note)
        window.__watch.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
      })()`)
      await during()
      const seen = await shell('(window.__watch.disconnect(), window.__seen)')
      return seen.map((v) => JSON.parse(v))
    }
    const icon = (name) => (v) => v.row.endsWith(name) && v.field.endsWith(name)
    await until(inPrivate ? (v) => v.row.startsWith('icon data:') && v.field.startsWith('icon data:') : icon('/a.svg'), 'the icon at the start')
    await fn({ t, id, page, until, watch, icon, setIcon: (href) => page(`document.querySelector('link[rel=icon]').href = ${JSON.stringify(href)}`) })
  } finally {
    letGo()
    await t.close()
  }
}
const kept = (seen) => assert.deepEqual(seen.filter((v) => !v.row.startsWith('icon ') || !v.field.startsWith('icon ')), [], 'the icon went out of view')

await part('K1 frames a finished page adds leave its icon in view', () =>
  withApp(async ({ page, watch }) => {
    const before = hits.filter((p) => p === '/frame').length
    const seen = await watch(async () => {
      for (let i = 0; i < 5; i++) {
        await page(`(() => {
          document.querySelector('iframe')?.remove()
          const f = document.createElement('iframe')
          f.src = '/frame'
          document.body.append(f)
          history.pushState(null, '', '/app#' + ${i})
        })()`)
        await sleep(500)
      }
    })
    assert.equal(hits.filter((p) => p === '/frame').length - before, 5, 'the frames were asked for')
    kept(seen)
    assert.deepEqual([...new Set(seen.map((v) => v.button))], ['Reload (⌘R)'])
  })
)

await part('K2 swapping the icon never shows the default icon', () =>
  withApp(async ({ page, watch, until, icon, setIcon }) => {
    const seen = await watch(async () => {
      for (const [href, shown] of [['/b.svg', '/b.svg'], ['/a.svg', '/a.svg'], [DATA_ICON, DATA_ICON], ['/slow.svg', '/slow.svg']]) {
        await setIcon(href)
        await until(icon(shown), 'the icon ' + href)
      }
      // a newer icon that cannot be had, twice, with a good one between
      for (let i = 0; i < 2; i++) {
        await setIcon('/bad.svg')
        await sleep(500)
        await setIcon('/a.svg')
        await until(icon('/a.svg'), 'the good icon after a failed one')
      }
      // the link goes, and comes back
      await page(`(window.__link = document.querySelector('link[rel=icon]'), window.__link.remove())`)
      await sleep(600)
      await page(`(window.__link.href = '/b.svg', document.head.append(window.__link), history.pushState(null, '', '/app?2'))`)
      await until(icon('/b.svg'), 'the icon put back')
      // an inline icon too large to keep
      await setIcon('data:image/svg+xml,' + encodeURIComponent(svg('red')) + ' '.repeat(210_000).replaceAll(' ', '%20'))
      await sleep(500)
    })
    kept(seen)
  })
)

await part('K3 a load of the page itself shows the mark, with a frame loading before it too', () =>
  withApp(async ({ page, until }) => {
    await page(`(() => { const f = document.createElement('iframe'); f.src = '/held-frame'; document.body.append(f) })()`)
    for (const end = Date.now() + 5000; !held.length; await sleep(50)) assert.ok(Date.now() < end, 'the frame was not asked for')
    await page(`setTimeout(() => { location.href = '/held-page' }, 0)`)
    const v = await until((v) => v.row === 'mark turn' && v.field === 'mark screw', 'the marks of a loading page')
    assert.match(v.button, /^Stop/)
    for (const end = Date.now() + 5000; !hits.includes('/held-page'); await sleep(50)) assert.ok(Date.now() < end, 'the page was not asked for')
    letGo()
    await until((v) => !v.row.startsWith('mark') && !v.field.startsWith('mark') && /^Reload/.test(v.button), 'the end of the load')
  })
)

await part('K4 another site without an icon shows the default icon', () =>
  withApp(async ({ page, until, icon }) => {
    await page(`setTimeout(() => { location.href = ${JSON.stringify(other + '/plain')} }, 0)`)
    await until((v) => v.row === 'default' && v.field === 'default', 'the default icon')
    await page(`setTimeout(() => history.back(), 0)`)
    await until(icon('/a.svg'), 'the icon after going back')
  })
)

await part('K5 a private tab keeps its icon when a newer one fails', () =>
  withApp(
    async ({ watch, until, setIcon }) => {
      const first = (await until((v) => v.row.startsWith('icon data:'), 'the inline icon')).row
      const seen = await watch(async () => {
        await setIcon('/bad.svg')
        await sleep(1000)
        await setIcon('/slow.svg')
        await until((v) => v.row.startsWith('icon data:') && v.row !== first && v.field === v.row, 'the slow icon')
      })
      kept(seen)
    },
    { inPrivate: true }
  )
)

server.closeAllConnections()
server.close()
console.log(failures.length ? `icon-keep: ${failures.length} FAILED: ${failures.join('; ')}` : 'icon-keep: all passed')
process.exit(failures.length ? 1 : 0)
