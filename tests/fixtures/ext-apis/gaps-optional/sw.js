/* global chrome */
// The third gap test extension: no host access until granted, so it may ask for it on a tab.
const attempt = async (fn) => {
  try {
    const value = await fn()
    return { value: value === undefined ? 'undefined' : value }
  } catch (err) {
    return { error: String((err && err.message) || err) }
  }
}
const steps = {
  hostAccess: async ({ tabId }) => ({
    add: await attempt(() => chrome.permissions.addHostAccessRequest({ tabId })),
    remove: await attempt(() => chrome.permissions.removeHostAccessRequest({ tabId })),
    addPattern: await attempt(() => chrome.permissions.addHostAccessRequest({ tabId, pattern: 'http://127.0.0.1/*' })),
    removePattern: await attempt(() => chrome.permissions.removeHostAccessRequest({ tabId, pattern: 'http://127.0.0.1/*' }))
  })
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(reply, (err) => reply({ error: String((err && err.message) || err) }))
  return true
})
