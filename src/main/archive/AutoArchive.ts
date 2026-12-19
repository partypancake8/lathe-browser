// Moves Today tabs that have not been active for settings.archiveAfter into the Archive.
import { powerMonitor } from 'electron'
import type { ArchiveAfter, Item } from '@shared/types'
import { archiveItems, pagesOf } from '../commands/builtins'
import type { Core } from '../windows/WindowManager'

const HOUR = 3600_000

export function archiveAfterMs(v: ArchiveAfter): number | null {
  switch (v) {
    case '12h':
      return 12 * HOUR
    case '24h':
      return 24 * HOUR
    case '7d':
      return 7 * 24 * HOUR
    case '30d':
      return 30 * 24 * HOUR
    default:
      return null
  }
}

/**
 * whether a tab is in use though nobody selected it lately: a page of it plays media, is in picture-in-picture, holds
 * the camera, microphone or screen, or holds unsaved work (an edited form, a beforeunload handler that asks to stay)
 */
async function inUse(core: Core, item: Item): Promise<boolean> {
  for (const w of core.windows) {
    if (w.closed) continue
    for (const id of pagesOf(item)) {
      if (w.media.playing.has(id) || w.media.pip.has(id) || w.media.capture.has(id)) return true
      if (await w.tabs.unsavedWorkOf(id)) return true
    }
  }
  return false
}

/**
 * archive the Today tabs nobody selected for settings.archiveAfter. Nobody is asked: a tab in use (inUse) is skipped
 * and looked at again on a later run. Resolves how many were archived.
 */
export async function runAutoArchive(core: Core, now = Date.now()): Promise<number> {
  const limit = archiveAfterMs(core.store.state.settings.archiveAfter)
  if (limit === null) return 0
  const active = (): Set<string> => new Set(core.windows.map((w) => w.activeItemId).filter((x): x is string => Boolean(x)))
  const stale = (i: Item, shown: Set<string>): boolean =>
    i.section === 'today' && (i.kind === 'tab' || i.kind === 'split') && !i.parentId && !shown.has(i.id) && now - i.lastActiveAt > limit
  const first = active()
  const go: string[] = []
  for (const item of core.store.state.items.filter((i) => stale(i, first))) if (!(await inUse(core, item))) go.push(item.id)
  // the tabs as they are now: one selected, moved or closed while the pages were asked stays out of it
  const shown = active()
  const items = core.store.state.items.filter((i) => go.includes(i.id) && stale(i, shown))
  archiveItems(core, items, 'auto')
  return items.length
}

export function startAutoArchive(core: Core): () => void {
  let running = false
  const tick = (): void => {
    if (running) return
    running = true
    runAutoArchive(core)
      .catch((err) => console.error('[swyr] auto archive failed', err))
      .finally(() => (running = false))
  }
  tick()
  const timer = setInterval(tick, 60_000)
  powerMonitor.on('resume', tick)
  return () => {
    clearInterval(timer)
    powerMonitor.off('resume', tick)
  }
}
