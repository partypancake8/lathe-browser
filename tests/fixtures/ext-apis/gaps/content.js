/* global chrome, document */
// The gap test's content script: reads a closed shadow root through chrome.dom, and reads the extension's storage
// areas, as a password manager's or a page reader's content script does.
document.documentElement.dataset.swyrGapScript = '1'
const attempt = async (fn) => {
  try {
    return { value: await fn() }
  } catch (err) {
    return { error: String((err && err.message) || err) }
  }
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'gap-content') return
  Promise.resolve()
    .then(async () => {
      const host = document.getElementById('closed-host')
      const dom = typeof chrome.dom === 'object' && chrome.dom ? typeof chrome.dom.openOrClosedShadowRoot : 'no chrome.dom'
      const shadow = await attempt(() => {
        const root = chrome.dom.openOrClosedShadowRoot(host)
        return root ? root.querySelector('#inner').value : null
      })
      const plain = await attempt(() => chrome.dom.openOrClosedShadowRoot(document.body))
      const notElement = await attempt(() => chrome.dom.openOrClosedShadowRoot('x'))
      const session = await attempt(() => chrome.storage.session.get('k'))
      const local = await attempt(() => chrome.storage.local.get('l'))
      return { dom, shadow, plain: plain.error ? plain : { value: plain.value === null ? null : 'a root' }, notElement, session, local, openShadow: host && host.shadowRoot === null }
    })
    .then(reply, (err) => reply({ error: String(err) }))
  return true
})
