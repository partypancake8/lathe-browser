// The ad blocker's page script (cosmetic filters), registered on every profile session as a frame preload. It is
// bundled here with its one import of 'electron' pointed at ./adblockIpc, so that on built-in pages (swyr://,
// about:, data: and the like) it never asks main for hiding rules: main refuses those pages, and each refusal was an
// uncaught rejection in the page's console.
import '@ghostery/adblocker-electron-preload'
