/* global chrome, window, location, navigator */
// every page of the extension: what it learns about its views and contexts, and what its added APIs answer
window.contexts = async (filter = {}) =>
  (await chrome.runtime.getContexts(filter)).map((c) => ({ type: c.contextType, url: String(c.documentUrl ?? '').replace(/^chrome-extension:\/\/[a-p]{32}\//, ''), tabId: c.tabId, windowId: c.windowId, frameId: c.frameId, incognito: c.incognito }))
window.views = (filter) => {
  try {
    return chrome.extension.getViews(filter).map((w) => w.location.pathname).sort()
  } catch (err) {
    return 'error: ' + err.message
  }
}
window.apis = () => ({ commands: typeof chrome.commands?.getAll, tabsQuery: typeof chrome.tabs?.query, tabsMove: typeof chrome.tabs?.move, sidePanel: typeof chrome.sidePanel?.open })
window.commandsAll = () =>
  new Promise((resolve) => {
    try {
      chrome.commands.getAll((list) => resolve(chrome.runtime.lastError ? 'error: ' + chrome.runtime.lastError.message : list.map((c) => c.name).sort()))
    } catch (err) {
      resolve('threw: ' + err.message)
    }
  })
window.tabsQuery = () =>
  chrome.tabs.query({}).then(
    (list) => list.length,
    (err) => 'error: ' + err.message
  )
window.clipboardRead = () =>
  navigator.clipboard.readText().then(
    () => 'granted',
    (err) => 'refused: ' + err.name
  )
window.clipboardState = () => navigator.permissions.query({ name: 'clipboard-read' }).then((s) => s.state, (err) => 'error: ' + err.name)
window.nativeOpen = (name) => {
  window.port = chrome.runtime.connectNative(name)
  window.portLog = []
  window.port.onMessage.addListener((m) => window.portLog.push(m))
  window.port.onDisconnect.addListener(() => window.portLog.push('disconnected: ' + (chrome.runtime.lastError?.message ?? '')))
  window.port.postMessage({ hello: location.pathname })
  return true
}
