/* global chrome, self, fetch */
// the background service worker calls a site when its page asks, and says what it presents itself as
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.kind !== 'fetch' || typeof msg.url !== 'string') return undefined
  fetch(msg.url, { credentials: 'include' })
    .then((r) => r.text())
    .then(
      (text) => reply({ ok: true, text, brands: ((self.navigator.userAgentData && self.navigator.userAgentData.brands) || []).map((b) => b.brand), ua: self.navigator.userAgent }),
      (err) => reply({ ok: false, error: String(err) })
    )
  return true
})
