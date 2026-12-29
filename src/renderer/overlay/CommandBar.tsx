// The command bar: a URL or the web search first, live suggestions, open tabs that clearly match, history, archive
// and commands, in the order src/shared/commandbarRank.ts decides.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Command } from 'cmdk'
import { ArrowRight, Bookmark, Clock, Globe, History, Info, Search, TerminalSquare } from 'lucide-react'
import type { HistoryEntry, Item, ViewState } from '@shared/types'
import { COMMANDS, NOT_IN_PRIVATE_WINDOWS, isOffered, shortcutLabels } from '@shared/commands'
import { IMPORTS } from '@shared/importer'
import { itemTitle, spacesOn, windowListsItem } from '@shared/ops'
import { displayUrl, resolveWithSettings, searchUrl } from '@shared/url'
import { sectionOrder, strongTabMatch, suggestionRows, type RowKind } from '@shared/commandbarRank'
import { Favicon } from '../common/Favicon'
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

const LINE_BREAK_RE = /[\n\v\f\r\u0085\u2028\u2029]/

const originOf = (url: string): string => {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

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

  // open tabs: the most recent ones on an empty query, otherwise only strong matches (every word in title or host)
  // every open tab of this window: those of every space, none of another window's own
  // a private window lists only its own tabs, a regular window none of a private window's
  const openTabs = useMemo(() => state.items.filter((i) => i.kind === 'tab' && offeredHere(state, win, i)), [state, win])
  const tabs = useMemo(() => {
    if (mode === 'tabs') {
      // the overview: all of them, newest first; a query keeps those it matches anywhere in the title or address
      const sorted = [...openTabs].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      if (!q) return sorted
      return sorted
        .map((i) => ({ i, s: fuzzyScore(q, itemTitle(i), i.url) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s || b.i.lastActiveAt - a.i.lastActiveAt)
        .map((x) => x.i)
    }
    const all = state.items.filter((i) => i.kind === 'tab' && i.id !== (mode === 'current' ? win.activeItemId : '') && offeredHere(state, win, i))
    if (!q) return [...all].sort((a, b) => b.lastActiveAt - a.lastActiveAt).slice(0, 6)
    const isUrl = resolved?.kind === 'url'
    return all
      .filter((i) => strongTabMatch(q, itemTitle(i), i.url, isUrl))
      .map((i) => ({ i, s: fuzzyScore(q, itemTitle(i), i.url) }))
      .sort((a, b) => b.s - a.s || b.i.lastActiveAt - a.i.lastActiveAt)
      .slice(0, 5)
      .map((x) => x.i)
  }, [state, win, openTabs, q, mode, resolved])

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

  const archived = useMemo(() => {
    if (!q) return []
    return [...state.archive]
      .sort((a, b) => b.archivedAt - a.archivedAt)
      .map((a) => ({ a, s: fuzzyScore(q, itemTitle(a.item), a.item.url) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s)
      .slice(0, 5)
      .map((x) => x.a)
  }, [state.archive, q])

  // saved bookmarks of this window's profile that match the typed words (title, address or folder)
  const profileId = spacesById.get(win.activeSpaceId)?.profileId
  const bookmarks = useMemo(() => {
    if (!q) return []
    return (state.bookmarks ?? [])
      .filter((b) => !profileId || b.profileId === profileId || spacesById.get(win.activeSpaceId)?.incognito)
      .map((b) => ({ b, s: fuzzyScore(q, `${b.title} ${b.folder}`, b.url) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s)
      .slice(0, 5)
      .map((x) => x.b)
  }, [state.bookmarks, q, profileId, spacesById, win.activeSpaceId])

  // round 3a: history matches for the typed query, minus pages already open as tabs; the rows of an earlier query
  // are never shown for a newer one while its answer is on the way. In a regular window main answers with the
  // history of the profile the window shows, and gives it the closed tabs of that profile (the rows of the archive); what
  // a profile that is gone left is in both. A private window gets the history of the regular profiles together, and the
  // tabs closed in it
  const [historyRaw, setHistoryRaw] = useState<{ q: string; rows: HistoryEntry[] }>({ q: '', rows: [] })
  useEffect(() => {
    let live = true
    const t = window.setTimeout(
      () =>
        void invoke('history.query', { query: q, limit: 20 }).then((r) => {
          if (live) setHistoryRaw({ q, rows: q && Array.isArray(r) ? (r as HistoryEntry[]) : [] })
        }),
      q ? 60 : 0
    )
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [q, profileId])
  // open in this window only: a page another window has open stays in the list, and opens here
  const history = useMemo(() => {
    if (historyRaw.q !== q) return []
    const open = new Set(state.items.filter((i) => i.kind === 'tab' && offeredHere(state, win, i)).map((i) => i.url))
    return historyRaw.rows.filter((h) => !open.has(h.url)).slice(0, 5)
  }, [historyRaw, q, state, win])

  const go = async (url: string, newTab = mode !== 'current'): Promise<void> => {
    await close()
    // the typed text goes along with the address it became: one typed with no scheme falls back to http in main
    // when HTTPS fails (HTTPS-first). For user:password@host that is the host as typed, without what stood before it
    const own = resolved && url === resolved.url ? resolved : undefined
    const typed = own?.kind === 'url' ? (own.typed ?? q) : undefined
    await invoke(newTab ? 'tab.new' : 'tab.navigate', { url, ...(typed ? { typed } : {}), ...(own?.signIn === 'leftOut' ? { signInLeftOut: true } : {}) })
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
  const sections = useMemo(() => {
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
    for (const b of bookmarks) {
      rows.bookmark.push({
        value: `bkm:${b.id}`,
        kind: 'bookmark',
        url: b.url,
        run: () => go(b.url),
        body: (
          <>
            <Bookmark size={16} strokeWidth={1.9} />
            <span className="min-w-0 flex-1 truncate font-medium">{b.title || displayUrl(b.url)}</span>
            <span className="max-w-[40%] shrink-0 truncate text-[12px]">{b.folder || displayUrl(b.url)}</span>
          </>
        )
      })
    }
    if (q) {
      for (const h of history) {
        rows.history.push({
          value: `hist:${h.profileId}:${h.url}`,
          kind: 'history',
          url: h.url,
          run: () => go(h.url),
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
    if (mode === 'tabs') return rows.tab.length ? [{ kind: 'tab' as RowKind, rows: rows.tab }] : []
    const order = sectionOrder(q, resolved?.kind === 'held' ? 'url' : (resolved?.kind ?? 'search'), rows.tab.length > 0)
    return order.map((kind) => ({ kind, rows: rows[kind] })).filter((s) => s.rows.length > 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, resolved, suggestions, tabs, bookmarks, history, archived, commands, labels, mode, state.settings.searchEngine, spacesById, win.activeSpaceId])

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
  // refused site may be asked again
  const warmed = useRef(new Set<string>())
  const next = q && query !== initialQuery && !win.incognito && selectedRow?.value === typedRow && selectedRow?.kind !== 'tab' && selectedRow?.url?.startsWith('https://') ? originOf(selectedRow.url) : ''
  useEffect(() => {
    if (!next) return
    const t = window.setTimeout(() => {
      if (warmed.current.has(next) || warmed.current.size >= WARM_PER_OPENING) return
      warmed.current.add(next)
      // (its place is held while main answers, and given back when main refused)
      void invoke('address.preconnect', { url: next + '/' })
        .catch(() => false)
        .then((made) => made === true || warmed.current.delete(next))
    }, 50)
    return () => window.clearTimeout(t)
  }, [next])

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
          void (selectedRow.url && selectedRow.kind !== 'tab' && selectedRow.kind !== 'archive' ? go(selectedRow.url, true) : selectedRow.run())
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
          <Command.Group key={s.kind} heading={HEADINGS[s.kind]} className="cb-group">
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
