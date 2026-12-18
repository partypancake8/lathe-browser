/* global chrome, setTimeout */
// The gap test's service worker: tests/ext-gaps-e2e.mjs runs each step here through driver.html and gets back what
// the API answered ({ value } or { error } per call), so a missing function shows as an error, not a crash.
const seen = { zoom: [], auth: [], privacy: [] }
// a call that never answers counts as an error after 4 s
const answer = (p) => Promise.race([p, new Promise((_r, reject) => setTimeout(() => reject(new Error('no answer')), 4000))])
const attempt = async (fn) => {
  try {
    const value = await answer(Promise.resolve().then(fn))
    return { value: value === undefined ? 'undefined' : value }
  } catch (err) {
    return { error: String((err && err.message) || err) }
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
  zoom: listen(() =>
    chrome.tabs.onZoomChange.addListener((info) => seen.zoom.push({ tabId: info.tabId, oldZoomFactor: info.oldZoomFactor, newZoomFactor: info.newZoomFactor, mode: info.zoomSettings && info.zoomSettings.mode }))
  ),
  // answers HTTP auth for the test server's /basic page (the webRequestAuthProvider permission)
  auth: listen(() =>
    chrome.webRequest.onAuthRequired.addListener(
      (details, callback) => {
        seen.auth.push({ url: details.url, realm: details.realm, isProxy: details.isProxy, tabId: details.tabId })
        if (details.realm === 'ext-realm') callback({ authCredentials: { username: 'ext-user', password: 'ext-pass' } })
        else callback({})
      },
      { urls: ['<all_urls>'] },
      ['asyncBlocking']
    )
  ),
  privacy: listen(() => chrome.privacy.services.passwordSavingEnabled.onChange.addListener((d) => seen.privacy.push(d))),
  idle: listen(() => chrome.idle.onStateChanged.addListener(() => undefined))
}

const steps = {
  async tab() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    return { id: tab.id, url: tab.url }
  },
  listening: async () => listening,
  async zoom({ tabId }) {
    const before = await attempt(() => chrome.tabs.getZoom(tabId))
    const set = await attempt(() => chrome.tabs.setZoom(tabId, 1.44))
    const after = await attempt(() => chrome.tabs.getZoom(tabId))
    const settings = await attempt(() => chrome.tabs.getZoomSettings(tabId))
    const setSettings = await attempt(() => chrome.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-origin' }))
    const badSettings = await attempt(() => chrome.tabs.setZoomSettings(tabId, { mode: 'manual' }))
    const tooBig = await attempt(() => chrome.tabs.setZoom(tabId, 9))
    const noTab = await attempt(() => chrome.tabs.getZoom(987654))
    return { before, set, after, settings, setSettings, badSettings, tooBig, noTab }
  },
  async zoomReset({ tabId }) {
    const set = await attempt(() => chrome.tabs.setZoom(tabId, 0))
    const after = await attempt(() => chrome.tabs.getZoom(tabId))
    return { set, after }
  },
  zoomOn: async ({ tabId }) => ({
    set: await attempt(() => chrome.tabs.setZoom(tabId, 1.2)),
    get: await attempt(() => chrome.tabs.getZoom(tabId)),
    settings: await attempt(() => chrome.tabs.getZoomSettings(tabId))
  }),
  zoomEvents: async () => ({ zoom: seen.zoom }),
  async storageLevels() {
    const local = await attempt(() => chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }))
    const bad = await attempt(() => chrome.storage.session.setAccessLevel({ accessLevel: 'EVERYONE' }))
    await chrome.storage.session.set({ k: 'session-value' })
    await chrome.storage.local.set({ l: 'local-value' })
    return { local, bad, levels: typeof chrome.storage.AccessLevel === 'object' ? chrome.storage.AccessLevel : null }
  },
  sessionOpen: async () => attempt(() => chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' })),
  sessionClose: async () => attempt(() => chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })),
  async privacy() {
    const s = chrome.privacy.services
    const out = {}
    for (const k of ['passwordSavingEnabled', 'autofillEnabled', 'autofillAddressEnabled', 'autofillCreditCardEnabled']) out[k] = await attempt(() => s[k].get({}))
    out.set = await attempt(() => s.passwordSavingEnabled.set({ value: false }))
    out.afterSet = await attempt(() => s.passwordSavingEnabled.get({}))
    out.setTrue = await attempt(() => s.autofillEnabled.set({ value: true }))
    out.clear = await attempt(() => s.passwordSavingEnabled.clear({}))
    out.callback = await answer(new Promise((r) => s.autofillAddressEnabled.get({}, (d) => r(d ?? { lastError: chrome.runtime.lastError && chrome.runtime.lastError.message })))).catch((e) => ({ error: e.message }))
    out.events = seen.privacy
    return out
  },
  async hostAccess({ tabId }) {
    return {
      add: await attempt(() => chrome.permissions.addHostAccessRequest({ tabId })),
      remove: await attempt(() => chrome.permissions.removeHostAccessRequest({ tabId })),
      noTab: await attempt(() => chrome.permissions.addHostAccessRequest({ tabId: 987654 }))
    }
  },
  async rulesets() {
    const enabled = await attempt(() => chrome.declarativeNetRequest.getEnabledRulesets())
    const count = await attempt(() => chrome.declarativeNetRequest.getAvailableStaticRuleCount())
    return { enabled, count }
  },
  async sessionRule() {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [7], addRules: [{ id: 7, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/session-blocked', resourceTypes: ['xmlhttprequest'] } }] })
    return { rules: (await chrome.declarativeNetRequest.getSessionRules()).length }
  },
  async swapRulesets() {
    const update = await attempt(() => chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ['static_off'], disableRulesetIds: ['static_on'] }))
    const enabled = await attempt(() => chrome.declarativeNetRequest.getEnabledRulesets())
    const unknown = await attempt(() => chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ['nope'] }))
    return { update, enabled, unknown }
  },
  async misc() {
    return {
      requestUpdateCheck: await attempt(() => chrome.runtime.requestUpdateCheck()),
      setUninstallURL: await attempt(() => chrome.runtime.setUninstallURL('https://example.invalid/bye')),
      badUninstallURL: await attempt(() => chrome.runtime.setUninstallURL('javascript:alert(1)')),
      incognito: await attempt(() => chrome.extension.isAllowedIncognitoAccess()),
      fileScheme: await attempt(() => chrome.extension.isAllowedFileSchemeAccess()),
      inIncognito: chrome.extension.inIncognitoContext,
      idle: await attempt(() => chrome.idle.queryState(60)),
      idleInterval: await attempt(() => chrome.idle.setDetectionInterval(30)),
      badgeTextColor: await attempt(() => chrome.action.setBadgeTextColor({ color: '#123456' })),
      badBadgeTextColor: await attempt(() => chrome.action.setBadgeTextColor({ color: 'not a colour' })),
      getBadgeTextColor: await attempt(() => chrome.action.getBadgeTextColor({})),
      updateAvailable: typeof (chrome.runtime.onUpdateAvailable && chrome.runtime.onUpdateAvailable.addListener)
    }
  },
  async identity() {
    return {
      redirect: chrome.identity.getRedirectURL(),
      redirectPath: chrome.identity.getRedirectURL('/cb'),
      token: await attempt(() => chrome.identity.getAuthToken({ interactive: false })),
      tokenInteractive: await attempt(() => chrome.identity.getAuthToken({ interactive: true })),
      tokenCallback: await answer(new Promise((r) => chrome.identity.getAuthToken({ interactive: false }, (t) => r({ token: t ?? null, lastError: chrome.runtime.lastError && chrome.runtime.lastError.message })))).catch((e) => ({ error: e.message })),
      user: await attempt(() => chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }))
    }
  },
  webAuth: async ({ url }) => attempt(() => chrome.identity.launchWebAuthFlow({ url, interactive: true })),
  authSeen: async () => ({ auth: seen.auth })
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
