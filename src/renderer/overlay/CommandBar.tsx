// The command bar: a URL or the web search first, matching open tabs, bookmarks and history, live suggestions, archive
// and commands, in the order src/shared/commandbarRank.ts decides.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Command } from 'cmdk'
import { ArrowRight, Bookmark as BookmarkIcon, Clock, Globe, History, Info, Search, TerminalSquare } from 'lucide-react'
import type { ArchiveEntry, Bookmark, HistoryEntry, Item, ViewState } from '@shared/types'
import { COMMANDS, NOT_IN_PRIVATE_WINDOWS, isOffered, shortcutLabels } from '@shared/commands'
import { IMPORTS } from '@shared/importer'
import { itemTitle, spacesOn, windowListsItem } from '@shared/ops'
import { LETTERS, exactMatch, isLoose, pageKey, pageText, queryWords, wholeText, type FindOptions, type PageText } from '@shared/pageMatch'
import { displayUrl, resolveWithSettings, searchUrl } from '@shared/url'
import { sitesInTurn, pageStoodThere, sectionOrder, strongTabMatch, suggestionRows, type RowKind } from '@shared/commandbarRank'
import { Favicon } from '../common/Favicon'
import { useFoundAtOnce } from '../common/found'
import { fuzzyScore } from '../common/fuzzy'
import { invoke } from '../common/store'

interface Props {
  vs: ViewState
  /** tabs: the open tabs of this window in every space, with how many there are (Search Open Tabs) */
  mode: 'new' | 'current' | 'tabs'
  initialQuery: string
}

/** the sites one opening of the bar may connect to ahead of Enter (kept by the bar itself, not by main) */
const WARM_PER_OPENING = 4
/** the top row waits this long before its site is connected to; one moved to with a key longer, so that passing over it does not count */
const WARM_TOP_MS = 50
const WARM_MOVED_MS = 250

/** each of the lists the bar searches itself (open tabs, bookmarks, closed tabs) is looked through this long at once at a key; the rest of a long one follows in slices (common/found.ts) */
const OWN_LIST_MS = 15

const LINE_BREAK_RE = /[\n\v\f\r\u0085\u2028\u2029]/

const originOf = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/** what a tab, a closed tab or a bookmark is matched by, kept while it is the same */
const texts = new WeakMap<object, { url: string; title: string; more: string; text: PageText }>()
function textOf(x: object, url: string, title: string, more = ''): PageText {
  const known = texts.get(x)
  if (known && known.url === url && known.title === title && known.more === more) return known.text
  const text = pageText(url, title, more)
  texts.set(x, { url, title, more, text })
  return text
}
const itemText = (i: Item): PageText => textOf(i, i.url, itemTitle(i))
const closedText = (a: ArchiveEntry): PageText => itemText(a.item)
const bookmarkText = (b: Bookmark): PageText => textOf(b, b.url, b.title, b.folder)

const extra = (i: Item): number => (i.section === 'favorites' ? 20 : i.section === 'pinned' ? 10 : 0)
const TAB_FIND: FindOptions<Item> = { extra }
/** (in the overview a scheme alone keeps the tabs whose address has it) */
const OVERVIEW_FIND: FindOptions<Item> = { extra, scattered: true, whole: (i) => wholeText(itemTitle(i), i.url, '') }
const CLOSED_FIND: FindOptions<ArchiveEntry> = { scattered: true }
const BOOKMARK_FIND: FindOptions<Bookmark> = { scattered: true, newestLast: true }
const recent = (list: Item[]): Item[] => [...list].sort((a, b) => b.lastActiveAt - a.lastActiveAt)

const close = (): Promise<unknown> => invoke('commandbar.close')

const HEADINGS: Record<RowKind, string> = {
  url: 'Go to',
  sitesearch: 'Site search',
  search: 'Search',
  suggestion: 'Suggestions',
  tab: 'Open tabs',
  bookmark: 'Bookmarks',
  history: 'History',
  archive: 'Archive',
  command: 'Commands'
}

/** one row: what it shows, what Enter runs, and the URL Cmd+Enter opens in a new tab */
interface Row {
  value: string
  kind: RowKind
  body: ReactNode
  run: () => Promise<unknown>
  url?: string
}

/**
 * a tab a window's command bar may offer: its own tabs, pinned tabs and favorites. Not a tab of another window, as Switch
 * would take the person there: its address is offered as any other (history, bookmarks, the typed address) and opens here
 */
const offeredHere = (state: ViewState['state'], win: ViewState['window'], i: Item): boolean => windowListsItem(state, win, i)

export function CommandBar({ vs, mode, initialQuery }: Props): ReactNode {
  const [query, setQuery] = useState(initialQuery)
  const input = useRef<HTMLInputElement>(null)
  // text with a line break was put into the field (pasted, dropped): the field turns the break into a space, so the
  // text no longer shows it was several lines. No suggestions are asked for from then until the bar closes.
  const hadLines = useRef(false)
  const { state, window: win } = vs
  const labels = useMemo(() => shortcutLabels(state.settings.shortcuts), [state.settings.shortcuts])
  const q = query.trim()

  useEffect(() => {
    const el = input.current
    if (!el) return
    el.focus()
    el.select()
    const onText = (e: Event): void => {
      const texts = e instanceof InputEvent ? [e.data, e.dataTransfer?.getData('text/plain')] : e instanceof ClipboardEvent ? [e.clipboardData?.getData('text/plain')] : e instanceof DragEvent ? [e.dataTransfer?.getData('text/plain')] : []
      if (texts.some((t) => t && LINE_BREAK_RE.test(t))) hadLines.current = true
    }
    const kinds = ['beforeinput', 'paste', 'drop'] as const
    for (const k of kinds) el.addEventListener(k, onText, true)
    return () => {
      for (const k of kinds) el.removeEventListener(k, onText, true)
    }
  }, [])

  const spacesById = useMemo(() => new Map(state.spaces.map((s) => [s.id, s])), [state.spaces])
  const resolved = useMemo(() => (q ? resolveWithSettings(q, state.settings) : null), [q, state.settings])

  // open tabs: the most recent ones on an empty query, otherwise those that match (shared/pageMatch.ts)
  // every open tab of this window: those of every space, none of another window's own
  // a private window lists only its own tabs, a regular window none of a private window's
  const openTabs = useMemo(() => state.items.filter((i) => i.kind === 'tab' && offeredHere(state, win, i)), [state, win])
  // the overview: all of them, newest first; a query keeps those it matches anywhere in the title or address
  const tabList = useMemo(() => recent(mode === 'current' ? openTabs.filter((i) => i.id !== win.activeItemId) : openTabs), [openTabs, mode, win.activeItemId])
  const tabsFound = useFoundAtOnce(q, tabList, itemText, mode === 'tabs' ? OVERVIEW_FIND : TAB_FIND, OWN_LIST_MS)
  const tabMatches = useMemo(() => {
    if (!q) return (mode === 'tabs' ? tabList : tabList.slice(0, 6)).map((i) => ({ item: i, loose: false }))
    if (mode !== 'tabs' && !queryWords(q).length) return []
    const found = tabsFound.found.map((x) => ({ item: x.item, loose: isLoose(x.match) }))
    if (mode === 'tabs') return found
    // a strong match (strongTabMatch, which passes over words of one or two letters) comes before any other
    const order = new Map(found.map((x, n) => [x.item, n]))
    const at = (i: Item): number => order.get(i) ?? found.length
    const strong = tabList.filter((i) => strongTabMatch(q, itemTitle(i), i.url, resolved?.kind === 'url')).sort((a, b) => at(a) - at(b))
    return [...strong.map((item) => ({ item, loose: false })), ...found.filter((x) => !strong.includes(x.item))].slice(0, 5)
  }, [tabList, tabsFound, q, mode, resolved])

  // live suggestions: main fetches them (the overlay never touches the network), debounced 120 ms
  const [suggestRaw, setSuggestRaw] = useState<{ q: string; list: string[] }>({ q: '', list: [] })
  useEffect(() => {
    if (!q || resolved?.kind !== 'search') return
    let live = true
    const t = window.setTimeout(
      () => {
        if (hadLines.current) return
        void invoke('search.suggest', { query: q }).then((r) => {
          if (live) setSuggestRaw({ q, list: Array.isArray(r) ? r.filter((s): s is string => typeof s === 'string') : [] })
        })
      },
      120
    )
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [q, resolved?.kind])
  const suggestions = useMemo(() => (suggestRaw.q === q && resolved?.kind === 'search' ? suggestionRows(q, suggestRaw.list, 6) : []), [suggestRaw, q, resolved])

  const spaces = spacesOn(state)
  const commands = useMemo(() => {
    // a private window offers no command that makes, orders or deletes regular spaces
    const list = COMMANDS.filter((c) => c.palette && isOffered(c.name, spaces) && !(win.incognito && NOT_IN_PRIVATE_WINDOWS.includes(c.name)))
    if (!q) return list.slice(0, 5)
    return list
      .map((c) => ({ c, s: fuzzyScore(q, c.title, c.name) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 6)
      .map((x) => x.c)
  }, [q, win.incognito, spaces])

  const closed = useMemo(() => [...state.archive].sort((a, b) => b.archivedAt - a.archivedAt), [state.archive])
  const closedFound = useFoundAtOnce(q, closed, closedText, CLOSED_FIND, OWN_LIST_MS)
  const archiveMatches = useMemo(() => closedFound.found.slice(0, 5), [closedFound])

  // saved bookmarks of this window's profile that match the typed words (title, address or folder)
  const profileId = spacesById.get(win.activeSpaceId)?.profileId
  const mine = useMemo(() => (state.bookmarks ?? []).filter((b) => !profileId || b.profileId === profileId || spacesById.get(win.activeSpaceId)?.incognito), [state.bookmarks, profileId, spacesById, win.activeSpaceId])
  const bookmarksFound = useFoundAtOnce(q, mine, bookmarkText, BOOKMARK_FIND, OWN_LIST_MS)
  const bookmarkMatches = useMemo(() => bookmarksFound.found.slice(0, 5), [bookmarksFound])

  // the pages of the history that match the typed query, best first (main's history/rank.ts). In a regular window main
  // answers with the history of the profile the window shows, and gives it the closed tabs of that profile (the rows of the
  // archive); what a profile that is gone left is in both. A private window gets the history of the regular profiles
  // together, and the tabs closed in it.
  // Each text is asked for at once, and in main it ends the search for the one before (asker). Nothing is asked for an
  // empty text.
  const [historyRaw, setHistoryRaw] = useState<{ q: string; rows: HistoryEntry[] }>({ q: '', rows: [] })
  const [asker] = useState(() => crypto.randomUUID())
  useEffect(() => {
    let last = true
    void (async () => {
      const r = q ? await invoke('history.query', { query: q, limit: 20, ranked: true, asker }).catch(() => []) : []
      if (last) setHistoryRaw({ q, rows: Array.isArray(r) ? (r as HistoryEntry[]) : [] })
    })()
    return () => {
      last = false
    }
  }, [q, profileId, asker])
  const answered = historyRaw.q === q
  // until the answer to a newer query is there, the rows of the last one that match the new one too
  const historyRows = useMemo(() => {
    if (answered || !q) return answered ? historyRaw.rows : []
    const words = queryWords(q)
    return historyRaw.rows.filter((h) => !h.loose && exactMatch(words, pageText(h.url, h.title)))
  }, [historyRaw, answered, q])

  // tabs and history found only loosely (a letter wrong or left out) are there when nothing of the person's own has
  // the words as typed, which is known once the history has answered and the lists are gone through. Bookmarks found
  // loosely are there in any case, but then in a section after the rest, as are those that only have the letters
  // somewhere (SCATTERED)
  const exact = historyRows.some((h) => !h.loose) || tabMatches.some((x) => !x.loose) || [...bookmarkMatches, ...archiveMatches].some((x) => !isLoose(x.match))
  const known = answered && tabsFound.all && closedFound.all && bookmarksFound.all
  const looseToo = mode === 'tabs' || (known && !exact)
  const tabs = useMemo(() => tabMatches.filter((x) => looseToo || !x.loose).map((x) => x.item), [tabMatches, looseToo])
  const bookmarks = useMemo(() => bookmarkMatches.filter((x) => !isLoose(x.match) || (looseToo && x.match.kind >= LETTERS)).map((x) => x.item), [bookmarkMatches, looseToo])
  const archived = useMemo(() => archiveMatches.map((x) => x.item), [archiveMatches])
  // a page that has a tab or bookmark row has no history row as well. Nor has an address that is open in this window (a
  // page another window has open stays in the list, and opens here) or is the typed one; the typed one with http, or with
  // www. more or less, keeps its row, as it can be the one that works
  const history = useMemo(() => {
    const shown = new Set([...tabs, ...bookmarks].map((x) => pageKey(x.url)))
    const same = new Set(openTabs.map((x) => x.url))
    const typed = resolved?.kind === 'url' ? resolved.url : ''
    return sitesInTurn(historyRows.filter((h) => (looseToo || !h.loose) && !shown.has(pageKey(h.url)) && !same.has(h.url) && !(typed && (h.url === typed || h.url === `${typed}/`)))).slice(0, 5)
  }, [historyRows, tabs, openTabs, bookmarks, resolved, looseToo])
  const moreBookmarks = useMemo(() => {
    if (!known) return []
    const shown = new Set(history.map((h) => pageKey(h.url)))
    return bookmarkMatches.map((x) => x.item).filter((b) => !bookmarks.includes(b) && !shown.has(pageKey(b.url)))
  }, [known, bookmarkMatches, bookmarks, history])

  // picked: a page of the history or a bookmark, which main then takes for one the person chose, as a typed one
  const go = async (url: string, newTab = mode !== 'current', picked = false): Promise<void> => {
    await close()
    // the typed text goes along with the address it became: one typed with no scheme falls back to http in main
    // when HTTPS fails (HTTPS-first). For user:password@host that is the host as typed, without what stood before it
    const own = resolved && url === resolved.url ? resolved : undefined
    const typed = own?.kind === 'url' ? (own.typed ?? q) : undefined
    await invoke(newTab ? 'tab.new' : 'tab.navigate', { url, ...(typed ? { typed } : {}), ...(picked ? { picked } : {}), ...(own?.signIn === 'leftOut' ? { signInLeftOut: true } : {}) })
  }

  const where = (i: Item): string => {
    if (i.section === 'favorites') return 'Favorite'
    const sp = i.spaceId ? spacesById.get(i.spaceId) : undefined
    return sp && sp.id !== win.activeSpaceId ? sp.name : i.section === 'pinned' ? 'Pinned' : ''
  }

  const openHint = (
    <span className="cb-hint">
      {mode === 'current' ? 'Open here' : 'Open'} <ArrowRight size={12} className="inline" />
    </span>
  )

  // every row of every section, in display order
  const { sections, before } = useMemo(() => {
    const rows: Record<RowKind, Row[]> = { url: [], sitesearch: [], search: [], suggestion: [], tab: [], bookmark: [], history: [], archive: [], command: [] }
    if (resolved?.kind === 'url') {
      rows.url.push({
        value: 'url',
        kind: 'url',
        url: resolved.url,
        run: () => go(resolved.url),
        body: (
          <>
            <Globe size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{displayUrl(resolved.url)}</span>
            {openHint}
          </>
        )
      })
    }
    // text that may hold a password: the row on top says why it is not opened or searched for. Enter on it leaves the
    // bar and the text as they are
    if (resolved?.kind === 'held') {
      rows.url.push({
        value: 'held',
        kind: 'url',
        run: async () => undefined,
        body: (
          <>
            <Info size={16} strokeWidth={1.9} className="shrink-0" />
            <span className="min-w-0 flex-1 font-medium">{resolved.label}</span>
          </>
        )
      })
    }
    if (resolved?.kind === 'siteSearch') {
      rows.sitesearch.push({
        value: 'sitesearch',
        kind: 'sitesearch',
        url: resolved.url,
        run: () => go(resolved.url),
        body: (
          <>
            <Search size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{resolved.label}</span>
            {openHint}
          </>
        )
      })
    }
    // (no such row for a typed address with a user name or a password, nor for text that is held)
    if (q && !resolved?.signIn && resolved?.kind !== 'held') {
      const url = searchUrl(q, state.settings.searchEngine)
      rows.search.push({
        value: 'search',
        kind: 'search',
        url,
        run: () => go(url),
        body: (
          <>
            <Search size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{`Search for "${q}"`}</span>
            {openHint}
          </>
        )
      })
    }
    suggestions.forEach((s, n) => {
      const url = searchUrl(s, state.settings.searchEngine)
      rows.suggestion.push({
        value: `sugg:${n}:${s}`,
        kind: 'suggestion',
        url,
        run: () => go(url),
        body: (
          <>
            <Search size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{s}</span>
          </>
        )
      })
    })
    for (const i of tabs) {
      rows.tab.push({
        value: `tab:${i.id}`,
        kind: 'tab',
        url: i.url,
        run: async () => {
          await close()
          await invoke('tab.activate', { id: i.id })
        },
        body: (
          <>
            <Favicon item={i} />
            <span className="min-w-0 flex-1 truncate font-medium">{itemTitle(i)}</span>
            <span className="max-w-[40%] shrink-0 truncate text-[12px]">{where(i) || displayUrl(i.url)}</span>
            <span className="cb-hint">Switch</span>
          </>
        )
      })
    }
    const bookmarkRow = (b: Bookmark): Row => ({
      value: `bkm:${b.id}`,
      kind: 'bookmark',
      url: b.url,
      run: () => go(b.url, undefined, true),
      body: (
        <>
          <BookmarkIcon size={16} strokeWidth={1.9} />
          <span className="min-w-0 flex-1 truncate font-medium">{b.title || displayUrl(b.url)}</span>
          <span className="max-w-[40%] shrink-0 truncate text-[12px]">{b.folder || displayUrl(b.url)}</span>
        </>
      )
    })
    rows.bookmark.push(...bookmarks.map(bookmarkRow))
    if (q) {
      for (const h of history) {
        rows.history.push({
          value: `hist:${h.profileId}:${h.url}`,
          kind: 'history',
          url: h.url,
          run: () => go(h.url, undefined, true),
          body: (
            <>
              <Clock size={16} strokeWidth={1.9} />
              <span className="min-w-0 flex-1 truncate font-medium">{h.title || displayUrl(h.url)}</span>
              <span className="max-w-[40%] shrink-0 truncate text-[12px]">{displayUrl(h.url)}</span>
            </>
          )
        })
      }
    }
    for (const a of archived) {
      rows.archive.push({
        value: `arch:${a.id}`,
        kind: 'archive',
        url: a.item.url,
        run: async () => {
          await close()
          await invoke('archive.restore', { id: a.id })
        },
        body: (
          <>
            <History size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{itemTitle(a.item)}</span>
            <span className="max-w-[40%] shrink-0 truncate text-[12px]">{displayUrl(a.item.url)}</span>
          </>
        )
      })
    }
    for (const c of commands) {
      rows.command.push({
        value: `cmd:${c.name}`,
        kind: 'command',
        run: async () => {
          await close()
          await invoke(c.name, IMPORTS.includes(c.name) ? { tell: true } : undefined)
        },
        body: (
          <>
            <TerminalSquare size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{c.title}</span>
            {labels[c.name] && <kbd className="cb-kbd">{labels[c.name]}</kbd>}
          </>
        )
      })
    }
    if (mode === 'tabs') return { sections: rows.tab.length ? [{ id: 'tab', heading: HEADINGS.tab, rows: rows.tab }] : [], before: ['tab'] as RowKind[] }
    const top = tabs[0]
    const kind = resolved?.kind === 'held' ? 'url' : (resolved?.kind ?? 'search')
    const strong = Boolean(top && strongTabMatch(q, itemTitle(top), top.url, resolved?.kind === 'url'))
    const order = sectionOrder(q, kind, strong, Boolean(q) && rows.tab.length + rows.bookmark.length + rows.history.length > 0)
    const sections = order
      .map((kind) => ({ id: kind as string, heading: HEADINGS[kind], rows: rows[kind] }))
      .toSpliced(order.indexOf('command'), 0, { id: 'moreBookmarks', heading: 'Similar bookmarks', rows: moreBookmarks.map(bookmarkRow) })
      .filter((s) => s.rows.length > 0)
    return { sections, before: sectionOrder(q, kind, strong) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, resolved, suggestions, tabs, bookmarks, moreBookmarks, history, archived, commands, labels, mode, state.settings.searchEngine, spacesById, win.activeSpaceId])

  const flat = useMemo(() => sections.flatMap((s) => s.rows), [sections])
  const first = flat[0]?.value ?? ''

  // the selected row: the first row whenever the query or the top row changes, then wherever a key or the mouse
  // moves it
  const [selected, setSelected] = useState(first)
  // the row chosen by typing: the top row as the query changed, or the one a key moved to; none once the mouse
  // chose a row, or the list changed by itself (a tab's page took another title or address, and another row is on top)
  const [typedRow, setTypedRow] = useState<string | null>(null)
  const typedQ = useRef(q)
  const byKey = useRef(false)
  useEffect(() => {
    setSelected(first)
    setTypedRow(typedQ.current === q ? null : first)
    typedQ.current = q
  }, [first, q])
  const selectedRow = flat.find((r) => r.value === selected) ?? flat[0]

  // the site of the row Enter would open is connected to while the person still types: main decides whether it may be,
  // by the rules in network/Preconnect.ts. It is made whether or not Enter is then pressed. Only for a row chosen by
  // typing or moved to with a key, never one the mouse passes over, never an open tab's row, and not while the text is
  // the one the bar opened with. Two limits live here, in the bar, per opening (the bar is
  // mounted afresh each time) and counting only asks main accepted: each site once and WARM_PER_OPENING sites at most; a
  // refused site may be asked again. A page has to stand where one stood with the suggestions first (pageStoodThere)
  const warmed = useRef(new Set<string>())
  const mayWarm = useMemo(() => pageStoodThere(flat.map((r) => r.kind), flat.findIndex((r) => r.value === selectedRow?.value), before), [flat, before, selectedRow?.value])
  const next = mayWarm && q && query !== initialQuery && !win.incognito && selectedRow?.value === typedRow && selectedRow?.kind !== 'tab' && selectedRow?.url?.startsWith('https://') ? originOf(selectedRow.url) : ''
  const warmAfter = selectedRow?.value === first ? WARM_TOP_MS : WARM_MOVED_MS
  useEffect(() => {
    if (!next) return
    const t = window.setTimeout(() => {
      if (warmed.current.has(next) || warmed.current.size >= WARM_PER_OPENING) return
      warmed.current.add(next)
      // (its place is held while main answers, and given back when main refused)
      void invoke('address.preconnect', { url: next + '/' })
        .catch(() => false)
        .then((made) => made === true || warmed.current.delete(next))
    }, warmAfter)
    return () => window.clearTimeout(t)
  }, [next, warmAfter])

  return (
    <Command
      shouldFilter={false}
      loop
      label="Command bar"
      value={selectedRow?.value ?? ''}
      onValueChange={(v) => {
        setSelected(v)
        // (the list also names the top row again by itself when its rows change: that keeps a typed row as it is)
        const keyed = byKey.current
        setTypedRow((typed) => (keyed || typed === v ? v : null))
      }}
      onKeyDownCapture={() => {
        // (the row moves within the key's own event)
        byKey.current = true
        window.setTimeout(() => (byKey.current = false), 0)
      }}
      className="w-[600px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl border border-[var(--card-border)] bg-[var(--card)]"
      style={{ boxShadow: '0 24px 48px rgba(0,0,0,0.22), 0 0 0 1px rgba(0,0,0,0.04)' }}
      onKeyDown={(e) => {
        // a key that belongs to an input method (picking or cancelling a candidate) is not the bar's
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          void close()
        } else if (e.key === 'Enter' && e.metaKey && selectedRow) {
          // Cmd+Enter: open the selected row in a new tab, whatever the mode
          e.preventDefault()
          void (selectedRow.url && selectedRow.kind !== 'tab' && selectedRow.kind !== 'archive' ? go(selectedRow.url, true, selectedRow.kind === 'history' || selectedRow.kind === 'bookmark') : selectedRow.run())
        }
      }}
    >
      <div className="flex items-center gap-3 px-5 py-4">
        <Search size={18} strokeWidth={2} className="shrink-0" />
        <Command.Input
          ref={input}
          value={query}
          onValueChange={setQuery}
          placeholder={mode === 'tabs' ? 'Search open tabs' : mode === 'current' ? 'Search or enter URL to open here' : 'Search or enter URL'}
          className="min-w-0 flex-1 bg-transparent text-[18px] font-medium outline-none placeholder:text-(color:--fg) placeholder:opacity-75"
        />
        <span className="shrink-0 rounded-md bg-[var(--select)] px-1.5 py-0.5 text-[11px] font-semibold" data-cb-mode={mode}>
          {mode === 'tabs' ? (openTabs.length === 1 ? '1 open tab' : `${openTabs.length} open tabs`) : mode === 'current' ? 'Current tab' : 'New tab'}
        </span>
      </div>
      <Command.List className="max-h-[420px] overflow-y-auto border-t border-[var(--card-border)] px-2 py-2">
        <Command.Empty className="px-3 py-3 text-[13px]">{mode === 'tabs' ? 'No open tab matches.' : 'Type to search the web or your tabs.'}</Command.Empty>
        {sections.map((s) => (
          <Command.Group key={s.id} heading={s.heading} className="cb-group">
            {s.rows.map((r) => (
              <Command.Item key={r.value} value={r.value} data-cmd-row="" data-kind={r.kind} className="cb-item" onSelect={() => void r.run()}>
                {r.body}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
    </Command>
  )
}
