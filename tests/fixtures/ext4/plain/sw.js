/* global chrome */
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'contexts') {
    chrome.runtime.getContexts({}).then((list) => reply(list.map((c) => ({ type: c.contextType, url: String(c.documentUrl ?? '') }))))
    return true
  }
})
