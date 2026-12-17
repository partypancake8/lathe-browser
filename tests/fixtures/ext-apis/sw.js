/* global chrome, setTimeout, URL, window, document, getComputedStyle */
// The test extension's service worker. tests/ext-apis-e2e.mjs drives it from driver.html: each { type: 'run', step }
// message runs one API family here, in the service worker (where extensions use most of these APIs), and answers
// with what it saw. Errors come back as { error } so the test shows Chrome's message.
const HOST = 'org.swyr.test_echo'
const seen = { alarms: [], webNavigation: [], panelReady: [], panelOpened: [], panelClosed: [], debuggerEvents: 0, debuggerDetach: [], groupsCreated: 0, groupsRemoved: 0 }
const waiters = []
const note = () => waiters.splice(0).forEach((w) => w())
const until = async (pred, ms = 8000) => {
  const t0 = Date.now()
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => {
      waiters.push(r)
      setTimeout(r, 100)
    })
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  seen.alarms.push(a.name)
  note()
})
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.frameId === 0) seen.webNavigation.push(d.url)
  note()
})
chrome.sidePanel.onOpened.addListener((info) => {
  seen.panelOpened.push(info)
  note()
})
chrome.sidePanel.onClosed.addListener((info) => {
  seen.panelClosed.push(info)
  note()
})
chrome.debugger.onEvent.addListener(() => {
  seen.debuggerEvents++
  note()
})
chrome.debugger.onDetach.addListener((source, reason) => {
  seen.debuggerDetach.push({ tabId: source.tabId, reason })
  note()
})
chrome.tabGroups.onCreated.addListener(() => {
  seen.groupsCreated++
  note()
})
chrome.tabGroups.onRemoved.addListener(() => {
  seen.groupsRemoved++
  note()
})
chrome.commands.onCommand.addListener((name, tab) => {
  seen.commands = [...(seen.commands ?? []), { name, tabId: tab?.id ?? null, url: tab?.url ?? null }]
  note()
})
chrome.contextMenus.onClicked.addListener((info) => {
  seen.menuClicks = [...(seen.menuClicks ?? []), info.menuItemId]
  note()
})
// where a message or port came from, as the extension sees it: Chrome gives sender.tab only for tabs, never for the
// side panel or a frame inside it
const whoami = (sender) => ({ tabId: sender?.tab?.id ?? null, url: sender?.url ?? null })
chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (msg && msg.whoami) return reply(whoami(sender))
  reply({ external: true, got: msg, origin: sender.origin ?? new URL(sender.url).origin })
})
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'whoami') port.postMessage(whoami(port.sender))
})

const steps = {
  async basics() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    const win = await chrome.windows.get(tab.windowId)
    const all = await chrome.tabs.query({ url: 'http://127.0.0.1/*' })
    return {
      tab: { id: tab.id, url: tab.url, index: tab.index, groupId: tab.groupId, windowId: tab.windowId },
      windowType: win.type,
      byPattern: all.map((t) => t.id),
      namespaces: ['sidePanel', 'debugger', 'tabGroups', 'identity', 'offscreen', 'alarms', 'scripting'].filter((n) => typeof chrome[n] === 'object'),
      tabsExtras: ['group', 'ungroup', 'captureVisibleTab', 'discard'].filter((n) => typeof chrome.tabs[n] === 'function'),
      tabIdNone: chrome.tabs.TAB_ID_NONE,
      groupColor: chrome.tabGroups.Color.BLUE,
      redirect: chrome.identity.getRedirectURL('cb')
    }
  },
  async sidePanel({ tabId }) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })
    await chrome.sidePanel.setOptions({ tabId, path: `panel.html?tabId=${tabId}`, enabled: true })
    const options = await chrome.sidePanel.getOptions({ tabId })
    const before = seen.panelReady.length
    await chrome.sidePanel.open({ tabId })
    await until(() => seen.panelReady.length > before)
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })
    return { options, ready: seen.panelReady.at(-1), opened: seen.panelOpened.at(-1), contexts: contexts.map((c) => ({ type: c.contextType, url: c.documentUrl, windowId: c.windowId })) }
  },
  // sidePanel.open with no user action behind it
  async sidePanelBare({ tabId }) {
    try {
      await chrome.sidePanel.open({ tabId })
      return { opened: true }
    } catch (err) {
      return { refused: String(err.message || err) }
    }
  },
  panelOptions: async ({ tabId }) => {
    await chrome.sidePanel.setOptions({ tabId, path: `panel.html?tabId=${tabId}`, enabled: true })
    return { set: true }
  },
  commands: async () => ({ seen: seen.commands ?? [], all: await chrome.commands.getAll() }),
  // the debugged tab goes to a URL that redirects; afterwards the session must be gone if the page is not debuggable
  async debugRedirect({ tabId, url }) {
    const before = seen.debuggerDetach.length
    // the session may end while the command is still out
    await chrome.debugger.sendCommand({ tabId }, 'Page.navigate', { url }).catch(() => undefined)
    await until(() => seen.debuggerDetach.length > before, 4000).catch(() => undefined)
    let reached
    try {
      const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: 'location.href', returnByValue: true })
      reached = r.result.value
    } catch (err) {
      reached = 'error: ' + String(err.message || err)
    }
    return { detach: seen.debuggerDetach.slice(before), reached }
  },
  async closePanel({ url }) {
    const before = seen.panelClosed.length
    await chrome.runtime.sendMessage({ type: 'close-panel', url }).catch(() => undefined)
    await until(() => seen.panelClosed.length > before)
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })
    return { closed: seen.panelClosed.at(-1), contexts: contexts.length }
  },
  async closePanelApi({ tabId }) {
    const before = seen.panelClosed.length
    await chrome.sidePanel.close({ tabId })
    await until(() => seen.panelClosed.length > before)
    return { closed: seen.panelClosed.at(-1) }
  },
  async attach({ tabId }) {
    await chrome.debugger.attach({ tabId }, '1.3')
    const targets = await chrome.debugger.getTargets()
    return { attached: targets.some((t) => t.tabId === tabId && t.attached) }
  },
  async cdp({ tabId }) {
    const t = { tabId }
    const events0 = seen.debuggerEvents
    await chrome.debugger.sendCommand(t, 'Page.enable')
    await chrome.debugger.sendCommand(t, 'Runtime.enable')
    const sum = await chrome.debugger.sendCommand(t, 'Runtime.evaluate', { expression: '6 * 7', returnByValue: true })
    const rect = await chrome.debugger.sendCommand(t, 'Runtime.evaluate', {
      expression: 'JSON.stringify((() => { const r = document.getElementById("btn").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })())',
      returnByValue: true
    })
    const { x, y } = JSON.parse(rect.result.value)
    for (const type of ['mousePressed', 'mouseReleased']) await chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    await chrome.debugger.sendCommand(t, 'Runtime.evaluate', { expression: 'document.getElementById("field").focus()' })
    await chrome.debugger.sendCommand(t, 'Input.insertText', { text: 'typed by cdp' })
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a', windowsVirtualKeyCode: 65 })
    await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', windowsVirtualKeyCode: 65 })
    const state = await chrome.debugger.sendCommand(t, 'Runtime.evaluate', {
      expression: 'JSON.stringify({ clicked: document.body.dataset.clicked, value: document.getElementById("field").value })',
      returnByValue: true
    })
    const shot = await chrome.debugger.sendCommand(t, 'Page.captureScreenshot', { format: 'png' })
    const tree = await chrome.debugger.sendCommand(t, 'Page.getFrameTree')
    // commands that reach past the tab are refused, each with its own error
    const refused = {}
    const tries = [
      ['Browser.close', {}],
      ['Network.getAllCookies', {}],
      ['Network.getCookies', {}],
      ['Network.setCookie', { name: 'a', value: 'b', url: 'http://127.0.0.1/' }],
      ['Storage.getCookies', {}],
      ['Target.getTargets', {}],
      ['Target.createTarget', { url: 'about:blank' }],
      ['IO.read', { handle: '1' }],
      ['Input.dispatchDragEvent', { type: 'drop', x: 5, y: 5, data: { items: [], files: ['/etc/hosts'], dragOperationsMask: 1 } }]
    ]
    for (const [m, p] of tries) {
      try {
        await chrome.debugger.sendCommand(t, m, p)
        refused[m] = 'sent'
      } catch (err) {
        refused[m] = String(err.message || err)
      }
    }
    // the tab's own frames and workers: auto-attach is allowed
    await chrome.debugger.sendCommand(t, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
    return {
      sum: sum.result.value,
      page: JSON.parse(state.result.value),
      screenshotBytes: shot.data ? Math.floor((shot.data.length * 3) / 4) : 0,
      screenshotPng: typeof shot.data === 'string' && shot.data.startsWith('iVBORw0KGgo'),
      frameUrl: tree.frameTree.frame.url,
      events: seen.debuggerEvents - events0,
      refused
    }
  },
  async detach({ tabId }) {
    await chrome.debugger.detach({ tabId })
    let again = null
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1' })
    } catch (err) {
      again = String(err.message || err)
    }
    return { again }
  },
  async attachTo({ tabId }) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
      return { attached: true }
    } catch (err) {
      return { error: String(err.message || err) }
    }
  },
  detachEvents: async () => ({ detach: seen.debuggerDetach }),
  targets: async () => ({ count: (await chrome.debugger.getTargets()).length }),
  menuClicks: async () => ({ clicks: seen.menuClicks ?? [] }),
  async groups({ tabId }) {
    const groupId = await chrome.tabs.group({ tabIds: [tabId] })
    const updated = await chrome.tabGroups.update(groupId, { title: 'Research', color: chrome.tabGroups.Color.BLUE })
    const tab = await chrome.tabs.get(tabId)
    const query = await chrome.tabGroups.query({ title: 'Research' })
    await chrome.tabs.ungroup([tabId])
    const after = await chrome.tabGroups.query({})
    const tabAfter = await chrome.tabs.get(tabId)
    let missing = null
    try {
      await chrome.tabGroups.get(groupId)
    } catch (err) {
      missing = String(err.message || err)
    }
    return { groupId, updated, tabGroupId: tab.groupId, query: query.length, after: after.length, tabAfter: tabAfter.groupId, missing, created: seen.groupsCreated, removed: seen.groupsRemoved }
  },
  groupKeep: async ({ tabId }) => {
    const groupId = await chrome.tabs.group({ tabIds: [tabId] })
    await chrome.tabGroups.update(groupId, { title: 'Kept', color: 'green' })
    return { groupId }
  },
  ungroup: async ({ tabId }) => {
    await chrome.tabs.ungroup(tabId)
    return { groupId: (await chrome.tabs.get(tabId)).groupId }
  },
  async scripting({ tabId }) {
    const [main] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => typeof window.pageSecret + ':' + window.pageSecret })
    const [iso] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: (a) => [typeof window.pageSecret, document.documentElement.dataset.swyrContentScript, a].join(':'), args: ['arg'] })
    await chrome.scripting.executeScript({ target: { tabId }, files: ['inject.js'] })
    const [file] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.documentElement.dataset.swyrInjected })
    await chrome.scripting.insertCSS({ target: { tabId }, css: '#btn { outline: 3px solid rgb(1, 2, 3); }' })
    const [css] = await chrome.scripting.executeScript({ target: { tabId }, func: () => getComputedStyle(document.getElementById('btn')).outlineColor })
    const content = await chrome.tabs.sendMessage(tabId, { type: 'content-ping' })
    return { main: main.result, isolated: iso.result, file: file.result, css: css.result, content }
  },
  async native() {
    const once = await chrome.runtime.sendNativeMessage(HOST, { once: 1 })
    const port = chrome.runtime.connectNative(HOST)
    const replies = []
    port.onMessage.addListener((m) => {
      replies.push(m)
      note()
    })
    port.postMessage({ n: 1 })
    port.postMessage({ n: 2 })
    await until(() => replies.length >= 2)
    port.disconnect()
    let missing = null
    try {
      await chrome.runtime.sendNativeMessage('org.swyr.no_such_host', {})
    } catch (err) {
      missing = String(err.message || err)
    }
    return { once, replies, missing }
  },
  async alarms() {
    await chrome.alarms.clearAll()
    await chrome.alarms.create('soon', { when: Date.now() + 200 })
    await chrome.alarms.create('later', { delayInMinutes: 5 })
    const all = (await chrome.alarms.getAll()).map((a) => a.name).sort()
    await until(() => seen.alarms.includes('soon'))
    const cleared = await chrome.alarms.clear('later')
    return { all, fired: seen.alarms, cleared, left: (await chrome.alarms.getAll()).length }
  },
  async storage() {
    await chrome.storage.local.set({ a: 1 })
    await chrome.storage.sync.set({ b: 2 })
    await chrome.storage.session.set({ c: 3 })
    const managed = await chrome.storage.managed.get(null)
    let managedSet = null
    try {
      await chrome.storage.managed.set({ x: 1 })
    } catch (err) {
      managedSet = String(err.message || err)
    }
    return { local: await chrome.storage.local.get('a'), sync: await chrome.storage.sync.get('b'), session: await chrome.storage.session.get('c'), managed, managedSet }
  },
  async offscreen() {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'test' })
    const reply = await chrome.runtime.sendMessage({ type: 'offscreen-ping' })
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
    await chrome.offscreen.closeDocument()
    return { reply, contexts: contexts.length }
  },
  async identity({ url }) {
    const redirected = await chrome.identity.launchWebAuthFlow({ url, interactive: false })
    let refused = null
    try {
      await chrome.identity.launchWebAuthFlow({ url: url.replace('/auth', '/page'), interactive: false })
    } catch (err) {
      refused = String(err.message || err)
    }
    return { redirected, refused }
  },
  async misc({ tabId }) {
    const id = await chrome.notifications.create('note1', { type: 'basic', iconUrl: 'panel.html', title: 'Hello', message: 'From the test' })
    const all = await chrome.notifications.getAll()
    const cleared = await chrome.notifications.clear('note1')
    chrome.contextMenus.removeAll()
    chrome.contextMenus.create({ id: 'm1', title: 'First', contexts: ['page'] })
    await chrome.contextMenus.update('m1', { title: 'Renamed' })
    const shot = await chrome.tabs.captureVisibleTab({ format: 'png' })
    const idle = await chrome.idle.queryState(60)
    const self = await chrome.management.getSelf()
    await chrome.action.setBadgeText({ text: '1' })
    await chrome.action.setBadgeBackgroundColor({ color: '#1a73e8' })
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1], addRules: [{ id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||blocked.invalid', resourceTypes: ['main_frame'] } }] })
    const rules = await chrome.declarativeNetRequest.getSessionRules()
    const perms = await chrome.permissions.contains({ permissions: ['tabs'] })
    const tab = await chrome.tabs.get(tabId)
    return { id, all: Object.keys(all), cleared, shotPng: shot.startsWith('data:image/png;base64,'), idle, self: self.id === chrome.runtime.id, rules: rules.length, perms, navigations: seen.webNavigation.length, tabStatus: tab.status }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg && msg.type === 'whoami') return reply(whoami(sender))
  if (msg && msg.type === 'panel-ready') {
    seen.panelReady.push({ url: msg.url, hasTabs: msg.hasTabs })
    note()
    return
  }
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(
      (r) => reply(r),
      (err) => reply({ error: String((err && err.message) || err) })
    )
  return true
})
