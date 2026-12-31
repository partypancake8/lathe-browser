// Shared state and command types for main, preload and renderers.

export const SCHEMA_VERSION = 1

export type Appearance = 'light' | 'dark' | 'auto'
export type Section = 'favorites' | 'pinned' | 'today'
export type ItemKind = 'tab' | 'folder' | 'split' | 'note' | 'canvas' | 'liveFolder'
export type ArchiveAfter = '12h' | '24h' | '7d' | '30d' | 'never'

export interface Profile {
  id: string
  name: string
  partition: string
  createdAt: number
}

export interface SpaceTheme {
  colors: string[]
  angle: number
  noise: number
  appearance: Appearance
}

export interface Space {
  id: string
  name: string
  /** a Lucide icon name in kebab case, such as home or briefcase */
  icon: string
  profileId: string
  theme: SpaceTheme
  order: number
}

export interface SplitPanes {
  itemIds: string[]
  layout: 'horizontal' | 'vertical'
  ratios: number[]
  // round 2a
  /** 0-based index of the focused pane: in the state the last one focused in any window, in what a window is sent its own */
  focused?: number
}

export interface Item {
  id: string
  /** null for favorites, which belong to a profile rather than a space */
  spaceId: string | null
  profileId: string
  parentId: string | null
  section: Section
  kind: ItemKind
  order: number
  customTitle: string | null
  pinnedUrl: string | null
  url: string
  title: string
  favicon: string | null
  /** the address (url), when it is an https one that HTTPS-first tried and that failed: it is tried the same way again */
  triedHttps?: string
  /** the host of the page the icon came from; missing on an item saved before this was kept, and on a split */
  faviconHost?: string
  panes?: SplitPanes
  collapsed?: boolean
  createdAt: number
  /** when it was last selected (or made): the order of the recent tabs */
  lastActiveAt: number
  /** when it was last in front in a window that then went on to another tab or closed: automatic archiving. Missing until then */
  lastFrontAt?: number
}

export type ArchiveReason = 'auto' | 'manual' | 'closed'

export interface ArchiveEntry {
  id: string
  item: Item
  archivedAt: number
  reason: ArchiveReason
  /** an archived split's pane items, in pane order, so the split restores whole */
  children?: Item[]
}

export interface SiteSearch {
  keyword: string
  name: string
  urlTemplate: string
}

export interface LinkRule {
  pattern: string
  spaceId: string
  profileId: string
}

export interface Settings {
  archiveAfter: ArchiveAfter
  sidebarWidth: number
  sidebarVisible: boolean
  shortcuts: Record<string, string>
  searchEngine: string
  siteSearch: SiteSearch[]
  linkRules: LinkRule[]
  adblock: boolean
  appearance: Appearance
  pipAuto: boolean
}

export interface Style {
  id: string
  hostPattern: string
  enabled: boolean
  colors: { bg?: string; fg?: string; accent?: string }
  font?: string
  fontScale?: number
  css: string
  js: string
  hiddenSelectors: string[]
}

export interface PersistedState {
  schemaVersion: number
  profiles: Profile[]
  spaces: Space[]
  items: Item[]
  archive: ArchiveEntry[]
  settings: Settings
  styles: Style[]
  /** pages saved without keeping a tab or a sidebar row (Library > Bookmarks, the command bar finds them) */
  bookmarks?: Bookmark[]
}

/** a saved page: no tab, no sidebar row; filed in a folder ('' for none) of one regular profile */
export interface Bookmark {
  id: string
  profileId: string
  url: string
  title: string
  folder: string
  createdAt: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface TabRuntime {
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  zoom: number
  /** pop-ups the blocker stopped in this tab's page, oldest first (the toolbar shows them while the tab is in front) */
  blockedPopups?: BlockedPopup[]
  /** the site those pop-ups could be allowed on (the tab's top page), empty when it is not a web site */
  popupSite?: string
  /** that site already has Pop-ups: Allow */
  popupSiteAllowed?: boolean
  /** the page plays audio or video (the row shows a speaker) */
  audible?: boolean
  /** the person muted this tab */
  muted?: boolean
  /** the camera, microphone or screen was handed to this page visit (any frame of it); see CaptureState */
  capturing?: CaptureState
}

/**
 * capture devices handed to a tab's page since its main frame last loaded, as the main process granted them. The mark
 * stays until the page is left or reloaded, the tab closes, its page crashes, or the person stops it; what the page
 * reports about its own tracks can only make it quieter (live false), never remove it.
 */
export interface CaptureState {
  camera: boolean
  microphone: boolean
  screen: boolean
  /** false: the page says it let go of every device (shown as "allowed on this page" rather than "in use") */
  live: boolean
  /** hosts of embedded frames of another site that were given a device */
  frames: string[]
}

/** a pop-up the blocker stopped: the toolbar's blocked pop-ups menu can open it once */
export interface BlockedPopup {
  id: string
  /** where the pop-up would go */
  url: string
}

export type OverlayState =
  | { kind: 'commandbar'; mode: 'new' | 'current' | 'tabs'; query: string; seq: number }
  /** waiting: the tab went to another page, or the page to other content, which is not searched yet, so there is no count. stoppedAt: the last Replace
   *  stopped before the end, after so many */
  | { kind: 'find'; query: string; active: number; matches: number; seq: number; replace?: boolean; waiting?: boolean; stoppedAt?: number }
  | { kind: 'spaceEdit'; spaceId: string; seq: number }
  /** byToolbar: opened by a click in the toolbar, where the pointer is then, not over the sidebar */
  | { kind: 'sidebar'; seq: number; byToolbar?: boolean }
  | { kind: 'toast'; message: string; wide?: boolean; seq: number }
  | DialogOverlay
  // round 2a
  | { kind: 'splitDrop'; seq: number; edge?: SplitEdge | null; baseId?: string | null }
  // round 3a: popovers anchored to the URL row
  | { kind: 'siteSettings'; seq: number }
  | { kind: 'stylePanel'; seq: number }
  // the blocked pop-ups menu of one tab, opened from its toolbar indicator
  | { kind: 'popupMenu'; itemId: string; seq: number }
  // round 8: a site asks for a permission (answered with permission.respond)
  | PermissionOverlay
  // the arrow at a pane's edge while a two-finger swipe could go back or forward; progress updates arrive as
  // 'swipe' events so a swipe does not resend the whole state
  | { kind: 'swipe'; seq: number; pane: number; dir: 'back' | 'forward'; progress: number; armed: boolean }

/** the permission prompt: which site asks for what */
export interface PermissionOverlay {
  kind: 'permission'
  promptId: string
  origin: string
  host: string
  /** the first permission asked for (a camera and microphone request lists both in permissions) */
  permission: SitePermission
  permissions: SitePermission[]
  /** the request comes from a private window: the answer is not remembered after the window closes */
  incognito: boolean
  /** a screen sharing request: what the page may share (the prompt is a picker) */
  sources?: ScreenSource[]
  /** a screen sharing request also asked for audio (shared with a tab) */
  audio?: boolean
  /**
   * an extension asks (the debugger API): the answer is kept with the extension, revocable in Extensions; asks: the
   * optional permissions and sites of a permissions.request (permission is then EXTENSION_PERMISSIONS_PROMPT)
   */
  extension?: { id: string; name: string; iconDataUrl?: string; asks?: string[] }
  /** an app link: the name of the app it opens */
  app?: string
  /** a frame of another site asks: the page it is embedded in, its host or a file's name (origin is the frame's) */
  embeddedIn?: string
  /** embeddedIn: the answer is kept until swyr quits, for this visit of the page only (a page with no site), or not at all */
  lasts?: 'session' | 'page' | 'once'
  /** a local file asks (host is its name): the answer holds for this visit of this file only */
  file?: string
  seq: number
}

/** an edge of the content area a tab can be dropped on to split */
export type SplitEdge = 'left' | 'right' | 'top' | 'bottom'

export interface WindowRuntime {
  id: number
  activeSpaceId: string
  activeItemId: string | null
  sidebarVisible: boolean
  bounds: Rect
  /** loaded tab ids for this window, most recent first (the warm cache) */
  loaded: string[]
  tabs: Record<string, TabRuntime>
  overlay: OverlayState | null
  renamingItemId: string | null
  fullscreen: boolean
  // round 2a
  kind?: 'main'
  /** 0-based index of the focused pane of the active split (0 when no split is active) */
  focusedPane: number
  /** bounds of every visible pane, in window coordinates */
  paneRects: Rect[]
  /** the gaps between panes (where the shell draws draggable dividers) */
  dividers: SplitDivider[]
  media: MediaRuntime | null
}

// round 2a
export interface SplitDivider {
  /** divider i sits between pane i and pane i + 1 */
  index: number
  rect: Rect
  layout: 'horizontal' | 'vertical'
}

// round 2a
export interface MediaRuntime {
  itemId: string
  title: string
  playing: boolean
}

/** what the main process sends to a shell or overlay renderer */
export interface ViewState {
  state: PersistedState
  window: WindowRuntime
  systemDark: boolean
  /** which secrets are set (the values stay in the main process, see src/main/secrets/Secrets.ts) */
  secrets?: { githubToken: boolean }
}

/** what the test hook returns */
export interface TestState extends PersistedState {
  windows: Array<WindowRuntime & { kind: 'main' }>
}

export interface ShellEvent {
  type: 'focusUrl' | 'rename' | 'swipe'
  itemId?: string
  /** swipe: how far towards the threshold (0 to 1), past it, and how it ended */
  progress?: number
  armed?: boolean
  done?: 'commit' | 'cancel'
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type OverlayInput = DistributiveOmit<OverlayState, 'seq'>

// round 2b: sidebar, folders, archive, library, space editor
export type DialogKind = 'rename' | 'confirmDeleteSpace' | 'confirmClearArchive' | 'liveFolder' | 'httpAuth' | 'jsDialog' | 'pageHung' | 'clearBrowsingData' // round 3b: liveFolder

/** a modal dialog drawn by the overlay view (src/renderer/overlay/dialogs); httpAuth is a page's own question */
export interface DialogOverlay {
  kind: 'dialog'
  dialog: DialogKind
  itemId?: string
  spaceId?: string
  /** httpAuth: the request being answered (auth.respond) */
  promptId?: string
  /** httpAuth: who asks */
  host?: string
  realm?: string
  /** httpAuth: a proxy asks, not the site */
  proxy?: boolean
  /** jsDialog: the page's alert, confirm or prompt (page.dialogRespond), its message and a prompt's default text */
  jsKind?: 'alert' | 'confirm' | 'prompt'
  message?: string
  defaultText?: string
  /** jsDialog: asked by a frame of another site inside the page ("An embedded page at <host> says") */
  embedded?: boolean
  /** jsDialog: the page asked before: offer "Don't let this page show more dialogs" (page.dialogRespond suppress) */
  offerSuppress?: boolean
  seq: number
}

export interface FolderNewPayload {
  name?: string
  section?: 'pinned'
  parentId?: string | null
  spaceId?: string
  /** item ids to move into the new folder */
  itemIds?: string[]
  /** start an inline rename in the sidebar */
  rename?: boolean
}

export interface TabMovePayload {
  itemId: string
  section: Section
  parentId?: string | null
  index?: number
  spaceId?: string
}

export interface SpaceEditPayload {
  id: string
  name?: string
  icon?: string
  theme?: Partial<SpaceTheme>
  profileId?: string
}

/** one entry of a native menu built by the renderer (command: menu.popup) */
export interface MenuEntry {
  label?: string
  type?: 'separator' | 'normal' | 'checkbox'
  command?: string
  payload?: unknown
  enabled?: boolean
  checked?: boolean
  submenu?: MenuEntry[]
}

export type LibrarySection = 'archive' | 'bookmarks' | 'spaces' | 'downloads' | 'notes' | 'canvases' | 'styles' | 'media'
// round 2c: platform layer (extensions, ad blocker, downloads, link rules, profiles, importer).
// Interface merging keeps these additive; nothing above is renamed.

export interface LinkRule {
  /** stable id for linkRules.remove */
  id: string
}

export interface Profile {
  /** private window profile: non-persisted partition, never written to state.json */
  incognito?: boolean
}

export interface Space {
  /** the space of a private window, removed when that window closes */
  incognito?: boolean
  /**
   * the space's own id in the sidebar file it was imported from, or the key swyr made for a space without one
   * (import/ArcImport.ts parseSidebar): another import of the file finds it by this
   */
  importId?: string
  /** the importId of imported folders deleted in the profile this space had then, newest last; the next import reads it (applyImport) */
  removedFolders?: string[]
}

export interface ExtensionSetting {
  id: string
  /** unpacked extensions load from here; store installs live under userData/extensions/<profileId> */
  path?: string
  enabled: boolean
  profileId: string
  source?: 'unpacked' | 'store'
  /** the version last loaded (runtime.onInstalled reason "update" when another one loads, also after a restart) */
  version?: string
}

export interface Settings {
  extensions?: ExtensionSetting[]
  /** hostnames where the ad blocker is off */
  adblockAllow?: string[]
  /** where downloads are saved; defaults to ~/Downloads */
  downloadDirectory?: string
  /** ask where to save each download (the save panel opens for every one) */
  askDownloadLocation?: boolean
  /** swyr was seen as the default browser; losing that later shows the "make default again" row */
  wasDefaultBrowser?: boolean
  /** a custom search engine's suggestions address (OpenSearch JSON, %s for the words); used only for custom engines */
  searchSuggest?: string
}

export interface ExtensionRuntime {
  id: string
  name: string
  version: string
  enabled: boolean
  profileId: string
  actionTitle?: string
  iconDataUrl?: string
  hasAction?: boolean
  description?: string
  source?: 'unpacked' | 'store'
  /** the extension has an options page (extensions.openOptions) */
  hasOptions?: boolean
  /** a store update asks for more than the version the person installed: off until approved, with what it adds */
  needsApproval?: string[]
  /** the extension disabled its toolbar button for every tab (action.disable); a tab of its own may still enable it */
  actionDisabled?: boolean
}

export type DownloadStateName = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

export interface DownloadEntry {
  id: string
  filename: string
  url: string
  path: string
  state: DownloadStateName
  receivedBytes: number
  totalBytes: number
  startedAt: number
  /** round 8: a file that runs code when opened (dmg, pkg, app, sh, command, js, jar...): the panel warns */
  dangerous?: boolean
  /** started in a private window: listed only in private windows of that profile, never saved, gone when it closes */
  incognito?: boolean
  /** the profile whose session started the download */
  profileId?: string
  /** started from Save Link As: the person was asked where to save it */
  saveAs?: boolean
  /** failed or cancelled, and its source cannot be asked again (a data: or blob: address): no Retry */
  noRetry?: boolean
  /** saved, but the disk refused the mark that makes macOS check a downloaded file: the panel warns, opening asks */
  unmarked?: boolean
  /** the window whose page started it, or where Retry was clicked since: it shows the notice; none for an extension's download */
  windowId?: number
  /** its save panel was not answered with a path: unless it failed, the notice, the ring and the dot leave it out */
  asking?: boolean
  /** when it ended (ms); none while it is under way */
  endedAt?: number
  /** it ended, and no downloads panel has listed it since */
  unseen?: boolean
  /** something else had the name it was to get, this one, so it was saved under the name in filename */
  taken?: string
  /** the folder accepted for it, inside the downloads folder, that could not be used: it was saved in the downloads folder itself */
  badFolder?: string
  /** a file that was moved out of its way and could not get its name back: that name, and where the file is now */
  moved?: { from: string; to: string }
  /** under way still, but its file is in its place and is being marked: Cancel does nothing any more */
  inPlace?: boolean
  /** failed as its finished file could not be put in its place: the folder and name the file has instead */
  kept?: string
  /** finished, and the last look at its path (as a list was opened, or by a click) found nothing there, or a later download's file */
  lost?: 'gone' | 'replaced'
}

export interface AdblockStats {
  blocked: number
  /** blocked requests on what a tab's page shows, by sidebar item id: the page of the window the state is for */
  perTab: Record<string, number>
}

/** runtime-only platform state; pushed to the shell as a { type: 'platform' } event */
export interface PlatformRuntime {
  extensions: ExtensionRuntime[]
  downloads: DownloadEntry[]
  adblockStats: AdblockStats
  /** window ids whose downloads panel is open */
  downloadsPanel: number[]
  defaultBrowser: boolean
  adblockLists: 'bundled' | 'full'
  downloadDirectory: string
  /** round 7: in-app updates from GitHub Releases */
  update: UpdateRuntime
  /** a network sign-in page was found (the sidebar offers to open it in a tab); null when the network is open */
  captivePortal?: CaptivePortalRuntime | null
  /**
   * profiles whose built-in request blocker failed to start ('failed': no network blocking there until a retry) or
   * is starting again after that ('retrying'), by profile id; profiles that are fine are not listed
   */
  requestBlocking?: Record<string, RequestBlockingState>
  /** swyr starts when the person logs in to the Mac (Settings switch; macOS keeps the truth) */
  openAtLogin?: boolean
  /** swyr was the default browser and another app took it: the sidebar offers it back until fixed or dismissed */
  defaultBrowserLost?: boolean
}

/** the built-in request blocker of a profile that is not running normally */
export type RequestBlockingState = 'failed' | 'retrying'

/** local: a build installed by hand (electron-builder --dir), with no update feed; it never checks */
export type UpdateStatus = 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'upToDate' | 'local'

/** round 7: the updater's runtime state (src/main/updates/Updater.ts) */
export interface UpdateRuntime {
  status: UpdateStatus
  /** the version on offer (available, downloading, ready) */
  version?: string
  /** download progress, 0 to 100 */
  percent?: number
  error?: string
  /** epoch ms of the last check: stamped when a check starts and again when it finishes (failed checks too) */
  checkedAt?: number
  /** the running version */
  current: string
}

export interface ImportSummary {
  spaces: number
  folders: number
  pinned: number
  today: number
  favorites: number
  /** tabs left out because their saved address cannot be opened or their folders are nested too deep (absent when none were) */
  skipped?: number
}

export interface TestState {
  extensions?: ExtensionRuntime[]
  downloads?: DownloadEntry[]
  adblockStats?: AdblockStats
  update?: UpdateRuntime
}

// round 3a: Styles, Site Settings, Reader, History, capture.

/** the permission prompt of an extension's permissions.request (its extension.asks lists what it asks for) */
export const EXTENSION_PERMISSIONS_PROMPT = 'extensionPermissions'

export type SitePermission =
  | 'camera'
  | 'microphone'
  | 'notifications'
  | 'location'
  | 'clipboard'
  // round 8: every permission a site can ask for prompts in the overlay
  | 'midi'
  | 'pointerLock'
  | 'keyboardLock'
  | 'idleDetection'
  | 'windowManagement'
  | 'localFonts'
  | 'localNetwork'
  // a site may open pop-ups without a click first (set from the blocked pop-ups menu)
  | 'popups'
  // screen, window or tab sharing (getDisplayMedia): every request still shows the picker; Block stops asking
  | 'screen'
  // an extension attaches the debugger API to a tab (asked once per extension, kept with the extension's settings)
  | 'debugger'
  // a page opens another app by the app's own link scheme (a sign-in app's "open the app" step): the prompt only;
  // the answer is kept per site and per scheme in settings.appLinks
  | 'apps'
export type PermissionDecision = 'allow' | 'deny'

/** Secure DNS (DNS over HTTPS): off, Chromium's automatic upgrade, a named provider only, or a custom template only */
export type SecureDnsChoice = 'off' | 'automatic' | 'cloudflare' | 'google' | 'quad9' | 'custom'

export interface Settings {
  /** decisions per origin, recorded when pages ask (Site Settings lists and revokes them) */
  sitePermissions?: Record<string, Partial<Record<SitePermission, PermissionDecision>>>
  /** app links: the answer per origin and per link scheme (Site Settings lists and resets each pair) */
  appLinks?: Record<string, Record<string, PermissionDecision>>
  /** Secure DNS; unset is Chromium's default (automatic) */
  secureDns?: SecureDnsChoice
  /** the DNS-over-HTTPS server template used when secureDns is 'custom' (https only) */
  secureDnsTemplate?: string
  /** HTTPS-first: http:// addresses are tried over HTTPS first (network/HttpsFirst.ts); unset is on */
  httpsFirst?: boolean
  /** send Do Not Track (DNT: 1 and navigator.doNotTrack) with every request; Global Privacy Control is always sent */
  doNotTrack?: boolean
  /** other apps may read web pages through macOS accessibility, which slows every page (util/Accessibility.ts); unset is off */
  appsReadPages?: boolean
  /** the toolbar with the address stays above a page in full screen (View menu); unset is off */
  addressBarInFullScreen?: boolean
  /** spaces are offered (switcher, menus, commands, shortcuts); off or unset, there is one profile and swyr shows its one space (shared/ops.ts settleSpaces, onlySpace) */
  spacesEnabled?: boolean
}

/** something a page may share through getDisplayMedia: a screen or window (desktopCapturer id) or a tab */
export interface ScreenSource {
  /** desktopCapturer id ("screen:...", "window:...") or "tab:<webContents id>" */
  id: string
  kind: 'screen' | 'window' | 'tab'
  name: string
  /** a small PNG data URL, when one could be made */
  thumbnail?: string
}

/** a network sign-in page (captive portal) that stands between swyr and the internet */
export interface CaptivePortalRuntime {
  /** where to sign in: the address the check was sent to, or where it was redirected */
  url: string
  /** epoch ms of the check that found it */
  detectedAt: number
}

export interface TabRuntime {
  /** the tab shows the Reader view of its page */
  reader?: boolean
}

export interface StyleSavePayload {
  id?: string
  hostPattern: string
  enabled?: boolean
  colors?: Style['colors']
  font?: string
  fontScale?: number
  css?: string
  js?: string
  hiddenSelectors?: string[]
}

export interface HistoryEntry {
  url: string
  title: string
  visitedAt: number
  visitCount: number
  profileId: string
  /** found only with a letter wrong or letters left out (shared/pageMatch.ts) */
  loose?: true
  /** (rows of the command bar) the site, '' for a file (main/history/rank.ts siteOf) */
  site?: string
}

/** what siteSettings.info returns for the popover */
export interface SiteInfo {
  itemId: string | null
  url: string
  origin: string
  host: string
  title: string
  favicon: string | null
  /** the page is a web page (http, https or file) */
  web: boolean
  adblockEnabled: boolean
  /** ads allowed on this site (settings.adblockAllow) */
  adblockAllowed: boolean
  blockedCount: number
  /** what was blocked on this page, by host (most first), with each address */
  blocked?: { host: string; count: number; urls: string[] }[]
  /** the person passed a certificate error for this host (until swyr quits) */
  certificateException?: boolean
  /** this profile's request blocker failed to start, or is starting again (absent when it runs) */
  requestBlocking?: RequestBlockingState
  styles: Style[]
  zoom: number
  permissions: Partial<Record<SitePermission, PermissionDecision>>
  /** the app link schemes this site was allowed or blocked to open */
  appLinks: { scheme: string; decision: PermissionDecision }[]
  /** answers given for a frame of one site on a page of another, where this site is either of them (names as shown) */
  frames: { site: string; page: string; siteName: string; pageName: string; permission?: SitePermission; scheme?: string; decision: PermissionDecision }[]
  extensions: { id: string; name: string; iconDataUrl?: string }[]
}

// round 3b: notes, canvases, live folders, library sections
export type DocumentKind = 'note' | 'canvas'

export interface NoteDocument {
  id: string
  kind: 'note'
  title: string
  markdown: string
  updatedAt: number
}

/** the longest text a note is saved with, in characters: its images are in the text, about 15 MB of them */
export const NOTE_MAX_CHARS = 20_000_000

/** a canvas board: Excalidraw elements, a small subset of its appState, and its binary files (images) */
export interface CanvasDocument {
  id: string
  kind: 'canvas'
  title: string
  elements: Record<string, unknown>[]
  appState: Record<string, unknown>
  files: Record<string, unknown>
  updatedAt: number
}

export type SwyrDocument = NoteDocument | CanvasDocument

/** one row of the Library's Notes or Canvases list */
export interface DocumentSummary {
  id: string
  kind: DocumentKind
  title: string
  updatedAt: number
  /** sidebar items that open this document */
  itemIds: string[]
  spaceIds: string[]
  /** a short preview: the first text of a note, or the element count of a canvas */
  preview: string
  /** canvases: a PNG data URL of the board, exported by the canvas page when it saves */
  thumbnail?: string | null
  /** its file is there and could not be read: no time, preview or thumbnail of it */
  unreadable?: true
}

export type LiveFolderSource = 'github-prs' | 'github-issues' | 'rss' | 'test'

export interface LiveFolderConfig {
  /** GitHub search query, e.g. "is:pr is:open author:@me" */
  query?: string
  /** RSS or Atom feed URL */
  url?: string
  /** test source only: path of a JSON file with [{ title, url }] */
  fixture?: string
}

export interface LiveFolderInfo {
  source: LiveFolderSource
  sourceConfig: LiveFolderConfig
  lastRefreshedAt?: number
  /** message of the last failed refresh, cleared on success */
  error?: string | null
}

export interface Item {
  /** liveFolder items: where the folder fills itself from */
  live?: LiveFolderInfo
}


/** one tab with media, for the Library's Media section */
export interface MediaEntry {
  itemId: string
  windowId: number
  title: string
  url: string
  favicon: string | null
  playing: boolean
}

// round 3c: onboarding, window bounds, private windows, the shortcut table
export interface Settings {
  /** first-run onboarding finished (swyr://onboarding opens until it is) */
  onboarded?: boolean
  /** bounds of the last moved or resized main window, restored on launch */
  windowBounds?: Rect
  /** every open main window (not private or blank ones), front to back: each comes back at launch with its own bounds, space and tab, in this order */
  windows?: SavedWindow[]
}

export interface SavedWindow {
  /** the window's own key, which its Today items carry; none in a file of a version before windows had their own tabs */
  key?: string
  /** its place and size outside full screen, and not zoomed */
  bounds: Rect
  spaceId: string
  activeItemId?: string
  /** the window was in full screen itself (not for a page's own full screen) */
  fullscreen?: true
  /** the window was zoomed (maximized) */
  maximized?: true
}

export interface WindowRuntime {
  /** a private window: in-memory partition, its own space, no history */
  incognito?: boolean
}

/** one row of shortcuts.list */
export interface ShortcutEntry {
  id: string
  command: string
  accelerator: string
  /** the built-in accelerator (accelerator differs when the user changed it) */
  default: string
  payload?: unknown
  title: string
  overridden: boolean
}

export interface OnboardingCompletePayload {
  /** web apps picked on the Defaults step; each becomes a Favorite */
  favorites?: { url: string; title: string }[]
  themeColors?: string[]
  adblock?: boolean
  archiveAfter?: ArchiveAfter
}

// round 5: blank windows (no spaces) and Link Rules by source app

export interface Item {
  /** a Today tab owned by a blank window (Ctrl+Cmd+N); only that window lists it, and it goes when the window closes */
  blankWindow?: number
  /**
   * the regular window a Today item belongs to (WindowRuntime.windowKey): only that window lists it. Pinned items and
   * favorites have none (every window lists them), nor have a private window's items
   */
  windowKey?: string
  /** the tab's or folder's own id in the sidebar file it was imported from (see Space.importId) */
  importId?: string
}

export interface WindowRuntime {
  /** a blank window: no space switcher, no Favorites or Pinned, a neutral theme and its own Today list */
  blank?: boolean
  /** a regular window's own key, kept across restarts: its Today list is the items with it */
  windowKey?: string
}

export interface LinkRule {
  /**
   * match links by the app they came from (name or bundle id, case-insensitive substring); macOS does not say who sent
   * a link, so swyr records the frontmost app at the moment the link arrives
   */
  sourceApp?: string
}

// extension API support: the side panel API, the debugger API and tab groups

export interface ExtensionSetting {
  /** the extension's first debugger API attach was answered: allow attaches without asking again, deny refuses */
  debugger?: 'allow' | 'deny'
  /**
   * a store update that asks for more than the installed version: held (off) until the person approves it. With
   * UNREAD_PERMISSIONS in it, the saved list could not be read in full
   */
  needsApproval?: string[]
  /** optional permissions and sites the person granted through permissions.request (gone with the extension) */
  granted?: { permissions: string[]; origins: string[] }
}

/** stands in ExtensionSetting.needsApproval for what could not be read there (main/state/savedSettings.ts) */
export const UNREAD_PERMISSIONS = 'permissions that could not be read'

export interface ExtensionRuntime {
  /** the remembered debugger API answer (ExtensionSetting.debugger) */
  debugger?: 'allow' | 'deny'
}

export interface Settings {
  /** width of an extension's side panel, shared by every window */
  sidePanelWidth?: number
}

/** the extension side panel shown in a window, docked at the right of the content area */
export interface SidePanelRuntime {
  extensionId: string
  title: string
  iconDataUrl?: string
  /** the whole panel card (the shell draws its header); window coordinates */
  frame: Rect
  /** the gap between the page and the panel, where the shell draws the resize handle */
  divider: Rect
}

export interface WindowRuntime {
  sidePanel?: SidePanelRuntime | null
}

export interface TabRuntime {
  /** names of the extensions whose debugger API is attached to this tab (the toolbar shows it) */
  debuggedBy?: string[]
  /** the page in front was loaded past a certificate error (the person chose Proceed): the URL row says Not secure */
  certException?: boolean
  /** the extension tab group this tab is in */
  group?: { id: number; title: string; color: string }
  /**
   * extension toolbar buttons set for this tab alone (action.enable / disable and setIcon with a tabId), by extension
   * id: they win over the extension's global state while the tab is in front
   */
  extensionActions?: Record<string, { enabled?: boolean; iconDataUrl?: string }>
}
