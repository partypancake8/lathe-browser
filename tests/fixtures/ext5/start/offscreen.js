/* global chrome */
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target !== 'offscreen') return
  reply({ answered: msg.ask })
})
