// chrome.extension.isAllowedFileSchemeAccess and isAllowedIncognitoAccess, which the extensions library answered with a
// "not implemented" stub (always false):
//  - file access is what the engine was told when it loaded the extension (loadExtension's allowFileAccess: swyr gives
//    it to unpacked developer extensions, never to store installs), recorded here as each load finishes;
//  - incognito access is always false: swyr never runs extensions in private windows (their sessions load none).
// chrome.fontSettings.getFontList (with the "fontSettings" permission): the engine has no cheap way to list the
// system's fonts from the main process, so it gives the CSS generic families every page can use, which is true of
// every Mac.
import type { Session } from 'electron'
import { apiHandler, type LibraryContext } from './common'

export const GENERIC_FONTS = [
  { fontId: 'serif', displayName: 'Serif' },
  { fontId: 'sans-serif', displayName: 'Sans-serif' },
  { fontId: 'monospace', displayName: 'Monospace' },
  { fontId: 'cursive', displayName: 'Cursive' },
  { fontId: 'fantasy', displayName: 'Fantasy' },
  { fontId: 'system-ui', displayName: 'System UI' }
]

export class ExtensionInfo {
  /** per profile session: extension id -> whether the engine loaded it with file access */
  private readonly fileAccess = new Map<Session, Map<string, boolean>>()

  /** whether the engine was told to give the extension file access when it loaded */
  hasFileAccess(ses: Session, extensionId: string): boolean {
    return this.fileAccess.get(ses)?.get(extensionId) === true
  }

  /** the engine was told to give the extension no file access (false for one whose load has not finished yet) */
  loadedWithoutFileAccess(ses: Session, extensionId: string): boolean {
    return this.fileAccess.get(ses)?.get(extensionId) === false
  }

  install(ctx: LibraryContext): void {
    const ses = ctx.session
    const known = new Map<string, boolean>()
    this.fileAccess.set(ses, known)
    // every load path (swyr's own, the store library's, updates) ends in this call; later wrappers call through it
    const exts = ses.extensions
    const load = exts.loadExtension.bind(exts)
    exts.loadExtension = async function (this: Electron.Extensions, dir: string, opts?: Electron.LoadExtensionOptions): Promise<Electron.Extension> {
      const ext = await load(dir, opts)
      if (ext?.id) known.set(ext.id, opts?.allowFileAccess === true)
      return ext
    } as typeof exts.loadExtension
    apiHandler(ctx.router, 'extension.swyrIsAllowedFileSchemeAccess', (e) => this.hasFileAccess(ses, e.extension.id))
    apiHandler(ctx.router, 'extension.swyrIsAllowedIncognitoAccess', () => false)
    apiHandler(ctx.router, 'fontSettings.getFontList', () => GENERIC_FONTS.map((f) => ({ ...f })), 'fontSettings')
  }
}
