// Moves Today tabs that have not been active for settings.archiveAfter into the Archive.
import { powerMonitor } from 'electron'
import type { ArchiveAfter, Item } from '@shared/types'
import { archiveItems, pagesOf } from '../commands/builtins'
import { mayObjectQuietly } from '../dialogs/PageDialogs'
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
 * the last time a tab's pages were probed and one held unsaved work or would object (unsavedWorkOf and
 * mayObjectQuietly both run the page's own beforeunload handlers): such a tab counts as in use, without a new probe,
 * for an hour
 */
const unsavedAt = new Map<string, number>()
const PROBE_AGAIN_MS = HOUR

/** a page of the tab plays media, is in picture-in-picture or holds the camera, microphone or screen (no probe) */
function busy(core: Core, item: Item): boolean {
  for (const w of core.windows) {
    for (const id of pagesOf(item)) if (w.media.playing.has(id) || w.media.pip.has(id) || w.media.capture.has(id)) return true
  }
  return false
}

/**
 * whether a tab is in use though nobody selected it lately: busy, or a page of it holds unsaved work (an edited
 * form, a beforeunload handler that asks to stay). The pages are probed only after busy said no, and a tab found
 * holding unsaved work is not probed again for PROBE_AGAIN_MS (`now`: the time of this run)
 */
async function inUse(core: Core, item: Item, now: number): Promise<boolean> {
  if (busy(core, item)) return true
  const at = unsavedAt.get(item.id)
  if (at !== undefined && now >= at && now - at < PROBE_AGAIN_MS) return true
  for (const w of core.windows) {
    for (const id of pagesOf(item)) {
      // the first check sends an event of swyr's own and passes over swyr's pages; the second runs the main
      // frame's handlers as a real close does
      if ((await w.tabs.unsavedWorkOf(id)) || (await mayObjectQuietly(w.tabs.get(id)?.webContents))) {
        unsavedAt.set(item.id, now)
        return true
      }
    }
  }
  unsavedAt.delete(item.id)
  return false
}

/**
 * archive the Today tabs nobody selected for settings.archiveAfter. Nobody is asked: a tab in use (inUse) is skipped
 * and looked at again on a later run. Only tabs due on this run are looked at. Resolves how many were archived.
 */
export async function runAutoArchive(core: Core, now = Date.now()): Promise<number> {
  const limit = archiveAfterMs(core.store.state.settings.archiveAfter)
  if (limit === null) return 0
  const active = (): Set<string> => new Set(core.windows.map((w) => w.activeItemId).filter((x): x is string => Boolean(x)))
  const stale = (i: Item, shown: Set<string>): boolean =>
    i.section === 'today' && (i.kind === 'tab' || i.kind === 'split') && !i.parentId && !shown.has(i.id) && now - i.lastActiveAt > limit
  const first = active()
  // tabs gone since they were probed are forgotten
  const ids = new Set(core.store.state.items.map((i) => i.id))
  for (const id of [...unsavedAt.keys()]) if (!ids.has(id)) unsavedAt.delete(id)
  const go: string[] = []
  for (const item of core.store.state.items.filter((i) => stale(i, first))) {
    // a tab selected, moved or closed while an earlier one was probed is no longer due
    const live = core.store.state.items.find((i) => i.id === item.id)
    if (!live || !stale(live, active())) continue
    if (!(await inUse(core, live, now))) go.push(item.id)
  }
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
