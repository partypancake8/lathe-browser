/* global chrome, btoa */
// tests/ext-gates2-e2e.mjs drives this worker from driver.html. `call` makes one chrome.* call and reports what came
// back ({ ok } or { err }); the events the extension heard are kept for the `seen` step. The same file is in every
// ext-gates2 fixture, which differ only in their manifests.
const seen = { events: [], debug: [] }
const listen = (ns, name, push) => {
  try {
    const ev = chrome[ns] && chrome[ns][name]
    if (ev && typeof ev.addListener === 'function') ev.addListener((...a) => push(a))
  } catch {
    /* not available to this extension */
  }
}
listen('action', 'onClicked', (a) => seen.events.push({ event: 'action.onClicked', tabId: a[0] && a[0].id }))
listen('permissions', 'onAdded', (a) => seen.events.push({ event: 'permissions.onAdded', value: a[0] }))
listen('permissions', 'onRemoved', (a) => seen.events.push({ event: 'permissions.onRemoved', value: a[0] }))
listen('downloads', 'onErased', (a) => seen.events.push({ event: 'downloads.onErased', id: a[0] }))

// how the worker answers a paused request (Fetch domain): null leaves it to the test
let fetchMode = null
let fetchUrl = null
// mode 'answer': the command and params to answer with (headers: true sends the headers it was shown, plus params.headers)
let fetchSpec = null
listen('debugger', 'onEvent', async ([source, method, params]) => {
  seen.debug.push({ sessionId: source && source.sessionId, method })
  // a sign-in challenge answered with a name and password, sent with a url the command does not have
  if (method === 'Fetch.authRequired' && fetchMode === 'auth') {
    const creds = (fetchSpec && fetchSpec.auth) || { response: 'ProvideCredentials', username: 'u', password: 'p' }
    try {
      await chrome.debugger.sendCommand({ tabId: source.tabId }, 'Fetch.continueWithAuth', { requestId: params.requestId, authChallengeResponse: creds, url: fetchUrl })
      seen.events.push({ event: 'continue', mode: fetchMode, tag: fetchSpec && fetchSpec.tag, ok: true })
    } catch (e) {
      seen.events.push({ event: 'continue', mode: fetchMode, tag: fetchSpec && fetchSpec.tag, err: String((e && e.message) || e) })
      await chrome.debugger.sendCommand({ tabId: source.tabId }, 'Fetch.continueWithAuth', { requestId: params.requestId, authChallengeResponse: { response: 'CancelAuth' } }).catch(() => undefined)
    }
    return
  }
  if (method !== 'Fetch.requestPaused' || !fetchMode) return
  const atResponse = typeof params.responseStatusCode === 'number'
  const plainAnswer = atResponse ? 'Fetch.continueResponse' : 'Fetch.continueRequest'
  if (fetchMode === 'auth' || (fetchMode === 'relocate' && !atResponse)) {
    await chrome.debugger.sendCommand({ tabId: source.tabId }, plainAnswer, { requestId: params.requestId }).catch(() => undefined)
    return
  }
  const shown = Object.entries((params.request && params.request.headers) || {}).map(([name, value]) => ({ name, value: String(value) }))
  const cmd = { requestId: params.requestId }
  if (fetchMode === 'inject-cookie') cmd.headers = [...shown, { name: 'Cookie', value: 'injected=1' }]
  if (fetchMode === 'copy-headers') cmd.headers = [...shown, { name: 'X-Ext', value: '1' }]
  // another address for the same request (retarget), or an answer that sends the page there (redirect)
  if (fetchMode === 'retarget') cmd.url = fetchUrl
  let answer = fetchMode === 'redirect' ? 'Fetch.fulfillRequest' : 'Fetch.continueRequest'
  if (fetchMode === 'redirect') Object.assign(cmd, { responseCode: 302, responseHeaders: [{ name: 'Location', value: fetchUrl }] })
  // an answer that sets a cookie, sent with a url the command does not have
  if (fetchMode === 'fulfill-cookie') {
    answer = 'Fetch.fulfillRequest'
    Object.assign(cmd, { responseCode: 200, responseHeaders: [{ name: 'Set-Cookie', value: 'w1=stolen; Path=/' }, { name: 'Content-Type', value: 'application/json' }], body: btoa('{"w1":true}'), url: fetchUrl })
  }
  // a server redirect answered with another Location (no responseCode)
  if (fetchMode === 'relocate') {
    answer = 'Fetch.continueResponse'
    cmd.responseHeaders = [{ name: 'Location', value: fetchUrl }]
  }
  if (fetchMode === 'answer') {
    answer = fetchSpec.answer || plainAnswer
    Object.assign(cmd, fetchSpec.params || {})
    if (fetchSpec.headers) cmd.headers = [...shown, ...((fetchSpec.params && fetchSpec.params.headers) || [])]
  }
  try {
    await chrome.debugger.sendCommand({ tabId: source.tabId }, answer, cmd)
    seen.events.push({ event: 'continue', mode: fetchMode, tag: fetchSpec && fetchSpec.tag, ok: true, shown: shown.map((h) => h.name.toLowerCase()) })
  } catch (e) {
    seen.events.push({ event: 'continue', mode: fetchMode, tag: fetchSpec && fetchSpec.tag, err: String((e && e.message) || e) })
    // a refused continue must not leave the page waiting
    await chrome.debugger.sendCommand({ tabId: source.tabId }, plainAnswer, { requestId: params.requestId }).catch(() => undefined)
  }
})

const res = async (fn) => {
  try {
    const r = await fn()
    if (r && typeof r === 'object' && typeof r.__swyrApiError === 'string') return { err: r.__swyrApiError, raw: true }
    return { ok: r === undefined ? null : r }
  } catch (e) {
    return { err: String((e && e.message) || e) }
  }
}
const steps = {
  hello: () => true,
  seen: () => seen,
  clear() {
    seen.events = []
    seen.debug = []
    return true
  },
  setFetchMode({ mode, url, spec }) {
    fetchMode = mode || null
    fetchUrl = url || null
    fetchSpec = spec || null
    return true
  },
  call: ({ ns, fn, args }) => res(() => chrome[ns][fn](...(args || [])))
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args || {}))
    .then(
      (r) => reply(r),
      (e) => reply({ error: String((e && e.message) || e) })
    )
  return true
})
