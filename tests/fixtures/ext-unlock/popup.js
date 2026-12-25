/* global chrome, document */
// asks the worker for the view once, as the page opens, then shows what the worker sends
const show = (v) => {
  document.getElementById('view').textContent = v
}
chrome.runtime.onMessage.addListener((m) => {
  if (m.name === 'view') show(m.view)
})
chrome.runtime.sendMessage({ name: 'popup-opened' }).then((r) => show(r.view), (e) => show('error: ' + e.message))
