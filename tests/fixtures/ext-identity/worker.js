/* global self */
// a dedicated worker of the extension page: reports the brands it sees
self.onmessage = () => self.postMessage((self.navigator.userAgentData?.brands ?? []).map((b) => b.brand))
