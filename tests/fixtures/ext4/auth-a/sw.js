/* global chrome, setTimeout */
// answers onAuthRequired as told (chrome.storage.local "mode"): none, creds (after "delay" ms) or cancel
const NAME = 'ext4-a'
let asked = 0
chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    asked++
    chrome.storage.local.get({ mode: 'none', delay: 0 }).then(({ mode, delay }) => {
      const answer = mode === 'creds' ? { authCredentials: { username: NAME, password: 'pw' } } : mode === 'cancel' ? { cancel: true } : undefined
      setTimeout(() => callback(answer), delay)
    })
  },
  { urls: ['http://127.0.0.1/*'] },
  ['asyncBlocking']
)
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'mode') {
    chrome.storage.local.set({ mode: msg.mode, delay: msg.delay ?? 0 }).then(() => reply({ ok: true }))
    return true
  }
  if (msg?.type === 'asked') reply({ asked })
})
