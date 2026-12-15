/* global chrome, document */
// marks the page so the test can see the content script ran, and answers tabs.sendMessage
document.documentElement.dataset.swyrContentScript = '1'
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'content-ping') reply({ pong: true, title: document.title })
})
