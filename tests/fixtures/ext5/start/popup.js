/* global chrome, window */
// what a popup asks first: the active tab of its window, and its window
window.result = Promise.all([
  chrome.tabs.query({ currentWindow: true, active: true }).then((tabs) => tabs.map((t) => ({ id: t.id, windowId: t.windowId, url: t.url })), (err) => 'error: ' + err.message),
  chrome.windows.getCurrent().then((w) => w && w.id, (err) => 'error: ' + err.message)
]).then(([tabs, windowId]) => ({ tabs, windowId }))
