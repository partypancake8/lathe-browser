// The ad blocker's page script (cosmetic filters), registered on every profile session as a frame preload. It is
// bundled here with its one import of 'electron' pointed at ./adblockIpc, so that on built-in pages (swyr://,
// about:, data: and the like) it never asks main for hiding rules: main refuses those pages, and each refusal was an
// uncaught rejection in the page's console.
// The scriptlets come first, before any page script (adblockEarly.ts); then the blocker's own page script.
import './adblockEarly'
import '@ghostery/adblocker-electron-preload'
