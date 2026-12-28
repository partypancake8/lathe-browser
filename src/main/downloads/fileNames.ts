// File names for downloads: the paths held by downloads under way, a free name in a folder, and a length macOS takes.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { trimHiddenTail } from '../security/urlPolicy'

/**
 * paths given to downloads still under way, and how many hold each: the file appears only when a download ends, so a
 * second download of the same name that starts meanwhile is given another path
 */
const reserved = new Map<string, number>()
/** one key for every spelling the disk takes for the same file (macOS ignores case and how an accent is written) */
export const pathKey = (p: string): string => path.resolve(p).normalize('NFD').toUpperCase().toLowerCase().normalize('NFC')
export const isReserved = (p: string): boolean => reserved.has(pathKey(p))
/** something is at the path: a folder or a link counts, also a link that leads nowhere */
export function isTaken(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}
const takenOrReserved = (p: string): boolean => isReserved(p) || isTaken(p)

/** hold a path for a download under way (more than one may hold it); returns the function that lets it go (once) */
export function reservePath(p: string): () => void {
  const key = pathKey(p)
  reserved.set(key, (reserved.get(key) ?? 0) + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    const left = (reserved.get(key) ?? 1) - 1
    if (left) reserved.set(key, left)
    else reserved.delete(key)
  }
}

/** the longest name given, in bytes: macOS takes 255, less room for " (999)" (or a random ending) and a partial file's ending */
const MAX_NAME_BYTES = 230
/** room kept for the name before a long file type */
const MIN_BASE_BYTES = 8

/** the start of a text that fits in so many bytes, never cut inside a character */
function firstBytes(text: string, max: number): string {
  let out = ''
  let used = 0
  for (const c of text) {
    used += Buffer.byteLength(c)
    if (used > max) break
    out += c
  }
  return out
}

/**
 * a file name macOS can take: a longer one loses the end of its base name and keeps its whole type. A type too long for
 * that is cut, and the dots go, so that no earlier part of the name becomes the type. So the dangerous-file check says
 * the same of the name that came in and of the one given.
 */
export function fitName(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name
  const ext = path.extname(name)
  const room = MAX_NAME_BYTES - Buffer.byteLength(ext)
  // what the cut leaves at the end counts as the end of any name does (no spaces, dots or invisible characters)
  if (room < MIN_BASE_BYTES) return trimHiddenTail(firstBytes(name, MAX_NAME_BYTES)).replace(/\./g, '_') || 'download'
  return (trimHiddenTail(firstBytes(name.slice(0, name.length - ext.length), room)) || 'download') + ext
}

/**
 * a free file name in dir: "name.ext", then "name (1).ext", ... (a path held by a download under way is not free),
 * and a random ending once those are all taken. Invisible characters, spaces and dots at the end are dropped, so the
 * type the file is saved as is the one the dangerous-file check saw.
 */
export function uniquePath(dir: string, filename: string, exists: (p: string) => boolean = takenOrReserved): string {
  const clean = fitName(trimHiddenTail(filename.replace(/[/\\:]/g, '_').replace(/^\.+/, '')) || 'download')
  const ext = path.extname(clean)
  const base = clean.slice(0, clean.length - ext.length)
  let candidate = path.join(dir, clean)
  for (let i = 1; exists(candidate) && i < 1000; i++) candidate = path.join(dir, `${base} (${i})${ext}`)
  if (exists(candidate)) candidate = path.join(dir, `${base} (${randomBytes(6).toString('hex')})${ext}`)
  return candidate
}
