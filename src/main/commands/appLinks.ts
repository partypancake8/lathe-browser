// The hand-off of a link to another app (mail, meetings, a sign-in app...): macOS opens it, except in headless test
// runs, which record it instead of opening anything.
import { shell } from 'electron'
import type { Core } from '../windows/WindowManager'
import { cleanUrl } from '../security/urlPolicy'

/** app links handed to macOS in a headless test run (nothing is opened there) */
export const testAppLinks: string[] = []

export function handOffAppLink(core: Core, url: string): Promise<boolean> {
  if (core.test) {
    testAppLinks.push(cleanUrl(url))
    return Promise.resolve(true)
  }
  return shell.openExternal(cleanUrl(url), { activate: true }).then(
    () => true,
    () => false
  )
}
