/* global chrome, window, location, setTimeout, clearTimeout */
// every page of the extension: what it learns about its views, and whether its worker answers
const VIEW_TYPES = [undefined, 'tab', 'popup', 'notification']
async function probe() {
  const out = { where: location.pathname }
  try {
    out.contexts = (await chrome.runtime.getContexts({})).map((c) => c.contextType).sort()
  } catch (err) {
    out.contexts = 'error: ' + (err.message || err)
  }
  out.views = {}
  for (const type of VIEW_TYPES) {
    try {
      out.views[type ?? 'all'] = chrome.extension?.getViews ? chrome.extension.getViews(type ? { type } : undefined).length : 'absent'
    } catch (err) {
      out.views[type ?? 'all'] = 'error: ' + err.message
    }
  }
  out.background = await new Promise((resolve) => {
    if (typeof chrome.runtime.getBackgroundPage !== 'function') return resolve('absent')
    try {
      chrome.runtime.getBackgroundPage((page) => resolve(chrome.runtime.lastError ? 'error: ' + chrome.runtime.lastError.message : page ? 'page' : 'none'))
    } catch (err) {
      resolve('threw: ' + err.message)
    }
  })
  out.worker = await ping()
  return out
}
// one message to the worker, answered by it (an error message if not)
function ping(kind = 'ping') {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: kind, from: location.pathname }, (reply) => resolve(chrome.runtime.lastError ? 'error: ' + chrome.runtime.lastError.message : reply))
    } catch (err) {
      resolve('threw: ' + err.message)
    }
  })
}
function portPing() {
  return new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: 'probe' })
    const timer = setTimeout(() => resolve('no answer'), 5000)
    port.onMessage.addListener((m) => {
      clearTimeout(timer)
      resolve(m)
      port.disconnect()
    })
    port.onDisconnect.addListener(() => {
      clearTimeout(timer)
      resolve('disconnected: ' + (chrome.runtime.lastError?.message ?? ''))
    })
    port.postMessage({ type: 'ping' })
  })
}
// a port held open to the worker, as long-lived extension pages keep one
function holdPort() {
  window.heldPort = chrome.runtime.connect({ name: 'held' })
  window.heldPort.onDisconnect.addListener(() => (window.heldPortClosed = true))
  return true
}
window.holdPort = holdPort
window.probe = probe
window.ping = ping
window.portPing = portPing
// a page asks right away, as extensions do when they open (the answer is kept for the test)
window.firstProbe = probe()
