// Settings search: one index of every setting across the panes, and the matcher behind the search box.
import { acceleratorLabel, bindingTitle, isOffered, resolveBindings } from '@shared/commands'
import { IMPORT_FROM_LABEL } from '@shared/importer'

export type PaneId = 'general' | 'profiles' | 'linkrules' | 'shortcuts' | 'extensions' | 'advanced'

export interface SettingEntry {
  /** matches the data-setting attribute of the row that holds the setting */
  id: string
  pane: PaneId
  label: string
  detail?: string
  keywords?: string
}

const STATIC: SettingEntry[] = [
  // General
  { id: 'archiveAfter', pane: 'general', label: 'Archive Today tabs after', detail: 'Today tabs you have not opened in this long move to the Archive.', keywords: 'archive timer auto close tabs cleanup 12 hours 24 hours 7 days 30 days never' },
  { id: 'searchEngine', pane: 'general', label: 'Search engine', keywords: 'google duckduckgo bing kagi default search query custom engine %s suggestions autocomplete' },
  { id: 'pipAuto', pane: 'general', label: 'Picture in Picture', detail: 'Videos keep playing in a floating window when you switch tabs.', keywords: 'pip video floating player' },
  { id: 'appearance', pane: 'general', label: 'Theme', detail: 'Match system, light or dark.', keywords: 'appearance dark mode light mode color' },
  { id: 'sidebarWidth', pane: 'general', label: 'Sidebar width', detail: '200 to 400 points.', keywords: 'sidebar size wide narrow' },
  { id: 'adblock', pane: 'general', label: 'Block ads and trackers', detail: 'EasyList and EasyPrivacy.', keywords: 'ad blocker adblock trackers privacy content blocking' },
  { id: 'adblockAllow', pane: 'general', label: 'Sites allowed to show ads', keywords: 'ad blocker allow list whitelist exception site' },
  { id: 'httpsFirst', pane: 'general', label: 'Use secure connections first', detail: 'Try http:// sites over HTTPS first.', keywords: 'https first https only upgrade secure connection http not secure warning tls ssl' },
  { id: 'clearBrowsingData', pane: 'general', label: 'Clear browsing data', detail: 'History, cookies and site data, cached files and the downloads list.', keywords: 'clear delete history cookies cache site data downloads privacy last hour all time' },
  { id: 'doNotTrack', pane: 'general', label: 'Send a Do Not Track request', detail: 'Global Privacy Control is always sent.', keywords: 'dnt do not track global privacy control gpc privacy sell share' },
  { id: 'appsReadPages', pane: 'general', label: 'Let other apps read web pages', detail: 'Screen readers, dictation, launcher and text tools that did not come with macOS.', keywords: 'accessibility screen reader dictation launcher text tools performance slow fast speed other apps read page content' },
  { id: 'secureDns', pane: 'general', label: 'Secure DNS', detail: 'Encrypt DNS lookups with DNS over HTTPS.', keywords: 'dns over https doh encrypted lookups privacy network provider resolver cloudflare google quad9 custom' },
  { id: 'downloadDirectory', pane: 'general', label: 'Save downloads to', keywords: 'downloads folder location directory' },
  { id: 'askDownloadLocation', pane: 'general', label: 'Ask where to save each file', keywords: 'downloads save as location ask prompt dialog' },
  { id: 'updates', pane: 'general', label: 'Check for updates', detail: 'The current version and the last check.', keywords: 'update upgrade version release new software' },
  { id: 'defaultBrowser', pane: 'general', label: 'Default browser', detail: 'Make lathe the default browser.', keywords: 'default browser links other apps' },
  { id: 'openAtLogin', pane: 'general', label: 'Open lathe when you log in', detail: 'Start lathe with your Mac.', keywords: 'login item startup start at login launch boot' },
  // Profiles
  { id: 'profiles', pane: 'profiles', label: 'Your profiles', detail: 'Each profile has its own cookies, logins, history, extensions and Favorites.', keywords: 'profile rename delete cookies logins accounts' },
  { id: 'profileNew', pane: 'profiles', label: 'New profile', keywords: 'add profile create' },
  { id: 'profileSpaces', pane: 'profiles', label: 'Spaces', detail: 'Pick the profile each space uses.', keywords: 'space profile assign' },
  // Link Rules
  { id: 'linkRules', pane: 'linkrules', label: 'Link Rules', detail: 'Links from other apps go to the space that matches.', keywords: 'rules routing redirect site pattern source app slack mail' },
  { id: 'linkRuleNew', pane: 'linkrules', label: 'New rule', keywords: 'add link rule site pattern space' },
  // Shortcuts
  { id: 'shortcutsFilter', pane: 'shortcuts', label: 'Filter shortcuts', detail: 'Change any keyboard shortcut.', keywords: 'keyboard shortcut keys hotkey bindings change record' },
  // Extensions
  { id: 'extensionsInstalled', pane: 'extensions', label: 'Installed extensions', keywords: 'extensions add-ons plugins manage chrome' },
  { id: 'extensionsStore', pane: 'extensions', label: 'Chrome Web Store', keywords: 'extensions store install add' },
  // Advanced
  { id: 'import', pane: 'advanced', label: IMPORT_FROM_LABEL, detail: 'Brings in your spaces, pinned tabs, folders and open tabs.', keywords: 'import sidebar migrate other browser' },
  { id: 'export', pane: 'advanced', label: 'Export lathe data', detail: 'Saves your spaces, tabs, archive and settings as one JSON file.', keywords: 'export backup json data' },
  { id: 'importData', pane: 'advanced', label: 'Import lathe data', detail: 'Restores everything from a file Export lathe data saved.', keywords: 'import restore backup json data' },
  { id: 'reset', pane: 'advanced', label: 'Reset settings', detail: 'Puts every setting and shortcut back to its default.', keywords: 'reset defaults restore factory' }
]

/** with spaces off: the entries that read otherwise; the panes and rows left out are in `offered` */
const WITHOUT_SPACES: Record<string, Partial<SettingEntry>> = {
  profileSpaces: { label: 'Profile in use', detail: 'Pick the profile your tabs use.', keywords: 'profile switch change assign' },
  import: { detail: 'Brings in your pinned tabs, folders and open tabs.' },
  export: { detail: 'Saves your tabs, archive and settings as one JSON file.' }
}

/** the entries there are with spaces on or off (Link Rules choose a space, so they go with them) */
function offered(list: SettingEntry[], spaces: boolean): SettingEntry[] {
  return spaces ? list : list.filter((e) => e.pane !== 'linkrules').map((e) => ({ ...e, ...WITHOUT_SPACES[e.id] }))
}

/** the row id a shortcut binding carries in the Shortcuts pane */
export const shortcutSettingId = (bindingId: string): string => `shortcut:${bindingId}`

/** one entry per shortcut, showing the key it has now (a changed shortcut shows its new key) */
function shortcutEntries(overrides?: Record<string, string>, spaces = true): SettingEntry[] {
  return resolveBindings(overrides).filter((b) => isOffered(b.command, spaces)).map((b) => ({
    id: shortcutSettingId(b.id),
    pane: 'shortcuts',
    label: bindingTitle(b),
    detail: `Keyboard shortcut ${acceleratorLabel(b.accelerator)}`,
    keywords: `shortcut keyboard key ${b.command}`
  }))
}

export const SETTINGS_INDEX: SettingEntry[] = [...STATIC, ...shortcutEntries()]

/** whether a row of the Shortcuts pane matches the filter text, in any letter case */
export function shortcutMatches(b: { title: string; accelerator: string; command: string }, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return b.title.toLowerCase().includes(q) || acceleratorLabel(b.accelerator).toLowerCase().includes(q) || b.command.toLowerCase().includes(q)
}

/** every word of the query must appear in the label, detail, keywords or pane name; label hits rank first */
export function searchSettings(query: string, paneLabel: (id: PaneId) => string, overrides?: Record<string, string>, spaces = true): SettingEntry[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const scored: { e: SettingEntry; score: number; i: number }[] = []
  const index = !spaces || (overrides && Object.keys(overrides).length) ? [...offered(STATIC, spaces), ...shortcutEntries(overrides, spaces)] : SETTINGS_INDEX
  index.forEach((e, i) => {
    const label = e.label.toLowerCase()
    const hay = `${label} ${e.detail ?? ''} ${e.keywords ?? ''} ${paneLabel(e.pane)}`.toLowerCase()
    if (!words.every((w) => hay.includes(w))) return
    const score = label.startsWith(words[0]) ? 0 : words.every((w) => label.includes(w)) ? 1 : e.pane === 'shortcuts' ? 3 : 2
    scored.push({ e, score, i })
  })
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((x) => x.e)
}
