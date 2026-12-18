/* global chrome, fetch */
// The request rules test's service worker (tests/ext-requests-e2e.mjs): declarativeNetRequest rules of every kind
// and webRequest listeners that record what they see, the way content blockers and privacy extensions use them.
const seen = []
const keep = (event) => (d) => {
  if (seen.length < 2000) {
    const hint = (d.requestHeaders || []).find((h) => h.name.toLowerCase() === 'sec-ch-ua')
    seen.push({ event, url: d.url, type: d.type, tabId: d.tabId, initiator: d.initiator || '', documentUrl: d.documentUrl || '', statusCode: d.statusCode, hint: hint ? hint.value : undefined })
  }
}
const listen = (fn) => {
  try {
    fn()
    return true
  } catch (err) {
    return String((err && err.message) || err)
  }
}
const listening = {
  beforeRequest: listen(() => chrome.webRequest.onBeforeRequest.addListener(keep('beforeRequest'), { urls: ['<all_urls>'] })),
  beforeSendHeaders: listen(() => chrome.webRequest.onBeforeSendHeaders.addListener(keep('beforeSendHeaders'), { urls: ['<all_urls>'] }, ['requestHeaders', 'extraHeaders'])),
  headersReceived: listen(() => chrome.webRequest.onHeadersReceived.addListener(keep('headersReceived'), { urls: ['<all_urls>'] }, ['responseHeaders'])),
  // Chrome gives blocking listeners to Manifest V3 extensions only when policy installs them
  blocking: listen(() => chrome.webRequest.onBeforeRequest.addListener((d) => (d.url.includes('/wr-block') ? { cancel: true } : undefined), { urls: ['<all_urls>'] }, ['blocking']))
}

const REQ = ['xmlhttprequest', 'main_frame', 'sub_frame', 'image', 'script']
const steps = {
  listening: async () => listening,
  async rules() {
    const ids = [11, 12, 13, 14, 15, 16, 17]
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: ids,
      addRules: [{ id: 11, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/dynamic-block', resourceTypes: REQ } }]
    })
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: ids,
      addRules: [
        { id: 12, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/session-block', resourceTypes: REQ } },
        { id: 13, priority: 1, action: { type: 'redirect', redirect: { transform: { path: '/redirected' } } }, condition: { urlFilter: '/dnr-redirect', resourceTypes: REQ } },
        {
          id: 14,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'x-dnr-req', operation: 'set', value: 'on' }],
            responseHeaders: [{ header: 'x-dnr-resp', operation: 'set', value: 'on' }]
          },
          condition: { urlFilter: '/dnr-headers', resourceTypes: REQ }
        },
        // redirects to a local file or to one of swyr's own pages must never load them
        { id: 15, priority: 1, action: { type: 'redirect', redirect: { url: 'file:///etc/hosts' } }, condition: { urlFilter: '/dnr-file', resourceTypes: REQ } },
        { id: 16, priority: 1, action: { type: 'redirect', redirect: { url: 'swyr://settings' } }, condition: { urlFilter: '/dnr-swyr', resourceTypes: REQ } },
        // swyr's own pages are never touched, whatever a rule matches
        { id: 17, priority: 1, action: { type: 'block' }, condition: { urlFilter: 'settings', resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'script', 'stylesheet', 'image'] } }
      ]
    })
    return {
      dynamic: (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id),
      session: (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id),
      enabled: await chrome.declarativeNetRequest.getEnabledRulesets()
    }
  },
  seen: async () => seen,
  async fetch({ url }) {
    return fetch(url).then(
      (r) => r.text(),
      (e) => 'blocked: ' + e.message
    )
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(
      (r) => reply(r),
      (err) => reply({ error: String((err && err.message) || err) })
    )
  return true
})
