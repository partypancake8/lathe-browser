/* global chrome, window, location, document, crypto */
// Isolated-world half of the test passkey provider: relays page requests to the service worker with
// chrome.runtime.sendMessage, and shows the extension's own confirmation frame (a web-accessible page) inside the
// site, the way password managers show their "use this passkey" sheet.
;(() => {
  const TAG = 'swyr-passkey-test'
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.tag !== TAG || e.data.dir !== 'to-ext') return
    const { id, op, publicKey, origin } = e.data
    if (origin !== location.origin) return
    const reqId = crypto.randomUUID()
    const frame = document.createElement('iframe')
    frame.src = chrome.runtime.getURL('confirm.html') + '#' + reqId
    frame.setAttribute('data-swyr-passkey-confirm', op)
    frame.style.cssText = 'position:fixed;right:12px;top:12px;width:320px;height:120px;border:0;z-index:2147483647'
    ;(document.body || document.documentElement).appendChild(frame)
    const reply = (msg) => {
      frame.remove()
      window.postMessage({ tag: TAG, dir: 'to-page', id, ...msg }, location.origin)
    }
    chrome.runtime.sendMessage({ type: 'request', reqId, op, publicKey, origin }, (res) => {
      if (chrome.runtime.lastError) return reply({ error: { name: 'NotAllowedError', message: chrome.runtime.lastError.message } })
      if (!res) return reply({ error: { name: 'NotAllowedError', message: 'no answer' } })
      reply(res)
    })
  })
  document.documentElement.dataset.swyrPasskeyIsolated = 'isolated'
})()
