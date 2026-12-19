/* global chrome, window */
// the test's driver: messages to the worker, and an icon set from a page (paths resolve against the page)
window.send = (msg) => chrome.runtime.sendMessage(msg)
window.pageIcon = () => chrome.action.setIcon({ path: 'icons/a32.png' }).then(() => 'ok', (err) => 'error: ' + err.message)
