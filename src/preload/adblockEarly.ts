// The ad blocker's scriptlets for a tab's top document, run before any of the page's own scripts (imported first by
// adblock.ts). Main answers synchronously with the scriptlets for this frame's address (Adblock.earlyScriptlets) and
// they run in the page's main world at once, as content blockers in Chrome run them at document_start. It then reports
// which of them failed; the cosmetic call that follows brings those again with the hiding styles, and not the others.
// Without a report it brings them all.
import { ipcRenderer, webFrame } from 'electron'

const g = globalThis as unknown as { location?: { href: string }; top?: unknown; window?: unknown }
const href = g.location?.href ?? ''
if (g.window === g.top && /^https?:/i.test(href)) {
  let scripts: unknown
  try {
    scripts = ipcRenderer.sendSync('swyr:adblock-early-scriptlets')
  } catch {
    scripts = null
  }
  if (Array.isArray(scripts)) {
    const failed: number[] = []
    scripts.forEach((code: unknown, i) => {
      if (typeof code !== 'string') return
      try {
        // the engine runs it and calls back before this returns, unless the frame is suspended: then it runs later, once
        void webFrame
          .executeJavaScript(code, false, (_result, error) => {
            if (error) failed.push(i)
          })
          .catch(() => undefined)
      } catch {
        failed.push(i)
      }
    })
    // sent before the blocker's own page script asks for its styles, so main knows to leave these out of that answer
    try {
      ipcRenderer.send('swyr:adblock-early-done', failed)
    } catch {
      /* no report: the later answer brings every scriptlet */
    }
  }
}
