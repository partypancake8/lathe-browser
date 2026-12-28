// A Live Folder holds the pages its source lists. A split is the person's own, whichever pages are in it.
import type { PersistedState } from '@shared/types'
import { descendantsOf, siblingsOf } from '@shared/ops'

/**
 * every split inside a Live Folder, or in a folder in it, moves out to the place just after it, with its panes, so a refresh or Delete Live
 * Folder leaves it alone. Returns whether one moved
 */
export function moveSplitsOut(s: PersistedState): boolean {
  let moved = false
  for (const folder of s.items.filter((i) => i.kind === 'liveFolder')) {
    const splits = descendantsOf(s, folder.id).filter((i) => i.kind === 'split')
    if (!splits.length) continue
    const list = siblingsOf(s, folder)
    list.splice(list.indexOf(folder) + 1, 0, ...splits)
    for (const split of splits) split.parentId = folder.parentId
    list.forEach((it, i) => (it.order = i))
    moved = true
  }
  return moved
}
