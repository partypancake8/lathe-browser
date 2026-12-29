// Local files: File > Open File… (Cmd+O) picks files in the open panel, and a file Finder hands to swyr (double-click
// when swyr is its app, or a drop on the Dock icon) opens as a tab. Paths come only from the panel or from macOS:
// renderers cannot send one (the IPC guard drops path fields).
import { dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Commands } from './Commands'
import type { Core } from '../windows/WindowManager'
import { whilePanel } from '../windows/NativePanels'

/** the kinds the open panel offers first; "All Files" is there too */
const OPEN_FILTERS = [
  { name: 'Web Pages and Documents', extensions: ['html', 'htm', 'xhtml', 'shtml', 'svg', 'pdf', 'txt', 'json', 'xml', 'md', 'png', 'jpg', 'jpeg', 'gif', 'webp'] },
  { name: 'All Files', extensions: ['*'] }
]

export function isLocalFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * open local files as tabs in the current window, or with a private one in front in the window used last that is not
 * private (a new one when none is open); returns the new tab ids
 */
export async function openLocalFiles(core: Core, paths: string[]): Promise<string[]> {
  const files = paths.map((p) => path.resolve(p)).filter(isLocalFile)
  if (!files.length) return []
  const current = core.current()
  const w = current && !current.incognito ? current : core.lastUsed((x) => !x.incognito)
  const ids: string[] = []
  for (const f of files) {
    const id = (await core.commands.run('tab.new', { url: pathToFileURL(f).href }, w)) as string | undefined
    if (id) ids.push(id)
  }
  if (ids.length) core.bringForward(w)
  return ids
}

export function registerFileCommands(c: Commands): void {
  c.register('file.open', async ({ core, w }, p) => {
    // a path is given only from main (tests, the open-file event); renderers never get one through the IPC guard
    const given = typeof p.path === 'string' && p.path ? [p.path] : []
    if (given.length) return openLocalFiles(core, given)
    // test runs never show the open panel
    if (core.test) return []
    const opts = { title: 'Open File', buttonLabel: 'Open', properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>, filters: OPEN_FILTERS }
    const res = w && !w.win.isDestroyed() ? await whilePanel(w.win, dialog.showOpenDialog(w.win, opts)) : await dialog.showOpenDialog(opts)
    if (res.canceled || !res.filePaths.length) return []
    return openLocalFiles(core, res.filePaths)
  })
}
