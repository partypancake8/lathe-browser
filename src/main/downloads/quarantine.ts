// The macOS quarantine mark on downloaded files. The engine does not set it, and without it Gatekeeper never checks a
// downloaded app or installer when it is opened. It is set on each downloaded file only: the Info.plist switch
// (LSFileQuarantineEnabled) would mark every file swyr writes, its own updates among them.
import { execFileSync } from 'node:child_process'

/** "downloaded from the internet, not opened yet", as other browsers write it */
const FLAGS = '0081'

/**
 * mark a downloaded file; the address it came from is not recorded. Waits for the mark (a few ms), so that no file is
 * shown as finished without it. False when it could not be set (a disk that keeps no such marks).
 */
export function quarantineFile(file: string): boolean {
  if (process.platform !== 'darwin' || !file.startsWith('/')) return false
  const when = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')
  try {
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `${FLAGS};${when};swyr;`, file], { stdio: 'ignore', timeout: 3000 })
    return true
  } catch {
    return false
  }
}
