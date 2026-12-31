// The settings and page styles of a state file, checked as swyr starts (Store.ts migrate): each setting by the rule
// settings.set has for it (settingsInput.ts), and those the Settings page does not set by a rule here. What is not
// well-formed is left out and counted as damage, and the rest of the same list or map stays. A setting that cannot be
// read falls to the choice that does nothing to what the person has and allows nothing more, which is not always the
// default (UNREAD). A key that is not known (another version's) stays as it is.
import { UNREAD_PERMISSIONS, type ExtensionSetting, type LinkRule, type PermissionDecision, type Rect, type SavedWindow, type Settings, type Style } from '@shared/types'
import { defaultSettings } from './defaults'
import { cleanSearchTemplate } from '@shared/url'
import { CLEAR, NO, RULES, cleanSiteSearch, isAdSite, isFolderPath, isObj, isShortcut } from './settingsInput'

export interface LoadReport {
  /** how many entries and settings were left out, or lost a part */
  dropped: number
}

const isText = (v: unknown): v is string => typeof v === 'string'
const isId = (v: unknown): v is string => isText(v) && v !== ''
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** keep the entries of a saved list that clean() accepts; counts the ones dropped, and a list that is something else as one */
export function cleanList<T>(v: unknown, clean: (x: unknown, i: number) => T | null, report: LoadReport): T[] {
  if (!Array.isArray(v)) {
    if (v !== undefined && v !== null) report.dropped++
    return []
  }
  const out: T[] = []
  v.forEach((x, i) => {
    const c = clean(x, i)
    if (c) out.push(c)
    else report.dropped++
  })
  return out
}

/** the same for a map (an object by site, by shortcut) */
function cleanMap<T>(v: Record<string, unknown>, clean: (x: unknown, key: string) => T | null, report: LoadReport): Record<string, T> {
  const out: [string, T][] = []
  for (const [key, x] of Object.entries(v)) {
    const c = clean(x, key)
    if (c !== null) out.push([key, c])
    else report.dropped++
  }
  return Object.fromEntries(out)
}

/** Allow and Block by site, then by permission or kind of link: an answer that is neither is none, so the site asks again */
function answers(v: unknown, report: LoadReport): unknown {
  if (!isObj(v)) return NO
  const all = cleanMap(v, (site) => (isObj(site) ? cleanMap<PermissionDecision>(site, (x) => (x === 'allow' || x === 'deny' ? x : null), report) : null), report)
  return Object.fromEntries(Object.entries(all).filter(([, site]) => Object.keys(site).length))
}

/**
 * a link rule names a site, an app or both. One with a part that cannot be read is left out whole: without that part it
 * would hold for more links than the person wanted
 */
function cleanLinkRule(v: unknown): LinkRule | null {
  if (!isObj(v) || !(isText(v.pattern) || isText(v.sourceApp))) return null
  return [v.pattern, v.sourceApp].every((x) => x === undefined || isText(x)) ? (v as unknown as LinkRule) : null
}

/** the permissions to approve, with the mark that they are not all known */
export const unreadApproval = (known: string[] = []): string[] => [...known.filter((x) => x !== UNREAD_PERMISSIONS), UNREAD_PERMISSIONS]

/**
 * a saved extension. One with any part that cannot be read is off, and what was granted to it is asked again. Unless it
 * is known to be an unpacked one it also waits for approval (with the names of what it asks for that can be read), so it
 * is not loaded as swyr starts (extensions/Extensions.ts startOf, which also holds one that says it is unpacked and names
 * a folder of the store library)
 */
function cleanExtension(v: unknown, report: LoadReport): ExtensionSetting | null {
  if (!isObj(v) || !isId(v.id) || !isId(v.profileId)) return null
  const ok: Record<string, boolean> = {
    enabled: typeof v.enabled === 'boolean',
    path: isId(v.path),
    source: v.source === 'store' || v.source === 'unpacked',
    // (an update that is held names at least one thing it adds; one that is not has no list)
    needsApproval: isTexts(v.needsApproval) && v.needsApproval.length > 0,
    version: isText(v.version),
    debugger: v.debugger === 'allow' || v.debugger === 'deny',
    granted: isObj(v.granted) && isTexts(v.granted.permissions) && isTexts(v.granted.origins)
  }
  const bad = Object.keys(ok).filter((key) => !ok[key] && (v[key] !== undefined || key === 'enabled'))
  if (!bad.length) return v as unknown as ExtensionSetting
  report.dropped += bad.length
  const x = Object.fromEntries(Object.entries(v).filter(([key]) => !bad.includes(key) && key !== 'granted' && !(key === 'debugger' && v.debugger === 'allow')))
  x.enabled = false
  if (v.source !== 'unpacked') x.needsApproval = unreadApproval(Array.isArray(v.needsApproval) ? v.needsApproval.filter(isText) : [])
  return x as unknown as ExtensionSetting
}

const isRect = (v: unknown): v is Rect => isObj(v) && [v.x, v.y, v.width, v.height].every(isNumber)

type Check = (v: unknown, report: LoadReport) => unknown
const bool: Check = (v) => (typeof v === 'boolean' ? v : NO)
const list =
  <T>(clean: (x: unknown, report: LoadReport) => T | null): Check =>
  (v, report) =>
    Array.isArray(v) ? cleanList(v, (x) => clean(x, report), report) : NO

/** the settings that are checked another way than in settings.set: a list or map entry by entry, and those it does not take */
const SAVED: Partial<Record<keyof Settings, Check>> = {
  // (empty: one that could not be read before, see UNREAD)
  searchEngine: (v) => (v === '' ? v : (cleanSearchTemplate(v) ?? NO)),
  siteSearch: list(cleanSiteSearch),
  shortcuts: (v, report) => (isObj(v) ? cleanMap(v, (keys, id) => (isShortcut(id, keys) ? keys : null), report) : NO),
  adblockAllow: list((x) => (isAdSite(x) ? x : null)),
  // (the folder may be on a disk that is not there now)
  downloadDirectory: (v) => (isFolderPath(v) ? v : NO),
  linkRules: list(cleanLinkRule),
  sitePermissions: answers,
  appLinks: answers,
  // (a store extension with no entry left is not loaded either: Extensions.ts startOf)
  extensions: list(cleanExtension),
  // (what a window has in it is checked as it is made: WindowManager.ts restoreWindows)
  windows: list((x) => (isObj(x) ? (x as unknown as SavedWindow) : null)),
  windowBounds: (v) => (isRect(v) ? v : NO),
  sidePanelWidth: (v) => (isNumber(v) ? v : NO),
  sidebarVisible: bool,
  onboarded: bool,
  wasDefaultBrowser: bool
}

/** what a setting that cannot be read becomes, where that is not its default (or unset): it was set, and not known to what */
const UNREAD: Partial<Settings> = {
  // no tab goes to the archive by itself
  archiveAfter: 'never',
  // no file is saved before the person said where
  askDownloadLocation: true,
  // searches go to the default engine once they are entered, and no typed text goes anywhere for suggestions
  searchEngine: '',
  siteSearch: [],
  doNotTrack: true,
  // no space is hidden, and the windows stay on theirs
  spacesEnabled: true,
  // no welcome page
  onboarded: true
}

/** the settings when none of them can be read */
export const unreadSettings = (): Settings => ({ ...defaultSettings(), ...UNREAD, siteSearch: [] })

/** the settings of a state file: the defaults for those that are not in it, and the ones of UNREAD for those that cannot be read */
export function cleanSettings(raw: unknown, report: LoadReport): Settings {
  const defaults = defaultSettings()
  if (raw === undefined) return defaults
  if (!isObj(raw)) {
    report.dropped++
    return unreadSettings()
  }
  const unread = unreadSettings()
  const out: [string, unknown][] = []
  for (const [key, value] of Object.entries(raw)) {
    const saved = Object.hasOwn(SAVED, key) ? SAVED[key as keyof Settings] : undefined
    const rule = Object.hasOwn(RULES, key) ? RULES[key as keyof Settings] : undefined
    const v = saved ? saved(value, report) : rule ? rule(value, defaults) : value
    if (v === NO) {
      report.dropped++
      if (key in UNREAD) out.push([key, unread[key as keyof Settings]])
    } else if (v !== CLEAR) out.push([key, v])
  }
  const settings: Settings = { ...defaults, ...Object.fromEntries(out) }
  // the folder the person chose is not known: no file is saved to the usual one before the person said so
  if (raw.downloadDirectory !== undefined && settings.downloadDirectory === undefined) settings.askDownloadLocation = true
  return settings
}

/** a saved page style: left out without an id or a site, with parts that cannot be read empty. One not known to be on is off */
export function cleanStyle(v: unknown, report: LoadReport): Style | null {
  if (!isObj(v) || !isId(v.id) || !isText(v.hostPattern) || !v.hostPattern.trim()) return null
  const s: Record<string, unknown> = { ...v }
  const or = (key: string, ok: boolean, other: unknown): void => {
    if (ok) return
    if (other === undefined) delete s[key]
    else s[key] = other
    report.dropped++
  }
  or('enabled', typeof v.enabled === 'boolean', false)
  or('css', isText(v.css), '')
  or('js', isText(v.js), '')
  or('hiddenSelectors', isTexts(v.hiddenSelectors), Array.isArray(v.hiddenSelectors) ? v.hiddenSelectors.filter(isText) : [])
  or('colors', isObj(v.colors) && Object.values(v.colors).every(isText), isObj(v.colors) ? Object.fromEntries(Object.entries(v.colors).filter(([, c]) => isText(c))) : {})
  or('font', v.font === undefined || isText(v.font), undefined)
  or('fontScale', v.fontScale === undefined || isNumber(v.fontScale), undefined)
  return s as unknown as Style
}
