/* global chrome */
// the worker answers its pages and the test: opens its surfaces, adds a context menu item, reports onInstalled
let installed = null
chrome.runtime.onInstalled.addListener((d) => (installed = d))
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const done = (p) => {
    Promise.resolve(p).then((v) => reply(v ?? { ok: true }), (err) => reply({ error: String(err.message || err) }))
    return true
  }
  if (msg?.type === 'ping') return void reply({ pong: true })
  if (msg?.type === 'installed') return void reply({ installed })
  if (msg?.type === 'open-offscreen') return done(chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'test' }))
  if (msg?.type === 'open-panel') return done(chrome.windows.getLastFocused().then((w) => chrome.sidePanel.open({ windowId: w.id })))
  if (msg?.type === 'open-tab') return done(chrome.tabs.create({ url: chrome.runtime.getURL('page.html'), active: false }).then((t) => ({ id: t.id })))
  if (msg?.type === 'contexts') {
    return done(chrome.runtime.getContexts(msg.filter ?? {}).then((list) => list.map((c) => ({ type: c.contextType, url: String(c.documentUrl ?? '').replace(/^chrome-extension:\/\/[a-p]{32}\//, ''), tabId: c.tabId, windowId: c.windowId, frameId: c.frameId, incognito: c.incognito }))))
  }
  if (msg?.type === 'menu') {
    return done(
      new Promise((resolve) => {
        chrome.contextMenus.removeAll(() => {
          chrome.contextMenus.create({ id: 'links-only', title: 'ext4 links only', contexts: ['all'], targetUrlPatterns: ['*://*/*'] }, () => {
            chrome.contextMenus.create({ id: 'always', title: 'ext4 always', contexts: ['all'] }, () => resolve({ ok: true }))
          })
        })
      })
    )
  }
  if (msg?.type === 'discard') return done(chrome.tabs.discard(msg.id).then(() => ({ ok: true })))
  if (msg?.type === 'get') return done(chrome.tabs.get(msg.id).then((t) => ({ index: t.index, windowId: t.windowId })))
  if (msg?.type === 'move') return done(chrome.tabs.move(msg.ids, { index: msg.index ?? -1 }).then((r) => ({ moved: Array.isArray(r) ? r.length : 1 })))
  if (msg?.type === 'highlight') return done(chrome.tabs.highlight(msg.info).then((w) => ({ window: w.id })))
})
