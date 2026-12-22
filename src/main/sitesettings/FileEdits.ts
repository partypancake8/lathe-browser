// Changing files a page was given. A page gets a file or folder through the open picker or a drop, and reading it is
// silent: the person just handed it over. Changing or deleting it is another matter, so the first change in a document
// is asked about in the window's prompt ("wants to edit <file>"). The answer holds for that document only: it ends
// when the page is left or reloaded, and is never stored, in private windows as in any other.
//
// What the engine gives (Electron 45): for a write it calls the permission check handler with the page's origin, the
// path, whether it is a folder, and 'writable' or 'readable'; no tab and no frame. A "no" there is final for that call
// (the engine never goes on to the request handler), and the check cannot wait for an answer. So the check answers no,
// the question goes up, and the site's next try after Allow goes through. Only a folder picker that asks for writing at
// once (mode "readwrite") comes to the request handler, with its tab, and waits. The engine refuses frames of another
// site by itself. A check names no tab, so an answer holds for its site while the document it was given in is open.
//
// A file the person just named in a Save dialog needs no second question. The engine does not say which files came from
// one, but it empties the file as the dialog closes: an empty file last changed at the moment a dialog on the page's
// window closed is that file. One dialog speaks for one file.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type { BaseWindow, Session, WebContents } from 'electron'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify } from '../security/IpcGuard'
import { GESTURE_MS, gestureAt } from '../security/UserGesture'
import { documentOf } from '../media/CaptureGrants'
import { originOf } from './SiteSettings'

/** how far a file's last change may be from the moment its Save dialog closed (some disks keep times to 2 seconds) */
const SAVE_BEFORE_MS = 2000
const SAVE_AFTER_MS = 5000

/** a dialog on the page's window: when it closed (null: still closing or open) */
interface Sheet {
  endedAt: number | null
}

/** what one document of a tab was answered; a new document starts empty */
interface PageEdits {
  document: number
  answers: Map<string, { folder: boolean; allow: boolean }>
  /** questions closed without an answer: the same one comes back only after a new action of the person */
  closed: Map<string, number>
  /** dialogs that have not spoken for a file yet */
  sheets: Sheet[]
  sheetAt: number
}
const pages = new WeakMap<WebContents, PageEdits>()

function editsOf(wc: WebContents): PageEdits {
  const document = documentOf(wc)
  let e = pages.get(wc)
  if (!e || e.document !== document) pages.set(wc, (e = { document, answers: new Map(), closed: new Map(), sheets: [], sheetAt: 0 }))
  return e
}

/** the origin of a tab's main document: its URL's, or the one a blank page got from its opener ('' for none) */
export function topOf(wc: WebContents | null | undefined): string {
  try {
    if (!wc || wc.isDestroyed()) return ''
    const main = wc.mainFrame
    return originOf(main.url) || (main.origin && main.origin !== 'null' ? originOf(main.origin) : '')
  } catch {
    return ''
  }
}

const hooked = new WeakSet<BaseWindow>()
/** dialogs on swyr's windows: the tabs in front when one opens are the ones it can belong to */
export function watchSheets(core: Core): void {
  for (const w of core.windows) {
    if (w.closed || hooked.has(w.win)) continue
    hooked.add(w.win)
    let open: Array<{ wc: WebContents; sheet: Sheet; edits: PageEdits }> = []
    w.win.on('sheet-begin', () => {
      open = []
      for (const wc of frontTabs(w)) {
        const edits = editsOf(wc)
        const sheet: Sheet = { endedAt: null }
        edits.sheets = [...edits.sheets.slice(-7), sheet]
        open.push({ wc, sheet, edits })
      }
    })
    w.win.on('sheet-end', () => {
      const now = Date.now()
      for (const { sheet, edits } of open) {
        sheet.endedAt = now
        edits.sheetAt = now
      }
      open = []
    })
  }
}

function frontTabs(w: SwyrWindow): WebContents[] {
  const ids = new Set([...w.tabs.visible(), w.activeItemId, w.focusedItemId()])
  const out: WebContents[] = []
  for (const id of ids) {
    const wc = id ? w.tabs.get(id)?.webContents : undefined
    if (wc && !wc.isDestroyed()) out.push(wc)
  }
  return out
}

/** the answer that covers a path in this document: its own, else the nearest folder's; null when there is none */
export function editAnswer(wc: WebContents, file: string): boolean | null {
  const { answers } = editsOf(wc)
  const own = answers.get(file)
  if (own) return own.allow
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const a = answers.get(dir)
    if (a?.folder) return a.allow
    if (dir === path.dirname(dir)) return null
  }
}

export function setEditAnswer(wc: WebContents, document: number, file: string, folder: boolean, allow: boolean): void {
  if (!wc.isDestroyed() && documentOf(wc) === document) editsOf(wc).answers.set(file, { folder, allow })
}

export function noteEditClosed(wc: WebContents, document: number, file: string): void {
  if (!wc.isDestroyed() && documentOf(wc) === document) editsOf(wc).closed.set(file, Date.now())
}

/** whether this is the file the person just named in a Save dialog on this page's window (the dialog is then used up) */
function takeSave(wc: WebContents, file: string, folder: boolean): boolean {
  const e = editsOf(wc)
  if (folder || !e.sheets.length) return false
  let st: fs.Stats
  try {
    st = fs.lstatSync(file)
  } catch {
    return false
  }
  if (!st.isFile() || st.size !== 0) return false
  const now = Date.now()
  // both times: the content's and the entry's own, which no program can set back or forward
  const near = (sheet: Sheet, at: number): boolean => at >= (sheet.endedAt ?? now) - SAVE_BEFORE_MS && at <= (sheet.endedAt ?? now) + SAVE_AFTER_MS
  const sheet = e.sheets.find((s) => near(s, st.mtimeMs) && near(s, st.ctimeMs))
  if (!sheet) return false
  e.sheets = e.sheets.filter((s) => s !== sheet)
  e.answers.set(file, { folder: false, allow: true })
  return true
}

/** when the person last did something in the page: a click or key press, or answering a dialog on its window */
function actedAt(wc: WebContents): number {
  return Math.max(gestureAt(wc), editsOf(wc).sheetAt)
}

/** the tabs of this session showing a page of this origin, the one the person last acted in first */
function tabsOf(core: Core, ses: Session, origin: string): WebContents[] {
  const out: WebContents[] = []
  for (const w of core.windows) {
    if (w.closed) continue
    for (const id of w.tabs.mru) {
      const wc = w.tabs.get(id)?.webContents
      if (!wc || wc.isDestroyed() || out.includes(wc) || wc.session !== ses || topOf(wc) !== origin) continue
      const role = classify(wc)?.role
      if (role === 'webPage' || role === 'extensionPage') out.push(wc)
    }
  }
  return out.sort((a, b) => actedAt(b) - actedAt(a))
}

/** the engine asks whether a page of this origin may write to a path now; ask: put the question up in a tab */
export function mayEdit(core: Core, ses: Session, origin: string, file: string, folder: boolean, ask: (wc: WebContents) => void): boolean {
  if (!origin || !file) return false
  const tabs = tabsOf(core, ses, origin)
  // every local file has the same origin though they are not one site: only the one the person acted in last counts
  const own = origin === 'file://' ? tabs.slice(0, 1) : tabs
  if (own.some((wc) => editAnswer(wc, file) === true)) return true
  if (own.some((wc) => takeSave(wc, file, folder))) return true
  // the check names no tab: the question goes to the one the person is in, never to a tab in the background
  const wc = tabs.find((x) => core.windows.some((w) => !w.closed && frontTabs(w).includes(x)))
  if (!wc || editAnswer(wc, file) === false) return false
  // as in Chrome, only right after the person did something in the page; a question they closed needs a newer action
  const at = actedAt(wc)
  if (Date.now() - at > GESTURE_MS || at <= (editsOf(wc).closed.get(file) ?? 0)) return false
  ask(wc)
  return false
}

/** a name from the disk as the prompt shows it: one line, no control or direction characters, its end kept */
function shown(s: string, max: number): string {
  const chars = [...s.replace(/[\p{C}\s]+/gu, ' ').trim()]
  if (chars.length <= max) return chars.join('')
  const tail = Math.floor(max / 2)
  return `${chars.slice(0, max - tail - 1).join('')}…${chars.slice(-tail).join('')}`
}

/** the file or folder as the prompt names it: its name, and the folder it is in */
export function describeEdit(file: string, folder: boolean): { name: string; where: string; folder: boolean } {
  const home = os.homedir()
  const dir = path.dirname(file)
  const where = dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir
  return { name: shown(path.basename(file) || file, 80), where: shown(where, 120), folder }
}
