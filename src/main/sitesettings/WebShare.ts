// navigator.share for web pages (the page half is in src/preload/page.ts): the macOS share menu, as in Chrome on the
// Mac. Only a tab's main frame showing a web page may ask, only right after a click or key press in that page (one
// action opens one menu), only one menu at a time per tab, and only text and an http(s) link are handed over: no
// files. The menu only offers the services; nothing is sent until the person picks one and finishes in its own sheet.
// The menu does not report whether anything was shared, so the page's promise resolves once it closes.
import { ShareMenu } from 'electron'
import { handle, isRecord } from '../security/IpcGuard'
import { takeGesture } from '../security/UserGesture'

const MAX_TEXT = 64 * 1024
const MAX_URL = 8 * 1024

export interface ShareItem {
  texts: string[]
  urls: string[]
}

/** what a page asked to share, checked: text and title as plain strings, the link an absolute http(s) URL */
export function shareItem(payload: unknown): ShareItem | null {
  if (!isRecord(payload)) return null
  const str = (v: unknown, max: number): string => (typeof v === 'string' && v.length <= max ? v : '')
  const text = str(payload.text, MAX_TEXT)
  const title = str(payload.title, MAX_TEXT)
  const rawUrl = str(payload.url, MAX_URL)
  let url = ''
  if (rawUrl) {
    try {
      const u = new URL(rawUrl)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
      url = u.href
    } catch {
      return null
    }
  }
  const texts = text ? [text] : title && !url ? [title] : []
  const urls = url ? [url] : []
  return texts.length || urls.length ? { texts, urls } : null
}

const open = new WeakSet<object>()
let wired = false

export function attachWebShare(): void {
  if (wired) return
  wired = true
  handle('swyr:share', ['webPage'], (sender, payload) => {
    const item = shareItem(payload)
    if (!item) return 'TypeError'
    if (open.has(sender.wc)) return 'InvalidStateError'
    if (!sender.w || !takeGesture(sender.wc, sender.url)) return 'NotAllowedError'
    // test runs never put a menu on screen: they read what would have been offered
    if (process.env.SWYR_TEST === '1') {
      const g = globalThis as unknown as { __swyrShareLog?: ShareItem[] }
      ;(g.__swyrShareLog ??= []).push(item)
      return 'ok'
    }
    const wc = sender.wc
    const win = sender.w.win
    open.add(wc)
    return new Promise<string>((resolve) => {
      try {
        new ShareMenu(item).popup({
          window: win,
          callback: () => {
            open.delete(wc)
            resolve('ok')
          }
        })
      } catch {
        open.delete(wc)
        resolve('AbortError')
      }
    })
  })
}
