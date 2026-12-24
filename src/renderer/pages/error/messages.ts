// Plain-language explanations for Chromium net error codes, shown by swyr://error.

export interface ErrorCopy {
  title: string
  detail: (host: string) => string
}

const offline: ErrorCopy = {
  title: "You're offline",
  detail: () => "lathe can't reach the internet right now. Check your Wi-Fi or network cable, then try again."
}
const unreachable: ErrorCopy = {
  title: "lathe can't reach this site",
  detail: (h) => `${h} isn't answering. The site may be down, or your network may be blocking it.`
}

const BY_CODE: Record<number, ErrorCopy> = {
  // swyr's own: the person closed the page from the "not responding" sheet
  [1]: { title: 'This page stopped responding', detail: (h) => `${h || 'This page'} stopped responding, so lathe closed it. Reload to try again.` },
  // swyr's own: the page crashed again and again, so swyr stopped loading it by itself (views/TabViews.ts PAGE_CRASHED)
  [2]: { title: 'This page keeps crashing', detail: (h) => `${h || 'This page'} crashed several times in a row, so lathe stopped reloading it. Reload to try again.` },
  [-102]: { title: "lathe can't reach this site", detail: (h) => `${h} refused to connect. Nothing is listening at that address, or it is turning visitors away.` },
  [-105]: { title: "lathe can't find this site", detail: (h) => `The address ${h} could not be found. Check the spelling, or search for the site instead.` },
  [-137]: { title: "lathe can't find this site", detail: (h) => `The address ${h} could not be looked up. Your DNS server may be having trouble.` },
  [-106]: offline,
  [-21]: { title: 'Your network changed', detail: () => 'The connection dropped while the page was loading. Try again once you are back online.' },
  [-109]: unreachable,
  [-118]: { title: 'This site took too long to respond', detail: (h) => `${h} did not answer in time. It may be busy, or your connection may be slow.` },
  [-7]: { title: 'This site took too long to respond', detail: (h) => `${h} did not answer in time.` },
  [-101]: { title: 'The connection was reset', detail: (h) => `The connection to ${h} was cut off partway through.` },
  [-100]: { title: 'The connection was closed', detail: (h) => `${h} closed the connection unexpectedly.` },
  [-324]: { title: "This page didn't send anything", detail: (h) => `${h} closed the connection without sending any data.` },
  [-310]: { title: 'This page keeps redirecting', detail: (h) => `${h} redirected too many times. Clearing its cookies sometimes fixes this.` },
  [-300]: { title: 'That address is not valid', detail: () => 'lathe could not understand that web address.' },
  [-20]: { title: 'This page was blocked', detail: (h) => `lathe's ad blocker stopped ${h} from loading. Allow ads on this site to open it.` },
  [-27]: { title: 'This page was blocked', detail: (h) => `${h} refused to be shown here.` },
  [-312]: { title: "lathe can't open this port", detail: (h) => `${h} uses a port reserved for other kinds of traffic, so browsers refuse to load web pages from it.` },
  [-6]: { title: "lathe can't find this file", detail: () => 'The file may have been moved, renamed or deleted.' },
  [-10]: { title: "lathe can't open this page", detail: () => 'Access to this page was denied.' }
}

/** an extension's page that did not load: the engine's codes speak of sites, files and blocked requests */
const extensionPage: ErrorCopy = {
  title: "lathe can't open this extension page",
  detail: () => 'The extension may be turned off or removed, or it may have no such page.'
}

export function errorCopy(code: number, ofExtension = false): ErrorCopy {
  if (ofExtension && code <= 0) return extensionPage
  if (BY_CODE[code]) return BY_CODE[code]
  if (code <= -200 && code > -300) {
    return { title: "This connection isn't private", detail: (h) => `lathe could not verify ${h}'s security certificate, so the page was not loaded.` }
  }
  return { title: "lathe can't open this page", detail: (h) => `Loading ${h || 'this page'} failed.` }
}

/** why HTTPS-first's attempt failed, as the end of a sentence ("swyr tried the site over HTTPS first, and ...") */
export function httpsFirstReason(code: number, name: string): string {
  if (name === 'ERR_TIMED_OUT') return 'it did not answer in time'
  if (name === 'ERR_REDIRECTED_TO_HTTP') return 'the site sent lathe back to its insecure address'
  if (code <= -200 && code > -300) return 'its security certificate could not be verified'
  return 'the secure connection did not work'
}
