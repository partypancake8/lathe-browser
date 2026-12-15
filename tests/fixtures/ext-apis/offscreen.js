/* global chrome */
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg && msg.type === 'offscreen-ping') reply({ pong: 'offscreen' })
})
