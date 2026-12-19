/* global chrome */
// tests/ext-permission-gates-e2e.mjs drives this worker from driver.html. Each step makes one set of calls and reports
// what came back ({ ok } or { err }); the events the extension heard are kept for the `seen` step. The same file is in
// every ext-gates fixture, which differ only in their manifests.
const seen = { cookies: [], nav: [], debug: [] }
const listen = (ns, names, push) => {
  for (const name of names) {
    try {
      const ev = chrome[ns] && chrome[ns][name]
      if (ev && typeof ev.addListener === 'function') ev.addListener((...a) => push(name, a))
    } catch {
      /* not available to this extension */
    }
  }
}
listen('cookies', ['onChanged'], (_n, [info]) => seen.cookies.push({ name: info && info.cookie && info.cookie.name, domain: info && info.cookie && info.cookie.domain }))
listen(
  'webNavigation',
  ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onHistoryStateUpdated', 'onErrorOccurred', 'onCreatedNavigationTarget', 'onReferenceFragmentUpdated'],
  (event, [d]) => seen.nav.push({ event, url: d && d.url, tabId: d && d.tabId })
)
listen('debugger', ['onEvent'], (_n, [source, method, params]) => seen.debug.push({ sessionId: source && source.sessionId, method, params }))

const res = async (fn) => {
  try {
    const r = await fn()
    return { ok: r === undefined ? null : r }
  } catch (e) {
    return { err: String((e && e.message) || e) }
  }
}
const names = (list) => (Array.isArray(list) ? list.map((c) => `${c.name}@${c.domain}`) : list)
const steps = {
  hello: () => true,
  seen: () => seen,
  clear() {
    seen.cookies = []
    seen.nav = []
    seen.debug = []
    return true
  },
  async cookies({ url, otherUrl, name, otherName, setName }) {
    return {
      getAll: await res(() => chrome.cookies.getAll({}).then(names)),
      get: await res(() => chrome.cookies.get({ url, name }).then((c) => c && c.name)),
      getOther: await res(() => chrome.cookies.get({ url: otherUrl, name: otherName }).then((c) => c && c.name)),
      getAllOther: await res(() => chrome.cookies.getAll({ url: otherUrl }).then(names)),
      set: await res(() => chrome.cookies.set({ url, name: setName, value: '1' }).then((c) => c && c.name)),
      setOther: await res(() => chrome.cookies.set({ url: otherUrl, name: setName, value: '1', secure: true }).then((c) => c && c.name)),
      remove: await res(() => chrome.cookies.remove({ url, name: setName }).then((r) => r && r.name)),
      removeOther: await res(() => chrome.cookies.remove({ url: otherUrl, name: otherName }).then((r) => r && r.name)),
      stores: await res(() => chrome.cookies.getAllCookieStores().then((s) => s.length))
    }
  },
  async frames({ tabId }) {
    return {
      all: await res(() => chrome.webNavigation.getAllFrames({ tabId }).then((l) => (Array.isArray(l) ? l.map((f) => f.url) : l))),
      top: await res(() => chrome.webNavigation.getFrame({ tabId, frameId: 0 }).then((f) => f && f.url))
    }
  },
  async tab({ tabId }) {
    const t = await chrome.tabs.get(tabId)
    return { url: t.url, title: t.title }
  },
  css: ({ tabId, code }) => res(() => chrome.tabs.insertCSS(tabId, { code })),
  attach: ({ tabId }) => res(() => chrome.debugger.attach({ tabId }, '1.3')),
  detach: ({ tabId }) => res(() => chrome.debugger.detach({ tabId })),
  send: ({ tabId, sessionId, method, params }) => res(() => chrome.debugger.sendCommand(sessionId ? { tabId, sessionId } : { tabId }, method, params || {})),
  targets: () => res(() => chrome.debugger.getTargets().then((l) => l.map((t) => t.url)))
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args || {}))
    .then(
      (r) => reply(r),
      (e) => reply({ error: String((e && e.message) || e) })
    )
  return true
})
