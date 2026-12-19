/* global chrome, fetch, importScripts, REPORT */
// The test writes config.js with REPORT, the local server that collects what this worker saw.
importScripts('config.js')
const report = (k, v) => fetch(`${REPORT}/report?k=${encodeURIComponent(k)}&v=${encodeURIComponent(JSON.stringify(v))}`).catch(() => {})
let selected = null
// set up on install, as many store extensions do: remember the tab in front of the window
chrome.runtime.onInstalled.addListener((details) => {
  report('installed', details)
  chrome.windows.getCurrent({ populate: true }, (w) => {
    const active = (w && Array.isArray(w.tabs) ? w.tabs : []).find((t) => t.active)
    selected = active ? active.id : null
    report('selected', selected)
  })
})
chrome.runtime.onInstalled.addListener(() => report('installed-second-listener', true))
// once per browser start, never on install or when the worker wakes again
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener((...args) => report('startup', args.length))
else report('startup-missing', true)
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg && msg.q === 'selected') {
    // no answer at all until the worker knows the tab, as the store extension behind bug 440 does
    if (selected === null) return false
    respond({ tabId: selected })
    return false
  }
  if (msg && msg.q === 'run') {
    // a message the popup hears and never answers, and one to a web tab with no content script
    chrome.runtime.sendMessage({ q: 'nobody-answers' }, () => {
      const e = chrome.runtime.lastError
      report('worker-port-closed', e ? e.message : null)
      chrome.tabs.sendMessage(msg.tabId, { q: 'hello' }, () => {
        const e2 = chrome.runtime.lastError
        report('worker-no-receiver', e2 ? e2.message : null)
      })
    })
    return false
  }
  return false
})
