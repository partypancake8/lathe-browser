/* global chrome, document, location, window */
// the side panel page: says where it is, tells the service worker it rendered, and closes itself when asked
document.getElementById('where').textContent = location.search
chrome.runtime.sendMessage({ type: 'panel-ready', url: location.href, hasTabs: typeof chrome.tabs.query === 'function' })
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'close-panel' && location.href === msg.url) window.close()
})
