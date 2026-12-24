/* global chrome, fetch */
// The limited request test's service worker (tests/ext-requests-e2e.mjs): the same rules and listeners as the full
// one, with host access to localhost and one other host only. Nothing it holds may touch the test server's requests to
// 127.0.0.1; its requests to localhost show that its rule and listener are live.
const seen = []
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (seen.length < 2000) seen.push({ url: d.url, initiator: d.initiator || '' })
}, { urls: ['<all_urls>'] })

const steps = {
  async rules() {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [21],
      addRules: [{ id: 21, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/limited-block', resourceTypes: ['xmlhttprequest', 'main_frame', 'image'] } }]
    })
    return (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id)
  },
  seen: async () => seen,
  // a request of this extension's own: another extension's rules and listeners never touch it
  async fetch({ url }) {
    return fetch(url).then(
      (r) => r.text(),
      (e) => 'blocked: ' + e.message
    )
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(
      (r) => reply(r),
      (err) => reply({ error: String((err && err.message) || err) })
    )
  return true
})
