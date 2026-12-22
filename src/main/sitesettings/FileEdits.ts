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
// A file the person just named in a Save dialog asks too: the engine does not say which file a dialog returned, nor
// that a dialog was one for saving, so nothing here could tell that file from any other.
//
// Questions: one at a time in a document, and each after an action of the person newer than the last question. A folder
// is one question for all that is in it (the engine names the folder that was handed over, not the file in it).
import path from 'node:path'
import os from 'node:os'
import type { BaseWindow, Session, WebContents } from 'electron'
import { plainName } from '@shared/extensionAsks'
import type { Core } from '../windows/WindowManager'
import type { SwyrWindow } from '../windows/SwyrWindow'
import { classify } from '../security/IpcGuard'
import { GESTURE_MS, gestureAt } from '../security/UserGesture'
import { documentOf } from '../media/CaptureGrants'
import { originOf } from './SiteSettings'

/** how often the person may close one question without answering before it is not put up again in the document */
const CLOSED_LIMIT = 2

/** what one document of a tab was answered; a new document starts empty */
interface PageEdits {
  document: number
  answers: Map<string, { folder: boolean; allow: boolean }>
  /** how often each question was closed without an answer */
  closed: Map<string, number>
  /** a question of this document is up or waiting */
  asking: boolean
  /** when the last question ended: the next one needs a newer action */
  askedAt: number
  /** when a dialog on the page's window last closed */
  sheetAt: number
}
const pages = new WeakMap<WebContents, PageEdits>()

function editsOf(wc: WebContents): PageEdits {
  const document = documentOf(wc)
  let e = pages.get(wc)
  if (!e || e.document !== document) pages.set(wc, (e = { document, answers: new Map(), closed: new Map(), asking: false, askedAt: 0, sheetAt: 0 }))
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
/**
 * dialogs on swyr's windows: answering one is an action of the person in the tab in front, so that a page may ask after
 * a picker, which takes longer than a click counts for. It only lets the question come up, never a write.
 */
export function watchSheets(core: Core): void {
  for (const w of core.windows) {
    if (w.closed || hooked.has(w.win)) continue
    hooked.add(w.win)
    w.win.on('sheet-end', () => {
      for (const wc of frontTabs(w)) editsOf(wc).sheetAt = Date.now()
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

/** a question goes up for this document: false when one is up already (this write is refused, without a word) */
export function beginEdit(wc: WebContents): boolean {
  const e = editsOf(wc)
  if (e.asking) return false
  return (e.asking = true)
}

/** the question ended; closed: the person closed it, or left it, without an answer */
export function endEdit(wc: WebContents, document: number, file: string, closed: boolean): void {
  if (wc.isDestroyed() || documentOf(wc) !== document) return
  const e = editsOf(wc)
  e.asking = false
  e.askedAt = Date.now()
  if (closed) e.closed.set(file, (e.closed.get(file) ?? 0) + 1)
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
export function mayEdit(core: Core, ses: Session, origin: string, file: string, ask: (wc: WebContents) => void): boolean {
  if (!origin || !file) return false
  const tabs = tabsOf(core, ses, origin)
  // every local file has the same origin though they are not one site: only the one the person acted in last counts
  const own = origin === 'file://' ? tabs.slice(0, 1) : tabs
  if (own.some((wc) => editAnswer(wc, file) === true)) return true
  // the check names no tab: the question goes to the one the person is in, never to a tab in the background
  const wc = tabs.find((x) => core.windows.some((w) => !w.closed && frontTabs(w).includes(x)))
  if (!wc || editAnswer(wc, file) === false) return false
  // as in Chrome, only right after the person did something in the page, and one question for one such action
  const at = actedAt(wc)
  const e = editsOf(wc)
  if (e.asking || Date.now() - at > GESTURE_MS || at <= e.askedAt || (e.closed.get(file) ?? 0) >= CLOSED_LIMIT) return false
  ask(wc)
  return false
}

/** a name from the disk as the prompt shows it: plain, its end kept */
export function shown(s: string, max: number): string {
  const chars = [...plainName(s)]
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
