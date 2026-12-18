// Passkeys and security keys, headless. A local relying party (tests/fixtures/passkey-rp.html on http://localhost,
// a secure context) registers a passkey and signs in with it, checking every answer as a site's server would:
// challenge, origin, rp id hash, user presence and verification flags, and the assertion signature.
//   1. what the page sees with nothing set up (no platform authenticator; a request never completes on its own)
//   2. a security key (a CDP virtual CTAP2 key: test only) through Chromium's own WebAuthn, including the passkey
//      account choice swyr answers (src/main/security/WebAuthn.ts)
//   3. a password manager extension's passkeys (tests/fixtures/ext-passkey: the main-world takeover pattern password
//      manager extensions use) on the same page
//   4. the boundaries: no takeover on swyr:// pages or in a private window (extensions are not loaded there)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { launch, repo, sleep } from './harness.mjs'

process.env.SWYR_WARM_TABS ??= '2'
const step = (s) => console.log('step', s)
const page = fs.readFileSync(path.join(repo, 'tests/fixtures/passkey-rp.html'))
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(page)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const at = (p) => `http://localhost:${server.address().port}${p}`

const t = await launch()
/** run JavaScript in the tab showing a URL (by prefix), with a user gesture */
const inPage = (url, js) =>
  t.app.evaluate(
    async ({ webContents }, [u, j]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      if (!wc) return { error: 'no contents for ' + u }
      return wc.executeJavaScript(j, true)
    },
    [url, js]
  )
async function open(url, windowId) {
  const id = windowId === undefined ? await t.dispatch('tab.new', { url }) : await t.app.evaluate((_e, [w, u]) => globalThis.__swyr.dispatchIn(w, 'tab.new', { url: u }), [windowId, url])
  const t0 = Date.now()
  while (Date.now() - t0 < 15000) {
    const ready = await inPage(url, 'document.readyState === "complete" && typeof passkeyRegister === "function"').catch(() => false)
    if (ready === true) return id
    await sleep(200)
  }
  throw new Error('page did not load: ' + url)
}
const cdp = (url, method, params) =>
  t.app.evaluate(
    async ({ webContents }, [u, m, p]) => {
      const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith(u))
      if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
      return wc.debugger.sendCommand(m, p)
    },
    [url, method, params]
  )
const log = () => t.app.evaluate(() => globalThis.__swyr.webauthnLog())

try {
  await t.waitFor((s) => s.windows?.length === 1, 'initial state')

  step('1. nothing set up: no platform authenticator, and a request does not complete by itself')
  const bare = at('/bare')
  await open(bare)
  const probe = await inPage(bare, 'passkeyProbe()')
  console.log('PASSKEYS baseline', JSON.stringify({ uvpa: probe.uvpa, conditional: probe.conditional, uvpaCapability: probe.capabilities?.userVerifyingPlatformAuthenticator }))
  assert.equal(probe.secure, true)
  assert.equal(probe.webauthn, 'function')
  assert.equal(probe.uvpa, false, 'no platform authenticator without the Touch ID entitlement')
  const stuck = await inPage(bare, 'passkeyRegister({ timeoutMs: 1000 })')
  console.log('PASSKEYS baseline create', JSON.stringify(stuck))
  assert.equal(stuck.ok, false)
  assert.equal(stuck.error, 'TimeoutError', 'with no authenticator the request waits until the page gives up')

  step('2. security key (virtual CTAP2 key over USB, test only) through Chromium WebAuthn')
  const key = at('/key')
  await open(key)
  await cdp(key, 'WebAuthn.enable', { enableUI: false })
  const { authenticatorId } = await cdp(key, 'WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
  })
  const kc = await inPage(key, `passkeyRegister({ attachment: 'cross-platform', name: 'alex@example.test' })`)
  assert.ok(kc.ok && kc.uv && kc.up && kc.isPkc, 'security key passkey created: ' + JSON.stringify(kc))
  const kg = await inPage(key, 'passkeySignIn({ discoverable: false })')
  assert.ok(kg.ok && kg.okSig && kg.uv, 'security key sign-in with an allow list: ' + JSON.stringify(kg))
  const kd = await inPage(key, 'passkeySignIn({ discoverable: true })')
  assert.ok(kd.ok && kd.okSig && kd.user === 'alex@example.test', 'one passkey on the key: used at once: ' + JSON.stringify(kd))
  assert.deepEqual((await log()).at(-1), { rpId: 'localhost', accounts: 1, how: 'single', picked: true })
  const kc2 = await inPage(key, `passkeyRegister({ attachment: 'cross-platform', name: 'sam@example.test' })`)
  assert.ok(kc2.ok, 'second passkey on the key')
  const creds = await cdp(key, 'WebAuthn.getCredentials', { authenticatorId })
  assert.equal(creds.credentials.length, 2)
  // two passkeys: the person picks one on the sheet (the test answers the second, then Cancel)
  await t.app.evaluate(() => globalThis.__swyr.webauthnAnswers([1, null]))
  const pick = await inPage(key, 'passkeySignIn({ discoverable: true })')
  assert.ok(pick.ok && ['alex@example.test', 'sam@example.test'].includes(pick.user), 'chosen passkey signs in: ' + JSON.stringify(pick))
  assert.deepEqual((await log()).at(-1), { rpId: 'localhost', accounts: 2, how: 'asked', picked: true })
  const cancel = await inPage(key, 'passkeySignIn({ discoverable: true })')
  assert.equal(cancel.ok, false)
  assert.equal(cancel.error, 'NotAllowedError', 'Cancel on the sheet fails the sign-in')
  assert.deepEqual((await log()).at(-1), { rpId: 'localhost', accounts: 2, how: 'asked', picked: false })
  await cdp(key, 'WebAuthn.removeVirtualAuthenticator', { authenticatorId })
  console.log('PASSKEYS security key ok')

  step('3. password manager extension passkeys: main-world takeover answers create and get')
  await t.dispatch('extensions.loadUnpacked', { path: path.join(repo, 'tests/fixtures/ext-passkey') })
  await t.waitFor((s) => (s.extensions || []).some((e) => e.name === 'swyr passkey test'), 'test passkey extension loaded')
  const rp = at('/rp')
  await open(rp)
  const marks = await inPage(rp, '({ ...document.documentElement.dataset })')
  assert.equal(marks.swyrPasskeyTest, 'main', 'main-world content script ran at document_start')
  assert.equal(marks.swyrPasskeyIsolated, 'isolated', 'isolated content script ran')
  const p2 = await inPage(rp, 'passkeyProbe()')
  assert.equal(p2.uvpa, true, 'the extension reports a user-verifying authenticator')
  await inPage(rp, `window.__frames = []; new MutationObserver((l) => l.forEach((m) => m.addedNodes.forEach((n) => n.dataset?.swyrPasskeyConfirm && window.__frames.push(n.src.split('#')[0])))).observe(document.documentElement, { subtree: true, childList: true }); true`)
  const ec = await inPage(rp, 'passkeyRegister()')
  assert.ok(ec.ok && ec.isPkc && ec.type === 'public-key' && ec.uv && ec.up && ec.alg === -7, 'extension passkey created: ' + JSON.stringify(ec))
  const eg = await inPage(rp, 'passkeySignIn({ discoverable: false })')
  assert.ok(eg.ok && eg.okSig && eg.uv && eg.id === ec.id, 'extension passkey sign-in, signature verified: ' + JSON.stringify(eg))
  const ed = await inPage(rp, 'passkeySignIn({ discoverable: true })')
  assert.ok(ed.ok && ed.okSig && ed.user === 'alex@example.test', 'extension passkey sign-in without a username: ' + JSON.stringify(ed))
  const frames = await inPage(rp, 'window.__frames')
  assert.equal(frames.length, 3, 'the extension sheet (a web-accessible frame) loaded inside the site for each request')
  assert.match(frames[0], /^chrome-extension:\/\/[a-p]{32}\/confirm\.html$/)
  console.log('PASSKEYS extension route ok', JSON.stringify({ create: ec.ms, get: eg.ms }))

  step('4a. no takeover on swyr:// pages')
  await t.dispatch('tab.new', { url: 'swyr://newtab' })
  await sleep(800)
  const internal = await t.app.evaluate(async ({ webContents }) => {
    const wc = webContents.getAllWebContents().find((w) => !w.isDestroyed() && w.getURL().startsWith('swyr://newtab'))
    return wc ? wc.executeJavaScript('({ marks: { ...document.documentElement.dataset }, frames: document.querySelectorAll("iframe[data-swyr-passkey-confirm]").length })') : null
  })
  assert.ok(internal, 'swyr://newtab open')
  assert.equal(internal.marks.swyrPasskeyTest, undefined, 'extension main-world script never runs in swyr:// pages')
  assert.equal(internal.marks.swyrPasskeyIsolated, undefined)

  step('4b. private window: extensions are not loaded, so the page sees only the browser')
  await t.dispatch('window.newIncognito')
  const s = await t.waitFor((s) => s.windows.some((w) => w.incognito === true), 'private window')
  const inc = s.windows.find((w) => w.incognito)
  const priv = at('/private')
  await open(priv, inc.id)
  const pm = await inPage(priv, '({ ...document.documentElement.dataset })')
  assert.equal(pm.swyrPasskeyTest, undefined, 'no extension takeover in a private window')
  const pp = await inPage(priv, 'passkeyProbe()')
  assert.equal(pp.uvpa, false)
  const pc = await inPage(priv, 'passkeyRegister({ timeoutMs: 800 })')
  assert.equal(pc.ok, false, 'the regular window extension passkeys are not reachable from a private window')
  console.log('PASSKEYS boundaries ok')
  console.log('passkeys e2e passed')
} finally {
  await t.close()
  server.close()
}
