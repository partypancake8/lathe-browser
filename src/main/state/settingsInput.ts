// settings.set: what a renderer may set, key by key. Every value is checked for its type, shape and range the way the
// Settings page makes it; a value that fails keeps the setting as it is, and a key not listed here is never stored.
import fs from 'node:fs'
import path from 'node:path'
import type { Settings, SiteSearch } from '@shared/types'
import { cleanSearchTemplate, cleanSuggestTemplate } from '@shared/url'
import { clampSidebar } from '../layout/Layout'
import { cleanDohTemplate, isSecureDnsChoice } from '../network/Network'

/** the value to store, NO to keep the setting as it is, or CLEAR to remove it (an optional setting set back to none) */
export const NO = Symbol('no')
export const CLEAR = Symbol('clear')
type Verdict = unknown

const ARCHIVE_AFTER = ['12h', '24h', '7d', '30d', 'never']
const APPEARANCES = ['light', 'dark', 'auto']
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const bool = (v: unknown): Verdict => (typeof v === 'boolean' ? v : NO)

/** a site search keyword list: well-formed entries only (at most 100), each as Settings > Search makes one */
function siteSearch(v: unknown): Verdict {
  if (!Array.isArray(v) || v.length > 100) return NO
  const out: SiteSearch[] = []
  for (const s of v) {
    if (!isObj(s)) return NO
    const urlTemplate = cleanSearchTemplate(s.urlTemplate)
    const keyword = typeof s.keyword === 'string' ? s.keyword.trim() : ''
    const name = typeof s.name === 'string' ? s.name.trim() : ''
    if (!urlTemplate || !keyword || keyword.length > 32 || /\s/.test(keyword) || name.length > 100) return NO
    out.push({ keyword, name: name || keyword, urlTemplate })
  }
  return out
}

/** the downloads folder: an absolute path to a folder that exists (Settings picks it through downloads.setDirectory) */
function downloadDirectory(v: unknown): Verdict {
  if (typeof v !== 'string' || !v || v.length > 4096 || v.includes('\0') || !path.isAbsolute(v)) return NO
  const dir = path.resolve(v)
  try {
    return fs.statSync(dir).isDirectory() ? dir : NO
  } catch {
    return NO
  }
}

const RULES: Partial<Record<keyof Settings, (v: unknown, cur: Settings) => Verdict>> = {
  archiveAfter: (v) => (ARCHIVE_AFTER.includes(v as string) ? v : NO),
  // a search engine is an http(s) address with %s, nothing else
  searchEngine: (v) => cleanSearchTemplate(v) ?? NO,
  appearance: (v) => (APPEARANCES.includes(v as string) ? v : NO),
  adblock: bool,
  pipAuto: bool,
  httpsFirst: bool,
  askDownloadLocation: bool,
  doNotTrack: bool,
  appsReadPages: bool,
  addressBarInFullScreen: bool,
  spacesEnabled: bool,
  shortcuts: (v) => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([id, a]) => id.length <= 100 && typeof a === 'string' && a && a.length <= 100)) : NO),
  siteSearch,
  sidebarWidth: (v) => (typeof v === 'number' && Number.isFinite(v) ? clampSidebar(v) : NO),
  adblockAllow: (v) =>
    Array.isArray(v) && v.length <= 10_000
      ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length <= 253).map((x) => x.trim().toLowerCase()).filter(Boolean))]
      : NO,
  downloadDirectory,
  // Secure DNS: one of the choices, and a custom template only when it is an https URL (network/Network.ts)
  secureDns: (v) => (isSecureDnsChoice(v) ? v : NO),
  secureDnsTemplate: (v) => (v === '' || v === null ? CLEAR : (cleanDohTemplate(v) ?? NO)),
  // suggestions: https only (plain http on this machine), every typed word goes there
  searchSuggest: (v) => (v === '' || v === null ? CLEAR : cleanSuggestTemplate(v) === null ? NO : (cleanSearchTemplate(v) ?? NO))
}

/** the keys settings.set takes */
export const SETTABLE_KEYS = Object.keys(RULES) as Array<keyof Settings>

/**
 * apply a settings.set payload to settings in place: each known key whose value passes its rule. Returns the keys
 * refused (a value that failed its rule, or a key settings.set does not take).
 */
export function applySettingsInput(settings: Settings, p: Record<string, unknown>): string[] {
  const st = settings as unknown as Record<string, unknown>
  const refused: string[] = []
  for (const [key, value] of Object.entries(p)) {
    const rule = RULES[key as keyof Settings]
    const v = rule ? rule(value, settings) : NO
    if (v === NO) refused.push(key)
    else if (v === CLEAR) delete st[key]
    else st[key] = v
  }
  return refused
}
