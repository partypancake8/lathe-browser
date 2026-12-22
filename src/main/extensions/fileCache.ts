// Values worked out from files on disk (an extension's names in its language files, its decoded toolbar icon), kept so
// that a list built many times a second reads none of them again. A value is worked out anew when one of the files it
// used changed, appeared or went (looked at every recheckMs at most), or after clear(). No Electron imports.
import fs from 'node:fs'

interface Entry<T> {
  value: T
  /** each file the value came from (also ones that were not there), with its state then */
  files: Map<string, string>
  checked: number
}

function stateOf(file: string): string {
  try {
    const s = fs.statSync(file)
    return `${s.mtimeMs}:${s.size}:${s.ino}`
  } catch {
    return ''
  }
}

export class FileCache<T> {
  private readonly entries = new Map<string, Entry<T>>()

  constructor(private readonly recheckMs = 2000) {}

  /** the value for key; make works it out and calls uses(file) before it reads each file */
  get(key: string, make: (uses: (file: string) => void) => T): T {
    const now = performance.now()
    const have = this.entries.get(key)
    if (have) {
      if (now - have.checked < this.recheckMs) return have.value
      if ([...have.files].every(([file, state]) => stateOf(file) === state)) {
        have.checked = now
        return have.value
      }
    }
    const files = new Map<string, string>()
    const value = make((file) => {
      if (!files.has(file)) files.set(file, stateOf(file))
    })
    this.entries.set(key, { value, files, checked: now })
    return value
  }

  clear(): void {
    this.entries.clear()
  }
}
