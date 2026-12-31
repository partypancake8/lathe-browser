// History import from other browsers: Chrome, Edge, Brave (Chromium "History"), Firefox (places.sqlite) and Safari
// (History.db). The database is copied to a temporary file first (browsers keep it locked) and read with node:sqlite,
// read-only. Nothing leaves this Mac.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TIME_MAX, type Visit } from '../history/query'

export type HistoryBrowser = 'chrome' | 'edge' | 'brave' | 'firefox' | 'safari'

const HOME = os.homedir()
const SUPPORT = path.join(HOME, 'Library/Application Support')

/** the usual history database of each browser's default profile */
export function defaultHistoryPath(browser: HistoryBrowser): string | null {
  switch (browser) {
    case 'chrome':
      return path.join(SUPPORT, 'Google/Chrome/Default/History')
    case 'edge':
      return path.join(SUPPORT, 'Microsoft Edge/Default/History')
    case 'brave':
      return path.join(SUPPORT, 'BraveSoftware/Brave-Browser/Default/History')
    case 'safari':
      return path.join(HOME, 'Library/Safari/History.db')
    case 'firefox': {
      const dir = path.join(SUPPORT, 'Firefox/Profiles')
      try {
        const profiles = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, 'places.sqlite')))
        const pick = profiles.find((d) => d.endsWith('.default-release')) ?? profiles[0]
        return pick ? path.join(dir, pick, 'places.sqlite') : null
      } catch {
        return null
      }
    }
  }
}

const CHROME_EPOCH_OFFSET_MS = 11644473600000 // 1601-01-01 to 1970-01-01
const SAFARI_EPOCH_OFFSET_S = 978307200 // 1970-01-01 to 2001-01-01

type Row = Record<string, unknown>

// The pages of each format as url, title and t: the time of the newest visit in whole milliseconds since 1970
const CHROMIUM_PAGES = `SELECT url, title, ROUND(last_visit_time / 1000 - ${CHROME_EPOCH_OFFSET_MS}) AS t FROM urls WHERE last_visit_time > 0`
const FIREFOX_PAGES = 'SELECT url, title, ROUND(last_visit_date / 1000) AS t FROM moz_places WHERE last_visit_date IS NOT NULL'
const SAFARI_PAGES = `SELECT i.url AS url, v.title AS title, ROUND((MAX(v.visit_time) + ${SAFARI_EPOCH_OFFSET_S}) * 1000) AS t
  FROM history_items i JOIN history_visits v ON v.history_item = i.id GROUP BY i.id`
/** web and file addresses with a time (LIKE does not look at the case) */
const USABLE = `typeof(url) = 'text' AND (url LIKE 'http:%' OR url LIKE 'https:%' OR url LIKE 'file:%') AND t BETWEEN -1e300 AND 1e300`
/**
 * these entries of a format's pages, one for each address and time, with a title that is a text if there is one; a time that
 * is no date is 1970 here already, as in the history they are compared with
 */
const usable = (pages: string): string =>
  `SELECT url, MAX(CASE WHEN typeof(title) = 'text' THEN title END) AS title, CASE WHEN t BETWEEN -${TIME_MAX} AND ${TIME_MAX} THEN t ELSE 0 END AS t FROM (${pages}) WHERE ${USABLE} GROUP BY 1, 3`
const NEW = 'NOT EXISTS (SELECT 1 FROM temp.have h WHERE h.url = p.url AND h.t = p.t)'

export interface HistoryRead {
  format: 'chromium' | 'firefox' | 'safari'
  /** the newest entries of the file that are not in `have`, `room` of them at most, oldest first */
  visits: Visit[]
  /** the entries of the file, one for each address and time, with those in `have` */
  found: number
  /** the entries that are not in `have` and did not fit in `room` */
  leftOut: number
}

/**
 * read visits from a browser history database; the format is detected from its tables. have: the visits there already.
 * The file can be of any size: SQLite compares and counts its entries, and no more than `room` of them are loaded
 */
export function readBrowserHistory(file: string, have: readonly Visit[] = [], room = 50000): HistoryRead {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swyr-history-'))
  const copy = path.join(tmp, 'history.sqlite')
  // the temporary copy goes whatever fails: the copy itself (no Full Disk Access for Safari, a missing file), the
  // open, or the read
  let db: InstanceType<typeof DatabaseSync> | null = null
  try {
    fs.copyFileSync(file, copy)
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext)
    db = new DatabaseSync(copy, { readOnly: true })
    const has = (table: string): boolean => Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
    let format: HistoryRead['format']
    let pages: string
    if (has('urls')) [format, pages] = ['chromium', CHROMIUM_PAGES]
    else if (has('moz_places')) [format, pages] = ['firefox', FIREFOX_PAGES]
    else if (has('history_items') && has('history_visits')) [format, pages] = ['safari', SAFARI_PAGES]
    else throw new Error('That file is not a browser history database.')
    // (a temporary table is not part of the file, which stays read-only)
    db.exec('CREATE TEMP TABLE have (url TEXT, t REAL, PRIMARY KEY (url, t)) WITHOUT ROWID; BEGIN')
    const add = db.prepare('INSERT OR IGNORE INTO temp.have VALUES (?, ?)')
    for (const v of have) add.run(v.url, v.visitedAt)
    db.exec('COMMIT')
    const n = db.prepare(`SELECT COUNT(*) AS found, COALESCE(SUM(${NEW}), 0) AS fresh FROM (${usable(pages)}) p`).get() as Row
    const rows = db.prepare(`SELECT url, title, t FROM (${usable(pages)}) p WHERE ${NEW} ORDER BY t DESC LIMIT ?`).all(Math.max(0, room)) as Row[]
    const visits = rows.map((r) => ({ url: r.url as string, title: typeof r.title === 'string' ? r.title : '', visitedAt: r.t as number })).reverse()
    return { format, visits, found: Number(n.found), leftOut: Number(n.fresh) - visits.length }
  } finally {
    db?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
