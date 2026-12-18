/* global chrome, fetch, URL */
// tests/auth-providers-e2e.mjs: answers ext-realm with credentials at once, declines the rest
chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    fetch(new URL('/asked?who=fast&realm=' + encodeURIComponent(details.realm), details.url)).catch(() => undefined)
    if (details.realm === 'ext-realm') callback({ authCredentials: { username: 'ext-user', password: 'ext-pass' } })
    else callback({})
  },
  { urls: ['<all_urls>'] },
  ['asyncBlocking']
)
