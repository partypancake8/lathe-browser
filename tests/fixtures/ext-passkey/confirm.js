/* global chrome, location */
// The test provider's confirmation sheet: a real password manager waits for the user (and its vault unlock) here;
// the test version approves at once, which proves the frame loaded inside the site and reached the extension.
const reqId = location.hash.slice(1)
chrome.runtime.sendMessage({ type: 'approve', reqId })
