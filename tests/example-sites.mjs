// example.com, example.org and example.net (and their subdomains) served by this test process instead of the live
// sites: one local https server on a random port, the names pointed at 127.0.0.1 inside the test app only
// (SWYR_TEST_HOST_RULES), its certificate trusted by fingerprint (SWYR_TEST_TRUST_CERT). The pages stay https, on three
// different sites, with the live page's title; only the port in the address differs. Call it before launch().
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { tmpDir } from './harness.mjs'

const NAMES = ['example.com', 'example.org', 'example.net']
const PAGE = `<!doctype html><html lang="en"><head><title>Example Domain</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><div><h1>Example Domain</h1><p>This domain is for use in documentation examples without needing permission.</p><p><a href="https://example.com/more">Learn more</a></p></div></body></html>`

/** starts the server and points the next launch() at it: { com, org, net } are the origins (https://example.com:port) */
export async function serveExampleSites() {
  const dir = tmpDir('swyr-example-sites-')
  const key = path.join(dir, 'site.key')
  const crt = path.join(dir, 'site.crt')
  const alt = NAMES.flatMap((n) => [`DNS:${n}`, `DNS:*.${n}`]).join(',')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2', '-subj', '/CN=example.com', '-addext', `subjectAltName=${alt}`], { stdio: 'ignore' })
  const cert = fs.readFileSync(crt, 'utf8')
  const server = https.createServer({ key: fs.readFileSync(key, 'utf8'), cert }, (req, res) => {
    if (req.url === '/favicon.ico') return void res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  const { port } = server.address()
  process.env.SWYR_TEST_HOST_RULES = NAMES.flatMap((n) => [n, `*.${n}`]).map((n) => `MAP ${n} 127.0.0.1`).join(',')
  process.env.SWYR_TEST_TRUST_CERT = 'sha256/' + crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('base64')
  return {
    port,
    com: `https://example.com:${port}`,
    org: `https://example.org:${port}`,
    net: `https://example.net:${port}`,
    close: () => {
      server.close()
      server.closeAllConnections()
    }
  }
}
