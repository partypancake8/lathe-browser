/* global chrome */
// tests/safe23-e2e.mjs drives this worker from driver.html: `call` makes one chrome.* call and reports what came
// back ({ ok } or { err }).
const res = async (fn) => {
  try {
    const r = await fn()
    return { ok: r === undefined ? null : r }
  } catch (e) {
    return { err: String((e && e.message) || e) }
  }
}
const steps = {
  hello: () => true,
  id: () => chrome.runtime.id,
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
