/* global chrome, fetch, URL */
// tests/auth-providers-e2e.mjs: loaded first, so a provider asked one after another would hold the others back
chrome.webRequest.onAuthRequired.addListener(
  (details) => {
    fetch(new URL('/asked?who=slow&realm=' + encodeURIComponent(details.realm), details.url)).catch(() => undefined)
    // the callback is never called
  },
  { urls: ['<all_urls>'] },
  ['asyncBlocking']
)
