/* global chrome, window */
// not set up yet: the panel opens the welcome page in a tab and closes itself
chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') }, () => window.close())
