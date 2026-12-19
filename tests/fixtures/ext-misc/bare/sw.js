/* global chrome */
// tests/ext-misc-e2e.mjs drives this worker from driver.html: it opens a native port that the worker holds, and reports
// what the port saw. The same file is in every ext-misc fixture with a worker.
const ports = {}
const res = async (fn) => {
  try {
    const r = await fn()
    return { ok: r === undefined ? null : r }
  } catch (e) {
    return { err: String((e && e.message) || e) }
  }
}
const steps = {
  hello: () => true,
  connect({ key, host }) {
    const seen = { messages: [], disconnected: false, error: null }
    const port = chrome.runtime.connectNative(host)
    port.onMessage.addListener((m) => seen.messages.push(m))
    port.onDisconnect.addListener(() => {
      seen.disconnected = true
      seen.error = chrome.runtime.lastError ? chrome.runtime.lastError.message : null
    })
    ports[key] = { port, seen }
    return true
  },
  post({ key, message }) {
    ports[key].port.postMessage(message)
    return true
  },
  seen: ({ key }) => ports[key] && ports[key].seen,
  send: ({ host, message }) => res(() => chrome.runtime.sendNativeMessage(host, message))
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
