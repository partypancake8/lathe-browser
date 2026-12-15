/* global chrome */
// tests/ext-apis-e2e.mjs asks this worker to capture the visible tab; it only works after a gesture on the extension
chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: 'grab', title: 'Grab', contexts: ['page'] }))
chrome.action.onClicked.addListener(() => {})
chrome.contextMenus.onClicked.addListener(() => {})
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'capture') return
  chrome.tabs.captureVisibleTab({ format: 'png' }).then(
    (url) => reply({ ok: url.startsWith('data:image/png;base64,') }),
    (err) => reply({ error: String(err.message || err) })
  )
  return true
})
