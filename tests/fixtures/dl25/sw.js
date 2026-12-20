/* global chrome */
// tests/dl25-e2e.mjs drives this worker from driver.html: `call` makes one chrome.* call and reports what came
// back ({ ok } or { err }); `events` returns the downloads events seen so far (onCreated, onChanged).
const res = async (fn) => {
  try {
    const r = await fn()
    return { ok: r === undefined ? null : r }
  } catch (e) {
    return { err: String((e && e.message) || e) }
  }
}
const seen = []
chrome.downloads.onCreated.addListener((d) => seen.push({ type: 'created', id: d.id, state: d.state, error: d.error ?? null, url: d.url }))
chrome.downloads.onChanged.addListener((d) => seen.push({ type: 'changed', ...d }))
const steps = {
  hello: () => true,
  id: () => chrome.runtime.id,
  events: () => seen.slice(),
  call: ({ ns, fn, args }) => res(() => chrome[ns][fn](...(args || [])))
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
