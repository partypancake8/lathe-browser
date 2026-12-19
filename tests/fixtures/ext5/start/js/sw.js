/* global chrome */
// asks for the window in front as soon as it starts (before any page of its own is open), records navigation events,
// and answers the test's driver page
const settle = (p) => Promise.resolve(p).then((v) => ({ value: v ?? null }), (err) => ({ error: String(err?.message ?? err) }))
const windowOf = (w) => (w && typeof w === 'object' ? { id: w.id, focused: w.focused, type: w.type, tabs: Array.isArray(w.tabs) ? w.tabs.length : null } : w)
const atStart = Promise.all([settle(chrome.windows.getCurrent()), settle(chrome.windows.getLastFocused({ populate: true }))]).then(([current, last]) => ({
  current: { ...current, value: windowOf(current.value) },
  last: { ...last, value: windowOf(last.value) }
}))

const nav = []
const record = (type) => (d) => nav.push({ type, tabId: d.tabId, frameId: d.frameId, url: d.url, documentId: d.documentId, parentDocumentId: d.parentDocumentId, documentLifecycle: d.documentLifecycle })
const filter = { url: [{ schemes: ['http', 'https'] }] }
chrome.webNavigation.onCommitted.addListener(record('committed'), filter)
chrome.webNavigation.onDOMContentLoaded.addListener(record('dom'), filter)
chrome.webNavigation.onCompleted.addListener(record('completed'), filter)

/** a path, a dictionary of paths, or pixels: whether setIcon took it, as Chrome answers */
const icon = (details) => settle(chrome.action.setIcon(details))

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.target === 'offscreen') return
  const done = (p) => {
    settle(p).then(reply)
    return true
  }
  if (msg?.type === 'start') return done(atStart)
  if (msg?.type === 'now') return done(Promise.all([settle(chrome.windows.getCurrent()), settle(chrome.windows.getLastFocused())]).then(([c, l]) => ({ current: windowOf(c.value) ?? c, last: windowOf(l.value) ?? l })))
  if (msg?.type === 'icons') {
    const url = (p) => chrome.runtime.getURL(p)
    return done(
      (async () => ({
        fullUrl: await icon({ path: url('icons/a16.png') }),
        relativeToWorker: await icon({ path: '../icons/a16.png' }),
        clampedAtRoot: await icon({ path: '../../icons/a16.png' }),
        fromRoot: await icon({ path: '/icons/a16.png' }),
        sizes: await icon({ path: { 16: '../icons/a16.png', 32: url('icons/a32.png') } }),
        missing: await icon({ path: '../icons/none.png' }),
        otherExtension: await icon({ path: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/icons/a16.png' }),
        webAddress: await icon({ path: 'http://127.0.0.1:1/icons/a16.png' })
      }))()
    )
  }
  if (msg?.type === 'nav') return done(Promise.resolve(nav.filter((n) => n.tabId === msg.tabId)))
  if (msg?.type === 'frames') return done(chrome.webNavigation.getAllFrames({ tabId: msg.tabId }).then((list) => list.map((f) => ({ frameId: f.frameId, documentId: f.documentId, parentDocumentId: f.parentDocumentId, url: f.url }))))
  if (msg?.type === 'frame') return done(chrome.webNavigation.getFrame({ tabId: msg.tabId, frameId: msg.frameId }).then((f) => f && { frameId: f.frameId, documentId: f.documentId, url: f.url }))
  if (msg?.type === 'offscreen') {
    return done(
      chrome.offscreen
        .createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'test' })
        .then(() => chrome.runtime.sendMessage({ target: 'offscreen', ask: 'hello' }))
    )
  }
})
