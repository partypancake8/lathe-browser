// The ad blocker's scriptlets for a tab's top document, run before any of the page's own scripts (imported first by
// adblock.ts). Main answers synchronously with the scriptlets for this frame's address (Adblock.earlyScriptlets) and
// they run in the page's main world at once, as content blockers in Chrome run them at document_start. Once it reports
// that all of them ran, the cosmetic call that follows brings only the hiding styles; otherwise it brings them again.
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
    let ran = 0
    for (const code of scripts) {
      if (typeof code !== 'string') continue
      try {
        void webFrame.executeJavaScript(code).catch(() => undefined)
        ran++
      } catch {
        /* not run here: the report below falls short, so the later cosmetic answer brings it */
      }
    }
    // sent before the blocker's own page script asks for its styles, so main knows to leave these out of that answer
    try {
      ipcRenderer.send('swyr:adblock-early-done', ran)
    } catch {
      /* no report: the later answer brings every scriptlet */
    }
  }
}
