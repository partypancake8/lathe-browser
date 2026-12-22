// The ad blocker's page script, registered on every profile session as a frame preload. It talks to main through
// ./adblockIpc, so that on built-in pages (swyr://, about:, data: and the like) it never asks for hiding rules: main
// refuses those pages, and each refusal was an uncaught rejection in the page's console.
// The scriptlets come first, before any page script (adblockEarly.ts); then the hiding rules (adblockWatch.ts).
import './adblockEarly'
import './adblockWatch'
