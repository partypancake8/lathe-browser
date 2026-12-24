import { useState, type ReactNode } from 'react'
import { Archive, Blocks, Globe, History, Library, Paintbrush, Search, Settings, Shapes, Sparkles, StickyNote, TriangleAlert, type LucideIcon } from 'lucide-react'
import type { Item } from '@shared/types'
import { hostOf } from '@shared/url'

/** one icon per swyr:// page, so internal tabs are told apart in the sidebar */
const INTERNAL_ICONS: Record<string, LucideIcon> = {
  settings: Settings,
  history: History,
  library: Library,
  styles: Paintbrush,
  note: StickyNote,
  notes: StickyNote,
  canvas: Shapes,
  canvases: Shapes,
  archive: Archive,
  extensions: Blocks,
  onboarding: Sparkles,
  error: TriangleAlert,
  newtab: Search
}

export function internalPageIcon(url: string): LucideIcon | null {
  if (!url.startsWith('swyr://')) return null
  const host = url.slice(7).split(/[/?#]/)[0]
  return INTERNAL_ICONS[host] ?? Search
}

/** the last icon that loaded for a tab and the site it came from, for a row or field that shows the tab later; the oldest go first */
const lastGood = new Map<string, string>()
const MAX_LAST_GOOD = 100

function remember(tab: string, src: string): void {
  lastGood.delete(tab)
  lastGood.set(tab, src)
  if (lastGood.size > MAX_LAST_GOOD) lastGood.delete(lastGood.keys().next().value as string)
}

/**
 * a site's icon. A page may change its icon at any time: the one in view stays until the new one has loaded, and stays
 * when the new one fails. The default icon shows while the tab has no icon, or none that loads, and while its address is
 * already at another site than the page the icon came from.
 */
export function Favicon({ item, size = 16 }: { item: Pick<Item, 'url' | 'favicon' | 'faviconHost'> & { id?: string; kind?: Item['kind'] }; size?: number }): ReactNode {
  const from = item.faviconHost
  const favicon = from === undefined || from === hostOf(item.url) ? item.favicon : null
  // an icon of unknown origin is shown, not kept
  const tab = item.id && from !== undefined ? `${item.id} ${from}` : ''
  const [good, setGood] = useState<{ tab: string; src: string } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const Icon = item.kind === 'note' ? StickyNote : item.kind === 'canvas' ? Shapes : internalPageIcon(item.url)
  if (Icon) return <Icon size={size} strokeWidth={1.8} className="shrink-0" data-favicon-kind="internal" />
  const wanted = favicon && failed !== favicon ? favicon : null
  const kept = !favicon ? null : tab && good?.tab === tab ? good.src : (lastGood.get(tab) ?? null)
  const shown = kept ?? wanted
  if (!shown) return <Globe size={size} strokeWidth={1.8} className="shrink-0" data-favicon-kind="site" />
  // the next icon loads out of view and then takes the place of the one shown, as the same element (its key)
  return [shown, ...(wanted && wanted !== shown ? [wanted] : [])].map((src) => (
    <img
      key={src}
      src={src}
      width={size}
      height={size}
      className="shrink-0 rounded-[3px] object-contain"
      style={{ width: size, height: size, display: src === shown ? undefined : 'none' }}
      onLoad={() => {
        setFailed(null)
        if (!tab || src !== favicon) return
        setGood({ tab, src })
        remember(tab, src)
      }}
      onError={() => {
        if (src === favicon) setFailed(src)
        if (src !== kept) return
        // the icon kept from before no longer loads
        lastGood.delete(tab)
        setGood(null)
      }}
      draggable={false}
      alt=""
      data-favicon-kind={src === shown ? 'site' : undefined}
    />
  ))
}
