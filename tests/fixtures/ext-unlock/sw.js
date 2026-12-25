/* global chrome, clients, crypto, navigator, setTimeout */
// The worker of a stand-in that asks its host for an unlock prompt when its popup opens. A connection to the host opens
// as the worker starts. As a popup opens, a connected worker asks for the prompt; one that knows it is disconnected
// connects again and then asks. The end of the native port alone does not change the state: the next request finds it out.
const HOST = 'swyr.unlock.host'
const born = Date.now()
const instance = crypto.randomUUID()
let state = { type: 'new' }
let port = null
const waiting = new Map()
const log = []
const note = (what, more) => log.push({ at: Date.now() - born, what, ...more })

const popupOpen = () => clients.matchAll({ type: 'window' }).then((l) => l.some((c) => c.url.startsWith(chrome.runtime.getURL('popup.html')) && c.visibilityState === 'visible'))
const show = (view) => chrome.runtime.sendMessage({ name: 'view', view }).catch(() => undefined)
async function setState(next) {
  state = next
  note('state', { state: next.type })
  if (next.type !== 'joining' && (await popupOpen())) show(await view(false))
}
/** set by 'slow-next': this many ms after the port ended, one message to a host that takes long, its answer kept in the storage */
let slowNext = 0
const askSlowly = () => chrome.runtime.sendNativeMessage(HOST, { id: 'slow', type: 'slow' }).then((r) => chrome.storage.local.set({ slow: { instance, id: r.id } }))
/** set by 'close-next': 1 s after the port ended, closes this window; what comes after is kept in the storage */
let closeNext = 0
const closeWindow = (id) => chrome.windows.remove(id).then(() => chrome.storage.local.set({ closed: { instance } }))
function connect() {
  if (port) return
  port = chrome.runtime.connectNative(HOST)
  port.onMessage.addListener((m) => {
    waiting.get(m.id)?.resolve(m)
    waiting.delete(m.id)
  })
  port.onDisconnect.addListener(() => {
    note('port closed', { error: chrome.runtime.lastError?.message ?? null })
    port = null
    if (slowNext) setTimeout(askSlowly, slowNext)
    slowNext = 0
    if (closeNext) setTimeout(closeWindow, 1000, closeNext)
    closeNext = 0
    for (const w of waiting.values()) w.reject(new Error('line gone'))
    waiting.clear()
  })
}
function invoke(type) {
  if (!port) return Promise.reject(new Error('no line'))
  const id = crypto.randomUUID()
  note('ask', { type })
  return Promise.race([
    new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject })
      port.postMessage({ id, type })
    }),
    new Promise((_r, reject) => setTimeout(() => reject(new Error('too slow')), 10000))
  ])
}
/** a request on a connection thought to be open: its failure ends the connection */
const request = (type) =>
  invoke(type).catch((e) => {
    void setState({ type: 'apart', reason: e.message })
    throw e
  })
let attempt = null
function connectWithApp() {
  attempt ??= (async () => {
    void setState({ type: 'joining' })
    try {
      connect()
      await invoke('hello')
      await setState({ type: 'joined' })
      return true
    } catch (e) {
      await setState({ type: 'apart', reason: e.message })
      return false
    }
  })().finally(() => (attempt = null))
  return attempt
}
/** what the popup shows; byPerson: the popup just opened */
async function view(byPerson) {
  if (state.type === 'joining') {
    if (byPerson) void attempt?.then((ok) => ok && request('prompt').catch(() => undefined))
    return 'connecting'
  }
  if (state.type === 'joined') {
    if (byPerson) request('prompt').catch(() => undefined)
    return 'unlock in the app'
  }
  if (byPerson) {
    setTimeout(() => void connectWithApp().then((ok) => ok && request('prompt').catch(() => undefined)), 50)
    return 'connecting'
  }
  return 'password'
}
chrome.runtime.onMessage.addListener((m, _s, answer) => {
  if (m.name === 'popup-opened') {
    note('popup')
    view(true).then((v) => answer({ view: v }))
    return true
  }
  if (m.name === 'slow-next') answer((slowNext = m.ms))
  if (m.name === 'close-next') answer((closeNext = m.windowId))
  if (m.name === 'debug') {
    chrome.debugger.attach({ tabId: m.tabId }, '1.3').then(() => answer('attached'), (e) => answer(e.message))
    return true
  }
  if (m.name === 'log') answer({ instance, state, log, brands: navigator.userAgentData.brands.map((b) => b.brand) })
  return undefined
})
void connectWithApp()
