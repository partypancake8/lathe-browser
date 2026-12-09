// Requirement checks that need a restart, for rows of tests/requirements.json (the parity suite runs in one launch).
// SIGN-12: a site's persistent cookie and its localStorage survive quitting and starting swyr again, so sign-ins stay.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { launch, sleep } from './harness.mjs'

const step = (name) => console.log('requirements-e2e:', name)
const server = http.createServer((req, res) => {
  const headers = { 'content-type': 'text/html' }
  if (req.url === '/login') headers['set-cookie'] = 'swyrsession=kept; Max-Age=86400; Path=/; SameSite=Lax'
  res.writeHead(200, headers)
  res.end('<!doctype html><title>Site</title><h1>site</h1>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`
process.env.SWYR_WARM_TABS ??= '2'
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-req-e2e-'))
const inTab = (t, js) => t.app.evaluate((_e, code) => globalThis.__swyr.evalInActiveTab(code), js)
async function openAndWait(t, u) {
  await t.dispatch('tab.new', { url: u })
  await t.waitFor((s) => (s.items.find((i) => i.id === s.windows[0].activeItemId)?.url || '').startsWith(u), 'opened ' + u)
  await t.waitIdle()
  await sleep(300)
}

let t = await launch({ userData })
try {
  step('SIGN-12 a persistent cookie and localStorage survive a restart')
  await t.waitFor((s) => s.windows?.length === 1, 'started')
  await openAndWait(t, url('/login'))
  await inTab(t, `localStorage.setItem('swyrkept', 'yes'); 1`)
  assert.match(await inTab(t, 'document.cookie'), /swyrsession=kept/)
  await t.close()
  t = await launch({ userData })
  await t.waitFor((s) => s.windows?.length === 1, 'restarted')
  await openAndWait(t, url('/home'))
  assert.match(await inTab(t, 'document.cookie'), /swyrsession=kept/, 'cookie kept across the restart')
  assert.equal(await inTab(t, `localStorage.getItem('swyrkept')`), 'yes', 'localStorage kept across the restart')
} finally {
  await t.close()
  server.close()
}
console.log('requirements-e2e: all passed')
