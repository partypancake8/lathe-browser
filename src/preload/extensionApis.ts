// Preload for extension contexts (service workers and chrome-extension:// pages), registered twice on every profile
// session: once before the electron-chrome-extensions preload, while the chrome object can still take the namespaces
// the library lacks (side panel, debugger, tab groups, identity), and once after it, to replace library functions
// that are missing or wrong. The library freezes the chrome object at its end, so a frozen chrome means the second
// run. One file for both runs: sandboxed preloads cannot load shared chunks.
import { contextBridge } from 'electron'
import { installExtensionApis, keepNativeHeadersReceived, keepNativeLastError, makeBridge } from './extensionApiWorld'

const isWorker = process.type === 'service-worker'
const href = String((globalThis as unknown as { location?: { href?: string } }).location?.href ?? '')
if (isWorker || href.startsWith('chrome-extension://')) {
  try {
    contextBridge.executeInMainWorld({ func: keepNativeHeadersReceived })
    contextBridge.executeInMainWorld({ func: keepNativeLastError })
    contextBridge.executeInMainWorld({ func: installExtensionApis, args: [makeBridge()] })
  } catch {
    // pages without context isolation (Manifest V2 background pages) share this preload's world
    if (!process.contextIsolated) {
      keepNativeHeadersReceived()
      keepNativeLastError()
    }
  }
}
