/* global chrome, navigator */
// the offscreen document: asks for media devices when the worker says so (a recorder's first step)
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type !== 'offscreen-media') return
  const out = {}
  navigator.mediaDevices
    .enumerateDevices()
    .then((list) => (out.devices = list.length), (err) => (out.devices = 'error: ' + err.name))
    .then(() => navigator.mediaDevices.getUserMedia({ audio: true }))
    .then((stream) => {
      out.stream = 'granted'
      for (const track of stream.getTracks()) track.stop()
    }, (err) => (out.stream = 'error: ' + err.name))
    .then(() => reply(out))
  return true
})
