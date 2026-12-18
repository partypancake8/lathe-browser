// Extension pages present the same browser as web pages: the client hint brand list (Sec-CH-UA and, when a site asks,
// Sec-CH-UA-Full-Version-List) on the requests an installed extension's pages make, and navigator.userAgentData in
// those pages and their workers, name "Google Chrome" next to "Chromium", as they do in Chrome.
//
// Why here: a profile session carries no session.webRequest listener (that would turn every extension's request path
// off, see adblock/requestExtension.ts), and swyr's built-in request extension may not touch another extension's
// requests (Chrome hides them from it). An extension page (side panel, popup, options page, offscreen document,
// Manifest V2 background page) outside a tab therefore gets Chrome's brand list as a user agent override of its own
// page, through its webContents' DevTools protocol, before its first request. Tabs are never touched (chrome.debugger
// belongs to extensions there), nor swyr's built-in request extension. Not reached: a Manifest V3 service worker,
// which has no webContents; its requests keep the engine's brand list.
import { app, type WebContents } from 'electron'
import { CHROME_MAJOR, chromeBrandList, chromeLikeUserAgent, greaseFor } from '../profiles/ChromeIdentity'

/** Chrome's user agent metadata for this build (Emulation.UserAgentMetadata) */
export function chromeUserAgentMetadata(): Record<string, unknown> {
  const full = process.versions.chrome || `${CHROME_MAJOR}.0.0.0`
  const grease = greaseFor(CHROME_MAJOR)[0]
  const low = chromeBrandList([grease, { brand: 'Chromium', version: String(CHROME_MAJOR) }])
  const fullList = chromeBrandList([{ brand: grease.brand, version: `${grease.version}.0.0.0` }, { brand: 'Chromium', version: full }])
  const platform = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux'
  return {
    brands: low,
    fullVersionList: fullList,
    fullVersion: full,
    platform,
    platformVersion: process.getSystemVersion?.() ?? '',
    architecture: process.arch === 'arm64' || process.arch === 'arm' ? 'arm' : 'x86',
    model: '',
    mobile: false,
    bitness: process.arch === 'ia32' || process.arch === 'arm' ? '32' : '64',
    wow64: false
  }
}

const REQUESTS_PAGE = /^chrome-extension:\/\/[a-p]{32}\/swyr-requests\.html$/

/**
 * install: every extension page outside a tab gets Chrome's identity. isTab: whether a webContents is one of swyr's
 * tabs (left alone).
 */
export function installExtensionPageIdentity(isTab: (wc: WebContents) => boolean): void {
  const done = new WeakSet<WebContents>()
  const apply = (wc: WebContents): void => {
    if (done.has(wc) || wc.isDestroyed() || isTab(wc) || wc.debugger.isAttached()) return
    done.add(wc)
    try {
      wc.debugger.attach('1.3')
    } catch {
      return
    }
    void wc.debugger
      .sendCommand('Emulation.setUserAgentOverride', { userAgent: chromeLikeUserAgent(wc.getUserAgent()), userAgentMetadata: chromeUserAgentMetadata() })
      .catch(() => undefined)
  }
  app.on('web-contents-created', (_e, wc) => {
    wc.on('did-start-navigation', (d) => {
      if (d.isMainFrame && !d.isSameDocument && /^chrome-extension:\/\//i.test(d.url) && !REQUESTS_PAGE.test(d.url)) apply(wc)
    })
  })
}
