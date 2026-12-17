/* global chrome */
// tests/ext-apis-e2e.mjs drives this worker from driver.html. It has no "tabs" and no host permissions, so it may see
// tabs only without their url, title and favicon, and it never sees the tab groups of the main test extension.
const seen = { updated: [] }
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  seen.updated.push({ tabId, change: Object.keys(change), tab: ['url', 'title', 'favIconUrl', 'pendingUrl'].filter((k) => k in tab) })
})
const err = async (fn) => {
  try {
    await fn()
    return 'allowed'
  } catch (e) {
    return String(e.message || e)
  }
}
const steps = {
  async tabs({ tabId }) {
    const all = await chrome.tabs.query({})
    const byUrl = await chrome.tabs.query({ url: 'http://127.0.0.1/*' })
    const byTitle = await chrome.tabs.query({ title: '*' })
    const one = await chrome.tabs.get(tabId)
    const fields = (t) => ['url', 'title', 'favIconUrl', 'pendingUrl'].filter((k) => k in t)
    return { count: all.length, leaked: all.flatMap(fields), byUrl: byUrl.length, byTitle: byTitle.length, get: fields(one), getId: one.id }
  },
  updates: async () => ({ updated: seen.updated }),
  async groups({ tabId, groupId }) {
    return {
      query: (await chrome.tabGroups.query({})).length,
      tabGroupId: (await chrome.tabs.get(tabId)).groupId,
      get: await err(() => chrome.tabGroups.get(groupId)),
      update: await err(() => chrome.tabGroups.update(groupId, { title: 'taken over' })),
      join: await err(() => chrome.tabs.group({ groupId, tabIds: [tabId] })),
      ownGroup: await chrome.tabs.group({ tabIds: [tabId] }).then((id) => chrome.tabs.ungroup([tabId]).then(() => id))
    }
  }
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== 'run' || !steps[msg.step]) return
  Promise.resolve()
    .then(() => steps[msg.step](msg.args ?? {}))
    .then(
      (r) => reply(r),
      (e) => reply({ error: String((e && e.message) || e) })
    )
  return true
})
