/* global chrome, self, console, setTimeout */
// the worker answers messages and ports, and can ask about its own views like its pages do
const started = Date.now()
const ports = new Set()
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'ping') {
    reply({ pong: true, started, from: msg.from })
    return
  }
  if (msg?.type === 'ping-later') {
    setTimeout(() => reply({ pong: true, later: true, started }), 50)
    return true
  }
  if (msg?.type === 'probe') {
    probeWorker().then(reply)
    return true
  }
  if (msg?.type === 'open-offscreen') {
    chrome.offscreen
      .createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'test' })
      .then(() => reply({ ok: true }), (err) => reply({ error: String(err.message || err) }))
    return true
  }
  if (msg?.type === 'media') {
    chrome.runtime.sendMessage({ type: 'offscreen-media' }).then(reply, (err) => reply({ error: String(err.message || err) }))
    return true
  }
  if (msg?.type === 'open-panel') {
    chrome.windows
      .getLastFocused()
      .then((w) => chrome.sidePanel.open({ windowId: w.id }))
      .then(() => reply({ ok: true }), (err) => reply({ error: String(err.message || err) }))
    return true
  }
  if (msg?.type === 'open-tab') {
    chrome.tabs.create({ url: chrome.runtime.getURL('page.html'), active: false }).then((t) => reply({ id: t.id }), (err) => reply({ error: String(err.message || err) }))
    return true
  }
})
chrome.runtime.onConnect.addListener((port) => {
  ports.add(port)
  port.onDisconnect.addListener(() => ports.delete(port))
  port.onMessage.addListener((m) => {
    if (m?.type === 'ping') port.postMessage({ pong: true, started })
  })
})
async function probeWorker() {
  const out = { where: 'worker' }
  try {
    out.contexts = (await chrome.runtime.getContexts({})).map((c) => c.contextType).sort()
  } catch (err) {
    out.contexts = 'error: ' + (err.message || err)
  }
  out.views = typeof chrome.extension?.getViews === 'function' ? chrome.extension.getViews().length : 'absent'
  out.background = typeof chrome.runtime.getBackgroundPage === 'function' ? 'present' : 'absent'
  return out
}
self.probeWorker = probeWorker
// every worker that runs says whether its own API calls keep working for a few seconds (the test reads the lines)
;(async () => {
  for (let i = 0; i < 8; i++) {
    try {
      await chrome.storage.local.set({ ['seen-' + started]: i })
    } catch (err) {
      console.log(`swyr-runtime-worker ${started} failed: ${err.message || err}`)
      return
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  console.log(`swyr-runtime-worker ${started} ok`)
})()
