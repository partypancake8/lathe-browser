/* global chrome */
// The second gap test extension: no webRequestAuthProvider, privacy or identity permission.
const seen = { auth: [] }
let listening = true
try {
  chrome.webRequest.onAuthRequired.addListener(
    (details, callback) => {
      seen.auth.push(details.url)
      callback({ authCredentials: { username: 'bare-user', password: 'bare-pass' } })
    },
    { urls: ['<all_urls>'] },
    ['asyncBlocking']
  )
} catch (err) {
  listening = String((err && err.message) || err)
}
const steps = {
  probe: async () => ({
    listening,
    privacy: chrome.privacy && chrome.privacy.services ? Object.keys(chrome.privacy.services) : 'none',
    identity: typeof chrome.identity,
    getZoom: typeof chrome.tabs.getZoom,
    setAccessLevel: typeof chrome.storage.local.setAccessLevel
  }),
  authSeen: async () => ({ auth: seen.auth })
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(reply, (err) => reply({ error: String((err && err.message) || err) }))
  return true
})
