// Labels for the sidebar importer. Together with src/main/import/ArcImport.ts, the only place that names the source browser.
export const IMPORT_FROM_LABEL = 'Import from Arc'
export const IMPORT_DEFAULT_PATH_HINT = '~/Library/Application Support/Arc/StorableSidebar.json'
/** the imports that answer { error } when they fail; the menu and the command bar, which show no answer, ask for a notice (tell) */
export const IMPORTS: readonly string[] = ['import.arc', 'import.chrome', 'import.safari', 'import.firefox', 'import.history', 'data.import']
const BLOCKED = 'macOS blocked reading that file. Give lathe Full Disk Access in System Settings, or choose a copy of the file.'
/**
 * what to say when the file of an import could not be read (missing, blocked, another system error) or was read and is not
 * the right kind (wrong). An error's own text can hold the path of the file and is never shown
 */
export function importFailure(err: unknown, says: { missing: string; wrong: string; blocked?: string }): string {
  const code = String((err as { code?: unknown } | null)?.code ?? '')
  if (code === 'ENOENT') return says.missing
  if (code === 'EPERM' || code === 'EACCES') return says.blocked ?? BLOCKED
  // (a system error is a word like EISDIR, and a file can be too large to read; ERR_SQLITE_ERROR and the like are about
  // what is in the file)
  return /^(E[A-Z0-9]+|ERR_STRING_TOO_LONG|ERR_FS_FILE_TOO_LARGE)$/.test(code) ? 'That file could not be read.' : says.wrong
}
/** at most this many bookmarks come in, so a huge file cannot flood the sidebar */
export const BOOKMARK_LIMIT = 2000
/** what an import of bookmarks did; leftOut: how many more the file has, tooDeep: how many of those are in folders nested too deep */
export function bookmarksImported(bookmarks: number, leftOut = 0, tooDeep = 0): string {
  const did = `Imported ${bookmarks} ${bookmarks === 1 ? 'bookmark' : 'bookmarks'}`
  if (!leftOut) return did
  const most = `one import takes ${BOOKMARK_LIMIT} at most`
  const deep = tooDeep === 1 ? 'is in a folder nested too deep' : 'are in folders nested too deep'
  const why = !tooDeep ? most : tooDeep < leftOut ? `${most}, and ${tooDeep} of them ${deep}` : `${tooDeep === 1 ? 'it' : 'they'} ${deep}`
  return `${did}. ${leftOut} more ${leftOut === 1 ? 'was' : 'were'} left out: ${why}`
}
/** why nothing came in from a file of bookmarks */
export function noBookmarks(tooDeep: number): string {
  return tooDeep ? 'The bookmarks in that file are in folders nested too deep to import.' : 'That file has no bookmarks to import.'
}
// round 3c: the non-affiliation footer (About panel, onboarding, packaging)
export const NOT_AFFILIATED = 'lathe is not affiliated with The Browser Company. Arc is a trademark of The Browser Company of New York, Inc.'
