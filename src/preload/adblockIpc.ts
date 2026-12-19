// What the ad blocker's page script (src/preload/adblock.ts) sees as 'electron': the real ipcRenderer on web pages,
// and on any other page an answer that asks main for nothing (no hiding rules, no mutation observer).
import { ipcRenderer as real } from 'electron'

const WEB_PAGE = /^(https?|file):/i
const isWebPage = (): boolean => {
  try {
    return WEB_PAGE.test((globalThis as unknown as { location?: { href: string } }).location?.href ?? '')
  } catch {
    return false
  }
}

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (isWebPage()) return real.invoke(channel, ...args)
    return Promise.resolve(channel.endsWith('/is-mutation-observer-enabled') ? false : undefined)
  }
}
