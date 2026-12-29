// Ad and tracker blocking with @ghostery/adblocker-electron (MPL-2.0, see THIRD_PARTY_LICENSES.md).
// A small bundled list is active immediately; the prebuilt EasyList + EasyPrivacy engine replaces it once
// fetched (cached under userData/adblock). Blocking is per session, with a per-site allow list.
import { app, net, webContents, webFrameMain, type Session, type WebContents, type WebFrameMain } from 'electron'
import { handleEvent, on, onSync } from '../security/IpcGuard'
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../util/atomicWrite'
import { createRequire } from 'node:module'
import { adsAndTrackingLists, ElectronBlocker, fetchLists as fetchTexts, fetchResources, fromElectronDetails } from '@ghostery/adblocker-electron'
import { parse } from 'tldts-experimental'
import { BUNDLED_FILTERS } from './bundled'
import { buildEngine } from './buildEngine'
import { frameStyleScript, scopedScriptlet } from './scriptlets'
import { newRules } from './newRules'
import { RequestExtension, type ExtRequest, type RequestHandlers, type RequestState } from './requestExtension'
import { chromeClientHintHeaders, releaseClientHintHook } from '../profiles/ChromeIdentity'
import { httpsFirstAnswered, httpsFirstRequest } from '../network/HttpsFirst'
import { onNetworkBack } from '../network/Network'
import { privacyHeaderList } from '../privacy/PrivacySignals'

const DEBUG = process.env.SWYR_DEBUG === '1'
/** how many blocked addresses Site Settings can list for one page */
const BLOCKED_LIST_LIMIT = 500
/** the cached lists are due to be fetched again once they are a week old */
const LIST_MAX_AGE_MS = 7 * 24 * 3600 * 1000
/** how long after launch a refresh starts, so it never competes with the first page loads */
const REFRESH_DELAY_MS = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_ADBLOCK_REFRESH_MS) > 0 ? Number(process.env.SWYR_ADBLOCK_REFRESH_MS) : 120000
/** while the browser runs, how often it looks whether the lists are missing or due (a test run may look more often) */
const LIST_CHECK_MS = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_ADBLOCK_CHECK_MS) > 0 ? Number(process.env.SWYR_ADBLOCK_CHECK_MS) : 3600 * 1000
/** a refresh is started again at the earliest this long after the last one: a day */
const REFRESH_GAP_MS = 24 * LIST_CHECK_MS
/** a file of the lists that has not come whole after this long, all tries for it together, counts as failed */
const FILE_LIMIT_MS = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_ADBLOCK_FILE_MS) > 0 ? Number(process.env.SWYR_ADBLOCK_FILE_MS) : 60_000
/** how long until a file that failed is asked for again */
const FILE_RETRY_MS = process.env.SWYR_TEST === '1' && Number(process.env.SWYR_ADBLOCK_RETRY_MS) > 0 ? Number(process.env.SWYR_ADBLOCK_RETRY_MS) : 500
/** test runs only: a filter list file in place of the bundled and downloaded lists */
const TEST_FILTERS = (() => {
  const file = process.env.SWYR_TEST === '1' ? process.env.SWYR_ADBLOCK_FILTERS : undefined
  if (!file) return undefined
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
})()
/**
 * test runs only: a resources file (scriptlets and redirect bodies, the blocker's JSON form) for the test filter list.
 * Outside test mode (SWYR_TEST=1) the variable is ignored.
 */
const TEST_RESOURCES = (() => {
  const file = process.env.SWYR_TEST === '1' && TEST_FILTERS !== undefined ? process.env.SWYR_ADBLOCK_RESOURCES : undefined
  if (!file) return undefined
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
})()
const CSP_HEADER = 'content-security-policy'
/** how long the answer whether a worker's site is shown by allowed pages only is kept at most (see workerPage) */
const WORKER_PAGE_MS = 1000
const COSMETIC_CHANNELS = ['@ghostery/adblocker/inject-cosmetic-filters', '@ghostery/adblocker/is-mutation-observer-enabled'] as const
/** the longest address the calls for hiding rules and for early scriptlets take */
const URL_LIMIT = 8192
/** the page's scriptlets, asked for synchronously by the page script before the page's own scripts run (preload/adblockEarly.ts) */
export const EARLY_SCRIPTLETS_CHANNEL = 'swyr:adblock-early-scriptlets'
/** the page script's report of the early scriptlets it was given that failed (the later answer skips the others) */
export const EARLY_DONE_CHANNEL = 'swyr:adblock-early-done'
/** a frame's identity across messages: its renderer process and routing id */
const frameKey = (f: { processId: number; routingId: number }): string => `${f.processId}:${f.routingId}`

export interface AdblockHost {
  enabled(): boolean
  /** the sites ads are allowed on in a session: the same array until they change */
  allowList(ses: Session): string[]
  /** whether a webContents is the page of a tab in some window */
  isTab(webContentsId: number): boolean
  changed(): void
}

export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase().replace(/^www\./, '')
  return allow.some((a) => {
    const p = a.toLowerCase().trim().replace(/^www\./, '')
    return p !== '' && (h === p || h.endsWith('.' + p))
  })
}

const MEDIA_HOSTS = /(^|\.)(googlevideo\.com|ytimg\.com|ggpht\.com)$/i
const YOUTUBE_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i

/**
 * the site a host belongs to, to tell a site's own media from a third party's: the name under its public suffix (a
 * shared one like co.uk or a hosting service's included), or the host itself when it has none (an IP address)
 */
function siteOf(host: string): string {
  return parse(host, { allowPrivateDomains: true }).domain ?? host.toLowerCase()
}

/**
 * requests the blocker never touches, whatever the lists say: YouTube's video and image CDNs, YouTube's own
 * player, API and playback reporting on YouTube pages (blocking those stalls or blacks out the player), and
 * media a site serves from its own domain
 */
export function neverBlock(url: string, pageUrl: string | undefined, resourceType?: string): boolean {
  const host = hostOfUrl(url)
  if (!host) return false
  if (MEDIA_HOSTS.test(host)) return true
  const page = hostOfUrl(pageUrl)
  if (YOUTUBE_HOSTS.test(host) && YOUTUBE_HOSTS.test(page)) return true
  return resourceType === 'media' && Boolean(page) && siteOf(host) === siteOf(page)
}

function hostOfUrl(url: string | undefined): string {
  if (!url) return ''
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

/**
 * ms from now `signal` aborts, and what `within` waits for then fails, whether or not it listens to the signal; not
 * after `lift`
 */
function timeLimit(ms: number): { signal: AbortSignal; within: <T>(p: Promise<T>) => Promise<T>; lift: () => void } {
  const stop = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('no whole answer in time'))
      stop.abort()
    }, ms)
    timer.unref()
  })
  late.catch(() => undefined)
  return { signal: stop.signal, within: (p) => Promise.race([p, late]), lift: () => clearTimeout(timer) }
}

/** a server answered for a file of the lists, but not with that file */
class BadAnswer extends Error {}

/** the server answered each try for a file with status 404 or 410 */
class Gone extends BadAnswer {}

/**
 * why a body answered with status 200 is plainly not a file of the lists, or undefined. A list is refused when it is
 * blank or starts as a page does, with a tag; one rule or a few comments are enough. The resources file has to be read
 * by the blocker's own parser and hold a scriptlet or a redirect.
 */
function notAFile(body: string, resources: boolean): string | undefined {
  const start = body.trimStart()
  if (!start) return 'an empty body'
  if (!resources) return /^<[!?a-z]/i.test(start) ? 'a page' : undefined
  try {
    const engine = ElectronBlocker.empty()
    engine.updateResources(body, 'check')
    return engine.resources.scriptlets.length || engine.resources.resources.length ? undefined : 'no scriptlet and no redirect'
  } catch {
    return 'no resources file'
  }
}

/** the fields of a request the blocker reads, in Electron's session.webRequest shape */
interface BlockDetails {
  id: number
  url: string
  method?: string
  /** the request has a body (a profile session's requests); a session hook's have uploadData instead */
  hasBody?: boolean
  uploadData?: Electron.UploadData[]
  resourceType: string
  referrer: string
  webContentsId?: number
  /** the origin of the document that asks, as the engine knows it ("null" for an opaque one), not one the page sends */
  initiatorOrigin?: string
  /** the frame that asks (a session hook's requests) */
  frame?: WebFrameMain | null
  /** the frame that asks is a tab's top one (a profile session's requests) */
  inTop?: boolean
}

/** Chrome's webRequest resource types in Electron's spelling (the rest are spelled the same) */
const ELECTRON_TYPES: Record<string, string> = { main_frame: 'mainFrame', sub_frame: 'subFrame', xmlhttprequest: 'xhr', csp_report: 'cspReport', websocket: 'webSocket' }

export function electronDetails(d: ExtRequest): BlockDetails {
  return {
    id: Number(d.requestId) || 0,
    url: d.url,
    method: d.method,
    hasBody: d.hasBody,
    resourceType: ELECTRON_TYPES[d.type] ?? d.type,
    // the document the request comes from: what Electron's referrer usually is, without the referrer policy's trimming
    referrer: d.documentUrl ?? d.initiator ?? '',
    webContentsId: d.tabId >= 0 ? d.tabId : undefined,
    initiatorOrigin: d.initiator,
    inTop: d.frameId === 0
  }
}

/** a request with a method and a body that send something (a form by POST; one with no fields has no body to lose) */
function sendsData(d: BlockDetails): boolean {
  return !/^(GET|HEAD)$/i.test(d.method ?? 'GET') && (d.hasBody ?? Boolean(d.uploadData?.some((u) => u.file || u.blobUUID || u.bytes?.length)))
}

/** whether a tab's top document asks; no when the engine does not say, as for a frame that is gone */
function fromTop(d: BlockDetails): boolean {
  if (d.inTop !== undefined) return d.inTop
  try {
    return Boolean(d.frame && !d.frame.detached && d.frame.parent === null)
  } catch {
    return false
  }
}

/** a webRequest tabId is the webContents id in Electron */
function tabContents(tabId: number): WebContents | undefined {
  if (tabId < 0) return undefined
  const wc = webContents.fromId(tabId)
  return wc && !wc.isDestroyed() ? wc : undefined
}

/** what was blocked on the document a page shows */
export interface BlockedRecord {
  count: number
  /** the addresses, the first BLOCKED_LIST_LIMIT (Site Settings lists them) */
  urls: string[]
}

export class Adblock {
  private engine: ElectronBlocker
  /** requests blocked since launch */
  blocked = 0
  /**
   * by webContents id, for the pages of tabs: a pinned tab or favorite has a page in each window that loaded it, each
   * with its own record
   */
  private readonly records = new Map<number, BlockedRecord>()
  /**
   * what was blocked since a load began in a page, by webContents id: the record of the document that comes. In a
   * private window the first requests of a new document can come here before its commit is told, and nothing says which
   * document a request is from, so until the commit each one counts on the page there is and on the one that may come
   */
  private readonly coming = new Map<number, BlockedRecord>()
  /**
   * the web address a load under way takes a page to, by webContents id, with redirects followed; none when the page goes
   * anywhere else (see pageOf)
   */
  private readonly heading = new Map<number, string>()
  /** by session and site of a worker: whether its requests may count as an allowed page's (see workerPage) */
  private workerSites = new WeakMap<Session, Map<string, { ok: boolean; at: number; allow: string[] }>>()
  lists: 'bundled' | 'full' = 'bundled'
  /** the lists are being read or fetched */
  private fetching = false
  /** the last lists made in this run lacked a file that is still to come: due, whatever the date of the cache says */
  private partial = false
  /** when the last refresh started */
  private refreshedAt = 0
  private refreshTimer: NodeJS.Timeout | null = null
  private readonly sessions = new Set<Session>()
  /** profile sessions whose built-in request listeners are in place */
  private readonly requestsReady = new WeakSet<Session>()
  private ipcReady = false
  private framesWatched = false
  private preloadPath: string | null = null
  private readonly requests: RequestExtension
  /**
   * the scriptlets a tab's top document was given before its own scripts ran (see earlyScriptlets): the frame, the
   * address, the scriptlets, and once the page reported, the ones that are not to run again. One record for each tab,
   * which goes with the tab
   */
  private readonly earlyScripts = new WeakMap<WebContents, { frame: string; url: string; given: string[]; ran: Set<string> }>()
  /**
   * the hiding rules the document a page shows got for its ids, classes and links. `doc` is the mark the page script made
   * up for its document, so a record can never be taken for one of another document, whatever was refused in between
   */
  private readonly ruled = new WeakMap<WebContents, { doc: string; rules: Set<string> }>()

  constructor(
    private readonly host: AdblockHost,
    private readonly cacheDir: string
  ) {
    app.on('web-contents-created', (_e, wc) => {
      const { id } = wc
      const forget = (): void => void (this.workerSites = new WeakMap())
      forget()
      wc.on('did-start-navigation', (d) => {
        forget()
        if (!d.isMainFrame || d.isSameDocument) return
        this.coming.set(id, { count: 0, urls: [] })
        this.headFor(id, d.url)
      })
      // a new document is there, or (did-fail-provisional-load) the error page of a failed load. A download, an answer
      // without a page and a stopped load send neither
      wc.on('did-frame-navigate', (_ev, _url, _code, _status, isMainFrame) => {
        forget()
        if (!isMainFrame) return
        this.heading.delete(id)
        this.startRecord(id)
      })
      wc.on('did-fail-provisional-load', (_ev, _code, _text, _url, isMainFrame) => {
        if (isMainFrame) this.startRecord(id)
      })
      // the load is over, also one that brought no new document
      wc.on('did-stop-loading', () => void this.heading.delete(id))
      wc.once('destroyed', () => {
        forget()
        this.heading.delete(id)
        this.coming.delete(id)
        if (this.records.delete(id)) this.host.changed()
      })
    })
    this.engine = ElectronBlocker.parse(TEST_FILTERS ?? BUNDLED_FILTERS)
    if (TEST_RESOURCES !== undefined) {
      try {
        this.engine.updateResources(TEST_RESOURCES, 'test')
      } catch (err) {
        console.warn('[swyr] ad blocker: test resources unreadable', (err as Error).message)
      }
    }
    this.requests = new RequestExtension(path.join(cacheDir, 'requests-extension'), this.requestHandlers(), () => this.host.changed())
    // the blocker's page script as built into out/preload (it asks main for nothing on built-in pages); the package's
    // own file only when the build has none
    const built = path.join(__dirname, '../preload/adblock.js')
    try {
      this.preloadPath = fs.existsSync(built) ? built : createRequire(__filename).resolve('@ghostery/adblocker-electron-preload')
    } catch {
      this.preloadPath = null
    }
  }

  /**
   * read the EasyList + EasyPrivacy engine from the cache, or fetch it. Without either swyr stays on the bundled list and
   * tries again when the network comes back and at each look (LIST_CHECK_MS); an old engine is fetched again then too.
   */
  async loadFullLists(): Promise<void> {
    if (TEST_FILTERS !== undefined) return
    setInterval(() => this.lookAtLists(), LIST_CHECK_MS).unref()
    onNetworkBack(() => this.lookAtLists())
    await this.firstLists()
  }

  private lookAtLists(): void {
    if (this.lists === 'bundled') void this.firstLists()
    else this.scheduleRefresh()
  }

  private readonly cachePath = (): string => path.join(this.cacheDir, 'engine-ads-tracking.bin')

  private async firstLists(): Promise<void> {
    if (this.fetching) return
    this.fetching = true
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true })
      // there are no better lists to keep: what comes is used, also when a list gets a bad answer
      this.engine = await this.fetchLists(async (p) => new Uint8Array(await fs.promises.readFile(p)), true)
      this.lists = 'full'
      this.host.changed()
      this.scheduleRefresh()
    } catch (err) {
      console.warn('[swyr] ad blocker: using the bundled list (prebuilt lists unavailable)', (err as Error).message)
    } finally {
      this.fetching = false
    }
  }

  /** one file of the lists from its server, tried up to four times within FILE_LIMIT_MS; fails when none of them brought it */
  private async download(url: string): Promise<string> {
    const limit = timeLimit(FILE_LIMIT_MS)
    let gone = 0
    try {
      for (let tries = 1; ; tries++) {
        try {
          const res = await limit.within(net.fetch(url, { signal: limit.signal }))
          if (res.status === 404 || res.status === 410) gone += 1
          if (!res.ok) throw new BadAnswer(`status ${res.status} for ${url}`)
          const body = await limit.within(res.text())
          const wrong = notAFile(body, url.endsWith('.json'))
          if (wrong) throw new BadAnswer(`${wrong} for ${url}`)
          return body
        } catch (err) {
          if (tries === 4 || limit.signal.aborted) throw gone === tries ? new Gone((err as Error).message) : err
          await new Promise((r) => setTimeout(r, FILE_RETRY_MS))
        }
      }
    } finally {
      limit.lift()
    }
  }

  /**
   * the cached engine, or one made from the lists and written to the cache. A copy of each file that comes is kept beside
   * the cache, and stands in when a later fetch does not bring that file; the cache is then marked as due for a refresh.
   * For a file that is gone from its server and has no copy, a refresh takes the bundled list, or the scriptlets in hand.
   * After another failure of a file without a copy the refresh fails and the lists in hand stay; it can also fail when no
   * list came. On the first fetch (`first`) there is no readable cache to keep: the bundled list stands in for a list
   * that got a bad answer, as long as there is another, and any other file without a copy makes the fetch fail. The
   * bundled list is then written as that list's copy, so a refresh can go on while the list still fails.
   */
  private async fetchLists(read: (p: string) => Promise<Uint8Array>, first: boolean): Promise<ElectronBlocker> {
    try {
      return ElectronBlocker.deserialize(await read(this.cachePath()))
    } catch {
      // no cache, a damaged one or one of another version of the package: made again from the lists
    }
    /** files that came, lists among them, files something stands in for, and lists the bundled one stands in for */
    let came = 0
    let listsCame = 0
    let missing = 0
    let bundled = 0
    /** lists that are not the bundled one */
    let lists = 0
    const text = async (url: string): Promise<string> => {
      const resources = url.endsWith('.json')
      const copy = path.join(this.cacheDir, 'lists', path.basename(url))
      const keep = async (all: string): Promise<void> => {
        try {
          await fs.promises.mkdir(path.dirname(copy), { recursive: true })
          await writeFileAtomic(copy, all)
        } catch (err) {
          console.warn('[swyr] ad blocker: a copy of a list could not be written', (err as Error).message)
        }
      }
      let all: string
      try {
        all = await this.download(url)
        came += 1
        if (!resources) listsCame += 1
        await keep(all)
      } catch (err) {
        const kept = await fs.promises.readFile(copy, 'utf8').catch(() => undefined)
        if (kept === undefined && (first ? resources || !(err instanceof BadAnswer) : !(err instanceof Gone))) throw err
        console.warn('[swyr] ad blocker: a file of the lists did not come; what is in hand is used', (err as Error).message)
        missing += 1
        all = kept ?? (resources ? this.resourcesInHand() : BUNDLED_FILTERS)
        // a list here: the resources file without a copy has failed the first fetch above
        if (first && kept === undefined) await keep(all)
      }
      if (!resources && all === BUNDLED_FILTERS) bundled += 1
      else if (!resources) lists += 1
      return all
    }
    // the tries and the time limit are download's, so the package's own tries have nothing to do
    const fetchImpl = (async (url: string) => ({ text: () => text(url) })) as unknown as typeof fetch
    const [texts, resources] = await Promise.all([fetchTexts(fetchImpl, adsAndTrackingLists), fetchResources(fetchImpl)])
    if (first ? !lists : !came || (bundled && !listsCame)) throw new Error('no list came')
    const { engine, bytes } = await buildEngine(texts, resources)
    // before the writes, which can fail
    if (missing) this.partial = true
    try {
      // never a half-written list on disk: an interrupted write would be read as the cache at the next launch
      await writeFileAtomic(this.cachePath(), bytes)
      if (missing) await fs.promises.utimes(this.cachePath(), new Date(), new Date(0))
      else this.partial = false
    } catch (err) {
      // a refresh fails; on the first fetch the new engine is used all the same
      if (!first) throw err
      console.warn('[swyr] ad blocker: the lists could not be written to the cache', (err as Error).message)
    }
    return engine
  }

  /** the scriptlets and redirects of the engine in hand, in the form of the resources file */
  private resourcesInHand(): string {
    const { resources, scriptlets } = this.engine.resources
    return JSON.stringify({ redirects: resources, scriptlets })
  }

  private listAge(): number {
    try {
      return Date.now() - fs.statSync(this.cachePath()).mtimeMs
    } catch {
      return 0
    }
  }

  /** a cached engine older than LIST_MAX_AGE_MS, or a partial one, is fetched again in the background a while later */
  private scheduleRefresh(): void {
    if (this.refreshTimer || Date.now() - this.refreshedAt < REFRESH_GAP_MS || (!this.partial && this.listAge() < LIST_MAX_AGE_MS)) return
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refresh()
    }, REFRESH_DELAY_MS)
    this.refreshTimer.unref()
  }

  private async refresh(): Promise<void> {
    if (this.fetching) return
    this.fetching = true
    this.refreshedAt = Date.now()
    try {
      // reading always fails, so the lists are fetched; the new engine replaces the cache and the current engine
      this.engine = await this.fetchLists(() => Promise.reject(new Error('refresh')), false)
      this.host.changed()
    } catch (err) {
      console.warn('[swyr] ad blocker: list refresh failed; keeping the lists in hand', (err as Error).message)
    } finally {
      this.fetching = false
    }
  }

  private pageAllowed(pageUrl: string | undefined, ses: Session): boolean {
    const allow = this.host.allowList(ses)
    if (!allow.length) return false
    const h = hostOfUrl(pageUrl)
    return Boolean(h) && hostAllowed(h, allow)
  }

  private active(pageUrl: string | undefined, ses: Session): boolean {
    return this.host.enabled() && !this.pageAllowed(pageUrl, ses)
  }

  /**
   * the page a request without a tab counts as coming from, or undefined. Such a request can come from a service worker
   * or shared worker, whose own address then stands for the page, but only when its site is allowed, a tab shows that
   * site, and no page that is not allowed has a frame of it: the worker does not say which of them it works for. The
   * tabs are looked through only when the site is on the allow list, and the answer is kept for up to
   * WORKER_PAGE_MS. A changed allow list, a page or frame that starts loading and a page that opens or closes end that sooner.
   */
  private workerPage(from: string, ses: Session): string | undefined {
    if (!this.pageAllowed(from, ses)) return undefined
    const { origin } = new URL(from)
    let known = this.workerSites.get(ses)
    if (!known) this.workerSites.set(ses, (known = new Map()))
    const allow = this.host.allowList(ses)
    const last = known.get(origin)
    if (last && last.allow === allow && Date.now() - last.at < WORKER_PAGE_MS) return last.ok ? from : undefined
    const ok = this.onlyAllowedShow(origin, ses)
    known.set(origin, { ok, at: Date.now(), allow })
    return ok ? from : undefined
  }

  private onlyAllowedShow(origin: string, ses: Session): boolean {
    let shown = false
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed() || wc.session !== ses) continue
      if (this.pageAllowed(wc.getURL(), ses)) {
        if (new URL(wc.getURL()).origin === origin) shown = true
        continue
      }
      try {
        if (wc.mainFrame.framesInSubtree.some((f) => f.origin === origin)) return false
      } catch {
        return false
      }
    }
    return shown
  }

  /** a page shows a new document: its record takes the place of the last one's */
  private startRecord(webContentsId: number): void {
    const record = this.coming.get(webContentsId) ?? { count: 0, urls: [] }
    this.coming.delete(webContentsId)
    if (!record.count && !this.records.get(webContentsId)?.count) return
    this.records.set(webContentsId, record)
    this.host.changed()
  }

  private headFor(webContentsId: number, url: string): void {
    if (/^https?:/i.test(url) && URL.canParse(url)) this.heading.set(webContentsId, url)
    else this.heading.delete(webContentsId)
  }

  /**
   * the address of the page a tab's request counts as coming from: the one the tab shows, also for a request of a frame,
   * or of one that is gone. The first requests of a new document can come here before its commit is told, when the tab
   * still has the address it leaves, or none. The origin that asks tells them from the last requests of the page that is
   * left: from the site the tab is on its way to, a request is the new page's. One from an opaque origin, or from none,
   * can be of either page: ads are then allowed when both sites are, so it gets the address of the one that is not
   */
  private pageOf(details: BlockDetails, wc: WebContents, ses: Session): string {
    const shown = wc.getURL()
    const next = this.heading.get(wc.id)
    if (!next || !fromTop(details)) return shown
    const from = details.initiatorOrigin
    if (from && from !== 'null') return from === new URL(next).origin ? next : shown
    return this.pageAllowed(shown, ses) ? next : shown
  }

  /** a page's next document asks for nothing before its own answer is here: what was blocked until now is the last one's */
  private answered(details: BlockDetails): void {
    const id = details.webContentsId
    // (HTTPS-first waits for this answer too)
    if (details.resourceType === 'mainFrame') httpsFirstAnswered(id, details.url)
    if (details.resourceType === 'mainFrame' && id !== undefined && this.coming.has(id)) this.coming.set(id, { count: 0, urls: [] })
  }

  private count(webContentsId: number | undefined, url: string): void {
    this.blocked += 1
    // (isTab knows live pages only, so no record is made after its page is destroyed)
    if (webContentsId !== undefined && this.host.isTab(webContentsId)) {
      const record = this.records.get(webContentsId) ?? { count: 0, urls: [] }
      this.records.set(webContentsId, record)
      for (const r of [record, this.coming.get(webContentsId)]) {
        if (!r) continue
        r.count += 1
        if (r.urls.length < BLOCKED_LIST_LIMIT) r.urls.push(url.slice(0, 2048))
      }
    }
    this.host.changed()
  }

  /** what was blocked on the document a tab's page shows; undefined when nothing was since the page was made */
  blockedOn(webContentsId: number): Readonly<BlockedRecord> | undefined {
    return this.records.get(webContentsId)
  }

  attach(ses: Session): void {
    if (this.sessions.has(ses)) return
    this.sessions.add(ses)
    if (ses.isPersistent()) {
      // a profile session: no session.webRequest listener, or Electron skips every extension's declarativeNetRequest
      // rules and webRequest listeners (see requestExtension.ts); the built-in extension asks this class instead
      releaseClientHintHook(ses)
      this.requests.attach(ses)
      this.trackReady(ses)
    } else {
      ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        callback(this.beforeRequest(details, details.webContents, ses))
      })
      ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
        callback(this.headersReceived(details, details.webContents, ses))
      })
    }
    if (this.preloadPath) {
      try {
        ses.registerPreloadScript({ id: 'swyr-adblock-cosmetics', type: 'frame', filePath: this.preloadPath })
      } catch (err) {
        console.warn('[swyr] ad blocker cosmetic preload failed', (err as Error).message)
      }
      this.ensureIpc()
    }
    this.watchFrames()
  }

  /**
   * resolves once a profile session's request listeners are in place, or with 'failed' when the built-in extension
   * did not start in time (at once, 'ready', for other sessions: their hooks are on the session itself)
   */
  whenReady(ses: Session): Promise<RequestState> {
    return ses.isPersistent() ? this.requests.whenReady(ses) : Promise.resolve('ready')
  }

  /**
   * whether a session's top-level requests pass this class now (HTTPS-first upgrades them there): 'ready'; 'starting'
   * (a profile session whose request listeners are not in place yet, at launch or after Retry); 'failed' (they failed
   * to start, or the session was never attached)
   */
  requestPathState(ses: Session): 'ready' | 'starting' | 'failed' {
    // a session this class never attached to has no request path at all (HTTPS-first's backup covers it)
    if (!this.sessions.has(ses)) return 'failed'
    if (!ses.isPersistent()) return 'ready'
    const st = this.requests.status(ses)
    if (st === 'failed') return 'failed'
    return st === 'ok' && this.requestsReady.has(ses) ? 'ready' : 'starting'
  }

  /** note when a profile session's request listeners are in place */
  private trackReady(ses: Session): void {
    void this.requests.whenReady(ses).then((st) => {
      if (st === 'ready') this.requestsReady.add(ses)
    })
  }

  /** whether a session's network blocking failed to start ('failed'), is starting again ('retrying') or is fine */
  requestStatus(ses: Session): 'ok' | 'failed' | 'retrying' {
    return ses.isPersistent() && this.sessions.has(ses) ? this.requests.status(ses) : 'ok'
  }

  /** start a session's network blocking again after it failed to start */
  retryRequests(ses: Session): boolean {
    if (!ses.isPersistent() || !this.sessions.has(ses) || !this.requests.retry(ses)) return false
    this.trackReady(ses)
    return true
  }

  /**
   * the network rules for one request: cancel, redirect (to a neutral data: URL) or nothing. A tab's top-level
   * request is never blocked; HTTPS-first may send it to https:// instead (network/HttpsFirst.ts).
   */
  private beforeRequest(details: BlockDetails, wc: WebContents | undefined, ses: Session): Electron.CallbackResponse {
    if (details.resourceType === 'mainFrame') {
      // the first address again, or the one a redirect goes on to
      if (details.webContentsId !== undefined && this.heading.has(details.webContentsId)) this.headFor(details.webContentsId, details.url)
      const up = httpsFirstRequest(ses, details.webContentsId, details.url, sendsData(details))
      if (up && 'cancel' in up) return { cancel: true }
      return up ? { redirectURL: up.redirectUrl } : {}
    }
    const pageUrl = wc && !wc.isDestroyed() ? this.pageOf(details, wc, ses) : details.webContentsId === undefined ? this.workerPage(details.referrer, ses) : undefined
    if (!/^(https?|wss?):/i.test(details.url) || !this.active(pageUrl, ses) || neverBlock(details.url, pageUrl, details.resourceType)) return {}
    let out: Electron.CallbackResponse = {}
    try {
      this.engine.onBeforeRequest(details as Electron.OnBeforeRequestListenerDetails, (res) => {
        if (res.cancel || res.redirectURL) {
          this.count(details.webContentsId, details.url)
          if (DEBUG) console.log('[swyr:adblock] blocked', details.resourceType, details.url.slice(0, 200), 'on', pageUrl?.slice(0, 80))
        }
        out = res
      })
    } catch {
      out = {}
    }
    return out
  }

  /**
   * the policy the lists' $csp rules give a tab's document, or undefined. It is sent as one more
   * Content-Security-Policy header beside the site's own, which are all kept: the engine holds a page to each such
   * header. The blocker package's own answer is not used, because it joins all of them into one header with the list's
   * rules first, where a directive of the site that the list also names no longer counts.
   */
  private listPolicy(details: BlockDetails, wc: WebContents | undefined, ses: Session): string | undefined {
    const pageUrl = details.resourceType === 'mainFrame' ? details.url : wc && !wc.isDestroyed() ? wc.getURL() : undefined
    if (!this.active(pageUrl, ses)) return undefined
    try {
      return this.engine.getCSPDirectives(fromElectronDetails(details as Electron.OnBeforeRequestListenerDetails)) || undefined
    } catch {
      return undefined
    }
  }

  /** a session hook's answer: the response headers with the lists' policy added, or no change */
  private headersReceived(details: BlockDetails & { responseHeaders?: Record<string, string[]> }, wc: WebContents | undefined, ses: Session): Electron.HeadersReceivedResponse {
    this.answered(details)
    const policy = /^(main|sub)Frame$/.test(details.resourceType) ? this.listPolicy(details, wc, ses) : undefined
    if (!policy) return {}
    const headers = { ...details.responseHeaders }
    const name = Object.keys(headers).find((k) => k.toLowerCase() === CSP_HEADER) ?? CSP_HEADER
    headers[name] = [...(headers[name] ?? []), policy]
    return { responseHeaders: headers }
  }

  /** the built-in extension's requests, in the shape the session hooks get */
  private requestHandlers(): RequestHandlers {
    return {
    beforeRequest: (ses, d) => {
      const r = this.beforeRequest(electronDetails(d), tabContents(d.tabId), ses)
      if (r.cancel) return { cancel: true }
      if (r.redirectURL) return { redirectUrl: r.redirectURL }
      return null
    },
    addedHeaders: (ses, d) => {
      const details = electronDetails(d)
      this.answered(details)
      const policy = this.listPolicy(details, tabContents(d.tabId), ses)
      return policy ? [{ name: CSP_HEADER, value: policy }] : null
    },
    sendHeaders: (_ses, url, hints) => {
      const record: Record<string, string> = {}
      for (const h of hints) record[h.name] = h.value
      const next = chromeClientHintHeaders(url, record)
      const changed = Object.entries(next).filter(([k, v]) => record[k] !== v)
      return changed.length ? changed.map(([name, value]) => ({ name, value })) : null
    },
    hintHeaders: () => Object.entries(chromeClientHintHeaders('https://x/', {})).map(([name, value]) => ({ name, value })),
    privacyHeaders: () => privacyHeaderList()
    }
  }

  /**
   * the blocker's page script runs only in a tab's top document (sub-frames get no preload), so a frame's hiding
   * rules and scriptlets for its own address are applied from here when it commits a document
   */
  private watchFrames(): void {
    if (this.framesWatched) return
    this.framesWatched = true
    app.on('web-contents-created', (_e, wc) => {
      if (!this.sessions.has(wc.session)) return
      wc.on('did-frame-navigate', (_ev, url, _code, _status, isMainFrame, processId, routingId) => {
        if (isMainFrame || !/^https?:/i.test(url)) return
        const frame = webFrameMain.fromId(processId, routingId)
        if (frame) void this.frameCosmetics(wc, frame, url)
      })
    })
  }

  private async frameCosmetics(wc: WebContents, frame: WebFrameMain, url: string): Promise<void> {
    if (wc.isDestroyed() || !this.active(wc.getURL(), wc.session) || !this.active(url, wc.session)) return
    // never as a user gesture: that would give the frame the engine's user activation (pop-ups, UserGesture.ts)
    const run = (code: string): void => {
      try {
        void frame.executeJavaScript(code, false).catch(() => undefined)
      } catch {
        /* the frame went away */
      }
    }
    const frameSender = {
      insertCSS: async (css: string) => run(frameStyleScript(css)),
      executeJavaScript: async (code: string) => run(scopedScriptlet(code))
    }
    const event = { sender: frameSender, frameId: frame.routingId, processId: frame.processId }
    try {
      await this.engine.onInjectCosmeticFilters(event as never, url, undefined as never)
    } catch {
      /* no rules for this frame */
    }
  }

  /** the cosmetic-filter IPC is global; register it once and route to the current engine */
  private ensureIpc(): void {
    if (this.ipcReady) return
    this.ipcReady = true
    // web pages in tabs, in every frame (the cosmetic preload runs in sub-frames too). The preload also runs in
    // extension pages (side panels, offscreen documents): they get an empty answer instead of an error in their console
    const roles = ['webPage', 'extensionPage'] as const
    handleEvent(
      COSMETIC_CHANNELS[0],
      roles,
      async (event, sender, url, msg) => {
        // true: the question was taken. The page script sends the names of a refused one again later (preload/adblockWatch.ts)
        if (sender.role !== 'webPage') return undefined
        if (typeof url !== 'string' || url.length > URL_LIMIT || !this.sessions.has(event.sender.session) || !this.active(url, event.sender.session)) return undefined
        // the engine injects through event.sender; each scriptlet runs in its own function scope (see scriptlets.ts)
        const wc = event.sender
        const first = !msg || typeof msg !== 'object'
        // the first answer for a document leaves out the scriptlets that ran before its own scripts; the record must be
        // this frame's own, and the page must have reported
        const early = this.earlyScripts.get(wc)
        const own = Boolean(first && early && event.senderFrame && early.frame === frameKey(event.senderFrame))
        const ranEarly = own && early?.url === url ? early.ran : undefined
        if (own) this.earlyScripts.delete(wc)
        const doc = first ? undefined : (msg as { doc?: unknown }).doc
        let had = this.ruled.get(wc)
        if (typeof doc !== 'string') had = undefined
        else if (had?.doc !== doc) this.ruled.set(wc, (had = { doc, rules: new Set() }))
        const rules = had?.rules
        const scopedSender = {
          insertCSS: async (css: string, options?: Electron.InsertCSSOptions) => {
            const fresh = rules ? newRules(css, rules) : css
            if (!fresh) return ''
            return wc.insertCSS(fresh, options).catch((err: unknown) => {
              // it is not in the page after all
              rules?.clear()
              throw err
            })
          },
          // the library asks for a user gesture; the page never gets one from swyr (see frameCosmetics)
          executeJavaScript: (code: string) => {
            const script = scopedScriptlet(code)
            return ranEarly?.has(script) ? Promise.resolve(undefined) : wc.executeJavaScript(script, false)
          }
        }
        const scoped = Object.create(event, { sender: { value: scopedSender } }) as typeof event
        await this.engine.onInjectCosmeticFilters(scoped, url, (msg && typeof msg === 'object' ? msg : undefined) as never)
        return true
      },
      { subframes: true }
    )
    // top frames only (sub-frames are refused); the address is the frame's own committed one, never one the page sends
    onSync(EARLY_SCRIPTLETS_CHANNEL, ['webPage'], (sender) => this.earlyScriptlets(sender.wc))
    on(EARLY_DONE_CHANNEL, ['webPage'], (sender, failed) => {
      const f = sender.wc.mainFrame
      const rec = this.earlyScripts.get(sender.wc)
      if (rec && rec.frame === frameKey(f) && rec.url === f.url && Array.isArray(failed)) rec.ran = new Set(rec.given.filter((_code, i) => !failed.includes(i)))
    })
    handleEvent(COSMETIC_CHANNELS[1], roles, async (event, sender) => sender.role === 'webPage' && this.sessions.has(event.sender.session) && this.hidesByContent(event.senderFrame?.url, event.sender.session), { subframes: true })
  }

  /**
   * whether what a page contains (its ids, classes and links) can bring in more hiding rules: not while the blocker is
   * off or the site is allowed, nor where the lists switch their general rules off. Such a page is not watched at all.
   */
  private hidesByContent(url: string | undefined, ses: Session): boolean {
    if (!url || !this.active(url, ses) || !this.engine.config.enableMutationObserver) return false
    const { hostname, domain } = parse(url)
    const none = { getRulesFromDOM: false, getRulesFromHostname: false, getInjectionRules: false, getExtendedRules: false }
    return this.engine.matchCosmeticFilters({ url, hostname: hostname ?? '', domain: domain ?? '', classes: [], hrefs: [], ids: [], callerContext: undefined, ...none }).allowGenericHides
  }

  /**
   * A tab's scriptlets for the document it is starting, for the page script to run before any of the page's own
   * scripts, as content blockers in Chrome do (document_start). Answered through the async cosmetic call they ran
   * only after the page's first scripts: a scriptlet that rewrites an inline script or a value the page reads at once
   * came too late (a site's ad blocker wall stayed up, where the same lists take it down in Chrome).
   */
  private earlyScriptlets(wc: WebContents): string[] {
    // answered at once from memory: the settings in the store and the engine in hand (the bundled list until the full
    // lists load), never disk or network; anything not known now is left to the later cosmetic answer
    let url: string
    try {
      url = wc.mainFrame.url
    } catch {
      return []
    }
    if (!/^https?:/i.test(url) || url.length > URL_LIMIT || !this.sessions.has(wc.session) || !this.active(url, wc.session)) return []
    const scripts: string[] = []
    const collect = {
      insertCSS: async () => undefined,
      executeJavaScript: async (code: string) => void scripts.push(scopedScriptlet(code))
    }
    try {
      // the engine's first-run answer for this address, collected instead of injected: it runs synchronously
      void this.engine.onInjectCosmeticFilters({ sender: collect, frameId: wc.mainFrame.routingId, processId: wc.mainFrame.processId } as never, url, undefined as never)
    } catch {
      return []
    }
    this.earlyScripts.set(wc, { frame: frameKey(wc.mainFrame), url, given: scripts, ran: new Set() })
    return scripts
  }
}
