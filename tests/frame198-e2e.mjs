// A download of the page still shown while the tab is on its way to another page. A hidden launch with a temporary
// profile; a server on this machine only, with made-up names mapped to it.
//   S1  the page sends the tab to another site, and a frame of the page, or a link in it, starts a download before the site
//       answered: a certificate the site then asks for still gets the sheet, and none once the load is stopped
//   S2  the load itself becomes a download at the end of a redirect: neither host gets a sheet or a certificate after it
//       (it was so before), also while the page still loads a frame
// The certificate requests are stand-ins for the engine's event with made-up certificates, as in safe192-e2e.mjs.
// FRAME198_ONLY=S1[,S2] runs only those parts; the run fails at the end when a part failed.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { launch, sleep, tmpDir } from './harness.mjs'
import { watchdog } from '../qa/watchdog.mjs'

watchdog('frame198', 5)
const only = (process.env.FRAME198_ONLY || '').split(',').filter(Boolean)
const failed = []
async function part(id, label, fn) {
  if (only.length && !only.includes(id)) return
  try {
    await fn()
    console.log('ok', id, label)
  } catch (err) {
    failed.push(id)
    console.log('FAIL', id, label, '\n   ', String(err?.stack ?? err).split('\n').slice(0, 16).join('\n    '))
  }
}
async function until(fn, label, ms = 12000) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < ms) {
    last = await fn()
    if (last) return last
    await sleep(50)
  }
  throw new Error(`timeout waiting for ${label} (last ${JSON.stringify(last)})`)
}

// a certificate for the made-up names, made for the run and accepted by the app under test alone
const dir = tmpDir('swyr-frame198-')
const [keyFile, certFile] = ['key', 'crt'].map((x) => path.join(dir, 'site.' + x))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '2', '-subj', '/CN=evil.example', '-addext', 'subjectAltName=DNS:evil.example,DNS:*.bank.example'], { stdio: 'ignore' })
const [key, cert] = [keyFile, certFile].map((f) => fs.readFileSync(f, 'utf8'))

/** the requests the server saw, as host without its port, and path */
const seen = []
const held = []
const handle = (req, res) => {
  const host = String(req.headers.host).replace(/:\d+$/, '')
  const { pathname } = new URL(req.url, 'https://x')
  seen.push(host + pathname)
  if (pathname === '/to-file') return void res.writeHead(302, { location: `https://files.bank.example:${SP}/file#part` }).end()
  if (pathname === '/file') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="frame198.bin"' }).end('file')
  if (pathname === '/held') return void held.push(res)
  res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!doctype html><title>page ${pathname.slice(1)}</title><h1>page</h1>`)
}
const server = https.createServer({ key, cert }, handle)
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const SP = server.address().port
const evil = `https://evil.example:${SP}`
process.env.SWYR_TEST_HOST_RULES = 'MAP *.example 127.0.0.1'
process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')

const t = await launch()
const ev = (fn, arg) => t.app.evaluate(fn, arg)
const pages = () => ev(({ webContents }) => webContents.getAllWebContents().filter((w) => !w.isDestroyed()).map((w) => ({ id: w.id, url: w.mainFrame.url, title: w.getTitle(), loading: w.isLoadingMainFrame() })))
/** a page of the first site in a new tab */
const open = async (name) => {
  const url = `${evil}/${name}`
  await t.dispatch('tab.new', { url })
  return (await until(async () => (await pages()).find((x) => x.url === url && x.title === 'page ' + name && !x.loading), url)).id
}
/** (the page still shown runs it, also while the tab is on its way to another one) */
const run = (id, js) => ev(({ webContents }, [i, code]) => webContents.fromId(i).mainFrame.executeJavaScript(code, true), [id, js])
const addFrame = (id, url) => run(id, `document.body.append(Object.assign(document.createElement('iframe'), { src: ${JSON.stringify(url)} })); 1`)

try {
  await t.waitFor((s) => s.windows?.length === 1, 'the window')

  /** what a server that asks a tab for a certificate gets, when the person would take the first one */
  const certificate = (id, server) =>
    ev(
      ({ app, webContents }, a) =>
        new Promise((resolve) => {
          const person = { commonName: 'Person 1', organizations: [], organizationUnits: [], locality: '', state: '', country: '' }
          const list = [{ subjectName: 'Person 1', issuerName: 'Test CA', serialNumber: '1', validStart: 1700000000, validExpiry: 2000000000, fingerprint: 'sha256/person1', data: '', subject: person, issuer: person, issuerCert: null }]
          globalThis.__swyr.clientCertAnswers([0])
          app.emit('select-client-certificate', { preventDefault() {} }, webContents.fromId(a.id), a.server, list, (c) => resolve({ how: globalThis.__swyr.clientCertLog().at(-1).how, sent: c?.fingerprint ?? null }))
        }),
      { id, server }
    )
  const REFUSED = { how: 'refused', sent: null }
  const downloads = async () => (await t.state()).downloads.length

  await part('S1', 'a download of the page shown leaves the load under way: its site still gets the sheet', async () => {
    const got = []
    for (const [name, host, start] of [
      ['frame', 'login1.bank.example', (id) => addFrame(id, `${evil}/file?frame`)],
      ['link', 'login2.bank.example', (id) => run(id, `Object.assign(document.createElement('a'), { href: '/file?link', download: 'link.bin' }).click(); 1`)]
    ]) {
      const id = await open('s1' + name)
      await run(id, `location.href = 'https://${host}:${SP}/held'; 1`)
      await until(() => seen.includes(`${host}/held`), 'the request of the page to come')
      const before = await downloads()
      await start(id)
      await until(async () => (await downloads()) > before, 'the download')
      const during = await certificate(id, `${host}:${SP}`)
      await run(id, 'window.stop(); 1')
      await sleep(500)
      got.push({ name, during, after: await certificate(id, `${host}:${SP}`) })
    }
    const right = { during: { how: 'asked', sent: 'sha256/person1' }, after: REFUSED }
    assert.deepEqual(got, [{ name: 'frame', ...right }, { name: 'link', ...right }])
  })

  await part('S2', 'a load that becomes a download after a redirect is over: no sheet and no certificate', async () => {
    for (const busy of [false, true]) {
      const id = await open(busy ? 's2busy' : 's2')
      if (busy) {
        await addFrame(id, `${evil}/held?frame`)
        await until(() => seen.includes('evil.example/held'), 'the request of the frame')
      }
      const before = await downloads()
      await run(id, `location.href = 'https://login3.bank.example:${SP}/to-file#start'; 1`)
      await until(async () => (await downloads()) > before, 'the download')
      for (const host of ['login3', 'files']) assert.deepEqual(await certificate(id, `${host}.bank.example:${SP}`), REFUSED, `${host}${busy ? ', while the page loads a frame' : ''}`)
    }
  })
} finally {
  await t.close()
  for (const res of held.splice(0)) res.destroy()
  server.closeAllConnections()
  server.close()
}
console.log(failed.length ? `frame198: failed ${failed.join(', ')}` : 'frame198: passed')
process.exitCode = failed.length ? 1 : 0
