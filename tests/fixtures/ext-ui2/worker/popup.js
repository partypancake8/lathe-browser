/* global chrome, document, fetch, REPORT */
const report = (k, v) => fetch(`${REPORT}/report?k=${encodeURIComponent(k)}&v=${encodeURIComponent(JSON.stringify(v))}`).catch(() => {})
// the whole page is drawn inside a closed shadow root on body, as some store extensions do
const root = document.body.attachShadow({ mode: 'closed' })
const out = document.createElement('p')
out.textContent = 'waiting'
root.appendChild(out)
// heard, never answered
chrome.runtime.onMessage.addListener(() => {})
chrome.runtime.sendMessage({ q: 'selected' }, (r) => {
  const e = chrome.runtime.lastError
  report('popup-selected', e ? { error: e.message } : r)
  out.textContent = r && typeof r.tabId === 'number' ? `tab ${r.tabId}` : 'no tab'
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => chrome.runtime.sendMessage({ q: 'run', tabId: tabs[0] && tabs[0].id }))
})
