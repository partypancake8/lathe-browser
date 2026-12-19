// Loaded with -r (harness launch option require) by tests/ext-gates2-e2e.mjs (H7) into the second app it starts: the first registration of
// one extensions-library handler in each router is stored under another name, as if a library update had renamed it.
// SWYR_GATES2_RENAME is "<old name>=<new name>". Later registrations under the old name (swyr's own) are left alone.
/* global process, require */
const [from, to] = String(process.env.SWYR_GATES2_RENAME || '').split('=')
if (from && to) {
  const set = Map.prototype.set
  const renamed = new WeakSet()
  Map.prototype.set = function (key, value) {
    if (key === from && !renamed.has(this) && value && typeof value === 'object' && typeof value.callback === 'function' && 'extensionContext' in value) {
      renamed.add(this)
      return set.call(this, to, value)
    }
    return set.call(this, key, value)
  }
}

// V6: the extensions library module the app loads (the same file, so the same instance), for a late registration
// eslint-disable-next-line @typescript-eslint/no-require-imports
globalThis.__gates2Library = () => require('electron-chrome-extensions')
